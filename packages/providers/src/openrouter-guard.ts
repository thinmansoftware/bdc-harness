/**
 * Permanent refusal of xAI models on OpenRouter-backed providers.
 *
 * John, 2026-09-23: Grok is reached only via provider cursor (grok-4.7-high).
 * OpenRouter carries open models. This module reads no environment variable
 * and has no bypass. It does not import the registry: that import cycle split
 * the registry module in two, so alias checks and registration disagreed.
 */
export const OPENROUTER_XAI_REFUSED_CODE = 'openrouter_xai_refused';

export const OPENROUTER_XAI_REFUSED_REASON = 'Grok is reached via provider cursor (grok-4.7-high)';

/**
 * Tool-loop client plus the text-only OpenRouter seats.
 * `grok` is the deprecated alias. It is listed here so a refusal still
 * fires when the registry alias resolver has not been wired yet.
 */
export const OPENROUTER_BACKED_PROVIDER_IDS: readonly string[] = [
  'openrouter',
  'grok',
  'opr',
  'opr-zero',
  'glm',
];

const XAI_MODEL = /(^|\/)x-ai\//i;
const BARE_GROK_MODEL = /^grok[-.]/i;

/** Fail closed for the legacy id even before registration wires the registry resolver. */
function defaultResolveProviderId(id: string): string {
  return id === 'grok' ? 'openrouter' : id;
}

let resolveProviderId: (id: string) => string = defaultResolveProviderId;

/** Wired from provider registration so `grok` resolves to `openrouter`. */
export function setOpenRouterProviderIdResolver(resolve: (id: string) => string): void {
  resolveProviderId = resolve;
}

/**
 * Returns the refusal string when `provider` (after alias resolution) is an
 * OpenRouter-backed seat and `model` is an xAI or bare `grok-*` id.
 * Returns null when the provider is not OpenRouter-backed or the model is empty.
 */
export function getOpenRouterXaiRefusal(
  provider: string | undefined,
  model: string | undefined
): string | null {
  if (!provider || !model || model.trim().length === 0) return null;
  const resolved = resolveProviderId(provider);
  if (!OPENROUTER_BACKED_PROVIDER_IDS.includes(resolved)) return null;
  const normalized = model.trim().toLowerCase();
  if (!XAI_MODEL.test(normalized) && !BARE_GROK_MODEL.test(normalized)) return null;
  return `${OPENROUTER_XAI_REFUSED_CODE}: ${OPENROUTER_XAI_REFUSED_REASON}`;
}

export const OPENROUTER_MINIMAX_REFUSED_CODE = 'openrouter_minimax_refused';

export const OPENROUTER_PROVIDER_IGNORE = [
  'minimax',
  'novita',
  'streamlake',
  'atlas-cloud',
] as const;

const MINIMAX_MODEL = /(^|[/~])minimax\//;

export function getOpenRouterMinimaxRefusal(model: string, requestModel = model): string | null {
  const normalized = model.trim().toLowerCase();
  if (!MINIMAX_MODEL.test(normalized) && normalized !== 'openrouter/auto') return null;
  return `${OPENROUTER_MINIMAX_REFUSED_CODE}: Model "${requestModel}" is denied by harness security policy.`;
}
