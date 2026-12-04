// Summarises a `bb thread log --json` dump: one line per request, turn and item, with the turn it belongs to.
const events = JSON.parse(require("node:fs").readFileSync(process.argv[2], "utf8"));
const t0 = events[0]?.createdAt ?? 0;
const short = (text, n = 90) => JSON.stringify(String(text ?? "").replace(/\s+/g, " ").slice(0, n));
const visible = (input) => (input ?? []).filter((part) => part.visibility !== "agent-only").map((part) => part.text ?? "").join(" ");
for (const e of events) {
  const turn = e.scope?.turnId ? e.scope.turnId.split("-").at(-1) : "-";
  const at = `+${((e.createdAt - t0) / 1000).toFixed(1)}s`.padStart(8);
  const d = e.data ?? {};
  let line = null;
  if (e.type === "client/turn/requested") line = `request ${d.requestId} source=${d.source} initiator=${d.initiator} sender=${d.senderThreadId ?? "none"} ${short(visible(d.input), 70)}`;
  else if (e.type === "turn/input/accepted") line = `input accepted ${d.clientRequestId}`;
  else if (e.type === "turn/started" || e.type === "turn/completed") line = `${e.type}${d.status ? " " + d.status : ""}`;
  else if (e.type === "item/started" && d.item?.type === "commandExecution") line = `command started ${short(d.item.command, 40)}`;
  else if (e.type === "item/completed" && d.item?.type === "commandExecution") line = `command ${d.item.status} ${short(d.item.command, 40)} output=${short(d.item.aggregatedOutput ?? d.item.output, 30)}`;
  else if (e.type === "item/completed" && d.item?.type === "agentMessage") line = `agent says ${short(d.item.text)}`;
  if (line) console.log(String(e.seq).padStart(4), at, `turn=${turn}`.padEnd(9), line);
}
