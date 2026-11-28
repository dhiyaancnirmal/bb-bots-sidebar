// Run with: bb browser-automation run <session> --script-file measure-compare.js --script-host <host>
// Env-like constants are injected by sed in run-compare.sh. Compares computed
// styles of the OpenBot reference page (OpenBot's own CSS) against route 1.
const REF_URL = "http://127.0.0.1:47310/anatomy.html";
const ROUTE_URL = "http://127.0.0.1:47301/plugins/bot3/transcript/__ROOT__";

const refSel = {
  marker: ".chat-action-marker",
  markerContent: ".chat-action-marker-content",
  markerLabel: ".chat-action-marker-label",
  markerTime: ".chat-action-marker-time",
  userBubble: ".message-entry-user .ui-bubble-content",
  agentBubble: ".message-entry-agent .ui-bubble-content",
  userCopy: ".message-entry-user .message-copy",
  agentText: ".message-entry-agent .message-markdown p",
  agentStrong: ".message-entry-agent .message-markdown strong",
};
const routeSel = {
  marker: ".ob-marker",
  markerContent: ".ob-marker-content",
  markerLabel: ".ob-marker-label",
  markerTime: ".ob-marker-time",
  userBubble: ".ob-entry-user .ob-bubble-content",
  agentBubble: ".ob-bubble-muted .ob-bubble-content",
  userCopy: ".ob-entry-user .ob-copy",
  agentText: ".ob-bubble-muted [data-markdown-preview] p",
  agentStrong: ".ob-bubble-muted [data-markdown-preview] strong",
};

const measure = (sel) =>
  Object.fromEntries(
    Object.entries(sel).map(([k, s]) => {
      const e = document.querySelector(s);
      const c = getComputedStyle(e);
      const r = e.getBoundingClientRect();
      return [k, {
        height: Math.round(r.height * 10) / 10,
        fontSize: c.fontSize,
        lineHeight: c.lineHeight,
        color: c.color,
        background: c.backgroundColor,
        radius: c.borderTopLeftRadius,
        padding: c.paddingTop + " " + c.paddingRight,
        gap: c.columnGap,
        labelPadEnd: c.paddingInlineEnd,
        margin: c.marginTop + " " + c.marginBottom,
        weight: c.fontWeight,
        width: k === "marker" ? Math.round(r.width) : undefined,
      }];
    }),
  );

const p = await browser.getPage("cmp");
await p.goto(REF_URL);
await new Promise((r) => setTimeout(r, 600));
const ref = await p.evaluate(measure, refSel);
await p.goto(ROUTE_URL);
await new Promise((r) => setTimeout(r, 3500));
const route = await p.evaluate(measure, routeSel);

const diffs = [];
for (const k of Object.keys(refSel)) {
  for (const prop of Object.keys(ref[k])) {
    const a = ref[k][prop];
    const b = route[k][prop];
    // Bubble heights depend on the text; only compare shape/colour/type values.
    if (prop === "height" && !k.startsWith("marker")) continue;
    if (a !== b) diffs.push(`${k}.${prop}: openbot=${a} route1=${b}`);
  }
}
JSON.stringify({ diffs, ref, route }, null, 1);
