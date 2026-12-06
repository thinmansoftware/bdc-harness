/**
 * run-cancel.ts -- a run cancel stops that run's in-flight work (bdc-xo#7161 part 2).
 *
 * Before this, cancelling a run only flipped its status. A node that polls the
 * status mid-stream aborted itself, but a loop node (the implement node of every
 * bdc-feature-development lane) checks status only BETWEEN iterations. Run
 * c741b2c3, cancelled at 14:46:30Z, kept its implement iteration alive until
 * 14:55:41Z, and the agent's own `git push` put
 * archon/task-web-worker-1796565698531-hrwa0w on the remote after the cancel.
 *
 * Three pieces, all keyed by run id (never by path, so a cancel cannot touch
 * another run that shares a checkout):
 * 1. withRunCancelAbort(provider, runId): the executor hands the DAG a provider
 *    whose every session registers an abort handle under the run id. A session
 *    that would START after the cancel (a loop iteration that passed its status
 *    check just before the cancel) is refused before the provider is called:
 *    the in-memory cancel mark is checked first, then the run's stored status.
 * 2. markRunCancelled(runId): aborts every live session of that run at once, so
 *    the provider's own abort path runs (the cursor provider kills the agent's
 *    whole process tree).
 * 3. stopCancelledRun(store, run): the one call every server cancel path makes.
 *    It does (2) and then ends the run's process tree with the existing
 *    identity-verified teardown (endRunProcessTree), which also reaches bash and
 *    script node subprocesses. That teardown runs on Linux only and skips a
 *    working path another active run shares.
 */
import { createLogger } from '@archon/paths';
import type { IAgentProvider, MessageChunk } from '@archon/providers/types';
import type { IWorkflowStore } from './store';
import {
  endRunProcessTree,
  otherActiveRunSharesPath,
  type TeardownOptions,
  type TeardownResult,
  type TeardownTarget,
} from './run-teardown';

const log = createLogger('workflow.run-cancel');

/** Cancelled run ids remembered in memory (oldest dropped first). */
const CANCELLED_RUN_MEMORY = 2000;

const liveSessions = new Map<string, Set<AbortController>>();
const cancelledRuns = new Set<string>();

export class RunCancelledError extends Error {
  constructor(runId: string) {
    super(`workflow run ${runId} was cancelled`);
    this.name = 'RunCancelledError';
  }
}

function rememberCancelled(runId: string): void {
  cancelledRuns.delete(runId);
  cancelledRuns.add(runId);
  while (cancelledRuns.size > CANCELLED_RUN_MEMORY) {
    const oldest = cancelledRuns.values().next().value;
    if (oldest === undefined) break;
    cancelledRuns.delete(oldest);
  }
}

/**
 * Mark the run cancelled and abort every live provider session it owns.
 * Returns how many sessions were aborted. A blank id does nothing.
 */
export function markRunCancelled(runId: string): number {
  if (typeof runId !== 'string' || runId.trim() === '') return 0;
  rememberCancelled(runId);
  let aborted = 0;
  for (const controller of liveSessions.get(runId) ?? []) {
    if (controller.signal.aborted) continue;
    controller.abort(new RunCancelledError(runId));
    aborted += 1;
  }
  return aborted;
}

export function isRunMarkedCancelled(runId: string): boolean {
  return cancelledRuns.has(runId);
}

/** Live provider sessions, for one run or in total (tests and diagnostics). */
export function liveRunSessionCount(runId?: string): number {
  if (runId !== undefined) return liveSessions.get(runId)?.size ?? 0;
  let total = 0;
  for (const set of liveSessions.values()) total += set.size;
  return total;
}

/**
 * A provider bound to one run. Every session registers under `runId`, is
 * refused before it starts once the run is cancelled, and is aborted by
 * markRunCancelled. The caller's own abortSignal still works. The original
 * provider instance is not modified.
 */
export function withRunCancelAbort<T extends IAgentProvider>(
  provider: T,
  runId: string,
  readStatus?: (runId: string) => Promise<string | null>
): T {
  const original = provider.sendQuery.bind(provider);
  const bound = Object.create(provider) as T;
  bound.sendQuery = async function* (
    prompt,
    cwd,
    resumeSessionId,
    options
  ): AsyncGenerator<MessageChunk> {
    if (readStatus) {
      let status: string | null = null;
      try {
        status = await readStatus(runId);
      } catch (error) {
        // A status read failure must not stop a live run; the in-memory mark
        // and the abort handle still apply.
        log.warn({ err: error as Error, runId }, 'run_cancel.status_read_failed');
      }
      if (status === 'cancelled') {
        rememberCancelled(runId);
        throw new RunCancelledError(runId);
      }
    }
    const controller = new AbortController();
    let sessions = liveSessions.get(runId);
    if (!sessions) {
      sessions = new Set();
      liveSessions.set(runId, sessions);
    }
    sessions.add(controller);
    try {
      // Cancelled already (in this process, or during the status read).
      if (cancelledRuns.has(runId)) throw new RunCancelledError(runId);
      const signals = options?.abortSignal
        ? [options.abortSignal, controller.signal]
        : [controller.signal];
      yield* original(prompt, cwd, resumeSessionId, {
        ...options,
        abortSignal: AbortSignal.any(signals),
      });
    } finally {
      sessions.delete(controller);
      if (sessions.size === 0 && liveSessions.get(runId) === sessions) liveSessions.delete(runId);
    }
  };
  return bound;
}

export interface StopCancelledRunResult {
  readonly abortedSessions: number;
  /** Resolves when the process-tree teardown finishes. Never rejects. */
  readonly teardown: Promise<TeardownResult | null>;
}

/**
 * The one call every server cancel path makes right after the status flips to
 * cancelled: abort the run's live sessions now, then end its process tree.
 */
export function stopCancelledRun(
  store: Pick<IWorkflowStore, 'getActiveWorkflowRunByPath'>,
  run: TeardownTarget,
  opts: TeardownOptions = {}
): StopCancelledRunResult {
  const abortedSessions = markRunCancelled(run.id);
  const teardown: Promise<TeardownResult | null> = run.working_path
    ? endRunProcessTree(run, {
        isPathShared: () => otherActiveRunSharesPath(store, run),
        ...opts,
      }).then(result => {
        if (!result.confirmed) {
          log.warn(
            { runId: run.id, survivors: result.survivors },
            'run_cancel.teardown_unconfirmed'
          );
        } else if (result.signaled.length > 0) {
          log.info({ runId: run.id, signaled: result.signaled }, 'run_cancel.teardown_signaled');
        }
        return result;
      })
    : Promise.resolve(null);
  return { abortedSessions, teardown };
}
