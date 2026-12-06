/**
 * run-session-abort.test.ts -- bdc-xo#7161 part 2: a run cancel aborts the
 * provider sessions running inside that run's working path, and the workflow
 * engine's provider factory makes every session abortable this way.
 */
import { describe, expect, test } from 'bun:test';
import { join } from 'path';
import { tmpdir } from 'os';
import { registerProvider } from '@archon/providers';
import type { IAgentProvider, MessageChunk, SendQueryOptions } from '@archon/providers/types';
import {
  abortRunSessionsUnder,
  isRunCancelAbortWrapped,
  liveRunSessionCount,
  withRunCancelAbort,
} from './run-session-abort';
import { createWorkflowDeps } from './store-adapter';

/** A provider whose session runs until its abort signal fires. */
function blockingProvider(seen: { signal?: AbortSignal }): IAgentProvider {
  return {
    getType: () => 'test-blocking',
    getCapabilities: () => ({}) as ReturnType<IAgentProvider['getCapabilities']>,
    async *sendQuery(
      _prompt: string,
      _cwd: string,
      _resume?: string,
      options?: SendQueryOptions
    ): AsyncGenerator<MessageChunk> {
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

describe('abortRunSessionsUnder', () => {
  test('aborts sessions in the run path and below it, never a sibling path', async () => {
    const root = join(tmpdir(), 'run-abort-test');
    const inside = withRunCancelAbort(blockingProvider({}));
    const nested = withRunCancelAbort(blockingProvider({}));
    const sibling = withRunCancelAbort(blockingProvider({}));
    const a = await startSession(inside, join(root, 'wt'));
    const b = await startSession(nested, join(root, 'wt', 'packages', 'server'));
    const c = await startSession(sibling, join(root, 'wt2'));
    expect(liveRunSessionCount()).toBe(3);

    expect(abortRunSessionsUnder(join(root, 'wt'))).toBe(2);
    expect(await a.settled).toBeInstanceOf(Error);
    expect(await b.settled).toBeInstanceOf(Error);
    expect(liveRunSessionCount()).toBe(1);

    expect(abortRunSessionsUnder(join(root, 'wt2'))).toBe(1);
    expect(await c.settled).toBeInstanceOf(Error);
    expect(liveRunSessionCount()).toBe(0);
  });

  test('a blank or missing working path aborts nothing', async () => {
    const provider = withRunCancelAbort(blockingProvider({}));
    const session = await startSession(provider, join(tmpdir(), 'run-abort-blank'));
    expect(abortRunSessionsUnder(null)).toBe(0);
    expect(abortRunSessionsUnder(undefined)).toBe(0);
    expect(abortRunSessionsUnder('  ')).toBe(0);
    expect(liveRunSessionCount()).toBe(1);
    abortRunSessionsUnder(join(tmpdir(), 'run-abort-blank'));
    await session.settled;
    expect(liveRunSessionCount()).toBe(0);
  });

  test("the caller's own abort signal still stops the session", async () => {
    const provider = withRunCancelAbort(blockingProvider({}));
    const caller = new AbortController();
    const session = await startSession(provider, join(tmpdir(), 'run-abort-caller'), caller.signal);
    caller.abort();
    expect(await session.settled).toBeInstanceOf(Error);
    expect(liveRunSessionCount()).toBe(0);
  });
});

describe('createWorkflowDeps', () => {
  test('the engine provider factory returns cancel-abortable providers', async () => {
    const seen: { signal?: AbortSignal } = {};
    registerProvider({
      id: 'test-run-abort-7161',
      displayName: 'test',
      factory: () => blockingProvider(seen),
      capabilities: {} as ReturnType<IAgentProvider['getCapabilities']>,
      builtIn: false,
    });
    const provider = createWorkflowDeps().getAgentProvider('test-run-abort-7161');
    expect(isRunCancelAbortWrapped(provider)).toBe(true);
    const cwd = join(tmpdir(), 'run-abort-engine');
    const session = await startSession(provider, cwd);
    expect(seen.signal).toBeDefined();
    expect(abortRunSessionsUnder(cwd)).toBe(1);
    expect(await session.settled).toBeInstanceOf(Error);
    expect(seen.signal?.aborted).toBe(true);
  });
});
