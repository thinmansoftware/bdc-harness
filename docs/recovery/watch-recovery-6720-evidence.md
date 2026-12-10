# WO-HARNESS-OVERSEER-WATCH-RECOVERY-01 evidence

Recorded 2026-12-10T06:14:21.674938+00:00. Self-attested by the implementation builder.

Builder-Family: openai

## Contract and design check

- Base: bdc-harness dev `14c6f0a3101a5e49c2f226d34c3e738cd926210b`.
- Merged spec: bdc-xo PR 7461, merge `a21e7f40f891ec4d5cc446f468e400ff7fb4b79e`, blob `112f3285ac790fb7eaa53229aeb03414974929a9`.
- Binding issue comments: 7568509833 (stored timestamps), 7568693845 (01f open case before refusal and the 05g real-fire call-through wrapper), 7575550933 (independent Claude clearance reserved).
- Read the live issue, source, agent behavior policy, full-send skill and pinned architecture invariants. Oracle MCP was unavailable; the merged spec records earlier Oracle consultation.
- The design check found all 35 named cases buildable with those clarifications. No fourth design stop and no further clarification was requested.
- Production changes extend the existing path only: canonical project name in the fire header; exact actor refusal; durable permit readback after concurrent issuance; live armed custody before a result; guard refusal readback distinct from uncertain dispatch. No new authority, schema, route, grant, tier, budget or clock seam.

## Test seams and boundaries

- All 15 baseline tests and their assertions remain. The added cases use the actual startup transport, watcher/handler, SQLite store, M-31 proposal/permit/receipt chain, claim fence, adapter and executor.
- External GitHub reads, remote Git operations and provider processes are stubbed at their boundaries. Local Git operations, isolated worktrees and persisted outcomes remain real.
- 04b changes exactly one recovery database-clock query after permit issuance, then immediately resumes real clock reads. No production clock injection exists.
- 01f seeds the open case before the tier-refusal action.
- 05g calls the real fire, independently reads the stored successor, then throws; the wrapper exists in the test file only.
- 04a uses a proposal that cannot issue a permit, and explicitly asserts zero authorization decisions and zero reservations; 04i additionally pins both digest refusal reasons in the recorded disposition.
- Disposable Windows fixtures use a Bun script and the mechanical evidence node for real successful execution. This avoids the unavailable WSL /bin/bash in new success fixtures. The baseline Bash fixture is preserved.

## RED receipts

Runner: Bun 1.3.13 on Windows, Git 2.47.1.windows.2; agent suppression variables cleared, NO_COLOR=1, LOG_LEVEL=error. Commands use the repository test preload and disposable database.

| Receipt | Command / removed check | Actual result |
|---|---|---|
| Pinned baseline named selection | `baseline test file at 14c6f0a3; bun test --timeout 60000 packages/server/src/watch-recovery-wiring.test.ts -t "^WATCH_RECOVERY_(01a&#124;01b&#124;01c&#124;01d&#124;01e&#124;01f) "` | exit 1: matched 0 tests (15 baseline tests skipped) |
| Wrong actor, unchanged actor guard | `bun test --timeout 60000 packages/server/src/watch-recovery-wiring.test.ts -t "^WATCH_RECOVERY_04h "` | 0 pass, 1 fail: generic recovery_target_changed instead of recovery_actor_mismatch |
| Expired permit mutation | `remove action-policy-v2.ts: if (now > validUntil) return deny(capability, permit_expired); run case 04b` | exit 1: 0 pass, 1 fail |
| Policy digest mutation | `remove the policy-digest comparison in both m31-target-v2.ts compareAndConsume and action-policy-v2.ts; run case 04i` | exit 1: policy_digest_mismatch assertion fails |
| Verifier digest mutation | `remove the verifier-digest comparison in both layers; run case 04i` | exit 1: verifier_registry_mismatch assertion fails |
| Overlapping handlers | `bun test --timeout 60000 packages/server/src/watch-recovery-wiring.test.ts -t "^WATCH_RECOVERY_05a "` | 0 pass, 1 fail: proposal_replayed handoff prevents the winning handler |
| Verified guard refusal | `bun test --timeout 60000 packages/server/src/watch-recovery-wiring.test.ts -t "^WATCH_RECOVERY_0[456][a-i] "` | 04g fails: effect_indeterminate instead of effect_failed |

All three authorized guard mutations were restored byte-for-byte in finally blocks. `git diff --exit-code -- packages/core/src/db/m31-target-v2.ts packages/overseer/src/action-policy-v2.ts` returns 0. No removed guard is part of the commit.

Earlier working-tree RED runs precede the final test additions; their exact pre-edit source hashes were not captured (UNRECORDED). Raw output hashes below preserve the actual receipts. Final GREEN source hashes are recorded separately.

| Raw RED log | SHA-256 |
|---|---|
| 6720-baseline-named-red.log | `0785722764e63fec7a848d1c09e8878fb1ee62bed907d0471be74b95b964e797` |
| 6720-04h-red.log | `99a01a535b718450a6d8527c4138574da0a9b76594bb9fe14c09f5806313b9a3` |
| 6720-red-04b-expiry.log | `4e69c2b22af1134b0e3fc403282fe050a6c590e358e8fb629d3b305c78bc4943` |
| 6720-red-04i-policy.log | `1debfe54a355da9037036edd53507516e286a646279fd2be59e48ea9b8e20e8c` |
| 6720-red-04i-verifier.log | `2971ad60f45736ad8c7976cfb06132fca658d370a6b5b42d39aed1fa573f0189` |
| 6720-05a-reason.log | `b6734fa013b5e817fa86eb3e54cd30ab6c52a5cf384c5b090bdc443fdf8f47ec` |
| 6720-rest.log | `38abf375571a916af06c5fa2c004471dffa33ce56a04eeba201c55afc7286fe3` |

## Final GREEN verification

| Stop | Actual result |
|---|---|
| 1 | PASS, exit 0; 6 named cases, 0 failures |
| 2 | PASS, exit 0; 4 named cases, 0 failures |
| 3 | PASS, exit 0; 5 named cases, 0 failures |
| 4 | PASS, exit 0; 9 named cases, 0 failures |
| 5 | PASS, exit 0; 8 named cases, 0 failures |
| 6 | PASS, exit 0; 1 server CI registration |
| 7 | NOT RUN: operator-only exercise excluded |
| 8 | PASS, exit 0; 3 named cases, 0 failures |
| 9 | PASS, exit 0; 50 whole-file tests, 0 failures |

Commands are the spec's `run_recovery_tests` and `check_recovery` helpers, run from the harness root through Git Bash with LOG_LEVEL=error. The helper clears CLAUDECODE, AGENT and REPL_ID and sets NO_COLOR=1. Stop 9 uses the spec's exact count/failure awk check.

Repository checks: bundle, bundled-skill and workflow-shadow-collision checks PASS; every package type-check plus scripts type-check PASS. The initial `bun run validate` stopped at ESLint with Node heap exhaustion (exit 134). `NODE_OPTIONS=--max-old-space-size=8192 bun run lint --max-warnings 0` then PASS (exit 0), and `bun run format:check` PASS (exit 0). The heap option was local to the check process. The aggregate all-workspace test command was not reached; normal server-package regression is recorded below.

Server package regression: **PARTIAL / exit 1**, not a clean aggregate PASS. The normal-logging prefix and all remaining invocations were exercised: 2014 passes, 3 filesystem-related failures and 10 existing skips in total. The original command stopped at the first failing invocation; the remaining 10 commands were then executed separately (9 passed; the fire-custody file failed).

- `src/dispatch/review-worker-sandbox.test.ts`: `checkout_sealed_not_group_writable and does not follow symlinks` fails at the direct `symlink` call with Windows `EPERM`. It also fails in isolation.
- `src/cascade/taskmaster-fire-custody.test.ts`: two tests fail at `smart-cauldron/src/recorder.ts:91` with Windows `EPERM` replacing a cascade record by `rename`. The 16-pass/2-fail result repeats in isolation.
- These test files, the sandbox module and the recorder are unchanged from base (verified with `git diff --exit-code 14c6f0a3 -- <paths>`). No host permission, test skip or unrelated source change was made. Linux CI verification remains required.
- An earlier quiet run inherited LOG_LEVEL=error and failed six log assertions in Taskmaster. With the override removed, the Taskmaster group passes 658/658; those six were runner-environment failures, not unresolved code failures.
- The final exact-byte whole-file run passes 50/50 (569 assertions). Its real Bun job runs for 1.1 seconds to cross SQLite's second-resolution completion-event boundary without a clock fake or relaxed post-arm proof. The server aggregate began before that final fixture-duration adjustment; all remaining server source is unchanged.


| GREEN receipt | SHA-256 |
|---|---|
| stop-1.log | `0f54a6b53fe954f5f296adff1905897baa9f813e5fbb3704beaf2d51b6ee9b07` |
| stop-2.log | `655acaac6bf65997089527cfad9f0f3605d5163f564f74c145461b866c60b39b` |
| stop-3.log | `25509d8ed450a7e8ead4c420a9011a7e71ee54a353a1b4eeed8a6513acbcc2ce` |
| stop-4.log | `d7137176054e61d7d37d69f7a43c6596a081907776a55bdc9493ae96f001b379` |
| stop-5.log | `4f2145f57f717243a0545f97b5cfcdc9a37b3ca723e26468970dbd2efedad9d5` |
| stop-8.log | `08b6906bded274d12cee34fac531b2a4b0231e4cfbe34cfb996912c14100fee3` |
| stop-9.log | `153490c5e6ab168e1728505e071b31c1cec19bf2617520fd79e479619800f0eb` |

Stop 7 and the live outcome check: **NOT RUN**. The operator exercise, rebuild and runtime changes are outside this implementation assignment.


## Complete named-case receipts

All 35 final IDs were also selected against the pinned baseline test file: exit 1, matched 0 tests. This is the proof-gap count check, not a claim that every existing production behavior was broken. Baseline test-file SHA-256: `be6a5e8e2dab64da7ea426043e06455126f89568658b42952a02d476bebdfd1c`; raw log SHA-256: `c6fc4717c23482291f7e15121dd9d1b1bd3635c781afcc6718f285e17750f650`.

The final GREEN run on the source hashes below produced:

```text
(pass) WATCH_RECOVERY_01a real startup in-place repair preserves the exact run [9703.00ms]
(pass) WATCH_RECOVERY_01b first refire uses real guarded startup transport [13297.00ms]
(pass) WATCH_RECOVERY_01c later refire admits one successor at its admitted tier [25593.00ms]
(pass) WATCH_RECOVERY_02a idle handoff remains owned until durable safe release [6000.00ms]
(pass) WATCH_RECOVERY_02b returned-to-author remains final after release and restart [1891.00ms]
(pass) WATCH_RECOVERY_02c repair handoff uses the same safe-release contract [6141.00ms]
(pass) WATCH_RECOVERY_02d older-lane started work uses durable stall evidence [5578.00ms]
(pass) WATCH_RECOVERY_03a provider wait is not stalled work [1250.00ms]
(pass) WATCH_RECOVERY_03b human pause is not stalled work [1344.00ms]
(pass) WATCH_RECOVERY_03c queued never-started work is ineligible [1328.00ms]
(pass) WATCH_RECOVERY_03d open node within its budget stays healthy [1859.00ms]
(pass) WATCH_RECOVERY_03e fresh progress clears the released stall [1516.00ms]
(pass) WATCH_RECOVERY_01d prior persisted judge verdict does not grant or block recovery [5422.00ms]
(pass) WATCH_RECOVERY_01e existing judge claim does not block independently admitted recovery [5343.00ms]
(pass) WATCH_RECOVERY_01f independently open case survives a later tier refusal [5344.00ms]
(pass) WATCH_RECOVERY_04a unavailable permit stops before authorization or reservation [4375.00ms]
(pass) WATCH_RECOVERY_04c wrong-scope proposal refuses the first card with no effect [3625.00ms]
(pass) WATCH_RECOVERY_04h wrong actor has its own recovery refusal reason [4188.00ms]
(pass) WATCH_RECOVERY_04i policy and verifier capability digests independently refuse [8203.00ms]
(pass) WATCH_RECOVERY_04b permit expires at the authorization DB-clock read [3375.00ms]
(pass) WATCH_RECOVERY_04e missing salvage has a stable named handoff [2265.00ms]
(pass) WATCH_RECOVERY_04f fifth-round named author return never refires unchanged work [1453.00ms]
(pass) WATCH_RECOVERY_04d observer delivery and acknowledgement do not accept the named card [3469.00ms]
(pass) WATCH_RECOVERY_06a existing reservation refuses before dispatch [1391.00ms]
(pass) WATCH_RECOVERY_06b competing live WO refuses before dispatch [1344.00ms]
(pass) WATCH_RECOVERY_06c changed target refuses under the real reservation [1625.00ms]
(pass) WATCH_RECOVERY_04g a competitor admitted after the case yields failed effect and named handoff [5171.00ms]
(pass) WATCH_RECOVERY_05c persisted arming survives process death before result persistence [2282.00ms]
(pass) WATCH_RECOVERY_05d invalid and mismatched effect evidence cannot recover [2078.00ms]
(pass) WATCH_RECOVERY_05e indeterminate reference counts as zero verified recoveries [2047.00ms]
(pass) WATCH_RECOVERY_05f completed claims with missing and unverified results never redispatch [2578.00ms]
(pass) WATCH_RECOVERY_05a overlapping real handlers reserve and resume exactly once [5500.00ms]
(pass) WATCH_RECOVERY_05b completed success replays exact stored identity without another effect [5437.00ms]
(pass) WATCH_RECOVERY_05h external throw after invocation retains armed fence through expiry [4063.00ms]
(pass) WATCH_RECOVERY_05g lost later admission response discovers one stored successor on replay [13125.00ms]
50 pass
0 fail
569 expect() calls
```

Final whole-file raw log SHA-256: `153490c5e6ab168e1728505e071b31c1cec19bf2617520fd79e479619800f0eb`.

## Tested source SHA-256

| File | SHA-256 |
|---|---|
| packages/server/src/overseer-recovery.ts | `4d7a8b928e67302b4563667f950e63929bfb52399c57d7420a06d697127125eb` |
| packages/server/src/routes/api.ts | `b9cb28acd7762844f33aa884a4af8fcc2720821acc48ac83cb82a9f51f7f9363` |
| packages/server/src/watch-recovery-wiring.test.ts | `0a9be0931414694b94bff528b1a1aff6d2784829ba34619700d42c3e4d5ebc06` |
| packages/server/src/watch-recovery-network.fixture.ts | `0138e01014b72882b8cfa05dabd6eda35c7609074af939a35d2c587e9828b8a5` |

## Handoff

Draft to dev only, merge-hold required. Builder does not mark ready, merge, deploy or monitor the PR. Independent fresh Claude clearance remains reserved and was not requested. No review agent was started.
