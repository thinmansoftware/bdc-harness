import { describe, test, expect, mock, beforeEach } from 'bun:test';
import { OpenAPIHono } from '@hono/zod-openapi';
import { mkdtemp, rm } from 'fs/promises';
import { existsSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  acquireWoLock,
  recordRunOnWoLock,
  releaseWoLocksForRun,
} from '@archon/smart-cauldron/wo-lock';
import type { ConversationLockManager } from '@archon/core';
import type { WebAdapter } from '../adapters/web';
import { validationErrorHook } from './openapi-defaults';
import { CursorAgentProvider, defaultCursorAgentSpawn } from '@archon/providers/community/cursor';
import {
  RunCancelledError,
  liveRunSessionCount,
  withRunCancelAbort,
} from '@archon/workflows/run-cancel';

// The operator-token gate in registerApiRoutes() activates whenever
// ARCHON_OPERATOR_TOKEN is set in the environment. The Cauldron build image
// exports ARCHON_OPERATOR_TOKEN, which would otherwise 401 every request here.
// Clear it at module level (same pattern as api.host-metrics.test.ts) so
// these tests run deterministically in any container environment.
delete process.env.ARCHON_OPERATOR_TOKEN;
delete process.env.ARCHON_OPERATOR_ACCESS_HOSTS;
delete process.env.ARCHON_OPERATOR_EMAILS;

// ---------------------------------------------------------------------------
// Mock setup -- must be before dynamic imports of mocked modules
// ---------------------------------------------------------------------------

const mockGetWorkflowRun = mock(async (_id: string) => null as null | MockWorkflowRun);
const mockCancelWorkflowRun = mock(async (_id: string) => {});
const mockCancelStaleWorkflowRuns = mock(async (_minutes: number) => ({
  count: 0,
  ids: [] as string[],
}));

type MockWorkflowRun = {
  id: string;
  workflow_name: string;
  conversation_id: string | null;
  parent_conversation_id: string | null;
  codebase_id: string | null;
  status: 'pending' | 'running' | 'completed' | 'failed' | 'cancelled' | 'paused';
  user_message: string;
  started_at: string;
  completed_at: string | null;
  metadata: Record<string, unknown>;
  working_path: string | null;
  last_activity_at: string | null;
};

const mockCreateWorkflowEvent = mock(async (_event: unknown) => {});

mock.module('@archon/core', () => ({
  handleMessage: mock(async () => {}),
  getDatabaseType: () => 'sqlite',
  loadConfig: mock(async () => ({})),
  cloneRepository: mock(async () => ({ codebaseId: 'x', alreadyExisted: false })),
  registerRepository: mock(async () => ({ codebaseId: 'x', alreadyExisted: false })),
  ConversationNotFoundError: class ConversationNotFoundError extends Error {
    constructor(id: string) {
      super(`Conversation not found: ${id}`);
      this.name = 'ConversationNotFoundError';
    }
  },
  getArchonWorkspacesPath: () => '/tmp/.archon/workspaces',
  generateAndSetTitle: mock(async () => {}),
  createLogger: () => ({
    fatal: mock(() => undefined),
    error: mock(() => undefined),
    warn: mock(() => undefined),
    info: mock(() => undefined),
    debug: mock(() => undefined),
    trace: mock(() => undefined),
    child: mock(function (this: unknown) {
      return this;
    }),
    bindings: mock(() => ({ module: 'test' })),
    isLevelEnabled: mock(() => true),
    level: 'info',
  }),
}));

mock.module('@archon/paths', () => ({
  createLogger: () => ({
    fatal: mock(() => undefined),
    error: mock(() => undefined),
    warn: mock(() => undefined),
    info: mock(() => undefined),
    debug: mock(() => undefined),
    trace: mock(() => undefined),
    child: mock(function (this: unknown) {
      return this;
    }),
    bindings: mock(() => ({ module: 'test' })),
    isLevelEnabled: mock(() => true),
    level: 'info',
  }),
  getWorkflowFolderSearchPaths: mock(() => ['.archon/workflows']),
  getCommandFolderSearchPaths: mock(() => ['.archon/commands']),
  getDefaultCommandsPath: mock(() => '/tmp/.archon-test-nonexistent/commands/defaults'),
  getDefaultWorkflowsPath: mock(() => '/tmp/.archon-test-nonexistent/workflows/defaults'),
  getArchonWorkspacesPath: () => '/tmp/.archon/workspaces',
}));

mock.module('@archon/workflows/workflow-discovery', () => ({
  discoverWorkflowsWithConfig: mock(async () => ({ workflows: [], errors: [] })),
}));

mock.module('@archon/workflows/loader', () => ({
  parseWorkflow: mock(() => ({
    workflow: null,
    error: { filename: '', error: 'stub', errorType: 'parse_error' },
  })),
  getLoaderErrors: mock(() => []),
}));

mock.module('@archon/workflows/command-validation', () => ({
  isValidCommandName: mock(() => true),
}));

mock.module('@archon/workflows/defaults', () => ({
  BUNDLED_WORKFLOWS: {},
  BUNDLED_COMMANDS: {},
  isBinaryBuild: mock(() => false),
}));

mock.module('@archon/workflows/executor', () => ({
  executeWorkflow: mock(async () => ({ success: true, workflowRunId: 'run-uuid-1' })),
}));

mock.module('@archon/core/workflows', () => ({
  createWorkflowDeps: mock(() => ({ store: {} })),
}));

mock.module('@archon/git', () => ({
  removeWorktree: mock(async () => {}),
  toRepoPath: (p: string) => p,
  toWorktreePath: (p: string) => p,
}));

mock.module('@archon/core/db/conversations', () => ({
  findConversationByPlatformId: mock(async () => null),
  listConversations: mock(async () => []),
  getOrCreateConversation: mock(async () => ({
    id: 'internal-uuid-123',
    platform_conversation_id: 'web-test-abc',
    title: null,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    platform_type: 'web',
    deleted_at: null,
    codebase_id: null,
    ai_assistant_type: 'claude',
  })),
  softDeleteConversation: mock(async () => {}),
  updateConversationTitle: mock(async () => {}),
  getConversationById: mock(async () => null),
}));

mock.module('@archon/core/db/codebases', () => ({
  listCodebases: mock(async () => [{ default_cwd: '/tmp/project' }]),
  getCodebase: mock(async () => null),
  deleteCodebase: mock(async () => {}),
}));

mock.module('@archon/core/db/isolation-environments', () => ({
  listByCodebase: mock(async () => []),
  updateStatus: mock(async () => {}),
}));

mock.module('@archon/core/db/workflows', () => ({
  listWorkflowRuns: mock(async () => []),
  listDashboardRuns: mock(async () => ({
    runs: [],
    total: 0,
    counts: { all: 0, running: 0, completed: 0, failed: 0, cancelled: 0, pending: 0, paused: 0 },
  })),
  getWorkflowRun: mockGetWorkflowRun,
  cancelWorkflowRun: mockCancelWorkflowRun,
  cancelStaleWorkflowRuns: mockCancelStaleWorkflowRuns,
  deleteWorkflowRun: mock(async () => {}),
  updateWorkflowRun: mock(async () => {}),
  getWorkflowRunByWorkerPlatformId: mock(async () => null),
}));

mock.module('@archon/core/db/workflow-events', () => ({
  listWorkflowEvents: mock(async () => []),
  createWorkflowEvent: mockCreateWorkflowEvent,
}));

mock.module('@archon/core/db/messages', () => ({
  addMessage: mock(async () => ({
    id: 'msg-1',
    conversation_id: 'conv-1',
    role: 'user' as const,
    content: 'hi',
    metadata: '{}',
    created_at: new Date().toISOString(),
  })),
  listMessages: mock(async () => []),
}));

mock.module('@archon/core/utils/commands', () => ({
  findMarkdownFilesRecursive: mock(async () => []),
}));

import { registerApiRoutes } from './api';

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const NOW = new Date().toISOString();

const MOCK_RUNNING_RUN: MockWorkflowRun = {
  id: 'run-uuid-1',
  workflow_name: 'deploy',
  conversation_id: 'conv-uuid-1',
  parent_conversation_id: null,
  codebase_id: 'cb-uuid-1',
  status: 'running',
  user_message: 'Deploy to staging',
  started_at: NOW,
  completed_at: null,
  metadata: {},
  working_path: '/tmp/worktrees/feature',
  last_activity_at: NOW,
};

const MOCK_CANCELLED_RUN: MockWorkflowRun = {
  ...MOCK_RUNNING_RUN,
  id: 'run-uuid-5',
  status: 'cancelled',
  completed_at: NOW,
};

// ---------------------------------------------------------------------------
// App factory
// ---------------------------------------------------------------------------

function makeApp(): { app: OpenAPIHono; mockWebAdapter: WebAdapter } {
  const app = new OpenAPIHono({ defaultHook: validationErrorHook });
  const mockWebAdapter = {
    setConversationDbId: mock((_platformId: string, _dbId: string) => {}),
    emitSSE: mock(async () => {}),
    emitLockEvent: mock(async () => {}),
    setupEventBridge: mock((_workerId: string, _parentId: string) => mock(() => {})),
    sendMessage: mock(async () => {}),
  } as unknown as WebAdapter;
  const mockLockManager = {
    acquireLock: mock(async (_id: string, fn: () => Promise<void>) => {
      await fn();
      return { status: 'started' };
    }),
    getStats: mock(() => ({ active: 0, queued: 0 })),
  } as unknown as ConversationLockManager;
  registerApiRoutes(app, mockWebAdapter, mockLockManager);
  return { app, mockWebAdapter };
}

// ---------------------------------------------------------------------------
// Tests: POST /api/workflows/runs/:runId/cancel
// ---------------------------------------------------------------------------

describe('POST /api/workflows/runs/:runId/cancel', () => {
  beforeEach(() => {
    mockGetWorkflowRun.mockReset();
    mockCancelWorkflowRun.mockReset();
    mockCreateWorkflowEvent.mockReset();
  });

  test('returns 200 and flips status to cancelled for a running run', async () => {
    mockGetWorkflowRun.mockImplementationOnce(async () => MOCK_RUNNING_RUN);
    const cancelledRun = { ...MOCK_RUNNING_RUN, status: 'cancelled' as const, completed_at: NOW };
    mockGetWorkflowRun.mockImplementationOnce(async () => cancelledRun);
    mockCancelWorkflowRun.mockImplementationOnce(async () => {});

    const { app } = makeApp();
    const response = await app.request('/api/workflows/runs/run-uuid-1/cancel', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(response.status).toBe(200);

    const body = (await response.json()) as {
      success: boolean;
      message: string;
      run: MockWorkflowRun;
    };
    expect(body.success).toBe(true);
    expect(body.message).toContain('deploy');
    expect(body.run.status).toBe('cancelled');
    expect(mockCancelWorkflowRun).toHaveBeenCalledWith('run-uuid-1');
  });

  // WO-HARNESS-WO-LOCK-RELEASE-ON-CANCEL-01 (cancel-releases-lock): killing or
  // cancelling a conductor run left the smart-cauldron file lock at
  // status=running, so the next fire was refused as a duplicate and the API
  // cancel did not release it.
  test('cancel releases the WO file lock the cancelled run belongs to', async () => {
    const workDir = await mkdtemp(join(tmpdir(), 'cancel-lock-'));
    const originalOutDir = process.env.SMART_CAULDRON_OUT_DIR;
    // The cancel handler resolves the conductor's directory from this variable.
    process.env.SMART_CAULDRON_OUT_DIR = workDir;
    try {
      await acquireWoLock('WO-CANCEL-LOCK-01', 'shopops', 'cascade-dead', workDir);
      await recordRunOnWoLock(
        'WO-CANCEL-LOCK-01',
        'shopops',
        'cascade-dead',
        'run-uuid-1',
        workDir
      );
      const refused = await acquireWoLock('WO-CANCEL-LOCK-01', 'shopops', 'cascade-next', workDir);
      expect(refused.acquired).toBe(false);

      mockGetWorkflowRun.mockImplementationOnce(async () => MOCK_RUNNING_RUN);
      mockGetWorkflowRun.mockImplementationOnce(async () => ({
        ...MOCK_RUNNING_RUN,
        status: 'cancelled' as const,
        completed_at: NOW,
      }));
      mockCancelWorkflowRun.mockImplementationOnce(async () => {});

      const { app } = makeApp();
      const response = await app.request('/api/workflows/runs/run-uuid-1/cancel', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ reason: 'operator cancel' }),
      });
      expect(response.status).toBe(200);

      const next = await acquireWoLock('WO-CANCEL-LOCK-01', 'shopops', 'cascade-next', workDir);
      expect(next.acquired).toBe(true);
      expect(next.record.cascadeId).toBe('cascade-next');
      // Idempotent: nothing left to release for that run.
      expect(await releaseWoLocksForRun('run-uuid-1', workDir)).toEqual([]);
    } finally {
      if (originalOutDir === undefined) delete process.env.SMART_CAULDRON_OUT_DIR;
      else process.env.SMART_CAULDRON_OUT_DIR = originalOutDir;
      await rm(workDir, { recursive: true, force: true });
    }
  });

  test.each([
    'zombie cleanup',
    'smart-cauldron stall: provider_silent; cascade cascade-123',
    '  caller supplied reason  ',
  ])('captures caller reason verbatim in run_cancelled event: %s', async reason => {
    mockGetWorkflowRun.mockImplementationOnce(async () => MOCK_RUNNING_RUN);
    mockGetWorkflowRun.mockImplementationOnce(async () => ({
      ...MOCK_RUNNING_RUN,
      status: 'cancelled' as const,
    }));
    mockCancelWorkflowRun.mockImplementationOnce(async () => {});

    const { app } = makeApp();
    await app.request('/api/workflows/runs/run-uuid-1/cancel', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ reason }),
    });

    // Allow fire-and-forget event to flush
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(mockCreateWorkflowEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        workflow_run_id: 'run-uuid-1',
        event_type: 'run_cancelled',
        data: expect.objectContaining({ reason, actor: 'api' }),
      })
    );
  });

  test('writes run_cancelled event even when reason is omitted', async () => {
    mockGetWorkflowRun.mockImplementationOnce(async () => MOCK_RUNNING_RUN);
    mockGetWorkflowRun.mockImplementationOnce(async () => ({
      ...MOCK_RUNNING_RUN,
      status: 'cancelled' as const,
    }));
    mockCancelWorkflowRun.mockImplementationOnce(async () => {});

    const { app } = makeApp();
    await app.request('/api/workflows/runs/run-uuid-1/cancel', { method: 'POST' });

    await new Promise(resolve => setTimeout(resolve, 0));
    expect(mockCreateWorkflowEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        event_type: 'run_cancelled',
        workflow_run_id: 'run-uuid-1',
        data: {
          reason: 'API cancellation requested; caller did not supply a reason',
          actor: 'api',
        },
      })
    );
  });

  test.each([{}, { reason: '' }, { reason: '  ' }, { reason: '\r\n\t' }])(
    'records an explicit missing-reason explanation for %j',
    async requestBody => {
      mockGetWorkflowRun.mockImplementationOnce(async () => MOCK_RUNNING_RUN);
      mockGetWorkflowRun.mockImplementationOnce(async () => ({
        ...MOCK_RUNNING_RUN,
        status: 'cancelled' as const,
      }));
      mockCancelWorkflowRun.mockImplementationOnce(async () => {});
      const { app } = makeApp();
      const response = await app.request('/api/workflows/runs/run-uuid-1/cancel', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(requestBody),
      });

      expect(response.status).toBe(200);
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(mockCreateWorkflowEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          event_type: 'run_cancelled',
          workflow_run_id: 'run-uuid-1',
          data: {
            reason: 'API cancellation requested; caller did not supply a reason',
            actor: 'api',
          },
        })
      );
    }
  );

  test('returns updated run row in response body', async () => {
    const cancelledRun = { ...MOCK_RUNNING_RUN, status: 'cancelled' as const, completed_at: NOW };
    mockGetWorkflowRun.mockImplementationOnce(async () => MOCK_RUNNING_RUN);
    mockGetWorkflowRun.mockImplementationOnce(async () => cancelledRun);
    mockCancelWorkflowRun.mockImplementationOnce(async () => {});

    const { app } = makeApp();
    const response = await app.request('/api/workflows/runs/run-uuid-1/cancel', {
      method: 'POST',
    });
    const body = (await response.json()) as { run: MockWorkflowRun };
    expect(body.run.id).toBe('run-uuid-1');
    expect(body.run.status).toBe('cancelled');
  });

  test('returns 409 when run is already cancelled', async () => {
    mockGetWorkflowRun.mockImplementationOnce(async () => MOCK_CANCELLED_RUN);

    const { app } = makeApp();
    const response = await app.request('/api/workflows/runs/run-uuid-5/cancel', {
      method: 'POST',
    });
    expect(response.status).toBe(409);

    const body = (await response.json()) as { error: string };
    expect(body.error).toContain('cancelled');
    expect(mockCancelWorkflowRun).not.toHaveBeenCalled();
  });

  test('returns 422 when run is completed', async () => {
    mockGetWorkflowRun.mockImplementationOnce(async () => ({
      ...MOCK_RUNNING_RUN,
      status: 'completed' as const,
      completed_at: NOW,
    }));

    const { app } = makeApp();
    const response = await app.request('/api/workflows/runs/run-uuid-1/cancel', {
      method: 'POST',
    });
    expect(response.status).toBe(422);
    expect(mockCancelWorkflowRun).not.toHaveBeenCalled();
  });

  test('returns 422 when run is failed', async () => {
    mockGetWorkflowRun.mockImplementationOnce(async () => ({
      ...MOCK_RUNNING_RUN,
      status: 'failed' as const,
      completed_at: NOW,
    }));

    const { app } = makeApp();
    const response = await app.request('/api/workflows/runs/run-uuid-1/cancel', {
      method: 'POST',
    });
    expect(response.status).toBe(422);
    expect(mockCancelWorkflowRun).not.toHaveBeenCalled();
  });

  test('returns 404 when run does not exist', async () => {
    mockGetWorkflowRun.mockImplementationOnce(async () => null);

    const { app } = makeApp();
    const response = await app.request('/api/workflows/runs/unknown-run-id/cancel', {
      method: 'POST',
    });
    expect(response.status).toBe(404);

    const body = (await response.json()) as { error: string };
    expect(body.error).toContain('not found');
  });

  test('returns 200 and cancels a paused run', async () => {
    const pausedRun = { ...MOCK_RUNNING_RUN, status: 'paused' as const };
    mockGetWorkflowRun.mockImplementationOnce(async () => pausedRun);
    mockGetWorkflowRun.mockImplementationOnce(async () => ({
      ...pausedRun,
      status: 'cancelled' as const,
    }));
    mockCancelWorkflowRun.mockImplementationOnce(async () => {});

    const { app } = makeApp();
    const response = await app.request('/api/workflows/runs/run-uuid-1/cancel', {
      method: 'POST',
    });
    expect(response.status).toBe(200);
    expect(mockCancelWorkflowRun).toHaveBeenCalled();
  });

  test('returns 500 when DB throws during cancel', async () => {
    mockGetWorkflowRun.mockImplementationOnce(async () => MOCK_RUNNING_RUN);
    mockCancelWorkflowRun.mockImplementationOnce(async () => {
      throw new Error('DB locked');
    });

    const { app } = makeApp();
    const response = await app.request('/api/workflows/runs/run-uuid-1/cancel', {
      method: 'POST',
    });
    expect(response.status).toBe(500);

    const body = (await response.json()) as { error: string };
    expect(body.error).toContain('Failed to cancel');
  });
});

// ---------------------------------------------------------------------------
// Tests: POST /api/workflows/runs/cancel-stale
// ---------------------------------------------------------------------------

describe('POST /api/workflows/runs/cancel-stale', () => {
  beforeEach(() => {
    mockCancelStaleWorkflowRuns.mockReset();
    mockCreateWorkflowEvent.mockReset();
  });

  test('returns 200 with count and ids when stale runs exist', async () => {
    mockCancelStaleWorkflowRuns.mockImplementationOnce(async () => ({
      count: 2,
      ids: ['stale-run-1', 'stale-run-2'],
    }));

    const { app } = makeApp();
    const response = await app.request('/api/workflows/runs/cancel-stale', {
      method: 'POST',
    });
    expect(response.status).toBe(200);

    const body = (await response.json()) as { cancelled: number; runIds: string[] };
    expect(body.cancelled).toBe(2);
    expect(body.runIds).toEqual(['stale-run-1', 'stale-run-2']);
  });

  test('bdc-xo#7161: a stale-cancelled run has its live provider session aborted', async () => {
    const provider = withRunCancelAbort(
      {
        getType: () => 'blocking',
        getCapabilities: () => ({}),
        async *sendQuery(
          _p: string,
          _c: string,
          _r?: string,
          options?: { abortSignal?: AbortSignal }
        ): AsyncGenerator<{ type: string; content: string }> {
          yield { type: 'assistant', content: 'started' };
          await new Promise<void>((_resolve, reject) => {
            options?.abortSignal?.addEventListener('abort', () => reject(new Error('aborted')), {
              once: true,
            });
          });
        },
      } as never,
      'stale-run-7161'
    ) as unknown as {
      sendQuery: (p: string, c: string) => AsyncGenerator<{ type: string; content: string }>;
    };
    const live = provider.sendQuery('p', '/w');
    await live.next();
    const settled = live.next().then(
      () => 'completed',
      (error: unknown) => error
    );
    expect(liveRunSessionCount('stale-run-7161')).toBe(1);
    mockCancelStaleWorkflowRuns.mockImplementationOnce(async () => ({
      count: 1,
      ids: ['stale-run-7161'],
    }));
    mockGetWorkflowRun.mockImplementationOnce(async () => ({
      ...MOCK_RUNNING_RUN,
      id: 'stale-run-7161',
      working_path: null,
    }));

    const { app } = makeApp();
    const response = await app.request('/api/workflows/runs/cancel-stale', { method: 'POST' });
    expect(response.status).toBe(200);
    expect(await settled).toBeInstanceOf(Error);
    expect(liveRunSessionCount('stale-run-7161')).toBe(0);
  });

  test('bdc-xo#7161 R2-3: a stale-cancelled run whose lookup fails still has its session aborted', async () => {
    const provider = withRunCancelAbort(
      {
        getType: () => 'blocking',
        getCapabilities: () => ({}),
        async *sendQuery(
          _p: string,
          _c: string,
          _r?: string,
          options?: { abortSignal?: AbortSignal }
        ): AsyncGenerator<{ type: string; content: string }> {
          yield { type: 'assistant', content: 'started' };
          await new Promise<void>((_resolve, reject) => {
            options?.abortSignal?.addEventListener('abort', () => reject(new Error('aborted')), {
              once: true,
            });
          });
        },
      } as never,
      'stale-run-7161-b'
    ) as unknown as {
      sendQuery: (p: string, c: string) => AsyncGenerator<{ type: string; content: string }>;
    };
    const live = provider.sendQuery('p', '/w');
    await live.next();
    const settled = live.next().then(
      () => 'completed',
      (error: unknown) => error
    );
    mockCancelStaleWorkflowRuns.mockImplementationOnce(async () => ({
      count: 1,
      ids: ['stale-run-7161-b'],
    }));
    mockGetWorkflowRun.mockImplementationOnce(async () => {
      throw new Error('db busy');
    });

    const { app } = makeApp();
    const response = await app.request('/api/workflows/runs/cancel-stale', { method: 'POST' });
    expect(response.status).toBe(200);
    expect(await settled).toBeInstanceOf(Error);
    expect(liveRunSessionCount('stale-run-7161-b')).toBe(0);
  });

  test('returns 200 with count 0 when no stale runs', async () => {
    mockCancelStaleWorkflowRuns.mockImplementationOnce(async () => ({ count: 0, ids: [] }));

    const { app } = makeApp();
    const response = await app.request('/api/workflows/runs/cancel-stale', {
      method: 'POST',
    });
    expect(response.status).toBe(200);

    const body = (await response.json()) as { cancelled: number; runIds: string[] };
    expect(body.cancelled).toBe(0);
    expect(body.runIds).toHaveLength(0);
  });

  test('writes run_cancelled event for each stale run', async () => {
    mockCancelStaleWorkflowRuns.mockImplementationOnce(async () => ({
      count: 2,
      ids: ['stale-run-1', 'stale-run-2'],
    }));

    const { app } = makeApp();
    await app.request('/api/workflows/runs/cancel-stale', { method: 'POST' });

    // Allow fire-and-forget events to flush
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(mockCreateWorkflowEvent).toHaveBeenCalledTimes(2);
    expect(mockCreateWorkflowEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        workflow_run_id: 'stale-run-1',
        event_type: 'run_cancelled',
      })
    );
    expect(mockCreateWorkflowEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        workflow_run_id: 'stale-run-2',
        event_type: 'run_cancelled',
      })
    );
  });

  test('does not write events when no stale runs cancelled', async () => {
    mockCancelStaleWorkflowRuns.mockImplementationOnce(async () => ({ count: 0, ids: [] }));

    const { app } = makeApp();
    await app.request('/api/workflows/runs/cancel-stale', { method: 'POST' });

    await new Promise(resolve => setTimeout(resolve, 0));
    expect(mockCreateWorkflowEvent).not.toHaveBeenCalled();
  });

  test('returns 500 when DB throws', async () => {
    mockCancelStaleWorkflowRuns.mockImplementationOnce(async () => {
      throw new Error('DB connection lost');
    });

    const { app } = makeApp();
    const response = await app.request('/api/workflows/runs/cancel-stale', {
      method: 'POST',
    });
    expect(response.status).toBe(500);

    const body = (await response.json()) as { error: string };
    expect(body.error).toContain('Failed to cancel stale');
  });
});

// ---------------------------------------------------------------------------
// bdc-xo#7161 part 2: a cancel stops an in-flight node before it can push.
//
// Run c741b2c3 was cancelled at 14:46:30Z, but its implement node -- a loop
// node, which checks run status only between iterations -- kept running and its
// agent pushed archon/task-web-worker-1796565698531-hrwa0w at 14:55:41Z. Here a
// real local bare repository is the remote, the real cursor provider spawns a
// stand-in agent whose shell-tool grandchild runs `git push` after a delay, and
// the real cancel route is called while that push is still pending. The
// provider is consumed with a signal that never aborts, exactly like a loop
// iteration that never polls status.
// ---------------------------------------------------------------------------

const PUSH_REF = 'refs/heads/archon/task-web-worker-test-1';
const PUSH_DELAY_MS = 2000;

function runGit(cwd: string, env: Record<string, string>, ...args: string[]): string {
  const result = Bun.spawnSync(['git', ...args], {
    cwd,
    env: { ...process.env, ...env, GIT_TERMINAL_PROMPT: '0' },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  if (result.exitCode !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${result.stderr.toString()}`);
  }
  return result.stdout.toString();
}

interface PushFixture {
  root: string;
  remote: string;
  worktree: string;
  gitEnv: Record<string, string>;
  agentScript: string;
  startedFile: string;
}

async function makePushFixture(): Promise<PushFixture> {
  const root = await mkdtemp(join(tmpdir(), 'cancel-push-'));
  const remote = join(root, 'remote.git');
  const worktree = join(root, 'worktree');
  const hooks = join(root, 'no-hooks');
  await Bun.write(join(hooks, '.keep'), '');
  // Keep any machine-level hook out of this hermetic repository.
  const gitEnv = {
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'core.hooksPath',
    GIT_CONFIG_VALUE_0: hooks,
  };
  runGit(root, gitEnv, 'init', '--bare', remote);
  runGit(root, gitEnv, 'init', worktree);
  runGit(worktree, gitEnv, 'config', 'user.email', 'test@example.invalid');
  runGit(worktree, gitEnv, 'config', 'user.name', 'cancel push test');
  runGit(worktree, gitEnv, 'config', 'commit.gpgsign', 'false');
  await Bun.write(join(worktree, 'README.md'), 'fixture\n');
  runGit(worktree, gitEnv, 'add', 'README.md');
  runGit(worktree, gitEnv, 'commit', '-m', 'fixture');
  runGit(worktree, gitEnv, 'remote', 'add', 'origin', remote);
  runGit(worktree, gitEnv, 'push', 'origin', 'HEAD:refs/heads/dev');
  runGit(worktree, gitEnv, 'checkout', '-b', 'archon/task-web-worker-test-1');
  await Bun.write(join(worktree, 'feature.txt'), 'built\n');
  runGit(worktree, gitEnv, 'add', 'feature.txt');
  runGit(worktree, gitEnv, 'commit', '-m', 'implement');
  const startedFile = join(root, 'agent-started');
  const agentScript = join(root, 'fake-agent.ts');
  // The stand-in agent: like cursor-agent, it starts a shell-tool child that
  // pushes the run branch, and waits for it.
  await Bun.write(
    agentScript,
    [
      'const push = Bun.spawn([process.execPath, "-e",',
      `  "await Bun.sleep(${PUSH_DELAY_MS}); const r = Bun.spawnSync(['git','push','origin','HEAD:${PUSH_REF}']); process.exit(r.exitCode ?? 1);"],`,
      '  { stdin: "ignore", stdout: "ignore", stderr: "ignore" });',
      'await Bun.write(process.env.FAKE_AGENT_STARTED_FILE ?? "", String(push.pid));',
      'console.log(JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "working" }] } }));',
      'await push.exited;',
      'console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "pushed" }));',
      '',
    ].join('\n')
  );
  return { root, remote, worktree, gitEnv, agentScript, startedFile };
}

function remoteRunBranches(fixture: PushFixture): string {
  return runGit(
    fixture.root,
    fixture.gitEnv,
    'ls-remote',
    fixture.remote,
    'refs/heads/archon/task-web-worker-*'
  ).trim();
}

/** Begin one implement-style session through the run-bound provider wrapper. */
function beginSession(
  fixture: PushFixture,
  runId: string,
  readStatus?: (runId: string) => Promise<string | null>
): Promise<unknown> {
  const provider = withRunCancelAbort(
    new CursorAgentProvider({
      spawn: (_argv, options) =>
        defaultCursorAgentSpawn([process.execPath, fixture.agentScript], options),
    }),
    runId,
    readStatus
  );
  const neverAborts = new AbortController();
  const settled = (async (): Promise<unknown> => {
    for await (const _chunk of provider.sendQuery(
      'implement the plan',
      fixture.worktree,
      undefined,
      {
        abortSignal: neverAborts.signal,
        env: { ...fixture.gitEnv, FAKE_AGENT_STARTED_FILE: fixture.startedFile },
      }
    )) {
      // drain
    }
    return 'completed';
  })().catch((error: unknown) => error);
  return settled;
}

/** Start a session and wait until the stand-in agent is running. */
async function startInFlightSession(
  fixture: PushFixture,
  runId = 'run-push-1'
): Promise<{ settled: Promise<unknown> }> {
  const settled = beginSession(fixture, runId);
  const deadline = Date.now() + 15_000;
  while (!existsSync(fixture.startedFile)) {
    if (Date.now() > deadline) throw new Error('stand-in agent never started');
    await Bun.sleep(50);
  }
  // Wrapped: returning the bare promise from an async function would await it.
  return { settled };
}

describe('bdc-xo#7161: cancel stops an in-flight node before it pushes', () => {
  beforeEach(() => {
    mockGetWorkflowRun.mockReset();
    mockCancelWorkflowRun.mockReset();
    mockCreateWorkflowEvent.mockReset();
  });

  test('control: with no cancel the stand-in agent does push the run branch', async () => {
    const fixture = await makePushFixture();
    try {
      expect(remoteRunBranches(fixture)).toBe('');
      const { settled } = await startInFlightSession(fixture);
      expect(await settled).toBe('completed');
      expect(remoteRunBranches(fixture)).toContain(PUSH_REF);
    } finally {
      await rm(fixture.root, { recursive: true, force: true });
    }
  }, 30_000);

  test('a cancel through the API route leaves no new archon/task-web-worker ref on the remote', async () => {
    const fixture = await makePushFixture();
    try {
      const running: MockWorkflowRun = {
        ...MOCK_RUNNING_RUN,
        id: 'run-push-1',
        working_path: fixture.worktree,
      };
      let cancelled = false;
      mockGetWorkflowRun.mockImplementation(async () =>
        cancelled ? { ...running, status: 'cancelled', completed_at: NOW } : running
      );
      mockCancelWorkflowRun.mockImplementation(async () => {
        cancelled = true;
      });
      const before = remoteRunBranches(fixture);
      expect(before).toBe('');
      const { settled } = await startInFlightSession(fixture, 'run-push-1');
      expect(liveRunSessionCount('run-push-1')).toBe(1);

      const { app } = makeApp();
      const response = await app.request('/api/workflows/runs/run-push-1/cancel', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ reason: 'bdc-xo#7161 test cancel' }),
      });
      expect(response.status).toBe(200);
      expect(mockCancelWorkflowRun).toHaveBeenCalledWith('run-push-1');

      const outcome = await settled;
      // Wait past the moment the push would have run, then read the remote.
      await Bun.sleep(PUSH_DELAY_MS + 2000);
      const after = remoteRunBranches(fixture);
      console.log(`[bdc-xo#7161] git ls-remote before cancel: "${before}" after: "${after}"`);
      expect(after).toBe('');
      expect(outcome).not.toBe('completed');
      expect(liveRunSessionCount('run-push-1')).toBe(0);

      // Late start: a loop iteration that passed its status check just before
      // the cancel now asks for a provider session. It is refused before the
      // provider runs, so no agent starts and nothing can push.
      const late = await beginSession(fixture, 'run-push-1');
      expect(late).toBeInstanceOf(RunCancelledError);
      expect(existsSync(fixture.startedFile)).toBe(true); // only the first agent's mark
      await rm(fixture.startedFile, { force: true });
      await Bun.sleep(500);
      expect(existsSync(fixture.startedFile)).toBe(false);
      expect(remoteRunBranches(fixture)).toBe('');
    } finally {
      mockGetWorkflowRun.mockReset();
      mockCancelWorkflowRun.mockReset();
      await rm(fixture.root, { recursive: true, force: true });
    }
  }, 30_000);

  test('a run whose stored status is cancelled never starts its agent (cancel from another process)', async () => {
    const fixture = await makePushFixture();
    try {
      const outcome = await beginSession(
        fixture,
        'run-cancelled-elsewhere',
        async () => 'cancelled'
      );
      expect(outcome).toBeInstanceOf(RunCancelledError);
      await Bun.sleep(PUSH_DELAY_MS + 1000);
      expect(existsSync(fixture.startedFile)).toBe(false);
      expect(remoteRunBranches(fixture)).toBe('');
      expect(liveRunSessionCount('run-cancelled-elsewhere')).toBe(0);
    } finally {
      await rm(fixture.root, { recursive: true, force: true });
    }
  }, 30_000);
});
