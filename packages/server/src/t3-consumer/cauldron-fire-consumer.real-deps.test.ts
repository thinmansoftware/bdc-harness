/**
 * WO-HARNESS-T3-COMMAND-CONSUMER-01 Amendment 5: production dependencies under
 * test against the real SQLite adapter (A5.15 / Test 33), second-resolution
 * proofs (Test 30), the widened live-run query (Test 23), and the shared WO
 * claim between a Taskmaster cascade and a T3 cascade (A5.0 / Test 24).
 */
import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import { createHash, randomUUID } from 'crypto';
import { mkdirSync, rmSync, unlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { SqliteAdapter, sqliteDialect } from '@archon/core/db/adapters/sqlite';

let db: SqliteAdapter;
let dbPath = '';

mock.module('@archon/core/db/connection', () => ({
  getDatabase: () => db,
  getDatabaseType: () => 'sqlite',
  getDialect: () => sqliteDialect,
  pool: {
    query: (sql: string, params?: unknown[]) => db.query(sql, params as never),
    end: async () => undefined,
  },
  closeDatabase: async () => undefined,
  resetDatabase: () => undefined,
}));

import * as conversationsDb from '@archon/core/db/conversations';
import * as workflowsDb from '@archon/core/db/workflows';
import * as workflowEventsDb from '@archon/core/db/workflow-events';
import * as claims from '@archon/core/db/cascade-wo-claims';
import { readCascadeRecord, runCascade } from '@archon/smart-cauldron/cascade';
import type { CascadeDeps } from '@archon/smart-cauldron/cascade';
import type { CascadeRunRecord } from '@archon/smart-cauldron/types';
import {
  FrontierResumeClaimError,
  resumeFrontierTier,
} from '@archon/smart-cauldron/frontier-approval';
import type { DispatchMessage } from '@archon/core/db/dispatch';
import {
  createRealCauldronFireConsumerDeps,
  findLiveRunForWo,
  mapPullRequest,
  parseUtcTimestamp,
  processCommand,
  NON_TERMINAL_RUN_STATUSES,
  type CauldronFireConsumerDeps,
} from '../dispatch/cauldron-fire-consumer';
import { cascadeWoClaimDeps, claimRunReader, reconcileRetainedWoClaims } from '../cascade/wo-claim';

function cleanupDb(path: string): void {
  for (const suffix of ['', '-wal', '-shm']) {
    try {
      unlinkSync(path + suffix);
    } catch {
      /* file may not exist */
    }
  }
}

const ENV = {
  T3_COMMAND_CONSUMER_ENABLED: '1',
  T3_COMMAND_ACTORS: 't3-bridge',
  T3_COMMAND_PROJECTS: 'bdc-harness',
  DISPATCH_PRINCIPALS_JSON: JSON.stringify([
    {
      credential_id: 't3-bridge-1',
      principal_id: 't3-bridge',
      token_sha256: 'a'.repeat(64),
      status: 'active',
      send_as: ['t3-bridge'],
      receive_as: ['t3-desktop'],
      roles: ['send', 'receive'],
    },
    {
      credential_id: 'old-1',
      principal_id: 'old-bridge',
      token_sha256: 'b'.repeat(64),
      status: 'disabled',
      send_as: ['old-bridge'],
      receive_as: ['old-desktop'],
      roles: ['send', 'receive'],
    },
  ]),
};

function realDeps(env: Record<string, string | undefined> = ENV): CauldronFireConsumerDeps {
  return createRealCauldronFireConsumerDeps(
    env,
    (async () => new Response('unused', { status: 500 })) as unknown as typeof fetch
  );
}

async function makeRun(woId: string, status: string, metadata: Record<string, unknown> = {}) {
  const conversation = await conversationsDb.getOrCreateConversation('web', `web-${randomUUID()}`);
  const run = await workflowsDb.createWorkflowRun({
    workflow_name: 'wf',
    conversation_id: conversation.id,
    user_message: `WO_ID=${woId} --project bdc-harness`,
    metadata,
  });
  await db.query('UPDATE remote_agent_workflow_runs SET status = $1 WHERE id = $2', [
    status,
    run.id,
  ]);
  return run.id;
}

beforeEach(() => {
  dbPath = join(tmpdir(), `t3-real-deps-${Date.now()}-${Math.random().toString(36).slice(2)}.db`);
  db = new SqliteAdapter(dbPath);
});

afterEach(async () => {
  await db.close();
  cleanupDb(dbPath);
});

describe('Test 23 / 33: live-run query on the real store', () => {
  test('every non-terminal status is live; a fresh approval hand-off is live; terminal is not', async () => {
    const nowMs = Date.now();
    for (const [index, status] of NON_TERMINAL_RUN_STATUSES.entries()) {
      const woId = `WO-LIVE-${index + 1}`;
      const runId = await makeRun(woId, status);
      expect(await findLiveRunForWo(db, woId, ENV, nowMs)).toEqual({ live: true, runId });
    }
    const handOff = await makeRun('WO-HAND-01', 'failed');
    await workflowEventsDb.createWorkflowEvent({
      workflow_run_id: handOff,
      event_type: 'approval_received',
      step_name: 'gate',
      data: {},
    });
    expect(await findLiveRunForWo(db, 'WO-HAND-01', ENV, Date.now())).toEqual({
      live: true,
      runId: handOff,
    });
    // Past the bound it is a real failure.
    expect((await findLiveRunForWo(db, 'WO-HAND-01', ENV, Date.now() + 10 * 60_000)).live).toBe(
      false
    );
    await makeRun('WO-FAILED-01', 'failed');
    await makeRun('WO-DONE-01', 'completed');
    expect((await findLiveRunForWo(db, 'WO-FAILED-01', ENV, nowMs)).live).toBe(false);
    expect((await findLiveRunForWo(db, 'WO-DONE-01', ENV, nowMs)).live).toBe(false);
    // Token match, not substring.
    await makeRun('WO-PRE-10', 'running');
    expect((await findLiveRunForWo(db, 'WO-PRE-1', ENV, nowMs)).live).toBe(false);
  });
});

describe('Test 30 / 33: recovery proofs on the real store (second-resolution UTC)', () => {
  test('approve and cancel proofs hold for events in the same second as the marker', async () => {
    const deps = realDeps();
    // Declare the UTC inputs independently of the JS and SQLite default clocks.
    const marker = '2030-01-02T03:04:05.900Z';
    const futureMarker = '2030-01-02T04:04:05.900Z';
    for (const fixture of [
      { woId: 'WO-PROOF-01', createdAt: '2030-01-02 03:04:05', approves: true },
      { woId: 'WO-PROOF-PRIOR-01', createdAt: '2030-01-02 03:04:04', approves: false },
    ]) {
      const runId = await makeRun(fixture.woId, 'failed');
      expect(await workflowEventsDb.listWorkflowEvents(runId)).toEqual([]);
      expect(await deps.proveApprove(runId, marker)).toBe(false);
      const eventId = randomUUID();
      await db.query(
        `INSERT INTO remote_agent_workflow_events
           (id, workflow_run_id, event_type, step_name, data, created_at)
         VALUES ($1, $2, 'approval_received', 'gate', '{}', $3)`,
        [eventId, runId, fixture.createdAt]
      );
      const persisted = await db.query(
        `SELECT id, workflow_run_id, event_type, step_name, created_at
         FROM remote_agent_workflow_events WHERE workflow_run_id = $1`,
        [runId]
      );
      expect(persisted.rows).toEqual([
        {
          id: eventId,
          workflow_run_id: runId,
          event_type: 'approval_received',
          step_name: 'gate',
          created_at: fixture.createdAt,
        },
      ]);
      const visible = await workflowEventsDb.listWorkflowEvents(runId);
      expect(visible).toHaveLength(1);
      expect(visible[0]).toMatchObject({ ...persisted.rows[0], data: {} });
      expect(await deps.proveApprove(runId, marker)).toBe(fixture.approves);
      expect(await deps.proveApprove(runId, futureMarker)).toBe(false);
    }

    const cancelled = await makeRun('WO-PROOF-02', 'cancelled');
    await workflowEventsDb.createWorkflowEvent({
      workflow_run_id: cancelled,
      event_type: 'run_cancelled',
      data: { reason: 'T3 cancel-own', actor: 't3-bridge' },
    });
    expect(await deps.proveCancel(cancelled, 't3-bridge')).toBe(true);
    expect(await deps.proveCancel(cancelled, 'p2')).toBe(false);
    const stillRunning = await makeRun('WO-PROOF-03', 'running');
    expect(await deps.proveCancel(stillRunning, 't3-bridge')).toBe(false);
  });

  test('the default event writer persists visible identity and a UTC timestamp', async () => {
    const runId = await makeRun('WO-PROOF-DEFAULT-01', 'failed');
    await workflowEventsDb.createWorkflowEvent({
      workflow_run_id: runId,
      event_type: 'approval_received',
      step_name: 'gate',
      data: { fixture: 'default-persistence' },
    });
    const persisted = await db.query<{ id: string; created_at: string }>(
      'SELECT id, created_at FROM remote_agent_workflow_events WHERE workflow_run_id = $1',
      [runId]
    );
    expect(persisted.rows).toHaveLength(1);
    expect(persisted.rows[0].id).not.toBe('');
    expect(persisted.rows[0].created_at).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
    expect(Number.isFinite(parseUtcTimestamp(persisted.rows[0].created_at))).toBe(true);
    const visible = await workflowEventsDb.listWorkflowEvents(runId);
    expect(visible).toHaveLength(1);
    expect(visible[0]).toMatchObject({
      ...persisted.rows[0],
      workflow_run_id: runId,
      event_type: 'approval_received',
      step_name: 'gate',
      data: { fixture: 'default-persistence' },
    });
  });

  test('fire custody proof reads the cascade record and checks the run names the WO', async () => {
    const deps = realDeps();
    const runId = await makeRun('WO-CUST-01', 'running');
    const work = join(tmpdir(), `t3-cascade-${randomUUID()}`);
    const digest = createHash('sha256').update('disp-cust').digest('hex').slice(0, 24);
    mkdirSync(join(work, 'cascade-runs', `dispatch-${digest}`), { recursive: true });
    writeFileSync(
      join(work, 'cascade-runs', `dispatch-${digest}`, 'cascade-record.json'),
      JSON.stringify({ cascadeId: 'disp-cust', attempts: [{ runId }, { runId: 'later-run' }] })
    );
    const cwd = process.cwd();
    process.chdir(work);
    try {
      const row = { request_id: 'disp-cust', cascade_id: 'disp-cust', wo_id: 'WO-CUST-01' };
      const proof = await deps.proveFireCustody(row as never);
      expect(proof).toEqual({ runId, cascadeId: 'disp-cust', runIds: [runId, 'later-run'] });
      expect(await deps.proveFireCustody({ ...row, wo_id: 'WO-OTHER-01' } as never)).toBeNull();
    } finally {
      process.chdir(cwd);
      rmSync(work, { recursive: true, force: true });
    }
  });
});

describe('Test 33: remaining production deps', () => {
  test('mailbox resolution, gate read, fresh-run lookup and PR mapping', async () => {
    const deps = realDeps();
    expect(deps.resolveActorMailbox('t3-bridge')).toBe('t3-desktop');
    expect(deps.resolveActorMailbox('old-bridge')).toBeNull(); // disabled credential
    expect(
      realDeps({ ...ENV, DISPATCH_PRINCIPALS_JSON: '{not json' }).resolveActorMailbox('t3-bridge')
    ).toBeNull();

    const paused = await makeRun('WO-GATE-01', 'paused', {
      approval: { nodeId: 'gate', type: 'approval', captureResponse: true },
    });
    expect(await deps.getRunApproval(paused)).toEqual({
      nodeId: 'gate',
      type: 'approval',
      captureResponse: true,
    });
    const running = await makeRun('WO-GATE-02', 'running', { approval: { nodeId: 'gate' } });
    expect(await deps.getRunApproval(running)).toBeNull();

    const since = new Date(Date.now() - 1000).toISOString();
    const fresh = await makeRun('WO-FRESH-01', 'running');
    expect(await deps.findRunsForWoSince('WO-FRESH-01', since)).toEqual([fresh]);
    expect(
      await deps.findRunsForWoSince('WO-FRESH-01', new Date(Date.now() + 3_600_000).toISOString())
    ).toEqual([]);

    expect(
      mapPullRequest({
        state: 'open',
        head: {
          ref: 'feat/x',
          sha: 'c'.repeat(40),
          repo: { full_name: 'ThinManSoftware/BDC-Harness' },
        },
        base: { ref: 'dev', repo: { full_name: 'thinmansoftware/bdc-harness' } },
      })
    ).toEqual({
      open: true,
      headRepo: 'thinmansoftware/bdc-harness',
      baseRepo: 'thinmansoftware/bdc-harness',
      headRef: 'feat/x',
      baseRef: 'dev',
      headSha: 'c'.repeat(40),
    });
    expect(
      mapPullRequest({
        state: 'closed',
        head: { ref: 'x', sha: 'd'.repeat(40), repo: null },
        base: { ref: 'dev', repo: { full_name: 'o/r' } },
      }).headRepo
    ).toBe('');
  });
});

describe('A5.0: a Taskmaster cascade and a T3 fire for the same WO cannot both proceed', () => {
  function stubCascadeDeps(fires: string[], tag: string): CascadeDeps {
    return {
      findWoClaim: async () => null,
      seatUsage: async () => {
        const reading = {
          limit_source: 'measured' as const,
          windows: [{ name: '5h', used_percent: 5 }],
        };
        return { claude: reading, codex: reading, cursor: reading };
      },
      fire: async () => {
        fires.push(tag);
        return { ok: true, runId: `${tag}-run`, conversationId: 'c', infraError: null };
      },
      // Terminal-state polling that does not finish while this test runs: the
      // cascade (and its claim) stays active.
      poll: () => new Promise(() => undefined),
      fetchNodeTimeouts: async () => ({}),
      writeRecord: async record => `/tmp/${record.cascadeId}.json`,
      escalate: async () => undefined,
      readRunDetail: async () => null,
    };
  }

  test('Taskmaster holds the claim: the T3 fire is refused and a T3 cascade is blocked; and the reverse', async () => {
    const outDir = join(tmpdir(), `t3-race-${randomUUID()}`);
    const fires: string[] = [];
    // A Taskmaster cascade (as loop.ts runs it: with cascadeWoClaimDeps('taskmaster')).
    let tmDiscovered = false;
    void runCascade({
      woId: 'WO-RACE-01',
      woClass: 'CODE',
      tags: ['mechanical'],
      outDir,
      token: 't',
      project: 'bdc-harness',
      dispatchId: 'tm-cascade-1',
      onRunDiscovered: () => {
        tmDiscovered = true;
      },
      deps: { ...stubCascadeDeps(fires, 'tm'), ...cascadeWoClaimDeps('taskmaster', db) },
    });
    for (let i = 0; i < 100 && !tmDiscovered; i += 1) await new Promise(r => setTimeout(r, 10));
    expect(tmDiscovered).toBe(true);
    expect((await claims.findActiveWoClaim('WO-RACE-01', db))?.holder).toBe('taskmaster');

    // T3 path 1: the consumer refuses before admission (shared claim pre-check).
    const replies: Record<string, unknown>[] = [];
    const t3Fires: string[] = [];
    const deps: CauldronFireConsumerDeps = {
      ...realDeps(),
      db,
      resolveProjectRepository: async () => 'thinmansoftware/bdc-harness',
      hasLiveWorkflowRun: async () => ({ live: false, runId: null }),
      checkFireEligibility: async woId => ({
        eligible: true,
        evidence: { woId, project: 'bdc-harness' },
      }),
      fireCascade: async () => {
        t3Fires.push('t3');
        return { cascadeId: 'x', status: 'running', runId: 'x' };
      },
      sendReply: async input => {
        replies.push(JSON.parse(input.body) as Record<string, unknown>);
        return { id: `rep-${replies.length}` } as DispatchMessage;
      },
      acknowledge: async () => undefined,
    };
    await processCommand(deps, {
      id: 'cmd-race',
      correlation_id: 'RACE',
      idempotency_key: 'RACE',
      sender: 't3-bridge',
      sender_principal_id: 't3-bridge',
      recipient: 'cauldron-fire',
      created_at: new Date().toISOString(),
      body: JSON.stringify({
        schema: 't3-command/v1',
        request_id: 'RACE',
        verb: 'fire',
        wo_id: 'WO-RACE-01',
        project: 'bdc-harness',
      }),
    } as unknown as DispatchMessage);
    expect(replies[0]).toMatchObject({ status: 409, code: 'live_run', cascade_id: 'tm-cascade-1' });
    expect(t3Fires).toHaveLength(0);

    // T3 path 2: even past the pre-check, the claim inside runCascade blocks it.
    const blocked = await runCascade({
      woId: 'WO-RACE-01',
      woClass: 'CODE',
      tags: ['mechanical'],
      outDir,
      token: 't',
      project: 'bdc-harness',
      dispatchId: 't3-cascade-1',
      deps: { ...stubCascadeDeps(fires, 't3'), ...cascadeWoClaimDeps('t3:test', db) },
    });
    expect(blocked.status).toBe('blocked');
    expect(blocked.attempts).toHaveLength(0);
    expect(fires).toEqual(['tm']);

    // Reverse: a T3 cascade holds a different WO; a Taskmaster cascade is blocked.
    let t3Discovered = false;
    void runCascade({
      woId: 'WO-RACE-02',
      woClass: 'CODE',
      tags: ['mechanical'],
      outDir,
      token: 't',
      project: 'bdc-harness',
      dispatchId: 't3-cascade-2',
      onRunDiscovered: () => {
        t3Discovered = true;
      },
      deps: { ...stubCascadeDeps(fires, 't3'), ...cascadeWoClaimDeps('t3:test', db) },
    });
    for (let i = 0; i < 100 && !t3Discovered; i += 1) await new Promise(r => setTimeout(r, 10));
    const tmBlocked = await runCascade({
      woId: 'WO-RACE-02',
      woClass: 'CODE',
      tags: ['mechanical'],
      outDir,
      token: 't',
      project: 'bdc-harness',
      dispatchId: 'tm-cascade-2',
      deps: { ...stubCascadeDeps(fires, 'tm'), ...cascadeWoClaimDeps('taskmaster', db) },
    });
    expect(tmBlocked.status).toBe('blocked');
    expect(fires).toEqual(['tm', 't3']);
    rmSync(outDir, { recursive: true, force: true });
  });
});

describe('Overseer major 1: approve is one check-and-write on the reviewed gate', () => {
  test('approvePausedRunAtGate flips paused -> failed only while the run is at the expected gate', async () => {
    const runId = await makeRun('WO-GATECAS-01', 'paused', {
      approval: { nodeId: 'gate-1', type: 'approval' },
    });
    expect(
      await workflowsDb.approvePausedRunAtGate(runId, 'gate-2', { approval_response: 'approved' })
    ).toBe(false);
    expect((await workflowsDb.getWorkflowRun(runId))?.status).toBe('paused');
    expect(
      await workflowsDb.approvePausedRunAtGate(runId, 'gate-1', { approval_response: 'approved' })
    ).toBe(true);
    const run = await workflowsDb.getWorkflowRun(runId);
    expect(run?.status).toBe('failed');
    expect(run?.metadata.approval_response).toBe('approved');
    // Second approval of the same gate: no longer paused, nothing written.
    expect(
      await workflowsDb.approvePausedRunAtGate(runId, 'gate-1', { approval_response: 'approved' })
    ).toBe(false);
  });
});

describe('Overseer major 2: the shared claim is released only on a proven-terminal outcome', () => {
  type Rec = Awaited<ReturnType<typeof readCascadeRecord>>;
  function record(status: string, runIds: string[], extra: Record<string, unknown> = {}): Rec {
    return {
      cascadeId: 'c',
      status,
      attempts: runIds.map(runId => ({ runId })),
      ...extra,
    } as unknown as Rec;
  }
  const runs = new Map<string, { status: string; approvalHandOff: boolean }>();
  const readRun = async (
    runId: string
  ): Promise<{ status: string; approvalHandOff: boolean } | null> => runs.get(runId) ?? null;

  async function claimFor(
    woId: string,
    cascadeId: string,
    rec: Rec
  ): Promise<Awaited<ReturnType<typeof claims.findActiveWoClaim>>> {
    const pair = cascadeWoClaimDeps('t3:test', db, { readRun, readRecord: async () => rec });
    expect((await pair.acquireWoLock(woId, 'bdc-harness', cascadeId, '/x')).acquired).toBe(true);
    await pair.releaseWoLock(woId, 'bdc-harness', cascadeId, '/x');
    return claims.findActiveWoClaim(woId, db);
  }

  test('pause retains; uncertain exit retains; a second fire while retained is refused', async () => {
    runs.set('r-p1', { status: 'failed', approvalHandOff: false });
    const paused = await claimFor(
      'WO-KEEP-01',
      'cas-pause',
      record('pending-frontier-approval', ['r-p1'])
    );
    expect(paused?.retained_reason).toBe('pending-frontier-approval');
    expect(JSON.parse(paused?.run_ids_json ?? '[]')).toEqual(['r-p1']);

    const uncertain = await claimFor('WO-KEEP-02', 'cas-unc', null);
    expect(uncertain?.retained_reason).toBe('record_missing');

    runs.set('r-ho', { status: 'failed', approvalHandOff: true });
    const handOff = await claimFor('WO-KEEP-03', 'cas-ho', record('won', ['r-ho']));
    expect(handOff?.retained_reason).toBe('run_not_terminal');

    // A second fire (another cascade) cannot acquire a retained claim ...
    const other = cascadeWoClaimDeps('taskmaster', db, { readRun, readRecord: async () => null });
    expect(
      (await other.acquireWoLock('WO-KEEP-01', 'bdc-harness', 'cas-other', '/x')).acquired
    ).toBe(false);
    // ... and the consumer refuses it 409 live_run before admission.
    const replies: Record<string, unknown>[] = [];
    await processCommand(
      {
        ...realDeps(),
        db,
        resolveProjectRepository: async () => 'thinmansoftware/bdc-harness',
        hasLiveWorkflowRun: async () => ({ live: false, runId: null }),
        sendReply: async input => {
          replies.push(JSON.parse(input.body) as Record<string, unknown>);
          return { id: 'rep' } as DispatchMessage;
        },
        acknowledge: async () => undefined,
      },
      {
        id: 'cmd-keep',
        correlation_id: 'KEEP',
        idempotency_key: 'KEEP',
        sender: 't3-bridge',
        sender_principal_id: 't3-bridge',
        recipient: 'cauldron-fire',
        created_at: new Date().toISOString(),
        body: JSON.stringify({
          schema: 't3-command/v1',
          request_id: 'KEEP',
          verb: 'fire',
          wo_id: 'WO-KEEP-01',
          project: 'bdc-harness',
        }),
      } as unknown as DispatchMessage
    );
    expect(replies[0]).toMatchObject({ status: 409, code: 'live_run', cascade_id: 'cas-pause' });
  });

  test('a terminal cascade whose runs are all terminal releases the claim', async () => {
    runs.set('r-done', { status: 'completed', approvalHandOff: false });
    runs.set('r-fail', { status: 'failed', approvalHandOff: false });
    expect(await claimFor('WO-FREE-01', 'cas-won', record('won', ['r-fail', 'r-done']))).toBeNull();
  });

  test('reconcile releases a retained claim once every run under it is terminal; never a paused one', async () => {
    runs.set('r-live', { status: 'running', approvalHandOff: false });
    expect(
      (await claimFor('WO-REC-01', 'cas-rec', record('running', ['r-live'])))?.retained_reason
    ).toBe('running');
    runs.set('r-p2', { status: 'failed', approvalHandOff: false });
    await claimFor('WO-REC-02', 'cas-rec2', record('pending-frontier-approval', ['r-p2']));

    const recordFor = async (cascadeId: string): Promise<Rec> =>
      cascadeId === 'cas-rec2'
        ? record('pending-frontier-approval', ['r-p2'])
        : record('running', ['r-live']);
    expect(await reconcileRetainedWoClaims(db, { readRun, readRecord: recordFor })).toEqual([]);
    runs.set('r-live', { status: 'cancelled', approvalHandOff: false });
    expect(await reconcileRetainedWoClaims(db, { readRun, readRecord: recordFor })).toEqual([
      'WO-REC-01',
    ]);
    expect(await claims.findActiveWoClaim('WO-REC-01', db)).toBeNull();
    expect((await claims.findActiveWoClaim('WO-REC-02', db))?.cascade_id).toBe('cas-rec2');
  });

  test('the cascade resumed from a frontier approval takes over the retained claim', async () => {
    runs.set('r-p3', { status: 'failed', approvalHandOff: false });
    await claimFor('WO-RES-01', 'cas-orig', record('pending-frontier-approval', ['r-p3']));
    const resumed = cascadeWoClaimDeps('t3:test', db, {
      readRun,
      readRecord: async cascadeId =>
        cascadeId === 'cas-orig'
          ? record('frontier-approved', ['r-p3'], {
              frontierApproval: { resumeCascadeId: 'cas-resumed' },
            })
          : null,
    });
    expect(
      (await resumed.acquireWoLock('WO-RES-01', 'bdc-harness', 'cas-intruder', '/x')).acquired
    ).toBe(false);
    expect(
      (await resumed.acquireWoLock('WO-RES-01', 'bdc-harness', 'cas-resumed', '/x')).acquired
    ).toBe(true);
    expect((await claims.findActiveWoClaim('WO-RES-01', db))?.cascade_id).toBe('cas-resumed');
  });

  test('a real cascade that wins releases its claim (record written to outDir)', async () => {
    const outDir = join(tmpdir(), `t3-claim-win-${randomUUID()}`);
    runs.set('win-run', { status: 'completed', approvalHandOff: false });
    const won = await runCascade({
      woId: 'WO-WIN-01',
      woClass: 'CODE',
      tags: ['mechanical'],
      outDir,
      token: 't',
      project: 'bdc-harness',
      dispatchId: 'cas-win',
      deps: {
        findWoClaim: async () => null,
        seatUsage: async () => {
          const reading = {
            limit_source: 'measured' as const,
            windows: [{ name: '5h', used_percent: 5 }],
          };
          return { claude: reading, codex: reading, cursor: reading };
        },
        fire: async () => ({ ok: true, runId: 'win-run', conversationId: 'c', infraError: null }),
        poll: async () => ({
          runId: 'win-run',
          terminalStatus: 'completed',
          validatorVerdict: 'satisfied',
          prUrl: 'https://github.com/o/r/pull/1',
          prMergeable: true,
          servedModelId: null,
          rawMetadata: { teardown_confirmed_at: '2026-11-01T00:00:00.000Z' },
        }),
        fetchNodeTimeouts: async () => ({}),
        judge: () => ({
          pass: true,
          reason: 'ok',
          cancelled: false,
          validatorVerdict: 'satisfied',
          prOpened: true,
          prMergeable: true,
          terminalStatus: 'completed',
        }),
        escalate: async () => undefined,
        readRunDetail: async () => null,
        ...cascadeWoClaimDeps('t3:test', db, { readRun }),
      },
    });
    expect(won.status).toBe('won');
    expect(await claims.findActiveWoClaim('WO-WIN-01', db)).toBeNull();
    rmSync(outDir, { recursive: true, force: true });
  });
});

describe('final round, finding 2: the approval is ONE transaction', () => {
  test('a failure on the second event insert rolls the whole approval back', async () => {
    const runId = await makeRun('WO-TX-01', 'paused', {
      approval: { nodeId: 'gate', type: 'approval' },
    });
    const events = [
      { event_type: 'node_completed', step_name: 'gate', data: { approval_decision: 'approved' } },
      { event_type: 'approval_received', step_name: 'gate', data: { decision: 'approved' } },
    ];
    let inserts = 0;
    const failing = new Proxy(db, {
      get(target, prop, receiver): unknown {
        if (prop === 'withTransaction') {
          return (fn: Parameters<SqliteAdapter['withTransaction']>[0]) =>
            target.withTransaction(query =>
              fn(async (sql: string, params?: unknown[]) => {
                if (sql.includes('INSERT INTO remote_agent_workflow_events')) {
                  inserts += 1;
                  if (inserts === 2) throw new Error('second insert failed');
                }
                return query(sql, params);
              })
            );
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }) as typeof db;

    let thrown = '';
    try {
      await workflowsDb.approvePausedRunAtGate(
        runId,
        'gate',
        { approval_response: 'approved' },
        events,
        failing
      );
    } catch (error) {
      thrown = (error as Error).message;
    }
    expect(thrown).toBe('second insert failed');
    const after = await workflowsDb.getWorkflowRun(runId);
    expect(after?.status).toBe('paused');
    expect(after?.metadata.approval_response).toBeUndefined();
    expect(await workflowEventsDb.listWorkflowEvents(runId)).toHaveLength(0);

    // The same call without the fault commits all three writes together.
    expect(
      await workflowsDb.approvePausedRunAtGate(
        runId,
        'gate',
        { approval_response: 'approved' },
        events,
        db
      )
    ).toBe(true);
    expect((await workflowsDb.getWorkflowRun(runId))?.status).toBe('failed');
    expect(
      (await workflowEventsDb.listWorkflowEvents(runId)).map(event => event.event_type)
    ).toEqual(['node_completed', 'approval_received']);
  });
});

describe('final round, finding 1: frontier resume takes over the claim before dispatch', () => {
  const pausedRecord = (cascadeId: string, woId: string): CascadeRunRecord =>
    ({
      cascadeId,
      woId,
      project: 'bdc-harness',
      request: { woClass: 'CODE', tags: ['mechanical'], entryOverride: null, dryRun: false },
      createdAt: new Date().toISOString(),
      status: 'pending-frontier-approval',
      winningTier: null,
      attempts: [],
      totalCostUsd: null,
      telemetry: { entryTier: 'codex', climbed: true, climbCount: 1, wonCheap: false },
      frontierApproval: {
        tierName: 'frontier',
        workflowName: 'bdc-feature-development',
        priorContext: '',
        project: 'bdc-harness',
        woId,
        woClass: 'CODE',
        tags: ['mechanical'],
        apiBaseUrl: 'http://archon.in-process',
        pausedAt: new Date().toISOString(),
        notifiedAt: null,
        resolution: null,
        resolvedAt: null,
        resumeCascadeId: null,
      },
    }) as unknown as CascadeRunRecord;

  const runStatus = new Map<string, { status: string; approvalHandOff: boolean }>();
  const readRun = async (
    runId: string
  ): Promise<{ status: string; approvalHandOff: boolean } | null> => runStatus.get(runId) ?? null;

  function stubDeps(fires: string[], releasePoll: Promise<void>): CascadeDeps {
    return {
      findWoClaim: async () => null,
      seatUsage: async () => {
        const reading = {
          limit_source: 'measured' as const,
          windows: [{ name: '5h', used_percent: 5 }],
        };
        return { claude: reading, codex: reading, cursor: reading };
      },
      fire: async () => {
        fires.push('resume');
        return { ok: true, runId: 'resume-run', conversationId: 'c', infraError: null };
      },
      poll: async () => {
        await releasePoll;
        return {
          runId: 'resume-run',
          terminalStatus: 'completed',
          validatorVerdict: 'satisfied',
          prUrl: 'https://github.com/o/r/pull/1',
          prMergeable: true,
          servedModelId: null,
          rawMetadata: { teardown_confirmed_at: '2026-11-01T00:00:00.000Z' },
        };
      },
      fetchNodeTimeouts: async () => ({}),
      judge: () => ({
        pass: true,
        reason: 'ok',
        cancelled: false,
        validatorVerdict: 'satisfied',
        prOpened: true,
        prMergeable: true,
        terminalStatus: 'completed',
      }),
      escalate: async () => undefined,
      readRunDetail: async () => null,
      ...cascadeWoClaimDeps('frontier-resume', db, { readRun }),
    };
  }

  function fireCommand(id: string): DispatchMessage {
    return {
      id: `cmd-${id}`,
      correlation_id: id,
      idempotency_key: id,
      sender: 't3-bridge',
      sender_principal_id: 't3-bridge',
      recipient: 'cauldron-fire',
      created_at: new Date().toISOString(),
      body: JSON.stringify({
        schema: 't3-command/v1',
        request_id: id,
        verb: 'fire',
        wo_id: 'WO-FR-01',
        project: 'bdc-harness',
      }),
    } as unknown as DispatchMessage;
  }

  function t3Deps(replies: Record<string, unknown>[], fires: string[]): CauldronFireConsumerDeps {
    return {
      ...realDeps(),
      db,
      resolveProjectRepository: async () => 'thinmansoftware/bdc-harness',
      hasLiveWorkflowRun: async () => ({ live: false, runId: null }),
      checkFireEligibility: async woId => ({
        eligible: true,
        evidence: { woId, project: 'bdc-harness' },
      }),
      fireCascade: async () => {
        fires.push('t3');
        return { cascadeId: 't3-after', status: 'running', runId: 't3-after-run' };
      },
      sendReply: async input => {
        replies.push(JSON.parse(input.body) as Record<string, unknown>);
        return { id: `rep-${replies.length}` } as DispatchMessage;
      },
      acknowledge: async () => undefined,
    };
  }

  test('resume transfers the retained claim, a concurrent fire gets 409, terminal releases, a later fire is admitted', async () => {
    const outDir = join(tmpdir(), `t3-frontier-${randomUUID()}`);
    // The paused cascade holds a RETAINED claim.
    const original = cascadeWoClaimDeps('taskmaster', db, {
      readRun,
      readRecord: async () => pausedRecord('orig-c', 'WO-FR-01'),
    });
    expect(
      (await original.acquireWoLock('WO-FR-01', 'bdc-harness', 'orig-c', outDir)).acquired
    ).toBe(true);
    await original.releaseWoLock('WO-FR-01', 'bdc-harness', 'orig-c', outDir);
    expect((await claims.findActiveWoClaim('WO-FR-01', db))?.retained_reason).toBe(
      'pending-frontier-approval'
    );

    let releasePoll: () => void = () => undefined;
    const pollGate = new Promise<void>(resolve => {
      releasePoll = resolve;
    });
    const fires: string[] = [];
    runStatus.set('resume-run', { status: 'completed', approvalHandOff: false });
    const resumed = resumeFrontierTier(pausedRecord('orig-c', 'WO-FR-01'), {
      outDir,
      token: 't',
      deps: stubDeps(fires, pollGate),
      beforeDispatch: async input =>
        claims.takeOverWoClaimForResume(
          { ...input, holder: 'frontier-resume', now: new Date().toISOString() },
          db
        ),
    });
    for (let i = 0; i < 100 && fires.length === 0; i += 1) {
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    expect(fires).toEqual(['resume']);
    const held = await claims.findActiveWoClaim('WO-FR-01', db);
    expect(held?.cascade_id).not.toBe('orig-c');
    expect(held?.retained_reason).toBeNull();

    // A concurrent fire during the resume is refused.
    const replies: Record<string, unknown>[] = [];
    const t3Fires: string[] = [];
    await processCommand(t3Deps(replies, t3Fires), fireCommand('FR-DURING'));
    expect(replies[0]).toMatchObject({
      status: 409,
      code: 'live_run',
      cascade_id: held?.cascade_id,
    });
    expect(t3Fires).toHaveLength(0);

    // The resumed cascade reaches terminal: the claim is released.
    releasePoll();
    expect((await resumed).status).toBe('won');
    expect(await claims.findActiveWoClaim('WO-FR-01', db)).toBeNull();

    // A later fire for the WO is admitted (T3) and a Taskmaster claim succeeds.
    await processCommand(t3Deps(replies, t3Fires), fireCommand('FR-AFTER'));
    expect(replies[1]).toMatchObject({ status: 200, code: 'ok' });
    expect(t3Fires).toEqual(['t3']);
    rmSync(outDir, { recursive: true, force: true });
  });

  test('a resume whose claim another cascade holds is refused before dispatch', async () => {
    const outDir = join(tmpdir(), `t3-frontier-${randomUUID()}`);
    await claims.acquireWoClaim(
      {
        woId: 'WO-FR-02',
        project: 'bdc-harness',
        cascadeId: 'other-c',
        holder: 'taskmaster',
        now: new Date().toISOString(),
      },
      db
    );
    const fires: string[] = [];
    let error: unknown = null;
    try {
      await resumeFrontierTier(pausedRecord('orig-2', 'WO-FR-02'), {
        outDir,
        token: 't',
        deps: stubDeps(fires, Promise.resolve()),
        beforeDispatch: async input =>
          claims.takeOverWoClaimForResume(
            { ...input, holder: 'frontier-resume', now: new Date().toISOString() },
            db
          ),
      });
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(FrontierResumeClaimError);
    expect(fires).toHaveLength(0);
    expect((await claims.findActiveWoClaim('WO-FR-02', db))?.cascade_id).toBe('other-c');
    rmSync(outDir, { recursive: true, force: true });
  });
});

describe('claim reader: hand-off from latest decisive events, not approval metadata', () => {
  test('an approved run that resumed and then failed is terminal: reconcile releases, a later fire is admitted', async () => {
    // approval_response stays 'approved' after resume (resumeWorkflowRun preserves it).
    const resumedThenFailed = await makeRun('WO-RFAIL-01', 'failed', {
      approval: { nodeId: 'gate', type: 'approval' },
      approval_response: 'approved',
    });
    for (const [event_type, step_name] of [
      ['approval_received', 'gate'],
      ['node_started', 'after-gate'],
      ['node_failed', 'after-gate'],
    ]) {
      await workflowEventsDb.createWorkflowEvent({
        workflow_run_id: resumedThenFailed,
        event_type,
        step_name,
        data: {},
      });
    }
    // A fresh hand-off (approval only, inside the window) stays a hand-off.
    const freshHandOff = await makeRun('WO-RFAIL-02', 'failed', {
      approval: { nodeId: 'gate', type: 'approval' },
      approval_response: 'approved',
    });
    await workflowEventsDb.createWorkflowEvent({
      workflow_run_id: freshHandOff,
      event_type: 'approval_received',
      step_name: 'gate',
      data: {},
    });
    expect((await claimRunReader(resumedThenFailed))?.approvalHandOff).toBe(false);
    expect((await claimRunReader(freshHandOff))?.approvalHandOff).toBe(true);

    const finished = (cascadeId: string, runId: string) =>
      ({ cascadeId, status: 'won', attempts: [{ runId }] }) as unknown as Awaited<
        ReturnType<typeof readCascadeRecord>
      >;
    const stillRunning = (cascadeId: string, runId: string) =>
      ({ cascadeId, status: 'running', attempts: [{ runId }] }) as unknown as Awaited<
        ReturnType<typeof readCascadeRecord>
      >;
    // Both claims were retained while their cascades were still running.
    for (const [woId, cascadeId, runId] of [
      ['WO-RFAIL-01', 'cas-rfail', resumedThenFailed],
      ['WO-RFAIL-02', 'cas-fresh', freshHandOff],
    ]) {
      const pair = cascadeWoClaimDeps('t3:test', db, {
        readRecord: async () => stillRunning(cascadeId, runId),
      });
      expect((await pair.acquireWoLock(woId, 'bdc-harness', cascadeId, '/x')).acquired).toBe(true);
      await pair.releaseWoLock(woId, 'bdc-harness', cascadeId, '/x');
      expect((await claims.findActiveWoClaim(woId, db))?.retained_reason).toBe('running');
    }

    // The cascades have finished; reconcile uses the SAME production reader.
    const released = await reconcileRetainedWoClaims(db, {
      readRecord: async cascadeId =>
        cascadeId === 'cas-rfail'
          ? finished('cas-rfail', resumedThenFailed)
          : finished('cas-fresh', freshHandOff),
    });
    expect(released).toEqual(['WO-RFAIL-01']);
    expect(await claims.findActiveWoClaim('WO-RFAIL-01', db)).toBeNull();
    expect((await claims.findActiveWoClaim('WO-RFAIL-02', db))?.cascade_id).toBe('cas-fresh');

    // A later fire for the released WO is admitted.
    const replies: Record<string, unknown>[] = [];
    const t3Fires: string[] = [];
    await processCommand(
      {
        ...realDeps(),
        db,
        resolveProjectRepository: async () => 'thinmansoftware/bdc-harness',
        hasLiveWorkflowRun: async () => ({ live: false, runId: null }),
        checkFireEligibility: async woId => ({
          eligible: true,
          evidence: { woId, project: 'bdc-harness' },
        }),
        fireCascade: async () => {
          t3Fires.push('t3');
          return { cascadeId: 'after', status: 'running', runId: 'after-run' };
        },
        sendReply: async input => {
          replies.push(JSON.parse(input.body) as Record<string, unknown>);
          return { id: 'rep' } as DispatchMessage;
        },
        acknowledge: async () => undefined,
      },
      {
        id: 'cmd-rfail',
        correlation_id: 'RFAIL',
        idempotency_key: 'RFAIL',
        sender: 't3-bridge',
        sender_principal_id: 't3-bridge',
        recipient: 'cauldron-fire',
        created_at: new Date().toISOString(),
        body: JSON.stringify({
          schema: 't3-command/v1',
          request_id: 'RFAIL',
          verb: 'fire',
          wo_id: 'WO-RFAIL-01',
          project: 'bdc-harness',
        }),
      } as unknown as DispatchMessage
    );
    expect(replies[0]).toMatchObject({ status: 200, code: 'ok' });
    expect(t3Fires).toEqual(['t3']);
  });
});
