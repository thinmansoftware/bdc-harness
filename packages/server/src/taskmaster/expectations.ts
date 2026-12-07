import { createLogger } from '@archon/paths';
import { getDatabase } from '@archon/core';
import {
  createAuthenticatedMessage,
  findRepeatSuppressor,
  getMessage,
  type CreateAuthenticatedMessageData,
  type DispatchMessage,
} from '@archon/core/db/dispatch';
import * as taskmasterDb from '@archon/core/db/taskmaster';
import { serviceGitHubFetchWithPermissionFallback } from '@archon/core/github/request';
import { readCascadeRecordById } from '@archon/smart-cauldron/frontier-approval';

const log = createLogger('taskmaster/expectations');
const DEFAULT_RETRY_DELAY_MS = 15 * 60 * 1000;

/** Closed vocabulary for an unproven cascade. The message is the code alone. */
export const CASCADE_EVIDENCE_CAUSES = [
  'missing_cascade_record',
  'invalid_cascade_scope',
  'unproven_workflow_run',
  'cascade_record_io_error',
  'cascade_evidence_query_error',
] as const;

export type CascadeEvidenceCause = (typeof CASCADE_EVIDENCE_CAUSES)[number];

const CASCADE_EVIDENCE_CAUSE_LIST: readonly string[] = CASCADE_EVIDENCE_CAUSES;

function closedCascadeEvidenceCause(error: unknown): CascadeEvidenceCause {
  const message = error instanceof Error ? error.message : '';
  return CASCADE_EVIDENCE_CAUSE_LIST.includes(message)
    ? (message as CascadeEvidenceCause)
    : 'cascade_record_io_error';
}

function isMissingCascadeFile(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code: unknown }).code === 'ENOENT'
  );
}

export type EvidenceSpec =
  | { kind: 'issue_comment_exists'; repo: string; number: number; author?: string; marker?: string }
  | { kind: 'label_present'; repo: string; number: number; label: string }
  | { kind: 'pr_opened'; repo: string; head_branch?: string; title_prefix?: string }
  | { kind: 'lease_holder_is'; name: string }
  | { kind: 'dispatch_reply_exists'; correlation_id: string; classification?: string }
  | {
      kind: 'db_row_exists';
      table: string;
      /**
       * Column predicates. A scalar is an equality test; `null` is an IS NULL
       * test (SQL NULL never satisfies `column = $n`, so a null predicate
       * rendered as equality is always absent -- review finding [minor]); an
       * array is an IN test, which is how a "terminal successful outcome"
       * predicate is expressed without a bespoke evidence kind.
       */
      where: Record<string, EvidenceScalar | readonly EvidenceScalar[] | null>;
    };

type EvidenceScalar = string | number | boolean;

/** Loop-owned evidence only; the public registration schema retains six kinds. */
export type InternalEvidenceSpec =
  | EvidenceSpec
  | {
      kind: 'cascade_workflow_completed';
      cascadeId: string;
      woId: string;
      project: string;
    };

export interface EvidenceResult {
  ok: boolean;
  pointer: string | null;
}

export interface CascadeEvidenceDeps {
  readCascade?: typeof readCascadeRecordById;
  query?: ExpectationDeps['query'];
  /** Production uses the module logger. Tests pass a spy that records only the cause. */
  log?: { warn: (fields: { cause: CascadeEvidenceCause }, message: string) => void };
}

/** Exact bound run evidence shared by grading and the loop-owned completion check. */
export async function readCascadeWorkflowEvidence(
  identity: { cascadeId: string; woId: string; project: string | undefined },
  deps: CascadeEvidenceDeps = {}
): Promise<{
  earliestRunId: string;
  completedRunId: string | null;
  status: string;
  prOpened: boolean;
}> {
  try {
    if (
      [identity.cascadeId, identity.woId, identity.project].some(
        value => typeof value !== 'string' || !value.trim()
      )
    )
      throw new Error('invalid_cascade_scope');
    const read = deps.readCascade ?? readCascadeRecordById;
    const query =
      deps.query ??
      // Generic query results preserve the existing database dependency contract.
      // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters
      (<T>(sql: string, params?: unknown[]): Promise<{ rows: readonly T[] }> =>
        getDatabase().query<T>(sql, params));
    const visited = new Set<string>();
    const runs = new Map<string, string>();
    let cascadeId: string | null = identity.cascadeId;
    while (cascadeId !== null) {
      // Follow explicit approval links only; bounded even for corrupted records.
      if (visited.has(cascadeId) || visited.size >= 8) throw new Error('invalid_cascade_scope');
      visited.add(cascadeId);
      let record: Awaited<ReturnType<typeof read>>;
      try {
        record = await read(cascadeId);
      } catch (error) {
        throw new Error(
          isMissingCascadeFile(error) ? 'missing_cascade_record' : 'cascade_record_io_error'
        );
      }
      if (record == null) throw new Error('missing_cascade_record');
      if (
        record.cascadeId !== cascadeId ||
        record.woId !== identity.woId ||
        record.project !== identity.project ||
        typeof record.request?.dryRun !== 'boolean' ||
        record.request.dryRun ||
        !Array.isArray(record.attempts)
      )
        throw new Error('invalid_cascade_scope');
      for (const attempt of record.attempts) {
        if (!attempt || typeof attempt.workflowName !== 'string' || !attempt.workflowName)
          throw new Error('invalid_cascade_scope');
        if (attempt.runId === null) continue;
        if (typeof attempt.runId !== 'string' || !attempt.runId.trim())
          throw new Error('invalid_cascade_scope');
        const prior = runs.get(attempt.runId);
        if (prior !== undefined && prior !== attempt.workflowName)
          throw new Error('invalid_cascade_scope');
        runs.set(attempt.runId, attempt.workflowName);
      }
      if (
        record.frontierApproval !== undefined &&
        (!record.frontierApproval ||
          typeof record.frontierApproval !== 'object' ||
          !Object.hasOwn(record.frontierApproval, 'resumeCascadeId'))
      )
        throw new Error('invalid_cascade_scope');
      const resume: unknown = record.frontierApproval?.resumeCascadeId;
      if (resume !== undefined && resume !== null && (typeof resume !== 'string' || !resume.trim()))
        throw new Error('invalid_cascade_scope');
      cascadeId = resume ?? null;
    }
    // A valid admission without an actual workflow ID is still not ready.
    if (runs.size === 0) throw new Error('unproven_workflow_run');
    let firstRunId: string | undefined;
    let status: string | undefined;
    let completed = false;
    let completedRunId: string | null = null;
    let prOpened = false;
    for (const [runId, workflowName] of runs) {
      let result: {
        rows: readonly {
          id: string;
          workflow_name: string;
          status: string;
          metadata: string | null;
        }[];
      };
      try {
        result = await query<{
          id: string;
          workflow_name: string;
          status: string;
          metadata: string | null;
        }>(
          'SELECT id, workflow_name, status, metadata FROM remote_agent_workflow_runs WHERE id = $1 AND workflow_name = $2',
          [runId, workflowName]
        );
      } catch {
        throw new Error('cascade_evidence_query_error');
      }
      const row = result.rows[0];
      if (
        result.rows.length !== 1 ||
        row?.id !== runId ||
        row.workflow_name !== workflowName ||
        typeof row.status !== 'string' ||
        !row.status
      )
        throw new Error('unproven_workflow_run');
      firstRunId ??= runId;
      status = row.status;
      completed ||= row.status === 'completed';
      if (row.status === 'completed') completedRunId ??= runId;
      try {
        // Preserve existing PR metadata semantics; this phase changes ownership
        // binding, not the metadata producer's evidence contract.
        const metadata = JSON.parse(row.metadata ?? '{}') as Record<string, unknown>;
        prOpened ||= Boolean(metadata.prUrl ?? metadata.pr_url ?? metadata.pullRequestUrl);
      } catch {
        // Malformed metadata proves no PR; known workflow status stays usable.
      }
    }
    if (!firstRunId || !status) throw new Error('unproven_workflow_run');
    return {
      earliestRunId: firstRunId,
      completedRunId,
      status: completed ? 'completed' : status,
      prOpened,
    };
  } catch (error) {
    // Fresh closed code only. Callers keep the fail-closed hold and see no upstream text.
    const code = closedCascadeEvidenceCause(error);
    if (deps.log) deps.log.warn({ cause: code }, code);
    else log.warn({ cause: code }, code);
    throw new Error(code);
  }
}

export interface ExpectationDeps {
  readCascade?: typeof readCascadeRecordById;
  fetch?: typeof fetch;
  // Generic result typing keeps evidence implementations free of unsafe casts.
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters
  query?: <T>(sql: string, params?: unknown[]) => Promise<{ rows: readonly T[] }>;
  listDueExpectations?: typeof taskmasterDb.listDueExpectations;
  /**
   * The transition hooks report whether THIS caller won the conditional UPDATE.
   * `undefined` is accepted so a double that does not model contention still
   * compiles; only an explicit `false` is treated as a lost race, so an
   * unmodelled double behaves as the sole writer it is.
   */
  markMet?: (id: string, evidencePointer: string) => Promise<boolean | undefined>;
  markFailed?: (id: string) => Promise<boolean | undefined>;
  claimRedispatchAttempt?: typeof taskmasterDb.claimRedispatchAttempt;
  /**
   * Claims the recovery replay and moves the evidence deadline in one write.
   * `undefined` is accepted so a double that does not model contention still
   * compiles; only an explicit `false` is treated as a lost claim.
   */
  claimRecoveryReplay?: (
    id: string,
    expectedRetries: number,
    dueAt: string,
    expectedDueAt: string
  ) => Promise<boolean | undefined>;
  /**
   * Claims the right to send the operator escalation by moving the row to the
   * intermediate non-terminal 'escalating' state. Exclusive, so a worker that
   * loses it never sends.
   */
  claimEscalation?: (id: string, evidencePointer?: string) => Promise<boolean | undefined>;
  markEscalated?: (id: string, evidencePointer?: string) => Promise<boolean | undefined>;
  markGivenUp?: (id: string, reason: string) => Promise<boolean | undefined>;
  getMessage?: (id: string) => Promise<DispatchMessage | null>;
  createTask?: typeof createAuthenticatedMessage;
  /**
   * Existence probe for an already-claimed attempt's deterministic key. Returns
   * null when no taskmaster-sent dispatch row carries that key, which is the
   * signal that a claimed attempt was never actually sent.
   */
  findEffectByIdempotencyKey?: (
    key: string
  ) => Promise<{ id: string; status: string; createdAt: string } | null>;
  /**
   * WO-HARNESS-XO-MAILBOX-LIFECYCLE-01 (decision D1): the open row that the
   * dispatch cooldown would let suppress this retry, or null. A suppressed
   * retry writes no row under its key, so the key probe alone would mistake it
   * for a crashed attempt and replay it every tick instead of counting it.
   */
  findRepeatSuppressor?: (data: CreateAuthenticatedMessageData) => Promise<{ id: string } | null>;
  checkEvidence?: (spec: EvidenceSpec) => Promise<EvidenceResult>;
  retryDelayMs?: number;
}

/**
 * Page cap for the issue-comment evidence read. 20 pages x 100 = 2000 comments,
 * far beyond any real WO thread, so the cap should never bind in practice --
 * it exists so a pathological issue cannot spend the whole GitHub rate budget
 * on one expectation check.
 *
 * Exhausting it raises EvidenceProbeCapped rather than returning absence: see
 * that class for why "we stopped looking" must never be reported as "it is not
 * there".
 */
const MAX_COMMENT_PAGES = 20;

/**
 * The probe gave up before it could answer. UNKNOWN, not absent.
 *
 * A capped pagination read has NOT proven the evidence missing -- it has only
 * proven that we stopped looking while GitHub was still offering pages. The two
 * are indistinguishable in a bare `{ ok: false }`, and the difference is
 * expensive: absence drives a redispatch or an operator escalation, so
 * reporting a cap as absence sends duplicate work, or wakes a human, for an
 * expectation whose evidence may well exist one page further on.
 *
 * Thrown so the supervisor's existing catch treats it exactly as it treats the
 * recovery probe's UNKNOWN: log, leave the row active and untouched, and retry
 * on the next tick. It is caught inside the per-expectation loop, so it never
 * escapes the tick or stops the other expectations from being checked.
 */
export class EvidenceProbeCapped extends Error {
  constructor(
    readonly repo: string,
    readonly issueNumber: number,
    readonly pagesRead: number
  ) {
    super(
      `expectation_evidence_probe_capped:${repo}#${String(issueNumber)}:` +
        `${String(pagesRead)} pages read with a next page still advertised`
    );
    this.name = 'EvidenceProbeCapped';
  }
}

/**
 * Next page URL from a GitHub `Link` header, or null on the last page.
 *
 * Following the server's own rel="next" is preferred over synthesizing
 * `&page=N`: GitHub owns the cursor semantics, and the header is the documented
 * contract for when pagination has ended.
 */
export function nextPageUrl(linkHeader: string | null | undefined): string | null {
  if (!linkHeader) return null;
  for (const part of linkHeader.split(',')) {
    const match = /^\s*<([^>]+)>\s*;\s*(.+)$/.exec(part);
    // The value must TERMINATE at next: rel="nextish" is a different relation,
    // and a loose match would follow the wrong link.
    if (match && /\brel\s*=\s*(?:"next"|next)\s*(?:;|$)/.test(match[2] ?? ''))
      return match[1] ?? null;
  }
  return null;
}

export async function checkEvidence(
  spec: EvidenceSpec,
  deps: Pick<ExpectationDeps, 'fetch' | 'query'> = {}
): Promise<EvidenceResult> {
  const fetchImpl = deps.fetch ?? fetch;
  const query =
    deps.query ??
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters
    (<T>(sql: string, params?: unknown[]): Promise<{ rows: readonly T[] }> =>
      getDatabase().query<T>(sql, params));
  if (spec.kind === 'issue_comment_exists') {
    // PAGINATE. A single per_page=100 read reported qualifying evidence on any
    // busy issue as ABSENT -- and absence here is not benign: it drives a
    // redispatch or an operator escalation for work that actually succeeded.
    // Long-running WO issues routinely pass 100 comments, so this was a live
    // wrong-answer path, not a theoretical one.
    let url: string | null =
      `https://api.github.com/repos/${spec.repo}/issues/${spec.number}/comments?per_page=100`;
    for (let page = 1; url && page <= MAX_COMMENT_PAGES; page += 1) {
      const response = await serviceGitHubFetchWithPermissionFallback({
        service: 'taskmaster',
        fetch: fetchImpl,
        url,
      });
      if (!response.ok) throw new Error(`expectation_github_read_failed:${response.status}`);
      const comments = (await response.json()) as {
        html_url?: string;
        body?: string;
        user?: { login?: string };
      }[];
      const match = comments.find(
        comment =>
          (!spec.author || comment.user?.login?.toLowerCase() === spec.author.toLowerCase()) &&
          (!spec.marker || comment.body?.includes(spec.marker))
      );
      // Stop on the first match: the remaining pages cannot change the answer,
      // and every skipped request is GitHub rate budget preserved.
      if (match) return { ok: true, pointer: match.html_url ?? null };
      const next = nextPageUrl(response.headers.get('link'));
      // No next page: the search really is exhausted, so absence is PROVEN.
      if (!next) return { ok: false, pointer: null };
      url = next;
      if (page === MAX_COMMENT_PAGES) {
        // A next page is still advertised and we are out of budget, so the
        // answer is UNKNOWN. Raising it routes to the supervisor's
        // do-nothing-this-tick path instead of asserting a false absence that
        // would redispatch or escalate.
        log.warn(
          {
            repo: spec.repo,
            number: spec.number,
            pagesRead: MAX_COMMENT_PAGES,
            reason: 'comment pagination cap reached with a next page still advertised',
          },
          'taskmaster.expectation_evidence_probe_capped'
        );
        throw new EvidenceProbeCapped(spec.repo, spec.number, MAX_COMMENT_PAGES);
      }
    }
    return { ok: false, pointer: null };
  }
  if (spec.kind === 'label_present') {
    const response = await serviceGitHubFetchWithPermissionFallback({
      service: 'taskmaster',
      fetch: fetchImpl,
      url: `https://api.github.com/repos/${spec.repo}/issues/${spec.number}`,
    });
    if (!response.ok) throw new Error(`expectation_github_read_failed:${response.status}`);
    const issue = (await response.json()) as {
      html_url?: string;
      labels?: (string | { name?: string })[];
    };
    const ok = (issue.labels ?? []).some(
      label =>
        (typeof label === 'string' ? label : label.name)?.toLowerCase() === spec.label.toLowerCase()
    );
    return { ok, pointer: ok ? (issue.html_url ?? null) : null };
  }
  if (spec.kind === 'pr_opened') {
    if (!/^[A-Za-z0-9_-]+\/[A-Za-z0-9_.-]+$/.test(spec.repo) || spec.head_branch?.includes(':'))
      throw new Error('expectation_pr_scope_unknown');
    const endpoint = `/repos/${spec.repo}/pulls`;
    let url: string | null =
      `https://api.github.com${endpoint}?state=open&per_page=100&sort=created&direction=asc&page=1`;
    const identities = new Map<number, string>();
    let pointer: string | null = null;
    for (let page = 1; url && page <= 100; page++) {
      const parsed = new URL(url);
      if (
        parsed.origin !== 'https://api.github.com' ||
        parsed.pathname !== endpoint ||
        parsed.username ||
        parsed.password ||
        parsed.hash ||
        parsed.searchParams.get('state') !== 'open' ||
        parsed.searchParams.get('per_page') !== '100' ||
        parsed.searchParams.get('sort') !== 'created' ||
        parsed.searchParams.get('direction') !== 'asc' ||
        parsed.searchParams.get('page') !== String(page) ||
        [...parsed.searchParams.keys()].length !== 5 ||
        ['state', 'per_page', 'sort', 'direction', 'page'].some(
          key => parsed.searchParams.getAll(key).length !== 1
        )
      )
        throw new Error('expectation_pr_pagination_invalid');
      const response = await serviceGitHubFetchWithPermissionFallback({
        service: 'taskmaster',
        fetch: fetchImpl,
        resource: 'core',
        url,
      });
      if (!response.ok) throw new Error(`expectation_github_read_failed:${response.status}`);
      const rows: unknown = await response.json();
      if (!Array.isArray(rows) || rows.length > 100) throw new Error('expectation_pr_page_invalid');
      for (const value of rows) {
        if (!value || typeof value !== 'object') throw new Error('expectation_pr_row_invalid');
        const row = value as Record<string, unknown>;
        const headRef =
          typeof row.head === 'object' && row.head !== null
            ? (row.head as Record<string, unknown>).ref
            : undefined;
        if (
          typeof row.number !== 'number' ||
          !Number.isSafeInteger(row.number) ||
          row.number <= 0 ||
          row.state !== 'open' ||
          typeof row.title !== 'string' ||
          typeof row.html_url !== 'string' ||
          (spec.head_branch && (typeof headRef !== 'string' || !headRef.trim()))
        )
          throw new Error('expectation_pr_row_invalid');
        const evidenceUrl = new URL(row.html_url);
        if (
          evidenceUrl.origin !== 'https://github.com' ||
          evidenceUrl.username ||
          evidenceUrl.password ||
          evidenceUrl.pathname.toLowerCase() !== `/${spec.repo}/pull/${row.number}`.toLowerCase() ||
          evidenceUrl.search ||
          evidenceUrl.hash
        )
          throw new Error('expectation_pr_pointer_invalid');
        const identity = JSON.stringify([row.state, row.title, row.html_url, headRef ?? null]);
        if (identities.has(row.number) && identities.get(row.number) !== identity)
          throw new Error('expectation_pr_identity_conflict');
        identities.set(row.number, identity);
        if (
          !pointer &&
          (!spec.head_branch || headRef === spec.head_branch) &&
          (!spec.title_prefix || row.title.startsWith(spec.title_prefix))
        )
          pointer = row.html_url;
      }
      const link = response.headers.get('link');
      if (
        link
          ?.split(',')
          .some(
            part =>
              !/^\s*<[^>]+>\s*;\s*rel=(?:"(?:next|prev|first|last)"|next|prev|first|last)\s*$/.test(
                part
              )
          )
      )
        throw new Error('expectation_pr_pagination_invalid');
      if ((link?.split(',').filter(part => /\brel=(?:"next"|next)\s*$/.test(part)).length ?? 0) > 1)
        throw new Error('expectation_pr_pagination_invalid');
      url = nextPageUrl(link);
      if (!url) return { ok: pointer !== null, pointer };
    }
    throw new Error('expectation_pr_probe_capped');
  }
  if (spec.kind === 'lease_holder_is') {
    const result = await query<{ lease_id: string }>(
      'SELECT lease_id FROM board_xo_leases WHERE holder_id = $1 AND released_at IS NULL AND expires_at > $2 LIMIT 1',
      [spec.name, new Date().toISOString()]
    );
    return {
      ok: result.rows.length > 0,
      pointer: result.rows[0] ? `board_xo_leases:${result.rows[0].lease_id}` : null,
    };
  }
  if (spec.kind === 'dispatch_reply_exists') {
    const params: unknown[] = [spec.correlation_id];
    let sql =
      "SELECT id FROM agent_dispatch_messages WHERE correlation_id = $1 AND status = 'done'";
    if (spec.classification) {
      params.push(spec.classification);
      sql += ' AND task_outcome = $2';
    }
    sql += ' LIMIT 1';
    const result = await query<{ id: string }>(sql, params);
    return {
      ok: result.rows.length > 0,
      pointer: result.rows[0] ? `dispatch:${result.rows[0].id}` : null,
    };
  }
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(spec.table)) throw new Error('expectation_db_table_invalid');
  const entries = Object.entries(spec.where);
  if (entries.some(([column]) => !/^[A-Za-z_][A-Za-z0-9_]*$/.test(column)))
    throw new Error('expectation_db_column_invalid');
  const clauses: string[] = [];
  const params: unknown[] = [];
  for (const [column, value] of entries) {
    if (value === null) {
      // SQL NULL is never equal to anything, including a null bind parameter.
      clauses.push(`${column} IS NULL`);
      continue;
    }
    if (Array.isArray(value)) {
      // An empty IN list can never match; render it as an explicitly false
      // predicate rather than emitting invalid `IN ()`.
      if (value.length === 0) {
        clauses.push('1 = 0');
        continue;
      }
      const placeholders = value.map(item => {
        params.push(item);
        return `$${String(params.length)}`;
      });
      clauses.push(`${column} IN (${placeholders.join(', ')})`);
      continue;
    }
    params.push(value);
    clauses.push(`${column} = $${String(params.length)}`);
  }
  const result = await query<Record<string, unknown>>(
    `SELECT * FROM ${spec.table}${clauses.length ? ` WHERE ${clauses.join(' AND ')}` : ''} LIMIT 1`,
    params
  );
  return {
    ok: result.rows.length > 0,
    pointer: result.rows.length ? `${spec.table}:${JSON.stringify(spec.where)}` : null,
  };
}

/**
 * The idempotency key for one redispatch attempt. DETERMINISTIC in
 * (expectation id, attempt number) -- no random component -- which is what
 * makes replaying a claimed-but-unsent attempt safe: the dispatch DAL is
 * idempotent on this key, so a replay of an attempt that did land reuses the
 * existing row instead of sending twice.
 */
function redispatchKey(expectationId: string, attempt: number): string {
  return `tm:expectation:${expectationId}:retry:${String(attempt)}`;
}

/**
 * Does a taskmaster-sent dispatch row already carry this idempotency key?
 *
 * Deliberately defined here rather than imported from ./loop, which already
 * imports checkExpectations from this module -- reusing that export would make
 * the two files circular. The predicate matches loop.ts's
 * defaultFindEffectByIdempotencyKey exactly, including the system:taskmaster
 * sender scoping, so the two agree on what "already sent" means.
 */
export async function defaultFindEffectByIdempotencyKey(
  key: string,
  deps: Pick<ExpectationDeps, 'query'> = {}
): Promise<{ id: string; status: string; createdAt: string } | null> {
  const query =
    deps.query ??
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters
    (<T>(sql: string, params?: unknown[]): Promise<{ rows: readonly T[] }> =>
      getDatabase().query<T>(sql, params));
  const result = await query<{ id: string; status: string; created_at: string }>(
    `SELECT id, status, created_at FROM agent_dispatch_messages
      WHERE idempotency_key = $1
        AND sender_principal_id = 'system:taskmaster'
      LIMIT 1`,
    [key]
  );
  const row = result.rows[0];
  return row ? { id: row.id, status: row.status, createdAt: row.created_at } : null;
}

/** The dispatch payload for one redispatch attempt. */
function redispatchData(
  expectation: taskmasterDb.TmExpectation,
  original: DispatchMessage,
  attempt: number
): CreateAuthenticatedMessageData {
  return {
    correlation_id: original.correlation_id,
    idempotency_key: redispatchKey(expectation.id, attempt),
    task_type: original.task_type,
    recipient: original.recipient,
    body: original.body,
    priority: original.priority,
    subject_key: original.subject_key,
    repeat_reason: `expectation:${expectation.id}:retry:${String(attempt)}`,
    // WO-HARNESS-XO-MAILBOX-LIFECYCLE-01 (D1): a retry to a mailbox whose
    // original is still open and unread inside the cooldown is suppressed.
    collapse_repeats: true,
  };
}

/** Default suppressor probe: the dispatch DAL, as the taskmaster system sender. */
function defaultFindRepeatSuppressor(
  data: CreateAuthenticatedMessageData
): Promise<{ id: string } | null> {
  return findRepeatSuppressor({ kind: 'system', sender: 'taskmaster' }, data);
}

/**
 * Would this retry be suppressed by the dispatch cooldown? An unreadable probe
 * answers no, so the caller falls back to the replay, which the DAL itself
 * suppresses again if it must.
 */
async function retryIsSuppressed(
  expectation: taskmasterDb.TmExpectation,
  original: DispatchMessage,
  attempt: number,
  deps: ExpectationDeps
): Promise<boolean> {
  try {
    const suppressor = await (deps.findRepeatSuppressor ?? defaultFindRepeatSuppressor)(
      redispatchData(expectation, original, attempt)
    );
    return suppressor !== null;
  } catch (error) {
    log.warn(
      { err: error as Error, expectationId: expectation.id, attempt },
      'taskmaster.expectation_suppressor_probe_failed'
    );
    return false;
  }
}

/** Send (or idempotently replay) one redispatch attempt. Returns the key used. */
async function sendRedispatch(
  expectation: taskmasterDb.TmExpectation,
  original: DispatchMessage,
  attempt: number,
  deps: ExpectationDeps
): Promise<string> {
  const data = redispatchData(expectation, original, attempt);
  const sent = (await (deps.createTask ?? createAuthenticatedMessage)(
    { kind: 'system', sender: 'taskmaster' },
    data
  )) as DispatchMessage | null | undefined;
  // A suppressed retry returns the existing open row; the attempt stays spent.
  if (sent?.idempotency_key !== undefined && sent.idempotency_key !== data.idempotency_key) {
    log.info(
      { expectationId: expectation.id, attempt, existingId: sent.id },
      'taskmaster.expectation_retry_suppressed'
    );
  }
  return data.idempotency_key;
}

/**
 * One escalation, in words a person can act on without opening the database.
 *
 * The previous body was `JSON.stringify(expectation)` -- a column dump whose
 * reader has to know the schema to learn what is actually wrong. An escalation
 * is read by a human under interruption, so it states the four things that
 * decide what they do next: what proof was expected, who owed it, when it was
 * due, and what has already been tried. The id and dispatch_ref stay verbatim
 * so the row is still greppable.
 */
export function renderEscalationBody(expectation: taskmasterDb.TmExpectation): string {
  let evidence: string;
  try {
    const spec = JSON.parse(expectation.evidence_json) as InternalEvidenceSpec;
    evidence = describeEvidence(spec);
  } catch {
    // Never let an unparseable spec swallow the escalation itself.
    evidence = `unparseable evidence spec: ${expectation.evidence_json}`;
  }
  return [
    'Taskmaster expectation EXHAUSTED -- no human has confirmed this work landed.',
    '',
    `Expected proof: ${evidence}`,
    `Owed by:        ${expectation.recipient}`,
    `Due at:         ${expectation.due_at} (passed)`,
    `Attempts:       ${String(expectation.retries)} of ${String(expectation.max_retries)} retries used`,
    `Registered by:  ${expectation.registered_by ?? 'unknown'}${
      expectation.self_supervised ? ' (SELF-SUPERVISED)' : ''
    }`,
    '',
    'What to do: confirm whether the work actually happened. If it did, the',
    'evidence spec is wrong and should be corrected. If it did not, the work',
    'needs a new owner.',
    '',
    `expectation_id: ${expectation.id}`,
    `dispatch_ref:   ${expectation.dispatch_ref}`,
  ].join('\n');
}

/** One evidence spec as a phrase, for the escalation body. */
function describeEvidence(spec: InternalEvidenceSpec): string {
  switch (spec.kind) {
    case 'cascade_workflow_completed':
      return `a completed workflow in cascade ${spec.cascadeId} for ${spec.woId} on ${spec.project}`;
    case 'issue_comment_exists':
      return `a comment on ${spec.repo}#${String(spec.number)}${
        spec.author ? ` by ${spec.author}` : ''
      }${spec.marker ? ` containing "${spec.marker}"` : ''}`;
    case 'label_present':
      return `label "${spec.label}" on ${spec.repo}#${String(spec.number)}`;
    case 'pr_opened':
      return `an open PR in ${spec.repo}${
        spec.head_branch ? ` from branch ${spec.head_branch}` : ''
      }${spec.title_prefix ? ` titled "${spec.title_prefix}..."` : ''}`;
    case 'lease_holder_is':
      return `${spec.name} holding the XO lease`;
    case 'dispatch_reply_exists':
      return `a completed dispatch reply for correlation ${spec.correlation_id}${
        spec.classification ? ` with outcome ${spec.classification}` : ''
      }`;
    case 'db_row_exists':
      return `a row in ${spec.table} matching ${JSON.stringify(spec.where)}`;
  }
}

export async function checkExpectations(now: Date, deps: ExpectationDeps = {}): Promise<void> {
  const list = deps.listDueExpectations ?? taskmasterDb.listDueExpectations;
  const active = await list(now.toISOString());
  for (const expectation of active) {
    let evidence: EvidenceResult;
    try {
      const spec = JSON.parse(expectation.evidence_json) as InternalEvidenceSpec;
      if (spec.kind === 'cascade_workflow_completed') {
        const bound = await readCascadeWorkflowEvidence(spec, deps);
        evidence = bound.completedRunId
          ? { ok: true, pointer: `workflow:${bound.completedRunId}` }
          : { ok: false, pointer: null };
      } else {
        evidence = await (
          deps.checkEvidence ??
          ((publicSpec: EvidenceSpec): Promise<EvidenceResult> => checkEvidence(publicSpec, deps))
        )(spec);
        // Approval absence is handled by the DO clock, never generic give-up.
        if (
          !evidence.ok &&
          spec.kind === 'db_row_exists' &&
          spec.table === 'tm_journal' &&
          typeof spec.where.idempotency_key === 'string' &&
          spec.where.idempotency_key.startsWith('tm:pending_approval:')
        )
          continue;
      }
    } catch (error) {
      log.warn(
        { err: error as Error, expectationId: expectation.id },
        'taskmaster.expectation_check_failed'
      );
      continue;
    }
    if (evidence.ok) {
      const closed = await (deps.markMet ?? taskmasterDb.markMet)(
        expectation.id,
        evidence.pointer ?? 'verified'
      );
      // Evidence observed twice is not an error, but only one tick closes the
      // row. The loser must not re-close it.
      if (closed === false)
        log.warn({ expectationId: expectation.id }, 'taskmaster.expectation_met_transition_lost');
      continue;
    }
    // An 'escalating' row is an escalation this system already authorized and
    // owes: the claim was won, but the send was never confirmed. It must go
    // straight to the replay -- past the deadline check (the deadline is long
    // gone and irrelevant now) and past redispatch recovery (the retry budget
    // is spent; that is why it is escalating at all). Falling through either of
    // those is how the owed escalation would be lost.
    if (expectation.status !== 'escalating') {
      if (now.getTime() < Date.parse(expectation.due_at)) continue;
    }

    // RECOVERY FIRST, AND INDEPENDENT OF CLAIMING ANYTHING.
    //
    // An attempt is PAID FOR the moment it is claimed: the counter advanced, so
    // the budget was spent. If the worker then crashed before the send, that
    // attempt exists only as a number in the row -- no dispatch row carries its
    // deterministic key. Replaying it is not a new attempt, it is finishing the
    // one already bought.
    //
    // This ran nested inside the new-claim branch until this repair, which made
    // it unreachable in exactly the case that matters most: an expectation that
    // crashed after claiming its LAST allowed attempt (retries == max_retries)
    // failed the `retries < max_retries` guard on the outer branch, so it
    // escalated with its final paid-for attempt never dispatched. The same
    // nesting also spent the next retry before replaying the previous one, and
    // let a replay failure strand a freshly claimed attempt.
    //
    // A crashed attempt is NOT a failure -- it was never sent, so no deadline
    // can have elapsed on it. Recovery therefore precedes markFailed, replays
    // the key, and stops the tick there; the evidence deadline is re-judged on
    // a later tick against an attempt that was actually dispatched.
    if (
      expectation.status !== 'escalating' &&
      expectation.on_absence === 'redispatch' &&
      expectation.retries > 0
    ) {
      const claimedKey = redispatchKey(expectation.id, expectation.retries);
      const findEffect = deps.findEffectByIdempotencyKey ?? defaultFindEffectByIdempotencyKey;
      let alreadySent: boolean;
      try {
        alreadySent = (await findEffect(claimedKey)) !== null;
      } catch (error) {
        // Unknown is not "absent": replaying blind here could double-send if
        // the row does exist. Leave the expectation active and retry the read
        // on the next tick.
        log.warn(
          { err: error as Error, expectationId: expectation.id, idempotencyKey: claimedKey },
          'taskmaster.expectation_recovery_probe_failed'
        );
        continue;
      }
      if (!alreadySent) {
        const original = await (deps.getMessage ?? getMessage)(expectation.dispatch_ref);
        if (!original) {
          log.error({ expectationId: expectation.id }, 'taskmaster.expectation_dispatch_missing');
          await (deps.markGivenUp ?? taskmasterDb.markGivenUp)(
            expectation.id,
            `original dispatch missing: ${expectation.dispatch_ref}`
          );
          continue;
        }
        // WO-HARNESS-XO-MAILBOX-LIFECYCLE-01 (D1): a retry the dispatch cooldown
        // suppressed wrote no row under its key BY DESIGN. It is a spent
        // attempt, not a crashed one: skip the replay and fall through to the
        // deadline decision, so the next retry (or the escalation) follows,
        // instead of replaying it every tick until the cooldown runs out.
        const suppressed = await retryIsSuppressed(
          expectation,
          original,
          expectation.retries,
          deps
        );
        if (suppressed) {
          log.info(
            { expectationId: expectation.id, attempt: expectation.retries },
            'taskmaster.expectation_retry_counted_as_suppressed'
          );
        } else {
          // MOVE THE DEADLINE WITH THE REPLAY, NOT AFTER IT.
          //
          // Recovery only runs once due_at has elapsed, so replaying without
          // advancing it left the row instantly overdue: the next tick would call
          // the just-recovered dispatch a failure and burn another retry, or
          // escalate, without ever granting the configured response interval.
          // This also serves as the exclusive claim for the replay -- two ticks
          // seeing the same unsent attempt cannot both send, and a tick racing a
          // concurrent markMet loses here and sends nothing.
          const recoveryDueAt = new Date(
            now.getTime() + (deps.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS)
          ).toISOString();
          const claimedRecovery = await (
            deps.claimRecoveryReplay ?? taskmasterDb.claimRecoveryReplay
          )(expectation.id, expectation.retries, recoveryDueAt, expectation.due_at);
          if (claimedRecovery === false) {
            log.warn(
              { expectationId: expectation.id, idempotencyKey: claimedKey },
              'taskmaster.expectation_recovery_claim_lost'
            );
            continue;
          }
          await sendRedispatch(expectation, original, expectation.retries, deps);
          log.warn(
            {
              expectationId: expectation.id,
              idempotencyKey: claimedKey,
              attempt: expectation.retries,
              dueAt: recoveryDueAt,
            },
            'taskmaster.expectation_redispatch_recovered'
          );
          continue;
        }
      }
    }

    // An 'escalating' row skips the failure/give-up/redispatch decisions
    // entirely: that decision was already made and the escalation was already
    // claimed, so the only thing owed is the replay below. Note markFailed
    // would refuse it anyway ('escalating' is not in the active set), but
    // falling through would log a misleading transition-lost and `continue`,
    // which is precisely how the owed escalation would be dropped.
    if (expectation.status !== 'escalating') {
      // EVERY follow-on action below is gated on winning this transition. A
      // tick that loses it is stale: another tick has already marked this
      // expectation met, escalated or given up, and acting on a snapshot taken
      // before that would regress a terminal state and fire an external action
      // (a redispatch or an operator escalation) for work that is already
      // closed.
      const claimedFailure = await (deps.markFailed ?? taskmasterDb.markFailed)(expectation.id);
      if (claimedFailure === false) {
        log.warn(
          { expectationId: expectation.id },
          'taskmaster.expectation_failed_transition_lost'
        );
        continue;
      }
      if (expectation.on_absence === 'give_up') {
        await (deps.markGivenUp ?? taskmasterDb.markGivenUp)(
          expectation.id,
          'evidence absent at deadline'
        );
        continue;
      }
    }
    if (
      expectation.status !== 'escalating' &&
      expectation.on_absence === 'redispatch' &&
      expectation.retries < expectation.max_retries
    ) {
      const original = await (deps.getMessage ?? getMessage)(expectation.dispatch_ref);
      if (!original) {
        log.error({ expectationId: expectation.id }, 'taskmaster.expectation_dispatch_missing');
        await (deps.markGivenUp ?? taskmasterDb.markGivenUp)(
          expectation.id,
          `original dispatch missing: ${expectation.dispatch_ref}`
        );
        continue;
      }
      const dueAt = new Date(
        now.getTime() + (deps.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS)
      ).toISOString();
      // CLAIM BEFORE THE SEND. The counter advances atomically, bounded by
      // max_retries, under a compare-and-set on BOTH the retry count and the
      // active status this tick observed. An overlapping tick finds the counter
      // already advanced -- or the row already closed as met -- loses the
      // claim, and must not send.
      //
      // By the time control reaches here, the previously claimed attempt is
      // CONFIRMED SENT (the recovery step above returned without replaying) and
      // its evidence is still absent past the deadline. Only then is buying
      // another attempt the right move.
      const attempt = await (deps.claimRedispatchAttempt ?? taskmasterDb.claimRedispatchAttempt)(
        expectation.id,
        expectation.retries,
        dueAt
      );
      if (attempt === null) {
        log.warn(
          { expectationId: expectation.id, observedRetries: expectation.retries },
          'taskmaster.expectation_redispatch_claim_lost'
        );
        continue;
      }

      // If this send throws, the attempt stays claimed but unsent -- which is
      // precisely the state the recovery step above is built to finish on the
      // next tick, under this same deterministic key.
      const key = await sendRedispatch(expectation, original, attempt, deps);
      log.warn(
        { expectationId: expectation.id, idempotencyKey: key, attempt },
        'taskmaster.expectation_redispatched'
      );
      continue;
    }
    // TWO-PHASE ESCALATION: claim -> send -> confirm.
    //
    // Both single-phase orderings are broken, in mirror-image ways:
    //
    //  - send THEN transition: markFailed is not an exclusive claim ('failed'
    //    is itself in the active set, so failed -> failed succeeds) and winning
    //    it does not lock the row (markMet permits failed -> met). A worker
    //    could therefore put an operator blocker on the wire for an expectation
    //    another worker had already verified, and the losing transition
    //    afterwards could not retract that external action.
    //  - transition THEN send: the row is terminal the instant the transition
    //    commits, so a send that throws -- or a crash right after it -- loses
    //    the escalation forever, because listDueExpectations would never select
    //    the row again.
    //
    // Claiming the intermediate NON-terminal 'escalating' state gives both
    // guarantees at once. The claim is exclusive, so a worker that loses it
    // never sends; and 'escalating' is still selectable, so an unconfirmed send
    // is replayed on a later tick under the deterministic escalation key --
    // which the dispatch DAL dedupes, so exactly one operator task exists.
    // Only a confirmed send advances the row to terminal 'escalated'.
    //
    // This is the same shape the redispatch path already uses: claim a
    // non-terminal state, act, and let the tick finish an unconfirmed action.
    const escalationPointer = `tm:expectation:${expectation.id}:escalate`;
    if (expectation.status !== 'escalating') {
      const claimed = await (deps.claimEscalation ?? taskmasterDb.claimEscalation)(
        expectation.id,
        escalationPointer
      );
      if (claimed === false) {
        log.warn(
          { expectationId: expectation.id },
          'taskmaster.expectation_escalated_transition_lost'
        );
        continue;
      }
    }
    // WO-HARNESS-XO-MAILBOX-LIFECYCLE-01 (decision D2): the EXHAUSTED row
    // carries the subject_key of the item the expectation chases (the original
    // dispatched row), so it collapses per subject. Without one it keeps no
    // subject_key and is grouped per expectation by its correlation id. An
    // unreadable original is treated as having no subject: it must never be
    // the thing that strands the escalation.
    let chasedSubject: string | null = null;
    try {
      const chased = await (deps.getMessage ?? getMessage)(expectation.dispatch_ref);
      chasedSubject = chased?.subject_key ?? null;
    } catch (error) {
      log.warn(
        { err: error as Error, expectationId: expectation.id },
        'taskmaster.expectation_chased_subject_unreadable'
      );
    }
    // If this send throws, the row stays 'escalating' and a later tick replays
    // it under this same deterministic key. Nothing is lost and nothing is
    // duplicated.
    await (deps.createTask ?? createAuthenticatedMessage)(
      { kind: 'system', sender: 'taskmaster' },
      {
        correlation_id: `tm-expectation-${expectation.id}`,
        idempotency_key: escalationPointer,
        task_type: 'agent_message',
        // ESCALATE TO 'xo', NOT 'operator'. An escalation that reaches nobody is
        // not an escalation, and 'operator' reaches nobody:
        //
        //   - The 'operator' principal is delivery_mode 'drain_on_start', and
        //     something acknowledges and addresses its mail within seconds of
        //     arrival. Measured on the live database 2026-09-11: 3,535 operator
        //     messages, 9 unaddressed, 258 addressed under five seconds. Both
        //     expectations that have ever escalated (46f94406 on 2026-09-10,
        //     faa69079 on 2026-09-11) had their blocker auto-addressed inside two
        //     seconds and no human ever saw either one.
        //   - 'xo' on the same database: 1,089 messages, 153 unaddressed, ZERO
        //     addressed under five seconds. It is drained by a person, and the
        //     XO session-start reflex reads it.
        //   - The dispatch escalation clock's onward Telegram and SMS legs are
        //     gated on `COALESCE(resolved_recipient, recipient) = 'xo'`
        //     (claimDispatchEscalation, dispatch.ts). An escalation addressed to
        //     'operator' is not merely unread -- it is structurally ineligible
        //     for every out-of-band leg that exists. Addressing it to 'xo' is
        //     what arms the four-hour Telegram handoff for a blocker nobody has
        //     picked up.
        //
        // This is the whole of bdc-xo#2007's second finding: the mechanism ran
        // and the loop did not close.
        recipient: 'xo',
        priority: 'blocker',
        // NEVER the expectation id as a subject_key. normalizeDispatchSubjectKey
        // accepts exactly three shapes -- wo:WO-..., digest:YYYY-MM-DD,
        // gh:owner/repo#N -- and THROWS on anything else, which would leave the
        // row stuck in 'escalating' forever (the M-129 digest defect shape).
        // The chased row's subject_key was already normalized when it was
        // stored, so it is safe to carry.
        ...(chasedSubject
          ? {
              subject_key: chasedSubject,
              repeat_reason: `expectation:${expectation.id}:exhausted`,
            }
          : {}),
        body: renderEscalationBody(expectation),
        // WO-HARNESS-XO-MAILBOX-LIFECYCLE-01: collapse with open repeats of
        // the same subject in the xo mailbox (cooldown, then supersede).
        collapse_repeats: true,
      }
    );
    // Confirmed sent: close the row.
    const escalated = await (deps.markEscalated ?? taskmasterDb.markEscalated)(
      expectation.id,
      escalationPointer
    );
    if (escalated === false) {
      log.warn({ expectationId: expectation.id }, 'taskmaster.expectation_escalated_confirm_lost');
      continue;
    }
    log.error({ expectationId: expectation.id }, 'taskmaster.expectation_escalated');
  }
}
