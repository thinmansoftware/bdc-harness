import { createHash } from 'node:crypto';
import { PROMOTION_APP_ID } from './m09-promotion-reconcile';
import { blob, reconcilesText, type Entry, type ProofRead } from './bundle-review-proof';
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
 * exact generated-data paths. The receipt fence is one top-level Markdown
 * fence. A matching marker nested in another fence is not a receipt. The
 * digest is the exact payload, and that payload must already be the canonical
 * JSON. Eligible data is one lowercase .json file directly under
 * src/test/fixtures/. Authored source, tests and generators stay in the diff
 * even when their own blob and digest match, including mixed-case extensions.
 * Regular-file checks read only those candidate paths, so an unrelated
 * symlink does not block them. The bundle proof inventory is unchanged.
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
const TREE_MODE = '040000';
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

function openingFence(line: string): { char: '`' | '~'; len: number } | null {
  let indent = 0;
  while (indent < line.length && indent < 3 && line[indent] === ' ') indent += 1;
  const body = line.slice(indent);
  const char = body[0];
  if (char !== '`' && char !== '~') return null;
  let len = 0;
  while (len < body.length && body[len] === char) len += 1;
  if (len < 3) return null;
  if (char === '`' && body.slice(len).includes('`')) return null;
  return { char, len };
}

function closingFence(line: string, fence: { char: '`' | '~'; len: number }): boolean {
  let indent = 0;
  while (indent < line.length && indent < 3 && line[indent] === ' ') indent += 1;
  const body = line.slice(indent);
  let len = 0;
  while (len < body.length && body[len] === fence.char) len += 1;
  if (len < fence.len) return false;
  for (let index = len; index < body.length; index += 1) {
    const code = body.charCodeAt(index);
    if (code !== 32 && code !== 9) return false;
  }
  return true;
}

/**
 * CommonMark HTML block type 2: a line that starts (after up to three spaces)
 * with `<!--` opens a block that ends on the first line containing `-->`,
 * which may be the opening line itself. Returns whether the block is still
 * open after this line.
 */
function opensHtmlComment(line: string): boolean {
  let indent = 0;
  while (indent < line.length && indent < 3 && line[indent] === ' ') indent += 1;
  if (!line.startsWith('<!--', indent)) return false;
  return !line.includes('-->', indent);
}

/**
 * The receipt fence counts only when it is not nested in another fence and
 * not inside a raw HTML comment block.
 */
function fencePayload(body: string): string | null {
  const lines = linesOf(body);
  let fence: { char: '`' | '~'; len: number } | null = null;
  let comment = false;
  let receiptAt = -1;
  let receiptClose = -1;
  let receipts = 0;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? '';
    if (comment) {
      if (line.includes('-->')) comment = false;
      continue;
    }
    if (fence) {
      if (receiptAt >= 0 && receiptClose < 0 && line === '```') {
        receiptClose = index;
        fence = null;
      } else if (closingFence(line, fence)) {
        if (receiptAt >= 0 && receiptClose < 0) return null;
        fence = null;
      }
      continue;
    }
    if (line === FENCE_OPEN) {
      receipts += 1;
      receiptAt = index;
      fence = { char: '`', len: 3 };
      continue;
    }
    const opened = openingFence(line);
    if (opened) fence = opened;
    else if (opensHtmlComment(line)) comment = true;
  }
  if (receipts !== 1 || receiptClose <= receiptAt + 1) return null;
  return lines.slice(receiptAt + 1, receiptClose).join('\n');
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
  const lowerBase = base.toLowerCase();
  const lowerPath = path.toLowerCase();
  if (lowerBase.includes('.test.') || lowerBase.includes('.spec.')) return true;
  if (lowerPath.startsWith('scripts/') || lowerPath.includes('/scripts/')) return true;
  const dot = lowerBase.lastIndexOf('.');
  if (dot < 0) return false;
  return AUTHORED_EXT.has(lowerBase.slice(dot + 1));
}

/** One committed generated fixture: a lowercase .json file in src/test/fixtures/. */
function generatedDataPath(path: string): boolean {
  const prefix = 'src/test/fixtures/';
  if (!canonicalPath(path) || authoredPath(path) || !path.startsWith(prefix)) return false;
  const base = path.slice(prefix.length);
  return base.length > '.json'.length && !base.includes('/') && base.endsWith('.json');
}

function approvedDataPaths(paths: readonly string[]): boolean {
  if (paths.length < 1 || paths.length > 100) return false;
  const seen = new Set<string>();
  for (const path of paths) {
    if (!generatedDataPath(path) || seen.has(path)) return false;
    seen.add(path);
  }
  return true;
}

function gitMarker(line: string): boolean {
  return (
    line.startsWith('diff --git ') ||
    line.startsWith('index ') ||
    line.startsWith('new file mode ') ||
    line.startsWith('deleted file mode ') ||
    line.startsWith('old mode ') ||
    line.startsWith('new mode ') ||
    line.startsWith('--- ') ||
    line.startsWith('+++ ') ||
    line.startsWith('rename from ') ||
    line.startsWith('rename to ') ||
    line.startsWith('copy from ') ||
    line.startsWith('copy to ')
  );
}

/** Git metadata is unique and sits, in order, before the first hunk. */
function orderedHeader(
  block: string,
  path: string
): { oldId: string; newId: string; added: boolean } | null {
  const lines = block.split('\n');
  if (lines[0] !== `diff --git a/${path} b/${path}`) return null;
  const hunkAt = lines.findIndex(line => line.startsWith('@@ '));
  if (hunkAt < 0) return null;
  const header = lines.slice(0, hunkAt);
  if (lines.slice(hunkAt).some(gitMarker)) return null;
  if (header.slice(1).some(line => line.startsWith('diff --git '))) return null;
  const indexes = header.filter(line => line.startsWith('index '));
  const minuses = header.filter(line => line.startsWith('--- '));
  const pluses = header.filter(line => line.startsWith('+++ '));
  if (indexes.length !== 1 || minuses.length !== 1 || pluses.length !== 1) return null;
  const indexPos = header.indexOf(indexes[0] ?? '');
  const minusPos = header.indexOf(minuses[0] ?? '');
  const plusPos = header.indexOf(pluses[0] ?? '');
  if (minusPos !== indexPos + 1 || plusPos !== minusPos + 1 || plusPos !== header.length - 1) {
    return null;
  }
  const preface = header.slice(1, indexPos);
  if (preface.length > 1) return null;
  const added = preface.length === 1;
  if (added && preface[0] !== 'new file mode 100644') return null;
  if (minuses[0] !== (added ? '--- /dev/null' : `--- a/${path}`)) return null;
  if (pluses[0] !== `+++ b/${path}`) return null;
  const match = /^index ([0-9a-f]{7,40})\.\.([0-9a-f]{7,40})(?: 100644)?$/.exec(indexes[0] ?? '');
  if (!match?.[1] || !match[2]) return null;
  return { oldId: match[1], newId: match[2], added };
}

function identifies(token: string, sha: string): boolean {
  return sha.startsWith(token);
}

function absentBlob(token: string): boolean {
  return /^0+$/.test(token);
}

type Candidate = Entry | 'absent' | 'rejected';

function listedTree(value: unknown): {
  truncated: boolean;
  items: { path: string; mode: string; type: string; sha: string }[];
} | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as { truncated?: unknown; tree?: unknown };
  if (!Array.isArray(record.tree)) return null;
  const items: { path: string; mode: string; type: string; sha: string }[] = [];
  for (const raw of record.tree) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const item = raw as { path?: unknown; mode?: unknown; type?: unknown; sha?: unknown };
    if (
      typeof item.path !== 'string' ||
      typeof item.mode !== 'string' ||
      typeof item.type !== 'string' ||
      typeof item.sha !== 'string'
    ) {
      return null;
    }
    items.push({ path: item.path, mode: item.mode, type: item.type, sha: item.sha });
  }
  return { truncated: record.truncated === true, items };
}

function classifyCandidate(
  items: readonly { path: string; mode: string; type: string; sha: string }[],
  path: string
): Candidate {
  // Parity with walkCandidate: a listed parent must be exactly one real tree.
  // An absent parent entry stays compatible with blob-only listings.
  const parts = path.split('/');
  for (let depth = 1; depth < parts.length; depth += 1) {
    const prefix = parts.slice(0, depth).join('/');
    const parents = items.filter(item => item.path === prefix);
    if (parents.length > 1) return 'rejected';
    const parent = parents[0];
    if (parent && (parent.type !== 'tree' || parent.mode !== TREE_MODE)) return 'rejected';
  }
  const matches = items.filter(item => item.path === path);
  if (matches.length > 1) return 'rejected';
  const item = matches[0];
  if (!item) return 'absent';
  if (item.type === 'blob' && item.mode === REGULAR_FILE_MODE && SHA1_RE.test(item.sha)) {
    return { mode: item.mode, sha: item.sha };
  }
  return 'rejected';
}

async function walkCandidate(read: ProofRead, root: string, path: string): Promise<Candidate> {
  const parts = path.split('/');
  let sha = root;
  for (let depth = 0; depth < parts.length; depth += 1) {
    const listed = listedTree(
      await read('GET /repos/{owner}/{repo}/git/trees/{tree_sha}', { tree_sha: sha })
    );
    if (!listed || listed.truncated) return 'rejected';
    const name = parts[depth] ?? '';
    const matches = listed.items.filter(item => item.path === name);
    if (matches.length !== 1) return matches.length === 0 ? 'absent' : 'rejected';
    const item = matches[0];
    if (!item) return 'rejected';
    const last = depth === parts.length - 1;
    if (last) return classifyCandidate([item], name);
    if (item.type !== 'tree' || !SHA1_RE.test(item.sha)) return 'rejected';
    sha = item.sha;
  }
  return 'rejected';
}

/** Regular-file proof for the candidate paths only. Other tree entries are ignored. */
async function candidateEntries(
  read: ProofRead,
  commit: string,
  paths: readonly string[]
): Promise<Map<string, Candidate>> {
  const commitValue = await read('GET /repos/{owner}/{repo}/git/commits/{commit_sha}', {
    commit_sha: commit,
  });
  const treeSha =
    commitValue && typeof commitValue === 'object' && !Array.isArray(commitValue)
      ? (commitValue as { tree?: { sha?: unknown } }).tree?.sha
      : undefined;
  if (typeof treeSha !== 'string' || !SHA1_RE.test(treeSha)) throw new Error('invalid_evidence');
  const listed = listedTree(
    await read('GET /repos/{owner}/{repo}/git/trees/{tree_sha}', {
      tree_sha: treeSha,
      recursive: '1',
    })
  );
  const result = new Map<string, Candidate>();
  if (!listed || listed.truncated) {
    for (const path of paths) result.set(path, await walkCandidate(read, treeSha, path));
    return result;
  }
  for (const path of paths) result.set(path, classifyCandidate(listed.items, path));
  return result;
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
  if (!generatedDataPath(path) || !after) return null;
  if (after.mode !== REGULAR_FILE_MODE || after.sha !== file.blob) return null;
  const header = orderedHeader(block, path);
  if (!header || !identifies(header.newId, after.sha)) return null;
  let priorSha: string | null = null;
  if (header.added) {
    if (before !== undefined || !absentBlob(header.oldId)) return null;
  } else if (
    before?.mode !== REGULAR_FILE_MODE ||
    !before ||
    !identifies(header.oldId, before.sha) ||
    absentBlob(header.oldId)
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
      if (!approved.has(file.path) || !generatedDataPath(file.path)) continue;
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
    const wantedPaths = [...wanted.keys()];
    const [beforeEntries, headEntries] = await Promise.all([
      candidateEntries(input.read, mergeBase, wantedPaths),
      candidateEntries(input.read, input.headSha, wantedPaths),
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
        const before = beforeEntries.get(identity.b);
        const after = headEntries.get(identity.b);
        if (before === 'rejected' || after === 'rejected' || after === 'absent' || !after) {
          proved = null;
        } else {
          proved = await proveFile(
            input.read,
            block,
            identity.b,
            file,
            before === 'absent' ? undefined : before,
            after
          );
        }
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
