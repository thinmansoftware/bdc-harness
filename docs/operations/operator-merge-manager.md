# Operator-only Merge Manager

The server keeps automatic execution paused. Run-linked candidates, scheduled
bridge ticks, timed retries, replay, and hold-release deliveries do not claim
merge work. Ordinary review evidence can still be recorded. A paused replay
does not promote an existing verdict or change its queue status.

The operator endpoint is `POST /api/overseer/merge-manager/execute`. It requires
the existing private API access and authenticates the existing board principal
separately. Its JSON body selects only `repository`, `base`, `pr`, and `head`.
Neither this endpoint nor the automatic consumers issue authority.

The packaged Harness policy registry starts empty. Each reviewed version 1
entry binds one existing principal and GitHub user ID/login to one repo and base,
the separate XO recorder principal, designation and governance receipts,
expiry, the protection/rules digest, the minimum independent approvals,
trusted CI contexts and producers, and the Overseer Bot's immutable GitHub
user ID and login. The current route supports only the non-deploying
`bdc-harness/dev` and `bdc-xo/main` bases. It refuses production,
auto-promoting or unsupported bases and run-backed or automation-authored
candidates that require additional provenance gates. A configured hourly
merge ceiling also stops this route until it can share that accounting.

The separate `POST /api/overseer/merge-manager/authority` endpoint records or
revokes an exact change under the reviewed policy. It authenticates the
designated XO recorder and requires the current `x-xo-lease-id`,
`x-xo-holder-id`, `x-xo-holder-token`, and `x-xo-fencing-token`. It rechecks
the lease under the database lock when it appends the audit event. Operators
cannot record their own authority, and the endpoint cannot elect a manager.

A record action supplies the target, exact App review ID and references to
applicable readiness receipts on #4108. The authenticated XO attests those
receipts. The server resolves the policy revision and live target and governing
refs, verifies merge evidence, and supplies the issuance and expiry. A revoke
action supplies only the exact target and never calls GitHub. Both write
distinct `operator_merge_authorized` or `operator_merge_revoked` events in
the existing board audit store with subject
`operator-merge-authority:owner/repo:base:pr:full-head`. John's existing
`manual_initiation_recorded` events are separate. Evidence from candidate
files, public comment content, or labels cannot confer authority. New
authorized PRs use new durable receipts with the same installed policy.

The route checks the current branch ref separately from the PR's embedded
base SHA. It uses the union of complete classic rules, active rulesets and
accountable policy and verifies each required producer and head. The exact
review ID must qualify in the existing review store and be an unchanged
approval by the pinned Bot user. The shared merge adapter rechecks approval,
the ref/base and governing main, then requires a fresh read of the full CI
and producer union, run and specification holds, and operator authority.
Failure or changed evidence stops before the expected-head GitHub write.

Use the board audit subject namespace `operator-merge:` to reconcile the
reservation, final verification fingerprint and outcome. A durable
reservation is consumed even on refusal after reservation, a lost response,
or an unavailable outcome receipt. Do not retry it. A fresh read is needed
for reconciliation. GitHub enforces the expected head atomically at its
merge endpoint. The base ref and other GitHub evidence are final readbacks,
not atomic GitHub write preconditions.

Activation requires a separately approved policy entry, verified authority
recording, proven installed containment and applicable base decisions.
An empty registry cannot execute a merge.
