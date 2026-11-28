#!/bin/bash
# One command: start the dev BB instance, install a checkout of the Bots plugin,
# seed synthetic data, open a page in headless Chrome, save a lossless PNG and
# optionally compare it with a reference PNG.
#
#   spikes/BOT-2/run.sh [--checkout DIR] [--path /] [--thread-title TITLE]
#                       [--out FILE.png] [--ref REF.png] [--viewport 1440x900]
#                       [--no-install] [--down]
#
#   --checkout DIR     plugin checkout to install (default: this repo)
#   --path P           page path on the dev instance (default /). With --thread-title,
#                      {thread} and {project} in P become that thread's ids, e.g.
#                      /plugins/bot3/transcript/{thread}
#   --thread-title T   a seeded thread: with no --path, open its thread view
#   --out FILE         PNG to write (default $BOT2_ROOT/shots/page.png)
#   --ref FILE         reference PNG; prints compare.py's JSON and writes FILE.diff.png
#   --no-install       reuse the plugin already installed
#   --down             stop the dev instance afterwards (the browser always closes)
# Env: BOT2_ROOT (/dev/shm/$USER/BOT-2), BOT2_PORT (47331), BOT2_BROWSER_MACHINE
# (machine the headless browser runs on; default this host's name). Run it from a
# BB thread (it uses `bb browser-automation`, which needs BB_THREAD_ID) or set
# BOT2_THREAD to a thread id. Nothing here signs in to any account.
set -euo pipefail
umask 077
HERE=$(cd "$(dirname "$0")" && pwd)
export BOT2_ROOT=${BOT2_ROOT:-/dev/shm/$USER/BOT-2}
export BOT2_PORT=${BOT2_PORT:-47331}
CHECKOUT=$(cd "$HERE/../.." && pwd); PAGE=/; TITLE=""; OUT=""; REF=""; VIEW=1440x900; INSTALL=1; DOWN=0
while [ $# -gt 0 ]; do case "$1" in
  --checkout) CHECKOUT=$(cd "$2" && pwd); shift 2;;
  --path) PAGE=$2; shift 2;;
  --thread-title) TITLE=$2; shift 2;;
  --out) OUT=$2; shift 2;;
  --ref) REF=$2; shift 2;;
  --viewport) VIEW=$2; shift 2;;
  --no-install) INSTALL=0; shift;;
  --down) DOWN=1; shift;;
  *) sed -n '2,25p' "$0" >&2; exit 2;;
esac; done
OUT=${OUT:-$BOT2_ROOT/shots/page.png}
mkdir -p "$(dirname "$OUT")"; OUT=$(cd "$(dirname "$OUT")" && pwd)/$(basename "$OUT")
BASE=http://127.0.0.1:$BOT2_PORT
MACHINE=${BOT2_BROWSER_MACHINE:-$(hostname -f)}
THREAD_ARGS=(); [ -n "${BOT2_THREAD:-}" ] && THREAD_ARGS=(--thread "$BOT2_THREAD")

"$HERE/dev.sh" up
[ "$INSTALL" = 1 ] && "$HERE/dev.sh" install "$CHECKOUT"
"$HERE/seed.sh"

if [ -n "$TITLE" ]; then
  IDS=$("$BOT2_ROOT/bin/tbb" thread list --json | node -e '
    const j=JSON.parse(require("fs").readFileSync(0,"utf8")); const t=(j.threads||j).find(t=>t.title===process.argv[1]);
    if(!t){console.error("no thread titled "+process.argv[1]);process.exit(1)} console.log(t.projectId+" "+t.id)' "$TITLE")
  PROJ=${IDS% *}; TID=${IDS#* }
  [ "$PAGE" = / ] && PAGE=/projects/{project}/threads/{thread}
  PAGE=${PAGE//\{project\}/$PROJ}; PAGE=${PAGE//\{thread\}/$TID}
fi

OPEN=$(bb browser-automation open --backend local --headless --machine "$MACHINE" "${THREAD_ARGS[@]}" --json)
SID=$(node -e 'console.log(JSON.parse(process.argv[1]).id)' "$OPEN")
echo "$OPEN" | node -e 'const o=JSON.parse(require("fs").readFileSync(0,"utf8"));if(o.previewDirective)console.log(o.previewDirective)'
trap 'bb browser-automation close "$SID" "${THREAD_ARGS[@]}" >/dev/null 2>&1 || true; [ "$DOWN" = 1 ] && "$HERE/dev.sh" down || true' EXIT

W=${VIEW%x*}; H=${VIEW#*x}
SCRIPT=$(cat <<JS
const p = await browser.getPage("main");
await p.setViewport({ width: $W, height: $H, deviceScaleFactor: 1 });
await p.goto("$BASE/", { waitUntil: "domcontentloaded", timeout: 30000 });
await new Promise(r => setTimeout(r, 2000));
// First-run guide: click through it without connecting any account (idempotent).
for (let i = 0; i < 8; i++) {
  const onboarding = await p.evaluate(() => !!document.querySelector('[aria-label="Setup steps"]'));
  if (!onboarding) break;
  await p.evaluate(() => {
    const want = ["Continue", "Skip for now", "Skip", "Start using bb"];
    const bs = [...document.querySelectorAll("button")].filter(b => !b.disabled);
    for (const w of want) { const b = bs.find(b => b.innerText.trim() === w); if (b) { b.click(); return; } }
  });
  await new Promise(r => setTimeout(r, 1200));
}
if ("$PAGE" !== "/") { await p.goto("$BASE$PAGE", { waitUntil: "domcontentloaded", timeout: 30000 }); }
for (let i = 0; i < 20; i++) {
  const t = await p.evaluate(() => document.body.innerText);
  if (!/Loading/.test(t) && t.length > 20) break;
  await new Promise(r => setTimeout(r, 500));
}
await new Promise(r => setTimeout(r, 1000));
await p.screenshot({ path: "$OUT", type: "png" });
({ url: p.url(), title: await p.title() })
JS
)
bb browser-automation run "$SID" "${THREAD_ARGS[@]}" --timeout 100s --script "$SCRIPT" --json | node -e 'const o=JSON.parse(require("fs").readFileSync(0,"utf8"));console.log(o.text)'
[ -s "$OUT" ] || { echo "no screenshot written to $OUT" >&2; exit 1; }
echo "screenshot: $OUT"
if [ -n "$REF" ]; then
  python3 -I "$HERE/compare.py" "$OUT" "$REF" --out "${OUT%.png}.diff.png"
fi
