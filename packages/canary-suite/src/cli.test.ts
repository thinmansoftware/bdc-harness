import { expect, mock, test } from 'bun:test';
import { mkdtemp, rm } from 'fs/promises';
import { join } from 'path';
import { tmpdir } from 'os';
import type { IAgentProvider, MessageChunk } from '@archon/providers/types';
import { runCanaryCli } from './cli';
import { runCanary, type RunCanaryOptions } from './runner';
import { baseSnapshot } from './test-fixtures';
import type { CanaryReport, CanarySnapshot, RunCanaryResult } from './types';
import type { TaskmasterCanaryResult } from './taskmaster-canary';

const baseReport: CanaryReport = {
  schemaVersion: 1,
  suiteRunId: 'suite-fixture-001',
  level: 1,
  generatedAt: '2026-07-10T12:00:00.000Z',
  requestId: `sha256:${'a'.repeat(64)}`,
  verdict: 'static_only',
  reasonCodes: [],
  evidenceRefs: [],
  lanes: [],
};

const args = [
  'plan',
  '--manifest',
  'manifest.yaml',
  '--api-base',
  'http://127.0.0.1:3090',
  '--codebase-id',
  'codebase-1',
  '--output-root',
  'artifacts',
];

test('fails before runner/network access when the token is missing', async () => {
  const runner = mock(async () => ({}) as RunCanaryResult);
  const stderr: string[] = [];
  const exit = await runCanaryCli(
    args,
    {},
    { runner, stdout: () => {}, stderr: value => stderr.push(value) }
  );
  expect(exit).toBe(3);
  expect(runner).not.toHaveBeenCalled();
  expect(stderr.join('\n')).toContain('ARCHON_OPERATOR_TOKEN');
});

test.each([
  ['passed', 0],
  ['probe_passed', 0],
  ['failed', 2],
  ['probe_failed', 2],
  ['build_failed', 2],
  ['blocked', 3],
  ['aborted', 4],
  ['static_only', 5],
] as const)('maps %s to exit %d and never prints the token', async (verdict, expectedExit) => {
  const token = 'fixture-secret-token';
  const output: string[] = [];
  const runner = mock(async () => ({
    report: { ...baseReport, verdict },
    plan: {} as RunCanaryResult['plan'],
    artifactPaths: [],
  }));
  const exit = await runCanaryCli(
    [...args, '--json'],
    { ARCHON_OPERATOR_TOKEN: token },
    {
      runner,
      stdout: value => output.push(value),
      stderr: value => output.push(value),
    }
  );
  expect(exit).toBe(expectedExit);
  expect(output.join('\n')).not.toContain(token);
  expect(output.join('\n')).toContain(`"verdict": "${verdict}"`);
});

const taskmasterArgs = [
  'taskmaster',
  '--db-path',
  'archon.db',
  '--status-url',
  'http://127.0.0.1:3090/api/taskmaster/status',
  '--github-repo',
  'thinmansoftware/bdc-xo',
  '--github-issue',
  '777',
  '--output-root',
  'artifacts',
];

const taskmasterReport: TaskmasterCanaryResult = {
  verdict: 'passed',
  reasonCodes: [],
  evidenceRefs: ['fixture'],
};

function taskmasterDeps(report: TaskmasterCanaryResult = taskmasterReport) {
  return {
    runner: mock(async () => ({}) as RunCanaryResult),
    taskmasterRunner: mock(async () => report),
    taskmasterArtifactWriter: mock(async () => ['artifacts/taskmaster-fixture/summary.json']),
    stdout: mock(() => {}),
    stderr: mock(() => {}),
  };
}

test.each([
  ['--db-path', ''],
  ['--status-url', ''],
  ['--github-repo', ''],
  ['--github-issue', 'not-a-number'],
  ['--github-issue', '0'],
  ['--interval-ms', '-1'],
  ['--interval-ms', 'not-a-number'],
  ['--output-root', ''],
] as const)('taskmaster rejects invalid %s before running checks', async (name, value) => {
  const deps = taskmasterDeps();
  const index = taskmasterArgs.indexOf(name);
  const invocation =
    index >= 0
      ? taskmasterArgs.map((argument, argumentIndex) =>
          argumentIndex === index + 1 ? value : argument
        )
      : [...taskmasterArgs, name, value];

  expect(await runCanaryCli(invocation, {}, deps)).toBe(3);
  expect(deps.taskmasterRunner).not.toHaveBeenCalled();
  expect(deps.taskmasterArtifactWriter).not.toHaveBeenCalled();
  expect(deps.stderr).toHaveBeenCalledWith(
    'taskmaster_canary_missing_or_invalid_required_argument'
  );
});

test('taskmaster accepts TASKMASTER_INTERVAL_MS=0 and wires token and artifacts', async () => {
  const deps = taskmasterDeps();
  const exit = await runCanaryCli(
    taskmasterArgs,
    { TASKMASTER_INTERVAL_MS: '0', ARCHON_OPERATOR_TOKEN: 'operator-token' },
    deps
  );

  expect(exit).toBe(0);
  expect(deps.taskmasterRunner).toHaveBeenCalledWith({
    dbPath: 'archon.db',
    statusUrl: 'http://127.0.0.1:3090/api/taskmaster/status',
    githubRepo: 'thinmansoftware/bdc-xo',
    githubIssue: 777,
    intervalMs: 0,
    operatorToken: 'operator-token',
  });
  expect(deps.taskmasterArtifactWriter).toHaveBeenCalledWith('artifacts', taskmasterReport);
  expect(deps.stdout).toHaveBeenCalledWith(JSON.stringify(taskmasterReport, null, 2));
});

test('taskmaster maps a failed report to exit 2 after writing its artifact', async () => {
  const failedReport: TaskmasterCanaryResult = {
    verdict: 'failed',
    reasonCodes: ['tick_heartbeat_stale'],
    evidenceRefs: [],
  };
  const deps = taskmasterDeps(failedReport);

  expect(await runCanaryCli([...taskmasterArgs, '--interval-ms', '60000'], {}, deps)).toBe(2);
  expect(deps.taskmasterArtifactWriter).toHaveBeenCalledWith('artifacts', failedReport);
});

const probeBindingArgs = [
  'probe-binding',
  '--provider',
  'fixture-provider',
  '--model',
  'fixture-model',
];

function probeCliDeps(behavior: MessageChunk[] | Error) {
  const seen: { providerId?: string; cwd?: string; model?: unknown } = {};
  const getAgentProvider = mock((providerId: string): IAgentProvider => {
    seen.providerId = providerId;
    return {
      getType: () => 'claude',
      getCapabilities: () => ({}) as ReturnType<IAgentProvider['getCapabilities']>,
      async *sendQuery(
        _prompt: string,
        cwd: string,
        _resume?: string,
        options?: { model?: string }
      ) {
        seen.cwd = cwd;
        seen.model = options?.model;
        if (behavior instanceof Error) throw behavior;
        for (const chunk of behavior) yield chunk;
      },
    };
  });
  return {
    seen,
    runner: mock(async () => ({}) as RunCanaryResult),
    stdout: mock(() => {}),
    stderr: mock(() => {}),
    probeBinding: {
      getAgentProvider,
      sleep: async () => {},
      cwd: '/tmp/probe-binding-cli',
    },
  };
}

test('probe-binding dispatches injected deps to stdout and exit 0', async () => {
  const deps = probeCliDeps([{ type: 'assistant', content: 'OK' }]);
  const exit = await runCanaryCli(probeBindingArgs, {}, deps);

  expect(exit).toBe(0);
  expect(deps.runner).not.toHaveBeenCalled();
  expect(deps.seen.providerId).toBe('fixture-provider');
  expect(deps.seen.model).toBe('fixture-model');
  expect(deps.seen.cwd).toBe('/tmp/probe-binding-cli');
  expect(deps.stdout).toHaveBeenCalledWith('ok');
  expect(deps.stderr).not.toHaveBeenCalled();
});

test('probe-binding routes a failed probe to stderr and exit 2', async () => {
  const deps = probeCliDeps(Object.assign(new Error('authentication failed'), { httpStatus: 401 }));
  const exit = await runCanaryCli(probeBindingArgs, {}, deps);

  expect(exit).toBe(2);
  expect(deps.runner).not.toHaveBeenCalled();
  expect(deps.stdout).not.toHaveBeenCalled();
  expect(deps.stderr).toHaveBeenCalledTimes(1);
  expect(String(deps.stderr.mock.calls[0]?.[0])).toContain('unknown_400');
});

test('probe-binding rejects missing arguments on stderr before calling the provider', async () => {
  const deps = probeCliDeps([{ type: 'assistant', content: 'OK' }]);
  const exit = await runCanaryCli(['probe-binding', '--provider', 'fixture-provider'], {}, deps);

  expect(exit).toBe(2);
  expect(deps.probeBinding.getAgentProvider).not.toHaveBeenCalled();
  expect(deps.stdout).not.toHaveBeenCalled();
  expect(deps.stderr).toHaveBeenCalledWith('probe_binding_missing_required_argument');
});

test('probe-binding uses default deps when probeBinding is omitted', async () => {
  const runner = mock(async () => ({}) as RunCanaryResult);
  const stdout = mock(() => {});
  const stderr = mock(() => {});
  const exit = await runCanaryCli(['probe-binding'], {}, { runner, stdout, stderr });

  expect(exit).toBe(2);
  expect(runner).not.toHaveBeenCalled();
  expect(stdout).not.toHaveBeenCalled();
  expect(stderr).toHaveBeenCalledWith('probe_binding_missing_required_argument');
});

// WO-HARNESS-DISPATCH-WORKER-STALE-LOCK-01 Test 7: the dispatch-worker subcommand.
const dispatchEvidence = (
  verdict: 'passed' | 'failed' | 'blocked'
): import('./dispatch-worker-canary').DispatchWorkerCanaryResult => ({
  verdict,
  reasonCodes: verdict === 'passed' ? [] : ['fixture_reason'],
  evidenceRefs: ['worker_id=dispatch-worker-X'],
  evidence: {
    worker_id: 'dispatch-worker-X',
    last_heartbeat_at: '2026-11-09T12:00:00.000Z',
    age_ms: 1000,
    threshold_ms: 600_000,
    source_ref: 'fixture.db',
    assessment_scope: 'selected_source_heartbeat_freshness',
    runtime_health: 'not_assessed',
  },
});

test('dispatch-worker needs --db-path and --worker-id and fails before any check runs', async () => {
  const runner = mock(async () => dispatchEvidence('passed'));
  const stderr: string[] = [];
  for (const argv of [
    ['dispatch-worker'],
    ['dispatch-worker', '--db-path', 'x.db'],
    ['dispatch-worker', '--worker-id', 'dispatch-worker-X'],
  ]) {
    const exit = await runCanaryCli(
      argv,
      {},
      {
        runner: mock(async () => ({}) as RunCanaryResult),
        stdout: () => {},
        stderr: value => stderr.push(value),
        dispatchWorkerRunner: runner,
      }
    );
    expect(exit).toBe(3);
  }
  expect(runner).not.toHaveBeenCalled();
  expect(stderr.every(line => line.includes('dispatch_worker_canary_missing'))).toBe(true);
});

test.each([
  ['passed', 0],
  ['failed', 2],
  ['blocked', 3],
] as const)(
  'dispatch-worker maps %s to exit %d, prints bounded evidence and never prints a secret',
  async (verdict, expectedExit) => {
    const secret = 'fixture-operator-token';
    const out: string[] = [];
    const exit = await runCanaryCli(
      ['dispatch-worker', '--db-path', 'fixture.db', '--worker-id', 'dispatch-worker-X'],
      { ARCHON_OPERATOR_TOKEN: secret },
      {
        runner: mock(async () => ({}) as RunCanaryResult),
        stdout: value => out.push(value),
        stderr: () => {},
        dispatchWorkerRunner: async () => dispatchEvidence(verdict),
      }
    );
    expect(exit).toBe(expectedExit);
    const printed = out.join('\n');
    expect(printed).not.toContain(secret);
    const parsed = JSON.parse(printed) as {
      evidence: { assessment_scope: string; runtime_health: string };
    };
    expect(parsed.evidence.assessment_scope).toBe('selected_source_heartbeat_freshness');
    expect(parsed.evidence.runtime_health).toBe('not_assessed');
  }
);

test('dispatch-worker with the real check: a fresh row exits 0, a stale row 2, a missing database 3, and nothing is written', async () => {
  const { Database } = await import('bun:sqlite');
  const { mkdtemp, rm } = await import('fs/promises');
  const { existsSync } = await import('fs');
  const { tmpdir } = await import('os');
  const { join } = await import('path');
  const dir = await mkdtemp(join(tmpdir(), 'dispatch-cli-'));
  try {
    const dbPath = join(dir, 'archon.db');
    const db = new Database(dbPath, { create: true });
    db.run('CREATE TABLE agent_dispatch_workers (worker_id TEXT PRIMARY KEY, last_heartbeat_at)');
    const insert = db.prepare('INSERT INTO agent_dispatch_workers VALUES (?, ?)');
    insert.run('fresh-worker', new Date(Date.now() - 1_000).toISOString());
    insert.run('stale-worker', new Date(Date.now() - 3_600_000).toISOString());
    insert.finalize();
    db.close();
    const run = async (worker: string, path: string): Promise<{ exit: number; out: string }> => {
      const out: string[] = [];
      const exit = await runCanaryCli(
        ['dispatch-worker', '--db-path', path, '--worker-id', worker],
        {},
        {
          runner: mock(async () => ({}) as RunCanaryResult),
          stdout: v => out.push(v),
          stderr: () => {},
        }
      );
      return { exit, out: out.join('\n') };
    };
    const fresh = await run('fresh-worker', dbPath);
    expect(fresh.exit).toBe(0);
    expect(JSON.parse(fresh.out).evidence.runtime_health).toBe('not_assessed');
    expect((await run('stale-worker', dbPath)).exit).toBe(2);
    expect((await run('no-such-worker', dbPath)).exit).toBe(2);
    const missing = join(dir, 'absent.db');
    expect((await run('fresh-worker', missing)).exit).toBe(3);
    expect(existsSync(missing)).toBe(false);
  } finally {
    for (let attempt = 0; ; attempt++) {
      try {
        await rm(dir, { recursive: true, force: true });
        break;
      } catch (error) {
        if (attempt >= 20) throw error;
        await new Promise(resolve => setTimeout(resolve, 100));
      }
    }
  }
});

const smartCauldronManifest = join(
  import.meta.dir,
  '..',
  '..',
  '..',
  '.archon',
  'canaries',
  'smart-cauldron.yaml'
);

function withLaneSource(
  name: string,
  source: CanarySnapshot['workflows'][number]['source']
): CanarySnapshot {
  return {
    ...baseSnapshot,
    workflows: baseSnapshot.workflows.map(workflow =>
      workflow.name === name ? { ...workflow, source } : workflow
    ),
  };
}

function withoutLane(name: string): CanarySnapshot {
  return {
    ...baseSnapshot,
    workflows: baseSnapshot.workflows.filter(workflow => workflow.name !== name),
  };
}

async function runSmartCauldronCli(
  command: 'check' | 'plan',
  body: CanarySnapshot
): Promise<{ exit: number; stdout: string; stderr: string }> {
  const outputRoot = await mkdtemp(join(tmpdir(), 'canary-cli-lane-'));
  const stdout: string[] = [];
  const stderr: string[] = [];
  try {
    const exit = await runCanaryCli(
      [
        command,
        '--manifest',
        smartCauldronManifest,
        '--api-base',
        'http://127.0.0.1:3090',
        '--codebase-id',
        'codebase-1',
        '--output-root',
        outputRoot,
        '--json',
      ],
      { ARCHON_OPERATOR_TOKEN: 'operator-token' },
      {
        runner: (options: RunCanaryOptions) =>
          runCanary({
            ...options,
            fetcher: async () => Response.json(body),
          }),
        stdout: value => stdout.push(value),
        stderr: value => stderr.push(value),
      }
    );
    return { exit, stdout: stdout.join('\n'), stderr: stderr.join('\n') };
  } finally {
    await rm(outputRoot, { recursive: true, force: true });
  }
}

test.each(['check', 'plan'] as const)(
  '%s fails a global shipped-lane override with lane evidence',
  async command => {
    const result = await runSmartCauldronCli(
      command,
      withLaneSource('bdc-feature-development', 'global')
    );
    expect(result.exit).toBe(2);
    expect(result.stderr).toBe('');
    const report = JSON.parse(result.stdout) as CanaryReport;
    expect(report.verdict).toBe('failed');
    expect(report.reasonCodes).toContain('bundled_lane_override');
    expect(result.stdout).toContain('bundled_lane_override');
    expect(result.stdout).toContain('bdc-feature-development');
    expect(result.stdout).toContain('workflow:bdc-feature-development:source:global');
  }
);

test.each(['check', 'plan'] as const)(
  '%s fails a project override of bdc-feature-development-cursor',
  async command => {
    const body = withLaneSource('bdc-feature-development-cursor', 'project');
    const cursor = body.workflows.find(
      workflow => workflow.name === 'bdc-feature-development-cursor'
    );
    expect(cursor?.revision).toBe('sha256:bdc-feature-development-cursor');
    const result = await runSmartCauldronCli(command, body);
    expect(result.exit).toBe(2);
    const report = JSON.parse(result.stdout) as CanaryReport;
    expect(report.verdict).toBe('failed');
    expect(result.stdout).toContain('bundled_lane_override');
    expect(result.stdout).toContain('bdc-feature-development-cursor');
    expect(result.stdout).toContain('workflow:bdc-feature-development-cursor:source:project');
  }
);

test.each(['check', 'plan'] as const)(
  '%s fails when non-manifest bdc-feature-development-astra is missing',
  async command => {
    const result = await runSmartCauldronCli(command, withoutLane('bdc-feature-development-astra'));
    expect(result.exit).toBe(2);
    const report = JSON.parse(result.stdout) as CanaryReport;
    expect(report.verdict).toBe('failed');
    expect(result.stdout).toContain('bundled_lane_override');
    expect(result.stdout).toContain('bdc-feature-development-astra');
    expect(result.stdout).toContain('workflow:bdc-feature-development-astra:missing');
  }
);

test.each(['check', 'plan'] as const)(
  '%s keeps static_only when shipped feature lanes are bundled',
  async command => {
    const multiStage = baseSnapshot.workflows.find(
      workflow => workflow.name === 'bdc-multi-stage-development'
    );
    expect(multiStage?.source).toBe('project');
    const result = await runSmartCauldronCli(command, baseSnapshot);
    expect(result.exit).toBe(5);
    const report = JSON.parse(result.stdout) as CanaryReport;
    expect(report.verdict).toBe('static_only');
    expect(result.stdout).not.toContain('bundled_lane_override');
  }
);
