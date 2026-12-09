#!/usr/bin/env bash
# Compares the Sigstore trusted root built into the runner image (apps/runner/sigstore/trusted_root.json) with the
# current one from Sigstore's TUF repository, or replaces the built-in one.
#   refresh.sh check   exit 1 when they differ, exit 0 when equal, and also exit 0 (with a warning) when Sigstore
#                      cannot be reached, so an outage there does not block a release
#   refresh.sh write   replaces the built-in root with the current one
# Needs cosign and jq. See docs/ci-cd.md, "Signing: custody and rotation".
set -euo pipefail

mode="${1:-check}"
here="$(cd "$(dirname "$0")" && pwd)"
builtin="$here/trusted_root.json"
cache="$(mktemp -d)"
trap 'rm -rf "$cache"' EXIT

if ! TUF_ROOT="$cache" cosign initialize > /dev/null 2>&1; then
  echo "::warning::Sigstore's TUF repository could not be reached; the built-in trusted root was not checked."
  exit 0
fi
current="$(find "$cache" -name trusted_root.json -path '*targets*' | head -n 1)"
if [[ -z "$current" ]]; then
  echo "::warning::cosign initialize did not leave a trusted_root.json in its cache; the built-in trusted root was not checked."
  exit 0
fi

case "$mode" in
  write)
    jq -S . "$current" > "$builtin"
    echo "Replaced $builtin"
    ;;
  check)
    if ! diff <(jq -S . "$builtin") <(jq -S . "$current") > /dev/null; then
      echo "::error::apps/runner/sigstore/trusted_root.json is not Sigstore's current trusted root. Run apps/runner/sigstore/refresh.sh write, commit the result and cut a new runner-v* version (nothing was pushed for this one; do not move its tag)."
      exit 1
    fi
    echo "The built-in trusted root is Sigstore's current one."
    ;;
  *)
    echo "usage: refresh.sh [check|write]" >&2
    exit 2
    ;;
esac
