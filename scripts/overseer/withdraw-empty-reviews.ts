/**
 * One-off: withdraw (dismiss) the Overseer App's own EMPTY CHANGES_REQUESTED reviews posted while
 * the review judge was unavailable (acting-XO rulings bdc-xo#4108 comments 7709830485 and
 * 7710705858; the real fix is bdc-xo#7534).
 *
 * Since about 15:06Z on 2026-12-14 the judge could not sign in, and pr-review-submit.ts posts every
 * INDETERMINATE verdict (except evidence_error) as REQUEST_CHANGES. Those reviews carry no finding
 * but still block merges.
 *
 * Two steps (ruling 7710705858):
 *   1. Dry run (default) PROPOSES. The strict body pattern below picks candidates, and the run prints
 *      a frozen list: id, repo, PR, commit_id, submitted_at, sha256 of the exact body bytes, the
 *      full body, and an approve token per candidate. The pattern never authorizes a write.
 *   2. An independent reader (not Claude) reads the bodies and returns the approved tokens. Write
 *      mode acts ONLY on those: each review is re-fetched and dismissed only if it is still by the
 *      App, still CHANGES_REQUESTED, submitted at or after 2026-12-14T15:05:00Z, and the sha256 of
 *      its current body equals the approved hash. Otherwise SKIP. Write mode refuses --since and
 *      never scans repos.
 *
 * Run INSIDE archon-app-1, as the Overseer App, without copying a file into the container:
 *   ssh hetzner-prod 'docker exec -i archon-app-1 sh -c "cd /app && bun run - --dry-run"' \
 *     < scripts/overseer/withdraw-empty-reviews.ts
 *   ssh hetzner-prod 'docker exec -i archon-app-1 sh -c "cd /app && bun run - --write \
 *     --approve=<owner>/<repo>#<pr>:<reviewId>:<bodySha256>,..."' < scripts/overseer/withdraw-empty-reviews.ts
 *
 * Flags:
 *   --dry-run            default; proposes and changes nothing
 *   --since=<ISO time>   dry run only; never earlier than 2026-12-14T15:05:00Z (narrowing only)
 *   --write              dismiss the approved entries (needs the reader's go list)
 *   --approve=<list>     write only; comma-separated <owner>/<repo>#<pr>:<reviewId>:<bodySha256>
 *
 * Identity: the GitHub client is built by createRealOctokitClient('overseer'), the same code path
 * the running server uses. The script refuses to run unless that identity resolves to the GitHub
 * App (never a PAT). No key or token is read, logged or printed by this file.
 */

import { createHash } from 'node:crypto';

export const DEFAULT_SINCE = '2026-12-14T15:05:00Z';
export const DEFAULT_IDENTITY = 'thinman-overseer[bot]';
export const DISMISS_MESSAGE =
  'withdrawn by the Overseer: judge unavailable, no review was performed';

const BUNDLE_PATH = 'packages/workflows/src/defaults/bundled-defaults.generated.ts';

/** Paragraph 1 (buildReviewBody header + buildReviewDepthLine). */
const HEADER_LINE = /^Independent review by the Overseer App at head `([0-9a-f]{40})`\.$/;
/**
 * buildReviewDepthLine (pr-review-submit.ts:389): only its three fixed reason phrases, or the
 * digits-only passed count. The checkName forms ("<name> not found" / "<name> exited N") carry a
 * name taken from the PR's check plan, which is not a closed set, so a body using them SKIPs.
 */
const DEPTH_LINE = new RegExp(
  '^Review depth: (?:' +
    'CI-only \\(local tests not run: (?:' +
    'no sandbox execution for this review|no execution proof|repository declares no review check plan' +
    ')\\)|local tests run \\([0-9]{1,6} passed\\))$'
);
/** Archive digest constant in bundle-review-proof.ts:4. */
const ARCHIVE_DIGEST = '8611ba935af886f05a6f38740a15160326c15e5d5d07adef966130b4493607ed';

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
}

/**
 * Optional coverage paragraph: ONLY the exact notice bundle-review-proof.ts:625-630 builds. Every
 * variable slot is pinned to its shape: git SHAs to 40 hex, sha256 digests to 64 hex, the archive
 * digest to its constant, ids and counts to digits, the proof URL to this PR's own repo. Values the
 * code writes twice must agree (anchor = base; run id and job id in the sentence and the URL), and
 * head must be the review's own head. No free words anywhere: one inserted word means SKIP.
 */
export function coverageNoticePattern(owner: string, repo: string, headSha: string): RegExp {
  const H40 = '[0-9a-f]{40}';
  const H64 = '[0-9a-f]{64}';
  const D = '[0-9]{1,20}';
  return new RegExp(
    '^Review coverage: excluded only ' +
      escapeRegExp(BUNDLE_PATH) +
      '; verified deterministic output, raw LF-only\\. ' +
      `Anchor (?<base>${H40}); producer ${H40}; head ${escapeRegExp(headSha)}; base \\k<base>; ` +
      `tested ${H40} tree ${H40}; ` +
      `bundle ${H40} sha256 ${H64}; runtime sha256 ${H64}; archive ${ARCHIVE_DIGEST}; ` +
      `run (?<run>${D}) attempt ${D} of ${D} suite ${D} check/job (?<job>${D}) step 3\\. ` +
      `Original ${D} bytes; retained ${D} bytes\\. ` +
      `Proof: https://github\\.com/${escapeRegExp(owner)}/${escapeRegExp(repo)}/actions/runs/\\k<run>/job/\\k<job>\\. ` +
      'Authored source retained completely\\.$'
  );
}
/**
 * The INDETERMINATE summary sentence, optionally with ` Reason code: <code>.`. The code slot is
 * captured here as [a-z_]+ and then checked against TERMINATION_CLASSES (a closed set from
 * reviewer-broker-client.ts); any other code SKIPs. Nothing else may be on the line.
 */
const INDETERMINATE_LINE =
  /^The independent review could not reach a determinate verdict\. No approval was issued\.(?: Reason code: ([a-z_]{1,40})\.)?$/;
/** Lowercase UUID, exactly 8-4-4-4-12 hex. */
const LOWER_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const DIAG_OPEN = 'Reviewer diagnostic (sanitized):';
const DIAG_CLOSE = 'End reviewer diagnostic.';

export interface ReviewLike {
  id: number;
  user: { login: string } | null;
  state: string;
  submitted_at?: string | null;
  commit_id?: string | null;
  body?: string | null;
}

export type Classification =
  | { match: true; reasonCode: string; coverageNotice: boolean }
  | { match: false; reason: string };

/**
 * One diagnostic line, exactly as JSON.stringify writes a SanitizedTermination
 * (pr-review-wiring.ts:1245): keys terminationClass, exitCode, correlationId in that order, no
 * other key, no whitespace or escapes. terminationClass in TERMINATION_CLASSES; exitCode an
 * integer or null; correlationId a lowercase UUID.
 */
export function isDiagnosticLine(line: string, terminationClasses: readonly string[]): boolean {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return false;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
  const record = parsed as Record<string, unknown>;
  if (Object.keys(record).join(',') !== 'terminationClass,exitCode,correlationId') return false;
  const { terminationClass, exitCode, correlationId } = record;
  if (typeof terminationClass !== 'string' || !terminationClasses.includes(terminationClass)) {
    return false;
  }
  if (exitCode !== null && !Number.isSafeInteger(exitCode)) return false;
  if (typeof correlationId !== 'string' || !LOWER_UUID.test(correlationId)) return false;
  // Byte-exact: the line must be what JSON.stringify writes, so no spacing or escape tricks.
  return JSON.stringify({ terminationClass, exitCode, correlationId }) === line;
}

/**
 * Parse a review body. Returns the reason code when the body is exactly a code-built
 * INDETERMINATE body with no finding, else a skip reason.
 */
export function parseEmptyIndeterminateBody(
  body: string,
  commitId: string | null | undefined,
  repoRef: { owner: string; repo: string },
  terminationClasses: readonly string[]
): { ok: true; reasonCode: string; coverageNotice: boolean } | { ok: false; reason: string } {
  const paragraphs = body.replace(/\r\n/g, '\n').split('\n\n');
  const header = (paragraphs.shift() ?? '').split('\n');
  if (header.length !== 2) return { ok: false, reason: 'body_header_unrecognised' };
  const head = HEADER_LINE.exec(header[0] ?? '');
  if (!head) return { ok: false, reason: 'body_header_unrecognised' };
  if (!DEPTH_LINE.test(header[1] ?? ''))
    return { ok: false, reason: 'body_depth_line_unrecognised' };
  if (!commitId || head[1] !== commitId) {
    return { ok: false, reason: 'body_head_differs_from_review_commit_id' };
  }

  let coverageNotice = false;
  if (paragraphs[0]?.startsWith('Review coverage:')) {
    if (!coverageNoticePattern(repoRef.owner, repoRef.repo, commitId).test(paragraphs[0]))
      return { ok: false, reason: 'body_coverage_not_bundle_notice' };
    coverageNotice = true;
    paragraphs.shift();
  }

  const summary = INDETERMINATE_LINE.exec(paragraphs.shift() ?? '');
  if (!summary) return { ok: false, reason: 'body_not_indeterminate_or_has_extra_text' };
  if (summary[1] !== undefined && !terminationClasses.includes(summary[1])) {
    return { ok: false, reason: 'body_reason_code_not_a_termination_class' };
  }

  if (paragraphs.length > 0) {
    const diag = (paragraphs.shift() ?? '').split('\n');
    if (
      diag.length < 3 ||
      diag[0] !== DIAG_OPEN ||
      diag[diag.length - 1] !== DIAG_CLOSE ||
      !diag.slice(1, -1).every(line => isDiagnosticLine(line, terminationClasses))
    ) {
      return { ok: false, reason: 'body_diagnostic_block_unrecognised' };
    }
  }
  if (paragraphs.length > 0) return { ok: false, reason: 'body_has_extra_paragraphs' };
  return { ok: true, reasonCode: summary[1] ?? 'none', coverageNotice };
}

/** The ruling's narrow match. Anything not matched carries the first failing reason. */
export function classifyReview(
  review: ReviewLike,
  opts: {
    identity: string;
    since: string;
    owner: string;
    repo: string;
    /** TERMINATION_CLASSES from reviewer-broker-client.ts, passed in, never copied. */
    terminationClasses: readonly string[];
  }
): Classification {
  const login = review.user?.login ?? '';
  if (login.toLowerCase() !== opts.identity.toLowerCase()) {
    return { match: false, reason: 'not_app_author' };
  }
  if (review.state !== 'CHANGES_REQUESTED') {
    return { match: false, reason: `state_${review.state.toLowerCase()}` };
  }
  const submitted = Date.parse(review.submitted_at ?? '');
  const since = Date.parse(opts.since);
  if (!Number.isFinite(submitted) || !Number.isFinite(since)) {
    return { match: false, reason: 'submitted_at_unreadable' };
  }
  if (submitted < since) return { match: false, reason: 'before_since' };
  const parsed = parseEmptyIndeterminateBody(
    review.body ?? '',
    review.commit_id,
    { owner: opts.owner, repo: opts.repo },
    opts.terminationClasses
  );
  if (!parsed.ok) return { match: false, reason: parsed.reason };
  return { match: true, reasonCode: parsed.reasonCode, coverageNotice: parsed.coverageNotice };
}

/** One reader-approved review: where it is, and the sha256 of the exact body the reader read. */
export interface Approval {
  owner: string;
  repo: string;
  pr: number;
  reviewId: number;
  bodySha256: string;
}

export type Args = { mode: 'dry-run'; since: string } | { mode: 'write'; approvals: Approval[] };

/**
 * `<owner>/<repo>#<pr>:<reviewId>:<bodySha256>`. GitHub's REST API fetches and dismisses a review
 * only under its repo and pull request, so each entry carries both; the dry run prints the token.
 */
const APPROVAL_TOKEN =
  /^([A-Za-z0-9_.-]{1,100})\/([A-Za-z0-9_.-]{1,100})#([0-9]{1,10}):([0-9]{1,20}):([0-9a-f]{64})$/;

export function parseApproval(token: string): Approval {
  const m = APPROVAL_TOKEN.exec(token);
  if (!m) {
    throw new Error(
      `--approve entry is not <owner>/<repo>#<pr>:<reviewId>:<bodySha256> (every id needs its hash): ${token}`
    );
  }
  return {
    owner: m[1] ?? '',
    repo: m[2] ?? '',
    pr: Number(m[3]),
    reviewId: Number(m[4]),
    bodySha256: m[5] ?? '',
  };
}

/**
 * Dry run (default) proposes; it may take --since, never earlier than DEFAULT_SINCE. Write mode
 * takes ONLY --approve entries (repeatable, comma-separated) and refuses --since outright.
 */
export function parseArgs(argv: readonly string[]): Args {
  let write = false;
  let dry = false;
  let since: string | undefined;
  const tokens: string[] = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] ?? '';
    if (arg === '--write') write = true;
    else if (arg === '--dry-run') dry = true;
    else if (arg.startsWith('--since=')) since = arg.slice('--since='.length);
    else if (arg === '--since') throw new Error('--since needs =<time>');
    else if (arg.startsWith('--approve='))
      tokens.push(...arg.slice('--approve='.length).split(','));
    else if (arg === '--approve') {
      const next = argv[i + 1];
      if (next === undefined) throw new Error('--approve needs a list');
      tokens.push(...next.split(','));
      i += 1;
    } else throw new Error(`unknown argument: ${arg}`);
  }
  if (write && dry) throw new Error('--write and --dry-run together; pick one');
  if (write) {
    if (since !== undefined) throw new Error('--since is refused in write mode');
    const approvals = tokens.filter(t => t.trim() !== '').map(t => parseApproval(t.trim()));
    if (approvals.length === 0) throw new Error('write mode needs --approve entries');
    const seen = new Set<number>();
    for (const a of approvals) {
      if (seen.has(a.reviewId)) throw new Error(`review id given twice: ${String(a.reviewId)}`);
      seen.add(a.reviewId);
    }
    return { mode: 'write', approvals };
  }
  if (tokens.length > 0) throw new Error('--approve is only for --write');
  const value = since ?? DEFAULT_SINCE;
  const sinceMs = Date.parse(value);
  if (!Number.isFinite(sinceMs)) throw new Error(`--since is not a time: ${value}`);
  // The XO authorized the window from DEFAULT_SINCE. A later start only narrows it; an earlier
  // start would widen it, so it is refused.
  if (sinceMs < Date.parse(DEFAULT_SINCE)) {
    throw new Error(`--since earlier than the authorized ${DEFAULT_SINCE} is refused: ${value}`);
  }
  return { mode: 'dry-run', since: value };
}

/** sha256 of the exact UTF-8 bytes of a review body, lowercase hex. */
export function bodySha256(body: string): string {
  return createHash('sha256').update(body, 'utf8').digest('hex');
}

/** Write-mode gate for one re-fetched review. The pattern plays no part here. */
export function checkApproved(
  review: ReviewLike,
  approval: Approval,
  identity: string
): { ok: true } | { ok: false; reason: string } {
  if (review.id !== approval.reviewId) return { ok: false, reason: 'review_id_differs' };
  if ((review.user?.login ?? '').toLowerCase() !== identity.toLowerCase()) {
    return { ok: false, reason: 'not_app_author' };
  }
  if (review.state !== 'CHANGES_REQUESTED') {
    return { ok: false, reason: `state_${review.state.toLowerCase()}` };
  }
  const submitted = Date.parse(review.submitted_at ?? '');
  if (!Number.isFinite(submitted)) return { ok: false, reason: 'submitted_at_unreadable' };
  if (submitted < Date.parse(DEFAULT_SINCE)) return { ok: false, reason: 'before_15_05z' };
  if (bodySha256(review.body ?? '') !== approval.bodySha256) {
    return { ok: false, reason: 'body_sha256_differs_from_frozen_copy' };
  }
  return { ok: true };
}

export interface Client {
  request(route: string, params?: Record<string, unknown>): Promise<{ data: unknown }>;
  paginate<T>(route: string, params?: Record<string, unknown>): Promise<T[]>;
}

export interface WriteLine {
  token: string;
  action: 'DISMISSED' | 'SKIP' | 'FAILED';
  detail: string;
}

/** Re-fetch each approved review, check it, dismiss it, re-read it. Acts on nothing else. */
export async function withdrawApproved(
  client: Pick<Client, 'request'>,
  approvals: readonly Approval[],
  identity: string
): Promise<WriteLine[]> {
  const lines: WriteLine[] = [];
  for (const a of approvals) {
    const token = `${a.owner}/${a.repo}#${String(a.pr)}:${String(a.reviewId)}`;
    const where = { owner: a.owner, repo: a.repo, pull_number: a.pr, review_id: a.reviewId };
    let review: ReviewLike;
    try {
      const { data } = await client.request(
        'GET /repos/{owner}/{repo}/pulls/{pull_number}/reviews/{review_id}',
        where
      );
      review = data as ReviewLike;
    } catch (error) {
      const status = (error as { status?: number }).status;
      lines.push({
        token,
        action: 'SKIP',
        detail: `refetch_failed status=${String(status ?? 'none')}`,
      });
      continue;
    }
    const gate = checkApproved(review, a, identity);
    if (!gate.ok) {
      lines.push({ token, action: 'SKIP', detail: gate.reason });
      continue;
    }
    try {
      await client.request(
        'PUT /repos/{owner}/{repo}/pulls/{pull_number}/reviews/{review_id}/dismissals',
        { ...where, message: DISMISS_MESSAGE, event: 'DISMISS' }
      );
      const { data } = await client.request(
        'GET /repos/{owner}/{repo}/pulls/{pull_number}/reviews/{review_id}',
        where
      );
      const after = (data as { state?: string }).state ?? 'unknown';
      lines.push({
        token,
        action: after === 'DISMISSED' ? 'DISMISSED' : 'FAILED',
        detail: `after=${after}`,
      });
    } catch (error) {
      const status = (error as { status?: number }).status;
      lines.push({
        token,
        action: 'FAILED',
        detail: `dismiss_failed status=${String(status ?? 'none')}`,
      });
    }
  }
  return lines;
}

interface PullLike {
  number: number;
  state: string;
  merged_at?: string | null;
  updated_at: string;
  head: { sha: string };
}

function prState(pull: PullLike): string {
  if (pull.state === 'open') return 'open';
  return pull.merged_at ? 'merged' : 'closed';
}

interface Frozen {
  owner: string;
  repo: string;
  pr: number;
  prState: string;
  onHead: boolean;
  review: ReviewLike;
  sha: string;
}

async function runWrite(client: Client, approvals: Approval[], identity: string): Promise<number> {
  console.log(`mode=WRITE identity=${identity} approved=${String(approvals.length)}`);
  const lines = await withdrawApproved(client, approvals, identity);
  for (const line of lines) console.log(`| ${line.action} | ${line.token} | ${line.detail} |`);
  const n = (action: WriteLine['action']): number => lines.filter(l => l.action === action).length;
  console.log(
    `DISMISSED (re-read DISMISSED): ${String(n('DISMISSED'))}  SKIP: ${String(n('SKIP'))}  FAILED: ${String(n('FAILED'))}`
  );
  return n('FAILED') > 0 ? 1 : 0;
}

async function runDry(
  client: Client,
  since: string,
  identity: string,
  terminationClasses: readonly string[]
): Promise<number> {
  console.log(`mode=DRY RUN (proposer) identity=${identity} since=${since}`);
  // Installation-only endpoint: a PAT cannot list it, so this also proves the App token.
  const repos = await client.paginate<{ name: string; owner: { login: string } }>(
    'GET /installation/repositories',
    { per_page: 100 }
  );
  console.log(`installation repos visible: ${String(repos.length)}`);
  console.log('');
  console.log(
    '| action | repo | PR | PR state | review id | review state | submitted_at | review commit | on current head | reason |'
  );
  console.log('|---|---|---|---|---|---|---|---|---|---|');

  const frozen: Frozen[] = [];
  let skip = 0;
  let prs = 0;
  const skipReasons = new Map<string, number>();
  const sinceMs = Date.parse(since);

  for (const repo of repos.sort((a, b) => a.name.localeCompare(b.name))) {
    const owner = repo.owner.login;
    const pulls: PullLike[] = [];
    for (let page = 1; ; page += 1) {
      const { data } = await client.request('GET /repos/{owner}/{repo}/pulls', {
        owner,
        repo: repo.name,
        state: 'all',
        sort: 'updated',
        direction: 'desc',
        per_page: 100,
        page,
      });
      const batch = data as PullLike[];
      const fresh = batch.filter(pull => Date.parse(pull.updated_at) >= sinceMs);
      pulls.push(...fresh);
      if (batch.length < 100 || fresh.length < batch.length) break;
    }
    for (const pull of pulls.sort((a, b) => a.number - b.number)) {
      prs += 1;
      const reviews = await client.paginate<ReviewLike>(
        'GET /repos/{owner}/{repo}/pulls/{pull_number}/reviews',
        { owner, repo: repo.name, pull_number: pull.number, per_page: 100 }
      );
      for (const review of reviews) {
        const result = classifyReview(review, {
          identity,
          since,
          owner,
          repo: repo.name,
          terminationClasses,
        });
        const onHead = review.commit_id === pull.head.sha;
        const cells = [
          repo.name,
          String(pull.number),
          prState(pull),
          String(review.id),
          review.state,
          review.submitted_at ?? '',
          (review.commit_id ?? '').slice(0, 12),
          onHead ? 'yes' : 'NO (older head)',
        ];
        if (!result.match) {
          skip += 1;
          skipReasons.set(result.reason, (skipReasons.get(result.reason) ?? 0) + 1);
          console.log(`| SKIP | ${cells.join(' | ')} | ${result.reason} |`);
          continue;
        }
        const reason = `proposed: indeterminate:${result.reasonCode}${result.coverageNotice ? ' +bundle coverage notice' : ''}`;
        console.log(`| MATCH | ${cells.join(' | ')} | ${reason} |`);
        frozen.push({
          owner,
          repo: repo.name,
          pr: pull.number,
          prState: prState(pull),
          onHead,
          review,
          sha: bodySha256(review.body ?? ''),
        });
      }
    }
  }

  console.log('');
  console.log(`PRs updated since window: ${String(prs)}`);
  console.log(`MATCH (proposed): ${String(frozen.length)}  SKIP: ${String(skip)}`);
  for (const [reason, n] of [...skipReasons.entries()].sort()) {
    console.log(`  skip ${reason}: ${String(n)}`);
  }
  console.log('');
  console.log('=== FROZEN LIST ===');
  frozen.forEach((f, index) => {
    const token = `${f.owner}/${f.repo}#${String(f.pr)}:${String(f.review.id)}:${f.sha}`;
    console.log('');
    console.log(
      `#### ${String(index + 1)}. ${f.owner}/${f.repo}#${String(f.pr)} review ${String(f.review.id)}`
    );
    console.log(
      `- PR state: ${f.prState}; review on current head: ${f.onHead ? 'yes' : 'NO (older head)'}`
    );
    console.log(`- commit_id: ${f.review.commit_id ?? ''}`);
    console.log(`- submitted_at: ${f.review.submitted_at ?? ''}`);
    console.log(`- body sha256 (UTF-8 bytes): ${f.sha}`);
    console.log(`- approve token: \`${token}\``);
    console.log('- full body:');
    console.log('````text');
    console.log(f.review.body ?? '');
    console.log('````');
  });
  console.log('=== END FROZEN LIST ===');
  console.log('DRY RUN: nothing was changed.');
  return 0;
}

async function main(): Promise<number> {
  let args: Args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (error) {
    // Usage errors only (our own messages); nothing secret.
    console.log(`REFUSED: ${(error as Error).message}`);
    return 2;
  }
  const identity = (process.env.OVERSEER_REVIEW_IDENTITY ?? '').trim() || DEFAULT_IDENTITY;
  const root = process.cwd();
  const core = (await import(`${root}/packages/core/src/github/service-identity.ts`)) as {
    resolveServiceGitHubAuth: (service: string) => { kind: string };
  };
  // Refuse unless the server's own resolution picks the App (never a PAT).
  if (core.resolveServiceGitHubAuth('overseer').kind !== 'app') {
    console.log('REFUSED: overseer GitHub identity is not the App; nothing done.');
    return 2;
  }
  const deps = (await import(`${root}/packages/overseer/src/adapters/github-real-deps.ts`)) as {
    createRealOctokitClient: (service: 'overseer') => unknown;
  };
  const client = deps.createRealOctokitClient('overseer') as Client;
  if (args.mode === 'write') return runWrite(client, args.approvals, identity);

  const broker = (await import(`${root}/packages/overseer/src/reviewer-broker-client.ts`)) as {
    TERMINATION_CLASSES: readonly string[];
  };
  const terminationClasses = broker.TERMINATION_CLASSES;
  if (!Array.isArray(terminationClasses) || terminationClasses.length === 0) {
    console.log('REFUSED: TERMINATION_CLASSES not readable; nothing done.');
    return 2;
  }
  return runDry(client, args.since, identity, terminationClasses);
}

const argv = process.argv.slice(2);
const invoked =
  import.meta.main ||
  argv.some(
    arg =>
      arg === '--dry-run' ||
      arg === '--write' ||
      arg.startsWith('--since') ||
      arg.startsWith('--approve')
  );
if (invoked) {
  main().then(
    code => process.exit(code),
    (error: unknown) => {
      const status = (error as { status?: number }).status;
      console.log(`FAILED: ${(error as Error).name} status=${String(status ?? 'none')}`);
      process.exit(1);
    }
  );
}
