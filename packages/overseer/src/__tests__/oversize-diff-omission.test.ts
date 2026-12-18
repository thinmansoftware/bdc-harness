import { afterEach, describe, expect, test } from 'bun:test';
import {
  buildReviewPrompt,
  evaluatePullRequest,
  MAX_REVIEW_PROMPT_BYTES,
  partitionChecksByRequired,
  type PrReviewDeps,
  type PrReviewInput,
} from '../pr-review-evaluator';
import {
  omitOversizeFiles,
  omittableKind,
  omittedFilesSummary,
  type DiffFileMeta,
} from '../oversize-diff-omission';

// bdc-xo #6357: an over-cap prompt leaves out the largest data (and, when allowed, test) files,
// names each with its head blob sha, and still reaches a determinate verdict.

const HEAD = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const FIXTURE_BLOB = 'b4bc0ad1b4bc0ad1b4bc0ad1b4bc0ad1b4bc0ad1';
const SOURCE_BLOB = 'cccccccccccccccccccccccccccccccccccccccc';
const TEST_BLOB = 'dddddddddddddddddddddddddddddddddddddddd';
const FIXTURE = 'src/test/fixtures/ceParserGolden.936eeabf.json';
const SOURCE = 'src/lib/parser.ts';
const TEST_FILE = 'src/lib/parser.test.ts';
const checks = [{ name: 'test', status: 'completed', conclusion: 'success' }];
const input: PrReviewInput = {
  owner: 'thinmansoftware',
  repo: 'lspro-react',
  pr_number: 977,
  head_sha: HEAD,
};

/** A 10-line source change whose text must reach the judge. */
const SOURCE_PATCH = Array.from({ length: 10 }, (_, i) => `+export const marker${i} = ${i};`)
  .join('\n')
  .replace(/^/, '@@ -0,0 +1,10 @@\n');
/** One single-line generated fixture hunk of about `bytes`. */
function fixturePatch(bytes: number): string {
  return `@@ -0,0 +1 @@\n+${'{"golden":"FIXTURE_CONTENT"},'.repeat(Math.ceil(bytes / 29))}`;
}

function files(fixtureBytes: number, extra: DiffFileMeta[] = []): DiffFileMeta[] {
  return [
    {
      filename: FIXTURE,
      patch: fixturePatch(fixtureBytes),
      status: 'added',
      sha: FIXTURE_BLOB,
      additions: 1,
      deletions: 0,
    },
    {
      filename: SOURCE,
      patch: SOURCE_PATCH,
      status: 'modified',
      sha: SOURCE_BLOB,
      additions: 10,
      deletions: 0,
    },
    ...extra,
  ];
}

/** The per-file form the evidence fetcher builds from the compare API. */
function perFileDiff(list: DiffFileMeta[]): string {
  return list.map(file => `--- ${file.filename}\n${file.patch}`).join('\n');
}

/** The full `git diff` form the evidence fetcher uses when a patch is missing. */
function gitDiff(list: DiffFileMeta[]): string {
  return list
    .map(
      file =>
        `diff --git a/${file.filename} b/${file.filename}\nindex 0000000..1111111 100644\n--- a/${file.filename}\n+++ b/${file.filename}\n${file.patch}\n`
    )
    .join('');
}

function verdict(extra: Record<string, unknown> = {}): string {
  return JSON.stringify({ verdict: 'APPROVE', findings: [], reviewed_head_sha: HEAD, ...extra });
}

function deps(
  evidence: { diff: string; files?: DiffFileMeta[] },
  seen: string[],
  stdout = verdict()
): PrReviewDeps {
  return {
    reviewer: { provider: 'test-provider', model: 'review-model' },
    fetchEvidence: async () => ({ ...evidence, checks }),
    fetchAcceptanceCriteria: async () => null,
    invokeModel: async (_binary, prompt) => {
      seen.push(prompt);
      return { exitCode: 0, timedOut: false, stdout };
    },
    ladder: ['review-model'],
  };
}

afterEach(() => {
  delete process.env.OVERSEER_OMIT_TESTS_OVER_CAP;
});

describe('#6357 omittableKind', () => {
  test('data, test and always-reviewed paths', () => {
    expect(omittableKind(FIXTURE)).toBe('data');
    expect(omittableKind('tests/fixtures/clz-absolute-batch-2026-06-12.xml')).toBe('data');
    expect(omittableKind('packages/workflows/src/defaults/bundled-defaults.generated.ts')).toBe(
      'data'
    );
    expect(omittableKind('src/data/catalog.CSV')).toBe('data');
    expect(omittableKind(TEST_FILE)).toBe('test');
    expect(omittableKind('src/__tests__/a.ts')).toBe('test');
    expect(omittableKind(SOURCE)).toBeNull();
    expect(omittableKind('src/test/fixtures/helper.ts')).toBe('test');
    expect(omittableKind('src/fixtures/loader.ts')).toBeNull();
    expect(omittableKind('.github/workflows/ci.yml')).toBeNull();
    expect(omittableKind('.github/data.json')).toBeNull();
    expect(omittableKind('package.json')).toBeNull();
    expect(omittableKind('apps/web/tsconfig.json')).toBeNull();
    expect(omittableKind('migrations/001.sql')).toBeNull();
    expect(omittableKind('.archon/workflows/lane.yaml')).toBeNull();
  });
});

describe('#6357 over-cap prompt leaves out the generated fixture', () => {
  for (const [form, build] of [
    ['per-file', perFileDiff],
    ['git diff', gitDiff],
  ] as const) {
    test(`${form}: 1 MB+ single-line fixture plus a 10-line source change gives a determinate verdict`, async () => {
      const list = files(1_100_000);
      const seen: string[] = [];
      const result = await evaluatePullRequest(
        input,
        deps({ diff: build(list), files: list }, seen, verdict({ review_coverage: 'exhaustive' }))
      );
      expect(seen).toHaveLength(1);
      const prompt = seen[0];
      expect(Buffer.byteLength(prompt, 'utf8')).toBeLessThanOrEqual(MAX_REVIEW_PROMPT_BYTES);
      expect(prompt).not.toContain('FIXTURE_CONTENT');
      expect(prompt).toContain('+export const marker9 = 9;');
      expect(prompt).toContain(`- ${FIXTURE} (data, head blob ${FIXTURE_BLOB},`);
      expect(prompt).toContain(`head blob ${FIXTURE_BLOB}]`);
      expect(result.verdict).toBe('APPROVE');
      expect(result.error).toBeUndefined();
      // The model said exhaustive; a review that left a file out is partial.
      expect(result.review_coverage).toBe('partial');
      expect(result.coverage_note).toContain('1 file(s) left out to fit the prompt cap');
      expect(result.omitted_files).toEqual([
        expect.objectContaining({
          path: FIXTURE,
          kind: 'data',
          blobSha: FIXTURE_BLOB,
          status: 'added',
        }),
      ]);
      const body = omittedFilesSummary(result.omitted_files);
      expect(body).toContain('Excluded from review');
      expect(body).toContain(`\`${FIXTURE}\` data, blob \`${FIXTURE_BLOB}\``);
    });
  }

  test('a prompt under the cap is untouched and lists nothing', async () => {
    const list = files(10_000);
    const diff = perFileDiff(list);
    const seen: string[] = [];
    const result = await evaluatePullRequest(input, deps({ diff, files: list }, seen));
    expect(seen[0]).toBe(
      buildReviewPrompt({
        request: input,
        diff,
        checkPartition: partitionChecksByRequired(checks),
        acceptanceCriteria: null,
      })
    );
    expect(result.omitted_files).toBeUndefined();
    expect(omittedFilesSummary(result.omitted_files)).toBe('');
  });

  test('only as many files as needed are left out, largest first', () => {
    const second: DiffFileMeta = {
      filename: 'src/test/fixtures/small.json',
      patch: fixturePatch(50_000),
      status: 'added',
      sha: 'eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee',
    };
    const list = files(1_100_000, [second]);
    const out = omitOversizeFiles({
      diff: perFileDiff(list),
      files: list,
      budgetBytes: 900_000,
      allowTests: false,
    });
    expect(out?.omitted.map(entry => entry.path)).toEqual([FIXTURE]);
    expect(out?.diff).toContain('src/test/fixtures/small.json\n@@');
  });
});

describe('#6357 what is never left out', () => {
  test('source alone over the cap is still prompt_too_large and the model is not called', async () => {
    const big: DiffFileMeta = {
      filename: 'src/lib/huge.ts',
      patch: `@@ -0,0 +1 @@\n+${'x'.repeat(1_100_000)}`,
      status: 'added',
      sha: SOURCE_BLOB,
    };
    const seen: string[] = [];
    const result = await evaluatePullRequest(
      input,
      deps({ diff: perFileDiff([big]), files: [big] }, seen)
    );
    expect(seen).toHaveLength(0);
    expect(result.verdict).toBe('INDETERMINATE');
    expect(result.error).toMatch(/^prompt_too_large:bytes=\d+:cap=1048576$/);
    expect(result.omitted_files).toBeUndefined();
  });

  test('test files stay in unless OVERSEER_OMIT_TESTS_OVER_CAP=1', async () => {
    const bigTest: DiffFileMeta = {
      filename: TEST_FILE,
      patch: `@@ -0,0 +1 @@\n+${'t'.repeat(1_100_000)}`,
      status: 'added',
      sha: TEST_BLOB,
    };
    const list = [bigTest];
    const seen: string[] = [];
    const off = await evaluatePullRequest(
      input,
      deps({ diff: perFileDiff(list), files: list }, seen)
    );
    expect(off.error).toMatch(/^prompt_too_large:/);
    expect(seen).toHaveLength(0);

    process.env.OVERSEER_OMIT_TESTS_OVER_CAP = '1';
    const on = await evaluatePullRequest(
      input,
      deps({ diff: perFileDiff(list), files: list }, seen)
    );
    expect(on.verdict).toBe('APPROVE');
    expect(on.omitted_files).toEqual([
      expect.objectContaining({ path: TEST_FILE, kind: 'test', blobSha: TEST_BLOB }),
    ]);
  });

  test('a diff that cannot be split exactly is left whole (prompt_too_large)', async () => {
    const list = files(1_100_000);
    const seen: string[] = [];
    // The file list no longer matches the diff text (as after another transform).
    const result = await evaluatePullRequest(
      input,
      deps({ diff: perFileDiff(list) + '\n--- extra', files: list }, seen)
    );
    expect(seen).toHaveLength(0);
    expect(result.error).toMatch(/^prompt_too_large:/);
  });

  test('no file list means no omission (older evidence sources)', async () => {
    const list = files(1_100_000);
    const seen: string[] = [];
    const result = await evaluatePullRequest(input, deps({ diff: perFileDiff(list) }, seen));
    expect(seen).toHaveLength(0);
    expect(result.error).toMatch(/^prompt_too_large:/);
  });

  test('a removed file is recorded with blob none', () => {
    const removed: DiffFileMeta = {
      filename: 'src/test/fixtures/old.json',
      patch: `@@ -1 +0,0 @@\n-${'r'.repeat(200_000)}`,
      status: 'removed',
      sha: SOURCE_BLOB,
    };
    const out = omitOversizeFiles({
      diff: perFileDiff([removed]),
      files: [removed],
      budgetBytes: 1000,
      allowTests: false,
    });
    expect(out?.omitted[0]).toEqual(
      expect.objectContaining({ blobSha: 'none', status: 'removed' })
    );
  });
});
