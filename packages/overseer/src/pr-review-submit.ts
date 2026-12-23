/**
 * Governed reviewer -> GitHub review submission
 * (WO-HARNESS-OVERSEER-REVIEW-ROUTE-01, XO authorization 2026-08-17).
 *
 * The second half of the review route. `pr-review-ingest.ts` turns a verified
 * pull_request event into durable work bound to an exact head; this module
 * takes one claimed work item, runs the governed reviewer, and submits the
 * resulting verdict through the EXISTING Overseer App adapter.
 *
 * XO decision 1 (2026-08-17): a non-approving verdict MUST submit
 * REQUEST_CHANGES -- approve-only is not a reviewer. If submission fails, we
 * fail closed and record the blocker rather than silently degrading to "no
 * review", which would leave the PR indistinguishable from never-reviewed.
 *
 * The reviewer itself is injected. This module owns custody enforcement,
 * exact-head binding, verdict-to-event mapping, evidence-body construction,
 * and receipt writing -- not the review judgment.
 */
import type {
  OverseerReviewEvent,
  SubmitPullRequestReviewInput,
  SubmitPullRequestReviewResult,
} from './adapters/github-real-deps.ts';
import { readFile } from 'node:fs/promises';
import { createLogger } from '@archon/paths';
import { hasDistinctMergeIdentity } from './adapters/github-real-deps';
import { classifyRateLimitError } from './github-rate-limit';
import type { JudgeOutageKind } from './judge-ladder-health';
import { evidenceErrorLabel } from './pr-review-evaluator';
import { resolveMergeManagerMode } from './merge-manager';
import type { IndependentReviewFinding } from './independent-review-evidence.ts';
import {
  decideRemediation,
  type RemediationCandidateBody,
  type RemediationEmitResult,
  type RemediationRefusalReason,
} from './remediation-candidate';

const credentialLog = createLogger('overseer/pr-review-submit');

/** What the governed reviewer returns. */
export interface ReviewerVerdict {
  coverage?: BundleCoverage;
  /** true -> APPROVE; false -> REQUEST_CHANGES. */
  approved: boolean;
  /** Evidence. REQUIRED (non-empty) when approved === false. */
  summary: string;
  /** The head the reviewer actually examined. Must match the work item. */
  reviewedHeadSha: string;
  /**
   * The structured findings behind the verdict.
   *
   * Carried alongside `summary` because remediation classification must read
   * SEVERITY and per-finding text, which the flattened summary string has
   * already lost. Optional so existing reviewers that only produce a summary
   * keep working -- absent findings simply yield no remediation candidate,
   * which is the fail-closed direction.
   */
  findings?: readonly IndependentReviewFinding[];
  /**
   * True when CI checks on the bound head are not yet terminal, so no verdict
   * was formed. A non-terminal disposition -- MUST NOT be collapsed into
   * `approved: false` (that would be a REQUEST_CHANGES on checks-pending
   * grounds, the exact bug WO-HARNESS-OVERSEER-REVIEW-WAITS-FOR-CHECKS-01
   * fixes). The worker releases and retries the item on a later tick.
   */
  checksPending?: boolean;
  /** Names of checks still awaited when `checksPending` is true. */
  pendingChecks?: readonly string[];
  /**
   * Set when the required status-check contexts could not be read after the
   * configured attempt bound (#775). TERMINAL and NON-APPROVING: unlike
   * `checksPending` the item is not released for another try, and unlike
   * `approved: false` it is not a code rejection -- the reviewer found nothing
   * wrong, it could not see what CI is mandatory. The submit path posts a
   * COMMENT review carrying `summary` and finishes with
   * `blocked_required_contexts_unavailable`, which the worker escalates.
   */
  requiredContextsUnavailable?: boolean;
  /**
   * True when the judge process could not be reached at all -- the prompt
   * exceeded the argv limit (E2BIG), the binary failed to spawn, or every rung
   * timed out -- so no evidence was read and no verdict formed (#789).
   * NON-TERMINAL, exactly like `checksPending`: the item is released with a
   * backoff and retried. It must never collapse into `approved: false`, which
   * posted CHANGES_REQUESTED at the head with no stated reason on #776 and #786
   * on 2026-09-07.
   */
  transportError?: boolean;
  /**
   * True when the GitHub client exhausted its rate budget mid-review, so no
   * evidence could be read and no verdict formed (#782 part 2). NON-TERMINAL,
   * exactly like `checksPending`: the item is released with a backoff and
   * retried. It must never collapse into `approved: false` (REQUEST_CHANGES on
   * rate-limit grounds) nor into a terminal reviewer_failed, which is what
   * retired the review on #776 @c3935e09 on 2026-09-07.
   */
  rateLimited?: boolean;
  /** Absolute instant (ISO-8601) the budget refills; from the reset header. */
  retryAfter?: string;
  /** Safe error code (no detail) explaining the deferral, for the receipt. */
  reasonCode?: string;
  /** Milliseconds to wait before the item becomes claimable again. */
  retryAfterMs?: number;
  /** Supervisor-observed native execution evidence. Model output cannot populate this. */
  executionProof?: ReviewExecutionProof;
}

export interface ReviewExecutionContext {
  readonly requestId: string;
  readonly workerId: string;
  readonly fencingToken: number;
  readonly owner: string;
  readonly repo: string;
  readonly prNumber: number;
  readonly headSha: string;
  readonly checkoutPath: string;
  readonly reviewerIdentity: string;
  readonly rung: string;
  readonly checkPlanStatus: 'absent' | 'present' | 'unsafe';
  readonly checkPlan: readonly (readonly string[])[];
  /**
   * Set by the trusted worker when the exact-head checkout could not be
   * prepared or verified (for example review_checkout_identity_failure). The
   * review is then incomplete before any broker or model call.
   */
  readonly checkoutFailure?: string;
}

export interface ReviewExecutionProof {
  readonly requestId: string;
  readonly headSha: string;
  readonly treeSha: string;
  readonly cwd: string;
  readonly nativePolicy: 'codex_bubblewrap';
  readonly nativeVersion: string;
  readonly runtimeUid: number;
  readonly inspectionObserved: boolean;
  /** Durable receipt marker required when the exact-head repository declares no plan. */
  readonly check_plan: 'absent' | 'present';
  readonly checks: readonly {
    readonly argv: readonly string[];
    readonly cwd: string;
    readonly exitCode: number;
    readonly outputDigest: string;
    readonly startedAt: string;
    readonly endedAt: string;
  }[];
  readonly startedAt: string;
  readonly endedAt: string;
}

export interface ReviewWorkItem {
  correlationId: string;
  messageId: string;
  owner: string;
  repo: string;
  prNumber: number;
  /** The exact head this work item is bound to. */
  headSha: string;
  author: string;
  /** Present on dispatch-worker work only; constructed from the live claim, never its body. */
  executionContext?: ReviewExecutionContext;
}

export type SubmitDisposition =
  | 'approved'
  | 'changes_requested'
  | 'custody_conflict'
  | 'merge_custody_conflict'
  | 'stale_head'
  | 'reviewer_failed'
  | 'submission_failed'
  | 'checks_pending'
  /**
   * TERMINAL for THIS work item (#777 review finding, second pass). The head
   * under evaluation was superseded before a required-contexts BLOCK could be
   * recorded, so the block is suppressed -- it must never land on a head the
   * reviewer did not judge. But the item itself is finished: its payload is
   * bound to the now-dead SHA and nothing rewrites it, so releasing it would
   * make every later tick re-evaluate the same stale SHA and return
   * `superseded_head` again forever.
   *
   * The new head is NOT left unreviewed: ingest cancels every in-flight item
   * bound to a different SHA and enqueues a fresh item bound to the exact new
   * head. Unlike `checks_pending`, whose bound head is still live and therefore
   * worth retrying, there is nothing here left to retry.
   */
  | 'superseded_head'
  /**
   * TERMINAL, NEVER APPROVING (#775). The required status-check contexts could
   * not be read after the configured attempt bound, so the review is blocked
   * and a human is told. Only reachable once BOTH head gates have passed, so it
   * always binds to a head the reviewer actually evaluated and that is still
   * live. Distinct from `checks_pending` (non-terminal, retried) and from
   * `changes_requested` (a real code finding).
   */
  | 'blocked_required_contexts_unavailable'
  /**
   * NON-TERMINAL (#789). The judge process was never reached (E2BIG on the
   * prompt argument, spawn failure, or every rung timing out). Released with a
   * backoff and retried, exactly like `checks_pending` -- never terminal,
   * because terminating here posts a CHANGES_REQUESTED for a review that was
   * never actually performed.
   */
  | 'transport_error'
  /**
   * NON-TERMINAL (#782 part 2). The GitHub rate budget was exhausted mid-review.
   * Released with a backoff derived from the reset header and retried, exactly
   * like `checks_pending` -- never terminal, because terminating here retires a
   * review that was never actually performed and leaves the PR's stale verdict
   * standing with nothing to clear it.
   *
   * Deliberately distinct from `transport_error` even though both are
   * "no verdict was formed, come back later": a rate limit knows the exact
   * instant it clears (the reset header, carried in `retryAfter`) whereas a
   * transport failure only has a fixed backoff, and the two are worth telling
   * apart in the receipt when diagnosing why a review did not land.
   */
  | 'rate_limited'
  | 'review_incomplete'
  /**
   * WO-HARNESS-MERGE-GATES-01 Amendment 1: the PR is a draft (or its draft state could not be
   * read), so NO review is submitted -- a review queued before the PR was drafted must not land on
   * the draft (comicstoreos-provisioner PR 112, 2026-11-13). A CONFIRMED draft (reason
   * `pr_is_draft_before_judge` or `pr_is_draft_at_submit`, see isConfirmedDraftOutcome) is TERMINAL:
   * the worker retires the row and ready_for_review queues a fresh review under the after-draft key
   * (bdc-xo#7524). A failed draft read (`draft_recheck_failed:*`) is not proof and stays deferred.
   */
  | 'pr_is_draft';

/** A draft read as true before the judge ran: no reviewer call was made. */
export const DRAFT_BEFORE_JUDGE_REASON = 'pr_is_draft_before_judge';
/** A draft read as true at submit (drafted while the judge ran): the verdict is not posted. */
export const DRAFT_AT_SUBMIT_REASON = 'pr_is_draft_at_submit';

/**
 * True when a `pr_is_draft` outcome is a CONFIRMED draft (bdc-xo#7524). The worker retires such a
 * row instead of deferring it: a draft does not stop being a draft on a two-minute clock, so a
 * deferral re-ran the judge every two minutes with no end. When the PR is marked ready, the
 * ready_for_review event queues a fresh review, so retiring loses nothing. A failed draft read
 * (`draft_recheck_failed:*`) is not confirmed and stays a deferral.
 */
export function isConfirmedDraftOutcome(
  outcome: Pick<SubmitOutcome, 'disposition' | 'reason'>
): boolean {
  return (
    outcome.disposition === 'pr_is_draft' &&
    (outcome.reason === DRAFT_BEFORE_JUDGE_REASON || outcome.reason === DRAFT_AT_SUBMIT_REASON)
  );
}

export interface SubmitOutcome {
  disposition: SubmitDisposition;
  reason?: string;
  event?: OverseerReviewEvent;
  executionProof?: ReviewExecutionProof;
  githubReview?: SubmitPullRequestReviewResult['review'];
  /**
   * Present only on a changes_requested disposition. Reports whether the
   * verdict was handed back to Taskmaster and, when it was not, why it stopped
   * with a human instead.
   */
  remediation?: RemediationOutcome;
  /**
   * The review text the reviewer actually posted, for the terminal branches
   * that formed a verdict (`approved`, `changes_requested`, and the
   * `blocked_required_contexts_unavailable` COMMENT).
   *
   * WHY IT IS ON THE OUTCOME (#782 review finding, 2026-09-07): the worker
   * persists `result_body: JSON.stringify(outcome)`, and the same-head recheck
   * path has to decide whether a standing CHANGES_REQUESTED was caused by a
   * CHECK (auto-clearable by a green re-run) or by a CODE finding (not). That
   * question can only be answered from the reviewer's finding text -- and
   * before this field existed the text was never persisted ANYWHERE: not on the
   * outcome, and not on the submit receipt, whose recorded fields are
   * disposition/event/reason only. `reason` is absent on a clean
   * `changes_requested`, so `extractReviewSummary` returned null, every verdict
   * failed `verdictAuthorizesRecheck`, and BOTH the webhook path and the stale
   * sweep silently enqueued nothing -- the exact re-review this WO exists to
   * deliver.
   *
   * Deliberately NOT set on the non-terminal deferrals (`checks_pending`,
   * `rate_limited`, `transport_error`): no verdict was formed there, their
   * `summary` is the empty string, and `checks_pending` already authorizes a
   * recheck on its disposition alone.
   */
  summary?: string;
  /** Set only on `rate_limited`: when the item should become claimable again. */
  retryAfter?: string;
  /**
   * Milliseconds until the item is retried. Set on `transport_error`, and on
   * `rate_limited` as the duration form of `retryAfter`.
   */
  retryAfterMs?: number;
  /** Names of checks still awaited on a checks-pending deferral. */
  pendingChecks?: readonly string[];
}

export interface SubmitDeps {
  currentReviewRefs?(input: {
    owner: string;
    repo: string;
    prNumber: number;
  }): Promise<{ headSha: string; baseSha: string }>;
  reviewerIdentity: string;
  /** Runs the governed reviewer against an exact head. */
  runReviewer(work: ReviewWorkItem): Promise<ReviewerVerdict>;
  /** The existing Overseer App adapter's general review submission. */
  submitReview(input: SubmitPullRequestReviewInput): Promise<SubmitPullRequestReviewResult>;
  /**
   * Current head of the PR, re-read immediately before submission. A review
   * must never land on a head the reviewer did not examine.
   */
  currentHeadSha(input: { owner: string; repo: string; prNumber: number }): Promise<string>;
  /**
   * Whether the PR is a draft, re-read immediately before any review is submitted
   * (WO-HARNESS-MERGE-GATES-01 Amendment 1). The real wiring always provides it and throws when the
   * draft field is missing; a throw is a non-terminal deferral and nothing is submitted.
   */
  isDraft?(input: { owner: string; repo: string; prNumber: number }): Promise<boolean>;
  recordReceipt(input: {
    correlationId: string;
    messageId: string;
    owner: string;
    repo: string;
    prNumber: number;
    headSha: string;
    disposition: SubmitDisposition;
    event?: OverseerReviewEvent;
    reason?: string;
    /**
     * Carried onto the operator card so a human reading the escalation can
     * tell "handed back to Taskmaster, attempt 1" from "stopped here because a
     * blocking finding needs your judgment".
     */
    remediation?: RemediationOutcome;
    executionProof?: ReviewExecutionProof;
    githubReview?: SubmitPullRequestReviewResult['review'];
  }): Promise<void>;

  /**
   * True when a reviewer-outage COMMENT is already on this exact head, so a recheck during the
   * same outage does not post another. A failed read counts as "no": one repeated comment is
   * better than an outage nobody is told about.
   */
  outageCommentPosted?(work: ReviewWorkItem): Promise<boolean>;

  /** Revalidates the dispatch fence. Required for execution-context work. */
  hasCustody?(context: ReviewExecutionContext): Promise<boolean>;

  /** Durable pre-publication write. Approval is refused if this write fails. */
  recordExecutionProof?(input: {
    work: ReviewWorkItem;
    proof: ReviewExecutionProof;
  }): Promise<void>;

  /**
   * Hands a CHANGES_REQUESTED verdict back to Taskmaster as a remediation
   * PROPOSAL (WO-...-VERDICT-TO-TASKMASTER-REMEDIATION-01).
   *
   * OPTIONAL BY DESIGN. When absent, this module behaves exactly as it did
   * before: the review is submitted and the operator-card path is unchanged.
   * That keeps the existing escalation regression-safe and makes the hand-back
   * an additive capability rather than a rewrite of the review route.
   *
   * The implementation must return the attempts ALREADY made for this PR so
   * the cap can be enforced against durable state rather than a value this
   * module guesses. Returning nothing signals the counter was unavailable, and
   * the caller then declines to emit -- fail-closed.
   */
  countPriorRemediationAttempts?(input: {
    owner: string;
    repo: string;
    prNumber: number;
  }): Promise<number>;

  /**
   * Writes the remediation candidate onto the existing dispatch seam. Never
   * fires a builder: Taskmaster's budget, backoff, pause state, and
   * fire-eligibility still decide whether the proposal becomes work.
   *
   * Returns `claimed: false` when this attempt slot was already taken -- the
   * durable per-PR cap is enforced by a UNIQUE constraint on the attempt slot,
   * so a concurrent emitter can lose the race. Losing is a correct outcome, but
   * it must be REPORTED rather than reported as success, or an operator would
   * be told a fix was queued when this verdict queued nothing.
   */
  emitRemediationCandidate?(body: RemediationCandidateBody): Promise<RemediationEmitResult>;
}

/** What the remediation hand-back did, recorded on the receipt. */
export interface RemediationOutcome {
  readonly emitted: boolean;
  /** Present when emitted; identifies the attempt for audit. */
  readonly attempt?: number;
  /** Present when NOT emitted, so a human sees why it stopped with them. */
  readonly reason?:
    | RemediationRefusalReason
    | 'remediation_not_configured'
    | 'emit_failed'
    | 'attempt_slot_already_claimed';
}

/** Bounds the evidence body so a runaway reviewer cannot post an essay. */
const MAX_EVIDENCE_BODY = 60_000;

/** A check name from the PR's plan, reduced so it cannot break the line. */
function checkName(argv: readonly string[]): string {
  const base = (argv[0] ?? '').split('/').pop() ?? '';
  const safe = base.replace(/[^A-Za-z0-9._-]/g, '').slice(0, 40);
  return safe.length > 0 ? safe : 'check';
}

/**
 * The review depth, from the supervisor-captured check results only
 * (bdc-xo#7210). The model's free text cannot set or remove it. A count is
 * the number of check-plan commands that exited 0.
 */
export function buildReviewDepthLine(work: ReviewWorkItem, verdict: ReviewerVerdict): string {
  const ciOnly = (reason: string): string =>
    `Review depth: CI-only (local tests not run: ${reason})`;
  if (!work.executionContext) return ciOnly('no sandbox execution for this review');
  const proof = verdict.executionProof;
  if (!proof) return ciOnly('no execution proof');
  const failed = proof.checks.find(check => check.exitCode !== 0);
  if (failed) {
    const name = checkName(failed.argv);
    return ciOnly(
      failed.exitCode === 127
        ? `${name} not found, exit 127`
        : `${name} exited ${String(failed.exitCode)}`
    );
  }
  if (proof.checks.length === 0) return ciOnly('repository declares no review check plan');
  return `Review depth: local tests run (${String(proof.checks.length)} passed)`;
}

/**
 * Builds the review body. Always states the exact head so the review is
 * self-evidencing about what was examined, and the review depth.
 */
export function buildReviewBody(work: ReviewWorkItem, verdict: ReviewerVerdict): string {
  const header =
    `Independent review by the Overseer App at head \`${work.headSha}\`.\n` +
    buildReviewDepthLine(work, verdict);
  const coverage = verdict.coverage ? `\n\n${verdict.coverage.notice}` : '';
  // Only the code-built line above may state the depth (bdc-xo#7210).
  const summary = verdict.summary.trim().replace(/^([ \t>]*)Review depth:/gim, '$1Reviewer note:');
  // Reserve the header, depth and coverage ahead of model findings so the body
  // limit cannot erase them.
  const body = summary.length > 0 ? `${header}${coverage}\n\n${summary}` : header + coverage;
  return body.length > MAX_EVIDENCE_BODY ? body.slice(0, MAX_EVIDENCE_BODY) : body;
}

/** Why no review took place, per outage code (bdc-harness#1691). */
const REVIEWER_OUTAGE_CAUSE: Readonly<Record<JudgeOutageKind, string>> = {
  auth_expired: 'its sign-in has expired',
  usage_limit: 'it is out of usage',
  usage_limit_until: 'it is out of usage',
  provider_credits_exhausted: 'its provider credit is used up',
};

/** The outage code when the reviewer was out and judged nothing; null when anything was judged. */
function reviewerOutage(verdict: ReviewerVerdict): JudgeOutageKind | null {
  const code = verdict.reasonCode;
  if (verdict.approved || !code || (verdict.findings?.length ?? 0) > 0) return null;
  return Object.hasOwn(REVIEWER_OUTAGE_CAUSE, code) ? (code as JudgeOutageKind) : null;
}

/** True when a submit receipt body records an outage COMMENT that landed on `headSha`. */
export function isOutageCommentReceipt(receiptBody: string, headSha: string): boolean {
  let receipt: Record<string, unknown>;
  try {
    receipt = JSON.parse(receiptBody) as Record<string, unknown>;
  } catch {
    return false;
  }
  return (
    receipt.kind === 'pr_review_submit_receipt' &&
    receipt.headSha === headSha &&
    receipt.disposition === 'review_incomplete' &&
    receipt.event === 'COMMENT' &&
    Object.keys(REVIEWER_OUTAGE_CAUSE).some(code => receipt.reason === `indeterminate:${code}`)
  );
}

/**
 * Run the governed reviewer for one claimed work item and submit its verdict.
 *
 * Order is deliberate: custody first (never review our own PR), then the
 * reviewer, then a head re-read (a push during review invalidates the result),
 * then submission. Every terminal branch writes a receipt.
 */
export async function runAndSubmitReview(
  work: ReviewWorkItem,
  deps: SubmitDeps
): Promise<SubmitOutcome> {
  // CUSTODY: enforced here as well as at ingest, because a work item can be
  // claimed long after it was queued and this is the last point before a real
  // review lands.
  if (work.author?.toLowerCase() === deps.reviewerIdentity.toLowerCase()) {
    return finish(deps, work, work.headSha, {
      disposition: 'custody_conflict',
      reason: 'reviewer_is_pull_request_author',
    });
  }

  // MERGE-CUSTODY (M-153, RULED by John 2026-08-24: "the Review Gate reviews;
  // the Merge Manager merges" -- one identity never does both on the same PR).
  //
  // The question this gate answers is IDENTITY SEPARATION, not merge mode. A
  // review is safe to submit whenever the merge mutation will run as a
  // DIFFERENT GitHub identity than this reviewer, because then approving here
  // cannot let the same actor execute its own approval.
  //
  // Before the ruling this gate blocked on `mode === 'execute'` as a
  // conservative stand-in while M-153 was tabled. That stand-in outlived the
  // question: with the merge manager armed (the only mode that ever merges)
  // no review could be submitted, so no approval ever existed, so the merge
  // manager denied every PR for `review_gate_approval_missing_for_head`. The
  // two halves deadlocked and the machine merged nothing.
  //
  // STILL FAILS CLOSED: when no distinct merge identity is configured, the
  // merge octokit falls back to this same App, so review submission is
  // refused exactly as before.
  const mergeMode = resolveMergeManagerMode();
  if (mergeMode === 'execute' && !hasDistinctMergeIdentity()) {
    return finish(deps, work, work.headSha, {
      disposition: 'merge_custody_conflict',
      reason: 'merge_manager_shares_reviewer_identity_m153',
    });
  }

  // DRAFT BEFORE THE JUDGE (bdc-xo#7524, 7836510442). Ingest skips drafts, but an operator-forced
  // run_review reaches here without ingest. Judging a draft spends a reviewer run on a verdict that
  // can never be posted, so a confirmed draft stops here: no judge call, nothing submitted, and the
  // worker retires the row (isConfirmedDraftOutcome). A failed read is not proof of a draft, so it
  // falls through; the submit-time re-read below still guards the post.
  if (deps.isDraft) {
    let draftBeforeJudge = false;
    try {
      draftBeforeJudge = await deps.isDraft({
        owner: work.owner,
        repo: work.repo,
        prNumber: work.prNumber,
      });
    } catch (error) {
      const rateLimit = classifyRateLimitError(error);
      if (rateLimit) return rateLimitedOutcome(deps, work, 'draft_recheck', rateLimit);
    }
    if (draftBeforeJudge) {
      return finish(deps, work, work.headSha, {
        disposition: 'pr_is_draft',
        reason: DRAFT_BEFORE_JUDGE_REASON,
      });
    }
  }

  let verdict: ReviewerVerdict;
  try {
    verdict = await deps.runReviewer(work);
  } catch (error) {
    // A rate limit thrown out of the reviewer seam is a deferral, not a failure
    // (#782 part 2). Classified BEFORE `reviewer_failed`, which is terminal and
    // would retire a review that never ran.
    const rateLimit = classifyRateLimitError(error);
    if (rateLimit) {
      return finish(deps, work, work.headSha, {
        disposition: 'rate_limited',
        reason: `rate_limited:reviewer_threw:${rateLimit.kind}:${rateLimit.source}`,
        retryAfter: rateLimit.retryAfter,
        retryAfterMs: rateLimit.retryAfterMs,
      });
    }
    return finish(deps, work, work.headSha, {
      disposition: 'reviewer_failed',
      reason: `reviewer_error:${errorCode(error)}`,
    });
  }

  // TRANSPORT ERROR (#789): the judge was never reached, so no evidence was
  // read and no verdict formed. Submit nothing; the worker defers and retries.
  // Checked BEFORE the exact-head gates on purpose: nothing was evaluated, so
  // there is no reviewed head to compare and a stale-head classification here
  // would be false.
  if (verdict.transportError) {
    return finish(deps, work, work.headSha, {
      disposition: 'transport_error',
      reason: verdict.reasonCode
        ? `review_transport_error:${verdict.reasonCode}`
        : 'review_transport_error',
      ...(typeof verdict.retryAfterMs === 'number' ? { retryAfterMs: verdict.retryAfterMs } : {}),
    });
  }

  // RATE LIMITED (#782 part 2): no evidence was read and no verdict formed.
  // Submit nothing; the worker releases the claim with the reset-derived backoff
  // so the review resumes when the budget refills. Checked BEFORE the exact-head
  // gates for the same reason as TRANSPORT ERROR above: nothing was evaluated,
  // so there is no reviewed head to compare and a stale-head classification here
  // would be false.
  if (verdict.rateLimited) {
    return finish(deps, work, work.headSha, {
      disposition: 'rate_limited',
      reason: 'github_rate_limited',
      ...(verdict.retryAfter ? { retryAfter: verdict.retryAfter } : {}),
      ...(typeof verdict.retryAfterMs === 'number' ? { retryAfterMs: verdict.retryAfterMs } : {}),
    });
  }

  // CHECKS PENDING: CI on the bound head is not terminal yet, so no verdict was
  // formed. This is NOT a rejection -- submit nothing and let the worker release
  // and retry later. Nothing was evaluated, so there is no head to re-read/bind.
  if (verdict.checksPending) {
    return finish(deps, work, work.headSha, {
      disposition: 'checks_pending',
      reason: 'checks_not_terminal',
      ...(verdict.pendingChecks ? { pendingChecks: verdict.pendingChecks } : {}),
    });
  }

  // EXACT-HEAD BINDING: the reviewer must have examined the bound head.
  //
  // Both head gates run BEFORE the required-contexts block below. A blocked
  // outcome is TERMINAL, so recording it against a head the reviewer did not
  // actually evaluate -- or one the PR has already moved past -- would retire
  // the work item for a head nobody reviewed (#777 review finding). Every
  // terminal branch, approving or not, passes both gates first.
  if (verdict.reviewedHeadSha !== work.headSha) {
    // A stale evaluator result must never record a BLOCK against the bound
    // head. Report it as superseded: the block is suppressed, this item
    // finishes, and ingest's fresh item covers the head that is actually live.
    if (verdict.requiredContextsUnavailable) {
      return finish(deps, work, work.headSha, {
        disposition: 'superseded_head',
        reason: 'reviewer_examined_different_head_before_required_contexts_block',
      });
    }
    return finish(deps, work, work.headSha, {
      disposition: 'stale_head',
      reason: 'reviewer_examined_different_head',
    });
  }

  // A push during review invalidates the verdict; do not land it on a head
  // nobody reviewed.
  let liveHead: string;
  try {
    liveHead = await deps.currentHeadSha({
      owner: work.owner,
      repo: work.repo,
      prNumber: work.prNumber,
    });
  } catch (error) {
    // A rate limit or the local pool gate on the head re-read is a deferral,
    // not a failure (WO-HARNESS-OVERSEER-REVIEW-TRIGGER-01). The re-read never
    // reached a head, so nothing was submitted and the verdict is not lost:
    // the worker re-queues this item for when the budget refills, and the next
    // attempt re-evaluates the same bound head. Terminating here retired five
    // PRs' reviews on 2026-11-01 with nothing to re-arm them.
    const rateLimit = classifyRateLimitError(error);
    if (rateLimit) return rateLimitedOutcome(deps, work, 'head_recheck', rateLimit);
    return finish(deps, work, work.headSha, {
      disposition: 'submission_failed',
      reason: `head_recheck_failed:${errorCode(error)}`,
    });
  }
  if (liveHead !== work.headSha) {
    // The PR moved while we were evaluating. For a required-contexts BLOCK this
    // matters more than for an ordinary verdict: a BLOCK is a lasting verdict,
    // and landing it here would record it against head A while head B is what
    // the PR now is. Report it as superseded so the block is suppressed. This
    // item still finishes -- head B is covered by the item ingest enqueues for
    // it, not by re-running this one against a SHA that no longer exists.
    if (verdict.requiredContextsUnavailable) {
      return finish(deps, work, work.headSha, {
        disposition: 'superseded_head',
        reason: 'head_advanced_before_required_contexts_block',
      });
    }
    return finish(deps, work, work.headSha, {
      disposition: 'stale_head',
      reason: 'head_advanced_during_review',
    });
  }

  // NO REVIEW ON A DRAFT (WO-HARNESS-MERGE-GATES-01 Amendment 1). The draft check at ingest
  // (pr-review-ingest.ts) reads the webhook payload when the review is QUEUED; a PR drafted while the
  // review waited would otherwise receive it. Re-read here, after both head gates and before EVERY
  // submit below. A draft submits nothing and the worker retires the row (isConfirmedDraftOutcome);
  // a draft state that cannot be read submits nothing and is deferred.
  if (deps.isDraft) {
    let draft: boolean;
    try {
      draft = await deps.isDraft({ owner: work.owner, repo: work.repo, prNumber: work.prNumber });
    } catch (error) {
      const rateLimit = classifyRateLimitError(error);
      if (rateLimit) return rateLimitedOutcome(deps, work, 'draft_recheck', rateLimit);
      return finish(deps, work, work.headSha, {
        disposition: 'pr_is_draft',
        reason: `draft_recheck_failed:${errorCode(error)}`,
      });
    }
    if (draft) {
      return finish(deps, work, work.headSha, {
        disposition: 'pr_is_draft',
        reason: DRAFT_AT_SUBMIT_REASON,
      });
    }
  }

  // Execution qualification runs AFTER both head gates: an incomplete review
  // of a head the PR has already moved past is stale, not incomplete, and a
  // rate-limited or pool-gated head re-read stays a deferral (#1400). Nothing
  // is published before this point, so the ordering never lets an
  // unqualified verdict reach GitHub.
  if (work.executionContext && !qualifiesExecution(work.executionContext, verdict.executionProof)) {
    return submitIncomplete(
      work,
      deps,
      verdict.reasonCode ?? 'sandbox_execution_proof_missing_or_invalid'
    );
  }

  if (work.executionContext) {
    const ownsFence = deps.hasCustody ? await deps.hasCustody(work.executionContext) : false;
    if (!ownsFence) {
      return finish(deps, work, work.headSha, {
        disposition: 'custody_conflict',
        reason: 'dispatch_fence_lost_before_publication',
      });
    }
  }

  // REQUIRED CONTEXTS UNAVAILABLE (#775): bounded deferral has been exhausted,
  // and the head the reviewer evaluated is confirmed to still be the live head.
  // Post a COMMENT so the PR itself says why it is blocked, then finish with a
  // terminal non-approving disposition the worker escalates. Submission failure
  // must NOT convert this into a retry or an approval, so the disposition is
  // preserved either way -- the escalation is what guarantees a human sees it.
  if (verdict.requiredContextsUnavailable) {
    let submitted = false;
    let submitMessage: string | undefined;
    try {
      const result = await deps.submitReview({
        owner: work.owner,
        repo: work.repo,
        number: work.prNumber,
        event: 'COMMENT',
        body: buildReviewBody(work, verdict),
        commitId: work.headSha,
      });
      submitted = result.submitted;
      submitMessage = result.message;
    } catch (error) {
      submitMessage = errorCode(error);
    }
    return finish(deps, work, work.headSha, {
      disposition: 'blocked_required_contexts_unavailable',
      reason: submitted
        ? 'required_contexts_unavailable_blocked'
        : `required_contexts_unavailable_blocked:comment_failed:${submitMessage ?? 'unknown'}`,
      event: 'COMMENT',
      ...summaryField(verdict),
    });
  }

  // evidence_error is a COMMENT that names the missing evidence. It never
  // approves and it is not handed back as a code rejection. Other
  // INDETERMINATE codes continue through REQUEST_CHANGES below.
  const missingEvidence = evidenceErrorLabel(verdict.reasonCode);
  if (missingEvidence) {
    let submitted = false;
    let submitMessage: string | undefined;
    try {
      const result = await deps.submitReview({
        owner: work.owner,
        repo: work.repo,
        number: work.prNumber,
        event: 'COMMENT',
        body: buildReviewBody(work, verdict),
        commitId: work.headSha,
      });
      submitted = result.submitted;
      submitMessage = result.message;
    } catch (error) {
      submitMessage = errorCode(error);
    }
    const reason = `indeterminate:evidence_error:${missingEvidence}`;
    // A COMMENT that never landed is a submission failure. Keeping
    // review_incomplete plus the no-findings summary would authorize a
    // same-head recheck for a review that was not posted. The posted form
    // keeps both; the failed form keeps neither.
    if (!submitted) {
      return finish(deps, work, work.headSha, {
        disposition: 'submission_failed',
        reason: `${reason}:comment_failed:${submitMessage ?? 'unknown'}`,
        event: 'COMMENT',
      });
    }
    return finish(deps, work, work.headSha, {
      disposition: 'review_incomplete',
      reason,
      event: 'COMMENT',
      ...summaryField(verdict),
    });
  }

  // REVIEWER OUTAGE (bdc-harness#1691): nobody read the code, so nothing may block the PR and there
  // is nothing for Taskmaster to fix. One COMMENT per head says so. The outcome keeps the
  // no-findings summary, so a check that completes later can have the same head reviewed.
  const outage = reviewerOutage(verdict);
  if (outage) {
    const reason = `indeterminate:${outage}`;
    const alreadyPosted = await deps.outageCommentPosted?.(work).catch(() => false);
    if (alreadyPosted) {
      return finish(deps, work, work.headSha, {
        disposition: 'review_incomplete',
        reason: `${reason}:already_commented`,
        ...summaryField(verdict),
      });
    }
    let failure: string | undefined;
    try {
      const result = await deps.submitReview({
        owner: work.owner,
        repo: work.repo,
        number: work.prNumber,
        event: 'COMMENT',
        body:
          `No review took place at head \`${work.headSha}\`: the automatic reviewer could not run, ` +
          `because ${REVIEWER_OUTAGE_CAUSE[outage]}. This is not a finding and not an approval.\n\n` +
          verdict.summary.trim(),
        commitId: work.headSha,
      });
      if (!result.submitted) failure = result.message ?? 'unknown';
    } catch (error) {
      const rateLimit = classifyRateLimitError(error);
      if (rateLimit) return rateLimitedOutcome(deps, work, 'submit', rateLimit);
      failure = errorCode(error);
    }
    return finish(
      deps,
      work,
      work.headSha,
      failure === undefined
        ? { disposition: 'review_incomplete', reason, event: 'COMMENT', ...summaryField(verdict) }
        : {
            disposition: 'submission_failed',
            reason: `${reason}:comment_failed:${failure}`,
            event: 'COMMENT',
          }
    );
  }

  const event: OverseerReviewEvent = verdict.approved ? 'APPROVE' : 'REQUEST_CHANGES';
  const body = buildReviewBody(work, verdict);

  if (work.executionContext) {
    const leak = await findCredentialInReviewBody(body);
    if (leak) {
      // Name the matched kind and field, never the value (bdc-xo#5550).
      credentialLog.warn(
        { prNumber: work.prNumber, repo: work.repo, kind: leak.kind, field: leak.field },
        'review_body_credential_leak'
      );
      return submitIncomplete(work, deps, 'review_body_credential_leak');
    }
  }

  if (work.executionContext && verdict.approved) {
    if (!deps.recordExecutionProof || !verdict.executionProof) {
      return submitIncomplete(work, deps, 'execution_proof_store_unavailable');
    }
    try {
      await deps.recordExecutionProof({ work, proof: verdict.executionProof });
    } catch (error) {
      return submitIncomplete(work, deps, `execution_proof_store_failed:${errorCode(error)}`);
    }
    const ownsFence = deps.hasCustody ? await deps.hasCustody(work.executionContext) : false;
    if (!ownsFence) {
      return finish(deps, work, work.headSha, {
        disposition: 'custody_conflict',
        reason: 'dispatch_fence_lost_immediately_before_post',
      });
    }
  }

  // A rejection with no evidence is not actionable; refuse before the call.
  if (!verdict.approved && verdict.summary.trim().length === 0) {
    return finish(deps, work, work.headSha, {
      disposition: 'submission_failed',
      reason: 'request_changes_missing_evidence',
      event,
    });
  }

  let submission: SubmitPullRequestReviewResult;
  if (verdict.coverage) {
    try {
      if (!deps.currentReviewRefs) throw new Error('freshness_unavailable');
      const refs = await deps.currentReviewRefs({
        owner: work.owner,
        repo: work.repo,
        prNumber: work.prNumber,
      });
      if (refs.headSha !== work.headSha || refs.baseSha !== verdict.coverage.baseSha)
        throw new Error('refs_changed');
    } catch {
      return finish(deps, work, work.headSha, {
        disposition: 'stale_head',
        reason: 'bundle_coverage_refs_unavailable_or_changed',
      });
    }
  }
  try {
    submission = await deps.submitReview({
      owner: work.owner,
      repo: work.repo,
      number: work.prNumber,
      event,
      body,
      // The exact head this work item is bound to -- the SAME sha the
      // reviewer verdict was already checked against above. Never the
      // live/current head; a push during review is caught by the
      // stale-head check before this call is ever reached.
      commitId: work.headSha,
    });
  } catch (error) {
    // A rate-limit answer (or the local pool gate) means GitHub did not create
    // the review, so retrying later cannot double-post. Any other throw stays
    // terminal: its outcome on GitHub is unknown.
    const rateLimit = classifyRateLimitError(error);
    if (rateLimit) return rateLimitedOutcome(deps, work, 'submit', rateLimit);
    return finish(deps, work, work.headSha, {
      disposition: 'submission_failed',
      reason: `submit_threw:${errorCode(error)}`,
      event,
    });
  }

  if (!submission.submitted) {
    return finish(deps, work, work.headSha, {
      disposition: 'submission_failed',
      reason: submission.message ?? 'submit_rejected',
      event,
    });
  }

  if (
    work.executionContext &&
    verdict.approved &&
    (submission.review?.state !== 'APPROVED' || submission.review.commitSha !== work.headSha)
  ) {
    return finish(deps, work, work.headSha, {
      disposition: 'review_incomplete',
      reason: 'github_approval_response_unqualified',
      event: 'APPROVE',
      executionProof: verdict.executionProof,
    });
  }

  if (verdict.approved) {
    // summaryField is REQUIRED here, not optional polish. Splitting the
    // approved branch out of the shared terminal return dropped it (PR #740
    // round 6 [minor]), which silently removed the reviewer's text from every
    // successful approval outcome -- the same text #782 added so the same-head
    // recheck path can tell a CHECK-caused verdict from a CODE finding.
    return finish(deps, work, work.headSha, {
      disposition: 'approved',
      event,
      executionProof: verdict.executionProof,
      githubReview: submission.review,
      ...summaryField(verdict),
    });
  }

  // THE MISSING ARROW. The review has landed as REQUEST_CHANGES; without this
  // the loop ended here and the finding waited on a human mailbox. Hand it
  // back to Taskmaster, which decides whether it actually becomes work.
  const remediation = await handBackToTaskmaster(work, verdict, deps);
  return finish(deps, work, work.headSha, {
    disposition: 'changes_requested',
    event,
    remediation,
    ...summaryField(verdict),
    // #847: an INDETERMINATE posted as REQUEST_CHANGES names its code on the
    // receipt too. Only set when the reviewer supplied one; a real code finding
    // has no reasonCode and its receipt shape is unchanged.
    ...(!verdict.approved && verdict.reasonCode
      ? { reason: `indeterminate:${verdict.reasonCode}` }
      : {}),
  });
}

/**
 * Credential shapes that must never appear in a review body (bdc-xo#5550 narrowed the guard).
 *
 * The earlier pattern, `sk-[A-Za-z0-9_-]{20,}` with the case-insensitive flag and no left
 * boundary, matched inside ordinary names: any work-order id or branch name containing the
 * letters "sk" followed by a hyphen and 20 more name characters (for example a desk or task id
 * with a long kebab-case tail), so the Overseer refused its own review of any pull request that
 * named that work order (five heads of bdc-xo PR 5518). A real token is matched by its prefix, a
 * left boundary, a realistic minimum length and, where the prefix is ambiguous, its character mix:
 *
 * - `ghp_`, `gho_`, `ghu_`, `ghs_`, `ghr_` (36 characters in reality) and `github_pat_` (82):
 *   distinctive prefixes, at least 30 characters after them;
 * - `sk-` (OpenAI and Anthropic keys are 40 characters or more): at least 32 characters after the
 *   prefix, a digit and a letter, and Shannon entropy of at least 4.1 bits per character (random
 *   base62 is 4.4 and up; kebab-case words and work-order ids are below 4.0);
 * - `Bearer <value>`: at least 24 characters, a digit and a letter, entropy of at least 3.3 (a
 *   hex secret is about 3.9).
 */
const PREFIXED_TOKEN_SHAPE =
  /(?<![A-Za-z0-9])(?:gh[pousr]_[A-Za-z0-9_]{30,}|github_pat_[A-Za-z0-9_]{30,})/;
const SK_KEY_CANDIDATE = /(?<![A-Za-z0-9])sk-([A-Za-z0-9_-]{32,})/g;
const BEARER_CANDIDATE = /(?<![A-Za-z0-9])Bearer\s+([A-Za-z0-9._~+/-]{24,})/gi;

function shannonEntropy(value: string): number {
  const counts = new Map<string, number>();
  for (const char of value) counts.set(char, (counts.get(char) ?? 0) + 1);
  let entropy = 0;
  for (const count of counts.values()) {
    const p = count / value.length;
    entropy -= p * Math.log2(p);
  }
  return entropy;
}

function hasDigitAndLetter(value: string): boolean {
  return /[0-9]/.test(value) && /[A-Za-z]/.test(value);
}

/** True when `body` holds a string shaped like a real credential. Exported for tests. */
export function bodyHasCredentialShape(body: string): boolean {
  if (PREFIXED_TOKEN_SHAPE.test(body)) return true;
  for (const match of body.matchAll(SK_KEY_CANDIDATE)) {
    const candidate = match[1] ?? '';
    if (hasDigitAndLetter(candidate) && shannonEntropy(candidate) >= 4.1) return true;
  }
  for (const match of body.matchAll(BEARER_CANDIDATE)) {
    const candidate = match[1] ?? '';
    if (hasDigitAndLetter(candidate) && shannonEntropy(candidate) >= 3.3) return true;
  }
  return false;
}

/** A login-file field whose NAME says it holds a secret (tokens, keys, passwords), or a JWT. */
const SECRET_FIELD_NAME = /(?:token|secret|key|password|credential)/i;
const JWT_SHAPE = /^eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;

/**
 * Collect the secret-valued strings of the login file with their field paths. Identifiers that are
 * not secrets (issuer URL, client id, account id, refresh timestamp) are skipped: before bdc-xo#5550
 * every string of 20 characters or more counted, so ordinary repeated text could trip the guard.
 */
function collectSecretStrings(
  value: unknown,
  path: string,
  into: { field: string; value: string }[]
): void {
  if (typeof value === 'string') {
    const leaf = path.split('.').pop() ?? '';
    if (value.length >= 20 && (SECRET_FIELD_NAME.test(leaf) || JWT_SHAPE.test(value)))
      into.push({ field: path, value });
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) => {
      collectSecretStrings(item, `${path}[${index}]`, into);
    });
    return;
  }
  if (value && typeof value === 'object') {
    for (const [key, item] of Object.entries(value as Record<string, unknown>))
      collectSecretStrings(item, path ? `${path}.${key}` : key, into);
  }
}

export interface CredentialMatch {
  kind: 'generic_shape' | 'login_field';
  /** The login-file field NAME that matched; never the value. */
  field?: string;
}

/** Parent-only final egress guard for the reviewer's accepted residual-risk login. */
export async function findCredentialInReviewBody(
  body: string,
  loginPath = '/home/appuser/.codex/auth.json'
): Promise<CredentialMatch | null> {
  if (bodyHasCredentialShape(body)) return { kind: 'generic_shape' };
  try {
    const login = JSON.parse(await readFile(loginPath, 'utf8')) as unknown;
    const secrets: { field: string; value: string }[] = [];
    collectSecretStrings(login, '', secrets);
    const hit = secrets.find(secret => body.includes(secret.value));
    return hit ? { kind: 'login_field', field: hit.field } : null;
  } catch {
    // Missing reviewer auth is handled by the broker. The generic shape guard
    // remains active for test and bootstrap environments without this file.
    return null;
  }
}

function qualifiesExecution(
  context: ReviewExecutionContext,
  proof: ReviewExecutionProof | undefined
): proof is ReviewExecutionProof {
  if (proof?.requestId !== context.requestId || proof.headSha !== context.headSha) return false;
  if (!proof.inspectionObserved || proof.nativePolicy !== 'codex_bubblewrap') return false;
  if (!Number.isInteger(proof.runtimeUid) || proof.runtimeUid === 0 || !proof.treeSha || !proof.cwd)
    return false;
  if (context.checkPlanStatus === 'unsafe') return false;
  if (proof.check_plan !== context.checkPlanStatus) return false;
  if (proof.checks.length !== context.checkPlan.length) return false;
  return proof.checks.every(
    (check, index) =>
      check.exitCode === 0 &&
      check.outputDigest.length > 0 &&
      JSON.stringify(check.argv) === JSON.stringify(context.checkPlan[index])
  );
}

export async function submitIncomplete(
  work: ReviewWorkItem,
  deps: SubmitDeps,
  reason: string
): Promise<SubmitOutcome> {
  const body = `Review incomplete: ${reason}. No approval was recorded.`;
  let suffix = '';
  try {
    const result = await deps.submitReview({
      owner: work.owner,
      repo: work.repo,
      number: work.prNumber,
      event: 'COMMENT',
      body,
      commitId: work.headSha,
    });
    if (!result.submitted) suffix = `:comment_failed:${result.message ?? 'unknown'}`;
  } catch (error) {
    suffix = `:comment_failed:${errorCode(error)}`;
  }
  return finish(deps, work, work.headSha, {
    disposition: 'review_incomplete',
    reason: `${reason}${suffix}`,
    event: 'COMMENT',
    summary: body,
  });
}

/**
 * Turn a rejected verdict into a remediation proposal for Taskmaster.
 *
 * NEVER THROWS. A failure to hand back must not convert a successfully
 * submitted review into a failed submission -- the review is already on the PR
 * and that fact must survive. Every failure path degrades to "not emitted" with
 * a stated reason, which routes the finding to a human: the same place it went
 * before this capability existed.
 */
async function handBackToTaskmaster(
  work: ReviewWorkItem,
  verdict: ReviewerVerdict,
  deps: SubmitDeps
): Promise<RemediationOutcome> {
  if (!deps.emitRemediationCandidate || !deps.countPriorRemediationAttempts) {
    return { emitted: false, reason: 'remediation_not_configured' };
  }

  let priorAttempts: number;
  try {
    priorAttempts = await deps.countPriorRemediationAttempts({
      owner: work.owner,
      repo: work.repo,
      prNumber: work.prNumber,
    });
  } catch {
    // Cannot prove we are under the cap -> must not emit. An unbounded
    // reviewer-fix-reviewer loop is the exact failure this WO must not create.
    return { emitted: false, reason: 'emit_failed' };
  }

  const decision = decideRemediation({
    owner: work.owner,
    repo: work.repo,
    prNumber: work.prNumber,
    headSha: work.headSha,
    verdict: 'CHANGES_REQUESTED',
    findings: verdict.findings ?? [],
    verdictBody: buildReviewBody(work, verdict),
    priorAttempts,
    owningLane: work.author || null,
  });

  if (!decision.emit) return { emitted: false, reason: decision.reason };

  let result: RemediationEmitResult;
  try {
    result = await deps.emitRemediationCandidate(decision.body);
  } catch {
    return { emitted: false, reason: 'emit_failed' };
  }
  // Losing the race for an attempt slot means another rejected review already
  // queued this attempt. The cap held; this verdict simply created no work, and
  // saying so keeps the receipt honest.
  if (!result.claimed) {
    return { emitted: false, reason: 'attempt_slot_already_claimed' };
  }
  // Report the slot the fence ACTUALLY claimed, not the attempt this delivery
  // predicted: a concurrent racer may have taken an earlier slot, and a receipt
  // that disagrees with the durable row is a false audit trail (PR #740 round 5
  // [minor]). Falling back to the prediction only if the emitter omitted it.
  return { emitted: true, attempt: result.attempt ?? decision.body.attempt };
}

/**
 * The reviewer's posted text, as an optional outcome field.
 *
 * Only emitted when the verdict actually carries text, so an outcome never
 * gains an empty `summary` key that a consumer could mistake for evidence. The
 * spread form keeps every terminal branch's shape identical to what it was
 * before this field existed when there is nothing to carry.
 */
function summaryField(verdict: ReviewerVerdict): { summary?: string } {
  const summary = verdict.summary?.trim() ?? '';
  return summary.length > 0 ? { summary } : {};
}

/**
 * The non-terminal `rate_limited` outcome for a GitHub call made AFTER the
 * reviewer ran (head re-read or review submission). The worker defers the
 * item to `retryAfter`; the reason names which call was refused.
 */
function rateLimitedOutcome(
  deps: SubmitDeps,
  work: ReviewWorkItem,
  stage: 'head_recheck' | 'draft_recheck' | 'submit',
  rateLimit: NonNullable<ReturnType<typeof classifyRateLimitError>>
): Promise<SubmitOutcome> {
  return finish(deps, work, work.headSha, {
    disposition: 'rate_limited',
    reason: `rate_limited:${stage}:${rateLimit.kind}:${rateLimit.source}`,
    retryAfter: rateLimit.retryAfter,
    retryAfterMs: rateLimit.retryAfterMs,
  });
}

function errorCode(error: unknown): string {
  if (error instanceof Error && error.message) return error.message.slice(0, 120);
  return 'unknown_error';
}

async function finish(
  deps: SubmitDeps,
  work: ReviewWorkItem,
  headSha: string,
  outcome: SubmitOutcome
): Promise<SubmitOutcome> {
  try {
    await deps.recordReceipt({
      correlationId: work.correlationId,
      messageId: work.messageId,
      owner: work.owner,
      repo: work.repo,
      prNumber: work.prNumber,
      headSha,
      disposition: outcome.disposition,
      ...(outcome.event ? { event: outcome.event } : {}),
      ...(outcome.reason ? { reason: outcome.reason } : {}),
      ...(outcome.remediation ? { remediation: outcome.remediation } : {}),
      ...(outcome.executionProof ? { executionProof: outcome.executionProof } : {}),
      ...(outcome.githubReview ? { githubReview: outcome.githubReview } : {}),
    });
  } catch {
    // A posted approval whose actual response cannot be made durable is
    // unknown and must never be presented to downstream code as qualified.
    if (outcome.disposition === 'approved') {
      return {
        ...outcome,
        disposition: 'review_incomplete',
        reason: 'github_approval_response_receipt_failed',
      };
    }
  }
  // The retry instant is part of the outcome, not the receipt: the worker reads
  // it off the return value to schedule the deferral.
  return outcome;
}
import type { BundleCoverage } from './bundle-review-proof';
