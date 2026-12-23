import { expect, mock, test } from 'bun:test';
import { Hono } from 'hono';
import { acquireXoLease, authenticateBoardPrincipal } from '@archon/core/db/board-authority';
import { getDatabase } from '@archon/core/db/connection';
import { withIsolatedDatabase } from '../../overseer/src/__tests__/isolated-database';
import {
  appendOperatorMergeEvent,
  OPERATOR_MERGE_POLICIES,
  readOperatorMergeAuthorization,
  type OperatorMergeAuthorization,
  type OperatorMergeEvidence,
  type OperatorMergeDependencies,
  type OperatorMergePolicy,
} from './operator-merge-manager';
import {
  createOperatorMergeAuthorityHandler,
  createOperatorMergeHandler,
  OPERATOR_MERGE_AUTHORITY_PATH,
  OPERATOR_MERGE_PATH,
} from './routes/operator-merge.routes';
import {
  createOperatorMergeWriter,
  readOperatorMergeGitHubEvidence,
} from './operator-merge-github';
import type { RealGitHubOctokitLike } from '@archon/overseer/adapters/github-real-deps';

const target = {
  repository: 'thinmansoftware/bdc-xo',
  base: 'main',
  pr: 7456,
  head: 'bffa0f6500106de59766bf460381194f46284597',
};
const baseSha = 'd7c95ace3e12d67cd14ebd91c5861324f24d6914';
const actor = { principal_id: 'fixture-operator', seat_id: 'xo' as const, roles: [] };
const authority = { principal_id: 'fixture-authority', seat_id: 'xo' as const, roles: [] };
const xoHolder = { holder_id: 'fixture-holder', holder_token: 'fixture-lease-proof' };
const readiness = ['https://github.com/thinmansoftware/bdc-xo/issues/4108#issuecomment-100'];
const policy: OperatorMergePolicy = {
  version: 1,
  repository: target.repository,
  base: target.base,
  principalId: actor.principal_id,
  policyRevision: 'c'.repeat(40),
  authorityPrincipalId: authority.principal_id,
  operatorLogin: 'fixture-merger',
  operatorGitHubUserId: 7,
  expiresAt: '2099-01-01T00:00:00.000Z',
  controlsDigest: 'a'.repeat(64),
  designationReceipt: 'fixture-designation',
  xoReceipt: 'fixture-xo',
  policyReceipt: 'fixture-base-equivalence',
  minimumApprovals: 1,
  checks: [{ context: 'Gitleaks', appId: 15368 }],
  reviewerBot: { login: 'thinman-overseer[bot]', userId: 316351793 },
};
const auth: OperatorMergeAuthorization = {
  target,
  baseSha,
  policyRevision: policy.policyRevision,
  governanceRevision: baseSha,
  issuedAt: new Date(Date.now() - 60_000).toISOString(),
  expiresAt: new Date(Date.now() + 5 * 60_000).toISOString(),
  readinessReceipts: readiness,
  appReviewId: 6269784897,
};
const evidence: OperatorMergeEvidence = {
  target,
  baseSha,
  governanceRevision: baseSha,
  controlsDigest: policy.controlsDigest,
  approvalMinimum: 1,
  ready: true,
  draft: false,
  autoMergeOff: true,
  author: 'fixture-author',
  authorId: 8,
  title: 'Fixture change',
  labels: [],
  qualifiedAppReview: true,
  reviewConflict: false,
  additionalHold: false,
  reviews: [
    {
      id: auth.appReviewId,
      head: target.head,
      login: policy.reviewerBot.login,
      userId: policy.reviewerBot.userId,
      userType: 'Bot',
      state: 'APPROVED',
      submittedAt: '2026-12-16T00:00:00Z',
    },
  ],
  ci: {
    classic: [{ context: 'Gitleaks', app_id: 15368 }],
    activeRulesets: [{ context: 'source-size-cap', integration_id: 15368 }],
    runs: ['Gitleaks', 'source-size-cap'].map((name, index) => ({
      id: index + 1,
      name,
      head_sha: target.head,
      app: { id: 15368, slug: 'github-actions' },
      status: 'completed',
      conclusion: 'success',
    })),
  },
};

function fixture(overrides: Partial<OperatorMergeDependencies> = {}) {
  const write = mock<OperatorMergeDependencies['write']>(
    async (_grant, stillAuthorized, verifyAtWrite) => {
      if (!(await stillAuthorized())) return { status: 'refused', reason: 'designation_changed' };
      const gate = await verifyAtWrite();
      if (!gate.ok) return { status: 'refused', reason: gate.reason };
      return { status: 'merged', mergeSha: 'e'.repeat(40) };
    }
  );
  const deps: OperatorMergeDependencies = {
    policies: () => [policy],
    authorize: readOperatorMergeAuthorization,
    read: async () => evidence,
    reserve: appendOperatorMergeEvent,
    record: appendOperatorMergeEvent,
    write,
    ...overrides,
  };
  const authenticate: Parameters<typeof createOperatorMergeHandler>[0] = c =>
    authenticateBoardPrincipal(
      { principal_token: c.req.header('x-board-principal-token') },
      {
        resolvePrincipal: async proof =>
          proof.principal_token === 'fixture-proof'
            ? actor
            : proof.principal_token === 'fixture-xo-proof'
              ? authority
              : null,
      }
    );
  const app = new Hono()
    .post(OPERATOR_MERGE_PATH, createOperatorMergeHandler(authenticate, deps))
    .post(
      OPERATOR_MERGE_AUTHORITY_PATH,
      createOperatorMergeAuthorityHandler(authenticate, deps.policies, async () => evidence)
    );
  const request = (body: unknown = target, token = 'fixture-proof') =>
    app.request(OPERATOR_MERGE_PATH, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-board-principal-token': token },
      body: JSON.stringify(body),
    });
  const attest = (
    body: unknown,
    lease: { lease_id: string; fencing_token: number },
    token = 'fixture-xo-proof'
  ) =>
    app.request(OPERATOR_MERGE_AUTHORITY_PATH, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-board-principal-token': token,
        'x-xo-holder-id': xoHolder.holder_id,
        'x-xo-holder-token': xoHolder.holder_token,
        'x-xo-lease-id': lease.lease_id,
        'x-xo-fencing-token': String(lease.fencing_token),
      },
      body: JSON.stringify(body),
    });
  return { request, write, attest };
}

const record = {
  action: 'record',
  target,
  appReviewId: auth.appReviewId,
  readinessReceipts: readiness,
};

async function recordAuthority(operator: ReturnType<typeof fixture>) {
  const acquired = await acquireXoLease({ principal: authority, ...xoHolder });
  if (!acquired.ok || !acquired.lease) throw Error('fixture lease unavailable');
  expect((await operator.attest(record, acquired.lease)).status).toBe(201);
  return acquired.lease;
}

test('authenticated request reserves one durable write across a race and records the exact outcome', async () => {
  await withIsolatedDatabase(async () => {
    const operator = fixture();
    await recordAuthority(operator);
    const { request, write } = operator;
    const pair = await Promise.all([request(), request()]);
    expect(pair.map(response => response.status).sort()).toEqual([200, 409]);
    expect(write).toHaveBeenCalledTimes(1);
    expect(await (await request()).json()).toMatchObject({ reason: 'already_consumed' });
    const { rows } = await getDatabase().query<{ subject_key: string; details: string }>(
      "SELECT subject_key, details FROM board_audit_events WHERE subject_key LIKE 'operator-merge:%'"
    );
    expect(rows).toHaveLength(3);
    expect(
      JSON.parse(rows.find(row => row.subject_key.endsWith(':outcome'))!.details)
    ).toMatchObject({
      target,
      status: 'merged',
      mergeSha: 'e'.repeat(40),
    });
  });
});

test('refuses credentials, request-supplied authority, empty registry, unsupported bases and absent receipts', async () => {
  await withIsolatedDatabase(async () => {
    const { request, write } = fixture();
    expect((await request(target, 'invalid')).status).toBe(401);
    expect((await request({ ...target, approval: 'supplied by caller' })).status).toBe(400);
    expect(await (await request()).json()).toMatchObject({
      reason: 'change_authorization_unavailable',
    });
    expect(
      await (
        await request({ ...target, repository: 'thinmansoftware/shopops', base: 'master' })
      ).json()
    ).toMatchObject({ reason: 'unsupported_target' });
    const empty = fixture({ policies: () => OPERATOR_MERGE_POLICIES });
    expect(await (await empty.request()).json()).toMatchObject({
      reason: 'designation_unavailable',
    });
    expect(write).not.toHaveBeenCalled();
    expect(empty.write).not.toHaveBeenCalled();
  });
});

test('stops on head, base, governance, hold, reviewer identity and check drift', async () => {
  for (const updated of [
    { target: { ...target, head: 'a'.repeat(40) } },
    { baseSha: 'a'.repeat(40) },
    { governanceRevision: 'a'.repeat(40) },
    { labels: ['owner:reworking'] },
    { author: policy.operatorLogin },
    { authorId: policy.operatorGitHubUserId },
    { reviews: [{ ...evidence.reviews[0], userType: 'User' }] },
    { reviews: [{ ...evidence.reviews[0], userId: 15368 }] },
    {
      reviews: [
        ...evidence.reviews,
        {
          ...evidence.reviews[0],
          id: 1,
          state: 'CHANGES_REQUESTED',
          submittedAt: '2026-12-16T01:00:00Z',
        },
      ],
    },
    { ci: { ...evidence.ci, runs: evidence.ci.runs?.slice(0, 1) ?? [] } },
  ]) {
    let reads = 0;
    const { request, write } = fixture({
      authorize: async () => auth,
      reserve: async () => true,
      record: async () => true,
      read: async () => (++reads === 1 ? evidence : { ...evidence, ...updated }),
    });
    expect((await request()).status).toBe(409);
    expect(write).not.toHaveBeenCalled();
  }
});

test('a lost provider response is audited and never retried', async () => {
  await withIsolatedDatabase(async () => {
    const lost = mock(async () => {
      throw Error('fixture lost response');
    });
    const operator = fixture({ write: lost });
    await recordAuthority(operator);
    const { request } = operator;
    expect(await (await request()).json()).toMatchObject({ status: 'indeterminate' });
    expect(await (await request()).json()).toMatchObject({ reason: 'already_consumed' });
    expect(lost).toHaveBeenCalledTimes(1);
  });
});

test.each(['unchanged', 'red CI', 'non-label hold'] as const)(
  'adapter rechecks the full gate after reading final refs and Bot approval: %s',
  async change => {
    await withIsolatedDatabase(async () => {
      const sequencedReads: string[] = [];
      const merge = mock(async () => ({ data: { merged: true, sha: 'e'.repeat(40) } }));
      const octokit = {
        request: async () => {
          sequencedReads.push('adapter ref');
          return { data: { name: target.base, protected: true, commit: { sha: baseSha } } };
        },
        pulls: {
          get: async () => ({
            data: {
              number: target.pr,
              title: evidence.title,
              state: 'open',
              draft: false,
              labels: [],
              auto_merge: null,
              mergeable_state: 'clean',
              head: { sha: target.head },
              base: { ref: target.base, repo: { full_name: target.repository } },
            },
          }),
          listReviews: async () => {
            sequencedReads.push('adapter Bot review');
            return {
              data: [
                {
                  id: auth.appReviewId,
                  state: 'APPROVED',
                  commit_id: target.head,
                  submitted_at: '2026-12-16T00:00:00Z',
                  user: {
                    id: policy.reviewerBot.userId,
                    login: policy.reviewerBot.login,
                    type: 'Bot',
                  },
                },
              ],
            };
          },
          merge,
        },
        issues: { listEventsForTimeline: async () => ({ data: [] }) },
      } as unknown as RealGitHubOctokitLike;
      let reads = 0;
      const operator = fixture({
        write: createOperatorMergeWriter(
          () => octokit,
          () => undefined
        ),
        read: async () => {
          reads++;
          if (reads < 3) return evidence;
          sequencedReads.push('boundary evidence');
          if (change === 'red CI') {
            return {
              ...evidence,
              ci: {
                ...evidence.ci,
                runs:
                  evidence.ci.runs?.map(run =>
                    run.name === 'source-size-cap' ? { ...run, id: 90, conclusion: 'failure' } : run
                  ) ?? [],
              },
            };
          }
          if (change === 'non-label hold') return { ...evidence, additionalHold: true };
          return evidence;
        },
      });
      await recordAuthority(operator);
      expect((await operator.request()).status).toBe(change === 'unchanged' ? 200 : 409);
      expect(reads).toBe(3);
      expect(sequencedReads).toEqual([
        'adapter Bot review',
        'adapter ref',
        'adapter ref',
        'boundary evidence',
      ]);
      expect(merge).toHaveBeenCalledTimes(change === 'unchanged' ? 1 : 0);
    });
  }
);

test('revocation after final evidence persists denies the write', async () => {
  await withIsolatedDatabase(async () => {
    let revoke: () => Promise<Response>;
    const operator = fixture({
      record: async (key, principal, details) => {
        const saved = await appendOperatorMergeEvent(key, principal, details);
        if (details.phase === 'verified') expect((await revoke()).status).toBe(201);
        return saved;
      },
    });
    const lease = await recordAuthority(operator);
    revoke = () => operator.attest({ action: 'revoke', target }, lease);
    expect(await (await operator.request()).json()).toMatchObject({
      reason: 'designation_changed',
    });
    expect(operator.write).not.toHaveBeenCalled();
  });
});

test('requires the selected current XO lease, refuses election fields, and revokes the exact record', async () => {
  await withIsolatedDatabase(async () => {
    const operator = fixture();
    const lease = await recordAuthority(operator);
    expect(
      await (
        await operator.attest(record, { ...lease, fencing_token: lease.fencing_token + 1 })
      ).json()
    ).toMatchObject({ reason: 'xo_lease_not_current' });
    expect(await (await operator.attest(record, lease, 'fixture-proof')).json()).toMatchObject({
      reason: 'authority_not_designated',
    });
    expect((await operator.attest({ ...record, principalId: 'elect-me' }, lease)).status).toBe(400);
    expect(
      await (await fixture({ policies: () => [] }).attest(record, lease)).json()
    ).toMatchObject({ reason: 'authority_not_designated' });
    expect((await operator.attest({ action: 'revoke', target }, lease)).status).toBe(201);
    expect(await (await operator.request()).json()).toMatchObject({
      reason: 'change_authorization_unavailable',
    });
    expect(await (await operator.attest(record, lease)).json()).toMatchObject({
      reason: 'authority_record_conflict',
    });
    expect(operator.write).not.toHaveBeenCalled();
    expect(
      (
        await getDatabase().query(
          "SELECT id FROM board_audit_events WHERE event_type = 'manual_initiation_recorded'"
        )
      ).rows
    ).toHaveLength(0);
  });
});

test('GitHub evidence reads the branch separately and preserves the Bot identity in the raw review', async () => {
  let count = 2;
  const readers: Parameters<typeof readOperatorMergeGitHubEvidence>[2] = {
    request: async route => {
      if (route.endsWith('/protection'))
        return {
          data: {
            required_status_checks: { contexts: ['Gitleaks'], checks: evidence.ci.classic },
            required_pull_request_reviews: { required_approving_review_count: 1 },
          },
        };
      if (route.includes('/rules/'))
        return {
          data: [
            {
              type: 'required_status_checks',
              parameters: { required_status_checks: evidence.ci.activeRulesets },
            },
          ],
        };
      if (route.endsWith('/branches/{branch}'))
        return { data: { name: 'main', commit: { sha: baseSha } } };
      if (route.endsWith('/reviews'))
        return {
          data: [
            {
              id: 6269784897,
              commit_id: target.head,
              state: 'APPROVED',
              submitted_at: '2026-12-16T00:00:00Z',
              user: { id: 316351793, login: 'thinman-overseer[bot]', type: 'Bot' },
            },
          ],
        };
      if (route.endsWith('/check-runs'))
        return {
          data: {
            total_count: count,
            check_runs: evidence.ci.runs?.map(run => ({
              ...run,
              started_at: null,
              completed_at: null,
              check_suite: null,
            })),
          },
        };
      if (route.endsWith('/pulls/{pull_number}'))
        return {
          data: {
            number: target.pr,
            title: 'Fixture change',
            body: null,
            state: 'open',
            draft: false,
            mergeable_state: 'clean',
            auto_merge: null,
            labels: [],
            user: { login: 'fixture-author', id: 8, type: 'User' },
            head: { sha: target.head, ref: 'fix/fixture' },
            base: {
              ref: 'main',
              sha: '9299759d' + '0'.repeat(32),
              repo: { full_name: target.repository },
            },
          },
        };
      throw new Error('unexpected fixture request');
    },
    qualifiedReview: async input => input.reviewId === auth.appReviewId,
    reviewConflict: async () => null,
    hasOrigin: async () => false,
    hasActiveWo: async () => false,
    readSpec: async () => {
      throw Error('unexpected spec lookup');
    },
  };
  expect(await readOperatorMergeGitHubEvidence(target, auth.appReviewId, readers)).toMatchObject({
    baseSha,
    qualifiedAppReview: true,
    reviews: [{ id: 6269784897, userId: 316351793, userType: 'Bot' }],
    ci: { activeRulesets: [{ context: 'source-size-cap', integration_id: 15368 }] },
  });
  count = 3;
  await expect(readOperatorMergeGitHubEvidence(target, auth.appReviewId, readers)).rejects.toThrow(
    'evidence_page_missing'
  );
});
