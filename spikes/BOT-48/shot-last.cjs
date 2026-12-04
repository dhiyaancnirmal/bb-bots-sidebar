// BOT-48: screenshot the last occurrence of a text in a dev BB page (light), cropped around it.
//   node shot-last.cjs <url> <out.png> <text>
const { chromium } = require(process.env.PLAYWRIGHT ?? "/home/dhiyaan/.npm-global/lib/node_modules/playwright");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const [url, out, text] = process.argv.slice(2);
(async () => {
  const browser = await chromium.launch({ headless: true, args: ["--ignore-gpu-blocklist", "--enable-gpu", "--use-angle=gl-egl", "--enable-gpu-rasterization"] });
  try {
    const page = await (await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2, colorScheme: "light" })).newPage();
    await page.goto(url, { waitUntil: "load" });
    await sleep(8000);
    const box = await page.getByText(text, { exact: true }).last().boundingBox({ timeout: 10000 });
    console.log("box", JSON.stringify(box));
    await page.screenshot({ path: out, clip: { x: 300, y: Math.max(0, box.y - 90), width: 900, height: 330 } });
  } finally { await browser.close(); }
})().catch((e) => { console.error(e); process.exit(1); });
