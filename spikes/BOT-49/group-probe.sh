#!/bin/bash
# BOT-49 group probe: what setGroupBoundary's expected prefix means, how to ungroup, and whether a
# reorder without a boundary keeps another row's group. Three agent rows and one of his, queued during
# a turn; each step prints the CLI's answer and the queue (groupWithNext per row).
#   spikes/BOT-49/group-probe.sh [--down]
source "$(dirname "$0")/setup.sh"
G() { echo "-- $*"; "$T" thread queue "$@" --json 2>&1 | "$NODE" -e 'const t=require("fs").readFileSync(0,"utf8"); try { const j=JSON.parse(t); console.log("  ", Array.isArray(j) ? "ok" : JSON.stringify(j).slice(0,200)); } catch { console.log("  ", t.trim().slice(0,200)); }' || true; }
$T thread tell "$A" --mode queue "TAG:probe-turn HOLD40" >/dev/null; started probe-turn
for t in t1 t2 t3; do as "$S" thread tell "$A" --mode queue "TAG:$t" >/dev/null; done
T1=$(id "$A" t1); T2=$(id "$A" t2); T3=$(id "$A" t3)
G group "$A" "$T3" --prefix "$T1"; q "$A" "(expected prefix = current head only)"
G group "$A" "$T3" --prefix "$T1,$T2,$T3"; q "$A" "(expected prefix = the rows to group)"
G group "$A" "$T1" --prefix "$T1,$T2,$T3"; q "$A" "(boundary = head, expected = current group: ungroup?)"
G group "$A" "$T3" --prefix "$T1"; q "$A" "(regroup with expected = current prefix [t1])"
$T thread tell "$A" --mode queue "TAG:u1" >/dev/null; sleep 1; q "$A" "after his u1 (lane handler ran)"
U1=$(id "$A" u1)
G reorder "$A" "$U1" --before "$T1"; q "$A" "(reorder u1 to front, no boundary)"
ended t3; sleep 1
echo "== agent.log"; grep -E '"prompt"' agent.log | "$NODE" -e 'for (const l of require("fs").readFileSync(0,"utf8").trim().split("\n")) { const r=JSON.parse(l); console.log(r.at.slice(11,23), (r.tags??[]).join(",")); }'
[ "${1:-}" = --down ] && "$DEV" down >/dev/null && echo "dev instance down"
