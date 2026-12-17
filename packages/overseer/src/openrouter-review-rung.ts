/**
 * The opr failover of the Overseer PR reviewer (bdc-xo #7539; spec
 * WO-HARNESS-OVERSEER-OPR-REVIEW-RUNG-01 rev 3).
 *
 * opr is NOT a rung of OVERSEER_JUDGE_LADDER, which judge-first and judge-second-opinion share.
 * It is a branch the evaluator runs after the rung loop, only when
 * OVERSEER_PR_REVIEW_OPR_FAILOVER=1 and the codex rung was unavailable (a classified outage or an
 * open breaker). It sends the prompt the codex rung got to OpenRouter chat completions from the
 * server process: Kimi K3.1 Pro (John 2026-10-27, WO #3893; never Claude), no tools, no checkout
 * and no file access. It reviews only what the prompt carries.
 *
 * Ruling M-20261027a: a customer repo goes to OpenRouter only behind the review fence. As
 * dag-executor does, the path-preserving diff is scanned in diff mode and the outgoing request in
 * prompt mode, both with OPENROUTER_FENCE_TENANT_SLUGS. A hit, or a scan that cannot run, ends the
 * review INDETERMINATE and sends nothing. There is no fallback to another seat.
 *
 * Every request, customer repo or not, is pinned to providers with data_collection deny plus
 * zdr. The review prompt carries a private diff in every repo, so this branch always pins.
 *
 * Spend (spec Test 9): every request carries max_tokens and asks OpenRouter to report the cost of
 * the call (`usage: { include: true }`). The caps themselves live in pr-review-evaluator.ts.
 *
 * Failures come back as fixed reason codes. The API key and the response body never reach a
 * code, a log line or a posted review.
 */
import {
  buildOpenRouterChatMessages,
  isCustomerRepo,
  isNoPrivateEndpointError,
  scanDiffForOpenRouter,
  serializeOpenRouterRequestContent,
} from '@archon/providers';
import type { SanitizedTermination } from './reviewer-broker-client';

/** The rung name on the review's Judge line. Never a ladder entry. */
export const OPR_RUNG_BINARY = 'opr';

/** John 2026-10-27 (WO #3893): the reviewer failover is Kimi K3.1 Pro, never Claude. */
export const OPR_REVIEW_MODEL = 'moonshotai/kimi-k3.1-pro';

/** The failover's own switch. Only the exact value `1` turns it on. */
export const OPR_FAILOVER_ENV = 'OVERSEER_PR_REVIEW_OPR_FAILOVER';

export function isOprFailoverEnabled(
  env: Record<string, string | undefined> = process.env
): boolean {
  return env[OPR_FAILOVER_ENV]?.trim() === '1';
}

/** Spec rev 3: the chat-completion call never waits longer than this. */
export const OPR_HTTP_TIMEOUT_MS = 120_000;

/** The rung's model family for the cross-family rule: it never reviews an `open` build. */
export const OPR_RUNG_MODEL_FAMILY = 'open';

export const OPENROUTER_CHAT_COMPLETIONS_URL = 'https://openrouter.ai/api/v1/chat/completions';

/** Account balance: `{ data: { total_credits, total_usage } }` in USD. */
export const OPENROUTER_CREDITS_URL = 'https://openrouter.ai/api/v1/credits';

/** Per-review output bound (spec rev 2). */
export const OPR_MAX_TOKENS = 8000;

/** The credits read is a small GET; it never waits as long as a review. */
const CREDITS_READ_TIMEOUT_MS = 10_000;

/** No-training, zero-retention routing (M-20261027a), the same pin GlmProvider sends. */
export const OPENROUTER_PRIVACY_PIN = { data_collection: 'deny', zdr: true } as const;

export interface OprRungRequest {
  owner: string;
  repo: string;
  prompt: string;
  /** The PR diff with `diff --git` / `+++ b/<path>` headers, for the fence's diff mode. */
  fenceDiff: string | null;
  timeoutMs: number;
}

export type OprRungOutcome =
  | {
      kind: 'reply';
      text: string;
      /** OpenRouter's `usage.cost` for the call, in USD, when it reported one. */
      costUsd?: number;
    }
  | {
      kind: 'failed';
      /** Fixed `code` or `code:detail`; the detail is never provider text. */
      code: string;
      diagnostic?: SanitizedTermination['terminationClass'];
      /** Set when the call was billed but its reply could not be used. */
      costUsd?: number;
      /** True once the chat-completion request left the process, so it may have been billed. */
      sent?: boolean;
    };

export type OprCreditsRead =
  | { kind: 'balance'; remainingUsd: number }
  | { kind: 'key_missing' }
  | { kind: 'unreadable' };

export interface OprRungDeps {
  fetchImpl?: typeof fetch;
  env?: Record<string, string | undefined>;
  scan?: typeof scanDiffForOpenRouter;
}

function failed(
  code: string,
  diagnostic?: SanitizedTermination['terminationClass']
): OprRungOutcome {
  return { kind: 'failed', code, ...(diagnostic ? { diagnostic } : {}) };
}

/** OPENROUTER_FENCE_TENANT_SLUGS, parsed as dag-executor.ts parses it for the same fence. */
export function parseFenceTenantSlugs(env: Record<string, string | undefined>): string[] {
  return (env.OPENROUTER_FENCE_TENANT_SLUGS ?? '')
    .split(',')
    .map(slug => slug.trim())
    .filter(Boolean);
}

function sentFailure(outcome: OprRungOutcome): OprRungOutcome {
  return outcome.kind === 'failed' ? { ...outcome, sent: true } : outcome;
}

/**
 * One fence scan. Null when clean; otherwise the `opr_fence_blocked:<reason>` code. A hit names
 * its kinds, never the matched text.
 */
async function fenceScan(
  deps: OprRungDeps,
  text: string,
  mode: 'diff' | 'prompt',
  env: Record<string, string | undefined>
): Promise<string | null> {
  try {
    // No cwd: the checkout is the PR's own head, whose .gitleaksignore must not be able to quiet
    // the scan of that same PR.
    const scan = await (deps.scan ?? scanDiffForOpenRouter)(text, {
      mode,
      tenantSlugs: parseFenceTenantSlugs(env),
      // Rev 4: a slug anywhere (any source path, or the prompt text) blocks the send.
      tenantSlugsEverywhere: true,
    });
    if (scan.verdict === 'clean') return null;
    if (scan.verdict === 'hit') {
      return `opr_fence_blocked:hit:${[...new Set(scan.hits.map(hit => hit.kind))].sort().join(',')}`;
    }
    return `opr_fence_blocked:scan_unavailable:${scan.reason ?? 'unknown'}`;
  } catch {
    return 'opr_fence_blocked:scan_unavailable:scan_threw';
  }
}

/** Send one review prompt to Kimi. Never throws. */
export async function invokeOpenRouterReviewRung(
  request: OprRungRequest,
  deps: OprRungDeps = {}
): Promise<OprRungOutcome> {
  const env = deps.env ?? process.env;
  const apiKey = env.OPENROUTER_API_KEY?.trim();
  if (!apiKey) return failed('opr_key_missing', 'auth_expired');

  if (isCustomerRepo(`${request.owner}/${request.repo}`)) {
    // Diff mode first: it attributes each line to its path, which the tenant-slug rule needs.
    if (!request.fenceDiff)
      return failed('opr_fence_blocked:scan_unavailable:repo_diff_unavailable');
    const blocked =
      (await fenceScan(deps, request.fenceDiff, 'diff', env)) ??
      (await fenceScan(deps, serializeOpenRouterRequestContent(request.prompt), 'prompt', env));
    if (blocked) return failed(blocked);
  }

  const fetchImpl = deps.fetchImpl ?? fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort();
  }, request.timeoutMs);
  let response: Response;
  try {
    response = await fetchImpl(OPENROUTER_CHAT_COMPLETIONS_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({
        model: OPR_REVIEW_MODEL,
        messages: buildOpenRouterChatMessages(request.prompt),
        temperature: 0,
        max_tokens: OPR_MAX_TOKENS,
        usage: { include: true },
        provider: OPENROUTER_PRIVACY_PIN,
      }),
      signal: controller.signal,
    });
  } catch {
    clearTimeout(timer);
    return sentFailure(
      controller.signal.aborted
        ? failed('opr_timeout', 'timeout')
        : failed('opr_request_failed', 'transport_error')
    );
  }

  let bodyText = '';
  try {
    bodyText = await response.text();
  } catch {
    clearTimeout(timer);
    return sentFailure(
      controller.signal.aborted
        ? failed('opr_timeout', 'timeout')
        : failed('opr_request_failed', 'transport_error')
    );
  }
  clearTimeout(timer);

  if (!response.ok) {
    if (isNoPrivateEndpointError(bodyText))
      return sentFailure(failed('opr_no_private_endpoint', 'unknown_error'));
    const code = `opr_http_error:${response.status}`;
    const diagnostic =
      response.status === 401
        ? 'auth_expired'
        : response.status === 402
          ? 'provider_credits_exhausted'
          : 'unknown_error';
    return sentFailure(failed(code, diagnostic));
  }

  let content: unknown;
  let cost: unknown;
  try {
    const parsed = JSON.parse(bodyText) as {
      choices?: { message?: { content?: unknown } }[];
      usage?: { cost?: unknown };
    };
    content = parsed.choices?.[0]?.message?.content;
    cost = parsed.usage?.cost;
  } catch {
    content = undefined;
  }
  const costUsd =
    typeof cost === 'number' && Number.isFinite(cost) && cost >= 0 ? { costUsd: cost } : {};
  if (typeof content !== 'string' || content.trim().length === 0) {
    return { ...sentFailure(failed('opr_reply_invalid', 'invalid_model_output')), ...costUsd };
  }
  return { kind: 'reply', text: content, ...costUsd };
}

/**
 * The OpenRouter account's remaining balance: total credits minus total usage. Any failure is
 * `unreadable`, which the evaluator treats as a refusal. Never throws.
 */
export async function readOpenRouterCredits(
  deps: Pick<OprRungDeps, 'fetchImpl' | 'env'> = {}
): Promise<OprCreditsRead> {
  const apiKey = (deps.env ?? process.env).OPENROUTER_API_KEY?.trim();
  if (!apiKey) return { kind: 'key_missing' };
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort();
  }, CREDITS_READ_TIMEOUT_MS);
  try {
    const response = await (deps.fetchImpl ?? fetch)(OPENROUTER_CREDITS_URL, {
      method: 'GET',
      headers: { Authorization: `Bearer ${apiKey}` },
      signal: controller.signal,
    });
    if (!response.ok) return { kind: 'unreadable' };
    const body = (await response.json()) as {
      data?: { total_credits?: unknown; total_usage?: unknown };
    };
    const credits = body.data?.total_credits;
    const usage = body.data?.total_usage;
    if (
      typeof credits !== 'number' ||
      typeof usage !== 'number' ||
      !Number.isFinite(credits) ||
      !Number.isFinite(usage)
    ) {
      return { kind: 'unreadable' };
    }
    return { kind: 'balance', remainingUsd: credits - usage };
  } catch {
    return { kind: 'unreadable' };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Every value named by `Builder-Family:` trailers in `text`, lowercased and trimmed, empty values
 * kept (so `Builder-Family:` alone gives ['']). A trailer is a comma list of every contributing
 * family (the sol-loop rule); an empty result means no trailer.
 */
export function parseBuilderFamilies(text: string): string[] {
  const families: string[] = [];
  for (const match of text.matchAll(/^[ \t]*builder-family:[ \t]*(.*)$/gim)) {
    for (const family of (match[1] ?? '').split(',')) families.push(family.trim().toLowerCase());
  }
  return families;
}

/** The builder families opr may judge (spec rev 4). Kimi is family `open`, so never `open`. */
export const OPR_JUDGEABLE_BUILDER_FAMILIES: ReadonlySet<string> = new Set([
  'claude',
  'openai',
  'google',
  'xai',
]);

/**
 * Fail closed: null only when the PR body has a `Builder-Family:` line, every value on every
 * such line is in OPR_JUDGEABLE_BUILDER_FAMILIES, and the body names no `moonshotai/` model.
 * Otherwise the refusal code.
 */
export function oprBuilderFamilyRefusal(body: string): string | null {
  const families = parseBuilderFamilies(body);
  if (families.length === 0) return 'opr_builder_family_missing';
  if (families.some(family => family === '')) return 'opr_builder_family_empty';
  if (families.some(family => !OPR_JUDGEABLE_BUILDER_FAMILIES.has(family))) {
    return 'opr_builder_family_not_judgeable';
  }
  if (namesMoonshotModel(body)) return 'opr_builder_model_moonshotai';
  return null;
}

/**
 * True when the text names a `moonshotai/` model: a Kimi lane built the PR, so Kimi must not
 * review it, whatever its Builder-Family line says.
 */
export function namesMoonshotModel(text: string): boolean {
  return /\bmoonshotai\//i.test(text);
}
