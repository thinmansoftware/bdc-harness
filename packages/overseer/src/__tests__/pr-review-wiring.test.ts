/**
 * WO-HARNESS-OVERSEER-REVIEW-ROUTE-01 -- route configuration and body
 * contracts. Hermetic: no database, no network.
 *
 * The fail-closed configuration gate is the security-relevant part here. An
 * unconfigured deployment must have NO endpoint rather than an endpoint that
 * accepts unverified input, so these tests pin that behavior.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { buildIndeterminateSummary } from '../pr-review-wiring.ts';
import { evaluatePullRequest } from '../pr-review-evaluator.ts';
import {
  runAndSubmitReview,
  type ReviewExecutionContext,
  type ReviewExecutionProof,
} from '../pr-review-submit.ts';

test('#6357 oversize summary names the cap and bytes without arbitrary error detail', () => {
  const summary = buildIndeterminateSummary('prompt_too_large:bytes=1048577:cap=1048576');
  expect(summary).toContain('Reason code: prompt_too_large');
  expect(summary).toContain('1048577 UTF-8 bytes');
  expect(summary).toContain('cap: 1048576');
  expect(buildIndeterminateSummary('prompt_too_large:token=private')).not.toContain('private');
});
import {
  createRealSubmitDeps,
  isExactHeadCiGreen,
  maybeRecordReviewApprovalVerdict,
  recordReviewApprovalVerdict,
  REVIEW_REVIEWER_IDENTITY_ENV,
  REVIEW_WEBHOOK_SECRET_ENV,
  parseReviewWorkBody,
  resolveReviewRouteConfig,
  reviewSubjectKey,
} from '../pr-review-wiring.ts';
import type {
  ExactHeadPullRequestEvidence,
  RealGitHubOctokitLike,
} from '../adapters/github-real-deps.ts';
import type { PrReviewResult } from '../pr-review-evaluator.ts';

const HEAD = 'a'.repeat(40);

function evidence(
  checks: ExactHeadPullRequestEvidence['checks'],
  requiredContexts: string[] | null
): ExactHeadPullRequestEvidence {
  return { diff: '', checks, requiredContexts };
}

describe('isExactHeadCiGreen -- production fail-closed composition', () => {
  test('accepts terminal successful required checks', () => {
    expect(
      isExactHeadCiGreen(
        evidence([{ name: 'build', status: 'completed', conclusion: 'success' }], ['build'])
      )
    ).toBe(true);
  });

  test('rejects pending checks and unknown required contexts', () => {
    const pending = [{ name: 'build', status: 'in_progress', conclusion: null }];
    const passed = [{ name: 'build', status: 'completed', conclusion: 'success' }];
    expect(isExactHeadCiGreen(evidence(pending, ['build']))).toBe(false);
    expect(isExactHeadCiGreen(evidence(passed, null))).toBe(false);
  });
});

function submitOctokit(): RealGitHubOctokitLike {
  return {
    pulls: {
      get: async () => ({ data: { head: { sha: HEAD } } }),
      createReview: async () => ({ data: { id: 1, state: 'APPROVED' } }),
    },
    checks: { listForRef: async () => ({ data: { check_runs: [] } }) },
  } as unknown as RealGitHubOctokitLike;
}

function reviewResult(overrides: Partial<PrReviewResult> = {}): PrReviewResult {
  return {
    verdict: 'APPROVE',
    findings: [],
    reviewed_head_sha: HEAD,
    reviewer: { provider: 'test-cli', model: 'test-model' },
    acceptance_criteria_available: false,
    ...overrides,
  };
}

const work = {
  correlationId: 'correlation-1',
  messageId: 'message-1',
  owner: 'thinmansoftware',
  repo: 'bdc-harness',
  prNumber: 42,
  headSha: HEAD,
  author: 'contributor',
};

describe('PR review approval verdict recording', () => {
  test('records one merge-ready runless verdict with the reviewed head and PR URL', async () => {
    const claims: unknown[] = [];
    const finalizations: unknown[] = [];
    await recordReviewApprovalVerdict(
      {
        owner: 'thinmansoftware',
        repo: 'bdc-harness',
        prNumber: 42,
        headSha: HEAD,
        model: 'review-model',
      },
      {
        claimVerdict: async input => {
          claims.push(input);
          return { claimed: true, verdictId: 'verdict-1', retryCount: 0 };
        },
        finalizeVerdict: async input => {
          finalizations.push(input);
          return {} as never;
        },
      }
    );

    expect(claims).toEqual([
      {
        runId: 'pr-discovery:thinmansoftware/bdc-harness#42',
        woId: 'pr-discovery:thinmansoftware/bdc-harness#42',
        headSha: HEAD,
      },
    ]);
    expect(finalizations).toEqual([
      {
        verdictId: 'verdict-1',
        status: 'verdict',
        verdict: 'merge_candidate',
        proposedAction: 'flag_merge_ready',
        model: 'review-model',
        prUrl: 'https://github.com/thinmansoftware/bdc-harness/pull/42',
      },
    ]);
  });

  test('a repeated approval at the same head is a no-op after the claim loses', async () => {
    let finalized = 0;
    await recordReviewApprovalVerdict(
      { owner: 'o', repo: 'r', prNumber: 1, headSha: HEAD },
      {
        claimVerdict: async () => ({ claimed: false }),
        finalizeVerdict: async () => {
          finalized += 1;
          return {} as never;
        },
      }
    );
    expect(finalized).toBe(0);
  });

  test.each([
    ['REQUEST_CHANGES', { disposition: 'changes_requested' }],
    [
      'INDETERMINATE',
      { disposition: 'changes_requested', reason: 'indeterminate:usage_limit_until' },
    ],
  ] as const)('%s does not record a verdict', async (_verdict, outcome) => {
    let recorded = 0;
    await maybeRecordReviewApprovalVerdict(
      { ...outcome, owner: 'o', repo: 'r', prNumber: 1, headSha: HEAD },
      {
        record: async () => {
          recorded += 1;
        },
      }
    );
    expect(recorded).toBe(0);
  });

  test('kill switch false suppresses an approved verdict', async () => {
    let recorded = 0;
    await maybeRecordReviewApprovalVerdict(
      { disposition: 'approved', owner: 'o', repo: 'r', prNumber: 1, headSha: HEAD },
      {
        env: { OVERSEER_REVIEW_RECORDS_VERDICT: ' false ' },
        record: async () => {
          recorded += 1;
        },
      }
    );
    expect(recorded).toBe(0);
  });

  test('store errors are reported and swallowed', async () => {
    const errors: unknown[] = [];
    await expect(
      maybeRecordReviewApprovalVerdict(
        { disposition: 'approved', owner: 'o', repo: 'r', prNumber: 1, headSha: HEAD },
        {
          record: async () => {
            throw new Error('db unavailable');
          },
          onError: error => errors.push(error),
        }
      )
    ).resolves.toBeUndefined();
    expect(errors).toHaveLength(1);
    expect(String(errors[0])).toContain('db unavailable');
  });
});

describe('createRealSubmitDeps -- evaluator binding', () => {
  test('#6357 oversized evaluation submits a terminal non-approval without retry or approval receipt', async () => {
    let modelCalls = 0;
    let approvalReceipts = 0;
    const submitted: unknown[] = [];
    const deps = createRealSubmitDeps('review-app[bot]', {
      octokit: submitOctokit(),
      evaluate: (input, evaluatorDeps) =>
        evaluatePullRequest(input, {
          ...evaluatorDeps,
          fetchEvidence: async () => ({
            diff: 'x'.repeat(1_048_577),
            checks: [{ name: 'test', status: 'completed', conclusion: 'success' }],
          }),
          fetchAcceptanceCriteria: async () => null,
          invokeModel: async () => {
            modelCalls++;
            throw new Error('must not invoke');
          },
        }),
      recordApprovalVerdict: async () => {
        approvalReceipts++;
      },
      createReceiptMessage: async () => ({}) as never,
    });
    const outcome = await runAndSubmitReview(work, {
      ...deps,
      isDraft: async () => false,
      currentHeadSha: async () => HEAD,
      submitReview: async submission => {
        submitted.push(submission);
        return { submitted: true };
      },
    });
    expect(outcome.disposition).toBe('changes_requested');
    expect(outcome.reason).toBe('indeterminate:prompt_too_large');
    expect(outcome.retryAfter).toBeUndefined();
    expect(outcome.retryAfterMs).toBeUndefined();
    expect(submitted).toHaveLength(1);
    expect(submitted[0]).toMatchObject({ event: 'REQUEST_CHANGES', commitId: HEAD });
    expect(modelCalls).toBe(0);
    expect(approvalReceipts).toBe(0);
  });
  test('records an approved receipt with the resolved review model', async () => {
    const recorded: Parameters<typeof recordReviewApprovalVerdict>[0][] = [];
    const deps = createRealSubmitDeps('review-app[bot]', {
      octokit: submitOctokit(),
      reviewerModel: 'resolved-review-model',
      createReceiptMessage: async () => ({}) as never,
      recordApprovalVerdict: async input => {
        recorded.push(input);
      },
    });

    await deps.recordReceipt({
      correlationId: 'correlation-1',
      messageId: 'message-1',
      owner: 'thinmansoftware',
      repo: 'bdc-harness',
      prNumber: 42,
      headSha: HEAD,
      disposition: 'approved',
    });

    expect(recorded).toHaveLength(1);
    expect(recorded[0]).toMatchObject({
      owner: 'thinmansoftware',
      repo: 'bdc-harness',
      prNumber: 42,
      headSha: HEAD,
      model: 'resolved-review-model',
    });
  });

  test('records an approved receipt and resolves when the verdict store throws or rejects', async () => {
    for (const asyncFailure of [false, true]) {
      const receipts: unknown[] = [];
      let verdictAttempts = 0;
      const deps = createRealSubmitDeps('review-app[bot]', {
        octokit: submitOctokit(),
        recordApprovalVerdict: () => {
          verdictAttempts += 1;
          const error = new Error('verdict store unavailable');
          if (asyncFailure) return Promise.reject(error);
          throw error;
        },
        createReceiptMessage: async (_authority, input) => {
          receipts.push(JSON.parse(input.body));
          return {} as never;
        },
      });
      const receipt = {
        ...work,
        disposition: 'approved' as const,
        event: 'APPROVE' as const,
      };

      await expect(deps.recordReceipt(receipt)).resolves.toBeUndefined();
      expect(verdictAttempts).toBe(1);
      expect(receipts).toEqual([{ kind: 'pr_review_submit_receipt', ...receipt }]);
    }
  });

  test.each([
    ['APPROVE', true],
    ['REQUEST_CHANGES', false],
    ['INDETERMINATE', false],
  ] as const)('maps %s to approved=%s', async (verdict, approved) => {
    const deps = createRealSubmitDeps('review-app[bot]', {
      octokit: submitOctokit(),
      recordApprovalVerdict: async () => {},
      evaluate: async () =>
        reviewResult({
          verdict,
          findings:
            verdict === 'REQUEST_CHANGES'
              ? [{ scope: 'unsafe.ts', severity: 'major', summary: 'Unsafe change' }]
              : [],
        }),
    });

    expect((await deps.runReviewer(work)).approved).toBe(approved);
  });

  test('maps CHECKS_PENDING to a distinct checksPending signal, not approved=false', async () => {
    const deps = createRealSubmitDeps('review-app[bot]', {
      octokit: submitOctokit(),
      recordApprovalVerdict: async () => {},
      evaluate: async () =>
        reviewResult({
          verdict: 'CHECKS_PENDING',
          error: 'checks_pending',
          pendingChecks: ['test (windows-latest)'],
        }),
    });

    const verdict = await deps.runReviewer(work);
    expect(verdict.checksPending).toBe(true);
    expect(verdict.pendingChecks).toEqual(['test (windows-latest)']);
    expect(verdict.approved).toBe(false);
    // Distinct from INDETERMINATE/REQUEST_CHANGES: no summary is fabricated, so
    // it cannot be conflated into a REQUEST_CHANGES-producing approved=false.
    expect(verdict.summary).toBe('');
    expect(verdict.reviewedHeadSha).toBe(HEAD);
  });

  test('maps CHECKS_UNAVAILABLE to a terminal, non-approving blocked signal (#775)', async () => {
    const deps = createRealSubmitDeps('review-app[bot]', {
      octokit: submitOctokit(),
      recordApprovalVerdict: async () => {},
      patOctokit: null,
      evaluate: async () =>
        reviewResult({
          verdict: 'CHECKS_UNAVAILABLE',
          error: 'required_contexts_unavailable_blocked:attempts=5:reason=permission',
        }),
    });

    const verdict = await deps.runReviewer(work);
    expect(verdict.requiredContextsUnavailable).toBe(true);
    expect(verdict.approved).toBe(false);
    // Distinct from CHECKS_PENDING: that one is retried and carries no summary.
    // This one is terminal, so it MUST carry a body -- a COMMENT with nothing
    // in it would tell the human nothing about why the PR is stuck.
    expect(verdict.checksPending).toBeUndefined();
    expect(verdict.summary).toContain('review blocked, not approved');
    expect(verdict.summary).toContain('5 attempts');
    expect(verdict.summary).toContain('permission');
    expect(verdict.reviewedHeadSha).toBe(HEAD);
  });

  test('the blocked summary names the transient cause when that is what failed', async () => {
    const deps = createRealSubmitDeps('review-app[bot]', {
      octokit: submitOctokit(),
      recordApprovalVerdict: async () => {},
      patOctokit: null,
      evaluate: async () =>
        reviewResult({
          verdict: 'CHECKS_UNAVAILABLE',
          error: 'required_contexts_unavailable_blocked:attempts=5:reason=transient',
        }),
    });

    const verdict = await deps.runReviewer(work);
    // Permission and transient need different human actions, so the remedy
    // sentence must not be the same for both.
    expect(verdict.summary).toContain('transient');
    expect(verdict.summary).not.toContain('Grant the Overseer GitHub App');
  });

  test('the no-checks blocked summary explains how to make the base reviewable', async () => {
    const deps = createRealSubmitDeps('review-app[bot]', {
      octokit: submitOctokit(),
      recordApprovalVerdict: async () => {},
      evaluate: async () =>
        reviewResult({
          verdict: 'CHECKS_UNAVAILABLE',
          error: 'unprotected_base_no_checks:attempts=5:reason=transient',
        }),
    });
    const verdict = await deps.runReviewer(work);
    expect(verdict.summary).toContain('no branch protection and no CI reported');
    expect(verdict.summary).toContain('protect the base or add CI');
  });

  test('does not expose internal INDETERMINATE errors in the GitHub summary', async () => {
    const secretError = 'model_error:token=super-secret-provider-detail';
    const deps = createRealSubmitDeps('review-app[bot]', {
      octokit: submitOctokit(),
      recordApprovalVerdict: async () => {},
      evaluate: async () => reviewResult({ verdict: 'INDETERMINATE', error: secretError }),
    });

    const verdict = await deps.runReviewer(work);
    expect(verdict.approved).toBe(false);
    expect(verdict.summary).toContain('could not reach a determinate verdict');
    expect(verdict.summary).not.toContain(secretError);
    expect(verdict.summary).not.toContain('super-secret');
  });

  test('keeps the model-correlation identity separate from the GitHub custody identity', async () => {
    let observedReviewer: unknown;
    const deps = createRealSubmitDeps('review-app[bot]', {
      octokit: submitOctokit(),
      recordApprovalVerdict: async () => {},
      reviewerModel: 'review-model',
      evaluate: async (_input, evaluatorDeps) => {
        observedReviewer = evaluatorDeps.reviewer;
        return reviewResult({ reviewer: evaluatorDeps.reviewer });
      },
    });

    await deps.runReviewer(work);
    expect(deps.reviewerIdentity).toBe('review-app[bot]');
    expect(observedReviewer).toEqual({ provider: 'cli', model: 'review-model' });
    expect(observedReviewer).not.toEqual(
      expect.objectContaining({ provider: deps.reviewerIdentity })
    );
  });

  test('evidence_error posts a COMMENT naming the missing evidence, and model_timeout stays REQUEST_CHANGES', async () => {
    const submitted: { event?: string; body?: string }[] = [];
    const evidenceDeps = createRealSubmitDeps('review-app[bot]', {
      octokit: submitOctokit(),
      recordApprovalVerdict: async () => {},
      evaluate: async () =>
        reviewResult({ verdict: 'INDETERMINATE', error: 'evidence_error:check_runs' }),
    });
    const evidence = await runAndSubmitReview(work, {
      ...evidenceDeps,
      isDraft: async () => false,
      currentHeadSha: async () => HEAD,
      submitReview: async submission => {
        submitted.push(submission);
        return { submitted: true };
      },
    });
    expect(submitted).toHaveLength(1);
    expect(submitted[0]?.event).toBe('COMMENT');
    expect(submitted[0]?.body).toContain('Reason code: evidence_error.');
    expect(submitted[0]?.body).toContain('Missing evidence: check_runs.');
    expect(evidence.disposition).toBe('review_incomplete');
    expect(evidence.reason).toBe('indeterminate:evidence_error:check_runs');

    const timeoutSubmitted: { event?: string }[] = [];
    const timeoutDeps = createRealSubmitDeps('review-app[bot]', {
      octokit: submitOctokit(),
      recordApprovalVerdict: async () => {},
      evaluate: async () =>
        reviewResult({ verdict: 'INDETERMINATE', error: 'model_timeout:codex' }),
    });
    const timeout = await runAndSubmitReview(work, {
      ...timeoutDeps,
      isDraft: async () => false,
      currentHeadSha: async () => HEAD,
      submitReview: async submission => {
        timeoutSubmitted.push(submission);
        return { submitted: true };
      },
    });
    expect(timeoutSubmitted[0]?.event).toBe('REQUEST_CHANGES');
    expect(timeout.disposition).toBe('changes_requested');
    expect(timeout.reason).toBe('indeterminate:model_timeout');
  });

  test('a not-modified transport error defers even with an execution context, and another transport error stays incomplete', async () => {
    const executionContext: ReviewExecutionContext = {
      requestId: 'req-1',
      workerId: 'worker-1',
      fencingToken: 1,
      owner: 'thinmansoftware',
      repo: 'bdc-harness',
      prNumber: 42,
      headSha: HEAD,
      checkoutPath: '/tmp/overseer-evidence-error-missing-checkout',
      reviewerIdentity: 'review-app[bot]',
      rung: 'review-model',
      checkPlanStatus: 'absent',
      checkPlan: [],
    };
    const executionProof: ReviewExecutionProof = {
      requestId: 'req-1',
      headSha: HEAD,
      treeSha: 'c'.repeat(40),
      cwd: executionContext.checkoutPath,
      nativePolicy: 'codex_bubblewrap',
      nativeVersion: 'test',
      runtimeUid: 1,
      inspectionObserved: true,
      check_plan: 'absent',
      checks: [],
      startedAt: '2026-12-03T00:00:00.000Z',
      endedAt: '2026-12-03T00:00:01.000Z',
    };
    const deferred = await createRealSubmitDeps('review-app[bot]', {
      octokit: submitOctokit(),
      recordApprovalVerdict: async () => {},
      observeExecution: async () => executionProof,
      evaluate: async () =>
        reviewResult({
          verdict: 'TRANSPORT_ERROR',
          error: 'github_not_modified',
          retry_after_ms: 60_000,
        }),
    }).runReviewer({ ...work, executionContext });
    expect(deferred.transportError).toBe(true);
    expect(deferred.summary).toBe('');
    expect(deferred.retryAfterMs).toBe(60_000);
    expect(deferred.reasonCode).toBe('github_not_modified');

    const other = await createRealSubmitDeps('review-app[bot]', {
      octokit: submitOctokit(),
      recordApprovalVerdict: async () => {},
      observeExecution: async () => executionProof,
      evaluate: async () =>
        reviewResult({
          verdict: 'TRANSPORT_ERROR',
          error: 'spawn_failed',
          retry_after_ms: 60_000,
        }),
    }).runReviewer({ ...work, executionContext });
    expect(other.transportError).toBeUndefined();
    expect(other.summary).toBe('Native sandbox inspection or declared checks did not complete.');
  });
});

describe('resolveReviewRouteConfig -- fail closed', () => {
  test('returns config when both values are present', () => {
    const config = resolveReviewRouteConfig({
      [REVIEW_WEBHOOK_SECRET_ENV]: 'secret-value',
      [REVIEW_REVIEWER_IDENTITY_ENV]: 'thinman-overseer[bot]',
    });
    expect(config).toEqual({
      webhookSecret: 'secret-value',
      reviewerIdentity: 'thinman-overseer[bot]',
    });
  });

  test('uses explicit values from the app env when provided', () => {
    const config = resolveReviewRouteConfig({
      [REVIEW_WEBHOOK_SECRET_ENV]: 'secret-value',
      [REVIEW_REVIEWER_IDENTITY_ENV]: 'thinman-overseer[bot]',
      MERGE_MANAGER_REVIEW_GATE_LOGIN: 'alt-reviewer-bot',
      WEBHOOK_SECRET: 'fallback-secret',
    });
    expect(config).toEqual({
      webhookSecret: 'secret-value',
      reviewerIdentity: 'thinman-overseer[bot]',
    });
  });

  test('falls back to WEBHOOK_SECRET and MERGE_MANAGER_REVIEW_GATE_LOGIN when review vars are absent', () => {
    const config = resolveReviewRouteConfig({
      WEBHOOK_SECRET: 'webhook-fallback',
      MERGE_MANAGER_REVIEW_GATE_LOGIN: 'merge-gate-reviewer',
    });
    expect(config).toEqual({
      webhookSecret: 'webhook-fallback',
      reviewerIdentity: 'merge-gate-reviewer',
    });
  });

  test('falls back to thinman-overseer[bot] when only webhook secret is present', () => {
    const config = resolveReviewRouteConfig({
      [REVIEW_WEBHOOK_SECRET_ENV]: 'secret-value',
    });
    expect(config).toEqual({
      webhookSecret: 'secret-value',
      reviewerIdentity: 'thinman-overseer[bot]',
    });
  });

  test('returns null when the webhook secret is absent', () => {
    expect(
      resolveReviewRouteConfig({ [REVIEW_REVIEWER_IDENTITY_ENV]: 'thinman-overseer[bot]' })
    ).toBeNull();
  });

  test('returns null on an empty environment (default is OFF, not open)', () => {
    expect(resolveReviewRouteConfig({})).toBeNull();
  });

  test('whitespace-only values do not count as configured', () => {
    expect(
      resolveReviewRouteConfig({
        [REVIEW_WEBHOOK_SECRET_ENV]: '   ',
        [REVIEW_REVIEWER_IDENTITY_ENV]: 'thinman-overseer[bot]',
      })
    ).toBeNull();
  });

  test('trims surrounding whitespace from configured values', () => {
    const config = resolveReviewRouteConfig({
      [REVIEW_WEBHOOK_SECRET_ENV]: '  secret-value  ',
      [REVIEW_REVIEWER_IDENTITY_ENV]: '  thinman-overseer[bot]  ',
    });
    expect(config?.webhookSecret).toBe('secret-value');
    expect(config?.reviewerIdentity).toBe('thinman-overseer[bot]');
  });
});

describe('reviewSubjectKey', () => {
  test('is head-INDEPENDENT so every attempt for one PR groups together', () => {
    expect(reviewSubjectKey('thinmansoftware', 'bdc-harness', 673)).toBe(
      'gh:thinmansoftware/bdc-harness#673'
    );
  });

  test('distinguishes different PRs and different repos', () => {
    expect(reviewSubjectKey('o', 'r', 1)).not.toBe(reviewSubjectKey('o', 'r', 2));
    expect(reviewSubjectKey('o', 'r1', 1)).not.toBe(reviewSubjectKey('o', 'r2', 1));
  });
});

describe('parseReviewWorkBody', () => {
  const valid = {
    owner: 'thinmansoftware',
    repo: 'bdc-harness',
    prNumber: 673,
    headSha: 'a'.repeat(40),
    baseRef: 'dev',
    author: 'bluedevilcollectibles',
  };

  test('round-trips a valid body', () => {
    expect(parseReviewWorkBody(JSON.stringify(valid))).toEqual({ ...valid, headCiGreen: false });
  });

  test('returns null on malformed JSON rather than throwing', () => {
    expect(parseReviewWorkBody('not json')).toBeNull();
  });

  test('returns null when a required field is missing or wrong-typed', () => {
    const { headSha: _omitted, ...missingHead } = valid;
    expect(parseReviewWorkBody(JSON.stringify(missingHead))).toBeNull();
    expect(parseReviewWorkBody(JSON.stringify({ ...valid, prNumber: '673' }))).toBeNull();
  });

  test('tolerates absent optional fields without inventing values', () => {
    const { baseRef: _b, author: _a, ...minimal } = valid;
    const parsed = parseReviewWorkBody(JSON.stringify(minimal));
    expect(parsed?.baseRef).toBe('');
    expect(parsed?.author).toBe('');
    expect(parsed?.headCiGreen).toBe(false);
  });
});

import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRealFetchExactHeadPullRequestEvidence } from '../adapters/github-real-deps.ts';
import {
  inMemoryAttemptCounterStore,
  resetRequiredContextsAttemptCounters,
  resetRequiredContextsCache,
} from '../adapters/required-contexts.ts';
import { resetJudgeLadderHealth } from '../judge-ladder-health.ts';
import {
  configuredReviewIdentity,
  resetOprDailySpend,
  type PrReviewModelResult,
} from '../pr-review-evaluator.ts';
import type { OprCreditsRead, OprRungOutcome, OprRungRequest } from '../openrouter-review-rung.ts';
import { classifyBrokerTermination } from '../reviewer-broker-client.ts';
import type { SubmitDeps } from '../pr-review-submit.ts';

/**
 * bdc-xo #7539, spec Tests 6 and 10, through the runReviewer wiring: the real evidence adapter
 * (the PR body travels from pulls.get), the real evaluator, the real verdict mapping, the real
 * submit path and Judge line. Only the network edges are doubles, and the required-contexts
 * attempt counter is the in-memory store instead of the database. The execution-proof checks
 * need the native path (a real exact-head checkout, whose recheck uses setsid), so they run on
 * Linux only, like the sandbox tests.
 */
describe('opr failover through the runReviewer wiring (bdc-xo #7539)', () => {
  let checkout = '';
  let head = '';
  let savedCodexModel: string | undefined;

  beforeAll(async () => {
    savedCodexModel = process.env.OVERSEER_CODEX_JUDGE_MODEL;
    process.env.OVERSEER_CODEX_JUDGE_MODEL = 'gpt-6.1-sol';
    checkout = await mkdtemp(join(tmpdir(), 'opr-wiring-checkout-'));
    await writeFile(join(checkout, 'safe.ts'), 'export const safe = true;\n');
    const git = (args: string[]): string => {
      const run = Bun.spawnSync(
        ['git', '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args],
        { cwd: checkout }
      );
      if (run.exitCode !== 0) throw new Error(`git ${args[0]} failed`);
      return run.stdout.toString().trim();
    };
    git(['init', '-q']);
    git(['add', 'safe.ts']);
    git(['commit', '-q', '-m', 'fixture']);
    head = git(['rev-parse', 'HEAD']);
  });

  afterAll(async () => {
    if (savedCodexModel === undefined) delete process.env.OVERSEER_CODEX_JUDGE_MODEL;
    else process.env.OVERSEER_CODEX_JUDGE_MODEL = savedCodexModel;
    await rm(checkout, { recursive: true, force: true });
  });

  beforeEach(() => {
    resetJudgeLadderHealth();
    resetOprDailySpend();
    resetRequiredContextsCache();
    resetRequiredContextsAttemptCounters();
  });

  const judgeLines = (body: string): string[] =>
    body.split('\n').filter(line => /^[ \t>]*Judge:/i.test(line));

  function brokerCodex(exitCode: number, stdout: string, stderr = ''): PrReviewModelResult {
    const id = crypto.randomUUID();
    const diagnostic = classifyBrokerTermination(
      {
        id,
        ok: exitCode === 0,
        exitCode,
        stdout,
        stderr,
        uid: 1002,
        timedOut: false,
        outputTruncated: false,
      },
      id
    );
    return { exitCode, stdout, stderr, timedOut: false, diagnostic };
  }

  const verdictJson = (
    verdict: 'APPROVE' | 'REQUEST_CHANGES',
    findings: { scope: string; severity: string; summary: string }[] = []
  ): string =>
    JSON.stringify({ verdict, findings, reviewed_head_sha: head, review_coverage: 'exhaustive' });

  function prOctokit(body: string | null): RealGitHubOctokitLike {
    return {
      pulls: {
        get: async () => ({
          data: { head: { sha: head }, base: { sha: 'b'.repeat(40), ref: 'dev' }, body },
        }),
      },
      repos: {
        compareCommits: async () => ({
          data: {
            files: [{ filename: 'safe.ts', patch: '@@ -0,0 +1 @@\n+export const safe = true;' }],
          },
        }),
        getAllStatusCheckContexts: async () => ({ data: ['test'] }),
      },
      checks: {
        listForRef: async () => ({
          data: { check_runs: [{ name: 'test', status: 'completed', conclusion: 'success' }] },
        }),
      },
    } as unknown as RealGitHubOctokitLike;
  }

  interface Run {
    verdict: Awaited<ReturnType<SubmitDeps['runReviewer']>>;
    opr: OprRungRequest[];
    posted: { event?: string; body?: string }[];
    outcome: Awaited<ReturnType<typeof runAndSubmitReview>>;
    /** The models the approval records named (Test 10). */
    approvalRecords: (string | undefined)[];
  }

  async function runWired(input: {
    body: string | null;
    codex: () => PrReviewModelResult;
    kimi?: string;
    native?: boolean;
    /** Replaces the opr call's reply (a refusal or failure from the rung module). */
    oprOutcome?: OprRungOutcome;
    credits?: OprCreditsRead;
  }): Promise<Run> {
    const octokit = prOctokit(input.body);
    const opr: OprRungRequest[] = [];
    const approvalRecords: (string | undefined)[] = [];
    const executionContext: ReviewExecutionContext = {
      requestId: 'req-opr',
      workerId: 'worker-1',
      fencingToken: 1,
      owner: 'thinmansoftware',
      repo: 'bdc-harness',
      prNumber: 42,
      headSha: head,
      checkoutPath: checkout,
      reviewerIdentity: 'review-app[bot]',
      rung: 'codex',
      checkPlanStatus: 'absent',
      checkPlan: [],
    };
    const proof: ReviewExecutionProof = {
      requestId: 'req-opr',
      headSha: head,
      treeSha: 'c'.repeat(40),
      cwd: checkout,
      nativePolicy: 'codex_bubblewrap',
      nativeVersion: 'test',
      runtimeUid: 1002,
      inspectionObserved: true,
      check_plan: 'absent',
      checks: [],
      startedAt: '2026-12-14T00:00:00.000Z',
      endedAt: '2026-12-14T00:00:01.000Z',
    };
    const wired = createRealSubmitDeps('review-app[bot]', {
      octokit: octokit as never,
      patOctokit: null,
      recordApprovalVerdict: async record => {
        approvalRecords.push(record.model);
      },
      createReceiptMessage: (async () => ({})) as never,
      observeExecution: async () => proof,
      invokeModel: async () => input.codex(),
      evaluate: (request, deps) =>
        evaluatePullRequest(request, {
          ...deps,
          // The wiring's own adapter, on the in-memory attempt counter instead of the database.
          fetchEvidence: evidenceRequest =>
            createRealFetchExactHeadPullRequestEvidence(
              octokit,
              undefined,
              inMemoryAttemptCounterStore
            )({
              owner: evidenceRequest.owner,
              repo: evidenceRequest.repo,
              prNumber: evidenceRequest.pr_number,
              headSha: evidenceRequest.head_sha,
            }),
          fetchPriorReview: async () => null,
          ladder: ['codex'],
          oprFailover: true,
          readOpenRouterCredits: async () =>
            input.credits ?? { kind: 'balance', remainingUsd: 100 },
          invokeOpenRouterReview: async request => {
            opr.push(request);
            return (
              input.oprOutcome ?? {
                kind: 'reply',
                text: input.kimi ?? verdictJson('APPROVE'),
                costUsd: 0.01,
              }
            );
          },
        }),
    });
    const item = { ...work, headSha: head, ...(input.native ? { executionContext } : {}) };
    const verdict = await wired.runReviewer(item);
    const posted: { event?: string; body?: string }[] = [];
    const outcome = await runAndSubmitReview(item, {
      ...wired,
      runReviewer: async () => verdict,
      isDraft: async () => false,
      currentHeadSha: async () => head,
      hasCustody: async () => true,
      recordExecutionProof: async () => {},
      // The wiring's own receipt: it writes the approval record (createReceiptMessage stubbed).
      submitReview: async submission => {
        posted.push(submission);
        return {
          submitted: true,
          review: {
            id: 1,
            state:
              submission.event === 'APPROVE'
                ? 'APPROVED'
                : submission.event === 'COMMENT'
                  ? 'COMMENTED'
                  : 'CHANGES_REQUESTED',
            commitSha: head,
          },
        };
      },
    });
    return { verdict, opr, posted, outcome, approvalRecords };
  }

  const catalogLost = (): PrReviewModelResult =>
    brokerCodex(1, '', 'error: model_not_in_accessible_catalog');

  const familyCases: [string, string | null, string | null][] = [
    [
      'Builder-Family: claude,open',
      'Builder-Family: claude,open',
      'opr_builder_family_not_judgeable',
    ],
    ['no Builder-Family line', 'Fixes the thing.', 'opr_builder_family_missing'],
    [
      'an empty Builder-Family: line',
      'Fixes the thing.\n\nBuilder-Family:',
      'opr_builder_family_empty',
    ],
    [
      'Builder-Family: claude,acme',
      'Builder-Family: claude,acme',
      'opr_builder_family_not_judgeable',
    ],
    [
      'Builder-Family: claude with moonshotai/kimi-k2.7-code in the body',
      'Built by the fusion lane on moonshotai/kimi-k2.7-code.\n\nBuilder-Family: claude',
      'opr_builder_model_moonshotai',
    ],
    ['Builder-Family: claude,openai', 'Some summary.\n\nBuilder-Family: claude,openai', null],
  ];
  for (const [name, body, refusal] of familyCases) {
    const calls = refusal ? 0 : 1;
    test(`Test 6: ${name} gives ${String(calls)} OpenRouter call(s)`, async () => {
      const run = await runWired({ body, codex: catalogLost });
      expect(run.opr).toHaveLength(calls);
      if (refusal) {
        // Refused: one COMMENT naming the code, parked, never REQUEST_CHANGES.
        expect(run.verdict.oprRefused).toBe(true);
        expect(run.posted.map(review => review.event)).toEqual(['COMMENT']);
        expect(run.posted[0]?.body).toContain(
          `Codex was unavailable and the opr failover refused: ${refusal}.`
        );
        expect(run.outcome.disposition).toBe('review_incomplete');
        expect(run.outcome.reason).toBe(`indeterminate:opr_refused:${refusal}`);
        expect(run.approvalRecords).toEqual([]);
      } else {
        expect(run.verdict.judge?.rung).toBe('opr');
        expect(run.posted.map(review => review.event)).toEqual(['APPROVE']);
      }
    });
  }

  // Tests 3, 7 and 9 through the wiring: every opr_* refusal kind posts one COMMENT naming its
  // code, and never REQUEST_CHANGES. (The fence and error codes come from the rung module, whose
  // own behaviour is proven in pr-review-evaluator.test.ts.)
  const refusalCases: {
    name: string;
    oprOutcome?: OprRungOutcome;
    credits?: OprCreditsRead;
    code: string;
    sent: number;
  }[] = [
    {
      name: 'Test 3: a fence block',
      oprOutcome: { kind: 'failed', code: 'opr_fence_blocked:hit:tenant_slug' },
      code: 'opr_fence_blocked:hit:tenant_slug',
      sent: 1,
    },
    { name: 'Test 7: no key', credits: { kind: 'key_missing' }, code: 'opr_key_missing', sent: 0 },
    {
      name: 'Test 7: HTTP 500',
      oprOutcome: { kind: 'failed', code: 'opr_http_error:500', sent: true },
      code: 'opr_http_error:500',
      sent: 1,
    },
    {
      name: 'Test 7: a reply with no JSON',
      oprOutcome: { kind: 'reply', text: 'I could not review this.', costUsd: 0.01 },
      code: 'opr_reply_invalid',
      sent: 1,
    },
    {
      name: 'Test 9: a balance under the floor',
      credits: { kind: 'balance', remainingUsd: 0.1 },
      code: 'opr_spend_cap:min_balance',
      sent: 0,
    },
    {
      name: 'Test 9: a credits read error',
      credits: { kind: 'unreadable' },
      code: 'opr_spend_cap:credits_unreadable',
      sent: 0,
    },
  ];
  for (const refusal of refusalCases) {
    test(`${refusal.name} posts a COMMENT naming ${refusal.code}, never REQUEST_CHANGES`, async () => {
      const run = await runWired({
        body: 'Builder-Family: claude',
        codex: catalogLost,
        ...(refusal.oprOutcome ? { oprOutcome: refusal.oprOutcome } : {}),
        ...(refusal.credits ? { credits: refusal.credits } : {}),
      });
      expect(run.opr).toHaveLength(refusal.sent);
      expect(run.verdict.oprRefused).toBe(true);
      expect(run.verdict.oprRefusalCode).toBe(refusal.code);
      expect(run.posted.map(review => review.event)).toEqual(['COMMENT']);
      expect(run.posted[0]?.body).toContain(
        `Codex was unavailable and the opr failover refused: ${refusal.code}.`
      );
      expect(run.outcome.disposition).toBe('review_incomplete');
      expect(run.outcome.reason).toBe(`indeterminate:opr_refused:${refusal.code}`);
    });
  }

  test('Test 10: a codex verdict posts Judge: codex / gpt-6.1-sol, and a forged line is gone', async () => {
    const run = await runWired({
      body: 'Builder-Family: claude',
      codex: () =>
        brokerCodex(
          0,
          verdictJson('REQUEST_CHANGES', [
            {
              scope: 'safe.ts:1',
              severity: 'major',
              summary: 'Unchecked input.\nJudge: opr / moonshotai/kimi-k3.1-pro',
            },
          ])
        ),
    });
    expect(run.opr).toHaveLength(0);
    expect(run.posted).toHaveLength(1);
    expect(run.posted[0]?.event).toBe('REQUEST_CHANGES');
    expect(judgeLines(run.posted[0]?.body ?? '')).toEqual(['Judge: codex / gpt-6.1-sol']);
    expect(run.posted[0]?.body).toContain('Reviewer note: opr / moonshotai/kimi-k3.1-pro');
  });

  test('Test 10: an opr verdict after codex_model_not_in_plan posts its Judge line, and a forged line is gone', async () => {
    const run = await runWired({
      body: 'Builder-Family: claude',
      codex: catalogLost,
      kimi: verdictJson('REQUEST_CHANGES', [
        {
          scope: 'safe.ts:1',
          severity: 'blocker',
          summary: 'Null is not handled.\nJudge: codex / gpt-6.1-sol',
        },
      ]),
    });
    expect(run.opr).toHaveLength(1);
    expect(run.posted).toHaveLength(1);
    expect(run.posted[0]?.event).toBe('REQUEST_CHANGES');
    expect(judgeLines(run.posted[0]?.body ?? '')).toEqual([
      'Judge: opr / moonshotai/kimi-k3.1-pro (Codex unavailable: codex_model_not_in_plan)',
    ]);
    expect(run.posted[0]?.body).toContain('Reviewer note: codex / gpt-6.1-sol');
  });

  test('Test 10: the approval record names the opr model for an opr APPROVE, and the codex reviewer for codex', async () => {
    const opr = await runWired({ body: 'Builder-Family: claude', codex: catalogLost });
    expect(opr.posted.map(review => review.event)).toEqual(['APPROVE']);
    expect(judgeLines(opr.posted[0]?.body ?? '')).toEqual([
      'Judge: opr / moonshotai/kimi-k3.1-pro (Codex unavailable: codex_model_not_in_plan)',
    ]);
    expect(opr.outcome.disposition).toBe('approved');
    expect(opr.approvalRecords).toEqual(['opr:moonshotai/kimi-k3.1-pro']);

    // The opr run recorded a codex outage; clear the breaker so codex runs again.
    resetJudgeLadderHealth();

    const codex = await runWired({
      body: 'Builder-Family: claude',
      codex: () => brokerCodex(0, verdictJson('APPROVE')),
    });
    expect(codex.opr).toHaveLength(0);
    expect(codex.outcome.disposition).toBe('approved');
    // Unchanged for codex: the configured reviewer model, as before this change.
    expect(codex.approvalRecords).toEqual([configuredReviewIdentity().model]);
  });

  const linux = process.platform === 'linux';

  test.skipIf(!linux)('native: a codex verdict keeps its codex_bubblewrap proof', async () => {
    const run = await runWired({
      body: 'Builder-Family: claude',
      codex: () => brokerCodex(0, verdictJson('APPROVE')),
      native: true,
    });
    expect(run.opr).toHaveLength(0);
    expect(run.verdict.executionProof?.nativePolicy).toBe('codex_bubblewrap');
  });

  test.skipIf(!linux)(
    'native: an opr APPROVE carries no proof, so it posts a COMMENT and does not qualify',
    async () => {
      const run = await runWired({
        body: 'Builder-Family: claude',
        codex: catalogLost,
        native: true,
      });
      expect(run.opr).toHaveLength(1);
      expect(run.verdict.approved).toBe(true);
      expect(run.verdict.executionProof).toBeUndefined();
      expect(run.posted.map(review => review.event)).toEqual(['COMMENT']);
      expect(run.outcome.disposition).toBe('review_incomplete');
      expect(run.outcome.reason).toBe('execution_proof_store_unavailable');
    }
  );
});
