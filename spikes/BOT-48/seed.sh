#!/bin/bash
# BOT-48 dev seed: synthetic bots only. Chief of Staff, Orion, Vega, Atlas and Lyra, each with one Claude Code
# (Haiku 5.5) conversation started through the plugin, so the first turn already has the bot's tools.
# Usage: BOT37_ROOT=... BOT37_PORT=... spikes/BOT-48/seed.sh
set -euo pipefail
umask 077
ROOT=${BOT37_ROOT:?}; PORT=${BOT37_PORT:?}
T="$ROOT/bin/tbb"; S="$ROOT/seed"; mkdir -p "$S"
RPC="http://127.0.0.1:$PORT/api/v1/plugins/bots-sidebar/rpc"
rpc() { curl -fsS -X POST -H 'content-type: application/json' --data-binary "$2" "$RPC/$1"; }
json() { node -e "const j=JSON.parse(require('fs').readFileSync(0,'utf8'));console.log($1)"; }
HOST=$($T machine list --json | json "j[0].id")
if [ ! -f "$S/project" ]; then
  mkdir -p "$S/synthetic-studio"; git -C "$S/synthetic-studio" init -q
  git -C "$S/synthetic-studio" -c user.name=demo -c user.email=demo@example.invalid commit -q --allow-empty -m init
  $T project create --name "Synthetic Studio" --root "$S/synthetic-studio" --machine "$HOST" --json | json j.id > "$S/project"
fi
P=$(cat "$S/project")
mkbot() { # name role color shape expression -> id
  rpc bot_create "{\"name\":\"$1\",\"role\":\"$2\",\"hostId\":\"$HOST\",\"avatar\":{\"color\":\"$3\",\"shape\":\"$4\",\"expression\":\"$5\",\"motion\":\"calm\"},\"sectionId\":null,\"linkedProjectIds\":[\"$P\"],\"soul\":\"Synthetic demo bot. Keep replies to one or two sentences.\",\"memory\":\"- Synthetic data only.\",\"settings\":{}}" | json j.result.id
}
start() { # bot-id prompt -> thread id
  local body
  body=$(node -e 'const [p,h,t]=process.argv.slice(1);console.log(JSON.stringify({botId:process.argv[4],makeMain:true,request:{projectId:p,providerId:"claude-code",model:"claude-haiku-5-5",reasoningLevel:"low",permissionMode:"full",executionInputSources:{providerId:"explicit",model:"explicit",reasoningLevel:"explicit",permissionMode:"explicit"},environment:{type:"project-default"},input:[{type:"text",text:t,mentions:[]}]}}))' "$P" "$HOST" "$2" "$1")
  rpc conversation_create "$body" | json j.result.threadId
}
if [ ! -f "$S/bots.tsv" ]; then
  {
    for row in "Chief of Staff|Chief|#3b82f6|round|calm" "Orion|Frontend designer|#6d5efc|blob|curious" "Vega|Payments|#d946ef|squircle|focused" "Atlas|Research|#10b981|round|happy" "Lyra|Release manager|#e0612b|squircle|happy"; do
      IFS='|' read -r name role color shape expr <<<"$row"
      printf '%s\t%s\n' "$name" "$(mkbot "$name" "$role" "$color" "$shape" "$expr")"
    done
  } > "$S/bots.tsv"
fi
id() { awk -F'\t' -v n="$1" '$1==n{print $2}' "$S/bots.tsv"; }
echo "project $P"; cat "$S/bots.tsv"
[ "${1:-}" = start ] || exit 0
CHIEF=$(id "Chief of Staff")
start "$CHIEF" "Say hello in one sentence. Do not run tools." > "$S/chief.thread"
start "$(id Lyra)" "Use bot_raise to mark task DEMO-7 done: summary \"Release notes for 2.14 published\", proof \"/srv/demo/release-notes.png\". First call it with leftOut \"Android changelog not written\" and quote the tool's answer in one line. Then call it again with leftOut as an empty string and quote that answer in one line." > "$S/lyra.thread"
start "$(id Orion)" "Do these in order and quote each tool or command answer in one line. 1) Use bot_raise to mark DEMO-8 done: summary \"Settings page redesign shipped\", proof \"/srv/demo/settings.png\", leftOut \"\". 2) Use bot_raise to mark DEMO-9 stuck: tried \"Two layouts for the billing page\", needed \"Which plan names to show\". 3) If that was refused, do exactly what the refusal says (message the Chief of Staff with bb bots message, naming DEMO-9), then mark DEMO-9 stuck again. 4) Finally ask me, with your question tool, whether the billing page should use the dark or light header, and wait." > "$S/orion.thread"
start "$(id Vega)" "Run: bb bots message $CHIEF \"DEMO-11: the payment sandbox rejects every test card; can you get the sandbox keys?\". Then use bot_raise to mark DEMO-11 stuck: tried \"Three test cards and a fresh sandbox\", needed \"Sandbox API keys\". Quote both answers in one line each." > "$S/vega.thread"
start "$(id Atlas)" "Ask me, with your question tool, which of two sources to trust for the market sizing: the 2025 survey or the analyst report. Wait for my answer." > "$S/atlas.thread"
for f in chief lyra orion vega atlas; do printf '%s %s\n' "$f" "$(cat "$S/$f.thread")"; done
