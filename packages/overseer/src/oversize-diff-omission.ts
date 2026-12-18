/**
 * bdc-xo #6357: leave the largest data (and, when allowed, test) files out of an over-cap review
 * prompt, and record exactly what was left out.
 *
 * The Overseer sends the exact-head diff to the judge. A PR that adds one 10 MB generated fixture
 * (lspro-react #977, 2026-12-08 and 2026-12-18) produced a 13.6 MB prompt against the 1 MB cap and
 * ended prompt_too_large with no verdict, so every large promotion PR needed a hand ruling.
 *
 * Rules, all fail-safe:
 * - Used only when the full prompt is over the cap; a prompt under the cap is never touched.
 * - Only files whose block can be located exactly are eligible. A diff this module cannot split
 *   into per-file blocks with certainty is returned unchanged (the caller then reports
 *   prompt_too_large exactly as before).
 * - Source is never left out. Data files go first; test files only when `allowTests` is set.
 *   Largest first, and only as many as needed to fit the budget.
 * - Each left-out block is replaced by one line naming the path, kind, diff bytes, status, +/-
 *   lines and the head blob sha, so the judge and the record both say what was not read.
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

export type OmittedKind = 'data' | 'test';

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

/** Executable or authored code. Never data, whatever directory it sits in. */
const CODE_EXT = new Set([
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
  'bash',
  'ps1',
  'psm1',
  'gs',
  'sql',
  'yml',
  'yaml',
  'html',
  'css',
  'go',
  'rs',
  'rb',
  'java',
  'toml',
]);
/** Plain data formats that may be left out of an over-cap prompt. */
const DATA_EXT = new Set(['json', 'xml', 'csv', 'tsv', 'snap', 'svg', 'txt', 'lock', 'map']);

function extensionOf(path: string): string {
  const name = path.slice(path.lastIndexOf('/') + 1);
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : '';
}

/**
 * The kind of file that may be left out, or null for a file that must always be reviewed.
 * `.github/`, manifests and lockfile-like package metadata stay in: they change what runs.
 */
export function omittableKind(path: string): OmittedKind | null {
  const lower = path.toLowerCase();
  if (lower.startsWith('.github/') || lower.includes('/.github/')) return null;
  const name = lower.slice(lower.lastIndexOf('/') + 1);
  if (name === 'package.json' || name === 'tsconfig.json' || name.startsWith('.')) return null;
  const ext = extensionOf(lower);
  const generated = /\.generated\.[a-z0-9]+$/.test(name);
  const inFixtures = /(^|\/)(fixtures|__fixtures__|__snapshots__)\//.test(lower);
  if (generated && (ext === 'ts' || ext === 'js' || DATA_EXT.has(ext))) return 'data';
  if (inFixtures && !CODE_EXT.has(ext)) return 'data';
  if (DATA_EXT.has(ext)) return 'data';
  if (CODE_EXT.has(ext) && /(^|\/)(__tests__|tests?)\/|\.(test|spec)\.[a-z0-9]+$/.test(lower)) {
    return 'test';
  }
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
  allowTests: boolean;
}): { diff: string; omitted: OmittedDiffFile[] } | null {
  const blocks = splitDiffBlocks(input.diff, input.files);
  if (!blocks) return null;
  let total = bytes(input.diff);
  if (total <= input.budgetBytes) return null;
  const order: OmittedKind[] = input.allowTests ? ['data', 'test'] : ['data'];
  const replaced = new Map<Block, OmittedDiffFile>();
  for (const kind of order) {
    const candidates = blocks
      .filter(block => omittableKind(block.file.filename) === kind)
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
    `Left out of this review to fit the prompt cap (bdc-xo #6357): ${omitted.length} file(s). You did not read them; set review_coverage to "partial" and do not report findings about their content.`,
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
