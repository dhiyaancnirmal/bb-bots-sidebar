#!/bin/bash
# Synthetic data for the Status/None row frames: a realistic, mostly non-bot sidebar.
# Three scripted ACP agents; devin picks up BB's own logo by id; claude-code and codex get the generic glyph. They stand in for Claude Code, Codex and Devin (ids claude-code, codex, devin), skewed
# toward claude-code as on a real sidebar. Run once on a fresh BOT2_ROOT after the plugin is installed.
set -euo pipefail
umask 077
HERE=$(cd "$(dirname "$0")" && pwd)
export BOT2_ROOT=${BOT2_ROOT:?} BOT2_PORT=${BOT2_PORT:?}
T="$BOT2_ROOT/bin/tbb"; S="$BOT2_ROOT/seed"; mkdir -p "$S"
RPC="http://127.0.0.1:$BOT2_PORT/api/v1/plugins/bots-sidebar/rpc"
rpc() { curl -fsS -X POST -H 'content-type: application/json' --data-binary "$2" "$RPC/$1"; }
json() { node -e "const j=JSON.parse(require('fs').readFileSync(0,'utf8'));console.log($1)"; }
HOST=$($T machine list --json | json "j[0].id")
$T machine rename "$HOST" studio-mac >/dev/null
AG="[{\"id\":\"claude-code\",\"displayName\":\"Claude Code\",\"command\":\"node\",\"args\":[\"$HERE/fake-acp-agent.mjs\",\"Claude\"]},{\"id\":\"codex\",\"displayName\":\"Codex\",\"command\":\"node\",\"args\":[\"$HERE/fake-acp-agent.mjs\",\"Codex\"]},{\"id\":\"devin\",\"displayName\":\"Devin\",\"command\":\"node\",\"args\":[\"$HERE/fake-acp-agent.mjs\",\"Devin\"]}]"
$T plugin config provider-acp set customAgents "$AG" >/dev/null
proj() { mkdir -p "$S/$1"; git -C "$S/$1" init -q; git -C "$S/$1" -c user.name=demo -c user.email=demo@example.invalid commit -q --allow-empty -m init; $T project create --name "$1" --root "$S/$1" --machine "$HOST" --json | json j.id; }
STORE=$(proj storefront); API=$(proj api-gateway); DOCS=$(proj docs-site)
spawn() { $T thread spawn --project "$1" --machine "$HOST" --provider "acp-$2" --title "$3" --prompt "${4:-Say hello.}" --json | json j.id; }
mkbot() { rpc bot_create "{\"name\":\"$1\",\"role\":\"$2\",\"hostId\":\"$HOST\",\"avatar\":{\"color\":\"$3\",\"shape\":\"$4\",\"expression\":\"$5\",\"motion\":\"calm\"},\"sectionId\":null,\"linkedProjectIds\":$6,\"ownedProjectIds\":[],\"soul\":\"Synthetic demo bot.\",\"memory\":\"- Synthetic data only.\",\"settings\":{}}" | json j.result.id; }
ORION=$(mkbot Orion "Frontend designer" "#6d5efc" blob curious "[\"$STORE\"]")
LYRA=$(mkbot Lyra "Release manager" "#e0612b" squircle happy "[\"$API\"]")
BART=$(mkbot "Bartholomew" "Chief of Staff" "#3b93f0" hexagone attentif "[\"$DOCS\"]")
assign() { rpc conversation_set_bot "{\"threadId\":\"$1\",\"botId\":\"$2\"}" >/dev/null; }
ALL=""
add() { ALL="$ALL $1"; }
# bot threads: one settles (pinned), one keeps working, one settles, one fails
O1=$(spawn "$STORE" claude-code "Redesign the cart drawer" "MARKDOWNDEMO redesign."); assign $O1 $ORION; add $O1
O2=$(spawn "$STORE" claude-code "Checkout button states" "HOLDDEMO working."); assign $O2 $ORION
L1=$(spawn "$API" codex "Cut release 2.14" "MARKDOWNDEMO release."); assign $L1 $LYRA; add $L1
L2=$(spawn "$API" claude-code "Rollback script review" "FAILDEMO rollback."); assign $L2 $LYRA
B1=$(spawn "$DOCS" claude-code "Plan the Q1 roadmap" "MARKDOWNDEMO roadmap."); assign $B1 $BART; add $B1
# non-bot threads: claude-code heavy, three projects
i=0
while read -r P A TITLE; do
  [ -z "$P" ] && continue
  case $P in store) PID=$STORE;; api) PID=$API;; *) PID=$DOCS;; esac
  ID=$(spawn "$PID" "$A" "$TITLE"); add "$ID"; i=$((i+1))
done <<'LIST'
store claude-code Coordinator: storefront launch
store claude-code Worker: product grid skeleton
store claude-code Worker: image CDN fix
store claude-code Why is the hero image so heavy?
store codex Review the promo banner PR
store claude-code Worker: cart totals rounding
api claude-code Coordinator: rate limits
api claude-code Worker: token bucket tests
api claude-code Worker: 429 retry headers
api codex Audit the auth middleware
api claude-code Flaky integration test
api devin Migrate logging to structured JSON
docs claude-code Coordinator: docs rewrite
docs claude-code Worker: sidebar nav
docs claude-code Worker: search index
docs codex Which license for the docs?
docs claude-code Broken anchors report
docs devin Port guides to MDX
docs claude-code Worker: changelog page
store devin Upgrade the build toolchain
api codex Explain the retry budget
store claude-code Worker: a11y pass on forms
docs claude-code Worker: link checker
api claude-code Worker: openapi diff
LIST
echo "$i non-bot threads"
# let the scripted turns finish, then mark most as read so they are idle; leave every fourth unread.
n=0
for id in $ALL; do
  $T thread wait "$id" --status idle --timeout 90 >/dev/null 2>&1 || true
  n=$((n+1)); if [ $((n % 4)) -ne 0 ]; then $T thread read "$id" >/dev/null 2>&1 || true; fi
done
$T thread pin "$O1" >/dev/null 2>&1 || true
$T thread pin "$B1" >/dev/null 2>&1 || true
PIN2=$(echo $ALL | cut -d' ' -f6); $T thread pin "$PIN2" >/dev/null 2>&1 || true
printf 'orion=%s\nlyra=%s\no1=%s\no2=%s\nl1=%s\nl2=%s\npin2=%s\n' $ORION $LYRA $O1 $O2 $L1 $L2 $PIN2 > "$S/ids.txt"
echo seeded
