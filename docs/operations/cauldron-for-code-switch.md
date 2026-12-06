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
| `on` (case and spaces ignored) | ON. Cascades run exactly as before this change. |

OFF fails closed: a typo is OFF, never ON.

Where it is enforced: inside `runCascade` (`packages/smart-cauldron/src/cascade.ts`),
the one function every caller goes through: Taskmaster's `fire_cauldron`
custody, the cauldron-fire consumer, overseer recovery, the API run routes and
the `smart-cauldron` CLI. A dry run (`--dry-run`) is not refused; it fires
nothing.

What counts as code (`packages/smart-cauldron/src/cauldron-for-code.ts`):

- Sources: the spec's `WO Class:` line (`docs/work-orders/<WO-ID>.md` on bdc-xo
  `main`), the issue's `class:*` labels when a caller passes labels, and a
  caller-supplied class.
- NON-CODE only when at least one source names a class and every named class
  is one of `DOCUMENTATION-ONLY`, `OPERATOR-EXECUTION`, `AUDIT`, `DOCTRINE`.
- Everything else is CODE: `CODE`, `INFRA`, `MIXED`, an unknown value, sources
  that disagree, or no readable class at all (spec missing or unreadable).

What a refusal looks like:

- Log: `[smart-cauldron] REFUSING woId=<WO>: CAULDRON_FOR_CODE is off and the WO
  classifies as code (spec:code); nothing fired`. There is no
  `[smart-cauldron] Firing` line.
- No workflow run row, no cascade record file, no WO lock or claim, no provider
  call. The cascade returns status `refused`, zero attempts, and
  `refusalReason: { reason: 'cauldron-for-code-off', switchName:
  'CAULDRON_FOR_CODE', classSources: [...] }`.
- Taskmaster: the `fire_cauldron` journal row ends `expired` with
  `noFireReason: 'refused'` and that `refusalReason`; the daily fire
  reservation is released. The row is not retried. A later proposal for the
  same thread (the next 30-minute fire bucket) is refused the same way.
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

Now:

- Every provider session the workflow engine starts
  (`createWorkflowDeps().getAgentProvider`) registers an abort handle under its
  working directory (`packages/core/src/workflows/run-session-abort.ts`).
- The cancel route (`cancelWorkflowRunAsActor` in
  `packages/server/src/routes/api.ts`) aborts every live session inside the
  run's `working_path` right after the status flips, and logs
  `workflow_run.cancel_aborted_live_sessions` with the count.
- The cursor provider runs `cursor-agent` in its own process group (POSIX) and
  on abort kills the whole group with SIGKILL, so a shell or `git push` the
  agent started dies with it (Windows: `taskkill /T /F`).

Not covered: the stale-run sweep (`/api/workflows/runs/cancel-stale`) and the
reject of a paused approval gate still flip status only, and the loop node still
does not poll status mid-iteration (that check lives in the frozen
`dag-executor.ts`).
