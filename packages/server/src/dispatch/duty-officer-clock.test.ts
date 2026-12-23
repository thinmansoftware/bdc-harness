import { createHash, generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test';
import { rootLogger } from '@archon/paths';
import { closeDatabase, getDatabase, resetDatabase } from '@archon/core/db/connection';
import type { DispatchMessage } from '@archon/core/db/dispatch';
import { normalizeDispatchSubjectKey } from '@archon/core/db/dispatch';
import * as serviceIdentity from '@archon/core/github/service-identity';
import {
  DispatchNonSystemCapability,
  resolveDispatchSenderCapability,
} from '@archon/core/db/dispatch-sender-authority';
import {
  resetSecurityDetectorStateForTests,
  runSecurityDetector,
  type SecurityDetectorResult,
} from './duty-officer-security-detector';
import {
  githubIssueInAllowList,
  githubNudgeEnabled,
  githubToken,
  isTaskmasterBlockerReport,
  parseCoordinatorRoutes,
  isTaskmasterMailbox,
  isTaskmasterSelfPause,
  postGithubIssueComment,
  startDutyOfficerClock,
  stopDutyOfficerClock,
  tickDutyOfficerClock,
  type DutyOfficerClockDeps,
} from './duty-officer-clock';

const APP_ENV_KEYS = [
  'GITHUB_APP_DUTY_OFFICER_ID',
  'GITHUB_APP_DUTY_OFFICER_INSTALLATION_ID',
  'GITHUB_APP_DUTY_OFFICER_PRIVATE_KEY',
  'GITHUB_APP_DUTY_OFFICER_PRIVATE_KEY_PATH',
  'GITHUB_APP_TASKMASTER_ID',
  'GITHUB_APP_TASKMASTER_INSTALLATION_ID',
  'GITHUB_APP_TASKMASTER_PRIVATE_KEY',
  'GITHUB_APP_TASKMASTER_PRIVATE_KEY_PATH',
  'GITHUB_APP_ID',
  'GITHUB_APP_INSTALLATION_ID',
  'GITHUB_APP_PRIVATE_KEY',
  'GITHUB_APP_PRIVATE_KEY_PATH',
] as const;

let savedAppEnv: Record<string, string | undefined> = {};

function captureLogs(): { lines: string[]; restore: () => void } {
  const streamSymbol = Object.getOwnPropertySymbols(rootLogger).find(
    symbol => symbol.description === 'pino.stream'
  );
  if (streamSymbol === undefined) throw new Error('pino.stream symbol missing on rootLogger');
  const stream = (rootLogger as unknown as Record<symbol, { write: (line: string) => void }>)[
    streamSymbol
  ];
  const lines: string[] = [];
  const write = spyOn(stream, 'write').mockImplementation(line => {
    lines.push(String(line));
  });
  return { lines, restore: () => write.mockRestore() };
}

const appIdentity = {
  kind: 'app' as const,
  service: 'duty_officer' as const,
  appId: '4574893',
  installationId: '153295654',
  privateKey: 'PEM_SENTINEL_DO_NOT_LOG',
  poolId: 'app-test',
  distinct: true as const,
};

beforeEach(() => {
  savedAppEnv = {};
  for (const key of APP_ENV_KEYS) {
    savedAppEnv[key] = process.env[key];
    delete process.env[key];
  }
});

test('explicit GitHub nudge switch still requires a usable authenticated identity', () => {
  process.env.DUTY_OFFICER_GH_NUDGE = 'true';
  delete process.env.GH_TOKEN;
  delete process.env.GITHUB_TOKEN;
  expect(githubNudgeEnabled()).toBe(false);
  process.env.GH_TOKEN = '   ';
  expect(githubNudgeEnabled()).toBe(false);
  process.env.GH_TOKEN = 'synthetic-pat';
  expect(githubNudgeEnabled()).toBe(true);
});

function message(overrides: Partial<DispatchMessage> & { id: string }): DispatchMessage {
  return {
    correlation_id: `correlation-${overrides.id}`,
    idempotency_key: `do-${overrides.id}`,
    task_type: 'run_report',
    sender: 'overseer',
    recipient: 'duty-officer',
    body: JSON.stringify({ kind: 'run_report', detail: 'failed' }),
    status: 'queued',
    result_body: null,
    created_at: new Date(0).toISOString(),
    claimed_at: null,
    completed_at: null,
    not_before: null,
    lease_owner: null,
    lease_expires_at: null,
    fencing_token: 0,
    recipient_alias: null,
    motion_id: null,
    motion_revision_sha: null,
    resolved_recipient: null,
    resolved_xo_lease_id: null,
    resolved_xo_fencing_token: null,
    resolved_at: null,
    priority: 'normal',
    task_outcome: null,
    acknowledged_at: null,
    acknowledged_by: null,
    addressed_at: null,
    addressed_by: null,
    escalated_tg_at: null,
    escalated_sms_at: null,
    subject_key: null,
    route_disposition: null,
    supersedes_id: null,
    repeat_reason: null,
    ...overrides,
  };
}

function fakeDeps(queued: DispatchMessage[]): DutyOfficerClockDeps & {
  llm: ReturnType<typeof mock>;
} {
  const terminal = new Set<string>();
  const llm = mock(async () => {
    throw new Error('llm_must_not_run');
  });
  return {
    llm,
    registerWorker: mock(async data => ({
      ...data,
      status: 'available' as const,
      registered_at: new Date(0).toISOString(),
      last_heartbeat_at: new Date(0).toISOString(),
    })),
    heartbeatWorker: mock(async data => ({
      worker_id: data.worker_id,
      host: 'test',
      capabilities: {},
      max_concurrency: 1,
      status: data.status ?? 'available',
      registered_at: new Date(0).toISOString(),
      last_heartbeat_at: new Date(0).toISOString(),
    })),
    listMessages: mock(async ({ recipient }) =>
      recipient === 'duty-officer' || recipient === 'do' ? queued : []
    ),
    claimMessage: mock(async ({ id, worker_id }) => {
      if (terminal.has(id)) return null;
      const found = queued.find(item => item.id === id);
      return found
        ? { ...found, status: 'claimed' as const, lease_owner: worker_id, fencing_token: 1 }
        : null;
    }),
    postResult: mock(async input => {
      terminal.add(input.id);
      const found = queued.find(item => item.id === input.id);
      return found
        ? {
            ...found,
            status: input.status ?? 'done',
            result_body: input.result_body,
            task_outcome: input.task_outcome ?? null,
          }
        : null;
    }),
    releaseMessage: mock(async input => {
      const found = queued.find(item => item.id === input.id);
      return found ? { ...found, status: 'queued' as const, lease_owner: null } : null;
    }),
    createAuthenticatedMessage: mock(async (_context, data) => {
      if (data.subject_key != null) normalizeDispatchSubjectKey(data.subject_key);
      return { id: 'xo-msg' };
    }),
    getCurrentXoLease: mock(async () => null),
    listStaleIssues: mock(async () => {
      throw new Error('github_must_not_run_without_token');
    }),
    postIssueComment: mock(async () => {
      throw new Error('github_must_not_run_without_nudge_flag');
    }),
    judge: mock(async (item: DispatchMessage) => ({
      status: 'ok' as const,
      transport: 'test',
      action: item.task_type === 'run_report' ? ('escalate_xo' as const) : ('hold' as const),
      reason: 'test',
      body: item.body,
      failures: [],
    })),
    securityDetector: mock(async () => null),
  };
}

function relayRecoveryFixture(
  failure:
    | 'before-write'
    | 'after-write'
    | 'stale-fence'
    | 'completion-before-write'
    | 'completion-after-write'
) {
  const source = message({ id: 'generic-relay' });
  const neighbor = message({
    id: 'healthy-mailbox',
    sender: 'taskmaster',
    sender_principal_id: 'system:taskmaster',
    task_type: 'agent_message',
    idempotency_key: 'tm:digest:2026-10-18',
    subject_key: 'digest:2026-10-18',
    body: 'sent=0, parked=0',
  });
  const rows = [source, neighbor];
  const relays = new Map<string, { id: string }>();
  const deps = fakeDeps(rows);
  deps.listMessages = mock(async ({ recipient, status }) =>
    rows
      .filter(row => row.recipient === recipient && row.status === status)
      .map(row => ({ ...row }))
  );
  deps.claimMessage = mock(async (input: Parameters<DutyOfficerClockDeps['claimMessage']>[0]) => {
    const row = rows.find(item => item.id === input.id);
    if (
      !row ||
      row.status !== 'queued' ||
      (row.not_before !== null && Date.parse(row.not_before) > Date.now())
    ) {
      return null;
    }
    row.status = 'claimed';
    row.lease_owner = input.worker_id;
    row.fencing_token++;
    return { ...row };
  });
  deps.releaseMessage = mock(
    async (input: Parameters<DutyOfficerClockDeps['releaseMessage']>[0]) => {
      const row = rows.find(item => item.id === input.id);
      if (
        !row ||
        row.status !== 'claimed' ||
        row.lease_owner !== input.worker_id ||
        row.fencing_token !== input.fencing_token
      ) {
        return null;
      }
      row.status = 'queued';
      row.lease_owner = null;
      row.not_before = input.not_before ?? null;
      return { ...row };
    }
  );
  let completionAttempted = false;
  deps.postResult = mock(async (input: Parameters<DutyOfficerClockDeps['postResult']>[0]) => {
    const row = rows.find(item => item.id === input.id);
    if (
      !row ||
      row.status !== 'claimed' ||
      row.lease_owner !== input.worker_id ||
      row.fencing_token !== input.fencing_token
    ) {
      return null;
    }
    const firstSourceCompletion = row.id === source.id && !completionAttempted;
    if (firstSourceCompletion) {
      completionAttempted = true;
      if (failure === 'completion-before-write') throw new Error('completion database unavailable');
    }
    row.status = input.status ?? 'done';
    row.task_outcome = input.task_outcome ?? null;
    row.result_body = input.result_body;
    if (firstSourceCompletion && failure === 'completion-after-write') {
      throw new Error('completion acknowledgement lost after write');
    }
    return { ...row };
  });
  let attempted = false;
  deps.createAuthenticatedMessage = mock(async (_context, data) => {
    if (!attempted) {
      attempted = true;
      if (failure === 'stale-fence') {
        source.fencing_token++;
        source.lease_owner = 'new-worker';
      }
      if (failure === 'before-write' || failure === 'stale-fence') {
        throw new Error('relay database unavailable');
      }
      if (failure === 'after-write') {
        relays.set(data.idempotency_key, { id: 'durable-xo-relay' });
        throw new Error('relay acknowledgement lost after write');
      }
    }
    if (!relays.has(data.idempotency_key)) {
      relays.set(data.idempotency_key, { id: 'durable-xo-relay' });
    }
    return relays.get(data.idempotency_key);
  });
  return { deps, source, neighbor, relays };
}

const dutyOfficerProcessEnvKeys = ['DUTY_OFFICER_GH_NUDGE', 'GH_TOKEN', 'GITHUB_TOKEN'] as const;

type DutyOfficerProcessEnvKey = (typeof dutyOfficerProcessEnvKeys)[number];

function readDutyOfficerProcessEnv(): Record<DutyOfficerProcessEnvKey, string | undefined> {
  return {
    DUTY_OFFICER_GH_NUDGE: process.env.DUTY_OFFICER_GH_NUDGE,
    GH_TOKEN: process.env.GH_TOKEN,
    GITHUB_TOKEN: process.env.GITHUB_TOKEN,
  };
}

function writeDutyOfficerProcessEnv(
  prior: Record<DutyOfficerProcessEnvKey, string | undefined>
): void {
  for (const key of dutyOfficerProcessEnvKeys) {
    const value = prior[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

// Shared by beforeEach and afterEach. A finally inside one test cannot stick:
// this hook used to delete the three keys after every test and wipe values
// that were already set for the Bun process.
let dutyOfficerProcessEnvSnapshot: Record<DutyOfficerProcessEnvKey, string | undefined> = {
  DUTY_OFFICER_GH_NUDGE: undefined,
  GH_TOKEN: undefined,
  GITHUB_TOKEN: undefined,
};

beforeEach(() => {
  dutyOfficerProcessEnvSnapshot = readDutyOfficerProcessEnv();
});

afterEach(() => {
  stopDutyOfficerClock();
  resetSecurityDetectorStateForTests();
  delete process.env.DUTY_OFFICER_SECURITY_SCAN_REPOS;
  delete process.env.DUTY_OFFICER_SECURITY_DETECTOR_INTERVAL_MS;
  delete process.env.DUTY_OFFICER_SECURITY_DETECTOR_ERROR_BACKOFF_MS;
  delete process.env.DUTY_OFFICER_CLOCK_ENABLED;
  writeDutyOfficerProcessEnv(dutyOfficerProcessEnvSnapshot);
  delete process.env.DUTY_OFFICER_GH_REPO;
  delete process.env.DUTY_OFFICER_SECURITY_DETECTOR_TIMEOUT_MS;
  delete process.env.ARCHON_BUILD_SHA;
  delete process.env.DUTY_OFFICER_SECURITY_DETECTOR_ARMED_AT;
  serviceIdentity.clearServiceGitHubTokenCache();
  for (const key of APP_ENV_KEYS) {
    if (savedAppEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedAppEnv[key];
  }
});

const priorDetectorResult: SecurityDetectorResult = {
  verdict: 'observation_error',
  reasons: [{ code: 'scan_unavailable' }],
  evaluated_at: '2026-09-23T12:00:00.000Z',
  marker_home: 1,
  wrote: [],
  last_error: 'scan_fetch_failed',
};

function registeredDetector(deps: DutyOfficerClockDeps, call = -1): Record<string, unknown> {
  const calls = (
    deps.registerWorker as unknown as {
      mock: { calls: [Parameters<DutyOfficerClockDeps['registerWorker']>[0]][] };
    }
  ).mock.calls;
  return calls.at(call)![0].capabilities.security_detector as Record<string, unknown>;
}

async function seedDetector(): Promise<DutyOfficerClockDeps> {
  const deps = fakeDeps([]);
  process.env.ARCHON_BUILD_SHA = 'prior-build';
  deps.now = () => new Date(priorDetectorResult.evaluated_at);
  deps.securityDetector = mock(async () => priorDetectorResult);
  await tickDutyOfficerClock(deps);
  return deps;
}

function httpTaskmasterLabel(mode: 'off' | 'warn' | 'enforce') {
  const oldMode = process.env.DISPATCH_SENDER_AUTH_MODE;
  const oldRegistry = process.env.DISPATCH_PRINCIPALS_JSON;
  const token = 'synthetic-taskmaster-label-token';
  try {
    process.env.DISPATCH_SENDER_AUTH_MODE = mode;
    process.env.DISPATCH_PRINCIPALS_JSON = JSON.stringify([
      {
        credential_id: 'fixture-credential',
        principal_id: 'fixture_principal',
        token_sha256: createHash('sha256').update(token).digest('hex'),
        status: 'active',
        send_as: ['taskmaster'],
        receive_as: [],
        roles: ['send'],
      },
    ]);
    const issued = DispatchNonSystemCapability.fromHttpRequest({
      requested_sender: 'taskmaster',
      ...(mode === 'enforce' ? { principal_id: 'fixture_principal', token } : {}),
    });
    return resolveDispatchSenderCapability(issued.capability);
  } finally {
    if (oldMode === undefined) delete process.env.DISPATCH_SENDER_AUTH_MODE;
    else process.env.DISPATCH_SENDER_AUTH_MODE = oldMode;
    if (oldRegistry === undefined) delete process.env.DISPATCH_PRINCIPALS_JSON;
    else process.env.DISPATCH_PRINCIPALS_JSON = oldRegistry;
  }
}

describe('Taskmaster shortcut provenance', () => {
  test.each([undefined, null, 'fixture_principal', 'board:xo', 'system:overseer'])(
    'plain Taskmaster labels with principal %s cannot enter internal shortcuts',
    principal => {
      const item = message({
        id: 'non-system-taskmaster',
        sender: 'taskmaster',
        sender_principal_id: principal,
        idempotency_key: 'tm:blocker_report:external',
        correlation_id: 'tm-self-pause-external',
      });
      expect(isTaskmasterMailbox(item)).toBe(false);
      expect(isTaskmasterBlockerReport(item)).toBe(false);
      expect(isTaskmasterSelfPause(item)).toBe(false);
    }
  );

  test('genuine system Taskmaster digest, blocker and self-pause signals remain recognized', () => {
    const item = message({
      id: 'system-taskmaster',
      sender: 'taskmaster',
      sender_principal_id: 'system:taskmaster',
      idempotency_key: 'tm:digest:2026-10-18',
    });
    expect(isTaskmasterMailbox(item)).toBe(true);
    expect(isTaskmasterBlockerReport(item)).toBe(false);
    expect(isTaskmasterSelfPause(item)).toBe(false);
    expect(
      isTaskmasterBlockerReport({ ...item, idempotency_key: 'tm:blocker_report:internal' })
    ).toBe(true);
    expect(isTaskmasterSelfPause({ ...item, idempotency_key: 'tm:self-pause:internal' })).toBe(
      true
    );
  });

  test.each(['off', 'warn', 'enforce'] as const)(
    'supported HTTP capability in %s mode uses generic handling despite the Taskmaster label',
    async mode => {
      const bound = httpTaskmasterLabel(mode);
      expect(bound.sender).toBe('taskmaster');
      expect(bound.sender_principal_id).toBe(mode === 'enforce' ? 'fixture_principal' : null);
      const deps = fakeDeps([
        message({
          id: 'external-digest',
          ...bound,
          task_type: 'agent_message',
          idempotency_key: 'tm:digest:external',
        }),
        message({
          id: 'external-blocker',
          ...bound,
          task_type: 'agent_message',
          idempotency_key: 'tm:blocker_report:external',
        }),
      ]);
      deps.judge = mock(async () => ({
        status: 'ok' as const,
        action: 'hold' as const,
        reason: 'generic_hold',
        body: '',
        failures: [],
      }));
      await tickDutyOfficerClock(deps);
      expect(deps.judge).toHaveBeenCalledTimes(2);
      expect(deps.releaseMessage).toHaveBeenCalledTimes(2);
      expect(deps.postResult).not.toHaveBeenCalled();
      expect(deps.createAuthenticatedMessage).not.toHaveBeenCalled();
    }
  );
});

describe('duty officer nudge delivery evidence', () => {
  test.each([
    'missing-subject',
    'malformed-subject',
    'disabled',
    'missing-identity',
    'foreign-repository',
    'adapter-refused',
    'adapter-unconfirmed',
  ])('generic nudge %s is held without a success receipt', async scenario => {
    process.env.DUTY_OFFICER_GH_NUDGE = 'true';
    process.env.GH_TOKEN = 'synthetic-pat';
    delete process.env.GITHUB_TOKEN;
    const item = message({
      id: 'nudge-refusal',
      task_type: 'agent_message',
      subject_key: 'gh:thinmansoftware/bdc-xo#2274',
      body: JSON.stringify({ next_step: 'continue existing work' }),
    });
    const deps = fakeDeps([item]);
    deps.judge = mock(async () => ({
      status: 'ok' as const,
      action: 'nudge' as const,
      reason: 'next_step_known',
      body: '',
      failures: [],
    }));
    deps.listStaleIssues = mock(async () => []);
    deps.postIssueComment = mock(async () => true);
    if (scenario === 'missing-subject') item.subject_key = null;
    if (scenario === 'malformed-subject') item.subject_key = 'gh:invalid';
    if (scenario === 'disabled') process.env.DUTY_OFFICER_GH_NUDGE = 'false';
    if (scenario === 'missing-identity') delete process.env.GH_TOKEN;
    if (scenario === 'foreign-repository') item.subject_key = 'gh:foreign/repository#1';
    if (scenario === 'adapter-refused') deps.postIssueComment = mock(async () => false);
    if (scenario === 'adapter-unconfirmed') {
      // Deliberately inject a legacy void adapter to verify fail-closed handling.
      deps.postIssueComment = mock(
        async () => undefined
      ) as unknown as DutyOfficerClockDeps['postIssueComment'];
    }

    await tickDutyOfficerClock(deps);
    expect(deps.postResult).not.toHaveBeenCalled();
    expect(deps.releaseMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        id: item.id,
        worker_id: 'duty-officer-clock',
        fencing_token: 1,
        not_before: expect.any(String),
      })
    );
    expect(deps.postIssueComment).toHaveBeenCalledTimes(scenario.startsWith('adapter-') ? 1 : 0);
  });

  test('generic nudge records success only after an explicitly confirmed cue', async () => {
    process.env.DUTY_OFFICER_GH_NUDGE = 'true';
    process.env.GH_TOKEN = 'synthetic-pat';
    const deps = fakeDeps([
      message({
        id: 'confirmed-nudge',
        task_type: 'agent_message',
        subject_key: 'gh:thinmansoftware/bdc-xo#2274',
      }),
    ]);
    deps.judge = mock(async () => ({
      status: 'ok' as const,
      action: 'nudge' as const,
      reason: 'next_step_known',
      body: '',
      failures: [],
    }));
    deps.listStaleIssues = mock(async () => []);
    let confirmed = false;
    deps.postIssueComment = mock(async () => {
      expect(deps.postResult).not.toHaveBeenCalled();
      confirmed = true;
      return true;
    });
    await tickDutyOfficerClock(deps);
    expect(confirmed).toBe(true);
    expect(deps.releaseMessage).not.toHaveBeenCalled();
    expect(deps.postResult).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'done',
        task_outcome: 'succeeded',
        result_body: JSON.stringify({ disposition: 'cued', transport: null }),
      })
    );
  });

  test('refused generic nudge cannot release a newer claim', async () => {
    process.env.DUTY_OFFICER_GH_NUDGE = 'true';
    process.env.GH_TOKEN = 'synthetic-pat';
    const item = message({ id: 'moved-nudge', subject_key: 'gh:thinmansoftware/bdc-xo#2274' });
    const deps = fakeDeps([item]);
    deps.judge = mock(async () => ({
      status: 'ok' as const,
      action: 'nudge' as const,
      reason: 'next_step_known',
      body: '',
      failures: [],
    }));
    deps.listStaleIssues = mock(async () => []);
    deps.postIssueComment = mock(async () => {
      item.status = 'claimed';
      item.fencing_token = 2;
      item.lease_owner = 'new-worker';
      return false;
    });
    deps.releaseMessage = mock(async input => {
      if (input.fencing_token !== item.fencing_token || input.worker_id !== item.lease_owner)
        return null;
      item.status = 'queued';
      return { ...item };
    });
    await tickDutyOfficerClock(deps);
    expect(deps.releaseMessage).toHaveBeenCalledWith(expect.objectContaining({ fencing_token: 1 }));
    expect(item.status).toBe('claimed');
    expect(item.lease_owner).toBe('new-worker');
    expect(item.fencing_token).toBe(2);
    expect(deps.postResult).not.toHaveBeenCalled();
  });

  test('ambiguous GitHub nudge failure produces neither success nor automatic retry', async () => {
    process.env.DUTY_OFFICER_GH_NUDGE = 'true';
    process.env.GH_TOKEN = 'synthetic-pat';
    const item = message({ id: 'ambiguous-nudge', subject_key: 'gh:thinmansoftware/bdc-xo#2274' });
    const deps = fakeDeps([item]);
    deps.listMessages = mock(async ({ recipient }) =>
      recipient === 'duty-officer' && item.status === 'queued' ? [{ ...item }] : []
    );
    deps.claimMessage = mock(async ({ worker_id }) => {
      item.status = 'claimed';
      item.lease_owner = worker_id;
      item.fencing_token = 1;
      return { ...item };
    });
    deps.judge = mock(async () => ({
      status: 'ok' as const,
      action: 'nudge' as const,
      reason: 'next_step_known',
      body: '',
      failures: [],
    }));
    deps.listStaleIssues = mock(async () => []);
    deps.postIssueComment = mock(async () => {
      throw new Error('GitHub response lost after possible write');
    });
    await tickDutyOfficerClock(deps);
    await tickDutyOfficerClock(deps);
    expect(item.status).toBe('claimed');
    expect(deps.postIssueComment).toHaveBeenCalledTimes(1);
    expect(deps.postResult).not.toHaveBeenCalled();
    expect(deps.releaseMessage).not.toHaveBeenCalled();
  });

  test.each([false, true])(
    'real nudge adapter confirms delivery or an existing marker: %s',
    async existing => {
      process.env.DUTY_OFFICER_GH_NUDGE = 'true';
      process.env.GH_TOKEN = 'synthetic-pat';
      const methods: string[] = [];
      const fetchStub = spyOn(globalThis, 'fetch').mockImplementation(async (_url, options) => {
        const method = options?.method ?? 'GET';
        methods.push(method);
        return new Response(
          JSON.stringify(
            method === 'POST'
              ? { id: 1 }
              : existing
                ? [{ body: '<!-- duty-officer-nudge -->' }]
                : []
          ),
          {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }
        );
      });
      try {
        expect(
          await postGithubIssueComment(
            { owner: 'thinmansoftware', repo: 'bdc-xo', number: 2274 },
            'cue'
          )
        ).toBe(true);
        expect(methods).toEqual(existing ? ['GET'] : ['GET', 'POST']);
      } finally {
        fetchStub.mockRestore();
      }
    }
  );

  test('real nudge adapter refuses disabled and foreign repository requests before fetch', async () => {
    process.env.GH_TOKEN = 'synthetic-pat';
    const fetchStub = spyOn(globalThis, 'fetch').mockImplementation(async () => {
      throw new Error('network_must_not_run');
    });
    try {
      expect(
        await postGithubIssueComment(
          { owner: 'thinmansoftware', repo: 'bdc-xo', number: 2274 },
          'cue'
        )
      ).toBe(false);
      process.env.DUTY_OFFICER_GH_NUDGE = 'true';
      expect(
        await postGithubIssueComment({ owner: 'foreign', repo: 'repository', number: 1 }, 'cue')
      ).toBe(false);
      expect(fetchStub).not.toHaveBeenCalled();
    } finally {
      fetchStub.mockRestore();
    }
  });

  test.each(['disabled', 'identity-revoked', 'repository-changed'])(
    'real nudge adapter rechecks authorization before POST: %s',
    async revoked => {
      process.env.DUTY_OFFICER_GH_NUDGE = 'true';
      process.env.GH_TOKEN = 'synthetic-pat';
      delete process.env.GITHUB_TOKEN;
      const methods: string[] = [];
      const fetchStub = spyOn(globalThis, 'fetch').mockImplementation(async (_url, options) => {
        methods.push(options?.method ?? 'GET');
        if (revoked === 'disabled') process.env.DUTY_OFFICER_GH_NUDGE = 'false';
        if (revoked === 'identity-revoked') delete process.env.GH_TOKEN;
        if (revoked === 'repository-changed')
          process.env.DUTY_OFFICER_GH_REPO = 'foreign/repository';
        return new Response('[]', { status: 200, headers: { 'Content-Type': 'application/json' } });
      });
      try {
        expect(
          await postGithubIssueComment(
            { owner: 'thinmansoftware', repo: 'bdc-xo', number: 2274 },
            'cue'
          )
        ).toBe(false);
        expect(methods).toEqual(['GET']);
      } finally {
        fetchStub.mockRestore();
      }
    }
  );
});

describe('duty officer clock', () => {
  test.each(['before-write', 'after-write', 'completion-before-write'] as const)(
    'generic relay failure %s is held, respects backoff and retries without duplicate delivery',
    async failure => {
      const { deps, source, neighbor, relays } = relayRecoveryFixture(failure);
      const started = Date.now();
      await tickDutyOfficerClock(deps);

      expect(source.status).toBe('queued');
      expect(Date.parse(source.not_before!)).toBeGreaterThanOrEqual(started + 60_000);
      expect(source.task_outcome).toBeNull();
      expect(neighbor.status).toBe('done');
      expect(deps.postResult).toHaveBeenCalledTimes(failure === 'completion-before-write' ? 2 : 1);
      expect(deps.releaseMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          id: source.id,
          worker_id: 'duty-officer-clock',
          fencing_token: 1,
        })
      );
      expect(deps.createAuthenticatedMessage).toHaveBeenCalledTimes(1);
      await tickDutyOfficerClock(deps);
      expect(deps.createAuthenticatedMessage).toHaveBeenCalledTimes(1);

      // Advance the held fixture's eligibility without changing global clocks.
      source.not_before = new Date(Date.now() - 1).toISOString();
      await tickDutyOfficerClock(deps);
      expect(source.status).toBe('done');
      expect(source.task_outcome).toBe('succeeded');
      expect(source.fencing_token).toBe(2);
      expect(relays.size).toBe(1);
      expect([...relays.keys()]).toEqual([`do-clock-escalation:${source.id}`]);
      expect(JSON.parse(source.result_body!).disposition).toBe('escalated_to_xo');
      await tickDutyOfficerClock(deps);
      expect(deps.createAuthenticatedMessage).toHaveBeenCalledTimes(2);
    }
  );

  test('generic relay completion acknowledgement failure cannot reopen completed work', async () => {
    const { deps, source, neighbor, relays } = relayRecoveryFixture('completion-after-write');
    await tickDutyOfficerClock(deps);
    expect(deps.releaseMessage).toHaveBeenCalledWith(
      expect.objectContaining({ id: source.id, worker_id: 'duty-officer-clock', fencing_token: 1 })
    );
    expect(source.status).toBe('done');
    expect(source.task_outcome).toBe('succeeded');
    expect(source.not_before).toBeNull();
    expect(neighbor.status).toBe('done');
    expect(relays.size).toBe(1);
    await tickDutyOfficerClock(deps);
    expect(deps.createAuthenticatedMessage).toHaveBeenCalledTimes(1);
    expect(deps.postResult).toHaveBeenCalledTimes(2);
  });

  test('generic relay failure cannot release a newer claim or report success', async () => {
    const { deps, source, neighbor, relays } = relayRecoveryFixture('stale-fence');
    await tickDutyOfficerClock(deps);
    expect(deps.releaseMessage).toHaveBeenCalledWith(
      expect.objectContaining({ id: source.id, fencing_token: 1 })
    );
    expect(source.status).toBe('claimed');
    expect(source.lease_owner).toBe('new-worker');
    expect(source.fencing_token).toBe(2);
    expect(source.task_outcome).toBeNull();
    expect(source.result_body).toBeNull();
    expect(neighbor.status).toBe('done');
    expect(relays.size).toBe(0);
    expect(deps.postResult).toHaveBeenCalledTimes(1);
  });

  test('fresh deps each tick preserve a missing write token on the error backoff', async () => {
    resetSecurityDetectorStateForTests();
    process.env.DUTY_OFFICER_SECURITY_SCAN_REPOS = 'owner/scan';
    process.env.DUTY_OFFICER_GH_REPO = 'owner/write';
    const interval = 21_600_000;
    const errorBackoff = 60_000;
    process.env.DUTY_OFFICER_SECURITY_DETECTOR_INTERVAL_MS = String(interval);
    process.env.DUTY_OFFICER_SECURITY_DETECTOR_ERROR_BACKOFF_MS = String(errorBackoff);
    const start = Date.parse('2026-09-30T12:00:00Z');
    let tickTime = start;
    const fetchImpl = mock(async (url: string | URL | Request) =>
      Response.json(String(url).includes('/runs?') ? { workflow_runs: [] } : [])
    );
    const writeTokenProvider = mock(async () => null);
    // Mirror createRealDutyOfficerClockDeps: construct detector deps on every invocation.
    const createTickDeps = (): DutyOfficerClockDeps => ({
      ...fakeDeps([]),
      now: () => new Date(tickTime),
      securityDetector: signal =>
        runSecurityDetector(
          {
            fetchImpl: fetchImpl as typeof fetch,
            readToken: async () => 'test-read-token',
            writeTokenProvider,
            now: () => new Date(tickTime),
            buildSha: 'test-build',
          },
          signal
        ),
    });

    const first = createTickDeps();
    await tickDutyOfficerClock(first);
    const prior = registeredDetector(first);
    // runs + the detector-issue lookup + the report-issue lookup (WO-HARNESS-SECURITY-DETECTOR-ALARM-LOOKUP-01).
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    expect(writeTokenProvider).toHaveBeenCalledTimes(1);
    expect(prior.verdict).toBe('observation_error');
    expect(prior.last_error).toBe('app_auth_missing');
    expect(prior.last_run_at).toBe(new Date(start).toISOString());

    tickTime += 30_000;
    const second = createTickDeps();
    await tickDutyOfficerClock(second);
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    expect(writeTokenProvider).toHaveBeenCalledTimes(1);
    expect(registeredDetector(second)).toEqual({
      ...prior,
      last_tick_detector_outcome: 'skipped_throttled',
      last_tick_at: new Date(tickTime).toISOString(),
    });

    tickTime = start + errorBackoff + 1;
    const third = createTickDeps();
    await tickDutyOfficerClock(third);
    expect(fetchImpl).toHaveBeenCalledTimes(6);
    expect(writeTokenProvider).toHaveBeenCalledTimes(2);
    expect(registeredDetector(third).verdict).toBe('observation_error');
    expect(registeredDetector(third).last_run_at).toBe(new Date(tickTime).toISOString());
  });

  test('completed detector evidence survives three throttled ticks and both registrations', async () => {
    const deps = await seedDetector();
    const prior = registeredDetector(deps);
    deps.securityDetector = mock(async () => null);
    process.env.ARCHON_BUILD_SHA = 'new-build';
    for (let tick = 1; tick <= 3; tick++) {
      const now = new Date(Date.parse(priorDetectorResult.evaluated_at) + tick * 900_000);
      deps.now = () => now;
      const before = registeredDetector(deps);
      await tickDutyOfficerClock(deps);
      expect(registeredDetector(deps, -2)).toEqual(before);
      expect(registeredDetector(deps)).toEqual({
        ...prior,
        last_tick_detector_outcome: 'skipped_throttled',
        last_tick_at: now.toISOString(),
      });
    }
  });

  test('timed-out detector increments errors and in-flight skip retains prior evidence', async () => {
    const deps = await seedDetector();
    const prior = registeredDetector(deps);
    let finish!: (result: SecurityDetectorResult | null) => void;
    let signal: AbortSignal | undefined;
    deps.securityDetector = mock(received => {
      signal = received;
      return new Promise<SecurityDetectorResult | null>(resolve => {
        finish = resolve;
      });
    });
    process.env.DUTY_OFFICER_SECURITY_DETECTOR_TIMEOUT_MS = '10';
    deps.now = () => new Date('2026-09-23T18:00:00.000Z');
    try {
      await tickDutyOfficerClock(deps);
      expect(signal?.aborted).toBe(true);
      const timedOut = registeredDetector(deps);
      expect(timedOut).toEqual({
        ...prior,
        error_count: Number(prior.error_count) + 1,
        last_error: 'duty_officer_security_detector_timeout',
        last_tick_detector_outcome: 'timed_out',
        last_tick_at: '2026-09-23T18:00:00.000Z',
      });
      deps.now = () => new Date('2026-09-23T18:15:00.000Z');
      await tickDutyOfficerClock(deps);
      expect(deps.securityDetector).toHaveBeenCalledTimes(1);
      expect(registeredDetector(deps, -2)).toEqual(timedOut);
      expect(registeredDetector(deps)).toEqual({
        ...timedOut,
        last_tick_detector_outcome: 'skipped_in_flight',
        last_tick_at: '2026-09-23T18:15:00.000Z',
      });
    } finally {
      finish({ ...priorDetectorResult, verdict: 'clean' });
      await Promise.resolve();
    }
    // A late result from an aborted run must not replace completed evidence.
    deps.securityDetector = mock(async () => null);
    await tickDutyOfficerClock(deps);
    expect(registeredDetector(deps).verdict).toBe(prior.verdict);
  });

  test('failed detector increments errors while retaining the prior verdict and run time', async () => {
    const deps = await seedDetector();
    const prior = registeredDetector(deps);
    deps.securityDetector = mock(async () => {
      throw new Error('detector_failed');
    });
    await tickDutyOfficerClock(deps);
    expect(registeredDetector(deps)).toEqual({
      ...prior,
      error_count: Number(prior.error_count) + 1,
      last_error: 'detector_failed',
      last_tick_detector_outcome: 'error',
    });
  });

  test('fresh completed detector result replaces the prior evidence', async () => {
    const deps = await seedDetector();
    const prior = registeredDetector(deps);
    process.env.ARCHON_BUILD_SHA = 'fresh-build';
    deps.now = () => new Date('2026-09-23T18:00:00.000Z');
    deps.securityDetector = mock(async () => ({
      verdict: 'clean' as const,
      reasons: [],
      evaluated_at: '2026-09-23T18:00:00.000Z',
      marker_home: 1,
      wrote: [],
    }));
    await tickDutyOfficerClock(deps);
    expect(registeredDetector(deps, -2)).toEqual(prior);
    expect(registeredDetector(deps)).toEqual({
      last_run_at: '2026-09-23T18:00:00.000Z',
      verdict: 'clean',
      reasons: [],
      error_count: 0,
      last_error: null,
      build_sha: 'fresh-build',
      last_tick_detector_outcome: 'completed',
      last_tick_at: '2026-09-23T18:00:00.000Z',
    });
  });

  test('escalates a queued run_report to xo with no LLM and no GitHub call', async () => {
    const queued = [message({ id: 'one' })];
    const deps = fakeDeps(queued);
    const previousGh = process.env.GH_TOKEN;
    const previousGithub = process.env.GITHUB_TOKEN;
    delete process.env.GH_TOKEN;
    delete process.env.GITHUB_TOKEN;

    await tickDutyOfficerClock(deps);
    await tickDutyOfficerClock(deps);

    expect(deps.claimMessage).toHaveBeenCalled();
    expect(deps.createAuthenticatedMessage).toHaveBeenCalledTimes(1);
    const createCall = (
      deps.createAuthenticatedMessage as unknown as { mock: { calls: unknown[][] } }
    ).mock.calls[0];
    expect(createCall[0]).toEqual({ kind: 'system', sender: 'dispatch' });
    expect(createCall[1]).toEqual(
      expect.objectContaining({
        recipient: 'xo',
        task_type: 'agent_message',
        correlation_id: 'correlation-one',
        idempotency_key: 'do-clock-escalation:one',
      })
    );
    expect(deps.postResult).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'one', status: 'done', task_outcome: 'succeeded' })
    );
    expect(deps.llm).not.toHaveBeenCalled();
    expect(deps.listStaleIssues).not.toHaveBeenCalled();
    expect(deps.postIssueComment).not.toHaveBeenCalled();

    if (previousGh !== undefined) process.env.GH_TOKEN = previousGh;
    if (previousGithub !== undefined) process.env.GITHUB_TOKEN = previousGithub;
  });

  test('Test 5: the escalation to xo asks the dispatch DAL to collapse repeats (WO-HARNESS-XO-MAILBOX-LIFECYCLE-01)', async () => {
    const queued = [message({ id: 'collapse-one', subject_key: 'gh:thinmansoftware/bdc-xo#1538' })];
    const deps = fakeDeps(queued);
    delete process.env.GH_TOKEN;
    delete process.env.GITHUB_TOKEN;

    await tickDutyOfficerClock(deps);

    const createCall = (
      deps.createAuthenticatedMessage as unknown as { mock: { calls: unknown[][] } }
    ).mock.calls[0];
    expect(createCall?.[0]).toEqual({ kind: 'system', sender: 'dispatch' });
    expect(createCall?.[1]).toEqual(
      expect.objectContaining({
        recipient: 'xo',
        subject_key: 'gh:thinmansoftware/bdc-xo#1538',
        collapse_repeats: true,
      })
    );
    // A suppressed repeat returns the existing row; the source still completes.
    expect(deps.postResult).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'collapse-one', status: 'done', task_outcome: 'succeeded' })
    );
  });

  test('startDutyOfficerClock is a no-op in test env and when disabled', async () => {
    const deps = fakeDeps([message({ id: 'never' })]);
    const originalNodeEnv = process.env.NODE_ENV;

    startDutyOfficerClock(deps);
    await Bun.sleep(5);
    expect(deps.registerWorker).not.toHaveBeenCalled();

    process.env.NODE_ENV = 'production';
    process.env.DUTY_OFFICER_CLOCK_ENABLED = 'false';
    try {
      startDutyOfficerClock(deps);
      await Bun.sleep(5);
      expect(deps.registerWorker).not.toHaveBeenCalled();
    } finally {
      stopDutyOfficerClock();
      if (originalNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = originalNodeEnv;
    }
  });

  test('GitHub token alone does not nudge; Taskmaster digest is succeeded not held', async () => {
    const queued = [
      message({
        id: 'digest',
        correlation_id: 'tm-journal-digest',
        task_type: 'agent_message',
        sender: 'taskmaster',
        sender_principal_id: 'system:taskmaster',
        subject_key: 'digest:2026-09-18',
        body: 'sent=0, parked=0',
      }),
    ];
    const deps = fakeDeps(queued);
    process.env.GITHUB_TOKEN = 'ghs_test_not_a_nudge_grant';

    await tickDutyOfficerClock(deps);

    expect(deps.createAuthenticatedMessage).not.toHaveBeenCalled();
    expect(deps.postResult).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'digest', status: 'done', task_outcome: 'succeeded' })
    );
    expect(deps.releaseMessage).not.toHaveBeenCalled();
    expect(deps.listStaleIssues).not.toHaveBeenCalled();
    expect(deps.postIssueComment).not.toHaveBeenCalled();
  });

  test('Taskmaster digest is succeeded even when the judge returns nudge', async () => {
    const queued = [
      message({
        id: 'digest-nudge',
        correlation_id: 'tm-journal-digest-nudge',
        task_type: 'agent_message',
        sender: 'taskmaster',
        sender_principal_id: 'system:taskmaster',
        subject_key: 'digest:2026-09-18',
        body: 'sent=0, parked=0',
      }),
    ];
    const deps = fakeDeps(queued);
    deps.judge = mock(async () => ({
      status: 'ok' as const,
      transport: 'test',
      action: 'nudge' as const,
      reason: 'judge_said_nudge',
      body: '',
      failures: [],
    }));

    await tickDutyOfficerClock(deps);

    expect(deps.createAuthenticatedMessage).not.toHaveBeenCalled();
    expect(deps.postResult).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'digest-nudge', status: 'done', task_outcome: 'succeeded' })
    );
    expect(deps.releaseMessage).not.toHaveBeenCalled();
  });

  test('a healthy Taskmaster quota digest cannot be escalated by the judge', async () => {
    const digest = message({
      id: 'quota-healthy',
      sender: 'taskmaster',
      sender_principal_id: 'system:taskmaster',
      task_type: 'agent_message',
      idempotency_key: 'tm:digest:2026-12-02',
      subject_key: 'digest:2026-12-02',
      body: 'Taskmaster daily canary for 2026-12-02: app-y/search remaining 30 of 30.',
    });
    const deps = fakeDeps([digest]);
    deps.judge = mock(async () => ({
      status: 'ok' as const,
      action: 'escalate_xo' as const,
      reason: 'GitHub API quotas exhausted',
      body: 'Search buckets are at cap.',
      failures: [],
    }));

    await tickDutyOfficerClock(deps);

    expect(deps.judge).not.toHaveBeenCalled();
    expect(deps.createAuthenticatedMessage).not.toHaveBeenCalled();
    expect(deps.postResult).toHaveBeenCalledWith(
      expect.objectContaining({ id: digest.id, status: 'done', task_outcome: 'succeeded' })
    );
  });

  test('a flagged quota digest escalates its low marker once without the judge', async () => {
    const alert = 'GITHUB-QUOTA-LOW app-y/core (merge_manager, taskmaster).';
    const digest = message({
      id: 'quota-low',
      sender: 'taskmaster',
      sender_principal_id: 'system:taskmaster',
      task_type: 'agent_message',
      idempotency_key: 'tm:digest:2026-12-02',
      subject_key: 'digest:2026-12-02',
      body: `Taskmaster daily canary for 2026-12-02: ${'summary '.repeat(70)}app-y/core remaining 900 of 15000. ${alert}`,
    });
    const deps = fakeDeps([digest]);

    await tickDutyOfficerClock(deps);

    expect(deps.judge).not.toHaveBeenCalled();
    expect(deps.createAuthenticatedMessage).toHaveBeenCalledTimes(1);
    expect(deps.createAuthenticatedMessage).toHaveBeenCalledWith(
      { kind: 'system', sender: 'dispatch' },
      expect.objectContaining({
        recipient: 'xo',
        subject_key: digest.subject_key,
        idempotency_key: 'do-clock-escalation:quota-low',
        body: expect.stringContaining(alert),
      })
    );
    expect(deps.postResult).toHaveBeenCalledWith(
      expect.objectContaining({ id: digest.id, status: 'done', task_outcome: 'succeeded' })
    );
  });

  test('Taskmaster self-pause copies to xo then succeeds the source row', async () => {
    const queued = [
      message({
        id: 'pause',
        correlation_id: 'tm-self-pause-3',
        idempotency_key: 'tm:self-pause:3',
        task_type: 'agent_message',
        sender: 'taskmaster',
        sender_principal_id: 'system:taskmaster',
        subject_key: 'taskmaster:self-pause',
        body: 'Taskmaster self-paused',
      }),
    ];
    const deps = fakeDeps(queued);

    await tickDutyOfficerClock(deps);

    const createCall = (
      deps.createAuthenticatedMessage as unknown as { mock: { calls: unknown[][] } }
    ).mock.calls[0];
    expect(createCall[0]).toEqual({ kind: 'system', sender: 'dispatch' });
    expect(createCall[1]).toEqual(
      expect.objectContaining({
        recipient: 'xo',
        correlation_id: 'tm-self-pause-3',
      })
    );
    expect((createCall[1] as { subject_key?: string }).subject_key).toBeUndefined();
    expect(deps.postResult).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'pause', status: 'done', task_outcome: 'succeeded' })
    );
    expect(deps.releaseMessage).not.toHaveBeenCalled();
  });

  test('judge-disabled mechanical path copies self-pause to xo without a subject_key', async () => {
    const queued = [
      message({
        id: 'pause-mech',
        correlation_id: 'tm-self-pause-4',
        idempotency_key: 'tm:self-pause:4',
        task_type: 'agent_message',
        sender: 'taskmaster',
        sender_principal_id: 'system:taskmaster',
        subject_key: 'taskmaster:self-pause',
        body: 'Taskmaster self-paused',
      }),
    ];
    const deps = fakeDeps(queued);
    deps.judge = mock(async () => ({
      status: 'unconfigured' as const,
      action: 'hold' as const,
      reason: 'judge_disabled',
      body: '',
      failures: [],
    }));

    await tickDutyOfficerClock(deps);

    const payload = (deps.createAuthenticatedMessage as unknown as { mock: { calls: unknown[][] } })
      .mock.calls[0][1] as { recipient: string; subject_key?: string };
    expect(payload.recipient).toBe('xo');
    expect(payload.subject_key).toBeUndefined();
    expect(deps.postResult).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'pause-mech', status: 'done', task_outcome: 'succeeded' })
    );
  });

  test('opt-in GitHub nudge posts stale issues; foreign repos are refused', async () => {
    const deps = fakeDeps([]);
    deps.listStaleIssues = mock(async () => [
      { owner: 'thinmansoftware', repo: 'bdc-xo', number: 12 },
    ]);
    deps.postIssueComment = mock(async () => true);
    process.env.DUTY_OFFICER_GH_NUDGE = 'true';
    process.env.GITHUB_TOKEN = 'ghs_test';

    await tickDutyOfficerClock(deps);

    expect(deps.listStaleIssues).toHaveBeenCalled();
    expect(deps.postIssueComment).toHaveBeenCalledWith(
      { owner: 'thinmansoftware', repo: 'bdc-xo', number: 12 },
      expect.stringContaining('duty-officer-nudge')
    );
    expect(githubIssueInAllowList({ owner: 'thinmansoftware', repo: 'bdc-xo', number: 1 })).toBe(
      true
    );
    expect(githubIssueInAllowList({ owner: 'other', repo: 'bdc-xo', number: 1 })).toBe(false);
  });

  test('judge outage on a run_report still mechanical-escalates to xo', async () => {
    const queued = [message({ id: 'outage' })];
    const deps = fakeDeps(queued);
    deps.judge = mock(async () => ({
      status: 'failed' as const,
      action: 'hold' as const,
      reason: 'duty_officer_judge_outage',
      body: 'DO judge outage',
      failures: [{ transport: 'openrouter:x-ai/grok-4.6', error: '402' }],
    }));

    await tickDutyOfficerClock(deps);

    expect(deps.createAuthenticatedMessage).toHaveBeenCalledWith(
      { kind: 'system', sender: 'dispatch' },
      expect.objectContaining({ recipient: 'xo', idempotency_key: 'do-clock-escalation:outage' })
    );
    expect(deps.postResult).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'outage', status: 'done', task_outcome: 'succeeded' })
    );
    expect(deps.releaseMessage).not.toHaveBeenCalled();
  });

  test('self-pause is held when the xo copy throws so Taskmaster can retry', async () => {
    const queued = [
      message({
        id: 'pause-fail',
        correlation_id: 'tm-self-pause-5',
        idempotency_key: 'tm:self-pause:5',
        task_type: 'agent_message',
        sender: 'taskmaster',
        sender_principal_id: 'system:taskmaster',
        subject_key: 'taskmaster:self-pause',
        body: 'Taskmaster self-paused',
      }),
    ];
    const deps = fakeDeps(queued);
    deps.createAuthenticatedMessage = mock(async () => {
      throw new Error('dispatch_unavailable');
    });

    await tickDutyOfficerClock(deps);

    expect(deps.releaseMessage).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'pause-fail', worker_id: 'duty-officer-clock' })
    );
    expect(deps.postResult).not.toHaveBeenCalled();
  });

  test('never resolving detector does not wedge tick', async () => {
    const queued = [message({ id: 'detector-timeout' })];
    const deps = fakeDeps(queued);
    let finish!: () => void;
    let receivedSignal: AbortSignal | undefined;
    deps.securityDetector = mock(signal => {
      receivedSignal = signal;
      return new Promise(resolve => {
        finish = () => resolve(null);
      });
    });
    const streamSymbol = Object.getOwnPropertySymbols(rootLogger).find(
      symbol => symbol.description === 'pino.stream'
    )!;
    const stream = (rootLogger as unknown as Record<symbol, { write: (line: string) => void }>)[
      streamSymbol
    ];
    const lines: string[] = [];
    const write = spyOn(stream, 'write').mockImplementation(line => {
      lines.push(line);
    });
    process.env.DUTY_OFFICER_SECURITY_DETECTOR_TIMEOUT_MS = '50';
    try {
      await tickDutyOfficerClock(deps);
      expect(receivedSignal?.aborted).toBe(true);
      queued.push(message({ id: 'after-detector-timeout' }));
      await tickDutyOfficerClock({ ...deps });
      expect(deps.securityDetector).toHaveBeenCalledTimes(1);
      expect(
        lines.some(line => line.includes('duty_officer_security_detector_skipped_in_flight'))
      ).toBe(true);
      expect(deps.listMessages).toHaveBeenCalledTimes(4);
      expect(deps.createAuthenticatedMessage).toHaveBeenCalledTimes(2);
      expect(deps.judge).toHaveBeenCalledTimes(2);
      expect(deps.llm).not.toHaveBeenCalled();
    } finally {
      write.mockRestore();
      finish();
      await Promise.resolve();
    }
    // The guard releases when the underlying run finally settles.
    deps.securityDetector = mock(async () => null);
    await tickDutyOfficerClock(deps);
    expect(deps.securityDetector).toHaveBeenCalledTimes(1);
  });

  test('detector runs before nudge gate and never touches judge', async () => {
    const queued = [message({ id: 'detector-before-gate', task_type: 'agent_message' })];
    const deps = fakeDeps(queued);
    await tickDutyOfficerClock(deps);
    expect(deps.securityDetector).toHaveBeenCalledTimes(1);
    expect(deps.judge).toHaveBeenCalledTimes(1);
    expect(deps.listStaleIssues).not.toHaveBeenCalled();
  });

  test('tick end writes completion fields to worker capabilities', async () => {
    const deps = fakeDeps([]);
    process.env.ARCHON_BUILD_SHA = 'abc1234';
    deps.securityDetector = mock(async () => ({
      verdict: 'clean' as const,
      reasons: [],
      evaluated_at: '2026-09-23T12:00:00.000Z',
      marker_home: 1,
      wrote: [],
    }));
    await tickDutyOfficerClock(deps);
    expect(deps.registerWorker).toHaveBeenCalledTimes(2);
    const calls = (deps.registerWorker as unknown as { mock: { calls: unknown[][] } }).mock.calls;
    expect(calls[1][0]).toEqual(
      expect.objectContaining({
        capabilities: expect.objectContaining({
          started_at: expect.any(String),
          build_sha: 'abc1234',
          last_tick_completed_at: expect.any(String),
          security_detector: expect.objectContaining({ verdict: 'clean' }),
        }),
      })
    );
  });

  test('blocker_report: clock relays a Taskmaster blocker report to xo once, without the judge', async () => {
    const blockerMsg = message({
      id: 'br-1',
      sender: 'taskmaster',
      sender_principal_id: 'system:taskmaster',
      task_type: 'agent_message',
      idempotency_key: 'tm:blocker_report:gh:thinmansoftware/bdc-xo#2274:7',
      subject_key: 'gh:thinmansoftware/bdc-xo#2274',
      correlation_id: 'tm-journal-br-1',
      body:
        'Blocker report (P1): "WO-X-01 fix" -- owner: UNASSIGNED. Blocked: no named blocker. ' +
        'State: labelled blocked for 3h. https://github.com/thinmansoftware/bdc-xo/issues/2274',
    });
    const deps = fakeDeps([blockerMsg]);
    deps.judge = mock(async () => {
      throw new Error('judge_must_not_run');
    });

    await tickDutyOfficerClock(deps);
    await tickDutyOfficerClock(deps);

    expect(deps.createAuthenticatedMessage).toHaveBeenCalledTimes(1);
    const call = (deps.createAuthenticatedMessage as unknown as { mock: { calls: unknown[][] } })
      .mock.calls[0];
    const data = call[1] as {
      recipient: string;
      idempotency_key: string;
      priority: string;
      subject_key?: string;
      body: string;
    };
    expect(data.recipient).toBe('xo');
    expect(data.idempotency_key).toBe('do-clock-escalation:br-1');
    expect(data.priority).toBe('normal');
    expect(data.subject_key).toBe('gh:thinmansoftware/bdc-xo#2274');
    const parsed = JSON.parse(data.body) as {
      reason: string;
      thread_ref: string;
      excerpt: string;
    };
    expect(parsed.reason).toBe('taskmaster_blocker_report');
    expect(parsed.thread_ref).toBe('gh:thinmansoftware/bdc-xo#2274');
    expect(parsed.excerpt).toBe(blockerMsg.body);

    const resultCall = (deps.postResult as unknown as { mock: { calls: unknown[][] } }).mock
      .calls[0][0] as { id: string; status: string; task_outcome: string; result_body: string };
    expect(resultCall.id).toBe('br-1');
    expect(resultCall.status).toBe('done');
    expect(resultCall.task_outcome).toBe('succeeded');
    expect(JSON.parse(resultCall.result_body).disposition).toBe(
      'taskmaster_blocker_report_relayed'
    );
    expect(deps.judge).not.toHaveBeenCalled();
  });

  test('blocker_report: failed relay is held and retried without a double send', async () => {
    const blockerMsg = message({
      id: 'br-2',
      sender: 'taskmaster',
      sender_principal_id: 'system:taskmaster',
      task_type: 'agent_message',
      idempotency_key: 'tm:blocker_report:gh:thinmansoftware/bdc-xo#2275:7',
      subject_key: 'gh:thinmansoftware/bdc-xo#2275',
      body:
        'Blocker report (P1): "WO-Y-02 fix" -- owner: UNASSIGNED. Blocked: no named blocker. ' +
        'State: labelled blocked for 4h. https://github.com/thinmansoftware/bdc-xo/issues/2275',
    });
    const digestMsg = message({
      id: 'dg-1',
      sender: 'taskmaster',
      sender_principal_id: 'system:taskmaster',
      task_type: 'agent_message',
      idempotency_key: 'tm:digest:2026-10-05',
      subject_key: 'digest:2026-10-05',
      body: 'sent=0, parked=0',
    });
    const deps = fakeDeps([blockerMsg, digestMsg]);
    let relayCalls = 0;
    deps.createAuthenticatedMessage = mock(async (_context, data) => {
      relayCalls += 1;
      if (relayCalls === 1 && data.idempotency_key === 'do-clock-escalation:br-2') {
        throw new Error('relay_failed_once');
      }
      return { id: 'xo-msg' };
    });

    // Tick 1: relay throws -> item held (releaseMessage), not finished.
    await tickDutyOfficerClock(deps);
    expect(deps.releaseMessage).toHaveBeenCalledWith(expect.objectContaining({ id: 'br-2' }));
    const postedAfter1 = (
      deps.postResult as unknown as { mock: { calls: unknown[][] } }
    ).mock.calls.map(c => (c[0] as { id: string }).id);
    expect(postedAfter1).not.toContain('br-2');
    // The digest in the same fixture is finished as a plain mailbox item, NOT relayed.
    const dgCall = (deps.postResult as unknown as { mock: { calls: unknown[][] } }).mock.calls.find(
      c => (c[0] as { id: string }).id === 'dg-1'
    )![0] as { result_body: string };
    expect(JSON.parse(dgCall.result_body).disposition).toBe('taskmaster_mailbox');

    // Tick 2: the message becomes claimable again and relays once with the SAME key.
    await tickDutyOfficerClock(deps);
    const brRelays = (
      deps.createAuthenticatedMessage as unknown as { mock: { calls: unknown[][] } }
    ).mock.calls.filter(
      c => (c[1] as { idempotency_key: string }).idempotency_key === 'do-clock-escalation:br-2'
    );
    expect(brRelays).toHaveLength(2); // one throw + one success, same key -> XO gets exactly one copy
    const br2Finish = (
      deps.postResult as unknown as { mock: { calls: unknown[][] } }
    ).mock.calls.find(c => (c[0] as { id: string }).id === 'br-2')![0] as { result_body: string };
    expect(JSON.parse(br2Finish.result_body).disposition).toBe('taskmaster_blocker_report_relayed');
  });
});

describe('blocker report coordinator routing (bdc-xo#7261)', () => {
  const ENV = 'DUTY_OFFICER_COORDINATOR_ROUTES_JSON';
  let saved: string | undefined;
  beforeEach(() => {
    saved = process.env[ENV];
  });
  afterEach(() => {
    if (saved === undefined) delete process.env[ENV];
    else process.env[ENV] = saved;
  });

  function blockerReport(id: string, issueNumber: number): DispatchMessage {
    return message({
      id,
      sender: 'taskmaster',
      sender_principal_id: 'system:taskmaster',
      task_type: 'agent_message',
      idempotency_key: `tm:blocker_report:gh:thinmansoftware/bdc-xo#${issueNumber}:7`,
      subject_key: `gh:thinmansoftware/bdc-xo#${issueNumber}`,
      body:
        'Blocker report (P1): "WO-Z-01 fix" -- owner: UNASSIGNED. Blocked: no named blocker. ' +
        `State: labelled blocked for 3h. https://github.com/thinmansoftware/bdc-xo/issues/${issueNumber}`,
    });
  }

  function relayCalls(
    deps: DutyOfficerClockDeps
  ): { recipient: string; idempotency_key: string }[] {
    return (
      deps.createAuthenticatedMessage as unknown as { mock: { calls: unknown[][] } }
    ).mock.calls.map(c => c[1] as { recipient: string; idempotency_key: string });
  }

  function finishBody(deps: DutyOfficerClockDeps, id: string): Record<string, unknown> {
    const call = (deps.postResult as unknown as { mock: { calls: unknown[][] } }).mock.calls.find(
      c => (c[0] as { id: string }).id === id
    );
    return JSON.parse((call![0] as { result_body: string }).result_body) as Record<string, unknown>;
  }

  test('a report whose WO carries one routed label goes to that coordinator mailbox, once', async () => {
    process.env[ENV] = '{"repo:shopops":"coord-shopops"}';
    const deps = fakeDeps([blockerReport('rt-1', 3001)]);
    const reads: unknown[] = [];
    deps.getIssueLabels = mock(async issue => {
      reads.push(issue);
      return ['wo', 'Repo:ShopOps', 'status:blocked'];
    });

    await tickDutyOfficerClock(deps);
    await tickDutyOfficerClock(deps);

    expect(relayCalls(deps)).toHaveLength(1);
    expect(relayCalls(deps)[0].recipient).toBe('coord-shopops');
    expect(relayCalls(deps)[0].idempotency_key).toBe('do-clock-escalation:rt-1');
    expect(reads[0]).toEqual({ owner: 'thinmansoftware', repo: 'bdc-xo', number: 3001 });
    const result = finishBody(deps, 'rt-1');
    expect(result.disposition).toBe('taskmaster_blocker_report_relayed');
    expect(result.routed_to).toBe('coord-shopops');
    expect(result.matched_label).toBe('repo:shopops');
    expect(result.fallback_reason).toBeNull();
  });

  test('no matching label, a failed label read, or no table each fall back to the XO', async () => {
    const cases: {
      env: string | undefined;
      labels: () => Promise<string[]>;
      reason: string;
    }[] = [
      {
        env: '{"repo:shopops":"coord-shopops"}',
        labels: async () => ['wo', 'repo:lspro-react'],
        reason: 'no_matching_label',
      },
      {
        env: '{"repo:shopops":"coord-shopops"}',
        labels: async () => {
          throw new Error('duty_officer_github_http_502');
        },
        reason: 'labels_unreadable',
      },
      { env: undefined, labels: async () => ['repo:shopops'], reason: 'no_routes' },
    ];
    for (const [index, item] of cases.entries()) {
      if (item.env === undefined) delete process.env[ENV];
      else process.env[ENV] = item.env;
      const id = `fb-${index}`;
      const deps = fakeDeps([blockerReport(id, 3100 + index)]);
      deps.getIssueLabels = mock(item.labels);
      await tickDutyOfficerClock(deps);
      expect(relayCalls(deps)).toHaveLength(1);
      expect(relayCalls(deps)[0].recipient).toBe('xo');
      expect(finishBody(deps, id).fallback_reason).toBe(item.reason);
    }
  });

  test('labels matching two coordinators go to the XO as ambiguous', async () => {
    process.env[ENV] = '{"repo:shopops":"coord-shopops","repo:lspro-react":"coord-lspro"}';
    const deps = fakeDeps([blockerReport('amb-1', 3200)]);
    deps.getIssueLabels = mock(async () => ['repo:shopops', 'repo:lspro-react']);
    await tickDutyOfficerClock(deps);
    expect(relayCalls(deps)[0].recipient).toBe('xo');
    expect(finishBody(deps, 'amb-1').fallback_reason).toBe('ambiguous_labels');
  });

  test('the route table fails closed as a whole', () => {
    expect(parseCoordinatorRoutes(undefined).size).toBe(0);
    expect(parseCoordinatorRoutes('  ').size).toBe(0);
    expect(parseCoordinatorRoutes('{"repo:shopops":"coord-shopops"}').get('repo:shopops')).toBe(
      'coord-shopops'
    );
    // Each of these rejects the WHOLE table, including the valid entry.
    for (const raw of [
      'not json',
      '["coord-shopops"]',
      '{"repo:shopops":"coord-shopops","repo:x":"major-build"}',
      '{"repo:shopops":"coord-shopops","repo:x":"xo"}',
      '{"repo:shopops":"coord-shopops"," ":"coord-x"}',
      '{"repo:shopops":"coord-shopops","Repo:ShopOps":"coord-other"}',
      '{"repo:shopops":"coord-shopops","repo:x":7}',
    ]) {
      expect(parseCoordinatorRoutes(raw).size).toBe(0);
    }
  });

  test('a report without a label reader keeps going to the XO', async () => {
    process.env[ENV] = '{"repo:shopops":"coord-shopops"}';
    const deps = fakeDeps([blockerReport('nr-1', 3300)]);
    delete deps.getIssueLabels;
    await tickDutyOfficerClock(deps);
    expect(relayCalls(deps)[0].recipient).toBe('xo');
    expect(finishBody(deps, 'nr-1').fallback_reason).toBe('no_label_reader');
  });
});

describe('duty officer github token', () => {
  test('app identity yields a read token and the detector runs', async () => {
    delete process.env.GH_TOKEN;
    delete process.env.GITHUB_TOKEN;
    process.env.DUTY_OFFICER_SECURITY_DETECTOR_ARMED_AT = '2026-09-01';
    process.env.DUTY_OFFICER_SECURITY_SCAN_REPOS = 'owner/scan';
    process.env.DUTY_OFFICER_GH_REPO = 'owner/write';
    const auths: string[] = [];
    const fetchImpl = mock(async (url: string | URL | Request, init?: RequestInit) => {
      auths.push(new Headers(init?.headers).get('authorization') ?? '');
      return Response.json(String(url).includes('/runs?') ? { workflow_runs: [] } : []);
    });
    const resolve = spyOn(serviceIdentity, 'resolveServiceGitHubAuth').mockReturnValue(appIdentity);
    const mint = spyOn(serviceIdentity, 'getServiceGitHubToken').mockResolvedValue('t-app');
    const logs = captureLogs();
    try {
      expect(await githubToken()).toBe('t-app');
      const result = await runSecurityDetector({
        fetchImpl: fetchImpl as typeof fetch,
        readToken: githubToken,
        writeTokenProvider: async () => null,
        now: () => new Date('2026-09-30T12:00:00.000Z'),
        buildSha: 'abc1234',
      });
      expect(result?.verdict).toBe('observation_error');
      expect(result?.last_error).toBe('app_auth_missing');
      expect(result?.wrote).toEqual([]);
      expect(auths.length).toBeGreaterThan(0);
      expect(auths.every(header => header === 'Bearer t-app')).toBe(true);
      expect(logs.lines.join('')).not.toContain('t-app');
    } finally {
      resolve.mockRestore();
      mint.mockRestore();
      logs.restore();
    }
  });

  test('a nonblank PAT is returned exactly', async () => {
    delete process.env.GITHUB_TOKEN;
    process.env.GH_TOKEN = 'synthetic-pat-exact';
    expect(await githubToken()).toBe('synthetic-pat-exact');
  });

  test('app identity enables the nudge only when the read token resolves', async () => {
    delete process.env.GH_TOKEN;
    delete process.env.GITHUB_TOKEN;
    process.env.DUTY_OFFICER_GH_NUDGE = 'true';
    const { privateKey } = generateKeyPairSync('rsa', {
      modulusLength: 2048,
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
      publicKeyEncoding: { type: 'spki', format: 'pem' },
    });
    process.env.GITHUB_APP_DUTY_OFFICER_ID = '123';
    process.env.GITHUB_APP_DUTY_OFFICER_INSTALLATION_ID = '456';
    process.env.GITHUB_APP_DUTY_OFFICER_PRIVATE_KEY = privateKey;
    const mint = spyOn(serviceIdentity, 'getServiceGitHubToken').mockResolvedValue('t-app');
    try {
      expect(githubNudgeEnabled()).toBe(true);
      expect(await githubToken()).toBe('t-app');
    } finally {
      mint.mockRestore();
    }
  });

  test('resolver failure, kind none, and a blank PAT return null without throwing', async () => {
    const logs = captureLogs();
    const resolve = spyOn(serviceIdentity, 'resolveServiceGitHubAuth');
    const mint = spyOn(serviceIdentity, 'getServiceGitHubToken');
    try {
      resolve.mockImplementation(() => {
        throw new Error('github_auth_missing: duty_officer');
      });
      expect(await githubToken()).toBeNull();
      expect(logs.lines.join('')).not.toContain('duty_officer_github_token_mint_failed');

      logs.lines.length = 0;
      resolve.mockReturnValue({
        kind: 'none',
        service: 'merge_manager',
        poolId: 'none',
        distinct: false,
      });
      mint.mockResolvedValue('should-not-mint');
      expect(await githubToken()).toBeNull();
      expect(mint).not.toHaveBeenCalled();
    } finally {
      resolve.mockRestore();
      mint.mockRestore();
      logs.restore();
    }
  });

  test('empty and whitespace PATs return null without minting', async () => {
    const mint = spyOn(serviceIdentity, 'getServiceGitHubToken').mockResolvedValue(
      'should-not-mint'
    );
    try {
      delete process.env.GITHUB_TOKEN;
      process.env.GH_TOKEN = '';
      expect(await githubToken()).toBeNull();
      process.env.GH_TOKEN = '   ';
      expect(await githubToken()).toBeNull();
      expect(mint).not.toHaveBeenCalled();
    } finally {
      mint.mockRestore();
    }
  });

  test('a failed installation mint returns null and logs the cause without the key', async () => {
    const logs = captureLogs();
    const resolve = spyOn(serviceIdentity, 'resolveServiceGitHubAuth').mockReturnValue(appIdentity);
    const mint = spyOn(serviceIdentity, 'getServiceGitHubToken').mockRejectedValue(
      new Error('github_app_token_mint_failed:401')
    );
    try {
      expect(await githubToken()).toBeNull();
      const joined = logs.lines.join('');
      expect(joined).toContain('duty_officer_github_token_mint_failed');
      expect(joined).toContain('github_app_token_mint_failed:401');
      expect(joined).not.toContain('PEM_SENTINEL_DO_NOT_LOG');
      expect(joined).not.toContain('t-app');
    } finally {
      resolve.mockRestore();
      mint.mockRestore();
      logs.restore();
    }
  });
});

test('dutyOfficerSqliteRaceIsolation', async () => {
  const prior = readDutyOfficerProcessEnv();
  let fetchStub: { mockRestore: () => void } | null = null;
  const home = mkdtempSync(join(tmpdir(), 'duty-officer-sqlite-race-'));
  const parentHandle = getDatabase();
  try {
    expect(parentHandle.dialect).toBe('sqlite');
    await parentHandle.query('SELECT 1');

    const connectionUrl = JSON.stringify(
      pathToFileURL(resolve(import.meta.dir, '../../../core/src/db/connection.ts')).href
    );
    const script = `
      const { getDatabase, closeDatabase } = await import(${connectionUrl});
      try {
        const db = getDatabase();
        if (db.dialect !== 'sqlite') throw new Error('isolated_sqlite_required');
        await db.query('SELECT 1');
      } finally {
        await closeDatabase();
      }
    `;
    const scriptPath = join(home, 'close-isolated-database.ts');
    writeFileSync(scriptPath, script);
    const env: NodeJS.ProcessEnv = { ...process.env, ARCHON_HOME: home };
    delete env.DATABASE_URL;
    const proc = Bun.spawnSync([process.execPath, 'run', scriptPath], {
      env,
      stdout: 'pipe',
      stderr: 'pipe',
      timeout: 45_000,
    });
    expect(
      proc.exitCode,
      `isolated SQLite close exited ${proc.exitCode}: ${proc.stderr.toString()} ${proc.stdout.toString()}`
    ).toBe(0);
    await parentHandle.query('SELECT 1');

    process.env.DUTY_OFFICER_GH_NUDGE = 'true';
    process.env.GH_TOKEN = 'synthetic-pat';
    delete process.env.GITHUB_TOKEN;
    const bodies = ['[]', JSON.stringify({ id: 1 })];
    let fetchCalls = 0;
    fetchStub = spyOn(globalThis, 'fetch').mockImplementation(async () => {
      const body = bodies[Math.min(fetchCalls, bodies.length - 1)] ?? '[]';
      fetchCalls += 1;
      return new Response(body, {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });

    // postGithubIssueComment reads pool state through the singleton. If that
    // call receives closedHandle, the closed-database query rejects and this fails.
    expect(
      await postGithubIssueComment(
        { owner: 'thinmansoftware', repo: 'bdc-xo', number: 2274 },
        'cue'
      )
    ).toBe(true);

    expect(getDatabase()).toBe(parentHandle);
    await parentHandle.query('SELECT 1');
  } finally {
    const cleanupErrors: unknown[] = [];
    const runCleanup = async (step: () => void | Promise<void>): Promise<void> => {
      try {
        await step();
      } catch (error) {
        cleanupErrors.push(error);
      }
    };
    await runCleanup(() => {
      fetchStub?.mockRestore();
    });
    await runCleanup(() => {
      writeDutyOfficerProcessEnv(prior);
    });
    // Close and reset before deleting the temp dir. On Windows the open
    // SQLite handle makes removal fail, and that recorded error is thrown
    // even when a later close succeeds. reset still runs if close fails.
    await runCleanup(() => closeDatabase());
    await runCleanup(() => {
      resetDatabase();
    });
    await runCleanup(() => {
      rmSync(home, { recursive: true, force: true });
    });
    const cleanupError = cleanupErrors[0];
    if (cleanupError !== undefined) throw cleanupError;
  }
});
