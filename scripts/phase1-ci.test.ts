import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { assertArchiveDigest, phase1Commands, scannerEnvironment } from './phase1-ci';
import {
  producerClosureMatches,
  type Inventory,
} from '../packages/overseer/src/bundle-review-proof';

const root = resolve(import.meta.dir, '..');
// Git blob from merged #1670 / Phase1 baseline 0f3f134c9f1536ba0652f60ea16e92d4d86737e6.
// Do not require history: the admitted checkout intentionally works at depth one.
const admittedWorkflow = '8d5eccbfc460706da2b3fef8836022e876022aa4';
const workflow = '.github/workflows/test.yml';
function entry(bytes: Buffer) {
  return {
    mode: '100644',
    sha: createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex'),
  };
}
function checkoutEntry(path: string) {
  // Match the Git blob on Windows too (core.autocrlf). The Linux producer's raw-byte
  // verified_checkout remains the authority; no producer normalization is introduced.
  const result = Bun.spawnSync(['git', 'hash-object', `--path=${path}`, path], { cwd: root });
  expect(result.exitCode).toBe(0);
  return { mode: '100644', sha: result.stdout.toString().trim() };
}
test('Phase1 CI keeps the admitted producer workflow byte-identical', () => {
  const baseline: Inventory = new Map([
    [workflow, { mode: '100644', sha: admittedWorkflow }],
    [
      'scripts/ci/verified-bundle-proof.py',
      { mode: '100644', sha: 'acae3ad4055bb10188f442e05e94479037b9a82b' },
    ],
  ]);
  const checkout = new Map(baseline);
  const bytes = readFileSync(resolve(root, workflow));
  checkout.set(workflow, checkoutEntry(workflow));
  checkout.set(
    'scripts/ci/verified-bundle-proof.py',
    checkoutEntry('scripts/ci/verified-bundle-proof.py')
  );
  expect(producerClosureMatches(baseline, baseline, baseline, checkout, checkout)).toBe(true);
  // A real workflow-byte change must continue to refuse proof, including a post-receipt step.
  checkout.set(workflow, entry(Buffer.concat([bytes, Buffer.from('\n# drift\n')])));
  expect(producerClosureMatches(baseline, baseline, baseline, checkout, checkout)).toBe(false);
});

test('local scanner setup never installs; unsupported CI platforms fail closed', async () => {
  const env = { PATH: 'existing-tools', RUNNER_TEMP: 'must-not-be-used' };
  expect(await scannerEnvironment(env)).toEqual(env);
  await expect(scannerEnvironment({ GITHUB_ACTIONS: 'true' }, 'linux')).rejects.toThrow();
  await expect(
    scannerEnvironment({ GITHUB_ACTIONS: 'true', RUNNER_TEMP: 'unused' }, 'darwin')
  ).rejects.toThrow();
});

test('archive digest is checked before extraction or execution', async () => {
  const bytes = Buffer.from('corrupt archive');
  expect(() => assertArchiveDigest(bytes, '0'.repeat(64))).toThrow(
    'gitleaks archive digest mismatch'
  );
  expect(() =>
    assertArchiveDigest(bytes, createHash('sha256').update(bytes).digest('hex'))
  ).not.toThrow();
  const previous = globalThis.fetch;
  try {
    globalThis.fetch = Object.assign(async () => new Response(bytes), {
      preconnect: previous.preconnect,
    });
    // A nonexistent temp root would fail at mkdtemp if the digest gate were skipped.
    // The real install path must stop on the corrupt bytes before touching disk/tar.
    await expect(
      scannerEnvironment(
        { GITHUB_ACTIONS: 'true', RUNNER_TEMP: join(root, 'must-not-create-scanner-fixture') },
        'linux',
        'x64'
      )
    ).rejects.toThrow('gitleaks archive digest mismatch');
  } finally {
    globalThis.fetch = previous;
  }
});

test('post-receipt workspace entry preserves all Phase1 and legacy stops plus Linux June', () => {
  for (const platform of ['linux', 'win32'] as const) {
    const commands = phase1Commands(platform);
    expect(commands[2]).toContain('--test-name-pattern=phase1_');
    expect(commands[2]).toContain('./packages/workflows/src/build-github-write-boundary.test.ts');
    expect(commands[3]).toContain(
      './packages/workflows/src/repair-target-worktree-reclaim.test.ts'
    );
    expect(commands[3]).toContain('./packages/workflows/src/repair-holder-teardown.test.ts');
    expect(commands.some(command => command[0] === 'bash')).toBe(platform === 'linux');
  }
  const pkg = JSON.parse(readFileSync(resolve(root, 'packages/workflows/package.json'), 'utf8'));
  expect(pkg.scripts.test).toStartWith('bun run ../../scripts/phase1-ci.ts && ');
});
