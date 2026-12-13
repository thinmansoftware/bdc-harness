// Post-receipt test setup. Keep the independently admitted producer workflow unchanged.
import { createHash } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { delimiter, join, resolve } from 'node:path';

const root = resolve(import.meta.dir, '..');
const archives = {
  linux: {
    name: 'gitleaks_8.30.1_linux_x64.tar.gz',
    sha: '551f6fc83ea457d62a0d98237cbad105af8d557003051f41f3e7ca7b3f2470eb',
  },
  win32: {
    name: 'gitleaks_8.30.1_windows_x64.zip',
    sha: 'd29144deff3a68aa93ced33dddf84b7fdc26070add4aa0f4513094c8332afc4e',
  },
} as const;

export function assertArchiveDigest(bytes: Uint8Array, expected: string): void {
  if (createHash('sha256').update(bytes).digest('hex') !== expected) {
    throw new Error('gitleaks archive digest mismatch');
  }
}

export async function scannerEnvironment(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
  arch = process.arch
): Promise<NodeJS.ProcessEnv> {
  // Local runs use the operator's existing tools; never install a local scanner.
  if (env.GITHUB_ACTIONS !== 'true') return { ...env };
  if ((platform !== 'linux' && platform !== 'win32') || arch !== 'x64' || !env.RUNNER_TEMP) {
    throw new Error('unsupported Phase1 CI scanner platform or missing runner temp');
  }
  const admitted = archives[platform];
  const response = await fetch(
    `https://github.com/gitleaks/gitleaks/releases/download/v8.30.1/${admitted.name}`,
    { signal: AbortSignal.timeout(60000) }
  );
  if (!response.ok) throw new Error(`gitleaks download failed: ${response.status}`);
  const bytes = new Uint8Array(await response.arrayBuffer());
  assertArchiveDigest(bytes, admitted.sha);
  // Only verified official archive bytes reach the extractor; private fresh runner temp only.
  const directory = mkdtempSync(join(env.RUNNER_TEMP, 'phase1-gitleaks-'));
  const archive = join(directory, admitted.name);
  writeFileSync(archive, bytes);
  const extracted = Bun.spawnSync(['tar', '-xf', archive, '-C', directory], {
    env,
    stdout: 'inherit',
    stderr: 'inherit',
  });
  if (extracted.exitCode !== 0) throw new Error('gitleaks extraction failed');
  const scanner = join(directory, platform === 'win32' ? 'gitleaks.exe' : 'gitleaks');
  const version = Bun.spawnSync([scanner, 'version'], {
    env,
    stdout: 'inherit',
    stderr: 'inherit',
  });
  if (version.exitCode !== 0) throw new Error('verified gitleaks executable unusable');
  // Windows environment keys are case insensitive; leave one PATH for the child.
  const clean = Object.fromEntries(
    Object.entries(env).filter(([key]) => key.toUpperCase() !== 'PATH')
  );
  const inheritedPath =
    Object.entries(env).find(([key]) => key.toUpperCase() === 'PATH')?.[1] ?? '';
  return { ...clean, PATH: directory + delimiter + inheritedPath };
}

export function phase1Commands(platform: NodeJS.Platform): string[][] {
  return [
    [process.execPath, 'test', './scripts/phase1-ci.test.ts'],
    [platform === 'win32' ? 'python' : '/usr/bin/python3', 'scripts/phase1-producer-pins.test.py'],
    [
      process.execPath,
      'test',
      '--timeout',
      '30000',
      '--test-name-pattern=phase1_',
      './packages/workflows/src/build-github-write-boundary.test.ts',
    ],
    [
      process.execPath,
      'test',
      '--timeout',
      '60000',
      './packages/workflows/src/repair-target-worktree-reclaim.test.ts',
      './packages/workflows/src/repair-holder-teardown.test.ts',
    ],
    ...(platform === 'linux'
      ? [
          // The admitted producer deliberately checks out depth one. These two
          // reviewed dev ancestors are needed only by the later June comparisons.
          [
            'git',
            'fetch',
            '--no-tags',
            '--depth=1',
            'https://github.com/thinmansoftware/bdc-harness.git',
            '582512468df87070d5a141dfcab0cf78a49c826f',
            '0f3f134c9f1536ba0652f60ea16e92d4d86737e6',
          ],
          ['bash', '.archon/workflows/defaults/__tests__/june-shape-lane.sh'],
        ]
      : []),
  ];
}

if (import.meta.main) {
  const env = await scannerEnvironment(process.env);
  delete env.CLAUDECODE;
  delete env.AGENT;
  delete env.REPL_ID;
  for (const command of phase1Commands(process.platform)) {
    console.log(`Phase1 stop: ${command.slice(1).join(' ')}`);
    const child = Bun.spawn(command, { cwd: root, env, stdout: 'inherit', stderr: 'inherit' });
    const status = await child.exited;
    if (status !== 0) process.exit(status);
  }
}
