import { laneEnv } from '@archon/paths';
import { execFileAsync } from './exec';

/** No credentials, rewrites or alternate push endpoint are accepted from a checkout. */
export function canonicalGitHubRemote(remote: string): string {
  const match =
    /^(?:https:\/\/github\.com\/|git@github\.com:)([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?$/.exec(
      remote
    );
  if (!match) throw new Error('github_boundary_remote_invalid');
  return remote.replace(/^git@github\.com:/, 'https://github.com/').replace(/(?:\.git)?$/, '.git');
}

export async function assertCheckoutGitHubBoundary(
  cwd: string,
  admittedRemote: string
): Promise<void> {
  const canonical = canonicalGitHubRemote(admittedRemote);
  const env = laneEnv();
  let config: string;
  try {
    config = (await execFileAsync('git', ['config', '--null', '--list'], { cwd, env })).stdout;
  } catch {
    throw new Error('github_boundary_config_unreadable');
  }
  for (const entry of config.split('\0').filter(Boolean)) {
    const separator = entry.indexOf('\n');
    const key = entry.slice(0, separator).toLowerCase();
    const value = entry.slice(separator + 1);
    if (
      separator < 0 ||
      /^(credential\.|url\.|include(?:if)?\.|http\..*extraheader$)/.test(key) ||
      /^remote\..*\.pushurl$/.test(key) ||
      /^(core\.(?:sshcommand|gitproxy)|protocol\.)/.test(key)
    ) {
      throw new Error('github_boundary_unsafe_config');
    }
    if (/^remote\..*\.url$/.test(key)) {
      // Legacy token-bearing origins are repaired only against server-held identity.
      if (key === 'remote.origin.url') {
        const sanitized = value.replace(/^https:\/\/[^/@]+@github\.com\//, 'https://github.com/');
        if (canonicalGitHubRemote(sanitized) !== canonical) {
          throw new Error('github_boundary_remote_mismatch');
        }
      } else {
        canonicalGitHubRemote(value);
      }
    }
  }
  await execFileAsync('git', ['config', '--local', 'remote.origin.url', canonical], { cwd, env });
  const effective = await execFileAsync('git', ['remote', 'get-url', '--push', '--all', 'origin'], {
    cwd,
    env,
  });
  if (effective.stdout.trim() !== canonical)
    throw new Error('github_boundary_push_destination_mismatch');
}
