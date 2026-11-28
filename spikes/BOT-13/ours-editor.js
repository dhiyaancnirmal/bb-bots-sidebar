for (const scheme of ["light", "dark"]) {
  await p.setViewport({ width: 1440, height: 900, deviceScaleFactor: 1 });
  await p.emulateMediaFeatures([{ name: "prefers-color-scheme", value: scheme }]);
  const [proj, tid] = ids["Plan the empty state"].split("/");
  await open(`/projects/${proj}/threads/${tid}`);
  // Open Edit bot from the bot row's context menu.
  const box = await p.evaluate(() => { const b = [...document.querySelectorAll("button.agent-row")].find(b => /Orion/.test(b.innerText)); const r = b.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; });
  await p.mouse.click(box.x, box.y, { button: "right" });
  await sleep(500);
  await p.evaluate(() => { const i = [...document.querySelectorAll('[role="menuitem"]')].find(i => /Edit bot/.test(i.innerText)); i && i.click(); });
  await sleep(1500);
  await shot(`editor-${scheme}`);
}
return "ok";
