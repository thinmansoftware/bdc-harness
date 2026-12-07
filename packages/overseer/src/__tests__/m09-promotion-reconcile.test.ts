import { expect, test } from 'bun:test';
import { createPromotionGate, type PromotionRequest } from '../m09-promotion-gate-wiring';
import { runMergeBridgeScheduler } from '../service';
import { createPromotionCommentReconciler } from '../m09-promotion-reconcile';

const repository = 'thinmansoftware/shopops';
const head = 'a'.repeat(40);
const movedHead = 'b'.repeat(40);
const pin = 'c'.repeat(40);
const blob = 'd'.repeat(40);
const motionId = 'M-20261129a';
const path = `docs/board/motions/${motionId}-promotion.md`;
const block = `M-09 promotion:\nmotion_id: ${motionId}\napproved_sha: ${head}`;
const record = `---
motion_id: ${motionId}
governs: M-09
repository: ${repository}
status: CARRIED
approved_sha: ${head}
promotion_pr: ${repository}#10
promotion_base: master
---
`;
const bot = { id: 316351793, login: 'thinman-overseer[bot]', type: 'Bot' };
const appId = 4574893;
const target = { repository, number: 10, head, base: 'master' };

function github() {
  const calls: { route: string; data: Record<string, unknown> }[] = [];
  const state = {
    pin,
    blob,
    head,
    base: 'master',
    prState: 'open',
    body: 'Existing description',
    record,
    paths: [path],
    truncated: false,
    unreadable: false,
    checksUnavailable: false,
    commentsUnavailable: false,
    loseCommentResponse: false,
    concurrentDescription: undefined as string | undefined,
    comments: [] as { body: string; user: typeof bot }[],
  };
  const request: PromotionRequest = async (route, data) => {
    calls.push({ route, data });
    if (route.includes('/git/ref/')) return { data: { object: { sha: state.pin } } };
    if (route.includes('/git/trees/')) {
      return {
        data: {
          truncated: state.truncated,
          tree: state.paths.map(path => ({ type: 'blob', mode: '100644', path, sha: state.blob })),
        },
      };
    }
    if (route === 'POST /graphql') {
      if (state.unreadable) throw Error('motion unavailable');
      return {
        data: {
          data: { repository: { b0: { oid: state.blob, isTruncated: false, text: state.record } } },
        },
      };
    }
    if (route.includes('/contents/')) {
      if (state.unreadable) throw Error('motion unavailable');
      return {
        data: { encoding: 'base64', content: Buffer.from(state.record).toString('base64') },
      };
    }
    if (route === 'GET /repos/{owner}/{repo}/issues/{issue_number}/comments') {
      if (state.commentsUnavailable) throw Error('comments unavailable');
      return { data: state.comments.slice((Number(data.page) - 1) * 100, Number(data.page) * 100) };
    }
    if (route === 'POST /repos/{owner}/{repo}/issues/{issue_number}/comments') {
      const comment = { body: String(data.body), user: bot };
      if (state.concurrentDescription !== undefined) state.body = state.concurrentDescription;
      state.comments.push(comment);
      if (state.loseCommentResponse) throw Error('response lost');
      return { data: comment };
    }
    if (route.includes('/commits/{commit_sha}/pulls')) return { data: [] };
    if (route === 'GET /repos/{owner}/{repo}/pulls/{pull_number}') {
      return {
        data: {
          number: data.pull_number,
          body: state.body,
          state: state.prState,
          head: { sha: state.head },
          base: { ref: state.base, repo: { full_name: repository } },
        },
      };
    }
    if (route.includes('/compare/')) return { data: { behind_by: 0 } };
    if (route.startsWith('GET') && route.includes('/check-runs'))
      return { data: { check_runs: [] } };
    if (route.includes('/check-runs')) {
      if (state.checksUnavailable) throw Object.assign(Error('unavailable'), { status: 403 });
      return { data: { id: 123 } };
    }
    throw Error(`unexpected route ${route}`);
  };
  return { calls, request, state };
}

test('the existing merge-bridge scheduler runs one isolated promotion step per cycle', async () => {
  const steps: string[] = [];
  const input = {
    once: true,
    run: async () => {
      steps.push('bridge');
      throw Error('merge unavailable');
    },
    reconcilePromotionComments: async () => {
      steps.push('promotion');
    },
  };
  await runMergeBridgeScheduler(input);
  expect(steps).toEqual(['bridge', 'promotion']);
});

test('only an App-authored block passes for the live PR and head', async () => {
  const f = github();
  const gate = createPromotionGate(f.request, appId, { retryDelay: async () => {} });
  f.state.comments.push({ body: block, user: { ...bot, id: 7 } });
  expect((await gate(target))?.conclusion).toBe('failure');
  f.state.comments.push({ body: block, user: bot });
  expect((await gate(target))?.conclusion).toBe('success');
  f.state.head = movedHead;
  const moved = await gate({ ...target, head: movedHead });
  expect(moved?.conclusion).toBe('failure');
  expect(moved?.rules.find(rule => rule.name.endsWith('6 approved_sha'))?.pass).toBe(false);
});

const commentPost = 'POST /repos/{owner}/{repo}/issues/{issue_number}/comments';

test('one scheduled cycle posts once, preserves concurrent body edits and publishes success', async () => {
  const f = github();
  const gate = createPromotionGate(f.request, appId, { retryDelay: async () => {} });
  const makeReconciler = () => createPromotionCommentReconciler(f.request, gate);
  const reconcile = makeReconciler();
  const cycle = (run: () => Promise<void>) =>
    runMergeBridgeScheduler({ once: true, run: async () => {}, reconcilePromotionComments: run });
  f.state.record = record.replace('CARRIED', 'TABLED');
  expect((await gate(target))?.conclusion).toBe('failure');
  await cycle(reconcile);
  expect(f.state.comments).toEqual([]);

  f.state.pin = 'e'.repeat(40);
  f.state.blob = 'f'.repeat(40);
  f.state.record = record;
  f.state.concurrentDescription = 'New description from the PR author';
  await cycle(reconcile);
  expect(f.state.body).toBe('New description from the PR author');
  expect(f.state.comments).toEqual([{ body: block, user: bot }]);
  expect(f.calls.filter(({ route }) => route === commentPost).map(({ data }) => data)).toEqual([
    { owner: 'thinmansoftware', repo: 'shopops', issue_number: 10, body: block },
  ]);
  expect(f.calls.filter(({ route }) => route.includes('/check-runs')).at(-1)?.data.conclusion).toBe(
    'success'
  );
  expect(f.calls.some(({ route }) => route.startsWith('PATCH') && route.includes('/pulls/'))).toBe(
    false
  );
  await cycle(reconcile);
  await cycle(makeReconciler());
  expect(f.calls.filter(({ route }) => route === commentPost)).toHaveLength(1);
});

test('posting with a lost response re-lists before publishing and does not post again', async () => {
  const f = github();
  f.state.loseCommentResponse = true;
  const gate = createPromotionGate(f.request, appId, { retryDelay: async () => {} });
  const reconcile = createPromotionCommentReconciler(f.request, gate);
  await reconcile();
  await reconcile();
  expect(f.state.comments).toEqual([{ body: block, user: bot }]);
  const post = f.calls.findIndex(({ route }) => route === commentPost);
  expect(f.calls[post + 1]?.route).toBe('GET /repos/{owner}/{repo}/issues/{issue_number}/comments');
  expect(f.calls.filter(({ route }) => route === commentPost)).toHaveLength(1);
  expect(f.calls.filter(({ route }) => route.includes('/check-runs')).at(-1)?.data.conclusion).toBe(
    'success'
  );
});

test('publication is retried next cycle without a second comment', async () => {
  const f = github();
  f.state.checksUnavailable = true;
  const gate = createPromotionGate(f.request, appId, { retryDelay: async () => {} });
  const reconcile = createPromotionCommentReconciler(f.request, gate);
  await reconcile();
  const afterFailure = f.calls.length;
  expect(f.state.comments).toHaveLength(1);
  f.state.checksUnavailable = false;
  await reconcile();
  await reconcile();
  expect(f.calls.filter(({ route }) => route === commentPost)).toHaveLength(1);
  expect(
    f.calls
      .slice(afterFailure)
      .filter(({ route }) => route.includes('/check-runs'))
      .at(-1)?.data.conclusion
  ).toBe('success');
});

test.each([
  ['missing motion', { paths: [] }],
  ['duplicate canonical record', { paths: [path, path.replace('promotion', 'copy')] }],
  ['draft motion', { record: record.replace('CARRIED', 'DRAFT') }],
  ['wrong governed policy', { record: record.replace('governs: M-09', 'governs: M-10') }],
  [
    'duplicate target field',
    {
      record: record.replace(
        'promotion_base: master',
        'promotion_base: master\npromotion_base: master'
      ),
    },
  ],
  [
    'wrong repository',
    {
      record: record.replace(
        'repository: ' + repository,
        'repository: thinmansoftware/lspro-react'
      ),
    },
  ],
  ['wrong base', { base: 'staging' }],
  ['wrong head', { head: movedHead }],
  ['closed PR', { prState: 'closed' }],
  ['unreadable comments', { commentsUnavailable: true }],
  ['conflicting existing body', { body: block.replace(motionId, 'M-20261129b') }],
])('does not post when the target is %s', async (_reason, override) => {
  const f = github();
  Object.assign(f.state, override);
  const gate = createPromotionGate(f.request, appId, { retryDelay: async () => {} });
  await createPromotionCommentReconciler(f.request, gate)();
  expect(f.calls.some(({ route }) => route === commentPost)).toBe(false);
  expect(f.calls.some(({ route }) => route.includes('/check-runs'))).toBe(false);
});

test.each([
  ['unreadable motion', { unreadable: true }],
  ['truncated motion inventory', { truncated: true }],
])('fails closed on %s', async (_reason, override) => {
  const f = github();
  Object.assign(f.state, override);
  const gate = createPromotionGate(f.request, appId, { retryDelay: async () => {} });
  await expect(createPromotionCommentReconciler(f.request, gate)()).rejects.toThrow();
  expect(f.calls.some(({ route }) => route === commentPost)).toBe(false);
});

test('a trusted comment cannot authorize a different PR number or covered base', async () => {
  const f = github();
  f.state.comments = [{ body: block, user: bot }];
  const gate = createPromotionGate(f.request, appId, { retryDelay: async () => {} });
  expect((await gate({ ...target, number: 11 }))?.conclusion).toBe('failure');
  f.state.record = record.replace('promotion_base: master', 'promotion_base: staging');
  expect((await gate(target))?.conclusion).toBe('failure');
});

test('the valid hand-authored body still works with a comments API outage', async () => {
  const f = github();
  f.state.body = block;
  f.state.commentsUnavailable = true;
  f.state.record = record.replace(/promotion_(pr|base): .*\n/g, '');
  const gate = createPromotionGate(f.request, appId, { retryDelay: async () => {} });
  expect((await gate(target))?.conclusion).toBe('success');
  expect(f.calls.some(({ route }) => route.includes('/comments'))).toBe(false);
});
