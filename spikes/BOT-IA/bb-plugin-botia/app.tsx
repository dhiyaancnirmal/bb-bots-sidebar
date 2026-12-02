// BOT-IA throwaway prototype: three sidebar layouts for "bots under BB projects", behind a picker.
// Everything is synthetic (data.ts). Nothing here reads or writes real BB or bot data.
import { useCallback, useState } from "react";
import { definePluginApp } from "@get-bb/plugin-sdk/app";
import { TooltipProvider } from "@/components/ui/tooltip";
import { AttentionFirst } from "./opt-attention";
import { BotsFirst } from "./opt-bots";
import { ProjectsFirst } from "./opt-projects";
import { Picker } from "./picker";
import { ProtoProvider } from "./shared";
import { CURRENT_THREAD, type Thread } from "./data";
import "../../../openbot.css";
import "./proto.css";

const VARIANTS = [
  { name: "Projects first", Component: ProjectsFirst },
  { name: "Bots first", Component: BotsFirst },
  { name: "Attention first", Component: AttentionFirst },
] as const;

const initial = () => {
  const v = parseInt(new URLSearchParams(location.search).get("v") ?? "", 10);
  return v >= 1 && v <= VARIANTS.length ? v - 1 : 0;
};

function ProtoSidebar() {
  const [variant, setVariant] = useState(initial);
  const [current, setCurrent] = useState(CURRENT_THREAD);
  const choose = useCallback((index: number) => {
    setVariant(index);
    const url = new URL(location.href);
    url.searchParams.set("v", String(index + 1));
    history.replaceState(history.state, "", url);
  }, []);
  const { Component } = VARIANTS[variant];
  return <ProtoProvider value={{ current, open: (thread: Thread) => setCurrent(thread.id) }}>
    <TooltipProvider><Component key={variant} /></TooltipProvider>
    <Picker names={VARIANTS.map((v) => v.name)} value={variant} onChange={choose} />
  </ProtoProvider>;
}

export default definePluginApp((app) => {
  app.slots.experimental_threadList({ id: "ia", title: "BotIA", description: "BOT-IA prototype: three layouts for bots under projects.", component: ProtoSidebar });
});
