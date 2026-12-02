#!/bin/bash
# Subagent frames: the View-menu seed plus threads that bots spawned under their conversations.
# Run once on a fresh BOT2_ROOT after the plugin is installed. Synthetic data only.
#   Bartholomew (Chief of Staff, owns mobile-app) spawns two subagents from "Plan the Q1 roadmap":
#   one still working in docs-site, a project Bartholomew is not in, and one idle in mobile-app.
#   Orion's "Cart drawer: empty state" (spawned under "Redesign the cart drawer") comes from the base seed.
set -euo pipefail
umask 077
HERE=$(cd "$(dirname "$0")" && pwd)
export BOT2_ROOT=${BOT2_ROOT:?} BOT2_PORT=${BOT2_PORT:?}
"$HERE/../view-menu/seed.sh"
T="$BOT2_ROOT/bin/tbb"
json() { node -e "const j=JSON.parse(require('fs').readFileSync(0,'utf8'));console.log($1)"; }
HOST=$($T machine list --json | json "j[0].id")
ids() { $T thread list --json | node -e 'const j=JSON.parse(require("fs").readFileSync(0,"utf8"));const t=(j.threads||j).find(t=>t.title===process.argv[1]);console.log(t.projectId+" "+t.id)' "$1"; }
read -r MOBILE A1 <<<"$(ids "Plan the Q1 roadmap")"
read -r DOCS _ <<<"$(ids "Docs sidebar audit")"
$T thread spawn --project "$DOCS" --machine "$HOST" --provider acp-alpha --title "Audit the release checklist" --prompt "HOLDDEMO audit the checklist." --parent-thread "$A1" --json >/dev/null
$T thread spawn --project "$MOBILE" --machine "$HOST" --provider acp-alpha --title "Collect crash logs" --prompt "Say hello." --parent-thread "$A1" --json >/dev/null
echo "seeded subagents under $A1"
