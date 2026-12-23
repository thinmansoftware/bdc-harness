import { assertCheckoutGitHubBoundary } from '@archon/git';
import { assertGitHubWriteAdmission } from './reliability/github-write-admission';
/**
 * Workflow Executor - runs DAG-based workflows
 */
import { mkdir, readFile } from 'fs/promises';
import { join, resolve } from 'path';
import type { IWorkflowPlatform, WorkflowMessageMetadata } from './deps';
import type { WorkflowDeps, WorkflowConfig } from './deps';
import { getRunLeaseLoss, runLeaseGapSeconds } from './run-lease';
import * as archonPaths from '@archon/paths';
import { createLogger, captureWorkflowInvoked, BUNDLED_VERSION } from '@archon/paths';
import { execFileAsync, getDefaultBranch, getRemoteUrl, toRepoPath } from '@archon/git';
import type { WorkflowDefinition, WorkflowRun, WorkflowExecutionResult } from './schemas';
import { executeDagWorkflow } from './dag-executor';
import { finalizeRunTeardown, isTerminalRunStatus } from './run-teardown';
import { resolveModelForNode, type ModelOverride } from './model-override';
import { logWorkflowStart, logWorkflowError } from './logger';
import { formatDuration, parseDbTimestamp } from './utils/duration';
import { getWorkflowEventEmitter } from './event-emitter';
import { isRegisteredProvider, getRegisteredProviders, resolveProviderId } from '@archon/providers';
import { classifyError, InfrastructureClassBlock } from './executor-shared';
import { BUNDLED_POLICIES } from './defaults/bundled-defaults';
import { resolveEntryLane, DEFAULT_ENGINE_TO_LANE } from './router-dispatcher';
import { isLaneFullyDark, listDarkEngines } from './engine-availability';
import {
  parseDeclaredBaseBranch,
  persistRunAuthority,
  type RunAuthorityDispatch,
  type RunAuthorityInput,
} from './reliability/run-authority';
import {
  decodeGitHubContentsJson,
  parseRepairBaseStdout,
  parseRepairTarget,
  parseDeclaredTargetRepo,
  PROJECT_MAP_API_PATH,
  repairBaseCommandArgs,
  resolveRunBranchIdentity,
  selectProjectMapBranchEntry,
  type RunBranchIdentity,
} from './reliability/run-branch-identity';
import { captureRuntimeRevisions } from './reliability/runtime-revisions';
import { formatProbeBlock, runFireTimeProbe } from './reliability/fire-time-probe';
import {
  alertUnknownSeat,
  decideSeatGate,
  getSeatCutoff,
  getSeatUsageReader,
  seatsForBindings,
  seatsForGateScope,
  unknownSeatReading,
  type SeatGateScope,
  type SeatId,
  type SeatReading,
} from './reliability/seat-usage';
import {
  buildSeatRerouteNode,
  DEFAULT_CLAUDE_FAILOVER_MODEL,
  isReviewNode,
  REVIEW_FAILOVER_CLAUDE_REFUSED_D0,
} from './reliability/seat-node-failover';
import { resolveWorkflowNodeProviders } from './reliability/resolve-binding';
import { selectQuotaExhaustionRoute } from './node-failover';
import {
  renderCanaryProbeRed,
  renderCanaryProbeWarn,
  sendCanaryTelegramAlert,
} from './reliability/canary-telegram-alert';

/** Lazy-initialized logger (deferred so test mocks can intercept createLogger) */
let cachedLog: ReturnType<typeof createLogger> | undefined;
function getLog(): ReturnType<typeof createLogger> {
  if (!cachedLog) cachedLog = createLogger('workflow.executor');
  return cachedLog;
}

/** Test-only. Drops the cached executor logger so the next getLog() rebuilds it. */
export function resetExecutorLogForTests(): void {
  cachedLog = undefined;
}

async function readBoundSeats(
  seatIds: readonly SeatId[]
): Promise<Partial<Record<SeatId, SeatReading>>> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<null>(resolve => {
    timer = setTimeout(() => {
      resolve(null);
    }, 12_000);
  });
  let note = 'seat read timed out';
  try {
    const result = await Promise.race([getSeatUsageReader()(seatIds), timeout]);
    if (result) return result;
  } catch (err) {
    getLog().warn({ err: err as Error }, 'workflow.seat_usage_unknown');
    note = err instanceof Error ? err.message : 'seat read failed';
  } finally {
    if (timer) clearTimeout(timer);
  }
  const unknown: Partial<Record<SeatId, SeatReading>> = {};
  for (const seat of seatIds) {
    unknown[seat] = unknownSeatReading(seat, note);
  }
  return unknown;
}

async function pageCanaryTelegram(text: string, context: Record<string, unknown>): Promise<void> {
  try {
    await sendCanaryTelegramAlert(text);
  } catch (err) {
    getLog().error({ err: err as Error, ...context }, 'workflow.canary_telegram_alert_failed');
  }
}

/** Context for platform message sending */
interface SendMessageContext {
  workflowId?: string;
  stepName?: string;
}

/**
 * Log a send message failure with context
 */
function logSendError(
  label: string,
  error: Error,
  platform: IWorkflowPlatform,
  conversationId: string,
  message: string,
  context?: SendMessageContext,
  extra?: Record<string, unknown>
): void {
  getLog().error(
    {
      err: error,
      conversationId,
      messageLength: message.length,
      errorType: classifyError(error),
      platformType: platform.getPlatformType(),
      ...context,
      ...extra,
    },
    label
  );
}

/** Threshold for consecutive UNKNOWN errors before aborting */
const UNKNOWN_ERROR_THRESHOLD = 3;

async function gitRevision(cwd: string, revision: string): Promise<string> {
  const { stdout } = await execFileAsync(
    'git',
    ['-C', cwd, 'rev-parse', '--verify', `${revision}^{commit}`],
    { timeout: 10000 }
  );
  const value = stdout.trim();
  if (!value) throw new Error(`scope_authority_missing: git revision ${revision}`);
  return value;
}

async function captureRunAuthorityInput(
  cwd: string,
  workflow: WorkflowDefinition,
  workflowRun: WorkflowRun,
  codebaseId: string | undefined,
  baseBranch: string,
  source: RunAuthorityDispatch,
  workflowRunId: string
): Promise<RunAuthorityInput> {
  if (!codebaseId) throw new Error('scope_authority_missing: codebaseId');
  if (!baseBranch) throw new Error('scope_authority_missing: baseBranch');
  if (workflow.name === 'bdc-feature-development') {
    const target = parseDeclaredTargetRepo(source.specBytes);
    if (!target) throw new Error('scope_authority_missing: declared target repository');
    // Repair the legacy origin before serializing authority into any artifact.
    await assertCheckoutGitHubBoundary(cwd, `https://github.com/${target}.git`);
  }
  const canonicalRemote = await getRemoteUrl(toRepoPath(cwd));
  if (!canonicalRemote) throw new Error('scope_authority_missing: canonicalRemote');
  const { stdout: branchOutput } = await execFileAsync(
    'git',
    ['-C', cwd, 'symbolic-ref', '--quiet', '--short', 'HEAD'],
    { timeout: 10000 }
  );
  const headBranch = branchOutput.trim();
  if (!headBranch) throw new Error('scope_authority_missing: headBranch');
  const revisions = await captureRuntimeRevisions(workflow);

  return {
    ...source,
    runId: workflowRunId,
    workflowName: workflow.name,
    codebaseId,
    canonicalRemote,
    baseBranch,
    baseSha: await gitRevision(cwd, `refs/remotes/origin/${baseBranch}`),
    runScopeSha: await gitRevision(cwd, 'HEAD'),
    headBranch,
    worktreePath: resolve(cwd),
    workflowRevision: revisions.workflowRevision,
    bundleRevision: revisions.bundleRevision,
    engineRevision: revisions.engineRevision,
    runtimeImageRevision: revisions.runtimeImageRevision,
    createdAt: new Date(parseDbTimestamp(workflowRun.started_at)).toISOString(),
  };
}

/** Mutable counter for tracking consecutive unknown errors across calls */
interface UnknownErrorTracker {
  count: number;
}

/**
 * Safely send a message to the platform without crashing on failure.
 * Returns true if message was sent successfully, false otherwise.
 * Only suppresses transient/unknown errors; fatal errors are rethrown.
 * When unknownErrorTracker is provided, consecutive UNKNOWN errors are tracked
 * and the workflow is aborted after UNKNOWN_ERROR_THRESHOLD consecutive failures.
 */
async function safeSendMessage(
  platform: IWorkflowPlatform,
  conversationId: string,
  message: string,
  context?: SendMessageContext,
  unknownErrorTracker?: UnknownErrorTracker,
  metadata?: WorkflowMessageMetadata
): Promise<boolean> {
  try {
    await platform.sendMessage(conversationId, message, metadata);
    if (unknownErrorTracker) unknownErrorTracker.count = 0;
    return true;
  } catch (error) {
    const err = error as Error;
    const errorType = classifyError(err);

    logSendError('Failed to send message', err, platform, conversationId, message, context, {
      stack: err.stack,
    });

    // Fatal errors should not be suppressed - they indicate configuration issues
    if (errorType === 'FATAL') {
      throw new Error(`Platform authentication/permission error: ${err.message}`);
    }

    // Track consecutive UNKNOWN errors - abort if threshold exceeded
    if (errorType === 'UNKNOWN' && unknownErrorTracker) {
      unknownErrorTracker.count++;
      if (unknownErrorTracker.count >= UNKNOWN_ERROR_THRESHOLD) {
        throw new Error(
          `${UNKNOWN_ERROR_THRESHOLD} consecutive unrecognized errors - aborting workflow: ${err.message}`
        );
      }
    }

    // Transient errors (and below-threshold unknown errors) suppressed to allow workflow to continue
    return false;
  }
}

/**
 * Delay execution for specified milliseconds
 */
function delay(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * Send a critical message with retry logic.
 * Used for failure/completion notifications that the user must receive.
 */
async function sendCriticalMessage(
  platform: IWorkflowPlatform,
  conversationId: string,
  message: string,
  context?: SendMessageContext,
  maxRetries = 3,
  metadata?: WorkflowMessageMetadata
): Promise<boolean> {
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      await platform.sendMessage(conversationId, message, metadata);
      return true;
    } catch (error) {
      const err = error as Error;
      const errorType = classifyError(err);

      logSendError(
        'Critical message send failed',
        err,
        platform,
        conversationId,
        message,
        context,
        {
          attempt,
          maxRetries,
        }
      );

      // Don't retry fatal errors
      if (errorType === 'FATAL') {
        break;
      }

      // Wait before retry (exponential backoff: 1s, 2s, 3s...)
      if (attempt < maxRetries) {
        await delay(1000 * attempt);
      }
    }
  }

  // Log prominently so operators can manually notify user
  getLog().error(
    { conversationId, messagePreview: message.slice(0, 100), ...context },
    'critical_message_delivery_failed'
  );

  return false;
}

/**
 * Resolve the artifacts and log directories for a workflow run.
 * Looks up the codebase by ID once, parses owner/repo, and returns project-scoped paths.
 * Falls back to cwd-based paths for unregistered repos.
 */
async function resolveProjectPaths(
  deps: WorkflowDeps,
  cwd: string,
  workflowRunId: string,
  codebaseId?: string
): Promise<{ artifactsDir: string; logDir: string }> {
  if (codebaseId) {
    try {
      const codebase = await deps.store.getCodebase(codebaseId);
      if (codebase) {
        const parsed = archonPaths.parseOwnerRepo(codebase.name);
        if (parsed) {
          return {
            artifactsDir: archonPaths.getRunArtifactsPath(parsed.owner, parsed.repo, workflowRunId),
            logDir: archonPaths.getProjectLogsPath(parsed.owner, parsed.repo),
          };
        }
        getLog().warn({ codebaseName: codebase.name }, 'codebase_name_not_owner_repo_format');
      }
    } catch (error) {
      const fallbackArtifactsDir = join(cwd, '.archon', 'artifacts', 'runs', workflowRunId);
      getLog().error(
        { err: error as Error, codebaseId, fallbackArtifactsDir },
        'project_paths_resolve_failed_using_fallback'
      );
    }
  }
  // Fallback for unregistered repos
  return {
    artifactsDir: join(cwd, '.archon', 'artifacts', 'runs', workflowRunId),
    logDir: join(cwd, '.archon', 'logs'),
  };
}

/**
 * Resolve the policy text for a workflow's declared `policyFile`.
 *
 * Approach B -- Central resolver. Resolution order:
 *   1. Target worktree path (`<cwd>/<policyFile>`) -- preserves backward
 *      compatibility when the file is checked in to the target repo (only
 *      `bdc-xo` ships it today).
 *   2. Bundled canonical policy (`BUNDLED_POLICIES[policyFile]`) -- embedded at
 *      bundle time from `harness/policies/` in this repo. Keys are the verbatim
 *      `policyFile:` path string (e.g. `harness/policies/agent-behavior.md`).
 *   3. Throws -- names both sources tried.
 *
 * Rationale: Cauldron workflows declare `policyFile: harness/policies/agent-behavior.md`
 * but only `bdc-xo` actually ships that file. With local-only resolution every
 * non-`bdc-xo` target (shopops, lspro-react, etc.) fails before any node runs.
 * Bundling the canonical copy here means every target gets the same policy with
 * no per-repo distribution churn. Anchor: WO-HARNESS-POLICYFILE-NOT-ENFORCED-01.
 */
async function applyWorkflowPolicyFile(
  workflow: WorkflowDefinition,
  cwd: string
): Promise<WorkflowDefinition> {
  if (!workflow.policyFile) {
    return workflow;
  }

  const policyPath = resolve(cwd, workflow.policyFile);
  let policyContent: string;
  let resolvedSource: 'local' | 'bundled';

  let localContent: string | undefined;
  try {
    localContent = await readFile(policyPath, 'utf-8');
  } catch {
    localContent = undefined;
  }

  if (localContent !== undefined) {
    policyContent = localContent;
    resolvedSource = 'local';
  } else {
    // Local file absent -- try the bundled canonical policy. The key is the
    // verbatim `policyFile:` path (matches the generator's POLICIES_KEY_PREFIX
    // convention in scripts/generate-bundled-defaults.ts).
    const bundled = BUNDLED_POLICIES[workflow.policyFile];
    if (bundled === undefined) {
      const available = Object.keys(BUNDLED_POLICIES).join(', ') || '(none)';
      throw new Error(
        `policyFile not found: ${workflow.policyFile} (tried local path ${policyPath} ` +
          `and bundled canonical source). Available bundled policies: ${available}`
      );
    }
    policyContent = bundled;
    resolvedSource = 'bundled';
  }

  if (!policyContent.trim()) {
    throw new Error(`policyFile is empty: ${workflow.policyFile} (source: ${resolvedSource})`);
  }

  getLog().info(
    {
      workflowName: workflow.name,
      policyFile: workflow.policyFile,
      source: resolvedSource,
      policyLength: policyContent.length,
    },
    'workflow.policy_file_resolved'
  );

  return {
    ...workflow,
    nodes: workflow.nodes.map(node => {
      const isAiPromptNode =
        ('prompt' in node && node.prompt !== undefined) ||
        ('loop' in node && node.loop !== undefined);
      if (!isAiPromptNode) {
        return node;
      }

      return {
        ...node,
        systemPrompt: node.systemPrompt
          ? `${policyContent}\n\n${node.systemPrompt}`
          : policyContent,
      };
    }),
  };
}

/**
 * Extract owner/repo from a git remote URL.
 * Handles HTTPS (github.com/owner/repo[.git]) and SSH (git@github.com:owner/repo[.git]).
 * Returns lowercase owner/repo or null if the URL cannot be parsed.
 * Rule 28 -- anchor: 2026-05-16 cross-repo incident.
 */
function normalizeRemoteToOwnerRepo(url: string): string | null {
  // SSH: git@github.com:owner/repo.git
  const sshMatch = /[^:@]+@[^:]+:([^/]+\/[^/]+?)(?:\.git)?$/.exec(url);
  if (sshMatch?.[1]) return sshMatch[1].toLowerCase();
  // HTTPS: https://github.com/owner/repo[.git]
  const httpsMatch = /https?:\/\/[^/]+\/([^/]+\/[^/]+?)(?:\.git)?(?:\/.*)?$/.exec(url);
  if (httpsMatch?.[1]) return httpsMatch[1].toLowerCase();
  return null;
}

/**
 * Thrown by resolveExecutorLane when an explicit `-Workflow` fire targets a
 * lane whose entire engine set is currently marked dark by the runtime
 * availability signal (M-20260726-87 Cause 2). The explicit-fire bypass
 * itself is preserved -- operators can still force a lane by name -- this
 * only stops that fire from silently burning a run against a lane known to
 * produce zero-token failures right now. Callers should surface `message`
 * to the operator and may retry after `darkEngines` clear.
 */
export class LaneAvailabilityRefusedError extends Error {
  constructor(
    public readonly workflowName: string,
    public readonly darkEngines: readonly string[]
  ) {
    super(
      `Refusing to fire '${workflowName}': every engine wired to this lane is currently marked ` +
        `unavailable (${darkEngines.join(', ')}). This is the M-87 explicit-fire availability ` +
        'check -- it exists so a known-dark lane does not burn a run producing zero code, exactly ' +
        'the failure this motion fixes. Wait for the cooling-off window to expire, or fire a ' +
        'different lane / taskClass explicitly if you need to proceed now.'
    );
    this.name = 'LaneAvailabilityRefusedError';
  }
}

/**
 * Resolve which workflow name to fire, applying Layer 2 dispatcher precedence.
 * Cauldron 2.0 fire paths (web bridge, n8n hooks) call this before
 * selecting a WorkflowDefinition to pass to executeWorkflow.
 *
 * Precedence (highest to lowest):
 *   1. workflowName (explicit caller override) -- wins always, UNLESS every
 *      engine wired to that lane is currently dark (M-87 Cause 2), in which
 *      case this throws LaneAvailabilityRefusedError rather than firing.
 *      The bypass itself is not removed -- explicit still skips
 *      resolveEntryLane and task_class routing entirely -- this is strictly
 *      an added refuse-when-known-dark guard on top of it.
 *   2. taskClass -> resolveEntryLane() -> laneName when non-null.
 *   3. Falls back to undefined (caller must handle no-workflow case).
 *
 * The duplicate of pickLane() in router-dispatcher.ts is intentional: pickLane
 * exists for test ergonomics (no executor import overhead in tests); this export
 * satisfies SC-2 (resolveEntryLane must be called from executor.ts) and serves
 * as the canonical live-path symbol for Cauldron 2.0 callers. pickLane()
 * deliberately does NOT carry the availability-refusal check -- it stays a
 * pure precedence helper for tests; the live-fire guard lives only here.
 *
 * WO-HARNESS-LAYER2-DISPATCHER-FIRES-RESOLVED-LANE-01.
 */
export async function resolveExecutorLane(opts: {
  workflowName?: string;
  taskClass?: string;
  routerYamlPath: string;
  routerYamlContent?: string;
}): Promise<string | undefined> {
  if (opts.workflowName !== undefined) {
    if (isLaneFullyDark(opts.workflowName, DEFAULT_ENGINE_TO_LANE)) {
      const dark = listDarkEngines().filter(
        engine => DEFAULT_ENGINE_TO_LANE[engine] === opts.workflowName
      );
      getLog().warn(
        { workflowName: opts.workflowName, darkEngines: dark },
        'workflow.explicit_fire_refused_lane_dark'
      );
      throw new LaneAvailabilityRefusedError(opts.workflowName, dark);
    }
    return opts.workflowName;
  }
  if (opts.taskClass) {
    const result = await resolveEntryLane({
      taskClass: opts.taskClass,
      routerYamlPath: opts.routerYamlPath,
      routerYamlContent: opts.routerYamlContent,
    });
    if (result.laneName !== null) {
      return result.laneName;
    }
  }
  return undefined;
}

const CODEX_ONLY_WORKFLOW_NAME = 'bdc-feature-development-codex-only';

function getOrdinaryContinuationRunId(run: WorkflowRun): string | undefined {
  if (run === null || typeof run !== 'object' || Array.isArray(run)) {
    throw new Error('Unreadable workflow continuation');
  }
  const workflowName = run.workflow_name;
  if (typeof workflowName !== 'string') {
    throw new Error('Unreadable workflow continuation');
  }
  if (workflowName === CODEX_ONLY_WORKFLOW_NAME) return undefined;
  const metadata: unknown = run.metadata;
  if (metadata !== null && metadata !== undefined) {
    if (typeof metadata !== 'object' || Array.isArray(metadata)) {
      throw new Error('Unreadable workflow continuation');
    }
    if (Object.prototype.hasOwnProperty.call(metadata, 'codex_only_dispatch')) return undefined;
  }
  const runId = run.id;
  if (typeof runId !== 'string') {
    throw new Error('Unreadable workflow continuation');
  }
  return runId;
}

async function readCheckoutHead(cwd: string): Promise<string | undefined> {
  try {
    const { stdout } = await execFileAsync('git', ['-C', cwd, 'symbolic-ref', '--short', 'HEAD'], {
      timeout: 15000,
    });
    const branch = stdout.trim();
    return branch.length > 0 ? branch : undefined;
  } catch {
    return undefined;
  }
}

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
 * Target repo for a branch-identity fetch. Prefer the workflow's target_repo.
 * Origin lookup is optional because captureRunAuthorityInput also reads origin,
 * and that read must not be stolen by an earlier identity fetch.
 */
async function targetRepoForBranchIdentity(
  workflow: WorkflowDefinition,
  cwd: string,
  spec: Uint8Array,
  allowRemoteLookup: boolean
): Promise<string | undefined> {
  const declared = workflow.target_repo?.trim();
  if (declared) return declared;
  const needsFetch = Boolean(parseRepairTarget(spec)) || !parseDeclaredBaseBranch(spec);
  if (!needsFetch || !allowRemoteLookup) return undefined;
  try {
    return (await getRemoteUrl(toRepoPath(cwd))) ?? undefined;
  } catch {
    return undefined;
  }
}

async function loadRunBranchIdentity(
  workflow: WorkflowDefinition,
  cwd: string,
  spec: Uint8Array | undefined,
  allowRemoteLookup: boolean
): Promise<RunBranchIdentity> {
  if (!spec || spec.byteLength === 0) return {};
  const targetRepo = await targetRepoForBranchIdentity(workflow, cwd, spec, allowRemoteLookup);
  const isolationBranch = await readCheckoutHead(cwd);
  return resolveRunBranchIdentity({
    spec,
    isolationBranch,
    targetRepo,
    readers: {
      readRepairBase: readRepairBaseRefName,
      readProjectMap: readProjectMapBranchEntry,
    },
  });
}

/** Holder wait bound for a repair run (N6): never more than 600 s from admission. */
export const REPAIR_NOT_BEFORE_SECONDS = 600;

export interface RepairNotBeforeInput {
  readonly spec: string | Uint8Array | undefined;
  readonly cwd: string;
  /** `git worktree list --porcelain` output for the codebase clone. */
  readonly listWorktrees: (cwd: string) => Promise<string>;
  /** Run rows recorded for a working path. */
  readonly listRuns: (
    workingPath: string
  ) => Promise<readonly { status: string; completed_at: string | Date | null }[]>;
  readonly now?: () => Date;
  readonly sleep?: (ms: number) => Promise<void>;
  /** Persist metadata.repair_not_before (ISO UTC). */
  readonly record?: (notBefore: string) => Promise<void>;
}

export interface RepairNotBeforeResult {
  readonly holder: string;
  readonly notBefore: string;
  readonly waitMs: number;
}

function normalizeWorktreePath(path: string): string {
  const resolved = resolve(path).replace(/\\/g, '/');
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/** Path of the worktree (other than `cwd`) that has `branch` checked out, if any. */
export function findBranchHolder(porcelain: string, branch: string, cwd: string): string | null {
  const self = normalizeWorktreePath(cwd);
  for (const block of porcelain.split(/\n\s*\n/)) {
    let path: string | null = null;
    let head: string | null = null;
    for (const line of block.split('\n')) {
      if (line.startsWith('worktree ')) path = line.slice('worktree '.length).trim();
      if (line.startsWith('branch ')) head = line.slice('branch '.length).trim();
    }
    if (path && head === `refs/heads/${branch}` && normalizeWorktreePath(path) !== self) {
      return path;
    }
  }
  return null;
}

/**
 * N6: when the spec declares a repair target and another worktree holds that
 * branch, not_before = latest completed_at among the holder's terminal run rows
 * + 600 s. Records metadata.repair_not_before and waits (bounded by 600 s) so the
 * checkout-repair-target node starts no earlier. No holder, a holder with no
 * terminal row, or a holder with a non-terminal row (the rtw core refuses it at
 * once) means no wait and nothing recorded.
 */
export async function computeRepairNotBefore(
  input: RepairNotBeforeInput
): Promise<RepairNotBeforeResult | null> {
  const target = parseRepairTarget(input.spec);
  if (!target) return null;
  let porcelain: string;
  try {
    porcelain = await input.listWorktrees(input.cwd);
  } catch {
    return null;
  }
  const holder = findBranchHolder(porcelain, target.branch, input.cwd);
  if (!holder) return null;
  const rows = await input.listRuns(holder);
  if (rows.length === 0 || rows.some(row => !isTerminalRunStatus(row.status))) return null;
  let latest = -1;
  for (const row of rows) {
    if (row.completed_at === null || row.completed_at === undefined) continue;
    const ms = parseDbTimestamp(row.completed_at);
    if (Number.isFinite(ms) && ms > latest) latest = ms;
  }
  if (latest < 0) return null;
  const now = (input.now ?? ((): Date => new Date()))();
  const notBeforeMs = latest + REPAIR_NOT_BEFORE_SECONDS * 1000;
  const notBefore = new Date(notBeforeMs).toISOString();
  const waitMs = Math.max(
    0,
    Math.min(notBeforeMs - now.getTime(), REPAIR_NOT_BEFORE_SECONDS * 1000)
  );
  if (input.record) await input.record(notBefore);
  if (waitMs > 0) {
    const sleep =
      input.sleep ?? ((ms: number): Promise<void> => new Promise(r => setTimeout(r, ms)));
    await sleep(waitMs);
  }
  return { holder, notBefore, waitMs };
}

/**
 * Teardown (N1-N3) before a terminal failure write. The teardown metadata is
 * written onto the run row first; the failure write itself is unchanged.
 */
async function failWorkflowRunWithTeardown(
  deps: WorkflowDeps,
  run: WorkflowRun,
  reason: string
): Promise<void> {
  await finalizeRunTeardown(deps.store, run);
  await deps.store.failWorkflowRun(run.id, reason);
}

/**
 * Execute a complete DAG-based workflow.
 *
 * @param deps - Workflow dependencies (store, assistant client factory, config loader)
 * @param platform - The platform adapter for sending messages
 * @param conversationId - The platform-specific conversation ID
 * @param cwd - The working directory for command execution
 * @param workflow - The workflow definition to execute
 * @param userMessage - The user's trigger message
 * @param conversationDbId - The database conversation ID
 * @param codebaseId - Optional codebase ID for context
 * @param issueContext - Optional GitHub issue/PR context. When provided:
 *   - Stored in WorkflowRun.metadata as { github_context: issueContext }
 *   - Used to substitute $CONTEXT, $EXTERNAL_CONTEXT, $ISSUE_CONTEXT variables in prompts
 *   - Appended to prompts if no context variables are present (to ensure AI receives context)
 *   Expected format: Markdown with issue title, author, labels, and body
 */
/**
 * Refuse a workflow file that does not declare `run_authority` with `required: true`.
 * Such a file runs without a frozen work order, and old ones push and merge to
 * production branches (bdc-xo#7451). Closes the pending row a dispatcher already
 * made, so a refusal does not leave a run waiting; any other row is left as it is.
 */
async function refuseWithoutRunAuthority(
  deps: WorkflowDeps,
  platform: IWorkflowPlatform,
  conversationId: string,
  workflowName: string,
  preCreatedRun: WorkflowRun | undefined
): Promise<WorkflowExecutionResult> {
  const error = `run_authority_required: workflow '${workflowName}' does not declare run_authority with required: true, so it may not start`;
  const pendingRunId = preCreatedRun?.status === 'pending' ? preCreatedRun.id : undefined;
  getLog().warn({ workflowName, pendingRunId }, 'workflow.run_authority_required');
  if (pendingRunId) {
    await deps.store.failWorkflowRun(pendingRunId, error).catch((dbErr: Error) => {
      getLog().error(
        { err: dbErr, workflowRunId: pendingRunId },
        'workflow.run_authority_refusal_db_record_failed'
      );
    });
  }
  await sendCriticalMessage(platform, conversationId, `[ ] **Workflow refused**: ${error}`);
  return { success: false, ...(pendingRunId ? { workflowRunId: pendingRunId } : {}), error };
}

/**
 * The failure message for a run that ended because its lease was lost, or null when no loss was recorded
 * (the caller then keeps its generic text). Names the three times and the measured gap.
 */
export function runLeaseLostMessage(runId: string): string | null {
  const loss = getRunLeaseLoss(runId);
  if (!loss) return null;
  const gap = runLeaseGapSeconds(loss, new Date(loss.detectedAt));
  const stopped =
    loss.stoppedAt === 'before_terminal'
      ? 'the run was stopped before the terminal write'
      : loss.stoppedAt === 'layer_boundary'
        ? 'the run was stopped at a layer boundary'
        : 'the run ended without finalizing';
  return `Run lease lost: last renewed ${loss.lastRenewedAt}, expired ${loss.expiresAt}, noticed ${loss.detectedAt}, gap ${String(gap)} s after expiry; ${stopped}`;
}

export async function executeWorkflow(
  deps: WorkflowDeps,
  platform: IWorkflowPlatform,
  conversationId: string,
  cwd: string,
  workflow: WorkflowDefinition,
  userMessage: string,
  conversationDbId: string,
  codebaseId?: string,
  issueContext?: string,
  isolationContext?: {
    branchName?: string;
    isPrReview?: boolean;
    prSha?: string;
    prBranch?: string;
  },
  parentConversationId?: string,
  preCreatedRun?: WorkflowRun,
  authoritySource?: RunAuthorityDispatch,
  modelOverride?: ModelOverride,
  recoveryResume?: {
    activate: () => Promise<WorkflowRun>;
  }
): Promise<WorkflowExecutionResult> {
  try {
    await assertGitHubWriteAdmission(workflow);
  } catch (error) {
    return { success: false, error: (error as Error).message };
  }
  // Every start route (API, dashboard, chat, CLI, resume) ends in this function, so
  // this is the one place that covers them all (bdc-xo#7451).
  if (workflow.run_authority?.required !== true) {
    return refuseWithoutRunAuthority(deps, platform, conversationId, workflow.name, preCreatedRun);
  }
  // Never strip a persisted restriction through a generic provider-wait/recovery entry.
  let isProviderWait = false;
  let preCreatedRunId = '';
  try {
    if (preCreatedRun !== undefined) {
      const ordinaryRunId = getOrdinaryContinuationRunId(preCreatedRun);
      if (ordinaryRunId === undefined) {
        return { success: false, error: 'codex_only_resume_unsupported' };
      }
      preCreatedRunId = ordinaryRunId;
      isProviderWait = preCreatedRun.status === 'waiting_provider';
    }
  } catch {
    getLog().error({}, 'workflow.continuation_classification_failed');
    return { success: false, error: 'Unable to read workflow continuation' };
  }
  // Keep this reserved lane closed until full v2 binding and strict transport are enforced.
  if (workflow.name === CODEX_ONLY_WORKFLOW_NAME) {
    return { success: false, error: 'codex_only_binding_required' };
  }
  // Load config once for the entire workflow execution
  const fileConfig = await deps.loadConfig(cwd);
  const dbEnvVars = codebaseId ? await deps.store.getCodebaseEnvVars(codebaseId) : {};
  const config: WorkflowConfig = {
    ...fileConfig,
    envVars: { ...fileConfig.envVars, ...dbEnvVars },
  };
  try {
    await assertGitHubWriteAdmission(workflow, config.envVars);
  } catch (error) {
    return { success: false, error: (error as Error).message };
  }
  const configuredCommandFolder = config.commands.folder;

  // Auto-detect base branch when not configured. Config takes priority.
  // If detection fails, leave empty -- substituteWorkflowVariables throws only if $BASE_BRANCH is referenced.
  let baseBranch: string;
  if (config.baseBranch) {
    baseBranch = config.baseBranch;
  } else {
    try {
      baseBranch = await getDefaultBranch(toRepoPath(cwd));
    } catch (error) {
      // Intentional fallback: auto-detection failure is non-fatal.
      // substituteWorkflowVariables throws if $BASE_BRANCH is actually referenced in a prompt.
      getLog().warn(
        { err: error as Error, errorType: (error as Error).constructor.name, cwd },
        'workflow.base_branch_auto_detect_failed'
      );
      baseBranch = '';
    }
  }

  const docsDir = config.docsPath ?? 'docs/';

  if (configuredCommandFolder) {
    getLog().debug({ configuredCommandFolder }, 'command_folder_configured');
  }

  // Resume detection and concurrent-run checks
  let dagPriorCompletedNodes: Map<string, string> | undefined;
  let workflowRun: WorkflowRun | undefined = preCreatedRun;
  let workflowRunId = preCreatedRunId;

  // Durable provider waits resume an exact run selected by the scheduler. Do
  // not rediscover by path: another historical failed row may exist on the same
  // worktree. The status transition is a DB compare-and-swap, so cancellation
  // that wins before this point cannot be resurrected by a late wake callback.
  if (recoveryResume) {
    if (
      !preCreatedRun ||
      isProviderWait ||
      preCreatedRun.working_path !== cwd ||
      preCreatedRun.workflow_name !== workflow.name ||
      preCreatedRun.codebase_id !== codebaseId
    ) {
      return { success: false, error: 'recovery_resume_binding_mismatch' };
    }
    try {
      dagPriorCompletedNodes = await deps.store.getCompletedDagNodeOutputs(preCreatedRunId);
      if (!(dagPriorCompletedNodes instanceof Map) || dagPriorCompletedNodes.size === 0) {
        return { success: false, error: 'recovery_resume_outputs_unavailable' };
      }
      workflowRun = await recoveryResume.activate();
      if (workflowRun.id !== preCreatedRunId || workflowRun.status !== 'running') {
        return { success: false, error: 'recovery_resume_activation_unverified' };
      }
    } catch {
      return { success: false, error: 'recovery_resume_activation_refused' };
    }
  } else if (isProviderWait && preCreatedRun !== undefined) {
    let priorCompletedCount: number;
    try {
      dagPriorCompletedNodes = await deps.store.getCompletedDagNodeOutputs(preCreatedRunId);
      if (!(dagPriorCompletedNodes instanceof Map)) {
        throw new Error('Unreadable completed workflow outputs');
      }
      priorCompletedCount = dagPriorCompletedNodes.size;
      if (typeof priorCompletedCount !== 'number') {
        throw new Error('Unreadable completed workflow outputs');
      }
    } catch {
      getLog().error({}, 'workflow.dag_resume_node_outputs_failed');
      return { success: false, error: 'Unable to read prior workflow outputs' };
    }
    try {
      workflowRun = await deps.store.resumeWorkflowRun(preCreatedRunId);
    } catch {
      getLog().error({}, 'workflow.provider_wait_resume_failed');
      return {
        success: false,
        error: 'Could not confirm workflow resume; write outcome is uncertain',
      };
    }
    getLog().info(
      {
        workflowRunId,
        priorCompletedCount,
      },
      'workflow.provider_wait_resuming'
    );
  } else {
    // Resume detection: actual null alone permits the ordinary fresh-run path.
    let resumableRun: Awaited<ReturnType<typeof deps.store.findResumableRun>> = null;
    let resumableRunId = '';
    try {
      resumableRun = await deps.store.findResumableRun(workflow.name, cwd);
    } catch {
      // Ordinary lookup errors retain dev's fresh-run fallback. Classification
      // below still fails closed for a returned restricted or unreadable row.
      getLog().error({}, 'workflow_resume_check_failed');
    }
    try {
      // Presence, including unknown markers, refuses before output or activation.
      if (resumableRun !== null) {
        const ordinaryRunId = getOrdinaryContinuationRunId(resumableRun);
        if (ordinaryRunId === undefined) {
          return { success: false, error: 'codex_only_resume_unsupported' };
        }
        resumableRunId = ordinaryRunId;
      }
    } catch {
      getLog().error({}, 'workflow_resume_check_failed');
      return { success: false, error: 'Unable to read workflow continuation' };
    }

    // Step 2: Activate the resume -- propagate as error if this fails
    if (resumableRun !== null) {
      // Load completed node outputs from the prior run's events.
      let priorNodes: Map<string, string>;
      let priorCompletedCount: number;
      let hasInteractiveLoopState: unknown;
      try {
        priorNodes = await deps.store.getCompletedDagNodeOutputs(resumableRunId);
        if (!(priorNodes instanceof Map)) {
          throw new Error('Unreadable completed workflow outputs');
        }
        priorCompletedCount = priorNodes.size;
        if (typeof priorCompletedCount !== 'number') {
          throw new Error('Unreadable completed workflow outputs');
        }
        hasInteractiveLoopState =
          resumableRun.metadata?.approval &&
          (resumableRun.metadata.approval as Record<string, unknown>).type === 'interactive_loop';
      } catch {
        getLog().error({}, 'workflow.dag_resume_node_outputs_failed');
        return { success: false, error: 'Unable to read prior workflow outputs' };
      }
      // Resume if there are completed nodes OR if the run has interactive loop state
      // (a paused interactive loop may have no completed nodes yet -- just the loop itself pausing)
      if (priorCompletedCount > 0 || hasInteractiveLoopState) {
        try {
          // Capture the orphan BEFORE replacing workflowRun. The orchestrator's
          // pre-created row was a lock-token claim on this path; once resume
          // takes over, that claim is redundant. Without releasing it, a
          // back-to-back resume would block on its own ghost lock until the
          // 5-minute stale-pending window in getActiveWorkflowRunByPath.
          const hasOrphanPreCreated =
            preCreatedRun !== undefined && preCreatedRunId !== resumableRunId;

          workflowRun = await deps.store.resumeWorkflowRun(resumableRunId);
          workflowRunId = resumableRunId;
          dagPriorCompletedNodes = priorNodes;

          if (hasOrphanPreCreated) {
            await deps.store
              .updateWorkflowRun(preCreatedRunId, { status: 'cancelled' })
              .catch((cleanupErr: Error) => {
                // Best-effort: log and continue. The 5-min stale-pending
                // window is the safety net if this fails.
                getLog().warn(
                  {
                    err: cleanupErr,
                    orphanId: preCreatedRunId,
                    resumedRunId: workflowRunId,
                  },
                  'workflow.resume_orphan_cleanup_failed'
                );
              });
          }

          getLog().info(
            {
              workflowRunId,
              priorCompletedCount,
            },
            'workflow.dag_resuming'
          );
          const resumeMsg =
            priorCompletedCount > 0
              ? ` **Resuming** workflow \`${workflow.name}\` -- skipping ${String(priorCompletedCount)} already-completed node(s).\n\nNote: AI session context from prior nodes is not restored. Nodes that depend on prior context may need to re-read artifacts.`
              : ` **Resuming** workflow \`${workflow.name}\` -- continuing interactive loop.`;
          await safeSendMessage(platform, conversationId, resumeMsg);
        } catch (error) {
          const err = error as Error;
          getLog().error(
            { err, workflowName: workflow.name, resumableRunId },
            'workflow_resume_activate_failed'
          );
          // Release the pre-created lock token. Without this, preCreatedRun
          // sits as `pending` and blocks the path until the 5-min stale
          // window -- the user would see "in use by self" on retry.
          if (preCreatedRun) {
            await deps.store
              .updateWorkflowRun(preCreatedRunId, { status: 'cancelled' })
              .catch((cleanupErr: Error) => {
                getLog().warn(
                  { err: cleanupErr, preCreatedRunId },
                  'workflow.resume_failure_cleanup_failed'
                );
              });
          }
          await sendCriticalMessage(
            platform,
            conversationId,
            '[ ] **Workflow failed**: Found a prior run to resume but could not activate it (database error). Please try again later.'
          );
          return { success: false, error: 'Database error resuming workflow run' };
        }
      } else {
        // Found prior failed DAG run but no nodes completed -- not worth resuming
        getLog().info(
          { workflowRunId: resumableRunId },
          'workflow.dag_resume_skipped_no_completed_nodes'
        );
      }
    }
  }

  let identitySpec: Uint8Array | undefined = authoritySource?.specBytes;

  if (!workflowRun) {
    // Create workflow run record. Remote lookup stays off here so a later
    // authority capture can read origin itself. The post-authority stamp
    // fills anything this pass could not resolve.
    try {
      const createdIdentity = await loadRunBranchIdentity(
        workflow,
        cwd,
        authoritySource?.specBytes,
        false
      );
      workflowRun = await deps.store.createWorkflowRun({
        workflow_name: workflow.name,
        conversation_id: conversationDbId,
        codebase_id: codebaseId,
        user_message: userMessage,
        working_path: cwd,
        metadata: {
          ...(issueContext ? { github_context: issueContext } : {}),
          ...(modelOverride ? { model_override: modelOverride } : {}),
          ...createdIdentity,
        },
        parent_conversation_id: parentConversationId,
      });
      workflowRunId = workflowRun.id;
    } catch (error) {
      const err = error as Error;
      getLog().error(
        { err, workflowName: workflow.name, conversationId },
        'db_create_workflow_run_failed'
      );
      await sendCriticalMessage(
        platform,
        conversationId,
        '[ ] **Workflow failed**: Unable to start workflow (database error). Please try again later.'
      );
      return { success: false, error: 'Database error creating workflow run' };
    }
  }

  // A resumed run always keeps the binding selected when it was first fired.
  const persistedModelOverride = workflowRun.metadata?.model_override;
  if (persistedModelOverride && typeof persistedModelOverride === 'object') {
    modelOverride = persistedModelOverride as ModelOverride;
  }

  const assistantModels = Object.fromEntries(
    Object.entries(config.assistants).map(([provider, assistant]) => [
      provider,
      assistant?.model as string | undefined,
    ])
  );
  const workflowBinding = resolveModelForNode({
    nodeId: '__workflow__',
    workflowProvider: workflow.provider ?? config.assistant,
    workflowModel: workflow.model,
    assistantModels,
    modelOverride,
    fallbackModel: 'claude-sonnet-4-5',
  });
  // Model resolution above used the id as written (assistants.grok still applies).
  // Recorded provider ids use the canonical id.
  const writtenProvider = workflowBinding.provider;
  const resolvedProvider = resolveProviderId(writtenProvider);
  const resolvedModel = workflowBinding.model;
  if (!isRegisteredProvider(writtenProvider)) {
    throw new Error(
      `Workflow '${workflow.name}': unknown provider '${writtenProvider}'. ` +
        `Registered: ${getRegisteredProviders()
          .map(p => p.id)
          .join(', ')}`
    );
  }
  getLog().info(
    {
      workflowName: workflow.name,
      provider: resolvedProvider,
      providerSource: modelOverride?.workflow ? 'run override' : 'workflow definition or config',
      model: resolvedModel,
    },
    'workflow_provider_resolved'
  );

  // Path-lock guard: ensure no other workflow run holds this working_path.
  //
  // Skipped when `workflow.mutates_checkout` is false -- the author asserts
  // that concurrent runs will not race (e.g. all writes are per-run-scoped).
  //
  // Runs after workflowRun is finalized (pre-created, resumed, or freshly
  // created) so we always have self-ID + started_at for the deterministic
  // older-wins tiebreaker. The query treats `pending` rows older than 5 min
  // as orphaned, so leaks from crashed dispatches or resume orphans don't
  // permanently block the path.
  if (workflow.mutates_checkout !== false) {
    try {
      const activeWorkflow = await deps.store.getActiveWorkflowRunByPath(cwd, {
        id: workflowRunId,
        startedAt: new Date(parseDbTimestamp(workflowRun.started_at)),
      });
      if (activeWorkflow) {
        // The lock query found another active row that wins the older-wins
        // tiebreaker. Mark our own row terminal so it falls out of the
        // active set immediately -- without this, our row sits as
        // pending/running and blocks the path until the 5-min stale window
        // (or never, if we'd already promoted it to running via resume).
        await deps.store
          .updateWorkflowRun(workflowRunId, { status: 'cancelled' })
          .catch((cleanupErr: Error) => {
            getLog().warn(
              { err: cleanupErr, workflowRunId, cwd },
              'workflow.guard_self_cancel_failed'
            );
          });

        const elapsedMs = Date.now() - parseDbTimestamp(activeWorkflow.started_at);
        const duration = formatDuration(elapsedMs);
        const shortId = activeWorkflow.id.slice(0, 8);

        // Status-aware copy. The lock query returns running, paused, and
        // fresh-pending rows -- telling the user to "wait for it to finish"
        // is wrong for `paused` (waiting on user action via approve/reject).
        let stateLine: string;
        let actionLines: string;
        if (activeWorkflow.status === 'paused') {
          stateLine = `paused waiting for user input (${duration} since started, run \`${shortId}\`)`;
          actionLines =
            `- Approve it: \`/workflow approve ${shortId}\`\n` +
            `- Reject it: \`/workflow reject ${shortId}\`\n` +
            `- Cancel it: \`/workflow cancel ${shortId}\`\n` +
            '- Use a different branch: `--branch <other>`';
        } else {
          const verb = activeWorkflow.status === 'pending' ? 'starting' : 'running';
          stateLine = `${verb} ${duration}, run \`${shortId}\``;
          actionLines =
            '- Wait for it to finish: `/workflow status`\n' +
            `- Cancel it: \`/workflow cancel ${shortId}\`\n` +
            '- Use a different branch: `--branch <other>`';
        }
        await sendCriticalMessage(
          platform,
          conversationId,
          `[ ] **This worktree is in use** by \`${activeWorkflow.workflow_name}\` ` +
            `(${stateLine}).\n${actionLines}`
        );
        return {
          success: false,
          error: `Workflow already active on this path (${activeWorkflow.status}): ${activeWorkflow.workflow_name}`,
        };
      }
    } catch (error) {
      const err = error as Error;
      getLog().error(
        { err, conversationId, cwd, pendingRunId: workflowRunId },
        'db_active_workflow_check_failed'
      );
      // Release the lock token. workflowRun is finalized at this point
      // (pre-created or resumed or freshly created) and would otherwise sit
      // as pending/running, blocking the path. For pending the 5-min stale
      // window would clear it eventually; for a row already promoted to
      // running (e.g., resumed), nothing would clear it without manual
      // intervention.
      await deps.store
        .updateWorkflowRun(workflowRunId, { status: 'cancelled' })
        .catch((cleanupErr: Error) => {
          getLog().warn(
            { err: cleanupErr, workflowRunId },
            'workflow.guard_query_failure_cleanup_failed'
          );
        });
      await sendCriticalMessage(
        platform,
        conversationId,
        '[ ] **Workflow blocked**: Unable to verify if another workflow is running (database error). Please try again in a moment.'
      );
      return { success: false, error: 'Database error checking for active workflow' };
    }
  }

  // Rule 28: target_repo pre-flight guard (anchor: 2026-05-16 cross-repo incident).
  // Verifies the worktree's git origin matches the workflow's declared target_repo
  // before any nodes run. Fails fast with a dag_workflow_failed event on mismatch.
  if (workflow.target_repo) {
    let actualRemote: string | null = null;
    try {
      actualRemote = await getRemoteUrl(toRepoPath(cwd));
    } catch (err) {
      getLog().warn(
        { err, cwd, targetRepo: workflow.target_repo },
        'workflow.target_repo_remote_check_failed'
      );
    }
    const normalizedActual = actualRemote ? normalizeRemoteToOwnerRepo(actualRemote) : null;
    const normalizedExpected = workflow.target_repo.toLowerCase();
    if (normalizedActual !== normalizedExpected) {
      const reason = `target_repo_mismatch: expected ${normalizedExpected}, got ${normalizedActual ?? '(no remote)'}`;
      await deps.store
        .createWorkflowEvent({
          workflow_run_id: workflowRunId,
          event_type: 'dag_workflow_failed',
          data: {
            reason: 'target_repo_mismatch',
            expected: normalizedExpected,
            actual: normalizedActual,
          },
        })
        .catch((err: Error) => {
          getLog().error(
            { err, workflowRunId, eventType: 'dag_workflow_failed' },
            'workflow_event_persist_failed'
          );
        });
      await failWorkflowRunWithTeardown(deps, workflowRun, reason);
      await sendCriticalMessage(
        platform,
        conversationId,
        `**Workflow blocked**: \`${workflow.name}\` declares \`target_repo: ${workflow.target_repo}\` but this worktree's origin points at \`${actualRemote ?? '(no remote)'}\`.\n\nSelect the correct codebase (\`${workflow.target_repo}\`) and retry.`
      );
      return { success: false, workflowRunId, error: reason };
    }
  }

  // Resolve external artifact and log directories
  const { artifactsDir, logDir } = await resolveProjectPaths(deps, cwd, workflowRunId, codebaseId);

  // Pre-create the artifacts directory so commands can write to it immediately
  try {
    await mkdir(artifactsDir, { recursive: true });
  } catch (error) {
    const err = error as NodeJS.ErrnoException;
    getLog().error({ err, artifactsDir, workflowRunId }, 'workflow.artifacts_dir_create_failed');
    await deps.store
      .failWorkflowRun(workflowRunId, `Artifacts directory creation failed: ${err.message}`)
      .catch((dbErr: Error) => {
        getLog().error(
          { err: dbErr, workflowRunId },
          'workflow.artifacts_dir_fail_db_record_failed'
        );
      });
    await sendCriticalMessage(
      platform,
      conversationId,
      `[ ] **Workflow failed**: Could not create artifacts directory \`${artifactsDir}\`: ${err.message}`
    );
    return {
      success: false,
      workflowRunId,
      error: `Artifacts directory creation failed: ${err.message}`,
    };
  }
  getLog().debug({ artifactsDir, logDir }, 'workflow_paths_resolved');

  // Wrap execution in try-catch to ensure workflow is marked as failed on any error
  try {
    if (workflow.run_authority?.required) {
      let effectiveAuthoritySource = authoritySource;
      const existingAuthority = effectiveAuthoritySource
        ? null
        : await deps.store.getRunAuthority(workflowRunId);
      if (!effectiveAuthoritySource && !existingAuthority) {
        if (!deps.freezeWorkOrderSource) {
          throw new Error('scope_authority_missing: frozen dispatch source');
        }
        const frozen = await deps.freezeWorkOrderSource(workflow.run_authority, userMessage);
        effectiveAuthoritySource = { ...frozen, dispatchId: conversationId };
      }
      if (effectiveAuthoritySource) {
        identitySpec = effectiveAuthoritySource.specBytes;
        // Single base-lane authority (WO-HARNESS-BASE-LANE-AUTHORITY-01): the WO's
        // declared "Base branch:" overrides the auto-detected repo default so the
        // pinned authority triple (base_branch/base_sha/run_scope_sha) AND the
        // BASE_BRANCH env threaded to every downstream node describe ONE lane. The
        // worktree was already allocated from origin/<declared> at dispatch, so the
        // remote-tracking ref exists locally; captureRunAuthorityInput validates it
        // when it resolves refs/remotes/origin/<baseBranch>.
        const declaredBase = parseDeclaredBaseBranch(effectiveAuthoritySource.specBytes);
        if (declaredBase && declaredBase !== baseBranch) {
          getLog().info(
            { runId: workflowRunId, declaredBase, previousBaseBranch: baseBranch },
            'workflow.base_branch_authority_override'
          );
          baseBranch = declaredBase;
        }
        const authorityInput = await captureRunAuthorityInput(
          cwd,
          workflow,
          workflowRun,
          codebaseId,
          baseBranch,
          effectiveAuthoritySource,
          workflowRunId
        );
        await persistRunAuthority(deps.store, artifactsDir, authorityInput);
      } else {
        if (!existingAuthority) {
          throw new Error('scope_authority_missing: frozen dispatch source');
        }
        if (
          existingAuthority.workflowName !== workflow.name ||
          existingAuthority.codebaseId !== codebaseId ||
          resolve(existingAuthority.worktreePath) !== resolve(cwd)
        ) {
          throw new Error(`authority_conflict: run ${workflowRunId}`);
        }
        // bdc-xo#7161: a resume does not freeze again, so the Cauldron-for-code
        // check runs here on the frozen spec the run is pinned to.
        await deps.checkResumeAuthority?.({
          woId: existingAuthority.woId,
          specHash: existingAuthority.specHash,
          artifactsDir,
        });
        // Resume path (WO-HARNESS-BASE-LANE-AUTHORITY-01): on any resume of a
        // run-authority-required workflow (workflow resume/approve/reject,
        // foreground_resume_detected) no authoritySource is passed, so the
        // fresh-dispatch override above never runs. Rehydrate baseBranch from
        // the persisted authority so the BASE_BRANCH threaded to every
        // downstream node describes the SAME single lane the run was pinned to
        // at dispatch -- not the stale/empty value getDefaultBranch(cwd) or
        // config.baseBranch produced at load time (empty when cwd is a worktree
        // whose repo default differs, or not a git repo at all).
        if (existingAuthority.baseBranch && existingAuthority.baseBranch !== baseBranch) {
          getLog().info(
            {
              runId: workflowRunId,
              persistedBaseBranch: existingAuthority.baseBranch,
              previousBaseBranch: baseBranch,
            },
            'workflow.base_branch_authority_rehydrated'
          );
          baseBranch = existingAuthority.baseBranch;
        }
      }
    }

    // Stamp recorded base_branch / head_branch before any node runs. Orchestrator
    // rows already exist; merge the keys onto that JSON. Executor-created rows
    // were stamped at insert when the spec was already frozen, and this merge
    // covers a spec that was only frozen above. Fetch misses stay misses.
    const stampedIdentity = await loadRunBranchIdentity(workflow, cwd, identitySpec, true);
    const stampedMetadata: Record<string, unknown> = { ...stampedIdentity };
    if (workflow.name === 'bdc-feature-development') {
      const authority = await deps.store.getRunAuthority(workflowRun.id);
      if (!authority) throw new Error('github_write_authority_missing');
      await assertCheckoutGitHubBoundary(cwd, authority.canonicalRemote);
      stampedMetadata.github_write_boundary_phase = 1;
    }
    if (workflowRun && Object.keys(stampedMetadata).length > 0) {
      const currentMetadata = workflowRun.metadata ?? {};
      const identityChanged = Object.entries(stampedMetadata).some(
        ([key, value]) => currentMetadata[key] !== value
      );
      if (identityChanged) {
        await deps.store.updateWorkflowRun(workflowRun.id, { metadata: stampedMetadata });
        workflowRun.metadata = { ...currentMetadata, ...stampedMetadata };
      }
    }

    // BDC patch: load policyFile if specified and inject as systemPrompt for all prompt nodes.
    const executableWorkflow = await applyWorkflowPolicyFile(workflow, cwd);

    const probeDecision = await runFireTimeProbe(deps, {
      workflow: executableWorkflow,
      workflowProvider: writtenProvider,
      workflowModel: resolvedModel,
      config,
      cwd,
      source: 'fire_probe',
      allowFireReprobeClear: true,
      modelOverride,
    });
    for (const warning of probeDecision.warnings) {
      if (!warning.ok) {
        await pageCanaryTelegram(
          renderCanaryProbeWarn({
            workflowName: executableWorkflow.name,
            providerId: warning.binding.providerId,
            modelId: warning.binding.modelId,
            errorClass: warning.classification.errorClass,
          }),
          {
            workflowName: executableWorkflow.name,
            providerId: warning.binding.providerId,
            modelId: warning.binding.modelId,
            errorClass: warning.classification.errorClass,
          }
        );
        getLog().warn(
          {
            workflowName: executableWorkflow.name,
            providerId: warning.binding.providerId,
            modelId: warning.binding.modelId,
            errorClass: warning.classification.errorClass,
            httpStatus: warning.classification.httpStatus,
          },
          'workflow.canary_probe_warn'
        );
      }
    }
    if (probeDecision.blocked) {
      const reason = formatProbeBlock(probeDecision);
      if (probeDecision.blockedResult && !probeDecision.blockedResult.ok) {
        await pageCanaryTelegram(
          renderCanaryProbeRed({
            workflowName: executableWorkflow.name,
            providerId: probeDecision.blockedResult.binding.providerId,
            modelId: probeDecision.blockedResult.binding.modelId,
            errorClass: probeDecision.blockedResult.classification.errorClass,
          }),
          {
            workflowName: executableWorkflow.name,
            providerId: probeDecision.blockedResult.binding.providerId,
            modelId: probeDecision.blockedResult.binding.modelId,
            errorClass: probeDecision.blockedResult.classification.errorClass,
          }
        );
      }
      await deps.store
        .createWorkflowEvent({
          workflow_run_id: workflowRunId,
          event_type: 'dag_workflow_failed',
          data: {
            reason: 'canary_probe_blocked',
            detail: reason,
          },
        })
        .catch((err: Error) => {
          getLog().error(
            { err, workflowRunId, eventType: 'dag_workflow_failed' },
            'workflow_event_persist_failed'
          );
        });
      await failWorkflowRunWithTeardown(deps, workflowRun, reason);
      await sendCriticalMessage(platform, conversationId, `[ ] **Workflow blocked**: ${reason}`);
      return { success: false, workflowRunId, error: reason };
    }

    // Seat gate: always on (John Ranson, 2026-09-24). There is no off switch.
    // Lane-scoped (WO-HARNESS-SEAT-GATE-HONORS-FIRED-LANE-TIER-01): the lane's
    // own seat refuses; a seat bound only by reviewer nodes refuses only when
    // those nodes have no failover target with headroom.
    const failoverDefaults = {
      failoverProvider: executableWorkflow.failover_provider,
      failoverModel: executableWorkflow.failover_model,
    };
    const seatScope: SeatGateScope = {
      laneProvider: writtenProvider,
      nodes: resolveWorkflowNodeProviders({
        workflow: executableWorkflow,
        workflowProvider: writtenProvider,
        workflowModel: resolvedModel,
        config,
        modelOverride,
      }).map(({ node, providerId }) => {
        const route = selectQuotaExhaustionRoute(providerId, node, failoverDefaults);
        return {
          nodeId: node.id,
          providerId,
          node,
          ...(route.kind === 'failover' ? { failoverProvider: route.provider } : {}),
        };
      }),
      workflowFailoverProvider: executableWorkflow.failover_provider,
    };
    // Nodes the seat gate reroutes off an over-cutoff seat dispatch from this
    // copy of the workflow (WO-HARNESS-NODE-USAGE-REFUSAL-FAILOVER-01).
    let dispatchWorkflow = executableWorkflow;
    // Per-node model overrides for the dispatch. A reroute replaces the node's entry:
    // the override pinned the exhausted provider, so it must not beat the new route.
    let dispatchModelOverride = modelOverride;
    const laneName = executableWorkflow.name;
    const seatIds = seatsForBindings(probeDecision.bindings);
    if (seatIds.length > 0) {
      const readings = await readBoundSeats(seatsForGateScope(probeDecision.bindings, seatScope));
      const cutoff = getSeatCutoff();
      const seatDecision = decideSeatGate(
        probeDecision.bindings,
        readings,
        cutoff.percent,
        seatScope
      );
      // UNKNOWN never refuses on its own (a broken probe must not stop all
      // work), and it is never silent either: log + alert for every bound
      // seat that could not be measured, regardless of whether ANOTHER seat
      // in this same run causes a refusal below.
      for (const seat of seatDecision.unknownSeats) {
        const note = readings[seat]?.note ?? 'UNKNOWN';
        getLog().warn(
          {
            workflowName: executableWorkflow.name,
            workflowRunId,
            seat,
            note,
          },
          'workflow.seat_usage_unknown'
        );
        await alertUnknownSeat(seat, note, {
          workflowName: executableWorkflow.name,
          workflowRunId,
        });
      }
      for (const detail of seatDecision.onCredits ?? []) {
        getLog().warn(
          {
            workflowName: laneName,
            workflowRunId: workflowRun.id,
            lane: laneName,
            detail,
            cutoffPercent: cutoff.percent,
          },
          'workflow.seat_usage_on_credits'
        );
      }
      if (!seatDecision.refused) {
        for (const degraded of seatDecision.degradedSeats ?? []) {
          getLog().warn(
            {
              workflowName: laneName,
              workflowRunId: workflowRun.id,
              lane: laneName,
              seat: degraded.seat,
              window: degraded.window,
              usedPercent: degraded.usedPercent,
              cutoffPercent: degraded.cutoffPercent,
              nodeIds: degraded.nodeIds,
              failoverProviders: degraded.failoverProviders,
            },
            'workflow.seat_usage_node_degraded'
          );
        }
        const routes = new Map<string, { fromProvider: string; toProvider: string }>();
        for (const degraded of seatDecision.degradedSeats ?? []) {
          for (const route of degraded.routes ?? []) routes.set(route.nodeId, route);
        }
        if (routes.size > 0) {
          const nodeOverrides: Record<string, { provider?: string; model?: string }> = {
            ...(modelOverride?.nodes ?? {}),
          };
          // failover_model and failover_agent belong to the declared failover route; when a
          // different provider was selected, keep the original persona and fall back to the
          // target provider's configured assistant model. The per-node override carries the
          // selected model so resolveModelForNode (override wins) dispatches it.
          // A NON-review node rerouted to claude with neither set gets
          // DEFAULT_CLAUDE_FAILOVER_MODEL, so a model-less persona cannot throw
          // "must declare a 'model:'" (run 8849e767). A review node never reaches
          // claude here (D0; selectSeatNodeFailover drops it) -- asserted below.
          const rerouteBinding = (
            node: (typeof executableWorkflow.nodes)[number],
            toProvider: string
          ): { model: string | undefined; agent: string | undefined } => {
            const declared = node as {
              failover_provider?: string;
              failover_model?: string;
              failover_agent?: string;
            };
            const declaredProvider =
              declared.failover_provider ?? executableWorkflow.failover_provider;
            const onDeclaredRoute = toProvider === declaredProvider;
            const declaredModel = onDeclaredRoute
              ? (declared.failover_model ?? executableWorkflow.failover_model)
              : undefined;
            if (toProvider === 'claude' && isReviewNode(node)) {
              throw new InfrastructureClassBlock(
                `${REVIEW_FAILOVER_CLAUDE_REFUSED_D0}: review node '${node.id}' was routed to claude; ` +
                  'board decision D0 (M-20261021c) bars review seats from falling back to Claude.'
              );
            }
            const claudeDefault =
              toProvider === 'claude' ? DEFAULT_CLAUDE_FAILOVER_MODEL : undefined;
            return {
              model: declaredModel ?? assistantModels[toProvider] ?? claudeDefault,
              agent: onDeclaredRoute ? declared.failover_agent : undefined,
            };
          };
          for (const node of executableWorkflow.nodes) {
            const route = routes.get(node.id);
            if (!route) continue;
            const { model } = rerouteBinding(node, route.toProvider);
            nodeOverrides[node.id] = model
              ? { provider: route.toProvider, model }
              : { provider: route.toProvider };
          }
          dispatchModelOverride = { ...(modelOverride ?? {}), nodes: nodeOverrides };
          dispatchWorkflow = {
            ...executableWorkflow,
            nodes: executableWorkflow.nodes.map(node => {
              const route = routes.get(node.id);
              if (!route) return node;
              const { model, agent } = rerouteBinding(node, route.toProvider);
              return buildSeatRerouteNode(node, route.toProvider, model, agent);
            }),
          };
          for (const [nodeId, route] of routes) {
            await deps.store
              .createWorkflowEvent({
                workflow_run_id: workflowRun.id,
                event_type: 'node_failover',
                step_name: nodeId,
                data: {
                  node_id: nodeId,
                  from_provider: route.fromProvider,
                  to_provider: route.toProvider,
                  reason_code: 'seat_over_cutoff',
                },
              })
              .catch((err: Error) => {
                getLog().error(
                  { err, workflowRunId: workflowRun.id, eventType: 'node_failover' },
                  'workflow_event_persist_failed'
                );
              });
          }
        }
      }
      if (seatDecision.refused) {
        const role = seatDecision.role ?? 'lane';
        // D0 (WO-HARNESS-PERSONA-MODEL-DECLARED-01): a review node with no non-Claude
        // route names the reason and the node, so the refusal is not read as a cutoff.
        const d0 =
          seatDecision.reason !== undefined
            ? `:reason=${seatDecision.reason}:node=${seatDecision.reviewNodeId ?? ''}`
            : '';
        const detail = `seat_usage_refused:${seatDecision.seat}:${seatDecision.window}:${seatDecision.usedPercent}:${seatDecision.cutoffPercent}:lane=${laneName}:role=${role}${d0}`;
        getLog().warn(
          {
            workflowName: executableWorkflow.name,
            workflowRunId,
            seat: seatDecision.seat,
            window: seatDecision.window,
            usedPercent: seatDecision.usedPercent,
            cutoffPercent: seatDecision.cutoffPercent,
            lane: laneName,
            role,
            ...(seatDecision.reason !== undefined
              ? { reason: seatDecision.reason, reviewNodeId: seatDecision.reviewNodeId }
              : {}),
          },
          'workflow.seat_usage_refused'
        );
        await deps.store
          .createWorkflowEvent({
            workflow_run_id: workflowRunId,
            event_type: 'dag_workflow_failed',
            data: {
              reason: 'seat_usage_refused',
              detail,
              lane: laneName,
              role,
              ...(seatDecision.reason !== undefined
                ? { reason_code: seatDecision.reason, review_node_id: seatDecision.reviewNodeId }
                : {}),
            },
          })
          .catch((err: Error) => {
            getLog().error(
              { err, workflowRunId, eventType: 'dag_workflow_failed' },
              'workflow_event_persist_failed'
            );
          });
        await failWorkflowRunWithTeardown(deps, workflowRun, detail);
        await sendCriticalMessage(
          platform,
          conversationId,
          `Workflow refused: seat ${seatDecision.seat} at ${String(seatDecision.usedPercent)}% of ${seatDecision.window} (cutoff ${String(seatDecision.cutoffPercent)}%)`
        );
        return { success: false, workflowRunId, error: detail };
      }
    }

    getLog().info(
      {
        workflowName: executableWorkflow.name,
        workflowRunId,
        hasIssueContext: !!issueContext,
        issueContextLength: issueContext?.length ?? 0,
      },
      'workflow_starting'
    );
    await logWorkflowStart(logDir, workflowRunId, executableWorkflow.name, userMessage);

    // Register run with emitter and emit workflow_started
    const emitter = getWorkflowEventEmitter();
    emitter.registerRun(workflowRunId, conversationId);

    emitter.emit({
      type: 'workflow_started',
      runId: workflowRunId,
      workflowName: executableWorkflow.name,
      conversationId: conversationDbId,
    });

    // Fire-and-forget anonymous usage telemetry. No PII: only workflow name +
    // description (authored by the user in their YAML) + platform + version.
    // Opt out via ARCHON_TELEMETRY_DISABLED=1 or DO_NOT_TRACK=1.
    captureWorkflowInvoked({
      workflowName: executableWorkflow.name,
      workflowDescription: executableWorkflow.description,
      platform: platform.getPlatformType(),
      archonVersion: BUNDLED_VERSION,
    });
    deps.store
      .createWorkflowEvent({
        workflow_run_id: workflowRunId,
        event_type: 'workflow_started',
        data: { workflowName: executableWorkflow.name },
      })
      .catch((err: Error) => {
        getLog().error(
          { err, workflowRunId, eventType: 'workflow_started' },
          'workflow_event_persist_failed'
        );
      });

    // Set status to running now that execution has started (skip for resumed runs -- already running)
    if (!dagPriorCompletedNodes) {
      try {
        await deps.store.updateWorkflowRun(workflowRunId, { status: 'running' });
      } catch (dbError) {
        getLog().error(
          { err: dbError as Error, workflowRunId },
          'db_workflow_status_update_failed'
        );
        await sendCriticalMessage(
          platform,
          conversationId,
          'Workflow blocked: Unable to update status. Please try again.'
        );
        return { success: false, error: 'Database error setting workflow to running' };
      }
    }

    // Context for error logging
    const workflowContext: SendMessageContext = {
      workflowId: workflowRunId,
    };

    // Build startup message
    let startupMessage = '';

    // Add isolation context to startup message
    if (isolationContext) {
      const { isPrReview, prSha, prBranch, branchName } = isolationContext;

      if (isPrReview && prSha && prBranch) {
        startupMessage += `Reviewing PR at commit \`${prSha.substring(0, 7)}\` (branch: \`${prBranch}\`)\n\n`;
      } else if (branchName) {
        const repoName = cwd.split(/[/\\]/).pop() || 'repository';
        await sendCriticalMessage(
          platform,
          conversationId,
          ` ${repoName} @ \`${branchName}\``,
          workflowContext,
          2,
          { category: 'isolation_context', segment: 'new' }
        );
      } else {
        getLog().warn(
          {
            workflowId: workflowRunId,
            hasFields: {
              isPrReview: !!isPrReview,
              prSha: !!prSha,
              prBranch: !!prBranch,
              branchName: !!branchName,
            },
          },
          'isolation_context_incomplete'
        );
      }
    }

    // Add workflow start message (step details omitted from text notification)
    // Strip routing metadata from description (Use when:, Handles:, NOT for:, Capability:, Triggers:)
    const cleanDescription = (executableWorkflow.description ?? '')
      .split('\n')
      .filter(
        line =>
          !/^\s*(Use when|Handles|NOT for|Capability|Triggers)[:\s]/i.test(line) && line.trim()
      )
      .join('\n')
      .trim();
    const descriptionText = cleanDescription || executableWorkflow.name;
    startupMessage += ` **Starting workflow**: \`${executableWorkflow.name}\`\n\n> ${descriptionText}`;

    // Send consolidated message - use critical send with limited retries (1 retry max)
    // to avoid blocking workflow execution while still catching transient failures
    const startupSent = await sendCriticalMessage(
      platform,
      conversationId,
      startupMessage,
      workflowContext,
      2, // maxRetries=2 means 2 total attempts (1 initial + 1 retry), 1s max delay
      { category: 'workflow_status', segment: 'new' }
    );
    if (!startupSent) {
      getLog().error(
        { workflowId: workflowRunId, conversationId },
        'startup_message_delivery_failed'
      );
      // Continue anyway - workflow is already recorded in database
    }

    // N6 (WO-HARNESS-REPAIR-HOLDER-TEARDOWN-01): a repair run waits until the
    // holder's completed_at + 600 s before checkout-repair-target can start.
    const repairWaitRun = workflowRun;
    const repairNotBefore = await computeRepairNotBefore({
      spec: identitySpec,
      cwd,
      listWorktrees: async dir =>
        (await execFileAsync('git', ['worktree', 'list', '--porcelain'], { cwd: dir })).stdout,
      listRuns: async path =>
        deps.store.listWorkflowRunsByWorkingPath
          ? deps.store.listWorkflowRunsByWorkingPath(path)
          : [],
      record: async notBefore => {
        await deps.store.updateWorkflowRun(repairWaitRun.id, {
          metadata: { repair_not_before: notBefore },
        });
      },
    }).catch((error: unknown) => {
      getLog().warn(
        { err: error as Error, workflowRunId: repairWaitRun.id },
        'workflow.repair_not_before_failed'
      );
      return null;
    });
    if (repairNotBefore && repairNotBefore.waitMs > 0) {
      getLog().info(
        { workflowRunId: workflowRun.id, ...repairNotBefore },
        'workflow.repair_not_before_waited'
      );
      const afterWait = await deps.store.getWorkflowRunStatus(workflowRun.id).catch(() => null);
      if (afterWait !== null && afterWait !== 'running') {
        return {
          success: false,
          workflowRunId: workflowRun.id,
          error: `Run left running state (${afterWait}) during repair_not_before wait`,
        };
      }
    }

    // Execute the DAG workflow
    const dagSummary = await executeDagWorkflow(
      deps,
      platform,
      conversationId,
      cwd,
      dispatchWorkflow,
      workflowRun,
      writtenProvider,
      resolvedModel,
      artifactsDir,
      logDir,
      baseBranch,
      docsDir,
      config,
      configuredCommandFolder,
      issueContext,
      dagPriorCompletedNodes,
      dispatchModelOverride
    );

    // executeDagWorkflow throws on fatal errors; check DB status for result
    const finalStatus = await deps.store.getWorkflowRun(workflowRunId);
    if (finalStatus?.status === 'completed') {
      return { success: true, workflowRunId, summary: dagSummary };
    } else if (finalStatus?.status === 'paused') {
      return { success: true, paused: true, workflowRunId };
    } else {
      return {
        success: false,
        workflowRunId,
        error: 'Workflow did not complete successfully',
      };
    }
  } catch (error) {
    // Top-level error handler: ensure workflow is marked as failed
    const err = error as Error;
    getLog().error(
      { err, workflowName: workflow.name, workflowId: workflowRunId },
      'workflow_execution_unhandled_error'
    );

    // Record failure in database (non-blocking - log but don't re-throw on DB error)
    try {
      await failWorkflowRunWithTeardown(deps, workflowRun, err.message);
    } catch (dbError) {
      getLog().error(
        { err: dbError as Error, workflowId: workflowRunId, originalError: err.message },
        'db_record_failure_failed'
      );
    }

    // Log to file (separate from database - non-blocking)
    try {
      await logWorkflowError(logDir, workflowRunId, err.message);
    } catch (logError) {
      getLog().error(
        { err: logError as Error, workflowId: workflowRunId },
        'workflow_error_log_write_failed'
      );
    }

    // Emit workflow_failed event
    const emitter = getWorkflowEventEmitter();
    emitter.emit({
      type: 'workflow_failed',
      runId: workflowRunId,
      workflowName: workflow.name,
      error: err.message,
    });
    deps.store
      .createWorkflowEvent({
        workflow_run_id: workflowRunId,
        event_type: 'workflow_failed',
        data: { error: err.message },
      })
      .catch((err: Error) => {
        getLog().error(
          { err, workflowRunId, eventType: 'workflow_failed' },
          'workflow_event_persist_failed'
        );
      });
    emitter.unregisterRun(workflowRunId);

    // Notify user about the failure
    const delivered = await sendCriticalMessage(
      platform,
      conversationId,
      `[ ] **Workflow failed**: ${err.message}`
    );
    if (!delivered) {
      getLog().error(
        { workflowId: workflowRunId, originalError: err.message },
        'user_failure_notification_failed'
      );
    }
    // Return failure result instead of re-throwing
    return { success: false, workflowRunId, error: err.message };
  } finally {
    // Defensive backstop: if the workflow run is still 'running' after all
    // normal and exceptional code paths, flip it to 'failed' to prevent zombie
    // accumulation. Guards against any future code path that exits without
    // calling failWorkflowRun (e.g. a generator cleanup that exits without
    // throwing). Only fires when the process stays alive long enough to run
    // this finally -- see #1561 for the originating zombie-state incident.
    if (workflowRun) {
      const runId = workflowRunId;
      const backstopStatus = await deps.store.getWorkflowRunStatus(runId).catch(() => null);
      if (backstopStatus === 'running') {
        getLog().warn({ workflowRunId: runId }, 'executor.backstop_triggered');
        await failWorkflowRunWithTeardown(
          deps,
          workflowRun,
          runLeaseLostMessage(runId) ?? 'Workflow exited without finalizing -- see logs'
        ).catch((err: unknown) => {
          getLog().error({ err, workflowRunId: runId }, 'executor.backstop_fail_failed');
        });
      }
    }
  }
}
