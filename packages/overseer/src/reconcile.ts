import { matchesWoToken } from './wo-token';
import type { ResolveOriginatingWoId } from './sibling-wo-id';
import { resolveProjectBase } from './project-bases';
import { MERGE_HOLD_LABEL } from './merge-holds';

const log: ReconcileLogger = {
  warn(fields, message) {
    console.warn('[overseer/reconcile]', message, fields);
  },
  info(fields, message) {
    console.info('[overseer/reconcile]', message, fields);
  },
};

export const RECONCILE_ACTION = 'reconcile_close';
export const RECONCILE_SKIP_ACTION = 'reconcile_skip_noted';
export const RECONCILE_HOLD_OPEN_ACTION = 'reconcile_hold_open_noted';
/**
 * A merged PR on its project base declared a WO (manifest `WO:` line) but carried
 * NO closing keyword for that WO's tracker, so reconcile did not close it and
 * neither did GitHub. One deduplicated audit row records the gap; the tracker is
 * left OPEN (a declaration is not completion evidence -- only a closing keyword is).
 */
export const RECONCILE_KEYWORD_MISSING_ACTION = 'reconcile_keyword_missing_noted';
/**
 * MERGED IS NOT DONE (WO-HARNESS-STAGING-CLOSES-LINK-01 amendment A1; John
 * 2026-10-15 "DONE = tested live, not merged"). A keyword merge on the project
 * base marks the tracker `status:merged` and leaves it OPEN; one row with this
 * action records the mark so a rescan never repeats it.
 */
export const RECONCILE_MERGED_ACTION = 'reconcile_merged_noted';
/**
 * A merged PR closed another OPEN PR that declares the same WO. One row per
 * sibling so a later pass does not comment or close again.
 */
export const RECONCILE_SUPERSEDE_ACTION = 'reconcile_supersede_close';
/** Action-record class for a tracker closed by a LIVE-PROOF comment. */
export const RECONCILE_LIVE_PROOF_CLASS = 'live_proof';
export const MERGED_LABEL = 'status:merged';
/** Claim labels removed when a tracker is marked merged. */
export const STALE_STATUS_LABELS = ['status:building', 'status:review'] as const;
/** Hidden marker in the merged comment; a LIVE-PROOF only counts after it. */
export const MERGED_MARKER = '<!-- overseer:merged-not-done -->';
/** `LIVE-PROOF <evidence>` on a line of its own; evidence must be non-empty. */
export const LIVE_PROOF_PATTERN = /^[ \t]*LIVE-PROOF[ \t]+(\S.*)$/;
const DEFAULT_LIVE_PROOF_AUTHORS = ['bluedevilcollectibles'];
/** Action-record class for a tracker closed by a merged-PR closing keyword on the project base. */
export const RECONCILE_CLOSES_KEYWORD_CLASS = 'closes_keyword';
/** Action-record class for the non-close reconcile audit rows (skip/hold/keyword-missing). */
export const RECONCILE_TRACKER_CLASS = 'tracker_reconcile';
export const WO_STEM_PATTERN = /\bWO-[A-Z0-9]+(?:-[A-Z0-9]+)*-[0-9]{2}\b/g;
/**
 * `Reconcile-Skip: <WO-ID>[, <WO-ID> ...]` on a line of its own. The keyword
 * matches in any case; the id list may be comma and/or space separated. Line
 * anchored so a sentence that merely TALKS about the marker does not fire it.
 * Tolerates CRLF bodies (GitHub returns `\r\n` for PRs edited in the web UI).
 */
export const RECONCILE_SKIP_PATTERN = /^reconcile-skip[ \t]*:[ \t]*(\S.*)$/i;
/**
 * Manifest v2 `WO: <WO-ID>` declaration line. The PR body manifest is the
 * canonical completion record (CLAUDE.md Rule 2), so when a PR declares its
 * WO(s) this way, that list -- not every stem mentioned in prose -- is what the
 * PR is evidence for. See classifyPullRequestStems.
 */
export const WO_DECLARATION_PATTERN = /^WO[ \t]*:[ \t]*(\S.*)$/i;
const DEFAULT_ORG = 'thinmansoftware';
const DEFAULT_TRACKER_REPO = 'bdc-xo';
const DEFAULT_LOOKBACK_DAYS = 14;
/**
 * Lower bound on the merged-PR rescan window. `since` is the EARLIER of the
 * cursor (date of the newest reconcile_close) and today minus this floor, so a PR
 * that merged a few days before the newest close is still re-scanned. The existing
 * re-close / already-closed guards make the rescan idempotent. Env-overridable.
 */
const RECONCILE_MIN_LOOKBACK_DAYS = Number(process.env.RECONCILE_MIN_LOOKBACK_DAYS ?? 7);
const DONE_LABEL = 'wo:done';

export interface ReconcileMergedPullRequest {
  owner: string;
  repo: string;
  number: number;
  title: string;
  body?: string | null;
  htmlUrl: string;
  state: 'open' | 'closed';
  merged: boolean;
  mergeCommitSha?: string | null;
  mergedAt?: string | null;
  /**
   * The branch this PR merged into (GitHub `base.ref`). Optional for backward
   * compatibility; when absent the PR matches no project base, so it closes
   * nothing (fail-safe). searchMergedPullRequests always records it.
   */
  baseRef?: string | null;
}

export type ReconcileOpenPullRequest = Pick<
  ReconcileMergedPullRequest,
  'owner' | 'repo' | 'number' | 'title' | 'body' | 'htmlUrl'
>;

/**
 * One OPEN pull request in the merged PR's repository, for the supersede pass.
 * `headRepository` is null when the head repo cannot be verified (deleted fork).
 */
export interface ReconcileRepoOpenPullRequest {
  number: number;
  body?: string | null;
  headRefName: string;
  headSha: string | null;
  labels: readonly string[] | null;
  isDraft: boolean;
  headRepository: { owner: string; repo: string } | null;
  /**
   * ISO creation time of the open PR. Optional for readers that predate the
   * field; a missing or unparseable time is not created-before-merge.
   */
  createdAt?: string | null;
}

interface SupersessionHead {
  headSha: string;
  baseSha: string;
  baseRef: string;
}

interface SupersessionTarget {
  owner: string;
  repo: string;
  number: number;
}

interface SupersessionCommit {
  sha: string;
  tree: { sha: string };
  parents: { sha: string }[];
}

export interface ReconcileTrackerIssue {
  owner: string;
  repo: string;
  number: number;
  title: string;
  state: 'open' | 'closed';
  /**
   * ISO creation time of the tracker issue. Optional for backward
   * compatibility; when present, a PR merged before the tracker existed is
   * never completion evidence for it (anchor: bdc-xo #4344, created
   * 2026-11-03T01:51Z, closed two minutes later on PR 4326 merged 11/02 20:15Z).
   */
  createdAt?: string | null;
}

/**
 * Result of a capped, paginated GitHub read. `truncated` is true when the page cap
 * was reached on a full page (more may exist) or a page was malformed, so the
 * items cannot be treated as complete. Every decision that reads one takes its
 * no-change path when truncated (reopen: leave closed; mark: leave unmarked;
 * close: leave open).
 */
export interface PagedRead<T> {
  items: T[];
  truncated: boolean;
}

/** Close-event history verdict for the A2.1 reopen. */
export interface CloseEventRead {
  closedByThisPr: boolean;
  truncated: boolean;
}

export interface ReconcileTrackerComment {
  author: string;
  body: string;
  htmlUrl: string;
  createdAt: string;
}

export interface ReconcileActionRecord {
  prRef: string;
  woId: string;
  class: string;
  action: string;
  result: string;
}

export interface ReconcileLogger {
  warn(fields: Record<string, unknown>, message: string): void;
  info?(fields: Record<string, unknown>, message: string): void;
}

export interface ReconcileDeps {
  readCursor?: () => Promise<string | null>;
  searchMergedPullRequests: (input: {
    org: string;
    since: string;
  }) => Promise<ReconcileMergedPullRequest[]>;
  /** Optional scope is fresh for each run; default reads share only that run's snapshot. */
  findTrackerIssueByStem: (stem: string, scope?: object) => Promise<ReconcileTrackerIssue | null>;
  /**
   * Resolve a tracker issue by its issue NUMBER in the tracker repo. Used by the
   * keyword-close path: a closing keyword references an issue number, not a stem.
   * Shares the per-run snapshot/scope with findTrackerIssueByStem (one REST scan).
   * Optional for deps objects that predate the keyword-close path; when absent,
   * the keyword-close path is skipped (name-mention still never closes).
   */
  findTrackerIssueByNumber?: (
    number: number,
    scope?: object
  ) => Promise<ReconcileTrackerIssue | null>;
  addTrackerEvidenceComment: (input: {
    issue: ReconcileTrackerIssue;
    body: string;
  }) => Promise<void>;
  addTrackerLabel: (input: { issue: ReconcileTrackerIssue; label: string }) => Promise<void>;
  closeTrackerIssue: (input: { issue: ReconcileTrackerIssue }) => Promise<void>;
  hasSkipBeenNoted?: (input: { prRef: string; woId: string }) => Promise<boolean>;
  /**
   * True when this PR has ALREADY closed this WO's tracker once (an
   * action=reconcile_close row exists for prRef+woId). Used by the re-close
   * guard: a tracker that is open again after that was reopened by a human, and
   * the same merged PR is not new evidence. Optional for deps objects that
   * predate the guard; the default reads overseer_reconcile_actions.
   */
  hasCloseBeenRecorded?: (input: { prRef: string; woId: string }) => Promise<boolean>;
  insertAction?: (record: ReconcileActionRecord) => Promise<unknown>;
  /**
   * Changed-file paths for a merged PR. Used to refuse closing a tracker on a
   * SPEC-ONLY merge (see isSpecOnlyChangeSet). Optional: when absent, reconcile
   * falls back to prior behavior rather than blocking, so a deps object that
   * predates this guard still works.
   */
  listPullRequestFiles?: (pr: ReconcileMergedPullRequest) => Promise<string[] | PagedRead<string>>;
  /**
   * Open pull requests that may still reference this tracker. When one of them
   * holds the WO, reconcile leaves the tracker open. Optional: when absent,
   * reconcile falls back to prior behavior rather than blocking, so a deps
   * object that predates this guard still works.
   */
  listOpenPullRequestsReferencingTracker?: (input: {
    issue: ReconcileTrackerIssue;
    stem: string;
  }) => Promise<ReconcileOpenPullRequest[]>;
  /**
   * True when this merged PR has already posted the hold-open note for this WO
   * (an action=reconcile_hold_open_noted row exists for prRef+woId). Optional
   * for deps objects that predate the guard; the default reads
   * overseer_reconcile_actions.
   */
  hasHoldBeenNoted?: (input: { prRef: string; woId: string }) => Promise<boolean>;
  /**
   * True when this merged PR has already recorded a keyword-missing note for this
   * WO (an action=reconcile_keyword_missing_noted row exists for prRef+woId).
   * Optional for deps objects that predate the note; the default reads
   * overseer_reconcile_actions.
   */
  hasKeywordMissingBeenNoted?: (input: { prRef: string; woId: string }) => Promise<boolean>;
  /** Remove a label from a tracker; a label that is not present is not an error. */
  removeTrackerLabel?: (input: { issue: ReconcileTrackerIssue; label: string }) => Promise<void>;
  /**
   * True when this merged PR already marked this WO's tracker merged (an
   * action=reconcile_merged_noted row exists for prRef+woId).
   */
  hasMergedBeenNoted?: (input: { prRef: string; woId: string }) => Promise<boolean>;
  /**
   * Open tracker issues labelled status:merged (the LIVE-PROOF pass). Optional:
   * when absent, or when listTrackerComments is absent, the pass is skipped.
   */
  listMergedAwaitingProof?: () => Promise<
    ReconcileTrackerIssue[] | PagedRead<ReconcileTrackerIssue>
  >;
  /** Comments on a tracker issue, oldest first. */
  listTrackerComments?: (input: {
    issue: ReconcileTrackerIssue;
  }) => Promise<ReconcileTrackerComment[] | PagedRead<ReconcileTrackerComment>>;
  /**
   * Amendment A2.1: true when the tracker's most recent `closed` event carries
   * this PR's merge commit sha (GitHub closed it natively on the keyword merge).
   * Optional: when absent, a closed tracker is left closed.
   */
  wasClosedByPullRequestMerge?: (input: {
    issue: ReconcileTrackerIssue;
    pr: ReconcileMergedPullRequest;
  }) => Promise<boolean | CloseEventRead>;
  /** Reopen a tracker issue (amendment A2.1). */
  reopenTrackerIssue?: (input: { issue: ReconcileTrackerIssue }) => Promise<void>;
  /**
   * OPEN pull requests in one repository. Optional: when absent, the supersede
   * pass is skipped so older deps objects keep their current behavior.
   * A truncated page set may still be processed.
   */
  listOpenPullRequestsInRepo?: (input: {
    owner: string;
    repo: string;
  }) => Promise<ReconcileRepoOpenPullRequest[] | PagedRead<ReconcileRepoOpenPullRequest>>;
  /** Prove the landed tree contains the candidate's exact deliverable. */
  proveSupersession?: (
    merged: ReconcileMergedPullRequest,
    candidate: ReconcileRepoOpenPullRequest
  ) => Promise<SupersessionHead | null>;
  /** Recheck head and labels immediately before closing. False writes no success receipt. */
  closePullRequest?: (
    input: SupersessionTarget & SupersessionHead & { comment: string }
  ) => Promise<boolean>;
  /**
   * True when this sibling PR already has a reconcile_supersede_close row for
   * this WO. Defaults to the existing action lookup.
   */
  hasSupersedeBeenRecorded?: (input: { prRef: string; woId: string }) => Promise<boolean>;
  /**
   * Which work order was an open PR's originating run fired for
   * (WO-HARNESS-SIBLING-WO-PR-HOLD-AFTER-MERGE-01). Optional: when absent the supersede pass matches
   * siblings by body and branch only, exactly as before. Used ONLY for a candidate those two rules
   * did not match. A throw, an empty answer, an ambiguous answer or an id that is not a stem of the
   * merged PR all leave the candidate open.
   */
  resolveOriginatingWoId?: ResolveOriginatingWoId;
  now?: () => Date;
  log?: ReconcileLogger;
}

export interface OctokitLike {
  search: {
    issuesAndPullRequests(input: Record<string, unknown>): Promise<{
      data: {
        total_count?: number;
        incomplete_results?: boolean;
        items: {
          number: number;
          title: string;
          body?: string | null;
          html_url?: string;
          state: string;
          pull_request?: unknown;
          repository_url?: string;
          updated_at?: string;
        }[];
      };
    }>;
  };
  pulls: {
    list?(input: Record<string, unknown>): Promise<{ data: unknown }>;
    listFiles(input: Record<string, unknown>): Promise<{
      data: { filename: string }[];
    }>;
    get(input: Record<string, unknown>): Promise<{
      data: {
        title?: string;
        body?: string | null;
        html_url: string;
        state: 'open' | 'closed';
        merged?: boolean;
        merge_commit_sha?: string | null;
        merged_at?: string | null;
        base?: { ref?: string | null; sha?: string } | null;
        head?: { sha?: string } | null;
        draft?: boolean;
        labels?: { name?: string | null }[];
        changed_files?: number;
      };
    }>;
  };
  git?: {
    getCommit(input: Record<string, unknown>): Promise<{
      data: SupersessionCommit;
    }>;
    getTree(input: Record<string, unknown>): Promise<{
      data: {
        sha: string;
        truncated?: boolean;
        tree: { path?: string; mode?: string; type?: string; sha?: string }[];
      };
    }>;
  };
  repos?: {
    compareCommitsWithBasehead(input: Record<string, unknown>): Promise<{
      data: { files?: { filename: string; status: string; previous_filename?: string }[] };
    }>;
  };
  issues: {
    listForRepo?(input: Record<string, unknown>): Promise<{ data: unknown }>;
    createComment(input: Record<string, unknown>): Promise<unknown>;
    addLabels(input: Record<string, unknown>): Promise<unknown>;
    removeLabel?(input: Record<string, unknown>): Promise<unknown>;
    listComments?(input: Record<string, unknown>): Promise<{ data: unknown }>;
    listEvents?(input: Record<string, unknown>): Promise<{ data: unknown }>;
    update(input: Record<string, unknown>): Promise<unknown>;
  };
}

export interface RunReconcileInput {
  org?: string;
  trackerRepo?: string;
  lookbackDays?: number;
  deps?: ReconcileDeps;
}

export interface ReconcileResult {
  scanned: number;
  /** Trackers closed (only by a LIVE-PROOF comment since amendment A1). */
  closed: number;
  skipped: boolean;
}

/**
 * One reconcile pass with per-pass read sharing and accounting (bdc-xo#5571 part 3): the repository's
 * OPEN pull request list is read ONCE per repository per pass (the supersede pass asked for it once per
 * merged pull request), and every dependency call and every GitHub page is counted by name and logged
 * at the end as `overseer.reconcile.call_counts`.
 */
export async function runReconcileOnce(input: RunReconcileInput = {}): Promise<ReconcileResult> {
  const baseDeps = input.deps ?? createDefaultReconcileDeps();
  const counts: Record<string, number> = {};
  const deps = withPassSharing(baseDeps, counts);
  const logger = baseDeps.log ?? log;
  const previous = activeReadCounts;
  activeReadCounts = counts;
  const startedAt = Date.now();
  try {
    return await runReconcilePass({ ...input, deps });
  } finally {
    activeReadCounts = previous;
    counts.pass_ms = Date.now() - startedAt;
    logger.info?.({ counts }, 'overseer.reconcile.call_counts');
  }
}

/**
 * The dependencies for one pass: calls counted by name, and the open-PR list of a repository shared
 * across the merged pull requests of the pass. A pull request this pass already closed is hidden from
 * the shared list so a second merged PR cannot match (and comment on) it again.
 */
function withPassSharing(deps: ReconcileDeps, counts: Record<string, number>): ReconcileDeps {
  const wrapped: Record<string, unknown> = { ...deps };
  for (const [name, value] of Object.entries(deps)) {
    if (typeof value !== 'function' || name === 'log' || name === 'now') continue;
    const fn = value as (...args: unknown[]) => unknown;
    wrapped[name] = (...args: unknown[]): unknown => {
      counts[`calls:${name}`] = (counts[`calls:${name}`] ?? 0) + 1;
      return fn(...args);
    };
  }
  const result = wrapped as unknown as ReconcileDeps;
  const closedThisPass = new Set<string>();
  if (deps.listOpenPullRequestsInRepo) {
    const list = deps.listOpenPullRequestsInRepo;
    const lists = new Map<string, ReturnType<typeof list>>();
    result.listOpenPullRequestsInRepo = async (
      input
    ): Promise<PagedRead<ReconcileRepoOpenPullRequest>> => {
      const key = `${input.owner}/${input.repo}`.toLowerCase();
      counts['calls:listOpenPullRequestsInRepo'] =
        (counts['calls:listOpenPullRequestsInRepo'] ?? 0) + 1;
      let pending = lists.get(key);
      if (pending) {
        counts['open_pr_list:cache_hits'] = (counts['open_pr_list:cache_hits'] ?? 0) + 1;
      } else {
        counts['open_pr_list:reads'] = (counts['open_pr_list:reads'] ?? 0) + 1;
        pending = list(input);
        lists.set(key, pending);
      }
      let read: PagedRead<ReconcileRepoOpenPullRequest>;
      try {
        read = asPagedRead(await pending);
      } catch (error) {
        lists.delete(key);
        throw error;
      }
      return {
        items: read.items.filter(item => !closedThisPass.has(`${key}#${item.number}`)),
        truncated: read.truncated,
      };
    };
  }
  if (deps.resolveOriginatingWoId) {
    // One resolution per pull request per pass: the supersede pass asks once per MERGED pull request,
    // and the answer for a given open pull request does not change inside one pass.
    const resolve = deps.resolveOriginatingWoId;
    const memo = new Map<string, ReturnType<typeof resolve>>();
    result.resolveOriginatingWoId = (input): ReturnType<typeof resolve> => {
      const key =
        `${input.owner}/${input.repo}#${String(input.number)}@${input.headRefName}`.toLowerCase();
      counts['calls:resolveOriginatingWoId'] = (counts['calls:resolveOriginatingWoId'] ?? 0) + 1;
      let pending = memo.get(key);
      if (pending) {
        counts['supersede_lookup:memo_hits'] = (counts['supersede_lookup:memo_hits'] ?? 0) + 1;
        return pending;
      }
      counts['supersede_lookup:reads'] = (counts['supersede_lookup:reads'] ?? 0) + 1;
      // Each real read is synchronous SQLite plus a regex scan. Awaiting a promise that settles in the
      // same tick only yields microtasks, so N reads in a row hold the event loop for N x (cost of one):
      // the forward rebuild of 2026-11-12 showed health probes of 4 s. Yield to the macrotask queue
      // (HTTP, timers, the metering tick) before every read so the loop is never blocked longer than one.
      pending = new Promise<void>(settle => setImmediate(settle)).then(() => resolve(input));
      memo.set(key, pending);
      // A failed lookup is not remembered: the next merged PR asks again.
      pending.catch(() => memo.delete(key));
      return pending;
    };
  }
  if (deps.closePullRequest) {
    const close = deps.closePullRequest;
    const counted = result.closePullRequest;
    result.closePullRequest = async (input): Promise<boolean> => {
      const closed = await (counted ?? close)(input);
      if (closed) {
        closedThisPass.add(`${input.owner}/${input.repo}#${String(input.number)}`.toLowerCase());
      }
      return closed;
    };
  }
  return result;
}

async function runReconcilePass(input: RunReconcileInput = {}): Promise<ReconcileResult> {
  const deps = input.deps ?? createDefaultReconcileDeps();
  const trackerLookupScope = {};
  const successfullyClosedTrackers = new Set<string>();
  const logger = deps.log ?? log;
  const org = input.org ?? DEFAULT_ORG;
  const since = await resolveSearchSince(input, deps);

  let pullRequests: ReconcileMergedPullRequest[];
  try {
    pullRequests = await deps.searchMergedPullRequests({ org, since });
  } catch (error) {
    if (isRateLimitError(error)) {
      logger.warn({ err: error as Error, rateLimit: true }, 'overseer.reconcile.rate_limit_skip');
      return { scanned: 0, closed: 0, skipped: true };
    }
    if (isAuthError(error)) {
      logger.warn({ err: error as Error, authError: true }, 'overseer.reconcile.auth_error_skip');
      return { scanned: 0, closed: 0, skipped: true };
    }
    logger.warn({ err: error as Error }, 'overseer.reconcile.transport_error_skip');
    return { scanned: 0, closed: 0, skipped: true };
  }

  let closed = 0;
  let marked = 0;
  const seen = new Set<string>();
  nextPullRequest: for (const pr of pullRequests) {
    const key = `${pr.owner}/${pr.repo}#${pr.number}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (!pr.merged || pr.state !== 'closed') continue;
    const classified = classifyPullRequestStems(pr);
    const prRef = `${pr.owner}/${pr.repo}#${pr.number}`;
    const body = pr.body ?? '';
    const skippedSet = new Set(classified.skipped);
    const evidenceResult = `${pr.htmlUrl}:${pr.mergeCommitSha ?? 'merge_sha_unknown'}`;

    // RECONCILE-SKIP. An author who writes `Reconcile-Skip: <WO-ID>` is saying
    // "this PR is NOT evidence that <WO-ID> is done". A closing keyword naming
    // that WO's tracker is therefore ignored, and NO comment is posted -- the
    // marker exists precisely so the tracker is left alone (the old "noted merged
    // PR evidence" comment put four notices on bdc-xo #1889 in one morning). One
    // deduplicated action row is the audit trail.
    for (const stem of classified.skipped) {
      const alreadyNoted = await (deps.hasSkipBeenNoted ?? hasDefaultSkipBeenNoted)({
        prRef,
        woId: stem,
      });
      if (alreadyNoted) continue;
      logger.info?.({ prRef, stem }, 'overseer.reconcile.skip_marker_excluded_pr_evidence');
      await (deps.insertAction ?? insertDefaultOverseerAction)({
        prRef,
        woId: stem,
        class: RECONCILE_TRACKER_CLASS,
        action: RECONCILE_SKIP_ACTION,
        result: evidenceResult,
      });
    }
    for (const stem of classified.incidental) {
      logger.info?.({ prRef, stem }, 'overseer.reconcile.incidental_mention_not_evidence');
    }

    // PROJECT-BASE GATE. GitHub only honours closing keywords on a merge into the
    // repository default branch, so a project whose Cauldron base is staging/dev/
    // bdc-main never gets its tracker closed by GitHub. Reconcile closes a tracker
    // ONLY when the merged PR's base ref equals that project's base AND the PR
    // carries a closing keyword naming the tracker issue. A merge into any other
    // branch (feature-to-feature) closes nothing. A merged PR that merely NAMES a
    // WO (prose, or a bare `WO:` line with no keyword) is never completion evidence
    // for its tracker.
    const projectBase = resolveProjectBase(pr.owner, pr.repo);
    if (projectBase === null || projectBase !== (pr.baseRef ?? null)) continue;

    // Supersede sibling OPEN PRs only after the project-base gate. A merged PR
    // that is not completion evidence must not close siblings. Reconcile-Skip
    // stems are removed inside the call. A rate-limit or auth error aborts the
    // pass the same way other GitHub reads do.
    const supersede = await closeSupersededSiblingPullRequests(pr, deps, logger);
    if (supersede === 'rate_limit' || supersede === 'auth') {
      return { scanned: seen.size, closed, skipped: true };
    }

    const refNumbers = extractClosingKeywordTrackerRefs(body, pr.owner, pr.repo);
    const declaredStems = extractDeclaredWoStems(body);

    if (deps.findTrackerIssueByNumber) {
      for (const number of refNumbers) {
        let tracker: ReconcileTrackerIssue | null;
        try {
          tracker = await deps.findTrackerIssueByNumber(number, trackerLookupScope);
        } catch (error) {
          if (isRateLimitError(error)) {
            logger.warn(
              { err: error as Error, rateLimit: true, number },
              'overseer.reconcile.rate_limit_skip'
            );
            return { scanned: seen.size, closed, skipped: true };
          }
          if (isAuthError(error)) {
            logger.warn(
              { err: error as Error, authError: true, number },
              'overseer.reconcile.auth_error_skip'
            );
            return { scanned: seen.size, closed, skipped: true };
          }
          // Untrustworthy tracker data stays fail-closed (see isTrackerIntegrityError):
          // a malformed snapshot or an ambiguous title means we do not know which
          // issue this is, so the pass aborts with no further tracker effect.
          if (isTrackerIntegrityError(error)) throw error;
          // PER-PR ISOLATION. A generic lookup failure for THIS PR is contained:
          // record it and move to the next PR instead of aborting the pass.
          logger.warn({ err: error as Error, prRef, number }, 'overseer.reconcile.pr_error');
          continue nextPullRequest;
        }
        if (!tracker) continue;
        const woId = deriveTrackerWoId(tracker);
        const holderStem = isWoStem(tracker.title) ? tracker.title : woId;

        // A skip marker naming this WO suppresses its keyword close.
        if (isWoStem(woId) && skippedSet.has(woId)) {
          logger.info?.(
            { prRef, woId, tracker: tracker.number },
            'overseer.reconcile.skip_marker_excluded_pr_evidence'
          );
          continue;
        }
        // GitHub may have closed the tracker natively on a default-branch keyword
        // merge. Amendment A2.1: if THIS PR's merge closed it, reopen it below
        // (after every guard) and mark it merged; any other closer is respected.
        let reopenNeeded = false;
        if (tracker.state !== 'open') {
          if (!deps.wasClosedByPullRequestMerge || !deps.reopenTrackerIssue) continue;
          if (!pr.mergeCommitSha) continue;
          let closeRead: CloseEventRead;
          try {
            const raw = await deps.wasClosedByPullRequestMerge({ issue: tracker, pr });
            closeRead = typeof raw === 'boolean' ? { closedByThisPr: raw, truncated: false } : raw;
          } catch (error) {
            logger.warn(
              { err: error as Error, prRef, tracker: tracker.number },
              'overseer.reconcile.close_event_lookup_failed_left_closed'
            );
            continue;
          }
          if (closeRead.truncated) {
            // Capped event history: a later close may be unread. Leave it closed.
            logger.warn(
              { prRef, tracker: tracker.number },
              'overseer.reconcile.close_event_history_truncated_left_closed'
            );
            continue;
          }
          if (!closeRead.closedByThisPr) continue;
          reopenNeeded = true;
          // Reopen NOW, before the spec-only/holder guards: a native close by this
          // PR's merge is never left standing, whatever those guards decide about
          // the status:merged mark. A close by anyone else never reaches here.
          await deps.reopenTrackerIssue({ issue: tracker });
          logger.info?.(
            { prRef, woId, tracker: tracker.number },
            'overseer.reconcile.native_close_reopened'
          );
        }
        // PRE-TRACKER GUARD. A PR that merged before the tracker issue existed
        // cannot be the work that tracker asks for (bdc-xo #4344 anchor).
        if (mergedBeforeTrackerCreated(pr.mergedAt, tracker.createdAt)) {
          logger.warn(
            {
              prRef,
              woId,
              tracker: tracker.number,
              mergedAt: pr.mergedAt,
              trackerCreatedAt: tracker.createdAt,
            },
            'overseer.reconcile.pr_merged_before_tracker_created_left_open'
          );
          continue;
        }
        const trackerIdentity = `${tracker.owner}/${tracker.repo}#${tracker.number}`.toLowerCase();
        if (successfullyClosedTrackers.has(trackerIdentity)) continue;

        // RE-CLOSE GUARD. If this PR already closed this tracker once and the
        // tracker is open again, a human reopened it on purpose. The same merged
        // PR is not new evidence, so the lookback re-scan must not undo that
        // decision. Anchor (2026-09-02): XO reopened bdc-xo #1889 at 13:51:26Z
        // with a comment explaining why; reconcile re-closed it at 13:51:33Z on
        // the same shopops#662 evidence.
        const closeRecorded = await (deps.hasCloseBeenRecorded ?? hasDefaultCloseBeenRecorded)({
          prRef,
          woId,
        });
        if (closeRecorded) {
          logger.warn(
            { prRef, woId, tracker: tracker.number },
            'overseer.reconcile.tracker_reopened_after_close_left_open'
          );
          continue;
        }
        const mergedNoted = await (deps.hasMergedBeenNoted ?? hasDefaultMergedBeenNoted)({
          prRef,
          woId,
        });
        if (mergedNoted) continue;

        // SPEC-ONLY GUARD. author-wo.sh lands the WO spec document via its own PR,
        // which names the WO stem -- so without this, a WO can be closed as done
        // by the very PR that CREATED it. See isSpecOnlyChangeSet for the anchor.
        const listFiles = deps.listPullRequestFiles;
        if (listFiles) {
          let changedPaths: string[] | null = null;
          try {
            const read = asPagedRead(await listFiles(pr));
            if (read.truncated) {
              // Capped file list: cannot prove the merge is not spec-only. No mark.
              logger.warn(
                { prRef, woId },
                'overseer.reconcile.file_list_truncated_leaving_tracker_unmarked'
              );
              continue;
            }
            changedPaths = read.items;
          } catch (error) {
            // Fail OPEN on a file-listing error: leave the tracker alone rather
            // than closing on unverified evidence. A tracker left open is visible
            // and fixable; one falsely closed is invisible.
            logger.warn(
              { err: error as Error, prRef, woId },
              'overseer.reconcile.file_list_failed_leaving_tracker_open'
            );
            continue;
          }
          if (isSpecOnlyChangeSet(changedPaths)) {
            // warn, not info: `info` is optional on ReconcileLogger while `warn`
            // is guaranteed, and a spec-only merge that LOOKS like completion is
            // worth surfacing rather than burying at info level.
            logger.warn(
              { prRef, woId, changedPaths },
              'overseer.reconcile.spec_only_merge_tracker_left_open'
            );
            // Silent by design. Reconcile re-scans a lookback window, so
            // commenting here would re-post on every pass for the life of the
            // window. The log line above is the record; the tracker stays open.
            continue;
          }
        }

        // OPEN-PR GUARD. A two-stage WO shares one tracker across PRs. Closing the
        // tracker when the first stage merges leaves later stages (still open,
        // sometimes with changes requested) looking done. Anchor: bdc-harness
        // #1051 -- shopops#760 merged and closed bdc-xo#2581 while #762 and #763
        // were still open.
        const listOpen = deps.listOpenPullRequestsReferencingTracker;
        if (listOpen) {
          let openPullRequests: ReconcileOpenPullRequest[];
          try {
            openPullRequests = await listOpen({ issue: tracker, stem: holderStem });
          } catch (error) {
            // Fail OPEN on a lookup error: leave the tracker alone rather than
            // closing on unverified evidence.
            logger.warn(
              { err: error as Error, prRef, woId },
              'overseer.reconcile.open_pr_lookup_failed_leaving_tracker_open'
            );
            continue;
          }
          const holders = openPullRequestsHoldingTracker({
            stem: holderStem,
            mergedPr: pr,
            tracker,
            openPullRequests,
          });
          if (holders.length > 0) {
            const alreadyNoted = await (deps.hasHoldBeenNoted ?? hasDefaultHoldBeenNoted)({
              prRef,
              woId,
            });
            if (alreadyNoted) {
              logger.warn(
                { prRef, woId, tracker: tracker.number },
                'overseer.reconcile.open_prs_hold_tracker_open'
              );
              continue;
            }
            await deps.addTrackerEvidenceComment({
              issue: tracker,
              body: buildHoldOpenComment({ pr, stem: holderStem, holders }),
            });
            await (deps.insertAction ?? insertDefaultOverseerAction)({
              prRef,
              woId,
              class: RECONCILE_TRACKER_CLASS,
              action: RECONCILE_HOLD_OPEN_ACTION,
              result: evidenceResult,
            });
            continue;
          }
        }

        // MERGED IS NOT DONE (amendment A1). Mark the tracker and leave it open;
        // only a LIVE-PROOF comment closes it (see the pass after this loop).
        await deps.addTrackerLabel({ issue: tracker, label: MERGED_LABEL });
        for (const stale of STALE_STATUS_LABELS) {
          await deps.removeTrackerLabel?.({ issue: tracker, label: stale });
        }
        await deps.addTrackerEvidenceComment({
          issue: tracker,
          body: buildMergedComment({ pr, stem: holderStem, reopened: reopenNeeded }),
        });
        successfullyClosedTrackers.add(trackerIdentity);
        await (deps.insertAction ?? insertDefaultOverseerAction)({
          prRef,
          woId,
          class: RECONCILE_CLOSES_KEYWORD_CLASS,
          action: RECONCILE_MERGED_ACTION,
          result: evidenceResult,
        });
        marked += 1;
      }
    }

    // KEYWORD-MISSING NOTE. A PR on its project base that declares a WO on a
    // manifest `WO:` line but carries NO closing keyword for that WO's tracker
    // leaves the tracker OPEN (a declaration is not completion evidence) and
    // records one deduplicated audit row so the gap is visible.
    for (const declared of declaredStems) {
      if (skippedSet.has(declared)) continue;
      let declaredTracker: ReconcileTrackerIssue | null;
      try {
        declaredTracker = await deps.findTrackerIssueByStem(declared, trackerLookupScope);
      } catch (error) {
        if (isRateLimitError(error)) {
          logger.warn(
            { err: error as Error, rateLimit: true, stem: declared },
            'overseer.reconcile.rate_limit_skip'
          );
          return { scanned: seen.size, closed, skipped: true };
        }
        if (isAuthError(error)) {
          logger.warn(
            { err: error as Error, authError: true, stem: declared },
            'overseer.reconcile.auth_error_skip'
          );
          return { scanned: seen.size, closed, skipped: true };
        }
        // Untrustworthy tracker data stays fail-closed (see isTrackerIntegrityError).
        if (isTrackerIntegrityError(error)) throw error;
        // PER-STEM ISOLATION. This note is advisory bookkeeping, so a generic
        // lookup failure for one declared stem skips that stem only.
        logger.warn(
          { err: error as Error, prRef, stem: declared },
          'overseer.reconcile.stem_lookup_error'
        );
        continue;
      }
      if (declaredTracker?.state !== 'open') continue;
      if (refNumbers.includes(declaredTracker.number)) continue;
      const alreadyNoted = await (
        deps.hasKeywordMissingBeenNoted ?? hasDefaultKeywordMissingBeenNoted
      )({ prRef, woId: declared });
      if (alreadyNoted) continue;
      logger.info?.(
        { prRef, woId: declared, tracker: declaredTracker.number },
        'overseer.reconcile.keyword_missing_tracker_left_open'
      );
      await (deps.insertAction ?? insertDefaultOverseerAction)({
        prRef,
        woId: declared,
        class: RECONCILE_TRACKER_CLASS,
        action: RECONCILE_KEYWORD_MISSING_ACTION,
        result: evidenceResult,
      });
    }
  }

  closed += await runLiveProofPass(deps, logger);
  if (marked > 0) logger.info?.({ marked }, 'overseer.reconcile.trackers_marked_merged');

  return { scanned: seen.size, closed, skipped: false };
}

/**
 * LIVE-PROOF pass (amendment A1.3). Closes an open `status:merged` tracker when
 * an allowed author posted `LIVE-PROOF <evidence>` after the Overseer's merged
 * comment. Any lookup failure leaves every tracker open for the next pass.
 */
async function runLiveProofPass(deps: ReconcileDeps, logger: ReconcileLogger): Promise<number> {
  if (!deps.listMergedAwaitingProof || !deps.listTrackerComments) return 0;
  let awaiting: ReconcileTrackerIssue[];
  try {
    const read = asPagedRead(await deps.listMergedAwaitingProof());
    if (read.truncated) {
      // Capped list of status:merged issues: close nothing this pass.
      logger.warn({ read: read.items.length }, 'overseer.reconcile.live_proof_list_truncated');
      return 0;
    }
    awaiting = read.items;
  } catch (error) {
    logger.warn({ err: error as Error }, 'overseer.reconcile.live_proof_list_failed');
    return 0;
  }
  const allowed = liveProofAuthors();
  let closed = 0;
  for (const issue of awaiting) {
    if (issue.state !== 'open') continue;
    const prRef = `${issue.owner}/${issue.repo}#${issue.number}`;
    const woId = deriveTrackerWoId(issue);
    // One live-proof close per issue: a human reopen afterwards is not undone.
    const already = await (deps.hasCloseBeenRecorded ?? hasDefaultCloseBeenRecorded)({
      prRef,
      woId,
    });
    if (already) continue;
    let comments: ReconcileTrackerComment[];
    try {
      const read = asPagedRead(await deps.listTrackerComments({ issue }));
      if (read.truncated) {
        // Capped comment list: a newer merged marker may be unread. Leave open.
        logger.warn({ prRef }, 'overseer.reconcile.live_proof_comments_truncated_left_open');
        continue;
      }
      comments = read.items;
    } catch (error) {
      logger.warn({ err: error as Error, prRef }, 'overseer.reconcile.live_proof_comments_failed');
      continue;
    }
    const proof = findLiveProof(comments, allowed);
    if (!proof) continue;
    // Amendment A2.2: an open PR that still holds this WO keeps it open, and a
    // failed holder lookup keeps it open too (a false close is invisible).
    if (deps.listOpenPullRequestsReferencingTracker) {
      const stem = isWoStem(issue.title) ? issue.title : woId;
      let holders: ReconcileOpenPullRequest[];
      try {
        const open = await deps.listOpenPullRequestsReferencingTracker({ issue, stem });
        holders = openPullRequestsHoldingTracker({
          stem,
          mergedPr: { owner: '', repo: '', number: 0 },
          tracker: issue,
          openPullRequests: open,
        });
      } catch (error) {
        logger.warn(
          { err: error as Error, prRef },
          'overseer.reconcile.live_proof_holder_lookup_failed_left_open'
        );
        continue;
      }
      if (holders.length > 0) {
        logger.warn(
          { prRef, holders: holders.map(h => `${h.owner}/${h.repo}#${h.number}`) },
          'overseer.reconcile.live_proof_open_prs_hold_tracker_open'
        );
        continue;
      }
    }
    await deps.addTrackerEvidenceComment({ issue, body: buildLiveProofComment(proof) });
    await deps.addTrackerLabel({ issue, label: DONE_LABEL });
    await deps.closeTrackerIssue({ issue });
    await (deps.insertAction ?? insertDefaultOverseerAction)({
      prRef,
      woId,
      class: RECONCILE_LIVE_PROOF_CLASS,
      action: RECONCILE_ACTION,
      result: proof.htmlUrl,
    });
    closed += 1;
  }
  return closed;
}

/** Allowed LIVE-PROOF authors: OVERSEER_LIVE_PROOF_AUTHORS (comma logins) or the default. */
export function liveProofAuthors(env: NodeJS.ProcessEnv = process.env): string[] {
  const raw = env.OVERSEER_LIVE_PROOF_AUTHORS;
  const list = (raw ?? '')
    .split(',')
    .map(login => login.trim().toLowerCase())
    .filter(login => login.length > 0);
  return list.length > 0 ? list : DEFAULT_LIVE_PROOF_AUTHORS;
}

/**
 * The first LIVE-PROOF comment by an allowed author that comes AFTER the latest
 * Overseer merged comment (MERGED_MARKER). No marker means no proof counts.
 */
export function findLiveProof(
  comments: readonly ReconcileTrackerComment[],
  allowedAuthors: readonly string[]
): (ReconcileTrackerComment & { evidence: string }) | null {
  let markerIndex = -1;
  comments.forEach((comment, index) => {
    if (comment.body.includes(MERGED_MARKER)) markerIndex = index;
  });
  if (markerIndex < 0) return null;
  const allowed = new Set(allowedAuthors.map(a => a.toLowerCase()));
  for (const comment of comments.slice(markerIndex + 1)) {
    if (!allowed.has(comment.author.toLowerCase())) continue;
    for (const rawLine of comment.body.split('\n')) {
      const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
      const match = LIVE_PROOF_PATTERN.exec(line);
      if (match?.[1]) return { ...comment, evidence: match[1].trim() };
    }
  }
  return null;
}

export function buildMergedComment(input: {
  pr: ReconcileMergedPullRequest;
  stem: string;
  reopened?: boolean;
}): string {
  return [
    MERGED_MARKER,
    `Overseer reconcile: ${input.stem} merged, not done. Label ${MERGED_LABEL}; this issue stays open.`,
    ...(input.reopened
      ? [
          '',
          'reopened: DONE = tested live (John 2026-10-15); close with LIVE-PROOF. GitHub closed this issue on the merge; the Overseer reopened it.',
        ]
      : []),
    '',
    `Merged PR: ${input.pr.htmlUrl}`,
    `Merge SHA: ${input.pr.mergeCommitSha ?? 'unknown'}`,
    `Base: ${input.pr.baseRef ?? 'unknown'}`,
    '',
    'It closes when the XO or the builder posts a comment line `LIVE-PROOF <evidence url or command output>` after deploy.',
  ].join('\n');
}

export function buildLiveProofComment(
  proof: ReconcileTrackerComment & { evidence: string }
): string {
  return [
    `Overseer reconcile closed this issue on LIVE-PROOF by @${proof.author}.`,
    '',
    `Proof comment: ${proof.htmlUrl}`,
  ].join('\n');
}

/** Nine GitHub closing-keyword forms, word-bounded, case-insensitive. */
const CLOSING_KEYWORD_SOURCE = '(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)';
/**
 * A closing keyword immediately followed (optional `:` and whitespace) by an
 * issue reference: `#N` (the PR's own repo) or `owner/repo#N` (cross-repo).
 *
 * The trailing `\b` is a hard reference boundary so a number glued to more text
 * (`thinmansoftware/bdc-xo#4130draft`, `#4130x`) is NOT parsed as `#4130`. This
 * mirrors the trailing-boundary check in lineClosesTracker; without it a PR that
 * references a lookalike tracker could close the wrong issue.
 */
const CLOSING_KEYWORD_REF_SOURCE = `\\b${CLOSING_KEYWORD_SOURCE}\\b[:\\s]+([A-Za-z0-9][A-Za-z0-9_.-]*\\/[A-Za-z0-9][A-Za-z0-9_.-]*#\\d+|#\\d+)\\b`;

/** True when `value` is exactly a WO stem (WO-...-NN). */
export function isWoStem(value: string): boolean {
  return new RegExp(`^${WO_STEM_PATTERN.source}$`).test(value);
}

/**
 * The woId for an action row closing `tracker`: the WO stem that is the tracker's
 * title, or `gh:<owner>/<repo>#<number>` when the title is not a WO stem.
 */
export function deriveTrackerWoId(tracker: ReconcileTrackerIssue): string {
  if (isWoStem(tracker.title)) return tracker.title;
  return `gh:${tracker.owner}/${tracker.repo}#${tracker.number}`;
}

/**
 * Issue numbers in the tracker repo (thinmansoftware/bdc-xo) that a closing
 * keyword in `body` references. `#N` resolves to the PR's own repo (so it only
 * counts when the PR itself is in the tracker repo); `owner/repo#N` counts when
 * owner/repo IS the tracker repo. Word boundaries match lineClosesTracker:
 * `evilthinmansoftware/bdc-xo#1` and `#10440` do not masquerade as `#1044`.
 */
export function extractClosingKeywordTrackerRefs(
  body: string,
  prOwner: string,
  prRepo: string
): number[] {
  const numbers = new Set<number>();
  for (const rawLine of body.split('\n')) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (line.length > RECONCILE_LINE_MAX) continue;
    const re = new RegExp(CLOSING_KEYWORD_REF_SOURCE, 'gi');
    let match: RegExpExecArray | null;
    while ((match = re.exec(line)) !== null) {
      const resolved = resolveTrackerRef(match[1] ?? '', prOwner, prRepo);
      if (resolved !== null) numbers.add(resolved);
    }
  }
  return [...numbers];
}

function resolveTrackerRef(ref: string, prOwner: string, prRepo: string): number | null {
  let owner = prOwner;
  let repo = prRepo;
  let numberText: string;
  if (ref.startsWith('#')) {
    numberText = ref.slice(1);
  } else {
    const parts = /^([A-Za-z0-9][A-Za-z0-9_.-]*)\/([A-Za-z0-9][A-Za-z0-9_.-]*)#(\d+)$/.exec(ref);
    if (!parts) return null;
    owner = parts[1] ?? '';
    repo = parts[2] ?? '';
    numberText = parts[3] ?? '';
  }
  if (owner.toLowerCase() !== DEFAULT_ORG || repo.toLowerCase() !== DEFAULT_TRACKER_REPO) {
    return null;
  }
  const number = Number(numberText);
  if (!Number.isSafeInteger(number) || number <= 0) return null;
  return number;
}

/**
 * True when a merged PR contains ONLY the WO spec document (and adjacent
 * governance paperwork) -- no implementation.
 *
 * Why this exists: `author-wo.sh` lands `docs/work-orders/<WO-ID>.md` on bdc-xo
 * main via its own PR. That PR mentions the WO stem, so reconcile matched it and
 * closed the tracker as `wo:done` -- while zero code had been written.
 *
 * Anchor (2026-07-25): four WOs authored in one session were all closed within
 * minutes by their own spec PRs. For WO-XO-CRM-MINIMUM-COMPLETE-JOURNEY-01 the
 * target repository `bdc-crm` did not exist at all -- `gh repo view` returned
 * "Could not resolve to a Repository" -- so the WO could not possibly have been
 * done. Prior anchors: bdc-xo #1128, #1149.
 *
 * Deliberately conservative: it only returns true when EVERY changed path is
 * paperwork. One source file anywhere in the PR means this is a real build and
 * reconcile proceeds as before. False negatives (a real build we fail to
 * recognise as spec-only) are harmless; false positives would re-open the hole.
 */
export function isSpecOnlyChangeSet(paths: readonly string[]): boolean {
  if (paths.length === 0) return false; // no information -- do not assume spec-only
  return paths.every(
    path =>
      path.startsWith('docs/work-orders/') ||
      path.startsWith('docs/board/motions/') ||
      path.startsWith('docs/superpowers/specs/')
  );
}

export function extractWoStems(input: string): string[] {
  const matches = input.match(WO_STEM_PATTERN) ?? [];
  return [...new Set(matches)];
}

/** WO stems on every `Reconcile-Skip:` line of a PR body. Ids are upper-cased. */
export function extractReconcileSkipStems(input: string): Set<string> {
  return collectStemsFromLines(input, RECONCILE_SKIP_PATTERN);
}

/** WO stems on every manifest `WO:` line of a PR body. Ids are upper-cased. */
export function extractDeclaredWoStems(input: string): string[] {
  return [...collectStemsFromLines(input, WO_DECLARATION_PATTERN)];
}

type SupersedeOutcome = 'continue' | 'rate_limit' | 'auth';

function headIsTargetRepo(
  candidate: ReconcileRepoOpenPullRequest,
  owner: string,
  repo: string
): boolean {
  const headOwner = candidate.headRepository?.owner;
  const headRepo = candidate.headRepository?.repo;
  if (!headOwner || !headRepo) return false;
  return (
    headOwner.toLowerCase() === owner.toLowerCase() && headRepo.toLowerCase() === repo.toLowerCase()
  );
}

/** First declared stem that the candidate's WO: line or head branch names. */
function firstMatchedSupersedeStem(
  candidate: ReconcileRepoOpenPullRequest,
  stems: readonly string[]
): string | null {
  const declared = new Set(extractDeclaredWoStems(candidate.body ?? ''));
  const head = candidate.headRefName.toLowerCase();
  for (const stem of stems) {
    if (declared.has(stem) || matchesWoToken(head, stem)) return stem;
  }
  return null;
}

/**
 * True only when both times parse and the sibling was created strictly before
 * mergedAt. Missing, empty, invalid, or equal times return false (fail closed:
 * the sibling is not superseded). Same parse and Number.isNaN checks as
 * mergedBeforeTrackerCreated.
 */
function siblingCreatedBeforeMerge(
  createdAt: string | null | undefined,
  mergedAt: string | null | undefined
): boolean {
  if (!createdAt || !mergedAt) return false;
  const created = Date.parse(createdAt);
  const merged = Date.parse(mergedAt);
  if (Number.isNaN(created) || Number.isNaN(merged)) return false;
  return created < merged;
}

/**
 * The work order of a candidate PR through its originating run, when exactly one such work order is
 * known and it is one of the merged PR's eligible stems; null in every other case. A throw or an
 * ambiguous answer is logged at warn; an empty answer or another work order's id is the ordinary case
 * for any PR that Cauldron did not open for this work order and is logged at info.
 */
/** Engine-made branch names: a salvage fallback PR, or a bare run branch. */
const CAULDRON_RUN_BRANCH = /^(?:salvage\/opus-repair-|archon\/)/;

async function matchThroughOriginatingRun(
  candidate: ReconcileRepoOpenPullRequest,
  pr: ReconcileMergedPullRequest,
  stems: readonly string[],
  resolve: ResolveOriginatingWoId,
  logger: ReconcileLogger
): Promise<string | null> {
  const prRef = `${pr.owner}/${pr.repo}#${candidate.number}`;
  // Only a pull request a Cauldron run opened under an engine branch can have an originating run the
  // body and branch rules could not see: a salvage fallback PR (`salvage/opus-repair-<worktree>-<pid>`)
  // or a bare run branch (`archon/...`). Every other branch (a person's, a work-order token branch the
  // earlier rules already matched) never reaches the event store. Without this bound the pass asked for
  // every open PR once per merged PR (5,265 synchronous SQLite lookups a pass on 2026-11-12, which
  // starved the container's health check).
  if (!CAULDRON_RUN_BRANCH.test(candidate.headRefName)) {
    countRead('supersede_lookup:skipped_branch');
    return null;
  }
  let resolution: Awaited<ReturnType<ResolveOriginatingWoId>>;
  try {
    resolution = await resolve({
      owner: pr.owner,
      repo: pr.repo,
      number: candidate.number,
      headRefName: candidate.headRefName,
    });
  } catch (error) {
    logger.warn(
      { err: error as Error, prRef, reason: 'lookup_failed' },
      'overseer.reconcile.supersede_lookup_unmatched'
    );
    return null;
  }
  if (resolution.kind === 'ambiguous') {
    logger.warn(
      { prRef, reason: 'ambiguous', woIds: resolution.woIds },
      'overseer.reconcile.supersede_lookup_unmatched'
    );
    return null;
  }
  if (resolution.kind === 'none') {
    // The ordinary case: counted per pass (call_counts), not logged per pull request.
    countRead('supersede_lookup:no_originating_run');
    return null;
  }
  const woId = resolution.woId.toUpperCase();
  if (!stems.includes(woId)) {
    countRead('supersede_lookup:other_work_order');
    return null;
  }
  return woId;
}

/**
 * Close OPEN non-draft, non-fork PRs in the merged PR's repo that declare one
 * of its eligible WO stems and were created strictly before mergedAt.
 * Eligible stems are manifest `WO:` lines minus `Reconcile-Skip:` stems.
 * A merged PR whose base is not the project base, that has no eligible stems,
 * or whose changed files are spec-only (or unreadable), returns without
 * listing siblings. Does not call closeTrackerIssue.
 * A failed list closes nothing. A truncated list still processes what it returned.
 */
async function closeSupersededSiblingPullRequests(
  pr: ReconcileMergedPullRequest,
  deps: ReconcileDeps,
  logger: ReconcileLogger
): Promise<SupersedeOutcome> {
  if (
    !deps.listOpenPullRequestsInRepo ||
    !deps.closePullRequest ||
    !deps.proveSupersession ||
    !deps.listPullRequestFiles ||
    !pr.mergeCommitSha
  ) {
    return 'continue';
  }
  const projectBase = resolveProjectBase(pr.owner, pr.repo);
  if (projectBase === null || projectBase !== (pr.baseRef ?? null)) return 'continue';
  const prRef = `${pr.owner}/${pr.repo}#${pr.number}`;
  const skipped = extractReconcileSkipStems(pr.body ?? '');
  const stems = extractDeclaredWoStems(pr.body ?? '').filter(stem => !skipped.has(stem));
  if (stems.length === 0) return 'continue';

  // A spec-only or ancestry-only merge cannot supersede an implementation.
  try {
    const read = asPagedRead(await deps.listPullRequestFiles(pr));
    if (read.truncated) {
      logger.warn({ prRef }, 'overseer.reconcile.supersede_skipped_file_list_truncated');
      return 'continue';
    }
    if (read.items.length === 0) return 'continue';
    if (isSpecOnlyChangeSet(read.items)) {
      logger.warn(
        { prRef, changedPaths: read.items },
        'overseer.reconcile.supersede_skipped_spec_only_merge'
      );
      return 'continue';
    }
  } catch (error) {
    logger.warn(
      { err: error as Error, prRef },
      'overseer.reconcile.supersede_skipped_file_list_failed'
    );
    return 'continue';
  }

  let listed: PagedRead<ReconcileRepoOpenPullRequest>;
  try {
    listed = asPagedRead(await deps.listOpenPullRequestsInRepo({ owner: pr.owner, repo: pr.repo }));
  } catch (error) {
    if (isRateLimitError(error)) {
      logger.warn(
        { err: error as Error, rateLimit: true, prRef },
        'overseer.reconcile.rate_limit_skip'
      );
      return 'rate_limit';
    }
    if (isAuthError(error)) {
      logger.warn(
        { err: error as Error, authError: true, prRef },
        'overseer.reconcile.auth_error_skip'
      );
      return 'auth';
    }
    logger.warn({ err: error as Error, prRef }, 'overseer.reconcile.supersede_list_failed');
    return 'continue';
  }

  for (const candidate of listed.items) {
    if (candidate.number === pr.number) continue;
    if (
      candidate.isDraft ||
      !candidate.headSha ||
      !candidate.labels ||
      hasMergeHold(candidate.labels)
    )
      continue;
    if (!headIsTargetRepo(candidate, pr.owner, pr.repo)) continue;
    let woId = firstMatchedSupersedeStem(candidate, stems);
    let matchedThroughRun = false;
    if (!woId) {
      // Neither the body nor the branch names the work order (a salvage fallback PR). Ask the
      // originating run, but only for a candidate that could be a sibling at all (cheap guards first).
      if (!deps.resolveOriginatingWoId) continue;
      if (!siblingCreatedBeforeMerge(candidate.createdAt, pr.mergedAt)) continue;
      woId = await matchThroughOriginatingRun(
        candidate,
        pr,
        stems,
        deps.resolveOriginatingWoId,
        logger
      );
      if (!woId) continue;
      matchedThroughRun = true;
    }
    if (!siblingCreatedBeforeMerge(candidate.createdAt, pr.mergedAt)) continue;
    const siblingRef = `${pr.owner}/${pr.repo}#${candidate.number}`;
    const already = await (deps.hasSupersedeBeenRecorded ?? hasDefaultSupersedeBeenRecorded)({
      prRef: siblingRef,
      woId,
    });
    if (already) continue;
    const comment = matchedThroughRun
      ? `Superseded by #${String(pr.number)}: the same work order (${woId}) merged there. ` +
        `This PR's branch ${candidate.headRefName} is kept; reopen the PR if it is still wanted.`
      : `Superseded by #${String(pr.number)}`;
    try {
      const proof = await deps.proveSupersession(pr, candidate);
      if (!proof) continue;
      const closed = await deps.closePullRequest({
        owner: pr.owner,
        repo: pr.repo,
        number: candidate.number,
        ...proof,
        comment,
      });
      if (!closed) continue;
    } catch (error) {
      if (isRateLimitError(error)) {
        logger.warn(
          { err: error as Error, rateLimit: true, prRef: siblingRef },
          'overseer.reconcile.rate_limit_skip'
        );
        return 'rate_limit';
      }
      if (isAuthError(error)) {
        logger.warn(
          { err: error as Error, authError: true, prRef: siblingRef },
          'overseer.reconcile.auth_error_skip'
        );
        return 'auth';
      }
      logger.warn(
        { err: error as Error, woId, prNumber: candidate.number },
        'overseer.reconcile.supersede_close_failed'
      );
      continue;
    }
    await (deps.insertAction ?? insertDefaultOverseerAction)({
      prRef: siblingRef,
      woId,
      class: 'supersede',
      action: RECONCILE_SUPERSEDE_ACTION,
      result: `#${String(pr.number)}`,
    });
    logger.info?.(
      { woId, prNumber: candidate.number, reason: 'superseded_by_merge' },
      'overseer.reconcile.supersede_close'
    );
  }
  return 'continue';
}

const RECONCILE_LINE_MAX = 4096;

function collectStemsFromLines(input: string, linePattern: RegExp): Set<string> {
  const stems = new Set<string>();
  for (const line of input.split('\n')) {
    if (line.length > RECONCILE_LINE_MAX) continue;
    const match = linePattern.exec(line.trim());
    const list = match?.[1];
    if (!list) continue;
    // Upper-case before stem matching so `reconcile-skip: wo-foo-01` names the
    // same tracker as `WO-FOO-01`. Comma/space separation falls out of the stem
    // pattern itself: anything between ids that is not a stem is ignored.
    for (const stem of extractWoStems(list.toUpperCase())) {
      // Same boundary rule as branch matching: `WO-FOO-01-EXTRA` does not
      // declare WO-FOO-01 just because the stem regex stops at a hyphen.
      if (matchesWoToken(list, stem)) stems.add(stem);
    }
  }
  return stems;
}

export interface PullRequestStemClassification {
  /** Stems this merged PR is satisfaction evidence for. */
  evidence: string[];
  /** Stems the author excluded with `Reconcile-Skip:`. Never evidence. */
  skipped: string[];
  /**
   * Stems mentioned in passing while the body declares OTHER WO(s) on manifest
   * `WO:` lines. Never evidence.
   */
  incidental: string[];
}

/**
 * Classify the WO stems a merged PR names. Used by the open-PR holder guard and
 * for incidental-mention logging; the merged-PR CLOSE decision is driven by the
 * keyword-close path (extractClosingKeywordTrackerRefs), not by this function.
 *
 * 1. `Reconcile-Skip: <id>` removes <id> from the candidate set, whatever else
 *    the body says. The PR still counts for every other stem it names.
 * 2. The candidate set is the stems in the title plus any manifest v2 `WO:`
 *    declaration. A bare prose mention is NEVER a candidate (rule 3 removed,
 *    WO-HARNESS-STAGING-CLOSES-LINK-01): a name-mention does not make a PR
 *    evidence for a WO. Anchor (2026-09-02): a reply to an Overseer finding on
 *    shopops#662 mentioned WO-LSPRO-M157-STREAM-STAYS-OPEN-UI-01 in prose and
 *    reconcile closed bdc-xo #1889 on it.
 * Everything mentioned that is not a candidate and not skipped is `incidental`.
 */
export function classifyPullRequestStems(
  pr: Pick<ReconcileMergedPullRequest, 'title' | 'body'>
): PullRequestStemClassification {
  const body = pr.body ?? '';
  const mentioned = extractWoStems(`${pr.title}\n${body}`);
  const skipped = extractReconcileSkipStems(body);
  const declared = extractDeclaredWoStems(body);
  const candidates = [...new Set([...extractWoStems(pr.title), ...declared])];
  const candidateSet = new Set(candidates);
  return {
    evidence: candidates.filter(stem => !skipped.has(stem)),
    skipped: [...skipped],
    incidental: mentioned.filter(stem => !candidateSet.has(stem) && !skipped.has(stem)),
  };
}

/**
 * Open PRs that still count as unfinished work for this tracker.
 * The just-merged PR is never a holder. A candidate holds the tracker when
 * classifyPullRequestStems evidence contains the stem, or when a body line
 * uses Closes/Fixes/Resolves and the exact owner/repo#number token.
 */
export function openPullRequestsHoldingTracker(input: {
  stem: string;
  mergedPr: Pick<ReconcileMergedPullRequest, 'owner' | 'repo' | 'number'>;
  tracker: Pick<ReconcileTrackerIssue, 'owner' | 'repo' | 'number'>;
  openPullRequests: readonly ReconcileOpenPullRequest[];
}): ReconcileOpenPullRequest[] {
  const token = `${input.tracker.owner}/${input.tracker.repo}#${input.tracker.number}`;
  const holders: ReconcileOpenPullRequest[] = [];
  for (const candidate of input.openPullRequests) {
    if (
      candidate.owner === input.mergedPr.owner &&
      candidate.repo === input.mergedPr.repo &&
      candidate.number === input.mergedPr.number
    ) {
      continue;
    }
    const evidence = classifyPullRequestStems({
      title: candidate.title,
      body: candidate.body,
    }).evidence;
    // Same-repo `Fixes #N` in a tracker-repo PR resolves through the same parser
    // the close path uses, so any reference that could CLOSE the tracker also
    // HOLDS it while the PR is open.
    const keywordRefs = extractClosingKeywordTrackerRefs(
      candidate.body ?? '',
      candidate.owner,
      candidate.repo
    );
    const trackerIsDefault =
      input.tracker.owner.toLowerCase() === DEFAULT_ORG &&
      input.tracker.repo.toLowerCase() === DEFAULT_TRACKER_REPO;
    if (
      evidence.includes(input.stem) ||
      bodyClosesTracker(candidate.body ?? '', token) ||
      (trackerIsDefault && keywordRefs.includes(input.tracker.number))
    ) {
      holders.push(candidate);
    }
  }
  return holders;
}

function bodyClosesTracker(body: string, token: string): boolean {
  for (const rawLine of body.split('\n')) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (line.length > RECONCILE_LINE_MAX) continue;
    if (lineClosesTracker(line, token)) return true;
  }
  return false;
}

function lineClosesTracker(line: string, token: string): boolean {
  // Non-global so lastIndex cannot leak across lines. All nine GitHub closing
  // keyword forms (close/closes/closed, fix/fixes/fixed, resolve/resolves/resolved).
  const match = new RegExp(`\\b${CLOSING_KEYWORD_SOURCE}\\b`, 'i').exec(line);
  if (!match || token.length === 0) return false;
  const rest = line.slice(match.index + match[0].length);
  let from = 0;
  while (from <= rest.length) {
    const index = rest.indexOf(token, from);
    if (index < 0) return false;
    const at = match.index + match[0].length + index;
    const prev = at === 0 ? '' : line.charAt(at - 1);
    const next = line.charAt(at + token.length);
    // Leading boundary so evilthinmansoftware/bdc-xo#1044 does not match
    // thinmansoftware/bdc-xo#1044. Trailing boundary so #1044 does not match
    // the prefix of #10440.
    const leadingOk = prev === '' || /[^A-Za-z0-9_]/.test(prev);
    const trailingOk = next === '' || /[^A-Za-z0-9_]/.test(next);
    if (leadingOk && trailingOk) return true;
    from = index + 1;
  }
  return false;
}

export function buildEvidenceComment(input: {
  pr: ReconcileMergedPullRequest;
  stem: string;
}): string {
  return [
    `Overseer reconcile closed tracker for ${input.stem}.`,
    '',
    `Merged PR: ${input.pr.htmlUrl}`,
    `Repository: ${input.pr.owner}/${input.pr.repo}`,
    `Merge SHA: ${input.pr.mergeCommitSha ?? 'unknown'}`,
  ].join('\n');
}

export function buildHoldOpenComment(input: {
  pr: ReconcileMergedPullRequest;
  stem: string;
  holders: readonly ReconcileOpenPullRequest[];
}): string {
  const lines = [
    `Overseer reconcile: stage merged, ${input.holders.length} PRs still open for ${input.stem}.`,
    '',
    `Merged PR: ${input.pr.htmlUrl}`,
    '',
    'Still open:',
    ...input.holders.map(h => `- ${h.owner}/${h.repo}#${h.number} ${h.htmlUrl}`),
  ];
  return lines.join('\n');
}

export async function readReconcileCursorFromActions(): Promise<string | null> {
  const { getDatabase } = await import('@archon/core/db/connection');
  const db = getDatabase();
  const result = await db.query<{ cursor: string | null }>(
    'SELECT MAX(created_at) AS cursor FROM overseer_reconcile_actions WHERE action IN ($1, $2)',
    [RECONCILE_ACTION, RECONCILE_MERGED_ACTION]
  );
  return result.rows[0]?.cursor ?? null;
}

async function insertDefaultOverseerAction(record: ReconcileActionRecord): Promise<unknown> {
  const { insertReconcileAction } = await import('@archon/core/db/overseer');
  return insertReconcileAction(record);
}

async function hasDefaultSkipBeenNoted(input: { prRef: string; woId: string }): Promise<boolean> {
  const { hasReconcileActionForPr } = await import('@archon/core/db/overseer');
  return hasReconcileActionForPr({
    prRef: input.prRef,
    woId: input.woId,
    action: RECONCILE_SKIP_ACTION,
  });
}

async function hasDefaultCloseBeenRecorded(input: {
  prRef: string;
  woId: string;
}): Promise<boolean> {
  const { hasReconcileActionForPr } = await import('@archon/core/db/overseer');
  return hasReconcileActionForPr({
    prRef: input.prRef,
    woId: input.woId,
    action: RECONCILE_ACTION,
  });
}

async function hasDefaultMergedBeenNoted(input: { prRef: string; woId: string }): Promise<boolean> {
  const { hasReconcileActionForPr } = await import('@archon/core/db/overseer');
  return hasReconcileActionForPr({
    prRef: input.prRef,
    woId: input.woId,
    action: RECONCILE_MERGED_ACTION,
  });
}

async function hasDefaultHoldBeenNoted(input: { prRef: string; woId: string }): Promise<boolean> {
  const { hasReconcileActionForPr } = await import('@archon/core/db/overseer');
  return hasReconcileActionForPr({
    prRef: input.prRef,
    woId: input.woId,
    action: RECONCILE_HOLD_OPEN_ACTION,
  });
}

async function hasDefaultKeywordMissingBeenNoted(input: {
  prRef: string;
  woId: string;
}): Promise<boolean> {
  const { hasReconcileActionForPr } = await import('@archon/core/db/overseer');
  return hasReconcileActionForPr({
    prRef: input.prRef,
    woId: input.woId,
    action: RECONCILE_KEYWORD_MISSING_ACTION,
  });
}

async function hasDefaultSupersedeBeenRecorded(input: {
  prRef: string;
  woId: string;
}): Promise<boolean> {
  const { hasReconcileActionForPr } = await import('@archon/core/db/overseer');
  return hasReconcileActionForPr({
    prRef: input.prRef,
    woId: input.woId,
    action: RECONCILE_SUPERSEDE_ACTION,
  });
}

/** The real originating-run resolver, built lazily on the event store (no GitHub calls). */
const resolveDefaultOriginatingWoId: ResolveOriginatingWoId = async input => {
  const [
    { listOriginatingRunCandidates, getWorkflowRunUserMessage },
    { createOriginatingWoResolver },
  ] = await Promise.all([import('@archon/core/db/overseer'), import('./sibling-wo-id')]);
  return createOriginatingWoResolver({
    list: listOriginatingRunCandidates,
    readUserMessage: getWorkflowRunUserMessage,
  })(input);
};

export function createDefaultReconcileDeps(): ReconcileDeps {
  const token = process.env.GITHUB_TOKEN ?? process.env.GH_TOKEN;
  const appConfigured = ['GITHUB_APP_', 'GITHUB_APP_OVERSEER_'].some(prefix =>
    ['ID', 'INSTALLATION_ID', 'PRIVATE_KEY', 'PRIVATE_KEY_PATH'].some(suffix =>
      Boolean(process.env[`${prefix}${suffix}`]?.trim())
    )
  );
  if (!token && !appConfigured) {
    return {
      readCursor: async () => null,
      searchMergedPullRequests: async (): Promise<ReconcileMergedPullRequest[]> => {
        log.warn({ rateLimit: false }, 'overseer.reconcile.github_token_missing');
        return [];
      },
      findTrackerIssueByStem: async () => null,
      findTrackerIssueByNumber: async () => null,
      addTrackerEvidenceComment: async () => undefined,
      addTrackerLabel: async () => undefined,
      closeTrackerIssue: async () => undefined,
      hasSkipBeenNoted: async () => false,
      hasCloseBeenRecorded: async () => false,
      hasKeywordMissingBeenNoted: async () => false,
      listOpenPullRequestsInRepo: async () => [],
      hasSupersedeBeenRecorded: async () => false,
      insertAction: insertDefaultOverseerAction,
      log,
    };
  }

  let octokit: Promise<OctokitLike> | null = null;
  const trackerSnapshots = new WeakMap<object, Promise<TrackerIssueSnapshot>>();
  const getOctokit = async (): Promise<OctokitLike> => {
    octokit ??= Promise.all([import('@octokit/rest'), import('@archon/core/github/request')]).then(
      ([module, transport]) => {
        // Octokit supplies URL + RequestInit; the existing service transport owns
        // authentication and quota state, including fail-closed App validation.
        const requestFetch = async (
          input: string | URL | Request,
          init?: RequestInit
        ): Promise<Response> => {
          const url = input instanceof Request ? input.url : input;
          const path = new URL(String(url)).pathname;
          const method = (init?.method ?? 'GET').toUpperCase();
          const trackerWrite =
            (method === 'POST' &&
              /^\/repos\/[^/]+\/[^/]+\/issues\/\d+\/(comments|labels)$/.test(path)) ||
            (method === 'PATCH' && /^\/repos\/[^/]+\/[^/]+\/issues\/\d+$/.test(path)) ||
            (method === 'DELETE' &&
              /^\/repos\/[^/]+\/[^/]+\/issues\/\d+\/labels\/[^/]+$/.test(path));
          const request = trackerWrite
            ? transport.serviceGitHubFetchWithPermissionFallback
            : transport.serviceGitHubFetch;
          return request({ service: 'overseer', url, init, conditionalGet: method === 'GET' });
        };
        return new module.Octokit({ request: { fetch: requestFetch } }) as unknown as OctokitLike;
      }
    );
    return octokit;
  };
  return {
    readCursor: readReconcileCursorFromActions,
    searchMergedPullRequests: async (input): Promise<ReconcileMergedPullRequest[]> => {
      const read = await searchMergedPullRequestsPaged(await getOctokit(), input);
      // Discovery only: a capped search can omit PRs (no change for those); every
      // decision is made per PR on that PR's own complete data.
      if (read.truncated)
        log.warn({ found: read.items.length }, 'overseer.reconcile.merged_search_truncated');
      return read.items;
    },
    findTrackerIssueByStem: async (stem, scope): Promise<ReconcileTrackerIssue | null> => {
      let snapshot = scope ? trackerSnapshots.get(scope) : undefined;
      if (!snapshot) {
        // Store before awaiting: concurrent lookups share completion or failure.
        // A direct no-scope call always reads anew; reused factories cannot cache
        // tracker state across runReconcileOnce invocations.
        snapshot = getOctokit().then(client =>
          readTrackerIssueSnapshot(client, processTrackerSnapshotContext)
        );
        if (scope) trackerSnapshots.set(scope, snapshot);
      }
      return findTrackerIssueByStem(await snapshot, stem);
    },
    findTrackerIssueByNumber: async (number, scope): Promise<ReconcileTrackerIssue | null> => {
      // Share the per-run snapshot with findTrackerIssueByStem via the same scope,
      // so a reconcile pass makes ONE tracker REST scan for both lookups.
      let snapshot = scope ? trackerSnapshots.get(scope) : undefined;
      if (!snapshot) {
        snapshot = getOctokit().then(client =>
          readTrackerIssueSnapshot(client, processTrackerSnapshotContext)
        );
        if (scope) trackerSnapshots.set(scope, snapshot);
      }
      return findTrackerIssueByNumber(await snapshot, number);
    },
    listOpenPullRequestsReferencingTracker: async input =>
      searchOpenPullRequestsReferencingTracker(await getOctokit(), input),
    listPullRequestFiles: async (pr): Promise<PagedRead<string>> =>
      listPullRequestFilePaths(await getOctokit(), pr),
    addTrackerEvidenceComment: async (input): Promise<void> => {
      const client = await getOctokit();
      await client.issues.createComment({
        owner: input.issue.owner,
        repo: input.issue.repo,
        issue_number: input.issue.number,
        body: input.body,
      });
    },
    addTrackerLabel: async (input): Promise<void> => {
      const client = await getOctokit();
      await client.issues.addLabels({
        owner: input.issue.owner,
        repo: input.issue.repo,
        issue_number: input.issue.number,
        labels: [input.label],
      });
    },
    closeTrackerIssue: async (input): Promise<void> => {
      const client = await getOctokit();
      await client.issues.update({
        owner: input.issue.owner,
        repo: input.issue.repo,
        issue_number: input.issue.number,
        state: 'closed',
        state_reason: 'completed',
      });
    },
    hasSkipBeenNoted: hasDefaultSkipBeenNoted,
    hasCloseBeenRecorded: hasDefaultCloseBeenRecorded,
    hasHoldBeenNoted: hasDefaultHoldBeenNoted,
    hasKeywordMissingBeenNoted: hasDefaultKeywordMissingBeenNoted,
    hasMergedBeenNoted: hasDefaultMergedBeenNoted,
    listOpenPullRequestsInRepo: async (input): Promise<PagedRead<ReconcileRepoOpenPullRequest>> =>
      listRepoOpenPullRequests(await getOctokit(), input.owner, input.repo),
    proveSupersession: async (pr, candidate) =>
      proveSupersession(await getOctokit(), pr, candidate),
    closePullRequest: async input => closeSupersededPullRequest(await getOctokit(), input, log),
    hasSupersedeBeenRecorded: hasDefaultSupersedeBeenRecorded,
    resolveOriginatingWoId: resolveDefaultOriginatingWoId,
    removeTrackerLabel: async (input): Promise<void> => {
      const client = await getOctokit();
      if (!client.issues.removeLabel) return;
      try {
        await client.issues.removeLabel({
          owner: input.issue.owner,
          repo: input.issue.repo,
          issue_number: input.issue.number,
          name: input.label,
        });
      } catch (error) {
        // 404 = the label was not on the issue; that is the desired end state.
        if ((error as { status?: number }).status !== 404) throw error;
      }
    },
    listMergedAwaitingProof: async (): Promise<PagedRead<ReconcileTrackerIssue>> =>
      listOpenMergedTrackers(await getOctokit()),
    listTrackerComments: async (input): Promise<PagedRead<ReconcileTrackerComment>> =>
      listIssueComments(await getOctokit(), input.issue),
    wasClosedByPullRequestMerge: async (input): Promise<CloseEventRead> => {
      const read = await readLatestCloseEvent(await getOctokit(), input.issue);
      return {
        closedByThisPr: read.sha !== null && read.sha === input.pr.mergeCommitSha,
        truncated: read.truncated,
      };
    },
    reopenTrackerIssue: async (input): Promise<void> => {
      const client = await getOctokit();
      await client.issues.update({
        owner: input.issue.owner,
        repo: input.issue.repo,
        issue_number: input.issue.number,
        state: 'open',
      });
    },
    insertAction: insertDefaultOverseerAction,
    log,
  };
}

const READ_PAGE_SIZE = 100;
const READ_MAX_PAGES = 10;
/** GitHub's pulls.listFiles returns at most 3000 files (30 pages of 100). */
const PR_FILES_MAX_PAGES = 30;

/**
 * THE one paginator for capped reconcile reads. Complete only when a short page is
 * seen; a full page at the cap, or a malformed page, is `truncated: true`.
 */
/**
 * Per-pass read accounting (bdc-xo#5571 part 3). Set by runReconcileOnce for the duration of one pass
 * and logged once at its end as `overseer.reconcile.call_counts`, so a measurement can name which
 * reader owns which GitHub calls instead of reading it from the code. Pages are counted per label.
 */
let activeReadCounts: Record<string, number> | null = null;

function countRead(label: string): void {
  if (activeReadCounts) activeReadCounts[label] = (activeReadCounts[label] ?? 0) + 1;
}

async function readPages<T>(
  fetchPage: (page: number) => Promise<unknown>,
  map: (row: Record<string, unknown>) => T | null,
  maxPages: number = READ_MAX_PAGES,
  label = 'unlabelled'
): Promise<PagedRead<T>> {
  const items: T[] = [];
  for (let page = 1; page <= maxPages; page++) {
    const data = await fetchPage(page);
    countRead(`pages:${label}`);
    if (!Array.isArray(data)) return { items, truncated: true };
    for (const row of data as Record<string, unknown>[]) {
      const value = map(row);
      if (value !== null) items.push(value);
    }
    if (data.length < READ_PAGE_SIZE) return { items, truncated: false };
  }
  return { items, truncated: true };
}

export function asPagedRead<T>(value: T[] | PagedRead<T>): PagedRead<T> {
  return Array.isArray(value) ? { items: value, truncated: false } : value;
}

function readLabelNames(labels: unknown): string[] | null {
  if (!Array.isArray(labels)) return null;
  const names = labels.map(label => (label as { name?: unknown } | null)?.name);
  return names.every((name): name is string => typeof name === 'string') ? names : null;
}

function hasMergeHold(labels: readonly string[]): boolean {
  return labels.some(label => label.trim().toLowerCase() === MERGE_HOLD_LABEL);
}

function isObjectSha(sha: unknown): sha is string {
  return typeof sha === 'string' && /^[a-f0-9]{40}$/.test(sha);
}

async function readSupersessionHead(
  octokit: OctokitLike,
  { owner, repo, number }: SupersessionTarget,
  headSha: string,
  baseRef: string
): Promise<{ baseSha: string; changedFiles: number | undefined } | null> {
  const { data } = await octokit.pulls.get({ owner, repo, pull_number: number });
  const labels = readLabelNames(data.labels);
  if (
    data.state !== 'open' ||
    data.draft !== false ||
    !labels ||
    hasMergeHold(labels) ||
    data.head?.sha !== headSha ||
    data.base?.ref !== baseRef ||
    !isObjectSha(data.base.sha)
  ) {
    return null;
  }
  return { baseSha: data.base.sha, changedFiles: data.changed_files };
}

/** Prove content inclusion by file object and mode. Ancestry can survive a dropped change. */
export async function proveSupersession(
  octokit: OctokitLike,
  merged: ReconcileMergedPullRequest,
  candidate: ReconcileRepoOpenPullRequest
): Promise<SupersessionHead | null> {
  const { owner, repo, mergeCommitSha, baseRef } = merged;
  const headSha = candidate.headSha;
  if (
    !octokit.git ||
    !octokit.repos ||
    !isObjectSha(headSha) ||
    !isObjectSha(mergeCommitSha) ||
    !baseRef
  ) {
    return null;
  }
  const target = { owner, repo, number: candidate.number };
  const current = await readSupersessionHead(octokit, target, headSha, baseRef);
  if (!current?.changedFiles || current.changedFiles >= 300) return null;
  const { baseSha, changedFiles } = current;

  const git = octokit.git;
  const readCommit = async (commitSha: string): Promise<SupersessionCommit | null> => {
    const { data } = await git.getCommit({ owner, repo, commit_sha: commitSha });
    return data.sha === commitSha && isObjectSha(data.tree?.sha) ? data : null;
  };
  const landed = await readCommit(mergeCommitSha);
  const parentSha = landed?.parents?.[0]?.sha;
  if (!landed || !isObjectSha(parentSha)) return null;
  const parent = await readCommit(parentSha);
  if (!parent || landed.tree.sha === parent.tree.sha) return null;

  // Compare immutable SHAs. GitHub's first page carries the entire file list up to 300.
  const { data } = await octokit.repos.compareCommitsWithBasehead({
    owner,
    repo,
    basehead: `${baseSha}...${headSha}`,
    per_page: 1,
    page: 1,
  });
  if (!Array.isArray(data.files) || data.files.length !== changedFiles) return null;
  const head = await readCommit(headSha);
  if (!head) return null;
  const readTree = async (treeSha: string): Promise<Map<string, string> | null> => {
    const { data: tree } = await git.getTree({ owner, repo, tree_sha: treeSha, recursive: '1' });
    if (tree.sha !== treeSha || tree.truncated !== false || !Array.isArray(tree.tree)) return null;
    const entries = new Map<string, string>();
    for (const entry of tree.tree) {
      if (!entry.path || !entry.mode || !entry.type || !isObjectSha(entry.sha)) return null;
      if (entry.type !== 'tree')
        entries.set(entry.path, `${entry.mode}:${entry.type}:${entry.sha}`);
    }
    return entries;
  };
  const headTree = await readTree(head.tree.sha);
  const landedTree = await readTree(landed.tree.sha);
  if (!headTree || !landedTree) return null;
  const seen = new Set<string>();
  for (const { filename, status, previous_filename: previous } of data.files) {
    if (!filename || seen.has(filename)) return null;
    seen.add(filename);
    if (status === 'removed') {
      if (headTree.has(filename) || landedTree.has(filename)) return null;
      continue;
    }
    if (!['added', 'modified', 'changed', 'renamed', 'copied'].includes(status)) return null;
    const expected = headTree.get(filename);
    if (!expected || landedTree.get(filename) !== expected) return null;
    if (status === 'renamed' && (!previous || headTree.has(previous) || landedTree.has(previous))) {
      return null;
    }
  }
  return { headSha, baseSha, baseRef };
}

export async function closeSupersededPullRequest(
  octokit: OctokitLike,
  input: SupersessionTarget & SupersessionHead & { comment: string },
  logger: ReconcileLogger
): Promise<boolean> {
  const { owner, repo, number, headSha, baseSha, baseRef, comment } = input;
  const current = await readSupersessionHead(octokit, input, headSha, baseRef);
  if (current?.baseSha !== baseSha) return false;

  const target = { owner, repo, issue_number: number };
  await octokit.issues.update({ ...target, state: 'closed' });
  try {
    await octokit.issues.createComment({ ...target, body: comment });
  } catch (error) {
    logger.warn({ err: error as Error, ...target }, 'overseer.reconcile.supersede_comment_failed');
  }
  return true;
}

function mapRepoOpenPullRequest(row: Record<string, unknown>): ReconcileRepoOpenPullRequest | null {
  if (typeof row.number !== 'number' || !Number.isSafeInteger(row.number)) return null;
  const head =
    row.head && typeof row.head === 'object' ? (row.head as Record<string, unknown>) : undefined;
  const headRefName = typeof head?.ref === 'string' ? head.ref : '';
  const repoValue = head?.repo;
  const repoRecord =
    repoValue && typeof repoValue === 'object' ? (repoValue as Record<string, unknown>) : undefined;
  const fullName = typeof repoRecord?.full_name === 'string' ? repoRecord.full_name : '';
  const slash = fullName.indexOf('/');
  const owner = slash > 0 ? fullName.slice(0, slash) : '';
  const repo = slash > 0 ? fullName.slice(slash + 1) : '';
  return {
    number: row.number,
    body: typeof row.body === 'string' ? row.body : null,
    headRefName,
    headSha: typeof head?.sha === 'string' ? head.sha : null,
    labels: readLabelNames(row.labels),
    isDraft: row.draft !== false,
    headRepository: owner.length > 0 && repo.length > 0 ? { owner, repo } : null,
    createdAt: typeof row.created_at === 'string' ? row.created_at : null,
  };
}

/** Paginated open PRs for the supersede pass. A missing list method is a failed read. */
async function listRepoOpenPullRequests(
  octokit: OctokitLike,
  owner: string,
  repo: string
): Promise<PagedRead<ReconcileRepoOpenPullRequest>> {
  if (!octokit.pulls.list) return { items: [], truncated: true };
  return readPages(
    async page =>
      (
        await octokit.pulls.list?.({
          owner,
          repo,
          state: 'open',
          per_page: READ_PAGE_SIZE,
          page,
        })
      )?.data,
    mapRepoOpenPullRequest,
    READ_MAX_PAGES,
    'open_prs_in_repo'
  );
}

/** Reader 1: open tracker issues labelled status:merged (LIVE-PROOF pass input). */
export async function listOpenMergedTrackers(
  octokit: OctokitLike
): Promise<PagedRead<ReconcileTrackerIssue>> {
  if (!octokit.issues.listForRepo) return { items: [], truncated: true };
  return readPages(
    async page =>
      (
        await octokit.issues.listForRepo?.({
          owner: DEFAULT_ORG,
          repo: DEFAULT_TRACKER_REPO,
          state: 'open',
          labels: MERGED_LABEL,
          per_page: READ_PAGE_SIZE,
          page,
        })
      )?.data,
    row => {
      if (row.pull_request !== undefined) return null;
      if (!Number.isSafeInteger(row.number) || typeof row.title !== 'string') return null;
      return {
        owner: DEFAULT_ORG,
        repo: DEFAULT_TRACKER_REPO,
        number: row.number as number,
        title: row.title,
        state: row.state === 'closed' ? 'closed' : 'open',
        createdAt: typeof row.created_at === 'string' ? row.created_at : null,
      };
    },
    READ_MAX_PAGES,
    'merged_trackers'
  );
}

/** Reader 2: commit sha of the most recent `closed` event (A2.1 reopen input). */
export async function readLatestCloseEvent(
  octokit: OctokitLike,
  issue: ReconcileTrackerIssue
): Promise<{ sha: string | null; truncated: boolean }> {
  if (!octokit.issues.listEvents) return { sha: null, truncated: true };
  const read = await readPages(
    async page =>
      (
        await octokit.issues.listEvents?.({
          owner: issue.owner,
          repo: issue.repo,
          issue_number: issue.number,
          per_page: READ_PAGE_SIZE,
          page,
        })
      )?.data,
    row =>
      row.event === 'closed'
        ? { sha: typeof row.commit_id === 'string' ? row.commit_id : null }
        : null,
    READ_MAX_PAGES,
    'tracker_close_events'
  );
  const last = read.items[read.items.length - 1];
  return { sha: last ? last.sha : null, truncated: read.truncated };
}

/** Reader 3: comments on a tracker issue, oldest first (LIVE-PROOF input). */
export async function listIssueComments(
  octokit: OctokitLike,
  issue: ReconcileTrackerIssue
): Promise<PagedRead<ReconcileTrackerComment>> {
  if (!octokit.issues.listComments) return { items: [], truncated: true };
  return readPages(
    async page =>
      (
        await octokit.issues.listComments?.({
          owner: issue.owner,
          repo: issue.repo,
          issue_number: issue.number,
          per_page: READ_PAGE_SIZE,
          page,
        })
      )?.data,
    row => {
      const user = row.user as { login?: unknown } | null | undefined;
      return {
        author: typeof user?.login === 'string' ? user.login : '',
        body: typeof row.body === 'string' ? row.body : '',
        htmlUrl: typeof row.html_url === 'string' ? row.html_url : '',
        createdAt: typeof row.created_at === 'string' ? row.created_at : '',
      };
    },
    READ_MAX_PAGES,
    'tracker_comments'
  );
}

/**
 * Cross-run cache of the changed file paths of a MERGED pull request, keyed by repository, number and
 * merge commit (WO-HARNESS-OVERSEER-GITHUB-READ-BUDGET-01 part 2, bdc-xo#5571). The list of a merged
 * pull request never changes once its merge commit exists, and the reconcile pass re-read it on every run
 * for the same pull requests (the interpolated `pulls/:n/files` rows of the call-site log). A truncated
 * or failed read is never cached; a pull request without a merge commit is never cached.
 */
const MERGED_PR_FILES_CACHE_MAX = 2000;
const mergedPullRequestFilesCache = new Map<string, readonly string[]>();

/** Test seam: forget the cross-run reconcile caches. */
export function resetReconcileReadCaches(): void {
  mergedPullRequestFilesCache.clear();
  mergedPullRequestCache.clear();
}

/** Reader 4: changed file paths of a merged PR (spec-only guard input). */
export async function listPullRequestFilePaths(
  octokit: OctokitLike,
  pr: Pick<ReconcileMergedPullRequest, 'owner' | 'repo' | 'number'> & {
    mergeCommitSha?: string | null;
  }
): Promise<PagedRead<string>> {
  const cacheKey = pr.mergeCommitSha
    ? `${pr.owner}/${pr.repo}#${pr.number}@${pr.mergeCommitSha}`.toLowerCase()
    : '';
  const cached = cacheKey ? mergedPullRequestFilesCache.get(cacheKey) : undefined;
  if (cached) return { items: [...cached], truncated: false };
  const read = await readPages(
    async page =>
      (
        await octokit.pulls.listFiles({
          owner: pr.owner,
          repo: pr.repo,
          pull_number: pr.number,
          per_page: READ_PAGE_SIZE,
          page,
        })
      ).data,
    row => (typeof row.filename === 'string' ? row.filename : null),
    PR_FILES_MAX_PAGES,
    'merged_pr_files'
  );
  if (cacheKey && !read.truncated) {
    mergedPullRequestFilesCache.delete(cacheKey);
    mergedPullRequestFilesCache.set(cacheKey, [...read.items]);
    if (mergedPullRequestFilesCache.size > MERGED_PR_FILES_CACHE_MAX) {
      const oldest = mergedPullRequestFilesCache.keys().next().value;
      if (oldest !== undefined) mergedPullRequestFilesCache.delete(oldest);
    }
  }
  return read;
}

async function resolveSearchSince(input: RunReconcileInput, deps: ReconcileDeps): Promise<string> {
  const now = deps.now?.() ?? new Date();
  const dayMs = 24 * 60 * 60 * 1000;
  // Floor: always rescan at least the last RECONCILE_MIN_LOOKBACK_DAYS so a PR
  // that merged shortly BEFORE the newest reconcile_close is not skipped. The
  // re-close / already-closed guards make the overlap idempotent.
  const floorDays = Number.isFinite(RECONCILE_MIN_LOOKBACK_DAYS) ? RECONCILE_MIN_LOOKBACK_DAYS : 7;
  const floor = new Date(now.getTime() - floorDays * dayMs).toISOString().slice(0, 10);

  const cursor = await (deps.readCursor ?? readReconcileCursorFromActions)();
  if (cursor) {
    const cursorDate = cursor.slice(0, 10);
    // `since` is the EARLIER (older) of the cursor and the floor.
    return cursorDate < floor ? cursorDate : floor;
  }

  const lookbackDays = input.lookbackDays ?? DEFAULT_LOOKBACK_DAYS;
  const since = new Date(now.getTime() - lookbackDays * dayMs);
  return since.toISOString().slice(0, 10);
}

/** Reader 5: merged PRs for reconcile, with the capped-search flag. */
export async function searchMergedPullRequests(
  octokit: OctokitLike,
  input: { org: string; since: string }
): Promise<ReconcileMergedPullRequest[]> {
  return (await searchMergedPullRequestsPaged(octokit, input)).items;
}

/**
 * Cross-run cache of merged pull request details (WO-HARNESS-OVERSEER-GITHUB-READ-BUDGET-01 part 2,
 * bdc-xo#5571). Every reconcile run rescans the last RECONCILE_MIN_LOOKBACK_DAYS (7) days of merged pull
 * requests and read each one with `pulls.get`: the interpolated `pulls/:n` rows, 4,654 calls in the hour
 * 2026-11-12 01:15Z to 02:15Z. A merged pull request's data changes only when GitHub bumps its
 * `updated_at`, and the search item already carries it, so a cached entry is reused only while the
 * search item's `updated_at` equals the cached one; any change re-reads it. Only merged pull requests
 * are cached; an item with no `updated_at` is never served from the cache.
 */
const MERGED_PR_CACHE_MAX = 5000;
const mergedPullRequestCache = new Map<
  string,
  { updatedAt: string; value: ReconcileMergedPullRequest }
>();

export async function searchMergedPullRequestsPaged(
  octokit: OctokitLike,
  input: { org: string; since: string }
): Promise<PagedRead<ReconcileMergedPullRequest>> {
  const queries = [
    `org:${input.org} is:pr is:merged merged:>=${input.since} WO- in:title`,
    `org:${input.org} is:pr is:merged merged:>=${input.since} WO- in:body`,
    // Keyword-close PRs need NOT name a WO stem: `Fixes #4999` (a tracker-repo PR)
    // or `Closes thinmansoftware/bdc-xo#4999` (cross-repo) carry no `WO-` text, so
    // the two WO- queries above never return them. Without these the keyword-close
    // path (extractClosingKeywordTrackerRefs) has nothing to act on in production.
    //   - same-repo `#N` closes only resolve in the tracker repo, so scan it whole
    //   - cross-repo `<org>/<tracker>#N` refs contain the tracker-repo name in body
    `repo:${DEFAULT_ORG}/${DEFAULT_TRACKER_REPO} is:pr is:merged merged:>=${input.since}`,
    `org:${input.org} is:pr is:merged merged:>=${input.since} ${DEFAULT_TRACKER_REPO} in:body`,
  ];
  const results = new Map<string, ReconcileMergedPullRequest>();
  let truncated = false;

  for (const q of queries) {
    let complete = false;
    // Paginate each query to GitHub's 1000-result cap (10 pages of 100). Before,
    // only page 1 was read, so a merged PR beyond the first 100 results was never
    // seen and its tracker never closed (bdc-xo #4130 / shopops #948 miss).
    for (let page = 1; page <= OPEN_PR_SEARCH_MAX_PAGES; page++) {
      const search = await octokit.search.issuesAndPullRequests({
        q,
        per_page: OPEN_PR_SEARCH_PAGE_SIZE,
        page,
        sort: 'updated',
        order: 'desc',
      });
      const items = search.data.items;
      for (const item of items) {
        if (!item.pull_request) continue;
        const repo = parseRepositoryFromUrl(item.repository_url);
        if (!repo) continue;
        const refKey = `${repo.owner}/${repo.repo}#${item.number}`;
        if (results.has(refKey)) continue;
        const updatedAt = typeof item.updated_at === 'string' ? item.updated_at : '';
        const cacheKey = refKey.toLowerCase();
        const cached = updatedAt ? mergedPullRequestCache.get(cacheKey) : undefined;
        if (cached?.updatedAt === updatedAt) {
          results.set(refKey, { ...cached.value });
          continue;
        }
        const pr = await octokit.pulls.get({
          owner: repo.owner,
          repo: repo.repo,
          pull_number: item.number,
        });
        const value: ReconcileMergedPullRequest = {
          owner: repo.owner,
          repo: repo.repo,
          number: item.number,
          title: pr.data.title ?? item.title,
          body: pr.data.body ?? item.body,
          htmlUrl: pr.data.html_url,
          state: pr.data.state,
          merged: Boolean(pr.data.merged),
          mergeCommitSha: pr.data.merge_commit_sha,
          mergedAt: pr.data.merged_at,
          baseRef: pr.data.base?.ref ?? null,
        };
        results.set(refKey, value);
        if (updatedAt && value.merged) {
          mergedPullRequestCache.delete(cacheKey);
          mergedPullRequestCache.set(cacheKey, { updatedAt, value: { ...value } });
          if (mergedPullRequestCache.size > MERGED_PR_CACHE_MAX) {
            const oldest = mergedPullRequestCache.keys().next().value;
            if (oldest !== undefined) mergedPullRequestCache.delete(oldest);
          }
        }
      }
      // Fewer than a full page means the query is exhausted.
      if (items.length < OPEN_PR_SEARCH_PAGE_SIZE) {
        complete = true;
        break;
      }
    }
    if (!complete) truncated = true;
  }

  return { items: [...results.values()], truncated };
}

// GitHub search returns at most 1000 results per query.
const OPEN_PR_SEARCH_PAGE_SIZE = 100;
const OPEN_PR_SEARCH_MAX_PAGES = 10;

export async function searchOpenPullRequestsReferencingTracker(
  octokit: OctokitLike,
  input: { issue: ReconcileTrackerIssue; stem: string }
): Promise<ReconcileOpenPullRequest[]> {
  const issueRef = `${input.issue.owner}/${input.issue.repo}#${input.issue.number}`;
  const queries = [
    `org:${DEFAULT_ORG} is:pr is:open ${input.stem}`,
    `org:${DEFAULT_ORG} is:pr is:open ${issueRef}`,
    // Same-repo `Fixes #N` holders live in the tracker repo and never spell the
    // owner/repo token; search that repo for the bare number and let
    // openPullRequestsHoldingTracker decide which candidates really hold it.
    `repo:${input.issue.owner}/${input.issue.repo} is:pr is:open ${input.issue.number}`,
  ];
  const results = new Map<string, ReconcileOpenPullRequest>();

  for (const q of queries) {
    // Paginate to exhaustion. If completeness cannot be established, throw so the
    // caller leaves the tracker open (a missed holder would close it prematurely).
    let retrieved = 0;
    let expectedTotal: number | undefined;
    const identities = new Set<string>();
    for (let page = 1; ; page++) {
      if (page > OPEN_PR_SEARCH_MAX_PAGES) {
        throw new Error(`open PR search exceeds retrievable results for query: ${q}`);
      }
      const search = await octokit.search.issuesAndPullRequests({
        q,
        per_page: OPEN_PR_SEARCH_PAGE_SIZE,
        page,
      });
      const data = search.data;
      if (
        !data ||
        typeof data !== 'object' ||
        data.incomplete_results !== false ||
        typeof data.total_count !== 'number' ||
        !Number.isSafeInteger(data.total_count) ||
        (data.total_count ?? -1) < 0 ||
        !Array.isArray(data.items) ||
        data.items.length > OPEN_PR_SEARCH_PAGE_SIZE
      ) {
        throw new Error(`open PR search returned incomplete or malformed results for query: ${q}`);
      }
      const total = data.total_count;
      if (total > OPEN_PR_SEARCH_PAGE_SIZE * OPEN_PR_SEARCH_MAX_PAGES) {
        throw new Error(`open PR search exceeds retrievable results for query: ${q}`);
      }
      if (expectedTotal !== undefined && total !== expectedTotal) {
        throw new Error(`open PR search total changed for query: ${q}`);
      }
      expectedTotal = total;
      retrieved += data.items.length;
      for (const item of data.items) {
        const candidate = validatedOpenSearchPullRequest(item);
        const key = `${candidate.owner}/${candidate.repo}#${candidate.number}`.toLowerCase();
        identities.add(key);
        const prior = results.get(key);
        if (
          prior &&
          (prior.title !== candidate.title ||
            prior.body !== candidate.body ||
            prior.htmlUrl.toLowerCase() !== candidate.htmlUrl.toLowerCase())
        ) {
          throw new Error(`open PR search returned conflicting copies for ${key}`);
        }
        results.set(key, candidate);
      }
      if (retrieved > total || identities.size > total) {
        throw new Error(`open PR search exceeds total_count for query: ${q}`);
      }
      if (identities.size === total) break;
      if (data.items.length < OPEN_PR_SEARCH_PAGE_SIZE) {
        throw new Error(`open PR search short page before distinct total_count for query: ${q}`);
      }
    }
  }

  return [...results.values()];
}

/** Malformed or stale holder evidence must never become permission to close a tracker. */
function validatedOpenSearchPullRequest(item: unknown): ReconcileOpenPullRequest {
  if (!item || typeof item !== 'object' || Array.isArray(item)) {
    throw new Error('open PR search returned malformed row');
  }
  const row = item as Record<string, unknown>;
  if (
    !Number.isSafeInteger(row.number) ||
    (row.number as number) <= 0 ||
    typeof row.title !== 'string' ||
    !(row.body === null || typeof row.body === 'string') ||
    row.state !== 'open' ||
    !row.pull_request ||
    typeof row.pull_request !== 'object' ||
    Array.isArray(row.pull_request) ||
    typeof row.repository_url !== 'string' ||
    typeof row.html_url !== 'string'
  ) {
    throw new Error('open PR search returned malformed row');
  }
  const repository =
    /^https:\/\/api\.github\.com\/repos\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/.exec(
      row.repository_url
    );
  const owner = repository?.[1];
  const repo = repository?.[2];
  if (
    !owner ||
    !repo ||
    repo === '.' ||
    repo === '..' ||
    owner.toLowerCase() !== DEFAULT_ORG ||
    row.html_url.toLowerCase() !==
      `https://github.com/${owner}/${repo}/pull/${row.number as number}`.toLowerCase()
  ) {
    throw new Error('open PR search returned inconsistent repository or PR identity');
  }
  return {
    owner,
    repo,
    number: row.number as number,
    title: row.title,
    body: row.body,
    htmlUrl: row.html_url,
  };
}

const TRACKER_ISSUE_PAGE_SIZE = 100;
// WO-HARNESS-RECONCILE-TRACKER-SNAPSHOT-INCREMENTAL-01 (bdc-xo#5701): the snapshot is kept for the life of the
// process and refreshed with only what changed; the full scan (first pass, every 6 hours, or after a long
// outage) has a 400-page budget, and the old 100-page cliff (10,000 issues and pull requests) is gone.
const TRACKER_ISSUE_FULL_SCAN_MAX_PAGES = 400;
const TRACKER_ISSUE_NEAR_BUDGET_PAGES = 320;
const TRACKER_ISSUE_INCREMENTAL_MAX_PAGES = 20;
const TRACKER_ISSUE_FULL_REFRESH_MS = 6 * 60 * 60 * 1000;
const TRACKER_ISSUE_SINCE_OVERLAP_MS = 120_000;
const TRACKER_BUDGET_ALERT_WINDOW_MS = 6 * 60 * 60 * 1000;
export interface TrackerSnapshotRow {
  readonly number: number;
  readonly title: string;
  readonly state: 'open' | 'closed';
  readonly htmlUrl: string;
  readonly pullRequest: boolean;
  readonly createdAt: string | null;
}
export type TrackerIssueSnapshot = ReadonlyMap<number, TrackerSnapshotRow>;

/** What a refresh needs: the cache, a clock, and the way to tell the operator (all injectable for tests). */
export interface TrackerSnapshotContext {
  cache: { current: TrackerSnapshotCache | undefined };
  nowMs: () => number;
  alertOperator: (input: { key: string; body: string }) => Promise<void>;
  alertedAtMs: { near: number; exceeded: number };
}

export interface TrackerSnapshotCache {
  readonly rows: Map<number, TrackerSnapshotRow>;
  /** When the last FULL scan started. */
  readonly fullAtMs: number;
  /** When the last refresh (full or incremental) started: the `since` cursor for the next one. */
  refreshStartedAtMs: number;
}

async function defaultTrackerAlert(input: { key: string; body: string }): Promise<void> {
  const { createAuthenticatedMessage } = await import('@archon/core/db/dispatch');
  await createAuthenticatedMessage(
    { kind: 'system', sender: 'overseer' },
    {
      correlation_id: input.key,
      idempotency_key: `overseer:${input.key}`,
      task_type: 'agent_message',
      recipient: 'operator',
      priority: 'blocker',
      body: input.body,
    }
  );
}

/** The process-level snapshot: createDefaultReconcileDeps() runs once per pass, so the cache cannot live there. */
const processTrackerSnapshotContext: TrackerSnapshotContext = {
  cache: { current: undefined },
  nowMs: (): number => Date.now(),
  alertOperator: defaultTrackerAlert,
  alertedAtMs: { near: Number.NEGATIVE_INFINITY, exceeded: Number.NEGATIVE_INFINITY },
};

/** Test hook: forget the process-level snapshot and its alert marker. */
export function resetTrackerSnapshotStateForTests(): void {
  processTrackerSnapshotContext.cache.current = undefined;
  processTrackerSnapshotContext.alertedAtMs.near = Number.NEGATIVE_INFINITY;
  processTrackerSnapshotContext.alertedAtMs.exceeded = Number.NEGATIVE_INFINITY;
}

async function readTrackerPage(
  octokit: OctokitLike,
  extra: Record<string, unknown>,
  page: number,
  label: string
): Promise<unknown[]> {
  const issues = octokit.issues;
  if (!issues.listForRepo) throw failClosedError('tracker issue REST listing is unavailable');
  const response = await issues.listForRepo({
    owner: DEFAULT_ORG,
    repo: DEFAULT_TRACKER_REPO,
    state: 'all',
    ...extra,
    per_page: TRACKER_ISSUE_PAGE_SIZE,
    page,
  });
  countRead(label);
  if (
    !response ||
    !Array.isArray(response.data) ||
    response.data.length > TRACKER_ISSUE_PAGE_SIZE
  ) {
    throw failClosedError('tracker issue REST listing returned a malformed page');
  }
  return response.data as unknown[];
}

function mergeTrackerPage(rows: Map<number, TrackerSnapshotRow>, data: unknown[]): void {
  for (const value of data) {
    const row = validatedTrackerSnapshotRow(value);
    const prior = rows.get(row.number);
    if (
      prior &&
      (prior.title !== row.title ||
        prior.state !== row.state ||
        prior.htmlUrl.toLowerCase() !== row.htmlUrl.toLowerCase() ||
        prior.pullRequest !== row.pullRequest)
    ) {
      throw failClosedError(
        `tracker issue REST listing returned conflicting copies of ${row.number}`
      );
    }
    rows.set(row.number, row);
  }
}

async function fullTrackerScan(
  octokit: OctokitLike,
  ctx: TrackerSnapshotContext | undefined
): Promise<Map<number, TrackerSnapshotRow>> {
  const rows = new Map<number, TrackerSnapshotRow>();
  // REST pagination is not an atomic snapshot and issue numbers need not increase; created order reduces churn.
  for (let page = 1; page <= TRACKER_ISSUE_FULL_SCAN_MAX_PAGES; page++) {
    const data = await readTrackerPage(
      octokit,
      { sort: 'created', direction: 'asc' },
      page,
      'pages:tracker_snapshot_full'
    );
    mergeTrackerPage(rows, data);
    if (data.length < TRACKER_ISSUE_PAGE_SIZE) {
      if (page >= TRACKER_ISSUE_NEAR_BUDGET_PAGES) {
        log.warn(
          { items: rows.size, pages: page, budgetPages: TRACKER_ISSUE_FULL_SCAN_MAX_PAGES },
          'overseer.reconcile.tracker_snapshot_near_budget'
        );
        await alertTrackerBudget(
          ctx,
          'near',
          `bdc-xo has ${String(rows.size)} issues and pull requests (${String(page)} pages of ` +
            `${String(TRACKER_ISSUE_PAGE_SIZE)}); the reconcile full-scan budget is ` +
            `${String(TRACKER_ISSUE_FULL_SCAN_MAX_PAGES)} pages.`
        );
      }
      return rows;
    }
  }
  // The budget stops the read, so the exact total is not observable: report the lower bound.
  const atLeast = TRACKER_ISSUE_FULL_SCAN_MAX_PAGES * TRACKER_ISSUE_PAGE_SIZE;
  // The reconcile logger has no error level: the severity travels in the fields, and the operator alert below
  // is the loud part.
  log.warn(
    {
      severity: 'error',
      observedAtLeast: atLeast,
      budgetPages: TRACKER_ISSUE_FULL_SCAN_MAX_PAGES,
    },
    'overseer.reconcile.tracker_snapshot_page_budget_exceeded'
  );
  await alertTrackerBudget(
    ctx,
    'exceeded',
    `The reconcile tracker scan hit its budget: at least ${String(atLeast)} items read, budget ` +
      `${String(TRACKER_ISSUE_FULL_SCAN_MAX_PAGES)} pages of ${String(TRACKER_ISSUE_PAGE_SIZE)}. ` +
      'Reconcile passes fail closed until the budget is raised (packages/overseer/src/reconcile.ts, ' +
      'TRACKER_ISSUE_FULL_SCAN_MAX_PAGES).'
  );
  throw failClosedError('tracker issue REST listing exceeded its complete-page budget');
}

/** At most one operator alert of each kind per process per 6 hours; never throws. */
async function alertTrackerBudget(
  ctx: TrackerSnapshotContext | undefined,
  kind: 'near' | 'exceeded',
  detail: string
): Promise<void> {
  if (!ctx) return;
  const now = ctx.nowMs();
  if (now - ctx.alertedAtMs[kind] < TRACKER_BUDGET_ALERT_WINDOW_MS) return;
  ctx.alertedAtMs[kind] = now;
  const bucket = Math.floor(now / TRACKER_BUDGET_ALERT_WINDOW_MS);
  try {
    await ctx.alertOperator({
      key: `reconcile-tracker-snapshot-${kind}:${String(bucket)}`,
      body: `Overseer reconcile tracker snapshot (${kind === 'near' ? 'near its budget' : 'budget exceeded'}): ${detail}`,
    });
  } catch (error) {
    ctx.alertedAtMs[kind] = Number.NEGATIVE_INFINITY;
    log.warn({ err: error as Error, kind }, 'overseer.reconcile.tracker_snapshot_alert_failed');
  }
}

/** Merge what changed since `sinceMs` into `cache.rows`; false (nothing merged) when it needs too many pages. */
async function incrementalTrackerRefresh(
  octokit: OctokitLike,
  cache: TrackerSnapshotCache,
  sinceMs: number
): Promise<boolean> {
  const since = new Date(sinceMs).toISOString();
  const fresh = new Map<number, TrackerSnapshotRow>();
  for (let page = 1; page <= TRACKER_ISSUE_INCREMENTAL_MAX_PAGES; page++) {
    const data = await readTrackerPage(
      octokit,
      { sort: 'updated', direction: 'asc', since },
      page,
      'pages:tracker_snapshot_incremental'
    );
    mergeTrackerPage(fresh, data);
    if (data.length < TRACKER_ISSUE_PAGE_SIZE) {
      for (const [number, row] of fresh) cache.rows.set(number, row);
      return true;
    }
  }
  return false;
}

/**
 * The tracker snapshot for one reconcile pass. With a context: the first call (and every 6 hours, and after
 * an incremental read that needs more than 20 pages) does a full scan; every other call reads only what
 * changed since the last refresh (`since`, with a 120 s overlap) and merges it into the cached rows. A read
 * error leaves the cache untouched and fails the pass closed. Without a context: a plain full scan.
 * Permitted staleness: an issue or pull request deleted or transferred out of bdc-xo stays in the cache until
 * the next full scan (at most 6 hours); every new, changed, closed or reopened item is seen on the next pass.
 */
export async function readTrackerIssueSnapshot(
  octokit: OctokitLike,
  ctx?: TrackerSnapshotContext
): Promise<TrackerIssueSnapshot> {
  if (!ctx) return fullTrackerScan(octokit, undefined);
  const startedAtMs = ctx.nowMs();
  const cache = ctx.cache.current;
  if (cache && startedAtMs - cache.fullAtMs < TRACKER_ISSUE_FULL_REFRESH_MS) {
    if (
      await incrementalTrackerRefresh(
        octokit,
        cache,
        cache.refreshStartedAtMs - TRACKER_ISSUE_SINCE_OVERLAP_MS
      )
    ) {
      cache.refreshStartedAtMs = startedAtMs;
      countRead('tracker_snapshot:incremental');
      return new Map(cache.rows);
    }
  }
  const rows = await fullTrackerScan(octokit, ctx);
  ctx.cache.current = { rows, fullAtMs: startedAtMs, refreshStartedAtMs: startedAtMs };
  countRead('tracker_snapshot:full');
  return new Map(rows);
}

function validatedTrackerSnapshotRow(value: unknown): TrackerSnapshotRow {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw failClosedError('tracker issue REST listing returned a malformed row');
  }
  const row = value as Record<string, unknown>;
  const pullRequest = row.pull_request !== undefined;
  const repositoryUrl = `https://api.github.com/repos/${DEFAULT_ORG}/${DEFAULT_TRACKER_REPO}`;
  const webUrl = `https://github.com/${DEFAULT_ORG}/${DEFAULT_TRACKER_REPO}/${pullRequest ? 'pull' : 'issues'}/${row.number}`;
  if (
    !Number.isSafeInteger(row.number) ||
    (row.number as number) <= 0 ||
    typeof row.title !== 'string' ||
    !(row.body === null || typeof row.body === 'string') ||
    (row.state !== 'open' && row.state !== 'closed') ||
    typeof row.repository_url !== 'string' ||
    row.repository_url.toLowerCase() !== repositoryUrl ||
    typeof row.html_url !== 'string' ||
    row.html_url.toLowerCase() !== webUrl.toLowerCase()
  ) {
    throw failClosedError('tracker issue REST listing returned a malformed identity or state');
  }
  if (pullRequest) {
    const detail = row.pull_request as Record<string, unknown> | null;
    const expected = `https://api.github.com/repos/${DEFAULT_ORG}/${DEFAULT_TRACKER_REPO}/pulls/${row.number}`;
    if (
      !detail ||
      typeof detail !== 'object' ||
      Array.isArray(detail) ||
      typeof detail.url !== 'string' ||
      detail.url.toLowerCase() !== expected.toLowerCase()
    ) {
      throw failClosedError('tracker issue REST listing returned malformed PR metadata');
    }
  }
  // Retain only identity/matching metadata, not potentially large unused bodies.
  return {
    number: row.number as number,
    title: row.title,
    state: row.state,
    htmlUrl: row.html_url,
    pullRequest,
    createdAt: typeof row.created_at === 'string' ? row.created_at : null,
  };
}

export function findTrackerIssueByStem(
  snapshot: TrackerIssueSnapshot,
  stem: string
): ReconcileTrackerIssue | null {
  const matches = [...snapshot.values()].filter(row => !row.pullRequest && row.title === stem);
  if (matches.length === 0) return null;
  // A same-title open+closed pair is NOT ambiguous for reconcile: the closed
  // copy is containment/history and the open issue is the live tracker (anchor:
  // bdc-xo #4114 open + #3743 closed shared one title and aborted a whole pass).
  // The disambiguation authorized here is a SINGLE-OPEN preference and nothing
  // more. Two or more OPEN matches are genuinely ambiguous. A set with NO open
  // match and more than one closed copy is ALSO ambiguous: there is no live
  // tracker to prefer, so reconcile must not silently pick an arbitrary closed
  // issue -- it retains the fail-closed ambiguity error.
  const openMatches = matches.filter(row => row.state === 'open');
  if (openMatches.length > 1) throw failClosedError(`tracker issue title is ambiguous: ${stem}`);
  if (openMatches.length === 0 && matches.length > 1) {
    throw failClosedError(`tracker issue title is ambiguous: ${stem}`);
  }
  // Prefer the single open match; otherwise exactly one closed match remains,
  // which is unambiguous history and safe to return.
  const exact = openMatches[0] ?? matches[0];
  if (!exact) return null;
  return {
    owner: DEFAULT_ORG,
    repo: DEFAULT_TRACKER_REPO,
    number: exact.number,
    title: exact.title,
    state: exact.state,
    createdAt: exact.createdAt,
  };
}

function findTrackerIssueByNumber(
  snapshot: TrackerIssueSnapshot,
  number: number
): ReconcileTrackerIssue | null {
  const row = snapshot.get(number);
  // Pull request rows are not tracker issues; a closing keyword referencing a PR
  // number never closes a WO tracker.
  if (!row || row.pullRequest) return null;
  return {
    owner: DEFAULT_ORG,
    repo: DEFAULT_TRACKER_REPO,
    number: row.number,
    title: row.title,
    state: row.state,
    createdAt: row.createdAt,
  };
}

function parseRepositoryFromUrl(url?: string): { owner: string; repo: string } | null {
  const match = /\/repos\/([^/]+)\/([^/]+)$/.exec(url ?? '');
  if (!match) return null;
  return { owner: match[1] ?? '', repo: match[2] ?? '' };
}

function isRateLimitError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const candidate = error as {
    status?: number;
    message?: string;
    response?: { headers?: unknown };
  };
  if (candidate.message?.includes('github_pool_backoff:')) return true;
  if (candidate.status === 403 || candidate.status === 429) {
    const message = candidate.message ?? '';
    if (/rate.limit|rateLimit|rate limit|secondary rate/i.test(message)) return true;
  }
  return false;
}

function isAuthError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const candidate = error as { status?: number };
  if (candidate.status === 401) return true;
  if (candidate.status === 403 && !isRateLimitError(error)) return true;
  return false;
}

/**
 * TRACKER-INTEGRITY FAIL-CLOSED MARKER.
 *
 * Reconcile isolates a *generic* per-PR or per-stem lookup failure (transport
 * blip, one unreadable tracker) so one bad PR cannot abort a whole pass. It must
 * NOT isolate an error that says the tracker DATA ITSELF is untrustworthy:
 *   - a malformed/conflicting/over-budget REST snapshot (we do not know the
 *     tracker state at all), and
 *   - a genuinely ambiguous exact title (we do not know WHICH tracker is meant).
 * Acting on later PRs after either one risks commenting on, labelling or closing
 * the wrong issue, so those stay fail-closed and abort the pass with no effect.
 *
 * The marker is carried on the error object (set where it is thrown) rather than
 * matched by message, so the boundary is structural. The message prefixes are a
 * defensive fallback for an error that crossed a boundary which dropped own
 * properties (e.g. a re-wrapped rejection).
 */
const RECONCILE_FAIL_CLOSED = 'reconcileFailClosed';

function failClosedError(message: string): Error {
  const error = new Error(message);
  Object.defineProperty(error, RECONCILE_FAIL_CLOSED, {
    value: true,
    enumerable: false,
  });
  return error;
}

function isTrackerIntegrityError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const candidate = error as Record<string, unknown> & { message?: string };
  if (candidate[RECONCILE_FAIL_CLOSED] === true) return true;
  const message = typeof candidate.message === 'string' ? candidate.message : '';
  return message.includes('tracker issue REST listing') || message.includes('title is ambiguous');
}

/**
 * True only when both times parse and the merge happened strictly before the
 * tracker issue was created. Missing or unparseable times return false so the
 * other guards decide (backward compatible with callers that omit them).
 */
export function mergedBeforeTrackerCreated(
  mergedAt: string | null | undefined,
  trackerCreatedAt: string | null | undefined
): boolean {
  if (!mergedAt || !trackerCreatedAt) return false;
  const merged = Date.parse(mergedAt);
  const created = Date.parse(trackerCreatedAt);
  if (Number.isNaN(merged) || Number.isNaN(created)) return false;
  return merged < created;
}
