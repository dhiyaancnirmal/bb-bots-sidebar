#!/usr/bin/env bash
set -euo pipefail
theme= mode= out= path=/projects/proj_h7ks838ep7/threads/thr_2s3zhaiqq5
while (($#)); do
  case "$1" in
    --theme) theme=$2;; --mode) mode=$2;; --out) out=$2;; --path) path=$2;; *) echo "Unknown argument: $1" >&2; exit 2;;
  esac
  shift 2
done
[[ -n $theme && -n $out && ( $mode == dark || $mode == light ) && $path == /* ]] || { echo 'Usage: shoot.sh --theme ID --mode dark|light --out FILE.png [--path URL-path]' >&2; exit 2; }
export BOT2_ROOT=${BOT2_ROOT:-/dev/shm/dnirmal/RETHEME} BOT2_PORT=${BOT2_PORT:-47431}
# The capture sandbox cannot run the pinned CLI, so the theme CSS is injected into the page as the last stylesheet (what bb does with the active theme).
css=""; [ "$theme" = default ] || css=$(cat "$(dirname "$0")/$theme/theme.css")
opened=$(bb browser-automation open --backend local --headless --machine "$(hostname -f)" --json)
sid=$(node -e 'console.log(JSON.parse(process.argv[1]).id)' "$opened")
node -e 'console.log(JSON.parse(process.argv[1]).previewDirective || "")' "$opened"
trap 'bb browser-automation close "$sid" >/dev/null 2>&1 || true' EXIT
args=$(THEME_CSS="$css" node -e 'console.log(JSON.stringify({mode:process.argv[1],out:process.argv[2],path:process.argv[3],port:process.argv[4],css:process.env.THEME_CSS}))' "$mode" "$(realpath -m "$out")" "$path" "$BOT2_PORT")
bb browser-automation run "$sid" --timeout 100s --script "
const a=$args; const p=await browser.getPage('main');
await p.setViewport({width:1440,height:900,deviceScaleFactor:1});
await p.goto('http://127.0.0.1:'+a.port+'/',{waitUntil:'domcontentloaded',timeout:30000});
await new Promise(r=>setTimeout(r,2000));
for(let i=0;i<8;i++) { if(!await p.evaluate(()=>!!document.querySelector('[aria-label=\"Setup steps\"]'))) break; await p.evaluate(()=>{for(const w of ['Continue','Skip for now','Skip','Start using bb']) {const b=[...document.querySelectorAll('button')].find(b=>!b.disabled&&b.innerText.trim()===w);if(b){b.click();return}}}); await new Promise(r=>setTimeout(r,1200)); }
await p.evaluate(mode=>localStorage.setItem('bb.theme',mode),a.mode);
await p.goto('http://127.0.0.1:'+a.port+a.path,{waitUntil:'domcontentloaded',timeout:30000});
await new Promise(r=>setTimeout(r,2500));
await p.evaluate(()=>{for(const b of document.querySelectorAll('button[aria-label^=Show]')) if(/conversations/.test(b.getAttribute('aria-label'))) b.click()});
if(a.css) await p.evaluate(c=>{const s=document.createElement('style');s.id='retheme-draft';s.textContent=c;document.head.appendChild(s)},a.css); await new Promise(r=>setTimeout(r,2500)); await p.evaluate(()=>document.fonts.ready); await new Promise(r=>setTimeout(r,1500));
console.log(await p.evaluate(()=>[...document.fonts].map(f=>f.family+':'+f.status)));
console.log(await p.evaluate(()=>Object.fromEntries(['JetBrains Mono','Pixelify Sans','Bricolage Grotesque','Geist','Geist Mono'].map(f=>[f,document.fonts.check('13px \"'+f+'\"')]))));
await p.screenshot({path:a.out,type:'png'});
" --json
