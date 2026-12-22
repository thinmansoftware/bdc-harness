#!/usr/bin/env bash
# Nightly copy of the harness database (bdc-xo #4108, ruling 7934774363).
# Takes a consistent copy while the harness runs, checks it, compresses it, encrypts it to both
# backup keys, reads it back and compares checksums. The 02:00Z bdc-backup job then sends the
# result to R2. Reads the live database only. The unencrypted working copy stays in WORK_DIR, outside
# the uploaded folder, so a killed run cannot leave it where R2 would take it. The 02:00Z job alerts
# when tonight's file is missing. Retire this with archon-app-1.
#
# Installed: /usr/local/sbin/harness-db-backup.sh
# Cron:      /etc/cron.d/harness-db-backup (daily 01:15 UTC, root, lowest priority)
# Log:       /var/log/harness-db-backup.log
set -uo pipefail
umask 077

DB="${DB:-/opt/bdc/archon-data/archon.db}"
OUT_DIR="${OUT_DIR:-/opt/bdc/backups/harness}"
WORK_DIR="${WORK_DIR:-/var/lib/harness-db-backup}"
KEYS="${KEYS:-/opt/bdc/age/backup-recipients.txt}"
IDENTITY="${IDENTITY:-/opt/bdc/age/identity.txt}"
LOG="${LOG:-/var/log/harness-db-backup.log}"
WEBHOOK="${WEBHOOK:-https://n8n.bluedevilcollectibles.com/webhook/builder-status}"
MIN_FREE_GB="${MIN_FREE_GB:-20}"
MIN_BYTES="${MIN_BYTES:-100000000}"
KEEP_DAYS="${KEEP_DAYS:-14}"

STAMP=$(date -u +%Y%m%dT%H%M%SZ)
COPY="$WORK_DIR/archon_$STAMP.db"
OUT="$OUT_DIR/archon_$STAMP.db.zst.age"

log() { echo "[$(date -u +%Y-%m-%dT%H:%M:%SZ)] $*" | tee -a "$LOG"; }

fail() {
  log "ERROR: harness database backup failed: $1"
  curl -fsS -m 20 -X POST "$WEBHOOK" -H 'Content-Type: application/json' \
    -d "{\"builder\":\"BACKUP\",\"wo_id\":\"infra\",\"action\":\"failed\",\"detail\":\"Harness database backup failed: $1. See $LOG\"}" \
    >/dev/null 2>&1 || log "ERROR: the failure alert could not be sent"
  exit 1
}

# Only this run's own unfinished files.
trap 'rm -f "$COPY" "$COPY-journal" "$OUT.part"' EXIT

mkdir -p "$OUT_DIR" "$WORK_DIR" || fail "cannot create the backup folder"
exec 9>"$WORK_DIR/.lock" || fail "cannot open the lock file"
flock -n 9 || fail "another run is still going"
# The lock is ours, so anything unfinished here was left by a run that was killed.
rm -f "$WORK_DIR"/archon_*.db "$WORK_DIR"/archon_*.db-journal "$OUT_DIR"/archon_*.db.zst.age.part

[ "$(grep -c '^age1' "$KEYS" 2>/dev/null)" = 2 ] || fail "two public keys are required"
for dir in "$OUT_DIR" "$WORK_DIR"; do
  free=$(df --output=avail -BG "$dir" | tail -1 | tr -dc '0-9')
  [ "${free:-0}" -ge "$MIN_FREE_GB" ] || fail "under $MIN_FREE_GB GB free for $dir"
done

sqlite3 "file:$DB?mode=ro" "VACUUM INTO '$COPY'" 2>>"$LOG" || fail "the copy failed"
[ "$(sqlite3 "file:$COPY?mode=ro" 'pragma quick_check;' 2>>"$LOG")" = ok ] || fail "the copy did not pass its integrity check"
want=$(sha256sum "$COPY" | cut -d' ' -f1)

zstd -3 -q -c "$COPY" 2>>"$LOG" | age -R "$KEYS" 2>>"$LOG" > "$OUT.part" || fail "compressing or encrypting failed"
got=$(age -d -i "$IDENTITY" "$OUT.part" 2>>"$LOG" | zstd -d -q -c 2>>"$LOG" | sha256sum | cut -d' ' -f1)
[ -n "$want" ] && [ "$got" = "$want" ] || fail "the encrypted file does not match the copy"
bytes=$(stat -c%s "$OUT.part")
[ "$bytes" -ge "$MIN_BYTES" ] || fail "the backup is too small ($bytes bytes)"
mv "$OUT.part" "$OUT" || fail "the finished file could not be renamed"

# Old local copies go only after a good new one. R2 keeps its own.
find "$OUT_DIR" -maxdepth 1 -type f -name 'archon_*.db.zst.age' -mtime "+$KEEP_DAYS" -delete || fail "old copies could not be removed"
log "harness database backup OK: $(basename "$OUT") $bytes bytes, database sha256 $want"
