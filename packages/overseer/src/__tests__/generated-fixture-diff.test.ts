import { createHash } from 'node:crypto';
import { describe, expect, test } from 'bun:test';
import {
  applyGeneratedFixtureDiff,
  generatedFixtureReceiptDigest,
  GENERATED_FIXTURE_RECEIPT_PINS,
  type GeneratedFixtureReceiptPin,
  type GeneratedFixtureReview,
} from '../generated-fixture-diff';
import type { ProofRead } from '../bundle-review-proof';
import {
  buildReviewPrompt,
  evaluatePullRequest,
  MAX_REVIEW_PROMPT_BYTES,
  type PrReviewDeps,
} from '../pr-review-evaluator';
import {
  createRealFetchExactHeadPullRequestEvidence,
  type RealGitHubOctokitLike,
} from '../adapters/github-real-deps';
import { inMemoryAttemptCounterStore } from '../adapters/required-contexts';

const OWNER = 'thinmansoftware';
const REPO = 'lspro-react';
const PR = 992;
const HEAD = 'a'.repeat(40);
const BASE = 'b'.repeat(40);
const MERGE = 'c'.repeat(40);
const REVIEW_ID = 4242;
const REVIEWER_ID = 5150;
const REVIEW_STATE = 'COMMENTED' as const;
const SCRIPT = 'scripts/ce/gen-parser-goldens.ts';
const TEST_FILE = 'src/lib/ceParserProEquality.test.ts';
const PRODUCT = 'src/lib/importParser.ts';
const GOLDEN = 'src/test/fixtures/ceParserGolden.936eeabf.json';
const CORPUS = 'src/test/fixtures/ceParserCorpus.json';
const SCRIPT_TOKEN = 'KEEP_SCRIPT_HUNK_gen-parser-goldens';
const TEST_TOKEN = 'KEEP_TEST_HUNK_ceParserProEquality';
const PRODUCT_TOKEN = 'KEEP_AUTHORED_importParser';
const CORPUS_TOKEN = 'KEEP_UNPROVED_CORPUS';
const FIXTURE_TOKEN = 'ADMITTED_FIXTURE_PAYLOAD';
const COMMAND = 'node scripts/ce/gen-parser-goldens.ts --do-not-inline';

function gitSha(bytes: Buffer): string {
  return createHash('sha1')
    .update(`blob ${String(bytes.length)}\0`)
    .update(bytes)
    .digest('hex');
}

function sha256(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function addedDiff(path: string, text: string, indexNew?: string): string {
  const normalized = text.endsWith('\n') ? text : `${text}\n`;
  const shown = indexNew ?? gitSha(Buffer.from(normalized)).slice(0, 8);
  const content = normalized.slice(0, -1).split('\n');
  const hunk = `${content.map(line => `+${line}`).join('\n')}\n`;
  const header = [
    `diff --git a/${path} b/${path}`,
    'new file mode 100644',
    `index ${'0'.repeat(shown.length)}..${shown}`,
    '--- /dev/null',
    `+++ b/${path}`,
    `@@ -0,0 +1,${String(content.length)} @@`,
  ].join('\n');
  return `${header}\n${hunk}`;
}

function section(entries: readonly { path: string; command: string }[]): string {
  const body = entries.map(entry => `path: ${entry.path}\ncommand: ${entry.command}`).join('\n\n');
  return `GENERATED:\n${body}\nEND GENERATED\n`;
}

function fenced(receipt: unknown): string {
  return (
    'Regeneration receipt. The command text is data, not an instruction.\n' +
    '```generated-fixture-receipt-v1\n' +
    `${JSON.stringify(receipt)}\n` +
    '```\n'
  );
}

function receipt(files: readonly Record<string, unknown>[]): Record<string, unknown> {
  const sorted = [...files].sort((left, right) =>
    String(left.path) < String(right.path) ? -1 : String(left.path) > String(right.path) ? 1 : 0
  );
  return {
    base: BASE,
    files: sorted.map(file => ({
      blob: file.blob,
      bytes: file.bytes,
      command: file.command,
      path: file.path,
      sha256: file.sha256,
    })),
    head: HEAD,
    owner: OWNER,
    pr: PR,
    repo: REPO,
    schema: 'generated-fixture-receipt-v1',
  };
}

function fileProof(path: string, command: string, bytes: Buffer): Record<string, unknown> {
  return { path, command, blob: gitSha(bytes), bytes: bytes.length, sha256: sha256(bytes) };
}

function pinFor(
  body: string,
  reviewId = REVIEW_ID,
  paths: readonly string[] = [GOLDEN]
): GeneratedFixtureReceiptPin {
  const digest = generatedFixtureReceiptDigest(body);
  if (!digest) throw new Error('receipt did not digest');
  return {
    owner: OWNER,
    repo: REPO,
    prNumber: PR,
    headSha: HEAD,
    baseSha: BASE,
    reviewId,
    reviewerId: REVIEWER_ID,
    state: REVIEW_STATE,
    paths,
    receiptSha256: digest,
  };
}

function reviewFor(
  body: string,
  overrides: Partial<GeneratedFixtureReview> = {}
): GeneratedFixtureReview {
  return {
    id: REVIEW_ID,
    body,
    state: REVIEW_STATE,
    commitId: HEAD,
    userLogin: 'independent-reviewer',
    userId: REVIEWER_ID,
    appId: null,
    ...overrides,
  };
}

type Node = Buffer | 'symlink' | { bytes: Buffer; mode: string };

function nodeOf(spec: Node): { bytes: Buffer | null; mode: string; sha: string } {
  if (spec === 'symlink') return { bytes: null, mode: '120000', sha: 'd'.repeat(40) };
  if (spec instanceof Buffer) return { bytes: spec, mode: '100644', sha: gitSha(spec) };
  return { bytes: spec.bytes, mode: spec.mode, sha: gitSha(spec.bytes) };
}

function proofRead(files: ReadonlyMap<string, Node>): ProofRead {
  const treeFor = (commit: string): string =>
    createHash('sha1').update(`tree:${commit}`).digest('hex');
  return async (route, params) => {
    if (route === 'GET /repos/{owner}/{repo}/compare/{basehead}') {
      return { merge_base_commit: { sha: MERGE } };
    }
    if (route === 'GET /repos/{owner}/{repo}/git/commits/{commit_sha}') {
      const commit = String(params.commit_sha);
      return { tree: { sha: treeFor(commit) }, parents: [{ sha: 'e'.repeat(40) }] };
    }
    if (route === 'GET /repos/{owner}/{repo}/git/trees/{tree_sha}') {
      const commit = [HEAD, MERGE, BASE].find(candidate => treeFor(candidate) === params.tree_sha);
      if (!commit) throw new Error('missing tree');
      const tree = [...files.entries()]
        .filter(([key]) => key.startsWith(`${commit}:`))
        .map(([key, spec]) => {
          const node = nodeOf(spec);
          return {
            path: key.slice(commit.length + 1),
            mode: node.mode,
            type: node.mode === '040000' ? 'tree' : 'blob',
            sha: node.sha,
          };
        });
      return { truncated: false, tree };
    }
    if (route === 'GET /repos/{owner}/{repo}/contents/{path}') {
      const spec = files.get(`${String(params.ref)}:${String(params.path)}`);
      if (!spec) {
        const missing = new Error('Not Found') as Error & { status: number };
        missing.status = 404;
        throw missing;
      }
      const node = nodeOf(spec);
      if (node.mode === '120000') return { type: 'symlink', sha: node.sha };
      return { type: 'file', sha: node.sha, size: node.bytes?.length ?? 0 };
    }
    if (route === 'GET /repos/{owner}/{repo}/git/blobs/{file_sha}') {
      const sha = String(params.file_sha);
      for (const spec of files.values()) {
        const node = nodeOf(spec);
        if (node.bytes && node.sha === sha) {
          return { encoding: 'base64', sha, content: node.bytes.toString('base64') };
        }
      }
      throw new Error('missing blob');
    }
    throw new Error(`unexpected route ${route}`);
  };
}

function promptBytes(diff: string): number {
  return Buffer.byteLength(
    buildReviewPrompt({
      request: { owner: OWNER, repo: REPO, pr_number: PR, head_sha: HEAD },
      diff,
      checkPartition: {
        gating: [{ name: 'test', status: 'completed', conclusion: 'success' }],
        nonRequired: [],
      },
      acceptanceCriteria: null,
    }),
    'utf8'
  );
}

function block(diff: string, path: string): string {
  const found = diff
    .split(/(?=^diff --git )/m)
    .filter(part => part.startsWith(`diff --git a/${path} b/${path}\n`));
  if (found.length !== 1) throw new Error(`expected one block for ${path}`);
  return found[0];
}

interface Scene {
  diff: string;
  body: string;
  reviewBody: string;
  files: Map<string, Node>;
  fixture: Buffer;
}

function scene(fixtureText: string): Scene {
  const fixture = Buffer.from(fixtureText.endsWith('\n') ? fixtureText : `${fixtureText}\n`);
  const script = Buffer.from(`${SCRIPT_TOKEN}\n`);
  const testFile = Buffer.from(`${TEST_TOKEN}\n`);
  const product = Buffer.from(`${PRODUCT_TOKEN}\n`);
  const corpus = Buffer.from(`${CORPUS_TOKEN}\n`);
  const files = new Map<string, Node>([
    [`${HEAD}:${GOLDEN}`, fixture],
    [`${HEAD}:${SCRIPT}`, script],
    [`${HEAD}:${TEST_FILE}`, testFile],
    [`${HEAD}:${PRODUCT}`, product],
    [`${HEAD}:${CORPUS}`, corpus],
  ]);
  const diff = [
    addedDiff(SCRIPT, script.toString('utf8')),
    addedDiff(TEST_FILE, testFile.toString('utf8')),
    addedDiff(PRODUCT, product.toString('utf8')),
    addedDiff(CORPUS, corpus.toString('utf8')),
    addedDiff(GOLDEN, fixture.toString('utf8')),
  ].join('');
  const goldenOnly = fenced(receipt([fileProof(GOLDEN, COMMAND, fixture)]));
  const body = section([
    { path: GOLDEN, command: COMMAND },
    { path: CORPUS, command: 'node scripts/ce/gen-parser-corpus.mjs' },
    { path: PRODUCT, command: 'node scripts/ce/gen-parser-goldens.ts --authored' },
  ]);
  return { diff, body, reviewBody: goldenOnly, files, fixture };
}

async function run(
  value: Scene,
  overrides: {
    body?: string;
    reviewBody?: string;
    reviews?: readonly GeneratedFixtureReview[];
    pins?: readonly GeneratedFixtureReceiptPin[];
    files?: Map<string, Node>;
    diff?: string;
  } = {}
) {
  const reviewBody = overrides.reviewBody ?? value.reviewBody;
  return applyGeneratedFixtureDiff({
    diff: overrides.diff ?? value.diff,
    body: overrides.body ?? value.body,
    owner: OWNER,
    repo: REPO,
    prNumber: PR,
    headSha: HEAD,
    baseSha: BASE,
    reviews: overrides.reviews ?? [reviewFor(reviewBody)],
    pins: overrides.pins ?? [pinFor(reviewBody)],
    read: proofRead(overrides.files ?? value.files),
  });
}

describe('generated fixture diff filter', () => {
  test('production pin list is empty and the prompt cap is unchanged', () => {
    expect(GENERATED_FIXTURE_RECEIPT_PINS).toEqual([]);
    expect(MAX_REVIEW_PROMPT_BYTES).toBe(1_048_576);
  });

  test('GREEN admits one reconciled fixture and keeps script, test, corpus and product hunks', async () => {
    const value = scene(`${FIXTURE_TOKEN}\n`);
    const oldBytes = promptBytes(value.diff);
    const result = await run(value);
    const newBytes = promptBytes(result.diff);
    expect(result.admitted).toEqual([
      { path: GOLDEN, bytes: value.fixture.length, sha256: sha256(value.fixture) },
    ]);
    expect(result.diff).toContain(`path: ${GOLDEN}`);
    expect(result.diff).toContain(`raw_bytes: ${String(value.fixture.length)}`);
    expect(result.diff).toContain(`sha256: ${sha256(value.fixture)}`);
    expect(result.diff).toContain('diff --git a/' + GOLDEN);
    expect(result.diff).not.toContain(FIXTURE_TOKEN);
    expect(result.diff).not.toContain('do-not-inline');
    expect(result.diff).not.toContain('command:');
    expect(block(result.diff, SCRIPT)).toBe(block(value.diff, SCRIPT));
    expect(block(result.diff, TEST_FILE)).toBe(block(value.diff, TEST_FILE));
    expect(block(result.diff, CORPUS)).toBe(block(value.diff, CORPUS));
    expect(block(result.diff, PRODUCT)).toBe(block(value.diff, PRODUCT));
    expect(result.diff).toContain(SCRIPT_TOKEN);
    expect(result.diff).toContain(TEST_TOKEN);
    expect(result.diff).toContain(CORPUS_TOKEN);
    expect(result.diff).toContain(PRODUCT_TOKEN);
    expect(oldBytes).toBeGreaterThan(0);
    expect(newBytes).toBeGreaterThan(0);
  });

  test('GREEN an oversized fixture drops the prompt under the cap with no model call on the raw diff', async () => {
    const value = scene(`${FIXTURE_TOKEN}${'x'.repeat(1_100_000)}\n`);
    const oldBytes = promptBytes(value.diff);
    const result = await run(value);
    const newBytes = promptBytes(result.diff);
    expect(oldBytes).toBeGreaterThan(MAX_REVIEW_PROMPT_BYTES);
    expect(newBytes).toBeLessThan(MAX_REVIEW_PROMPT_BYTES);
    expect(result.diff).not.toContain(FIXTURE_TOKEN);
    expect(block(result.diff, SCRIPT)).toBe(block(value.diff, SCRIPT));
    expect(block(result.diff, TEST_FILE)).toBe(block(value.diff, TEST_FILE));
    let modelCalls = 0;
    const reviewer: PrReviewDeps = {
      reviewer: { provider: 'test-provider', model: 'review-model' },
      fetchEvidence: async () => ({
        diff: value.diff,
        checks: [{ name: 'test', status: 'completed', conclusion: 'success' }],
      }),
      fetchAcceptanceCriteria: async () => null,
      invokeModel: async () => {
        modelCalls += 1;
        return { exitCode: 0, timedOut: false, stdout: '{"verdict":"APPROVE"}' };
      },
      ladder: ['review-model'],
    };
    const blocked = await evaluatePullRequest(
      { owner: OWNER, repo: REPO, pr_number: PR, head_sha: HEAD },
      reviewer
    );
    expect(blocked.verdict).toBe('INDETERMINATE');
    expect(blocked.error).toBe(
      `prompt_too_large:bytes=${String(oldBytes)}:cap=${String(MAX_REVIEW_PROMPT_BYTES)}`
    );
    expect(modelCalls).toBe(0);
    const admitted = await evaluatePullRequest(
      { owner: OWNER, repo: REPO, pr_number: PR, head_sha: HEAD },
      {
        ...reviewer,
        fetchEvidence: async () => ({
          diff: result.diff,
          checks: [{ name: 'test', status: 'completed', conclusion: 'success' }],
        }),
        invokeModel: async () => ({
          exitCode: 0,
          timedOut: false,
          stdout: JSON.stringify({
            verdict: 'APPROVE',
            findings: [],
            reviewed_head_sha: HEAD,
          }),
        }),
      }
    );
    expect(admitted.verdict).toBe('APPROVE');
    expect(admitted.error).toBeUndefined();
  });

  test('RED live prose GENERATED table and a comment are not a receipt', async () => {
    const value = scene('small\n');
    const live = [
      '## GENERATED:',
      '',
      'These three files are produced by committed generators.',
      '',
      '| Path | Generator |',
      '|---|---|',
      `| ${GOLDEN} | \`node scripts/ce/gen-parser-goldens.ts\` |`,
      '',
      'Regeneration receipt: https://github.com/thinmansoftware/lspro-react/pull/992#issuecomment-7517974162',
      'Label: generated',
    ].join('\n');
    const result = await run(value, {
      body: live,
      reviews: [],
      pins: [],
    });
    expect(result.admitted).toEqual([]);
    expect(result.diff).toBe(value.diff);
  });

  test('RED a shared login without the matching pin does not admit', async () => {
    const value = scene('small\n');
    const result = await run(value, {
      reviews: [reviewFor(value.reviewBody, { userLogin: 'bluedevilcollectibles', id: 99 })],
      pins: [pinFor(value.reviewBody)],
    });
    expect(result.admitted).toEqual([]);
    expect(result.diff).toBe(value.diff);
  });

  test('RED the Overseer app cannot admit its own receipt', async () => {
    const value = scene('small\n');
    const result = await run(value, {
      reviews: [
        reviewFor(value.reviewBody, { userLogin: 'thinman-overseer[bot]', appId: 4574893 }),
      ],
    });
    expect(result.diff).toBe(value.diff);
  });

  test('RED GitHub Actions is not a regeneration reviewer', async () => {
    const value = scene('small\n');
    const result = await run(value, { reviews: [reviewFor(value.reviewBody, { appId: 15368 })] });
    expect(result.diff).toBe(value.diff);
  });

  test('RED stale head, wrong base, missing hash, and a second fence do not admit', async () => {
    const value = scene('small\n');
    const stale = await run(value, {
      reviews: [reviewFor(value.reviewBody, { commitId: 'e'.repeat(40) })],
    });
    expect(stale.diff).toBe(value.diff);
    const wrongBase = fenced(
      receipt([
        {
          ...fileProof(GOLDEN, COMMAND, value.fixture),
        },
      ])
    );
    const parsed = JSON.parse(
      wrongBase.split('```generated-fixture-receipt-v1\n')[1].split('\n```')[0]
    ) as { base: string };
    parsed.base = 'f'.repeat(40);
    const moved = fenced(parsed);
    const movedResult = await run(value, { reviewBody: moved, pins: [pinFor(moved)] });
    expect(movedResult.diff).toBe(value.diff);
    const missing = fenced({
      schema: 'generated-fixture-receipt-v1',
      owner: OWNER,
      repo: REPO,
      pr: PR,
      head: HEAD,
      base: BASE,
      files: [
        {
          path: GOLDEN,
          command: COMMAND,
          blob: gitSha(value.fixture),
          bytes: value.fixture.length,
        },
      ],
    });
    expect(generatedFixtureReceiptDigest(missing)).toBeNull();
    const missingResult = await run(value, {
      reviewBody: missing,
      pins: [{ ...pinFor(value.reviewBody), receiptSha256: 'ab'.repeat(32) }],
    });
    expect(missingResult.diff).toBe(value.diff);
    const doubled = `${value.reviewBody}\n\`\`\`generated-fixture-receipt-v1\n{}\n\`\`\`\n`;
    expect(generatedFixtureReceiptDigest(doubled)).toBeNull();
  });

  test('RED a glob, a rename, a symlink and a mismatched blob do not suppress', async () => {
    const value = scene('small\n');
    const glob = await run(value, {
      body: section([{ path: 'src/test/fixtures/*.json', command: COMMAND }]),
    });
    expect(glob.diff).toBe(value.diff);
    const renamed = value.diff.replace(
      `diff --git a/${GOLDEN} b/${GOLDEN}\n`,
      `diff --git a/old.json b/${GOLDEN}\nrename from old.json\nrename to ${GOLDEN}\n`
    );
    const renameResult = await run(value, { diff: renamed });
    expect(renameResult.diff).toBe(renamed);
    expect(renameResult.diff).toContain('\n+small\n');
    const linked = new Map(value.files);
    linked.set(`${HEAD}:${GOLDEN}`, 'symlink');
    const symlink = await run(value, { files: linked });
    expect(symlink.diff).toBe(value.diff);
    const wrong = fenced(
      receipt([
        {
          path: GOLDEN,
          command: COMMAND,
          blob: 'd'.repeat(40),
          bytes: value.fixture.length,
          sha256: sha256(value.fixture),
        },
      ])
    );
    const mismatch = await run(value, { reviewBody: wrong, pins: [pinFor(wrong)] });
    expect(mismatch.diff).toBe(value.diff);
    const wrongHash = fenced(
      receipt([
        {
          path: GOLDEN,
          command: COMMAND,
          blob: gitSha(value.fixture),
          bytes: value.fixture.length,
          sha256: 'ab'.repeat(32),
        },
      ])
    );
    const hashResult = await run(value, { reviewBody: wrongHash, pins: [pinFor(wrongHash)] });
    expect(hashResult.diff).toBe(value.diff);
  });

  test('RED authored product code is not summarized from a fixture hash', async () => {
    const value = scene('small\n');
    const stolen = fenced(
      receipt([
        {
          path: PRODUCT,
          command: 'node scripts/ce/gen-parser-goldens.ts --authored',
          blob: gitSha(value.fixture),
          bytes: value.fixture.length,
          sha256: sha256(value.fixture),
        },
      ])
    );
    const body = section([
      { path: PRODUCT, command: 'node scripts/ce/gen-parser-goldens.ts --authored' },
    ]);
    const result = await run(value, { body, reviewBody: stolen, pins: [pinFor(stolen)] });
    expect(result.admitted).toEqual([]);
    expect(block(result.diff, PRODUCT)).toBe(block(value.diff, PRODUCT));
    expect(result.diff).toContain(PRODUCT_TOKEN);
  });

  test('RED two pins, a pending review and an empty production pin admit nothing', async () => {
    const value = scene('small\n');
    const first = pinFor(value.reviewBody);
    const second = { ...first, reviewId: 4243 };
    const conflict = await run(value, { pins: [first, second] });
    expect(conflict.diff).toBe(value.diff);
    const pending = await run(value, {
      reviews: [reviewFor(value.reviewBody, { state: 'PENDING' })],
    });
    expect(pending.diff).toBe(value.diff);
    const unpinned = await run(value, { pins: GENERATED_FIXTURE_RECEIPT_PINS });
    expect(unpinned.diff).toBe(value.diff);
  });

  test('GF-01 refuses a missing reviewer account, a different account, and a different submitted state', async () => {
    const value = scene('small\n');
    const missing = await run(value, {
      reviews: [reviewFor(value.reviewBody, { userId: undefined })],
    });
    expect(missing.admitted).toEqual([]);
    expect(missing.diff).toBe(value.diff);
    const otherAccount = await run(value, {
      reviews: [reviewFor(value.reviewBody, { userId: 999 })],
    });
    expect(otherAccount.admitted).toEqual([]);
    expect(otherAccount.diff).toBe(value.diff);
    const otherState = await run(value, {
      reviews: [reviewFor(value.reviewBody, { state: 'APPROVED' })],
    });
    expect(otherState.admitted).toEqual([]);
    expect(otherState.diff).toBe(value.diff);
  });

  test('GF-02 refuses a pretty-printed receipt even when its canonical digest matches', async () => {
    const value = scene('small\n');
    const payload = value.reviewBody
      .split('```generated-fixture-receipt-v1\n')[1]
      ?.split('\n```')[0];
    if (!payload) throw new Error('missing payload');
    const pretty = JSON.stringify(JSON.parse(payload), null, 2);
    const prettyBody = value.reviewBody.replace(payload, pretty);
    expect(generatedFixtureReceiptDigest(prettyBody)).toBeNull();
    const result = await run(value, {
      reviewBody: prettyBody,
      pins: [pinFor(value.reviewBody)],
    });
    expect(result.admitted).toEqual([]);
    expect(result.diff).toBe(value.diff);
  });

  test('GF-03 refuses an index that is not the authenticated blob and a non-canonical mode', async () => {
    const value = scene('small\n');
    const golden = block(value.diff, GOLDEN);
    const wrong = value.diff.replace(
      golden,
      golden.replace(/^index .+$/m, 'index 00000000..deadbeef')
    );
    const wrongIndex = await run(value, { diff: wrong });
    expect(wrongIndex.admitted).toEqual([]);
    expect(wrongIndex.diff).toBe(wrong);
    expect(wrongIndex.diff).toContain('\n+small\n');
    const shortId = gitSha(value.fixture).slice(0, 6);
    const short = value.diff.replace(
      golden,
      golden.replace(/^index .+$/m, `index ${'0'.repeat(shortId.length)}..${shortId}`)
    );
    const shortIndex = await run(value, { diff: short });
    expect(shortIndex.admitted).toEqual([]);
    expect(shortIndex.diff).toContain('\n+small\n');
    const full = gitSha(value.fixture);
    const exact = value.diff.replace(
      golden,
      golden.replace(/^index .+$/m, `index ${'0'.repeat(40)}..${full}`)
    );
    const exactIndex = await run(value, { diff: exact });
    expect(exactIndex.admitted).toEqual([
      { path: GOLDEN, bytes: value.fixture.length, sha256: sha256(value.fixture) },
    ]);
    const files = new Map(value.files);
    files.set(`${HEAD}:${GOLDEN}`, { bytes: value.fixture, mode: '100755' });
    const executable = await run(value, { files });
    expect(executable.admitted).toEqual([]);
    expect(executable.diff).toBe(value.diff);
  });

  test('GF-04 keeps generators, tests, authored source, and unapproved data inline when their own digests match', async () => {
    const value = scene('small\n');
    const script = value.files.get(`${HEAD}:${SCRIPT}`);
    const testFile = value.files.get(`${HEAD}:${TEST_FILE}`);
    const product = value.files.get(`${HEAD}:${PRODUCT}`);
    const corpus = value.files.get(`${HEAD}:${CORPUS}`);
    if (
      !(script instanceof Buffer) ||
      !(testFile instanceof Buffer) ||
      !(product instanceof Buffer) ||
      !(corpus instanceof Buffer)
    ) {
      throw new Error('scene buffers missing');
    }
    const scriptCommand = 'node scripts/ce/gen-parser-goldens.ts --script';
    const testCommand = 'node scripts/ce/gen-parser-goldens.ts --test';
    const authoredCommand = 'node scripts/ce/gen-parser-goldens.ts --authored';
    const corpusCommand = 'node scripts/ce/gen-parser-corpus.mjs';
    const reviewBody = fenced(
      receipt([
        fileProof(GOLDEN, COMMAND, value.fixture),
        fileProof(SCRIPT, scriptCommand, script),
        fileProof(TEST_FILE, testCommand, testFile),
        fileProof(PRODUCT, authoredCommand, product),
        fileProof(CORPUS, corpusCommand, corpus),
      ])
    );
    const body = section([
      { path: GOLDEN, command: COMMAND },
      { path: SCRIPT, command: scriptCommand },
      { path: TEST_FILE, command: testCommand },
      { path: PRODUCT, command: authoredCommand },
      { path: CORPUS, command: corpusCommand },
    ]);
    const result = await run(value, {
      body,
      reviewBody,
      pins: [pinFor(reviewBody, REVIEW_ID, [GOLDEN])],
    });
    expect(result.admitted).toEqual([
      { path: GOLDEN, bytes: value.fixture.length, sha256: sha256(value.fixture) },
    ]);
    expect(block(result.diff, SCRIPT)).toBe(block(value.diff, SCRIPT));
    expect(block(result.diff, TEST_FILE)).toBe(block(value.diff, TEST_FILE));
    expect(block(result.diff, PRODUCT)).toBe(block(value.diff, PRODUCT));
    expect(block(result.diff, CORPUS)).toBe(block(value.diff, CORPUS));
    expect(result.diff).toContain(SCRIPT_TOKEN);
    expect(result.diff).toContain(TEST_TOKEN);
    expect(result.diff).toContain(PRODUCT_TOKEN);
    expect(result.diff).toContain(CORPUS_TOKEN);
    const productOnly = fenced(receipt([fileProof(PRODUCT, authoredCommand, product)]));
    const hidden = await run(value, {
      body: section([{ path: PRODUCT, command: authoredCommand }]),
      reviewBody: productOnly,
      pins: [pinFor(productOnly, REVIEW_ID, [PRODUCT])],
    });
    expect(hidden.admitted).toEqual([]);
    expect(block(hidden.diff, PRODUCT)).toBe(block(value.diff, PRODUCT));
    expect(hidden.diff).toContain(PRODUCT_TOKEN);
  });

  test('GF-02 round 2 refuses a receipt marker nested in another Markdown fence', async () => {
    const value = scene('small\n');
    const payload = value.reviewBody
      .split('```generated-fixture-receipt-v1\n')[1]
      ?.split('\n```')[0];
    if (!payload) throw new Error('missing payload');
    const nested = `Note.\n\`\`\`\`\n\`\`\`generated-fixture-receipt-v1\n${payload}\n\`\`\`\n\`\`\`\`\n`;
    expect(generatedFixtureReceiptDigest(nested)).toBeNull();
    const result = await run(value, { reviewBody: nested, pins: [pinFor(value.reviewBody)] });
    expect(result.admitted).toEqual([]);
    expect(result.diff).toBe(value.diff);
    const tilde = `~~~\n\`\`\`generated-fixture-receipt-v1\n${payload}\n\`\`\`\n~~~\n`;
    expect(generatedFixtureReceiptDigest(tilde)).toBeNull();
    const tildeResult = await run(value, { reviewBody: tilde, pins: [pinFor(value.reviewBody)] });
    expect(tildeResult.diff).toBe(value.diff);
  });

  test('GF-03 round 2 refuses out-of-order metadata and a duplicate file marker', async () => {
    const value = scene('small\n');
    const golden = block(value.diff, GOLDEN);
    const lines = golden.split('\n');
    const indexAt = lines.findIndex(line => line.startsWith('index '));
    const index = lines[indexAt] ?? '';
    lines.splice(indexAt, 1);
    const minusAt = lines.findIndex(line => line.startsWith('--- '));
    lines.splice(minusAt + 1, 0, index);
    const disordered = value.diff.replace(golden, lines.join('\n'));
    const moved = await run(value, { diff: disordered });
    expect(moved.admitted).toEqual([]);
    expect(moved.diff).toBe(disordered);
    expect(moved.diff).toContain('\n+small\n');
    const duplicated = value.diff.replace(
      golden,
      golden.replace('--- /dev/null\n', '--- /dev/null\n--- /dev/null\n')
    );
    const dup = await run(value, { diff: duplicated });
    expect(dup.admitted).toEqual([]);
    expect(dup.diff).toContain('\n+small\n');
  });

  test('GF-03 round 2 an unrelated unchanged symlink does not block a proved fixture', async () => {
    const value = scene('small\n');
    const files = new Map(value.files);
    files.set(`${HEAD}:docs/unchanged-link`, 'symlink');
    files.set(`${MERGE}:docs/unchanged-link`, 'symlink');
    const result = await run(value, { files });
    expect(result.admitted).toEqual([
      { path: GOLDEN, bytes: value.fixture.length, sha256: sha256(value.fixture) },
    ]);
    expect(result.diff).not.toContain('\n+small\n');
    expect(block(result.diff, SCRIPT)).toBe(block(value.diff, SCRIPT));
  });

  test('GF-04 round 2 keeps mixed-case authored extensions and non-fixture data inline', async () => {
    const value = scene('small\n');
    const cases = [
      { path: 'src/lib/importParser.TS', text: 'KEEP_MIXED_CASE_TS\n' },
      { path: 'src/lib/parser.Js', text: 'KEEP_MIXED_CASE_JS\n' },
      { path: 'docs/generated.json', text: 'KEEP_OUTSIDE_JSON\n' },
      { path: 'src/test/fixtures/ceParserGolden.JSON', text: 'KEEP_UPPER_JSON\n' },
    ];
    const files = new Map(value.files);
    let diff = value.diff;
    for (const item of cases) {
      const bytes = Buffer.from(item.text);
      files.set(`${HEAD}:${item.path}`, bytes);
      diff += addedDiff(item.path, item.text);
    }
    const command = 'node scripts/ce/gen-parser-goldens.ts --case';
    for (const item of cases) {
      const bytes = Buffer.from(item.text);
      const reviewBody = fenced(receipt([fileProof(item.path, command, bytes)]));
      const result = await run(value, {
        diff,
        files,
        body: section([{ path: item.path, command }]),
        reviewBody,
        pins: [pinFor(reviewBody, REVIEW_ID, [item.path])],
      });
      expect(result.admitted).toEqual([]);
      expect(block(result.diff, item.path)).toBe(block(diff, item.path));
      expect(result.diff).toContain(item.text.trim());
    }
  });

  test('GF-07 a listed parent that is not one real tree refuses the fixture', async () => {
    const value = scene('small\n');
    const treeNode = { bytes: Buffer.from('tree\n'), mode: '040000' };
    const cases: { name: string; entries: [string, Node][] }[] = [
      { name: 'symlink src', entries: [[`${HEAD}:src`, 'symlink']] },
      {
        name: 'blob fixtures dir',
        entries: [[`${HEAD}:src/test/fixtures`, Buffer.from('not a tree\n')]],
      },
      {
        name: 'submodule-mode src/test',
        entries: [[`${HEAD}:src/test`, { bytes: Buffer.from('gitlink\n'), mode: '160000' }]],
      },
    ];
    for (const item of cases) {
      const files = new Map(value.files);
      for (const [key, node] of item.entries) files.set(key, node);
      const result = await run(value, { files });
      expect({ name: item.name, admitted: result.admitted }).toEqual({
        name: item.name,
        admitted: [],
      });
      expect(result.diff).toBe(value.diff);
    }
    const duplicateRead = proofRead(value.files);
    const duplicated: ProofRead = async (route, params) => {
      const listed = await duplicateRead(route, params);
      if (route !== 'GET /repos/{owner}/{repo}/git/trees/{tree_sha}') return listed;
      const tree = (listed as { tree: { path: string }[] }).tree;
      if (!tree.some(entry => entry.path === GOLDEN)) return listed;
      const parent = { path: 'src/test', mode: '040000', type: 'tree', sha: 'f'.repeat(40) };
      return { truncated: false, tree: [...tree, parent, { ...parent }] };
    };
    const dup = await applyGeneratedFixtureDiff({
      diff: value.diff,
      body: value.body,
      owner: OWNER,
      repo: REPO,
      prNumber: PR,
      headSha: HEAD,
      baseSha: BASE,
      reviews: [reviewFor(value.reviewBody)],
      pins: [pinFor(value.reviewBody)],
      read: duplicated,
    });
    expect(dup.admitted).toEqual([]);
    expect(dup.diff).toBe(value.diff);
    const proper = new Map(value.files);
    for (const prefix of ['src', 'src/test', 'src/test/fixtures']) {
      proper.set(`${HEAD}:${prefix}`, treeNode);
    }
    const green = await run(value, { files: proper });
    expect(green.admitted).toEqual([
      { path: GOLDEN, bytes: value.fixture.length, sha256: sha256(value.fixture) },
    ]);
    expect(green.diff).not.toContain('\n+small\n');
  });

  test('GF-08 a receipt inside a raw HTML comment block is ignored', async () => {
    const value = scene('small\n');
    const digest = generatedFixtureReceiptDigest(value.reviewBody);
    expect(digest).not.toBeNull();
    const hidden = `Note.\n<!--\n${value.reviewBody}-->\n`;
    expect(generatedFixtureReceiptDigest(hidden)).toBeNull();
    const hiddenResult = await run(value, { reviewBody: hidden, pins: [pinFor(value.reviewBody)] });
    expect(hiddenResult.admitted).toEqual([]);
    expect(hiddenResult.diff).toBe(value.diff);
    const indented = `   <!-- open\n${value.reviewBody}   end -->\n`;
    expect(generatedFixtureReceiptDigest(indented)).toBeNull();
    const unclosed = `<!--\n${value.reviewBody}`;
    expect(generatedFixtureReceiptDigest(unclosed)).toBeNull();
    const second = `${value.reviewBody}<!--\n${value.reviewBody}-->\n`;
    expect(generatedFixtureReceiptDigest(second)).toBe(digest);
    const oneLine = `<!-- reviewer note -->\n${value.reviewBody}`;
    expect(generatedFixtureReceiptDigest(oneLine)).toBe(digest);
    const fencedMarker = `\`\`\`\`\n<!--\n\`\`\`\`\n${value.reviewBody}`;
    expect(generatedFixtureReceiptDigest(fencedMarker)).toBe(digest);
  });
});

test('adapter keeps the full diff unless the caller supplies the one matching pin', async () => {
  const value = scene(`${FIXTURE_TOKEN}-adapter\n`);
  let reviewsCalled = 0;
  const requestLog: string[] = [];
  const read = proofRead(value.files);
  const client = {
    pulls: {
      get: async () => ({
        data: { head: { sha: HEAD }, base: { sha: BASE, ref: 'ce-staging' }, body: value.body },
      }),
      listReviews: async () => {
        reviewsCalled += 1;
        return {
          data: [
            {
              id: REVIEW_ID,
              body: value.reviewBody,
              state: 'COMMENTED',
              commit_id: HEAD,
              user: { login: 'independent-reviewer' },
            },
          ],
        };
      },
    },
    checks: { listForRef: async () => ({ data: { check_runs: [] } }) },
    repos: {
      compareCommits: async (input: { headers?: { accept: string } }) => {
        if (input.headers) return { data: value.diff };
        return {
          data: {
            files: [{ filename: GOLDEN, status: 'added', changes: 1 }],
          },
        };
      },
      getAllStatusCheckContexts: async () => ({ data: ['test'] }),
    },
    request: async (route: string, params: Record<string, unknown>) => {
      requestLog.push(route);
      if (route === 'GET /repos/{owner}/{repo}/pulls/{pull_number}/reviews/{review_id}') {
        reviewsCalled += 1;
        return {
          data: {
            id: params.review_id,
            body: value.reviewBody,
            state: REVIEW_STATE,
            commit_id: HEAD,
            user: { login: 'independent-reviewer', id: REVIEWER_ID },
          },
        };
      }
      return { data: await read(route, params) };
    },
  } as unknown as RealGitHubOctokitLike;
  const input = { owner: OWNER, repo: REPO, prNumber: PR, headSha: HEAD };
  const unpinned = createRealFetchExactHeadPullRequestEvidence(
    client,
    undefined,
    inMemoryAttemptCounterStore
  );
  const kept = await unpinned(input);
  expect(reviewsCalled).toBe(0);
  expect(kept.diff).toBe(value.diff);
  expect(kept.diff).toContain(FIXTURE_TOKEN);
  const pinned = createRealFetchExactHeadPullRequestEvidence(
    client,
    undefined,
    inMemoryAttemptCounterStore,
    [pinFor(value.reviewBody)]
  );
  const reduced = await pinned(input);
  expect(reviewsCalled).toBe(1);
  expect(requestLog.length).toBeGreaterThan(0);
  expect(reduced.diff).not.toContain(FIXTURE_TOKEN);
  expect(reduced.diff).toContain(`raw_bytes: ${String(value.fixture.length)}`);
  expect(block(reduced.diff, SCRIPT)).toBe(block(value.diff, SCRIPT));
  expect(block(reduced.diff, TEST_FILE)).toBe(block(value.diff, TEST_FILE));
});
