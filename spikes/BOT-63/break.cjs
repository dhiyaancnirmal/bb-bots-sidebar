// BOT-63 break-ui: frames of the Archived section on a dev BB seeded with worst-case threads (spikes/BOT-63/seed-worst.sh).
//   node break.cjs <base url> <out dir> <name> [--narrow] [--zoom2] [--light] [--full] [--all-pages] [--hover <title>] [--restore <title>]
// --full frames the whole sidebar list instead of only the Archived section.
// --narrow drags BB's sidebar resize handle to its minimum. --zoom2 is 200% browser zoom (half the CSS viewport at twice the DPR).
const { chromium } = require(process.env.PLAYWRIGHT ?? "/home/dhiyaan/.npm-global/lib/node_modules/playwright");
const [base, out, name, ...flags] = process.argv.slice(2);
const has = (flag) => flags.includes(flag);
const arg = (flag) => { const i = flags.indexOf(flag); return i < 0 ? null : flags[i + 1]; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
(async () => {
  const browser = await chromium.launch({ headless: true, args: ["--ignore-gpu-blocklist", "--enable-gpu", "--use-angle=gl-egl", "--enable-gpu-rasterization"] });
  try {
    const zoom = has("--zoom2") ? 2 : 1;
    const context = await browser.newContext({ viewport: { width: 1280 / zoom, height: 900 / zoom }, deviceScaleFactor: 2 * zoom, colorScheme: has("--light") ? "light" : "dark" });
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
    if (has("--narrow")) {
      const handle = page.locator('[data-testid="app-sidebar-resize-handle"]').first();
      const box = await handle.boundingBox();
      if (box) {
        await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
        await page.mouse.down(); await page.mouse.move(0, box.y + box.height / 2, { steps: 12 }); await page.mouse.up();
        await sleep(800);
      } else console.log("no resize handle");
    }
    // At 200% zoom BB is in its mobile layout: the sidebar is a shelf under the main pane until toggled open.
    if (zoom === 2) { await page.getByRole("button", { name: /^Toggle sidebar/ }).click(); await sleep(1000); }
    const list = page.locator(".ob-list").first();
    const width = await list.evaluate((el) => el.getBoundingClientRect().width).catch(() => null);
    console.log("sidebar list width (css px)", width);
    const archived = page.getByRole("button", { name: "Archived", exact: true });
    await archived.scrollIntoViewIfNeeded();
    await archived.click();
    await sleep(2500);
    if (has("--all-pages")) {
      const t0 = Date.now();
      for (let i = 0; i < 20; i++) {
        const more = page.locator(".ob-archived-more");
        if (!(await more.isVisible().catch(() => false))) break;
        await more.scrollIntoViewIfNeeded(); await more.click();
        await page.waitForFunction(() => !document.querySelector(".ob-archived-more[disabled]"), null, { timeout: 30000 });
        await sleep(300);
      }
      console.log("rows", await page.locator(".ob-archived-item").count(), "after paging in", Date.now() - t0, "ms");
    } else console.log("rows", await page.locator(".ob-archived-item").count());
    // Overflow check: any row content wider than its row.
    const overflow = await page.evaluate(() => [...document.querySelectorAll(".ob-archived-item")].flatMap((row) => {
      const r = row.getBoundingClientRect();
      return [...row.querySelectorAll("*:not(.ob-sr-only):not(.ob-sr-only *)")].filter((el) => { const b = el.getBoundingClientRect(); return b.width && (b.right > r.right + 0.5 || b.left < r.left - 0.5); })
        .map((el) => `${row.querySelector(".ob-archived-title")?.textContent?.slice(0, 30)} :: ${el.className || el.tagName}`);
    }));
    console.log("overflowing", overflow.length, overflow.slice(0, 8));
    const section = has("--full") ? page.locator(".ob-list").first() : page.locator(".ob-archived").first();
    await section.scrollIntoViewIfNeeded();
    const shot = async (suffix) => {
      const box = await section.boundingBox();
      const clip = { x: box.x, y: Math.max(0, box.y - 4), width: box.width, height: Math.min(box.height + 8, page.viewportSize().height - Math.max(0, box.y - 4)) };
      await page.screenshot({ path: `${out}/${name}${suffix}.png`, clip });
      console.log("saved", `${name}${suffix}`);
    };
    if (arg("--hover")) {
      const target = page.getByRole("button", { name: `Continue ${arg("--hover")} in a new thread` });
      await target.scrollIntoViewIfNeeded(); await target.hover(); await sleep(1200);
      const tip = await page.locator('[role="tooltip"], [data-slot="tooltip-content"]').first().boundingBox().catch(() => null);
      const box = await section.boundingBox();
      const top = Math.max(0, Math.min(box.y, tip ? tip.y : box.y) - 4);
      const right = Math.max(box.x + box.width, tip ? tip.x + tip.width : 0) + 4;
      await page.screenshot({ path: `${out}/${name}.png`, clip: { x: box.x, y: top, width: right - box.x, height: Math.min(page.viewportSize().height - top, box.height + 8) } });
      console.log("saved", name, "tooltip", tip);
    } else if (arg("--restore")) {
      const target = page.getByRole("button", { name: `Unarchive ${arg("--restore")}` });
      await target.scrollIntoViewIfNeeded(); await target.click();
      await page.getByText("Restoring workspace…").waitFor({ timeout: 20000 });
      await shot("");
      await page.waitForURL(/threads\//, { timeout: 90000 });
      console.log("opened", page.url());
    } else await shot("");
  } finally { await browser.close(); }
})().catch((e) => { console.error(e); process.exit(1); });
