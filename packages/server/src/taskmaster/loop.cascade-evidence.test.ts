import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { createHash } from 'crypto';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { Database } from 'bun:sqlite';
import type { CascadeAttempt, CascadeRunRecord } from '@archon/smart-cauldron/types';
import { readCascadeRecordById } from '@archon/smart-cauldron/frontier-approval';
import { defaultGetFireRunEvidence } from './loop';
import { type CascadeEvidenceCause, type CascadeEvidenceDeps } from './expectations';

const identity = { cascadeId: 'cascade-exact', woId: 'WO-TEST-01', project: 'bdc-harness' };
const SENTINELS = [
  'synthetic-sensitive-reader-detail',
  'malformed-record-sentinel',
  'SELECT secret-sentinel-syntax',
  'token-sentinel-value',
];
let db: Database;
let recordDir = '';
let evidenceCalls: unknown[][] = [];

beforeEach(() => {
  db = new Database(':memory:');
  // Real SQL over the workflow columns read by the production probe.
  db.exec(`CREATE TABLE remote_agent_workflow_runs (
    id TEXT PRIMARY KEY, workflow_name TEXT, status TEXT, metadata TEXT,
    user_message TEXT, started_at TEXT
  )`);
  recordDir = mkdtempSync(join(tmpdir(), 'cascade-evidence-'));
  expect(recordDir.startsWith('/.archon')).toBe(false);
});
afterEach(() => {
  db.close();
  rmSync(recordDir, { recursive: true, force: true });
});

function evidenceLog(): NonNullable<CascadeEvidenceDeps['log']> {
  evidenceCalls = [];
  return {
    warn: (fields, message) => {
      evidenceCalls.push([fields, message]);
    },
  };
}

function attempt(runId: string | null, workflowName = 'bound-workflow'): CascadeAttempt {
  return {
    sourceEventId: `source-${runId}`,
    sourceEventAt: new Date(0).toISOString(),
    tier: 'codex',
    workflowName,
    runId,
    outcome: 'gate-failed',
    gateFailReason: 'fixture',
    infraErrorReason: null,
    servedModelId: null,
    costUsd: null,
    startedAt: new Date(0).toISOString(),
    completedAt: new Date(1).toISOString(),
  };
}
function record(overrides: Partial<CascadeRunRecord> = {}): CascadeRunRecord {
  return {
    ...identity,
    request: { woClass: 'CODE', tags: [], entryOverride: null, dryRun: false },
    createdAt: new Date(0).toISOString(),
    status: 'blocked',
    winningTier: null,
    attempts: [attempt('actual-run')],
    totalCostUsd: null,
    telemetry: { entryTier: 'codex', climbed: false, climbCount: 0, wonCheap: false },
    ...overrides,
  };
}
function seed(
  id: string,
  status: string,
  options: { workflow?: string; message?: string; metadata?: string; at?: string } = {}
) {
  db.query('INSERT INTO remote_agent_workflow_runs VALUES (?, ?, ?, ?, ?, ?)').run(
    id,
    options.workflow ?? 'bound-workflow',
    status,
    options.metadata ?? '{}',
    options.message ?? identity.woId,
    options.at ?? '2026-10-18T00:00:00Z'
  );
}
function probe(
  records = new Map([[identity.cascadeId, record()]]),
  project: string | undefined = identity.project,
  readCascade?: CascadeEvidenceDeps['readCascade']
) {
  return defaultGetFireRunEvidence(identity.woId, identity.cascadeId, project, {
    readCascade: readCascade ?? (async id => records.get(id) ?? null),
    query: async <T>(sql: string, params: unknown[] = []) => ({
      rows: db.query(sql).all(...(params as string[])) as T[],
    }),
    log: evidenceLog(),
  });
}

function assertFresh(error: unknown, code: CascadeEvidenceCause, upstream?: unknown): void {
  expect(error).toBeInstanceOf(Error);
  const fresh = error as Error;
  expect(fresh.message).toBe(code);
  expect(evidenceCalls).toEqual([[{ cause: code }, code]]);
  expect(Object.keys(evidenceCalls[0]?.[0] as object)).toEqual(['cause']);
  expect(fresh.cause).toBeUndefined();
  expect(Object.keys(fresh)).toEqual([]);
  expect(fresh.constructor).toBe(Error);
  expect(JSON.stringify(fresh)).toBe('{}');
  if (upstream !== undefined) expect(fresh).not.toBe(upstream);
  const blob = `${fresh.message}\n${String(fresh.stack)}\n${JSON.stringify(evidenceCalls)}`;
  for (const sentinel of SENTINELS) expect(blob).not.toContain(sentinel);
  expect(blob).not.toContain('cascade-record.json');
  expect(blob).not.toContain(recordDir);
}

async function expectCause(
  promise: Promise<unknown>,
  code: CascadeEvidenceCause,
  upstream?: unknown
): Promise<void> {
  let rejected: unknown;
  let didReject = false;
  try {
    await promise;
  } catch (error) {
    rejected = error;
    didReject = true;
  }
  expect(didReject).toBe(true);
  assertFresh(rejected, code, upstream);
}

describe('exact cascade-bound fire usefulness evidence', () => {
  test('a completed actual run remains useful', async () => {
    seed('actual-run', 'completed');
    expect(await probe()).toEqual({
      earliestRunId: 'actual-run',
      completedRunId: 'actual-run',
      status: 'completed',
      prOpened: false,
    });
    expect(evidenceCalls).toEqual([]);
  });

  test('a newer completed sibling WO cannot grade the failed bound run useful', async () => {
    seed('actual-run', 'failed');
    seed('unrelated', 'completed', { message: 'WO-TEST-010 sibling', at: '2026-10-18T01:00:00Z' });
    expect(await probe()).toMatchObject({ status: 'failed', prOpened: false });
    expect(evidenceCalls).toEqual([]);
  });

  test('a later successful bound climb is found even when unrelated newer work failed', async () => {
    seed('actual-run', 'failed');
    seed('later-run', 'completed', { workflow: 'later-workflow', at: '2026-10-18T01:00:00Z' });
    seed('unrelated', 'failed', { at: '2026-10-18T02:00:00Z' });
    expect(
      await probe(
        new Map([
          [
            identity.cascadeId,
            record({ attempts: [attempt('actual-run'), attempt('later-run', 'later-workflow')] }),
          ],
        ])
      )
    ).toMatchObject({ status: 'completed' });
    expect(evidenceCalls).toEqual([]);
  });

  test('only explicit frontier resume links extend the bound cascade', async () => {
    seed('actual-run', 'failed');
    seed('resume-run', 'completed', {
      workflow: 'premium-workflow',
      message: 'no WO substring here',
    });
    const parent = record({
      frontierApproval: {
        resumeCascadeId: 'explicit-resume',
      } as CascadeRunRecord['frontierApproval'],
    });
    const resumed = record({
      cascadeId: 'explicit-resume',
      attempts: [attempt('resume-run', 'premium-workflow')],
    });
    expect(
      await probe(
        new Map([
          [identity.cascadeId, parent],
          ['explicit-resume', resumed],
        ])
      )
    ).toMatchObject({ status: 'completed' });
    expect(evidenceCalls).toEqual([]);
  });

  for (const field of ['prUrl', 'pr_url', 'pullRequestUrl']) {
    test(`preserves existing ${field} evidence from a bound workflow row`, async () => {
      seed('actual-run', 'failed', {
        message: 'no WO text',
        metadata: JSON.stringify({ [field]: 'https://github.com/synthetic/test/pull/1' }),
      });
      expect(await probe()).toMatchObject({ status: 'failed', prOpened: true });
      expect(evidenceCalls).toEqual([]);
    });
  }

  test('malformed metadata does not invent PR evidence or discard a known failed status', async () => {
    seed('actual-run', 'failed', { metadata: '{', message: 'no WO text' });
    expect(await probe()).toMatchObject({ status: 'failed', prOpened: false });
    expect(evidenceCalls).toEqual([]);
  });

  for (const [name, bound, code] of [
    ['missing', null, 'missing_cascade_record'],
    ['wrong cascade', record({ cascadeId: 'other' }), 'invalid_cascade_scope'],
    ['wrong WO', record({ woId: 'WO-TEST-010' }), 'invalid_cascade_scope'],
    ['wrong project', record({ project: 'other' }), 'invalid_cascade_scope'],
    [
      'dry run',
      record({ request: { woClass: 'CODE', tags: [], entryOverride: null, dryRun: true } }),
      'invalid_cascade_scope',
    ],
    [
      'malformed attempts',
      record({ attempts: null as unknown as CascadeAttempt[] }),
      'invalid_cascade_scope',
    ],
    [
      'null frontier packet',
      record({ frontierApproval: null as unknown as CascadeRunRecord['frontierApproval'] }),
      'invalid_cascade_scope',
    ],
    [
      'malformed frontier packet',
      record({ frontierApproval: 'invalid' as unknown as CascadeRunRecord['frontierApproval'] }),
      'invalid_cascade_scope',
    ],
    [
      'missing frontier pointer',
      record({ frontierApproval: {} as CascadeRunRecord['frontierApproval'] }),
      'invalid_cascade_scope',
    ],
    ['missing actual run identity', record({ attempts: [attempt(null)] }), 'unproven_workflow_run'],
    [
      'malformed run ID',
      record({ attempts: [attempt(123 as unknown as string)] }),
      'invalid_cascade_scope',
    ],
    [
      'conflicting run binding',
      record({ attempts: [attempt('actual-run'), attempt('actual-run', 'other-workflow')] }),
      'invalid_cascade_scope',
    ],
  ] as const) {
    test(`${name} rejects with ${code} even when unrelated matching work completed`, async () => {
      seed('actual-run', 'completed');
      seed('unrelated', 'completed');
      await expectCause(probe(bound ? new Map([[identity.cascadeId, bound]]) : new Map()), code);
    });
  }

  test('legacy missing project rejects with invalid_cascade_scope without WO-only fallback', async () => {
    seed('actual-run', 'completed');
    await expectCause(
      defaultGetFireRunEvidence(identity.woId, identity.cascadeId, undefined, {
        readCascade: async () => record(),
        query: async <T>(sql: string, params: unknown[] = []) => ({
          rows: db.query(sql).all(...(params as string[])) as T[],
        }),
        log: evidenceLog(),
      }),
      'invalid_cascade_scope'
    );
  });

  test('a persisted actual run absent from SQL is unproven_workflow_run, not proven failure', async () => {
    seed('unrelated', 'completed');
    await expectCause(probe(), 'unproven_workflow_run');
  });

  test('wrong workflow_name under the same run ID is unproven_workflow_run', async () => {
    seed('actual-run', 'completed', { workflow: 'wrong-workflow' });
    await expectCause(probe(), 'unproven_workflow_run');
  });

  test('frontier cycles fail closed as invalid_cascade_scope', async () => {
    seed('actual-run', 'completed');
    const cycle = record({
      frontierApproval: {
        resumeCascadeId: identity.cascadeId,
      } as CascadeRunRecord['frontierApproval'],
    });
    await expectCause(probe(new Map([[identity.cascadeId, cycle]])), 'invalid_cascade_scope');
  });

  test('frontier traversal has a finite bound and rejects invalid_cascade_scope', async () => {
    seed('actual-run', 'completed');
    const records = new Map<string, CascadeRunRecord>();
    for (let index = 0; index < 20; index++) {
      const id = index === 0 ? identity.cascadeId : `resume-${index}`;
      records.set(
        id,
        record({
          cascadeId: id,
          frontierApproval: {
            resumeCascadeId: `resume-${index + 1}`,
          } as CascadeRunRecord['frontierApproval'],
        })
      );
    }
    await expectCause(probe(records), 'invalid_cascade_scope');
  });

  test('a generic record-read error is cascade_record_io_error and drops the detail', async () => {
    const upstream = new Error('synthetic-sensitive-reader-detail token-sentinel-value');
    await expectCause(
      defaultGetFireRunEvidence(identity.woId, identity.cascadeId, identity.project, {
        readCascade: async () => {
          throw upstream;
        },
        log: evidenceLog(),
      }),
      'cascade_record_io_error',
      upstream
    );
  });

  test('a reader ENOENT is missing_cascade_record and is not the upstream error', async () => {
    const upstream = new Error('synthetic-sensitive-reader-detail token-sentinel-value');
    (upstream as { code?: string }).code = 'ENOENT';
    await expectCause(
      defaultGetFireRunEvidence(identity.woId, identity.cascadeId, identity.project, {
        readCascade: async () => {
          throw upstream;
        },
        log: evidenceLog(),
      }),
      'missing_cascade_record',
      upstream
    );
  });

  test('a query failure is cascade_evidence_query_error and drops SQL text', async () => {
    const upstream = new Error('SELECT secret-sentinel-syntax');
    await expectCause(
      defaultGetFireRunEvidence(identity.woId, identity.cascadeId, identity.project, {
        readCascade: async () => record(),
        query: async () => {
          throw upstream;
        },
        log: evidenceLog(),
      }),
      'cascade_evidence_query_error',
      upstream
    );
  });

  test('the real reader reports a missing file as missing_cascade_record', async () => {
    await expectCause(
      probe(new Map(), identity.project, id => readCascadeRecordById(id, recordDir)),
      'missing_cascade_record'
    );
  });

  test('the real reader reports a corrupt file as cascade_record_io_error', async () => {
    const digest = createHash('sha256').update(identity.cascadeId).digest('hex').slice(0, 24);
    const directory = join(recordDir, `dispatch-${digest}`);
    mkdirSync(directory);
    writeFileSync(join(directory, 'cascade-record.json'), '{ malformed-record-sentinel', 'utf8');
    await expectCause(
      probe(new Map(), identity.project, id => readCascadeRecordById(id, recordDir)),
      'cascade_record_io_error'
    );
  });

  for (const field of ['cascadeId', 'woId', 'project'] as const) {
    test(`serialized non-string ${field} rejects with invalid_cascade_scope even if corrupt record agrees`, async () => {
      seed('actual-run', 'completed');
      const malformed = { ...identity, [field]: 123 };
      await expectCause(
        defaultGetFireRunEvidence(
          malformed.woId as string,
          malformed.cascadeId as string,
          malformed.project as string,
          {
            readCascade: async () => record(malformed as Partial<CascadeRunRecord>),
            query: async <T>(sql: string, params: unknown[] = []) => ({
              rows: db.query(sql).all(...(params as string[])) as T[],
            }),
            log: evidenceLog(),
          }
        ),
        'invalid_cascade_scope'
      );
    });
  }
});
