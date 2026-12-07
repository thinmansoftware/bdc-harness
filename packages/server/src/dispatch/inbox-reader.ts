import { appendFile, mkdir, open, readdir, rename, unlink } from 'node:fs/promises';
import { createHash, randomUUID } from 'crypto';
import { join } from 'path';
import {
  disposeMessageByMachine,
  heartbeatWorker,
  listMessagesBySeqCursor,
  registerWorker,
  type DispatchMailboxResult,
  type DispatchMessage,
} from '@archon/core/db/dispatch';
import { serviceGitHubFetchWithPermissionFallback } from '@archon/core/github/request';
import { GitHubCoreQuotaReservedError } from '@archon/core/github/metering';
import { createLogger, getArchonHome } from '@archon/paths';
import { parseGithubSubject, type DutyOfficerStaleIssue } from './duty-officer-clock';
import {
  classifyInboxMessage,
  isDutyOfficerEscalation,
  type DutyOfficerDuplicateProof,
  type DutyOfficerSubjectEvidence,
  type InboxClass,
  type InboxClassification,
  type InboxMessage,
} from './inbox-reader-rules';

export const INBOX_READER_WORKER_ID = 'inbox-reader';
export const INBOX_READER_ACTOR = 'system:inbox-reader';

type Mode = 'dry-run' | 'enforce';
type Owner = 'consumer' | 'reader';

export interface InboxReaderConfig {
  intervalMs: number;
  mode: Mode;
  maxPerRun: number;
  minAgeMs: number;
  operatorOwner: Owner;
  recipients: ('xo' | 'operator')[];
  actionableAlertHours: number;
  gapAlertHours: number;
  alertRepeatHours: number;
  retentionDays: number;
}

interface CountSet {
  listed: number;
  INFO_DUPLICATE: number;
  NUDGE: number;
  ACTIONABLE: number;
  too_young: number;
  acked_open: number;
  skipped: number;
}

export interface AlertRow {
  at: string;
  kind: string;
  recipient: string | null;
  count: number;
  oldest_created_at: string | null;
  ids: string[];
  detail: string;
}

export interface Digest {
  run_id: string;
  started_at: string;
  finished_at: string;
  mode: Mode;
  recipients: string[];
  operator_owner: Owner;
  counts: Record<string, CountSet>;
  counts_by_rule: Record<string, number>;
  actionable: Record<string, unknown>[];
  nudges: Record<string, unknown>[];
  duty_officer_duplicate_review: (DutyOfficerDuplicateProof & { id: string })[];
  disposal_plan: { id: string; recipient: string; rule_id: string; reason: string }[];
  disposal_results: { id: string; ok: boolean; reason: string | null }[];
  alerts: AlertRow[];
  content_hash: string;
  last_run_at: string;
  run_file: string | null;
}

interface ReaderState {
  last_run_at?: string;
  content_hash?: string;
  run_file?: string | null;
  last_alert_at?: Record<string, string>;
  cursors?: Record<string, number>;
  rotation?: number;
}

export interface InboxListFilters {
  recipient: string;
  status: 'queued';
  limit: number;
  afterSeq?: number;
}

export type ListedInboxMessage = InboxMessage & { cursor_seq?: number };

export interface InboxReaderDeps {
  now?: () => Date;
  root?: string;
  listMessages?: (filters: InboxListFilters) => Promise<ListedInboxMessage[]>;
  disposeMessageByMachine?: (data: {
    id: string;
    actor: string;
    disposition: 'expired';
    requireNoReceipt: true;
  }) => Promise<DispatchMailboxResult | { ok: false; reason: string }>;
  registerWorker?: typeof registerWorker;
  heartbeatWorker?: typeof heartbeatWorker;
  atomicWrite?: (path: string, contents: string) => Promise<void>;
  readText?: (path: string) => Promise<string>;
  appendText?: (path: string, contents: string) => Promise<void>;
  readDutyOfficerSubject?: (issue: DutyOfficerStaleIssue) => Promise<DutyOfficerSubjectEvidence>;
  log?: {
    info: (data: unknown, message?: string) => void;
    warn: (data: unknown, message?: string) => void;
    error: (data: unknown, message?: string) => void;
  };
}

export interface InboxReaderRunResult {
  digest: Digest | null;
  errors: string[];
  skipped_race: number;
}

const realLog = createLogger('dispatch/inbox-reader');

function integer(raw: string | undefined, fallback: number): number {
  const value = Number(raw);
  return Number.isInteger(value) ? value : fallback;
}

function positive(raw: string | undefined, fallback: number): number {
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

export function resolveInboxReaderConfig(
  env: Record<string, string | undefined>,
  logger: Pick<Console, 'warn'> = console
): InboxReaderConfig {
  const intervalRaw = integer(env.INBOX_READER_INTERVAL_MS, 300_000);
  const intervalMs = intervalRaw >= 0 ? intervalRaw : 300_000;
  const mode: Mode = env.INBOX_READER_MODE === 'enforce' ? 'enforce' : 'dry-run';
  if (env.INBOX_READER_MODE && env.INBOX_READER_MODE !== 'dry-run' && mode === 'dry-run') {
    logger.warn(`invalid INBOX_READER_MODE=${env.INBOX_READER_MODE}; using dry-run`);
  }
  const operatorOwner: Owner = env.INBOX_READER_OPERATOR_OWNER === 'reader' ? 'reader' : 'consumer';
  return {
    intervalMs,
    mode,
    maxPerRun: Math.min(500, Math.max(1, integer(env.INBOX_READER_MAX_PER_RUN, 500))),
    minAgeMs: Math.max(600_000, integer(env.INBOX_READER_MIN_AGE_MS, 600_000)),
    operatorOwner,
    recipients: operatorOwner === 'reader' ? ['xo', 'operator'] : ['xo'],
    actionableAlertHours: positive(env.INBOX_READER_ACTIONABLE_ALERT_HOURS, 24),
    gapAlertHours: positive(env.INBOX_READER_GAP_ALERT_HOURS, 2),
    alertRepeatHours: positive(env.INBOX_READER_ALERT_REPEAT_HOURS, 6),
    retentionDays: Math.max(1, integer(env.INBOX_READER_RETENTION_DAYS, 14)),
  };
}

export function shouldStartOperatorInboxConsumer(env: Record<string, string | undefined>): boolean {
  return resolveInboxReaderConfig(env).operatorOwner !== 'reader';
}

async function atomicWrite(path: string, contents: string): Promise<void> {
  const temporary = `${path}.tmp`;
  const handle = await open(temporary, 'w');
  try {
    await handle.writeFile(contents, 'utf8');
    await handle.sync();
  } finally {
    await handle.close();
  }
  await rename(temporary, path);
}

function emptyCounts(): CountSet {
  return {
    listed: 0,
    INFO_DUPLICATE: 0,
    NUDGE: 0,
    ACTIONABLE: 0,
    too_young: 0,
    acked_open: 0,
    skipped: 0,
  };
}

function markdown(digest: Digest): string {
  const lines = [
    '# Dispatch inbox reader',
    '',
    `Last run: ${digest.last_run_at}`,
    `Mode: ${digest.mode}`,
    '',
    '| Recipient | Listed | INFO_DUPLICATE | NUDGE | ACTIONABLE | Too young | Acked open | Skipped |',
    '|---|---:|---:|---:|---:|---:|---:|---:|',
  ];
  for (const recipient of digest.recipients) {
    const count = digest.counts[recipient];
    lines.push(
      `| ${recipient} | ${count.listed} | ${count.INFO_DUPLICATE} | ${count.NUDGE} | ${count.ACTIONABLE} | ${count.too_young} | ${count.acked_open} | ${count.skipped} |`
    );
  }
  lines.push('', '## ACTIONABLE', '');
  const groups = new Map<string, Record<string, unknown>[]>();
  for (const item of digest.actionable) {
    const key = typeof item.subject_key === 'string' ? item.subject_key : 'Unkeyed';
    const values = groups.get(key) ?? [];
    values.push(item);
    groups.set(key, values);
  }
  for (const [key, values] of groups) {
    if (values.length > 1) lines.push(`### ${key}`, '');
    for (const item of values) {
      lines.push(`- ${item.id} (${item.recipient}, ${item.rule_id}): ${item.excerpt}`);
    }
  }
  lines.push('', '## Nudges', '');
  for (const nudge of digest.nudges) {
    lines.push(`- ${nudge.collapse_key} x${nudge.count} (newest ${nudge.newest_created_at})`);
  }
  lines.push('', '## XO duplicate review', '');
  for (const item of digest.duty_officer_duplicate_review) {
    if (item.evidence === 'newer_comment') {
      lines.push(`- ${item.id} ${item.subject_key} newer_comment ${item.comment_created_at}`);
    } else {
      lines.push(`- ${item.id} ${item.subject_key} closed`);
    }
  }
  return `${lines.join('\n')}\n`;
}

function alertKey(kind: string, recipient: string | null): string {
  return `${kind}:${recipient ?? '*'}`;
}

function isSuppressed(
  state: ReaderState,
  kind: string,
  recipient: string | null,
  nowMs: number,
  repeatHours: number
): boolean {
  const previous = state.last_alert_at?.[alertKey(kind, recipient)];
  return Boolean(previous && nowMs - Date.parse(previous) < repeatHours * 3_600_000);
}

function createAlert(
  now: Date,
  kind: string,
  recipient: string | null,
  messages: InboxMessage[],
  detail: string
): AlertRow {
  const sorted = [...messages].sort((a, b) => a.created_at.localeCompare(b.created_at));
  return {
    at: now.toISOString(),
    kind,
    recipient,
    count: messages.length,
    oldest_created_at: sorted[0]?.created_at ?? null,
    ids: sorted.slice(0, 50).map(message => message.id),
    detail,
  };
}

function makeHash(
  classified: { message: InboxMessage; result: InboxClassification }[],
  plan: Digest['disposal_plan']
): string {
  const material = classified
    .map(({ message, result }) => `${message.id}:${result.class}:${result.rule_id}`)
    .sort()
    .concat(plan.map(item => item.id).sort())
    .join('\n');
  return createHash('sha256').update(material).digest('hex');
}

async function readState(
  read: (path: string) => Promise<string>,
  path: string
): Promise<ReaderState> {
  try {
    return JSON.parse(await read(path)) as ReaderState;
  } catch {
    return {};
  }
}

export async function writeDigest(
  digest: Digest,
  root: string,
  writer: (path: string, contents: string) => Promise<void> = atomicWrite,
  runRequired = true
): Promise<void> {
  await mkdir(join(root, 'runs'), { recursive: true });
  if (runRequired && digest.run_file) {
    await writer(join(root, digest.run_file), `${JSON.stringify(digest, null, 2)}\n`);
  }
  await writer(join(root, 'latest.json'), `${JSON.stringify(digest, null, 2)}\n`);
  await writer(join(root, 'latest.md'), markdown(digest));
}

/**
 * Lists every configured recipient within one shared per-run budget.
 *
 * Fair share first: the budget is split across recipients so an earlier
 * mailbox holding a full page of retained ACTIONABLE mail can never starve a
 * later one. Budget a recipient leaves unused is then offered to the others,
 * continuing each keyset walk. The walk position is a per-recipient
 * `cursor_seq` persisted in state.json between runs, so a page that cannot
 * shrink (retained ACTIONABLE rows, or dry-run) no longer hides the rows
 * behind it: the next run resumes after it, and a walk that reaches the tail
 * wraps to the head. The mailbox order rotates each run so a budget smaller
 * than the mailbox count still serves every mailbox. An injected lister that returns no `cursor_seq` gets
 * head-only paging.
 */
async function listAllRecipients(
  list: (filters: InboxListFilters) => Promise<ListedInboxMessage[]>,
  config: InboxReaderConfig,
  cursors: Record<string, number>,
  rotation: number,
  errors: string[]
): Promise<{
  pages: Map<string, { rows: ListedInboxMessage[]; full: boolean }>;
  cursors: Record<string, number>;
}> {
  const recipients = config.recipients;
  const pages = new Map<string, { rows: ListedInboxMessage[]; full: boolean }>();
  const walks = new Map<
    string,
    { position: number | undefined; fromHead: boolean; done: boolean }
  >();
  const nextCursors = new Map<string, number>();
  let remaining = config.maxPerRun;

  const fetchPage = async (recipient: string, limit: number): Promise<void> => {
    const start = cursors[recipient];
    const walk = walks.get(recipient) ?? {
      position: start,
      fromHead: start === undefined,
      done: false,
    };
    walks.set(recipient, walk);
    const page = pages.get(recipient) ?? { rows: [], full: false };
    pages.set(recipient, page);
    if (walk.done) return;
    if (limit <= 0) {
      // No budget reached this mailbox; keep its walk position for next run.
      if (walk.position !== undefined) nextCursors.set(recipient, walk.position);
      return;
    }
    let rows: ListedInboxMessage[];
    try {
      rows = await list({
        recipient,
        status: 'queued',
        limit,
        ...(walk.position === undefined ? {} : { afterSeq: walk.position }),
      });
    } catch (error) {
      errors.push(`list_failed:${recipient}:${(error as Error).message}`);
      throw error;
    }
    const seen = new Set(page.rows.map(row => row.id));
    const fresh = rows.filter(row => !seen.has(row.id));
    page.rows.push(...fresh);
    remaining -= fresh.length;
    page.full = rows.length === limit;
    const last = rows.at(-1)?.cursor_seq;
    const pageable = typeof last === 'number' && Number.isFinite(last);
    if (page.full && pageable) {
      walk.position = last;
      nextCursors.set(recipient, last);
      if (fresh.length === 0) walk.done = true;
    } else if (page.full) {
      // A full page with no resume token cannot advance within this run.
      walk.done = true;
      nextCursors.delete(recipient);
    } else {
      // Reached the tail: the next run starts at the head again.
      nextCursors.delete(recipient);
      if (walk.fromHead) {
        walk.done = true;
      } else {
        walk.position = undefined;
        walk.fromHead = true;
      }
    }
  };

  // Rotate which mailbox is served first (and so receives the extra slots) on
  // every run, so a budget smaller than the mailbox count still reaches all.
  const shift = ((rotation % recipients.length) + recipients.length) % recipients.length;
  const ordered = [...recipients.slice(shift), ...recipients.slice(0, shift)];
  const base = Math.floor(config.maxPerRun / ordered.length);
  const extra = config.maxPerRun % ordered.length;
  for (const [index, recipient] of ordered.entries()) {
    await fetchPage(recipient, Math.min(base + (index < extra ? 1 : 0), remaining));
  }
  for (const recipient of ordered) {
    while (remaining > 0 && !(walks.get(recipient)?.done ?? true)) {
      await fetchPage(recipient, remaining);
    }
  }
  return { pages, cursors: Object.fromEntries(nextCursors) };
}

const COMMENT_PAGE_CAP = 20;

function dutyOfficerGithubTimeoutMs(): number {
  return Math.max(1_000, Number(process.env.DUTY_OFFICER_GITHUB_TIMEOUT_MS) || 15_000);
}

function parseNextLink(header: string | null): string | null {
  if (!header) return null;
  for (const part of header.split(',')) {
    const match = /<([^>]+)>;\s*rel="next"/.exec(part.trim());
    if (match) return match[1];
  }
  return null;
}

function absentDutyOfficerProof(): DutyOfficerSubjectEvidence {
  return { ok: false };
}

async function githubGet(
  url: string,
  fetchImpl?: (url: string) => Promise<Response>
): Promise<Response> {
  const response = fetchImpl
    ? await fetchImpl(url)
    : await serviceGitHubFetchWithPermissionFallback({
        service: 'duty_officer',
        url,
        conditionalGet: true,
        reserveCore: true,
        init: {
          headers: {
            Accept: 'application/vnd.github+json',
            'User-Agent': 'bdc-harness-inbox-reader',
            'X-GitHub-Api-Version': '2022-11-28',
          },
          signal: AbortSignal.timeout(dutyOfficerGithubTimeoutMs()),
        },
      });
  if (!response.ok) throw new Error(`duty_officer_github_http_${response.status}`);
  return response;
}

export async function readDutyOfficerSubjectDefault(
  issue: DutyOfficerStaleIssue,
  fetchImpl?: (url: string) => Promise<Response>
): Promise<DutyOfficerSubjectEvidence> {
  const issueUrl = `https://api.github.com/repos/${encodeURIComponent(issue.owner)}/${encodeURIComponent(issue.repo)}/issues/${issue.number}`;
  const response = await githubGet(issueUrl, fetchImpl);
  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    return absentDutyOfficerProof();
  }
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
    return absentDutyOfficerProof();
  }
  const state = (payload as { state?: unknown; pull_request?: unknown }).state;
  // A closed issue is proof by itself, including when it also has pull_request.
  if (state === 'closed') return { ok: true, state: 'closed', comments: [] };
  if (state !== 'open') return absentDutyOfficerProof();

  let url: string | null = `${issueUrl}/comments?per_page=100`;
  const comments: { body: string; created_at: string }[] = [];
  for (let pageNumber = 1; url !== null; pageNumber += 1) {
    if (pageNumber > COMMENT_PAGE_CAP) return absentDutyOfficerProof();
    const pageResponse = await githubGet(url, fetchImpl);
    let page: unknown;
    try {
      page = await pageResponse.json();
    } catch {
      return absentDutyOfficerProof();
    }
    if (!Array.isArray(page)) return absentDutyOfficerProof();
    for (const raw of page) {
      if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
        return absentDutyOfficerProof();
      }
      const comment = raw as { body?: unknown; created_at?: unknown };
      // A missing body cannot be checked for Duty Officer markers. Coercing it
      // to '' would let that comment prove a newer human reply.
      if (typeof comment.body !== 'string' || typeof comment.created_at !== 'string') {
        return absentDutyOfficerProof();
      }
      comments.push({ body: comment.body, created_at: comment.created_at });
    }
    // An empty page can still carry a next Link. Page length does not end the read.
    const next = parseNextLink(pageResponse.headers.get('link'));
    if (next !== null && pageNumber >= COMMENT_PAGE_CAP) return absentDutyOfficerProof();
    url = next;
  }
  return { ok: true, state: 'open', comments };
}

/** Used by the clock. Explicit operator runs can still request fresh proof. */
export function createDutyOfficerSubjectPoller(
  read = readDutyOfficerSubjectDefault,
  now = Date.now
): typeof readDutyOfficerSubjectDefault {
  const nextPoll = new Map<string, number>();
  return async (issue, fetchImpl) => {
    const key = `${issue.owner.toLowerCase()}/${issue.repo.toLowerCase()}#${issue.number}`;
    if ((nextPoll.get(key) ?? 0) > now()) return absentDutyOfficerProof();
    const evidence = await read(issue, fetchImpl);
    if (evidence.ok) {
      nextPoll.delete(key);
      if (nextPoll.size >= 2048) {
        const oldest = nextPoll.keys().next().value;
        if (oldest !== undefined) nextPoll.delete(oldest);
      }
      nextPoll.set(key, now() + 20 * 60_000);
    }
    return evidence;
  };
}

export async function runInboxReader(
  deps: InboxReaderDeps = {},
  config = resolveInboxReaderConfig(process.env)
): Promise<InboxReaderRunResult> {
  const now = deps.now ?? ((): Date => new Date());
  const started = now();
  const root = deps.root ?? join(getArchonHome(), 'inbox-reader');
  const read = deps.readText ?? ((path: string): Promise<string> => Bun.file(path).text());
  const writer = deps.atomicWrite ?? atomicWrite;
  const append =
    deps.appendText ??
    ((path: string, text: string): Promise<void> => appendFile(path, text, 'utf8'));
  const list =
    deps.listMessages ??
    ((filters: InboxListFilters): Promise<ListedInboxMessage[]> =>
      listMessagesBySeqCursor({ ...filters, openOnly: true }));
  const dispose = deps.disposeMessageByMachine ?? disposeMessageByMachine;
  const register = deps.registerWorker ?? registerWorker;
  const heartbeat = deps.heartbeatWorker ?? heartbeatWorker;
  const logger = deps.log ?? realLog;
  const readSubject = deps.readDutyOfficerSubject ?? readDutyOfficerSubjectDefault;
  const evidenceCache = new Map<string, DutyOfficerSubjectEvidence>();
  let coreReserved = false;
  const evidenceFor = async (issue: DutyOfficerStaleIssue): Promise<DutyOfficerSubjectEvidence> => {
    const key = `${issue.owner.toLowerCase()}/${issue.repo.toLowerCase()}#${issue.number}`;
    const cached = evidenceCache.get(key);
    if (cached) return cached;
    if (coreReserved) return absentDutyOfficerProof();
    let evidence: DutyOfficerSubjectEvidence;
    try {
      evidence = await readSubject(issue);
    } catch (error) {
      const errorName = error instanceof Error ? error.name : 'Error';
      coreReserved = error instanceof GitHubCoreQuotaReservedError;
      if (coreReserved) logger.info({}, 'duty_officer_subject_reads_deferred_for_core_quota');
      else {
        logger.warn(
          { owner: issue.owner, repo: issue.repo, number: issue.number, errorName },
          'duty_officer_subject_lookup_failed'
        );
      }
      evidence = { ok: false };
    }
    if (!evidence.ok) evidence = { ok: false };
    evidenceCache.set(key, evidence);
    return evidence;
  };
  const classifyListedMessage = async (message: InboxMessage): Promise<InboxClassification> => {
    if (!isDutyOfficerEscalation(message)) return classifyInboxMessage(message);
    const issue = parseGithubSubject(message.subject_key);
    if (!issue) return classifyInboxMessage(message);
    return classifyInboxMessage(message, await evidenceFor(issue));
  };
  const errors: string[] = [];
  let skippedRace = 0;
  let digest: Digest | null = null;
  try {
    try {
      await register({
        worker_id: INBOX_READER_WORKER_ID,
        host: process.env.HOSTNAME ?? 'in-process',
        capabilities: { task_types: ['agent_message', 'run_report'], principal: 'inbox-reader' },
        max_concurrency: 1,
      });
    } catch (error) {
      const message = `register_failed:${(error as Error).message}`;
      errors.push(message);
      logger.error({ error }, message);
    }
    await mkdir(join(root, 'runs'), { recursive: true });
    const state = await readState(read, join(root, 'state.json'));
    const counts: Record<string, CountSet> = {};
    const countsByRule: Record<string, number> = {};
    const classified: { message: InboxMessage; result: InboxClassification }[] = [];
    const pageInfo: { recipient: string; full: boolean }[] = [];
    const listed = await listAllRecipients(
      list,
      config,
      state.cursors ?? {},
      state.rotation ?? 0,
      errors
    );
    const nextCursors = listed.cursors;
    for (const recipient of config.recipients) {
      counts[recipient] = emptyCounts();
      const page = listed.pages.get(recipient);
      if (!page) continue;
      counts[recipient].listed = page.rows.length;
      pageInfo.push({ recipient, full: page.full });
      for (const message of page.rows) {
        if (
          message.status !== 'queued' ||
          message.route_disposition !== null ||
          message.addressed_at !== null
        ) {
          counts[recipient].skipped += 1;
          continue;
        }
        const result = await classifyListedMessage(message);
        classified.push({ message, result });
        counts[recipient][result.class] += 1;
        countsByRule[result.rule_id] = (countsByRule[result.rule_id] ?? 0) + 1;
      }
    }
    const actionable: Digest['actionable'] = [];
    const plan: Digest['disposal_plan'] = [];
    const dutyOfficerReview: Digest['duty_officer_duplicate_review'] = [];
    const nudgeMap = new Map<
      string,
      { recipient: string; collapse_key: string; ids: string[]; dates: string[] }
    >();
    for (const { message, result } of classified) {
      if (result.class === 'ACTIONABLE') {
        actionable.push({
          id: message.id,
          recipient: message.recipient,
          sender: message.sender,
          task_type: message.task_type,
          priority: message.priority ?? 'normal',
          subject_key: message.subject_key,
          created_at: message.created_at,
          age_hours: Math.max(0, (started.getTime() - Date.parse(message.created_at)) / 3_600_000),
          rule_id: result.rule_id,
          reason: result.reason,
          excerpt: message.body.replace(/\r?\n/g, ' ').slice(0, 200),
        });
        continue;
      }
      if (result.class === 'NUDGE') {
        const key = `${message.recipient}:${result.collapse_key}`;
        const group = nudgeMap.get(key) ?? {
          recipient: message.recipient,
          collapse_key: result.collapse_key ?? '',
          ids: [],
          dates: [],
        };
        group.ids.push(message.id);
        group.dates.push(message.created_at);
        nudgeMap.set(key, group);
      }
      const dutyOfficerDuplicate = result.rule_id === 'info_duty_officer_duplicate';
      if (dutyOfficerDuplicate && message.acknowledged_at === null && result.duty_officer_proof) {
        dutyOfficerReview.push({
          id: message.id,
          subject_key: result.duty_officer_proof.subject_key,
          evidence: result.duty_officer_proof.evidence,
          comment_created_at: result.duty_officer_proof.comment_created_at,
        });
      }
      if (message.acknowledged_at !== null) {
        counts[message.recipient].acked_open += 1;
      } else if (started.getTime() - Date.parse(message.created_at) < config.minAgeMs) {
        counts[message.recipient].too_young += 1;
      } else if (!dutyOfficerDuplicate) {
        const number = result.rule_id.startsWith('info_review')
          ? 'R1'
          : result.rule_id.startsWith('info_submit')
            ? 'R2'
            : result.rule_id.startsWith('info_ingest')
              ? 'R3'
              : result.rule_id.startsWith('nudge_taskmaster')
                ? 'R4'
                : result.rule_id === 'info_merge_notice'
                  ? 'R6'
                  : 'R5';
        plan.push({
          id: message.id,
          recipient: message.recipient,
          rule_id: result.rule_id,
          reason: `inbox-reader ${number} ${result.rule_id}: ${result.reason}`,
        });
      }
    }
    const alerts: AlertRow[] = [];
    for (const recipient of config.recipients) {
      const stale = classified
        .filter(
          item =>
            item.message.recipient === recipient &&
            item.result.class === 'ACTIONABLE' &&
            item.message.acknowledged_at === null &&
            started.getTime() - Date.parse(item.message.created_at) >
              config.actionableAlertHours * 3_600_000
        )
        .map(item => item.message);
      if (
        stale.length > 0 &&
        !isSuppressed(
          state,
          'actionable_stale',
          recipient,
          started.getTime(),
          config.alertRepeatHours
        )
      ) {
        alerts.push(
          createAlert(
            started,
            'actionable_stale',
            recipient,
            stale,
            'unread actionable mail is stale'
          )
        );
      }
    }
    if (
      state.last_run_at &&
      started.getTime() - Date.parse(state.last_run_at) > config.gapAlertHours * 3_600_000 &&
      !isSuppressed(state, 'reader_gap', null, started.getTime(), config.alertRepeatHours)
    ) {
      alerts.push(
        createAlert(started, 'reader_gap', null, [], `previous run was ${state.last_run_at}`)
      );
    }
    const nudges = [...nudgeMap.values()].map(group => ({
      recipient: group.recipient,
      collapse_key: group.collapse_key,
      count: group.ids.length,
      newest_created_at: [...group.dates].sort().at(-1),
      oldest_created_at: [...group.dates].sort()[0],
      ids: group.ids,
    }));
    const hash = makeHash(classified, plan);
    const runId = randomUUID();
    const stamp = started
      .toISOString()
      .replace(/[-:]/g, '')
      .replace(/\.\d{3}/, '');
    const runFile = `runs/${stamp}-${runId}.json`;
    let runRequired =
      (config.mode === 'enforce' && plan.length > 0) ||
      alerts.length > 0 ||
      state.content_hash !== hash;
    digest = {
      run_id: runId,
      started_at: started.toISOString(),
      finished_at: now().toISOString(),
      mode: config.mode,
      recipients: config.recipients,
      operator_owner: config.operatorOwner,
      counts,
      counts_by_rule: countsByRule,
      actionable,
      nudges,
      duty_officer_duplicate_review: dutyOfficerReview,
      disposal_plan: plan,
      disposal_results: [],
      alerts: [...alerts],
      content_hash: hash,
      last_run_at: started.toISOString(),
      run_file: runRequired ? runFile : null,
    };
    let disposalAuthorized = true;
    try {
      await writeDigest(digest, root, writer, runRequired);
      const latest = JSON.parse(await read(join(root, 'latest.json'))) as Digest;
      const artifacts = [latest];
      if (runRequired) artifacts.push(JSON.parse(await read(join(root, runFile))) as Digest);
      for (const artifact of artifacts) {
        const ids = new Set(artifact.disposal_plan.map(item => item.id));
        if (plan.some(item => !ids.has(item.id)))
          throw new Error('disposal_plan_readback_mismatch');
      }
    } catch (error) {
      disposalAuthorized = false;
      errors.push(`digest_write_failed:${(error as Error).message}`);
      logger.error({ error }, 'digest_write_failed');
    }
    const successes: Record<string, number> = {};
    if (config.mode === 'enforce' && disposalAuthorized) {
      for (const item of plan) {
        const result = await dispose({
          id: item.id,
          actor: INBOX_READER_ACTOR,
          disposition: 'expired',
          requireNoReceipt: true,
        });
        digest.disposal_results.push({
          id: item.id,
          ok: result.ok,
          reason: result.ok ? null : result.reason,
        });
        if (result.ok) {
          successes[item.recipient] = (successes[item.recipient] ?? 0) + 1;
        } else if (['already_disposed', 'not_found', 'receipt_present'].includes(result.reason)) {
          skippedRace += 1;
        } else {
          errors.push(`dispose_failed:${item.id}:${result.reason}`);
          if (result.reason === 'machine_actor_conflict') {
            logger.error({ id: item.id, reason: result.reason }, 'machine_actor_conflict');
            break;
          }
        }
      }
    }
    for (const page of pageInfo) {
      if (!page.full) continue;
      const stuck = config.mode === 'dry-run' || (successes[page.recipient] ?? 0) === 0;
      if (
        stuck &&
        !isSuppressed(
          state,
          'page_not_advancing',
          page.recipient,
          started.getTime(),
          config.alertRepeatHours
        )
      ) {
        const count = counts[page.recipient];
        alerts.push(
          createAlert(
            started,
            'page_not_advancing',
            page.recipient,
            [],
            `mode=${config.mode}; cursor=${nextCursors[page.recipient] ?? 'head'}; INFO_DUPLICATE=${count.INFO_DUPLICATE}, NUDGE=${count.NUDGE}, ACTIONABLE=${count.ACTIONABLE}`
          )
        );
      }
    }
    digest.alerts = alerts;
    if (alerts.length > 0 && !runRequired) {
      runRequired = true;
      digest.run_file = runFile;
    }
    for (const alert of alerts)
      await append(join(root, 'alerts.jsonl'), `${JSON.stringify(alert)}\n`);
    try {
      await writeDigest(digest, root, writer, runRequired);
    } catch (error) {
      errors.push(`digest_final_write_failed:${(error as Error).message}`);
      logger.error({ error }, 'digest_final_write_failed');
    }
    const lastAlertAt = { ...(state.last_alert_at ?? {}) };
    for (const alert of alerts) lastAlertAt[alertKey(alert.kind, alert.recipient)] = alert.at;
    await writer(
      join(root, 'state.json'),
      `${JSON.stringify({ last_run_at: started.toISOString(), content_hash: hash, run_file: digest.run_file, last_alert_at: lastAlertAt, cursors: nextCursors, rotation: (state.rotation ?? 0) + 1 }, null, 2)}\n`
    );
    const cutoff = started.getTime() - config.retentionDays * 86_400_000;
    for (const file of await readdir(join(root, 'runs'))) {
      const match = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z-/.exec(file);
      const parsed = match
        ? Date.parse(`${match[1]}-${match[2]}-${match[3]}T${match[4]}:${match[5]}:${match[6]}Z`)
        : Number.NaN;
      if (Number.isFinite(parsed) && parsed < cutoff) await unlink(join(root, 'runs', file));
    }
  } catch (error) {
    if (!errors.some(item => item.includes((error as Error).message))) {
      errors.push(`run_failed:${(error as Error).message}`);
    }
    logger.error({ error }, 'inbox_reader_run_failed');
  } finally {
    try {
      await heartbeat({ worker_id: INBOX_READER_WORKER_ID });
    } catch (error) {
      errors.push(`heartbeat_failed:${(error as Error).message}`);
    }
  }
  return { digest, errors, skipped_race: skippedRace };
}

export function buildReportFromSurfaceLines(lines: string[]): {
  counts: Record<InboxClass, number>;
  parse_errors: number;
  rows: { id: string; class: InboxClass; rule_id: string }[];
} {
  const counts: Record<InboxClass, number> = { INFO_DUPLICATE: 0, NUDGE: 0, ACTIONABLE: 0 };
  const rows: { id: string; class: InboxClass; rule_id: string }[] = [];
  let parseErrors = 0;
  for (const line of lines) {
    if (!line.trim()) continue;
    try {
      const entry = JSON.parse(line) as Record<string, unknown>;
      if (
        !['messageId', 'sender', 'taskType', 'originalBody', 'createdAt'].every(
          field => typeof entry[field] === 'string'
        )
      )
        throw new Error('invalid_surface_entry');
      const result = classifyInboxMessage({
        id: entry.messageId as string,
        sender: entry.sender as string,
        task_type: entry.taskType as DispatchMessage['task_type'],
        recipient: 'operator',
        body: entry.originalBody as string,
        subject_key: null,
        created_at: entry.createdAt as string,
        status: 'queued',
        acknowledged_at: null,
        addressed_at: null,
        route_disposition: null,
      });
      counts[result.class] += 1;
      rows.push({ id: entry.messageId as string, class: result.class, rule_id: result.rule_id });
    } catch {
      parseErrors += 1;
    }
  }
  return { counts, parse_errors: parseErrors, rows };
}

let timer: ReturnType<typeof setInterval> | undefined;

export function stopInboxReader(): void {
  if (timer) clearInterval(timer);
  timer = undefined;
}

export function startInboxReader(deps: InboxReaderDeps = {}): void {
  if (timer !== undefined) return;
  const config = resolveInboxReaderConfig(process.env);
  if (config.intervalMs === 0) return;
  const readDutyOfficerSubject = deps.readDutyOfficerSubject ?? createDutyOfficerSubjectPoller();
  let inFlight = false;
  const tick = async (): Promise<void> => {
    if (inFlight) return;
    inFlight = true;
    try {
      await runInboxReader({ ...deps, readDutyOfficerSubject }, config);
    } finally {
      inFlight = false;
    }
  };
  timer = setInterval(() => void tick(), config.intervalMs);
  timer.unref?.();
  void tick();
}
