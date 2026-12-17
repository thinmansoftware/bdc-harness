import { registerBuiltinProviders, registerCommunityProviders } from '@archon/providers';
import { parseWorkflow } from './loader';
import { BUNDLED_WORKFLOWS } from './defaults/bundled-defaults';
import { afterEach, expect, test } from 'bun:test';
import { createHash, generateKeyPairSync, randomUUID } from 'node:crypto';
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  existsSync,
  readdirSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileAsync, assertCheckoutGitHubBoundary } from '@archon/git';
import { removeTempDirWithRetry } from '@archon/core/test/temp-dir';
import {
  validateScopedGitHubCredential,
  mintScopedGitHubCredential,
  type ScopedGitHubCredential,
} from '@archon/core/github/scoped-credential';
import {
  publishBoundHead,
  assertPublicationScope,
  scanPublication,
  type PublicationScope,
  type PublicationDeps,
} from '@archon/core/workflows/trusted-github-publication';
import { createWorkflowDeps } from '@archon/core/workflows/store-adapter';
import { assertBoundGitHubCliWriteArgs } from '@archon/core/workflows/credential-free-bash';
import { createCodebase } from '@archon/core/db/codebases';
import { getDatabase } from '@archon/core/db/connection';
import { insertOverseerAction } from '@archon/core/db/overseer';
import { listOperatorCards, getOperatorCard } from '@archon/core/db/overseer-briefing';
import { withIsolatedDatabase } from '../../overseer/src/__tests__/isolated-database';
import {
  createDefaultOperatorCardChannels,
  runDueOperatorCardDeliveries,
} from '@archon/overseer/escalation-delivery';
import {
  readRepairHolderRefusal,
  repairHolderDetail,
  validateRepairHolderHandoff,
} from '@archon/overseer';
import { handleRecord } from '@archon/overseer/service';
import type {
  WatchedRunRecord,
  OverseerActionsDeps,
  GitHubClientDeps,
  OverseerRunStoreDeps,
} from '../../overseer/src/types';
import { runAuthorizedEscalation } from '@archon/overseer/authorized-escalation';
import type { M31ActionPermit } from '@archon/overseer/m31-substrate';
import { seedPersistentPermit } from './build-github-write-boundary.fixture';
import { runCascade } from '../../smart-cauldron/src/cascade';
import type { PollResult } from '../../smart-cauldron/src/types';
import type { RunAuthorityRecord } from './reliability/types';
import {
  validateGitHubWriteAdmission,
  assertGitHubWriteAdmission,
  UNBOUND_PHASE1,
} from './reliability/github-write-admission';
import { executeWorkflow } from './executor';
import { executeDagWorkflow } from './dag-executor';
import { handleNodeFailure } from './overseer-bridge';
import { createLogger } from '@archon/paths';
import { assertPhase1BackupRefusal } from './repair-holder-teardown.test';
import { laneEnv, stripPersonalTokens } from '../../paths/src/lane-env';

registerBuiltinProviders();
registerCommunityProviders();

const roots: string[] = [];
const originalEnv = { ...process.env };
const originalFetch = globalThis.fetch;
const root = (): string => {
  const path = mkdtempSync(join(tmpdir(), 'github-boundary-'));
  roots.push(path);
  return path;
};
const quote = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`;
const remote = 'https://github.com/fixture/target.git';
const gitEnv = {
  ...laneEnv(),
  GIT_AUTHOR_NAME: 'Boundary fixture',
  GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
  GIT_COMMITTER_NAME: 'Boundary fixture',
  GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
};
const git = (cwd: string, ...args: string[]): string => {
  const result = Bun.spawnSync(['git', ...args], {
    cwd,
    env: gitEnv,
    stdout: 'pipe',
    stderr: 'pipe',
  });
  if (result.exitCode !== 0) throw new Error(result.stderr.toString());
  return result.stdout.toString().trim();
};
afterEach(() => {
  globalThis.fetch = originalFetch;
  for (const key of Object.keys(process.env)) if (!(key in originalEnv)) delete process.env[key];
  Object.assign(process.env, originalEnv);
  while (roots.length) removeTempDirWithRetry(roots.pop()!);
});

function scoped(access: 'read' | 'write'): ScopedGitHubCredential {
  return {
    token: `synthetic-${access}`,
    repository: 'fixture/target',
    permissions: { contents: access },
    issuedAt: new Date(Date.now() - 1000).toISOString(),
    expiresAt: new Date(Date.now() + 59 * 60_000).toISOString(),
    issuerVerified: true,
  };
}

function publicationFixture(repair = false): {
  scope: PublicationScope;
  deps: PublicationDeps;
  origin: string;
  writes: () => number;
  mintWrites: () => number;
  initial: string;
} {
  const home = root();
  const cwd = join(home, 'work');
  const origin = join(home, 'origin.git');
  mkdirSync(cwd);
  git(home, 'init', '--bare', '--initial-branch=dev', origin);
  git(cwd, 'init', '--initial-branch=dev');
  writeFileSync(join(cwd, 'source.txt'), 'initial\n');
  git(cwd, 'add', '.');
  git(cwd, 'commit', '-m', 'initial');
  const initial = git(cwd, 'rev-parse', 'HEAD');
  git(cwd, 'push', origin, 'HEAD:refs/heads/dev');
  const runId = '1234567890abcdef1234567890abcdef';
  const target = repair ? 'fix/repair' : 'feat/boundary-thread-fixture-run-1234567890ab';
  if (repair) git(cwd, 'push', origin, `HEAD:refs/heads/${target}`);
  writeFileSync(join(cwd, 'source.txt'), 'changed\n');
  git(cwd, 'commit', '-am', 'change');
  const artifactsDir = join(home, 'artifacts');
  mkdirSync(join(artifactsDir, 'authority'), { recursive: true });
  const spec = `WO Class: CODE\nBase branch: dev\ntarget_repo: fixture/target\n${repair ? 'Repair target: PR #42 (branch fix/repair)\n' : ''}`;
  writeFileSync(join(artifactsDir, 'authority', 'work-order.md'), spec);
  const authority: RunAuthorityRecord = {
    runId,
    dispatchId: 'dispatch-fixture',
    woId: 'WO-FIXTURE-01',
    specSource: 'fixture',
    specRevision: 'f'.repeat(40),
    specHash: `sha256:${createHash('sha256').update(spec).digest('hex')}`,
    workflowName: 'bdc-feature-development',
    codebaseId: 'fixture',
    canonicalRemote: remote,
    baseBranch: 'dev',
    baseSha: initial,
    runScopeSha: initial,
    headBranch: 'archon/thread-fixture',
    worktreePath: resolve(cwd),
    workflowRevision: 'fixture',
    bundleRevision: 'fixture',
    engineRevision: 'fixture',
    runtimeImageRevision: null,
    createdAt: new Date().toISOString(),
  };
  let writeCount = 0;
  let mintWriteCount = 0;
  const metadata: Record<string, unknown> = {};
  const deps: PublicationDeps = {
    store: {
      getRunAuthority: async () => structuredClone(authority),
      getWorkflowRun: async () =>
        ({ status: 'running', metadata }) as Awaited<
          ReturnType<PublicationDeps['store']['getWorkflowRun']>
        >,
      updateWorkflowRun: async (_id, update) => {
        Object.assign(metadata, update.metadata);
      },
    },
    credential: async (_repository, access) => {
      if (access === 'write') mintWriteCount++;
      return scoped(access);
    },
    readPr: async () => ({
      state: 'OPEN',
      branch: target,
      head: initial,
      repository: 'fixture/target',
      baseBranch: 'dev',
    }),
    networkGit: async (args, env) => {
      const writing = args.includes('push');
      const expected = Buffer.from(
        `x-access-token:synthetic-${writing ? 'write' : 'read'}`
      ).toString('base64');
      expect(env.GIT_CONFIG_VALUE_2).toBe(`Authorization: Basic ${expected}`);
      if (writing) writeCount++;
      return execFileAsync(
        'git',
        args.map(arg => (arg === remote ? origin : arg)),
        {
          env: {
            ...env,
            ...Object.fromEntries(
              Object.entries(gitEnv).filter(
                ([key]) => key.startsWith('GIT_AUTHOR_') || key.startsWith('GIT_COMMITTER_')
              )
            ),
          },
        }
      );
    },
  };
  return {
    scope: {
      authority,
      cwd: resolve(cwd),
      artifactsDir,
      nodeId: 'commit-and-push',
      target,
      ...(repair ? { repair: { branch: target, prNumber: 42, head: initial } } : {}),
    },
    deps,
    origin,
    writes: () => writeCount,
    mintWrites: () => mintWriteCount,
    initial,
  };
}

test('phase1_test1_token_free_origin', async () => {
  const inherited = {
    PATH: '/usr/bin',
    GH_TOKEN: 'fixture-writer',
    GITHUB_TOKEN: 'fixture-writer',
    GITHUB_APP_RUN_NODES_ID: 'fixture-app',
    GITHUB_APP_RUN_NODES_PRIVATE_KEY_PATH: '/fixture/key',
    GITHUB_APP_TASKMASTER_PRIVATE_KEY: 'fixture-key',
    ARCHON_GITHUB_SERVICE: 'overseer',
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'credential.helper',
    GIT_CONFIG_VALUE_0: 'fixture-writer-helper',
    GIT_ASKPASS: '/fixture/write-helper',
    NODE_OPTIONS: '--require=/fixture/preload',
    BASH_ENV: '/fixture/shell-init',
  };
  for (const launch of [laneEnv, stripPersonalTokens]) {
    const child = launch(inherited);
    for (const name of Object.keys(inherited).filter(name => name !== 'PATH')) {
      expect(child[name as keyof typeof child], name).toBeUndefined();
    }
    expect(child.PATH).toBe('/usr/bin');
  }
  expect(inherited.GH_TOKEN).toBe('fixture-writer');
  const home = root();
  git(home, 'init', '--initial-branch=dev');
  git(
    home,
    'remote',
    'add',
    'origin',
    'https://synthetic-old-writer@github.com/fixture/target.git'
  );
  await assertCheckoutGitHubBoundary(home, remote);
  expect(git(home, 'remote', 'get-url', '--push', 'origin')).toBe(remote);
  git(home, 'config', 'credential.helper', '!echo forbidden');
  await expect(assertCheckoutGitHubBoundary(home, remote)).rejects.toThrow(
    'github_boundary_unsafe_config'
  );
  git(home, 'config', '--unset-all', 'credential.helper');
  for (const [key, value] of [
    ['url.https://elsewhere.invalid/.insteadOf', 'https://github.com/'],
    ['http.extraHeader', 'fixture-auth'],
    ['remote.origin.pushurl', 'https://github.com/fixture/other.git'],
  ]) {
    git(home, 'config', key!, value!);
    await expect(assertCheckoutGitHubBoundary(home, remote)).rejects.toThrow();
    git(home, 'config', '--unset-all', key!);
  }
  for (const mode of ['launch', 'retry', 'resume']) {
    const child = Bun.spawnSync(
      [
        process.execPath,
        '-e',
        'const child=Bun.spawnSync([process.execPath,"-e","process.stdout.write(JSON.stringify(process.env))"],{env:process.env});process.stdout.write(child.stdout)',
      ],
      { env: laneEnv({ ...process.env, ...inherited, MODE: mode }), stdout: 'pipe' }
    );
    const environment = JSON.parse(child.stdout.toString()) as Record<string, string>;
    expect(environment.GH_TOKEN).toBeUndefined();
    expect(environment.GITHUB_APP_RUN_NODES_ID).toBeUndefined();
    expect(environment.ARCHON_GITHUB_SERVICE).toBeUndefined();
  }
});

test('phase1_test3_private_reads', async () => {
  const credential = scoped('read');
  const now = Date.parse(credential.issuedAt);
  credential.expiresAt = new Date(now + 60 * 60_000).toISOString();
  validateScopedGitHubCredential(credential, 'fixture/target', 'read', now);
  for (const bad of [
    { ...credential, expiresAt: '' },
    { ...credential, issuedAt: '' },
    { ...credential, expiresAt: new Date(now - 1).toISOString() },
    { ...credential, expiresAt: new Date(now + 60 * 60_000 + 1).toISOString() },
    { ...credential, repository: 'fixture/other' },
    { ...credential, issuerVerified: false },
    { ...credential, permissions: { contents: 'write' } },
  ])
    expect(() =>
      validateScopedGitHubCredential(bad as ScopedGitHubCredential, 'fixture/target', 'read', now)
    ).toThrow();
  const key = generateKeyPairSync('rsa', { modulusLength: 2048 })
    .privateKey.export({ type: 'pkcs8', format: 'pem' })
    .toString();
  const identity = {
    kind: 'app',
    service: 'run_nodes',
    appId: '1',
    installationId: '2',
    privateKey: key,
    poolId: 'fixture',
    distinct: true,
  } as const;
  let calls = 0;
  const network = (async (_url, init) => {
    calls++;
    expect(JSON.parse(String(init?.body))).toMatchObject({
      repositories: ['target'],
      permissions: { contents: 'read' },
    });
    return Response.json(
      {
        token: 'synthetic-read',
        expires_at: new Date(Date.now() + 59 * 60_000).toISOString(),
        permissions: { contents: 'read' },
        repositories: [{ full_name: 'fixture/target' }],
      },
      { headers: { date: new Date().toUTCString() } }
    );
  }) as typeof fetch;
  await mintScopedGitHubCredential(identity, 'fixture/target', 'read', network);
  await mintScopedGitHubCredential(identity, 'fixture/target', 'read', network);
  expect(calls).toBe(2);
  const fixture = publicationFixture();
  expect(git(fixture.scope.cwd, 'rev-parse', `${fixture.initial}^{commit}`)).toBe(fixture.initial);
  expect(
    readFileSync(join(fixture.scope.artifactsDir, 'authority/work-order.md'), 'utf8')
  ).toContain('Base branch: dev');
});

test('phase1_test4_trusted_publication', async () => {
  for (const repair of [false, true]) {
    const fixture = publicationFixture(repair);
    const expected = git(fixture.scope.cwd, 'rev-parse', 'HEAD');
    const receipt = await publishBoundHead(fixture.scope, fixture.deps);
    expect(receipt.candidate).toBe(expected);
    expect(git(fixture.origin, 'rev-parse', `refs/heads/${fixture.scope.target}`)).toBe(expected);
    expect(fixture.writes()).toBe(1);
    expect(fixture.mintWrites()).toBe(1);
    expect(git(fixture.scope.cwd, 'config', '--local', '--list')).not.toContain('synthetic-write');
  }
  for (const repair of [false, true]) {
    const checkpoint = publicationFixture(repair);
    checkpoint.scope.nodeId = 'checkpoint-push';
    checkpoint.scope.target = 'wip/WO-FIXTURE-01-20261210190000';
    await publishBoundHead(checkpoint.scope, checkpoint.deps);
    expect(checkpoint.writes()).toBe(1);
  }
  const recovery = publicationFixture();
  recovery.scope.nodeId = 'open-pr-if-needed';
  recovery.scope.target = recovery.scope.authority.headBranch;
  await publishBoundHead(recovery.scope, recovery.deps);
  expect(recovery.writes()).toBe(1);
});

test('phase1 draft-hold restore: the lane exact `gh pr ready --undo` is admitted and bound to its PR', () => {
  // pubg_pr_verify_hold restores a draft hold after the branch advanced. The boundary
  // must admit that exact operation, or the PR is left ready (review 6399043491).
  const lane = readFileSync(
    resolve(import.meta.dir, '../../../.archon/workflows/defaults/bdc-feature-development.yaml'),
    'utf8'
  );
  expect(lane).toContain('local draft_action=(pr ready --undo)');
  expect(lane).toContain('gh "${draft_action[@]}" "$number" --repo "$repo"');
  const restore = ['pr', 'ready', '--undo', '42', '--repo', 'thinmansoftware/bdc-harness'];
  expect(assertBoundGitHubCliWriteArgs(restore)).toBe('42');
  expect(
    assertBoundGitHubCliWriteArgs([
      'pr',
      'ready',
      'https://github.com/thinmansoftware/bdc-harness/pull/42',
      '--repo',
      'thinmansoftware/bdc-harness',
    ])
  ).toBe('https://github.com/thinmansoftware/bdc-harness/pull/42');
  expect(assertBoundGitHubCliWriteArgs(['pr', 'edit', '42', '--body', 'b'])).toBe('42');
  for (const args of [
    ['pr', 'ready', '--undo', '--undo', '42'],
    ['pr', 'ready', '--undo=true', '42'],
    ['pr', 'ready', '--undo', '42', '43'],
    ['pr', 'ready', '--undo'],
    ['pr', 'edit', '42', '--undo'],
    ['pr', 'create', '--draft', '--undo'],
  ])
    expect(() => assertBoundGitHubCliWriteArgs(args)).toThrow(
      'github_boundary_cli_arguments_refused'
    );
});

test('phase1_test5_binding_refused', async () => {
  for (const args of [
    ['pr', 'edit', '42', '--base', 'main'],
    ['pr', 'edit', '42', '--add-reviewer=other'],
    ['pr', 'edit', '42', '--add-label', 'merge-approved'],
    ['pr', 'create', '--draft', '--reviewer', 'other'],
    ['issue', 'edit', '42', '--title', 'changed'],
  ])
    expect(() => assertBoundGitHubCliWriteArgs(args)).toThrow(
      'github_boundary_cli_arguments_refused'
    );
  expect(() =>
    assertBoundGitHubCliWriteArgs(['pr', 'edit', '42', '--body', 'new body'])
  ).not.toThrow();
  for (const change of [
    { target: 'main' },
    { target: 'feat/alternate' },
    { nodeId: 'implement' },
    { authority: { ...publicationFixture().scope.authority, runId: 'forged' } },
  ]) {
    const fixture = publicationFixture();
    await expect(publishBoundHead({ ...fixture.scope, ...change }, fixture.deps)).rejects.toThrow();
    expect(fixture.mintWrites()).toBe(0);
    expect(fixture.writes()).toBe(0);
  }
  const fixture = publicationFixture(true);
  fixture.deps.readPr = async () => ({
    state: 'CLOSED',
    branch: fixture.scope.target,
    head: fixture.initial,
    repository: 'fixture/target',
    baseBranch: 'dev',
  });
  await expect(publishBoundHead(fixture.scope, fixture.deps)).rejects.toThrow(
    'github_publication_repair_binding_refused'
  );
  expect(fixture.mintWrites()).toBe(0);
  const positive = publicationFixture();
  expect(await assertPublicationScope(positive.scope, positive.deps)).toBe('fixture/target');
  const marker = join(positive.scope.cwd, 'privileged-hook-ran');
  writeFileSync(
    join(positive.scope.cwd, '.git/hooks/pre-push'),
    `#!/bin/sh\necho unsafe > '${marker.replaceAll('\\', '/')}'\n`,
    { mode: 0o755 }
  );
  await publishBoundHead(positive.scope, positive.deps);
  expect(existsSync(marker)).toBe(false);
});

test('phase1_test7_scan_to_push', async () => {
  const fixture = publicationFixture();
  const before = git(fixture.scope.cwd, 'rev-parse', 'HEAD');
  fixture.deps.scan = async (cwd, range) => {
    await scanPublication(cwd, range);
    writeFileSync(join(fixture.scope.cwd, 'race.txt'), 'race\n');
    git(fixture.scope.cwd, 'add', '.');
    git(fixture.scope.cwd, 'commit', '-m', 'race');
  };
  await expect(publishBoundHead(fixture.scope, fixture.deps)).rejects.toThrow(
    'github_publication_candidate_moved'
  );
  expect(fixture.writes()).toBe(0);
  expect(fixture.mintWrites()).toBe(0);
  const stale = publicationFixture(true);
  stale.deps.scan = async (cwd, range) => {
    await scanPublication(cwd, range);
    const tree = git(stale.scope.cwd, 'rev-parse', 'HEAD^{tree}');
    const foreign = git(
      stale.scope.cwd,
      'commit-tree',
      tree,
      '-p',
      stale.initial,
      '-m',
      'foreign-race'
    );
    git(stale.scope.cwd, 'push', stale.origin, `${foreign}:refs/heads/${stale.scope.target}`);
  };
  await expect(publishBoundHead(stale.scope, stale.deps)).rejects.toThrow();
  expect(git(stale.origin, 'rev-parse', `refs/heads/${stale.scope.target}`)).not.toBe(
    stale.initial
  );
  const secret = publicationFixture();
  // Synthetic, nonfunctional sample with enough entropy for the pinned scanner.
  // A repeated-character token is below Gitleaks' entropy threshold.
  writeFileSync(
    join(secret.scope.cwd, 'credential.txt'),
    `GITHUB_TOKEN=ghp_${'aB3dE5fG7hJ9kL2mN4pQ6rS8tU0vW1xY3zA5'}\n`
  );
  git(secret.scope.cwd, 'add', '.');
  git(secret.scope.cwd, 'commit', '-m', 'synthetic-secret');
  await expect(publishBoundHead(secret.scope, secret.deps)).rejects.toThrow();
  expect(secret.writes()).toBe(0);
  expect(secret.mintWrites()).toBe(0);
  const ordinary = publicationFixture();
  const first = await publishBoundHead(ordinary.scope, ordinary.deps);
  const divergent = git(
    ordinary.scope.cwd,
    'commit-tree',
    git(ordinary.scope.cwd, 'rev-parse', 'HEAD^{tree}'),
    '-p',
    ordinary.initial,
    '-m',
    'divergent'
  );
  git(ordinary.scope.cwd, 'update-ref', 'HEAD', divergent);
  const issuedBefore = ordinary.mintWrites();
  await expect(publishBoundHead(ordinary.scope, ordinary.deps)).rejects.toThrow();
  expect(ordinary.mintWrites()).toBe(issuedBefore);
  expect(git(ordinary.origin, 'rev-parse', `refs/heads/${ordinary.scope.target}`)).toBe(
    first.candidate
  );
  expect(before).toMatch(/^[0-9a-f]{40}$/);
});

test('phase1_test8_phase_admission', async () => {
  const active = 'a'.repeat(40);
  validateGitHubWriteAdmission({ phase: 1, build_sha: active }, active);
  const parsed = parseWorkflow(
    BUNDLED_WORKFLOWS['bdc-feature-development']!,
    'bdc-feature-development.yaml'
  );
  expect(parsed.error).toBeNull();
  const admissionPath = join(root(), 'admission.json');
  writeFileSync(admissionPath, JSON.stringify({ phase: 1, build_sha: active }));
  const server = {
    read: async () => JSON.parse(readFileSync(admissionPath, 'utf8')) as unknown,
    activeSha: active,
  };
  await assertGitHubWriteAdmission(parsed.workflow!, {}, server);
  await expect(
    assertGitHubWriteAdmission({ ...parsed.workflow!, nodes: [] }, {}, server)
  ).rejects.toThrow('github_write_workflow_binding_mismatch');
  for (const configuration of [
    null,
    {},
    { phase: 0, build_sha: active },
    { phase: 2, build_sha: active },
    { phase: 1, build_sha: 'b'.repeat(40) },
  ]) {
    expect(() => validateGitHubWriteAdmission(configuration, active)).toThrow();
  }
  expect(() =>
    validateGitHubWriteAdmission({ phase: 1, build_sha: active }, active, {
      GITHUB_WRITE_PHASE: '1',
    })
  ).toThrow('github_write_phase_model_override');
  for (const mode of ['launch', 'retry', 'resume']) {
    const result = await executeWorkflow(
      {} as Parameters<typeof executeWorkflow>[0],
      {} as Parameters<typeof executeWorkflow>[1],
      'fixture',
      root(),
      { name: 'bdc-feature-development', nodes: [] },
      mode,
      'fixture'
    );
    expect(result.success).toBe(false);
    expect(result.error).toContain('github_write_phase_');
  }
});

test('phase1_test8_unbound_lane_refused_launch_and_resume', async () => {
  const directory = join(import.meta.dir, '../../../.archon/workflows/defaults');
  const variants = readdirSync(directory).filter(file =>
    /^bdc-feature-development-.+\.yaml$/.test(file)
  );
  expect(variants).toHaveLength(12);
  for (const file of variants) {
    const name = file.slice(0, -5);
    for (const mode of ['launch', 'retry', 'resume']) {
      const result = await executeWorkflow(
        {} as Parameters<typeof executeWorkflow>[0],
        {} as Parameters<typeof executeWorkflow>[1],
        'fixture',
        root(),
        { name, nodes: [] },
        mode,
        'fixture'
      );
      expect(result).toEqual({ success: false, error: UNBOUND_PHASE1 });
    }
    const text = readFileSync(join(directory, file), 'utf8');
    expect(text.indexOf(UNBOUND_PHASE1)).toBeLessThan(text.indexOf('      set -euo pipefail'));
  }
});

test('phase1_test7_backup_dirty_allowed', () => {
  assertPhase1BackupRefusal('dirty');
});
test('phase1_test7_backup_clean_allowed', () => {
  assertPhase1BackupRefusal('clean');
  assertPhase1BackupRefusal('resumed');
});
test('phase1_test1_lane_backup_bound', () => {
  const text = readFileSync(
    join(import.meta.dir, '../../../.archon/workflows/defaults/bdc-feature-development.yaml'),
    'utf8'
  );
  const checkout = text.slice(
    text.indexOf('  - id: checkout-repair-target'),
    text.indexOf('  - id: check-already-satisfied')
  );
  expect(checkout).not.toMatch(/pubg_push|git push|commit-tree|read-tree/);
  expect(checkout).toContain('RTW_TEST_HARNESS');
  expect(text).toContain('PUBG_CORE_SHA256=');
  const python = readFileSync(
    join(
      import.meta.dir,
      '../../../.archon/workflows/defaults/__tests__/fixtures/june-shape-fixture.py'
    ),
    'utf8'
  );
  expect(python).not.toContain('def p_backup(');
  expect(python).not.toContain("('checkout-repair-target backup/'");
});

type Routing = 'off' | 'routed' | 'unowned' | 'missing';
let fixtureKey: string | undefined;
function enableFixtureEscalation(): void {
  getDatabase();
  for (const key of Object.keys(process.env))
    if (key.startsWith('GITHUB_APP_')) delete process.env[key];
  fixtureKey ??= generateKeyPairSync('rsa', { modulusLength: 2048 })
    .privateKey.export({ type: 'pkcs8', format: 'pem' })
    .toString();
  Object.assign(process.env, {
    GITHUB_APP_RUN_NODES_ID: '101',
    GITHUB_APP_RUN_NODES_INSTALLATION_ID: '201',
    GITHUB_APP_RUN_NODES_PRIVATE_KEY: fixtureKey,
    GH_TOKEN: 'synthetic-owner-read',
    GITHUB_TOKEN: 'synthetic-owner-read',
    OVERSEER_ENABLED: 'true',
    OVERSEER_EMERGENCY_STOP: 'false',
    OVERSEER_DRY_RUN: 'false',
    OVERSEER_ESCALATION_ACTIONS_ENABLED: 'true',
    OVERSEER_USE_FAKE_GITHUB_ADAPTER: '1',
    OVERSEER_FAKE_GITHUB_REPOSITORIES: 'thinmansoftware/bdc-harness',
    BUILDER_MONITOR_WEBHOOK_URL: 'https://fixture.invalid/monitor',
  });
}

async function exerciseRefusal(input: {
  reason: 'prior_holder_backup_required' | 'resumed_holder_multiple_terminal_runs';
  start: 'direct' | 'cascade';
  permit?: M31ActionPermit;
  branch?: 'gate' | 'no-climb';
  routing?: Routing;
  expectDenied?: boolean;
  probe?: boolean;
}): Promise<void> {
  const routing = input.routing ?? 'off';
  process.env.OVERSEER_OWNER_ROUTING = routing === 'off' ? 'off' : 'on';
  const posts: Record<string, unknown>[] = [];
  globalThis.fetch = (async (request, init) => {
    const url = String(request instanceof Request ? request.url : request);
    if (url === 'https://fixture.invalid/monitor') {
      posts.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return new Response('ok');
    }
    if (url.includes('/search/issues'))
      return Response.json({
        items: [
          {
            number: 4321,
            title: 'WO-FIXTURE-01',
            state: 'open',
            labels: routing === 'unowned' ? [] : [{ name: 'owner:codex' }],
          },
        ],
      });
    if (url.includes('/issues/4321/comments'))
      return Response.json([
        {
          body: 'Owner assigned: codex\nAssigned by: John Ranson\nAssigned at: 2026-12-10\nQuote: codex owns this',
          created_at: new Date().toISOString(),
        },
      ]);
    if (url.includes('/contents/'))
      return Response.json({
        type: 'file',
        content: Buffer.from('WO Class: CODE\n').toString('base64'),
        encoding: 'base64',
      });
    throw new Error(`unexpected fixture network endpoint:${new URL(url).pathname}`);
  }) as typeof fetch;
  const home = root();
  const artifacts = join(home, 'artifacts');
  const logs = join(home, 'logs');
  mkdirSync(join(artifacts, 'authority'), { recursive: true });
  mkdirSync(logs);
  const db = getDatabase();
  const conversation = randomUUID();
  await db.query(
    'INSERT INTO remote_agent_conversations (id, platform_type, platform_conversation_id) VALUES ($1, $2, $3)',
    [conversation, 'cli', conversation]
  );
  const codebase = await createCodebase({ name: `fixture-${conversation}`, default_cwd: home });
  const deps = createWorkflowDeps();
  const metadata = {
    github_write_boundary_phase: 1,
    targetRepo: 'thinmansoftware/bdc-harness',
    ...(input.start === 'direct' && input.permit ? { overseer_m31_permit: input.permit } : {}),
  };
  let run = await deps.store.createWorkflowRun({
    workflow_name: 'bdc-feature-development',
    conversation_id: conversation,
    codebase_id: codebase.id,
    user_message: 'WO-FIXTURE-01',
    metadata,
  });
  await deps.store.updateWorkflowRun(run.id, { status: 'running' });
  run = (await deps.store.getWorkflowRun(run.id))!;
  const spec = 'WO Class: CODE\nBase branch: dev\ntarget_repo: thinmansoftware/bdc-harness\n';
  writeFileSync(join(artifacts, 'authority/work-order.md'), spec);
  const authority: RunAuthorityRecord = {
    runId: run.id,
    dispatchId: conversation,
    woId: 'WO-FIXTURE-01',
    specSource: 'fixture',
    specRevision: 'f'.repeat(40),
    specHash: `sha256:${createHash('sha256').update(spec).digest('hex')}`,
    workflowName: 'bdc-feature-development',
    codebaseId: codebase.id,
    canonicalRemote: 'https://github.com/thinmansoftware/bdc-harness.git',
    baseBranch: 'dev',
    baseSha: 'a'.repeat(40),
    runScopeSha: 'a'.repeat(40),
    headBranch: 'archon/thread-fixture',
    worktreePath: resolve(home),
    workflowRevision: 'fixture',
    bundleRevision: 'fixture',
    engineRevision: 'fixture',
    runtimeImageRevision: null,
    createdAt: new Date().toISOString(),
  };
  await deps.store.createRunAuthority(authority);
  const handoff = validateRepairHolderHandoff(
    {
      holder_path: "/fixture/holder's worktree",
      branch: 'fix/held',
      receiving_run_id: run.id,
      holder_run_ids: ['holder-a', 'holder-b'],
      reason: input.reason,
      command: '',
      location: 'inside archon-app-1 as the app user',
    },
    run.id
  );
  const detail = repairHolderDetail(handoff);
  const refusalLine = detail.split('\n')[0]!;
  const stdout = `${refusalLine}\nBDC_REPAIR_HOLDER_HANDOFF ${JSON.stringify(handoff)}\n`;
  const probePath = join(artifacts, 'boundary-probe.txt');
  const probe =
    input.probe &&
    input.start === 'direct' &&
    !input.permit &&
    input.reason === 'prior_holder_backup_required'
      ? `if gh pr merge 1 --repo thinmansoftware/bdc-harness 2>${quote(probePath)}; then exit 99; fi\n`
      : '';
  const bash = `${probe}printf '%s' ${quote(stdout)}\nprintf '%s\\n' ${quote(refusalLine)} >&2\nexit 1\n`;
  const messages: string[] = [];
  const config = { assistant: 'claude', commands: {}, assistants: { claude: {}, codex: {} } };
  await executeDagWorkflow(
    deps,
    {
      sendMessage: async (_id, message) => {
        messages.push(message);
      },
      getStreamingMode: () => 'batch',
      getPlatformType: () => 'cli',
    },
    conversation,
    home,
    {
      name: 'bdc-feature-development',
      nodes: [{ id: 'checkout-repair-target', bash, abort_run_on_failure: true }],
    },
    run,
    'claude',
    undefined,
    artifacts,
    logs,
    'dev',
    'docs',
    config
  );
  if (probe) expect(readFileSync(probePath, 'utf8')).toContain('github_boundary_cli_verb_refused');
  const stored = (await deps.store.getWorkflowRun(run.id))!;
  const refusal = readRepairHolderRefusal(stored.metadata, run.id);
  expect(refusal?.handoff, JSON.stringify(stored.metadata)).toEqual(handoff);
  expect(messages.filter(message => message.includes('abort_run_on_failure'))).toHaveLength(1);
  expect(messages.find(message => message.includes('abort_run_on_failure'))).toContain(detail);
  expect(posts).toHaveLength(input.start === 'direct' && input.permit ? 0 : 1);
  if (posts.length)
    expect(posts[0]).toMatchObject({ action: 'needs_human', run_id: run.id, detail });
  // A duplicate bridge observation must reuse the persisted checkout event.
  const eventsBefore = await deps.store.listWorkflowEvents(run.id);
  const bridgeArgs = [
    {
      store: deps.store,
      emitter: { emit: () => {} },
      log: createLogger('boundary-fixture'),
      logNodeError: async () => {},
    },
    stored,
    { id: 'checkout-repair-target', bash },
    {
      errorMsg: refusalLine,
      logDir: logs,
      woId: 'WO-FIXTURE-01',
      nodeType: 'bash',
      extraEventData: { phase1_repair_holder_handoff: handoff },
    },
  ] as const;
  await handleNodeFailure(...bridgeArgs);
  expect(
    (await deps.store.listWorkflowEvents(run.id)).filter(
      event => event.event_type === 'node_failed'
    )
  ).toHaveLength(eventsBefore.filter(event => event.event_type === 'node_failed').length);
  if (input.start === 'cascade') {
    expect(stored.metadata.overseer_m31_permit).toBeUndefined();
    const poll: PollResult = {
      runId: run.id,
      terminalStatus: 'failed',
      validatorVerdict: 'unknown',
      prUrl: null,
      prMergeable: null,
      servedModelId: null,
      rawMetadata: {
        ...stored.metadata,
        error: stored.error ?? detail,
        failed_nodes:
          input.branch === 'no-climb'
            ? ['capture-run-scope', 'repair-gate-fail']
            : ['checkout-repair-target', 'repair-gate-fail'],
      },
    };
    const outDir = join(home, 'cascade');
    const dispatchId = randomUUID();
    const options: Parameters<typeof runCascade>[0] = {
      woId: 'WO-FIXTURE-01',
      woClass: 'CODE',
      project: 'thinmansoftware/bdc-harness',
      entryOverride: 'cursor',
      dispatchId,
      outDir,
      ...(input.permit ? { overseerPermit: input.permit } : {}),
      deps: {
        findWoClaim: async () => null,
        listOpenWoPullRequests: async () => [],
        readWoSpec: async () => spec,
        seatUsage: async () => ({
          cursor: { limit_source: 'measured', windows: [{ name: '5h', used_percent: 0 }] },
        }),
        seatCutoff: async () => 95,
        fetchNodeTimeouts: async () => ({}),
        fire: async () => ({
          ok: true,
          runId: run.id,
          conversationId: conversation,
          infraError: null,
        }),
        poll: async () => poll,
      },
    };
    const cascade = await runCascade(options);
    expect(cascade.status).toBe(input.branch === 'no-climb' ? 'blocked' : 'gate-misfire');
    await runCascade(options);
    expect((await deps.store.getWorkflowRun(run.id))?.metadata.overseer_m31_permit).toBeUndefined();
  }
  const watcher: WatchedRunRecord = {
    runId: run.id,
    woId: 'WO-FIXTURE-01',
    owner: 'thinmansoftware',
    repo: 'bdc-harness',
    status: 'failed',
    metadata: stored.metadata,
    action: 'escalate',
    errorClass: 'worktree_collision',
    reason: detail,
    decision: { decision: 'escalate', reason: detail },
    prEvidence: {
      exists: false,
      state: 'missing',
      checks: { total: 0, passed: 0, failed: 0, pending: 0 },
      mergeable: null,
    },
    lastEvent: eventsBefore.at(-1),
  };
  const watcherDeps: OverseerRunStoreDeps & OverseerActionsDeps & GitHubClientDeps = {
    listRunsForWatch: async () => [],
    listRunEvents: deps.store.listWorkflowEvents,
    insertOverseerAction,
    findPullRequest: async () => {
      throw new Error('unexpected GitHub read');
    },
    mergePullRequest: async () => {
      throw new Error('unexpected mutation');
    },
  };
  await handleRecord(watcher, watcherDeps, true, 'boundary-fixture');
  await handleRecord(watcher, watcherDeps, true, 'boundary-fixture');
  const cards = (await listOperatorCards({ limit: 100 })).items
    .map(view => view.card)
    .filter(card => card.run_id === run.id);
  expect(cards).toHaveLength(input.permit && !input.expectDenied ? 1 : 0);
  if (input.permit && !input.expectDenied) {
    const card = cards[0]!;
    expect(card.blocker).toBe(detail);
    expect(card.responsible_actor).toBe(
      routing === 'off' ? 'acting-xo' : routing === 'unowned' ? 'unowned' : 'codex'
    );
    const channels = createDefaultOperatorCardChannels({
      owner_routing_mode: routing === 'off' ? 'off' : 'on',
      owner_routes_json:
        routing === 'routed'
          ? JSON.stringify({
              codex: { recipient: 't3-desk-local', thread_id: 'fixture-owner-thread' },
            })
          : undefined,
    });
    await runDueOperatorCardDeliveries({ owner: 'boundary-fixture', channels });
    const countAfterFirst = posts.length;
    await runDueOperatorCardDeliveries({ owner: 'boundary-fixture', channels });
    expect(posts).toHaveLength(countAfterFirst);
    const view = await getOperatorCard(card.card_id);
    expect(view?.jobs.every(job => job.state === 'succeeded')).toBe(true);
    const cardPost = posts.find(post => post.card_id === card.card_id);
    expect(cardPost?.action).toBe(
      ['unowned', 'missing'].includes(routing) ? 'needs_owner' : 'needs_human'
    );
    expect(String(cardPost?.detail)).toContain(input.reason);
    if (routing === 'missing') expect(String(cardPost?.detail)).toContain('owner_route_missing');
    const rows = await db.query<{ idempotency_key: string }>(
      'SELECT idempotency_key FROM agent_dispatch_messages WHERE correlation_id = $1',
      [run.id]
    );
    expect(rows.rows.filter(row => row.idempotency_key.endsWith(':owner'))).toHaveLength(
      routing === 'routed' ? 1 : 0
    );
    expect(posts.filter(post => post.card_id === undefined)).toHaveLength(
      input.start === 'cascade' ? 1 : 0
    );
  } else {
    await runDueOperatorCardDeliveries({
      owner: 'boundary-fixture',
      channels: createDefaultOperatorCardChannels({ owner_routing_mode: 'off' }),
    });
    expect(posts).toHaveLength(input.start === 'direct' && input.permit ? 0 : 1);
    const jobs = await db.query<{ count: number }>(
      'SELECT count(*) as count FROM overseer_operator_card_delivery_jobs'
    );
    expect(Number(jobs.rows[0]?.count)).toBe(0);
  }
  const missing = { ...stored.metadata };
  delete missing.phase1_repair_holder_refusal;
  await expect(
    handleRecord({ ...watcher, metadata: missing }, watcherDeps, true, 'boundary-fixture')
  ).rejects.toThrow('repair_holder_handoff_missing');
  const conflicting = {
    ...stored.metadata,
    phase1_repair_holder_refusal: { ...refusal!, source_event_id: 'conflicting-checkout-id' },
  };
  await expect(
    handleRecord({ ...watcher, metadata: conflicting }, watcherDeps, true, 'boundary-fixture')
  ).rejects.toThrow('repair_holder_checkout_event_conflict');
  expect((await deps.store.getWorkflowRun(run.id))?.metadata.overseer_m31_permit).toEqual(
    metadata.overseer_m31_permit
  );
}

test('phase1_test9_permitless_refusal_handoff', async () => {
  enableFixtureEscalation();
  for (const reason of [
    'prior_holder_backup_required',
    'resumed_holder_multiple_terminal_runs',
  ] as const) {
    for (const start of ['direct', 'cascade'] as const)
      await withIsolatedDatabase(() => exerciseRefusal({ reason, start, probe: true }));
  }
});

test('phase1_test10_permitted_refusal_one_card', async () => {
  enableFixtureEscalation();
  for (const reason of [
    'prior_holder_backup_required',
    'resumed_holder_multiple_terminal_runs',
  ] as const) {
    for (const start of ['direct', 'cascade'] as const) {
      for (const routing of ['off', 'routed', 'unowned', 'missing'] as const) {
        for (const branch of (start === 'cascade' ? ['gate', 'no-climb'] : ['gate']) as (
          | 'gate'
          | 'no-climb'
        )[]) {
          await withIsolatedDatabase(async () => {
            const permit = await seedPersistentPermit(
              randomUUID(),
              'STAGING_MUTATION',
              'escalation'
            );
            await exerciseRefusal({ reason, start, permit, branch, routing });
          });
        }
      }
    }
  }
  for (const reason of [
    'prior_holder_backup_required',
    'resumed_holder_multiple_terminal_runs',
  ] as const) {
    await withIsolatedDatabase(async () => {
      const valid = await seedPersistentPermit(randomUUID(), 'STAGING_MUTATION', 'escalation');
      await exerciseRefusal({
        reason,
        start: 'direct',
        permit: { ...valid, valid_until: '2000-01-01T00:00:00.000Z' },
        expectDenied: true,
      });
    });
  }
}, 120_000);

test('phase1_test11_refusal_no_authority_writes', async () => {
  enableFixtureEscalation();
  for (const reason of [
    'prior_holder_backup_required',
    'resumed_holder_multiple_terminal_runs',
  ] as const) {
    for (const permitted of [false, true]) {
      await withIsolatedDatabase(async () => {
        const permits = permitted
          ? [
              await seedPersistentPermit(randomUUID(), 'STAGING_MUTATION', 'escalation'),
              await seedPersistentPermit(randomUUID(), 'STAGING_MUTATION', 'escalation'),
            ]
          : [];
        const db = getDatabase();
        await db.query(
          "CREATE TRIGGER phase1_no_proposal_insert BEFORE INSERT ON overseer_m31_action_proposals BEGIN SELECT RAISE(ABORT, 'phase1_authority_write'); END"
        );
        await db.query(
          "CREATE TRIGGER phase1_no_permit_insert BEFORE INSERT ON overseer_m31_execution_receipts BEGIN SELECT RAISE(ABORT, 'phase1_authority_write'); END"
        );
        for (const [index, start] of (['direct', 'cascade'] as const).entries())
          await exerciseRefusal({ reason, start, permit: permits[index] });
        const receipts = await db.query<{ count: number }>(
          'SELECT count(*) AS count FROM overseer_m31_execution_receipts'
        );
        expect(Number(receipts.rows[0]?.count)).toBe(0);
        const actions = await db.query<{ action: string }>('SELECT action FROM overseer_actions');
        expect(
          actions.rows.every(row =>
            ['fake_escalation_attempt', 'escalation_denied'].includes(row.action)
          )
        ).toBe(true);
        const messages = await db.query<{ task_type: string }>(
          'SELECT task_type FROM agent_dispatch_messages'
        );
        expect(
          messages.rows.every(row => ['run_report', 'agent_message'].includes(row.task_type))
        ).toBe(true);
        if (permits[0]) {
          const denied = await runAuthorizedEscalation('fixture-denied', {
            permit: { ...permits[0], valid_until: '2000-01-01T00:00:00.000Z' },
            actor: 'boundary-fixture',
          });
          expect(denied.accepted).toBe(false);
        }
      });
    }
  }
}, 120_000);
