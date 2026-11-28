#!/bin/bash
# Poll a running slow thread's raw events and report the delta event's text length over time.
T=${BOT3_ROOT:-/dev/shm/$USER/BOT-3}/bin/tbb
H=$($T thread spawn --project proj_d3efvecd79 --provider acp-alpha --title "Live H (Alpha)" --prompt "SLOWDEMO events probe" --json | node -e 'process.stdin.on("data",d=>console.log(JSON.parse(d).id))')
echo "thread $H"
for i in $(seq 1 14); do
  $T thread log $H --format json --limit 100 2>/dev/null | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const j=JSON.parse(s);const ev=Array.isArray(j)?j:(j.events||[]);const d=ev.filter(e=>JSON.stringify(e).includes("agentMessage/delta"));const len=d.map(e=>JSON.stringify(e).length).join(",");console.log(new Date().toISOString().slice(17,23),"events="+ev.length,"last="+(ev.at(-1)?.type||""),"deltaEvents="+d.length,"deltaJsonLen="+len)})'
  sleep 1
done
