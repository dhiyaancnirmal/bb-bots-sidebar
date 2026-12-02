#!/bin/bash
# spikes/view-menu/run.sh STEPFILE THEME OUTDIR [MODES] : one theme per run (a run is capped at 120 s).
# TELL_THREAD=<thread id> sends it a message TELL_AFTER seconds (default 30) after the run starts (reorder frames).
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
TMP=$(mktemp -d /dev/shm/${USER}/viewmenu-steps.XXXXXX); trap 'rm -rf "$TMP"' EXIT
{ cat "$HERE/steps/prelude.js"; sed -e "s/__THEME__/$2/" -e "s/__MODES__/${4:-agent}/" -e "s/__WATCH__/${WATCH:-Bartholomew}/" "$HERE/steps/$1.js"; } > "$TMP/steps.js"
if [ -n "${TELL_THREAD:-}" ]; then ( sleep "${TELL_AFTER:-30}"; "$BOT2_ROOT/bin/tbb" thread tell "$TELL_THREAD" "Say hello." >/dev/null 2>&1 ) & fi
"$HERE/shoot.sh" "$TMP/steps.js" "$3"
