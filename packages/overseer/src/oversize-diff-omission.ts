/**
 * bdc-xo #6357 stage 1: leave the largest DATA files out of an over-cap review prompt, and record
 * exactly what was left out.
 *
 * The Overseer sends the exact-head diff to the judge. A PR that adds one 10 MB generated fixture
 * (lspro-react #977, 2026-12-08 and 2026-12-18) produced a 13.6 MB prompt against the 1 MB cap and
 * ended prompt_too_large with no verdict, so every large promotion PR needed a hand ruling.
 *
 * Rules (acting XO ruling, bdc-xo #6357 comment 7849536057), all fail-safe:
 * - Used only when the full prompt is over the cap; a prompt under the cap is never touched.
 * - Only data files are ever left out. Source and tests are never left out: merge gates read
 *   APPROVED and never the coverage field, and tests are where a deleted or cannot-fail test is
 *   caught. (Stage 2 will split an over-cap source-and-test diff into several passes instead.)
 * - An extension alone never makes a file data. A data file is a non-code file under a fixtures,
 *   snapshots or test-data directory, or a non-code `*.generated.*` file. Config files, anything at
 *   a repository root, and anything under .github, deploy, infra or migration paths always stay.
 * - Only files whose block can be located exactly are eligible. A diff this module cannot split
 *   into per-file blocks with certainty is returned unchanged (the caller then reports
 *   prompt_too_large exactly as before). Largest first, and only as many as needed.
 * - Each left-out block is replaced by one line naming the path, diff bytes, status, +/- lines and
 *   the head blob sha, so the judge and the record both say what was not read.
 */

/** One changed file as the compare API lists it. */
export interface DiffFileMeta {
  filename: string;
  patch?: string;
  status?: string;
  previous_filename?: string;
  /** Head blob sha (40 hex). Absent for a removed file. */
  sha?: string;
  additions?: number;
  deletions?: number;
}

export type OmittedKind = 'data';

export interface OmittedDiffFile {
  path: string;
  kind: OmittedKind;
  /** UTF-8 bytes of the left-out diff block. */
  diffBytes: number;
  status: string;
  /** Head blob sha, or 'none' for a removed file. */
  blobSha: string;
  additions: number | null;
  deletions: number | null;
}

/** Plain data formats. Necessary for data, never sufficient on its own. */
const DATA_EXT = new Set(['json', 'xml', 'csv', 'tsv', 'snap', 'svg', 'txt']);
/** Directories that hold test data, at any depth. */
const DATA_DIR_RE = /(^|\/)(fixtures|__fixtures__|__snapshots__|testdata|test-data)\//;
/** Path segments that are never left out, at any depth: they change what runs or deploys. */
const NEVER_SEGMENTS = new Set([
  '.github',
  '.archon',
  'deploy',
  'deploys',
  'deployment',
  'deployments',
  'infra',
  'infrastructure',
  'migration',
  'migrations',
  'supabase',
  'terraform',
  'k8s',
  'helm',
  'docker',
  'config',
  'configs',
  '.vercel',
]);
/** File names that are configuration, whatever directory they sit in. */
const CONFIG_NAME_RE =
  /(^package(-lock)?\.json$|^vercel\.json$|^netlify\.toml$|^tsconfig|^jsconfig|^composer\.json$|^manifest\.json$|^app\.json$|^firebase\.json$|^renovate\.json$|^turbo\.json$|^nx\.json$|^deno\.jsonc?$|^lerna\.json$|^project\.json$|^angular\.json$|^bun\.lock|lock|config|settings|rc(\.[a-z0-9]+)?$|^docker|^\.)/;

function extensionOf(name: string): string {
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(dot + 1) : '';
}

/**
 * 'data' for a file that may be left out of an over-cap prompt, or null for a file that must
 * always be reviewed. Everything not positively identified as test data or generated data is null.
 */
export function omittableKind(path: string): OmittedKind | null {
  const lower = path.toLowerCase();
  const segments = lower.split('/');
  // A repository-root file is never data.
  if (segments.length < 2) return null;
  if (segments.slice(0, -1).some(segment => NEVER_SEGMENTS.has(segment))) return null;
  const name = segments[segments.length - 1];
  if (CONFIG_NAME_RE.test(name)) return null;
  if (!DATA_EXT.has(extensionOf(name))) return null;
  if (DATA_DIR_RE.test(lower)) return 'data';
  if (/\.generated\.[a-z0-9]+$/.test(name)) return 'data';
  return null;
}

interface Block {
  file: DiffFileMeta;
  /** True for a form-1 block whose text ends with the join newline (every block but the last). */
  joined?: boolean;
  form1?: boolean;
  text: string;
  /** Text placed before the body when the block is replaced (keeps the diff's own header form). */
  header: string;
}

/** The exact per-file blocks of `diff`, or null when they cannot be located with certainty. */
export function splitDiffBlocks(diff: string, files: readonly DiffFileMeta[]): Block[] | null {
  if (files.length === 0) return null;
  // Form 1: the compare API's per-file patches, joined exactly as the evidence fetcher joins them.
  const perFile = files.map(
    file => `--- ${file.filename}\n${file.patch ?? '[binary or patch unavailable]'}`
  );
  if (perFile.join('\n') === diff) {
    return files.map((file, index) => ({
      file,
      text: perFile[index] + (index < files.length - 1 ? '\n' : ''),
      joined: index < files.length - 1,
      form1: true,
      header: `--- ${file.filename}\n`,
    }));
  }
  // Form 2: a full `git diff` body. Each block must name exactly one listed file, in a 1:1 match.
  if (!diff.startsWith('diff --git ')) return null;
  const parts = diff.split(/(?=^diff --git )/m);
  if (parts.length !== files.length) return null;
  const used = new Set<string>();
  const blocks: Block[] = [];
  for (const text of parts) {
    const first = text.split('\n', 1)[0] ?? '';
    const matches = files.filter(
      file => first === `diff --git a/${file.previous_filename ?? file.filename} b/${file.filename}`
    );
    if (matches.length !== 1 || used.has(matches[0].filename)) return null;
    used.add(matches[0].filename);
    blocks.push({ file: matches[0], text, header: `${first}\n` });
  }
  return blocks;
}

function bytes(text: string): number {
  return Buffer.byteLength(text, 'utf8');
}

function placeholder(entry: OmittedDiffFile): string {
  const lines =
    entry.additions === null || entry.deletions === null
      ? ''
      : `, +${entry.additions} -${entry.deletions} lines`;
  return `[left out of this review to fit the prompt cap: ${entry.kind} file, ${entry.diffBytes} diff bytes, ${entry.status}${lines}, head blob ${entry.blobSha}]\n`;
}

/**
 * Leave out the largest eligible files until the diff fits `budgetBytes`. Returns null when the
 * diff cannot be split with certainty or nothing is eligible; otherwise the new diff and the
 * list of left-out files (largest first). The result may still be over budget: the caller keeps
 * its cap check.
 */
export function omitOversizeFiles(input: {
  diff: string;
  files: readonly DiffFileMeta[];
  budgetBytes: number;
}): { diff: string; omitted: OmittedDiffFile[] } | null {
  const blocks = splitDiffBlocks(input.diff, input.files);
  if (!blocks) return null;
  let total = bytes(input.diff);
  if (total <= input.budgetBytes) return null;
  const replaced = new Map<Block, OmittedDiffFile>();
  {
    const kind: OmittedKind = 'data';
    // A rename counts as data only when both its old and new paths are data.
    const candidates = blocks
      .filter(
        block =>
          omittableKind(block.file.filename) === kind &&
          (!block.file.previous_filename || omittableKind(block.file.previous_filename) === kind)
      )
      .map(block => ({ block, size: bytes(block.text) }))
      .sort(
        (a, b) => b.size - a.size || a.block.file.filename.localeCompare(b.block.file.filename)
      );
    for (const { block, size } of candidates) {
      if (total <= input.budgetBytes) break;
      const status = block.file.status ?? 'modified';
      const entry: OmittedDiffFile = {
        path: block.file.filename,
        kind,
        diffBytes: size,
        status,
        blobSha: status === 'removed' || !block.file.sha ? 'none' : block.file.sha,
        additions: typeof block.file.additions === 'number' ? block.file.additions : null,
        deletions: typeof block.file.deletions === 'number' ? block.file.deletions : null,
      };
      const replacement = block.header + placeholder(entry);
      // Never let a replacement grow the diff.
      if (bytes(replacement) >= size) continue;
      replaced.set(block, entry);
      total += bytes(replacement) - size;
    }
  }
  if (replaced.size === 0) return null;
  const diff = blocks
    .map(block => {
      const entry = replaced.get(block);
      if (!entry) return block.text;
      const text = block.header + placeholder(entry);
      // The last form-1 block has no join newline after it.
      return block.form1 && !block.joined ? text.replace(/\n$/, '') : text;
    })
    .join('');
  const omitted = [...replaced.values()].sort((a, b) => b.diffBytes - a.diffBytes);
  return { diff, omitted };
}

/** Lines for the judge prompt, placed before the diff. */
export function omittedFilesNotice(omitted: readonly OmittedDiffFile[]): string {
  return [
    `Left out of this review to fit the prompt cap (bdc-xo #6357): ${omitted.length} test-data or generated data file(s). You did not read them; set review_coverage to "partial" and do not report findings about their content. Every source, test and configuration file is in the diff below.`,
    ...omitted.map(
      entry =>
        `- ${entry.path} (${entry.kind}, head blob ${entry.blobSha}, ${entry.diffBytes} diff bytes)`
    ),
  ].join('\n');
}

/** The review-body section listing what was not read. Built by code, never by the model. */
export function omittedFilesSummary(omitted: readonly OmittedDiffFile[] | undefined): string {
  if (!omitted || omitted.length === 0) return '';
  return [
    '',
    `Excluded from review (bdc-xo #6357, prompt over the cap): ${omitted.length} file(s), not read by the reviewer:`,
    ...omitted.map(
      entry =>
        `- \`${entry.path}\` ${entry.kind}, blob \`${entry.blobSha}\`, ${entry.diffBytes} diff bytes`
    ),
  ].join('\n');
}
