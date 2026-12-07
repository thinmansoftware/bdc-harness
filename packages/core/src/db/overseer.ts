import { createHash, randomUUID } from 'crypto';
import { createLogger } from '@archon/paths';
import { getDatabase } from './connection';
import { createAuthenticatedMessage, normalizeDispatchSubjectKey } from './dispatch';
import { PR_REVIEW_LOG_RECIPIENT } from './dispatch-routing';

const log = createLogger('db/overseer');

/**
 * Run-id prefix for discovery-sourced PR verdicts (hand-opened spec/diary PRs).
 *
 * This MUST stay byte-for-byte in sync with PR_DISCOVERY_RUN_ID_PREFIX in
 * packages/overseer/src/merge-candidate-discovery.ts, which is the canonical
 * owner that mints these run ids and the value the merge-execution bridge parses
 * PR identity back out of. It is re-declared here rather than imported because
 * @archon/overseer depends on @archon/core (overseer/src/service.ts imports
 * claimOverseerVerdict from this module); importing the constant back would be a
 * circular workspace dependency and a layering inversion (core is the
 * foundational layer). The value is a fixed contract
 * (WO-HARNESS-DISCOVERY-VERDICT-RECORD-01 "keep the prefix"); any divergence
 * would break the discovery -> verdict -> bridge round-trip and be caught there.
 */
const DISCOVERY_RUN_ID_PREFIX = 'pr-discovery:';

export interface OverseerWatchRun {
  id: string;
  woId: string;
  /**
   * Repo identity as recorded by the run itself. OPTIONAL and frequently absent:
   * the engine writes only telemetry into run metadata, so most runs carry no repo
   * at all. Undefined means unknown -- never substitute a default, or the PR lookup
   * silently searches the wrong repository.
   */
  repo?: string;
  owner?: string;
  status: string;
  headBranch?: string;
  /**
   * Engine-written worktree path for this run. Trustworthy provenance anchor:
   * agents author `metadata` (including headBranch), but not this column.
   */
  workingPath?: string;
  metadata: Record<string, unknown>;
}

export interface OverseerWorkflowEventRow {
  id: string;
  workflow_run_id: string;
  event_type: string;
  step_name: string | null;
  data: Record<string, unknown>;
  created_at: string;
}

export interface OverseerAction {
  id: string;
  run_id: string;
  wo_id: string;
  class: string;
  action: string;
  result: string;
  created_at: string;
}

interface WorkflowRunRow {
  id: string;
  status: string;
  metadata: unknown;
  user_message: string;
  // Engine-written (see workflows.ts createRun). Unlike `metadata`, an agent cannot
  // author this -- which is why merge provenance binds to it and not to metadata.
  working_path: string | null;
  // Engine-written FK to remote_agent_codebases, set on every insert from the
  // resolved codebase binding (--project / prefix / target_repo). Joined to its
  // codebase name below because it is the AUTHORITATIVE repo identity: metadata
  // is agent-authorable and, in practice, never carries a repo key at all.
  codebase_name: string | null;
}

interface WorkflowEventRow {
  id: string;
  workflow_run_id: string;
  event_type: string;
  step_name: string | null;
  data: unknown;
  created_at: string | Date;
}

function parseObject(value: unknown): Record<string, unknown> {
  if (value && typeof value === 'object' && !Array.isArray(value))
    return value as Record<string, unknown>;
  if (typeof value !== 'string') return {};
  try {
    const parsed = JSON.parse(value) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch (err) {
    log.warn(
      {
        err: err as Error,
        valueType: typeof value,
        valuePreview: typeof value === 'string' ? value.slice(0, 100) : String(value),
      },
      'db.metadata_parse_failed'
    );
    return {};
  }
}

function stringField(metadata: Record<string, unknown>, keys: string[]): string | undefined {
  for (const key of keys) {
    const value = metadata[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return undefined;
}

function parseWoId(metadata: Record<string, unknown>, userMessage: string): string {
  return (
    stringField(metadata, ['woId', 'wo_id', 'WO_ID']) ??
    /\bWO-[A-Z0-9-]+\b/.exec(userMessage)?.[0] ??
    'unknown'
  );
}

/**
 * Read the run's repo identity, or report that it has none.
 *
 * This used to default to `bluedevilcollectibles/bdc-harness` whenever metadata was
 * silent -- which is the common case, not the rare one (zero of 563 live terminal runs
 * carried a repo key on 2026-07-28). A run against any other repo was therefore looked
 * up in the WRONG repo, and the resulting "no PR" was indistinguishable from a true
 * negative. Unknown identity is now unknown.
 *
 * A bare (slashless) value is still treated as a repo under the BDC org, which is the
 * one place a default is safe: the value was explicitly written by the run.
 */
function parseRepoIdentifier(target: string | undefined): { owner?: string; repo?: string } {
  const value = target?.trim();
  if (!value) return {};
  if (!value.includes('/')) return { owner: 'bluedevilcollectibles', repo: value };
  const [owner, repo] = value.split('/').slice(-2);
  if (!owner || !repo) return {};
  return { owner, repo };
}

/**
 * Resolve repo identity, preferring the engine-written codebase FK over
 * agent-authorable metadata.
 *
 * Anchor: 2026-08-25 E2E merge canary (bdc-harness PR #705). Every terminal run
 * resolved to `unresolvableEvidence` in judgePullRequest -- which hard-requires
 * owner+repo -- so Overseer's PR lookup never ran, and the Merge Manager's
 * heartbeat reported eligible:0 on a PR that was CLEAN, APPROVED and MERGEABLE.
 * The cause was not missing identity: the canary's own run row carried
 * codebase_id -> 'thinmansoftware/bdc-harness' correctly the whole time. This
 * query simply never selected it, and fell back to a metadata key that (per the
 * note above) no run has ever written.
 */
function parseRepo(
  metadata: Record<string, unknown>,
  codebaseName: string | null
): { owner?: string; repo?: string } {
  const fromCodebase = parseRepoIdentifier(codebaseName ?? undefined);
  if (fromCodebase.owner && fromCodebase.repo) return fromCodebase;
  return parseRepoIdentifier(
    stringField(metadata, ['targetRepo', 'target_repo', 'repository', 'repo'])
  );
}

function normalizeRun(row: WorkflowRunRow): OverseerWatchRun {
  const metadata = parseObject(row.metadata);
  const repo = parseRepo(metadata, row.codebase_name ?? null);
  return {
    id: row.id,
    woId: parseWoId(metadata, row.user_message),
    owner: repo.owner,
    repo: repo.repo,
    status: row.status,
    headBranch: stringField(metadata, ['headBranch', 'head_branch', 'branch']),
    workingPath: row.working_path ?? undefined,
    metadata,
  };
}

function normalizeEvent(row: WorkflowEventRow): OverseerWorkflowEventRow {
  return {
    id: row.id,
    workflow_run_id: row.workflow_run_id,
    event_type: row.event_type,
    step_name: row.step_name,
    data: parseObject(row.data),
    created_at:
      row.created_at instanceof Date
        ? row.created_at.toISOString()
        : /^\d{4}-\d{2}-\d{2} /.test(row.created_at)
          ? row.created_at.replace(' ', 'T') + 'Z'
          : row.created_at,
  };
}

/**
 * Unconditional terminal overseer_actions. Any one of these retires a run from
 * the watch window: the merge finished, the PR was closed, an escalation was
 * posted or refused, or the tier map refused the proposal.
 *
 * comment_findings is not in this list. It excludes a run only when that run
 * lacks an unactioned observe or healthy verdict whose proposed_action is still
 * none, verdict_write, or comment_findings. The exception keeps a run-derived
 * PR reachable after the first judgment comments while checks are still pending.
 * Once that verdict is promoted to flag_merge_ready, the exception no longer
 * matches and the comment retires the run. verdict_write, merge_denied, and
 * other non-terminal actions stay non-terminal for every verdict.
 *
 * Anchor: 2026-08-25 E2E merge canary (WO-HARNESS-E2E-MERGE-CANARY-01,
 * bdc-harness PR #705). The judge wrote a provisional `verdict_write` before
 * CI had finished; the old `NOT EXISTS (... any row ...)` predicate excluded
 * the run forever, so it never got picked up again even after CI went green
 * and the PR was approved. The Merge Manager's own heartbeat stayed
 * eligible:0 for 30+ minutes on a fully mergeable PR.
 */
const UNCONDITIONAL_TERMINAL_OVERSEER_ACTIONS = [
  'merged', // merge manager executed -- permanently done
  'watch_closed', // judged with a resolved lookup and nothing actionable -- done
  'escalate_with_evidence', // escalation posted once -- human owns it now
  'escalation_denied',
  'tier_refused',
  'recovery_closed',
] as const;

export async function listRunsForOverseerWatch(
  includeRecovery = false
): Promise<OverseerWatchRun[]> {
  const placeholders = UNCONDITIONAL_TERMINAL_OVERSEER_ACTIONS.map(() => '?').join(', ');
  const result = await getDatabase().query<WorkflowRunRow>(
    `SELECT r.id, r.status, r.metadata, r.user_message, r.working_path,
            c.name AS codebase_name
     FROM remote_agent_workflow_runs r
     LEFT JOIN remote_agent_codebases c ON c.id = r.codebase_id
     WHERE (
       (r.status IN ('completed', 'failed', 'escalated', 'cancelled')
        AND NOT EXISTS (
          SELECT 1 FROM overseer_actions oa
          WHERE oa.run_id = r.id AND oa.action IN (${placeholders})
        ))
       OR (? = 1 AND NOT EXISTS (
         SELECT 1 FROM overseer_actions oa
         WHERE oa.run_id = r.id AND oa.action = 'recovery_closed'
       ) AND (
         r.status IN ('running', 'interrupted')
         OR EXISTS (
           SELECT 1 FROM overseer_actions oa
           WHERE oa.run_id = r.id AND oa.action = 'recovery_case'
         )
       ))
     )
       -- Synthetic discovery-PR parent rows (workflow_name = 'pr-discovery') are
       -- not real work: excluding them keeps the watch loop from re-judging a
       -- hand-opened PR that already has its own verdict recorded directly.
       AND r.workflow_name != 'pr-discovery'
       -- comment_findings retires the run only when no safe unactioned
       -- observe/healthy verdict is still waiting for green evidence.
       AND NOT (
         NOT EXISTS (
           SELECT 1 FROM overseer_actions rc
           WHERE rc.run_id = r.id AND rc.action = 'recovery_case'
         )
         AND EXISTS (
           SELECT 1 FROM overseer_actions cf
           WHERE cf.run_id = r.id
             AND cf.action = 'comment_findings'
         )
         AND NOT EXISTS (
           SELECT 1 FROM overseer_verdicts v
           WHERE v.run_id = r.id
             AND v.verdict IN ('observe', 'healthy')
             AND v.proposed_action IN ('none', 'verdict_write', 'comment_findings')
             AND v.actioned_at IS NULL
         )
       )
     ORDER BY COALESCE(r.completed_at, r.last_activity_at, r.started_at) ASC`,
    [...UNCONDITIONAL_TERMINAL_OVERSEER_ACTIONS, includeRecovery ? 1 : 0]
  );
  return result.rows.map(normalizeRun);
}

/** One immutable record per run and recovery stage, shared by all watch processes. */
export async function recordOverseerRecoveryStage(
  runId: string,
  woId: string,
  stage: 'observed' | 'case' | 'request' | 'result' | 'handoff' | 'closed',
  value: string
): Promise<string> {
  const db = getDatabase();
  const digest = createHash('sha256').update(`overseer-recovery:${stage}:${runId}`).digest('hex');
  const id = `${digest.slice(0, 8)}-${digest.slice(8, 12)}-${digest.slice(12, 16)}-${digest.slice(16, 20)}-${digest.slice(20, 32)}`;
  return db.withTransaction(async query => {
    await query(
      `INSERT INTO overseer_actions (id, run_id, wo_id, class, action, result)
       VALUES ($1, $2, $3, 'recovery', $4, $5)
       ON CONFLICT (id) DO NOTHING`,
      [id, runId, woId, `recovery_${stage}`, value]
    );
    const result = await query<{ result: string }>(
      'SELECT result FROM overseer_actions WHERE id = $1 AND run_id = $2',
      [id, runId]
    );
    if (!result.rows[0]) throw new Error('recovery_stage_unreadable');
    return result.rows[0].result;
  });
}

export async function getOverseerRecoveryStages(runId: string): Promise<Record<string, string>> {
  const result = await getDatabase().query<{ action: string; result: string }>(
    `SELECT action, result FROM overseer_actions WHERE run_id = $1
     AND action IN ('recovery_observed', 'recovery_case', 'recovery_handoff', 'recovery_closed')`,
    [runId]
  );
  return Object.fromEntries(result.rows.map(row => [row.action, row.result]));
}

export async function getOverseerWatchRunById(runId: string): Promise<OverseerWatchRun | null> {
  // Same codebase JOIN as listRunsForOverseerWatch. Without it codebase_name is
  // never selected, parseRepo falls back to metadata (which no run writes), and
  // the merge-execution bridge skips every run-backed verdict as
  // run_context_unresolvable (bdc-harness #846: 141 skipped, 0 merged).
  const result = await getDatabase().query<WorkflowRunRow>(
    `SELECT r.id, r.status, r.metadata, r.user_message, r.working_path,
            c.name AS codebase_name
     FROM remote_agent_workflow_runs r
     LEFT JOIN remote_agent_codebases c ON c.id = r.codebase_id
     WHERE r.id = $1`,
    [runId]
  );
  return result.rows[0] ? normalizeRun(result.rows[0]) : null;
}

/**
 * The user_message of one workflow run (null when the run does not exist). The work order of a run
 * lives on a `WO_ID=<id>` line of this message; callers parse it with `userMessageWoId`
 * (WO-HARNESS-SIBLING-WO-PR-HOLD-AFTER-MERGE-01).
 */
export async function getWorkflowRunUserMessage(runId: string): Promise<string | null> {
  const result = await getDatabase().query<{ user_message: string | null }>(
    'SELECT user_message FROM remote_agent_workflow_runs WHERE id = $1',
    [runId]
  );
  return result.rows[0]?.user_message ?? null;
}

/**
 * The user_message of every currently ACTIVE workflow run, so the merge bridge
 * can defer merging a PR while a run for the same WO is still executing
 * (bdc-harness #1046). Active statuses match the in-flight set used elsewhere
 * (packages/core/src/db/workflows.ts): pending, running, waiting_provider,
 * paused. Synthetic discovery-PR parent rows (workflow_name = 'pr-discovery')
 * are excluded -- they are not real work and never carry a WO_ID marker.
 */
export async function listActiveRunUserMessages(): Promise<string[]> {
  const result = await getDatabase().query<{ user_message: string | null }>(
    `SELECT user_message
     FROM remote_agent_workflow_runs
     WHERE status IN ('pending', 'running', 'waiting_provider', 'paused')
       AND workflow_name != 'pr-discovery'`
  );
  return result.rows
    .map(row => (typeof row.user_message === 'string' ? row.user_message : ''))
    .filter(message => message.length > 0);
}

/**
 * Raw candidates for "which run opened this pull request" (bdc-harness 5308).
 * A candidate is either a run whose own worktree path ends with the PR head
 * branch (the agent pushed the run's worktree branch), or a run whose
 * open-pr / patch-pr-body node output mentions the PR URL. Exact matching is
 * done by the caller; the LIKE patterns here only narrow the scan.
 */
export interface OriginatingRunCandidateRow {
  id: string;
  status: string;
  started_at: string | Date | null;
  working_path: string | null;
  /** Engine-written codebase name (owner/repo) from the run's codebase FK; null when unlinked. */
  codebase_name: string | null;
  /** Codebase repository_url (an authoritative owner/repo when set). */
  codebase_url: string | null;
  event_data: string | null;
}

export async function listOriginatingRunCandidates(input: {
  owner: string;
  repo: string;
  number: number;
  headRef?: string;
  /**
   * Basename of a run worktree (for example `task-web-worker-1794491823473-n2cbqh`), taken from a
   * salvage branch name `salvage/opus-repair-<basename>-<pid>`. A salvage fallback PR is pushed from
   * the run's worktree under that branch, so neither the branch-ends-the-path match nor the
   * open-pr node output names it (WO-HARNESS-SIBLING-WO-PR-HOLD-AFTER-MERGE-01). Optional: absent
   * keeps the query exactly as before.
   */
  salvageWorktree?: string;
}): Promise<OriginatingRunCandidateRow[]> {
  const db = getDatabase();
  const rows: OriginatingRunCandidateRow[] = [];
  const headRef = (input.headRef ?? '').trim();
  const salvageWorktree = (input.salvageWorktree ?? '').trim();
  if (salvageWorktree) {
    const bySalvage = await db.query<OriginatingRunCandidateRow>(
      `SELECT r.id AS id, r.status AS status, r.started_at AS started_at,
              r.working_path AS working_path, c.name AS codebase_name,
              c.repository_url AS codebase_url, NULL AS event_data
       FROM remote_agent_workflow_runs r
       LEFT JOIN remote_agent_codebases c ON c.id = r.codebase_id
       WHERE r.workflow_name != 'pr-discovery'
         AND replace(r.working_path, $2, '/') LIKE $1`,
      [`%/${salvageWorktree}`, String.fromCharCode(92)]
    );
    rows.push(...bySalvage.rows);
  }
  if (headRef) {
    const byBranch = await db.query<OriginatingRunCandidateRow>(
      `SELECT r.id AS id, r.status AS status, r.started_at AS started_at,
              r.working_path AS working_path, c.name AS codebase_name,
              c.repository_url AS codebase_url, NULL AS event_data
       FROM remote_agent_workflow_runs r
       LEFT JOIN remote_agent_codebases c ON c.id = r.codebase_id
       WHERE r.workflow_name != 'pr-discovery'
         AND replace(r.working_path, $2, '/') LIKE $1`,
      // a Windows worktree path uses backslashes: normalise them in SQL before matching
      [`%/${headRef}`, String.fromCharCode(92)]
    );
    rows.push(...byBranch.rows);
  }
  const byUrl = await db.query<OriginatingRunCandidateRow>(
    `SELECT r.id AS id, r.status AS status, r.started_at AS started_at,
            r.working_path AS working_path, c.name AS codebase_name,
            c.repository_url AS codebase_url, CAST(e.data AS TEXT) AS event_data
     FROM remote_agent_workflow_events e
     JOIN remote_agent_workflow_runs r ON r.id = e.workflow_run_id
     LEFT JOIN remote_agent_codebases c ON c.id = r.codebase_id
     WHERE e.event_type = 'node_completed'
       AND e.step_name IN ('open-pr-if-needed', 'patch-pr-body')
       AND r.workflow_name != 'pr-discovery'
       AND CAST(e.data AS TEXT) LIKE $1`,
    [`%${input.owner}/${input.repo}/pull/${input.number}%`]
  );
  rows.push(...byUrl.rows);
  return rows;
}

interface OverseerEffectTimestampRow {
  last_effect_at: string | null;
}

interface OverseerPendingCountRow {
  pending_count: number | string;
}

export async function getOverseerLastActionAt(): Promise<string | null> {
  const result = await getDatabase().query<OverseerEffectTimestampRow>(
    'SELECT MAX(created_at) AS last_effect_at FROM overseer_actions'
  );
  return result.rows[0]?.last_effect_at ?? null;
}

export async function getOverseerLastVerdictAt(): Promise<string | null> {
  const result = await getDatabase().query<OverseerEffectTimestampRow>(
    'SELECT MAX(created_at) AS last_effect_at FROM overseer_verdicts'
  );
  return result.rows[0]?.last_effect_at ?? null;
}

export async function countRunsPendingOverseerJudgment(): Promise<number> {
  const result = await getDatabase().query<OverseerPendingCountRow>(
    `SELECT COUNT(*) AS pending_count
     FROM remote_agent_workflow_runs
     WHERE status IN ('completed', 'failed', 'escalated', 'cancelled')
       -- Exclude synthetic discovery-PR parent rows so backlog metrics are not
       -- inflated forever (they never receive an overseer_actions row this path).
       AND workflow_name != 'pr-discovery'
       AND NOT EXISTS (
         SELECT 1 FROM overseer_actions oa WHERE oa.run_id = remote_agent_workflow_runs.id
       )`
  );
  return Number(result.rows[0]?.pending_count ?? 0);
}

export async function listRunEventsForOverseer(runId: string): Promise<OverseerWorkflowEventRow[]> {
  const result = await getDatabase().query<WorkflowEventRow>(
    `SELECT id, workflow_run_id, event_type, step_name, data, created_at
     FROM remote_agent_workflow_events
     WHERE workflow_run_id = $1
     ORDER BY created_at ASC, id ASC`,
    [runId]
  );
  return result.rows.map(normalizeEvent);
}

export async function insertOverseerAction(record: {
  runId: string;
  woId: string;
  class: string;
  action: string;
  result: string;
}): Promise<OverseerAction> {
  const db = getDatabase();
  const id = randomUUID();
  const inserted = await db.query<OverseerAction>(
    `INSERT INTO overseer_actions (id, run_id, wo_id, class, action, result)
     VALUES ($1, $2, $3, $4, $5, $6)
     RETURNING *`,
    [id, record.runId, record.woId, record.class, record.action, record.result]
  );
  const row = inserted.rows[0];
  if (!row) throw new Error('Failed to insert overseer action');
  return row;
}

export async function getOverseerActionsForRun(runId: string): Promise<OverseerAction[]> {
  const result = await getDatabase().query<OverseerAction>(
    'SELECT * FROM overseer_actions WHERE run_id = $1 ORDER BY created_at ASC',
    [runId]
  );
  return [...result.rows];
}

/**
 * Judge-first verdict store (Motion M-99). Lifecycle statuses on a row:
 * 'claimed' (model call in flight), 'verdict' (semantic verdict stored), or one
 * of the retryable health-alarm states. Health states are operational alarms,
 * never semantic verdicts (binding term 2).
 */
export const OVERSEER_VERDICT_RETRYABLE_STATUSES = [
  'judge_unavailable',
  'judge_invalid_output',
  'evidence_unavailable',
] as const;

export interface OverseerVerdictRow {
  id: string;
  run_id: string;
  wo_id: string;
  head_sha: string;
  evidence_digest: string;
  status: string;
  verdict: string | null;
  confidence: number | null;
  model: string | null;
  model_rung: number | null;
  proposed_action: string | null;
  proposed_tier: number | null;
  required_tier: number | null;
  effective_tier: number | null;
  hint_action: string | null;
  hint_error_class: string | null;
  reason: string | null;
  evidence: string | null;
  retry_count: number;
  created_at: string;
  updated_at: string;
  actioned_at: string | null;
  mutation_sent: boolean | number | null;
  action_reason: string | null;
  merge_sha: string | null;
  pr_url: string | null;
  merge_attempts: number;
  merge_not_before: string | null;
  merge_last_transient_reason: string | null;
  merge_hold_release_id?: string | null;
}

const HOLD_RELEASE_PREFIX = 'overseer:merge-hold-release:';

export interface MergeHoldReleaseSubject {
  owner: string;
  repo: string;
  prNumber: number;
  headSha: string;
}

// GitHub exposes one-second timestamps in both the delivery and the timeline.
// The common key dedupes those two sources; the end of that second is the
// latest possible event time when comparing with a millisecond DB timestamp.
export async function recordMergeHoldRelease(
  input: MergeHoldReleaseSubject & { removedAt: string; source: 'webhook' | 'discovery' }
): Promise<string | null> {
  const observed = Date.parse(input.removedAt);
  if (
    !Number.isSafeInteger(input.prNumber) ||
    input.prNumber < 1 ||
    !/^[a-f0-9]{40}$/i.test(input.headSha) ||
    !Number.isFinite(observed) ||
    observed > Date.now()
  )
    return null;
  let subjectKey: string;
  try {
    subjectKey = normalizeDispatchSubjectKey(`gh:${input.owner}/${input.repo}#${input.prNumber}`);
  } catch {
    return null;
  }
  const second = Math.floor(observed / 1000) * 1000;
  const removedAt = new Date(second).toISOString();
  const subject = HOLD_RELEASE_PREFIX + subjectKey.slice(3) + '@' + input.headSha.toLowerCase();
  const message = await createAuthenticatedMessage(
    { kind: 'system', sender: 'overseer' },
    {
      subject_key: subjectKey,
      repeat_reason: 'merge_hold_removed',
      correlation_id: subject,
      idempotency_key: subject + ':' + removedAt,
      task_type: 'agent_message',
      recipient: PR_REVIEW_LOG_RECIPIENT,
      not_before: new Date(second + 999).toISOString(),
      body: JSON.stringify({ kind: 'merge_hold_release', ...input, removedAt }),
    }
  );
  return message.id;
}

// Prefer the durable PR URL; older discovery rows carry the same identity in
// their run ID. A verdict with neither identity uses its ordinary due path.
function verdictPrKey(alias: 'v' | 'newer'): string {
  return `CASE
  WHEN LOWER(${alias}.pr_url) LIKE 'https://github.com/%/pull/%'
    THEN REPLACE(SUBSTR(LOWER(${alias}.pr_url), 20), '/pull/', '#')
  WHEN CAST(${alias}.run_id AS TEXT) LIKE 'pr-discovery:%'
    THEN SUBSTR(LOWER(CAST(${alias}.run_id AS TEXT)), 14)
  WHEN LOWER(${alias}.wo_id) LIKE 'gh:%#%'
    THEN SUBSTR(LOWER(${alias}.wo_id), 4)
  ELSE NULL END`;
}
const VERDICT_PR_KEY = verdictPrKey('v');
// Do not let an older pending row wake the same exact head after a newer
// verdict has recorded a final or ambiguous outcome.
const LATEST_EXACT_HEAD_VERDICT = `NOT EXISTS (
  SELECT 1 FROM overseer_verdicts newer
  WHERE LOWER(newer.head_sha) = LOWER(v.head_sha)
    AND (${verdictPrKey('newer')}) = (${VERDICT_PR_KEY})
    AND (newer.created_at > v.created_at OR (newer.created_at = v.created_at AND newer.id > v.id))
)`;
const ELIGIBLE_HOLD_RELEASE = `d.status = 'queued'
  AND d.sender_principal_id = 'system:overseer'
  AND d.recipient = '${PR_REVIEW_LOG_RECIPIENT}'
  AND d.task_type = 'agent_message'
  AND d.subject_key = 'gh:' || (${VERDICT_PR_KEY})
  AND d.correlation_id = '${HOLD_RELEASE_PREFIX}' || (${VERDICT_PR_KEY}) || '@' || LOWER(v.head_sha)
  AND d.not_before >= v.updated_at
  AND ${LATEST_EXACT_HEAD_VERDICT}`;

export async function listUnactionedFlagMergeReadyVerdicts(): Promise<OverseerVerdictRow[]> {
  const now = new Date().toISOString();
  const result = await getDatabase().query<OverseerVerdictRow>(
    `WITH pending AS (
       SELECT v.*, (
         SELECT d.id FROM agent_dispatch_messages d WHERE ${ELIGIBLE_HOLD_RELEASE}
         ORDER BY d.not_before DESC, d.id DESC LIMIT 1
       ) AS merge_hold_release_id
       FROM overseer_verdicts v
       WHERE v.proposed_action = 'flag_merge_ready' AND v.actioned_at IS NULL
     )
     SELECT * FROM pending
     WHERE merge_not_before IS NULL OR merge_not_before <= $1 OR merge_hold_release_id IS NOT NULL
     ORDER BY created_at ASC`,
    [now]
  );
  return [...result.rows];
}

/** Only an already-deferred, pending verdict can spend a recovery timeline read. */
export async function findMergeHoldRecoveryBoundary(
  input: MergeHoldReleaseSubject
): Promise<string | Date | null> {
  const result = await getDatabase().query<{ updated_at: string | Date }>(
    `SELECT v.updated_at FROM overseer_verdicts v
     WHERE v.proposed_action = 'flag_merge_ready' AND v.actioned_at IS NULL
       AND v.merge_not_before > $1 AND LOWER(v.head_sha) = $2
       AND (${VERDICT_PR_KEY}) = $3
       AND ${LATEST_EXACT_HEAD_VERDICT}
       AND NOT EXISTS (SELECT 1 FROM agent_dispatch_messages d WHERE ${ELIGIBLE_HOLD_RELEASE})
     ORDER BY v.updated_at DESC LIMIT 1`,
    [
      new Date().toISOString(),
      input.headSha.toLowerCase(),
      `${input.owner}/${input.repo}#${input.prNumber}`.toLowerCase(),
    ]
  );
  return result.rows[0]?.updated_at ?? null;
}

export async function deferVerdictClaimForMergeExecution(
  verdictId: string,
  reason: string,
  notBefore: string
): Promise<boolean> {
  const result = await getDatabase().query(
    `UPDATE overseer_verdicts
     SET actioned_at = NULL, mutation_sent = NULL, action_reason = NULL,
         merge_attempts = merge_attempts + 1, merge_not_before = $3,
         merge_last_transient_reason = $2, updated_at = $4
     WHERE id = $1 AND actioned_at IS NOT NULL AND action_reason = 'processing'`,
    [verdictId, reason, notBefore, new Date().toISOString()]
  );
  return result.rowCount === 1;
}

export interface RequeueTransientMergeSkipRow {
  id: string;
  pr_url: string | null;
  head_sha: string;
  action_reason: string;
}

export async function requeueTransientMergeSkips(input: {
  dryRun: boolean;
  classify: (reason: string) => 'transient' | 'terminal';
}): Promise<{ matched: number; requeued: number; rows: RequeueTransientMergeSkipRow[] }> {
  const db = getDatabase();
  const candidates = await db.query<RequeueTransientMergeSkipRow>(
    `SELECT id, pr_url, head_sha, action_reason FROM overseer_verdicts
     WHERE proposed_action = 'flag_merge_ready'
       AND actioned_at IS NOT NULL
       AND mutation_sent = false
       AND action_reason <> 'processing'
       AND action_reason NOT LIKE 'transient_exhausted:%'`
  );
  const rows = candidates.rows.filter(row => input.classify(row.action_reason) === 'transient');
  if (input.dryRun) return { matched: rows.length, requeued: 0, rows: [...rows] };

  let requeued = 0;
  for (const row of rows) {
    const result = await db.query(
      `UPDATE overseer_verdicts
       SET actioned_at = NULL, mutation_sent = NULL, action_reason = NULL,
           merge_not_before = NULL, merge_attempts = 0,
           merge_last_transient_reason = $2, updated_at = $3
       WHERE id = $1 AND proposed_action = 'flag_merge_ready'
         AND actioned_at IS NOT NULL AND mutation_sent = false
         AND action_reason = $2 AND action_reason <> 'processing'
         AND action_reason NOT LIKE 'transient_exhausted:%'`,
      [row.id, row.action_reason, new Date().toISOString()]
    );
    requeued += result.rowCount === 1 ? 1 : 0;
  }
  return { matched: rows.length, requeued, rows: [...rows] };
}

export async function countRecentOverseerVerdictMerges(since: string): Promise<number> {
  const result = await getDatabase().query<{ merge_count: number | string }>(
    `SELECT COUNT(*) AS merge_count FROM overseer_verdicts
     WHERE mutation_sent = true AND actioned_at >= $1`,
    [since]
  );
  return Number(result.rows[0]?.merge_count ?? 0);
}

export async function getEarliestOverseerMergeSlotReservation(
  since: string
): Promise<string | null> {
  const result = await getDatabase().query<{ reserved_at: string }>(
    `SELECT reserved_at FROM overseer_merge_slot_reservations
     WHERE reserved_at > $1 AND released_at IS NULL
     ORDER BY reserved_at ASC LIMIT 1`,
    [since]
  );
  return result.rows[0]?.reserved_at ?? null;
}

export async function reserveOverseerMergeSlot(
  verdictId: string,
  since: string,
  limit: number
): Promise<boolean> {
  const db = getDatabase();
  const now = new Date().toISOString();
  return db.withTransaction(async query => {
    const locked = await query('UPDATE overseer_merge_slot_lock SET id = 1 WHERE id = 1');
    if (locked.rowCount !== 1) {
      throw new Error('overseer_merge_slot_lock_missing');
    }
    const occupiedResult = await query<{ occupied: number | string }>(
      `SELECT COUNT(*) AS occupied FROM (
         SELECT verdict_id AS slot_key FROM overseer_merge_slot_reservations
         WHERE reserved_at >= $1 AND released_at IS NULL
         UNION
         SELECT id FROM overseer_verdicts
         WHERE mutation_sent = true AND actioned_at >= $1
       ) slots`,
      [since]
    );
    const occupied = Number(occupiedResult.rows[0]?.occupied ?? 0);
    if (!Number.isFinite(occupied) || occupied >= limit) return false;
    // Revival of a released row succeeds (rowCount 1). An active reservation
    // for the same verdict is a no-op (rowCount 0); the bridge never re-reserves
    // an active slot.
    const inserted = await query(
      `INSERT INTO overseer_merge_slot_reservations (id, verdict_id, reserved_at)
       VALUES ($1, $2, $3)
       ON CONFLICT (verdict_id) DO UPDATE SET
         reserved_at = excluded.reserved_at,
         released_at = NULL
       WHERE overseer_merge_slot_reservations.released_at IS NOT NULL`,
      [randomUUID(), verdictId, now]
    );
    return inserted.rowCount === 1;
  });
}

export async function releaseOverseerMergeSlot(verdictId: string): Promise<void> {
  await getDatabase().query(
    `UPDATE overseer_merge_slot_reservations
     SET released_at = $2
     WHERE verdict_id = $1 AND released_at IS NULL`,
    [verdictId, new Date().toISOString()]
  );
}

export async function claimVerdictForMergeExecution(
  verdictId: string,
  holdReleaseId?: string
): Promise<boolean> {
  const now = new Date().toISOString();
  const db = getDatabase();
  if (holdReleaseId) {
    // Taking the existing verdict claim and adopting the hint must be atomic.
    // A second worker cannot use a stale list result after the first defers.
    return db.withTransaction(
      async query => {
        const claim = await query(
          `UPDATE overseer_verdicts AS v
         SET actioned_at = $2, mutation_sent = false, action_reason = 'processing', updated_at = $2
         WHERE v.id = $1 AND v.actioned_at IS NULL AND v.proposed_action = 'flag_merge_ready'
           AND EXISTS (SELECT 1 FROM agent_dispatch_messages d
                       WHERE d.id = $3 AND ${ELIGIBLE_HOLD_RELEASE})`,
          [verdictId, now, holdReleaseId]
        );
        if (claim.rowCount !== 1) return false;
        const adopted = await query(
          `UPDATE agent_dispatch_messages
         SET status = 'done', completed_at = $2,
             result_body = $3
         WHERE id = $1 AND status = 'queued'`,
          [holdReleaseId, now, JSON.stringify({ verdictId, disposition: 'merge_recheck_claimed' })]
        );
        if (adopted.rowCount !== 1) throw new Error('merge_hold_release_claim_lost');
        return true;
      },
      { immediate: true }
    );
  }
  const result = await db.query(
    `UPDATE overseer_verdicts
     SET actioned_at = $2, mutation_sent = false, action_reason = 'processing', updated_at = $2
     WHERE id = $1 AND actioned_at IS NULL`,
    [verdictId, now]
  );
  return result.rowCount === 1;
}

export async function releaseVerdictClaimForMergeExecution(
  verdictId: string,
  _reason: string
): Promise<boolean> {
  const result = await getDatabase().query(
    `UPDATE overseer_verdicts
     SET actioned_at = NULL, mutation_sent = NULL, action_reason = NULL, updated_at = $2
     WHERE id = $1 AND actioned_at IS NOT NULL AND action_reason = 'processing'`,
    [verdictId, new Date().toISOString()]
  );
  return result.rowCount === 1;
}

export async function recordVerdictMergeOutcome(input: {
  verdictId: string;
  mutationSent: boolean;
  reason: string;
  mergeSha?: string;
  prUrl?: string;
}): Promise<OverseerVerdictRow> {
  const db = getDatabase();
  const updated = await db.query(
    `UPDATE overseer_verdicts
     SET mutation_sent = $2, action_reason = $3,
         merge_sha = $4, pr_url = $5, updated_at = $6
     WHERE id = $1 AND actioned_at IS NOT NULL AND action_reason = 'processing'`,
    [
      input.verdictId,
      input.mutationSent,
      input.reason,
      input.mergeSha ?? null,
      input.prUrl ?? null,
      new Date().toISOString(),
    ]
  );
  if (updated.rowCount !== 1) {
    throw new Error(`overseer_verdict_outcome_not_recorded:${input.verdictId}`);
  }
  const result = await db.query<OverseerVerdictRow>(
    'SELECT * FROM overseer_verdicts WHERE id = $1',
    [input.verdictId]
  );
  const row = result.rows[0];
  if (!row) throw new Error(`overseer_verdict_merge_outcome_missing_row:${input.verdictId}`);
  return row;
}

export interface MergedVerdictRow {
  id: string;
  run_id: string;
  wo_id: string;
  pr_url: string | null;
  head_sha: string;
  updated_at: string;
}

/**
 * Verdict rows the merge-execution bridge merged since `sinceIso`
 * (action_reason 'merge_executed'). updated_at is the time the merge outcome
 * was recorded, which does not change afterwards. Read-only; used by the
 * post-merge stray-push sweep.
 */
export async function listMergedVerdictsSince(sinceIso: string): Promise<MergedVerdictRow[]> {
  const result = await getDatabase().query<MergedVerdictRow>(
    `SELECT id, run_id, wo_id, pr_url, head_sha, updated_at FROM overseer_verdicts
     WHERE action_reason = 'merge_executed' AND pr_url IS NOT NULL AND updated_at >= $1
     ORDER BY updated_at ASC`,
    [sinceIso]
  );
  return result.rows.map(row => ({ ...row, updated_at: new Date(row.updated_at).toISOString() }));
}

export interface OverseerVerdictClaim {
  claimed: boolean;
  verdictId?: string;
  retryCount?: number;
}

/**
 * Claim-before-call: atomically claim the (run_id, head_sha) verdict slot BEFORE
 * any model is invoked, so the 60s watch loop can never double-bill the same
 * evidence and replay never re-acts (M-99 binding term 6).
 *
 * A fresh slot is claimed by insert. A slot finalized into a retryable
 * health-alarm state may be re-claimed until maxRetries is exhausted. A slot
 * holding a semantic verdict (or an in-flight claim) is never re-claimed.
 */
/**
 * Idempotently ensure the synthetic parent rows a discovery-PR verdict FKs to.
 *
 * `overseer_verdicts.run_id` has a NOT NULL FK to remote_agent_workflow_runs, but
 * discovery-sourced PRs (runId `pr-discovery:<owner>/<repo>#<n>`) are hand-opened
 * PRs with no workflow run -- so every claimOverseerVerdict for one previously
 * threw SQLITE_CONSTRAINT_FOREIGNKEY and no discovery verdict was ever recorded
 * (bdc-xo#2208: 0 rows table-wide, 500 FK errors in 3h).
 *
 * On SQLite (the production dialect) remote_agent_workflow_runs.conversation_id
 * is itself NOT NULL with an FK to remote_agent_conversations, so we ensure a
 * synthetic conversation first, then the run. Both inserts are deterministic from
 * runId and idempotent (ON CONFLICT (id) DO NOTHING), so a replay at the same head
 * leaves exactly one conversation and one run row.
 *
 * The run is TERMINAL ('completed') so the rebuild inflight guard
 * (status IN ('pending','running')), dashboards and backlog counts never treat it
 * as live work. It carries workflow_name = 'pr-discovery' so the watch loop and
 * pending-judgment count exclude it by name (see listRunsForOverseerWatch and
 * countRunsPendingOverseerJudgment); user_message is the runId, never a WO token,
 * so WO-substring run scans do not collide with it.
 */
export async function ensureDiscoveryRunRow(runId: string): Promise<void> {
  const db = getDatabase();
  await db.query(
    `INSERT INTO remote_agent_conversations (id, platform_type, platform_conversation_id, title)
     VALUES ($1, 'pr-discovery', $1, 'PR discovery')
     ON CONFLICT (id) DO NOTHING`,
    [runId]
  );
  await db.query(
    `INSERT INTO remote_agent_workflow_runs
       (id, conversation_id, workflow_name, user_message, status, completed_at)
     VALUES ($1, $1, 'pr-discovery', $1, 'completed', $2)
     ON CONFLICT (id) DO NOTHING`,
    [runId, new Date().toISOString()]
  );
}

export async function claimOverseerVerdict(input: {
  runId: string;
  woId: string;
  headSha?: string;
  hintAction?: string;
  hintErrorClass?: string;
  maxRetries?: number;
}): Promise<OverseerVerdictClaim> {
  const db = getDatabase();
  const id = randomUUID();
  const headSha = input.headSha ?? '';
  // Discovery-sourced PRs have no workflow run; mint the synthetic terminal
  // parent row before the FK'd verdict insert so it does not throw.
  if (input.runId.startsWith(DISCOVERY_RUN_ID_PREFIX)) {
    await ensureDiscoveryRunRow(input.runId);
  }
  const inserted = await db.query<{ id: string }>(
    `INSERT INTO overseer_verdicts (id, run_id, wo_id, head_sha, status, hint_action, hint_error_class)
     VALUES ($1, $2, $3, $4, 'claimed', $5, $6)
     ON CONFLICT (run_id, head_sha) DO NOTHING
     RETURNING id`,
    [id, input.runId, input.woId, headSha, input.hintAction ?? null, input.hintErrorClass ?? null]
  );
  if (inserted.rows[0]) {
    return { claimed: true, verdictId: inserted.rows[0].id, retryCount: 0 };
  }
  const maxRetries = input.maxRetries ?? 3;
  // SELECT-then-UPDATE rather than UPDATE ... RETURNING: the SQLite adapter
  // rejects RETURNING on UPDATE/DELETE, and production runs SQLite. The UPDATE
  // repeats the status/retry predicates so a concurrent re-claim cannot double
  // it -- rowCount 0 means another pass won, and we report the claim as lost.
  const existing = await db.query<{ id: string; retry_count: number }>(
    `SELECT id, retry_count FROM overseer_verdicts
     WHERE run_id = $1 AND head_sha = $2
       AND status IN ('judge_unavailable', 'judge_invalid_output', 'evidence_unavailable')
       AND retry_count < $3
     LIMIT 1`,
    [input.runId, headSha, maxRetries]
  );
  const row = existing.rows[0];
  if (!row) return { claimed: false };
  const nextRetry = row.retry_count + 1;
  const claimResult = await db.query(
    `UPDATE overseer_verdicts
     SET status = 'claimed', retry_count = $2, updated_at = $3
     WHERE id = $1 AND retry_count = $4
       AND status IN ('judge_unavailable', 'judge_invalid_output', 'evidence_unavailable')`,
    [row.id, nextRetry, new Date().toISOString(), row.retry_count]
  );
  if (claimResult.rowCount === 0) return { claimed: false };
  return { claimed: true, verdictId: row.id, retryCount: nextRetry };
}

/** Finalize a claimed verdict row with either a semantic verdict or a health-alarm state. */
export async function finalizeOverseerVerdict(input: {
  verdictId: string;
  status: string;
  verdict?: string;
  confidence?: number;
  model?: string;
  modelRung?: number;
  proposedAction?: string;
  proposedTier?: number;
  requiredTier?: number;
  effectiveTier?: number;
  reason?: string;
  evidenceDigest?: string;
  evidence?: string;
  prUrl?: string;
}): Promise<OverseerVerdictRow> {
  const db = getDatabase();
  // No RETURNING: the SQLite adapter rejects it on UPDATE, and this throw took
  // the whole watcher down in production on 2026-07-30 (the exception escaped
  // watchLoop and runOverseerService aborted every task). Read the row back
  // with a SELECT instead.
  await db.query(
    `UPDATE overseer_verdicts
     SET status = $2, verdict = $3, confidence = $4, model = $5, model_rung = $6,
         proposed_action = $7, proposed_tier = $8, required_tier = $9, effective_tier = $10,
         reason = $11, evidence_digest = COALESCE($12, evidence_digest),
         evidence = $13, pr_url = COALESCE($14, pr_url), updated_at = $15
     WHERE id = $1`,
    [
      input.verdictId,
      input.status,
      input.verdict ?? null,
      input.confidence ?? null,
      input.model ?? null,
      input.modelRung ?? null,
      input.proposedAction ?? null,
      input.proposedTier ?? null,
      input.requiredTier ?? null,
      input.effectiveTier ?? null,
      input.reason ?? null,
      input.evidenceDigest ?? null,
      input.evidence ?? null,
      input.prUrl ?? null,
      new Date().toISOString(),
    ]
  );
  const readBack = await db.query<OverseerVerdictRow>(
    'SELECT * FROM overseer_verdicts WHERE id = $1',
    [input.verdictId]
  );
  const row = readBack.rows[0];
  if (!row) throw new Error(`overseer_verdict_finalize_missing_row:${input.verdictId}`);
  return row;
}

/** Read the single verdict row for a run and head, if one exists. */
export async function getVerdictByRunHead(input: { runId: string; headSha: string }): Promise<{
  id: string;
  verdict: string | null;
  proposedAction: string | null;
  actionedAt: string | null;
} | null> {
  const result = await getDatabase().query<{
    id: string;
    verdict: string | null;
    proposed_action: string | null;
    actioned_at: string | null;
  }>(
    `SELECT id, verdict, proposed_action, actioned_at
     FROM overseer_verdicts
     WHERE run_id = $1 AND head_sha = $2
     LIMIT 1`,
    [input.runId, input.headSha]
  );
  const row = result.rows[0];
  if (!row) return null;
  return {
    id: row.id,
    verdict: row.verdict,
    proposedAction: row.proposed_action,
    actionedAt: row.actioned_at,
  };
}

/**
 * Conditional predicate for an unactioned observe or healthy replay row.
 * Does not write the flag_merge_ready receipt. Replay handoff must use
 * promoteObserveOrHealthyVerdictWithReceipt so the verdict and the receipt
 * commit together. Returns true only when this call changed the row.
 * No UPDATE ... RETURNING: the SQLite adapter rejects it.
 */
const PROMOTE_OBSERVE_OR_HEALTHY_SQL = `UPDATE overseer_verdicts
     SET proposed_action = 'flag_merge_ready', updated_at = $2
     WHERE id = $1
       AND verdict IN ('observe', 'healthy')
       AND proposed_action IN ('none', 'verdict_write', 'comment_findings')
       AND actioned_at IS NULL`;

export async function promoteObserveOrHealthyVerdict(verdictId: string): Promise<boolean> {
  const result = await getDatabase().query(PROMOTE_OBSERVE_OR_HEALTHY_SQL, [
    verdictId,
    new Date().toISOString(),
  ]);
  return result.rowCount === 1;
}

/**
 * SQLite's withTransaction uses one connection and rejects a nested BEGIN.
 * Overlapping handoffs in this process run one at a time. The database
 * transaction is still the commit boundary: a failed receipt rolls the
 * promotion back before any other connection can see it.
 */
let replayGreenReceiptTail: Promise<void> = Promise.resolve();

function enqueueReplayGreenReceipt<T>(run: () => Promise<T>): Promise<T> {
  const executed = replayGreenReceiptTail.then(run);
  replayGreenReceiptTail = executed.then(
    () => undefined,
    () => undefined
  );
  return executed;
}

/**
 * Promote an unactioned observe or healthy verdict and insert its
 * flag_merge_ready receipt in one transaction. Returns true only when both
 * writes committed. Returns false when the row was not promotable; no receipt
 * is inserted. A failed insert rolls the promotion back, so the merge bridge
 * cannot observe a flag_merge_ready verdict that has no receipt.
 */
export async function promoteObserveOrHealthyVerdictWithReceipt(input: {
  verdictId: string;
  runId: string;
  woId: string;
  class: string;
  result: string;
}): Promise<boolean> {
  return enqueueReplayGreenReceipt(() =>
    getDatabase().withTransaction(async query => {
      const updated = await query(PROMOTE_OBSERVE_OR_HEALTHY_SQL, [
        input.verdictId,
        new Date().toISOString(),
      ]);
      if (updated.rowCount !== 1) return false;
      const inserted = await query(
        `INSERT INTO overseer_actions (id, run_id, wo_id, class, action, result)
         VALUES ($1, $2, $3, $4, 'flag_merge_ready', $5)`,
        [randomUUID(), input.runId, input.woId, input.class, input.result]
      );
      if (inserted.rowCount !== 1) {
        throw new Error('overseer_replay_green_receipt_missing');
      }
      return true;
    })
  );
}

export async function getOverseerVerdictsForRun(runId: string): Promise<OverseerVerdictRow[]> {
  const result = await getDatabase().query<OverseerVerdictRow>(
    'SELECT * FROM overseer_verdicts WHERE run_id = $1 ORDER BY created_at ASC',
    [runId]
  );
  return [...result.rows];
}

export interface OverseerReconcileAction {
  id: string;
  pr_ref: string;
  wo_id: string;
  class: string;
  action: string;
  result: string;
  created_at: string;
}

/**
 * Records a reconcile duty (V1B) action. Reconcile actions fire off a merged
 * PR, not a remote_agent_workflow_runs row, so they cannot honor
 * overseer_actions.run_id's NOT NULL FK -- see overseer_reconcile_actions.
 * Do NOT route reconcile writes through insertOverseerAction.
 */
export async function insertReconcileAction(record: {
  prRef: string;
  woId: string;
  class: string;
  action: string;
  result: string;
}): Promise<OverseerReconcileAction> {
  const db = getDatabase();
  const id = randomUUID();
  const inserted = await db.query<OverseerReconcileAction>(
    `INSERT INTO overseer_reconcile_actions (id, pr_ref, wo_id, class, action, result)
     VALUES ($1, $2, $3, $4, $5, $6)
     RETURNING *`,
    [id, record.prRef, record.woId, record.class, record.action, record.result]
  );
  const row = inserted.rows[0];
  if (!row) throw new Error('Failed to insert overseer reconcile action');
  return row;
}

export async function hasReconcileActionForPr(input: {
  prRef: string;
  woId: string;
  action: string;
}): Promise<boolean> {
  const result = await getDatabase().query<{ found: number }>(
    `SELECT 1 AS found
     FROM overseer_reconcile_actions
     WHERE pr_ref = $1 AND wo_id = $2 AND action = $3
     LIMIT 1`,
    [input.prRef, input.woId, input.action]
  );
  return result.rows.length > 0;
}
