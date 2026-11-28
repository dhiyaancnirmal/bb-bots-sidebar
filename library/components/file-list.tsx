import type { MouseEvent, ReactNode } from "react";
import { Check, Copy, Download, Ellipsis, ExternalLink, MessageCircle, RefreshCw, TriangleAlert } from "lucide-react";
import { Button, MenuContent, MenuItem, MenuRoot, MenuTrigger, Skeleton } from "@/components/ui";
import { fileBadge, fileTone, formatFileSize, FILE_TYPE_FILTERS, type FileTypeFilter } from "@/lib/classify";
import { fileCountLabel, type FileGroup, type ViewFile } from "@/lib/query";
import { isImageName } from "@/lib/classify";

export type FileAction = "open" | "thread" | "copy-path" | "save";

export interface FileSelection {
  active: boolean;
  isSelected: (file: ViewFile) => boolean;
  onToggle: (file: ViewFile, event: MouseEvent) => void;
}

export const isSelectClick = (event: MouseEvent) => event.metaKey || event.ctrlKey || event.shiftKey;

export function FileTypeFilters({ counts, value, onChange }: { counts: Record<FileTypeFilter, number>; value: FileTypeFilter; onChange: (type: FileTypeFilter) => void }) {
  return (
    <fieldset className="file-list-filters" aria-label="File type">
      {FILE_TYPE_FILTERS.filter((filter) => filter.value === "all" || counts[filter.value] > 0).map((filter) => (
        <Button key={filter.value} size="xs" variant="ghost" className="file-list-filter" aria-pressed={value === filter.value ? "true" : "false"} onClick={() => onChange(filter.value)}>
          {filter.label}
          <span className="file-list-filter-count">{counts[filter.value]}</span>
        </Button>
      ))}
    </fieldset>
  );
}

export function FileNoMatches({ filtered, onClear }: { filtered: boolean; onClear: () => void }) {
  return (
    <div className="file-list-message">
      <p className="file-list-message-title">No matching files</p>
      {filtered ? <Button size="sm" variant="secondary" onClick={onClear}>Clear filters</Button> : null}
    </div>
  );
}

export function FileListStatus({ loading, error, onRetry, empty, emptyTitle, emptyDescription, children }: {
  loading?: boolean; error?: string | null; onRetry?: () => void; empty: boolean; emptyTitle?: string; emptyDescription?: string; children: ReactNode;
}) {
  if (loading) {
    return (
      <div className="file-list-rows" role="status" aria-busy="true" aria-label="Loading files">
        {[0, 1, 2, 3, 4].map((row) => <Skeleton key={row} className="file-list-skeleton" />)}
      </div>
    );
  }
  if (error) {
    return (
      <div className="file-list-message" role="alert">
        <TriangleAlert className="file-list-message-icon" data-tone="danger" aria-hidden="true" />
        <p className="file-list-message-title">Files could not load</p>
        <p className="file-list-message-description">{error}</p>
        {onRetry ? <Button size="sm" variant="secondary" onClick={onRetry}><RefreshCw className="files-button-icon" aria-hidden="true" />Try again</Button> : null}
      </div>
    );
  }
  if (empty) {
    return (
      <div className="file-list-message">
        <p className="file-list-message-title">{emptyTitle ?? "No files yet"}</p>
        <p className="file-list-message-description">{emptyDescription ?? "Files your agents write to their threads show here."}</p>
      </div>
    );
  }
  return <>{children}</>;
}

export function FileSelectionMark({ selected, className }: { selected: boolean; className?: string }) {
  return (
    <span className={className ? `file-select-mark ${className}` : "file-select-mark"} data-selected={selected ? "true" : undefined} aria-hidden="true">
      <Check />
    </span>
  );
}

export function FileVisual({ file, pictureUrl }: { file: ViewFile; pictureUrl: (file: ViewFile) => string | null }) {
  const url = isImageName(file.name) ? pictureUrl(file) : null;
  if (url) {
    return <span className="files-file-visual files-file-thumbnail" aria-hidden="true"><img src={url} alt="" loading="lazy" decoding="async" /></span>;
  }
  return <span className="files-file-visual" data-file-tone={fileTone(file.name)} aria-hidden="true">{fileBadge(file.name)}</span>;
}

export function FileRowMenu({ file, className, onAction }: { file: ViewFile; className?: string; onAction: (action: FileAction) => void }) {
  return (
    <MenuRoot>
      <MenuTrigger asChild>
        <Button variant="ghost" size="icon-sm" className={className ?? "file-row-menu-trigger"} aria-label={`More actions for ${file.name}`}>
          <Ellipsis aria-hidden="true" />
        </Button>
      </MenuTrigger>
      <MenuContent align="end" sideOffset={4}>
        <MenuItem onSelect={() => onAction("open")}><ExternalLink aria-hidden="true" />Open</MenuItem>
        <MenuItem onSelect={() => onAction("thread")}><MessageCircle aria-hidden="true" />Go to thread</MenuItem>
        <MenuItem onSelect={() => onAction("copy-path")}><Copy aria-hidden="true" />Copy path</MenuItem>
        <MenuItem onSelect={() => onAction("save")}><Download aria-hidden="true" />Save a copy</MenuItem>
      </MenuContent>
    </MenuRoot>
  );
}

function timeLabel(at: number): string {
  return new Date(at).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
}

function FileRow({ file, botName, pictureUrl, selection, onPreview, onAction }: {
  file: ViewFile; botName: string | null; pictureUrl: (file: ViewFile) => string | null; selection: FileSelection | undefined;
  onPreview: () => void; onAction: (action: FileAction) => void;
}) {
  const selecting = selection?.active === true;
  const selected = selection?.isSelected(file) === true;
  const click = (event: MouseEvent) => {
    if (selection && (selecting || isSelectClick(event))) { selection.onToggle(file, event); return; }
    if (!selecting) onPreview();
  };
  const meta = [file.size === null ? null : formatFileSize(file.size), file.threadTitle, botName, timeLabel(file.createdAt)].filter(Boolean) as string[];
  return (
    <li className="file-row" data-status="available" data-selected={selected ? "true" : undefined} data-file-id={file.id}>
      <Button variant="ghost" className="file-row-main" aria-pressed={selecting ? (selected ? "true" : "false") : undefined} aria-label={selecting ? file.name : `Open ${file.name}`} onClick={click}>
        {selecting ? <FileSelectionMark selected={selected} /> : null}
        <FileVisual file={file} pictureUrl={pictureUrl} />
        <span className="file-row-copy">
          <span className="file-row-name" title={file.path}>{file.name}</span>
          <span className="file-row-meta">
            {meta.map((part, index) => (
              <span key={index} style={{ display: "contents" }}>
                {index > 0 ? <span aria-hidden="true"> · </span> : null}
                <span className="file-row-meta-part">{part}</span>
              </span>
            ))}
          </span>
        </span>
      </Button>
      {selecting ? null : <FileRowMenu file={file} onAction={onAction} />}
    </li>
  );
}

export function FileList({ label, groups, summary, botNameOf, pictureUrl, selection, onPreview, onAction }: {
  label: string; groups: readonly FileGroup[]; summary: { count: number; bytes: number; unknown: number } | null; botNameOf: (file: ViewFile) => string | null;
  pictureUrl: (file: ViewFile) => string | null; selection: FileSelection | undefined; onPreview: (file: ViewFile) => void; onAction: (file: ViewFile, action: FileAction) => void;
}) {
  return (
    <section className="file-list" aria-label={label}>
      {summary ? (
        <p className="file-list-summary" aria-live="polite">
          {fileCountLabel(summary.count)}{summary.unknown < summary.count ? ` · ${formatFileSize(summary.bytes)}` : ""}
        </p>
      ) : null}
      {groups.map((group) => (
        <div className="file-list-group" key={group.key}>
          {group.label ? <h3 className="file-list-group-heading">{group.label}</h3> : null}
          <ul className="file-list-rows">
            {group.files.map((file) => (
              <FileRow key={file.id} file={file} botName={botNameOf(file)} pictureUrl={pictureUrl} selection={selection} onPreview={() => onPreview(file)} onAction={(action) => onAction(file, action)} />
            ))}
          </ul>
        </div>
      ))}
    </section>
  );
}
