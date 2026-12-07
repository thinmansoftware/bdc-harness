/**
 * types.ts -- Smart Cauldron v1.0 core type definitions.
 *
 * Per-run escalation cascade: fires WOs on cheapest tier first, climbs on gate-fail.
 * WO: WO-HARNESS-SMART-CAULDRON-V1-PER-RUN-CASCADE-01
 */

import type { GateMisfire } from './gate-misfire.js';
import type { EntrySelection } from './headroom.js';
import type { CodexOnlyDispatchBinding } from '../../workflows/src/reliability/dispatch-binding.js';

export type TierName = string; // e.g. "zero", "qwen", "codex", "claude", "frontier"

export type TierOutcome =
  | 'running' // attempt intent persisted before the workflow lane is fired
  | 'won' // gate passed -- cascade stops
  | 'gate-failed' // ran, built, gate failed -- climb
  | 'environment-unavailable' // declared test capability absent -- blocked, no climb
  | 'infra-error' // auth/transport failure -- alert, do not count as "too hard"
  | 'progress-timeout' // poll watchdog kill -- run never reached terminal; climb like gate-failed
  | 'cancelled' // externally cancelled; stop, do not climb
  | 'gate-misfire' // harness gate misfire; stop on this tier, do not climb
  | 'refused'; // already-satisfied guard refused to fire this attempt; distinct from won (bdc-xo#2140)

export interface LadderTier {
  name: TierName;
  workflowName: string; // e.g. "bdc-feature-development-codex"
  isFrontier: boolean; // true = top rung; gate-fail here = BLOCKED
  costPerRunUsd: number | null; // null = unknown; populated from run metadata post-hoc
}

export interface ConductorRuleset {
  defaultEntry: TierName;
  rules: {
    match: { woClass?: string; tags?: string[] };
    entry: TierName;
  }[];
}

export interface CascadeAttempt {
  sourceEventId: string;
  sourceEventAt: string;
  tier: TierName;
  workflowName: string;
  runId: string | null;
  outcome: TierOutcome;
  gateFailReason: string | null; // which condition failed (terminal/validator/pr)
  infraErrorReason: string | null; // HTTP status + message on infra-error
  servedModelId: string | null; // from run metadata when available
  /** Last node_completed / node_failed model triple per step, when the poll supplied one. */
  nodeModels?: Record<
    string,
    { provider: string | null; declared: string | null; served: string | null }
  >;
  costUsd: number | null;
  startedAt: string;
  completedAt: string | null;
}

export type CascadeStatus =
  | 'planned' // dry-run selection only; no provider or workflow was fired
  | 'running' // durable cascade record exists and an attempt may be in flight
  | 'won' // a tier passed the gate
  | 'blocked' // all tiers exhausted without a frontier (defensive; should not happen)
  | 'spec-repair' // frontier (fable) tier gate-failed -> SPEC-REPAIR escalation, not a dead end
  | 'recovery-delegated' // an explicitly injected fenced supervisor accepted recovery ownership
  | 'infra-alert' // infra-error on a tier (escalate/alert, not climb silently)
  | 'pending-frontier-approval' // auto-climb reached a premium tier; paused for operator approval, not fired
  | 'frontier-rejected' // operator rejected the premium-tier climb; terminated as needs-human, no fire
  | 'frontier-approved' // operator approved the premium climb; original record handed off to the resumed cascade (resumeCascadeId)
  | 'cancelled' // an attempt was externally cancelled; cascade stopped
  | 'gate-misfire' // harness gate misfire; stopped on this tier with one notice, no climb
  | 'refused'; // the already-satisfied guard refused to fire (WO already has a landed PR); attempts stays 0. Distinct from 'won': no tier ran, no gate passed --
// a refusal is not a win and must never be reported as one (bdc-xo#2140).

/**
 * FrontierApprovalPacket -- the preserved escalation packet stored when an
 * AUTOMATIC climb reaches a premium tier (default ['frontier']) and the cascade
 * pauses instead of firing (WO-HARNESS-FRONTIER-CLIMB-APPROVAL-GATE-01).
 *
 * "then dont waste my usage if it will fail" (John, 2026-08-18): the premium
 * (fable) tier is never auto-fired on an unattended escalation. The packet
 * carries everything the frontier fire WOULD have used so an operator approve
 * can resume it exactly where it paused, or a reject can terminate it cleanly.
 *
 * SECRET BOUNDARY: the operator token is NEVER persisted here (matches the
 * cascade/cli secret boundary). The resume endpoint re-supplies the token.
 */
export interface FrontierApprovalPacket {
  /** Preserve the dispatch-time canonical source constraint across approval. */
  expectedSpec?: import('@archon/core/workflows/work-order-source').ExpectedSpecIdentity;
  /** The premium tier the cascade would have fired next (e.g. 'frontier'). */
  tierName: TierName;
  /** The workflow lane bound to that premium tier (e.g. 'bdc-feature-development-fable'). */
  workflowName: string;
  /** Informed-climb context the frontier fire would have carried (may be null). */
  priorContext: string | null;
  /** Frozen codebase authority for the resumed fire. */
  project: string | null;
  woId: string;
  woClass: string | null;
  tags: string[];
  /** Archon API base URL captured at pause time (re-used verbatim on resume). */
  apiBaseUrl: string;
  /** When the cascade paused at the premium boundary. */
  pausedAt: string;
  /** When the single operator notice was emitted (null if notification failed). */
  notifiedAt: string | null;
  /** Set once the pause is resolved: 'approved' fires, 'rejected' terminates. */
  resolution: 'approved' | 'rejected' | null;
  /** When the resolution was applied. */
  resolvedAt: string | null;
  /** cascadeId of the NEW cascade launched by an approve (back-reference). */
  resumeCascadeId: string | null;
  /** Operator-supplied reason on a reject (null otherwise). */
  rejectReason: string | null;
}

export interface CascadeRunRecord {
  /** Permission provenance for automatic Taskmaster fires; absent for manual/legacy runs. */
  automaticFireAdmission?: import('@archon/core/db/taskmaster').AutomaticFireProvenance;
  cascadeId: string; // randomUUID
  woId: string;
  project: string | null; // frozen codebase authority; null only for dry-run plans
  request: {
    woClass: string | null;
    tags: string[];
    entryOverride: TierName | null;
    dryRun: boolean;
    /** Omitted on legacy requests to preserve replay identity. */
    codexOnly?: true;
    /** Full comparison identity; its version discriminates restricted protocol replays. */
    dispatchBinding?: CodexOnlyDispatchBinding;
  };
  createdAt: string;
  status: CascadeStatus;
  winningTier: TierName | null;
  attempts: CascadeAttempt[];
  totalCostUsd: number | null;
  telemetry: {
    entryTier: TierName;
    climbed: boolean;
    climbCount: number;
    wonCheap: boolean; // true if entry tier won without climbing
  };
  /**
   * Seat-headroom entry decision. Present only when the cascade was given a
   * seatUsage reader. Absent when that dependency was not supplied.
   */
  entrySelection?: EntrySelection;
  /**
   * Populated ONLY when the frontier (fable) tier gate-failed and the cascade
   * emitted a SPEC-REPAIR escalation (status === 'spec-repair'). Doctrine
   * 2026-07-02 (John): Fable is the last escalation before failure -- a WO must
   * never terminally fail. `posted` is true when the WO's GitHub issue received
   * the SPEC-REPAIR comment + status:blocked label; false when no issue resolved
   * and the escalate/alert fallback carried the same text instead.
   */
  specRepair?: {
    issueRepo: string | null;
    issueNumber: number | null;
    posted: boolean;
    whatMustChange: string;
    evidence: string;
  };
  /**
   * Populated ONLY when status === 'refused': the already-satisfied guard
   * declined to fire because the WO already has a landed PR (bdc-xo#2140).
   * Distinguishes a genuine refusal from a won cascade -- attempts stays 0
   * and no tier ever ran.
   */
  refusalReason?:
    | {
        reason: 'already-satisfied';
        prNumber: number;
        prState: string;
        prUrl: string;
        checkedAtTier: TierName | null;
      }
    | {
        /**
         * The Cauldron-for-code switch (CAULDRON_FOR_CODE) is off and this WO
         * classifies as code (bdc-xo#7161). Nothing was fired.
         */
        reason: 'cauldron-for-code-off';
        switchName: 'CAULDRON_FOR_CODE';
        /** Each source that named a class, as `<source>:<class>`; empty = unknown. */
        classSources: string[];
      };
  /**
   * Populated ONLY when status === 'gate-misfire': a harness-side gate misfire
   * ended the cascade on this tier. No climb and no SPEC-REPAIR.
   */
  gateMisfire?: GateMisfire & {
    runId: string | null;
    tier: TierName;
  };
  /**
   * Populated ONLY when the cascade stopped on a conflict-only gate verdict
   * (blockedReason 'conflict_only' or 'conflict_resolved_by_update'): what the conductor did instead
   * of climbing. See conflict-only.ts.
   */
  conflictOnly?: {
    outcome: 'updated' | 'conflict_only';
    runId: string | null;
    tier: TierName;
    prUrl: string;
    headSha: string | null;
    baseRef: string | null;
    updateStatus: number | null;
    files: string[];
    commented: boolean;
    alreadyRecorded: boolean;
    note: string;
  };
  /**
   * Populated when the cascade stopped blocked for a teardown/checkout reason
   * (WO-HARNESS-REPAIR-HOLDER-TEARDOWN-01): 'checkout_failed_no_climb' or
   * 'teardown_unconfirmed'; or when a cascade whose entry tier has a
   * maxClimbsByEntry limit reached that limit and stopped instead of firing
   * another rung (WO-HARNESS-ZERO-TIER-FENCES-AND-FLOOR-01 fence 3):
   * 'climb_limit_reached'.
   */
  blockedReason?:
    | 'checkout_failed_no_climb'
    | 'teardown_unconfirmed'
    | 'climb_limit_reached'
    | 'environment_unavailable'
    | 'conflict_only' // completed run, PR opened, the only failing condition is a merge conflict: no climb
    | 'conflict_resolved_by_update'; // the same, and the branch update merged the base cleanly: no climb
  supervisorRecovery?: {
    ownerId: string;
    fencingToken: number;
    evidenceRefs: string[];
  };
  /**
   * Populated ONLY when an automatic climb reached a premium tier and the
   * cascade paused (status === 'pending-frontier-approval') or the pause was
   * resolved (status resolves via approve/reject). Carries the preserved
   * escalation packet so an operator can approve (resume + fire) or reject
   * (terminate as needs-human) later. See FrontierApprovalPacket.
   */
  frontierApproval?: FrontierApprovalPacket;
  providerBoundary?: {
    reason: 'codex-only-capacity';
    nextTier: TierName | null;
    sourceEventId: string;
    sourceEventAt: string;
    cancellation?: {
      runId: string;
      attempted: true;
      result: 'acknowledged' | 'failed';
      errorClass: string | null;
      runStopVerified: false;
    };
  };
  /**
   * Other OPEN WO PRs passed over when a climb selected the newest one.
   * Absent when the climb had zero or one open PR, or no climb repair decision.
   */
  repairTargetAlternates?: readonly { number: number; headRefName: string }[];
}

export interface GateVerdict {
  pass: boolean;
  reason: string; // human-readable -- which condition failed
  cancelled: boolean; // run was externally cancelled -- stop the cascade, never a win, never a climb
  validatorVerdict: 'satisfied' | 'needs_revision' | 'unknown';
  prOpened: boolean;
  prMergeable: boolean | null;
  terminalStatus: string;
  /**
   * True ONLY when the run completed, a PR was opened, the validator did not say needs_revision and
   * the one failing condition is that the PR cannot be merged (WO-HARNESS-CONFLICT-ONLY-GATE-NO-TIER-
   * CLIMB-01). Such a verdict never climbs. Absent otherwise, so existing verdict shapes are unchanged.
   */
  conflictOnly?: boolean;
}

/**
 * FireResult: runId is null on infra-error or while run discovery is pending.
 * conversationId is supplied by the atomic conversation response and remains
 * null when dispatch never created a conversation.
 */
export interface FireResult {
  ok: boolean;
  runId: string | null; // resolved via discovery poll; null only on infra-error
  conversationId: string | null; // server-issued parent platform conversation id
  infraError: string | null; // set when HTTP != 200 or discovery times out
}

export interface PollResult {
  runId: string;
  /** Includes 'escalated' (WO-HARNESS-ESCALATED-RUN-STATUS-01) as a terminal non-success. */
  terminalStatus: 'completed' | 'failed' | 'escalated' | 'cancelled';
  validatorVerdict: 'satisfied' | 'needs_revision' | 'unknown';
  prUrl: string | null;
  prMergeable: boolean | null;
  /**
   * Head SHA this run pushed, when read from run metadata (`head_sha` or
   * `pushed_head_sha`), a `pushed_head=<40 hex>` event line, or the standard
   * commit-and-push origin verification receipt. Null when absent.
   */
  runPushedHeadSha?: string | null;
  /**
   * Head SHA of the single open WO PR that matches `runPushedHeadSha`.
   * Null unless exactly one open WO PR carries that SHA.
   */
  openWoPrHeadSha?: string | null;
  servedModelId: string | null;
  /** Last node_completed / node_failed model triple per step. */
  nodeModels?: Record<
    string,
    { provider: string | null; declared: string | null; served: string | null }
  >;
  rawMetadata: Record<string, unknown>;
}
