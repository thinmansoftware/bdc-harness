/**
 * One-off: withdraw (dismiss) the Overseer App's own EMPTY CHANGES_REQUESTED reviews posted while
 * the review judge was unavailable (acting-XO ruling bdc-xo#4108 comment 7709830485; real fix is
 * bdc-xo#7534).
 *
 * Since about 15:06Z on 2026-12-14 the judge could not sign in, and pr-review-submit.ts posts every
 * INDETERMINATE verdict (except evidence_error) as REQUEST_CHANGES. Those reviews carry no finding
 * but still block merges. This script finds them and, only with --write, dismisses them.
 *
 * Run INSIDE archon-app-1, as the Overseer App, without copying a file into the container:
 *   ssh hetzner-prod 'docker exec -i archon-app-1 sh -c "cd /app && bun run - --dry-run"' \
 *     < scripts/overseer/withdraw-empty-reviews.ts
 *
 * Flags:
 *   --dry-run            default; lists every review and changes nothing
 *   --write              dismisses each MATCH (needs the ruling's second-model go first)
 *   --since=<ISO time>   window start, default 2026-12-14T15:05:00Z
 *
 * Identity: the GitHub client is built by createRealOctokitClient('overseer'), the same code path
 * the running server uses. The script refuses to run unless that identity resolves to the GitHub
 * App (never a PAT). No key or token is read, logged or printed by this file.
 *
 * MATCH (all of): author is the App login; state CHANGES_REQUESTED; submitted_at >= since; the body
 * is exactly the code-built INDETERMINATE body (buildReviewBody, pr-review-submit.ts:412, with the
 * summary from buildIndeterminateSummary, pr-review-wiring.ts:1231), so it names no finding. Any
 * paragraph the parser does not recognise means SKIP.
 */

export const DEFAULT_SINCE = '2026-12-14T15:05:00Z';
export const DEFAULT_IDENTITY = 'thinman-overseer[bot]';
export const DISMISS_MESSAGE =
  'withdrawn by the Overseer: judge unavailable, no review was performed';

const BUNDLE_PATH = 'packages/workflows/src/defaults/bundled-defaults.generated.ts';

/** Paragraph 1 (buildReviewBody header + buildReviewDepthLine). */
const HEADER_LINE = /^Independent review by the Overseer App at head `([0-9a-f]{40})`\.$/;
const DEPTH_LINE =
  /^Review depth: (?:CI-only \(local tests not run: [^\n]+\)|local tests run \(\d+ passed\))$/;
/**
 * Optional coverage paragraph: ONLY the code-built bundle notice (bundle-review-proof.ts:625-630).
 * It states diff scope and proof digests, not a finding. Restricted to one line, a fixed prefix
 * and suffix, and a digest/URL character set in between.
 */
const COVERAGE_NOTICE = new RegExp(
  '^Review coverage: excluded only ' +
    BUNDLE_PATH.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&') +
    '; verified deterministic output, raw LF-only\\. [A-Za-z0-9 .;:/_-]+ Authored source retained completely\\.$'
);
/** The INDETERMINATE summary sentence, optionally with the reason code. Nothing else on the line. */
const INDETERMINATE_LINE =
  /^The independent review could not reach a determinate verdict\. No approval was issued\.(?: Reason code: ([a-z][a-z0-9_]*)\.)?$/;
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

function isDiagnosticLine(line: string): boolean {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return false;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
  const record = parsed as Record<string, unknown>;
  if (Object.keys(record).sort().join(',') !== 'correlationId,exitCode,terminationClass') {
    return false;
  }
  return (
    typeof record.terminationClass === 'string' &&
    /^[a-z][a-z0-9_]*$/.test(record.terminationClass) &&
    (record.exitCode === null || Number.isSafeInteger(record.exitCode)) &&
    typeof record.correlationId === 'string' &&
    /^[A-Za-z0-9-]{1,64}$/.test(record.correlationId)
  );
}

/**
 * Parse a review body. Returns the reason code when the body is exactly a code-built
 * INDETERMINATE body with no finding, else a skip reason.
 */
export function parseEmptyIndeterminateBody(
  body: string,
  commitId: string | null | undefined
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
    if (!COVERAGE_NOTICE.test(paragraphs[0]))
      return { ok: false, reason: 'body_coverage_not_bundle_notice' };
    coverageNotice = true;
    paragraphs.shift();
  }

  const summary = INDETERMINATE_LINE.exec(paragraphs.shift() ?? '');
  if (!summary) return { ok: false, reason: 'body_not_indeterminate_or_has_extra_text' };

  if (paragraphs.length > 0) {
    const diag = (paragraphs.shift() ?? '').split('\n');
    if (
      diag.length < 3 ||
      diag[0] !== DIAG_OPEN ||
      diag[diag.length - 1] !== DIAG_CLOSE ||
      !diag.slice(1, -1).every(isDiagnosticLine)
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
  opts: { identity: string; since: string }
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
  const parsed = parseEmptyIndeterminateBody(review.body ?? '', review.commit_id);
  if (!parsed.ok) return { match: false, reason: parsed.reason };
  return { match: true, reasonCode: parsed.reasonCode, coverageNotice: parsed.coverageNotice };
}

interface Args {
  write: boolean;
  since: string;
}

export function parseArgs(argv: readonly string[]): Args {
  let write = false;
  let dry = false;
  let since = DEFAULT_SINCE;
  for (const arg of argv) {
    if (arg === '--write') write = true;
    else if (arg === '--dry-run') dry = true;
    else if (arg.startsWith('--since=')) since = arg.slice('--since='.length);
    else throw new Error(`unknown argument: ${arg}`);
  }
  if (write && dry) throw new Error('--write and --dry-run together; pick one');
  if (!Number.isFinite(Date.parse(since))) throw new Error(`--since is not a time: ${since}`);
  return { write, since };
}

interface Client {
  request(route: string, params?: Record<string, unknown>): Promise<{ data: unknown }>;
  paginate<T>(route: string, params?: Record<string, unknown>): Promise<T[]>;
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

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2));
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

  const mode = args.write ? 'WRITE' : 'DRY RUN';
  console.log(`mode=${mode} identity=${identity} since=${args.since}`);
  // Installation-only endpoint: a PAT cannot list it, so this also proves the App token.
  const repos = await client.paginate<{
    name: string;
    owner: { login: string };
    archived: boolean;
  }>('GET /installation/repositories', { per_page: 100 });
  console.log(`installation repos visible: ${String(repos.length)}`);
  console.log('');
  console.log(
    '| action | repo | PR | PR state | review id | review state | submitted_at | review commit | on current head | reason |'
  );
  console.log('|---|---|---|---|---|---|---|---|---|---|');

  const counts = { match: 0, skip: 0, dismissed: 0, dismissFailed: 0, prs: 0 };
  const skipReasons = new Map<string, number>();
  const since = Date.parse(args.since);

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
      const fresh = batch.filter(pull => Date.parse(pull.updated_at) >= since);
      pulls.push(...fresh);
      if (batch.length < 100 || fresh.length < batch.length) break;
    }
    for (const pull of pulls.sort((a, b) => a.number - b.number)) {
      counts.prs += 1;
      const reviews = await client.paginate<ReviewLike>(
        'GET /repos/{owner}/{repo}/pulls/{pull_number}/reviews',
        { owner, repo: repo.name, pull_number: pull.number, per_page: 100 }
      );
      for (const review of reviews) {
        const result = classifyReview(review, { identity, since: args.since });
        const onHead = review.commit_id === pull.head.sha ? 'yes' : 'NO (older head)';
        const cells = [
          repo.name,
          String(pull.number),
          prState(pull),
          String(review.id),
          review.state,
          review.submitted_at ?? '',
          (review.commit_id ?? '').slice(0, 12),
          onHead,
        ];
        if (!result.match) {
          counts.skip += 1;
          skipReasons.set(result.reason, (skipReasons.get(result.reason) ?? 0) + 1);
          console.log(`| SKIP | ${cells.join(' | ')} | ${result.reason} |`);
          continue;
        }
        counts.match += 1;
        let reason = `indeterminate:${result.reasonCode}${result.coverageNotice ? ' +bundle coverage notice' : ''}`;
        if (args.write) {
          try {
            await client.request(
              'PUT /repos/{owner}/{repo}/pulls/{pull_number}/reviews/{review_id}/dismissals',
              {
                owner,
                repo: repo.name,
                pull_number: pull.number,
                review_id: review.id,
                message: DISMISS_MESSAGE,
                event: 'DISMISS',
              }
            );
            const { data } = await client.request(
              'GET /repos/{owner}/{repo}/pulls/{pull_number}/reviews/{review_id}',
              { owner, repo: repo.name, pull_number: pull.number, review_id: review.id }
            );
            const after = (data as { state?: string }).state ?? 'unknown';
            if (after === 'DISMISSED') counts.dismissed += 1;
            else counts.dismissFailed += 1;
            reason += `; after=${after}`;
          } catch (error) {
            counts.dismissFailed += 1;
            const status = (error as { status?: number }).status;
            reason += `; dismiss_failed status=${String(status ?? 'none')}`;
          }
        }
        console.log(`| MATCH | ${cells.join(' | ')} | ${reason} |`);
      }
    }
  }

  console.log('');
  console.log(`PRs updated since window: ${String(counts.prs)}`);
  console.log(`MATCH: ${String(counts.match)}  SKIP: ${String(counts.skip)}`);
  for (const [reason, n] of [...skipReasons.entries()].sort()) {
    console.log(`  skip ${reason}: ${String(n)}`);
  }
  if (args.write) {
    console.log(
      `dismissed (re-read DISMISSED): ${String(counts.dismissed)}  not dismissed: ${String(counts.dismissFailed)}`
    );
  } else {
    console.log('DRY RUN: nothing was changed.');
  }
  return args.write && counts.dismissFailed > 0 ? 1 : 0;
}

const argv = process.argv.slice(2);
const invoked =
  import.meta.main ||
  argv.some(arg => arg === '--dry-run' || arg === '--write' || arg.startsWith('--since='));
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
