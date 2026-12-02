// One frame per Group by mode (and extras) for THEME. MODES is a comma list replaced by run.sh: agent,project,machine,status,none,menu,hidden,hover.
const THEME = "__THEME__";
const MODES = "__MODES__".split(",");
const [pr, th] = ids["Which license for the docs?"].split("/");
const prefs = (groupBy, extra = {}) => JSON.stringify({ groupBy, sort: "recent", showNeedsYou: true, showCompleted: true, showHidden: false, ...extra });
const ready = async () => {
  for (let i = 0; i < 30; i++) {
    const ok = await p.evaluate(() => { const a = [...document.querySelectorAll(".bot-avatar")]; return a.length > 0 && a.every((x) => x.querySelector("svg image")); });
    if (ok) break; await sleep(300);
  }
  await sleep(2500);
};
const load = async (value) => {
  await p.evaluate((v) => localStorage.setItem("bots:view-prefs", v), value);
  await open("/projects/" + pr + "/threads/" + th);
  await setTheme(THEME);
  await p.mouse.move(900, 500);
  await ready();
};
for (const mode of MODES) {
  if (mode === "menu") {
    await load(prefs("agent"));
    await p.click('button[aria-label^="View"]');
    await sleep(600);
    await shot("menu-open-" + THEME);
    await p.keyboard.press("Escape");
  } else if (mode === "hidden") {
    await load(prefs("project", { showHidden: true }));
    await shot("project-hidden-shown-" + THEME);
  } else if (mode === "hover") {
    await load(prefs("project"));
    await p.hover('section[aria-label="docs-site"] .ob-group-head');
    await sleep(500);
    await shot("project-group-hover-" + THEME);
  } else {
    await load(prefs(mode));
    await shot(mode + "-" + THEME);
  }
}
return "ok";
