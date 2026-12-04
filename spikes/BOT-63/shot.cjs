// BOT-63: frames of the Archived section on a dev BB, in headless Chromium on Doji's GPU (BOT-48's shot.cjs flags).
//   node shot.cjs <base url> <out dir> [unarchive title] [lost title] [scheme]
// Frame 1: the section open. Frame 2: the row while Unarchive rebuilds its workspace. Frame 3: a Continue in a new thread row among ordinary rows.
const { chromium } = require(process.env.PLAYWRIGHT ?? "/home/dhiyaan/.npm-global/lib/node_modules/playwright");
const [base, out, restoreTitle, lostTitle, scheme = "dark"] = process.argv.slice(2);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
(async () => {
  const browser = await chromium.launch({ headless: true, args: ["--ignore-gpu-blocklist", "--enable-gpu", "--use-angle=gl-egl", "--enable-gpu-rasterization"] });
  try {
    const context = await browser.newContext({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2, colorScheme: scheme });
    const page = await context.newPage();
    await page.goto(base + "/", { waitUntil: "load" });
    await sleep(3000);
    for (let i = 0; i < 8; i++) {
      if (!(await page.evaluate(() => !!document.querySelector('[aria-label="Setup steps"]')))) break;
      await page.evaluate(() => {
        const bs = [...document.querySelectorAll("button")].filter((b) => !b.disabled);
        for (const w of ["Continue", "Skip for now", "Skip", "Start using bb"]) { const b = bs.find((b) => b.innerText.trim() === w); if (b) { b.click(); return; } }
      });
      await sleep(1200);
    }
    await page.goto(base + "/", { waitUntil: "load" });
    await sleep(6000);
    const list = page.locator(".ob-list").first();
    const shot = async (name) => { const box = await list.boundingBox(); await page.screenshot({ path: `${out}/${name}-${scheme}.png`, clip: { x: box.x, y: box.y, width: box.width, height: Math.min(box.height, 700) } }); console.log("saved", name); };
    if (process.env.BEFORE) await shot("archived-closed");
    await page.getByRole("button", { name: "Archived", exact: true }).click();
    await page.locator(".ob-archived-item").first().waitFor({ timeout: 20000 });
    await sleep(800);
    await shot("archived-open");
    if (process.env.PAGING) {
      const count = () => page.locator(".ob-archived-item").count();
      const before = await count();
      const more = page.getByRole("button", { name: "Show more" });
      console.log("rows before", before, "show more visible", await more.isVisible().catch(() => false));
      if (await more.isVisible().catch(() => false)) { await more.click(); await sleep(3000); console.log("rows after one Show more", await count()); }
    }
    if (restoreTitle && restoreTitle !== "-") {
      await page.getByRole("button", { name: `Unarchive ${restoreTitle}` }).click();
      await page.getByText("Restoring workspace…").waitFor({ timeout: 20000 });
      await shot("archived-restoring");
      await page.waitForURL(/threads\//, { timeout: 90000 });
      console.log("opened", page.url());
      await page.getByRole("button", { name: "Archived", exact: true }).waitFor();
    }
    if (lostTitle && lostTitle !== "-") {
      // A row BB can't rebuild: Continue in a new thread opens a linked thread in Personal.
      await page.goto(base + "/", { waitUntil: "load" }); await sleep(4000);
      await page.getByRole("button", { name: "Archived", exact: true }).click();
      const go = page.getByRole("button", { name: `Continue ${lostTitle} in a new thread` });
      await go.waitFor({ timeout: 20000 }); await sleep(600);
      await shot("archived-continue");
      await go.click();
      await page.waitForURL(/threads\//, { timeout: 90000 });
      console.log("continued", page.url());
    }
  } finally { await browser.close(); }
})().catch((e) => { console.error(e); process.exit(1); });
