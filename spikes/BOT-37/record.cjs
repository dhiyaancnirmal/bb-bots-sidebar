// BOT-37 recording: drive one dev-instance thread through Claude Code -> Codex ->
// Claude Code -> Devin with BB's own model picker and composer, and record it.
// Chromium runs headless on Doji's Radeon Vega 8 (asserted below; never SwiftShader).
// Frames come from the CDP screencast with their compositor timestamps and are
// resampled to a constant 60 fps by ffmpeg, so motion keeps its real timing.
//
//   node spikes/BOT-37/record.cjs <thread-url> <thread-id> <out-dir>
const { chromium } = require(process.env.PLAYWRIGHT ?? "/home/dhiyaan/.npm-global/lib/node_modules/playwright");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const [url, threadId, outDir] = process.argv.slice(2);
const TBB = process.env.TBB ?? `${process.env.HOME}/scratch/bot37/dev/bin/tbb`;
const STEPS = [
  { model: "Codex · GPT-6.2 Sol", text: "Which three dishes did we pick? Add a drink to go with them, in one line." },
  { model: "Claude Code · Haiku 5.5", text: "Back to Claude. Swap one dish for something vegetarian and list the menu in one line." },
  { model: "Devin · SWE-2.1", text: "Turn the final menu into a three-item shopping list, one line." },
];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function status() {
  return execFileSync(TBB, ["thread", "show", threadId], { encoding: "utf8" }).match(/Status:\s*(\S+)/)?.[1];
}
async function waitIdle() {
  await sleep(4000);
  for (let i = 0; i < 120 && status() !== "idle"; i++) await sleep(1500);
  await sleep(2500);
}

(async () => {
  fs.mkdirSync(path.join(outDir, "frames"), { recursive: true });
  const browser = await chromium.launch({
    headless: true,
    args: ["--ignore-gpu-blocklist", "--enable-gpu", "--use-angle=gl-egl", "--enable-gpu-rasterization"],
  });
  try {
    const probe = await browser.newPage();
    const renderer = await probe.evaluate(() => {
      const gl = document.createElement("canvas").getContext("webgl");
      return gl.getParameter(gl.getExtension("WEBGL_debug_renderer_info").UNMASKED_RENDERER_WEBGL);
    });
    console.log("RENDERER", renderer);
    if (!/Radeon/i.test(renderer) || /swiftshader|llvmpipe/i.test(renderer)) throw new Error("No real GPU");
    await probe.close();

    const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });
    const page = await context.newPage();
    await page.goto(url, { waitUntil: "load" });
    await sleep(6000);

    const cdp = await context.newCDPSession(page);
    const frames = [];
    cdp.on("Page.screencastFrame", async ({ data, metadata, sessionId }) => {
      const file = path.join(outDir, "frames", `${String(frames.length).padStart(6, "0")}.jpg`);
      fs.writeFileSync(file, Buffer.from(data, "base64"));
      frames.push({ file, t: metadata.timestamp });
      await cdp.send("Page.screencastFrameAck", { sessionId }).catch(() => {});
    });
    await cdp.send("Page.startScreencast", { format: "jpeg", quality: 92, everyNthFrame: 1 });
    await sleep(2500);

    for (const step of STEPS) {
      await page.getByRole("button", { name: /^Provider, model and reasoning/ }).click();
      await sleep(900);
      await page.getByPlaceholder("Search models").pressSequentially(step.model.split(" · ")[1], { delay: 60 });
      await sleep(700);
      // Radix keeps overlapping option rows during the filter animation; click the exact row in the DOM.
      const picked = await page.evaluate((model) => {
        const rows = [...document.querySelectorAll("[role=option]")].filter(
          (row) => !row.disabled && (row.textContent ?? "").trim().startsWith(model),
        );
        rows[0]?.scrollIntoView({ block: "nearest" });
        rows[0]?.click();
        return rows.length;
      }, step.model);
      if (!picked) throw new Error(`no enabled option for ${step.model}`);
      await sleep(900);
      // The picker's dismiss layer still covers the page after a DOM click; close it, then focus the composer.
      if (await page.getByPlaceholder("Search models").isVisible().catch(() => false)) await page.keyboard.press("Escape");
      await sleep(400);
      await page.locator("#thread-detail-follow-up-composer").focus();
      await page.keyboard.type(step.text, { delay: 35 });
      await sleep(500);
      await page.keyboard.press("Enter");
      console.log("sent", step.model, new Date().toISOString());
      await waitIdle();
    }
    await sleep(2000);
    await cdp.send("Page.stopScreencast");
    await sleep(500);

    // Constant 60 fps from the compositor timestamps.
    const lines = ["ffconcat version 1.0"];
    for (let i = 0; i < frames.length; i++) {
      const next = frames[i + 1]?.t ?? frames[i].t + 1 / 60;
      lines.push(`file '${frames[i].file}'`, `duration ${Math.max(next - frames[i].t, 1 / 600).toFixed(6)}`);
    }
    lines.push(`file '${frames[frames.length - 1].file}'`);
    fs.writeFileSync(path.join(outDir, "frames.ffconcat"), lines.join("\n"));
    const span = frames[frames.length - 1].t - frames[0].t;
    console.log("FRAMES", frames.length, "SPAN_S", span.toFixed(1), "MEAN_FPS", (frames.length / span).toFixed(1));
    execFileSync("ffmpeg", [
      "-y", "-loglevel", "error", "-f", "concat", "-safe", "0", "-i", path.join(outDir, "frames.ffconcat"),
      "-vf", "fps=60,scale=2880:1800:flags=lanczos", "-c:v", "libx264", "-preset", "slow", "-crf", "16",
      "-pix_fmt", "yuv420p", "-r", "60", "-movflags", "+faststart", path.join(outDir, "bot37-switch.mp4"),
    ], { stdio: "inherit" });
    await page.screenshot({ path: path.join(outDir, "final.png") });
  } finally {
    await browser.close();
  }
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
