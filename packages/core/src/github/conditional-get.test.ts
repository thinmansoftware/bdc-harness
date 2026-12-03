import { describe, expect, test } from 'bun:test';
import { Octokit } from '@octokit/rest';
import { GITHUB_NETWORK_STATUS_HEADER, createGitHubConditionalFetch } from './conditional-get';

const SHA = '6fa1a62e535db9250b0afa2202bb93532fcecafe';
const CHECK_RUNS_URL = `https://api.github.com/repos/o/r/commits/${SHA}/check-runs?filter=all&per_page=100&page=1`;
const AUTH = { headers: { authorization: 'Bearer test-token' } };

const BODY_A = {
  total_count: 1,
  check_runs: [{ id: 1, name: 'Test', status: 'in_progress', conclusion: null }],
};
const BODY_B = {
  total_count: 1,
  check_runs: [{ id: 2, name: 'Test', status: 'completed', conclusion: 'success' }],
};

interface SeenRequest {
  url: string;
  ifNoneMatch: string | null;
}

function jsonPage(body: unknown, etag: string): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { etag, 'content-type': 'application/json' },
  });
}

function notModified(etag: string, url?: string): Response {
  const response = new Response(null, { status: 304, headers: { etag } });
  if (url) Object.defineProperty(response, 'url', { value: url });
  return response;
}

function scriptedFetch(pages: Response[]): {
  fetchImpl: typeof fetch;
  seen: SeenRequest[];
} {
  const seen: SeenRequest[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    seen.push({ url, ifNoneMatch: new Headers(init?.headers).get('if-none-match') });
    const next = pages.shift();
    if (!next) throw new Error('unexpected extra request');
    return next;
  }) as typeof fetch;
  return { fetchImpl, seen };
}

describe('conditional fetch never returns an unvalidated 304', () => {
  test('mismatched etag drops the saved page and retries once without if-none-match', async () => {
    const { fetchImpl, seen } = scriptedFetch([
      jsonPage(BODY_A, 'W/"a"'),
      notModified('W/"b"'),
      jsonPage(BODY_B, 'W/"b"'),
    ]);
    const wrapped = createGitHubConditionalFetch(fetchImpl);

    const first = await wrapped(CHECK_RUNS_URL, AUTH);
    const second = await wrapped(CHECK_RUNS_URL, AUTH);

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(await second.json()).toEqual(BODY_B);
    expect(seen).toHaveLength(3);
    expect(seen[1]?.ifNoneMatch).toBe('W/"a"');
    expect(seen[2]?.ifNoneMatch).toBeNull();
  });

  test('a 304 with no saved page is retried once without if-none-match', async () => {
    const { fetchImpl, seen } = scriptedFetch([notModified('W/"b"'), jsonPage(BODY_B, 'W/"b"')]);
    const wrapped = createGitHubConditionalFetch(fetchImpl);

    const result = await wrapped(CHECK_RUNS_URL, AUTH);

    expect(result.status).toBe(200);
    expect(await result.json()).toEqual(BODY_B);
    expect(seen).toHaveLength(2);
    expect(seen[0]?.ifNoneMatch).toBeNull();
    expect(seen[1]?.ifNoneMatch).toBeNull();
  });

  test('a bare 304 with no etag and no saved page is retried once', async () => {
    const { fetchImpl, seen } = scriptedFetch([
      new Response(null, { status: 304 }),
      jsonPage(BODY_B, 'W/"b"'),
    ]);
    const wrapped = createGitHubConditionalFetch(fetchImpl);

    const result = await wrapped(CHECK_RUNS_URL, AUTH);

    expect(result.status).toBe(200);
    expect(await result.json()).toEqual(BODY_B);
    expect(seen).toHaveLength(2);
    expect(seen[0]?.ifNoneMatch).toBeNull();
    expect(seen[1]?.ifNoneMatch).toBeNull();
  });

  test('a cross-origin 304 is retried once without if-none-match', async () => {
    const { fetchImpl, seen } = scriptedFetch([
      jsonPage(BODY_A, 'W/"a"'),
      notModified('W/"b"', 'https://evil.example/repos/o/r/commits/check-runs'),
      jsonPage(BODY_B, 'W/"b"'),
    ]);
    const wrapped = createGitHubConditionalFetch(fetchImpl);

    const first = await wrapped(CHECK_RUNS_URL, AUTH);
    const second = await wrapped(CHECK_RUNS_URL, AUTH);

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(await second.json()).toEqual(BODY_B);
    expect(seen).toHaveLength(3);
    expect(seen[2]?.ifNoneMatch).toBeNull();
  });
});

test('Octokit over the conditional fetch does not throw on an unmatched 304', async () => {
  const { fetchImpl } = scriptedFetch([
    jsonPage(BODY_A, 'W/"a"'),
    notModified('W/"b"'),
    jsonPage(BODY_B, 'W/"b"'),
  ]);
  const octokit = new Octokit({
    auth: 'test-token',
    request: { fetch: createGitHubConditionalFetch(fetchImpl) },
  });
  const params = {
    owner: 'o',
    repo: 'r',
    ref: SHA,
    filter: 'all' as const,
    per_page: 100,
    page: 1,
  };

  const first = await octokit.checks.listForRef(params);
  const second = await octokit.checks.listForRef(params);

  expect(first.data).toEqual(BODY_A);
  expect(second.data).toEqual(BODY_B);
});

test('a matched 304 is still served from cache', async () => {
  const { fetchImpl, seen } = scriptedFetch([jsonPage(BODY_A, 'W/"a"'), notModified('W/"a"')]);
  const wrapped = createGitHubConditionalFetch(fetchImpl);

  const first = await wrapped(CHECK_RUNS_URL, AUTH);
  const second = await wrapped(CHECK_RUNS_URL, AUTH);

  expect(first.status).toBe(200);
  expect(second.status).toBe(200);
  expect(await second.json()).toEqual(BODY_A);
  expect(second.headers.get(GITHUB_NETWORK_STATUS_HEADER)).toBe('304');
  expect(seen).toHaveLength(2);
  expect(seen[1]?.ifNoneMatch).toBe('W/"a"');
});
