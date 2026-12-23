import { createHash } from 'node:crypto';
import { Octokit } from '@octokit/rest';
import { createAppAuth } from '@octokit/auth-app';
import { createLogger } from '@archon/paths';
import { createGitHubConditionalFetch } from '@archon/core/github/conditional-get';
import { resolveServiceGitHubAuth, type GitHubService } from '@archon/core/github/service-identity';
import {
  assertPersistedGitHubPoolAvailable,
  flushGitHubApiMeter,
  normalizeGitHubEndpoint,
  observationFromResponse,
  recordGitHubApiCall,
} from '@archon/core/github/metering';
import type {
  DiscoveredPullRequest,
  GitHubClientDeps,
  GitHubOpenPullRequestListInput,
  GitHubPullRequestMergeInput,
  GitHubPullRequestSearchInput,
  PullRequestCheckSummary,
  PullRequestCommitStatus,
  PullRequestEvidence,
  PullRequestRef,
  ReviewConflictAtHead,
  SiblingMergeContextData,
} from '../types.ts';
import {
  listMessages as listDispatchMessages,
  listMessagesByCorrelationPrefixWithoutSubjectKey,
  type DispatchMessage,
} from '@archon/core/db/dispatch';
import { PR_REVIEW_LOG_RECIPIENT } from '@archon/core/db/dispatch-routing';
import {
  REQUIRED_CONTEXTS_MAX_ATTEMPTS_ENV,
  UNPROTECTED_BASE_NO_CHECKS_REASON,
  resolveMaxAttempts,
  resolveRequiredContexts,
} from './required-contexts';
import type {
  AttemptCounterKey,
  AttemptCounterStore,
  REQUIRED_CONTEXTS_BLOCKED_REASON,
  RequiredContextsFailureKind,
} from './required-contexts.ts';
import { createDurableAttemptCounterStore } from './required-contexts-store';
import { classifyRateLimitError } from '../github-rate-limit';
import { MERGE_HOLD_LABEL, mergeHoldReason } from '../merge-holds';
import type { MergeHoldTimelineReader } from '../merge-candidate-discovery';
import {
  attachWorkflowAttempts,
  blockingFindingsAreCheckScoped,
  latestAttemptPerCheck,
  type WorkflowAttempt,
} from '../pr-review-check-ingest';
import type { SubmitOutcome } from '../pr-review-submit.ts';
import {
  BUNDLE_PATH,
  blob,
  bundleRecordDiffEnabled,
  collectBundleCoverage,
  configuredBundleProducer,
  reconcileDiff,
  tree,
  verifiedBlobBytes,
  type BundleCoverage,
  type ProofRead,
} from '../bundle-review-proof';
import {
  BundleRecordError,
  bundleSourceMismatches,
  decodeBundleRecordDiff,
} from '../bundle-record-diff';
import type { IndependentReviewFinding } from '../independent-review-evidence';
import {
  applyGeneratedFixtureDiff,
  GENERATED_FIXTURE_RECEIPT_PINS,
  type GeneratedFixtureReceiptPin,
  type GeneratedFixtureReview,
} from '../generated-fixture-diff';
import type { DiffFileMeta } from '../oversize-diff-omission';

const log = createLogger('overseer/github-real-deps');

const RATE_LIMIT_BACKOFF_MS = 60_000;
let rateLimitBackoffUntil = 0;
let rateLimitLastLoggedAt = 0;

interface FindPullRequestLogger {
  error(obj: Record<string, unknown>, msg: string): void;
  warn(obj: Record<string, unknown>, msg: string): void;
}

export interface FindPullRequestOptions {
  logger?: FindPullRequestLogger;
  now?: () => number;
}

interface PullRequestTimelineEvent {
  event?: string | null;
  created_at?: string | null;
  label?: { name?: string | null } | null;
}

function isGitHubRateLimitError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const candidate = error as {
    status?: unknown;
    message?: unknown;
    response?: { headers?: Record<string, unknown> };
  };
  if (candidate.status !== 403) return false;
  const remaining = candidate.response?.headers?.['x-ratelimit-remaining'];
  return (
    String(remaining) === '0' ||
    (typeof candidate.message === 'string' && /rate limit/i.test(candidate.message))
  );
}

function noteRateLimitBackoff(
  error: unknown,
  timestamp: number,
  logger: FindPullRequestLogger,
  input: GitHubPullRequestSearchInput
): void {
  rateLimitBackoffUntil = timestamp + RATE_LIMIT_BACKOFF_MS;
  if (timestamp - rateLimitLastLoggedAt >= RATE_LIMIT_BACKOFF_MS || rateLimitLastLoggedAt === 0) {
    rateLimitLastLoggedAt = timestamp;
    logger.warn(
      { err: error, input, backoffMs: RATE_LIMIT_BACKOFF_MS },
      'overseer.github_real_deps.rate_limit_backoff'
    );
  }
}

/** The lookup ran and found nothing. A genuine "this PR does not exist". */
const MISSING_EVIDENCE: PullRequestEvidence = {
  exists: false,
  state: 'missing',
  checks: { total: 0, passed: 0, failed: 0, pending: 0 },
  mergeable: null,
  lookupFailed: false,
};

/**
 * The lookup itself broke (API error, rate limit, bad credentials) so we learned
 * NOTHING about whether a PR exists. Distinct from MISSING_EVIDENCE: both keep the
 * merge door shut, but only this one means "ask again", and conflating them is what
 * let 493 unactioned runs report a confident "no PR" that was never established.
 */
const LOOKUP_FAILED_EVIDENCE: PullRequestEvidence = {
  exists: false,
  state: 'lookup_failed',
  checks: { total: 0, passed: 0, failed: 0, pending: 0 },
  mergeable: null,
  lookupFailed: true,
};

/** Builder pre-review PRs use this head prefix. Selected only when they are the sole match. */
const BUILDER_PR_HEAD_PREFIX = 'archon/task-';
const WO_SEARCH_CANDIDATE_LIMIT = 5;

interface WoSearchCandidate {
  number: number;
  headRef: string;
  author: string;
  createdAt: string;
}

function otherOpenPrsForWo(
  candidates: readonly WoSearchCandidate[],
  selectedNumber: number | null
): { number: number; headRef: string; createdAt: string }[] {
  return candidates
    .filter(candidate => candidate.number !== selectedNumber)
    .slice(0, WO_SEARCH_CANDIDATE_LIMIT)
    .map(candidate => ({
      number: candidate.number,
      headRef: candidate.headRef,
      createdAt: candidate.createdAt,
    }));
}

/**
 * One open match is the run's PR even when its head is archon/task-.
 * Several matches: the first non-archon/task- head in listing order.
 * Several matches that are all archon/task-: select none.
 */
function selectWoSearchCandidate(
  candidates: readonly WoSearchCandidate[]
): WoSearchCandidate | undefined {
  if (candidates.length === 1) return candidates[0];
  return candidates.find(candidate => !candidate.headRef.startsWith(BUILDER_PR_HEAD_PREFIX));
}

/**
 * Minimal Octokit surface this module depends on. Kept narrow and structurally
 * typed (not `import type { Octokit }` directly) so tests can pass a plain
 * mock object without constructing a real client.
 */
export interface RealGitHubOctokitLike {
  /** Existing authenticated Octokit request seam; never another credential. */
  request?(route: string, parameters: Record<string, unknown>): Promise<{ data: unknown }>;
  pulls: {
    list(input: Record<string, unknown>): Promise<{
      data: {
        number: number;
        title: string;
        state: string;
        merged_at?: string | null;
        updated_at?: string;
        html_url: string;
        head: {
          sha: string;
          ref?: string;
          repo?: { name?: string; owner?: { login?: string } | null } | null;
        };
        // Present on the real API; optional here so existing narrow mocks that
        // only exercise the head-branch fast path keep type-checking.
        draft?: boolean;
        base?: { ref?: string };
        body?: string | null;
        labels?: { name?: string | null }[];
      }[];
    }>;
    get(input: Record<string, unknown>): Promise<{
      data: {
        number: number;
        title: string;
        state: string;
        merged?: boolean;
        auto_merge?: unknown;
        mergeable?: boolean | null;
        additions?: number;
        deletions?: number;
        html_url: string;
        changed_files?: number;
        body?: string | null;
        head: { sha: string; ref?: string };
        user?: { login?: string | null } | null;
        created_at?: string;
        base?: { sha: string; ref?: string; repo?: { full_name?: string } };
        mergeable_state?: string;
        labels?: { name?: string | null }[];
        draft?: boolean;
      };
    }>;
    listFiles?(input: Record<string, unknown>): Promise<{
      data: { filename: string }[];
    }>;
    merge(input: {
      owner: string;
      repo: string;
      pull_number: number;
      sha: string;
      merge_method: 'squash';
    }): Promise<{ data: { merged: boolean; sha?: string | null } }>;
    /**
     * Optional so unrelated mocks (e.g. github-qualified-merge.test.ts's
     * createOctokitMock) that never approve keep type-checking. The real
     * approve path guards for its absence and throws loudly.
     */
    /**
     * WO-HARNESS-OVERSEER-REVIEW-ROUTE-01 widened `event` from the
     * APPROVE-only literal to the two events a real reviewer needs, and added
     * the optional `body` that REQUEST_CHANGES requires (GitHub rejects a
     * REQUEST_CHANGES review with no body). APPROVE-only callers are
     * unaffected: `body` is optional and 'APPROVE' remains assignable.
     *
     * `commit_id` REQUIRED (WO-HARNESS-OVERSEER-PR-REVIEW-ROUTE-01 stop
     * condition 4, review finding 2026-08-18): without it GitHub binds the
     * review to whatever the head is AT API-CALL TIME, not the exact commit
     * the reviewer evaluated. A push between review-start and submission
     * would silently land an approval on unreviewed code.
     */
    createReview?(input: {
      owner: string;
      repo: string;
      pull_number: number;
      // COMMENT added for #775: the non-approving, non-rejecting event used
      // when the reviewer cannot form a verdict at all.
      event: 'APPROVE' | 'REQUEST_CHANGES' | 'COMMENT';
      body?: string;
      commit_id: string;
    }): Promise<{ data: { id: number; state: string } }>;
    listReviews?(input: {
      owner: string;
      repo: string;
      pull_number: number;
      per_page: number;
      /**
       * 1-based page. REQUIRED to read past review 100: a busy PR's LATEST
       * review -- exactly where a late CHANGES_REQUESTED lands -- falls off the
       * first page, and an unpaginated read cannot see it.
       */
      page?: number;
    }): Promise<{
      data: {
        id?: number;
        body?: string | null;
        user: { login?: string | null; id?: number; type?: string } | null;
        state: string;
        commit_id: string;
        /** ISO time the review was submitted (WO-HARNESS-MERGE-GATES-01 Amendment 1). */
        submitted_at?: string | null;
        performed_via_github_app?: { id?: number | null } | null;
      }[];
    }>;
  };
  /**
   * GraphQL entry point. Optional so narrow test mocks and any REST-only client
   * keep type-checking. When present, PR-first discovery reads GitHub's OWN
   * aggregate `reviewDecision` -- which alone accounts for required approval
   * counts and CODEOWNERS rules that REST reviews cannot express -- instead of
   * deriving a substitute.
   */
  graphql?: (query: string, variables?: Record<string, unknown>) => Promise<unknown>;
  search: {
    issuesAndPullRequests(input: Record<string, unknown>): Promise<{
      data: { items: { number: number; pull_request?: unknown; repository_url?: string }[] };
    }>;
  };
  issues?: {
    /**
     * Optional: the issue timeline, paginated (WO-HARNESS-MERGE-GATES-01 Amendment 1). The merge
     * function reads convert_to_draft and ready_for_review from it; a client without it cannot prove an
     * approval was not given while the PR was a draft, so the merge is refused (fail closed).
     */
    listEventsForTimeline?(input: {
      owner: string;
      repo: string;
      issue_number: number;
      per_page: number;
      page: number;
    }): Promise<{ data: PullRequestTimelineEvent[] }>;
    createComment(input: {
      owner: string;
      repo: string;
      issue_number: number;
      body: string;
    }): Promise<{ data: { html_url?: string } }>;
    /**
     * Optional: existing issue/PR comments, newest page last. Present on the
     * real Octokit client; omitted by narrow test mocks. Used to make a posted
     * notice idempotent by searching for its marker (#797) -- a caller that
     * cannot read comments must NOT post blind, or a redelivery duplicates it.
     */
    addLabels?(input: {
      owner: string;
      repo: string;
      issue_number: number;
      labels: string[];
    }): Promise<unknown>;
    removeLabel?(input: {
      owner: string;
      repo: string;
      issue_number: number;
      name: string;
    }): Promise<unknown>;
    listComments?(input: {
      owner: string;
      repo: string;
      issue_number: number;
      per_page: number;
      page?: number;
    }): Promise<{
      data: { body?: string | null; user?: { login?: string | null } | null }[];
    }>;
  };
  checks: {
    listForRef(input: Record<string, unknown>): Promise<{
      data: {
        check_runs: {
          id?: number;
          name?: string;
          status: string;
          conclusion: string | null;
          started_at?: string | null;
          completed_at?: string | null;
          app?: { slug?: string; name?: string };
          check_suite?: { id?: number } | null;
        }[];
      };
    }>;
  };
  /** Actions job lookup (job id = check-run id); used only for twin candidates. */
  actions?: {
    getJobForWorkflowRun?(input: Record<string, unknown>): Promise<{
      data: { run_id?: number; run_attempt?: number };
    }>;
  };
  /** Optional: branch ref lookup (git.getRef) used by the post-merge stray-push sweep. */
  git?: {
    getRef(input: Record<string, unknown>): Promise<{ data: { object: { sha: string } } }>;
  };
  repos?: {
    compareCommits(input: {
      owner: string;
      repo: string;
      base: string;
      head: string;
      headers?: { accept: string };
    }): Promise<{
      data: {
        /** ahead, behind, diverged or identical: head relative to base. */
        status?: string;
        files?: {
          filename: string;
          patch?: string;
          status?: string;
          previous_filename?: string;
          changes?: number;
          /** Head blob sha (bdc-xo #6357 omission record). */
          sha?: string;
          additions?: number;
          deletions?: number;
        }[];
      };
    }>;
    /**
     * Optional: branch-protection required status-check contexts for a branch.
     * Present on the real Octokit client; omitted by narrow test mocks. Returns
     * the enforced context names. GitHub answers 404 BOTH when the branch is
     * unprotected AND when the token cannot see protection (it masks 403 as 404
     * on admin-scoped endpoints), so a failure is never authoritative evidence
     * that no required contexts exist -- callers must treat it as "unknown".
     */
    getAllStatusCheckContexts?(input: {
      owner: string;
      repo: string;
      branch: string;
    }): Promise<{ data: string[] }>;
    /**
     * Optional: repository ruleset rules that apply to a branch. Unlike the
     * admin-scoped protection endpoint, this is readable by the App
     * installation AND the PAT, which is what makes an empty array usable as
     * POSITIVE evidence that a branch enforces nothing.
     */
    getBranchRules?(input: {
      owner: string;
      repo: string;
      branch: string;
    }): Promise<{ data: unknown[] }>;
    /**
     * Optional: the branch itself. `protected: false` is the second half of the
     * positive-unprotected signature (paired with an empty rules array).
     */
    getBranch?(input: {
      owner: string;
      repo: string;
      branch: string;
    }): Promise<{ data: { protected?: boolean; protection?: { enabled?: boolean } } }>;
    /**
     * Optional: commit statuses for a ref (not check runs). Present on the real
     * Octokit client; omitted by narrow test mocks. The merge gate needs every
     * page, because a required context may exist only as a status.
     */
    listCommitStatusesForRef?(input: {
      owner: string;
      repo: string;
      ref: string;
      per_page: number;
      page?: number;
    }): Promise<{
      data: {
        id?: number;
        context?: string | null;
        state?: string | null;
        created_at?: string | null;
        updated_at?: string | null;
      }[];
    }>;
  };
}

/**
 * COMPILE-TIME GUARD on the method NAMES above (#777 review).
 *
 * `RealGitHubOctokitLike` is a hand-written structural stand-in, and the real
 * clients reach it through `as unknown as RealGitHubOctokitLike` -- a cast that
 * asserts the shape rather than checking it. Two things therefore used to be
 * invisible: a method we name that Octokit does not actually have, and a method
 * Octokit renames out from under us. Either one makes `bindRepoMethod` return
 * `undefined` at runtime, which silently disables positive unprotected-branch
 * detection: the probe never answers, the counter climbs, and a genuinely
 * unprotected base gets BLOCKED instead of resolving to an authoritative empty
 * set. The hand mocks in the tests cannot catch it either, because they
 * implement whatever name we invented.
 *
 * `RealOctokitReposMethodName` is every optional method name we declare, and it
 * is constrained to `keyof RealOctokitRepos`. If a name here does not exist on
 * the installed @octokit/rest, this file fails to compile with a clear error
 * instead of failing quietly in production. Verified 2026-09-08 against
 * @octokit/rest 22.0.1 / plugin-rest-endpoint-methods 17.0.0: `repos` exposes
 * `getBranchRules` (route `GET /repos/{owner}/{repo}/rules/branches/{branch}`).
 * There is no `getRulesForBranch` on this version.
 */
type RealOctokitRepos = InstanceType<typeof Octokit>['repos'];

/**
 * A name that exists on BOTH our stand-in and the real client.
 *
 * Constrained against `keyof RealOctokitRepos` DIRECTLY, not via `Extract`. An
 * earlier cut of this guard used `Extract<ours, theirs>`, which silently DROPS a
 * name the real client lacks instead of rejecting it -- so the bad name simply
 * vanished from the union and everything still compiled. Verified by
 * substituting `getRulesForBranch` and watching tsc exit 0. The constraint below
 * has nowhere to put an unknown name, so it errors instead.
 */
type RealOctokitReposMethodName = keyof RealOctokitRepos;

/**
 * Every name we bind, checked against the real client at COMPILE time.
 *
 * `satisfies` is what does the work: each literal must be assignable to
 * `RealOctokitReposMethodName`, so a method the installed @octokit/rest does not
 * expose -- a typo, an invention, or a name Octokit later renames -- fails the
 * build here rather than returning `undefined` in production.
 */
export const BOUND_REPOS_METHODS = [
  'getAllStatusCheckContexts',
  'getBranchRules',
  'getBranch',
] as const satisfies readonly RealOctokitReposMethodName[];

/**
 * Commit-status read used by findPullRequest. Kept off BOUND_REPOS_METHODS,
 * which is the branch-protection probe list, but still pinned to a real
 * Octokit method so a rename fails typecheck instead of dropping statuses.
 */
const LIST_COMMIT_STATUSES_METHOD =
  'listCommitStatusesForRef' as const satisfies RealOctokitReposMethodName;

/**
 * The bound names, additionally required to exist on our own stand-in so
 * `bindRepoMethod` can index it. Both halves are enforced: `satisfies` above
 * pins them to the real client, this pins them to the interface.
 */
export type BoundReposMethodName = (typeof BOUND_REPOS_METHODS)[number] &
  keyof NonNullable<RealGitHubOctokitLike['repos']>;

export interface ExactHeadPullRequestEvidence {
  bundleProofUnavailable?: boolean;
  /** The bundle changed and its Test Suite run is unfinished: defer as checks_pending. */
  bundleRunPending?: boolean;
  /** Actual bundle record review: the decoded record diffs (untrusted PR data). */
  bundleRecordEvidence?: string;
  /** Actual bundle record review: one finding scope per changed record. */
  bundleRecordScopes?: string[];
  /** Actual bundle record review: deterministic source-mismatch blockers. */
  bundleRecordFindings?: IndependentReviewFinding[];
  /** Actual bundle record review could not be assembled; the review is INDETERMINATE. */
  bundleRecordParseError?: string;
  coverage?: BundleCoverage;
  diff: string;
  /** bdc-xo #6357: the compare API file list, so an over-cap prompt can leave out exact blocks. */
  files?: DiffFileMeta[];
  checks: { name: string; status: string; conclusion: string | null }[];
  /**
   * Required status-check contexts enforced on the PR's base branch.
   *
   * Tri-state, and the distinction is load-bearing:
   * - `string[]` (possibly empty) -- an AUTHORITATIVE answer. Empty means the
   *   base branch genuinely enforces no required contexts.
   * - `null` -- UNKNOWN. The authoritative set could not be obtained (missing
   *   permission, transient API error, unsupported/unreadable protection
   *   config, or an API surface that cannot answer). The reviewer defers on
   *   `null`; it must never be collapsed into "no required contexts", which
   *   would let one fast completed check trigger review before the rest of the
   *   required suite registers.
   */
  requiredContexts: string[] | null;
  /**
   * Set when the required-contexts lookup has failed on CONSECUTIVE attempts
   * past the configured bound for this head (#775). It is NOT a third value of
   * `requiredContexts`: the set is still unknown, so `requiredContexts` stays
   * `null` and `checksAreTerminal` still fails closed. This flag only tells the
   * reviewer to stop deferring and BLOCK visibly instead -- a PR comment plus
   * an operator escalation, never an approval and never a downgrade to the
   * reported-checks heuristic.
   */
  requiredContextsBlocked?: {
    reason: typeof REQUIRED_CONTEXTS_BLOCKED_REASON | typeof UNPROTECTED_BASE_NO_CHECKS_REASON;
    attempts: number;
    failureKind: RequiredContextsFailureKind;
  };
}

/**
 * Read review evidence with every ref-addressable call pinned to headSha.
 *
 * `patOctokit` is the PAT-identity client used ONLY as the second identity for
 * the branch-protection lookup. The GitHub App installation lacks that
 * permission (2026-09-07 incident: HTTP 403 "Resource not accessible by
 * integration" on every tick), while the PAT in the same container can read it.
 * Every other call stays on the primary client so review attribution is
 * unchanged. Omit it and the resolver simply has one fewer identity to try.
 */
/**
 * Bind one optional `repos` method to its own client, or return undefined when
 * the client or the method is absent.
 *
 * Octokit's REST methods are plugin-decorated closures that read `this` for the
 * request machinery, so handing the resolver a bare `octokit.repos.getBranch`
 * reference would invoke it detached. Binding here also satisfies
 * `@typescript-eslint/unbound-method`, which flags exactly this hazard.
 */
function bindRepoMethod<K extends BoundReposMethodName>(
  client: RealGitHubOctokitLike | undefined,
  method: K
): NonNullable<NonNullable<RealGitHubOctokitLike['repos']>[K]> | undefined {
  const repos = client?.repos;
  const fn = repos?.[method];
  if (typeof fn !== 'function') return undefined;
  return fn.bind(repos) as NonNullable<NonNullable<RealGitHubOctokitLike['repos']>[K]>;
}

interface BundleRecordReview {
  diff: string;
  coverage: BundleCoverage;
  evidence: string;
  scopes: string[];
  findings: IndependentReviewFinding[];
  bundleRunPending: boolean;
}

/**
 * Actual bundle record review (WO-HARNESS-BUNDLE-REVIEW-01). Returns null when the pull request
 * does not change the bundle. Otherwise it parses the authenticated merge-base and head bundle
 * blobs, authenticates every other diff block, replaces only the raw bundle block with the decoded
 * record diffs, and runs the source-match gate. An admitted producer's proof, when it verifies, is
 * supporting evidence only. Any failure throws BundleRecordError (rate limits are rethrown as-is);
 * nothing here falls back to the proof-only diff.
 */
async function collectBundleRecordReview(
  read: ProofRead,
  input: { owner: string; repo: string; prNumber: number; headSha: string; baseSha: string },
  producer: string | null
): Promise<BundleRecordReview | null> {
  const blobRoute = 'GET /repos/{owner}/{repo}/git/blobs/{file_sha}';
  const compareRoute = 'GET /repos/{owner}/{repo}/compare/{basehead}';
  const blobs = new Map<string, Promise<unknown>>();
  // The bundle blobs are about 8 MB each; read every blob once for this collection.
  const cached: ProofRead = (route, parameters) => {
    if (route !== blobRoute) return read(route, parameters);
    const sha = String(parameters.file_sha);
    let response = blobs.get(sha);
    if (!response) {
      response = read(route, parameters);
      blobs.set(sha, response);
    }
    return response;
  };
  const step = async <T>(reason: string, run: () => Promise<T>): Promise<T> => {
    try {
      return await run();
    } catch (error) {
      if (classifyRateLimitError(error) || error instanceof BundleRecordError) throw error;
      throw new BundleRecordError(reason);
    }
  };
  const { headSha, baseSha } = input;
  const basehead = `${baseSha}...${headSha}`;
  const mergeBase = await step('merge_base_unavailable', async () => {
    const comparison = (await cached(compareRoute, { basehead })) as {
      merge_base_commit?: { sha?: unknown };
    } | null;
    const sha = comparison?.merge_base_commit?.sha;
    if (typeof sha !== 'string' || !/^[a-f0-9]{40}$/.test(sha)) throw new Error('merge_base');
    return sha;
  });
  const [before, head] = await step('tree_unavailable', () =>
    Promise.all([tree(cached, mergeBase), tree(cached, headSha)])
  );
  const beforeEntry = before.entries.get(BUNDLE_PATH);
  const afterEntry = head.entries.get(BUNDLE_PATH);
  if (beforeEntry?.sha === afterEntry?.sha && beforeEntry?.mode === afterEntry?.mode) return null;
  if (!beforeEntry || !afterEntry) throw new BundleRecordError('bundle_added_or_removed');
  const bundleBytes = async (sha: string): Promise<Buffer> => {
    let response: unknown;
    try {
      response = await cached(blobRoute, { file_sha: sha });
    } catch (error) {
      if (classifyRateLimitError(error)) throw error;
      throw new BundleRecordError('bundle_blob_missing');
    }
    try {
      return verifiedBlobBytes(response, sha);
    } catch {
      throw new BundleRecordError('bundle_blob_unauthenticated');
    }
  };
  const beforeBytes = await bundleBytes(beforeEntry.sha);
  const afterBytes = await bundleBytes(afterEntry.sha);
  const decoded = decodeBundleRecordDiff(beforeBytes, afterBytes);
  const whole = await step('diff_unavailable', async () => {
    const body = await cached(compareRoute, {
      basehead,
      headers: { accept: 'application/vnd.github.diff' },
    });
    if (typeof body !== 'string' || !body.startsWith('diff --git ')) throw new Error('diff');
    return body;
  });
  const blocks = await step('diff_unauthenticated', () =>
    reconcileDiff(cached, whole, before.entries, head.entries)
  );
  const bundleHeader = `diff --git a/${BUNDLE_PATH} b/${BUNDLE_PATH}\n`;
  const bundleIndexes = blocks.flatMap((text, index) =>
    text.startsWith(bundleHeader) ? [index] : []
  );
  if (bundleIndexes.length !== 1) throw new BundleRecordError('bundle_block_missing');
  // The raw bundle block is dropped only now, after the parse and the authentication succeeded.
  const retained = blocks
    .filter((_, index) => index !== bundleIndexes[0])
    .join('')
    .replace(/^(Binary files .+ differ|GIT binary patch)$/gm, '$&\n[binary or patch unavailable]');
  const mismatches = await step('head_source_unavailable', () =>
    bundleSourceMismatches(decoded.changes, new Set(head.entries.keys()), async path => {
      const entry = head.entries.get(path);
      if (!entry) throw new Error('head_source_missing');
      return (await blob(cached, entry.sha)).toString('utf8');
    })
  );
  let proof: 'not configured' | 'not verified' | 'pending' | 'verified' = 'not configured';
  let proofNotice = '';
  if (producer) {
    try {
      const result = await collectBundleCoverage(cached, input, producer);
      if ('bundleRunPending' in result) proof = 'pending';
      else if (result.coverage) {
        proof = 'verified';
        proofNotice = result.coverage.notice;
      } else proof = 'not verified';
    } catch (error) {
      if (classifyRateLimitError(error)) throw error;
      proof = 'not verified';
    }
  }
  const count = (kind: string): number => decoded.changes.filter(c => c.kind === kind).length;
  const sourceMatch =
    mismatches.length === 0
      ? 'every added or changed record equals its normalized head source and no removed record has a head source'
      : `${mismatches.length} record(s) differ from their head source (${proof === 'verified' ? 'not blocking: the admitted-producer proof verified' : 'blocking'})`;
  const notice =
    `Review coverage: actual bundle record review of ${BUNDLE_PATH}; its raw diff block was replaced by the decoded records after a strict parse of the authenticated bundle blobs. ` +
    `Reviewed bundle records: ${decoded.keys.join(', ')}. ` +
    `Added ${count('added')}, removed ${count('removed')}, changed ${count('changed')}. ` +
    `Merge base ${mergeBase}; base ${baseSha}; head ${headSha}; bundle blob before ${beforeEntry.sha} after ${afterEntry.sha}. ` +
    `Source match: ${sourceMatch}. ` +
    `Admitted-producer proof: ${proof === 'verified' ? `verified. Supporting evidence: ${proofNotice}` : `${proof}.`}`;
  return {
    diff: retained,
    coverage: {
      notice,
      baseSha,
      producer: proof === 'verified' && producer ? producer : '',
      mode: 'actual_review',
    },
    evidence: decoded.evidence,
    scopes: decoded.scopes,
    findings: proof === 'verified' ? [] : mismatches,
    bundleRunPending: proof === 'pending',
  };
}

const PASSTHROUGH_EVIDENCE_MESSAGES = new Set([
  'pr_review_diff_evidence_unavailable',
  'pr_review_head_moved',
]);

function evidenceErrorStatus(error: unknown): number | undefined {
  if (!error || typeof error !== 'object') return undefined;
  const candidate = error as { status?: unknown; response?: { status?: unknown } };
  if (typeof candidate.status === 'number') return candidate.status;
  if (typeof candidate.response?.status === 'number') return candidate.response.status;
  return undefined;
}

/**
 * Replace an escaping API error with a fixed evidence label. Rate limits and
 * the two safe tokens the caller already throws are rethrown unchanged. The
 * label is the whole message; a numeric status is copied so a 304 can defer.
 */
function rethrowLabeledEvidence(error: unknown, label: string): never {
  if (classifyRateLimitError(error)) throw error;
  if (error instanceof Error && PASSTHROUGH_EVIDENCE_MESSAGES.has(error.message)) throw error;
  const status = evidenceErrorStatus(error);
  const labeled = new Error(label) as Error & { status?: number };
  if (typeof status === 'number') labeled.status = status;
  throw labeled;
}

async function withEvidenceLabel<T>(work: Promise<T>, label: string): Promise<T> {
  try {
    return await work;
  } catch (error) {
    rethrowLabeledEvidence(error, label);
  }
}

/**
 * @param attemptStore Where the required-contexts deferral counts are kept.
 *   Defaults to the DURABLE store, because this is the long-running reviewer
 *   path: a process-local count resets on every container rebuild and is split
 *   across worker processes, so the bound it feeds would never arrive and the
 *   deferral would still be forever (#777 review). Injectable so tests can
 *   substitute an in-memory store rather than stand up a database.
 */
async function fetchPinnedFixtureReview(
  octokit: RealGitHubOctokitLike,
  input: { owner: string; repo: string; prNumber: number },
  reviewId: number
): Promise<GeneratedFixtureReview | null> {
  if (!octokit.request) return null;
  let data: unknown;
  try {
    const response = await octokit.request(
      'GET /repos/{owner}/{repo}/pulls/{pull_number}/reviews/{review_id}',
      {
        owner: input.owner,
        repo: input.repo,
        pull_number: input.prNumber,
        review_id: reviewId,
      }
    );
    data = response.data;
  } catch (error) {
    if (classifyRateLimitError(error)) throw error;
    return null;
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  const review = data as {
    id?: number;
    body?: string | null;
    state?: string | null;
    commit_id?: string | null;
    user?: { login?: string | null; id?: number | null } | null;
    performed_via_github_app?: { id?: number | null } | null;
  };
  const userId = review.user?.id;
  return {
    id: review.id,
    body: review.body,
    state: review.state,
    commitId: review.commit_id,
    userLogin: review.user?.login ?? null,
    userId: typeof userId === 'number' && Number.isInteger(userId) ? userId : null,
    appId: review.performed_via_github_app?.id ?? null,
  };
}

export function createRealFetchExactHeadPullRequestEvidence(
  octokit: RealGitHubOctokitLike,
  patOctokit?: RealGitHubOctokitLike,
  attemptStore: AttemptCounterStore = createDurableAttemptCounterStore(),
  pins: readonly GeneratedFixtureReceiptPin[] = GENERATED_FIXTURE_RECEIPT_PINS
): (input: {
  owner: string;
  repo: string;
  prNumber: number;
  headSha: string;
}) => Promise<ExactHeadPullRequestEvidence> {
  return async input => {
    const pr = await withEvidenceLabel(
      octokit.pulls.get({
        owner: input.owner,
        repo: input.repo,
        pull_number: input.prNumber,
        head_sha: input.headSha,
      }),
      'pull_request'
    );
    if (pr.data.head.sha !== input.headSha) {
      throw new Error('pr_review_head_moved');
    }
    const baseSha = pr.data.base?.sha;
    if (!baseSha || !octokit.repos) {
      throw new Error('pr_review_diff_api_unavailable');
    }
    const [comparison, checkRuns] = await Promise.all([
      withEvidenceLabel(
        octokit.repos.compareCommits({
          owner: input.owner,
          repo: input.repo,
          base: baseSha,
          head: input.headSha,
        }),
        'diff'
      ),
      // Every attempt, every page (filter=all): the twin-job reducer needs the
      // non-skipped sibling of a skipped run, which filter=latest can omit.
      withEvidenceLabel(
        listEveryCheckRun(octokit, { owner: input.owner, repo: input.repo, ref: input.headSha }),
        'check_runs'
      ),
    ]);
    const files = comparison.data.files ?? [];
    let diff = files
      .map(file => `--- ${file.filename}\n${file.patch ?? '[binary or patch unavailable]'}`)
      .join('\n');
    if (files.some(file => typeof file.patch !== 'string')) {
      try {
        // The file listing omits large text patches as well as binary patches.
        // Compare immutable SHAs, never a moving PR ref or an unauthenticated URL.
        const whole = await withEvidenceLabel(
          octokit.repos.compareCommits({
            owner: input.owner,
            repo: input.repo,
            base: baseSha,
            head: input.headSha,
            headers: { accept: 'application/vnd.github.diff' },
          }),
          'diff'
        );
        const body: unknown = whole.data;
        if (typeof body !== 'string' || !body.startsWith('diff --git ')) {
          throw new Error('invalid_diff_response');
        }
        const blocks = body.split(/(?=^diff --git )/m);
        for (const file of files.filter(file => typeof file.patch !== 'string')) {
          const block = blocks.find(block =>
            block.split('\n', 1)[0]?.endsWith(` b/${file.filename}`)
          );
          // Complete zero-line changes have no hunks. Require both the API's
          // change metadata and the corresponding complete Git metadata block.
          const metadata = block?.split('\n').slice(1).filter(Boolean);
          const pairedModes =
            metadata &&
            /^old mode [0-7]{6}$/.test(metadata[0] ?? '') &&
            /^new mode [0-7]{6}$/.test(metadata[1] ?? '');
          const metadataOnly =
            file.changes === 0 &&
            metadata &&
            ((file.status === 'renamed' &&
              typeof file.previous_filename === 'string' &&
              (pairedModes ? metadata.slice(2) : metadata).join('\n') ===
                `similarity index 100%\nrename from ${file.previous_filename}\nrename to ${file.filename}`) ||
              (file.status === 'modified' && metadata.length === 2 && pairedModes) ||
              (file.status === 'added' &&
                metadata.length === 2 &&
                /^new file mode [0-7]{6}$/.test(metadata[0]) &&
                /^index 0{7,40}\.\.e69de29[0-9a-f]{0,33}$/.test(metadata[1])) ||
              (file.status === 'removed' &&
                metadata.length === 2 &&
                /^deleted file mode [0-7]{6}$/.test(metadata[0]) &&
                /^index e69de29[0-9a-f]{0,33}\.\.0{7,40}$/.test(metadata[1])));
          if (
            !block ||
            (!/^(@@ |Binary files .+ differ|GIT binary patch)/m.test(block) && !metadataOnly)
          ) {
            // Unknown/quoted path or incomplete evidence refuses rather than guessing binary.
            throw new Error('missing_file_diff');
          }
        }
        diff = body.replace(
          /^(Binary files .+ differ|GIT binary patch)$/gm,
          '$&\n[binary or patch unavailable]'
        );
      } catch (error) {
        // Preserve the existing safe rate-limit projection and Retry-After.
        if (classifyRateLimitError(error)) throw error;
        // A labeled 304 is an unmatched cache read, not missing diff evidence.
        // Keep its status so the evaluator defers (TRANSPORT_ERROR) instead of
        // collapsing the read into a terminal outcome.
        if (evidenceErrorStatus(error) === 304) throw error;
        // Fixed safe error only: neither provider messages nor private diff leak.
        throw new Error('pr_review_diff_evidence_unavailable');
      }
    }
    let coverage: BundleCoverage | undefined;
    let bundleProofUnavailable: boolean | undefined;
    let bundleRunPending: boolean | undefined;
    let recordReview: BundleRecordReview | null = null;
    let bundleRecordParseError: string | undefined;
    // Actual bundle record review: OFF unless OVERSEER_BUNDLE_RECORD_DIFF_ENABLED=1. It does not
    // depend on an admitted producer. A failure never throws (a throw becomes TRANSPORT_ERROR or
    // evidence_error); it is recorded and the evaluator returns a terminal INDETERMINATE.
    if (
      bundleRecordDiffEnabled() &&
      input.owner === 'thinmansoftware' &&
      input.repo === 'bdc-harness'
    ) {
      try {
        if (!octokit.request) throw new BundleRecordError('request_unavailable');
        const request = octokit.request.bind(octokit);
        recordReview = await collectBundleRecordReview(
          async (route, parameters) =>
            (await request(route, { owner: input.owner, repo: input.repo, ...parameters })).data,
          { ...input, baseSha },
          configuredBundleProducer()
        );
      } catch (error) {
        if (classifyRateLimitError(error)) throw error;
        bundleRecordParseError =
          error instanceof BundleRecordError ? error.reason : 'evidence_unavailable';
      }
    }
    if (recordReview) {
      diff = recordReview.diff;
      coverage = recordReview.coverage;
      if (recordReview.bundleRunPending) bundleRunPending = true;
    }
    // OFF until a separate operator GO admits an immutable producer commit.
    const admittedProducer = configuredBundleProducer();
    if (
      !recordReview &&
      bundleRecordParseError === undefined &&
      admittedProducer &&
      input.owner === 'thinmansoftware' &&
      input.repo === 'bdc-harness'
    ) {
      try {
        if (!octokit.request) throw new Error('proof_api_unavailable');
        const request = octokit.request.bind(octokit);
        const proof = await collectBundleCoverage(
          async (route, parameters) =>
            (await request(route, { owner: input.owner, repo: input.repo, ...parameters })).data,
          { ...input, baseSha },
          admittedProducer
        );
        if ('bundleRunPending' in proof) {
          // Keep the diff already fetched; the evaluator defers before composing any prompt.
          bundleRunPending = true;
        } else {
          diff = proof.diff;
          coverage = proof.coverage;
          bundleProofUnavailable = proof.bundleProofUnavailable;
        }
      } catch (error) {
        if (classifyRateLimitError(error)) throw error;
        throw new Error('pr_review_diff_evidence_unavailable');
      }
    }
    // Generated fixtures are summarized only for a reviewed exact-head pin.
    // No pin is an unchanged diff: the read is skipped and nothing is suppressed.
    const fixturePins = pins.filter(
      pin =>
        pin.owner === input.owner &&
        pin.repo === input.repo &&
        pin.prNumber === input.prNumber &&
        pin.headSha === input.headSha &&
        pin.baseSha === baseSha
    );
    if (fixturePins.length === 1 && octokit.request) {
      const review = await fetchPinnedFixtureReview(octokit, input, fixturePins[0].reviewId);
      if (review?.id === fixturePins[0].reviewId) {
        const request = octokit.request.bind(octokit);
        const filtered = await applyGeneratedFixtureDiff({
          diff,
          body: pr.data.body,
          owner: input.owner,
          repo: input.repo,
          prNumber: input.prNumber,
          headSha: input.headSha,
          baseSha,
          reviews: [review],
          pins: fixturePins,
          read: async (route, parameters) =>
            (await request(route, { owner: input.owner, repo: input.repo, ...parameters })).data,
        });
        diff = filtered.diff;
      }
    }
    // Required status-check contexts on the base branch are the authoritative
    // complete-suite signal: without them, one fast check completing before the
    // rest of CI registers could trigger review prematurely.
    //
    // This lookup FAILS CLOSED. Any inability to obtain the authoritative set
    // -- unreadable/absent branch protection (GitHub returns 404 both when a
    // branch is unprotected and when the token lacks admin scope, so 404 is not
    // distinguishable and is NOT evidence of "no required checks"), a transient
    // API error, an API surface that cannot answer, or a non-array payload --
    // yields `null` (UNKNOWN), and the reviewer defers rather than falling back
    // to the weaker reported-checks heuristic. Deferral is retried with backoff
    // by the review worker, so an unknown state re-resolves as soon as the
    // lookup succeeds; it is never silently downgraded to an approval path.
    const baseRef = pr.data.base?.ref;
    const resolution = await withEvidenceLabel(
      resolveRequiredContexts({
        owner: input.owner,
        repo: input.repo,
        baseRef,
        headSha: input.headSha,
        // Every fetcher is bound to its own client. Octokit's REST methods read
        // `this` for the request machinery, so passing the bare method reference
        // would call it detached and throw at request time.
        fetchWithAppClient: bindRepoMethod(octokit, 'getAllStatusCheckContexts'),
        // The App installation lacks the branch-protection permission (2026-09-07
        // incident); the PAT in the same container can read it. Absent when no
        // separate PAT client was supplied.
        fetchWithPatClient: bindRepoMethod(patOctokit, 'getAllStatusCheckContexts'),
        fetchBranchRules:
          bindRepoMethod(octokit, 'getBranchRules') ?? bindRepoMethod(patOctokit, 'getBranchRules'),
        fetchBranch:
          bindRepoMethod(octokit, 'getBranch') ?? bindRepoMethod(patOctokit, 'getBranch'),
        // Durable by default. The bound only means anything if the count survives
        // this process (#777 review [major]).
        attemptStore,
      }),
      'required_contexts'
    );
    // EXHAUSTED does NOT relax `requiredContexts`: the set is still unknown, so
    // it stays `null` and checksAreTerminal still fails closed. The separate
    // flag is what tells the reviewer to stop deferring and block visibly.
    // Collapsing the two would be the silent downgrade this fix exists to
    // prevent (#775).
    const requiredContexts: string[] | null =
      resolution.state === 'known' ? resolution.contexts : null;
    let noChecksBlocked: ExactHeadPullRequestEvidence['requiredContextsBlocked'];
    if (
      resolution.state === 'known' &&
      resolution.source === 'unprotected_branch' &&
      resolution.contexts.length === 0
    ) {
      const zeroChecksKey: AttemptCounterKey = {
        owner: input.owner,
        repo: input.repo,
        baseRef: `zero-checks:${baseRef ?? ''}`,
        headSha: input.headSha,
      };
      if (checkRuns.length === 0) {
        const attempts = await attemptStore.increment(zeroChecksKey, Date.now());
        const maxAttempts = resolveMaxAttempts(process.env[REQUIRED_CONTEXTS_MAX_ATTEMPTS_ENV]);
        if (attempts >= maxAttempts) {
          noChecksBlocked = {
            reason: UNPROTECTED_BASE_NO_CHECKS_REASON,
            attempts,
            failureKind: 'transient',
          };
        }
      } else {
        await attemptStore.clear(zeroChecksKey);
      }
    }
    return {
      ...(resolution.state === 'exhausted'
        ? {
            requiredContextsBlocked: {
              reason: resolution.reason,
              attempts: resolution.attempts,
              failureKind: resolution.failureKind,
            },
          }
        : {}),
      ...(noChecksBlocked ? { requiredContextsBlocked: noChecksBlocked } : {}),
      diff,
      files: files.map(file => ({
        filename: file.filename,
        ...(typeof file.patch === 'string' ? { patch: file.patch } : {}),
        ...(file.status ? { status: file.status } : {}),
        ...(file.previous_filename ? { previous_filename: file.previous_filename } : {}),
        ...(file.sha ? { sha: file.sha } : {}),
        ...(typeof file.additions === 'number' ? { additions: file.additions } : {}),
        ...(typeof file.deletions === 'number' ? { deletions: file.deletions } : {}),
      })),
      ...(coverage ? { coverage } : {}),
      ...(bundleProofUnavailable ? { bundleProofUnavailable } : {}),
      ...(bundleRunPending ? { bundleRunPending } : {}),
      ...(recordReview
        ? {
            bundleRecordEvidence: recordReview.evidence,
            bundleRecordScopes: recordReview.scopes,
            bundleRecordFindings: recordReview.findings,
          }
        : {}),
      ...(bundleRecordParseError !== undefined ? { bundleRecordParseError } : {}),
      checks: checkRuns.map((run, index) => ({
        id: run.id,
        name: run.name?.trim() || `check-${index + 1}`,
        status: run.status,
        conclusion: run.conclusion,
        started_at: run.started_at,
        completed_at: run.completed_at,
        app: run.app,
        check_suite: run.check_suite,
        workflow_attempt: run.workflow_attempt,
      })),
      requiredContexts,
    };
  };
}

/** Resolve the GitHub token from the standard env vars. No fallback secrets. */
export function resolveGitHubToken(): string {
  const token = process.env.GH_TOKEN ?? process.env.GITHUB_TOKEN ?? '';
  if (!token) {
    throw new Error(
      'overseer_real_adapter_missing_github_token: set GH_TOKEN or GITHUB_TOKEN to run Overseer in real mode'
    );
  }
  return token;
}

/** Resolved GitHub App installation-auth configuration. */
export interface GitHubAppAuthConfig {
  appId: string;
  installationId: string;
  privateKey: string;
}

/**
 * Resolve GitHub App (installation) auth from env, or null when no App vars are
 * set at all.
 *
 * Precedence contract (see WO-HARNESS-OVERSEER-APP-AUTH-01 sec 4.2 + risk 10):
 * - NONE of the App vars set  -> return null. Caller falls back to the PAT path.
 *   This is the "absent" case, and it is the ONLY case that falls back.
 * - App auth requested but incomplete/broken (any App var set, but the trio does
 *   not fully resolve to a real PEM) -> THROW naming the offending var. We never
 *   silently degrade to the PAT here: a half-configured App downgrading to John's
 *   PAT identity is the exact failure this WO exists to prevent.
 *
 * Private key may come from GITHUB_APP_PRIVATE_KEY (raw PEM contents, with
 * literal "\n" sequences from single-line env packing normalized to newlines) or
 * GITHUB_APP_PRIVATE_KEY_PATH (a file read at resolution time). Inline contents
 * win when both are set.
 */
export function resolveGitHubAppAuth(): GitHubAppAuthConfig | null {
  let resolved;
  try {
    resolved = resolveServiceGitHubAuth('overseer');
  } catch (error) {
    if (
      error instanceof Error &&
      error.message.startsWith('github_app_auth_incomplete:') &&
      error.message.includes('GITHUB_APP_PRIVATE_KEY or GITHUB_APP_PRIVATE_KEY_PATH')
    ) {
      throw new Error(
        'overseer_github_app_auth_private_key_missing: set GITHUB_APP_PRIVATE_KEY or GITHUB_APP_PRIVATE_KEY_PATH'
      );
    }
    throw error;
  }
  if (resolved.kind !== 'app') return null;
  return {
    appId: resolved.appId,
    installationId: resolved.installationId,
    privateKey: resolved.privateKey,
  };
  /* Legacy validation body retained below for source compatibility documentation.
  const appId = (process.env.GITHUB_APP_ID ?? '').trim();
  const installationId = (process.env.GITHUB_APP_INSTALLATION_ID ?? '').trim();
  const privateKeyInline = process.env.GITHUB_APP_PRIVATE_KEY ?? '';
  const privateKeyPath = (process.env.GITHUB_APP_PRIVATE_KEY_PATH ?? '').trim();

  const anyAppVarPresent =
    appId !== '' ||
    installationId !== '' ||
    privateKeyInline.trim() !== '' ||
    privateKeyPath !== '';
  if (!anyAppVarPresent) {
    return null; // Absent -> PAT fallback (the only fallback path).
  }

  // From here App auth was requested; any gap is a loud failure, never a PAT downgrade.
  if (appId === '') {
    throw new Error(
      'overseer_github_app_auth_incomplete: GITHUB_APP_ID is missing but other GITHUB_APP_* vars are set'
    );
  }
  if (installationId === '') {
    throw new Error(
      'overseer_github_app_auth_incomplete: GITHUB_APP_INSTALLATION_ID is missing but other GITHUB_APP_* vars are set'
    );
  }

  let privateKey = privateKeyInline;
  if (privateKey.trim() === '' && privateKeyPath !== '') {
    try {
      privateKey = readFileSync(privateKeyPath, 'utf8');
    } catch (error) {
      throw new Error(
        `overseer_github_app_auth_private_key_unreadable: could not read GITHUB_APP_PRIVATE_KEY_PATH (${privateKeyPath}): ${(error as Error).message}`
      );
    }
  }

  // Normalize single-line "\n"-packed PEMs back to real newlines. A PEM already
  // carrying real newlines (the file-path case) is unaffected by this replace.
  privateKey = privateKey.replace(/\\n/g, '\n').trim();

  if (privateKey === '') {
    throw new Error(
      'overseer_github_app_auth_private_key_missing: set GITHUB_APP_PRIVATE_KEY (PEM contents) or GITHUB_APP_PRIVATE_KEY_PATH'
    );
  }
  // Validate by actually parsing the key material, not just sniffing for a
  // "-----BEGIN" substring. A substring check passes truncated/garbage PEM bodies
  // (or a stray marker inside otherwise-invalid content) that then fail on the
  // FIRST signed API call -- far from this construction site and much harder to
  // diagnose. createPrivateKey throws synchronously on any malformed PEM (missing
  // marker, corrupted base64, truncated body, unsupported format), so a config
  // that resolves here is a key the auth strategy can actually sign JWTs with.
  try {
    createPrivateKey(privateKey);
  } catch (error) {
    throw new Error(
      `overseer_github_app_auth_private_key_malformed: GITHUB_APP_PRIVATE_KEY is not a valid PEM private key (${(error as Error).message})`
    );
  }

  return { appId, installationId, privateKey }; */
}

/**
 * Octokit constructor options for real mode. App installation auth wins when App
 * vars are complete; otherwise the PAT path. Exposed as a network-free seam so
 * tests can assert which identity was selected without constructing a live
 * client or making an API call.
 */
export type RealOctokitAuthOptions =
  | {
      authStrategy: typeof createAppAuth;
      auth: { appId: string; privateKey: string; installationId: string };
    }
  | { auth: string };

export function resolveRealOctokitAuthOptions(): RealOctokitAuthOptions {
  const appAuth = resolveGitHubAppAuth();
  if (appAuth) {
    return {
      authStrategy: createAppAuth,
      auth: {
        appId: appAuth.appId,
        privateKey: appAuth.privateKey,
        installationId: appAuth.installationId,
      },
    };
  }
  return { auth: resolveGitHubToken() };
}

/**
 * Construct a real Octokit client. Uses GitHub App installation auth when the
 * App env vars are complete (attributing API calls to thinman-overseer[bot]),
 * otherwise falls back to the GH_TOKEN/GITHUB_TOKEN PAT path unchanged.
 */
export function attachGitHubQuotaHooks(
  client: Octokit,
  service: GitHubService,
  poolId: string
): void {
  const resourceFor = (url: string): string =>
    url.includes('/graphql') ? 'graphql' : url.includes('/search/') ? 'search' : 'core';
  const record = async (
    response: {
      status: number;
      headers: Record<string, string | number | undefined>;
    },
    url: string,
    method?: string
  ): Promise<void> => {
    const headers = new Headers();
    for (const [name, value] of Object.entries(response.headers)) {
      if (value !== undefined) headers.set(name, String(value));
    }
    const observation = observationFromResponse(
      service,
      poolId,
      new Response(null, { status: response.status, headers })
    );
    if (!headers.has('x-ratelimit-resource')) observation.resource = resourceFor(url);
    observation.endpoint = normalizeGitHubEndpoint(method, url);
    recordGitHubApiCall(observation);
    if (observation.rateLimited) await flushGitHubApiMeter();
  };
  client.hook.before('request', async options => {
    await assertPersistedGitHubPoolAvailable(poolId, [resourceFor(options.url)]);
  });
  client.hook.after('request', async (response, options) => {
    await record(response, options.url, options.method);
  });
  client.hook.error('request', async (error, options) => {
    const failure = error as Error & {
      response?: { status: number; headers: Record<string, string | number | undefined> };
    };
    if (failure.response) await record(failure.response, options.url, options.method);
    throw error;
  });
}

/**
 * One Octokit client per identity, shared by every caller in the process
 * (WO-HARNESS-OVERSEER-GITHUB-READ-BUDGET-01, finding 3, bdc-xo#5571).
 *
 * `createAppAuth` keeps its installation token inside the client it belongs to, so a client built
 * per call mints a fresh installation token on its first request: 225 mints an hour for the
 * Overseer on 2026-11-11 (one per review, merge and reconcile call). A shared client mints once per
 * token lifetime (about an hour) and refreshes it itself. The cache key names the service, the
 * identity kind, the pool and a fingerprint of the credential, so a rotated key or token, the
 * merge identity and the review identity each get their own client (review and merge stay separate
 * actors, M-153). Nothing secret is kept in the key.
 */
const sharedClients = new Map<string, RealGitHubOctokitLike>();

/** Test seam: forget every shared client (the next call builds a new one). */
export function resetSharedGitHubClients(): void {
  sharedClients.clear();
}

export interface SharedClientOptions {
  /** Honored only when the client is first built (tests: count the token mint requests). */
  fetch?: typeof fetch;
}

function fingerprint(secret: string): string {
  return createHash('sha256').update(secret).digest('hex').slice(0, 16);
}

function buildOctokit(
  options: RealOctokitAuthOptions,
  clientOptions: SharedClientOptions
): Octokit {
  return new Octokit({
    ...options,
    request: { fetch: createGitHubConditionalFetch(clientOptions.fetch ?? fetch) },
  });
}

export function createRealOctokitClient(
  service: Extract<GitHubService, 'overseer' | 'pr_discovery'> = 'overseer',
  clientOptions: SharedClientOptions = {}
): RealGitHubOctokitLike {
  const identity = resolveServiceGitHubAuth(service);
  const token =
    identity.kind === 'app' ? '' : identity.kind === 'pat' ? identity.token : resolveGitHubToken();
  const key =
    identity.kind === 'app'
      ? `${service}|app|${identity.poolId}|${fingerprint(identity.privateKey)}`
      : `${service}|token|${identity.poolId}|${fingerprint(token)}`;
  const shared = sharedClients.get(key);
  if (shared) return shared;
  const options: RealOctokitAuthOptions =
    identity.kind === 'app'
      ? {
          authStrategy: createAppAuth,
          auth: {
            appId: identity.appId,
            privateKey: identity.privateKey,
            installationId: identity.installationId,
          },
        }
      : { auth: token };
  const client = buildOctokit(options, clientOptions);
  attachGitHubQuotaHooks(client, service, identity.poolId);
  const real = client as unknown as RealGitHubOctokitLike;
  sharedClients.set(key, real);
  return real;
}

/**
 * Construct a PAT-identity Octokit client, or null when no PAT is configured.
 *
 * Used ONLY as the second identity for the branch-protection required-contexts
 * lookup, which the GitHub App installation cannot read. This is deliberately
 * NOT a general fallback client: reviews, comments and merges keep their own
 * identities, and nothing here widens what the PAT is used for.
 */
export function createRealReadOnlyPatOctokitClient(): RealGitHubOctokitLike | null {
  const token = process.env.GH_TOKEN ?? process.env.GITHUB_TOKEN ?? '';
  if (!token) return null;
  const client = new Octokit({ auth: token });
  attachGitHubQuotaHooks(client, 'overseer', 'user-pat');
  return client as unknown as RealGitHubOctokitLike;
}

/**
 * M-153 identity separation seam: the MERGE mutation must not run as the
 * Review Gate identity ("review and merge are separate actors", John
 * 2026-08-24). When MERGE_MANAGER_GH_TOKEN is set, merges are executed with
 * that PAT identity while reviews keep the App identity. When it is unset,
 * the merge octokit falls back to the shared resolution -- callers that
 * enforce M-153 must treat that as the single-identity condition and hold.
 */
export const MERGE_MANAGER_GH_TOKEN_ENV = 'MERGE_MANAGER_GH_TOKEN' as const;

export function hasDistinctMergeIdentity(): boolean {
  return resolveServiceGitHubAuth('merge_manager').distinct;
}

export function createRealMergeOctokitClient(
  clientOptions: SharedClientOptions = {}
): RealGitHubOctokitLike {
  const identity = resolveServiceGitHubAuth('merge_manager');
  if (identity.kind === 'none') throw new Error('merge_manager_identity_not_distinct');
  // Shared like the review client (see sharedClients), under its own key: never the same object.
  const key =
    identity.kind === 'app'
      ? `merge_manager|app|${identity.poolId}|${fingerprint(identity.privateKey)}`
      : `merge_manager|token|${identity.poolId}|${fingerprint(identity.token)}`;
  const shared = sharedClients.get(key);
  if (shared) return shared;
  const options: RealOctokitAuthOptions =
    identity.kind === 'app'
      ? {
          authStrategy: createAppAuth,
          auth: {
            appId: identity.appId,
            privateKey: identity.privateKey,
            installationId: identity.installationId,
          },
        }
      : { auth: identity.token };
  const client = buildOctokit(options, clientOptions);
  attachGitHubQuotaHooks(client, 'merge_manager', identity.poolId);
  const real = client as unknown as RealGitHubOctokitLike;
  sharedClients.set(key, real);
  return real;
}

export function summarizeChecks(
  checkRuns: { status: string; conclusion: string | null }[]
): PullRequestCheckSummary {
  let passed = 0;
  let failed = 0;
  let pending = 0;
  for (const run of checkRuns) {
    if (run.status !== 'completed') {
      pending += 1;
      continue;
    }
    if (
      run.conclusion === 'success' ||
      run.conclusion === 'neutral' ||
      run.conclusion === 'skipped'
    ) {
      passed += 1;
    } else {
      failed += 1;
    }
  }
  return { total: checkRuns.length, passed, failed, pending };
}

function pullRequestLabelNames(labels: { name?: string | null }[] | undefined): string[] {
  if (!labels) return [];
  const names: string[] = [];
  for (const label of labels) {
    const name = label?.name;
    if (typeof name === 'string' && name.length > 0) names.push(name);
  }
  return names;
}

/** GitHub REST page size. A short page is the last page. */
const REQUIRED_EVIDENCE_PAGE_SIZE = 100;

interface ListedCheckRun {
  id?: number;
  name?: string;
  status: string;
  conclusion: string | null;
  started_at?: string | null;
  completed_at?: string | null;
  app?: { slug?: string; name?: string };
  check_suite?: { id?: number } | null;
  workflow_attempt?: WorkflowAttempt | null;
}

/**
 * Actions run/attempt of one job, or null when this client cannot look it up
 * or the id is not an Actions job. Errors propagate to attachWorkflowAttempts,
 * which treats them as "unknown" (timestamp fallback).
 */
export function actionsJobAttemptLookup(
  octokit: { actions?: RealGitHubOctokitLike['actions'] },
  input: { owner: string; repo: string }
): (checkRunId: number) => Promise<WorkflowAttempt | null> {
  return async checkRunId => {
    const actions = octokit.actions;
    if (!actions || typeof actions.getJobForWorkflowRun !== 'function') return null;
    const response = await actions.getJobForWorkflowRun({
      owner: input.owner,
      repo: input.repo,
      job_id: checkRunId,
    });
    const { run_id: runId, run_attempt: runAttempt } = response.data;
    if (typeof runId !== 'number' || typeof runAttempt !== 'number') return null;
    return { run_id: runId, run_attempt: runAttempt };
  };
}

/**
 * Every check run for the ref, across pages. `filter=all` is required: the
 * default `latest` filter is not a complete set once a ref has more than one
 * page of runs, and the required-context gate treats an unread run as missing.
 * Callers reduce to the latest attempt per name before evaluating.
 */
async function listEveryCheckRun(
  octokit: RealGitHubOctokitLike,
  input: { owner: string; repo: string; ref: string }
): Promise<ListedCheckRun[]> {
  const runs: ListedCheckRun[] = [];
  for (let page = 1; ; page += 1) {
    const response = await octokit.checks.listForRef({
      owner: input.owner,
      repo: input.repo,
      ref: input.ref,
      filter: 'all',
      per_page: REQUIRED_EVIDENCE_PAGE_SIZE,
      page,
    });
    const pageRuns = response.data.check_runs ?? [];
    runs.push(...pageRuns);
    if (pageRuns.length < REQUIRED_EVIDENCE_PAGE_SIZE) {
      return attachWorkflowAttempts(runs, actionsJobAttemptLookup(octokit, input));
    }
  }
}

/**
 * Every commit status for the ref, newest page first. Undefined when this
 * client has no status API, so callers do not pretend the lookup happened.
 */
async function listEveryCommitStatus(
  octokit: RealGitHubOctokitLike,
  input: { owner: string; repo: string; ref: string }
): Promise<PullRequestCommitStatus[] | undefined> {
  const repos = octokit.repos;
  const listStatuses = repos?.[LIST_COMMIT_STATUSES_METHOD];
  if (!repos || typeof listStatuses !== 'function') return undefined;
  const statuses: PullRequestCommitStatus[] = [];
  for (let page = 1; ; page += 1) {
    const response = await listStatuses.call(repos, {
      owner: input.owner,
      repo: input.repo,
      ref: input.ref,
      per_page: REQUIRED_EVIDENCE_PAGE_SIZE,
      page,
    });
    const pageStatuses = response.data ?? [];
    for (const status of pageStatuses) {
      if (typeof status.context !== 'string' || status.context.length === 0) continue;
      statuses.push({
        ...(typeof status.id === 'number' ? { id: status.id } : {}),
        context: status.context,
        state: typeof status.state === 'string' ? status.state : '',
        createdAt: status.created_at,
        updatedAt: status.updated_at,
      });
    }
    if (pageStatuses.length < REQUIRED_EVIDENCE_PAGE_SIZE) return statuses;
  }
}

/**
 * Real findPullRequest: looks up an open PR by head branch first (the run's
 * own PR), then complete REST open-PR discovery with exact WO title/body matching.
 * A recovered head branch still runs WO discovery so sibling open PRs
 * (including archon/task-* pre-review PRs) land in otherOpenPrsForWo. The
 * listing selects a PR only when the head branch did not. REST creation order
 * replaces Search relevance order; selection priority rules stay unchanged. Evidence fields are
 * populated only from live API data -- no invented defaults beyond the
 * documented "missing" shape.
 */
export function createRealFindPullRequest(
  octokit: RealGitHubOctokitLike,
  options: FindPullRequestOptions = {}
): (input: GitHubPullRequestSearchInput) => Promise<PullRequestEvidence> {
  const logger = options.logger ?? log;
  const now = options.now ?? Date.now;
  return async (input: GitHubPullRequestSearchInput): Promise<PullRequestEvidence> => {
    if (now() < rateLimitBackoffUntil) return LOOKUP_FAILED_EVIDENCE;
    const requiresWoDiscovery =
      input.prNumber == null && Boolean(input.woId && input.woId !== 'unknown');
    try {
      // An explicit number is the only UNIQUE key GitHub offers here. When the
      // caller has it (PR-first discovery always does), address the PR directly
      // and skip the branch/WO search entirely -- `pulls.list` by head branch
      // takes `data[0]` of up to 5 matches, so a branch name shared across forks
      // resolves to whichever GitHub happened to order first.
      let prNumber: number | null = input.prNumber ?? null;
      const woSearchCandidates: WoSearchCandidate[] = [];

      if (prNumber === null && input.headBranch) {
        const list = await octokit.pulls.list({
          owner: input.owner,
          repo: input.repo,
          head: `${input.owner}:${input.headBranch}`,
          state: 'all',
          per_page: 5,
        });
        prNumber = list.data[0]?.number ?? null;
      }

      // Head-branch recovery is the normal path (runs do not store headBranch).
      // That lookup must not skip WO discovery: sibling open PRs are the only
      // source for otherOpenPrsForWo. An explicit prNumber stays unique and
      // still skips the listing. Selection runs only when the head did not resolve.
      const resolvedByHeadBranch =
        input.prNumber == null && Boolean(input.headBranch) && prNumber !== null;
      let siblingLookupFailed = false;
      let preserveRateLimitBackoff = false;

      const loadWoSearchCandidates = async (): Promise<void> => {
        const woId = input.woId;
        if (!woId || woId === 'unknown') throw new Error('wo_pr_identity_required');
        const listing = await fetchAllOpenPullRequests(octokit, { ...input, strict: true });
        if (!listing.complete) throw new Error('wo_pr_listing_incomplete');
        const seen = new Map<number, string>();
        // Validate every row before filtering or admitting even an early match.
        for (const item of listing.pulls) {
          if (
            !item ||
            !Number.isSafeInteger(item.number) ||
            item.number <= 0 ||
            typeof item.title !== 'string' ||
            !(item.body === null || typeof item.body === 'string') ||
            item.state !== 'open' ||
            !item.head ||
            typeof item.head.ref !== 'string' ||
            !item.head.ref.trim() ||
            typeof item.html_url !== 'string' ||
            typeof item.head.sha !== 'string' ||
            !item.head.sha.trim()
          )
            throw new Error('wo_pr_listing_invalid');
          const identity = JSON.stringify([
            item.title,
            item.body,
            item.state,
            item.head.sha,
            item.head.ref,
            item.html_url,
          ]);
          if (seen.has(item.number) && seen.get(item.number) !== identity)
            throw new Error('wo_pr_listing_conflicting_duplicate');
          seen.set(item.number, identity);
        }
        const visited = new Set<number>();
        for (const item of listing.pulls) {
          if (visited.has(item.number)) continue;
          visited.add(item.number);
          if (!claimsExactWo(item.title, item.body, woId)) continue;
          const fetched = await octokit.pulls.get({
            owner: input.owner,
            repo: input.repo,
            pull_number: item.number,
          });
          if (
            fetched.data.number !== item.number ||
            typeof fetched.data.title !== 'string' ||
            !(fetched.data.body === null || typeof fetched.data.body === 'string') ||
            !['open', 'closed'].includes(fetched.data.state) ||
            !fetched.data.head ||
            typeof fetched.data.head.ref !== 'string' ||
            !fetched.data.head.ref.trim() ||
            typeof fetched.data.head.sha !== 'string' ||
            !fetched.data.head.sha.trim()
          )
            throw new Error('wo_pr_candidate_invalid');
          if (
            fetched.data.state !== 'open' ||
            !claimsExactWo(fetched.data.title, fetched.data.body, woId)
          )
            continue;
          const login = fetched.data.user?.login;
          woSearchCandidates.push({
            number: fetched.data.number,
            headRef: fetched.data.head.ref,
            author: typeof login === 'string' ? login : '',
            createdAt: fetched.data.created_at ?? '',
          });
        }
      };

      // 'unknown' is parseWoId's could-not-parse fallback, not a WO id --
      // searching for the literal word would return garbage matches.
      // Primary fallback (no PR yet) still throws into the outer catch.
      // Sibling discovery after a head-branch hit is best-effort: a listing or
      // pulls.get failure must not replace the resolved PR with lookup-failed.
      if (input.woId && input.woId !== 'unknown' && prNumber === null) {
        await loadWoSearchCandidates();
        const selected = selectWoSearchCandidate(woSearchCandidates);
        if (selected) {
          prNumber = selected.number;
        } else if (woSearchCandidates.length > 0) {
          rateLimitBackoffUntil = 0;
          rateLimitLastLoggedAt = 0;
          return {
            ...MISSING_EVIDENCE,
            otherOpenPrsForWo: otherOpenPrsForWo(woSearchCandidates, null),
          };
        }
      } else if (resolvedByHeadBranch && input.woId && input.woId !== 'unknown') {
        try {
          await loadWoSearchCandidates();
        } catch (error) {
          woSearchCandidates.length = 0;
          siblingLookupFailed = true;
          if (isGitHubRateLimitError(error)) {
            noteRateLimitBackoff(error, now(), logger, input);
            preserveRateLimitBackoff = true;
          } else {
            logger.warn(
              { err: error, input },
              'overseer.github_real_deps.sibling_pr_lookup_failed'
            );
          }
        }
      }

      if (prNumber === null) {
        rateLimitBackoffUntil = 0;
        rateLimitLastLoggedAt = 0;
        return MISSING_EVIDENCE;
      }

      let pr = await octokit.pulls.get({
        owner: input.owner,
        repo: input.repo,
        pull_number: prNumber,
      });
      const isHeld = (): boolean =>
        input.skipHeldMergeEvidence === true &&
        mergeHoldReason({
          draft: pr.data.draft,
          title: pr.data.title,
          labels: pullRequestLabelNames(pr.data.labels),
        }) !== null;

      // GitHub computes mergeable ASYNCHRONOUSLY: null means "still computing,
      // check back shortly" (per GitHub's own docs), NOT "unmergeable" -- that's
      // `false`. 12th canary defect (2026-08-26): CANARY-02's judge read
      // mergeable:null moments after checks went green and correctly verdicted
      // `observe` (refusing to guess) -- but nothing ever re-asked, so the PR
      // sat merge-ready-looking forever with no automatic recheck. Poll a few
      // times with short backoff before handing evidence to the judge, so the
      // judge sees GitHub's real answer instead of a transient "don't know yet".
      for (let attempt = 0; pr.data.mergeable === null && attempt < 3 && !isHeld(); attempt += 1) {
        await new Promise(resolve => setTimeout(resolve, 2000));
        pr = await octokit.pulls.get({
          owner: input.owner,
          repo: input.repo,
          pull_number: prNumber,
        });
      }

      const headSha = pr.data.head.sha;
      const held = isHeld();
      const ref = { owner: input.owner, repo: input.repo, ref: headSha };
      const latestCheckRuns = held
        ? []
        : latestAttemptPerCheck(await listEveryCheckRun(octokit, ref));
      const checks = summarizeChecks(latestCheckRuns);
      const checkRuns = latestCheckRuns.map(run => ({
        id: run.id,
        name: run.name,
        status: run.status,
        conclusion: run.conclusion,
        started_at: run.started_at,
        completed_at: run.completed_at,
        app: run.app,
      }));
      const commitStatuses = held ? undefined : await listEveryCommitStatus(octokit, ref);
      let changedFilePaths: string[] | undefined;
      if (input.includeChangedFiles && !held) {
        if (!octokit.pulls.listFiles) throw new Error('overseer_real_adapter_missing_list_files');
        changedFilePaths = [];
        for (let page = 1; page <= 3; page += 1) {
          const files = await octokit.pulls.listFiles({
            owner: input.owner,
            repo: input.repo,
            pull_number: prNumber,
            per_page: 100,
            page,
          });
          changedFilePaths.push(...files.data.map(file => file.filename));
          if (page === 3 && files.data.length === 100) {
            changedFilePaths = undefined;
            break;
          }
          if (files.data.length < 100) break;
        }
      }

      const state = pr.data.merged ? 'merged' : pr.data.state;

      const headRef = pr.data.head.ref;
      const author = pr.data.user?.login;
      const createdAt = pr.data.created_at;
      const evidence: PullRequestEvidence = {
        exists: true,
        state,
        checks,
        checkRuns,
        mergeable: pr.data.mergeable ?? null,
        pr: {
          owner: input.owner,
          repo: input.repo,
          number: pr.data.number,
          ...(typeof headRef === 'string' && headRef !== '' ? { headRef } : {}),
          ...(typeof author === 'string' && author !== '' ? { author } : {}),
          ...(typeof createdAt === 'string' && createdAt !== '' ? { createdAt } : {}),
        },
        otherOpenPrsForWo: siblingLookupFailed
          ? []
          : otherOpenPrsForWo(woSearchCandidates, pr.data.number),
        ...(siblingLookupFailed ? { otherOpenPrsForWoLookupFailed: true } : {}),
        prTitle: pr.data.title,
        filesChangedCount: pr.data.changed_files,
        // 16th canary defect (2026-08-26): diffStat was never populated
        // anywhere, so the second-opinion judge saw 'Diff stat:' blank and
        // -- reasonably -- HELD every merge as under-evidenced. GitHub's
        // pulls.get already returns the numbers; render the conventional
        // shortstat line.
        diffStat:
          typeof pr.data.changed_files === 'number'
            ? pr.data.changed_files +
              ' file(s) changed, ' +
              (pr.data.additions ?? 0) +
              ' insertion(s), ' +
              (pr.data.deletions ?? 0) +
              ' deletion(s)'
            : undefined,
        htmlUrl: pr.data.html_url,
        // Provenance anchor: GitHub's own view of the PR head, not run metadata.
        headSha,
        ...(commitStatuses !== undefined ? { commitStatuses } : {}),
        baseBranch: pr.data.base?.ref,
        mergeableState: pr.data.mergeable_state,
        changedFilePaths,
        labels: pullRequestLabelNames(pr.data.labels),
        ...(typeof pr.data.draft === 'boolean' ? { draft: pr.data.draft } : {}),
      };
      if (!preserveRateLimitBackoff) {
        rateLimitBackoffUntil = 0;
        rateLimitLastLoggedAt = 0;
      }
      return evidence;
    } catch (error) {
      const timestamp = now();
      if (isGitHubRateLimitError(error)) {
        noteRateLimitBackoff(error, timestamp, logger, input);
        return LOOKUP_FAILED_EVIDENCE;
      }
      // WO REST discovery failure never proves absence. Preserve the legacy
      // direct/head lookup handling below outside primary WO discovery.
      // 422 'cannot be searched' = the repo does not exist or this credential
      // (the App installation) has no access to it. PERMANENT for us: a repo
      // the App cannot read is a repo the Merge Manager could never act on.
      // 7th canary defect (2026-08-25): 102 legacy runs pointing at repos
      // outside the App's grant cycled forever as 'transient' failures.
      const status =
        typeof error === 'object' && error !== null && 'status' in error
          ? (error as { status?: number }).status
          : undefined;
      if (status === 422 && !requiresWoDiscovery) {
        logger.warn(
          { owner: input.owner, repo: input.repo, woId: input.woId },
          'overseer.github_real_deps.repo_unsearchable_permanent'
        );
        return MISSING_EVIDENCE;
      }
      logger.error({ err: error, input }, 'overseer.github_real_deps.find_pull_request_failed');
      return LOOKUP_FAILED_EVIDENCE;
    }
  };
}

/** Pages read per list before the read is declared incomplete (10 x 100 = 1000 items). */
const DRAFT_EVIDENCE_MAX_PAGES = 10;
const DRAFT_EVIDENCE_PAGE_SIZE = 100;

/**
 * WO-HARNESS-MERGE-GATES-01 Amendment 1: is the Overseer's latest APPROVED review at `headSha` one that
 * was submitted while the PR was a draft? Returns 'approval_given_while_draft' when it was,
 * 'pr_approval_state_unknown' when the timeline or the reviews could not be read COMPLETELY, else null.
 *
 * Both lists are read through EVERY page: the key event or the latest approval can sit on page 2 or
 * later, the bug class recorded for the reviews read above (fetchAllPullRequestReviews). A thrown page,
 * a missing method, a page ceiling reached with full pages, or an event or approval without a timestamp
 * is incomplete, and incomplete refuses.
 *
 * Draft state at a moment comes from the convert_to_draft and ready_for_review events in time order.
 * Before the first event the PR was in the OPPOSITE state of that event; with no events it was never a
 * draft. Tie rule: an approval whose submitted_at EQUALS an event's time counts as given while a draft.
 */
async function readCompletePullRequestTimeline(
  octokit: RealGitHubOctokitLike,
  input: { owner: string; repo: string; prNumber: number }
): Promise<PullRequestTimelineEvent[] | null> {
  const issues = octokit.issues;
  if (!issues?.listEventsForTimeline) return null;
  const events: PullRequestTimelineEvent[] = [];
  for (let page = 1; page <= DRAFT_EVIDENCE_MAX_PAGES; page += 1) {
    const batch = await issues.listEventsForTimeline({
      owner: input.owner,
      repo: input.repo,
      issue_number: input.prNumber,
      per_page: DRAFT_EVIDENCE_PAGE_SIZE,
      page,
    });
    const data = batch.data ?? [];
    events.push(...data);
    if (data.length < DRAFT_EVIDENCE_PAGE_SIZE) return events;
  }
  return null;
}

export async function approvalGivenWhileDraft(
  octokit: RealGitHubOctokitLike,
  input: {
    owner: string;
    repo: string;
    prNumber: number;
    headSha: string;
    reviewGateLogin?: string;
    operatorReview?: { readonly id: number; readonly userId: number };
  }
): Promise<'approval_given_while_draft' | 'pr_approval_state_unknown' | null> {
  // Called through their objects (never detached) so a real client method keeps its receiver.
  if (!octokit.pulls.listReviews) return 'pr_approval_state_unknown';
  const transitions: { atMs: number; toDraft: boolean }[] = [];
  let timeline: PullRequestTimelineEvent[] | null;
  try {
    timeline = await readCompletePullRequestTimeline(octokit, input);
  } catch {
    return 'pr_approval_state_unknown';
  }
  if (timeline === null) return 'pr_approval_state_unknown';
  for (const event of timeline) {
    if (event.event !== 'convert_to_draft' && event.event !== 'ready_for_review') continue;
    const atMs = Date.parse(event.created_at ?? '');
    if (!Number.isFinite(atMs)) return 'pr_approval_state_unknown';
    transitions.push({ atMs, toDraft: event.event === 'convert_to_draft' });
  }

  const gateLogin = (input.reviewGateLogin ?? resolveReviewGateLogin()).toLowerCase();
  let latestApprovalMs: number | null = null;
  const latestByReviewer = new Map<
    string,
    Awaited<ReturnType<NonNullable<RealGitHubOctokitLike['pulls']['listReviews']>>>['data'][number]
  >();
  let reviewsComplete = false;
  for (let page = 1; page <= DRAFT_EVIDENCE_MAX_PAGES; page += 1) {
    let data: Awaited<
      ReturnType<NonNullable<RealGitHubOctokitLike['pulls']['listReviews']>>
    >['data'];
    try {
      const batch = await octokit.pulls.listReviews?.({
        owner: input.owner,
        repo: input.repo,
        pull_number: input.prNumber,
        per_page: DRAFT_EVIDENCE_PAGE_SIZE,
        page,
      });
      if (!batch) return 'pr_approval_state_unknown';
      data = batch.data ?? [];
    } catch {
      return 'pr_approval_state_unknown';
    }
    for (const review of data) {
      if (
        input.operatorReview &&
        review.commit_id === input.headSha &&
        review.state !== 'COMMENTED' &&
        review.state !== 'PENDING'
      ) {
        const login = review.user?.login?.toLowerCase();
        if (!login || !review.id) return 'pr_approval_state_unknown';
        const at = Date.parse(review.submitted_at ?? '');
        if (!Number.isFinite(at)) return 'pr_approval_state_unknown';
        const current = latestByReviewer.get(login);
        const previousAt = current ? Date.parse(current.submitted_at ?? '') : -Infinity;
        if (at > previousAt || (at === previousAt && review.id > (current?.id ?? 0))) {
          latestByReviewer.set(login, review);
        }
      }
      if (review.state !== 'APPROVED' || review.commit_id !== input.headSha) continue;
      if ((review.user?.login ?? '').toLowerCase() !== gateLogin) continue;
      const atMs = Date.parse(review.submitted_at ?? '');
      if (!Number.isFinite(atMs)) return 'pr_approval_state_unknown';
      if (latestApprovalMs === null || atMs > latestApprovalMs) latestApprovalMs = atMs;
    }
    if (data.length < DRAFT_EVIDENCE_PAGE_SIZE) {
      reviewsComplete = true;
      break;
    }
  }
  if (!reviewsComplete) return 'pr_approval_state_unknown';
  if (input.operatorReview) {
    const trusted = latestByReviewer.get(gateLogin);
    if (
      trusted?.id !== input.operatorReview.id ||
      trusted.user?.id !== input.operatorReview.userId ||
      trusted.user.type !== 'Bot' ||
      trusted.state !== 'APPROVED' ||
      [...latestByReviewer.values()].some(review => review.state === 'CHANGES_REQUESTED')
    )
      return 'pr_approval_state_unknown';
  }
  // No Overseer approval at this head: nothing to void (the approval requirement is checked elsewhere).
  if (latestApprovalMs === null) return null;

  transitions.sort((a, b) => a.atMs - b.atMs);
  // Tie rule: an event at exactly the approval time makes it a draft-era approval.
  if (transitions.some(t => t.atMs === latestApprovalMs)) return 'approval_given_while_draft';
  let draft = transitions.length > 0 ? !transitions[0].toDraft : false;
  for (const t of transitions) {
    if (t.atMs >= latestApprovalMs) break;
    draft = t.toDraft;
  }
  return draft ? 'approval_given_while_draft' : null;
}

/**
 * Read GitHub's answer to GET /repos/{owner}/{repo}/branches/{branch}. Null only when it says, for this
 * branch, that protection is on. A billing lapse switches protection off on private repos while pull
 * requests still merge (2026-12-22, bdc-xo#7725), so anything else is a hold. Only `protected` counts:
 * `protection.enabled` covers classic protection alone and reads false on a branch guarded by rulesets.
 */
function baseProtectionHold(
  data: unknown,
  base: string
): 'base_protection_off' | 'base_protection_unknown' | null {
  const branch = data as { name?: unknown; protected?: unknown } | null;
  if (branch?.name !== base) return 'base_protection_unknown';
  if (branch.protected === false) return 'base_protection_off';
  return branch.protected === true ? null : 'base_protection_unknown';
}

async function readBaseProtectionHold(
  octokit: RealGitHubOctokitLike,
  owner: string,
  repo: string,
  base: string | undefined
): Promise<'base_protection_off' | 'base_protection_unknown' | null> {
  if (!octokit.request || !base) return 'base_protection_unknown';
  try {
    const { data } = await octokit.request('GET /repos/{owner}/{repo}/branches/{branch}', {
      owner,
      repo,
      branch: base,
    });
    return baseProtectionHold(data, base);
  } catch {
    return 'base_protection_unknown';
  }
}

/**
 * Real mergePullRequest for the GitHubClientDeps / merge-manager composition.
 *
 * NOTE: this deliberately calls octokit.pulls.merge directly rather than
 * routing through adapters/github-qualified-merge.ts's
 * createGitHubQualifiedMergeAdapter(). That adapter's attemptMerge() takes a
 * QualifiedMergeAdapterRequestV2 -- a permit/proposal/execution/digest-signed
 * request assembled only by the actions/merge-ready.ts assessor flow (a
 * separate, older merge path). merge-manager.ts's own doc comment says it
 * "deliberately does not call the legacy merge-ready assessment path"; wiring
 * this GitHubClientDeps.mergePullRequest through that adapter would require
 * fabricating permit_id/proposal_id/digest fields that mean something real
 * only in that other flow. This function instead composes the qualified
 * merge adapter's httpStatus-based error classification (409/422 =
 * rejected, other transport errors = ambiguous) directly against the plain
 * PR-ref input merge-manager.ts already provides.
 */
export function createRealMergePullRequest(
  octokit: RealGitHubOctokitLike
): (
  input: GitHubPullRequestMergeInput
) => Promise<{ merged: boolean; message?: string; sha?: string; mergeSha?: string }> {
  return async (
    input: GitHubPullRequestMergeInput
  ): Promise<{ merged: boolean; message?: string; sha?: string; mergeSha?: string }> => {
    const pr = await octokit.pulls.get({
      owner: input.owner,
      repo: input.repo,
      pull_number: input.number,
    });
    const seenHead = pr.data.head.sha;
    if (seenHead !== input.expectedHeadSha) {
      return { merged: false, message: `head_moved:${seenHead}` };
    }
    // The last check before GitHub's merge API, for EVERY caller (merge manager, merge coordinator, any
    // future path), on the fresh pulls.get response: a hold label added after the evidence was assembled
    // still stops the merge, and a response without labels or without the draft field is refused, never
    // assumed clean (WO-HARNESS-MERGE-GATES-01).
    const holdReason = mergeHoldReason(
      {
        labels: pr.data.labels === undefined ? undefined : pullRequestLabelNames(pr.data.labels),
        draft: pr.data.draft,
        title: pr.data.title,
      },
      { failClosed: true }
    );
    if (holdReason) return { merged: false, message: holdReason };
    // An Overseer approval given while the PR was a draft is VOID (Amendment 1): a review queued before a
    // PR was drafted could still land on the draft (comicstoreos-provisioner PR 112, 2026-11-13), and that
    // approval would otherwise merge the PR the moment it is marked ready. Every page is read; a failed
    // or partial read refuses (pr_approval_state_unknown), never assumed clean.
    const voidReason = await approvalGivenWhileDraft(octokit, {
      owner: input.owner,
      repo: input.repo,
      prNumber: input.number,
      headSha: input.expectedHeadSha,
      ...(input.operatorReviewGate
        ? {
            reviewGateLogin: input.operatorReviewGate.login,
            operatorReview: input.operatorReviewGate,
          }
        : {}),
    });
    if (voidReason) return { merged: false, message: voidReason };
    if (input.expectedBase) {
      if (
        !(await input.operatorStillAuthorized?.()) ||
        !octokit.request ||
        !input.operatorGovernanceRevision ||
        !input.operatorVerifyFinalGate
      ) {
        return { merged: false, message: 'operator_authorization_changed' };
      }
      const [freshResult, branchResult, governanceResult] = await Promise.all([
        octokit.pulls.get({
          owner: input.owner,
          repo: input.repo,
          pull_number: input.number,
        }),
        octokit.request('GET /repos/{owner}/{repo}/branches/{branch}', {
          owner: input.owner,
          repo: input.repo,
          branch: input.expectedBase.ref,
        }),
        octokit.request('GET /repos/{owner}/{repo}/branches/{branch}', {
          owner: 'thinmansoftware',
          repo: 'bdc-xo',
          branch: 'main',
        }),
      ]);
      const fresh = freshResult.data;
      const branch = branchResult.data as { name?: unknown; commit?: { sha?: unknown } } | null;
      const governance = governanceResult.data as typeof branch;
      if (
        fresh.number !== input.number ||
        fresh.head.sha !== input.expectedHeadSha ||
        fresh.base?.ref !== input.expectedBase.ref ||
        fresh.base.repo?.full_name?.toLowerCase() !==
          `${input.owner}/${input.repo}`.toLowerCase() ||
        branch?.name !== input.expectedBase.ref ||
        branch.commit?.sha !== input.expectedBase.sha ||
        governance?.name !== 'main' ||
        governance.commit?.sha !== input.operatorGovernanceRevision ||
        fresh.state !== 'open' ||
        fresh.mergeable_state !== 'clean' ||
        fresh.auto_merge !== null
      ) {
        return { merged: false, message: 'operator_target_drift' };
      }
      const protectionHold = baseProtectionHold(branchResult.data, input.expectedBase.ref);
      if (protectionHold) return { merged: false, message: protectionHold };
      const finalHold = mergeHoldReason(
        {
          labels: fresh.labels === undefined ? undefined : pullRequestLabelNames(fresh.labels),
          draft: fresh.draft,
          title: fresh.title,
        },
        { failClosed: true }
      );
      if (finalHold) return { merged: false, message: finalHold };
      const gate = await input.operatorVerifyFinalGate();
      if (!gate.ok) return { merged: false, message: gate.reason };
      if (!(Date.now() < (input.operatorAuthorizationExpiresAt ?? 0))) {
        return { merged: false, message: 'operator_authorization_changed' };
      }
    } else {
      // Read last, right before the merge, so protection that went off since the evidence was
      // assembled still stops it. The operator path above reads the same field in its own final read.
      const protectionHold = await readBaseProtectionHold(
        octokit,
        input.owner,
        input.repo,
        pr.data.base?.ref
      );
      if (protectionHold) return { merged: false, message: protectionHold };
    }
    try {
      const mergeInput = {
        owner: input.owner,
        repo: input.repo,
        pull_number: input.number,
        sha: input.expectedHeadSha,
        merge_method: 'squash' as const,
      };
      // A manual effect has no automatic retry even on an ambiguous transport failure.
      const response = await octokit.pulls.merge(mergeInput);
      if (!response.data.merged) {
        return { merged: false, message: 'github_merge_not_merged' };
      }
      return {
        merged: true,
        message: input.commitTitle,
        ...(response.data.sha ? { sha: response.data.sha, mergeSha: response.data.sha } : {}),
      };
    } catch (error) {
      const status =
        typeof error === 'object' && error !== null && 'status' in error
          ? (error as { status?: number }).status
          : undefined;
      if (status === 405) {
        const apiMessage =
          typeof error === 'object' &&
          error !== null &&
          'message' in error &&
          typeof (error as { message: unknown }).message === 'string' &&
          (error as { message: string }).message.trim() !== ''
            ? (error as { message: string }).message
            : 'github_merge_rejected_405';
        return { merged: false, message: apiMessage };
      }
      if (status === 409 || status === 422) {
        return { merged: false, message: `github_merge_rejected_${status}` };
      }
      return { merged: false, message: 'github_merge_transport_ambiguous' };
    }
  };
}

/**
 * Real approvePullRequest: submits an APPROVE review via octokit.pulls.createReview.
 *
 * This is the capability the App identity unlocks -- GitHub forbids a user from
 * approving their own PR, and John is the only human in the org, so only a second
 * identity (thinman-overseer[bot]) can record a required-review approval.
 *
 * Self-approval is still rejected by GitHub regardless of identity (an App cannot
 * approve a PR it authored). GitHub returns 422 with a body message containing
 * "own pull request"; we surface that as a stable, usable code
 * ('github_review_self_approval_rejected') rather than letting a raw Octokit
 * error escape -- mirroring createRealMergePullRequest's httpStatus classification.
 */
export function createRealApprovePullRequest(
  octokit: RealGitHubOctokitLike
): (
  input: PullRequestRef & { expectedHeadSha?: string }
) => Promise<{ approved: boolean; message?: string }> {
  const submit = createRealSubmitPullRequestReview(octokit);
  return async (
    input: PullRequestRef & { expectedHeadSha?: string }
  ): Promise<{ approved: boolean; message?: string }> => {
    // Prefer the reviewed SHA when the caller supplied it so the review
    // cannot bind to a later unreviewed head. Compatibility callers that
    // still pass only PullRequestRef keep the live-head fetch.
    let commitId: string;
    if (input.expectedHeadSha) {
      commitId = input.expectedHeadSha;
    } else {
      try {
        const pr = await octokit.pulls.get({
          owner: input.owner,
          repo: input.repo,
          pull_number: input.number,
        });
        commitId = pr.data.head.sha;
      } catch {
        return { approved: false, message: 'github_review_head_lookup_failed' };
      }
    }
    const result = await submit({ ...input, event: 'APPROVE', commitId });
    return result.message === undefined
      ? { approved: result.submitted }
      : { approved: result.submitted, message: result.message };
  };
}

/** Review events the Overseer App may submit. */
/**
 * COMMENT (added for #775) is the NON-APPROVING, non-rejecting event. It is
 * used when the reviewer cannot form a verdict at all -- the required
 * status-check contexts could not be read after the configured attempt bound --
 * so the PR carries a visible statement of why it is blocked without either
 * approving it or claiming a code finding that was never made.
 */
export type OverseerReviewEvent = 'APPROVE' | 'REQUEST_CHANGES' | 'COMMENT';

export interface SubmitPullRequestReviewInput extends PullRequestRef {
  event: OverseerReviewEvent;
  /** Evidence body. REQUIRED and non-empty for REQUEST_CHANGES. */
  body?: string;
  /**
   * REQUIRED. The exact commit the reviewer evaluated. Passed through to
   * GitHub as `commit_id` so the review binds to that commit specifically,
   * not to the PR's head at the moment the API call happens to run.
   */
  commitId: string;
}

export interface SubmitPullRequestReviewResult {
  submitted: boolean;
  message?: string;
  review?: {
    id: number;
    url: string;
    commitSha: string;
    state: string;
  };
}

/**
 * General review submission for the Overseer App identity
 * (WO-HARNESS-OVERSEER-REVIEW-ROUTE-01, XO decision 1 of 2026-08-17).
 *
 * Supports APPROVE and REQUEST_CHANGES -- both are available to a GitHub App
 * installation token holding `pull_requests: write`. A reviewer that cannot
 * reject is not a reviewer, so the non-approving path is a first-class
 * capability rather than a fail-closed-only stub.
 *
 * REQUEST_CHANGES requires a non-empty body: GitHub rejects a changes-requested
 * review with no explanation, and an empty rejection carries no evidence for
 * the author. That precondition is enforced locally, before any network call,
 * and returns the stable code 'github_review_missing_evidence_body'.
 *
 * Error classification mirrors createRealMergePullRequest's httpStatus
 * approach so callers get stable codes instead of raw Octokit errors.
 */
export function createRealSubmitPullRequestReview(
  octokit: RealGitHubOctokitLike
): (input: SubmitPullRequestReviewInput) => Promise<SubmitPullRequestReviewResult> {
  return async (input: SubmitPullRequestReviewInput): Promise<SubmitPullRequestReviewResult> => {
    if (!octokit.pulls.createReview) {
      throw new Error('overseer_real_adapter_missing_review_api');
    }
    const body = input.body?.trim() ?? '';
    // A COMMENT with no body says nothing at all, so it carries the same
    // non-empty precondition as REQUEST_CHANGES.
    if (input.event !== 'APPROVE' && body.length === 0) {
      return { submitted: false, message: 'github_review_missing_evidence_body' };
    }
    const expectedState =
      input.event === 'APPROVE'
        ? 'APPROVED'
        : input.event === 'COMMENT'
          ? 'COMMENTED'
          : 'CHANGES_REQUESTED';
    try {
      const response = await octokit.pulls.createReview({
        owner: input.owner,
        repo: input.repo,
        pull_number: input.number,
        event: input.event,
        commit_id: input.commitId,
        ...(body.length > 0 ? { body } : {}),
      });
      if (response.data.state !== expectedState) {
        return {
          submitted: false,
          message: `github_review_unexpected_state_${response.data.state}`,
        };
      }
      const data = response.data as typeof response.data & {
        id?: number;
        html_url?: string;
        commit_id?: string;
      };
      if (
        typeof data.id !== 'number' ||
        typeof data.html_url !== 'string' ||
        typeof data.commit_id !== 'string'
      ) {
        // Compatibility for injected/non-Octokit adapters. The governed submit
        // path still refuses to qualify an approval when this identity is absent.
        return { submitted: true };
      }
      return {
        submitted: true,
        review: {
          id: data.id,
          url: data.html_url,
          commitSha: data.commit_id,
          state: data.state,
        },
      };
    } catch (error) {
      const status =
        typeof error === 'object' && error !== null && 'status' in error
          ? (error as { status?: number }).status
          : undefined;
      const messageValue =
        typeof error === 'object' && error !== null && 'message' in error
          ? (error as { message?: unknown }).message
          : undefined;
      const rawMessage = typeof messageValue === 'string' ? messageValue : '';
      if (status === 422 && /own pull request/i.test(rawMessage)) {
        return { submitted: false, message: 'github_review_self_approval_rejected' };
      }
      if (status === 422) {
        return { submitted: false, message: 'github_review_unprocessable' };
      }
      // A rate-limit answer, or the local pool gate refusing before any
      // request left, means no review was created. Rethrow it so the submit
      // path defers the item instead of retiring it as transport-ambiguous
      // (WO-HARNESS-OVERSEER-REVIEW-TRIGGER-01).
      if (classifyRateLimitError(error)) throw error;
      return { submitted: false, message: 'github_review_transport_ambiguous' };
    }
  };
}

/** Env var naming the Review Gate identity whose approval a candidate requires. */
export const DISCOVERY_REVIEW_GATE_LOGIN_ENV = 'MERGE_MANAGER_REVIEW_GATE_LOGIN' as const;

/** The Overseer App identity. Same default the Merge Manager's Review Gate uses. */
export const DEFAULT_REVIEW_GATE_LOGIN = 'thinman-overseer[bot]' as const;

export function resolveReviewGateLogin(
  raw: string | undefined = process.env[DISCOVERY_REVIEW_GATE_LOGIN_ENV]
): string {
  const trimmed = (raw ?? '').trim();
  return trimmed === '' ? DEFAULT_REVIEW_GATE_LOGIN : trimmed;
}

/** One review as the derivation reads it. `commitId` is the head it was left on. */
export interface ReviewForDecision {
  readonly login: string;
  readonly state: string;
  readonly commitId?: string;
}

export interface DeriveReviewDecisionOptions {
  /** Current PR head. An approval on any other commit does not count. */
  readonly headSha?: string;
  /** Identity that must be among the approvers. Defaults to the env/Overseer bot. */
  readonly reviewGateLogin?: string;
  /**
   * True when the caller could not prove it read EVERY review (a page was
   * dropped, the listing threw). An incomplete set can hide a later
   * CHANGES_REQUESTED, so it can never yield APPROVED.
   */
  readonly reviewsIncomplete?: boolean;
}

/**
 * Derive a PR's review decision CONSERVATIVELY from its individual reviews.
 *
 * THE DEFECT THIS CLOSES (Overseer review of d62d6dd5, [major])
 * ------------------------------------------------------------
 * The previous derivation returned APPROVED whenever any one reviewer's latest
 * state was APPROVED. That is not what GitHub's aggregate `reviewDecision`
 * means, and every gap between the two is in the PERMISSIVE direction -- it
 * admits PRs GitHub still considers review-required:
 *
 *  - REQUIRED APPROVAL COUNT. A branch requiring two approvals reads APPROVED
 *    off one. REST reviews cannot see the requirement at all.
 *  - CODE OWNERS. An approval from someone who owns none of the touched paths
 *    does not satisfy a CODEOWNERS rule, but looked identical here.
 *  - STALE COMMIT. An approval carries the `commit_id` it was left on. After a
 *    push it is stale and GitHub drops it from the aggregate (with dismiss-stale
 *    enabled), yet it still read as APPROVED -- authorizing a merge of code no
 *    one reviewed. This is the sharpest one: it turns discovery into a path
 *    around the Review Gate's own exact-head check.
 *  - PAGINATION. `per_page: 100` unpaginated. Review 101 -- typically the LATEST,
 *    which on a busy PR is where a CHANGES_REQUESTED lands -- was invisible.
 *
 * Since REST cannot answer the first two at all, this derivation does not
 * pretend to reconstruct GitHub's aggregate. It substitutes a STRICTER
 * predicate that the merge path already requires downstream, and only ever
 * errs toward not-approved:
 *
 *   (a) every review is read (see `reviewsIncomplete`),
 *   (b) an APPROVED counts only when its `commitId` equals the current head,
 *   (c) any standing CHANGES_REQUESTED blocks outright,
 *   (d) the Review Gate identity must be among the surviving approvers.
 *
 * (d) is what makes the strictness sound: the Merge Manager's `mergePreconditionMiss`
 * already refuses to merge without an exact-head APPROVED from that identity, so
 * requiring it at discovery admits nothing the merge path would not, and drops
 * PRs it would have refused later anyway. Where this is stricter than GitHub's
 * aggregate the cost is a PR that waits; where it is looser the cost is a wrong
 * merge. Prefer waiting. `createRealListOpenPullRequests` prefers GitHub's real
 * aggregate over this whenever a GraphQL client is available.
 *
 * Returns 'CHANGES_REQUESTED', 'APPROVED', or null. Null means "no decision
 * established" and is never treated as approval by the caller.
 */
export function deriveReviewDecision(
  reviews: readonly ReviewForDecision[],
  options: DeriveReviewDecisionOptions = {}
): string | null {
  const latestByReviewer = new Map<string, ReviewForDecision>();
  for (const review of reviews) {
    const state = review.state.toUpperCase();
    // COMMENTED and PENDING never replace a reviewer's standing verdict --
    // that is GitHub's own rule, and collapsing them would silently clear a
    // CHANGES_REQUESTED when the same reviewer later left a plain comment.
    if (state !== 'APPROVED' && state !== 'CHANGES_REQUESTED' && state !== 'DISMISSED') continue;
    latestByReviewer.set(review.login.toLowerCase(), { ...review, state });
  }

  const latest = [...latestByReviewer.values()];

  // A standing objection blocks even on an incomplete read: seeing one is
  // proof, unlike not seeing one.
  if (latest.some(review => review.state === 'CHANGES_REQUESTED')) return 'CHANGES_REQUESTED';

  // Beyond here we would be asserting the ABSENCE of an objection, which an
  // incomplete listing cannot support. Unknown is not approved.
  if (options.reviewsIncomplete) return null;

  // Without a head to compare against, staleness is unknowable -- and an
  // approval that cannot be proven current is not proven at all.
  const headSha = options.headSha;
  if (!headSha) return null;

  const gateLogin = (options.reviewGateLogin ?? resolveReviewGateLogin()).toLowerCase();
  const approvedOnHead = latest.filter(
    review => review.state === 'APPROVED' && review.commitId === headSha
  );
  if (approvedOnHead.length === 0) return null;
  if (!approvedOnHead.some(review => review.login.toLowerCase() === gateLogin)) return null;
  return 'APPROVED';
}

/** Exact title/body token claim, using Cauldron's exclusion-heading semantics.
 * Kept here to avoid an overseer -> smart-cauldron -> overseer package cycle.
 */
function claimsExactWo(title: string, body: string | null | undefined, woId: string): boolean {
  const exclusion =
    /^\s{0,3}#{1,6}\s*(files?\s+)?(explicitly\s+)?(out\s+of\s+scope|not\s+in\s+scope|explicitly\s+excluded)\b/i;
  const matches = (text: string): boolean => {
    let excluded = false;
    const kept: string[] = [];
    for (const line of text.split('\n')) {
      if (exclusion.test(line)) {
        excluded = true;
        continue;
      }
      if (excluded && /^\s{0,3}#{1,6}\s+\S/.test(line)) excluded = false;
      if (!excluded) kept.push(line);
    }
    const hay = kept.join('\n').toLowerCase();
    const needle = woId.toLowerCase();
    for (let from = 0; needle && from <= hay.length; ) {
      const index = hay.indexOf(needle, from);
      if (index < 0) return false;
      const before = hay[index - 1];
      const after = hay[index + needle.length];
      if ((!before || /[^a-z0-9-]/.test(before)) && (!after || /[^a-z0-9-]/.test(after)))
        return true;
      from = index + 1;
    }
    return false;
  };
  return matches(title) || matches(body ?? '');
}

/** Pull a WO id out of a PR title or body, so evidence lookup can search by it. */
export function extractWoId(title: string, body: string | null | undefined): string | undefined {
  const match = /\bWO-[A-Z0-9][A-Z0-9-]*\b/.exec(`${title}\n${body ?? ''}`);
  return match?.[0];
}

/** Hard ceiling on review pages read per PR, so one pathological PR cannot spin the tick. */
const MAX_REVIEW_PAGES = 10;
const REVIEW_PAGE_SIZE = 100;

const ISSUE_COMMENT_PAGE_SIZE = 100;

interface GraphQLReviewDecisionNode {
  number?: number;
  reviewDecision?: string | null;
}

/** Why GitHub's aggregate review decision was not usable for a sweep. */
export type ReviewDecisionUnavailableReason =
  | 'graphql_client_absent'
  | 'graphql_error'
  | 'graphql_empty_response';

export interface ReviewDecisionLookup {
  /**
   * GitHub's aggregate decision per PR number. Populated for every PR whose
   * batch succeeded; a PR missing from this map falls back to the conservative
   * REST derivation. Partial by design -- one failed batch no longer empties
   * the answers the other batches did obtain.
   */
  readonly decisions: Map<number, string | null>;
  /**
   * Set when at least one batch could not be read, so the PRs in THAT batch
   * fall back to the conservative REST derivation. Null on a clean read. Named
   * rather than boolean so the operator log says WHY. When several batches fail
   * for different reasons this reports the first, with the counts below giving
   * the shape.
   */
  readonly unavailableReason: ReviewDecisionUnavailableReason | null;
  /** Error class (constructor name) when `unavailableReason` is 'graphql_error'. */
  readonly errorClass?: string;
  /** GraphQL requests issued for this sweep -- one per batch. */
  readonly batchCount: number;
  /** How many of those batches failed and fell back to REST. */
  readonly failedBatchCount: number;
  /** PR numbers whose batch failed, so the caller can count the degradation. */
  readonly fallbackPrNumbers: readonly number[];
}

/**
 * PRs per GraphQL request.
 *
 * One aliased field per PR in a single unbounded request was the bug (Overseer
 * review of 8ada980c): GitHub costs a query by node count and complexity, so a
 * large alias set is rejected WHOLESALE. With the open-PR listing now paginating
 * to 1000, one bad request could dump every PR in the tick onto the sequential
 * REST path -- up to 1000 round trips, each itself paginated. 50 keeps each
 * query comfortably inside GitHub's limits and bounds the blast radius of any
 * single failure to the PRs in that batch.
 */
const REVIEW_DECISION_BATCH_SIZE = 50;

/**
 * Read GitHub's OWN aggregate `reviewDecision` for the listed PRs.
 *
 * This is the authoritative answer and is preferred over any local derivation,
 * because it is the only source that accounts for required approval COUNTS and
 * CODEOWNERS rules -- neither of which appears anywhere in the REST reviews
 * listing, and both of which the REST derivation was silently ignoring.
 *
 * A PR whose batch fails is simply ABSENT from the decision map, which sends it
 * to the conservative REST derivation -- never to an assumed approval. That
 * fallback is safe, but it is also STRICTER than GitHub's own answer, so it can
 * quietly hold PRs GitHub considers approved (an expired token alone would do
 * it). `unavailableReason` and the per-batch counts therefore travel back to the
 * caller, which logs them once per tick and counts the affected PRs in the
 * heartbeat. A silent degradation to a stricter gate is exactly the kind of
 * invisible stall #758 exists to end.
 *
 * BATCHED at REVIEW_DECISION_BATCH_SIZE. Failures are isolated per batch: the
 * PRs in a rejected request fall back, and every other batch keeps its answers.
 */
export async function fetchReviewDecisions(
  octokit: RealGitHubOctokitLike,
  input: { owner: string; repo: string; prNumbers: readonly number[] }
): Promise<ReviewDecisionLookup> {
  const decisions = new Map<number, string | null>();
  // Nothing to ask about is not a degradation -- there is nothing to fall back for.
  if (input.prNumbers.length === 0) {
    return {
      decisions,
      unavailableReason: null,
      batchCount: 0,
      failedBatchCount: 0,
      fallbackPrNumbers: [],
    };
  }
  if (!octokit.graphql) {
    return {
      decisions,
      unavailableReason: 'graphql_client_absent',
      batchCount: 0,
      failedBatchCount: 0,
      fallbackPrNumbers: [...input.prNumbers],
    };
  }

  const batches: number[][] = [];
  for (let start = 0; start < input.prNumbers.length; start += REVIEW_DECISION_BATCH_SIZE) {
    batches.push([...input.prNumbers.slice(start, start + REVIEW_DECISION_BATCH_SIZE)]);
  }

  let unavailableReason: ReviewDecisionUnavailableReason | null = null;
  let errorClass: string | undefined;
  let failedBatchCount = 0;
  const fallbackPrNumbers: number[] = [];

  for (const batch of batches) {
    // One aliased field per PR: GraphQL has no "pullRequests(numbers:)" filter,
    // so aliasing is how a batch is requested in a single round trip.
    const fields = batch
      .map(number => `  pr${number}: pullRequest(number: ${number}) { number reviewDecision }`)
      .join('\n');
    const query = `query($owner: String!, $repo: String!) {\n  repository(owner: $owner, name: $repo) {\n${fields}\n  }\n}`;

    try {
      // Invoked through `octokit` so a real client method keeps its receiver.
      const response = (await octokit.graphql?.(query, {
        owner: input.owner,
        repo: input.repo,
      })) as { repository?: Record<string, GraphQLReviewDecisionNode | null> } | null;
      const repository = response?.repository;
      if (!repository) {
        // This batch answered nothing usable. Only ITS PRs fall back.
        failedBatchCount += 1;
        fallbackPrNumbers.push(...batch);
        unavailableReason ??= 'graphql_empty_response';
        continue;
      }
      for (const node of Object.values(repository)) {
        if (!node || typeof node.number !== 'number') continue;
        decisions.set(node.number, node.reviewDecision ?? null);
      }
      // A batch that answered, but omitted PRs we asked about, leaves those PRs
      // absent from the map -- which is exactly the fallback signal. Count them
      // so a partially-answering batch is not reported as a clean read.
      const missing = batch.filter(number => !decisions.has(number));
      if (missing.length > 0) {
        fallbackPrNumbers.push(...missing);
        unavailableReason ??= 'graphql_empty_response';
      }
    } catch (error) {
      // A GraphQL failure must not admit anything, and must not discard the
      // batches that DID succeed: only this batch's PRs fall back.
      failedBatchCount += 1;
      fallbackPrNumbers.push(...batch);
      unavailableReason ??= 'graphql_error';
      errorClass ??= error instanceof Error ? error.constructor.name : typeof error;
    }
  }

  return {
    decisions,
    unavailableReason,
    ...(errorClass === undefined ? {} : { errorClass }),
    batchCount: batches.length,
    failedBatchCount,
    fallbackPrNumbers,
  };
}

/**
 * Read EVERY review on a PR, following pages.
 *
 * `per_page: 100` unpaginated was the bug: review 101 is invisible, and on a
 * busy PR the latest review -- where a late CHANGES_REQUESTED lands -- is
 * exactly the one past the first page. `complete` reports whether the whole set
 * was actually read; the derivation refuses to return APPROVED when it was not,
 * because asserting the absence of an objection requires having looked
 * everywhere it could be.
 */
export async function fetchAllPullRequestReviews(
  octokit: RealGitHubOctokitLike,
  input: { owner: string; repo: string; prNumber: number }
): Promise<{ reviews: ReviewForDecision[]; complete: boolean }> {
  if (!octokit.pulls.listReviews) return { reviews: [], complete: false };
  // Called through `octokit.pulls` rather than detached, so a real client method
  // keeps its receiver.
  const listReviews: NonNullable<RealGitHubOctokitLike['pulls']['listReviews']> = args =>
    octokit.pulls.listReviews?.(args) ?? Promise.resolve({ data: [] });

  const reviews: ReviewForDecision[] = [];
  for (let page = 1; page <= MAX_REVIEW_PAGES; page += 1) {
    let batch: Awaited<ReturnType<typeof listReviews>>;
    try {
      batch = await listReviews({
        owner: input.owner,
        repo: input.repo,
        pull_number: input.prNumber,
        per_page: REVIEW_PAGE_SIZE,
        page,
      });
    } catch {
      // A dropped page means an unread review may exist. Return what we have,
      // flagged incomplete, so the derivation cannot conclude APPROVED.
      return { reviews, complete: false };
    }

    const data = batch.data ?? [];
    for (const review of data) {
      reviews.push({
        login: review.user?.login ?? '',
        state: review.state,
        commitId: review.commit_id,
      });
    }
    // A short page is the last page.
    if (data.length < REVIEW_PAGE_SIZE) return { reviews, complete: true };
  }
  // Hit the page ceiling with full pages throughout: more may remain unread.
  return { reviews, complete: false };
}

/**
 * Most files the compare API returns in one response
 * (https://docs.github.com/en/rest/commits/commits#compare-two-commits).
 */
export const COMPARE_FILE_LIMIT = 300;

/** Longest earlier-review body carried into a re-review prompt (bdc-xo #7347). */
export const PRIOR_REVIEW_BODY_MAX_CHARS = 8000;

/**
 * bdc-xo #7347: the reviewer's own latest APPROVED or CHANGES_REQUESTED review of this PR at a
 * head other than `headSha`, with the files changed between that head and `headSha`. Returns
 * null when there is none. Throws when GitHub cannot be read; the evaluator then treats the
 * pass as a first review.
 */
export async function fetchPriorReviewerReview(
  octokit: RealGitHubOctokitLike,
  input: { owner: string; repo: string; prNumber: number; headSha: string; reviewerLogin: string }
): Promise<{
  head_sha: string;
  summary: string;
  changed_files: string[];
  changed_lines?: Record<string, [number, number][]>;
  history_rewritten?: boolean;
  changes_incomplete?: boolean;
} | null> {
  if (!octokit.pulls.listReviews || !octokit.repos?.compareCommits) return null;
  let latest: { commit_id: string; body: string } | null = null;
  for (let page = 1; page <= MAX_REVIEW_PAGES; page += 1) {
    const batch = await octokit.pulls.listReviews({
      owner: input.owner,
      repo: input.repo,
      pull_number: input.prNumber,
      per_page: REVIEW_PAGE_SIZE,
      page,
    });
    const data = batch.data ?? [];
    for (const review of data) {
      if (
        review.user?.login === input.reviewerLogin &&
        (review.state === 'APPROVED' ||
          review.state === 'CHANGES_REQUESTED' ||
          review.state === 'DISMISSED') &&
        review.commit_id &&
        review.commit_id !== input.headSha
      ) {
        latest = { commit_id: review.commit_id, body: review.body ?? '' };
      }
    }
    if (data.length < REVIEW_PAGE_SIZE) break;
  }
  if (!latest) return null;
  const compare = await octokit.repos.compareCommits({
    owner: input.owner,
    repo: input.repo,
    base: latest.commit_id,
    head: input.headSha,
  });
  const body = latest.body.trim();
  const summary =
    body.length > PRIOR_REVIEW_BODY_MAX_CHARS
      ? `${body.slice(0, PRIOR_REVIEW_BODY_MAX_CHARS)}\n[earlier review truncated]`
      : body || '(no findings text)';
  // GitHub compares from the merge base. Only when the new head descends from the earlier head
  // (status "ahead") is its file list the change since that head; otherwise (force-push back,
  // rebase, reset) the history was rewritten and nothing is narrowed.
  if (compare.data.status !== 'ahead') {
    return { head_sha: latest.commit_id, summary, changed_files: [], history_rewritten: true };
  }
  // The compare API returns at most COMPARE_FILE_LIMIT files and no total, so a full page may be
  // cut off. An incomplete list never narrows anything (Overseer, PR 1669).
  const files = compare.data.files;
  if (!Array.isArray(files) || files.length >= COMPARE_FILE_LIMIT) {
    return { head_sha: latest.commit_id, summary, changed_files: [], changes_incomplete: true };
  }
  const changed = new Set<string>();
  const changedLines: Record<string, [number, number][]> = {};
  for (const file of files) {
    changed.add(file.filename);
    if (file.previous_filename) changed.add(file.previous_filename);
    const ranges = file.patch ? patchNewSideRanges(file.patch) : null;
    if (ranges) changedLines[file.filename] = ranges;
  }
  return {
    head_sha: latest.commit_id,
    summary,
    changed_files: [...changed].sort(),
    changed_lines: changedLines,
  };
}

/**
 * New-side line ranges of the added lines in a unified-diff patch, inclusive and merged. Context
 * lines are not changes. A deletion counts the line that now follows it, so a finding next to a
 * deletion still matches. Null when no hunk header parses, so the caller treats the whole file
 * as changed.
 */
export function patchNewSideRanges(patch: string): [number, number][] | null {
  const lines = new Set<number>();
  let next = 0;
  let sawHunk = false;
  for (const raw of patch.split('\n')) {
    const text = raw.replace(/\r$/, '');
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(text);
    if (hunk) {
      next = Number(hunk[1]);
      sawHunk = true;
      continue;
    }
    if (!sawHunk) continue;
    if (text.startsWith('+')) {
      lines.add(Math.max(next, 1));
      next += 1;
    } else if (text.startsWith('-')) {
      // A deletion has no new-side line; its anchor is the line that now follows it.
      lines.add(Math.max(next, 1));
    } else if (text.startsWith(' ')) {
      next += 1;
    }
    // "\ No newline at end of file" and anything else does not move the counter.
  }
  if (!sawHunk) return null;
  const sorted = [...lines].sort((a, b) => a - b);
  const ranges: [number, number][] = [];
  for (const n of sorted) {
    const last = ranges[ranges.length - 1];
    if (last && n === last[1] + 1) last[1] = n;
    else ranges.push([n, n]);
  }
  return ranges;
}

export interface RealListOpenPullRequestsOptions {
  /** Review Gate identity required among approvers. Defaults to env/Overseer bot. */
  readonly reviewGateLogin?: string;
  /** Injectable for tests; defaults to this module's logger. */
  readonly logger?: { warn(obj: Record<string, unknown>, msg: string): void };
}

/**
 * Hard ceiling on open-PR pages read per repo per tick, so one pathological
 * repo cannot spin the tick. 10 pages x 100 = 1000 open PRs, far above any real
 * repo here (shopops, the busiest, carries ~30 open against master).
 */
const MAX_OPEN_PR_PAGES = 10;
const OPEN_PR_PAGE_SIZE = 100;

/** One page of open PRs as the discovery path consumes them. */
type OpenPullRequestPage = Awaited<ReturnType<RealGitHubOctokitLike['pulls']['list']>>['data'];

/**
 * Read EVERY open PR on the repo, following pages.
 *
 * `per_page: 100` unpaginated was the bug (Overseer review of e729fea5): a repo
 * with more than 100 open PRs silently omits every later page on every tick, so
 * those PRs are never evaluated as merge candidates and never appear anywhere
 * saying why. That is precisely the invisible-candidate failure #758 exists to
 * end, recreated one layer down -- and it fails in the direction that looks
 * exactly like a quiet backlog.
 *
 * `complete` reports whether the whole set was actually read. Unlike the review
 * derivation, an incomplete read here cannot fail closed by excluding anything:
 * the PRs we DID read are still legitimate candidates, and holding them because
 * a later page was unreachable would stall merges for the same "silence" reason.
 * So the partial list is returned and the flag travels with it, to be logged and
 * carried on every discovered PR rather than dropped. The opt-in strict mode
 * used for WO lookup rejects malformed pages and fixes creation ordering; that
 * caller additionally requires completeness and validates all rows before selection.
 */
export async function fetchAllOpenPullRequests(
  octokit: RealGitHubOctokitLike,
  input: { owner: string; repo: string; strict?: boolean }
): Promise<{ pulls: OpenPullRequestPage; complete: boolean }> {
  const pulls: OpenPullRequestPage = [];
  for (let page = 1; page <= MAX_OPEN_PR_PAGES; page += 1) {
    // Called through `octokit.pulls` rather than detached, so a real client
    // method keeps its receiver.
    const batch = await octokit.pulls.list({
      owner: input.owner,
      repo: input.repo,
      state: 'open',
      per_page: OPEN_PR_PAGE_SIZE,
      page,
      ...(input.strict ? { sort: 'created', direction: 'asc' } : {}),
    });
    if (input.strict && !Array.isArray(batch.data)) throw new Error('open_pr_listing_invalid_page');
    const data = batch.data ?? [];
    pulls.push(...data);
    // A short page is the last page.
    if (data.length < OPEN_PR_PAGE_SIZE) return { pulls, complete: true };
  }
  // Hit the page ceiling with full pages throughout: more may remain unread.
  return { pulls, complete: false };
}

/**
 * Real listOpenPullRequests for PR-first merge candidate discovery
 * (bdc-harness#758). Lists open PRs -- following pages, see
 * `fetchAllOpenPullRequests` -- filters to the watched base branches, and
 * resolves each one's review decision.
 *
 * TWO SOURCES, IN ORDER OF AUTHORITY:
 *
 *  1. GitHub's own aggregate `reviewDecision` via GraphQL, batched into a
 *     single query for the whole page of PRs. Preferred whenever a GraphQL
 *     client is present, because it is the ONLY source that accounts for
 *     required approval counts and CODEOWNERS rules -- neither is expressible
 *     in the REST reviews listing at all.
 *  2. Otherwise the conservative REST derivation: every review paginated, only
 *     approvals on the current head counted, any standing CHANGES_REQUESTED
 *     blocking, and the Review Gate identity required among the approvers.
 *
 * Every field is populated from live API data. A PR whose review listing fails,
 * or whose pages could not all be read, gets `reviewDecision: null` -- which
 * excludes it as `review_not_approved` rather than admitting it on an
 * assumption. Failing closed on an unknown review state is the only safe
 * direction for a merge candidate.
 */
export function createRealListOpenPullRequests(
  octokit: RealGitHubOctokitLike,
  options: RealListOpenPullRequestsOptions = {}
): (input: GitHubOpenPullRequestListInput) => Promise<readonly DiscoveredPullRequest[]> {
  return async (input: GitHubOpenPullRequestListInput) => {
    const bases = (input.baseBranches ?? []).map(base => base.trim().toLowerCase()).filter(Boolean);
    const reviewGateLogin = options.reviewGateLogin ?? resolveReviewGateLogin();
    const logger = options.logger ?? log;
    const { pulls: listedPulls, complete: listingComplete } = await fetchAllOpenPullRequests(
      octokit,
      { owner: input.owner, repo: input.repo }
    );

    // ONE line per repo per tick when the ceiling is hit. A truncated listing
    // means real merge candidates were never looked at, which is indistinguish-
    // able from an empty queue unless it is said out loud.
    if (!listingComplete) {
      logger.warn(
        {
          owner: input.owner,
          repo: input.repo,
          pagesRead: MAX_OPEN_PR_PAGES,
          pullsRead: listedPulls.length,
        },
        'merge-coordinator.open_pull_request_listing_truncated'
      );
    }

    const matchesBase = (baseRef: string): boolean =>
      bases.length === 0 || bases.includes(baseRef.trim().toLowerCase());
    const needsReviewDecision = (pr: OpenPullRequestPage[number]): boolean =>
      matchesBase(pr.base?.ref ?? '') &&
      !mergeHoldReason({
        draft: pr.draft,
        title: pr.title,
        labels: pullRequestLabelNames(pr.labels),
      });

    // Batch GitHub's authoritative decision for every PR we will actually
    // evaluate. PRs on unwatched bases are excluded upstream on base grounds,
    // so spending query budget on them buys nothing.
    const evaluatedNumbers = listedPulls.filter(needsReviewDecision).map(pr => pr.number);
    const lookup = await fetchReviewDecisions(octokit, {
      owner: input.owner,
      repo: input.repo,
      prNumbers: evaluatedNumbers,
    });
    const graphqlDecisions = lookup.decisions;

    // ONE line per repo per tick, not one per PR. The fallback derivation is
    // deliberately stricter than GitHub's aggregate, so a GraphQL outage (an
    // expired token is enough) silently TIGHTENS the merge gate: PRs GitHub
    // considers approved start reading `review_not_approved` and simply stop
    // merging. That looks identical to a quiet backlog, which is the exact
    // failure mode #758 exists to end -- so it is said out loud, with the error
    // class and how many PRs it affected.
    //
    // `prsAffected` counts only the PRs whose OWN batch failed, not every PR in
    // the sweep: the query is batched, so a rejected request degrades its 50 and
    // leaves the rest with GitHub's real answer. Reporting the whole sweep here
    // would overstate the outage every time one batch of many failed.
    if (lookup.unavailableReason) {
      logger.warn(
        {
          owner: input.owner,
          repo: input.repo,
          reason: lookup.unavailableReason,
          errorClass: lookup.errorClass,
          prsAffected: lookup.fallbackPrNumbers.length,
          batchCount: lookup.batchCount,
          failedBatchCount: lookup.failedBatchCount,
        },
        'merge-coordinator.review_decision_graphql_unavailable'
      );
    }
    // Per-PR, not per-sweep: a PR absent from the decision map is the one that
    // fell back. Flagging every PR because some other batch failed would report
    // a degraded gate for PRs that got GitHub's authoritative answer.
    const fellBackToRest = new Set(lookup.fallbackPrNumbers);

    const discovered: DiscoveredPullRequest[] = [];
    for (const pr of listedPulls) {
      const baseRef = pr.base?.ref ?? '';
      // Keep held and unwatched PRs in the listing for named exclusions.
      if (!needsReviewDecision(pr)) {
        discovered.push({
          owner: input.owner,
          repo: input.repo,
          prNumber: pr.number,
          title: pr.title,
          state: pr.state,
          draft: pr.draft === true,
          baseRef,
          headRef: pr.head.ref ?? '',
          headSha: pr.head.sha,
          reviewDecision: null,
          labels: pullRequestLabelNames(pr.labels),
          woId: extractWoId(pr.title, pr.body),
          ...(listingComplete ? {} : { listingTruncated: true }),
        });
        continue;
      }

      // GitHub's own answer wins whenever we have it -- it is the aggregate the
      // REST derivation can only approximate.
      let reviewDecision: string | null = null;
      if (graphqlDecisions.has(pr.number)) {
        reviewDecision = graphqlDecisions.get(pr.number) ?? null;
      } else {
        const { reviews, complete } = await fetchAllPullRequestReviews(octokit, {
          owner: input.owner,
          repo: input.repo,
          prNumber: pr.number,
        });
        reviewDecision = deriveReviewDecision(reviews, {
          headSha: pr.head.sha,
          reviewGateLogin,
          reviewsIncomplete: !complete,
        });
      }

      discovered.push({
        owner: input.owner,
        repo: input.repo,
        prNumber: pr.number,
        title: pr.title,
        state: pr.state,
        draft: pr.draft === true,
        baseRef,
        headRef: pr.head.ref ?? '',
        headSha: pr.head.sha,
        reviewDecision,
        labels: pullRequestLabelNames(pr.labels),
        woId: extractWoId(pr.title, pr.body),
        // Only meaningful for PRs whose decision was actually resolved: a PR on
        // an unwatched base never consults reviews at all, so it is not a
        // fallback casualty and is not counted as one. Set per PR rather than
        // per sweep, so a PR whose own batch succeeded is not mislabelled as
        // degraded because a different batch failed.
        reviewDecisionFromFallback: fellBackToRest.has(pr.number),
        ...(listingComplete ? {} : { listingTruncated: true }),
      });
    }
    return discovered;
  };
}

/**
 * Recover the review summary the reviewer posted for one head from the review
 * work item's stored result body.
 *
 * THE PERSISTED SHAPE IS A `SubmitOutcome`. The review worker writes
 * `result_body: JSON.stringify(outcome)` when it finishes an item
 * (`review-worker-clock.ts`), so this function parses exactly that type and
 * nothing else -- `summary` is the field `pr-review-submit` puts the reviewer's
 * posted finding text on, for every terminal branch that formed a verdict.
 *
 * `reason` is retained ONLY as a compatibility fallback for outcomes persisted
 * before `SubmitOutcome.summary` existed. It is not where a current
 * `changes_requested` carries its evidence: that branch sets no `reason` at
 * all, which is precisely why reading `reason` alone recovered nothing and the
 * whole recheck path failed closed (#782 review finding, 2026-09-07).
 *
 * Returns null when the body is absent, unparseable, or carries no text; the
 * caller then falls back to the receipt disposition alone and the ingest's
 * fail-closed default applies.
 */
export function extractReviewSummary(resultBody: string | null): string | null {
  if (!resultBody) return null;
  let parsed: Pick<SubmitOutcome, 'summary' | 'reason'>;
  try {
    parsed = JSON.parse(resultBody) as Pick<SubmitOutcome, 'summary' | 'reason'>;
  } catch {
    return null;
  }
  if (typeof parsed?.summary === 'string' && parsed.summary.trim().length > 0) {
    return parsed.summary;
  }
  // Legacy outcomes only -- see the doc comment above.
  if (typeof parsed?.reason === 'string' && parsed.reason.trim().length > 0) {
    return parsed.reason;
  }
  return null;
}

// Same value as REVIEW_RECIPIENT in pr-review-wiring.ts; not imported because
// pr-review-wiring already imports this module.
const REVIEW_REQUEST_RECIPIENT = 'overseer-reviewer';
// listMessages caps a read at 500 rows.
const REVIEW_CONFLICT_PAGE_LIMIT = 500;

function bodyAtHead(
  message: Pick<DispatchMessage, 'body'>,
  input: PullRequestRef & { headSha: string }
): Record<string, unknown> | null {
  try {
    const body = JSON.parse(message.body) as Record<string, unknown>;
    return body.owner === input.owner &&
      body.repo === input.repo &&
      body.prNumber === input.number &&
      body.headSha === input.headSha
      ? body
      : null;
  } catch {
    return null;
  }
}

/**
 * The dispatch row's database-assigned insertion order. `SELECT *` carries it
 * at runtime although DispatchMessage does not declare it; Postgres returns a
 * bigint as a string. Anything else (absent, null, non-numeric) is null: no
 * provable order.
 */
interface DispatchSeq {
  seq?: number | string | null;
}
type ReviewConflictReceiptRow = Pick<DispatchMessage, 'body'> & DispatchSeq;
type ReviewConflictRequestRow = Pick<DispatchMessage, 'body' | 'status'> &
  Partial<Pick<DispatchMessage, 'id' | 'result_body'>> &
  DispatchSeq;

function rowSeq(row: DispatchSeq): number | null {
  const { seq } = row;
  if (typeof seq === 'number') return Number.isSafeInteger(seq) ? seq : null;
  if (typeof seq === 'string' && /^\d+$/.test(seq)) {
    const value = Number(seq);
    return Number.isSafeInteger(value) ? value : null;
  }
  return null;
}

/**
 * Exact-head review conflict from dispatch rows. `receipts` are review submit
 * receipts (pr-review-log and operator); `requests` are review requests to the
 * reviewer. A changes_requested receipt at the head wins; otherwise a request
 * for the head that is still queued or claimed means a review is in flight.
 * When a read came back at its page cap (`truncated`), rows for this head may
 * be missing, so the answer is lookup_failed unless a conflict is already seen.
 *
 * CHECK-SCOPED SUPERSEDE (WO-HARNESS-MERGE-GATE-CHECK-SCOPED-SUPERSEDE-01): a
 * changes_requested receipt stops counting only when BOTH hold: (1) its review
 * summary -- read from the originating request row whose id is the receipt's
 * messageId -- has only check-scoped blocking findings
 * (blockingFindingsAreCheckScoped), and (2) an approved receipt at the same
 * head has a strictly higher `seq`. A missing or unreadable summary is treated
 * as code-scoped, a row without seq is never provably earlier or later, and a
 * changes_requested after the latest approval always conflicts (fail closed).
 */
export function reviewConflictFromMessages(
  input: PullRequestRef & { headSha: string },
  receipts: readonly ReviewConflictReceiptRow[],
  requests: readonly ReviewConflictRequestRow[],
  options: { truncated?: boolean } = {}
): ReviewConflictAtHead | null {
  const atHead = receipts.flatMap(receipt => {
    const body = bodyAtHead(receipt, input);
    return body?.kind === 'pr_review_submit_receipt' ? [{ body, seq: rowSeq(receipt) }] : [];
  });
  let latestApprovalSeq: number | null = null;
  for (const { body, seq } of atHead) {
    if (body.disposition === 'approved' && seq !== null) {
      latestApprovalSeq = latestApprovalSeq === null ? seq : Math.max(latestApprovalSeq, seq);
    }
  }
  const changesRequested = atHead.some(({ body, seq }) => {
    if (body.disposition !== 'changes_requested') return false;
    const supersededByLaterApproval =
      seq !== null && latestApprovalSeq !== null && latestApprovalSeq > seq;
    if (!supersededByLaterApproval) return true;
    const messageId = typeof body.messageId === 'string' ? body.messageId : null;
    const request =
      messageId === null
        ? undefined
        : requests.find(row => row.id === messageId && bodyAtHead(row, input) !== null);
    return !blockingFindingsAreCheckScoped(extractReviewSummary(request?.result_body ?? null));
  });
  if (changesRequested) return 'changes_requested';
  const inFlight = requests.some(
    request =>
      (request.status === 'queued' || request.status === 'claimed') &&
      bodyAtHead(request, input) !== null
  );
  if (inFlight) return 'review_in_flight';
  return options.truncated ? 'lookup_failed' : null;
}

type ReviewConflictListFn = (filters: {
  recipient: string;
  subject_key: string;
  limit: number;
  body_contains: string;
}) => Promise<ReviewConflictRequestRow[]>;

type ReviewConflictLegacyListFn = (filters: {
  recipient: string;
  correlationPrefix: string;
  limit: number;
}) => Promise<ReviewConflictRequestRow[]>;

/**
 * Reads the rows for reviewConflictFromMessages. REQUESTS ARE READ FIRST: a
 * review writes its submit receipt inside the handler, and its request becomes
 * done only after the handler returns. A review still running at the first read
 * is seen as in flight; one that finished before it has already written its
 * receipt, which the later receipt reads include. Reading receipts first lets a
 * review finish between the two reads and look clean in both.
 *
 * Receipts written before the 2026-09-07 subject_key cutover have no
 * subject_key, so they are also read by correlation prefix for this exact head,
 * the way listPriorReviewWork reads legacy history.
 *
 * HEAD-SCOPED (WO-HARNESS-MERGE-MANAGER-RECOVERY-01). The subject-keyed reads keep
 * only rows whose raw body contains the exact head SHA. Rows for older heads used
 * to fill the 500-row page (shopops PR 1191 had 1362 review requests; about 110
 * were for its current head), so every lookup came back truncated and the
 * approved PR was stranded. The filter drops no row reviewConflictFromMessages
 * would keep: bodyAtHead keeps a row only when JSON.parse(body).headSha equals
 * input.headSha, and JSON writes a string's ASCII letters and digits literally, so
 * that row's raw body contains the SHA text. bodyAtHead still runs on every row
 * read. A page that is still full at the head stays lookup_failed (fail closed).
 */
export async function loadReviewConflictAtHead(
  input: PullRequestRef & { headSha: string },
  list: ReviewConflictListFn,
  listLegacy: ReviewConflictLegacyListFn,
  logger: { warn(obj: Record<string, unknown>, msg: string): void } = log
): Promise<ReviewConflictAtHead | null> {
  const subjectKey = `gh:${input.owner}/${input.repo}#${input.number}`;
  const where = {
    owner: input.owner,
    repo: input.repo,
    prNumber: input.number,
    headSha: input.headSha,
  };
  try {
    const requests = await list({
      recipient: REVIEW_REQUEST_RECIPIENT,
      subject_key: subjectKey,
      limit: REVIEW_CONFLICT_PAGE_LIMIT,
      body_contains: input.headSha,
    });
    const pr = await list({
      recipient: PR_REVIEW_LOG_RECIPIENT,
      subject_key: subjectKey,
      limit: REVIEW_CONFLICT_PAGE_LIMIT,
      body_contains: input.headSha,
    });
    const operator = await list({
      recipient: 'operator',
      subject_key: subjectKey,
      limit: REVIEW_CONFLICT_PAGE_LIMIT,
      body_contains: input.headSha,
    });
    const correlationPrefix = `pr-review:${input.owner}/${input.repo}#${input.number}@${input.headSha}`;
    const legacyLog = await listLegacy({
      recipient: PR_REVIEW_LOG_RECIPIENT,
      correlationPrefix,
      limit: REVIEW_CONFLICT_PAGE_LIMIT,
    });
    const legacyOperator = await listLegacy({
      recipient: 'operator',
      correlationPrefix,
      limit: REVIEW_CONFLICT_PAGE_LIMIT,
    });
    // The reads have no pagination. A full page may hide older rows for this
    // head, so a full page is not proof of "no conflict".
    const reads: [string, readonly unknown[]][] = [
      ['requests', requests],
      ['pr_review_log', pr],
      ['operator', operator],
      ['legacy_pr_review_log', legacyLog],
      ['legacy_operator', legacyOperator],
    ];
    const full = reads.find(([, rows]) => rows.length >= REVIEW_CONFLICT_PAGE_LIMIT);
    const result = reviewConflictFromMessages(
      input,
      [...pr, ...operator, ...legacyLog, ...legacyOperator],
      requests,
      { truncated: full !== undefined }
    );
    if (result === 'lookup_failed' && full !== undefined) {
      logger.warn(
        { ...where, cause: 'truncated', read: full[0], rowCount: full[1].length },
        'overseer.github_real_deps.review_conflict_lookup_failed'
      );
    }
    return result;
  } catch (error) {
    logger.warn(
      {
        ...where,
        cause: 'threw',
        errorName: error instanceof Error ? sanitizeLookupError(error.name) : 'unknown',
        errorMessage: sanitizeLookupError(error instanceof Error ? error.message : String(error)),
      },
      'overseer.github_real_deps.review_conflict_lookup_failed'
    );
    return 'lookup_failed';
  }
}

/**
 * A lookup error for the log: printable ASCII only, likely credentials replaced, at
 * most 300 characters. The error object itself (stack, cause, query parameters) is
 * never logged.
 */
function sanitizeLookupError(text: string): string {
  return text
    .replace(/[^\x20-\x7e]/g, '')
    .replace(/\b(?:gh[pousr]_|github_pat_)[A-Za-z0-9_]+/g, '[redacted]')
    .replace(
      /\b(?:bearer|token|password|passwd|secret|apikey|api_key)\b\s*[=:]?\s*\S+/gi,
      '[redacted]'
    )
    .replace(/:\/\/[^/\s@]+@/g, '://[redacted]@')
    .slice(0, 300);
}

/**
 * Build the real (non-fake) GitHubClientDeps composition for Overseer. Fails
 * loudly at construction time if the token is missing -- never silently
 * degrades to a stub in real mode.
 */
export function createRealGitHubClientDeps(
  octokit: RealGitHubOctokitLike = createRealOctokitClient()
): GitHubClientDeps & MergeHoldTimelineReader {
  const commentAuthorLogin = resolveReviewGateLogin();
  // Call-time PAT client, copied from createRealFetchExactHeadPullRequestEvidence.
  // Used only as the second identity for the required-contexts lookup.
  const patOctokit = createRealReadOnlyPatOctokitClient() ?? undefined;
  return {
    requiredContextsLookups: {
      fetchWithAppClient: bindRepoMethod(octokit, 'getAllStatusCheckContexts'),
      fetchWithPatClient: bindRepoMethod(patOctokit, 'getAllStatusCheckContexts'),
      fetchBranchRules:
        bindRepoMethod(octokit, 'getBranchRules') ?? bindRepoMethod(patOctokit, 'getBranchRules'),
      fetchBranch: bindRepoMethod(octokit, 'getBranch') ?? bindRepoMethod(patOctokit, 'getBranch'),
    },
    hasQualifiedReview: async (input): Promise<boolean> => {
      // Receipts go to PR_REVIEW_LOG_RECIPIENT since #1390 (dispatch routing
      // cut-off); pre-cut-off receipts stay at `operator`. Read both, log first,
      // like every other receipt reader. Reading only `operator` made every PR
      // review_execution_unqualified, so the merge manager merged nothing
      // (WO-HARNESS-MERGE-MANAGER-POST-REBUILD-STALL-01).
      const subjectKey = `gh:${input.owner}/${input.repo}#${input.number}`;
      const receipts = [
        ...(await listDispatchMessages({
          recipient: PR_REVIEW_LOG_RECIPIENT,
          subject_key: subjectKey,
          limit: 500,
        })),
        ...(await listDispatchMessages({
          recipient: 'operator',
          subject_key: subjectKey,
          limit: 500,
        })),
      ];
      return receipts.some(receipt => {
        try {
          const body = JSON.parse(receipt.body) as {
            kind?: unknown;
            disposition?: unknown;
            owner?: unknown;
            repo?: unknown;
            prNumber?: unknown;
            headSha?: unknown;
            executionProof?: {
              headSha?: unknown;
              inspectionObserved?: unknown;
              check_plan?: unknown;
              checks?: unknown[];
            };
            githubReview?: { id?: unknown; commitSha?: unknown; state?: unknown };
          };
          const proof = body.executionProof;
          const review = body.githubReview;
          const reviewMatches =
            typeof review?.id === 'number' &&
            (input.reviewId === undefined || review.id === input.reviewId) &&
            review?.commitSha === input.headSha &&
            review?.state === 'APPROVED';
          // Receipts written before native review execution was activated did
          // not contain executionProof. Preserve their exact-head GitHub
          // qualification; once a receipt carries the new field, require the
          // complete proof contract and never fall back to the legacy shape.
          const executionQualifies =
            proof === undefined ||
            (proof.headSha === input.headSha &&
              proof.inspectionObserved === true &&
              Array.isArray(proof.checks) &&
              ((proof.check_plan === 'absent' && proof.checks.length === 0) ||
                (proof.check_plan === 'present' && proof.checks.length > 0)) &&
              proof.checks.every(
                check =>
                  typeof check === 'object' &&
                  check !== null &&
                  'exitCode' in check &&
                  check.exitCode === 0
              ));
          return (
            body.kind === 'pr_review_submit_receipt' &&
            body.disposition === 'approved' &&
            body.owner === input.owner &&
            body.repo === input.repo &&
            body.prNumber === input.number &&
            body.headSha === input.headSha &&
            executionQualifies &&
            reviewMatches
          );
        } catch {
          return false;
        }
      });
    },
    reviewConflictAtHead: (input): Promise<ReviewConflictAtHead | null> =>
      loadReviewConflictAtHead(
        input,
        listDispatchMessages,
        listMessagesByCorrelationPrefixWithoutSubjectKey
      ),
    findPullRequest: createRealFindPullRequest(octokit),
    // Review and discovery clients cannot construct an executable merge path.
    // The operator endpoint owns the distinct merge identity after durable reservation.
    mergePullRequest: async () => ({ merged: false, message: 'operator_merge_required' }),
    listPullRequestReviews: async (
      input
    ): Promise<{ login: string; state: string; commitId: string }[]> => {
      if (!octokit.pulls.listReviews) {
        throw new Error('overseer_real_adapter_missing_list_reviews_api');
      }
      const response = await octokit.pulls.listReviews({
        owner: input.owner,
        repo: input.repo,
        pull_number: input.number,
        per_page: 100,
      });
      return response.data.map(review => ({
        login: review.user?.login ?? '',
        state: review.state,
        commitId: review.commit_id,
      }));
    },
    commentOnPullRequest: async (input): Promise<{ commented: boolean; url?: string }> => {
      if (!octokit.issues) {
        throw new Error('overseer_real_adapter_missing_issues_api');
      }
      const response = await octokit.issues.createComment({
        owner: input.owner,
        repo: input.repo,
        issue_number: input.number,
        body: input.body,
      });
      return { commented: true, url: response.data.html_url };
    },
    commentAuthorLogin,
    addPullRequestLabels: async (input): Promise<void> => {
      if (!octokit.issues?.addLabels) {
        throw new Error('overseer_real_adapter_missing_add_labels_api');
      }
      await octokit.issues.addLabels({
        owner: input.owner,
        repo: input.repo,
        issue_number: input.number,
        labels: input.labels,
      });
    },
    removePullRequestLabel: async (input): Promise<void> => {
      if (!octokit.issues?.removeLabel) {
        throw new Error('overseer_real_adapter_missing_remove_label_api');
      }
      try {
        await octokit.issues.removeLabel({
          owner: input.owner,
          repo: input.repo,
          issue_number: input.number,
          name: input.label,
        });
      } catch (error) {
        // A label that is not on the PR (already removed by a person) is the outcome we wanted.
        if ((error as { status?: number }).status === 404) return;
        throw error;
      }
    },
    listPullRequestComments: async (
      input
    ): Promise<readonly { body: string; authorLogin: string }[]> => {
      if (!octokit.issues?.listComments) {
        throw new Error('overseer_real_adapter_missing_list_comments_api');
      }
      // Narrowed once outside the closure (octokit.issues is optional on the
      // interface) so the call below can go through the receiver -- as a real
      // client method requires -- without a forbidden non-null assertion.
      const issuesApi = octokit.issues;
      const listComments = (args: {
        owner: string;
        repo: string;
        issue_number: number;
        per_page: number;
        page?: number;
      }): Promise<{
        data: { body?: string | null; user?: { login?: string | null } | null }[];
      }> => issuesApi.listComments?.(args) ?? Promise.resolve({ data: [] });
      const comments: { body: string; authorLogin: string }[] = [];
      for (let page = 1; ; page += 1) {
        const response = await listComments({
          owner: input.owner,
          repo: input.repo,
          issue_number: input.number,
          per_page: ISSUE_COMMENT_PAGE_SIZE,
          page,
        });
        const data = response.data ?? [];
        for (const comment of data) {
          comments.push({
            body: comment.body ?? '',
            authorLogin: comment.user?.login ?? '',
          });
        }
        // A short page is the last page.
        if (data.length < ISSUE_COMMENT_PAGE_SIZE) break;
      }
      return comments;
    },
    approvePullRequest: createRealApprovePullRequest(octokit),
    listOpenPullRequests: createRealListOpenPullRequests(octokit),
    async readMergeHoldRemoval(input): Promise<string | null> {
      const timeline = await readCompletePullRequestTimeline(octokit, input);
      let latest: { at: number; removed: boolean } | null = null;
      for (const event of timeline ?? []) {
        if (
          event.label?.name !== MERGE_HOLD_LABEL ||
          (event.event !== 'labeled' && event.event !== 'unlabeled')
        )
          continue;
        const at = Date.parse(event.created_at ?? '');
        if (!Number.isFinite(at)) return null;
        if (latest === null || at >= latest.at) {
          latest = { at, removed: event.event === 'unlabeled' };
        }
      }
      return latest?.removed ? new Date(latest.at).toISOString() : null;
    },
    // Sibling check of the merge gate (WO-HARNESS-SIBLING-WO-PR-HOLD-AFTER-MERGE-01): two reads per
    // merge candidate (the PR itself and the 30 most recently updated closed PRs of its repository).
    readSiblingMergeContext: async (input): Promise<SiblingMergeContextData> => {
      const own = await octokit.pulls.get({
        owner: input.owner,
        repo: input.repo,
        pull_number: input.number,
      });
      const closed = await octokit.pulls.list({
        owner: input.owner,
        repo: input.repo,
        state: 'closed',
        sort: 'updated',
        direction: 'desc',
        per_page: 30,
      });
      return {
        headRefName: own.data.head.ref ?? '',
        createdAt: own.data.created_at ?? '',
        recentMerged: closed.data.flatMap(candidate =>
          candidate.merged_at
            ? [
                {
                  number: candidate.number,
                  url: candidate.html_url,
                  mergedAt: candidate.merged_at,
                  body: candidate.body ?? '',
                  baseRef: candidate.base?.ref ?? '',
                },
              ]
            : []
        ),
      };
    },
    listMergedPullRequestFiles: async (input): Promise<readonly string[] | null> => {
      if (!octokit.pulls.listFiles) throw new Error('overseer_real_adapter_missing_list_files');
      const response = await octokit.pulls.listFiles({
        owner: input.owner,
        repo: input.repo,
        pull_number: input.number,
        per_page: 100,
      });
      // A full page may hide more files: unreadable, so the caller treats the merge as not spec-only.
      return response.data.length >= 100 ? null : response.data.map(file => file.filename);
    },
  };
}
