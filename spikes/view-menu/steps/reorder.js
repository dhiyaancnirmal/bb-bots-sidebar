// Reorder frames: before, held while the pointer is over the list (a conversation finishes meanwhile), applied after the pointer leaves.
// run.sh's TELL hook sends Mira's conversation a message about 30 s after the run starts.
const THEME = "__THEME__";
const WATCH = "__WATCH__";
const [pr, th] = ids["Which license for the docs?"].split("/");
await p.evaluate(() => localStorage.setItem("bots:view-prefs", JSON.stringify({ groupBy: "agent", sort: "recent", showNeedsYou: true, showCompleted: true, showHidden: false })));
await open("/projects/" + pr + "/threads/" + th);
await setTheme(THEME);
await p.mouse.move(900, 500);
for (let i = 0; i < 30; i++) {
  const ok = await p.evaluate(() => { const a = [...document.querySelectorAll(".bot-avatar")]; return a.length > 0 && a.every((x) => x.querySelector("svg image")); });
  if (ok) break; await sleep(300);
}
await sleep(2500);
const order = () => p.evaluate(() => [...document.querySelectorAll(".agent-row-title strong")].map((n) => n.textContent).join(","));
const before = await order();
await shot("reorder-1-before-" + THEME);
await p.mouse.move(150, 600);
const mira = () => p.evaluate((w) => [...document.querySelectorAll(".agent-row")].find((r) => new RegExp("^" + w).test(r.getAttribute("aria-label") || ""))?.innerText || "", WATCH);
const start = await mira();
for (let i = 0; i < 100; i++) { await sleep(500); if ((await mira()) !== start) break; }
await sleep(500);
const held = await order();
await shot("reorder-2-held-" + THEME);
await p.mouse.move(900, 500);
await sleep(1500);
const after = await order();
await shot("reorder-3-applied-" + THEME);
return JSON.stringify({ before, held, after });
