import { checkApprovalStalls } from './approval-stalls-runtime';
/**
 * Taskmaster Slice 1 loop (WO-HARNESS-TASKMASTER-SLICE1-01, M-133 CARRIED 3-0).
 *
 * Always-on deterministic loop that moves stalled work forward by sending
 * messages: delivering undelivered ratified rulings, nudging idle threads,
 * and escalating unclaimed P0s. All sends go through the dispatch DAL
 * (createAuthenticatedMessage) -- there is no second messaging path.
 *
 * Tick order (spec Section 8): pause state + epoch -> headroom -> reads ->
 * classify -> propose -> two-tick confirm -> guard -> journal ROW FIRST ->
 * epoch re-check -> createAuthenticatedMessage -> journal outcome + proof deadline.
 *
 * Budgets (ratified Q1): max 10 effects/tick, 1 effect/item/tick, max 3
 * automated interventions per item per 24h.
 */
import { createHash, randomUUID } from 'crypto';
import { createLogger } from '@archon/paths';
import { serviceGitHubFetchWithPermissionFallback } from '@archon/core/github/request';
import { getDatabase } from '@archon/core';
import { readCascadeRecord, runCascade } from '@archon/smart-cauldron/cascade';
import {
  CAULDRON_FOR_CODE_ENV,
  CAULDRON_FOR_CODE_OFF_REASON,
  checkCauldronForCode,
  isCauldronForCodeOn,
} from '@archon/smart-cauldron/cauldron-for-code';
import { bindingUsedPercent, resolveEntryThreshold } from '@archon/smart-cauldron/headroom';
import {
  assessDispatchRecipient,
  createAuthenticatedMessage,
  disposeMessageByMachine,
  getMessage,
  listMessages,
  listMessagesBySeqCursor,
  normalizeDispatchSubjectKey,
  type CreateAuthenticatedMessageData,
  type DispatchMessage,
  type DispatchRecipientAssessment,
} from '@archon/core/db/dispatch';
import * as taskmasterDb from '@archon/core/db/taskmaster';
import {
  parseRemediationCandidateBody,
  REMEDIATION_RECIPIENT,
  type RemediationCandidateBody,
} from '@archon/overseer/remediation-candidate';
import {
  adoptionContentHash,
  classifyThread,
  computeBlockerReport,
  computeNextAction,
  computeRemediationNudge,
  isSuppressedByNoise,
  MAX_INTERVENTIONS_PER_ITEM_24H,
  type ActionProposal,
  type RemediationEvidence,
  type ThreadSnapshot,
  type ThreadPriority,
  type TmActionType,
  usefulRateFloorBreached,
} from './rules';
import { dutyOfficerClockEnabled } from '../dispatch/duty-officer-clock';
import { validateProposal, WO_ID_RE, type TmAllowedRecipient } from './guard';
import {
  buildEscalationCommentBody,
  createDbEscalationDeliveryClaim,
  createRealEscalationDeliveryDeps,
  deliverEscalationToIssue,
  parseGithubThreadRef,
  parseOwnerLabel,
  resolveEscalateToIssueEnabled,
  type EscalationDeliveryDeps,
} from './escalation-delivery';
import {
  checkFireEligibility,
  type FireEligibilityDeps,
  type FireEligibilityResult,
  type PullListingMemo,
} from './fire-eligibility';
import { currentHeadroom, type HeadroomReading } from './ledger';
import { decideFireLane } from './lane-budget';
import { refreshLaneHealth } from './lane-health';
import { conductorSeatUsage } from '../services/conductor-seat-usage';
import { fireBackoffDecision } from './backoff';
import {
  checkExpectations,
  readCascadeWorkflowEvidence,
  type CascadeEvidenceDeps,
} from './expectations';
import { canonicalizeThreadRef } from './thread-ref';
import {
  decideEscalation,
  DEFAULT_MAX_EFFECTS_PER_TICK,
  escalationSkipKey,
  reasonForThreadRef,
  resolveEscalationCooldowns,
  resolveMaxEffectsPerTick,
  type CooldownConfigWarn,
} from './escalation-dedupe';
import { pageOnce } from '../dispatch/worker-heartbeat-alarm';
import { sendCanaryTelegramAlert } from '../services/canary-telegram-alert';
import {
  cascadeWoClaimDeps,
  defaultRunReader,
  isCascadeHolding,
  reconcileRetainedWoClaims,
  type ClaimRunReader,
} from '../cascade/wo-claim';
import { FireAdmissionDeferred } from '../cascade/fire-admission';
import { TERMINAL_WORKFLOW_STATUSES } from '@archon/workflows/schemas/workflow-run';
import {
  createDeadmanState,
  recordTickAttempt,
  recordTickHeartbeat,
  tickHealth,
  type DeadmanState,
  type TickHealth,
} from './deadman';

const log = createLogger('taskmaster/loop');

/**
 * One process-wide real escalation-delivery deps object, so its cached
 * poster-login lookup (GET /app for an App identity, GET /user for a PAT; used
 * to trust only Taskmaster's own marker comments) runs once per identity
 * rather than once per escalation.
 */
let realEscalationDelivery: EscalationDeliveryDeps | null = null;
function defaultEscalationDelivery(): EscalationDeliveryDeps {
  realEscalationDelivery ??= createRealEscalationDeliveryDeps();
  return realEscalationDelivery;
}

/**
 * Ratified Q1 budgets. MAX_EFFECTS_PER_TICK is the default AND the ceiling:
 * TASKMASTER_MAX_EFFECTS_PER_TICK (read each tick by resolveMaxEffectsPerTick in
 * escalation-dedupe.ts) can only lower it (WO-HARNESS-TASKMASTER-ESCALATE-P0-FLOOD-01).
 */
export const MAX_EFFECTS_PER_TICK = DEFAULT_MAX_EFFECTS_PER_TICK;

/** One log line per distinct invalid setting value, not one per tick. */
const warnedConfigValues = new Set<string>();
function defaultConfigWarn(variable: string, raw: string, fallback: number): void {
  const key = `${variable}=${raw}`;
  if (warnedConfigValues.has(key)) return;
  warnedConfigValues.add(key);
  log.warn({ variable, fallback }, 'taskmaster.config_value_invalid_using_default');
}
/** Conservative faucet bound for newly eligible work, within the shared cap. */
export const MAX_FIRES_PER_TICK = 3;

/**
 * John's answer B (2026-11-23, PR 6440 comment 7094544309; WO-HARNESS-TASKMASTER-NO-DAILY-
 * FIRE-CAP-01): after two automatic fires of ONE work order in a UTC day that end with no pull
 * request, Taskmaster stops firing that work order for the rest of the day and sends one
 * message saying so. Nothing else is limited, and there is no daily cap. A fixed number, read
 * from no setting: changing it is a spec change put to John first ("No hidden limits").
 */
export const MAX_NO_PR_FIRES_PER_WO_PER_DAY = 2;

/** Escalation reason of the one per-work-order stop message (John's answer B). */
export const WO_NO_PR_FIRES_STOP_REASON = 'wo_no_pr_fires_stop';
/** Cascade run statuses after which a fire can no longer open a pull request (incl. escalated). */
const TERMINAL_FIRE_RUN_STATUSES = new Set<string>(TERMINAL_WORKFLOW_STATUSES);

/**
 * Per-tick cap on blocker_report sends (WO-HARNESS-TASKMASTER-BLOCKER-REPORT-TO-DO-01).
 * With 27 label-blocked threads and up to 63 unclaimed P0s in tm_adoption, the
 * first cycle would otherwise flood the single xo mailbox; capping at 3 per
 * 15-minute tick drains the backlog over several ticks instead. Overflow is
 * journaled 'deferred' (not dropped), exactly like other budget overflow.
 */
export const MAX_BLOCKER_REPORTS_PER_TICK = 3;

/**
 * Pause effect-delivery gate (WO-HARNESS-TASKMASTER-PAUSE-GATE-ENFORCE-01).
 *
 * WO-HARNESS-TASKMASTER-UNPAUSE-AND-RESET-01 Section 6 authorizes only the
 * daily canary and self-pause notice to escape scope='effects'. A
 * pause with any non-'effects' scope keeps the legacy watching-never-dark
 * exemption for escalate_p0 and the digest. Callers must still check
 * pause_state !== 'RUNNING' before consulting this helper.
 */
export function isPauseEffectsExempt(proposalType: string, pauseScope: string | null): boolean {
  if (pauseScope === 'effects') {
    return proposalType === 'canary' || proposalType === 'self_pause_notice';
  }
  return (
    proposalType === 'escalate_p0' ||
    proposalType === 'digest' ||
    proposalType === 'self_pause_notice'
  );
}

/** Journal lookback used for dedupe and per-item budgets. */
const JOURNAL_LOOKBACK_MS = 7 * 24 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const PROOF_DEADLINE_MS = 24 * 60 * 60 * 1000;

export interface TaskmasterState {
  deadman: DeadmanState;
  tickIndex: number;
  /** Two-tick confirmation ledger: proposal key -> {tickIndex, epoch}. */
  pendingConfirm: Map<string, { tickIndex: number; epoch: number }>;
  /** Restart reconciliation runs once per process. */
  reconciled: boolean;
  /** Last tick on which a budget hold was made visible. */
  lastHoldMonitorTick: number | null;
  /**
   * Fire journal ids already logged at info today as not counted toward John's no-PR stop for
   * a fail-open reason (Board desk R7). Cleared when the UTC day changes.
   */
  noPrSkipLogged: { day: string; ids: Set<string> };
  /**
   * bdc-xo#7195: journal ids whose ungradable reason was already logged in this
   * process, so a permanently ungradable row is logged once, not every tick.
   * Pruned when the row leaves the 24-hour grading window.
   */
  ungradableLogged: Set<string>;
}

export function createTaskmasterState(intervalMs: number): TaskmasterState {
  return {
    deadman: createDeadmanState(intervalMs),
    tickIndex: 0,
    pendingConfirm: new Map(),
    reconciled: false,
    lastHoldMonitorTick: null,
    noPrSkipLogged: { day: '', ids: new Set() },
    ungradableLogged: new Set(),
  };
}

type TaskmasterDal = Pick<
  typeof taskmasterDb,
  | 'recordAction'
  | 'updateActionOutcome'
  | 'getActionsSince'
  | 'getPauseState'
  | 'setPauseState'
  | 'expireParkedActions'
  | 'gradeAction'
  | 'getActionByIdempotencyKey'
  | 'beginAdoptionSnapshot'
  | 'upsertAdoptionRow'
  | 'commitAdoptionSnapshot'
  | 'abandonAdoptionSnapshot'
  | 'getAdoption'
  | 'getAdoptionMeta'
> &
  // Suppression accessors (M-155 WO 3) are optional on injected DALs so
  // pre-WO3 test doubles keep compiling; when absent, durable suppression
  // writes are inert (the pure grade-based check still applies).
  Partial<
    Pick<
      typeof taskmasterDb,
      | 'getSuppression'
      | 'setSuppression'
      | 'clearSuppression'
      | 'registerExpectation'
      | 'getExpectationByRegistrationKey'
      | 'listPendingFireActions'
      | 'transitionPendingFireAction'
      | 'getExpectationCounts'
    >
  >;

export interface GithubIssueEvidence {
  state: 'open' | 'closed';
  updatedAt: string;
  labels: string[];
  assigneeCount: number;
  closedAt: string | null;
  assignedAt: string | null;
  activeStatusAt: string | null;
  progressRecordedAt: string | null;
  /** First assignee login, else a valid owner label, else null. */
  ownerLogin: string | null;
  latestMarkerKind: 'PROGRESS' | 'BLOCKED' | null;
  /** Marker comment body, trimmed, capped at 500 chars. */
  latestMarkerText: string | null;
  latestMarkerAt: string | null;
  lastMovementAt: string | null;
  lastMovementKind: 'closed' | 'assigned' | 'status_label' | 'progress_comment' | null;
}

/**
 * Read-only state of one pull request, the evidence for grading a
 * remediation_nudge. `headSha` is the PR's current head; `headCommittedAt` is the
 * committer date of that head when it differs from the rejected head (null when
 * unknown); `closedAt` is the close or merge time (null while the PR is open).
 */
export interface PullRequestState {
  state: 'open' | 'closed';
  headSha: string;
  headCommittedAt: string | null;
  closedAt: string | null;
  merged: boolean;
}

export interface TaskmasterDeps {
  /** Test seam; injected journal DALs never fall through into the live budget DB. */
  fireBudget?: Pick<
    typeof taskmasterDb,
    | 'reserveAutomaticFire'
    | 'authorizeAutomaticFire'
    | 'releaseAutomaticFire'
    | 'settleAutomaticFire'
    | 'listAutomaticFireAdmissions'
    | 'seedAutomaticFireHistory'
    | 'updateAutomaticFireExpectation'
  >;
  readFireCascade?: typeof readCascadeRecord;
  /** One workflow run for John's no-PR stop (wo-claim's run reader); null when unreadable. */
  readFireRun?: ClaimRunReader;
  /** Test seam: release retained shared WO claims whose runs are all terminal. */
  reconcileWoClaims?: () => Promise<string[]>;
  now?: () => Date;
  db?: TaskmasterDal;
  createTask?: typeof createAuthenticatedMessage;
  listUndeliveredRulings?: () => Promise<ThreadSnapshot[]>;
  /**
   * Overseer remediation candidates queued for Taskmaster
   * (WO-HARNESS-TASKMASTER-REMEDIATION-CONSUMER-01): queued, not-yet-consumed
   * `run_review` dispatch rows addressed to 'taskmaster' whose body parses as an
   * `overseer_remediation_candidate`. Defaults to defaultListRemediationCandidates.
   */
  listRemediationCandidates?: () => Promise<RemediationCandidate[]>;
  /**
   * Mark a consumed candidate row so the reader stops returning it. Defaults to
   * disposing the queued row by machine (route_disposition='expired'): the
   * 'taskmaster' principal is worker_poll, so the drain_on_start/notify_only
   * mailbox lifecycle (acknowledgeMessage/addressMessage) does not apply to it;
   * machine disposal is the correct system-actor consumption signal and still
   * leaves the row counted by the producer's attempt cap.
   */
  consumeRemediationCandidate?: (id: string) => Promise<void>;
  listThreads?: () => Promise<ThreadSnapshot[] | ListedThreadResult>;
  headroom?: () => Promise<HeadroomReading>;
  /** External-SOR check: does a dispatch row exist for this key, and when was it sent? */
  findEffectByIdempotencyKey?: (
    key: string
  ) => Promise<{ id: string; status: string; createdAt: string } | null>;
  getDispatchMessageById?: (id: string) => Promise<DispatchMessage | null>;
  /**
   * Resolve a recipient principal to its delivery_mode (M-155 Amendment 03).
   * Used to distinguish drain_on_start mailboxes (auto-addressed, never
   * human-read) from human-facing channels when grading an action 'unheard'.
   */
  assessDispatchRecipient?: (recipient: string) => Promise<DispatchRecipientAssessment>;
  getDispatchReceiptCutoverAt?: () => Promise<string | null>;
  /**
   * Test seam: receives each invalid cooldown or effect-cap setting read this
   * tick (WO-HARNESS-TASKMASTER-ESCALATE-P0-FLOOD-01). Default: one log line per
   * distinct invalid value.
   */
  onConfigWarning?: CooldownConfigWarn;
  getGithubIssueEvidence?: (
    threadRef: string,
    sinceIso: string
  ) => Promise<GithubIssueEvidence | null>;
  /**
   * Read the candidate PR a remediation_nudge was about (grading only).
   * `rejectedHeadSha` is the head recorded at nudge time; the committer date is
   * looked up only when the current head differs from it.
   */
  getPullRequestState?: (
    owner: string,
    repo: string,
    prNumber: number,
    rejectedHeadSha: string
  ) => Promise<PullRequestState | null>;
  checkFireEligibility?: (
    issueTitle: string,
    eligibilityDeps?: FireEligibilityDeps
  ) => Promise<FireEligibilityResult>;
  runCascade?: typeof runCascade;
  /** Spec reader for the Cauldron-for-code switch check (tests); defaults to bdc-xo main. */
  readWoSpec?: (woId: string) => Promise<string | null>;
  readFireCascadeEvidence?: typeof readCascadeWorkflowEvidence;
  getFireRunEvidence?: (
    woId: string,
    cascadeId: string,
    project?: string
  ) => Promise<{ status: string; prOpened?: boolean } | null>;
  getHealthSample?: typeof taskmasterDb.getHealthSample;
  /** Refresh cursor and zero tm_health before the lane decision. */
  refreshLaneHealth?: () => Promise<void>;
  /** Test/monitor observer invoked whenever the periodic budget-hold warning is emitted. */
  onFireBudgetHolding?: (tickIndex: number, reason: string) => void;
  checkExpectations?: (now: Date) => Promise<void>;
  /**
   * GitHub-issue escalation delivery seam
   * (WO-HARNESS-TASKMASTER-ESCALATE-TO-ISSUE-01). Tests inject fake
   * listIssueComments/postIssueComment; production defaults to
   * createRealEscalationDeliveryDeps(). The per-issue delivery claim comes
   * from escalationDelivery.claim when provided, else the database-backed
   * claim when the real DAL is in use (no deps.db), else none.
   */
  escalationDelivery?: EscalationDeliveryDeps;
  /**
   * Operator page transport for a REJECTED Dispatch send (fence 281). Defaults
   * to the same Telegram page the worker-heartbeat alarm uses; tests capture it.
   */
  pageOperator?: (text: string) => Promise<void>;
}

/** One operator page per thread per clock hour for rejected Dispatch sends. */
export const SEND_REJECTED_PAGE_BUCKET_MS = 60 * 60 * 1000;

/**
 * Map a Taskmaster thread ref to a Dispatch subject_key the core validator
 * (normalizeDispatchSubjectKey: wo:, digest:YYYY-MM-DD, gh:) accepts.
 *
 * gh:, wo: and digest: refs pass through unchanged (canonicalized). Remediation
 * refs keep their synthetic journal identity but group Dispatch rows by PR.
 * Any other ref -- dispatch:<message-id> from undelivered rulings, or a future non-GitHub
 * source -- maps deterministically to the documented Taskmaster day thread
 * digest:<UTC date of the send>. The original ref is not lost: it stays on the
 * tm_journal row's thread_ref and inside the message body. The validator is
 * NOT widened: wo:/digest:/gh: is the contract its other readers also enforce
 * (duty-officer-clock escalationSubjectKey), and subject_key here only groups
 * same-subject rows for the repeat_reason check, which every Taskmaster verb
 * already satisfies unconditionally (TM_REPEAT_REASON_BY_TYPE).
 */
export function dispatchSubjectKeyForThreadRef(threadRef: string, nowMs: number): string {
  const canonical = canonicalizeThreadRef(threadRef);
  try {
    return normalizeDispatchSubjectKey(canonical.replace(/^remediation:/, 'gh:'));
  } catch {
    return `digest:${new Date(nowMs).toISOString().slice(0, 10)}`;
  }
}

/**
 * Fail a Dispatch-refused Taskmaster send LOUD (fence 281): one error log line,
 * then an operator page through the worker-heartbeat alarm's journal-first
 * pageOnce, keyed per thread per clock hour so a retrying rejection pages once
 * an hour, never once a tick. The page row lands in tm_journal with the
 * failure, so a send that has no journal row of its own (the self-pause notice)
 * is still visible there. A failed page leaves its row 'failed' and the next
 * rejection in the hour retries it; it never throws into the tick.
 */
async function reportRejectedSend(
  deps: TaskmasterDeps,
  dal: TaskmasterDal,
  nowMs: number,
  args: {
    actionType: string;
    threadRef: string;
    subjectKey: string | null;
    idempotencyKey: string;
    journalId: string | null;
    failure: string;
  }
): Promise<void> {
  log.error(
    {
      actionType: args.actionType,
      threadRef: args.threadRef,
      subjectKey: args.subjectKey,
      idempotencyKey: args.idempotencyKey,
      failure: args.failure,
    },
    'taskmaster.dispatch_send_rejected'
  );
  const hourBucket = Math.floor(nowMs / SEND_REJECTED_PAGE_BUCKET_MS);
  const journalNote = args.journalId ? ` Journal row ${args.journalId} is failed.` : '';
  try {
    await pageOnce(
      {
        pageOperator: deps.pageOperator ?? ((text): Promise<void> => sendCanaryTelegramAlert(text)),
        journal: dal,
      },
      {
        idempotencyKey: `tm:send-rejected-page:${args.threadRef}:${hourBucket}`,
        threadRef: `dispatch-send-rejected:${args.threadRef}`,
        text:
          `[TASKMASTER SEND REJECTED] ${args.actionType} for ${args.threadRef} ` +
          `was refused by Dispatch: ${args.failure}.${journalNote}`,
        proposal: {
          kind: 'dispatch_send_rejected',
          action_type: args.actionType,
          thread_ref: args.threadRef,
          subject_key: args.subjectKey,
          journal_id: args.journalId,
          failure: args.failure,
        },
      }
    );
  } catch (pageError) {
    log.error(
      { err: pageError as Error, threadRef: args.threadRef },
      'taskmaster.dispatch_send_rejected_page_failed'
    );
  }
}

export interface TickResult {
  ran: boolean;
  successful: boolean;
  pauseState: taskmasterDb.TmPauseState;
  epoch: number;
  headroomState: HeadroomReading['state'];
  proposals: number;
  effects: number;
  parked: number;
  deferred: number;
  rejected: number;
  expired: number;
  failed: number;
  /**
   * bdc-xo#7195: sent actions that cannot be graded for a known, closed reason
   * (today only a fire_cauldron row whose cascade record is missing). They stay
   * ungraded and are re-checked each tick, but they are not tick failures.
   */
  ungradable: number;
}

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

interface TaskmasterEffectRow {
  id: string;
  status: string;
  created_at: string;
}
type TaskmasterEffectQuery = (
  sql: string,
  params: unknown[]
) => Promise<{ rows: readonly TaskmasterEffectRow[] }>;

export async function defaultFindEffectByIdempotencyKey(
  key: string,
  query: TaskmasterEffectQuery = (sql, params) =>
    getDatabase().query<TaskmasterEffectRow>(sql, params)
): Promise<{ id: string; status: string; createdAt: string } | null> {
  const result = await query(
    `SELECT id, status, created_at FROM agent_dispatch_messages
     WHERE idempotency_key = $1
       AND sender_principal_id = 'system:taskmaster'
     LIMIT 1`,
    [key]
  );
  const row = result.rows[0];
  return row ? { id: row.id, status: row.status, createdAt: row.created_at } : null;
}

/** Default fire evidence probe, kept injectable for source-backed regressions. */
export async function defaultGetFireRunEvidence(
  woId: string,
  cascadeId: string,
  project: string | undefined,
  deps: CascadeEvidenceDeps = {}
): Promise<{ status: string; prOpened?: boolean } | null> {
  return readCascadeWorkflowEvidence({ woId, cascadeId, project }, deps);
}

/** Undelivered ratified rulings: queued board-motion mailbox rows not yet acknowledged. */
async function defaultListUndeliveredRulings(): Promise<ThreadSnapshot[]> {
  const queued: DispatchMessage[] = await listMessages({ status: 'queued', limit: 200 });
  return queued
    .filter(m => m.task_type === 'board_motion' && m.acknowledged_at === null)
    .map(m => ({
      ref: `dispatch:${m.id}`,
      priority: 'P1' as ThreadPriority,
      lastActivityAt: m.created_at,
      undeliveredRulingId: m.id,
      recipient: m.resolved_recipient ?? m.recipient,
    }));
}

/** One Overseer remediation candidate: the dispatch row id plus its parsed body. */
export interface RemediationCandidate {
  id: string;
  body: RemediationCandidateBody;
}

/**
 * Queued Overseer remediation candidates for Taskmaster
 * (WO-HARNESS-TASKMASTER-REMEDIATION-CONSUMER-01).
 *
 * Lists queued `run_review` rows addressed to the remediation recipient
 * ('taskmaster') and keeps only authenticated `system:overseer` rows whose body parses as an
 * `overseer_remediation_candidate` via the producer's own parser. A row that
 * does not parse, or carries another kind, is ignored with one log line and
 * NEVER throws the tick. The open-only queued read excludes machine-ADDRESSED
 * (disposed) rows via `route_disposition IS NULL`, so a candidate whose
 * two-phase lifecycle has reached the address phase is not returned again. The
 * `acknowledged_at IS NULL` filter below matches the spec's "queued, UNACKNOWLEDGED
 * rows" wording and mirrors defaultListUndeliveredRulings; taskmaster is worker_poll
 * and never sets acknowledged_at on its own rows, so it is a no-op in practice that
 * keeps the reader honest if that ever changes.
 */
function isQueuedRemediationEnvelope(message: DispatchMessage | null): message is DispatchMessage {
  return (
    message !== null &&
    message.sender_principal_id === 'system:overseer' &&
    message.recipient === REMEDIATION_RECIPIENT &&
    message.status === 'queued' &&
    message.task_type === 'run_review' &&
    message.acknowledged_at === null &&
    message.addressed_at === null &&
    message.route_disposition === null
  );
}

export async function defaultListRemediationCandidates(
  listFn: typeof listMessagesBySeqCursor = listMessagesBySeqCursor
): Promise<RemediationCandidate[]> {
  const candidates: RemediationCandidate[] = [];
  let afterSeq: number | undefined;
  // First attempts intentionally remain queued. Walk by insertion sequence so
  // retained rows cannot hide a later candidate, even while rows are disposed.
  for (;;) {
    const queued = await listFn({
      recipient: REMEDIATION_RECIPIENT,
      task_type: 'run_review',
      status: 'queued',
      openOnly: true,
      afterSeq,
      limit: 200,
    });
    for (const message of queued) {
      if (!isQueuedRemediationEnvelope(message)) continue;
      const body = parseRemediationCandidateBody(message.body);
      if (!body) {
        log.warn({ messageId: message.id }, 'taskmaster.remediation_candidate_ignored');
        continue;
      }
      candidates.push({ id: message.id, body });
    }
    if (queued.length < 200) break;
    afterSeq = queued[queued.length - 1].cursor_seq;
  }
  return candidates;
}

export interface RemediationConsumptionDeps {
  getMessage?: typeof getMessage;
  listMessagesBySeqCursor?: typeof listMessagesBySeqCursor;
  disposeMessageByMachine?: typeof disposeMessageByMachine;
}

/** Existing two-phase lifecycle, injectable without changing dispatch authority. */
export async function defaultConsumeRemediationCandidate(
  id: string,
  deps: RemediationConsumptionDeps = {}
): Promise<void> {
  const read = deps.getMessage ?? getMessage;
  const list = deps.listMessagesBySeqCursor ?? listMessagesBySeqCursor;
  const dispose = deps.disposeMessageByMachine ?? disposeMessageByMachine;
  // Two-phase candidate lifecycle (WO-HARNESS-TASKMASTER-REMEDIATION-CONSUMER-01).
  //
  // taskmaster is a worker_poll principal, so the drain_on_start/notify_only
  // acknowledge/address mailbox calls (acknowledgeMessage / addressMessage)
  // reject its OWN rows. The take-up ACKNOWLEDGEMENT is therefore the nudge's
  // tm_journal 'sent' row under this proposal's idempotency key: that row -- not
  // a dispatch-row mutation -- is what stops the candidate re-sending every tick
  // (the same mechanism the deliver_ruling reminder relies on; it never re-fires
  // once journaled). The dispatch row itself is only ADDRESSED -- terminally
  // disposed -- once it can no longer yield a fresh nudge: the attempt cap is
  // reached, or a newer candidate for the same PR (the owner's new reviewed
  // head) has superseded it. Until one of those holds the row is deliberately
  // left live and unaddressed so a new head can still arrive, exactly as the
  // spec requires. Disposing on the first successful send (the prior behavior)
  // was a terminal one-phase disposal that both mislabeled a just-delivered
  // candidate 'expired' and killed a still-usable attempt slot before its head
  // could change.
  const row = await read(id);
  if (!isQueuedRemediationEnvelope(row)) return;
  const body = parseRemediationCandidateBody(row.body);
  if (!body) return;
  const capReached = body.attempt >= body.maxAttempts;
  let superseded = false;
  if (!capReached) {
    const siblings = await defaultListRemediationCandidates(list);
    superseded = siblings.some(sibling => {
      if (sibling.id === id) return false;
      const other = sibling.body;
      return (
        other.owner.toLowerCase() === body.owner.toLowerCase() &&
        other.repo.toLowerCase() === body.repo.toLowerCase() &&
        other.prNumber === body.prNumber &&
        other.attempt > body.attempt
      );
    });
  }
  // ACKNOWLEDGE phase only: the nudge is sent and journaled, but a fresh head
  // could still arrive, so leave the row live (unaddressed).
  if (!capReached && !superseded) return;
  // ADDRESS phase: no further nudge can come from this row. Dispose it. A row a
  // racing tick already disposed is a success here, not a warning.
  const current = await read(id);
  if (!isQueuedRemediationEnvelope(current) || current.body !== row.body) return;
  const result = await dispose({
    id,
    actor: 'system:taskmaster-remediation',
    disposition: 'expired',
    requireNoReceipt: true,
  });
  if (!result.ok && result.reason !== 'already_disposed') {
    log.warn(
      { messageId: id, reason: result.reason },
      'taskmaster.remediation_candidate_dispose_failed'
    );
  }
}

export function priorityFromLabels(labels: string[]): ThreadPriority | null {
  for (const p of ['P0', 'P1', 'P2', 'P3'] as const) {
    if (
      labels.some(label => {
        const match = /^(?:prio:|priority:)?p([0-3])$/i.exec(label.trim());
        return match?.[1] === p.slice(1);
      })
    )
      return p;
  }
  return null;
}

interface GithubIssue {
  number: number;
  title?: string;
  updated_at: string;
  labels: ({ name?: string } | string)[];
  assignees?: { login?: string }[];
  pull_request?: unknown;
}

/**
 * Both work labels the spec names (Section 8: "gh issues (label wo/arc)").
 * The GitHub issues API treats `labels=a,b` as AND (issues carrying BOTH
 * labels), so each label is queried separately and results are deduped by
 * issue number -- OR semantics, never requiring both simultaneously.
 */
// Project-labelled issues without an explicit priority default to P1 during
// adoption; priority-less wo and arc issues remain in the triage list.
const WORK_LABELS = ['wo', 'project', 'arc'] as const;
const MAX_PAGES_PER_LABEL = 10;
const GITHUB_RATE_LIMIT_FLOOR = 5;
/** Max GitHub search requests for open-PR claims inside one defaultListThreads call. */
const PR_CLAIM_LOOKUP_CAP = 10;

/**
 * Default max evidence enrichments per adoption refresh tick.
 * Rate-limit math (authenticated REST = 5,000 req/hour rolling):
 *   each evidence fetch = 3 requests; listThreads ~= 3/label/repo.
 *   budget 10 => 3 + 30 = 33 req/tick * 60 ticks/hr ~= 1,980/hr (fits under 5k).
 *   budget 30 would be ~5,580/hr and would stall against the floor.
 * Overridable at runtime via TASKMASTER_ADOPTION_EVIDENCE_BUDGET
 * (see resolveAdoptionEvidenceBudgetPerTick).
 */
export const ADOPTION_EVIDENCE_BUDGET_PER_TICK = 10;

export function resolveAdoptionEvidenceBudgetPerTick(
  raw: string | undefined = process.env.TASKMASTER_ADOPTION_EVIDENCE_BUDGET
): number {
  const parsed = Number.parseInt(raw ?? '', 10);
  if (Number.isInteger(parsed) && parsed >= 0) return parsed;
  return ADOPTION_EVIDENCE_BUDGET_PER_TICK;
}

// Thread-ref canonicalization now lives in ./thread-ref so rules.ts can share
// it without a circular import (imported at the top of this file). Re-exported
// here to preserve existing importers (loop.test.ts imports it from here).
export { canonicalizeThreadRef };

/**
 * Owner-login -> dispatch mailbox routing (M-155 WO 3). Named and testable,
 * but every entry deliberately resolves to 'xo' in this WO: of the allowlisted
 * recipients only 'xo' (XO's session-start reflex) and 'operator' (John) have
 * a consumer that drains the mailbox. Routing nudges to 'major-build' or
 * 'captain-ci' would manufacture a second dead-letter box -- exactly the
 * failure M-155 exists to end (920 unread 'xo' messages).
 *
 * PRECONDITION FOR WIDENING: a documented drain path for the target mailbox
 * (who reads it, on what cadence, verified). Widening is then a data change
 * here plus a follow-on WO -- never a silent edit.
 */
export const OWNER_RECIPIENT_MAP: Record<string, TmAllowedRecipient> = {
  xo: 'xo',
  'major-build': 'xo',
  'captain-ci': 'xo',
  operator: 'xo',
};

/** Resolve an issue owner login to the dispatch mailbox for ordinary nudges. */
export function resolveRecipient(ownerLogin: string | null | undefined): TmAllowedRecipient {
  const key = (ownerLogin ?? '').trim().toLowerCase();
  return OWNER_RECIPIENT_MAP[key] ?? 'xo';
}

/**
 * Same-subject repeat reasons, passed UNCONDITIONALLY per verb (M-155 WO 3).
 * dispatch.ts throws 'repeat_reason_required' when a prior row with the same
 * subject_key is terminal/handled and no repeat_reason was supplied; passing
 * the literal unconditionally is safe (stored only when a prior row matches)
 * and avoids a conditional whose edge case would surface as a journal outcome
 * of 'failed' rather than 'rejected' -- which matters immediately after the
 * WO 3 dead-letter script sets addressed_at on ~920 'xo' rows.
 */
export const TM_REPEAT_REASON_BY_TYPE: Record<TmActionType, string> = {
  nudge: 'tm:nudge:follow-up',
  escalate_p0: 'tm:escalate_p0:repeated',
  deliver_ruling: 'tm:deliver_ruling:repeated',
  digest: 'tm:digest:repeated',
  fire_cauldron: 'tm:fire_cauldron:repeated',
  blocker_report: 'tm:blocker_report:repeated',
  remediation_nudge: 'tm:remediation_nudge:repeated',
};

/** Listed work-SOR thread with optional adoption fields carried from the issue payload. */
export interface ListedThread extends ThreadSnapshot {
  title?: string | null;
  ownerLogin?: string | null;
  labels?: string[];
  beyondFirstPage?: boolean;
}

export type ListedThreadResult = ListedThread[] & { unlabelledPriorityTriage: string[] };

export interface AdoptionRefreshResult {
  ran: boolean;
  failed: boolean;
  error: string | null;
  snapshotId: string | null;
  rowCount: number;
  enrichedCount: number;
}

class GithubRateLimitBackoffError extends Error {}

function assertGithubRateLimit(response: Response, context: string): void {
  const remaining = Number.parseInt(response.headers.get('x-ratelimit-remaining') ?? '', 10);
  if (Number.isInteger(remaining) && remaining < GITHUB_RATE_LIMIT_FLOOR) {
    log.warn({ context, remaining }, 'taskmaster.github_rate_limit_backoff');
    throw new GithubRateLimitBackoffError(`taskmaster_github_rate_limit_backoff:${remaining}`);
  }
}

/**
 * Work-SOR read: open GitHub issues labeled wo, project, or arc across the configured
 * repos (bounded pagination per label -- see WORK_LABELS). Rate-limit-aware (Claude
 * seat amendment): honors x-ratelimit-remaining and backs off rather than
 * spinning. An incomplete or failed read throws so the tick cannot advance its
 * success heartbeat on a partial source snapshot. Exported for tests;
 * production callers use the tick() default. `fetchImpl` is injectable for
 * tests only.
 */
export async function defaultListThreads(
  fetchImpl: typeof fetch = fetch
): Promise<ListedThreadResult> {
  const repos = (process.env.TASKMASTER_GH_REPOS ?? 'thinmansoftware/bdc-xo')
    .split(',')
    .map(r => r.trim())
    .filter(Boolean);
  const threads: ListedThread[] = [];
  const unlabelledPriorityTriage: string[] = [];
  let prClaimLookups = 0;
  for (const repo of repos) {
    const seen = new Set<number>();
    const firstPages = new Map<(typeof WORK_LABELS)[number], GithubIssue[]>();

    const fetchPage = async (
      label: (typeof WORK_LABELS)[number],
      page: number
    ): Promise<GithubIssue[]> => {
      try {
        const response = await serviceGitHubFetchWithPermissionFallback({
          service: 'taskmaster',
          fetch: fetchImpl,
          url: `https://api.github.com/repos/${repo}/issues?state=open&labels=${label}&per_page=100&page=${page}`,
          init: { headers: { accept: 'application/vnd.github+json' } },
        });
        assertGithubRateLimit(response, `work-sor:${repo}:${label}:${page}`);
        if (!response.ok) {
          log.warn({ repo, label, page, status: response.status }, 'taskmaster.github_read_failed');
          throw new Error(`taskmaster_github_work_sor_read_failed:${response.status}`);
        }
        return (await response.json()) as GithubIssue[];
      } catch (error) {
        log.warn({ err: error as Error, repo, label, page }, 'taskmaster.github_read_error');
        throw error;
      }
    };

    const addIssues = async (issues: GithubIssue[], beyondFirstPage: boolean): Promise<void> => {
      for (const issue of issues) {
        if (issue.pull_request) continue;
        if (seen.has(issue.number)) continue; // carried both labels
        seen.add(issue.number);
        const labels = issue.labels.map(l => (typeof l === 'string' ? l : (l.name ?? '')));
        const normalizedLabels = labels.map(label => label.trim().toLowerCase());
        let priority = priorityFromLabels(labels);
        if (priority === null) {
          if (normalizedLabels.includes('project')) {
            priority = 'P1';
          } else {
            const ref = canonicalizeThreadRef(`gh:${repo}#${issue.number}`);
            unlabelledPriorityTriage.push(ref);
            log.warn({ threadRef: ref }, 'taskmaster.priority_triage_required');
            continue;
          }
        }
        const hasClaimStatus = normalizedLabels.some(label =>
          ['status:building', 'status:review'].includes(label)
        );
        const ownerFromLabel = parseOwnerLabel(JSON.stringify(labels));
        const ownerLogin = issue.assignees?.[0]?.login ?? ownerFromLabel;
        let isUnclaimed =
          (issue.assignees ?? []).length === 0 && !hasClaimStatus && ownerFromLabel === null;
        const woId = issue.title?.match(WO_ID_RE)?.[0];
        if (isUnclaimed && woId !== undefined && prClaimLookups < PR_CLAIM_LOOKUP_CAP) {
          prClaimLookups += 1;
          const claimed = await lookupOpenPrClaim(fetchImpl, repo, woId);
          if (claimed) isUnclaimed = false;
        }
        threads.push({
          ref: canonicalizeThreadRef(`gh:${repo}#${issue.number}`),
          priority,
          isCustomerFacing: labels.some(l => l.toLowerCase() === 'customer'),
          lastActivityAt: issue.updated_at,
          isBlocked: normalizedLabels.some(label =>
            ['blocked', 'status:blocked', 'wo:blocked'].includes(label)
          ),
          isHeld: normalizedLabels.some(label => ['hold', 'status:hold'].includes(label)),
          isUnclaimed,
          isUnclaimedP0: priority === 'P0' && isUnclaimed,
          recipient: resolveRecipient(ownerLogin),
          title: issue.title ?? null,
          ownerLogin,
          labels,
          beyondFirstPage,
        });
      }
    };

    // Process every label's first page before later pages so cross-label
    // duplicates retain first-page status regardless of label order.
    for (const label of WORK_LABELS) {
      const issues = await fetchPage(label, 1);
      firstPages.set(label, issues);
      await addIssues(issues, false);
    }
    for (const label of WORK_LABELS) {
      if (firstPages.get(label)?.length !== 100) continue;
      for (let page = 2; page <= MAX_PAGES_PER_LABEL; page += 1) {
        const issues = await fetchPage(label, page);
        await addIssues(issues, true);
        if (issues.length < 100) break;
        if (page === MAX_PAGES_PER_LABEL) {
          log.warn({ repo, label, page }, 'taskmaster.github_page_limit_reached');
          throw new Error('taskmaster_github_work_sor_incomplete');
        }
      }
    }
  }
  return Object.assign(threads, { unlabelledPriorityTriage });
}

interface GithubIssueDetail extends GithubIssue {
  state: 'open' | 'closed';
  closed_at?: string | null;
}

interface GithubIssueComment {
  created_at: string;
  body?: string | null;
  user?: { login?: string; type?: string } | null;
}

interface GithubIssueEvent {
  event?: string;
  created_at: string;
  label?: { name?: string } | null;
}

/** HTTP failure from the open-PR claim search. Carries the response status for the warning. */
class PrClaimLookupError extends Error {
  readonly status: number;

  constructor(status: number) {
    super(`taskmaster_pr_claim_lookup_failed:${status}`);
    this.name = 'PrClaimLookupError';
    this.status = status;
  }
}

/**
 * True when GitHub search returns at least one open pull request whose title
 * or body contains the work-order id, scoped to the repository owner.
 * Failures are logged and returned as false so the work-SOR read stays up.
 */
async function lookupOpenPrClaim(
  fetchImpl: typeof fetch,
  repo: string,
  woId: string
): Promise<boolean> {
  const slash = repo.indexOf('/');
  const owner = slash === -1 ? repo : repo.slice(0, slash);
  const query = `is:pr is:open in:title,body ${woId} org:${owner}`;
  const url = `https://api.github.com/search/issues?q=${encodeURIComponent(query)}&per_page=1`;
  try {
    const response = await serviceGitHubFetchWithPermissionFallback({
      service: 'taskmaster',
      fetch: fetchImpl,
      url,
    });
    if (!response.ok) {
      throw new PrClaimLookupError(response.status);
    }
    const body = (await response.json()) as { items?: unknown[] } | null;
    return Array.isArray(body?.items) && body.items.length > 0;
  } catch (error) {
    const err = error instanceof Error ? error : new Error(String(error));
    const status = error instanceof PrClaimLookupError ? error.status : undefined;
    log.warn({ err, repo, woId, status }, 'taskmaster.pr_claim_lookup_failed');
    return false;
  }
}

/**
 * Human (non-bot) comment that starts with [PROGRESS] or [BLOCKED] plus
 * non-whitespace. Regex and bot-check appear exactly once in this file.
 */
function isHumanMarkerComment(comment: GithubIssueComment): boolean {
  const login = comment.user?.login?.toLowerCase() ?? '';
  const isBot = comment.user?.type === 'Bot' || login.endsWith('[bot]') || login === 'taskmaster';
  return !isBot && /^\s*\[(?:PROGRESS|BLOCKED)\]\s+\S/i.test(comment.body ?? '');
}

function markerKindFromBody(body: string | null | undefined): 'PROGRESS' | 'BLOCKED' | null {
  // Kind is derived from a body already accepted by isHumanMarkerComment;
  // the marker regex must remain a single occurrence in this file.
  const open = (body ?? '').indexOf('[');
  if (open < 0) return null;
  const close = (body ?? '').indexOf(']', open + 1);
  if (close < 0) return null;
  const kind = (body ?? '')
    .slice(open + 1, close)
    .trim()
    .toUpperCase();
  if (kind === 'PROGRESS' || kind === 'BLOCKED') return kind;
  return null;
}

function truncateMarkerText(body: string | null | undefined): string | null {
  if (body === null || body === undefined) return null;
  const trimmed = body.trim();
  if (!trimmed) return null;
  return trimmed.length > 500 ? trimmed.slice(0, 500) : trimmed;
}

function computeLastMovement(
  closedAt: string | null,
  assignedAt: string | null,
  activeStatusAt: string | null,
  progressRecordedAt: string | null
): {
  lastMovementAt: string | null;
  lastMovementKind: 'closed' | 'assigned' | 'status_label' | 'progress_comment' | null;
} {
  const candidates: {
    at: string;
    kind: 'closed' | 'assigned' | 'status_label' | 'progress_comment';
  }[] = [];
  if (closedAt) candidates.push({ at: closedAt, kind: 'closed' });
  if (assignedAt) candidates.push({ at: assignedAt, kind: 'assigned' });
  if (activeStatusAt) candidates.push({ at: activeStatusAt, kind: 'status_label' });
  if (progressRecordedAt) candidates.push({ at: progressRecordedAt, kind: 'progress_comment' });
  if (candidates.length === 0) return { lastMovementAt: null, lastMovementKind: null };
  candidates.sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
  return { lastMovementAt: candidates[0].at, lastMovementKind: candidates[0].kind };
}

export async function defaultGetGithubIssueEvidence(
  threadRef: string,
  sinceIso: string,
  fetchImpl: typeof fetch = fetch
): Promise<GithubIssueEvidence | null> {
  const match = /^gh:([^#]+)#(\d+)$/.exec(threadRef);
  if (!match) return null;
  const repo = match[1];
  const issueNumber = match[2];
  const issueResponse = await serviceGitHubFetchWithPermissionFallback({
    service: 'taskmaster',
    fetch: fetchImpl,
    url: `https://api.github.com/repos/${repo}/issues/${issueNumber}`,
  });
  assertGithubRateLimit(issueResponse, `evidence:issue:${repo}#${issueNumber}`);
  if (!issueResponse.ok) {
    throw new Error(`taskmaster_github_issue_evidence_read_failed:${issueResponse.status}`);
  }
  const issue = (await issueResponse.json()) as GithubIssueDetail;
  // Fetch full comment list (no since=). Grading still filters post-since in
  // memory; adoption needs the latest marker regardless of age.
  const commentsResponse = await serviceGitHubFetchWithPermissionFallback({
    service: 'taskmaster',
    fetch: fetchImpl,
    url: `https://api.github.com/repos/${repo}/issues/${issueNumber}/comments?per_page=100`,
  });
  assertGithubRateLimit(commentsResponse, `evidence:comments:${repo}#${issueNumber}`);
  if (!commentsResponse.ok) {
    throw new Error(
      `taskmaster_github_issue_evidence_read_failed:comments:${commentsResponse.status}`
    );
  }
  const comments = (await commentsResponse.json()) as GithubIssueComment[];
  const eventsResponse = await serviceGitHubFetchWithPermissionFallback({
    service: 'taskmaster',
    fetch: fetchImpl,
    url: `https://api.github.com/repos/${repo}/issues/${issueNumber}/events?per_page=100`,
  });
  assertGithubRateLimit(eventsResponse, `evidence:events:${repo}#${issueNumber}`);
  if (!eventsResponse.ok) {
    throw new Error(`taskmaster_github_issue_evidence_read_failed:events:${eventsResponse.status}`);
  }
  const events = (await eventsResponse.json()) as GithubIssueEvent[];
  const humanMarkers = comments
    .filter(isHumanMarkerComment)
    .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at));
  const latestMarker = humanMarkers[0] ?? null;
  const progress = humanMarkers.find(c => Date.parse(c.created_at) >= Date.parse(sinceIso));
  const postSendEvents = events.filter(
    event => Date.parse(event.created_at) >= Date.parse(sinceIso)
  );
  const latestEventAt = (predicate: (event: GithubIssueEvent) => boolean): string | null =>
    postSendEvents
      .filter(predicate)
      .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at))[0]?.created_at ?? null;
  // Adoption last-movement uses the same four evidence fields, computed over
  // the full event/marker history (not only post-since) so a fresh enrichment
  // still surfaces older assignment/close/status/progress movement.
  const allLatestEventAt = (predicate: (event: GithubIssueEvent) => boolean): string | null =>
    events.filter(predicate).sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at))[0]
      ?.created_at ?? null;
  const closedAt = latestEventAt(event => event.event === 'closed');
  const assignedAt = latestEventAt(event => event.event === 'assigned');
  const activeStatusAt = latestEventAt(
    event =>
      event.event === 'labeled' &&
      ['status:building', 'status:review'].includes(event.label?.name?.trim().toLowerCase() ?? '')
  );
  const progressRecordedAt = progress?.created_at ?? null;
  const adoptionClosedAt = allLatestEventAt(event => event.event === 'closed');
  const adoptionAssignedAt = allLatestEventAt(event => event.event === 'assigned');
  const adoptionActiveStatusAt = allLatestEventAt(
    event =>
      event.event === 'labeled' &&
      ['status:building', 'status:review'].includes(event.label?.name?.trim().toLowerCase() ?? '')
  );
  const adoptionProgressAt = latestMarker?.created_at ?? null;
  const movement = computeLastMovement(
    adoptionClosedAt,
    adoptionAssignedAt,
    adoptionActiveStatusAt,
    adoptionProgressAt
  );
  const labels = issue.labels.map(label =>
    typeof label === 'string' ? label : (label.name ?? '')
  );
  return {
    state: issue.state,
    updatedAt: issue.updated_at,
    labels,
    assigneeCount: issue.assignees?.length ?? 0,
    closedAt,
    assignedAt,
    activeStatusAt,
    progressRecordedAt,
    ownerLogin: issue.assignees?.[0]?.login ?? parseOwnerLabel(JSON.stringify(labels)),
    latestMarkerKind: latestMarker ? markerKindFromBody(latestMarker.body) : null,
    latestMarkerText: latestMarker ? truncateMarkerText(latestMarker.body) : null,
    latestMarkerAt: latestMarker?.created_at ?? null,
    lastMovementAt: movement.lastMovementAt,
    lastMovementKind: movement.lastMovementKind,
  };
}

const GH_SLUG_RE = /^[A-Za-z0-9_.-]+$/;

interface GithubPullDetail {
  state: 'open' | 'closed';
  merged?: boolean;
  merged_at?: string | null;
  closed_at?: string | null;
  head?: { sha?: string };
}

/**
 * Default PR read for remediation grading: GET the pull request, and only when
 * its head differs from the rejected head, GET that commit for its committer
 * date. Read-only; uses the same service GitHub path as the issue evidence.
 */
export async function defaultGetPullRequestState(
  owner: string,
  repo: string,
  prNumber: number,
  rejectedHeadSha: string,
  fetchImpl: typeof fetch = fetch
): Promise<PullRequestState | null> {
  if (!GH_SLUG_RE.test(owner) || !GH_SLUG_RE.test(repo) || !Number.isInteger(prNumber)) {
    return null;
  }
  const pullResponse = await serviceGitHubFetchWithPermissionFallback({
    service: 'taskmaster',
    fetch: fetchImpl,
    url: `https://api.github.com/repos/${owner}/${repo}/pulls/${prNumber}`,
  });
  assertGithubRateLimit(pullResponse, `evidence:pull:${owner}/${repo}#${prNumber}`);
  if (!pullResponse.ok) {
    throw new Error(`taskmaster_github_pull_evidence_read_failed:${pullResponse.status}`);
  }
  const pull = (await pullResponse.json()) as GithubPullDetail;
  const headSha = pull.head?.sha;
  if (typeof headSha !== 'string' || !headSha) return null;
  let headCommittedAt: string | null = null;
  if (headSha !== rejectedHeadSha && /^[0-9a-f]{7,64}$/i.test(headSha)) {
    const commitResponse = await serviceGitHubFetchWithPermissionFallback({
      service: 'taskmaster',
      fetch: fetchImpl,
      url: `https://api.github.com/repos/${owner}/${repo}/commits/${headSha}`,
    });
    assertGithubRateLimit(commitResponse, `evidence:commit:${owner}/${repo}#${prNumber}`);
    if (commitResponse.ok) {
      const commit = (await commitResponse.json()) as {
        commit?: { committer?: { date?: string } };
      };
      headCommittedAt = commit.commit?.committer?.date ?? null;
    }
  }
  const merged = pull.merged === true || Boolean(pull.merged_at);
  return {
    state: pull.state,
    headSha,
    headCommittedAt,
    closedAt: pull.state === 'closed' ? (pull.merged_at ?? pull.closed_at ?? null) : null,
    merged,
  };
}

const RESET_COMMAND = "bash scripts/taskmaster/reset.sh --confirm --reason '<why>'";

/** Taskmaster thread of the self-pause notice; mapped to a valid subject key at send. */
export const SELF_PAUSE_THREAD_REF = 'taskmaster:self-pause';

export function buildSelfPauseNotice(
  reason: string,
  epoch: number,
  nowMs: number = Date.now()
): CreateAuthenticatedMessageData {
  return {
    correlation_id: `tm-self-pause-${epoch}`,
    idempotency_key: `tm:self-pause:${epoch}`,
    task_type: 'agent_message',
    recipient: 'duty-officer',
    body: `Taskmaster self-paused: ${reason} Reset with: ${RESET_COMMAND}`,
    // 'taskmaster:self-pause' is refused by the Dispatch validator (fence 282).
    // The Duty Officer still recognises the notice by its tm:self-pause:
    // idempotency key and tm-self-pause- correlation id (isTaskmasterSelfPause).
    subject_key: dispatchSubjectKeyForThreadRef(SELF_PAUSE_THREAD_REF, nowMs),
    repeat_reason: 'A new Taskmaster epoch self-paused and requires Duty Officer attention.',
  };
}

/*
 * RETIREMENT: The daily canary retires when the Taskmaster has run 30 consecutive days with at least
 * one `outcome='sent'` row per day and zero self-pause events in that window. Retirement is
 * a board decision, not an automatic expiry -- the code MUST NOT self-disable.
 */
export interface GitHubDigestData {
  usage: { service: string; pool_id: string; calls: number; peak: number }[];
  pools: { pool_id: string; resource: string; remaining: number; limit: number }[];
  servicesByPool: Map<string, string[]>;
}

export async function loadGitHubDigestData(
  nowMs: number,
  db: Pick<ReturnType<typeof getDatabase>, 'query'> = getDatabase()
): Promise<GitHubDigestData> {
  const since = new Date(nowMs - 24 * 60 * 60 * 1000).toISOString();
  const usage = await db.query<{
    service: string;
    pool_id: string;
    calls: number | string;
    peak: number | string;
  }>(
    `SELECT service, pool_id, SUM(calls) AS calls, MAX(calls) AS peak FROM github_api_usage
     WHERE hour_bucket >= $1 GROUP BY service, pool_id ORDER BY service, pool_id`,
    [since]
  );
  const pools = await db.query<{
    pool_id: string;
    resource: string;
    remaining: number | string;
    limit: number | string;
  }>(
    `SELECT pool_id, resource, remaining, "limit" AS "limit" FROM github_api_pool_state
     WHERE resource IN ('core', 'search', 'graphql') ORDER BY pool_id, resource`
  );
  const servicesByPool = new Map<string, string[]>();
  for (const row of usage.rows) {
    const services = servicesByPool.get(row.pool_id) ?? [];
    if (!services.includes(row.service)) services.push(row.service);
    servicesByPool.set(row.pool_id, services);
  }
  return {
    usage: usage.rows.map(row => ({ ...row, calls: Number(row.calls), peak: Number(row.peak) })),
    pools: pools.rows.map(row => ({
      ...row,
      remaining: Number(row.remaining),
      limit: Number(row.limit),
    })),
    servicesByPool,
  };
}

export function digestProposal(
  actions24h: taskmasterDb.TmJournalEntry[],
  control: taskmasterDb.TmControlState,
  nowMs: number,
  expectationCounts?: Record<taskmasterDb.TmExpectationStatus, number>,
  unlabelledPriorityTriage: string[] = [],
  github?: GitHubDigestData
): ActionProposal {
  const dateKey = new Date(nowMs).toISOString().slice(0, 10);
  const digestActions = actions24h.filter(action => action.thread_ref !== 'taskmaster:reset');
  const outcomeCount = (outcome: taskmasterDb.TmActionOutcome): number =>
    digestActions.filter(action => action.outcome === outcome).length;
  const sent = outcomeCount('sent');
  const activity = digestActions.length === 0 ? 'no proposals today' : `sent=${sent}`;
  const summary = `sent=${sent}, parked=${outcomeCount('parked')}, rejected=${outcomeCount('rejected')}`;
  const pauseDetail =
    control.pause_state === 'RUNNING'
      ? activity
      : `reason=${control.pause_reason ?? 'unspecified'}; reset with: ${RESET_COMMAND}`;
  // Expectation registry counts and the unlabelled-priority triage list ride
  // along on the same daily message (this WO); the canary's pause-state fields
  // above are #757's. Both are load-bearing -- neither replaces the other.
  const expectationSummary = expectationCounts
    ? // `escalating` is reported alongside the rest: it is a NON-terminal state
      // meaning an escalation was claimed but its operator notification is not
      // yet confirmed sent. Omitting it hid outstanding escalation sends from
      // the one daily message a human actually reads.
      ` Expectations: pending=${expectationCounts.pending}, met=${expectationCounts.met}, failed=${expectationCounts.failed}, escalating=${expectationCounts.escalating}, escalated=${expectationCounts.escalated}, given_up=${expectationCounts.given_up}.`
    : '';
  const triageSummary = unlabelledPriorityTriage.length
    ? ` Needs priority triage: ${unlabelledPriorityTriage.join(', ')}.`
    : '';
  const githubUsage =
    github?.usage
      .map(
        row =>
          `GitHub API last 24h by service: ${row.service} (pool ${row.pool_id}) ${(row.calls / 24).toFixed(2)} avg calls/h, ${row.peak} peak calls/h.`
      )
      .join(' ') ?? '';
  const githubPools =
    github?.pools
      .map(row => {
        const state = `${row.pool_id}/${row.resource} remaining ${row.remaining} of ${row.limit}.`;
        if (row.limit > 0 && row.remaining < row.limit * 0.2) {
          return `${state} GITHUB-QUOTA-LOW ${row.pool_id}/${row.resource} (${(github.servicesByPool.get(row.pool_id) ?? []).join(', ')}).`;
        }
        return state;
      })
      .join(' ') ?? '';
  return {
    type: 'digest',
    threadRef: `digest:${dateKey}`,
    // The proposal remains on the existing allowlisted operator route; the
    // dispatch step resolves the canary's concrete Duty Officer seat.
    recipient: 'operator',
    body:
      `Taskmaster daily canary for ${dateKey}: state=${control.pause_state}, ` +
      `scope=${control.pause_scope ?? 'none'}, actor=${control.pause_actor ?? 'none'}, ` +
      `updated_at=${control.updated_at}; ${summary}; ${pauseDetail}.` +
      `${expectationSummary}${triageSummary} ${githubUsage} ${githubPools} ` +
      'Pause/resume/status runbook: xo-wiki/wiki/tools/taskmaster/_index.md.',
    idempotencyKey: `tm:digest:${dateKey}`,
    actsImmediately: true,
  };
}

interface FireCustody {
  proposal: ActionProposal & { cascadeId?: string; runId?: string; fireHoldReason?: string };
  identity: { cascadeId: string; woId: string; project: string };
  recipient: string;
  dueAt: string;
}

function parseFireCustody(action: taskmasterDb.TmJournalEntry): FireCustody {
  const proposal = JSON.parse(action.proposal_json) as FireCustody['proposal'];
  const evidence = proposal?.fireEvidence;
  if (
    !action.idempotency_key ||
    proposal?.type !== 'fire_cauldron' ||
    proposal.idempotencyKey !== action.idempotency_key ||
    (proposal.cascadeId !== undefined && proposal.cascadeId !== action.idempotency_key) ||
    typeof evidence?.woId !== 'string' ||
    WO_ID_RE.exec(evidence.woId)?.[0] !== evidence.woId ||
    typeof evidence.project !== 'string' ||
    !evidence.project.trim() ||
    /\s/.test(evidence.project) ||
    typeof proposal.recipient !== 'string' ||
    !proposal.recipient.trim() ||
    !action.proof_deadline_at ||
    !Number.isFinite(Date.parse(action.proof_deadline_at))
  ) {
    throw new Error('taskmaster_fire_custody_unknown');
  }
  return {
    proposal,
    identity: { cascadeId: action.idempotency_key, woId: evidence.woId, project: evidence.project },
    recipient: proposal.recipient,
    dueAt: action.proof_deadline_at,
  };
}

function fireScopeKey(woId: string, project: string): string {
  return JSON.stringify([woId, project]);
}

async function retainFireHold(
  action: taskmasterDb.TmJournalEntry,
  dal: TaskmasterDal,
  reason: string
): Promise<void> {
  // Preserve malformed original evidence for manual reconciliation.
  try {
    const proposal: unknown = JSON.parse(action.proposal_json);
    if (!proposal || typeof proposal !== 'object' || Array.isArray(proposal)) return;
    const updated = JSON.stringify({ ...proposal, fireHoldReason: reason });
    if (
      updated !== action.proposal_json &&
      (await dal.transitionPendingFireAction?.(action.id, action.proposal_json, 'pending', updated))
    )
      action.proposal_json = updated;
  } catch {
    /* A durable malformed row remains held and visible through the warning. */
  }
}

/** A read-only provider proof can finalize custody; reconciliation never fires. */
async function reconcilePendingFire(
  action: taskmasterDb.TmJournalEntry,
  dal: TaskmasterDal,
  readEvidence: NonNullable<TaskmasterDeps['readFireCascadeEvidence']>
): Promise<boolean> {
  let reason = 'cascade-evidence-unknown';
  try {
    const custody = parseFireCustody(action);
    const bound = await readEvidence(custody.identity);
    const register = dal.registerExpectation;
    const readback = dal.getExpectationByRegistrationKey;
    const transition = dal.transitionPendingFireAction;
    if (!register || !readback || !transition) throw new Error('custody storage unavailable');
    const requested = {
      action_ref: action.id,
      dispatch_ref: custody.identity.cascadeId,
      recipient: custody.recipient,
      evidence_json: JSON.stringify({ kind: 'cascade_workflow_completed', ...custody.identity }),
      due_at: custody.dueAt,
      on_absence: 'escalate' as const,
      max_retries: 0,
    };
    reason = 'expectation-registration-unavailable';
    const expectationId = await register(requested);
    const stored = await readback(
      taskmasterDb.expectationRegistrationKey(action.id, custody.identity.cascadeId)
    );
    reason = 'expectation-registration-mismatch';
    if (
      stored?.id !== expectationId ||
      taskmasterDb.expectationSemanticMismatches(stored, requested).length > 0 ||
      Date.parse(stored.due_at) !== Date.parse(custody.dueAt) ||
      stored.retries !== 0 ||
      stored.registered_by !== 'taskmaster' ||
      stored.self_supervised !== 0
    )
      throw new Error('supervision mismatch');
    const proposal = { ...custody.proposal };
    delete proposal.fireHoldReason;
    const updated = JSON.stringify({
      ...proposal,
      cascadeId: custody.identity.cascadeId,
      runId: bound.earliestRunId,
    });
    if (!(await transition(action.id, action.proposal_json, 'sent', updated))) return false;
    action.outcome = 'sent';
    action.proposal_json = updated;
    log.info(
      { journalId: action.id, cascadeId: custody.identity.cascadeId, runId: bound.earliestRunId },
      'taskmaster.fire_run_verified'
    );
    return true;
  } catch {
    await retainFireHold(action, dal, reason);
    log.warn({ journalId: action.id, reason }, 'taskmaster.pending_fire_custody_holding');
    return false;
  }
}

/**
 * proposal_json for an escalate_p0 row that restart reconciliation marks
 * 'sent', with last_attempt_at set to the real send: the found dispatch row's
 * createdAt, or the reconciliation time when that is not a valid time. An
 * in-place retry would otherwise keep the last_attempt_at of its last FAILURE
 * and start the sent window there (escalation-dedupe.ts latestAttemptIso;
 * Board desk read of PR 1598 at 1bbda058a). Undefined (the row's JSON is left
 * as it is) when its JSON cannot be read; the window then counts from
 * created_at, since latestAttemptIso cannot read it either.
 */
function reconciledEscalationSentJson(
  proposalJson: string,
  effectCreatedAt: string,
  nowMs: number
): string | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(proposalJson);
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
  const sentMs = Date.parse(effectCreatedAt);
  const sentAt = new Date(Number.isFinite(sentMs) ? sentMs : nowMs).toISOString();
  return JSON.stringify({ ...(parsed as Record<string, unknown>), last_attempt_at: sentAt });
}

/**
 * Restart reconciliation (Section 11 test 4): a journal row left 'pending'
 * (in-flight marker) is resolved against the external SOR. If the dispatch
 * row exists, the effect happened -- mark 'sent' WITHOUT a second
 * createAuthenticatedMessage. If it does not, expire the row so a future tick may
 * re-propose fresh. No key is ever re-sent from reconciliation.
 */
async function reconcilePendingActions(
  dal: TaskmasterDal,
  findEffect: NonNullable<TaskmasterDeps['findEffectByIdempotencyKey']>,
  nowMs: number
): Promise<void> {
  const since = new Date(nowMs - JOURNAL_LOOKBACK_MS).toISOString();
  const actions = await dal.getActionsSince(since);
  for (const action of actions) {
    if (
      action.outcome !== 'pending' ||
      !action.idempotency_key ||
      action.action_type === 'fire_cauldron' ||
      action.idempotency_key.startsWith('tm:pending_approval:')
    )
      continue;
    const effect = await findEffect(action.idempotency_key);
    if (effect) {
      await dal.updateActionOutcome(
        action.id,
        'sent',
        action.action_type === 'escalate_p0'
          ? reconciledEscalationSentJson(action.proposal_json, effect.createdAt, nowMs)
          : undefined
      );
      log.info(
        { journalId: action.id, idempotencyKey: action.idempotency_key },
        'taskmaster.reconcile_pending_marked_sent'
      );
    } else {
      await dal.updateActionOutcome(action.id, 'expired');
      log.info(
        { journalId: action.id, idempotencyKey: action.idempotency_key },
        'taskmaster.reconcile_pending_expired'
      );
    }
  }
}

async function reconcileAutomaticFires(
  dal: TaskmasterDal,
  budget: NonNullable<TaskmasterDeps['fireBudget']>,
  read: typeof readCascadeRecord,
  now: Date
): Promise<void> {
  // The seven-day message lookback cannot drop unresolved automatic effects.
  const history = await dal.getActionsSince('1970-01-01T00:00:00.000Z');
  const dayStart = `${now.toISOString().slice(0, 10)}T00:00:00.000Z`;
  for (const action of history) {
    if (
      action.action_type !== 'fire_cauldron' ||
      !action.idempotency_key ||
      ['parked', 'deferred', 'rejected'].includes(action.outcome)
    )
      continue;
    // Resolved legacy days do not become a permanent new global hold. Old
    // pending effects and every unresolved NEW ledger identity still reconcile.
    if (action.outcome !== 'pending' && action.created_at < dayStart) continue;
    const proposal = JSON.parse(action.proposal_json) as { cascadeId?: string; reason?: string };
    if (proposal.reason === 'stale_epoch_before_effect') continue;
    await budget.seedAutomaticFireHistory({
      actionKey: action.idempotency_key,
      journalId: action.id,
      sourceThreadRef: action.thread_ref,
      ownerToken: 'legacy-reconciliation',
      cascadeId: proposal.cascadeId ?? action.idempotency_key,
      now: action.created_at,
    });
  }
  for (const row of await budget.listAutomaticFireAdmissions()) {
    const record = await read(row.cascade_id);
    if (!record) continue; // Absence is never proof that a permission was unused.
    const runIds = record.attempts.flatMap(attempt => (attempt.runId ? [attempt.runId] : []));
    // A zero-attempt file can predate this permission (manual/dry-run collision).
    // It is not an owned non-admission witness. Check provenance even for such
    // records; absent/conflicting evidence stays held. The active owner releases
    // definitive pre-permission refusals through releaseAutomaticFire below.
    const source = record.automaticFireAdmission;
    if (!source) {
      // A terminal journal label alone is not admission proof. Only an exact,
      // completed legacy cascade can establish the historical accounting day;
      // missing evidence and real post-permission unknowns remain held.
      const action = history.find(action => action.id === row.journal_id);
      const proposal = action
        ? (JSON.parse(action.proposal_json) as ActionProposal & {
            cascadeId?: string;
          })
        : null;
      const admittedAt = Date.parse(record.createdAt);
      const legacyDryRun: unknown = record.request?.dryRun;
      if (
        row.owner_token !== 'legacy-reconciliation' ||
        action?.action_type !== 'fire_cauldron' ||
        action.idempotency_key !== row.action_key ||
        action.thread_ref !== row.source_thread_ref ||
        proposal?.cascadeId !== row.cascade_id ||
        record.cascadeId !== row.cascade_id ||
        typeof proposal.fireEvidence?.woId !== 'string' ||
        !proposal.fireEvidence.woId.trim() ||
        typeof proposal.fireEvidence.project !== 'string' ||
        !proposal.fireEvidence.project.trim() ||
        proposal.fireEvidence?.woId !== record.woId ||
        proposal.fireEvidence?.project !== record.project ||
        legacyDryRun !== false ||
        !['won', 'blocked', 'spec-repair', 'cancelled', 'frontier-rejected'].includes(
          record.status
        ) ||
        !runIds.length ||
        !runIds.every(id => typeof id === 'string' && id.trim().length > 0) ||
        !Number.isFinite(admittedAt) ||
        !Number.isFinite(Date.parse(action.created_at)) ||
        admittedAt < Date.parse(action.created_at) ||
        admittedAt > now.getTime() ||
        !record.attempts.every(
          attempt =>
            Number.isFinite(Date.parse(attempt.startedAt)) &&
            Date.parse(attempt.startedAt) >= admittedAt &&
            attempt.completedAt !== null &&
            Number.isFinite(Date.parse(attempt.completedAt)) &&
            Date.parse(attempt.completedAt) >= Date.parse(attempt.startedAt) &&
            Date.parse(attempt.completedAt) <= now.getTime()
        ) ||
        // Record creation precedes admission. Crossing midnight before the first
        // attempt leaves the historical admission day ambiguous, so keep it held.
        new Date(Date.parse(record.attempts[0].startedAt)).toISOString().slice(0, 10) !==
          new Date(admittedAt).toISOString().slice(0, 10)
      )
        continue;
      await budget.settleAutomaticFire({
        actionKey: row.action_key,
        cascadeId: row.cascade_id,
        state: 'admitted',
        admittedAt: new Date(admittedAt).toISOString(),
        runIds,
      });
      // Keep the legacy owner marker and original journal/record provenance.
      continue;
    }
    const recordDryRun: unknown = record.request?.dryRun;
    if (
      source.source !== 'taskmaster' ||
      source.actionKey !== row.action_key ||
      source.journalId !== row.journal_id ||
      source.sourceThreadRef !== row.source_thread_ref ||
      source.cascadeId !== row.cascade_id ||
      record.cascadeId !== row.cascade_id ||
      recordDryRun !== false ||
      !Number.isFinite(Date.parse(source.admittedAt)) ||
      Date.parse(source.admittedAt) > now.getTime() ||
      source.utcDay !== source.admittedAt.slice(0, 10) ||
      (row.admitted_at !== null &&
        (Date.parse(source.admittedAt) !== Date.parse(row.admitted_at) ||
          source.utcDay !== row.utc_day))
    )
      throw new Error('automatic_fire_provenance_conflict');
    await budget.settleAutomaticFire({
      actionKey: row.action_key,
      cascadeId: row.cascade_id,
      state: 'admitted',
      admittedAt: source.admittedAt,
      runIds,
    });
    // Admission accounting does not prove a workflow launch. The existing
    // pending-fire custody reconciler owns journal confirmation and supervision.
  }
}

/**
 * Grade sent actions against action-specific external SOR evidence recorded
 * after the outbound dispatch send. The outbound row alone never proves
 * usefulness.
 *
 * Grades (M-155 Amendment 03, John's ruling 2026-09-21):
 *   - 'unheard': the send was never heard -- its dispatch row was never
 *                acknowledged by a non-draining principal (a drain_on_start
 *                recipient, e.g. 'operator' or 'xo', auto-addresses within
 *                seconds and is never human-read). This one rule covers every
 *                dispatch path: a CANCELLED dispatch is judged by the same
 *                test, not auto-graded 'unheard' -- cancellation is not itself
 *                proof of deafness, so a row acknowledged by a non-draining
 *                principal before cancellation stays eligible for
 *                'useful'/'noise'. The heard gate is applied FIRST, before any
 *                useful/noise evaluation: a send nobody heard cannot have caused
 *                any downstream SOR movement, so it is NEVER graded 'useful'
 *                (that would falsely inflate the numerator) and NEVER 'noise'
 *                (that would punish the supervisor for a channel-deafness gap,
 *                M-129 Phase 2, it did not cause). 'unheard' actions are
 *                excluded from the useful-rate floor denominator by construction
 *                (only 'useful'/'noise' are counted).
 *   - 'useful':  heard channel AND external SOR shows downstream movement
 *                caused by the send.
 *   - 'noise':   heard channel, deadline passed, no downstream movement.
 *
 * fire_cauldron is exempt from the heard gate: it is a direct cascade trigger,
 * not a mailbox message (it creates no agent_dispatch_messages row), so
 * channel-deafness cannot apply. It is inherently heard and graded
 * 'useful'/'noise' purely on cascade-run and issue-movement evidence.
 */
export function isPostCutoverReceipt(stamp: string | null, cutoverAt: string | null): boolean {
  return stamp !== null && cutoverAt !== null && stamp >= cutoverAt;
}

async function gradeSentActions(
  actions: taskmasterDb.TmJournalEntry[],
  dal: TaskmasterDal,
  findEffect: NonNullable<TaskmasterDeps['findEffectByIdempotencyKey']>,
  getDispatchById: NonNullable<TaskmasterDeps['getDispatchMessageById']>,
  getIssueEvidence: NonNullable<TaskmasterDeps['getGithubIssueEvidence']>,
  nowMs: number,
  getFireRunEvidence: NonNullable<TaskmasterDeps['getFireRunEvidence']>,
  assessRecipient: NonNullable<TaskmasterDeps['assessDispatchRecipient']>,
  cutoverAt: string | null,
  getPullRequestState: NonNullable<TaskmasterDeps['getPullRequestState']>,
  ungradableLogged: Set<string>
): Promise<{ failures: number; ungradable: number }> {
  let failures = 0;
  let ungradable = 0;
  // bdc-xo#7195 R1-F3: forget ids whose rows left the 24-hour grading window,
  // so the log-once memory stays bounded by the window.
  if (ungradableLogged.size > 0) {
    const inWindow = new Set(actions.map(action => action.id));
    for (const id of ungradableLogged) if (!inWindow.has(id)) ungradableLogged.delete(id);
  }
  for (const action of actions) {
    if (action.outcome !== 'sent' || action.grade !== null || !action.idempotency_key) continue;
    try {
      if (action.action_type === 'fire_cauldron') {
        // M-155 Amendment 03: fire_cauldron is exempt from the 'unheard' heard
        // gate. It triggers a build cascade directly (executeCascade) and
        // creates NO agent_dispatch_messages row, so there is no mailbox that
        // could be drain-deaf -- it is inherently heard. Its usefulness is
        // observed from cascade-run and issue-movement evidence, so it is graded
        // 'useful'/'noise' here and correctly enters the floor denominator.
        const proposal = JSON.parse(action.proposal_json) as ActionProposal & {
          cascadeId?: string;
        };
        const woId = proposal.fireEvidence?.woId;
        const cascadeId = proposal.cascadeId;
        if (!woId || !cascadeId) continue;
        let run: Awaited<ReturnType<typeof getFireRunEvidence>>;
        try {
          run = await getFireRunEvidence(woId, cascadeId, proposal.fireEvidence?.project);
        } catch (error) {
          // bdc-xo#7195: a sent fire whose cascade record does not exist cannot
          // be graded by retrying. Only this read, and only this closed cause,
          // is ungradable: count it (not as failed), leave the grade null (no new
          // grade value, no row edit) and log it once per id per process. Any
          // other error goes to the failure handler below.
          if (!(error instanceof Error && error.message === 'missing_cascade_record')) throw error;
          ungradable += 1;
          if (!ungradableLogged.has(action.id)) {
            ungradableLogged.add(action.id);
            log.warn(
              { journalId: action.id, reason: 'ungradable_missing_cascade_record' },
              'taskmaster.grade_ungradable'
            );
          }
          continue;
        }
        const issue = await getIssueEvidence(action.thread_ref, action.created_at);
        const buildingAtMs = issue?.activeStatusAt ? Date.parse(issue.activeStatusAt) : NaN;
        const deadlineMs = action.proof_deadline_at ? Date.parse(action.proof_deadline_at) : NaN;
        if (
          run?.status === 'completed' ||
          run?.prOpened === true ||
          (Number.isFinite(buildingAtMs) &&
            buildingAtMs >= Date.parse(action.created_at) &&
            (!Number.isFinite(deadlineMs) || buildingAtMs <= deadlineMs))
        ) {
          await dal.gradeAction(action.id, 'useful');
        } else if (Number.isFinite(deadlineMs) && nowMs >= deadlineMs) {
          await dal.gradeAction(action.id, 'noise');
        }
        continue;
      }
      const effect = await findEffect(action.idempotency_key);
      if (!effect) continue;

      // M-155 Amendment 03 (John's ruling 2026-09-21): resolve the "heard"
      // status ONCE, up front, so every gradeable dispatch path -- cancelled or
      // delivered -- is classified by the same rule. An action is heard only
      // when its dispatch row carries an acknowledged_at from a recipient whose
      // delivery_mode is NOT drain_on_start. A drain_on_start mailbox (e.g.
      // 'operator', 'xo') auto-addresses within seconds and is never
      // human-read, so a message sent there was never actually heard.
      // Resolving this here is side-effect free: it only READS the dispatch
      // row, it does not grade. Grading still happens at each path's own
      // decision point, so digest semantics and send-time failure accounting
      // below are unchanged.
      const dispatchRow = await getDispatchById(effect.id);
      const heardRecipient = dispatchRow?.resolved_recipient ?? dispatchRow?.recipient ?? null;
      const recipientAssessment = heardRecipient ? await assessRecipient(heardRecipient) : null;
      const heard =
        isPostCutoverReceipt(dispatchRow?.acknowledged_at ?? null, cutoverAt) &&
        recipientAssessment?.delivery_mode != null &&
        recipientAssessment.delivery_mode !== 'drain_on_start';

      if (effect.status === 'cancelled') {
        // A cancelled dispatch gets the SAME heard classification as any other
        // dispatch -- cancellation is not itself proof of deafness. Cancelled
        // AND never acknowledged by a non-draining principal => 'unheard'
        // (excluded from the floor denominator rather than counted against the
        // supervisor). But a row that WAS acknowledged by a non-draining
        // principal before being cancelled was genuinely read by a human, so it
        // stays eligible for the normal useful/noise evaluation below and is
        // NOT short-circuited here.
        if (!heard) {
          await dal.gradeAction(action.id, 'unheard');
          continue;
        }
      }
      if (action.action_type === 'digest') continue;
      // blocker_report is a DO-relay handoff, not an SC7 useful action: like
      // digest it is never graded useful/noise and never enters the 40%
      // useful-rate floor denominator in either direction.
      if (action.action_type === 'blocker_report') continue;

      const sentAtMs = Date.parse(effect.createdAt);
      if (!Number.isFinite(sentAtMs)) {
        failures += 1;
        log.warn({ journalId: action.id }, 'taskmaster.effect_send_time_missing');
        continue;
      }

      // The 'heard' gate (resolved above, before the cancelled branch) is
      // applied BEFORE any useful/noise evaluation. If a send was never heard,
      // no human could have acted on it, so any downstream SOR movement cannot
      // be attributed to it -- it must NOT be graded 'useful' (that would
      // falsely inflate the numerator) nor 'noise' (that would punish the
      // supervisor for a channel-deafness gap, M-129 Phase 2, it did not
      // cause). It is graded 'unheard' immediately (no deadline wait) and
      // excluded from the useful-rate floor denominator by construction (only
      // useful/noise are counted).
      const deadlineMs = action.proof_deadline_at ? Date.parse(action.proof_deadline_at) : NaN;
      let usefulAtMs: number | null = null;
      if (action.action_type === 'deliver_ruling') {
        const rulingId = action.thread_ref.startsWith('dispatch:')
          ? action.thread_ref.slice('dispatch:'.length)
          : '';
        const ruling = rulingId ? await getDispatchById(rulingId) : null;
        const addressedAtMs = isPostCutoverReceipt(ruling?.addressed_at ?? null, cutoverAt)
          ? Date.parse(ruling?.addressed_at ?? '')
          : NaN;
        const expectedRecipient = ruling?.resolved_recipient ?? ruling?.recipient;
        if (
          ruling &&
          ruling.addressed_by === expectedRecipient &&
          Number.isFinite(addressedAtMs) &&
          addressedAtMs >= sentAtMs
        ) {
          usefulAtMs = addressedAtMs;
        }
      } else if (action.action_type === 'remediation_nudge') {
        // Candidate-specific evidence ONLY: the PR the nudge was about. Activity
        // on the owner's work-item thread (comments, labels, assignment, issue
        // close) is never proof that the rejected PR was fixed.
        const evidence = (JSON.parse(action.proposal_json) as ActionProposal).remediationEvidence;
        if (evidence && isRemediationEvidence(evidence)) {
          let pr: PullRequestState | null = null;
          try {
            pr = await getPullRequestState(
              evidence.owner,
              evidence.repo,
              evidence.prNumber,
              evidence.headSha
            );
          } catch (error) {
            // Rate-limit backoff aborts the whole grading pass (outer catch). Any
            // other read failure is "not yet proven": never useful, and noise only
            // once the deadline passes (the shared tail below).
            if (error instanceof GithubRateLimitBackoffError) throw error;
            failures += 1;
            log.warn(
              { err: error as Error, journalId: action.id },
              'taskmaster.remediation_pr_evidence_read_failed'
            );
          }
          if (pr) {
            const closedAtMs = pr.closedAt ? Date.parse(pr.closedAt) : NaN;
            const committedAtMs = pr.headCommittedAt ? Date.parse(pr.headCommittedAt) : NaN;
            if (pr.state === 'closed' && Number.isFinite(closedAtMs) && closedAtMs >= sentAtMs) {
              usefulAtMs = closedAtMs;
            } else if (pr.headSha !== evidence.headSha) {
              // A new head: dated by its commit when that falls after the send,
              // else by this observation (an old commit pushed after the nudge).
              usefulAtMs =
                Number.isFinite(committedAtMs) && committedAtMs >= sentAtMs ? committedAtMs : nowMs;
            }
          }
        }
      } else {
        const issue = await getIssueEvidence(action.thread_ref, effect.createdAt);
        if (issue) {
          const closedAtMs = issue.closedAt ? Date.parse(issue.closedAt) : NaN;
          const assignedAtMs = issue.assignedAt ? Date.parse(issue.assignedAt) : NaN;
          const activeStatusAtMs = issue.activeStatusAt ? Date.parse(issue.activeStatusAt) : NaN;
          const progressAtMs = issue.progressRecordedAt
            ? Date.parse(issue.progressRecordedAt)
            : NaN;
          if (Number.isFinite(closedAtMs) && closedAtMs >= sentAtMs) usefulAtMs = closedAtMs;
          if (Number.isFinite(progressAtMs) && progressAtMs >= sentAtMs) {
            usefulAtMs = progressAtMs;
          }
          if (action.action_type === 'escalate_p0') {
            if (Number.isFinite(assignedAtMs) && assignedAtMs >= sentAtMs) {
              usefulAtMs = assignedAtMs;
            }
            if (Number.isFinite(activeStatusAtMs) && activeStatusAtMs >= sentAtMs) {
              usefulAtMs = activeStatusAtMs;
            }
          }
        }
      }

      // Heard gate FIRST: a send nobody heard is 'unheard' regardless of any
      // downstream SOR movement (which cannot be attributed to an unheard send)
      // and regardless of the proof deadline. Only heard actions fall through to
      // the useful/noise split.
      if (!heard) {
        await dal.gradeAction(action.id, 'unheard');
      } else if (
        usefulAtMs !== null &&
        (!Number.isFinite(deadlineMs) || usefulAtMs <= deadlineMs)
      ) {
        await dal.gradeAction(action.id, 'useful');
      } else if (Number.isFinite(deadlineMs) && nowMs >= deadlineMs) {
        await dal.gradeAction(action.id, 'noise');
      }
    } catch (error) {
      failures += 1;
      log.warn({ err: error as Error, journalId: action.id }, 'taskmaster.grade_failed');
      if (error instanceof GithubRateLimitBackoffError) break;
    }
  }
  return { failures, ungradable };
}

function isRemediationEvidence(value: RemediationEvidence): boolean {
  return (
    typeof value.owner === 'string' &&
    typeof value.repo === 'string' &&
    Number.isInteger(value.prNumber) &&
    typeof value.headSha === 'string' &&
    value.headSha.length > 0
  );
}

function proofPredicate(proposal: ActionProposal): string {
  if (proposal.type === 'deliver_ruling') {
    return 'original ruling row is addressed by its resolved recipient after the reminder dispatch send';
  }
  if (proposal.type === 'nudge') {
    return 'source issue closes or records a post-send [PROGRESS] or [BLOCKED] comment by a non-bot';
  }
  if (proposal.type === 'escalate_p0') {
    return 'source issue closes, gains an assignee or active status, or records post-send progress';
  }
  if (proposal.type === 'fire_cauldron') {
    return 'created Cauldron run completes or opens a PR, or the source issue gains status:building before the proof deadline';
  }
  if (proposal.type === 'blocker_report') {
    return 'blocker report delivery only; relayed to xo by the Duty Officer clock; never qualifies as an SC7 useful action';
  }
  if (proposal.type === 'remediation_nudge') {
    return 'owner pushes a new head to the rejected PR, or the PR is closed, before the proof deadline';
  }
  return 'digest delivery only; never qualifies as an SC7 useful action';
}

function parseGhRef(ref: string): { repo: string; issueNumber: number } | null {
  const match = /^gh:([^#]+)#(\d+)$/.exec(ref);
  if (!match) return null;
  return { repo: match[1], issueNumber: Number(match[2]) };
}

/**
 * Rebuild the adoption projection for the current open-work set.
 * Takes the already-fetched thread list -- must NOT call defaultListThreads.
 * On any failure: abandon the in-flight snapshot, log, report failed, return
 * normally (never rethrow past tick()).
 */
export async function refreshAdoption(
  threads: ListedThread[],
  deps: TaskmasterDeps = {}
): Promise<AdoptionRefreshResult> {
  const dal = deps.db ?? taskmasterDb;
  const getIssueEvidence = deps.getGithubIssueEvidence ?? defaultGetGithubIssueEvidence;
  const now = deps.now ?? ((): Date => new Date());
  const nowMs = now().getTime();
  const nowIso = new Date(nowMs).toISOString();

  let snapshotId: string | null = null;
  try {
    snapshotId = await dal.beginAdoptionSnapshot();

    // Prior committed rows provide evidence ages and carry-forward values.
    const priorRows = (await dal.getAdoption()) ?? [];
    const priorByRef = new Map<string, taskmasterDb.TmAdoptionRow>();
    for (const row of priorRows) {
      priorByRef.set(canonicalizeThreadRef(row.thread_ref), row);
    }

    // Attempt counts: read journal without threadRef filter, group by canonical ref.
    const journalSince = new Date(0).toISOString();
    const allActions = await dal.getActionsSince(journalSince);
    const attemptsTotal = new Map<string, number>();
    const attempts24h = new Map<string, number>();
    const since24h = nowMs - DAY_MS;
    for (const action of allActions) {
      if (action.outcome !== 'sent') continue;
      const key = canonicalizeThreadRef(action.thread_ref);
      attemptsTotal.set(key, (attemptsTotal.get(key) ?? 0) + 1);
      if (Date.parse(action.created_at) >= since24h) {
        attempts24h.set(key, (attempts24h.get(key) ?? 0) + 1);
      }
    }

    // Staleness order: oldest evidence_observed_at first, NULL first.
    const ordered = [...threads].sort((a, b) => {
      const aRef = canonicalizeThreadRef(a.ref);
      const bRef = canonicalizeThreadRef(b.ref);
      const aAt = priorByRef.get(aRef)?.evidence_observed_at ?? null;
      const bAt = priorByRef.get(bRef)?.evidence_observed_at ?? null;
      if (aAt === null && bAt === null) return 0;
      if (aAt === null) return -1;
      if (bAt === null) return 1;
      return Date.parse(aAt) - Date.parse(bAt);
    });

    const budget = resolveAdoptionEvidenceBudgetPerTick();
    const enrichSet = new Set(ordered.slice(0, budget).map(t => canonicalizeThreadRef(t.ref)));
    let enrichedCount = 0;
    let rowCount = 0;

    // Epoch sinceIso so evidence fields cover full history for adoption.
    const adoptionSinceIso = new Date(0).toISOString();

    for (const thread of ordered) {
      const ref = canonicalizeThreadRef(thread.ref);
      const parsed = parseGhRef(ref);
      if (!parsed) continue;

      const base = {
        thread_ref: ref,
        repo: parsed.repo,
        issue_number: parsed.issueNumber,
        title: thread.title ?? null,
        priority: thread.priority,
        labels_json: JSON.stringify(thread.labels ?? []),
        owner_login: thread.ownerLogin ?? null,
        is_blocked: thread.isBlocked ? 1 : 0,
        blocked_reason: null as string | null,
        next_action: null as string | null,
        latest_marker_kind: null as 'PROGRESS' | 'BLOCKED' | null,
        latest_marker_at: null as string | null,
        state: null as string | null,
        last_movement_at: null as string | null,
        last_movement_kind: null as
          | 'closed'
          | 'assigned'
          | 'status_label'
          | 'progress_comment'
          | null,
        attempts_24h: attempts24h.get(ref) ?? 0,
        attempts_total: attemptsTotal.get(ref) ?? 0,
        evidence_observed_at: null as string | null,
        source_updated_at: thread.lastActivityAt,
      };

      if (enrichSet.has(ref)) {
        const evidence = await getIssueEvidence(ref, adoptionSinceIso);
        if (evidence) {
          base.owner_login = evidence.ownerLogin;
          base.state = evidence.state;
          base.labels_json = JSON.stringify(evidence.labels ?? thread.labels ?? []);
          base.source_updated_at = evidence.updatedAt || thread.lastActivityAt;
          base.latest_marker_kind = evidence.latestMarkerKind;
          base.latest_marker_at = evidence.latestMarkerAt;
          base.last_movement_at = evidence.lastMovementAt;
          base.last_movement_kind = evidence.lastMovementKind;
          base.evidence_observed_at = nowIso;
          if (evidence.latestMarkerKind === 'BLOCKED') {
            base.is_blocked = 1;
            base.blocked_reason = evidence.latestMarkerText;
            base.next_action = null;
          } else if (evidence.latestMarkerKind === 'PROGRESS') {
            base.next_action = evidence.latestMarkerText;
            // keep list-level isBlocked for label-based blocked; marker text goes next_action
          }
          // Prefer list title; evidence path does not re-fetch title separately.
          enrichedCount += 1;
        }
      } else {
        const prior = priorByRef.get(ref);
        if (prior) {
          base.owner_login = prior.owner_login;
          base.state = prior.state;
          base.labels_json = prior.labels_json;
          base.last_movement_at = prior.last_movement_at;
          base.last_movement_kind = prior.last_movement_kind;
          base.latest_marker_kind = prior.latest_marker_kind;
          base.latest_marker_at = prior.latest_marker_at;
          base.blocked_reason = prior.blocked_reason;
          base.next_action = prior.next_action;
          base.evidence_observed_at = prior.evidence_observed_at;
          if (
            prior.source_updated_at !== null &&
            Date.parse(thread.lastActivityAt) <= Date.parse(prior.source_updated_at)
          ) {
            base.source_updated_at = prior.source_updated_at;
          }
        }
      }

      await dal.upsertAdoptionRow(snapshotId, base);
      rowCount += 1;
    }

    await dal.commitAdoptionSnapshot(snapshotId);
    return {
      ran: true,
      failed: false,
      error: null,
      snapshotId,
      rowCount,
      enrichedCount,
    };
  } catch (error) {
    if (snapshotId) {
      try {
        await dal.abandonAdoptionSnapshot(snapshotId);
      } catch (abandonError) {
        log.warn({ err: abandonError as Error, snapshotId }, 'taskmaster.adoption_abandon_failed');
      }
    }
    log.warn({ err: error as Error }, 'taskmaster.adoption_refresh_failed');
    return {
      ran: true,
      failed: true,
      error: error instanceof Error ? error.message : String(error),
      snapshotId,
      rowCount: 0,
      enrichedCount: 0,
    };
  }
}

let tickQueue: Promise<void> = Promise.resolve();

export function tick(state: TaskmasterState, deps: TaskmasterDeps = {}): Promise<TickResult> {
  const result = tickQueue.then(() => runTick(state, deps));
  tickQueue = result.then(
    () => undefined,
    () => undefined
  );
  return result;
}

/** The run a no-PR fire belongs to: its cascade id when journaled, else its journal id. */
function noPrFireRunLabel(action: taskmasterDb.TmJournalEntry): string {
  try {
    const parsed = JSON.parse(action.proposal_json) as { cascadeId?: unknown } | null;
    if (parsed && typeof parsed.cascadeId === 'string' && parsed.cascadeId) return parsed.cascadeId;
  } catch {
    // Malformed history still names the journal row.
  }
  return action.id;
}

async function runTick(state: TaskmasterState, deps: TaskmasterDeps): Promise<TickResult> {
  const now = deps.now ?? ((): Date => new Date());
  const dal = deps.db ?? taskmasterDb;
  const fireBudget = deps.fireBudget ?? (!deps.db ? taskmasterDb : undefined);
  const readFire = deps.readFireCascade ?? readCascadeRecord;
  // History reconciliation keeps custody of earlier admissions. Its failure is logged and
  // no longer withholds new automatic fires (WO-HARNESS-TASKMASTER-NO-DAILY-FIRE-CAP-01).
  if (fireBudget && resolveFireVerbEnabled()) {
    try {
      await reconcileAutomaticFires(dal, fireBudget, readFire, now());
    } catch (error) {
      log.error({ err: error as Error }, 'taskmaster.fire_history_unknown');
    }
  }
  const createTask = deps.createTask ?? createAuthenticatedMessage;
  const listRemediationCandidates =
    deps.listRemediationCandidates ?? defaultListRemediationCandidates;
  const consumeRemediationCandidate =
    deps.consumeRemediationCandidate ?? defaultConsumeRemediationCandidate;
  const findEffect = deps.findEffectByIdempotencyKey ?? defaultFindEffectByIdempotencyKey;
  const getDispatchById = deps.getDispatchMessageById ?? getMessage;
  const assessRecipient = deps.assessDispatchRecipient ?? assessDispatchRecipient;
  const getIssueEvidence = deps.getGithubIssueEvidence ?? defaultGetGithubIssueEvidence;
  const getPullRequestState = deps.getPullRequestState ?? defaultGetPullRequestState;
  // One all-state pull request listing per repository per tick: every eligibility check of this tick
  // shares it, and it is dropped when the tick ends (WO-HARNESS-TASKMASTER-ELIGIBILITY-LISTING-SHARE-01).
  const listingMemo: PullListingMemo = new Map();
  const eligibilityCheck = (issueTitle: string): Promise<FireEligibilityResult> =>
    (deps.checkFireEligibility ?? checkFireEligibility)(issueTitle, { listingMemo });
  const executeCascade = deps.runCascade ?? runCascade;
  const readFireEvidence = deps.readFireCascadeEvidence ?? readCascadeWorkflowEvidence;
  const getFireRunEvidence = deps.getFireRunEvidence ?? defaultGetFireRunEvidence;
  const nowMs = now().getTime();
  const cutoverAt = await (
    deps.getDispatchReceiptCutoverAt ??
    (async (): Promise<string | null> => {
      const result = await getDatabase().query<{ applied_at: string }>(
        'SELECT applied_at FROM dispatch_receipt_cutover WHERE id = 1'
      );
      return result.rows[0]?.applied_at ?? null;
    })
  )();

  state.tickIndex += 1;
  recordTickAttempt(state.deadman, nowMs);
  let tickFailures = 0;

  // bdc-xo#7161: one line per tick while the Cauldron-for-code switch is off, so
  // the XO can see the state. smart-cauldron itself refuses every code WO.
  if (!isCauldronForCodeOn()) {
    log.info(
      { switch: CAULDRON_FOR_CODE_ENV, state: 'off', tickIndex: state.tickIndex },
      'taskmaster.cauldron_for_code_off'
    );
  }

  try {
    if (!deps.db) await checkApprovalStalls(new Date(nowMs));
  } catch (error) {
    tickFailures += 1;
    log.warn({ err: error as Error }, 'taskmaster.approval_ingestion_failed');
  }

  try {
    if (deps.checkExpectations) await deps.checkExpectations(new Date(nowMs));
    else if (!deps.db) await checkExpectations(new Date(nowMs));
  } catch (error) {
    tickFailures += 1;
    log.warn({ err: error as Error }, 'taskmaster.expectations_tick_failed');
  }

  // 1. Pause state + epoch captured.
  let control = await dal.getPauseState();
  const epoch = control.epoch;

  // Drop confirmations from a previous epoch: resume expires stale
  // proposals rather than replaying them.
  for (const [key, entry] of state.pendingConfirm) {
    if (entry.epoch !== epoch) state.pendingConfirm.delete(key);
  }

  // 2. Headroom -- own ledger reading; failure is UNKNOWN, never capacity.
  //    Slice 1 verbs are all dispatch messages (no model spend), so headroom
  //    is recorded and surfaced, not used to suppress messaging.
  let headroom: HeadroomReading;
  try {
    headroom = await (deps.headroom ?? ((): Promise<HeadroomReading> => currentHeadroom()))();
  } catch (error) {
    log.warn({ err: error as Error }, 'taskmaster.headroom_read_failed');
    headroom = {
      state: 'UNKNOWN',
      tokensRemaining: null,
      isUnknown: true,
      source: 'none',
      observedAt: new Date(nowMs).toISOString(),
    };
  }

  // Fire custody is reconciled every tick, with no journal age cutoff.
  const pendingFireScopes = new Set<string>();
  let unknownFireScope = false;
  try {
    if (!dal.listPendingFireActions) throw new Error('pending fire reader unavailable');
    const pendingFires = await dal.listPendingFireActions();
    for (const action of pendingFires) {
      await reconcilePendingFire(action, dal, readFireEvidence);
      if (action.outcome !== 'pending') continue;
      try {
        const { identity } = parseFireCustody(action);
        pendingFireScopes.add(fireScopeKey(identity.woId, identity.project));
      } catch {
        unknownFireScope = true;
        log.warn({ journalId: action.id }, 'taskmaster.pending_fire_scope_unknown');
      }
    }
  } catch {
    unknownFireScope = true;
    tickFailures += 1;
    log.warn('taskmaster.pending_fire_read_failed');
  }

  // 3. Dispatch restart reconciliation (fire actions use exact cascade custody).
  if (!state.reconciled) {
    state.reconciled = true;
    try {
      await reconcilePendingActions(dal, findEffect, nowMs);
    } catch (error) {
      tickFailures += 1;
      log.warn({ err: error as Error }, 'taskmaster.reconcile_failed');
    }
  }

  // 4. Journal lookback: dedupe set + per-item 24h intervention counts.
  const lookback = await dal.getActionsSince(new Date(nowMs - JOURNAL_LOOKBACK_MS).toISOString());
  // John's answer B: today's automatic fires per WORK ORDER (woId + project from the fire's own
  // evidence, so two issue threads naming one work order share one count) whose build ended
  // with no pull request. A 'sent' fire row proves admission only, so a fire with a cascade is
  // counted only when its cascade evidence is terminal and shows no PR; running, PR-opening and
  // unreadable cascades are not counted. A 'failed' fire row with no cascade never started a
  // build and is counted as a no-PR fire. A deferred row never fired.
  const todayUtc = new Date(nowMs).toISOString().slice(0, 10);
  const noPrFiresTodayByScope = new Map<string, taskmasterDb.TmJournalEntry[]>();
  const readFireRun = deps.readFireRun ?? defaultRunReader;
  const noPrCascadeEnded = async (
    firstCascadeId: string
  ): Promise<true | { reason: string; failOpen: boolean }> => {
    const runIds: string[] = [];
    const visited = new Set<string>();
    let cascadeId: string | null = firstCascadeId;
    let lastStatus = '';
    while (cascadeId !== null) {
      if (visited.has(cascadeId)) {
        return { reason: 'cascade_chain_invalid', failOpen: true };
      }
      visited.add(cascadeId);
      let record: Awaited<ReturnType<typeof readFire>> = null;
      try {
        record = await readFire(cascadeId);
      } catch {
        record = null;
      }
      if (!record) return { reason: 'cascade_record_unreadable', failOpen: true };
      lastStatus = record.status;
      for (const attempt of record.attempts ?? []) {
        if (typeof attempt?.runId === 'string' && attempt.runId) runIds.push(attempt.runId);
      }
      const resume: unknown = record.frontierApproval?.resumeCascadeId;
      cascadeId = typeof resume === 'string' && resume ? resume : null;
    }
    if (isCascadeHolding(lastStatus)) {
      return { reason: `cascade_not_finished:${lastStatus}`, failOpen: false };
    }
    if (runIds.length === 0) return { reason: 'cascade_no_runs', failOpen: true };
    for (const runId of runIds) {
      let run: Awaited<ReturnType<ClaimRunReader>> = null;
      try {
        run = await readFireRun(runId);
      } catch {
        run = null;
      }
      if (run === null) return { reason: 'run_status_unreadable', failOpen: true };
      // Board desk R9: a failed run that is an approval hand-off can still resume (wo-claim).
      if (run.approvalHandOff)
        return { reason: 'run_not_finished:approval_handoff', failOpen: false };
      if (!TERMINAL_FIRE_RUN_STATUSES.has(run.status)) {
        return { reason: `run_not_finished:${run.status}`, failOpen: false };
      }
    }
    return true;
  };
  // Board desk R6 and R7: every fire row of today that the count skips is logged with its
  // reason. A normal state (a PR opened, a build still running) is logged at debug. A fail-open
  // reason is logged at info once per journal id per UTC day.
  if (state.noPrSkipLogged.day !== todayUtc) {
    state.noPrSkipLogged = { day: todayUtc, ids: new Set() };
  }
  const skipNoPrFire = (
    action: taskmasterDb.TmJournalEntry,
    reason: string,
    failOpen: boolean
  ): void => {
    if (!failOpen) {
      log.debug({ journalId: action.id, reason }, 'taskmaster.no_pr_fire_not_counted');
      return;
    }
    if (state.noPrSkipLogged.ids.has(action.id)) return;
    state.noPrSkipLogged.ids.add(action.id);
    log.info({ journalId: action.id, reason }, 'taskmaster.no_pr_fire_not_counted');
  };
  for (const action of lookback) {
    if (action.action_type !== 'fire_cauldron') continue;
    if (action.outcome !== 'sent' && action.outcome !== 'failed') continue;
    if (action.created_at.slice(0, 10) !== todayUtc) continue;
    let woId: unknown;
    let project: unknown;
    let cascadeId: unknown;
    try {
      const parsed = JSON.parse(action.proposal_json) as {
        cascadeId?: unknown;
        fireEvidence?: { woId?: unknown; project?: unknown };
      } | null;
      woId = parsed?.fireEvidence?.woId;
      project = parsed?.fireEvidence?.project;
      cascadeId = parsed?.cascadeId;
    } catch {
      skipNoPrFire(action, 'proposal_unreadable', true);
      continue;
    }
    if (typeof woId !== 'string' || !woId || typeof project !== 'string' || !project) {
      skipNoPrFire(action, 'fire_identity_missing', true);
      continue;
    }
    if (typeof cascadeId === 'string' && cascadeId) {
      let run: { status: string; prOpened?: boolean } | null = null;
      try {
        run = await getFireRunEvidence(woId, cascadeId, project);
      } catch {
        run = null;
      }
      if (!run) {
        skipNoPrFire(action, 'cascade_evidence_unreadable', true);
        continue;
      }
      if (run.prOpened === true) {
        skipNoPrFire(action, 'pull_request_opened', false);
        continue;
      }
      // Board desk R8: the cascade has ended only by the claim-release definition
      // (cascade/wo-claim.ts): the record at the end of its resume chain is not holding, and
      // every run recorded anywhere in the chain is terminal. The rolled-up evidence status
      // above says completed when ANY run completed, so it cannot decide this.
      const ended = await noPrCascadeEnded(cascadeId);
      if (ended !== true) {
        skipNoPrFire(action, ended.reason, ended.failOpen);
        continue;
      }
    } else if (action.outcome !== 'failed') {
      skipNoPrFire(action, 'sent_without_cascade', true);
      continue;
    }
    const scope = fireScopeKey(woId, project);
    const rows = noPrFiresTodayByScope.get(scope) ?? [];
    rows.push(action);
    noPrFiresTodayByScope.set(scope, rows);
  }
  const noPrStopProposedScopes = new Set<string>();
  const actionsByKey = new Map<string, taskmasterDb.TmJournalEntry>();
  const interventions24hByThread = new Map<string, number>();
  // Most recent 'sent' blocker_report per canonical ref (72h cooldown input).
  const lastBlockerReportSentByThread = new Map<string, number>();
  const since24h = nowMs - DAY_MS;
  for (const action of lookback) {
    if (action.idempotency_key && !actionsByKey.has(action.idempotency_key))
      actionsByKey.set(action.idempotency_key, action);
    if (
      (action.outcome === 'sent' ||
        (action.action_type === 'fire_cauldron' && action.outcome === 'pending')) &&
      Date.parse(action.created_at) >= since24h
    ) {
      interventions24hByThread.set(
        action.thread_ref,
        (interventions24hByThread.get(action.thread_ref) ?? 0) + 1
      );
    }
    if (action.action_type === 'blocker_report' && action.outcome === 'sent') {
      const key = canonicalizeThreadRef(action.thread_ref);
      const atMs = Date.parse(action.created_at);
      if (Number.isFinite(atMs)) {
        const prev = lastBlockerReportSentByThread.get(key);
        if (prev === undefined || atMs > prev) lastBlockerReportSentByThread.set(key, atMs);
      }
    }
  }
  const actions24h = lookback.filter(a => Date.parse(a.created_at) >= since24h);
  // WO-HARNESS-TASKMASTER-ESCALATE-P0-FLOOD-01: escalate_p0 is deduped per
  // (thread, reason) by escalation-dedupe.ts. Its sent window starts only from a
  // 'sent' row, and a 'failed' row starts the retry backoff instead. This
  // replaces the 24h any-outcome thread set of WO-HARNESS-DISPATCH-ROUTING-CUTOFF-01,
  // which silently skipped and let a parked or expired row silence a real P0.
  // A window starts at the latest attempt, which may follow row creation.
  const configWarn = deps.onConfigWarning ?? defaultConfigWarn;
  const escalationCooldowns = resolveEscalationCooldowns(process.env, configWarn);
  const maxEffectsPerTick = resolveMaxEffectsPerTick(
    process.env.TASKMASTER_MAX_EFFECTS_PER_TICK,
    configWarn
  );
  // escalate_p0 rows the dedupe reads. A row written earlier in THIS tick is
  // appended once its outcome is known, so a same-tick duplicate is journaled
  // once like any other, never dropped silently.
  // Retries keep created_at. They run within the 24 h proof deadline, while
  // restart reconciliation can stamp a pending row up to JOURNAL_LOOKBACK_MS
  // after creation (including its conservative invalid-timestamp fallback).
  // Retain that entire lifetime PLUS the current maximum cooldown. This is
  // bounded at 14 days and leaves every other action's 7-day history unchanged.
  const escalationHistory = await dal.getActionsSince(
    new Date(
      nowMs -
        JOURNAL_LOOKBACK_MS -
        Math.max(escalationCooldowns.sentWindowMs, escalationCooldowns.failedBackoffMs)
    ).toISOString()
  );
  const escalateP0Rows = escalationHistory.filter(action => action.action_type === 'escalate_p0');
  try {
    if (deps.refreshLaneHealth) await deps.refreshLaneHealth();
    else if (!deps.db) await refreshLaneHealth();
  } catch (error) {
    log.warn({ err: error as Error }, 'taskmaster.lane_health_refresh_failed');
  }
  const readHealth = deps.getHealthSample ?? taskmasterDb.getHealthSample;
  let codexHealth: taskmasterDb.TmHealthSample | null = null;
  let xaiHealth: taskmasterDb.TmHealthSample | null = null;
  let cursorHealth: taskmasterDb.TmHealthSample | null = null;
  let zeroHealth: taskmasterDb.TmHealthSample | null = null;
  try {
    [codexHealth, xaiHealth, cursorHealth, zeroHealth] = await Promise.all([
      readHealth('codex'),
      readHealth('xai'),
      readHealth('cursor'),
      readHealth('zero'),
    ]);
  } catch (error) {
    log.warn({ err: error as Error }, 'taskmaster.lane_health_read_failed');
  }
  const laneHealth = { codex: codexHealth, xai: xaiHealth, cursor: cursorHealth, zero: zeroHealth };
  let laneDecision: ReturnType<typeof decideFireLane>;
  try {
    const seatUsage = await conductorSeatUsage();
    const thresholdPercent = resolveEntryThreshold(process.env);
    const overThreshold: Partial<Record<'claude' | 'codex', boolean>> = {};
    for (const lane of ['claude', 'codex'] as const) {
      const used = bindingUsedPercent(seatUsage[lane]);
      if (typeof used === 'number' && used >= thresholdPercent) overThreshold[lane] = true;
    }
    laneDecision = decideFireLane(headroom, laneHealth, overThreshold);
    // The routing threshold only steers between lanes; it must never hold a fire that the
    // unfiltered decision would dispatch (seats below the run-start cutoff stay usable).
    if (laneDecision.holding) {
      const unfiltered = decideFireLane(headroom, laneHealth);
      if (!unfiltered.holding) laneDecision = unfiltered;
    }
  } catch (error) {
    log.warn({ err: error as Error }, 'taskmaster.seat_headroom_read_failed');
    laneDecision = decideFireLane(headroom, laneHealth);
  }

  // Grade previously sent actions against the external SOR.
  const grading = await gradeSentActions(
    actions24h,
    dal,
    findEffect,
    getDispatchById,
    getIssueEvidence,
    nowMs,
    getFireRunEvidence,
    assessRecipient,
    cutoverAt,
    getPullRequestState,
    state.ungradableLogged
  );
  tickFailures += grading.failures;

  // M-155 Q3: useful-rate floor with auto-PAUSE. Counted AFTER
  // gradeSentActions so grades written this tick are included. Writing
  // PAUSED here is sufficient to withhold THIS tick's effects too: the
  // send loop re-reads pause state fresh immediately before every effect
  // and pause-parks on the fresh scope.
  if (control.pause_state === 'RUNNING') {
    try {
      const lookbackStartMs = nowMs - JOURNAL_LOOKBACK_MS;
      const epochStartMs = Date.parse(control.updated_at);
      const floorStartMs = Number.isFinite(epochStartMs)
        ? Math.max(lookbackStartMs, epochStartMs)
        : lookbackStartMs;
      const gradedWindow = await dal.getActionsSince(new Date(floorStartMs).toISOString());
      let usefulCount = 0;
      let noiseCount = 0;
      for (const a of gradedWindow) {
        if (a.grade === 'useful') usefulCount += 1;
        else if (a.grade === 'noise') noiseCount += 1;
      }
      if (usefulRateFloorBreached(usefulCount, noiseCount)) {
        const graded = usefulCount + noiseCount;
        const pauseReason =
          `M-155 useful-rate floor auto-pause: ${usefulCount} useful of ` +
          `${graded} graded (${Math.round((usefulCount / graded) * 100)}%) in the ` +
          'epoch-bounded lookback is below the ratified 40% floor. Resume requires an ' +
          'operator decision, not a timer.';
        control = await dal.setPauseState({
          pause_state: 'PAUSED',
          pause_scope: 'effects',
          pause_reason: pauseReason,
          pause_actor: 'taskmaster:useful-rate-floor',
        });
        let notice: CreateAuthenticatedMessageData | null = null;
        try {
          // Apply the monitoring exemption; Dispatch atomically fences enqueue
          // against reset using the expected paused epoch, not this snapshot.
          const noticeControl = await dal.getPauseState();
          if (
            noticeControl.pause_state === 'PAUSED' &&
            noticeControl.epoch === control.epoch &&
            isPauseEffectsExempt('self_pause_notice', noticeControl.pause_scope)
          ) {
            notice = buildSelfPauseNotice(pauseReason, control.epoch, nowMs);
            await createTask({ kind: 'system', sender: 'taskmaster' }, notice, {
              taskmasterPausedEpoch: control.epoch,
              // Carry the exact state the exemption was decided against so
              // Dispatch can re-assert it inside its locked transaction.
              taskmasterPausedState: 'PAUSED',
              taskmasterPausedScope: noticeControl.pause_scope,
            });
          }
        } catch (error) {
          tickFailures += 1;
          log.error({ err: error as Error }, 'taskmaster.self_pause_notice_failed');
          // Only the send itself can throw once the notice is built.
          if (notice) {
            await reportRejectedSend(deps, dal, nowMs, {
              actionType: 'self_pause_notice',
              threadRef: SELF_PAUSE_THREAD_REF,
              subjectKey: notice.subject_key ?? null,
              idempotencyKey: notice.idempotency_key,
              journalId: null,
              failure: (error instanceof Error ? error.message : String(error)).slice(0, 200),
            });
          }
        }
        log.warn({ usefulCount, noiseCount }, 'taskmaster.useful_rate_floor_auto_paused');
      }
    } catch (error) {
      tickFailures += 1;
      log.warn({ err: error as Error }, 'taskmaster.useful_rate_floor_check_failed');
    }
  }

  // 5. Reads -> classify -> propose.
  const result: TickResult = {
    ran: true,
    successful: true,
    pauseState: control.pause_state,
    epoch,
    headroomState: headroom.state,
    proposals: 0,
    effects: 0,
    parked: 0,
    deferred: 0,
    rejected: 0,
    expired: 0,
    failed: 0,
    ungradable: grading.ungradable,
  };

  let rulings: ThreadSnapshot[] = [];
  let threads: ThreadSnapshot[] = [];
  let remediationCandidates: RemediationCandidate[] = [];
  let unlabelledPriorityTriage: string[] = [];
  let threadsReadSucceeded = false;
  try {
    rulings = await (deps.listUndeliveredRulings ?? defaultListUndeliveredRulings)();
  } catch (error) {
    tickFailures += 1;
    log.warn({ err: error as Error }, 'taskmaster.rulings_read_failed');
  }
  try {
    remediationCandidates = await listRemediationCandidates();
  } catch (error) {
    tickFailures += 1;
    log.warn({ err: error as Error }, 'taskmaster.remediation_candidates_read_failed');
  }
  try {
    const listed = await (deps.listThreads ?? defaultListThreads)();
    const triage = 'unlabelledPriorityTriage' in listed ? listed.unlabelledPriorityTriage : [];
    threads = listed;
    unlabelledPriorityTriage = triage;
    threadsReadSucceeded = true;
  } catch (error) {
    tickFailures += 1;
    log.warn({ err: error as Error }, 'taskmaster.threads_read_failed');
  }

  // Adoption projection refresh (M-155 WO 1). Uses the already-fetched
  // thread list; must not re-list. Failures suppress heartbeat via
  // tickFailures but never abort the send/grade phase. A rejected source read
  // must not turn the synthetic empty fallback into a committed projection.
  if (threadsReadSucceeded) {
    const adoptionResult = await refreshAdoption(threads, deps);
    if (adoptionResult.failed) tickFailures += 1;
  }

  // M-155 WO 3: adoption content index + durable noise-suppression state
  // (one read each per tick), plus a fresh grade grouping taken AFTER
  // gradeSentActions so grades written this tick count.
  const adoptionByRef = new Map<string, taskmasterDb.TmAdoptionRow>();
  for (const row of await dal.getAdoption()) {
    adoptionByRef.set(canonicalizeThreadRef(row.thread_ref), row);
  }
  const suppressionByRef: Map<string, taskmasterDb.TmSuppressionRow> = dal.getSuppression
    ? await dal.getSuppression()
    : new Map<string, taskmasterDb.TmSuppressionRow>();
  const gradesByRef = new Map<string, taskmasterDb.TmJournalEntry[]>();
  {
    const journalForGrades = await dal.getActionsSince(
      new Date(nowMs - JOURNAL_LOOKBACK_MS).toISOString()
    );
    for (const action of journalForGrades) {
      const key = canonicalizeThreadRef(action.thread_ref);
      const list = gradesByRef.get(key);
      if (list) list.push(action);
      else gradesByRef.set(key, [action]);
    }
  }

  // Suppression maintenance. tm_suppression is durable -- NEVER touched by
  // the adoption snapshot cycle (Section 9). Lift (delete) when the content
  // hash moved; create after two consecutive graded 'noise' sends.
  for (const [ref, adoptionRow] of adoptionByRef) {
    const liveHash = adoptionContentHash(adoptionRow);
    const existing = suppressionByRef.get(ref);
    if (existing) {
      if (existing.suppressed_until_hash !== liveHash) {
        // The work moved: suppression lifts. Chosen behavior: delete the row.
        if (dal.clearSuppression) await dal.clearSuppression(ref);
        suppressionByRef.delete(ref);
      }
      continue;
    }
    if (isSuppressedByNoise(ref, gradesByRef.get(ref) ?? [], adoptionRow) && dal.setSuppression) {
      await dal.setSuppression(ref, liveHash);
      suppressionByRef.set(ref, {
        thread_ref: ref,
        suppressed_until_hash: liveHash,
        suppressed_at: new Date(nowMs).toISOString(),
        noise_grade_count: 2,
      });
    }
  }

  const proposals: ActionProposal[] = [];
  const fireBeyondFirstPageAllowed = process.env.TASKMASTER_FIRE_BEYOND_FIRST_PAGE === 'true';
  const blockerReportEnabled = resolveBlockerReportEnabled();
  for (const item of [...rulings, ...threads]) {
    const canonRef = canonicalizeThreadRef(item.ref);
    const adoptionRow = adoptionByRef.get(canonRef);
    const classification = classifyThread(item, nowMs);
    let fireResult: FireEligibilityResult = { eligible: false };
    const backoff = fireBackoffDecision(
      lookback,
      item.ref,
      state.tickIndex,
      state.deadman.intervalMs,
      nowMs
    );
    if (
      resolveFireVerbEnabled() &&
      !unknownFireScope &&
      backoff.kind === 'ready' &&
      (item.isUnclaimed ?? item.isUnclaimedP0) &&
      !item.isBlocked &&
      !item.isHeld &&
      typeof (item as ListedThread).title === 'string'
    ) {
      try {
        fireResult = await eligibilityCheck((item as ListedThread).title ?? '');
      } catch (error) {
        tickFailures += 1;
        log.warn(
          { err: error as Error, threadRef: item.ref },
          'taskmaster.fire_eligibility_failed'
        );
      }
    }
    const noPrScope =
      fireResult.eligible && fireResult.evidence
        ? fireScopeKey(fireResult.evidence.woId, fireResult.evidence.project)
        : null;
    const noPrFiresToday = noPrScope ? (noPrFiresTodayByScope.get(noPrScope) ?? []) : [];
    const noPrStop = noPrScope !== null && noPrFiresToday.length >= MAX_NO_PR_FIRES_PER_WO_PER_DAY;
    const fireEligibleResolved =
      fireResult.eligible &&
      !noPrStop &&
      !unknownFireScope &&
      !(
        fireResult.evidence &&
        pendingFireScopes.has(fireScopeKey(fireResult.evidence.woId, fireResult.evidence.project))
      ) &&
      Boolean(fireResult.evidence?.expectedSpec) &&
      (!(item as ListedThread).beyondFirstPage || fireBeyondFirstPageAllowed);
    const proposal = computeNextAction(item, classification, {
      interventionsLast24h: interventions24hByThread.get(item.ref) ?? 0,
      nowMs,
      // Content policy gates on what the projection KNOWS. A titleless row is
      // a ref-only skeleton (the list read carries titles for every real
      // issue), so it is handed over as "no adoption content" rather than as
      // a content-bearing row.
      adoption: adoptionRow?.title ? adoptionRow : undefined,
      grades: gradesByRef.get(canonRef),
      suppression: suppressionByRef.get(canonRef),
      fireEligible: fireEligibleResolved,
      fireLane: laneDecision.lane,
      fireHolding: laneDecision.holding,
      fireEscalate: backoff.kind === 'escalate',
      customerP0Exempt:
        item.priority === 'P0' &&
        (item.isCustomerFacing === true ||
          ((item as ListedThread).labels ?? []).some(label =>
            [
              'customer-facing',
              'customer',
              'security',
              'data-loss',
              'prod-recovery',
              'production-recovery',
            ].includes(label.toLowerCase())
          )),
      fireEvidence: fireResult.evidence,
    });
    if (proposal) {
      proposals.push(proposal);
    }
    if (noPrStop && noPrScope !== null && !noPrStopProposedScopes.has(noPrScope)) {
      noPrStopProposedScopes.add(noPrScope);
      // One loud message on Taskmaster's escalation route to the desk (t3-desktop), idempotent
      // per work order per UTC day (John's answer B).
      const woId = fireResult.evidence?.woId ?? (item as ListedThread).title ?? item.ref;
      const runs = noPrFiresToday.map(noPrFireRunLabel).join(', ');
      proposals.push({
        type: 'escalate_p0',
        threadRef: item.ref,
        // The guard allows escalate_p0 only to the T3 desktop route (guard.ts).
        recipient: 't3-desktop',
        body:
          `Taskmaster stopped automatic fires of ${woId} (${item.ref}) for the rest of ${todayUtc} UTC: ` +
          `its last ${noPrFiresToday.length} automatic fires today ended with no pull request (${runs}). ` +
          "John's rule (2026-11-23): two no-PR automatic fires of one work order in a UTC day stop that " +
          'work order for the day. Nothing else is limited; it can fire again tomorrow.',
        idempotencyKey: `tm:${WO_NO_PR_FIRES_STOP_REASON}:${fireResult.evidence?.woId}:${fireResult.evidence?.project}:${todayUtc}`,
        actsImmediately: true,
        reason: WO_NO_PR_FIRES_STOP_REASON,
      });
    }

    // blocker_report is computed IN ADDITION to computeNextAction (it never
    // replaces a ruling/fire/escalate/nudge). Off by flag -> not called.
    if (blockerReportEnabled) {
      const blockerProposal = computeBlockerReport(item, classification, {
        interventionsLast24h: interventions24hByThread.get(item.ref) ?? 0,
        nowMs,
        adoption: adoptionRow,
        fireEligible: fireEligibleResolved,
        fireHolding: laneDecision.holding,
        fireEvidence: fireResult.evidence,
        lastBlockerReportSentAtMs: lastBlockerReportSentByThread.get(canonRef) ?? null,
      });
      if (blockerProposal) {
        proposals.push(blockerProposal);
      }
    }
  }

  // Overseer remediation candidates (WO-HARNESS-TASKMASTER-REMEDIATION-CONSUMER-01).
  // Each candidate becomes ONE proposal pushed into the SAME proposals array, so
  // it is subject to the existing pause / per-item cap / guard / journal / send
  // pipeline. The owner thread is resolved by matching the candidate's woId
  // against the already-fetched open threads (the same WO_ID_RE match the nudge
  // and PR-claim lookups use); no woId or no match becomes an operator escalation.
  // Taskmaster nudges the owner -- it never fires a builder or creates work.
  for (const candidate of remediationCandidates) {
    const matched =
      candidate.body.woId !== null
        ? threads.find(thread => {
            const title = (thread as ListedThread).title;
            return typeof title === 'string' && title.match(WO_ID_RE)?.[0] === candidate.body.woId;
          })
        : undefined;
    const proposal = computeRemediationNudge(candidate.body, { thread: matched });
    proposal.remediationCandidateId = candidate.id;
    proposals.push(proposal);
  }

  if (
    laneDecision.holding &&
    (state.lastHoldMonitorTick === null || state.tickIndex - state.lastHoldMonitorTick >= 96)
  ) {
    state.lastHoldMonitorTick = state.tickIndex;
    log.warn(
      { tickIndex: state.tickIndex, reason: laneDecision.reason },
      'taskmaster.fire_budget_holding'
    );
    deps.onFireBudgetHolding?.(state.tickIndex, laneDecision.reason);
  }

  // Daily digest: one summary message per UTC day through the same path.
  let expectationCounts: Record<taskmasterDb.TmExpectationStatus, number> | undefined;
  let githubDigest: GitHubDigestData | undefined;
  try {
    expectationCounts = dal.getExpectationCounts
      ? await dal.getExpectationCounts()
      : deps.db
        ? undefined
        : await taskmasterDb.getExpectationCounts();
  } catch (error) {
    log.warn({ err: error as Error }, 'taskmaster.expectation_counts_failed');
  }
  if (!deps.db) {
    try {
      githubDigest = await loadGitHubDigestData(nowMs);
    } catch (error) {
      log.warn({ err: error as Error }, 'taskmaster.github_digest_failed');
    }
  }
  const digest = digestProposal(
    actions24h,
    control,
    nowMs,
    expectationCounts,
    unlabelledPriorityTriage,
    githubDigest
  );
  proposals.push(digest);

  // Exceptions first so the per-tick budget can never starve them.
  const priorityByRef = new Map([...rulings, ...threads].map(item => [item.ref, item.priority]));
  const priorityRank: Record<ThreadPriority, number> = { P0: 0, P1: 1, P2: 2, P3: 3 };
  const proposalRank = (proposal: ActionProposal): number => {
    if (proposal.type === 'deliver_ruling') return 0;
    if (proposal.type === 'escalate_p0') return 1;
    // A remediation nudge chases a rejected PR; it acts immediately, like
    // deliver_ruling / escalate_p0, so it ranks with the exception classes.
    if (proposal.type === 'remediation_nudge') return 1;
    if (proposal.type === 'fire_cauldron') {
      return 2 + priorityRank[priorityByRef.get(proposal.threadRef) ?? 'P3'];
    }
    if (proposal.type === 'nudge') return 6;
    if (proposal.type === 'blocker_report') return 7;
    return 8;
  };
  proposals.sort((a, b) => {
    const immediate = Number(b.actsImmediately) - Number(a.actsImmediately);
    if (immediate !== 0) return immediate;
    return proposalRank(a) - proposalRank(b);
  });
  result.proposals = proposals.length;

  const touchedThisTick = new Set<string>();
  let firesThisTick = 0;
  let unconfirmedFireReservations = 0;
  let blockerReportsThisTick = 0;

  for (const proposal of proposals) {
    const canonicalProposalRef = canonicalizeThreadRef(proposal.threadRef);
    let existingAction =
      actionsByKey.get(proposal.idempotencyKey) ??
      (await dal.getActionByIdempotencyKey(proposal.idempotencyKey));
    if (existingAction) actionsByKey.set(proposal.idempotencyKey, existingAction);
    if (
      proposal.type === 'fire_cauldron' &&
      (unknownFireScope ||
        (proposal.fireEvidence &&
          pendingFireScopes.has(
            fireScopeKey(proposal.fireEvidence.woId, proposal.fireEvidence.project)
          )))
    ) {
      result.deferred += 1;
      continue;
    }

    // escalate_p0 dedupe per (thread, reason), BEFORE the same-key skip below so
    // a duplicate inside the window is journaled once instead of dropped
    // silently (WO-HARNESS-TASKMASTER-ESCALATE-P0-FLOOD-01). A remediation
    // candidate whose OWN row already exists (any outcome) keeps its existing
    // lifecycle under its stable per-attempt key: an in-place retry of a
    // failed/deferred row under its proof deadline (Amendment 5, C2), or, for a
    // 'sent' row, the reconcile-and-dispose step of the same-key skip below
    // (WO-HARNESS-TASKMASTER-REMEDIATION-CONSUMER-01). The dedupe window only
    // gates a candidate proposal that has no row yet.
    if (proposal.type === 'escalate_p0') {
      const candidateOwnRow = Boolean(proposal.remediationCandidateId && existingAction);
      if (!candidateOwnRow) {
        const reason = proposal.reason ?? reasonForThreadRef(canonicalProposalRef);
        if (reason && reason !== WO_NO_PR_FIRES_STOP_REASON) {
          const decision = decideEscalation({
            threadRef: canonicalProposalRef,
            reason,
            nowMs,
            rows: escalateP0Rows,
            settings: escalationCooldowns,
            canonicalize: canonicalizeThreadRef,
          });
          if (decision.action === 'skip') {
            const skipKey = escalationSkipKey(
              canonicalProposalRef,
              reason,
              decision.windowStartIso
            );
            const existingSkip =
              actionsByKey.get(skipKey) ?? (await dal.getActionByIdempotencyKey(skipKey));
            if (!existingSkip) {
              const skipRow = await dal.recordAction({
                thread_ref: proposal.threadRef,
                action_type: proposal.type,
                proposal_json: JSON.stringify({
                  ...proposal,
                  reason,
                  suppressed: 'recent_escalation',
                  window_basis: decision.basis,
                  window_start: decision.windowStartIso,
                }),
                idempotency_key: skipKey,
                before_hash: sha256(proposal.body),
                outcome: 'expired',
              });
              actionsByKey.set(skipKey, skipRow);
              result.expired += 1;
            }
            continue;
          }
        }
      }
    }

    if (
      existingAction &&
      ['sent', 'pending', 'rejected', 'expired', 'parked'].includes(existingAction.outcome)
    ) {
      // Reconcile the remediation candidate lifecycle BEFORE this terminal dedupe
      // skip (WO-HARNESS-TASKMASTER-REMEDIATION-CONSUMER-01). A prior tick may have
      // sent the nudge (journal 'sent') yet failed to dispose the candidate row;
      // without this, the 'sent' dedupe would `continue` every subsequent tick and
      // the consume path at the send site would never run again, leaving the
      // dispatch row queued forever. Re-run the idempotent consume so the candidate
      // is still addressed once the cap is reached or a new head supersedes it.
      // Best-effort: a consume failure is logged and never turns a dedupe-skip into
      // a tick failure.
      if (existingAction.outcome === 'sent' && proposal.remediationCandidateId) {
        try {
          await consumeRemediationCandidate(proposal.remediationCandidateId);
        } catch (reconcileError) {
          log.warn(
            { err: reconcileError as Error, messageId: proposal.remediationCandidateId },
            'taskmaster.remediation_candidate_reconcile_failed'
          );
        }
      }
      continue;
    }
    if (existingAction && ['failed', 'deferred'].includes(existingAction.outcome)) {
      const deadlineMs = existingAction.proof_deadline_at
        ? Date.parse(existingAction.proof_deadline_at)
        : NaN;
      if (!Number.isFinite(deadlineMs) || nowMs >= deadlineMs) {
        await dal.updateActionOutcome(existingAction.id, 'expired');
        existingAction.outcome = 'expired';
        result.expired += 1;
        continue;
      }
    }
    const retrying = existingAction?.outcome === 'failed' || existingAction?.outcome === 'deferred';

    // Two-consecutive-tick confirmation for ordinary nudges. Exceptions
    // (rulings, unclaimed P0s, digest) act on the confirming tick.
    if (!proposal.actsImmediately && !retrying) {
      const pending = state.pendingConfirm.get(proposal.idempotencyKey);
      if (pending?.tickIndex !== state.tickIndex - 1) {
        state.pendingConfirm.set(proposal.idempotencyKey, {
          tickIndex: state.tickIndex,
          epoch,
        });
        continue;
      }
      state.pendingConfirm.delete(proposal.idempotencyKey);
    }

    // Guard: allowlist + content guard. Reject = journal only; a forbidden
    // effect additionally HARD-PAUSES effects (tighten, never KILL).
    const guardResult = validateProposal(proposal);
    if (!guardResult.allowed) {
      result.rejected += 1;
      await dal.recordAction({
        thread_ref: proposal.threadRef,
        action_type: proposal.type,
        proposal_json: JSON.stringify({ ...proposal, guardReason: guardResult.reason }),
        idempotency_key: proposal.idempotencyKey,
        before_hash: sha256(proposal.body),
        outcome: 'rejected',
      });
      if (guardResult.forbiddenEffect && control.pause_state === 'RUNNING') {
        control = await dal.setPauseState({
          pause_state: 'HARD_PAUSE',
          pause_scope: 'effects',
          pause_reason: `auto-circuit: ${guardResult.reason ?? 'forbidden effect'}`,
          pause_actor: 'taskmaster:auto-circuit',
        });
        result.pauseState = control.pause_state;
      }
      continue;
    }

    // Mode matrix: a pause with scope='effects' withholds EVERY effect (parked
    // with reason='paused'); a non-'effects' pause keeps P0 escalation and the
    // digest alive so watching never goes dark.
    if (
      control.pause_state !== 'RUNNING' &&
      (Boolean(proposal.remediationCandidateId) ||
        !isPauseEffectsExempt(
          proposal.type === 'digest' ? 'canary' : proposal.type,
          control.pause_scope
        ))
    ) {
      // Every candidate-bearing proposal's idempotency key has no time bucket (one key per
      // PR/attempt/head), so a sticky 'parked' row under that key would make the
      // first-skip branch drop it forever and no post-resume tick could ever
      // deliver it. Record it as a retryable 'deferred' (with a proof deadline)
      // instead, which the second-skip retry path reuses when the loop resumes.
      // The candidate dispatch row is left unconsumed, so a later tick re-reads
      // it. Noncandidate proposals keep their existing pause behavior.
      if (proposal.remediationCandidateId) {
        result.deferred += 1;
        if (!existingAction) {
          existingAction = await dal.recordAction({
            thread_ref: proposal.threadRef,
            action_type: proposal.type,
            proposal_json: JSON.stringify({ ...proposal, deferred: true, reason: 'paused' }),
            idempotency_key: proposal.idempotencyKey,
            before_hash: sha256(proposal.body),
            proof_predicate: proofPredicate(proposal),
            proof_deadline_at: new Date(nowMs + PROOF_DEADLINE_MS).toISOString(),
            outcome: 'deferred',
          });
          actionsByKey.set(proposal.idempotencyKey, existingAction);
        }
        continue;
      }
      result.parked += 1;
      await dal.recordAction({
        thread_ref: proposal.threadRef,
        action_type: proposal.type,
        proposal_json: JSON.stringify({ ...proposal, parked: true, reason: 'paused' }),
        idempotency_key: proposal.idempotencyKey,
        before_hash: sha256(proposal.body),
        outcome: 'parked',
      });
      continue;
    }

    // Budgets: max 10 effects/tick, 1 effect/item/tick. Overflow is
    // journaled as deferred, not dropped.
    if (
      result.effects + unconfirmedFireReservations >= maxEffectsPerTick ||
      (proposal.type === 'fire_cauldron' && firesThisTick >= MAX_FIRES_PER_TICK) ||
      (proposal.type === 'blocker_report' &&
        blockerReportsThisTick >= MAX_BLOCKER_REPORTS_PER_TICK) ||
      // Lane/budget and per-item gates for a remediation nudge. Per the spec the
      // existing gates apply unchanged: when the fire lanes are holding
      // (laneDecision.holding -- all lanes degraded/unavailable or over threshold)
      // or the owner thread already carries MAX_INTERVENTIONS_PER_ITEM_24H sends in
      // the last 24h, nothing is sent. The refusal is recorded 'deferred' (retryable)
      // and the candidate dispatch row is left unconsumed, so a later tick with lanes
      // available and headroom under the cap can still deliver it.
      (proposal.type === 'remediation_nudge' &&
        (laneDecision.holding ||
          (interventions24hByThread.get(proposal.threadRef) ?? 0) >=
            MAX_INTERVENTIONS_PER_ITEM_24H)) ||
      touchedThisTick.has(proposal.threadRef)
    ) {
      result.deferred += 1;
      if (!existingAction) {
        existingAction = await dal.recordAction({
          thread_ref: proposal.threadRef,
          action_type: proposal.type,
          proposal_json: JSON.stringify({ ...proposal, deferred: true }),
          idempotency_key: proposal.idempotencyKey,
          before_hash: sha256(proposal.body),
          proof_predicate: proofPredicate(proposal),
          proof_deadline_at: new Date(nowMs + PROOF_DEADLINE_MS).toISOString(),
          outcome: 'deferred',
        });
        actionsByKey.set(proposal.idempotencyKey, existingAction);
      }
      continue;
    }

    // ROW FIRST, always -- then the effect.
    let journalRow: taskmasterDb.TmJournalEntry;
    if (existingAction && retrying) {
      const reused = await dal.updateActionOutcome(existingAction.id, 'pending');
      if (!reused) throw new Error(`taskmaster_retry_row_missing:${existingAction.id}`);
      journalRow = reused;
    } else {
      journalRow = await dal.recordAction({
        thread_ref: proposal.threadRef,
        action_type: proposal.type,
        proposal_json: JSON.stringify(
          proposal.type === 'fire_cauldron'
            ? { ...proposal, cascadeId: proposal.idempotencyKey }
            : proposal
        ),
        idempotency_key: proposal.idempotencyKey,
        before_hash: sha256(proposal.body),
        proof_predicate: proofPredicate(proposal),
        proof_deadline_at: new Date(nowMs + PROOF_DEADLINE_MS).toISOString(),
        outcome: 'pending',
      });
    }
    actionsByKey.set(proposal.idempotencyKey, journalRow);

    // Re-check pause epoch immediately before the effect. Recompute the
    // effects-exempt test against the FRESH scope so a pause that lands
    // mid-tick is caught even for escalate_p0/digest.
    const fresh = await dal.getPauseState();
    const freshPauseWithhold =
      fresh.pause_state !== 'RUNNING' &&
      (Boolean(proposal.remediationCandidateId) ||
        !isPauseEffectsExempt(
          proposal.type === 'digest' ? 'canary' : proposal.type,
          fresh.pause_scope
        ));
    if (fresh.epoch !== epoch || freshPauseWithhold) {
      // No outbound effect started: retain this stable candidate key for a
      // fresh gated tick, under its original proof deadline.
      if (proposal.remediationCandidateId) {
        result.deferred += 1;
        await dal.updateActionOutcome(
          journalRow.id,
          'deferred',
          JSON.stringify({
            ...JSON.parse(journalRow.proposal_json),
            deferred: true,
            reason: freshPauseWithhold ? 'paused' : 'epoch-changed',
          })
        );
        journalRow.outcome = 'deferred';
        continue;
      }
      // A pause that landed mid-tick (fresh scope withholds this effect) is a
      // pause-park, not an ordinary stale-epoch/resume expiry: re-tag the
      // ROW-FIRST row as parked with reason='paused' so it is indistinguishable
      // from a site-1 pause-park and is counted in result.parked (the withheld
      // total). A pure epoch mismatch (resume/stale) stays 'expired'.
      if (freshPauseWithhold) {
        result.parked += 1;
        await dal.updateActionOutcome(
          journalRow.id,
          'parked',
          JSON.stringify({ ...proposal, parked: true, reason: 'paused' })
        );
      } else {
        result.expired += 1;
        await dal.updateActionOutcome(
          journalRow.id,
          'expired',
          JSON.stringify({ ...proposal, reason: 'stale_epoch_before_effect' })
        );
      }
      continue;
    }

    let dispatchSendRejected = false;
    let dispatchSubjectKey: string | null = null;
    // An escalate_p0 send records WHEN it was attempted, as a failure does: an
    // in-place retry keeps the row's created_at, and the sent window must
    // start at the real send (escalation-dedupe.ts latestAttemptIso).
    const escalationSentJson =
      proposal.type === 'escalate_p0'
        ? JSON.stringify({ ...proposal, last_attempt_at: new Date(nowMs).toISOString() })
        : undefined;
    try {
      const escalationIssue =
        proposal.type === 'escalate_p0' &&
        proposal.reason !== WO_NO_PR_FIRES_STOP_REASON &&
        resolveEscalateToIssueEnabled()
          ? parseGithubThreadRef(proposal.threadRef)
          : null;
      if (escalationIssue) {
        // WO-HARNESS-TASKMASTER-ESCALATE-TO-ISSUE-01: deliver the escalation as
        // a GitHub issue comment (where the owner and Duty Officer look), not to
        // the operator dispatch mailbox (a drain_on_start principal with no
        // reader). The body is built from adoption content, NOT proposal.body,
        // which is written for the operator-mailbox audience. No dispatch row
        // exists for a GitHub-comment effect, so no expectation is registered.
        //
        // The two delivery results are journaled differently:
        //   - posted:true  -> the row is 'sent' + graded 'delivered_to_issue'
        //     (excluded from the M-155 useful-rate floor, like 'unheard') and
        //     counts as a tick effect.
        //   - posted:false -> NOTHING was delivered: either another attempt holds
        //     the issue's delivery claim (suppressedBy 'claim_held') or a marker
        //     comment inside the 72h cooldown already covers the issue
        //     ('cooldown_marker'). The row is closed as 'expired' (the existing
        //     "journaled, never performed, terminal for this key" outcome) with
        //     proposal_json.suppressed=<reason>, and is NOT graded. It is not a
        //     tick effect, does not mark the thread touched, and -- because the
        //     per-item 24h intervention cap (interventions24hByThread), the
        //     adoption attempt counts, and gradeSentActions all read only
        //     outcome='sent' -- it consumes no intervention budget and never
        //     enters the useful-rate floor.
        //
        // The per-issue claim (tm_escalation_claims, migration 057) is taken
        // BEFORE the GitHub list+post, so two ticks or processes sharing the
        // database cannot both pass the marker check and both post.
        const adoptionRow = adoptionByRef.get(canonicalizeThreadRef(proposal.threadRef));
        const body = buildEscalationCommentBody({
          title: adoptionRow?.title ?? null,
          threadRef: proposal.threadRef,
          sinceIso: adoptionRow?.last_movement_at ?? adoptionRow?.source_updated_at ?? null,
          nextAction: adoptionRow?.next_action ?? null,
          ownerLabelLogin: parseOwnerLabel(adoptionRow?.labels_json),
          nowMs,
        });
        const baseDelivery = deps.escalationDelivery ?? defaultEscalationDelivery();
        const delivery: EscalationDeliveryDeps =
          baseDelivery.claim || deps.db
            ? baseDelivery
            : { ...baseDelivery, claim: createDbEscalationDeliveryClaim() };
        const delivered = await deliverEscalationToIssue(
          { issue: escalationIssue, threadRef: proposal.threadRef, body },
          delivery
        );
        if (!delivered.posted) {
          const suppressed = delivered.suppressedBy ?? 'cooldown_marker';
          await dal.updateActionOutcome(
            journalRow.id,
            'expired',
            JSON.stringify({ ...proposal, suppressed })
          );
          journalRow.outcome = 'expired';
          escalateP0Rows.push(journalRow);
          result.expired += 1;
          log.info(
            {
              actionType: proposal.type,
              threadRef: proposal.threadRef,
              idempotencyKey: proposal.idempotencyKey,
              suppressed,
            },
            'taskmaster.escalation_suppressed'
          );
          continue;
        }
        await dal.updateActionOutcome(journalRow.id, 'sent', escalationSentJson);
        await dal.gradeAction(journalRow.id, 'delivered_to_issue');
      } else if (proposal.type === 'fire_cauldron' && proposal.fireEvidence) {
        // Cauldron-for-code switch (bdc-xo#7161), checked before any daily-cap
        // reservation, counter or cascade: a refused code WO leaves nothing to
        // release, so a crash here cannot strand capacity. The row ends expired
        // with the reason and is not retried.
        const fireThread = threads.find(
          thread => canonicalizeThreadRef(thread.ref) === canonicalizeThreadRef(proposal.threadRef)
        ) as ListedThread | undefined;
        const forCode = await checkCauldronForCode({
          woId: proposal.fireEvidence.woId,
          labels: fireThread?.labels,
          readSpec: deps.readWoSpec,
          expectedSpec: proposal.fireEvidence.expectedSpec,
        });
        if (forCode.refused) {
          const refusalReason = {
            reason: CAULDRON_FOR_CODE_OFF_REASON,
            switchName: CAULDRON_FOR_CODE_ENV,
            classSources: [...forCode.classSources],
          };
          const expired = JSON.stringify({
            ...proposal,
            cascadeId: proposal.idempotencyKey,
            noFireReason: 'refused',
            refusalReason,
          });
          // Compare-and-set from the exact pending row: a row another tick or
          // a reconciler already moved is left alone and nothing is counted.
          if (
            !(await dal.transitionPendingFireAction?.(
              journalRow.id,
              journalRow.proposal_json,
              'expired',
              expired
            ))
          ) {
            continue;
          }
          journalRow.outcome = 'expired';
          journalRow.proposal_json = expired;
          result.expired += 1;
          log.info(
            {
              woId: proposal.fireEvidence.woId,
              threadRef: proposal.threadRef,
              classSources: refusalReason.classSources,
            },
            'taskmaster.fire_refused_cauldron_for_code_off'
          );
          continue;
        }
        if (!fireBudget) {
          // A real reservation-store outage still refuses, under its own reason, so it is
          // never counted as a daily-budget deferral.
          await dal.updateActionOutcome(
            journalRow.id,
            'deferred',
            JSON.stringify({ ...proposal, reason: 'fire_store_unavailable' })
          );
          result.deferred += 1;
          continue;
        }
        const reservation: taskmasterDb.AutomaticFireRequest = {
          actionKey: proposal.idempotencyKey,
          journalId: journalRow.id,
          sourceThreadRef: proposal.threadRef,
          ownerToken: randomUUID(),
          cascadeId: proposal.idempotencyKey,
          epoch,
          now: now().toISOString(),
          clock: () => now().toISOString(),
        };
        const reserved = await fireBudget.reserveAutomaticFire(reservation);
        if (!reserved.allowed) {
          await dal.updateActionOutcome(
            journalRow.id,
            'deferred',
            JSON.stringify({ ...proposal, reason: reserved.reason })
          );
          result.deferred += 1;
          continue;
        }
        let guardAttempted = false;
        let permission: taskmasterDb.AutomaticFireProvenance | undefined;
        // Reserve launch budget before admission; pending is not a confirmed send.
        firesThisTick += 1;
        unconfirmedFireReservations += 1;
        touchedThisTick.add(proposal.threadRef);
        pendingFireScopes.add(
          fireScopeKey(proposal.fireEvidence.woId, proposal.fireEvidence.project)
        );
        try {
          const frozen = JSON.stringify({
            ...JSON.parse(journalRow.proposal_json),
            cascadeId: proposal.idempotencyKey,
          });
          if (frozen !== journalRow.proposal_json) {
            if (
              !(await dal.transitionPendingFireAction?.(
                journalRow.id,
                journalRow.proposal_json,
                'pending',
                frozen
              ))
            )
              continue;
            journalRow.proposal_json = frozen;
          }
          const custody = parseFireCustody(journalRow);
          let resolveAdmission: ((record: Awaited<ReturnType<typeof runCascade>>) => void) | null =
            null;
          const admission = new Promise<Awaited<ReturnType<typeof runCascade>>>(resolve => {
            resolveAdmission = resolve;
          });
          const cascadePromise = executeCascade({
            woId: custody.identity.woId,
            expectedSpec: proposal.fireEvidence.expectedSpec,
            project: custody.identity.project,
            dispatchId: custody.identity.cascadeId,
            token: process.env.ARCHON_OPERATOR_TOKEN ?? '',
            // Amendment 5 A5.0 (WO-HARNESS-T3-COMMAND-CONSUMER-01): the shared
            // database WO claim, so a Taskmaster cascade and a T3 consumer
            // cascade can never run the same WO at once.
            deps: {
              seatUsage: conductorSeatUsage,
              ...cascadeWoClaimDeps('taskmaster', undefined, {
                fireAdmission: {
                  target: {
                    repo: proposal.fireEvidence.targetRepo,
                    branch: proposal.fireEvidence.targetBranch,
                  },
                  env: process.env,
                },
              }),
            },
            beforeAdmission: async () => {
              guardAttempted = true;
              const decision = await fireBudget.authorizeAutomaticFire({
                ...reservation,
                now: now().toISOString(),
              });
              if (!decision.allowed || !decision.admission)
                throw new Error(decision.reason ?? 'automatic_fire_permission_missing');
              permission = decision.admission;
              return permission;
            },
            onAdmission: record => resolveAdmission?.(record),
            entryOverride:
              laneDecision.lane === 'cursor' || laneDecision.lane === 'zero'
                ? laneDecision.lane
                : undefined,
          });
          void cascadePromise.catch((error: unknown) => {
            if (!(error instanceof FireAdmissionDeferred))
              log.warn({ journalId: journalRow.id }, 'taskmaster.fire_cascade_failed');
          });
          const admitted = await Promise.race([admission, cascadePromise]);
          // A direct, identity-bound refusal is positive no-fire evidence. A
          // missing record encountered after a crash is UNKNOWN, never this path.
          if (
            !guardAttempted &&
            admitted.cascadeId === custody.identity.cascadeId &&
            admitted.woId === custody.identity.woId &&
            admitted.project === custody.identity.project &&
            Array.isArray(admitted.attempts) &&
            admitted.attempts.length === 0 &&
            (admitted.status === 'refused' ||
              admitted.status === 'blocked' ||
              admitted.status === 'planned')
          ) {
            await fireBudget.releaseAutomaticFire(reservation);
            const expired = JSON.stringify({
              ...custody.proposal,
              cascadeId: custody.identity.cascadeId,
              noFireReason: admitted.status,
              // Names the refusing guard, e.g. the Cauldron-for-code switch (bdc-xo#7161).
              ...(admitted.refusalReason ? { refusalReason: admitted.refusalReason } : {}),
            });
            if (
              await dal.transitionPendingFireAction?.(
                journalRow.id,
                journalRow.proposal_json,
                'expired',
                expired
              )
            ) {
              journalRow.outcome = 'expired';
              journalRow.proposal_json = expired;
              result.expired += 1;
            }
            continue;
          }
          if (
            !permission ||
            admitted.automaticFireAdmission?.actionKey !== permission.actionKey ||
            admitted.cascadeId !== reservation.cascadeId
          )
            throw new Error('automatic_fire_admission_guard_not_enforced');
          await fireBudget.settleAutomaticFire({
            actionKey: reservation.actionKey,
            cascadeId: admitted.cascadeId,
            state: 'admitted',
            admittedAt: permission.admittedAt,
            runIds: admitted.attempts.flatMap(attempt => (attempt.runId ? [attempt.runId] : [])),
          });
          // Settlement persists the admission-based deadline. Read it back before
          // registering immutable supervision, including the crash/recovery path.
          const settledJournal = await dal.getActionByIdempotencyKey(reservation.actionKey);
          if (settledJournal?.id !== journalRow.id || settledJournal.outcome !== 'pending')
            throw new Error('automatic_fire_settled_journal_unavailable');
          journalRow = settledJournal;
          if (!(await reconcilePendingFire(journalRow, dal, readFireEvidence))) continue;
          unconfirmedFireReservations -= 1;
        } catch (error) {
          let releasedDeferral = false;
          if (!guardAttempted && error instanceof FireAdmissionDeferred) {
            try {
              releasedDeferral = await fireBudget.releaseAutomaticFire(reservation);
            } catch {
              log.warn({ journalId: journalRow.id }, 'taskmaster.fire_release_unknown');
            }
          }
          if (releasedDeferral && error instanceof FireAdmissionDeferred) {
            const deferred = JSON.stringify({
              ...proposal,
              reason: error.reason,
              wip: error.details,
            });
            if (
              await dal.transitionPendingFireAction?.(
                journalRow.id,
                journalRow.proposal_json,
                'deferred',
                deferred
              )
            ) {
              journalRow.outcome = 'deferred';
              journalRow.proposal_json = deferred;
              result.deferred += 1;
            }
            unconfirmedFireReservations -= 1;
            continue;
          }
          // Release only owned capacity without committed permission. A lost
          // authorization result remains charged and pending.
          try {
            await fireBudget.releaseAutomaticFire(reservation);
          } catch {
            // Storage uncertainty must not turn pending custody into retryable failure.
            log.warn({ journalId: journalRow.id }, 'taskmaster.fire_release_unknown');
          }
          await retainFireHold(journalRow, dal, 'admission-uncertain');
          log.warn({ journalId: journalRow.id }, 'taskmaster.fire_admission_unknown');
          continue;
        }
      } else {
        dispatchSubjectKey = dispatchSubjectKeyForThreadRef(proposal.threadRef, nowMs);
        let dispatched: Awaited<ReturnType<typeof createTask>>;
        try {
          dispatched = await createTask(
            { kind: 'system', sender: 'taskmaster' },
            {
              correlation_id: `tm-${journalRow.id}`,
              idempotency_key: proposal.idempotencyKey,
              task_type: 'agent_message',
              recipient: proposal.type === 'digest' ? 'duty-officer' : proposal.recipient,
              body: proposal.body,
              // Same-subject grouping + unconditional per-verb repeat reason
              // (M-155 WO 3): see TM_REPEAT_REASON_BY_TYPE for why unconditional.
              subject_key: dispatchSubjectKey,
              repeat_reason: TM_REPEAT_REASON_BY_TYPE[proposal.type],
              // WO-HARNESS-XO-MAILBOX-LIFECYCLE-01: nudges collapse in the
              // recipient's mailbox (cooldown, then supersede). Other verbs
              // keep their own dedupe and are not collapsed here.
              collapse_repeats: proposal.type === 'nudge',
            }
          );
        } catch (sendError) {
          // Dispatch refused the send itself (validator, recipient, repeat
          // check). Marked so the catch below fails it LOUD, not silently.
          dispatchSendRejected = true;
          throw sendError;
        }
        // A suppressed nudge returns the existing open row for the subject; that
        // row already carries its own expectation. Supervising it again under
        // this journal's correlation id would only chase a reply that cannot
        // arrive and end EXHAUSTED, so the skip is logged and nothing is added.
        const suppressedNudge =
          proposal.type === 'nudge' &&
          typeof dispatched.idempotency_key === 'string' &&
          dispatched.idempotency_key !== proposal.idempotencyKey;
        if (suppressedNudge) {
          log.info(
            { journalId: journalRow.id, existingId: dispatched.id, threadRef: proposal.threadRef },
            'taskmaster.nudge_repeat_suppressed'
          );
        }
        const registerExpectation = suppressedNudge
          ? undefined
          : (dal.registerExpectation ?? (!deps.db ? taskmasterDb.registerExpectation : undefined));
        await registerExpectation?.({
          // Deterministic identity -- see the cascade branch above.
          action_ref: journalRow.id,
          dispatch_ref: dispatched.id,
          recipient: proposal.recipient,
          evidence_json: JSON.stringify({
            kind: 'dispatch_reply_exists',
            correlation_id: `tm-${journalRow.id}`,
            classification: 'succeeded',
          }),
          due_at: new Date(nowMs + PROOF_DEADLINE_MS).toISOString(),
          // blocker_report uses give_up / 0 retries: a redispatch would make a
          // second duty-officer row and a second XO relay; the next 72h report
          // is its retry. digest escalates; everything else redispatches.
          on_absence:
            proposal.type === 'digest'
              ? 'escalate'
              : proposal.type === 'blocker_report'
                ? 'give_up'
                : 'redispatch',
          max_retries: proposal.type === 'blocker_report' ? 0 : 2,
        });
        await dal.updateActionOutcome(journalRow.id, 'sent', escalationSentJson);
      }
      journalRow.outcome = 'sent';
      if (escalationSentJson !== undefined) journalRow.proposal_json = escalationSentJson;
      if (proposal.type === 'escalate_p0') escalateP0Rows.push(journalRow);
      touchedThisTick.add(proposal.threadRef);
      result.effects += 1;
      if (proposal.type === 'blocker_report') blockerReportsThisTick += 1;
      // Mark the consumed remediation candidate so a later tick does not re-read
      // it. Best-effort and isolated: a consume failure is logged but must not
      // turn a successful send into a 'failed' outcome (the tm_journal 'sent' row
      // under this proposal's idempotency key already prevents a second send).
      if (proposal.remediationCandidateId) {
        try {
          await consumeRemediationCandidate(proposal.remediationCandidateId);
        } catch (consumeError) {
          log.warn(
            { err: consumeError as Error, messageId: proposal.remediationCandidateId },
            'taskmaster.remediation_candidate_consume_failed'
          );
        }
      }
      log.info(
        {
          actionType: proposal.type,
          threadRef: proposal.threadRef,
          idempotencyKey: proposal.idempotencyKey,
        },
        'taskmaster.effect_sent'
      );
    } catch (error) {
      // Record WHY: the reason was only logged before, so the 5,319 failed
      // rows of 2026-11-01 had no recoverable cause in the journal.
      const failureReason = (error instanceof Error ? error.message : String(error)).slice(0, 200);
      // A rejected Dispatch send records its reason for EVERY verb (fence 281:
      // never silent), in the same proposal_json.failure field the 2026-11-01
      // taskmaster_github_token_missing rows used.
      // An escalate_p0 failure records WHEN it was attempted: an in-place retry
      // keeps the row's created_at, and the failed backoff must restart from
      // the latest attempt (escalation-dedupe.ts latestAttemptIso).
      const attemptStamp =
        proposal.type === 'escalate_p0' ? { last_attempt_at: new Date(nowMs).toISOString() } : {};
      const failedProposalJson = dispatchSendRejected
        ? JSON.stringify({
            ...proposal,
            failure: failureReason,
            failure_stage: 'dispatch_send',
            subject_key: dispatchSubjectKey,
            ...attemptStamp,
          })
        : proposal.type === 'escalate_p0'
          ? JSON.stringify({ ...proposal, failure: failureReason, ...attemptStamp })
          : undefined;
      await dal.updateActionOutcome(journalRow.id, 'failed', failedProposalJson);
      journalRow.outcome = 'failed';
      if (proposal.type === 'escalate_p0' && failedProposalJson !== undefined) {
        journalRow.proposal_json = failedProposalJson;
      }
      if (proposal.type === 'escalate_p0') escalateP0Rows.push(journalRow);
      tickFailures += 1;
      log.error({ err: error as Error, threadRef: proposal.threadRef }, 'taskmaster.effect_failed');
      if (dispatchSendRejected) {
        await reportRejectedSend(deps, dal, nowMs, {
          actionType: proposal.type,
          threadRef: canonicalProposalRef,
          subjectKey: dispatchSubjectKey,
          idempotencyKey: proposal.idempotencyKey,
          journalId: journalRow.id,
          failure: failureReason,
        });
      }
    }
  }

  // Report how many effects a pause withheld this tick. result.parked is
  // incremented ONLY by the two pause-park sites (site 1 at tick-start scope,
  // site 2 at the mid-tick fresh re-check), so it is the exact withheld count.
  // Gate on result.parked (not the tick-start `control`) so a pause that lands
  // mid-tick -- where `control` was still RUNNING at tick start -- is still
  // logged instead of going dark.
  if (result.parked > 0) {
    log.info(
      { withheld: result.parked, pauseState: control.pause_state, epoch },
      'taskmaster.tick_paused_withheld'
    );
  }

  result.failed = tickFailures;
  result.successful = tickFailures === 0;
  // bdc-xo#7195: the heartbeat is liveness, not success. A tick that reaches
  // this line ran to completion, so it records the heartbeat even when an
  // effect or grade failed; failures are reported separately (result.failed,
  // surfaced as last_tick_failures on GET /api/taskmaster/status). A tick that
  // throws never gets here and leaves the heartbeat stale. The clock is sampled
  // here (R1-F5), so the timestamps report completion, not the tick's start.
  recordTickHeartbeat(state.deadman, now().getTime(), result.successful);
  return result;
}

// ---------------------------------------------------------------------------
// Scheduler singleton (skeleton cloned from the provider-wait scheduler in
// packages/server/src/routes/api.ts).
// ---------------------------------------------------------------------------

export interface TaskmasterRuntime {
  state: TaskmasterState;
  intervalMs: number;
  ownerId: string;
  lastTickResult: TickResult | null;
}

let taskmasterTimer: ReturnType<typeof setInterval> | undefined;
let taskmasterRuntime: TaskmasterRuntime | undefined;

export function stopTaskmaster(): void {
  if (taskmasterTimer) clearInterval(taskmasterTimer);
  taskmasterTimer = undefined;
  taskmasterRuntime = undefined;
}

export function getTaskmasterRuntime(): TaskmasterRuntime | undefined {
  return taskmasterRuntime;
}

export function getTickHealth(nowMs: number = Date.now()): TickHealth {
  if (!taskmasterRuntime) return 'not_running';
  return tickHealth(taskmasterRuntime.state.deadman, nowMs);
}

/**
 * Parse TASKMASTER_INTERVAL_MS: integer > 0 enables the loop at that
 * interval; 0 is KILLED (no tick); anything else falls back to 60000.
 */
export function resolveTaskmasterIntervalMs(raw: string | undefined): number {
  const parsed = Number.parseInt(raw ?? '', 10);
  if (Number.isInteger(parsed) && parsed >= 0) return parsed;
  return 60_000;
}

export function resolveFireVerbEnabled(
  raw: string | undefined = process.env.TASKMASTER_FIRE_VERB_ENABLED
): boolean {
  return raw?.trim().toLowerCase() === 'true' || raw?.trim() === '1';
}

/**
 * Resolve whether blocker_report is enabled this tick
 * (WO-HARNESS-TASKMASTER-BLOCKER-REPORT-TO-DO-01). Explicit 'false'/'0' off,
 * 'true'/'1' on; unset follows the Duty Officer clock, which in this process is
 * the only consumer of recipient 'duty-officer' -- a report with no consumer is
 * a dead letter, so if the clock is off the verb is off by default.
 */
export function resolveBlockerReportEnabled(
  raw: string | undefined = process.env.TASKMASTER_BLOCKER_REPORT,
  clockEnabled: boolean = dutyOfficerClockEnabled()
): boolean {
  const normalized = raw?.trim().toLowerCase();
  if (normalized === 'false' || normalized === '0') return false;
  if (normalized === 'true' || normalized === '1') return true;
  return clockEnabled;
}

/**
 * Release retained shared WO claims (WO-HARNESS-T3-COMMAND-CONSUMER-01, claim
 * release (c)) once per tick, before any fire. A cascade that exits with a live
 * run, or a frontier tier that is later rejected, retains its claim; this is the
 * production path that frees it when every run is terminal. Never throws.
 */
export async function reconcileTaskmasterWoClaims(deps: TaskmasterDeps = {}): Promise<string[]> {
  try {
    const released = await (
      deps.reconcileWoClaims ?? ((): Promise<string[]> => reconcileRetainedWoClaims())
    )();
    if (released.length > 0) log.info({ released }, 'taskmaster.wo_claims_released');
    return released;
  } catch (error) {
    log.warn(
      { cause: (error as Error).message?.slice(0, 200) },
      'taskmaster.wo_claim_reconcile_failed'
    );
    return [];
  }
}

/**
 * Start the taskmaster loop. Module-scope singleton: subsequent calls are
 * no-ops while a timer exists. TASKMASTER_INTERVAL_MS=0 disables (KILLED).
 */
export function startTaskmaster(ownerIdSuffix: string, deps: TaskmasterDeps = {}): void {
  if (taskmasterTimer !== undefined) return;
  const intervalMs = resolveTaskmasterIntervalMs(process.env.TASKMASTER_INTERVAL_MS);
  if (intervalMs === 0) {
    log.info({}, 'taskmaster.disabled_by_interval_env');
    return;
  }
  const state = createTaskmasterState(intervalMs);
  taskmasterRuntime = {
    state,
    intervalMs,
    ownerId: `taskmaster:${ownerIdSuffix}`,
    lastTickResult: null,
  };
  let inFlight = false;
  const runTick = async (): Promise<void> => {
    if (inFlight) return;
    inFlight = true;
    try {
      await reconcileTaskmasterWoClaims(deps);
      const tickResult = await tick(state, deps);
      if (taskmasterRuntime) taskmasterRuntime.lastTickResult = tickResult;
      if (tickResult.effects > 0 || tickResult.rejected > 0) {
        log.info(tickResult, 'taskmaster.tick_completed');
      }
    } catch (error) {
      log.error({ err: error as Error }, 'taskmaster.tick_failed');
    } finally {
      inFlight = false;
    }
  };
  taskmasterTimer = setInterval(() => void runTick(), intervalMs);
  taskmasterTimer.unref?.();
  void runTick();
}
