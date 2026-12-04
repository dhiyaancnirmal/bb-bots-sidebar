#!/usr/bin/env bash
# BOT-63 break-ui: seed a dev BB (never the live one) with worst-case archived threads. Synthetic data only.
#   seed-worst.sh <tbb cli> <repos dir> threads   # projects + one thread per failure, then archives them after their first turn
#   seed-worst.sh <tbb cli> <repos dir> bulk <n>  # n more archived threads (forks sharing one live worktree), for paging
set -euo pipefail
T=$1; R=$2; mode=$3
id() { node -pe 'const j=JSON.parse(require("fs").readFileSync(0,"utf8")); (j.thread||j).id'; }
project() { # name dir
  mkdir -p "$R/$2"; (cd "$R/$2" && [ -d .git ] || { git init -q -b main && echo "# $2" > README.md && git add . && git -c user.name=demo -c user.email=demo@example.com commit -qm init; })
  $T project list --json | node -pe "(JSON.parse(require('fs').readFileSync(0,'utf8')).find(p=>p.name===process.argv[1])||{}).id||''" "$1" | grep . \
    || $T project create --name "$1" --root "$R/$2" --machine doji --json | id
}
spawn() { $T thread spawn --provider claude-code --model claude-haiku-5-5 --reasoning-level low --permission-mode accept-edits --json "$@" | id; }

if [ "$mode" = threads ]; then
  A=$(project "acme-web" acme-web)
  L=$(project "Northwind Industries Holdings · Customer Data Platform Migration (EMEA, phase 2)" northwind-cdp)
  S=$(project "واجهة المتجر" storefront)
  P=$($T project list --include-personal --json | node -pe "JSON.parse(require('fs').readFileSync(0,'utf8')).find(p=>p.kind==='personal').id")
  ok="Reply with just: OK"
  ids=(
    "$(spawn --project "$A" --new-environment worktree --prompt "$ok" --title "Investigate why the nightly invoice reconciliation job double-counts refunds issued across fiscal-year boundaries for EMEA customers on the legacy billing plan")"
    "$(spawn --project "$L" --new-environment worktree --prompt "$ok" --title "https://github.com/northwind-industries/customer-data-platform/pull/48213#discussion_r1593847261")"
    "$(spawn --project "$A" --new-environment worktree --prompt "$ok" --title "x")"
    "$(spawn --project "$S" --new-environment worktree --prompt "$ok" --title "إصلاح حلقة إعادة التوجيه في صفحة تسجيل الدخول على Safari")"
    "$(spawn --project "$A" --new-environment worktree --prompt "$ok" --title "修复登录页面在 Safari 上的重定向循环问题")"
    "$(spawn --project "$L" --new-environment worktree --prompt "$ok" --title "🚀🎉 Ship v2 onboarding 👩🏽‍💻")"
    "$(spawn --project "$A" --new-environment worktree --prompt "$ok" --title "Đặt lại mật khẩu không gửi email xác nhận")"
    "$(spawn --project "$A" --new-environment worktree --prompt "$ok" --title "Release checklist")"
    "$(spawn --project "$A" --new-environment worktree --prompt "Reply with just: OK. Context: the CSV export of the quarterly revenue dashboard silently drops rows whose customer name contains a comma, and finance noticed during the Q3 close.")"
    "$(spawn --project "$P" --new-environment personal --machine doji --prompt "$ok" --title "Notes from the quarterly planning offsite with the Northwind Industries Holdings leadership team, and follow-ups")"
    "$(spawn --project "$P" --new-environment personal --machine doji --prompt "$ok" --title "Q")"
  )
  echo "${ids[@]}" > "$R/../worst-ids.txt"
  for t in "${ids[@]}"; do for _ in $(seq 1 60); do s=$($T thread show "$t" --json | node -pe "(j=>(j.thread||j).status)(JSON.parse(require('fs').readFileSync(0,'utf8')))"); [ "$s" = starting ] || [ "$s" = running ] || break; sleep 2; done; $T thread archive "$t" >/dev/null; done
  echo "archived ${#ids[@]}"
elif [ "$mode" = bulk ]; then
  A=$(project "acme-web" acme-web)
  src=$(spawn --project "$A" --new-environment worktree --prompt "Reply with just: OK" --title "Backlog source")
  for _ in $(seq 1 60); do s=$($T thread show "$src" --json | node -pe "(j=>(j.thread||j).status)(JSON.parse(require('fs').readFileSync(0,'utf8')))"); [ "$s" = starting ] || [ "$s" = running ] || break; sleep 2; done
  E=$($T thread show "$src" --json | node -pe "(j=>(j.thread||j).environmentId)(JSON.parse(require('fs').readFileSync(0,'utf8')))")
  n=0; for i in $(seq 1 "$4"); do f=$($T thread fork "$src" --environment "$E" --title "Backlog idea $i" --json 2>/dev/null | id || true); case $f in thr_*) $T thread archive "$f" >/dev/null && n=$((n+1));; esac; done
  echo "archived $n forks of $src"
fi
