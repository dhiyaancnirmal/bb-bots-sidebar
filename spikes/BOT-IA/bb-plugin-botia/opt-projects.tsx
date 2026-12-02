import { BOTS, PROJECTS, THREADS, botRoots, flat, newest, projectBots, projectChats, statusOf, strongest, type Project, type Status, type Thread } from "./data";
import { ALSO_IN, BotRow, ChevronDown, Fold, Folder, Plus, ProjectChip, ThreadTree, UserIcon, Ellipsis, PinIcon, useListKeys, useOpenSet, useProto, BotAvatar } from "./shared";
import type { ReactNode } from "react";
import { bot as botById } from "./data";

/**
 * Option "Projects first". Axis: PLACE. The sidebar is BB's own project tree with the bots drawn inside it.
 * A bot that works in two projects appears under both, and each appearance shows only that project's
 * conversations and that project's status badge.
 */

const dot = (s: Status) => s === "idle" ? null : <span className="ia-dot" data-status={s} aria-hidden="true" />;

function GroupHead({ icon, name, meta, open, onToggle, aggregate, count, onNew }: {
  icon: ReactNode; name: string; meta?: string; open: boolean; onToggle: () => void; aggregate: Status; count: number; onNew?: string;
}) {
  return <div className="ob-section-head ia-group-head">
    <button type="button" className="ob-section-toggle ia-group-toggle" data-nav aria-expanded={open} onClick={onToggle}>
      <span className="ia-group-icon">{icon}</span>
      <span className="ob-section-name ia-group-name">{name}</span>
      {meta ? <span className="ia-group-meta">{meta}</span> : null}
      {!open ? <>{dot(aggregate)}<span className="ob-section-count" aria-hidden="true">({count})</span></> : null}
      <span className="ob-section-end"><ChevronDown className="ob-section-chevron" data-collapsed={open ? undefined : ""} /></span>
    </button>
    {onNew ? <button type="button" className="ob-icon-button ia-head-new" aria-label={onNew} title={onNew}><Plus /></button> : null}
  </div>;
}

export function ProjectsFirst() {
  const keys = useListKeys();
  const { open: openThread } = useProto();
  const [folded, toggleFolded] = useOpenSet();          // folded project groups
  const [openBots, toggleBot] = useOpenSet();           // `${projectId}:${botId}`
  const [openThreads, toggleThread] = useOpenSet();
  const [more, toggleMore] = useOpenSet();

  const projectBlock = (project: Project, dim = false) => {
    const bots = projectBots(project.id);
    const chats = projectChats(project.id);
    const everything = THREADS.filter((th) => th.projectId === project.id);
    const aggregate = statusOf(everything);
    const isOpen = !folded.has(project.id);
    return <section key={project.id} className="ia-group" data-dim={dim ? "" : undefined} aria-label={project.name}>
      <GroupHead icon={<Folder />} name={project.name} meta={project.machine} open={isOpen} onToggle={() => toggleFolded(project.id)}
        aggregate={aggregate} count={bots.length + (chats.length ? 1 : 0)} onNew={`New conversation in ${project.name}`} />
      <div className="ob-collapse" data-collapsed={isOpen ? undefined : ""}><div>
        <ul className="ia-bots">
          {bots.map((bot) => {
            const roots = botRoots(bot.id, project.id);
            const key = `${project.id}:${bot.id}`;
            return <li key={key} className="ob-item">
              <BotRow bot={bot} roots={roots} size={34} open={openBots.has(key)} onToggle={() => toggleBot(key)} onOpen={() => roots[0] && openThread(roots[0])}
                extra={ALSO_IN(bot.id, project.id, PROJECTS)} newLabel={`New ${bot.name} conversation in ${project.name}`} />
              <Fold open={openBots.has(key)} label={`${bot.name} in ${project.name}`}>
                {roots.length ? <ThreadTree threads={roots} openSet={openThreads} toggle={toggleThread} /> : <p className="ob-note ia-empty">No conversations in {project.name} yet.</p>}
              </Fold>
            </li>;
          })}
        </ul>
        {chats.length ? <>
          <p className="ia-sublabel">Chats</p>
          <ThreadTree threads={chats} openSet={openThreads} toggle={toggleThread} />
        </> : null}
      </div></div>
    </section>;
  };

  // Personal workspace: bots' own conversations with no project, then plain chats.
  const personalBots = BOTS.filter((b) => botRoots(b.id, null).length);
  const personalChats = projectChats(null);
  const personalOpen = !folded.has("personal");
  const pinned = flat(THREADS).filter((th) => th.pinned).map((th) => ({ ...th, children: undefined }));
  const hidden = PROJECTS.filter((p) => p.hidden);

  return <div className="ob ob-list ia-list" onKeyDown={keys.onKeyDown}>
    <nav className="ob-scroll" aria-label="Projects, bots and threads" ref={keys.ref} data-botia-keys>
      <button type="button" className="ob-new-bot" data-nav><Plus /><span>New conversation</span></button>

      <section aria-label="Pinned">
        <div className="ob-section-head"><div className="ob-section-toggle ia-static"><span className="ia-group-icon"><PinIcon /></span><span className="ob-section-name">Pinned</span></div></div>
        <ThreadTree threads={pinned} openSet={openThreads} toggle={toggleThread}
          chip={(th) => <ProjectChip project={PROJECTS.find((p) => p.id === th.projectId) ?? null} />} />
      </section>

      {PROJECTS.filter((p) => !p.hidden).map((p) => projectBlock(p))}

      <section className="ia-group" aria-label="Personal">
        <GroupHead icon={<UserIcon />} name="Personal" meta="no project" open={personalOpen} onToggle={() => toggleFolded("personal")}
          aggregate={statusOf(THREADS.filter((th) => th.projectId === null))} count={personalBots.length + 1} onNew="New personal conversation" />
        <div className="ob-collapse" data-collapsed={personalOpen ? undefined : ""}><div>
          <ul className="ia-bots">
            {personalBots.map((bot) => {
              const roots = botRoots(bot.id, null);
              const key = `personal:${bot.id}`;
              return <li key={key} className="ob-item">
                <BotRow bot={bot} roots={roots} size={34} open={openBots.has(key)} onToggle={() => toggleBot(key)} onOpen={() => roots[0] && openThread(roots[0])} />
                <Fold open={openBots.has(key)} label={`${bot.name} personal`}><ThreadTree threads={roots} openSet={openThreads} toggle={toggleThread} /></Fold>
              </li>;
            })}
          </ul>
          <p className="ia-sublabel">Chats</p>
          <ThreadTree threads={personalChats} openSet={openThreads} toggle={toggleThread} />
        </div></div>
      </section>

      {hidden.length ? <section aria-label="More">
        <div className="ob-section-head"><button type="button" className="ob-section-toggle" data-nav aria-expanded={more.has("more")} onClick={() => toggleMore("more")}>
          <span className="ia-group-icon"><Ellipsis /></span><span className="ob-section-name">More</span><span className="ob-section-count">({hidden.length} hidden)</span>
          <span className="ob-section-end"><ChevronDown className="ob-section-chevron" data-collapsed={more.has("more") ? undefined : ""} /></span>
        </button></div>
        {more.has("more") ? hidden.map((p) => projectBlock(p, true)) : null}
      </section> : null}
    </nav>
  </div>;
}



