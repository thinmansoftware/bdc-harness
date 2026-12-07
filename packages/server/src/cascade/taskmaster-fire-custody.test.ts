import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { createHash } from 'crypto';
import { mkdtempSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { closeDatabase, getDatabase, resetDatabase } from '@archon/core/db/connection';
import { acquireWoClaim } from '@archon/core/db/cascade-wo-claims';
import { reserveAutomaticFire, type TmJournalEntry } from '@archon/core/db/taskmaster';
import * as taskmasterDb from '@archon/core/db/taskmaster';
import { flushGitHubApiMeter, resetGitHubApiMeterForTests } from '@archon/core/github/metering';
import { removeTempDirWithRetry } from '@archon/core/test/temp-dir';
import {
  readCascadeRecord,
  runCascade,
  type CascadeDeps,
  type RunCascadeOptions,
} from '@archon/smart-cauldron/cascade';
import type { CascadeRunRecord } from '@archon/smart-cauldron/types';
import {
  setSeatUsageReaderForTests,
  unknownSeatReading,
} from '@archon/workflows/reliability/seat-usage';
import { readCascadeWorkflowEvidence } from '../taskmaster/expectations';
import { writeRecord } from '../../../smart-cauldron/src/recorder';
import { createTaskmasterState, tick, type TaskmasterDeps } from '../taskmaster/loop';

const WO = 'WO-TEST-CUSTODY-01';
const PROJECT = 'bdc-harness';
const REPO = 'thinmansoftware/bdc-harness';
const THREAD = 'gh:thinmansoftware/bdc-harness#701';
const SEEDED_THREAD = 'gh:thinmansoftware/bdc-harness#990';
const PULLS = `https://api.github.com/repos/${REPO}/pulls`;
const EXPECTED_SPEC = {
  specSource: 'github:thinmansoftware/bdc-xo:docs/work-orders/WO-TEST-CUSTODY-01.md',
  specRevision: 'a'.repeat(40),
  specHash: `sha256:${'b'.repeat(64)}`,
};
const sha256Of = (text: string): string =>
  `sha256:${createHash('sha256').update(Buffer.from(text, 'utf8')).digest('hex')}`;
const OPEN_CLAIM = {
  number: 1,
  state: 'OPEN' as const,
  title: 'existing manual claim',
  url: 'https://example.test/pr/1',
  repo: 'fixture/repo',
};

interface AdmissionRow {
  action_key: string;
  journal_id: string;
  source_thread_ref: string;
  owner_token: string;
  cascade_id: string;
  utc_day: string;
  state: string;
  reserved_at: string;
  admitted_at: string | null;
  run_ids_json: string;
}

interface ClaimRow {
  wo_id: string;
  project: string;
  cascade_id: string;
  holder: string;
  state: string;
  retained_reason: string | null;
  run_ids_json: string | null;
  target_repo: string | null;
}

interface RunRow {
  id: string;
  workflow_name: string;
  status: string;
  user_message: string;
}

const oldArchonHome = process.env.ARCHON_HOME;
const oldDatabaseUrl = process.env.DATABASE_URL;
let originalCwd = '';
let homeDir = '';
let workDir = '';
let savedEnv = new Map<string, string | undefined>();
let originalFetch: typeof fetch;
let unexpectedUrls: string[] = [];

interface Harness {
  B: number;
  K: string;
  state: ReturnType<typeof createTaskmasterState>;
  evidenceCalls: unknown[][];
  fetchCalls: string[];
  acquireCount: number;
  releaseCount: number;
  cascadeCalls: number;
  /** Labels the tick passed to runCascade on its last call. */
  cascadeLabels?: readonly string[];
  /** Issue labels the listed thread carries (bdc-xo#7161 label source). */
  labels: string[];
  fireCount: number;
  kept: Promise<CascadeRunRecord> | null;
  plantRefused: boolean;
  fireMode: 'throw' | 'gated';
  insertFiredRun: boolean;
  /** Spec text the cascade's spec reader returns (null = unreadable). */
  specText: string | null;
  /**
   * Spec text eligibility pinned (its hash becomes expectedSpec.specHash).
   * Undefined = the same text the reader returns; null = the fixed hash.
   */
  pinnedSpecText?: string | null;
  /**
   * Retry a record rename that Windows refuses with EPERM while the tick's own
   * evidence read holds the file open. Test-only; off for the existing cases.
   */
  retryRecordWrites: boolean;
  resolveFireGate: () => void;
  deps: TaskmasterDeps;
  runTick: () => Promise<void>;
}

let harness: Harness;

function permittedPulls(method: string, url: string): boolean {
  try {
    const parsed = new URL(url);
    return (
      method === 'GET' &&
      `${parsed.origin}${parsed.pathname}` === PULLS &&
      parsed.searchParams.get('state') === 'open' &&
      parsed.searchParams.get('page') === '1'
    );
  } catch {
    return false;
  }
}

async function queryRows<T>(sql: string, params: unknown[] = []): Promise<T[]> {
  const result = await getDatabase().query<T>(sql, params);
  return [...result.rows];
}

async function journalByKey(key: string): Promise<TmJournalEntry | undefined> {
  const rows = await queryRows<TmJournalEntry>(
    'SELECT * FROM tm_journal WHERE idempotency_key = $1',
    [key]
  );
  return rows[0];
}

async function admissions(): Promise<AdmissionRow[]> {
  return queryRows<AdmissionRow>('SELECT * FROM tm_fire_admissions ORDER BY action_key');
}

async function claims(): Promise<ClaimRow[]> {
  return queryRows<ClaimRow>('SELECT * FROM cascade_wo_claims ORDER BY wo_id');
}

async function runs(): Promise<RunRow[]> {
  return queryRows<RunRow>(
    'SELECT id, workflow_name, status, user_message FROM remote_agent_workflow_runs ORDER BY id'
  );
}

function proposalOf(row: TmJournalEntry): Record<string, unknown> {
  return JSON.parse(row.proposal_json) as Record<string, unknown>;
}

function assertAdmissionMatchesJournal(admission: AdmissionRow, journal: TmJournalEntry): void {
  expect(admission.journal_id).toBe(journal.id);
  expect(admission.action_key).toBe(journal.idempotency_key);
  expect(admission.cascade_id).toBe(journal.idempotency_key);
}

async function seedConversation(): Promise<void> {
  await getDatabase().query(
    `INSERT INTO remote_agent_conversations (id, platform_type, platform_conversation_id)
     VALUES ('conversation', 'test', 'conversation')`
  );
}

async function seedRun(id: string, workflowName: string, status: string, woId = WO): Promise<void> {
  await getDatabase().query(
    `INSERT INTO remote_agent_workflow_runs
      (id, workflow_name, conversation_id, codebase_id, status, user_message)
     VALUES ($1, $2, 'conversation', NULL, $3, $4)`,
    [id, workflowName, status, `WO_ID=${woId}`]
  );
}

async function seedCodebase(): Promise<void> {
  await getDatabase().query(
    `INSERT INTO remote_agent_codebases (id, name, repository_url, default_cwd)
     VALUES ('codebase', $1, $2, $3)`,
    [REPO, `https://github.com/${REPO}.git`, process.cwd()]
  );
}

async function expectNoCascadeFile(key: string): Promise<void> {
  expect(await readCascadeRecord(key, join(process.cwd(), 'cascade-runs'))).toBeNull();
}

function externalStubs(current: Harness, fireGate: Promise<void>): CascadeDeps {
  const fire: NonNullable<CascadeDeps['fire']> = async options => {
    current.fireCount += 1;
    if (current.fireMode === 'throw') throw new Error('fire must not be called');
    await fireGate;
    if (current.insertFiredRun) await seedRun('run-custody-1', options.workflowName, 'completed');
    return {
      ok: true,
      runId: 'run-custody-1',
      conversationId: 'conversation',
      infraError: null,
    };
  };
  const poll: NonNullable<CascadeDeps['poll']> = async options => ({
    runId: options.runId,
    terminalStatus: 'completed',
    validatorVerdict: 'satisfied',
    prUrl: 'https://example.test/pr/1',
    prMergeable: true,
    servedModelId: null,
    rawMetadata: {},
  });
  const judge: NonNullable<CascadeDeps['judge']> = () => ({
    pass: true,
    reason: 'fake pass',
    cancelled: false,
    validatorVerdict: 'satisfied',
    prOpened: true,
    prMergeable: true,
    terminalStatus: 'completed',
  });
  return {
    readWoSpec: async () => current.specText,
    findWoClaim: async () => null,
    listOpenWoPullRequests: async () => [],
    fetchNodeTimeouts: async () => ({}),
    fire,
    poll,
    judge,
    escalate: async () => {
      throw new Error('escalate must not be called');
    },
    specRepair: async () => {
      throw new Error('specRepair must not be called');
    },
    cancel: async () => {
      throw new Error('cancel must not be called');
    },
    readRunDetail: async () => null,
    handleConflictOnly: async () => {
      throw new Error('handleConflictOnly must not be called');
    },
  };
}

function buildHarness(B: number): Harness {
  let phase = 1;
  let openFireGate: () => void = () => undefined;
  const fireGate = new Promise<void>(resolve => {
    openFireGate = resolve;
  });
  const current: Harness = {
    B,
    K: `tm:fire:${THREAD}:${B / 1_800_000}`,
    state: createTaskmasterState(60_000),
    evidenceCalls: [],
    fetchCalls: [],
    acquireCount: 0,
    releaseCount: 0,
    cascadeCalls: 0,
    labels: ['wo', 'prio:P1'],
    fireCount: 0,
    kept: null,
    plantRefused: false,
    fireMode: 'throw',
    insertFiredRun: false,
    specText: null,
    retryRecordWrites: false,
    resolveFireGate: () => openFireGate(),
    deps: {} as TaskmasterDeps,
    runTick: async () => undefined,
  };
  const stubs = externalStubs(current, fireGate);
  const wrap = async (options: RunCascadeOptions): Promise<CascadeRunRecord> => {
    current.cascadeCalls += 1;
    current.cascadeLabels = options.labels;
    const loopAcquire = options.deps?.acquireWoLock;
    const loopRelease = options.deps?.releaseWoLock;
    if (!loopAcquire || !loopRelease) throw new Error('loop lock callbacks missing');
    const outDir = join(process.cwd(), 'cascade-runs');
    if (current.plantRefused) {
      const { beforeAdmission: _before, onAdmission: _on, deps: _deps, ...rest } = options;
      await runCascade({
        ...rest,
        outDir,
        deps: {
          ...options.deps,
          ...stubs,
          findWoClaim: async () => OPEN_CLAIM,
          acquireWoLock: async (woId, project, cascadeId) => ({
            acquired: true,
            path: 'fake',
            record: {
              woId,
              project,
              cascadeId,
              status: 'running',
              createdAt: new Date(0).toISOString(),
              updatedAt: new Date(0).toISOString(),
            },
          }),
          releaseWoLock: async () => undefined,
        },
      });
    }
    const retryingWrite: NonNullable<CascadeDeps['writeRecord']> = async (record, dir) => {
      for (let attempt = 1; ; attempt += 1) {
        try {
          return await writeRecord(record, dir);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EPERM' || attempt >= 40) throw error;
          await new Promise(resolve => setTimeout(resolve, 25));
        }
      }
    };
    const delegated = runCascade({
      ...options,
      outDir,
      deps: {
        ...options.deps,
        ...stubs,
        ...(current.retryRecordWrites ? { writeRecord: retryingWrite } : {}),
        findWoClaim: async () => null,
        acquireWoLock: async (woId, project, cascadeId, lockDir) => {
          current.acquireCount += 1;
          return loopAcquire(woId, project, cascadeId, lockDir);
        },
        releaseWoLock: async (woId, project, cascadeId, lockDir) => {
          current.releaseCount += 1;
          return loopRelease(woId, project, cascadeId, lockDir);
        },
      },
    });
    current.kept = delegated;
    return delegated;
  };
  current.deps = {
    now: () => new Date(B + phase * 1000),
    db: taskmasterDb,
    fireBudget: taskmasterDb,
    readFireCascadeEvidence: async identity =>
      readCascadeWorkflowEvidence(identity, {
        log: {
          warn: (fields, message) => {
            current.evidenceCalls.push([fields, message]);
          },
        },
      }),
    listUndeliveredRulings: async () => [],
    listRemediationCandidates: async () => [],
    listThreads: async () => [
      {
        ref: THREAD,
        priority: 'P1',
        lastActivityAt: new Date(B + 1000).toISOString(),
        recipient: 'xo',
        title: WO,
        ownerLogin: null,
        labels: current.labels,
        isUnclaimed: true,
        isBlocked: false,
        isHeld: false,
      },
    ],
    headroom: async () => ({
      state: 'OK',
      tokensRemaining: 500_000,
      isUnknown: false,
      source: 'local_artifacts',
      observedAt: new Date(B + 1000).toISOString(),
    }),
    getHealthSample: async () => null,
    getGithubIssueEvidence: async () => null,
    getPullRequestState: async () => null,
    getDispatchReceiptCutoverAt: async () => null,
    findEffectByIdempotencyKey: async () => null,
    checkFireEligibility: async () => ({
      eligible: true,
      evidence: {
        woId: WO,
        project: PROJECT,
        targetRepo: REPO,
        specVerifiedAt: new Date(B + 1000).toISOString(),
        noOpenOrMergedPr: true,
        expectedSpec: (() => {
          const pinned =
            current.pinnedSpecText === undefined ? current.specText : current.pinnedSpecText;
          return pinned === null ? EXPECTED_SPEC : { ...EXPECTED_SPEC, specHash: sha256Of(pinned) };
        })(),
      },
    }),
    checkExpectations: async () => undefined,
    escalationDelivery: {
      listIssueComments: async () => [],
      postIssueComment: async () => undefined,
      posterLogin: async () => 'taskmaster-bot',
      now: () => new Date(B + phase * 1000),
    },
    pageOperator: async () => undefined,
    createTask: (async () => ({
      id: 'dispatch-stub',
      status: 'queued',
    })) as TaskmasterDeps['createTask'],
    runCascade: wrap,
    readWoSpec: async () => current.specText,
  };
  current.runTick = async () => {
    await tick(current.state, current.deps);
    phase = 2;
  };
  return current;
}

describe('taskmaster fire custody through the real tick', () => {
  beforeEach(async () => {
    await closeDatabase();
    resetDatabase();
    resetGitHubApiMeterForTests();
    originalCwd = process.cwd();
    homeDir = mkdtempSync(join(tmpdir(), 'tm-custody-home-'));
    workDir = mkdtempSync(join(tmpdir(), 'tm-custody-work-'));
    process.env.ARCHON_HOME = homeDir;
    delete process.env.DATABASE_URL;
    process.chdir(workDir);
    expect(getDatabase().dialect).toBe('sqlite');
    await getDatabase().query("UPDATE tm_control SET pause_state = 'RUNNING' WHERE id = 1");
    const envKeys = [
      ...Object.keys(process.env).filter(key => key.startsWith('GITHUB_APP_')),
      'GITHUB_TOKEN',
      'GH_TOKEN',
      'CAULDRON_FIRE_REPO_WIP_CAP',
      'TASKMASTER_FIRE_MAX_PER_DAY',
      'TASKMASTER_FIRE_VERB_ENABLED',
      'CAULDRON_FOR_CODE',
    ];
    savedEnv = new Map(envKeys.map(key => [key, process.env[key]]));
    for (const key of envKeys) delete process.env[key];
    process.env.TASKMASTER_FIRE_VERB_ENABLED = '1';
    process.env.TASKMASTER_FIRE_MAX_PER_DAY = '5';
    // Existing cases run with the Cauldron-for-code switch explicitly on, so
    // their behavior is unchanged; the bdc-xo#7161 cases below turn it off.
    process.env.CAULDRON_FOR_CODE = 'on';
    setSeatUsageReaderForTests(async seats => {
      const readings: Partial<
        Record<(typeof seats)[number], ReturnType<typeof unknownSeatReading>>
      > = {};
      for (const seat of seats) readings[seat] = unknownSeatReading(seat, 'test');
      return readings;
    });
    unexpectedUrls = [];
    originalFetch = globalThis.fetch;
    const W = Date.now();
    const B = Math.floor(W / 1_800_000) * 1_800_000;
    harness = buildHarness(B);
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const method = (
        init?.method ?? (input instanceof Request ? input.method : 'GET')
      ).toUpperCase();
      harness.fetchCalls.push(`${method} ${url}`);
      if (!permittedPulls(method, url)) {
        unexpectedUrls.push(`${method} ${url}`);
        throw new Error(`unexpected fetch ${method} ${url}`);
      }
      return new Response(JSON.stringify([]), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;
  });

  afterEach(async () => {
    try {
      expect(unexpectedUrls).toEqual([]);
    } finally {
      globalThis.fetch = originalFetch;
      setSeatUsageReaderForTests(null);
      await flushGitHubApiMeter().catch(() => undefined);
      resetGitHubApiMeterForTests();
      for (const [key, value] of savedEnv) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      if (oldArchonHome === undefined) delete process.env.ARCHON_HOME;
      else process.env.ARCHON_HOME = oldArchonHome;
      if (oldDatabaseUrl === undefined) delete process.env.DATABASE_URL;
      else process.env.DATABASE_URL = oldDatabaseUrl;
      if (originalCwd) process.chdir(originalCwd);
      await closeDatabase();
      resetDatabase();
      if (homeDir) removeTempDirWithRetry(homeDir);
      if (workDir) removeTempDirWithRetry(workDir);
      homeDir = '';
      workDir = '';
    }
  });

  test('history reconciliation seeds the pending key and pending scope holds the new fire', async () => {
    const key = 'tm:fire:seeded-pending';
    const seeded = await taskmasterDb.recordAction({
      thread_ref: SEEDED_THREAD,
      action_type: 'fire_cauldron',
      proposal_json: JSON.stringify({
        type: 'fire_cauldron',
        threadRef: SEEDED_THREAD,
        recipient: 'operator',
        body: 'seeded pending custody',
        idempotencyKey: key,
        actsImmediately: true,
        cascadeId: key,
        fireEvidence: { woId: WO, project: PROJECT },
      }),
      idempotency_key: key,
      proof_deadline_at: new Date(harness.B + 86_400_000).toISOString(),
      outcome: 'pending',
    });
    await harness.runTick();
    const rows = await admissions();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      action_key: key,
      journal_id: seeded.id,
      source_thread_ref: SEEDED_THREAD,
      owner_token: 'legacy-reconciliation',
      cascade_id: key,
      state: 'unknown',
      admitted_at: null,
      utc_day: seeded.created_at.slice(0, 10),
      reserved_at: seeded.created_at,
    });
    expect(await journalByKey(harness.K)).toBeUndefined();
    expect(rows.some(row => row.action_key === harness.K)).toBe(false);
    expect(await claims()).toEqual([]);
    expect(harness.cascadeCalls).toBe(0);
    expect(harness.acquireCount).toBe(0);
    expect(harness.releaseCount).toBe(0);
    expect(harness.fetchCalls).toEqual([]);
    const held = await journalByKey(key);
    expect(held?.outcome).toBe('pending');
    expect(proposalOf(held!).fireHoldReason).toBe('cascade-evidence-unknown');
    expect(harness.evidenceCalls).toEqual([
      [{ cause: 'missing_cascade_record' }, 'missing_cascade_record'],
    ]);
  });

  test('a pending row without custody evidence holds closed and suppresses every fire', async () => {
    const key = 'tm:fire:seeded-malformed';
    const seeded = await taskmasterDb.recordAction({
      thread_ref: SEEDED_THREAD,
      action_type: 'fire_cauldron',
      proposal_json: JSON.stringify({
        type: 'fire_cauldron',
        threadRef: SEEDED_THREAD,
        recipient: 'operator',
        body: 'seeded malformed custody',
        idempotencyKey: key,
        actsImmediately: true,
        cascadeId: key,
        project: 'other-project',
      }),
      idempotency_key: key,
      proof_deadline_at: new Date(harness.B + 86_400_000).toISOString(),
      outcome: 'pending',
    });
    await harness.runTick();
    const rows = await admissions();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      action_key: key,
      journal_id: seeded.id,
      source_thread_ref: SEEDED_THREAD,
      owner_token: 'legacy-reconciliation',
      cascade_id: key,
      state: 'unknown',
      admitted_at: null,
      utc_day: seeded.created_at.slice(0, 10),
      reserved_at: seeded.created_at,
    });
    expect(await journalByKey(harness.K)).toBeUndefined();
    expect(await claims()).toEqual([]);
    expect(harness.cascadeCalls).toBe(0);
    expect(harness.acquireCount).toBe(0);
    expect(harness.releaseCount).toBe(0);
    expect(harness.fetchCalls).toEqual([]);
    const held = await journalByKey(key);
    expect(held?.outcome).toBe('pending');
    expect(proposalOf(held!).fireHoldReason).toBe('cascade-evidence-unknown');
    expect(harness.evidenceCalls).toEqual([]);
  });

  test('an active holder blocks before the guard and a second tick does not settle', async () => {
    await seedConversation();
    await seedRun('holder-run', 'holder-workflow', 'running');
    await acquireWoClaim(
      {
        woId: WO,
        project: PROJECT,
        cascadeId: 'holder-cascade',
        holder: 't3',
        now: new Date(harness.B).toISOString(),
      },
      getDatabase()
    );
    const holderBefore = (await claims())[0];
    const runBefore = (await runs())[0];
    await harness.runTick();
    const journal = await journalByKey(harness.K);
    expect(journal?.outcome).toBe('expired');
    expect(proposalOf(journal!).noFireReason).toBe('blocked');
    const rows = await admissions();
    expect(rows).toHaveLength(1);
    assertAdmissionMatchesJournal(rows[0]!, journal!);
    expect(rows[0]).toMatchObject({ state: 'released', admitted_at: null });
    expect(await readCascadeRecord(harness.K, join(process.cwd(), 'cascade-runs'))).toBeNull();
    expect(await claims()).toEqual([holderBefore]);
    expect(await runs()).toEqual([runBefore]);
    expect(harness.acquireCount).toBe(1);
    expect(harness.releaseCount).toBe(0);
    expect(harness.fireCount).toBe(0);
    expect(harness.fetchCalls).toEqual([]);
    expect(harness.cascadeCalls).toBe(1);
    const released = JSON.stringify(rows[0]);
    await harness.runTick();
    expect(await journalByKey(harness.K)).toMatchObject({
      id: journal!.id,
      outcome: 'expired',
    });
    expect(JSON.stringify((await admissions())[0])).toBe(released);
    expect(await runs()).toEqual([runBefore]);
    expect(await claims()).toEqual([holderBefore]);
    expect(harness.cascadeCalls).toBe(1);
    expect(harness.fireCount).toBe(0);
    expect(harness.fetchCalls).toEqual([]);
  });

  test('two other claims defer at the repository cap and only the budget reservation is released', async () => {
    await seedCodebase();
    const now = new Date(harness.B).toISOString();
    await acquireWoClaim(
      {
        woId: 'WO-OTHER-01',
        project: PROJECT,
        cascadeId: 'other-1',
        holder: 't3',
        now,
        targetRepo: REPO,
      },
      getDatabase()
    );
    await acquireWoClaim(
      {
        woId: 'WO-OTHER-02',
        project: PROJECT,
        cascadeId: 'other-2',
        holder: 't3',
        now,
        targetRepo: REPO,
      },
      getDatabase()
    );
    const others = await claims();
    await harness.runTick();
    await expect(harness.kept).rejects.toBeInstanceOf(Error);
    const journal = await journalByKey(harness.K);
    expect(journal?.outcome).toBe('deferred');
    const proposal = proposalOf(journal!);
    expect(proposal.reason).toBe('repo_wip_cap');
    expect(proposal.wip).toMatchObject({ active: 2, cap: 2 });
    const rows = await admissions();
    expect(rows).toHaveLength(1);
    assertAdmissionMatchesJournal(rows[0]!, journal!);
    expect(rows[0]).toMatchObject({ state: 'released', admitted_at: null });
    expect(harness.acquireCount).toBe(1);
    expect(harness.releaseCount).toBe(0);
    expect(harness.fireCount).toBe(0);
    expect(harness.fetchCalls.length).toBeGreaterThan(0);
    expect(await claims()).toEqual(others);
    expect((await claims()).some(row => row.wo_id === WO)).toBe(false);
    await expectNoCascadeFile(harness.K);
  });

  test('an invalid repository cap defers before any GitHub read', async () => {
    await seedCodebase();
    process.env.CAULDRON_FIRE_REPO_WIP_CAP = '0';
    await harness.runTick();
    await expect(harness.kept).rejects.toBeInstanceOf(Error);
    const journal = await journalByKey(harness.K);
    expect(journal?.outcome).toBe('deferred');
    expect(proposalOf(journal!).reason).toBe('repo_wip_invalid_cap');
    const rows = await admissions();
    expect(rows).toHaveLength(1);
    assertAdmissionMatchesJournal(rows[0]!, journal!);
    expect(rows[0]).toMatchObject({ state: 'released', admitted_at: null });
    expect(harness.acquireCount).toBe(1);
    expect(harness.releaseCount).toBe(0);
    expect(harness.fetchCalls).toEqual([]);
    expect(harness.fireCount).toBe(0);
    expect(await claims()).toEqual([]);
    await expectNoCascadeFile(harness.K);
  });

  test('a missing codebase binding defers before any GitHub read', async () => {
    await harness.runTick();
    await expect(harness.kept).rejects.toBeInstanceOf(Error);
    const journal = await journalByKey(harness.K);
    expect(journal?.outcome).toBe('deferred');
    expect(proposalOf(journal!).reason).toBe('repo_wip_unavailable');
    const rows = await admissions();
    expect(rows).toHaveLength(1);
    assertAdmissionMatchesJournal(rows[0]!, journal!);
    expect(rows[0]).toMatchObject({ state: 'released', admitted_at: null });
    expect(harness.acquireCount).toBe(1);
    expect(harness.releaseCount).toBe(0);
    expect(harness.fetchCalls).toEqual([]);
    expect(harness.fireCount).toBe(0);
    expect((await claims()).some(row => row.wo_id === WO)).toBe(false);
    await expectNoCascadeFile(harness.K);
  });

  test('an admitted fire settles, releases the claim, and the next tick marks the journal sent', async () => {
    await seedCodebase();
    await seedConversation();
    harness.fireMode = 'gated';
    harness.insertFiredRun = true;
    await harness.runTick();
    const journal = await journalByKey(harness.K);
    expect(journal?.outcome).toBe('pending');
    expect(proposalOf(journal!).fireHoldReason).toBe('cascade-evidence-unknown');
    const admitted = (await admissions())[0];
    expect(admitted).toMatchObject({
      state: 'admitted',
      journal_id: journal!.id,
      action_key: harness.K,
      cascade_id: harness.K,
    });
    expect(admitted?.admitted_at).toEqual(expect.any(String));
    assertAdmissionMatchesJournal(admitted!, journal!);
    expect((await claims())[0]).toMatchObject({
      wo_id: WO,
      cascade_id: harness.K,
      holder: 'taskmaster',
    });
    expect(harness.evidenceCalls).toEqual([
      [{ cause: 'unproven_workflow_run' }, 'unproven_workflow_run'],
    ]);
    harness.resolveFireGate();
    const finished = await harness.kept;
    expect(finished?.attempts).toHaveLength(1);
    expect(finished?.attempts[0]?.runId).toBe('run-custody-1');
    const stored = await readCascadeRecord(harness.K, join(process.cwd(), 'cascade-runs'));
    expect(stored?.attempts.map(attempt => attempt.runId)).toEqual(['run-custody-1']);
    expect(harness.fireCount).toBe(1);
    expect(harness.acquireCount).toBe(1);
    expect(harness.releaseCount).toBe(1);
    expect((await claims())[0]).toMatchObject({
      wo_id: WO,
      cascade_id: harness.K,
      state: 'released',
    });
    await harness.runTick();
    const sent = await journalByKey(harness.K);
    expect(sent?.outcome).toBe('sent');
    expect(proposalOf(sent!).runId).toBe('run-custody-1');
    const settled = (await admissions())[0];
    expect(settled?.state).toBe('admitted');
    expect(JSON.parse(settled?.run_ids_json ?? 'null')).toEqual(['run-custody-1']);
    assertAdmissionMatchesJournal(settled!, sent!);
    expect(harness.cascadeCalls).toBe(1);
    expect(harness.fireCount).toBe(1);
    expect(harness.evidenceCalls).toEqual([
      [{ cause: 'unproven_workflow_run' }, 'unproven_workflow_run'],
    ]);
  });

  test('an admitted fire without a workflow row retains the claim and stays pending', async () => {
    await seedCodebase();
    await seedConversation();
    harness.fireMode = 'gated';
    harness.insertFiredRun = false;
    await harness.runTick();
    const journal = await journalByKey(harness.K);
    expect(journal?.outcome).toBe('pending');
    expect(proposalOf(journal!).fireHoldReason).toBe('cascade-evidence-unknown');
    expect(harness.evidenceCalls).toEqual([
      [{ cause: 'unproven_workflow_run' }, 'unproven_workflow_run'],
    ]);
    const admitted = (await admissions())[0];
    assertAdmissionMatchesJournal(admitted!, journal!);
    expect(admitted?.state).toBe('admitted');
    expect(admitted?.admitted_at).toEqual(expect.any(String));
    harness.resolveFireGate();
    await harness.kept;
    expect(harness.fireCount).toBe(1);
    expect(harness.acquireCount).toBe(1);
    expect(harness.releaseCount).toBe(1);
    expect((await claims())[0]).toMatchObject({
      wo_id: WO,
      cascade_id: harness.K,
      state: 'active',
      retained_reason: 'run_not_terminal',
    });
    expect(JSON.parse((await claims())[0]?.run_ids_json ?? 'null')).toEqual(['run-custody-1']);
    await harness.runTick();
    const still = await journalByKey(harness.K);
    expect(still?.outcome).toBe('pending');
    expect(harness.evidenceCalls).toEqual([
      [{ cause: 'unproven_workflow_run' }, 'unproven_workflow_run'],
      [{ cause: 'unproven_workflow_run' }, 'unproven_workflow_run'],
    ]);
    expect(harness.cascadeCalls).toBe(1);
    expect(harness.fireCount).toBe(1);
    assertAdmissionMatchesJournal((await admissions())[0]!, still!);
  });

  test('a reused refused record stays pending, unknown, and charged', async () => {
    await seedCodebase();
    harness.plantRefused = true;
    await harness.runTick();
    await harness.kept;
    const journal = await journalByKey(harness.K);
    expect(journal?.outcome).toBe('pending');
    expect(proposalOf(journal!).fireHoldReason).toBe('admission-uncertain');
    const row = (await admissions())[0];
    assertAdmissionMatchesJournal(row!, journal!);
    expect(row?.state).toBe('unknown');
    expect(row?.admitted_at).toEqual(expect.any(String));
    expect((await claims())[0]).toMatchObject({
      wo_id: WO,
      cascade_id: harness.K,
      holder: 'taskmaster',
      state: 'released',
    });
    expect(harness.acquireCount).toBe(1);
    expect(harness.releaseCount).toBe(1);
    expect(harness.fireCount).toBe(0);
    expect(harness.cascadeCalls).toBe(1);
    expect(harness.fetchCalls.length).toBeGreaterThan(0);
  });

  // bdc-xo#7161: the Cauldron-for-code switch. Off (unset or anything but `on`)
  // refuses a code WO before the daily-cap reservation, the cascade, the lock or
  // any fire; the custody row expires naming the switch and is not retried.
  function captureConsoleLog(): { lines: string[]; restore: () => void } {
    const lines: string[] = [];
    const spy = spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
      lines.push(args.map(String).join(' '));
    });
    return { lines, restore: () => spy.mockRestore() };
  }

  async function tickAndSettle(): Promise<string[]> {
    const captured = captureConsoleLog();
    try {
      await harness.runTick();
      harness.resolveFireGate();
      await harness.kept?.catch(() => undefined);
    } finally {
      captured.restore();
    }
    return captured.lines;
  }

  async function expectSwitchRefusal(lines: string[], classSources: string[]): Promise<void> {
    expect(lines.filter(line => line.includes('[smart-cauldron] Firing'))).toEqual([]);
    expect(harness.fireCount).toBe(0);
    expect(await runs()).toEqual([]);
    const journal = await journalByKey(harness.K);
    expect(journal?.outcome).toBe('expired');
    const proposal = proposalOf(journal!);
    expect(proposal.noFireReason).toBe('refused');
    expect(proposal.refusalReason).toEqual({
      reason: 'cauldron-for-code-off',
      switchName: 'CAULDRON_FOR_CODE',
      classSources,
    });
    expect(proposal.fireHoldReason).toBeUndefined();
    // Refused before the reservation: no daily-cap row was ever taken.
    expect(await admissions()).toEqual([]);
    expect(await claims()).toEqual([]);
    expect(harness.acquireCount).toBe(0);
    expect(harness.cascadeCalls).toBe(0);
    await expectNoCascadeFile(harness.K);
  }

  test('switch off: a code WO in pending-fire custody fires nothing, makes no run row, and expires naming the switch', async () => {
    delete process.env.CAULDRON_FOR_CODE;
    harness.specText = '# WO-TEST-CUSTODY-01\n\nWO Class: CODE\n';
    await seedCodebase();
    await seedConversation();
    harness.fireMode = 'gated';
    harness.insertFiredRun = true;
    harness.retryRecordWrites = true;
    const lines = await tickAndSettle();
    await expectSwitchRefusal(lines, ['spec:code']);
    // The next tick does not retry the expired row.
    const again = await tickAndSettle();
    expect(again.filter(line => line.includes('[smart-cauldron] Firing'))).toEqual([]);
    expect(harness.cascadeCalls).toBe(0);
    expect(harness.fireCount).toBe(0);
    expect(await runs()).toEqual([]);
    expect((await journalByKey(harness.K))?.outcome).toBe('expired');
  });

  test('switch off: an unknown class (spec unreadable) is refused as code', async () => {
    process.env.CAULDRON_FOR_CODE = 'off';
    harness.specText = null;
    await seedCodebase();
    await seedConversation();
    harness.fireMode = 'gated';
    harness.insertFiredRun = true;
    harness.retryRecordWrites = true;
    const lines = await tickAndSettle();
    // The pinned spec cannot be read back, so its class cannot be verified.
    await expectSwitchRefusal(lines, ['spec:pinned-revision-unverified']);
  });

  test('switch off: a code label overrides a non-code spec (labels are forwarded)', async () => {
    delete process.env.CAULDRON_FOR_CODE;
    harness.specText = '# WO-TEST-CUSTODY-01\n\nWO Class: DOCUMENTATION-ONLY\n';
    harness.labels = ['wo', 'prio:P1', 'class:code'];
    await seedCodebase();
    await seedConversation();
    harness.fireMode = 'gated';
    harness.insertFiredRun = true;
    harness.retryRecordWrites = true;
    const lines = await tickAndSettle();
    await expectSwitchRefusal(lines, ['label:code', 'spec:documentation-only']);
  });

  test('switch off: a spec read that differs from the pinned spec is refused', async () => {
    delete process.env.CAULDRON_FOR_CODE;
    // Eligibility pinned a CODE spec; main now says DOCUMENTATION-ONLY.
    harness.pinnedSpecText = '# WO-TEST-CUSTODY-01\n\nWO Class: CODE\n';
    harness.specText = '# WO-TEST-CUSTODY-01\n\nWO Class: DOCUMENTATION-ONLY\n';
    await seedCodebase();
    await seedConversation();
    harness.fireMode = 'gated';
    harness.insertFiredRun = true;
    harness.retryRecordWrites = true;
    const lines = await tickAndSettle();
    await expectSwitchRefusal(lines, ['spec:pinned-revision-unverified']);
  });

  test('switch off: a row another writer already moved is left alone and not counted', async () => {
    delete process.env.CAULDRON_FOR_CODE;
    harness.specText = '# WO-TEST-CUSTODY-01\n\nWO Class: CODE\n';
    await seedCodebase();
    await seedConversation();
    harness.fireMode = 'gated';
    harness.insertFiredRun = true;
    harness.retryRecordWrites = true;
    // Another writer moves the pending row between the tick's read and its write.
    const original = harness.deps.readWoSpec!;
    harness.deps.readWoSpec = async woId => {
      await getDatabase().query(
        "UPDATE tm_journal SET outcome = 'deferred' WHERE action_type = 'fire_cauldron' AND outcome = 'pending'"
      );
      return original(woId);
    };
    const result = await tick(harness.state, harness.deps);
    expect(result.expired).toBe(0);
    const journal = await journalByKey(harness.K);
    expect(journal?.outcome).toBe('deferred');
    expect(proposalOf(journal!).refusalReason).toBeUndefined();
    expect(harness.cascadeCalls).toBe(0);
    expect(harness.fireCount).toBe(0);
  });

  test('switch off: a non-code WO still fires', async () => {
    delete process.env.CAULDRON_FOR_CODE;
    harness.specText = '# WO-TEST-CUSTODY-01\n\nWO Class: DOCUMENTATION-ONLY\n';
    await seedCodebase();
    await seedConversation();
    harness.fireMode = 'gated';
    harness.insertFiredRun = true;
    harness.retryRecordWrites = true;
    const lines = await tickAndSettle();
    expect(lines.filter(line => line.includes('[smart-cauldron] Firing'))).toHaveLength(1);
    expect(harness.fireCount).toBe(1);
    expect((await runs()).map(row => row.id)).toEqual(['run-custody-1']);
    expect((await journalByKey(harness.K))?.outcome).toBe('pending');
  });

  test('switch on: issue labels do not reach cascade routing (bdc-xo#7161 R3-1)', async () => {
    process.env.CAULDRON_FOR_CODE = 'on';
    harness.specText = '# WO-TEST-CUSTODY-01\n\nWO Class: CODE\n';
    harness.labels = ['wo', 'prio:P1', 'area:auth'];
    await seedCodebase();
    await seedConversation();
    harness.fireMode = 'gated';
    harness.insertFiredRun = true;
    harness.retryRecordWrites = true;
    await tickAndSettle();
    expect(harness.cascadeCalls).toBe(1);
    expect(harness.cascadeLabels).toBeUndefined();
  });

  test('switch on: a code WO fires exactly as before', async () => {
    process.env.CAULDRON_FOR_CODE = 'on';
    harness.specText = '# WO-TEST-CUSTODY-01\n\nWO Class: CODE\n';
    await seedCodebase();
    await seedConversation();
    harness.fireMode = 'gated';
    harness.insertFiredRun = true;
    harness.retryRecordWrites = true;
    const lines = await tickAndSettle();
    expect(lines.filter(line => line.includes('[smart-cauldron] Firing'))).toHaveLength(1);
    expect(harness.fireCount).toBe(1);
    expect((await runs()).map(row => row.id)).toEqual(['run-custody-1']);
    expect((await journalByKey(harness.K))?.outcome).toBe('pending');
  });

  test('reserveAutomaticFire rejects a journal id the tick did not create', async () => {
    const control = await queryRows<{ epoch: number | string }>(
      'SELECT epoch FROM tm_control WHERE id = 1'
    );
    let caught: unknown;
    try {
      await reserveAutomaticFire({
        actionKey: 'tm:fire:missing-journal',
        journalId: 'no-such-journal',
        sourceThreadRef: THREAD,
        ownerToken: 'custody-test',
        cascadeId: 'tm:fire:missing-journal',
        epoch: Number(control[0]?.epoch),
        limit: 5,
        now: new Date(harness.B + 1000).toISOString(),
      });
    } catch (error) {
      caught = error;
    }
    if (!(caught instanceof Error)) {
      throw new Error('reserveAutomaticFire resolved instead of rejecting a missing journal');
    }
    expect(caught.message.toLowerCase()).toContain('foreign key');
    expect(
      await queryRows('SELECT journal_id FROM tm_fire_admissions WHERE journal_id = $1', [
        'no-such-journal',
      ])
    ).toEqual([]);
  });
});
