#!/bin/bash
# spikes/view-menu/run.sh STEPFILE THEME OUTDIR : one theme per run (a run is capped at 120 s).
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
TMP=$(mktemp -d /dev/shm/${USER}/viewmenu-steps.XXXXXX); trap 'rm -rf "$TMP"' EXIT
{ cat "$HERE/steps/prelude.js"; sed "s/__THEME__/$2/" "$HERE/steps/$1.js"; } > "$TMP/steps.js"
"$HERE/shoot.sh" "$TMP/steps.js" "$3"
