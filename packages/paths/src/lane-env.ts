import { devNull, tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
const EMPTY_GH_CONFIG = join(tmpdir(), `archon-lane-gh-${randomUUID()}`);

/**
 * Environment for processes that run agent- or workflow-authored code ("lanes").
 *
 * The harness container holds a personal GitHub token for a human account (the same
 * string under GH_TOKEN, GITHUB_TOKEN, MERGE_MANAGER_GH_TOKEN and two aliases). Server
 * code needs it; a lane must inherit neither that token nor the App mint inputs.
 * A lane that inherits the token can act as the human
 * account, so lane children get an environment without any of these names (bdc-xo#5464).
 *
 * The server's own process environment is unchanged and still readable from /proc by the
 * lane uid until the lane uid split ships; this narrows only what a lane inherits.
 */

/** Every name that carries (or points to a fallback for) the personal GitHub token. */
export const PERSONAL_TOKEN_ENV_NAMES = [
  'GH_TOKEN',
  'GITHUB_TOKEN',
  'MERGE_MANAGER_GH_TOKEN',
  'GH_AUTH_TOKEN_INTERNAL',
  'ARCHON_GITHUB_PERMISSION_FALLBACK_TOKEN',
] as const;

/** Remove the personal-token names from an environment object (returns a copy). */
export function stripPersonalTokens<T extends Record<string, string | undefined>>(env: T): T {
  const drop = new Set<string>(PERSONAL_TOKEN_ENV_NAMES);
  return Object.fromEntries(
    Object.entries(env).filter(([name]) => {
      const key = name.toUpperCase();
      return (
        !drop.has(key) &&
        !key.startsWith('GITHUB_APP_') &&
        !key.startsWith('ARCHON_GITHUB_') &&
        !key.startsWith('GIT_CONFIG') &&
        !key.startsWith('GIT_TRACE') &&
        ![
          'GIT_ASKPASS',
          'SSH_ASKPASS',
          'GIT_SSH',
          'GIT_SSH_COMMAND',
          'SSH_AUTH_SOCK',
          'SSH_AGENT_PID',
          'GIT_CURL_VERBOSE',
          'GH_ENTERPRISE_TOKEN',
          'GITHUB_ENTERPRISE_TOKEN',
          'GIT_EXEC_PATH',
          'GIT_PROXY_COMMAND',
          'GIT_TEMPLATE_DIR',
          'NODE_OPTIONS',
          'BUN_OPTIONS',
          'BASH_ENV',
          'ENV',
          'RTW_TEST_HARNESS',
          'RTW_RUNS_DB',
        ].includes(key)
      );
    })
  ) as T;
}

/**
 * The environment a lane child starts with: the base environment without the personal
 * token names, and with the GitHub permission fallback switched off, so an App 403 fails
 * closed instead of silently retrying as a user.
 */
export function laneEnv(
  base: NodeJS.ProcessEnv = process.env,
  overrides: NodeJS.ProcessEnv = {}
): NodeJS.ProcessEnv {
  const overridden = new Set(Object.keys(overrides).map(name => name.toUpperCase()));
  const inherited =
    process.platform === 'win32'
      ? Object.fromEntries(
          Object.entries(base).filter(([name]) => !overridden.has(name.toUpperCase()))
        )
      : base;
  let cleaned = stripPersonalTokens({ ...inherited, ...overrides });
  if (process.platform === 'win32') {
    // Windows environment names are case-insensitive; Node keeps only the first
    // lexical spelling when both Path and PATH are supplied to a child.
    const pathName = Object.keys(cleaned).find(name => name.toUpperCase() === 'PATH');
    const path = pathName ? cleaned[pathName] : undefined;
    cleaned = Object.fromEntries(
      Object.entries(cleaned).filter(([name]) => name.toUpperCase() !== 'PATH')
    );
    if (path !== undefined) cleaned.PATH = path;
  }
  return {
    ...cleaned,
    ARCHON_GITHUB_NO_PERMISSION_FALLBACK: '1',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : devNull,
    GIT_TERMINAL_PROMPT: '0',
    GH_CONFIG_DIR: EMPTY_GH_CONFIG,
  };
}
