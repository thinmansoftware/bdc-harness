import type { DispatchMessage } from '@archon/core/db/dispatch';
import { DUTY_OFFICER_NUDGE_MARKER } from './duty-officer-clock';

export type InboxClass = 'INFO_DUPLICATE' | 'NUDGE' | 'ACTIONABLE';
export type InboxMessage = Pick<
  DispatchMessage,
  | 'id'
  | 'sender'
  | 'task_type'
  | 'recipient'
  | 'body'
  | 'subject_key'
  | 'created_at'
  | 'status'
  | 'acknowledged_at'
  | 'addressed_at'
  | 'route_disposition'
> & { priority?: string };

export interface DutyOfficerCommentEvidence {
  body: string;
  created_at: string;
}

export type DutyOfficerSubjectEvidence =
  | { ok: false }
  | { ok: true; state: 'closed' | 'open'; comments: DutyOfficerCommentEvidence[] };

export interface DutyOfficerDuplicateProof {
  subject_key: string;
  evidence: 'closed' | 'newer_comment';
  comment_created_at: string | null;
}

export interface InboxClassification {
  class: InboxClass;
  rule_id: string;
  reason: string;
  collapse_key: string | null;
  duty_officer_proof?: DutyOfficerDuplicateProof;
}

export const ACTIONABLE_KEYWORDS =
  /\?|\bblock(er|ers|ed|ing)?\b|\bdecisions?\b|\bP[01]\b|\bcustomers?\b|\bproduction\b|\bprod\b|\burgent\b|\brefunds?\b|\bcharge[ds]?\b/i;

export const INBOX_READER_RULES = Object.freeze([
  { id: 'info_review_posted', class: 'INFO_DUPLICATE', number: 'R1' },
  { id: 'info_submit_intermediate', class: 'INFO_DUPLICATE', number: 'R2' },
  { id: 'info_ingest_receipt', class: 'INFO_DUPLICATE', number: 'R3' },
  { id: 'nudge_taskmaster_daily', class: 'NUDGE', number: 'R4' },
  { id: 'nudge_duty_officer_pass', class: 'NUDGE', number: 'R5' },
  { id: 'info_merge_notice', class: 'INFO_DUPLICATE', number: 'R6' },
] as const satisfies readonly { id: string; class: InboxClass; number: string }[]);

// bdc-xo#7211: the whole body of the Overseer's operator-mailbox merge notice
// (mergeReceiptMailboxBody in packages/overseer/src/merge-manager.ts). The PR
// receipt comment is the record, so this copy is a duplicate. Anchored on the
// whole string (no m flag: $ is end of input), URL and subject must name the
// same PR, both SHAs are full: any other overseer agent_message fails closed.
const MERGE_NOTICE_BODY =
  /^Merged: https:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/pull\/([1-9][0-9]*) \(\1\/\2#\3\) into [A-Za-z0-9._/-]+\.\nMerge commit: [0-9a-f]{40}\nHead: [0-9a-f]{40}\nPath: the merge (?:bridge|manager), after an exact-head Overseer approval with required checks green\.\nNo action is needed\.$/;

const allowedPairs = new Set([
  'overseer/agent_message',
  'overseer/run_report',
  'overseer-review-route/run_report',
  'taskmaster/agent_message',
  'duty-officer/agent_message',
]);

// Issue-body marker from duty-officer-security-detector.ts, plus the comment
// marker posted on the same issues. Neither is a human reply.
const DUTY_OFFICER_COMMENT_MARKERS = [
  DUTY_OFFICER_NUDGE_MARKER,
  '<!-- security-detector -->',
  '<!-- security-detector-issue -->',
] as const;

function isDutyOfficerMarkerComment(body: string): boolean {
  return DUTY_OFFICER_COMMENT_MARKERS.some(marker => body.includes(marker));
}

function result(
  kind: InboxClass,
  rule_id: string,
  reason: string,
  collapse_key: string | null = null
): InboxClassification {
  return { class: kind, rule_id, reason, collapse_key };
}

export function isDutyOfficerEscalation(
  message: Pick<InboxMessage, 'recipient' | 'body'>
): boolean {
  if (message.recipient !== 'xo') return false;
  let parsed: unknown;
  try {
    parsed = JSON.parse(message.body);
  } catch {
    return false;
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
  return (parsed as { kind?: unknown }).kind === 'duty_officer_escalation';
}

function dutyOfficerDuplicate(
  message: InboxMessage,
  evidence: DutyOfficerSubjectEvidence
): InboxClassification | null {
  if (!evidence.ok) return null;
  const subjectKey = message.subject_key ?? '';
  if (evidence.state === 'closed') {
    return {
      class: 'INFO_DUPLICATE',
      rule_id: 'info_duty_officer_duplicate',
      reason: 'subject issue is closed',
      collapse_key: null,
      duty_officer_proof: {
        subject_key: subjectKey,
        evidence: 'closed',
        comment_created_at: null,
      },
    };
  }
  const rowTime = Date.parse(message.created_at);
  if (!Number.isFinite(rowTime)) return null;
  let earliestMs = Number.POSITIVE_INFINITY;
  let earliestAt: string | null = null;
  for (const comment of evidence.comments) {
    if (isDutyOfficerMarkerComment(comment.body)) continue;
    const commentMs = Date.parse(comment.created_at);
    if (!Number.isFinite(commentMs) || commentMs <= rowTime || commentMs >= earliestMs) continue;
    earliestMs = commentMs;
    earliestAt = comment.created_at;
  }
  if (earliestAt === null) return null;
  return {
    class: 'INFO_DUPLICATE',
    rule_id: 'info_duty_officer_duplicate',
    reason: 'newer non-duty-officer comment',
    collapse_key: null,
    duty_officer_proof: {
      subject_key: subjectKey,
      evidence: 'newer_comment',
      comment_created_at: earliestAt,
    },
  };
}

export function classifyInboxMessage(
  message: InboxMessage,
  evidence?: DutyOfficerSubjectEvidence
): InboxClassification {
  if (evidence && isDutyOfficerEscalation(message)) {
    const duplicate = dutyOfficerDuplicate(message, evidence);
    if (duplicate) return duplicate;
  }
  if (message.priority === 'blocker') {
    return result('ACTIONABLE', 'blocker_priority', 'blocker priority requires human action');
  }
  if (!allowedPairs.has(`${message.sender}/${message.task_type}`)) {
    return result('ACTIONABLE', 'unknown_sender', 'sender and task type are not allow-listed');
  }
  if (ACTIONABLE_KEYWORDS.test(message.body)) {
    return result('ACTIONABLE', 'keyword', 'body contains an actionable keyword');
  }

  if (
    (message.sender === 'overseer' || message.sender === 'overseer-review-route') &&
    message.task_type === 'run_report'
  ) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(message.body);
    } catch {
      return result('ACTIONABLE', 'body_not_json', 'overseer report body is not JSON');
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return result('ACTIONABLE', 'body_not_json', 'overseer report body is not a JSON object');
    }
    const body = parsed as Record<string, unknown>;
    // Explicit or malformed operator intent must outrank every informational rule.
    if ('needsOperator' in body && body.needsOperator !== false) {
      return result(
        'ACTIONABLE',
        'operator_required',
        'receipt explicitly requires operator attention'
      );
    }
    const remediation = body.remediation;
    const handedOff =
      remediation !== null &&
      typeof remediation === 'object' &&
      !Array.isArray(remediation) &&
      'emitted' in remediation &&
      remediation.emitted === true &&
      'attempt' in remediation &&
      typeof remediation.attempt === 'number' &&
      Number.isSafeInteger(remediation.attempt) &&
      remediation.attempt > 0;
    const approved = body.disposition === 'approved' && body.event === 'APPROVE';
    const repairQueued =
      body.disposition === 'changes_requested' && body.event === 'REQUEST_CHANGES' && handedOff;
    if (body.kind === 'pr_review_submit_receipt' && (approved || repairQueued)) {
      return result(
        'INFO_DUPLICATE',
        'info_review_posted',
        'verdict posted and no unresolved operator handoff'
      );
    }
    if (body.kind === 'pr_review_submit_receipt' && body.disposition === 'changes_requested') {
      return result(
        'ACTIONABLE',
        'review_requires_owner',
        'changes requested without a proven automatic repair handoff'
      );
    }
    if (
      body.kind === 'pr_review_submit_receipt' &&
      ['checks_pending', 'stale_head', 'superseded_head'].includes(String(body.disposition))
    ) {
      return result(
        'INFO_DUPLICATE',
        'info_submit_intermediate',
        'intermediate review receipt, superseded by the terminal receipt for the same head'
      );
    }
    if (
      body.kind === 'pr_review_ingest_receipt' &&
      [
        'queued',
        'ignored_event',
        'ignored_draft',
        'duplicate_delivery',
        'superseded_head',
      ].includes(String(body.disposition))
    ) {
      return result('INFO_DUPLICATE', 'info_ingest_receipt', 'webhook ingest bookkeeping');
    }
  }
  if (
    message.sender === 'overseer' &&
    message.task_type === 'agent_message' &&
    message.priority === 'normal' &&
    MERGE_NOTICE_BODY.test(message.body)
  ) {
    return result(
      'INFO_DUPLICATE',
      'info_merge_notice',
      'merge notice; the PR receipt comment is the record'
    );
  }
  if (
    message.sender === 'taskmaster' &&
    message.task_type === 'agent_message' &&
    /^Taskmaster daily (digest|canary)\b/.test(message.body)
  ) {
    return result(
      'NUDGE',
      'nudge_taskmaster_daily',
      'collapsed Taskmaster daily reminder',
      message.subject_key ?? 'taskmaster-daily'
    );
  }
  if (
    message.sender === 'duty-officer' &&
    message.task_type === 'agent_message' &&
    message.body.startsWith('DO pass ')
  ) {
    return result(
      'NUDGE',
      'nudge_duty_officer_pass',
      'collapsed duty officer pass reminder',
      'duty-officer-pass'
    );
  }
  return result('ACTIONABLE', 'no_rule_matched', 'no informational rule matched');
}
