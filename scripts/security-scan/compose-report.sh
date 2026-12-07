#!/usr/bin/env bash
# Vendored from thinmansoftware/bdc-ci@v0.1.5 (2913d74a) scripts/security-scan/compose-report.sh
# Edits: none. Only these two header lines were added below the shebang.
# =============================================================================
# bdc-ci: compose-report.sh
# =============================================================================
# Build one caller-owned markdown section from scan outputs.
#
# Env:
#   CALLER_NAME       shopops | lspro-react | scout-service | bdc-harness
#   NOW_UTC           Clock override for scan_at (ISO-8601 UTC or YYYY-MM-DD)
#   RUN_URL           Actions run URL (default local)
#   COMMIT_SHA        Caller commit (default local)
#   OUT_DIR           Scan directory (default security-scan)
#   AUDIT_JSON        Advisory JSON (default $OUT_DIR/audit.json)
#   AUDIT_EXIT_FILE   Advisory exit status file (default $OUT_DIR/audit.exit)
#   MANIFEST_JSON     Manifest JSON (default $OUT_DIR/manifest.json)
#   RUNTIMES_JSONL    Runtime JSON lines (default $OUT_DIR/runtimes.jsonl)
#
# Usage:
#   CALLER_NAME=shopops bash scripts/security-scan/compose-report.sh
#
# Stdout and $OUT_DIR/section.md get the section delimited by
# <!-- scan:<caller> --> ... <!-- /scan:<caller> -->.
# Advisory findings do not fail this script.
# ASCII ONLY. No emojis, no unicode punctuation.
# =============================================================================

set -euo pipefail

CALLER_NAME="${CALLER_NAME:-}"
OUT_DIR="${OUT_DIR:-security-scan}"
RUN_URL="${RUN_URL:-local}"
COMMIT_SHA="${COMMIT_SHA:-local}"
AUDIT_JSON="${AUDIT_JSON:-$OUT_DIR/audit.json}"
AUDIT_EXIT_FILE="${AUDIT_EXIT_FILE:-$OUT_DIR/audit.exit}"
MANIFEST_JSON="${MANIFEST_JSON:-$OUT_DIR/manifest.json}"
RUNTIMES_JSONL="${RUNTIMES_JSONL:-$OUT_DIR/runtimes.jsonl}"
export TZ=UTC

case "$CALLER_NAME" in
  shopops|lspro-react|scout-service|bdc-harness) ;;
  *)
    echo "unsupported caller-name: ${CALLER_NAME:-<empty>}" >&2
    exit 1
    ;;
esac

mkdir -p "$OUT_DIR"

normalize_now() {
  local raw="${NOW_UTC:-}"
  if [ -z "$raw" ]; then
    date -u +%Y-%m-%dT%H:%M:%SZ
    return
  fi
  if [[ "$raw" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}$ ]]; then
    raw="${raw}T00:00:00Z"
  fi
  date -u -d "$raw" +%Y-%m-%dT%H:%M:%SZ
}

SCAN_AT=$(normalize_now)

audit_exit="none"
if [ -f "$AUDIT_EXIT_FILE" ]; then
  audit_exit=$(tr -d '[:space:]' < "$AUDIT_EXIT_FILE")
  if [ -z "$audit_exit" ]; then
    audit_exit="none"
  fi
fi

cell() {
  printf '%s' "$1" | tr '\n\r|' '   '
}

# Fields are joined with the ASCII unit separator (0x1f), not a tab. Bash
# read treats tab as IFS whitespace and collapses consecutive tabs, which
# shifted empty fields into the next column. A non-whitespace IFS character
# keeps every empty field in place.
US=$(printf '\037')

# Classify the advisory JSON before reading rows:
#   ok          a recognized shape (may legitimately hold zero advisories)
#   error       the tool reported an error object (for example ENOAUDIT)
#   unsupported anything else; we cannot tell clean from failed
audit_shape() {
  jq -r '
    if type != "object" then "unsupported"
    elif has("error") then "error"
    elif ((.advisories | type) == "array") then "ok"
    elif ((.vulnerabilities | type) == "object") then "ok"
    elif ((.advisories | type) == "object") then "ok"
    elif length == 0 then "ok"
    elif ([.[] | type] | all(. == "array")) then "ok"
    else "unsupported"
    end
  ' "$AUDIT_JSON"
}

audit_error_detail() {
  jq -r '
    if (.error | type) == "object" then
      ((.error.code // "unknown") | tostring) + ": " + ((.error.summary // .error.message // "") | tostring)
    else
      (.error | tostring)
    end
  ' "$AUDIT_JSON" | tr '\n\r|' '   ' | cut -c1-200
}

# Advisory JSON shapes:
# - npm audit --json: .vulnerabilities object, or legacy .advisories object
# - bun audit --json: registry map of package name -> advisory array
# - fixture: .advisories array
advisory_rows() {
  if [ ! -f "$AUDIT_JSON" ] || [ ! -s "$AUDIT_JSON" ]; then
    return 0
  fi
  if ! jq -e . "$AUDIT_JSON" >/dev/null 2>&1; then
    return 2
  fi
  case "$(audit_shape)" in
    ok) ;;
    *) return 3 ;;
  esac
  jq -r --arg us "$US" '
    def ghsa:
      if (.url // "" | test("GHSA-[A-Za-z0-9-]+")) then
        .url | capture("(?<id>GHSA-[A-Za-z0-9-]+)").id
      else
        empty
      end;
    def rows:
      if ((.advisories | type) == "array") then
        .advisories[]
        | [
            (.severity // "unknown"),
            (.package // .name // "unknown"),
            (.id // .advisory // "unknown" | tostring),
            (.fixed_in // .fixedIn // "unfixed" | tostring)
          ]
      elif ((.vulnerabilities | type) == "object") then
        .vulnerabilities | to_entries[]
        | .value as $v
        | if (($v.via // []) | map(select(type == "object")) | length) > 0 then
            ($v.via // [])[]
            | select(type == "object")
            | [
                (.severity // $v.severity // "unknown"),
                (.name // $v.name // .key // "unknown"),
                (ghsa // (.source // $v.name // "unknown" | tostring)),
                (
                  if ($v.fixAvailable | type) == "object" then
                    ($v.fixAvailable.version // "unfixed" | tostring)
                  elif $v.fixAvailable == true then
                    "available"
                  else
                    "unfixed"
                  end
                )
              ]
          else
            [
              ($v.severity // "unknown"),
              ($v.name // .key // "unknown"),
              ($v.name // .key // "unknown"),
              (
                if ($v.fixAvailable | type) == "object" then
                  ($v.fixAvailable.version // "unfixed" | tostring)
                elif $v.fixAvailable == true then
                  "available"
                else
                  "unfixed"
                end
              )
            ]
          end
      elif ((.advisories | type) == "object") then
        .advisories | to_entries[]
        | .value as $a
        | [
            ($a.severity // "unknown"),
            ($a.module_name // $a.name // "unknown"),
            (
              if (($a.url // "") | test("GHSA-[A-Za-z0-9-]+")) then
                ($a.url | capture("(?<id>GHSA-[A-Za-z0-9-]+)").id)
              else
                ($a.id // .key // "unknown" | tostring)
              end
            ),
            ($a.patched_versions // "unfixed" | tostring)
          ]
      elif ([to_entries[] | select(.value | type == "array")] | length) > 0 then
        to_entries[]
        | select(.value | type == "array")
        | .key as $pkg
        | .value[]
        | select(type == "object")
        | [
            (.severity // "unknown"),
            $pkg,
            (ghsa // (.id // "unknown" | tostring)),
            (
              if ((.patched_versions // .fixed_in // .fixedIn // "") | tostring) != "" then
                (.patched_versions // .fixed_in // .fixedIn | tostring)
              elif (.vulnerable_versions // "") != "" then
                ("unfixed " + .vulnerable_versions)
              else
                "unfixed"
              end
            )
          ]
      else
        empty
      end;
    [rows]
    | sort_by(
        (.[0] | if . == "critical" then 0
                elif . == "high" then 1
                elif . == "moderate" then 2
                elif . == "low" then 3
                elif . == "info" then 4
                else 5 end),
        .[1],
        .[2]
      )
    | .[]
    | map(tostring | gsub($us; " "))
    | join($us)
  ' "$AUDIT_JSON"
}

SECTION="$OUT_DIR/section.md"
{
  printf '<!-- scan:%s -->\n' "$CALLER_NAME"
  printf 'scan_at: %s\n' "$SCAN_AT"
  printf 'run_url: %s\n' "$RUN_URL"
  printf 'commit: %s\n' "$COMMIT_SHA"
  printf 'audit_exit: %s\n' "$audit_exit"
  printf '\n'
  printf '### Advisories\n\n'
  parse_rc=0
  rows=$(advisory_rows) || parse_rc=$?
  if [ "$parse_rc" -eq 2 ]; then
    printf 'Advisory output was not valid JSON. audit_exit=%s\n' "$audit_exit"
  elif [ "$parse_rc" -eq 3 ]; then
    if [ "$(audit_shape)" = "error" ]; then
      printf 'ADVISORY COLLECTION FAILED: the audit tool reported an error (%s). audit_exit=%s. No advisory result was collected; this is not a clean scan.\n' "$(audit_error_detail)" "$audit_exit"
    else
      printf 'ADVISORY COLLECTION FAILED: the audit output has an unsupported shape. audit_exit=%s. No advisory result was collected; this is not a clean scan.\n' "$audit_exit"
    fi
  elif [ "$parse_rc" -ne 0 ]; then
    printf 'ADVISORY COLLECTION FAILED: advisory parsing exited %s. audit_exit=%s. No advisory result was collected; this is not a clean scan.\n' "$parse_rc" "$audit_exit"
  elif [ -z "$rows" ] && [ "$audit_exit" != "0" ] && [ "$audit_exit" != "none" ]; then
    printf 'ADVISORY COLLECTION FAILED: the audit exited %s but reported no advisories. No advisory result was collected; this is not a clean scan.\n' "$audit_exit"
  elif [ -z "$rows" ]; then
    printf 'No advisories at or above the recorded audit level.\n'
  else
    printf '| Severity | Package | Advisory | Fixed in |\n'
    printf '| --- | --- | --- | --- |\n'
    while IFS="$US" read -r severity package advisory fixed_in; do
      [ -z "${severity}${package}${advisory}${fixed_in}" ] && continue
      printf '| %s | %s | %s | %s |\n' \
        "$(cell "$severity")" \
        "$(cell "$package")" \
        "$(cell "$advisory")" \
        "$(cell "$fixed_in")"
    done <<< "$rows"
  fi
  printf '\n'
  printf '### Manifest\n\n'
  if [ -f "$MANIFEST_JSON" ] && jq -e . "$MANIFEST_JSON" >/dev/null 2>&1; then
    printf '| Name | Version | Lockfile | Direct dependencies | Direct devDependencies | Findings |\n'
    printf '| --- | --- | --- | --- | --- | --- |\n'
    jq -r '[
        (.name // "unknown"),
        (.version // "unknown"),
        (.lockfile // "unknown"),
        (.direct_dependencies // 0 | tostring),
        (.direct_dev_dependencies // 0 | tostring),
        ((.findings // []) | join(", "))
      ] | map(tostring | gsub($us; " ")) | join($us)' --arg us "$US" "$MANIFEST_JSON" | while IFS="$US" read -r name version lockfile deps devs findings; do
      if [ -z "$findings" ]; then
        findings="none"
      fi
      printf '| %s | %s | %s | %s | %s | %s |\n' \
        "$(cell "$name")" \
        "$(cell "$version")" \
        "$(cell "$lockfile")" \
        "$(cell "$deps")" \
        "$(cell "$devs")" \
        "$(cell "$findings")"
    done
  else
    printf 'Manifest data missing.\n'
  fi
  printf '\n'
  printf '### Runtimes\n\n'
  if [ -f "$RUNTIMES_JSONL" ] && [ -s "$RUNTIMES_JSONL" ]; then
    printf '| Runtime | Version | Major | EOL | Status | File |\n'
    printf '| --- | --- | --- | --- | --- | --- |\n'
    while IFS= read -r line || [ -n "$line" ]; do
      [ -z "$line" ] && continue
      if ! printf '%s' "$line" | jq -e . >/dev/null 2>&1; then
        continue
      fi
      printf '%s' "$line" | jq -r '[
          (.runtime // "unknown"),
          (.version // ""),
          (.major // ""),
          (.eol // ""),
          (.status // "UNKNOWN"),
          (.file // "")
        ] | map(tostring | gsub($us; " ")) | join($us)' --arg us "$US" | while IFS="$US" read -r runtime version major eol status file; do
        printf '| %s | %s | %s | %s | %s | %s |\n' \
          "$(cell "$runtime")" \
          "$(cell "$version")" \
          "$(cell "$major")" \
          "$(cell "$eol")" \
          "$(cell "$status")" \
          "$(cell "$file")"
      done
    done < "$RUNTIMES_JSONL"
  else
    printf 'No declared runtimes.\n'
  fi
  printf '<!-- /scan:%s -->\n' "$CALLER_NAME"
} > "$SECTION"

cat "$SECTION"
