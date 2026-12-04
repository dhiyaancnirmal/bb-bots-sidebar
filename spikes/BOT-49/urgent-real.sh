#!/bin/bash
# BOT-49 on a real harness: a Claude Code lead runs a turn of several tool calls on a dev BB on Doji
# (spikes/BOT-39/dev.sh with its own root and port, 127.0.0.1 only; the CLIs use the machine's own logins
# through directory links). While the turn runs, a sender thread sends a plain `bb bots message`, a plain
# `bb thread tell` (BB's default steer mode) and `bb bots message --urgent stop-work`. Prints the lead's
# event log: the urgent one must land inside the running turn, the other two after it.
#   spikes/BOT-49/urgent-real.sh [--down]      Env: MODEL (default: the provider's Haiku model)
set -euo pipefail
umask 077
REPO=$(cd "$(dirname "$0")/../.." && pwd)
export BOT37_ROOT=${BOT37_ROOT:-$HOME/scratch/bot49/dev} BOT37_PORT=${BOT37_PORT:-47495}
DEV="$REPO/spikes/BOT-39/dev.sh"; T="$BOT37_ROOT/bin/tbb"; NODE=${NODE:-$(command -v node)}
OUT=${OUT:-$HOME/scratch/bot49/run}; mkdir -p "$OUT/seed"; cd "$OUT"
J() { "$NODE" -e "const j=JSON.parse(require('fs').readFileSync(0,'utf8'));console.log($1)"; }
as() { local id=$1; shift; env -i PATH="$(dirname "$NODE"):/usr/bin:/bin" HOME="$BOT37_ROOT/home" USER="$USER" LANG=C.UTF-8 \
  BB_SERVER_URL=http://127.0.0.1:$BOT37_PORT BB_HOST_DAEMON_PORT=$((BOT37_PORT + 1)) BB_THREAD_ID="$id" \
  "$NODE" "$BOT37_ROOT/bbapp/node_modules/bb-app/dist/bb.js" "$@"; }

"$DEV" up >/dev/null
"$DEV" install "$REPO" >/dev/null
HOST=$($T machine list --json | J "j[0].id")
if [ ! -f seed/project ]; then
  mkdir -p seed/p && git -C seed/p init -q && git -C seed/p -c user.name=demo -c user.email=demo@example.invalid commit -q --allow-empty -m init
  $T project create --name "Synthetic Urgent" --root "$OUT/seed/p" --machine "$HOST" --json | J j.id > seed/project
fi
P=$(cat seed/project)
MODEL=${MODEL:-$($T provider models claude-code --json | J "(j.models ?? j).map(m => m.id ?? m).find(id => /haiku/i.test(id))")}
spawn() { $T thread spawn --project "$P" --machine "$HOST" --provider claude-code --model "$MODEL" --permission-mode full --title "$1" --prompt "$2" --json | J j.id; }

S=$(spawn "Sender agent" "Reply with the single word ready. Use no tools.")
$T thread wait "$S" --status idle --timeout 3m >/dev/null
L=$(spawn "Lead" "Run these three shell commands one at a time, each as its own Bash tool call, in this order: \`node -e \"setTimeout(() => console.log('step-1'), 20000)\"\`, then the same with step-2, then the same with step-3. Each takes 20 seconds; wait for it. After each one, write one line saying which step finished. Follow any message that arrives while you work.")
echo "model $MODEL, sender $S, lead $L"
# Wait until the first command has finished and the turn is still running.
until $T thread log "$L" --json | "$NODE" -e 'const e=JSON.parse(require("fs").readFileSync(0,"utf8")); process.exit(e.some(x=>x.type==="item/completed"&&x.data?.item?.type==="commandExecution"&&/step-1/.test(x.data.item.command)&&x.data.item.status==="completed")?0:1)'; do sleep 2; done
echo "== $(date +%T) step-1 finished; sending while the turn runs"
as "$S" bots message "$L" "PLAIN-1: when you are free, reply PLAIN-1-SEEN."
as "$S" thread tell "$L" "PLAIN-2 (default steer): when you are free, reply PLAIN-2-SEEN." || true
as "$S" bots message "$L" "URGENT-1: stop now. Do not run any further step. Reply only URGENT-1-SEEN." --urgent stop-work
echo "== queue right after the sends"
$T thread queue list "$L" --json | "$NODE" -e 'for (const r of JSON.parse(require("fs").readFileSync(0,"utf8"))) console.log("  ", r.state, "initiator="+r.initiator, JSON.stringify(r.waitingOn), JSON.stringify(r.content.filter(c=>c.visibility!=="agent-only").map(c=>c.text).join(" ").slice(0,60)))'
for _ in $(seq 1 90); do
  [ "$($T thread show "$L" --json | J j.status)" = idle ] && [ "$($T thread queue list "$L" --json | J j.length)" = 0 ] && break; sleep 2
done
$T thread log "$L" --json > lead-events.json
echo "== lead event log, $L"
"$NODE" "$REPO/spikes/BOT-49/events.cjs" lead-events.json
if [ "${1:-}" = --down ]; then "$DEV" down >/dev/null; echo "dev instance down"; fi
