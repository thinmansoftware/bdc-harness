/**
 * External taskmaster dead-man checker (WO-HARNESS-TASKMASTER-SLICE1-01,
 * binding condition 5 / Q4).
 *
 * Runs in the Overseer package, NOT inside the Taskmaster -- a health row
 * the Taskmaster observes about itself does not satisfy Q4. This module
 * polls GET /api/taskmaster/status and, when tick_health flips to
 * 'degraded', emits exactly ONE escalation for that degradation episode via
 * the existing Overseer escalation path (the dispatch channel used by
 * escalation-delivery.ts: createAuthenticatedMessage with fixed overseer principal). A second
 * poll while still degraded emits nothing. Recovery re-arms the checker so
 * a later degradation escalates again.
 */
import {
  createAuthenticatedMessage,
  type CreateAuthenticatedMessageData,
  type DispatchSenderContext,
} from '@archon/core/db/dispatch';
import { createLogger } from '@archon/paths';

const log = createLogger('overseer/taskmaster-deadman');

export type TaskmasterTickHealth = 'healthy' | 'degraded' | 'not_running';

export interface TaskmasterStatusView {
  tick_health: TaskmasterTickHealth;
  pause_state: string;
  epoch: number;
  last_tick_at: string | null;
  interval_ms: number;
  /** bdc-xo#7195: absent on servers that predate the liveness/success split. */
  last_tick_failures?: number | null;
  last_successful_tick_at?: string | null;
}

export interface DeadmanCheckerDeps {
  fetch?: typeof fetch;
  createTask?: (
    context: DispatchSenderContext,
    data: CreateAuthenticatedMessageData
  ) => Promise<unknown>;
  now?: () => Date;
  statusUrl?: string;
  operatorToken?: string;
}

export interface DeadmanCheckerState {
  /** True while an escalation has been emitted for the current episode. */
  escalated: boolean;
  /** Identifier of the degradation episode we escalated for. */
  episodeKey: string | null;
}

export interface DeadmanPollResult {
  tickHealth: TaskmasterTickHealth | 'unreachable';
  escalationSent: boolean;
}

export function createDeadmanCheckerState(): DeadmanCheckerState {
  return { escalated: false, episodeKey: null };
}

function defaultStatusUrl(): string {
  return (
    process.env.TASKMASTER_STATUS_URL ??
    `http://localhost:${process.env.PORT ?? '3090'}/api/taskmaster/status`
  );
}

/**
 * Poll the taskmaster status endpoint once and enforce the
 * exactly-one-escalation-per-episode contract. Mutates `state`.
 */
export async function pollTaskmasterDeadman(
  state: DeadmanCheckerState,
  deps: DeadmanCheckerDeps = {}
): Promise<DeadmanPollResult> {
  const doFetch = deps.fetch ?? globalThis.fetch;
  const createTask = deps.createTask ?? createAuthenticatedMessage;
  const now = deps.now ?? ((): Date => new Date());
  const statusUrl = deps.statusUrl ?? defaultStatusUrl();
  const operatorToken = deps.operatorToken ?? process.env.ARCHON_OPERATOR_TOKEN;

  let status: TaskmasterStatusView;
  try {
    const response = await doFetch(statusUrl, {
      headers: operatorToken ? { 'x-archon-operator-token': operatorToken } : {},
    });
    if (!response.ok) {
      log.warn(
        { statusUrl, httpStatus: response.status },
        'overseer.taskmaster_status_read_failed'
      );
      return { tickHealth: 'unreachable', escalationSent: false };
    }
    status = (await response.json()) as TaskmasterStatusView;
  } catch (error) {
    log.warn({ err: error as Error, statusUrl }, 'overseer.taskmaster_status_unreachable');
    return { tickHealth: 'unreachable', escalationSent: false };
  }

  if (status.tick_health !== 'degraded') {
    // Recovery (or not-running) re-arms the checker.
    if (state.escalated) {
      log.info({ tickHealth: status.tick_health }, 'overseer.taskmaster_deadman_rearmed');
    }
    state.escalated = false;
    state.episodeKey = null;
    return { tickHealth: status.tick_health, escalationSent: false };
  }

  // Degraded. Exactly one escalation per episode.
  const episodeKey = `taskmaster-deadman:${status.last_tick_at ?? 'never'}:${status.epoch}`;
  if (state.escalated && state.episodeKey === episodeKey) {
    return { tickHealth: 'degraded', escalationSent: false };
  }

  const nowIso = now().toISOString();
  // bdc-xo#7195: say which case this is. A server that reports
  // last_tick_failures records the heartbeat on every completed tick, so
  // degraded there means no tick completed recently. An absent field does not
  // prove the server version, so that case stays qualified.
  const failureDetail =
    `(last completed tick failures=${status.last_tick_failures ?? 'unavailable'}, ` +
    `last_successful_tick_at=${status.last_successful_tick_at ?? 'never'}). `;
  const caseNote =
    status.last_tick_failures === undefined
      ? 'The status has no last_tick_failures field (the server may predate bdc-xo#7195), ' +
        'so this may also be a loop that ticks but fails every tick. '
      : status.last_tick_at === null
        ? 'No tick has completed since start; a tick that completes with failures still ' +
          `counts as alive ${failureDetail}`
        : `The last completed tick (${status.last_tick_at}) is stale; a tick that completes ` +
          `with failures still counts as alive ${failureDetail}`;
  try {
    await createTask(
      { kind: 'system', sender: 'overseer' },
      {
        correlation_id: episodeKey,
        idempotency_key: `overseer:${episodeKey}`,
        task_type: 'agent_message',
        recipient: 'operator',
        body:
          `Taskmaster dead-man alarm (${nowIso}): tick_health=degraded -- the taskmaster ` +
          `loop has missed 3+ intervals (last_tick_at=${status.last_tick_at ?? 'never'}, ` +
          `interval_ms=${status.interval_ms}, pause_state=${status.pause_state}). ` +
          caseNote +
          'A monitor that silently stops is worse than no monitor. Check the archon-app-1 ' +
          'container and GET /api/taskmaster/status.',
      }
    );
    state.escalated = true;
    state.episodeKey = episodeKey;
    log.info({ episodeKey }, 'overseer.taskmaster_deadman_escalated');
    return { tickHealth: 'degraded', escalationSent: true };
  } catch (error) {
    // Escalation failed: stay un-armed so the next poll retries.
    log.error({ err: error as Error, episodeKey }, 'overseer.taskmaster_deadman_escalation_failed');
    return { tickHealth: 'degraded', escalationSent: false };
  }
}

// ---------------------------------------------------------------------------
// Scheduler singleton (same skeleton as the taskmaster loop scheduler in
// packages/server/src/taskmaster/loop.ts): module-scope timer, inFlight
// guard, env interval with 0 = off, persistent checker state so the
// exactly-one-escalation-per-episode contract holds across polls.
// ---------------------------------------------------------------------------

export interface DeadmanCheckerRuntime {
  /** Persistent episode state shared by every scheduled poll. */
  state: DeadmanCheckerState;
  intervalMs: number;
  lastPollResult: DeadmanPollResult | null;
  /** Number of completed polls since start (observability + tests). */
  polls: number;
}

let deadmanTimer: ReturnType<typeof setInterval> | undefined;
let deadmanRuntime: DeadmanCheckerRuntime | undefined;

/**
 * Parse TASKMASTER_DEADMAN_INTERVAL_MS: integer > 0 polls at that interval;
 * 0 disables the checker; anything else falls back to 60000.
 */
export function resolveDeadmanIntervalMs(raw: string | undefined): number {
  const parsed = Number.parseInt(raw ?? '', 10);
  if (Number.isInteger(parsed) && parsed >= 0) return parsed;
  return 60_000;
}

export function stopTaskmasterDeadmanChecker(): void {
  if (deadmanTimer) clearInterval(deadmanTimer);
  deadmanTimer = undefined;
  deadmanRuntime = undefined;
}

export function getDeadmanCheckerRuntime(): DeadmanCheckerRuntime | undefined {
  return deadmanRuntime;
}

/**
 * Start the external dead-man checker. Module-scope singleton: subsequent
 * calls while a timer exists are no-ops. The SAME DeadmanCheckerState object
 * is threaded through every poll, so an episode escalates exactly once and
 * re-arms only on observed recovery. TASKMASTER_DEADMAN_INTERVAL_MS=0
 * disables; `intervalMsOverride` exists for tests only.
 */
export function startTaskmasterDeadmanChecker(
  deps: DeadmanCheckerDeps = {},
  intervalMsOverride?: number
): void {
  if (deadmanTimer !== undefined) return;
  const intervalMs =
    intervalMsOverride ?? resolveDeadmanIntervalMs(process.env.TASKMASTER_DEADMAN_INTERVAL_MS);
  if (intervalMs === 0) {
    log.info({}, 'overseer.taskmaster_deadman_disabled_by_interval_env');
    return;
  }
  const state = createDeadmanCheckerState();
  const runtime: DeadmanCheckerRuntime = {
    state,
    intervalMs,
    lastPollResult: null,
    polls: 0,
  };
  deadmanRuntime = runtime;
  let inFlight = false;
  const runPoll = async (): Promise<void> => {
    if (inFlight) return;
    inFlight = true;
    try {
      const result = await pollTaskmasterDeadman(state, deps);
      runtime.lastPollResult = result;
      runtime.polls += 1;
    } catch (error) {
      log.error({ err: error as Error }, 'overseer.taskmaster_deadman_poll_failed');
    } finally {
      inFlight = false;
    }
  };
  deadmanTimer = setInterval(() => void runPoll(), intervalMs);
  deadmanTimer.unref?.();
  void runPoll();
}
