#!/usr/bin/env bash
# Regression tests for hunk-scoped ASCII gate behavior.

set -uo pipefail

ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/../../../.." && pwd)
MAINTAINED_LANE="$ROOT/.archon/workflows/defaults/bdc-feature-development.yaml"
LEGACY_LANE="$ROOT/.archon/workflows/defaults/bdc-bug-fix.yaml"
AUTOFIX_LANE="$ROOT/.archon/workflows/defaults/bdc-harness-ascii-autofix-01.yaml"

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

TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT

MAINTAINED_GATE="$TMP/maintained-ascii-gate.sh"
LEGACY_GATE="$TMP/legacy-ascii-gate.sh"
LEGACY_AUTOFIX="$TMP/legacy-ascii-autofix.sh"
extract_node_script "$MAINTAINED_LANE" ascii-gate > "$MAINTAINED_GATE"
extract_node_script "$LEGACY_LANE" ascii-gate > "$LEGACY_GATE"
extract_node_script "$AUTOFIX_LANE" ascii-autofix > "$LEGACY_AUTOFIX"

write_src_authority() {
  local art="$1"
  mkdir -p "$art/authority"
  {
    echo "# WO"
    echo
    echo "## Scope IN"
    echo
    echo '- `src/`'
    echo
    echo "## Scope OUT"
    echo
    echo '- `vendor/`'
  } > "$art/authority/work-order.md"
  local sum
  sum=$(sha256sum "$art/authority/work-order.md" | awk '{print $1}')
  printf '{"specHash":"sha256:%s"}\n' "$sum" > "$art/authority/run-authority.json"
}

hash_repo() {
  local repo="$1"
  (
    cd "$repo" || exit 1
    find . -path ./.git -prune -o -type f -print | LC_ALL=C sort | while IFS= read -r f; do
      sha256sum "$f"
    done
  )
}

setup_repo() {
  local repo="$1" artifacts="$2"
  mkdir -p "$repo/src" "$artifacts"
  git -C "$repo" init -q
  git -C "$repo" config user.email test@example.com
  git -C "$repo" config user.name test
  printf 'const start = 1;\n' > "$repo/src/legacy.ts"
  git -C "$repo" add src/legacy.ts
  git -C "$repo" commit -qm baseline
  printf 'const start = 1;\n// legacy \342\200\224 debt\n' > "$repo/src/legacy.ts"
  git -C "$repo" add src/legacy.ts
  git -C "$repo" commit -qm 'legacy non-ascii before run'
  git -C "$repo" update-ref refs/remotes/origin/main HEAD
  git -C "$repo" rev-parse HEAD > "$artifacts/run-scope-sha.txt"
  git -C "$repo" rev-parse HEAD > "$artifacts/run-scope-merge-base.txt"
  write_src_authority "$artifacts"
}

run_maintained_gate() {
  local repo="$1" artifacts="$2"
  (cd "$repo" && ARTIFACTS_DIR="$artifacts" bash "$MAINTAINED_GATE" 2>&1)
}

run_legacy_gate() {
  local repo="$1"
  (cd "$repo" && BASE_BRANCH=main bash "$LEGACY_GATE" 2>&1)
}

REPO="$TMP/changed-repo"
ARTIFACTS="$TMP/changed-artifacts"
setup_repo "$REPO" "$ARTIFACTS"
printf 'const start = 1;\n// legacy \342\200\224 debt\nconst added = 2;\n' > "$REPO/src/legacy.ts"
BEFORE=$(hash_repo "$REPO")
OUT=$(run_maintained_gate "$REPO" "$ARTIFACTS")
RC=$?
AFTER=$(hash_repo "$REPO")
if [ "$RC" -ne 0 ] && grep -q 'ASCII GATE FAILED' <<< "$OUT" && grep -q 'src/legacy.ts' <<< "$OUT" && [ "$BEFORE" = "$AFTER" ]; then
  pass "feature gate whole-file fails a changed in-scope file without rewriting"
else
  fail "feature gate whole-file fails a changed in-scope file without rewriting" "rc=$RC output=[$OUT]"
fi

REPO="$TMP/rename-repo"
ARTIFACTS="$TMP/rename-artifacts"
setup_repo "$REPO" "$ARTIFACTS"
git -C "$REPO" mv src/legacy.ts src/renamed.ts
BEFORE=$(hash_repo "$REPO")
OUT=$(run_maintained_gate "$REPO" "$ARTIFACTS")
RC=$?
AFTER=$(hash_repo "$REPO")
if [ "$RC" -ne 0 ] && grep -q 'ASCII GATE FAILED' <<< "$OUT" && grep -q 'src/renamed.ts' <<< "$OUT" && [ "$BEFORE" = "$AFTER" ]; then
  pass "feature gate whole-file fails a renamed in-scope file without rewriting"
else
  fail "feature gate whole-file fails a renamed in-scope file without rewriting" "rc=$RC output=[$OUT]"
fi

REPO="$TMP/new-repo"
ARTIFACTS="$TMP/new-artifacts"
setup_repo "$REPO" "$ARTIFACTS"
printf 'export const arrow = "\342\206\222";\n' > "$REPO/src/new.ts"
BEFORE=$(hash_repo "$REPO")
OUT=$(run_maintained_gate "$REPO" "$ARTIFACTS")
RC=$?
AFTER=$(hash_repo "$REPO")
if [ "$RC" -ne 0 ] && grep -q 'ASCII GATE FAILED' <<< "$OUT" && grep -q 'src/new.ts' <<< "$OUT" && [ "$BEFORE" = "$AFTER" ]; then
  pass "feature gate whole-file fails an untracked in-scope file without rewriting"
else
  fail "feature gate whole-file fails an untracked in-scope file without rewriting" "rc=$RC output=[$OUT]"
fi

REPO="$TMP/legacy-pass-repo"
ARTIFACTS="$TMP/legacy-pass-artifacts"
setup_repo "$REPO" "$ARTIFACTS"
printf 'const start = 1;\n// legacy \342\200\224 debt\nconst added = 2;\n' > "$REPO/src/legacy.ts"
OUT=$(run_legacy_gate "$REPO")
RC=$?
if [ "$RC" -eq 0 ] && grep -q 'ascii-gate PASS' <<< "$OUT"; then
  pass "legacy gate ignores pre-existing non-ASCII outside added hunks"
else
  fail "legacy gate ignores pre-existing non-ASCII outside added hunks" "rc=$RC output=[$OUT]"
fi

REPO="$TMP/legacy-fail-repo"
ARTIFACTS="$TMP/legacy-fail-artifacts"
setup_repo "$REPO" "$ARTIFACTS"
printf 'const start = 1;\n// legacy \342\200\224 debt\nconst added = "\342\200\224";\n' > "$REPO/src/legacy.ts"
OUT=$(run_legacy_gate "$REPO")
RC=$?
if [ "$RC" -ne 0 ] \
  && grep -q 'ASCII GATE FAILED' <<< "$OUT" \
  && grep -q 'src/legacy.ts:3:const added' <<< "$OUT" \
  && ! grep -q 'legacy .* debt' <<< "$OUT"; then
  pass "legacy gate reports only added non-ASCII lines"
else
  fail "legacy gate reports only added non-ASCII lines" "rc=$RC output=[$OUT]"
fi

REPO="$TMP/legacy-new-repo"
ARTIFACTS="$TMP/legacy-new-artifacts"
setup_repo "$REPO" "$ARTIFACTS"
printf 'export const arrow = "\342\206\222";\n' > "$REPO/src/new.ts"
OUT=$(run_legacy_gate "$REPO")
RC=$?
if [ "$RC" -ne 0 ] && grep -q 'ASCII GATE FAILED' <<< "$OUT" && grep -q 'src/new.ts' <<< "$OUT"; then
  pass "legacy gate whole-file scans untracked new files"
else
  fail "legacy gate whole-file scans untracked new files" "rc=$RC output=[$OUT]"
fi

REPO="$TMP/legacy-rename-repo"
ARTIFACTS="$TMP/legacy-rename-artifacts"
setup_repo "$REPO" "$ARTIFACTS"
git -C "$REPO" mv src/legacy.ts src/renamed.ts
OUT=$(run_legacy_gate "$REPO")
RC=$?
if [ "$RC" -eq 0 ] && grep -q 'ascii-gate PASS' <<< "$OUT"; then
  pass "legacy gate does not whole-file scan tracked renames"
else
  fail "legacy gate does not whole-file scan tracked renames" "rc=$RC output=[$OUT]"
fi

AUTOFIX_REPO="$TMP/autofix-repo"
AUTOFIX_ARTIFACTS="$TMP/autofix-artifacts"
mkdir -p "$AUTOFIX_REPO" "$AUTOFIX_ARTIFACTS"
git -C "$AUTOFIX_REPO" init -q
printf 'src/legacy.ts\n' > "$AUTOFIX_ARTIFACTS/run-changed-source-files.txt"
OUT=$(cd "$AUTOFIX_REPO" && ARTIFACTS_DIR="$AUTOFIX_ARTIFACTS" bash "$LEGACY_AUTOFIX" 2>&1)
RC=$?
if [ "$RC" -eq 0 ] && grep -q 'WARN' <<< "$OUT" && grep -q 'skipping' <<< "$OUT"; then
  pass "legacy ascii-autofix warns and skips when script is absent"
else
  fail "legacy ascii-autofix warns and skips when script is absent" "rc=$RC output=[$OUT]"
fi

echo ""
echo "RESULTS: $PASS passed, $FAIL failed"
[ "$FAIL" -eq 0 ]
