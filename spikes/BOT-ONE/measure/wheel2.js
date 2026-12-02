const p = await browser.getPage("main");
const SHOT = "SHOTDIR/SHOTNAME";
const seen = new Set(); let longSeen = 0;
const read = () => p.evaluate(() => {
  const txt = document.body.innerText; const s = document.querySelector(".thread-scrollbar");
  return { ids: [...txt.matchAll(/REPLY-TURN-SegA-(\d+)/g)].map(m => +m[1]), top: Math.round(s.scrollTop), h: s.scrollHeight, nodes: document.getElementsByTagName("*").length };
});
await p.mouse.move(870, 400);
const t0 = Date.now(); const trace = []; let maxNodes = 0; let reachedTop = null;
for (let i = 0; i < 400; i++) {
  await p.mouse.wheel({ deltaY: -DELTA });
  await new Promise(r => setTimeout(r, PAUSE));
  const c = await read(); c.ids.forEach(x => seen.add(x)); maxNodes = Math.max(maxNodes, c.nodes);
  if (i % 10 === 0) trace.push([i, c.top, c.h, Math.min(...c.ids), c.nodes]);
  if (c.ids.includes(1) && c.top === 0) { reachedTop = Date.now() - t0; break; }
}
await p.screenshot({ path: SHOT + "-top.png", type: "png" });
const missing = []; for (let k = 1; k <= 200; k++) if (!seen.has(k)) missing.push(k);
({ reachedTopMs: reachedTop, seen: seen.size, missing: missing.slice(0, 30), missingCount: missing.length, maxNodes, trace })
