/**
 * Orchestrator - Main conversation handler
 * Routes slash commands and AI messages appropriately
 */
import { readFile as fsReadFile, access as fsAccess } from 'fs/promises';

// Wrapper function for reading files - allows mocking without polluting fs/promises globally
export async function readCommandFile(path: string): Promise<string> {
  return fsReadFile(path, 'utf-8');
}
export async function commandFileExists(path: string): Promise<boolean> {
  try {
    await fsAccess(path);
    return true;
  } catch (error) {
    const err = error as NodeJS.ErrnoException;
    if (err.code === 'ENOENT') {
      return false;
    }
    // Unexpected errors (permissions, I/O) should not be swallowed
    getLog().error({ err, path, code: err.code }, 'command_file_access_error');
    throw new Error(`Cannot access command file at ${path}: ${err.message}`);
  }
}
import { createLogger } from '@archon/paths';

/** Lazy-initialized logger (deferred so test mocks can intercept createLogger) */
let cachedLog: ReturnType<typeof createLogger> | undefined;
function getLog(): ReturnType<typeof createLogger> {
  if (!cachedLog) cachedLog = createLogger('orchestrator');
  return cachedLog;
}
import {
  IPlatformAdapter,
  Conversation,
  Codebase,
  ConversationNotFoundError,
  isWebAdapter,
} from '../types';
import type { IsolationHints, IsolationEnvironmentRow } from '@archon/isolation';
import {
  IsolationBlockedError,
  IsolationResolver,
  configureIsolation,
  getIsolationProvider,
} from '@archon/isolation';
import * as db from '../db/conversations';
import { createIsolationStore } from '../db/isolation-environments';
import { toError } from '../utils/error';
import { getCodebase } from '../db/codebases';
import { currentWoRunAdmission, withWoRunAdmission } from '../db/wo-run-admissions';
import { executeWorkflow } from '@archon/workflows/executor';
import {
  parseDeclaredBaseBranch,
  resolveRunBase,
  type RunAuthorityDispatch,
} from '@archon/workflows/reliability/run-authority';
import {
  decodeGitHubContentsJson,
  normalizeRepoSlug,
  parseRepairBaseStdout,
  PROJECT_MAP_API_PATH,
  repairBaseCommandArgs,
  resolveRunBranchIdentity,
  selectProjectMapBranchEntry,
  type RunBranchIdentity,
} from '@archon/workflows/reliability/run-branch-identity';
import type { WorkflowDefinition } from '@archon/workflows/schemas/workflow';
import type { ModelOverride } from '@archon/workflows/model-override';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createWorkflowDeps } from '../workflows/store-adapter';
import { freezeWorkOrderSource } from '../workflows/work-order-source';
import {
  cleanupToMakeRoom,
  getWorktreeStatusBreakdown,
  STALE_THRESHOLD_DAYS,
} from '../services/cleanup-service';
import { loadRepoConfig } from '../config/config-loader';

type IsolationResolution =
  | { status: 'existing'; cwd: string; env: IsolationEnvironmentRow }
  | { status: 'new'; cwd: string; env: IsolationEnvironmentRow }
  | { status: 'none'; cwd: string; env: null };

// Lazy resolver singleton
let resolver: IsolationResolver | null = null;
let isolationConfigured = false;

function ensureIsolationConfigured(): void {
  if (!isolationConfigured) {
    configureIsolation(async (repoPath: string) => {
      const config = await loadRepoConfig(repoPath);
      return config?.worktree ?? null;
    });
    isolationConfigured = true;
  }
}

function getResolver(): IsolationResolver {
  ensureIsolationConfigured();
  if (!resolver) {
    resolver = new IsolationResolver({
      store: createIsolationStore(),
      provider: getIsolationProvider(),
      cleanup: {
        makeRoom: async (codebaseId, repoPath): Promise<{ removedCount: number }> => {
          const result = await cleanupToMakeRoom(codebaseId, repoPath);
          return { removedCount: result.removed.length };
        },
        getBreakdown: getWorktreeStatusBreakdown,
      },
      staleThresholdDays: STALE_THRESHOLD_DAYS,
    });
  }
  return resolver;
}

/** Export for use by CLI and other consumers that need config initialized */
export { ensureIsolationConfigured };

/**
 * Validate existing isolation reference and coordinate creation of new isolation if needed.
 * Delegates resolution logic to IsolationResolver; handles messaging and conversation updates.
 *
 * @throws {IsolationBlockedError} When isolation is required but blocked (user already notified)
 */
export async function validateAndResolveIsolation(
  conversation: Conversation,
  codebase: Codebase | null,
  platform: IPlatformAdapter,
  conversationId: string,
  hints?: IsolationHints,
  _isRetry = false
): Promise<IsolationResolution> {
  const result = await getResolver().resolve({
    existingEnvId: conversation.isolation_env_id,
    codebase: codebase
      ? { id: codebase.id, defaultCwd: codebase.default_cwd, name: codebase.name }
      : null,
    hints,
    platformType: platform.getPlatformType(),
  });

  switch (result.status) {
    case 'resolved': {
      // Link env to conversation
      try {
        await db.updateConversation(conversation.id, {
          isolation_env_id: result.env.id,
          cwd: result.cwd,
        });
      } catch (updateError) {
        const err = toError(updateError);
        getLog().error(
          { err, conversationId: conversation.id, isolationEnvId: result.env.id },
          'isolation_link_failed'
        );
        try {
          await createIsolationStore().updateStatus(result.env.id, 'destroyed');
        } catch (rollbackError) {
          getLog().error(
            { err: toError(rollbackError), isolationEnvId: result.env.id },
            'isolation_rollback_failed'
          );
        }
        throw err;
      }
      // Send contextual messages
      if (result.method.type === 'linked_issue_reuse') {
        await platform.sendMessage(
          conversationId,
          `Reusing worktree from issue #${String(result.method.issueNumber)}`
        );
      }
      if (result.method.type === 'created' && result.method.autoCleanedCount) {
        await platform.sendMessage(
          conversationId,
          `Cleaned up ${String(result.method.autoCleanedCount)} merged worktree(s) to make room.`
        );
      }
      // Surface any non-fatal warnings from environment creation
      if (result.warnings && result.warnings.length > 0) {
        for (const warning of result.warnings) {
          await platform.sendMessage(conversationId, `Warning: ${warning}`).catch(e => {
            getLog().error({ err: toError(e), conversationId }, 'isolation_warning_send_failed');
          });
        }
      }
      return {
        status: result.method.type === 'existing' ? 'existing' : 'new',
        cwd: result.cwd,
        env: result.env,
      };
    }

    case 'stale_cleaned': {
      // Clear stale reference
      await db.updateConversation(conversation.id, { isolation_env_id: null }).catch(e => {
        if (!(toError(e) instanceof ConversationNotFoundError)) {
          getLog().error(
            { err: toError(e), conversationId: conversation.id },
            'stale_isolation_clear_failed'
          );
        }
      });
      const staleMsg = codebase
        ? 'Detected a stale isolated workspace reference and cleared it. Creating a new isolated workspace now.'
        : 'Detected a stale isolated workspace reference and cleared it. Continuing without an isolated workspace.';
      await platform.sendMessage(conversationId, staleMsg).catch(e => {
        getLog().error({ err: toError(e), conversationId }, 'stale_isolation_notice_failed');
      });
      // Retry without existing env (guard against infinite recursion)
      if (!codebase) return { status: 'none', cwd: conversation.cwd ?? '/workspace', env: null };
      if (_isRetry) {
        throw new Error(
          `Isolation resolution stuck in stale_cleaned loop for conversation ${conversation.id}`
        );
      }
      return validateAndResolveIsolation(
        { ...conversation, isolation_env_id: null },
        codebase,
        platform,
        conversationId,
        hints,
        true
      );
    }

    case 'none':
      return { status: 'none', cwd: result.cwd, env: null };

    case 'blocked':
      await platform.sendMessage(conversationId, result.userMessage);
      throw new IsolationBlockedError(
        'Isolation environment required but could not be created',
        result.reason
      );
  }
}

/**
 * Context for workflow routing - avoids passing many parameters
 */
export interface WorkflowRoutingContext {
  readonly platform: IPlatformAdapter;
  readonly conversationId: string;
  readonly cwd: string;
  readonly originalMessage: string;
  readonly conversationDbId: string;
  readonly codebaseId?: string;
  readonly availableWorkflows: readonly WorkflowDefinition[];
  /**
   * GitHub issue/PR context built from webhook events.
   * Contains formatted markdown with: issue title, author, labels, and body.
   * Passed to workflow executor for substitution into $CONTEXT variables.
   */
  readonly issueContext?: string;
  /**
   * Isolation environment context for consolidated startup message.
   */
  readonly isolationEnv?: {
    readonly branch_name: string;
  };
  /**
   * Hints for isolation environment (PR review context, etc.)
   */
  readonly isolationHints?: IsolationHints;
  readonly modelOverride?: ModelOverride;
  readonly recoveryAdmission?: {
    readonly check: (isolatedPath: string) => Promise<void>;
  };
}

const execFileAsync = promisify(execFile);

/**
 * Verify a branch exists on origin (WO-HARNESS-BASE-LANE-AUTHORITY-01).
 * Mirrors resolve-review-base's `git ls-remote --exit-code origin refs/heads/<branch>`
 * so the declared base is validated BEFORE worktree allocation.
 */
async function originBranchExists(repoPath: string, branch: string): Promise<boolean> {
  try {
    await execFileAsync(
      'git',
      ['-C', repoPath, 'ls-remote', '--exit-code', 'origin', `refs/heads/${branch}`],
      { timeout: 15000 }
    );
    return true;
  } catch {
    return false;
  }
}

/** gh stdout, or undefined when the command or its output cannot be used. */
async function readGhStdout(args: string[]): Promise<string | undefined> {
  try {
    const { stdout } = await execFileAsync('gh', args, { timeout: 15000 });
    return stdout;
  } catch {
    return undefined;
  }
}

async function readRepairBaseRefName(prNumber: number, repo: string): Promise<string | undefined> {
  const stdout = await readGhStdout(repairBaseCommandArgs(prNumber, repo));
  return stdout === undefined ? undefined : parseRepairBaseStdout(stdout);
}

async function readProjectMapBranchEntry(
  repo: string
): Promise<{ cauldron_base?: string; base_branch?: string } | undefined> {
  const stdout = await readGhStdout(['api', PROJECT_MAP_API_PATH]);
  if (stdout === undefined) return undefined;
  const decoded = decodeGitHubContentsJson(stdout);
  return decoded === undefined ? undefined : selectProjectMapBranchEntry(decoded, repo);
}

/**
 * Dispatch a workflow to run in a background worker conversation (web platform only).
 * Creates a hidden worker conversation, sets up event bridging from worker to parent,
 * and fires-and-forgets the workflow execution.
 */
export async function dispatchBackgroundWorkflow(
  ctx: WorkflowRoutingContext,
  workflow: WorkflowDefinition,
  isolationContext?: {
    branchName?: string;
    isPrReview?: boolean;
    prSha?: string;
    prBranch?: string;
  }
): Promise<void> {
  if (workflow.name === 'bdc-feature-development-codex-only') {
    await ctx.platform.sendMessage(
      ctx.conversationId,
      'Codex-only dispatch is not available yet; no background worker was started.'
    );
    return;
  }

  const frozenSpecSource = workflow.run_authority?.required
    ? await freezeWorkOrderSource(workflow.run_authority, ctx.originalMessage)
    : undefined;

  // Single base-lane authority (WO-HARNESS-BASE-LANE-AUTHORITY-01): resolve the WO's
  // declared "Base branch:" from the frozen spec BEFORE isolation is allocated so the
  // worker worktree is cut from origin/<declared> instead of the repo default.
  // WO-HARNESS-RUN-BASE-AUTHORITY-02: for a canonical-stages spec the base is the run
  // repo's own stage target_branch (resolveRunBase), resolved once the codebase is known.
  let declaredBaseBranch = frozenSpecSource
    ? parseDeclaredBaseBranch(frozenSpecSource.specBytes)
    : undefined;

  // 1. Generate worker conversation ID
  const workerPlatformId = `web-worker-${Date.now()}-${Math.random().toString(36).substring(2, 8)}`;
  let authoritySource: RunAuthorityDispatch | undefined = frozenSpecSource
    ? { ...frozenSpecSource, dispatchId: workerPlatformId }
    : undefined;

  // 2. Create worker conversation in DB
  const workerConv = await db.getOrCreateConversation('web', workerPlatformId);
  await db.updateConversation(workerConv.id, {
    cwd: ctx.cwd,
    codebase_id: ctx.codebaseId ?? null,
    hidden: true,
  });

  // 3. Resolve isolation for this worker (each background workflow gets its own worktree).
  // Isolation failure is fatal -- never run a workflow in a shared/parent worktree.
  let workerCwd: string;
  let isolationBranch: string | undefined;
  let targetRepo = workflow.target_repo?.trim() || undefined;
  if (ctx.codebaseId) {
    const codebase = await getCodebase(ctx.codebaseId);
    if (!codebase) {
      throw new Error(
        `Cannot dispatch workflow "${workflow.name}": codebase ${ctx.codebaseId} not found`
      );
    }
    if (frozenSpecSource && authoritySource) {
      const runRepo = normalizeRepoSlug(targetRepo ?? codebase.repository_url);
      // Throws run_repo_unresolved / stage_repo_unmatched / declared_base_ambiguous,
      // rejecting the dispatch before isolation.
      declaredBaseBranch = resolveRunBase(frozenSpecSource.specBytes, runRepo);
      authoritySource = {
        ...authoritySource,
        ...(runRepo ? { runRepo } : {}),
        ...(declaredBaseBranch ? { base: declaredBaseBranch } : {}),
      };
    }
    // Base-lane authority takes precedence over inherited parent hints. When the
    // frozen WO spec declares a Base branch, resolve+pin it here so the worktree is
    // cut from origin/<declared> and the downstream authority triple is lane-correct
    // by construction. A declared-but-missing base is a spec error -- fail fast rather
    // than silently allocating from the repo default (the original tail-node
    // scope-failure bug, WO-HARNESS-BASE-LANE-AUTHORITY-01). When no base is declared,
    // fall back to today's behavior: inherit an explicit parent task/from-branch
    // request, else plain thread isolation.
    const parentHints = ctx.isolationHints;
    let workerHints: IsolationHints;
    if (declaredBaseBranch) {
      if (!(await originBranchExists(codebase.default_cwd, declaredBaseBranch))) {
        throw new Error(
          `declared_base_branch_not_found: workflow "${workflow.name}" declares Base branch ` +
            `"${declaredBaseBranch}" but origin has no refs/heads/${declaredBaseBranch}`
        );
      }
      workerHints = {
        workflowType: 'task',
        workflowId: workerPlatformId,
        // Branded BranchName; the worktree provider consumes the `origin/<branch>`
        // remote start-ref form (see createNewBranch in @archon/isolation).
        fromBranch: `origin/${declaredBaseBranch}` as IsolationHints['fromBranch'],
      };
      getLog().info(
        { workerPlatformId, declaredBaseBranch, workflowName: workflow.name },
        'orchestrator.declared_base_lane_resolved'
      );
    } else if (parentHints?.workflowType === 'task') {
      workerHints = {
        workflowType: 'task',
        workflowId: workerPlatformId,
        fromBranch: parentHints.fromBranch,
      };
    } else {
      workerHints = { workflowType: 'thread', workflowId: workerPlatformId };
    }
    if (!targetRepo && codebase.name.trim()) targetRepo = codebase.name.trim();
    const result = await validateAndResolveIsolation(
      workerConv,
      codebase,
      ctx.platform,
      workerPlatformId,
      workerHints
    );
    workerCwd = result.cwd;
    if (ctx.recoveryAdmission) {
      if (!result.env || workerCwd === ctx.cwd) throw new Error('recovery_isolation_missing');
      await ctx.recoveryAdmission.check(workerCwd);
    }
    const resolvedBranch = result.env?.branch_name.trim();
    if (resolvedBranch) isolationBranch = resolvedBranch;
    await db.updateConversation(workerConv.id, { cwd: workerCwd }).catch((e: unknown) => {
      getLog().warn(
        { err: toError(e), workerPlatformId },
        'orchestrator.worker_cwd_persist_failed'
      );
    });
  } else {
    // No codebase -- run in parent's cwd (no isolation needed for non-repo workflows)
    workerCwd = ctx.cwd;
  }

  // 4. Notify parent chat that workflow is dispatching
  await ctx.platform.sendMessage(
    ctx.conversationId,
    ` Dispatching workflow: **${workflow.name}** (background)`,
    {
      category: 'workflow_dispatch_status',
      segment: 'new',
      workflowDispatch: { workerConversationId: workerPlatformId, workflowName: workflow.name },
    }
  );

  // Narrow to web adapter for web-specific operations
  const webAdapter = isWebAdapter(ctx.platform) ? ctx.platform : null;

  // Send structured dispatch event for Web UI
  if (webAdapter) {
    await webAdapter.sendStructuredEvent(ctx.conversationId, {
      type: 'workflow_dispatch',
      workerConversationId: workerPlatformId,
      workflowName: workflow.name,
    });
  }

  // 5. Set up DB ID mapping for worker (needed for message persistence)
  if (webAdapter) {
    webAdapter.setConversationDbId(workerPlatformId, workerConv.id);
  }

  // 6. Set up event bridge (worker events -> parent SSE stream)
  let unsubscribeBridge: (() => void) | undefined;
  if (webAdapter) {
    unsubscribeBridge = webAdapter.setupEventBridge(workerPlatformId, ctx.conversationId);
  }

  // 7. Escalation linker (WO-HARNESS-ESCALATED-RUN-STATUS-01):
  // When a NEW run starts for a WO_ID that has a prior failed run with a
  // validator-rejection signal, re-label that prior run as 'escalated' and
  // inject an escalation packet into this successor's user_message so the
  // higher tier sees the rejection context. Best-effort -- never blocks
  // dispatch.
  const workflowDeps = createWorkflowDeps();
  let effectiveUserMessage = ctx.originalMessage;
  if (!ctx.recoveryAdmission)
    try {
      const { prepareDispatchWithEscalation } = await import('../escalation');
      const workflowDb = await import('../db/workflows');
      const workflowEventDb = await import('../db/workflow-events');
      const linkerStore = {
        listWorkflowRuns: workflowDb.listWorkflowRuns,
        listWorkflowEvents: workflowEventDb.listWorkflowEvents,
        updateWorkflowRun: workflowDb.updateWorkflowRun,
      };
      const prepared = await prepareDispatchWithEscalation(ctx.originalMessage, linkerStore);
      effectiveUserMessage = prepared.userMessage;
      if (prepared.link.escalatedRunIds.length > 0) {
        getLog().info(
          {
            woId: prepared.link.woId,
            escalatedRunIds: prepared.link.escalatedRunIds,
            packetChars: prepared.link.packet.length,
            workflowName: workflow.name,
          },
          'orchestrator.escalation_linked'
        );
      }
    } catch (error) {
      getLog().warn(
        { err: toError(error), workflowName: workflow.name },
        'orchestrator.escalation_link_failed'
      );
      // Non-fatal: proceed with original message
    }

  // 8. Pre-create workflow run row so the UI can fetch it immediately.
  // Without this, navigating to the execution page before executeWorkflow's
  // async setup completes would 404 (row doesn't exist yet for 1-5 seconds).
  let preCreatedRun: Awaited<ReturnType<typeof workflowDeps.store.createWorkflowRun>> | undefined;
  let branchIdentity: RunBranchIdentity = {};
  try {
    branchIdentity = await resolveRunBranchIdentity({
      spec: frozenSpecSource?.specBytes,
      isolationBranch,
      targetRepo,
      authorityBase: authoritySource?.base,
      readers: {
        readRepairBase: readRepairBaseRefName,
        readProjectMap: readProjectMapBranchEntry,
      },
    });
  } catch (error) {
    getLog().warn(
      { err: toError(error), workflowName: workflow.name },
      'orchestrator.branch_identity_resolve_failed'
    );
  }
  try {
    preCreatedRun = await workflowDeps.store.createWorkflowRun({
      workflow_name: workflow.name,
      conversation_id: workerConv.id,
      codebase_id: ctx.codebaseId,
      user_message: effectiveUserMessage,
      working_path: workerCwd,
      metadata: {
        ...(ctx.issueContext ? { github_context: ctx.issueContext } : {}),
        ...(ctx.modelOverride ? { model_override: ctx.modelOverride } : {}),
        ...branchIdentity,
      },
      parent_conversation_id: ctx.conversationDbId,
    });
  } catch (error) {
    const err = error as Error;
    getLog().error({ err, workflowName: workflow.name }, 'pre_create_workflow_run_failed');
    if (ctx.recoveryAdmission)
      throw new Error('recovery_successor_persistence_failed', { cause: err });
    if (currentWoRunAdmission()) throw err;
    // Non-fatal: executeWorkflow will create its own row as fallback
  }

  // 9. The pre-created row carries admission now. The executor may replace it
  // with a resumed row and no longer needs the consumed reservation.
  void withWoRunAdmission(undefined, async (): Promise<void> => {
    try {
      try {
        const result = await executeWorkflow(
          workflowDeps,
          ctx.platform,
          workerPlatformId,
          workerCwd,
          workflow,
          effectiveUserMessage,
          workerConv.id,
          ctx.codebaseId,
          ctx.issueContext,
          isolationContext,
          ctx.conversationDbId,
          preCreatedRun,
          authoritySource,
          ctx.modelOverride
        );
        // Surface workflow output to parent conversation as a result card
        if ('paused' in result) {
          // Paused workflows (approval gates) -- no result card yet
        } else if (result.success && result.summary) {
          try {
            await ctx.platform.sendMessage(ctx.conversationId, result.summary, {
              category: 'workflow_result',
              segment: 'new',
              workflowResult: {
                workflowName: workflow.name,
                runId: result.workflowRunId,
              },
            });
          } catch (surfaceError) {
            getLog().warn(
              { err: toError(surfaceError), conversationId: ctx.conversationId },
              'workflow_output_surface_failed'
            );
          }
        } else if (!result.success && result.workflowRunId) {
          // Surface failure as a result card so the chat shows status + "View full logs"
          try {
            await ctx.platform.sendMessage(
              ctx.conversationId,
              `Workflow **${workflow.name}** failed: ${result.error}`,
              {
                category: 'workflow_result',
                segment: 'new',
                workflowResult: {
                  workflowName: workflow.name,
                  runId: result.workflowRunId,
                },
              }
            );
          } catch (surfaceError) {
            getLog().warn(
              { err: toError(surfaceError), conversationId: ctx.conversationId },
              'workflow_output_surface_failed'
            );
          }
        }
      } catch (error) {
        const err = toError(error);
        getLog().error(
          {
            err,
            workflowName: workflow.name,
            workerConversationId: workerPlatformId,
          },
          'background_workflow_failed'
        );
        // Surface error to parent conversation -- include workflowResult metadata when
        // we have a pre-created run ID so the chat renders a result card with "View full logs"
        const failureRunId = preCreatedRun?.id;
        const failureMessage = `Workflow **${workflow.name}** failed: ${err.message}`;
        await ctx.platform
          .sendMessage(
            ctx.conversationId,
            failureMessage,
            failureRunId
              ? {
                  category: 'workflow_result',
                  segment: 'new',
                  workflowResult: { workflowName: workflow.name, runId: failureRunId },
                }
              : undefined
          )
          .catch((sendErr: unknown) => {
            getLog().error({ err: toError(sendErr) }, 'background_workflow_notify_failed');
          });
      } finally {
        // Clean up event bridge
        if (unsubscribeBridge) {
          unsubscribeBridge();
        }
        if (webAdapter) {
          webAdapter.removeOutputCallback(workerPlatformId);
          await webAdapter.emitLockEvent(workerPlatformId, false);
        }
      }
    } catch (outerError) {
      getLog().error({ err: toError(outerError) }, 'background_workflow_unhandled_error');
    }
  });
}

/**
 * Wraps command content with execution context to signal the AI should execute immediately.
 * @param commandName - The name of the command being invoked (e.g., 'create-pr')
 * @param content - The command template content after variable substitution
 * @returns The content wrapped with instructions that tell the AI to execute immediately
 *          without asking for confirmation (used for explicit user command invocations)
 */
export function wrapCommandForExecution(commandName: string, content: string): string {
  return `The user invoked the \`/${commandName}\` command. Execute the following instructions immediately without asking for confirmation:

---

${content}

---

Remember: The user already decided to run this command. Take action now.`;
}
