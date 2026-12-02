#!/bin/bash
# run.sh <script.js> [KEY=value ...]: substitute placeholders (SHOTNAME, DELTA, PAUSE,
# TURNTAG, DIR, SHOTDIR) and run the script in a bb browser-automation session.
# Env: BOTONE_SID (session id from `bb browser-automation open --backend local --headless --json`),
# BOTONE_SHOTS (default /dev/shm/$USER/BOT-ONE/shots), BB_THREAD_ID.
set -euo pipefail
JS=$(cat "$1"); shift
SHOTS=${BOTONE_SHOTS:-/dev/shm/$USER/BOT-ONE/shots}; mkdir -p "$SHOTS"
JS=${JS//SHOTDIR/$SHOTS}
for kv in "$@"; do JS=${JS//${kv%%=*}/${kv#*=}}; done
bb browser-automation run "${BOTONE_SID:?}" --thread "${BB_THREAD_ID:?}" --timeout 120s --script "$JS" --json |
  node -e 'const o=JSON.parse(require("fs").readFileSync(0,"utf8"));console.log(o.text||JSON.stringify(o))'
