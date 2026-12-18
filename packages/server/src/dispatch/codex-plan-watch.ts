import { readFileSync } from 'fs';
import { homedir } from 'os';
import { join } from 'path';
import { createLogger } from '@archon/paths';
import type { DutyOfficerStaleIssue } from './duty-officer-clock';
import type { WorkerAlarmIssueComment } from './worker-heartbeat-alarm';

/**
 * Codex plan lapse warning (bdc-xo#7538). Reads the plan claim from the appuser
 * Codex sign-in (read only; no model call, no network) and posts one comment on
 * bdc-xo#4108 each time the value changes away from the last one reported.
 *
 * Source of the value: the sign-in's tokens.id_token is a JWT; its payload
 * carries the claim namespace "https://api.openai.com/auth" with the field
 * chatgpt_plan_type. Both strings are read by the Codex client itself (they are
 * present in the @openai/codex 0.159.2 binary this repo pins). The signature is
 * not verified: this is a warning light, not an auth decision.
 *
 * will_renew (bdc-xo#7538 part b) is not read: neither the repo nor the Codex
 * client package carries a documented source for it.
 *
 * Nothing from the sign-in except the sanitized plan label ever reaches a
 * comment or a log line.
 */

const log = createLogger('dispatch/codex-plan-watch');

export const CODEX_PLAN_WATCH_ISSUE: DutyOfficerStaleIssue = {
  owner: 'thinmansoftware',
  repo: 'bdc-xo',
  number: 4108,
};

const AUTH_CLAIM_NAMESPACE = 'https://api.openai.com/auth';
const EXPECTED_PLAN = 'pro';
const MARKER_PREFIX = '<!-- codex-plan-watch:';
const PLAN_LABEL = /^[a-z0-9_-]{1,32}$/;

export function codexAuthFilePath(): string {
  const home = process.env.CODEX_HOME?.trim() || join(homedir(), '.codex');
  return join(home, 'auth.json');
}

/**
 * Return the plan claim as a short label. Failures map to fixed labels
 * (missing, unreadable, absent, unrecognized) and are never logged with their
 * error, because a JSON parse error can quote file content.
 */
export function readCodexPlanClaim(filePath: string): string {
  let raw: string;
  try {
    raw = readFileSync(filePath, 'utf-8');
  } catch {
    return 'missing';
  }
  try {
    const auth = JSON.parse(raw) as { tokens?: { id_token?: unknown } };
    const idToken = auth.tokens?.id_token;
    if (typeof idToken !== 'string') return 'absent';
    const payload = idToken.split('.')[1];
    if (!payload) return 'unreadable';
    const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf-8')) as Record<
      string,
      { chatgpt_plan_type?: unknown } | undefined
    >;
    const plan = claims[AUTH_CLAIM_NAMESPACE]?.chatgpt_plan_type;
    if (typeof plan !== 'string') return 'absent';
    return PLAN_LABEL.test(plan) ? plan : 'unrecognized';
  } catch {
    return 'unreadable';
  }
}

function marker(plan: string): string {
  return `${MARKER_PREFIX}${plan} -->`;
}

/** The plan named by the newest marker comment, or null when none exists. */
function lastReportedPlan(comments: WorkerAlarmIssueComment[]): string | null {
  let latestAt = -Infinity;
  let latest: string | null = null;
  for (const comment of comments) {
    const body = comment.body ?? '';
    const start = body.indexOf(MARKER_PREFIX);
    if (start < 0) continue;
    const end = body.indexOf(' -->', start);
    if (end < 0) continue;
    const at = Date.parse(comment.created_at);
    const plan = body.slice(start + MARKER_PREFIX.length, end);
    if (!PLAN_LABEL.test(plan) || !Number.isFinite(at) || at < latestAt) continue;
    latestAt = at;
    latest = plan;
  }
  return latest;
}

export interface CodexPlanWatchDeps {
  listIssueComments: (issue: DutyOfficerStaleIssue) => Promise<WorkerAlarmIssueComment[]>;
  postComment: (issue: DutyOfficerStaleIssue, body: string) => Promise<void>;
  authFilePath?: string;
  logLine?: (fields: { plan: string }, msg: string) => void;
}

/**
 * One pass. The previous value is the newest marker on #4108, or pro when none
 * exists, so the alert state survives a container rebuild. A change posts one
 * comment, including the change back to pro, which re-arms the warning.
 */
export async function runCodexPlanWatch(
  deps: CodexPlanWatchDeps
): Promise<{ plan: string; posted: boolean }> {
  const plan = readCodexPlanClaim(deps.authFilePath ?? codexAuthFilePath());
  if (deps.logLine) deps.logLine({ plan }, 'codex_plan_watch_pass');
  else log.info({ plan }, 'codex_plan_watch_pass');

  const comments = await deps.listIssueComments(CODEX_PLAN_WATCH_ISSUE);
  const previous = lastReportedPlan(comments) ?? EXPECTED_PLAN;
  if (plan === previous) return { plan, posted: false };

  await deps.postComment(
    CODEX_PLAN_WATCH_ISSUE,
    `${marker(plan)}\nCodex plan claim reads ${plan} (was ${previous})`
  );
  return { plan, posted: true };
}
