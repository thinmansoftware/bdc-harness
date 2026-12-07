import {
  getServiceGitHubToken,
  resolveServiceGitHubAuth,
  type GitHubService,
  type ServiceGitHubAuth,
} from './service-identity';
import {
  assertPersistedGitHubPoolAvailable,
  flushGitHubApiMeter,
  normalizeGitHubEndpoint,
  observationFromResponse,
  recordGitHubApiCall,
} from './metering';
import { createGitHubConditionalFetch } from './conditional-get';

const conditionalFetches = new WeakMap<typeof fetch, typeof fetch>();

function conditionalFetch(fetchImpl: typeof fetch): typeof fetch {
  let conditional = conditionalFetches.get(fetchImpl);
  if (!conditional) {
    conditional = createGitHubConditionalFetch(fetchImpl);
    conditionalFetches.set(fetchImpl, conditional);
  }
  return conditional;
}

export interface ServiceGitHubRequestOptions {
  service: GitHubService;
  url: string | URL;
  init?: RequestInit;
  fetch?: typeof fetch;
  identity?: ServiceGitHubAuth;
  resource?: string;
  permissionFallback?: boolean;
  fallbackToken?: string;
  conditionalGet?: boolean;
  /** Only noncritical polling callers may spend from the unreserved budget. */
  reserveCore?: boolean;
}

export function isAppPermissionDenied(response: Response, body: string): boolean {
  return response.status === 403 && /resource not accessible by integration/i.test(body);
}

export async function serviceGitHubFetch(options: ServiceGitHubRequestOptions): Promise<Response> {
  const identity = options.identity ?? resolveServiceGitHubAuth(options.service);
  const path = new URL(String(options.url), 'https://api.github.com').pathname;
  const resource =
    options.resource ??
    (path === '/graphql' ? 'graphql' : path.startsWith('/search/') ? 'search' : 'core');
  const reserveCore =
    options.reserveCore === true && (options.init?.method ?? 'GET').toUpperCase() === 'GET';
  await assertPersistedGitHubPoolAvailable(
    identity.poolId,
    [resource],
    undefined,
    undefined,
    reserveCore
  );
  const token = await getServiceGitHubToken(identity, { fetch: options.fetch });
  const headers = new Headers(options.init?.headers);
  if (token) headers.set('authorization', `Bearer ${token}`);
  if (!headers.has('accept')) headers.set('accept', 'application/vnd.github+json');
  const fetchImpl = options.fetch ?? fetch;
  const request = options.conditionalGet ? conditionalFetch(fetchImpl) : fetchImpl;
  const response = await request(options.url, { ...options.init, headers });
  const observation = observationFromResponse(options.service, identity.poolId, response, {
    permissionFallback: options.permissionFallback,
  });
  if (!response.headers.has('x-ratelimit-resource')) observation.resource = resource;
  observation.endpoint = normalizeGitHubEndpoint(options.init?.method, String(options.url));
  recordGitHubApiCall(observation);
  if (observation.rateLimited) await flushGitHubApiMeter();
  return response;
}

export async function serviceGitHubFetchWithPermissionFallback(
  options: ServiceGitHubRequestOptions
): Promise<Response> {
  const identity = options.identity ?? resolveServiceGitHubAuth(options.service);
  const response = await serviceGitHubFetch({ ...options, identity });
  if (identity.kind !== 'app' || response.status !== 403) return response;
  const body = await response.clone().text();
  if (!isAppPermissionDenied(response, body)) return response;
  const token = options.fallbackToken ?? process.env.GITHUB_TOKEN ?? process.env.GH_TOKEN;
  if (!token) return response;
  return serviceGitHubFetch({
    ...options,
    identity: { kind: 'pat', service: options.service, token, poolId: 'user-pat', distinct: false },
    permissionFallback: true,
  });
}
