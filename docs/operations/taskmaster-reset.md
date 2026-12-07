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

`--ids` takes ONE comma-separated list with no spaces. A space-separated list fails on the second id (`unknown argument: <id>`, exit 2) and writes nothing. To pass ids one at a time, repeat `--id <id>`. First live use, 2026-12-07 (bdc-xo 7161): the dry run with spaces failed this way, the comma form worked.

Expire, after reading the dry run:

```bash
ssh hetzner-prod "docker exec archon-app-1 bun run /app/scripts/taskmaster/expire-stale-fire-custody.ts --ids <id1>,<id2>,<id3> --confirm --actor xo --reason '<ruling and issue>'"
```

What it does and refuses:

- Run it with the image's default working directory (`/app`, as `docker exec` does). Cascade records are read from `./cascade-runs`, the same path the loop reads them from.
- It selects rows only by explicit journal ids (`--id <id>`, which can be repeated, or `--ids a,b,c`). There is no "all" or age selector. With no ids it exits 2 and prints usage. On SQLite, if `$ARCHON_HOME/archon.db` does not exist it exits 2 instead of creating an empty database. The dry run reads through a read-only SQLite connection, so it cannot create, migrate or change the database. On a WAL-mode database (the live one) SQLite may create the usual `-wal` and `-shm` sidecar files if they are missing; the database file itself is not changed. `--confirm` is supported only on the SQLite harness database: with `DATABASE_URL` set it exits 2 before writing anything (the dry run still works there).
- An id that is not a `fire_cauldron` row, or is not `pending`, is reported as `skipped` and left untouched. An unknown id, or an id whose read fails (for example, not a UUID on PostgreSQL), is reported as `not_found`.
- A row is `refused` and stays pending when a `remote_agent_workflow_runs` row with status `running`, `pending` or `paused` is tied to it in any of these ways:
  - its run id is bound by the row's cascade record chain (attempt `runId`s, following `frontierApproval.resumeCascadeId`); the cascade ids are the proposal's `cascadeId` and the row's idempotency key;
  - its run id is bound to the WO by `remote_agent_run_authorities.wo_id`;
  - its run id is listed in the `run_ids_json` of a Taskmaster fire admission (`tm_fire_admissions`) for this row, matched by journal id or cascade id;
  - its `user_message` or `metadata` names the WO id (`fireEvidence.woId`) or one of those cascade ids.

  The row is also refused while such an admission is `reserved`, or `unknown` and updated within the last 24 hours. Both states mean a launch may be in flight before its run row exists. An `unknown` admission older than 24 hours is treated as stale, not in flight.
  This evidence is read per row, just before the write. The row is also refused when any of the evidence cannot be read, or when the row has no readable WO id. The output names each blocking run's id and status; tell the XO.
- Expiry goes only through `transitionPendingFireAction`, a compare-and-set on the id, `pending` and the exact proposal_json that was read. The new proposal_json keeps the old object and adds `operatorExpiry {actor, reason, expiredAt, source: 'expire-stale-fire-custody'}`. A row that changed after the read is reported as `changed` and left alone, not retried.
- With `--confirm`, each row's evidence reads, the compare-and-set and the audit insert run in one SQLite `BEGIN IMMEDIATE` transaction on the script's own connection. The SQLite write lock serializes it against the live loop's fire admission (`reserveAutomaticFire` and `authorizeAutomaticFire`, which also use `BEGIN IMMEDIATE`) and against run-row inserts. A launch write either committed before the check, and is seen and refuses the row, or waits until the expiry commits. The lock is held for a few milliseconds per row; the server's busy timeout is 5 seconds. If the transaction fails, everything for that row rolls back and the row is reported as `failed`.
- **A loop tick already in flight:** a tick that read the row as `pending` before the expiry committed can still reserve it, because `reserveAutomaticFire` does not check the journal row (open followup bdc-xo 7174). It cannot launch: `authorizeAutomaticFire` refuses a journal row that exists and is no longer `pending` (reason `automatic_fire_journal_not_pending`), and the loop then releases the reservation and leaves the row `expired` with its marker. That refusal logs `taskmaster.fire_admission_unknown`, which names the wrong cause and needs no action. Still preferred: run `--confirm` when no Taskmaster tick is due, or while the Taskmaster is paused.
- Each expiry writes one audit `tm_journal` row: thread_ref `taskmaster:operator-expiry`, action_type `digest`, outcome `expired`, idempotency key `tm:operator-expiry:<id>`. It is not counted as a sent action. The one visible effect: if the audit rows are the only journal rows in the digest's 24-hour window, the digest's activity text reads `sent=0` instead of `no proposals today`.
- If the audit insert fails, the expiry rolls back with it (`failed`, row still pending). For a row that was expired without its audit row, running `--confirm` again writes the missing audit row, attributed to the original actor, reason and time stored in the row's `operatorExpiry` marker, not to the new invocation. Running `--confirm` again on an id whose audit row already exists writes nothing. An expired row whose marker cannot be read is reported as `audit_failed`.
- Run one invocation at a time. Concurrent invocations are not serialized against each other.
- The last line is `EXPIRE_CUSTODY mode=... selected=N expired=K would_expire=W refused=R skipped=S changed=C not_found=F audit_failed=X failed=Y pending_fire_before=A pending_fire_after=B`. If the after-counts cannot be read, they print as `unknown`. The script exits 1 if any id was refused, changed, not found, had its audit fail or had its transaction fail, or if the after-counts could not be read. It exits 0 otherwise.
