/**
 * run-session-abort.ts -- a run cancel stops in-flight provider sessions
 * (bdc-xo#7161 part 2).
 *
 * Before this, cancelling a run only flipped its status. A node that polls the
 * status mid-stream aborted itself, but a loop node (the implement node of every
 * bdc-feature-development lane) checks status only BETWEEN iterations. So run
 * c741b2c3, cancelled at 14:46:30Z, kept its implement iteration alive until
 * 14:55:41Z, and the agent's own `git push` (part of the implement prompt) put
 * archon/task-web-worker-1796565698531-hrwa0w on the remote after the cancel.
 *
 * Every workflow provider session now registers an abort handle under its
 * working directory. The cancel route aborts every live session inside the
 * run's working_path the moment the status flips, so the provider's own abort
 * path runs at once (the cursor provider kills the agent's whole process tree),
 * and nothing left alive in that run can push afterwards.
 */
import { resolve, sep } from 'path';
import type { IAgentProvider, MessageChunk } from '@archon/providers/types';

interface LiveSession {
  readonly cwd: string;
  readonly controller: AbortController;
}

const liveSessions = new Set<LiveSession>();
const wrapped = new WeakSet();

function normalizePath(path: string): string {
  const resolved = resolve(path);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isInside(child: string, root: string): boolean {
  if (child === root) return true;
  return child.startsWith(root.endsWith(sep) ? root : root + sep);
}

/**
 * Abort every live provider session whose working directory is the run's
 * working_path or inside it. Returns how many were aborted. A blank path
 * aborts nothing.
 */
export function abortRunSessionsUnder(workingPath: string | null | undefined): number {
  if (typeof workingPath !== 'string' || workingPath.trim() === '') return 0;
  const root = normalizePath(workingPath);
  let aborted = 0;
  for (const session of liveSessions) {
    if (!isInside(session.cwd, root) || session.controller.signal.aborted) continue;
    session.controller.abort(new Error('workflow run cancelled'));
    aborted += 1;
  }
  return aborted;
}

/** Number of provider sessions currently registered (tests and diagnostics). */
export function liveRunSessionCount(): number {
  return liveSessions.size;
}

export function isRunCancelAbortWrapped(provider: object): boolean {
  return wrapped.has(provider);
}

/**
 * Make a provider instance's sessions abortable by a run cancel. The caller's
 * own abortSignal still works; the cancel handle is combined with it.
 * Idempotent per instance.
 */
export function withRunCancelAbort<T extends IAgentProvider>(provider: T): T {
  if (wrapped.has(provider)) return provider;
  const original = provider.sendQuery.bind(provider);
  provider.sendQuery = async function* (
    prompt,
    cwd,
    resumeSessionId,
    options
  ): AsyncGenerator<MessageChunk> {
    const session: LiveSession = {
      cwd: normalizePath(cwd || '.'),
      controller: new AbortController(),
    };
    liveSessions.add(session);
    try {
      const signals = options?.abortSignal
        ? [options.abortSignal, session.controller.signal]
        : [session.controller.signal];
      yield* original(prompt, cwd, resumeSessionId, {
        ...options,
        abortSignal: AbortSignal.any(signals),
      });
    } finally {
      liveSessions.delete(session);
    }
  };
  wrapped.add(provider);
  return provider;
}
