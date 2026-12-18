import { describe, expect, test } from 'bun:test';
import { TERMINATION_CLASSES } from '../../packages/overseer/src/reviewer-broker-client';
import {
  bodySha256,
  classifyReview,
  DISMISS_MESSAGE,
  parseArgs,
  withdrawApproved,
  type Approval,
  type ReviewLike,
} from './withdraw-empty-reviews';

const HEAD = 'b2791a52fff93124acb4b3e100ada0a76eae31b8';
const OPTS = {
  identity: 'thinman-overseer[bot]',
  since: '2026-12-14T15:05:00Z',
  owner: 'thinmansoftware',
  repo: 'comicstoreos-provisioner',
  terminationClasses: TERMINATION_CLASSES as readonly string[],
};

const HEADER =
  `Independent review by the Overseer App at head \`${HEAD}\`.\n` +
  'Review depth: CI-only (local tests not run: repository declares no review check plan)';
const INDETERMINATE =
  'The independent review could not reach a determinate verdict. No approval was issued. Reason code: auth_expired.';
const DIAG =
  'Reviewer diagnostic (sanitized):\n' +
  '{"terminationClass":"auth_expired","exitCode":1,"correlationId":"000da2a1-0669-473e-9221-00d31c4fa522"}\n' +
  '{"terminationClass":"unsupported_binary","exitCode":null,"correlationId":"ed7822e9-49a8-4b02-bef3-7cc85c17ca50"}\n' +
  'End reviewer diagnostic.';
/** Real body shape posted on comicstoreos-provisioner#140 (review 6337106677). */
const EMPTY_BODY = `${HEADER}\n\n${INDETERMINATE}\n\n${DIAG}`;
/** Exact coverage paragraph posted on thinmansoftware/bdc-harness#1674 (review 6334137813). */
const HEAD_1674 = '4880534680ac1eb9bcd2bac83f0ac40f2a31f7f9';
const COVERAGE_1674 =
  'Review coverage: excluded only packages/workflows/src/defaults/bundled-defaults.generated.ts; verified deterministic output, raw LF-only. ' +
  'Anchor c9ab17ac48ea45e935e31c556b4e0112e97fb6d8; producer c9ab17ac48ea45e935e31c556b4e0112e97fb6d8; ' +
  'head 4880534680ac1eb9bcd2bac83f0ac40f2a31f7f9; base c9ab17ac48ea45e935e31c556b4e0112e97fb6d8; ' +
  'tested dc6e7d886fdde2c2aa51b906482cbf3badc29353 tree 50385e9cdf9d9ca3c3aa274fcef9fabf94d56daf; ' +
  'bundle f9e8dbd777236dd50108d721378af8bc8f666842 sha256 5c4395b1a9d1fc8aa164e1d6cc34ccd896c0d2ccb5bc37ca1f401879f2e78bd6; ' +
  'runtime sha256 6d5bb405b1d037a2a466b92757de7e47e4369930fa94bd42f8ff44ba49de6c57; ' +
  'archive 8611ba935af886f05a6f38740a15160326c15e5d5d07adef966130b4493607ed; ' +
  'run 49314788780 attempt 1 of 1 suite 133310793684 check/job 151741728946 step 3. ' +
  'Original 12001609 bytes; retained 274888 bytes. ' +
  'Proof: https://github.com/thinmansoftware/bdc-harness/actions/runs/49314788780/job/151741728946. ' +
  'Authored source retained completely.';
const HEADER_1674 =
  `Independent review by the Overseer App at head \`${HEAD_1674}\`.\n` +
  'Review depth: CI-only (local tests not run: repository declares no review check plan)';
const OPTS_1674 = { ...OPTS, repo: 'bdc-harness' };

function body1674(coverage: string): string {
  return `${HEADER_1674}\n\n${coverage}\n\n${INDETERMINATE}\n\n${DIAG}`;
}

function review1674(coverage: string): ReviewLike {
  return review({ id: 6334137813, commit_id: HEAD_1674, body: body1674(coverage) });
}

function review(overrides: Partial<ReviewLike> = {}): ReviewLike {
  return {
    id: 1,
    user: { login: 'thinman-overseer[bot]' },
    state: 'CHANGES_REQUESTED',
    submitted_at: '2026-12-14T18:31:41Z',
    commit_id: HEAD,
    body: EMPTY_BODY,
    ...overrides,
  };
}

describe('classifyReview', () => {
  test('auth_expired empty review matches', () => {
    expect(classifyReview(review(), OPTS)).toEqual({
      match: true,
      reasonCode: 'auth_expired',
      coverageNotice: false,
    });
  });

  test('review with a finding is skipped', () => {
    const body = `${HEADER}\n\nBLOCKING: src/app.ts:12 drops the tenant header.`;
    expect(classifyReview(review({ body }), OPTS)).toEqual({
      match: false,
      reason: 'body_not_indeterminate_or_has_extra_text',
    });
  });

  test('indeterminate sentence followed by a finding paragraph is skipped', () => {
    const body = `${EMPTY_BODY}\n\nFinding: src/app.ts:12 is wrong.`;
    expect(classifyReview(review({ body }), OPTS).match).toBe(false);
  });

  test('APPROVE is skipped', () => {
    expect(classifyReview(review({ state: 'APPROVED' }), OPTS)).toEqual({
      match: false,
      reason: 'state_approved',
    });
  });

  test('review before --since is skipped', () => {
    expect(classifyReview(review({ submitted_at: '2026-12-14T15:04:59Z' }), OPTS)).toEqual({
      match: false,
      reason: 'before_since',
    });
  });

  test('another author is skipped', () => {
    expect(classifyReview(review({ user: { login: 'someone' } }), OPTS)).toEqual({
      match: false,
      reason: 'not_app_author',
    });
  });

  test('real bdc-harness#1674 body matches the pinned notice exactly', () => {
    expect(classifyReview(review1674(COVERAGE_1674), OPTS_1674)).toEqual({
      match: true,
      reasonCode: 'auth_expired',
      coverageNotice: true,
    });
  });

  test("Luna's counter-example: finding before the fixed suffix is skipped", () => {
    const coverage = COVERAGE_1674.replace(
      ' Authored source retained completely.',
      ' Finding: src/app.ts:12 drops tenant header. Authored source retained completely.'
    );
    expect(classifyReview(review1674(coverage), OPTS_1674)).toEqual({
      match: false,
      reason: 'body_coverage_not_bundle_notice',
    });
  });

  test('words inserted after the fixed prefix are skipped', () => {
    const coverage = COVERAGE_1674.replace(
      'raw LF-only. Anchor',
      'raw LF-only. Finding: src/app.ts:12 drops tenant header. Anchor'
    );
    expect(classifyReview(review1674(coverage), OPTS_1674)).toEqual({
      match: false,
      reason: 'body_coverage_not_bundle_notice',
    });
  });

  test('words inserted between the run sentence and the byte counts are skipped', () => {
    const coverage = COVERAGE_1674.replace(
      'step 3. Original',
      'step 3. BLOCKING: tenant header dropped. Original'
    );
    expect(classifyReview(review1674(coverage), OPTS_1674)).toEqual({
      match: false,
      reason: 'body_coverage_not_bundle_notice',
    });
  });

  test('a word in a digest slot is skipped', () => {
    const coverage = COVERAGE_1674.replace(
      'tested dc6e7d886fdde2c2aa51b906482cbf3badc29353',
      'tested finding-src-app-ts-12-drops-tenant'
    );
    expect(classifyReview(review1674(coverage), OPTS_1674).match).toBe(false);
  });

  test('proof URL for another repo or another run is skipped', () => {
    const otherRepo = COVERAGE_1674.replace('thinmansoftware/bdc-harness/', 'evil/bdc-harness/');
    const otherRun = COVERAGE_1674.replace('runs/49314788780/', 'runs/49314788781/');
    expect(classifyReview(review1674(otherRepo), OPTS_1674).match).toBe(false);
    expect(classifyReview(review1674(otherRun), OPTS_1674).match).toBe(false);
  });

  test('anchor differing from base is skipped', () => {
    const coverage = COVERAGE_1674.replace(
      'Anchor c9ab17ac48ea45e935e31c556b4e0112e97fb6d8',
      'Anchor 0000000000000000000000000000000000000000'
    );
    expect(classifyReview(review1674(coverage), OPTS_1674).match).toBe(false);
  });

  test('the real 1674 body on a different repo is skipped', () => {
    expect(classifyReview(review1674(COVERAGE_1674), OPTS).match).toBe(false);
  });

  test('any other coverage text is skipped', () => {
    const body = `${HEADER}\n\nReview coverage: full (finding: x is broken)\n\n${INDETERMINATE}`;
    expect(classifyReview(review({ body }), OPTS)).toEqual({
      match: false,
      reason: 'body_coverage_not_bundle_notice',
    });
  });

  test('head in body differing from commit_id is skipped', () => {
    expect(classifyReview(review({ commit_id: 'f'.repeat(40) }), OPTS)).toEqual({
      match: false,
      reason: 'body_head_differs_from_review_commit_id',
    });
  });

  test('free words in the review depth line are skipped', () => {
    const body = EMPTY_BODY.replace(
      'repository declares no review check plan',
      'finding src/app.ts:12 drops tenant header'
    );
    expect(classifyReview(review({ body }), OPTS)).toEqual({
      match: false,
      reason: 'body_depth_line_unrecognised',
    });
  });

  test('prompt size suffix is not the outage body and is skipped', () => {
    const body = `${HEADER}\n\n${INDETERMINATE} Prompt: 5 UTF-8 bytes; cap: 4.`;
    expect(classifyReview(review({ body }), OPTS).match).toBe(false);
  });

  test("Luna's diagnostic counter-example: a word-shaped correlationId is skipped", () => {
    const body = EMPTY_BODY.replace(
      '000da2a1-0669-473e-9221-00d31c4fa522',
      'finding-src-app-ts-12-drops-tenant-header'
    );
    expect(classifyReview(review({ body }), OPTS)).toEqual({
      match: false,
      reason: 'body_diagnostic_block_unrecognised',
    });
  });

  test('a non-UUID correlationId is skipped', () => {
    const body = EMPTY_BODY.replace('000da2a1-0669-473e-9221-00d31c4fa522', '000da2a1066947');
    expect(classifyReview(review({ body }), OPTS).match).toBe(false);
  });

  test('an uppercase UUID correlationId is skipped', () => {
    const body = EMPTY_BODY.replace(
      '000da2a1-0669-473e-9221-00d31c4fa522',
      '000DA2A1-0669-473E-9221-00D31C4FA522'
    );
    expect(classifyReview(review({ body }), OPTS).match).toBe(false);
  });

  test('an unknown terminationClass is skipped', () => {
    const body = EMPTY_BODY.replace(
      '"terminationClass":"auth_expired"',
      '"terminationClass":"tenant_header_dropped"'
    );
    expect(classifyReview(review({ body }), OPTS)).toEqual({
      match: false,
      reason: 'body_diagnostic_block_unrecognised',
    });
  });

  test('a string exitCode is skipped', () => {
    const body = EMPTY_BODY.replace('"exitCode":1', '"exitCode":"1"');
    expect(classifyReview(review({ body }), OPTS).match).toBe(false);
  });

  test('an extra diagnostic key is skipped', () => {
    const body = EMPTY_BODY.replace('"exitCode":1,', '"exitCode":1,"note":"finding",');
    expect(classifyReview(review({ body }), OPTS).match).toBe(false);
  });

  test('spacing inside a diagnostic line is skipped (byte-exact JSON only)', () => {
    const body = EMPTY_BODY.replace('"exitCode":1', '"exitCode": 1');
    expect(classifyReview(review({ body }), OPTS).match).toBe(false);
  });

  test('a reason code outside TERMINATION_CLASSES is skipped', () => {
    const body = EMPTY_BODY.replace(
      'Reason code: auth_expired.',
      'Reason code: tenant_header_dropped.'
    );
    expect(classifyReview(review({ body }), OPTS)).toEqual({
      match: false,
      reason: 'body_reason_code_not_a_termination_class',
    });
  });

  test('the checkName depth forms are skipped (name is not a closed set)', () => {
    const body = EMPTY_BODY.replace(
      'repository declares no review check plan',
      'tenantheaderdropped exited 1'
    );
    expect(classifyReview(review({ body }), OPTS)).toEqual({
      match: false,
      reason: 'body_depth_line_unrecognised',
    });
  });
});

const TOKEN_SHA = bodySha256(EMPTY_BODY);
const TOKEN = `thinmansoftware/comicstoreos-provisioner#140:6337106677:${TOKEN_SHA}`;

describe('parseArgs', () => {
  test('defaults to dry run from 15:05Z', () => {
    expect(parseArgs([])).toEqual({ mode: 'dry-run', since: '2026-12-14T15:05:00Z' });
  });
  test('refuses --write with --dry-run', () => {
    expect(() => parseArgs(['--write', '--dry-run', `--approve=${TOKEN}`])).toThrow();
  });
  test('dry run refuses a --since earlier than 15:05Z', () => {
    expect(() => parseArgs(['--dry-run', '--since=2026-12-14T15:04:59Z'])).toThrow(/refused/);
  });
  test('dry run accepts a later --since (narrows only)', () => {
    expect(parseArgs(['--dry-run', '--since=2026-12-14T18:00:00Z'])).toEqual({
      mode: 'dry-run',
      since: '2026-12-14T18:00:00Z',
    });
  });
  test('write mode rejects --since, even a later one', () => {
    expect(() =>
      parseArgs(['--write', `--approve=${TOKEN}`, '--since=2026-12-14T18:00:00Z'])
    ).toThrow(/--since is refused in write mode/);
  });
  test('write mode rejects an id with no hash', () => {
    expect(() =>
      parseArgs(['--write', '--approve=thinmansoftware/comicstoreos-provisioner#140:6337106677'])
    ).toThrow(/every id needs its hash/);
  });
  test('write mode needs at least one approval', () => {
    expect(() => parseArgs(['--write'])).toThrow(/needs --approve/);
  });
  test('write mode parses a token list', () => {
    expect(parseArgs(['--write', '--approve', TOKEN])).toEqual({
      mode: 'write',
      approvals: [
        {
          owner: 'thinmansoftware',
          repo: 'comicstoreos-provisioner',
          pr: 140,
          reviewId: 6337106677,
          bodySha256: TOKEN_SHA,
        },
      ],
    });
  });
  test('--approve is refused in dry run', () => {
    expect(() => parseArgs(['--dry-run', `--approve=${TOKEN}`])).toThrow();
  });
});

/** Fake octokit: serves one review by id, records every call, flips state on dismissal. */
function fakeClient(stored: ReviewLike) {
  const calls: { route: string; params: Record<string, unknown> }[] = [];
  let current: ReviewLike = { ...stored };
  return {
    calls,
    client: {
      async request(route: string, params: Record<string, unknown> = {}) {
        calls.push({ route, params });
        if (params.review_id !== current.id) throw Object.assign(new Error('nf'), { status: 404 });
        if (route.startsWith('PUT ')) {
          current = { ...current, state: 'DISMISSED' };
          return { data: current };
        }
        return { data: current };
      },
    },
  };
}

const APPROVAL: Approval = {
  owner: 'thinmansoftware',
  repo: 'comicstoreos-provisioner',
  pr: 140,
  reviewId: 6337106677,
  bodySha256: TOKEN_SHA,
};
const IDENTITY = 'thinman-overseer[bot]';

describe('withdrawApproved (write mode)', () => {
  test('a correct id and hash dismisses with the exact message, then re-reads', async () => {
    const fake = fakeClient(review({ id: 6337106677 }));
    const lines = await withdrawApproved(fake.client, [APPROVAL], IDENTITY);
    expect(lines).toEqual([
      {
        token: 'thinmansoftware/comicstoreos-provisioner#140:6337106677',
        action: 'DISMISSED',
        detail: 'after=DISMISSED',
      },
    ]);
    const put = fake.calls.filter(c => c.route.startsWith('PUT '));
    expect(put).toHaveLength(1);
    expect(put[0]?.params).toEqual({
      owner: 'thinmansoftware',
      repo: 'comicstoreos-provisioner',
      pull_number: 140,
      review_id: 6337106677,
      message: DISMISS_MESSAGE,
      event: 'DISMISS',
    });
    expect(DISMISS_MESSAGE).toBe(
      'withdrawn by the Overseer: judge unavailable, no review was performed'
    );
    expect(fake.calls.map(c => c.route.split(' ')[0])).toEqual(['GET', 'PUT', 'GET']);
  });

  async function expectSkip(stored: ReviewLike, approval: Approval, reason: string) {
    const fake = fakeClient(stored);
    const lines = await withdrawApproved(fake.client, [approval], IDENTITY);
    expect(lines[0]?.action).toBe('SKIP');
    expect(lines[0]?.detail).toBe(reason);
    expect(fake.calls.some(c => c.route.startsWith('PUT '))).toBe(false);
  }

  test('a hash mismatch skips', async () => {
    await expectSkip(
      review({ id: 6337106677, body: `${EMPTY_BODY} ` }),
      APPROVAL,
      'body_sha256_differs_from_frozen_copy'
    );
  });

  test('another author skips', async () => {
    await expectSkip(
      review({ id: 6337106677, user: { login: 'someone' } }),
      APPROVAL,
      'not_app_author'
    );
  });

  test('an APPROVED state skips', async () => {
    await expectSkip(review({ id: 6337106677, state: 'APPROVED' }), APPROVAL, 'state_approved');
  });

  test('a review before 15:05Z skips', async () => {
    await expectSkip(
      review({ id: 6337106677, submitted_at: '2026-12-14T15:04:59Z' }),
      APPROVAL,
      'before_15_05z'
    );
  });

  test('a review that cannot be re-fetched skips', async () => {
    await expectSkip(review({ id: 1 }), APPROVAL, 'refetch_failed status=404');
  });
});
