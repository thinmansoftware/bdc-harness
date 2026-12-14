import { describe, expect, test } from 'bun:test';
import { classifyReview, parseArgs, type ReviewLike } from './withdraw-empty-reviews';

const HEAD = 'b2791a52fff93124acb4b3e100ada0a76eae31b8';
const OPTS = { identity: 'thinman-overseer[bot]', since: '2026-12-14T15:05:00Z' };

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
/** Real coverage paragraph shape from bdc-harness#1674 (review 6334137813). */
const COVERAGE =
  'Review coverage: excluded only packages/workflows/src/defaults/bundled-defaults.generated.ts; verified deterministic output, raw LF-only. ' +
  'Anchor c9ab17ac48ea45e935e31c556b4e0112e97fb6d8; producer c9ab17ac48ea45e935e31c556b4e0112e97fb6d8; run 49314788780 attempt 1 of 1 step 3. ' +
  'Original 12001609 bytes; retained 274888 bytes. Proof: https://github.com/thinmansoftware/bdc-harness/actions/runs/49314788780/job/151741728946. Authored source retained completely.';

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

  test('bundle coverage notice is accepted on purpose and flagged', () => {
    const body = `${HEADER}\n\n${COVERAGE}\n\n${INDETERMINATE}\n\n${DIAG}`;
    expect(classifyReview(review({ body }), OPTS)).toEqual({
      match: true,
      reasonCode: 'auth_expired',
      coverageNotice: true,
    });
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

  test('prompt size suffix is not the outage body and is skipped', () => {
    const body = `${HEADER}\n\n${INDETERMINATE} Prompt: 5 UTF-8 bytes; cap: 4.`;
    expect(classifyReview(review({ body }), OPTS).match).toBe(false);
  });
});

describe('parseArgs', () => {
  test('defaults to dry run', () => {
    expect(parseArgs([])).toEqual({ write: false, since: '2026-12-14T15:05:00Z' });
  });
  test('refuses --write with --dry-run', () => {
    expect(() => parseArgs(['--write', '--dry-run'])).toThrow();
  });
});
