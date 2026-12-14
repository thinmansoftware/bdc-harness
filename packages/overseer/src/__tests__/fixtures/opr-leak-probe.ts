/**
 * Child-process probe for the opr failover's no-leak test (bdc-xo #7539, spec Test 7). The parent
 * test runs this file with OPENROUTER_API_KEY set to a fixture string and LOG_LEVEL=trace, then
 * scans everything it wrote, logs included, for that string. Each scenario runs the real
 * evaluator and the real OpenRouter request code against a fetch double; nothing leaves the
 * process.
 */
import { evaluatePullRequest, type PrReviewDeps } from '../../pr-review-evaluator';
import { classifyBrokerTermination } from '../../reviewer-broker-client';
import {
  OPENROUTER_CREDITS_URL,
  invokeOpenRouterReviewRung,
  readOpenRouterCredits,
} from '../../openrouter-review-rung';

const HEAD = 'a'.repeat(40);
const key = process.env.OPENROUTER_API_KEY ?? '';

interface Scenario {
  name: string;
  env: Record<string, string | undefined>;
  chat: () => Response;
}

const scenarios: Scenario[] = [
  { name: 'no_key', env: {}, chat: () => new Response('{}', { status: 200 }) },
  {
    name: 'http_500',
    env: { OPENROUTER_API_KEY: key },
    chat: () => new Response(`upstream echoed Authorization: Bearer ${key}`, { status: 500 }),
  },
  {
    name: 'no_json',
    env: { OPENROUTER_API_KEY: key },
    chat: () =>
      new Response(
        JSON.stringify({ choices: [{ message: { content: `I think it is fine. ${key}` } }] }),
        { status: 200 }
      ),
  },
];

/** A broker-observed codex exit whose model left the account's catalog. */
function catalogLost(): Awaited<ReturnType<PrReviewDeps['invokeModel']>> {
  const id = crypto.randomUUID();
  const stderr = 'error: model_not_in_accessible_catalog';
  const diagnostic = classifyBrokerTermination(
    {
      id,
      ok: false,
      exitCode: 1,
      stdout: '',
      stderr,
      uid: 1002,
      timedOut: false,
      outputTruncated: false,
    },
    id
  );
  return { exitCode: 1, stdout: '', stderr, timedOut: false, diagnostic };
}

const results: Record<string, unknown> = {};
for (const scenario of scenarios) {
  const fetchImpl = (async (url: string) =>
    url === OPENROUTER_CREDITS_URL
      ? new Response(JSON.stringify({ data: { total_credits: 10, total_usage: 1 } }))
      : scenario.chat()) as unknown as typeof fetch;
  const deps: PrReviewDeps = {
    reviewer: { provider: 'cli', model: 'codex' },
    fetchEvidence: async () => ({
      diff: '+ const safe = true;',
      pullRequestBody: 'Builder-Family: claude',
      checks: [{ name: 'test', status: 'completed', conclusion: 'success' }],
    }),
    fetchAcceptanceCriteria: async () => null,
    invokeModel: async () => catalogLost(),
    executionContext: {
      kind: 'pr-review',
      cwd: '/synthetic/checkout',
      expectedHeadSha: HEAD,
      nativePolicy: 'codex_bubblewrap',
    },
    ladder: ['codex'],
    oprFailover: true,
    readOpenRouterCredits: () => readOpenRouterCredits({ env: scenario.env, fetchImpl }),
    invokeOpenRouterReview: request =>
      invokeOpenRouterReviewRung(request, { env: scenario.env, fetchImpl }),
  };
  try {
    results[scenario.name] = await evaluatePullRequest(
      { owner: 'thinmansoftware', repo: 'bdc-harness', pr_number: 7, head_sha: HEAD },
      deps
    );
  } catch (error) {
    results[scenario.name] = { threw: error instanceof Error ? error.message : 'unknown' };
  }
}
process.stdout.write(`OPR_PROBE_RESULTS ${JSON.stringify(results)}\n`);
