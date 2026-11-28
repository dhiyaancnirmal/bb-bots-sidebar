// Route 3 probe: decorate BB's OWN thread view (/projects/<p>/threads/<id>) from a content
// script. It has no SDK, no RPC and no thread snapshot (see the SDK docs), so
// the link data reaches it through localStorage, written by the route-1 page.
// It: (1) switches on a dark OpenBot-style stylesheet for BB's message DOM,
// (2) inserts a switch marker above the first row of a thread that continues
// another one. It can only decorate the thread on screen: the earlier
// thread's history is not in this DOM.
import type { PluginContentScriptContext } from "@get-bb/plugin-sdk/app";

type Link = { from: string; to: string; kind: string; text: string; at: string };

const STYLE = `
.ob3-marker{display:flex;width:min(680px,calc(100% - 24px));min-height:24px;align-items:center;justify-content:center;margin:12px auto 4px;color:#979797;font-size:13px;line-height:18px;text-align:center}
.ob3-marker-content{display:flex;gap:4px;align-items:center}
.ob3-marker-label{padding-inline-end:6px;white-space:nowrap}
.ob3-marker time{white-space:nowrap;font-variant-numeric:tabular-nums}
html.ob3-on [data-timeline-row-id] .rounded-xl.border{border-color:transparent;border-radius:22px;background:#242424;padding:8px 12px;font-size:15px;line-height:1.625}
`;

function threadIdFromPath(): string | null {
  return /\/threads\/(thr_[a-z0-9]+)/.exec(location.pathname)?.[1] ?? null;
}

export function mount({ signal }: PluginContentScriptContext) {
  const style = document.createElement("style");
  style.dataset.ob3 = "style";
  style.textContent = STYLE;
  document.head.appendChild(style);
  document.documentElement.classList.add("ob3-on");

  const sync = () => {
    document.querySelectorAll("[data-ob3-marker]").forEach((n) => n.remove());
    const id = threadIdFromPath();
    if (!id) return;
    let links: Link[] = [];
    try {
      links = JSON.parse(localStorage.getItem("bot3-links") ?? "[]") as Link[];
    } catch {
      /* ignore */
    }
    const link = links.find((l) => l.to === id);
    const first = document.querySelector("[data-timeline-row-id]");
    if (!link || !first?.parentElement) return;
    const el = document.createElement("div");
    el.dataset.ob3Marker = "1";
    el.className = "ob3-marker";
    el.innerHTML = `<span class="ob3-marker-content"><span class="ob3-marker-label"></span><time></time></span>`;
    el.querySelector(".ob3-marker-label")!.textContent = link.text;
    const time = el.querySelector("time")!;
    time.dateTime = link.at;
    time.textContent = new Date(link.at).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });
    first.parentElement.insertBefore(el, first);
  };

  let queued = false;
  const observer = new MutationObserver(() => {
    if (queued) return;
    queued = true;
    requestAnimationFrame(() => {
      queued = false;
      // Re-running removes and re-adds our own node, which would re-trigger the
      // observer forever; only act when the marker is missing or misplaced.
      const id = threadIdFromPath();
      const has = document.querySelector("[data-ob3-marker]") !== null;
      const wants = id !== null && (JSON.parse(localStorage.getItem("bot3-links") ?? "[]") as Link[]).some((l) => l.to === id);
      if (has !== wants) sync();
    });
  });
  observer.observe(document.body, { childList: true, subtree: true });
  sync();

  signal.addEventListener("abort", () => observer.disconnect());
  return () => {
    observer.disconnect();
    style.remove();
    document.documentElement.classList.remove("ob3-on");
    document.querySelectorAll("[data-ob3-marker]").forEach((n) => n.remove());
  };
}
