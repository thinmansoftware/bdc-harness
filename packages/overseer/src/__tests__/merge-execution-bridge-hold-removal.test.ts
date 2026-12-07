import { afterEach, beforeEach, expect, mock, test as bunTest } from 'bun:test';
import { createHmac, randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Octokit } from '@octokit/rest';
import { SqliteAdapter } from '@archon/core/db/adapters/sqlite';
import { getDatabase } from '@archon/core/db/connection';
import { createAuthenticatedMessage, listMessages } from '@archon/core/db/dispatch';
import { PR_REVIEW_LOG_RECIPIENT } from '@archon/core/db/dispatch-routing';
import {
  claimVerdictForMergeExecution,
  deferVerdictClaimForMergeExecution,
  getOverseerWatchRunById,
  getEarliestOverseerMergeSlotReservation,
  listActiveRunUserMessages,
  listOriginatingRunCandidates,
  listRunEventsForOverseer,
  listUnactionedFlagMergeReadyVerdicts,
  recordVerdictMergeOutcome,
  releaseOverseerMergeSlot,
  releaseVerdictClaimForMergeExecution,
  reserveOverseerMergeSlot,
  type OverseerVerdictRow,
} from '@archon/core/db/overseer';
import {
  flushGitHubApiMeter,
  recordGitHubApiCall,
  resetGitHubApiMeterForTests,
} from '@archon/core/github/metering';
import { removeTempDirWithRetry } from '@archon/core/test/temp-dir';
import { hasActiveRunForWo } from '../active-run-guard';
import { attachGitHubQuotaHooks, createRealGitHubClientDeps } from '../adapters/github-real-deps';
import {
  resetRequiredContextsAttemptCounters,
  resetRequiredContextsCache,
} from '../adapters/required-contexts';
import {
  DEFAULT_DISCOVERY_MAX_PRS_PER_TICK,
  discoverMergeCandidates,
} from '../merge-candidate-discovery';
import { runMergeExecutionBridgeOnce } from '../merge-execution-bridge';
import { findOriginatingRunForPullRequest } from '../originating-run-lookup';
import { ingestPullRequestEvent } from '../pr-review-ingest';
import { createRealIngestDeps, reviewSubjectKey } from '../pr-review-wiring';
import type { DiscoveredPullRequest, GitHubClientDeps, PullRequestEvidence } from '../types';
import { runWithBoundDatabase } from './isolated-database';

const OWNER = 'thinmansoftware';
const REPO = 'bdc-harness';
const NUMBER = 752;
const PR = { owner: OWNER, repo: REPO, number: NUMBER, headRef: 'fixture-pr-752' };
const PR_URL = 'https://github.com/thinmansoftware/bdc-harness/pull/752';
const HEAD = 'a'.repeat(40);
const MERGE_SHA = 'b'.repeat(40);
const WO = 'WO-HARNESS-HOLD-RELEASE-FIXTURE-01';
const RUN = 'pr-discovery:thinmansoftware/bdc-harness#752';
const VERDICT = 'fixture-verdict';
const SECRET = 'hold-release-integration-test';
const REQUIRED = 'required CI';
const POOL = 'hold-release-fixture-app';
const HOLD = 'merge-hold';

const env = {
  OVERSEER_ENABLED: '1',
  OVERSEER_EMERGENCY_STOP: '0',
  OVERSEER_DRY_RUN: '0',
  OVERSEER_MERGE_ACTIONS_ENABLED: '1',
  OVERSEER_MERGE_REPO_CONFIG: undefined,
  MERGE_MANAGER_REPO_POLICY: undefined,
  OVERSEER_REQUIRED_CONTEXTS_OVERRIDE: undefined,
};
const savedEnv = new Map<string, string | undefined>();

function setEnv(key: string, value: string | undefined): void {
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}

beforeEach(() => {
  resetGitHubApiMeterForTests();
  resetRequiredContextsAttemptCounters();
  resetRequiredContextsCache();
  for (const [key, value] of Object.entries(env)) {
    savedEnv.set(key, process.env[key]);
    setEnv(key, value);
  }
});

afterEach(() => {
  resetGitHubApiMeterForTests();
  for (const [key, value] of savedEnv) setEnv(key, value);
  savedEnv.clear();
});

async function withStore(
  fn: (restart: (work: () => Promise<void>) => Promise<void>) => Promise<void>
): Promise<void> {
  const folder = mkdtempSync(join(tmpdir(), 'hold-release-red-'));
  const filename = join(folder, 'archon.db');
  const db = new SqliteAdapter(filename);
  try {
    await runWithBoundDatabase(db, () =>
      fn(async work => {
        const restarted = new SqliteAdapter(filename);
        try {
          await runWithBoundDatabase(restarted, work);
        } finally {
          await restarted.close();
        }
      })
    );
  } finally {
    await db.close();
    removeTempDirWithRetry(folder);
  }
}

async function addReview(disposition = 'approved'): Promise<void> {
  const key = 'hold-release-fixture-review:' + disposition;
  await createAuthenticatedMessage(
    { kind: 'system', sender: 'overseer' },
    {
      correlation_id: key,
      idempotency_key: key,
      subject_key: reviewSubjectKey(OWNER, REPO, NUMBER),
      task_type: 'agent_message',
      recipient: PR_REVIEW_LOG_RECIPIENT,
      body: JSON.stringify({
        kind: 'pr_review_submit_receipt',
        disposition,
        owner: OWNER,
        repo: REPO,
        prNumber: NUMBER,
        headSha: HEAD,
        githubReview: {
          id: 42,
          commitSha: HEAD,
          state: disposition === 'approved' ? 'APPROVED' : 'CHANGES_REQUESTED',
        },
      }),
    }
  );
}

async function seedVerdict(deferred = true): Promise<void> {
  const db = getDatabase();
  const old = new Date(Date.now() - 120_000).toISOString();
  await db.query(
    "INSERT INTO remote_agent_conversations (id, platform_type, platform_conversation_id) VALUES ('fixture-conversation', 'web', 'fixture-conversation')"
  );
  await db.query(
    "INSERT INTO remote_agent_workflow_runs (id, conversation_id, workflow_name, user_message, status) VALUES ($1, 'fixture-conversation', 'pr-discovery', '', 'completed')",
    [RUN]
  );
  await db.query(
    "INSERT INTO overseer_verdicts (id, run_id, wo_id, head_sha, proposed_action, status, verdict, pr_url, created_at, updated_at) VALUES ($1, $2, $3, $4, 'flag_merge_ready', 'decided', 'merge_candidate', $5, $6, $6)",
    [VERDICT, RUN, WO, HEAD, PR_URL, old]
  );
  await addReview();
  if (deferred) {
    expect(await claimVerdictForMergeExecution(VERDICT)).toBe(true);
    expect(
      await deferVerdictClaimForMergeExecution(
        VERDICT,
        'pr_context_fetch_failed',
        new Date(Date.now() + 3600_000).toISOString()
      )
    ).toBe(true);
    // Position the recorded deferral before the fixture's GitHub event.
    await db.query('UPDATE overseer_verdicts SET updated_at = $2 WHERE id = $1', [VERDICT, old]);
    expect(await listUnactionedFlagMergeReadyVerdicts()).toEqual([]);
  }
}

async function verdict(): Promise<OverseerVerdictRow> {
  const result = await getDatabase().query<OverseerVerdictRow>(
    'SELECT * FROM overseer_verdicts WHERE id = $1',
    [VERDICT]
  );
  expect(result.rows).toHaveLength(1);
  return result.rows[0]!;
}

interface TimelineEvent {
  id: number;
  event: 'labeled' | 'unlabeled';
  created_at: string;
  label: { name: string };
}

function fixture() {
  let removedAt = new Date(Date.now() - 60_000).toISOString().replace(/\.\d{3}Z$/, 'Z');
  let deletionId = randomUUID();
  let timeline: TimelineEvent[] = [];
  let githubRequests = 0;
  const heldPollAfter = new Map<string, number>();
  const comments: { body: string; authorLogin: string }[] = [];
  const state: PullRequestEvidence = {
    exists: true,
    state: 'open',
    checks: { total: 1, passed: 1, failed: 0, pending: 0 },
    checkRuns: [{ name: REQUIRED, status: 'completed', conclusion: 'success' }],
    mergeable: true,
    mergeableState: 'clean',
    changedFilePaths: ['packages/overseer/src/merge-execution-bridge.ts'],
    baseBranch: 'dev',
    headSha: HEAD,
    htmlUrl: PR_URL,
    labels: [HOLD],
    pr: PR,
  };

  const fetcher = (async (request: RequestInfo | URL) => {
    githubRequests += 1;
    const path = new URL(request instanceof Request ? request.url : String(request)).pathname;
    if (path.endsWith('/timeline')) return Response.json(timeline);
    if (path.endsWith('/contexts')) return Response.json([REQUIRED]);
    if (path.endsWith('/pulls/752')) return Response.json({ number: NUMBER });
    throw new Error('Unconfigured GitHub I/O fixture: ' + path);
  }) as typeof fetch;
  const octokit = new Octokit({
    request: { fetch: fetcher },
    log: { debug() {}, info() {}, warn() {}, error() {} },
  });
  attachGitHubQuotaHooks(octokit, 'merge_manager', POOL);
  const realTimeline = octokit.issues.listEventsForTimeline.bind(octokit.issues);
  const readTimeline = mock(realTimeline);
  octokit.issues.listEventsForTimeline = readTimeline;

  const realGitHub = createRealGitHubClientDeps(octokit);
  const mergePullRequest = mock<GitHubClientDeps['mergePullRequest']>(async () => ({
    merged: true,
    mergeSha: MERGE_SHA,
  }));
  const findPullRequest = mock<GitHubClientDeps['findPullRequest']>(async () => {
    await octokit.request('GET /repos/{owner}/{repo}/pulls/{pull_number}', {
      owner: OWNER,
      repo: REPO,
      pull_number: NUMBER,
    });
    return { ...state };
  });
  const github: GitHubClientDeps = {
    ...realGitHub,
    mergePullRequest,
    findPullRequest,
    approvePullRequest: async () => ({ approved: true }),
    listPullRequestComments: async () => comments,
    commentOnPullRequest: async ({ body }) => {
      comments.push({ body, authorLogin: 'thinman-overseer[bot]' });
      return { commented: true };
    },
    requiredContextsLookups: {
      fetchWithAppClient: input => octokit.repos.getAllStatusCheckContexts(input),
    },
    listOpenPullRequests: async (): Promise<DiscoveredPullRequest[]> => [
      {
        owner: OWNER,
        repo: REPO,
        prNumber: NUMBER,
        state: 'open',
        draft: false,
        title: 'Fixture held PR',
        baseRef: 'dev',
        headRef: PR.headRef,
        headSha: HEAD,
        reviewDecision: 'APPROVED',
      },
    ],
  };

  const ingestDeps = createRealIngestDeps({
    webhookSecret: SECRET,
    reviewerIdentity: 'thinman-overseer[bot]',
  });
  const send = (
    input: {
      action?: string;
      label?: string;
      signature?: string;
      malformed?: boolean;
    } = {}
  ) => {
    const rawBody = input.malformed
      ? '{'
      : JSON.stringify({
          action: input.action ?? 'unlabeled',
          label: { name: input.label ?? HOLD },
          number: NUMBER,
          repository: { full_name: OWNER + '/' + REPO, owner: { login: OWNER }, name: REPO },
          pull_request: {
            number: NUMBER,
            draft: false,
            state: 'open',
            updated_at: removedAt,
            head: { sha: HEAD, ref: PR.headRef },
            base: { ref: 'dev', sha: 'c'.repeat(40) },
            user: { login: 'fixture-author' },
          },
          sender: { login: 'fixture-operator', type: 'User' },
        });
    return ingestPullRequestEvent(
      {
        rawBody,
        signature:
          input.signature ?? 'sha256=' + createHmac('sha256', SECRET).update(rawBody).digest('hex'),
        eventType: 'pull_request',
        deliveryId: deletionId,
      },
      ingestDeps
    );
  };

  const bridge = (maxMergesPerHour?: number) =>
    runMergeExecutionBridgeOnce({
      github,
      heldPollAfter,
      readRunEvents: listRunEventsForOverseer,
      findOriginatingRun: input =>
        findOriginatingRunForPullRequest(input, listOriginatingRunCandidates),
      ...(maxMergesPerHour === undefined ? {} : { maxMergesPerHour }),
      hasQualifiedReview: realGitHub.hasQualifiedReview,
      reviewConflictAtHead: realGitHub.reviewConflictAtHead,
      createMessage: createAuthenticatedMessage,
      store: {
        listUnactionedVerdicts: listUnactionedFlagMergeReadyVerdicts,
        claimVerdict: claimVerdictForMergeExecution,
        releaseVerdictClaim: releaseVerdictClaimForMergeExecution,
        deferVerdictClaim: deferVerdictClaimForMergeExecution,
        getRunById: getOverseerWatchRunById,
        hasActiveRunForWo: wo => hasActiveRunForWo(wo, listActiveRunUserMessages),
        reserveMergeSlot: reserveOverseerMergeSlot,
        getEarliestMergeSlotReservation: getEarliestOverseerMergeSlotReservation,
        releaseMergeSlot: releaseOverseerMergeSlot,
        recordOutcome: recordVerdictMergeOutcome,
      },
    });

  function removeHold({ usableTimeline = true, next = false } = {}): void {
    if (next) {
      deletionId = randomUUID();
      removedAt = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
    }
    state.labels = [];
    if (usableTimeline)
      timeline = [
        ...timeline,
        {
          id: timeline.length + 1,
          event: 'unlabeled',
          created_at: removedAt,
          label: { name: HOLD },
        },
      ];
  }

  return {
    bridge,
    comments,
    findPullRequest,
    mergePullRequest,
    readTimeline,
    removeHold,
    send,
    state,
    requests: () => githubRequests,
    sweep: () =>
      discoverMergeCandidates(github, {
        repos: [{ owner: OWNER, repo: REPO }],
        cursor: null,
        maxPullRequestsPerTick: DEFAULT_DISCOVERY_MAX_PRS_PER_TICK,
      }),
  };
}

async function operatorRows() {
  return listMessages({ recipient: 'operator', limit: 50 });
}

async function expectOneMerge(f: ReturnType<typeof fixture>): Promise<void> {
  expect(f.mergePullRequest).toHaveBeenCalledTimes(1);
  expect(f.mergePullRequest).toHaveBeenCalledWith(
    expect.objectContaining({
      expectedHeadSha: HEAD,
      mergeMethod: 'squash',
    })
  );
  expect(await verdict()).toMatchObject({ action_reason: 'merge_executed', merge_sha: MERGE_SHA });
  expect(f.comments.filter(row => row.body.includes('<!-- merge-manager-receipt'))).toHaveLength(1);
  const notices = await operatorRows();
  expect(
    notices.filter(row => row.idempotency_key.startsWith('overseer:merge-receipt:'))
  ).toHaveLength(1);
  expect(notices.every(row => row.body.includes('No action is needed.'))).toBe(true);
  expect(await getDatabase().query('SELECT card_id FROM overseer_operator_cards')).toMatchObject({
    rows: [],
  });
}

bunTest('Test 1: held exact-head deferred PR wakes and merges once', async () => {
  await withStore(async () => {
    await seedVerdict(false);
    const control = fixture();
    control.removeHold();
    expect(await control.findPullRequest({ ...PR, prNumber: NUMBER })).toMatchObject({
      headSha: HEAD,
      mergeableState: 'clean',
    });
    await control.bridge();
    await expectOneMerge(control);
  });
  await withStore(async () => {
    await seedVerdict();
    const f = fixture();
    await f.bridge();
    expect(f.mergePullRequest).toHaveBeenCalledTimes(0);
    f.removeHold();
    expect((await f.send()).status).toBe(200);
    expect(f.requests()).toBe(0);
    await f.bridge();
    await f.bridge();
    await expectOneMerge(f);
  });
});

bunTest('Test 2: missed delivery is recovered only in the existing discovery set', async () => {
  const results: { usableTimeline: boolean; merges: number; timelineReads: number }[] = [];
  for (const usableTimeline of [false, true]) {
    await withStore(async () => {
      await seedVerdict();
      const f = fixture();
      f.removeHold({ usableTimeline });
      const sweep = await f.sweep();
      expect(sweep.evaluated).toBe(1);
      expect(sweep.evaluated).toBeLessThanOrEqual(DEFAULT_DISCOVERY_MAX_PRS_PER_TICK);
      await f.bridge();
      results.push({
        usableTimeline,
        merges: f.mergePullRequest.mock.calls.length,
        timelineReads: f.readTimeline.mock.calls.length,
      });
    });
  }
  expect(results).toEqual([
    { usableTimeline: false, merges: 0, timelineReads: 1 },
    { usableTimeline: true, merges: 1, timelineReads: 1 },
  ]);
});

bunTest(
  'Test 3: duplicate sources and a restarted worker get one SQL claim per removal',
  async () => {
    await withStore(async restart => {
      await seedVerdict();
      const f = fixture();
      f.removeHold();
      await f.sweep();
      await f.send();
      await f.send();
      await restart(async () => {
        await Promise.all([f.bridge(), f.bridge()]);
        await f.send();
        await f.sweep();
        await f.bridge();
        expect((await verdict()).merge_attempts).toBe(1);
        await expectOneMerge(f);
        expect(
          await getDatabase().query(
            "SELECT status FROM agent_dispatch_messages WHERE correlation_id LIKE 'overseer:merge-hold-release:%'"
          )
        ).toMatchObject({ rows: [{ status: 'done' }] });
      });
    });
    await withStore(async () => {
      await seedVerdict();
      const f = fixture();
      f.removeHold();
      await f.send();
      f.state.labels = [HOLD];
      await f.bridge();
      expect(f.mergePullRequest).toHaveBeenCalledTimes(0);
      const checksAfterFirstRemoval = f.findPullRequest.mock.calls.length;
      await f.send();
      await f.bridge();
      expect(f.findPullRequest).toHaveBeenCalledTimes(checksAfterFirstRemoval);
      f.removeHold({ next: true });
      await f.send();
      await f.send();
      await f.bridge();
      await expectOneMerge(f);
    });
  }
);

bunTest(
  'Test 4: re-added holds, active runs, evidence, policy and slots block the real bridge',
  async () => {
    const results: { gate: string; checks: number; reason: string | null; notice: boolean }[] = [];
    for (const gate of [
      'merge-hold',
      'owner:reworking',
      'active run',
      'evidence',
      'base policy',
      'slot',
    ]) {
      await withStore(async () => {
        await seedVerdict();
        const f = fixture();
        f.removeHold();
        await f.send();
        if (gate === 'merge-hold' || gate === 'owner:reworking') f.state.labels = [gate];
        if (gate === 'base policy') f.state.baseBranch = 'main';
        if (gate === 'active run' || gate === 'evidence') {
          const db = getDatabase();
          await db.query(
            "INSERT INTO remote_agent_workflow_runs (id, conversation_id, workflow_name, user_message, status, working_path) VALUES ('original-run', 'fixture-conversation', 'build', $1, $2, $3)",
            [
              'WO_ID=' + WO,
              gate === 'active run' ? 'running' : 'failed',
              '/fixture/' + OWNER + '/' + REPO + '/' + PR.headRef,
            ]
          );
          if (gate === 'evidence')
            await db.query(
              "INSERT INTO remote_agent_workflow_events (workflow_run_id, event_type, step_name) VALUES ('original-run', 'node_failed', 'manifest-evidence-check')"
            );
        }
        if (gate === 'slot') {
          const from = new Date(Date.now() - 60_000).toISOString();
          await getDatabase().query(
            "INSERT INTO overseer_verdicts (id, run_id, wo_id, head_sha) VALUES ('occupied', $1, $2, $3)",
            [RUN, WO, 'e'.repeat(40)]
          );
          expect(await reserveOverseerMergeSlot('occupied', from, 1)).toBe(true);
        }
        await f.bridge(gate === 'slot' ? 1 : undefined);
        expect(f.mergePullRequest).toHaveBeenCalledTimes(0);
        const marker = gate === 'slot' ? 'overseer:merge-ceiling-queued' : 'merge-evidence-hold:';
        results.push({
          gate,
          checks: f.findPullRequest.mock.calls.length,
          reason: (await verdict()).action_reason,
          notice: f.comments.some(comment => comment.body.includes(marker)),
        });
      });
    }
    expect(results).toEqual([
      { gate: 'merge-hold', checks: 1, reason: null, notice: false },
      { gate: 'owner:reworking', checks: 1, reason: null, notice: false },
      { gate: 'active run', checks: 1, reason: null, notice: false },
      { gate: 'evidence', checks: 1, reason: null, notice: true },
      { gate: 'base policy', checks: 1, reason: 'base_not_allowlisted', notice: false },
      { gate: 'slot', checks: 1, reason: null, notice: true },
    ]);
  }
);

bunTest(
  'Test 5: a moved head, revoked approval, dirty state or red checks prevent merges',
  async () => {
    const outcomes: (string | null)[] = [];
    for (const gate of ['head', 'approval', 'clean', 'checks']) {
      await withStore(async () => {
        await seedVerdict();
        const f = fixture();
        f.removeHold();
        await f.send();
        if (gate === 'head') f.state.headSha = 'd'.repeat(40);
        if (gate === 'approval') await addReview('changes_requested');
        if (gate === 'clean') f.state.mergeableState = 'dirty';
        if (gate === 'checks') {
          f.state.checks = { total: 1, passed: 0, failed: 1, pending: 0 };
          f.state.checkRuns = [{ name: REQUIRED, status: 'completed', conclusion: 'failure' }];
        }
        await f.bridge();
        expect(f.mergePullRequest).toHaveBeenCalledTimes(0);
        outcomes.push(
          (await verdict()).action_reason ?? (await verdict()).merge_last_transient_reason
        );
      });
    }
    expect(outcomes).toEqual([
      'head_moved',
      'review_conflict_at_head:changes_requested',
      'not_mergeable_dirty',
      'required_checks_not_success',
    ]);
  }
);

bunTest('Test 6: invalid signatures, other labels and malformed bodies never wake a verdict', () =>
  withStore(async () => {
    await seedVerdict();
    const f = fixture();
    f.removeHold({ usableTimeline: false });
    expect((await f.send({ signature: 'sha256=' + '0'.repeat(64) })).status).toBe(401);
    expect((await f.send({ label: 'Merge-Hold' })).status).toBe(200);
    expect((await f.send({ action: 'labeled' })).status).toBe(200);
    expect((await f.send({ malformed: true })).status).toBe(400);
    await f.bridge();
    expect(f.findPullRequest).toHaveBeenCalledTimes(0);
    expect(f.mergePullRequest).toHaveBeenCalledTimes(0);
    expect(f.requests()).toBe(0);
    expect((await verdict()).merge_attempts).toBe(1);
  })
);

bunTest(
  'Test 7: an active App quota backoff bounds calls and preserves SQL retry accounting',
  async () => {
    let normalRequests = -1;
    let normalChecks = -1;
    for (const wake of [false, true]) {
      await withStore(async () => {
        await seedVerdict(wake);
        const f = fixture();
        f.removeHold();
        recordGitHubApiCall({
          service: 'merge_manager',
          poolId: POOL,
          resource: 'core',
          status: 403,
          rateLimited: true,
          remaining: 0,
          backoffUntil: Date.now() + 60_000,
        });
        await flushGitHubApiMeter();
        const beforeIngress = f.requests();
        if (wake) await f.send();
        expect(f.requests() - beforeIngress).toBe(0);

        const beforeBridge = f.requests();
        await f.bridge();
        const bridgeRequests = f.requests() - beforeBridge;
        if (!wake) {
          normalRequests = bridgeRequests;
          normalChecks = f.findPullRequest.mock.calls.length;
          expect(normalRequests).toBe(0);
          expect(normalChecks).toBe(1);
          expect((await verdict()).merge_attempts).toBe(1);
          return;
        }
        expect(bridgeRequests).toBeLessThanOrEqual(normalRequests);
        expect(f.findPullRequest.mock.calls.length).toBeLessThanOrEqual(normalChecks);
        expect(f.findPullRequest).toHaveBeenCalledTimes(1);
        const beforeSweep = f.readTimeline.mock.calls.length;
        await f.sweep();
        expect(f.readTimeline.mock.calls.length - beforeSweep).toBe(0);
        const beforeReplay = f.requests();
        const checksBeforeReplay = f.findPullRequest.mock.calls.length;
        await f.send();
        await f.bridge();
        expect(f.requests() - beforeReplay).toBe(0);
        expect(f.findPullRequest).toHaveBeenCalledTimes(checksBeforeReplay);
        expect(await verdict()).toMatchObject({
          merge_attempts: 2,
          merge_last_transient_reason: 'pr_context_fetch_failed',
        });
        expect(f.mergePullRequest).toHaveBeenCalledTimes(0);
      });
    }
  }
);

bunTest('Test 8: recorded terminal, confirmed or ambiguous outcomes stay final', async () => {
  for (const reason of [
    'not_mergeable_dirty',
    'merge_executed',
    'github_merge_transport_ambiguous',
  ]) {
    await withStore(async () => {
      await seedVerdict();
      expect(await claimVerdictForMergeExecution(VERDICT)).toBe(true);
      await recordVerdictMergeOutcome({
        verdictId: VERDICT,
        mutationSent: reason !== 'not_mergeable_dirty',
        reason,
        prUrl: PR_URL,
      });
      const before = await verdict();
      const db = getDatabase();
      const past = new Date(Date.now() - 180_000).toISOString();
      await db.query(
        "INSERT INTO remote_agent_workflow_runs (id, conversation_id, workflow_name, user_message, status) VALUES ('pr-discovery:older', 'fixture-conversation', 'pr-discovery', '', 'completed')"
      );
      await db.query(
        "INSERT INTO overseer_verdicts (id, run_id, wo_id, head_sha, proposed_action, pr_url, merge_not_before, created_at, updated_at) VALUES ('older', 'pr-discovery:older', $1, $2, 'flag_merge_ready', $3, $4, $5, $5)",
        [`gh:${OWNER}/${REPO}#${NUMBER}`, HEAD, PR_URL, (await verdict()).merge_not_before, past]
      );
      const existingNotices = await operatorRows();
      const f = fixture();
      f.removeHold({ next: true });
      await f.send();
      await f.sweep();
      const beforeBridge = f.findPullRequest.mock.calls.length;
      await f.bridge();
      expect(f.findPullRequest.mock.calls.length).toBe(beforeBridge);
      expect(f.mergePullRequest).toHaveBeenCalledTimes(0);
      expect(await verdict()).toEqual(before);
      expect(
        await db.query("SELECT actioned_at, updated_at FROM overseer_verdicts WHERE id = 'older'")
      ).toMatchObject({ rows: [{ actioned_at: null, updated_at: past }] });
      expect(await operatorRows()).toEqual(existingNotices);
    });
  }
});
