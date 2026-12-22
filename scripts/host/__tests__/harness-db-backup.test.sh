#!/usr/bin/env bash
# Tests for scripts/host/harness-db-backup.sh. Runs the real script in a temp folder with stub
# sqlite3, zstd, age, df, flock and curl. Nothing touches the host.
#   bash scripts/host/__tests__/harness-db-backup.test.sh
set -u
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
PASS=0; FAIL=0
check() { if [ "$2" = "$3" ]; then PASS=$((PASS + 1)); echo "ok   - $1"; else FAIL=$((FAIL + 1)); echo "FAIL - $1: expected '$2' got '$3'"; fi; }

mkdir "$WORK/bin"
stub() { printf '#!/usr/bin/env bash\n%s\n' "$2" > "$WORK/bin/$1"; chmod +x "$WORK/bin/$1"; }
stub sqlite3 'case "$2" in VACUUM*) [ -n "${COPY_FAILS:-}" ] && exit 1; f=${2#*\x27}; echo "${f%\x27*}" > "$COPY_PATH"; echo database > "${f%\x27*}";; *) echo "${CHECK:-ok}";; esac'
sed -i "s/\\\\x27/\\\\'/g" "$WORK/bin/sqlite3"
stub zstd 'cat "${@: -1}" 2>/dev/null || cat'
stub age 'if [ "$1" = -d ]; then [ -n "${BAD_READBACK:-}" ] && echo other || cat "$4"; else [ -n "${AGE_FAILS:-}" ] && exit 1; cat; fi'
stub df 'printf "Avail\n %sG\n" "${FREE:-100}"'
stub flock 'exit "${LOCKED:-0}"'
stub curl 'echo "$*" >> "$ALERTS"'

# run <name> [VAR=value ...]: one real run in its own folder. Prints exit, new, old, leftovers, alerts.
run() {
  local w="$WORK/$1" rc; shift
  mkdir -p "$w/out" "$w/work"; touch "$w/alerts"
  printf 'age1host\nage1desktop\n' > "$w/keys"
  touch -d '20 days ago' "$w/out/archon_old.db.zst.age" "$w/out/unrelated.txt"
  # Left by a killed run. Every run that gets the lock must remove both.
  touch "$w/work/archon_20260101T000000Z.db" "$w/out/archon_20260101T000000Z.db.zst.age.part"
  env PATH="$WORK/bin:$PATH" DB="$w/db" OUT_DIR="$w/out" WORK_DIR="$w/work" KEYS="$w/keys" IDENTITY="$w/id" LOG="$w/log" \
    ALERTS="$w/alerts" COPY_PATH="$w/copy-path" MIN_BYTES=5 "$@" bash "$HERE/../harness-db-backup.sh" > /dev/null 2>&1
  rc=$?
  count() { find "$w/out" "$w/work" "$@" | wc -l | tr -d ' '; }
  echo "$rc $(count -name 'archon_2*.db.zst.age') $(count -name 'archon_old*') $(count -name '*.db' -o -name '*.part') $(wc -l < "$w/alerts" | tr -d ' ')" > "$w/result"
}

BAD="COPY_FAILS=1 CHECK=corrupt AGE_FAILS=1 BAD_READBACK=1 FREE=19 LOCKED=1 MIN_BYTES=999 KEYS=/no/such/file"
i=0
run good &
for case in $BAD; do i=$((i + 1)); run "bad$i" "$case" & done
wait

check "good run: exit, new, old, leftovers, alerts" "0 1 0 0 0" "$(cat "$WORK/good/result")"
check "good run keeps files that are not backups" "yes" "$([ -e "$WORK/good/out/unrelated.txt" ] && echo yes)"
check "good run writes the line the daily check looks for" "1" "$(grep -c 'harness database backup OK' "$WORK/good/log")"
# Every failure: exit 1, no new backup, the old one kept, nothing left over, one alert.
# Without the lock, the other run's two unfinished files must be left alone.
i=0
for case in $BAD; do
  i=$((i + 1)); want="1 0 1 0 1"; [ "$case" = LOCKED=1 ] && want="1 0 1 2 1"
  check "$case fails safely" "$want" "$(cat "$WORK/bad$i/result")"
done
# The unencrypted copy must never be written inside the folder that is uploaded.
check "the working copy is made outside the uploaded folder" "work" "$(basename "$(dirname "$(cat "$WORK/good/copy-path")")")"
echo "passed=$PASS failed=$FAIL"
[ "$FAIL" = 0 ]
