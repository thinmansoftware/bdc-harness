import { buildAppJwt, type GitHubAppIdentity } from './service-identity';

/** Issuer metadata accompanies credentials only inside trusted server code. */
export interface ScopedGitHubCredential {
  token: string;
  repository: string;
  permissions: Record<string, string>;
  issuedAt: string;
  expiresAt: string;
  issuerVerified: true;
}

export function validateScopedGitHubCredential(
  credential: ScopedGitHubCredential,
  repository: string,
  access: 'read' | 'write',
  now = Date.now()
): void {
  const issued = Date.parse(credential.issuedAt);
  const expires = Date.parse(credential.expiresAt);
  if (
    !credential.issuerVerified ||
    !credential.token ||
    credential.repository !== repository ||
    !Number.isFinite(issued) ||
    !Number.isFinite(expires) ||
    issued > now ||
    expires <= now ||
    expires <= issued ||
    expires - issued > 60 * 60_000 ||
    !credential.permissions ||
    !Object.keys(credential.permissions).length
  ) {
    throw new Error('github_scoped_credential_metadata_refused');
  }
  const permissions = Object.values(credential.permissions);
  if (
    permissions.some(permission => !['read', 'write', 'none'].includes(permission)) ||
    (access === 'read' && permissions.some(permission => permission === 'write')) ||
    (access === 'write' &&
      (credential.permissions.contents !== 'write' ||
        Object.entries(credential.permissions).some(
          ([name, permission]) =>
            permission === 'write' && !['contents', 'pull_requests', 'issues'].includes(name)
        )))
  ) {
    throw new Error('github_scoped_credential_permissions_refused');
  }
}

/** Fresh issuance only: the generic mint cache and estimated expiry are never used. */
export async function mintScopedGitHubCredential(
  identity: GitHubAppIdentity,
  repository: string,
  access: 'read' | 'write',
  request: typeof fetch = fetch
): Promise<ScopedGitHubCredential> {
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository))
    throw new Error('github_scoped_repository_invalid');
  const permissions =
    access === 'read'
      ? { contents: 'read', metadata: 'read', pull_requests: 'read', issues: 'read' }
      : { contents: 'write', metadata: 'read', pull_requests: 'write', issues: 'write' };
  const response = await request(
    `https://api.github.com/app/installations/${identity.installationId}/access_tokens`,
    {
      method: 'POST',
      headers: {
        accept: 'application/vnd.github+json',
        authorization: `Bearer ${buildAppJwt(identity)}`,
        'x-github-api-version': '2022-11-28',
      },
      body: JSON.stringify({ repositories: [repository.split('/')[1]], permissions }),
    }
  );
  if (!response.ok) throw new Error(`github_scoped_credential_issuance_failed:${response.status}`);
  const body = (await response.json()) as {
    token?: unknown;
    expires_at?: unknown;
    permissions?: unknown;
    repositories?: { full_name?: string }[];
  };
  const issuedAt = response.headers.get('date');
  if (
    typeof body.token !== 'string' ||
    typeof body.expires_at !== 'string' ||
    !body.permissions ||
    typeof body.permissions !== 'object' ||
    !Array.isArray(body.repositories) ||
    body.repositories.length !== 1 ||
    body.repositories[0]?.full_name !== repository ||
    !issuedAt
  ) {
    throw new Error('github_scoped_credential_issuer_metadata_missing');
  }
  const credential: ScopedGitHubCredential = {
    token: body.token,
    repository,
    permissions: body.permissions as Record<string, string>,
    issuedAt,
    expiresAt: body.expires_at,
    issuerVerified: true,
  };
  validateScopedGitHubCredential(credential, repository, access);
  return credential;
}
