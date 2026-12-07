/**
 * Operator expiry of stale Taskmaster fire custody (bdc-xo 7161).
 *
 * A fire_cauldron tm_journal row with outcome 'pending' is held by the loop
 * (taskmaster.pending_fire_custody_holding) until cascade evidence resolves
 * it. When that evidence can never arrive the row holds forever, and
 * POST /api/taskmaster/resume deliberately does not expire it (see
 * EXPIRE_UNSENT_PROPOSALS in packages/core/src/db/taskmaster.ts). This script
 * is the supported, evidence-checked operator path for those rows.
 *
 * Usage (run from /app, the image WORKDIR, so cascade records resolve as the loop's do):
 *   bun scripts/taskmaster/expire-stale-fire-custody.ts --ids <id>,<id>          # dry run
 *   bun scripts/taskmaster/expire-stale-fire-custody.ts --id <id> --id <id> \
 *     --confirm --reason "<why>" [--actor xo]                                    # mutate
 *
 * Rules:
 * - Explicit row ids only. There is no "all" or age selector.
 * - Dry run by default; --confirm (with --reason) is required to write.
 * - A row is REFUSED when a running, pending or paused workflow run is tied to
 *   it: the run id is bound by its cascade record chain (attempt runIds,
 *   following resumeCascadeId) or by remote_agent_run_authorities.wo_id, or the
 *   run's user_message or metadata names the WO id or a cascade id. The
 *   evidence is read per row just before the write. A row is also refused
 *   while its Taskmaster fire admission (tm_fire_admissions, by journal id or
 *   cascade id) is 'reserved', or 'unknown' and updated within the last 24
 *   hours (a launch whose run may not exist yet); admission run ids count as
 *   bound runs. Any evidence read failure refuses the row (fail closed).
 * - Expiry goes only through transitionPendingFireAction (compare-and-set on
 *   id, pending and the exact proposal_json read). A row that changed since
 *   the read is reported and left alone, never retried.
 * - With --confirm, each row's evidence reads, the compare-and-set and the audit
 *   insert run in ONE SQLite BEGIN IMMEDIATE transaction on the script's own
 *   connection. SQLite's file write lock serializes it against the loop's fire
 *   admission (reserveAutomaticFire / authorizeAutomaticFire, also BEGIN
 *   IMMEDIATE) and against run-row inserts: they committed before (and are seen)
 *   or wait until it commits. If the transaction fails, everything for that row
 *   rolls back ('failed'). A loop tick that read the row as pending before this
 *   commit can still reserve it (reserveAutomaticFire has no pending check, open
 *   followup bdc-xo 7174), but authorizeAutomaticFire refuses a journal row that
 *   is no longer pending, so it cannot launch (bdc-xo 7161 ruling).
 * - One audit journal row per expiry, idempotency key tm:operator-expiry:<id>.
 *   The audit row is action_type 'digest', outcome 'expired' (the
 *   expire-xo-deadletter pattern), so it is not counted as a sent digest action.
 *   A re-run repairs a missing audit row from the row's own operatorExpiry
 *   marker (original actor, reason and time), never from the new invocation.
 * - Run one invocation at a time; concurrent invocations are not serialized.
 * - --confirm is refused on PostgreSQL (DATABASE_URL set): the shared audit
 *   insert is only proven, and only race-free, on the SQLite harness database.
 * - On SQLite the dry run reads through a read-only connection, so it cannot
 *   create, migrate or change the database file.
 * - Exit 0 when every selected id was expired or already handled; exit 1 when
 *   any id was refused, changed under us, not found, its audit failed, or its
 *   write transaction failed;
 *   exit 2 on usage error, when the SQLite database file does not exist, or
 *   on --confirm against PostgreSQL.
 */
import { Database, type SQLQueryBindings } from 'bun:sqlite';
import { existsSync } from 'fs';
import { join } from 'path';
import { getArchonHome } from '../../packages/paths/src/archon-paths';
import { closeDatabase, getDatabase } from '../../packages/core/src/db/connection';
import {
  recordAction,
  transitionPendingFireAction,
  type TmJournalEntry,
} from '../../packages/core/src/db/taskmaster';
import { readCascadeRecordById } from '../../packages/smart-cauldron/src/frontier-approval';

export const SOURCE = 'expire-stale-fire-custody';
const LIVE_RUN_STATUSES = ['running', 'pending', 'paused'] as const;
const MAX_CASCADE_CHAIN = 8;
/** An 'unknown' admission younger than this may be a launch whose run does not exist yet. */
const IN_FLIGHT_ADMISSION_MS = 24 * 60 * 60 * 1000;

/** Read-only query surface the evidence reads use. */
// eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters
export type QueryFn = <T>(sql: string, params?: unknown[]) => Promise<{ rows: readonly T[] }>;

export interface FireAdmission {
  state: string;
  updated_at: string;
  run_ids_json: string;
}

export interface ExpireOptions {
  ids: string[];
  confirm: boolean;
  actor: string;
  reason: string | null;
}

export interface LiveRun {
  id: string;
  status: string;
  user_message: string | null;
  metadata: string | null;
}

export interface ExpireDeps {
  readRow: (id: string) => Promise<TmJournalEntry | null>;
  listLiveRuns: () => Promise<LiveRun[]>;
  /** Run ids bound to the WO by remote_agent_run_authorities. */
  listAuthorityRunIds: (woId: string) => Promise<string[]>;
  /** Run ids bound by the cascade record chain; [] when no record exists; throws on bad records. */
  readCascadeRunIds: (cascadeId: string) => Promise<string[]>;
  /** Taskmaster fire admissions for this journal id or any of its cascade ids. */
  listFireAdmissions: (journalId: string, cascadeIds: string[]) => Promise<FireAdmission[]>;
  countPendingFire: () => Promise<number>;
  /** Runs fn inside one SQLite BEGIN IMMEDIATE transaction (write lock held throughout). */
  withWriteLock: <T>(fn: () => Promise<T>) => Promise<T>;
  transition: typeof transitionPendingFireAction;
  recordAudit: typeof recordAction;
  now: () => string;
  print: (line: string) => void;
}

export type RowResult =
  | 'expired'
  | 'would_expire'
  | 'refused'
  | 'changed'
  | 'skipped'
  | 'not_found'
  | 'audit_failed'
  | 'failed';

export interface ExpireSummary {
  selected: number;
  expired: number;
  refused: number;
  skipped: number;
  changed: number;
  notFound: number;
  auditFailed: number;
  failed: number;
  pendingFireBefore: number;
  /** null when the after-count could not be read. */
  pendingFireAfter: number | null;
  selectedPendingBefore: number;
  /** null when any selected row could not be read back. */
  selectedPendingAfter: number | null;
  results: { id: string; result: RowResult; detail: string }[];
  exitCode: number;
}

export function usage(): string {
  return [
    'usage: bun scripts/taskmaster/expire-stale-fire-custody.ts (--id <journal id>)... | --ids a,b,c',
    '       [--confirm --reason "<text>"] [--actor <name>]',
    'Dry run unless --confirm. Explicit ids only; there is no "all" selector.',
  ].join('\n');
}

export function parseArgs(
  argv: string[]
): { ok: true; options: ExpireOptions } | { ok: false; error: string } {
  const ids: string[] = [];
  let confirm = false;
  let actor = 'operator';
  let reason: string | null = null;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const value = (): string | null => {
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) return null;
      i++;
      return next;
    };
    if (arg === '--confirm') confirm = true;
    else if (arg === '--id' || arg === '--ids' || arg === '--actor' || arg === '--reason') {
      const v = value();
      if (v === null) return { ok: false, error: `${arg} needs a value` };
      if (arg === '--id') ids.push(v.trim());
      else if (arg === '--ids') ids.push(...v.split(',').map(s => s.trim()));
      else if (arg === '--actor') actor = v.trim();
      else reason = v.trim();
    } else return { ok: false, error: `unknown argument: ${arg}` };
  }
  const unique = [...new Set(ids.filter(id => id.length > 0))];
  if (unique.length === 0) return { ok: false, error: 'no journal ids given' };
  if (!actor) return { ok: false, error: '--actor must not be empty' };
  if (confirm && !reason) return { ok: false, error: '--confirm requires --reason' };
  return { ok: true, options: { ids: unique, confirm, actor, reason } };
}

function isoText(value: unknown): string {
  return value instanceof Date ? value.toISOString() : String(value);
}

/** Follow the cascade record chain the way the loop's evidence reader does (bounded). */
async function defaultReadCascadeRunIds(cascadeId: string): Promise<string[]> {
  const runIds: string[] = [];
  const visited = new Set<string>();
  let current: string | null = cascadeId;
  while (current !== null) {
    if (visited.has(current) || visited.size >= MAX_CASCADE_CHAIN)
      throw new Error('cascade_record_chain_invalid');
    visited.add(current);
    const record = await readCascadeRecordById(current);
    if (record == null) {
      // No record for the row's own cascade id is the stale case; a record that an
      // explicit resume link points to must exist.
      if (visited.size > 1) throw new Error('cascade_record_resume_missing');
      break;
    }
    if (!Array.isArray(record.attempts)) throw new Error('cascade_record_invalid');
    for (const attempt of record.attempts as unknown[]) {
      if (!attempt || typeof attempt !== 'object' || Array.isArray(attempt))
        throw new Error('cascade_attempt_invalid');
      const runId: unknown = (attempt as { runId?: unknown }).runId;
      if (runId === null || runId === undefined) continue;
      if (typeof runId !== 'string' || !runId.trim()) throw new Error('cascade_attempt_invalid');
      runIds.push(runId.trim());
    }
    const approval: unknown = (record as { frontierApproval?: unknown }).frontierApproval;
    if (
      approval !== undefined &&
      (!approval || typeof approval !== 'object' || Array.isArray(approval))
    )
      throw new Error('cascade_frontier_approval_invalid');
    const resume: unknown = (approval as { resumeCascadeId?: unknown } | undefined)
      ?.resumeCascadeId;
    if (resume === undefined || resume === null) current = null;
    else if (typeof resume === 'string' && resume.trim()) current = resume.trim();
    else throw new Error('cascade_resume_link_invalid');
  }
  return runIds;
}

const appQuery: QueryFn = (sql, params) => getDatabase().query(sql, params);

/** A read-only SQLite connection for dry runs: no bootstrap, no migration, no writes. */
export function readonlySqlite(path: string): { query: QueryFn; close: () => void } {
  const ro = new Database(path, { readonly: true });
  const query = async (sql: string, params: unknown[] = []): Promise<{ rows: unknown[] }> => {
    const stmt = ro.prepare(sql.replace(/\$(\d+)/g, '?$1'));
    try {
      return { rows: stmt.all(...(params as SQLQueryBindings[])) };
    } finally {
      stmt.finalize();
    }
  };
  return {
    query: query as QueryFn,
    close: (): void => {
      ro.close(true);
    },
  };
}

export function defaultDeps(query: QueryFn = appQuery): ExpireDeps {
  return {
    readRow: async (id): Promise<TmJournalEntry | null> => {
      const result = await query<TmJournalEntry>('SELECT * FROM tm_journal WHERE id = $1', [id]);
      const row = result.rows[0];
      // proposal_json stays exactly as read: it is the compare-and-set operand.
      return row ? { ...row, created_at: isoText(row.created_at) } : null;
    },
    listLiveRuns: async (): Promise<LiveRun[]> => {
      const result = await query<LiveRun>(
        `SELECT id, status, user_message, CAST(metadata AS TEXT) AS metadata
         FROM remote_agent_workflow_runs WHERE status IN ($1, $2, $3)`,
        [...LIVE_RUN_STATUSES]
      );
      return [...result.rows];
    },
    listAuthorityRunIds: async (woId): Promise<string[]> => {
      const result = await query<{ run_id: string }>(
        'SELECT run_id FROM remote_agent_run_authorities WHERE wo_id = $1',
        [woId]
      );
      return result.rows.map(r => r.run_id);
    },
    readCascadeRunIds: defaultReadCascadeRunIds,
    listFireAdmissions: async (journalId, cascadeIds): Promise<FireAdmission[]> => {
      const rows: FireAdmission[] = [];
      const select = 'SELECT state, updated_at, run_ids_json FROM tm_fire_admissions WHERE ';
      rows.push(...(await query<FireAdmission>(select + 'journal_id = $1', [journalId])).rows);
      for (const cascadeId of cascadeIds) {
        rows.push(...(await query<FireAdmission>(select + 'cascade_id = $1', [cascadeId])).rows);
      }
      return rows.map(r => ({ ...r, updated_at: isoText(r.updated_at) }));
    },
    countPendingFire: async (): Promise<number> => {
      const result = await query<{ cnt: number | string }>(
        "SELECT COUNT(*) AS cnt FROM tm_journal WHERE action_type = 'fire_cauldron' AND outcome = 'pending'"
      );
      return Number(result.rows[0]?.cnt ?? 0);
    },
    withWriteLock: <T>(fn: () => Promise<T>): Promise<T> =>
      getDatabase().withTransaction(() => fn(), { immediate: true }),
    transition: transitionPendingFireAction,
    recordAudit: recordAction,
    now: () => new Date().toISOString(),
    print: (line): void => {
      console.log(line);
    },
  };
}

interface ParsedProposal {
  object: Record<string, unknown> | null;
  woId: string | null;
  cascadeId: string | null;
}

function parseProposal(json: string): ParsedProposal {
  try {
    const parsed: unknown = JSON.parse(json);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
      return { object: null, woId: null, cascadeId: null };
    const object = parsed as Record<string, unknown>;
    const evidence = object.fireEvidence as Record<string, unknown> | undefined;
    const woId =
      evidence && typeof evidence.woId === 'string' && /^WO-[A-Z0-9-]+$/.test(evidence.woId.trim())
        ? evidence.woId.trim()
        : null;
    const cascadeId =
      typeof object.cascadeId === 'string' && object.cascadeId.trim()
        ? object.cascadeId.trim()
        : null;
    return { object, woId, cascadeId };
  } catch {
    return { object: null, woId: null, cascadeId: null };
  }
}

/**
 * Live runs tied to this row, read fresh. Conservative: exact bound run ids
 * (cascade chain, run authorities) plus a text match on the WO id and cascade
 * ids. Throws on any evidence read failure; the caller refuses the row.
 */
async function findBlockingRuns(
  row: TmJournalEntry,
  woId: string,
  proposalCascadeId: string | null,
  deps: ExpireDeps
): Promise<{ runs: LiveRun[]; admission: string | null }> {
  // The loop treats the journal idempotency key as the cascade id.
  const cascadeIds = [
    ...new Set([proposalCascadeId, row.idempotency_key].filter((v): v is string => !!v)),
  ];
  const bound = new Set<string>(await deps.listAuthorityRunIds(woId));
  for (const cascadeId of cascadeIds) {
    for (const runId of await deps.readCascadeRunIds(cascadeId)) bound.add(runId);
  }
  let admission: string | null = null;
  const nowMs = Date.parse(deps.now());
  for (const fire of await deps.listFireAdmissions(row.id, cascadeIds)) {
    const runIds: unknown = JSON.parse(fire.run_ids_json);
    if (
      !Array.isArray(runIds) ||
      runIds.some(r => typeof r !== 'string' || !r.trim() || r !== r.trim())
    )
      throw new Error('fire_admission_run_ids_invalid');
    for (const runId of runIds as string[]) bound.add(runId);
    const updatedMs = Date.parse(fire.updated_at);
    if (!Number.isFinite(updatedMs) || !Number.isFinite(nowMs))
      throw new Error('fire_admission_time_invalid');
    if (
      fire.state === 'reserved' ||
      (fire.state === 'unknown' && nowMs - updatedMs < IN_FLIGHT_ADMISSION_MS)
    )
      admission = `fire admission ${fire.state} updated_at=${fire.updated_at}`;
  }
  const needles = [woId, ...cascadeIds].map(k => k.toLowerCase());
  const runs = (await deps.listLiveRuns()).filter(run => {
    if (bound.has(run.id)) return true;
    const hay = `${run.user_message ?? ''}\n${run.metadata ?? ''}`.toLowerCase();
    return needles.some(n => hay.includes(n));
  });
  return { runs, admission };
}

function auditKey(id: string): string {
  return `tm:operator-expiry:${id}`;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export async function expireStaleFireCustody(
  options: ExpireOptions,
  deps: ExpireDeps = defaultDeps()
): Promise<ExpireSummary> {
  const mode = options.confirm ? 'CONFIRM' : 'DRY-RUN';
  const results: ExpireSummary['results'] = [];
  const pendingFireBefore = await deps.countPendingFire();

  const readErrors = new Map<string, string>();
  const readAll = async (): Promise<Map<string, TmJournalEntry | null>> => {
    const map = new Map<string, TmJournalEntry | null>();
    for (const id of options.ids) {
      try {
        map.set(id, await deps.readRow(id));
      } catch (error) {
        // A malformed id (for example not a UUID on PostgreSQL) is reported per id.
        readErrors.set(id, errorText(error));
        map.set(id, null);
      }
    }
    return map;
  };
  const rows = await readAll();
  const isPendingFire = (row: TmJournalEntry | null): boolean =>
    row !== null && row.action_type === 'fire_cauldron' && row.outcome === 'pending';
  const selectedPendingBefore = [...rows.values()].filter(isPendingFire).length;

  deps.print(`[${mode}] expire-stale-fire-custody: ${options.ids.length} id(s) selected`);
  for (const id of options.ids) {
    const row = rows.get(id) ?? null;
    const record = (result: RowResult, detail: string): void => {
      results.push({ id, result, detail });
      deps.print(`  ${id} -> ${result}: ${detail}`);
    };
    if (row === null) {
      const readError = readErrors.get(id);
      record(
        'not_found',
        readError ? `row read failed (${readError})` : 'no tm_journal row with this id'
      );
      continue;
    }
    const proposal = parseProposal(row.proposal_json);
    deps.print(
      `  ${id} thread_ref=${row.thread_ref} created_at=${row.created_at} ` +
        `wo=${proposal.woId ?? 'UNKNOWN'} action_type=${row.action_type} outcome=${row.outcome}`
    );
    if (row.action_type !== 'fire_cauldron') {
      record('skipped', `not a fire_cauldron row (action_type=${row.action_type}); untouched`);
      continue;
    }
    if (row.outcome !== 'pending') {
      const marker = proposal.object?.operatorExpiry as Record<string, unknown> | undefined;
      if (options.confirm && row.outcome === 'expired' && marker?.source === SOURCE) {
        // Re-run after a prior expiry: ensure its audit row exists (idempotent key), attributed
        // to the original expiry recorded in the marker, never to this invocation.
        if (
          typeof marker.actor !== 'string' ||
          !marker.actor.trim() ||
          typeof marker.expiredAt !== 'string' ||
          !Number.isFinite(Date.parse(marker.expiredAt)) ||
          (marker.reason !== null && typeof marker.reason !== 'string')
        ) {
          record(
            'audit_failed',
            'already expired by this script; marker unreadable, no audit written'
          );
          continue;
        }
        const original = {
          actor: marker.actor,
          reason: typeof marker.reason === 'string' ? marker.reason : null,
          at: marker.expiredAt,
        };
        try {
          await deps.recordAudit(auditRow(id, row, original, 'audit-repair'));
          record('skipped', 'already expired by this script; audit row ensured, no second row');
        } catch (error) {
          record('audit_failed', `already expired; audit repair failed (${errorText(error)})`);
        }
      } else {
        record('skipped', `outcome is ${row.outcome}, not pending; untouched`);
      }
      continue;
    }
    if (proposal.object === null || proposal.woId === null) {
      record(
        'refused',
        'proposal_json has no readable fireEvidence.woId; cannot prove no live run'
      );
      continue;
    }
    const woId = proposal.woId;
    const proposalObject = proposal.object;
    // The evidence reads and the write for one row. With --confirm this runs inside one
    // SQLite BEGIN IMMEDIATE transaction (deps.withWriteLock), so a fire admission or a
    // run insert by the live loop either committed before it (and is seen here) or waits
    // until it commits.
    const decide = async (): Promise<{ result: RowResult; detail: string }> => {
      let blockers: LiveRun[];
      let admission: string | null;
      try {
        ({ runs: blockers, admission } = await findBlockingRuns(
          row,
          woId,
          proposal.cascadeId,
          deps
        ));
      } catch (error) {
        return {
          result: 'refused',
          detail: `cannot read run evidence (${errorText(error)}); fail closed`,
        };
      }
      if (admission !== null)
        return {
          result: 'refused',
          detail: `${admission} for ${woId}; a launch may be in flight`,
        };
      if (blockers.length > 0)
        return {
          result: 'refused',
          detail:
            `live run(s) for ${woId}: ` +
            blockers.map(run => `${run.id} status=${run.status}`).join(', '),
        };
      if (!options.confirm)
        return {
          result: 'would_expire',
          detail: `no live run for ${woId}; --confirm would expire it`,
        };
      const expiredAt = deps.now();
      const next = {
        ...proposalObject,
        operatorExpiry: {
          actor: options.actor,
          reason: options.reason,
          expiredAt,
          source: SOURCE,
        },
      };
      const moved = await deps.transition(id, row.proposal_json, 'expired', JSON.stringify(next));
      if (!moved)
        return {
          result: 'changed',
          detail: 'row changed since it was read (compare-and-set false); left alone',
        };
      // Same transaction: if the audit insert throws, the expiry rolls back with it.
      await deps.recordAudit(
        auditRow(id, row, { actor: options.actor, reason: options.reason, at: expiredAt }, 'expiry')
      );
      return {
        result: 'expired',
        detail: `expired through transitionPendingFireAction; audit ${auditKey(id)}`,
      };
    };
    if (!options.confirm) {
      const planned = await decide();
      record(planned.result, planned.detail);
      continue;
    }
    try {
      const done = await deps.withWriteLock(decide);
      record(done.result, done.detail);
    } catch (error) {
      record(
        'failed',
        `write transaction failed and rolled back (${errorText(error)}); row unchanged`
      );
    }
  }

  readErrors.clear();
  const after = await readAll();
  const readbackFailed = readErrors.size > 0;
  let pendingFireAfter: number | null = null;
  try {
    pendingFireAfter = await deps.countPendingFire();
  } catch (error) {
    deps.print(`  after-count read failed (${errorText(error)})`);
  }
  const selectedPendingAfter = readbackFailed
    ? null
    : [...after.values()].filter(isPendingFire).length;
  if (readbackFailed) deps.print(`  readback failed for: ${[...readErrors.keys()].join(', ')}`);
  const count = (result: RowResult): number => results.filter(r => r.result === result).length;
  const summary: ExpireSummary = {
    selected: options.ids.length,
    expired: count('expired'),
    refused: count('refused'),
    skipped: count('skipped'),
    changed: count('changed'),
    notFound: count('not_found'),
    auditFailed: count('audit_failed'),
    failed: count('failed'),
    pendingFireBefore,
    pendingFireAfter,
    selectedPendingBefore,
    selectedPendingAfter,
    results,
    exitCode:
      count('refused') +
        count('changed') +
        count('not_found') +
        count('audit_failed') +
        count('failed') >
        0 ||
      selectedPendingAfter === null ||
      pendingFireAfter === null
        ? 1
        : 0,
  };
  deps.print(
    `selected pending fire_cauldron: before=${selectedPendingBefore} after=${selectedPendingAfter ?? 'unknown'}`
  );
  deps.print(
    `EXPIRE_CUSTODY mode=${mode} selected=${summary.selected} expired=${summary.expired} ` +
      `would_expire=${count('would_expire')} refused=${summary.refused} skipped=${summary.skipped} ` +
      `changed=${summary.changed} not_found=${summary.notFound} audit_failed=${summary.auditFailed} failed=${summary.failed} ` +
      `pending_fire_before=${pendingFireBefore} pending_fire_after=${pendingFireAfter ?? 'unknown'}`
  );
  return summary;
}

function auditRow(
  id: string,
  row: TmJournalEntry,
  attribution: { actor: string; reason: string | null; at: string },
  kind: 'expiry' | 'audit-repair'
): Parameters<typeof recordAction>[0] {
  return {
    thread_ref: 'taskmaster:operator-expiry',
    action_type: 'digest',
    outcome: 'expired',
    idempotency_key: auditKey(id),
    proposal_json: JSON.stringify({
      audit_type: 'operator_fire_custody_expiry',
      source: SOURCE,
      kind,
      actor: attribution.actor,
      reason: attribution.reason,
      journal_id: id,
      expired_thread_ref: row.thread_ref,
      at: attribution.at,
    }),
  };
}

async function main(): Promise<number> {
  const parsed = parseArgs(process.argv.slice(2));
  if (!parsed.ok) {
    console.error(`expire-stale-fire-custody: ${parsed.error}`);
    console.error(usage());
    return 2;
  }
  if (process.env.DATABASE_URL) {
    if (parsed.options.confirm) {
      console.error(
        'expire-stale-fire-custody: --confirm is supported only on the SQLite harness database'
      );
      return 2;
    }
    return (await expireStaleFireCustody(parsed.options)).exitCode;
  }
  // Opening a missing SQLite file would create and migrate a fresh, empty database.
  const dbPath = join(getArchonHome(), 'archon.db');
  if (!existsSync(dbPath)) {
    console.error(`expire-stale-fire-custody: no database at ${dbPath}; check ARCHON_HOME`);
    return 2;
  }
  if (parsed.options.confirm) return (await expireStaleFireCustody(parsed.options)).exitCode;
  const ro = readonlySqlite(dbPath);
  try {
    return (await expireStaleFireCustody(parsed.options, defaultDeps(ro.query))).exitCode;
  } finally {
    ro.close();
  }
}

if (import.meta.main) {
  main()
    .then(async code => {
      await closeDatabase();
      process.exitCode = code;
    })
    .catch(async (error: unknown) => {
      console.error('expire-stale-fire-custody failed:', error);
      await closeDatabase();
      process.exitCode = 1;
    });
}
