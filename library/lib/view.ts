import type { LibraryIndex } from "../contract";
import type { ViewFile } from "./query";

/** Join stored rows with their thread. Files whose thread is unknown are left out. */
export function viewFiles(index: Pick<LibraryIndex, "files" | "threads">): ViewFile[] {
  const threads = new Map(index.threads.map((thread) => [thread.id, thread]));
  const out: ViewFile[] = [];
  for (const file of index.files) {
    const thread = threads.get(file.threadId);
    if (!thread) continue;
    out.push({
      id: file.id, threadId: file.threadId, threadTitle: thread.title, path: file.path, name: file.name,
      size: file.size, mimeType: file.mimeType, createdAt: file.modifiedAt ?? thread.updatedAt,
    });
  }
  return out;
}
