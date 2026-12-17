# Phase 1 GitHub write boundary

Governing work: bdc-xo #6691, landed specification blob
`31d31c853230221ebeb185becdb03694716686c5` in #7466, squash
`9040fb97859c0393e4e703ef2c0ed3e020ba7af5`. The Blueprint coordinator remains owner.
Phase 2, automatic prior-holder backup/reclaim (#7464), owner-routing activation
(#7472), credential rotation, the canary and the rebuild remain separate.

## Launch and read contract

`laneEnv` and provider launchers remove the personal token aliases, all
`GITHUB_APP_*` mint inputs, the service selector/fallback, inherited Git config
injection and preload/askpass inputs. Git ignores global/system auth configuration;
`gh` gets a process-unique empty configuration path. Provider credentials remain
available. This also applies to descendants, retry and resume.

Fresh clones authenticate through ephemeral process configuration; authentication
is never embedded in `remote.origin.url`. Before a main-lane model starts, unsafe
checkout helpers, rewrites, headers and alternate push destinations are refused.
Legacy origin userinfo is repaired only against an admitted canonical remote.

Server reads use freshly scoped read-only installation credentials for the one
requested repository. Issuer Date, expiry, returned repository and permissions are
verified. Missing/invalid issuance or expiry, expired credentials, lifetimes over
60 minutes, wrong repositories and write permissions on a read are refused.
The generic mint cache and its estimated expiry are not used here. Frozen
spec/base/repair evidence remains the source of truth.

## Trusted publication

The existing Bash subprocess pipes mediate main-lane GitHub operations through a
server-owned dependency. A credential never crosses those pipes. Provider/model
contexts receive neither the server callback nor a writer. Non-publisher Bash
nodes cannot obtain a writer. The GitHub CLI keeps the existing metering and
permission-fallback boundary, using an explicitly scoped credential and fixed service.

Checkpoint, final, repair and recovery publications bind the server run authority,
node, canonical repository, base and target. The publisher computes HEAD itself,
scans the immutable object range in a private bare clone using trusted gitleaks,
checks live authority again, and pushes that exact SHA with an old-ref or
expect-absent lease. Ordinary non-fast-forward updates refuse. Repair checks also
require the engine checkout evidence, hash-bound frozen spec and live same-repo
OPEN PR/branch/head before issuance. Writer lifetime is checked before use.
Model hooks/config never execute with the writer. A moved candidate, stale lease,
failed scan, wrong binding or stopped run refuses publication. PR creation/body
updates require the run's published branch and head, preserving existing PR holds.

Existing issue label/comment nodes use the same boundary, bound to the exact WO
issue in bdc-xo. The completion-counter's optional cross-repo contents PUT is
refused by the boundary and retains its existing fail-soft warning; it receives no
exception allowing a target-repository writer to update bdc-xo main.

## Admission and routing

Only `bdc-feature-development` is bound. The operator's future admission file is
`/.archon/github-write-boundary.json`, outside model environment/worktrees:

```json
{"phase": 1, "build_sha": "<exact merged harness commit>"}
```

This build does not create that file or change a runtime setting. Missing,
invalid, stale, model-overridden or Phase 2 selection fails closed before launch,
retry or resume. The server verifies the bundled workflow definition and requires
owner routing OFF. A separately admitted Phase 2 must add isolation proof; this
implementation does not select it or fall back from it.

The coordinated bdc-xo companion changes only fire.ps1's default, the matching
smoke check and CLAUDE.md reference. The supervised cursor tier points to the main
lane. Other paths resolving to retired variants refuse, including already-started
runs. A variant cannot return without a separate binding WO.

## Holder refusal and notification

No-holder checkout and the June age/live-process safeguards for safe clean
no-backup reclaim remain. Dirty or divergent holders refuse with
`prior_holder_backup_required`. Multiple terminal rows refuse with
`resumed_holder_multiple_terminal_runs`, without selecting the newest row.
Both leave holder branch, registration, HEAD, index and files unchanged: no
snapshot, backup ref, release file, detach, remove or retry.

The exact refusal line remains on stdout/stderr. The handoff records every holder
run ID, receiving run, path, branch, POSIX-quoted command and execution location.
The lane never executes the operator command. The fixed deployed DB path remains;
only the extracted test core accepts RTW_RUNS_DB with RTW_TEST_HARNESS.

| Start | Card writer | Abort message | Abort monitor post |
| --- | --- | --- | --- |
| Direct, valid metadata permit | Bridge, one card | Full handoff | None; card delivery posts |
| Cascade, valid in-memory permit, no metadata permit | Existing defaultEscalate, one card | Full handoff | One, plus card-delivery post |
| Wholly permit-less direct/cascade | No card or jobs | Full handoff | One |
| Direct, present but rejected metadata permit | Denied, no card | Full handoff | None, per final Opus note |

The bridge reuses the persisted checkout event and frozen handoff. The cascade
reads trusted rawMetadata; no permit is copied into metadata or fire requests.
The watcher retains authorization/observation but suppresses its extra card only
after reading the referenced checkout event and validating agreement. Missing or
conflicting evidence fails visibly. Changed same-ID card payloads refuse.
The existing shared gate, audit behavior and denial paths remain unchanged:
permit_missing has no audit event; repeated accepted adapter attempts can be
refused by the existing execution-ID uniqueness guard. No new audit exception,
action permit, owner action, schema or transport is introduced for notification.

Routing stays OFF. Standard delivery reaches the acting-XO operator row, T3 report
and needs_human monitor. The acting XO forwards to the owning coordinator the same
turn. Isolated tests also cover ON routed/unowned/owner-without-route behavior.
Notification Dispatch rows are not owner-action rows.

The coordinator counts distinct receiving runs for these two reasons in existing
failure events/terminal metadata during the first seven Phase 1 days. More than
seven puts #7464 at the top of the Blueprint queue. The previous thirty-day
observation is at least seven blocked encounters, a lower bound; silent successful
reclaims were uncounted. No new telemetry or merge gate is added.

## Verification and exposure packet

The focused suite has exactly 13 selected phase1_ cases, no deferred backup cases
or skips. Workflows package registration and ordinary PR CI run it. CI installs
checksum-verified gitleaks 8.30.1 using the existing Dockerfile pin before the
focused/June stops. Linux proof remains required for /proc fixtures.

Local self-attested receipts and unresolved gates are recorded with the build PR.
The initial RED was a missing suite/registration (0), plus a real environment
regression that retained GITHUB_APP_RUN_NODES_ID before the scrubber fix. Do not
interpret baseline absence as thirteen executed failing cases. A local missing
scanner is a limitation, never a clean scan.

The names-only exposure packet remains bdc-xo #6691 comment 7560894579. It names
bluedevilcollectibles, GH_TOKEN/GITHUB_TOKEN and their personal aliases, the
run_nodes builder App inputs and helper/CLI routes. Inherited clone URL tokens
are treated as exposed without reading/testing values. Actual affected
repos/runs/deployed dates, current permissions and validity remain unknown until
separate operator inventory. Rotation remains separate P2 batch hygiene.

Same-UID filesystem and /proc credential reachability remains the stated Phase 1
caveat. This build makes no Phase 2 isolation or runtime-deployment claim.

## Registered feature-lane inventory

Main lane nodes (source enumeration, 67 nodes):

`preflight-github-auth`, `read-spec`, `lane-scope-check`, `claim-issue`, `checkout-repair-target`, `check-already-satisfied`, `gate-already-satisfied`, `plan`, `plan-review`, `repair-gate`, `repair-gate-fail`, `capture-run-scope`, `prep-dependencies`, `implement`, `checkpoint-push`, `assert-implement-produced-work`, `derive-run-source-scope`, `ascii-autofix`, `ascii-gate`, `format-autofix`, `resolve-test-command`, `run-stop-tests`, `classify-test-result`, `test-repair`, `run-stop-tests-final`, `tests-blocked-report`, `run-stop-greps`, `war-council-validator`, `resolve-review-base`, `capture-diff`, `diff-review`, `classify-diff-review`, `repair-round-1`, `review-round-1`, `repair-round-2`, `review-round-2`, `repair-round-3`, `review-round-3`, `checkpoint-diff-repair`, `capture-diff-final`, `overseer-repair-round-4`, `review-round-4`, `overseer-repair-round-5`, `review-round-5`, `block-classify`, `block-reclassify`, `noninteractive-salvage`, `findings-consolidate`, `pause-gate`, `apply-suggested-fix`, `apply-diff-review-final`, `classify-apply-review`, `decide-push-target`, `commit-and-push`, `open-pr-if-needed`, `build-manifest`, `overseer-idle-look`, `stamp-manifest-evidence`, `manifest-evidence-check`, `verify-manifest-assertions`, `stamp-manifest-pr`, `manifest-consistency-check`, `patch-pr-body`, `review-issue`, `blocked-issue`, `record-wo-completion-candidate`, `hold-if-findings`.

Retired variants (12; first-step guard plus server admission refusal only):

`bdc-feature-development-astra`, `bdc-feature-development-codex`, `bdc-feature-development-codex-only`, `bdc-feature-development-cursor`, `bdc-feature-development-fable`, `bdc-feature-development-fusion-cx-kimi`, `bdc-feature-development-fusion-cx-qwen`, `bdc-feature-development-grok`, `bdc-feature-development-kimi-k3`, `bdc-feature-development-zero`, `bdc-feature-development-zero-claude`, `bdc-feature-development-zero-open`.
