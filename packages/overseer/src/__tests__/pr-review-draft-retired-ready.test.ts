/**
 * bdc-xo#7524 (Grok review of bdc-harness #1684, finding 1): the review worker retires a row whose
 * PR is a confirmed draft. That row holds the plain exact-head idempotency key, so before this fix
 * a ready_for_review delivery for the SAME head returned the retired row and the head was never
 * reviewed. Runs createRealIngestDeps against a REAL SqliteAdapter, no mocked dispatch DAL, so the
 * idempotency and repeat_reason_required rules are the real ones.
 */
import { afterEach, beforeEach, describe, expect, test as bunTest } from 'bun:test';
import { createHmac } from 'crypto';
import { unlinkSync } from 'fs';
import { join } from 'path';
import { runWithBoundDatabase } from './isolated-database';

let db: import('@archon/core/db/adapters/sqlite').SqliteAdapter;
let currentDbPath = '';

function test(name: string, fn: () => Promise<unknown>): void {
  bunTest(name, () => {
    if (!db) throw new Error('sqlite adapter was not created');
    return runWithBoundDatabase(db, () => Promise.resolve(fn()));
  });
}

const { SqliteAdapter } = await import('@archon/core/db/adapters/sqlite');
const { createRealIngestDeps } = await import('../pr-review-wiring.ts');
const { ingestPullRequestEvent, reviewEnqueueKey } = await import('../pr-review-ingest.ts');
const {
  createJudgeLadderBreaker,
  recordJudgeRungOutage,
  recoverParkedJudgeHeads,
  resetJudgeLadderHealth,
} = await import('../judge-ladder-health.ts');

const CONFIG = { webhookSecret: 'draft-retired-secret', reviewerIdentity: 'thinman-overseer[bot]' };
const HEAD = '4'.repeat(40);

function cleanupDb(path: string): void {
  for (const suffix of ['', '-wal', '-shm']) {
    try {
      unlinkSync(path + suffix);
    } catch {
      /* file may not exist */
    }
  }
}

function deliver(action: string, draft: boolean, deliveryId: string) {
  const payload = JSON.stringify({
    action,
    number: 7524,
    pull_request: {
      number: 7524,
      draft,
      head: { sha: HEAD, ref: 'spec-branch' },
      base: { ref: 'main', sha: '5'.repeat(40) },
      user: { login: 'bluedevilcollectibles' },
    },
    repository: { name: 'bdc-xo', owner: { login: 'thinmansoftware' } },
  });
  const signature =
    'sha256=' + createHmac('sha256', CONFIG.webhookSecret).update(payload).digest('hex');
  return ingestPullRequestEvent(
    { rawBody: payload, signature, eventType: 'pull_request', deliveryId },
    createRealIngestDeps(CONFIG)
  );
}

/** What the review worker writes when it retires a row (review-worker-clock.ts). */
async function retire(messageId: string, resultBody: Record<string, unknown>): Promise<void> {
  await db.query(
    `UPDATE agent_dispatch_messages SET status = 'done', task_outcome = 'succeeded',
       result_body = $1, completed_at = $2 WHERE id = $3`,
    [JSON.stringify(resultBody), new Date().toISOString(), messageId]
  );
}

async function rowOf(id: string) {
  const rows = await db.query<{
    status: string;
    repeat_reason: string | null;
    idempotency_key: string;
  }>('SELECT status, repeat_reason, idempotency_key FROM agent_dispatch_messages WHERE id = $1', [
    id,
  ]);
  return rows.rows[0];
}

describe('a head retired as a draft is reviewed when the PR is marked ready (real Dispatch)', () => {
  beforeEach(() => {
    currentDbPath = join(
      import.meta.dir,
      `.test-draft-retired-${Date.now()}-${Math.random().toString(36).slice(2)}.db`
    );
    db = new SqliteAdapter(currentDbPath);
  });

  afterEach(async () => {
    resetJudgeLadderHealth();
    await db.close();
    cleanupDb(currentDbPath);
  });

  test('ready_for_review after a draft-retired row queues a NEW row on the same head', async () => {
    const first = await deliver('opened', false, 'd-1');
    expect(first.disposition).toBe('queued');
    const retiredId = first.messageId as string;
    await retire(retiredId, { disposition: 'pr_is_draft', reason: 'pr_is_draft_before_judge' });

    const ready = await deliver('ready_for_review', false, 'd-2');
    expect(ready.disposition).toBe('queued');
    expect(ready.messageId).toBeDefined();
    expect(ready.messageId).not.toBe(retiredId);
    const fresh = await rowOf(ready.messageId as string);
    expect(fresh?.status).toBe('queued');
    expect(fresh?.repeat_reason).toBe(`review_after_draft:${retiredId}`);
    expect(fresh?.idempotency_key.endsWith(`:after-draft:${retiredId}`)).toBe(true);

    // A duplicate delivery of the same ready event is a no-op on the fresh row.
    const again = await deliver('ready_for_review', false, 'd-3');
    expect(again.disposition).toBe('duplicate_delivery');
    expect(again.messageId).toBe(ready.messageId);
  });

  test('a second draft-and-ready cycle on the same head gets its own fresh row', async () => {
    const first = await deliver('opened', false, 'c-1');
    await retire(first.messageId as string, {
      disposition: 'pr_is_draft',
      reason: 'pr_is_draft_at_submit',
    });
    const second = await deliver('ready_for_review', false, 'c-2');
    await retire(second.messageId as string, {
      disposition: 'pr_is_draft',
      reason: 'pr_is_draft_before_judge',
    });
    const third = await deliver('ready_for_review', false, 'c-3');
    expect(third.disposition).toBe('queued');
    expect(new Set([first.messageId, second.messageId, third.messageId]).size).toBe(3);
    expect((await rowOf(third.messageId as string))?.repeat_reason).toBe(
      `review_after_draft:${second.messageId}`
    );
  });

  // Grok re-check finding 1: with the judge ladder exhausted, ready_for_review PARKS the head
  // instead of enqueuing it. The parked key must be the after-draft key, or recovery would enqueue
  // onto the retired row (an idempotency hit) and drop the head.
  test('a head parked by the judge-ladder breaker after a draft is recovered onto a NEW row', async () => {
    const first = await deliver('opened', false, 'p-1');
    const retiredId = first.messageId as string;
    await retire(retiredId, { disposition: 'pr_is_draft', reason: 'pr_is_draft_at_submit' });

    const parked: {
      idempotencyKey: string;
      correlationId: string;
      baseRef: string;
      author: string;
    }[] = [];
    const deps = {
      ...createRealIngestDeps(CONFIG),
      judgeLadderBreaker: {
        check: () => ({ rungs: [], until: 'unknown' }),
        park: (head: (typeof parked)[number]) => {
          parked.push(head);
        },
        notify: async () => false,
      },
    };
    const payload = JSON.stringify({
      action: 'ready_for_review',
      number: 7524,
      pull_request: {
        number: 7524,
        draft: false,
        head: { sha: HEAD, ref: 'spec-branch' },
        base: { ref: 'main', sha: '5'.repeat(40) },
        user: { login: 'bluedevilcollectibles' },
      },
      repository: { name: 'bdc-xo', owner: { login: 'thinmansoftware' } },
    });
    const signature =
      'sha256=' + createHmac('sha256', CONFIG.webhookSecret).update(payload).digest('hex');
    const blocked = await ingestPullRequestEvent(
      { rawBody: payload, signature, eventType: 'pull_request', deliveryId: 'p-2' },
      deps
    );
    expect(blocked.disposition).toBe('blocked');
    expect(parked).toHaveLength(1);
    expect(parked[0]?.idempotencyKey.endsWith(`:after-draft:${retiredId}`)).toBe(true);

    // What recoverParkedJudgeHeads sends once the ladder is open again.
    const recovered = await deps.enqueueReviewWork({
      correlationId: parked[0]!.correlationId,
      idempotencyKey: parked[0]!.idempotencyKey,
      owner: 'thinmansoftware',
      repo: 'bdc-xo',
      prNumber: 7524,
      headSha: HEAD,
      baseRef: parked[0]!.baseRef,
      author: parked[0]!.author,
      repeatReason: `judge_ladder_recovered:${HEAD}`,
      headCiGreen: false,
    });
    expect(recovered.messageId).not.toBe(retiredId);
    expect((await rowOf(recovered.messageId))?.status).toBe('queued');
  });

  // Grok round-3 finding: park keeps the FIRST key per head. A head parked under the plain key
  // before its row was retired as a draft must still be recovered onto a new row. Real breaker,
  // real recovery, real Dispatch.
  test('real breaker: parked before the draft retire, recovered onto a NEW after-draft row', async () => {
    const t0 = new Date();
    let clock = t0;
    const ladder = ['codex', 'grok'];
    const breaker = createJudgeLadderBreaker({
      ladder,
      now: () => clock,
      sendOperatorMessage: async () => {},
    });
    const deps = { ...createRealIngestDeps(CONFIG), judgeLadderBreaker: breaker };
    const send = (action: string, id: string) => {
      const payload = JSON.stringify({
        action,
        number: 7524,
        pull_request: {
          number: 7524,
          draft: false,
          head: { sha: HEAD, ref: 'spec-branch' },
          base: { ref: 'main', sha: '5'.repeat(40) },
          user: { login: 'bluedevilcollectibles' },
        },
        repository: { name: 'bdc-xo', owner: { login: 'thinmansoftware' } },
      });
      const signature =
        'sha256=' + createHmac('sha256', CONFIG.webhookSecret).update(payload).digest('hex');
      return ingestPullRequestEvent(
        { rawBody: payload, signature, eventType: 'pull_request', deliveryId: id },
        deps
      );
    };

    // 1. Queued while the ladder is healthy.
    const first = await send('opened', 'rb-1');
    expect(first.disposition).toBe('queued');
    const retiredId = first.messageId as string;
    // 2. Every rung goes out (no stated retry: believed for the 60-minute TTL).
    for (const rung of ladder) {
      recordJudgeRungOutage(rung, { kind: 'auth_expired', code: 'auth_expired' }, t0);
    }
    // 3. A redelivery parks the head under the PLAIN key (its row is not retired yet).
    expect((await send('reopened', 'rb-2')).disposition).toBe('blocked');
    // 4. The worker retires the row as a draft.
    await retire(retiredId, { disposition: 'pr_is_draft', reason: 'pr_is_draft_at_submit' });
    // 5. ready_for_review during the outage: blocked, and park keeps the first (plain) key.
    expect((await send('ready_for_review', 'rb-3')).disposition).toBe('blocked');
    // 6. The ladder opens again and recovery runs with the real ingest deps.
    clock = new Date(t0.getTime() + 2 * 60 * 60 * 1000);
    const outcome = await recoverParkedJudgeHeads(deps, ladder, clock);
    expect(outcome.recovered).toHaveLength(1);
    const queued = (
      await db.query<{ id: string; idempotency_key: string }>(
        `SELECT id, idempotency_key FROM agent_dispatch_messages
         WHERE task_type = 'run_review' AND status = 'queued'`
      )
    ).rows;
    expect(queued).toHaveLength(1);
    expect(queued[0]?.id).not.toBe(retiredId);
    expect(queued[0]?.idempotency_key.endsWith(`:after-draft:${retiredId}`)).toBe(true);
  });

  test('control: a head with a real verdict is still a duplicate (behaviour unchanged)', async () => {
    const first = await deliver('opened', false, 'r-1');
    await retire(first.messageId as string, { disposition: 'approved', event: 'APPROVE' });
    const again = await deliver('ready_for_review', false, 'r-2');
    expect(again.disposition).toBe('duplicate_delivery');
    expect(again.messageId).toBe(first.messageId);
  });

  test('control: a failed draft read (not confirmed) is not treated as a retired draft', async () => {
    const first = await deliver('opened', false, 'f-1');
    await retire(first.messageId as string, {
      disposition: 'pr_is_draft',
      reason: 'draft_recheck_failed:ECONNRESET',
    });
    const again = await deliver('ready_for_review', false, 'f-2');
    expect(again.disposition).toBe('duplicate_delivery');
    expect(again.messageId).toBe(first.messageId);
  });
});

describe('reviewEnqueueKey', () => {
  const ref = { owner: 'o', repo: 'r', prNumber: 1, headSha: HEAD };
  const work = (messageId: string, headSha: string, draftRetired?: boolean) => ({
    messageId,
    headSha,
    status: 'done' as const,
    verdict: null,
    verdictId: null,
    isAutoRereview: false,
    headCiGreen: false,
    ...(draftRetired ? { draftRetired: true } : {}),
  });

  bunTest('plain key when no row on this head was retired as a draft', () => {
    const key = reviewEnqueueKey(ref, [work('a', HEAD), work('b', 'other', true)]);
    expect(key.afterDraftOf).toBeNull();
    expect(key.idempotencyKey).toBe(`pr-review:o/r#1@${HEAD}`);
  });

  bunTest('names the newest draft-retired row on this head', () => {
    const key = reviewEnqueueKey(ref, [work('new', HEAD, true), work('old', HEAD, true)]);
    expect(key.afterDraftOf).toBe('new');
    expect(key.idempotencyKey).toBe(`pr-review:o/r#1@${HEAD}:after-draft:new`);
  });
});
