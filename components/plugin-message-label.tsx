import { useEffect, useState } from "react";
import { useRpc, type ExperimentalMessageMetadataProps } from "@get-bb/plugin-sdk/app";
import type { rpcContract } from "../contract";
import type { PluginMessageLabel } from "../lib/plugin-messages";
import "../openbot.css";

type Rpc = ReturnType<typeof useRpc<typeof rpcContract>>;

// A message's label never changes, so each id is read once per page and every message
// that mounts in the same tick shares one RPC call.
const labels = new Map<string, PluginMessageLabel | null>();
const waiting = new Map<string, Array<(value: PluginMessageLabel | null) => void>>();
let pending: string[] = [];
let scheduled = false;

function read(rpc: Rpc, id: string): Promise<PluginMessageLabel | null> {
  return new Promise((resolve) => {
    const list = waiting.get(id);
    if (list) { list.push(resolve); return; }
    waiting.set(id, [resolve]);
    pending.push(id);
    if (scheduled) return;
    scheduled = true;
    queueMicrotask(() => {
      scheduled = false;
      const batch = pending.splice(0, pending.length);
      for (let start = 0; start < batch.length; start += 100) {
        const keys = batch.slice(start, start + 100);
        const settle = (result: Record<string, PluginMessageLabel | null> | null) => {
          for (const key of keys) {
            const value = result?.[key] ?? null;
            if (result) labels.set(key, value);
            for (const done of waiting.get(key) ?? []) done(value);
            waiting.delete(key);
          }
        };
        rpc.call("plugin_message_labels", { keys }).then(settle, () => settle(null));
      }
    });
  });
}

/**
 * BB draws a message the plugin sent without a sender (the worker board, `bb bots message`
 * from a bare CLI) as a user bubble. This quiet line above it says it is not Dhiyaan's (BOT-39).
 */
export function PluginMessageLabelLine({ message }: ExperimentalMessageMetadataProps) {
  const rpc = useRpc<typeof rpcContract>();
  const eligible = message.role === "user" && message.initiator === "user";
  // Keyed by id, so a slot BB reuses for another message never shows the previous message's label.
  const [loaded, setLoaded] = useState<{ id: string; value: PluginMessageLabel | null } | null>(null);
  useEffect(() => {
    if (!eligible || labels.has(message.id)) return;
    let live = true;
    void read(rpc, message.id).then((value) => { if (live) setLoaded({ id: message.id, value }); });
    return () => { live = false; };
  }, [eligible, message.id, rpc]);
  const label = !eligible ? null : labels.has(message.id) ? labels.get(message.id)! : loaded?.id === message.id ? loaded.value : null;
  if (!eligible || !label) return null;
  return <div className="ob-plugin-message-label" data-kind={label.kind} role="note" title={label.label}>{label.label}</div>;
}
