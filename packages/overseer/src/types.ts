import type { DecisionResult } from './decide.ts';
import type { ErrorClass } from './classify.ts';
import type { ResolveRequiredContextsInput } from './adapters/required-contexts.ts';
import type { RecheckCheckRun } from './pr-review-check-ingest.ts';

export type WatchedRunStatus = string;

export interface OverseerRunRecord {
  id: string;
  woId: string;
  /**
   * Repo identity as recorded by the run. OPTIONAL -- most runs carry none, and an
   * absent repo must stay absent rather than defaulting to a guess (see parseRepo in
   * @archon/core/db/overseer).
   */
  repo?: string;
  owner?: string;
  status: WatchedRunStatus;
  headBranch?: string;
  /** Engine-written worktree path. Provenance anchor -- not agent-authored. */
  workingPath?: string;
  metadata?: Record<string, unknown>;
}

export interface OverseerWorkflowEvent {
  id: string;
  workflow_run_id: string;
  event_type: string;
  step_name: string | null;
  data: Record<string, unknown>;
  created_at?: string;
}

/** Reason a reviewed head must not merge yet (see reviewConflictAtHead). */
export type ReviewConflictAtHead = 'changes_requested' | 'review_in_flight' | 'lookup_failed';

export interface PullRequestRef {
  owner: string;
  repo: string;
  number: number;
  headRef?: string;
  author?: string;
  createdAt?: string;
}

export type PullRequestState = string;

export interface PullRequestCheckSummary {
  total: number;
  passed: number;
  failed: number;
  pending: number;
  conclusion?: string;
}

/**
 * One GitHub commit status on the PR head. Distinct from a check run: a
 * required context can be satisfied by a status alone.
 */
export interface PullRequestCommitStatus {
  id?: number;
  context: string;
  state: string;
  createdAt?: string | null;
  updatedAt?: string | null;
}

export interface PullRequestEvidence {
  exists: boolean;
  state: PullRequestState;
  checks: PullRequestCheckSummary;
  mergeable: boolean | null;
  pr?: PullRequestRef;
  prTitle?: string;
  filesChangedCount?: number;
  diffStat?: string;
  htmlUrl?: string;
  /**
   * Head SHA as reported by the GitHub API for this PR. Independent of run metadata --
   * merge provenance compares this against the run's own worktree tip.
   */
  headSha?: string;
  baseBranch?: string;
  mergeableState?: string;
  changedFilePaths?: readonly string[];
  /**
   * True when the lookup itself failed, so `exists: false` means "unknown", not
   * "no PR". Never widens the merge gate (both cases stay `exists: false`); it
   * exists so the watcher stops reporting an unverified absence as a fact.
   */
  lookupFailed?: boolean;
  /**
   * Other open PRs for the same WO, excluding the selected PR. Bounded to five.
   * Present so the judge can see a builder pre-review PR beside the run's own PR.
   */
  otherOpenPrsForWo?: { number: number; headRef: string; createdAt: string }[];
  /**
   * True when the optional sibling WO search failed after the primary PR was
   * already resolved. The primary `lookupFailed` flag stays unset: the run's
   * own PR is known, and `otherOpenPrsForWo` is empty because siblings were
   * not loaded.
   */
  otherOpenPrsForWoLookupFailed?: boolean;
  /**
   * GitHub label names on this pull request. Absent on older evidence
   * fixtures. `merge-hold`, `run:blocked` and `owner:reworking` (matched case-insensitively) hold the
   * merge on EVERY merge path through mergeHoldReason in merge-holds.ts; owner:reworking is set and
   * cleared only by the owner and is not HOLD.
   */
  labels?: readonly string[];
  /**
   * True when the pull request is a draft. Absent on older evidence fixtures. A draft is never merged
   * and never approved by the merge paths (WO-HARNESS-MERGE-GATES-01).
   */
  draft?: boolean;
  /**
   * Latest check run per name and app, when the evidence source loaded them.
   * Absent on older fixtures. An empty array means the lookup returned no runs.
   * The merge gate matches required contexts against these runs and against
   * `commitStatuses`. When both exist for one context, both must pass.
   */
  checkRuns?: readonly RecheckCheckRun[];
  /**
   * Commit statuses for the head. Absent when the evidence source did not load
   * them. An empty array means the lookup returned none. The merge gate treats
   * the latest status for a context as passing only when its state is success.
   * A passing check run with the same name does not override a non-success
   * status.
   */
  commitStatuses?: readonly PullRequestCommitStatus[];
}

export interface GrokJudgeEvidence {
  woId: string;
  prNumber: number;
  prTitle: string;
  headSha: string;
  baseSha: string;
  evidenceDigest: string;
  operator: MergeOperatorIdentity;
  checksSummary: PullRequestCheckSummary;
  filesChangedCount: number;
  diffStat: string;
}

export interface MergeOperatorIdentity {
  identity: string;
  provider: string;
  modelFamily: string;
}

export interface GrokDispositionReceipt {
  schemaVersion: 'overseer-grok-merge-disposition-v1';
  disposition: 'approve' | 'hold';
  reason:
    | 'judge_approve'
    | 'judge_hold'
    | 'judge_output_invalid'
    | 'judge_timeout'
    | 'judge_exit_nonzero'
    | 'judge_error'
    | 'originating_run_failed_evidence_gate'
    | 'originating_run_failed'
    | 'originating_run_unreadable'
    | 'originating_run_in_progress';
  woId: string;
  prNumber: number;
  headSha: string;
  baseSha: string;
  evidenceDigest: string;
  operator: MergeOperatorIdentity;
}

export interface WatchedRunRecord {
  runId: string;
  woId: string;
  /** Carried through from the run; absent when the run recorded no repo identity. */
  repo?: string;
  owner?: string;
  status: WatchedRunStatus;
  headBranch?: string;
  /** Engine-written worktree path. Provenance anchor -- not agent-authored. */
  workingPath?: string;
  metadata?: Record<string, unknown>;
  errorClass?: ErrorClass | 'tail_node_false_fail';
  action: 'success' | 'merge_ready' | 'escalate' | 'ignore';
  reason: string;
  prEvidence: PullRequestEvidence;
  decision?: DecisionResult;
  lastEvent?: OverseerWorkflowEvent;
  recoveryEvent?: OverseerWorkflowEvent;
}

/**
 * Replay handoff into the merge-execution bridge. A method object, not a
 * MergeReadyCoordinator function, so the two cannot be substituted.
 */
export interface DeterministicMergeHandoff {
  handoff(record: WatchedRunRecord): Promise<unknown>;
}

export interface OverseerRunStoreDeps {
  listRunsForWatch(): Promise<OverseerRunRecord[]>;
  listRunEvents(runId: string): Promise<OverseerWorkflowEvent[]>;
}

export interface OverseerActionsDeps {
  insertOverseerAction(record: {
    runId: string;
    woId: string;
    class: string;
    action: string;
    result: string;
  }): Promise<void>;
}

export interface GrokJudgeDeps {
  judgeSecondOpinion?(evidence: GrokJudgeEvidence): Promise<GrokDispositionReceipt>;
}

export interface GitHubPullRequestSearchInput {
  owner: string;
  repo: string;
  headBranch?: string;
  woId?: string;
  /**
   * Exact pull request number, when the caller already knows it (PR-first
   * discovery does). `headBranch` and `woId` are both NON-UNIQUE -- two forks
   * can push the same branch name and one WO id can span several PRs -- so an
   * implementation that can address a PR directly should prefer this. Optional:
   * implementations may ignore it, and callers verify the returned evidence
   * binds to the PR they asked about regardless.
   */
  prNumber?: number;
  includeChangedFiles?: boolean;
  /** Merge lookups can defer expensive evidence when fresh PR metadata shows a hold. */
  skipHeldMergeEvidence?: boolean;
}

export interface GitHubPullRequestMergeInput extends PullRequestRef {
  commitTitle?: string;
  mergeMethod?: 'merge' | 'squash' | 'rebase';
  /**
   * Reviewed head SHA. Passed through to GitHub as the merge `sha`
   * precondition. Callers must not omit it; adapters must not replace it
   * with a refetched head.
   */
  expectedHeadSha: string;
  /** Additional operator-only ref guard. Legacy callers do not supply it. */
  expectedBase?: { readonly ref: string; readonly sha: string };
  /** In-process authorization check at the final write boundary. */
  operatorStillAuthorized?: () => Promise<boolean>;
  /** Revalidate operator authority and the complete gate after the final ref read. */
  operatorVerifyFinalGate?: () => Promise<OperatorMergeGateDecision>;
  operatorAuthorizationExpiresAt?: number;
  operatorGovernanceRevision?: string;
  operatorReviewGate?: { readonly id: number; readonly userId: number; readonly login: string };
}

export type OperatorMergeGateDecision =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: string };

/**
 * One open pull request as returned by PR-first candidate discovery
 * (bdc-harness#758). Deliberately carries only what the discovery predicates
 * read -- the full evidence fetch (checks, mergeability) stays with
 * findPullRequest so a PR excluded on structural grounds costs no extra call.
 */
export interface DiscoveredPullRequest {
  owner: string;
  repo: string;
  prNumber: number;
  title: string;
  /** GitHub's PR state, e.g. 'open'. */
  state: string;
  draft: boolean;
  baseRef: string;
  headRef: string;
  headSha: string;
  /**
   * GitHub's aggregate review decision: 'APPROVED', 'CHANGES_REQUESTED',
   * 'REVIEW_REQUIRED', or null when the repo/API reports none. Never inferred
   * from individual reviews here -- an absent decision stays absent.
   */
  reviewDecision: string | null;
  /** Label names on the PR as listed. Absent means not read; the run:blocked label excludes a PR. */
  labels?: readonly string[];
  /** WO id when one is recoverable from the PR, used to sharpen evidence lookup. */
  woId?: string;
  /**
   * True when `reviewDecision` came from the conservative REST derivation
   * because GitHub's aggregate was unavailable for this sweep. That derivation
   * is STRICTER than GitHub's own answer, so a PR excluded while this is set
   * may in fact be approved -- the heartbeat counts these so a degraded gate is
   * visible instead of looking like a quiet backlog.
   */
  reviewDecisionFromFallback?: boolean;
  /**
   * True when the repo's open-PR listing hit the page ceiling, so PRs beyond it
   * were never read on this tick. Set on every PR the truncated sweep DID
   * return, because the flag's job is to make the omission visible somewhere a
   * caller can see it: an unread PR has no record of its own to carry it.
   *
   * The PRs carrying this flag are still fully evaluated candidates -- the flag
   * is about what is MISSING from the sweep, never a defect in the PR it rides
   * on, and must not be read as a reason to hold it.
   */
  listingTruncated?: boolean;
}

export interface GitHubOpenPullRequestListInput {
  owner: string;
  repo: string;
  /** Base branches to restrict the listing to; empty means every base. */
  baseBranches?: readonly string[];
}

/**
 * PR-first discovery seam. OPTIONAL on GitHubClientDeps so every existing
 * composition (fakes, legacy wiring, tests) keeps compiling; when it is absent
 * discovery reports `unavailable` rather than reporting an empty candidate set,
 * because "we did not look" and "nothing to merge" are different facts.
 */
export interface MergeCandidateDiscoveryDeps {
  findPullRequest(input: GitHubPullRequestSearchInput): Promise<PullRequestEvidence>;
  listOpenPullRequests?(
    input: GitHubOpenPullRequestListInput
  ): Promise<readonly DiscoveredPullRequest[]>;
  /** Durable sandbox-review qualification. Production wiring must provide it. */
  hasQualifiedReview?(
    input: PullRequestRef & { headSha: string; reviewId?: number }
  ): Promise<boolean>;
  /**
   * Branch-protection lookups, the same seam the merge bridge uses. When the
   * base's required contexts are known and non-empty, only those contexts can
   * exclude a candidate for checks_failing or checks_pending. When absent,
   * discovery resolves with an empty env and keeps the all-checks rule.
   */
  requiredContextsLookups?: GitHubClientDeps['requiredContextsLookups'];
}

/** What the merge gate's sibling check reads about one pull request and its repository. */
export interface SiblingMergeContextData {
  headRefName: string;
  createdAt: string;
  recentMerged: readonly {
    number: number;
    url: string;
    mergedAt: string;
    body: string;
    /** The branch the merged PR targeted ('' when unknown). */
    baseRef: string;
  }[];
}

export interface GitHubClientDeps {
  findPullRequest(input: GitHubPullRequestSearchInput): Promise<PullRequestEvidence>;
  /**
   * Branch-protection lookups for the merge check gate. Optional so existing
   * fakes keep compiling. When absent, the bridge resolves required contexts
   * with an empty env and falls back to the aggregate check summary.
   */
  requiredContextsLookups?: Pick<
    ResolveRequiredContextsInput,
    'fetchWithAppClient' | 'fetchWithPatClient' | 'fetchBranchRules' | 'fetchBranch'
  >;
  /** Receipt-backed exact-head sandbox-review qualification. */
  hasQualifiedReview?(
    input: PullRequestRef & { headSha: string; reviewId?: number }
  ): Promise<boolean>;
  /**
   * Why the exact head must not merge even though one review approved it:
   * another review of the same head requested changes, or is still running.
   * Null when every review of the head has finished and none requested changes.
   */
  reviewConflictAtHead?(
    input: PullRequestRef & { headSha: string }
  ): Promise<ReviewConflictAtHead | null>;
  mergePullRequest(
    input: GitHubPullRequestMergeInput
  ): Promise<{ merged: boolean; message?: string; sha?: string; mergeSha?: string }>;
  /** Reviews used by the Merge Manager's distinct Review Gate approval check. */
  listPullRequestReviews?(
    input: PullRequestRef
  ): Promise<{ login: string; state: string; commitId: string }[]>;
  /**
   * Tier 0 comment_findings channel (judge-first path). Optional: when absent
   * the pipeline records a loud 'comment_channel_unavailable' receipt rather
   * than silently skipping.
   */
  commentOnPullRequest?(
    input: PullRequestRef & { body: string }
  ): Promise<{ commented: boolean; url?: string }>;
  /** Login expected to own comments created through `commentOnPullRequest`. */
  commentAuthorLogin?: string;
  /** Apply merge hold labels through the same GitHub identity as PR comments. */
  addPullRequestLabels?(input: PullRequestRef & { labels: string[] }): Promise<void>;
  /**
   * Remove one label (the `merge-queued` label once the merge happened). Optional so existing fakes keep
   * compiling; a label that is not on the PR is not an error.
   */
  removePullRequestLabel?(input: PullRequestRef & { label: string }): Promise<void>;
  /**
   * Existing PR issue comments, used to keep the merge-manager receipt
   * idempotent. Optional so existing fakes and compositions keep compiling.
   * When absent, the bridge posts without a marker scan.
   */
  listPullRequestComments?(
    input: PullRequestRef
  ): Promise<readonly { body: string; authorLogin: string }[]>;
  /**
   * Approve a pull request as the configured identity (the Thinman Overseer
   * GitHub App when App auth is active; otherwise the PAT identity). Optional so
   * existing GitHubClientDeps implementers (fakes, legacy compositions) keep
   * compiling. GitHub rejects self-approval regardless of identity -- the real
   * implementation surfaces a usable message rather than throwing in that case.
   * When `expectedHeadSha` is set it is pinned as GitHub review `commit_id`.
   */
  approvePullRequest?(
    input: PullRequestRef & { expectedHeadSha?: string }
  ): Promise<{ approved: boolean; message?: string }>;
  /**
   * List open pull requests for PR-first merge candidate discovery
   * (bdc-harness#758). Optional: when absent the watcher keeps its
   * run-derived candidate set and logs that discovery was unavailable, rather
   * than silently reporting an empty sweep.
   */
  listOpenPullRequests?(
    input: GitHubOpenPullRequestListInput
  ): Promise<readonly DiscoveredPullRequest[]>;
  /**
   * The merge gate's sibling check (WO-HARNESS-SIBLING-WO-PR-HOLD-AFTER-MERGE-01): the pull
   * request's head branch and creation time, and the repository's most recently merged pull
   * requests. Optional so existing fakes keep compiling; absent disables the check.
   */
  readSiblingMergeContext?(input: PullRequestRef): Promise<SiblingMergeContextData>;
  /** File paths of one merged pull request; null when the list is truncated. */
  listMergedPullRequestFiles?(input: PullRequestRef): Promise<readonly string[] | null>;
}

/**
 * Verdict store dependencies for the judge-first pipeline (M-99). Mirrors the
 * claim/finalize functions in @archon/core/db/overseer; injected so tests need
 * no live database.
 */
export interface OverseerVerdictStoreDeps {
  claimVerdict(input: {
    runId: string;
    woId: string;
    headSha?: string;
    hintAction?: string;
    hintErrorClass?: string;
    maxRetries?: number;
  }): Promise<{ claimed: boolean; verdictId?: string; retryCount?: number }>;
  finalizeVerdict(input: {
    verdictId: string;
    status: string;
    verdict?: string;
    confidence?: number;
    model?: string;
    modelRung?: number;
    proposedAction?: string;
    proposedTier?: number;
    requiredTier?: number;
    effectiveTier?: number;
    reason?: string;
    evidenceDigest?: string;
    evidence?: string;
  }): Promise<unknown>;
  getVerdictByRunHead(input: { runId: string; headSha: string }): Promise<{
    id: string;
    verdict: string | null;
    proposedAction: string | null;
    actionedAt: string | null;
  } | null>;
  promoteObserveOrHealthyVerdict(verdictId: string): Promise<boolean>;
  /**
   * Promote an unactioned observe or healthy verdict and insert its
   * flag_merge_ready receipt in one transaction. Returns true only when both
   * writes committed. A failed insert must leave the prior action in place.
   */
  promoteObserveOrHealthyVerdictWithReceipt(input: {
    verdictId: string;
    runId: string;
    woId: string;
    class: string;
    result: string;
  }): Promise<boolean>;
}
