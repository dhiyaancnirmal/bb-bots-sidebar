#!/bin/bash
# Build the reference page: the Library components rendered against OpenBot's own CSS (fetched unmodified from
# nightly-labs/openbot) and the synthetic fixture. Output: $REF_OUT (default /dev/shm/$USER/BOT-10/ref).
#   reference.sh build            fetch the CSS (once), bundle the page, write the fixture's files next to it
#   reference.sh serve [port]     serve $REF_OUT on 127.0.0.1 (default 47443) until Ctrl+C
set -euo pipefail
umask 077
HERE=$(cd "$(dirname "$0")" && pwd)
export REF_OUT=${REF_OUT:-/dev/shm/$USER/BOT-10/ref}
RAW=https://raw.githubusercontent.com/nightly-labs/openbot/main
case "${1:-}" in
build)
  mkdir -p "$REF_OUT/src"
  # OpenBot's load order: tokens, light tokens, primitives, action menu, files, then the renderer's library.css.
  for f in packages/brand/src/tokens.css packages/brand/src/tokens-light.css packages/ui/src/styles/primitives.css \
           packages/ui/src/styles/action-menu.css packages/ui/src/features/files/files.css \
           src/renderer/src/features/files/library.css src/renderer/src/styles/base.css; do
    [ -s "$REF_OUT/src/$(basename "$f")" ] || curl -fsS "$RAW/$f" -o "$REF_OUT/src/$(basename "$f")"
  done
  (cd "$REF_OUT/src" && cat tokens.css tokens-light.css primitives.css action-menu.css files.css library.css base.css > "$REF_OUT/openbot.css")
  (cd "$HERE/../.." && taskset -c 0-15 npx vite build --config "$HERE/reference/vite.config.mjs" --logLevel warn)
  mkdir -p "$REF_OUT/fixture/t1" "$REF_OUT/fixture/t2" "$REF_OUT/fixture/t3" "$REF_OUT/fixture/t4"
  node "$HERE/fixture.mjs" write "$REF_OUT/fixture/t1" "$REF_OUT/fixture/t2" "$REF_OUT/fixture/t3" "$REF_OUT/fixture/t4"
  node "$HERE/fixture.mjs" json > "$REF_OUT/fixture.json"
  cp "$HERE/reference/standins.css" "$REF_OUT/standins.css"
  # Inter Variable: the dev instance's bb-app bundles it (BOT2_ROOT from spikes/BOT-2/dev.sh).
  FONT=$(ls "${BOT2_ROOT:-/dev/shm/$USER/BOT-10/dev}"/bbapp/node_modules/bb-app/app/dist/assets/inter-latin-wght-normal-*.woff2 2>/dev/null | head -1 || true)
  [ -n "$FONT" ] && cp "$FONT" "$REF_OUT/inter.woff2"
  echo "built $REF_OUT"
  ;;
serve)
  cd "$REF_OUT" && exec python3 -I -m http.server "${2:-47443}" --bind 127.0.0.1
  ;;
*) sed -n '2,6p' "$0" >&2; exit 2 ;;
esac
