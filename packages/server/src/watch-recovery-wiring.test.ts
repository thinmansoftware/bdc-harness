import { recoveryNetwork } from './watch-recovery-network.fixture';
import * as ladder from '@archon/smart-cauldron/ladder';
import { afterEach, beforeEach, expect, test, spyOn } from 'bun:test';
import { createHash } from 'node:crypto';
import { getRunArtifactsPath } from '@archon/paths';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { closeDatabase, getDatabase, resetDatabase } from '@archon/core/db/connection';
import { getOrCreateConversation } from '@archon/core/db/conversations';
import {
  acknowledgeMessage,
  addressMessage,
  createAuthenticatedMessage,
  listMessagesByCorrelationId,
} from '@archon/core/db/dispatch';
import {
  getOverseerRecoveryStages,
  listRunEventsForOverseer,
  listRunsForOverseerWatch,
} from '@archon/core/db/overseer';
import {
  createRunAuthority,
  createWorkflowRun,
  getRunAuthority,
  getWorkflowRun,
  getRunOutcome,
} from '@archon/core/db/workflows';
import {
  getM31ActionProposalV2,
  listM31ExecutionReceiptEventsV2,
  createM31ActionProposalV2,
  registerM31SnapshotV2,
  targetDigestV2,
  targetKeyV2,
  type M31WorkflowRunTargetV2,
  getM31ChainAssessmentV2,
  getM31SnapshotV2,
  compareAndConsumeM31ProposalV2,
  reserveM31ExecutionEffectV2,
  appendM31ExecutionOutcomeV2,
} from '@archon/core/db/m31-target-v2';
import { canonicalStringify, captureRepairSalvage } from '@archon/overseer/actions/repair-refire';
import { recordOverseerRecoveryStage } from '@archon/core/db/overseer';
import {
  getRecoveryExecutionClaim,
  acquireRecoveryExecutionClaim,
  validateRecoveryExecutionFence,
  completeRecoveryExecutionClaim,
} from '@archon/core/db/execution-claims';
import * as fireGuard from './routes/wo-fire-guard';
import { reserveWoRunAdmission, releaseWoRunAdmission } from '@archon/core/db/wo-run-admissions';
import { OpenAPIHono } from '@hono/zod-openapi';
import type { WebAdapter } from './adapters/web';
import { registerApiRoutes } from './routes/api';
import { ConversationLockManager, loadConfig } from '@archon/core';
import { clearConfigCache } from '@archon/core/config/config-loader';
import { removeTempDirWithRetry } from '@archon/core/test/temp-dir';
import { hashWorkflowDefinition } from '@archon/workflows/reliability/runtime-revisions';
import { discoverWorkflowsWithConfig } from '@archon/workflows/workflow-discovery';
import { composeOverseerRecovery } from './overseer-runtime';
import {
  recoveryRefusedByCauldronForCode,
  type OverseerRecoveryTransport,
  type RecoveryGitHubReads,
} from './overseer-recovery';
import { dispatchGuardedWoRun } from './routes/wo-fire-guard';
import { handleRecord } from '@archon/overseer/service';
import { watchOnce } from '@archon/overseer/watch';
import type { PullRequestEvidence } from '@archon/overseer';

const REPO = 'thinmansoftware/bdc-harness';
const REMOTE = `https://github.com/${REPO}.git`;
// This one-node workflow tests recovery transport, not admission of the reserved
// main lane. Phase 1 correctly refuses a counterfeit main definition. Keep its
// isolated ladder binding while the focused Phase 1 suite proves main admission.
const WORKFLOW = 'watch-recovery-fixture';
const recoveryLadder = ladder.loadLadder();
let ladderBinding: ReturnType<typeof spyOn>;
const SPEC = 'Base branch: dev\n';
const SPEC_HASH = `sha256:${createHash('sha256').update(SPEC).digest('hex')}`;
const DOC_SPEC = 'Base branch: dev\nWO Class: DOCUMENTATION-ONLY\n';
const DOC_SPEC_HASH = `sha256:${createHash('sha256').update(DOC_SPEC).digest('hex')}`;
const OLD = '2020-01-01T00:00:00.000Z';
const MISSING_PR: PullRequestEvidence = {
  exists: false,
  state: 'missing',
  mergeable: null,
  checks: { total: 0, passed: 0, failed: 0, pending: 0 },
};
const env = {
  OVERSEER_ENABLED: '1',
  OVERSEER_EMERGENCY_STOP: '0',
  OVERSEER_DRY_RUN: '0',
  OVERSEER_REPAIR_ACTIONS_ENABLED: '1',
  OVERSEER_JUDGE_FIRST: '1',
  OVERSEER_OWNER_ROUTING: 'off',
  SMART_CAULDRON_HERMETIC: '1',
};
const priorEnv = new Map<string, string | undefined>();
let home: string;
let base: string;
let path: string;
let workflowRevision: string;
let fireCalls: number;
let resumeCalls: number;
let fireWillThrow: boolean;
let resumeCompletes: boolean;

function runId(label: string): string {
  return createHash('sha256').update(label).digest('hex').slice(0, 32);
}

function git(...args: string[]): string {
  return execFileSync('git', args, { cwd: path, encoding: 'utf8' }).trim();
}

async function sql(statement: string, params: unknown[] = []): Promise<void> {
  await getDatabase().query(statement, params);
}

beforeEach(async () => {
  ladderBinding = spyOn(ladder, 'loadLadder').mockImplementation(() =>
    recoveryLadder.map(tier =>
      tier.name === 'claude' ? { ...tier, workflowName: WORKFLOW } : tier
    )
  );
  await closeDatabase();
  resetDatabase();
  home = mkdtempSync(join(tmpdir(), 'watch-recovery-'));
  // No GitHub token: a fixture that declares run_authority must not read a real spec from GitHub.
  const cleared = ['DATABASE_URL', 'GITHUB_TOKEN', 'GH_TOKEN'];
  for (const key of [...Object.keys(env), 'ARCHON_HOME', ...cleared])
    priorEnv.set(key, process.env[key]);
  Object.assign(process.env, env, { ARCHON_HOME: home });
  for (const key of cleared) Reflect.deleteProperty(process.env, key);
  fireCalls = resumeCalls = 0;
  fireWillThrow = false;
  resumeCompletes = true;
  writeFileSync(join(home, 'config.yaml'), 'defaults:\n  loadDefaultWorkflows: false\n');
  clearConfigCache();
  path = join(home, 'fixture');
  mkdirSync(join(path, '.archon', 'workflows'), { recursive: true });
  writeFileSync(join(path, '.archon', 'config.yaml'), 'defaults:\n  loadDefaultWorkflows: false\n');
  writeFileSync(
    join(path, '.archon', 'workflows', `${WORKFLOW}.yaml`),
    `
name: ${WORKFLOW}
description: Recovery fixture
run_authority:
  required: true
  spec_repository: thinmansoftware/bdc-xo
  spec_revision: main
  spec_paths: ['docs/work-orders/{WO_ID}.md']
nodes:
  - id: verify
    bash: echo verified
    timeout: 2700000
`
  );
  git('init', '-b', 'dev');
  git('config', 'core.autocrlf', 'false');
  git('config', 'user.email', 'test@example.invalid');
  git('config', 'user.name', 'Recovery Test');
  git('remote', 'add', 'origin', REMOTE);
  git('add', '.');
  git('commit', '-m', 'fixture base');
  base = git('rev-parse', 'HEAD');
  git('update-ref', 'refs/remotes/origin/dev', base);
  git('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/dev');
  git('switch', '-q', '-c', 'feat/recovery-fixture');
  writeFileSync(join(path, 'work.txt'), 'salvage');
  git('add', 'work.txt');
  git('commit', '-m', 'fixture salvage');
  const workflows = await discoverWorkflowsWithConfig(path, loadConfig);
  const definition = workflows.workflows.find(item => item.workflow.name === WORKFLOW)?.workflow;
  if (!definition || definition.nodes.length !== 1 || definition.nodes[0]?.id !== 'verify') {
    throw new Error('fixture_local_only_workflow_unavailable');
  }
  workflowRevision = hashWorkflowDefinition(definition);
  await sql(
    `INSERT INTO remote_agent_codebases (id, name, repository_url, default_cwd)
    VALUES ('codebase', $1, $2, $3)`,
    [REPO, REMOTE, path]
  );
  await sql(
    `UPDATE overseer_capability_state SET action_enabled=1, circuit_state='closed',
    policy_digest=$1, verifier_registry_digest=$2 WHERE capability='repair'`,
    ['a'.repeat(64), 'b'.repeat(64)]
  );
});

afterEach(async () => {
  ladderBinding.mockRestore();
  recoveryNetwork.enabled = false;
  await closeDatabase();
  resetDatabase();
  for (const [key, value] of priorEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  removeTempDirWithRetry(home);
});

async function event(
  run: string,
  type: string,
  at = OLD,
  data = {},
  step = 'verify'
): Promise<void> {
  await sql(
    `INSERT INTO remote_agent_workflow_events
    (id, workflow_run_id, event_type, step_name, data, created_at) VALUES ($1,$2,$3,$4,$5,$6)`,
    [crypto.randomUUID(), runId(run), type, step, JSON.stringify(data), at]
  );
}

async function seed(
  id: string,
  status = 'failed',
  resumable = true,
  workingPath = path,
  previousWo?: string,
  spec = SPEC
): Promise<string> {
  const wo = previousWo ?? `WO-RECOVERY-${id.toUpperCase()}-01`;
  const conversation = await getOrCreateConversation('web', `test-${id}`);
  await sql(
    `INSERT INTO remote_agent_workflow_runs
    (id, workflow_name, conversation_id, parent_conversation_id, codebase_id, user_message, status, working_path,
    started_at, last_activity_at, completed_at)
    VALUES ($1,$2,$3,$3,'codebase',$4,$5,$6,$7,$7,$8)`,
    [
      runId(id),
      WORKFLOW,
      conversation.id,
      `WO_ID=${wo}`,
      status,
      workingPath,
      OLD,
      status === 'failed' ? OLD : null,
    ]
  );
  await createRunAuthority({
    runId: runId(id),
    dispatchId: `dispatch-${id}`,
    woId: wo,
    specSource: 'fixture/spec',
    specRevision: 'a'.repeat(40),
    specHash: `sha256:${createHash('sha256').update(spec).digest('hex')}`,
    workflowName: WORKFLOW,
    codebaseId: 'codebase',
    canonicalRemote: REMOTE,
    baseBranch: 'dev',
    baseSha: base,
    runScopeSha: base,
    headBranch: 'feat/recovery-fixture',
    worktreePath: workingPath,
    workflowRevision,
    bundleRevision: 'sha256:fixture',
    engineRevision: 'sha256:fixture',
    runtimeImageRevision: null,
    createdAt: OLD,
  });
  if (workingPath === path) {
    const authority = await getRunAuthority(runId(id));
    const artifactDir = join(
      getRunArtifactsPath('thinmansoftware', 'bdc-harness', runId(id)),
      'authority'
    );
    mkdirSync(artifactDir, { recursive: true });
    writeFileSync(join(artifactDir, 'work-order.md'), spec);
    writeFileSync(join(artifactDir, 'run-authority.json'), JSON.stringify(authority));
  }
  if (resumable)
    await event(id, 'node_completed', OLD, { node_output: 'scope proven' }, 'capture-run-scope');
  if (status === 'failed') await event(id, 'node_failed', '2020-01-01T00:01:00.000Z');
  if (status === 'running') {
    await event(id, 'node_started', '2020-01-01T00:01:00.000Z');
    await sql(
      `INSERT INTO remote_agent_run_leases
      (run_id, owner_id, lease_token, acquired_at, last_heartbeat_at, expires_at)
      VALUES ($1,'lane',$3,$2,$2,$2)`,
      [runId(id), OLD, `lease-${id}`]
    );
  }
  return wo;
}

async function finish(id: string): Promise<void> {
  const completed = new Date().toISOString();
  await sql(
    `INSERT INTO remote_agent_workflow_events
    (id, workflow_run_id, event_type, created_at) VALUES ($1,$2,'workflow_completed',$3)`,
    [crypto.randomUUID(), id, completed]
  );
  await sql(
    `UPDATE remote_agent_workflow_runs SET status='completed', completed_at=$2 WHERE id=$1`,
    [id, completed]
  );
  await sql(
    `INSERT INTO remote_agent_run_outcomes
    (run_id, execution_state, deliverable_state, validation_state, recovery_state, route_state,
    primary_reason, reason_codes, evidence_refs, updated_at)
    VALUES ($1,'completed','pr_ready','passed','not_needed','current','completed','[]','[]',$2)`,
    [id, completed]
  );
}

const transport: OverseerRecoveryTransport = {
  async fire(binding) {
    fireCalls++;
    if (fireWillThrow) throw new Error('fixture response lost');
    const parent = await getOrCreateConversation('web', binding.platformId);
    const source = (await getRunAuthority(binding.runId))!;
    const id = runId(`successor-${binding.runId}`);
    await sql(
      `INSERT INTO remote_agent_workflow_runs
      (id, workflow_name, conversation_id, parent_conversation_id, codebase_id, user_message, status, working_path)
      VALUES ($1,$2,$3,$3,$4,$5,'pending',$6)`,
      [id, WORKFLOW, parent.id, binding.codebaseId, binding.message, source.worktreePath]
    );
    await createRunAuthority({ ...source, runId: id, dispatchId: `dispatch-${id}` });
    await finish(id);
    return id;
  },
  async resume(run, _workflow, activate) {
    resumeCalls++;
    await activate();
    const activated = await getWorkflowRun(run.id);
    expect(activated?.status).toBe('running');
    expect(activated?.completed_at).toBeNull();
    expect((activated ? new Date(activated.started_at).getTime() : 0) > Date.parse(OLD)).toBe(true);
    if (resumeCompletes) await finish(run.id);
  },
};

const github: RecoveryGitHubReads = {
  listOpenPullRequests: async () => [],
  findClaim: async () => null,
  fireEligibility: async woId => ({
    eligible: true,
    evidence: {
      woId,
      targetRepo: REPO,
      project: 'bdc-harness',
      noOpenOrMergedPr: true,
      specVerifiedAt: OLD,
      expectedSpec: {
        specSource: 'fixture/spec',
        specRevision: 'a'.repeat(40),
        specHash: SPEC_HASH,
      },
    },
  }),
  readSeatUsage: async () => {
    throw new Error('fixture seat data unavailable');
  },
  resolveOwner: async () => ({
    kind: 'owned',
    owner: 'operator',
    assigned_by: 'john',
    assigned_at: OLD,
    quote: 'fixture assignment',
    source_issue: 'thinmansoftware/bdc-xo#6720',
  }),
  readRemoteHead: async (_cwd, branch) => (branch === 'dev' ? base : null),
};

async function tick(reads = github, runtimeTransport = transport): Promise<void> {
  const { recovery } = composeOverseerRecovery(runtimeTransport, reads);
  const deps = {
    listRunsForWatch: () => listRunsForOverseerWatch(true),
    listRunEvents: listRunEventsForOverseer,
    findPullRequest: async () => MISSING_PR,
    insertOverseerAction: async () => undefined,
  };
  for (const record of await watchOnce(deps, { recovery, discoveryEnabled: false })) {
    await handleRecord(record, deps, false, 'test', undefined, undefined, recovery);
  }
}

async function stored(id: string) {
  const stages = await getOverseerRecoveryStages(runId(id));
  const recovery = stages.recovery_case
    ? (JSON.parse(stages.recovery_case) as {
        id: string;
        woId: string;
        repository: string;
        action: string;
        blocker: string | null;
      })
    : null;
  const proposal = recovery ? await getM31ActionProposalV2(recovery.id) : null;
  const claim =
    recovery && proposal
      ? await getRecoveryExecutionClaim({
          repository: recovery.repository,
          wo_id: recovery.woId,
          execution_id: proposal.execution_id,
          target_digest: proposal.target_digest,
        })
      : null;
  return { stages, recovery, proposal, claim };
}

test('WATCH_RECOVERY_01 exact resume and guarded first refire', async () => {
  await seed('resume');
  await tick();
  await tick();
  expect(resumeCalls).toBe(1);
  const resumed = await stored('resume');
  expect(resumed.claim?.completion_evidence).toMatchObject({
    status: 'succeeded',
    successor_run_id: null,
  });
  expect(resumed.stages.recovery_closed).toContain('recovered');

  process.env.OVERSEER_JUDGE_FIRST = '0';
  await sql(`UPDATE remote_agent_workflow_runs SET working_path=NULL WHERE id=$1`, [
    runId('resume'),
  ]);
  const wo = await seed('first', 'failed', false);
  await tick();
  await tick();
  expect(fireCalls).toBe(1);
  const fired = await stored('first');
  expect(fired.claim?.completion_evidence).toMatchObject({
    status: 'succeeded',
    successor_run_id: runId(`successor-${runId('first')}`),
  });
  expect(
    (await listM31ExecutionReceiptEventsV2(fired.proposal!.execution_id)).map(
      row => row.adapter_name
    )
  ).toContain('server-overseer-recovery');

  await sql('UPDATE remote_agent_workflow_runs SET working_path=NULL WHERE id IN ($1,$2)', [
    runId('first'),
    runId(`successor-${runId('first')}`),
  ]);
  await seed('later', 'failed', false, path, wo);
  await tick();
  await tick();
  expect((await stored('later')).recovery?.action).toBe('refire_later');
  expect((await stored('later')).claim?.completion_evidence).toMatchObject({
    status: 'succeeded',
    successor_run_id: runId(`successor-${runId('later')}`),
  });
  expect(fireCalls).toBe(2);

  // The server transport runs the real workflow executor. The fixture has only a
  // local bash node and supplies sinks for the Web adapter's output.
  await sql('UPDATE remote_agent_workflow_runs SET working_path=NULL WHERE id IN ($1,$2)', [
    runId('later'),
    runId(`successor-${runId('later')}`),
  ]);
  await seed('server-resume');
  let drained: () => void = () => undefined;
  const finished = new Promise<void>(resolve => {
    drained = resolve;
  });
  const webOutput = {
    sendMessage: async () => {},
    sendStructuredEvent: async () => {},
    setConversationDbId: () => {},
    setupEventBridge: () => drained,
    getPlatformType: () => 'web',
    getStreamingMode: () => 'batch',
  } as unknown as WebAdapter;
  const startupTransport = registerApiRoutes(
    new OpenAPIHono(),
    webOutput,
    new ConversationLockManager()
  );
  await tick(github, startupTransport);
  await finished;
  expect(
    (await listRunEventsForOverseer(runId('server-resume'))).some(
      row => row.event_type === 'overseer_recovery_resumed'
    )
  ).toBe(true);
  let calls = 0;
  await seed('competing', 'running', false, join(home, 'other'));
  const blocked = await dispatchGuardedWoRun({
    woId: 'WO-RECOVERY-COMPETING-01',
    dispatch: async () => ++calls,
  });
  expect(blocked).toMatchObject({ ok: false, error: 'duplicate_wo_live' });
  const moved = await dispatchGuardedWoRun({
    woId: 'WO-RECOVERY-FIRST-01',
    revalidate: async () => false,
    dispatch: async () => ++calls,
  });
  expect(moved).toMatchObject({ ok: false, error: 'recovery_target_changed' });
  const serverTransport = registerApiRoutes(
    new OpenAPIHono(),
    {} as WebAdapter,
    new ConversationLockManager()
  );
  for (const [woId, targetOk] of [
    ['WO-RECOVERY-COMPETING-01', true],
    ['WO-RECOVERY-FIRST-01', false],
  ] as const) {
    const platformId = `guarded-${woId}`;
    expect(
      await serverTransport.fire({
        runId: runId('different-predecessor'),
        woId,
        codebaseId: 'codebase',
        workflowName: WORKFLOW,
        workflowRevision,
        baseSha: base,
        platformId,
        message: `WO_ID=${woId}`,
        revalidate: async () => targetOk,
      })
    ).toBeNull();
    const { rows } = await getDatabase().query(
      'SELECT id FROM remote_agent_conversations WHERE platform_conversation_id=$1',
      [platformId]
    );
    expect(rows).toHaveLength(0);
  }
  expect(calls).toBe(0);
});

test('POST /run refuses the same WO while Overseer recovery is paused before persistence', async () => {
  const woId = await seed('admission-race');
  const conversationId = 'admission-race-post';
  const conversation = await getOrCreateConversation('web', conversationId);
  await sql(
    "UPDATE remote_agent_conversations SET codebase_id='codebase', title='Fixture' WHERE id=$1",
    [conversation.id]
  );
  const app = new OpenAPIHono();
  const locks = new ConversationLockManager();
  // Keep POST's handler queued if it is incorrectly admitted. The HTTP response
  // itself must refuse the competing request before it reaches the queue.
  const occupied = Promise.withResolvers<void>();
  await locks.acquireLock(conversationId, () => occupied.promise);
  registerApiRoutes(
    app,
    { setConversationDbId: () => {}, emitLockEvent: () => {} } as unknown as WebAdapter,
    locks
  );
  const entered = Promise.withResolvers<void>();
  const persist = Promise.withResolvers<void>();
  resumeCompletes = false;
  const recovery = tick(github, {
    ...transport,
    async resume(run, workflow, activate) {
      entered.resolve();
      await persist.promise;
      await transport.resume(run, workflow, activate);
    },
  });
  const post = async (): Promise<Response> => {
    await Promise.race([
      entered.promise,
      recovery.then(() => {
        throw new Error('recovery did not reach persistence');
      }),
    ]);
    try {
      return await app.request(`/api/workflows/${WORKFLOW}/run`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ conversationId, message: `WO_ID=${woId}` }),
      });
    } finally {
      persist.resolve();
    }
  };
  try {
    const [response] = await Promise.all([post(), recovery]);
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({
      accepted: false,
      error: 'wo_admission_in_progress',
    });
    expect(locks.getStats().queuedTotal).toBe(0);
    const { rows } = await getDatabase().query<{ id: string; status: string }>(
      'SELECT id, status FROM remote_agent_workflow_runs WHERE user_message = $1',
      [`WO_ID=${woId}`]
    );
    expect(rows).toEqual([{ id: runId('admission-race'), status: 'running' }]);
  } finally {
    if (locks.getStats().queuedTotal === 0) occupied.resolve();
  }
});

test('a queued POST /run holds admission against the Overseer refire transport', async () => {
  const workflowName = 'admission-fixture';
  const woId = 'WO-RECOVERY-QUEUED-01';
  const conversationId = 'admission-queued-post';
  const message = `WO_ID=${woId}`;
  writeFileSync(
    join(path, '.archon', 'workflows', `${workflowName}.yaml`),
    `name: ${workflowName}
description: Queued admission fixture
interactive: true
run_authority:
  required: true
  spec_repository: thinmansoftware/bdc-xo
  spec_revision: main
  spec_paths: ['docs/work-orders/{WO_ID}.md']
worktree:
  enabled: false
nodes:
  - id: verify
    bash: echo verified
`
  );
  const conversation = await getOrCreateConversation('web', conversationId);
  await sql(
    "UPDATE remote_agent_conversations SET codebase_id='codebase', cwd=$1, title='Fixture' WHERE id=$2",
    [path, conversation.id]
  );
  const app = new OpenAPIHono();
  const locks = new ConversationLockManager();
  const occupied = Promise.withResolvers<void>();
  const handled = Promise.withResolvers<void>();
  await locks.acquireLock(conversationId, () => occupied.promise);
  const recovery = registerApiRoutes(
    app,
    {
      emitLockEvent: (_id: string, locked: boolean) => {
        if (!locked) handled.resolve();
      },
      sendMessage: async () => {},
      setConversationDbId: () => {},
      getPlatformType: () => 'web',
      getStreamingMode: () => 'batch',
    } as unknown as WebAdapter,
    locks
  );
  try {
    const response = await app.request(`/api/workflows/${workflowName}/run`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ conversationId, message }),
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ accepted: true, status: 'queued-conversation' });
    const tierResponse = await app.request('/api/conversations', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        codebaseId: 'codebase',
        message: `/workflow run ${workflowName} ${message}`,
      }),
    });
    expect(tierResponse.status).toBe(409);
    expect(await tierResponse.json()).toMatchObject({
      dispatched: false,
      error: 'wo_admission_in_progress',
    });
    let revalidationCalls = 0;
    expect(
      await recovery.fire({
        runId: runId('no-predecessor'),
        codebaseId: 'codebase',
        workflowName: WORKFLOW,
        workflowRevision,
        baseSha: base,
        platformId: 'admission-queued-refire',
        woId,
        message,
        revalidate: async () => {
          revalidationCalls++;
          return false;
        },
      })
    ).toBeNull();
    expect(revalidationCalls).toBe(0);
  } finally {
    occupied.resolve();
    if (locks.getStats().queuedTotal > 0) await handled.promise;
  }
  const { rows } = await getDatabase().query(
    "SELECT workflow_name, json_extract(metadata, '$.admitted_wo_id') AS wo_id FROM remote_agent_workflow_runs WHERE user_message = $1",
    [message]
  );
  expect(rows).toEqual([{ workflow_name: workflowName, wo_id: woId }]);
});

test('an expired dispatch cannot persist a run or release its replacement reservation', async () => {
  const woId = 'WO-RECOVERY-EXPIRED-01';
  const conversation = await getOrCreateConversation('web', 'expired-admission');
  const createRun = () =>
    createWorkflowRun({
      workflow_name: WORKFLOW,
      conversation_id: conversation.id,
      user_message: `WO_ID=${woId}`,
    });
  const entered = Promise.withResolvers<void>();
  const continueStaleDispatch = Promise.withResolvers<void>();
  const stale = dispatchGuardedWoRun({
    woId,
    async dispatch() {
      entered.resolve();
      await continueStaleDispatch.promise;
      return createRun();
    },
  });
  const staleOutcome = stale.then(
    () => null,
    (error: unknown) => error
  );
  try {
    await Promise.race([entered.promise, stale]);
    await sql('UPDATE wo_run_admissions SET expires_at_epoch = 0 WHERE wo_id = $1', [woId]);
    const replacement = await dispatchGuardedWoRun({
      woId,
      async dispatch() {
        continueStaleDispatch.resolve();
        const failure = await staleOutcome;
        expect(failure).toBeInstanceOf(Error);
        expect(String(failure)).toContain('wo_run_admission_expired_or_lost');
        const third = await dispatchGuardedWoRun({ woId, dispatch: createRun });
        expect(third).toMatchObject({ ok: false, error: 'wo_admission_in_progress' });
        return createRun();
      },
    });
    expect(replacement.ok).toBe(true);
    const { rows } = await getDatabase().query(
      'SELECT id FROM remote_agent_workflow_runs WHERE user_message = $1',
      [`WO_ID=${woId}`]
    );
    expect(rows).toHaveLength(1);
  } finally {
    continueStaleDispatch.resolve();
    await staleOutcome;
  }
});

test('WATCH_RECOVERY_02 released stall resumes and final handback stays closed to repair', async () => {
  await seed('stall', 'running');
  await event('stall', 'idle_handoff_overseer', '2020-01-01T00:02:00.000Z');
  await tick();
  expect((await stored('stall')).stages.recovery_observed).toContain(
    'waiting_for_safe_lane_release'
  );
  expect(resumeCalls).toBe(0);
  await sql('UPDATE remote_agent_run_leases SET released_at=$1 WHERE run_id=$2', [
    OLD,
    runId('stall'),
  ]);
  resumeCompletes = false;
  await tick();
  expect(resumeCalls).toBe(1);
  expect(
    (await listRunEventsForOverseer(runId('stall'))).filter(
      row => row.event_type === 'overseer_recovery_resumed'
    )
  ).toHaveLength(1);
  expect((await stored('stall')).claim?.reconciliation_status).toBe('required');
  await tick();
  await finish(runId('stall'));
  await tick();
  expect((await stored('stall')).stages.recovery_closed).toContain('recovered');
  await sql('UPDATE remote_agent_workflow_runs SET working_path=NULL WHERE id=$1', [
    runId('stall'),
  ]);

  await seed('returned', 'running', true, path);
  await event('returned', 'idle_handoff_overseer', '2020-01-01T00:02:00.000Z');
  await event(
    'returned',
    'run_outcome',
    '2020-01-01T00:03:00.000Z',
    {
      event_type: 'run_outcome',
      outcome: 'returned_to_author',
      run_id: runId('returned'),
    },
    'blocked-terminal-gate'
  );
  await sql('UPDATE remote_agent_run_leases SET released_at=$1 WHERE run_id=$2', [
    OLD,
    runId('returned'),
  ]);
  await tick();
  await tick();
  expect(resumeCalls).toBe(1);
  expect(fireCalls).toBe(0);
  const returned = await stored('returned');
  expect(returned.recovery?.blocker).toBe('returned_to_author');
  expect(returned.proposal).toBeNull();
});

test('held repair branch in a node_failed error refuses refire with no open PR', async () => {
  const id = 'held-branch';
  await seed(id, 'failed', false);
  await event(
    id,
    'node_failed',
    '2020-01-01T00:02:00.000Z',
    { error: 'repair_target_branch_held: feat/recovery-fixture is checked out' },
    'checkout-repair-target'
  );

  await tick();
  await tick();

  const blocked = await stored(id);
  expect(blocked.recovery?.action).toBeNull();
  expect(blocked.proposal).toBeNull();
  expect(blocked.stages.recovery_handoff).toBeDefined();
  expect(fireCalls).toBe(0);
  expect(resumeCalls).toBe(0);
});

test('bdc-xo#7161: switch off, a code WO recovery hands off and never fires or resumes', async () => {
  const savedSwitch = process.env.CAULDRON_FOR_CODE;
  delete process.env.CAULDRON_FOR_CODE;
  try {
    process.env.OVERSEER_JUDGE_FIRST = '0';
    // SMART_CAULDRON_HERMETIC=1: the spec read returns null, an unknown class (code).
    await seed('switch-off', 'failed', false);
    await tick();
    await tick();
    expect(fireCalls).toBe(0);
    expect(resumeCalls).toBe(0);
    const held = await stored('switch-off');
    expect(held.stages.recovery_handoff).toBeDefined();
    const [handoffMessage] = await listMessagesByCorrelationId({
      correlationId: held.recovery!.id,
    });
    expect(JSON.parse(handoffMessage!.body).blocker).toBe('cauldron_for_code_off');
    expect(held.claim?.completion_evidence ?? null).toBeNull();
  } finally {
    if (savedSwitch === undefined) delete process.env.CAULDRON_FOR_CODE;
    else process.env.CAULDRON_FOR_CODE = savedSwitch;
  }
});

async function withSwitch<T>(value: string | undefined, body: () => Promise<T>): Promise<T> {
  const savedSwitch = process.env.CAULDRON_FOR_CODE;
  if (value === undefined) delete process.env.CAULDRON_FOR_CODE;
  else process.env.CAULDRON_FOR_CODE = value;
  try {
    return await body();
  } finally {
    if (savedSwitch === undefined) delete process.env.CAULDRON_FOR_CODE;
    else process.env.CAULDRON_FOR_CODE = savedSwitch;
  }
}

async function expectSwitchHandoff(id: string): Promise<void> {
  expect(fireCalls).toBe(0);
  expect(resumeCalls).toBe(0);
  const held = await stored(id);
  expect(held.stages.recovery_handoff).toBeDefined();
  const [handoffMessage] = await listMessagesByCorrelationId({
    correlationId: held.recovery!.id,
  });
  expect(JSON.parse(handoffMessage!.body).blocker).toBe('cauldron_for_code_off');
}

test('bdc-xo#7161: switch off, a stored code pin is refused even though main now declares DOCUMENTATION-ONLY', async () => {
  await withSwitch(undefined, async () => {
    // The run is pinned to SPEC (no class: code); main has since moved to DOC_SPEC.
    await seed('pin-moved');
    const reads = { ...github, readWoSpec: async () => DOC_SPEC };
    await tick(reads);
    await tick(reads);
    await expectSwitchHandoff('pin-moved');
  });
});

test('bdc-xo#7161: switch off, a stored code pin that main still matches is classified from those bytes and refused', async () => {
  await withSwitch(undefined, async () => {
    await seed('pin-code');
    const reads = { ...github, readWoSpec: async () => SPEC };
    await tick(reads);
    await tick(reads);
    await expectSwitchHandoff('pin-code');
  });
});

test('bdc-xo#7161: switch off, a stored DOCUMENTATION-ONLY pin that main still matches recovers', async () => {
  await withSwitch(undefined, async () => {
    await seed('pin-doc', 'failed', true, path, undefined, DOC_SPEC);
    const reads = { ...github, readWoSpec: async () => DOC_SPEC };
    await tick(reads);
    await tick(reads);
    expect(resumeCalls).toBe(1);
    expect(fireCalls).toBe(0);
  });
});

test('bdc-xo#7161: switch on, a stored pin that main no longer matches recovers as before', async () => {
  await withSwitch('on', async () => {
    await seed('pin-on');
    let reads = 0;
    const github2 = {
      ...github,
      readWoSpec: async () => {
        reads++;
        return DOC_SPEC;
      },
    };
    await tick(github2);
    await tick(github2);
    expect(resumeCalls).toBe(1);
    expect(reads).toBe(0);
  });
});

test('bdc-xo#7161: a stored run with no usable spec pin is refused while the switch is off', async () => {
  const readDoc = async (): Promise<string | null> => DOC_SPEC;
  for (const specHash of [
    '',
    'sha256:',
    'not-a-hash',
    `sha256:${'A'.repeat(64)}`,
    undefined as unknown as string,
    null as unknown as string,
  ]) {
    expect(await recoveryRefusedByCauldronForCode('WO-PIN-01', { specHash }, readDoc, {})).toBe(
      true
    );
  }
  expect(
    await recoveryRefusedByCauldronForCode('WO-PIN-01', { specHash: DOC_SPEC_HASH }, readDoc, {})
  ).toBe(false);
  expect(
    await recoveryRefusedByCauldronForCode('WO-PIN-01', { specHash: SPEC_HASH }, readDoc, {})
  ).toBe(true);
  let reads = 0;
  const counted = async (): Promise<string | null> => {
    reads++;
    return null;
  };
  expect(
    await recoveryRefusedByCauldronForCode('WO-PIN-01', { specHash: '' }, counted, {
      CAULDRON_FOR_CODE: 'on',
    })
  ).toBe(false);
  expect(reads).toBe(0);
});

test('WATCH_RECOVERY_03 healthy waits and fresh progress stay out of recovery', async () => {
  for (const status of ['pending', 'paused', 'waiting_provider'])
    await seed(status.replace('_', '-'), status);
  await seed('fresh', 'running', true, path);
  await tick(); // Old silence is seen while the lane still holds custody.
  await event('fresh', 'node_started', new Date(Date.now() - 30 * 60_000).toISOString());
  await sql('UPDATE remote_agent_run_leases SET released_at=$1 WHERE run_id=$2', [
    OLD,
    runId('fresh'),
  ]);
  await tick();
  expect(resumeCalls + fireCalls).toBe(0);
  for (const id of ['pending', 'paused', 'waiting-provider', 'fresh']) {
    expect((await stored(id)).recovery).toBeNull();
  }
});

test('WATCH_RECOVERY_04 a named handoff waits for the exact recipient to address it', async () => {
  await seed('handoff', 'failed', true, join(home, 'unavailable'));
  await tick();
  const pending = await stored('handoff');
  expect(pending.stages.recovery_handoff).toBeDefined();
  const correlationId = pending.recovery!.id;
  const [original] = await listMessagesByCorrelationId({ correlationId });
  expect(original?.recipient).toBe('operator');
  const observer = await createAuthenticatedMessage(
    { kind: 'system', sender: 'overseer' },
    {
      recipient: 'xo',
      task_type: 'agent_message',
      correlation_id: correlationId,
      idempotency_key: 'observer-copy',
      body: 'Observer',
    }
  );
  await acknowledgeMessage({ id: observer.id, principal_id: 'xo' });
  await addressMessage({ id: observer.id, principal_id: 'xo' });
  await acknowledgeMessage({ id: original!.id, principal_id: 'operator' });
  await tick();
  expect((await stored('handoff')).stages.recovery_closed).toBeUndefined();
  await addressMessage({ id: original!.id, principal_id: 'operator' });
  await tick();
  await tick();
  expect((await stored('handoff')).stages.recovery_closed).toContain('owner_accepted');
  expect((await listMessagesByCorrelationId({ correlationId })).map(row => row.id).sort()).toEqual(
    [observer.id, original!.id].sort()
  );
  expect(resumeCalls + fireCalls).toBe(0);
});

test('WATCH_RECOVERY_05 an armed response loss stays fenced after restart and expiry', async () => {
  await seed('throw', 'failed', false);
  fireWillThrow = true;
  await tick();
  const uncertain = await stored('throw');
  expect(fireCalls).toBe(1);
  expect(uncertain.claim).toMatchObject({
    effect_attempt_state: 'armed',
    reconciliation_status: 'required',
  });
  expect(
    (await listM31ExecutionReceiptEventsV2(uncertain.proposal!.execution_id)).map(
      row => row.event_type
    )
  ).toEqual(['permit_issued', 'effect_reserved', 'effect_indeterminate']);
  await sql('UPDATE board_execution_claims SET expires_at=$1 WHERE claim_id=$2', [
    OLD,
    uncertain.claim!.claim_id,
  ]);
  await event('throw', 'node_failed', new Date().toISOString());
  await Promise.all([tick(), tick()]);
  const replay = await stored('throw');
  expect(replay.proposal?.execution_id).toBe(uncertain.proposal?.execution_id);
  expect(replay.claim?.reconciliation_status).toBe('required');
  expect(replay.stages.recovery_closed).toBeUndefined();
  expect(fireCalls).toBe(1);
});

// These fixtures use the production startup transport, including the executor,
// admission guard, M-31 store and claim fencing. The network fixture substitutes
// only Git remote operations and GitHub reads, never a recovery implementation.
async function startupFixture(): Promise<{
  transport: OverseerRecoveryTransport;
  drained: Promise<void>;
  reads: RecoveryGitHubReads;
  restore: () => void;
  providerStarts: () => number;
}> {
  writeFileSync(
    join(path, '.archon', 'workflows', `${WORKFLOW}.yaml`),
    `
name: ${WORKFLOW}
description: Real recovery executor fixture
run_authority:
  required: true
  spec_repository: thinmansoftware/bdc-xo
  spec_revision: main
  spec_paths: ['docs/work-orders/{WO_ID}.md']
nodes:
  - id: verify
    script: await Bun.sleep(1100); console.log('verified')
    runtime: bun
    timeout: 2700000
  - id: evidence
    depends_on: [verify]
    evidence:
      kind: manifest_v2
      required_gates: [verify]
`
  );
  git('add', '.');
  git('commit', '--allow-empty', '-m', 'real executor fixture');
  const discovery = await discoverWorkflowsWithConfig(path, loadConfig);
  workflowRevision = hashWorkflowDefinition(
    discovery.workflows.find(x => x.workflow.name === WORKFLOW)!.workflow
  );
  recoveryNetwork.enabled = true;
  recoveryNetwork.base = base;
  const priorToken = process.env.GITHUB_TOKEN;
  process.env.GITHUB_TOKEN = 'test-only-not-a-credential';
  const fetchSpy = spyOn(globalThis, 'fetch').mockImplementation(async input => {
    const url = String(input);
    if (url.startsWith('https://api.github.com/repos/thinmansoftware/bdc-xo/git/ref/'))
      return Response.json({ object: { sha: 'a'.repeat(40) } });
    if (url.startsWith('https://api.github.com/repos/thinmansoftware/bdc-xo/contents/'))
      return Response.json({ type: 'file', content: Buffer.from(SPEC).toString('base64') });
    throw new Error(`unexpected fixture network request: ${url}`);
  });
  let providerStarts = 0;
  const spawn = Bun.spawn;
  const providerSpy = spyOn(Bun, 'spawn').mockImplementation(((
    command: unknown,
    options?: unknown
  ) => {
    const argv = Array.isArray(command)
      ? command
      : typeof command === 'object' && command !== null && 'cmd' in command
        ? command.cmd
        : [];
    if (Array.isArray(argv) && ['grok', 'claude', 'codex'].includes(String(argv[0]))) {
      providerStarts++;
      return spawn([process.execPath, '-e', 'process.exit(1)'], {
        stdin: 'pipe',
        stdout: 'pipe',
        stderr: 'pipe',
      });
    }
    return Reflect.apply(spawn, Bun, options === undefined ? [command] : [command, options]);
  }) as typeof Bun.spawn);
  const drained = Promise.withResolvers<void>();
  const output = {
    sendMessage: async () => {},
    sendStructuredEvent: async () => {},
    setConversationDbId: () => {},
    setupEventBridge: () => () => drained.resolve(),
    removeOutputCallback: () => {},
    emitLockEvent: () => {},
    getPlatformType: () => 'web',
    getStreamingMode: () => 'batch',
  } as unknown as WebAdapter;
  return {
    transport: registerApiRoutes(new OpenAPIHono(), output, new ConversationLockManager()),
    drained: drained.promise,
    providerStarts: () => providerStarts,
    reads: {
      ...github,
      fireEligibility: async woId => ({
        eligible: true,
        evidence: {
          woId,
          targetRepo: REPO,
          project: 'bdc-harness',
          noOpenOrMergedPr: true,
          specVerifiedAt: OLD,
          expectedSpec: {
            specSource: `github:thinmansoftware/bdc-xo:docs/work-orders/${woId}.md`,
            specRevision: 'a'.repeat(40),
            specHash: SPEC_HASH,
          },
        },
      }),
    },
    restore: () => {
      fetchSpy.mockRestore();
      providerSpy.mockRestore();
      if (priorToken === undefined) delete process.env.GITHUB_TOKEN;
      else process.env.GITHUB_TOKEN = priorToken;
    },
  };
}

async function seedStartup(
  id: string,
  status = 'failed',
  resumable = true,
  wo?: string
): Promise<string> {
  const workOrder = await seed(id, status, resumable, path, wo);
  await sql('UPDATE remote_agent_run_authorities SET spec_source=$1 WHERE run_id=$2', [
    `github:thinmansoftware/bdc-xo:docs/work-orders/${workOrder}.md`,
    runId(id),
  ]);
  const authority = await getRunAuthority(runId(id));
  const dir = join(getRunArtifactsPath('thinmansoftware', 'bdc-harness', runId(id)), 'authority');
  writeFileSync(join(dir, 'run-authority.json'), JSON.stringify(authority));
  return workOrder;
}

test('WATCH_RECOVERY_01a real startup in-place repair preserves the exact run', async () => {
  for (const mode of ['1', '0']) {
    process.env.OVERSEER_JUDGE_FIRST = mode;
    const fixture = await startupFixture();
    const id = `real-resume-${mode}`;
    try {
      await seedStartup(id);
      await tick(fixture.reads, fixture.transport);
      await fixture.drained;
      await tick(fixture.reads, fixture.transport);
      const saved = await stored(id);
      expect(saved.stages.recovery_closed).toContain('recovered');
      expect(saved.claim?.completion_evidence).toMatchObject({
        status: 'succeeded',
        successor_run_id: null,
      });
      expect(saved.claim?.external_effect_reference).toBe(`workflow-run:${runId(id)}`);
      expect(
        (await listRunEventsForOverseer(runId(id))).filter(
          x => x.event_type === 'overseer_recovery_resumed'
        )
      ).toHaveLength(1);
      expect(
        (await listRunEventsForOverseer(runId(id)))
          .filter(x => x.step_name === 'capture-run-scope' && x.event_type === 'node_completed')
          .map(x => x.data.node_output)
      ).toEqual(['scope proven']);
      expect(git('symbolic-ref', '--short', 'HEAD')).toBe('feat/recovery-fixture');
      await sql('UPDATE remote_agent_workflow_runs SET working_path=NULL WHERE id=$1', [runId(id)]);
    } finally {
      fixture.restore();
    }
  }
});

async function realRefire(id: string, later: boolean, workOrder?: string): Promise<void> {
  const wo = workOrder ?? `WO-RECOVERY-${id.toUpperCase()}-01`;
  if (later) {
    await realRefire(`prior-${id}`, false, wo);
    await sql('UPDATE remote_agent_workflow_runs SET working_path=NULL');
  }
  const fixture = await startupFixture();
  try {
    await seedStartup(id, 'failed', false, wo);
    await tick(fixture.reads, fixture.transport);
    expect((await stored(id)).stages.recovery_handoff).toBeUndefined();
    await fixture.drained;
    // The fair watch pass visits a newly persisted successor before revisiting
    // its predecessor. The predecessor's second handler call reconciles it.
    await tick(fixture.reads, fixture.transport);
    await tick(fixture.reads, fixture.transport);
    const saved = await stored(id);
    expect(saved.recovery?.action).toBe(later ? 'refire_later' : 'refire_first');
    expect(saved.stages.recovery_closed).toContain('recovered');
    const receipts = await listM31ExecutionReceiptEventsV2(saved.proposal!.execution_id);
    expect(receipts.filter(x => x.event_type === 'effect_reserved')).toHaveLength(1);
    expect(saved.claim?.completion_evidence?.status).toBe('succeeded');
    expect(saved.claim?.completion_evidence?.successor_run_id).not.toBeNull();
    const successor = String(saved.claim?.completion_evidence?.successor_run_id);
    expect((await getWorkflowRun(successor))?.status).toBe('completed');
    expect(await getRunOutcome(successor)).toMatchObject({
      executionState: 'completed',
      validationState: 'passed',
      deliverableState: 'pr_ready',
    });
    expect(await getRunAuthority(successor)).toMatchObject({
      woId: wo,
      baseBranch: 'dev',
      baseSha: base,
      specHash: SPEC_HASH,
      workflowRevision,
    });
    expect(saved.claim?.external_effect_reference).toBe(`workflow-run:${successor}`);
    expect(receipts.find(x => x.event_type === 'effect_reserved')).toMatchObject({
      adapter_name: 'server-overseer-recovery',
      provider_operation: later ? 'refire_later' : 'refire_first',
    });
    expect(
      (
        await getDatabase().query(
          'SELECT id FROM remote_agent_workflow_runs WHERE parent_conversation_id=(SELECT id FROM remote_agent_conversations WHERE platform_conversation_id=$1)',
          [`overseer-recovery-${saved.proposal!.execution_id}`]
        )
      ).rows
    ).toEqual([{ id: successor }]);
    expect(fireCalls + resumeCalls).toBe(0); // The replacement baseline transport was unused.
  } finally {
    fixture.restore();
  }
}

test('WATCH_RECOVERY_01b first refire uses real guarded startup transport', async () => {
  for (const mode of ['1', '0']) {
    process.env.OVERSEER_JUDGE_FIRST = mode;
    await realRefire(`real-first-${mode}`, false);
    await sql('UPDATE remote_agent_workflow_runs SET working_path=NULL');
  }
});
test('WATCH_RECOVERY_01c later refire admits one successor at its admitted tier', async () => {
  for (const mode of ['1', '0']) {
    process.env.OVERSEER_JUDGE_FIRST = mode;
    await realRefire(`real-later-${mode}`, true);
    await sql('UPDATE remote_agent_workflow_runs SET working_path=NULL');
  }
});

async function releasedStall(signal: string | null): Promise<void> {
  const fixture = await startupFixture();
  try {
    await seedStartup('released', 'running');
    if (signal) await event('released', signal, '2020-01-01T00:02:00.000Z');
    await tick(fixture.reads, fixture.transport);
    expect((await stored('released')).stages.recovery_observed).toContain(
      'waiting_for_safe_lane_release'
    );
    expect((await stored('released')).proposal).toBeNull();
    await sql('UPDATE remote_agent_run_leases SET released_at=$1 WHERE run_id=$2', [
      OLD,
      runId('released'),
    ]);
    await tick(fixture.reads, fixture.transport);
    await fixture.drained;
    await tick(fixture.reads, fixture.transport);
    await tick(fixture.reads, fixture.transport);
    const saved = await stored('released');
    expect(saved.stages.recovery_closed).toContain('recovered');
    expect(saved.claim?.external_effect_reference).toBe(`workflow-run:${runId('released')}`);
    expect(saved.claim?.completion_evidence?.successor_run_id).toBeNull();
    expect(
      (await listRunEventsForOverseer(runId('released'))).filter(
        x => x.event_type === 'overseer_recovery_resumed'
      )
    ).toHaveLength(1);
    expect(
      (await listM31ExecutionReceiptEventsV2(saved.proposal!.execution_id)).filter(
        x => x.event_type === 'effect_reserved'
      )
    ).toHaveLength(1);
  } finally {
    fixture.restore();
  }
}

test('WATCH_RECOVERY_02a idle handoff remains owned until durable safe release', async () => {
  await releasedStall('idle_handoff_overseer');
});
test('WATCH_RECOVERY_02b returned-to-author remains final after release and restart', async () => {
  const fixture = await startupFixture();
  try {
    await seedStartup('final-return', 'running');
    await event('final-return', 'run_outcome', '2020-01-01T00:03:00.000Z', {
      outcome: 'returned_to_author',
      run_id: runId('final-return'),
    });
    await tick(fixture.reads, fixture.transport);
    await sql('UPDATE remote_agent_run_leases SET released_at=$1 WHERE run_id=$2', [
      OLD,
      runId('final-return'),
    ]);
    await tick(fixture.reads, fixture.transport);
    await tick(fixture.reads, fixture.transport); // tick composes a fresh handler each time.
    const saved = await stored('final-return');
    expect(saved.recovery?.blocker).toBe('returned_to_author');
    expect(saved.proposal).toBeNull();
    expect(saved.claim).toBeNull();
    expect(
      (await listRunEventsForOverseer(runId('final-return'))).filter(
        x => x.event_type === 'overseer_recovery_resumed'
      )
    ).toHaveLength(0);
  } finally {
    fixture.restore();
  }
});
test('WATCH_RECOVERY_02c repair handoff uses the same safe-release contract', async () => {
  await releasedStall('repair_handoff_overseer');
});
test('WATCH_RECOVERY_02d older-lane started work uses durable stall evidence', async () => {
  await releasedStall(null);
});

async function expectNoRecovery(id: string): Promise<void> {
  const fixture = await startupFixture();
  try {
    if (id === 'provider' || id === 'human') {
      await seedStartup(id, 'running');
      await sql(
        `INSERT INTO remote_agent_run_outcomes
        (run_id,execution_state,deliverable_state,validation_state,recovery_state,route_state,primary_reason,reason_codes,evidence_refs,updated_at)
        VALUES($1,$2,'none','not_run','not_needed','current','run_running','[]','[]',$3)`,
        [runId(id), id === 'provider' ? 'waiting_provider' : 'paused_human', OLD]
      );
    } else if (id === 'queued') await seedStartup(id, 'pending');
    else {
      await seedStartup(id, 'running');
      if (id === 'progress') {
        await tick(fixture.reads, fixture.transport);
        await sql('UPDATE remote_agent_run_leases SET released_at=$1 WHERE run_id=$2', [
          OLD,
          runId(id),
        ]);
      }
      await event(
        id,
        'node_started',
        new Date(Date.now() - (id === 'healthy' ? 35 : 1) * 60_000).toISOString()
      );
    }
    await tick(fixture.reads, fixture.transport);
    await tick(fixture.reads, fixture.transport);
    const saved = await stored(id);
    expect(saved.recovery).toBeNull();
    expect(saved.proposal).toBeNull();
    expect(saved.stages.recovery_handoff).toBeUndefined();
    expect((await getDatabase().query('SELECT * FROM board_execution_claims')).rows).toHaveLength(
      0
    );
    expect(
      (await getDatabase().query("SELECT * FROM agent_dispatch_messages WHERE sender='overseer'"))
        .rows
    ).toHaveLength(0);
  } finally {
    fixture.restore();
  }
}
test('WATCH_RECOVERY_03a provider wait is not stalled work', async () => {
  await expectNoRecovery('provider');
});
test('WATCH_RECOVERY_03b human pause is not stalled work', async () => {
  await expectNoRecovery('human');
});
test('WATCH_RECOVERY_03c queued never-started work is ineligible', async () => {
  await expectNoRecovery('queued');
});
test('WATCH_RECOVERY_03d open node within its budget stays healthy', async () => {
  await expectNoRecovery('healthy');
});
test('WATCH_RECOVERY_03e fresh progress clears the released stall', async () => {
  await expectNoRecovery('progress');
});

const hash = (value: unknown): string =>
  createHash('sha256').update(canonicalStringify(value)).digest('hex');

// Seed a genuinely stored admission using the public M-31 store APIs. This is
// fixture data, not a substituted admission, permit or recovery implementation.
async function admit(
  id: string,
  options: {
    actor?: string;
    scope?: string;
    policy?: string;
    verifier?: string;
    openCase?: boolean;
  } = {}
) {
  const authority = (await getRunAuthority(runId(id)))!;
  const events = (await listRunEventsForOverseer(runId(id))).sort(
    (a, b) => a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id)
  );
  const failure = events.find(x => x.event_type === 'node_failed')!;
  const target: M31WorkflowRunTargetV2 = {
    target_kind: 'workflow_run',
    repository: REPO,
    run_id: runId(id),
    wo_id: authority.woId,
    workflow_name: WORKFLOW,
    codebase_id: 'codebase',
    status: 'failed',
    event_tip: hash(events.at(-1)),
    head_sha: git('rev-parse', 'HEAD'),
    base_sha: base,
  };
  const scopeDigest = hash(authority);
  const identity = {
    runId: runId(id),
    eventId: failure.id,
    repository: REPO,
    woId: authority.woId,
    targetDigest: targetDigestV2(target),
    action: 'repair',
  };
  const digest = hash(identity);
  const caseId = `m31v2-proposal-${digest.slice(0, 8)}-${digest.slice(8, 12)}-${digest.slice(12, 16)}-${digest.slice(16, 20)}-${digest.slice(20, 32)}`;
  const recovery = {
    ...identity,
    id: caseId,
    scopeDigest,
    blocker: null,
    event: {
      id: failure.id,
      event_type: failure.event_type,
      step_name: failure.step_name,
      created_at: failure.created_at,
    },
  };
  const evidencePath = join(
    getRunArtifactsPath('thinmansoftware', 'bdc-harness', runId(id)),
    'overseer',
    `${caseId}.json`
  );
  mkdirSync(join(getRunArtifactsPath('thinmansoftware', 'bdc-harness', runId(id)), 'overseer'), {
    recursive: true,
  });
  const receipt = await captureRepairSalvage(
    {
      repository: REPO,
      wo_id: authority.woId,
      source_target_kind: 'workflow_run',
      source_target_key: targetKeyV2(target),
      source_target_digest: targetDigestV2(target),
      source_run_id: runId(id),
      worktree_path: path,
      artifact_kind: 'git_object',
      git_object_format: 'sha1',
      git_object_id: target.head_sha,
      patch_path: null,
      patch_sha256: null,
      scope_digest: scopeDigest,
    },
    {
      now: async () => new Date().toISOString(),
      verifySalvage: async () => {
        git('cat-file', '-e', `${target.head_sha}^{commit}`);
        return { verified_at: new Date().toISOString() };
      },
      persistSalvageReceipt: async receipt => {
        writeFileSync(evidencePath, canonicalStringify({ recovery, target, receipt }));
      },
    }
  );
  const blob = git('hash-object', '-w', '--', evidencePath);
  const snapshotId = caseId.replace('proposal', 'snapshot');
  const chain = await getM31ChainAssessmentV2(REPO);
  const previous = chain.tip_snapshot_id ? await getM31SnapshotV2(chain.tip_snapshot_id) : null;
  await registerM31SnapshotV2({
    snapshot_id: snapshotId,
    repository: REPO,
    capture_started_at: receipt.captured_at,
    predecessor_snapshot_id: previous?.snapshot_id,
    predecessor_evidence_git_blob: previous?.evidence_git_blob,
    capture_completed_at: receipt.verified_at,
    operator_actor: 'overseer-service',
    operator_model: 'fixture',
    read_only_query_method: 'workflow-store-and-git',
    targets: [
      {
        target,
        evidence_artifact_path: evidencePath,
        git_object_format: 'sha1',
        evidence_git_blob: blob,
        observed_at: receipt.verified_at,
      },
    ],
    evidence_artifact_path: evidencePath,
    git_object_format: 'sha1',
    evidence_git_blob: blob,
  });
  const proposal = await createM31ActionProposalV2({
    proposal_id: caseId,
    repository: REPO,
    target,
    snapshot_id: snapshotId,
    evidence_path: evidencePath,
    action_kind: 'REPAIR',
    action_parameters: { action: 'repair', scope_digest: options.scope ?? scopeDigest },
    actor: options.actor ?? 'overseer-service',
    policy_digest: options.policy ?? 'a'.repeat(64),
    verifier_registry_digest: options.verifier ?? 'b'.repeat(64),
  });
  if (!proposal.ok) throw new Error(`fixture admission refused: ${proposal.failure}`);
  if (options.openCase)
    await recordOverseerRecoveryStage(runId(id), authority.woId, 'case', JSON.stringify(recovery));
  return proposal.value;
}

async function priorJudge(kind: 'verdict' | 'claimed' | 'tier_refused'): Promise<void> {
  const label = kind.replace('_', '-');
  const fixture = await startupFixture();
  try {
    const wo = await seedStartup(label);
    if (kind === 'tier_refused') {
      await admit(label, { openCase: true });
      await sql(
        "INSERT INTO overseer_actions(id,run_id,wo_id,class,action,result) VALUES($1,$2,$3,'judge','tier_refused','fixture refusal')",
        [crypto.randomUUID(), runId(label), wo]
      );
    } else
      await sql(
        'INSERT INTO overseer_verdicts(id,run_id,wo_id,status,verdict) VALUES($1,$2,$3,$4,$5)',
        [crypto.randomUUID(), runId(label), wo, kind, kind === 'verdict' ? 'observe' : null]
      );
    expect((await listRunsForOverseerWatch(true)).some(x => x.id === runId(label))).toBe(true);
    await tick(fixture.reads, fixture.transport);
    await fixture.drained;
    await tick(fixture.reads, fixture.transport);
    const saved = await stored(label);
    expect(saved.stages.recovery_closed).toContain('recovered');
    expect(saved.claim?.completion_evidence?.status).toBe('succeeded');
    expect(
      (await listM31ExecutionReceiptEventsV2(saved.proposal!.execution_id)).filter(
        x => x.event_type === 'effect_reserved'
      )
    ).toHaveLength(1);
  } finally {
    fixture.restore();
  }
}
test('WATCH_RECOVERY_01d prior persisted judge verdict does not grant or block recovery', async () => {
  await priorJudge('verdict');
});
test('WATCH_RECOVERY_01e existing judge claim does not block independently admitted recovery', async () => {
  await priorJudge('claimed');
});
test('WATCH_RECOVERY_01f independently open case survives a later tier refusal', async () => {
  await priorJudge('tier_refused');
});

async function expectNamedHandoff(id: string, reason?: string): Promise<void> {
  const saved = await stored(id);
  expect(saved.stages.recovery_handoff).toBeDefined();
  expect(saved.stages.recovery_closed).toBeUndefined();
  const messages = await listMessagesByCorrelationId({ correlationId: saved.recovery!.id });
  const named = messages.filter(x => x.recipient === 'operator');
  expect(named).toHaveLength(1);
  expect(JSON.parse(named[0]!.body)).toMatchObject({
    case_id: saved.recovery!.id,
    run_id: runId(id),
    next_action: expect.any(String),
    ...(reason ? { blocker: reason } : {}),
  });
  expect((await listRunsForOverseerWatch(true)).some(x => x.id === runId(id))).toBe(true);
}

async function priorVerdict(id: string): Promise<void> {
  const authority = (await getRunAuthority(runId(id)))!;
  await sql(
    "INSERT INTO overseer_verdicts(id,run_id,wo_id,status,verdict) VALUES($1,$2,$3,'verdict','observe')",
    [crypto.randomUUID(), runId(id), authority.woId]
  );
}

async function refusal(kind: 'missing' | 'scope' | 'actor' | 'policy' | 'verifier'): Promise<void> {
  for (const mode of ['1', '0']) {
    process.env.OVERSEER_JUDGE_FIRST = mode;
    const fixture = await startupFixture();
    const id = `refused-${kind}-${mode}`;
    try {
      await seedStartup(id);
      await priorVerdict(id);
      await admit(id, {
        actor: kind === 'actor' ? 'wrong-actor' : undefined,
        scope: kind === 'scope' ? 'c'.repeat(64) : undefined,
        policy: kind === 'policy' || kind === 'missing' ? 'c'.repeat(64) : undefined,
        verifier: kind === 'verifier' ? 'c'.repeat(64) : undefined,
      });
      // 04a uses a non-issuable proposal to prove prepare returns no permit
      // and authorizeAction is never reached. 04i additionally pins the reason.
      await tick(fixture.reads, fixture.transport);
      const reason =
        kind === 'actor'
          ? 'recovery_actor_mismatch'
          : kind === 'scope'
            ? 'recovery_target_changed'
            : kind === 'policy'
              ? 'policy_digest_mismatch'
              : kind === 'verifier'
                ? 'verifier_registry_mismatch'
                : undefined;
      await expectNamedHandoff(id, reason);
      if (kind === 'missing')
        expect(
          (
            await getDatabase().query(
              "SELECT id FROM overseer_actions WHERE run_id=$1 AND action='recovery_authorization'",
              [runId(id)]
            )
          ).rows
        ).toHaveLength(0);
      if (kind === 'policy' || kind === 'verifier') {
        const dispositions = await getDatabase().query<{ result: string }>(
          "SELECT result FROM overseer_actions WHERE run_id=$1 AND action='repair_refire'",
          [runId(id)]
        );
        expect(dispositions.rows.map(x => JSON.parse(x.result).reason)).toContain(reason);
      }
      const before = await stored(id);
      await tick(fixture.reads, fixture.transport);
      await tick(fixture.reads, fixture.transport);
      expect((await stored(id)).stages.recovery_handoff).toBe(before.stages.recovery_handoff);
      expect(
        (await listM31ExecutionReceiptEventsV2(before.proposal!.execution_id)).filter(
          x => x.event_type === 'effect_reserved'
        )
      ).toHaveLength(0);
      expect(before.claim).toBeNull();
      await sql('UPDATE remote_agent_workflow_runs SET working_path=NULL WHERE id=$1', [runId(id)]);
    } finally {
      fixture.restore();
    }
  }
}
test('WATCH_RECOVERY_04a unavailable permit stops before authorization or reservation', async () => {
  await refusal('missing');
});
test('WATCH_RECOVERY_04c wrong-scope proposal refuses the first card with no effect', async () => {
  await refusal('scope');
});
test('WATCH_RECOVERY_04h wrong actor has its own recovery refusal reason', async () => {
  await refusal('actor');
});
test('WATCH_RECOVERY_04i policy and verifier capability digests independently refuse', async () => {
  await refusal('policy');
  await refusal('verifier');
});

test('WATCH_RECOVERY_04b permit expires at the authorization DB-clock read', async () => {
  for (const mode of ['1', '0']) {
    process.env.OVERSEER_JUDGE_FIRST = mode;
    const fixture = await startupFixture();
    const id = `expired-${mode}`;
    try {
      await seedStartup(id);
      await priorVerdict(id);
      const proposal = await admit(id);
      const db = getDatabase();
      const original = db.query.bind(db);
      let injectedReads = 0;
      const clockSpy = spyOn(db, 'query').mockImplementation(async (statement, params) => {
        if (statement === "SELECT strftime('%Y-%m-%dT%H:%M:%fZ', 'now') AS now") {
          const issued = (
            await original<{ valid_until: string }>(
              "SELECT valid_until FROM overseer_m31_execution_receipts_v2 WHERE execution_id=$1 AND event_type='permit_issued'",
              [proposal.execution_id]
            )
          ).rows[0];
          if (issued && injectedReads === 0) {
            injectedReads++;
            return {
              rows: [{ now: new Date(Date.parse(issued.valid_until) + 1).toISOString() }],
              rowCount: 1,
            } as Awaited<ReturnType<typeof db.query>>;
          }
        }
        return original(statement, params);
      });
      try {
        await tick(fixture.reads, fixture.transport);
      } finally {
        clockSpy.mockRestore();
      }
      const decisions = await getDatabase().query<{ result: string }>(
        "SELECT result FROM overseer_actions WHERE run_id=$1 AND action='recovery_authorization'",
        [runId(id)]
      );
      if (decisions.rows.some(x => JSON.parse(x.result).reason === 'allowed'))
        await fixture.drained;
      expect(injectedReads).toBe(1);
      expect(decisions.rows.map(x => JSON.parse(x.result).reason)).toEqual(['permit_expired']);
      await expectNamedHandoff(id, 'permit_expired');
      expect(
        (await listM31ExecutionReceiptEventsV2(proposal.execution_id)).map(x => x.event_type)
      ).toEqual(['permit_issued']);
      await sql('UPDATE remote_agent_workflow_runs SET working_path=NULL WHERE id=$1', [runId(id)]);
    } finally {
      fixture.restore();
    }
  }
});

async function blockedFixture(id: string, returned = false): Promise<void> {
  for (const mode of ['1', '0']) {
    process.env.OVERSEER_JUDGE_FIRST = mode;
    const fixture = await startupFixture();
    const label = `${id}-${mode}`;
    try {
      await seed(label, 'failed', true, returned ? path : join(home, 'missing-salvage'));
      await priorVerdict(label);
      if (returned)
        await event(label, 'run_outcome', '2020-01-01T00:04:00.000Z', {
          outcome: 'returned_to_author',
          run_id: runId(label),
          repair_round: 5,
        });
      await tick(fixture.reads, fixture.transport);
      await tick(fixture.reads, fixture.transport);
      await expectNamedHandoff(label, returned ? 'returned_to_author' : undefined);
      expect((await stored(label)).proposal).toBeNull();
      expect((await stored(label)).claim).toBeNull();
      await sql('UPDATE remote_agent_workflow_runs SET working_path=NULL WHERE id=$1', [
        runId(label),
      ]);
    } finally {
      fixture.restore();
    }
  }
}
test('WATCH_RECOVERY_04e missing salvage has a stable named handoff', async () => {
  await blockedFixture('salvage');
});
test('WATCH_RECOVERY_04f fifth-round named author return never refires unchanged work', async () => {
  await blockedFixture('fifth', true);
});

test('WATCH_RECOVERY_04d observer delivery and acknowledgement do not accept the named card', async () => {
  for (const mode of ['1', '0']) {
    process.env.OVERSEER_JUDGE_FIRST = mode;
    const id = `acceptance-${mode}`;
    await seed(id, 'failed', true, join(home, 'unavailable'));
    await priorVerdict(id);
    const fixture = await startupFixture();
    try {
      await tick(fixture.reads, fixture.transport);
      const saved = await stored(id);
      const correlationId = saved.recovery!.id;
      const [named] = await listMessagesByCorrelationId({ correlationId });
      const observer = await createAuthenticatedMessage(
        { kind: 'system', sender: 'overseer' },
        {
          recipient: 'xo',
          task_type: 'agent_message',
          correlation_id: correlationId,
          idempotency_key: `observer-${mode}`,
          body: 'Observer',
        }
      );
      await acknowledgeMessage({ id: observer.id, principal_id: 'xo' });
      await addressMessage({ id: observer.id, principal_id: 'xo' });
      await acknowledgeMessage({ id: named!.id, principal_id: 'xo' });
      await tick(fixture.reads, fixture.transport);
      await expectNamedHandoff(id);
      await acknowledgeMessage({ id: named!.id, principal_id: 'operator' });
      await tick(fixture.reads, fixture.transport);
      await expectNamedHandoff(id);
      await addressMessage({ id: named!.id, principal_id: 'operator' });
      await tick(fixture.reads, fixture.transport);
      await tick(fixture.reads, fixture.transport);
      expect((await stored(id)).stages.recovery_closed).toContain('owner_accepted');
      expect((await listMessagesByCorrelationId({ correlationId })).map(x => x.id).sort()).toEqual(
        [observer.id, named!.id].sort()
      );
    } finally {
      fixture.restore();
    }
  }
});

async function guardedRefusal(kind: 'reservation' | 'competitor' | 'target'): Promise<void> {
  const fixture = await startupFixture();
  const wo = await seedStartup('guard-predecessor', 'failed', false);
  let reservation: Awaited<ReturnType<typeof reserveWoRunAdmission>>;
  const original = fireGuard.dispatchGuardedWoRun;
  const observed: unknown[] = [];
  let dispatches = 0;
  let revalidations = 0;
  const observer = spyOn(fireGuard, 'dispatchGuardedWoRun').mockImplementation(async input => {
    const result = await original({
      ...input,
      dispatch: async defer => {
        dispatches++;
        return input.dispatch(defer);
      },
    });
    observed.push(result);
    return result;
  });
  try {
    if (kind === 'reservation') reservation = await reserveWoRunAdmission(wo);
    if (kind === 'competitor')
      await seed('competing-guard', 'running', false, join(home, 'competitor'), wo);
    const before = (await getDatabase().query('SELECT id FROM remote_agent_conversations')).rows;
    expect(
      await fixture.transport.fire({
        runId: runId('guard-predecessor'),
        codebaseId: 'codebase',
        workflowName: WORKFLOW,
        workflowRevision,
        baseSha: base,
        platformId: 'guard-no-conversation',
        woId: wo,
        message: `WO_ID=${wo}`,
        revalidate: async () => {
          revalidations++;
          // Change the persisted target only after the real guard owns its
          // reservation, then re-read that binding rather than returning a stub.
          expect(
            (await getDatabase().query('SELECT wo_id FROM wo_run_admissions WHERE wo_id=$1', [wo]))
              .rows
          ).toHaveLength(1);
          if (kind === 'target')
            await sql('UPDATE remote_agent_run_authorities SET base_sha=$1 WHERE run_id=$2', [
              'c'.repeat(40),
              runId('guard-predecessor'),
            ]);
          return (await getRunAuthority(runId('guard-predecessor')))?.baseSha === base;
        },
      })
    ).toBeNull();
    expect(observed).toHaveLength(1);
    expect(observed[0]).toMatchObject({
      ok: false,
      error:
        kind === 'reservation'
          ? 'wo_admission_in_progress'
          : kind === 'competitor'
            ? 'duplicate_wo_live'
            : 'recovery_target_changed',
    });
    expect(dispatches).toBe(0);
    expect(revalidations).toBe(kind === 'target' ? 1 : 0);
    expect(fixture.providerStarts()).toBe(0);
    expect((await getDatabase().query('SELECT id FROM remote_agent_conversations')).rows).toEqual(
      before
    );
    expect(
      (
        await getDatabase().query(
          "SELECT id FROM remote_agent_workflow_runs WHERE parent_conversation_id NOT IN (SELECT id FROM remote_agent_conversations WHERE platform_conversation_id LIKE 'test-%')"
        )
      ).rows
    ).toHaveLength(0);
    expect(
      (
        await getDatabase().query(
          "SELECT * FROM remote_agent_workflow_events WHERE event_type IN ('node_completed','workflow_completed')"
        )
      ).rows
    ).toHaveLength(0);
  } finally {
    if (reservation) await releaseWoRunAdmission(reservation);
    observer.mockRestore();
    fixture.restore();
  }
}
test('WATCH_RECOVERY_06a existing reservation refuses before dispatch', async () => {
  await guardedRefusal('reservation');
});
test('WATCH_RECOVERY_06b competing live WO refuses before dispatch', async () => {
  await guardedRefusal('competitor');
});
test('WATCH_RECOVERY_06c changed target refuses under the real reservation', async () => {
  await guardedRefusal('target');
});

test('WATCH_RECOVERY_04g a competitor admitted after the case yields failed effect and named handoff', async () => {
  for (const mode of ['1', '0']) {
    process.env.OVERSEER_JUDGE_FIRST = mode;
    const id = `transport-refusal-${mode}`;
    const fixture = await startupFixture();
    const wo = await seedStartup(id, 'failed', false);
    await priorVerdict(id);
    try {
      const reads = {
        ...fixture.reads,
        fireEligibility: async (woId: string) => {
          await seed(`after-admission-${mode}`, 'running', false, join(home, 'competitor'), wo);
          return fixture.reads.fireEligibility(woId);
        },
      };
      await tick(reads, fixture.transport);
      const saved = await stored(id);
      expect(
        (await listM31ExecutionReceiptEventsV2(saved.proposal!.execution_id)).map(x => x.event_type)
      ).toEqual(['permit_issued', 'effect_reserved', 'effect_failed']);
      await expectNamedHandoff(id, 'duplicate_wo_live');
      expect(
        (
          await getDatabase().query(
            "SELECT * FROM remote_agent_conversations WHERE platform_conversation_id LIKE 'overseer-recovery-%'"
          )
        ).rows
      ).toHaveLength(0);
      await sql('UPDATE remote_agent_workflow_runs SET working_path=NULL');
    } finally {
      fixture.restore();
    }
  }
});

async function armFixture(id: string) {
  const proposal = await admit(id, { openCase: true });
  const prepared = await compareAndConsumeM31ProposalV2({
    proposal_id: proposal.proposal_id,
    observation: {
      known: true,
      target: proposal.target,
      policy_digest: proposal.policy_digest,
      verifier_registry_digest: proposal.verifier_registry_digest,
      observed_at: new Date().toISOString(),
    },
  });
  if (!prepared.ok) throw new Error(`fixture permit: ${prepared.failure}`);
  const reserved = await reserveM31ExecutionEffectV2({
    permit: prepared.permit,
    adapter_name: 'server-overseer-recovery',
    provider_operation: 'repair',
    reason: 'fixture_crash',
    evidence: {},
  });
  if (!reserved.ok) throw new Error(`fixture reservation: ${reserved.failure}`);
  const claimed = await acquireRecoveryExecutionClaim({
    repository: REPO,
    wo_id: proposal.target.wo_id,
    execution_id: proposal.execution_id,
    target_digest: proposal.target_digest,
    actor_principal: 'overseer-service',
  });
  if (!claimed.ok) throw new Error(`fixture claim: ${claimed.code}`);
  const armed = await validateRecoveryExecutionFence({
    claim_id: claimed.claim.claim_id,
    execution_fencing_token: claimed.claim.execution_fencing_token,
    actor_principal: 'overseer-service',
  });
  if (!armed.ok) throw new Error(`fixture arm: ${armed.code}`);
  return { proposal, claim: claimed.claim, effectAttemptId: armed.effect_attempt_id };
}

async function fencedReplay(
  kind: 'crash' | 'invalid' | 'mismatch' | 'reference' | 'missing' | 'unverified'
): Promise<void> {
  const fixture = await startupFixture();
  try {
    await seedStartup(kind);
    const armed = await armFixture(kind);
    if (kind === 'invalid' || kind === 'mismatch' || kind === 'unverified') {
      await event(kind, 'overseer_recovery_resumed', new Date().toISOString(), {
        execution_id: armed.proposal.execution_id,
        claim_id: armed.claim.claim_id,
      });
      await finish(runId(kind));
      if (kind !== 'mismatch')
        await sql(
          "UPDATE remote_agent_run_outcomes SET validation_state='indeterminate' WHERE run_id=$1",
          [runId(kind)]
        );
    }
    if (kind !== 'crash') {
      await appendM31ExecutionOutcomeV2({
        execution_id: armed.proposal.execution_id,
        outcome: 'effect_indeterminate',
        reason: 'fixture_uncertainty',
        evidence: kind === 'invalid' ? { status: 'not-a-result' } : { status: 'indeterminate' },
        external_effect_reference: kind === 'reference' ? 'workflow-run:unverified' : null,
      });
    }
    if (kind === 'missing' || kind === 'unverified') {
      const completed = await completeRecoveryExecutionClaim({
        claim_id: armed.claim.claim_id,
        execution_fencing_token: armed.claim.execution_fencing_token,
        effect_attempt_id: armed.effectAttemptId,
        actor_principal: 'overseer-service',
        external_effect_reference: 'workflow-run:missing',
        evidence: {
          status: 'succeeded',
          target_digest: armed.proposal.target_digest,
          evidence_digest: kind === 'missing' ? null : 'c'.repeat(64),
        },
      });
      expect(completed.ok).toBe(true);
    }
    if (kind === 'mismatch')
      await sql('UPDATE remote_agent_run_authorities SET spec_hash=$1 WHERE run_id=$2', [
        `sha256:${'c'.repeat(64)}`,
        runId(kind),
      ]);
    await sql('UPDATE board_execution_claims SET expires_at=$1 WHERE claim_id=$2', [
      OLD,
      armed.claim.claim_id,
    ]);
    await event(kind, 'node_failed', new Date().toISOString());
    await tick(fixture.reads, fixture.transport);
    await tick(fixture.reads, fixture.transport);
    const saved = await stored(kind);
    expect(saved.recovery?.id).toBe(armed.proposal.proposal_id);
    expect(saved.proposal?.execution_id).toBe(armed.proposal.execution_id);
    expect(saved.claim?.claim_id).toBe(armed.claim.claim_id);
    expect(saved.stages.recovery_closed).toBeUndefined();
    const receipts = await listM31ExecutionReceiptEventsV2(armed.proposal.execution_id);
    expect(receipts.filter(x => x.event_type === 'effect_reserved')).toHaveLength(1);
    expect(receipts.filter(x => x.event_type === 'effect_indeterminate')).toHaveLength(1);
    expect(
      receipts.filter(x =>
        ['effect_succeeded', 'effect_reconciled_succeeded'].includes(x.event_type)
      )
    ).toHaveLength(0);
    expect(
      (await listRunEventsForOverseer(runId(kind))).filter(
        x => x.event_type === 'overseer_recovery_resumed'
      )
    ).toHaveLength(['invalid', 'mismatch', 'unverified'].includes(kind) ? 1 : 0);
    await expectNamedHandoff(kind);
  } finally {
    fixture.restore();
  }
}
test('WATCH_RECOVERY_05c persisted arming survives process death before result persistence', async () => {
  await fencedReplay('crash');
});
test('WATCH_RECOVERY_05d invalid and mismatched effect evidence cannot recover', async () => {
  await fencedReplay('invalid');
  await sql('UPDATE remote_agent_workflow_runs SET working_path=NULL');
  await fencedReplay('mismatch');
});
test('WATCH_RECOVERY_05e indeterminate reference counts as zero verified recoveries', async () => {
  await fencedReplay('reference');
});
test('WATCH_RECOVERY_05f completed claims with missing and unverified results never redispatch', async () => {
  await fencedReplay('missing');
  await sql('UPDATE remote_agent_workflow_runs SET working_path=NULL');
  await fencedReplay('unverified');
});

test('WATCH_RECOVERY_05a overlapping real handlers reserve and resume exactly once', async () => {
  const fixture = await startupFixture();
  try {
    await seedStartup('overlap');
    await Promise.all([
      tick(fixture.reads, fixture.transport),
      tick(fixture.reads, fixture.transport),
    ]);
    expect(
      (
        await listMessagesByCorrelationId({ correlationId: (await stored('overlap')).recovery!.id })
      ).map(x => JSON.parse(x.body).blocker)
    ).toEqual([]);
    expect(
      (await listRunEventsForOverseer(runId('overlap'))).filter(
        x => x.event_type === 'overseer_recovery_resumed'
      )
    ).toHaveLength(1);
    await fixture.drained;
    await tick(fixture.reads, fixture.transport);
    await tick(fixture.reads, fixture.transport);
    const saved = await stored('overlap');
    expect(saved.stages.recovery_closed).toContain('recovered');
    expect(
      (await listM31ExecutionReceiptEventsV2(saved.proposal!.execution_id)).filter(
        x => x.event_type === 'effect_reserved'
      )
    ).toHaveLength(1);
    expect(
      (await listRunEventsForOverseer(runId('overlap'))).filter(
        x => x.event_type === 'overseer_recovery_resumed'
      )
    ).toHaveLength(1);
  } finally {
    fixture.restore();
  }
});
test('WATCH_RECOVERY_05b completed success replays exact stored identity without another effect', async () => {
  const fixture = await startupFixture();
  try {
    await seedStartup('success-replay');
    await tick(fixture.reads, fixture.transport);
    await fixture.drained;
    await tick(fixture.reads, fixture.transport);
    const before = await stored('success-replay');
    const receipts = await listM31ExecutionReceiptEventsV2(before.proposal!.execution_id);
    expect(before.stages.recovery_closed).toContain('recovered');
    await event('success-replay', 'node_failed', new Date().toISOString());
    await sql('UPDATE board_execution_claims SET expires_at=$1 WHERE claim_id=$2', [
      OLD,
      before.claim!.claim_id,
    ]);
    await tick(fixture.reads, fixture.transport);
    await tick(fixture.reads, fixture.transport);
    expect((await stored('success-replay')).claim?.completion_evidence).toEqual(
      before.claim?.completion_evidence
    );
    expect(await listM31ExecutionReceiptEventsV2(before.proposal!.execution_id)).toEqual(receipts);
    expect(
      (await listRunEventsForOverseer(runId('success-replay'))).filter(
        x => x.event_type === 'overseer_recovery_resumed'
      )
    ).toHaveLength(1);
  } finally {
    fixture.restore();
  }
});
test('WATCH_RECOVERY_05h external throw after invocation retains armed fence through expiry', async () => {
  const fixture = await startupFixture();
  const external = spyOn(globalThis, 'fetch').mockRejectedValue(
    new Error('fixture network response lost')
  );
  try {
    await seedStartup('adapter-throw', 'failed', false);
    await tick(fixture.reads, fixture.transport);
    const before = await stored('adapter-throw');
    expect(before.claim?.effect_attempt_state).toBe('armed');
    await sql('UPDATE board_execution_claims SET expires_at=$1 WHERE claim_id=$2', [
      OLD,
      before.claim!.claim_id,
    ]);
    await tick(fixture.reads, fixture.transport);
    await tick(fixture.reads, fixture.transport);
    const saved = await stored('adapter-throw');
    expect(saved.claim?.reconciliation_status).toBe('required');
    expect(saved.stages.recovery_closed).toBeUndefined();
    expect(
      (await listM31ExecutionReceiptEventsV2(saved.proposal!.execution_id)).map(x => x.event_type)
    ).toEqual(['permit_issued', 'effect_reserved', 'effect_indeterminate']);
  } finally {
    external.mockRestore();
    fixture.restore();
  }
});

test('WATCH_RECOVERY_05g lost later admission response discovers one stored successor on replay', async () => {
  const wo = 'WO-RECOVERY-LOST-LATER-01';
  await realRefire('lost-prior', false, wo);
  await sql('UPDATE remote_agent_workflow_runs SET working_path=NULL');
  const fixture = await startupFixture();
  let calls = 0;
  const fire = fixture.transport.fire.bind(fixture.transport);
  try {
    await seedStartup('lost-later', 'failed', false, wo);
    const wrapper: OverseerRecoveryTransport = {
      ...fixture.transport,
      async fire(binding) {
        calls++;
        const successor = await fire(binding);
        expect(successor).not.toBeNull();
        expect(await getWorkflowRun(successor!)).not.toBeNull();
        throw new Error('fixture lost admission response after stored successor');
      },
    };
    await tick(fixture.reads, wrapper);
    await fixture.drained;
    const admitted = await stored('lost-later');
    await sql('UPDATE board_execution_claims SET expires_at=$1 WHERE claim_id=$2', [
      OLD,
      admitted.claim!.claim_id,
    ]);
    await event('lost-later', 'node_failed', new Date().toISOString());
    await tick(fixture.reads, wrapper);
    await tick(fixture.reads, wrapper);
    await tick(fixture.reads, wrapper);
    const saved = await stored('lost-later');
    expect(saved.recovery?.action).toBe('refire_later');
    expect(saved.stages.recovery_closed).toContain('recovered');
    expect(calls).toBe(1);
    expect(
      (await listM31ExecutionReceiptEventsV2(saved.proposal!.execution_id)).filter(
        x => x.event_type === 'effect_reserved'
      )
    ).toHaveLength(1);
    expect(saved.claim?.completion_evidence?.successor_run_id).not.toBeNull();
  } finally {
    fixture.restore();
  }
});
