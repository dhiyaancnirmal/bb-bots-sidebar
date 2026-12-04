#!/bin/bash
# Shared setup for the BOT-49 dev runs (sourced by accept.sh and group-probe.sh): a dev BB
# (spikes/BOT-2/dev.sh) with its own root and ports, the probe and this checkout installed, the scripted
# ACP agent, a worker agent thread $S, a plain worker $W and bot Vega's conversation $A.
set -euo pipefail
umask 077
REPO=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
export BOT49_DIR=${BOT49_DIR:-/dev/shm/$USER/BOT-49}
export BOT2_ROOT=$BOT49_DIR/dev BOT2_PORT=${BOT2_PORT:-47491}
mkdir -p "$BOT49_DIR/seed"; cd "$BOT49_DIR"
DEV="$REPO/spikes/BOT-2/dev.sh"; T="$BOT2_ROOT/bin/tbb"
NODE=${NODE:-$HOME/.local/opt/node/bin/node}
J() { "$NODE" -e "const j=JSON.parse(require('fs').readFileSync(0,'utf8'));console.log($1)"; }

"$DEV" up >/dev/null
ln -sfn "$REPO/node_modules" "$REPO/spikes/BOT-49/probe/node_modules"
"$DEV" install "$REPO/spikes/BOT-49/probe" >/dev/null; rm "$REPO/spikes/BOT-49/probe/node_modules"
"$DEV" install "$REPO" >/dev/null
echo log > probe-mode; : > agent.log; : > probe.log

# The CLI as if run inside thread $1 (an agent's own BB_THREAD_ID).
as() { local id=$1; shift; env -i PATH="$(dirname "$NODE"):/usr/bin:/bin" HOME="$BOT2_ROOT/home" USER="$USER" LANG=C.UTF-8 \
  BB_SERVER_URL=http://127.0.0.1:$BOT2_PORT BB_HOST_DAEMON_PORT=$((BOT2_PORT + 1)) BB_THREAD_ID="$id" BOT49_DIR="$BOT49_DIR" \
  "$NODE" "$BOT2_ROOT/bbapp/node_modules/bb-app/dist/bb.js" "$@"; }
HOST=$($T machine list --json | J "j[0].id")
if [ ! -f seed/ids ]; then
  mkdir -p seed/p && git -C seed/p init -q && git -C seed/p -c user.name=demo -c user.email=demo@example.invalid commit -q --allow-empty -m init
  $T plugin config provider-acp set customAgents "[{\"id\":\"probe\",\"displayName\":\"Probe Agent\",\"command\":\"node\",\"args\":[\"$REPO/spikes/BOT-49/agent.mjs\"]}]" >/dev/null
  P=$($T project create --name "Synthetic Queue" --root "$BOT49_DIR/seed/p" --machine "$HOST" --json | J j.id)
  echo "$P" > seed/ids
fi
P=$(cat seed/ids)
spawn() { $T thread spawn --project "$P" --machine "$HOST" --provider acp-probe --title "$1" --prompt "$2" --json | J j.id; }
S=$(spawn "Worker agent" "TAG:sender-init"); W=$(spawn "Plain worker" "TAG:worker-init"); A=$(spawn "Vega conversation" "TAG:vega-init")
RPC=http://127.0.0.1:$BOT2_PORT/api/v1/plugins/bots-sidebar/rpc
BOT=$(curl -fsS -X POST -H 'content-type: application/json' --data-binary "{\"name\":\"Vega\",\"role\":\"Synthetic reviewer\",\"hostId\":\"$HOST\",\"avatar\":{\"color\":\"#6d5efc\",\"shape\":\"blob\",\"expression\":\"curious\",\"motion\":\"calm\"},\"sectionId\":null,\"linkedProjectIds\":[\"$P\"],\"ownedProjectIds\":[],\"soul\":\"Synthetic demo bot.\",\"memory\":\"- Synthetic data only.\",\"settings\":{}}" "$RPC/bot_create" | J j.result.id)
curl -fsS -X POST -H 'content-type: application/json' --data-binary "{\"threadId\":\"$A\",\"botId\":\"$BOT\"}" "$RPC/conversation_set_bot" >/dev/null
echo "worker agent $S, plain worker $W, Vega's conversation $A"


q() { echo "-- queue of $1 $2"; $T thread queue list "$1" --json | "$NODE" -e 'for (const r of JSON.parse(require("fs").readFileSync(0,"utf8"))) console.log("  ", r.state, "groupWithNext="+r.groupWithNext, "initiator="+r.initiator, "sender="+(r.senderThreadId?"thread":"none"), "plugin="+r.originPluginId, JSON.stringify(r.waitingOn), JSON.stringify(r.content.filter(c=>c.visibility!=="agent-only").map(c=>c.text).join(" ").slice(0,50)))'; }
id() { $T thread queue list "$1" --json | "$NODE" -e 'const t=process.argv[1]; for (const r of JSON.parse(require("fs").readFileSync(0,"utf8"))) if (r.content[0].text.includes(t)) console.log(r.id)' "$2"; }
started() { until grep -q "\"prompt\".*$1" agent.log; do sleep 1; done; sleep 1; }
ended() { until grep -q "\"end\".*$1" agent.log; do sleep 1; done; }

