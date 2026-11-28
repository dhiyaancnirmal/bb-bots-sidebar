// BOT-3 spike frontend. Three routes to "draw a BB thread the OpenBot way":
//   1. /plugins/bot3/transcript/<root>  own renderer over sdk.threads.timeline
//   2. /plugins/bot3/embedded/<root>    stacked ThreadChat (variant="timeline")
//   3. content script (see content-script.ts) restyling BB's own thread view
// <root> is the first thread of a chain; `bb bot3 link` says what follows it.
import { useEffect, useState, type ReactNode } from "react";
import { Markdown, ThreadChat, definePluginApp, useRealtime, useRpc, useSdk } from "@get-bb/plugin-sdk/app";
import type { rpcContract, Link } from "./server";
import { mount } from "./content-script";
import "./openbot.css";

// ---- data ------------------------------------------------------------------

type Row = {
  id: string;
  kind: string;
  createdAt: number;
  role?: "user" | "assistant";
  text?: string;
  workKind?: string;
  status?: string;
  output?: string;
  command?: string;
  presentation?: { label?: { completed?: string; pending?: string }; title?: string; icon?: { glyph?: string } };
  children?: Row[] | null;
  operationKind?: string;
};

type Segment = { threadId: string; rows: Row[]; incoming: Link | null };

function useLinks() {
  const rpc = useRpc<typeof rpcContract>();
  const [links, setLinks] = useState<Link[] | null>(null);
  const refetch = () =>
    void rpc.call("links_get", null).then((r) => {
      setLinks(r.links);
      // Route 3's content script has no RPC access; hand it the links here.
      localStorage.setItem("bot3-links", JSON.stringify(r.links));
    });
  useEffect(refetch, [rpc]);
  useRealtime("links-changed", refetch);
  return links;
}

/** root → root's followers, following `from -> to` links. */
function chainFrom(root: string, links: Link[]): { id: string; incoming: Link | null }[] {
  const out = [{ id: root, incoming: null as Link | null }];
  for (let cur = root, guard = 0; guard < 20; guard++) {
    const next = links.find((l) => l.from === cur);
    if (!next) break;
    out.push({ id: next.to, incoming: next });
    cur = next.to;
  }
  return out;
}

function useSegments(root: string, links: Link[] | null): Segment[] | string {
  const sdk = useSdk();
  const [segments, setSegments] = useState<Segment[] | string>("loading");
  useEffect(() => {
    if (!links || !root) return;
    let live = true;
    const load = () =>
      Promise.all(
        chainFrom(root, links).map(async ({ id, incoming }) => {
          const t = await sdk.threads.timeline({ threadId: id, includeNestedRows: "true" });
          return { threadId: id, rows: t.rows as unknown as Row[], incoming };
        }),
      ).then((s) => live && setSegments(s), (e) => live && setSegments(`error: ${String(e)}`));
    void load();
    // No push channel exists for a plugin page's timeline reads, so poll.
    const timer = setInterval(() => void load(), 1000);
    return () => {
      live = false;
      clearInterval(timer);
    };
  }, [sdk, root, links]);
  return segments;
}

/** Turn rows hold tool calls in `children`; the final answer is a sibling row. */
function flatten(rows: Row[]): Row[] {
  return rows.flatMap((r) => (r.kind === "turn" ? flatten(r.children ?? []) : [r]));
}

// ---- OpenBot-shaped pieces ----------------------------------------------------

function formatTime(ms: number | string): string {
  const d = new Date(ms);
  return d.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });
}

/** ChatActionMarker anatomy: .ui-marker > summary > content > label + <time>. */
function SwitchMarker({ link }: { link: Link }) {
  return (
    <div className="ob-row">
      <div className="ob-marker" role="group" aria-label={link.text} data-kind={link.kind}>
        <div className="ob-marker-summary">
          <span className="ob-marker-content">
            <span className="ob-marker-label">{link.text}</span>
            <time className="ob-marker-time" dateTime={link.at}>
              {formatTime(link.at)}
            </time>
          </span>
        </div>
      </div>
    </div>
  );
}

function Bubble({ role, children }: { role: "user" | "assistant"; children: ReactNode }) {
  return (
    <div className="ob-row">
      <div className={`ob-entry ob-entry-${role}`}>
        <div className={`ob-bubble ob-bubble-${role === "user" ? "secondary" : "muted"}`}>
          <div className="ob-bubble-content">{children}</div>
        </div>
      </div>
    </div>
  );
}

function ToolLine({ row }: { row: Row }) {
  const p = row.presentation;
  return (
    <div className="ob-row ob-row-tool">
      <div className="ob-tool" data-status={row.status}>
        <span className="ob-tool-glyph" aria-hidden>
          {p?.icon?.glyph === "Terminal" ? ">_" : "▤"}
        </span>
        <span className="ob-tool-label">{p?.label?.completed ?? row.workKind}</span>
        <span className="ob-tool-title">{p?.title ?? row.command}</span>
      </div>
    </div>
  );
}

function Rows({ rows }: { rows: Row[] }) {
  return (
    <>
      {flatten(rows).map((r) => {
        if (r.kind === "conversation" && r.text?.trim()) {
          return r.role === "user" ? (
            <Bubble key={r.id} role="user">
              <p className="ob-copy">{r.text}</p>
            </Bubble>
          ) : (
            <Bubble key={r.id} role="assistant">
              <Markdown content={r.text} />
            </Bubble>
          );
        }
        if (r.kind === "work") return <ToolLine key={r.id} row={r} />;
        return null; // system rows (provisioning etc.) are not drawn
      })}
    </>
  );
}

// ---- Route 1: own renderer ------------------------------------------------------

function Transcript({ subPath }: { subPath: string }) {
  const root = subPath.split("/").filter(Boolean)[0] ?? "";
  const links = useLinks();
  const segments = useSegments(root, links);
  return (
    <div className="ob-root" data-testid="route1">
      <div className="ob-column">
        {typeof segments === "string" ? (
          <div className="ob-note">{segments}</div>
        ) : (
          segments.map((s) => (
            <div key={s.threadId} data-thread={s.threadId}>
              {s.incoming ? <SwitchMarker link={s.incoming} /> : null}
              <Rows rows={s.rows} />
            </div>
          ))
        )}
      </div>
    </div>
  );
}

// ---- Route 2: stacked ThreadChat ------------------------------------------------

function Embedded({ subPath }: { subPath: string }) {
  const root = subPath.split("/").filter(Boolean)[0] ?? "";
  const links = useLinks();
  const chain = links && root ? chainFrom(root, links) : [];
  const withComposer = subPath.split("/").includes("full");
  return (
    <div className="ob-root ob-embedded" data-testid="route2" style={{ overflowY: "auto", height: "100%" }}>
      <div className="ob-column">
        {chain.map(({ id, incoming }, i) => (
          <div key={id} data-thread={id}>
            {incoming ? <SwitchMarker link={incoming} /> : null}
            {/* /embedded/<root>/full: the last chat is a full ThreadChat, composer included */}
            <ThreadChat
              threadId={id}
              variant={withComposer && i === chain.length - 1 ? "full" : "timeline"}
              layout="document"
              className={`ob-chat-${i}`}
            />
          </div>
        ))}
      </div>
    </div>
  );
}

// ---- Hybrid: route 1 for finished history, one native ThreadChat for the live thread ----

function Hybrid({ subPath }: { subPath: string }) {
  const root = subPath.split("/").filter(Boolean)[0] ?? "";
  const links = useLinks();
  const chain = links && root ? chainFrom(root, links) : [];
  const segments = useSegments(root, links);
  const live = chain[chain.length - 1];
  const history = typeof segments === "string" ? [] : segments.slice(0, -1);
  if (!live) return <div className="ob-root ob-note">loading</div>;
  return (
    <div className="ob-root ob-embedded" data-testid="hybrid" style={{ height: "100%" }}>
      <ThreadChat
        threadId={live.id}
        variant="full"
        layout="contained"
        leadingContent={
          <div className="ob-column">
            {history.map((s) => (
              <div key={s.threadId} data-thread={s.threadId}>
                {s.incoming ? <SwitchMarker link={s.incoming} /> : null}
                <Rows rows={s.rows} />
              </div>
            ))}
            {live.incoming ? <SwitchMarker link={live.incoming} /> : null}
          </div>
        }
      />
    </div>
  );
}

// ---- Probe: what does `afterTag` return? ------------------------------------------

function TagProbe({ subPath }: { subPath: string }) {
  const sdk = useSdk();
  const threadId = subPath.split("/").filter(Boolean)[0] ?? "";
  const [out, setOut] = useState("loading");
  useEffect(() => {
    if (!threadId) return;
    (async () => {
      const first = await sdk.threads.timeline({ threadId, includeNestedRows: "true" });
      const again = await sdk.threads.timeline({ threadId, afterTag: first.tag });
      setOut(
        JSON.stringify({ firstKeys: Object.keys(first), firstRows: first.rows.length, tag: first.tag, againKeys: Object.keys(again), again: JSON.stringify(again).slice(0, 400) }, null, 1),
      );
    })().catch((e) => setOut(`ERR ${String(e)}`));
  }, [sdk, threadId]);
  return <pre data-testid="tagprobe" style={{ fontSize: 11, whiteSpace: "pre-wrap", padding: 8 }}>{out}</pre>;
}

// ---- Probe: what does a plugin see DURING a running turn? ---------------------------
// Samples timeline rows, the event list and the thread status every 400 ms for
// 16 s, and puts a native ThreadChat (timeline variant) beside the samples so a
// test can compare its whole-container text with the plugin-visible data.

function StreamProbe({ subPath }: { subPath: string }) {
  const sdk = useSdk();
  const threadId = subPath.split("/").filter(Boolean)[0] ?? "";
  const [samples, setSamples] = useState<string[]>([]);
  useEffect(() => {
    if (!threadId) return;
    const t0 = Date.now();
    let live = true;
    const tick = async () => {
      try {
        const [tl, ev, th] = await Promise.all([
          sdk.threads.timeline({ threadId, includeNestedRows: "true" }),
          sdk.threads.events.list({ threadId, order: "desc", limit: "5" }),
          sdk.threads.get({ threadId }),
        ]);
        const rows = flatten(tl.rows as unknown as Row[]).map((r) => `${r.kind}:${r.role ?? r.workKind ?? r.operationKind ?? ""}:${r.status ?? ""}:${r.text?.length ?? 0}`);
        const evs = (ev as unknown as { events?: { type: string; seq: number }[] }).events ?? [];
        const sample = `${((Date.now() - t0) / 1000).toFixed(1)}s status=${(th as unknown as { status: string }).status} maxSeq=${tl.maxSeq} thinking=${tl.activeThinking ? "yes" : "no"} rows=[${rows.join(" ")}] lastEvents=[${evs.map((e) => `${e.type}#${e.seq}`).join(",")}] native=${document.querySelector("[data-thread] ")?.textContent?.length ?? 0}`;
        if (live) setSamples((s) => [...s, sample]);
      } catch (e) {
        if (live) setSamples((s) => [...s, `ERR ${String(e)}`]);
      }
    };
    const timer = setInterval(() => void tick(), 400);
    const stop = setTimeout(() => clearInterval(timer), 16000);
    return () => {
      live = false;
      clearInterval(timer);
      clearTimeout(stop);
    };
  }, [sdk, threadId]);
  return (
    <div style={{ padding: 8 }}>
      <pre data-testid="streamprobe" style={{ fontSize: 10, whiteSpace: "pre-wrap" }}>{samples.join("\n")}</pre>
      <div data-thread={threadId}>
        <ThreadChat threadId={threadId} variant="timeline" layout="document" />
      </div>
    </div>
  );
}

export default definePluginApp((app) => {
  app.contentScripts.register({ id: "restyle-thread", mount });
  app.slots.navPanel({ id: "hybrid", title: "BOT-3 hybrid", icon: "Combine", path: "hybrid", component: Hybrid });
  app.slots.navPanel({ id: "streamprobe", title: "BOT-3 stream probe", icon: "Bug", path: "streamprobe", component: StreamProbe });
  app.slots.navPanel({ id: "tagprobe", title: "BOT-3 tag probe", icon: "Bug", path: "tagprobe", component: TagProbe });
  app.slots.navPanel({ id: "transcript", title: "BOT-3 route 1", icon: "MessageSquare", path: "transcript", component: Transcript });
  app.slots.navPanel({ id: "embedded", title: "BOT-3 route 2", icon: "Layers", path: "embedded", component: Embedded });
});
