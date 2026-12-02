#!/bin/bash
# Frame of today's sidebar: spikes/BOT-IA/baseline.sh <dark|light> <outdir>. Switches the dev instance back to bots-sidebar first.
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
"$BOT2_ROOT/bin/tbb" settings ui set sidebar.threadListProvider bots-sidebar/bot-projects >/dev/null
TMP=$(mktemp -d "${TMPDIR:-/dev/shm/$USER}/botia-steps.XXXXXX"); trap 'rm -rf "$TMP"' EXIT
{ cat "$HERE/steps/prelude.js"; sed "s/__THEME__/$1/" "$HERE/steps/baseline.js"; } > "$TMP/steps.js"
"$HERE/shoot.sh" "$TMP/steps.js" "$2"
