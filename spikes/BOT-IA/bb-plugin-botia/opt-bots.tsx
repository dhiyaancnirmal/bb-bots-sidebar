import { useEffect, useState } from "react";
import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import { BOTS, PROJECTS, THREADS, ago, botProjects, botRoots, flat, newest, project as projectById, projectChats, statusOf, subtitle, statusWord, type Bot, type Project, type Thread } from "./data";
import { BotAvatar, Check, ChevronDown, ChevronsUpDown, Ellipsis, Folder, PinIcon, Plus, ProjectChip, StatusBadge, ThreadTree, UserIcon, Fold, useListKeys, useOpenSet, useProto } from "./shared";
import { usePortalScopeProps } from "../../../lib/portal-scope";

/**
 * Option "Bots first, project lens". Axis: IDENTITY. Today's list kept: bots on top, chats below. Every bot
 * row and every chat carries its project as a label, and one lens control at the top narrows the whole list
 * to a single project (or to Personal). A bot's badge is the aggregate over every project it works in.
 */

type Lens = { kind: "all" } | { kind: "project"; id: string } | { kind: "personal" };

const countFor = (p: Project) => THREADS.filter((th) => th.projectId === p.id).length;
const lensName = (lens: Lens) => lens.kind === "all" ? "All projects" : lens.kind === "personal" ? "Personal" : projectById(lens.id)!.name;

function Lens({ lens, setLens, open, setOpen }: { lens: Lens; setLens: (lens: Lens) => void; open: boolean; setOpen: (open: boolean) => void }) {
  const portalScope = usePortalScopeProps();
  const selected = (l: Lens) => l.kind === lens.kind && (l.kind !== "project" || (lens.kind === "project" && l.id === lens.id));
  const item = (l: Lens, label: string, meta: string, icon: React.ReactNode, status = statusOf(THREADS.filter((th) => l.kind === "project" ? th.projectId === l.id : l.kind === "personal" ? th.projectId === null : true)), dim = false) =>
    <DropdownMenu.Item key={label} className="ob-menu-item ia-lens-item" data-dim={dim ? "" : undefined} onSelect={() => setLens(l)}>
      <span className="ia-lens-icon">{icon}</span><span className="ia-lens-name">{label}</span><span className="ia-lens-meta">{meta}</span>
      {status !== "idle" ? <span className="ia-dot" data-status={status} /> : null}
      <span className="ia-lens-check">{selected(l) ? <Check /> : null}</span>
    </DropdownMenu.Item>;
  const current = lens.kind === "project" ? projectById(lens.id)! : null;
  return <DropdownMenu.Root open={open} onOpenChange={setOpen}>
    <DropdownMenu.Trigger asChild>
      <button type="button" className="ia-lens" data-nav aria-label={`Project lens: ${lensName(lens)}`} data-active={lens.kind !== "all" ? "" : undefined}>
        <span className="ia-lens-icon">{lens.kind === "personal" ? <UserIcon /> : <Folder />}</span>
        <span className="ia-lens-label">{lensName(lens)}</span>
        {current ? <span className="ia-group-meta">{current.machine}</span> : null}
        <kbd className="ia-kbd" aria-hidden="true">P</kbd>
        <ChevronsUpDown className="ia-lens-chevron" />
      </button>
    </DropdownMenu.Trigger>
    <DropdownMenu.Portal><DropdownMenu.Content {...portalScope} className="ob-menu ia-lens-menu" align="start" sideOffset={4} aria-label="Project lens">
      {item({ kind: "all" }, "All projects", `${PROJECTS.filter((p) => !p.hidden).length}`, <Folder />, "idle")}
      <DropdownMenu.Separator className="ia-menu-sep" />
      {PROJECTS.filter((p) => !p.hidden).map((p) => item({ kind: "project", id: p.id }, p.name, p.machine, <Folder />))}
      <DropdownMenu.Separator className="ia-menu-sep" />
      {item({ kind: "personal" }, "Personal", "no project", <UserIcon />)}
      <DropdownMenu.Separator className="ia-menu-sep" />
      <p className="ia-menu-label">Hidden</p>
      {PROJECTS.filter((p) => p.hidden).map((p) => item({ kind: "project", id: p.id }, p.name, p.machine, <Ellipsis />, "idle", true))}
    </DropdownMenu.Content></DropdownMenu.Portal>
  </DropdownMenu.Root>;
}

export function BotsFirst() {
  const keys = useListKeys();
  const { open: openThread } = useProto();
  const [lens, setLens] = useState<Lens>({ kind: "all" });
  const [lensOpen, setLensOpen] = useState(false);
  const [openBots, toggleBot] = useOpenSet();
  const [openThreads, toggleThread] = useOpenSet();
  const [folded, toggleFolded] = useOpenSet();

  // `p` opens the lens from anywhere in the list.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "p" || event.metaKey || event.ctrlKey || event.altKey) return;
      const target = event.target as HTMLElement | null;
      if (target && /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName)) return;
      if (!(target as HTMLElement | null)?.closest?.("[data-botia-keys]")) return;
      event.preventDefault();
      setLensOpen(true);
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, []);

  const inLens = (projectId: string | null) => lens.kind === "all" || (lens.kind === "personal" ? projectId === null : projectId === lens.id);
  const lensProject = lens.kind === "project" ? lens.id : null;

  // Bots with a seat (or a personal conversation) in the lens, in the order today's list uses: working and waiting float by activity.
  const rows = BOTS.map((bot) => {
    const seats = botProjects(bot.id).filter((p) => !p.hidden);
    const scopes: (string | null)[] = [...seats.map((p) => p.id), ...(botRoots(bot.id, null).length ? [null] : [])];
    const visible = scopes.filter(inLens);
    const roots = visible.flatMap((s) => botRoots(bot.id, s));
    return { bot, seats, scopes: visible, roots, show: visible.length > 0 };
  }).filter((row) => row.show).sort((a, b) => newest(a.roots) - newest(b.roots));

  const chats = THREADS.filter((th) => th.botId === null && inLens(th.projectId) && !projectById(th.projectId)?.hidden).sort((a, b) => a.age - b.age);
  const pinned = flat(THREADS).filter((th) => th.pinned && inLens(th.projectId)).map((th) => ({ ...th, children: undefined }));
  const botsOpen = !folded.has("bots");
  const chatsOpen = !folded.has("chats");

  return <div className="ob ob-list ia-list" data-lens={lens.kind} onKeyDown={keys.onKeyDown}>
    <nav className="ob-scroll" aria-label="Bots and threads" ref={keys.ref} data-botia-keys>
      <Lens lens={lens} setLens={setLens} open={lensOpen} setOpen={setLensOpen} />
      <button type="button" className="ob-new-bot" data-nav><Plus /><span>New bot</span></button>

      {pinned.length ? <section aria-label="Pinned">
        <div className="ob-section-head"><div className="ob-section-toggle ia-static"><span className="ia-group-icon"><PinIcon /></span><span className="ob-section-name">Pinned</span></div></div>
        <ThreadTree threads={pinned} openSet={openThreads} toggle={toggleThread} chip={(th) => <ProjectChip project={projectById(th.projectId)} />} />
      </section> : null}

      <div className="ob-section-head"><button type="button" className="ob-section-toggle" data-nav aria-expanded={botsOpen} onClick={() => toggleFolded("bots")}>
        <span className="ob-section-name">Bots</span>{!botsOpen ? <span className="ob-section-count">({rows.length})</span> : null}
        <span className="ob-section-end"><ChevronDown className="ob-section-chevron" data-collapsed={botsOpen ? undefined : ""} /></span>
      </button></div>
      <div className="ob-collapse" data-collapsed={botsOpen ? undefined : ""}><div>
        <ul className="ia-tall">
          {rows.map(({ bot, scopes, roots }) => {
            const status = statusOf(roots);
            const names = scopes.map((s) => projectById(s)?.name ?? "Personal");
            const isOpen = openBots.has(bot.id);
            const groups = scopes.map((s) => ({ scope: s, roots: botRoots(bot.id, s) })).filter((g) => g.roots.length);
            return <li key={bot.id} className="ob-item">
              <div className="agent-row-top">
                <button type="button" className="agent-row" data-nav onClick={() => roots[0] && openThread(roots[0])}
                  aria-label={`${bot.name}, ${bot.role}. ${subtitle(roots)}. Projects: ${names.join(", ")}`}>
                  <span className="agent-row-avatar"><BotAvatar bot={bot} status={status} size={46} /><StatusBadge status={status} unread={flat(roots).filter((th) => th.status === "unread").length} /></span>
                  <span className="agent-row-copy">
                    <span className="agent-row-heading">
                      <span className="agent-row-title"><span className="agent-row-name"><strong dir="auto">{bot.name}</strong></span><span className="agent-role-badge" title={bot.role}><span dir="auto">{bot.role}</span></span></span>
                    </span>
                    <span className="agent-row-preview" dir="auto" title={subtitle(roots)}>{subtitle(roots)}</span>
                    <span className="ia-labels" aria-hidden="true">
                      <span className="ia-chip" title={names.join(", ")}>{names[0] === "Personal" ? <UserIcon /> : <Folder />}<span>{names[0]}</span></span>
                      {names.length > 1 ? <span className="ia-more" title={names.slice(1).join(", ")}>+{names.length - 1}</span> : null}
                      <span className="ia-labels-time">{ago(newest(roots))}</span>
                    </span>
                  </span>
                </button>
                <button type="button" className="agent-row-toggle" aria-expanded={isOpen} aria-label={`${isOpen ? "Hide" : "Show"} ${bot.name}’s conversations`} onClick={() => toggleBot(bot.id)}><ChevronDown className="agent-row-toggle-icon" /></button>
              </div>
              <Fold open={isOpen} label={`${bot.name}’s conversations`}>
                {groups.map((g) => <div key={g.scope ?? "personal"} className="ia-subgroup">
                  {groups.length > 1 ? <p className="ia-sublabel">{g.scope === null ? <UserIcon /> : <Folder />}<span>{projectById(g.scope)?.name ?? "Personal"}</span></p> : null}
                  <ThreadTree threads={g.roots} openSet={openThreads} toggle={toggleThread} />
                </div>)}
              </Fold>
            </li>;
          })}
        </ul>
        {!rows.length ? <p className="ob-note">No bots in {lensName(lens)} yet.</p> : null}
      </div></div>

      <div className="ob-section-head"><button type="button" className="ob-section-toggle" data-nav aria-expanded={chatsOpen} onClick={() => toggleFolded("chats")}>
        <span className="ob-section-name">Chats</span><span className="ob-section-count">{chatsOpen ? "" : `(${chats.length})`}</span>
        <span className="ob-section-end"><ChevronDown className="ob-section-chevron" data-collapsed={chatsOpen ? undefined : ""} /></span>
      </button></div>
      <div className="ob-collapse" data-collapsed={chatsOpen ? undefined : ""}><div>
        <ThreadTree threads={chats} openSet={openThreads} toggle={toggleThread} chip={(th) => lens.kind === "all" ? <ProjectChip project={projectById(th.projectId)} /> : <span className="ob-thread-time">{ago(th.age)}</span>} />
        {!chats.length ? <p className="ob-note">No chats here.</p> : null}
      </div></div>
    </nav>
  </div>;
}

export type { Bot, Thread };
export { projectChats };
