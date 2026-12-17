# WO #6691 Phase 1 build receipt

Self-attested by Codex / Builder-Family openai on 2026-12-10. This is partial validation of source, not a runtime or merge approval. The incumbent Blueprint coordinator retains ownership.

Spec #7466 is merged at 9040fb97859c0393e4e703ef2c0ed3e020ba7af5. The exact landed spec blob is 31d31c853230221ebeb185becdb03694716686c5. Full issue, incorporated rulings and final Team Opus 7596056617 were read. Build base is dev 0f3f134c9f1536ba0652f60ea16e92d4d86737e6, including #1670. No code/contract conflict was found. Oracle was unavailable; repository doctrine and primary GitHub records were consulted.

## Runner and scope

Native Windows, PowerShell 7, Bun 1.3.13 (bf2e2cec), existing Git Bash selected through process-only PATH for shell fixtures. No scanner or other tool was installed. Test credentials, RSA keys, repositories and database rows are synthetic/local fixtures. No live credentials were read, tested or mutated. No runtime/host/settings change, rebuild, dispatch, review request, readiness, merge or watch was performed.

## Actual checks

| Command / scope | Observed result |
| --- | --- |
| Stop 1: suite registration count in workflows package | 1; original base was 0 |
| Stop 2: exact phase1_ focused command, timeout 30000 | 9 PASS, 4 FAIL, 824 assertions; 13 selected, zero selected skips; eight imported legacy cases filtered out |
| phase1_test1_token_free_origin | PASS |
| phase1_test3_private_reads | PASS |
| phase1_test4_trusted_publication | FAIL: local gitleaks unavailable |
| phase1_test5_binding_refused | FAIL at real scanner: local gitleaks unavailable; scope and CLI-argument assertions ran first |
| phase1_test7_scan_to_push | FAIL at real scanner: local gitleaks unavailable |
| phase1_test8_phase_admission | PASS |
| phase1_test8_unbound_lane_refused_launch_and_resume | PASS |
| phase1_test7_backup_dirty_allowed | PASS (now a no-mutation refusal) |
| phase1_test7_backup_clean_allowed | PASS (divergent/resumed refusals) |
| phase1_test1_lane_backup_bound | PASS |
| phase1_test9_permitless_refusal_handoff | FAIL: native Windows Python cannot fdopen inherited pipe 3, WinError 6; real negative CLI probe retained |
| phase1_test10_permitted_refusal_one_card | PASS: direct/cascade, both cascade branches, both reasons, OFF and isolated ON dispositions, denied metadata permit, repeat observations/delivery |
| phase1_test11_refusal_no_authority_writes | PASS: actual SQLite insert guards on authority/action rows |
| Legacy reclaim + teardown full command, timeout 60000 | 14 PASS / 7 FAIL; six Windows symlink EPERM failures and one roster regression |
| Legacy Test 18 after roster correction | 1 PASS / 0 FAIL, 19 assertions; remaining full legacy Linux proof owed |
| June structural-only run | 136 PASS / 0 FAIL; validates exact guards against actual admitted #1670 source |
| Full June command | Invoked; scanner_missing and failed positive publication controls observed; interrupted after conclusive scanner failure. Full suite is INCOMPLETE, not passing |
| bun run check:bundled | PASS, 36 commands / 106 workflows / 1 policy / 5 scripts |
| bun run type-check | PASS across monorepo and scripts |
| Changed TypeScript ESLint, max-warnings 0, repository no-warn-ignored convention | PASS; commit hook also ran ESLint + Prettier successfully |
| Provider/clone/env compatibility group | 303 PASS / 0 FAIL, 731 assertions, seven files |
| Executor + bridge + bridge gate regressions | 179 PASS / 0 FAIL, 1316 assertions |
| Ladder routing + frontier + seat rung regressions | 29 PASS / 0 FAIL, 269 assertions |
| Branch identity combined regression attempt | Five shell fixtures could not locate python3 from native Bun; Linux proof remains owed |
| bun run validate | Bundle/skill/shadow checks, full typecheck, root lint and full formatting passed; test stage exited 130 when old cursor routing assertion failed and Bun cancelled parallel packages. Corrected routing suite subsequently passed 29/29. Full validate remains unproven |
| Stop 3 | Exact committed ASCII scan is run after final commit and reported in PR body |
| Stop 6 | Names-only packet 7560894579 re-read; unknown permissions/repos/runs/deployment windows remain named; rotation separate |

Initial absent suite/registration is baseline RED, not thirteen executed failing cases. A real environment regression retained GITHUB_APP_RUN_NODES_ID before the scrub fix; current origin/env case passes. Additional executable RED/GREEN receipts: full validation exposed the obsolete cursor route (29/29 green after correction), Test 18 exposed a duplicated main/missing Codex roster (green after correction), and June structural parity exposed its pre-#1670 anchor (134/2 red to 136/0 green using actual admitted source).

An additional heavily concurrent focused run had local 30-second fixture timeouts and one between-test error; the final selected command above completed without timeout/error. A root-lint retry raced June temporary-directory cleanup (ENOENT); the changed-source lint above passed. No failing check is represented as passing.

## Remaining gates

- Naturally triggered hosted Gitleaks and Linux CI at the draft head: 13/13, complete June and legacy suites, full validate and native helper transport proof.
- Native Windows helper IPC is unsupported by this implementation and remains an explicit limitation. Do not infer Linux success from the local notification-only matrix.
- Exact-head independent cross-family review, Overseer and coordinator/chair disposition remain owed; no reviewers requested by this builder.
- Harness main at verification was 290dd4dff8d436c9b526e079d57f50e7a19955a6, with four main-only commits relative to the dev build lineage. Manifest behind_by is 4, not a fabricated 0. No unrelated main merge was added.
- Future operator admission config, rebuild/canary, Phase 2 and Stops 4/5 remain pending. Routing stays OFF. Backup continuity #7464 and owner activation #7472 remain separate.
- Required companion: https://github.com/thinmansoftware/bdc-xo/pull/7476, head 3d444952f41384bd31959f07649670f8428aca48; exactly three files, smoke and ASCII passed.

## Local log receipts

Logs are local author receipts, not independent or hosted evidence. SHA256 identifies the retained bytes; logs are not committed because generated test diagnostics are large. This receipt and PR disclose their actual outcomes.

| Local log | SHA256 |
| --- | --- |
| 6691-focused-final-serial.log | fa834cec6252a1b6097559ed0004f26a1c9f8e5f23d86cf54b25d01cdb3fcc4a |
| 6691-compat-final.log | b1b28a127e0de603e45150246b3838e8bf9d27ca3bd6a3935076d646b14219d4 |
| 6691-engine-green.log | 0b6530316316e77b3d5ed11e8c92ee01e04ed20c6824eb1223bc42e2fc0772c5 |
| 6691-ladder-green.log | 22fa217954eded50148552d94c4a14204ca017c61a4cd4c5f3f2e8b78be051e3 |
| 6691-typecheck-publish.log | 9ae985e9457137534aced94313f9e3ad93b71ded5e60e10112f33249ab59f283 |
| 6691-lint-final.log | e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855 |
| 6691-legacy-gitbash.log | 8c6771d6c05bf636a225152e8f3922e65ae2aeb071d65b66e5a88330aab18bdf |
| 6691-test18-green.log | 8e13f0d8ff909778a658d03d4de646693e4e06ce3234fe2379790b28550b96e6 |
| 6691-june-structural-green.log | e79537813074bb67073618347abc60a1e0d357bd5e2e4cf2affe55b62bc2a36b |
| 6691-june-structural-final.log | 6ed814bb2c9349056e983322993ad06dc88e6d0f3feb4d1fc126d51abc3b0ada |
| 6691-june-gitbash.log | 5289705ff7bf0866d2e6e3e63b568a88f200ea303c1670bc7a4d92ae8bfe9f65 |
| 6691-validate-final.log | 26b703d16229e6c6dda6c0769cc84eb5301aee43f2c5679d46386522d99d7d78 |

## Published source file hashes

Working-file SHA256 after formatting; exact Git head is recorded in the PR manifest. This evidence file excludes itself.

| File | SHA256 |
| --- | --- |
| .archon/workflows/defaults/__tests__/fixtures/june-shape-fixture.py | 56ef460dbf18ff0be81cc71be4c50ae2c08755cb09a9262a72b162486ee1a989 |
| .archon/workflows/defaults/__tests__/june-shape-lane.sh | 8c970a88ac02717fd8db0691c0c7f4714639d69ee3d738bad27bcb932c303aff |
| .archon/workflows/defaults/bdc-feature-development-astra.yaml | f70dd3160b48747fc0df01624514f27ab1992b86f37e42ac8a87fd6467b6bd60 |
| .archon/workflows/defaults/bdc-feature-development-codex-only.yaml | 822fa658b1ea9138c9f1ed235e851d1935018974ea6f5958cc783ea919b1a53d |
| .archon/workflows/defaults/bdc-feature-development-codex.yaml | 67dbb5cef26b61f311b39802c46caed9f96c9b920354b657434c02ecab4eaf18 |
| .archon/workflows/defaults/bdc-feature-development-cursor.yaml | ebb7a5e29ed1c1a02e024a1992246def82eb1bc252617f1ea06148e1e60bc6a2 |
| .archon/workflows/defaults/bdc-feature-development-fable.yaml | 4cdb59518606985f7365b55654db297e66505a9050a416d29486e041eb2be559 |
| .archon/workflows/defaults/bdc-feature-development-fusion-cx-kimi.yaml | dfec4789683cd878c7aa309d85e21edb3e8f557817b1e6a975cc74b9f4143aab |
| .archon/workflows/defaults/bdc-feature-development-fusion-cx-qwen.yaml | d4dd052abbb1542fffc90b85e8069e7bcd2ef30305704fececa0828e0d8a6db7 |
| .archon/workflows/defaults/bdc-feature-development-grok.yaml | 16ad5597f46cfd127a89290e4710343d9132c77ce624b5283adb6c38d2e45d0c |
| .archon/workflows/defaults/bdc-feature-development-kimi-k3.yaml | 6dd9f87ef26ba3f52bdad7d2bdc9a8b8127900b0319881db9a1f56ef89c577ea |
| .archon/workflows/defaults/bdc-feature-development-zero-claude.yaml | 1bbf03eb1d9cd2e9702c3780058e16d50d4a1b21e251b0ba2fa8eac5cc2456cd |
| .archon/workflows/defaults/bdc-feature-development-zero-open.yaml | 756e01eacefd7f735796e176cd897f4d2e151ba1223676f14efb0a2da3619688 |
| .archon/workflows/defaults/bdc-feature-development-zero.yaml | bf95a6f5f648a412d528fd2437c9e32de018a900cadea5bcad7a2943bcdedaa3 |
| .archon/workflows/defaults/bdc-feature-development.yaml | b31076ce24ab5bfdc676f2ab5c7b52b10c2194a8cdf3a423630067ab139adb71 |
| .github/workflows/test.yml | f47f38893397f3e51aa41a0a3321b38301c1b9e362de6f16e39bf0bc5d83ffb9 |
| docs/operations/lane-env.md | e4f7dad051b110a6282ff891acc4c2fccbd0ff8aca3b41496bf56baef5bba1e7 |
| ops/purpose-checks.d/bdc-xo-6691.txt | 1ea5fe07f863c216aa6f15fd5708ff2bda6b334bf834c4ece7bf4cea0ab3e211 |
| packages/core/src/github/scoped-credential.ts | 87f9c493beec50f5eeb76d0d754c519f9b4760e120543cd18ff9d8b8e4b30648 |
| packages/core/src/handlers/clone.test.ts | b107dd01c0d11c038916d0016841169107f8019d102ceb8b0db09adb2048c51e |
| packages/core/src/handlers/clone.ts | fe1dfac1386d05b9a7d3e2a10d0065cd61ef7eda33acf3eb6f705197347a7155 |
| packages/core/src/workflows/credential-free-bash.ts | ca685c4348c3a39b29bfd2543c26f1baa64e7503974f946ed1c0a3791c037ff6 |
| packages/core/src/workflows/store-adapter.ts | 073a36c1399d330235b339705c62c55cac7a3bce1ed421043fe39fd1d7258eb0 |
| packages/core/src/workflows/trusted-github-publication.ts | 5565ecdbd2c1d15d042b59aea2ed643b9c522d77aa4b53b74a9f710a5137453b |
| packages/git/src/github-boundary.ts | cbf2845ee93ce0f267378b3802cf55d3e393dac4a4a235b405dfb1ebedf6296a |
| packages/git/src/index.ts | dba8650d530c2857f3369c9cb8ff3b5f35a3b854535d53e847d9ab63eba3dd9c |
| packages/overseer/src/escalate.ts | afd53ad332a004df7902be5fa559b13806c18f681c412fc78f454953279048a7 |
| packages/overseer/src/escalation-delivery.ts | 3c1fc7dad4e574cf8b767944ee1705e1f8a4767ea98415ad618e1dc9c4a784c3 |
| packages/overseer/src/index.ts | 79b40681988df1820328d4e3da97d8569c2f220abed469f8e2cead9235f2b867 |
| packages/overseer/src/repair-holder-refusal.ts | 392cc77ec941ecc543c97b4f2939663d75dda8bfc599703a98a98c953986786f |
| packages/overseer/src/service.ts | f183f031ae12452d57913612454d91b796b0eb0f8e0fc77346682873b53b6553 |
| packages/paths/src/lane-env.test.ts | 1adad3725257015399da2586c991ee7b2b6207881835e8bd767d32052ca10c1f |
| packages/paths/src/lane-env.ts | 42cec6fc6e23a595b9fec73cdf0bd27f6a1966a46ccf5d65ab091b65cc20bfb7 |
| packages/providers/src/claude/provider.test.ts | 0fbbeebaa36c66e8e8bbe8d09d6ea45fa6d9abc39d822d64e0530851384d0b7e |
| packages/providers/src/claude/provider.ts | cbd39cfaf00e94f22f28cfd0ed32110c36a2f7fcb572685e0257e67f15c42e5d |
| packages/providers/src/codex/provider.test.ts | 1857d73815da3fe0dcf76c13edc9180e0a5f498926afcec5f2e62c31998c8479 |
| packages/providers/src/codex/provider.ts | 1ae6be7532c0a1b7b6e3f2955a1905564665d4a88bb5639de174d11bf2e230e8 |
| packages/providers/src/community/cursor/provider.test.ts | 5c37ffc7e015844d7c5f1c6e52b3624638cdfbfbc0806afca331656218d4e104 |
| packages/providers/src/community/cursor/provider.ts | 2fbb1cc508d0c91b16944aaa5c2088d58b8e81d703f999e877da9b0802a2010e |
| packages/providers/src/community/pi/options-translator.ts | b740d84a5ab50b6c50dda519ac9c1d4a338590fd2b010aa1ee04f02b7fa72b84 |
| packages/providers/src/community/pi/provider.test.ts | a82b2ff170b08c80ccee9b89a7abe9d1ddb076b4127b03cf43d7f3d747177b32 |
| packages/smart-cauldron/config/ladder.config.json | 9b3d8b73cba29d26ecb7060661bef46687d548278eb89dbad7ebe64bdbc09494 |
| packages/smart-cauldron/src/__tests__/cascade-seat-rung.test.ts | b4dac946fd0a919ba3b2defdb55e42373b44d75a1538b9904806ccc59273a102 |
| packages/smart-cauldron/src/__tests__/frontier-approval-gate.test.ts | ffc5e0c4ed91c3e93b9e0711e161e68719fff17086e61266c5ef7a1dab5bde32 |
| packages/smart-cauldron/src/__tests__/ladder-routing.test.ts | 41caa40b328ddf326bf06f47b3b6202fb764cfa6a36079dd7c2cc8ee6ca1fc2d |
| packages/smart-cauldron/src/cascade.ts | 67a3e9ccf0066608d234d350c76f0ebe789fc3ab19af569ec7cdb17f5daf4284 |
| packages/workflows/package.json | f2a6fbd9530cf7ad28f43da9eac65f6e12c8fefbc40739d67cda4291c7dce7ce |
| packages/workflows/src/build-github-write-boundary.fixture.ts | 0fa4fea19746246e2989243a5394add60d7407a9f0555b3ebf317dbb43893e6f |
| packages/workflows/src/build-github-write-boundary.test.ts | 4d2523e7315d5ec94087dd4025a8d1372713903d75dedf31ece6a60be4ca2a8f |
| packages/workflows/src/dag-executor.ts | 8a6cc1db79aab344e74786732df15ec2a4e26946aef0c2657f4070fcbe176d63 |
| packages/workflows/src/defaults/bundled-defaults.generated.ts | 5c4395b1a9d1fc8aa164e1d6cc34ccd896c0d2ccb5bc37ca1f401879f2e78bd6 |
| packages/workflows/src/deps.ts | 0e10c688e42cb9edf3e7159b7dbeef5a2cdad6501018e16c6d65dfc273c8a5ff |
| packages/workflows/src/executor.test.ts | ae6afbae434a5229f6d2a46b04961a186ada1d80a0cfdb315cfe4691b564f6f4 |
| packages/workflows/src/executor.ts | cdf72729d3bd80de7a5980a767d81f98055a8bd21c10e434bc735f19245dbe01 |
| packages/workflows/src/overseer-bridge.ts | 26a31256cc3adea361ab24d597433be7e853f2d0429f926d05d2ac400bc28676 |
| packages/workflows/src/reliability/github-write-admission.ts | 2aa4e5fe441c39e36a497b69d520eb331ef982f84f4de44bfc401b39ab8c39a6 |
| packages/workflows/src/reliability/run-branch-identity.ts | 52a4f7b60a44a2c24821e19d2338e3cb68645cda93770255e8d77df7acfcb67c |
| packages/workflows/src/repair-holder-teardown.test.ts | 1efdc87947be656d0a44fed0525be9c2bff24c2a492dc044900e0b0d006d75c1 |
| packages/workflows/src/repair-target-worktree-reclaim.test.ts | 180de32755cf8ec5ac648622899c794ce382ff9c72d51a56994a84d223691940 |
| scripts/lane-env-guard.test.ts | d6f997256168046a49dab8ec59bc4d180ea7b17ea0cbc3e8a624600034f2be63 |

## Authorized CI follow-through, 2026-12-10

Historical receipt above applies to initial head 02b9a84ef7677e08ff9dfec6628354ada56c61a0; its hashes are not assertions about later source. Pickup #6691 comment7600357211 and scoped escalation7600467086 retain sole ownership.

Hosted Ubuntu RED: job149483727864, run48639180285, 12 PASS / 1 FAIL (913 assertions). Test7:465 expected scanner refusal but repeated-character ghp sample resolved; its entropy is below the real scanner threshold. Replace only synthetic input with nonfunctional high-entropy material; retain real scan and zero-write/mint assertions.

CodeQL RED check149484056897: clone.ts:275 two argument findings; trusted-github-publication.ts:211 dynamic Git arguments; github-boundary.ts:11 canonical URL string construction. Clone now terminates options before operands. Default publication transport admits only fixed ls-remote/fetch/lease-push operation shapes, terminates operands, and reconstructs the validated lease option. Canonical URL validation stays strict; normalization uses fixed replacements rather than interpolated input. No suppressions, scanner exclusions or reduced assertions.

Local self-attested GREEN: `bun test packages/core/src/handlers/clone.test.ts` 45 PASS, 0 FAIL, 76 assertions; checks URL/destination positions and clone option termination. `bun run type-check` PASS. `bun x eslint packages/core/src/workflows/trusted-github-publication.ts packages/core/src/handlers/clone.ts packages/git/src/github-boundary.ts --max-warnings 0` PASS. New hosted head must prove scanner/CodeQL; no local scanner installed.

Companion external scope blocker: job149470006409/run48635328315 fails before firing because fire.ps1:155 collects multiple Bash ApplicationInfo values and :166 invokes all Source paths as one command. Unchanged from landed main, outside explicit routing-only ruling7563311459. Minimal known correction: select exactly one Bash application, preserve fail-closed spec validation, rerun all six existing Windows PowerShell 5.1 supervised scenarios with multiple Bash entries. Owner: bdc-xo Repo Manager via incumbent Blueprint coordinator/XO for scope clearance; no bypass or companion source edit. Companion Gitleaks/fire-run verification PASS. Windows harness job149483858551 remained in progress at diagnosis.

Follow-through source working-file SHA256s (prior table is historical):
- packages/core/src/handlers/clone.ts: a9ff13224c5503ff46f1069137bfc16faec265e8e85e5b7613a5a788f4544421
- packages/core/src/handlers/clone.test.ts: 87f2619a421ccb252ebe9136f11d13561204cddd095bdc077cdab380e5c5e1ca
- packages/core/src/workflows/trusted-github-publication.ts: 2ed280914d93a81ce7b44693dd52450abda5d7fb7862cc46d71f58b8b99f5371
- packages/git/src/github-boundary.ts: 27f08776ba3913b663bd97ab69269e20106660841a1f060cd3d350d7fbbbebe7
- packages/workflows/src/build-github-write-boundary.test.ts: ee4442e2db5ea2e3776aca83d9535a20dc0dd65f711067e61f386f2108971f7e

## XO-cleared Bash selection and subsequent CI follow-through

XO #4108 comment7601097281 removed only the prior Bash-selection scope blocker. Companion exact head c8280d6698044a08bf9618069eec7f5de4c27e5b is now hosted GREEN: run48658080935 supervised job149551236889 proves all six scenarios, all35 original assertions, and additional absent/unusable/invalid-spec controls; Gitleaks/fire verification/other checks PASS. Local Windows PowerShell5.1.28000.3722 with three discovered Bash applications: old3d444952 source RED exit1; final selection GREEN exit0. Fixture uses valid WO ID and LF valid spec, mocks only external spec fetch, runs real validator, propagates dot-sourced exit status. No SkipSpecGate or live fire. Hashes/commands and log receipts recorded in paired PR body.

Hosted harness dcdfe41a:13/13 selected Phase1,21/21 legacy and531 June checks passed; CodeQL PASS. Subsequent Ubuntu failures were two zero-tier workflow-name assertions; Windows failed obsolete cursor-seat mapping. Fixed test assertions by requiring exact zero/cursor tier identities while keeping fire/climb/escalation bounds, and approved main workflow binding. GREEN138/138 zero-tier and16/16 cursor tests; pushed7fae76e9.

Next Ubuntu job149545722712 (run48656525584) advanced to full monorepo tests and exposed backup-parity Test10 and WATCH_RECOVERY fixtures. Test10 now asserts zero main backup writers, both refusal reasons, age/process gates, retired variant guard and unchanged retired/rta parity:6/6 PASS,417assertions. WATCH_RECOVERY used a counterfeit one-node reserved main, correctly refused by new admission; fixture now has a distinct identity and isolated test-only Claude ladder binding. No production gate is mocked or altered; actual main admission remains proven by the13-case suite. All50 recovery cases PASS,569assertions, including authorization/fencing/invalid-effect/ownership controls. Temporary diagnostics were restored; no production recovery code changed.

Windows job149545875784 exposed case-insensitive Path/PATH override ordering in Codex. Added a failing env regression, then merge request overrides case-insensitively before credential scrub. Providers use this shared helper. GREEN252/252 env/provider tests,646assertions, including both Windows casing orders and token absence. Native Windows pipe fd3/4 limitation also fixed rather than skipped: Windows uses nonce-framed child standard pipes for argv/results only; Linux retains original descriptors. No credentials/permits cross pipes. Existing actual Test9 negative CLI probe is GREEN;9/10/11 notification matrix3/3 PASS,699assertions. Windows CI installs pinned Gitleaks8.30.1 with official release SHA256 d29144deff3a68aa93ced33dddf84b7fdc26070add4aa0f4513094c8332afc4e, matching existing Linux CI requirement; no local tool installed. Latest typecheck/lint/hook and future exact-head hosted results recorded in PR.

All source/CI work stays in owned paired drafts, merge-hold, sole writer. No new review seat/round, settings/runtime/credential/rebuild/manual dispatch/ready/merge/watch action. #7471 incumbent review and pilot23Z preserved. Local XO fixture module-cache artifact is untracked/excluded after automatic command review rejected cleanup as blocked by policy; future cache goes into its own tempRoot.


Latest follow-through source working-file SHA256s (historical tables above apply to their stated heads):

- .github/workflows/test.yml: 2647d93b35bbcdec57dc4ed6320f9ca4a58d67120e8b8b0042b233bf6dc6f560
- packages/core/src/workflows/credential-free-bash.ts: 59649851a10e5f2bdec3653a751f0854625be22b037e883c1a9bd5e4e7e348f2
- packages/paths/src/lane-env.test.ts: 10a96cc5de5391f4fa1bd6ec8fcb4946d669c9f9c91a10216a40a4e7094aefc1
- packages/paths/src/lane-env.ts: 26e9b185ffaf9fc0ebc8a17b946bedcdee923982cc0cba59fbc48a4a11c9e1eb
- packages/providers/src/claude/provider.ts: 2b37427077664b452c0ff509a947a853d1ab719507ad475464aeeba73cb7baf9
- packages/providers/src/codex/provider.ts: 69a98b8ab1042df4d0fc3fe353c64d17321c9baae1c5e8f25bd8002a716d02eb
- packages/providers/src/community/cursor/provider.ts: 2b4cccaa3d6616af788fe92d2be467eccdeaa31eddb0cc9bd9644b506c1ef9a7
- packages/providers/src/community/pi/options-translator.ts: fff39275c8b89613044f9813b35df18498bd326fb5dbdd0a5064a66efc905d9b
- packages/server/src/watch-recovery-wiring.test.ts: a737b83e486a7c29acb0737a5a444ac57e57d75fcee558329f832b8e679a355d
- packages/workflows/src/repair-target-lane-wiring.test.ts: 189b50c280eca694430eb6c517c7ac7c8be2c1907ce5af56bb89c5d11ca15c5d

## Fence362 producer/review-input repair (2026-12-13)

Before pin: harness 07e077ffc5193bade2d781042fcfe59f02171b56; companion c8280d6698044a08bf9618069eec7f5de4c27e5b unchanged. Authority: bdc-xo#4108 comment7671678921; same incumbent writer. Harness returned from ready to draft before edits; merge-hold retained. Prior chair dispositions7622882104 remain intact. Existing independent round2 gets a source delta only; no review/model call here.

Exact hosted RED: https://github.com/thinmansoftware/bdc-harness/actions/runs/48873034878/job/150294319921 failed at verified-bundle-proof.py:215, tested_merge_parents_mismatch, after successful deterministic bundle check. Checkout e1c0ea927299e51f7b1c1ccde8f7553d2bc1f8d0 has parents c9ab17ac48ea45e935e31c556b4e0112e97fb6d8 and 07e077ff..., while the event/run and PR API base is 0f3f134c9f1536ba0652f60ea16e92d4d86737e6. This refusal is correct and is preserved. No historical-run, local output or fabricated receipt can replace a fresh matching event.

A second, independent source defect prevented trusted exclusion even with a receipt: Phase1 modified the frozen .github/workflows/test.yml. Restored that file to merged #1670/baseline blob8d5eccbfc460706da2b3fef8836022e876022aa4. The producer helper remains blobacae3ad4055bb10188f442e05e94479037b9a82b. No producer/consumer admission, proof rule, flag, cap or source selection is changed. All authored source remains in the review input.

Moved the identical two official Gitleaks8.30.1 archive pins and the original Phase1/legacy/June stops into scripts/phase1-ci.ts, registered at the start of the existing workflows workspace test command (after the producer receipt and install). Hosted CI extracts only digest-verified bytes in a fresh RUNNER_TEMP directory and supplies the scanner to children only. Local execution installs nothing. Both Ubuntu and Windows retain the 13 cases and legacy suites; Linux retains the complete June shell suite. Windows classifier includes the new runner inputs. Existing remaining workspace tests are retained.

Self-attested local receipts, Windows / Bun1.3.13 / Python3.12, before this commit:

- RED: bun test ./scripts/phase1-ci.test.ts on original workflow: 0 pass,1 fail at producerClosureMatches; C:/Users/pcmed/6691-proof-red.txt.
- GREEN: same regression with restored workflow plus scanner/refusal/registration controls:4 pass,0 fail,20 assertions; C:/Users/pcmed/6691-proof-green.txt.
- python scripts/ci/verified-bundle-proof.test.py:16/16 PASS, unchanged existing suite (includes real depth-one Git clone).
- python scripts/phase1-producer-pins.test.py:PASS; all3 stale-base/wrong-head/third-parent controls refuse tested_merge_parents_mismatch through the existing full preinstall fixture.
- bun test --timeout30000 ./packages/overseer/src/__tests__/bundle-review-proof.test.ts ./packages/overseer/src/__tests__/bundle-change-review.test.ts:66/66 PASS,356 assertions; C:/Users/pcmed/6691-proof-consumer-green.txt. Includes complete authored hunks with oversized generated bundle, binary/diff reconciliation, untrusted-proof fallback and unchanged cap.
- scripts TypeScript check, scoped ESLint, Prettier, bundle equality and git diff --check:PASS. No local scanner was installed or claimed passed.
- Optional windows-paths suite:7 pass,2 fail outside this delta: existing production win32 paths missing from classifier (packages/core/src/handlers/clone.ts, packages/core/src/workflows/credential-free-bash.ts, packages/core/src/workflows/trusted-github-publication.ts, packages/workflows/src/executor.ts) and an obsolete exact trigger expectation lacking the already-landed ready_for_review types. Baseline/source evidence is in C:/Users/pcmed/6691-proof-coverage-tests.txt. No weakening or unrelated fix included. Repo Manager owns a separate classifier/expectation correction if desired.

Fresh naturally triggered exact-head Ubuntu/Windows CI and determinate App review remain required. A fresh push is the proposed event refresh; whether GitHub now supplies consistent base/merge pins is UNVERIFIED until that producer runs. No App approval inferred from the local tests. No companion edit, runtime/host/settings/credential/rebuild/manual dispatch/merge action.

Follow-through: synchronize alone at88527b86 still refused in run49107268963/job151058649907. A normal non-force branch update incorporating landed dev c9ab17ac had no conflicts and changed only the four already-landed upstream files; no builder modification to them. Its tree46c1e38a690c5098c26c4c1ca0949b7c685b039f exactly equals GitHub merge2c957120f147776240634334ded8f9ae7d6aa297. At6018da1680b02558499919834c2e11265d09e622 the PR/event base advanced to c9ab17ac and the hosted producer step PASSED: run49107497586/job151059559153. Thus the original pin mismatch has a real hosted RED/GREEN, with the original refusal intact. Full jobs were still running at that readback; this is a step receipt, not whole-CI approval.

Final local source check: bun run type-check PASS (all workspaces and scripts); new runner4/4 PASS,21 assertions, including actual scanner setup receiving corrupt download bytes and refusing before disk/extraction. A Bun fetch test-double typing error discovered in the intermediate full check was repaired by retaining fetch.preconnect, with no production-source change. Normal hooks passed. Local estimate of the complete authored diff with only the deterministically verified generated bundle excluded was261,560 bytes at88527b86; it is not an authenticated App packet or approval. Fresh final-head CI and App verdict remain owed.

## XO7672120670: depth-one June history availability correction

Before headbcd2cdff3f8e201c7490ee8d18ca0bc832cc243a. Final independent R3 CLEAR applies only to that head; this CI-only delta requires bounded narrow chair reconciliation at the cap, with fresh exact-head App approval under the existing operator. No additional round/provider/model call is authorized or made. Same claim/writer; PR returned to draft before edits and merge-hold retained.

Actual root cause: direct download via gh api repos/thinmansoftware/bdc-harness/actions/jobs/151062178484/logs (run49108288183). Log21947/21949 contain literal FAIL for absent dev commit58251246 and admitted baseline0f3f134c. Line38680 is june-shape-lane.sh518 passed,2 failed;38681 workflows package Exited with code1. The root parallel runner propagated that failure after the remaining packages finished passing.13 focused cases and21 legacy tests passed first at lines16591/21751. No flake or product failure inferred.

Only functional delta: immediately before the unchanged full Linux June suite, the post-receipt runner fetches exactly582512468df87070d5a141dfcab0cf78a49c826f and0f3f134c9f1536ba0652f60ea16e92d4d86737e6 at depth1 from fixed https://github.com/thinmansoftware/bdc-harness.git (verified public repository; XO confirmed both dev ancestors). Permissions, frozen producer workflow/helper, checkout head, parent guard, all assertions, full suite invocation and source coverage are unchanged. No local/runtime/settings/credential mutation beyond normal repository/test object fetches.

Self-attested real shallow-clone RED/GREEN, Windows Git Bash + existing Python, Bun1.3.13:
- New regression executes the ORIGINAL June structural suite in a fresh actual depth-one clone, rather than mocking Git or duplicating the comparisons. RED before the command:123 passed,2 failed, exactly the same missing-object refusals; test suite4 pass,1 fail. Log C:/Users/pcmed/6691-history-red.txt.
- Same regression after the fixed trusted fetch:136 passed,0 failed. The original ledger-write equality and all12 original variant-delta comparisons actually execute and pass; checkout HEAD remains unchanged. Test suite5/5 PASS,30 assertions. Log C:/Users/pcmed/6691-history-green.txt. Structural-only is confined to this added regression child; the production CI runner still invokes the complete June suite without a selection override.
- bun x tsc --noEmit -p scripts/tsconfig.json PASS; scoped ESLint/Prettier/git diff --check PASS. Existing producer16/16 and three wrong-pin negative controls PASS. The admitted-workflow equality regression remains PASS. No product/default workflow/assertion source diff.

Fresh exact-head full CI remains required; old R3/App outcomes are not transferred. No blind rerun, new review round, runtime or companion change. Pair order and all live holds remain.
