import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import type { IDatabase, QueryResult } from '../db/adapters/types';
import {
  assertGitHubPoolAvailable,
  assertPersistedGitHubPoolAvailable,
  flushGitHubApiMeter,
  enableGitHubCallSiteLog,
  isGitHubCallSiteLogEnabled,
  normalizeGitHubEndpoint,
  recordGitHubApiCall,
  resetGitHubApiMeterForTests,
  observationFromResponse,
  takeGitHubCallSiteSummary,
} from './metering';
import { SqliteAdapter } from '../db/adapters/sqlite';

afterEach(resetGitHubApiMeterForTests);

it('concurrent flushes retain calls arriving during a transaction exactly once', async () => {
  resetGitHubApiMeterForTests();
  const persisted: number[] = [];
  let release: (() => void) | undefined;
  const blocked = new Promise<void>(resolve => {
    release = resolve;
  });
  let transactions = 0;
  const query = async <T>(sql: string, params?: unknown[]): Promise<QueryResult<T>> => {
    if (sql.includes('github_api_usage')) persisted.push(Number(params?.[4]));
    return { rows: [], rowCount: 1 };
  };
  const db = {
    query,
    withTransaction: async (fn: Parameters<IDatabase['withTransaction']>[0]) => {
      transactions += 1;
      if (transactions === 1) await blocked;
      return fn(query);
    },
  } as IDatabase;
  const observation = {
    service: 'overseer' as const,
    poolId: 'app',
    resource: 'core',
    status: 200,
  };
  recordGitHubApiCall(observation);
  const first = flushGitHubApiMeter(db);
  recordGitHubApiCall(observation);
  const second = flushGitHubApiMeter(db);
  expect(transactions).toBe(1);
  release?.();
  await Promise.all([first, second]);
  expect(persisted).toEqual([1, 1]);
  expect(transactions).toBe(2);
});

describe('Test 3 and Test 6: pool isolation and batched metering', () => {
  beforeEach(resetGitHubApiMeterForTests);

  it('isolates backoff by pool and resource', () => {
    recordGitHubApiCall({
      service: 'taskmaster',
      poolId: 'app-y',
      resource: 'core',
      status: 403,
      rateLimited: true,
      reset: Math.floor(Date.now() / 1000) + 60,
    });
    expect(() => assertGitHubPoolAvailable('app-y', 'core')).toThrow('app-y/core');
    expect(() => assertGitHubPoolAvailable('app-x', 'core')).not.toThrow();
    expect(() => assertGitHubPoolAvailable('app-y', 'search')).not.toThrow();
  });

  it('flushes aggregates and independent resource state without HTTP', async () => {
    const writes: { sql: string; params?: unknown[] }[] = [];
    const query = async <T>(sql: string, params?: unknown[]): Promise<QueryResult<T>> => {
      writes.push({ sql, params });
      return { rows: [], rowCount: 1 };
    };
    const db = {
      dialect: 'postgres',
      query,
      withTransaction: async <T>(fn: Parameters<IDatabase['withTransaction']>[0]) => fn(query),
      close: async () => undefined,
    } as IDatabase;
    for (let i = 0; i < 10; i += 1)
      recordGitHubApiCall({
        service: i < 5 ? 'taskmaster' : 'overseer',
        poolId: i < 5 ? 'app-y' : 'app-x',
        resource: i === 9 ? 'search' : 'core',
        status: i < 2 ? 403 : 200,
        rateLimited: i < 2,
        limit: 15000,
        remaining: 14000 - i,
        reset: 123,
        observedAt: 1_700_000_000_000 + i,
      });
    await flushGitHubApiMeter(db);
    expect(writes.filter(write => write.sql.includes('github_api_usage'))).toHaveLength(3);
    expect(writes.filter(write => write.sql.includes('github_api_pool_state'))).toHaveLength(4);
    expect(JSON.stringify(writes)).not.toContain('token');
  });
});

it('a fresh process sees secondary backoff without corrupting measured quota or blocking other pools', async () => {
  const db = new SqliteAdapter(':memory:');
  try {
    const observation = observationFromResponse(
      'run_nodes',
      'shared-app',
      new Response(null, {
        status: 429,
        headers: {
          'retry-after': '60',
          'x-ratelimit-resource': 'graphql',
          'x-ratelimit-remaining': '99',
          'x-ratelimit-reset': String(Math.floor(Date.now() / 1000) + 3600),
        },
      })
    );
    recordGitHubApiCall(observation);
    await flushGitHubApiMeter(db);
    resetGitHubApiMeterForTests();
    const measured = await db.query<{ remaining: number }>(
      'SELECT remaining FROM github_api_pool_state WHERE pool_id = $1 AND resource = $2',
      ['shared-app', 'graphql']
    );
    expect(measured.rows[0]?.remaining).toBe(99);
    let refused: unknown;
    try {
      await assertPersistedGitHubPoolAvailable('shared-app', ['graphql'], db);
    } catch (error) {
      refused = error;
    }
    expect(String(refused)).toContain('github_pool_backoff');
    await assertPersistedGitHubPoolAvailable('different-app', ['graphql'], db);
    await assertPersistedGitHubPoolAvailable('shared-app', ['core'], db);
    await assertPersistedGitHubPoolAvailable(
      'shared-app',
      ['graphql'],
      db,
      observation.backoffUntil! + 1
    );
  } finally {
    await db.close();
  }
});

it('keeps the core reserve across out-of-order samples and independent writers', async () => {
  const db = new SqliteAdapter(':memory:');
  const now = Date.now();
  const reset = Math.floor(now / 1000) + 60;
  const sample = (remaining: number, resetTime = reset): void =>
    recordGitHubApiCall({
      service: 'overseer',
      poolId: 'shared-app',
      resource: 'core',
      status: 200,
      remaining,
      limit: 15000,
      reset: resetTime,
    });
  const guard = () => assertPersistedGitHubPoolAvailable('shared-app', ['core'], db, now, true);
  try {
    sample(1499);
    sample(1500);
    await flushGitHubApiMeter(db);
    resetGitHubApiMeterForTests();
    await expect(guard()).rejects.toThrow('github_core_quota_reserved');

    sample(1500);
    await flushGitHubApiMeter(db);
    resetGitHubApiMeterForTests();
    await expect(guard()).rejects.toThrow('github_core_quota_reserved');

    sample(15000, reset + 3600);
    await flushGitHubApiMeter(db);
    resetGitHubApiMeterForTests();
    await expect(guard()).resolves.toBeUndefined();
  } finally {
    await db.close();
  }
});

it.each([
  [false, false],
  [false, true],
  [true, false],
  [true, true],
])(
  'keeps the reserve with a partial core sample (partial first: %p, independent writers: %p)',
  async (partialFirst, independentWriters) => {
    const db = new SqliteAdapter(':memory:');
    const now = Date.now();
    const reset = Math.floor(now / 1000) + 60;
    const sample = {
      service: 'overseer',
      poolId: 'shared-app',
      resource: 'core',
      status: 200,
      reset,
    } as const;
    const complete = { ...sample, remaining: 1500, limit: 15000 };
    const partial = { ...sample, remaining: 1498 };
    const guard = () => assertPersistedGitHubPoolAvailable('shared-app', ['core'], db, now, true);
    try {
      recordGitHubApiCall(partialFirst ? partial : complete);
      if (independentWriters) {
        await flushGitHubApiMeter(db);
        resetGitHubApiMeterForTests();
      }
      recordGitHubApiCall(partialFirst ? complete : partial);
      await expect(guard()).rejects.toThrow('github_core_quota_reserved');
      await flushGitHubApiMeter(db);
      resetGitHubApiMeterForTests();
      await expect(guard()).rejects.toThrow('github_core_quota_reserved');
      expect((await db.query('SELECT remaining, "limit" FROM github_api_pool_state')).rows).toEqual(
        [{ remaining: 1498, limit: 15000 }]
      );
    } finally {
      await db.close();
    }
  }
);

it('keeps the larger same-window core limit in either arrival order across writers', async () => {
  const db = new SqliteAdapter(':memory:');
  const now = Date.now();
  const reset = Math.floor(now / 1000) + 60;
  const sample = {
    service: 'overseer',
    resource: 'core',
    status: 200,
    reset,
  } as const;
  const larger = { limit: 15000, remaining: 1400 };
  const smaller = { limit: 5000, remaining: 4000 };
  try {
    for (const [poolId, first, second] of [
      ['large-first', larger, smaller],
      ['small-first', smaller, larger],
    ] as const) {
      const assertReserved = () =>
        expect(assertPersistedGitHubPoolAvailable(poolId, ['core'], db, now, true)).rejects.toThrow(
          'github_core_quota_reserved'
        );
      recordGitHubApiCall({ ...sample, poolId, ...first });
      await flushGitHubApiMeter(db);
      resetGitHubApiMeterForTests();

      recordGitHubApiCall({ ...sample, poolId, ...second });
      await assertReserved();
      await flushGitHubApiMeter(db);
      resetGitHubApiMeterForTests();
      await assertReserved();
      await expect(
        assertPersistedGitHubPoolAvailable(poolId, ['core'], db, now)
      ).resolves.toBeUndefined();
      expect(
        (
          await db.query(
            'SELECT remaining, "limit" FROM github_api_pool_state WHERE pool_id = $1',
            [poolId]
          )
        ).rows
      ).toEqual([{ remaining: 1400, limit: 15000 }]);
    }
  } finally {
    await db.close();
  }
});

describe('call-site attribution (bdc-xo#5449)', () => {
  it('normalizes expanded urls, route templates and shas (Test 1)', () => {
    expect(
      normalizeGitHubEndpoint(
        'get',
        'https://api.github.com/repos/thinmansoftware/bdc-xo/pulls/5436/reviews?per_page=100'
      )
    ).toBe('GET /repos/{o}/{r}/pulls/:n/reviews');
    expect(normalizeGitHubEndpoint('GET', '/repos/{owner}/{repo}/pulls/{pull_number}')).toBe(
      'GET /repos/{owner}/{repo}/pulls/{pull_number}'
    );
    const sha = 'a'.repeat(40);
    expect(normalizeGitHubEndpoint('GET', `/repos/o/r/commits/${sha}/check-runs`)).toBe(
      'GET /repos/{o}/{r}/commits/:sha/check-runs'
    );
    expect(normalizeGitHubEndpoint(undefined, '/graphql')).toBe('GET /graphql');
  });

  it('counts and ranks endpoints per service and keeps unlabelled calls (Test 2)', () => {
    resetGitHubApiMeterForTests();
    const call = (service: 'overseer' | 'taskmaster', endpoint?: string): void =>
      recordGitHubApiCall({ service, poolId: 'app', resource: 'core', status: 200, endpoint });
    for (let i = 0; i < 5; i++) call('overseer', 'GET /a');
    for (let i = 0; i < 2; i++) call('overseer', 'GET /b');
    for (let i = 0; i < 3; i++) call('taskmaster', 'GET /c');
    call('taskmaster');
    const summary = takeGitHubCallSiteSummary();
    expect(summary.total).toBe(11);
    expect(summary.byService).toEqual({ overseer: 7, taskmaster: 4 });
    expect(summary.top.map(row => [row.endpoint, row.calls])).toEqual([
      ['GET /a', 5],
      ['GET /c', 3],
      ['GET /b', 2],
      ['unlabelled', 1],
    ]);
  });

  it('starts a new interval after each take (Test 3)', () => {
    resetGitHubApiMeterForTests();
    recordGitHubApiCall({
      service: 'overseer',
      poolId: 'app',
      resource: 'core',
      status: 200,
      endpoint: 'GET /a',
    });
    expect(takeGitHubCallSiteSummary().total).toBe(1);
    const again = takeGitHubCallSiteSummary();
    expect(again.total).toBe(0);
    expect(again.top).toEqual([]);
  });

  it('logs the summary only in the server process, which opts in (stdout stays pure JSON in scripts)', () => {
    resetGitHubApiMeterForTests();
    expect(isGitHubCallSiteLogEnabled()).toBe(false);
    enableGitHubCallSiteLog();
    expect(isGitHubCallSiteLogEnabled()).toBe(true);
    resetGitHubApiMeterForTests();
    expect(isGitHubCallSiteLogEnabled()).toBe(false);
  });
});
