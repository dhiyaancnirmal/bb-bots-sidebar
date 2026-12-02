import type { ReactNode } from "react";
import { BOTS, PROJECTS, THREADS, ago, bot as botById, botRoots, flat, newest, project as projectById, projectBots, projectChats, statusOf, statusWord, type Project, type Status, type Thread } from "./data";
import { BotAvatar, ChevronDown, CornerDownLeft, Ellipsis, Fold, Folder, PinIcon, ProjectChip, StatusBadge, ThreadState, ThreadTree, UserIcon, useListKeys, useOpenSet, useProto, ALSO_IN } from "./shared";

/**
 * Option "Attention first". Axis: STATE. The top of the sidebar answers "who needs me, what is running";
 * projects are a quiet index underneath. A bot's badge inside a project covers that project only; the
 * strip rows are the cross-project view of the same threads.
 */

const withParents = (threads: readonly Thread[], parent: Thread | null = null): { thread: Thread; parent: Thread | null }[] =>
  threads.flatMap((th) => [{ thread: th, parent }, ...withParents(th.children ?? [], th)]);
const ALL = withParents(THREADS);

/** The reason line under a strip row: what it asks, how it failed, or what step it is on. */
const reason = (th: Thread) => th.note ?? statusWord(th.status);

function StripRow({ thread }: { thread: Thread }) {
  const { current, open } = useProto();
  const bot = thread.botId ? botById(thread.botId) : null;
  const project = projectById(thread.projectId);
  return <li>
    <button type="button" className="ia-strip-row" data-nav data-status={thread.status} aria-current={current === thread.id ? "page" : undefined} onClick={() => open(thread)}
      aria-label={`${thread.title}. ${statusWord(thread.status)}${thread.note ? `: ${thread.note}` : ""}. ${bot?.name ?? "No bot"}, ${project?.name ?? "Personal"}`}>
      <span className="ia-strip-face">{bot ? <BotAvatar bot={bot} status={thread.status} size={28} /> : <span className="ia-nobot"><ThreadState status={thread.status} /></span>}</span>
      <span className="ia-strip-copy">
        <span className="ia-strip-title">{thread.title}</span>
        <span className="ia-strip-meta"><span className="ia-strip-reason">{reason(thread)}</span><span className="ia-strip-where">{bot ? bot.name : "Chat"} · {project?.name ?? "Personal"}</span></span>
      </span>
      <span className="ia-strip-end">
        {thread.status === "working" ? <span className="ob-thread-state-working"><span className="agent-row-thinking-dots"><i /><i /><i /></span></span> : null}
        <span className="ia-strip-time">{ago(thread.age)}</span>
        <kbd className="ia-kbd ia-kbd-enter" aria-hidden="true"><CornerDownLeft /></kbd>
      </span>
    </button>
  </li>;
}

function Strip({ id, title, count, tone, children }: { id: string; title: string; count: number; tone: "needs" | "flight"; children: ReactNode }) {
  return <section className="ia-strip" data-tone={tone} aria-labelledby={id}>
    <h2 id={id} className="ia-strip-head"><span>{title}</span><span className="ia-strip-count">{count}</span></h2>
    {count ? <ul>{children}</ul> : <p className="ob-note">Nothing is waiting on you.</p>}
  </section>;
}

function ProjectGroup({ project, isOpen, onToggle, openBots, toggleBot, openThreads, toggleThread }: {
  project: Project; isOpen: boolean; onToggle: () => void; openBots: ReadonlySet<string>; toggleBot: (k: string) => void; openThreads: ReadonlySet<string>; toggleThread: (k: string) => void;
}) {
  const { open: openThread } = useProto();
  const bots = projectBots(project.id);
  const chats = projectChats(project.id);
  const all = THREADS.filter((th) => th.projectId === project.id);
  const aggregate = statusOf(all);
  const needs = flat(all).filter((th) => th.status === "waiting" || th.status === "error").length;
  return <section className="ia-group ia-c-group" aria-label={project.name}>
    <div className="ob-section-head"><button type="button" className="ob-section-toggle ia-group-toggle" data-nav aria-expanded={isOpen} onClick={onToggle}>
      <span className="ia-group-icon"><Folder /></span><span className="ob-section-name ia-group-name">{project.name}</span><span className="ia-group-meta">{project.machine}</span>
      {needs ? <span className="ia-need" data-status={aggregate} title={`${needs} need${needs === 1 ? "s" : ""} you`}>{needs}</span> : null}
      <span className="ob-section-end"><ChevronDown className="ob-section-chevron" data-collapsed={isOpen ? undefined : ""} /></span>
    </button></div>
    <div className="ob-collapse" data-collapsed={isOpen ? undefined : ""}><div>
      <ul>
        {bots.map((bot) => {
          const roots = botRoots(bot.id, project.id);
          const key = `${project.id}:${bot.id}`;
          const status = statusOf(roots);
          const o = openBots.has(key);
          return <li key={key} className="ob-item">
            <div className="agent-row-top ia-c-bot-top">
              <button type="button" className="ia-c-bot" data-nav onClick={() => roots[0] && openThread(roots[0])} aria-label={`${bot.name}, ${bot.role}${status !== "idle" ? `. ${statusWord(status)}` : ""}`}>
                <span className="agent-row-avatar ia-c-avatar"><BotAvatar bot={bot} status={status} size={28} /><StatusBadge status={status} unread={flat(roots).filter((th) => th.status === "unread").length} /></span>
                <span className="ia-c-name"><strong>{bot.name}</strong><span className="ia-c-role">{bot.role}</span></span>
                {ALSO_IN(bot.id, project.id, PROJECTS)}
                <span className="ia-c-time">{roots.length ? ago(newest(roots)) : ""}</span>
              </button>
              <button type="button" className="agent-row-toggle" aria-expanded={o} aria-label={`${o ? "Hide" : "Show"} ${bot.name}’s conversations`} onClick={() => toggleBot(key)}><ChevronDown className="agent-row-toggle-icon" /></button>
            </div>
            <Fold open={o} label={`${bot.name} in ${project.name}`}>
              {roots.length ? <ThreadTree threads={roots} openSet={openThreads} toggle={toggleThread} /> : <p className="ob-note ia-empty">No conversations in {project.name} yet.</p>}
            </Fold>
          </li>;
        })}
      </ul>
      {chats.length ? <ThreadTree threads={chats} openSet={openThreads} toggle={toggleThread} /> : null}
    </div></div>
  </section>;
}

export function AttentionFirst() {
  const keys = useListKeys();
  const { open: openThread } = useProto();
  const [openGroups, toggleGroup] = useOpenSet(["storefront"]);
  const [openBots, toggleBot] = useOpenSet();
  const [openThreads, toggleThread] = useOpenSet();
  const [more, toggleMore] = useOpenSet();

  // Needs you: waiting first, then failed; newest first. In flight: working leaves only (a working parent adds nothing its child doesn't say).
  const needs = ALL.filter(({ thread }) => thread.status === "waiting" || thread.status === "error")
    .sort((a, b) => (a.thread.status === b.thread.status ? a.thread.age - b.thread.age : a.thread.status === "waiting" ? -1 : 1));
  const flight = ALL.filter(({ thread }) => thread.status === "working" && !(thread.children ?? []).some((c) => c.status === "working"))
    .sort((a, b) => a.thread.age - b.thread.age);
  const pinned = flat(THREADS).filter((th) => th.pinned).map((th) => ({ ...th, children: undefined }));
  const personalBots = BOTS.filter((b) => botRoots(b.id, null).length);
  const hidden = PROJECTS.filter((p) => p.hidden);
  const props = { openBots, toggleBot, openThreads, toggleThread };
  const personalOpen = openGroups.has("personal");

  return <div className="ob ob-list ia-list ia-c" onKeyDown={keys.onKeyDown}>
    <nav className="ob-scroll" aria-label="Agents and projects" ref={keys.ref} data-botia-keys>
      <Strip id="ia-needs" title="Needs you" count={needs.length} tone="needs">{needs.map(({ thread }) => <StripRow key={thread.id} thread={thread} />)}</Strip>
      <Strip id="ia-flight" title="In flight" count={flight.length} tone="flight">{flight.map(({ thread }) => <StripRow key={thread.id} thread={thread} />)}</Strip>

      <section aria-label="Pinned">
        <div className="ob-section-head"><div className="ob-section-toggle ia-static"><span className="ia-group-icon"><PinIcon /></span><span className="ob-section-name">Pinned</span></div></div>
        <ThreadTree threads={pinned} openSet={openThreads} toggle={toggleThread} chip={(th) => <ProjectChip project={projectById(th.projectId)} />} />
      </section>

      <p className="ia-eyebrow">Projects</p>
      {PROJECTS.filter((p) => !p.hidden).map((p) => <ProjectGroup key={p.id} project={p} isOpen={openGroups.has(p.id)} onToggle={() => toggleGroup(p.id)} {...props} />)}

      <section className="ia-group ia-c-group" aria-label="Personal">
        <div className="ob-section-head"><button type="button" className="ob-section-toggle ia-group-toggle" data-nav aria-expanded={personalOpen} onClick={() => toggleGroup("personal")}>
          <span className="ia-group-icon"><UserIcon /></span><span className="ob-section-name ia-group-name">Personal</span><span className="ia-group-meta">no project</span>
          <span className="ob-section-end"><ChevronDown className="ob-section-chevron" data-collapsed={personalOpen ? undefined : ""} /></span>
        </button></div>
        <div className="ob-collapse" data-collapsed={personalOpen ? undefined : ""}><div>
          <ul>{personalBots.map((bot) => {
            const roots = botRoots(bot.id, null); const key = `personal:${bot.id}`; const status = statusOf(roots); const o = openBots.has(key);
            return <li key={key} className="ob-item">
              <div className="agent-row-top ia-c-bot-top">
                <button type="button" className="ia-c-bot" data-nav onClick={() => roots[0] && openThread(roots[0])}>
                  <span className="agent-row-avatar ia-c-avatar"><BotAvatar bot={bot} status={status} size={28} /></span>
                  <span className="ia-c-name"><strong>{bot.name}</strong><span className="ia-c-role">{bot.role}</span></span>
                  <span className="ia-c-time">{ago(newest(roots))}</span>
                </button>
                <button type="button" className="agent-row-toggle" aria-expanded={o} aria-label={`${o ? "Hide" : "Show"} ${bot.name}’s conversations`} onClick={() => toggleBot(key)}><ChevronDown className="agent-row-toggle-icon" /></button>
              </div>
              <Fold open={o} label={`${bot.name} personal`}><ThreadTree threads={roots} openSet={openThreads} toggle={toggleThread} /></Fold>
            </li>;
          })}</ul>
          <ThreadTree threads={projectChats(null)} openSet={openThreads} toggle={toggleThread} />
        </div></div>
      </section>

      {hidden.length ? <section aria-label="More">
        <div className="ob-section-head"><button type="button" className="ob-section-toggle" data-nav aria-expanded={more.has("more")} onClick={() => toggleMore("more")}>
          <span className="ia-group-icon"><Ellipsis /></span><span className="ob-section-name">More</span><span className="ob-section-count">({hidden.length} hidden)</span>
          <span className="ob-section-end"><ChevronDown className="ob-section-chevron" data-collapsed={more.has("more") ? undefined : ""} /></span>
        </button></div>
        {more.has("more") ? hidden.map((p) => <ProjectGroup key={p.id} project={p} isOpen={openGroups.has(p.id)} onToggle={() => toggleGroup(p.id)} {...props} />) : null}
      </section> : null}
    </nav>
  </div>;
}

export type { Status };
