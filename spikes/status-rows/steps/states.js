// Interaction states in Group by Status for THEME: hover on a chat row, hover on a flat bot row, the active flat bot row,
// the context menu open on a chat row, and the measured role-chip check. MODES is unused here.
const THEME = "__THEME__";
const PREFIX = "__PREFIX__";
const MODES = "__MODES__";
const prefs = JSON.stringify({ groupBy: "status", sort: "recent", showNeedsYou: true, showCompleted: true, showHidden: false });
const ready = async () => {
  for (let i = 0; i < 30; i++) {
    const ok = await p.evaluate(() => { const a = [...document.querySelectorAll(".bot-avatar")]; return a.length > 0 && a.every((x) => x.querySelector("svg image")); });
    if (ok) break; await sleep(300);
  }
  await sleep(2500);
};
const load = async (title) => {
  const [pr, th] = ids[title].split("/");
  await p.evaluate((v) => localStorage.setItem("bots:view-prefs", v), prefs);
  await open("/projects/" + pr + "/threads/" + th);
  await setTheme(THEME);
  await p.mouse.move(900, 500);
  await ready();
};
const center = (selector, text) => p.evaluate((selector, text) => {
  const el = [...document.querySelectorAll(selector)].find((n) => n.textContent.includes(text));
  if (!el) return null;
  const r = el.getBoundingClientRect();
  return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
}, selector, text);

await load("Worker: sidebar nav");
let at = await center(".ob-chat-row", "Worker: link checker");
await p.mouse.move(at.x, at.y); await sleep(500);
await shot(PREFIX + "hover-chat-" + THEME);

at = await center(".agent-row", "Plan the Q1 roadmap");
await p.mouse.move(at.x, at.y); await sleep(500);
await shot(PREFIX + "hover-bot-" + THEME);

at = await center(".ob-chat-row", "Worker: link checker");
await p.mouse.click(at.x, at.y, { button: "right" }); await sleep(700);
await shot(PREFIX + "menu-chat-" + THEME);
await p.keyboard.press("Escape");

await load("Redesign the cart drawer");
await shot(PREFIX + "active-bot-" + THEME);

const rows = await p.evaluate(() => [...document.querySelectorAll(".agent-row")].map((r) => {
  const title = r.querySelector(".agent-row-title"), name = r.querySelector(".agent-row-title strong"), chip = r.querySelector(".agent-role-badge");
  const tb = title.getBoundingClientRect(), cb = chip ? chip.getBoundingClientRect() : null;
  return { name: name.textContent, flat: !!r.closest(".ob-flat-bot"), nameTruncated: name.scrollWidth > name.clientWidth, chipVisible: !!cb && cb.top >= tb.top - 1 && cb.bottom <= tb.bottom + 1 && cb.width >= 20 };
}));
return JSON.stringify({ rows, violation: rows.some((r) => r.nameTruncated && r.chipVisible) });
