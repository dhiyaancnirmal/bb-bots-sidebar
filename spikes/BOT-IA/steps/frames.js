// BOT-IA frames for ONE option (OPT = 1, 2 or 3) in ONE theme; frames.sh fills both placeholders (a run is capped at 120 s).
// Names: <slug>-<n>-<state>-<theme>. Needs the BOT-2 dev instance with the botia plugin installed.
const OPT = __OPT__;
const SLUG = ["a-projects-first", "b-bots-first", "c-attention-first"][OPT - 1];
const LABEL = ["Projects first", "Bots first", "Attention first"][OPT - 1];
const [pr, th] = ids["Why is the hero image so heavy?"].split("/");
const url = "/projects/" + pr + "/threads/" + th;
const click = (sel, nth = 0) => p.evaluate(([sel, nth]) => { const el = document.querySelectorAll(sel)[nth]; if (!el) throw new Error("missing " + sel + " #" + nth); el.click(); }, [sel, nth]);
const centre = (sel, nth = 0) => p.evaluate(([sel, nth]) => { const el = document.querySelectorAll(sel)[nth]; if (!el) throw new Error("missing " + sel + " #" + nth); el.scrollIntoView({ block: "nearest" }); const r = el.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; }, [sel, nth]);
const hover = async (sel, nth = 0) => { const c = await centre(sel, nth); await p.mouse.move(c.x, c.y); await sleep(450); };
const toggle = (name, nth = 0) => click(`button[aria-label="Show ${name}’s conversations"]`, nth);
const active = () => p.evaluate(() => document.querySelector(".proto-picker-item[data-active]")?.textContent);
const settleAvatars = async () => {
  for (let i = 0; i < 30; i++) {
    const ok = await p.evaluate(() => { const a = [...document.querySelectorAll(".bot-avatar")]; return a.length > 0 && a.every((x) => x.querySelector("svg image")); });
    if (ok) break; await sleep(300);
  }
  await sleep(3800); // the plush avatars decode large inline images; a shot before that shows empty circles
};
const out = [];
for (const theme of ["__THEME__"]) {
  const fresh = async () => {
    await open(url);
    await setTheme(theme);
    await click(".proto-picker-item", OPT - 1);
    await sleep(500);
    if ((await active()) !== LABEL) throw new Error("picker shows " + (await active()) + ", wanted " + LABEL);
    await p.mouse.move(900, 500);
    await settleAvatars();
  };
  const frame = async (n, state) => { const name = `${SLUG}-${n}-${state}-${theme}`; await shot(name); out.push(name); };

  // 1 default
  await fresh(); await frame(1, "default");

  // 2 a bot expanded (Orion, the bot that works in two projects), with its nested conversations open
  await fresh();
  await toggle("Orion"); await sleep(500);
  await p.evaluate(() => { for (const b of document.querySelectorAll('.ob-thread-disclosure[aria-expanded="false"]')) if (/Redesign the cart drawer/.test(b.getAttribute("aria-label"))) b.click(); });
  await sleep(500); await frame(2, "bot-expanded");

  // 3 hover on a working bot row (Lyra); the strip row in Attention first
  await fresh();
  if (OPT === 3) await hover(".ia-strip-row", 0); else await hover(".agent-row", 2);
  await frame(3, "hover");

  // 4 keyboard on the waiting item: j/k from the top, the way a keyboard-first user reaches it
  await fresh();
  await p.evaluate(() => document.querySelector("[data-nav]").focus());
  const want = OPT === 3 ? /Redesign the cart drawer/ : /^Orion/;
  for (let i = 0; i < 24; i++) {
    const label = await p.evaluate(() => document.activeElement?.getAttribute("aria-label") ?? "");
    if (want.test(label)) break;
    await p.keyboard.press("j"); await sleep(120);
  }
  await sleep(300);
  await frame(4, "waiting-keyboard");

  // 5 the option's own feature
  await fresh();
  if (OPT === 1) {
    // Personal and the hidden group open, Ember's personal conversations shown
    await click('button[aria-label="Show Ember’s conversations"]', 1);
    await click('button[aria-label="Show Lyra’s conversations"]', 1);
    await p.evaluate(() => { const el = [...document.querySelectorAll(".ob-section-toggle")].find((b) => /More/.test(b.textContent)); el?.click(); });
    await sleep(500);
    await p.evaluate(() => document.querySelector('[aria-label="Personal"]').scrollIntoView({ block: "start" }));
    await sleep(500); await frame(5, "personal-and-hidden");
  } else if (OPT === 2) {
    await p.evaluate(() => document.querySelector(".ia-lens").focus()); await p.keyboard.press("p"); await sleep(600); await frame(5, "project-lens-open");
    await p.keyboard.press("Escape"); await sleep(200);
    // Choose one project with the keyboard (All, storefront, api-gateway, docs-site): the whole list narrows to it
    await p.evaluate(() => document.querySelector(".ia-lens").focus()); await p.keyboard.press("p"); await sleep(500);
    for (let i = 0; i < 3; i++) { await p.keyboard.press("ArrowDown"); await sleep(80); }
    await p.keyboard.press("Enter"); await sleep(700);
    await p.mouse.move(900, 500);
    await frame(6, "lens-docs-site");
  } else {
    await p.evaluate(() => { for (const b of document.querySelectorAll('.ia-c-group .ob-section-toggle[aria-expanded="false"]')) b.click(); });
    await sleep(500);
    await p.evaluate(() => { const el = [...document.querySelectorAll(".ob-section-toggle")].find((b) => /More/.test(b.textContent)); el?.click(); });
    await sleep(500);
    await p.evaluate(() => document.querySelector(".ia-eyebrow").scrollIntoView({ block: "start" }));
    await sleep(500); await frame(5, "all-projects-open");
  }
}
return out.join("\n");
