import { afterEach, expect, spyOn, test } from 'bun:test';
import { createHash } from 'crypto';
import { readFileSync, readdirSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';
import * as git from '@archon/git';
import { registerBuiltinProviders, registerCommunityProviders } from '@archon/providers';
import { executeDagWorkflow } from '../dag-executor';
import type { IWorkflowPlatform, WorkflowConfig, WorkflowDeps } from '../deps';
import { parseWorkflow } from '../loader';
import type { WorkflowRun } from '../schemas';

const root = join(import.meta.dir, '../../../..');
const defaults = join(root, '.archon/workflows/defaults');
const fixtures = join(defaults, '__tests__/fixtures');
const files = readdirSync(defaults)
  .filter(file => /^bdc-feature-development.*\.yaml$/.test(file))
  .sort();
const legacy = ['codex', 'cursor'];
const marker = 'open-pr: verified declared repair target';
const dirs: string[] = [];
const timeout = 60_000;

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fixture(script: string, args: string[]): string {
  const result = Bun.spawnSync(['python3', '-B', join(fixtures, script), ...args], {
    cwd: root,
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const stdout = result.stdout.toString();
  expect(result.exitCode, stdout + result.stderr.toString()).toBe(0);
  return stdout;
}

function repair(caseName: string): string {
  return fixture('run-pr-fixture.py', ['repair', caseName]);
}

test(
  'Test 1: declared human-authored exact PR is verified without writes',
  () => {
    const output = repair('verify');
    for (const suffix of ['', '-codex', '-cursor']) {
      expect(output).toContain('PASS: bdc-feature-development' + suffix + '.yaml verifies');
    }
  },
  timeout
);

test(
  'Test 2: invalid authority and target scope refuse before writes',
  () => {
    expect(repair('refusals')).toContain('0 failed');
  },
  timeout
);

test(
  'Test 3: positively ordinary runs keep owner and origin recovery behavior',
  () => {
    expect(repair('ordinary')).toContain('0 failed');
  },
  timeout
);

// These digests come from the exact pinned blobs and work in a shallow CI checkout.
const pinned: Record<string, string[]> = {
  'bdc-feature-development-astra.yaml': [
    '81b2bcda7c851204c478b0db378ddb2d1bc423c470f279cf5ec9e7f8c1f3150a',
    '81b2bcda7c851204c478b0db378ddb2d1bc423c470f279cf5ec9e7f8c1f3150a',
    'f5f1c1b5702900cb6ffaf5d2bf5fa2ddeef3b051e26aaa5671cc917d6b9ad6af',
  ],
  'bdc-feature-development-codex-only.yaml': [
    '81b2bcda7c851204c478b0db378ddb2d1bc423c470f279cf5ec9e7f8c1f3150a',
    '81b2bcda7c851204c478b0db378ddb2d1bc423c470f279cf5ec9e7f8c1f3150a',
    'f5f1c1b5702900cb6ffaf5d2bf5fa2ddeef3b051e26aaa5671cc917d6b9ad6af',
  ],
  'bdc-feature-development-codex.yaml': [
    '81b2bcda7c851204c478b0db378ddb2d1bc423c470f279cf5ec9e7f8c1f3150a',
    '81b2bcda7c851204c478b0db378ddb2d1bc423c470f279cf5ec9e7f8c1f3150a',
    'f5f1c1b5702900cb6ffaf5d2bf5fa2ddeef3b051e26aaa5671cc917d6b9ad6af',
  ],
  'bdc-feature-development-cursor.yaml': [
    '81b2bcda7c851204c478b0db378ddb2d1bc423c470f279cf5ec9e7f8c1f3150a',
    '81b2bcda7c851204c478b0db378ddb2d1bc423c470f279cf5ec9e7f8c1f3150a',
    'f5f1c1b5702900cb6ffaf5d2bf5fa2ddeef3b051e26aaa5671cc917d6b9ad6af',
  ],
  'bdc-feature-development-fable.yaml': [
    '81b2bcda7c851204c478b0db378ddb2d1bc423c470f279cf5ec9e7f8c1f3150a',
    '81b2bcda7c851204c478b0db378ddb2d1bc423c470f279cf5ec9e7f8c1f3150a',
    'f5f1c1b5702900cb6ffaf5d2bf5fa2ddeef3b051e26aaa5671cc917d6b9ad6af',
  ],
  'bdc-feature-development-fusion-cx-kimi.yaml': [
    '81b2bcda7c851204c478b0db378ddb2d1bc423c470f279cf5ec9e7f8c1f3150a',
    '81b2bcda7c851204c478b0db378ddb2d1bc423c470f279cf5ec9e7f8c1f3150a',
    'f5f1c1b5702900cb6ffaf5d2bf5fa2ddeef3b051e26aaa5671cc917d6b9ad6af',
  ],
  'bdc-feature-development-fusion-cx-qwen.yaml': [
    '81b2bcda7c851204c478b0db378ddb2d1bc423c470f279cf5ec9e7f8c1f3150a',
    '81b2bcda7c851204c478b0db378ddb2d1bc423c470f279cf5ec9e7f8c1f3150a',
    'f5f1c1b5702900cb6ffaf5d2bf5fa2ddeef3b051e26aaa5671cc917d6b9ad6af',
  ],
  'bdc-feature-development-grok.yaml': [
    '81b2bcda7c851204c478b0db378ddb2d1bc423c470f279cf5ec9e7f8c1f3150a',
    '81b2bcda7c851204c478b0db378ddb2d1bc423c470f279cf5ec9e7f8c1f3150a',
    'f5f1c1b5702900cb6ffaf5d2bf5fa2ddeef3b051e26aaa5671cc917d6b9ad6af',
  ],
  'bdc-feature-development-kimi-k3.yaml': [
    '81b2bcda7c851204c478b0db378ddb2d1bc423c470f279cf5ec9e7f8c1f3150a',
    '81b2bcda7c851204c478b0db378ddb2d1bc423c470f279cf5ec9e7f8c1f3150a',
    'f5f1c1b5702900cb6ffaf5d2bf5fa2ddeef3b051e26aaa5671cc917d6b9ad6af',
  ],
  'bdc-feature-development-zero-claude.yaml': [
    '81b2bcda7c851204c478b0db378ddb2d1bc423c470f279cf5ec9e7f8c1f3150a',
    '81b2bcda7c851204c478b0db378ddb2d1bc423c470f279cf5ec9e7f8c1f3150a',
    'f5f1c1b5702900cb6ffaf5d2bf5fa2ddeef3b051e26aaa5671cc917d6b9ad6af',
  ],
  'bdc-feature-development-zero-open.yaml': [
    '81b2bcda7c851204c478b0db378ddb2d1bc423c470f279cf5ec9e7f8c1f3150a',
    '81b2bcda7c851204c478b0db378ddb2d1bc423c470f279cf5ec9e7f8c1f3150a',
    'f5f1c1b5702900cb6ffaf5d2bf5fa2ddeef3b051e26aaa5671cc917d6b9ad6af',
  ],
  'bdc-feature-development-zero.yaml': [
    '81b2bcda7c851204c478b0db378ddb2d1bc423c470f279cf5ec9e7f8c1f3150a',
    '81b2bcda7c851204c478b0db378ddb2d1bc423c470f279cf5ec9e7f8c1f3150a',
    'f5f1c1b5702900cb6ffaf5d2bf5fa2ddeef3b051e26aaa5671cc917d6b9ad6af',
  ],
  'bdc-feature-development.yaml': [
    '81b2bcda7c851204c478b0db378ddb2d1bc423c470f279cf5ec9e7f8c1f3150a',
    'ac87fb1262b6d9d4c5b8c3e267b434c66ff4e4aae70919d3f6ae0de1a5855d50',
  ],
};

function regions(text: string, begin: string, end: string): string[] {
  const matches: string[] = [];
  let pos = 0;
  while ((pos = text.indexOf(begin, pos)) !== -1) {
    const stop = text.indexOf(end, pos);
    expect(stop).toBeGreaterThan(pos);
    const afterEnd = text.indexOf('\n', stop);
    matches.push(text.slice(text.lastIndexOf('\n', pos) + 1, afterEnd));
    pos = afterEnd;
  }
  return matches;
}

test('Test 4: 13 verification blocks preserve both shapes and all pinned guards', () => {
  let cores = 0;
  let noCreate = 0;
  const sharedGuards: string[] = [];
  const verifiers: string[] = [];
  expect(files.length).toBe(13);
  for (const file of files) {
    const text = readFileSync(join(defaults, file), 'utf8').replaceAll('\r\n', '\n');
    const core = regions(text, '# ---- BEGIN rpr core', '# ---- END rpr core ----');
    const guard = regions(
      text,
      '# held-draft-repair-no-create: begin',
      '# held-draft-repair-no-create: end'
    );
    cores += core.length;
    noCreate += guard.length;
    expect(
      [...core, ...guard].map(value => createHash('sha256').update(value).digest('hex')),
      file
    ).toEqual(pinned[file]);
    const base = regions(text, '# existing-pr-base-guard: begin', '# existing-pr-base-guard: end');
    expect(base).toHaveLength(1);
    if (file !== 'bdc-feature-development.yaml') sharedGuards.push(base[0]!);
    expect(text.split(marker)).toHaveLength(2);
    const verifier = regions(
      text,
      '# ---- BEGIN declared repair verification',
      '# ---- END declared repair verification ----'
    );
    expect(verifier).toHaveLength(1);
    verifiers.push(verifier[0]!);
  }
  expect(cores).toBe(25);
  expect(noCreate).toBe(13);
  expect(new Set(sharedGuards).size).toBe(1);
  expect(new Set(verifiers).size).toBe(1);
  const bundle = readFileSync(
    join(import.meta.dir, '../defaults/bundled-defaults.generated.ts'),
    'utf8'
  );
  expect(bundle.split(marker)).toHaveLength(14);
});

interface SchedulerFixture {
  bash: string;
  worktree: string;
  artifacts: string;
  calls: string;
  state: string;
  env: Record<string, string>;
  outputs: Record<string, string>;
}

const config: WorkflowConfig = {
  assistant: 'claude',
  assistants: { claude: {}, codex: {} },
  commands: {},
  defaults: { loadDefaultCommands: false, loadDefaultWorkflows: false },
};

const platform: IWorkflowPlatform = {
  sendMessage: async () => {},
  getStreamingMode: () => 'batch',
  getPlatformType: () => 'test',
};

async function schedulerCase(
  dir: string,
  f: SchedulerFixture,
  lane: string,
  failure: 'failed' | 'missing'
): Promise<void> {
  const file = 'bdc-feature-development-' + lane + '.yaml';
  const parsed = parseWorkflow(readFileSync(join(defaults, file), 'utf8'), file);
  if (!parsed.workflow || !('nodes' in parsed.workflow))
    throw new Error(JSON.stringify(parsed.error));
  const workflow = parsed.workflow;
  const run: WorkflowRun = {
    id: f.env.WORKFLOW_ID!,
    workflow_name: workflow.name,
    conversation_id: 'fixture',
    parent_conversation_id: null,
    codebase_id: null,
    status: 'running',
    user_message: '',
    metadata: { base_branch: 'dev' },
    started_at: new Date(),
    completed_at: null,
    last_activity_at: null,
    working_path: f.worktree,
  };
  const seed = new Map(workflow.nodes.map(node => [node.id, f.outputs[node.id] ?? '']));
  for (const node of ['manifest-evidence-check', 'patch-pr-body', 'verified-repair-containment']) {
    seed.delete(node);
  }
  const events: { step_name: string; event_type: string; data?: { node_output?: string } }[] = [];
  const deps: WorkflowDeps = {
    store: new Proxy(
      {},
      {
        get(_, key) {
          if (key === 'createWorkflowEvent')
            return async (event: (typeof events)[number]) => {
              events.push(event);
            };
          if (key === 'getWorkflowRunStatus') return async () => 'running';
          if (key === 'getCodebaseEnvVars') return async () => ({});
          if (key === 'listWorkflowEvents') return async () => [];
          return async () => null;
        },
      }
    ) as WorkflowDeps['store'],
    getAgentProvider: () => {
      throw new Error('no AI expected');
    },
    loadConfig: async () => config,
  };
  const executed: string[] = [];
  const exec = spyOn(git, 'execFileAsync').mockImplementation(async (command, argv, options) => {
    if (command !== 'bash') return { stdout: '', stderr: '' };
    const script = argv?.[0] ?? '';
    const id = /node-(.*?)-[a-f0-9]+\.sh$/.exec(script)?.[1] ?? script;
    executed.push(id);
    if (id === 'manifest-evidence-check') {
      if (failure === 'failed') {
        throw Object.assign(new Error('fixture evidence failed'), {
          code: 1,
          stdout: '',
          stderr: 'fixture',
        });
      }
      return { stdout: '', stderr: '' };
    }
    if (id !== 'verified-repair-containment') throw new Error('unexpected scheduled node ' + id);
    const path = join(dir, 'scheduled.sh');
    writeFileSync(
      path,
      'export PATH="$JSF_BIN:$PATH"\nhash -r\n' +
        readFileSync(script, 'utf8').replaceAll(
          '/app/packages/overseer/src/merge-holds.ts',
          join(root, 'packages/overseer/src/merge-holds.ts').replaceAll('\\', '/')
        )
    );
    const env = { ...options?.env, ...f.env };
    delete env.GH_TOKEN;
    delete env.GITHUB_TOKEN;
    const result = Bun.spawnSync([f.bash, path], {
      cwd: f.worktree,
      env,
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const stdout = result.stdout.toString();
    const stderr = result.stderr.toString();
    if (result.exitCode !== 0)
      throw Object.assign(new Error(stderr), { code: result.exitCode, stdout, stderr });
    return { stdout, stderr };
  });
  try {
    await executeDagWorkflow(
      deps,
      platform,
      'fixture',
      f.worktree,
      workflow,
      run,
      'claude',
      undefined,
      f.artifacts,
      join(dir, 'logs'),
      'dev',
      'docs',
      config,
      undefined,
      undefined,
      seed
    );
  } finally {
    exec.mockRestore();
  }
  expect(executed).toEqual(['manifest-evidence-check', 'verified-repair-containment']);
  expect(
    events.some(event => event.step_name === 'patch-pr-body' && event.event_type === 'node_skipped')
  ).toBe(true);
  expect(
    events.find(
      event =>
        event.step_name === 'verified-repair-containment' && event.event_type === 'node_completed'
    )?.data?.node_output
  ).toContain('run:blocked read back on exact head');
  const calls = readFileSync(f.calls, 'utf8')
    .trim()
    .split('\n')
    .map(line => JSON.parse(line) as string[]);
  expect(calls.filter(call => call[0] !== 'pr' || call[1] !== 'view')).toEqual([
    ['pr', 'edit', '7', '--repo', 'fixture/repo', '--add-label', 'run:blocked'],
  ]);
}

test(
  'Test 5: verified handoff and failed or missing evidence retain merge containment',
  async () => {
    expect(repair('handoff')).toContain('0 failed');
    registerBuiltinProviders();
    registerCommunityProviders();
    for (const lane of legacy) {
      const dir = fixture('june-shape-fixture.py', ['repair-scheduler', lane]).trim();
      dirs.push(dir);
      const f: SchedulerFixture = JSON.parse(readFileSync(join(dir, 'scheduler.json'), 'utf8'));
      const readyUnheld = readFileSync(f.state, 'utf8');
      for (const failure of ['failed', 'missing'] as const) {
        writeFileSync(f.calls, '');
        writeFileSync(f.state, readyUnheld);
        await schedulerCase(dir, f, lane, failure);
      }
    }
  },
  timeout
);
