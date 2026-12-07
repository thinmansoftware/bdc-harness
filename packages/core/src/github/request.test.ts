import { afterEach, describe, expect, it } from 'bun:test';
import { generateKeyPairSync } from 'node:crypto';
import { getDatabase } from '../db/connection';
import { serviceGitHubFetch, serviceGitHubFetchWithPermissionFallback } from './request';
import {
  assertGitHubPoolAvailable,
  assertPersistedGitHubPoolAvailable,
  recordGitHubApiCall,
  flushGitHubApiMeter,
  resetGitHubApiMeterForTests,
  takeGitHubCallSiteSummary,
} from './metering';

afterEach(resetGitHubApiMeterForTests);

it('reserves a low core pool for critical reads until its reset', async () => {
  const url = 'https://api.github.com/repos/thinmansoftware/bdc-xo/issues/123';
  const reset = Math.floor(Date.now() / 1000) + 600;
  let calls = 0;
  let remaining = '1500';
  const fakeFetch = (async () => {
    calls += 1;
    return Response.json(
      {},
      {
        headers: {
          'x-ratelimit-limit': '15000',
          'x-ratelimit-remaining': remaining,
          'x-ratelimit-reset': String(reset),
        },
      }
    );
  }) as typeof fetch;
  const request = {
    url,
    fetch: fakeFetch,
    service: 'duty_officer' as const,
    identity: {
      kind: 'pat',
      service: 'duty_officer',
      token: 'synthetic-quota',
      poolId: 'user-pat',
      distinct: false,
    } as const,
  };
  await serviceGitHubFetch({ ...request, reserveCore: true });
  remaining = '1499';
  await serviceGitHubFetch({ ...request, reserveCore: true });
  await expect(
    serviceGitHubFetchWithPermissionFallback({ ...request, reserveCore: true })
  ).rejects.toThrow('github_core_quota_reserved');
  expect(calls).toBe(2);
  await serviceGitHubFetch({ ...request, service: 'overseer' });
  await serviceGitHubFetch({ ...request, reserveCore: false });
  expect(calls).toBe(4);
  await flushGitHubApiMeter();
  resetGitHubApiMeterForTests();
  await expect(serviceGitHubFetch({ ...request, reserveCore: true })).rejects.toThrow(
    'github_core_quota_reserved'
  );
  await expect(
    assertPersistedGitHubPoolAvailable('another-app', ['core'], undefined, undefined, true)
  ).resolves.toBeUndefined();
  await expect(
    assertPersistedGitHubPoolAvailable('user-pat', ['core'], undefined, reset * 1000, true)
  ).resolves.toBeUndefined();
  expect(calls).toBe(4);
});

it('refuses a background GET with the larger same-window limit in either writer order', async () => {
  const reset = Math.floor(Date.now() / 1000) + 1200;
  const larger = { limit: 15000, remaining: 1400 };
  const smaller = { limit: 5000, remaining: 4000 };
  const { privateKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { format: 'pem', type: 'pkcs8' },
    publicKeyEncoding: { format: 'pem', type: 'spki' },
  });
  let calls = 0;
  const fetchImpl = (async () => {
    calls += 1;
    throw new Error('background request reached transport');
  }) as typeof fetch;

  for (const [installationId, first, second] of [
    ['7001', larger, smaller],
    ['7002', smaller, larger],
  ] as const) {
    const poolId = `app-7000-${installationId}`;
    const record = (quota: typeof larger): void =>
      recordGitHubApiCall({
        service: 'overseer',
        poolId,
        resource: 'core',
        status: 200,
        reset,
        ...quota,
      });
    const request = {
      service: 'duty_officer',
      url: 'https://api.github.com/repos/thinmansoftware/bdc-xo/issues/123',
      init: { method: 'GET' },
      fetch: fetchImpl,
      reserveCore: true,
      identity: {
        kind: 'app',
        service: 'duty_officer',
        appId: '7000',
        installationId,
        privateKey,
        poolId,
        distinct: true,
      },
    } as const;
    const assertRefused = () =>
      expect(serviceGitHubFetch(request)).rejects.toThrow('github_core_quota_reserved');

    record(first);
    record(second);
    await assertRefused();
    resetGitHubApiMeterForTests();

    record(first);
    await flushGitHubApiMeter();
    resetGitHubApiMeterForTests();
    record(second);
    await assertRefused();

    await flushGitHubApiMeter();
    resetGitHubApiMeterForTests();
    await assertRefused();
    const persisted = await getDatabase().query(
      'SELECT remaining, "limit" FROM github_api_pool_state WHERE pool_id = $1',
      [poolId]
    );
    expect(persisted.rows).toEqual([{ remaining: 1400, limit: 15000 }]);
  }
  expect(calls).toBe(0);
});

it('retains an ETag for a full PR listing page', async () => {
  const tags: (string | null)[] = [];
  const page = Array.from({ length: 100 }, (_, i) => ({ number: i + 1, body: 'x'.repeat(16_000) }));
  const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
    tags.push(new Headers(init?.headers).get('if-none-match'));
    return tags.length === 1
      ? Response.json(page, { headers: { ETag: '"full-page"' } })
      : new Response(null, { status: 304 });
  }) as typeof fetch;
  const options = {
    service: 'overseer',
    url: 'https://api.github.com/repos/thinmansoftware/bdc-xo/pulls?state=open&per_page=100',
    fetch: fetchImpl,
    conditionalGet: true,
    identity: {
      kind: 'pat',
      service: 'overseer',
      token: 'synthetic',
      poolId: 'user-pat',
      distinct: false,
    },
  } as const;
  expect(await (await serviceGitHubFetch(options)).json()).toHaveLength(100);
  expect(tags).toEqual([null]);
  const reused = await serviceGitHubFetch(options);
  expect(tags).toEqual([null, '"full-page"']);
  expect(await reused.json()).toEqual(page);
});

it('uses a validated page with its Link, counts both calls, and never serves stale evidence on refusal', async () => {
  const url = 'https://api.github.com/repos/thinmansoftware/bdc-xo/issues/123/comments?page=1';
  const next = `<${url.replace('page=1', 'page=2')}>; rel="next"`;
  const tags: (string | null)[] = [];
  let status = 200;
  const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
    tags.push(new Headers(init?.headers).get('if-none-match'));
    return status === 200
      ? Response.json([{ id: 1 }], { headers: { ETag: '"page-one"', Link: next } })
      : new Response(null, { status });
  }) as typeof fetch;
  const request = {
    service: 'duty_officer' as const,
    url,
    fetch: fetchImpl,
    conditionalGet: true,
    identity: {
      kind: 'pat',
      service: 'duty_officer',
      token: 'synthetic-one',
      poolId: 'user-pat',
      distinct: false,
    } as const,
  };
  expect(await (await serviceGitHubFetch(request)).json()).toEqual([{ id: 1 }]);
  status = 304;
  const validated = await serviceGitHubFetch(request);
  expect(await validated.json()).toEqual([{ id: 1 }]);
  expect(validated.headers.get('link')).toBe(next);
  expect(takeGitHubCallSiteSummary()).toMatchObject({
    total: 2,
    byPool: { 'user-pat': { calls: 2, notModified: 1, rateLimited: 0 } },
  });
  expect(
    (
      await serviceGitHubFetch({
        ...request,
        identity: { ...request.identity, token: 'synthetic-two' },
      })
    ).status
  ).toBe(304);
  expect(
    (await serviceGitHubFetch({ ...request, url: url.replace('page=1', 'page=2') })).status
  ).toBe(304);
  status = 403;
  expect((await serviceGitHubFetch(request)).status).toBe(403);
  status = 304;
  expect((await serviceGitHubFetch(request)).status).toBe(304);
  expect(tags).toEqual([null, '"page-one"', null, null, '"page-one"', null]);
});

it('consults the fallback PAT search pool before sending a permission retry', async () => {
  resetGitHubApiMeterForTests();
  recordGitHubApiCall({
    service: 'overseer',
    poolId: 'user-pat',
    resource: 'search',
    status: 403,
    rateLimited: true,
    reset: Math.floor(Date.now() / 1000) + 60,
  });
  const key = generateKeyPairSync('rsa', { modulusLength: 2048 })
    .privateKey.export({ type: 'pkcs8', format: 'pem' })
    .toString();
  let requests = 0;
  let failure: unknown;
  try {
    await serviceGitHubFetchWithPermissionFallback({
      service: 'duty_officer',
      url: 'https://api.github.com/search/issues',
      identity: {
        kind: 'app',
        service: 'duty_officer',
        appId: '3',
        installationId: '4',
        privateKey: key,
        poolId: 'app-3-4',
        distinct: true,
      },
      fallbackToken: 'synthetic',
      fetch: (async (url: string | URL | Request) => {
        if (String(url).includes('/access_tokens'))
          return Response.json({ token: 'synthetic-app' });
        requests += 1;
        return new Response('Resource not accessible by integration', { status: 403 });
      }) as typeof fetch,
    });
  } catch (error) {
    failure = error;
  }
  expect((failure as Error)?.message).toContain('user-pat/search');
  expect(requests).toBe(1);
  expect(() => assertGitHubPoolAvailable('app-3-4', 'search')).not.toThrow();
});

describe('Test 5: App permission fallback', () => {
  it('retries one call through PAT and records the fallback', async () => {
    resetGitHubApiMeterForTests();
    const calls: string[] = [];
    const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
      if (String(url).includes('/access_tokens'))
        return Response.json({
          token: 'app-marker',
          expires_at: new Date(Date.now() + 3_600_000).toISOString(),
        });
      const auth = new Headers(init?.headers).get('authorization') ?? '';
      calls.push(auth);
      return auth.includes('app-marker')
        ? new Response('{"message":"Resource not accessible by integration"}', { status: 403 })
        : new Response('{}', { status: 200 });
    }) as typeof fetch;
    try {
      const key = generateKeyPairSync('rsa', { modulusLength: 2048 })
        .privateKey.export({ type: 'pkcs8', format: 'pem' })
        .toString();
      const response = await serviceGitHubFetchWithPermissionFallback({
        service: 'duty_officer',
        url: 'https://example.test',
        fetch: fetchImpl,
        identity: {
          kind: 'app',
          service: 'duty_officer',
          appId: '1',
          installationId: '2',
          privateKey: key,
          poolId: 'app-1-2',
          distinct: true,
        },
        fallbackToken: 'pat-marker',
      });
      expect(response.status).toBe(200);
      expect(calls).toEqual(['Bearer app-marker', 'Bearer pat-marker']);
    } finally {
    }
    void flushGitHubApiMeter;
  });
});

it('tags the call with its normalized endpoint (Test 4)', async () => {
  resetGitHubApiMeterForTests();
  const response = await serviceGitHubFetch({
    service: 'overseer',
    url: 'https://api.github.com/repos/thinmansoftware/bdc-xo/pulls/12',
    identity: {
      kind: 'pat',
      service: 'overseer',
      token: 'synthetic',
      poolId: 'user-pat',
      distinct: false,
    },
    fetch: (async () => Response.json({ ok: true })) as typeof fetch,
  });
  expect(response.status).toBe(200);
  const summary = takeGitHubCallSiteSummary();
  expect(summary.top).toEqual([
    {
      service: 'overseer',
      pool: 'user-pat',
      endpoint: 'GET /repos/{o}/{r}/pulls/:n',
      calls: 1,
      notModified: 0,
      rateLimited: 0,
    },
  ]);
});
