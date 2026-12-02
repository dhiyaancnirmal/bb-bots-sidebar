import { createContext, useCallback, useContext, useRef, useState } from "react";
import type { CSSProperties, KeyboardEvent, ReactNode, SVGProps } from "react";
import { BotIcon } from "../../../components/bot-icon";
import { ChevronDown, MessageCircleQuestionMark, Plus, Split, XMark } from "../../../components/ob/icons";
import { ago, strongest, subtitle, statusWord, type Bot, type Project, type Status, type Thread, botRoots, flat, newest, statusOf } from "./data";

export { ChevronDown, MessageCircleQuestionMark, Plus, Split, XMark };

// ---- extra icons (same lucide-style strokes as components/ob/icons.tsx) ----------------------------
function Icon({ children, ...props }: SVGProps<SVGSVGElement>) {
  return <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" {...props}>{children}</svg>;
}
export const Folder = (p: SVGProps<SVGSVGElement>) => <Icon {...p}><path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z" /></Icon>;
export const PinIcon = (p: SVGProps<SVGSVGElement>) => <Icon {...p}><path d="M12 17v5" /><path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z" /></Icon>;
export const UserIcon = (p: SVGProps<SVGSVGElement>) => <Icon {...p}><circle cx="12" cy="8" r="4" /><path d="M20 21a8 8 0 0 0-16 0" /></Icon>;
export const Check = (p: SVGProps<SVGSVGElement>) => <Icon {...p}><path d="M20 6 9 17l-5-5" /></Icon>;
export const ChevronsUpDown = (p: SVGProps<SVGSVGElement>) => <Icon {...p}><path d="m7 15 5 5 5-5" /><path d="m7 9 5-5 5 5" /></Icon>;
export const Ellipsis = (p: SVGProps<SVGSVGElement>) => <Icon {...p}><circle cx="12" cy="12" r="1" /><circle cx="19" cy="12" r="1" /><circle cx="5" cy="12" r="1" /></Icon>;
export const Link2 = (p: SVGProps<SVGSVGElement>) => <Icon {...p}><path d="M9 17H7A5 5 0 0 1 7 7h2" /><path d="M15 7h2a5 5 0 1 1 0 10h-2" /><path d="M8 12h8" /></Icon>;
export const CornerDownLeft = (p: SVGProps<SVGSVGElement>) => <Icon {...p}><path d="M20 4v7a4 4 0 0 1-4 4H4" /><path d="m9 10-5 5 5 5" /></Icon>;

// ---- shared state ---------------------------------------------------------------------------------
type Ctx = { current: string; open: (thread: Thread) => void };
const ProtoCtx = createContext<Ctx>({ current: "", open: () => {} });
export const ProtoProvider = ProtoCtx.Provider;
export const useProto = () => useContext(ProtoCtx);

/** Set of open keys, toggled one at a time. */
export function useOpenSet(initial: readonly string[] = []) {
  const [set, setSet] = useState<ReadonlySet<string>>(() => new Set(initial));
  const toggle = useCallback((key: string) => setSet((s) => { const n = new Set(s); if (n.has(key)) n.delete(key); else n.add(key); return n; }), []);
  return [set, toggle] as const;
}

// ---- keyboard: j/k and arrows move between rows, ←/→ fold, Enter opens (buttons do it natively) -------
export function useListKeys() {
  const ref = useRef<HTMLElement | null>(null);
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    const root = ref.current;
    if (!root) return;
    const rows = [...root.querySelectorAll<HTMLElement>("[data-nav]")].filter((el) => el.offsetParent !== null);
    const at = rows.indexOf(document.activeElement as HTMLElement);
    const go = (i: number) => { const el = rows[Math.max(0, Math.min(rows.length - 1, i))]; el?.focus(); };
    const key = event.key;
    if (key === "ArrowDown" || key === "j") { go(at + 1); }
    else if (key === "ArrowUp" || key === "k") { go(at < 0 ? 0 : at - 1); }
    else if (key === "Home") { go(0); }
    else if (key === "End") { go(rows.length - 1); }
    else if (key === "ArrowRight" || key === "ArrowLeft") {
      const active = document.activeElement as HTMLElement | null;
      const el = active?.hasAttribute("aria-expanded") ? active : active?.closest(".agent-row-top")?.querySelector<HTMLElement>("[aria-expanded]") ?? null;
      const expanded = el?.getAttribute("aria-expanded");
      if (!el || expanded === null || expanded === undefined) return;
      if ((key === "ArrowRight") === (expanded === "false")) el.click();
    } else return;
    // Never let the prototype picker see these keys (it also listens for ←/→).
    event.preventDefault();
    event.stopPropagation();
  };
  return { ref: ref as React.RefObject<HTMLDivElement>, onKeyDown };
}

// ---- avatar + badge ------------------------------------------------------------------------------
export const moodOf = (s: Status) => s === "waiting" ? "waiting" as const : s === "error" ? "failed" as const : s === "working" ? "working" as const : "idle" as const;

export function BotAvatar({ bot, status, size }: { bot: Bot; status: Status; size: number }) {
  return <BotIcon avatar={{ ...bot.avatar, motion: "calm" }} size={size} mood={moodOf(status)} workingFaces idleVariant={0} selected={false} />;
}

export function StatusBadge({ status, unread = 0 }: { status: Status; unread?: number }) {
  if (status === "idle") return null;
  return <span className={`agent-row-agent-status agent-row-agent-status-${status}`} data-state={status} aria-hidden="true">
    {status === "working" ? <span className="agent-row-thinking-dots"><i /><i /><i /></span> : null}
    {status === "waiting" ? <MessageCircleQuestionMark /> : null}
    {status === "error" ? <XMark /> : null}
    {status === "unread" ? <span className="agent-row-unread-count">{unread > 9 ? "9+" : unread || 1}</span> : null}
  </span>;
}

export function ThreadState({ status }: { status: Status }) {
  if (status === "idle") return <Split />;
  return <span className="ob-thread-state" data-kind={status} role="img" aria-label={statusWord(status)}>
    {status === "working" ? <span className="ob-thread-state-working"><span className="agent-row-thinking-dots"><i /><i /><i /></span></span> : null}
    {status === "waiting" ? <span className="ob-thread-state-icon"><MessageCircleQuestionMark /></span> : null}
    {status === "error" ? <span className="ob-thread-state-icon"><XMark /></span> : null}
    {status === "unread" ? <span className="ob-thread-unread" /> : null}
  </span>;
}

// ---- thread rows ------------------------------------------------------------------------------------
export function ThreadTree({ threads, depth = 0, openSet, toggle, chip }: {
  threads: readonly Thread[]; depth?: number; openSet: ReadonlySet<string>; toggle: (key: string) => void;
  /** Right-aligned muted label that replaces the time (Option B shows the project here). */
  chip?: (thread: Thread) => ReactNode;
}) {
  const { current, open } = useProto();
  return <ul className={depth ? "ob-thread-children" : undefined}>
    {threads.map((thread) => {
      const kids = thread.children ?? [];
      // A branch is open if toggled, or when it hides the open conversation.
      const hidesCurrent = flat(kids).some((k) => k.id === current);
      const isOpen = openSet.has(thread.id) || hidesCurrent;
      return <li key={thread.id}>
        <div className="ob-thread-row-shell" style={{ "--ob-thread-depth": depth } as CSSProperties}>
          {kids.length ? <button type="button" className="ob-thread-disclosure" aria-expanded={isOpen} data-nav-skip
            aria-label={`${isOpen ? "Hide" : "Show"} ${kids.length} child conversation${kids.length === 1 ? "" : "s"} for ${thread.title}`} onClick={() => toggle(thread.id)}><ChevronDown /></button>
            : <span className="ob-thread-disclosure-slot" aria-hidden="true" />}
          <button type="button" className="ob-chat-row" data-nav aria-current={current === thread.id ? "page" : undefined} onClick={() => open(thread)}>
            <span className="ob-thread-icon"><ThreadState status={thread.status} /></span>
            <span className="ob-thread-title">{thread.title}</span>
            {chip ? chip(thread) : <span className="ob-thread-time">{ago(thread.age)}</span>}
          </button>
        </div>
        {kids.length && isOpen ? <ThreadTree threads={kids} depth={depth + 1} openSet={openSet} toggle={toggle} chip={chip} /> : null}
      </li>;
    })}
  </ul>;
}

/** A project's own label, quiet: the folder glyph keeps it from reading as a status. */
export function ProjectChip({ project, personal }: { project: Project | null; personal?: boolean }) {
  const label = project ? project.name : personal === false ? "" : "Personal";
  return <span className="ia-chip" title={project ? `${project.name} on ${project.machine}` : "Personal workspace"}>
    {project ? <Folder /> : <UserIcon />}<span>{label}</span>
  </span>;
}

// ---- bot row (OpenBot anatomy: avatar, name, role badge, state line, time, fold toggle) -----------------
export function BotRow({ bot, roots, size = 46, open, onToggle, onOpen, extra, selected, newLabel }: {
  bot: Bot; roots: readonly Thread[]; size?: number; open: boolean; onToggle: () => void; onOpen: () => void;
  /** Rendered after the state line, for example "also in docs-site". */
  extra?: ReactNode; selected?: boolean; newLabel?: string;
}) {
  const status = statusOf(roots);
  const count = flat(roots).filter((th) => th.status === "unread").length;
  const line = subtitle(roots);
  return <div className="agent-row-top">
    <button type="button" className={`agent-row${selected ? " agent-row-active" : ""}`} data-nav onClick={onOpen}
      aria-label={`${bot.name}, ${bot.role}. ${line}${status !== "idle" ? `. ${statusWord(status)}` : ""}`}>
      <span className="agent-row-avatar"><BotAvatar bot={bot} status={status} size={size} /><StatusBadge status={status} unread={count} /></span>
      <span className="agent-row-copy">
        <span className="agent-row-heading">
          <span className="agent-row-title"><span className="agent-row-name"><strong dir="auto">{bot.name}</strong></span><span className="agent-role-badge" title={bot.role}><span dir="auto">{bot.role}</span></span></span>
          <span className="agent-row-time">{ago(newest(roots))}</span>
        </span>
        <span className="ia-sub" data-status={status}><span className="agent-row-preview" dir="auto" title={line}>{line}</span>{extra}</span>
      </span>
    </button>
    {newLabel ? <button type="button" className="ia-new" aria-label={newLabel} title={newLabel}><Plus /></button> : null}
    <button type="button" className="agent-row-toggle" aria-expanded={open} aria-label={`${open ? "Hide" : "Show"} ${bot.name}’s conversations`} title={`${open ? "Hide" : "Show"} ${bot.name}’s conversations`} onClick={onToggle}><ChevronDown className="agent-row-toggle-icon" /></button>
  </div>;
}

/** Folded list under a bot or a group: animated by grid rows, like OpenBot's inline thread list. */
export function Fold({ open, children, label }: { open: boolean; children: ReactNode; label?: string }) {
  return <div className="ob-threads" data-open={open ? "" : undefined} inert={!open}>
    <div className="ob-threads-clip">{open ? <div className="ia-fold" aria-label={label}>{children}</div> : null}</div>
  </div>;
}

export const ALSO_IN = (botId: string, here: string, projects: readonly Project[]) => {
  const others = projects.filter((p) => p.id !== here && (p.owner === botId || p.members.includes(botId)));
  return others.length ? <span className="ia-chip ia-chip-also" title={`Also in ${others.map((p) => p.name).join(", ")}`} aria-label={`Also in ${others.map((p) => p.name).join(", ")}`}><Link2 /><span>{others.length + 1}</span></span> : null;
};

export { botRoots, statusOf, strongest };
