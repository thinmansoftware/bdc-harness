import { createHash } from 'node:crypto';
import { z } from '@hono/zod-openapi';
import { canonicalJsonV2 } from '@archon/core/db/m31-target-v2';
import { listActiveRunUserMessages, listOriginatingRunCandidates } from '@archon/core/db/overseer';
import { hasActiveRunForWo } from '@archon/overseer/active-run-guard';
import {
  createRealGitHubClientDeps,
  createRealMergeOctokitClient,
  createRealMergePullRequest,
  createRealOctokitClient,
  type RealGitHubOctokitLike,
} from '@archon/overseer/adapters/github-real-deps';
import { findOriginatingRunForPullRequest } from '@archon/overseer/originating-run-lookup';
import { readWoSpecForMergeHold, specDeclaresMergeHold } from '@archon/overseer/merge-hold';
import type {
  OperatorMergeDependencies,
  OperatorMergeEvidence,
  OperatorMergeGrant,
  OperatorMergeCapture,
} from './operator-merge-manager';

const oid = z.string().regex(/^[a-f0-9]{40}$/);
const minimum = z.number().int().nonnegative();
const producingApp = z.number().int().positive().nullable();
const classicControls = z.object({
  required_status_checks: z
    .object({
      contexts: z.array(z.string()),
      checks: z.array(z.object({ context: z.string(), app_id: producingApp })),
    })
    .nullable(),
  required_pull_request_reviews: z
    .object({
      required_approving_review_count: minimum,
    })
    .nullable(),
});
const activeRule = z.object({ type: z.string(), parameters: z.unknown().optional() });
const rulesetCheckParameters = z.object({
  required_status_checks: z.array(z.object({ context: z.string(), integration_id: producingApp })),
});
const reviewRuleParameters = z.object({ required_approving_review_count: minimum });
const pull = z.object({
  number: z.number().int().positive(),
  title: z.string(),
  body: z.string().nullable(),
  state: z.string(),
  draft: z.boolean(),
  mergeable_state: z.string(),
  auto_merge: z.unknown(),
  labels: z.array(z.object({ name: z.string() })),
  user: z.object({
    login: z.string().min(1),
    id: z.number().int().positive().safe(),
    type: z.string(),
  }),
  head: z.object({ sha: oid, ref: z.string().min(1) }),
  base: z.object({ ref: z.string(), repo: z.object({ full_name: z.string() }) }),
});
const review = z.object({
  id: z.number().int().positive().safe(),
  state: z.enum(['APPROVED', 'CHANGES_REQUESTED', 'COMMENTED', 'DISMISSED', 'PENDING']),
  commit_id: oid,
  submitted_at: z.string().datetime().nullish(),
  user: z.object({
    login: z.string().min(1),
    id: z.number().int().positive().safe(),
    type: z.string(),
  }),
});
const checkRun = z.object({
  id: z.number().int().positive(),
  name: z.string(),
  head_sha: oid,
  status: z.string(),
  conclusion: z.string().nullable(),
  app: z.object({ id: z.number().int().positive(), slug: z.string().optional() }).nullable(),
  started_at: z.string().nullable(),
  completed_at: z.string().nullable(),
  check_suite: z.object({ id: z.number().int().positive() }).nullable(),
});

type Request = NonNullable<RealGitHubOctokitLike['request']>;
interface ExactPull {
  owner: string;
  repo: string;
  number: number;
  headSha: string;
}
interface EvidenceReaders {
  readonly request: Request;
  readonly qualifiedReview: (
    input: ExactPull & { reviewId: number }
  ) => Promise<boolean | undefined>;
  readonly reviewConflict: (input: ExactPull) => Promise<unknown>;
  readonly hasOrigin: (input: ExactPull & { headRef: string }) => Promise<boolean>;
  readonly hasActiveWo: (wo: string) => Promise<boolean>;
  readonly readSpec: typeof readWoSpecForMergeHold;
}

async function allPages<T>(
  request: Request,
  route: string,
  parameters: Record<string, unknown>,
  readRows: (data: unknown) => T[],
  readCount?: (data: unknown) => number
): Promise<T[]> {
  const rows: T[] = [];
  let expected: number | undefined;
  for (let page = 1; page <= 20; page++) {
    const response = await request(route, { ...parameters, per_page: 100, page });
    const batch = readRows(response.data);
    const count = readCount?.(response.data);
    if (expected !== undefined && expected !== count) throw new Error('evidence_count_changed');
    expected = count;
    if (batch.length > 100) throw new Error('oversize_evidence_page');
    rows.push(...batch);
    if (batch.length < 100) {
      if (expected !== undefined && expected !== rows.length)
        throw new Error('evidence_page_missing');
      return rows;
    }
  }
  throw new Error('evidence_pagination_incomplete');
}

function enforceRuntimeStop(): void {
  if (
    !['1', 'true', 'yes'].includes(process.env.OVERSEER_ENABLED ?? '') ||
    !['1', 'true', 'yes'].includes(process.env.OVERSEER_MERGE_MANAGER_ENABLED ?? '') ||
    !['0', 'false', 'no'].includes(process.env.OVERSEER_EMERGENCY_STOP ?? '') ||
    ['1', 'true', 'yes'].includes(process.env.OVERSEER_DRY_RUN ?? '') ||
    !['1', 'true', 'yes'].includes(process.env.OVERSEER_MERGE_ACTIONS_ENABLED ?? '') ||
    process.env.OVERSEER_MERGE_MANAGER_MODE !== 'execute' ||
    !['1', 'true', 'yes'].includes(process.env.MERGE_MANAGER_MUTATIONS_ENABLED ?? '') ||
    Boolean(process.env.OVERSEER_MAX_MERGES_PER_HOUR?.trim())
  )
    throw new Error('operator_merge_runtime_disabled');
}

export async function readOperatorMergeEvidence(
  grant: OperatorMergeGrant
): Promise<OperatorMergeEvidence> {
  enforceRuntimeStop();
  return captureOperatorMergeEvidence(grant.authorization.target, grant.authorization.appReviewId);
}

export const captureOperatorMergeEvidence: OperatorMergeCapture = async (target, reviewId) => {
  const client = createRealOctokitClient();
  const request = client.request?.bind(client);
  if (!request) throw new Error('github_evidence_reader_unavailable');
  const github = createRealGitHubClientDeps(client);
  return readOperatorMergeGitHubEvidence(target, reviewId, {
    request,
    qualifiedReview: async input => github.hasQualifiedReview?.(input),
    reviewConflict: async input => github.reviewConflictAtHead?.(input),
    hasOrigin: async input =>
      (await findOriginatingRunForPullRequest(input, listOriginatingRunCandidates)) !== null,
    hasActiveWo: wo => hasActiveRunForWo(wo, listActiveRunUserMessages),
    readSpec: readWoSpecForMergeHold,
  });
};

export async function readOperatorMergeGitHubEvidence(
  bound: OperatorMergeGrant['authorization']['target'],
  reviewId: number,
  readers: EvidenceReaders
): Promise<OperatorMergeEvidence> {
  const { request } = readers;
  const [owner, repo] = bound.repository.split('/');
  const target = { owner, repo, pull_number: bound.pr };
  const branch = { owner, repo, branch: bound.base };
  const exact = { owner, repo, number: bound.pr, headSha: bound.head };
  const [protection, rules, governance, reviews, runs, qualified, conflict] = await Promise.all([
    request('GET /repos/{owner}/{repo}/branches/{branch}/protection', branch),
    allPages(request, 'GET /repos/{owner}/{repo}/rules/branches/{branch}', branch, data =>
      z.array(z.unknown()).parse(data)
    ),
    request('GET /repos/{owner}/{repo}/branches/{branch}', {
      owner: 'thinmansoftware',
      repo: 'bdc-xo',
      branch: 'main',
    }),
    allPages(request, 'GET /repos/{owner}/{repo}/pulls/{pull_number}/reviews', target, data =>
      z.array(review).parse(data)
    ),
    allPages(
      request,
      'GET /repos/{owner}/{repo}/commits/{ref}/check-runs',
      {
        owner,
        repo,
        ref: bound.head,
        filter: 'all',
      },
      data => z.object({ check_runs: z.array(checkRun) }).parse(data).check_runs,
      data => z.object({ total_count: minimum }).parse(data).total_count
    ),
    readers.qualifiedReview({ ...exact, reviewId }),
    readers.reviewConflict(exact),
  ]);
  if (
    new Set(reviews.map(item => item.id)).size !== reviews.length ||
    new Set(runs.map(item => item.id)).size !== runs.length
  )
    throw new Error('duplicate_evidence_rows');
  const classic = classicControls.parse(protection.data);
  const classicChecks = classic.required_status_checks?.checks ?? [];
  const namedChecks = new Set(classicChecks.map(check => check.context));
  if (classic.required_status_checks?.contexts.some(context => !namedChecks.has(context))) {
    throw new Error('classic_check_producer_missing');
  }
  const parsedRules = z.array(activeRule).parse(rules);
  if (parsedRules.some(rule => rule.type === 'merge_queue')) {
    throw new Error('native_merge_queue_required');
  }
  const rulesetChecks = parsedRules
    .filter(rule => rule.type === 'required_status_checks')
    .flatMap(rule => rulesetCheckParameters.parse(rule.parameters).required_status_checks);
  const approvalMinimum = Math.max(
    classic.required_pull_request_reviews?.required_approving_review_count ?? 0,
    ...parsedRules
      .filter(rule => rule.type === 'pull_request')
      .map(rule => reviewRuleParameters.parse(rule.parameters).required_approving_review_count)
  );

  const [livePull, liveBase] = await Promise.all([
    request('GET /repos/{owner}/{repo}/pulls/{pull_number}', target),
    request('GET /repos/{owner}/{repo}/branches/{branch}', branch),
  ]);
  const pr = pull.parse(livePull.data);
  const ref = z
    .object({ name: z.literal(bound.base), commit: z.object({ sha: oid }) })
    .parse(liveBase.data);
  const woIds = new Set(
    `${pr.title}\n${pr.body ?? ''}`.match(/\bWO-[A-Z0-9]+(?:-[A-Z0-9]+)+\b/g) ?? []
  );
  const origin = await readers.hasOrigin({ ...exact, headRef: pr.head.ref });
  // Run-backed and automation-authored PRs still require their existing run-linked provenance
  // checks. Until those are admitted here, the operator route leaves them stopped.
  let additionalHold =
    origin ||
    pr.user.type !== 'User' ||
    /^(?:salvage\/|archon\/|task-web-|wo\/)/i.test(pr.head.ref) ||
    woIds.size > 1;
  for (const wo of woIds) {
    if ((await readers.hasActiveWo(wo)) || specDeclaresMergeHold(await readers.readSpec(wo))) {
      additionalHold = true;
    }
  }
  return {
    target: {
      repository: pr.base.repo.full_name.toLowerCase(),
      base: pr.base.ref,
      pr: pr.number,
      head: pr.head.sha,
    },
    baseSha: ref.commit.sha,
    draft: pr.draft,
    ready: pr.state === 'open' && pr.mergeable_state === 'clean',
    autoMergeOff: pr.auto_merge === null,
    author: pr.user.login,
    authorId: pr.user.id,
    title: pr.title,
    labels: pr.labels.map(label => label.name),
    governanceRevision: z.object({ commit: z.object({ sha: oid }) }).parse(governance.data).commit
      .sha,
    controlsDigest: createHash('sha256')
      .update(canonicalJsonV2({ classic: protection.data, rules }))
      .digest('hex'),
    approvalMinimum,
    qualifiedAppReview: qualified === true,
    reviewConflict: conflict !== null,
    additionalHold,
    reviews: reviews
      .filter(item => item.state !== 'PENDING')
      .map(item => ({
        id: item.id,
        login: item.user.login,
        head: item.commit_id,
        state: item.state,
        submittedAt: item.submitted_at ?? '',
        userId: item.user.id,
        userType: item.user.type,
      })),
    ci: {
      classic: classicChecks,
      activeRulesets: rulesetChecks,
      runs: runs.map(item => ({
        ...item,
        app: item.app ?? undefined,
      })),
    },
  };
}

export function createOperatorMergeWriter(
  getClient: () => RealGitHubOctokitLike,
  assertRuntime: () => void
): OperatorMergeDependencies['write'] {
  return async (grant, stillAuthorized, verifyAtWrite) => {
    assertRuntime();
    const auth = grant.authorization;
    const [owner, repo] = auth.target.repository.split('/');
    const merge = createRealMergePullRequest(getClient());
    const result = await merge({
      owner,
      repo,
      number: auth.target.pr,
      expectedHeadSha: auth.target.head,
      expectedBase: { ref: auth.target.base, sha: auth.baseSha },
      operatorReviewGate: { ...grant.reviewerBot, id: auth.appReviewId },
      operatorGovernanceRevision: auth.governanceRevision,
      operatorAuthorizationExpiresAt: Math.min(
        Date.parse(grant.expiresAt),
        Date.parse(auth.expiresAt)
      ),
      operatorStillAuthorized: async () => {
        assertRuntime();
        return stillAuthorized();
      },
      operatorVerifyFinalGate: async () => {
        const decision = await verifyAtWrite();
        assertRuntime();
        return decision;
      },
    });
    const mergeSha = oid.safeParse(result.sha);
    if (result.merged && mergeSha.success) {
      return { status: 'merged', mergeSha: mergeSha.data };
    }
    if (result.merged || result.message === 'github_merge_transport_ambiguous') {
      return { status: 'indeterminate', reason: 'write_outcome_unknown' };
    }
    return { status: 'refused', reason: 'final_merge_adapter_refused' };
  };
}

export const writeOperatorMerge = createOperatorMergeWriter(
  createRealMergeOctokitClient,
  enforceRuntimeStop
);
