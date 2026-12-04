#!/bin/bash
# BOT-49 acceptance on a dev BB (spikes/BOT-2/dev.sh): own root and ports, 127.0.0.1 only, no credentials.
# Installs the probe and this checkout, then runs six rounds against the scripted ACP agent (agent.mjs),
# whose log is BB's dispatch order. "His" messages are `bb thread tell` with no BB_THREAD_ID: the same
# row as the composer (docs/spikes/BOT-49.md, table 1). Prints the CLI receipts, queues and both logs.
#   spikes/BOT-49/accept.sh [--down]
source "$(dirname "$0")/setup.sh"
echo "== 1. Vega's conversation: a running turn, theirs queued, then his, then an urgent bot message"
$T thread tell "$A" --mode queue "TAG:long-turn HOLD40" >/dev/null; started long-turn
as "$S" thread tell "$A" --mode queue "TAG:agent-1 (queue mode)"
as "$S" thread tell "$A" "TAG:agent-2 (default steer mode)"
$T bot49probe send "$A" queue "TAG:plugin-1 (plugin, no sender)" >/dev/null
$T thread tell "$A" --mode queue "TAG:his-1 HOLD3"; q "$A" "after his-1"
as "$S" bots message Vega "TAG:urgent-bogus" --urgent bogus || echo "(exit $?)"
as "$S" bots message Vega "TAG:urgent-bot main is frozen" --urgent stop-work
ended agent-2

echo "== 2. A plain worker thread (no bot): a plain message queues, an urgent one steers"
$T thread tell "$W" --mode queue "TAG:worker-turn HOLD30" >/dev/null; started worker-turn
$T thread tell "$W" --mode queue "TAG:his-2 to the worker" >/dev/null
as "$S" bots message "$W" "TAG:fyi-worker rebased onto main"
as "$S" bots message "$W" "TAG:urgent-worker wrong branch, stop" --urgent stop-work
ended fyi-worker

echo "== 3. Theirs grouped into one turn, then his arrives: his goes first, theirs after as one turn"
$T thread tell "$A" --mode queue "TAG:turn-a HOLD20" >/dev/null; started turn-a
as "$S" thread tell "$A" --mode queue "TAG:grouped-1" >/dev/null
as "$S" thread tell "$A" --mode queue "TAG:grouped-2" >/dev/null; sleep 1; q "$A" "after grouped-2"
$T thread tell "$A" --mode queue "TAG:his-3 HOLD3" >/dev/null; sleep 1; q "$A" "after his-3"
ended grouped

echo "== 4. agent, his, agent, his in one turn"
$T thread tell "$A" --mode queue "TAG:turn-b HOLD15" >/dev/null; started turn-b
as "$S" thread tell "$A" --mode queue "TAG:agent-a" >/dev/null
$T thread tell "$A" --mode queue "TAG:his-b" >/dev/null
as "$S" thread tell "$A" --mode queue "TAG:agent-c" >/dev/null
$T thread tell "$A" --mode queue "TAG:his-d" >/dev/null; sleep 1; q "$A" "after four"
ended agent-c; ended agent-a; sleep 1

echo "== 5. Three agent messages and nothing of his: one turn"
$T thread tell "$A" --mode queue "TAG:turn-c HOLD12" >/dev/null; started turn-c
for t in chunk-1 chunk-2 chunk-3; do as "$S" thread tell "$A" --mode queue "TAG:$t" >/dev/null; done; sleep 1; q "$A" "after three"
ended chunk-3; sleep 1

echo "== 6. Two sender threads, two messages each: one turn per sender (BB groups one sender only)"
$T thread tell "$A" --mode queue "TAG:turn-d HOLD12" >/dev/null; started turn-d
for t in s-1 s-2; do as "$S" thread tell "$A" --mode queue "TAG:$t" >/dev/null; done
for t in w-1 w-2; do as "$W" thread tell "$A" --mode queue "TAG:$t" >/dev/null; done; sleep 1; q "$A" "after four from two senders"
ended w-2; sleep 1

echo "== agent.log (dispatch order)"
"$NODE" -e 'for (const l of require("fs").readFileSync("agent.log","utf8").trim().split("\n")) { const r=JSON.parse(l); console.log(r.at.slice(11,23), r.event.padEnd(6), r.sessionId?.split("-")[1] ?? "", r.duringRunningTurn===undefined?"":"duringRunningTurn="+r.duringRunningTurn, (r.tags??[]).join(","), r.stopReason??""); }'
echo "== probe.log (dispatch hook and queue events)"
"$NODE" -e 'for (const l of require("fs").readFileSync("probe.log","utf8").trim().split("\n")) { const r=JSON.parse(l); if (r.event==="thread.active"||r.event==="thread.idle") continue; console.log(r.at.slice(11,23), r.event, r.attempt??"", r.initiator??"", (r.tags??[]).join(","), r.entry? [r.entry.state, JSON.stringify(r.entry.waitingOn), r.entry.tags.join(",")].join(" "):"", r.queued?.length? "rows="+r.queued.map(x=>x.tags.join(",")).join("|"):""); }'
[ "${1:-}" = --down ] && "$DEV" down >/dev/null && echo "dev instance down"
