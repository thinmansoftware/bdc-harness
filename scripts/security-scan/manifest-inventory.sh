#!/usr/bin/env bash
# Vendored from thinmansoftware/bdc-ci@v0.1.5 (2913d74a) scripts/security-scan/manifest-inventory.sh
# Edits: none. Only these two header lines were added below the shebang.
# =============================================================================
# bdc-ci: manifest-inventory.sh
# =============================================================================
# Record the package manifest for one working directory.
#
# Env:
#   WORKING_DIRECTORY   Directory that contains package.json (default ".")
#   PACKAGE_MANAGER     npm or bun (default npm)
#   OUT_DIR             Directory for manifest.json (default security-scan)
#
# Usage:
#   WORKING_DIRECTORY=shopops-api bash scripts/security-scan/manifest-inventory.sh
#   bash scripts/security-scan/manifest-inventory.sh shopops-api
#
# Stdout: the manifest JSON object.
# An absent npm lockfile records finding lockfile_missing and exits 0.
# If OUT_DIR/findings.txt already contains lockfile_missing (the workflow
# writes that line before npm install can create a lockfile), that finding
# is kept and the lockfile is reported absent.
# ASCII ONLY. No emojis, no unicode punctuation.
# =============================================================================

set -euo pipefail

WD="${1:-${WORKING_DIRECTORY:-.}}"
PM="${PACKAGE_MANAGER:-npm}"
OUT_DIR="${OUT_DIR:-security-scan}"

case "$PM" in
  npm|bun) ;;
  *)
    echo "unsupported package-manager: $PM" >&2
    exit 1
    ;;
esac

mkdir -p "$OUT_DIR"

pkg_json="$WD/package.json"
name="unknown"
version="unknown"
direct_deps=0
direct_dev_deps=0
findings='[]'

if [ -f "$pkg_json" ]; then
  name=$(jq -r '.name // "unknown"' "$pkg_json")
  version=$(jq -r '.version // "unknown"' "$pkg_json")
  direct_deps=$(jq '.dependencies // {} | length' "$pkg_json")
  direct_dev_deps=$(jq '.devDependencies // {} | length' "$pkg_json")
else
  findings=$(jq -nc --argjson cur "$findings" '$cur + ["package_json_missing"]')
fi

pre_lockfile_missing=0
if [ -f "$OUT_DIR/findings.txt" ] && grep -qx 'lockfile_missing' "$OUT_DIR/findings.txt"; then
  pre_lockfile_missing=1
fi

lockfile="absent"
lock_name=""
if [ "$PM" = "bun" ]; then
  if [ -f "$WD/bun.lock" ]; then
    lockfile="present"
    lock_name="bun.lock"
  elif [ -f "$WD/bun.lockb" ]; then
    lockfile="present"
    lock_name="bun.lockb"
  fi
elif [ "$pre_lockfile_missing" -eq 1 ]; then
  findings=$(jq -nc --argjson cur "$findings" '$cur + ["lockfile_missing"] | unique')
else
  if [ -f "$WD/package-lock.json" ]; then
    lockfile="present"
    lock_name="package-lock.json"
  elif [ -f "$WD/npm-shrinkwrap.json" ]; then
    lockfile="present"
    lock_name="npm-shrinkwrap.json"
  else
    findings=$(jq -nc --argjson cur "$findings" '$cur + ["lockfile_missing"]')
  fi
fi

jq -nc \
  --arg name "$name" \
  --arg version "$version" \
  --arg package_manager "$PM" \
  --arg lockfile "$lockfile" \
  --arg lockfile_name "$lock_name" \
  --argjson direct_dependencies "$direct_deps" \
  --argjson direct_dev_dependencies "$direct_dev_deps" \
  --argjson findings "$findings" \
  '{
    name: $name,
    version: $version,
    package_manager: $package_manager,
    lockfile: $lockfile,
    lockfile_name: $lockfile_name,
    direct_dependencies: $direct_dependencies,
    direct_dev_dependencies: $direct_dev_dependencies,
    findings: $findings
  }' | tee "$OUT_DIR/manifest.json"
