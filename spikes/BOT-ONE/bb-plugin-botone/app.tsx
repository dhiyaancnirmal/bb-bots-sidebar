// BOT-ONE spike frontend. Question: can the newest segment of a bot's conversation
// show every earlier segment, in full, inside BB's own thread view?
//
// Route M (the candidate): `experimental_messageMetadata` with placement "above"
// mounts on the newest segment's first user message (the handoff) and renders each
// earlier segment with the host's own `ThreadChat variant="timeline" layout="document"`,
// oldest first, with a divider after each one.
//
// Route P (comparison): a plugin page with the same stacked history as
// `leadingContent` of the live segment's full `ThreadChat` (BOT-3's hybrid, with
// native history instead of a custom renderer).
import { createContext, useContext, useEffect, useRef, useState } from "react";
import { ThreadChat, definePluginApp, useRpc } from "@get-bb/plugin-sdk/app";
import type { ExperimentalMessageMetadataProps } from "@get-bb/plugin-sdk/app";
import type { rpcContract } from "./server";

type Chain = { earlier: { threadId: string; label: string }[]; anchorMessageId: string | null };

/** True inside a history block, so nested ThreadChats do not render history again. */
const InHistory = createContext(false);

declare global {
  interface Window {
    __botone?: { events: { at: number; what: string; threadId: string }[] };
  }
}
function mark(what: string, threadId: string) {
  const w = window as Window;
  (w.__botone ??= { events: [] }).events.push({ at: performance.now(), what, threadId });
}

function useChain(threadId: string) {
  const rpc = useRpc<typeof rpcContract>();
  const [chain, setChain] = useState<Chain | null>(null);
  useEffect(() => {
    let live = true;
    void rpc.call("chain_get", { threadId }).then((c) => live && setChain(c));
    return () => {
      live = false;
    };
  }, [rpc, threadId]);
  return chain;
}

function Divider({ label }: { label: string }) {
  return (
    <div
      data-botone="divider"
      role="separator"
      aria-label={label}
      style={{ display: "flex", alignItems: "center", gap: 8, margin: "16px 0", fontSize: 12, opacity: 0.7 }}
    >
      <span style={{ flex: 1, borderTop: "1px solid currentColor", opacity: 0.3 }} />
      <span>{label}</span>
      <span style={{ flex: 1, borderTop: "1px solid currentColor", opacity: 0.3 }} />
    </div>
  );
}

function History({ chain }: { chain: Chain }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    for (const s of chain.earlier) mark("history-mounted", s.threadId);
  }, [chain]);
  return (
    <InHistory.Provider value={true}>
      <div ref={ref} data-botone="history" style={{ width: "100%" }}>
        {chain.earlier.map((s) => (
          <div key={s.threadId} data-botone-segment={s.threadId}>
            <ThreadChat threadId={s.threadId} variant="timeline" layout="document" />
            <Divider label={s.label} />
          </div>
        ))}
      </div>
    </InHistory.Provider>
  );
}

function AboveHandoff({ message }: ExperimentalMessageMetadataProps) {
  const nested = useContext(InHistory);
  const chain = useChain(message.threadId);
  if (nested || message.role !== "user" || !chain || chain.earlier.length === 0) return null;
  if (chain.anchorMessageId !== message.id) return null;
  return <History chain={chain} />;
}

function Page({ subPath }: { subPath: string }) {
  const threadId = subPath.split("/").filter(Boolean)[0] ?? "";
  const chain = useChain(threadId);
  if (!chain) return <div>loading</div>;
  return (
    <div style={{ height: "100%" }} data-botone="page">
      <ThreadChat threadId={threadId} variant="full" layout="contained" leadingContent={<History chain={chain} />} />
    </div>
  );
}

export default definePluginApp((app) => {
  app.slots.experimental_messageMetadata({ id: "earlier-segments", placement: "above", component: AboveHandoff });
  app.slots.navPanel({ id: "page", title: "BOT-ONE page", icon: "Layers", path: "page", component: Page });
});
