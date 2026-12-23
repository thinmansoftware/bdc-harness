# A workflow must declare `run_authority` to start

A workflow file without this block, or with `required: false`, is refused at the top of `executeWorkflow` (bdc-xo#7451):

```yaml
run_authority:
  required: true
  spec_repository: thinmansoftware/bdc-xo
  spec_revision: main
  spec_paths: ['docs/work-orders/{WO_ID}.md']
```

- **Why:** old files in product repos push and merge to production branches with no work order behind them.
- **Which starts:** all of them. The API, the dashboard, Telegram and other chat, the CLI, and every resume or approval reach workflow nodes only through that function. A test in `executor-preamble.test.ts` fails if another file names the node runner or imports its module.
- **What the person sees:** `Workflow refused: run_authority_required: workflow '<name>' does not declare run_authority with required: true, so it may not start`. A pending row the dispatcher made is marked failed. The check itself changes no other row, but approving a paused run, or rejecting it with a prompt, marks it failed first and then the start is refused, and for a background run the reason goes only to its worker conversation. A plain CLI `workflow resume` is refused with the row still `paused`. A run waiting on a provider stays `waiting_provider` and is not woken again. So before a rebuild, list `paused` and `waiting_provider` runs of files without the block and end them with `workflow abandon <id>` (the dashboard cannot cancel a `waiting_provider` run). There were none on 2026-12-23.
- **To run such a workflow again:** add the block in a reviewed change. There is no switch and no list of exceptions.

## What this turned off (event store read 2026-12-22)

13 of the 137 workflow files on `dev` declared the block, before the four smoke tests below. Of the 124 that did not, these ran in the last 90 days:

| File | Runs in the last 30 days | Last run |
|---|---|---|
| `bdc-canary-layer2-trivial` | 1 | 2026-11-29 |
| `bdc-wo-author` | 8 | 2026-11-26 |
| `bdc-multi-stage-development` | 0 | 2026-09-29 |

The rest last ran on 2026-08-17 or earlier, or have no recorded run. `archon-assist`, the default of `archon continue` and the helper the chat prompt suggests, has no recorded run and was refused too. So a live canary-suite run reports its `bdc-multi-stage-development` lane as refused.

Back since bdc-harness#1692: `bdc-wo-author` and `archon-assist`, each under one standing spec in this repo. Start them with `WO_ID=WO-AUTHOR-STANDING` or `WO_ID=WO-ASSIST-STANDING` in the message; a message with no WO ID is still refused. This works from chat and the CLI. The dashboard Run button (`POST /api/workflows/<name>/run`) still answers `cauldron_for_code_off` for both while `CAULDRON_FOR_CODE` is not `on`, because it looks for the spec on bdc-xo `main`, where these two are not.

## CI jobs that start a workflow

- **`e2e-smoke.yml`** (pushes to `dev` and `main` only, so a pull request's checks never show it): its four `e2e-*` files declare the block and name `docs/work-orders/WO-E2E-SMOKE-01.md` in this repo, which the job reads with its own read-only token. The other files in `test-workflows` have no block and are refused.
- **`release.yml`:** two of its steps start `archon-assist` in an empty repo and expect a message about the Claude binary. They would now fail. It runs on a version tag or by hand (`workflow_dispatch`), and either way would fail the same. It has no recorded run in this repo, so it is left alone; change those two steps before the first release.
- **`scripts/evidence-replay/backlog-replay.sh`** (started by hand, not by CI): in live mode it starts `bdc-evidence-replay`, which has no block, so it is refused. Its `--dry-run` starts nothing.
