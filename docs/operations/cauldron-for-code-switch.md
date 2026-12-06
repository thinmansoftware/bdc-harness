# Cauldron-for-code switch and cancel-stops-push

Source: bdc-xo#7161. John, 2026-12-06 02:24 ET: "Then don't use cauldron for the
code". On 2026-12-06 Taskmaster's pending-fire custody still fired
WO-DESK-DATASET-FOUNDATION-01 into Cauldron three times (runs c741b2c3,
0a98ae37, f62c611f), and a cancelled run's agent pushed a branch after the
cancel. This page covers the switch that stops the first and the cancel change
that stops the second.

## The switch: `CAULDRON_FOR_CODE`

| Value in archon-app-1 | Effect |
|---|---|
| unset, empty, or anything other than `on` (the default) | OFF. smart-cauldron refuses every code WO. |
| exactly `on` (lower case, no spaces) | ON. Cascades run exactly as before this change. |

OFF fails closed: a typo, `ON` or ` on ` is OFF, never ON.

The switch, the class parser and the classifier live in
`packages/core/src/workflows/cauldron-for-code.ts`. Where it is enforced:

Early doors (one decision, `checkCauldronForCode` in
`packages/smart-cauldron/src/cauldron-for-code.ts`, which reads the spec on
bdc-xo `main`; when the fire carries a pinned spec identity, the read must hash
to exactly the pinned `specHash` or the WO is refused with class source
`spec:pinned-revision-unverified`):

- `runCascade` (`packages/smart-cauldron/src/cascade.ts`): every cascade caller,
  including the cauldron-fire consumer and the `smart-cauldron` CLI.
- Taskmaster `fire_cauldron` custody (`packages/server/src/taskmaster/loop.ts`):
  checked before the daily-cap reservation, so a refusal takes no capacity.
- `POST /api/workflows/:name/run`: a run whose message names a WO id (read
  with the executor's own pattern, `WO-[A-Z0-9-]+`) or a conductor request is
  refused with 409 `cauldron_for_code_off` before any conversation, message,
  title call or dispatch. A conductor dry run when conductor dispatch is not
  enabled is rejected with 400 `conductor_dry_run_unavailable` (it never falls
  through to a real direct dispatch).
- Overseer recovery (`executeCase` in `packages/server/src/overseer-recovery.ts`):
  no in-place resume, first refire or conductor cascade; the case goes to the
  human handoff with blocker `cauldron_for_code_off`.
- Frontier approval resume: refused before the WO claim moves; the approval is
  rolled back (409) and the paused record is not marked approved.

A conductor dry run (conductor dispatch enabled) fires nothing and is not
refused.

The dispatch point (`assertFrozenSpecAllowedForCode`): every workflow with
`run_authority.required` freezes its spec (WO id or issue fallback) before it
runs. The frozen bytes, the exact revision the run is pinned to, are classified
there:

- `dispatchBackgroundWorkflow` (`packages/core/src/orchestrator/orchestrator.ts`):
  refused right after the freeze, before any worker conversation, worktree or
  run row. This catches an issue-only run and any WO id an early door missed.
- The executor's own freeze (`createWorkflowDeps` in
  `packages/core/src/workflows/store-adapter.ts`), for a run started without a
  dispatch-time source: the freeze throws `cauldron_for_code_off`. Here the run
  row already exists and ends failed with that error.

What counts as code (`packages/smart-cauldron/src/cauldron-for-code.ts`):

- Sources: every `WO Class:` line in the spec (`docs/work-orders/<WO-ID>.md` on
  bdc-xo `main`), the issue's `class:*` labels (Taskmaster passes them), and a
  caller-supplied class. Each `WO Class:` line is read on its own; a value that
  is not one plain class (`DOCUMENTATION-ONLY / CODE`, an empty value) counts as
  `malformed`, which is code.
- NON-CODE only when the spec itself declares a class, every source names the
  SAME class, and that class is one of `DOCUMENTATION-ONLY`,
  `OPERATOR-EXECUTION`, `AUDIT`, `DOCTRINE`.
- Everything else is CODE: `CODE`, `INFRA`, `MIXED`, an unknown or malformed
  value, two different classes (even two non-code ones, such as `AUDIT` and
  `DOCTRINE`), sources that disagree, a non-code label or caller class with no
  spec declaration, or no readable spec at all.

What a refusal looks like:

- Log: `[smart-cauldron] REFUSING woId=<WO>: CAULDRON_FOR_CODE is off and the WO
  classifies as code (spec:code); nothing fired`. There is no
  `[smart-cauldron] Firing` line.
- No workflow run row, no cascade record file, no WO lock or claim, no provider
  call. The cascade returns status `refused`, zero attempts, and
  `refusalReason: { reason: 'cauldron-for-code-off', switchName:
  'CAULDRON_FOR_CODE', classSources: [...] }`.
- Taskmaster: the `fire_cauldron` journal row moves from `pending` to `expired`
  by compare-and-set (a row another writer already moved is left alone and not
  counted), with
  `noFireReason: 'refused'` and that `refusalReason`, logged as
  `taskmaster.fire_refused_cauldron_for_code_off`. No daily-cap reservation is
  taken and no cascade starts. The row is not retried. A later proposal for
  the same thread (the next 30-minute fire bucket) is refused the same way.
- Cauldron-fire consumer: the command is answered 409 `cauldron_for_code_off`
  and its admission is `refused` (a confirmed no-fire, not `unknown`).
- Taskmaster logs `taskmaster.cauldron_for_code_off` once per tick while the
  switch is off, so the state is visible in the container log.

### How the XO checks and flips it

The variable comes from the archon `.env` file through `env_file` in
`docker-compose.yml`, read when the container is created.

Check (prints the value only; it is not a secret):

```bash
ssh hetzner-prod "docker exec archon-app-1 printenv CAULDRON_FOR_CODE; docker logs --since 20m archon-app-1 2>&1 | grep -c taskmaster.cauldron_for_code_off"
```

Empty output from `printenv` means OFF.

Turn ON (only on John's word): add `CAULDRON_FOR_CODE=on` to
`/opt/bdc/archon/.env`, then recreate the container so it reads the file:
`cd /opt/bdc/archon && docker compose up -d --no-build --force-recreate app`.
Turn OFF: remove the line (or set any other value) and recreate the same way.
Recreating archon-app-1 is the XO's harness-container authority (global
CLAUDE.md section 2, rule 1); it is not a deploy of new code.

## Cancel stops in-flight nodes

Before: `POST /api/workflows/runs/:id/cancel` only flipped the run status. A loop
node (the `implement` node of every `bdc-feature-development*` lane) checks the
status only between iterations, so an iteration in flight ran to its end and
its agent ran the implement prompt's own `git push`. Run c741b2c3 was cancelled
at 14:46:30Z and pushed `archon/task-web-worker-1796565698531-hrwa0w` at
14:55:41Z.

Now (`packages/workflows/src/run-cancel.ts`):

- The executor hands the DAG a provider bound to the run id. Every session it
  starts registers an abort handle under that run id (never by path, so a
  cancel cannot touch another run sharing the checkout).
- A session that would start after the cancel (a loop iteration that passed
  its status check just before the cancel) is refused before the provider is
  called: the in-memory cancel mark is checked, then the run's stored status,
  which also covers a cancel made from another process.
- Every server cancel path (`POST /api/workflows/runs/:id/cancel`,
  `POST /api/workflows/runs/cancel-stale`, `/workflow cancel`) calls
  `stopCancelledRun` right after the status flips (cancel-stale first aborts
  the live sessions of every cancelled id, then looks each run up for the
  teardown): it aborts the run's live
  sessions at once (logged as `workflow_run.cancel_aborted_live_sessions`) and
  ends the run's process tree with the existing identity-verified teardown
  (`endRunProcessTree`), which also reaches bash and script node subprocesses.
- The cursor provider runs `cursor-agent` in its own process group (POSIX) and
  on abort kills the whole group with SIGKILL, so a shell or `git push` the
  agent started dies with it (Windows: `taskkill /T /F`).

Not covered:

- The process-tree teardown runs on Linux only, and skips a working path that
  another active run shares (it never signals across runs). The sharing check
  is the existing exact-path lookup (`getActiveWorkflowRunByPath`), which the
  terminal-write teardown already uses; it does not see another run whose
  working path is nested inside this one.
- Resuming a stored run (it keeps its stored authority and does not freeze
  again) is checked only where the early doors are: overseer recovery and
  frontier approval.
- A bash node (for example `checkpoint-push`) that the DAG STARTS after the
  cancel is not stopped by this change: whether to start the next node is
  decided in the frozen `dag-executor.ts`. A status check at the push point
  itself would also need `dag-executor.ts` or the frozen lane YAMLs.
- The reject of a paused approval gate still flips status only.
