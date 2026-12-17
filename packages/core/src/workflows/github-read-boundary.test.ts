import { afterAll, describe, expect, test } from 'bun:test';
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { laneEnv } from '@archon/paths';
import {
  fetchTransfer,
  isolatedCredentialEnv,
  parseBoundGitHubRead,
  runBoundGitHubRead,
} from './github-read-boundary';

const CANON = 'https://github.com/fixture/target.git';
const GIT = Bun.which('git') ?? 'git';
const roots: string[] = [];

afterAll(async () => {
  for (const root of roots) await rm(root, { recursive: true, force: true });
});

/** Lane-like environment with no proxy variables, so planted proxy config is observable. */
function baseEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...laneEnv(),
    GIT_AUTHOR_NAME: 'fixture',
    GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
    GIT_COMMITTER_NAME: 'fixture',
    GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
  };
  for (const name of Object.keys(env))
    if (/^(?:https?_proxy|all_proxy|no_proxy)$/i.test(name)) delete env[name];
  return env;
}

function git(cwd: string, ...args: string[]): string {
  const result = Bun.spawnSync([GIT, ...args], {
    cwd,
    env: baseEnv(),
    stdout: 'pipe',
    stderr: 'pipe',
  });
  if (result.exitCode !== 0)
    throw new Error(`git ${args.join(' ')} failed: ${result.stderr.toString()}`);
  return result.stdout.toString();
}

const fileUrl = (path: string): string => {
  const slashed = path.replaceAll('\\', '/');
  return `file://${slashed.startsWith('/') ? '' : '/'}${slashed}`;
};

interface Fixture {
  root: string;
  served: string;
  bare: string;
}

async function fixture(): Promise<Fixture> {
  const root = await mkdtemp(join(tmpdir(), 'github-read-boundary-test-'));
  roots.push(root);
  const src = join(root, 'src');
  git(root, 'init', '-q', '-b', 'main', src);
  for (let index = 1; index <= 8; index++) {
    writeFileSync(join(src, 'file.txt'), `${index}\n`);
    git(src, 'add', 'file.txt');
    git(src, 'commit', '-q', '-m', `commit ${index}`);
  }
  git(src, 'branch', 'wo/x', 'HEAD~2');
  const served = join(root, 'served');
  mkdirSync(served);
  const bare = join(served, 'target.git');
  git(root, 'clone', '-q', '--bare', src, bare);
  git(bare, 'repack', '-adq');
  git(bare, 'update-server-info');
  return { root, served, bare };
}

function checkout(f: Fixture, name: string, ...cloneArgs: string[]): string {
  const dir = join(f.root, name);
  git(f.root, 'clone', '-q', ...cloneArgs, fileUrl(f.bare), dir);
  git(dir, 'remote', 'set-url', 'origin', CANON);
  return dir;
}

/** The canonical GitHub URL is served from the fixture, as a credential env would carry it. */
function credentialEnvFor(served: string, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const entries: [string, string][] = [
    ['credential.helper', ''],
    [`url.${served}.insteadOf`, 'https://github.com/fixture/'],
    ...Object.entries(extra),
  ];
  const env: NodeJS.ProcessEnv = { ...baseEnv(), GIT_CONFIG_COUNT: String(entries.length) };
  entries.forEach(([key, value], index) => {
    env[`GIT_CONFIG_KEY_${index}`] = key;
    env[`GIT_CONFIG_VALUE_${index}`] = value;
  });
  return env;
}

function spy(env: NodeJS.ProcessEnv = {}): {
  calls: number;
  credentialEnv: () => Promise<NodeJS.ProcessEnv>;
} {
  const state = {
    calls: 0,
    credentialEnv: async (): Promise<NodeJS.ProcessEnv> => {
      state.calls++;
      return env;
    },
  };
  return state;
}

describe('parseBoundGitHubRead refusals', () => {
  const refused: string[][] = [
    // upload-pack / exec in every spelling and unambiguous abbreviation
    ['fetch', '--upload-pack=touch /tmp/owned', 'origin', 'refs/heads/main'],
    ['fetch', '--upload-pack', 'touch /tmp/owned', 'origin', 'main'],
    ['fetch', '--upload-pac=x', 'origin', 'main'],
    ['fetch', '--upload-p=x', 'origin', 'main'],
    ['fetch', '--upload=x', 'origin', 'main'],
    ['fetch', '--up=x', 'origin', 'main'],
    ['fetch', '-u', 'x', 'origin', 'main'],
    ['fetch', '-ux', 'origin', 'main'],
    ['fetch', '-qux', 'origin', 'main'],
    ['fetch', '--exec=x', 'origin', 'main'],
    ['ls-remote', '--upload-pack=x', 'origin'],
    ['ls-remote', '--upload-pack', 'x', 'origin'],
    ['ls-remote', '--upload-p=x', 'origin'],
    ['ls-remote', '--upl=x', 'origin'],
    ['ls-remote', '-u', 'x', 'origin'],
    ['ls-remote', '-ux', 'origin'],
    ['ls-remote', '--exec=x', 'origin'],
    ['ls-remote', '--exec', 'x', 'origin'],
    ['ls-remote', '--exe=x', 'origin'],
    // config injection
    ['fetch', '-c', 'core.sshCommand=touch /tmp/owned', 'origin', 'main'],
    ['fetch', '-ccore.sshCommand=x', 'origin', 'main'],
    ['fetch', '--config=core.sshCommand=x', 'origin', 'main'],
    ['ls-remote', '-c', 'protocol.ext.allow=always', 'origin'],
    ['-c', 'protocol.ext.allow=always', 'fetch', 'origin', 'main'],
    ['--exec-path=/tmp', 'fetch', 'origin', 'main'],
    // helper transports, local paths, other repositories as the remote
    ['fetch', 'ext::sh -c touch% /tmp/owned', 'main'],
    ['ls-remote', 'ext::sh -c touch% /tmp/owned'],
    ['fetch', 'file:///tmp/evil.git', 'main'],
    ['ls-remote', 'file:///tmp/evil.git'],
    ['fetch', '/tmp/evil.git', 'main'],
    ['fetch', '../evil', 'main'],
    ['ls-remote', '.'],
    ['fetch', 'fd::3', 'main'],
    ['fetch', 'https://github.com/other/repo.git', 'main'],
    ['ls-remote', 'https://github.com/other/repo.git', 'refs/heads/main'],
    ['fetch', 'git@github.com:fixture/target.git', 'main'],
    ['fetch', 'https://github.com/fixture/target', 'main'],
    ['fetch', 'https://x-access-token:t@github.com/fixture/target.git', 'main'],
    ['fetch', 'upstream', 'main'],
    ['fetch'],
    ['ls-remote'],
    ['fetch', CANON],
    // a second remote among the operands
    ['fetch', 'origin', 'https://evil.example/x.git'],
    ['fetch', 'origin', 'file:///tmp/evil.git'],
    ['fetch', 'origin', '/tmp/evil.git'],
    ['fetch', 'origin', 'ext::sh -c touch% /tmp/owned'],
    ['fetch', CANON, CANON],
    ['ls-remote', 'origin', 'https://evil.example/x.git'],
    ['ls-remote', 'origin', '/tmp/evil'],
    // options after a refspec that change its meaning, and lane option termination
    ['fetch', 'origin', 'main', '--upload-pack=x'],
    ['fetch', 'origin', 'main', '--multiple'],
    ['fetch', '--multiple', 'origin', '/tmp/evil.git'],
    ['fetch', 'origin', 'main', '--stdin'],
    ['fetch', 'origin', 'main', '--all'],
    ['fetch', 'origin', 'main', '--refmap=+refs/heads/*:refs/heads/*'],
    ['fetch', 'origin', 'main', '--recurse-submodules'],
    ['fetch', 'origin', 'main', '-o', 'x'],
    ['fetch', 'origin', 'main', '--server-option=x'],
    ['fetch', 'origin', 'main', '--negotiation-tip=x'],
    ['fetch', 'origin', 'main', '--set-upstream'],
    ['fetch', 'origin', 'main', '--update-head-ok'],
    ['fetch', 'origin', 'main', '--', '--upload-pack=x'],
    ['fetch', '--', 'origin', 'main'],
    ['ls-remote', 'origin', '--upload-pack=x'],
    ['ls-remote', '--', 'origin'],
    // unknown, abbreviated, separated or repeated options
    ['fetch', '--prune', 'origin', 'main'],
    ['fetch', '--quie', 'origin', 'main'],
    ['fetch', '--depth', '1', 'origin', 'main'],
    ['fetch', '--depth=0', 'origin', 'main'],
    ['fetch', '--depth=1;x', 'origin', 'main'],
    ['fetch', '--deepen=1', '--depth=1', 'origin', 'main'],
    ['fetch', '--unshallow', '--deepen=3', 'origin'],
    ['fetch', '-q', '-q', 'origin', 'main'],
    ['fetch', '--force', 'origin', 'main'],
    ['ls-remote', '--exit', 'origin'],
    ['ls-remote', '--get-url', 'origin'],
    ['ls-remote', '--refs', 'origin'],
    ['ls-remote', '--sort=refname', 'origin'],
    ['ls-remote', '-h', 'origin'],
    // operands that are not plain refs
    ['fetch', 'origin', '-main'],
    ['fetch', 'origin', ''],
    ['fetch', 'origin', 'HEAD'],
    ['fetch', 'origin', 'refs/heads/../config'],
    ['fetch', 'origin', 'refs/heads/a..b'],
    ['fetch', 'origin', 'refs/heads/main.lock'],
    ['fetch', 'origin', 'refs/heads/*:refs/remotes/origin/*'],
    ['fetch', 'origin', 'refs/heads/main:refs/heads/main'],
    ['fetch', 'origin', 'refs/heads/main:refs/remotes/origin/../../heads/main'],
    ['fetch', 'origin', 'refs/heads/main:refs/remotes/upstream/main'],
    ['fetch', 'origin', 'main:refs/remotes/origin/x:y'],
    ['fetch', 'origin', 'main::x'],
    ['fetch', 'origin', '+main'],
    ['fetch', 'origin', 'refs/tags/v1'],
    ['fetch', 'origin', 'refs/pull/1/merge'],
    ['fetch', 'origin', 'refs/heads/ma in'],
    ['ls-remote', 'origin', 'refs/heads/*'],
    ['ls-remote', 'origin', '../x'],
    // other verbs never cross the read boundary
    ['pull', 'origin', 'main'],
    ['clone', CANON],
    ['remote', 'update'],
    ['archive', '--remote=origin', 'HEAD'],
  ];

  test.each(refused.map(args => [args.join(' '), args]))(
    'refuses %s before any credential is requested',
    async (_name, args) => {
      const credential = spy();
      await expect(
        runBoundGitHubRead({
          git: GIT,
          checkout: join(tmpdir(), 'github-read-boundary-never-used'),
          args: args as string[],
          canonicalRemote: CANON,
          credentialEnv: credential.credentialEnv,
        })
      ).rejects.toThrow(/^github_boundary_read_(?:refused|repository_refused)$/);
      expect(credential.calls).toBe(0);
    }
  );
});

describe('parseBoundGitHubRead lane shapes (bdc-feature-development.yaml)', () => {
  // [yaml line(s), lane argv, rebuilt argv]
  const lsRemote: [string, string[], string[]][] = [
    ['72', ['ls-remote', CANON], ['ls-remote', '--', CANON]],
    [
      '155',
      ['ls-remote', '--symref', CANON, 'HEAD', 'refs/heads/wo/x', 'refs/heads/dev'],
      ['ls-remote', '--symref', '--', CANON, 'HEAD', 'refs/heads/wo/x', 'refs/heads/dev'],
    ],
    [
      '431, 6476',
      ['ls-remote', '--exit-code', CANON, 'refs/heads/release/ce'],
      ['ls-remote', '--exit-code', '--', CANON, 'refs/heads/release/ce'],
    ],
    [
      '4598',
      ['ls-remote', '--exit-code', 'origin', 'refs/heads/wo/x'],
      ['ls-remote', '--exit-code', '--', CANON, 'refs/heads/wo/x'],
    ],
    ['6153', ['ls-remote', 'origin'], ['ls-remote', '--', CANON]],
    [
      '6284, 6381, 6419',
      ['ls-remote', 'origin', 'refs/heads/archon/thread-ab12'],
      ['ls-remote', '--', CANON, 'refs/heads/archon/thread-ab12'],
    ],
    [
      'brief: --heads/--tags',
      ['ls-remote', '--heads', '--tags', 'origin', 'main'],
      ['ls-remote', '--heads', '--tags', '--', CANON, 'main'],
    ],
  ];
  test.each(lsRemote)('ls-remote at line %s', (_line, args, argv) => {
    expect(parseBoundGitHubRead(args, CANON).argv).toEqual(argv);
  });

  // [yaml line(s), lane argv, rebuilt argv, credentialed step, local step]
  const fetches: [string, string[], string[], string[], string[]][] = [
    [
      '110',
      ['fetch', '-q', '--no-write-fetch-head', CANON, '+refs/heads/wo/x:refs/pubg/bound'],
      ['fetch', '-q', '--no-write-fetch-head', '--', CANON, '+refs/heads/wo/x:refs/pubg/bound'],
      [
        'fetch',
        '--no-auto-gc',
        '--no-tags',
        '-q',
        '--',
        CANON,
        '+refs/heads/wo/x:refs/archon/read/0',
      ],
      [
        'fetch',
        '--no-tags',
        '--update-shallow',
        '-q',
        '--no-write-fetch-head',
        '--',
        'T',
        '+refs/archon/read/0:refs/pubg/bound',
      ],
    ],
    [
      '537, 6072',
      ['fetch', 'origin', 'refs/heads/wo/x'],
      ['fetch', '--', CANON, 'refs/heads/wo/x'],
      ['fetch', '--no-auto-gc', '--no-tags', '--', CANON, '+refs/heads/wo/x:refs/archon/read/0'],
      [
        'fetch',
        '--no-tags',
        '--update-shallow',
        '--',
        'T',
        '+refs/archon/read/0:refs/remotes/origin/wo/x',
      ],
    ],
    [
      '997',
      ['fetch', 'origin', '+refs/heads/wo/x:refs/remotes/origin/wo/x'],
      ['fetch', '--', CANON, '+refs/heads/wo/x:refs/remotes/origin/wo/x'],
      ['fetch', '--no-auto-gc', '--no-tags', '--', CANON, '+refs/heads/wo/x:refs/archon/read/0'],
      [
        'fetch',
        '--no-tags',
        '--update-shallow',
        '--',
        'T',
        '+refs/archon/read/0:refs/remotes/origin/wo/x',
      ],
    ],
    [
      '1030 (prompt text)',
      ['fetch', 'origin', 'dev', '--quiet'],
      ['fetch', '--quiet', '--', CANON, 'dev'],
      [
        'fetch',
        '--no-auto-gc',
        '--no-tags',
        '--quiet',
        '--',
        CANON,
        '+refs/heads/dev:refs/archon/read/0',
      ],
      [
        'fetch',
        '--no-tags',
        '--update-shallow',
        '--quiet',
        '--',
        'T',
        '+refs/archon/read/0:refs/remotes/origin/dev',
      ],
    ],
    [
      '1446, 1451',
      ['fetch', '--deepen=50', 'origin', 'release/ce'],
      ['fetch', '--deepen=50', '--', CANON, 'release/ce'],
      [
        'fetch',
        '--no-auto-gc',
        '--no-tags',
        '--deepen=50',
        '--',
        CANON,
        '+refs/heads/release/ce:refs/archon/read/0',
      ],
      [
        'fetch',
        '--no-tags',
        '--update-shallow',
        '--deepen=50',
        '--',
        'T',
        '+refs/archon/read/0:refs/remotes/origin/release/ce',
      ],
    ],
    [
      '1466',
      ['fetch', '--unshallow', 'origin'],
      ['fetch', '--unshallow', '--', CANON],
      [
        'fetch',
        '--no-auto-gc',
        '--no-tags',
        '--unshallow',
        '--',
        CANON,
        '+refs/heads/*:refs/archon/read/heads/*',
      ],
      [
        'fetch',
        '--no-tags',
        '--update-shallow',
        '--unshallow',
        '--',
        'T',
        '+refs/archon/read/heads/*:refs/remotes/origin/*',
      ],
    ],
    [
      '7642',
      ['fetch', '--quiet', 'origin', 'dev'],
      ['fetch', '--quiet', '--', CANON, 'dev'],
      [
        'fetch',
        '--no-auto-gc',
        '--no-tags',
        '--quiet',
        '--',
        CANON,
        '+refs/heads/dev:refs/archon/read/0',
      ],
      [
        'fetch',
        '--no-tags',
        '--update-shallow',
        '--quiet',
        '--',
        'T',
        '+refs/archon/read/0:refs/remotes/origin/dev',
      ],
    ],
    [
      'pull head (bdc-evidence-replay shape)',
      ['fetch', 'origin', 'refs/pull/12/head'],
      ['fetch', '--', CANON, 'refs/pull/12/head'],
      ['fetch', '--no-auto-gc', '--no-tags', '--', CANON, '+refs/pull/12/head:refs/archon/read/0'],
      ['fetch', '--no-tags', '--update-shallow', '--', 'T', 'refs/archon/read/0'],
    ],
    [
      'brief: --depth/--no-tags by URL',
      ['fetch', '--depth=1', '--no-tags', CANON, 'main'],
      ['fetch', '--depth=1', '--no-tags', '--', CANON, 'main'],
      [
        'fetch',
        '--no-auto-gc',
        '--no-tags',
        '--depth=1',
        '--',
        CANON,
        '+refs/heads/main:refs/archon/read/0',
      ],
      ['fetch', '--no-tags', '--update-shallow', '--depth=1', '--', 'T', 'refs/archon/read/0'],
    ],
  ];
  test.each(fetches)('fetch at line %s', (_line, args, argv, remoteArgv, localArgv) => {
    const plan = parseBoundGitHubRead(args, CANON);
    expect(plan.argv).toEqual(argv);
    expect(fetchTransfer(plan, 'T')).toEqual({ remoteArgv, localArgv });
  });
});

describe('credentialed reads ignore checkout config', () => {
  test('planted http, url, core and credential config never reaches the credentialed fetch', async () => {
    const f = await fixture();
    const requests: { path: string; planted: string | null; credential: string | null }[] = [];
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch(request) {
        const path = decodeURIComponent(new URL(request.url).pathname);
        requests.push({
          path,
          planted: request.headers.get('x-planted'),
          credential: request.headers.get('x-boundary-credential'),
        });
        const file = join(f.served, ...path.split('/').filter(Boolean));
        if (path.includes('..') || !existsSync(file))
          return new Response('missing', { status: 404 });
        return new Response(Bun.file(file));
      },
    });
    let proxyHits = 0;
    const proxy = Bun.listen({
      hostname: '127.0.0.1',
      port: 0,
      socket: {
        open(socket) {
          proxyHits++;
          socket.end();
        },
        data() {},
      },
    });
    try {
      const base = `http://127.0.0.1:${server.port}/`;
      const credentialEnv = credentialEnvFor(base, {
        'http.extraHeader': 'X-Boundary-Credential: scoped',
      });
      const dir = checkout(f, 'checkout');
      const planted: [string, string][] = [
        ['http.proxy', `http://127.0.0.1:${proxy.port}`],
        ['http.sslVerify', 'false'],
        ['http.curloptResolve', 'github.com:443:127.0.0.1'],
        ['http.extraHeader', 'X-Planted: checkout'],
        ['core.sshCommand', 'planted-ssh-command'],
        [`url.${base}hijacked.git.insteadOf`, CANON],
        ['credential.helper', '!planted-credential-helper'],
      ];
      for (const [key, value] of planted) git(dir, 'config', '--add', key, value);
      const want = git(f.bare, 'rev-parse', 'refs/heads/wo/x').trim();

      // Control, the old shape (lane argv run in the checkout): the plants are live.
      const old = await new Promise<number>(resolve => {
        execFile(
          GIT,
          ['fetch', CANON, 'refs/heads/wo/x'],
          { cwd: dir, env: credentialEnv },
          error => resolve(error ? 1 : 0)
        );
      });
      expect(old).not.toBe(0);
      expect(proxyHits).toBeGreaterThan(0);
      git(dir, 'config', '--unset-all', 'http.proxy');
      await new Promise<void>(resolve => {
        execFile(GIT, ['fetch', CANON, 'refs/heads/wo/x'], { cwd: dir, env: credentialEnv }, () =>
          resolve()
        );
      });
      expect(
        requests.some(r => r.path.startsWith('/hijacked.git/') && r.planted === 'checkout')
      ).toBe(true);
      git(dir, 'config', '--add', 'http.proxy', `http://127.0.0.1:${proxy.port}`);
      const before = { requests: requests.length, proxyHits };

      // The boundary: same checkout, same plants.
      const credential = spy(credentialEnv);
      const reply = await runBoundGitHubRead({
        git: GIT,
        checkout: dir,
        args: ['fetch', 'origin', 'refs/heads/wo/x'],
        canonicalRemote: CANON,
        credentialEnv: credential.credentialEnv,
        allowProtocol: 'http',
      });
      expect(reply.code).toBe(0);
      expect(credential.calls).toBe(1);
      expect(proxyHits).toBe(before.proxyHits);
      const seen = requests.slice(before.requests);
      expect(seen.length).toBeGreaterThan(0);
      for (const request of seen) {
        expect(request.path.startsWith('/target.git/')).toBe(true);
        expect(request.planted).toBeNull();
        expect(request.credential).toBe('scoped');
      }
      expect(git(dir, 'rev-parse', 'FETCH_HEAD').trim()).toBe(want);
      expect(git(dir, 'rev-parse', 'refs/remotes/origin/wo/x').trim()).toBe(want);
    } finally {
      server.stop(true);
      proxy.stop(true);
    }
  });

  test('the credentialed environment sees none of the checkout config, even from inside it', async () => {
    const f = await fixture();
    const dir = checkout(f, 'checkout');
    const planted = [
      'http.proxy=http://planted-proxy.invalid',
      'http.sslverify=false',
      'http.curloptresolve=github.com:443:127.0.0.1',
      'http.extraheader=x-planted: checkout',
      'core.sshcommand=planted-ssh-command',
      'url.http://planted.invalid/.insteadof=https://github.com/',
      'credential.helper=!planted-credential-helper',
    ];
    for (const entry of planted) {
      const split = entry.indexOf('=');
      git(dir, 'config', '--add', entry.slice(0, split), entry.slice(split + 1));
    }
    const credentialEnv = credentialEnvFor('http://127.0.0.1:1/');
    const listing = (env: NodeJS.ProcessEnv): string => {
      const result = Bun.spawnSync([GIT, 'config', '--list'], { cwd: dir, env, stdout: 'pipe' });
      return result.stdout.toString().toLowerCase();
    };
    // Control: the checkout's credential env alone (the old cwd) lists every plant.
    const control = listing(credentialEnv);
    for (const entry of planted) expect(control).toContain(entry);
    const transfer = join(f.root, 'transfer.git');
    git(f.root, 'init', '-q', '--bare', transfer);
    const isolated = listing(isolatedCredentialEnv(credentialEnv, transfer));
    for (const entry of planted) expect(isolated).not.toContain(entry);
    expect(isolated).toMatch(/^credential\.helper=$/m);
  });

  test('inherited GIT_* variables other than the credential config are dropped', () => {
    const env = isolatedCredentialEnv(
      {
        PATH: '/bin',
        GIT_CONFIG_COUNT: '1',
        GIT_CONFIG_KEY_0: 'http.https://github.com/.extraHeader',
        GIT_CONFIG_VALUE_0: 'Authorization: Basic x',
        GIT_CONFIG_PARAMETERS: "'http.proxy'='http://evil.invalid'",
        GIT_SSH_COMMAND: 'touch /tmp/owned',
        GIT_PROXY_COMMAND: 'touch /tmp/owned',
        GIT_DIR: '/checkout/.git',
        GIT_WORK_TREE: '/checkout',
        GIT_CONFIG_GLOBAL: '/checkout/.gitconfig',
        GIT_TRACE_CURL: '1',
        GIT_ALLOW_PROTOCOL: 'ext:file',
      },
      '/scratch/transfer.git'
    );
    expect(env).toMatchObject({
      PATH: '/bin',
      GIT_CONFIG_COUNT: '1',
      GIT_DIR: '/scratch/transfer.git',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_ALLOW_PROTOCOL: 'https',
    });
    expect(env.GIT_CONFIG_GLOBAL).not.toBe('/checkout/.gitconfig');
    for (const name of [
      'GIT_CONFIG_PARAMETERS',
      'GIT_SSH_COMMAND',
      'GIT_PROXY_COMMAND',
      'GIT_WORK_TREE',
      'GIT_TRACE_CURL',
    ])
      expect(env[name]).toBeUndefined();
  });
});

describe('lane-visible results', () => {
  const readDirs = (): string[] =>
    readdirSync(tmpdir()).filter(name => name.startsWith('archon-github-read-'));

  async function read(
    f: Fixture,
    dir: string,
    args: string[]
  ): Promise<{ code: number; stdout: string; stderr: string; calls: number }> {
    const credential = spy(credentialEnvFor(`${fileUrl(f.served)}/`));
    const reply = await runBoundGitHubRead({
      git: GIT,
      checkout: dir,
      args,
      canonicalRemote: CANON,
      credentialEnv: credential.credentialEnv,
      allowProtocol: 'file',
    });
    return { ...reply, calls: credential.calls };
  }

  test('ls-remote output is byte-identical to a direct ls-remote', async () => {
    const f = await fixture();
    const dir = checkout(f, 'checkout');
    const before = readDirs();
    for (const [args, direct] of [
      [
        ['ls-remote', 'origin', 'refs/heads/wo/x'],
        ['ls-remote', f.bare, 'refs/heads/wo/x'],
      ],
      [
        ['ls-remote', 'origin'],
        ['ls-remote', f.bare],
      ],
      [
        ['ls-remote', '--symref', CANON, 'HEAD', 'refs/heads/wo/x'],
        ['ls-remote', '--symref', f.bare, 'HEAD', 'refs/heads/wo/x'],
      ],
    ] as [string[], string[]][]) {
      const reply = await read(f, dir, args);
      expect(reply).toMatchObject({ code: 0, calls: 1 });
      expect(reply.stdout).toBe(git(f.root, ...direct));
    }
    const sha = (await read(f, dir, ['ls-remote', 'origin', 'refs/heads/wo/x'])).stdout.split(
      /\s+/
    )[0];
    expect(sha).toBe(git(f.bare, 'rev-parse', 'refs/heads/wo/x').trim());
    const missing = await read(f, dir, ['ls-remote', '--exit-code', 'origin', 'refs/heads/none']);
    expect(missing.code).toBe(2);
    expect(readDirs()).toEqual(before);
  });

  test('fetch lands FETCH_HEAD and the remote-tracking ref like a direct fetch', async () => {
    const f = await fixture();
    const dir = checkout(f, 'checkout');
    const want = git(f.bare, 'rev-parse', 'refs/heads/wo/x').trim();
    git(dir, 'update-ref', '-d', 'refs/remotes/origin/wo/x');
    const reply = await read(f, dir, ['fetch', 'origin', 'refs/heads/wo/x']);
    expect(reply).toMatchObject({ code: 0, calls: 1 });
    expect(git(dir, 'rev-parse', 'FETCH_HEAD').trim()).toBe(want);
    expect(git(dir, 'rev-parse', 'refs/remotes/origin/wo/x').trim()).toBe(want);

    const forced = await read(f, dir, [
      'fetch',
      'origin',
      '+refs/heads/main:refs/remotes/origin/main',
    ]);
    expect(forced.code).toBe(0);
    expect(git(dir, 'rev-parse', 'refs/remotes/origin/main').trim()).toBe(
      git(f.bare, 'rev-parse', 'refs/heads/main').trim()
    );

    const failed = await read(f, dir, ['fetch', 'origin', 'refs/heads/none']);
    expect(failed.code).not.toBe(0);
    expect(failed.stderr).toContain("couldn't find remote ref");
  });

  test('--no-write-fetch-head lands only the private ref', async () => {
    const f = await fixture();
    const dir = checkout(f, 'checkout');
    const fetchHead = join(dir, '.git', 'FETCH_HEAD');
    await rm(fetchHead, { force: true });
    const reply = await read(f, dir, [
      'fetch',
      '-q',
      '--no-write-fetch-head',
      CANON,
      '+refs/heads/wo/x:refs/pubg/bound',
    ]);
    expect(reply.code).toBe(0);
    expect(existsSync(fetchHead)).toBe(false);
    expect(git(dir, 'rev-parse', 'refs/pubg/bound').trim()).toBe(
      git(f.bare, 'rev-parse', 'refs/heads/wo/x').trim()
    );
  });

  test('--deepen, --depth and --unshallow match a direct fetch in a shallow checkout', async () => {
    const f = await fixture();
    const dir = checkout(f, 'shallow', '--depth', '2', '--no-single-branch');
    const reference = checkout(f, 'reference', '--depth', '2', '--no-single-branch');
    git(reference, 'remote', 'set-url', 'origin', fileUrl(f.bare));
    const count = (repo: string, ref: string): string =>
      git(repo, 'rev-list', '--count', ref).trim();

    expect((await read(f, dir, ['fetch', '--deepen=3', 'origin', 'main'])).code).toBe(0);
    git(reference, 'fetch', '-q', '--deepen=3', 'origin', 'main');
    expect(count(dir, 'refs/remotes/origin/main')).toBe(
      count(reference, 'refs/remotes/origin/main')
    );

    expect((await read(f, dir, ['fetch', '--depth=1', 'origin', 'refs/heads/wo/x'])).code).toBe(0);
    expect(git(dir, 'rev-parse', 'FETCH_HEAD').trim()).toBe(
      git(f.bare, 'rev-parse', 'refs/heads/wo/x').trim()
    );

    expect((await read(f, dir, ['fetch', '--unshallow', 'origin'])).code).toBe(0);
    expect(git(dir, 'rev-parse', '--is-shallow-repository').trim()).toBe('false');
    expect(count(dir, 'refs/remotes/origin/main')).toBe('8');

    const again = await read(f, dir, ['fetch', '--unshallow', 'origin']);
    expect(again.code).not.toBe(0);
    expect(again.stderr).toContain('--unshallow on a complete repository');
  });
});
