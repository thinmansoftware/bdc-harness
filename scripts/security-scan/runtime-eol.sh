#!/usr/bin/env bash
# Vendored from thinmansoftware/bdc-ci@v0.1.5 (2913d74a) scripts/security-scan/runtime-eol.sh
# Edits: none. Only these two header lines were added below the shebang.
# =============================================================================
# bdc-ci: runtime-eol.sh
# =============================================================================
# Classify declared Node and Bun runtimes.
#
# Env:
#   NOW_UTC            Clock override. ISO-8601 UTC or YYYY-MM-DD.
#                      Default: current UTC time.
#   EOL_OFFLINE        Set to 1 to skip the endoflife.date fetch and use the
#                      fallback table only.
#   RUNTIME_EOL_JSON   Fallback table path. Default: runtime-eol.json beside
#                      this script.
#   OUT_DIR            Directory for runtimes.jsonl (default security-scan)
#
# Usage:
#   EOL_OFFLINE=1 NOW_UTC=2026-09-23T00:00:00Z \
#     bash scripts/security-scan/runtime-eol.sh path/Dockerfile
#   bash scripts/security-scan/runtime-eol.sh "Dockerfile,package.json"
#
# Arguments are repository-relative paths. Commas and repeated arguments are
# both accepted. Empty input writes no runtimes and exits 0.
#
# Stdout: one JSON object per runtime.
# Status is EOL_PASSED, EOL_WITHIN_90D, OK, or UNKNOWN.
# EOL and UNKNOWN are findings: the script still exits 0.
# Exit 1 only when a listed runtime file is missing.
# ASCII ONLY. No emojis, no unicode punctuation.
# =============================================================================

set -euo pipefail

SCRIPT_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
FALLBACK="${RUNTIME_EOL_JSON:-$SCRIPT_DIR/runtime-eol.json}"
OUT_DIR="${OUT_DIR:-security-scan}"
export TZ=UTC

if [ ! -f "$FALLBACK" ]; then
  echo "runtime EOL fallback table not found: $FALLBACK" >&2
  exit 1
fi

mkdir -p "$OUT_DIR"
JSONL="$OUT_DIR/runtimes.jsonl"
: > "$JSONL"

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

NOW_NORM=$(normalize_now)
NOW_DAY=$(date -u -d "$NOW_NORM" +%Y-%m-%d)
NOW_EPOCH=$(date -u -d "${NOW_DAY}T00:00:00Z" +%s)

EOL_MAP=$(mktemp)
cleanup() {
  rm -f "$EOL_MAP"
}
trap cleanup EXIT

load_eol_map() {
  if [ "${EOL_OFFLINE:-}" = "1" ]; then
    jq '.node' "$FALLBACK" > "$EOL_MAP"
    return
  fi
  local tmp
  tmp=$(mktemp)
  if curl -fsS --max-time 10 -o "$tmp" "https://endoflife.date/api/nodejs.json" \
      && jq -e 'type == "array"' "$tmp" >/dev/null 2>&1; then
    jq 'map(select(.eol | type == "string") | {(.cycle | tostring): .eol}) | add // {}' \
      "$tmp" > "$EOL_MAP"
    rm -f "$tmp"
    return
  fi
  rm -f "$tmp"
  jq '.node' "$FALLBACK" > "$EOL_MAP"
}

load_eol_map

classify_node() {
  local major="$1"
  local eol status days eol_epoch
  eol=$(jq -r --arg m "$major" '.[$m] // empty' "$EOL_MAP")
  if [ -z "$eol" ]; then
    printf '%s\t%s\n' "UNKNOWN" ""
    return
  fi
  eol_epoch=$(date -u -d "${eol}T00:00:00Z" +%s)
  days=$(( (eol_epoch - NOW_EPOCH) / 86400 ))
  if [ "$days" -lt 0 ]; then
    status="EOL_PASSED"
  elif [ "$days" -le 90 ]; then
    status="EOL_WITHIN_90D"
  else
    status="OK"
  fi
  printf '%s\t%s\n' "$status" "$eol"
}

emit() {
  local line="$1"
  printf '%s\n' "$line" | tee -a "$JSONL"
}

emit_record() {
  local runtime="$1" major="$2" version="$3" eol="$4" status="$5" file="$6" source="$7"
  local line
  line=$(jq -nc \
    --arg runtime "$runtime" \
    --arg major "$major" \
    --arg version "$version" \
    --arg eol "$eol" \
    --arg status "$status" \
    --arg file "$file" \
    --arg source "$source" \
    '{runtime:$runtime, major:$major, version:$version, eol:$eol, status:$status, file:$file, source:$source}')
  emit "$line"
}

first_major() {
  local raw="$1"
  if [[ "$raw" =~ ([0-9]+) ]]; then
    printf '%s\n' "${BASH_REMATCH[1]}"
    return 0
  fi
  return 1
}

parse_dockerfile() {
  local file="$1"
  local found=0 line image tag name major version status eol classified
  while IFS= read -r line || [ -n "$line" ]; do
    line=${line%$'\r'}
    [[ "$line" =~ ^[[:space:]]*# ]] && continue
    [[ "$line" =~ ^[[:space:]]*[Ff][Rr][Oo][Mm][[:space:]]+(.+)$ ]] || continue
    image="${BASH_REMATCH[1]}"
    image=$(printf '%s' "$image" | sed -E 's/[[:space:]]+[Aa][Ss][[:space:]].*$//')
    image=$(printf '%s' "$image" | sed -E 's/^--platform=[^[:space:]]+[[:space:]]+//')
    image=${image%%[[:space:]]*}
    image=${image%%@*}
    name="${image%%:*}"
    if [ "$image" = "$name" ]; then
      tag=""
    else
      tag="${image#*:}"
    fi
    case "$name" in
      node)
        found=1
        major=""
        version="$tag"
        if [[ "$tag" =~ ^([0-9]+) ]]; then
          major="${BASH_REMATCH[1]}"
          classified=$(classify_node "$major")
          status="${classified%%$'\t'*}"
          eol="${classified#*$'\t'}"
        else
          status="UNKNOWN"
          eol=""
        fi
        emit_record "node" "$major" "$version" "$eol" "$status" "$file" "dockerfile"
        ;;
      oven/bun)
        found=1
        version="${tag%%-*}"
        emit_record "bun" "" "$version" "" "UNKNOWN" "$file" "dockerfile"
        ;;
    esac
  done < "$file"
  if [ "$found" -eq 0 ]; then
    emit_record "unknown" "" "" "" "UNKNOWN" "$file" "dockerfile"
  fi
}

parse_nvmrc() {
  local file="$1"
  local raw major status eol classified
  raw=$(sed -n 's/[[:space:]]//g; /^$/d; p; q' "$file")
  raw=${raw#v}
  major=""
  if [[ "$raw" =~ ^([0-9]+) ]]; then
    major="${BASH_REMATCH[1]}"
    classified=$(classify_node "$major")
    status="${classified%%$'\t'*}"
    eol="${classified#*$'\t'}"
  else
    status="UNKNOWN"
    eol=""
  fi
  emit_record "node" "$major" "$raw" "$eol" "$status" "$file" "nvmrc"
}

parse_package_json() {
  local file="$1"
  local engines major status eol classified
  engines=$(jq -r '.engines.node // empty' "$file")
  major=""
  if [ -z "$engines" ]; then
    emit_record "node" "" "" "" "UNKNOWN" "$file" "package.json"
    return
  fi
  if major=$(first_major "$engines"); then
    classified=$(classify_node "$major")
    status="${classified%%$'\t'*}"
    eol="${classified#*$'\t'}"
  else
    status="UNKNOWN"
    eol=""
  fi
  emit_record "node" "$major" "$engines" "$eol" "$status" "$file" "package.json"
}

FILES=()
for arg in "$@"; do
  IFS=',' read -ra parts <<< "$arg"
  for part in "${parts[@]}"; do
    part="${part#"${part%%[![:space:]]*}"}"
    part="${part%"${part##*[![:space:]]}"}"
    if [ -n "$part" ]; then
      FILES+=("$part")
    fi
  done
done

if [ "${#FILES[@]}" -eq 0 ]; then
  exit 0
fi

for file in "${FILES[@]}"; do
  if [ ! -f "$file" ]; then
    echo "runtime file not found: $file" >&2
    exit 1
  fi
done

for file in "${FILES[@]}"; do
  base=$(basename "$file")
  if [ "$base" = "package.json" ]; then
    parse_package_json "$file"
  elif [ "$base" = ".nvmrc" ]; then
    parse_nvmrc "$file"
  else
    parse_dockerfile "$file"
  fi
done
