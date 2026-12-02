// Measured check: no row shows a truncated name beside a visible role chip. CSS-only fix, so jsdom cannot test it.
const [pr, th] = ids["Which license for the docs?"].split("/");
await open("/projects/" + pr + "/threads/" + th);
await p.mouse.move(900, 500);
await sleep(2500);
const rows = await p.evaluate(() => [...document.querySelectorAll(".agent-row")].map((r) => {
  const title = r.querySelector(".agent-row-title"), name = r.querySelector(".agent-row-title strong"), chip = r.querySelector(".agent-role-badge");
  const tb = title.getBoundingClientRect(), cb = chip ? chip.getBoundingClientRect() : null;
  return { name: name.textContent, nameTruncated: name.scrollWidth > name.clientWidth, chip: chip ? chip.textContent : null, chipVisible: !!cb && cb.top >= tb.top - 1 && cb.bottom <= tb.bottom + 1 && cb.width >= 20, chipWidth: cb ? Math.round(cb.width) : 0 };
}));
await shot("chip-measure");
return JSON.stringify({ viewport: 1440, sidebarWidth: await p.evaluate(() => Math.round(document.querySelector(".ob")?.getBoundingClientRect().width || 0)), rows, violation: rows.some((r) => r.nameTruncated && r.chipVisible) });
