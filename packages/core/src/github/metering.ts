import { createLogger } from '@archon/paths';
import { getDatabase } from '../db/connection';
import type { IDatabase } from '../db/adapters/types';
import { GITHUB_NETWORK_STATUS_HEADER } from './conditional-get';
import type { GitHubService } from './service-identity';

const log = createLogger('github/metering');

export interface GitHubApiObservation {
  service: GitHubService;
  poolId: string;
  resource: string;
  status: number;
  limit?: number;
  remaining?: number;
  reset?: number;
  rateLimited?: boolean;
  permissionFallback?: boolean;
  observedAt?: number;
  /** Secondary-limit retry deadline, distinct from the quota reset header. */
  backoffUntil?: number;
  /**
   * What the call was: `METHOD /route` from normalizeGitHubEndpoint, or `cli:<command>`.
   * Only used to attribute spend in the `github_call_sites` log line (bdc-xo#5449).
   */
  endpoint?: string;
}

interface UsageAggregate {
  hourBucket: string;
  service: GitHubService;
  poolId: string;
  resource: string;
  calls: number;
  rateLimited: number;
  permissionFallbacks: number;
}

interface SiteCounts {
  calls: number;
  notModified: number;
  rateLimited: number;
}

interface SiteAggregate extends SiteCounts {
  service: GitHubService;
  poolId: string;
  endpoint: string;
}

interface CoreQuotaState {
  remaining: number | null;
  limit: number | null;
  resetAt: number;
}

const UNLABELLED = 'unlabelled';
let callSiteLogEnabled = false;
const CALL_SITE_TOP = 25;

const usage = new Map<string, UsageAggregate>();
const sites = new Map<string, SiteAggregate>();
let sitesIntervalStartedAt = Date.now();
const poolState = new Map<string, GitHubApiObservation>();
const latestCore = new Map<string, CoreQuotaState>();
const backoff = new Map<string, number>();
let lastFlushAt = 0;
let flushTimer: ReturnType<typeof setTimeout> | null = null;
let flushInFlight: Promise<void> | null = null;

function finiteHeader(value: string | null): number | undefined {
  if (value === null || value.trim() === '') return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function combineCoreSamples(
  previous: CoreQuotaState | undefined,
  current: CoreQuotaState
): CoreQuotaState {
  if (previous?.resetAt !== current.resetAt) return current;
  const remaining = current.remaining ?? previous.remaining;
  const limit = current.limit ?? previous.limit;
  return {
    resetAt: current.resetAt,
    limit: limit !== null && previous.limit !== null ? Math.max(limit, previous.limit) : limit,
    remaining:
      remaining !== null && previous.remaining !== null
        ? Math.min(remaining, previous.remaining)
        : remaining,
  };
}

/**
 * `METHOD /route` for a GitHub call: host and query removed, the owner and repo of
 * `/repos/<o>/<r>/` as `{o}/{r}`, numeric segments as `:n`, 40-hex shas as `:sha`.
 * Octokit route templates (`{owner}`, `{pull_number}`) pass through unchanged.
 */
export function normalizeGitHubEndpoint(method: string | undefined, urlOrPath: string): string {
  let path = urlOrPath.replace(/^https?:\/\/[^/]+/i, '');
  const q = path.search(/[?#]/);
  if (q >= 0) path = path.slice(0, q);
  path = path
    .replace(/^\/repos\/[^/{]+\/[^/{]+(?=\/|$)/, '/repos/{o}/{r}')
    .split('/')
    .map(segment => {
      if (/^[0-9a-f]{40}$/i.test(segment)) return ':sha';
      if (/^\d+$/.test(segment)) return ':n';
      return segment;
    })
    .join('/');
  const verb = (method ?? 'GET').toUpperCase();
  return `${verb} ${path}`.slice(0, 120);
}

export interface GitHubCallSiteSummary {
  intervalMs: number;
  total: number;
  byService: Record<string, number>;
  byPool: Record<string, SiteCounts>;
  top: (SiteCounts & {
    service: string;
    pool: string;
    endpoint: string;
  })[];
}

/**
 * Turn on the `github_call_sites` log line. Only the long-running server calls this: the
 * line goes to stdout, and the CLI scripts that flush the meter print JSON on the same
 * stream (run-completion-report --json must stay pure JSON).
 */
export function enableGitHubCallSiteLog(): void {
  callSiteLogEnabled = true;
}

export function isGitHubCallSiteLogEnabled(): boolean {
  return callSiteLogEnabled;
}

/** Take the call-site counts since the last take (or process start) and start a new interval. */
export function takeGitHubCallSiteSummary(top = CALL_SITE_TOP): GitHubCallSiteSummary {
  const now = Date.now();
  const rows = [...sites.values()].sort((a, b) => b.calls - a.calls);
  const byService: Record<string, number> = {};
  const byPool: Record<string, SiteCounts> = Object.create(null);
  let total = 0;
  for (const row of rows) {
    total += row.calls;
    byService[row.service] = (byService[row.service] ?? 0) + row.calls;
    const pool = (byPool[row.poolId] ??= { calls: 0, notModified: 0, rateLimited: 0 });
    pool.calls += row.calls;
    pool.notModified += row.notModified;
    pool.rateLimited += row.rateLimited;
  }
  const summary: GitHubCallSiteSummary = {
    intervalMs: now - sitesIntervalStartedAt,
    total,
    byService,
    byPool,
    top: rows.slice(0, top).map(row => ({
      service: row.service,
      pool: row.poolId,
      endpoint: row.endpoint,
      calls: row.calls,
      notModified: row.notModified,
      rateLimited: row.rateLimited,
    })),
  };
  sites.clear();
  sitesIntervalStartedAt = now;
  return summary;
}

export function observationFromResponse(
  service: GitHubService,
  poolId: string,
  response: Response,
  extra: Pick<GitHubApiObservation, 'permissionFallback'> = {}
): GitHubApiObservation {
  const remaining = finiteHeader(response.headers.get('x-ratelimit-remaining'));
  const reset = finiteHeader(response.headers.get('x-ratelimit-reset'));
  const retryAfter = response.headers.get('retry-after');
  const retrySeconds = finiteHeader(retryAfter);
  const retryDate = retryAfter ? Date.parse(retryAfter) : NaN;
  const status =
    response.status === 200 && response.headers.get(GITHUB_NETWORK_STATUS_HEADER) === '304'
      ? 304
      : response.status;
  const rateLimited =
    response.status === 429 ||
    (response.status === 403 && (remaining === 0 || response.headers.has('retry-after')));
  return {
    service,
    poolId,
    resource: response.headers.get('x-ratelimit-resource') || 'core',
    status,
    limit: finiteHeader(response.headers.get('x-ratelimit-limit')),
    remaining,
    reset,
    rateLimited,
    ...(rateLimited
      ? {
          backoffUntil:
            retrySeconds !== undefined && retrySeconds >= 0
              ? Date.now() + retrySeconds * 1000
              : Number.isFinite(retryDate)
                ? retryDate
                : reset
                  ? reset * 1000
                  : Date.now() + 60_000,
        }
      : {}),
    permissionFallback: extra.permissionFallback,
  };
}

export function recordGitHubApiCall(observation: GitHubApiObservation): void {
  const observedAt = observation.observedAt ?? Date.now();
  const hourBucket = new Date(Math.floor(observedAt / 3_600_000) * 3_600_000).toISOString();
  const key = [hourBucket, observation.service, observation.poolId, observation.resource].join('|');
  const row = usage.get(key) ?? {
    hourBucket,
    service: observation.service,
    poolId: observation.poolId,
    resource: observation.resource,
    calls: 0,
    rateLimited: 0,
    permissionFallbacks: 0,
  };
  row.calls += 1;
  row.rateLimited += observation.rateLimited ? 1 : 0;
  row.permissionFallbacks += observation.permissionFallback ? 1 : 0;
  usage.set(key, row);
  const endpoint = observation.endpoint ?? UNLABELLED;
  const siteKey = [observation.service, observation.poolId, endpoint].join('|');
  const site = sites.get(siteKey) ?? {
    service: observation.service,
    poolId: observation.poolId,
    endpoint,
    calls: 0,
    notModified: 0,
    rateLimited: 0,
  };
  site.calls += 1;
  site.notModified += observation.status === 304 ? 1 : 0;
  site.rateLimited += observation.rateLimited ? 1 : 0;
  sites.set(siteKey, site);
  if (observation.resource === 'core' && observation.reset !== undefined) {
    const resetAt = observation.reset * 1000;
    const previous = latestCore.get(observation.poolId);
    if (!previous || resetAt >= previous.resetAt) {
      latestCore.set(
        observation.poolId,
        combineCoreSamples(previous, {
          remaining: observation.remaining ?? null,
          limit: observation.limit ?? null,
          resetAt,
        })
      );
    }
  }
  if (
    observation.limit !== undefined ||
    observation.remaining !== undefined ||
    observation.reset !== undefined
  ) {
    const core = observation.resource === 'core' ? latestCore.get(observation.poolId) : undefined;
    poolState.set(`${observation.poolId}|${observation.resource}`, {
      ...observation,
      ...(core
        ? {
            remaining: core.remaining ?? undefined,
            limit: core.limit ?? undefined,
            reset: core.resetAt / 1000,
          }
        : {}),
      observedAt,
    });
  }
  if (observation.rateLimited) {
    const until =
      observation.backoffUntil ??
      (observation.reset ? observation.reset * 1000 : observedAt + 60_000);
    backoff.set(`${observation.poolId}|${observation.resource}`, until);
    // Durable gate in the existing resource-keyed table. Keep measured quota
    // remaining/reset untouched, including secondary limits with quota left.
    poolState.set(`${observation.poolId}|backoff:${observation.resource}`, {
      ...observation,
      resource: `backoff:${observation.resource}`,
      limit: undefined,
      remaining: 0,
      reset: until / 1000,
      observedAt,
    });
  }
  scheduleFlush();
}

export function assertGitHubPoolAvailable(
  poolId: string,
  resource = 'core',
  now = Date.now()
): void {
  const until = backoff.get(`${poolId}|${resource}`) ?? 0;
  if (until > now) throw new Error(`github_pool_backoff:${poolId}/${resource}:${until}`);
}

export class GitHubCoreQuotaReservedError extends Error {
  constructor(poolId: string, resetAt: number) {
    super(`github_core_quota_reserved:${poolId}/core:${resetAt}`);
    this.name = 'GitHubCoreQuotaReservedError';
  }
}

function assertCoreReserve(poolId: string, state: CoreQuotaState, now: number): void {
  if (
    state.resetAt > now &&
    state.remaining !== null &&
    state.limit !== null &&
    state.remaining >= 0 &&
    state.limit > 0 &&
    state.remaining * 10 < state.limit
  ) {
    throw new GitHubCoreQuotaReservedError(poolId, state.resetAt);
  }
}

/** Read shared state afresh: command drivers do not share the server's Map. */
export async function assertPersistedGitHubPoolAvailable(
  poolId: string,
  resources: readonly string[],
  db: IDatabase = getDatabase(),
  now = Date.now(),
  reserveCore = false
): Promise<void> {
  for (const resource of resources) {
    assertGitHubPoolAvailable(poolId, resource, now);
    const throttled = reserveCore && resource === 'core';
    const live = throttled ? latestCore.get(poolId) : undefined;
    if (live) assertCoreReserve(poolId, live, now);
    const result = await db.query<{
      resource: string;
      limit: number | null;
      remaining: number | null;
      reset_at: string | null;
    }>(
      'SELECT resource, "limit", remaining, reset_at FROM github_api_pool_state WHERE pool_id = $1 AND (resource = $2 OR resource = $3)',
      [poolId, resource, `backoff:${resource}`]
    );
    for (const state of result.rows) {
      const until = state.reset_at ? Date.parse(state.reset_at) : 0;
      if (state.remaining === 0 && until > now) {
        throw new Error(`github_pool_backoff:${poolId}/${resource}:${until}`);
      }
      if (throttled && state.resource === 'core') {
        const persisted = { remaining: state.remaining, limit: state.limit, resetAt: until };
        assertCoreReserve(poolId, combineCoreSamples(live, persisted), now);
      }
    }
  }
}

function scheduleFlush(): void {
  if (flushTimer) return;
  const delay = Math.max(0, 60_000 - (Date.now() - lastFlushAt));
  flushTimer = setTimeout(() => {
    flushTimer = null;
    void flushGitHubApiMeter().catch(() => undefined);
  }, delay);
  flushTimer.unref?.();
}

export async function flushGitHubApiMeter(db: IDatabase = getDatabase()): Promise<void> {
  while (flushInFlight) await flushInFlight.catch(() => undefined);
  if (usage.size === 0 && poolState.size === 0) return;
  const operation = flushBatch(db);
  flushInFlight = operation;
  try {
    await operation;
  } finally {
    if (flushInFlight === operation) flushInFlight = null;
  }
}

async function flushBatch(db: IDatabase): Promise<void> {
  if (flushTimer) clearTimeout(flushTimer);
  flushTimer = null;
  const usageRows = [...usage.values()];
  const stateRows = [...poolState.values()];
  usage.clear();
  poolState.clear();
  // One line per flush: which endpoints spent the calls since the last flush (bdc-xo#5449).
  const callSites = takeGitHubCallSiteSummary();
  if (callSiteLogEnabled && callSites.total > 0) log.info(callSites, 'github_call_sites');
  const maxLimit = db.dialect === 'postgres' ? 'GREATEST' : 'MAX';
  try {
    await db.withTransaction(async query => {
      for (const row of usageRows) {
        await query(
          `INSERT INTO github_api_usage (hour_bucket, service, pool_id, resource, calls, rate_limited, permission_fallbacks)
           VALUES ($1, $2, $3, $4, $5, $6, $7)
           ON CONFLICT (hour_bucket, service, pool_id, resource) DO UPDATE SET
             calls = github_api_usage.calls + excluded.calls,
             rate_limited = github_api_usage.rate_limited + excluded.rate_limited,
             permission_fallbacks = github_api_usage.permission_fallbacks + excluded.permission_fallbacks`,
          [
            row.hourBucket,
            row.service,
            row.poolId,
            row.resource,
            row.calls,
            row.rateLimited,
            row.permissionFallbacks,
          ]
        );
      }
      for (const row of stateRows) {
        await query(
          `INSERT INTO github_api_pool_state (pool_id, resource, "limit", remaining, reset_at, observed_at)
           VALUES ($1, $2, $3, $4, $5, $6)
           ON CONFLICT (pool_id, resource) DO UPDATE SET
             "limit" = CASE
               WHEN excluded.resource = 'core' AND excluded.reset_at = github_api_pool_state.reset_at
               THEN COALESCE(
                 ${maxLimit}(excluded."limit", github_api_pool_state."limit"),
                 excluded."limit", github_api_pool_state."limit"
               )
               ELSE excluded."limit"
             END,
             remaining = CASE
               WHEN excluded.resource = 'core' AND excluded.reset_at = github_api_pool_state.reset_at
                 AND github_api_pool_state.remaining IS NOT NULL
                 AND (excluded.remaining IS NULL OR github_api_pool_state.remaining < excluded.remaining)
               THEN github_api_pool_state.remaining
               ELSE excluded.remaining
             END,
             reset_at = excluded.reset_at,
             observed_at = CASE
               WHEN excluded.resource = 'core' AND excluded.reset_at = github_api_pool_state.reset_at
                 AND github_api_pool_state.observed_at > excluded.observed_at
               THEN github_api_pool_state.observed_at
               ELSE excluded.observed_at
             END
           WHERE
             ((excluded.resource <> 'core' OR github_api_pool_state.reset_at IS NULL)
               AND github_api_pool_state.observed_at <= excluded.observed_at)
             OR (excluded.resource = 'core' AND excluded.reset_at >= github_api_pool_state.reset_at)`,
          [
            row.poolId,
            row.resource,
            row.limit ?? null,
            row.remaining ?? null,
            row.reset ? new Date(row.reset * 1000).toISOString() : null,
            new Date(row.observedAt ?? Date.now()).toISOString(),
          ]
        );
      }
    });
    lastFlushAt = Date.now();
  } catch (error) {
    for (const row of usageRows) {
      const key = [row.hourBucket, row.service, row.poolId, row.resource].join('|');
      const current = usage.get(key);
      if (current) {
        current.calls += row.calls;
        current.rateLimited += row.rateLimited;
        current.permissionFallbacks += row.permissionFallbacks;
      } else usage.set(key, row);
    }
    for (const row of stateRows) {
      const key = `${row.poolId}|${row.resource}`;
      if ((poolState.get(key)?.observedAt ?? 0) <= (row.observedAt ?? 0)) poolState.set(key, row);
    }
    throw error;
  }
}

export function resetGitHubApiMeterForTests(): void {
  usage.clear();
  sites.clear();
  sitesIntervalStartedAt = Date.now();
  callSiteLogEnabled = false;
  poolState.clear();
  latestCore.clear();
  backoff.clear();
  if (flushTimer) clearTimeout(flushTimer);
  flushTimer = null;
  lastFlushAt = 0;
}
