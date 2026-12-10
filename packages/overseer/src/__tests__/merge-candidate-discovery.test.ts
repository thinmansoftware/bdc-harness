/**
 * PR-first merge candidate discovery tests (bdc-harness#758).
 *
 * The regression these lock down is precise: before this module the candidate
 * set was built ONLY from workflow runs, so an APPROVED + CLEAN pull request
 * whose originating run had already been closed could never enter the set. The
 * heartbeat reported "total":2,"eligible":0 across 19 consecutive ticks while
 * 32 PRs sat open and #730/#731 sat green and mergeable.
 *
 * Every test below constructs a small set of fake PRs and asserts both halves
 * of the fix: WHICH enter the candidate set, and WHAT SPECIFIC REASON is
 * recorded for each one that does not. Silence for an excluded PR is the defect.
 */
import { beforeEach, describe, expect, test } from 'bun:test';
import {
  classifyDiscoveredPullRequest,
  classifyPullRequestEvidence,
  describeDiscoveryConfiguration,
  discoverMergeCandidates,
  logDiscoveryConfigurationAtStartup,
  pullRequestKey,
  resetDiscoveryCursorForTests,
  resolveDiscoveryRepos,
  resolveWatchedBaseBranches,
  summarizeExclusions,
  DEFAULT_WATCHED_BASE_BRANCHES,
} from '../merge-candidate-discovery.ts';
import type { DiscoveryCursor } from '../merge-candidate-discovery.ts';
import {
  resetRequiredContextsAttemptCounters,
  resetRequiredContextsCache,
} from '../adapters/required-contexts';
import type { RecheckCheckRun } from '../pr-review-check-ingest';
import { watchLoop, watchOnce } from '../watch.ts';
import { handleRecord } from '../service.ts';
import type {
  DiscoveredPullRequest,
  GitHubClientDeps,
  MergeCandidateDiscoveryDeps,
  OverseerActionsDeps,
  OverseerRunStoreDeps,
  PullRequestEvidence,
  WatchedRunRecord,
} from '../types.ts';

const OWNER = 'thinmansoftware';
const REPO = 'bdc-harness';
const WATCHED_BASES = ['dev', 'staging'] as const;
const REPOS = [{ owner: OWNER, repo: REPO }];

function pr(
  overrides: Partial<DiscoveredPullRequest> & { prNumber: number }
): DiscoveredPullRequest {
  return {
    owner: OWNER,
    repo: REPO,
    title: `pull request ${overrides.prNumber}`,
    state: 'open',
    draft: false,
    baseRef: 'dev',
    headRef: `feat/pr-${overrides.prNumber}`,
    headSha: `sha-${overrides.prNumber}`,
    reviewDecision: 'APPROVED',
    ...overrides,
  };
}

function greenEvidence(prNumber: number): PullRequestEvidence {
  return {
    exists: true,
    state: 'open',
    checks: { total: 4, passed: 4, failed: 0, pending: 0 },
    mergeable: true,
    pr: { owner: OWNER, repo: REPO, number: prNumber },
    prTitle: `pull request ${prNumber}`,
    headSha: `sha-${prNumber}`,
    lookupFailed: false,
  };
}

function failingChecksEvidence(prNumber: number): PullRequestEvidence {
  return {
    ...greenEvidence(prNumber),
    checks: { total: 4, passed: 3, failed: 1, pending: 0 },
  };
}

function pendingChecksEvidence(prNumber: number): PullRequestEvidence {
  return {
    ...greenEvidence(prNumber),
    checks: { total: 4, passed: 2, failed: 0, pending: 2 },
  };
}

function conflictingEvidence(prNumber: number): PullRequestEvidence {
  return { ...greenEvidence(prNumber), mergeable: false };
}

function mergeableUnknownEvidence(prNumber: number): PullRequestEvidence {
  return { ...greenEvidence(prNumber), mergeable: null };
}

function lookupFailedEvidence(): PullRequestEvidence {
  return {
    exists: false,
    state: 'lookup_failed',
    checks: { total: 0, passed: 0, failed: 0, pending: 0 },
    mergeable: null,
    lookupFailed: true,
  };
}

/** Build discovery deps over a fixed PR set and a per-PR evidence map. */
function discoveryDeps(
  pullRequests: readonly DiscoveredPullRequest[],
  evidenceByNumber: Record<number, PullRequestEvidence>
): MergeCandidateDiscoveryDeps {
  return {
    listOpenPullRequests: async () => pullRequests,
    hasQualifiedReview: async () => true,
    findPullRequest: async input => {
      const match = pullRequests.find(candidate => candidate.headRef === input.headBranch);
      const evidence = match ? evidenceByNumber[match.prNumber] : undefined;
      if (!evidence) throw new Error(`no fixture evidence for ${String(input.headBranch)}`);
      return evidence;
    },
  };
}

describe('merge candidate discovery -- the #758 candidate set', () => {
  test('fails closed when exact-head review qualification is not wired', async () => {
    const candidate = pr({ prNumber: 729 });
    const deps = discoveryDeps([candidate], { 729: greenEvidence(729) });
    delete deps.hasQualifiedReview;
    const result = await discoverMergeCandidates(deps, {
      repos: REPOS,
      watchedBaseBranches: WATCHED_BASES,
    });
    expect(result.candidates).toHaveLength(0);
    expect(result.exclusions[0]?.reason).toBe('review_execution_unqualified');
  });

  // THE HEADLINE CASE. A mixed set of five PRs, exactly one of which is the
  // shape #730/#731 had: open, non-draft, APPROVED, checks green, CLEAN. Before
  // the fix none of these could enter the set at all, because the set came from
  // runs. After it, exactly one enters and the other four say why they did not.
  test('approved and clean enters the set; every other PR is excluded with a named reason', async () => {
    const pullRequests = [
      pr({ prNumber: 730 }), // approved + clean -- the only candidate
      pr({ prNumber: 731 }), // approved + conflicting
      pr({ prNumber: 732, reviewDecision: 'CHANGES_REQUESTED' }),
      pr({ prNumber: 733, draft: true }),
      pr({ prNumber: 734 }), // approved but checks failing
    ];
    const evidence: Record<number, PullRequestEvidence> = {
      730: greenEvidence(730),
      731: conflictingEvidence(731),
      732: greenEvidence(732),
      733: greenEvidence(733),
      734: failingChecksEvidence(734),
    };

    const result = await discoverMergeCandidates(discoveryDeps(pullRequests, evidence), {
      watchedBases: WATCHED_BASES,
      repos: REPOS,
    });

    // Approved-first budgeting (WO-HARNESS-MERGE-SWEEP-LIVENESS-AND-PAGING-01): the draft (733)
    // and CHANGES_REQUESTED (732) PRs are classified structurally at zero cost and no longer
    // consume evidence budget, so `evaluated` counts the three approved PRs only. Population
    // coverage is `structurallyClassified`.
    expect(result.evaluated).toBe(3);
    expect(result.structurallyClassified).toBe(5);
    expect(result.exclusions).toHaveLength(4);
    expect(result.unavailable).toBe(false);
    expect(result.candidates).toHaveLength(1);
    expect(result.candidates[0]?.prEvidence.pr?.number).toBe(730);
    expect(result.candidates[0]?.action).toBe('merge_ready');

    // Every excluded PR is named, with its own reason -- not a silent drop.
    const byNumber = new Map(result.exclusions.map(item => [item.prNumber, item.reason]));
    expect(byNumber.get(731)).toBe('not_mergeable');
    expect(byNumber.get(732)).toBe('review_not_approved');
    expect(byNumber.get(733)).toBe('draft');
    expect(byNumber.get(734)).toBe('checks_failing');
    expect(result.exclusions).toHaveLength(4);
    // Every exclusion carries amplifying detail alongside the reason token.
    for (const exclusion of result.exclusions) expect(exclusion.detail.length).toBeGreaterThan(0);
  });

  test('pending checks are reported distinctly from failing checks', async () => {
    const pullRequests = [pr({ prNumber: 800 })];
    const result = await discoverMergeCandidates(
      discoveryDeps(pullRequests, { 800: pendingChecksEvidence(800) }),
      { watchedBases: WATCHED_BASES, repos: REPOS }
    );

    expect(result.candidates).toHaveLength(0);
    expect(result.exclusions[0]?.reason).toBe('checks_pending');
    expect(result.exclusions[0]?.detail).toContain('pending');
  });

  // mergeable=null is GitHub still computing, not a refusal. Reporting it as
  // not_mergeable is how a transient state got read as a permanent verdict.
  test('mergeable=null reports mergeable_unknown, never not_mergeable', async () => {
    const result = await discoverMergeCandidates(
      discoveryDeps([pr({ prNumber: 801 })], { 801: mergeableUnknownEvidence(801) }),
      { watchedBases: WATCHED_BASES, repos: REPOS }
    );

    expect(result.candidates).toHaveLength(0);
    expect(result.exclusions[0]?.reason).toBe('mergeable_unknown');
  });

  test('a PR with no checks at all is excluded as checks_absent, not admitted', async () => {
    const noChecks: PullRequestEvidence = {
      ...greenEvidence(802),
      checks: { total: 0, passed: 0, failed: 0, pending: 0 },
    };
    const result = await discoverMergeCandidates(
      discoveryDeps([pr({ prNumber: 802 })], { 802: noChecks }),
      { watchedBases: WATCHED_BASES, repos: REPOS }
    );

    expect(result.candidates).toHaveLength(0);
    expect(result.exclusions[0]?.reason).toBe('checks_absent');
  });

  test('a PR targeting an unwatched base is excluded by name, not silently skipped', async () => {
    const result = await discoverMergeCandidates(
      discoveryDeps([pr({ prNumber: 803, baseRef: 'main' })], { 803: greenEvidence(803) }),
      { watchedBases: WATCHED_BASES, repos: REPOS }
    );

    // Structurally excluded PRs cost no evidence budget (same WO); still classified and named.
    expect(result.evaluated).toBe(0);
    expect(result.structurallyClassified).toBe(1);
    expect(result.candidates).toHaveLength(0);
    expect(result.exclusions[0]?.reason).toBe('base_branch_not_watched');
    expect(result.exclusions[0]?.detail).toContain('main');
  });

  test('a failed evidence lookup is reported as unknown, never as unmergeable', async () => {
    const result = await discoverMergeCandidates(
      discoveryDeps([pr({ prNumber: 804 })], { 804: lookupFailedEvidence() }),
      { watchedBases: WATCHED_BASES, repos: REPOS }
    );

    expect(result.candidates).toHaveLength(0);
    expect(result.exclusions[0]?.reason).toBe('evidence_lookup_failed');
    expect(result.exclusions[0]?.detail).toContain('unknown');
  });

  test('a PR already covered by the run-derived pass is not evaluated twice', async () => {
    const result = await discoverMergeCandidates(
      discoveryDeps([pr({ prNumber: 805 })], { 805: greenEvidence(805) }),
      {
        watchedBases: WATCHED_BASES,
        repos: REPOS,
        alreadyCoveredPullRequests: new Set([pullRequestKey(OWNER, REPO, 805)]),
      }
    );

    expect(result.candidates).toHaveLength(0);
    expect(result.exclusions[0]?.reason).toBe('already_a_run_candidate');
  });

  // "We did not look" and "there is nothing to merge" must never look alike --
  // conflating them is what let the coordinator report eligible:0 for days.
  test('a missing listOpenPullRequests dep reports unavailable, not an empty sweep', async () => {
    const result = await discoverMergeCandidates(
      { findPullRequest: async () => greenEvidence(1) },
      { watchedBases: WATCHED_BASES, repos: REPOS }
    );

    expect(result.unavailable).toBe(true);
    expect(result.evaluated).toBe(0);
    expect(result.candidates).toHaveLength(0);
  });

  test('a repo whose listing throws does not blind the sweep to other repos', async () => {
    const deps: MergeCandidateDiscoveryDeps = {
      listOpenPullRequests: async input => {
        if (input.repo === 'broken') throw new Error('repo unreachable');
        return [pr({ prNumber: 806 })];
      },
      findPullRequest: async () => greenEvidence(806),
      hasQualifiedReview: async () => true,
    };

    const result = await discoverMergeCandidates(deps, {
      watchedBases: WATCHED_BASES,
      repos: [
        { owner: OWNER, repo: 'broken' },
        { owner: OWNER, repo: REPO },
      ],
    });

    expect(result.unavailable).toBe(false);
    expect(result.candidates).toHaveLength(1);
  });

  test('maxPullRequestsPerTick bounds the sweep without dropping the reason log', async () => {
    const pullRequests = [pr({ prNumber: 810 }), pr({ prNumber: 811 }), pr({ prNumber: 812 })];
    const result = await discoverMergeCandidates(
      discoveryDeps(pullRequests, {
        810: conflictingEvidence(810),
        811: conflictingEvidence(811),
        812: conflictingEvidence(812),
      }),
      { watchedBases: WATCHED_BASES, repos: REPOS, maxPullRequestsPerTick: 2 }
    );

    expect(result.evaluated).toBe(2);
    expect(result.exclusions).toHaveLength(2);
  });
});

describe('merge candidate discovery -- classification units', () => {
  test('draft is reported ahead of every other structural fault', () => {
    const draftAndUnapproved = pr({
      prNumber: 1,
      draft: true,
      reviewDecision: 'CHANGES_REQUESTED',
    });
    expect(classifyDiscoveredPullRequest(draftAndUnapproved, WATCHED_BASES)).toBe('draft');
  });

  test('a closed PR reports not_open', () => {
    expect(classifyDiscoveredPullRequest(pr({ prNumber: 2, state: 'closed' }), WATCHED_BASES)).toBe(
      'not_open'
    );
  });

  test('a null review decision is not approval', () => {
    expect(
      classifyDiscoveredPullRequest(pr({ prNumber: 3, reviewDecision: null }), WATCHED_BASES)
    ).toBe('review_not_approved');
  });

  test('an approved, open, watched-base PR passes the structural predicates', () => {
    expect(classifyDiscoveredPullRequest(pr({ prNumber: 4 }), WATCHED_BASES)).toBeNull();
  });

  test('green evidence passes the evidence predicates', () => {
    expect(classifyPullRequestEvidence(greenEvidence(5))).toBeNull();
  });

  test('summarizeExclusions counts by reason', () => {
    const summary = summarizeExclusions([
      { owner: OWNER, repo: REPO, prNumber: 1, reason: 'draft', detail: 'd' },
      { owner: OWNER, repo: REPO, prNumber: 2, reason: 'draft', detail: 'd' },
      { owner: OWNER, repo: REPO, prNumber: 3, reason: 'checks_failing', detail: 'd' },
    ]);
    expect(summary).toEqual({ draft: 2, checks_failing: 1 });
  });
});

describe('merge candidate discovery -- configuration resolution', () => {
  test('docs-only bdc-xo main is a candidate under the shipped per-repo policy', async () => {
    const xoPr = pr({ prNumber: 2175, repo: 'bdc-xo', baseRef: 'main' });
    const result = await discoverMergeCandidates(
      discoveryDeps([xoPr], {
        2175: { ...greenEvidence(2175), pr: { owner: OWNER, repo: 'bdc-xo', number: 2175 } },
      }),
      { repos: [{ owner: OWNER, repo: 'bdc-xo' }] }
    );

    expect(result.candidates).toHaveLength(1);
    expect(result.exclusions).toHaveLength(0);
  });

  test('repo_policy_missing is loud while legacy env preserves watched-base reasons', async () => {
    process.env.MERGE_MANAGER_REPO_POLICY = JSON.stringify({
      'thinmansoftware/bdc-harness': { dev: { unattended: true, docs_only: 'skip' } },
    });
    const warnings: { obj: Record<string, unknown>; msg: string }[] = [];
    try {
      const missing = await discoverMergeCandidates(
        discoveryDeps([pr({ prNumber: 2012, repo: 'fuelglass', baseRef: 'main' })], {
          2012: { ...greenEvidence(2012), pr: { owner: OWNER, repo: 'fuelglass', number: 2012 } },
        }),
        {
          repos: [{ owner: OWNER, repo: 'fuelglass' }],
          logger: {
            info: () => undefined,
            warn: (obj, msg) => warnings.push({ obj, msg }),
          },
        }
      );
      expect(missing.exclusions[0]?.reason).toBe('repo_policy_missing');
      expect(missing.exclusions[0]?.detail).toContain('thinmansoftware/fuelglass');
      expect(warnings).toHaveLength(1);
      expect(warnings[0]?.obj.env).toBe('MERGE_MANAGER_REPO_POLICY');
    } finally {
      delete process.env.MERGE_MANAGER_REPO_POLICY;
    }

    process.env.MERGE_MANAGER_ALLOWED_BASES = 'dev,staging';
    try {
      const legacy = await discoverMergeCandidates(
        discoveryDeps([pr({ prNumber: 2013 }), pr({ prNumber: 2014, baseRef: 'main' })], {
          2013: greenEvidence(2013),
          2014: greenEvidence(2014),
        }),
        { repos: REPOS }
      );
      expect(legacy.candidates.map(candidate => candidate.prEvidence.pr?.number)).toEqual([2013]);
      expect(legacy.exclusions[0]?.reason).toBe('base_branch_not_watched');
    } finally {
      delete process.env.MERGE_MANAGER_ALLOWED_BASES;
    }
  });

  test('base branches default to the merge manager allowed bases', () => {
    expect(resolveWatchedBaseBranches(undefined)).toEqual([...DEFAULT_WATCHED_BASE_BRANCHES]);
    expect(resolveWatchedBaseBranches('')).toEqual([...DEFAULT_WATCHED_BASE_BRANCHES]);
    expect(resolveWatchedBaseBranches('dev, Staging ,release/ce')).toEqual([
      'dev',
      'staging',
      'release/ce',
    ]);
  });

  test('repo targets are parsed strictly and never guessed at', () => {
    expect(resolveDiscoveryRepos('thinmansoftware/bdc-harness, thinmansoftware/shopops')).toEqual([
      { owner: 'thinmansoftware', repo: 'bdc-harness' },
      { owner: 'thinmansoftware', repo: 'shopops' },
    ]);
    // A bare name has no owner, so there is nothing to look up -- dropped, not
    // completed from a default. An inferred repo is how a merge once acted on
    // the wrong repository.
    expect(resolveDiscoveryRepos('bdc-harness')).toEqual([]);
    expect(resolveDiscoveryRepos('owner/')).toEqual([]);
    expect(resolveDiscoveryRepos('/repo')).toEqual([]);
    expect(resolveDiscoveryRepos('a/b/c')).toEqual([]);
    expect(resolveDiscoveryRepos(undefined)).toEqual([]);
  });

  test('duplicate repo entries are swept once', () => {
    expect(
      resolveDiscoveryRepos('Thinmansoftware/BDC-Harness,thinmansoftware/bdc-harness')
    ).toEqual([{ owner: 'Thinmansoftware', repo: 'BDC-Harness' }]);
  });
});

describe('watchOnce integration -- discovered PRs reach the outcome set', () => {
  const emptyRunStore: OverseerRunStoreDeps = {
    listRunsForWatch: async () => [],
    listRunEvents: async () => [],
  };

  function watchDeps(
    pullRequests: readonly DiscoveredPullRequest[],
    evidenceByNumber: Record<number, PullRequestEvidence>
  ): OverseerRunStoreDeps & GitHubClientDeps {
    const discovery = discoveryDeps(pullRequests, evidenceByNumber);
    return {
      ...emptyRunStore,
      findPullRequest: discovery.findPullRequest,
      listOpenPullRequests: discovery.listOpenPullRequests,
      hasQualifiedReview: discovery.hasQualifiedReview,
      mergePullRequest: async () => ({ merged: true }),
    };
  }

  // The live symptom: zero runs in the watch window, so the run-derived pass
  // yields nothing at all -- and yet an approved, clean PR must still surface.
  test('an approved clean PR becomes a merge_ready outcome with no runs in the window', async () => {
    const logged: { obj: Record<string, unknown>; msg: string }[] = [];
    const outcomes = await watchOnce(
      watchDeps([pr({ prNumber: 730 })], { 730: greenEvidence(730) }),
      {
        logger: { info: (obj, msg) => logged.push({ obj, msg }) },
        discovery: { watchedBases: WATCHED_BASES, repos: REPOS },
      }
    );

    expect(outcomes).toHaveLength(1);
    expect(outcomes[0]?.action).toBe('merge_ready');
    expect(outcomes[0]?.prEvidence.pr?.number).toBe(730);
    // Synthetic candidates are namespaced so no reader mistakes one for a run id.
    expect(outcomes[0]?.runId).toBe('pr-discovery:thinmansoftware/bdc-harness#730');

    const heartbeat = logged.find(entry => entry.msg === 'merge-coordinator.heartbeat_evaluated');
    expect(heartbeat?.obj.eligible).toBe(1);
    expect(heartbeat?.obj.prsEvaluated).toBe(1);
    expect(heartbeat?.obj.prDiscoveryUnavailable).toBe(false);
  });

  test('each excluded PR logs its own candidate_excluded line with a reason', async () => {
    const logged: { obj: Record<string, unknown>; msg: string }[] = [];
    await watchOnce(
      watchDeps(
        [
          pr({ prNumber: 731 }),
          pr({ prNumber: 732, reviewDecision: 'CHANGES_REQUESTED' }),
          pr({ prNumber: 733, draft: true }),
        ],
        {
          731: conflictingEvidence(731),
          732: greenEvidence(732),
          733: greenEvidence(733),
        }
      ),
      {
        logger: { info: (obj, msg) => logged.push({ obj, msg }) },
        discovery: { watchedBases: WATCHED_BASES, repos: REPOS },
      }
    );

    const excluded = logged.filter(entry => entry.msg === 'merge-coordinator.candidate_excluded');
    expect(excluded).toHaveLength(3);
    const reasons = excluded.map(entry => entry.obj.reason).sort();
    expect(reasons).toEqual(['draft', 'not_mergeable', 'review_not_approved']);
    for (const entry of excluded) {
      expect(entry.obj.prNumber).toBeDefined();
      expect(entry.obj.detail).toBeDefined();
    }

    const heartbeat = logged.find(entry => entry.msg === 'merge-coordinator.heartbeat_evaluated');
    expect(heartbeat?.obj.exclusionsByReason).toEqual({
      not_mergeable: 1,
      review_not_approved: 1,
      draft: 1,
    });
    expect(heartbeat?.obj.eligible).toBe(0);
  });

  // With no discovery dep wired, behaviour must be exactly what it was before
  // this change: the run-derived set, and a heartbeat that SAYS discovery did
  // not run rather than implying a clean sweep found nothing.
  test('without a discovery dep the watcher keeps its run-derived behaviour and says so', async () => {
    const logged: { obj: Record<string, unknown>; msg: string }[] = [];
    const outcomes = await watchOnce(
      {
        listRunsForWatch: async () => [],
        listRunEvents: async () => [],
        findPullRequest: async () => greenEvidence(1),
        mergePullRequest: async () => ({ merged: true }),
      },
      { logger: { info: (obj, msg) => logged.push({ obj, msg }) } }
    );

    expect(outcomes).toHaveLength(0);
    const heartbeat = logged.find(entry => entry.msg === 'merge-coordinator.heartbeat_evaluated');
    expect(heartbeat?.obj.prDiscoveryUnavailable).toBe(true);
    expect(heartbeat?.obj.prsEvaluated).toBe(0);
  });

  test('a throwing discovery sweep does not take down the watch tick', async () => {
    const logged: { obj: Record<string, unknown>; msg: string }[] = [];
    const outcomes = await watchOnce(
      {
        listRunsForWatch: async () => [],
        listRunEvents: async () => [],
        findPullRequest: async () => greenEvidence(1),
        mergePullRequest: async () => ({ merged: true }),
        listOpenPullRequests: async () => {
          throw new Error('sweep exploded');
        },
      },
      {
        logger: { info: (obj, msg) => logged.push({ obj, msg }) },
        discovery: { watchedBases: WATCHED_BASES, repos: REPOS },
      }
    );

    expect(outcomes).toHaveLength(0);
    expect(logged.some(entry => entry.msg === 'merge-coordinator.heartbeat_evaluated')).toBe(true);
  });
});

/**
 * EVIDENCE BINDING (Overseer [major] on d62d6dd5).
 *
 * `findPullRequest` is addressed by head BRANCH and WO id. Neither is unique:
 * two forks can push the same branch name, and one WO id routinely spans
 * several PRs. Discovery was accepting whatever came back without checking it
 * described the PR it had listed -- so PR A's APPROVED listing could be fused
 * to PR B's green checks and clean mergeable state and emitted as one
 * merge_ready record. These tests pin that a mis-bound or stale-head evidence
 * response excludes with a NAMED reason instead of becoming a candidate.
 */
describe('merge candidate discovery -- evidence binding', () => {
  test('two PRs sharing a head branch do not borrow each other evidence', async () => {
    // Both PRs push `fix/shared` (upstream and a fork). The lookup resolves by
    // branch and always answers with #800's evidence -- green and clean.
    const upstream = pr({ prNumber: 800, headRef: 'fix/shared', headSha: 'sha-800' });
    const fork = pr({ prNumber: 801, headRef: 'fix/shared', headSha: 'sha-801' });

    const result = await discoverMergeCandidates(
      {
        listOpenPullRequests: async () => [upstream, fork],
        // Branch-keyed lookup: the exact ambiguity the finding describes.
        findPullRequest: async () => greenEvidence(800),
        hasQualifiedReview: async () => true,
      },
      { watchedBases: WATCHED_BASES, repos: REPOS }
    );

    // #800 binds and is a candidate. #801 must NOT inherit #800's greenness.
    expect(result.candidates.map(candidate => candidate.metadata?.pr_number)).toEqual(['800']);

    const mismatch = result.exclusions.find(exclusion => exclusion.prNumber === 801);
    expect(mismatch?.reason).toBe('evidence_mismatch');
    expect(mismatch?.detail).toContain('#800');
    expect(mismatch?.detail).toContain('#801');
  });

  test('an ambiguous WO match resolving to another PR excludes rather than merges it', async () => {
    // One WO id spanning two PRs; the search returns the WRONG one.
    const listed = pr({ prNumber: 810, woId: 'WO-HARNESS-THING-01', headSha: 'sha-810' });

    const result = await discoverMergeCandidates(
      {
        listOpenPullRequests: async () => [listed],
        findPullRequest: async () => ({ ...greenEvidence(999), headSha: 'sha-810' }),
      },
      { watchedBases: WATCHED_BASES, repos: REPOS }
    );

    expect(result.candidates).toHaveLength(0);
    expect(result.exclusions[0]?.reason).toBe('evidence_mismatch');
    expect(result.exclusions[0]?.prNumber).toBe(810);
  });

  // Right PR, WRONG COMMIT. Evidence read after a push describes a different
  // commit than the one whose review decision was classified; admitting it
  // would build a candidate on unreviewed code.
  test('evidence for a stale head excludes rather than becoming a candidate', async () => {
    const listed = pr({ prNumber: 820, headSha: 'sha-new' });

    const result = await discoverMergeCandidates(
      {
        listOpenPullRequests: async () => [listed],
        findPullRequest: async () => ({ ...greenEvidence(820), headSha: 'sha-old' }),
      },
      { watchedBases: WATCHED_BASES, repos: REPOS }
    );

    expect(result.candidates).toHaveLength(0);
    expect(result.exclusions[0]?.reason).toBe('evidence_mismatch');
    expect(result.exclusions[0]?.detail).toContain('sha-old');
    expect(result.exclusions[0]?.detail).toContain('sha-new');
  });

  // Absent identity is UNVERIFIED identity. Waving it through is exactly the
  // acceptance-without-checking the finding is about.
  test('evidence with no pr ref and no head sha is excluded, not trusted', async () => {
    const listed = pr({ prNumber: 830, headSha: 'sha-830' });

    const noRef = await discoverMergeCandidates(
      {
        listOpenPullRequests: async () => [listed],
        findPullRequest: async () => {
          const evidence = { ...greenEvidence(830) };
          delete (evidence as { pr?: unknown }).pr;
          return evidence;
        },
      },
      { watchedBases: WATCHED_BASES, repos: REPOS }
    );
    expect(noRef.candidates).toHaveLength(0);
    expect(noRef.exclusions[0]?.reason).toBe('evidence_mismatch');

    const noSha = await discoverMergeCandidates(
      {
        listOpenPullRequests: async () => [listed],
        findPullRequest: async () => {
          const evidence = { ...greenEvidence(830) };
          delete (evidence as { headSha?: unknown }).headSha;
          return evidence;
        },
      },
      { watchedBases: WATCHED_BASES, repos: REPOS }
    );
    expect(noSha.candidates).toHaveLength(0);
    expect(noSha.exclusions[0]?.reason).toBe('evidence_mismatch');
  });

  // A transient outage is a DIFFERENT operator fact from an ambiguity in the
  // repo, and must keep its own name.
  test('a failed lookup still reports evidence_lookup_failed, not a mismatch', async () => {
    const result = await discoverMergeCandidates(
      {
        listOpenPullRequests: async () => [pr({ prNumber: 840 })],
        findPullRequest: async () => lookupFailedEvidence(),
      },
      { watchedBases: WATCHED_BASES, repos: REPOS }
    );

    expect(result.exclusions[0]?.reason).toBe('evidence_lookup_failed');
  });

  test('the exact PR number is passed to the lookup so an adapter can disambiguate', async () => {
    const seen: (number | undefined)[] = [];
    await discoverMergeCandidates(
      {
        listOpenPullRequests: async () => [pr({ prNumber: 850, headSha: 'sha-850' })],
        findPullRequest: async input => {
          seen.push(input.prNumber);
          return { ...greenEvidence(850), headSha: 'sha-850' };
        },
      },
      { watchedBases: WATCHED_BASES, repos: REPOS }
    );

    expect(seen).toEqual([850]);
  });
});

/**
 * FALLBACK COUNTER ON THE HEARTBEAT.
 *
 * When GitHub's aggregate review decision is unavailable, the conservative REST
 * derivation runs instead. It is STRICTER than GitHub's answer, so the merge
 * gate quietly tightens and approved PRs stop merging -- indistinguishable, on
 * the heartbeat, from having nothing to merge. `prsFallbackDecision` is what
 * separates "the gate is degraded" from "the queue is empty".
 */
describe('merge candidate discovery -- fallback review decision counter', () => {
  test('counts every evaluated PR whose decision came from the fallback', async () => {
    const result = await discoverMergeCandidates(
      {
        listOpenPullRequests: async () => [
          pr({ prNumber: 940, headSha: 'sha-940', reviewDecisionFromFallback: true }),
          pr({ prNumber: 941, headSha: 'sha-941', reviewDecisionFromFallback: true }),
          pr({ prNumber: 942, headSha: 'sha-942', reviewDecisionFromFallback: false }),
        ],
        findPullRequest: async input => {
          const number = input.prNumber ?? 0;
          return { ...greenEvidence(number), headSha: `sha-${number}` };
        },
      },
      { watchedBases: WATCHED_BASES, repos: REPOS }
    );

    expect(result.evaluated).toBe(3);
    expect(result.fallbackReviewDecisions).toBe(2);
  });

  // The PRs this matters MOST for are the ones the stricter fallback pushed
  // into review_not_approved. Counting only survivors would hide exactly them.
  test('counts PRs the stricter fallback EXCLUDED, not just candidates', async () => {
    const result = await discoverMergeCandidates(
      {
        listOpenPullRequests: async () => [
          // The fallback could not establish approval, so it is excluded --
          // and it is precisely what the operator needs to know about.
          pr({ prNumber: 950, reviewDecision: null, reviewDecisionFromFallback: true }),
        ],
        findPullRequest: async () => greenEvidence(950),
      },
      { watchedBases: WATCHED_BASES, repos: REPOS }
    );

    expect(result.candidates).toHaveLength(0);
    expect(result.exclusions[0]?.reason).toBe('review_not_approved');
    expect(result.fallbackReviewDecisions).toBe(1);
  });

  test('a healthy sweep reports a zero counter', async () => {
    const result = await discoverMergeCandidates(
      {
        listOpenPullRequests: async () => [pr({ prNumber: 960, headSha: 'sha-960' })],
        findPullRequest: async () => ({ ...greenEvidence(960), headSha: 'sha-960' }),
      },
      { watchedBases: WATCHED_BASES, repos: REPOS }
    );

    expect(result.fallbackReviewDecisions).toBe(0);
  });

  test('the heartbeat carries prsFallbackDecision', async () => {
    const logged: { obj: Record<string, unknown>; msg: string }[] = [];
    await watchOnce(
      {
        listRunsForWatch: async () => [],
        listRunEvents: async () => [],
        findPullRequest: async input => {
          const number = input.prNumber ?? 0;
          return { ...greenEvidence(number), headSha: `sha-${number}` };
        },
        mergePullRequest: async () => ({ merged: true }),
        listOpenPullRequests: async () => [
          pr({ prNumber: 970, headSha: 'sha-970', reviewDecisionFromFallback: true }),
          pr({ prNumber: 971, headSha: 'sha-971' }),
        ],
      },
      {
        logger: { info: (obj, msg) => logged.push({ obj, msg }) },
        discovery: { watchedBases: WATCHED_BASES, repos: REPOS },
      }
    );

    const heartbeat = logged.find(entry => entry.msg === 'merge-coordinator.heartbeat_evaluated');
    expect(heartbeat?.obj.prsFallbackDecision).toBe(1);
    expect(heartbeat?.obj.prsEvaluated).toBe(2);
  });
});

/**
 * DISCOVERED CANDIDATES REACH THE MERGE MANAGER IN THE SAME TICK.
 *
 * The Overseer review of 8ada980c raised this as a [major]: that discovered
 * candidates are "appended only AFTER the run-processing/merge-manager loop has
 * completed ... never passed to the merge manager in that tick", giving a
 * perpetual rediscovery loop.
 *
 * That is not how the code is wired, and these tests are the proof. `watchOnce`
 * does not invoke the merge manager for ANY candidate -- run-derived or
 * discovered. It is a pure producer: it returns records. `watchLoop` then hands
 * every returned record to the caller's `onRecord`, and in production that
 * callback is `handleRecord` (service.ts), which dispatches
 * `action === 'merge_ready'` to `mergeCoordinator`. There is no separate
 * "merge-manager loop" inside the tick for discovered candidates to miss, and
 * no branch anywhere on discovery: a discovered record takes the identical path
 * a run-derived one takes.
 *
 * The reviewer's underlying ASK was still right, and is what these tests add:
 * the prior integration test stopped at the returned outcome and never asserted
 * the merge manager actually ran. So it is asserted here, through the real
 * watchLoop -> handleRecord -> mergeCoordinator path rather than a stub of it.
 */
describe('watchOnce -> handleRecord -- discovered PRs reach the merge manager', () => {
  const emptyRunStore: OverseerRunStoreDeps = {
    listRunsForWatch: async () => [],
    listRunEvents: async () => [],
  };

  function mergePathDeps(
    pullRequests: readonly DiscoveredPullRequest[],
    evidenceByNumber: Record<number, PullRequestEvidence>
  ): OverseerRunStoreDeps & GitHubClientDeps & OverseerActionsDeps {
    const discovery = discoveryDeps(pullRequests, evidenceByNumber);
    return {
      ...emptyRunStore,
      findPullRequest: discovery.findPullRequest,
      listOpenPullRequests: discovery.listOpenPullRequests,
      hasQualifiedReview: discovery.hasQualifiedReview,
      mergePullRequest: async () => ({ merged: true }),
      insertOverseerAction: async () => undefined,
    };
  }

  // THE ASSERTION THE REVIEWER ASKED FOR: not merely that a merge_ready outcome
  // is returned, but that the merge manager was INVOKED for it, in this tick.
  test('the merge manager is invoked for a discovered candidate in the same tick', async () => {
    const deps = mergePathDeps([pr({ prNumber: 730 })], { 730: greenEvidence(730) });
    const mergeCalls: WatchedRunRecord[] = [];

    // The real production wiring: watchLoop feeds every record to handleRecord,
    // which is what dispatches to the merge coordinator.
    await watchLoop(
      deps,
      record =>
        handleRecord(record, deps, false, 'test-actor', async candidate => {
          mergeCalls.push(candidate);
        }),
      { once: true, discovery: { watchedBases: WATCHED_BASES, repos: REPOS } }
    );

    expect(mergeCalls).toHaveLength(1);
    expect(mergeCalls[0]?.prEvidence.pr?.number).toBe(730);
    expect(mergeCalls[0]?.action).toBe('merge_ready');
    // It arrived as the discovered candidate, not some run-derived substitute.
    expect(mergeCalls[0]?.runId).toBe('pr-discovery:thinmansoftware/bdc-harness#730');
  });

  // A merged PR stops being open, so the next sweep does not see it at all --
  // which is what "does not rediscover" means for a PR-first sweep. This pins
  // that the second tick produces no merge call rather than looping forever.
  test('a merged PR is not rediscovered on the next tick', async () => {
    const open: DiscoveredPullRequest[] = [pr({ prNumber: 730 })];
    const evidence: Record<number, PullRequestEvidence> = { 730: greenEvidence(730) };
    const discovery = discoveryDeps(open, evidence);
    const mergeCalls: WatchedRunRecord[] = [];

    const deps: OverseerRunStoreDeps & GitHubClientDeps & OverseerActionsDeps = {
      ...emptyRunStore,
      findPullRequest: discovery.findPullRequest,
      // Re-reads `open` each call, so removing the PR models GitHub no longer
      // listing it once merged.
      listOpenPullRequests: async input =>
        open.filter(candidate => candidate.owner === input.owner && candidate.repo === input.repo),
      hasQualifiedReview: async () => true,
      mergePullRequest: async () => ({ merged: true }),
      insertOverseerAction: async () => undefined,
    };

    const runTick = async (): Promise<void> => {
      await watchLoop(
        deps,
        record =>
          handleRecord(record, deps, false, 'test-actor', async candidate => {
            mergeCalls.push(candidate);
            // The merge landed: the PR is no longer open.
            const index = open.findIndex(o => o.prNumber === candidate.prEvidence.pr?.number);
            if (index >= 0) open.splice(index, 1);
          }),
        { once: true, discovery: { watchedBases: WATCHED_BASES, repos: REPOS } }
      );
    };

    await runTick();
    expect(mergeCalls).toHaveLength(1);

    // Second tick: the PR is merged and gone, so nothing is rediscovered and
    // the merge manager is not asked to merge it again.
    await runTick();
    expect(mergeCalls).toHaveLength(1);
  });

  // Run-derived and discovered candidates go through ONE dispatch, so a tick
  // carrying both hands both to the merge manager -- there is no second pass a
  // discovered candidate could be appended after.
  test('run-derived and discovered candidates share the same dispatch in one tick', async () => {
    const discovery = discoveryDeps([pr({ prNumber: 730 })], { 730: greenEvidence(730) });
    const runRecord = {
      id: 'run-real-1',
      woId: 'WO-REAL-01',
      owner: OWNER,
      repo: REPO,
      status: 'failed',
      headBranch: 'feat/real',
      workingPath: '/archon/worktrees/run-real-1',
      metadata: {},
    };
    const mergeCalls: WatchedRunRecord[] = [];

    const deps = {
      listRunsForWatch: async () => [runRecord],
      listRunEvents: async () => [],
      findPullRequest: discovery.findPullRequest,
      listOpenPullRequests: discovery.listOpenPullRequests,
      hasQualifiedReview: discovery.hasQualifiedReview,
      mergePullRequest: async () => ({ merged: true }),
      insertOverseerAction: async () => undefined,
    } as unknown as OverseerRunStoreDeps & GitHubClientDeps & OverseerActionsDeps;

    await watchLoop(
      deps,
      record =>
        handleRecord(record, deps, false, 'test-actor', async candidate => {
          mergeCalls.push(candidate);
        }),
      { once: true, discovery: { watchedBases: WATCHED_BASES, repos: REPOS } }
    );

    // The discovered PR reached the merge manager even though a run was also
    // processed in the same tick.
    expect(mergeCalls.some(call => call.runId.startsWith('pr-discovery:'))).toBe(true);
  });

  // The sweep already dedupes against PRs the run-derived pass covered, so a PR
  // reachable BOTH ways is handed to the merge manager once, not twice.
  test('a PR covered by a run is not also merged as a discovered candidate', async () => {
    const discovery = discoveryDeps([pr({ prNumber: 730 })], { 730: greenEvidence(730) });
    const mergeCalls: WatchedRunRecord[] = [];
    const deps = mergePathDeps([pr({ prNumber: 730 })], { 730: greenEvidence(730) });

    await watchLoop(
      deps,
      record =>
        handleRecord(record, deps, false, 'test-actor', async candidate => {
          mergeCalls.push(candidate);
        }),
      {
        once: true,
        discovery: {
          watchedBases: WATCHED_BASES,
          repos: REPOS,
          // The run-derived pass already covered this PR this tick.
          alreadyCoveredPullRequests: new Set([pullRequestKey(OWNER, REPO, 730)]),
        },
      }
    );

    expect(discovery).toBeDefined();
    expect(mergeCalls).toHaveLength(0);
  });
});

/**
 * ROTATING EVALUATION WINDOW (Overseer review of c32e87ed).
 *
 * The per-tick bound always evaluated the FIRST `cap` PRs in the same repo
 * order, restarting from the top every tick. With more open PRs than the cap,
 * PR cap+1 onward were never evaluated -- and because the outer repo loop broke
 * on the same counter, every repo after the first was never even LISTED. A
 * second busy repo could be starved permanently by the first.
 *
 * It was also silent: `listingTruncated` covers the separate 1000-PR API
 * listing ceiling, not this bound, so nothing said the window had been cut.
 *
 * The window now rotates over a keyset cursor and interleaves repos.
 */
describe('discovery evaluation window -- rotation and fairness', () => {
  /** `count` open PRs on `dev` for one repo, numbered from `first`. */
  function openPulls(repo: string, first: number, count: number): DiscoveredPullRequest[] {
    return Array.from({ length: count }, (_unused, index) => pr({ prNumber: first + index, repo }));
  }

  /** Evidence that always excludes, so every PR is EVALUATED but none merges. */
  function excludingEvidence(
    pulls: readonly DiscoveredPullRequest[]
  ): Record<number, PullRequestEvidence> {
    const evidence: Record<number, PullRequestEvidence> = {};
    for (const candidate of pulls)
      evidence[candidate.prNumber] = conflictingEvidence(candidate.prNumber);
    return evidence;
  }

  /**
   * Deps serving two repos from one PR pool, so a sweep sees both. The base
   * fixture helper is single-repo, so this builds the multi-repo listing.
   */
  function multiRepoDeps(
    pools: Record<string, readonly DiscoveredPullRequest[]>
  ): MergeCandidateDiscoveryDeps {
    const all = Object.values(pools).flat();
    const base = discoveryDeps(all, excludingEvidence(all));
    return {
      ...base,
      listOpenPullRequests: async input => pools[input.repo] ?? [],
    };
  }

  beforeEach(() => {
    // The rotation cursor is process-local, so one test's leftover position
    // would silently change the next test's window.
    resetDiscoveryCursorForTests();
  });

  // THE HEADLINE. 250 PRs across two repos, cap 100 -> everything evaluated
  // within 3 ticks, and nothing evaluated twice until everything has been
  // evaluated once.
  test('250 open PRs across two repos are all evaluated within 3 ticks, none twice', async () => {
    const big = openPulls('bdc-harness', 1000, 200);
    const small = openPulls('shopops', 2000, 50);
    const deps = multiRepoDeps({ 'bdc-harness': big, shopops: small });
    const repos = [
      { owner: OWNER, repo: 'bdc-harness' },
      { owner: OWNER, repo: 'shopops' },
    ];

    const seen: string[] = [];
    let cursor: DiscoveryCursor | null = null;
    for (let tick = 0; tick < 3; tick += 1) {
      const result = await discoverMergeCandidates(deps, {
        watchedBases: WATCHED_BASES,
        repos,
        maxPullRequestsPerTick: 100,
        cursor,
        logger: { info: () => undefined },
      });
      for (const exclusion of result.exclusions) {
        seen.push(pullRequestKey(exclusion.owner, exclusion.repo, exclusion.prNumber));
      }
      cursor = result.cursorAfter;
    }

    // Every one of the 250 was evaluated within 3 ticks.
    expect(new Set(seen).size).toBe(250);

    // NO PR IS EVALUATED TWICE BEFORE EVERY PR HAS BEEN EVALUATED ONCE. The
    // check is on the prefix up to the point the population is first covered:
    // 3 ticks x 100 slots is 300, more than the 250 PRs, so the tick that
    // completes the pass legitimately starts the NEXT pass with its spare
    // slots. Asserting `seen.length === 250` would forbid that useful work.
    const firstCoverage = new Set<string>();
    let coveredAt = -1;
    for (const [index, key] of seen.entries()) {
      firstCoverage.add(key);
      if (firstCoverage.size === 250) {
        coveredAt = index;
        break;
      }
    }
    expect(coveredAt).toBeGreaterThanOrEqual(0);
    // Every evaluation up to first full coverage was a distinct PR.
    expect(new Set(seen.slice(0, coveredAt + 1)).size).toBe(coveredAt + 1);
  });

  // FAIRNESS. The small repo must not wait behind the big one: a single tick
  // bounded at 100 has to spend some of its budget on each repo.
  test('a small repo is not starved by a large one in the first tick', async () => {
    const big = openPulls('bdc-harness', 1000, 200);
    const small = openPulls('shopops', 2000, 50);
    const deps = multiRepoDeps({ 'bdc-harness': big, shopops: small });

    const result = await discoverMergeCandidates(deps, {
      watchedBases: WATCHED_BASES,
      repos: [
        { owner: OWNER, repo: 'bdc-harness' },
        { owner: OWNER, repo: 'shopops' },
      ],
      maxPullRequestsPerTick: 100,
      logger: { info: () => undefined },
    });

    const perRepo = new Map<string, number>();
    for (const exclusion of result.exclusions) {
      perRepo.set(exclusion.repo, (perRepo.get(exclusion.repo) ?? 0) + 1);
    }

    expect(result.evaluated).toBe(100);
    // Round-robin gives the small repo half the budget until it runs out.
    expect(perRepo.get('shopops') ?? 0).toBe(50);
    expect(perRepo.get('bdc-harness') ?? 0).toBe(50);
  });

  // The old shape broke the REPO loop on the same counter, so repo 2 was never
  // listed at all once repo 1 filled the budget. This is that regression.
  test('every repo is listed even when the first repo alone exceeds the cap', async () => {
    const big = openPulls('bdc-harness', 1000, 200);
    const small = openPulls('shopops', 2000, 50);
    const listed: string[] = [];
    const all = [...big, ...small];
    const base = discoveryDeps(all, excludingEvidence(all));
    const deps: MergeCandidateDiscoveryDeps = {
      ...base,
      listOpenPullRequests: async input => {
        listed.push(input.repo);
        return input.repo === 'bdc-harness' ? big : small;
      },
    };

    const result = await discoverMergeCandidates(deps, {
      watchedBases: WATCHED_BASES,
      repos: [
        { owner: OWNER, repo: 'bdc-harness' },
        { owner: OWNER, repo: 'shopops' },
      ],
      maxPullRequestsPerTick: 100,
      logger: { info: () => undefined },
    });

    expect(listed).toEqual(['bdc-harness', 'shopops']);
    // ...and totalOpen reports the WHOLE population, not just the window.
    expect(result.totalOpen).toBe(250);
  });

  // THE FLAG AND THE LOG. A truncated window must say so, distinctly from the
  // listing ceiling.
  test('a truncated window sets its own flag and logs the window line', async () => {
    const pulls = openPulls('bdc-harness', 1000, 150);
    const deps = multiRepoDeps({ 'bdc-harness': pulls });
    const logged: { obj: Record<string, unknown>; msg: string }[] = [];

    const result = await discoverMergeCandidates(deps, {
      watchedBases: WATCHED_BASES,
      repos: [{ owner: OWNER, repo: 'bdc-harness' }],
      maxPullRequestsPerTick: 100,
      logger: { info: (obj, msg) => logged.push({ obj, msg }) },
    });

    expect(result.evaluationWindowTruncated).toBe(true);
    expect(result.evaluated).toBe(100);
    expect(result.totalOpen).toBe(150);
    expect(result.cursorAfter?.perRepo['thinmansoftware/bdc-harness']).toBe(1099);

    const window = logged.filter(entry => entry.msg === 'merge-coordinator.discovery_window');
    expect(window).toHaveLength(1);
    expect(window[0]?.obj).toMatchObject({
      evaluated: 100,
      totalOpen: 150,
      truncated: true,
    });
    expect(window[0]?.obj).toMatchObject({
      cursorAfter: { perRepo: { 'thinmansoftware/bdc-harness': 1099 } },
    });
  });

  // A complete pass is NOT truncated, and resets the cursor so the next tick
  // starts at the top rather than drifting forever.
  test('a complete pass reports untruncated and clears the cursor', async () => {
    const pulls = openPulls('bdc-harness', 1000, 40);
    const deps = multiRepoDeps({ 'bdc-harness': pulls });
    const logged: { obj: Record<string, unknown>; msg: string }[] = [];

    const result = await discoverMergeCandidates(deps, {
      watchedBases: WATCHED_BASES,
      repos: [{ owner: OWNER, repo: 'bdc-harness' }],
      maxPullRequestsPerTick: 100,
      logger: { info: (obj, msg) => logged.push({ obj, msg }) },
    });

    expect(result.evaluationWindowTruncated).toBe(false);
    expect(result.evaluated).toBe(40);
    expect(result.totalOpen).toBe(40);
    expect(result.cursorAfter).toBeNull();

    const window = logged.filter(entry => entry.msg === 'merge-coordinator.discovery_window');
    expect(window[0]?.obj).toMatchObject({ truncated: false, cursorAfter: null });
  });

  // The cursor is a KEYSET, not an offset: a PR merging below the cursor
  // between ticks must not cause the next tick to skip past unevaluated PRs.
  test('a PR disappearing below the cursor does not skip unevaluated PRs', async () => {
    const pulls = openPulls('bdc-harness', 1000, 10);
    const deps = multiRepoDeps({ 'bdc-harness': pulls });
    const repos = [{ owner: OWNER, repo: 'bdc-harness' }];

    const first = await discoverMergeCandidates(deps, {
      watchedBases: WATCHED_BASES,
      repos,
      maxPullRequestsPerTick: 4,
      logger: { info: () => undefined },
    });
    expect(first.evaluated).toBe(4);
    expect(first.cursorAfter?.perRepo['thinmansoftware/bdc-harness']).toBe(1003);

    // PRs 1000 and 1001 merge and leave the open listing.
    const remaining = pulls.filter(candidate => candidate.prNumber > 1001);
    const shrunk = multiRepoDeps({ 'bdc-harness': remaining });

    const second = await discoverMergeCandidates(shrunk, {
      watchedBases: WATCHED_BASES,
      repos,
      maxPullRequestsPerTick: 4,
      cursor: first.cursorAfter,
      logger: { info: () => undefined },
    });

    // Resumes at 1004 -- the first PR after the cursor -- not at the start, and
    // not skipping ahead because two rows vanished beneath it.
    const seen = second.exclusions.map(exclusion => exclusion.prNumber);
    expect(seen).toEqual([1004, 1005, 1006, 1007]);
  });

  // Wrap-around: once the end of the population is reached the window comes
  // back to the beginning rather than stalling at the tail.
  test('the window wraps back to the start of the population', async () => {
    const pulls = openPulls('bdc-harness', 1000, 6);
    const deps = multiRepoDeps({ 'bdc-harness': pulls });
    const repos = [{ owner: OWNER, repo: 'bdc-harness' }];

    const first = await discoverMergeCandidates(deps, {
      watchedBases: WATCHED_BASES,
      repos,
      maxPullRequestsPerTick: 4,
      logger: { info: () => undefined },
    });
    expect(first.exclusions.map(e => e.prNumber)).toEqual([1000, 1001, 1002, 1003]);

    const second = await discoverMergeCandidates(deps, {
      watchedBases: WATCHED_BASES,
      repos,
      maxPullRequestsPerTick: 4,
      cursor: first.cursorAfter,
      logger: { info: () => undefined },
    });

    // The two unevaluated PRs come first, then it wraps to the start.
    expect(second.exclusions.map(e => e.prNumber)).toEqual([1004, 1005, 1000, 1001]);
  });

  // Without an explicit cursor the sweep still rotates, using the process-local
  // position -- so the default production wiring is not stuck on tick one.
  test('consecutive sweeps rotate without the caller threading a cursor', async () => {
    const pulls = openPulls('bdc-harness', 1000, 6);
    const deps = multiRepoDeps({ 'bdc-harness': pulls });
    const repos = [{ owner: OWNER, repo: 'bdc-harness' }];
    const options = {
      watchedBases: WATCHED_BASES,
      repos,
      maxPullRequestsPerTick: 3,
      logger: { info: () => undefined },
    };

    const first = await discoverMergeCandidates(deps, options);
    const second = await discoverMergeCandidates(deps, options);

    expect(first.exclusions.map(e => e.prNumber)).toEqual([1000, 1001, 1002]);
    // Advanced on its own -- the defect was that this repeated 1000-1002 forever.
    expect(second.exclusions.map(e => e.prNumber)).toEqual([1003, 1004, 1005]);
  });
});

/**
 * SILENT UNAVAILABLE (2026-09-22, the two-week blind coordinator).
 *
 * From 2026-09-08 (bdc-harness#776 merged and deployed) to 2026-09-22 every
 * heartbeat on archon-app-1 read `prsTotalOpen:0 prDiscoveryUnavailable:true`
 * while `gh pr list` showed 30 open PRs, four of them APPROVED + CLEAN. The
 * sweep was enabled, wired, and never threw: OVERSEER_MERGE_DISCOVERY_REPOS
 * was simply never set, so `resolveDiscoveryRepos()` returned [] and the
 * sweep returned an anonymous EMPTY_RESULT with no log line at all. The
 * `discovery_failed_isolated` catch in watch.ts fired zero times because
 * nothing failed -- the code did exactly what it was told, over zero repos.
 *
 * These tests pin that every unavailable exit NAMES its reason, WARNS, and is
 * visibly distinct on the heartbeat from a healthy "no open PRs" tick.
 */
type LoggedLine = { level: 'info' | 'warn'; obj: Record<string, unknown>; msg: string };
function captureLogger(): {
  logged: LoggedLine[];
  logger: {
    info(obj: Record<string, unknown>, msg: string): void;
    warn(obj: Record<string, unknown>, msg: string): void;
  };
} {
  const logged: LoggedLine[] = [];
  return {
    logged,
    logger: {
      info: (obj, msg) => logged.push({ level: 'info', obj, msg }),
      warn: (obj, msg) => logged.push({ level: 'warn', obj, msg }),
    },
  };
}

describe('merge candidate discovery -- unavailable is never silent', () => {
  beforeEach(() => {
    resetDiscoveryCursorForTests();
  });

  // THE ROOT CAUSE. An empty repo list must never read as "0 open PRs".
  test('an empty repo list reports no_repos_configured at warn, not an empty healthy sweep', async () => {
    const { logged, logger } = captureLogger();
    let listed = 0;
    const result = await discoverMergeCandidates(
      {
        listOpenPullRequests: async () => {
          listed += 1;
          return [pr({ prNumber: 2172 })];
        },
        findPullRequest: async () => greenEvidence(2172),
      },
      { watchedBases: WATCHED_BASES, repos: [], logger }
    );

    expect(result.unavailable).toBe(true);
    expect(result.unavailableReason).toBe('no_repos_configured');
    expect(listed).toBe(0);
    const warn = logged.find(entry => entry.msg === 'merge-coordinator.discovery_unavailable');
    expect(warn?.level).toBe('warn');
    expect(warn?.obj.reason).toBe('no_repos_configured');
    expect(String(warn?.obj.remedy)).toContain('OVERSEER_MERGE_DISCOVERY_REPOS');
  });

  test('the env default with the repos var unset resolves to zero repos (the live 2026-09-22 state)', () => {
    expect(resolveDiscoveryRepos(undefined)).toEqual([]);
    expect(resolveDiscoveryRepos('')).toEqual([]);
    const report = describeDiscoveryConfiguration({} as NodeJS.ProcessEnv);
    expect(report.configured).toBe(false);
    expect(report.repos).toEqual([]);
  });

  test('startup announces an unconfigured repo list at warn and a configured one at info', () => {
    const unset = captureLogger();
    logDiscoveryConfigurationAtStartup(unset.logger, {} as NodeJS.ProcessEnv);
    const warn = unset.logged.find(
      entry => entry.msg === 'merge-coordinator.discovery_unconfigured_at_startup'
    );
    expect(warn?.level).toBe('warn');
    expect(warn?.obj.reason).toBe('no_repos_configured');

    const set = captureLogger();
    const report = logDiscoveryConfigurationAtStartup(set.logger, {
      OVERSEER_MERGE_DISCOVERY_REPOS: 'thinmansoftware/bdc-xo,thinmansoftware/bdc-harness',
      MERGE_MANAGER_ALLOWED_BASES: 'dev,staging',
    } as NodeJS.ProcessEnv);
    expect(report.configured).toBe(true);
    expect(report.repos).toHaveLength(2);
    const info = set.logged.find(entry => entry.msg === 'merge-coordinator.discovery_configured');
    expect(info?.level).toBe('info');
    expect(info?.obj.repos).toEqual(['thinmansoftware/bdc-xo', 'thinmansoftware/bdc-harness']);
    expect(set.logged.some(entry => entry.level === 'warn')).toBe(false);
  });

  test('startup logs the per-repo bases the sweep actually watches', () => {
    // WO-HARNESS-MERGE-MANAGER-POST-REBUILD-STALL-01: the legacy global
    // `watchedBases` ["dev","staging"] suggested bdc-xo `main` was unwatched.
    const set = captureLogger();
    const report = logDiscoveryConfigurationAtStartup(set.logger, {
      OVERSEER_MERGE_DISCOVERY_REPOS: 'thinmansoftware/bdc-xo,thinmansoftware/bdc-harness',
      MERGE_MANAGER_REPO_POLICY: JSON.stringify({
        'thinmansoftware/bdc-xo': { main: { unattended: true, docs_only: 'merge' } },
        'thinmansoftware/bdc-harness': { dev: { unattended: true, docs_only: 'skip' } },
      }),
    } as NodeJS.ProcessEnv);
    expect(report.perRepoBases['thinmansoftware/bdc-xo']).toEqual(['main']);
    expect(report.perRepoBases['thinmansoftware/bdc-harness']).toEqual(['dev']);
    const info = set.logged.find(entry => entry.msg === 'merge-coordinator.discovery_configured');
    expect(info?.obj.perRepoBases).toEqual({
      'thinmansoftware/bdc-xo': ['main'],
      'thinmansoftware/bdc-harness': ['dev'],
      'thinmansoftware/cgc-pool': ['main'],
    });
  });

  test('an enabled sweep adds CGC Pool main under the effective policy', async () => {
    const repo = 'thinmansoftware/cgc-pool';
    const savedRepos = process.env.OVERSEER_MERGE_DISCOVERY_REPOS;
    const savedPolicy = process.env.MERGE_MANAGER_REPO_POLICY;
    process.env.OVERSEER_MERGE_DISCOVERY_REPOS = 'thinmansoftware/bdc-xo';
    process.env.MERGE_MANAGER_REPO_POLICY = '{}';
    const listed: string[] = [];
    const { logger } = captureLogger();
    try {
      await discoverMergeCandidates(
        {
          listOpenPullRequests: async ({ owner, repo, baseBranches }) => {
            listed.push(`${owner}/${repo}:${baseBranches?.join(',')}`);
            return [];
          },
          findPullRequest: async () => greenEvidence(1),
        },
        { logger }
      );
      expect(listed).toEqual(['thinmansoftware/bdc-xo:main', `${repo}:main`]);
      expect(
        describeDiscoveryConfiguration({
          ...process.env,
          MERGE_MANAGER_REPO_POLICY: JSON.stringify({ [repo]: {} }),
        }).repos
      ).toEqual([{ owner: 'thinmansoftware', repo: 'bdc-xo' }]);
    } finally {
      if (savedRepos === undefined) delete process.env.OVERSEER_MERGE_DISCOVERY_REPOS;
      else process.env.OVERSEER_MERGE_DISCOVERY_REPOS = savedRepos;
      if (savedPolicy === undefined) delete process.env.MERGE_MANAGER_REPO_POLICY;
      else process.env.MERGE_MANAGER_REPO_POLICY = savedPolicy;
    }
  });

  test('a malformed repo policy reports no watched bases (fail closed), never throws', () => {
    const report = describeDiscoveryConfiguration({
      OVERSEER_MERGE_DISCOVERY_REPOS: 'thinmansoftware/bdc-xo',
      MERGE_MANAGER_REPO_POLICY: '{not json',
    } as NodeJS.ProcessEnv);
    expect(report.configured).toBe(true);
    expect(report.perRepoBases).toEqual({ 'thinmansoftware/bdc-xo': [] });
  });

  test('a missing list dep reports no_list_dep at warn', async () => {
    const { logged, logger } = captureLogger();
    const result = await discoverMergeCandidates(
      { findPullRequest: async () => greenEvidence(1) },
      { watchedBases: WATCHED_BASES, repos: REPOS, logger }
    );
    expect(result.unavailableReason).toBe('no_list_dep');
    expect(
      logged.find(entry => entry.msg === 'merge-coordinator.discovery_unavailable')?.obj.reason
    ).toBe('no_list_dep');
  });

  // A swallowed listing error is the other way discovery could go quiet.
  test('a repo listing that throws is logged with its cause, never swallowed', async () => {
    const { logged, logger } = captureLogger();
    const result = await discoverMergeCandidates(
      {
        listOpenPullRequests: async input => {
          if (input.repo === 'broken') throw new Error('Bad credentials (401)');
          return [pr({ prNumber: 2166 })];
        },
        findPullRequest: async () => greenEvidence(2166),
        hasQualifiedReview: async () => true,
      },
      {
        watchedBases: WATCHED_BASES,
        repos: [
          { owner: OWNER, repo: 'broken' },
          { owner: OWNER, repo: REPO },
        ],
        logger,
      }
    );

    expect(result.unavailable).toBe(false);
    expect(result.candidates).toHaveLength(1);
    const failed = logged.find(
      entry => entry.msg === 'merge-coordinator.discovery_repo_listing_failed'
    );
    expect(failed?.level).toBe('warn');
    expect(failed?.obj.repo).toBe('broken');
    expect(failed?.obj.err).toBe('Bad credentials (401)');
  });

  test('every repo listing failing reports all_repo_listings_failed with the repo names', async () => {
    const { logged, logger } = captureLogger();
    const result = await discoverMergeCandidates(
      {
        listOpenPullRequests: async () => {
          throw new Error('token revoked');
        },
        findPullRequest: async () => greenEvidence(1),
      },
      { watchedBases: WATCHED_BASES, repos: REPOS, logger }
    );
    expect(result.unavailable).toBe(true);
    expect(result.unavailableReason).toBe('all_repo_listings_failed');
    const warn = logged.find(entry => entry.msg === 'merge-coordinator.discovery_unavailable');
    expect(warn?.obj.failedRepos).toEqual([`${OWNER}/${REPO}`]);
  });

  test('a healthy sweep reports unavailableReason null and no unavailable warn', async () => {
    const { logged, logger } = captureLogger();
    const result = await discoverMergeCandidates(
      {
        listOpenPullRequests: async () => [],
        findPullRequest: async () => greenEvidence(1),
      },
      { watchedBases: WATCHED_BASES, repos: REPOS, logger }
    );
    expect(result.unavailable).toBe(false);
    expect(result.unavailableReason).toBeNull();
    expect(result.totalOpen).toBe(0);
    expect(logged.some(entry => entry.msg === 'merge-coordinator.discovery_unavailable')).toBe(
      false
    );
  });
});

describe('watchOnce -- an unavailable sweep is distinct from a healthy empty one', () => {
  const baseDeps = {
    listRunsForWatch: async () => [],
    listRunEvents: async () => [],
    findPullRequest: async () => greenEvidence(1),
    mergePullRequest: async () => ({ merged: true }),
  };

  beforeEach(() => {
    resetDiscoveryCursorForTests();
  });

  test('the live defect: zero configured repos warns every tick and names the reason on the heartbeat', async () => {
    const { logged, logger } = captureLogger();
    await watchOnce(
      { ...baseDeps, listOpenPullRequests: async () => [pr({ prNumber: 2148 })] },
      { logger, discovery: { watchedBases: WATCHED_BASES, repos: [] } }
    );

    const heartbeat = logged.find(entry => entry.msg === 'merge-coordinator.heartbeat_evaluated');
    expect(heartbeat?.obj.prDiscoveryUnavailable).toBe(true);
    expect(heartbeat?.obj.prDiscoveryUnavailableReason).toBe('no_repos_configured');
    expect(heartbeat?.obj.prsTotalOpen).toBe(0);

    const warn = logged.find(
      entry => entry.msg === 'merge-coordinator.discovery_unavailable_heartbeat'
    );
    expect(warn?.level).toBe('warn');
    expect(warn?.obj.reason).toBe('no_repos_configured');
    expect(String(warn?.obj.remedy)).toContain('OVERSEER_MERGE_DISCOVERY_REPOS');
  });

  test('a genuinely empty repo produces NO unavailable warn and a null reason', async () => {
    const { logged, logger } = captureLogger();
    await watchOnce(
      { ...baseDeps, listOpenPullRequests: async () => [] },
      { logger, discovery: { watchedBases: WATCHED_BASES, repos: REPOS } }
    );
    const heartbeat = logged.find(entry => entry.msg === 'merge-coordinator.heartbeat_evaluated');
    expect(heartbeat?.obj.prDiscoveryUnavailable).toBe(false);
    expect(heartbeat?.obj.prDiscoveryUnavailableReason).toBeNull();
    expect(heartbeat?.obj.prsTotalOpen).toBe(0);
    expect(logged.some(entry => entry.level === 'warn')).toBe(false);
  });

  test('a throwing listing is reported as all_repo_listings_failed on the heartbeat, not as healthy', async () => {
    const { logged, logger } = captureLogger();
    await watchOnce(
      {
        ...baseDeps,
        listOpenPullRequests: async () => {
          throw new Error('sweep exploded');
        },
      },
      { logger, discovery: { watchedBases: WATCHED_BASES, repos: REPOS } }
    );
    const heartbeat = logged.find(entry => entry.msg === 'merge-coordinator.heartbeat_evaluated');
    expect(heartbeat?.obj.prDiscoveryUnavailable).toBe(true);
    expect(heartbeat?.obj.prDiscoveryUnavailableReason).toBe('all_repo_listings_failed');
    expect(
      logged.some(entry => entry.msg === 'merge-coordinator.discovery_unavailable_heartbeat')
    ).toBe(true);
  });

  test('discoveryEnabled=false reports not_run, never a healthy zero', async () => {
    const { logged, logger } = captureLogger();
    await watchOnce(
      { ...baseDeps, listOpenPullRequests: async () => [pr({ prNumber: 2164 })] },
      { logger, discoveryEnabled: false, discovery: { watchedBases: WATCHED_BASES, repos: REPOS } }
    );
    const heartbeat = logged.find(entry => entry.msg === 'merge-coordinator.heartbeat_evaluated');
    expect(heartbeat?.obj.prDiscoveryUnavailableReason).toBe('not_run');
  });
});

describe('merge candidate discovery -- only required checks can exclude', () => {
  const required = ['docker-build', 'test (ubuntu-latest)'] as const;

  function checkRun(
    id: number,
    name: string,
    status: string,
    conclusion: string | null
  ): RecheckCheckRun {
    return { id, name, status, conclusion, completed_at: `2026-11-0${id}T00:00:00.000Z` };
  }

  function evidenceWithRuns(prNumber: number, runs: RecheckCheckRun[]): PullRequestEvidence {
    const failed = runs.filter(
      run => run.status === 'completed' && run.conclusion !== 'success'
    ).length;
    const pending = runs.filter(run => run.status !== 'completed').length;
    return {
      ...greenEvidence(prNumber),
      checks: { total: runs.length, passed: runs.length - failed - pending, failed, pending },
      checkRuns: runs,
      commitStatuses: [],
    };
  }

  function contextsLookup(
    contexts: readonly string[]
  ): NonNullable<MergeCandidateDiscoveryDeps['requiredContextsLookups']> {
    return { fetchWithAppClient: async () => ({ data: [...contexts] }) };
  }

  async function discoverOne(
    evidence: PullRequestEvidence,
    lookups: MergeCandidateDiscoveryDeps['requiredContextsLookups']
  ): Promise<{
    result: Awaited<ReturnType<typeof discoverMergeCandidates>>;
    logged: { obj: Record<string, unknown>; msg: string }[];
  }> {
    const candidate = pr({ prNumber: 4600 });
    const deps: MergeCandidateDiscoveryDeps = {
      ...discoveryDeps([candidate], { 4600: evidence }),
      requiredContextsLookups: lookups,
    };
    const logged: { obj: Record<string, unknown>; msg: string }[] = [];
    const result = await discoverMergeCandidates(deps, {
      repos: REPOS,
      watchedBaseBranches: WATCHED_BASES,
      logger: { info: (obj, msg) => logged.push({ obj, msg }) },
    });
    return { result, logged };
  }

  function fallbackLogged(logged: { msg: string }[]): boolean {
    return logged.some(line => line.msg === 'merge-coordinator.required_contexts_fallback');
  }

  beforeEach(() => {
    resetDiscoveryCursorForTests();
    resetRequiredContextsCache();
    resetRequiredContextsAttemptCounters();
  });

  test('non_required_failure_does_not_exclude', async () => {
    const evidence = evidenceWithRuns(4600, [
      checkRun(1, 'docker-build', 'completed', 'success'),
      checkRun(2, 'test (ubuntu-latest)', 'completed', 'success'),
      checkRun(3, 'test (windows-latest)', 'completed', 'failure'),
    ]);
    expect(evidence.checks.failed).toBe(1);
    const { result, logged } = await discoverOne(evidence, contextsLookup(required));
    expect(result.exclusions.map(exclusion => exclusion.reason)).toEqual([]);
    expect(result.candidates).toHaveLength(1);
    expect(fallbackLogged(logged)).toBe(false);
    // Today's all-checks rule is still what an unresolved call gets.
    expect(classifyPullRequestEvidence(evidence)).toBe('checks_failing');
  });

  test('required_failure_still_excludes', async () => {
    const evidence = evidenceWithRuns(4600, [
      checkRun(1, 'docker-build', 'completed', 'success'),
      checkRun(2, 'test (ubuntu-latest)', 'completed', 'failure'),
      checkRun(3, 'test (windows-latest)', 'completed', 'success'),
    ]);
    const { result } = await discoverOne(evidence, contextsLookup(required));
    expect(result.candidates).toHaveLength(0);
    expect(result.exclusions.map(exclusion => exclusion.reason)).toEqual(['checks_failing']);
  });

  test('non_required_pending_does_not_hold', async () => {
    const evidence = evidenceWithRuns(4600, [
      checkRun(1, 'docker-build', 'completed', 'success'),
      checkRun(2, 'test (ubuntu-latest)', 'completed', 'success'),
      checkRun(3, 'test (windows-latest)', 'in_progress', null),
    ]);
    expect(evidence.checks.pending).toBe(1);
    const { result } = await discoverOne(evidence, contextsLookup(required));
    expect(result.exclusions.map(exclusion => exclusion.reason)).toEqual([]);
    expect(result.candidates).toHaveLength(1);

    // A required context missing from the head counts as pending, as the bridge treats it.
    const missing = evidenceWithRuns(4600, [
      checkRun(1, 'docker-build', 'completed', 'success'),
      checkRun(3, 'test (windows-latest)', 'completed', 'success'),
    ]);
    expect(
      classifyPullRequestEvidence(missing, {
        state: 'known',
        contexts: [...required],
        source: 'env_override',
      })
    ).toBe('checks_pending');
  });

  test('unknown_required_set_falls_back_to_all_checks', async () => {
    const evidence = evidenceWithRuns(4600, [
      checkRun(1, 'docker-build', 'completed', 'success'),
      checkRun(2, 'test (ubuntu-latest)', 'completed', 'success'),
      checkRun(3, 'test (windows-latest)', 'completed', 'failure'),
    ]);
    const { result, logged } = await discoverOne(evidence, {
      fetchWithAppClient: async () => {
        throw new Error('lookup_down');
      },
    });
    expect(result.candidates).toHaveLength(0);
    expect(result.exclusions.map(exclusion => exclusion.reason)).toEqual(['checks_failing']);
    const fallback = logged.find(
      line => line.msg === 'merge-coordinator.required_contexts_fallback'
    );
    expect(fallback?.obj).toEqual(
      expect.objectContaining({ owner: OWNER, repo: REPO, prNumber: 4600 })
    );
    expect(['unknown', 'exhausted']).toContain(String(fallback?.obj.state));
  });

  test('empty_required_set_keeps_all_checks_rule', async () => {
    const evidence = evidenceWithRuns(4600, [
      checkRun(1, 'docker-build', 'completed', 'success'),
      checkRun(2, 'test (windows-latest)', 'completed', 'failure'),
    ]);
    const { result, logged } = await discoverOne(evidence, contextsLookup([]));
    expect(result.candidates).toHaveLength(0);
    expect(result.exclusions.map(exclusion => exclusion.reason)).toEqual(['checks_failing']);
    expect(fallbackLogged(logged)).toBe(false);
  });
});

// WO-HARNESS-EVIDENCE-GATE-NOT-GATED-AND-BASE-UNRUNNABLE-01 (bdc-xo #4751), Test 9.
describe('merge candidate discovery -- the run:blocked label refuses a PR', () => {
  test('merge_manager_refuses_run_blocked_pr: an approved PR labelled run:blocked is run_blocked', () => {
    const labelled = pr({ prNumber: 900, labels: ['run:blocked'] });
    expect(classifyDiscoveredPullRequest(labelled, WATCHED_BASES)).toBe('run_blocked');
    // the same PR without the label is a candidate
    expect(classifyDiscoveredPullRequest(pr({ prNumber: 901 }), WATCHED_BASES)).toBeNull();
    expect(
      classifyDiscoveredPullRequest(pr({ prNumber: 902, labels: ['other'] }), WATCHED_BASES)
    ).toBeNull();
  });

  test('run_blocked is the reported reason ahead of the review decision', () => {
    const labelled = pr({ prNumber: 903, labels: ['run:blocked'], reviewDecision: null });
    expect(classifyDiscoveredPullRequest(labelled, WATCHED_BASES)).toBe('run_blocked');
  });

  test('discovery excludes the labelled PR with a detail naming the label', async () => {
    const pullRequests = [pr({ prNumber: 910, labels: ['run:blocked'] }), pr({ prNumber: 911 })];
    const result = await discoverMergeCandidates(
      discoveryDeps(pullRequests, { 910: greenEvidence(910), 911: greenEvidence(911) }),
      { watchedBases: WATCHED_BASES, repos: REPOS }
    );
    expect(result.candidates.map(c => c.prEvidence.pr?.number)).toEqual([911]);
    const excluded = result.exclusions.find(e => e.prNumber === 910);
    expect(excluded?.reason).toBe('run_blocked');
    expect(excluded?.detail).toContain('run:blocked');
  });
});
