#!/bin/bash
# Seed a three-segment synthetic conversation on the BOT-ONE dev instance:
#   A (Alpha agent): $TURNS_A turns, every 20th with a 2,000-line command output
#   B (Beta agent):  $TURNS_B turns
#   C (Alpha agent): the live segment; its first message is the handoff
# then link A -> B -> C with the botone spike plugin. Synthetic data only.
# Env: BOT2_ROOT, TURNS_A (default 200), TURNS_B (default 20).
set -euo pipefail
umask 077
HERE=$(cd "$(dirname "$0")" && pwd)
ROOT=${BOT2_ROOT:?set BOT2_ROOT}
T="$ROOT/bin/tbb"
S="$ROOT/seed"; mkdir -p "$S"
TURNS_A=${TURNS_A:-200}
TURNS_B=${TURNS_B:-20}
json() { node -e "const j=JSON.parse(require('fs').readFileSync(0,'utf8'));console.log($1)"; }
HOST=$($T machine list --json | json "j[0].id")

$T plugin config provider-acp set customAgents "[
  {\"id\":\"alpha\",\"displayName\":\"Alpha Agent\",\"command\":\"node\",\"args\":[\"$HERE/fake-acp-agent.mjs\",\"Alpha\"]},
  {\"id\":\"beta\",\"displayName\":\"Beta Agent\",\"command\":\"node\",\"args\":[\"$HERE/fake-acp-agent.mjs\",\"Beta\"]}]" >/dev/null

if [ ! -f "$S/project" ]; then
  mkdir -p "$S/synthetic-one"; git -C "$S/synthetic-one" init -q
  git -C "$S/synthetic-one" -c user.name=demo -c user.email=demo@example.invalid commit -q --allow-empty -m init
  $T project create --name "Synthetic One" --root "$S/synthetic-one" --machine "$HOST" --json | json j.id > "$S/project"
fi
P=$(cat "$S/project")

segment() { # name provider turns first-prompt -> thread id on stdout
  local id n msg
  id=$($T thread spawn --project "$P" --machine "$HOST" --provider "$2" --title "$1" --prompt "$4" --json | json j.id)
  $T thread wait "$id" --timeout 120s >/dev/null
  for n in $(seq 2 "$3"); do
    msg="FASTDEMO TURN-$1-$n please check module $n."
    [ $((n % 20)) -eq 0 ] && msg="$msg LONGDEMO"
    $T thread tell "$id" "$msg" >/dev/null
    $T thread wait "$id" --timeout 120s >/dev/null
  done
  echo "$id"
}

A=$(segment SegA acp-alpha "$TURNS_A" "FASTDEMO TURN-SegA-1 start the conversation.")
B=$(segment SegB acp-beta "$TURNS_B" "FASTDEMO TURN-SegB-1 Continue from the earlier segment.")
C=$(segment SegC acp-alpha 3 "FASTDEMO TURN-SegC-1 Continue from the earlier segment (handoff).")
$T botone link "$A" "$B" "Alpha → Beta · handoff" >/dev/null
$T botone link "$B" "$C" "Beta → Alpha · handoff" >/dev/null
printf 'A\t%s\nB\t%s\nC\t%s\nP\t%s\n' "$A" "$B" "$C" "$P" | tee "$S/segments.tsv"
