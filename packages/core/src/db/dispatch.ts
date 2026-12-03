import { randomUUID, timingSafeEqual } from 'crypto';
import { createLogger } from '@archon/paths';
import { getDatabase } from './connection';
import { appendBoardAuditEvent, resolveBoardRecipient } from './board-authority';
import type { QueryResult } from './adapters/types';
import { withOverseerControlPlaneImmediateTransaction } from './overseer-control-plane-sqlite';
import {
  DispatchNonSystemCapability,
  DispatchPrincipalAuthError,
  resolveDispatchSenderCapability,
  type DispatchCreationAuthority,
} from './dispatch-sender-authority';

const log = createLogger('db/dispatch');

export type DispatchTaskType =
  | 'agent_message'
  | 'run_review'
  | 'draft_spec'
  | 'run_report'
  | 'board_motion';
export type DispatchMessageStatus = 'queued' | 'claimed' | 'done' | 'failed' | 'cancelled';
export type DispatchWorkerStatus = 'available' | 'unavailable';
export type DispatchMessagePriority = 'blocker' | 'normal' | 'heartbeat';
export type DispatchTaskOutcome = 'succeeded' | 'failed' | 'blocked';
export type DispatchRouteDisposition = 'unroutable' | 'superseded' | 'expired' | 'auto_surfaced';
export type DispatchDeliveryMode =
  | 'worker_poll'
  | 'drain_on_start'
  | 'alias_resolved'
  | 'notify_only';

export interface DispatchMessage {
  id: string;
  correlation_id: string;
  idempotency_key: string;
  task_type: DispatchTaskType;
  sender: string;
  sender_principal_id: string | null;
  recipient: string;
  body: string;
  status: DispatchMessageStatus;
  result_body: string | null;
  created_at: string;
  claimed_at: string | null;
  completed_at: string | null;
  not_before: string | null;
  lease_owner: string | null;
  lease_expires_at: string | null;
  fencing_token: number;
  recipient_alias: 'board' | null;
  motion_id: string | null;
  motion_revision_sha: string | null;
  resolved_recipient: string | null;
  resolved_xo_lease_id: string | null;
  resolved_xo_fencing_token: number | null;
  resolved_at: string | null;
  priority: DispatchMessagePriority;
  task_outcome: DispatchTaskOutcome | null;
  acknowledged_at: string | null;
  acknowledged_by: string | null;
  addressed_at: string | null;
  addressed_by: string | null;
  escalated_tg_at: string | null;
  escalated_sms_at: string | null;
  subject_key: string | null;
  route_disposition: DispatchRouteDisposition | null;
  route_disposed_at: string | null;
  supersedes_id: string | null;
  repeat_reason: string | null;
  /**
   * The row's own database-assigned insertion order (migration 047), coerced to
   * a number by normalizeMessage (Postgres returns BIGINT as a string). Null
   * when never assigned (raw/fixture/import rows on SQLite). Optional so test
   * doubles that predate it stay valid.
   */
  seq?: number | null;
}

/**
 * A dispatch message plus the resume token for keyset pagination.
 *
 * `cursor_seq` is the row's effective position in the database-assigned total
 * order (migration 047; `COALESCE(seq, rowid)` on SQLite). Feeding the last
 * row's value back as `afterSeq` resumes strictly after it, which is what makes
 * a walk over the whole store possible despite the 500-row page cap.
 */
export interface SeqCursorMessage extends DispatchMessage {
  cursor_seq: number;
  // `seq` (inherited from DispatchMessage) is the row's own value, null when it
  // was never assigned (where `cursor_seq` falls back to rowid on SQLite).
}

/**
 * A claimed message plus the claim's insertion boundary.
 *
 * `claimBoundarySeq` is MAX(seq) of agent_dispatch_messages read INSIDE the
 * claim transaction, after the claim UPDATE took the write lock. On SQLite
 * every later insert is serialized behind that lock and assigned
 * MAX(COALESCE(seq, rowid)) + 1, so any row inserted after the claim has
 * seq > claimBoundarySeq. Absent when the store returned no value (empty or
 * all-NULL seq). Optional so existing callers and doubles are unaffected.
 *
 * Postgres caveat: an IDENTITY value is drawn at INSERT time, not COMMIT time,
 * so an insert that drew a lower value in a transaction still open at the
 * claim can commit later with seq <= the boundary. Callers that act on the
 * boundary must tolerate that (the review worker only uses it to skip
 * redundant work).
 */
export interface ClaimedDispatchMessage extends DispatchMessage {
  claimBoundarySeq?: number;
}

export interface DispatchWorker {
  worker_id: string;
  host: string;
  capabilities: Record<string, unknown>;
  max_concurrency: number;
  status: DispatchWorkerStatus;
  registered_at: string;
  last_heartbeat_at: string;
}

interface DispatchMessageRow extends Omit<
  DispatchMessage,
  'fencing_token' | 'resolved_xo_fencing_token' | 'seq'
> {
  fencing_token: number | string;
  resolved_xo_fencing_token: number | string | null;
  seq?: number | string | null;
}

type CompatibleDispatchMessageRow = DispatchMessageRow & {
  sender_principal_id?: string | null;
};

interface DispatchWorkerRow extends Omit<DispatchWorker, 'capabilities'> {
  capabilities: unknown;
}

interface DispatchPrincipalRow {
  principal_id: string;
  delivery_mode: DispatchDeliveryMode;
  active: boolean | number;
}

export type DispatchRecipientAssessment =
  | {
      ok: true;
      canonical_principal: string;
      delivery_mode: DispatchDeliveryMode;
      reason: null;
    }
  | {
      ok: false;
      canonical_principal: string;
      delivery_mode: DispatchDeliveryMode | null;
      reason: 'missing_principal' | 'inactive_principal';
    };

export type DispatchMailboxResult =
  | { ok: true; message: DispatchMessage }
  | {
      ok: false;
      reason:
        | 'not_found'
        | 'wrong_mode'
        | 'wrong_recipient'
        | 'not_queued'
        | 'address_before_ack'
        | 'actor_mismatch'
        | 'machine_actor_required'
        | 'machine_actor_conflict'
        | 'already_disposed'
        | 'receipt_present'
        | 'disposition_invalid'
        | 'disposition_terminal'
        | 'xo_bind_required'
        | 'lease_fence_stale';
    };

export interface XoLeaseBind {
  kind: 'xo_lease';
  lease_id: string;
  fencing_token: number;
  holder_token_hash: string;
  holder_principal_id: string;
}

export interface MailboxDepth {
  unread: number;
  legacy_unverified: number;
  acked_open: number;
  addressed_by_mind: number;
  disposed_by_machine: number;
  surfaced_unacked: number;
  surfaced_acked: number;
}

export type MailboxDepthResult = { cutover_at: string | null } & Record<
  string,
  string | null | MailboxDepth
>;

export interface UnroutableQueuedDispatchMessage {
  id: string;
  recipient: string;
  task_type: DispatchTaskType;
  priority: DispatchMessagePriority;
  created_at: string;
}

export type DispatchQueryExecutor = <T>(sql: string, params?: unknown[]) => Promise<QueryResult<T>>;

export const DEFAULT_WORKER_STALE_AFTER_MS = 120_000;
const DEFAULT_LEASE_DURATION_MS = 300_000;

/**
 * Insertion timestamp, nudged forward when the wall clock has not ticked.
 *
 * This is a NICETY, NOT THE ORDERING GUARANTEE. `created_at` has millisecond
 * resolution while consecutive inserts complete well inside one millisecond
 * (measured: ~100% of back-to-back inserts share a timestamp), so this bump
 * keeps timestamps distinct and readable within a single process. It CANNOT
 * establish a total order, because it is process-local: two concurrent writers
 * (server plus worker, or two server instances) still issue identical values,
 * and a restarted writer can emit timestamps OLDER than rows its predecessor
 * already committed.
 *
 * The actual ordering guarantee is the database-assigned `seq` column
 * (Postgres IDENTITY via migration 047, SQLite rowid) -- the database is the
 * only serialization point every writer shares. Newest-first queries order by
 * (created_at DESC, seq DESC); `seq` is what decides ties.
 */
let lastIssuedNowMs = 0;
function nowIso(): string {
  const wall = Date.now();
  lastIssuedNowMs = wall > lastIssuedNowMs ? wall : lastIssuedNowMs + 1;
  return new Date(lastIssuedNowMs).toISOString();
}

function normalizeTimestamp(value: unknown): string {
  return value instanceof Date ? value.toISOString() : String(value);
}

function normalizeNullableTimestamp(value: unknown): string | null {
  return value === null || value === undefined ? null : normalizeTimestamp(value);
}

function normalizeMessage(row: DispatchMessageRow): DispatchMessage {
  return {
    ...row,
    sender_principal_id: row.sender_principal_id === undefined ? null : row.sender_principal_id,
    created_at: normalizeTimestamp(row.created_at),
    claimed_at: normalizeNullableTimestamp(row.claimed_at),
    completed_at: normalizeNullableTimestamp(row.completed_at),
    not_before: normalizeNullableTimestamp(row.not_before),
    lease_expires_at: normalizeNullableTimestamp(row.lease_expires_at),
    fencing_token: Number(row.fencing_token),
    resolved_xo_fencing_token:
      row.resolved_xo_fencing_token === null || row.resolved_xo_fencing_token === undefined
        ? null
        : Number(row.resolved_xo_fencing_token),
    resolved_at: normalizeNullableTimestamp(row.resolved_at),
    acknowledged_at: normalizeNullableTimestamp(row.acknowledged_at),
    addressed_at: normalizeNullableTimestamp(row.addressed_at),
    escalated_tg_at: normalizeNullableTimestamp(row.escalated_tg_at),
    escalated_sms_at: normalizeNullableTimestamp(row.escalated_sms_at),
    route_disposed_at: normalizeNullableTimestamp(row.route_disposed_at),
    // Postgres returns the BIGINT seq as a string; SQLite as a number.
    seq: row.seq === null || row.seq === undefined ? null : Number(row.seq),
  };
}

function canonicalizePrincipal(principal: string): string {
  return principal.trim().toLowerCase();
}

export function normalizeDispatchSubjectKey(value: string): string {
  if (value !== value.trim()) throw new Error('dispatch_subject_key_invalid:whitespace');
  const wo = /^wo:(WO-[A-Z0-9]+(?:-[A-Z0-9]+)*)$/.exec(value);
  if (wo) return `wo:${wo[1]}`;
  // Taskmaster daily digest threads are dated, not GitHub-backed. The shape
  // hardening (M-129 era) forgot them, which silently killed every digest
  // send from 2026-08-25T00:00 onward -- one failed effect per tick, tick
  // health pinned DEGRADED. Bounded shape: digest:YYYY-MM-DD only.
  const digest = /^digest:(\d{4}-\d{2}-\d{2})$/.exec(value);
  if (digest) return `digest:${digest[1]}`;
  const gh =
    /^gh:([A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?)\/([A-Za-z0-9_.-]+)#([1-9][0-9]*)$/.exec(value);
  const owner = gh?.[1];
  const repo = gh?.[2];
  const issue = gh?.[3];
  if (owner && repo && issue)
    return `gh:${owner.toLowerCase()}/${repo.toLowerCase()}#${BigInt(issue).toString()}`;
  throw new Error('dispatch_subject_key_invalid:shape');
}

function isActivePrincipal(row: DispatchPrincipalRow): boolean {
  return row.active === true || row.active === 1;
}

async function getDispatchPrincipal(
  query: DispatchQueryExecutor,
  principalId: string
): Promise<DispatchPrincipalRow | null> {
  const result = await query<DispatchPrincipalRow>(
    'SELECT principal_id, delivery_mode, active FROM dispatch_principals WHERE principal_id = $1',
    [principalId]
  );
  return result.rows[0] ?? null;
}

interface DispatchPrincipalListRow extends DispatchPrincipalRow {
  display_name: string;
}

export interface DispatchPrincipalListing {
  principal_id: string;
  display_name: string;
  delivery_mode: DispatchDeliveryMode;
  active: boolean;
}

export async function listDispatchPrincipals(
  query: DispatchQueryExecutor = (sql, params) => getDatabase().query(sql, params)
): Promise<DispatchPrincipalListing[]> {
  const result = await query<DispatchPrincipalListRow>(
    'SELECT principal_id, display_name, delivery_mode, active FROM dispatch_principals ORDER BY principal_id ASC'
  );
  return result.rows.map(row => ({
    principal_id: row.principal_id,
    display_name: row.display_name,
    delivery_mode: row.delivery_mode,
    active: isActivePrincipal(row),
  }));
}

export async function assessDispatchRecipient(
  recipient: string
): Promise<DispatchRecipientAssessment> {
  return assessDispatchRecipientWithQuery(
    (sql, params) => getDatabase().query(sql, params),
    recipient
  );
}

async function assessDispatchRecipientWithQuery(
  query: DispatchQueryExecutor,
  recipient: string
): Promise<DispatchRecipientAssessment> {
  const canonicalPrincipal = canonicalizePrincipal(recipient);
  const principal = await getDispatchPrincipal(query, canonicalPrincipal);
  if (!principal) {
    return {
      ok: false,
      canonical_principal: canonicalPrincipal,
      delivery_mode: null,
      reason: 'missing_principal',
    };
  }
  if (!isActivePrincipal(principal)) {
    return {
      ok: false,
      canonical_principal: canonicalPrincipal,
      delivery_mode: principal.delivery_mode,
      reason: 'inactive_principal',
    };
  }
  return {
    ok: true,
    canonical_principal: canonicalPrincipal,
    delivery_mode: principal.delivery_mode,
    reason: null,
  };
}

function parseCapabilities(value: unknown): Record<string, unknown> {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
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
      'db.capabilities_parse_failed'
    );
    return {};
  }
}

function normalizeWorker(row: DispatchWorkerRow): DispatchWorker {
  return {
    ...row,
    capabilities: parseCapabilities(row.capabilities),
    max_concurrency: row.max_concurrency,
    registered_at: normalizeTimestamp(row.registered_at),
    last_heartbeat_at: normalizeTimestamp(row.last_heartbeat_at),
  };
}

function addMillisecondsIso(ms: number): string {
  return new Date(Date.now() + ms).toISOString();
}

function staleCutoffIso(staleAfterMs: number): string {
  return new Date(Date.now() - staleAfterMs).toISOString();
}

export type DispatchSenderContext = DispatchCreationAuthority;
export type { FixedDispatchSystemSender } from './dispatch-sender-authority';

export interface CreateAuthenticatedMessageData {
  correlation_id: string;
  idempotency_key: string;
  task_type: DispatchTaskType;
  recipient: string;
  body: string;
  not_before?: string | null;
  priority?: DispatchMessagePriority;
  recipient_alias?: 'board' | null;
  motion_id?: string | null;
  motion_revision_sha?: string | null;
  subject_key?: string | null;
  repeat_reason?: string | null;
  /**
   * WO-HARNESS-XO-MAILBOX-LIFECYCLE-01: collapse repeats of the same subject in
   * a mailbox. Honoured only for a fixed system sender writing to an active
   * mailbox principal (drain_on_start or notify_only); ignored otherwise. See
   * createCollapsedSystemMessage.
   */
  collapse_repeats?: boolean;
}

function bindSenderContext(
  context: DispatchSenderContext
): ReturnType<typeof resolveDispatchSenderCapability> {
  if ('kind' in context && context.kind === 'system') {
    const sender = context.sender;
    // Runtime mirror of FixedDispatchSystemSender (dispatch-sender-authority.ts):
    // 'cauldron-fire' added for WO-HARNESS-T3-COMMAND-CONSUMER-01 so the command
    // consumer can reply as a fixed system sender.
    if (
      sender !== 'dispatch' &&
      sender !== 'overseer' &&
      sender !== 'taskmaster' &&
      sender !== 'cauldron-fire'
    ) {
      throw new Error('dispatch_internal_sender_invalid');
    }
    return {
      sender,
      sender_principal_id: `system:${sender}`,
    };
  }
  if (!(context instanceof DispatchNonSystemCapability)) {
    throw new Error('dispatch_sender_capability_invalid');
  }
  return resolveDispatchSenderCapability(context);
}

export interface TaskmasterNoticeFence {
  taskmasterPausedEpoch: number;
  /**
   * The exact pause state the notice was authorized against. The self-pause
   * notice escapes a soft PAUSED only; a concurrent transition to HARD_PAUSE
   * must refuse the send even at the same epoch.
   */
  taskmasterPausedState: 'PAUSED';
  /**
   * The exact pause scope the notice was authorized against. A concurrent
   * re-pause onto a different scope at the same epoch must refuse the send,
   * because the caller's exemption decision was made against this scope.
   */
  taskmasterPausedScope: string | null;
}

/**
 * Fence for a capped, per-subject enqueue
 * (WO-HARNESS-OVERSEER-VERDICT-TO-TASKMASTER-REMEDIATION-01).
 *
 * WHY THIS EXISTS. Some producers must satisfy two invariants that a single
 * UNIQUE index cannot carry at once:
 *
 *   (A) BOUNDED: at most `maxRows` rows may ever exist for one subject_key,
 *       however concurrent writers interleave.
 *   (B) IDEMPOTENT: a redelivery of the SAME logical unit of work (identified
 *       by `dedupeToken`, not by the key) must not add a second row.
 *
 * Keying on the slot gives (A) but not (B); keying on the token gives (B) but
 * not (A). Doing a read-then-insert in application code gives neither, because
 * the read is not atomic against a concurrent insert -- two callers both pass
 * the dedupe check, then claim different slots.
 *
 * The fence closes that by performing the dedupe read AND the insert inside one
 * transaction: sqlite takes a write lock via BEGIN IMMEDIATE (and serializes
 * in-process through the same promise chain the control plane uses), postgres
 * takes row locks with FOR UPDATE on the existing subject rows.
 *
 * DELIBERATELY NARROW. This is not a general transaction escape hatch. It
 * validates its own preconditions and refuses anything outside them, exactly as
 * the taskmaster notice fence above does, so adding it cannot widen what any
 * other caller may do.
 */
export interface CappedSubjectFence {
  /** Hard ceiling on rows per subject_key. Small positive integer. */
  maxRows: number;
  /**
   * Identifies the logical unit of work. If an existing row for this subject
   * carries the same token, the enqueue is a no-op and the existing row is
   * returned. Extracted from a candidate row body by `readDedupeToken`.
   */
  dedupeToken: string;
  /** Pulls the dedupe token out of a stored row body; null when absent. */
  readDedupeToken: (body: string) => string | null;
  /** Builds the idempotency key for attempt slot N (1-based). */
  slotKey: (slot: number) => string;
  /** Builds the row body for the slot actually claimed (1-based). */
  slotBody: (slot: number) => string;
}

export interface CappedSubjectEnqueueResult {
  /** The row this subject now holds for the caller's unit of work. */
  message: DispatchMessage;
  /** True when THIS call inserted it; false for a dedupe hit or a full cap. */
  claimed: boolean;
  /** The slot actually claimed (1-based), or null when nothing was inserted. */
  slot: number | null;
  /** Set when claimed === false, so the caller can report honestly. */
  reason?: 'duplicate_unit_of_work' | 'cap_exhausted';
}

/**
 * Atomically dedupe-then-claim one capped slot under a subject key.
 *
 * Returns `claimed: false` with `reason: 'duplicate_unit_of_work'` when this
 * unit of work already has a row, and `reason: 'cap_exhausted'` when every slot
 * is taken. Neither is an error -- both are correct refusals the caller reports.
 */
export async function createCappedSubjectMessage(
  context: DispatchSenderContext,
  data: CreateAuthenticatedMessageData,
  fence: CappedSubjectFence
): Promise<CappedSubjectEnqueueResult> {
  if ('supersedes_id' in data) throw new Error('dispatch_supersedes_guarded_path_required');
  const bound = bindSenderContext(context);
  // Preconditions. Fail closed rather than silently degrading to a racy path:
  // a caller that cannot state a subject_key and a sane cap does not get the
  // fence, because without them neither invariant is even expressible.
  if (
    !Number.isSafeInteger(fence.maxRows) ||
    fence.maxRows < 1 ||
    fence.maxRows > 16 ||
    !data.subject_key ||
    fence.dedupeToken.length === 0
  ) {
    throw new Error('capped_subject_fence_invalid');
  }
  const db = getDatabase();
  const subjectKey = normalizeDispatchSubjectKey(data.subject_key);
  // The INSERT path stores the CANONICAL recipient (trimmed + lowercased), so
  // the dedupe read must filter on the same value. Matching on the raw string
  // would silently miss existing rows whenever a caller passed a differently
  // cased recipient, defeating invariant (B) without any visible error.
  const canonicalRecipient = canonicalizePrincipal(data.recipient);

  const claim = async (query: DispatchQueryExecutor): Promise<CappedSubjectEnqueueResult> => {
    // Read the subject's existing rows under the transaction's lock. FOR UPDATE
    // on postgres makes concurrent claimers queue behind this read instead of
    // observing the same pre-insert state; sqlite already holds a write lock.
    const existing = await query<DispatchMessageRow>(
      // No FOR UPDATE: it cannot lock an empty subject, which is the case that
      // matters. Serialization comes from BEGIN IMMEDIATE (sqlite) or the
      // advisory lock + SERIALIZABLE (postgres) established before this read.
      `SELECT * FROM agent_dispatch_messages
       WHERE subject_key = $1 AND recipient = $2
       ORDER BY created_at ASC`,
      [subjectKey, canonicalRecipient]
    );

    // (B) IDEMPOTENT -- settled by identity, inside the lock, so a concurrent
    // redelivery of the same unit of work cannot slip past this check.
    const taken = new Set<string>();
    for (const row of existing.rows) {
      const message = normalizeMessage(row);
      if (fence.readDedupeToken(message.body) === fence.dedupeToken) {
        return { message, claimed: false, slot: null, reason: 'duplicate_unit_of_work' };
      }
      taken.add(message.idempotency_key);
    }

    // (A) BOUNDED -- the slot space is the ceiling, so the cap cannot be
    // exceeded no matter how many callers arrive.
    for (let slot = 1; slot <= fence.maxRows; slot += 1) {
      const key = fence.slotKey(slot);
      if (taken.has(key)) continue;
      const slotBody = fence.slotBody(slot);
      const message = await createAuthenticatedMessageWithQuery(query, {
        bound,
        data: { ...data, idempotency_key: key, body: slotBody },
      });
      // createAuthenticatedMessageWithQuery returns the EXISTING row on an
      // idempotency conflict rather than throwing, so a bare `true` would
      // report a replay as a fresh insert (PR #740 round 6). Inside the lock a
      // conflict should be impossible; assert it rather than trust it, because
      // a silent false positive here is what the whole fence exists to prevent.
      return { message, claimed: message.body === slotBody, slot };
    }

    const last = existing.rows[existing.rows.length - 1];
    if (!last) throw new Error('capped_subject_fence_cap_without_rows');
    return { message: normalizeMessage(last), claimed: false, slot: null, reason: 'cap_exhausted' };
  };

  if (db.dialect === 'sqlite') {
    // BEGIN IMMEDIATE takes the write lock up front, and the control plane's
    // promise chain serializes callers inside this process.
    return withOverseerControlPlaneImmediateTransaction(db, claim);
  }

  // POSTGRES NEEDS AN EXPLICIT LOCK, not FOR UPDATE.
  //
  // FOR UPDATE locks the rows a SELECT actually returns, so it cannot lock an
  // EMPTY subject and cannot stop a concurrent insert from appearing. Two first
  // deliveries under READ COMMITTED both saw no rows and both picked slot 1
  // (PR #740 round 6). The UNIQUE index stopped the duplicate row, but the
  // allocation itself was never serialized.
  //
  // A transaction-scoped advisory lock on the subject key exists whether or not
  // any row does, which is exactly the missing primitive. SERIALIZABLE plus a
  // 40001 retry matches the pattern already proven in
  // overseer-control-plane.ts (withSerializedTransaction), including the
  // in-process queue, because two pooled connections in one process would
  // otherwise contend on the advisory lock and deadlock-retry needlessly.
  const lockKey = `dispatch:capped-subject:${subjectKey}:${canonicalRecipient}`;
  return withCappedSubjectProcessSerialization(lockKey, async () => {
    for (let attempt = 1; attempt <= 5; attempt += 1) {
      try {
        return await db.withTransaction(async query => {
          await query('SET TRANSACTION ISOLATION LEVEL SERIALIZABLE');
          await query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [lockKey]);
          return claim(query);
        });
      } catch (error) {
        // 40001 = serialization failure. Anything else is a real error.
        if ((error as { readonly code?: unknown }).code !== '40001') throw error;
        if (attempt === 5) {
          throw new Error('capped_subject_fence_serialization_retry_exhausted', { cause: error });
        }
        await new Promise(resolve => setTimeout(resolve, attempt * attempt * 10));
      }
    }
    throw new Error('capped_subject_fence_serialization_retry_unreachable');
  });
}

/**
 * Serializes same-subject fence calls within this process before they reach
 * postgres, so pooled connections queue instead of fighting over the advisory
 * lock. Keyed per subject: unrelated subjects never block each other.
 */
const cappedSubjectTails = new Map<string, Promise<void>>();

async function withCappedSubjectProcessSerialization<T>(
  lockKey: string,
  fn: () => Promise<T>
): Promise<T> {
  const prior = cappedSubjectTails.get(lockKey) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>(resolve => {
    release = resolve;
  });
  const tail = prior.then(() => current);
  cappedSubjectTails.set(lockKey, tail);
  await prior;
  try {
    return await fn();
  } finally {
    release();
    if (cappedSubjectTails.get(lockKey) === tail) cappedSubjectTails.delete(lockKey);
  }
}

export function createAuthenticatedMessage(
  context: DispatchSenderContext,
  data: CreateAuthenticatedMessageData
): Promise<DispatchMessage>;
export function createAuthenticatedMessage(
  context: DispatchSenderContext,
  data: CreateAuthenticatedMessageData,
  fence: TaskmasterNoticeFence
): Promise<DispatchMessage | null>;
export async function createAuthenticatedMessage(
  context: DispatchSenderContext,
  data: CreateAuthenticatedMessageData,
  fence?: TaskmasterNoticeFence
): Promise<DispatchMessage | null> {
  if ('supersedes_id' in data) throw new Error('dispatch_supersedes_guarded_path_required');
  const bound = bindSenderContext(context);
  const db = getDatabase();
  if (fence !== undefined) {
    if (
      bound.sender_principal_id !== 'system:taskmaster' ||
      !Number.isSafeInteger(fence.taskmasterPausedEpoch) ||
      fence.taskmasterPausedEpoch < 0 ||
      fence.taskmasterPausedState !== 'PAUSED' ||
      data.task_type !== 'agent_message' ||
      data.recipient !== 'duty-officer' ||
      !data.idempotency_key.startsWith('tm:self-pause:')
    ) {
      throw new Error('taskmaster_notice_fence_invalid');
    }
    const enqueue = async (query: DispatchQueryExecutor): Promise<DispatchMessage | null> => {
      // Serialize with resetTaskmaster, through the actual queue insertion.
      // PostgreSQL uses one pinned connection and locks the same singleton.
      const control = await query<{
        pause_state: string;
        pause_scope: string | null;
        epoch: number | string;
      }>(
        'SELECT pause_state, pause_scope, epoch FROM tm_control WHERE id = 1' +
          (db.dialect === 'postgres' ? ' FOR UPDATE' : '')
      );
      const row = control.rows[0];
      // Assert the EXACT state this notice was authorized against, not merely
      // "not RUNNING". A concurrent setPauseState to HARD_PAUSE, or a re-pause
      // onto a different scope, does not increment the epoch, so epoch equality
      // alone would let the notice escape a pause it was never authorized for.
      if (
        row?.pause_state !== fence.taskmasterPausedState ||
        (row.pause_scope ?? null) !== (fence.taskmasterPausedScope ?? null) ||
        Number(row.epoch) !== fence.taskmasterPausedEpoch
      ) {
        return null;
      }
      return createAuthenticatedMessageWithQuery(query, { bound, data });
    };
    return db.dialect === 'sqlite'
      ? withOverseerControlPlaneImmediateTransaction(db, enqueue)
      : db.withTransaction(enqueue);
  }
  if (data.collapse_repeats === true && 'kind' in context && context.kind === 'system') {
    return createCollapsedSystemMessage(bound, data);
  }
  return createAuthenticatedMessageWithQuery((sql, params) => db.query(sql, params), {
    bound,
    data,
  });
}

const DISPATCH_REPEAT_COOLDOWN_DEFAULT_HOURS = 24;
const HOUR_MS = 3_600_000;

/**
 * DISPATCH_REPEAT_COOLDOWN_HOURS (WO-HARNESS-XO-MAILBOX-LIFECYCLE-01). Unset or
 * empty gives 24. A finite number >= 0 is used as given, so 0 disables the
 * cooldown and every collapsing send writes a row. Anything else gives 24.
 * Deliberately not `Number(x) || 24`, which would turn 0 into 24.
 */
export function dispatchRepeatCooldownHours(
  env: Record<string, string | undefined> = process.env
): number {
  const raw = env.DISPATCH_REPEAT_COOLDOWN_HOURS;
  if (raw === undefined || raw.trim() === '') return DISPATCH_REPEAT_COOLDOWN_DEFAULT_HOURS;
  const hours = Number(raw);
  return Number.isFinite(hours) && hours >= 0 ? hours : DISPATCH_REPEAT_COOLDOWN_DEFAULT_HOURS;
}

/** One mailbox repeat group: recipient, sender principal and subject. */
interface RepeatGroup {
  recipient: string;
  senderPrincipalId: string;
  /** The subject: subject_key when set, else correlation_id. */
  subjectKey: string | null;
  correlationId: string;
}

/**
 * The repeat group for a send, or null when collapse does not apply: only a
 * fixed system sender (system:*) writing to an active mailbox principal. A
 * worker_poll recipient (review queues, duty-officer) is never collapsed,
 * because its rows are work items a worker claims, not notices a person reads.
 */
async function resolveRepeatGroup(
  query: DispatchQueryExecutor,
  bound: { sender: string; sender_principal_id: string | null },
  data: CreateAuthenticatedMessageData
): Promise<RepeatGroup | null> {
  const senderPrincipalId = bound.sender_principal_id;
  if (!senderPrincipalId?.startsWith('system:')) return null;
  const assessment = await assessDispatchRecipientWithQuery(query, data.recipient);
  if (!assessment.ok || !isMailboxDeliveryMode(assessment.delivery_mode)) return null;
  return {
    recipient: assessment.canonical_principal,
    senderPrincipalId,
    subjectKey: data.subject_key == null ? null : normalizeDispatchSubjectKey(data.subject_key),
    correlationId: data.correlation_id,
  };
}

/** Open (queued, unread, unaddressed, undisposed) rows of one group, oldest first. */
async function listOpenRepeats(
  query: DispatchQueryExecutor,
  group: RepeatGroup
): Promise<DispatchMessage[]> {
  const subjectClause =
    group.subjectKey === null ? 'subject_key IS NULL AND correlation_id = $3' : 'subject_key = $3';
  const order =
    getDatabase().dialect === 'postgres'
      ? 'ORDER BY created_at ASC, seq ASC'
      : 'ORDER BY created_at ASC, COALESCE(seq, rowid) ASC';
  const result = await query<DispatchMessageRow>(
    `SELECT * FROM agent_dispatch_messages
     WHERE recipient = $1 AND sender_principal_id = $2 AND ${subjectClause}
       AND status = 'queued' AND acknowledged_at IS NULL AND addressed_at IS NULL
       AND route_disposition IS NULL
     ${order}`,
    [group.recipient, group.senderPrincipalId, group.subjectKey ?? group.correlationId]
  );
  return result.rows.map(normalizeMessage);
}

const PRIORITY_RANK: Readonly<Record<DispatchMessagePriority, number>> = {
  blocker: 0,
  normal: 1,
  heartbeat: 2,
};

/**
 * The newest open row younger than the cooldown that may suppress a send of
 * `priority`, or null (rows are oldest first). Only a row of the same or a
 * higher priority suppresses: a blocker is never swallowed by an open normal
 * row (its escalation would never start); it is written and folds the older
 * rows in instead.
 */
function newestInsideCooldown(
  rows: DispatchMessage[],
  cooldownHours: number,
  priority: DispatchMessagePriority
): DispatchMessage | null {
  if (!(cooldownHours > 0)) return null;
  const cutoff = Date.now() - cooldownHours * HOUR_MS;
  const sendRank = PRIORITY_RANK[priority] ?? PRIORITY_RANK.normal;
  let found: DispatchMessage | null = null;
  for (const row of rows) {
    const created = Date.parse(row.created_at);
    const rowRank = PRIORITY_RANK[row.priority] ?? PRIORITY_RANK.normal;
    if (Number.isFinite(created) && created > cutoff && rowRank <= sendRank) found = row;
  }
  return found;
}

function foldedInLine(olders: DispatchMessage[]): string {
  return `Folded in: ${String(olders.length)} earlier open notice(s) for this subject (${olders
    .map(row => row.id)
    .join(', ')}).`;
}

/**
 * The surviving row's body, telling a reader what was folded into it. A JSON
 * object body (Duty Officer escalations, handoffs) gains a `folded_in` field so
 * it stays valid JSON; any other body gains the "Folded in:" line.
 */
function bodyWithFoldedIn(body: string, olders: DispatchMessage[]): string {
  if (olders.length === 0) return body;
  try {
    const parsed: unknown = JSON.parse(body);
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return JSON.stringify({
        ...(parsed as Record<string, unknown>),
        folded_in: { count: olders.length, ids: olders.map(row => row.id) },
      });
    }
  } catch {
    // Not JSON: fall through to the plain-text line.
  }
  return `${body}\n${foldedInLine(olders)}`;
}

/**
 * The open row that would suppress this send under the cooldown, or null.
 * Read-only: the Taskmaster expectation recovery uses it to tell a suppressed
 * retry (no row carries its key, by design) from a crashed one.
 */
export async function findRepeatSuppressor(
  context: DispatchSenderContext,
  data: CreateAuthenticatedMessageData
): Promise<DispatchMessage | null> {
  const bound = bindSenderContext(context);
  const query: DispatchQueryExecutor = (sql, params) => getDatabase().query(sql, params);
  const group = await resolveRepeatGroup(query, bound, data);
  if (!group) return null;
  return newestInsideCooldown(
    await listOpenRepeats(query, group),
    dispatchRepeatCooldownHours(),
    data.priority ?? 'normal'
  );
}

/**
 * Collapse wrapper (WO-HARNESS-XO-MAILBOX-LIFECYCLE-01). In one transaction:
 * idempotency check; cooldown lookup over the open rows of the same recipient,
 * sender and subject (subject_key, else correlation_id); then either nothing is
 * written and the EXISTING open row is returned (a row younger than
 * DISPATCH_REPEAT_COOLDOWN_HOURS exists), or the new row is inserted with a
 * "Folded in:" line naming the older open rows, and each of those is superseded
 * by supersedeRepeatByNewer (status done, route_disposition superseded; never
 * cancelled). Not for callers inside an outer transaction: SQLite refuses
 * nested transactions, and none of the emitters runs in one.
 */
async function createCollapsedSystemMessage(
  bound: { sender: string; sender_principal_id: string | null },
  data: CreateAuthenticatedMessageData
): Promise<DispatchMessage> {
  const db = getDatabase();
  const cooldownHours = dispatchRepeatCooldownHours();
  const run = async (query: DispatchQueryExecutor): Promise<DispatchMessage> => {
    const existing = await findIdempotentMessage(query, data.idempotency_key, bound);
    const existingRow = existing.rows[0];
    if (existingRow) return normalizeMessage(existingRow);
    const group = await resolveRepeatGroup(query, bound, data);
    if (!group) return createAuthenticatedMessageWithQuery(query, { bound, data });
    if (db.dialect === 'postgres') {
      await query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
        `dispatch:repeat:${group.recipient}:${group.senderPrincipalId}:${group.subjectKey ?? `corr:${group.correlationId}`}`,
      ]);
    }
    const open = await listOpenRepeats(query, group);
    const suppressor = newestInsideCooldown(open, cooldownHours, data.priority ?? 'normal');
    if (suppressor) {
      log.info(
        {
          suppressedKey: data.idempotency_key,
          existingId: suppressor.id,
          recipient: group.recipient,
          sender: group.senderPrincipalId,
          subjectKey: group.subjectKey,
          cooldownHours,
        },
        'dispatch.repeat_suppressed'
      );
      return suppressor;
    }
    // Only rows of the same or a lower priority are folded in: an open blocker is
    // never retired by a newer normal or heartbeat row; it stays open on its own.
    const sendRank = PRIORITY_RANK[data.priority ?? 'normal'] ?? PRIORITY_RANK.normal;
    const foldable = open.filter(
      row => (PRIORITY_RANK[row.priority] ?? PRIORITY_RANK.normal) >= sendRank
    );
    const body = bodyWithFoldedIn(data.body, foldable);
    const newer = await createAuthenticatedMessageWithQuery(query, {
      bound,
      data: { ...data, body },
    });
    for (const older of foldable) {
      const superseded = await supersedeRepeatByNewer(
        { older_id: older.id, newer_id: newer.id, actor: group.senderPrincipalId },
        query
      );
      if (!superseded) throw new Error('dispatch_repeat_supersede_lost_race');
    }
    if (foldable.length > 0) {
      log.info(
        {
          newerId: newer.id,
          foldedIds: foldable.map(row => row.id),
          sender: group.senderPrincipalId,
        },
        'dispatch.repeat_collapsed'
      );
    }
    return newer;
  };
  return withRetriedMailboxTransaction(() => db.withTransaction(run, MAILBOX_TRANSACTION_OPTIONS));
}

const defaultDispatchQuery: DispatchQueryExecutor = (sql, params) =>
  getDatabase().query(sql, params);

/**
 * Retire an OLDER open mailbox repeat in favour of a NEWER row of the same group
 * (WO-HARNESS-XO-MAILBOX-LIFECYCLE-01). The older row becomes status done with
 * completed_at set, route_disposition superseded and result_body
 * {"reason":"repeat","superseded_by":<newer id>}; it stays readable and is
 * NEVER cancelled (cancellation means cancellation only). The newer row is not
 * touched. Only an older row still queued, never acknowledged or addressed, not
 * already disposed, from a system:* sender, and matching the newer row's
 * recipient, sender and subject (subject_key, else correlation_id) is changed;
 * anything else returns null. The actor must start with system:.
 */
export async function supersedeRepeatByNewer(
  data: { older_id: string; newer_id: string; actor: string },
  query?: DispatchQueryExecutor
): Promise<DispatchMessage | null> {
  if (!data.actor.startsWith('system:') || data.older_id === data.newer_id) return null;
  const execute: DispatchQueryExecutor = query ?? defaultDispatchQuery;
  const now = nowIso();
  const update = await execute(
    `UPDATE agent_dispatch_messages
     SET status = 'done',
         route_disposition = 'superseded',
         route_disposed_at = $3,
         completed_at = $3,
         result_body = $4,
         lease_owner = NULL,
         lease_expires_at = NULL
     WHERE id = $1
       AND status = 'queued'
       AND acknowledged_at IS NULL
       AND addressed_at IS NULL
       AND route_disposition IS NULL
       AND sender_principal_id LIKE 'system:%'
       AND EXISTS (
         SELECT 1 FROM agent_dispatch_messages newer
         WHERE newer.id = $2
           AND newer.recipient = agent_dispatch_messages.recipient
           AND newer.sender_principal_id = agent_dispatch_messages.sender_principal_id
           AND (
             (newer.subject_key IS NOT NULL
               AND newer.subject_key = agent_dispatch_messages.subject_key)
             OR (newer.subject_key IS NULL AND agent_dispatch_messages.subject_key IS NULL
               AND newer.correlation_id = agent_dispatch_messages.correlation_id)
           )
       )`,
    [
      data.older_id,
      data.newer_id,
      now,
      JSON.stringify({ reason: 'repeat', superseded_by: data.newer_id }),
    ]
  );
  if (update.rowCount !== 1) return null;
  const message = await readMessageInTransaction(execute, data.older_id);
  log.info(
    { olderId: data.older_id, newerId: data.newer_id, actor: data.actor },
    'dispatch.repeat_superseded'
  );
  return message;
}

/**
 * SQL expression producing the next `seq` (the database-assigned insertion
 * order; see migration 047 and migrateDispatchSeq).
 *
 * Postgres: the column is an IDENTITY, so DEFAULT draws from its sequence.
 * SQLite: no DEFAULT is possible on a column added by ALTER TABLE, so take one
 * past the current maximum. Both are evaluated by the database inside the
 * INSERT -- which is what makes the order correct across concurrent writers and
 * restarts, as a client clock cannot be -- and both are visible to RETURNING *,
 * unlike an AFTER INSERT trigger.
 *
 * The SQLite maximum is taken over COALESCE(seq, rowid), NOT over seq alone.
 * Review finding (Overseer, PR #800): the write scale and the read scale must
 * be the SAME scale. Newest-first reads order by COALESCE(seq, rowid), so a
 * raw/fixture/import row inserted with seq = NULL has an effective ordering
 * value of its rowid. Computing the next seq from MAX(seq) alone ignored those
 * rows, so a NULL-seq row with a high rowid could tie or outrank the next
 * normally-inserted row -- an undefined tie, breaking the total order this
 * column exists to guarantee.
 */
function seqValueExpression(): string {
  return getDatabase().dialect === 'postgres'
    ? 'DEFAULT'
    : '(SELECT COALESCE(MAX(COALESCE(seq, rowid)), 0) + 1 FROM agent_dispatch_messages)';
}

/**
 * Newest-first ordering expression.
 *
 * `seq` is the ordering key, but rows written by paths that bypass
 * createMessage (raw SQL, fixtures, imports) can carry NULL until the next
 * open heals them. On SQLite those fall back to `rowid`, which is the same
 * insertion counter seq is derived from, so ordering stays defined for every
 * row. Postgres has no rowid, and its IDENTITY default fills seq for every
 * inserter, so the column alone is sufficient there.
 */
function newestFirstOrder(): string {
  return getDatabase().dialect === 'postgres'
    ? 'ORDER BY seq DESC'
    : 'ORDER BY COALESCE(seq, rowid) DESC';
}

function assertDispatchRecipientAllowed(
  sendTo: readonly string[] | undefined,
  recipient: string
): void {
  if (sendTo !== undefined && !sendTo.includes(canonicalizePrincipal(recipient))) {
    throw new DispatchPrincipalAuthError('dispatch_recipient_selector_forbidden', 403);
  }
}

async function authorizeDispatchRecipient(
  query: DispatchQueryExecutor,
  sendTo: readonly string[] | undefined,
  recipient: string
): Promise<void> {
  if (sendTo === undefined) return;
  for (const principalId of sendTo) {
    if (!(await getDispatchPrincipal(query, principalId))) {
      throw new DispatchPrincipalAuthError(
        'dispatch_principal_config_invalid',
        500,
        'dispatch_principal_config_unknown_send_to'
      );
    }
  }
  assertDispatchRecipientAllowed(sendTo, recipient);
}

async function createAuthenticatedMessageWithQuery(
  query: DispatchQueryExecutor,
  input: {
    bound: ReturnType<typeof bindSenderContext>;
    data: CreateAuthenticatedMessageData;
  },
  supersedesId: string | null = null
): Promise<DispatchMessage> {
  const data = input.data;
  const bound = input.bound;
  const senderPrincipalId = bound.sender_principal_id;
  const sender = bound.sender;

  await authorizeDispatchRecipient(query, bound.send_to, data.recipient);
  const existing = await findIdempotentMessage(query, data.idempotency_key, bound);
  const existingRow = existing.rows[0];
  if (existingRow) {
    assertDispatchRecipientAllowed(bound.send_to, existingRow.recipient);
    return normalizeMessage(existingRow);
  }

  const subjectKey =
    data.subject_key == null ? null : normalizeDispatchSubjectKey(data.subject_key);
  const repeatReason = data.repeat_reason?.trim() || null;
  if (subjectKey) {
    const prior = await query<{ id: string }>(
      `SELECT id FROM agent_dispatch_messages WHERE subject_key = $1
       AND (status IN ('done', 'failed') OR task_outcome = 'blocked'
         OR acknowledged_at IS NOT NULL OR addressed_at IS NOT NULL) LIMIT 1`,
      [subjectKey]
    );
    if (prior.rowCount > 0 && !repeatReason) throw new Error('repeat_reason_required');
  }

  const recipientAssessment = await assessDispatchRecipientWithQuery(query, data.recipient);
  if (!recipientAssessment.ok) {
    throw new Error(`dispatch_recipient_rejected:${recipientAssessment.reason}`);
  }
  if (recipientAssessment.canonical_principal === 'board' && data.recipient_alias !== 'board') {
    throw new Error('dispatch_recipient_rejected:board_alias_metadata_required');
  }

  const now = nowIso();
  const result = await query<CompatibleDispatchMessageRow>(
    // `seq` is assigned INLINE, not by an AFTER INSERT trigger: SQLite
    // evaluates RETURNING * before such a trigger fires, so the caller would be
    // handed seq = NULL while the stored row held a value. Assigning it here
    // keeps the returned row and the stored row identical on both engines.
    //
    // The expression is dialect-neutral. On Postgres the column is an IDENTITY
    // (migration 047) whose sequence already produces the next value, so
    // DEFAULT is used; SQLite has no DEFAULT for it, so the next value is read
    // from the table. The subquery runs inside the same statement, and every
    // caller of this path is already serialized by the dispatch write
    // transaction, so it cannot interleave with another insert.
    `INSERT INTO agent_dispatch_messages
     (id, correlation_id, idempotency_key, task_type, sender, sender_principal_id, recipient, body, status, created_at, not_before, priority, fencing_token,
      recipient_alias, motion_id, motion_revision_sha, subject_key, repeat_reason, supersedes_id, seq)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'queued', $9, $10, $11, 0, $12, $13, $14, $15, $16, $17,
             ${seqValueExpression()})
     ON CONFLICT DO NOTHING
     RETURNING *`,
    [
      randomUUID(),
      data.correlation_id,
      data.idempotency_key,
      data.task_type,
      sender,
      senderPrincipalId,
      recipientAssessment.canonical_principal,
      data.body,
      now,
      data.not_before ?? null,
      data.priority ?? 'normal',
      data.recipient_alias ?? null,
      data.motion_id ?? null,
      data.motion_revision_sha ?? null,
      subjectKey,
      repeatReason,
      supersedesId,
    ]
  );
  const row = result.rows[0];
  if (row) return normalizeMessage(row);

  const conflict = await findIdempotentMessage(query, data.idempotency_key, bound);
  const conflictRow = conflict.rows[0];
  if (!conflictRow) throw new Error('dispatch_idempotency_namespace_conflict');
  assertDispatchRecipientAllowed(bound.send_to, conflictRow.recipient);
  return normalizeMessage(conflictRow);
}

async function findIdempotentMessage(
  query: DispatchQueryExecutor,
  idempotencyKey: string,
  bound: { sender: string; sender_principal_id: string | null }
): Promise<QueryResult<CompatibleDispatchMessageRow>> {
  return query<CompatibleDispatchMessageRow>(
    bound.sender_principal_id === null
      ? `SELECT * FROM agent_dispatch_messages
         WHERE idempotency_key = $1 AND sender_principal_id IS NULL`
      : `SELECT * FROM agent_dispatch_messages
         WHERE idempotency_key = $1 AND sender_principal_id = $2`,
    bound.sender_principal_id === null
      ? [idempotencyKey]
      : [idempotencyKey, bound.sender_principal_id]
  );
}

export async function getMessage(id: string): Promise<DispatchMessage | null> {
  const result = await getDatabase().query<DispatchMessageRow>(
    'SELECT * FROM agent_dispatch_messages WHERE id = $1',
    [id]
  );
  const row = result.rows[0];
  return row ? normalizeMessage(row) : null;
}

/**
 * Messages carrying an EXACT correlation_id, newest-first.
 *
 * EXISTS FOR THE OVERSEER RECHECK PATH (bdc-harness #782). To decide whether a
 * completed check authorizes an automatic re-review, the ingest must read the
 * standing submit receipt for one exact PR head. Those receipts are written to
 * the `operator` recipient with `correlation_id` = the head-bound review
 * correlation id and (on this lineage) no subject_key, so neither the
 * subject_key query nor a `listMessages` page can find them: `listMessages`
 * hard-caps `limit` at 500 with no offset or cursor, while the live store holds
 * thousands of queued operator rows (#761 backlog). A genuinely older receipt
 * -- exactly the one a stale CHANGES_REQUESTED verdict lives in -- sits well
 * outside any single page.
 *
 * Equality, not a prefix: the caller already knows the exact head it is asking
 * about, so an indexed exact match is both cheaper and narrower than a scan.
 */
export async function listMessagesByCorrelationId(filters: {
  correlationId: string;
  recipient?: string;
  limit?: number;
}): Promise<DispatchMessage[]> {
  const limit = Math.max(1, Math.min(filters.limit ?? 50, 500));
  const params: unknown[] = [filters.correlationId];
  let where = 'correlation_id = $1';
  if (filters.recipient) {
    params.push(canonicalizePrincipal(filters.recipient));
    where += ` AND recipient = $${params.length}`;
  }
  params.push(limit);
  const result = await getDatabase().query<DispatchMessageRow>(
    `SELECT * FROM agent_dispatch_messages
     WHERE ${where}
     ORDER BY created_at DESC, id DESC
     LIMIT $${params.length}`,
    params
  );
  return result.rows.map(normalizeMessage);
}

/**
 * One keyset page of messages for a recipient, filtered by task_type and status,
 * in ASCENDING order of the database-assigned `seq`.
 *
 * WHY THIS EXISTS (Overseer review finding, PR #786 @45aa739e). The
 * stale-verdict sweep needs to walk EVERY completed review item in the store,
 * but `listMessages` hard-caps `limit` at 500 and offers no offset or cursor.
 * The live store holds ~4,900 dispatch rows and the review recipient alone
 * already holds ~494, so a sweep paging with an in-memory array index re-fetched
 * the same capped page forever: once its cursor passed the candidates inside
 * that page it simply rewound, and any completed review beyond row 500 was
 * permanently unreachable. Same failure class as the one
 * `listMessagesByCorrelationId` above was added to fix.
 *
 * KEYSET, NOT OFFSET. `afterSeq` resumes strictly after a seq the caller has
 * already seen, so each page is a genuinely different slice no matter how many
 * rows were inserted between calls -- an OFFSET would skip or repeat rows as the
 * table grows underneath the walk. `seq` is the database-assigned total order
 * from migration 047, which is precisely why it is a safe resume token: it is
 * assigned at the one serialization point every writer shares, unlike
 * `created_at`, whose millisecond resolution ties on back-to-back inserts.
 *
 * ASCENDING on purpose. The sweep wants oldest-first (the stalest verdicts are
 * the ones most worth revisiting), and an ascending keyset is monotonic: rows
 * inserted during a walk land after the cursor and are picked up on a later
 * pass, never causing a page to shift under it.
 *
 * Filtering task_type and status IN THE QUERY is what makes the page size mean
 * something: the sweep's previous in-memory filter meant a page of 500 could
 * yield only a handful of usable candidates.
 */
export async function listMessagesBySeqCursor(filters: {
  recipient: string;
  task_type?: string;
  status?: DispatchMessageStatus;
  /** Exclusive lower bound: return rows whose ordering value is strictly above. */
  afterSeq?: number;
  limit?: number;
  /**
   * Only rows still open for a reader: not deferred (`not_before` passed or
   * unset), not addressed, and with no route disposition. The same open-row
   * filter `listMessages` applies to `status: 'queued'`, so a keyset walk of a
   * mailbox is not diluted by rows another component already disposed.
   */
  openOnly?: boolean;
}): Promise<SeqCursorMessage[]> {
  const limit = Math.max(1, Math.min(filters.limit ?? 100, 500));
  // Same effective ordering value the newest-first reads use, so a cursor taken
  // from one is meaningful to the other: on SQLite a raw/fixture/import row can
  // still carry seq = NULL until the next open heals it, and its effective
  // position is its rowid.
  const seqExpression = getDatabase().dialect === 'postgres' ? 'seq' : 'COALESCE(seq, rowid)';
  const params: unknown[] = [canonicalizePrincipal(filters.recipient)];
  const clauses = [`recipient = $${params.length}`];
  if (filters.task_type) {
    params.push(filters.task_type);
    clauses.push(`task_type = $${params.length}`);
  }
  if (filters.status) {
    params.push(filters.status);
    clauses.push(`status = $${params.length}`);
  }
  if (typeof filters.afterSeq === 'number') {
    params.push(filters.afterSeq);
    clauses.push(`${seqExpression} > $${params.length}`);
  }
  if (filters.openOnly) {
    params.push(nowIso());
    clauses.push(`(not_before IS NULL OR not_before <= $${params.length})`);
    clauses.push('addressed_at IS NULL');
    clauses.push('route_disposition IS NULL');
  }
  params.push(limit);
  const result = await getDatabase().query<DispatchMessageRow & { cursor_seq: unknown }>(
    `SELECT *, ${seqExpression} AS cursor_seq FROM agent_dispatch_messages
     WHERE ${clauses.join(' AND ')}
     ORDER BY ${seqExpression} ASC
     LIMIT $${params.length}`,
    params
  );
  // `cursor_seq` is selected explicitly rather than read off the row's `seq`:
  // it is COALESCE(seq, rowid), never null. The row's own `seq` (null when never
  // assigned) is coerced to a number by normalizeMessage, like every reader.
  return result.rows.map(row => ({
    ...normalizeMessage(row),
    cursor_seq: Number(row.cursor_seq),
  }));
}

export async function listMessages(filters: {
  recipient?: string;
  status?: DispatchMessageStatus;
  limit?: number;
  allowBoardAlias?: boolean;
  subject_key?: string;
  route_disposition?: DispatchRouteDisposition;
  /**
   * Lexical lower bound on created_at (WO-HARNESS-DISPATCH-ROUTING-CUTOFF-01).
   * Pass a DATE prefix such as '2026-11-01': it orders correctly against both
   * ISO ('2026-11-01T...') and SQLite datetime ('2026-11-01 ...') text, so the
   * oldest-first queued page is not filled with fenced history rows.
   */
  created_at_gte?: string;
  /**
   * Keep only rows whose raw body text contains this literal substring
   * (WO-HARNESS-MERGE-MANAGER-RECOVERY-01). The review-conflict lookup passes the exact
   * head SHA so rows for older heads of the same pull request cannot fill the page.
   * A necessary-condition filter: callers still parse and check the body.
   */
  body_contains?: string;
}): Promise<DispatchMessage[]> {
  const clauses: string[] = [];
  const params: unknown[] = [];
  if (filters.recipient) {
    const canonicalRecipient = canonicalizePrincipal(filters.recipient);
    params.push(canonicalRecipient);
    const recipientParam = `$${params.length}`;
    if (filters.allowBoardAlias) {
      const resolved = await resolveDispatchRecipient('board');
      if (resolved.ok && resolved.recipient === canonicalRecipient) {
        clauses.push(
          `(recipient = ${recipientParam} OR (recipient_alias = 'board' AND status = 'queued'))`
        );
      } else {
        if (!resolved.ok && filters.status === 'queued') {
          await recordBoardDeferrals();
        }
        clauses.push(`recipient = ${recipientParam}`);
      }
    } else {
      clauses.push(`recipient = ${recipientParam}`);
    }
  }
  if (filters.status) {
    params.push(filters.status);
    clauses.push(`status = $${params.length}`);
  }
  if (filters.subject_key !== undefined) {
    params.push(normalizeDispatchSubjectKey(filters.subject_key));
    clauses.push(`subject_key = $${params.length}`);
  }
  if (filters.route_disposition !== undefined) {
    params.push(filters.route_disposition);
    clauses.push(`route_disposition = $${params.length}`);
  }
  if (filters.created_at_gte !== undefined) {
    params.push(filters.created_at_gte);
    clauses.push(`created_at >= $${params.length}`);
  }
  if (filters.body_contains !== undefined) {
    params.push(`%${escapeLikeLiteral(filters.body_contains)}%`);
    clauses.push(`body LIKE $${params.length} ESCAPE '\\'`);
  }
  if (filters.status === 'queued') {
    params.push(nowIso());
    clauses.push(`(not_before IS NULL OR not_before <= $${params.length})`);
    clauses.push('addressed_at IS NULL');
    if (filters.route_disposition === undefined) {
      clauses.push('route_disposition IS NULL');
    }
  }
  params.push(Math.max(1, Math.min(filters.limit ?? 100, 500)));
  const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
  const order =
    filters.subject_key !== undefined
      ? // seq (DB-assigned insertion counter) IS the newest-first key -- not a
        // tiebreak after created_at, which a clock-skewed or restarted writer
        // can set lower than rows inserted before it. collectVerdicts depends
        // on this contract holding across writers.
        newestFirstOrder()
      : filters.status === 'queued'
        ? "ORDER BY CASE priority WHEN 'blocker' THEN 0 WHEN 'normal' THEN 1 ELSE 2 END, created_at ASC"
        : 'ORDER BY created_at ASC';
  const result = await getDatabase().query<DispatchMessageRow>(
    `SELECT * FROM agent_dispatch_messages ${where} ${order} LIMIT $${params.length}`,
    params
  );
  return result.rows.map(normalizeMessage);
}

/**
 * Escapes LIKE metacharacters so a caller-supplied prefix matches literally.
 * Pairs with the `ESCAPE '\'` clause on every LIKE built from this helper.
 */
function escapeLikeLiteral(value: string): string {
  return value.replace(/[\\%_]/g, character => `\\${character}`);
}

/**
 * Messages whose correlation_id starts with `prefix` and that carry NO
 * subject_key, newest-first.
 *
 * EXISTS FOR THE LEGACY-RECEIPT FALLBACK. subject_key was added to Overseer
 * submit receipts in 2026-09; every receipt written before that is
 * subject_key-less and therefore invisible to a subject_key query, even though
 * it still carries a correlation_id that identifies its pull request.
 *
 * Filtering in SQL rather than paging `listMessages` is load-bearing, not an
 * optimization: `listMessages` hard-caps `limit` at 500 and exposes no offset
 * or cursor, so a client-side scan can neither see past the first page nor
 * page beyond it. With ~2,700 queued operator rows in the live store
 * (bdc-harness #761 backlog) a genuinely old receipt sits far outside that
 * window -- exactly the receipt the fallback needs to find.
 *
 * `subject_key IS NULL` is part of the predicate on purpose: rows that DO have
 * a subject_key are already reachable by the indexed query, so excluding them
 * here keeps this strictly a legacy path and keeps the result set small.
 */
/**
 * Newest-first ordering note: created_at is strictly increasing per writer
 * (see nowIso), so it alone expresses insertion order. The trailing id DESC is
 * only a total-order tiebreak for rows written by different processes within
 * the same millisecond -- id is a random UUID and carries no insertion order,
 * so it must never be the key that decides newest-first on its own.
 */
/**
 * Newest-first ordering: `seq` is the PRIMARY key, not a tiebreak.
 *
 * `seq` is the database-assigned insertion counter (Postgres IDENTITY, SQLite
 * MAX+1). Ordering by `created_at` first and `seq` second is NOT an insertion
 * order: a write from a restarted or clock-skewed process carries an older
 * `created_at` and would sort behind rows inserted before it despite a higher
 * `seq`. Since what these callers want is "which row was written last",
 * `seq DESC` alone answers it, and it is the only key correct across concurrent
 * writers and restarts. `id` is a random UUID and must never decide ordering.
 */
export async function listMessagesByCorrelationPrefixWithoutSubjectKey(filters: {
  recipient: string;
  correlationPrefix: string;
  limit?: number;
}): Promise<DispatchMessage[]> {
  const limit = Math.max(1, Math.min(filters.limit ?? 200, 1000));
  const result = await getDatabase().query<DispatchMessageRow>(
    `SELECT * FROM agent_dispatch_messages
     WHERE recipient = $1
       AND subject_key IS NULL
       AND correlation_id LIKE $2 ESCAPE '\\'
     ${newestFirstOrder()}
     LIMIT $3`,
    [
      canonicalizePrincipal(filters.recipient),
      `${escapeLikeLiteral(filters.correlationPrefix)}%`,
      limit,
    ]
  );
  return result.rows.map(normalizeMessage);
}

export async function resolveDispatchRecipient(recipient: string): Promise<
  | {
      ok: true;
      recipient: string;
      recipient_alias: 'board' | null;
      resolved_xo_lease_id: string | null;
      resolved_xo_fencing_token: number | null;
    }
  | { ok: false; reason: 'no_valid_xo_lease' }
> {
  if (recipient !== 'board') {
    return {
      ok: true,
      recipient,
      recipient_alias: null,
      resolved_xo_lease_id: null,
      resolved_xo_fencing_token: null,
    };
  }
  const resolved = await resolveBoardRecipient();
  if (!resolved.ok) return { ok: false, reason: 'no_valid_xo_lease' };
  return {
    ok: true,
    recipient: resolved.principal_id,
    recipient_alias: 'board',
    resolved_xo_lease_id: resolved.lease_id,
    resolved_xo_fencing_token: resolved.fencing_token,
  };
}

async function recordBoardDeferrals(): Promise<void> {
  const result = await getDatabase().query<
    Pick<DispatchMessageRow, 'id' | 'motion_id' | 'motion_revision_sha'>
  >(
    `SELECT id, motion_id, motion_revision_sha
     FROM agent_dispatch_messages
     WHERE recipient_alias = 'board' AND status = 'queued'
     ORDER BY created_at ASC
     LIMIT 100`
  );
  for (const row of result.rows) {
    await appendBoardAuditEvent({
      event_type: 'board_recipient_deferred',
      actor_principal_id: 'dispatch',
      motion_id: row.motion_id,
      motion_revision_sha: row.motion_revision_sha,
      details: { dispatch_message_id: row.id, reason: 'no_valid_xo_lease' },
    });
  }
}

export async function registerWorker(data: {
  worker_id: string;
  host: string;
  capabilities: Record<string, unknown>;
  max_concurrency: number;
}): Promise<DispatchWorker> {
  const now = nowIso();
  const capabilitiesJson = JSON.stringify(data.capabilities);
  const result = await getDatabase().query<DispatchWorkerRow>(
    `INSERT INTO agent_dispatch_workers
     (worker_id, host, capabilities, max_concurrency, status, registered_at, last_heartbeat_at)
     VALUES ($1, $2, $3, $4, 'available', $5, $5)
     ON CONFLICT (worker_id) DO UPDATE SET
       host = EXCLUDED.host,
       capabilities = EXCLUDED.capabilities,
       max_concurrency = EXCLUDED.max_concurrency,
       status = 'available',
       last_heartbeat_at = EXCLUDED.last_heartbeat_at
     RETURNING *`,
    [data.worker_id, data.host, capabilitiesJson, data.max_concurrency, now]
  );
  const row = result.rows[0];
  if (!row) throw new Error('Failed to register dispatch worker');
  return normalizeWorker(row);
}

export async function heartbeatWorker(data: {
  worker_id: string;
  status?: DispatchWorkerStatus;
}): Promise<DispatchWorker | null> {
  const db = getDatabase();
  const now = nowIso();
  if (db.dialect === 'postgres') {
    const result = await db.query<DispatchWorkerRow>(
      `UPDATE agent_dispatch_workers
       SET status = $2, last_heartbeat_at = $3
       WHERE worker_id = $1
       RETURNING *`,
      [data.worker_id, data.status ?? 'available', now]
    );
    const row = result.rows[0];
    return row ? normalizeWorker(row) : null;
  }

  const result = await db.query(
    `UPDATE agent_dispatch_workers
     SET status = $2, last_heartbeat_at = $3
     WHERE worker_id = $1`,
    [data.worker_id, data.status ?? 'available', now]
  );
  if (result.rowCount !== 1) return null;
  return getWorker(data.worker_id);
}

export async function getWorker(workerId: string): Promise<DispatchWorker | null> {
  const result = await getDatabase().query<DispatchWorkerRow>(
    'SELECT * FROM agent_dispatch_workers WHERE worker_id = $1',
    [workerId]
  );
  const row = result.rows[0];
  return row ? normalizeWorker(row) : null;
}

export async function evaluateWorkerStaleness(
  staleAfterMs = DEFAULT_WORKER_STALE_AFTER_MS
): Promise<number> {
  const result = await getDatabase().query(
    `UPDATE agent_dispatch_workers
     SET status = 'unavailable'
     WHERE status = 'available' AND last_heartbeat_at < $1`,
    [staleCutoffIso(staleAfterMs)]
  );
  return result.rowCount;
}

export async function listWorkers(
  staleAfterMs = DEFAULT_WORKER_STALE_AFTER_MS
): Promise<DispatchWorker[]> {
  await evaluateWorkerStaleness(staleAfterMs);
  const result = await getDatabase().query<DispatchWorkerRow>(
    'SELECT * FROM agent_dispatch_workers ORDER BY worker_id ASC'
  );
  return result.rows.map(normalizeWorker);
}

export async function claimMessage(data: {
  id: string;
  worker_id: string;
  delivery_principal?: string | null;
  leaseDurationMs?: number;
  workerStaleAfterMs?: number;
}): Promise<ClaimedDispatchMessage | null> {
  const db = getDatabase();
  await evaluateWorkerStaleness(data.workerStaleAfterMs ?? DEFAULT_WORKER_STALE_AFTER_MS);
  const now = nowIso();
  const leaseExpiresAt = addMillisecondsIso(data.leaseDurationMs ?? DEFAULT_LEASE_DURATION_MS);
  return db.withTransaction(async txQuery => {
    const worker = await txQuery<DispatchWorkerRow>(
      `SELECT * FROM agent_dispatch_workers
       WHERE worker_id = $1 AND status = 'available' AND last_heartbeat_at >= $2`,
      [data.worker_id, staleCutoffIso(data.workerStaleAfterMs ?? DEFAULT_WORKER_STALE_AFTER_MS)]
    );
    if (worker.rowCount !== 1) return null;

    const existing = await txQuery<DispatchMessageRow>(
      'SELECT * FROM agent_dispatch_messages WHERE id = $1',
      [data.id]
    );
    const row = existing.rows[0];
    if (!row) return null;
    const current = normalizeMessage(row);
    const claimable =
      current.status === 'queued' ||
      (current.status === 'claimed' &&
        current.lease_expires_at !== null &&
        new Date(current.lease_expires_at).getTime() <= Date.now());
    const notBeforeReady =
      current.not_before === null || new Date(current.not_before).getTime() <= Date.now();
    if (!claimable || !notBeforeReady) return null;
    let resolvedRecipient: {
      principal_id: string;
      lease_id: string;
      fencing_token: number;
    } | null = null;
    if (current.recipient_alias === 'board') {
      if (!data.delivery_principal) return null;
      const lease = (
        await txQuery<{
          lease_id: string;
          principal_id: string;
          fencing_token: number | string;
        }>(
          `SELECT lease_id, principal_id, fencing_token
           FROM board_xo_leases
           WHERE id = 1 AND released_at IS NULL AND expires_at > $1`,
          [now]
        )
      ).rows[0];
      if (lease?.principal_id !== data.delivery_principal) return null;
      resolvedRecipient = {
        principal_id: lease.principal_id,
        lease_id: lease.lease_id,
        fencing_token: Number(lease.fencing_token),
      };
    }

    const addressedPrincipalId = canonicalizePrincipal(current.recipient);
    const addressedPrincipal = await getDispatchPrincipal(txQuery, addressedPrincipalId);
    const addressedMode = current.recipient_alias === 'board' ? 'alias_resolved' : 'worker_poll';
    if (
      !addressedPrincipal ||
      !isActivePrincipal(addressedPrincipal) ||
      addressedPrincipal.delivery_mode !== addressedMode
    ) {
      return null;
    }
    const effectivePrincipalId = canonicalizePrincipal(
      resolvedRecipient?.principal_id ?? current.resolved_recipient ?? current.recipient
    );
    const effectivePrincipal =
      effectivePrincipalId === addressedPrincipalId
        ? addressedPrincipal
        : await getDispatchPrincipal(txQuery, effectivePrincipalId);
    if (
      !effectivePrincipal ||
      !isActivePrincipal(effectivePrincipal) ||
      effectivePrincipal.delivery_mode !== 'worker_poll'
    ) {
      return null;
    }

    const expectedFence = current.fencing_token + 1;
    const claimUpdate = await txQuery(
      `UPDATE agent_dispatch_messages
       SET status = 'claimed',
           claimed_at = $2,
           lease_owner = $3,
           lease_expires_at = $4,
           fencing_token = fencing_token + 1,
           resolved_recipient = COALESCE($5, resolved_recipient),
           resolved_xo_lease_id = COALESCE($6, resolved_xo_lease_id),
           resolved_xo_fencing_token = COALESCE($7, resolved_xo_fencing_token),
           resolved_at = CASE WHEN $5 IS NULL THEN resolved_at ELSE $2 END
       WHERE id = $1
         AND (
           status = 'queued'
           OR (status = 'claimed' AND lease_expires_at <= $2)
         )
         AND (not_before IS NULL OR not_before <= $2)
         AND NOT EXISTS (
           SELECT 1 FROM agent_dispatch_messages replacement
           WHERE replacement.supersedes_id = agent_dispatch_messages.id
             AND replacement.status <> 'cancelled'
         )`,
      [
        data.id,
        now,
        data.worker_id,
        leaseExpiresAt,
        resolvedRecipient?.principal_id ?? null,
        resolvedRecipient?.lease_id ?? null,
        resolvedRecipient?.fencing_token ?? null,
      ]
    );
    if (claimUpdate.rowCount !== 1) return null;
    // CLAIM BOUNDARY: read after the claim UPDATE, in the same transaction, so
    // the write lock is already held and no insert can land between the claim
    // and this read (see ClaimedDispatchMessage).
    const boundaryRow = (
      await txQuery<{ boundary: unknown }>(
        'SELECT MAX(seq) AS boundary FROM agent_dispatch_messages'
      )
    ).rows[0];
    const boundary =
      boundaryRow?.boundary === null || boundaryRow?.boundary === undefined
        ? Number.NaN
        : Number(boundaryRow.boundary);
    const claimed = await txQuery<DispatchMessageRow>(
      `SELECT * FROM agent_dispatch_messages
       WHERE id = $1 AND status = 'claimed' AND lease_owner = $2 AND fencing_token = $3`,
      [data.id, data.worker_id, expectedFence]
    );
    const claimedRow = claimed.rows[0];
    if (claimedRow?.recipient_alias === 'board' && resolvedRecipient) {
      await txQuery(
        `INSERT INTO board_audit_events (
           id, event_type, actor_principal_id, actor_seat_id, xo_lease_id, xo_fencing_token,
           motion_id, motion_revision_sha, details, created_at
         )
         VALUES ($1, 'board_alias_resolved', $2, NULL, $3, $4, $5, $6, $7, $8)`,
        [
          randomUUID(),
          resolvedRecipient.principal_id,
          resolvedRecipient.lease_id,
          resolvedRecipient.fencing_token,
          claimedRow.motion_id,
          claimedRow.motion_revision_sha,
          JSON.stringify({ dispatch_message_id: claimedRow.id, worker_id: data.worker_id }),
          now,
        ]
      );
    }
    if (!claimedRow) return null;
    const message: ClaimedDispatchMessage = normalizeMessage(claimedRow);
    if (Number.isFinite(boundary)) message.claimBoundarySeq = boundary;
    return message;
  });
}

function isMailboxDeliveryMode(mode: DispatchDeliveryMode | undefined): boolean {
  return mode === 'drain_on_start' || mode === 'notify_only';
}

async function readMessageInTransaction(
  query: DispatchQueryExecutor,
  id: string
): Promise<DispatchMessage | null> {
  const result = await query<DispatchMessageRow>(
    'SELECT * FROM agent_dispatch_messages WHERE id = $1',
    [id]
  );
  const row = result.rows[0];
  return row ? normalizeMessage(row) : null;
}

async function validateMailboxActor(
  query: DispatchQueryExecutor,
  message: DispatchMessage,
  principalId: string
): Promise<Exclude<DispatchMailboxResult, { ok: true }> | null> {
  if (
    message.route_disposition === 'expired' ||
    message.route_disposition === 'unroutable' ||
    message.route_disposition === 'superseded'
  ) {
    return { ok: false, reason: 'disposition_terminal' };
  }
  const resolvedRecipient = canonicalizePrincipal(message.resolved_recipient ?? message.recipient);
  if (resolvedRecipient !== principalId) return { ok: false, reason: 'wrong_recipient' };
  const recipientPrincipal = await getDispatchPrincipal(query, resolvedRecipient);
  if (
    !recipientPrincipal ||
    !isActivePrincipal(recipientPrincipal) ||
    !isMailboxDeliveryMode(recipientPrincipal.delivery_mode)
  ) {
    return { ok: false, reason: 'wrong_mode' };
  }
  if (message.status !== 'queued') {
    // WO-HARNESS-XO-MAILBOX-LIFECYCLE-01: addressing is terminal (status done),
    // so an addressed row must still pass for its own principal. Otherwise the
    // receipt UPDATE's own final re-read, and every retried acknowledge or
    // address (completeCommandMessage relies on that), would turn ok into
    // not_queued. Any other non-queued status is still refused.
    if (message.status === 'done' && message.addressed_at !== null) return null;
    return { ok: false, reason: 'not_queued' };
  }
  return null;
}

export async function disposeMessageByMachine(
  data: {
    id: string;
    actor: string;
    disposition: 'expired' | 'auto_surfaced';
    requireNoReceipt?: boolean;
    /**
     * Evidence note stored as result_body (WO-HARNESS-XO-MAILBOX-LIFECYCLE-01,
     * the K3 disk-alert class). Omitted: result_body is left as it is.
     */
    note?: string;
  },
  transactionQuery?: DispatchQueryExecutor
): Promise<DispatchMailboxResult> {
  if (!data.actor.startsWith('system:')) return { ok: false, reason: 'machine_actor_required' };
  if (data.disposition !== 'expired' && data.disposition !== 'auto_surfaced') {
    return { ok: false, reason: 'disposition_invalid' };
  }

  const execute = async (query: DispatchQueryExecutor): Promise<DispatchMailboxResult> => {
    const principal = await getDispatchPrincipal(query, canonicalizePrincipal(data.actor));
    if (principal) return { ok: false, reason: 'machine_actor_conflict' };
    const message = await readMessageInTransaction(query, data.id);
    if (!message) return { ok: false, reason: 'not_found' };
    if (message.route_disposition !== null) return { ok: false, reason: 'already_disposed' };

    const now = nowIso();
    const update = await query(
      data.requireNoReceipt
        ? `UPDATE agent_dispatch_messages
           SET route_disposition = $2, route_disposed_at = $3,
               result_body = COALESCE($4, result_body)
           WHERE id = $1 AND route_disposition IS NULL
             AND acknowledged_at IS NULL AND addressed_at IS NULL AND status = 'queued'`
        : `UPDATE agent_dispatch_messages
           SET route_disposition = $2, route_disposed_at = $3,
               result_body = COALESCE($4, result_body)
           WHERE id = $1 AND route_disposition IS NULL`,
      [data.id, data.disposition, now, data.note ?? null]
    );
    const finalMessage = await readMessageInTransaction(query, data.id);
    if (!finalMessage) return { ok: false, reason: 'not_found' };
    if (update.rowCount === 0 && data.requireNoReceipt) {
      if (finalMessage.route_disposition !== null) {
        return { ok: false, reason: 'already_disposed' };
      }
      return { ok: false, reason: 'receipt_present' };
    }
    if (update.rowCount === 0 || finalMessage.route_disposition !== data.disposition) {
      return { ok: false, reason: 'already_disposed' };
    }
    log.info(
      { messageId: data.id, actor: data.actor, disposition: data.disposition },
      'dispatch.message_disposed_by_machine'
    );
    return { ok: true, message: finalMessage };
  };

  if (transactionQuery) return execute(transactionQuery);
  return withRetriedMailboxTransaction(() =>
    getDatabase().withTransaction(execute, MAILBOX_TRANSACTION_OPTIONS)
  );
}

/**
 * Mailbox receipts read the row, validate it, then UPDATE it. Under a deferred
 * SQLite BEGIN that UPDATE is a lock upgrade, and SQLite fails an upgrade at
 * once (no busy_timeout wait) when another process holds or has just taken the
 * write lock. The retry below then had only about 30ms of budget, which CI load
 * exceeded (bdc-harness runs 41772183976, 41780148151). Taking the write lock
 * at BEGIN lets busy_timeout do the waiting.
 */
const MAILBOX_TRANSACTION_OPTIONS = { immediate: true } as const;

function isRetriableMailboxTransactionError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return (
    error.message.includes('cannot start a transaction within a transaction') ||
    error.message.includes('database is locked') ||
    error.message.includes('SQLITE_BUSY')
  );
}

async function withRetriedMailboxTransaction<T>(fn: () => Promise<T>): Promise<T> {
  const maxAttempts = 3;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      return await fn();
    } catch (error) {
      if (!isRetriableMailboxTransactionError(error) || attempt === maxAttempts) throw error;
      await Bun.sleep(attempt * 10);
    }
  }
  throw new Error('mailbox_transaction_retry_exhausted');
}

function equalHexDigest(left: string, right: string): boolean {
  const a = Buffer.from(left, 'hex');
  const b = Buffer.from(right, 'hex');
  return a.length === b.length && timingSafeEqual(a, b);
}

export async function validateXoLeaseBind(
  query: DispatchQueryExecutor,
  principalId: string,
  bind?: XoLeaseBind
): Promise<Extract<DispatchMailboxResult, { ok: false }> | null> {
  if (principalId !== 'xo') return bind ? { ok: false, reason: 'lease_fence_stale' } : null;
  if (bind?.kind !== 'xo_lease') return { ok: false, reason: 'xo_bind_required' };
  // PostgreSQL holds this row lock through the receipt transaction's commit, blocking turnover.
  // SQLite serializes writers; the receipt UPDATE's EXISTS runs under its write lock.
  const leaseLock = getDatabase().dialect === 'postgres' ? ' FOR UPDATE' : '';
  const result = await query<{
    lease_id: string;
    fencing_token: number | string;
    holder_token_hash: string;
  }>(
    `SELECT lease_id, fencing_token, holder_token_hash
     FROM board_xo_leases
     WHERE id = 1 AND principal_id = $2 AND seat_id = 'xo'
       AND released_at IS NULL AND expires_at > $1${leaseLock}`,
    [nowIso(), bind.holder_principal_id]
  );
  const lease = result.rows[0];
  if (
    lease?.lease_id !== bind.lease_id ||
    Number(lease?.fencing_token) !== bind.fencing_token ||
    !equalHexDigest(lease?.holder_token_hash ?? '', bind.holder_token_hash)
  ) {
    return { ok: false, reason: 'lease_fence_stale' };
  }
  return null;
}

export function xoLeaseBindPredicate(
  principalId: string,
  bind?: XoLeaseBind
): { sql: string; params: unknown[] } {
  if (principalId !== 'xo') return { sql: '', params: [] };
  if (!bind) throw new Error('xo_bind_required');
  // Receipt UPDATEs reserve $1-$3. Check the live lease in the write itself.
  // $8 is bind.holder_principal_id.
  return {
    sql: ` AND EXISTS (SELECT 1 FROM board_xo_leases
      WHERE id = 1 AND principal_id = $8 AND seat_id = 'xo'
        AND lease_id = $4 AND fencing_token = $5 AND holder_token_hash = $6
        AND released_at IS NULL AND expires_at > $7)`,
    params: [
      bind.lease_id,
      bind.fencing_token,
      bind.holder_token_hash,
      nowIso(),
      bind.holder_principal_id,
    ],
  };
}

export async function mailboxDepthByPrincipal(): Promise<MailboxDepthResult> {
  const result = await getDatabase().query<{
    principal_id: string;
    cutover_at: string | null;
    unread: number | string;
    legacy_unverified: number | string;
    acked_open: number | string;
    addressed_by_mind: number | string;
    disposed_by_machine: number | string;
    surfaced_unacked: number | string;
    surfaced_acked: number | string;
  }>(`WITH cutover AS (
      SELECT applied_at FROM dispatch_receipt_cutover WHERE id = 1
    ), mailbox_rows AS (
      SELECT p.principal_id, c.applied_at AS cutover_at, m.*,
        CASE WHEN (m.acknowledged_at IS NOT NULL AND (c.applied_at IS NULL OR m.acknowledged_at < c.applied_at))
               OR (m.addressed_at IS NOT NULL AND (c.applied_at IS NULL OR m.addressed_at < c.applied_at))
               OR (m.route_disposed_at IS NOT NULL AND (c.applied_at IS NULL OR m.route_disposed_at < c.applied_at))
             THEN 1 ELSE 0 END AS is_legacy
      FROM dispatch_principals p
      LEFT JOIN agent_dispatch_messages m ON LOWER(TRIM(COALESCE(m.resolved_recipient, m.recipient))) = p.principal_id
      LEFT JOIN cutover c ON TRUE
      WHERE CAST(p.active AS TEXT) IN ('1', 'true') AND p.delivery_mode IN ('drain_on_start', 'notify_only')
    )
    SELECT principal_id, cutover_at,
      SUM(CASE WHEN id IS NOT NULL AND acknowledged_at IS NULL AND addressed_at IS NULL AND route_disposition IS NULL THEN 1 ELSE 0 END) AS unread,
      SUM(is_legacy) AS legacy_unverified,
      SUM(CASE WHEN is_legacy = 0 AND cutover_at IS NOT NULL AND acknowledged_at >= cutover_at AND addressed_at IS NULL AND route_disposition IS NULL THEN 1 ELSE 0 END) AS acked_open,
      SUM(CASE WHEN is_legacy = 0 AND cutover_at IS NOT NULL AND addressed_at >= cutover_at AND acknowledged_at >= cutover_at AND addressed_by NOT LIKE 'system:%' AND route_disposition IS NULL THEN 1 ELSE 0 END) AS addressed_by_mind,
      SUM(CASE WHEN is_legacy = 0 AND cutover_at IS NOT NULL AND route_disposition = 'expired' AND acknowledged_at IS NULL AND addressed_at IS NULL AND route_disposed_at >= cutover_at THEN 1 ELSE 0 END) AS disposed_by_machine,
      SUM(CASE WHEN is_legacy = 0 AND route_disposition = 'auto_surfaced' AND acknowledged_at IS NULL THEN 1 ELSE 0 END) AS surfaced_unacked,
      SUM(CASE WHEN is_legacy = 0 AND cutover_at IS NOT NULL AND route_disposition = 'auto_surfaced' AND acknowledged_at >= cutover_at THEN 1 ELSE 0 END) AS surfaced_acked
    FROM mailbox_rows GROUP BY principal_id, cutover_at`);
  const principals: Record<string, MailboxDepth> = {};
  let cutoverAt: string | null = null;
  for (const row of result.rows) {
    cutoverAt = row.cutover_at ?? cutoverAt;
    if (row.principal_id === 'cutover_at') {
      throw new Error('dispatch_principal_reserved:cutover_at');
    }
    principals[row.principal_id] = {
      unread: Number(row.unread),
      legacy_unverified: Number(row.legacy_unverified),
      acked_open: Number(row.acked_open),
      addressed_by_mind: Number(row.addressed_by_mind),
      disposed_by_machine: Number(row.disposed_by_machine),
      surfaced_unacked: Number(row.surfaced_unacked),
      surfaced_acked: Number(row.surfaced_acked),
    };
  }
  return { cutover_at: cutoverAt, ...principals };
}

export interface RecipientReceiptCounts {
  /** No acknowledgement, no address, no route disposition (same as MailboxDepth.unread). */
  unread: number;
  /** Acknowledged, not addressed, no route disposition. */
  acked: number;
  /** addressed_at set. */
  addressed: number;
}

export interface DispatchStatusCounts {
  queue: Record<DispatchMessageStatus, number>;
  recipients: Record<string, RecipientReceiptCounts>;
}

/**
 * Whole-table counts for /api/dispatch/status (WO-HARNESS-XO-MAILBOX-LIFECYCLE-01,
 * bdc-xo#2170 item 2): the status GROUP BY and, per resolved recipient, the
 * receipt split derived from the timestamp columns. Separate from
 * mailboxDepthByPrincipal, whose exact shape is pinned by its own contract.
 */
export async function dispatchStatusCounts(): Promise<DispatchStatusCounts> {
  const db = getDatabase();
  const statuses = await db.query<{ status: DispatchMessageStatus; n: number | string }>(
    'SELECT status, COUNT(*) AS n FROM agent_dispatch_messages GROUP BY status'
  );
  const queue: Record<DispatchMessageStatus, number> = {
    queued: 0,
    claimed: 0,
    done: 0,
    failed: 0,
    cancelled: 0,
  };
  for (const row of statuses.rows) queue[row.status] = Number(row.n);
  const receipts = await db.query<{
    recipient: string;
    unread: number | string;
    acked: number | string;
    addressed: number | string;
  }>(
    `SELECT LOWER(TRIM(COALESCE(resolved_recipient, recipient))) AS recipient,
       SUM(CASE WHEN acknowledged_at IS NULL AND addressed_at IS NULL AND route_disposition IS NULL THEN 1 ELSE 0 END) AS unread,
       SUM(CASE WHEN acknowledged_at IS NOT NULL AND addressed_at IS NULL AND route_disposition IS NULL THEN 1 ELSE 0 END) AS acked,
       SUM(CASE WHEN addressed_at IS NOT NULL THEN 1 ELSE 0 END) AS addressed
     FROM agent_dispatch_messages
     GROUP BY LOWER(TRIM(COALESCE(resolved_recipient, recipient)))`
  );
  const recipients: Record<string, RecipientReceiptCounts> = {};
  for (const row of receipts.rows) {
    recipients[row.recipient] = {
      unread: Number(row.unread),
      acked: Number(row.acked),
      addressed: Number(row.addressed),
    };
  }
  return { queue, recipients };
}

export async function acknowledgeMessage(data: {
  id: string;
  /** The mailbox principal the row must be addressed to (validated below). */
  principal_id: string;
  /**
   * The authenticated principal actually performing the ack, when it differs
   * from the mailbox (a credential acking for a mailbox in its receive_as).
   * Recorded in acknowledged_by for audit. The caller is responsible for
   * having verified receive_as; the mailbox check still runs on principal_id.
   */
  acting_principal_id?: string;
  bind?: XoLeaseBind;
}): Promise<DispatchMailboxResult> {
  const db = getDatabase();
  const principalId = canonicalizePrincipal(data.principal_id);
  const ackActor =
    data.acting_principal_id !== undefined
      ? canonicalizePrincipal(data.acting_principal_id)
      : principalId;
  const now = nowIso();
  return withRetriedMailboxTransaction(() =>
    db.withTransaction(async txQuery => {
      const message = await readMessageInTransaction(txQuery, data.id);
      if (!message) return { ok: false, reason: 'not_found' };
      const staleBind = await validateXoLeaseBind(txQuery, principalId, data.bind);
      if (staleBind) return staleBind;
      const invalid = await validateMailboxActor(txQuery, message, principalId);
      if (invalid) return invalid;
      if (message.acknowledged_by !== null) {
        return message.acknowledged_by === ackActor
          ? { ok: true, message }
          : { ok: false, reason: 'actor_mismatch' };
      }

      const leasePredicate = xoLeaseBindPredicate(principalId, data.bind);
      // acknowledged_by is bound after the lease params ($4-$8 when present).
      const ackActorParam = 4 + leasePredicate.params.length;
      const update = await txQuery(
        `UPDATE agent_dispatch_messages
       SET acknowledged_at = $2,
           acknowledged_by = $${ackActorParam}
       WHERE id = $1
         AND status = 'queued'
         AND acknowledged_at IS NULL
         AND acknowledged_by IS NULL
         AND LOWER(TRIM(COALESCE(resolved_recipient, recipient))) = $3
         AND EXISTS (
           SELECT 1
           FROM dispatch_principals AS recipient_principal
           WHERE recipient_principal.principal_id = LOWER(TRIM(COALESCE(resolved_recipient, recipient)))
             AND CAST(recipient_principal.active AS TEXT) IN ('1', 'true')
             AND recipient_principal.delivery_mode IN ('drain_on_start', 'notify_only')
         )${leasePredicate.sql}`,
        [data.id, now, principalId, ...leasePredicate.params, ackActor]
      );
      if (update.rowCount === 0 && principalId === 'xo') {
        const staleBind = await validateXoLeaseBind(txQuery, principalId, data.bind);
        if (staleBind) return staleBind;
      }
      const finalMessage = await readMessageInTransaction(txQuery, data.id);
      if (!finalMessage) return { ok: false, reason: 'not_found' };
      const finalInvalid = await validateMailboxActor(txQuery, finalMessage, principalId);
      if (finalInvalid) return finalInvalid;
      if (finalMessage.acknowledged_by === ackActor) return { ok: true, message: finalMessage };
      if (update.rowCount === 0 && finalMessage.acknowledged_by === null) {
        return { ok: false, reason: 'actor_mismatch' };
      }
      return { ok: false, reason: 'actor_mismatch' };
    }, MAILBOX_TRANSACTION_OPTIONS)
  );
}

export async function addressMessage(data: {
  id: string;
  principal_id: string;
  bind?: XoLeaseBind;
}): Promise<DispatchMailboxResult> {
  const db = getDatabase();
  const principalId = canonicalizePrincipal(data.principal_id);
  const now = nowIso();
  return withRetriedMailboxTransaction(() =>
    db.withTransaction(async txQuery => {
      const message = await readMessageInTransaction(txQuery, data.id);
      if (!message) return { ok: false, reason: 'not_found' };
      const staleBind = await validateXoLeaseBind(txQuery, principalId, data.bind);
      if (staleBind) return staleBind;
      const invalid = await validateMailboxActor(txQuery, message, principalId);
      if (invalid) return invalid;
      if (message.acknowledged_by === null) return { ok: false, reason: 'address_before_ack' };
      if (message.acknowledged_by !== principalId) return { ok: false, reason: 'actor_mismatch' };
      if (message.addressed_by !== null) {
        return message.addressed_by === principalId
          ? { ok: true, message }
          : { ok: false, reason: 'actor_mismatch' };
      }

      const leasePredicate = xoLeaseBindPredicate(principalId, data.bind);
      // WO-HARNESS-XO-MAILBOX-LIFECYCLE-01: addressing is terminal. The same
      // UPDATE moves the row to status done with completed_at = addressed_at,
      // so an addressed row leaves every status-queued reader.
      const update = await txQuery(
        `UPDATE agent_dispatch_messages
       SET addressed_at = $2,
           addressed_by = $3,
           status = 'done',
           completed_at = $2
       WHERE id = $1
         AND status = 'queued'
         AND acknowledged_by = $3
         AND addressed_at IS NULL
         AND addressed_by IS NULL
         AND LOWER(TRIM(COALESCE(resolved_recipient, recipient))) = $3
         AND EXISTS (
           SELECT 1
           FROM dispatch_principals AS recipient_principal
           WHERE recipient_principal.principal_id = LOWER(TRIM(COALESCE(resolved_recipient, recipient)))
             AND CAST(recipient_principal.active AS TEXT) IN ('1', 'true')
             AND recipient_principal.delivery_mode IN ('drain_on_start', 'notify_only')
         )${leasePredicate.sql}`,
        [data.id, now, principalId, ...leasePredicate.params]
      );
      if (update.rowCount === 0 && principalId === 'xo') {
        const staleBind = await validateXoLeaseBind(txQuery, principalId, data.bind);
        if (staleBind) return staleBind;
      }
      const finalMessage = await readMessageInTransaction(txQuery, data.id);
      if (!finalMessage) return { ok: false, reason: 'not_found' };
      const finalInvalid = await validateMailboxActor(txQuery, finalMessage, principalId);
      if (finalInvalid) return finalInvalid;
      if (finalMessage.acknowledged_by !== principalId) {
        return { ok: false, reason: 'actor_mismatch' };
      }
      if (finalMessage.addressed_by === principalId) return { ok: true, message: finalMessage };
      if (update.rowCount === 0 && finalMessage.addressed_by === null) {
        return { ok: false, reason: 'actor_mismatch' };
      }
      return { ok: false, reason: 'actor_mismatch' };
    }, MAILBOX_TRANSACTION_OPTIONS)
  );
}

interface UnroutableQueuedDispatchMessageRow extends Omit<
  UnroutableQueuedDispatchMessage,
  'created_at'
> {
  created_at: unknown;
}

export async function listUnroutableQueuedMessages(
  query?: DispatchQueryExecutor
): Promise<UnroutableQueuedDispatchMessage[]> {
  const execute =
    query ??
    (<T>(sql: string, params?: unknown[]): Promise<QueryResult<T>> =>
      getDatabase().query<T>(sql, params));
  const result = await execute<UnroutableQueuedDispatchMessageRow>(
    `SELECT message.id, message.recipient, message.task_type, message.priority, message.created_at
     FROM agent_dispatch_messages AS message
     LEFT JOIN dispatch_principals AS principal
       ON principal.principal_id = LOWER(TRIM(message.recipient))
     WHERE message.status = 'queued'
       AND message.recipient_alias IS NULL
       AND (principal.principal_id IS NULL OR CAST(principal.active AS TEXT) IN ('0', 'false'))
     ORDER BY message.created_at ASC`
  );
  return result.rows.map(row => ({
    ...row,
    created_at: normalizeTimestamp(row.created_at),
  }));
}

export async function postResult(data: {
  id: string;
  worker_id: string;
  fencing_token: number;
  result_body: string;
  status?: 'done' | 'failed';
  task_outcome?: DispatchTaskOutcome | null;
}): Promise<DispatchMessage | null> {
  const db = getDatabase();
  const now = nowIso();
  let status = data.status ?? 'done';
  let outcome: DispatchTaskOutcome | null =
    data.task_outcome === undefined ? (status === 'failed' ? 'failed' : null) : data.task_outcome;
  if (outcome === 'failed' || outcome === 'blocked') status = 'failed';
  if (outcome === 'succeeded' && (status !== 'done' || data.result_body.trim() === ''))
    outcome = status === 'failed' ? 'failed' : null;
  if (db.dialect === 'postgres') {
    const result = await db.query<DispatchMessageRow>(
      `UPDATE agent_dispatch_messages
       SET status = $4,
           result_body = $5,
           completed_at = $6,
           lease_expires_at = NULL,
           task_outcome = $7
       WHERE id = $1
         AND lease_owner = $2
         AND fencing_token = $3
         AND status = 'claimed'
       RETURNING *`,
      [data.id, data.worker_id, data.fencing_token, status, data.result_body, now, outcome]
    );
    const row = result.rows[0];
    const message = row ? normalizeMessage(row) : null;
    if (message)
      await attemptDispatchOutcomeNotice(message, process.env.DISPATCH_PHASE1_ACTIVATED_AT);
    return message;
  }

  const result = await db.query(
    `UPDATE agent_dispatch_messages
     SET status = $4,
         result_body = $5,
         completed_at = $6,
         lease_expires_at = NULL,
         task_outcome = $7
     WHERE id = $1
       AND lease_owner = $2
       AND fencing_token = $3
       AND status = 'claimed'`,
    [data.id, data.worker_id, data.fencing_token, status, data.result_body, now, outcome]
  );
  if (result.rowCount !== 1) return null;
  const message = await getMessage(data.id);
  if (message)
    await attemptDispatchOutcomeNotice(message, process.env.DISPATCH_PHASE1_ACTIVATED_AT);
  return message;
}

/**
 * Extends the lease on a claimed message without changing its fencing token.
 *
 * WO-HARNESS-ACP-DISPATCH-SLICE-01 (M-118 ruling order 4): lease renewal is a
 * mandatory acceptance criterion. Before this, a lease was set once at claim
 * time and never extended, so any agent run longer than the lease duration
 * became silently reclaimable by another worker while still executing.
 *
 * Guards are deliberately identical to postResult: only the current lease
 * owner, holding the current fencing token, on a message still in 'claimed',
 * may renew. The fencing token is NOT incremented -- renewal is not a new
 * claim, and bumping it would invalidate the caller's own in-flight token.
 */
export async function renewMessageLease(data: {
  id: string;
  worker_id: string;
  fencing_token: number;
  leaseDurationMs?: number;
}): Promise<DispatchMessage | null> {
  const db = getDatabase();
  const leaseExpiresAt = addMillisecondsIso(data.leaseDurationMs ?? DEFAULT_LEASE_DURATION_MS);
  if (db.dialect === 'postgres') {
    const result = await db.query<DispatchMessageRow>(
      `UPDATE agent_dispatch_messages
       SET lease_expires_at = $4
       WHERE id = $1
         AND lease_owner = $2
         AND fencing_token = $3
         AND status = 'claimed'
       RETURNING *`,
      [data.id, data.worker_id, data.fencing_token, leaseExpiresAt]
    );
    const row = result.rows[0];
    return row ? normalizeMessage(row) : null;
  }

  const result = await db.query(
    `UPDATE agent_dispatch_messages
     SET lease_expires_at = $4
     WHERE id = $1
       AND lease_owner = $2
       AND fencing_token = $3
       AND status = 'claimed'`,
    [data.id, data.worker_id, data.fencing_token, leaseExpiresAt]
  );
  if (result.rowCount !== 1) return null;
  return getMessage(data.id);
}

/**
 * Returns a claimed message to the queued state so it can be reviewed again on
 * a later worker tick.
 *
 * WO-HARNESS-OVERSEER-REVIEW-WAITS-FOR-CHECKS-01 (Option B): the PR-review
 * worker defers review until CI checks on the bound head are terminal. When
 * checks are still pending it must release its claim rather than post a
 * terminal result -- otherwise the item is either orphaned (never rediscovered
 * by the queued-only worker query) or collapsed into a REQUEST_CHANGES.
 *
 * Guards are identical in shape to renewMessageLease/postResult: only the
 * current lease owner, holding the current fencing token, on a message still in
 * 'claimed', may release it. The fencing token is NOT bumped -- the next
 * claimMessage bumps it itself. Only lease_owner/lease_expires_at are cleared,
 * matching cancelMessage's precedent; claimed_at is left as-is (claimMessage
 * unconditionally overwrites it on the next successful claim).
 *
 * `not_before` schedules a backoff: a released item is not reclaimable (nor
 * visible to listMessages with status 'queued') until that time passes, which
 * is how the review worker avoids hammering the checks API every tick.
 */
export async function releaseMessage(data: {
  id: string;
  worker_id: string;
  fencing_token: number;
  not_before?: string | null;
}): Promise<DispatchMessage | null> {
  const db = getDatabase();
  const notBefore = data.not_before ?? null;
  if (db.dialect === 'postgres') {
    const result = await db.query<DispatchMessageRow>(
      `UPDATE agent_dispatch_messages
       SET status = 'queued',
           lease_owner = NULL,
           lease_expires_at = NULL,
           not_before = $4
       WHERE id = $1
         AND lease_owner = $2
         AND fencing_token = $3
         AND status = 'claimed'
       RETURNING *`,
      [data.id, data.worker_id, data.fencing_token, notBefore]
    );
    const row = result.rows[0];
    return row ? normalizeMessage(row) : null;
  }

  const result = await db.query(
    `UPDATE agent_dispatch_messages
     SET status = 'queued',
         lease_owner = NULL,
         lease_expires_at = NULL,
         not_before = $4
     WHERE id = $1
       AND lease_owner = $2
       AND fencing_token = $3
       AND status = 'claimed'`,
    [data.id, data.worker_id, data.fencing_token, notBefore]
  );
  if (result.rowCount !== 1) return null;
  return getMessage(data.id);
}

/**
 * Fenced claimed-to-queued deferral with a bounded future `not_before`.
 *
 * WO-HARNESS-OVERSEER-REVIEW-CHECK-DEFERRAL-01 Section 7 names `deferMessage()`
 * as the transition the review worker uses when it must come back later rather
 * than post a terminal result. That transition already exists as
 * `releaseMessage`, built under WO-HARNESS-OVERSEER-REVIEW-WAITS-FOR-CHECKS-01
 * with precisely the guards Section 9 and Test 3 require -- only the current
 * lease owner, holding the current fencing token, on a row still `claimed`; the
 * body, exact-head identity, subject_key and repeat_reason are preserved; the
 * fence is bumped by the NEXT claim, not by the deferral.
 *
 * This is therefore a NAMED ALIAS, not a second implementation. Duplicating the
 * SQL would mean two transitions that could drift apart on the single row that
 * carries an in-flight review, which is exactly the class of bug fencing exists
 * to prevent. `deferUntil` is required here (unlike `releaseMessage`'s optional
 * `not_before`) because a deferral with no clock is an immediate re-claim and
 * would spin the worker against the same unfinished evidence every tick.
 */
export async function deferMessage(data: {
  id: string;
  worker_id: string;
  fencing_token: number;
  defer_until: string;
}): Promise<DispatchMessage | null> {
  return releaseMessage({
    id: data.id,
    worker_id: data.worker_id,
    fencing_token: data.fencing_token,
    not_before: data.defer_until,
  });
}

export type DispatchMutationResult =
  | { ok: true; message: DispatchMessage }
  | {
      ok: false;
      reason: 'not_found' | 'actor_mismatch' | 'terminal' | 'superseded' | 'not_queued';
    };

export async function cancelMessage(data: {
  id: string;
  sender: string;
}): Promise<DispatchMutationResult> {
  const db = getDatabase();
  const now = nowIso();
  return db.withTransaction(async query => {
    const lock = db.dialect === 'postgres' ? ' FOR UPDATE' : '';
    const found = await query<DispatchMessageRow>(
      `SELECT * FROM agent_dispatch_messages WHERE id = $1${lock}`,
      [data.id]
    );
    if (!found.rows[0]) return { ok: false, reason: 'not_found' };
    const current = normalizeMessage(found.rows[0]);
    if (canonicalizePrincipal(current.sender) !== canonicalizePrincipal(data.sender))
      return { ok: false, reason: 'actor_mismatch' };
    if (current.route_disposition === 'superseded') return { ok: false, reason: 'superseded' };
    if (current.status === 'cancelled') return { ok: true, message: current };
    if (current.status !== 'queued' && current.status !== 'claimed')
      return { ok: false, reason: 'terminal' };
    const update = await query(
      `UPDATE agent_dispatch_messages
       SET status = 'cancelled',
           completed_at = $2,
           lease_expires_at = NULL, lease_owner = NULL
       WHERE id = $1 AND status IN ('queued', 'claimed')`,
      [data.id, now]
    );
    if (update.rowCount !== 1) return { ok: false, reason: 'terminal' };
    const final = await query<DispatchMessageRow>(
      'SELECT * FROM agent_dispatch_messages WHERE id = $1',
      [data.id]
    );
    const message = final.rows[0] ? normalizeMessage(final.rows[0]) : null;
    return message?.status === 'cancelled'
      ? { ok: true, message }
      : { ok: false, reason: 'terminal' };
  });
}

export async function supersedeMessage(data: {
  id: string;
  sender_context: DispatchSenderContext;
  replacement: CreateAuthenticatedMessageData;
}): Promise<DispatchMutationResult> {
  const bound = bindSenderContext(data.sender_context);
  const db = getDatabase();
  return db.withTransaction(async query => {
    const lock = db.dialect === 'postgres' ? ' FOR UPDATE' : '';
    const found = await query<DispatchMessageRow>(
      `SELECT * FROM agent_dispatch_messages WHERE id = $1${lock}`,
      [data.id]
    );
    if (!found.rows[0]) return { ok: false, reason: 'not_found' };
    const source = normalizeMessage(found.rows[0]);
    if (source.sender_principal_id !== null) {
      if (source.sender_principal_id !== bound.sender_principal_id)
        return { ok: false, reason: 'actor_mismatch' };
    } else if (canonicalizePrincipal(source.sender) !== canonicalizePrincipal(bound.sender)) {
      return { ok: false, reason: 'actor_mismatch' };
    }
    if (source.status !== 'queued' || source.claimed_at || source.acknowledged_at)
      return { ok: false, reason: 'not_queued' };
    const existingReplacement = await query<DispatchMessageRow>(
      'SELECT * FROM agent_dispatch_messages WHERE supersedes_id = $1',
      [data.id]
    );
    const storedReplacement = existingReplacement.rows[0];
    if (storedReplacement) {
      await authorizeDispatchRecipient(query, bound.send_to, data.replacement.recipient);
      assertDispatchRecipientAllowed(bound.send_to, storedReplacement.recipient);
      return { ok: true, message: normalizeMessage(storedReplacement) };
    }
    const replacement = await createAuthenticatedMessageWithQuery(
      query,
      {
        bound,
        data: data.replacement,
      },
      data.id
    );
    const update = await query(
      `UPDATE agent_dispatch_messages SET status = 'cancelled', route_disposition = 'superseded',
      completed_at = $2 WHERE id = $1 AND status = 'queued'`,
      [data.id, nowIso()]
    );
    if (update.rowCount !== 1) throw new Error('dispatch_supersede_lost_race');
    return { ok: true, message: replacement };
  });
}

/**
 * Retire a QUEUED row because a claimed row already covers its work
 * (WO-HARNESS-OVERSEER-RECHECK-DEDUPE-PER-HEAD-01: the review worker supersedes
 * redundant queued reviews of the head it just claimed). Only a row whose own
 * `seq` is set and <= `boundary_seq` (the claim's `claimBoundarySeq`) is
 * touched: a NULL-seq row is never provably older than the claim. Unlike
 * `supersedeMessage` no replacement row is created -- the replacement is the
 * row that was claimed, named in `reason`. The row is marked
 * status='cancelled' + route_disposition='superseded' (never a bare cancel)
 * and `reason` is stored as `result_body` = {"reason": <reason>,
 * "superseded_by": <claimed id>}. Only a row still 'queued' is touched, so a
 * row another worker claimed in the meantime is left alone; returns null then.
 */
export async function supersedeQueuedMessageByClaim(data: {
  id: string;
  claimed_id: string;
  boundary_seq: number;
  reason: string;
}): Promise<DispatchMessage | null> {
  if (data.id === data.claimed_id || !Number.isFinite(data.boundary_seq)) return null;
  const db = getDatabase();
  const resultBody = JSON.stringify({ reason: data.reason, superseded_by: data.claimed_id });
  const sql = `UPDATE agent_dispatch_messages
     SET status = 'cancelled',
         route_disposition = 'superseded',
         completed_at = $2,
         result_body = $3,
         lease_owner = NULL,
         lease_expires_at = NULL
     WHERE id = $1
       AND status = 'queued'
       AND seq IS NOT NULL
       AND seq <= $4`;
  const params = [data.id, nowIso(), resultBody, data.boundary_seq];
  if (db.dialect === 'postgres') {
    const result = await db.query<DispatchMessageRow>(`${sql} RETURNING *`, params);
    const row = result.rows[0];
    return row ? normalizeMessage(row) : null;
  }
  const result = await db.query(sql, params);
  if (result.rowCount !== 1) return null;
  return getMessage(data.id);
}

export type DispatchEscalationLeg = 'telegram' | 'sms';

export async function claimDispatchEscalation(data: {
  id: string;
  leg: DispatchEscalationLeg;
  now?: string;
}): Promise<DispatchMessage | null> {
  const column = data.leg === 'telegram' ? 'escalated_tg_at' : 'escalated_sms_at';
  const threshold = data.leg === 'telegram' ? 4 * 60 * 60 * 1000 : 24 * 60 * 60 * 1000;
  const now = data.now ?? nowIso();
  const cutoff = new Date(new Date(now).getTime() - threshold).toISOString();
  const result = await getDatabase().query(
    `UPDATE agent_dispatch_messages SET ${column} = $2 WHERE id = $1 AND ${column} IS NULL
     AND priority = 'blocker' AND COALESCE(resolved_recipient, recipient) = 'xo'
     AND addressed_at IS NULL AND status <> 'cancelled'
     AND (route_disposition IS NULL OR route_disposition <> 'superseded')
     AND sender_principal_id IS NOT NULL
     AND created_at <= $3`,
    [data.id, now, cutoff]
  );
  return result.rowCount === 1 ? getMessage(data.id) : null;
}

export async function releaseDispatchEscalationClaim(data: {
  id: string;
  leg: DispatchEscalationLeg;
  claimed_at: string;
}): Promise<boolean> {
  const column = data.leg === 'telegram' ? 'escalated_tg_at' : 'escalated_sms_at';
  const result = await getDatabase().query(
    `UPDATE agent_dispatch_messages SET ${column} = NULL WHERE id = $1 AND ${column} = $2`,
    [data.id, data.claimed_at]
  );
  return result.rowCount === 1;
}

export async function ensureXoEscalationHandoffs(activatedAt: string): Promise<number> {
  if (!Number.isFinite(Date.parse(activatedAt))) return 0;
  // WO-HARNESS-XO-MAILBOX-LIFECYCLE-01: a source whose subject already has an
  // open blocker system:dispatch row in the xo mailbox younger than the cooldown
  // (handoffs are always blocker, and only a same-or-higher priority row
  // suppresses) would only be suppressed by the collapse wrapper and, writing no handoff row, be
  // reselected on every pass. Excluding it here keeps those sources from
  // starving the LIMIT; newest first so fresh blockers are handed off first.
  const cooldownHours = dispatchRepeatCooldownHours();
  const params: unknown[] = [activatedAt];
  let cooldownClause = '';
  if (cooldownHours > 0) {
    params.push(new Date(Date.now() - cooldownHours * HOUR_MS).toISOString());
    cooldownClause = `
       AND NOT EXISTS (SELECT 1 FROM agent_dispatch_messages recent
         WHERE recent.sender_principal_id = 'system:dispatch' AND recent.recipient = 'xo'
           AND recent.status = 'queued' AND recent.acknowledged_at IS NULL
           AND recent.addressed_at IS NULL AND recent.route_disposition IS NULL
           AND recent.priority = 'blocker'
           AND recent.created_at > $2
           AND ((source.subject_key IS NOT NULL AND recent.subject_key = source.subject_key)
             OR (source.subject_key IS NULL AND recent.subject_key IS NULL
               AND recent.correlation_id = source.correlation_id)))`;
  }
  const rows = await getDatabase().query<DispatchMessageRow>(
    `SELECT source.* FROM agent_dispatch_messages source
     WHERE source.created_at >= $1 AND source.priority = 'blocker'
       AND source.sender_principal_id IS NOT NULL
       AND LOWER(TRIM(COALESCE(source.resolved_recipient, source.recipient))) <> 'xo'
       AND source.addressed_at IS NULL
       AND source.status <> 'cancelled'
       AND (source.route_disposition IS NULL OR source.route_disposition <> 'superseded')
       AND NOT EXISTS (SELECT 1 FROM agent_dispatch_messages handoff
         WHERE handoff.idempotency_key = 'xo-handoff:' || source.id
           AND handoff.sender_principal_id = 'system:dispatch')${cooldownClause}
     ORDER BY source.created_at DESC LIMIT 100`,
    params
  );
  let created = 0;
  for (const row of rows.rows) {
    const source = normalizeMessage(row);
    const idempotencyKey = `xo-handoff:${source.id}`;
    try {
      const handoff = await createAuthenticatedMessage(
        { kind: 'system', sender: 'dispatch' },
        {
          correlation_id: source.correlation_id,
          idempotency_key: idempotencyKey,
          task_type: 'agent_message',
          recipient: 'xo',
          priority: 'blocker',
          subject_key: source.subject_key,
          repeat_reason: source.subject_key ? 'system XO escalation handoff' : null,
          body: JSON.stringify({ source_id: source.id, kind: 'xo_escalation_handoff' }),
          collapse_repeats: true,
        }
      );
      // A suppressed send returns the existing open row and does not count.
      if (handoff.idempotency_key === idempotencyKey) created++;
    } catch {
      log.warn(
        { sourceId: source.id, failureClass: 'handoff_create_rejected' },
        'dispatch_xo_handoff_failed'
      );
    }
  }
  return created;
}

export async function listEligibleXoEscalations(activatedAt: string): Promise<DispatchMessage[]> {
  if (!Number.isFinite(Date.parse(activatedAt))) return [];
  const result = await getDatabase().query<DispatchMessageRow>(
    `SELECT * FROM agent_dispatch_messages WHERE created_at >= $1 AND priority = 'blocker'
       AND LOWER(TRIM(COALESCE(resolved_recipient, recipient))) = 'xo'
       AND addressed_at IS NULL AND status <> 'cancelled'
       AND (route_disposition IS NULL OR route_disposition <> 'superseded')
       AND sender_principal_id IS NOT NULL
     ORDER BY created_at ASC LIMIT 100`,
    [activatedAt]
  );
  return result.rows.map(normalizeMessage);
}

function isChiefSuccessfulReply(source: DispatchMessage): boolean {
  return (
    source.sender_principal_id === 'grokbot' &&
    source.sender === 'grokbot' &&
    source.task_type === 'agent_message' &&
    source.status === 'done' &&
    source.task_outcome === 'succeeded' &&
    source.result_body !== null &&
    source.result_body.trim() !== ''
  );
}

/** Deterministic crash-gap owner; `outcome-notice:<id>` prevents duplicate notices. */
async function attemptDispatchOutcomeNotice(
  source: DispatchMessage,
  activatedAt: string | undefined,
  scope: 'all' | 'chief-success' = 'all'
): Promise<boolean> {
  const chiefReply = isChiefSuccessfulReply(source);
  if (
    !activatedAt ||
    !Number.isFinite(Date.parse(activatedAt)) ||
    source.created_at < new Date(activatedAt).toISOString() ||
    source.sender === 'dispatch' ||
    source.sender_principal_id == null ||
    // WO-HARNESS-XO-MAILBOX-LIFECYCLE-01: an addressed row (terminal done) and
    // a superseded or otherwise disposed row are mailbox closures, not work
    // outcomes; a blocker notice for each would recreate the flood.
    source.addressed_at !== null ||
    source.route_disposition !== null ||
    !(['done', 'failed'] as DispatchMessageStatus[]).includes(source.status) ||
    (scope === 'chief-success' && !chiefReply) ||
    (source.task_outcome === 'succeeded' && !chiefReply)
  )
    return false;
  try {
    await createAuthenticatedMessage(
      { kind: 'system', sender: 'dispatch' },
      {
        correlation_id: source.correlation_id,
        idempotency_key: `outcome-notice:${source.id}`,
        task_type: 'agent_message',
        recipient: source.sender,
        priority: chiefReply ? 'normal' : 'blocker',
        subject_key: source.subject_key,
        repeat_reason: source.subject_key ? 'system outcome notice' : null,
        body: JSON.stringify({
          source_id: source.id,
          status: source.status,
          task_outcome: source.task_outcome,
          ...(chiefReply
            ? {
                kind: 'companion_worker_reply',
                result_body: source.result_body,
                worker_recipient: source.recipient,
                untrusted: true,
              }
            : {}),
        }),
      }
    );
    return true;
  } catch {
    log.warn(
      { sourceId: source.id, failureClass: 'outcome_notice_create_rejected' },
      'dispatch_outcome_notice_failed'
    );
    return false;
  }
}

export async function reconcileDispatchOutcomeNotices(
  activatedAt: string,
  scope: 'all' | 'chief-success' = 'all'
): Promise<number> {
  if (scope !== 'all' && scope !== 'chief-success')
    throw new Error('dispatch_notice_scope_invalid');
  if (!Number.isFinite(Date.parse(activatedAt))) return 0;
  const chiefSuccess = `(source.sender_principal_id = 'grokbot'
    AND source.sender = 'grokbot' AND source.task_type = 'agent_message'
    AND source.status = 'done' AND source.task_outcome = 'succeeded'
    AND TRIM(COALESCE(source.result_body, '')) <> '')`;
  const outcomePredicate =
    scope === 'chief-success'
      ? chiefSuccess
      : `((source.task_outcome IS NULL OR source.task_outcome IN ('failed', 'blocked')) OR ${chiefSuccess})`;
  const candidates = await getDatabase().query<DispatchMessageRow>(
    `SELECT source.* FROM agent_dispatch_messages source WHERE source.created_at >= $1
     AND source.sender <> 'dispatch'
     AND source.sender_principal_id IS NOT NULL
     AND source.status IN ('done', 'failed')
     AND source.addressed_at IS NULL
     AND source.route_disposition IS NULL
     AND ${outcomePredicate}
     AND NOT EXISTS (SELECT 1 FROM agent_dispatch_messages notice
       WHERE notice.idempotency_key = 'outcome-notice:' || source.id
         AND notice.sender_principal_id = 'system:dispatch') LIMIT 100`,
    [activatedAt]
  );
  let created = 0;
  for (const row of candidates.rows) {
    if (await attemptDispatchOutcomeNotice(normalizeMessage(row), activatedAt, scope)) created++;
  }
  return created;
}
