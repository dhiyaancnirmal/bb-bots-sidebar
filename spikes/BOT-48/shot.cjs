// BOT-48 (from BOT-39): screenshot a dev BB page in headless Chromium on Doji's GPU (BOT-37's flags).
//   node shot.cjs <url> <out.png> [text-to-scroll-to] [crop x,y,w,h]
const { chromium } = require(process.env.PLAYWRIGHT ?? "/home/dhiyaan/.npm-global/lib/node_modules/playwright");
const [url, out, click, clip, scheme = "dark"] = process.argv.slice(2);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
(async () => {
  const browser = await chromium.launch({ headless: true, args: ["--ignore-gpu-blocklist", "--enable-gpu", "--use-angle=gl-egl", "--enable-gpu-rasterization"] });
  try {
    const probe = await browser.newPage();
    const renderer = await probe.evaluate(() => { const gl = document.createElement("canvas").getContext("webgl"); return gl.getParameter(gl.getExtension("WEBGL_debug_renderer_info").UNMASKED_RENDERER_WEBGL); });
    console.log("RENDERER", renderer);
    if (!/Radeon/i.test(renderer) || /swiftshader|llvmpipe/i.test(renderer)) throw new Error("No real GPU");
    await probe.close();
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2, colorScheme: scheme });
    const page = await context.newPage();
    const base = new URL(url).origin;
    await page.goto(base + "/", { waitUntil: "load" });
    await sleep(3000);
    // First-run guide: click through without connecting anything (BOT-2's run.sh).
    for (let i = 0; i < 8; i++) {
      if (!(await page.evaluate(() => !!document.querySelector('[aria-label="Setup steps"]')))) break;
      await page.evaluate(() => {
        const bs = [...document.querySelectorAll("button")].filter((b) => !b.disabled);
        for (const w of ["Continue", "Skip for now", "Skip", "Start using bb"]) { const b = bs.find((b) => b.innerText.trim() === w); if (b) { b.click(); return; } }
      });
      await sleep(1200);
    }
    await page.goto(url, { waitUntil: "load" });
    await sleep(7000);
    // arg 3: exact text to bring into view; arg 4: crop "x,y,w,h" in CSS px (with arg 3, y is the offset above the text).
    let box = clip && clip !== "-" ? clip.split(",").map(Number) : null;
    if (click && click !== "-") {
      // Scroll the text into view, then crop around it straight away (the main timeline re-pins to the bottom).
      const target = page.getByText(click, { exact: true }).first();
      let b = null;
      for (let i = 0; i < 60; i++) {
        b = await target.boundingBox().catch(() => null);
        if (b && b.y > 250 && b.y < 650) break;
        await page.mouse.move(1000, 450); await page.mouse.wheel(0, b && b.y >= 650 ? 150 : -150); await sleep(250);
      }
      if (b && box) box = [box[0], Math.max(0, b.y - box[1]), box[2], box[3]];
    }
    await page.screenshot({ path: out, ...(box ? { clip: { x: box[0], y: box[1], width: box[2], height: box[3] } } : {}) });
    console.log("saved", out);
  } finally { await browser.close(); }
})().catch((e) => { console.error(e); process.exit(1); });
