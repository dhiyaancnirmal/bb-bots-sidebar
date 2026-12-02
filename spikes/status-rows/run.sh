#!/bin/bash
# spikes/status-rows/run.sh STEPFILE THEME OUTDIR [MODES] [PREFIX] : one theme per run (a run is capped at 120 s).
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
TMP=$(mktemp -d /dev/shm/${USER}/statusrows-steps.XXXXXX); trap 'rm -rf "$TMP"' EXIT
{ cat "$HERE/steps/prelude.js"; sed -e "s/__THEME__/$2/" -e "s/__MODES__/${4:-agent}/" -e "s/__PREFIX__/${5:-}/" "$HERE/steps/$1.js"; } > "$TMP/steps.js"
"$HERE/shoot.sh" "$TMP/steps.js" "$3"
