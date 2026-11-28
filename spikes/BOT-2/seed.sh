#!/bin/bash
# Seed the dev instance with synthetic data only: two git projects, a scripted
# ACP agent (spikes/BOT-3/fake-acp-agent.mjs), two bots and a few threads.
# Idempotent: skips when a bot named Orion already exists.
set -euo pipefail
umask 077
HERE=$(cd "$(dirname "$0")" && pwd)
ROOT=${BOT2_ROOT:-/dev/shm/$USER/BOT-2}
PORT=${BOT2_PORT:-47331}
T="$ROOT/bin/tbb"
RPC="http://127.0.0.1:$PORT/api/v1/plugins/bots-sidebar/rpc"
rpc() { curl -fsS -X POST -H 'content-type: application/json' --data-binary "$2" "$RPC/$1"; }
json() { node -e "const j=JSON.parse(require('fs').readFileSync(0,'utf8'));console.log($1)"; }

if rpc bots_list null | json "j.result.bots.map(b=>b.name).includes('Orion')" | grep -q true; then echo "already seeded"; exit 0; fi

HOST=$($T machine list --json | json "j[0].id")
S="$ROOT/seed"; mkdir -p "$S"
for d in orion lyra; do
  mkdir -p "$S/synthetic-$d"; git -C "$S/synthetic-$d" init -q
  git -C "$S/synthetic-$d" -c user.name=demo -c user.email=demo@example.invalid commit -q --allow-empty -m init
done
$T plugin config provider-acp set customAgents "[{\"id\":\"alpha\",\"displayName\":\"Alpha Agent\",\"command\":\"node\",\"args\":[\"$HERE/../BOT-3/fake-acp-agent.mjs\",\"Alpha\"]}]" >/dev/null
PO=$($T project create --name "Synthetic Orion" --root "$S/synthetic-orion" --machine "$HOST" --json | json j.id)
PL=$($T project create --name "Synthetic Lyra" --root "$S/synthetic-lyra" --machine "$HOST" --json | json j.id)

mkbot() { # name role color shape expression project
  rpc bot_create "{\"name\":\"$1\",\"role\":\"$2\",\"hostId\":\"$HOST\",\"avatar\":{\"color\":\"$3\",\"shape\":\"$4\",\"expression\":\"$5\",\"motion\":\"calm\"},\"sectionId\":null,\"linkedProjectIds\":[\"$6\"],\"ownedProjectIds\":[\"$6\"],\"soul\":\"Synthetic demo bot.\",\"memory\":\"- Synthetic data only.\",\"settings\":{}}" | json j.result.id
}
BO=$(mkbot Orion "Frontend designer" "#6d5efc" blob curious "$PO")
BL=$(mkbot Lyra "Release manager" "#e0612b" squircle happy "$PL")

spawn() { # project title prompt bot
  local id
  id=$($T thread spawn --project "$1" --machine "$HOST" --provider acp-alpha --title "$2" --prompt "$3" --json | json j.id)
  rpc conversation_set_bot "{\"threadId\":\"$id\",\"botId\":\"$4\"}" >/dev/null
  echo "$id"
}
spawn "$PO" "Tidy the settings page" "Read the settings page and show the tools you use." "$BO" >/dev/null
spawn "$PO" "Plan the empty state" "MARKDOWNDEMO plan the empty state." "$BO" >/dev/null
spawn "$PL" "Draft release notes" "Draft the release notes. Show the tools you use." "$BL" >/dev/null
echo "seeded: bots $BO $BL"
