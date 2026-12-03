import { createHash } from 'node:crypto';

const MAX_ENTRIES = 1024;
const MAX_BYTES = 24 * 1024 * 1024;
const MAX_RESPONSE_BYTES = 512 * 1024;
const MAX_PULL_LIST_BYTES = 4 * 1024 * 1024;
// Carries the original status through Octokit's conversion of Response to a POJO.
export const GITHUB_NETWORK_STATUS_HEADER = 'x-archon-github-network-status';
const POLLED_REPO_ROUTE =
  /^\/repos\/[^/]+\/[^/]+\/(?:pulls(?:\/\d+(?:\/reviews|\/files)?)?|issues(?:\/\d+(?:\/comments)?)?|commits\/[^/]+\/(?:check-runs|statuses|status))$/;
const POLLED_ISSUE_COMMENTS = /^\/repositories\/\d+\/issues\/\d+\/comments$/;
const PULL_LIST_ROUTE = /^\/repos\/[^/]+\/[^/]+\/pulls$/;

interface ValidatedPage {
  etag: string;
  headers: Headers;
  body: Uint8Array<ArrayBuffer>;
}

function cacheable(headers: Headers): boolean {
  return (
    !/(?:^|,)\s*no-store\s*(?:,|$)/i.test(headers.get('cache-control') ?? '') &&
    !headers
      .get('vary')
      ?.split(',')
      .some(value => value.trim() === '*') &&
    !headers.has('set-cookie')
  );
}

async function readBoundedPage(
  response: Response,
  maxBytes: number
): Promise<Uint8Array<ArrayBuffer> | null> {
  if (Number(response.headers.get('content-length')) > maxBytes) return null;
  const reader = response.clone().body?.getReader();
  if (!reader) return null;
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        // The other branch of the stream still belongs to the caller.
        void reader.cancel().catch(() => undefined);
        return null;
      }
      chunks.push(value);
    }
  } catch {
    return null;
  } finally {
    reader.releaseLock();
  }
  const body = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
}

/**
 * GitHub validates each reuse of an authenticated JSON page. Scope the cache
 * to the full URL and request headers, including the credential, by digest.
 * A request error or a missing validator never yields cached evidence.
 */
export function createGitHubConditionalFetch(fetchImpl: typeof fetch): typeof fetch {
  const pages = new Map<string, ValidatedPage>();
  let bytes = 0;
  const remove = (key: string): void => {
    bytes -= pages.get(key)?.body.byteLength ?? 0;
    pages.delete(key);
  };

  return (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    if (input instanceof Request || (init?.method ?? 'GET').toUpperCase() !== 'GET') {
      return fetchImpl(input, init);
    }
    const url = new URL(input);
    const headers = new Headers(init?.headers);
    if (
      url.origin !== 'https://api.github.com' ||
      !headers.has('authorization') ||
      ['if-none-match', 'if-modified-since', 'if-match', 'if-unmodified-since', 'range'].some(
        name => headers.has(name)
      ) ||
      !cacheable(headers) ||
      !(POLLED_REPO_ROUTE.test(url.pathname) || POLLED_ISSUE_COMMENTS.test(url.pathname))
    ) {
      return fetchImpl(input, init);
    }

    const key = createHash('sha256')
      .update(JSON.stringify([url.href, Array.from(headers.entries()).sort()]))
      .digest('hex');
    const saved = pages.get(key);
    if (saved) headers.set('if-none-match', saved.etag);
    let response = await fetchImpl(input, { ...init, headers });
    let etag = response.headers.get('etag');
    let sameOrigin = !response.url || new URL(response.url).origin === url.origin;
    if (response.status === 304 && sameOrigin && saved && (!etag || etag === saved.etag)) {
      // Take quota headers from this request only. Keep representation
      // metadata (especially Link) when the 304 does not repeat it.
      const validated = new Headers(saved.headers);
      response.headers.forEach((value, name) => {
        validated.set(name, value);
      });
      validated.delete('content-length');
      validated.delete('content-encoding');
      validated.set(GITHUB_NETWORK_STATUS_HEADER, '304');
      if (!cacheable(response.headers) && pages.get(key) === saved) remove(key);
      return new Response(saved.body.slice(), { status: 200, headers: validated });
    }

    if (pages.get(key) === saved) remove(key);
    // An unmatched 304 is not a cache hit. Callers that sent their own
    // validator returned above. Drop any saved page and re-issue this GET
    // once without if-none-match. Every unmatched 304 is retried, including
    // a bare 304 that has no saved page and no etag. A second 304 is
    // returned as-is; do not loop.
    if (response.status === 304) {
      headers.delete('if-none-match');
      response = await fetchImpl(input, { ...init, headers });
      etag = response.headers.get('etag');
      sameOrigin = !response.url || new URL(response.url).origin === url.origin;
    }
    if (
      response.status !== 200 ||
      !sameOrigin ||
      !etag ||
      !cacheable(response.headers) ||
      !response.headers.get('content-type')?.includes('json')
    ) {
      return response;
    }
    const maxBytes = PULL_LIST_ROUTE.test(url.pathname) ? MAX_PULL_LIST_BYTES : MAX_RESPONSE_BYTES;
    const body = await readBoundedPage(response, maxBytes);
    if (body && !pages.has(key)) {
      while (pages.size >= MAX_ENTRIES || bytes + body.byteLength > MAX_BYTES) {
        const oldest = pages.keys().next().value;
        if (oldest === undefined) break;
        remove(oldest);
      }
      const metadata = new Headers();
      for (const header of ['content-type', 'etag', 'link']) {
        const value = response.headers.get(header);
        if (value !== null) metadata.set(header, value);
      }
      pages.set(key, { etag, headers: metadata, body });
      bytes += body.byteLength;
    }
    return response;
  }) as typeof fetch;
}
