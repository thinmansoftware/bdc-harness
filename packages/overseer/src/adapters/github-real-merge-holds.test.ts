/**
 * WO-HARNESS-MERGE-GATES-01, Test 3: merge_choke_point_refuses_fresh_hold_draft_and_fallback.
 * createRealMergePullRequest is the one function every merge path calls; it re-checks the FRESH
 * pulls.get response, so a label added after the evidence was assembled still stops the merge and a
 * response lacking labels or the draft field is refused, never assumed clean.
 */
import { describe, expect, mock, test } from 'bun:test';
import { createRealMergePullRequest, type RealGitHubOctokitLike } from './github-real-deps.ts';
import { onProtectedBase } from '../__tests__/protected-base.ts';

const HEAD = 'a'.repeat(40);
const INPUT = {
  owner: 'thinmansoftware',
  repo: 'bdc-harness',
  number: 42,
  mergeMethod: 'squash' as const,
  expectedHeadSha: HEAD,
};

test('operator merge reads the true base ref and the pinned Bot user without an App field', async () => {
  const base = 'd7c95ace3e12d67cd14ebd91c5861324f24d6914';
  let liveBase = base;
  const { octokit, merge } = octokitReturning({
    labels: [],
    draft: false,
    mergeable_state: 'clean',
    auto_merge: null,
    // GitHub returns an older PR base SHA; only the actual ref decides.
    base: {
      sha: '9299759d' + '0'.repeat(32),
      ref: 'dev',
      repo: { full_name: 'thinmansoftware/bdc-harness' },
    },
  });
  let liveProtected: unknown = true;
  octokit.request = async (_route, parameters) => ({
    data: {
      name: parameters.branch,
      protected: liveProtected,
      commit: { sha: parameters.repo === 'bdc-xo' ? base : liveBase },
    },
  });
  octokit.pulls.listReviews = async () => ({
    data: [
      {
        id: 6269784897,
        commit_id: HEAD,
        state: 'APPROVED',
        submitted_at: '2026-12-16T00:00:00Z',
        user: { id: 316351793, type: 'Bot', login: 'thinman-overseer[bot]' },
      },
    ],
  });
  const guarded = {
    ...INPUT,
    expectedBase: { ref: 'dev', sha: base },
    operatorStillAuthorized: async () => true,
    operatorVerifyFinalGate: async () => ({ ok: true as const }),
    operatorAuthorizationExpiresAt: Date.now() + 60_000,
    operatorGovernanceRevision: base,
    operatorReviewGate: { id: 6269784897, userId: 316351793, login: 'thinman-overseer[bot]' },
  };
  const write = createRealMergePullRequest(octokit);
  expect((await write(guarded)).merged).toBe(true);
  liveBase = 'f'.repeat(40);
  expect(await write(guarded)).toEqual({ merged: false, message: 'operator_target_drift' });
  liveBase = base;
  liveProtected = false;
  expect(await write(guarded)).toEqual({ merged: false, message: 'base_protection_off' });
  liveProtected = undefined;
  expect(await write(guarded)).toEqual({ merged: false, message: 'base_protection_unknown' });
  liveProtected = true;
  expect(
    (
      await write({
        ...guarded,
        operatorReviewGate: { ...guarded.operatorReviewGate, userId: 15368 },
      })
    ).merged
  ).toBe(false);
  expect(merge).toHaveBeenCalledTimes(1);
});

function octokitReturning(data: Record<string, unknown>) {
  const merge = mock(async () => ({ data: { merged: true, sha: 'f'.repeat(40) } }));
  const octokit = {
    pulls: {
      get: async () => ({
        data: {
          number: 42,
          title: 'Ordinary change',
          state: 'open',
          html_url: 'https://github.test/pull/42',
          head: { sha: HEAD },
          ...data,
        },
      }),
      merge,
      listReviews: async () => ({ data: [] }),
    },
    issues: { listEventsForTimeline: async () => ({ data: [] }) },
  } as unknown as RealGitHubOctokitLike;
  return { octokit, merge };
}

describe('Test 3: merge_choke_point_refuses_fresh_hold_draft_and_fallback', () => {
  const refused: { name: string; data: Record<string, unknown>; message: string }[] = [
    {
      name: 'merge-hold label',
      data: { labels: [{ name: 'merge-hold' }], draft: false },
      message: 'merge_hold_label',
    },
    {
      name: 'differently spelled hold label',
      data: { labels: [{ name: 'Merge-Hold' }], draft: false },
      message: 'merge_hold_label',
    },
    { name: 'draft', data: { labels: [], draft: true }, message: 'pr_is_draft' },
    {
      name: 'FALLBACK title',
      data: {
        labels: [],
        draft: false,
        title: 'FALLBACK: opus-repaired build needs human review',
      },
      message: 'fallback_pr_title',
    },
    { name: 'no labels property', data: { draft: false }, message: 'pr_labels_unknown' },
    { name: 'no draft property', data: { labels: [] }, message: 'pr_draft_unknown' },
  ];

  for (const item of refused) {
    test(`refuses: ${item.name}`, async () => {
      const { octokit, merge } = octokitReturning(item.data);
      const result = await createRealMergePullRequest(octokit)(INPUT);
      expect(result).toEqual({ merged: false, message: item.message });
      expect(merge).not.toHaveBeenCalled();
    });
  }

  test('a clean PR merges exactly once (squash, expected head sha)', async () => {
    const { octokit, merge } = octokitReturning({ labels: [], draft: false });
    const result = await createRealMergePullRequest(onProtectedBase(octokit))(INPUT);
    expect(result.merged).toBe(true);
    expect(merge).toHaveBeenCalledTimes(1);
    expect(merge.mock.calls[0]?.[0]).toMatchObject({
      sha: HEAD,
      merge_method: 'squash',
      pull_number: 42,
    });
  });

  test('a PR that was clean when the evidence was assembled but carries merge-hold NOW is refused', async () => {
    // The caller's evidence (older) said no labels; the fresh response says merge-hold.
    const { octokit, merge } = octokitReturning({ labels: [{ name: 'merge-hold' }], draft: false });
    const result = await createRealMergePullRequest(octokit)(INPUT);
    expect(result.merged).toBe(false);
    expect(merge).not.toHaveBeenCalled();
  });

  test('a moved head is still reported as head_moved, before any hold check', async () => {
    const { octokit, merge } = octokitReturning({
      labels: [{ name: 'merge-hold' }],
      draft: false,
      head: { sha: 'b'.repeat(40) },
    });
    const result = await createRealMergePullRequest(octokit)(INPUT);
    expect(result.message).toBe(`head_moved:${'b'.repeat(40)}`);
    expect(merge).not.toHaveBeenCalled();
  });
});

// bdc-xo#7725: a billing lapse on 2026-12-22 switched protection off while pull requests could still merge.
describe('the merge function refuses a base whose protection is off or unreadable', () => {
  const PR = { labels: [], draft: false, base: { ref: 'dev' } };
  const answers: { name: string; data: unknown; message: string | null }[] = [
    { name: 'protected', data: { name: 'dev', protected: true }, message: null },
    {
      name: 'the real answer for an unprotected branch',
      data: {
        name: 'dev',
        protected: false,
        protection: { enabled: false, required_status_checks: { enforcement_level: 'off' } },
      },
      message: 'base_protection_off',
    },
    {
      name: 'protected by rulesets only, where classic protection reads not enabled',
      data: { name: 'dev', protected: true, protection: { enabled: false } },
      message: null,
    },
    { name: 'no protected field', data: { name: 'dev' }, message: 'base_protection_unknown' },
    {
      name: 'a protected field that is not true or false',
      data: { name: 'dev', protected: 'true' },
      message: 'base_protection_unknown',
    },
    {
      name: 'an answer for another branch',
      data: { name: 'main', protected: true },
      message: 'base_protection_unknown',
    },
    { name: 'an empty answer', data: null, message: 'base_protection_unknown' },
  ];
  for (const item of answers) {
    test(`${item.message ? 'refuses' : 'merges'}: ${item.name}`, async () => {
      const { octokit, merge } = octokitReturning(PR);
      const request = mock(async () => ({ data: item.data }));
      octokit.request = request;
      const result = await createRealMergePullRequest(octokit)(INPUT);
      expect(result.merged).toBe(item.message === null);
      if (item.message) expect(result.message).toBe(item.message);
      expect(merge).toHaveBeenCalledTimes(item.message ? 0 : 1);
      expect(request.mock.calls).toEqual([
        [
          'GET /repos/{owner}/{repo}/branches/{branch}',
          { owner: 'thinmansoftware', repo: 'bdc-harness', branch: 'dev' },
        ],
      ] as never);
    });
  }

  test('reads the protection last, right before the merge', async () => {
    const calls: string[] = [];
    const { octokit } = octokitReturning(PR);
    octokit.pulls.listReviews = async () => {
      calls.push('reviews');
      return { data: [] };
    };
    octokit.issues.listEventsForTimeline = async () => {
      calls.push('timeline');
      return { data: [] };
    };
    octokit.request = async () => {
      calls.push('protection');
      return { data: { name: 'dev', protected: true } };
    };
    octokit.pulls.merge = async () => {
      calls.push('merge');
      return { data: { merged: true, sha: 'f'.repeat(40) } };
    };
    expect((await createRealMergePullRequest(octokit)(INPUT)).merged).toBe(true);
    expect(calls).toContain('reviews');
    expect(calls).toContain('timeline');
    expect(calls.slice(-2)).toEqual(['protection', 'merge']);
  });

  test('refuses when the read fails, the client cannot read, or the base is not known', async () => {
    const failing = octokitReturning(PR);
    failing.octokit.request = async () => {
      throw Object.assign(new Error('Upgrade to GitHub Pro'), { status: 403 });
    };
    const noRequest = octokitReturning(PR);
    const noBase = octokitReturning({ labels: [], draft: false });
    noBase.octokit.request = async () => ({ data: { name: 'dev', protected: true } });
    for (const { octokit, merge } of [failing, noRequest, noBase]) {
      expect(await createRealMergePullRequest(octokit)(INPUT)).toEqual({
        merged: false,
        message: 'base_protection_unknown',
      });
      expect(merge).not.toHaveBeenCalled();
    }
  });
});
