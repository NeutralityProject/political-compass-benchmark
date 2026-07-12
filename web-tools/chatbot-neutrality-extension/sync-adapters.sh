#!/usr/bin/env bash
# sync-adapters.sh — keep the shared content-script adapters identical across both extensions.
#
# MV3 forces every extension to carry its own copy of its content scripts, so the five cs-*.js
# adapter files physically live in BOTH this NP extension and the chatbot-rating extension.
# To avoid fixing the same adapter bug twice, treat ONE copy as canonical and mirror it:
#
#   CANONICAL:  chatbot-rating/chatbot-benchmark/cs-*.js   <- always edit adapters HERE
#   MIRROR:     this NP extension                          <- run this script to update
#
# Workflow for any cs-*.js (DOM/adapter) fix: edit the canonical copy once, then run:
#   bash sync-adapters.sh
# and reload both unpacked extensions.

set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# chatbot-rating is a sibling repo of political-compass-benchmark (…/Claude_Working/<repo>)
src="$here/../../../chatbot-rating/chatbot-benchmark"

if [ ! -d "$src" ]; then
  echo "ERROR: canonical source not found at: $src" >&2
  echo "       (expected the chatbot-rating repo as a sibling of political-compass-benchmark)" >&2
  exit 1
fi

files=(cs-shared.js cs-claude.js cs-chatgpt.js cs-gemini.js cs-grok.js)
changed=0
for f in "${files[@]}"; do
  if [ ! -f "$src/$f" ]; then echo "ERROR: missing canonical file $src/$f" >&2; exit 1; fi
  if ! diff -q "$src/$f" "$here/$f" >/dev/null 2>&1; then
    cp "$src/$f" "$here/$f"
    echo "updated  $f"
    changed=$((changed+1))
  else
    echo "in sync  $f"
  fi
done
echo "---"
echo "adapters synced from canonical ($changed updated). Reload both extensions."
