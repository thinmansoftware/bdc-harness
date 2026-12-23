import type { RealGitHubOctokitLike } from '../adapters/github-real-deps.ts';

type PullsGet = RealGitHubOctokitLike['pulls']['get'];

/**
 * Give a fake GitHub client a base branch with protection on, as GitHub answers for one. The merge
 * function refuses a base it cannot read as protected (bdc-xo#7725). Changes and returns the client.
 */
export function onProtectedBase(
  octokit: RealGitHubOctokitLike,
  base = 'dev'
): RealGitHubOctokitLike {
  const pulls = octokit.pulls;
  const get: PullsGet = pulls.get.bind(pulls);
  pulls.get = (async (input: Parameters<PullsGet>[0]): ReturnType<PullsGet> => {
    const response = await get(input);
    return { ...response, data: { ...response.data, base: { ref: base, sha: '0'.repeat(40) } } };
  }) as PullsGet;
  octokit.request = async (_route, parameters): Promise<{ data: unknown }> => ({
    data: { name: parameters.branch, protected: true, protection: { enabled: true } },
  });
  return octokit;
}
