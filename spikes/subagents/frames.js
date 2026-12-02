// Subagent frames for THEME, named PREFIX-<mode>-THEME. MODES: agent,project,hover,expanded.
const THEME = "__THEME__";
const PREFIX = "__PREFIX__";
const MODES = "__MODES__".split(",");
const [pr, th] = ids["Why is CI slow?"].split("/");
const prefs = (groupBy) => JSON.stringify({ groupBy, sort: "recent", showNeedsYou: true, showCompleted: true, showHidden: false });
const ready = async () => {
  for (let i = 0; i < 30; i++) {
    const ok = await p.evaluate(() => { const a = [...document.querySelectorAll(".bot-avatar")]; return a.length > 0 && a.every((x) => x.querySelector("svg image")); });
    if (ok) break; await sleep(300);
  }
  await sleep(2500);
};
const load = async (groupBy) => {
  await p.evaluate((v) => localStorage.setItem("bots:view-prefs", v), prefs(groupBy));
  await open("/projects/" + pr + "/threads/" + th);
  await setTheme(THEME);
  await p.mouse.move(900, 500);
  await ready();
};
const clickButton = (prefix) => p.evaluate((prefix) => {
  const b = [...document.querySelectorAll("button")].find((x) => (x.getAttribute("aria-label") ?? x.innerText.trim()).startsWith(prefix));
  if (!b) return false; b.click(); return true;
}, prefix);
for (const mode of MODES) {
  if (mode === "hover") {
    await load("agent");
    const box = await p.evaluate(() => { const b = [...document.querySelectorAll("button.agent-row")].find((x) => x.getAttribute("aria-label").startsWith("Bartholomew")); const r = b.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; });
    await p.mouse.move(box.x, box.y);
    await sleep(1400);
    await shot(PREFIX + "-hover-" + THEME);
  } else if (mode === "expanded") {
    await load("agent");
    await clickButton("Show Bartholomew");
    await sleep(500);
    // The first "N background threads" toggle is Bartholomew's.
    await p.evaluate(() => [...document.querySelectorAll("button.ob-thread-more")].find((b) => /background thread/.test(b.innerText))?.click());
    await sleep(800);
    await p.mouse.move(900, 500);
    await sleep(600);
    await shot(PREFIX + "-expanded-" + THEME);
  } else if (mode === "visible") {
    // Orion's "Cart drawer: empty state", shown in the sidebar: a plain child row under its parent.
    await load("agent");
    await clickButton("Show Orion");
    await sleep(500);
    await clickButton("Show 1 child conversation for Redesign");
    await sleep(800);
    await p.mouse.move(900, 500);
    await sleep(600);
    await shot(PREFIX + "-visible-" + THEME);
  } else if (mode === "project-docs") {
    // Group by Project, scrolled to docs-site: the subagent's own project.
    await load("project");
    await p.evaluate(() => { const s = document.querySelector('section[aria-label="docs-site"]'); s?.scrollIntoView({ block: "start" }); });
    await sleep(800);
    await shot(PREFIX + "-project-docs-" + THEME);
  } else {
    await load(mode);
    if (mode === "project") { await clickButton("Show Bartholomew"); await clickButton("Show Orion"); await sleep(800); }
    await shot(PREFIX + "-" + mode + "-" + THEME);
  }
}
return "ok";
