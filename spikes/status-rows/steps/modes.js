// One frame per Group by mode for THEME. MODES (comma list, replaced by run.sh): agent,project,status,none.
// PREFIX is prepended to every frame name ("before-" or "after-").
const THEME = "__THEME__";
const MODES = "__MODES__".split(",");
const PREFIX = "__PREFIX__";
const [pr, th] = ids["Worker: sidebar nav"].split("/");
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
  await load(prefs(mode));
  await shot(PREFIX + mode + "-" + THEME);
}
return "ok";
