import {
  matchesCodexOnlyBinding,
  type CodexOnlyBinding,
} from '../../../workflows/src/reliability/codex-only-binding.js';
/**
 * REST API routes for the Archon Web UI.
 * Provides conversation, codebase, and SSE streaming endpoints.
 */
import { parseProjectRecord, type ProjectRecord } from '@archon/core/grimoire/project-record';
import { OpenAPIHono, createRoute, z } from '@hono/zod-openapi';
import { IN_PROCESS_API_ORIGIN, isInProcessServiceRequest } from './in-process-authority';
import { releaseWoClaim, takeOverWoClaimForResume } from '@archon/core/db/cascade-wo-claims';
import { cascadeWoClaimDeps } from '../cascade/wo-claim';
import { streamSSE } from 'hono/streaming';
import { cors } from 'hono/cors';
import type { WebAdapter } from '../adapters/web';
import { rm, readFile, writeFile, unlink, mkdir } from 'fs/promises';
import { readFileSync } from 'fs';
import { normalize, join, sep, basename } from 'path';
import { createHash, randomUUID } from 'crypto';
import type { Context } from 'hono';
import type {
  ConversationLockManager,
  AttachedFile,
  HandleMessageContext,
  GlobalConfig,
} from '@archon/core';
import {
  handleMessage,
  getDatabaseType,
  loadConfig,
  toSafeConfig,
  updateGlobalConfig,
  cloneRepository,
  registerRepository,
  ConversationNotFoundError,
  generateAndSetTitle,
  releaseTerminalRunLeasesSweep,
  withSyncedManagedSource,
} from '@archon/core';
import { createWorkflowDeps } from '@archon/core/workflows';
import { getDatabase } from '@archon/core/db/connection';
import { currentWoRunAdmission, withWoRunAdmission } from '@archon/core/db/wo-run-admissions';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { dispatchBackgroundWorkflow } from '@archon/core/orchestrator';
import { hashWorkflowDefinition } from '@archon/workflows/reliability/runtime-revisions';
import type { OverseerRecoveryTransport } from '../overseer-recovery';
import { runCascade } from '@archon/smart-cauldron/cascade';
import { checkCauldronForCode } from '@archon/smart-cauldron/cauldron-for-code';
import { releaseWoLocksForRun } from '@archon/smart-cauldron/wo-lock';
import { conductorSeatUsage } from '../services/conductor-seat-usage';
import {
  readCascadeRecordById,
  claimFrontierResolution,
  releaseFrontierClaim,
  resumeFrontierTier,
  rejectFrontierTier,
} from '@archon/smart-cauldron/frontier-approval';
import { removeWorktree, toRepoPath, toWorktreePath } from '@archon/git';
import {
  createLogger,
  getWorkflowFolderSearchPaths,
  getCommandFolderSearchPaths,
  getDefaultCommandsPath,
  getDefaultWorkflowsPath,
  getArchonWorkspacesPath,
  getHomeCommandsPath,
  getRunArtifactsPath,
  getArchonHome,
  isDocker,
  checkForUpdate,
  BUNDLED_IS_BINARY,
  BUNDLED_VERSION,
} from '@archon/paths';
import { discoverWorkflowsWithConfig } from '@archon/workflows/workflow-discovery';
import { resolveWorkflowName } from '@archon/workflows/router';
import { parseWorkflowRunBranchOverride } from './workflow-run-branch-override';
import {
  dispatchGuardedWoRun,
  extractWoIdFromMessage,
  findLiveRunsForWo,
  isCascadeClimbMessage,
  type DeferWoAdmissionRelease,
} from './wo-fire-guard';
import type { WorkflowDefinition } from '@archon/workflows/schemas/workflow';
import { executeWorkflow } from '@archon/workflows/executor';
import { checkCodexDispatchGate } from '@archon/providers/auth-refresh/dispatch-gate';
import { processDueProviderWaits } from '@archon/workflows/reliability/wait-scheduler';
import {
  FUELGLASS_SEAT_CUTOFF_SETTING_KEY,
  getSeatCutoff,
  invalidateSeatUsageCache,
  isValidSeatCutoff,
  readAllSeats,
  resolvePushedReadingMaxAgeMinutes,
  SEAT_CUTOFF_OUT_OF_RANGE,
  setSeatCutoffOverride,
} from '@archon/workflows/reliability/seat-usage';
import {
  clearOperatorSetting,
  getOperatorSetting,
  setOperatorSetting,
} from '@archon/core/db/operator-settings';
import {
  getLatestSeatUsageReading,
  upsertSeatUsageReading,
} from '@archon/core/db/seat-usage-readings';
import { resolveWorkflowProbeBindings } from '@archon/workflows/reliability/resolve-binding';
import type { ModelOverride } from '@archon/workflows/model-override';
import { getLoaderErrors, parseWorkflow } from '@archon/workflows/loader';
import { isValidCommandName } from '@archon/workflows/command-validation';
import { BUNDLED_WORKFLOWS, BUNDLED_COMMANDS, isBinaryBuild } from '@archon/workflows/defaults';
import { resolveWebLane } from '../adapters/web/workflow-bridge';
import {
  RESUMABLE_WORKFLOW_STATUSES,
  TERMINAL_WORKFLOW_STATUSES,
} from '@archon/workflows/schemas/workflow-run';
import type { ApprovalContext, WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import { findMarkdownFilesRecursive } from '@archon/core/utils/commands';
import { sanitizeCredentials } from '@archon/core/utils/credential-sanitizer';
import { serviceGitHubFetchWithPermissionFallback } from '@archon/core/github/request';
import { startTaskmaster, getTaskmasterRuntime, getTickHealth } from '../taskmaster/loop';
import { normalizeRepo } from '../taskmaster/fire-eligibility';
import { startTaskmasterDeadmanChecker } from '@archon/overseer/taskmaster-deadman-check';
import { startOperatorInboxConsumer } from '../dispatch/operator-inbox-consumer';
import { startInboxReader, shouldStartOperatorInboxConsumer } from '../dispatch/inbox-reader';
import {
  taskmasterStatusResponseSchema,
  taskmasterPauseBodySchema,
  taskmasterResumeBodySchema,
  taskmasterControlResponseSchema,
  registerExpectationBodySchema,
  registerExpectationResponseSchema,
  expectationConflictResponseSchema,
  listExpectationsQuerySchema,
  listExpectationsResponseSchema,
  registerListQuerySchema,
  registerListResponseSchema,
  registerMetaResponseSchema,
} from './schemas/taskmaster.schemas';

const parsedRegisterStaleAfterMs = Number.parseInt(
  process.env.TASKMASTER_REGISTER_STALE_AFTER_MS ?? '',
  10
);
export const REGISTER_STALE_AFTER_MS =
  Number.isInteger(parsedRegisterStaleAfterMs) && parsedRegisterStaleAfterMs >= 0
    ? parsedRegisterStaleAfterMs
    : 120_000;

/**
 * Runaway bound on the expectation front door as a whole, per rolling 24h.
 *
 * Deliberately NOT per registrant: `registered_by` is self-declared, so a
 * per-registrant cap is evaded by sending a different name. Counting every
 * externally-registered expectation makes the bound a property of the operator
 * token, which is the thing actually authenticated.
 *
 * NOT a workflow limit -- 50 supervised handoffs in a day across all callers is
 * far past any real use, and hitting it means a loop, not a busy day. The bound
 * exists because an expectation's `on_absence` action is a budgeted Taskmaster
 * effect: without it the front door could buy unbounded future escalations one
 * row at a time, outside the loop's own per-tick budgets.
 */
const parsedExpectationDailyCap = Number.parseInt(
  process.env.TASKMASTER_EXPECTATION_DAILY_CAP ?? '',
  10
);
export const EXPECTATION_DAILY_CAP =
  Number.isInteger(parsedExpectationDailyCap) && parsedExpectationDailyCap > 0
    ? parsedExpectationDailyCap
    : 50;

let providerWaitSchedulerTimer: ReturnType<typeof setInterval> | undefined;
let terminalLeaseSweepTimer: ReturnType<typeof setInterval> | undefined;

export function stopProviderWaitScheduler(): void {
  if (providerWaitSchedulerTimer) clearInterval(providerWaitSchedulerTimer);
  providerWaitSchedulerTimer = undefined;
  if (terminalLeaseSweepTimer) clearInterval(terminalLeaseSweepTimer);
  terminalLeaseSweepTimer = undefined;
}

/** Lazy-initialized logger (deferred so test mocks can intercept createLogger) */
let cachedLog: ReturnType<typeof createLogger> | undefined;
function getLog(): ReturnType<typeof createLogger> {
  if (!cachedLog) cachedLog = createLogger('api');
  return cachedLog;
}

async function rejectKnownBadWorkflowBinding(
  workflow: WorkflowDefinition,
  cwd: string
): Promise<string | null> {
  const config = await loadConfig(cwd);
  const assistants = config.assistants ?? { claude: {}, codex: {} };
  const workflowProvider = workflow.provider ?? config.assistant ?? 'claude';
  const assistantDefaults = assistants[workflowProvider];
  const workflowModel =
    workflow.model ?? (assistantDefaults?.model as string | undefined) ?? 'claude-sonnet-4-5';
  let bindings: ReturnType<typeof resolveWorkflowProbeBindings>;
  try {
    bindings = resolveWorkflowProbeBindings({
      workflow,
      workflowProvider,
      workflowModel,
      config: { ...config, assistant: workflowProvider, assistants },
    });
  } catch (error) {
    getLog().warn(
      { err: error as Error, workflowName: workflow.name },
      'workflow.known_bad_binding_resolution_skipped'
    );
    return null;
  }
  for (const binding of bindings) {
    if (!binding.bindingKey) continue;
    const active = await knownBadBindingsDb.findActiveByBindingKey(binding.bindingKey);
    if (active) {
      return `known_bad_binding:${active.provider_id}:${active.model_id}:${active.error_body_excerpt}`;
    }
  }
  return null;
}
import * as conversationDb from '@archon/core/db/conversations';
import * as codebaseDb from '@archon/core/db/codebases';
import * as envVarDb from '@archon/core/db/env-vars';
import * as isolationEnvDb from '@archon/core/db/isolation-environments';
import * as workflowDb from '@archon/core/db/workflows';
import * as taskmasterDb from '@archon/core/db/taskmaster';
import * as workflowEventDb from '@archon/core/db/workflow-events';
import * as messageDb from '@archon/core/db/messages';
import * as dispatchDb from '@archon/core/db/dispatch';
import * as knownBadBindingsDb from '@archon/core/db/known-bad-bindings';
import * as boardAuthorityDb from '@archon/core/db/board-authority';
import * as boardScopeApprovalDb from '@archon/core/db/board-scope-approvals';
import { createRealOctokitClient } from '@archon/overseer/adapters/github-real-deps';
import {
  appendOperatorMergeEvent,
  OPERATOR_MERGE_POLICIES,
  readOperatorMergeAuthorization,
} from '../operator-merge-manager';
import {
  captureOperatorMergeEvidence,
  readOperatorMergeEvidence,
  writeOperatorMerge,
} from '../operator-merge-github';
import {
  createOperatorMergeAuthorityHandler,
  createOperatorMergeHandler,
  OPERATOR_MERGE_AUTHORITY_PATH,
  OPERATOR_MERGE_PATH,
} from './operator-merge.routes';
import * as executionClaimsDb from '@archon/core/db/execution-claims';
import * as mergeStewardDb from '@archon/core/db/merge-steward';
import * as overseerBriefingDb from '@archon/core/db/overseer-briefing';
import * as m31TargetV2Db from '@archon/core/db/m31-target-v2';
import * as m31Substrate from '@archon/overseer/m31-substrate';
import type { M31LiveStateReader } from '@archon/overseer/m31-substrate';
import { registerM31TargetV2Routes } from './m31-target-v2.routes';
import { isStagingTurnRoute, registerStagingTurnRoutes } from './overseer-control-plane.routes';
import { normalizeGitHubRemote } from '../services/canonical-remote';
import {
  deriveBoardMotionNotificationKey,
  recordBoardPetitionDelivery,
  validateBoardPetitionPointer,
  validateBoardMotionPointer,
} from '@archon/core/utils/board-motion-pointer';
import { assessDispatchMessageBody } from '@archon/core/utils/dispatch-content-guard';
import { authenticateDispatchWorkerCredential } from '../auth/dispatch-worker-credential';
import {
  DispatchNonSystemCapability,
  DispatchPrincipalAuthError,
  authenticateDispatchPrincipal,
  parseDispatchPrincipalsRegistry,
  type DispatchPrincipalCredential,
  type DispatchSenderAuthMode,
} from '../auth/dispatch-principal';
import { createLogger as createDispatchRouteLogger } from '@archon/paths';

const dispatchSenderAuthLog = createDispatchRouteLogger('dispatch/sender-auth');
import { getOverseerRuntimeStatus } from '../overseer-runtime';
import { listOverseerCapabilityStates } from '@archon/core/db/overseer-capabilities';
import {
  countRunsPendingOverseerJudgment,
  getOverseerLastActionAt,
  getOverseerLastVerdictAt,
} from '@archon/core/db/overseer';
import { errorSchema } from './schemas/common.schemas';
import { updateCheckResponseSchema } from './schemas/system.schemas';
import {
  workflowListResponseSchema,
  workflowErrorsResponseSchema,
  validateWorkflowBodySchema,
  validateWorkflowResponseSchema,
  getWorkflowResponseSchema,
  saveWorkflowBodySchema,
  deleteWorkflowResponseSchema,
  commandListResponseSchema,
  workflowRunListResponseSchema,
  workflowRunDetailSchema,
  nodeEventsQuerySchema,
  nodeEventsResponseSchema,
  workflowRunByWorkerResponseSchema,
  cancelWorkflowRunBodySchema,
  cancelWorkflowRunResponseSchema,
  cancelStaleRunsResponseSchema,
  pauseWorkflowRunBodySchema,
  pauseWorkflowRunResponseSchema,
  workflowRunActionResponseSchema,
  dashboardRunsResponseSchema,
  runWorkflowBodySchema,
  dashboardRunsQuerySchema,
  workflowRunsQuerySchema,
  approveWorkflowRunBodySchema,
  rejectWorkflowRunBodySchema,
  archiveWorkflowRunBodySchema,
  unarchiveWorkflowRunBodySchema,
  bulkArchiveBodySchema,
  bulkArchiveResponseSchema,
  bulkDeleteFailedResponseSchema,
} from './schemas/workflow.schemas';
import {
  conversationListResponseSchema,
  listConversationsQuerySchema,
  conversationIdParamsSchema,
  conversationSchema,
  createConversationBodySchema,
  createConversationResponseSchema,
  updateConversationBodySchema,
  successResponseSchema,
  messageListResponseSchema,
  listMessagesQuerySchema,
  dispatchResponseSchema,
} from './schemas/conversation.schemas';
import {
  codebaseListResponseSchema,
  codebaseSchema,
  codebaseIdParamsSchema,
  addCodebaseBodySchema,
  updateCodebaseBodySchema,
  deleteCodebaseResponseSchema,
  codebaseEnvVarsResponseSchema,
  setEnvVarBodySchema,
  codebaseEnvVarParamsSchema,
  envVarMutationResponseSchema,
} from './schemas/codebase.schemas';
import {
  updateAssistantConfigBodySchema,
  updateAssistantConfigResponseSchema,
  configResponseSchema,
  codebaseEnvironmentsResponseSchema,
} from './schemas/config.schemas';
import { providerListResponseSchema } from './schemas/provider.schemas';
import { canarySnapshotQuerySchema, canarySnapshotResponseSchema } from './schemas/canary.schemas';
import {
  rejectFrontierBodySchema,
  cascadeFrontierApprovalResponseSchema,
} from './schemas/cascade.schemas';
import {
  drainBodySchema,
  drainResponseSchema,
  throttleBodySchema,
  throttleResponseSchema,
} from './schemas/admin.schemas';
import {
  fuelglassCutoffBodySchema,
  fuelglassCutoffResponseSchema,
  fuelglassReadingGetResponseSchema,
  fuelglassReadingPostResponseSchema,
  fuelglassReadingPushBodySchema,
  fuelglassSeatsResponseSchema,
} from './schemas/fuelglass.schemas';
import {
  claimDispatchMessageBodySchema,
  createDispatchMessageBodySchema,
  supersedeDispatchMessageBodySchema,
  dispatchMailboxPrincipalBodySchema,
  dispatchMessageIdParamsSchema,
  dispatchMessageListOrCursorResponseSchema,
  dispatchMessageSchema,
  dispatchSenderBodySchema,
  dispatchWorkerSchema,
  dispatchPrincipalsResponseSchema,
  dispatchStatusQuerySchema,
  dispatchStatusResponseSchema,
  executionHandoffBodySchema,
  heartbeatDispatchWorkerBodySchema,
  listDispatchMessagesQuerySchema,
  postDispatchResultBodySchema,
  renewDispatchLeaseBodySchema,
  registerDispatchWorkerBodySchema,
} from './schemas/dispatch.schemas';
import {
  boardRecipientResponseSchema,
  xoLeaseAcquireBodySchema,
  xoLeaseReleaseBodySchema,
  xoLeaseRenewBodySchema,
  xoLeaseSchema,
  scopeApprovalRecordBodySchema,
  scopeApprovalRevokeBodySchema,
  scopeApprovalResponseSchema,
  scopeApprovalPublicReadQuerySchema,
  scopeApprovalPublicReadResponseSchema,
} from './schemas/board-authority.schemas';
import {
  acquireExecutionClaimBodySchema,
  acquireExecutionClaimResponseSchema,
  completeExecutionClaimBodySchema,
  completeExecutionClaimResponseSchema,
  executionClaimIdParamsSchema,
  executionFenceBodySchema,
  getExecutionClaimQuerySchema,
  getExecutionClaimResponseSchema,
  preEffectResponseSchema,
  reconcileExecutionClaimBodySchema,
  reconcileExecutionClaimResponseSchema,
  reconciliationRequiredBodySchema,
  reconciliationRequiredResponseSchema,
  releaseExecutionClaimResponseSchema,
  renewExecutionClaimBodySchema,
  renewExecutionClaimResponseSchema,
} from './schemas/execution-claims.schemas';
import {
  registerM31SnapshotBodySchema,
  m31SnapshotResponseSchema,
  m31SnapshotIdParamsSchema,
  appendM31DiscrepancyBodySchema,
  m31DiscrepancyResponseSchema,
  createM31ProposalBodySchema,
  m31ProposalResponseSchema,
  m31ProposalIdParamsSchema,
  compareAndConsumeM31BodySchema,
  m31PermitResponseSchema,
} from './schemas/merge-steward.schemas';
import {
  operatorCardListQuerySchema,
  operatorCardListResponseSchema,
  operatorCardParamsSchema,
  operatorCardResponseSchema,
} from './schemas/overseer-briefing.schemas';
import {
  providerAttemptsQuerySchema,
  providerAttemptsResponseSchema,
} from './schemas/provider-attempts.schemas';
import {
  getOpenRouterXaiRefusal,
  getProviderInfoList,
  isRegisteredProvider,
  OPENROUTER_XAI_REFUSED_REASON,
} from '@archon/providers';
import { claudeProviderThrottle } from '@archon/providers/claude/throttle';
import { buildProductionCanarySnapshot } from '../services/canary-snapshot';

// Read app version: use build-time constant in binary, package.json in dev
let appVersion = 'unknown';
if (BUNDLED_IS_BINARY) {
  appVersion = BUNDLED_VERSION;
} else {
  try {
    const pkgContent = readFileSync(join(import.meta.dir, '../../../../package.json'), 'utf-8');
    const pkg = JSON.parse(pkgContent) as { version?: string };
    appVersion = pkg.version ?? 'unknown';
  } catch (err) {
    getLog().debug(
      { err, path: join(import.meta.dir, '../../../../package.json') },
      'api.version_read_failed'
    );
  }
}

type WorkflowSource = 'project' | 'bundled' | 'global';

// =========================================================================
// OpenAPI route configs (module-scope -- pure config, no runtime dependencies)
// =========================================================================

/** Helper to build a JSON error response entry for createRoute configs. */
function jsonError(description: string): {
  content: { 'application/json': { schema: typeof errorSchema } };
  description: string;
} {
  return { content: { 'application/json': { schema: errorSchema } }, description };
}

const cwdQuerySchema = z.object({ cwd: z.string().optional() });

const getWorkflowsRoute = createRoute({
  method: 'get',
  path: '/api/workflows',
  tags: ['Workflows'],
  summary: 'List available workflows',
  request: { query: cwdQuerySchema },
  responses: {
    200: {
      content: { 'application/json': { schema: workflowListResponseSchema } },
      description: 'OK',
    },
    400: jsonError('Bad request'),
    500: jsonError('Server error'),
  },
});

const getWorkflowErrorsRoute = createRoute({
  method: 'get',
  path: '/api/workflows/errors',
  tags: ['Workflows'],
  summary: 'List workflow loader validation errors',
  request: { query: cwdQuerySchema },
  responses: {
    200: {
      content: { 'application/json': { schema: workflowErrorsResponseSchema } },
      description: 'Workflow loader errors',
    },
    400: jsonError('Bad request'),
    500: jsonError('Server error'),
  },
});

const validateWorkflowRoute = createRoute({
  method: 'post',
  path: '/api/workflows/validate',
  tags: ['Workflows'],
  summary: 'Validate a workflow definition without saving',
  request: {
    body: {
      content: { 'application/json': { schema: validateWorkflowBodySchema } },
      required: true,
    },
  },
  responses: {
    200: {
      content: { 'application/json': { schema: validateWorkflowResponseSchema } },
      description: 'Validation result',
    },
    400: jsonError('Bad request'),
    500: jsonError('Server error'),
  },
});

const getWorkflowRoute = createRoute({
  method: 'get',
  path: '/api/workflows/{name}',
  tags: ['Workflows'],
  summary: 'Fetch a single workflow definition',
  request: {
    params: z.object({ name: z.string() }),
    query: cwdQuerySchema,
  },
  responses: {
    200: {
      content: { 'application/json': { schema: getWorkflowResponseSchema } },
      description: 'Workflow definition',
    },
    400: jsonError('Bad request'),
    404: jsonError('Not found'),
    500: jsonError('Server error'),
  },
});

const saveWorkflowRoute = createRoute({
  method: 'put',
  path: '/api/workflows/{name}',
  tags: ['Workflows'],
  summary: 'Save (create or update) a workflow',
  request: {
    params: z.object({ name: z.string() }),
    query: cwdQuerySchema,
    body: { content: { 'application/json': { schema: saveWorkflowBodySchema } }, required: true },
  },
  responses: {
    200: {
      content: { 'application/json': { schema: getWorkflowResponseSchema } },
      description: 'Saved workflow',
    },
    400: jsonError('Bad request'),
    500: jsonError('Server error'),
  },
});

const deleteWorkflowRoute = createRoute({
  method: 'delete',
  path: '/api/workflows/{name}',
  tags: ['Workflows'],
  summary: 'Delete a user-defined workflow',
  request: {
    params: z.object({ name: z.string() }),
    query: cwdQuerySchema,
  },
  responses: {
    200: {
      content: { 'application/json': { schema: deleteWorkflowResponseSchema } },
      description: 'Deleted',
    },
    400: jsonError('Bad request'),
    404: jsonError('Not found'),
    500: jsonError('Server error'),
  },
});

const getCommandsRoute = createRoute({
  method: 'get',
  path: '/api/commands',
  tags: ['Commands'],
  summary: 'List available command names for the workflow node palette',
  request: { query: cwdQuerySchema },
  responses: {
    200: {
      content: { 'application/json': { schema: commandListResponseSchema } },
      description: 'OK',
    },
    400: jsonError('Bad request'),
    500: jsonError('Server error'),
  },
});

// =========================================================================
// Conversation route configs
// =========================================================================

const getConversationsRoute = createRoute({
  method: 'get',
  path: '/api/conversations',
  tags: ['Conversations'],
  summary: 'List conversations',
  request: { query: listConversationsQuerySchema },
  responses: {
    200: {
      content: { 'application/json': { schema: conversationListResponseSchema } },
      description: 'OK',
    },
    500: jsonError('Server error'),
  },
});

const getConversationRoute = createRoute({
  method: 'get',
  path: '/api/conversations/{id}',
  tags: ['Conversations'],
  summary: 'Get a conversation by platform conversation ID',
  request: { params: conversationIdParamsSchema },
  responses: {
    200: {
      content: { 'application/json': { schema: conversationSchema } },
      description: 'Conversation',
    },
    404: jsonError('Not found'),
    500: jsonError('Server error'),
  },
});

const createConversationRoute = createRoute({
  method: 'post',
  path: '/api/conversations',
  tags: ['Conversations'],
  summary: 'Create a new conversation',
  request: {
    body: {
      content: { 'application/json': { schema: createConversationBodySchema } },
      required: false,
    },
  },
  responses: {
    200: {
      content: { 'application/json': { schema: createConversationResponseSchema } },
      description: 'Created conversation',
    },
    400: jsonError('Bad request'),
    500: jsonError('Server error'),
    503: jsonError('Cauldron draining'),
  },
});

const updateConversationRoute = createRoute({
  method: 'patch',
  path: '/api/conversations/{id}',
  tags: ['Conversations'],
  summary: 'Update a conversation (title)',
  request: {
    params: conversationIdParamsSchema,
    body: {
      content: { 'application/json': { schema: updateConversationBodySchema } },
      required: true,
    },
  },
  responses: {
    200: {
      content: { 'application/json': { schema: successResponseSchema } },
      description: 'Updated',
    },
    400: jsonError('Bad request'),
    404: jsonError('Not found'),
    500: jsonError('Server error'),
  },
});

const deleteConversationRoute = createRoute({
  method: 'delete',
  path: '/api/conversations/{id}',
  tags: ['Conversations'],
  summary: 'Soft-delete a conversation',
  request: { params: conversationIdParamsSchema },
  responses: {
    200: {
      content: { 'application/json': { schema: successResponseSchema } },
      description: 'Deleted',
    },
    404: jsonError('Not found'),
    500: jsonError('Server error'),
  },
});

const listMessagesRoute = createRoute({
  method: 'get',
  path: '/api/conversations/{id}/messages',
  tags: ['Conversations'],
  summary: 'List message history for a conversation',
  request: {
    params: conversationIdParamsSchema,
    query: listMessagesQuerySchema,
  },
  responses: {
    200: {
      content: { 'application/json': { schema: messageListResponseSchema } },
      description: 'Message list',
    },
    404: jsonError('Not found'),
    500: jsonError('Server error'),
  },
});

// Body validation is handled manually in the handler (multipart vs JSON branching).
// Declaring both content types in the OpenAPI route causes @hono/zod-openapi to
// validate JSON bodies against the multipart schema. We keep `request.body` empty
// and document the schemas via the OpenAPI spec comments instead.
const sendMessageRoute = createRoute({
  method: 'post',
  path: '/api/conversations/{id}/message',
  tags: ['Conversations'],
  summary: 'Send a message (JSON or multipart with file uploads)',
  description:
    'Accepts `application/json` with `{ message: string }` or `multipart/form-data` ' +
    'with a `message` field and optional file attachments (max 5 files, 10 MB each).',
  request: {
    params: conversationIdParamsSchema,
  },
  responses: {
    200: {
      content: { 'application/json': { schema: dispatchResponseSchema } },
      description: 'Accepted',
    },
    400: jsonError('Bad request'),
    500: jsonError('Server error'),
    503: jsonError('Cauldron draining'),
  },
});

// =========================================================================
// Blue Devil Dispatch route configs
// =========================================================================

const createDispatchMessageRoute = createRoute({
  method: 'post',
  path: '/api/dispatch/messages',
  tags: ['Dispatch'],
  summary: 'Create an agent dispatch message',
  request: {
    body: {
      content: { 'application/json': { schema: createDispatchMessageBodySchema } },
      required: true,
    },
  },
  responses: {
    200: {
      content: { 'application/json': { schema: dispatchMessageSchema } },
      description: 'Dispatch message',
    },
    400: jsonError('Bad request'),
    401: jsonError('Dispatch or board principal rejected'),
    403: jsonError('Dispatch or board principal forbidden'),
    500: jsonError('Server error'),
  },
});

const listDispatchMessagesRoute = createRoute({
  method: 'get',
  path: '/api/dispatch/messages',
  tags: ['Dispatch'],
  summary: 'List agent dispatch messages',
  request: { query: listDispatchMessagesQuerySchema },
  responses: {
    200: {
      content: { 'application/json': { schema: dispatchMessageListOrCursorResponseSchema } },
      description:
        'Dispatch messages. No selector returns the legacy array. after_seq returns one cursor page.',
    },
    400: jsonError('Invalid dispatch list selector'),
    500: jsonError('Server error'),
  },
});

const claimDispatchMessageRoute = createRoute({
  method: 'post',
  path: '/api/dispatch/messages/{id}/claim',
  tags: ['Dispatch'],
  summary: 'Claim an agent dispatch message with a fenced lease',
  request: {
    params: dispatchMessageIdParamsSchema,
    body: {
      content: { 'application/json': { schema: claimDispatchMessageBodySchema } },
      required: true,
    },
  },
  responses: {
    200: {
      content: { 'application/json': { schema: dispatchMessageSchema } },
      description: 'Claimed dispatch message',
    },
    404: jsonError('Not claimable'),
    500: jsonError('Server error'),
  },
});

const postDispatchResultRoute = createRoute({
  method: 'post',
  path: '/api/dispatch/messages/{id}/result',
  tags: ['Dispatch'],
  summary: 'Complete an agent dispatch message',
  request: {
    params: dispatchMessageIdParamsSchema,
    body: {
      content: { 'application/json': { schema: postDispatchResultBodySchema } },
      required: true,
    },
  },
  responses: {
    200: {
      content: { 'application/json': { schema: dispatchMessageSchema } },
      description: 'Completed dispatch message',
    },
    409: jsonError('Stale fencing token or cancelled message'),
    500: jsonError('Server error'),
  },
});

const acknowledgeDispatchMessageRoute = createRoute({
  method: 'post',
  path: '/api/dispatch/messages/{id}/ack',
  tags: ['Dispatch'],
  summary: 'Acknowledge a mailbox dispatch message',
  request: {
    params: dispatchMessageIdParamsSchema,
    body: {
      content: { 'application/json': { schema: dispatchMailboxPrincipalBodySchema } },
      required: true,
    },
  },
  responses: {
    200: {
      content: { 'application/json': { schema: dispatchMessageSchema } },
      description: 'Acknowledged dispatch message',
    },
    404: jsonError('Dispatch message not found'),
    409: jsonError('Dispatch mailbox lifecycle conflict'),
    500: jsonError('Server error'),
  },
});

const addressDispatchMessageRoute = createRoute({
  method: 'post',
  path: '/api/dispatch/messages/{id}/address',
  tags: ['Dispatch'],
  summary: 'Address an acknowledged mailbox dispatch message',
  request: {
    params: dispatchMessageIdParamsSchema,
    body: {
      content: { 'application/json': { schema: dispatchMailboxPrincipalBodySchema } },
      required: true,
    },
  },
  responses: {
    200: {
      content: { 'application/json': { schema: dispatchMessageSchema } },
      description: 'Addressed dispatch message',
    },
    404: jsonError('Dispatch message not found'),
    409: jsonError('Dispatch mailbox lifecycle conflict'),
    500: jsonError('Server error'),
  },
});

const renewDispatchLeaseRoute = createRoute({
  method: 'post',
  path: '/api/dispatch/messages/{id}/renew-lease',
  tags: ['Dispatch'],
  summary: 'Extend the lease on a claimed dispatch message',
  request: {
    params: dispatchMessageIdParamsSchema,
    body: {
      content: { 'application/json': { schema: renewDispatchLeaseBodySchema } },
      required: true,
    },
  },
  responses: {
    200: {
      content: { 'application/json': { schema: dispatchMessageSchema } },
      description: 'Renewed dispatch message lease',
    },
    409: jsonError('Stale fencing token, not lease owner, or not claimed'),
    500: jsonError('Server error'),
  },
});

const cancelDispatchMessageRoute = createRoute({
  method: 'post',
  path: '/api/dispatch/messages/{id}/cancel',
  tags: ['Dispatch'],
  summary: 'Cancel an agent dispatch message',
  request: {
    params: dispatchMessageIdParamsSchema,
    body: {
      content: { 'application/json': { schema: dispatchSenderBodySchema } },
      required: true,
    },
  },
  responses: {
    200: {
      content: { 'application/json': { schema: dispatchMessageSchema } },
      description: 'Cancelled dispatch message',
    },
    404: jsonError('Not found'),
    500: jsonError('Server error'),
  },
});

const supersedeDispatchMessageRoute = createRoute({
  method: 'post',
  path: '/api/dispatch/messages/{id}/supersede',
  tags: ['Dispatch'],
  summary: 'Replace a still-queued dispatch message while preserving history',
  request: {
    params: dispatchMessageIdParamsSchema,
    body: {
      content: { 'application/json': { schema: supersedeDispatchMessageBodySchema } },
      required: true,
    },
  },
  responses: {
    200: {
      content: { 'application/json': { schema: dispatchMessageSchema } },
      description: 'Replacement dispatch message',
    },
    401: jsonError('Dispatch principal rejected'),
    403: jsonError('Dispatch principal forbidden'),
    404: jsonError('Not found'),
    409: jsonError('Dispatch message cannot be superseded'),
    500: jsonError('Server error'),
  },
});

const registerDispatchWorkerRoute = createRoute({
  method: 'post',
  path: '/api/dispatch/workers/register',
  tags: ['Dispatch'],
  summary: 'Register an agent dispatch worker',
  request: {
    body: {
      content: { 'application/json': { schema: registerDispatchWorkerBodySchema } },
      required: true,
    },
  },
  responses: {
    200: {
      content: { 'application/json': { schema: dispatchWorkerSchema } },
      description: 'Registered dispatch worker',
    },
    500: jsonError('Server error'),
  },
});

const heartbeatDispatchWorkerRoute = createRoute({
  method: 'post',
  path: '/api/dispatch/workers/heartbeat',
  tags: ['Dispatch'],
  summary: 'Heartbeat an agent dispatch worker',
  request: {
    body: {
      content: { 'application/json': { schema: heartbeatDispatchWorkerBodySchema } },
      required: true,
    },
  },
  responses: {
    200: {
      content: { 'application/json': { schema: dispatchWorkerSchema } },
      description: 'Heartbeat accepted',
    },
    404: jsonError('Worker not found'),
    500: jsonError('Server error'),
  },
});

const getDispatchStatusRoute = createRoute({
  method: 'get',
  path: '/api/dispatch/status',
  tags: ['Dispatch'],
  summary: 'Get truthful worker, queue, report, and handoff status',
  request: { query: dispatchStatusQuerySchema },
  responses: {
    200: {
      content: { 'application/json': { schema: dispatchStatusResponseSchema } },
      description: 'Dispatch status',
    },
    500: jsonError('Server error'),
  },
});

function dispatchPrincipalAckPath(
  principalId: string,
  deliveryMode: dispatchDb.DispatchDeliveryMode,
  credentialConfigured: boolean
): 'xo_lease' | 'operator_token' | 'principal_credential' | 'worker_claim' | 'none' {
  if (principalId === 'xo') return 'xo_lease';
  if (principalId === 'operator') return 'operator_token';
  if (deliveryMode === 'worker_poll') return 'worker_claim';
  if (
    credentialConfigured &&
    (deliveryMode === 'drain_on_start' || deliveryMode === 'notify_only')
  ) {
    return 'principal_credential';
  }
  return 'none';
}

const getDispatchPrincipalsRoute = createRoute({
  method: 'get',
  path: '/api/dispatch/principals',
  tags: ['Dispatch'],
  summary: 'List dispatch principals and the ack path each one has',
  responses: {
    200: {
      content: { 'application/json': { schema: dispatchPrincipalsResponseSchema } },
      description: 'Dispatch principals',
    },
    500: jsonError('Server error'),
  },
});

const createExecutionHandoffRoute = createRoute({
  method: 'post',
  path: '/api/dispatch/execution-handoffs',
  tags: ['Dispatch'],
  summary: 'Queue an approved local or staging execution handoff',
  request: {
    body: {
      content: { 'application/json': { schema: executionHandoffBodySchema } },
      required: true,
    },
  },
  responses: {
    200: {
      content: { 'application/json': { schema: dispatchMessageSchema } },
      description: 'Queued execution handoff',
    },
    400: jsonError('Bad request'),
    401: jsonError('Dispatch principal rejected'),
    403: jsonError('Dispatch principal forbidden'),
    500: jsonError('Server error'),
  },
});

// =========================================================================
// Board authority route configs
// =========================================================================

const acquireXoLeaseRoute = createRoute({
  method: 'post',
  path: '/api/board/xo-lease/acquire',
  tags: ['Board Authority'],
  summary: 'Acquire or take over the fenced XO lease',
  request: {
    body: {
      content: { 'application/json': { schema: xoLeaseAcquireBodySchema } },
      required: true,
    },
  },
  responses: {
    200: {
      content: { 'application/json': { schema: xoLeaseSchema } },
      description: 'Current XO lease',
    },
    401: jsonError('Board principal rejected'),
    409: jsonError('Lease conflict'),
    500: jsonError('Server error'),
  },
});

const renewXoLeaseRoute = createRoute({
  method: 'post',
  path: '/api/board/xo-lease/renew',
  tags: ['Board Authority'],
  summary: 'Renew the current fenced XO lease',
  request: {
    body: {
      content: { 'application/json': { schema: xoLeaseRenewBodySchema } },
      required: true,
    },
  },
  responses: {
    200: {
      content: { 'application/json': { schema: xoLeaseSchema } },
      description: 'Renewed XO lease',
    },
    401: jsonError('Board principal rejected'),
    409: jsonError('Stale lease token'),
    500: jsonError('Server error'),
  },
});

const releaseXoLeaseRoute = createRoute({
  method: 'post',
  path: '/api/board/xo-lease/release',
  tags: ['Board Authority'],
  summary: 'Release the current fenced XO lease',
  request: {
    body: {
      content: { 'application/json': { schema: xoLeaseReleaseBodySchema } },
      required: true,
    },
  },
  responses: {
    200: {
      content: { 'application/json': { schema: xoLeaseSchema } },
      description: 'Released XO lease',
    },
    401: jsonError('Board principal rejected'),
    409: jsonError('Stale lease token'),
    500: jsonError('Server error'),
  },
});

const currentXoLeaseRoute = createRoute({
  method: 'get',
  path: '/api/board/xo-lease/current',
  tags: ['Board Authority'],
  summary: 'Read the current unexpired XO lease',
  responses: {
    200: {
      content: { 'application/json': { schema: xoLeaseSchema.nullable() } },
      description: 'Current XO lease or null',
    },
    500: jsonError('Server error'),
  },
});

const boardRecipientRoute = createRoute({
  method: 'get',
  path: '/api/board/recipient',
  tags: ['Board Authority'],
  summary: 'Resolve the board alias to the current XO holder',
  responses: {
    200: {
      content: { 'application/json': { schema: boardRecipientResponseSchema } },
      description: 'Board recipient resolution',
    },
    500: jsonError('Server error'),
  },
});

const recordScopeApprovalRoute = createRoute({
  method: 'post',
  path: '/api/board/scope-approvals',
  tags: ['Board Authority'],
  summary: 'Record an exact-commit CE scope approval',
  request: {
    body: {
      content: { 'application/json': { schema: scopeApprovalRecordBodySchema } },
      required: true,
    },
  },
  responses: {
    200: {
      content: { 'application/json': { schema: scopeApprovalResponseSchema } },
      description: 'Existing approval',
    },
    201: {
      content: { 'application/json': { schema: scopeApprovalResponseSchema } },
      description: 'Approval recorded',
    },
    400: jsonError('Invalid request'),
    401: jsonError('Principal rejected'),
    403: jsonError('Seat not permitted'),
    409: jsonError('Conflict'),
    500: jsonError('Server error'),
  },
});

const revokeScopeApprovalRoute = createRoute({
  method: 'post',
  path: '/api/board/scope-approvals/{approval_id}/revoke',
  tags: ['Board Authority'],
  summary: 'Revoke a CE scope approval',
  request: {
    params: z.object({ approval_id: z.string().min(1) }),
    body: {
      content: { 'application/json': { schema: scopeApprovalRevokeBodySchema } },
      required: true,
    },
  },
  responses: {
    200: {
      content: { 'application/json': { schema: scopeApprovalResponseSchema } },
      description: 'Approval revoked',
    },
    400: jsonError('Invalid request'),
    401: jsonError('Principal rejected'),
    403: jsonError('Seat not permitted'),
    404: jsonError('Approval not found'),
    409: jsonError('Conflict'),
    500: jsonError('Server error'),
  },
});

const readScopeApprovalRoute = createRoute({
  method: 'get',
  path: '/api/public/board/scope-approvals',
  tags: ['Board Authority'],
  summary: 'Read an exact-commit CE scope approval decision',
  request: { query: scopeApprovalPublicReadQuerySchema },
  responses: {
    200: {
      content: { 'application/json': { schema: scopeApprovalPublicReadResponseSchema } },
      description: 'Decision',
    },
    400: {
      content: { 'application/json': { schema: scopeApprovalPublicReadResponseSchema } },
      description: 'Invalid query',
    },
    500: {
      content: { 'application/json': { schema: scopeApprovalPublicReadResponseSchema } },
      description: 'Store error',
    },
  },
});

// =========================================================================
// Execution claim route configs (M-27B)
// =========================================================================

const acquireExecutionClaimRoute = createRoute({
  method: 'post',
  path: '/api/board/execution-claims/acquire',
  tags: ['Execution Claims'],
  summary: 'Acquire, take over, or reactivate a fenced execution claim',
  request: {
    body: {
      content: { 'application/json': { schema: acquireExecutionClaimBodySchema } },
      required: true,
    },
  },
  responses: {
    200: {
      content: { 'application/json': { schema: acquireExecutionClaimResponseSchema } },
      description: 'Existing claim for the same action identity',
    },
    201: {
      content: { 'application/json': { schema: acquireExecutionClaimResponseSchema } },
      description: 'New, taken-over, or reactivated claim',
    },
    400: jsonError('Validation failed'),
    401: jsonError('Board principal or holder rejected'),
    409: jsonError('Claim conflict or reconciliation required'),
    500: jsonError('Server error'),
  },
});

const renewExecutionClaimRoute = createRoute({
  method: 'post',
  path: '/api/board/execution-claims/{claim_id}/renew',
  tags: ['Execution Claims'],
  summary: 'Renew a current execution claim',
  request: {
    params: executionClaimIdParamsSchema,
    body: {
      content: { 'application/json': { schema: renewExecutionClaimBodySchema } },
      required: true,
    },
  },
  responses: {
    200: {
      content: { 'application/json': { schema: renewExecutionClaimResponseSchema } },
      description: 'Renewed claim',
    },
    401: jsonError('Board principal or holder rejected'),
    404: jsonError('Claim not found'),
    409: jsonError('Stale fence'),
    500: jsonError('Server error'),
  },
});

const preEffectExecutionClaimRoute = createRoute({
  method: 'post',
  path: '/api/board/execution-claims/{claim_id}/pre-effect',
  tags: ['Execution Claims'],
  summary: 'Atomically arm a reconciliation-required effect attempt',
  request: {
    params: executionClaimIdParamsSchema,
    body: {
      content: { 'application/json': { schema: executionFenceBodySchema } },
      required: true,
    },
  },
  responses: {
    200: {
      content: { 'application/json': { schema: preEffectResponseSchema } },
      description: 'Pre-effect permission granted after arm commit',
    },
    401: jsonError('Board principal or holder rejected'),
    404: jsonError('Claim not found'),
    409: jsonError('Stale fence or reconciliation required'),
    500: jsonError('Server error'),
  },
});

const reconciliationRequiredExecutionClaimRoute = createRoute({
  method: 'post',
  path: '/api/board/execution-claims/{claim_id}/reconciliation-required',
  tags: ['Execution Claims'],
  summary: 'Record an uncertain external outcome and block the claim',
  request: {
    params: executionClaimIdParamsSchema,
    body: {
      content: { 'application/json': { schema: reconciliationRequiredBodySchema } },
      required: true,
    },
  },
  responses: {
    200: {
      content: { 'application/json': { schema: reconciliationRequiredResponseSchema } },
      description: 'Reconciliation required recorded',
    },
    401: jsonError('Board principal or holder rejected'),
    404: jsonError('Claim not found'),
    409: jsonError('Effect attempt mismatch or stale fence'),
    500: jsonError('Server error'),
  },
});

const reconcileExecutionClaimRoute = createRoute({
  method: 'post',
  path: '/api/board/execution-claims/{claim_id}/reconcile',
  tags: ['Execution Claims'],
  summary: 'Resolve a reconciliation-required claim with live-state evidence',
  request: {
    params: executionClaimIdParamsSchema,
    body: {
      content: { 'application/json': { schema: reconcileExecutionClaimBodySchema } },
      required: true,
    },
  },
  responses: {
    200: {
      content: { 'application/json': { schema: reconcileExecutionClaimResponseSchema } },
      description: 'Reconciliation resolved',
    },
    400: jsonError('Validation failed'),
    401: jsonError('Board principal or holder rejected'),
    404: jsonError('Claim not found'),
    409: jsonError('Effect attempt mismatch or stale fence'),
    500: jsonError('Server error'),
  },
});

const releaseExecutionClaimRoute = createRoute({
  method: 'post',
  path: '/api/board/execution-claims/{claim_id}/release',
  tags: ['Execution Claims'],
  summary: 'Release a current execution claim without deleting history',
  request: {
    params: executionClaimIdParamsSchema,
    body: {
      content: { 'application/json': { schema: executionFenceBodySchema } },
      required: true,
    },
  },
  responses: {
    200: {
      content: { 'application/json': { schema: releaseExecutionClaimResponseSchema } },
      description: 'Released claim',
    },
    401: jsonError('Board principal or holder rejected'),
    404: jsonError('Claim not found'),
    409: jsonError('Stale fence or reconciliation required'),
    500: jsonError('Server error'),
  },
});

const completeExecutionClaimRoute = createRoute({
  method: 'post',
  path: '/api/board/execution-claims/{claim_id}/complete',
  tags: ['Execution Claims'],
  summary: 'Complete an armed execution claim with structured evidence',
  request: {
    params: executionClaimIdParamsSchema,
    body: {
      content: { 'application/json': { schema: completeExecutionClaimBodySchema } },
      required: true,
    },
  },
  responses: {
    200: {
      content: { 'application/json': { schema: completeExecutionClaimResponseSchema } },
      description: 'Completed claim',
    },
    400: jsonError('Validation failed'),
    401: jsonError('Board principal or holder rejected'),
    404: jsonError('Claim not found'),
    409: jsonError('Effect attempt mismatch or stale fence'),
    500: jsonError('Server error'),
  },
});

const getExecutionClaimRoute = createRoute({
  method: 'get',
  path: '/api/board/execution-claims',
  tags: ['Execution Claims'],
  summary: 'Read an execution claim by exact action identity',
  request: { query: getExecutionClaimQuerySchema },
  responses: {
    200: {
      content: { 'application/json': { schema: getExecutionClaimResponseSchema } },
      description: 'Execution claim',
    },
    404: jsonError('Claim not found'),
    500: jsonError('Server error'),
  },
});

// =========================================================================
// M-31 Overseer merge-steward substrate route configs (M-42 Slice 2)
// =========================================================================

const registerM31SnapshotRoute = createRoute({
  method: 'post',
  path: '/api/overseer/m31/snapshots',
  tags: ['Overseer M31'],
  summary: 'Register an immutable M-31 live-state snapshot with sorted membership',
  request: {
    body: {
      content: { 'application/json': { schema: registerM31SnapshotBodySchema } },
      required: true,
    },
  },
  responses: {
    201: {
      content: { 'application/json': { schema: m31SnapshotResponseSchema } },
      description: 'Registered snapshot',
    },
    400: jsonError('Validation failed'),
    401: jsonError('Board principal rejected'),
    500: jsonError('Server error'),
  },
});

const getM31SnapshotRoute = createRoute({
  method: 'get',
  path: '/api/overseer/m31/snapshots/{snapshot_id}',
  tags: ['Overseer M31'],
  summary: 'Read an immutable M-31 snapshot and its sorted members',
  request: { params: m31SnapshotIdParamsSchema },
  responses: {
    200: {
      content: { 'application/json': { schema: m31SnapshotResponseSchema } },
      description: 'Snapshot',
    },
    401: jsonError('Board principal rejected'),
    404: jsonError('Snapshot not found'),
    500: jsonError('Server error'),
  },
});

const appendM31DiscrepancyRoute = createRoute({
  method: 'post',
  path: '/api/overseer/m31/snapshots/{snapshot_id}/discrepancies',
  tags: ['Overseer M31'],
  summary: 'Append an M-31 discrepancy without mutating prior evidence',
  request: {
    params: m31SnapshotIdParamsSchema,
    body: {
      content: { 'application/json': { schema: appendM31DiscrepancyBodySchema } },
      required: true,
    },
  },
  responses: {
    201: {
      content: { 'application/json': { schema: m31DiscrepancyResponseSchema } },
      description: 'Appended discrepancy',
    },
    400: jsonError('Validation failed'),
    401: jsonError('Board principal rejected'),
    500: jsonError('Server error'),
  },
});

const createM31ProposalRoute = createRoute({
  method: 'post',
  path: '/api/overseer/m31/proposals',
  tags: ['Overseer M31'],
  summary: 'Create an immutable, expiring, exact-state M-31 action proposal',
  request: {
    body: {
      content: { 'application/json': { schema: createM31ProposalBodySchema } },
      required: true,
    },
  },
  responses: {
    201: {
      content: { 'application/json': { schema: m31ProposalResponseSchema } },
      description: 'Created proposal',
    },
    400: jsonError('Validation failed'),
    401: jsonError('Board principal rejected'),
    409: jsonError('Evidence, chain, or discrepancy failure'),
    500: jsonError('Server error'),
  },
});

const getM31ProposalRoute = createRoute({
  method: 'get',
  path: '/api/overseer/m31/proposals/{proposal_id}',
  tags: ['Overseer M31'],
  summary: 'Read an M-31 action proposal by exact identity',
  request: { params: m31ProposalIdParamsSchema },
  responses: {
    200: {
      content: { 'application/json': { schema: m31ProposalResponseSchema } },
      description: 'Proposal',
    },
    401: jsonError('Board principal rejected'),
    404: jsonError('Proposal not found'),
    500: jsonError('Server error'),
  },
});

const compareAndConsumeM31ProposalRoute = createRoute({
  method: 'post',
  path: '/api/overseer/m31/proposals/{proposal_id}/compare-and-consume',
  tags: ['Overseer M31'],
  summary: 'Final exact live-state comparison and single-use permit issuance',
  request: {
    params: m31ProposalIdParamsSchema,
    body: {
      content: { 'application/json': { schema: compareAndConsumeM31BodySchema } },
      required: true,
    },
  },
  responses: {
    200: {
      content: { 'application/json': { schema: m31PermitResponseSchema } },
      description: 'Permit issued',
    },
    400: jsonError('Validation failed'),
    401: jsonError('Board principal rejected'),
    403: jsonError('Capability gate denied'),
    404: jsonError('Proposal not found'),
    409: jsonError('Typed comparison or single-use failure'),
    500: jsonError('Server error'),
  },
});

const listOperatorCardsRoute = createRoute({
  method: 'get',
  path: '/api/overseer/operator-cards',
  tags: ['Overseer Briefing'],
  summary: 'List immutable operator cards and derived delivery state',
  request: { query: operatorCardListQuerySchema },
  responses: {
    200: {
      content: { 'application/json': { schema: operatorCardListResponseSchema } },
      description: 'Operator-card feed',
    },
    401: jsonError('Board principal rejected'),
    500: jsonError('Server error'),
  },
});

const getOperatorCardRoute = createRoute({
  method: 'get',
  path: '/api/overseer/operator-cards/{card_id}',
  tags: ['Overseer Briefing'],
  summary: 'Read one immutable operator card and append-only receipts',
  request: { params: operatorCardParamsSchema },
  responses: {
    200: {
      content: { 'application/json': { schema: operatorCardResponseSchema } },
      description: 'Operator card',
    },
    401: jsonError('Board principal rejected'),
    404: jsonError('Operator card not found'),
    500: jsonError('Server error'),
  },
});

// =========================================================================
// Codebase route configs
// =========================================================================

const listCodebasesRoute = createRoute({
  method: 'get',
  path: '/api/codebases',
  tags: ['Codebases'],
  summary: 'List registered codebases',
  responses: {
    200: {
      content: { 'application/json': { schema: codebaseListResponseSchema } },
      description: 'OK',
    },
    500: jsonError('Server error'),
  },
});

const getCodebaseRoute = createRoute({
  method: 'get',
  path: '/api/codebases/{id}',
  tags: ['Codebases'],
  summary: 'Get a codebase by ID',
  request: { params: codebaseIdParamsSchema },
  responses: {
    200: {
      content: { 'application/json': { schema: codebaseSchema } },
      description: 'Codebase',
    },
    404: jsonError('Not found'),
    500: jsonError('Server error'),
  },
});

const addCodebaseRoute = createRoute({
  method: 'post',
  path: '/api/codebases',
  tags: ['Codebases'],
  summary: 'Register a codebase (clone from URL or register local path)',
  request: {
    body: {
      content: { 'application/json': { schema: addCodebaseBodySchema } },
      required: true,
    },
  },
  responses: {
    200: {
      content: { 'application/json': { schema: codebaseSchema } },
      description: 'Codebase already existed',
    },
    201: {
      content: { 'application/json': { schema: codebaseSchema } },
      description: 'Codebase created',
    },
    400: jsonError('Bad request'),
    500: jsonError('Server error'),
  },
});

const updateCodebaseRoute = createRoute({
  method: 'patch',
  path: '/api/codebases/{id}',
  tags: ['Codebases'],
  summary: 'Edit a codebase registration',
  request: {
    params: codebaseIdParamsSchema,
    body: {
      content: { 'application/json': { schema: updateCodebaseBodySchema } },
      required: true,
    },
  },
  responses: {
    200: {
      content: { 'application/json': { schema: codebaseSchema } },
      description: 'Updated codebase',
    },
    400: jsonError('Bad request'),
    404: jsonError('Not found'),
    409: jsonError('Repository URL cannot be resolved to GitHub'),
    422: jsonError('Branch not found on remote'),
    502: jsonError('Branch verification unavailable'),
    500: jsonError('Server error'),
  },
});

const deleteCodebaseRoute = createRoute({
  method: 'delete',
  path: '/api/codebases/{id}',
  tags: ['Codebases'],
  summary: 'Delete a codebase and clean up associated resources',
  request: { params: codebaseIdParamsSchema },
  responses: {
    200: {
      content: { 'application/json': { schema: deleteCodebaseResponseSchema } },
      description: 'Deleted',
    },
    404: jsonError('Not found'),
    500: jsonError('Server error'),
  },
});

// =========================================================================
// Codebase env var route configs
// =========================================================================

const listEnvVarsRoute = createRoute({
  method: 'get',
  path: '/api/codebases/{id}/env',
  tags: ['Codebases'],
  summary: 'List env vars for a codebase',
  request: { params: codebaseIdParamsSchema },
  responses: {
    200: {
      content: { 'application/json': { schema: codebaseEnvVarsResponseSchema } },
      description: 'Env vars for codebase',
    },
    404: jsonError('Codebase not found'),
  },
});

const setEnvVarRoute = createRoute({
  method: 'put',
  path: '/api/codebases/{id}/env',
  tags: ['Codebases'],
  summary: 'Set (upsert) an env var for a codebase',
  request: {
    params: codebaseIdParamsSchema,
    body: { content: { 'application/json': { schema: setEnvVarBodySchema } } },
  },
  responses: {
    200: {
      content: { 'application/json': { schema: envVarMutationResponseSchema } },
      description: 'Env var set',
    },
    404: jsonError('Codebase not found'),
  },
});

const deleteEnvVarRoute = createRoute({
  method: 'delete',
  path: '/api/codebases/{id}/env/{key}',
  tags: ['Codebases'],
  summary: 'Delete an env var from a codebase',
  request: { params: codebaseEnvVarParamsSchema },
  responses: {
    200: {
      content: { 'application/json': { schema: envVarMutationResponseSchema } },
      description: 'Env var deleted',
    },
    404: jsonError('Codebase not found'),
  },
});

// =========================================================================
// Workflow run route configs
// =========================================================================

const runWorkflowRoute = createRoute({
  method: 'post',
  path: '/api/workflows/{name}/run',
  tags: ['Workflows'],
  summary: 'Run a workflow via the orchestrator',
  request: {
    params: z.object({ name: z.string() }),
    body: {
      content: { 'application/json': { schema: runWorkflowBodySchema } },
      required: true,
    },
  },
  responses: {
    200: {
      content: { 'application/json': { schema: dispatchResponseSchema } },
      description: 'Accepted',
    },
    400: jsonError('Bad request'),
    500: jsonError('Server error'),
    503: jsonError('Cauldron draining'),
  },
});

const getDashboardRunsRoute = createRoute({
  method: 'get',
  path: '/api/dashboard/runs',
  tags: ['Workflows'],
  summary: 'List enriched workflow runs for the Command Center dashboard',
  request: { query: dashboardRunsQuerySchema },
  responses: {
    200: {
      content: { 'application/json': { schema: dashboardRunsResponseSchema } },
      description: 'OK',
    },
    500: jsonError('Server error'),
  },
});

const getWorkflowRunByWorkerRoute = createRoute({
  method: 'get',
  path: '/api/workflows/runs/by-worker/{platformId}',
  tags: ['Workflows'],
  summary: 'Look up a workflow run by its worker conversation platform ID',
  request: { params: z.object({ platformId: z.string() }) },
  responses: {
    200: {
      content: { 'application/json': { schema: workflowRunByWorkerResponseSchema } },
      description: 'Workflow run',
    },
    404: jsonError('Not found'),
    500: jsonError('Server error'),
  },
});

const listWorkflowRunsRoute = createRoute({
  method: 'get',
  path: '/api/workflows/runs',
  tags: ['Workflows'],
  summary: 'List workflow runs',
  request: { query: workflowRunsQuerySchema },
  responses: {
    200: {
      content: { 'application/json': { schema: workflowRunListResponseSchema } },
      description: 'OK',
    },
    500: jsonError('Server error'),
  },
});

/**
 * Compute the derived Max-20x quota-window summary returned alongside the
 * paginated runs list.
 *
 * `windowTokens` is a FULL-WINDOW aggregation (NOT limited to the current
 * page of runs). It is sourced from `workflowDb.sumWorkflowTokensInWindow`,
 * which sums `metadata.total_tokens` across every non-archived run whose
 * activity timestamp (`COALESCE(last_activity_at, started_at)`) falls inside
 * the rolling window. This prevents under-reporting when in-window runs spill
 * past the runs-list pagination LIMIT (default 50, max 200).
 *
 * `MAX20X_WINDOW_TOKENS` and `MAX20X_WINDOW_HOURS` are read from process.env at
 * call time (NOT at module load) so test overrides via
 * `process.env['MAX20X_...'] = '...'` take effect without `mock.module()` or
 * a module reload. Default window length: 5 hours (a rough proxy for the
 * Max-20x rolling rate-limit window, NOT a billed quota). `windowBudget` is
 * `null` when `MAX20X_WINDOW_TOKENS` is unset -- the runs API still surfaces
 * `windowTokens` in that case (raw-first fallback). Any UI rendering MUST
 * label these values as estimated.
 */
function getQuotaWindowParams(): {
  windowBudget: number | null;
  windowStartMs: number;
  windowResetAt: string;
} {
  const rawBudget = process.env.MAX20X_WINDOW_TOKENS;
  const windowBudget =
    rawBudget !== undefined && rawBudget !== '' && !Number.isNaN(Number(rawBudget))
      ? Number(rawBudget)
      : null;
  const rawHours = process.env.MAX20X_WINDOW_HOURS;
  const windowHours =
    rawHours !== undefined && rawHours !== '' && !Number.isNaN(Number(rawHours))
      ? Number(rawHours)
      : 5;
  const now = Date.now();
  const windowMs = windowHours * 60 * 60 * 1000;
  // Rolling window: the reset point is when content entering the window right
  // now would age out (now + windowHours). This is an estimate; the real
  // Max-20x boundary is not exposed to us.
  return {
    windowBudget,
    windowStartMs: now - windowMs,
    windowResetAt: new Date(now + windowMs).toISOString(),
  };
}

async function computeQuotaWindow(codebaseId?: string): Promise<{
  windowTokens: number;
  windowBudget: number | null;
  windowResetAt: string;
}> {
  const { windowBudget, windowStartMs, windowResetAt } = getQuotaWindowParams();
  let windowTokens = 0;
  try {
    windowTokens = await workflowDb.sumWorkflowTokensInWindow({
      sinceMs: windowStartMs,
      codebaseId,
    });
  } catch (err) {
    // Raw-first fallback: a failure to aggregate must NOT take down the runs
    // list (the quota summary is auxiliary). Surface 0 + log; the page-of-runs
    // response itself is still useful without the quota line.
    getLog().error({ err }, 'quota_window_sum_failed');
    windowTokens = 0;
  }
  return { windowTokens, windowBudget, windowResetAt };
}

const cancelWorkflowRunRoute = createRoute({
  method: 'post',
  path: '/api/workflows/runs/{runId}/cancel',
  tags: ['Workflows'],
  summary: 'Cancel a workflow run',
  request: {
    params: z.object({ runId: z.string() }),
    body: {
      content: { 'application/json': { schema: cancelWorkflowRunBodySchema } },
      required: false,
    },
  },
  responses: {
    200: {
      content: { 'application/json': { schema: cancelWorkflowRunResponseSchema } },
      description: 'Cancelled',
    },
    400: jsonError('Bad request'),
    404: jsonError('Not found'),
    409: jsonError('Already cancelled'),
    422: jsonError('Cannot cancel a terminal run'),
    500: jsonError('Server error'),
  },
});

const pauseWorkflowRunRoute = createRoute({
  method: 'post',
  path: '/api/workflows/runs/{runId}/pause',
  tags: ['Workflows'],
  summary: 'Pause a running workflow run (operator-triggered)',
  request: {
    params: z.object({ runId: z.string() }),
    body: {
      content: { 'application/json': { schema: pauseWorkflowRunBodySchema } },
      required: false,
    },
  },
  responses: {
    200: {
      content: { 'application/json': { schema: pauseWorkflowRunResponseSchema } },
      description: 'Paused',
    },
    400: jsonError('Bad request'),
    404: jsonError('Not found'),
    409: jsonError('Already paused'),
    422: jsonError('Cannot pause a terminal run'),
    500: jsonError('Server error'),
  },
});

// Smart Cauldron frontier-approval gate (WO-HARNESS-FRONTIER-CLIMB-APPROVAL-GATE-01).
// An automatic climb into a premium tier pauses instead of firing; these two
// endpoints let an operator resolve the pause. Auth is the global /api/*
// operator-token middleware.
const approveFrontierRoute = createRoute({
  method: 'post',
  path: '/api/cascades/{cascadeId}/approve-frontier',
  tags: ['Cascades'],
  summary: 'Approve a paused premium-tier climb (resume + fire exactly once)',
  request: {
    params: z.object({ cascadeId: z.string() }),
  },
  responses: {
    200: {
      content: { 'application/json': { schema: cascadeFrontierApprovalResponseSchema } },
      description: 'Approved (resumed) or idempotent no-op if already resolved',
    },
    404: jsonError('Cascade not found'),
    422: jsonError('Cascade is not awaiting frontier approval'),
    500: jsonError('Server error'),
  },
});

const rejectFrontierRoute = createRoute({
  method: 'post',
  path: '/api/cascades/{cascadeId}/reject-frontier',
  tags: ['Cascades'],
  summary: 'Reject a paused premium-tier climb (terminate as needs-human, no fire)',
  request: {
    params: z.object({ cascadeId: z.string() }),
    body: {
      content: { 'application/json': { schema: rejectFrontierBodySchema } },
      required: false,
    },
  },
  responses: {
    200: {
      content: { 'application/json': { schema: cascadeFrontierApprovalResponseSchema } },
      description: 'Rejected or idempotent no-op if already resolved',
    },
    404: jsonError('Cascade not found'),
    422: jsonError('Cascade is not awaiting frontier approval'),
    500: jsonError('Server error'),
  },
});

const adminThrottleRoute = createRoute({
  method: 'post',
  path: '/api/admin/throttle',
  tags: ['Admin'],
  summary: 'Engage or release the global Claude provider throttle gate',
  request: {
    body: { content: { 'application/json': { schema: throttleBodySchema } } },
  },
  responses: {
    200: {
      content: { 'application/json': { schema: throttleResponseSchema } },
      description: 'Throttle state updated',
    },
    400: jsonError('Bad request'),
    500: jsonError('Server error'),
  },
});

const getAdminThrottleRoute = createRoute({
  method: 'get',
  path: '/api/admin/throttle',
  tags: ['Admin'],
  summary: 'Read the current global Claude provider throttle state',
  responses: {
    200: {
      content: { 'application/json': { schema: throttleResponseSchema } },
      description: 'Current throttle state',
    },
    500: jsonError('Server error'),
  },
});

const getFuelglassSeatsRoute = createRoute({
  method: 'get',
  path: '/api/fuelglass/seats',
  tags: ['Admin'],
  summary: 'Read measured subscription seat usage',
  responses: {
    200: {
      content: { 'application/json': { schema: fuelglassSeatsResponseSchema } },
      description: 'Current seat readings and cutoff',
    },
    500: jsonError('Server error'),
  },
});

const postFuelglassCutoffRoute = createRoute({
  method: 'post',
  path: '/api/fuelglass/cutoff',
  tags: ['Admin'],
  summary: 'Set or clear the subscription seat cutoff override',
  request: {
    body: { content: { 'application/json': { schema: fuelglassCutoffBodySchema } } },
  },
  responses: {
    200: {
      content: { 'application/json': { schema: fuelglassCutoffResponseSchema } },
      description: 'Cutoff updated',
    },
    400: jsonError('Bad request'),
    500: jsonError('Server error'),
  },
});

const postFuelglassReadingRoute = createRoute({
  method: 'post',
  path: '/api/fuelglass/readings',
  tags: ['Admin'],
  summary: 'Store a desktop-pushed cursor seat reading',
  request: {
    // Ref, not the Zod schema: OpenAPI still publishes the strict six fields,
    // and no body validator runs before the handler's raw credential scan.
    body: {
      content: {
        'application/json': {
          schema: { $ref: '#/components/schemas/FuelglassReadingPushBody' },
        },
      },
      required: true,
    },
  },
  responses: {
    200: {
      content: { 'application/json': { schema: fuelglassReadingPostResponseSchema } },
      description: 'Reading stored',
    },
    400: jsonError('Bad request'),
    500: jsonError('Server error'),
  },
});

const getFuelglassReadingRoute = createRoute({
  method: 'get',
  path: '/api/fuelglass/readings/cursor',
  tags: ['Admin'],
  summary: 'Read the latest pushed cursor seat reading',
  responses: {
    200: {
      content: { 'application/json': { schema: fuelglassReadingGetResponseSchema } },
      description: 'Latest cursor reading and freshness',
    },
    500: jsonError('Server error'),
  },
});

const adminDrainRoute = createRoute({
  method: 'post',
  path: '/api/admin/drain',
  tags: ['Admin'],
  summary: 'Enable or disable durable Cauldron drain mode',
  request: {
    body: { content: { 'application/json': { schema: drainBodySchema } } },
  },
  responses: {
    200: {
      content: { 'application/json': { schema: drainResponseSchema } },
      description: 'Drain state updated',
    },
    400: jsonError('Bad request'),
    500: jsonError('Server error'),
  },
});

const getAdminDrainRoute = createRoute({
  method: 'get',
  path: '/api/admin/drain',
  tags: ['Admin'],
  summary: 'Read durable Cauldron drain mode and active work',
  responses: {
    200: {
      content: { 'application/json': { schema: drainResponseSchema } },
      description: 'Current drain state',
    },
    500: jsonError('Server error'),
  },
});

const getCanarySnapshotRoute = createRoute({
  method: 'get',
  path: '/api/admin/canary/snapshot',
  tags: ['Admin'],
  summary: 'Read immutable Smart Cauldron canary planning facts',
  request: { query: canarySnapshotQuerySchema },
  responses: {
    200: {
      content: { 'application/json': { schema: canarySnapshotResponseSchema } },
      description: 'Read-only canary snapshot',
    },
    400: jsonError('Bad request'),
    500: jsonError('Server error'),
  },
});

const cancelStaleWorkflowRunsRoute = createRoute({
  method: 'post',
  path: '/api/workflows/runs/cancel-stale',
  tags: ['Workflows'],
  summary: 'Cancel all stale running workflow runs (default: idle > 30 minutes)',
  responses: {
    200: {
      content: { 'application/json': { schema: cancelStaleRunsResponseSchema } },
      description: 'OK',
    },
    500: jsonError('Server error'),
  },
});

const resumeWorkflowRunRoute = createRoute({
  method: 'post',
  path: '/api/workflows/runs/{runId}/resume',
  tags: ['Workflows'],
  summary: 'Resume a failed workflow run (re-run auto-resumes from completed nodes)',
  request: { params: z.object({ runId: z.string() }) },
  responses: {
    200: {
      content: { 'application/json': { schema: workflowRunActionResponseSchema } },
      description: 'Resumed',
    },
    400: jsonError('Bad request'),
    404: jsonError('Not found'),
    500: jsonError('Server error'),
  },
});

const abandonWorkflowRunRoute = createRoute({
  method: 'post',
  path: '/api/workflows/runs/{runId}/abandon',
  tags: ['Workflows'],
  summary: 'Abandon a workflow run (mark as failed)',
  request: { params: z.object({ runId: z.string() }) },
  responses: {
    200: {
      content: { 'application/json': { schema: workflowRunActionResponseSchema } },
      description: 'Abandoned',
    },
    400: jsonError('Bad request'),
    404: jsonError('Not found'),
    500: jsonError('Server error'),
  },
});

const approveWorkflowRunRoute = createRoute({
  method: 'post',
  path: '/api/workflows/runs/{runId}/approve',
  tags: ['Workflows'],
  summary: 'Approve a paused workflow run',
  request: {
    params: z.object({ runId: z.string() }),
    body: { content: { 'application/json': { schema: approveWorkflowRunBodySchema } } },
  },
  responses: {
    200: {
      content: { 'application/json': { schema: workflowRunActionResponseSchema } },
      description: 'Approved',
    },
    400: jsonError('Bad request'),
    404: jsonError('Not found'),
    500: jsonError('Server error'),
  },
});

const rejectWorkflowRunRoute = createRoute({
  method: 'post',
  path: '/api/workflows/runs/{runId}/reject',
  tags: ['Workflows'],
  summary: 'Reject a paused workflow run',
  request: {
    params: z.object({ runId: z.string() }),
    body: { content: { 'application/json': { schema: rejectWorkflowRunBodySchema } } },
  },
  responses: {
    200: {
      content: { 'application/json': { schema: workflowRunActionResponseSchema } },
      description: 'Rejected',
    },
    400: jsonError('Bad request'),
    404: jsonError('Not found'),
    500: jsonError('Server error'),
  },
});

const deleteWorkflowRunRoute = createRoute({
  method: 'delete',
  path: '/api/workflows/runs/{runId}',
  tags: ['Workflows'],
  summary: 'Delete a workflow run and its events',
  request: { params: z.object({ runId: z.string() }) },
  responses: {
    200: {
      content: { 'application/json': { schema: workflowRunActionResponseSchema } },
      description: 'Deleted',
    },
    400: jsonError('Bad request'),
    404: jsonError('Not found'),
    500: jsonError('Server error'),
  },
});

const getWorkflowRunRoute = createRoute({
  method: 'get',
  path: '/api/workflows/runs/{runId}',
  tags: ['Workflows'],
  summary: 'Get workflow run details with events',
  request: { params: z.object({ runId: z.string() }) },
  responses: {
    200: {
      content: { 'application/json': { schema: workflowRunDetailSchema } },
      description: 'Workflow run detail',
    },
    404: jsonError('Not found'),
    500: jsonError('Server error'),
  },
});

const getNodeEventsRoute = createRoute({
  method: 'get',
  path: '/api/workflows/runs/{runId}/nodes/{nodeId}/events',
  tags: ['Workflows'],
  summary: 'Get the last N events for a single node in a workflow run',
  request: {
    params: z.object({ runId: z.string(), nodeId: z.string() }),
    query: nodeEventsQuerySchema,
  },
  responses: {
    200: {
      content: { 'application/json': { schema: nodeEventsResponseSchema } },
      description: 'Recent events for the node (newest first)',
    },
    404: jsonError('Not found'),
    500: jsonError('Server error'),
  },
});

// Archive/unarchive/bulk-archive/bulk-delete routes -- registered before {runId} routes
// to prevent literal paths from matching as runId param values.

const archiveWorkflowRunRoute = createRoute({
  method: 'post',
  path: '/api/workflows/runs/{runId}/archive',
  tags: ['Workflows'],
  summary: 'Archive a workflow run (hide from default dashboard view)',
  request: {
    params: z.object({ runId: z.string() }),
    body: { content: { 'application/json': { schema: archiveWorkflowRunBodySchema } } },
  },
  responses: {
    200: {
      content: { 'application/json': { schema: workflowRunActionResponseSchema } },
      description: 'Archived',
    },
    400: jsonError('Bad request'),
    404: jsonError('Not found'),
    500: jsonError('Server error'),
  },
});

const unarchiveWorkflowRunRoute = createRoute({
  method: 'post',
  path: '/api/workflows/runs/{runId}/unarchive',
  tags: ['Workflows'],
  summary: 'Unarchive a workflow run (restore to default dashboard view)',
  request: {
    params: z.object({ runId: z.string() }),
    body: { content: { 'application/json': { schema: unarchiveWorkflowRunBodySchema } } },
  },
  responses: {
    200: {
      content: { 'application/json': { schema: workflowRunActionResponseSchema } },
      description: 'Unarchived',
    },
    404: jsonError('Not found'),
    500: jsonError('Server error'),
  },
});

const bulkArchiveWorkflowRunsRoute = createRoute({
  method: 'post',
  path: '/api/workflows/runs/bulk-archive',
  tags: ['Workflows'],
  summary: 'Bulk-archive workflow runs by status',
  request: {
    body: { content: { 'application/json': { schema: bulkArchiveBodySchema } } },
  },
  responses: {
    200: {
      content: { 'application/json': { schema: bulkArchiveResponseSchema } },
      description: 'Bulk archived',
    },
    400: jsonError('Bad request'),
    500: jsonError('Server error'),
  },
});

const bulkDeleteFailedRunsRoute = createRoute({
  method: 'delete',
  path: '/api/workflows/runs/bulk-failed',
  tags: ['Workflows'],
  summary: 'Bulk-delete archived failed runs (permanent). Use dryRun=true to preview.',
  request: {
    query: z.object({
      dryRun: z.string().optional(),
      olderThan: z.string().optional(),
    }),
  },
  responses: {
    200: {
      content: { 'application/json': { schema: bulkDeleteFailedResponseSchema } },
      description: 'Bulk deleted (or dry run preview)',
    },
    400: jsonError('Invalid olderThan duration or timestamp'),
    500: jsonError('Server error'),
  },
});

// =========================================================================
// Config / health route configs
// =========================================================================

const getConfigRoute = createRoute({
  method: 'get',
  path: '/api/config',
  tags: ['System'],
  summary: 'Get read-only configuration (safe subset)',
  responses: {
    200: {
      content: {
        'application/json': {
          schema: configResponseSchema,
        },
      },
      description: 'Configuration',
    },
    500: jsonError('Server error'),
  },
});

const patchAssistantConfigRoute = createRoute({
  method: 'patch',
  path: '/api/config/assistants',
  tags: ['System'],
  summary: 'Update assistant configuration',
  request: {
    body: {
      content: { 'application/json': { schema: updateAssistantConfigBodySchema } },
      required: true,
    },
  },
  responses: {
    200: {
      content: { 'application/json': { schema: updateAssistantConfigResponseSchema } },
      description: 'Updated configuration',
    },
    400: jsonError('Invalid request body'),
    500: jsonError('Server error'),
  },
});

const getProvidersRoute = createRoute({
  method: 'get',
  path: '/api/providers',
  tags: ['System'],
  summary: 'List registered AI providers',
  responses: {
    200: {
      content: { 'application/json': { schema: providerListResponseSchema } },
      description: 'List of registered providers',
    },
  },
});

const getCodebaseEnvironmentsRoute = createRoute({
  method: 'get',
  path: '/api/codebases/{id}/environments',
  tags: ['Codebases'],
  summary: 'List isolation environments for a codebase',
  request: { params: codebaseIdParamsSchema },
  responses: {
    200: {
      content: { 'application/json': { schema: codebaseEnvironmentsResponseSchema } },
      description: 'List of isolation environments',
    },
    404: jsonError('Codebase not found'),
    500: jsonError('Server error'),
  },
});

const getHealthRoute = createRoute({
  method: 'get',
  path: '/api/health',
  tags: ['System'],
  summary: 'Health check',
  responses: {
    200: {
      content: {
        'application/json': {
          schema: z
            .object({
              status: z.string(),
              adapter: z.string(),
              concurrency: z.record(z.unknown()),
              runningWorkflows: z.number(),
              version: z.string().optional(),
              is_docker: z.boolean(),
              activePlatforms: z.array(z.string()).optional(),
              overseer: z
                .object({
                  status: z.string(),
                  watcher: z.string(),
                  adapter: z.string(),
                  emergency_stop: z.boolean(),
                  capability_flags: z.record(z.boolean()),
                  circuit_states: z.record(z.string()),
                  last_action_at: z.string().nullable(),
                  last_verdict_at: z.string().nullable(),
                  blocking_reasons: z.array(z.string()),
                })
                .optional(),
            })
            .openapi('HealthResponse'),
        },
      },
      description: 'Health status',
    },
  },
});

// Per-resource metric shapes. The collector (separate WO
// WO-INFRA-HOST-METRICS-COLLECTOR-01 in bdc-xo) writes this JSON file.
// Per-field numeric values are nullable when the collector reads the
// section but cannot sample a specific value (e.g. df returned but the
// "used" column was unreadable); the whole field is null when the
// resource section is missing from the file entirely. The schema MUST
// express both states so the generated API contract matches what the
// collector can actually emit -- and the handler validates parsed JSON
// against this schema before returning it.
const diskMetricSchema = z
  .object({
    used_gb: z.number().nullable(),
    total_gb: z.number().nullable(),
    pct: z.number().nullable(),
  })
  .nullable();
const cpuMetricSchema = z
  .object({
    pct: z.number().nullable(),
  })
  .nullable();
const memMetricSchema = z
  .object({
    used_gb: z.number().nullable(),
    total_gb: z.number().nullable(),
    pct: z.number().nullable(),
  })
  .nullable();

// Body schema reused for handler-side validation of parsed collector JSON.
// Kept separate from the route response wrapper so we can `.safeParse()`
// the raw file contents and fall back to the no-data shape if the
// collector emits something outside the contract.
const hostMetricsBodySchema = z.object({
  status: z.enum(['ok', 'stale', 'no-data']),
  disk: diskMetricSchema,
  cpu: cpuMetricSchema,
  mem: memMetricSchema,
  collectedAt: z.string().nullable(),
  stale: z.boolean(),
});

const getHostMetricsRoute = createRoute({
  method: 'get',
  path: '/api/host-metrics',
  tags: ['System'],
  summary: 'Host disk/cpu/mem snapshot written by the host collector',
  responses: {
    200: {
      content: {
        'application/json': {
          schema: hostMetricsBodySchema.openapi('HostMetricsResponse'),
        },
      },
      description: 'Host metrics snapshot, stale flag, or no-data placeholder',
    },
  },
});

const listProviderAttemptsRoute = createRoute({
  method: 'get',
  path: '/api/dashboard/provider-attempts',
  tags: ['Dashboard'],
  summary: 'Read-only feed of provider-attempt outcomes for engine reliability',
  request: { query: providerAttemptsQuerySchema },
  responses: {
    200: {
      content: {
        'application/json': {
          schema: providerAttemptsResponseSchema.openapi('ProviderAttemptsResponse'),
        },
      },
      description: 'Raw provider-attempt rows (no server-side aggregation)',
    },
    401: jsonError('Missing or invalid operator token'),
    500: jsonError('Server error'),
  },
});

const getUpdateCheckRoute = createRoute({
  method: 'get',
  path: '/api/update-check',
  tags: ['System'],
  summary: 'Check for available updates',
  responses: {
    200: {
      content: {
        'application/json': {
          schema: updateCheckResponseSchema,
        },
      },
      description: 'Update check result',
    },
  },
});

// Taskmaster Slice 1 operator routes (WO-HARNESS-TASKMASTER-SLICE1-01).
// Auth is covered by the global /api/* operator-token middleware.
const getTaskmasterStatusRoute = createRoute({
  method: 'get',
  path: '/api/taskmaster/status',
  tags: ['Taskmaster'],
  summary: 'Taskmaster pause state, epoch, and tick health',
  responses: {
    200: {
      content: { 'application/json': { schema: taskmasterStatusResponseSchema } },
      description: 'Taskmaster status incl. tick_health for the external dead-man checker',
    },
    401: jsonError('Missing or invalid operator token'),
    500: jsonError('Server error'),
  },
});

const getTaskmasterRegisterRoute = createRoute({
  method: 'get',
  path: '/api/taskmaster/register',
  tags: ['Taskmaster'],
  summary: 'Read the committed Taskmaster adoption register',
  request: { query: registerListQuerySchema },
  responses: {
    200: {
      content: { 'application/json': { schema: registerListResponseSchema } },
      description: 'Paged and filtered rows from the committed adoption snapshot',
    },
    401: jsonError('Missing or invalid operator token'),
    500: jsonError('Server error'),
  },
});

const getTaskmasterRegisterMetaRoute = createRoute({
  method: 'get',
  path: '/api/taskmaster/register/meta',
  tags: ['Taskmaster'],
  summary: 'Read Taskmaster register freshness and operator state',
  responses: {
    200: {
      content: { 'application/json': { schema: registerMetaResponseSchema } },
      description: 'Register freshness, completeness, pause state, and XO backlog',
    },
    401: jsonError('Missing or invalid operator token'),
    500: jsonError('Server error'),
  },
});

const postTaskmasterPauseRoute = createRoute({
  method: 'post',
  path: '/api/taskmaster/pause',
  tags: ['Taskmaster'],
  summary: 'Pause taskmaster effects (monitoring, P0 escalation, digest stay alive)',
  request: {
    body: {
      content: { 'application/json': { schema: taskmasterPauseBodySchema } },
      required: false,
    },
  },
  responses: {
    200: {
      content: { 'application/json': { schema: taskmasterControlResponseSchema } },
      description: 'Updated control state',
    },
    401: jsonError('Missing or invalid operator token'),
    500: jsonError('Server error'),
  },
});

// Expectation front door (bdc-xo#2007). Until this route existed, the ONLY way
// to put a row in tm_expectations was to be the Taskmaster loop itself: work
// assigned any other way -- a Cursor seat, a Codex thread, John handing it to
// someone in chat -- was invisible to the supervisor, and registering it by hand
// meant sudo sqlite3 on the production host.
const postTaskmasterExpectationRoute = createRoute({
  method: 'post',
  path: '/api/taskmaster/expectations',
  tags: ['Taskmaster'],
  summary: 'Register a supervision expectation for work assigned outside Taskmaster',
  request: {
    body: {
      content: { 'application/json': { schema: registerExpectationBodySchema } },
      required: true,
    },
  },
  responses: {
    200: {
      content: { 'application/json': { schema: registerExpectationResponseSchema } },
      description:
        'Idempotent retry of the same specification; body is the stored row including original deadline',
    },
    201: {
      content: { 'application/json': { schema: registerExpectationResponseSchema } },
      description: 'New expectation created.',
    },
    400: jsonError('Invalid evidence spec, deadline, or self-supervised escalation'),
    401: jsonError('Missing or invalid operator token'),
    409: {
      content: { 'application/json': { schema: expectationConflictResponseSchema } },
      description: 'Same registration_key already watches different work',
    },
    429: jsonError('Registrant exceeded its daily expectation cap'),
    500: jsonError('Server error'),
  },
});

const getTaskmasterExpectationsRoute = createRoute({
  method: 'get',
  path: '/api/taskmaster/expectations',
  tags: ['Taskmaster'],
  summary: 'List supervision expectations',
  request: { query: listExpectationsQuerySchema },
  responses: {
    200: {
      content: { 'application/json': { schema: listExpectationsResponseSchema } },
      description: 'Expectations, newest first',
    },
    401: jsonError('Missing or invalid operator token'),
    500: jsonError('Server error'),
  },
});

const postTaskmasterResumeRoute = createRoute({
  method: 'post',
  path: '/api/taskmaster/resume',
  tags: ['Taskmaster'],
  summary: 'Resume taskmaster (John-authorized): epoch increments, stale proposals expire',
  request: {
    body: {
      content: { 'application/json': { schema: taskmasterResumeBodySchema } },
      required: false,
    },
  },
  responses: {
    200: {
      content: { 'application/json': { schema: taskmasterControlResponseSchema } },
      description: 'Updated control state with expired-proposal count',
    },
    401: jsonError('Missing or invalid operator token'),
    500: jsonError('Server error'),
  },
});

const PUSHED_READING_KEYS = new Set([
  'seat',
  'used_percent',
  'remaining_percent',
  'resets_at',
  'observed_at',
  'source',
]);

const CREDENTIAL_KEY_FRAGMENTS = [
  'cookie',
  'token',
  'session',
  'secret',
  'credential',
  'password',
  'authorization',
  'jwt',
  'bearer',
];

const JWT_SHAPE = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
const OBSERVED_AT_FUTURE_MS = 5 * 60 * 1000;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isCredentialKey(key: string): boolean {
  const lower = key.toLowerCase();
  return CREDENTIAL_KEY_FRAGMENTS.some(fragment => lower.includes(fragment));
}

/** True when any key at any depth names a credential. Checked before values. */
function hasCredentialKey(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(item => hasCredentialKey(item));
  if (!isPlainRecord(value)) return false;
  for (const [key, child] of Object.entries(value)) {
    if (isCredentialKey(key) || hasCredentialKey(child)) return true;
  }
  return false;
}

function isCredentialString(value: string): boolean {
  return (
    value.includes('WorkosCursorSessionToken') || (value.length > 100 && JWT_SHAPE.test(value))
  );
}

/** True when any string at any depth carries a credential. Checked after keys. */
function hasCredentialValue(value: unknown): boolean {
  if (typeof value === 'string') return isCredentialString(value);
  if (Array.isArray(value)) return value.some(item => hasCredentialValue(item));
  if (!isPlainRecord(value)) return false;
  return Object.values(value).some(child => hasCredentialValue(child));
}

function percentInRange(value: number): boolean {
  return Number.isFinite(value) && value >= 0 && value <= 100;
}

function pushedReadingView(row: {
  seat: string;
  used_percent: number;
  remaining_percent: number;
  resets_at: string;
  observed_at: string;
  source: string;
  received_at: string;
}): {
  seat: string;
  used_percent: number;
  remaining_percent: number;
  resets_at: string;
  observed_at: string;
  source: string;
  received_at: string;
} {
  return {
    seat: row.seat,
    used_percent: row.used_percent,
    remaining_percent: row.remaining_percent,
    resets_at: row.resets_at,
    observed_at: row.observed_at,
    source: row.source,
    received_at: row.received_at,
  };
}

const DISPATCH_LIST_SELECTOR_KEYS = ['message_id', 'correlation_id', 'after_seq'] as const;
const DISPATCH_LIST_STATUSES = new Set(['queued', 'claimed', 'done', 'failed', 'cancelled']);
const COMPLETE_BASE10_INTEGER = /^(0|[1-9][0-9]*)$/;

type DispatchListStatus = 'queued' | 'claimed' | 'done' | 'failed' | 'cancelled';

type DispatchListSelection =
  | { kind: 'legacy' }
  | { kind: 'invalid' }
  | { kind: 'message_id'; recipient: string; messageId: string }
  | { kind: 'correlation_id'; recipient: string; correlationId: string; limit?: number }
  | {
      kind: 'after_seq';
      recipient: string;
      afterSeq: number;
      status?: DispatchListStatus;
      limit?: number;
    };

function parseCompleteNonnegativeSafeInteger(value: string): number | null {
  if (!COMPLETE_BASE10_INTEGER.test(value)) return null;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed)) return null;
  return parsed;
}

function parseSelectedDispatchLimit(value: string): number | null {
  const parsed = parseCompleteNonnegativeSafeInteger(value);
  if (parsed === null || parsed < 1 || parsed > 500) return null;
  return parsed;
}

function dispatchListKeys(params: URLSearchParams): string[] {
  const keys: string[] = [];
  params.forEach((_value, key) => {
    if (!keys.includes(key)) keys.push(key);
  });
  return keys;
}

function dispatchListKeyRepeated(params: URLSearchParams, keys: readonly string[]): boolean {
  return keys.some(key => params.getAll(key).length > 1);
}

function canonicalDispatchListRecipient(params: URLSearchParams): string | null {
  const values = params.getAll('recipient');
  if (values.length !== 1) return null;
  const canonical = (values[0] ?? '').trim().toLowerCase();
  return canonical.length === 0 ? null : canonical;
}

/**
 * Selector key presence opts into a direct read, including after_seq=0.
 * The legacy path stays in place only when none of those keys appear.
 */
function parseDispatchListSelection(requestUrl: string): DispatchListSelection {
  let params: URLSearchParams;
  try {
    params = new URL(requestUrl, 'http://127.0.0.1').searchParams;
  } catch {
    return { kind: 'invalid' };
  }
  const presentSelectors = DISPATCH_LIST_SELECTOR_KEYS.filter(key => params.has(key));
  if (presentSelectors.length === 0) return { kind: 'legacy' };
  if (presentSelectors.length !== 1) return { kind: 'invalid' };
  const keys = dispatchListKeys(params);
  if (dispatchListKeyRepeated(params, keys)) return { kind: 'invalid' };
  const mode = presentSelectors[0];
  if (mode === undefined) return { kind: 'invalid' };
  const allowed = new Set<string>(['recipient', mode]);
  if (mode === 'correlation_id' || mode === 'after_seq') allowed.add('limit');
  if (mode === 'after_seq') allowed.add('status');
  if (keys.some(key => !allowed.has(key))) return { kind: 'invalid' };
  const recipient = canonicalDispatchListRecipient(params);
  if (recipient === null) return { kind: 'invalid' };
  let limit: number | undefined;
  if (params.has('limit')) {
    const parsedLimit = parseSelectedDispatchLimit(params.get('limit') ?? '');
    if (parsedLimit === null) return { kind: 'invalid' };
    limit = parsedLimit;
  }
  if (mode === 'message_id') {
    const messageId = params.get('message_id') ?? '';
    if (messageId.trim() === '') return { kind: 'invalid' };
    return { kind: 'message_id', recipient, messageId };
  }
  if (mode === 'correlation_id') {
    const correlationId = params.get('correlation_id') ?? '';
    if (correlationId.trim() === '') return { kind: 'invalid' };
    return { kind: 'correlation_id', recipient, correlationId, limit };
  }
  const afterSeq = parseCompleteNonnegativeSafeInteger(params.get('after_seq') ?? '');
  if (afterSeq === null) return { kind: 'invalid' };
  let status: DispatchListStatus | undefined;
  if (params.has('status')) {
    const rawStatus = params.get('status') ?? '';
    if (!DISPATCH_LIST_STATUSES.has(rawStatus)) return { kind: 'invalid' };
    status = rawStatus as DispatchListStatus;
  }
  return { kind: 'after_seq', recipient, afterSeq, status, limit };
}

/**
 * One bounded queued page. Deferred rows stay in the raw page so the cursor
 * cannot walk past them. The first otherwise-open future not_before stops
 * the page before that sequence.
 */
function walkQueuedDispatchCursorPage(
  rows: readonly dispatchDb.SeqCursorMessage[],
  afterSeq: number,
  dalLimit: number,
  observedAtMs: number
): {
  messages: dispatchDb.DispatchMessage[];
  next_after_seq: number;
  page_full: boolean;
} {
  const messages: dispatchDb.DispatchMessage[] = [];
  let safeCursor = afterSeq;
  for (const row of rows) {
    if (
      !Number.isSafeInteger(row.cursor_seq) ||
      row.cursor_seq < 0 ||
      row.cursor_seq <= safeCursor
    ) {
      throw new Error('dispatch_cursor_not_finite');
    }
    const notBeforeMs = row.not_before === null ? null : Date.parse(row.not_before);
    if (row.not_before !== null && !Number.isFinite(notBeforeMs)) {
      throw new Error('dispatch_not_before_unparseable');
    }
    if (row.addressed_at !== null || row.route_disposition !== null) {
      safeCursor = row.cursor_seq;
      continue;
    }
    if (notBeforeMs !== null && notBeforeMs > observedAtMs) {
      return { messages, next_after_seq: safeCursor, page_full: false };
    }
    const { cursor_seq: cursorSeq, ...message } = row;
    messages.push(message);
    safeCursor = cursorSeq;
  }
  return {
    messages,
    next_after_seq: safeCursor,
    page_full: rows.length === dalLimit,
  };
}

async function loadSelectedDispatchMessages(
  selection: Exclude<DispatchListSelection, { kind: 'legacy' | 'invalid' }>
): Promise<unknown> {
  if (selection.kind === 'message_id') {
    const message = await dispatchDb.getMessage(selection.messageId);
    if (message === null) return [];
    if (message.recipient.trim().toLowerCase() !== selection.recipient) return [];
    return [message];
  }
  if (selection.kind === 'correlation_id') {
    return dispatchDb.listMessagesByCorrelationId({
      correlationId: selection.correlationId,
      recipient: selection.recipient,
      ...(selection.limit !== undefined ? { limit: selection.limit } : {}),
    });
  }
  const dalLimit = Math.max(1, Math.min(selection.limit ?? 100, 500));
  if (selection.status === 'queued') {
    const rows = await dispatchDb.listMessagesBySeqCursor({
      recipient: selection.recipient,
      afterSeq: selection.afterSeq,
      status: 'queued',
      limit: dalLimit,
    });
    if (rows.length === 0) {
      return { messages: [], next_after_seq: selection.afterSeq, page_full: false };
    }
    const observedAtMs = Date.now();
    return walkQueuedDispatchCursorPage(rows, selection.afterSeq, dalLimit, observedAtMs);
  }
  const rows = await dispatchDb.listMessagesBySeqCursor({
    recipient: selection.recipient,
    afterSeq: selection.afterSeq,
    ...(selection.status !== undefined ? { status: selection.status } : {}),
    ...(selection.limit !== undefined ? { limit: selection.limit } : {}),
  });
  if (rows.length === 0) {
    return { messages: [], next_after_seq: selection.afterSeq, page_full: false };
  }
  const messages: dispatchDb.DispatchMessage[] = [];
  let nextAfterSeq = selection.afterSeq;
  for (const row of rows) {
    // Same contract as walkQueuedDispatchCursorPage: the response schema only
    // allows a safe nonnegative integer, and each row must advance the cursor.
    if (
      !Number.isSafeInteger(row.cursor_seq) ||
      row.cursor_seq < 0 ||
      row.cursor_seq <= nextAfterSeq
    ) {
      throw new Error('dispatch_cursor_not_finite');
    }
    const { cursor_seq: cursorSeq, ...message } = row;
    messages.push(message);
    nextAfterSeq = cursorSeq;
  }
  return {
    messages,
    next_after_seq: nextAfterSeq,
    page_full: rows.length === dalLimit,
  };
}

// WO-HARNESS-T3-COMMAND-CONSUMER-01: run-action primitives shared by the HTTP
// routes below (behavior unchanged) and the cauldron-fire command consumer.
// Each returns a discriminated result; the caller maps it to an HTTP response
// or a Dispatch reply. DB errors throw and are handled by the caller's catch,
// preserving the routes' existing 500 behavior.

export type CancelWorkflowRunActorResult =
  | { ok: true; run: WorkflowRun }
  | { ok: false; status: 400 | 404 | 409 | 422; message: string };

/**
 * Directory the conductor writes its cascade records and WO locks to. The
 * supervised fire wrapper runs `cd /app && bun /tmp/fire-supervised.mjs`, so its
 * default ./cascade-runs is <app root>/cascade-runs, while this server runs from
 * packages/server -- a bare ./cascade-runs here would look in the wrong place and
 * silently release nothing. SMART_CAULDRON_OUT_DIR overrides (it must equal the
 * conductor's --out-dir).
 */
function conductorLockOutDir(): string {
  const configured = process.env.SMART_CAULDRON_OUT_DIR?.trim();
  if (configured) return configured;
  return join(import.meta.dir, '..', '..', '..', '..', 'cascade-runs');
}

/**
 * The WO id the executor will freeze for this run message (same pattern as
 * core work-order-source readWoId), used by the Cauldron-for-code gate.
 */
function readDispatchWoId(message: string): string | null {
  return /\bWO-[A-Z0-9-]+\b/.exec(message)?.[0] ?? null;
}

/**
 * Status-gated cancel used by POST /api/workflows/runs/:runId/cancel (actor
 * 'api') and the consumer's cancel-own (actor = the principal id). The status
 * checks, error codes, and the run_cancelled event shape are identical to the
 * original route body.
 */
export async function cancelWorkflowRunAsActor(
  runId: string,
  opts: { reason?: string; actor: string }
): Promise<CancelWorkflowRunActorResult> {
  const run = await workflowDb.getWorkflowRun(runId);
  if (!run) {
    return { ok: false, status: 404, message: 'Workflow run not found' };
  }
  if (run.status === 'cancelled') {
    return { ok: false, status: 409, message: 'Workflow run is already cancelled' };
  }
  if (run.status === 'completed' || run.status === 'failed') {
    return { ok: false, status: 422, message: `Cannot cancel workflow in '${run.status}' status` };
  }
  if (run.status !== 'running' && run.status !== 'pending' && run.status !== 'paused') {
    return { ok: false, status: 400, message: `Cannot cancel workflow in '${run.status}' status` };
  }
  const reason = opts.reason?.trim()
    ? opts.reason
    : 'API cancellation requested; caller did not supply a reason';
  await workflowDb.cancelWorkflowRun(runId);
  // A5.10 (WO-HARNESS-T3-COMMAND-CONSUMER-01): the run_cancelled event is durable
  // before cancel returns ok, so the consumer's recovery can prove the cancel.
  await workflowEventDb.createWorkflowEvent({
    workflow_run_id: runId,
    event_type: 'run_cancelled',
    data: { reason, actor: opts.actor },
  });
  // WO-HARNESS-WO-LOCK-RELEASE-ON-CANCEL-01: a cancelled run leaves its WO with
  // no live run, so release the smart-cauldron file lock that run belongs to --
  // otherwise a killed or cancelled conductor leaves status=running and the next
  // fire is refused as a duplicate. Best-effort: the cancel itself already
  // succeeded and must not fail on lock cleanup.
  try {
    await releaseWoLocksForRun(runId, conductorLockOutDir());
  } catch (error) {
    getLog().warn({ err: error, runId }, 'wo_lock.release_on_cancel_failed');
  }
  const updated = await workflowDb.getWorkflowRun(runId);
  const updatedRun = updated ?? {
    ...run,
    status: 'cancelled' as const,
    completed_at: new Date(),
  };
  return { ok: true, run: updatedRun };
}

/**
 * The web adapter registered by registerApiRoutes. tryAutoResumeRun (hoisted
 * to module level so the cauldron-fire consumer's approve can use the same
 * resume path as the HTTP approve route; WO-HARNESS-T3-COMMAND-CONSUMER-01
 * Amendment 2 A2.1) dispatches the resumed execution through it.
 */
let registeredWebAdapter: WebAdapter | null = null;

export function workflowRunTaskClass(run: WorkflowRun): string | undefined {
  const rawTaskClass = run.metadata.task_class ?? run.metadata.taskClass;
  if (typeof rawTaskClass !== 'string') return undefined;
  const taskClass = rawTaskClass.trim();
  return taskClass.length > 0 ? taskClass : undefined;
}

/**
 * Re-enter the workflow executor directly after a paused approval gate is
 * resolved, so a web-dispatched workflow continues (approve) or runs its
 * on_reject prompt (reject) without the user having to re-run the workflow
 * command. The CLI's `workflowApproveCommand` / `workflowRejectCommand`
 * already auto-resume via `workflowRunCommand({ resume: true })`; this is the
 * web-side equivalent without going back through the natural-language
 * orchestrator.
 *
 * Returns `true` when a resume dispatch was initiated, `false` otherwise (no
 * worker conversation on the run, parent conversation deleted, parent was on
 * a non-web platform, workflow definition missing, or executor launch threw).
 * Failures are non-fatal: the gate
 * decision is recorded regardless; when this returns `false` the response
 * text instructs the user to re-run the workflow command.
 *
 * **Cross-adapter guard**: only web-sourced parents qualify.
 * `dispatchToOrchestrator` is wired to the web adapter + its lock manager,
 * so a Slack / Telegram / GitHub / Discord run being approved from the
 * dashboard must not route through it -- the Slack thread would never see
 * the resumed output. Non-web parents skip auto-resume and the originating
 * platform's own re-run flow applies.
 */
export async function tryAutoResumeRun(
  run: WorkflowRun,
  action: 'approve' | 'reject' | 'provider_wait'
): Promise<boolean> {
  if (
    run.workflow_name === 'bdc-feature-development-codex-only' ||
    Object.prototype.hasOwnProperty.call(run.metadata ?? {}, 'codex_only_dispatch')
  )
    return false;
  const adapter = registeredWebAdapter;
  if (!adapter) return false;
  if (!run.parent_conversation_id) return false;
  if (!run.conversation_id || !run.working_path) return false;
  // Literal event names per action -- greppable for ops tooling. Keeping the
  // branch explicit rather than templating avoids the earlier 3-segment
  // `api.workflow_*.dispatched` shape that broke `{domain}.{action}_{state}`.
  const events =
    action === 'approve'
      ? {
          dispatched: 'api.workflow_approve_auto_resume_dispatched' as const,
          skippedNoPlatformConv:
            'api.workflow_approve_auto_resume_skipped_no_platform_conv' as const,
          skippedNonWebParent: 'api.workflow_approve_auto_resume_skipped_non_web_parent' as const,
          failed: 'api.workflow_approve_auto_resume_failed' as const,
          missingWorker: 'api.workflow_approve_auto_resume_skipped_no_worker_conv' as const,
          missingWorkflow: 'api.workflow_approve_auto_resume_skipped_missing_workflow' as const,
          executorStarted: 'api.workflow_approve_direct_resume_started' as const,
          executorFailed: 'api.workflow_approve_direct_resume_failed' as const,
        }
      : action === 'reject'
        ? {
            dispatched: 'api.workflow_reject_auto_resume_dispatched' as const,
            skippedNoPlatformConv:
              'api.workflow_reject_auto_resume_skipped_no_platform_conv' as const,
            skippedNonWebParent: 'api.workflow_reject_auto_resume_skipped_non_web_parent' as const,
            failed: 'api.workflow_reject_auto_resume_failed' as const,
            missingWorker: 'api.workflow_reject_auto_resume_skipped_no_worker_conv' as const,
            missingWorkflow: 'api.workflow_reject_auto_resume_skipped_missing_workflow' as const,
            executorStarted: 'api.workflow_reject_direct_resume_started' as const,
            executorFailed: 'api.workflow_reject_direct_resume_failed' as const,
          }
        : {
            dispatched: 'api.provider_wait_auto_resume_dispatched' as const,
            skippedNoPlatformConv:
              'api.provider_wait_auto_resume_skipped_no_platform_conv' as const,
            skippedNonWebParent: 'api.provider_wait_auto_resume_skipped_non_web_parent' as const,
            failed: 'api.provider_wait_auto_resume_failed' as const,
            missingWorker: 'api.provider_wait_auto_resume_skipped_no_worker_conv' as const,
            missingWorkflow: 'api.provider_wait_auto_resume_skipped_missing_workflow' as const,
            executorStarted: 'api.provider_wait_direct_resume_started' as const,
            executorFailed: 'api.provider_wait_direct_resume_failed' as const,
          };
  try {
    const parentConv = await conversationDb.getConversationById(run.parent_conversation_id);
    const workerConv = await conversationDb.getConversationById(run.conversation_id);
    const platformConvId = parentConv?.platform_conversation_id;
    if (!platformConvId) {
      // parentConv === null is a data-integrity signal (the parent
      // conversation was deleted while the run was paused) -- worth
      // surfacing at info level so operators notice. Missing
      // platform_conversation_id on an existing row shouldn't happen and
      // stays at debug.
      const logFn =
        parentConv === null ? getLog().info.bind(getLog()) : getLog().debug.bind(getLog());
      logFn(
        {
          runId: run.id,
          parentConversationId: run.parent_conversation_id,
          parentDeleted: parentConv === null,
        },
        events.skippedNoPlatformConv
      );
      return false;
    }
    if (parentConv.platform_type !== 'web') {
      getLog().debug(
        {
          runId: run.id,
          parentConversationId: run.parent_conversation_id,
          platformType: parentConv.platform_type,
        },
        events.skippedNonWebParent
      );
      return false;
    }
    const workerPlatformConvId = workerConv?.platform_conversation_id;
    if (!workerConv || !workerPlatformConvId || workerConv.platform_type !== 'web') {
      getLog().warn(
        {
          runId: run.id,
          workerConversationId: run.conversation_id,
          workerPlatformType: workerConv?.platform_type,
        },
        events.missingWorker
      );
      return false;
    }

    const resolvedWorkflowName =
      (await resolveWebLane({
        workflowName: run.workflow_name.trim() || undefined,
        task_class: workflowRunTaskClass(run),
        routerYamlPath: join(run.working_path, 'config', 'router.yaml'),
      })) ?? run.workflow_name;

    const discovery = await discoverWorkflowsWithConfig(run.working_path, loadConfig);
    const workflow = discovery.workflows.find(
      item => item.workflow.name === resolvedWorkflowName
    )?.workflow;
    if (!workflow) {
      getLog().warn(
        {
          runId: run.id,
          workflowName: resolvedWorkflowName,
          workingPath: run.working_path,
          loaderErrors: discovery.errors,
        },
        events.missingWorkflow
      );
      return false;
    }

    adapter.setConversationDbId(workerPlatformConvId, workerConv.id);
    const unsubscribeBridge = adapter.setupEventBridge(workerPlatformConvId, platformConvId);
    const execution =
      action === 'provider_wait'
        ? executeWorkflow(
            createWorkflowDeps(),
            adapter,
            workerPlatformConvId,
            run.working_path,
            workflow,
            run.user_message ?? '',
            workerConv.id,
            run.codebase_id ?? undefined,
            undefined,
            undefined,
            parentConv.id,
            run
          )
        : executeWorkflow(
            createWorkflowDeps(),
            adapter,
            workerPlatformConvId,
            run.working_path,
            workflow,
            run.user_message ?? '',
            workerConv.id,
            run.codebase_id ?? undefined,
            undefined,
            undefined,
            parentConv.id
          );
    void execution
      .then(result => {
        if (result.success && 'summary' in result && result.summary) {
          return adapter.sendMessage(platformConvId, result.summary, {
            category: 'workflow_result',
            segment: 'new',
            workflowResult: {
              workflowName: resolvedWorkflowName,
              runId: run.id,
            },
          });
        }
        return undefined;
      })
      .catch(err => {
        getLog().warn({ err: err as Error, runId: run.id }, events.executorFailed);
      })
      .finally(() => {
        unsubscribeBridge();
      });
    getLog().info(
      { runId: run.id, workflowName: resolvedWorkflowName, platformConvId, workerPlatformConvId },
      events.executorStarted
    );
    return true;
  } catch (err) {
    getLog().warn({ err: err as Error, runId: run.id }, events.failed);
    return false;
  }
}

export type ApprovePausedWorkflowRunResult =
  | { ok: true; kind: 'approved'; workflowName: string; autoResumed: boolean }
  | { ok: true; kind: 'already_approved'; workflowName: string }
  | { ok: false; status: 400 | 404 | 409; message: string };

/**
 * Approve a paused run used by POST /api/workflows/runs/:runId/approve and the
 * consumer's approve. Preserves the idempotent already-approved path and the
 * node_completed / approval_received event shape. `autoResume` is injected:
 * the route AND the consumer both pass tryAutoResumeRun(run, 'approve') -- the
 * real resume path. The run row's `failed` status written below is the
 * hand-off to that resume, not an outcome.
 */
export async function approvePausedWorkflowRun(
  runId: string,
  opts: {
    comment: string;
    decisionVerb: 'approve_as_is' | 'approve_with_fix';
    authorizedFixIds: string[];
    autoResume: (run: WorkflowRun) => Promise<boolean>;
    /**
     * The gate node the approver reviewed (the cauldron-fire consumer passes
     * it). When set, the paused -> failed hand-off is ONE conditional update on
     * (run id, paused, this gate) BEFORE any approval event is written; a gate
     * that changed meanwhile is refused 409 `gate_changed` with no events. The
     * HTTP route does not pass it and keeps its original write order.
     */
    expectedNodeId?: string;
  }
): Promise<ApprovePausedWorkflowRunResult> {
  const run = await workflowDb.getWorkflowRun(runId);
  if (!run) {
    getLog().info({ runId }, 'api.workflow_run_approve_not_found');
    return { ok: false, status: 404, message: 'Workflow run not found' };
  }
  if (
    run.workflow_name === 'bdc-feature-development-codex-only' ||
    Object.prototype.hasOwnProperty.call(run.metadata ?? {}, 'codex_only_dispatch')
  ) {
    return { ok: false, status: 400, message: 'codex_only_resume_unsupported' };
  }
  const priorResponse = run.metadata.approval_response as string | undefined;
  if (run.status !== 'paused') {
    if (priorResponse === 'approved') {
      getLog().info(
        { runId, status: run.status },
        'api.workflow_run_approve_idempotent_already_approved'
      );
      return { ok: true, kind: 'already_approved', workflowName: run.workflow_name };
    }
    getLog().info({ runId, status: run.status }, 'api.workflow_run_approve_rejected_bad_status');
    return { ok: false, status: 400, message: `Cannot approve workflow in '${run.status}' status` };
  }
  const comment = opts.comment;
  const decisionVerb = opts.decisionVerb;
  const authorizedFixIds = opts.authorizedFixIds;
  const approval = run.metadata.approval as ApprovalContext | undefined;
  if (!approval?.nodeId) {
    getLog().warn({ runId }, 'api.workflow_run_approve_missing_context');
    return {
      ok: false,
      status: 400,
      message: 'Workflow run is paused but missing approval context',
    };
  }
  const gateMetadataUpdate =
    approval.type === 'interactive_loop'
      ? { loop_user_input: opts.comment }
      : { approval_response: 'approved', rejection_reason: '', rejection_count: 0 };
  const approvalEvents: { event_type: string; step_name: string; data: Record<string, unknown> }[] =
    [];
  if (approval.type !== 'interactive_loop') {
    const nodeOutput =
      approval.captureResponse === true
        ? JSON.stringify({
            decision_verb: decisionVerb,
            authorized_fix_ids: authorizedFixIds,
            comment,
          })
        : '';
    approvalEvents.push({
      event_type: 'node_completed',
      step_name: approval.nodeId,
      data: { node_output: nodeOutput, approval_decision: 'approved' },
    });
  }
  approvalEvents.push({
    event_type: 'approval_received',
    step_name: approval.nodeId,
    data: { decision: 'approved', comment },
  });
  if (opts.expectedNodeId !== undefined) {
    // Consumer path: gate CAS + approval events in ONE transaction.
    const gateHeld =
      approval.nodeId === opts.expectedNodeId &&
      (await workflowDb.approvePausedRunAtGate(
        runId,
        opts.expectedNodeId,
        gateMetadataUpdate,
        approvalEvents
      ));
    if (!gateHeld) {
      getLog().info(
        { runId, expected: opts.expectedNodeId },
        'api.workflow_run_approve_gate_changed'
      );
      return { ok: false, status: 409, message: 'gate_changed' };
    }
  } else {
    // HTTP route: original write order, unchanged.
    for (const event of approvalEvents) {
      await workflowEventDb.createWorkflowEvent({ workflow_run_id: runId, ...event });
    }
    await workflowDb.updateWorkflowRun(runId, {
      status: 'failed',
      metadata: gateMetadataUpdate,
    });
  }
  const autoResumed = await opts.autoResume(run);
  return { ok: true, kind: 'approved', workflowName: run.workflow_name, autoResumed };
}

/**
 * Register all /api/* routes on the Hono app.
 */
export function registerApiRoutes(
  app: OpenAPIHono,
  webAdapter: WebAdapter,
  lockManager: ConversationLockManager,
  activePlatforms?: readonly string[],
  canarySnapshotBuilder: typeof buildProductionCanarySnapshot = buildProductionCanarySnapshot,
  dispatchMailboxActorResolvedHook?: () => Promise<void>
): OverseerRecoveryTransport {
  registeredWebAdapter = webAdapter;
  const dispatchPrincipalTransportCredentials = new WeakMap<Request, DispatchPrincipalCredential>();

  // The readings route refs this component instead of validating with it.
  app.openAPIRegistry.register('FuelglassReadingPushBody', fuelglassReadingPushBodySchema);

  function apiError(
    c: Context,
    // 429 is here for the expectation front door's per-registrant daily cap
    // (bdc-xo#2007). A cap breach is a rate refusal, not a malformed request:
    // reporting it as 400 would tell a caller to fix a body that is correct,
    // and as 403 would tell it to stop trying rather than to try later.
    status: 400 | 401 | 403 | 404 | 409 | 422 | 429 | 500 | 502 | 503,
    message: string,
    detail?: string
  ): Response {
    return c.json({ error: message, ...(detail ? { detail } : {}) }, status);
  }

  function isCodexOnlyContinuation(run: WorkflowRun): boolean {
    return (
      run.workflow_name === 'bdc-feature-development-codex-only' ||
      Object.prototype.hasOwnProperty.call(run.metadata ?? {}, 'codex_only_dispatch')
    );
  }

  function isBoardPrincipalAuthError(error: unknown): boolean {
    return error instanceof Error && error.message.startsWith('board_principal_auth_');
  }

  function resolveDispatchHttpSenderContext(
    c: Context,
    requestedSender: string
  ): {
    context: dispatchDb.DispatchSenderContext;
    mode: DispatchSenderAuthMode;
  } {
    const principalId = c.req.header('x-dispatch-principal-id');
    const principalToken = c.req.header('x-dispatch-principal-token');
    const result = DispatchNonSystemCapability.fromHttpRequest({
      principal_id: principalId,
      token: principalToken,
      requested_sender: requestedSender,
    });
    if (result.warnLegacy) {
      dispatchSenderAuthLog.warn(
        {
          mode: result.mode,
          path: c.req.path,
          failureClass: 'legacy_unauthenticated_sender',
        },
        'dispatch_sender_auth_legacy_warn'
      );
    }
    return {
      context: result.capability,
      mode: result.mode,
    };
  }

  function mapDispatchPrincipalAuthError(c: Context, error: unknown): Response | null {
    if (error instanceof DispatchPrincipalAuthError) {
      return apiError(c, error.httpStatus, error.code);
    }
    if (error instanceof Error && error.message === 'dispatch_sender_auth_mode_invalid') {
      return apiError(c, 500, 'dispatch_sender_auth_mode_invalid');
    }
    return null;
  }

  function boardPrincipalProofFromHeaders(c: Context): boardAuthorityDb.BoardPrincipalProof {
    return { principal_token: c.req.header('x-board-principal-token')?.trim() };
  }

  class DispatchActorUnboundError extends Error {
    constructor() {
      super('dispatch_actor_unbound');
    }
  }

  async function resolveDispatchMailboxActor(
    c: Context
  ): Promise<{ actor: string; bind?: dispatchDb.XoLeaseBind }> {
    const identityHeaders = [
      'x-dispatch-principal-id',
      'x-dispatch-principal-token',
      'x-board-principal-token',
      'x-xo-holder-token',
      'x-xo-lease-id',
      'x-xo-fencing-token',
    ];
    const identityRequest = identityHeaders.some(name => c.req.header(name) !== undefined);
    if (!identityRequest) return { actor: 'operator' };

    const boardToken = c.req.header('x-board-principal-token')?.trim();
    const holderToken = c.req.header('x-xo-holder-token')?.trim();
    const leaseId = c.req.header('x-xo-lease-id')?.trim();
    const fencingText = c.req.header('x-xo-fencing-token')?.trim();
    if (boardToken || holderToken || leaseId || fencingText) {
      if (!boardToken || !holderToken || !leaseId || !fencingText)
        throw new DispatchActorUnboundError();
      const fencingToken = Number(fencingText);
      if (!Number.isSafeInteger(fencingToken) || fencingToken <= 0)
        throw new DispatchActorUnboundError();
      try {
        const principal = await boardAuthorityDb.authenticateBoardPrincipal(
          boardPrincipalProofFromHeaders(c)
        );
        const lease = await boardAuthorityDb.getCurrentXoLease();
        if (
          !lease ||
          principal.seat_id !== 'xo' ||
          lease.seat_id !== 'xo' ||
          lease.principal_id !== principal.principal_id ||
          lease.lease_id !== leaseId ||
          lease.fencing_token !== fencingToken
        )
          throw new DispatchActorUnboundError();
        await dispatchMailboxActorResolvedHook?.();
        return {
          actor: 'xo',
          bind: {
            kind: 'xo_lease',
            lease_id: leaseId,
            fencing_token: fencingToken,
            holder_token_hash: createHash('sha256').update(holderToken).digest('hex'),
            holder_principal_id: principal.principal_id,
          },
        };
      } catch {
        throw new DispatchActorUnboundError();
      }
    }

    try {
      const credential = authenticateDispatchPrincipal({
        principal_id: c.req.header('x-dispatch-principal-id'),
        token: c.req.header('x-dispatch-principal-token'),
        require_send_role: false,
      });
      if (credential.principal_id === 'xo') throw new DispatchActorUnboundError();
      return { actor: credential.principal_id };
    } catch {
      throw new DispatchActorUnboundError();
    }
  }

  function parseDispatchJsonBody(body: string): unknown {
    try {
      return JSON.parse(body) as unknown;
    } catch {
      throw new Error('dispatch_json_body_invalid');
    }
  }

  async function rejectNewDispatchIfDraining(c: Context): Promise<Response | null> {
    const drain = await workflowDb.getCauldronDrainState();
    if (drain.mode !== 'draining') return null;
    return apiError(
      c,
      503,
      'Cauldron is draining; new dispatch is disabled',
      `active_leases=${String(drain.activeLeaseCount)} active_runs=${String(drain.activeRunCount)}`
    );
  }

  /**
   * Validate that a caller-supplied `cwd` is rooted at a registered codebase path.
   * This prevents path traversal -- callers cannot read/write outside known project roots.
   */
  async function validateCwd(cwd: string): Promise<boolean> {
    const codebases = await codebaseDb.listCodebases();
    const normalizedCwd = normalize(cwd);
    return codebases.some(cb => {
      const base = normalize(cb.default_cwd);
      return normalizedCwd === base || normalizedCwd.startsWith(base + sep);
    });
  }

  // CORS for Web UI -- allow-all is fine for a single-developer tool.
  // Override with WEB_UI_ORIGIN env var to restrict if exposing publicly.
  function operatorAuthDisabled(): boolean {
    return process.env.ARCHON_OPERATOR_AUTH_DISABLED === 'true';
  }

  function privateApiRequiresOperatorToken(): boolean {
    return Boolean(process.env.ARCHON_OPERATOR_TOKEN) || process.env.NODE_ENV === 'production';
  }

  function isPublicApiPath(pathname: string): boolean {
    return (
      pathname === '/api/health' ||
      pathname === '/api/openapi.json' ||
      pathname.startsWith('/api/public/')
    );
  }

  function getPresentedOperatorToken(c: Context): string | undefined {
    const bearer = c.req
      .header('authorization')
      ?.match(/^Bearer\s+(.+)$/i)?.[1]
      ?.trim();
    return bearer || c.req.header('x-archon-operator-token')?.trim();
  }

  function envList(name: string): string[] {
    return (process.env[name] ?? '')
      .split(',')
      .map(value => value.trim().toLowerCase())
      .filter(Boolean);
  }

  function hostWithoutPort(host: string | undefined): string {
    return (host ?? '').split(':')[0]?.toLowerCase() ?? '';
  }

  function isAllowedAccessEmail(c: Context): boolean {
    const operatorHosts = envList('ARCHON_OPERATOR_ACCESS_HOSTS');
    const operatorEmails = envList('ARCHON_OPERATOR_EMAILS');
    if (operatorHosts.length === 0 || operatorEmails.length === 0) return false;

    const host = hostWithoutPort(c.req.header('host'));
    if (!operatorHosts.includes(host)) return false;

    const email = c.req.header('cf-access-authenticated-user-email')?.trim().toLowerCase();
    return Boolean(email && operatorEmails.includes(email));
  }

  function publicTimestamp(value: Date | string | null): string | null {
    if (value === null) return null;
    return value instanceof Date ? value.toISOString() : value;
  }

  /**
   * Convert a duration shortcut (e.g. "14d", "7d", "12h", "30m") OR an ISO
   * timestamp into an ISO cutoff string suitable for direct binding into
   * `started_at < $1`. Returns null when the input is neither a recognized
   * shortcut nor a parseable ISO timestamp (the caller should surface 400).
   *
   * Why this lives in the API handler layer (Option A from the parent WO):
   * bulkDeleteArchivedFailedRuns binds the cutoff directly into Postgres with
   * no parsing of its own. Without this guard a caller passing "14d" would
   * cause a Postgres cast error. Keeping it in the API layer lets callers stay
   * human-readable without touching the DB function.
   */
  function parseDurationToIso(value: string): string | null {
    const trimmed = value.trim();
    if (!trimmed) return null;
    // ISO timestamp passthrough: anything Date.parse can read AND that does
    // NOT match the duration-shortcut shape we know about.
    const shortcutMatch = /^(\d+)([smhd])$/i.exec(trimmed);
    if (shortcutMatch?.[1] && shortcutMatch[2]) {
      const amount = Number(shortcutMatch[1]);
      const unit = shortcutMatch[2].toLowerCase();
      if (!Number.isFinite(amount) || amount < 0) return null;
      const unitMs: Record<string, number> = {
        s: 1000,
        m: 60 * 1000,
        h: 60 * 60 * 1000,
        d: 24 * 60 * 60 * 1000,
      };
      const ms = unitMs[unit];
      if (ms === undefined) return null;
      return new Date(Date.now() - amount * ms).toISOString();
    }
    const ts = Date.parse(trimmed);
    if (Number.isNaN(ts)) return null;
    return new Date(ts).toISOString();
  }

  type PublicWorkflowNodeStatus = 'pending' | 'running' | 'completed' | 'failed' | 'skipped';

  interface PublicWorkflowNode {
    label: string;
    status: PublicWorkflowNodeStatus;
    updated_at: string;
  }

  function publicTitleFromIdentifier(identifier: string | null | undefined): string {
    const raw = (identifier ?? '').trim();
    if (!raw) return 'Cauldron Workflow';

    const words = raw
      .replace(/[\\/]+/g, ' ')
      .replace(/[^a-zA-Z0-9 _.-]+/g, ' ')
      .split(/[-_.\s]+/)
      .filter(Boolean)
      .filter(word => !['bdc', 'archon', 'cauldron'].includes(word.toLowerCase()))
      .filter(word => !/^wo$/i.test(word))
      .filter(word => !/^[0-9a-f]{8,}$/i.test(word))
      .slice(0, 8);

    if (words.length === 0) return 'Cauldron Workflow';

    return words
      .map(word => word.charAt(0).toUpperCase() + word.slice(1).toLowerCase())
      .join(' ')
      .slice(0, 80);
  }

  function publicNodeStatusForEvent(eventType: string): PublicWorkflowNodeStatus | null {
    switch (eventType) {
      case 'node_started':
      case 'step_started':
        return 'running';
      case 'node_completed':
      case 'node_completed_with_warning':
      case 'step_completed':
        return 'completed';
      case 'node_failed':
      case 'step_failed':
        return 'failed';
      case 'node_skipped':
      case 'step_skipped':
        return 'skipped';
      default:
        return null;
    }
  }

  function sanitizeWorkflowNodesForPublic(
    events: Awaited<ReturnType<typeof workflowEventDb.listWorkflowEvents>>
  ): PublicWorkflowNode[] {
    const nodes = new Map<string, PublicWorkflowNode>();

    for (const event of events) {
      if (!event.step_name) continue;
      const status = publicNodeStatusForEvent(event.event_type);
      if (!status) continue;

      const label = publicTitleFromIdentifier(event.step_name);
      nodes.set(event.step_name, {
        label,
        status,
        updated_at: publicTimestamp(event.created_at) ?? '',
      });
    }

    return [...nodes.values()].slice(0, 8);
  }

  async function sanitizeWorkflowRunForPublic(run: WorkflowRun): Promise<{
    workflow_label: string;
    status: WorkflowRun['status'];
    started_at: string;
    completed_at: string | null;
    last_activity_at: string | null;
    nodes: PublicWorkflowNode[];
  }> {
    let nodes: PublicWorkflowNode[] = [];
    try {
      const events = await workflowEventDb.listWorkflowEvents(run.id);
      nodes = sanitizeWorkflowNodesForPublic(events);
    } catch (error) {
      getLog().warn({ err: error, runStatus: run.status }, 'public_workflow_nodes_unavailable');
    }

    return {
      workflow_label: publicTitleFromIdentifier(run.workflow_name),
      status: run.status,
      started_at: publicTimestamp(run.started_at) ?? '',
      completed_at: publicTimestamp(run.completed_at),
      last_activity_at: publicTimestamp(run.last_activity_at),
      nodes,
    };
  }

  function dispatchPrincipalHeaderPresent(c: Context): boolean {
    const headers = c.req.raw.headers;
    return headers.has('x-dispatch-principal-id') || headers.has('x-dispatch-principal-token');
  }

  function isDispatchPrincipalTransportRoute(method: string, path: string): boolean {
    if (isStagingTurnRoute(method, path)) return true;
    if (path === '/api/dispatch/messages' && (method === 'GET' || method === 'POST')) return true;
    return method === 'POST' && /^\/api\/dispatch\/messages\/[^/]+\/ack$/.test(path);
  }

  function principalTransportListRecipient(
    c: Context,
    credential: DispatchPrincipalCredential
  ): { ok: true; recipient: string } | { ok: false; response: Response } {
    if (!credential.roles.includes('receive')) {
      return { ok: false, response: apiError(c, 403, 'dispatch_principal_forbidden') };
    }
    let params: URLSearchParams;
    try {
      params = new URL(c.req.url, 'http://127.0.0.1').searchParams;
    } catch {
      return { ok: false, response: apiError(c, 403, 'dispatch_principal_forbidden') };
    }
    const recipient = canonicalDispatchListRecipient(params);
    if (recipient === null || !credential.receive_as.includes(recipient)) {
      return { ok: false, response: apiError(c, 403, 'dispatch_principal_forbidden') };
    }
    return { ok: true, recipient };
  }

  app.use('/api/*', cors({ origin: process.env.WEB_UI_ORIGIN || '*' }));

  app.use('/api/*', async (c, next) => {
    if (c.req.method === 'OPTIONS' || isPublicApiPath(c.req.path)) {
      return next();
    }

    // The server's own in-process caller (createInProcessApiFetch). Unforgeable
    // from the network: only in-process code can add a Request to this set.
    if (isInProcessServiceRequest(c.req.raw)) {
      return next();
    }

    // Strict principal classification applies only when the request does not
    // present the configured operator token. An exact ARCHON_OPERATOR_TOKEN
    // match stays on the operator path even if ARCHON_OPERATOR_AUTH_DISABLED
    // is set or operator-token enforcement is off, including when principal
    // headers are also present. Absent that exact token, classify every
    // principal-header request before the operator-auth bypasses so disabled
    // auth and an unconfigured operator token cannot let empty, partial, or
    // otherwise malformed principal headers reach legacy handlers. Any
    // principal header, even empty, is classified before the Access-header
    // predicate so matching Host and Access-email headers cannot promote
    // that request.
    const authDisabled = operatorAuthDisabled();
    const tokenRequired = privateApiRequiresOperatorToken();
    const expectedToken = process.env.ARCHON_OPERATOR_TOKEN;
    if (expectedToken && getPresentedOperatorToken(c) === expectedToken) {
      return next();
    }

    if (dispatchPrincipalHeaderPresent(c)) {
      if (!isDispatchPrincipalTransportRoute(c.req.method, c.req.path)) {
        return apiError(c, 403, 'dispatch_principal_forbidden');
      }
      try {
        const credential = authenticateDispatchPrincipal({
          principal_id: c.req.header('x-dispatch-principal-id'),
          token: c.req.header('x-dispatch-principal-token'),
          require_send_role: false,
        });
        dispatchPrincipalTransportCredentials.set(c.req.raw, credential);
      } catch (error) {
        const mapped = mapDispatchPrincipalAuthError(c, error);
        if (mapped) return mapped;
        return apiError(c, 401, 'dispatch_principal_unauthorized');
      }
      if (c.req.method === 'GET' && c.req.path === '/api/dispatch/messages') {
        const credential = dispatchPrincipalTransportCredentials.get(c.req.raw);
        if (credential) {
          const listed = principalTransportListRecipient(c, credential);
          if (!listed.ok) return listed.response;
        }
      }
      return next();
    }

    if (authDisabled || !tokenRequired) {
      return next();
    }

    if (isAllowedAccessEmail(c)) {
      return next();
    }

    if (!expectedToken) {
      return apiError(
        c,
        503,
        'Operator token is required but ARCHON_OPERATOR_TOKEN is not configured'
      );
    }

    if (getPresentedOperatorToken(c) !== expectedToken) {
      return apiError(c, 401, 'Missing or invalid operator token');
    }

    return next();
  });

  // Shared lock/dispatch/error handling for message and workflow endpoints
  /** Maximum allowed upload size per file (10 MB) */
  const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;
  /** Maximum number of files per message (enforced server-side) */
  const MAX_FILES_PER_MESSAGE = 5;
  /**
   * Binary (non-text) MIME types explicitly allowed for upload.
   * All text/* types are accepted separately via isAllowedUploadType().
   */
  const ALLOWED_UPLOAD_BINARY_MIME_TYPES = new Set([
    'image/png',
    'image/jpeg',
    'image/gif',
    'image/webp',
    'application/pdf',
    // application/json is a structured text type browsers may report for .json files
    'application/json',
  ]);

  /** Extensions accepted when browser reports an empty MIME type (code/config files). */
  const ALLOWED_UPLOAD_EXTENSIONS = new Set([
    '.md',
    '.txt',
    '.csv',
    '.xml',
    '.html',
    '.htm',
    '.json',
    '.yaml',
    '.yml',
    '.toml',
    '.ini',
    '.cfg',
    '.conf',
    '.env',
    '.log',
    '.css',
    '.js',
    '.jsx',
    '.ts',
    '.tsx',
    '.mjs',
    '.cjs',
    '.py',
    '.rb',
    '.go',
    '.java',
    '.c',
    '.cpp',
    '.cc',
    '.cxx',
    '.h',
    '.hpp',
    '.cs',
    '.php',
    '.sh',
    '.bash',
    '.zsh',
    '.fish',
    '.rs',
    '.swift',
    '.kt',
    '.scala',
    '.r',
    '.sql',
  ]);

  /** Returns true if the MIME type is allowed for upload. */
  function isAllowedUploadType(mimeType: string, fileName: string): boolean {
    // All text/* types are acceptable (covers .md, .py, .rs, .go, .sh, .yaml, etc.)
    if (mimeType.startsWith('text/')) return true;
    if (ALLOWED_UPLOAD_BINARY_MIME_TYPES.has(mimeType)) return true;
    // Browsers assign empty MIME types to many code/config extensions -- fall back to extension
    if (!mimeType) {
      const dotIndex = fileName.lastIndexOf('.');
      if (dotIndex !== -1) {
        return ALLOWED_UPLOAD_EXTENSIONS.has(fileName.slice(dotIndex).toLowerCase());
      }
    }
    return false;
  }

  /**
   * Pre-dispatch validation for `/workflow run <name>` messages.
   *
   * The orchestrator dispatch is asynchronous (fire-behind-a-lock), so by the
   * time the command handler discovers that a workflow name does not resolve,
   * the HTTP response has already returned `dispatched: true`. That produced
   * false "run started" reports for retired lanes (2026-07-07 incident:
   * fire.ps1 got accepted:true for bdc-feature-development-fusion-cx-qwen,
   * no run row was ever created). Validate the name synchronously here and
   * reject BEFORE accepting the dispatch.
   *
   * Ordinary discovery errors degrade to in-conversation reporting. The reserved
   * Codex-only token remains closed before discovery, and an actually resolved
   * reserved definition is refused before dispatch-auth checks. Unknown and
   * ambiguous names remain rejected at this API boundary.
   */
  const WORKFLOW_RUN_COMMAND = /^\/workflow\s+run\s+(\S+)/;
  const DEFAULT_BUILDER_MONITOR_URL =
    'https://n8n.bluedevilcollectibles.com/webhook/builder-status';

  function workflowHasCodexNode(
    workflow: WorkflowDefinition,
    modelOverride?: ModelOverride
  ): boolean {
    const workflowProvider = modelOverride?.workflow?.provider ?? workflow.provider;
    return (workflow.nodes ?? []).some(node => {
      const nodeOverride = modelOverride?.nodes?.[node.id];
      return (nodeOverride?.provider ?? node.provider ?? workflowProvider) === 'codex';
    });
  }

  async function postBuilderStatusAlert(
    action: string,
    detail: string,
    woId?: string | null
  ): Promise<void> {
    const url = process.env.BUILDER_MONITOR_WEBHOOK_URL ?? DEFAULT_BUILDER_MONITOR_URL;
    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          builder: 'Cauldron',
          wo_id: woId ?? 'unknown',
          action,
          detail,
        }),
      });
      if (!response.ok) {
        getLog().warn(
          { status: response.status, action, woId },
          'builder_status_alert_post_failed'
        );
      }
    } catch (error) {
      getLog().warn({ err: error, action, woId }, 'builder_status_alert_post_failed');
    }
  }

  function openRouterXaiRefusalForRun(
    workflow: WorkflowDefinition,
    modelOverride?: ModelOverride
  ): string | null {
    const checks: { nodeId: string; provider?: string; model?: string }[] = [];
    checks.push({
      nodeId: 'workflow',
      provider: modelOverride?.workflow?.provider ?? workflow.provider,
      model: modelOverride?.workflow?.model ?? workflow.model,
    });
    if (workflow.failover_provider && workflow.failover_model) {
      checks.push({
        nodeId: 'workflow',
        provider: workflow.failover_provider,
        model: workflow.failover_model,
      });
    }
    for (const node of workflow.nodes ?? []) {
      const nodeOverride = modelOverride?.nodes?.[node.id];
      const failover = node as { failover_provider?: string; failover_model?: string };
      checks.push({
        nodeId: node.id,
        provider:
          nodeOverride?.provider ??
          node.provider ??
          modelOverride?.workflow?.provider ??
          workflow.provider,
        model:
          nodeOverride?.model ?? node.model ?? modelOverride?.workflow?.model ?? workflow.model,
      });
      if (failover.failover_provider && failover.failover_model) {
        checks.push({
          nodeId: node.id,
          provider: failover.failover_provider,
          model: failover.failover_model,
        });
      }
    }
    for (const check of checks) {
      if (getOpenRouterXaiRefusal(check.provider, check.model)) {
        return `openrouter_xai_refused:${check.nodeId}: ${OPENROUTER_XAI_REFUSED_REASON}`;
      }
    }
    return null;
  }

  async function validateWorkflowRunTarget(
    message: string,
    codebaseId?: string | null,
    modelOverride?: ModelOverride,
    codexOnlyBinding?: CodexOnlyBinding,
    exactRecovery = false
  ): Promise<
    | {
        valid: true;
        isolationHints?: HandleMessageContext['isolationHints'];
        workflow?: WorkflowDefinition;
      }
    | { valid: false; error: string; httpStatus?: number }
  > {
    const match = WORKFLOW_RUN_COMMAND.exec(message.trim());
    if (!match)
      return codexOnlyBinding
        ? { valid: false, error: 'codex_only_binding_changed' }
        : { valid: true };
    const workflowName = match[1];
    if (workflowName.toLowerCase() === 'bdc-feature-development-codex-only' && !codexOnlyBinding) {
      return { valid: false, error: 'Codex-only dispatch is not available yet.' };
    }

    // Parse and validate the optional atomic `--from origin/<branch>` override
    // BEFORE resolving the workflow so malformed/unsafe input fails closed even
    // when workflow discovery later degrades. The single validated hints object
    // is threaded through to dispatch (never re-parsed downstream).
    const branchOverride = await parseWorkflowRunBranchOverride(message);
    if (branchOverride.kind === 'error') {
      return { valid: false, error: branchOverride.error };
    }
    const isolationHints = branchOverride.kind === 'ok' ? branchOverride.hints : undefined;

    // Mirror the command handler's cwd resolution (handleWorkflowCommand):
    // codebase default_cwd when known, else the workspaces root. A fresh
    // conversation has no per-conversation cwd yet.
    let cwd: string | undefined;
    if (codebaseId) {
      try {
        const codebase = await codebaseDb.getCodebase(codebaseId);
        if (
          codexOnlyBinding &&
          (!codebase ||
            ![codebase.name.toLowerCase(), codebase.name.toLowerCase().split('/').pop()].includes(
              codexOnlyBinding.project.toLowerCase()
            ))
        ) {
          return { valid: false, error: 'codex_only_binding_changed' };
        }
        cwd = codebase?.default_cwd ?? undefined;
      } catch (error) {
        getLog().warn({ err: error, codebaseId }, 'dispatch_precheck_codebase_lookup_failed');
      }
    }
    if (!cwd) cwd = getArchonWorkspacesPath();

    // Reset a managed source clone to origin BEFORE discovery, under one lock held across
    // the reset and the read; discovering first read the lane from the previous sync
    // (run 8849e767, WO-HARNESS-A2-ENGAGES-ALL-REPOS-01).
    let workflows: WorkflowDefinition[];
    try {
      const discovery = exactRecovery
        ? await discoverWorkflowsWithConfig(cwd, loadConfig)
        : await withSyncedManagedSource(cwd, cwd, () =>
            discoverWorkflowsWithConfig(cwd, loadConfig)
          );
      workflows = discovery.workflows.map(ws => ws.workflow);
    } catch (error) {
      getLog().warn({ err: error, cwd, workflowName }, 'dispatch_precheck_discovery_failed');
      // An explicit branch override also requires proving the resolved workflow
      // permits worktrees. If discovery is unavailable, that policy cannot be
      // checked, so fail closed before creating a conversation. Preserve the
      // existing graceful-degradation behavior for fires without an override.
      if (isolationHints || codexOnlyBinding) {
        return {
          valid: false,
          error: `Workflow discovery failed; cannot safely apply --from/--from-branch for "${workflowName}".`,
        };
      }
      return { valid: true, isolationHints };
    }

    let workflow: WorkflowDefinition | undefined;
    try {
      workflow = resolveWorkflowName(workflowName, workflows);
    } catch (error) {
      // resolveWorkflowName throws on ambiguous names -- reject with candidates.
      return { valid: false, error: (error as Error).message };
    }
    if (!workflow) {
      getLog().warn({ workflowName, cwd }, 'dispatch_precheck_workflow_not_found');
      return {
        valid: false,
        error: `Workflow "${workflowName}" not found. Use GET /api/workflows to list available workflows.`,
      };
    }
    if (
      codexOnlyBinding &&
      (!matchesCodexOnlyBinding(codexOnlyBinding, { codebaseId, cwd, workflow }) ||
        workflow.name !== 'bdc-feature-development-codex-only')
    ) {
      return { valid: false, error: 'codex_only_binding_changed' };
    }
    if (workflow.name === 'bdc-feature-development-codex-only') {
      return { valid: false, error: 'Codex-only dispatch is not available yet.' };
    }
    const xaiRefusal = openRouterXaiRefusalForRun(workflow, modelOverride);
    if (xaiRefusal) {
      return { valid: false, error: xaiRefusal };
    }
    // A branch override requests task-worktree isolation. A workflow that pins
    // `worktree.enabled: false` would run in the live checkout, so honoring the
    // override is impossible -- reject before anything is created.
    if (isolationHints && workflow.worktree?.enabled === false) {
      getLog().warn(
        { workflowName },
        'dispatch_precheck_branch_override_rejected_worktree_disabled'
      );
      return {
        valid: false,
        error: `Workflow "${workflowName}" runs in the live checkout (worktree.enabled: false); --from/--from-branch cannot be applied.`,
      };
    }
    if (workflowHasCodexNode(workflow, modelOverride)) {
      getLog().info({ workflowName }, 'codex_dispatch_gate_consult');
      try {
        const gate = await checkCodexDispatchGate();
        if (gate.fresh) return { valid: true, isolationHints, workflow };
        getLog().warn({ workflowName, reason: gate.reason }, 'codex_dispatch_gate_refused');
      } catch (error) {
        getLog().warn({ err: error, workflowName }, 'codex_dispatch_gate_failed');
      }
      return { valid: false, error: 'codex_auth_stale', httpStatus: 503 };
    }
    return { valid: true, isolationHints, workflow };
  }

  async function dispatchToOrchestrator(
    conversationId: string,
    message: string,
    extraContext?: Omit<HandleMessageContext, 'isolationHints'>,
    filesToCleanup?: { files: AttachedFile[]; uploadDir: string },
    isolationHintsOverride?: HandleMessageContext['isolationHints'],
    deferWoAdmissionRelease?: DeferWoAdmissionRelease
  ): Promise<{ accepted: boolean; status: string }> {
    // Default: thread isolation keyed to this conversation. When an atomic fire
    // supplied a validated `--from origin/<branch>` override, use its task hints
    // instead, always keying workflowId to this conversation (the worker gets its
    // own unique id later in dispatchBackgroundWorkflow).
    const isolationHints: NonNullable<HandleMessageContext['isolationHints']> =
      isolationHintsOverride
        ? { ...isolationHintsOverride, workflowId: conversationId }
        : { workflowType: 'thread', workflowId: conversationId };
    const admission = currentWoRunAdmission();
    const handled = deferWoAdmissionRelease ? Promise.withResolvers<undefined>() : undefined;
    const handler = async (): Promise<void> => {
      // Emit lock:true at handler start so the UI knows processing has begun.
      // Fire-and-forget -- if no SSE stream is connected yet, the event is buffered.
      webAdapter.emitLockEvent(conversationId, true);
      try {
        await handleMessage(webAdapter, conversationId, message, {
          isolationHints,
          ...extraContext,
        });
      } catch (error) {
        getLog().error({ err: error, conversationId }, 'handle_message_failed');
        try {
          await webAdapter.emitSSE(
            conversationId,
            JSON.stringify({
              type: 'error',
              message: `Failed to process message: ${(error as Error).message ?? 'unknown error'}. Try /reset if the problem persists.`,
              classification: 'transient',
              timestamp: Date.now(),
            })
          );
        } catch (sseError) {
          getLog().error({ err: sseError, conversationId }, 'sse_error_emit_failed');
        }
      } finally {
        await webAdapter.emitLockEvent(conversationId, false);
        // Clean up uploaded files AFTER handleMessage completes so the AI subprocess
        // has had a chance to read them. Doing this in the HTTP handler's finally block
        // would delete files while the fire-and-forget lock handler is still running.
        if (filesToCleanup) {
          for (const f of filesToCleanup.files) {
            await unlink(f.path).catch((err: NodeJS.ErrnoException) => {
              if (err.code !== 'ENOENT') {
                getLog().warn({ err, filePath: f.path, conversationId }, 'upload.cleanup_failed');
              }
            });
          }
          // Remove the now-empty upload directory for this conversation.
          await rm(filesToCleanup.uploadDir, { recursive: true, force: true }).catch(
            (err: NodeJS.ErrnoException) => {
              if (err.code !== 'ENOENT') {
                getLog().warn(
                  { err, uploadDir: filesToCleanup.uploadDir, conversationId },
                  'upload.dir_cleanup_failed'
                );
              }
            }
          );
        }
      }
    };
    const result = await lockManager.acquireLock(conversationId, () =>
      withWoRunAdmission(admission, handler).finally(() => handled?.resolve(undefined))
    );
    if (handled) deferWoAdmissionRelease?.(handled.promise);

    if (result.status === 'queued-conversation' || result.status === 'queued-capacity') {
      // Intentionally fire-and-forget: the lock-acquire signal (locked: true) is sent
      // optimistically so the UI shows a queued state immediately. It is not awaited
      // because we want the HTTP response to return before the SSE write completes.
      // The lock-release signal (locked: false) IS awaited inside the task callback
      // above to guarantee ordering -- all tool results and flush must precede the
      // release event on the SSE stream.
      webAdapter.emitLockEvent(conversationId, true);
    }

    return { accepted: true, status: result.status };
  }

  if (process.env.NODE_ENV !== 'test' && providerWaitSchedulerTimer === undefined) {
    const schedulerStore = createWorkflowDeps().store;
    const schedulerOwnerId = `provider-wait:${randomUUID()}`;
    const configuredInterval = Number.parseInt(
      process.env.ARCHON_PROVIDER_WAIT_POLL_INTERVAL_MS ?? '',
      10
    );
    const intervalMs =
      Number.isInteger(configuredInterval) && configuredInterval > 0 ? configuredInterval : 15_000;
    let schedulerInFlight = false;
    const tick = async (): Promise<void> => {
      if (schedulerInFlight) return;
      schedulerInFlight = true;
      try {
        const result = await processDueProviderWaits(
          schedulerStore,
          async wait => {
            const run = await schedulerStore.getWorkflowRun(wait.runId);
            if (run?.status !== 'waiting_provider') {
              throw new Error(`provider_wait_run_not_waiting: ${wait.runId}`);
            }
            if (isCodexOnlyContinuation(run)) {
              await schedulerStore.failWorkflowRun(run.id, 'codex_only_resume_unsupported');
              throw new Error('codex_only_resume_unsupported');
            }
            const dispatched = await tryAutoResumeRun(run, 'provider_wait');
            if (!dispatched) throw new Error(`provider_wait_resume_not_dispatched: ${wait.runId}`);
          },
          { ownerId: schedulerOwnerId }
        );
        if (result.due > 0) getLog().info(result, 'api.provider_wait_scheduler_tick');
      } catch (error) {
        getLog().error({ err: error as Error }, 'api.provider_wait_scheduler_failed');
      } finally {
        schedulerInFlight = false;
      }
    };
    providerWaitSchedulerTimer = setInterval(() => void tick(), intervalMs);
    providerWaitSchedulerTimer.unref?.();
    void tick();
  }

  // Terminal-run lease sweep (WO-HARNESS-REPAIR-HOLDER-TEARDOWN-01, N5): release
  // leases left on terminal runs whose worktree scan is clear. Default every
  // 10 minutes; ARCHON_TERMINAL_LEASE_SWEEP_MS overrides, 0 disables.
  if (process.env.NODE_ENV !== 'test' && terminalLeaseSweepTimer === undefined) {
    const sweepStore = createWorkflowDeps().store;
    const configuredSweep = Number.parseInt(process.env.ARCHON_TERMINAL_LEASE_SWEEP_MS ?? '', 10);
    const sweepMs =
      Number.isInteger(configuredSweep) && configuredSweep >= 0 ? configuredSweep : 600_000;
    if (sweepMs > 0) {
      let sweepInFlight = false;
      const sweep = async (): Promise<void> => {
        if (sweepInFlight) return;
        sweepInFlight = true;
        try {
          await releaseTerminalRunLeasesSweep(sweepStore);
        } catch (error) {
          getLog().error({ err: error as Error }, 'api.terminal_lease_sweep_failed');
        } finally {
          sweepInFlight = false;
        }
      };
      terminalLeaseSweepTimer = setInterval(() => void sweep(), sweepMs);
      terminalLeaseSweepTimer.unref?.();
      void sweep();
    }
  }

  // Taskmaster Slice 1 loop (WO-HARNESS-TASKMASTER-SLICE1-01, M-133).
  // Skeleton cloned from the provider-wait scheduler above; the timer
  // singleton, inFlight guard, and TASKMASTER_INTERVAL_MS handling
  // (default 60000, 0 = off) live in ../taskmaster/loop.ts.
  if (process.env.NODE_ENV !== 'test') {
    startTaskmaster(randomUUID());
    // External dead-man checker (binding condition 5 / Q4): lives in the
    // Overseer package and observes the taskmaster ONLY via
    // GET /api/taskmaster/status over HTTP -- never via in-process state.
    // Started alongside the taskmaster (not inside startOverseerRuntime,
    // which is gated on OVERSEER_ENABLED) so the watcher is always on when
    // the taskmaster ships scheduled ON. Persistent episode state lives in
    // the checker's module-scope runtime; TASKMASTER_DEADMAN_INTERVAL_MS=0
    // disables (default 60000).
    startTaskmasterDeadmanChecker();
    // Operator inbox consumer (WO-HARNESS-OPERATOR-INBOX-CONSUMER-01 / #1455).
    // Drains recipient=operator queued dispatch messages that producers already
    // write (Overseer run_report, Taskmaster digests, dead-man escalations).
    // Same scheduler skeleton (singleton + inFlight + env interval 0=off);
    // human surface is durable JSONL under ARCHON_HOME/operator-inbox/ --
    // Telegram/SMS stay dark per #1456. OPERATOR_INBOX_INTERVAL_MS default 60000.
    if (shouldStartOperatorInboxConsumer(process.env)) {
      startOperatorInboxConsumer();
    }
    startInboxReader();
  }

  // GET /api/taskmaster/status - pause state, epoch, tick health
  registerOpenApiRoute(getTaskmasterStatusRoute, async c => {
    try {
      const control = await taskmasterDb.getPauseState();
      const runtime = getTaskmasterRuntime();
      const dayAgo = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
      const actions = await taskmasterDb.getActionsSince(dayAgo);
      const lastTickAtMs = runtime?.state.deadman.lastTickAtMs ?? null;
      const lastSuccessAtMs = runtime?.state.deadman.lastSuccessAtMs ?? null;
      return c.json({
        pause_state: control.pause_state,
        pause_scope: control.pause_scope,
        pause_reason: control.pause_reason,
        pause_actor: control.pause_actor,
        epoch: control.epoch,
        tick_health: getTickHealth(),
        interval_ms: runtime?.intervalMs ?? 0,
        last_tick_at: lastTickAtMs === null ? null : new Date(lastTickAtMs).toISOString(),
        headroom_state: runtime?.lastTickResult?.headroomState ?? null,
        effects_last_24h: actions.filter(a => a.outcome === 'sent').length,
        // bdc-xo#7195: success is reported apart from liveness (last_tick_at).
        last_tick_failures: runtime?.lastTickResult?.failed ?? null,
        last_tick_ungradable: runtime?.lastTickResult?.ungradable ?? null,
        last_successful_tick_at:
          lastSuccessAtMs === null ? null : new Date(lastSuccessAtMs).toISOString(),
      });
    } catch (error) {
      getLog().error({ err: error }, 'taskmaster_status_failed');
      return apiError(c, 500, 'Failed to read taskmaster status');
    }
  });

  // GET /api/taskmaster/register - read-only adoption projection.
  registerOpenApiRoute(getTaskmasterRegisterRoute, async c => {
    try {
      const query = getValidatedQuery(c, registerListQuerySchema);
      const filter: taskmasterDb.TmAdoptionFilter = {};
      if (query.priority !== undefined) filter.priority = query.priority;
      if (query.owner !== undefined) {
        filter.owner_login = query.owner === 'UNKNOWN' ? null : query.owner;
      }
      if (query.blocked !== undefined) filter.blocked = query.blocked === 'true';

      const [allRows, total] = await Promise.all([
        taskmasterDb.getAdoption(filter),
        taskmasterDb.getAdoptionCount(filter),
      ]);
      return c.json({
        rows: allRows.slice(query.offset, query.offset + query.limit),
        total,
        limit: query.limit,
        offset: query.offset,
      });
    } catch (error) {
      getLog().error({ err: error }, 'taskmaster_register_list_failed');
      return apiError(c, 500, 'Failed to read taskmaster register');
    }
  });

  // GET /api/taskmaster/register/meta - read-only register health.
  registerOpenApiRoute(getTaskmasterRegisterMetaRoute, async c => {
    try {
      const [meta, control, partialCount, unaddressedXo] = await Promise.all([
        taskmasterDb.getAdoptionMeta(),
        taskmasterDb.getPauseState(),
        taskmasterDb.getAdoptionPartialCount(),
        // DAL uses LOWER(TRIM(sender)) and LOWER(TRIM(recipient)); raw matching undercounts.
        taskmasterDb.getUnaddressedXoCount(),
      ]);
      const unavailable = meta?.committed_snapshot_id == null;
      const complete = meta?.complete === 1;
      const freshness: ('FRESH' | 'STALE' | 'PARTIAL' | 'UNAVAILABLE')[] = unavailable
        ? ['UNAVAILABLE']
        : [
            complete &&
            meta.rebuilt_at !== null &&
            Date.now() - new Date(meta.rebuilt_at).getTime() <= REGISTER_STALE_AFTER_MS
              ? 'FRESH'
              : 'STALE',
            ...(complete && partialCount > 0 ? (['PARTIAL'] as const) : []),
          ];
      return c.json({
        freshness,
        rebuilt_at: meta?.rebuilt_at ?? null,
        row_count: meta?.row_count ?? 0,
        partial_count: partialCount,
        pause_state: control.pause_state,
        unaddressed_xo: unaddressedXo,
      });
    } catch (error) {
      getLog().error({ err: error }, 'taskmaster_register_meta_failed');
      return apiError(c, 500, 'Failed to read taskmaster register metadata');
    }
  });

  // POST /api/taskmaster/pause - operator/John pauses effects
  registerOpenApiRoute(postTaskmasterPauseRoute, async c => {
    try {
      const body: { reason?: string; scope?: string; actor: string } = (getValidatedBody(
        c,
        taskmasterPauseBodySchema
      ) as { reason?: string; scope?: string; actor: string } | undefined) ?? { actor: 'operator' };
      const control = await taskmasterDb.setPauseState({
        pause_state: 'PAUSED',
        pause_scope: body.scope ?? 'effects',
        pause_reason: body.reason ?? null,
        pause_actor: body.actor,
      });
      return c.json({ pause_state: control.pause_state, epoch: control.epoch });
    } catch (error) {
      getLog().error({ err: error }, 'taskmaster_pause_failed');
      return apiError(c, 500, 'Failed to pause taskmaster');
    }
  });

  // POST /api/taskmaster/expectations - the front door (bdc-xo#2007).
  registerOpenApiRoute(postTaskmasterExpectationRoute, async c => {
    try {
      const body = getValidatedBody(c, registerExpectationBodySchema);

      // EXACTLY ONE deadline form. Accepting both and silently preferring one
      // means a caller that sends a stale due_at alongside a fresh
      // due_in_minutes gets a deadline it did not intend -- and a supervision
      // deadline that is wrong in the past fires an escalation immediately.
      const absolute = body.due_at;
      const relative = body.due_in_minutes;
      if ((absolute === undefined) === (relative === undefined))
        return apiError(c, 400, 'Provide exactly one of due_at or due_in_minutes');

      const dueAt =
        absolute === undefined
          ? new Date(Date.now() + (relative ?? 0) * 60_000).toISOString()
          : new Date(absolute).toISOString();
      // A deadline already in the past is never a legitimate registration: it
      // asks the very next tick to declare the work absent before anyone could
      // have done it. Refusing is better than escalating on arrival.
      if (Date.parse(dueAt) <= Date.now()) return apiError(c, 400, 'due_at must be in the future');

      // SELF-SUPERVISION. A registrant naming ITSELF as the recipient is asking
      // to be the only party that would notice its own silence. That is fine
      // when the absence action is inert -- 'give_up' just closes the row, and
      // 'redispatch' re-sends to the same mailbox the seat is already reading --
      // but 'escalate' is the one that is supposed to reach past the seat to a
      // human. A seat that can self-register an escalation can also decline to
      // act on it, and nothing else in the system would know. So: recorded and
      // allowed for the inert actions, REFUSED for escalate.
      //
      // WHAT THIS CHECK IS AND IS NOT. Both sides of the comparison come from
      // the request body, so it is a CORRECTNESS guard, not a security control:
      // a caller holding the operator token can defeat it by naming a registrant
      // other than itself. It is worth having anyway -- the failure it prevents
      // is a seat wiring up its own supervision by mistake and believing the
      // result, which is the realistic mistake -- but it must not be mistaken
      // for a boundary that holds against a caller trying to get around it.
      // The only thing that could hold there is a registrant derived from an
      // authenticated per-seat credential, which does not exist yet; see the
      // doctrine file for why the field is introduced now regardless.
      // Doctrine: docs/doctrine/taskmaster-expectation-registration.md.
      const selfSupervised =
        body.registered_by.trim().toLowerCase() === body.recipient.trim().toLowerCase();
      if (selfSupervised && body.on_absence === 'escalate')
        return apiError(
          c,
          400,
          'A registrant cannot escalate against itself: register the expectation ' +
            'from the assigning session, or use on_absence=redispatch/give_up'
        );

      // REDISPATCH NEEDS A REAL DISPATCH TO REPLAY. The redispatch path loads
      // the original message by dispatch_ref (getMessage) and gives up if it is
      // missing -- so a dispatch_ref that is not a dispatch id (a GitHub ref
      // like "bdc-xo#2006", say) would register cleanly and then quietly close
      // itself as given_up at the deadline instead of retrying. Caught here,
      // where the caller can still fix it.
      if (body.on_absence === 'redispatch') {
        const original = await dispatchDb.getMessage(body.dispatch_ref);
        if (!original)
          return apiError(
            c,
            400,
            'on_absence=redispatch requires dispatch_ref to name an existing dispatch message'
          );
      }

      // NAMESPACE THE KEY. The loop's own keys are "<action id>:<dispatch_ref>"
      // or a bare dispatch_ref; prefixing external ones makes a collision
      // between a caller's chosen key and a loop-derived key impossible, so a
      // caller cannot -- by accident or otherwise -- adopt or block the row the
      // loop opened for one of its own dispatches. It is also what identifies
      // the externally-registered population for the cap below.
      //
      // THE CONCATENATION IS UNAMBIGUOUS ONLY BECAUSE NEITHER COMPONENT MAY
      // CONTAIN THE DELIMITER. Both fields reject ':' at the schema (see
      // registerExpectationBodySchema); without that, ('xo:a', '12345678') and
      // ('xo', 'a:12345678') would both render `ext:xo:a:12345678`, and the
      // second caller would be handed the FIRST one's row with created:false --
      // told its work is supervised when nothing is watching it. Do not relax
      // either regex without switching to an encoding that cannot collide.
      const registrationKey = `ext:${body.registered_by}:${body.registration_key}`;

      // DAILY CAP ON THE FRONT DOOR AS A WHOLE -- NOT PER REGISTRANT.
      //
      // A per-registrant cap bounds nothing, because `registered_by` is
      // self-declared: a caller at its limit sends a different name and carries
      // on. The cap therefore counts every externally-registered expectation
      // (the `ext:` prefix) and is a property of the thing that actually IS
      // authenticated -- the operator token -- so relabelling cannot evade it.
      // `registered_by` remains an audit and attribution field, which is all a
      // self-declared value can honestly be.
      //
      // The bound exists because an expectation is not itself one of
      // Taskmaster's budgeted effects but its `on_absence` action IS one, so an
      // unbounded front door could buy unbounded future escalations one row at a
      // time. Loop-registered rows are excluded: they are bounded by the loop's
      // own per-tick budgets, and neither side should be able to exhaust the
      // other's headroom.
      //
      // Registration is idempotent on the key, so a retry is a 200 and not a
      // duplicate. `created` reports WHICH happened -- a caller that believes it
      // opened a fresh 24h expectation when it actually matched a key whose
      // deadline passed yesterday believes work is supervised that is not. The
      // returned row is the STORED one for the same reason: on a conflict the
      // effective deadline is the first registration's, not this request's.
      const result = await taskmasterDb.registerExpectationReportingCreation({
        dispatch_ref: body.dispatch_ref,
        recipient: body.recipient,
        evidence_json: JSON.stringify(body.evidence),
        due_at: dueAt,
        on_absence: body.on_absence,
        max_retries: body.max_retries,
        registration_key: registrationKey,
        registered_by: body.registered_by,
        self_supervised: selfSupervised,
        daily_cap: EXPECTATION_DAILY_CAP,
      });
      if (result.capped)
        return apiError(
          c,
          429,
          `The expectation front door has opened ${String(result.observed)} expectations ` +
            `in 24h (cap ${String(EXPECTATION_DAILY_CAP)}); retries of an existing ` +
            'registration_key are always accepted'
        );
      const { id, created, expectation } = result;
      const storedEvidence = JSON.parse(expectation.evidence_json) as unknown;
      if (!created) {
        const mismatched = taskmasterDb.expectationSemanticMismatches(expectation, {
          recipient: body.recipient,
          evidence_json: JSON.stringify(body.evidence),
          dispatch_ref: body.dispatch_ref,
          on_absence: body.on_absence,
          max_retries: body.max_retries,
        });
        if (mismatched.length > 0) {
          return c.json(
            {
              error: 'Expectation already exists under this key with a different specification',
              mismatched_fields: mismatched,
              stored: {
                recipient: expectation.recipient,
                evidence: storedEvidence,
                dispatch_ref: expectation.dispatch_ref,
                on_absence: expectation.on_absence,
                max_retries: expectation.max_retries,
                due_at: expectation.due_at,
                created_at: expectation.created_at,
              },
            },
            409
          );
        }
      }
      getLog().info(
        { expectationId: id, registeredBy: body.registered_by, dueAt, created, selfSupervised },
        'taskmaster_expectation_registered'
      );
      return c.json(
        {
          id,
          registration_key: registrationKey,
          dispatch_ref: expectation.dispatch_ref,
          recipient: expectation.recipient,
          evidence: storedEvidence,
          due_at: expectation.due_at,
          on_absence: expectation.on_absence,
          max_retries: expectation.max_retries,
          created,
          self_supervised: expectation.self_supervised === 1,
          created_at: expectation.created_at,
        },
        created ? 201 : 200
      );
    } catch (error) {
      getLog().error({ err: error }, 'taskmaster_expectation_register_failed');
      return apiError(c, 500, 'Failed to register taskmaster expectation');
    }
  });

  // GET /api/taskmaster/expectations - read the registry without a database.
  registerOpenApiRoute(getTaskmasterExpectationsRoute, async c => {
    try {
      const query = getValidatedQuery(c, listExpectationsQuerySchema);
      const result = await taskmasterDb.listExpectations({
        status: query.status,
        registered_by: query.registered_by,
        limit: query.limit,
      });
      return c.json(result);
    } catch (error) {
      getLog().error({ err: error }, 'taskmaster_expectation_list_failed');
      return apiError(c, 500, 'Failed to list taskmaster expectations');
    }
  });

  // POST /api/taskmaster/resume - John-authorized; epoch increments and
  // stale proposals are EXPIRED, never replayed.
  registerOpenApiRoute(postTaskmasterResumeRoute, async c => {
    try {
      const body: { actor: string; reason?: string } = (getValidatedBody(
        c,
        taskmasterResumeBodySchema
      ) as { actor: string; reason?: string } | undefined) ?? {
        actor: 'john',
      };
      const { control, expiredProposals, audit } = await taskmasterDb.resetTaskmaster({
        actor: body.actor,
        reason: body.reason ?? null,
      });
      return c.json({
        pause_state: control.pause_state,
        epoch: control.epoch,
        expired_proposals: expiredProposals,
        audit_id: audit.id,
      });
    } catch (error) {
      getLog().error({ err: error }, 'taskmaster_resume_failed');
      return apiError(c, 500, 'Failed to resume taskmaster');
    }
  });

  // GET /api/conversations - List conversations
  registerOpenApiRoute(getConversationsRoute, async c => {
    try {
      const platformType = c.req.query('platform') ?? undefined;
      const codebaseId = c.req.query('codebaseId') ?? undefined;
      const conversations = await conversationDb.listConversations(
        50,
        platformType,
        codebaseId,
        true
      );
      return c.json(conversations);
    } catch (error) {
      getLog().error({ err: error }, 'list_conversations_failed');
      return apiError(c, 500, 'Failed to list conversations');
    }
  });

  // GET /api/conversations/:id - Get single conversation by platform conversation ID
  registerOpenApiRoute(getConversationRoute, async c => {
    const platformId = c.req.param('id') ?? '';
    try {
      const conv = await conversationDb.findConversationByPlatformId(platformId);
      if (!conv) {
        return apiError(c, 404, 'Conversation not found');
      }
      return c.json(conv);
    } catch (error) {
      getLog().error({ err: error, platformId }, 'get_conversation_failed');
      return apiError(c, 500, 'Failed to get conversation');
    }
  });

  // POST /api/conversations - Create new conversation
  // Accepts optional `message` field for atomic create+send (avoids ghost "Untitled" entries)
  registerOpenApiRoute(createConversationRoute, async c => {
    try {
      const { codebaseId, message, codexOnlyBinding } = getValidatedBody(
        c,
        createConversationBodySchema
      );

      if (message) {
        const drainRejection = await rejectNewDispatchIfDraining(c);
        if (drainRejection) return drainRejection;
      }

      // Validate codebase exists if provided
      if (codebaseId) {
        const codebase = await codebaseDb.getCodebase(codebaseId);
        if (!codebase) {
          return apiError(c, 400, 'Codebase not found', `No codebase with id "${codebaseId}"`);
        }
      }

      // Reject unknown workflow names and malformed/unsafe --from overrides
      // BEFORE creating the conversation or reporting dispatch success -- see
      // validateWorkflowRunTarget. The single validated isolation-hints object is
      // captured here and threaded into dispatch (never re-parsed).
      let dispatchIsolationHints: HandleMessageContext['isolationHints'];
      if (message) {
        const check = await validateWorkflowRunTarget(
          message,
          codebaseId,
          undefined,
          codexOnlyBinding
        );
        if (!check.valid) {
          return c.json({ accepted: false, dispatched: false, error: check.error }, 400);
        }
        dispatchIsolationHints = check.isolationHints;
      }

      const conversationId = `web-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

      const conversation = await conversationDb.getOrCreateConversation(
        'web',
        conversationId,
        codebaseId
      );
      webAdapter.setConversationDbId(conversation.platform_conversation_id, conversation.id);

      // If message provided, dispatch it atomically (avoids ghost "Untitled" conversations)
      if (message) {
        try {
          await messageDb.addMessage(conversation.id, 'user', message);
        } catch (e: unknown) {
          // Log only (no SSE warning) -- the SSE stream isn't connected yet for new conversations.
          // The existing /message endpoint emits a warning because the stream is guaranteed to be active.
          getLog().error({ err: e, conversationId: conversation.id }, 'message_persistence_failed');
        }

        // Set placeholder title immediately so the sidebar never shows "Untitled conversation"
        const placeholderTitle = message.length > 60 ? message.slice(0, 60) + '...' : message;
        await conversationDb.updateConversationTitle(conversation.id, placeholderTitle);

        // Generate proper AI title for non-command messages (fire-and-forget, overwrites placeholder)
        if (!message.startsWith('/')) {
          void generateAndSetTitle(
            conversation.id,
            message,
            conversation.ai_assistant_type,
            getArchonWorkspacesPath()
          );
        }

        // Conductor fires each tier through this endpoint, including when
        // the cascade was started by POST /run.
        const woId = WORKFLOW_RUN_COMMAND.test(message.trim())
          ? extractWoIdFromMessage(message)
          : null;
        const guarded = await dispatchGuardedWoRun({
          woId,
          authorizeConcurrent: isCascadeClimbMessage(message),
          dispatch: deferRelease =>
            dispatchToOrchestrator(
              conversation.platform_conversation_id,
              message,
              undefined,
              undefined,
              dispatchIsolationHints,
              deferRelease
            ),
        });
        if (!guarded.ok) {
          return c.json(
            {
              accepted: false,
              dispatched: false,
              error: guarded.error,
              woId,
              liveRuns: guarded.liveRuns,
            },
            409
          );
        }

        return c.json({
          conversationId: conversation.platform_conversation_id,
          id: conversation.id,
          dispatched: true,
          ...guarded.result,
        });
      }

      return c.json({ conversationId: conversation.platform_conversation_id, id: conversation.id });
    } catch (error) {
      getLog().error({ err: error }, 'create_conversation_failed');
      return apiError(c, 500, 'Failed to create conversation');
    }
  });

  // PATCH /api/conversations/:id - Update conversation (title)
  registerOpenApiRoute(updateConversationRoute, async c => {
    const platformId = c.req.param('id') ?? '';
    const { title } = getValidatedBody(c, updateConversationBodySchema);
    try {
      const conv = await conversationDb.findConversationByPlatformId(platformId);
      if (!conv) {
        return apiError(c, 404, 'Conversation not found');
      }
      if (title !== undefined) {
        await conversationDb.updateConversationTitle(conv.id, title.slice(0, 255));
      }
      return c.json({ success: true });
    } catch (error) {
      if (error instanceof ConversationNotFoundError) {
        return apiError(c, 404, 'Conversation not found');
      }
      getLog().error({ err: error }, 'update_conversation_failed');
      return apiError(c, 500, 'Failed to update conversation');
    }
  });

  // DELETE /api/conversations/:id - Soft delete
  registerOpenApiRoute(deleteConversationRoute, async c => {
    const platformId = c.req.param('id') ?? '';
    try {
      const conv = await conversationDb.findConversationByPlatformId(platformId);
      if (!conv) {
        return apiError(c, 404, 'Conversation not found');
      }
      await conversationDb.softDeleteConversation(conv.id);
      return c.json({ success: true });
    } catch (error) {
      if (error instanceof ConversationNotFoundError) {
        return apiError(c, 404, 'Conversation not found');
      }
      getLog().error({ err: error }, 'delete_conversation_failed');
      return apiError(c, 500, 'Failed to delete conversation');
    }
  });

  // GET /api/conversations/:id/messages - Message history
  registerOpenApiRoute(listMessagesRoute, async c => {
    const platformConversationId = c.req.param('id') ?? '';
    const limit = Math.min(Number(c.req.query('limit') ?? '200'), 500);
    try {
      const conv = await conversationDb.findConversationByPlatformId(platformConversationId);
      if (!conv) {
        return apiError(c, 404, 'Conversation not found');
      }
      const messages = await messageDb.listMessages(conv.id, limit);
      // Normalize metadata: PostgreSQL JSONB auto-deserializes to object,
      // but frontend expects JSON string. SQLite returns string already.
      return c.json(
        messages.map(m => ({
          ...m,
          metadata: typeof m.metadata === 'string' ? m.metadata : JSON.stringify(m.metadata),
        }))
      );
    } catch (error) {
      getLog().error({ err: error }, 'list_messages_failed');
      return apiError(c, 500, 'Failed to list messages');
    }
  });

  // POST /api/conversations/:id/message - Send message
  // Manual body parsing: multipart uses parseBody(), JSON uses req.json().
  registerOpenApiRoute(sendMessageRoute, async c => {
    const drainRejection = await rejectNewDispatchIfDraining(c);
    if (drainRejection) return drainRejection;
    const conversationId = c.req.param('id') ?? '';

    // Reject conversation IDs that could be used for path traversal when building
    // the upload directory. Web conversation IDs are alphanumeric with hyphens only.
    if (!/^[\w-]+$/.test(conversationId)) {
      return c.json({ error: 'Invalid conversation ID' }, 400);
    }

    let message: string;
    const savedFiles: AttachedFile[] = [];
    let uploadDir = '';

    const contentType = c.req.header('content-type') ?? '';

    if (contentType.includes('multipart/form-data')) {
      let body: Record<string, string | File | (string | File)[]>;
      try {
        body = await c.req.parseBody({ all: true });
      } catch (parseErr: unknown) {
        getLog().warn({ err: parseErr, conversationId }, 'upload.parse_failed');
        return c.json({ error: 'Invalid multipart form data' }, 400);
      }

      const rawMessage = body.message;
      if (typeof rawMessage !== 'string' || !rawMessage) {
        return c.json({ error: 'message must be a non-empty string' }, 400);
      }
      message = rawMessage;

      const rawFiles = body.files;
      let fileList: (string | File)[];
      if (Array.isArray(rawFiles)) {
        fileList = rawFiles;
      } else if (rawFiles !== undefined) {
        fileList = [rawFiles];
      } else {
        fileList = [];
      }

      // Enforce server-side file count limit
      const fileEntries = fileList.filter((e): e is File => e instanceof File);
      if (fileEntries.length > MAX_FILES_PER_MESSAGE) {
        return c.json({ error: `Maximum ${String(MAX_FILES_PER_MESSAGE)} files per message` }, 400);
      }

      const archonHome = getArchonHome();
      uploadDir = join(archonHome, 'artifacts', 'uploads', conversationId);

      // Guard against path traversal in conversationId (belt-and-suspenders after regex above)
      if (!uploadDir.startsWith(archonHome + sep)) {
        return c.json({ error: 'Invalid conversation ID' }, 400);
      }

      // Validate all files before writing any to disk
      for (const entry of fileEntries) {
        const displayName = basename(entry.name).replace(/[^a-zA-Z0-9._-]/g, '_');
        // Server-side MIME type allowlist (client-side accept= is not a security boundary;
        // entry.type is the Content-Type supplied by the client and is not verified against
        // actual file contents -- suitable for a single-developer self-hosted tool)
        if (!isAllowedUploadType(entry.type, entry.name)) {
          return c.json(
            { error: `File "${displayName}" has an unsupported type: ${entry.type}` },
            400
          );
        }
        if (entry.size > MAX_UPLOAD_BYTES) {
          return c.json({ error: `File "${displayName}" exceeds the 10 MB size limit` }, 400);
        }
      }

      // Write files; on any failure clean up already-written files and surface the error
      try {
        await mkdir(uploadDir, { recursive: true });
        for (const entry of fileEntries) {
          const fileId = randomUUID();
          const safeName = basename(entry.name).replace(/[^a-zA-Z0-9._-]/g, '_');
          const filePath = join(uploadDir, `${fileId}_${safeName}`);
          await writeFile(filePath, Buffer.from(await entry.arrayBuffer()));
          // Normalise MIME: strip parameters to prevent prompt injection via crafted Content-Type
          const normalizedMime =
            entry.type.split(';')[0].trim().toLowerCase() || 'application/octet-stream';
          savedFiles.push({
            path: filePath,
            // Use safeName for display to avoid prompt injection via crafted filenames
            name: safeName || fileId,
            mimeType: normalizedMime,
            size: entry.size,
          });
        }
      } catch (writeErr: unknown) {
        // Roll back any files written before the failure
        for (const f of savedFiles) {
          await unlink(f.path).catch((err: NodeJS.ErrnoException) => {
            if (err.code !== 'ENOENT') {
              getLog().warn({ err, filePath: f.path, conversationId }, 'upload.rollback_failed');
            }
          });
        }
        getLog().error({ err: writeErr, conversationId }, 'upload.write_failed');
        return c.json({ error: 'Failed to save uploaded file. Check available disk space.' }, 500);
      }

      getLog().info({ conversationId, fileCount: savedFiles.length }, 'message.files_uploaded');
    } else {
      let body: { message?: unknown };
      try {
        body = await c.req.json();
      } catch (parseErr: unknown) {
        getLog().warn({ err: parseErr, conversationId }, 'message.json_parse_failed');
        return c.json({ error: 'Invalid JSON in request body' }, 400);
      }

      if (typeof body.message !== 'string' || !body.message) {
        return c.json({ error: 'message must be a non-empty string' }, 400);
      }
      message = body.message;
    }

    // Look up conversation for message persistence
    let conv: Awaited<ReturnType<typeof conversationDb.findConversationByPlatformId>> = null;
    try {
      conv = await conversationDb.findConversationByPlatformId(conversationId);
    } catch (e: unknown) {
      getLog().error({ err: e, conversationId }, 'conversation_lookup_failed');
    }

    // Persist user message and pass DB ID to adapter for assistant message persistence
    if (conv) {
      // Omit path from persisted metadata -- the on-disk file is ephemeral and will be
      // deleted after the AI processes it; storing stale paths would confuse future readers.
      const meta =
        savedFiles.length > 0
          ? { files: savedFiles.map(f => ({ name: f.name, mimeType: f.mimeType, size: f.size })) }
          : undefined;
      try {
        await messageDb.addMessage(conv.id, 'user', message, meta);
      } catch (e: unknown) {
        getLog().error({ err: e, conversationId: conv.id }, 'message_persistence_failed');
        try {
          await webAdapter.emitSSE(
            conversationId,
            JSON.stringify({
              type: 'warning',
              message: 'Message could not be saved to history',
              timestamp: Date.now(),
            })
          );
        } catch (sseErr: unknown) {
          getLog().error({ err: sseErr, conversationId: conv?.id }, 'sse_warning_double_failure');
        }
      }
      webAdapter.setConversationDbId(conversationId, conv.id);
    }

    // Pass savedFiles to dispatchToOrchestrator so cleanup happens inside the lock handler,
    // AFTER handleMessage completes -- not in the HTTP handler's finally block where the
    // fire-and-forget lock callback may still be running and the AI has not yet read the files.
    let extraContext: Omit<HandleMessageContext, 'isolationHints'> | undefined;
    let filesToCleanup: { files: AttachedFile[]; uploadDir: string } | undefined;
    if (savedFiles.length > 0) {
      extraContext = { attachedFiles: savedFiles };
      filesToCleanup = { files: savedFiles, uploadDir };
    }
    const result = await dispatchToOrchestrator(
      conversationId,
      message,
      extraContext,
      filesToCleanup
    );
    return c.json(result);
  });

  // =========================================================================
  // Blue Devil Dispatch endpoints
  // =========================================================================

  registerOpenApiRoute(createDispatchMessageRoute, async c => {
    try {
      const body = getValidatedBody(c, createDispatchMessageBodySchema);
      const assessment = assessDispatchMessageBody(body.task_type, body.body);
      if (!assessment.allowed) {
        return apiError(c, 400, assessment.reason ?? 'dispatch_message_body_rejected');
      }
      const canonicalBody = { ...body, recipient: body.recipient.trim().toLowerCase() };
      const principalCredential = dispatchPrincipalTransportCredentials.get(c.req.raw);
      if (principalCredential) {
        if (canonicalBody.task_type !== 'agent_message' || canonicalBody.recipient === 'board') {
          return apiError(c, 403, 'dispatch_principal_forbidden');
        }
        const capability = DispatchNonSystemCapability.fromAuthenticatedRequest({
          principal_id: c.req.header('x-dispatch-principal-id'),
          token: c.req.header('x-dispatch-principal-token'),
          requested_sender: canonicalBody.sender,
        });
        const message = await dispatchDb.createAuthenticatedMessage(capability, {
          correlation_id: canonicalBody.correlation_id,
          idempotency_key: canonicalBody.idempotency_key,
          task_type: canonicalBody.task_type,
          recipient: canonicalBody.recipient,
          body: canonicalBody.body,
          not_before: canonicalBody.not_before ?? null,
          priority: canonicalBody.priority,
          subject_key: canonicalBody.subject_key,
          repeat_reason: canonicalBody.repeat_reason,
        });
        return c.json(message);
      }
      if (canonicalBody.task_type === 'board_motion') {
        const { capability, principal } = await DispatchNonSystemCapability.fromBoardProof({
          proof: boardPrincipalProofFromHeaders(c),
          purpose: 'motion_notification',
        });
        const pointer = await validateBoardMotionPointer(parseDispatchJsonBody(body.body));
        const canonicalMotionBody = JSON.stringify(pointer.payload);
        const message = await dispatchDb.createAuthenticatedMessage(capability, {
          correlation_id: canonicalBody.correlation_id,
          idempotency_key: deriveBoardMotionNotificationKey({
            motion_id: pointer.payload.motion_id,
            motion_revision_sha: pointer.motion_revision_sha,
          }),
          task_type: 'board_motion',
          recipient: 'board',
          body: canonicalMotionBody,
          not_before: canonicalBody.not_before ?? null,
          priority: canonicalBody.priority,
          recipient_alias: 'board',
          motion_id: pointer.payload.motion_id,
          motion_revision_sha: pointer.motion_revision_sha,
        });
        await boardAuthorityDb.appendBoardAuditEvent({
          event_type: 'motion_notification_enqueued',
          actor_principal_id: principal.principal_id,
          actor_seat_id: principal.seat_id,
          motion_id: pointer.payload.motion_id,
          motion_revision_sha: pointer.motion_revision_sha,
          details: {
            dispatch_message_id: message.id,
            file_path: pointer.payload.file_path,
            title: pointer.payload.title,
            canonical_commit_sha: pointer.commit_sha,
          },
        });
        return c.json(message);
      }
      if (canonicalBody.task_type === 'agent_message' && canonicalBody.recipient === 'board') {
        const { capability, principal } = await DispatchNonSystemCapability.fromBoardProof({
          proof: boardPrincipalProofFromHeaders(c),
          purpose: 'petition',
        });
        const petitionBody = parseDispatchJsonBody(body.body);
        const petition = await validateBoardPetitionPointer(petitionBody);
        const message = await dispatchDb.createAuthenticatedMessage(capability, {
          correlation_id: canonicalBody.correlation_id,
          idempotency_key: canonicalBody.idempotency_key,
          task_type: canonicalBody.task_type,
          recipient: canonicalBody.recipient,
          body: JSON.stringify({
            motion_id: petition.motion_id,
            file_path: petition.file_path,
            requested_action: petition.requested_action,
          }),
          not_before: canonicalBody.not_before ?? null,
          priority: canonicalBody.priority,
          recipient_alias: 'board',
          motion_id: petition.motion_id,
          motion_revision_sha: petition.motion_revision_sha,
          subject_key: canonicalBody.subject_key,
          repeat_reason: canonicalBody.repeat_reason,
        });
        await recordBoardPetitionDelivery({
          actor_principal_id: principal.principal_id,
          actor_seat_id: principal.seat_id,
          body: petitionBody,
          dispatch_message_id: message.id,
        });
        return c.json(message);
      }
      const { context } = resolveDispatchHttpSenderContext(c, canonicalBody.sender);
      const message = await dispatchDb.createAuthenticatedMessage(context, {
        correlation_id: canonicalBody.correlation_id,
        idempotency_key: canonicalBody.idempotency_key,
        task_type: canonicalBody.task_type,
        recipient: canonicalBody.recipient,
        body: canonicalBody.body,
        not_before: canonicalBody.not_before ?? null,
        priority: canonicalBody.priority,
        subject_key: canonicalBody.subject_key,
        repeat_reason: canonicalBody.repeat_reason,
      });
      return c.json(message);
    } catch (error) {
      const authMapped = mapDispatchPrincipalAuthError(c, error);
      if (authMapped) return authMapped;
      if (isBoardPrincipalAuthError(error)) return apiError(c, 401, (error as Error).message);
      if (
        error instanceof Error &&
        (error.message === 'board_motion_notifier_required' ||
          error.message === 'board_petition_principal_required')
      ) {
        return apiError(c, 403, error.message);
      }
      if (error instanceof Error && error.message.startsWith('dispatch_json_body_invalid')) {
        return apiError(c, 400, error.message);
      }
      if (error instanceof Error && error.message.startsWith('dispatch_recipient_rejected:')) {
        return apiError(c, 400, error.message);
      }
      if (error instanceof Error && error.message === 'repeat_reason_required') {
        return apiError(c, 409, error.message);
      }
      if (error instanceof Error && error.message.includes('invalid')) {
        return apiError(c, 400, error.message);
      }
      getLog().error({ err: error }, 'dispatch_create_message_failed');
      return apiError(c, 500, 'Failed to create dispatch message');
    }
  });

  registerOpenApiRoute(listDispatchMessagesRoute, async c => {
    const principalCredential = dispatchPrincipalTransportCredentials.get(c.req.raw);
    if (principalCredential) {
      const listed = principalTransportListRecipient(c, principalCredential);
      if (!listed.ok) return listed.response;
      const selection = parseDispatchListSelection(c.req.url);
      if (selection.kind === 'invalid') {
        return apiError(c, 400, 'dispatch_list_selector_invalid');
      }
      try {
        if (selection.kind === 'legacy') {
          const rawLimit = Number.parseInt(c.req.query('limit') ?? '100', 10);
          const messages = await dispatchDb.listMessages({
            recipient: listed.recipient,
            status: c.req.query('status') as dispatchDb.DispatchMessageStatus | undefined,
            subject_key: c.req.query('subject_key') ?? undefined,
            route_disposition: c.req.query('route_disposition') as
              | dispatchDb.DispatchRouteDisposition
              | undefined,
            limit: Number.isFinite(rawLimit) ? rawLimit : 100,
            allowBoardAlias: false,
          });
          return c.json(messages);
        }
        if (selection.recipient !== listed.recipient) {
          return apiError(c, 403, 'dispatch_principal_forbidden');
        }
        const messages = await loadSelectedDispatchMessages(selection);
        return c.json(messages);
      } catch (error) {
        if (error instanceof Error && error.message === 'dispatch_not_before_unparseable') {
          return apiError(c, 500, 'dispatch_not_before_unparseable');
        }
        getLog().error({ err: error }, 'dispatch_list_messages_failed');
        return apiError(c, 500, 'Failed to list dispatch messages');
      }
    }
    const selection = parseDispatchListSelection(c.req.url);
    if (selection.kind === 'invalid') {
      return apiError(c, 400, 'dispatch_list_selector_invalid');
    }
    if (selection.kind !== 'legacy') {
      try {
        return c.json(await loadSelectedDispatchMessages(selection));
      } catch (error) {
        if (error instanceof Error && error.message === 'dispatch_not_before_unparseable') {
          return apiError(c, 500, 'dispatch_not_before_unparseable');
        }
        getLog().error({ err: error }, 'dispatch_list_messages_failed');
        return apiError(c, 500, 'Failed to list dispatch messages');
      }
    }
    try {
      const rawLimit = Number.parseInt(c.req.query('limit') ?? '100', 10);
      const messages = await dispatchDb.listMessages({
        recipient: c.req.query('recipient') ?? undefined,
        status: c.req.query('status') as dispatchDb.DispatchMessageStatus | undefined,
        subject_key: c.req.query('subject_key') ?? undefined,
        route_disposition: c.req.query('route_disposition') as
          | dispatchDb.DispatchRouteDisposition
          | undefined,
        limit: Number.isFinite(rawLimit) ? rawLimit : 100,
        allowBoardAlias:
          c.req.query('recipient') !== undefined &&
          c.req.query('status') === 'queued' &&
          authenticateDispatchWorkerCredential({
            credential_id: c.req.header('x-dispatch-worker-credential-id'),
            token: c.req.header('x-dispatch-worker-token'),
            worker_id: c.req.header('x-dispatch-worker-id') ?? '',
            delivery_principal: c.req.query('recipient') ?? undefined,
          }) !== null,
      });
      return c.json(messages);
    } catch (error) {
      if (error instanceof Error && error.message === 'worker_unauthorized') {
        const rawLimit = Number.parseInt(c.req.query('limit') ?? '100', 10);
        const messages = await dispatchDb.listMessages({
          recipient: c.req.query('recipient') ?? undefined,
          status: c.req.query('status') as dispatchDb.DispatchMessageStatus | undefined,
          subject_key: c.req.query('subject_key') ?? undefined,
          route_disposition: c.req.query('route_disposition') as
            | dispatchDb.DispatchRouteDisposition
            | undefined,
          limit: Number.isFinite(rawLimit) ? rawLimit : 100,
          allowBoardAlias: false,
        });
        return c.json(messages);
      }
      getLog().error({ err: error }, 'dispatch_list_messages_failed');
      return apiError(c, 500, 'Failed to list dispatch messages');
    }
  });

  registerOpenApiRoute(claimDispatchMessageRoute, async c => {
    try {
      const body = getValidatedBody(c, claimDispatchMessageBodySchema);
      if (body.delivery_principal) {
        authenticateDispatchWorkerCredential({
          credential_id: c.req.header('x-dispatch-worker-credential-id'),
          token: c.req.header('x-dispatch-worker-token'),
          worker_id: body.worker_id,
          delivery_principal: body.delivery_principal,
        });
      }
      const message = await dispatchDb.claimMessage({
        id: c.req.param('id') ?? '',
        worker_id: body.worker_id,
        delivery_principal: body.delivery_principal ?? null,
        leaseDurationMs: body.lease_duration_ms,
      });
      if (!message) return apiError(c, 404, 'Dispatch message is not claimable');
      return c.json(message);
    } catch (error) {
      if (error instanceof Error && error.message === 'worker_unauthorized') {
        return apiError(c, 401, 'worker_unauthorized');
      }
      getLog().error({ err: error }, 'dispatch_claim_message_failed');
      return apiError(c, 500, 'Failed to claim dispatch message');
    }
  });

  registerOpenApiRoute(acknowledgeDispatchMessageRoute, async c => {
    try {
      const body = getValidatedBody(c, dispatchMailboxPrincipalBodySchema);
      const principalCredential = dispatchPrincipalTransportCredentials.get(c.req.raw);
      if (principalCredential && !principalCredential.roles.includes('receive')) {
        return apiError(c, 403, 'dispatch_principal_forbidden');
      }
      const { actor, bind } = await resolveDispatchMailboxActor(c);
      if (
        body.principal_id !== undefined &&
        body.principal_id !== actor &&
        body.principal_id !== bind?.holder_principal_id
      )
        return apiError(c, 409, 'actor_mismatch');
      // A principal credential acks AS the mailbox it is allowed to receive for
      // (receive_as), which may differ from its own principal_id (t3-bridge
      // receives for t3-desktop). The authenticated principal is recorded as
      // the acting principal (acknowledged_by). Non-credential callers keep
      // acking strictly as their resolved actor.
      let mailboxPrincipal = actor;
      let actingPrincipal: string | undefined;
      if (principalCredential) {
        const existing = await dispatchDb.getMessage(c.req.param('id') ?? '');
        if (existing) {
          const mailboxRecipient = (existing.resolved_recipient ?? existing.recipient)
            .trim()
            .toLowerCase();
          if (!principalCredential.receive_as.includes(mailboxRecipient)) {
            return apiError(c, 403, 'dispatch_principal_forbidden');
          }
          mailboxPrincipal = mailboxRecipient;
          actingPrincipal = actor;
        }
      }
      const result = await dispatchDb.acknowledgeMessage({
        id: c.req.param('id') ?? '',
        principal_id: mailboxPrincipal,
        ...(actingPrincipal !== undefined ? { acting_principal_id: actingPrincipal } : {}),
        bind,
      });
      if (!result.ok) {
        return apiError(c, result.reason === 'not_found' ? 404 : 409, result.reason);
      }
      return c.json(result.message);
    } catch (error) {
      if (error instanceof DispatchActorUnboundError)
        return apiError(c, 401, 'dispatch_actor_unbound');
      getLog().error({ err: error }, 'dispatch_acknowledge_message_failed');
      return apiError(c, 500, 'Failed to acknowledge dispatch message');
    }
  });

  registerOpenApiRoute(addressDispatchMessageRoute, async c => {
    try {
      const body = getValidatedBody(c, dispatchMailboxPrincipalBodySchema);
      const { actor, bind } = await resolveDispatchMailboxActor(c);
      if (
        body.principal_id !== undefined &&
        body.principal_id !== actor &&
        body.principal_id !== bind?.holder_principal_id
      )
        return apiError(c, 409, 'actor_mismatch');
      const result = await dispatchDb.addressMessage({
        id: c.req.param('id') ?? '',
        principal_id: actor,
        bind,
      });
      if (!result.ok) {
        return apiError(c, result.reason === 'not_found' ? 404 : 409, result.reason);
      }
      return c.json(result.message);
    } catch (error) {
      if (error instanceof DispatchActorUnboundError)
        return apiError(c, 401, 'dispatch_actor_unbound');
      getLog().error({ err: error }, 'dispatch_address_message_failed');
      return apiError(c, 500, 'Failed to address dispatch message');
    }
  });

  registerOpenApiRoute(postDispatchResultRoute, async c => {
    try {
      const body = getValidatedBody(c, postDispatchResultBodySchema);
      const message = await dispatchDb.postResult({
        id: c.req.param('id') ?? '',
        worker_id: body.worker_id,
        fencing_token: body.fencing_token,
        result_body: body.result_body,
        status: body.status,
        task_outcome: body.task_outcome,
      });
      if (!message) return apiError(c, 409, 'Stale fencing token or cancelled dispatch message');
      return c.json(message);
    } catch (error) {
      getLog().error({ err: error }, 'dispatch_post_result_failed');
      return apiError(c, 500, 'Failed to post dispatch result');
    }
  });

  registerOpenApiRoute(renewDispatchLeaseRoute, async c => {
    try {
      const body = getValidatedBody(c, renewDispatchLeaseBodySchema);
      const message = await dispatchDb.renewMessageLease({
        id: c.req.param('id') ?? '',
        worker_id: body.worker_id,
        fencing_token: body.fencing_token,
        ...(body.lease_duration_ms !== undefined
          ? { leaseDurationMs: body.lease_duration_ms }
          : {}),
      });
      if (!message) {
        return apiError(c, 409, 'Stale fencing token, not lease owner, or message not claimed');
      }
      return c.json(message);
    } catch (error) {
      getLog().error({ err: error }, 'dispatch_renew_lease_failed');
      return apiError(c, 500, 'Failed to renew dispatch lease');
    }
  });

  registerOpenApiRoute(cancelDispatchMessageRoute, async c => {
    try {
      const body = getValidatedBody(c, dispatchSenderBodySchema);
      const result = await dispatchDb.cancelMessage({
        id: c.req.param('id') ?? '',
        sender: body.sender,
      });
      if (!result.ok) return apiError(c, result.reason === 'not_found' ? 404 : 409, result.reason);
      return c.json(result.message);
    } catch (error) {
      getLog().error({ err: error }, 'dispatch_cancel_message_failed');
      return apiError(c, 500, 'Failed to cancel dispatch message');
    }
  });

  registerOpenApiRoute(supersedeDispatchMessageRoute, async c => {
    try {
      const body = getValidatedBody(c, supersedeDispatchMessageBodySchema);
      const { context } = resolveDispatchHttpSenderContext(c, body.sender);
      const result = await dispatchDb.supersedeMessage({
        id: c.req.param('id') ?? '',
        sender_context: context,
        replacement: {
          correlation_id: body.replacement.correlation_id,
          idempotency_key: body.replacement.idempotency_key,
          task_type: body.replacement.task_type,
          recipient: body.replacement.recipient,
          body: body.replacement.body,
          not_before: body.replacement.not_before ?? null,
          priority: body.replacement.priority,
          subject_key: body.replacement.subject_key,
          repeat_reason: body.replacement.repeat_reason,
        },
      });
      if (!result.ok) return apiError(c, result.reason === 'not_found' ? 404 : 409, result.reason);
      return c.json(result.message);
    } catch (error) {
      const authMapped = mapDispatchPrincipalAuthError(c, error);
      if (authMapped) return authMapped;
      if (error instanceof Error && error.message === 'dispatch_supersede_lost_race')
        return apiError(c, 409, 'not_queued');
      getLog().error({ err: error }, 'dispatch_supersede_message_failed');
      return apiError(c, 500, 'Failed to supersede dispatch message');
    }
  });

  registerOpenApiRoute(registerDispatchWorkerRoute, async c => {
    try {
      const body = getValidatedBody(c, registerDispatchWorkerBodySchema);
      const worker = await dispatchDb.registerWorker(body);
      return c.json(worker);
    } catch (error) {
      getLog().error({ err: error }, 'dispatch_register_worker_failed');
      return apiError(c, 500, 'Failed to register dispatch worker');
    }
  });

  registerOpenApiRoute(heartbeatDispatchWorkerRoute, async c => {
    try {
      const body = getValidatedBody(c, heartbeatDispatchWorkerBodySchema);
      const worker = await dispatchDb.heartbeatWorker(body);
      if (!worker) return apiError(c, 404, 'Dispatch worker not found');
      return c.json(worker);
    } catch (error) {
      getLog().error({ err: error }, 'dispatch_heartbeat_worker_failed');
      return apiError(c, 500, 'Failed to heartbeat dispatch worker');
    }
  });

  registerOpenApiRoute(getDispatchStatusRoute, async c => {
    try {
      const rawStaleAfterMs = Number.parseInt(
        c.req.query('worker_stale_after_ms') ?? String(dispatchDb.DEFAULT_WORKER_STALE_AFTER_MS),
        10
      );
      const staleAfterMs = Number.isFinite(rawStaleAfterMs)
        ? Math.max(1, Math.min(rawStaleAfterMs, 86_400_000))
        : dispatchDb.DEFAULT_WORKER_STALE_AFTER_MS;
      // mailboxDepthByPrincipal supplies the exclusive cutover buckets, including
      // surfaced_unacked and surfaced_acked, over the full table rather than this page.
      // WO-HARNESS-XO-MAILBOX-LIFECYCLE-01 (bdc-xo#2170 item 2): queue counts and
      // the per-mailbox {unread, acked, addressed} split come from whole-table
      // GROUP BYs; the 500-row page is kept only for the two report lists below.
      const [workers, messages, depth, counts] = await Promise.all([
        dispatchDb.listWorkers(staleAfterMs),
        dispatchDb.listMessages({ limit: 500 }),
        dispatchDb.mailboxDepthByPrincipal(),
        dispatchDb.dispatchStatusCounts(),
      ]);
      const queue = counts.queue;
      const mailbox: dispatchDb.MailboxDepthResult = { ...depth };
      for (const [principal, value] of Object.entries(depth)) {
        if (principal === 'cutover_at' || value === null || typeof value !== 'object') continue;
        const receipts = counts.recipients[principal] ?? { unread: 0, acked: 0, addressed: 0 };
        mailbox[principal] = { ...value, ...receipts };
      }
      const item = (
        message: dispatchDb.DispatchMessage
      ): {
        id: string;
        sender: string;
        recipient: string;
        status: dispatchDb.DispatchMessageStatus;
        created_at: string;
        body_preview: string;
        result_preview: string | null;
      } => ({
        id: message.id,
        sender: message.sender,
        recipient: message.recipient,
        status: message.status,
        created_at: message.created_at,
        body_preview: message.body.slice(0, 240),
        result_preview: message.result_body?.slice(0, 240) ?? null,
      });
      const isExecutionHandoff = (message: dispatchDb.DispatchMessage): boolean => {
        if (message.task_type !== 'run_report') return false;
        try {
          return (
            (JSON.parse(message.body) as { kind?: string }).kind === 'approved_execution_handoff'
          );
        } catch {
          return false;
        }
      };
      return c.json({
        generated_at: new Date().toISOString(),
        worker_stale_after_ms: staleAfterMs,
        workers,
        queue,
        worker_lifecycle: queue,
        mailbox,
        operator_reports: messages
          .filter(message => message.task_type === 'run_report' && !isExecutionHandoff(message))
          .map(item),
        execution_handoffs: messages.filter(isExecutionHandoff).map(item),
      });
    } catch (error) {
      getLog().error({ err: error }, 'dispatch_status_failed');
      return apiError(c, 500, 'Failed to get dispatch status');
    }
  });

  registerOpenApiRoute(getDispatchPrincipalsRoute, async c => {
    try {
      const rawRegistry = process.env.DISPATCH_PRINCIPALS_JSON;
      let records: { principal_id: string; receive_as: readonly string[] }[] = [];
      if (rawRegistry !== undefined && rawRegistry !== '') {
        try {
          records = parseDispatchPrincipalsRegistry(rawRegistry).map(record => ({
            principal_id: record.principal_id,
            receive_as: record.receive_as,
          }));
        } catch (error) {
          const authMapped = mapDispatchPrincipalAuthError(c, error);
          if (authMapped) return authMapped;
          getLog().error({ err: error }, 'dispatch_principals_registry_invalid');
          return apiError(c, 500, 'dispatch_principal_config_invalid');
        }
      }
      const rows = await dispatchDb.listDispatchPrincipals();
      const principals = rows.map(row => {
        const credentialConfigured = records.some(
          record =>
            record.principal_id === row.principal_id || record.receive_as.includes(row.principal_id)
        );
        return {
          principal_id: row.principal_id,
          display_name: row.display_name,
          delivery_mode: row.delivery_mode,
          active: row.active,
          credential_configured: credentialConfigured,
          ack_path: dispatchPrincipalAckPath(
            row.principal_id,
            row.delivery_mode,
            credentialConfigured
          ),
        };
      });
      return c.json({ principals });
    } catch (error) {
      getLog().error({ err: error }, 'dispatch_principals_failed');
      return apiError(c, 500, 'Failed to list dispatch principals');
    }
  });

  registerOpenApiRoute(createExecutionHandoffRoute, async c => {
    try {
      const body = getValidatedBody(c, executionHandoffBodySchema);
      const principalId = c.req.header('x-dispatch-principal-id');
      const principalToken = c.req.header('x-dispatch-principal-token');
      const capability = DispatchNonSystemCapability.fromAuthenticatedRequest({
        principal_id: principalId,
        token: principalToken,
        requested_sender: 'xo',
      });
      const message = await dispatchDb.createAuthenticatedMessage(capability, {
        correlation_id: body.correlation_id,
        idempotency_key: body.idempotency_key,
        task_type: 'run_report',
        recipient: body.target,
        body: JSON.stringify({ kind: 'approved_execution_handoff', ...body }),
      });
      return c.json(message);
    } catch (error) {
      const authMapped = mapDispatchPrincipalAuthError(c, error);
      if (authMapped) return authMapped;
      if (error instanceof Error && error.message.includes('invalid')) {
        return apiError(c, 400, error.message);
      }
      getLog().error({ err: error }, 'dispatch_execution_handoff_failed');
      return apiError(c, 500, 'Failed to create execution handoff');
    }
  });

  // =========================================================================
  // Board authority endpoints
  // =========================================================================

  registerOpenApiRoute(acquireXoLeaseRoute, async c => {
    try {
      const body = getValidatedBody(c, xoLeaseAcquireBodySchema);
      const principal = await boardAuthorityDb.authenticateBoardPrincipal(body);
      const result = await boardAuthorityDb.acquireXoLease({
        principal,
        holder_id: body.holder_id,
        holder_token: body.holder_token,
        lease_duration_ms: body.lease_duration_ms,
      });
      if (!result.ok || !result.lease) {
        return apiError(c, 409, result.reason ?? 'xo_lease_conflict');
      }
      return c.json(result.lease);
    } catch (error) {
      if (isBoardPrincipalAuthError(error)) return apiError(c, 401, (error as Error).message);
      getLog().error({ err: error }, 'board_xo_lease_acquire_failed');
      return apiError(c, 500, 'Failed to acquire XO lease');
    }
  });

  registerOpenApiRoute(renewXoLeaseRoute, async c => {
    try {
      const body = getValidatedBody(c, xoLeaseRenewBodySchema);
      const principal = await boardAuthorityDb.authenticateBoardPrincipal(body);
      const result = await boardAuthorityDb.renewXoLease({
        principal,
        holder_id: body.holder_id,
        holder_token: body.holder_token,
        fencing_token: body.fencing_token,
        lease_duration_ms: body.lease_duration_ms,
      });
      if (!result.ok || !result.lease) {
        return apiError(c, 409, result.reason ?? 'stale_xo_lease_token');
      }
      return c.json(result.lease);
    } catch (error) {
      if (isBoardPrincipalAuthError(error)) return apiError(c, 401, (error as Error).message);
      getLog().error({ err: error }, 'board_xo_lease_renew_failed');
      return apiError(c, 500, 'Failed to renew XO lease');
    }
  });

  registerOpenApiRoute(releaseXoLeaseRoute, async c => {
    try {
      const body = getValidatedBody(c, xoLeaseReleaseBodySchema);
      const principal = await boardAuthorityDb.authenticateBoardPrincipal(body);
      const result = await boardAuthorityDb.releaseXoLease({
        principal,
        holder_id: body.holder_id,
        holder_token: body.holder_token,
        fencing_token: body.fencing_token,
      });
      if (!result.ok || !result.lease) {
        return apiError(c, 409, result.reason ?? 'stale_xo_lease_token');
      }
      return c.json(result.lease);
    } catch (error) {
      if (isBoardPrincipalAuthError(error)) return apiError(c, 401, (error as Error).message);
      getLog().error({ err: error }, 'board_xo_lease_release_failed');
      return apiError(c, 500, 'Failed to release XO lease');
    }
  });

  registerOpenApiRoute(currentXoLeaseRoute, async c => {
    try {
      return c.json(await boardAuthorityDb.getCurrentXoLease());
    } catch (error) {
      getLog().error({ err: error }, 'board_xo_lease_current_failed');
      return apiError(c, 500, 'Failed to read current XO lease');
    }
  });

  registerOpenApiRoute(boardRecipientRoute, async c => {
    try {
      return c.json(await boardAuthorityDb.resolveBoardRecipient());
    } catch (error) {
      getLog().error({ err: error }, 'board_recipient_resolve_failed');
      return apiError(c, 500, 'Failed to resolve board recipient');
    }
  });

  registerOpenApiRoute(recordScopeApprovalRoute, async c => {
    try {
      const body = getValidatedBody(c, scopeApprovalRecordBodySchema);
      const principal = await boardAuthorityDb.authenticateBoardPrincipal(body);
      const octokit = createRealOctokitClient();
      const result = await boardScopeApprovalDb.recordScopeApproval({
        principal,
        proof: body,
        repo: body.repo,
        pr_number: body.pr_number,
        head_sha: body.head_sha,
        conditions: body.conditions,
        evidence_url: body.evidence_url,
        github: {
          getPullRequest: async (repo, prNumber) => {
            const [owner, name] = repo.split('/');
            const response = await octokit.pulls.get({
              owner: owner,
              repo: name,
              pull_number: prNumber,
            });
            if (!response.data.head.ref || !response.data.base?.sha || !response.data.base.ref)
              throw new Error('github_pr_facts_incomplete');
            return {
              state: response.data.state,
              head: { sha: response.data.head.sha, ref: response.data.head.ref },
              base: { sha: response.data.base.sha, ref: response.data.base.ref },
            };
          },
        },
      });
      if (!result.ok) {
        const status =
          result.reason === 'seat_not_permitted'
            ? 403
            : result.reason === 'repo_not_allowed' || result.reason === 'invalid_request'
              ? 400
              : 409;
        return apiError(c, status, result.reason);
      }
      return c.json({ approval: result.approval }, result.created ? 201 : 200);
    } catch (error) {
      if (isBoardPrincipalAuthError(error)) return apiError(c, 401, (error as Error).message);
      getLog().error({ err: error }, 'board_scope_approval_record_failed');
      return apiError(c, 500, 'Failed to record scope approval');
    }
  });

  registerOpenApiRoute(revokeScopeApprovalRoute, async c => {
    try {
      const body = getValidatedBody(c, scopeApprovalRevokeBodySchema);
      const principal = await boardAuthorityDb.authenticateBoardPrincipal(body);
      const approvalId = c.req.param('approval_id');
      if (!approvalId) return apiError(c, 400, 'invalid_approval_id');
      const result = await boardScopeApprovalDb.revokeScopeApproval({
        principal,
        proof: body,
        approval_id: approvalId,
        reason: body.reason,
      });
      if (!result.ok) {
        if (result.reason === 'invalid_request') return apiError(c, 400, result.reason);
        if (result.reason === 'seat_not_permitted') return apiError(c, 403, result.reason);
        if (result.reason === 'approval_not_found') return apiError(c, 404, result.reason);
        return apiError(c, 409, result.reason);
      }
      let rerun: 'requested' | 'unavailable' | 'failed' = 'unavailable';
      try {
        const octokit = createRealOctokitClient();
        const [owner, repo] = result.approval.repo.split('/');
        const pr = await octokit.pulls.get({
          owner: owner,
          repo: repo,
          pull_number: result.approval.pr_number,
        });
        if (!pr.data.head.ref) throw new Error('github_pr_head_ref_missing');
        const actions = (
          octokit as unknown as {
            actions: {
              listWorkflowRunsForRepo(input: Record<string, unknown>): Promise<{
                data: {
                  workflow_runs: {
                    id: number;
                    path?: string;
                    head_sha?: string | null;
                    head_branch?: string | null;
                    run_started_at?: string | null;
                  }[];
                };
              }>;
              reRunWorkflow(input: Record<string, unknown>): Promise<unknown>;
            };
          }
        ).actions;
        const workflowRuns: {
          id: number;
          path?: string;
          head_sha?: string | null;
          head_branch?: string | null;
          run_started_at?: string | null;
        }[] = [];
        for (let page = 1; ; page++) {
          const runs = await actions.listWorkflowRunsForRepo({
            owner: owner,
            repo: repo,
            // PR HEAD, not base: pull_request_target run objects carry the PR head sha
            // (live-verified; packages/overseer/src/__tests__/fixtures/pull-request-target-run.live-2026-09-28.json).
            // The LIVE PR head: a revoke must invalidate the gate that currently
            // guards the PR, not a gate run for the (possibly older) approved head.
            head_sha: pr.data.head.sha,
            event: 'pull_request_target',
            per_page: 100,
            page,
          });
          workflowRuns.push(...runs.data.workflow_runs);
          if (runs.data.workflow_runs.length < 100) break;
        }
        const trusted = workflowRuns
          .filter(
            run =>
              run.path === '.github/workflows/ce-change-scope-gate.yml' &&
              run.head_sha === pr.data.head.sha &&
              run.head_branch === pr.data.head.ref
          )
          .sort((a, b) => String(b.run_started_at).localeCompare(String(a.run_started_at)))[0];
        if (trusted) {
          await actions.reRunWorkflow({ owner: owner, repo: repo, run_id: trusted.id });
          rerun = 'requested';
        }
      } catch (error) {
        rerun =
          typeof error === 'object' && error !== null && 'status' in error && error.status === 403
            ? 'unavailable'
            : 'failed';
      }
      const credentialClass = 'existing_github_credential';
      // Secret-free audit trail: record the credential class used for the
      // gate rerun and the rerun outcome. No tokens or secrets are logged --
      // only the credential class label, the rerun status, and non-sensitive
      // approval identifiers.
      getLog().info(
        {
          approvalId: result.approval.approval_id,
          repo: result.approval.repo,
          prNumber: result.approval.pr_number,
          credentialClass,
          rerun,
        },
        'board_scope_approval_revoke_completed'
      );
      return c.json({
        approval: result.approval,
        rerun,
        credential_class: credentialClass,
      });
    } catch (error) {
      if (isBoardPrincipalAuthError(error)) return apiError(c, 401, (error as Error).message);
      getLog().error({ err: error }, 'board_scope_approval_revoke_failed');
      return apiError(c, 500, 'Failed to revoke scope approval');
    }
  });

  app.openapi(
    readScopeApprovalRoute,
    async c => {
      try {
        const url = new URL(c.req.url);
        const query = scopeApprovalPublicReadQuerySchema.parse(
          Object.fromEntries(url.searchParams)
        );
        return c.json(await boardScopeApprovalDb.getScopeApprovalDecision(query));
      } catch (error) {
        if (error instanceof z.ZodError)
          return c.json({ decision: 'deny' as const, reason: 'invalid_query' as const }, 400);
        getLog().error({ err: error }, 'board_scope_approval_read_failed');
        return c.json({ decision: 'deny' as const, reason: 'server_error' as const }, 500);
      }
    },
    (result, c) => {
      if (!result.success)
        return c.json({ decision: 'deny' as const, reason: 'invalid_query' as const }, 400);
      return undefined;
    }
  );

  // =======================================================================
  // Execution claim handlers (M-27B)
  // =======================================================================

  const executionClaimStatusByCode: Record<
    executionClaimsDb.ClaimFailureCode,
    400 | 401 | 404 | 409
  > = {
    validation_failed: 400,
    authority_rejected: 401,
    claim_conflict: 409,
    stale_fence: 409,
    reconciliation_required: 409,
    effect_attempt_mismatch: 409,
    not_found: 404,
  };

  function claimError(
    c: Context,
    code: executionClaimsDb.ClaimFailureCode,
    message: string
  ): Response {
    return c.json({ error: { code, message } }, executionClaimStatusByCode[code]);
  }

  function requireHolderToken(c: Context): string | null {
    return c.req.header('x-xo-holder-token')?.trim() || null;
  }

  registerOpenApiRoute(acquireExecutionClaimRoute, async c => {
    try {
      const body = getValidatedBody(c, acquireExecutionClaimBodySchema);
      const principal = await boardAuthorityDb.authenticateBoardPrincipal(
        boardPrincipalProofFromHeaders(c)
      );
      const holderToken = requireHolderToken(c);
      if (!holderToken) return claimError(c, 'authority_rejected', 'missing_holder_token');
      const result = await executionClaimsDb.acquireExecutionClaim({
        motion_id: body.motion_id,
        action_kind: body.action_kind,
        environment: body.environment,
        target_sha: body.target_sha,
        motion_file_path: body.motion_file_path,
        xo_holder_id: body.xo_holder_id,
        xo_lease_id: body.xo_lease_id,
        xo_fencing_token: body.xo_fencing_token,
        xo_holder_token: holderToken,
        lease_duration_ms: body.lease_duration_ms,
        initiator_principal_id: principal.principal_id,
        initiator_seat_id: principal.seat_id,
      });
      if (!result.ok) return claimError(c, result.code, result.message);
      return c.json(
        { claim: result.claim, created: result.created, outcome: result.outcome },
        result.created ? 201 : 200
      );
    } catch (error) {
      if (isBoardPrincipalAuthError(error)) return apiError(c, 401, (error as Error).message);
      getLog().error({ err: error }, 'execution_claim_acquire_failed');
      return apiError(c, 500, 'Failed to acquire execution claim');
    }
  });

  registerOpenApiRoute(renewExecutionClaimRoute, async c => {
    try {
      const body = getValidatedBody(c, renewExecutionClaimBodySchema);
      await boardAuthorityDb.authenticateBoardPrincipal(boardPrincipalProofFromHeaders(c));
      const holderToken = requireHolderToken(c);
      if (!holderToken) return claimError(c, 'authority_rejected', 'missing_holder_token');
      const result = await executionClaimsDb.renewExecutionClaim({
        claim_id: c.req.param('claim_id') ?? '',
        execution_fencing_token: body.execution_fencing_token,
        xo_holder_id: body.xo_holder_id,
        xo_lease_id: body.xo_lease_id,
        xo_fencing_token: body.xo_fencing_token,
        xo_holder_token: holderToken,
        lease_duration_ms: body.lease_duration_ms,
      });
      if (!result.ok) return claimError(c, result.code, result.message);
      return c.json({ claim: result.claim, renewed: true as const });
    } catch (error) {
      if (isBoardPrincipalAuthError(error)) return apiError(c, 401, (error as Error).message);
      getLog().error({ err: error }, 'execution_claim_renew_failed');
      return apiError(c, 500, 'Failed to renew execution claim');
    }
  });

  registerOpenApiRoute(preEffectExecutionClaimRoute, async c => {
    try {
      const body = getValidatedBody(c, executionFenceBodySchema);
      await boardAuthorityDb.authenticateBoardPrincipal(boardPrincipalProofFromHeaders(c));
      const holderToken = requireHolderToken(c);
      if (!holderToken) return claimError(c, 'authority_rejected', 'missing_holder_token');
      const result = await executionClaimsDb.validateExecutionFence({
        claim_id: c.req.param('claim_id') ?? '',
        execution_fencing_token: body.execution_fencing_token,
        xo_holder_id: body.xo_holder_id,
        xo_lease_id: body.xo_lease_id,
        xo_fencing_token: body.xo_fencing_token,
        xo_holder_token: holderToken,
      });
      if (!result.ok) return claimError(c, result.code, result.message);
      return c.json({
        claim_id: result.claim_id,
        permitted: true as const,
        effect_attempt_id: result.effect_attempt_id,
        execution_fencing_token: result.execution_fencing_token,
        motion_revision_sha: result.motion_revision_sha,
      });
    } catch (error) {
      if (isBoardPrincipalAuthError(error)) return apiError(c, 401, (error as Error).message);
      getLog().error({ err: error }, 'execution_claim_pre_effect_failed');
      return apiError(c, 500, 'Failed to validate execution fence');
    }
  });

  registerOpenApiRoute(reconciliationRequiredExecutionClaimRoute, async c => {
    try {
      const body = getValidatedBody(c, reconciliationRequiredBodySchema);
      await boardAuthorityDb.authenticateBoardPrincipal(boardPrincipalProofFromHeaders(c));
      const holderToken = requireHolderToken(c);
      if (!holderToken) return claimError(c, 'authority_rejected', 'missing_holder_token');
      const result = await executionClaimsDb.markExecutionReconciliationRequired({
        claim_id: c.req.param('claim_id') ?? '',
        execution_fencing_token: body.execution_fencing_token,
        xo_holder_id: body.xo_holder_id,
        xo_lease_id: body.xo_lease_id,
        xo_fencing_token: body.xo_fencing_token,
        xo_holder_token: holderToken,
        effect_attempt_id: body.effect_attempt_id,
        uncertainty: body.uncertainty,
      });
      if (!result.ok) return claimError(c, result.code, result.message);
      return c.json({ claim: result.claim, reconciliation_required: true as const });
    } catch (error) {
      if (isBoardPrincipalAuthError(error)) return apiError(c, 401, (error as Error).message);
      getLog().error({ err: error }, 'execution_claim_reconciliation_required_failed');
      return apiError(c, 500, 'Failed to record reconciliation requirement');
    }
  });

  registerOpenApiRoute(reconcileExecutionClaimRoute, async c => {
    try {
      const body = getValidatedBody(c, reconcileExecutionClaimBodySchema);
      await boardAuthorityDb.authenticateBoardPrincipal(boardPrincipalProofFromHeaders(c));
      const holderToken = requireHolderToken(c);
      if (!holderToken) return claimError(c, 'authority_rejected', 'missing_holder_token');
      const result = await executionClaimsDb.resolveExecutionReconciliation({
        claim_id: c.req.param('claim_id') ?? '',
        execution_fencing_token: body.execution_fencing_token,
        xo_holder_id: body.xo_holder_id,
        xo_lease_id: body.xo_lease_id,
        xo_fencing_token: body.xo_fencing_token,
        xo_holder_token: holderToken,
        effect_attempt_id: body.effect_attempt_id,
        resolution: body.resolution,
        evidence: body.evidence,
        external_effect_reference: body.external_effect_reference ?? null,
      });
      if (!result.ok) return claimError(c, result.code, result.message);
      return c.json({ claim: result.claim, resolution: body.resolution });
    } catch (error) {
      if (isBoardPrincipalAuthError(error)) return apiError(c, 401, (error as Error).message);
      getLog().error({ err: error }, 'execution_claim_reconcile_failed');
      return apiError(c, 500, 'Failed to resolve execution reconciliation');
    }
  });

  registerOpenApiRoute(releaseExecutionClaimRoute, async c => {
    try {
      const body = getValidatedBody(c, executionFenceBodySchema);
      await boardAuthorityDb.authenticateBoardPrincipal(boardPrincipalProofFromHeaders(c));
      const holderToken = requireHolderToken(c);
      if (!holderToken) return claimError(c, 'authority_rejected', 'missing_holder_token');
      const result = await executionClaimsDb.releaseExecutionClaim({
        claim_id: c.req.param('claim_id') ?? '',
        execution_fencing_token: body.execution_fencing_token,
        xo_holder_id: body.xo_holder_id,
        xo_lease_id: body.xo_lease_id,
        xo_fencing_token: body.xo_fencing_token,
        xo_holder_token: holderToken,
      });
      if (!result.ok) return claimError(c, result.code, result.message);
      return c.json({ claim: result.claim, released: true as const });
    } catch (error) {
      if (isBoardPrincipalAuthError(error)) return apiError(c, 401, (error as Error).message);
      getLog().error({ err: error }, 'execution_claim_release_failed');
      return apiError(c, 500, 'Failed to release execution claim');
    }
  });

  registerOpenApiRoute(completeExecutionClaimRoute, async c => {
    try {
      const body = getValidatedBody(c, completeExecutionClaimBodySchema);
      await boardAuthorityDb.authenticateBoardPrincipal(boardPrincipalProofFromHeaders(c));
      const holderToken = requireHolderToken(c);
      if (!holderToken) return claimError(c, 'authority_rejected', 'missing_holder_token');
      const result = await executionClaimsDb.completeExecutionClaim({
        claim_id: c.req.param('claim_id') ?? '',
        execution_fencing_token: body.execution_fencing_token,
        xo_holder_id: body.xo_holder_id,
        xo_lease_id: body.xo_lease_id,
        xo_fencing_token: body.xo_fencing_token,
        xo_holder_token: holderToken,
        effect_attempt_id: body.effect_attempt_id,
        external_effect_reference: body.external_effect_reference,
        evidence: body.evidence,
      });
      if (!result.ok) return claimError(c, result.code, result.message);
      return c.json({ claim: result.claim, completed: true as const });
    } catch (error) {
      if (isBoardPrincipalAuthError(error)) return apiError(c, 401, (error as Error).message);
      getLog().error({ err: error }, 'execution_claim_complete_failed');
      return apiError(c, 500, 'Failed to complete execution claim');
    }
  });

  registerOpenApiRoute(getExecutionClaimRoute, async c => {
    try {
      const claim = await executionClaimsDb.getExecutionClaim({
        motion_id: c.req.query('motion_id') ?? '',
        action_kind: c.req.query('action_kind') ?? '',
        environment: c.req.query('environment') ?? '',
        target_sha: c.req.query('target_sha') ?? '',
      });
      if (!claim) return claimError(c, 'not_found', 'claim_not_found');
      return c.json({ claim });
    } catch (error) {
      getLog().error({ err: error }, 'execution_claim_get_failed');
      return apiError(c, 500, 'Failed to read execution claim');
    }
  });

  // =========================================================================
  // This route alone supplies the authenticated operator path. Automatic merge consumers
  // remain paused and cannot mint or spend an authorization.
  app.post(
    OPERATOR_MERGE_PATH,
    createOperatorMergeHandler(
      c => boardAuthorityDb.authenticateBoardPrincipal(boardPrincipalProofFromHeaders(c)),
      {
        policies: () => OPERATOR_MERGE_POLICIES,
        authorize: readOperatorMergeAuthorization,
        read: readOperatorMergeEvidence,
        reserve: appendOperatorMergeEvent,
        record: appendOperatorMergeEvent,
        write: writeOperatorMerge,
      }
    )
  );
  app.post(
    OPERATOR_MERGE_AUTHORITY_PATH,
    createOperatorMergeAuthorityHandler(
      c => boardAuthorityDb.authenticateBoardPrincipal(boardPrincipalProofFromHeaders(c)),
      () => OPERATOR_MERGE_POLICIES,
      captureOperatorMergeEvidence
    )
  );

  // M-31 Overseer merge-steward substrate handlers (M-42 Slice 2).
  // All typed failures fail closed with HTTP 409; the capability gate denies
  // with 403. No provider mutation is reachable from any handler below.
  // =========================================================================

  function m31FailureResponse(c: Context, failure: mergeStewardDb.M31TypedFailure): Response {
    return c.json({ error: { failure, message: failure } }, 409);
  }

  registerOpenApiRoute(registerM31SnapshotRoute, async c => {
    try {
      const body = getValidatedBody(c, registerM31SnapshotBodySchema);
      await boardAuthorityDb.authenticateBoardPrincipal(boardPrincipalProofFromHeaders(c));
      const snapshot = await mergeStewardDb.registerM31Snapshot({
        snapshot_id: body.snapshot_id,
        repository: body.repository,
        capture_started_at: body.capture_started_at,
        capture_completed_at: body.capture_completed_at,
        operator_actor: body.operator_actor,
        operator_model: body.operator_model,
        read_only_query_method: body.read_only_query_method,
        base_branch: body.base_branch,
        base_sha: body.base_sha,
        predecessor_snapshot_id: body.predecessor_snapshot_id ?? null,
        predecessor_evidence_git_blob: body.predecessor_evidence_git_blob ?? null,
        artifact_path: body.artifact_path,
        git_object_format: body.git_object_format,
        evidence_git_blob: body.evidence_git_blob,
        mutation_attempted: body.mutation_attempted,
        fusion_calls_attempted: body.fusion_calls_attempted,
        members: body.members,
      });
      return c.json({ snapshot }, 201);
    } catch (error) {
      if (isBoardPrincipalAuthError(error)) return apiError(c, 401, (error as Error).message);
      getLog().error({ err: error }, 'm31_snapshot_register_failed');
      return apiError(c, 500, 'Failed to register M-31 snapshot');
    }
  });

  registerOpenApiRoute(getM31SnapshotRoute, async c => {
    try {
      await boardAuthorityDb.authenticateBoardPrincipal(boardPrincipalProofFromHeaders(c));
      const snapshot = await mergeStewardDb.getM31Snapshot(c.req.param('snapshot_id') ?? '');
      if (!snapshot) return apiError(c, 404, 'M-31 snapshot not found');
      return c.json({ snapshot });
    } catch (error) {
      if (isBoardPrincipalAuthError(error)) return apiError(c, 401, (error as Error).message);
      getLog().error({ err: error }, 'm31_snapshot_get_failed');
      return apiError(c, 500, 'Failed to read M-31 snapshot');
    }
  });

  registerOpenApiRoute(appendM31DiscrepancyRoute, async c => {
    try {
      const body = getValidatedBody(c, appendM31DiscrepancyBodySchema);
      await boardAuthorityDb.authenticateBoardPrincipal(boardPrincipalProofFromHeaders(c));
      const discrepancy = await mergeStewardDb.appendM31Discrepancy({
        snapshot_id: c.req.param('snapshot_id') ?? '',
        evidence_git_blob: body.evidence_git_blob,
        affected_rows: body.affected_rows,
        observed_conflict: body.observed_conflict,
        recorder: body.recorder,
        resolution: body.resolution ?? null,
        predecessor_discrepancy_id: body.predecessor_discrepancy_id ?? null,
      });
      return c.json({ discrepancy }, 201);
    } catch (error) {
      if (isBoardPrincipalAuthError(error)) return apiError(c, 401, (error as Error).message);
      getLog().error({ err: error }, 'm31_discrepancy_append_failed');
      return apiError(c, 500, 'Failed to append M-31 discrepancy');
    }
  });

  registerOpenApiRoute(createM31ProposalRoute, async c => {
    try {
      const body = getValidatedBody(c, createM31ProposalBodySchema);
      await boardAuthorityDb.authenticateBoardPrincipal(boardPrincipalProofFromHeaders(c));
      const result = await mergeStewardDb.createM31ActionProposal({
        proposal_id: body.proposal_id,
        repository: body.repository,
        pr_number: body.pr_number,
        head_sha: body.head_sha,
        base_branch: body.base_branch,
        base_sha: body.base_sha,
        snapshot_id: body.snapshot_id,
        evidence_path: body.evidence_path,
        action_kind: body.action_kind,
        action_parameters: body.action_parameters,
        actor: body.actor,
        policy_digest: body.policy_digest,
        verifier_registry_digest: body.verifier_registry_digest,
        ttl_ms: body.ttl_ms,
        max_evidence_age_ms: body.max_evidence_age_ms,
      });
      if (!result.ok) return m31FailureResponse(c, result.failure);
      return c.json({ proposal: result.value }, 201);
    } catch (error) {
      if (isBoardPrincipalAuthError(error)) return apiError(c, 401, (error as Error).message);
      getLog().error({ err: error }, 'm31_proposal_create_failed');
      return apiError(c, 500, 'Failed to create M-31 proposal');
    }
  });

  registerOpenApiRoute(getM31ProposalRoute, async c => {
    try {
      await boardAuthorityDb.authenticateBoardPrincipal(boardPrincipalProofFromHeaders(c));
      const proposal = await mergeStewardDb.getM31ActionProposal(c.req.param('proposal_id') ?? '');
      if (!proposal) return apiError(c, 404, 'M-31 proposal not found');
      return c.json({ proposal });
    } catch (error) {
      if (isBoardPrincipalAuthError(error)) return apiError(c, 401, (error as Error).message);
      getLog().error({ err: error }, 'm31_proposal_get_failed');
      return apiError(c, 500, 'Failed to read M-31 proposal');
    }
  });

  registerOpenApiRoute(compareAndConsumeM31ProposalRoute, async c => {
    try {
      const body = getValidatedBody(c, compareAndConsumeM31BodySchema);
      await boardAuthorityDb.authenticateBoardPrincipal(boardPrincipalProofFromHeaders(c));
      // The authenticated operator supplies the exact read-only live observation.
      // This slice reaches NO provider: the reader returns the submitted observation.
      const submittedObservation = body.observation;
      const reader: M31LiveStateReader = {
        readBoundState: async () => submittedObservation,
      };
      const result = await m31Substrate.prepareM31ActionPermit(
        {
          proposal_id: c.req.param('proposal_id') ?? '',
          validity_window_ms: body.validity_window_ms,
        },
        {
          liveStateReader: reader,
          capabilityGate: m31Substrate.createFailClosedM31CapabilityGate(),
        }
      );
      if (result.ok) return c.json({ permit: result.permit, receipt: result.receipt });
      if ('not_found' in result) return apiError(c, 404, 'M-31 proposal not found');
      if ('denied' in result) {
        return c.json(
          {
            error: {
              reason: 'gate_denied' as const,
              capability: result.denied.capability,
              message: result.denied.reason,
            },
          },
          403
        );
      }
      return m31FailureResponse(c, result.failure);
    } catch (error) {
      if (isBoardPrincipalAuthError(error)) return apiError(c, 401, (error as Error).message);
      if (error instanceof mergeStewardDb.M31ProposalNotFoundError) {
        return apiError(c, 404, 'M-31 proposal not found');
      }
      getLog().error({ err: error }, 'm31_compare_and_consume_failed');
      return apiError(c, 500, 'Failed to compare and consume M-31 proposal');
    }
  });

  registerOpenApiRoute(listOperatorCardsRoute, async c => {
    try {
      await boardAuthorityDb.authenticateBoardPrincipal(boardPrincipalProofFromHeaders(c));
      return c.json(
        await overseerBriefingDb.listOperatorCards({
          cursor: c.req.query('cursor') || undefined,
          limit: c.req.query('limit') ? Number(c.req.query('limit')) : undefined,
        })
      );
    } catch (error) {
      if (isBoardPrincipalAuthError(error)) return apiError(c, 401, (error as Error).message);
      getLog().error({ err: error }, 'operator_card_list_failed');
      return apiError(c, 500, 'Failed to list operator cards');
    }
  });

  registerOpenApiRoute(getOperatorCardRoute, async c => {
    try {
      await boardAuthorityDb.authenticateBoardPrincipal(boardPrincipalProofFromHeaders(c));
      const card = await overseerBriefingDb.getOperatorCard(c.req.param('card_id') ?? '');
      if (!card) return apiError(c, 404, 'Operator card not found');
      return c.json(card);
    } catch (error) {
      if (isBoardPrincipalAuthError(error)) return apiError(c, 401, (error as Error).message);
      getLog().error({ err: error }, 'operator_card_get_failed');
      return apiError(c, 500, 'Failed to read operator card');
    }
  });

  // GET /api/dashboard/provider-attempts -- read-only reliability feed.
  // Auth is covered by the global /api/* operator-token middleware above;
  // no per-route auth code needed. Returns raw rows; the cockpit aggregates.
  registerOpenApiRoute(listProviderAttemptsRoute, async c => {
    try {
      const since = c.req.query('since') || undefined;
      const limitRaw = c.req.query('limit');
      const limit = limitRaw ? Number(limitRaw) : undefined;
      const items = await workflowDb.listProviderAttemptsFeed({ since, limit });
      return c.json({ items });
    } catch (error) {
      getLog().error({ err: error }, 'provider_attempts_feed_failed');
      return apiError(c, 500, 'Failed to list provider attempts');
    }
  });

  // The staging surface has its own strict identity and scope checks on every path.
  registerStagingTurnRoutes(app, {
    verifyRunLink: async (owner, id) => {
      const run = await workflowDb.getWorkflowRun(id);
      const authority = run ? await workflowDb.getRunAuthority(run.id) : null;
      if (!run?.codebase_id || authority?.codebaseId !== run.codebase_id) return false;
      const remote = normalizeGitHubRemote(authority.canonicalRemote);
      switch (owner.product_issue) {
        case 6277:
          return remote === 'thinmansoftware/shopops' && authority.baseBranch === 'staging';
        case 6803:
          return remote === 'thinmansoftware/lspro-react' && authority.baseBranch === 'ce-staging';
        case 1501:
          return remote === 'thinmansoftware/lspro-react' && authority.baseBranch === 'staging';
        case 6436:
          return (
            remote === 'thinmansoftware/shopops-storefront' && authority.baseBranch === 'staging'
          );
      }
    },
  });

  // M-42 Slice 8: mount reviewed isolated M-31 target-v2 route module.
  // No provider mutation client is injected. Board principal auth required.
  registerM31TargetV2Routes(app, {
    authenticatePrincipal: async (request: Request) => {
      const token = request.headers.get('x-board-principal-token')?.trim();
      await boardAuthorityDb.authenticateBoardPrincipal({ principal_token: token });
    },
    registerSnapshot: input => m31TargetV2Db.registerM31SnapshotV2(input),
    getSnapshot: id => m31TargetV2Db.getM31SnapshotV2(id),
    appendDiscrepancy: input => m31TargetV2Db.appendM31DiscrepancyV2(input),
    resolveDiscrepancy: input => m31TargetV2Db.resolveM31DiscrepancyV2(input),
    createProposal: input => m31TargetV2Db.createM31ActionProposalV2(input),
    getProposal: id => m31TargetV2Db.getM31ActionProposalV2(id),
    preparePermit: async input =>
      m31TargetV2Db.compareAndConsumeM31ProposalV2({
        proposal_id: input.proposal_id,
        observation: input.observation,
        validity_window_ms: input.validity_window_ms,
      }),
  });

  // GET /api/stream/__dashboard__ -- multiplexed dashboard SSE (all workflow events)
  // IMPORTANT: Must be registered before /api/stream/:conversationId to avoid param capture.
  app.get('/api/stream/__dashboard__', async c => {
    return streamSSE(c, async stream => {
      await stream.writeSSE({
        data: JSON.stringify({ type: 'heartbeat', timestamp: Date.now() }),
      });

      webAdapter.registerStream('__dashboard__', stream);
      getLog().debug({ streamId: '__dashboard__' }, 'dashboard_sse_opened');

      stream.onAbort(() => {
        getLog().debug({ streamId: '__dashboard__' }, 'dashboard_sse_disconnected');
        webAdapter.removeStream('__dashboard__', stream);
      });

      try {
        while (true) {
          await stream.sleep(30000);
          if (!stream.closed) {
            await stream.writeSSE({
              data: JSON.stringify({ type: 'heartbeat', timestamp: Date.now() }),
            });
          }
        }
      } catch (e: unknown) {
        const msg = (e as Error).message ?? '';
        if (!msg.includes('aborted') && !msg.includes('closed') && !msg.includes('cancel')) {
          getLog().warn({ err: e as Error }, 'dashboard_sse_heartbeat_error');
        }
      } finally {
        webAdapter.removeStream('__dashboard__', stream);
        getLog().debug({ streamId: '__dashboard__' }, 'dashboard_sse_closed');
      }
    });
  });

  // GET /api/stream/:conversationId - SSE streaming
  app.get('/api/stream/:conversationId', async c => {
    const conversationId = c.req.param('conversationId');

    return streamSSE(c, async stream => {
      // Send initial heartbeat immediately to flush HTTP headers.
      // Without this, EventSource stays in CONNECTING state until the first write.
      await stream.writeSSE({
        data: JSON.stringify({ type: 'heartbeat', timestamp: Date.now() }),
      });

      webAdapter.registerStream(conversationId, stream);
      getLog().debug({ conversationId }, 'sse_stream_opened');

      stream.onAbort(() => {
        getLog().debug({ conversationId }, 'sse_client_disconnected');
        webAdapter.removeStream(conversationId, stream);
      });

      try {
        while (true) {
          await stream.sleep(30000);
          if (!stream.closed) {
            await stream.writeSSE({
              data: JSON.stringify({ type: 'heartbeat', timestamp: Date.now() }),
            });
          }
        }
      } catch (e: unknown) {
        // stream.sleep() throws when client disconnects -- expected behavior.
        // Log unexpected errors for debugging.
        const msg = (e as Error).message ?? '';
        if (!msg.includes('aborted') && !msg.includes('closed') && !msg.includes('cancel')) {
          getLog().warn({ err: e as Error, conversationId }, 'sse_heartbeat_error');
        }
      } finally {
        webAdapter.removeStream(conversationId, stream);
        getLog().debug({ conversationId }, 'sse_stream_closed');
      }
    });
  });

  // GET /api/codebases - List codebases
  registerOpenApiRoute(listCodebasesRoute, async c => {
    try {
      const codebases = await codebaseDb.listCodebases();

      // Deduplicate by repository_url (keep most recently updated)
      const normalizeUrl = (url: string): string => url.replace(/\.git$/, '');
      const seen = new Map<string, (typeof codebases)[number]>();
      const deduped: (typeof codebases)[number][] = [];
      for (const cb of codebases) {
        if (!cb.repository_url) {
          deduped.push(cb);
          continue;
        }
        const key = normalizeUrl(cb.repository_url);
        const existing = seen.get(key);
        if (!existing || cb.updated_at > existing.updated_at) {
          seen.set(key, cb);
        }
      }
      deduped.push(...seen.values());
      deduped.sort((a, b) => a.name.localeCompare(b.name));

      return c.json(
        deduped.map(cb => {
          let commands = cb.commands;
          if (typeof commands === 'string') {
            try {
              commands = JSON.parse(commands);
            } catch (parseErr) {
              getLog().error({ err: parseErr, codebaseId: cb.id }, 'corrupted_commands_json');
              commands = {};
            }
          }
          return { ...cb, commands, project_record: readProjectRecord(cb) };
        })
      );
    } catch (error) {
      getLog().error({ err: error }, 'list_codebases_failed');
      return apiError(c, 500, 'Failed to list codebases');
    }
  });

  // GET /api/codebases/:id - Codebase detail
  registerOpenApiRoute(getCodebaseRoute, async c => {
    try {
      const codebase = await codebaseDb.getCodebase(c.req.param('id') ?? '');
      if (!codebase) {
        return apiError(c, 404, 'Codebase not found');
      }
      let commands = codebase.commands;
      if (typeof commands === 'string') {
        try {
          commands = JSON.parse(commands);
        } catch (parseErr) {
          getLog().error({ err: parseErr, codebaseId: codebase.id }, 'corrupted_commands_json');
          commands = {};
        }
      }
      return c.json({ ...codebase, commands, project_record: readProjectRecord(codebase) });
    } catch (error) {
      getLog().error({ err: error }, 'get_codebase_failed');
      return apiError(c, 500, 'Failed to get codebase');
    }
  });

  // POST /api/codebases - Add a project (clone from URL or register local path)
  registerOpenApiRoute(addCodebaseRoute, async c => {
    const body = getValidatedBody(c, addCodebaseBodySchema);

    try {
      // .refine() guarantees exactly one of url/path is present
      const result = body.url
        ? await cloneRepository(body.url)
        : await registerRepository(body.path ?? '');

      // Fetch the full codebase record for a consistent response
      const codebase = await codebaseDb.getCodebase(result.codebaseId);
      if (!codebase) {
        return apiError(c, 500, 'Codebase created but not found');
      }

      return c.json(
        { ...codebase, project_record: readProjectRecord(codebase) },
        result.alreadyExisted ? 200 : 201
      );
    } catch (error) {
      getLog().error({ err: error }, 'add_codebase_failed');
      return apiError(
        c,
        500,
        `Failed to add codebase: ${(error as Error).message ?? 'unknown error'}`
      );
    }
  });

  // PATCH /api/codebases/:id - Edit registration metadata
  registerOpenApiRoute(updateCodebaseRoute, async c => {
    const id = c.req.param('id') ?? '';
    const body = getValidatedBody(c, updateCodebaseBodySchema);

    try {
      const codebase = await codebaseDb.getCodebase(id);
      if (!codebase) {
        return apiError(c, 404, 'Codebase not found');
      }

      if (typeof body.repository_url === 'string') {
        let repositoryUrl: URL;
        try {
          repositoryUrl = new URL(body.repository_url);
        } catch {
          return apiError(c, 400, 'repository_url_invalid');
        }
        if (repositoryUrl.username || repositoryUrl.password) {
          return apiError(c, 400, 'repository_url_contains_credential');
        }
      }

      if (body.default_branch !== undefined) {
        const effectiveRepositoryUrl = Object.prototype.hasOwnProperty.call(body, 'repository_url')
          ? body.repository_url
          : codebase.repository_url;
        if (!effectiveRepositoryUrl) {
          return apiError(c, 409, 'repository_url_not_github');
        }

        const repoParts = normalizeRepo(effectiveRepositoryUrl).split('/');
        if (repoParts.length !== 2 || repoParts.some(part => part.length === 0)) {
          return apiError(c, 409, 'repository_url_not_github');
        }

        const [owner, repo] = repoParts;
        const url = `https://api.github.com/repos/${encodeURIComponent(owner ?? '')}/${encodeURIComponent(repo ?? '')}/branches/${encodeURIComponent(body.default_branch)}`;
        const verificationUnavailable = (): Response =>
          apiError(c, 502, 'branch_verification_unavailable');
        let verificationResponse: Response;
        try {
          verificationResponse = await serviceGitHubFetchWithPermissionFallback({
            service: 'smart_cauldron',
            url,
          });
        } catch {
          return verificationUnavailable();
        }
        if (verificationResponse.status === 404) {
          return apiError(c, 422, 'branch_not_found_on_remote');
        }
        if (!verificationResponse.ok) {
          return verificationUnavailable();
        }
      }

      await codebaseDb.updateCodebase(id, {
        ...body,
        project_record:
          body.project_record === undefined
            ? undefined
            : body.project_record === null
              ? null
              : JSON.stringify(body.project_record),
      });
      const updated = await codebaseDb.getCodebase(id);
      if (!updated) {
        return apiError(c, 500, 'Codebase updated but not found');
      }

      let commands = updated.commands;
      if (typeof commands === 'string') {
        try {
          commands = JSON.parse(commands);
        } catch (parseErr) {
          getLog().error({ err: parseErr, codebaseId: updated.id }, 'corrupted_commands_json');
          commands = {};
        }
      }

      const changes: Record<string, { from: unknown; to: unknown }> = {};
      for (const field of ['name', 'default_branch', 'default_cwd', 'repository_url'] as const) {
        if (!Object.prototype.hasOwnProperty.call(body, field)) continue;
        const from = codebase[field];
        const to = body[field];
        changes[field] =
          field === 'repository_url'
            ? {
                from: typeof from === 'string' ? sanitizeCredentials(from) : from,
                to: typeof to === 'string' ? sanitizeCredentials(to) : to,
              }
            : { from, to };
      }
      getLog().info({ codebaseId: id, changes }, 'codebase_updated');

      return c.json({ ...updated, commands, project_record: readProjectRecord(updated) });
    } catch (error) {
      getLog().error({ err: error, codebaseId: id }, 'update_codebase_failed');
      return apiError(c, 500, 'Failed to update codebase');
    }
  });

  // DELETE /api/codebases/:id - Delete a project and clean up
  registerOpenApiRoute(deleteCodebaseRoute, async c => {
    const id = c.req.param('id') ?? '';
    try {
      const codebase = await codebaseDb.getCodebase(id);
      if (!codebase) {
        return apiError(c, 404, 'Codebase not found');
      }

      // Clean up isolation environments (worktrees)
      const environments = await isolationEnvDb.listByCodebase(id);
      for (const env of environments) {
        try {
          await removeWorktree(toRepoPath(codebase.default_cwd), toWorktreePath(env.working_path));
          getLog().info({ path: env.working_path }, 'worktree_removed');
        } catch (wtErr) {
          // Worktree may already be gone -- log but continue
          getLog().warn({ err: wtErr, path: env.working_path }, 'worktree_remove_failed');
        }
        await isolationEnvDb.updateStatus(env.id, 'destroyed');
      }

      // Delete from database (unlinks conversations and sessions)
      await codebaseDb.deleteCodebase(id);

      // Remove workspace directory from disk -- only for Archon-managed repos
      const workspacesRoot = normalize(getArchonWorkspacesPath());
      const normalizedCwd = normalize(codebase.default_cwd);
      if (
        normalizedCwd.startsWith(workspacesRoot + '/') ||
        normalizedCwd.startsWith(workspacesRoot + '\\')
      ) {
        try {
          await rm(normalizedCwd, { recursive: true, force: true });
          getLog().info({ path: normalizedCwd }, 'workspace_removed');
        } catch (rmErr) {
          // Directory may not exist -- log but don't fail
          getLog().warn({ err: rmErr, path: codebase.default_cwd }, 'workspace_remove_failed');
        }
      } else {
        getLog().info({ path: codebase.default_cwd }, 'external_repo_skip_deletion');
      }

      return c.json({ success: true });
    } catch (error) {
      getLog().error({ err: error }, 'delete_codebase_failed');
      return apiError(c, 500, 'Failed to delete codebase');
    }
  });

  // GET /api/codebases/:id/env - List env var keys for a codebase (values never returned)
  registerOpenApiRoute(listEnvVarsRoute, async c => {
    const id = c.req.param('id') ?? '';
    try {
      const codebase = await codebaseDb.getCodebase(id);
      if (!codebase) return apiError(c, 404, 'Codebase not found');
      const envVars = await envVarDb.getCodebaseEnvVars(id);
      return c.json({ keys: Object.keys(envVars) });
    } catch (error) {
      getLog().error({ err: error, codebaseId: id }, 'list_env_vars_failed');
      return apiError(c, 500, 'Failed to list env vars');
    }
  });

  // PUT /api/codebases/:id/env - Set (upsert) an env var
  registerOpenApiRoute(setEnvVarRoute, async c => {
    const id = c.req.param('id') ?? '';
    try {
      const body = getValidatedBody(c, setEnvVarBodySchema);
      const codebase = await codebaseDb.getCodebase(id);
      if (!codebase) return apiError(c, 404, 'Codebase not found');
      await envVarDb.setCodebaseEnvVar(id, body.key, body.value);
      return c.json({ success: true });
    } catch (error) {
      getLog().error({ err: error, codebaseId: id }, 'set_env_var_failed');
      return apiError(c, 500, 'Failed to set env var');
    }
  });

  // DELETE /api/codebases/:id/env/:key - Delete an env var
  registerOpenApiRoute(deleteEnvVarRoute, async c => {
    const id = c.req.param('id') ?? '';
    const key = c.req.param('key') ?? '';
    try {
      const codebase = await codebaseDb.getCodebase(id);
      if (!codebase) return apiError(c, 404, 'Codebase not found');
      await envVarDb.deleteCodebaseEnvVar(id, key);
      return c.json({ success: true });
    } catch (error) {
      getLog().error({ err: error, codebaseId: id, key }, 'delete_env_var_failed');
      return apiError(c, 500, 'Failed to delete env var');
    }
  });

  /**
   * Register a route with OpenAPI spec generation and input validation.
   * Zod validates inputs (query, params, body) at runtime via defaultHook.
   * Response schemas are used for OpenAPI spec generation only -- output is not
   * validated at runtime. The `as never` cast bypasses TypedResponse constraints.
   */
  function registerOpenApiRoute(
    route: ReturnType<typeof createRoute>,
    handler: (c: Context) => Response | Promise<Response>
  ): void {
    app.openapi(route, handler as never);
  }

  /**
   * Access Zod-validated body from a handler registered via registerOpenApiRoute.
   * Returns the schema OUTPUT type (post-parse), so `.default(...)` values are
   * typed non-optional -- the validator applies defaults at runtime before the
   * handler runs.
   */
  function getValidatedBody<T>(c: Context, _schema: z.ZodType<T, z.ZodTypeDef, unknown>): T {
    return (c.req as unknown as { valid(k: 'json'): T }).valid('json');
  }

  function getValidatedQuery<T>(c: Context, _schema: z.ZodType<T, z.ZodTypeDef, unknown>): T {
    return (c.req as unknown as { valid(k: 'query'): T }).valid('query');
  }

  // Serve OpenAPI spec
  app.doc('/api/openapi.json', {
    openapi: '3.0.0',
    info: { title: 'Archon API', version: '1.0.0' },
  });

  // =========================================================================
  // Workflow endpoints
  // =========================================================================

  // GET /api/public/workflows/runs - Portfolio-safe workflow run summary.
  app.get('/api/public/workflows/runs', async c => {
    try {
      const rawLimit = Number.parseInt(c.req.query('limit') ?? '20', 10);
      const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(rawLimit, 50)) : 20;
      const runs = await workflowDb.listWorkflowRuns({ limit });
      const publicRuns = await Promise.all(runs.map(sanitizeWorkflowRunForPublic));
      return c.json({ runs: publicRuns });
    } catch (error) {
      getLog().error({ err: error }, 'public_workflow_runs_failed');
      return apiError(c, 500, 'Failed to list public workflow runs');
    }
  });

  // GET /api/workflows - Discover available workflows
  registerOpenApiRoute(getWorkflowsRoute, async c => {
    try {
      const cwd = c.req.query('cwd');
      let workingDir = cwd;

      // Validate caller-supplied cwd against registered codebase paths
      if (cwd) {
        if (!(await validateCwd(cwd))) {
          return apiError(c, 400, 'Invalid cwd: must match a registered codebase path');
        }
      } else {
        // Fallback to first codebase's default_cwd
        const codebases = await codebaseDb.listCodebases();
        if (codebases.length > 0) {
          workingDir = codebases[0].default_cwd;
        }
      }

      if (!workingDir) {
        return c.json({
          workflows: [],
          validation_errors: { count: 0, endpoint: '/api/workflows/errors' },
        });
      }

      const result = await discoverWorkflowsWithConfig(workingDir, loadConfig);
      const loaderErrors = getLoaderErrors();
      return c.json({
        workflows: result.workflows.map(ws => ({ workflow: ws.workflow, source: ws.source })),
        errors: result.errors.length > 0 ? result.errors : undefined,
        validation_errors: { count: loaderErrors.length, endpoint: '/api/workflows/errors' },
      });
    } catch (error) {
      // Workflow discovery can fail if cwd is stale or deleted -- return empty with warning
      const err = error instanceof Error ? error : new Error(String(error));
      getLog().error({ err }, 'workflow_discovery_failed');
      return apiError(c, 500, `Workflow discovery failed: ${err.message}`);
    }
  });

  // GET /api/workflows/errors - Discover workflow loader errors
  registerOpenApiRoute(getWorkflowErrorsRoute, async c => {
    try {
      const cwd = c.req.query('cwd');
      let workingDir = cwd;

      if (cwd) {
        if (!(await validateCwd(cwd))) {
          return apiError(c, 400, 'Invalid cwd: must match a registered codebase path');
        }
      } else {
        const codebases = await codebaseDb.listCodebases();
        if (codebases.length > 0) {
          workingDir = codebases[0].default_cwd;
        }
      }

      if (!workingDir) {
        return c.json({ errors: [], count: 0 });
      }

      await discoverWorkflowsWithConfig(workingDir, loadConfig);
      const errors = getLoaderErrors();
      return c.json({ errors, count: errors.length });
    } catch (error) {
      const err = error instanceof Error ? error : new Error(String(error));
      getLog().error({ err }, 'workflow_errors_discovery_failed');
      return apiError(c, 500, `Workflow error discovery failed: ${err.message}`);
    }
  });

  // POST /api/workflows/:name/run - Run a workflow via the orchestrator
  registerOpenApiRoute(runWorkflowRoute, async c => {
    const workflowName = c.req.param('name') ?? '';
    if (!isValidCommandName(workflowName)) {
      return apiError(c, 400, 'Invalid workflow name');
    }
    try {
      const drainRejection = await rejectNewDispatchIfDraining(c);
      if (drainRejection) return drainRejection;
      const { conversationId, message, conductor, modelOverride } = getValidatedBody(
        c,
        runWorkflowBodySchema
      );
      if (modelOverride && conductor) {
        return c.json({ accepted: false, error: 'model_override_conductor_conflict' }, 400);
      }
      const overrideBindings = modelOverride
        ? [
            ...(modelOverride.workflow ? [modelOverride.workflow] : []),
            ...Object.values(modelOverride.nodes ?? {}),
          ]
        : [];
      if (overrideBindings.some(binding => binding.model.length === 0)) {
        return c.json({ accepted: false, error: 'model_override_empty_model' }, 400);
      }
      if (overrideBindings.some(binding => binding.provider === '')) {
        return c.json({ accepted: false, error: 'model_override_empty_provider' }, 400);
      }
      // The dispatch mode is decided once. A conductor dry run that cannot run
      // as a conductor dry run is rejected before any side effect: it must
      // never fall through to a real direct dispatch.
      const conductorDispatch =
        conductor?.enabled === true &&
        process.env.ARCHON_SMART_CAULDRON_DISPATCH_ENABLED === 'true';
      if (conductor?.dryRun === true && !conductorDispatch) {
        return c.json({ accepted: false, error: 'conductor_dry_run_unavailable' }, 400);
      }
      // Cauldron-for-code switch (bdc-xo#7161): a WO-backed run, direct or
      // conductor, is refused here while the switch is off and the WO is code,
      // before any conversation, message, title call or dispatch. The WO id is
      // read with the executor's own pattern. A conductor dry run fires nothing
      // and is not refused. An issue-only run (no WO id) is checked at the
      // dispatch point, against the frozen spec bytes, before any run row.
      const switchWoId = conductor?.woId ?? readDispatchWoId(message);
      if (switchWoId && !(conductorDispatch && conductor?.dryRun === true)) {
        const forCode = await checkCauldronForCode({
          woId: switchWoId,
          woClass: conductor?.woClass,
        });
        if (forCode.refused) {
          getLog().warn(
            { woId: switchWoId, workflowName, classSources: forCode.classSources },
            'workflow_run.cauldron_for_code_refused'
          );
          return c.json(
            {
              accepted: false,
              error: 'cauldron_for_code_off',
              woId: switchWoId,
              classSources: forCode.classSources,
            },
            409
          );
        }
      }
      // Persist user message and register DB ID (same as message endpoint).
      // /run callers may provide a fresh platform conversation id; create that
      // row up front so workflow dispatch can attach a run and web persistence
      // has a DB id for status/output messages.
      let conv: Awaited<ReturnType<typeof conversationDb.findConversationByPlatformId>> = null;
      try {
        conv = await conversationDb.findConversationByPlatformId(conversationId);
      } catch (e: unknown) {
        getLog().error({ err: e, conversationId }, 'conversation_lookup_failed');
      }
      if (!conv) {
        conv = await conversationDb.getOrCreateConversation('web', conversationId);
      }
      if (conv) {
        try {
          await messageDb.addMessage(conv.id, 'user', message);
        } catch (e: unknown) {
          getLog().error({ err: e, conversationId: conv.id }, 'message_persistence_failed');
        }
        webAdapter.setConversationDbId(conversationId, conv.id);
        // Generate title for sidebar (fire-and-forget)
        if (!conv.title) {
          void generateAndSetTitle(
            conv.id,
            message,
            conv.ai_assistant_type,
            getArchonWorkspacesPath(),
            workflowName
          );
        }
      }

      if (conductor && conductorDispatch) {
        const cascadeOptions = {
          woId: conductor.woId,
          woClass: conductor.woClass,
          tags: conductor.tags,
          entryOverride: conductor.entryOverride,
          dispatchId: conductor.idempotencyKey,
          dryRun: conductor.dryRun ?? false,
          project: conductor.project,
          token: c.req.header('x-archon-operator-token') ?? process.env.ARCHON_OPERATOR_TOKEN ?? '',
        };
        if (cascadeOptions.dryRun) {
          const record = await runCascade({
            ...cascadeOptions,
            deps: { seatUsage: conductorSeatUsage },
          });
          return c.json({
            accepted: true,
            status: record.status,
            dispatchMode: 'conductor' as const,
            cascadeId: record.cascadeId,
            entryTier: record.telemetry.entryTier,
          });
        }

        let resolveAdmission: ((record: Awaited<ReturnType<typeof runCascade>>) => void) | null =
          null;
        let rejectAdmission: ((error: unknown) => void) | null = null;
        const admission = new Promise<Awaited<ReturnType<typeof runCascade>>>((resolve, reject) => {
          resolveAdmission = resolve;
          rejectAdmission = reject;
        });
        const cascadePromise = runCascade({
          ...cascadeOptions,
          deps: {
            preflight: async tier => {
              const check = await validateWorkflowRunTarget(
                `/workflow run ${tier.workflowName}`,
                conv?.codebase_id
              );
              if (!check.valid) throw new Error(check.error);
            },
            seatUsage: conductorSeatUsage,
          },
          onAdmission: record => resolveAdmission?.(record),
        });
        void cascadePromise.catch((error: unknown) => {
          rejectAdmission?.(error);
          getLog().error(
            { err: error, cascadeId: conductor.idempotencyKey, woId: conductor.woId },
            'smart_cauldron_dispatch_failed'
          );
        });
        const admittedRecord = await admission;
        return c.json({
          accepted: true,
          status: admittedRecord.status === 'running' ? 'queued' : admittedRecord.status,
          dispatchMode: 'conductor' as const,
          cascadeId: admittedRecord.cascadeId,
        });
      }

      const fullMessage = `/workflow run ${workflowName} ${message}`;
      const check = await validateWorkflowRunTarget(fullMessage, conv?.codebase_id, modelOverride);
      if (!check.valid) {
        if (check.httpStatus === 503 && check.error === 'codex_auth_stale') {
          void postBuilderStatusAlert(
            'blocked',
            'codex auth stale -- dispatch refused',
            conductor?.woId
          );
          return c.json({ error: 'codex_auth_stale' }, 503);
        }
        return c.json({ accepted: false, error: check.error }, 400);
      }
      if (modelOverride) {
        if (!check.workflow) {
          return c.json({ accepted: false, error: 'model_override_workflow_unavailable' }, 400);
        }
        const unknownProvider = overrideBindings.find(
          binding => binding.provider && !isRegisteredProvider(binding.provider)
        )?.provider;
        if (unknownProvider) {
          return c.json(
            {
              accepted: false,
              error: `model_override_unknown_provider:${unknownProvider}`,
            },
            400
          );
        }
        const nodeIds = new Set(check.workflow.nodes.map(node => node.id));
        const unknownNode = Object.keys(modelOverride.nodes ?? {}).find(id => !nodeIds.has(id));
        if (unknownNode) {
          return c.json(
            { accepted: false, error: `model_override_unknown_node:${unknownNode}` },
            400
          );
        }
      }

      // Duplicate-fire guard (bdc-xo#1546): refuse a NEW independent fire while
      // another run for the same WO is still live. Cascade climbs carry prior-
      // attempt context and only fire after the prior run is terminal.
      const allowConcurrent =
        c.req.header('x-archon-allow-concurrent') === '1' ||
        c.req.header('x-archon-allow-concurrent') === 'true';
      const woId = conductor?.woId ?? extractWoIdFromMessage(message);
      const guarded = await dispatchGuardedWoRun({
        woId,
        authorizeConcurrent: allowConcurrent || isCascadeClimbMessage(message),
        dispatch: deferRelease =>
          dispatchToOrchestrator(
            conversationId,
            fullMessage,
            { modelOverride },
            undefined,
            undefined,
            deferRelease
          ),
      });
      if (!guarded.ok) {
        getLog().warn(
          { woId, liveRunIds: guarded.liveRuns.map(run => run.id), workflowName },
          'wo_duplicate_fire_refused'
        );
        return c.json(
          {
            accepted: false,
            error: guarded.error,
            woId,
            liveRuns: guarded.liveRuns,
            hint:
              guarded.error === 'wo_admission_in_progress'
                ? 'Retry after the current dispatch has finished admitting its run'
                : 'Cancel the live run or pass x-archon-allow-concurrent: 1 if you own the race',
          },
          409
        );
      }
      return c.json(guarded.result);
    } catch (error) {
      getLog().error({ err: error }, 'run_workflow_failed');
      return apiError(c, 500, 'Failed to run workflow');
    }
  });

  // GET /api/dashboard/runs - Enriched workflow runs for Command Center
  // Supports server-side search, status/date filtering, and offset pagination.
  registerOpenApiRoute(getDashboardRunsRoute, async c => {
    try {
      const rawStatus = c.req.query('status');
      const dashboardValidStatuses = [
        'pending',
        'running',
        'waiting_provider',
        'interrupted',
        'completed',
        'failed',
        'cancelled',
        'paused',
      ] as const;
      type DashboardRunStatus = (typeof dashboardValidStatuses)[number];
      const status: DashboardRunStatus | undefined =
        rawStatus && (dashboardValidStatuses as readonly string[]).includes(rawStatus)
          ? (rawStatus as DashboardRunStatus)
          : undefined;
      const codebaseId = c.req.query('codebaseId') ?? undefined;
      const search = c.req.query('search')?.trim() || undefined;
      const after = c.req.query('after') ?? undefined;
      const before = c.req.query('before') ?? undefined;
      const limitRaw = Number(c.req.query('limit'));
      const limit = Number.isNaN(limitRaw) ? 50 : Math.min(Math.max(1, limitRaw), 200);
      const offsetRaw = Number(c.req.query('offset'));
      const offset = Number.isNaN(offsetRaw) ? 0 : Math.max(0, offsetRaw);

      const includeArchived = c.req.query('includeArchived') === 'true';

      const result = await workflowDb.listDashboardRuns({
        status,
        codebaseId,
        search,
        after,
        before,
        limit,
        offset,
        includeArchived,
      });
      const runs = await Promise.all(
        result.runs.map(async run => ({
          ...run,
          outcome: await workflowDb.getRunOutcome(run.id),
        }))
      );
      return c.json({ ...result, runs });
    } catch (error) {
      getLog().error({ err: error }, 'list_dashboard_runs_failed');
      return apiError(c, 500, 'Failed to list dashboard runs');
    }
  });

  // POST /api/workflows/runs/cancel-stale - Cancel all stale running workflow runs
  registerOpenApiRoute(cancelStaleWorkflowRunsRoute, async c => {
    try {
      const result = await workflowDb.cancelStaleWorkflowRuns(30);
      for (const runId of result.ids) {
        void workflowEventDb.createWorkflowEvent({
          workflow_run_id: runId,
          event_type: 'run_cancelled',
          data: { reason: 'stale_run_cleanup', actor: 'api' },
        });
      }
      return c.json({ cancelled: result.count, runIds: result.ids });
    } catch (error) {
      getLog().error({ err: error }, 'cancel_stale_workflow_runs_failed');
      return apiError(c, 500, 'Failed to cancel stale workflow runs');
    }
  });

  // POST /api/workflows/runs/:runId/cancel - Cancel a workflow run
  registerOpenApiRoute(cancelWorkflowRunRoute, async c => {
    try {
      const runId = c.req.param('runId') ?? '';
      const body = (await c.req.json().catch(() => ({}))) as { reason?: string };
      const result = await cancelWorkflowRunAsActor(runId, { reason: body.reason, actor: 'api' });
      if (!result.ok) {
        return apiError(c, result.status, result.message);
      }
      return c.json({
        success: true,
        message: `Cancelled workflow: ${result.run.workflow_name}`,
        run: result.run,
      });
    } catch (error) {
      getLog().error({ err: error }, 'cancel_workflow_run_api_failed');
      return apiError(c, 500, 'Failed to cancel workflow run');
    }
  });

  // POST /api/workflows/runs/:runId/pause - Operator-triggered pause
  // Distinct from approval-gate pause (Rule of Three doctrine): no
  // ApprovalContext is required; the run flips to 'paused' and the global
  // Claude throttle blocks the next SDK call. Current iteration completes
  // naturally -- the DAG executor between-iteration check does not stop
  // running concurrent nodes (approval-gate semantics are preserved).
  registerOpenApiRoute(pauseWorkflowRunRoute, async c => {
    try {
      const runId = c.req.param('runId') ?? '';
      const run = await workflowDb.getWorkflowRun(runId);
      if (!run) {
        return apiError(c, 404, 'Workflow run not found');
      }
      if (run.status === 'paused') {
        return apiError(c, 409, 'Workflow run is already paused');
      }
      if (TERMINAL_WORKFLOW_STATUSES.includes(run.status)) {
        return apiError(c, 422, `Cannot pause workflow in '${run.status}' status`);
      }
      if (run.status !== 'running') {
        return apiError(c, 400, `Cannot pause workflow in '${run.status}' status`);
      }
      const body = (await c.req.json().catch(() => ({}))) as { reason?: string };
      const reason = body.reason ?? '';
      await workflowDb.pauseWorkflowRunByOperator(runId);
      void workflowEventDb.createWorkflowEvent({
        workflow_run_id: runId,
        event_type: 'run_paused',
        data: { reason, actor: 'operator' },
      });
      const updated = await workflowDb.getWorkflowRun(runId);
      const updatedRun = updated ?? {
        ...run,
        status: 'paused' as const,
      };
      return c.json({
        success: true,
        message: `Paused workflow: ${run.workflow_name}`,
        run: updatedRun,
      });
    } catch (error) {
      getLog().error({ err: error }, 'pause_workflow_run_api_failed');
      return apiError(c, 500, 'Failed to pause workflow run');
    }
  });

  // POST /api/cascades/:cascadeId/approve-frontier - Resolve a paused premium
  // climb by resuming it (WO-HARNESS-FRONTIER-CLIMB-APPROVAL-GATE-01). The gate
  // paused an AUTOMATIC climb into a premium tier so premium usage is never
  // burned unattended; an operator approve fires the premium tier exactly once.
  // The claim file makes this idempotent: a second approve is a no-op.
  registerOpenApiRoute(approveFrontierRoute, async c => {
    const cascadeId = c.req.param('cascadeId') ?? '';
    try {
      const record = await readCascadeRecordById(cascadeId);
      if (!record) {
        return apiError(c, 404, 'Cascade not found');
      }
      if (!record.frontierApproval) {
        return apiError(c, 422, 'Cascade is not awaiting frontier approval');
      }
      // Exactly-once guard: the first resolver (approve or reject) wins; any
      // later call observes the recorded resolution and returns an idempotent
      // no-op WITHOUT firing again.
      const claim = await claimFrontierResolution(cascadeId, 'approved');
      if (!claim.claimed) {
        return c.json({
          success: true,
          message: `Cascade ${cascadeId} already resolved (${claim.resolution})`,
          cascadeId,
          resolution: claim.resolution,
          status: record.status,
          alreadyResolved: true,
        });
      }
      // Scoped out (WO-HARNESS-T3-FRONTIER-RESUME-TRANSPORT-01, bdc-xo issue 4410):
      // a cascade fired by the T3 consumer runs over the in-process transport
      // (apiBaseUrl = the in-process origin), which this resume path cannot carry
      // yet. Refuse explicitly instead of firing against the synthetic host: no
      // dispatch, the approval rolls back, and the WO claim stays retained.
      if (record.frontierApproval.apiBaseUrl === IN_PROCESS_API_ORIGIN) {
        await releaseFrontierClaim(cascadeId);
        getLog().warn({ cascadeId, woId: record.woId }, 'frontier_approval_t3_resume_unsupported');
        return apiError(
          c,
          409,
          't3_frontier_resume_unsupported: resuming a T3-fired cascade is scoped to ' +
            'WO-HARNESS-T3-FRONTIER-RESUME-TRANSPORT-01 (bdc-xo issue 4410); the approval was rolled back.'
        );
      }
      const token =
        c.req.header('x-archon-operator-token') ?? process.env.ARCHON_OPERATOR_TOKEN ?? '';
      // Resume in the background; return once the resumed record is durable so
      // the HTTP response does not block on the entire premium fire.
      let resolveAdmission: ((r: Awaited<ReturnType<typeof resumeFrontierTier>>) => void) | null =
        null;
      const admission = new Promise<Awaited<ReturnType<typeof resumeFrontierTier>>>(resolve => {
        resolveAdmission = resolve;
      });
      const resumePromise = resumeFrontierTier(record, {
        token,
        onAdmission: r => resolveAdmission?.(r),
        // WO-HARNESS-T3-COMMAND-CONSUMER-01: the resumed cascade holds the shared
        // database WO claim, taken over from the paused cascade BEFORE dispatch.
        deps: { ...cascadeWoClaimDeps('frontier-resume') },
        beforeDispatch: async input =>
          takeOverWoClaimForResume({
            ...input,
            holder: 'frontier-resume',
            now: new Date().toISOString(),
          }),
      });
      void resumePromise.catch((error: unknown) => {
        getLog().error(
          { err: error, cascadeId, woId: record.woId },
          'frontier_approval_resume_failed'
        );
      });
      // Race so a synchronous resume failure surfaces as 500 instead of hanging.
      let admitted: Awaited<ReturnType<typeof resumeFrontierTier>>;
      try {
        admitted = await Promise.race([admission, resumePromise]);
      } catch (error) {
        if ((error as Error | null)?.name !== 'FrontierResumeClaimError') throw error;
        // Another cascade holds the WO claim: nothing fired. Roll the approval
        // back so the operator can retry once it clears.
        await releaseFrontierClaim(cascadeId);
        getLog().warn({ cascadeId, woId: record.woId }, 'frontier_approval_resume_claim_held');
        return apiError(
          c,
          409,
          `Frontier resume for ${record.woId} could not take over the WO claim: another cascade holds it. ` +
            'The approval was rolled back -- retry once it clears.'
        );
      }
      // A 'blocked' admission means the resumed cascade refused to fire because a
      // duplicate live cascade already holds the WO lock (smart-cauldron
      // acquireWoLock): nothing fired, no premium usage was spent, and the paused
      // record was left untouched by resumeFrontierTier. Roll back the approval
      // claim so the operator can retry/reject once the duplicate clears -- do NOT
      // report success, or the cascadeId would be wedged 'approved' forever with
      // neither a fire nor a path to re-resolve (WO Test 2 fail condition).
      if (admitted.status === 'blocked') {
        await releaseFrontierClaim(cascadeId);
        getLog().warn(
          { cascadeId, woId: record.woId, resumeCascadeId: admitted.cascadeId },
          'frontier_approval_resume_blocked'
        );
        return apiError(
          c,
          409,
          `Frontier resume for ${record.woId} could not fire: another cascade is already active for this WO. ` +
            'The approval was rolled back -- retry once it clears.'
        );
      }
      // 'refused': the Cauldron-for-code switch is off and the WO is code
      // (bdc-xo#7161). Nothing fired and the claim never moved; roll back too.
      if (admitted.status === 'refused') {
        await releaseFrontierClaim(cascadeId);
        getLog().warn(
          { cascadeId, woId: record.woId, refusalReason: admitted.refusalReason },
          'frontier_approval_resume_refused'
        );
        return apiError(
          c,
          409,
          `Frontier resume for ${record.woId} was refused: CAULDRON_FOR_CODE is off and the WO is code. ` +
            'Nothing fired; the approval was rolled back.'
        );
      }
      return c.json({
        success: true,
        message: `Approved frontier climb for ${record.woId}; resumed cascade ${admitted.cascadeId}`,
        cascadeId,
        resolution: 'approved' as const,
        status: admitted.status,
        resumeCascadeId: admitted.cascadeId,
      });
    } catch (error) {
      getLog().error({ err: error, cascadeId }, 'frontier_approval_approve_failed');
      return apiError(c, 500, 'Failed to approve frontier climb');
    }
  });

  // POST /api/cascades/:cascadeId/reject-frontier - Terminate a paused premium
  // climb as needs-human (no fire). Idempotent via the same claim file.
  registerOpenApiRoute(rejectFrontierRoute, async c => {
    const cascadeId = c.req.param('cascadeId') ?? '';
    try {
      const record = await readCascadeRecordById(cascadeId);
      if (!record) {
        return apiError(c, 404, 'Cascade not found');
      }
      if (!record.frontierApproval) {
        return apiError(c, 422, 'Cascade is not awaiting frontier approval');
      }
      const claim = await claimFrontierResolution(cascadeId, 'rejected');
      if (!claim.claimed) {
        return c.json({
          success: true,
          message: `Cascade ${cascadeId} already resolved (${claim.resolution})`,
          cascadeId,
          resolution: claim.resolution,
          status: record.status,
          alreadyResolved: true,
        });
      }
      const body = (await c.req.json().catch(() => ({}))) as { reason?: string };
      const reason = body.reason ?? '';
      const updated = await rejectFrontierTier(record, reason);
      return c.json({
        success: true,
        message: `Rejected frontier climb for ${record.woId} (needs-human, no fire)`,
        cascadeId,
        resolution: 'rejected' as const,
        status: updated.status,
      });
    } catch (error) {
      getLog().error({ err: error, cascadeId }, 'frontier_approval_reject_failed');
      return apiError(c, 500, 'Failed to reject frontier climb');
    }
  });

  // GET /api/admin/throttle - Read the current global Claude provider throttle state
  registerOpenApiRoute(getAdminThrottleRoute, async c => {
    try {
      const paused = claudeProviderThrottle.isThrottled();
      const engageContext = claudeProviderThrottle.getEngageContext();
      return c.json({
        success: true,
        paused,
        message: paused
          ? `Throttle engaged by ${engageContext?.engagedBy ?? 'unknown'}`
          : 'Throttle is released',
        ...(engageContext?.engagedBy ? { engagedBy: engageContext.engagedBy } : {}),
      });
    } catch (error) {
      getLog().error({ err: error }, 'get_admin_throttle_api_failed');
      return apiError(c, 500, 'Failed to read throttle state');
    }
  });

  // POST /api/admin/throttle - Toggle the global Claude provider throttle gate
  // When paused=true, every subsequent Claude SDK call awaits release.
  // When paused=false, queued waiters drain FIFO.
  // Auto-throttle (rate-limit-triggered) and operator-throttle share the same
  // gate; setting paused=true here keeps the gate closed even if auto-release
  // would have opened it, because engageContext.engagedBy flips to 'operator'.
  registerOpenApiRoute(adminThrottleRoute, async c => {
    try {
      const body = (await c.req.json().catch(() => null)) as { paused?: unknown } | null;
      if (!body || typeof body.paused !== 'boolean') {
        return apiError(c, 400, 'Body must include { paused: boolean }');
      }
      const wasThrottled = claudeProviderThrottle.isThrottled();
      claudeProviderThrottle.setThrottled(body.paused, { engagedBy: 'operator' });
      const nowThrottled = claudeProviderThrottle.isThrottled();
      const engageContext = claudeProviderThrottle.getEngageContext();
      const message = body.paused
        ? wasThrottled
          ? 'Throttle was already engaged; engagement context refreshed'
          : 'Throttle engaged -- Claude SDK calls will queue'
        : wasThrottled
          ? 'Throttle released -- queued Claude SDK calls drained'
          : 'Throttle was already released';
      return c.json({
        success: true,
        paused: nowThrottled,
        message,
        ...(engageContext?.engagedBy ? { engagedBy: engageContext.engagedBy } : {}),
      });
    } catch (error) {
      getLog().error({ err: error }, 'admin_throttle_api_failed');
      return apiError(c, 500, 'Failed to update throttle state');
    }
  });

  registerOpenApiRoute(getFuelglassSeatsRoute, async c => {
    try {
      const seats = await readAllSeats();
      const cutoff = getSeatCutoff();
      let cutoffResponse: {
        percent: number;
        source: 'operator' | 'env' | 'default';
        set_at?: string;
        set_by?: string;
      } = cutoff;
      if (cutoff.source === 'operator') {
        const row = await getOperatorSetting(FUELGLASS_SEAT_CUTOFF_SETTING_KEY);
        if (row) {
          cutoffResponse = {
            percent: cutoff.percent,
            source: cutoff.source,
            set_at: row.updated_at,
            set_by: row.updated_by,
          };
        }
      }
      return c.json({
        success: true,
        generated_at: new Date().toISOString(),
        cutoff: cutoffResponse,
        // The gate has no off switch (John Ranson, 2026-09-24).
        gate_enabled: true,
        seats,
      });
    } catch (error) {
      getLog().error({ err: error }, 'get_fuelglass_seats_api_failed');
      return apiError(c, 500, 'Failed to read seat usage');
    }
  });

  registerOpenApiRoute(postFuelglassCutoffRoute, async c => {
    try {
      const body = getValidatedBody(c, fuelglassCutoffBodySchema);
      if (body.percent !== null && !isValidSeatCutoff(body.percent)) {
        return apiError(c, 400, `${SEAT_CUTOFF_OUT_OF_RANGE}: percent must be between 1 and 95`);
      }
      if (body.percent === null) {
        await clearOperatorSetting(FUELGLASS_SEAT_CUTOFF_SETTING_KEY);
      } else {
        await setOperatorSetting(
          FUELGLASS_SEAT_CUTOFF_SETTING_KEY,
          String(body.percent),
          'operator-token',
          body.reason ?? null
        );
      }
      setSeatCutoffOverride(body.percent);
      return c.json({ success: true, cutoff: getSeatCutoff() });
    } catch (error) {
      getLog().error({ err: error }, 'fuelglass_cutoff_api_failed');
      return apiError(c, 500, 'Failed to update seat cutoff');
    }
  });

  // Rejected reading bodies are never logged or echoed. Credential checks run
  // on the raw JSON before the strict schema so the code names the real problem.
  registerOpenApiRoute(postFuelglassReadingRoute, async c => {
    let raw: unknown;
    try {
      raw = await c.req.json();
    } catch {
      return apiError(c, 400, 'invalid_json');
    }
    if (hasCredentialKey(raw)) return apiError(c, 400, 'credential_field_rejected');
    if (hasCredentialValue(raw)) return apiError(c, 400, 'credential_value_rejected');
    if (!isPlainRecord(raw) || Object.keys(raw).some(key => !PUSHED_READING_KEYS.has(key))) {
      return apiError(c, 400, 'unknown_field');
    }
    const parsed = fuelglassReadingPushBodySchema.safeParse(raw);
    if (!parsed.success) return apiError(c, 400, 'invalid_reading');
    const body = parsed.data;
    if (body.seat !== 'cursor') return apiError(c, 400, 'seat_not_pushable');
    if (!percentInRange(body.used_percent) || !percentInRange(body.remaining_percent)) {
      return apiError(c, 400, 'percent_out_of_range');
    }
    if (Math.abs(body.remaining_percent - (100 - body.used_percent)) > 0.01) {
      return apiError(c, 400, 'percent_mismatch');
    }
    const resetsMs = Date.parse(body.resets_at);
    const observedMs = Date.parse(body.observed_at);
    if (!Number.isFinite(resetsMs) || !Number.isFinite(observedMs)) {
      return apiError(c, 400, 'timestamp_unparseable');
    }
    if (observedMs - Date.now() > OBSERVED_AT_FUTURE_MS) {
      return apiError(c, 400, 'observed_at_in_future');
    }
    try {
      await upsertSeatUsageReading({
        seat: body.seat,
        used_percent: body.used_percent,
        remaining_percent: body.remaining_percent,
        resets_at: body.resets_at,
        observed_at: body.observed_at,
        source: body.source,
      });
      const stored = await getLatestSeatUsageReading('cursor');
      if (!stored) return apiError(c, 500, 'Failed to store seat reading');
      invalidateSeatUsageCache('cursor');
      return c.json({ success: true, reading: pushedReadingView(stored) });
    } catch (error) {
      getLog().error({ err: error }, 'fuelglass_reading_push_failed');
      return apiError(c, 500, 'Failed to store seat reading');
    }
  });

  registerOpenApiRoute(getFuelglassReadingRoute, async c => {
    try {
      const maxAgeMinutes = resolvePushedReadingMaxAgeMinutes();
      const row = await getLatestSeatUsageReading('cursor');
      if (!row) {
        return c.json({
          success: true,
          reading: null,
          fresh: false,
          age_seconds: null,
          max_age_minutes: maxAgeMinutes,
        });
      }
      const observedMs = Date.parse(row.observed_at);
      const ageMs = Date.now() - observedMs;
      const fresh = Number.isFinite(observedMs) && ageMs <= maxAgeMinutes * 60_000;
      const ageSeconds = Number.isFinite(observedMs) ? Math.floor(ageMs / 1000) : null;
      return c.json({
        success: true,
        reading: pushedReadingView(row),
        fresh,
        age_seconds: ageSeconds,
        max_age_minutes: maxAgeMinutes,
      });
    } catch (error) {
      getLog().error({ err: error }, 'fuelglass_reading_get_failed');
      return apiError(c, 500, 'Failed to read seat reading');
    }
  });

  registerOpenApiRoute(getAdminDrainRoute, async c => {
    try {
      const state = await workflowDb.getCauldronDrainState();
      return c.json({ success: true, ...state });
    } catch (error) {
      getLog().error({ err: error }, 'get_admin_drain_api_failed');
      return apiError(c, 500, 'Failed to read drain state');
    }
  });

  registerOpenApiRoute(getCanarySnapshotRoute, async c => {
    try {
      const query = (
        c.req as unknown as {
          valid(k: 'query'): { codebaseId: string; baseBranch: 'dev' };
        }
      ).valid('query');
      return c.json(await canarySnapshotBuilder(query.codebaseId, query.baseBranch));
    } catch (error) {
      getLog().error({ err: error }, 'get_canary_snapshot_api_failed');
      return apiError(c, 500, 'Failed to build canary snapshot');
    }
  });

  registerOpenApiRoute(adminDrainRoute, async c => {
    try {
      const body = getValidatedBody(c, drainBodySchema);
      const mode = body.draining ? 'draining' : 'normal';
      const actor =
        c.req.header('cf-access-authenticated-user-email')?.trim().toLowerCase() ?? 'operator';
      const updatedAt = new Date().toISOString();
      const transition = await workflowDb.setCauldronDrainMode({
        mode,
        actor,
        reason: body.reason ?? null,
        updatedAt,
      });
      const state = await workflowDb.getCauldronDrainState(updatedAt);
      return c.json({ success: true, changed: transition.changed, ...state });
    } catch (error) {
      getLog().error({ err: error }, 'admin_drain_api_failed');
      return apiError(c, 500, 'Failed to update drain state');
    }
  });

  // POST /api/workflows/runs/:runId/resume - Resume a workflow run
  //
  // Two modes share this route:
  //   1. Failed run     -> next invocation on the same path auto-resumes (legacy behavior)
  //   2. Operator pause -> flip status back to 'running'; the DAG executor's
  //                        between-iteration check sees 'running' and continues.
  //                        Approval-gate paused runs are NOT touched here -- use
  //                        /approve or /reject for those.
  registerOpenApiRoute(resumeWorkflowRunRoute, async c => {
    const runId = c.req.param('runId') ?? '';
    try {
      const run = await workflowDb.getWorkflowRun(runId);
      if (!run) {
        return apiError(c, 404, 'Workflow run not found');
      }
      if (isCodexOnlyContinuation(run)) {
        return apiError(c, 400, 'codex_only_resume_unsupported');
      }
      if (!RESUMABLE_WORKFLOW_STATUSES.includes(run.status)) {
        return apiError(c, 400, `Cannot resume workflow in '${run.status}' status`);
      }

      // Operator-paused runs are flagged in metadata; flip them back to running.
      // Approval-gate pauses use metadata.approval (ApprovalContext) and resume
      // via /approve, so leave those alone here.
      const pausedByOperator = run.status === 'paused' && run.metadata.paused_by === 'operator';
      if (pausedByOperator) {
        await workflowDb.resumeWorkflowRunFromPause(runId);
        void workflowEventDb.createWorkflowEvent({
          workflow_run_id: runId,
          event_type: 'run_resumed',
          data: { actor: 'operator' },
        });
        return c.json({
          success: true,
          message: `Resumed workflow: ${run.workflow_name}`,
        });
      }

      // Failed run path (or approval-gate paused -- leave as-is, /approve handles it):
      // the next invocation on the same path auto-resumes from completed nodes.
      const pathInfo = run.working_path ? ` at \`${run.working_path}\`` : '';
      return c.json({
        success: true,
        message: `Workflow run ready to resume: ${run.workflow_name}${pathInfo}. Re-run the workflow to auto-resume from completed nodes.`,
      });
    } catch (error) {
      getLog().error({ err: error, runId }, 'api.workflow_run_resume_failed');
      return apiError(c, 500, 'Failed to resume workflow run');
    }
  });

  // POST /api/workflows/runs/:runId/abandon - Abandon a workflow run
  registerOpenApiRoute(abandonWorkflowRunRoute, async c => {
    const runId = c.req.param('runId') ?? '';
    try {
      const run = await workflowDb.getWorkflowRun(runId);
      if (!run) {
        return apiError(c, 404, 'Workflow run not found');
      }
      if (TERMINAL_WORKFLOW_STATUSES.includes(run.status)) {
        return apiError(c, 400, `Cannot abandon workflow in '${run.status}' status`);
      }
      await workflowDb.cancelWorkflowRun(runId);
      return c.json({ success: true, message: `Abandoned workflow: ${run.workflow_name}` });
    } catch (error) {
      getLog().error({ err: error, runId }, 'api.workflow_run_abandon_failed');
      return apiError(c, 500, 'Failed to abandon workflow run');
    }
  });

  // POST /api/workflows/runs/:runId/approve - Approve a paused workflow run
  registerOpenApiRoute(approveWorkflowRunRoute, async c => {
    const runId = c.req.param('runId') ?? '';
    try {
      // Validate via the route schema so an invalid decision_verb is rejected with
      // 400 BEFORE anything is persisted. The OpenAPI defaultHook (validationErrorHook)
      // returns 400 on a Zod failure before this handler runs; Zod also applies the
      // .default('approve_as_is') so decision_verb is always a valid enum value here.
      const body = getValidatedBody(c, approveWorkflowRunBodySchema);
      // Auto-resume: dispatch to the orchestrator so the workflow continues
      // without requiring the user to re-run the workflow command. Mirrors what
      // `workflowApproveCommand` does in the CLI. Requires parent_conversation_id
      // and a web-platform parent (guarded in the helper).
      const result = await approvePausedWorkflowRun(runId, {
        comment: body.comment ?? 'Approved',
        decisionVerb: body.decision_verb, // schema default already applied
        authorizedFixIds: body.authorized_fix_ids ?? [],
        autoResume: run => tryAutoResumeRun(run, 'approve'),
      });
      if (!result.ok) {
        return apiError(c, result.status, result.message);
      }
      if (result.kind === 'already_approved') {
        return c.json({
          success: true,
          message: `Workflow already approved: ${result.workflowName}.`,
        });
      }
      return c.json({
        success: true,
        message: result.autoResumed
          ? `Workflow approved: ${result.workflowName}. Resuming workflow.`
          : `Workflow approved: ${result.workflowName}. Send a message to continue.`,
      });
    } catch (error) {
      getLog().error({ err: error, runId }, 'api.workflow_run_approve_failed');
      return apiError(c, 500, 'Failed to approve workflow run');
    }
  });

  // POST /api/workflows/runs/:runId/reject - Reject a paused workflow run
  registerOpenApiRoute(rejectWorkflowRunRoute, async c => {
    const runId = c.req.param('runId') ?? '';
    try {
      const run = await workflowDb.getWorkflowRun(runId);
      if (!run) {
        getLog().info({ runId }, 'api.workflow_run_reject_not_found');
        return apiError(c, 404, 'Workflow run not found');
      }
      // WO-MC-APPROVE-GATE-RELIABILITY-01: idempotency + observability, mirror
      // of the approve route. A reject on a paused gate either cancels the run
      // (no on_reject) or flips it to the 'failed' on_reject sentinel. If the
      // user re-clicks Reject after the run already went terminal-cancelled,
      // report success rather than a confusing 400.
      if (run.status !== 'paused') {
        if (run.status === 'cancelled') {
          getLog().info(
            { runId, status: run.status },
            'api.workflow_run_reject_idempotent_already_cancelled'
          );
          return c.json({
            success: true,
            message: `Workflow already rejected: ${run.workflow_name}.`,
          });
        }
        getLog().info({ runId, status: run.status }, 'api.workflow_run_reject_rejected_bad_status');
        return apiError(c, 400, `Cannot reject workflow in '${run.status}' status`);
      }
      const body = (await c.req.json().catch(() => ({}))) as { reason?: string };
      const reason = body.reason ?? 'Rejected';
      const approval = run.metadata.approval as ApprovalContext | undefined;
      const hasOnReject = approval?.onRejectPrompt !== undefined;
      const currentCount = (run.metadata.rejection_count as number | undefined) ?? 0;
      const maxAttempts = approval?.onRejectMaxAttempts ?? 3;
      const atLimit = currentCount + 1 >= maxAttempts;
      if (isCodexOnlyContinuation(run) && hasOnReject && !atLimit) {
        return apiError(c, 400, 'codex_only_resume_unsupported');
      }
      await workflowEventDb.createWorkflowEvent({
        workflow_run_id: runId,
        event_type: 'approval_received',
        step_name: approval?.nodeId ?? 'unknown',
        data: { decision: 'rejected', reason },
      });

      if (hasOnReject) {
        if (atLimit) {
          await workflowDb.cancelWorkflowRun(runId);
          return c.json({
            success: true,
            message: `Workflow rejected and cancelled (max attempts reached): ${run.workflow_name}`,
          });
        }
        await workflowDb.updateWorkflowRun(runId, {
          status: 'failed',
          metadata: { rejection_reason: reason, rejection_count: currentCount + 1 },
        });

        // Auto-resume: dispatch to the orchestrator so the on_reject prompt runs
        // without requiring the user to re-run the workflow command. Mirrors
        // what `workflowRejectCommand` does in the CLI. Same cross-adapter
        // guard as approve -- only web parents auto-resume.
        const autoResumed = await tryAutoResumeRun(run, 'reject');

        return c.json({
          success: true,
          message: autoResumed
            ? `Workflow rejected: ${run.workflow_name}. Running on-reject prompt.`
            : `Workflow rejected: ${run.workflow_name}. On-reject prompt will run on resume.`,
        });
      }

      await workflowDb.cancelWorkflowRun(runId);
      return c.json({
        success: true,
        message: `Workflow rejected: ${run.workflow_name}`,
      });
    } catch (error) {
      getLog().error({ err: error, runId }, 'api.workflow_run_reject_failed');
      return apiError(c, 500, 'Failed to reject workflow run');
    }
  });

  // POST /api/workflows/runs/:runId/archive
  registerOpenApiRoute(archiveWorkflowRunRoute, async c => {
    const runId = c.req.param('runId') ?? '';
    try {
      const body = getValidatedBody(c, archiveWorkflowRunBodySchema);
      await workflowDb.archiveWorkflowRun(runId, 'operator', body.reason);
      const run = await workflowDb.getWorkflowRun(runId);
      return c.json({
        success: true,
        message: `Archived workflow run: ${run?.workflow_name ?? runId}`,
      });
    } catch (error) {
      const err = error as Error;
      if (err.message.includes('not found')) return apiError(c, 404, err.message);
      if (err.message.includes('cancel first')) return apiError(c, 400, err.message);
      getLog().error({ err, runId }, 'api.workflow_run_archive_failed');
      return apiError(c, 500, 'Failed to archive workflow run');
    }
  });

  // POST /api/workflows/runs/:runId/unarchive
  registerOpenApiRoute(unarchiveWorkflowRunRoute, async c => {
    const runId = c.req.param('runId') ?? '';
    try {
      await workflowDb.unarchiveWorkflowRun(runId);
      const run = await workflowDb.getWorkflowRun(runId);
      return c.json({
        success: true,
        message: `Unarchived workflow run: ${run?.workflow_name ?? runId}`,
      });
    } catch (error) {
      const err = error as Error;
      if (err.message.includes('not found')) return apiError(c, 404, err.message);
      getLog().error({ err, runId }, 'api.workflow_run_unarchive_failed');
      return apiError(c, 500, 'Failed to unarchive workflow run');
    }
  });

  // POST /api/workflows/runs/bulk-archive -- MUST be before /{runId} routes
  registerOpenApiRoute(bulkArchiveWorkflowRunsRoute, async c => {
    try {
      const body = getValidatedBody(c, bulkArchiveBodySchema);
      const result = await workflowDb.bulkArchiveWorkflowRuns({
        status: body.status,
        olderThan: body.olderThan,
      });
      return c.json(result);
    } catch (error) {
      getLog().error({ err: error }, 'api.bulk_archive_runs_failed');
      return apiError(c, 500, 'Failed to bulk archive workflow runs');
    }
  });

  // DELETE /api/workflows/runs/bulk-failed -- MUST be before /{runId} routes
  registerOpenApiRoute(bulkDeleteFailedRunsRoute, async c => {
    try {
      const dryRun = c.req.query('dryRun') === 'true';
      const olderThanRaw = c.req.query('olderThan') ?? undefined;
      // bulkDeleteArchivedFailedRuns binds the cutoff directly into
      // started_at < $1 with no duration parsing. Human-readable shortcuts
      // (e.g. "14d", "30d", "1h") are accepted here and converted to an ISO
      // cutoff before being forwarded to the DB layer. ISO timestamps pass
      // through unchanged. Invalid values fail with a 400 instead of crashing
      // Postgres on a bad cast.
      let olderThan: string | undefined;
      if (olderThanRaw !== undefined) {
        const iso = parseDurationToIso(olderThanRaw);
        if (iso === null) {
          return apiError(
            c,
            400,
            `Invalid olderThan value: '${olderThanRaw}'. Use ISO timestamp (e.g. 2026-01-01T00:00:00Z) or duration shortcut (e.g. 14d, 7d, 1h).`
          );
        }
        olderThan = iso;
      }
      const result = await workflowDb.bulkDeleteArchivedFailedRuns({ dryRun, olderThan });
      return c.json({ ...result, dryRun });
    } catch (error) {
      getLog().error({ err: error }, 'api.bulk_delete_failed_runs_error');
      return apiError(c, 500, 'Failed to bulk delete failed workflow runs');
    }
  });

  // DELETE /api/workflows/runs/:runId - Delete a workflow run
  registerOpenApiRoute(deleteWorkflowRunRoute, async c => {
    const runId = c.req.param('runId') ?? '';
    const force = c.req.query('force') === 'true';
    try {
      const run = await workflowDb.getWorkflowRun(runId);
      if (!run) {
        return apiError(c, 404, 'Workflow run not found');
      }
      if (!TERMINAL_WORKFLOW_STATUSES.includes(run.status)) {
        return apiError(
          c,
          400,
          `Cannot delete workflow in '${run.status}' status -- cancel it first`
        );
      }
      await workflowDb.deleteWorkflowRun(runId, force);
      getLog().info(
        { runId, workflowName: run.workflow_name, force, action: 'delete' },
        'workflow_run.deleted'
      );
      return c.json({ success: true, message: `Deleted workflow run: ${run.workflow_name}` });
    } catch (error) {
      const err = error as Error;
      if (err.message.includes('Archive the run first')) {
        return apiError(c, 400, err.message);
      }
      getLog().error({ err: error, runId }, 'api.workflow_run_delete_failed');
      return apiError(c, 500, 'Failed to delete workflow run');
    }
  });

  // GET /api/workflows/runs - List workflow runs
  registerOpenApiRoute(listWorkflowRunsRoute, async c => {
    try {
      const conversationId = c.req.query('conversationId') ?? undefined;
      const rawStatus = c.req.query('status');
      const validStatuses = [
        'pending',
        'running',
        'waiting_provider',
        'interrupted',
        'completed',
        'failed',
        'cancelled',
        'paused',
      ] as const;
      type WorkflowRunStatus = (typeof validStatuses)[number];
      const status: WorkflowRunStatus | undefined =
        rawStatus && (validStatuses as readonly string[]).includes(rawStatus)
          ? (rawStatus as WorkflowRunStatus)
          : undefined;
      const codebaseId = c.req.query('codebaseId') ?? undefined;
      const limitRaw = Number(c.req.query('limit'));
      const limit = Number.isNaN(limitRaw) ? 50 : Math.min(Math.max(1, limitRaw), 200);

      const runs = await workflowDb.listWorkflowRuns({
        conversationId,
        status,
        limit,
        codebaseId,
      });
      const runsWithOutcomes = await Promise.all(
        runs.map(async run => ({
          ...run,
          outcome: await workflowDb.getRunOutcome(run.id),
        }))
      );
      // computeQuotaWindow queries the DB independently of the runs page so
      // windowTokens reflects ALL in-window runs, not just this page.
      const quotaWindow = await computeQuotaWindow(codebaseId);
      return c.json({ runs: runsWithOutcomes, quotaWindow });
    } catch (error) {
      getLog().error({ err: error }, 'list_workflow_runs_failed');
      return apiError(c, 500, 'Failed to list workflow runs');
    }
  });

  // GET /api/workflows/runs/by-worker/:platformId - Look up run by worker conversation
  // Must be registered before :runId to avoid "by-worker" matching as a runId
  registerOpenApiRoute(getWorkflowRunByWorkerRoute, async c => {
    try {
      const platformId = c.req.param('platformId') ?? '';
      const run = await workflowDb.getWorkflowRunByWorkerPlatformId(platformId);
      if (!run) {
        return apiError(c, 404, 'No workflow run found for this worker');
      }
      return c.json({ run: { ...run, outcome: await workflowDb.getRunOutcome(run.id) } });
    } catch (error) {
      getLog().error({ err: error }, 'workflow_run_by_worker_lookup_failed');
      return apiError(c, 500, 'Failed to look up workflow run');
    }
  });

  // POST /api/cascade-wo-claims/release -- operator release of a RETAINED shared
  // WO claim (WO-HARNESS-T3-COMMAND-CONSUMER-01). Behind the /api operator auth;
  // dispatch principals are refused by the middleware (not a transport route).
  // CAS on (wo_id, cascade_id, active): only the named holder's claim is released.
  app.post('/api/cascade-wo-claims/release', async c => {
    let body: { woId?: unknown; cascadeId?: unknown };
    try {
      body = await c.req.json();
    } catch {
      return apiError(c, 400, 'invalid_body');
    }
    if (typeof body !== 'object' || body === null || Array.isArray(body)) {
      return apiError(c, 400, 'invalid_body');
    }
    if (typeof body.woId !== 'string' || typeof body.cascadeId !== 'string') {
      return apiError(c, 400, 'woId and cascadeId are required');
    }
    const released = await releaseWoClaim({
      woId: body.woId,
      cascadeId: body.cascadeId,
      now: new Date().toISOString(),
    });
    getLog().info({ woId: body.woId, cascadeId: body.cascadeId, released }, 'api.wo_claim_release');
    return c.json({ released });
  });

  // GET /api/workflows/runs/:runId - Get run details with events
  registerOpenApiRoute(getWorkflowRunRoute, async c => {
    try {
      const runId = c.req.param('runId') ?? '';
      const run = await workflowDb.getWorkflowRun(runId);
      if (!run) {
        return apiError(c, 404, 'Workflow run not found');
      }
      const events = await workflowEventDb.listWorkflowEvents(runId);
      const outcome = await workflowDb.getRunOutcome(runId);
      const tokenTotalsEvent = [...events]
        .reverse()
        .find(event => event.event_type === 'run_token_totals');

      // Look up the run's conversation platform ID.
      // For web runs (parent_conversation_id set): conversation_id is the worker conversation -> set worker_platform_id
      // For CLI runs (no parent): conversation_id is the single conversation -> set conversation_platform_id only
      let workerPlatformId: string | undefined;
      let conversationPlatformId: string | undefined;
      if (run.conversation_id) {
        const conv = await conversationDb.getConversationById(run.conversation_id);
        if (run.parent_conversation_id) {
          // Web run: conversation_id points to the worker conversation
          workerPlatformId = conv?.platform_conversation_id;
        } else {
          // CLI run: conversation_id is the only conversation (no worker/parent split)
          conversationPlatformId = conv?.platform_conversation_id;
        }
      }

      // Look up parent conversation to get its platform_conversation_id for navigation
      let parentPlatformId: string | undefined;
      if (run.parent_conversation_id) {
        const parentConv = await conversationDb.getConversationById(run.parent_conversation_id);
        parentPlatformId = parentConv?.platform_conversation_id;
      }

      return c.json({
        run: {
          ...run,
          outcome,
          worker_platform_id: workerPlatformId,
          parent_platform_id: parentPlatformId,
          conversation_platform_id: conversationPlatformId ?? null,
          ...(tokenTotalsEvent ? { token_totals: tokenTotalsEvent.data } : {}),
        },
        events,
      });
    } catch (error) {
      getLog().error({ err: error }, 'get_workflow_run_failed');
      return apiError(c, 500, 'Failed to get workflow run');
    }
  });

  // GET /api/workflows/runs/:runId/nodes/:nodeId/events - Last N events for one node
  // Used by the NodePeekPanel in the DAG viz to show per-node activity without SSH.
  registerOpenApiRoute(getNodeEventsRoute, async c => {
    try {
      const runId = c.req.param('runId') ?? '';
      const nodeId = c.req.param('nodeId') ?? '';
      const limitParam = c.req.query('limit');

      // Default 5; clamp to [1, 20] to bound DB load.
      let limit = 5;
      if (limitParam !== undefined) {
        const parsed = Number.parseInt(limitParam, 10);
        if (!Number.isFinite(parsed) || parsed < 1) {
          limit = 1;
        } else if (parsed > 20) {
          limit = 20;
        } else {
          limit = parsed;
        }
      }

      const run = await workflowDb.getWorkflowRun(runId);
      if (!run) {
        return apiError(c, 404, 'Workflow run not found');
      }

      const events = await workflowEventDb.listNodeEvents(runId, nodeId, limit);
      return c.json({ events });
    } catch (error) {
      getLog().error({ err: error }, 'get_node_events_failed');
      return apiError(c, 500, 'Failed to get node events');
    }
  });

  // POST /api/workflows/validate - Validate a workflow definition without saving
  // MUST be registered before GET /api/workflows/:name so "validate" is not treated as :name
  registerOpenApiRoute(validateWorkflowRoute, async c => {
    const { definition } = getValidatedBody(c, validateWorkflowBodySchema);

    let yamlContent: string;
    try {
      yamlContent = Bun.YAML.stringify(definition);
    } catch (error) {
      const err = error instanceof Error ? error : new Error(String(error));
      getLog().error({ err }, 'workflow.serialize_failed');
      return apiError(c, 400, 'Failed to serialize workflow definition');
    }

    try {
      const result = parseWorkflow(yamlContent, 'validate-input.yaml');

      if (result.error) {
        return c.json({ valid: false, errors: [result.error.error] });
      }
      return c.json({ valid: true });
    } catch (error) {
      const err = error instanceof Error ? error : new Error(String(error));
      getLog().error({ err }, 'workflow.validate_failed');
      return apiError(c, 500, 'Failed to validate workflow');
    }
  });

  // GET /api/workflows/:name - Fetch a single workflow definition
  registerOpenApiRoute(getWorkflowRoute, async c => {
    const name = c.req.param('name') ?? '';
    if (!isValidCommandName(name)) {
      return apiError(c, 400, 'Invalid workflow name');
    }

    try {
      const cwd = c.req.query('cwd');
      let workingDir = cwd;
      if (cwd) {
        if (!(await validateCwd(cwd))) {
          return apiError(c, 400, 'Invalid cwd: must match a registered codebase path');
        }
      } else {
        const codebases = await codebaseDb.listCodebases();
        if (codebases.length > 0) workingDir = codebases[0].default_cwd;
      }

      const filename = `${name}.yaml`;

      // 1. Try user-defined workflow in cwd
      if (workingDir) {
        const [workflowFolder] = getWorkflowFolderSearchPaths();
        const filePath = join(workingDir, workflowFolder, filename);
        try {
          const content = await readFile(filePath, 'utf-8');
          const result = parseWorkflow(content, filename);
          if (result.error) {
            return apiError(c, 500, `Workflow file is invalid: ${result.error.error}`);
          }
          return c.json({
            workflow: result.workflow,
            filename,
            source: 'project' as WorkflowSource,
          });
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
            getLog().error({ err, name }, 'workflow.fetch_failed');
            return apiError(c, 500, 'Failed to read workflow');
          }
        }
      }

      // 2. Fall back to bundled defaults (binary: embedded map; dev: also check filesystem)
      if (Object.hasOwn(BUNDLED_WORKFLOWS, name)) {
        const bundledContent = BUNDLED_WORKFLOWS[name];
        const result = parseWorkflow(bundledContent, filename);
        if (result.error) {
          return apiError(c, 500, `Bundled workflow is invalid: ${result.error.error}`);
        }
        return c.json({ workflow: result.workflow, filename, source: 'bundled' as WorkflowSource });
      }

      if (!isBinaryBuild()) {
        const defaultFilePath = join(getDefaultWorkflowsPath(), filename);
        try {
          const content = await readFile(defaultFilePath, 'utf-8');
          const result = parseWorkflow(content, filename);
          if (result.error) {
            return apiError(c, 500, `Default workflow is invalid: ${result.error.error}`);
          }
          return c.json({
            workflow: result.workflow,
            filename,
            source: 'bundled' as WorkflowSource,
          });
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
            getLog().error({ err, name }, 'workflow.fetch_default_failed');
            return apiError(c, 500, 'Failed to read default workflow');
          }
        }
      }

      return apiError(c, 404, `Workflow not found: ${name}`);
    } catch (error) {
      const err = error instanceof Error ? error : new Error(String(error));
      getLog().error({ err, name }, 'workflow.get_failed');
      return apiError(c, 500, 'Failed to get workflow');
    }
  });

  // PUT /api/workflows/:name - Save (create or update) a workflow
  registerOpenApiRoute(saveWorkflowRoute, async c => {
    const name = c.req.param('name') ?? '';
    if (!isValidCommandName(name)) {
      return apiError(c, 400, 'Invalid workflow name');
    }

    const cwd = c.req.query('cwd');
    let workingDir = cwd;
    if (cwd) {
      if (!(await validateCwd(cwd))) {
        return apiError(c, 400, 'Invalid cwd: must match a registered codebase path');
      }
    } else {
      const codebases = await codebaseDb.listCodebases();
      if (codebases.length > 0) workingDir = codebases[0].default_cwd;
    }
    if (!workingDir) {
      workingDir = getArchonHome();
    }

    const { definition } = getValidatedBody(c, saveWorkflowBodySchema);

    // Serialize and validate before writing
    let yamlContent: string;
    try {
      yamlContent = Bun.YAML.stringify(definition);
    } catch (error) {
      const err = error instanceof Error ? error : new Error(String(error));
      getLog().error({ err, name }, 'workflow.serialize_failed');
      return apiError(c, 400, 'Failed to serialize workflow definition');
    }

    const parsed = parseWorkflow(yamlContent, `${name}.yaml`);
    if (parsed.error) {
      return apiError(c, 400, 'Workflow definition is invalid', parsed.error.error);
    }
    const knownBadBinding = await rejectKnownBadWorkflowBinding(parsed.workflow, workingDir);
    if (knownBadBinding) {
      return apiError(
        c,
        400,
        'Workflow definition is blocked by known bad binding',
        knownBadBinding
      );
    }

    try {
      const [workflowFolder] = getWorkflowFolderSearchPaths();
      const dirPath = join(workingDir, workflowFolder);
      await mkdir(dirPath, { recursive: true });
      const filePath = join(dirPath, `${name}.yaml`);
      await writeFile(filePath, yamlContent, 'utf-8');
      return c.json({
        workflow: parsed.workflow,
        filename: `${name}.yaml`,
        source: 'project' as WorkflowSource,
      });
    } catch (error) {
      const err = error instanceof Error ? error : new Error(String(error));
      getLog().error({ err, name }, 'workflow.save_failed');
      return apiError(c, 500, 'Failed to save workflow');
    }
  });

  // DELETE /api/workflows/:name - Delete a user-defined workflow
  registerOpenApiRoute(deleteWorkflowRoute, async c => {
    const name = c.req.param('name') ?? '';
    if (!isValidCommandName(name)) {
      return apiError(c, 400, 'Invalid workflow name');
    }

    // Refuse to delete bundled defaults
    if (Object.hasOwn(BUNDLED_WORKFLOWS, name)) {
      return apiError(c, 400, `Cannot delete bundled default workflow: ${name}`);
    }

    const cwd = c.req.query('cwd');
    let workingDir = cwd;
    if (cwd) {
      if (!(await validateCwd(cwd))) {
        return apiError(c, 400, 'Invalid cwd: must match a registered codebase path');
      }
    } else {
      const codebases = await codebaseDb.listCodebases();
      if (codebases.length > 0) workingDir = codebases[0].default_cwd;
    }
    if (!workingDir) {
      workingDir = getArchonHome();
    }

    const [workflowFolder] = getWorkflowFolderSearchPaths();
    const filePath = join(workingDir, workflowFolder, `${name}.yaml`);

    try {
      await unlink(filePath);
      return c.json({ deleted: true, name });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        return apiError(c, 404, `Workflow not found: ${name}`);
      }
      getLog().error({ err, name }, 'workflow.delete_failed');
      return apiError(c, 500, 'Failed to delete workflow');
    }
  });

  // GET /api/commands - List available command names for the workflow node palette
  registerOpenApiRoute(getCommandsRoute, async c => {
    try {
      const cwd = c.req.query('cwd');
      let workingDir = cwd;
      if (cwd) {
        if (!(await validateCwd(cwd))) {
          return apiError(c, 400, 'Invalid cwd: must match a registered codebase path');
        }
      } else {
        const codebases = await codebaseDb.listCodebases();
        if (codebases.length > 0) workingDir = codebases[0].default_cwd;
      }

      // Collect commands: precedence bundled < global < project (repo-defined wins).
      const commandMap = new Map<string, WorkflowSource>();

      // 1. Seed with bundled defaults
      for (const name of Object.keys(BUNDLED_COMMANDS)) {
        commandMap.set(name, 'bundled');
      }

      // maxDepth: 1 matches the executor's resolver (resolveCommand /
      // loadCommandPrompt) -- without this cap, the UI palette would surface
      // commands buried in deep subfolders that the executor silently can't
      // resolve at runtime.
      const COMMAND_LIST_DEPTH = { maxDepth: 1 };

      // 2. If not binary build, also check filesystem defaults
      if (!isBinaryBuild()) {
        try {
          const defaultsPath = getDefaultCommandsPath();
          const files = await findMarkdownFilesRecursive(defaultsPath, '', COMMAND_LIST_DEPTH);
          for (const { commandName } of files) {
            commandMap.set(commandName, 'bundled');
          }
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
            getLog().error({ err }, 'commands.list_defaults_failed');
          }
          // ENOENT: defaults path missing -- not an error
        }
      }

      // 3. Home-scoped commands (~/.archon/commands/) override bundled
      try {
        const homeCommandsPath = getHomeCommandsPath();
        const files = await findMarkdownFilesRecursive(homeCommandsPath, '', COMMAND_LIST_DEPTH);
        for (const { commandName } of files) {
          commandMap.set(commandName, 'global');
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
          getLog().error({ err }, 'commands.list_home_failed');
        }
        // ENOENT: home commands dir not created yet -- not an error
      }

      // 4. Project-defined commands override bundled AND global
      if (workingDir) {
        const searchPaths = getCommandFolderSearchPaths();
        for (const folder of searchPaths) {
          const dirPath = join(workingDir, folder);
          try {
            const files = await findMarkdownFilesRecursive(dirPath, '', COMMAND_LIST_DEPTH);
            for (const { commandName } of files) {
              commandMap.set(commandName, 'project');
            }
          } catch (err) {
            if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
              getLog().error({ err, dirPath }, 'commands.list_project_failed');
            }
            // ENOENT: folder doesn't exist -- skip
          }
        }
      }

      const commands = Array.from(commandMap.entries()).map(([name, source]) => ({ name, source }));
      return c.json({ commands });
    } catch (error) {
      const err = error instanceof Error ? error : new Error(String(error));
      getLog().error({ err }, 'commands.list_failed');
      return apiError(c, 500, 'Failed to list commands');
    }
  });

  // GET /api/artifacts/:runId/* - Serve workflow artifact file contents
  // The wildcard captures the filename (e.g. "plan.md", "subdir/report.md").
  // Path traversal is blocked: any segment containing ".." is rejected.
  // NOTE: Uses app.get() instead of registerOpenApiRoute because:
  //  1. Wildcard path params (*) are not representable in OpenAPI 3.0
  //  2. Response is raw text/markdown, not JSON
  app.get('/api/artifacts/:runId/*', async c => {
    const runId = c.req.param('runId');
    // Hono wildcards match but don't capture -- extract filename from the URL path.
    // c.req.path is NOT percent-decoded, so we decode it manually.
    const prefix = `/api/artifacts/${runId}/`;
    const rawEncoded = c.req.path.startsWith(prefix) ? c.req.path.slice(prefix.length) : '';
    let rawFilename: string;
    try {
      rawFilename = decodeURIComponent(rawEncoded);
    } catch {
      return apiError(c, 400, 'Invalid filename');
    }

    // Block path traversal: reject if any segment is ".." or contains null bytes
    if (
      !rawFilename ||
      rawFilename.includes('\0') ||
      rawFilename.split('/').some(s => s === '..')
    ) {
      return apiError(c, 400, 'Invalid filename');
    }

    // Normalize and ensure relative (no leading slash)
    const filename = normalize(rawFilename).replace(/^[/\\]+/, '');
    if (!filename) {
      return apiError(c, 400, 'Invalid filename');
    }

    let run: Awaited<ReturnType<typeof workflowDb.getWorkflowRun>>;
    try {
      run = await workflowDb.getWorkflowRun(runId);
    } catch (error) {
      getLog().error({ err: error, runId }, 'artifacts.run_lookup_failed');
      return apiError(c, 500, 'Failed to look up workflow run');
    }

    if (!run) {
      return apiError(c, 404, 'Workflow run not found');
    }

    // Derive owner/repo from codebase name (format: "owner/repo")
    const codebase = run.codebase_id ? await codebaseDb.getCodebase(run.codebase_id) : null;
    if (!codebase?.name) {
      getLog().error({ runId, codebaseId: run.codebase_id }, 'artifacts.codebase_lookup_failed');
      return apiError(c, 404, 'Artifact not available: codebase not found');
    }
    const nameParts = codebase.name.split('/');
    if (nameParts.length < 2) {
      getLog().error({ runId, codebaseName: codebase.name }, 'artifacts.owner_repo_parse_failed');
      return apiError(c, 404, 'Artifact not available: could not determine owner/repo');
    }
    const [owner, repo] = nameParts;

    const artifactDir = getRunArtifactsPath(owner, repo, runId);
    const filePath = join(artifactDir, filename);

    // Final safety check: ensure resolved path stays within artifact directory
    if (
      !normalize(filePath).startsWith(normalize(artifactDir) + sep) &&
      normalize(filePath) !== normalize(artifactDir)
    ) {
      getLog().warn({ runId, filename, filePath, artifactDir }, 'artifacts.path_escape_blocked');
      return apiError(c, 400, 'Invalid filename');
    }

    let content: string;
    try {
      content = await readFile(filePath, 'utf-8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        return apiError(c, 404, 'Artifact file not found');
      }
      getLog().error({ err, runId, filename }, 'artifacts.read_failed');
      return apiError(c, 500, 'Failed to read artifact file');
    }

    const contentType = filename.endsWith('.md')
      ? 'text/markdown; charset=utf-8'
      : 'text/plain; charset=utf-8';
    return new Response(content, {
      status: 200,
      headers: { 'Content-Type': contentType },
    });
  });

  // GET /api/config - Read-only configuration (safe subset only -- no filesystem paths)
  registerOpenApiRoute(getConfigRoute, async c => {
    try {
      const config = await loadConfig();
      return c.json({
        config: toSafeConfig(config),
        database: getDatabaseType(),
      });
    } catch (error) {
      getLog().error({ err: error }, 'get_config_failed');
      return apiError(c, 500, 'Failed to get config');
    }
  });

  // PATCH /api/config/assistants - Update assistant configuration
  registerOpenApiRoute(patchAssistantConfigRoute, async c => {
    try {
      const body = getValidatedBody(c, updateAssistantConfigBodySchema);

      const updates: Partial<GlobalConfig> = {};
      if (body.assistant !== undefined) {
        if (!isRegisteredProvider(body.assistant)) {
          return apiError(
            c,
            400,
            `Unknown provider '${body.assistant}'. Available: ${getProviderInfoList()
              .map(p => p.id)
              .join(', ')}`
          );
        }
        updates.defaultAssistant = body.assistant;
      }
      if (body.assistants !== undefined) {
        const unknownProviders = Object.keys(body.assistants).filter(
          id => !isRegisteredProvider(id)
        );
        if (unknownProviders.length > 0) {
          return apiError(
            c,
            400,
            `Unknown provider(s) in assistants: ${unknownProviders.join(', ')}. Available: ${getProviderInfoList()
              .map(p => p.id)
              .join(', ')}`
          );
        }
        updates.assistants = body.assistants;
      }

      await updateGlobalConfig(updates);

      const config = await loadConfig();
      return c.json({
        config: toSafeConfig(config),
        database: getDatabaseType(),
      });
    } catch (error) {
      getLog().error({ err: error }, 'config.assistants_update_failed');
      return apiError(c, 500, 'Failed to update assistant configuration');
    }
  });

  // GET /api/providers - List registered AI providers
  registerOpenApiRoute(getProvidersRoute, c => {
    return c.json({ providers: getProviderInfoList() });
  });

  // GET /api/codebases/:id/environments - List isolation environments for a codebase
  registerOpenApiRoute(getCodebaseEnvironmentsRoute, async c => {
    try {
      const { id } = c.req.param();
      const codebase = await codebaseDb.getCodebase(id);
      if (!codebase) {
        return apiError(c, 404, 'Codebase not found');
      }

      const environments = await isolationEnvDb.listByCodebaseWithAge(id);
      return c.json({ environments });
    } catch (error) {
      getLog().error({ err: error }, 'codebases.environments_list_failed');
      return apiError(c, 500, 'Failed to list environments');
    }
  });

  // GET /api/health - Health check with web adapter info
  registerOpenApiRoute(getHealthRoute, async c => {
    const stats = lockManager.getStats();
    const runningWorkflowRows = await workflowDb.getRunningWorkflows();

    // Merge lock-based and DB-based active tracking.
    // Background workflows bypass the lock manager, so we combine both sources.
    const lockActiveSet = new Set(stats.activeConversationIds);
    const backgroundConversationIds = runningWorkflowRows
      .map(r => r.conversation_id)
      .filter(id => !lockActiveSet.has(id));
    const allActiveIds = [...stats.activeConversationIds, ...backgroundConversationIds];

    const overseerStatus = await getOverseerRuntimeStatus({
      listCapabilityStates: listOverseerCapabilityStates,
      getLastActionAt: getOverseerLastActionAt,
      getLastVerdictAt: getOverseerLastVerdictAt,
      countPendingJudgments: countRunsPendingOverseerJudgment,
    });

    return c.json({
      status: overseerStatus.status,
      adapter: 'web',
      concurrency: {
        ...stats,
        active: allActiveIds.length,
        activeConversationIds: allActiveIds,
      },
      runningWorkflows: runningWorkflowRows.length,
      version: appVersion,
      is_docker: isDocker(),
      activePlatforms: activePlatforms ? [...activePlatforms] : ['Web'],
      overseer: overseerStatus,
    });
  });

  // GET /api/host-metrics - Read /host-artifacts/host-metrics.json written by
  // the host-side collector (separate WO in bdc-xo). Returns the parsed JSON
  // plus a stale flag if collectedAt is older than 10 minutes. Returns a
  // documented 'no-data' shape (NOT a 500) when the file is absent so the
  // dashboard can render "awaiting collector" cleanly before the collector
  // is deployed.
  registerOpenApiRoute(getHostMetricsRoute, async c => {
    const noData = {
      status: 'no-data' as const,
      disk: null,
      cpu: null,
      mem: null,
      collectedAt: null,
      stale: false,
    };
    try {
      const raw = await readFile('/host-artifacts/host-metrics.json', 'utf8');
      const parsedJson: unknown = JSON.parse(raw);
      const parsedObj =
        typeof parsedJson === 'object' && parsedJson !== null
          ? (parsedJson as Record<string, unknown>)
          : {};
      const collectedAtRaw = parsedObj.collectedAt;
      const collectedAt = typeof collectedAtRaw === 'string' ? collectedAtRaw : null;
      // Stale = collectedAt older than 10 minutes. If collectedAt is missing
      // or unparseable we treat the data as stale (we can still show the
      // last values, but flag them).
      let stale = true;
      if (collectedAt) {
        const ts = Date.parse(collectedAt);
        if (!Number.isNaN(ts)) {
          stale = Date.now() - ts > 10 * 60 * 1000;
        }
      }
      // Validate the parsed collector output against the response schema so
      // malformed numeric fields (e.g. unexpected strings) cannot leak past
      // the OpenAPI contract. On schema mismatch, log and fall back to the
      // no-data shape rather than serving an off-contract payload.
      const candidate = {
        status: stale ? ('stale' as const) : ('ok' as const),
        disk: parsedObj.disk ?? null,
        cpu: parsedObj.cpu ?? null,
        mem: parsedObj.mem ?? null,
        collectedAt,
        stale,
      };
      const validation = hostMetricsBodySchema.safeParse(candidate);
      if (!validation.success) {
        getLog().warn({ issues: validation.error.issues }, 'api.host_metrics_contract_violation');
        return c.json(noData);
      }
      return c.json(validation.data);
    } catch (error) {
      const err = error as NodeJS.ErrnoException;
      if (err.code === 'ENOENT') {
        // Collector has not yet written the file. Surface a clear placeholder
        // shape to the panel, not a 500.
        return c.json(noData);
      }
      getLog().error({ err: error }, 'api.host_metrics_read_failed');
      // Unexpected error (bad JSON, permissions, etc.) -- still return the
      // no-data shape so the panel does not crash; the failure is logged.
      return c.json(noData);
    }
  });

  registerOpenApiRoute(getUpdateCheckRoute, async c => {
    const noUpdate = {
      updateAvailable: false,
      currentVersion: appVersion,
      latestVersion: appVersion,
      releaseUrl: '',
    };
    if (!BUNDLED_IS_BINARY) return c.json(noUpdate);
    const result = await checkForUpdate(appVersion);
    return c.json(result ?? noUpdate);
  });

  return {
    async fire(binding): Promise<string | null> {
      const codebase = await codebaseDb.getCodebase(binding.codebaseId);
      if (!codebase) return null;
      const check = await validateWorkflowRunTarget(
        `/workflow run ${binding.workflowName} ${binding.message}`,
        binding.codebaseId,
        undefined,
        undefined,
        true
      );
      if (
        !check.valid ||
        !check.workflow ||
        check.workflow.name !== binding.workflowName ||
        hashWorkflowDefinition(check.workflow) !== binding.workflowRevision
      )
        return null;
      const workflow = check.workflow;
      const guarded = await dispatchGuardedWoRun({
        woId: binding.woId,
        excludeRunId: binding.runId,
        revalidate: binding.revalidate,
        dispatch: async () => {
          const parent = await conversationDb.getOrCreateConversation('web', binding.platformId);
          await conversationDb.updateConversation(parent.id, {
            codebase_id: binding.codebaseId,
            cwd: codebase.default_cwd,
          });
          await dispatchBackgroundWorkflow(
            {
              platform: webAdapter,
              conversationId: binding.platformId,
              conversationDbId: parent.id,
              cwd: codebase.default_cwd,
              codebaseId: binding.codebaseId,
              originalMessage: binding.message,
              availableWorkflows: [workflow],
              recoveryAdmission: {
                check: async cwd => {
                  const { stdout } = await promisify(execFile)('git', ['rev-parse', 'HEAD'], {
                    cwd,
                    timeout: 15000,
                  });
                  if (
                    stdout.trim() !== binding.baseSha ||
                    (await findLiveRunsForWo(binding.woId)).some(run => run.id !== binding.runId) ||
                    !(await binding.revalidate())
                  ) {
                    throw new Error('recovery_successor_base_or_custody_changed');
                  }
                },
              },
            },
            workflow
          );
          const { rows } = await getDatabase().query<{ id: string }>(
            'SELECT id FROM remote_agent_workflow_runs WHERE parent_conversation_id=$1',
            [parent.id]
          );
          return rows.length === 1 ? (rows[0]?.id ?? null) : null;
        },
      });
      if (!guarded.ok) binding.onRefused?.(guarded.error);
      return guarded.ok ? guarded.result : null;
    },
    async resume(run, workflow, activate): Promise<void> {
      if (!run.working_path || !run.codebase_id) throw new Error('recovery_worktree_missing');
      const worker = await conversationDb.getConversationById(run.conversation_id);
      const parent = run.parent_conversation_id
        ? await conversationDb.getConversationById(run.parent_conversation_id)
        : null;
      if (worker?.platform_type !== 'web' || parent?.platform_type !== 'web') {
        throw new Error('recovery_worker_or_parent_missing');
      }
      webAdapter.setConversationDbId(worker.platform_conversation_id, worker.id);
      const unsubscribe = webAdapter.setupEventBridge(
        worker.platform_conversation_id,
        parent.platform_conversation_id
      );
      let activated: (() => void) | undefined;
      const activation = new Promise<void>(resolve => {
        activated = resolve;
      });
      const execution = executeWorkflow(
        createWorkflowDeps(),
        webAdapter,
        worker.platform_conversation_id,
        run.working_path,
        workflow,
        run.user_message,
        worker.id,
        run.codebase_id,
        undefined,
        undefined,
        parent.id,
        run,
        undefined,
        undefined,
        {
          activate: async () => {
            const resumed = await activate();
            activated?.();
            return resumed;
          },
        }
      ).finally(unsubscribe);
      await Promise.race([activation, execution]);
    },
  };
}

function readProjectRecord(codebase: {
  id: string;
  project_record?: unknown;
}): ProjectRecord | null {
  const parsed = parseProjectRecord(codebase.project_record);
  if (parsed.status === 'invalid') {
    getLog().warn({ codebaseId: codebase.id }, 'project_record_unparseable');
  }
  return parsed.record;
}
