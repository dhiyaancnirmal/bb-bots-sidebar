#!/bin/bash
# spikes/subagents/run.sh PREFIX THEME OUTDIR [MODES] : one theme per run, against the BOT-2 dev instance.
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
TMP=$(mktemp -d /dev/shm/${USER}/subagent-steps.XXXXXX); trap 'rm -rf "$TMP"' EXIT
{ cat "$HERE/../view-menu/steps/prelude.js"; sed -e "s/__PREFIX__/$1/" -e "s/__THEME__/$2/" -e "s/__MODES__/${4:-agent,project}/" "$HERE/frames.js"; } > "$TMP/steps.js"
"$HERE/../view-menu/shoot.sh" "$TMP/steps.js" "$3"
