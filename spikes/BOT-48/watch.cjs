// BOT-48: open a dev BB sidebar once and never touch it again; log one bot row's accessible name every
// 15 s and screenshot the sidebar at the start and whenever that name changes.
//   node watch.cjs <url> <bot name> <minutes> <out-prefix> [scheme]
const { chromium } = require(process.env.PLAYWRIGHT ?? "/home/dhiyaan/.npm-global/lib/node_modules/playwright");
const [url, botName, minutes, prefix, scheme = "dark"] = process.argv.slice(2);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const clip = { x: 50, y: 84, width: 262, height: 520 };
(async () => {
  const browser = await chromium.launch({ headless: true, args: ["--ignore-gpu-blocklist", "--enable-gpu", "--use-angle=gl-egl", "--enable-gpu-rasterization"] });
  try {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2, colorScheme: scheme });
    const page = await context.newPage();
    await page.goto(url, { waitUntil: "load" });
    await sleep(7000);
    // The bot's own row and, when present, its row in the Needs you strip.
    const read = () => page.evaluate((name) => [...document.querySelectorAll("button[aria-label]")]
      .map((b) => b.getAttribute("aria-label")).filter((label) => label.startsWith(name + ".") || label.startsWith(name + ",")), botName);
    let last = null, shots = 0;
    const end = Date.now() + Number(minutes) * 60000;
    while (Date.now() < end) {
      const labels = JSON.stringify(await read());
      const at = new Date().toISOString().slice(11, 19);
      if (labels !== last) {
        const out = `${prefix}-${shots++}.png`;
        await page.screenshot({ path: out, clip });
        console.log(at, "CHANGED", labels, out);
        last = labels;
      } else console.log(at, "same");
      await sleep(15000);
    }
  } finally { await browser.close(); }
})().catch((e) => { console.error(e); process.exit(1); });
