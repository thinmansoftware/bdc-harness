import { createHash } from 'node:crypto';
import {
  parseRepairTarget,
  parseDeclaredTargetRepo,
} from '@archon/workflows/reliability/run-branch-identity';
import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises';
import { tmpdir, devNull } from 'node:os';
import { join } from 'node:path';
import { execFileAsync, canonicalGitHubRemote } from '@archon/git';
import { laneEnv } from '@archon/paths';
import type { RunAuthorityRecord } from '@archon/workflows/reliability/types';
import type { IWorkflowStore } from '@archon/workflows/store';
import {
  validateScopedGitHubCredential,
  type ScopedGitHubCredential,
} from '../github/scoped-credential';

export interface PublicationScope {
  authority: RunAuthorityRecord;
  nodeId: string;
  cwd: string;
  target: string;
  artifactsDir: string;
  repair?: { branch: string; prNumber: number; head: string };
}

export interface PublicationDeps {
  store: Pick<IWorkflowStore, 'getRunAuthority' | 'getWorkflowRun' | 'updateWorkflowRun'>;
  credential: (repository: string, access: 'read' | 'write') => Promise<ScopedGitHubCredential>;
  /** The live same-repository PR read happens before write issuance. */
  readPr: (
    repository: string,
    number: number
  ) => Promise<{
    state: string;
    branch: string;
    head: string;
    repository: string;
    baseBranch: string;
  }>;
  scan?: (cwd: string, range: string) => Promise<void>;
  /** Authenticated Git transport boundary; local object operations stay real. */
  networkGit?: (
    args: string[],
    env: NodeJS.ProcessEnv
  ) => Promise<{ stdout: string; stderr: string }>;
  isActive?: () => boolean;
}

const PUBLISHERS = new Set([
  'checkpoint-push',
  'commit-and-push',
  'open-pr-if-needed',
  'hold-if-findings',
  'patch-pr-body',
]);
const sha = (value: string): boolean => /^[0-9a-f]{40}$/.test(value);

export function credentialGitEnv(credential: ScopedGitHubCredential): NodeJS.ProcessEnv {
  return {
    ...laneEnv(),
    GIT_CONFIG_COUNT: '4',
    GIT_CONFIG_KEY_0: 'credential.helper',
    GIT_CONFIG_VALUE_0: '',
    GIT_CONFIG_KEY_1: 'core.hooksPath',
    GIT_CONFIG_VALUE_1: process.platform === 'win32' ? 'NUL' : devNull,
    GIT_CONFIG_KEY_2: 'http.https://github.com/.extraHeader',
    GIT_CONFIG_VALUE_2: `Authorization: Basic ${Buffer.from(`x-access-token:${credential.token}`).toString('base64')}`,
    GIT_CONFIG_KEY_3: 'protocol.ext.allow',
    GIT_CONFIG_VALUE_3: 'never',
  };
}

export async function assertPublicationScope(
  scope: PublicationScope,
  deps: PublicationDeps
): Promise<string> {
  const current = await deps.store.getRunAuthority(scope.authority.runId);
  const run = await deps.store.getWorkflowRun(scope.authority.runId);
  if (
    !current ||
    JSON.stringify(current) !== JSON.stringify(scope.authority) ||
    run?.status !== 'running' ||
    deps.isActive?.() === false ||
    current.workflowName !== 'bdc-feature-development' ||
    !PUBLISHERS.has(scope.nodeId) ||
    current.worktreePath !== scope.cwd
  )
    throw new Error('github_publication_binding_refused');
  const remote = canonicalGitHubRemote(current.canonicalRemote);
  const repository = remote.slice('https://github.com/'.length, -4);
  if (
    !/^(?:feat|fix|wip|wo|archon)\/[A-Za-z0-9_./-]+$/.test(scope.target) ||
    ['main', 'master', 'dev', 'staging', current.baseBranch].includes(scope.target)
  ) {
    throw new Error('github_publication_target_refused');
  }
  await execFileAsync('git', ['check-ref-format', '--branch', scope.target], { env: laneEnv() });
  const spec = await readFile(join(scope.artifactsDir, 'authority', 'work-order.md'));
  if (`sha256:${createHash('sha256').update(spec).digest('hex')}` !== current.specHash) {
    throw new Error('github_publication_frozen_spec_mismatch');
  }
  if (parseDeclaredTargetRepo(spec) !== repository)
    throw new Error('github_publication_frozen_repository_mismatch');
  const declaredRepair = parseRepairTarget(spec);
  if (scope.nodeId !== 'checkpoint-push' && Boolean(declaredRepair) !== Boolean(scope.repair)) {
    throw new Error('github_publication_repair_checkout_missing');
  }
  if (scope.repair) {
    if (
      declaredRepair?.branch !== scope.repair.branch ||
      declaredRepair.prNumber !== scope.repair.prNumber
    ) {
      throw new Error('github_publication_repair_frozen_target_mismatch');
    }
    const live = await deps.readPr(repository, scope.repair.prNumber);
    if (
      (scope.nodeId !== 'checkpoint-push' && scope.target !== scope.repair.branch) ||
      !sha(scope.repair.head) ||
      live.state !== 'OPEN' ||
      live.repository !== repository ||
      live.branch !== scope.repair.branch ||
      live.head !== scope.repair.head ||
      live.baseBranch !== current.baseBranch
    )
      throw new Error('github_publication_repair_binding_refused');
  }
  if (scope.nodeId === 'checkpoint-push') {
    if (!scope.target.startsWith(`wip/${current.woId}-`))
      throw new Error('github_publication_target_refused');
  } else if (
    !scope.repair &&
    !(scope.nodeId === 'open-pr-if-needed' && scope.target === current.headBranch)
  ) {
    const marker = current.runId.replace(/[^0-9a-f]/g, '').slice(0, 12);
    if (!marker || !scope.target.endsWith(`-run-${marker}`))
      throw new Error('github_publication_target_refused');
  }
  return repository;
}

/** Runs trusted scanner code against an immutable candidate in a private bare clone. */
export async function scanPublication(cwd: string, range: string): Promise<void> {
  const scanRoot = await mkdtemp(join(tmpdir(), 'archon-scan-'));
  try {
    const config = join(scanRoot, 'config.toml');
    const ignore = join(scanRoot, 'ignore');
    await writeFile(config, '[extend]\nuseDefault = true\n');
    await writeFile(ignore, '');
    const env = Object.fromEntries(
      Object.entries(laneEnv()).filter(([name]) => !name.startsWith('GITLEAKS_'))
    );
    await execFileAsync(
      'gitleaks',
      [
        'git',
        '--redact',
        '--no-banner',
        '--config',
        config,
        '--gitleaks-ignore-path',
        ignore,
        '--ignore-gitleaks-allow',
        '--log-opts',
        `--diff-merges=separate ${range}`,
        cwd,
      ],
      { cwd: scanRoot, env }
    );
  } finally {
    await rm(scanRoot, { recursive: true, force: true });
  }
}

/** Only server-owned operation shapes reach Git; operands follow option termination. */
async function publicationNetworkGit(
  args: string[],
  env: NodeJS.ProcessEnv
): Promise<{ stdout: string; stderr: string }> {
  if (args[0] === 'ls-remote' && args.length === 3)
    return execFileAsync('git', ['ls-remote', '--', args[1] ?? '', args[2] ?? ''], { env });
  if (args[0] === '-C' && args[2] === 'fetch' && args[3] === '--no-tags' && args.length === 6)
    return execFileAsync('git', ['fetch', '--no-tags', '--', args[4] ?? '', args[5] ?? ''], {
      cwd: args[1],
      env,
    });
  const lease = /^--force-with-lease=(refs\/heads\/[A-Za-z0-9_./-]+):([0-9a-f]{40})?$/.exec(
    args[3] ?? ''
  );
  if (args[0] === '-C' && args[2] === 'push' && args.length === 6 && lease)
    return execFileAsync(
      'git',
      [
        'push',
        `--force-with-lease=${lease[1]}:${lease[2] ?? ''}`,
        '--',
        args[4] ?? '',
        args[5] ?? '',
      ],
      { cwd: args[1], env }
    );
  throw new Error('github_publication_transport_arguments_refused');
}

/** No model code, repo config, hooks or command arguments execute with a writer. */
export async function publishBoundHead(
  scopeInput: PublicationScope,
  deps: PublicationDeps
): Promise<{ candidate: string; old: string | null; target: string }> {
  const scope = structuredClone(scopeInput);
  const repository = await assertPublicationScope(scope, deps);
  const remote = canonicalGitHubRemote(scope.authority.canonicalRemote);
  const ref = `refs/heads/${scope.target}`;
  const candidate = (
    await execFileAsync('git', ['rev-parse', '--verify', 'HEAD^{commit}'], {
      cwd: scope.cwd,
      env: laneEnv(),
    })
  ).stdout.trim();
  if (!sha(candidate)) throw new Error('github_publication_candidate_invalid');
  const run = await deps.store.getWorkflowRun(scope.authority.runId);
  const bindingKey =
    scope.nodeId === 'checkpoint-push'
      ? 'phase1_checkpoint_target'
      : scope.target === scope.authority.headBranch
        ? 'phase1_admission_target'
        : 'phase1_final_target';
  const previousTarget = run?.metadata[bindingKey];
  if (previousTarget !== undefined && previousTarget !== scope.target)
    throw new Error('github_publication_target_changed');
  if (previousTarget === undefined)
    await deps.store.updateWorkflowRun(scope.authority.runId, {
      metadata: { [bindingKey]: scope.target },
    });
  const networkGit = deps.networkGit ?? publicationNetworkGit;
  const read = await deps.credential(repository, 'read');
  validateScopedGitHubCredential(read, repository, 'read');
  const remoteResult = await networkGit(['ls-remote', remote, ref], credentialGitEnv(read));
  const lines = remoteResult.stdout.trim().split('\n').filter(Boolean);
  if (lines.length > 1) throw new Error('github_publication_old_ref_ambiguous');
  const old = lines.length ? lines[0].split(/\s+/)[0] : null;
  if (old !== null && !sha(old)) throw new Error('github_publication_old_ref_invalid');
  if (scope.repair && scope.nodeId !== 'checkpoint-push' && old !== scope.repair.head)
    throw new Error('github_publication_repair_lease_refused');
  const scratch = await mkdtemp(join(tmpdir(), 'archon-publisher-'));
  const bare = join(scratch, 'objects.git');
  try {
    await execFileAsync(
      'git',
      [
        '-c',
        `core.hooksPath=${process.platform === 'win32' ? 'NUL' : devNull}`,
        'clone',
        '--bare',
        '--no-hardlinks',
        '--',
        scope.cwd,
        bare,
      ],
      { env: laneEnv() }
    );
    if (old) {
      validateScopedGitHubCredential(read, repository, 'read');
      await networkGit(['-C', bare, 'fetch', '--no-tags', remote, ref], credentialGitEnv(read));
      if (!scope.repair || scope.nodeId === 'checkpoint-push') {
        await execFileAsync('git', ['-C', bare, 'merge-base', '--is-ancestor', old, candidate], {
          env: laneEnv(),
        });
      }
    }
    // New refs admit their entire history. No mutable HEAD is passed to scan or push.
    const range = old ? `${old}..${candidate}` : candidate;
    await (deps.scan ?? scanPublication)(bare, range);
    // A scan receipt is consumed in this invocation only, after rebinding live authority.
    await assertPublicationScope(scope, deps);
    const liveHead = (
      await execFileAsync('git', ['rev-parse', '--verify', 'HEAD^{commit}'], {
        cwd: scope.cwd,
        env: laneEnv(),
      })
    ).stdout.trim();
    if (liveHead !== candidate) throw new Error('github_publication_candidate_moved');
    const write = await deps.credential(repository, 'write');
    validateScopedGitHubCredential(write, repository, 'write');
    await assertPublicationScope(scope, deps);
    if (deps.isActive?.() === false) throw new Error('github_boundary_node_inactive');
    validateScopedGitHubCredential(write, repository, 'write');
    await networkGit(
      ['-C', bare, 'push', `--force-with-lease=${ref}:${old ?? ''}`, remote, `${candidate}:${ref}`],
      credentialGitEnv(write)
    );
    await deps.store.updateWorkflowRun(scope.authority.runId, {
      metadata: {
        phase1_last_publication_receipt: {
          run_id: scope.authority.runId,
          node: scope.nodeId,
          repository,
          base: scope.authority.baseBranch,
          target: ref,
          candidate,
          old,
          consumed: true,
        },
      },
    });
    return { candidate, old, target: scope.target };
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}
