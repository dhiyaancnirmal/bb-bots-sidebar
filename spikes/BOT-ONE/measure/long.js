const p = await browser.getPage("main");
const TARGET = "TURNTAG";
// scroll until the target reply is in view
for (let i = 0; i < 200; i++) {
  const found = await p.evaluate((t) => { const el = [...document.querySelectorAll("p, div, span")].find(e => e.childElementCount === 0 && e.textContent.includes("Done with " + t + ":")); if (el) { el.scrollIntoView({ block: "center" }); return true; } return false; }, TARGET);
  if (found) break;
  await p.mouse.move(870, 400); await p.mouse.wheel({ deltaY: DIR }); await new Promise(r => setTimeout(r, 150));
}
await new Promise(r => setTimeout(r, 800));
// click the "Worked for" disclosure just above that reply
const clicked = await p.evaluate((t) => {
  const reply = [...document.querySelectorAll("*")].find(e => e.childElementCount === 0 && e.textContent.includes("Done with " + t + ":"));
  if (!reply) return "no reply";
  const ry = reply.getBoundingClientRect().top;
  const cands = [...document.querySelectorAll("button, [role=button], summary")].filter(b => /Worked for/.test(b.textContent));
  const best = cands.map(b => [b, ry - b.getBoundingClientRect().top]).filter(([, d]) => d > 0).sort((x, y) => x[1] - y[1])[0];
  if (!best) return "no disclosure"; best[0].click(); return "clicked " + Math.round(best[1]);
}, TARGET);
await new Promise(r => setTimeout(r, 1200));
const tools = await p.evaluate(() => [...document.querySelectorAll("button, [role=button]")].map(b => b.textContent.trim()).filter(t => /npm run dump|Read src\/mod/.test(t)).slice(0, 6));
// expand the dump row
await p.evaluate(() => { const b = [...document.querySelectorAll("button, [role=button]")].filter(b => /npm run dump/.test(b.textContent)).pop(); if (b) b.click(); });
await new Promise(r => setTimeout(r, 1500));
const out = await p.evaluate(() => { const t = document.body.innerText; const m = [...t.matchAll(/line (\d+) of the long output/g)].map(x => +x[1]);
  const pre = [...document.querySelectorAll("pre, code, [class*=terminal], [class*=output]")].filter(e => /long output/.test(e.textContent)).map(e => ({ tag: e.tagName, h: Math.round(e.getBoundingClientRect().height), sh: e.scrollHeight, lines: (e.textContent.match(/long output/g) || []).length, hasEnd: /END-OF-LONG-OUTPUT/.test(e.textContent), cls: e.className.toString().slice(0, 60) }));
  return { visibleLines: m.length, maxLine: m.length ? Math.max(...m) : 0, hasEndText: /END-OF-LONG-OUTPUT/.test(t), pre: pre.slice(0, 4), truncNote: (t.match(/(truncated|lines hidden|more lines|show all|show more)[^\n]{0,60}/i) || [null])[0] };
});
await p.screenshot({ path: "SHOTDIR/SHOTNAME.png", type: "png" });
({ clicked, tools, out })
