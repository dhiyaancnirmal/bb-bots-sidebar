import { fileTypeOf, type FileType, type FileTypeFilter } from "./classify";

/** A file as the page shows it: the stored row joined with its thread. */
export interface ViewFile {
  id: string;
  threadId: string;
  threadTitle: string;
  path: string;
  name: string;
  /** Bytes, or null while the details have not been read. */
  size: number | null;
  mimeType: string | null;
  /** When the file was written. Falls back to the thread's last activity until the details arrive. */
  createdAt: number;
}

export type FileSort = "newest" | "largest" | "name";
export const FILE_SORTS: ReadonlyArray<{ value: FileSort; label: string }> = [
  { value: "newest", label: "Newest" },
  { value: "largest", label: "Largest" },
  { value: "name", label: "Name" },
];

export interface FileQuery { search: string; type: FileTypeFilter; sort: FileSort }

export const typeOf = (file: ViewFile): FileType => fileTypeOf(file);

export function queryFiles(files: readonly ViewFile[], query: FileQuery): ViewFile[] {
  const search = query.search.trim().toLocaleLowerCase();
  const matches = files.filter(
    (file) =>
      (query.type === "all" || typeOf(file) === query.type) &&
      (!search || file.path.toLocaleLowerCase().includes(search) || file.threadTitle.toLocaleLowerCase().includes(search)),
  );
  return matches.sort((left, right) => {
    if (query.sort === "largest") return (right.size ?? -1) - (left.size ?? -1) || left.name.localeCompare(right.name);
    if (query.sort === "name") return left.name.localeCompare(right.name) || left.path.localeCompare(right.path);
    return right.createdAt - left.createdAt || left.name.localeCompare(right.name);
  });
}

export function fileTypeCounts(files: readonly ViewFile[]): Record<FileTypeFilter, number> {
  const counts: Record<FileTypeFilter, number> = { all: files.length, images: 0, documents: 0, code: 0, spreadsheets: 0, media: 0, other: 0 };
  for (const file of files) counts[typeOf(file)] += 1;
  return counts;
}

const startOfDay = (value: Date) => new Date(value.getFullYear(), value.getMonth(), value.getDate()).getTime();

export function fileDayLabel(at: number, now: Date): string {
  const date = new Date(at);
  const days = Math.round((startOfDay(now) - startOfDay(date)) / 86_400_000);
  if (days === 0) return "Today";
  if (days === 1) return "Yesterday";
  return date.toLocaleDateString(undefined, { month: "short", day: "numeric", year: date.getFullYear() === now.getFullYear() ? undefined : "numeric" });
}

export interface FileGroup { key: string; label: string; files: ViewFile[] }

export function groupFilesByDay(files: readonly ViewFile[], now: Date): FileGroup[] {
  const groups: FileGroup[] = [];
  for (const file of files) {
    const label = fileDayLabel(file.createdAt, now);
    const last = groups.at(-1);
    if (last?.label === label) last.files.push(file);
    else groups.push({ key: `${label}-${groups.length}`, label, files: [file] });
  }
  return groups;
}

export function fileCountLabel(count: number): string {
  return count === 1 ? "1 file" : `${count} files`;
}

const RECENT_MS = 7 * 86_400_000;
export const isRecentFile = (createdAt: number, now: Date) => now.getTime() - createdAt < RECENT_MS;
