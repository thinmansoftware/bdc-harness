import { createHash } from 'node:crypto';
import { PROMOTION_APP_ID } from './m09-promotion-reconcile';
import { blob, reconcilesText, tree, type Entry, type ProofRead } from './bundle-review-proof';
import { classifyRateLimitError } from './github-rate-limit';

/**
 * Fail-closed summary of a generated fixture inside an exact-head Overseer diff.
 *
 * A file is replaced by path, raw byte count and SHA-256 only when all three hold:
 * the current PR body has one canonical GENERATED section, one reviewed pin names
 * one pull-request review on this exact repository, PR, head and base, and that
 * review's receipt binds the path, command and full digest to the immutable Git
 * blob that the diff block reconciles to.
 *
 * The pin also names the reviewer account id (not the login), the exact
 * submitted state, the SHA-256 of the one canonical fenced payload, and the
 * exact generated-data paths. Authored source, tests and generators stay in
 * the diff even when their own blob and digest match. The receipt hash is the
 * exact fence payload, and that payload must already be the canonical JSON.
 *
 * Authority is the pin below, not a GitHub login. The list is empty until a
 * reviewed change adds one row for a receipt that an independent reviewer has
 * already posted. The Overseer app (PROMOTION_APP_ID, account 316351793) and
 * GitHub Actions cannot satisfy the pin: that would be self-approval or a
 * check run standing in for a regeneration review. The command is compared as
 * data and is never run or copied into the prompt.
 */
export const GENERATED_FIXTURE_RECEIPT_PINS: readonly GeneratedFixtureReceiptPin[] = [];

/** GitHub Actions. Trusted for check runs, never for a regeneration receipt. */
const GITHUB_ACTIONS_APP_ID = 15368;
const OVERSEER_LOGIN = 'thinman-overseer[bot]';
/** Same account as PROMOTION_BOT_ID in m09-promotion-reconcile.ts. */
const OVERSEER_USER_ID = 316351793;
const REGULAR_FILE_MODE = '100644';
const AUTHORED_EXT = new Set([
  'ts',
  'tsx',
  'js',
  'jsx',
  'mjs',
  'cjs',
  'mts',
  'cts',
  'py',
  'sh',
  'ps1',
  'gs',
]);
const RECEIPT_SCHEMA = 'generated-fixture-receipt-v1';
const FENCE_OPEN = '```generated-fixture-receipt-v1';
const SHA1_RE = /^[a-f0-9]{40}$/;
const SHA256_RE = /^[a-f0-9]{64}$/;
const NAME_RE = /^[A-Za-z0-9_.-]+$/;
const SUBMITTED = new Set(['APPROVED', 'CHANGES_REQUESTED', 'COMMENTED']);
const TOP_KEYS = ['base', 'files', 'head', 'owner', 'pr', 'repo', 'schema'];
const FILE_KEYS = ['blob', 'bytes', 'command', 'path', 'sha256'];

export interface GeneratedFixtureReceiptPin {
  readonly owner: string;
  readonly repo: string;
  readonly prNumber: number;
  readonly headSha: string;
  readonly baseSha: string;
  readonly reviewId: number;
  /** Stable GitHub account id. A login is not this field. */
  readonly reviewerId: number;
  /** Exact submitted review state. Any other state is refused. */
  readonly state: 'APPROVED' | 'CHANGES_REQUESTED' | 'COMMENTED';
  /** SHA-256 of the exact single-line canonical fenced payload. */
  readonly receiptSha256: string;
  /** Exact generated-data paths this pin may summarize. */
  readonly paths: readonly string[];
}

export interface GeneratedFixtureReview {
  readonly id?: number;
  readonly body?: string | null;
  readonly state?: string | null;
  readonly commitId?: string | null;
  readonly userLogin?: string | null;
  /** Stable GitHub account id from review.user.id. Missing identity is refused. */
  readonly userId?: number | null;
  readonly appId?: number | null;
}

export interface AdmittedGeneratedFixture {
  readonly path: string;
  readonly bytes: number;
  readonly sha256: string;
}

export interface GeneratedFixtureDiffInput {
  readonly diff: string;
  readonly body: string | null | undefined;
  readonly owner: string;
  readonly repo: string;
  readonly prNumber: number;
  readonly headSha: string;
  readonly baseSha: string;
  readonly reviews: readonly GeneratedFixtureReview[];
  readonly pins: readonly GeneratedFixtureReceiptPin[];
  readonly read: ProofRead;
}

interface ReceiptFile {
  readonly path: string;
  readonly command: string;
  readonly blob: string;
  readonly bytes: number;
  readonly sha256: string;
}

interface Receipt {
  readonly schema: typeof RECEIPT_SCHEMA;
  readonly owner: string;
  readonly repo: string;
  readonly pr: number;
  readonly head: string;
  readonly base: string;
  readonly files: readonly ReceiptFile[];
}

function canonicalize(value: unknown): string {
  if (typeof value === 'string' || typeof value === 'number' || value === null) {
    return JSON.stringify(value);
  }
  if (typeof value !== 'object') return 'null';
  if (Array.isArray(value)) return `[${value.map(item => canonicalize(item)).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) =>
    a < b ? -1 : a > b ? 1 : 0
  );
  return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalize(item)}`).join(',')}}`;
}

function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function linesOf(value: string): string[] {
  return value.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
}

function exactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const got = Object.keys(value).sort();
  const want = [...keys].sort();
  return got.length === want.length && got.every((key, index) => key === want[index]);
}

function canonicalPath(path: string): boolean {
  if (path.length === 0 || path.length > 300) return false;
  if (path.startsWith('/') || path.includes('//') || path.includes('\\')) return false;
  const parts = path.split('/');
  if (parts.some(part => part === '' || part === '.' || part === '..')) return false;
  return parts.every(part => /^[A-Za-z0-9._@~+-]+$/.test(part));
}

function commandOk(command: string): boolean {
  if (command.length === 0 || command.length > 2000) return false;
  for (let index = 0; index < command.length; index += 1) {
    const code = command.charCodeAt(index);
    if (code < 32 || code === 127) return false;
  }
  return true;
}

/** One exact GENERATED section, or null when it is absent or not trustworthy. */
export function parseGeneratedDeclarations(
  body: string | null | undefined
): ReadonlyMap<string, string> | null {
  if (typeof body !== 'string' || body.length === 0) return null;
  const lines = linesOf(body);
  const starts = lines.flatMap((line, index) => (line === 'GENERATED:' ? [index] : []));
  if (starts.length !== 1) return null;
  const end = lines.findIndex((line, index) => index > starts[0] && line === 'END GENERATED');
  if (end < 0) return null;
  const entries = new Map<string, string>();
  let cursor = starts[0] + 1;
  while (cursor < end) {
    if (lines[cursor] === '') {
      cursor += 1;
      continue;
    }
    const path = /^path: ([^\s]+)$/.exec(lines[cursor] ?? '');
    const command = /^command: (.*)$/.exec(lines[cursor + 1] ?? '');
    if (!path || !command) return null;
    if (!canonicalPath(path[1]) || !commandOk(command[1]) || entries.has(path[1])) return null;
    entries.set(path[1], command[1]);
    cursor += 2;
    if (cursor < end && lines[cursor] !== '') return null;
    if (cursor < end && lines[cursor] === '') cursor += 1;
  }
  return entries.size > 0 ? entries : null;
}

function integerIn(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max;
}

function parseReceiptObject(value: unknown): Receipt | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (!exactKeys(record, TOP_KEYS)) return null;
  if (record.schema !== RECEIPT_SCHEMA) return null;
  if (typeof record.owner !== 'string' || !NAME_RE.test(record.owner)) return null;
  if (typeof record.repo !== 'string' || !NAME_RE.test(record.repo)) return null;
  if (!integerIn(record.pr, 1, 1_000_000_000)) return null;
  if (typeof record.head !== 'string' || !SHA1_RE.test(record.head)) return null;
  if (typeof record.base !== 'string' || !SHA1_RE.test(record.base)) return null;
  if (!Array.isArray(record.files) || record.files.length < 1 || record.files.length > 100) {
    return null;
  }
  const files: ReceiptFile[] = [];
  for (const item of record.files) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
    const file = item as Record<string, unknown>;
    if (!exactKeys(file, FILE_KEYS)) return null;
    if (typeof file.path !== 'string' || !canonicalPath(file.path)) return null;
    if (typeof file.command !== 'string' || !commandOk(file.command)) return null;
    if (typeof file.blob !== 'string' || !SHA1_RE.test(file.blob)) return null;
    if (!integerIn(file.bytes, 0, 32_000_000)) return null;
    if (typeof file.sha256 !== 'string' || !SHA256_RE.test(file.sha256)) return null;
    if (files.some(existing => existing.path === file.path)) return null;
    files.push({
      path: file.path,
      command: file.command,
      blob: file.blob,
      bytes: file.bytes,
      sha256: file.sha256,
    });
  }
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return {
    schema: RECEIPT_SCHEMA,
    owner: record.owner,
    repo: record.repo,
    pr: record.pr,
    head: record.head,
    base: record.base,
    files,
  };
}

function fencePayload(body: string): string | null {
  const lines = linesOf(body);
  const opens = lines.flatMap((line, index) => (line === FENCE_OPEN ? [index] : []));
  if (opens.length !== 1) return null;
  let close = -1;
  for (let index = opens[0] + 1; index < lines.length; index += 1) {
    if (lines[index] === '```') {
      close = index;
      break;
    }
  }
  if (close < 0 || close === opens[0] + 1) return null;
  if (lines.slice(close + 1).some(line => line === FENCE_OPEN || line === '```')) return null;
  return lines.slice(opens[0] + 1, close).join('\n');
}

/**
 * One parse of the single fenced receipt. The payload must be one line and
 * byte-for-byte the canonical JSON. Pretty-printing, key reordering and a
 * second fence are refused. The digest is the hash of that exact payload.
 */
function readFencedReceipt(
  reviewBody: string | null | undefined
): { payload: string; receipt: Receipt } | null {
  if (typeof reviewBody !== 'string') return null;
  const payload = fencePayload(reviewBody);
  if (payload === null || payload.includes('\n') || payload.includes('\r')) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(payload);
  } catch {
    return null;
  }
  const receipt = parseReceiptObject(parsed);
  if (!receipt || canonicalize(receipt) !== payload) return null;
  return { payload, receipt };
}

/** SHA-256 of the exact fenced payload, or null when the body is not one. */
export function generatedFixtureReceiptDigest(
  reviewBody: string | null | undefined
): string | null {
  const parsed = readFencedReceipt(reviewBody);
  return parsed ? sha256Hex(parsed.payload) : null;
}

function statusOf(error: unknown): number | undefined {
  if (!error || typeof error !== 'object') return undefined;
  const candidate = error as { status?: unknown; response?: { status?: unknown } };
  if (typeof candidate.status === 'number') return candidate.status;
  if (typeof candidate.response?.status === 'number') return candidate.response.status;
  return undefined;
}

function httpError(error: unknown): boolean {
  return statusOf(error) !== undefined;
}

function authoredPath(path: string): boolean {
  const base = path.slice(path.lastIndexOf('/') + 1);
  if (base.includes('.test.') || base.includes('.spec.')) return true;
  if (path.startsWith('scripts/') || path.includes('/scripts/')) return true;
  const dot = base.lastIndexOf('.');
  if (dot < 0) return false;
  return AUTHORED_EXT.has(base.slice(dot + 1));
}

function approvedDataPaths(paths: readonly string[]): boolean {
  if (paths.length < 1 || paths.length > 100) return false;
  const seen = new Set<string>();
  for (const path of paths) {
    if (!canonicalPath(path) || authoredPath(path) || seen.has(path)) return false;
    seen.add(path);
  }
  return true;
}

function indexIds(block: string): { oldId: string; newId: string } | null {
  const lines = block.split('\n').filter(line => line.startsWith('index '));
  if (lines.length !== 1) return null;
  const match = /^index ([0-9a-f]{7,40})\.\.([0-9a-f]{7,40})(?: 100644)?$/.exec(lines[0]);
  if (!match) return null;
  return { oldId: match[1], newId: match[2] };
}

function identifies(token: string, sha: string): boolean {
  return sha.startsWith(token);
}

function absentBlob(token: string): boolean {
  return /^0+$/.test(token);
}

function blockPaths(block: string): { a: string; b: string } | null {
  const match = /^diff --git a\/([^\s"]+) b\/([^\s"]+)\n/.exec(block);
  if (!match) return null;
  return { a: match[1], b: match[2] };
}

function refusesMode(block: string, added: boolean): boolean {
  const modes = block
    .split('\n')
    .filter(line => /^(old|new|new file|deleted file) mode /.test(line));
  if (modes.some(line => line.startsWith('deleted file mode ') || line.startsWith('old mode '))) {
    return true;
  }
  if (modes.some(line => line.startsWith('new mode '))) return true;
  const created = modes.filter(line => line.startsWith('new file mode '));
  if (added) return created.length !== 1 || created[0] !== 'new file mode 100644';
  if (created.length > 0) return true;
  const index = block.split('\n').find(line => line.startsWith('index '));
  return !!index && / [0-7]{6}$/.test(index) && !index.endsWith(' 100644');
}

function hasRenameOrCopy(block: string): boolean {
  return (
    block.includes('\nrename from ') ||
    block.includes('\nrename to ') ||
    block.includes('\ncopy from ') ||
    block.includes('\ncopy to ')
  );
}

function summarize(block: string, path: string, bytes: number, digest: string): string | null {
  const lines = block.split('\n');
  const plus = lines.findIndex(line => line === `+++ b/${path}`);
  if (plus < 0) return null;
  if (lines.slice(plus + 1).some(line => line.startsWith('+++ '))) return null;
  const header = lines.slice(0, plus + 1).join('\n');
  return (
    `${header}\n[generated fixture summary]\n` +
    `path: ${path}\nraw_bytes: ${String(bytes)}\nsha256: ${digest}\n`
  );
}

function pinMatches(pin: GeneratedFixtureReceiptPin, input: GeneratedFixtureDiffInput): boolean {
  return (
    pin.owner === input.owner &&
    pin.repo === input.repo &&
    pin.prNumber === input.prNumber &&
    pin.headSha === input.headSha &&
    pin.baseSha === input.baseSha &&
    Number.isInteger(pin.reviewId) &&
    pin.reviewId > 0 &&
    Number.isInteger(pin.reviewerId) &&
    pin.reviewerId > 0 &&
    pin.reviewerId !== OVERSEER_USER_ID &&
    SUBMITTED.has(pin.state) &&
    Array.isArray(pin.paths) &&
    approvedDataPaths(pin.paths) &&
    SHA1_RE.test(pin.headSha) &&
    SHA1_RE.test(pin.baseSha) &&
    SHA256_RE.test(pin.receiptSha256)
  );
}

function selfApproval(review: GeneratedFixtureReview): boolean {
  if (review.userId === OVERSEER_USER_ID) return true;
  if ((review.userLogin ?? '').toLowerCase() === OVERSEER_LOGIN) return true;
  if (review.appId === PROMOTION_APP_ID || review.appId === GITHUB_ACTIONS_APP_ID) return true;
  return false;
}

async function proveFile(
  read: ProofRead,
  block: string,
  path: string,
  file: ReceiptFile,
  before: Entry | undefined,
  after: Entry | undefined
): Promise<{ bytes: number; sha256: string } | null> {
  if (!block.startsWith(`diff --git a/${path} b/${path}\n`)) return null;
  if (hasRenameOrCopy(block)) return null;
  if (authoredPath(path) || !after) return null;
  if (after.mode !== REGULAR_FILE_MODE || after.sha !== file.blob) return null;
  const index = indexIds(block);
  if (!index || !identifies(index.newId, after.sha)) return null;
  let priorSha: string | null = null;
  if (before === undefined) {
    if (!absentBlob(index.oldId)) return null;
  } else if (
    before.mode !== REGULAR_FILE_MODE ||
    !identifies(index.oldId, before.sha) ||
    absentBlob(index.oldId)
  ) {
    return null;
  } else {
    priorSha = before.sha;
  }
  const added = priorSha === null;
  if (refusesMode(block, added)) return null;
  if (added && !block.includes('\n--- /dev/null\n')) return null;
  if (!added && !block.includes(`\n--- a/${path}\n`)) return null;
  const beforeBytes: Buffer = priorSha === null ? Buffer.alloc(0) : await blob(read, priorSha);
  const afterBytes = await blob(read, after.sha);
  const digest = createHash('sha256').update(afterBytes).digest('hex');
  if (afterBytes.length !== file.bytes || digest !== file.sha256) return null;
  // Reuse the bundle proof's hunk applicator. A binary or incomplete hunk fails closed.
  if (!reconcilesText(block, beforeBytes, afterBytes)) return null;
  return { bytes: afterBytes.length, sha256: digest };
}

/**
 * Replace proved generated-fixture hunks with a short summary. Any missing,
 * stale, conflicting or unreconciled evidence leaves the original diff intact
 * for that path. Rate limits propagate; every other read failure keeps the
 * full diff.
 */
export async function applyGeneratedFixtureDiff(
  input: GeneratedFixtureDiffInput
): Promise<{ diff: string; admitted: readonly AdmittedGeneratedFixture[] }> {
  const unchanged = { diff: input.diff, admitted: [] as readonly AdmittedGeneratedFixture[] };
  try {
    const declarations = parseGeneratedDeclarations(input.body);
    if (!declarations) return unchanged;
    const matched = input.pins.filter(pin => pinMatches(pin, input));
    if (matched.length !== 1) return unchanged;
    const pin = matched[0];
    const reviews = input.reviews.filter(review => review.id === pin.reviewId);
    if (reviews.length !== 1) return unchanged;
    const review = reviews[0];
    if (review.state !== pin.state || !SUBMITTED.has(review.state)) return unchanged;
    if (!Number.isInteger(review.userId) || review.userId !== pin.reviewerId) return unchanged;
    if (review.commitId !== input.headSha || selfApproval(review)) return unchanged;
    const fenced = readFencedReceipt(review.body);
    if (!fenced || sha256Hex(fenced.payload) !== pin.receiptSha256) return unchanged;
    const receipt = fenced.receipt;
    if (
      receipt.owner !== input.owner ||
      receipt.repo !== input.repo ||
      receipt.pr !== input.prNumber ||
      receipt.head !== input.headSha ||
      receipt.base !== input.baseSha
    ) {
      return unchanged;
    }
    const approved = new Set(pin.paths);
    const wanted = new Map<string, ReceiptFile>();
    for (const file of receipt.files) {
      if (!approved.has(file.path) || authoredPath(file.path)) continue;
      if (declarations.get(file.path) === file.command) wanted.set(file.path, file);
    }
    if (wanted.size === 0 || !input.diff.startsWith('diff --git ')) return unchanged;
    const comparison = await input.read('GET /repos/{owner}/{repo}/compare/{basehead}', {
      basehead: `${input.baseSha}...${input.headSha}`,
    });
    const mergeRecord =
      comparison && typeof comparison === 'object'
        ? (comparison as { merge_base_commit?: { sha?: unknown } }).merge_base_commit
        : undefined;
    const mergeBase = mergeRecord?.sha;
    if (typeof mergeBase !== 'string' || !SHA1_RE.test(mergeBase)) return unchanged;
    const [beforeTree, headTree] = await Promise.all([
      tree(input.read, mergeBase),
      tree(input.read, input.headSha),
    ]);
    const blocks = input.diff.split(/(?=^diff --git )/m);
    const admitted: AdmittedGeneratedFixture[] = [];
    const next: string[] = [];
    for (const block of blocks) {
      const identity = blockPaths(block);
      const file = identity && identity.a === identity.b ? wanted.get(identity.b) : undefined;
      const occurrences = identity
        ? blocks.filter(candidate => {
            const parsed = blockPaths(candidate);
            return parsed?.a === identity.b || parsed?.b === identity.b;
          }).length
        : 0;
      if (!file || !identity || identity.a !== identity.b || occurrences !== 1) {
        next.push(block);
        continue;
      }
      let proved: { bytes: number; sha256: string } | null = null;
      try {
        proved = await proveFile(
          input.read,
          block,
          identity.b,
          file,
          beforeTree.entries.get(identity.b),
          headTree.entries.get(identity.b)
        );
      } catch (error) {
        if (classifyRateLimitError(error)) throw error;
        if (httpError(error) && statusOf(error) !== 404) throw error;
        proved = null;
      }
      if (!proved) {
        next.push(block);
        continue;
      }
      const replacement = summarize(block, identity.b, proved.bytes, proved.sha256);
      if (!replacement) {
        next.push(block);
        continue;
      }
      admitted.push({ path: identity.b, bytes: proved.bytes, sha256: proved.sha256 });
      next.push(replacement);
    }
    return { diff: next.join(''), admitted };
  } catch (error) {
    if (classifyRateLimitError(error)) throw error;
    return unchanged;
  }
}
