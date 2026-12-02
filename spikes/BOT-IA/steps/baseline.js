// Today's production sidebar (bots-sidebar/bot-projects) on the dev instance's two seeded bots, for comparison. THEME replaced by baseline.sh.
const THEME = "__THEME__";
const [pr, th] = ids["Why is the hero image so heavy?"].split("/");
await open("/projects/" + pr + "/threads/" + th);
await setTheme(THEME);
await p.mouse.move(900, 500);
for (let i = 0; i < 30; i++) {
  const ok = await p.evaluate(() => { const a = [...document.querySelectorAll(".bot-avatar")]; return a.length > 0 && a.every((x) => x.querySelector("svg image")); });
  if (ok) break; await sleep(300);
}
await sleep(3800);
await shot("00-today-default-" + THEME);
return "ok";
