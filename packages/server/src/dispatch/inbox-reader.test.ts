import { afterEach, describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'path';
import { tmpdir } from 'os';
import { DUTY_OFFICER_NUDGE_MARKER } from './duty-officer-clock';
import { readWorkerHeartbeatAlarmConfig } from './worker-heartbeat-alarm';
import { mergeReceiptMailboxBody } from '@archon/overseer/merge-manager';
import {
  classifyInboxMessage,
  INBOX_READER_RULES,
  type DutyOfficerSubjectEvidence,
  type InboxMessage,
} from './inbox-reader-rules';
import {
  buildReportFromSurfaceLines,
  createDutyOfficerSubjectPoller,
  readDutyOfficerSubjectDefault,
  resolveInboxReaderConfig,
  runInboxReader,
  shouldStartOperatorInboxConsumer,
  type InboxReaderConfig,
  type InboxReaderDeps,
} from './inbox-reader';
import {
  F1,
  F2,
  F3,
  F4,
  F5,
  F6,
  F7,
  F8,
  F9,
  F10,
  F11,
  F12,
  F13,
  MERGE_NOTICE_BODY,
} from './inbox-reader.fixtures';

const roots: string[] = [];

test('repeated issue polling defers the subject without reusing disposal proof', async () => {
  let now = Date.parse('2026-12-03T00:00:00Z');
  const calls: number[] = [];
  const poll = createDutyOfficerSubjectPoller(
    async issue => {
      calls.push(issue.number);
      // The issue reopened while it was deferred.
      return { ok: true, state: calls.length === 1 ? 'closed' : 'open', comments: [] };
    },
    () => now
  );
  const subject = { owner: 'thinmansoftware', repo: 'bdc-xo', number: 12 };
  expect(await poll(subject)).toMatchObject({ ok: true, state: 'closed' });
  now += 5 * 60_000;
  expect(await poll(subject)).toEqual({ ok: false });
  expect(await poll({ ...subject, number: 13 })).toMatchObject({ ok: true });
  expect(calls).toEqual([12, 13]);
  now += 15 * 60_000;
  expect(await poll(subject)).toMatchObject({ ok: true, state: 'open' });
  expect(calls).toEqual([12, 13, 12]);
});
afterEach(async () => {
  while (roots.length) await rm(roots.pop() as string, { recursive: true, force: true });
});

async function harness(
  rows: (typeof F1)[],
  mode: 'dry-run' | 'enforce' = 'enforce',
  evidence?: Map<string, DutyOfficerSubjectEvidence | 'fail'>,
  root?: string
) {
  const resolvedRoot = root ?? (await mkdtemp(join(tmpdir(), 'inbox-reader-')));
  if (!roots.includes(resolvedRoot)) roots.push(resolvedRoot);
  const disposed: Array<Record<string, unknown>> = [];
  const evidenceCalls: string[] = [];
  const warnings: unknown[] = [];
  const config: InboxReaderConfig = {
    ...resolveInboxReaderConfig({ INBOX_READER_MODE: mode }),
    recipients: [...new Set(rows.map(row => row.recipient))] as ('xo' | 'operator')[],
  };
  const deps: InboxReaderDeps = {
    root: resolvedRoot,
    now: () => new Date('2026-09-29T12:00:00.000Z'),
    listMessages: async ({ recipient, limit }) =>
      rows.filter(row => row.recipient === recipient).slice(0, limit),
    disposeMessageByMachine: async data => {
      disposed.push(data);
      return { ok: true, message: rows.find(row => row.id === data.id) as never };
    },
    registerWorker: async () => undefined,
    heartbeatWorker: async () => undefined,
    log: {
      info: () => {},
      warn: data => {
        warnings.push(data);
      },
      error: () => {},
    },
  };
  if (evidence) {
    deps.readDutyOfficerSubject = async issue => {
      const key = `${issue.owner}/${issue.repo}#${issue.number}`;
      evidenceCalls.push(key);
      const entry = evidence.get(key);
      if (entry === undefined || entry === 'fail') throw new Error('lookup failed');
      return entry;
    };
  }
  const result = await runInboxReader(deps, config);
  return { root: resolvedRoot, disposed, result, evidenceCalls, warnings };
}

function dutyOfficerRow(
  id: string,
  subjectKey: string | null,
  overrides: Partial<InboxMessage> = {}
): InboxMessage {
  return {
    id,
    sender: 'dispatch',
    task_type: 'agent_message',
    recipient: 'xo',
    priority: 'normal',
    subject_key: subjectKey,
    body: JSON.stringify({
      kind: 'duty_officer_escalation',
      source_id: id,
      task_type: 'agent_message',
      subject_key: subjectKey,
      thread_ref: subjectKey,
      transport: null,
      reason: 'mechanical_escalate',
      excerpt: 'idle item',
    }),
    created_at: '2026-09-28T00:00:00.000Z',
    status: 'queued',
    acknowledged_at: null,
    addressed_at: null,
    route_disposition: null,
    ...overrides,
  };
}

function duplicateReviewSection(markdown: string): string {
  const marker = '## XO duplicate review';
  const start = markdown.indexOf(marker);
  if (start < 0) throw new Error('missing duplicate review section');
  return markdown.slice(start).trim();
}

describe('inbox reader', () => {
  test('T1 overseer approved receipt is INFO_DUPLICATE and disposed expired in enforce', async () => {
    expect(classifyInboxMessage(F1).rule_id).toBe('info_review_posted');
    const { disposed } = await harness([F1, F2]);
    expect(disposed).toHaveLength(2);
    expect(disposed[0]).toMatchObject({
      actor: 'system:inbox-reader',
      disposition: 'expired',
      requireNoReceipt: true,
    });
  });

  test('T2 intermediate and ingest receipts are INFO_DUPLICATE', () => {
    expect(classifyInboxMessage(F3)).toMatchObject({
      class: 'INFO_DUPLICATE',
      rule_id: 'info_submit_intermediate',
    });
    expect(classifyInboxMessage(F4)).toMatchObject({
      class: 'INFO_DUPLICATE',
      rule_id: 'info_ingest_receipt',
    });
  });

  test('T3 taskmaster daily nudges collapse to one line with count and newest timestamp', async () => {
    const rows = [3, 2, 1].map((hours, index) => ({
      ...F7,
      id: `${F7.id}-${index}`,
      created_at: `2026-09-29T${String(12 - hours).padStart(2, '0')}:00:00.000Z`,
    }));
    const { result, disposed } = await harness(rows);
    expect(result.digest?.nudges[0]).toMatchObject({
      count: 3,
      newest_created_at: '2026-09-29T11:00:00.000Z',
    });
    expect(disposed).toHaveLength(3);
  });

  test('T4 codex escalation asking a question is ACTIONABLE and never disposed', async () => {
    const old = { ...F8, created_at: '2026-09-28T00:00:00.000Z' };
    const { result, disposed } = await harness([old]);
    expect(result.digest?.actionable).toHaveLength(1);
    expect(disposed).toHaveLength(0);
    expect(result.digest?.alerts[0]?.kind).toBe('actionable_stale');
  });

  test('T5 P0 and blocker-priority messages are ACTIONABLE', () => {
    expect([F9, F10, F5, F6, F12].map(row => classifyInboxMessage(row).class)).toEqual(
      Array(5).fill('ACTIONABLE')
    );
  });

  test('T6b overseer run_report with a null, scalar, array or non-JSON body is ACTIONABLE', () => {
    for (const body of ['null', '42', '"text"', '[]', '[{"kind":"x"}]', 'not json', '']) {
      const verdict = classifyInboxMessage({ ...F1, body });
      expect(verdict.class).toBe('ACTIONABLE');
      expect(verdict.rule_id).toBe('body_not_json');
    }
    expect(classifyInboxMessage({ ...F2, body: 'null' }).class).toBe('ACTIONABLE');
  });

  test('T6c a null-body overseer report does not abort the run and is never disposed', async () => {
    const nullBody = { ...F1, id: 'null-body-row', body: 'null' };
    const { result, disposed } = await harness([nullBody, F3]);
    expect(result.errors).toEqual([]);
    expect(disposed.map(item => item.id)).toEqual([F3.id]);
    expect(result.digest?.actionable.map(item => item.id)).toContain('null-body-row');
  });

  test('T6 unknown sender is ACTIONABLE', () => {
    expect(classifyInboxMessage(F11).rule_id).toBe('unknown_sender');
    expect(classifyInboxMessage({ ...F1, sender: 'overseer-v2' }).rule_id).toBe('unknown_sender');
  });

  test('T7 a 5-minute-old message is never disposed', async () => {
    const { result, disposed } = await harness([{ ...F1, created_at: '2026-09-29T11:55:00.000Z' }]);
    expect(result.digest?.counts.operator.too_young).toBe(1);
    expect(disposed).toHaveLength(0);
  });

  test('T8 non-queued, already-disposed, addressed and acked rows are not disposed', async () => {
    const rows = [
      { ...F1, id: 'done', status: 'done' },
      { ...F1, id: 'routed', route_disposition: 'expired' },
      { ...F1, id: 'addressed', addressed_at: '2026-09-29T01:00:00Z' },
      { ...F1, id: 'acked', acknowledged_at: '2026-09-29T01:00:00Z' },
    ] as (typeof F1)[];
    const { result, disposed } = await harness(rows);
    expect(disposed).toHaveLength(0);
    expect(result.digest?.counts.operator).toMatchObject({ skipped: 3, acked_open: 1 });
  });

  test('T9 620 rows are capped, resumable, and idempotent across three runs', async () => {
    const root = await mkdtemp(join(tmpdir(), 'inbox-reader-'));
    roots.push(root);
    const queued = Array.from({ length: 620 }, (_, index) => ({
      ...F1,
      id: `bulk-${index}`,
    }));
    const disposed: string[] = [];
    const deps: InboxReaderDeps = {
      root,
      now: () => new Date('2026-09-29T12:00:00Z'),
      listMessages: async ({ limit }) => queued.slice(0, limit),
      disposeMessageByMachine: async ({ id }) => {
        disposed.push(id);
        queued.splice(
          queued.findIndex(row => row.id === id),
          1
        );
        return { ok: true, message: { id } as never };
      },
      registerWorker: async () => undefined,
      heartbeatWorker: async () => undefined,
      log: { info: () => {}, warn: () => {}, error: () => {} },
    };
    const config = resolveInboxReaderConfig({
      INBOX_READER_MODE: 'enforce',
      INBOX_READER_MAX_PER_RUN: '620',
    });

    const first = await runInboxReader(deps, config);
    const second = await runInboxReader(deps, config);
    const third = await runInboxReader(deps, config);

    expect(first.digest?.disposal_results).toHaveLength(500);
    expect(second.digest?.disposal_results).toHaveLength(120);
    expect(third.digest?.disposal_results).toHaveLength(0);
    expect(disposed).toHaveLength(620);
    expect(new Set(disposed).size).toBe(620);
  });

  test('T10 dry-run is the default and writes the digest without any disposition', async () => {
    const { root, result, disposed } = await harness([F1, F3, F7, F8], 'dry-run');
    expect(disposed).toHaveLength(0);
    expect(result.digest?.disposal_plan).toHaveLength(3);
    expect(JSON.parse(await Bun.file(join(root, 'latest.json')).text()).mode).toBe('dry-run');
    expect(resolveInboxReaderConfig({ INBOX_READER_MODE: 'Enforce' }).mode).toBe('dry-run');
  });

  test('T11 read-back precedes disposal and persistence failures cause zero disposition', async () => {
    const root = await mkdtemp(join(tmpdir(), 'inbox-reader-'));
    roots.push(root);
    const events: string[] = [];
    let currentTime = '2026-09-29T12:00:00Z';
    const config = resolveInboxReaderConfig({ INBOX_READER_MODE: 'enforce' });
    const base: InboxReaderDeps = {
      root,
      now: () => new Date(currentTime),
      listMessages: async () => [F1],
      registerWorker: async () => undefined,
      heartbeatWorker: async () => undefined,
      atomicWrite: async (path, contents) => {
        events.push(`write:${path}`);
        await writeFile(path, contents);
      },
      readText: async path => {
        events.push(`read:${path}`);
        return Bun.file(path).text();
      },
      disposeMessageByMachine: async data => {
        events.push(`dispose:${data.id}`);
        return { ok: true, message: F1 as never };
      },
      log: { info: () => {}, warn: () => {}, error: () => {} },
    };
    await runInboxReader(base, config);
    expect(
      events.findIndex(event => event.includes('read:') && event.endsWith('latest.json'))
    ).toBeLessThan(events.findIndex(event => event.startsWith('dispose:')));

    events.length = 0;
    currentTime = '2026-09-29T13:00:00Z';
    await runInboxReader(
      {
        ...base,
        readText: async path => {
          if (path.endsWith('latest.json')) throw new Error('injected read-back failure');
          return Bun.file(path).text();
        },
      },
      config
    );
    expect(events.filter(event => event.startsWith('dispose:'))).toHaveLength(0);
    expect(await Bun.file(join(root, 'state.json')).text()).toContain('2026-09-29T13:00:00.000Z');

    events.length = 0;
    currentTime = '2026-09-29T14:00:00Z';
    const writeFailure = await runInboxReader(
      {
        ...base,
        atomicWrite: async (path, contents) => {
          if (path.endsWith('latest.json')) throw new Error('injected write failure');
          await writeFile(path, contents);
        },
      },
      config
    );
    expect(events.filter(event => event.startsWith('dispose:'))).toHaveLength(0);
    expect(writeFailure.errors.join()).toContain('digest_write_failed');
    expect(await Bun.file(join(root, 'state.json')).text()).toContain('2026-09-29T14:00:00.000Z');
  });

  test('T12 ACTIONABLE never reaches disposeMessageByMachine', async () => {
    const { disposed } = await harness([F1, F2, F3, F4, F5, F6, F7, F8, F9, F10, F11, F12]);
    expect(new Set(disposed.map(row => row.id))).toEqual(
      new Set([F1.id, F2.id, F3.id, F4.id, F7.id])
    );
  });

  test('T13 reader-gap alerts are detected and repeat-suppressed across runs', async () => {
    const root = await mkdtemp(join(tmpdir(), 'inbox-reader-'));
    roots.push(root);
    await mkdir(root, { recursive: true });
    await writeFile(
      join(root, 'state.json'),
      JSON.stringify({ last_run_at: '2026-09-29T00:00:00.000Z' })
    );
    const deps: InboxReaderDeps = {
      root,
      now: () => new Date('2026-09-29T12:00:00Z'),
      listMessages: async () => [],
      registerWorker: async () => undefined,
      heartbeatWorker: async () => undefined,
      log: { info: () => {}, warn: () => {}, error: () => {} },
    };
    const first = await runInboxReader(deps, resolveInboxReaderConfig({}));
    const second = await runInboxReader(deps, resolveInboxReaderConfig({}));
    expect(first.digest?.alerts.map(row => row.kind)).toContain('reader_gap');
    expect(second.digest?.alerts.map(row => row.kind)).not.toContain('reader_gap');
  });

  test('T14 config resolver clamps and floors', () => {
    expect(
      resolveInboxReaderConfig({
        INBOX_READER_MAX_PER_RUN: '0',
        INBOX_READER_MIN_AGE_MS: '60000',
        INBOX_READER_INTERVAL_MS: 'abc',
      })
    ).toMatchObject({ maxPerRun: 1, minAgeMs: 600000, intervalMs: 300000 });
    expect(
      resolveInboxReaderConfig({
        INBOX_READER_MAX_PER_RUN: '9999',
        INBOX_READER_OPERATOR_OWNER: 'reader',
      })
    ).toMatchObject({ maxPerRun: 500, recipients: ['xo', 'operator'] });
  });

  test('T15 operator consumer start is gated on the owner flag', () => {
    expect(shouldStartOperatorInboxConsumer({})).toBe(true);
    expect(shouldStartOperatorInboxConsumer({ INBOX_READER_OPERATOR_OWNER: 'reader' })).toBe(false);
    expect(shouldStartOperatorInboxConsumer({ INBOX_READER_OPERATOR_OWNER: 'READER' })).toBe(true);
  });

  test('T16 heartbeat every run, even when listing fails', async () => {
    let beats = 0;
    const root = await mkdtemp(join(tmpdir(), 'inbox-reader-'));
    roots.push(root);
    const result = await runInboxReader({
      root,
      listMessages: async () => {
        throw new Error('boom');
      },
      registerWorker: async () => undefined,
      heartbeatWorker: async () => {
        beats += 1;
      },
      log: { info: () => {}, warn: () => {}, error: () => {} },
    });
    expect(beats).toBe(1);
    expect(result.errors.join()).toContain('list_failed');
    expect(readWorkerHeartbeatAlarmConfig().workers).toContain('inbox-reader');
  });

  test('T17 surface.jsonl report classifies legacy lines read-only', async () => {
    const lines = (
      await Bun.file(join(import.meta.dir, 'inbox-reader.surface-fixture.jsonl')).text()
    ).split(/\r?\n/);
    expect(buildReportFromSurfaceLines(lines)).toMatchObject({
      counts: { INFO_DUPLICATE: 2, ACTIONABLE: 2 },
      parse_errors: 1,
    });
  });

  test('T19 reader records the receipt race and keeps going', async () => {
    const root = await mkdtemp(join(tmpdir(), 'inbox-reader-'));
    roots.push(root);
    let calls = 0;
    const result = await runInboxReader(
      {
        root,
        now: () => new Date('2026-09-29T12:00:00Z'),
        listMessages: async () => [F1, F3],
        registerWorker: async () => undefined,
        heartbeatWorker: async () => undefined,
        disposeMessageByMachine: async data =>
          ++calls === 1
            ? { ok: false, reason: 'receipt_present' }
            : { ok: true, message: { id: data.id } as never },
        log: { info: () => {}, warn: () => {}, error: () => {} },
      },
      resolveInboxReaderConfig({ INBOX_READER_MODE: 'enforce' })
    );
    expect(result.skipped_race).toBe(1);
    expect(result.errors).toHaveLength(0);
    expect(calls).toBe(2);
  });

  test('T20 full-page alerting covers dry-run, all-race enforce, and successful progress', async () => {
    const rows = [F1, F3, F7, F8, F10].map(row => ({ ...row, recipient: 'xo' as const }));
    const root = await mkdtemp(join(tmpdir(), 'inbox-reader-'));
    roots.push(root);
    const run = (mode: 'dry-run' | 'enforce', outcome: 'race' | 'success') =>
      runInboxReader(
        {
          root,
          now: () => new Date('2026-09-29T12:00:00Z'),
          listMessages: async () => rows,
          registerWorker: async () => undefined,
          heartbeatWorker: async () => undefined,
          disposeMessageByMachine: async data =>
            outcome === 'race'
              ? { ok: false, reason: 'receipt_present' }
              : { ok: true, message: { id: data.id } as never },
          log: { info: () => {}, warn: () => {}, error: () => {} },
        },
        {
          ...resolveInboxReaderConfig({ INBOX_READER_MODE: mode }),
          maxPerRun: 5,
          alertRepeatHours: 0,
        }
      );
    const dryRun = await run('dry-run', 'success');
    const allRace = await run('enforce', 'race');
    const progress = await run('enforce', 'success');
    expect(dryRun.digest?.alerts.map(row => row.kind)).toContain('page_not_advancing');
    expect(allRace.digest?.alerts.map(row => row.kind)).toContain('page_not_advancing');
    expect(progress.digest?.alerts.map(row => row.kind)).not.toContain('page_not_advancing');
  });

  test('T21 a full page of retained ACTIONABLE xo mail neither starves operator nor hides later rows', async () => {
    type Row = typeof F1 & { cursor_seq: number };
    const store: Row[] = [];
    let seq = 0;
    for (let index = 0; index < 600; index += 1) {
      seq += 1;
      store.push({
        ...F1,
        id: `xo-actionable-${index}`,
        sender: 'codex',
        task_type: 'agent_message',
        recipient: 'xo',
        body: `escalation ${index}`,
        cursor_seq: seq,
      } as Row);
    }
    for (const [index, row] of [F1, F3, F4].entries()) {
      seq += 1;
      store.push({ ...row, id: `operator-info-${index}`, cursor_seq: seq } as Row);
    }
    const root = await mkdtemp(join(tmpdir(), 'inbox-reader-'));
    roots.push(root);
    const disposed = new Set<string>();
    const seen = new Set<string>();
    const listCalls: { recipient: string; limit: number; afterSeq?: number }[] = [];
    const run = (mode: 'dry-run' | 'enforce') =>
      runInboxReader(
        {
          root,
          now: () => new Date('2026-09-29T12:00:00Z'),
          listMessages: async ({ recipient, limit, afterSeq }) => {
            listCalls.push({ recipient, limit, afterSeq });
            const rows = store
              .filter(row => row.recipient === recipient && !disposed.has(row.id))
              .filter(row => afterSeq === undefined || row.cursor_seq > afterSeq)
              .slice(0, limit);
            for (const row of rows) seen.add(row.id);
            return rows;
          },
          disposeMessageByMachine: async data => {
            disposed.add(data.id);
            return { ok: true, message: { id: data.id } as never };
          },
          registerWorker: async () => undefined,
          heartbeatWorker: async () => undefined,
          log: { info: () => {}, warn: () => {}, error: () => {} },
        },
        {
          ...resolveInboxReaderConfig({
            INBOX_READER_MODE: mode,
            INBOX_READER_OPERATOR_OWNER: 'reader',
          }),
          alertRepeatHours: 0,
        }
      );

    const first = await run('enforce');
    expect(first.errors).toEqual([]);
    // Fair share: operator is listed in the same run even though xo alone could fill 500.
    expect(first.digest?.counts.operator.listed).toBe(3);
    expect([...disposed].sort()).toEqual(['operator-info-0', 'operator-info-1', 'operator-info-2']);
    expect(first.digest?.counts.xo.listed).toBe(497);
    // The retained ACTIONABLE page does not stop the walk: run 2 resumes after it.
    const second = await run('enforce');
    expect(second.errors).toEqual([]);
    expect(listCalls.some(call => call.recipient === 'xo' && call.afterSeq !== undefined)).toBe(
      true
    );
    for (let index = 0; index < 600; index += 1)
      expect(seen.has(`xo-actionable-${index}`)).toBe(true);
    // No ACTIONABLE row is ever disposed.
    expect([...disposed].every(id => id.startsWith('operator-info-'))).toBe(true);

    // Dry-run walks the whole mailbox across runs too (nothing is ever disposed there).
    disposed.clear();
    seen.clear();
    await rm(join(root, 'state.json'), { force: true });
    await run('dry-run');
    await run('dry-run');
    expect(disposed.size).toBe(0);
    for (let index = 0; index < 600; index += 1)
      expect(seen.has(`xo-actionable-${index}`)).toBe(true);
    expect(seen.has('operator-info-0')).toBe(true);
  });

  test('T22 a budget of 1 rotates across mailboxes so operator is never starved', async () => {
    const root = await mkdtemp(join(tmpdir(), 'inbox-reader-'));
    roots.push(root);
    const store = [
      {
        ...F1,
        id: 'xo-retained',
        sender: 'codex',
        task_type: 'agent_message',
        recipient: 'xo',
        body: 'escalation',
        cursor_seq: 1,
      },
      { ...F1, id: 'operator-one', recipient: 'operator', cursor_seq: 2 },
    ] as (typeof F1 & { cursor_seq: number })[];
    const listed: string[] = [];
    const run = () =>
      runInboxReader(
        {
          root,
          now: () => new Date('2026-09-29T12:00:00Z'),
          listMessages: async ({ recipient, limit, afterSeq }) => {
            const rows = store
              .filter(row => row.recipient === recipient)
              .filter(row => afterSeq === undefined || row.cursor_seq > afterSeq)
              .slice(0, limit);
            for (const row of rows) listed.push(row.id);
            return rows;
          },
          disposeMessageByMachine: async data => ({ ok: true, message: { id: data.id } as never }),
          registerWorker: async () => undefined,
          heartbeatWorker: async () => undefined,
          log: { info: () => {}, warn: () => {}, error: () => {} },
        },
        {
          ...resolveInboxReaderConfig({
            INBOX_READER_MODE: 'dry-run',
            INBOX_READER_MAX_PER_RUN: '1',
            INBOX_READER_OPERATOR_OWNER: 'reader',
          }),
          alertRepeatHours: 0,
        }
      );
    await run();
    await run();
    expect(listed).toContain('operator-one');
    expect(listed).toContain('xo-retained');
  });

  test('retention deletes only expired timestamped run files', async () => {
    const root = await mkdtemp(join(tmpdir(), 'inbox-reader-'));
    roots.push(root);
    await mkdir(join(root, 'runs'), { recursive: true });
    await writeFile(join(root, 'runs', '20260901T120000Z-old.json'), '{}');
    await writeFile(join(root, 'runs', '20260929T110000Z-new.json'), '{}');
    await runInboxReader(
      {
        root,
        now: () => new Date('2026-09-29T12:00:00Z'),
        listMessages: async () => [],
        registerWorker: async () => undefined,
        heartbeatWorker: async () => undefined,
        log: { info: () => {}, warn: () => {}, error: () => {} },
      },
      { ...resolveInboxReaderConfig({}), retentionDays: 14 }
    );
    const runFiles = await readdir(join(root, 'runs'));
    expect(runFiles).not.toContain('20260901T120000Z-old.json');
    expect(runFiles).toContain('20260929T110000Z-new.json');
  });
});

describe('review receipts requiring an owner', () => {
  const stopped = [
    'non_auto_finding_present',
    'remediation_attempts_exhausted',
    'remediation_not_configured',
    'emit_failed',
    'attempt_slot_already_claimed',
  ];
  const badProofs: unknown[] = [
    undefined,
    null,
    {},
    { emitted: false },
    { emitted: 'true', attempt: 1 },
    { emitted: true },
    { emitted: true, attempt: 0 },
    { emitted: true, attempt: -1 },
    { emitted: true, attempt: 1.5 },
    { emitted: true, attempt: '1' },
    { emitted: true, attempt: Number.MAX_SAFE_INTEGER + 1 },
    ...stopped.map(reason => ({ emitted: false, reason })),
  ];
  for (const [index, remediation] of badProofs.entries()) {
    test(`does not expire changes requested without a proven repair handoff (${index})`, async () => {
      const row = {
        ...F1,
        body: JSON.stringify({
          kind: 'pr_review_submit_receipt',
          disposition: 'changes_requested',
          event: 'REQUEST_CHANGES',
          remediation,
        }),
      };
      expect(classifyInboxMessage(row).class).toBe('ACTIONABLE');
      const { disposed, result } = await harness([row]);
      expect(disposed).toHaveLength(0);
      expect(result.digest?.actionable).toHaveLength(1);
    });
  }
  for (const needsOperator of [true, null, 'false', 1, {}]) {
    test(`preserves explicit operator intent ${JSON.stringify(needsOperator)}`, async () => {
      const row = { ...F1, body: JSON.stringify({ ...JSON.parse(F1.body), needsOperator }) };
      expect(classifyInboxMessage(row).class).toBe('ACTIONABLE');
      const { disposed } = await harness([row]);
      expect(disposed).toHaveLength(0);
    });
  }
  for (const [disposition, event] of [
    ['approved', 'REQUEST_CHANGES'],
    ['changes_requested', 'APPROVE'],
  ]) {
    test(`does not expire mismatched ${disposition}/${event}`, async () => {
      const row = {
        ...F1,
        body: JSON.stringify({
          kind: 'pr_review_submit_receipt',
          disposition,
          event,
          remediation: { emitted: true, attempt: 1 },
        }),
      };
      expect(classifyInboxMessage(row).class).toBe('ACTIONABLE');
      const { disposed } = await harness([row]);
      expect(disposed).toHaveLength(0);
    });
  }
  for (const [kind, disposition] of [
    ['pr_review_ingest_receipt', 'queued'],
    ['pr_review_submit_receipt', 'checks_pending'],
  ]) {
    test(`operator intent outranks intermediate ${kind}/${disposition}`, async () => {
      const row = { ...F1, body: JSON.stringify({ kind, disposition, needsOperator: true }) };
      expect(classifyInboxMessage(row).class).toBe('ACTIONABLE');
      const { disposed, result } = await harness([row]);
      expect(disposed).toHaveLength(0);
      expect(result.digest?.actionable).toHaveLength(1);
    });
  }
  test('successful repair handoff stays informational and can expire', async () => {
    const row = {
      ...F1,
      body: JSON.stringify({
        kind: 'pr_review_submit_receipt',
        disposition: 'changes_requested',
        event: 'REQUEST_CHANGES',
        remediation: { emitted: true, attempt: 1 },
        needsOperator: false,
      }),
    };
    expect(classifyInboxMessage(row).class).toBe('INFO_DUPLICATE');
    const { disposed } = await harness([row]);
    expect(disposed).toHaveLength(1);
    expect(disposed[0]?.disposition).toBe('expired');
  });
});

describe('duty officer duplicate escalations', () => {
  test('closed or overtaken XO escalations are INFO_DUPLICATE and stay out of disposal', async () => {
    const closed = 'gh:thinmansoftware/bdc-xo#1001';
    const open = 'gh:thinmansoftware/bdc-xo#1002';
    const rows = [
      dutyOfficerRow('closed-normal', closed),
      dutyOfficerRow('closed-blocker', closed, { priority: 'blocker' }),
      dutyOfficerRow('open-normal', open),
      dutyOfficerRow('open-blocker', open, { priority: 'blocker' }),
    ];
    const evidence = new Map<string, DutyOfficerSubjectEvidence | 'fail'>([
      ['thinmansoftware/bdc-xo#1001', { ok: true, state: 'closed', comments: [] }],
      [
        'thinmansoftware/bdc-xo#1002',
        {
          ok: true,
          state: 'open',
          comments: [
            {
              body: 'later human note',
              created_at: '2026-09-28T08:00:00.000Z',
            },
            {
              body: 'Duty Officer status is already in the thread',
              created_at: '2026-09-28T06:00:00.000Z',
            },
          ],
        },
      ],
    ]);
    const { disposed, result, evidenceCalls } = await harness(rows, 'enforce', evidence);
    expect(result.errors).toEqual([]);
    expect(result.digest?.counts.xo).toMatchObject({ INFO_DUPLICATE: 4, ACTIONABLE: 0 });
    expect(result.digest?.counts_by_rule.info_duty_officer_duplicate).toBe(4);
    expect(result.digest?.counts_by_rule.blocker_priority).toBeUndefined();
    expect(result.digest?.actionable).toEqual([]);
    expect(result.digest?.disposal_plan).toEqual([]);
    expect(disposed).toEqual([]);
    expect(evidenceCalls).toEqual(['thinmansoftware/bdc-xo#1001', 'thinmansoftware/bdc-xo#1002']);
    expect(result.digest?.duty_officer_duplicate_review).toEqual([
      {
        id: 'closed-normal',
        subject_key: closed,
        evidence: 'closed',
        comment_created_at: null,
      },
      {
        id: 'closed-blocker',
        subject_key: closed,
        evidence: 'closed',
        comment_created_at: null,
      },
      {
        id: 'open-normal',
        subject_key: open,
        evidence: 'newer_comment',
        comment_created_at: '2026-09-28T06:00:00.000Z',
      },
      {
        id: 'open-blocker',
        subject_key: open,
        evidence: 'newer_comment',
        comment_created_at: '2026-09-28T06:00:00.000Z',
      },
    ]);
  });

  test('unproven or unrelated rows keep their baseline classification', async () => {
    const createdAt = '2026-09-28T00:00:00.000Z';
    const rows = [
      dutyOfficerRow('eq-2001', 'gh:thinmansoftware/bdc-xo#2001', { created_at: createdAt }),
      dutyOfficerRow('null-subject', null),
      dutyOfficerRow('wo-subject', 'wo:WO-EXAMPLE'),
      dutyOfficerRow('throw-2004', 'gh:thinmansoftware/bdc-xo#2004'),
      dutyOfficerRow('other-kind-2003', 'gh:thinmansoftware/bdc-xo#2003', {
        body: JSON.stringify({ kind: 'handoff', note: 'not an escalation' }),
      }),
      dutyOfficerRow('non-xo-2003', 'gh:thinmansoftware/bdc-xo#2003', { recipient: 'operator' }),
      dutyOfficerRow('nudge-2002', 'gh:thinmansoftware/bdc-xo#2002', { priority: 'blocker' }),
      dutyOfficerRow('plain-blocker-2003', 'gh:thinmansoftware/bdc-xo#2003', {
        body: 'production is down',
        priority: 'blocker',
      }),
    ];
    const evidence = new Map<string, DutyOfficerSubjectEvidence | 'fail'>([
      [
        'thinmansoftware/bdc-xo#2001',
        {
          ok: true,
          state: 'open',
          comments: [
            { body: 'same time', created_at: createdAt },
            { body: 'older note', created_at: '2026-09-27T12:00:00.000Z' },
          ],
        },
      ],
      [
        'thinmansoftware/bdc-xo#2002',
        {
          ok: true,
          state: 'open',
          comments: [
            {
              body: `${DUTY_OFFICER_NUDGE_MARKER}\nDuty Officer nudge: idle`,
              created_at: '2026-09-28T06:00:00.000Z',
            },
          ],
        },
      ],
      ['thinmansoftware/bdc-xo#2003', { ok: true, state: 'closed', comments: [] }],
      ['thinmansoftware/bdc-xo#2004', 'fail'],
    ]);
    const { result, evidenceCalls, warnings } = await harness(rows, 'enforce', evidence);
    expect(result.digest).not.toBeNull();
    expect(result.errors).toEqual([]);
    expect(result.digest?.duty_officer_duplicate_review).toEqual([]);
    expect(result.digest?.disposal_plan).toEqual([]);
    expect(result.digest?.counts_by_rule.info_duty_officer_duplicate).toBeUndefined();
    expect(evidenceCalls).toEqual([
      'thinmansoftware/bdc-xo#2001',
      'thinmansoftware/bdc-xo#2004',
      'thinmansoftware/bdc-xo#2002',
    ]);
    expect(warnings).toEqual([
      { owner: 'thinmansoftware', repo: 'bdc-xo', number: 2004, errorName: 'Error' },
    ]);
    const ruleById = new Map(result.digest?.actionable.map(item => [item.id, item.rule_id]));
    expect(ruleById.get('eq-2001')).toBe('unknown_sender');
    expect(ruleById.get('null-subject')).toBe('unknown_sender');
    expect(ruleById.get('wo-subject')).toBe('unknown_sender');
    expect(ruleById.get('throw-2004')).toBe('unknown_sender');
    expect(ruleById.get('other-kind-2003')).toBe('unknown_sender');
    expect(ruleById.get('non-xo-2003')).toBe('unknown_sender');
    expect(ruleById.get('nudge-2002')).toBe('blocker_priority');
    expect(ruleById.get('plain-blocker-2003')).toBe('blocker_priority');
    expect(result.digest?.actionable).toHaveLength(8);
  });

  test('dry-run duplicate review is repeatable and enforce does not dispose duplicates', async () => {
    const subject = 'gh:thinmansoftware/bdc-xo#3001';
    const rows = [
      dutyOfficerRow('acked-dup', subject, {
        created_at: '2026-09-01T00:00:00.000Z',
        acknowledged_at: '2026-09-02T00:00:00.000Z',
      }),
      dutyOfficerRow('open-dup', subject, { created_at: '2026-09-01T00:00:00.000Z' }),
    ];
    const evidence = new Map<string, DutyOfficerSubjectEvidence | 'fail'>([
      ['thinmansoftware/bdc-xo#3001', { ok: true, state: 'closed', comments: [] }],
    ]);
    const root = await mkdtemp(join(tmpdir(), 'inbox-reader-'));
    const expectedReview = [
      {
        id: 'open-dup',
        subject_key: subject,
        evidence: 'closed',
        comment_created_at: null,
      },
    ];
    const runs: Awaited<ReturnType<typeof harness>>[] = [];
    const markdowns: string[] = [];
    for (const mode of ['dry-run', 'dry-run', 'enforce'] as const) {
      runs.push(await harness(rows, mode, evidence, root));
      markdowns.push(await Bun.file(join(root, 'latest.md')).text());
    }
    const sections = markdowns.map(duplicateReviewSection);
    for (const [index, run] of runs.entries()) {
      expect(run.disposed).toEqual([]);
      expect(run.evidenceCalls).toEqual(['thinmansoftware/bdc-xo#3001']);
      expect(run.result.errors).toEqual([]);
      expect(run.result.digest?.mode).toBe(index === 2 ? 'enforce' : 'dry-run');
      expect(run.result.digest?.counts.xo).toMatchObject({
        INFO_DUPLICATE: 2,
        ACTIONABLE: 0,
        acked_open: 1,
      });
      expect(run.result.digest?.disposal_plan).toEqual([]);
      expect(run.result.digest?.disposal_results).toEqual([]);
      expect(run.result.digest?.duty_officer_duplicate_review).toEqual(expectedReview);
    }
    expect(markdowns[0]).toContain('Mode: dry-run');
    expect(markdowns[1]).toContain('Mode: dry-run');
    expect(markdowns[2]).toContain('Mode: enforce');
    expect(sections[0]).toBe(sections[1]);
    expect(sections[2]).toBe(sections[0]);
    expect(sections[0]).toBe(`## XO duplicate review\n\n- open-dup ${subject} closed`);
    expect(sections[0]).not.toContain('acked-dup');
  });

  test('security-detector comments do not prove blocker escalations duplicate', async () => {
    const commentOnly = 'gh:thinmansoftware/bdc-xo#4001';
    const issueMarker = 'gh:thinmansoftware/bdc-xo#4002';
    const humanAfter = 'gh:thinmansoftware/bdc-xo#4003';
    const rows = [
      dutyOfficerRow('detector-comment-blocker', commentOnly, { priority: 'blocker' }),
      dutyOfficerRow('detector-issue-blocker', issueMarker, { priority: 'blocker' }),
      dutyOfficerRow('human-after-detector', humanAfter, { priority: 'blocker' }),
    ];
    const evidence = new Map<string, DutyOfficerSubjectEvidence | 'fail'>([
      [
        'thinmansoftware/bdc-xo#4001',
        {
          ok: true,
          state: 'open',
          comments: [
            {
              body: '<!-- security-detector -->\nverdict: alarm\nreasons: none',
              created_at: '2026-09-28T06:00:00.000Z',
            },
          ],
        },
      ],
      [
        'thinmansoftware/bdc-xo#4002',
        {
          ok: true,
          state: 'open',
          comments: [
            {
              body: '<!-- security-detector-issue -->\nverdict: alarm',
              created_at: '2026-09-28T06:00:00.000Z',
            },
          ],
        },
      ],
      [
        'thinmansoftware/bdc-xo#4003',
        {
          ok: true,
          state: 'open',
          comments: [
            {
              body: '<!-- security-detector -->\nverdict: clean',
              created_at: '2026-09-28T06:00:00.000Z',
            },
            {
              body: 'operator replied on the issue',
              created_at: '2026-09-28T07:00:00.000Z',
            },
          ],
        },
      ],
    ]);
    const { result } = await harness(rows, 'enforce', evidence);
    expect(result.errors).toEqual([]);
    expect(result.digest?.counts_by_rule.info_duty_officer_duplicate).toBe(1);
    expect(result.digest?.counts_by_rule.blocker_priority).toBe(2);
    expect(result.digest?.duty_officer_duplicate_review).toEqual([
      {
        id: 'human-after-detector',
        subject_key: humanAfter,
        evidence: 'newer_comment',
        comment_created_at: '2026-09-28T07:00:00.000Z',
      },
    ]);
    const ruleById = new Map(result.digest?.actionable.map(item => [item.id, item.rule_id]));
    expect(ruleById.get('detector-comment-blocker')).toBe('blocker_priority');
    expect(ruleById.get('detector-issue-blocker')).toBe('blocker_priority');
    expect(ruleById.has('human-after-detector')).toBe(false);
  });
});

function githubJson(body: unknown, link?: string): Response {
  const headers = new Headers();
  if (link !== undefined) headers.set('link', link);
  return new Response(JSON.stringify(body), { status: 200, headers });
}

describe('duty officer subject comment reads', () => {
  const issue = { owner: 'thinmansoftware', repo: 'bdc-xo', number: 9 };

  test('missing or non-string comment fields are not proof', async () => {
    const pages = [
      [{ body: null, created_at: '2026-09-28T06:00:00.000Z' }],
      [{ created_at: '2026-09-28T06:00:00.000Z' }],
      [{ body: 'note', created_at: null }],
      [{ body: 'note' }],
      [
        { body: 'visible human note', created_at: '2026-09-28T06:00:00.000Z' },
        { body: null, created_at: '2026-09-28T07:00:00.000Z' },
      ],
    ];
    for (const comments of pages) {
      const evidence = await readDutyOfficerSubjectDefault(issue, async url =>
        url.includes('/comments') ? githubJson(comments) : githubJson({ state: 'open' })
      );
      expect(evidence).toEqual({ ok: false });
    }
  });

  test('a string body is kept even when it is empty', async () => {
    const evidence = await readDutyOfficerSubjectDefault(issue, async url =>
      url.includes('/comments')
        ? githubJson([{ body: '', created_at: '2026-09-28T06:00:00.000Z' }])
        : githubJson({ state: 'open' })
    );
    expect(evidence).toEqual({
      ok: true,
      state: 'open',
      comments: [{ body: '', created_at: '2026-09-28T06:00:00.000Z' }],
    });
  });

  test('an empty comment page still follows the next link', async () => {
    const seen: string[] = [];
    const evidence = await readDutyOfficerSubjectDefault(issue, async url => {
      seen.push(url);
      if (!url.includes('/comments')) return githubJson({ state: 'open' });
      if (url.includes('page=2')) {
        return githubJson([{ body: 'human follow-up', created_at: '2026-09-28T06:00:00.000Z' }]);
      }
      return githubJson(
        [],
        '<https://api.github.com/repos/thinmansoftware/bdc-xo/issues/9/comments?per_page=100&page=2>; rel="next"'
      );
    });
    expect(evidence).toEqual({
      ok: true,
      state: 'open',
      comments: [{ body: 'human follow-up', created_at: '2026-09-28T06:00:00.000Z' }],
    });
    expect(seen.some(url => url.includes('page=2'))).toBe(true);
  });

  test('an empty comment page without a next link is a complete read', async () => {
    const evidence = await readDutyOfficerSubjectDefault(issue, async url =>
      url.includes('/comments') ? githubJson([]) : githubJson({ state: 'open' })
    );
    expect(evidence).toEqual({ ok: true, state: 'open', comments: [] });
  });
});

describe('overseer merge notices (bdc-xo#7211)', () => {
  const lines = MERGE_NOTICE_BODY.split('\n');
  const variant = (id: string, values: Partial<InboxMessage>): InboxMessage =>
    ({ ...F13, id, ...values }) as InboxMessage;

  test('R6 is listed with its plan number', () => {
    expect(INBOX_READER_RULES).toContainEqual({
      id: 'info_merge_notice',
      class: 'INFO_DUPLICATE',
      number: 'R6',
    });
  });

  test('the exact merge notice is INFO_DUPLICATE info_merge_notice', () => {
    expect(classifyInboxMessage(F13)).toMatchObject({
      class: 'INFO_DUPLICATE',
      rule_id: 'info_merge_notice',
    });
  });

  test('bodies written by mergeReceiptMailboxBody for both paths match R6', () => {
    for (const path of ['merge manager', 'merge bridge'] as const) {
      const body = mergeReceiptMailboxBody({
        ref: { owner: 'thinmansoftware', repo: 'bdc-xo', number: 7211 },
        prUrl: 'https://github.com/thinmansoftware/bdc-xo/pull/7211',
        baseBranch: 'main',
        headSha: 'a'.repeat(40),
        mergeSha: 'b'.repeat(40),
        path,
      });
      expect(classifyInboxMessage(variant(`gen-${path}`, { body })).rule_id).toBe(
        'info_merge_notice'
      );
    }
  });

  const negatives: [string, Partial<InboxMessage>][] = [
    ['blocker priority', { priority: 'blocker' }],
    ['missing priority', { priority: undefined }],
    ['high priority', { priority: 'high' }],
    ['sentence removed', { body: lines.slice(0, 4).join('\n') }],
    ['sentence reworded', { body: [...lines.slice(0, 4), 'No action is needed yet.'].join('\n') }],
    ['trailing instruction', { body: `${MERGE_NOTICE_BODY}\nRevert it now.` }],
    ['trailing newline', { body: `${MERGE_NOTICE_BODY}\n` }],
    ['leading text', { body: `Note: ${MERGE_NOTICE_BODY}` }],
    ['CRLF line ends', { body: lines.join('\r\n') }],
    ['lines joined on one line', { body: lines.join(' ') }],
    [
      'URL and subject disagree',
      {
        body: MERGE_NOTICE_BODY.replace(
          '(thinmansoftware/bdc-harness#1645)',
          '(thinmansoftware/bdc-harness#1646)'
        ),
      },
    ],
    [
      'not a github.com URL',
      { body: MERGE_NOTICE_BODY.replace('https://github.com/', 'https://github.example.com/') },
    ],
    [
      'merge commit unknown',
      {
        body: MERGE_NOTICE_BODY.replace(
          'Merge commit: 27f41929a0b1c2d3e4f5061728394a5b6c7d8e9f',
          'Merge commit: unknown'
        ),
      },
    ],
    [
      'short head sha',
      {
        body: MERGE_NOTICE_BODY.replace(
          'Head: 9b8c7d6e5f4a3b2c1d0e9f8a7b6c5d4e3f2a1b0c',
          'Head: 9b8c7d6e'
        ),
      },
    ],
    ['path text changed', { body: MERGE_NOTICE_BODY.replace('the merge manager', 'a person') }],
    [
      'extra line in the middle',
      { body: [...lines.slice(0, 2), 'Merge it again.', ...lines.slice(2)].join('\n') },
    ],
    [
      'merge retries exhausted at normal priority',
      {
        body: [
          'Merge retries exhausted: unknown (verdict v1) was not merged after 3 attempts.',
          'Head: 9b8c7d6e5f4a3b2c1d0e9f8a7b6c5d4e3f2a1b0c',
          'Last reason: transient_exhausted:open_pr_not_found',
          'No action is needed.',
        ].join('\n'),
      },
    ],
    ['unknown overseer agent_message', { body: 'Overseer note: the queue looks long today.' }],
    ['another sender', { sender: 'codex' }],
    ['taskmaster sender', { sender: 'taskmaster' }],
    ['run_report task type', { task_type: 'run_report' }],
  ];
  for (const [label, values] of negatives) {
    test(`stays ACTIONABLE: ${label}`, () => {
      expect(classifyInboxMessage(variant(`neg-${label}`, values)).class).toBe('ACTIONABLE');
    });
  }

  test('enforce expires only the exact merge notice, under R6, and counts it', async () => {
    const rows = [
      F13,
      ...negatives.map(([label, values], index) => variant(`neg-${index}-${label}`, values)),
    ];
    const { disposed, result } = await harness(rows);
    expect(disposed.map(item => item.id)).toEqual([F13.id]);
    expect(disposed[0]).toMatchObject({ disposition: 'expired', requireNoReceipt: true });
    expect(result.digest?.counts_by_rule.info_merge_notice).toBe(1);
    expect(result.digest?.counts.operator?.INFO_DUPLICATE).toBe(1);
    expect(result.digest?.disposal_plan).toEqual([
      expect.objectContaining({
        id: F13.id,
        rule_id: 'info_merge_notice',
        reason: expect.stringMatching(/^inbox-reader R6 info_merge_notice: /),
      }),
    ]);
  });
});
