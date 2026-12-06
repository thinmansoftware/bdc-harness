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
 * Usage:
 *   bun scripts/taskmaster/expire-stale-fire-custody.ts --ids <id>,<id>          # dry run
 *   bun scripts/taskmaster/expire-stale-fire-custody.ts --id <id> --id <id> \
 *     --confirm --reason "<why>" [--actor xo]                                    # mutate
 *
 * Rules:
 * - Explicit row ids only. There is no "all" or age selector.
 * - Dry run by default; --confirm (with --reason) is required to write.
 * - A row whose WO (or cascade id) appears in any running, pending or paused
 *   workflow run is REFUSED. If the run table cannot be read, every row is
 *   refused (fail closed).
 * - Expiry goes only through transitionPendingFireAction (compare-and-set on
 *   id, pending and the exact proposal_json read). A row that changed since
 *   the read is reported and left alone, never retried.
 * - One audit journal row per expiry, idempotency key tm:operator-expiry:<id>.
 *   The audit row is action_type 'digest', outcome 'expired' (the
 *   expire-xo-deadletter pattern), so it is not counted as a sent digest action.
 * - Exit 0 when every selected id was expired or already handled; exit 1 when
 *   any id was refused, changed under us, or not found; exit 2 on usage error.
 */
import { closeDatabase, getDatabase } from '../../packages/core/src/db/connection';
import {
  recordAction,
  transitionPendingFireAction,
  type TmJournalEntry,
} from '../../packages/core/src/db/taskmaster';

export const SOURCE = 'expire-stale-fire-custody';
const LIVE_RUN_STATUSES = ['running', 'pending', 'paused'] as const;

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
  countPendingFire: () => Promise<number>;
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
  | 'not_found';

export interface ExpireSummary {
  selected: number;
  expired: number;
  refused: number;
  skipped: number;
  changed: number;
  notFound: number;
  pendingFireBefore: number;
  pendingFireAfter: number;
  selectedPendingBefore: number;
  selectedPendingAfter: number;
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

export function defaultDeps(): ExpireDeps {
  return {
    readRow: async (id): Promise<TmJournalEntry | null> => {
      const result = await getDatabase().query<TmJournalEntry>(
        'SELECT * FROM tm_journal WHERE id = $1',
        [id]
      );
      return result.rows[0] ?? null;
    },
    listLiveRuns: async (): Promise<LiveRun[]> => {
      const result = await getDatabase().query<LiveRun>(
        `SELECT id, status, user_message, CAST(metadata AS TEXT) AS metadata
         FROM remote_agent_workflow_runs WHERE status IN ($1, $2, $3)`,
        [...LIVE_RUN_STATUSES]
      );
      return [...result.rows];
    },
    countPendingFire: async (): Promise<number> => {
      const result = await getDatabase().query<{ cnt: number | string }>(
        "SELECT COUNT(*) AS cnt FROM tm_journal WHERE action_type = 'fire_cauldron' AND outcome = 'pending'"
      );
      return Number(result.rows[0]?.cnt ?? 0);
    },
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

/** Conservative: any live run whose text names the WO or the cascade blocks the row. */
function blockingRuns(runs: LiveRun[], keys: string[]): LiveRun[] {
  const needles = keys.map(k => k.toLowerCase());
  return runs.filter(run => {
    const hay = `${run.user_message ?? ''}\n${run.metadata ?? ''}`.toLowerCase();
    return needles.some(n => hay.includes(n));
  });
}

function auditKey(id: string): string {
  return `tm:operator-expiry:${id}`;
}

export async function expireStaleFireCustody(
  options: ExpireOptions,
  deps: ExpireDeps = defaultDeps()
): Promise<ExpireSummary> {
  const mode = options.confirm ? 'CONFIRM' : 'DRY-RUN';
  const results: ExpireSummary['results'] = [];
  const pendingFireBefore = await deps.countPendingFire();

  const rows = new Map<string, TmJournalEntry | null>();
  for (const id of options.ids) rows.set(id, await deps.readRow(id));
  const isPendingFire = (row: TmJournalEntry | null): boolean =>
    row !== null && row.action_type === 'fire_cauldron' && row.outcome === 'pending';
  const selectedPendingBefore = [...rows.values()].filter(isPendingFire).length;

  let liveRuns: LiveRun[] | null = null;
  let runReadError: string | null = null;
  if (selectedPendingBefore > 0) {
    try {
      liveRuns = await deps.listLiveRuns();
    } catch (error) {
      runReadError = error instanceof Error ? error.message : String(error);
    }
  }

  deps.print(`[${mode}] expire-stale-fire-custody: ${options.ids.length} id(s) selected`);
  for (const id of options.ids) {
    const row = rows.get(id) ?? null;
    const record = (result: RowResult, detail: string): void => {
      results.push({ id, result, detail });
      deps.print(`  ${id} -> ${result}: ${detail}`);
    };
    if (row === null) {
      record('not_found', 'no tm_journal row with this id');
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
      const marker = proposal.object?.operatorExpiry as { source?: unknown } | undefined;
      if (options.confirm && row.outcome === 'expired' && marker?.source === SOURCE) {
        // Re-run after a prior expiry: make sure its audit row exists (idempotent key).
        await deps.recordAudit(auditRow(id, row, options, deps.now(), 'audit-repair'));
        record('skipped', 'already expired by this script; audit row ensured, no second row');
      } else {
        record('skipped', `outcome is ${row.outcome}, not pending; untouched`);
      }
      continue;
    }
    if (runReadError !== null || liveRuns === null) {
      record(
        'refused',
        `cannot read remote_agent_workflow_runs (${runReadError ?? 'unknown'}); fail closed`
      );
      continue;
    }
    if (proposal.object === null || proposal.woId === null) {
      record(
        'refused',
        'proposal_json has no readable fireEvidence.woId; cannot prove no live run'
      );
      continue;
    }
    const keys = [proposal.woId, ...(proposal.cascadeId ? [proposal.cascadeId] : [])];
    const blockers = blockingRuns(liveRuns, keys);
    if (blockers.length > 0) {
      record(
        'refused',
        `live run(s) for ${proposal.woId}: ` +
          blockers.map(run => `${run.id} status=${run.status}`).join(', ')
      );
      continue;
    }
    if (!options.confirm) {
      record('would_expire', `no live run for ${proposal.woId}; --confirm would expire it`);
      continue;
    }
    const expiredAt = deps.now();
    const next = {
      ...proposal.object,
      operatorExpiry: {
        actor: options.actor,
        reason: options.reason,
        expiredAt,
        source: SOURCE,
      },
    };
    const moved = await deps.transition(id, row.proposal_json, 'expired', JSON.stringify(next));
    if (!moved) {
      record('changed', 'row changed since it was read (compare-and-set false); left alone');
      continue;
    }
    await deps.recordAudit(auditRow(id, row, options, expiredAt, 'expiry'));
    record('expired', `expired through transitionPendingFireAction; audit ${auditKey(id)}`);
  }

  const after = new Map<string, TmJournalEntry | null>();
  for (const id of options.ids) after.set(id, await deps.readRow(id));
  const pendingFireAfter = await deps.countPendingFire();
  const selectedPendingAfter = [...after.values()].filter(isPendingFire).length;
  const count = (result: RowResult): number => results.filter(r => r.result === result).length;
  const summary: ExpireSummary = {
    selected: options.ids.length,
    expired: count('expired'),
    refused: count('refused'),
    skipped: count('skipped'),
    changed: count('changed'),
    notFound: count('not_found'),
    pendingFireBefore,
    pendingFireAfter,
    selectedPendingBefore,
    selectedPendingAfter,
    results,
    exitCode: count('refused') + count('changed') + count('not_found') > 0 ? 1 : 0,
  };
  deps.print(
    `selected pending fire_cauldron: before=${selectedPendingBefore} after=${selectedPendingAfter}`
  );
  deps.print(
    `EXPIRE_CUSTODY mode=${mode} selected=${summary.selected} expired=${summary.expired} ` +
      `would_expire=${count('would_expire')} refused=${summary.refused} skipped=${summary.skipped} ` +
      `changed=${summary.changed} not_found=${summary.notFound} ` +
      `pending_fire_before=${pendingFireBefore} pending_fire_after=${pendingFireAfter}`
  );
  return summary;
}

function auditRow(
  id: string,
  row: TmJournalEntry,
  options: ExpireOptions,
  at: string,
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
      actor: options.actor,
      reason: options.reason,
      journal_id: id,
      expired_thread_ref: row.thread_ref,
      at,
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
  const summary = await expireStaleFireCustody(parsed.options);
  return summary.exitCode;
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
