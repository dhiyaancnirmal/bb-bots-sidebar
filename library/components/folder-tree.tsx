import type { ReactNode } from "react";
import { ChevronDown, ChevronRight, Clock3, Folder, GalleryVerticalEnd, MessageSquare, Search } from "lucide-react";
import type { LibraryBot } from "@/contract";
import { Button } from "@/components/ui";
import { ALL_FILES, BOTS_SECTION, botKey, PROJECTS_SECTION, projectKey, RECENT_FILES, sameLocation, type LibraryCounts, type LibraryLocation, type LibraryTree } from "@/lib/locations";

export function BotAvatar({ bot, className }: { bot: Pick<LibraryBot, "name" | "color">; className?: string }) {
  return (
    <span className={`agent-avatar${className ? ` ${className}` : ""}`} style={{ background: bot.color }} aria-hidden="true">
      {bot.name.slice(0, 1).toLocaleUpperCase()}
    </span>
  );
}

function SideRow({ depth = 0, icon, label, count, current, branch, collapsed, toggleLabel, onGo, onOpenChange }: {
  depth?: number; icon: ReactNode; label: string; count?: number; current: boolean; branch?: string; collapsed?: boolean; toggleLabel?: string;
  onGo: () => void; onOpenChange?: (open: boolean) => void;
}) {
  const branched = branch !== undefined;
  return (
    <div className="library-row" style={{ "--library-depth": String(depth) } as React.CSSProperties} data-count={count ? "" : undefined}>
      <Button
        variant="ghost"
        className="library-row-main"
        aria-current={current ? "page" : undefined}
        onClick={onGo}
        onKeyDown={(event) => {
          if (!branched || (event.key !== "ArrowRight" && event.key !== "ArrowLeft")) return;
          event.preventDefault();
          onOpenChange?.(event.key === "ArrowRight");
        }}
      >
        <span className="library-row-icon">{icon}</span>
        <span className="library-truncate" dir="auto">{label}</span>
      </Button>
      {branched ? (
        <Button
          variant="ghost" size="icon-sm" className="library-row-toggle" aria-label={toggleLabel ?? `Files of ${label}`}
          aria-expanded={collapsed ? "false" : "true"} aria-controls={`library-branch-${branch}`} onClick={() => onOpenChange?.(collapsed === true)}
        >
          <ChevronRight aria-hidden="true" />
        </Button>
      ) : null}
      {count ? <span className="library-row-count" aria-hidden="true">{count}</span> : null}
    </div>
  );
}

function SideSection({ id, title, collapsed, onToggle, children }: { id: string; title: string; collapsed: boolean; onToggle: (open: boolean) => void; children: ReactNode }) {
  return (
    <section className="library-section" aria-label={title}>
      <header className="library-section-head">
        <Button variant="ghost" className="library-section-toggle" aria-expanded={collapsed ? "false" : "true"} aria-controls={`library-branch-${id}`} onClick={() => onToggle(collapsed)}>
          {title}
          <ChevronDown className="library-section-chevron" aria-hidden="true" />
        </Button>
      </header>
      <div className="library-collapse" id={`library-branch-${id}`} data-collapsed={collapsed ? "" : undefined} inert={collapsed}>
        <div className="library-collapse-body">{children}</div>
      </div>
    </section>
  );
}

function ThreadBranch({ id, collapsed, label, children }: { id: string; collapsed: boolean; label: string; children: ReactNode }) {
  return (
    <div className="library-collapse" id={`library-branch-${id}`} data-collapsed={collapsed ? "" : undefined} inert={collapsed}>
      <ul className="library-branch" style={{ "--library-depth": "1" } as React.CSSProperties} aria-label={label}>{children}</ul>
    </div>
  );
}

export function FolderTree({ tree, counts, place, search, isCollapsed, onSearch, onGo, onOpenChange }: {
  tree: LibraryTree; counts: LibraryCounts; place: LibraryLocation; search: string;
  isCollapsed: (key: string) => boolean; onSearch: (value: string) => void; onGo: (place: LibraryLocation) => void; onOpenChange: (key: string, open: boolean) => void;
}) {
  const current = (at: LibraryLocation) => sameLocation(place, at);
  const go = (at: LibraryLocation, branch?: string) => {
    if (branch !== undefined && current(at)) onOpenChange(branch, isCollapsed(branch));
    else onGo(at);
  };
  return (
    <nav className="library-side" aria-label="Library">
      <div className="library-side-search">
        <label className="library-side-field">
          <Search aria-hidden="true" />
          <input type="search" className="ui-input" aria-label={place.kind === "all" ? "Search library" : "Search in this view"} placeholder={place.kind === "all" ? "Search library" : "Search in this view"} value={search} onChange={(event) => onSearch(event.target.value)} />
        </label>
      </div>
      <div className="library-side-scroll">
        <ul className="library-side-list">
          <li><SideRow icon={<GalleryVerticalEnd aria-hidden="true" />} label="All files" count={counts.all} current={current(ALL_FILES)} onGo={() => onGo(ALL_FILES)} /></li>
          <li><SideRow icon={<Clock3 aria-hidden="true" />} label="Recent" count={counts.recent} current={current(RECENT_FILES)} onGo={() => onGo(RECENT_FILES)} /></li>
        </ul>
        {tree.bots.length > 0 ? (
          <SideSection id={BOTS_SECTION} title="Bots" collapsed={isCollapsed(BOTS_SECTION)} onToggle={(open) => onOpenChange(BOTS_SECTION, open)}>
            <ul className="library-side-list">
              {tree.bots.map(({ item: bot, count, threads }) => {
                const key = botKey(bot.id);
                const at: LibraryLocation = { kind: "bot", botId: bot.id };
                return (
                  <li key={bot.id}>
                    <SideRow icon={<BotAvatar bot={bot} className="library-row-avatar" />} label={bot.name} count={count} current={current(at)} branch={key} collapsed={isCollapsed(key)} onGo={() => go(at, key)} onOpenChange={(open) => onOpenChange(key, open)} />
                    <ThreadBranch id={key} collapsed={isCollapsed(key)} label={`Threads of ${bot.name}`}>
                      {threads.map(({ thread, count: threadCount }) => {
                        const threadAt: LibraryLocation = { kind: "thread", threadId: thread.id, via: "bot" };
                        return <li key={thread.id}><SideRow depth={1} icon={<MessageSquare aria-hidden="true" />} label={thread.title} count={threadCount} current={current(threadAt)} onGo={() => onGo(threadAt)} /></li>;
                      })}
                    </ThreadBranch>
                  </li>
                );
              })}
            </ul>
          </SideSection>
        ) : null}
        {tree.projects.length > 0 ? (
          <SideSection id={PROJECTS_SECTION} title="Projects" collapsed={isCollapsed(PROJECTS_SECTION)} onToggle={(open) => onOpenChange(PROJECTS_SECTION, open)}>
            <ul className="library-side-list">
              {tree.projects.map(({ item: project, count, threads }) => {
                const key = projectKey(project.id);
                const at: LibraryLocation = { kind: "project", projectId: project.id };
                return (
                  <li key={project.id}>
                    <SideRow icon={<Folder aria-hidden="true" />} label={project.name} count={count} current={current(at)} branch={key} collapsed={isCollapsed(key)} onGo={() => go(at, key)} onOpenChange={(open) => onOpenChange(key, open)} />
                    <ThreadBranch id={key} collapsed={isCollapsed(key)} label={`Threads in ${project.name}`}>
                      {threads.map(({ thread, count: threadCount }) => {
                        const threadAt: LibraryLocation = { kind: "thread", threadId: thread.id, via: "project" };
                        return <li key={thread.id}><SideRow depth={1} icon={<MessageSquare aria-hidden="true" />} label={thread.title} count={threadCount} current={current(threadAt)} onGo={() => onGo(threadAt)} /></li>;
                      })}
                    </ThreadBranch>
                  </li>
                );
              })}
            </ul>
          </SideSection>
        ) : null}
      </div>
    </nav>
  );
}
