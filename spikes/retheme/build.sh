#!/usr/bin/env bash
# build.sh <name> [lightInk darkInk]: tokens.css (+ generated dither) + structure.css -> <name>/theme.css, and install into the dev instance.
set -euo pipefail
cd "$(dirname "$0")"; n=$1
{ cat "$n/tokens.css"; [ -n "${2:-}" ] && ~/.local/opt/node/bin/node gen-dither.mjs "$2" "$3"; cat "$n/structure.css"; } > "$n/theme.css"
d=$(/dev/shm/dnirmal/RETHEME/bin/tbb theme dir); mkdir -p "$d/$n"; cp "$n/theme.css" "$d/$n/theme.css"; wc -c "$n/theme.css"
