// Shared by every BOT-IA step file (pasted before it by shoot.sh's wrapper via `cat`).
await p.setViewport({ width: 1440, height: 900, deviceScaleFactor: 1 });
await p.goto(BASE + "/", { waitUntil: "domcontentloaded", timeout: 30000 });
await sleep(2000);
for (let i = 0; i < 8; i++) {
  const onboarding = await p.evaluate(() => !!document.querySelector('[aria-label="Setup steps"]'));
  if (!onboarding) break;
  await p.evaluate(() => {
    const want = ["Continue", "Skip for now", "Skip", "Start using bb"];
    const bs = [...document.querySelectorAll("button")].filter(b => !b.disabled);
    for (const w of want) { const b = bs.find(b => b.innerText.trim() === w); if (b) { b.click(); return; } }
  });
  await sleep(1200);
}
const setTheme = (t) => p.evaluate((t) => { document.documentElement.classList.toggle("dark", t === "dark"); document.documentElement.style.colorScheme = t; }, t);
