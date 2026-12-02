#!/bin/bash
# Seed the BOT-ONE dev instance for the real bots-sidebar build. Synthetic data only.
#   Orion: one conversation in three segments made by two real harness switches
#          (Alpha -> Beta -> Alpha, through the plugin's harness_switch RPC).
#   Lyra:  a bot from before one-conversation-per-bot, with 12 top-level threads.
#   Vega:  one segment whose context reports 180k tokens (for the cold-cache case).
#   A loose unassigned chat.
# Env: BOT2_ROOT, BOT2_PORT.
set -euo pipefail
umask 077
HERE=$(cd "$(dirname "$0")" && pwd)
ROOT=${BOT2_ROOT:?set BOT2_ROOT}
PORT=${BOT2_PORT:?set BOT2_PORT}
T="$ROOT/bin/tbb"
S="$ROOT/seed"; mkdir -p "$S"
RPC="http://127.0.0.1:$PORT/api/v1/plugins/bots-sidebar/rpc"
rpc() { curl -fsS -X POST -H 'content-type: application/json' --data-binary "$2" "$RPC/$1"; }
json() { node -e "const j=JSON.parse(require('fs').readFileSync(0,'utf8'));console.log($1)"; }
HOST=$($T machine list --json | json "j[0].id")

$T plugin config provider-acp set customAgents "[
  {\"id\":\"alpha\",\"displayName\":\"Alpha Agent\",\"command\":\"node\",\"args\":[\"$HERE/fake-acp-agent.mjs\",\"Alpha\"],\"supportsManualCompaction\":true},
  {\"id\":\"beta\",\"displayName\":\"Beta Agent\",\"command\":\"node\",\"args\":[\"$HERE/fake-acp-agent.mjs\",\"Beta\"],\"supportsManualCompaction\":true}]" >/dev/null

if [ ! -f "$S/project" ]; then
  mkdir -p "$S/synthetic-one"; git -C "$S/synthetic-one" init -q
  git -C "$S/synthetic-one" -c user.name=demo -c user.email=demo@example.invalid commit -q --allow-empty -m init
  $T project create --name "Synthetic Studio" --root "$S/synthetic-one" --machine "$HOST" --json | json j.id > "$S/project"
fi
P=$(cat "$S/project")

mkbot() { # name role color shape expression -> bot id
  rpc bot_create "{\"name\":\"$1\",\"role\":\"$2\",\"hostId\":\"$HOST\",\"avatar\":{\"color\":\"$3\",\"shape\":\"$4\",\"expression\":\"$5\",\"motion\":\"calm\"},\"sectionId\":null,\"linkedProjectIds\":[\"$P\"],\"ownedProjectIds\":[],\"soul\":\"Synthetic demo bot.\",\"memory\":\"- Synthetic data only.\",\"settings\":{}}" | json j.result.id
}
spawn() { # provider title prompt -> thread id
  local id
  id=$($T thread spawn --project "$P" --machine "$HOST" --provider "$1" --title "$2" --prompt "$3" --json | json j.id)
  $T thread wait "$id" --timeout 120s >/dev/null
  echo "$id"
}
turns() { # thread label from to
  local n
  for n in $(seq "$3" "$4"); do
    $T thread tell "$1" "FASTDEMO TURN-$2-$n please check module $n." >/dev/null
    $T thread wait "$1" --timeout 120s >/dev/null
  done
}
spawn_child() { # parent title prompt -> thread id
  local id
  id=$($T thread spawn --project "$P" --machine "$HOST" --provider acp-alpha --parent-thread "$1" --title "$2" --prompt "$3" --json | json j.id)
  $T thread wait "$id" --timeout 120s >/dev/null
  echo "$id"
}
switch() { # source provider -> new thread id
  rpc harness_switch "{\"sourceThreadId\":\"$1\",\"execution\":{\"providerId\":\"$2\",\"model\":\"demo-1\",\"reasoningLevel\":\"medium\"}}" | json j.result.threadId
}

if [ ! -f "$S/orion.tsv" ]; then
  BO=$(mkbot Orion "Frontend designer" "#6d5efc" galet curieux)
  A=$(spawn acp-alpha "Redesign the pricing page" "FASTDEMO TURN-Alpha-1 start on the pricing page.")
  rpc conversation_set_bot "{\"threadId\":\"$A\",\"botId\":\"$BO\"}" >/dev/null
  turns "$A" Alpha 2 6
  B=$(switch "$A" acp-beta); $T thread wait "$B" --timeout 120s >/dev/null
  turns "$B" Beta 1 4
  C=$(switch "$B" acp-alpha); $T thread wait "$C" --timeout 120s >/dev/null
  turns "$C" Alpha2 1 3
  printf 'bot\t%s\nA\t%s\nB\t%s\nC\t%s\n' "$BO" "$A" "$B" "$C" > "$S/orion.tsv"
fi

# Two subagents under Orion's live segment: one still running, one finished.
if [ ! -f "$S/orion-subagents.tsv" ]; then
  C=$(awk -F'\t' '$1=="C"{print $2}' "$S/orion.tsv")
  RUN=$($T thread spawn --project "$P" --machine "$HOST" --provider acp-beta --parent-thread "$C" --title "Audit the pricing copy" --prompt "HOLDDEMO audit the pricing copy." --json | json j.id)
  DONE=$(spawn_child "$C" "Check the plan matrix" "FASTDEMO TURN-Sub-1 check the plan matrix.")
  printf 'running\t%s\ndone\t%s\n' "$RUN" "$DONE" > "$S/orion-subagents.tsv"
fi

if [ ! -f "$S/lyra.tsv" ]; then
  BL=$(mkbot Lyra "Release manager" "#e0612b" squircle heureux)
  : > "$S/lyra.tsv.tmp"
  for n in $(seq 1 12); do
    provider=acp-alpha; [ "$n" -gt 6 ] && provider=acp-beta
    id=$(spawn "$provider" "Release task $n" "FASTDEMO TURN-Rel$n-1 release task $n.")
    rpc conversation_set_bot "{\"threadId\":\"$id\",\"botId\":\"$BL\"}" >/dev/null
    printf '%s\n' "$id" >> "$S/lyra.tsv.tmp"
  done
  mv "$S/lyra.tsv.tmp" "$S/lyra.tsv"
fi

if [ ! -f "$S/vega.tsv" ]; then
  BV=$(mkbot Vega "Research lead" "#1f9d8a" cercle attentif)
  V=$(spawn acp-alpha "Survey the import formats" "FASTDEMO TURN-Vega-1 USAGE-180000 survey the formats.")
  rpc conversation_set_bot "{\"threadId\":\"$V\",\"botId\":\"$BV\"}" >/dev/null
  printf 'bot\t%s\nV\t%s\n' "$BV" "$V" > "$S/vega.tsv"
fi

if [ ! -f "$S/chat" ]; then
  spawn acp-alpha "Which license?" "FASTDEMO TURN-Chat-1 which license fits?" > "$S/chat"
fi
cat "$S/orion.tsv" "$S/orion-subagents.tsv" "$S/vega.tsv"
