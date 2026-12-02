const p = await browser.getPage("main");
await p.setViewport({ width: 1440, height: 900, deviceScaleFactor: 1 });
await p.goto("http://127.0.0.1:47371/", { waitUntil: "domcontentloaded", timeout: 30000 });
await new Promise(r => setTimeout(r, 2500));
for (let i = 0; i < 8; i++) {
  const onboarding = await p.evaluate(() => !!document.querySelector('[aria-label="Setup steps"]'));
  if (!onboarding) break;
  await p.evaluate(() => {
    const want = ["Continue", "Skip for now", "Skip", "Start using bb"];
    const bs = [...document.querySelectorAll("button")].filter(b => !b.disabled);
    for (const w of want) { const b = bs.find(b => b.innerText.trim() === w); if (b) { b.click(); return; } }
  });
  await new Promise(r => setTimeout(r, 1200));
}
({ url: p.url() })
