#!/bin/bash
# Screenshot OpenBot Storybook stories (127.0.0.1:46006) headless. Args: OUTDIR then "id|scheme|WxH|name" specs.
set -euo pipefail
umask 077
OUT=$1; shift
OPEN=$(bb browser-automation open --backend local --headless --machine "$(hostname -f)" --thread "$BB_THREAD_ID" --json)
SID=$(node -e 'console.log(JSON.parse(process.argv[1]).id)' "$OPEN")
trap 'bb browser-automation close "$SID" --thread "$BB_THREAD_ID" >/dev/null 2>&1 || true' EXIT
for SPEC in "$@"; do
SCRIPT=$(cat <<JS
const [id, scheme, size, name] = "$SPEC".split("|"); const [w, h] = size.split("x").map(Number);
const p = await browser.getPage("main");
await p.setViewport({ width: w, height: h, deviceScaleFactor: 1 });
await p.goto("http://127.0.0.1:46006/iframe.html?viewMode=story&id=" + id + "&globals=colorScheme:" + scheme, { waitUntil: "domcontentloaded", timeout: 90000 });
for (let i = 0; i < 90; i++) { const ready = await p.evaluate(() => { const r = document.querySelector("#storybook-root"); return !!r && r.children.length > 0 && !document.body.classList.contains("sb-show-preparing-story") && !document.body.classList.contains("sb-show-preparing-docs"); }); if (ready) break; await new Promise(r => setTimeout(r, 1000)); }
await new Promise(r => setTimeout(r, 2500));
${EXTRA:-}
await p.screenshot({ path: "$OUT/" + name + ".png", type: "png" });
return name;
JS
)
bb browser-automation run "$SID" --thread "$BB_THREAD_ID" --timeout 110s --script "$SCRIPT" --json | node -e 'const o=JSON.parse(require("fs").readFileSync(0,"utf8"));console.log(o.text ?? JSON.stringify(o).slice(0,400))'
done
