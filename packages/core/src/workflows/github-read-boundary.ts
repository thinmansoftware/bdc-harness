import { mkdtemp, rm } from 'node:fs/promises';
import { devNull, tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileAsync, canonicalGitHubRemote } from '@archon/git';
import { laneEnv } from '@archon/paths';

/**
 * Credentialed Git reads for the bdc-feature-development boundary.
 *
 * A lane's `git fetch` / `git ls-remote` never reaches Git as written. Its argv
 * is parsed against fixed operation shapes (options by exact spelling, operands
 * by strict pattern, the remote bound to the run's canonical URL) before any
 * credential exists, and the boundary rebuilds the argv itself as
 * `<verb> <options> -- <canonical remote> <operands>`.
 *
 * Authenticated traffic never reads the checkout's config: it runs with
 * GIT_DIR set to a fresh repository in a temporary directory outside the
 * checkout, with system and global config disabled. A fetch then lands in the
 * checkout through a credential-free local fetch from that repository.
 *
 * Deliberate differences from running the lane's command in the checkout:
 * - tags are never auto-followed (`--no-tags` on both steps);
 * - a bare fetch operand is a branch name (`dev` means `refs/heads/dev`);
 * - `git fetch [--unshallow] origin` with no refspec uses the fixed refspec
 *   `+refs/heads/*:refs/remotes/origin/*`, not the checkout's remote config;
 * - FETCH_HEAD holds the same object ids, but its description names the
 *   boundary's staging ref instead of the GitHub branch;
 * - stdout/stderr are those of the credentialed step.
 */

export interface BoundGitHubRead {
  verb: 'fetch' | 'ls-remote';
  /** Allowlisted options, exact spellings, in the lane's order. */
  options: string[];
  /** Validated operands after the remote: refspecs or ref patterns. */
  operands: string[];
  /** The run's canonical https remote; never a lane-supplied string. */
  remote: string;
  /** The lane named `origin`, so Git's remote-tracking update applies. */
  origin: boolean;
  /** `<verb> <options> -- <canonical remote> <operands>`. */
  argv: string[];
}

export interface BoundGitHubReadReply {
  code: number;
  stdout: string;
  stderr: string;
}

const COUNT = '[1-9][0-9]{0,5}';
const FETCH_OPTION = new RegExp(
  `^(?:-q|--quiet|--no-tags|--no-write-fetch-head|--unshallow|--depth=${COUNT}|--deepen=${COUNT})$`
);
const LS_REMOTE_OPTION = /^(?:--exit-code|--symref|--heads|--tags)$/;
const DEPTH_OPTION = /^--(?:depth=|deepen=|unshallow$)/;
const SEGMENT = '[A-Za-z0-9_][A-Za-z0-9_.-]*';
const NAME = new RegExp(`^${SEGMENT}(?:/${SEGMENT})*$`);
const STAGE = 'refs/archon/read/';

/** A ref name with no leading `-`, no `..`, no `:`, no URL, path or glob syntax. */
function refName(value: string): boolean {
  return (
    NAME.test(value) &&
    !value.includes('..') &&
    !value.split('/').some(part => part.endsWith('.lock') || part.endsWith('.'))
  );
}

interface FetchSpec {
  force: boolean;
  source: string;
  branch?: string;
  destination?: string;
}

function fetchSpec(operand: string): FetchSpec | undefined {
  const match = /^(\+?)([^:]+)(?::([^:]+))?$/.exec(operand);
  if (!match) return undefined;
  const [, plus, source = '', destination] = match;
  let spec: FetchSpec;
  if (source.startsWith('refs/heads/') && refName(source.slice('refs/heads/'.length))) {
    spec = { force: false, source, branch: source.slice('refs/heads/'.length) };
  } else if (/^refs\/pull\/[1-9][0-9]{0,9}\/head$/.test(source)) {
    spec = { force: false, source };
  } else if (!source.startsWith('refs/') && source !== 'HEAD' && refName(source)) {
    spec = { force: false, source: `refs/heads/${source}`, branch: source };
  } else {
    return undefined;
  }
  if (destination === undefined) return plus ? undefined : spec;
  if (!/^refs\/(?:remotes\/origin|pubg)\/./.test(destination) || !refName(destination))
    return undefined;
  return { ...spec, force: plus === '+', destination };
}

/** Parse a lane's fetch / ls-remote argv into a fixed shape, or refuse it. */
export function parseBoundGitHubRead(args: string[], canonicalRemote: string): BoundGitHubRead {
  const remote = canonicalGitHubRemote(canonicalRemote);
  const verb = args[0];
  if (verb !== 'fetch' && verb !== 'ls-remote') throw new Error('github_boundary_read_refused');
  const allowed = verb === 'fetch' ? FETCH_OPTION : LS_REMOTE_OPTION;
  const options: string[] = [];
  const positionals: string[] = [];
  for (const arg of args.slice(1)) {
    if (!arg.startsWith('-')) {
      positionals.push(arg);
      continue;
    }
    const name = arg.split('=')[0];
    if (!allowed.test(arg) || options.some(option => option.split('=')[0] === name))
      throw new Error('github_boundary_read_refused');
    options.push(arg);
  }
  if (options.filter(option => DEPTH_OPTION.test(option)).length > 1)
    throw new Error('github_boundary_read_refused');
  const [named, ...operands] = positionals;
  if (named !== 'origin' && named !== remote)
    throw new Error('github_boundary_read_repository_refused');
  const origin = named === 'origin';
  const valid =
    verb === 'fetch'
      ? (operands.length > 0 || origin) && operands.every(operand => fetchSpec(operand))
      : operands.every(operand => operand === 'HEAD' || refName(operand));
  if (!valid) throw new Error('github_boundary_read_refused');
  return {
    verb,
    options,
    operands,
    remote,
    origin,
    argv: [verb, ...options, '--', remote, ...operands],
  };
}

/** The two fetch steps: credentialed into the temporary repository, then local into the checkout. */
export function fetchTransfer(
  plan: BoundGitHubRead,
  transferDir: string
): { remoteArgv: string[]; localArgv: string[] } {
  const quiet = plan.options.filter(option => option === '-q' || option === '--quiet');
  const depth = plan.options.filter(option => DEPTH_OPTION.test(option));
  const fetchHead = plan.options.filter(option => option === '--no-write-fetch-head');
  const remoteSpecs: string[] = [];
  const localSpecs: string[] = [];
  if (plan.operands.length === 0) {
    remoteSpecs.push(`+refs/heads/*:${STAGE}heads/*`);
    localSpecs.push(`+${STAGE}heads/*:refs/remotes/origin/*`);
  }
  plan.operands.forEach((operand, index) => {
    const spec = fetchSpec(operand);
    if (!spec) throw new Error('github_boundary_read_refused');
    const staged = `${STAGE}${index}`;
    remoteSpecs.push(`+${spec.source}:${staged}`);
    if (spec.destination) localSpecs.push(`${spec.force ? '+' : ''}${staged}:${spec.destination}`);
    else if (plan.origin && spec.branch)
      localSpecs.push(`+${staged}:refs/remotes/origin/${spec.branch}`);
    else localSpecs.push(staged);
  });
  return {
    remoteArgv: [
      'fetch',
      '--no-auto-gc',
      '--no-tags',
      ...quiet,
      ...depth,
      '--',
      plan.remote,
      ...remoteSpecs,
    ],
    localArgv: [
      'fetch',
      '--no-tags',
      '--update-shallow',
      ...quiet,
      ...fetchHead,
      ...depth,
      '--',
      transferDir,
      ...localSpecs,
    ],
  };
}

const KEPT_GIT_ENV =
  /^(?:GIT_CONFIG_COUNT|GIT_CONFIG_KEY_\d+|GIT_CONFIG_VALUE_\d+|GIT_TERMINAL_PROMPT)$/;

/**
 * The credentialed step's environment: the credential's own GIT_CONFIG_* entries,
 * no other inherited GIT_* variable, no system or global config, and GIT_DIR
 * pinned to the temporary repository so no checkout config is discovered.
 */
export function isolatedCredentialEnv(
  credentialEnv: NodeJS.ProcessEnv,
  gitDir: string,
  allowProtocol = 'https'
): NodeJS.ProcessEnv {
  return {
    ...Object.fromEntries(
      Object.entries(credentialEnv).filter(
        ([name]) => !/^GIT_/i.test(name) || KEPT_GIT_ENV.test(name)
      )
    ),
    GIT_DIR: gitDir,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : devNull,
    GIT_ALLOW_PROTOCOL: allowProtocol,
  };
}

async function step(
  git: string,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv
): Promise<BoundGitHubReadReply> {
  try {
    return { code: 0, ...(await execFileAsync(git, args, { cwd, env })) };
  } catch (error) {
    const failed = error as { code?: unknown; stdout?: unknown; stderr?: unknown };
    return {
      code: typeof failed.code === 'number' && failed.code > 0 ? failed.code : 1,
      stdout: typeof failed.stdout === 'string' ? failed.stdout : '',
      stderr:
        typeof failed.stderr === 'string' && failed.stderr
          ? failed.stderr
          : 'github_boundary_read_failed\n',
    };
  }
}

/**
 * Run one lane read. The argv is parsed before `credentialEnv` is called, so a
 * refused shape never mints a credential. `allowProtocol` exists for tests that
 * serve the canonical repository locally; production keeps https only.
 */
export async function runBoundGitHubRead(input: {
  git: string;
  checkout: string;
  args: string[];
  canonicalRemote: string;
  credentialEnv: () => Promise<NodeJS.ProcessEnv>;
  allowProtocol?: string;
}): Promise<BoundGitHubReadReply> {
  const plan = parseBoundGitHubRead(input.args, input.canonicalRemote);
  const scratch = await mkdtemp(join(tmpdir(), 'archon-github-read-'));
  try {
    const transferDir = join(scratch, 'transfer.git');
    const local = laneEnv();
    if (plan.verb === 'ls-remote') {
      const init = await step(
        input.git,
        ['init', '--quiet', '--bare', '--', transferDir],
        scratch,
        local
      );
      if (init.code !== 0) return init;
      const env = isolatedCredentialEnv(
        await input.credentialEnv(),
        transferDir,
        input.allowProtocol
      );
      return await step(input.git, plan.argv, scratch, env);
    }
    // Objects, refs and shallow state of the checkout, copied without its config,
    // so the remote negotiates from what the checkout already has.
    const seed = await step(
      input.git,
      ['clone', '--quiet', '--mirror', '--no-local', '--', input.checkout, transferDir],
      scratch,
      local
    );
    if (seed.code !== 0) return seed;
    const transfer = fetchTransfer(plan, transferDir);
    const env = isolatedCredentialEnv(
      await input.credentialEnv(),
      transferDir,
      input.allowProtocol
    );
    const remote = await step(input.git, transfer.remoteArgv, scratch, env);
    if (remote.code !== 0) return remote;
    const landed = await step(input.git, transfer.localArgv, input.checkout, local);
    return landed.code === 0 ? remote : landed;
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}
