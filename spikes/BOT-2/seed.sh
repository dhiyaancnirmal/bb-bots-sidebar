#!/bin/bash
# Seed the dev instance with synthetic data only. Idempotent, in two phases:
#   1. always: the scripted ACP agent (spikes/BOT-3/fake-acp-agent.mjs, provider
#      acp-alpha), three git projects and four threads (one unassigned chat). Works with any plugin.
#   2. when the bots-sidebar plugin answers: two bots (Orion, Lyra) and the thread
#      bindings. Runs on a later call too, e.g. after installing the plugin.
set -euo pipefail
umask 077
HERE=$(cd "$(dirname "$0")" && pwd)
ROOT=${BOT2_ROOT:-/dev/shm/$USER/BOT-2}
PORT=${BOT2_PORT:-47331}
T="$ROOT/bin/tbb"
S="$ROOT/seed"; mkdir -p "$S"
RPC="http://127.0.0.1:$PORT/api/v1/plugins/bots-sidebar/rpc"
rpc() { curl -fsS -X POST -H 'content-type: application/json' --data-binary "$2" "$RPC/$1"; }
json() { node -e "const j=JSON.parse(require('fs').readFileSync(0,'utf8'));console.log($1)"; }
HOST=$($T machine list --json | json "j[0].id")

if [ ! -f "$S/threads.tsv" ]; then
  for d in orion lyra notes; do
    mkdir -p "$S/synthetic-$d"; git -C "$S/synthetic-$d" init -q
    git -C "$S/synthetic-$d" -c user.name=demo -c user.email=demo@example.invalid commit -q --allow-empty -m init
  done
  $T plugin config provider-acp set customAgents "[{\"id\":\"alpha\",\"displayName\":\"Alpha Agent\",\"command\":\"node\",\"args\":[\"$HERE/../BOT-3/fake-acp-agent.mjs\",\"Alpha\"]}]" >/dev/null
  PO=$($T project create --name "Synthetic Orion" --root "$S/synthetic-orion" --machine "$HOST" --json | json j.id)
  PL=$($T project create --name "Synthetic Lyra" --root "$S/synthetic-lyra" --machine "$HOST" --json | json j.id)
  PN=$($T project create --name "Synthetic Notes" --root "$S/synthetic-notes" --machine "$HOST" --json | json j.id)
  spawn() { # project title prompt -> id
    $T thread spawn --project "$1" --machine "$HOST" --provider acp-alpha --title "$2" --prompt "$3" --json | json j.id
  }
  {
    printf 'orion\t%s\t%s\t%s\n' "$PO" "$(spawn "$PO" "Tidy the settings page" "Read the settings page and show the tools you use.")" "Tidy the settings page"
    printf 'orion\t%s\t%s\t%s\n' "$PO" "$(spawn "$PO" "Plan the empty state" "MARKDOWNDEMO plan the empty state.")" "Plan the empty state"
    printf 'lyra\t%s\t%s\t%s\n' "$PL" "$(spawn "$PL" "Draft release notes" "Draft the release notes. Show the tools you use.")" "Draft release notes"
    printf 'chat\t%s\t%s\t%s\n' "$PN" "$(spawn "$PN" "Loose chat" "Say hello and show the tools you use.")" "Loose chat"
  } > "$S/threads.tsv.tmp"
  mv "$S/threads.tsv.tmp" "$S/threads.tsv"
  echo "seeded: 3 projects, 4 threads"
fi

if [ ! -f "$S/bots.done" ] && rpc bots_list null >/dev/null 2>&1; then
  PO=$(awk -F'\t' '$1=="orion"{print $2; exit}' "$S/threads.tsv")
  PL=$(awk -F'\t' '$1=="lyra"{print $2; exit}' "$S/threads.tsv")
  mkbot() { # name role color shape expression project -> bot id
    rpc bot_create "{\"name\":\"$1\",\"role\":\"$2\",\"hostId\":\"$HOST\",\"avatar\":{\"color\":\"$3\",\"shape\":\"$4\",\"expression\":\"$5\",\"motion\":\"calm\"},\"sectionId\":null,\"linkedProjectIds\":[\"$6\"],\"ownedProjectIds\":[\"$6\"],\"soul\":\"Synthetic demo bot.\",\"memory\":\"- Synthetic data only.\",\"settings\":{}}" | json j.result.id
  }
  BO=$(mkbot Orion "Frontend designer" "#6d5efc" blob curious "$PO")
  BL=$(mkbot Lyra "Release manager" "#e0612b" squircle happy "$PL")
  while IFS=$'\t' read -r who _ tid _; do
    [ "$who" = chat ] && continue   # stays unassigned: shows under Chats
    [ "$who" = orion ] && bot=$BO || bot=$BL
    rpc conversation_set_bot "{\"threadId\":\"$tid\",\"botId\":\"$bot\"}" >/dev/null
  done < "$S/threads.tsv"
  touch "$S/bots.done"
  echo "seeded: bots Orion and Lyra"
fi
