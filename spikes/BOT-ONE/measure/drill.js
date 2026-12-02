const p = await browser.getPage("main");
const clickText = (re) => p.evaluate((src) => { const r = new RegExp(src); const b = [...document.querySelectorAll("button, [role=button], summary")].filter(b => r.test(b.textContent) && b.getBoundingClientRect().top > 0 && b.getBoundingClientRect().top < 900).pop(); if (!b) return false; b.click(); return b.textContent.trim().slice(0, 60); }, re);
const a = await clickText("^Explored 1 file, ran 1 command");
await new Promise(r => setTimeout(r, 800));
const rows = await p.evaluate(() => [...document.querySelectorAll("button, [role=button]")].map(b => b.textContent.trim()).filter(t => /dump|mod-TURN-SegA-20/.test(t)).slice(0, 5));
const b = await clickText("npm run dump");
await new Promise(r => setTimeout(r, 1500));
const out = await p.evaluate(() => { const t = document.body.innerText; const m = [...t.matchAll(/line (\d+) of the long output/g)].map(x => +x[1]);
  const box = [...document.querySelectorAll("*")].filter(e => /line 1 of the long output/.test(e.textContent) && e.childElementCount < 50).sort((x, y) => x.textContent.length - y.textContent.length)[0];
  let sc = box; while (sc && !(sc.scrollHeight > sc.clientHeight + 5 && /(auto|scroll|hidden)/.test(getComputedStyle(sc).overflowY))) sc = sc.parentElement;
  return { renderedLineMatches: m.length, maxLineInText: m.length ? Math.max(...m) : 0, endMarkerInDom: /END-OF-LONG-OUTPUT/.test(document.body.textContent), boxText: box ? box.textContent.length : 0,
    scroller: sc ? { cls: sc.className.toString().slice(0, 70), h: sc.clientHeight, sh: sc.scrollHeight, ov: getComputedStyle(sc).overflowY } : null,
    note: (document.body.innerText.match(/[^\n]*(truncat|hidden|omitted|more lines|Show full|Show all|Expand)[^\n]*/i) || [null])[0] };
});
await p.screenshot({ path: "SHOTDIR/big-long20-open.png", type: "png" });
({ a, rows, b, out })
