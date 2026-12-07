import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import { createHash } from 'crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { Database } from 'bun:sqlite';
import { readFileSync } from 'fs';
import { SqliteAdapter } from '../../packages/core/src/db/adapters/sqlite';

// Hermetic: every test gets its own sqlite file; production is never contacted.
let db: SqliteAdapter;
let currentDbPath = '';

mock.module('../../packages/core/src/db/connection', () => ({
  getDatabase: () => db,
  closeDatabase: async () => {},
}));

import {
  defaultDeps,
  expireStaleFireCustody,
  parseArgs,
  SOURCE,
  type ExpireDeps,
  type ExpireOptions,
} from './expire-stale-fire-custody';
import {
  authorizeAutomaticFire,
  reserveAutomaticFire,
  transitionPendingFireAction,
} from '../../packages/core/src/db/taskmaster';

const SCRIPT = join(import.meta.dir, 'expire-stale-fire-custody.ts');

interface JournalRow {
  id: string;
  thread_ref: string;
  action_type: string;
  outcome: string;
  proposal_json: string;
  idempotency_key: string | null;
}

function fireProposal(woId: string, cascadeId = `cascade-${woId}`): string {
  return JSON.stringify({
    type: 'fire_cauldron',
    threadRef: 'thinmansoftware/bdc-xo#4021',
    recipient: 'cauldron',
    body: 'fire',
    idempotencyKey: cascadeId,
    actsImmediately: true,
    fireEvidence: { woId, targetRepo: 'bdc-harness', project: 'bdc-harness' },
    cascadeId,
    fireHoldReason: 'cascade-evidence-unknown',
  });
}

async function seedJournal(
  target: SqliteAdapter,
  row: { id: string; action_type?: string; outcome?: string; proposal_json?: string }
): Promise<void> {
  await target.query(
    `INSERT INTO tm_journal (id, created_at, thread_ref, action_type, proposal_json, idempotency_key, outcome)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [
      row.id,
      '2026-11-23T07:38:40.624Z',
      'thinmansoftware/bdc-xo#4021',
      row.action_type ?? 'fire_cauldron',
      row.proposal_json ?? fireProposal('WO-HARNESS-STALE-01'),
      `key-${row.id}`,
      row.outcome ?? 'pending',
    ]
  );
}

async function seedRun(
  target: SqliteAdapter,
  run: { id: string; status: string; user_message?: string; metadata?: string }
): Promise<void> {
  await target.query(
    `INSERT OR IGNORE INTO remote_agent_conversations (id, platform_type, platform_conversation_id)
     VALUES ('conv-1', 'web', 'conv-1')`
  );
  await target.query(
    `INSERT INTO remote_agent_workflow_runs (id, conversation_id, workflow_name, user_message, status, metadata)
     VALUES ($1, 'conv-1', 'bdc-feature-development', $2, $3, $4)`,
    [run.id, run.user_message ?? 'unrelated', run.status, run.metadata ?? '{}']
  );
}

async function seedAuthority(target: SqliteAdapter, runId: string, woId: string): Promise<void> {
  await target.query(
    `INSERT INTO remote_agent_run_authorities (run_id, dispatch_id, wo_id, spec_source, spec_revision,
       spec_hash, workflow_name, codebase_id, canonical_remote, base_branch, base_sha, run_scope_sha,
       head_branch, worktree_path, workflow_revision, bundle_revision, engine_revision, created_at)
     VALUES ($1, $2, $3, 's', 'r', 'h', 'bdc-feature-development', 'c', 'remote', 'dev', 'b', 'r', 'h',
       '/w', 'w', 'b', 'e', '2026-12-06T00:00:00.000Z')`,
    [runId, `dispatch-${runId}`, woId]
  );
}

async function seedAdmission(
  target: SqliteAdapter,
  a: { journalId: string; cascadeId: string; state: string; updatedAt: string; runIds?: string[] }
): Promise<void> {
  await target.query(
    `INSERT INTO tm_fire_admissions (action_key, journal_id, source_thread_ref, owner_token, cascade_id,
       utc_day, state, reserved_at, admitted_at, updated_at, run_ids_json)
     VALUES ($1, $2, 'thinmansoftware/bdc-xo#4021', 'owner', $3, $4, $5, $6, $7, $6, $8)`,
    [
      `action-${a.journalId}`,
      a.journalId,
      a.cascadeId,
      a.updatedAt.slice(0, 10),
      a.state,
      a.updatedAt,
      a.state === 'admitted' ? a.updatedAt : null,
      JSON.stringify(a.runIds ?? []),
    ]
  );
}

/** A minimal raw sqlite file (not bootstrapped): any adapter bootstrap or write changes its bytes. */
function writeMinimalFixture(path: string): void {
  const raw = new Database(path);
  raw.run(`CREATE TABLE tm_journal (id TEXT PRIMARY KEY, created_at TEXT, thread_ref TEXT,
    action_type TEXT, proposal_json TEXT, idempotency_key TEXT, outcome TEXT)`);
  raw.run(`CREATE TABLE remote_agent_workflow_runs (id TEXT PRIMARY KEY, status TEXT,
    user_message TEXT, metadata TEXT)`);
  raw.run('CREATE TABLE remote_agent_run_authorities (run_id TEXT PRIMARY KEY, wo_id TEXT)');
  raw.run(`CREATE TABLE tm_fire_admissions (journal_id TEXT, cascade_id TEXT, state TEXT,
    updated_at TEXT, run_ids_json TEXT)`);
  const insert = raw.prepare(
    `INSERT INTO tm_journal VALUES ('row-cli', '2026-11-23T07:38:40.624Z',
     'thinmansoftware/bdc-xo#4021', 'fire_cauldron', ?, 'key-row-cli', 'pending')`
  );
  insert.run(fireProposal('WO-HARNESS-STALE-01'));
  insert.finalize();
  raw.close();
}

function fileHash(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

async function journal(id: string): Promise<JournalRow> {
  const result = await db.query<JournalRow>('SELECT * FROM tm_journal WHERE id = $1', [id]);
  const row = result.rows[0];
  if (!row) throw new Error(`missing row ${id}`);
  return row;
}

async function auditRows(id: string): Promise<JournalRow[]> {
  const result = await db.query<JournalRow>('SELECT * FROM tm_journal WHERE idempotency_key = $1', [
    `tm:operator-expiry:${id}`,
  ]);
  return [...result.rows];
}

async function snapshot(): Promise<string> {
  const result = await db.query<JournalRow>('SELECT * FROM tm_journal ORDER BY id');
  return JSON.stringify(result.rows);
}

function opts(ids: string[], confirm = false): ExpireOptions {
  return { ids, confirm, actor: 'xo', reason: confirm ? 'XO ruling bdc-xo 7161' : null };
}

// The script's real default deps (real SQL through the mocked connection); only the clock
// and the printer are replaced, plus whatever a test overrides to inject a fault.
function deps(overrides: Partial<ExpireDeps> = {}): ExpireDeps {
  return {
    ...defaultDeps(),
    // No cascade records unless a test supplies them (the default reads ./cascade-runs).
    readCascadeRunIds: async () => [],
    now: () => '2026-12-06T22:00:00.000Z',
    print: () => {},
    ...overrides,
  };
}

function freshDbPath(): string {
  return join(
    tmpdir(),
    `.test-expire-custody-${Date.now()}-${Math.random().toString(36).slice(2)}.db`
  );
}

beforeEach(() => {
  currentDbPath = freshDbPath();
  db = new SqliteAdapter(currentDbPath);
});

afterEach(async () => {
  await db.close();
  for (const suffix of ['', '-wal', '-shm']) {
    try {
      unlinkSync(currentDbPath + suffix);
    } catch {
      /* may not exist */
    }
  }
});

describe('expire-stale-fire-custody', () => {
  test('(a) dry run changes nothing and prints the plan', async () => {
    await seedJournal(db, { id: 'row-a' });
    const before = await snapshot();
    const lines: string[] = [];
    const summary = await expireStaleFireCustody(
      opts(['row-a']),
      deps({ print: l => lines.push(l) })
    );
    expect(await snapshot()).toBe(before);
    expect(summary.expired).toBe(0);
    const text = lines.join('\n');
    expect(text).toContain('[DRY-RUN]');
    expect(text).toContain('thread_ref=thinmansoftware/bdc-xo#4021');
    expect(text).toContain('created_at=2026-11-23T07:38:40.624Z');
    expect(text).toContain('wo=WO-HARNESS-STALE-01');
    expect(text).toContain('row-a -> would_expire');
    expect(text).toContain('pending_fire_before=1 pending_fire_after=1');
  });

  test('(a) CLI dry run reads read-only: the sqlite file is byte-identical after', () => {
    const home = mkdtempSync(join(tmpdir(), 'expire-custody-home-'));
    try {
      const dbFile = join(home, 'archon.db');
      writeMinimalFixture(dbFile);
      const before = fileHash(dbFile);
      const env = { ...process.env, ARCHON_HOME: home } as Record<string, string>;
      delete env.DATABASE_URL;
      const proc = Bun.spawnSync(['bun', '--no-env-file', SCRIPT, '--ids', 'row-cli'], {
        env,
        cwd: home,
      });
      const out = proc.stdout.toString();
      expect(proc.stderr.toString()).not.toContain('failed');
      expect(proc.exitCode).toBe(0);
      expect(out).toContain('row-cli -> would_expire');
      expect(out).toContain('EXPIRE_CUSTODY mode=DRY-RUN selected=1 expired=0');
      expect(fileHash(dbFile)).toBe(before);
      expect(existsSync(dbFile + '-wal')).toBe(false);
    } finally {
      rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });

  test('(b) no ids exits non-zero with usage and touches nothing', async () => {
    expect(parseArgs([])).toEqual({ ok: false, error: 'no journal ids given' });
    expect(parseArgs(['--confirm', '--reason', 'x']).ok).toBe(false);
    expect(parseArgs(['--all']).ok).toBe(false);
    expect(parseArgs(['--ids', 'a', '--confirm']).ok).toBe(false); // --reason required
    const home = mkdtempSync(join(tmpdir(), 'expire-custody-home-'));
    try {
      const env = { ...process.env, ARCHON_HOME: home } as Record<string, string>;
      delete env.DATABASE_URL;
      const proc = Bun.spawnSync(['bun', '--no-env-file', SCRIPT, '--confirm', '--reason', 'x'], {
        env,
        cwd: home,
      });
      expect(proc.exitCode).toBe(2);
      expect(proc.stderr.toString()).toContain('usage:');
    } finally {
      rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });

  for (const status of ['running', 'paused', 'pending']) {
    test(`(c) a row whose WO has a ${status} run is refused`, async () => {
      await seedJournal(db, { id: 'row-c' });
      await seedRun(db, {
        id: `run-${status}`,
        status,
        user_message: 'Build WO-HARNESS-STALE-01 now',
      });
      const before = await snapshot();
      const lines: string[] = [];
      const summary = await expireStaleFireCustody(
        opts(['row-c'], true),
        deps({ print: l => lines.push(l) })
      );
      expect(summary.refused).toBe(1);
      expect(summary.exitCode).toBe(1);
      expect(await snapshot()).toBe(before);
      expect(lines.join('\n')).toContain(`run-${status} status=${status}`);
    });
  }

  test('(c) a live run naming the WO only in metadata also refuses', async () => {
    await seedJournal(db, { id: 'row-c2' });
    await seedRun(db, {
      id: 'run-meta',
      status: 'running',
      metadata: JSON.stringify({ woId: 'WO-HARNESS-STALE-01' }),
    });
    const summary = await expireStaleFireCustody(opts(['row-c2'], true), deps());
    expect(summary.refused).toBe(1);
    expect((await journal('row-c2')).outcome).toBe('pending');
  });

  test('(c) a live run bound only by run authority wo_id is refused', async () => {
    await seedJournal(db, { id: 'row-auth' });
    await seedRun(db, { id: 'run-auth', status: 'running' });
    await seedAuthority(db, 'run-auth', 'WO-HARNESS-STALE-01');
    const summary = await expireStaleFireCustody(opts(['row-auth'], true), deps());
    expect(summary.refused).toBe(1);
    expect(summary.results[0]?.detail).toContain('run-auth status=running');
    expect((await journal('row-auth')).outcome).toBe('pending');
  });

  test('(c) a live run bound only by its cascade record attempt is refused', async () => {
    await seedJournal(db, { id: 'row-casc' });
    await seedRun(db, { id: 'run-casc', status: 'paused' });
    const asked: string[] = [];
    const summary = await expireStaleFireCustody(
      opts(['row-casc'], true),
      deps({
        readCascadeRunIds: async cascadeId => {
          asked.push(cascadeId);
          return cascadeId === 'cascade-WO-HARNESS-STALE-01' ? ['run-casc'] : [];
        },
      })
    );
    expect(summary.refused).toBe(1);
    expect(asked).toContain('key-row-casc'); // the journal idempotency key is also a cascade id
    expect((await journal('row-casc')).outcome).toBe('pending');
  });

  test('(c) the journal idempotency key is matched as a cascade id when proposal has none', async () => {
    const proposal = JSON.parse(fireProposal('WO-HARNESS-STALE-01')) as Record<string, unknown>;
    delete proposal.cascadeId;
    await seedJournal(db, { id: 'row-key', proposal_json: JSON.stringify(proposal) });
    await seedRun(db, { id: 'run-key', status: 'running', metadata: '{"cascade":"key-row-key"}' });
    const summary = await expireStaleFireCustody(opts(['row-key'], true), deps());
    expect(summary.refused).toBe(1);
  });

  test('(c) a cascade record read failure refuses (fail closed)', async () => {
    await seedJournal(db, { id: 'row-cerr' });
    const before = await snapshot();
    const summary = await expireStaleFireCustody(
      opts(['row-cerr'], true),
      deps({
        readCascadeRunIds: async () => {
          throw new Error('cascade_record_io_error');
        },
      })
    );
    expect(summary.refused).toBe(1);
    expect(await snapshot()).toBe(before);
  });

  test('(c) the default cascade reader follows resumeCascadeId through real record files', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'expire-custody-cascade-'));
    const writeRecord = (cascadeId: string, record: unknown): void => {
      const digest = createHash('sha256').update(cascadeId).digest('hex').slice(0, 24);
      const recordDir = join(dir, 'cascade-runs', `dispatch-${digest}`);
      mkdirSync(recordDir, { recursive: true });
      writeFileSync(join(recordDir, 'cascade-record.json'), JSON.stringify(record));
    };
    writeRecord('cascade-a', {
      attempts: [{ runId: 'run-1' }, { runId: null }],
      frontierApproval: { resumeCascadeId: 'cascade-b' },
    });
    writeRecord('cascade-b', { attempts: [{ runId: 'run-2' }] });
    const cwd = process.cwd();
    try {
      process.chdir(dir);
      const read = defaultDeps().readCascadeRunIds;
      expect(await read('cascade-a')).toEqual(['run-1', 'run-2']);
      expect(await read('cascade-missing')).toEqual([]);
    } finally {
      process.chdir(cwd);
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });

  test('(c) a reserved fire admission refuses (launch in flight, no run yet)', async () => {
    await seedJournal(db, { id: 'row-adm1' });
    await seedAdmission(db, {
      journalId: 'row-adm1',
      cascadeId: 'cascade-WO-HARNESS-STALE-01',
      state: 'reserved',
      updatedAt: '2026-11-23T07:38:41.000Z',
    });
    const summary = await expireStaleFireCustody(opts(['row-adm1'], true), deps());
    expect(summary.refused).toBe(1);
    expect(summary.results[0]?.detail).toContain('fire admission reserved');
    expect((await journal('row-adm1')).outcome).toBe('pending');
  });

  test('(c) a recent unknown admission refuses; a weeks-old unknown admission does not', async () => {
    await seedJournal(db, { id: 'row-adm2' });
    await seedAdmission(db, {
      journalId: 'row-adm2',
      cascadeId: 'cascade-WO-HARNESS-STALE-01',
      state: 'unknown',
      updatedAt: '2026-12-06T12:00:00.000Z',
    });
    const recent = await expireStaleFireCustody(opts(['row-adm2'], true), deps());
    expect(recent.refused).toBe(1);
    await db.query('UPDATE tm_fire_admissions SET updated_at = $1 WHERE journal_id = $2', [
      '2026-11-23T07:38:41.000Z',
      'row-adm2',
    ]);
    const stale = await expireStaleFireCustody(opts(['row-adm2'], true), deps());
    expect(stale.expired).toBe(1);
  });

  test('(c) a padded or blank admission run id refuses (fail closed)', async () => {
    await seedJournal(db, { id: 'row-adm4' });
    await seedAdmission(db, {
      journalId: 'row-adm4',
      cascadeId: 'other-cascade',
      state: 'admitted',
      updatedAt: '2026-11-23T07:38:41.000Z',
      runIds: [' run-x '],
    });
    const summary = await expireStaleFireCustody(opts(['row-adm4'], true), deps());
    expect(summary.refused).toBe(1);
    expect(summary.results[0]?.detail).toContain('fire_admission_run_ids_invalid');
  });

  test('(c) a live run bound only by an admission run id refuses', async () => {
    await seedJournal(db, { id: 'row-adm3' });
    await seedRun(db, { id: 'run-adm', status: 'running' });
    await seedAdmission(db, {
      journalId: 'row-adm3',
      cascadeId: 'other-cascade',
      state: 'admitted',
      updatedAt: '2026-11-23T07:38:41.000Z',
      runIds: ['run-adm'],
    });
    const summary = await expireStaleFireCustody(opts(['row-adm3'], true), deps());
    expect(summary.refused).toBe(1);
    expect(summary.results[0]?.detail).toContain('run-adm status=running');
  });

  test('(c) the default cascade reader rejects malformed or broken chains', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'expire-custody-cascade-'));
    const writeRecord = (cascadeId: string, record: unknown): void => {
      const digest = createHash('sha256').update(cascadeId).digest('hex').slice(0, 24);
      const recordDir = join(dir, 'cascade-runs', `dispatch-${digest}`);
      mkdirSync(recordDir, { recursive: true });
      writeFileSync(join(recordDir, 'cascade-record.json'), JSON.stringify(record));
    };
    writeRecord('bad-resume', { attempts: [], frontierApproval: { resumeCascadeId: 42 } });
    writeRecord('dangling', { attempts: [], frontierApproval: { resumeCascadeId: 'gone' } });
    writeRecord('bad-attempt', { attempts: [{ runId: 7 }] });
    writeRecord('array-attempt', { attempts: [[]] });
    writeRecord('array-approval', { attempts: [], frontierApproval: [] });
    const cwd = process.cwd();
    try {
      process.chdir(dir);
      const read = defaultDeps().readCascadeRunIds;
      expect(read('bad-resume')).rejects.toThrow('cascade_resume_link_invalid');
      expect(read('dangling')).rejects.toThrow('cascade_record_resume_missing');
      expect(read('bad-attempt')).rejects.toThrow('cascade_attempt_invalid');
      expect(read('array-attempt')).rejects.toThrow('cascade_attempt_invalid');
      expect(read('array-approval')).rejects.toThrow('cascade_frontier_approval_invalid');
      await Promise.allSettled(
        ['bad-resume', 'dangling', 'bad-attempt', 'array-attempt', 'array-approval'].map(read)
      );
    } finally {
      process.chdir(cwd);
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });

  test('(c) a completed run for the WO does not block expiry', async () => {
    await seedJournal(db, { id: 'row-c3' });
    await seedRun(db, { id: 'run-done', status: 'completed', user_message: 'WO-HARNESS-STALE-01' });
    const summary = await expireStaleFireCustody(opts(['row-c3'], true), deps());
    expect(summary.expired).toBe(1);
  });

  test('(c) a run table read failure refuses (fail closed)', async () => {
    await seedJournal(db, { id: 'row-c4' });
    const before = await snapshot();
    const summary = await expireStaleFireCustody(
      opts(['row-c4'], true),
      deps({
        listLiveRuns: async () => {
          throw new Error('no such table: remote_agent_workflow_runs');
        },
      })
    );
    expect(summary.refused).toBe(1);
    expect(summary.exitCode).toBe(1);
    expect(await snapshot()).toBe(before);
  });

  test('(d) a clean stale row is expired through compare-and-set with marker and one audit row', async () => {
    await seedJournal(db, { id: 'row-d' });
    let transitions = 0;
    const summary = await expireStaleFireCustody(
      opts(['row-d'], true),
      deps({
        transition: async (...args) => {
          transitions++;
          return transitionPendingFireAction(...args);
        },
      })
    );
    expect(transitions).toBe(1);
    expect(summary.expired).toBe(1);
    expect(summary.exitCode).toBe(0);
    expect(summary.pendingFireBefore).toBe(1);
    expect(summary.pendingFireAfter).toBe(0);
    const row = await journal('row-d');
    expect(row.outcome).toBe('expired');
    const proposal = JSON.parse(row.proposal_json) as Record<string, unknown>;
    expect(proposal.fireEvidence).toEqual({
      woId: 'WO-HARNESS-STALE-01',
      targetRepo: 'bdc-harness',
      project: 'bdc-harness',
    });
    expect(proposal.operatorExpiry).toEqual({
      actor: 'xo',
      reason: 'XO ruling bdc-xo 7161',
      expiredAt: '2026-12-06T22:00:00.000Z',
      source: SOURCE,
    });
    const audits = await auditRows('row-d');
    expect(audits.length).toBe(1);
    expect(audits[0]?.action_type).toBe('digest');
    const audit = JSON.parse(audits[0]?.proposal_json ?? '{}') as Record<string, unknown>;
    expect(audit.actor).toBe('xo');
    expect(audit.reason).toBe('XO ruling bdc-xo 7161');
    expect(audit.journal_id).toBe('row-d');
  });

  test('(e) a row whose proposal_json changed between read and write is left alone', async () => {
    await seedJournal(db, { id: 'row-e' });
    const changed = fireProposal('WO-HARNESS-STALE-01', 'cascade-new');
    const realRead = defaultDeps().readRow;
    let rewritten = false;
    const summary = await expireStaleFireCustody(
      opts(['row-e'], true),
      deps({
        // The script's read returns the old row; another writer (the loop) then rewrites
        // it before the script reaches its write.
        readRow: async id => {
          const row = await realRead(id);
          if (!rewritten) {
            rewritten = true;
            await db.query('UPDATE tm_journal SET proposal_json = $1 WHERE id = $2', [changed, id]);
          }
          return row;
        },
      })
    );
    expect(summary.changed).toBe(1);
    expect(summary.expired).toBe(0);
    expect(summary.exitCode).toBe(1);
    const row = await journal('row-e');
    expect(row.outcome).toBe('pending');
    expect(row.proposal_json).toBe(changed);
    expect((await auditRows('row-e')).length).toBe(0);
  });

  test('(f) a non-fire row and a non-pending fire row are skipped untouched', async () => {
    await seedJournal(db, { id: 'row-nudge', action_type: 'nudge', proposal_json: '{}' });
    await seedJournal(db, { id: 'row-sent', outcome: 'sent' });
    const before = await snapshot();
    const summary = await expireStaleFireCustody(opts(['row-nudge', 'row-sent'], true), deps());
    expect(summary.skipped).toBe(2);
    expect(summary.expired).toBe(0);
    expect(await snapshot()).toBe(before);
  });

  test('(f) an unknown id is reported not_found and exits non-zero', async () => {
    const summary = await expireStaleFireCustody(opts(['no-such-row'], true), deps());
    expect(summary.notFound).toBe(1);
    expect(summary.exitCode).toBe(1);
  });

  test('(g) re-running --confirm on an expired id writes no second audit row', async () => {
    await seedJournal(db, { id: 'row-g' });
    const first = await expireStaleFireCustody(opts(['row-g'], true), deps());
    expect(first.expired).toBe(1);
    const afterFirst = await snapshot();
    const second = await expireStaleFireCustody(opts(['row-g'], true), deps());
    expect(second.expired).toBe(0);
    expect(second.skipped).toBe(1);
    expect(second.exitCode).toBe(0);
    expect((await auditRows('row-g')).length).toBe(1);
    expect(await snapshot()).toBe(afterFirst);
  });

  test('(g) a failing audit insert rolls the expiry back: row stays pending, no audit', async () => {
    await seedJournal(db, { id: 'row-r' });
    const first = await expireStaleFireCustody(
      opts(['row-r'], true),
      deps({
        recordAudit: async () => {
          throw new Error('disk full');
        },
      })
    );
    expect(first.failed).toBe(1);
    expect(first.expired).toBe(0);
    expect(first.exitCode).toBe(1);
    expect((await journal('row-r')).outcome).toBe('pending');
    expect((await auditRows('row-r')).length).toBe(0);
    const second = await expireStaleFireCustody(opts(['row-r'], true), deps());
    expect(second.expired).toBe(1);
    expect((await auditRows('row-r')).length).toBe(1);
  });

  test('(g) audit repair for an expired row missing its audit keeps the marker attribution', async () => {
    const proposal = JSON.parse(fireProposal('WO-HARNESS-STALE-01')) as Record<string, unknown>;
    proposal.operatorExpiry = {
      source: SOURCE,
      actor: 'xo',
      reason: 'XO ruling bdc-xo 7161',
      expiredAt: '2026-12-06T22:00:00.000Z',
    };
    await seedJournal(db, {
      id: 'row-r2',
      outcome: 'expired',
      proposal_json: JSON.stringify(proposal),
    });
    const summary = await expireStaleFireCustody(
      { ids: ['row-r2'], confirm: true, actor: 'someone-else', reason: 'different reason' },
      deps({ now: () => '2026-12-07T09:00:00.000Z' })
    );
    expect(summary.exitCode).toBe(0);
    const audits = await auditRows('row-r2');
    expect(audits.length).toBe(1);
    const audit = JSON.parse(audits[0]?.proposal_json ?? '{}') as Record<string, unknown>;
    expect(audit.actor).toBe('xo');
    expect(audit.reason).toBe('XO ruling bdc-xo 7161');
    expect(audit.at).toBe('2026-12-06T22:00:00.000Z');
    expect(audit.kind).toBe('audit-repair');
  });

  // Overseer send-back 1 (F2). A second connection plays the live loop: it tries to
  // write a fire admission (or a run row) after this script has inspected the evidence
  // and before its compare-and-set. busy_timeout = 0, so a held write lock shows as
  // SQLITE_BUSY instead of a wait.
  for (const kind of ['admission', 'run'] as const) {
    test(`(i) a ${kind} insert from the live loop cannot land between evidence inspection and expiry`, async () => {
      await seedJournal(db, { id: 'row-i' });
      await seedRun(db, { id: 'run-seed', status: 'completed' }); // conversation row for the FK
      const loop = new Database(currentDbPath);
      loop.run('PRAGMA busy_timeout = 0');
      let insertDuringCheck = 'not-attempted' as 'landed' | 'blocked' | 'not-attempted';
      const realLiveRuns = defaultDeps().listLiveRuns;
      try {
        const summary = await expireStaleFireCustody(
          opts(['row-i'], true),
          deps({
            // Runs after listFireAdmissions and the cascade reads, before the compare-and-set.
            listLiveRuns: async () => {
              const runs = await realLiveRuns();
              try {
                if (kind === 'admission') {
                  loop.run(
                    `INSERT INTO tm_fire_admissions (action_key, journal_id, source_thread_ref,
                       owner_token, cascade_id, utc_day, state, reserved_at, updated_at)
                     VALUES ('loop-action', 'row-i', 'thinmansoftware/bdc-xo#4021', 'loop',
                       'cascade-WO-HARNESS-STALE-01', '2026-12-06', 'reserved',
                       '2026-12-06T21:59:00.000Z', '2026-12-06T21:59:00.000Z')`
                  );
                } else {
                  loop.run(
                    `INSERT INTO remote_agent_workflow_runs (id, conversation_id, workflow_name,
                       user_message, status, metadata)
                     VALUES ('run-loop', 'conv-1', 'bdc-feature-development',
                       'Build WO-HARNESS-STALE-01', 'running', '{}')`
                  );
                }
                insertDuringCheck = 'landed';
              } catch (error) {
                if (!String(error).includes('locked')) throw error;
                insertDuringCheck = 'blocked';
              }
              return runs;
            },
          })
        );
        // The loop's write must not land inside the check-then-write window.
        expect(insertDuringCheck).toBe('blocked');
        expect(summary.expired).toBe(1);
        // Never both: custody expired AND a launch write that committed before the expiry.
        const landed =
          kind === 'admission'
            ? await db.query('SELECT 1 FROM tm_fire_admissions WHERE action_key = $1', [
                'loop-action',
              ])
            : await db.query('SELECT 1 FROM remote_agent_workflow_runs WHERE id = $1', [
                'run-loop',
              ]);
        expect(landed.rows.length).toBe(0);
      } finally {
        loop.close();
      }
    });
  }

  test('(i) a launch write committed before the transaction is seen and refuses the row', async () => {
    await seedJournal(db, { id: 'row-i2' });
    const loop = new Database(currentDbPath);
    try {
      loop.run(
        `INSERT INTO tm_fire_admissions (action_key, journal_id, source_thread_ref, owner_token,
           cascade_id, utc_day, state, reserved_at, updated_at)
         VALUES ('loop-action-2', 'row-i2', 'thinmansoftware/bdc-xo#4021', 'loop',
           'cascade-WO-HARNESS-STALE-01', '2026-12-06', 'reserved',
           '2026-12-06T21:59:00.000Z', '2026-12-06T21:59:00.000Z')`
      );
    } finally {
      loop.close();
    }
    const summary = await expireStaleFireCustody(opts(['row-i2'], true), deps());
    expect(summary.refused).toBe(1);
    expect((await journal('row-i2')).outcome).toBe('pending');
  });

  // OPEN FOLLOWUP bdc-xo 7174, kept visible on purpose: reserveAutomaticFire does NOT check
  // that the journal row is still pending (only authorizeAutomaticFire does). A reserve
  // guard needs a loop change first, because loop.ts:3205 rewrites a refused reservation to
  // 'deferred' without a pending check. This asserts today's reserve-side behaviour; when
  // 7174 lands, flip it to expect allowed === false.
  test('(gap, bdc-xo 7174) reserveAutomaticFire still reserves for a journal row this script expired', async () => {
    await seedJournal(db, { id: 'row-gap' });
    await db.query(
      `INSERT OR REPLACE INTO tm_control (id, pause_state, epoch, updated_at)
       VALUES (1, 'RUNNING', 0, '2026-12-06T00:00:00.000Z')`
    );
    const summary = await expireStaleFireCustody(opts(['row-gap'], true), deps());
    expect(summary.expired).toBe(1);
    const decision = await reserveAutomaticFire(
      {
        actionKey: 'key-row-gap',
        journalId: 'row-gap',
        sourceThreadRef: 'thinmansoftware/bdc-xo#4021',
        ownerToken: 'loop',
        cascadeId: 'key-row-gap',
        epoch: 0,
        limit: 5,
        now: '2026-12-06T23:00:00.000Z',
      },
      db
    );
    expect((await journal('row-gap')).outcome).toBe('expired');
    expect(decision.allowed).toBe(true);
  });

  // Custody guard in authorizeAutomaticFire (bdc-xo 7161 ruling A, authorize only).
  const AUTH_NOW = '2026-12-06T23:00:00.000Z';
  function fireRequest(journalId: string, actionKey = `key-${journalId}`) {
    return {
      actionKey,
      journalId,
      sourceThreadRef: 'thinmansoftware/bdc-xo#4021',
      ownerToken: 'loop',
      cascadeId: actionKey,
      epoch: 0,
      limit: 5,
      now: AUTH_NOW,
    };
  }
  async function runningControl(): Promise<void> {
    await db.query(
      `INSERT OR REPLACE INTO tm_control (id, pause_state, epoch, updated_at)
       VALUES (1, 'RUNNING', 0, '2026-12-06T00:00:00.000Z')`
    );
  }
  async function admissionState(actionKey: string): Promise<string | undefined> {
    const result = await db.query<{ state: string }>(
      'SELECT state FROM tm_fire_admissions WHERE action_key = $1',
      [actionKey]
    );
    return result.rows[0]?.state;
  }

  // The real race: the script cannot expire a row that already holds a reservation (it
  // refuses that), so the window is a loop tick that read the row as pending BEFORE the
  // expiry committed, then reserves (reserve is unguarded, bdc-xo 7174) and authorizes.
  test('(guard) authorizeAutomaticFire refuses a row this script expired before the loop reserved it', async () => {
    await seedJournal(db, { id: 'row-auth' });
    await runningControl();
    const request = fireRequest('row-auth');
    const summary = await expireStaleFireCustody(opts(['row-auth'], true), deps());
    expect(summary.expired).toBe(1);
    expect(await reserveAutomaticFire(request, db)).toEqual({ allowed: true });
    const decision = await authorizeAutomaticFire(request, db);
    expect(decision).toEqual({ allowed: false, reason: 'automatic_fire_journal_not_pending' });
    // Refuse only: the reservation is left as it was, for the loop to release.
    expect(await admissionState(request.actionKey)).toBe('reserved');
    const row = await journal('row-auth');
    expect(row.outcome).toBe('expired');
    expect(JSON.parse(row.proposal_json).operatorExpiry.source).toBe(SOURCE);
  });

  for (const outcome of ['deferred', 'sent', 'failed', 'expired'] as const) {
    test(`(guard) authorizeAutomaticFire refuses a reserved row whose journal outcome is ${outcome}`, async () => {
      await seedJournal(db, { id: `row-${outcome}` });
      await runningControl();
      const request = fireRequest(`row-${outcome}`);
      expect((await reserveAutomaticFire(request, db)).allowed).toBe(true);
      await db.query('UPDATE tm_journal SET outcome = $1 WHERE id = $2', [
        outcome,
        `row-${outcome}`,
      ]);
      expect(await authorizeAutomaticFire(request, db)).toEqual({
        allowed: false,
        reason: 'automatic_fire_journal_not_pending',
      });
      expect(await admissionState(request.actionKey)).toBe('reserved');
    });
  }

  for (const kind of ['pending', 'missing'] as const) {
    test(`(guard) a ${kind} journal row authorizes exactly as before (full result)`, async () => {
      await seedJournal(db, { id: 'row-ok' });
      await runningControl();
      const request = fireRequest('row-ok');
      expect(await reserveAutomaticFire(request, db)).toEqual({ allowed: true });
      if (kind === 'missing') {
        // SQLite's foreign key needs the row to reserve; remove it afterwards on a second
        // connection with foreign keys off, so authorize sees no journal row at all.
        const raw = new Database(currentDbPath);
        try {
          raw.run('PRAGMA foreign_keys = OFF');
          raw.run("DELETE FROM tm_journal WHERE id = 'row-ok'");
        } finally {
          raw.close();
        }
        expect(
          (await db.query('SELECT 1 FROM tm_journal WHERE id = $1', ['row-ok'])).rows
        ).toHaveLength(0);
      }
      expect(await authorizeAutomaticFire(request, db)).toEqual({
        allowed: true,
        admission: {
          source: 'taskmaster',
          actionKey: request.actionKey,
          journalId: request.journalId,
          sourceThreadRef: request.sourceThreadRef,
          cascadeId: request.cascadeId,
          utcDay: '2026-12-06',
          admittedAt: AUTH_NOW,
        },
      });
      expect(await admissionState(request.actionKey)).toBe('unknown');
    });
  }

  test('(guard) an unowned reservation keeps its earlier refusal reason ahead of the guard', async () => {
    await seedJournal(db, { id: 'row-own', outcome: 'expired' });
    await runningControl();
    const request = fireRequest('row-own');
    expect(await authorizeAutomaticFire(request, db)).toEqual({
      allowed: false,
      reason: 'daily_cap_not_owned_reservation',
    });
  });

  test('(b) CLI refuses to open a missing sqlite database and does not create it', async () => {
    const home = mkdtempSync(join(tmpdir(), 'expire-custody-home-'));
    try {
      const env = { ...process.env, ARCHON_HOME: home } as Record<string, string>;
      delete env.DATABASE_URL;
      const proc = Bun.spawnSync(['bun', '--no-env-file', SCRIPT, '--ids', 'x'], {
        env,
        cwd: home,
      });
      expect(proc.exitCode).toBe(2);
      expect(proc.stderr.toString()).toContain('no database at');
      expect(existsSync(join(home, 'archon.db'))).toBe(false);
    } finally {
      rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });

  test('(g) an expired row with an unreadable marker reports audit_failed, exit 1', async () => {
    const proposal = JSON.parse(fireProposal('WO-HARNESS-STALE-01')) as Record<string, unknown>;
    proposal.operatorExpiry = { source: SOURCE };
    await seedJournal(db, {
      id: 'row-m',
      outcome: 'expired',
      proposal_json: JSON.stringify(proposal),
    });
    const summary = await expireStaleFireCustody(opts(['row-m'], true), deps());
    expect(summary.auditFailed).toBe(1);
    expect(summary.exitCode).toBe(1);
    expect((await auditRows('row-m')).length).toBe(0);
  });

  for (const [label, marker] of [
    [
      'empty actor',
      { source: SOURCE, actor: ' ', expiredAt: '2026-12-06T22:00:00.000Z', reason: 'r' },
    ],
    ['invalid time', { source: SOURCE, actor: 'xo', expiredAt: 'not-a-time', reason: 'r' }],
  ] as const) {
    test(`(g) a marker with ${label} reports audit_failed and writes no audit`, async () => {
      const proposal = JSON.parse(fireProposal('WO-HARNESS-STALE-01')) as Record<string, unknown>;
      proposal.operatorExpiry = marker;
      await seedJournal(db, {
        id: 'row-m2',
        outcome: 'expired',
        proposal_json: JSON.stringify(proposal),
      });
      const summary = await expireStaleFireCustody(opts(['row-m2'], true), deps());
      expect(summary.auditFailed).toBe(1);
      expect((await auditRows('row-m2')).length).toBe(0);
    });
  }

  test('(a) a failed readback reports the after-count as unknown and exits 1', async () => {
    await seedJournal(db, { id: 'row-rb' });
    const realRead = defaultDeps().readRow;
    let calls = 0;
    const lines: string[] = [];
    const summary = await expireStaleFireCustody(
      opts(['row-rb']),
      deps({
        readRow: async id => {
          calls++;
          if (calls > 1) throw new Error('database is locked');
          return realRead(id);
        },
        print: l => lines.push(l),
      })
    );
    expect(summary.selectedPendingAfter).toBeNull();
    expect(summary.exitCode).toBe(1);
    expect(lines.join('\n')).toContain('after=unknown');
  });

  test('(b) CLI refuses --confirm on PostgreSQL before touching any database', () => {
    const home = mkdtempSync(join(tmpdir(), 'expire-custody-home-'));
    try {
      const env = {
        ...process.env,
        ARCHON_HOME: home,
        DATABASE_URL: 'postgresql://placeholder.invalid:1/none',
      } as Record<string, string>;
      const proc = Bun.spawnSync(
        ['bun', '--no-env-file', SCRIPT, '--ids', 'x', '--confirm', '--reason', 'r'],
        { env, cwd: home }
      );
      expect(proc.exitCode).toBe(2);
      expect(proc.stderr.toString()).toContain('only on the SQLite harness database');
    } finally {
      rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });

  test('(h) rows not named are never touched', async () => {
    await seedJournal(db, { id: 'row-named' });
    await seedJournal(db, { id: 'row-other', proposal_json: fireProposal('WO-HARNESS-OTHER-02') });
    const otherBefore = JSON.stringify(await journal('row-other'));
    const summary = await expireStaleFireCustody(opts(['row-named'], true), deps());
    expect(summary.expired).toBe(1);
    expect(summary.pendingFireBefore).toBe(2);
    expect(summary.pendingFireAfter).toBe(1);
    expect(JSON.stringify(await journal('row-other'))).toBe(otherBefore);
  });
});
