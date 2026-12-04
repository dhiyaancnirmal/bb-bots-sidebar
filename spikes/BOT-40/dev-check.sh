#!/bin/bash
# BOT-40 check on a dev BB on Doji with a real Claude Code reply. Uses BOT-37's dev.sh (own data dir, own
# ports, 127.0.0.1, env -i, logins reached through directory symlinks only). Synthetic bot and facts only.
#
#   dev-check.sh setup     clone this branch and npm ci (detached; log in $ROOT/npm.log)
#   dev-check.sh up        start the dev BB (installs bb-app once) and install the plugin from the clone
#   dev-check.sh seed      create the synthetic bot "Tern"
#   dev-check.sh ask <n>   start conversation n (1: write a fact with memory_update and read it back;
#                          2: a new session that must already know it)
#   dev-check.sh show      bb bots memory, --log
#   dev-check.sh undo <id> undo one journal entry
#   dev-check.sh down      stop the dev BB
#   dev-check.sh clean     stop, then delete $ROOT and the dev sessions Claude kept for it
set -euo pipefail
umask 077
ROOT=${BOT40_ROOT:-$HOME/scratch/bot40}
PORT=47401
BRANCH=bb/bot-40-memory-1-file-backed-memory-per-bot-with-thr_9in3rd2mih
DEV="env BOT37_ROOT=$ROOT/dev BOT37_PORT=$PORT BBAPP_VERSION=0.50.1 bash $ROOT/repo/spikes/BOT-37/dev.sh"
T="$ROOT/dev/bin/tbb"
RPC="http://127.0.0.1:$PORT/api/v1/plugins/bots-sidebar/rpc"
rpc() { curl -fsS -X POST -H 'content-type: application/json' --data-binary "$2" "$RPC/$1"; }
json() { node -e "const j=JSON.parse(require('fs').readFileSync(0,'utf8'));console.log($1)"; }
mkdir -p "$ROOT"

case "${1:-}" in
setup)
  [ -d "$ROOT/repo" ] || git clone -q --depth 1 -b "$BRANCH" https://github.com/dhiyaancnirmal/bb-bots-sidebar "$ROOT/repo"
  git -C "$ROOT/repo" log --oneline -1
  mkdir -p "$ROOT/tmp"
  TMPDIR="$ROOT/tmp" setsid nohup bash -c "cd $ROOT/repo && nice -n 10 npm ci --no-audit --no-fund > $ROOT/npm.log 2>&1; echo EXIT=\$? >> $ROOT/npm.log" > /dev/null 2>&1 < /dev/null &
  sleep 2; echo "npm ci started"
  ;;
up)
  $DEV up
  $DEV install "$ROOT/repo" 2>&1 | tail -3
  ;;
seed)
  HOST=$($T machine list --json | json "j[0].id")
  rpc bot_create "{\"name\":\"Tern\",\"role\":\"Dev check\",\"hostId\":\"$HOST\",\"avatar\":{\"color\":\"#168b75\",\"shape\":\"round\",\"expression\":\"curious\",\"motion\":\"still\"},\"sectionId\":null,\"linkedProjectIds\":[],\"soul\":\"You are Tern, a synthetic bot for a dev check.\",\"memory\":\"- Synthetic data only.\",\"settings\":{}}" | json j.result.id > "$ROOT/bot-id"
  echo "bot $(cat "$ROOT/bot-id")"
  ;;
ask)
  BOT=$(cat "$ROOT/bot-id"); HOST=$($T machine list --json | json "j[0].id")
  PERSONAL=$(rpc bots_list null | json j.result.personalProjectId)
  MODEL=${MODEL:-claude-haiku-5-5}
  case "$2" in
    1) TEXT='Use your memory_update tool (action append) to add this fact to MEMORY.md: "The dev check codeword is TEAL-40." Then call memory_read and reply with the MEMORY.md text it returned, nothing else. Do not use any other memory feature.' ;;
    2) TEXT='Without using any tool, answer from the memory in your instructions: what is the dev check codeword? Reply with the codeword only.' ;;
  esac
  BODY=$(node -e '
    const [bot, host, personal, model, text] = process.argv.slice(1);
    console.log(JSON.stringify({ botId: bot, request: { projectId: personal, providerId: "claude-code", model, reasoningLevel: "low", permissionMode: "accept-edits",
      executionInputSources: { providerId: "explicit", model: "explicit", reasoningLevel: "explicit", permissionMode: "explicit" },
      environment: { type: "host", hostId: host, workspace: { type: "personal" } }, input: [{ type: "text", text, mentions: [] }] } }));
  ' "$BOT" "$HOST" "$PERSONAL" "$MODEL" "$TEXT")
  rpc conversation_create "$BODY" | json j.result.threadId | tee "$ROOT/thread-$2"
  ;;
show)
  BOT=$(cat "$ROOT/bot-id")
  $T bots memory "$BOT"
  echo ---
  $T bots memory "$BOT" --log
  ;;
undo) $T bots memory "$(cat "$ROOT/bot-id")" --undo "$2" ;;
down) $DEV down ;;
clean)
  $DEV down || true
  # Claude Code keeps sessions per working folder; drop the ones this dev BB made.
  for d in "$HOME/.claude/projects/"*; do case "$d" in *scratch-bot40*) rm -rf "$d" ;; esac; done
  rm -rf "$ROOT"
  echo cleaned
  ;;
*) sed -n '2,14p' "$0" >&2; exit 2 ;;
esac
