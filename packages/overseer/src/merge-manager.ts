import type {
  CreateAuthenticatedMessageData,
  DispatchSenderContext,
} from '@archon/core/db/dispatch';
import { createLogger } from '@archon/paths';
import {
  assembleQualifiedMergeEvidence,
  type AssembledQualifiedMergeEvidence,
  type MergeEvidenceAssemblyDeps,
} from './merge-coordinator';
import { judgeWithGrok } from './judge-second-opinion';
import {
  readWorktreeHeadShaWithGit,
  verifyMergeProvenance,
  type MergeProvenanceResult,
} from './merge-provenance';
import { mergeHoldReason } from './merge-holds';
import { conclusionIsPassing } from './pr-review-check-ingest';
import { eventMessage } from './watch';
import { isRunTerminal } from './originating-run-lookup';
import type { OriginatingRun, OriginatingRunLookupInput } from './originating-run-lookup';
import type { QualifiedMergeEvidence } from './actions/merge-ready';
import {
  getRepoBasePolicy,
  hasRepoPolicyEntry,
  LEGACY_ALLOWED_BASES_ENV,
  MERGE_MANAGER_REPO_POLICY_ENV,
  resolveMergeRepoPolicy,
  warnLegacyMergePolicy,
} from './merge-repo-policy';
import type { OverseerDeploymentEffect } from './policy-registry';
import type {
  GitHubClientDeps,
  GrokDispositionReceipt,
  GrokJudgeEvidence,
  MergeOperatorIdentity,
  OverseerActionsDeps,
  OverseerWorkflowEvent,
  PullRequestRef,
  WatchedRunRecord,
} from './types.ts';

export const MERGE_MANAGER_IDENTITY = 'overseer-merge-manager-v1';
export const PRODUCTION_EFFECT_HOLD_REASON = 'production_effect_held_for_john' as const;
export const BASE_BRANCH_MISSING_HOLD_REASON = 'base_branch_missing_in_run_metadata' as const;
export const BASE_BRANCH_MISMATCH_HOLD_REASON = 'base_branch_mismatch' as const;
export const ORIGINATING_RUN_FAILED_EVIDENCE_HOLD_REASON =
  'originating_run_failed_evidence_gate' as const;
export const ORIGINATING_RUN_UNREADABLE_HOLD_REASON = 'originating_run_unreadable' as const;
/**
 * WO-HARNESS-MERGE-GATES-01: the originating run is recorded failed at ANY node (not only
 * manifest-evidence-check). A failed run is not proof of a good PR; it is released by an
 * Evidence-Adjudication comment exactly like the evidence-gate hold.
 */
export const ORIGINATING_RUN_FAILED_HOLD_REASON = 'originating_run_failed' as const;
/** A run-opened PR is held while its run has not finished: the evidence gate has not run yet. */
export const ORIGINATING_RUN_IN_PROGRESS_HOLD_REASON = 'originating_run_in_progress' as const;
export const MERGE_MANAGER_EVIDENCE_ADJUDICATORS_ENV =
  'MERGE_MANAGER_EVIDENCE_ADJUDICATORS' as const;
const EVIDENCE_HOLD_LABEL = 'merge:held-evidence';
/**
 * Sentinel error thrown by defaultAssembleEvidence when the run record carries no
 * base_branch/baseBranch metadata and GitHub also reports no base (bdc-xo#2131).
 * Caught by createMergeManager's returned handler and converted into a 'held'
 * result -- never a silent default and never an uncaught throw that would kill
 * the watch loop for every subsequent record.
 */
export class BaseBranchMissingError extends Error {
  constructor() {
    super(BASE_BRANCH_MISSING_HOLD_REASON);
    this.name = 'BaseBranchMissingError';
  }
}
/**
 * Recorded run base and the PR's GitHub base both exist and disagree.
 * The merge is refused. The PR base is not edited.
 */
export class BaseBranchMismatchError extends Error {
  constructor() {
    super(BASE_BRANCH_MISMATCH_HOLD_REASON);
    this.name = 'BaseBranchMismatchError';
  }
}

const DEFAULT_ALLOWED_BASES = 'dev,staging';

export interface MergeManagerLogger {
  info(bindings: Record<string, unknown>, message?: string): void;
  warn(bindings: Record<string, unknown>, message?: string): void;
}
export const MERGE_MANAGER_MODE_ENV = 'OVERSEER_MERGE_MANAGER_MODE' as const;
export const MERGE_MANAGER_MUTATIONS_ENABLED_ENV = 'MERGE_MANAGER_MUTATIONS_ENABLED' as const;
export const MERGE_MANAGER_ALLOWED_BASES_ENV = 'MERGE_MANAGER_ALLOWED_BASES' as const;
export const MERGE_MANAGER_BASE_EFFECT_OVERRIDES_ENV =
  'MERGE_MANAGER_BASE_EFFECT_OVERRIDES' as const;
export const MERGE_MANAGER_REVIEW_GATE_LOGIN_ENV = 'MERGE_MANAGER_REVIEW_GATE_LOGIN' as const;
export const MERGE_MANAGER_MODES = ['hold-canary', 'comment_findings', 'execute'] as const;
export type MergeManagerMode = (typeof MERGE_MANAGER_MODES)[number];
export const DEFAULT_MERGE_MANAGER_MODE: MergeManagerMode = 'hold-canary';

const DEFAULT_OPERATOR: MergeOperatorIdentity = {
  identity: MERGE_MANAGER_IDENTITY,
  provider: 'overseer',
  modelFamily: 'merge-manager',
};
const log = createLogger('overseer/merge-manager');

export interface MergeManagerDeps extends OverseerActionsDeps, GitHubClientDeps {
  /** Read the provenance-bound run's events; absent or throwing fails closed. */
  readonly readRunEvents?: (runId: string) => Promise<OverseerWorkflowEvent[]>;
  /**
   * Trace a PR-discovered (run-less) candidate to the run that opened it
   * (bdc-harness 5308). Absent keeps the run-less path unchanged; a rejection
   * fails closed with originating_run_unreadable.
   * Production wiring is findOriginatingRunForPullRequest over listOriginatingRunCandidates
   * (originating-run-lookup.ts), set in createRuntimeMergeManager.
   */
  readonly findOriginatingRun?: (
    input: OriginatingRunLookupInput
  ) => Promise<OriginatingRun | null>;
  readonly assembleEvidence?: (
    record: WatchedRunRecord
  ) => Promise<AssembledQualifiedMergeEvidence>;
  readonly evidenceAssemblyDeps?: MergeEvidenceAssemblyDeps;
  readonly judge?: (input: GrokJudgeEvidence) => Promise<GrokDispositionReceipt>;
  /**
   * Resolve the tip SHA of a run's worktree for provenance binding. Defaults to reading
   * it with git. Injected in tests to avoid real subprocesses.
   */
  readonly readWorktreeHeadSha?: (workingPath: string) => Promise<string | null>;
  readonly execute?: (
    evidence: QualifiedMergeEvidence
  ) => Promise<{ readonly merged: boolean; readonly message?: string; readonly sha?: string }>;
  readonly operator?: MergeOperatorIdentity;
  /**
   * Explicit Merge Manager mode. When set, overrides OVERSEER_MERGE_MANAGER_MODE.
   * Unset/unknown env values fail closed to hold-canary (no GitHub write).
   */
  /** Explicit mode override for tests/DI. Unknown values fail closed via resolveMergeManagerMode. */
  readonly mode?: string;
  /** Explicit activation/configuration overrides for tests and dependency injection. */
  readonly mutationsEnabled?: boolean;
  readonly allowedBases?: readonly string[];
  /**
   * Per-repo base-branch effect declarations, normally parsed from
   * MERGE_MANAGER_BASE_EFFECT_OVERRIDES. Injected in tests. Distinct from allowedBases:
   * allowedBases gates WHICH base names may be merged at all (repo-blind, unchanged);
   * this reclassifies what merging into one named repo+branch actually DEPLOYS.
   */
  readonly baseEffectOverrides?: ReadonlyMap<string, OverseerDeploymentEffect>;
  readonly reviewGateLogin?: string;
  /**
   * Optional logger. Tests inject a spy. Production uses the module logger.
   */
  readonly log?: MergeManagerLogger;
  /**
   * Operator-mailbox sender for the merge notice (WO-HARNESS-MERGE-MANAGER-RECOVERY-01).
   * Production passes createAuthenticatedMessage (overseer-runtime.ts); absent sends no
   * mailbox notice and logs merge-coordinator.merge_notice_failed.
   */
  readonly createMessage?: OperatorMessageSender;
}

// ------------------------------------------------------------------ merge notices
// WO-HARNESS-MERGE-MANAGER-RECOVERY-01: every confirmed merge, by the bridge or by this
// manager, posts a PR receipt and one operator-mailbox message carrying the full merge SHA.
// Notices are sent once, in the same tick; a failed send is logged and not retried. A
// failure on one channel never stops the other, and no notice path can call merge.

export type OperatorMessageSender = (
  context: DispatchSenderContext,
  data: CreateAuthenticatedMessageData
) => Promise<unknown>;

export const MERGE_NOTICE_FAILED_LOG = 'merge-coordinator.merge_notice_failed' as const;
export const MERGE_RECEIPT_COMMENT_MARKER = '<!-- merge-manager-receipt -->';
const OVERSEER_SYSTEM_SENDER: DispatchSenderContext = { kind: 'system', sender: 'overseer' };

/** Printable ASCII only, '@' defused, capped: safe inside a PR comment or mailbox body. */
export function sanitizeNoticeField(value: string, max = 300): string {
  return value
    .replace(/@/g, '(at)')
    .replace(/[^\x20-\x7e]/g, '')
    .slice(0, max);
}

export function mergeReceiptIdempotencyKey(
  ref: PullRequestRef,
  mergeSha: string | undefined,
  headSha: string
): string {
  return `overseer:merge-receipt:${ref.owner}/${ref.repo}#${ref.number}@${
    mergeSha && mergeSha.length > 0 ? mergeSha : `unknown-merge-sha-head-${headSha}`
  }`;
}

/** Declarative operator-mailbox text for a confirmed merge (no instruction, so the content guard admits it). */
export function mergeReceiptMailboxBody(input: {
  readonly ref: PullRequestRef;
  readonly prUrl: string;
  readonly baseBranch: string;
  readonly headSha: string;
  readonly mergeSha: string | undefined;
  readonly path: 'merge bridge' | 'merge manager';
}): string {
  const ownerRepo = sanitizeNoticeField(`${input.ref.owner}/${input.ref.repo}`);
  return [
    `Merged: ${sanitizeNoticeField(input.prUrl)} (${ownerRepo}#${input.ref.number}) into ${sanitizeNoticeField(input.baseBranch)}.`,
    `Merge commit: ${sanitizeNoticeField(input.mergeSha ?? 'unknown')}`,
    `Head: ${sanitizeNoticeField(input.headSha)}`,
    `Path: the ${input.path}, after an exact-head Overseer approval with required checks green.`,
    'No action is needed.',
  ].join('\n');
}

const GITHUB_PR_URL =
  /^https:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/pull\/([1-9][0-9]*)$/;

/**
 * Operator-mailbox text for a verdict whose merge retries ran out (bdc-xo#7211). It names
 * the pull request when the evidence or the verdict row's pr_url knows it; otherwise it says
 * in words that the pull request was not found, never "unknown".
 */
export function mergeRetriesExhaustedMailboxBody(input: {
  readonly ref: PullRequestRef | undefined;
  readonly prUrl: string | undefined;
  readonly verdictPrUrl: string | null | undefined;
  readonly ownerRepo: string | undefined;
  readonly verdictId: string;
  readonly woId: string;
  readonly headSha: string;
  readonly attempts: number;
  readonly reason: string;
}): string {
  const fromRow = input.ref ? null : GITHUB_PR_URL.exec(input.verdictPrUrl?.trim() ?? '');
  const ref = fromRow
    ? { owner: fromRow[1] ?? '', repo: fromRow[2] ?? '', number: Number(fromRow[3]) }
    : input.ref;
  let first: string;
  if (ref) {
    const url =
      (fromRow ? fromRow[0] : input.prUrl) ??
      `https://github.com/${ref.owner}/${ref.repo}/pull/${ref.number}`;
    first = `Merge retries exhausted: ${sanitizeNoticeField(url)} (${sanitizeNoticeField(
      `${ref.owner}/${ref.repo}#${ref.number}`
    )}) was not merged after ${input.attempts} attempts.`;
  } else {
    const missing = input.reason.endsWith('open_pr_not_found')
      ? 'pull request not found open; it may already be merged or closed'
      : 'pull request could not be identified';
    const where = [
      input.prUrl ? `last seen ${input.prUrl}` : null,
      input.ownerRepo ? `repo ${input.ownerRepo}` : null,
      `verdict ${input.verdictId}`,
      input.woId ? `WO ${input.woId}` : null,
    ]
      .filter(Boolean)
      .join(', ');
    first = `Merge retries exhausted: ${missing} (${sanitizeNoticeField(where)}). It was not merged after ${input.attempts} attempts.`;
  }
  return [
    first,
    `Head: ${sanitizeNoticeField(input.headSha)}`,
    `Last reason: ${sanitizeNoticeField(input.reason)}`,
    'Next action: a person reads the cause in the archon-app-1 logs (merge-coordinator.merge_deferred, and overseer.github_real_deps.review_conflict_lookup_failed for a lookup failure), fixes it, and decides whether the pull request is merged by hand or reviewed again at a new head. The merge manager will not retry this verdict.',
  ].join('\n');
}

/** One operator-mailbox message. Never throws; a failure is logged with the channel. */
export async function sendOperatorMergeNotice(
  createMessage: OperatorMessageSender | undefined,
  notice: {
    readonly idempotencyKey: string;
    readonly body: string;
    readonly priority: 'normal' | 'blocker';
    readonly logFields: Record<string, unknown>;
  },
  logger: Pick<MergeManagerLogger, 'warn'>
): Promise<boolean> {
  if (!createMessage) {
    logger.warn(
      { ...notice.logFields, channel: 'operator_mailbox', error: 'sender_unavailable' },
      MERGE_NOTICE_FAILED_LOG
    );
    return false;
  }
  try {
    await createMessage(OVERSEER_SYSTEM_SENDER, {
      correlation_id: notice.idempotencyKey,
      idempotency_key: notice.idempotencyKey,
      task_type: 'agent_message',
      recipient: 'operator',
      priority: notice.priority,
      body: notice.body,
    });
    return true;
  } catch (error) {
    logger.warn(
      {
        ...notice.logFields,
        channel: 'operator_mailbox',
        error: sanitizeNoticeField(error instanceof Error ? error.message : String(error)),
      },
      MERGE_NOTICE_FAILED_LOG
    );
    return false;
  }
}

/**
 * The runtime manager's merge notices: one PR receipt (deduped on its key line, like the
 * bridge's) and one operator-mailbox message. Called only after a confirmed merge.
 */
async function postManagerMergeNotices(
  deps: MergeManagerDeps,
  record: WatchedRunRecord,
  evidence: QualifiedMergeEvidence,
  mergeSha: string | undefined
): Promise<void> {
  const logger = deps.log ?? log;
  const ref: PullRequestRef = {
    owner: evidence.owner,
    repo: evidence.repository,
    number: evidence.pr_number,
  };
  const prUrl = `https://github.com/${evidence.owner}/${evidence.repository}/pull/${evidence.pr_number}`;
  const logFields = {
    runId: record.runId,
    woId: record.woId,
    prUrl,
    headSha: evidence.head_sha,
    mergeSha: mergeSha ?? null,
  };
  const keyField = (value: string): string =>
    sanitizeNoticeField(value).replace(/[^A-Za-z0-9._:-]/g, '_');
  const keyLine = `<!-- merge-manager-receipt-key run=${keyField(record.runId)} head=${keyField(
    evidence.head_sha
  )} -->`;
  try {
    if (!deps.commentOnPullRequest) throw new Error('comment_channel_unavailable');
    const author = deps.commentAuthorLogin?.trim().toLowerCase();
    const existing =
      deps.listPullRequestComments && author ? await deps.listPullRequestComments(ref) : [];
    const already = existing.some(
      comment =>
        comment.authorLogin.trim().toLowerCase() === author &&
        comment.body.split(/\r?\n/).some(line => line.trim() === keyLine)
    );
    if (!already) {
      await deps.commentOnPullRequest({
        ...ref,
        body: [
          MERGE_RECEIPT_COMMENT_MARKER,
          keyLine,
          `Merged by the merge manager (unattended): run ${sanitizeNoticeField(record.runId, 80)} at head ${sanitizeNoticeField(evidence.head_sha.slice(0, 8))}, base ${sanitizeNoticeField(evidence.base_branch)}. Merge commit ${sanitizeNoticeField(mergeSha ?? 'unknown')}.`,
        ].join('\n'),
      });
    }
  } catch (error) {
    logger.warn(
      {
        ...logFields,
        channel: 'pr_comment',
        error: sanitizeNoticeField(error instanceof Error ? error.message : String(error)),
      },
      MERGE_NOTICE_FAILED_LOG
    );
  }
  await sendOperatorMergeNotice(
    deps.createMessage,
    {
      idempotencyKey: mergeReceiptIdempotencyKey(ref, mergeSha, evidence.head_sha),
      body: mergeReceiptMailboxBody({
        ref,
        prUrl,
        baseBranch: evidence.base_branch,
        headSha: evidence.head_sha,
        mergeSha,
        path: 'merge manager',
      }),
      priority: 'normal',
      logFields,
    },
    logger
  );
}

export type MergeManagerResult =
  | {
      readonly status: 'executed';
      readonly receipt: GrokDispositionReceipt;
      readonly execution: {
        readonly merged: boolean;
        readonly message?: string;
        readonly sha?: string;
      };
    }
  | {
      readonly status: 'held';
      readonly receipt: GrokDispositionReceipt | null;
      readonly execution: null;
      readonly reason: string;
      /** Present when the hold came from the provenance gate. */
      readonly provenance?: MergeProvenanceResult;
      /** Mode active when the hold/canary path ran. */
      readonly mode?: MergeManagerMode;
    };

/**
 * Resolve Merge Manager mode. Precedence: deps.mode -> env -> hold-canary.
 * Unknown / empty values fail closed to hold-canary (zero GitHub writes).
 * Accepts alias `comment-findings` -> `comment_findings`.
 */
export function resolveMergeManagerMode(
  raw: string | null | undefined = process.env[MERGE_MANAGER_MODE_ENV]
): MergeManagerMode {
  const normalized = (raw ?? '').trim().toLowerCase().replace(/-/g, '_');
  if (!normalized) return DEFAULT_MERGE_MANAGER_MODE;
  if (normalized === 'hold_canary') return 'hold-canary';
  if (normalized === 'comment_findings') return 'comment_findings';
  if (normalized === 'execute') return 'execute';
  return DEFAULT_MERGE_MANAGER_MODE;
}

function associationFields(
  record: WatchedRunRecord,
  evidence: QualifiedMergeEvidence,
  evidenceDigest: string,
  mode: MergeManagerMode
): Record<string, string | number> {
  return {
    runId: record.runId,
    woId: record.woId,
    owner: evidence.owner,
    repo: evidence.repository,
    prNumber: evidence.pr_number,
    headSha: evidence.head_sha,
    baseSha: evidence.base_sha,
    evidenceDigest,
    mode,
  };
}

function buildCanaryCommentBody(
  record: WatchedRunRecord,
  evidence: QualifiedMergeEvidence,
  evidenceDigest: string,
  mode: MergeManagerMode,
  disposition: string
): string {
  return [
    'Overseer Merge Manager canary (comment_findings).',
    `mode=${mode}`,
    `disposition=${disposition}`,
    `runId=${record.runId}`,
    `woId=${record.woId}`,
    `pr=${evidence.owner}/${evidence.repository}#${evidence.pr_number}`,
    `headSha=${evidence.head_sha}`,
    `baseSha=${evidence.base_sha}`,
    `evidenceDigest=${evidenceDigest}`,
    'merge=hard_off',
  ].join('\n');
}

function metadataString(record: WatchedRunRecord, keys: readonly string[]): string | null {
  const metadata = record.metadata ?? {};
  for (const key of keys) {
    const value = metadata[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return null;
}

function normalizeEffect(value: string | null | undefined): OverseerDeploymentEffect {
  const normalized = value?.trim().toLowerCase();
  if (normalized === 'production' || normalized === 'prod') return 'production';
  if (normalized === 'staging' || normalized === 'stage') return 'staging';
  if (normalized === 'dev' || normalized === 'development' || normalized === 'none') return 'none';
  if (normalized === 'unknown') return 'unknown';
  return 'none';
}

const EFFECT_SEVERITY: Record<OverseerDeploymentEffect, number> = {
  none: 0,
  staging: 1,
  unknown: 2,
  production: 3,
};

/**
 * A declared, per-repo classification of one base branch, keyed `owner/repo:branch`.
 *
 * The branch regex below is REPO-BLIND: it reads a base branch name and nothing else.
 * That is correct for lspro-react `main` (auto-promotes to production), shopops
 * `master`, and every `release/*` lineage -- and wrong for a repo whose `main` is not
 * a deployed surface at all. thinmansoftware/bdc-xo is docs, specs and scripts; merging
 * to its `main` deploys nothing, yet the regex called it production and the Merge
 * Manager held every one of its PRs for John forever.
 *
 * John's 2026-09-07 ruling ("yes add main") is executed here as a NARROW, DECLARED
 * exemption rather than a change to the regex: production mains stay production, and a
 * repo is only reclassified when an operator names it explicitly in the environment.
 */
type BaseEffectOverrides = ReadonlyMap<string, OverseerDeploymentEffect>;

function baseEffectOverrideKey(owner: string, repo: string, branch: string): string {
  return `${owner.trim().toLowerCase()}/${repo.trim().toLowerCase()}:${branch.trim().toLowerCase()}`;
}

/**
 * Parse MERGE_MANAGER_BASE_EFFECT_OVERRIDES: comma-separated `owner/repo:branch=effect`
 * entries, e.g. `thinmansoftware/bdc-xo:main=none`. Effects are the normal vocabulary
 * (none | staging | production; dev/prod/stage aliases accepted by normalizeEffect).
 *
 * NEVER THROWS. A malformed entry is dropped with a warn log naming it, so one bad
 * character in an env var cannot take the Merge Manager down -- it only means that one
 * repo keeps its branch-derived classification, which is the safe direction.
 */
export function parseBaseEffectOverrides(raw: string | undefined): BaseEffectOverrides {
  const overrides = new Map<string, OverseerDeploymentEffect>();
  if (!raw?.trim()) return overrides;

  for (const entry of raw.split(',')) {
    const trimmed = entry.trim();
    if (!trimmed) continue;
    const eq = trimmed.lastIndexOf('=');
    if (eq <= 0) {
      log.warn(
        { entry: trimmed, env: MERGE_MANAGER_BASE_EFFECT_OVERRIDES_ENV },
        'merge_manager.base_effect_override_malformed -- expected owner/repo:branch=effect'
      );
      continue;
    }
    const target = trimmed.slice(0, eq).trim();
    const rawEffect = trimmed
      .slice(eq + 1)
      .trim()
      .toLowerCase();
    const slash = target.indexOf('/');
    const colon = target.indexOf(':', slash + 1);
    if (slash <= 0 || colon <= slash + 1 || colon === target.length - 1) {
      log.warn(
        { entry: trimmed, env: MERGE_MANAGER_BASE_EFFECT_OVERRIDES_ENV },
        'merge_manager.base_effect_override_malformed -- expected owner/repo:branch=effect'
      );
      continue;
    }
    // normalizeEffect() falls back to 'none' for anything it does not recognize, which
    // would silently turn a typo into the most permissive value. Validate the literal.
    if (rawEffect !== 'none' && rawEffect !== 'staging' && rawEffect !== 'production') {
      log.warn(
        { entry: trimmed, effect: rawEffect, env: MERGE_MANAGER_BASE_EFFECT_OVERRIDES_ENV },
        'merge_manager.base_effect_override_malformed -- effect must be none|staging|production'
      );
      continue;
    }
    const owner = target.slice(0, slash);
    const repo = target.slice(slash + 1, colon);
    const branch = target.slice(colon + 1);
    overrides.set(baseEffectOverrideKey(owner, repo, branch), normalizeEffect(rawEffect));
  }
  return overrides;
}

/**
 * Classify the deployment effect of merging this PR.
 *
 * PRECEDENCE IS DELIBERATE, and reads in one direction only -- toward the stricter value:
 *
 *   1. BRANCH REGEX (repo-blind) -- production for main/master/release/prod/production.
 *   2. PER-REPO OVERRIDE (operator-declared env) -- replaces the branch verdict for the
 *      one repo+branch it names. This is the only step that may LOWER severity, and it
 *      exists because the regex cannot tell a deployed `main` from a docs `main`.
 *   3. RUN METADATA (agent-written) -- may only ESCALATE, never downgrade.
 *
 * Before 2026-07-25 metadata was consulted FIRST and returned outright, so a run whose
 * metadata said `environment: dev` while targeting `main` was classified `none` and
 * skipped John's production hold entirely -- an agent-authored string could switch off
 * the gate. That ordering is preserved: an agent can declare something MORE dangerous
 * than it looks (useful, and safe), but can never declare a production merge harmless.
 *
 * The override is deliberately WEAKER than metadata: if run metadata already declares
 * 'production', an override to 'none' is REFUSED with a warn log and 'production' stands.
 * An operator's static env line never silently overrules a run that said, at build time,
 * that it touches production.
 */
function determineDeploymentEffect(
  record: WatchedRunRecord,
  baseBranch: string | null,
  overrides: BaseEffectOverrides = new Map()
): OverseerDeploymentEffect {
  const branch = baseBranch?.toLowerCase() ?? '';
  const branchEffect: OverseerDeploymentEffect =
    /^(main|master|release|prod|production)(\/|-|$)/.test(branch) ? 'production' : 'none';

  const declared = metadataString(record, [
    'resulting_deployment_effect',
    'resultingDeploymentEffect',
    'deployment_effect',
    'deploymentEffect',
    'environment',
  ]);
  const declaredEffect = declared ? normalizeEffect(declared) : null;

  const override =
    record.owner && record.repo && branch
      ? overrides.get(baseEffectOverrideKey(record.owner, record.repo, branch))
      : undefined;

  let baseline: OverseerDeploymentEffect = branchEffect;
  if (override !== undefined) {
    if (declaredEffect === 'production' && EFFECT_SEVERITY[override] < EFFECT_SEVERITY.production) {
      log.warn(
        {
          runId: record.runId,
          woId: record.woId,
          owner: record.owner,
          repo: record.repo,
          baseBranch: branch,
          override,
          env: MERGE_MANAGER_BASE_EFFECT_OVERRIDES_ENV,
        },
        'merge_manager.base_effect_override_refused -- run metadata declares production; keeping production'
      );
    } else {
      if (override !== branchEffect) {
        log.info(
          {
            runId: record.runId,
            woId: record.woId,
            owner: record.owner,
            repo: record.repo,
            baseBranch: branch,
            branchEffect,
            override,
          },
          'merge_manager.base_effect_override_applied'
        );
      }
      baseline = override;
    }
  }

  if (declaredEffect === null) return baseline;
  return EFFECT_SEVERITY[declaredEffect] > EFFECT_SEVERITY[baseline] ? declaredEffect : baseline;
}

async function defaultAssembleEvidence(
  record: WatchedRunRecord,
  deps: MergeManagerDeps
): Promise<AssembledQualifiedMergeEvidence> {
  if (deps.evidenceAssemblyDeps) {
    return assembleQualifiedMergeEvidence(record, deps.evidenceAssemblyDeps);
  }
  // Fail closed on unknown identity: a merge is the one action that must never run
  // against a repository we inferred. The repo used to be silently defaulted upstream,
  // which meant "no repo recorded" and "bdc-harness" were the same value here.
  if (!record.owner || !record.repo) {
    throw new Error('merge_manager_run_repo_identity_missing');
  }
  const owner = record.owner;
  const repository = record.repo;
  const prEvidence = await deps.findPullRequest({
    owner,
    repo: repository,
    headBranch: record.headBranch,
    woId: record.woId,
  });
  const pr = prEvidence.pr ?? record.prEvidence.pr;
  // 17th canary defect (2026-08-26): run metadata never carries head_sha
  // (the same metadata that carried no repo and no branch -- defects 2-3),
  // so this resolved to '' and the exact-head approval precondition compared
  // reviews against an empty string: review_gate_approval_missing_for_head,
  // forever, structurally. GitHub's own view of the head -- fetched two lines
  // up and explicitly documented as the provenance anchor -- is the truth.
  const headSha = metadataString(record, ['head_sha', 'headSha']) ?? prEvidence.headSha ?? '';
  const baseSha = metadataString(record, ['base_sha', 'baseSha']) ?? '';
  // Fail closed on an unknown base (bdc-xo#2131). Metadata wins when it names a
  // base. When it does not, GitHub's own base -- already fetched above -- is
  // used and logged. When the two disagree the merge is refused. When both are
  // empty there is still no implicit default.
  const metadataBase = metadataString(record, ['base_branch', 'baseBranch']);
  const githubBase =
    trimmedBranch(prEvidence.baseBranch) ?? trimmedBranch(record.prEvidence?.baseBranch);
  let baseBranch: string;
  if (metadataBase && githubBase && metadataBase !== githubBase) {
    throw new BaseBranchMismatchError();
  } else if (metadataBase) {
    baseBranch = metadataBase;
  } else if (githubBase) {
    const fallbackLog = deps.log ?? log;
    fallbackLog.info(
      { runId: record.runId },
      `merge_manager.base_branch_github_fallback runId=${record.runId}`
    );
    baseBranch = githubBase;
  } else {
    throw new BaseBranchMissingError();
  }
  const changedFiles = metadataString(record, ['changed_files', 'changedFiles'])
    ?.split(',')
    .map(path => path.trim())
    .filter(Boolean);
  return assembleQualifiedMergeEvidence(record, {
    operator: deps.operator ?? DEFAULT_OPERATOR,
    readPolicy: async () => ({
      registry: { schema_version: 'overseer-action-policy-v1', entries: [] },
      credentialPrincipal: deps.operator?.identity ?? MERGE_MANAGER_IDENTITY,
      resultingDeploymentEffect: determineDeploymentEffect(
        record,
        baseBranch,
        deps.baseEffectOverrides ??
          parseBaseEffectOverrides(process.env[MERGE_MANAGER_BASE_EFFECT_OVERRIDES_ENV])
      ),
    }),
    readPullRequest: async () => ({
      owner: pr?.owner ?? owner,
      repository: pr?.repo ?? repository,
      baseBranch,
      changedFiles: changedFiles ?? [],
      prNumber: pr?.number ?? 0,
      headSha,
      baseSha,
      prEvidence,
      requiredChecks:
        prEvidence.checks.total > 0
          ? [{ name: 'required-checks', conclusion: 'success', head_sha: headSha }]
          : [],
      reviews: [{ resolved: true }],
    }),
    readIndependentReview: async () => null,
    readManifestV2: async () => null,
    readM31Proposal: async () => ({
      proposalId: null,
      present: false,
      verifierRegistryDigest: '',
    }),
    readFusionEvidence: async () => null,
    compareFinalState: async () => true,
  });
}

function buildJudgeEvidence(
  record: WatchedRunRecord,
  evidence: QualifiedMergeEvidence,
  evidenceDigest: string
): GrokJudgeEvidence {
  const pr = evidence.record.prEvidence;
  return {
    woId: record.woId,
    prNumber: evidence.pr_number,
    prTitle: pr.prTitle ?? '',
    headSha: evidence.head_sha,
    baseSha: evidence.base_sha,
    evidenceDigest,
    operator: {
      identity: evidence.operator.identity,
      provider: evidence.operator.provider,
      modelFamily: evidence.operator.model_family,
    },
    checksSummary: pr.checks,
    filesChangedCount: pr.filesChangedCount ?? evidence.changed_files.length,
    diffStat: pr.diffStat ?? '',
  };
}

function receiptMatches(
  receipt: GrokDispositionReceipt,
  evidence: QualifiedMergeEvidence,
  evidenceDigest: string
): boolean {
  return (
    receipt.schemaVersion === 'overseer-grok-merge-disposition-v1' &&
    receipt.woId === evidence.record.woId &&
    receipt.prNumber === evidence.pr_number &&
    receipt.headSha === evidence.head_sha &&
    receipt.baseSha === evidence.base_sha &&
    receipt.evidenceDigest === evidenceDigest &&
    receipt.operator.identity === evidence.operator.identity &&
    receipt.operator.provider === evidence.operator.provider &&
    receipt.operator.modelFamily === evidence.operator.model_family &&
    ((receipt.disposition === 'approve' && receipt.reason === 'judge_approve') ||
      (receipt.disposition === 'hold' && receipt.reason !== 'judge_approve'))
  );
}

function holdReceipt(
  evidence: QualifiedMergeEvidence,
  evidenceDigest: string,
  reason: GrokDispositionReceipt['reason']
): GrokDispositionReceipt {
  return {
    schemaVersion: 'overseer-grok-merge-disposition-v1',
    disposition: 'hold',
    reason,
    woId: evidence.record.woId,
    prNumber: evidence.pr_number,
    headSha: evidence.head_sha,
    baseSha: evidence.base_sha,
    evidenceDigest,
    operator: {
      identity: evidence.operator.identity,
      provider: evidence.operator.provider,
      modelFamily: evidence.operator.model_family,
    },
  };
}

async function recordManagerAction(
  deps: MergeManagerDeps,
  record: WatchedRunRecord,
  action: string,
  result: string
): Promise<void> {
  await deps.insertOverseerAction({
    runId: record.runId,
    woId: record.woId,
    class: record.errorClass ?? 'tail_node_false_fail',
    action,
    result,
  });
}

async function defaultExecute(
  deps: MergeManagerDeps,
  evidence: QualifiedMergeEvidence
): Promise<{ readonly merged: boolean; readonly message?: string; readonly sha?: string }> {
  return deps.mergePullRequest({
    owner: evidence.owner,
    repo: evidence.repository,
    number: evidence.pr_number,
    commitTitle: `Overseer merge ${evidence.record.woId}`,
    expectedHeadSha: evidence.head_sha,
  });
}

function envFlagEnabled(raw: string | undefined): boolean {
  return raw?.trim().toLowerCase() === 'true';
}

// AGD Keep this DI/legacy parser stable while its values feed the shared synthesized repo policy.
function allowedBasesFromEnv(raw: string | undefined): readonly string[] {
  return (raw ?? DEFAULT_ALLOWED_BASES)
    .split(',')
    .map(value => value.trim().toLowerCase())
    .filter(Boolean);
}

function trimmedBranch(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export type EvidenceHoldReason =
  | typeof ORIGINATING_RUN_FAILED_EVIDENCE_HOLD_REASON
  | typeof ORIGINATING_RUN_FAILED_HOLD_REASON
  | typeof ORIGINATING_RUN_UNREADABLE_HOLD_REASON
  | typeof ORIGINATING_RUN_IN_PROGRESS_HOLD_REASON;

export interface OriginatingEvidenceRun {
  runId: string;
  status: string;
  reason?: string;
  lastEvent?: OverseerWorkflowEvent;
}

export interface EvidenceHoldTarget extends PullRequestRef {
  headSha: string;
}

type EvidenceGitHubDeps = Pick<
  GitHubClientDeps,
  'listPullRequestComments' | 'commentOnPullRequest' | 'commentAuthorLogin' | 'addPullRequestLabels'
>;

export async function originatingEvidenceFailure(
  record: OriginatingEvidenceRun,
  readRunEvents?: (runId: string) => Promise<OverseerWorkflowEvent[]>
): Promise<{ reason: EvidenceHoldReason; error: string } | null> {
  try {
    if (!record.runId.trim() || !readRunEvents) {
      throw new Error('originating run events reader unavailable');
    }
    const events = await readRunEvents(record.runId);
    // Reject a malformed/cross-run response rather than treating it as a passing gate.
    if (!Array.isArray(events) || events.some(event => event.workflow_run_id !== record.runId)) {
      throw new Error('originating run events could not be resolved');
    }
    const failedNode = events.find(
      event => event.event_type === 'node_failed' && event.step_name === 'manifest-evidence-check'
    );
    if (failedNode) {
      return {
        reason: ORIGINATING_RUN_FAILED_EVIDENCE_HOLD_REASON,
        error: eventMessage(failedNode),
      };
    }
    if (record.status === 'failed') {
      const failure = [...events, ...(record.lastEvent ? [record.lastEvent] : [])].find(
        event =>
          (event.event_type === 'workflow_failed' || event.event_type === 'node_failed') &&
          (event.step_name === 'manifest-evidence-check' ||
            JSON.stringify(event.data).includes('manifest-evidence-check'))
      );
      if (failure || record.reason?.includes('manifest-evidence-check')) {
        return {
          reason: ORIGINATING_RUN_FAILED_EVIDENCE_HOLD_REASON,
          error: failure ? eventMessage(failure) : (record.reason ?? ''),
        };
      }
    }
    // Any OTHER failed node (WO-HARNESS-MERGE-GATES-01): a run recorded failed is held, whatever node
    // failed. run-less PRs (no traceable run) are not affected: they never reach this function.
    if (record.status === 'failed') {
      const failedNode = events.find(event => event.event_type === 'node_failed');
      return {
        reason: ORIGINATING_RUN_FAILED_HOLD_REASON,
        error: failedNode ? eventMessage(failedNode) : (record.reason ?? 'originating run failed'),
      };
    }
    // A reviewed checkpoint is not the final result of an active owning run.
    // Keep the existing failed-evidence reasons above; active holds cannot be adjudicated.
    if (!isRunTerminal(record.status)) {
      return {
        reason: ORIGINATING_RUN_IN_PROGRESS_HOLD_REASON,
        error: `originating run ${record.runId} is ${record.status}; its evidence gate has not finished`,
      };
    }
    return null;
  } catch (error) {
    return {
      reason: ORIGINATING_RUN_UNREADABLE_HOLD_REASON,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

/**
 * Evidence hold for a run-less (PR-discovered or run-less verdict) candidate.
 * Traces the PR to the run that opened it. Returns null when no run opened it
 * (a human PR proceeds on green, John 2026-09-07) or when the run's gate did
 * not fail. Fails closed: a lookup error holds as originating_run_unreadable.
 * A run that has not finished holds as originating_run_in_progress, because its
 * evidence gate has not run yet (the 2026-11-10 canary merged such a PR 5 minutes
 * before the gate failed).
 */
export async function runlessOriginatingEvidenceHold(
  input: OriginatingRunLookupInput,
  findOriginatingRun: (input: OriginatingRunLookupInput) => Promise<OriginatingRun | null>,
  readRunEvents?: (runId: string) => Promise<OverseerWorkflowEvent[]>
): Promise<{
  runId: string;
  failure: { reason: EvidenceHoldReason; error: string };
} | null> {
  let run: OriginatingRun | null;
  try {
    run = await findOriginatingRun(input);
  } catch (error) {
    return {
      runId: `pr-discovery:${input.owner}/${input.repo}#${String(input.number)}`,
      failure: {
        reason: ORIGINATING_RUN_UNREADABLE_HOLD_REASON,
        error: error instanceof Error ? error.message : String(error),
      },
    };
  }
  if (!run) return null;
  if (!isRunTerminal(run.status)) {
    return {
      runId: run.runId,
      failure: {
        reason: ORIGINATING_RUN_IN_PROGRESS_HOLD_REASON,
        error: `originating run ${run.runId} is ${run.status}; its evidence gate has not run yet`,
      },
    };
  }
  const failure = await originatingEvidenceFailure(
    { runId: run.runId, status: run.status },
    readRunEvents
  );
  return failure ? { runId: run.runId, failure } : null;
}

export async function evidenceAdjudicated(
  deps: EvidenceGitHubDeps,
  target: EvidenceHoldTarget,
  blockedLogins: readonly (string | undefined)[] = []
): Promise<boolean> {
  const allowed = (process.env[MERGE_MANAGER_EVIDENCE_ADJUDICATORS_ENV] ?? '')
    .split(',')
    .map(login => login.trim().toLowerCase())
    .filter(Boolean);
  if (allowed.length === 0 || !deps.listPullRequestComments) return false;
  const blocked = new Set(
    [
      MERGE_MANAGER_IDENTITY,
      'thinman-overseer',
      'thinman-review-gate',
      deps.commentAuthorLogin,
      target.author,
      process.env[MERGE_MANAGER_REVIEW_GATE_LOGIN_ENV],
      ...blockedLogins,
    ]
      .filter((login): login is string => Boolean(login))
      .map(login => login.trim().toLowerCase())
  );
  try {
    const comments = await deps.listPullRequestComments({
      owner: target.owner,
      repo: target.repo,
      number: target.number,
    });
    return comments.some(comment => {
      const login = comment.authorLogin.trim().toLowerCase();
      if (!allowed.includes(login) || blocked.has(login) || login.endsWith('[bot]')) return false;
      return comment.body.split(/\r?\n/).some(line => {
        const match = /^Evidence-Adjudication:[ \t]+(.+)$/.exec(line.trim());
        if (!match) return false;
        // Require the full current SHA as a token on this line, never an abbreviation/old quote.
        return (
          match[1]
            ?.match(/\b[0-9a-f]{40}\b/gi)
            ?.some(sha => sha.toLowerCase() === target.headSha.toLowerCase()) ?? false
        );
      });
    });
  } catch {
    return false;
  }
}

export async function postEvidenceHold(
  deps: EvidenceGitHubDeps,
  runId: string,
  target: EvidenceHoldTarget,
  failure: { reason: EvidenceHoldReason; error: string },
  mode: MergeManagerMode,
  mutationsEnabled: boolean
): Promise<void> {
  if (mode === 'hold-canary' || (mode === 'execute' && !mutationsEnabled)) return;
  const pr = { owner: target.owner, repo: target.repo, number: target.number };
  const inProgress = failure.reason === ORIGINATING_RUN_IN_PROGRESS_HOLD_REASON;
  const marker = inProgress
    ? `<!-- merge-evidence-hold-in-progress:${target.headSha} -->`
    : `<!-- merge-evidence-hold:${target.headSha} -->`;
  try {
    // Author-bound persistent marker, following postPolicySkipComment. No scan means
    // no safe once-per-head write; keep the hold and report the unavailable channel.
    if (!deps.commentOnPullRequest || !deps.listPullRequestComments || !deps.commentAuthorLogin) {
      throw new Error('evidence hold comment channel unavailable');
    }
    const comments = await deps.listPullRequestComments(pr);
    const exists = comments.some(
      comment =>
        comment.authorLogin.trim().toLowerCase() ===
          deps.commentAuthorLogin?.trim().toLowerCase() &&
        comment.body.split(/\r?\n/).some(line => line.trim() === marker)
    );
    if (!exists) {
      await deps.commentOnPullRequest({
        ...pr,
        body: [
          marker,
          failure.reason === ORIGINATING_RUN_FAILED_EVIDENCE_HOLD_REASON
            ? `Merge held: originating run ${runId} failed manifest-evidence-check`
            : failure.reason === ORIGINATING_RUN_FAILED_HOLD_REASON
              ? `Merge held: originating run ${runId} failed`
              : inProgress
                ? `Merge held: originating run ${runId} has not finished`
                : `Merge held: originating run ${runId} unreadable`,
          `headSha=${target.headSha}`,
          `reason=${failure.reason}`,
          failure.error.slice(0, 300),
        ].join('\n'),
      });
    }
  } catch (error) {
    log.warn(
      { runId, error, reason: failure.reason },
      'merge_manager.evidence_hold_comment_failed'
    );
  }
  // comment_findings only permits a comment, never a label mutation.
  // The in-progress hold carries no label: it lifts by itself when the run ends.
  if (mode === 'execute' && mutationsEnabled && !inProgress) {
    try {
      if (!deps.addPullRequestLabels) throw new Error('evidence hold label channel unavailable');
      await deps.addPullRequestLabels({ ...pr, labels: [EVIDENCE_HOLD_LABEL] });
    } catch (error) {
      log.warn(
        { runId, error, reason: failure.reason },
        'merge_manager.evidence_hold_label_failed'
      );
    }
  }
}

async function mergePreconditionMiss(
  deps: MergeManagerDeps,
  evidence: QualifiedMergeEvidence,
  allowedBases: readonly string[],
  useLegacyAllowedBases: boolean,
  reviewGateLogin: string
): Promise<string | null> {
  const headSha = evidence.head_sha;
  const checks = evidence.required_checks;
  // One rule for every merge path (WO-HARNESS-MERGE-GATES-01): merge-hold, run:blocked, owner:reworking,
  // a draft and a FALLBACK: title all refuse the merge. Before this the manager checked owner:reworking
  // alone, so a run-backed PR carrying merge-hold was merged (shopops-storefront PR 239, 2026-11-13).
  const holdReason = mergeHoldReason({
    labels: evidence.record.prEvidence.labels,
    draft: evidence.record.prEvidence.draft,
    title: evidence.record.prEvidence.prTitle,
  });
  if (holdReason) return holdReason;
  if (
    checks.length === 0 ||
    checks.some(check => !conclusionIsPassing(check.conclusion) || check.head_sha !== headSha)
  ) {
    return 'required_checks_not_green_on_head';
  }
  const ownerRepo = `${evidence.owner}/${evidence.repository}`.toLowerCase();
  const explicitPolicy = process.env[MERGE_MANAGER_REPO_POLICY_ENV];
  const policy = resolveMergeRepoPolicy({
    rawPolicy: explicitPolicy,
    legacyAllowedBases:
      explicitPolicy === undefined && useLegacyAllowedBases ? allowedBases : undefined,
    legacyRepos: explicitPolicy === undefined && useLegacyAllowedBases ? [ownerRepo] : undefined,
  });
  if (explicitPolicy === undefined && process.env[LEGACY_ALLOWED_BASES_ENV] !== undefined) {
    warnLegacyMergePolicy(LEGACY_ALLOWED_BASES_ENV);
  }
  // AGD Missing repo policy fails closed loudly; unattended:false keeps the existing base denial.
  if (!hasRepoPolicyEntry(ownerRepo, policy)) {
    log.warn(
      { repo: ownerRepo, env: MERGE_MANAGER_REPO_POLICY_ENV },
      'merge_manager.repo_policy_missing'
    );
    return 'repo_policy_missing';
  }
  if (!getRepoBasePolicy(ownerRepo, evidence.base_branch, policy)?.unattended) {
    return 'base_branch_not_allowed';
  }
  if (evidence.record.prEvidence.mergeable !== true) {
    return 'pull_request_not_mergeable';
  }
  if (!reviewGateLogin) return 'review_gate_login_unconfigured';
  if (!deps.listPullRequestReviews) return 'review_gate_reviews_unavailable';

  let reviews: Awaited<ReturnType<NonNullable<GitHubClientDeps['listPullRequestReviews']>>>;
  try {
    reviews = await deps.listPullRequestReviews({
      owner: evidence.owner,
      repo: evidence.repository,
      number: evidence.pr_number,
    });
  } catch {
    return 'review_gate_reviews_lookup_failed';
  }
  const normalizedLogin = reviewGateLogin.toLowerCase();
  return reviews.some(
    review =>
      review.login.toLowerCase() === normalizedLogin &&
      review.state.toUpperCase() === 'APPROVED' &&
      review.commitId === headSha
  )
    ? null
    : 'review_gate_approval_missing_for_head';
}

/**
 * Option B from the approved WO plan: this manager deliberately does not call
 * the legacy merge-ready assessment path, because that path contains a narrow
 * policy-tuple gate. This component owns the all-merging lifecycle directly.
 */
export function createMergeManager(
  deps: MergeManagerDeps
): (record: WatchedRunRecord) => Promise<MergeManagerResult> {
  const assembleEvidence =
    deps.assembleEvidence ??
    ((record: WatchedRunRecord): Promise<AssembledQualifiedMergeEvidence> =>
      defaultAssembleEvidence(record, deps));
  const judge = deps.judge ?? judgeWithGrok;
  const readWorktreeHeadSha = deps.readWorktreeHeadSha ?? readWorktreeHeadShaWithGit;
  const execute =
    deps.execute ??
    ((
      evidence: QualifiedMergeEvidence
    ): Promise<{ readonly merged: boolean; readonly message?: string; readonly sha?: string }> =>
      defaultExecute(deps, evidence));
  // deps.mode wins for tests/DI; else env; else hold-canary (fail closed).
  const mode = resolveMergeManagerMode(
    deps.mode !== undefined ? deps.mode : process.env[MERGE_MANAGER_MODE_ENV]
  );
  const mutationsEnabled =
    deps.mutationsEnabled ?? envFlagEnabled(process.env[MERGE_MANAGER_MUTATIONS_ENABLED_ENV]);
  const allowedBases =
    deps.allowedBases ?? allowedBasesFromEnv(process.env[MERGE_MANAGER_ALLOWED_BASES_ENV]);
  const useLegacyAllowedBases =
    deps.allowedBases !== undefined || process.env[MERGE_MANAGER_ALLOWED_BASES_ENV] !== undefined;
  const reviewGateLogin = (
    deps.reviewGateLogin ??
    process.env[MERGE_MANAGER_REVIEW_GATE_LOGIN_ENV] ??
    ''
  ).trim();

  return async (record: WatchedRunRecord): Promise<MergeManagerResult> => {
    let assembled: AssembledQualifiedMergeEvidence;
    try {
      assembled = await assembleEvidence(record);
    } catch (error) {
      if (error instanceof BaseBranchMissingError || error instanceof BaseBranchMismatchError) {
        const reason =
          error instanceof BaseBranchMismatchError
            ? BASE_BRANCH_MISMATCH_HOLD_REASON
            : BASE_BRANCH_MISSING_HOLD_REASON;
        await recordManagerAction(deps, record, 'merge_denied', reason);
        log.warn(
          { runId: record.runId, woId: record.woId, mode, reason },
          error instanceof BaseBranchMismatchError
            ? 'merge_manager.base_branch_mismatch_held -- recorded base disagrees with the PR base'
            : 'merge_manager.base_branch_missing_held -- run metadata and GitHub both yielded no base'
        );
        return {
          status: 'held',
          receipt: null,
          execution: null,
          reason,
          mode,
        };
      }
      throw error;
    }
    const { evidence, evidenceDigest } = assembled;

    if (evidence.resulting_deployment_effect === 'production') {
      await recordManagerAction(deps, record, 'merge_denied', PRODUCTION_EFFECT_HOLD_REASON);
      log.warn(
        { runId: record.runId, woId: record.woId, effect: 'production', mode },
        'merge_manager.production_effect_held_for_john'
      );
      return {
        status: 'held',
        receipt: null,
        execution: null,
        reason: PRODUCTION_EFFECT_HOLD_REASON,
        mode,
      };
    }

    // Provenance gate (John, 2026-07-23: "only act on runs it actually oversaw").
    // Runs BEFORE the judge: if we cannot attribute this PR to this run, there is
    // nothing worth judging. Fails closed -- any unresolvable input holds.
    //
    // One exception, added on John's 2026-09-07 ruling ("always merge on green,
    // you do not need to ask me"): a PR-first DISCOVERED candidate has no
    // originating run and so no worktree to bind against. That is an ABSENT run,
    // not an unverified one, and it does not hold -- see merge-provenance.ts.
    // It is recorded and logged by name so the relaxation is never silent.
    const provenance = await verifyMergeProvenance(record, evidence.record.prEvidence.headSha, {
      readWorktreeHeadSha,
    });
    if (provenance.verified && provenance.reason === 'no_run') {
      await recordManagerAction(deps, record, 'provenance_no_run', 'provenance_no_run');
      log.info(
        {
          runId: record.runId,
          woId: record.woId,
          prNumber: evidence.pr_number,
          prHeadSha: provenance.prHeadSha,
          baseBranch: evidence.base_branch,
          mode,
        },
        'merge_manager.provenance_no_run -- PR-discovered candidate, no originating run; proceeding on green'
      );
    }
    if (!provenance.verified) {
      await recordManagerAction(deps, record, 'merge_denied', `provenance_${provenance.reason}`);
      log.warn(
        {
          runId: record.runId,
          woId: record.woId,
          reason: provenance.reason,
          runHeadSha: provenance.runHeadSha,
          prHeadSha: provenance.prHeadSha,
          mode,
        },
        'merge_manager.provenance_unverified'
      );
      return {
        status: 'held',
        receipt: null,
        execution: null,
        reason: `provenance_${provenance.reason}`,
        provenance,
        mode,
      };
    }

    {
      const runless = provenance.reason === 'no_run';
      // Run-less candidates are traced to the run that opened the PR (bdc-harness 5308);
      // with no lookup wired, or no run found, the run-less path is unchanged.
      const traced =
        runless && deps.findOriginatingRun
          ? await runlessOriginatingEvidenceHold(
              {
                owner: evidence.owner,
                repo: evidence.repository,
                number: evidence.pr_number,
                headRef: evidence.record.prEvidence.pr?.headRef ?? record.headBranch,
              },
              deps.findOriginatingRun,
              deps.readRunEvents
            )
          : null;
      const holdRunId = traced ? traced.runId : record.runId;
      const failure = runless
        ? (traced?.failure ?? null)
        : await originatingEvidenceFailure(record, deps.readRunEvents);
      const target: EvidenceHoldTarget = {
        owner: evidence.owner,
        repo: evidence.repository,
        number: evidence.pr_number,
        headSha: evidence.head_sha,
        author: evidence.record.prEvidence.pr?.author,
      };
      // Unreadable state cannot be adjudicated as if it were a known failed gate.
      if (
        failure &&
        !(
          (failure.reason === ORIGINATING_RUN_FAILED_EVIDENCE_HOLD_REASON ||
            failure.reason === ORIGINATING_RUN_FAILED_HOLD_REASON) &&
          (await evidenceAdjudicated(deps, target, [
            reviewGateLogin,
            deps.operator?.identity,
            evidence.operator.identity,
            evidence.credential_principal,
          ]))
        )
      ) {
        await recordManagerAction(deps, record, 'merge_denied', failure.reason);
        log.warn(
          { runId: record.runId, woId: record.woId, mode, reason: failure.reason },
          'merge_manager.originating_evidence_held'
        );
        await postEvidenceHold(deps, holdRunId, target, failure, mode, mutationsEnabled);
        return {
          status: 'held',
          receipt: holdReceipt(evidence, evidenceDigest, failure.reason),
          execution: null,
          reason: failure.reason,
          mode,
        };
      }
    }

    let receipt: GrokDispositionReceipt;
    try {
      receipt = await judge(buildJudgeEvidence(record, evidence, evidenceDigest));
    } catch {
      receipt = holdReceipt(evidence, evidenceDigest, 'judge_error');
    }
    if (!receiptMatches(receipt, evidence, evidenceDigest)) {
      receipt = holdReceipt(evidence, evidenceDigest, 'judge_output_invalid');
    }
    if (receipt.disposition !== 'approve') {
      await recordManagerAction(deps, record, 'merge_denied', receipt.reason);
      return { status: 'held', receipt, execution: null, reason: receipt.reason, mode };
    }

    const association = associationFields(record, evidence, evidenceDigest, mode);

    // hold-canary (default): log would-comment / would-merge with association proof;
    // never call comment or merge APIs.
    if (mode === 'hold-canary') {
      log.info(association, 'merge_manager.would_comment');
      log.info(association, 'merge_manager.would_merge');
      await recordManagerAction(
        deps,
        record,
        'would_comment',
        JSON.stringify({ ...association, disposition: receipt.disposition })
      );
      await recordManagerAction(
        deps,
        record,
        'would_merge',
        JSON.stringify({ ...association, disposition: receipt.disposition, hold: 'hold_canary' })
      );
      return {
        status: 'held',
        receipt,
        execution: null,
        reason: 'hold_canary',
        mode,
      };
    }

    // comment_findings: may post one PR comment; merge stays hard-off.
    if (mode === 'comment_findings') {
      const body = buildCanaryCommentBody(
        record,
        evidence,
        evidenceDigest,
        mode,
        receipt.disposition
      );
      if (!deps.commentOnPullRequest) {
        log.warn(association, 'merge_manager.comment_channel_unavailable');
        await recordManagerAction(
          deps,
          record,
          'comment_channel_unavailable',
          JSON.stringify(association)
        );
        return {
          status: 'held',
          receipt,
          execution: null,
          reason: 'comment_channel_unavailable',
          mode,
        };
      }
      try {
        const commentResult = await deps.commentOnPullRequest({
          owner: evidence.owner,
          repo: evidence.repository,
          number: evidence.pr_number,
          body,
        });
        log.info(
          { ...association, commented: commentResult.commented, url: commentResult.url },
          'merge_manager.comment_findings'
        );
        await recordManagerAction(
          deps,
          record,
          'comment_findings',
          JSON.stringify({
            ...association,
            commented: commentResult.commented,
            url: commentResult.url ?? null,
            merge: 'hard_off',
          })
        );
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        log.warn({ ...association, error: message }, 'merge_manager.comment_findings_failed');
        await recordManagerAction(
          deps,
          record,
          'comment_findings_failed',
          JSON.stringify({ ...association, error: message, merge: 'hard_off' })
        );
      }
      return {
        status: 'held',
        receipt,
        execution: null,
        reason: 'comment_findings_merge_hard_off',
        mode,
      };
    }

    // execute: both legacy mode and the mutation flag are explicit opt-ins.
    if (!mutationsEnabled) {
      return {
        status: 'held',
        receipt,
        execution: null,
        reason: 'mutations_disabled',
        mode,
      };
    }

    const preconditionMiss = await mergePreconditionMiss(
      deps,
      evidence,
      allowedBases,
      useLegacyAllowedBases,
      reviewGateLogin
    );
    if (preconditionMiss) {
      await recordManagerAction(
        deps,
        record,
        'merge_denied',
        JSON.stringify({ ...association, precondition_miss_reason: preconditionMiss })
      );
      return {
        status: 'held',
        receipt,
        execution: null,
        reason: preconditionMiss,
        mode,
      };
    }

    const execution = await execute(evidence);
    await recordManagerAction(
      deps,
      record,
      execution.merged ? 'merged' : 'merge_failed',
      JSON.stringify({
        ...association,
        message:
          execution.message ??
          (execution.merged ? 'merge_manager_executed' : 'merge_manager_failed'),
        mutation_sent: execution.merged,
        merged_sha: execution.merged ? (execution.sha ?? null) : null,
      })
    );
    if (execution.merged) {
      await postManagerMergeNotices(deps, record, evidence, execution.sha);
    }
    return { status: 'executed', receipt, execution };
  };
}
