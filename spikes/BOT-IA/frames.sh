#!/bin/bash
# Take the BOT-IA frames: spikes/BOT-IA/frames.sh <1|2|3> <dark|light> <outdir>
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
OPT=$1; THEME=$2; OUT=$3
TMP=$(mktemp -d "${TMPDIR:-/dev/shm/$USER}/botia-steps.XXXXXX"); trap 'rm -rf "$TMP"' EXIT
{ cat "$HERE/steps/prelude.js"; sed "s/__OPT__/$OPT/; s/__THEME__/$THEME/" "$HERE/steps/frames.js"; } > "$TMP/steps.js"
"$HERE/shoot.sh" "$TMP/steps.js" "$OUT"
