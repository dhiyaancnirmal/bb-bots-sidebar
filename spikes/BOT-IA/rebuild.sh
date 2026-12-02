#!/bin/bash
# Rebuild and reinstall the prototype on the BOT-2 dev instance (BOT2_ROOT / BOT2_PORT must be exported).
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
cd "$HERE/bb-plugin-botia"
taskset -c 0-15 "$BOT2_ROOT/bin/tbb" plugin build >/dev/null
"$BOT2_ROOT/bin/tbb" plugin install . --yes | tail -1
