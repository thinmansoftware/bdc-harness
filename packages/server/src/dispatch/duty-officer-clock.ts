import {
  claimMessage,
  createAuthenticatedMessage,
  getWorker,
  heartbeatWorker,
  listMessages,
  postResult,
  registerWorker,
  releaseMessage,
  type CreateAuthenticatedMessageData,
  type DispatchMessage,
  type DispatchSenderContext,
  type DispatchTaskOutcome,
  type DispatchWorker,
} from '@archon/core/db/dispatch';
import { getCurrentXoLease, type XoLease } from '@archon/core/db/board-authority';
import { createLogger } from '@archon/paths';
import {
  getServiceGitHubToken,
  resolveServiceGitHubAuth,
} from '@archon/core/github/service-identity';
import { serviceGitHubFetchWithPermissionFallback } from '@archon/core/github/request';
import { GitHubCoreQuotaReservedError } from '@archon/core/github/metering';
import { judgeDutyOfficerItem, type DutyOfficerJudgeVerdict } from './duty-officer-judge';
import {
  mintAppInstallationToken,
  runSecurityDetector,
  type SecurityDetectorResult,
} from './duty-officer-security-detector';
import {
  listWorkerAlarmIssueComments,
  postWorkerAlarmComment,
  runWorkerHeartbeatAlarm,
  type WorkerAlarmIssueComment,
} from './worker-heartbeat-alarm';

const log = createLogger('dispatch/duty-officer-clock');

export const DUTY_OFFICER_WORKER_ID = 'duty-officer-clock';
export const DUTY_OFFICER_RECIPIENTS = ['duty-officer', 'do'] as const;
export const DUTY_OFFICER_NUDGE_MARKER = '<!-- duty-officer-nudge -->';
const DUTY_OFFICER_SENDER: DispatchSenderContext = { kind: 'system', sender: 'dispatch' };
const GH_SUBJECT =
  /^gh:([A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?)\/([A-Za-z0-9_.-]+)#([1-9][0-9]*)$/i;

let timer: ReturnType<typeof setInterval> | null = null;
let inFlight = false;
let detectorInFlight: Promise<SecurityDetectorResult | null> | null = null;
let detectorStatus: {
  last_run_at: string | null;
  verdict: SecurityDetectorResult['verdict'] | null;
  reasons: string[];
  error_count: number;
  last_error: string | null;
  build_sha: string | null;
  last_tick_detector_outcome?:
    | 'skipped_throttled'
    | 'skipped_in_flight'
    | 'timed_out'
    | 'error'
    | 'completed';
  last_tick_at?: string;
} = {
  last_run_at: null,
  verdict: null,
  reasons: [],
  error_count: 0,
  last_error: null,
  build_sha: null,
};
const startedAt = new Date().toISOString();

export interface DutyOfficerStaleIssue {
  owner: string;
  repo: string;
  number: number;
}

export interface DutyOfficerClockDeps {
  registerWorker: typeof registerWorker;
  heartbeatWorker: typeof heartbeatWorker;
  listMessages: typeof listMessages;
  claimMessage: typeof claimMessage;
  postResult: typeof postResult;
  releaseMessage: typeof releaseMessage;
  createAuthenticatedMessage: (
    context: DispatchSenderContext,
    data: CreateAuthenticatedMessageData
  ) => Promise<unknown>;
  getCurrentXoLease: () => Promise<XoLease | null>;
  listStaleIssues: () => Promise<DutyOfficerStaleIssue[]>;
  postIssueComment: (issue: DutyOfficerStaleIssue, body: string) => Promise<boolean>;
  judge: (message: DispatchMessage) => Promise<DutyOfficerJudgeVerdict>;
  securityDetector: (signal: AbortSignal) => Promise<SecurityDetectorResult | null>;
  // Worker heartbeat alarm deps (independent of DUTY_OFFICER_GH_NUDGE). Optional
  // so legacy fixtures need not provide them; createRealDutyOfficerClockDeps
  // always wires them and the tick only runs the alarm when all three exist.
  getWorker?: (workerId: string) => Promise<DispatchWorker | null>;
  postAlarmComment?: (issue: DutyOfficerStaleIssue, body: string) => Promise<void>;
  listAlarmIssueComments?: (issue: DutyOfficerStaleIssue) => Promise<WorkerAlarmIssueComment[]>;
  /**
   * bdc-xo#7261: read the labels of a blocker report's WO issue so the report
   * can go to the product coordinator's mailbox instead of the XO. Optional:
   * without it every blocker report goes to the XO, as before.
   */
  getIssueLabels?: (issue: DutyOfficerStaleIssue) => Promise<string[]>;
  now?: () => Date;
}

function abortable<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const onAbort = (): void => {
      reject(signal.reason instanceof Error ? signal.reason : new Error(String(signal.reason)));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    operation.then(resolve, reject).finally(() => {
      signal.removeEventListener('abort', onAbort);
    });
    if (signal.aborted) onAbort();
  });
}

export async function githubToken(parent?: AbortSignal): Promise<string | null> {
  const timeoutSignal = AbortSignal.timeout(githubTimeoutMs());
  const signal = parent ? AbortSignal.any([timeoutSignal, parent]) : timeoutSignal;
  try {
    if (signal.aborted) return null;
    const identity = resolveServiceGitHubAuth('duty_officer');
    if (identity.kind === 'none') return null;
    if (identity.kind === 'pat') {
      if (identity.token.trim() === '') return null;
      if (signal.aborted) return null;
      return identity.token;
    }
    return await abortable(getServiceGitHubToken(identity, { signal }), signal);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (message.includes('github_app_token_mint_failed')) {
      log.warn({ error: message }, 'duty_officer_github_token_mint_failed');
    }
    return null;
  }
}

export function githubNudgeEnabled(): boolean {
  if (process.env.DUTY_OFFICER_GH_NUDGE !== 'true') return false;
  try {
    const identity = resolveServiceGitHubAuth('duty_officer');
    return identity.kind === 'app' || (identity.kind === 'pat' && Boolean(identity.token.trim()));
  } catch {
    return false;
  }
}

function githubTimeoutMs(): number {
  return Math.max(1_000, Number(process.env.DUTY_OFFICER_GITHUB_TIMEOUT_MS) || 15_000);
}

export function isTaskmasterSelfPause(message: DispatchMessage): boolean {
  if (!isTaskmasterMailbox(message)) return false;
  const subject = message.subject_key ?? '';
  const key = message.idempotency_key ?? '';
  const correlation = message.correlation_id ?? '';
  return (
    subject.startsWith('taskmaster:self-pause') ||
    key.startsWith('tm:self-pause:') ||
    correlation.startsWith('tm-self-pause-')
  );
}

export function isTaskmasterMailbox(message: DispatchMessage): boolean {
  return message.sender === 'taskmaster' && message.sender_principal_id === 'system:taskmaster';
}

/**
 * A Taskmaster blocker_report (WO-HARNESS-TASKMASTER-BLOCKER-REPORT-TO-DO-01):
 * Internal Taskmaster provenance AND a key in the blocker_report namespace.
 * These skip the judge entirely and are relayed to the XO once, then finished.
 */
export function isTaskmasterBlockerReport(message: DispatchMessage): boolean {
  return (
    isTaskmasterMailbox(message) && (message.idempotency_key ?? '').startsWith('tm:blocker_report:')
  );
}

/**
 * bdc-xo#7261: route table from a WO issue label to a coordinator Dispatch
 * mailbox, read from DUTY_OFFICER_COORDINATOR_ROUTES_JSON, for example
 * {"repo:shopops":"coord-shopops"}. Keys are matched case-insensitively.
 * Values must be coord-* mailboxes, so the table can never point a report at a
 * worker or model mailbox. Fail closed: invalid JSON, a non-object, any bad
 * entry or a duplicate key (after normalization) rejects the WHOLE table, which
 * then behaves as empty (every report goes to the XO). Unset or blank is empty.
 */
export const COORDINATOR_ROUTES_ENV = 'DUTY_OFFICER_COORDINATOR_ROUTES_JSON';
const COORDINATOR_MAILBOX = /^coord-[a-z0-9]+(?:-[a-z0-9]+)*$/;
let lastInvalidCoordinatorRoutes: string | null = null;

export function parseCoordinatorRoutes(raw: string | undefined): Map<string, string> {
  const routes = new Map<string, string>();
  const text = raw?.trim() ?? '';
  if (!text) return routes;
  const invalid = (reason: string): Map<string, string> => {
    if (lastInvalidCoordinatorRoutes !== text) {
      lastInvalidCoordinatorRoutes = text;
      log.warn({ reason }, 'duty_officer_coordinator_routes_invalid');
    }
    return new Map();
  };
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return invalid('json');
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return invalid('not_object');
  }
  for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
    const label = key.trim().toLowerCase();
    if (!label) return invalid('blank_label');
    if (typeof value !== 'string' || !COORDINATOR_MAILBOX.test(value)) {
      return invalid('bad_mailbox');
    }
    if (routes.has(label)) return invalid('duplicate_label');
    routes.set(label, value);
  }
  return routes;
}

export interface BlockerReportRoute {
  recipient: string;
  /** The label that matched, or null when the report goes to the XO. */
  matched_label: string | null;
  /** Why the report went to the XO; null when a coordinator route matched. */
  fallback_reason: string | null;
}

/**
 * Pick the mailbox for a Taskmaster blocker report. The XO is the fallback for
 * every case that is not exactly one coordinator match, so a report is never
 * dropped: no table, no GitHub subject, no label reader, a failed read, no
 * match, or labels matching two different coordinators.
 */
export async function resolveBlockerReportRoute(
  deps: DutyOfficerClockDeps,
  claimed: DispatchMessage
): Promise<BlockerReportRoute> {
  const toXo = (reason: string): BlockerReportRoute => ({
    recipient: 'xo',
    matched_label: null,
    fallback_reason: reason,
  });
  const routes = parseCoordinatorRoutes(process.env[COORDINATOR_ROUTES_ENV]);
  if (routes.size === 0) return toXo('no_routes');
  const issue = parseGithubSubject(claimed.subject_key);
  if (!issue) return toXo('no_github_subject');
  if (!deps.getIssueLabels) return toXo('no_label_reader');
  let labels: string[];
  try {
    labels = await deps.getIssueLabels(issue);
  } catch (error) {
    log.warn(
      { err: error, messageId: claimed.id, issue },
      'duty_officer_blocker_report_labels_unreadable'
    );
    return toXo('labels_unreadable');
  }
  const matches = new Map<string, string>();
  for (const label of labels) {
    const key = label.trim().toLowerCase();
    const mailbox = routes.get(key);
    if (mailbox && !matches.has(mailbox)) matches.set(mailbox, key);
  }
  if (matches.size === 0) return toXo('no_matching_label');
  if (matches.size > 1) return toXo('ambiguous_labels');
  const [[recipient, matchedLabel]] = [...matches.entries()];
  return { recipient, matched_label: matchedLabel, fallback_reason: null };
}

function namedNextStep(body: string): string | null {
  try {
    const parsed = JSON.parse(body) as { next_step?: unknown; nextStep?: unknown };
    const step = parsed.next_step ?? parsed.nextStep;
    if (typeof step === 'string' && step.trim()) return step.trim();
  } catch {
    return null;
  }
  return null;
}

function shouldEscalate(message: DispatchMessage): boolean {
  if (message.task_type === 'run_report') return true;
  if (message.priority === 'blocker') return true;
  return namedNextStep(message.body) === null;
}

export function parseGithubSubject(subjectKey: string | null): DutyOfficerStaleIssue | null {
  if (!subjectKey) return null;
  const match = GH_SUBJECT.exec(subjectKey);
  if (!match) return null;
  return { owner: match[1], repo: match[2], number: Number(match[3]) };
}

function nudgeBody(): string {
  return `${DUTY_OFFICER_NUDGE_MARKER}\nDuty Officer nudge: this item has been idle. The next step is already in the spec or comments. Do not escalate to XO unless blocked.`;
}

async function githubJson<T>(
  path: string,
  options?: { method?: string; extraHeaders?: Record<string, string>; body?: string }
): Promise<T> {
  const headers: Record<string, string> = {
    Accept: 'application/vnd.github+json',
    'User-Agent': 'bdc-harness-duty-officer-clock',
    'X-GitHub-Api-Version': '2022-11-28',
  };
  if (options?.extraHeaders) {
    for (const key of Object.keys(options.extraHeaders)) {
      headers[key] = options.extraHeaders[key];
    }
  }
  const response = await serviceGitHubFetchWithPermissionFallback({
    service: 'duty_officer',
    url: `https://api.github.com${path}`,
    conditionalGet: true,
    reserveCore: true,
    init: {
      method: options?.method,
      headers,
      body: options?.body,
      signal: AbortSignal.timeout(githubTimeoutMs()),
    },
  });
  if (!response.ok) {
    throw new Error(`duty_officer_github_http_${response.status}`);
  }
  if (response.status === 204) return undefined as T;
  return (await response.json()) as T;
}

export async function listStaleGithubIssues(): Promise<DutyOfficerStaleIssue[]> {
  if (!githubNudgeEnabled()) {
    log.info('duty_officer_github_nudge_skipped');
    return [];
  }
  const repo = process.env.DUTY_OFFICER_GH_REPO?.trim() || 'thinmansoftware/bdc-xo';
  const slash = repo.indexOf('/');
  if (slash <= 0) {
    log.warn({ repo }, 'duty_officer_github_repo_invalid');
    return [];
  }
  const owner = repo.slice(0, slash);
  const name = repo.slice(slash + 1);
  const idleHours = Math.max(1, Number(process.env.DUTY_OFFICER_IDLE_HOURS) || 24);
  const cutoff = Date.now() - idleHours * 60 * 60 * 1000;
  const issues = await githubJson<{ number: number; updated_at: string; pull_request?: unknown }[]>(
    `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/issues?state=open&labels=${encodeURIComponent('project')}&sort=updated&direction=asc&per_page=20`
  );
  return issues
    .filter(issue => !issue.pull_request && Date.parse(issue.updated_at) < cutoff)
    .map(issue => ({ owner, repo: name, number: issue.number }));
}

function allowedGithubRepo(): { owner: string; repo: string } | null {
  const repo = process.env.DUTY_OFFICER_GH_REPO?.trim() || 'thinmansoftware/bdc-xo';
  const slash = repo.indexOf('/');
  if (slash <= 0) return null;
  return { owner: repo.slice(0, slash), repo: repo.slice(slash + 1) };
}

export function githubIssueInAllowList(issue: DutyOfficerStaleIssue): boolean {
  const allowed = allowedGithubRepo();
  return (
    allowed?.owner?.toLowerCase() === issue.owner.toLowerCase() &&
    allowed?.repo?.toLowerCase() === issue.repo.toLowerCase()
  );
}

export async function postGithubIssueComment(
  issue: DutyOfficerStaleIssue,
  body: string
): Promise<boolean> {
  if (!githubNudgeEnabled()) return false;
  if (!githubIssueInAllowList(issue)) {
    log.warn({ issue }, 'duty_officer_github_repo_refused');
    return false;
  }
  const comments = await githubJson<{ body?: string }[]>(
    `/repos/${encodeURIComponent(issue.owner)}/${encodeURIComponent(issue.repo)}/issues/${issue.number}/comments?per_page=30`
  );
  if (comments.some(comment => (comment.body ?? '').includes(DUTY_OFFICER_NUDGE_MARKER))) {
    return true;
  }
  if (!githubNudgeEnabled() || !githubIssueInAllowList(issue)) return false;
  await githubJson(
    `/repos/${encodeURIComponent(issue.owner)}/${encodeURIComponent(issue.repo)}/issues/${issue.number}/comments`,
    {
      method: 'POST',
      extraHeaders: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ body }),
    }
  );
  return true;
}

export async function getGithubIssueLabels(issue: DutyOfficerStaleIssue): Promise<string[]> {
  if (!githubIssueInAllowList(issue)) throw new Error('duty_officer_github_repo_refused');
  const data = await githubJson<{ labels?: (string | { name?: string })[] }>(
    `/repos/${encodeURIComponent(issue.owner)}/${encodeURIComponent(issue.repo)}/issues/${issue.number}`
  );
  return (data.labels ?? [])
    .map(label => (typeof label === 'string' ? label : (label.name ?? '')))
    .filter(name => name.trim() !== '');
}

export function createRealDutyOfficerClockDeps(): DutyOfficerClockDeps {
  return {
    registerWorker,
    heartbeatWorker,
    listMessages,
    claimMessage,
    postResult,
    releaseMessage,
    createAuthenticatedMessage,
    getCurrentXoLease,
    listStaleIssues: listStaleGithubIssues,
    postIssueComment: postGithubIssueComment,
    getWorker,
    postAlarmComment: postWorkerAlarmComment,
    listAlarmIssueComments: listWorkerAlarmIssueComments,
    getIssueLabels: getGithubIssueLabels,
    judge: judgeDutyOfficerItem,
    securityDetector: signal =>
      runSecurityDetector(
        {
          fetchImpl: fetch,
          readToken: githubToken,
          writeTokenProvider: mintAppInstallationToken,
          now: () => new Date(),
          buildSha: process.env.ARCHON_BUILD_SHA ?? 'unknown',
        },
        signal
      ),
  };
}

function detectorTimeoutMs(): number {
  return Math.max(1, Number(process.env.DUTY_OFFICER_SECURITY_DETECTOR_TIMEOUT_MS) || 30_000);
}

async function detectorDeadline(
  deps: DutyOfficerClockDeps
): Promise<SecurityDetectorResult | null | undefined> {
  if (detectorInFlight) {
    log.info('duty_officer_security_detector_skipped_in_flight');
    return undefined;
  }
  const controller = new AbortController();
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timeout = setTimeout(() => {
      const error = new Error('duty_officer_security_detector_timeout');
      controller.abort(error);
      reject(error);
    }, detectorTimeoutMs());
  });
  // Only settlement of the underlying run releases the guard, even after timeout.
  detectorInFlight = Promise.resolve().then(() => deps.securityDetector(controller.signal));
  const run = detectorInFlight;
  void run.then(
    () => {
      detectorInFlight = null;
    },
    () => {
      detectorInFlight = null;
    }
  );
  try {
    return await Promise.race([run, deadline]);
  } finally {
    clearTimeout(timeout);
  }
}

async function finishItem(
  deps: DutyOfficerClockDeps,
  claimed: DispatchMessage,
  status: 'done' | 'failed',
  task_outcome: DispatchTaskOutcome,
  result: Record<string, unknown>
): Promise<void> {
  await deps.postResult({
    id: claimed.id,
    worker_id: DUTY_OFFICER_WORKER_ID,
    fencing_token: claimed.fencing_token,
    status,
    task_outcome,
    result_body: JSON.stringify(result),
  });
}

async function cueGithubIfPresent(
  deps: DutyOfficerClockDeps,
  message: DispatchMessage
): Promise<boolean> {
  const issue = parseGithubSubject(message.subject_key);
  if (!issue || !githubNudgeEnabled() || !githubIssueInAllowList(issue)) return false;
  const confirmed: unknown = await deps.postIssueComment(issue, nudgeBody());
  return confirmed === true;
}

function escalationSubjectKey(subjectKey: string | null): string | undefined {
  if (!subjectKey) return undefined;
  if (parseGithubSubject(subjectKey)) return subjectKey;
  if (/^wo:WO-[A-Z0-9]+(?:-[A-Z0-9]+)*$/.test(subjectKey)) return subjectKey;
  if (/^digest:\d{4}-\d{2}-\d{2}$/.test(subjectKey)) return subjectKey;
  return undefined;
}

function quotaDigestVerdict(message: DispatchMessage): DutyOfficerJudgeVerdict | undefined {
  const subject = message.subject_key ?? '';
  if (
    !isTaskmasterMailbox(message) ||
    message.sender_principal_id !== 'system:taskmaster' ||
    message.task_type !== 'agent_message' ||
    !/^digest:\d{4}-\d{2}-\d{2}$/.test(subject) ||
    message.idempotency_key !== `tm:${subject}`
  ) {
    return undefined;
  }
  // Taskmaster calculates the low flag. The daily digest's raw counts are informational.
  const alerts = (
    message.body.match(/(?<!\S)GITHUB-QUOTA-LOW [^\s/]+\/[^\s/]+ \([^\r\n)]*\)\./g) ?? []
  ).join(' ');
  return {
    status: 'ok',
    action: alerts ? 'escalate_xo' : 'nudge',
    reason: alerts ? 'github_quota_low' : 'taskmaster_digest',
    body: alerts,
    failures: [],
  };
}

function mechanicalVerdict(claimed: DispatchMessage): DutyOfficerJudgeVerdict {
  if (isTaskmasterSelfPause(claimed)) {
    return {
      status: 'unconfigured',
      action: 'escalate_xo',
      reason: 'taskmaster_self_pause',
      body: claimed.body.slice(0, 500),
      failures: [],
    };
  }
  if (isTaskmasterMailbox(claimed)) {
    return {
      status: 'unconfigured',
      action: 'nudge',
      reason: 'taskmaster_digest',
      body: '',
      failures: [],
    };
  }
  if (shouldEscalate(claimed)) {
    return {
      status: 'unconfigured',
      action: 'escalate_xo',
      reason: 'mechanical_escalate',
      body: claimed.body.slice(0, 500),
      failures: [],
    };
  }
  return {
    status: 'unconfigured',
    action: 'nudge',
    reason: 'mechanical_nudge',
    body: '',
    failures: [],
  };
}

async function escalateToXo(
  deps: DutyOfficerClockDeps,
  claimed: DispatchMessage,
  verdict: DutyOfficerJudgeVerdict,
  excerptLimit = 500,
  recipient = 'xo'
): Promise<void> {
  const excerpt = (verdict.body || claimed.body).slice(0, excerptLimit);
  const subjectKey = escalationSubjectKey(claimed.subject_key);
  await deps.createAuthenticatedMessage(DUTY_OFFICER_SENDER, {
    correlation_id: claimed.correlation_id || `do-clock:${claimed.id}`,
    idempotency_key: `do-clock-escalation:${claimed.id}`,
    task_type: 'agent_message',
    recipient,
    priority: claimed.priority === 'blocker' ? 'blocker' : 'normal',
    body: JSON.stringify({
      kind: 'duty_officer_escalation',
      source_id: claimed.id,
      task_type: claimed.task_type,
      subject_key: claimed.subject_key,
      thread_ref: claimed.subject_key,
      transport: verdict.transport ?? null,
      reason: verdict.reason,
      excerpt,
    }),
    ...(subjectKey
      ? { subject_key: subjectKey, repeat_reason: `duty_officer_clock:${claimed.id}` }
      : {}),
    // WO-HARNESS-XO-MAILBOX-LIFECYCLE-01: an open, unread escalation for the
    // same subject younger than DISPATCH_REPEAT_COOLDOWN_HOURS suppresses this
    // one (the DAL returns the existing row and logs the skip); an older one is
    // superseded by it. Escalations and handoffs share sender system:dispatch.
    collapse_repeats: true,
  });
}

function holdBackoffMs(): number {
  return Math.max(60_000, Number(process.env.DUTY_OFFICER_HOLD_BACKOFF_MS) || 6 * 60 * 60 * 1000);
}

async function holdItem(deps: DutyOfficerClockDeps, claimed: DispatchMessage): Promise<void> {
  await deps.releaseMessage({
    id: claimed.id,
    worker_id: DUTY_OFFICER_WORKER_ID,
    fencing_token: claimed.fencing_token,
    not_before: new Date(Date.now() + holdBackoffMs()).toISOString(),
  });
}

async function handleClaimed(deps: DutyOfficerClockDeps, claimed: DispatchMessage): Promise<void> {
  // A Taskmaster blocker_report is relayed once, WITHOUT the judge (zero LLM):
  // the report is already content-complete. bdc-xo#7261: it goes to the product
  // coordinator's mailbox when the WO issue carries exactly one routed label,
  // otherwise to the XO. A failed relay holds the item and retries with the
  // same escalation key, so the report is delivered exactly once.
  if (isTaskmasterBlockerReport(claimed)) {
    const route = await resolveBlockerReportRoute(deps, claimed);
    const verdict: DutyOfficerJudgeVerdict = {
      status: 'unconfigured',
      action: 'escalate_xo',
      reason: 'taskmaster_blocker_report',
      // Full source body (<=500 chars by construction; capped at 2000 in
      // escalateToXo defensively).
      body: claimed.body,
      failures: [],
    };
    try {
      await escalateToXo(deps, claimed, verdict, 2000, route.recipient);
    } catch (error) {
      log.error(
        { err: error, messageId: claimed.id, recipient: route.recipient },
        'duty_officer_blocker_report_relay_failed'
      );
      await holdItem(deps, claimed);
      return;
    }
    await finishItem(deps, claimed, 'done', 'succeeded', {
      disposition: 'taskmaster_blocker_report_relayed',
      transport: verdict.transport ?? null,
      routed_to: route.recipient,
      matched_label: route.matched_label,
      fallback_reason: route.fallback_reason,
    });
    return;
  }
  let verdict = quotaDigestVerdict(claimed) ?? (await deps.judge(claimed));
  if (verdict.status === 'unconfigured') {
    verdict = mechanicalVerdict(claimed);
  }
  if (isTaskmasterMailbox(claimed)) {
    const copyToXo =
      verdict.status === 'failed' ||
      verdict.action === 'escalate_xo' ||
      isTaskmasterSelfPause(claimed);
    if (copyToXo) {
      try {
        await escalateToXo(deps, claimed, verdict);
      } catch (error) {
        log.error({ err: error, messageId: claimed.id }, 'duty_officer_taskmaster_copy_failed');
        await holdItem(deps, claimed);
        return;
      }
    }
    await finishItem(deps, claimed, 'done', 'succeeded', {
      disposition: 'taskmaster_mailbox',
      transport: verdict.transport ?? null,
    });
    return;
  }
  if (verdict.status === 'failed') {
    verdict = mechanicalVerdict(claimed);
  }
  if (verdict.action === 'escalate_xo') {
    try {
      await escalateToXo(deps, claimed, verdict);
      await finishItem(deps, claimed, 'done', 'succeeded', {
        disposition: 'escalated_to_xo',
        transport: verdict.transport ?? null,
      });
    } catch (error) {
      log.error({ err: error, messageId: claimed.id }, 'duty_officer_escalation_delivery_failed');
      await holdItem(deps, claimed);
    }
    return;
  }
  if (verdict.action === 'nudge') {
    if (!(await cueGithubIfPresent(deps, claimed))) {
      await holdItem(deps, claimed);
      return;
    }
    await finishItem(deps, claimed, 'done', 'succeeded', {
      disposition: 'cued',
      transport: verdict.transport ?? null,
    });
    return;
  }
  await holdItem(deps, claimed);
}

export async function tickDutyOfficerClock(
  deps: DutyOfficerClockDeps = createRealDutyOfficerClockDeps()
): Promise<void> {
  if (inFlight) return;
  inFlight = true;
  try {
    await deps.registerWorker({
      worker_id: DUTY_OFFICER_WORKER_ID,
      host: process.env.HOSTNAME ?? 'in-process',
      capabilities: {
        task_types: ['run_report', 'agent_message'],
        principal: 'duty-officer',
        security_detector: detectorStatus,
      },
      max_concurrency: 1,
    });
    await deps.heartbeatWorker({ worker_id: DUTY_OFFICER_WORKER_ID, status: 'available' });

    // Watch registered Dispatch workers for heartbeat staleness. This runs on its
    // own switch (DISPATCH_WORKER_ALARM_ENABLED, default ON), independent of the
    // production-disabled DUTY_OFFICER_GH_NUDGE. Failures are caught here so a
    // GitHub/DB hiccup can never break the rest of the tick (queued-message loop,
    // security detector, existing nudge block still run below).
    if (deps.getWorker && deps.postAlarmComment && deps.listAlarmIssueComments) {
      try {
        await runWorkerHeartbeatAlarm({
          getWorker: deps.getWorker,
          postAlarmComment: deps.postAlarmComment,
          listIssueComments: deps.listAlarmIssueComments,
          now: deps.now,
        });
      } catch (error) {
        log.error({ err: error }, 'worker_heartbeat_alarm_failed');
      }
    }

    const lease = await deps.getCurrentXoLease();
    if (!lease) {
      log.warn('duty_officer_clock_lease_empty');
    }

    const seen = new Set<string>();
    for (const recipient of DUTY_OFFICER_RECIPIENTS) {
      const queued = await deps.listMessages({ recipient, status: 'queued' });
      for (const message of queued) {
        if (seen.has(message.id)) continue;
        seen.add(message.id);
        try {
          const claimed = await deps.claimMessage({
            id: message.id,
            worker_id: DUTY_OFFICER_WORKER_ID,
          });
          if (!claimed) continue;
          await handleClaimed(deps, claimed);
        } catch (error) {
          log.error({ err: error, messageId: message.id }, 'duty_officer_work_item_failed');
        }
      }
    }

    try {
      const detectorResult = await detectorDeadline(deps);
      detectorStatus = {
        ...detectorStatus,
        ...(detectorResult
          ? {
              last_run_at: detectorResult.evaluated_at,
              verdict: detectorResult.verdict,
              reasons: detectorResult.reasons.map(reason => reason.code),
              error_count: detectorResult.last_error ? 1 : 0,
              last_error: detectorResult.last_error ?? null,
              build_sha: process.env.ARCHON_BUILD_SHA ?? 'unknown',
            }
          : {}),
        last_tick_detector_outcome: detectorResult
          ? 'completed'
          : detectorResult === null
            ? 'skipped_throttled'
            : 'skipped_in_flight',
        last_tick_at: (deps.now?.() ?? new Date()).toISOString(),
      };
    } catch (error) {
      const lastError = error instanceof Error ? error.message : String(error);
      detectorStatus = {
        ...detectorStatus,
        error_count: detectorStatus.error_count + 1,
        last_error: lastError,
        last_tick_detector_outcome:
          lastError === 'duty_officer_security_detector_timeout' ? 'timed_out' : 'error',
        last_tick_at: (deps.now?.() ?? new Date()).toISOString(),
      };
      if (lastError === 'duty_officer_security_detector_timeout') {
        log.error('duty_officer_security_detector_timeout');
      } else {
        log.error({ err: error }, 'duty_officer_security_detector_failed');
      }
    }

    if (!githubNudgeEnabled()) {
      log.info('duty_officer_github_nudge_skipped');
      return;
    }
    try {
      const stale = await deps.listStaleIssues();
      for (const issue of stale) {
        await deps.postIssueComment(issue, nudgeBody());
      }
    } catch (error) {
      if (error instanceof GitHubCoreQuotaReservedError) {
        log.info('duty_officer_github_nudge_deferred_for_core_quota');
      } else {
        log.error({ err: error }, 'duty_officer_github_nudge_failed');
      }
    }
  } catch (error) {
    log.error({ err: error }, 'duty_officer_clock_tick_failed');
  } finally {
    try {
      const now = deps.now?.() ?? new Date();
      await deps.registerWorker({
        worker_id: DUTY_OFFICER_WORKER_ID,
        host: process.env.HOSTNAME ?? 'in-process',
        capabilities: {
          task_types: ['run_report', 'agent_message'],
          principal: 'duty-officer',
          started_at: startedAt,
          build_sha: process.env.ARCHON_BUILD_SHA ?? 'unknown',
          last_tick_completed_at: now.toISOString(),
          security_detector: detectorStatus,
        },
        max_concurrency: 1,
      });
    } catch (error) {
      log.error({ err: error }, 'duty_officer_clock_completion_write_failed');
    }
    inFlight = false;
  }
}

export function dutyOfficerClockEnabled(): boolean {
  if (process.env.NODE_ENV === 'test') return false;
  if (process.env.DUTY_OFFICER_CLOCK_ENABLED === 'false') return false;
  return true;
}

export function startDutyOfficerClock(
  deps: DutyOfficerClockDeps = createRealDutyOfficerClockDeps()
): void {
  if (!dutyOfficerClockEnabled() || timer) return;
  void tickDutyOfficerClock(deps);
  const interval = Math.max(1_000, Number(process.env.DUTY_OFFICER_CLOCK_INTERVAL_MS) || 900_000);
  timer = setInterval(() => void tickDutyOfficerClock(deps), interval);
  timer.unref?.();
}

export function stopDutyOfficerClock(): void {
  if (timer) clearInterval(timer);
  timer = null;
}
