# Taskmaster reset

From the `bdc-harness` checkout on the Archon host, preview the reset safely:

```bash
bash scripts/taskmaster/reset.sh --reason "why the reset is needed"
```

After the rebuilt image is verified live and the required deploy motion is recorded, run:

```bash
ARCHON_OPERATOR_TOKEN="$(docker exec archon-app-1 printenv ARCHON_OPERATOR_TOKEN)" bash scripts/taskmaster/reset.sh --confirm --reason "why the reset is needed"
```

The command expires parked and pending proposals, changes a paused Taskmaster to `RUNNING`, increments the epoch only for that transition, and writes one audit journal row per invocation. Repeating it while already running is safe: it does not increment the epoch again, but it does write another audit row.

The work order's Section 6 and Test D authorize exactly two monitoring signals during an effects pause: the daily canary and the self-pause notice to `duty-officer`. Ordinary proposals remain subject to the existing recipient allowlist and pause gates. Dispatch serializes the self-pause notice's paused-epoch check and queue insertion with reset in one database transaction. A reset that commits first suppresses the obsolete enqueue; a notice queued first remains a historical notice of that pause, not proof that Taskmaster is still paused when read. This is not general delivery or runtime activation authority.

RETIREMENT: The daily canary retires when the Taskmaster has run 30 consecutive days with at least one `outcome='sent'` row per day and zero self-pause events in that window. Retirement is a board decision, not an automatic expiry -- the code MUST NOT self-disable.

## Stale fire custody (not covered by reset)

Reset does not expire `fire_cauldron` rows with outcome `pending`. Those rows may already own provider work, so reset keeps them (`EXPIRE_UNSENT_PROPOSALS` in `packages/core/src/db/taskmaster.ts`). The loop holds them (`taskmaster.pending_fire_custody_holding`) until cascade evidence resolves them. When that evidence can never arrive, the supported path is `scripts/taskmaster/expire-stale-fire-custody.ts` (bdc-xo 7161). It is the only supported way to retire stale fire custody. Do not use a hand `UPDATE`.

Dry run (the default, changes nothing). It prints each row's thread_ref, created_at, WO id and the planned action:

```bash
ssh hetzner-prod "docker exec archon-app-1 bun run /app/scripts/taskmaster/expire-stale-fire-custody.ts --ids <id1>,<id2>,<id3>"
```

Expire, after reading the dry run:

```bash
ssh hetzner-prod "docker exec archon-app-1 bun run /app/scripts/taskmaster/expire-stale-fire-custody.ts --ids <id1>,<id2>,<id3> --confirm --actor xo --reason '<ruling and issue>'"
```

What it does and refuses:

- It selects rows only by explicit journal ids (`--id <id>`, which can be repeated, or `--ids a,b,c`). There is no "all" or age selector. With no ids it exits 2 and prints usage.
- An id that is not a `fire_cauldron` row, or is not `pending`, is reported as `skipped` and left untouched. An unknown id is reported as `not_found`.
- A row is `refused` and stays pending when any `remote_agent_workflow_runs` row with status `running`, `pending` or `paused` names its WO id (from `fireEvidence.woId`) or its cascade id in `user_message` or `metadata`. It is also refused when that table cannot be read, or when the row has no readable WO id. The output names each blocking run's id and status; tell the XO.
- Expiry goes only through `transitionPendingFireAction`, a compare-and-set on the id, `pending` and the exact proposal_json that was read. The new proposal_json keeps the old object and adds `operatorExpiry {actor, reason, expiredAt, source: 'expire-stale-fire-custody'}`. A row that changed after the read is reported as `changed` and left alone, not retried.
- Each expiry writes one audit `tm_journal` row: thread_ref `taskmaster:operator-expiry`, action_type `digest`, outcome `expired`, idempotency key `tm:operator-expiry:<id>`. Running `--confirm` again on an id it already expired writes no second audit row.
- The last line is `EXPIRE_CUSTODY mode=... selected=N expired=K would_expire=W refused=R skipped=S changed=C not_found=F pending_fire_before=A pending_fire_after=B`. The script exits 1 if any id was refused, changed or not found, and exits 0 otherwise.
