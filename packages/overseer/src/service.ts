import { readRepairHolderRefusal, assertRepairHolderSource } from './repair-holder-refusal';
import { createLogger } from '@archon/paths';
import { createAuthenticatedMessage } from '@archon/core/db/dispatch';
import {
  claimOverseerVerdict,
  claimVerdictForMergeExecution,
  deferVerdictClaimForMergeExecution,
  finalizeOverseerVerdict,
  getOverseerWatchRunById,
  getVerdictByRunHead,
  insertOverseerAction,
  listActiveRunUserMessages,
  listOriginatingRunCandidates,
  getWorkflowRunUserMessage,
  listRunEventsForOverseer,
  listRunsForOverseerWatch,
  listUnactionedFlagMergeReadyVerdicts,
  promoteObserveOrHealthyVerdict,
  promoteObserveOrHealthyVerdictWithReceipt,
  recordVerdictMergeOutcome,
  releaseOverseerMergeSlot,
  releaseVerdictClaimForMergeExecution,
  reserveOverseerMergeSlot,
  getEarliestOverseerMergeSlotReservation,
} from '@archon/core/db/overseer';
import { hasActiveRunForWo } from './active-run-guard';
import { findOriginatingRunForPullRequest } from './originating-run-lookup';
import { createMergedSiblingFinder, createOriginatingWoResolver } from './sibling-wo-id';
import type { OriginatingRun } from './originating-run-lookup';
import { handleRecordJudgeFirst } from './judge-first-pipeline';
import type { OverseerVerdictStoreDeps } from './types.ts';
import { runAuthorizedEscalation } from './authorized-escalation';
import { runEscalation } from './escalate';
import {
  createDefaultOperatorCardChannels,
  runDueOperatorCardDeliveries,
  type OperatorCardChannel,
} from './escalation-delivery';
import { permitFromMetadata } from './permit';
import { runReconcileOnce } from './reconcile';
import { watchLoop } from './watch';
import type { WatchRecovery } from './watch';
import type {
  DeterministicMergeHandoff,
  GitHubClientDeps,
  OverseerActionsDeps,
  OverseerRunStoreDeps,
  PullRequestEvidence,
  WatchedRunRecord,
} from './types.ts';
// M-42 Slice 8: surface integrated action modules (default-off; no live authority).
// Child action internals remain owned by S4-S7; this only registers the module surface.
import { assessRepairRefireCandidate } from './actions/repair-refire';
import { assessBranchRefreshCandidate } from './actions/refresh-rebase';
import { assessLifecycleCandidate } from './actions/lifecycle';
import { assessQualifiedMerge } from './actions/merge-ready';
import { assertOverseerDefaultOff } from './integration-scenarios';
import { createRealGitHubClientDeps, createRealOctokitClient } from './adapters/github-real-deps';
import {
  createGitHubMergedSource,
  createStrayBranchReader,
  runPostMergeStraySweepOnce,
  type GitHubMergedListOctokitLike,
  type StrayBranchOctokitLike,
} from './post-merge-stray-sweep';
import { resolveDiscoveryRepos } from './merge-candidate-discovery';
import { resolveMergeRepoPolicy } from './merge-repo-policy';
import { runMergeExecutionBridgeOnce } from './merge-execution-bridge';
import { readWoSpecForMergeHold } from './merge-hold';

/**
 * Integrated S4-S7 assessment surface for Slice 8 wiring.
 * All capabilities remain default-off; these references prove modules load.
 */
export const SLICE8_INTEGRATED_ASSESSORS = Object.freeze({
  repair_refire: assessRepairRefireCandidate,
  refresh_rebase: assessBranchRefreshCandidate,
  lifecycle: assessLifecycleCandidate,
  merge: assessQualifiedMerge,
  assert_default_off: assertOverseerDefaultOff,
});

const log = createLogger('overseer/service');

/**
 * Resolved adapter kind for the watcher. Distinct from env-intent: reflects the
 * adapter that was actually wired when the service started.
 */
export type OverseerWiredAdapterKind = 'fake' | 'real' | 'none';
export type MergeReadyCoordinator = (record: WatchedRunRecord) => Promise<unknown>;

export interface OverseerServiceOptions {
  recovery?: WatchRecovery;
  once?: boolean;
  enabled?: boolean;
  dryRun?: boolean;
  mergeCoordinator?: MergeReadyCoordinator;
  /**
   * Replay handoff. Tests inject this directly. When the property is omitted,
   * the service binds mergeBridgeRun only when mergeBridgeEnabled is true.
   * An explicit undefined fails closed and is never replaced with
   * mergeCoordinator.
   */
  deterministicMergeHandoff?: DeterministicMergeHandoff;
  intervalMs?: number;
  signal?: AbortSignal;
  /**
   * When set, the service uses this adapter kind instead of calling createDefaultDeps().
   * Allows the caller (overseer-runtime) to pass fake deps without duplicating logic.
   */
  adapterKind?: OverseerWiredAdapterKind;
  deps?: OverseerRunStoreDeps & OverseerActionsDeps & GitHubClientDeps;
  deliveryEnabled?: boolean;
  deliveryIntervalMs?: number;
  deliveryOwner?: string;
  deliveryChannels?: OperatorCardChannel[];
  deliveryDrain?: () => Promise<unknown>;
  reconcileIntervalMs?: number;
  reconcileRun?: () => Promise<unknown>;
  mergeBridgeIntervalMs?: number;
  /**
   * Merge-execution bridge tick. The scheduler uses it when mergeBridgeEnabled
   * is set. When deterministicMergeHandoff is omitted, replay handoff binds
   * this runner only when mergeBridgeEnabled is exactly true.
   */
  mergeBridgeRun?: () => Promise<unknown>;
  reconcilePromotionComments?: () => Promise<void>;
  mergeBridgeEnabled?: boolean;
  /** Keep automatic merge consumers stopped while review and verdict recording continue. */
  automaticMergePaused?: boolean;
  /**
   * Post-merge stray-push sweep (rule (d) of WO-HARNESS-MERGE-OWNER-REWORKING-GUARD-01).
   * Off unless this is true or OVERSEER_POST_MERGE_SWEEP is 1/true/yes. Hourly by default.
   */
  postMergeSweepEnabled?: boolean;
  postMergeSweepIntervalMs?: number;
  postMergeSweepRun?: () => Promise<unknown>;
  /** Test seam: the GitHub client the default sweep uses (pulls.list and git.getRef). */
  postMergeSweepOctokit?: GitHubMergedListOctokitLike & StrayBranchOctokitLike;
  /** Tests inject a spy for the delivery isolation line; defaults to the module logger. */
  logger?: { error?(obj: Record<string, unknown>, msg: string): void };
}

export async function runOperatorCardDeliveryScheduler(input: {
  signal?: AbortSignal;
  intervalMs?: number;
  owner: string;
  once?: boolean;
  drain?: () => Promise<unknown>;
  channels?: OperatorCardChannel[];
  /** Tests inject a spy; defaults to the module logger. */
  logger?: { error?(obj: Record<string, unknown>, msg: string): void };
}): Promise<void> {
  const drain =
    input.drain ??
    ((): Promise<unknown> =>
      runDueOperatorCardDeliveries({
        channels: input.channels ?? createDefaultOperatorCardChannels(),
        owner: input.owner,
      }));
  for (;;) {
    if (input.signal?.aborted) return;
    // Isolated like the reconcile and merge-bridge schedulers. On 2026-11-04 a
    // SQLITE_BUSY thrown here went uncaught through abortOnFailure and stopped
    // the watcher and merge bridge with it, for an hour, with nothing to restart them.
    try {
      await drain();
    } catch (error) {
      const customLogger = input.logger;
      const emit = (obj: Record<string, unknown>, msg: string): void => {
        if (customLogger?.error) customLogger.error(obj, msg);
        else log.error(obj, msg);
      };
      emit({ err: error as Error }, 'overseer.delivery.iteration_failed_isolated');
    }
    if (input.once || input.signal?.aborted) return;
    await waitForDeliveryInterval(input.intervalMs ?? 30_000, input.signal);
  }
}

export async function runReconcileScheduler(input: {
  signal?: AbortSignal;
  intervalMs?: number;
  once?: boolean;
  reconcile?: () => Promise<unknown>;
}): Promise<void> {
  const reconcile = input.reconcile ?? ((): Promise<unknown> => runReconcileOnce());
  for (;;) {
    if (input.signal?.aborted) return;
    try {
      await reconcile();
    } catch (error) {
      log.error({ err: error as Error }, 'overseer.reconcile.iteration_failed_isolated');
    }
    if (input.once || input.signal?.aborted) return;
    await waitForDeliveryInterval(input.intervalMs ?? 120_000, input.signal);
  }
}

export async function runMergeBridgeScheduler(input: {
  signal?: AbortSignal;
  intervalMs?: number;
  once?: boolean;
  run: () => Promise<unknown>;
  reconcilePromotionComments?: () => Promise<void>;
}): Promise<void> {
  for (;;) {
    if (input.signal?.aborted) return;
    try {
      await input.run();
    } catch (error) {
      log.error({ err: error as Error }, 'overseer.merge_bridge.iteration_failed_isolated');
    }
    if (!input.signal?.aborted) {
      try {
        await input.reconcilePromotionComments?.();
      } catch (error) {
        log.warn(
          { errorName: (error as Error).name },
          'overseer.m09_promotion_reconcile_unavailable'
        );
      }
    }
    if (input.once || input.signal?.aborted) return;
    await waitForDeliveryInterval(input.intervalMs ?? 30_000, input.signal);
  }
}

async function waitForDeliveryInterval(milliseconds: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return;
  await new Promise<void>(resolve => {
    let settled = false;
    const finish = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', finish);
      resolve();
    };
    const timer = setTimeout(finish, milliseconds);
    signal?.addEventListener('abort', finish, { once: true });
    if (signal?.aborted) finish();
  });
}

function envEnabled(value: string | undefined): boolean {
  return value === '1' || value === 'true' || value === 'yes';
}

/**
 * Judge-first feature flag (M-99, OVERSEER_JUDGE_FIRST). Default OFF: with the
 * flag unset the v1 classifier-decided path below runs byte-identically.
 */
export function judgeFirstEnabled(): boolean {
  return envEnabled(process.env.OVERSEER_JUDGE_FIRST);
}

/**
 * Emergency stop (M-94 control surface): halts ALL record handling -- judging
 * and actions alike -- while leaving the watch loop alive so recovery is a
 * single env flip, not a restart.
 */
export function emergencyStopEngaged(): boolean {
  return envEnabled(process.env.OVERSEER_EMERGENCY_STOP);
}

const defaultVerdictStore: OverseerVerdictStoreDeps = {
  claimVerdict: claimOverseerVerdict,
  finalizeVerdict: finalizeOverseerVerdict,
  getVerdictByRunHead,
  promoteObserveOrHealthyVerdict,
  promoteObserveOrHealthyVerdictWithReceipt,
};

/**
 * Dispatch a single watched record to its action (merge / escalate / skip).
 *
 * Exported so wiring tests can drive the REAL merge-vs-skip gate
 * (`record.action === 'merge_ready'`) instead of re-implementing it inline: a
 * test that copies this condition cannot detect drift if the gate here changes.
 */
export async function handleRecord(
  record: WatchedRunRecord,
  deps: OverseerRunStoreDeps & OverseerActionsDeps & GitHubClientDeps,
  dryRun: boolean,
  actor: string,
  mergeCoordinator?: MergeReadyCoordinator,
  deterministicMergeHandoff?: DeterministicMergeHandoff,
  recovery?: WatchRecovery
): Promise<void> {
  if (emergencyStopEngaged()) {
    log.warn({ runId: record.runId }, 'overseer.emergency_stop_engaged');
    return;
  }
  if (!dryRun && recovery) {
    try {
      if (await recovery.handle(record)) return;
    } catch {
      log.error({ runId: record.runId }, 'overseer.recovery_case_read_or_write_failed');
      return;
    }
  }
  if (record.status === 'running' || record.status === 'interrupted') return;
  if (judgeFirstEnabled()) {
    // Per-record isolation. On 2026-07-30 a single verdict-store query error
    // escaped this call, propagated out of watchLoop, and runOverseerService
    // aborted every task -- the watcher stayed dead for 28 hours while runs
    // went terminal unseen. One bad record must never take down the watcher:
    // log it loudly and move to the next record.
    try {
      await handleRecordJudgeFirst(record, deps, {
        dryRun,
        actor,
        mergeCoordinator,
        deterministicMergeHandoff,
        verdictStore: defaultVerdictStore,
      });
    } catch (error) {
      log.error(
        { err: error as Error, runId: record.runId, woId: record.woId },
        'overseer.judge_first.record_failed_isolated'
      );
    }
    return;
  }
  if (record.action === 'success' || record.action === 'ignore') {
    log.info(
      {
        runId: record.runId,
        woId: record.woId,
        action: record.action,
        class: record.errorClass ?? 'none',
        reason: record.reason,
      },
      'overseer.decision_completed'
    );
    // Window drain (5th canary defect, 2026-08-25): with the terminal-action
    // exclusion narrowed (PR #707) and the per-tick evaluation bound (PR #710),
    // a judged run that records NOTHING re-enters the oldest-first window every
    // tick -- the same 25 fossils occupy it forever and newer runs starve
    // (heartbeat: evaluated 25/847, eligible 0, static). A resolved judgment
    // with nothing actionable now writes a terminal watch_closed disposition so
    // the window advances. lookupFailed judgments stay open -- a transient
    // GitHub error must never permanently close a run.
    // Identity-absent runs (no owner/repo -- pre-repo-identity legacy rows)
    // can NEVER resolve: their lookupFailed is permanent, not transient. 102
    // such fossils survived the first drain (2026-08-25, 847 -> 102 -> stall)
    // and re-occupied the bounded window forever. Close them too; a TRANSIENT
    // lookup failure (identity present, API errored) still stays open.
    const identityAbsent = !record.owner || !record.repo;
    // An OPEN PR is a come-back-later state, never a close-now state (11th
    // canary defect, 2026-08-26 -- CANARY-02's run was closed 2 minutes after
    // its PR opened, mid-CI, and never re-examined).
    const prStillOpen = record.prEvidence?.state === 'open';
    if (!prStillOpen && (!record.prEvidence?.lookupFailed || identityAbsent)) {
      try {
        await deps.insertOverseerAction({
          runId: record.runId,
          woId: record.woId,
          class: record.errorClass ?? 'none',
          action: 'watch_closed',
          result: record.reason,
        });
      } catch (error) {
        log.error(
          { err: error as Error, runId: record.runId, woId: record.woId },
          'overseer.watch_closed_write_failed'
        );
      }
    }
    return;
  }

  // Dry-run gates MUTATION only (merge_ready is the sole mutating path today).
  // Escalation is notification/audit, never a repo or production mutation --
  // it must run regardless of dry-run, or the operator is never told Overseer
  // is stuck. Root-caused 2026-07-18: prior code gated escalation here too,
  // which is why zero escalation.json receipts were ever written in production
  // despite Overseer correctly classifying and deciding to escalate every time.
  if (dryRun && record.action === 'merge_ready') {
    log.info(
      {
        runId: record.runId,
        woId: record.woId,
        action: 'dry_run',
        class: record.errorClass ?? 'none',
        reason: record.reason,
        dryRun: true,
      },
      'overseer.decision_dry_run'
    );
    return;
  }

  if (record.action === 'merge_ready') {
    if (!mergeCoordinator) {
      await deps.insertOverseerAction({
        runId: record.runId,
        woId: record.woId,
        class: record.errorClass ?? 'tail_node_false_fail',
        action: 'merge_denied',
        result: 'qualified_merge_coordinator_missing',
      });
      log.info(
        { runId: record.runId, woId: record.woId, action: 'merge_denied' },
        'overseer.merge_ready_coordinator_missing'
      );
      return;
    }
    await mergeCoordinator(record);
    return;
  }

  if (!record.decision || !record.errorClass) {
    log.info(
      {
        runId: record.runId,
        woId: record.woId,
        action: 'skipped',
        class: 'none',
        reason: record.reason,
      },
      'overseer.decision_skipped'
    );
    return;
  }
  if (record.errorClass === 'tail_node_false_fail') {
    throw new Error('operator_card_non_actionable_error_class');
  }

  const escalation = await runAuthorizedEscalation(record.runId, {
    permit: permitFromMetadata(record.metadata),
    actor,
  });
  let operatorCardId: string | null = null;
  const holderRefusal = readRepairHolderRefusal(record.metadata, record.runId);
  if (
    !holderRefusal &&
    /prior_holder_backup_required|resumed_holder_multiple_terminal_runs/.test(
      (typeof record.metadata?.error === 'string' ? record.metadata.error : '') + record.reason
    )
  ) {
    throw new Error('repair_holder_handoff_missing');
  }
  if (holderRefusal) {
    const events = await deps.listRunEvents(record.runId);
    assertRepairHolderSource(
      holderRefusal,
      events.find(event => event.id === holderRefusal.source_event_id)
    );
  }
  if (escalation.accepted && !holderRefusal) {
    if (!record.lastEvent?.id || !record.lastEvent.created_at) {
      throw new Error('operator_card_source_event_identity_missing');
    }
    const card = await runEscalation(
      record.runId,
      record.decision,
      {
        ...(record.decision.escalationContext ?? {}),
        errorClass: record.errorClass,
        woId: record.woId,
        repository: `${record.owner}/${record.repo}`,
        branch: record.headBranch ?? null,
        prUrl: record.prEvidence?.htmlUrl ?? null,
        prNumber: record.prEvidence?.pr?.number ?? null,
        checks: record.prEvidence?.checks ?? {},
        mergeability:
          record.prEvidence?.mergeable === null
            ? 'unknown'
            : String(record.prEvidence?.mergeable ?? 'unknown'),
      },
      {
        sourceEventId: record.lastEvent.id,
        eventType: record.lastEvent.event_type,
        stepName: record.lastEvent.step_name ?? 'unknown',
        eventCreatedAt: record.lastEvent.created_at,
      }
    );
    operatorCardId = card.card_id;
  }
  await deps.insertOverseerAction({
    runId: record.runId,
    woId: record.woId,
    class: record.errorClass,
    action: escalation.accepted ? 'fake_escalation_attempt' : 'escalation_denied',
    result: operatorCardId
      ? `${escalation.reason}:operator_card:${operatorCardId}`
      : escalation.reason,
  });
  log.info(
    {
      runId: record.runId,
      woId: record.woId,
      action: escalation.accepted ? 'fake_escalation_attempt' : 'escalation_denied',
      class: record.errorClass,
      reason: record.reason,
    },
    'overseer.escalation_completed'
  );
}

function githubCanDriveMergeBridge(github: GitHubClientDeps): boolean {
  return (
    typeof github.findPullRequest === 'function' && typeof github.mergePullRequest === 'function'
  );
}

function createMergeExecutionBridgeRun(github: GitHubClientDeps): () => Promise<void> {
  const readSiblingContext = github.readSiblingMergeContext?.bind(github);
  const listMergedFiles = github.listMergedPullRequestFiles?.bind(github);
  const heldPollAfter = new Map<string, number>();
  return (): Promise<void> =>
    runMergeExecutionBridgeOnce({
      github,
      heldPollAfter,
      readRunEvents: listRunEventsForOverseer,
      findOriginatingRun: (input): Promise<OriginatingRun | null> =>
        findOriginatingRunForPullRequest(input, listOriginatingRunCandidates),
      ...(readSiblingContext && listMergedFiles
        ? {
            findMergedSibling: createMergedSiblingFinder({
              readContext: readSiblingContext,
              resolve: createOriginatingWoResolver({
                list: listOriginatingRunCandidates,
                readUserMessage: getWorkflowRunUserMessage,
              }),
              listMergedFiles,
            }),
          }
        : {}),
      ...(github.hasQualifiedReview
        ? {
            hasQualifiedReview: (input): Promise<boolean> =>
              github.hasQualifiedReview?.(input) ?? Promise.resolve(false),
          }
        : {}),
      ...(github.reviewConflictAtHead
        ? {
            reviewConflictAtHead: (
              input
            ): ReturnType<NonNullable<GitHubClientDeps['reviewConflictAtHead']>> =>
              github.reviewConflictAtHead?.(input) ?? Promise.resolve('lookup_failed'),
          }
        : {}),
      store: {
        listUnactionedVerdicts: listUnactionedFlagMergeReadyVerdicts,
        claimVerdict: claimVerdictForMergeExecution,
        releaseVerdictClaim: releaseVerdictClaimForMergeExecution,
        deferVerdictClaim: deferVerdictClaimForMergeExecution,
        getRunById: getOverseerWatchRunById,
        hasActiveRunForWo: (woId: string) => hasActiveRunForWo(woId, listActiveRunUserMessages),
        reserveMergeSlot: reserveOverseerMergeSlot,
        getEarliestMergeSlotReservation: getEarliestOverseerMergeSlotReservation,
        releaseMergeSlot: releaseOverseerMergeSlot,
        recordOutcome: recordVerdictMergeOutcome,
      },
      readWoSpec: readWoSpecForMergeHold,
      // Merge and retry-exhaustion notices to the operator mailbox
      // (WO-HARNESS-MERGE-MANAGER-RECOVERY-01).
      createMessage: createAuthenticatedMessage,
    });
}

const POST_MERGE_SWEEP_INTERVAL_MS = 60 * 60 * 1000;

/** Never throws: a sweep failure is logged and the next tick tries again. */
/**
 * The repositories the sweep covers: every repository in the merge policy plus those in
 * OVERSEER_MERGE_DISCOVERY_REPOS, each once, read through the existing policy helpers.
 */
export function postMergeSweepRepos(
  discoveryRaw: string | undefined = process.env.OVERSEER_MERGE_DISCOVERY_REPOS
): { owner: string; repo: string }[] {
  const seen = new Set<string>();
  const repos: { owner: string; repo: string }[] = [];
  const add = (owner: string, repo: string): void => {
    const key = `${owner}/${repo}`.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    repos.push({ owner, repo });
  };
  for (const key of Object.keys(resolveMergeRepoPolicy())) {
    const slash = key.indexOf('/');
    if (slash > 0 && slash < key.length - 1) add(key.slice(0, slash), key.slice(slash + 1));
  }
  for (const target of resolveDiscoveryRepos(discoveryRaw)) add(target.owner, target.repo);
  return repos;
}

function createPostMergeStraySweepRun(
  injected?: GitHubMergedListOctokitLike & StrayBranchOctokitLike
): (() => Promise<void>) | undefined {
  let octokit: GitHubMergedListOctokitLike & StrayBranchOctokitLike;
  if (injected) {
    octokit = injected;
  } else {
    const real = createRealOctokitClient();
    if (!real.git) {
      log.error({}, 'overseer.post_merge_sweep.bind_failed');
      return undefined;
    }
    octokit = { pulls: real.pulls, git: real.git } as GitHubMergedListOctokitLike &
      StrayBranchOctokitLike;
  }
  const reader = createStrayBranchReader(octokit);
  return async (): Promise<void> => {
    try {
      const result = await runPostMergeStraySweepOnce({
        listCandidates: createGitHubMergedSource(octokit, postMergeSweepRepos()),
        reader,
      });
      log.info(
        {
          examined: result.examined,
          alerted: result.alerted.length,
          alreadyAlerted: result.alreadyAlerted,
          noStray: result.noStray,
          unreadable: result.unreadable,
        },
        'overseer.post_merge_sweep.tick'
      );
    } catch (error) {
      log.error({ err: error as Error }, 'overseer.post_merge_sweep.iteration_failed_isolated');
    }
  };
}

function resolveDeterministicMergeHandoff(
  options: OverseerServiceOptions,
  bridgeRun: (() => Promise<unknown>) | undefined
): DeterministicMergeHandoff | undefined {
  if (Object.prototype.hasOwnProperty.call(options, 'deterministicMergeHandoff')) {
    return options.deterministicMergeHandoff;
  }
  if (options.mergeBridgeEnabled !== true || !bridgeRun) return undefined;
  return { handoff: () => bridgeRun() };
}

export async function runOverseerService(options: OverseerServiceOptions = {}): Promise<void> {
  const enabled = options.enabled ?? envEnabled(process.env.OVERSEER_ENABLED);
  if (!enabled) return;

  const dryRun = options.dryRun ?? envEnabled(process.env.OVERSEER_DRY_RUN);
  const adapterKind = options.adapterKind ?? resolveRequestedAdapterKind();
  if (adapterKind === 'none') {
    throw new Error('overseer_adapter_missing');
  }
  if (adapterKind === 'real' && (!options.deps || !options.mergeCoordinator)) {
    throw new Error('overseer_real_adapter_requires_qualified_coordinator');
  }
  const baseDeps = options.deps ?? resolveDefaultDeps();
  const deps = options.recovery
    ? {
        ...baseDeps,
        listRunsForWatch: (): ReturnType<typeof listRunsForOverseerWatch> =>
          listRunsForOverseerWatch(true),
      }
    : baseDeps;
  const automaticMergePaused = options.automaticMergePaused === true;
  const retainMergeCandidate = async (): Promise<void> => {
    // Keep the candidate available without claiming or consuming queued merge work.
    return undefined;
  };
  const defaultMergeBridgeRun =
    !automaticMergePaused && githubCanDriveMergeBridge(deps)
      ? createMergeExecutionBridgeRun(deps)
      : undefined;
  const mergeBridgeRun = automaticMergePaused
    ? retainMergeCandidate
    : (options.mergeBridgeRun ?? defaultMergeBridgeRun);
  // Replay requires a handoff before it promotes a verdict. A no-op handoff would
  // still change the queued evidence while merge execution is paused.
  const deterministicMergeHandoff = automaticMergePaused
    ? undefined
    : resolveDeterministicMergeHandoff(options, mergeBridgeRun);
  const mergeCoordinator = automaticMergePaused ? retainMergeCandidate : options.mergeCoordinator;
  const coupledAbort = new AbortController();
  const abortFromParent = (): void => {
    coupledAbort.abort();
  };
  options.signal?.addEventListener('abort', abortFromParent, { once: true });
  if (options.signal?.aborted) coupledAbort.abort();
  const watcher = watchLoop(
    deps,
    record =>
      handleRecord(
        record,
        deps,
        dryRun,
        'overseer-service',
        mergeCoordinator,
        deterministicMergeHandoff,
        options.recovery
      ),
    {
      intervalMs: options.intervalMs,
      once: options.once,
      recovery: options.recovery,
      signal: coupledAbort.signal,
    }
  );
  const tasks: Promise<void>[] = [watcher];
  if (options.mergeBridgeEnabled) {
    if (!mergeBridgeRun) {
      log.error({}, 'overseer.merge_bridge.bind_failed');
    } else {
      tasks.push(
        runMergeBridgeScheduler({
          signal: coupledAbort.signal,
          intervalMs: options.mergeBridgeIntervalMs,
          once: options.once,
          run: mergeBridgeRun,
          reconcilePromotionComments: async (): Promise<void> => {
            if (!dryRun && !emergencyStopEngaged()) await options.reconcilePromotionComments?.();
          },
        })
      );
    }
  }
  if (options.postMergeSweepEnabled ?? envEnabled(process.env.OVERSEER_POST_MERGE_SWEEP)) {
    const sweepRun =
      options.postMergeSweepRun ?? createPostMergeStraySweepRun(options.postMergeSweepOctokit);
    if (sweepRun) {
      tasks.push(
        runMergeBridgeScheduler({
          signal: coupledAbort.signal,
          intervalMs: options.postMergeSweepIntervalMs ?? POST_MERGE_SWEEP_INTERVAL_MS,
          once: options.once,
          run: sweepRun,
        })
      );
    }
  }
  if (options.deliveryEnabled) {
    const delivery = runOperatorCardDeliveryScheduler({
      signal: coupledAbort.signal,
      intervalMs: options.deliveryIntervalMs,
      owner: options.deliveryOwner ?? `overseer-delivery-${process.pid}`,
      once: options.once,
      channels: options.deliveryChannels,
      drain: options.deliveryDrain,
      ...(options.logger === undefined ? {} : { logger: options.logger }),
    });
    tasks.push(delivery);
  }
  const reconcile = runReconcileScheduler({
    signal: coupledAbort.signal,
    intervalMs: options.reconcileIntervalMs,
    once: options.once,
    reconcile: options.reconcileRun,
  });
  tasks.push(reconcile);
  const abortOnFailure = async (task: Promise<void>): Promise<void> => {
    try {
      await task;
    } catch (error) {
      coupledAbort.abort();
      throw error;
    }
  };
  try {
    await Promise.all(tasks.map(task => abortOnFailure(task)));
  } finally {
    coupledAbort.abort();
    await Promise.allSettled(tasks);
    options.signal?.removeEventListener('abort', abortFromParent);
  }
}

/**
 * Resolve default deps based on the caller-requested adapterKind (or env if unset).
 * When fake mode is requested: wires stub findPullRequest/mergePullRequest so no live
 * Octokit is constructed and no real GitHub network call can be made.
 */
export function resolveDefaultDeps(
  realGitHubDepsFactory: () => GitHubClientDeps = createRealGitHubClientDeps
): OverseerRunStoreDeps & OverseerActionsDeps & GitHubClientDeps {
  const storeAndActions = {
    listRunsForWatch: listRunsForOverseerWatch,
    listRunEvents: listRunEventsForOverseer,
    insertOverseerAction: async (record: {
      runId: string;
      woId: string;
      class: string;
      action: string;
      result: string;
    }): Promise<void> => {
      await insertOverseerAction(record);
    },
  };

  const requestedAdapterKind = resolveRequestedAdapterKind();
  if (requestedAdapterKind === 'fake') {
    log.info('overseer_service.using_fake_github_adapter');
    const fakePr: PullRequestEvidence = {
      exists: false,
      state: 'missing',
      checks: { total: 0, passed: 0, failed: 0, pending: 0 },
      mergeable: null,
    };
    return {
      ...storeAndActions,
      findPullRequest: async (): Promise<PullRequestEvidence> => {
        log.info('overseer_service.fake_find_pull_request_noop');
        return fakePr;
      },
      mergePullRequest: async (): Promise<{ merged: boolean; message?: string }> => {
        throw new Error('overseer_slice1_direct_merge_unreachable');
      },
    };
  }

  return {
    ...storeAndActions,
    ...realGitHubDepsFactory(),
  };
}

function resolveRequestedAdapterKind(): OverseerWiredAdapterKind {
  return envEnabled(process.env.OVERSEER_USE_FAKE_GITHUB_ADAPTER) ? 'fake' : 'real';
}

if (import.meta.main) {
  runOverseerService({ once: process.argv.includes('--once') }).catch(err => {
    console.error('[overseer/service] fatal:', err);
    process.exitCode = 1;
  });
}
