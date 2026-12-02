#!/bin/bash
# Copy of spikes/BOT-IA/shoot.sh for BOT-IA: it does not call the bots-sidebar RPC (that plugin is disabled on this instance).
# Run a browser script against the BOT-2 dev instance (127.0.0.1 only) in one headless session.
#   spikes/BOT-IA/shoot.sh STEPS.js OUTDIR
# STEPS.js is the body of an async function with: p (page), BASE, OUT, ids {thread titles -> "project/thread"},
# and shot(name) which writes OUTDIR/name.png (lossless).
set -euo pipefail
umask 077
HERE=$(cd "$(dirname "$0")" && pwd)
STEPS=$(cd "$(dirname "$1")" && pwd)/$(basename "$1"); OUT=$2; mkdir -p "$OUT"; OUT=$(cd "$OUT" && pwd)
export BOT2_ROOT=${BOT2_ROOT:-/dev/shm/$USER/BOT-2} BOT2_PORT=${BOT2_PORT:-47331}
BASE=http://127.0.0.1:$BOT2_PORT
MACHINE=$(hostname -f)
THREAD_ARGS=(); [ -n "${BB_THREAD_ID:-}" ] && THREAD_ARGS=(--thread "$BB_THREAD_ID")
IDS=$("$BOT2_ROOT/bin/tbb" thread list --json | node -e '
  const j=JSON.parse(require("fs").readFileSync(0,"utf8")); const o={};
  for (const t of (j.threads||j)) o[t.title]=t.projectId+"/"+t.id; console.log(JSON.stringify(o))')
BOTS={}
OPEN=$(bb browser-automation open --backend local --headless --machine "$MACHINE" "${THREAD_ARGS[@]}" --json)
SID=$(node -e 'console.log(JSON.parse(process.argv[1]).id)' "$OPEN")
echo "$OPEN" | node -e 'const o=JSON.parse(require("fs").readFileSync(0,"utf8"));if(o.previewDirective)console.log(o.previewDirective)'
trap 'bb browser-automation close "$SID" "${THREAD_ARGS[@]}" >/dev/null 2>&1 || true' EXIT
SCRIPT=$(cat <<JS
const BASE = "$BASE", OUT = "$OUT", ids = $IDS, bots = $BOTS;
const p = await browser.getPage("main");
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const shot = async (name) => { await p.screenshot({ path: OUT + "/" + name + ".png", type: "png" }); return name; };
const settle = async () => { for (let i = 0; i < 20; i++) { const t = await p.evaluate(() => document.body.innerText); if (!/Loading/.test(t) && t.length > 20) break; await sleep(500); } await sleep(800); };
const open = async (path) => { await p.goto(BASE + path, { waitUntil: "domcontentloaded", timeout: 30000 }); await settle(); };
$(cat "$STEPS")
JS
)
bb browser-automation run "$SID" "${THREAD_ARGS[@]}" --timeout 118s --script "$SCRIPT" --json | tee "$OUT/.run.json" | node -e 'const o=JSON.parse(require("fs").readFileSync(0,"utf8"));console.log(o.text)'
