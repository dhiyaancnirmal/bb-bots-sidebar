#!/bin/bash
# Synthetic data for the View menu frames. Run once on a fresh BOT2_ROOT after the plugin is installed.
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
$T plugin config provider-acp set customAgents "[{\"id\":\"alpha\",\"displayName\":\"Alpha Agent\",\"command\":\"node\",\"args\":[\"$HERE/fake-acp-agent.mjs\",\"Alpha\"]}]" >/dev/null
proj() { mkdir -p "$S/$1"; git -C "$S/$1" init -q; git -C "$S/$1" -c user.name=demo -c user.email=demo@example.invalid commit -q --allow-empty -m init; $T project create --name "$1" --root "$S/$1" --machine "$HOST" --json | json j.id; }
STORE=$(proj storefront); API=$(proj api-gateway); DOCS=$(proj docs-site); MOBILE=$(proj mobile-app); SCRATCH=$(proj scratch-notes)
spawn() { $T thread spawn --project "$1" --machine "$HOST" --provider acp-alpha --title "$2" --prompt "$3" ${4:+--parent-thread $4} --json | json j.id; }
mkbot() { rpc bot_create "{\"name\":\"$1\",\"role\":\"$2\",\"hostId\":\"$HOST\",\"avatar\":{\"color\":\"$3\",\"shape\":\"$4\",\"expression\":\"$5\",\"motion\":\"calm\"},\"sectionId\":null,\"linkedProjectIds\":$6,\"ownedProjectIds\":$7,\"soul\":\"Synthetic demo bot.\",\"memory\":\"- Synthetic data only.\",\"settings\":{}}" | json j.result.id; }
ORION=$(mkbot Orion "Frontend designer" "#6d5efc" blob curious "[\"$STORE\",\"$DOCS\"]" "[\"$STORE\"]")
LYRA=$(mkbot Lyra "Release manager" "#e0612b" squircle happy "[\"$API\"]" "[\"$API\"]")
MIRA=$(mkbot Mira "Research analyst" "#3ecf8e" nuage curieux "[\"$DOCS\"]" "[]")
ATLAS=$(mkbot "Bartholomew" "Chief of Staff" "#3b93f0" hexagone attentif "[\"$MOBILE\"]" "[\"$MOBILE\"]")
EMBER=$(mkbot Ember "Support triage" "#e152b0" meduse timide "[\"$API\"]" "[]")
assign() { rpc conversation_set_bot "{\"threadId\":\"$1\",\"botId\":\"$2\"}" >/dev/null; }
# storefront (Orion owns it)
O1=$(spawn "$STORE" "Redesign the cart drawer" "MARKDOWNDEMO redesign the cart drawer."); assign $O1 $ORION
spawn "$STORE" "Cart drawer: empty state" "Say hello." "$O1" >/dev/null
spawn "$STORE" "Why is the hero image so heavy?" "Show the tools you use." >/dev/null
# docs-site: Orion is a member and asks a question here
O2=$($T thread spawn --project "$DOCS" --machine "$HOST" --provider acp-alpha --permission-mode accept-edits --title "Docs sidebar audit" --prompt "ASKDEMO audit the docs sidebar." --json | json j.id); assign $O2 $ORION
M1=$(spawn "$DOCS" "Competitor docs scan" "MARKDOWNDEMO scan."); assign $M1 $MIRA
spawn "$DOCS" "Which license for the docs?" "Say hello." >/dev/null
# api-gateway (Lyra owns it)
L1=$(spawn "$API" "Cut release 2.14" "HOLDDEMO cut the release."); assign $L1 $LYRA
L2=$(spawn "$API" "Draft release notes" "MARKDOWNDEMO release notes."); assign $L2 $LYRA
E1=$(spawn "$API" "Customer export failed" "FAILDEMO export."); assign $E1 $EMBER
# mobile-app
A1=$(spawn "$MOBILE" "Plan the Q1 roadmap" "MARKDOWNDEMO roadmap."); assign $A1 $ATLAS
spawn "$MOBILE" "Why is CI slow?" "Show the tools you use." >/dev/null
# scratch-notes (hidden in BB)
spawn "$SCRATCH" "Regex for slugs" "MARKDOWNDEMO regex." >/dev/null
$T thread pin "$O1" >/dev/null 2>&1 || true
$T settings ui set sidebar.hiddenGroups "[\"project:$SCRATCH\"]" >/dev/null
printf 'orion=%s\nlyra=%s\nmira=%s\natlas=%s\nember=%s\nl2=%s\nm1=%s\no1=%s\n' $ORION $LYRA $MIRA $ATLAS $EMBER $L2 $M1 $O1 > "$S/ids.txt"
echo seeded
