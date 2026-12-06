/**
 * run-cancel.test.ts -- bdc-xo#7161 part 2. A run cancel aborts that run's live
 * provider sessions (bound by run id, never by path), refuses a session that
 * would start after the cancel, and ends the run's process tree.
 */
import { describe, expect, test } from 'bun:test';
import type { IAgentProvider, MessageChunk, SendQueryOptions } from '@archon/providers/types';
import {
  RunCancelledError,
  isRunMarkedCancelled,
  liveRunSessionCount,
  markRunCancelled,
  stopCancelledRun,
  withRunCancelAbort,
} from './run-cancel';
import type { KillFn, ProcReader, ProcStat } from './run-teardown';

/** A provider whose session runs until its abort signal fires; counts starts. */
function blockingProvider(seen: { starts: number; signal?: AbortSignal }): IAgentProvider {
  return {
    getType: () => 'test-blocking',
    getCapabilities: () => ({}) as ReturnType<IAgentProvider['getCapabilities']>,
    async *sendQuery(
      _prompt: string,
      _cwd: string,
      _resume?: string,
      options?: SendQueryOptions
    ): AsyncGenerator<MessageChunk> {
      seen.starts += 1;
      seen.signal = options?.abortSignal;
      yield { type: 'assistant', content: 'started' } as MessageChunk;
      await new Promise<void>((resolve, reject) => {
        const signal = options?.abortSignal;
        if (!signal) return reject(new Error('no abort signal reached the provider'));
        signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      });
    },
  } as IAgentProvider;
}

async function startSession(
  provider: IAgentProvider,
  cwd: string,
  callerSignal?: AbortSignal
): Promise<{ settled: Promise<unknown> }> {
  const generator = provider.sendQuery('p', cwd, undefined, { abortSignal: callerSignal });
  await generator.next(); // the session is now live
  const settled = (async (): Promise<unknown> => {
    for await (const _chunk of generator) {
      // drain
    }
    return 'completed';
  })().catch((error: unknown) => error);
  return { settled };
}

async function firstChunk(provider: IAgentProvider): Promise<unknown> {
  try {
    await provider.sendQuery('p', '/w', undefined, {}).next();
    return 'started';
  } catch (error) {
    return error;
  }
}

let seq = 0;
const newRunId = (): string => `run-cancel-test-${String(++seq)}-${String(Date.now())}`;

describe('withRunCancelAbort + markRunCancelled', () => {
  test('two runs sharing one checkout: cancelling one never aborts the other', async () => {
    const runA = newRunId();
    const runB = newRunId();
    const shared = '/tmp/shared-checkout';
    const a = await startSession(withRunCancelAbort(blockingProvider({ starts: 0 }), runA), shared);
    const b = await startSession(withRunCancelAbort(blockingProvider({ starts: 0 }), runB), shared);
    expect(liveRunSessionCount(runA)).toBe(1);
    expect(liveRunSessionCount(runB)).toBe(1);

    expect(markRunCancelled(runA)).toBe(1);
    expect(await a.settled).toBeInstanceOf(Error);
    expect(liveRunSessionCount(runA)).toBe(0);
    expect(liveRunSessionCount(runB)).toBe(1);

    expect(markRunCancelled(runB)).toBe(1);
    expect(await b.settled).toBeInstanceOf(Error);
    expect(liveRunSessionCount(runB)).toBe(0);
  });

  test('a session that starts after the cancel is refused before the provider runs', async () => {
    const runId = newRunId();
    const seen = { starts: 0 };
    const provider = withRunCancelAbort(blockingProvider(seen), runId);
    expect(markRunCancelled(runId)).toBe(0);
    expect(isRunMarkedCancelled(runId)).toBe(true);
    expect(await firstChunk(provider)).toBeInstanceOf(RunCancelledError);
    expect(seen.starts).toBe(0);
    expect(liveRunSessionCount(runId)).toBe(0);
  });

  test('a stored cancelled status (cancel from another process) refuses the session', async () => {
    const runId = newRunId();
    const seen = { starts: 0 };
    const provider = withRunCancelAbort(blockingProvider(seen), runId, async () => 'cancelled');
    expect(await firstChunk(provider)).toBeInstanceOf(RunCancelledError);
    expect(seen.starts).toBe(0);
    expect(isRunMarkedCancelled(runId)).toBe(true);
  });

  test('a running status, or a status read that fails, lets the session start', async () => {
    const running = withRunCancelAbort(
      blockingProvider({ starts: 0 }),
      newRunId(),
      async () => 'running'
    );
    expect(await firstChunk(running)).toBe('started');
    const unreadable = withRunCancelAbort(blockingProvider({ starts: 0 }), newRunId(), async () => {
      throw new Error('db busy');
    });
    expect(await firstChunk(unreadable)).toBe('started');
  });

  test("the caller's own abort signal still stops the session", async () => {
    const runId = newRunId();
    const caller = new AbortController();
    const session = await startSession(
      withRunCancelAbort(blockingProvider({ starts: 0 }), runId),
      '/w',
      caller.signal
    );
    caller.abort();
    expect(await session.settled).toBeInstanceOf(Error);
    expect(liveRunSessionCount(runId)).toBe(0);
  });

  test('the original provider instance is not modified', async () => {
    const seen = { starts: 0 };
    const original = blockingProvider(seen);
    const before = original.sendQuery;
    const bound = withRunCancelAbort(original, newRunId());
    expect(original.sendQuery).toBe(before);
    expect(bound.getType()).toBe('test-blocking');
  });

  test('a blank run id marks nothing', () => {
    expect(markRunCancelled('')).toBe(0);
    expect(markRunCancelled('  ')).toBe(0);
  });
});

describe('stopCancelledRun', () => {
  const SELF_PID = 99_999;
  const SELF_UID = 1000;
  function reader(procs: { pid: number; cwd: string; startTicks: number }[]): {
    reader: ProcReader;
    kill: KillFn & { calls: [number, string][] };
  } {
    const alive = new Map(procs.map(p => [p.pid, p]));
    const gone = (): Error => Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    const r: ProcReader = {
      listPids: () => [SELF_PID, ...alive.keys()],
      readCwd: pid => {
        const p = alive.get(pid);
        if (!p) throw gone();
        return p.cwd;
      },
      readStat: (pid): ProcStat => {
        if (pid === SELF_PID) return { state: 'S', ppid: 1, startTicks: 1, comm: 'bun' };
        const p = alive.get(pid);
        if (!p) throw gone();
        return { state: 'S', ppid: 1, startTicks: p.startTicks, comm: 'git' };
      },
      readUid: () => SELF_UID,
      bootTimeMs: () => 0,
      clockTicksPerSecond: () => 1000,
      selfUid: () => SELF_UID,
      selfPid: () => SELF_PID,
    };
    const calls: [number, string][] = [];
    const kill = ((pid: number, signal: 'SIGTERM' | 'SIGKILL') => {
      calls.push([pid, signal]);
      if (!alive.delete(pid)) throw Object.assign(new Error('ESRCH'), { code: 'ESRCH' });
    }) as KillFn & { calls: [number, string][] };
    kill.calls = calls;
    return { reader: r, kill };
  }
  const instant = async (): Promise<void> => undefined;

  test('aborts the run sessions now and ends the run process tree (a pending git push dies)', async () => {
    const runId = newRunId();
    const session = await startSession(
      withRunCancelAbort(blockingProvider({ starts: 0 }), runId),
      '/wt/run'
    );
    const fake = reader([
      { pid: 4242, cwd: '/wt/run/packages', startTicks: 5000 }, // the agent's git push
      { pid: 4343, cwd: '/wt/other', startTicks: 5000 }, // another run's process
    ]);
    const stopped = stopCancelledRun(
      { getActiveWorkflowRunByPath: async () => null },
      { id: runId, working_path: '/wt/run', started_at: new Date(1000) },
      { platform: 'linux', reader: fake.reader, kill: fake.kill, sleep: instant }
    );
    expect(stopped.abortedSessions).toBe(1);
    expect(await session.settled).toBeInstanceOf(Error);
    const result = await stopped.teardown;
    expect(result?.confirmed).toBe(true);
    expect(fake.kill.calls).toEqual([[4242, 'SIGTERM']]);
  });

  test('a working path shared with another active run is not signaled', async () => {
    const runId = newRunId();
    const fake = reader([{ pid: 4242, cwd: '/wt/shared', startTicks: 5000 }]);
    const stopped = stopCancelledRun(
      { getActiveWorkflowRunByPath: async () => ({ id: 'run-other' }) as never },
      { id: runId, working_path: '/wt/shared', started_at: new Date(1000) },
      { platform: 'linux', reader: fake.reader, kill: fake.kill, sleep: instant }
    );
    const result = await stopped.teardown;
    expect(result?.confirmed).toBe(false);
    expect(result?.survivors).toEqual([{ reason: 'path_shared_with_active_run' }]);
    expect(fake.kill.calls).toEqual([]);
  });
});
