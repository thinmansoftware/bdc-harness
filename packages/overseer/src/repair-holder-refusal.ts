import { isDeepStrictEqual } from 'node:util';
/** Trusted checkout evidence, never authority or a permit carrier. */
export interface RepairHolderHandoff {
  holder_path: string;
  branch: string;
  receiving_run_id: string;
  holder_run_ids: string[];
  reason: 'prior_holder_backup_required' | 'resumed_holder_multiple_terminal_runs';
  command: string;
  location: 'inside archon-app-1 as the app user';
}

export interface RepairHolderRefusal {
  lane: 'bdc-feature-development';
  node: 'checkout-repair-target';
  source_event_id: string;
  source_event_time: string;
  handoff: RepairHolderHandoff;
}

const quote = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`;

export function validateRepairHolderHandoff(value: unknown, runId: string): RepairHolderHandoff {
  if (!value || typeof value !== 'object') throw new Error('repair_holder_handoff_missing');
  const row = value as Record<string, unknown>;
  if (
    typeof row.holder_path !== 'string' ||
    !row.holder_path ||
    typeof row.branch !== 'string' ||
    !row.branch ||
    row.receiving_run_id !== runId ||
    !/^[A-Za-z0-9-]+$/.test(runId) ||
    !Array.isArray(row.holder_run_ids) ||
    row.holder_run_ids.length === 0 ||
    row.holder_run_ids.some(id => typeof id !== 'string' || !id) ||
    !['prior_holder_backup_required', 'resumed_holder_multiple_terminal_runs'].includes(
      String(row.reason)
    ) ||
    row.location !== 'inside archon-app-1 as the app user'
  ) {
    throw new Error('repair_holder_handoff_invalid');
  }
  const command = `git -C ${quote(row.holder_path)} switch -c ${quote(`wip/phase1-holder-${runId}`)}`;
  // Python shlex.quote may omit quotes on safe paths; normalize in trusted code.
  return {
    holder_path: row.holder_path,
    branch: row.branch,
    receiving_run_id: runId,
    holder_run_ids: [...new Set(row.holder_run_ids as string[])].sort(),
    reason: row.reason as RepairHolderHandoff['reason'],
    command,
    location: row.location,
  };
}

export function readRepairHolderRefusal(
  metadata: Record<string, unknown> | undefined,
  runId: string
): RepairHolderRefusal | null {
  const value = metadata?.phase1_repair_holder_refusal;
  if (value === undefined) return null;
  if (!value || typeof value !== 'object') throw new Error('repair_holder_record_invalid');
  const row = value as Record<string, unknown>;
  if (
    row.lane !== 'bdc-feature-development' ||
    row.node !== 'checkout-repair-target' ||
    typeof row.source_event_id !== 'string' ||
    !row.source_event_id ||
    typeof row.source_event_time !== 'string' ||
    !Number.isFinite(Date.parse(row.source_event_time))
  ) {
    throw new Error('repair_holder_record_invalid');
  }
  const handoff = validateRepairHolderHandoff(row.handoff, runId);
  if (!isDeepStrictEqual(handoff, row.handoff)) throw new Error('repair_holder_handoff_conflict');
  return {
    lane: row.lane,
    node: row.node,
    source_event_id: row.source_event_id,
    source_event_time: row.source_event_time,
    handoff,
  };
}

export function repairHolderDetail(handoff: RepairHolderHandoff): string {
  return (
    `repair_target_branch_held: ${handoff.branch} is checked out by ${handoff.holder_path}; not reclaimed: ${handoff.reason}\n` +
    `Receiving run: ${handoff.receiving_run_id}\nHolder runs: ${handoff.holder_run_ids.join(', ')}\n` +
    `Operator: confirm branch, idle worktree, inactive runs and released leases. Run ${handoff.command} ${handoff.location}. Stop on error; leave the branch for inspection.`
  );
}

export function assertRepairHolderSource(
  refusal: RepairHolderRefusal,
  event:
    | {
        id: string;
        workflow_run_id: string;
        event_type: string;
        step_name: string | null;
        data: Record<string, unknown>;
        created_at?: string;
      }
    | undefined
): void {
  if (
    event?.id !== refusal.source_event_id ||
    event.created_at !== refusal.source_event_time ||
    event.workflow_run_id !== refusal.handoff.receiving_run_id ||
    event.event_type !== 'node_failed' ||
    event.step_name !== refusal.node ||
    !isDeepStrictEqual(event.data.phase1_repair_holder_handoff, refusal.handoff)
  ) {
    throw new Error('repair_holder_checkout_event_conflict');
  }
}
