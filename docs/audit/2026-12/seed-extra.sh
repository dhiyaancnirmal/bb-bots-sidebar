#!/bin/bash
set -euo pipefail
umask 077
export BOT2_ROOT=${BOT2_ROOT:-/dev/shm/$USER/BOT-2} BOT2_PORT=${BOT2_PORT:-47331}
ROOT=$BOT2_ROOT; PORT=$BOT2_PORT; T="$ROOT/bin/tbb"; S="$ROOT/seed"
RPC="http://127.0.0.1:$PORT/api/v1/plugins/bots-sidebar/rpc"
rpc() { curl -fsS -X POST -H 'content-type: application/json' --data-binary "$2" "$RPC/$1"; }
json() { node -e "const j=JSON.parse(require('fs').readFileSync(0,'utf8'));console.log($1)"; }
HOST=$($T machine list --json | json "j[0].id")
PO=$(awk -F'\t' '$1=="orion"{print $2;exit}' $S/threads.tsv); PL=$(awk -F'\t' '$1=="lyra"{print $2;exit}' $S/threads.tsv); PN=$(awk -F'\t' '$1=="chat"{print $2;exit}' $S/threads.tsv)
spawn() { $T thread spawn --project "$1" --machine "$HOST" --provider acp-alpha --title "$2" --prompt "$3" ${4:+--parent-thread $4} --json | json j.id; }
bots=$(rpc bots_list null)
bid() { echo "$bots" | node -e "const j=JSON.parse(require('fs').readFileSync(0,'utf8'));console.log(j.result.bots.find(b=>b.name==='$1').id)"; }
mkbot() { rpc bot_create "{\"name\":\"$1\",\"role\":\"$2\",\"hostId\":\"$HOST\",\"avatar\":{\"color\":\"$3\",\"shape\":\"$4\",\"expression\":\"$5\",\"motion\":\"$7\"},\"sectionId\":null,\"linkedProjectIds\":[\"$6\"],\"ownedProjectIds\":[],\"soul\":\"You are $1, $2. Synthetic demo bot.\",\"memory\":\"- Synthetic data only.\",\"settings\":{}}" | json j.result.id; }
ATLAS=$(mkbot Atlas "Backend engineer" "#3b93f0" hexagone attentif "$PO" calm)
MIRA=$(mkbot Mira "Research analyst" "#3ecf8e" nuage curieux "$PL" playful)
JUNO=$(mkbot Juno "QA lead" "#f0b429" fantome excite "$PN" calm)
KAI=$(mkbot Kai "Docs writer" "#e152b0" meduse timide "$PN" still)
echo bots: $ATLAS $MIRA $JUNO $KAI
ORION=$(bid Orion); LYRA=$(bid Lyra)
assign() { rpc conversation_set_bot "{\"threadId\":\"$1\",\"botId\":\"$2\"}" >/dev/null; }
# nested: parent -> child -> grandchild
A1=$(spawn "$PO" "Refactor auth middleware" "Read the auth middleware and show the tools you use."); assign $A1 $ATLAS
A2=$(spawn "$PO" "Add rate limit tests" "MARKDOWNDEMO rate limit tests." $A1)
A3=$(spawn "$PO" "Fix flaky retry case" "Read the retry helper." $A2)
A4=$(spawn "$PO" "Migrate session store" "Show the tools you use."); assign $A4 $ATLAS
M1=$(spawn "$PL" "Competitor pricing scan" "MARKDOWNDEMO summarise pricing."); assign $M1 $MIRA
M2=$(spawn "$PL" "Interview synthesis" "Show tools."); assign $M2 $MIRA
J1=$(spawn "$PN" "Regression sweep v2.4" "Run npm test and show tools."); assign $J1 $JUNO
J2=$(spawn "$PN" "Triage crash reports" "SLOWDEMO triage."  $J1)
K1=$(spawn "$PN" "Changelog for 2.4" "MARKDOWNDEMO changelog."); assign $K1 $KAI
O3=$(spawn "$PO" "Sidebar density review" "MARKDOWNDEMO density."); assign $O3 $ORION
O4=$(spawn "$PO" "Tokens cleanup" "Show tools." $O3)
# unassigned chats in various projects
spawn "$PL" "Quick question about licensing" "Say hello." >/dev/null
spawn "$PN" "Scratch: regex for slugs" "MARKDOWNDEMO regex." >/dev/null
spawn "$PO" "Why is CI slow?" "Show tools." >/dev/null
# sections
rpc section_create '{"name":"Engineering"}' >/dev/null
# slow live thread for activity badge
spawn "$PN" "Live: long running import" "SLOWDEMO long import." >/dev/null || true
echo done
