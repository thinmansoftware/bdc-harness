# Overseer PR reviewer: the `opr` failover

Work order WO-HARNESS-OVERSEER-OPR-REVIEW-RUNG-01 rev 5 (bdc-xo #7539, design in bdc-xo #4108 comment 7707201986). Code: `packages/overseer/src/openrouter-review-rung.ts` and the failover branch after the rung loop of `evaluatePullRequest` in `packages/overseer/src/pr-review-evaluator.ts`.

## What it does

When the codex rung of the PR reviewer is unavailable, the opr failover sends the same review prompt to OpenRouter chat completions from the server process. The model is Kimi K3.1 Pro (`moonshotai/kimi-k3.1-pro`, a constant) and is never Claude. The call has no tools, no checkout and no file access, so it reviews only what the prompt carries. HTTP timeout: 120 s.

opr is not a rung of `OVERSEER_JUDGE_LADDER`. That variable is shared with the terminal-run judge (`judge-first.ts`) and the merge second-opinion judge (`judge-second-opinion.ts`), and this change leaves it alone. The failover has its own switch, `OVERSEER_PR_REVIEW_OPR_FAILOVER`, and runs only when it is exactly `1`.

**When it engages.** Only when codex is unavailable:

- codex exited non-zero with a classified outage: `auth_expired`, `usage_limit`, `usage_limit_until`, `provider_credits_exhausted`, or `codex_model_not_in_plan` (codex printed `model_not_in_accessible_catalog` or `model_not_found`); or
- the codex breaker is open (a codex outage recorded within its window), so codex is refused without being started.

It never engages on an unclassified non-zero exit, `invalid_broker_result`, a timeout, unparseable codex output, a sandbox integrity failure or a thrown error. Those keep today's result. It never runs when codex returned a verdict.

**The breaker does not park heads while the switch is on.** With `OVERSEER_PR_REVIEW_OPR_FAILOVER=1`, ingest (`pr-review-ingest.ts`) and the unreviewed-head reconcile pass (`unreviewed-head-reconcile.ts`) queue a new head even when every PR-review rung is out, so the evaluator refuses codex and opr judges at once. Ingest logs `overseer.pr_review.judge_ladder_exhausted_queued_for_opr` for each such head. With the switch off, both park as before, and `recoverParkedJudgeHeads` re-enqueues the parked heads when the window ends.

Note: the `codex_model_not_in_plan` class applies with the switch off too. A codex `model_not_found` or `model_not_in_accessible_catalog` exit now reads `codex_model_not_in_plan` instead of `model_exit_nonzero:codex`, and it records a codex outage, so with the switch off the breaker parks new heads for its one-hour window, as it already does for the other outages. The name is kept apart from the evaluator's default reason `model_unavailable` (no rung configured), which is unchanged.

**Guards, in order. Any refusal posts a COMMENT and parks the head (below).**

- **Cross-family, failing closed.** opr is model family `open` (Kimi). It runs only when the PR body has a `Builder-Family:` line, every value on every such line is one of `claude`, `openai`, `google`, `xai`, and the body names no `moonshotai/` model (the Kimi lanes). Refusals: `opr_builder_family_missing` (no line), `opr_builder_family_empty` (an empty value, such as `Builder-Family:` alone or a trailing comma), `opr_builder_family_not_judgeable` (any other value, `open` included), `opr_builder_model_moonshotai`.
- **Spend cap, failing closed.** Every request carries `max_tokens: 8000` and `usage: {include: true}`. A refusal is `opr_spend_cap:<cap>` and makes no chat-completion call.

| Cap | Setting | Default |
|---|---|---|
| `prompt_chars` | `OVERSEER_OPR_MAX_PROMPT_CHARS` | 400000 |
| `usd_per_day` (in-memory sum of `usage.cost` per UTC day; reset on restart) | `OVERSEER_OPR_MAX_USD_PER_DAY` | 1.00 |
| what a sent request with no reported cost counts as | `OVERSEER_OPR_MAX_USD_PER_REVIEW` | 0.25 |
| `min_balance` (`GET https://openrouter.ai/api/v1/credits`, same key: total_credits minus total_usage, read before each send) | `OVERSEER_OPR_MIN_BALANCE_USD` | 0.50 |
| `credits_unreadable` (the credits read failed) | none | none |

  A blank, negative or non-numeric setting means the default, never "no cap". The balance floor is what bounds spend across restarts.
- **Customer-repo fence (M-20261027a).** For a repo in `CUSTOMER_REPOS` (`packages/providers/src/openrouter-review-fence.ts`: lspro-react, shopops, shopops-storefront, shopops-v2), the path-preserving PR diff is scanned in diff mode and the outgoing request in prompt mode, both with `OPENROUTER_FENCE_TENANT_SLUGS` (comma list, as `dag-executor.ts` parses it) and the `gitleaks` binary. opr passes the opr-only scanner option `tenantSlugsEverywhere`, so a tenant slug blocks the send in any diff path and in the prompt text, not only in fixture or seed paths. The match ignores case and is not whole-token: `MUTANT-MARKET` and `xmutant-marketplace` both hit the slug `mutant-market`. The Cauldron node failover keeps the fixture-path, case-sensitive rule. A hit, a scan that cannot run, or unset slugs is `opr_fence_blocked:<reason>` and sends nothing.
- **Privacy pin.** Every request, customer repo or not, carries `provider: {data_collection: "deny", zdr: true}`.
- **Other failures:** `opr_key_missing`, `opr_http_error:<status>`, `opr_no_private_endpoint`, `opr_timeout`, `opr_request_failed`, `opr_reply_invalid`. Neither the API key nor the response body reaches a reason code, a log line or a review.

**A refusal posts a COMMENT and parks the head.** One COMMENT on the exact head says `Codex was unavailable and the opr failover refused: <code>.` It is never REQUEST_CHANGES and never an approval. The work item ends `review_incomplete` (terminal) with receipt reason `indeterminate:opr_refused:<code>`, and keeps no summary, so the COMMENT cannot authorize a same-head recheck. If the COMMENT cannot be posted the item ends `submission_failed`. A new push re-enqueues the PR. Re-enqueue without a push is bdc-xo #7534.

**An opr APPROVE does not count as an approval yet.** An opr verdict never carries codex's `codex_bubblewrap` execution proof, so with the native review path an opr APPROVE posts a COMMENT (`execution_proof_store_unavailable`) and records no approval. Counting it, for a chair merge made by hand only and only on shopops-v2 `staging` or shopops `staging`, waits on the spec's Contract Amendment, which the clearers have not cleared. Under that amendment the Merge Manager never merges on an opr approval. Where an approval is recorded (the non-native path), the record names the opr model (`opr:moonshotai/kimi-k3.1-pro`), not codex.

**The Judge line.** Every review body carries one line built by code, never from the model's text: `Judge: codex / gpt-6.1-sol`, `Judge: opr / moonshotai/kimi-k3.1-pro (Codex unavailable: <outage class or breaker_open>)`, or `Judge: none (no rung returned a verdict)`. A `Judge:` line inside the model's text is rewritten to `Reviewer note:`. A prior review whose Judge line names opr is never used to narrow the next review to changed lines.

## Enable (a later operator step, not part of the merge)

Enable by setting `OVERSEER_PR_REVIEW_OPR_FAILOVER=1` on an XO-approved rebuild of `archon-app-1`, after this change has merged through the normal review gate.

1. Confirm the container has `OPENROUTER_API_KEY`, `OPENROUTER_FENCE_TENANT_SLUGS` and `gitleaks` on `PATH`. Without the slugs or gitleaks, every customer-repo opr review ends `opr_fence_blocked`. Because slugs now match in prompt text too, ignoring case and inside longer words, a slug that is also an ordinary word or part of one in review prompts would block every customer-repo opr review; check the slug list for that.
2. Set `OVERSEER_PR_REVIEW_OPR_FAILOVER=1` in the container environment for the rebuild. Leave `OVERSEER_JUDGE_LADDER` as it is.
3. Check the running code and setting (spec Stop 5): `docker exec archon-app-1 grep -c OVERSEER_PR_REVIEW_OPR_FAILOVER /app/packages/overseer/src/openrouter-review-rung.ts` prints at least 1, and `docker exec archon-app-1 printenv OVERSEER_PR_REVIEW_OPR_FAILOVER` prints `1`.
4. Announce the change on bdc-xo #1315. Record one review that carries `Judge: opr` on bdc-xo #7539, with its URL.

## Roll back

Roll back by unsetting `OVERSEER_PR_REVIEW_OPR_FAILOVER` (or setting it to anything other than `1`) and rebuilding. Reviews then end as they did before this change, and the breaker parks heads again at ingest and reconcile. The `codex_model_not_in_plan` class stays (it is not behind the switch).
