#!/usr/bin/env bash
# WO-HARNESS-LANE-ASCII-SCOPE-FAIL-01: read-only, WO-scoped ASCII gate.

set -uo pipefail

ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/../../../.." && pwd)
DEFAULTS="$ROOT/.archon/workflows/defaults"
LANE="$DEFAULTS/bdc-feature-development.yaml"
BUNDLE="$ROOT/packages/workflows/src/defaults/bundled-defaults.generated.ts"

PASS=0
FAIL=0
pass() { echo "PASS: $1"; PASS=$((PASS + 1)); }
fail() { echo "FAIL: $1"; echo "      $2"; FAIL=$((FAIL + 1)); }

extract_node_script() {
  local lane="$1" node="$2"
  awk -v wanted="$node" '
    $0 == "  - id: " wanted { in_node=1; next }
    in_node && $0 == "    bash: |" { in_bash=1; next }
    in_node && in_bash && $0 ~ /^  [^ ]/ { exit }
    in_node && in_bash {
      if ($0 ~ /^      /) sub(/^      /, "")
      print
    }
  ' "$lane"
}

hash_repo() {
  local repo="$1"
  (
    cd "$repo" || exit 1
    find . -path ./.git -prune -o \( -type f -o -type l \) -print | LC_ALL=C sort | while IFS= read -r f; do
      if [ -L "$f" ]; then
        printf 'link %s %s\n' "$f" "$(readlink "$f")"
      else
        sha256sum "$f"
      fi
    done
  )
}

init_repo() {
  local repo="$1"
  mkdir -p "$repo"
  git -C "$repo" init -q
  git -C "$repo" config user.email test@example.com
  git -C "$repo" config user.name test
}

write_authority() {
  local art="$1"
  shift
  mkdir -p "$art/authority"
  {
    echo "# WO"
    echo
    echo "## Scope IN"
    echo
    for item in "$@"; do
      printf -- '- `%s`\n' "$item"
    done
    echo
    echo "## Scope OUT"
    echo
    echo '- `vendor/`'
  } > "$art/authority/work-order.md"
  local sum
  sum=$(sha256sum "$art/authority/work-order.md" | awk '{print $1}')
  printf '{"specHash":"sha256:%s"}\n' "$sum" > "$art/authority/run-authority.json"
}

seal_hash() {
  local art="$1"
  local sum
  sum=$(sha256sum "$art/authority/work-order.md" | awk '{print $1}')
  printf '{"specHash":"sha256:%s"}\n' "$sum" > "$art/authority/run-authority.json"
}

TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT
GATE="$TMP/ascii-gate.sh"
extract_node_script "$LANE" ascii-gate > "$GATE"
if [ ! -s "$GATE" ]; then
  echo "FAIL: extracted ascii-gate script"
  echo "      empty"
  echo "RESULTS: 0 passed, 1 failed"
  exit 1
fi

# Test 1: only the in-scope net change is inspected. A repair commit that
# restores a file to the merge base drops that path. Out-of-scope and
# generated files are not inspected. Bytes stay put. Repeated runs agree.
REPO="$TMP/t1"
ART="$TMP/t1-art"
mkdir -p "$REPO/src" "$ART"
init_repo "$REPO"
printf 'base\n' > "$REPO/src/allowed.ts"
printf 'base\n' > "$REPO/src/oos.ts"
printf 'old \342\200\224\n' > "$REPO/src/reverted.ts"
printf 'gen\n' > "$REPO/src/skip.generated.ts"
git -C "$REPO" add src
git -C "$REPO" commit -qm base
MB=$(git -C "$REPO" rev-parse HEAD)
printf 'allowed ascii\n' > "$REPO/src/allowed.ts"
git -C "$REPO" add src/allowed.ts
git -C "$REPO" commit -qm 'earlier repair commit'
printf 'oos \342\200\224\n' > "$REPO/src/oos.ts"
git -C "$REPO" add src/oos.ts
git -C "$REPO" commit -qm 'out of scope'
printf 'temporary\n' > "$REPO/src/reverted.ts"
git -C "$REPO" add src/reverted.ts
git -C "$REPO" commit -qm 'touch reverted'
git -C "$REPO" checkout -q "$MB" -- src/reverted.ts
git -C "$REPO" add src/reverted.ts
git -C "$REPO" commit -qm 'restore merge-base bytes'
printf 'gen \342\200\224\n' > "$REPO/src/skip.generated.ts"
git -C "$REPO" add src/skip.generated.ts
git -C "$REPO" commit -qm 'generated change'
ln -s oos.ts "$REPO/src/link.ts"
printf '%s\n' "$MB" > "$ART/run-scope-merge-base.txt"
write_authority "$ART" src/allowed.ts src/reverted.ts src/skip.generated.ts src/link.ts
BEFORE=$(hash_repo "$REPO")
OUT1=$(cd "$REPO" && ARTIFACTS_DIR="$ART" bash "$GATE" 2>&1)
RC1=$?
MID=$(hash_repo "$REPO")
OUT2=$(cd "$REPO" && ARTIFACTS_DIR="$ART" bash "$GATE" 2>&1)
RC2=$?
AFTER=$(hash_repo "$REPO")
SCANS=$(printf '%s\n' "$OUT1" | grep '^ascii-gate: scan ' || true)
if [ "$RC1" -eq 0 ] && [ "$RC2" -eq 0 ] && [ "$OUT1" = "$OUT2" ] \
  && [ "$SCANS" = "ascii-gate: scan src/allowed.ts" ] \
  && grep -q 'scanned 1 changed source file' <<< "$OUT1" \
  && [ "$BEFORE" = "$MID" ] && [ "$BEFORE" = "$AFTER" ]; then
  pass "test 1 inspects only the in-scope net change and leaves bytes unchanged"
else
  fail "test 1 inspects only the in-scope net change and leaves bytes unchanged" "rc=$RC1/$RC2 scans=[$SCANS] output=[$OUT1]"
fi

# Test 2: mapped pre-existing byte and unmapped untracked byte both fail.
# The target helper is present and python3 is on PATH; neither may run.
REPO="$TMP/t2"
ART="$TMP/t2-art"
BIN="$TMP/bin"
mkdir -p "$REPO/src" "$REPO/harness/scripts" "$ART" "$BIN"
init_repo "$REPO"
printf 'pre \342\200\224 line\n' > "$REPO/src/tracked.ts"
git -C "$REPO" add src/tracked.ts
git -C "$REPO" commit -qm base
MB=$(git -C "$REPO" rev-parse HEAD)
printf 'pre \342\200\224 line\nconst added = 1;\n' > "$REPO/src/tracked.ts"
printf 'unmapped \303\251\n' > "$REPO/src/new.ts"
cp "$ROOT/harness/scripts/ascii-autofix.py" "$REPO/harness/scripts/ascii-autofix.py"
PYTHON3_LOG="$TMP/python3.log"
: > "$PYTHON3_LOG"
cat > "$BIN/python3" << 'PY'
#!/bin/sh
echo invoked >> "$PYTHON3_LOG"
exit 99
PY
chmod +x "$BIN/python3"
printf '%s\n' "$MB" > "$ART/run-scope-merge-base.txt"
write_authority "$ART" 'src/'
BEFORE=$(hash_repo "$REPO")
OUT1=$(cd "$REPO" && PATH="$BIN:$PATH" PYTHON3_LOG="$PYTHON3_LOG" ARTIFACTS_DIR="$ART" bash "$GATE" 2>&1)
RC1=$?
MID=$(hash_repo "$REPO")
OUT2=$(cd "$REPO" && PATH="$BIN:$PATH" PYTHON3_LOG="$PYTHON3_LOG" ARTIFACTS_DIR="$ART" bash "$GATE" 2>&1)
RC2=$?
AFTER=$(hash_repo "$REPO")
PATHS=$(printf '%s\n' "$OUT1" | awk '/ASCII GATE FAILED/ { p=1; next } p && $0 !~ /^$/ { print }')
if [ "$RC1" -eq 1 ] && [ "$RC2" -eq 1 ] && [ "$OUT1" = "$OUT2" ] \
  && [ "$PATHS" = $'src/new.ts\nsrc/tracked.ts' ] \
  && [ ! -s "$PYTHON3_LOG" ] \
  && [ "$BEFORE" = "$MID" ] && [ "$BEFORE" = "$AFTER" ]; then
  pass "test 2 rejects mapped and unmapped bytes without running a converter"
else
  fail "test 2 rejects mapped and unmapped bytes without running a converter" "rc=$RC1/$RC2 paths=[$PATHS] py=$(cat "$PYTHON3_LOG" 2>/dev/null) output=[$OUT1]"
fi

# Test 3: missing or ambiguous scope fails closed. A valid scope that excludes
# the candidate passes. Repeated runs keep the verdict and the bytes.
REPO="$TMP/t3"
ART="$TMP/t3-art"
mkdir -p "$REPO/src" "$ART/authority"
init_repo "$REPO"
printf 'base\n' > "$REPO/src/candidate.ts"
git -C "$REPO" add src/candidate.ts
git -C "$REPO" commit -qm base
MB=$(git -C "$REPO" rev-parse HEAD)
printf 'changed \342\200\224\n' > "$REPO/src/candidate.ts"
printf '%s\n' "$MB" > "$ART/run-scope-merge-base.txt"

run_twice() {
  local label="$1" expect_rc="$2" expect_grep="$3"
  local before out1 rc1 mid out2 rc2 after
  before=$(hash_repo "$REPO")
  out1=$(cd "$REPO" && ARTIFACTS_DIR="$ART" bash "$GATE" 2>&1)
  rc1=$?
  mid=$(hash_repo "$REPO")
  out2=$(cd "$REPO" && ARTIFACTS_DIR="$ART" bash "$GATE" 2>&1)
  rc2=$?
  after=$(hash_repo "$REPO")
  if [ "$rc1" -eq "$expect_rc" ] && [ "$rc2" -eq "$expect_rc" ] && [ "$out1" = "$out2" ] \
    && grep -q "$expect_grep" <<< "$out1" \
    && [ "$before" = "$mid" ] && [ "$before" = "$after" ]; then
    if [ "$expect_rc" -ne 0 ] && grep -q '^ascii-gate: scan ' <<< "$out1"; then
      fail "$label" "authority error scanned a file: [$out1]"
    else
      pass "$label"
    fi
  else
    fail "$label" "rc=$rc1/$rc2 output=[$out1]"
  fi
}

printf '# WO\n\n## Notes\n\n- no scope heading\n' > "$ART/authority/work-order.md"
seal_hash "$ART"
run_twice "test 3 missing Scope IN fails closed" 1 "scope_authority_missing"

{
  echo "# WO"
  echo "## Scope IN"
  echo '- `src/`'
  echo "## Later Scope IN"
  echo '- `src/`'
} > "$ART/authority/work-order.md"
seal_hash "$ART"
run_twice "test 3 ambiguous Scope IN headings fail closed" 1 "scope_authority_missing"

{
  echo "# WO"
  echo "## Scope IN"
  echo "- this is prose without a path"
} > "$ART/authority/work-order.md"
seal_hash "$ART"
run_twice "test 3 ambiguous Scope IN prose fails closed" 1 "WO Scope IN item is not a path"

rm -f "$ART/authority/work-order.md"
run_twice "test 3 missing work-order fails closed" 1 "scope_authority_missing"

write_authority "$ART" 'docs/'
run_twice "test 3 valid scope excluding the candidate passes" 0 "no changed source files to scan"

# Shipped wiring: one read-only script, Stop 1, generated bundle.
REF="$TMP/ref-gate.sh"
extract_node_script "$LANE" ascii-gate > "$REF"
PARITY=""
mapfile -t LANES < <(find "$DEFAULTS" -maxdepth 1 -name 'bdc-feature-development*.yaml' -printf '%f\n' | LC_ALL=C sort)
for lane in "${LANES[@]}"; do
  candidate="$TMP/${lane}.sh"
  extract_node_script "$DEFAULTS/$lane" ascii-gate > "$candidate"
  cmp -s "$REF" "$candidate" || PARITY+="$lane "
done
EXITS=$(grep -E 'exit [1-9]' "$REF" | grep -vcE '^[[:space:]]*#' || true)
if [ -z "$PARITY" ] && [ "${#LANES[@]}" -eq 13 ] \
  && grep -q 'run-scope-merge-base.txt' "$REF" \
  && ! grep -q 'python3' "$REF" \
  && ! grep -q 'ascii-autofix.py' "$REF" \
  && ! grep -q 'lane_finding' "$REF" \
  && [ "$EXITS" -eq 2 ]; then
  pass "all 13 feature lanes share one read-only ascii-gate script"
else
  fail "all 13 feature lanes share one read-only ascii-gate script" "lanes=${#LANES[@]} parity=[$PARITY] exits=$EXITS"
fi

STOP1=$(grep -rEc '(^  - id: ascii-autofix$|^    depends_on: .*ascii-autofix|python3 .*ascii-autofix[.]py)' --include='bdc-feature-development*.yaml' "$DEFAULTS" || true)
STOP1_BAD=$(printf '%s\n' "$STOP1" | awk -F: '$NF != 0 { print }' || true)
if [ -n "$STOP1" ] && [ -z "$STOP1_BAD" ]; then
  pass "stop 1 feature-lane ascii-autofix wiring count is 0"
else
  fail "stop 1 feature-lane ascii-autofix wiring count is 0" "$STOP1_BAD"
fi

BUNDLE_REPORT=$(python3 - "$BUNDLE" << 'PY'
import sys
path = sys.argv[1]
text = open(path, encoding="utf-8").read()
chunks = [c for c in text.split('\n  "') if c.startswith("bdc-feature-development")]
bad = []
if len(chunks) != 13:
    bad.append("count=%s" % len(chunks))
for chunk in chunks:
    name = chunk.split('"', 1)[0]
    if "id: ascii-autofix" in chunk or "ascii-autofix.py" in chunk:
        bad.append(name + ":converter")
    if "ascii-gate: scan " not in chunk or "run-scope-merge-base.txt" not in chunk:
        bad.append(name + ":contract")
print(" ".join(bad))
PY
)
if [ -z "$BUNDLE_REPORT" ]; then
  pass "generated bundle matches the read-only feature-lane gate"
else
  fail "generated bundle matches the read-only feature-lane gate" "$BUNDLE_REPORT"
fi

echo ""
echo "RESULTS: $PASS passed, $FAIL failed"
[ "$FAIL" -eq 0 ]
