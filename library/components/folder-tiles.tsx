import type { LibraryBot, LibraryThread } from "@/contract";
import { Button } from "@/components/ui";
import { BotAvatar } from "@/components/folder-tree";
import { fileBadge, fileTone, isImageName } from "@/lib/classify";
import { fileCountLabel, type ViewFile } from "@/lib/query";

const PEEK = 3;

function PeekFile({ file, pictureUrl }: { file: ViewFile; pictureUrl: (file: ViewFile) => string | null }) {
  const picture = isImageName(file.name) ? pictureUrl(file) : null;
  return (
    <span className="library-folder-card-sheet">
      {picture ? <img src={picture} alt="" loading="lazy" draggable={false} /> : <span className="files-file-visual library-folder-card-badge" data-file-tone={fileTone(file.name)}>{fileBadge(file.name)}</span>}
    </span>
  );
}

/** Threads as OpenBot's folder cards: a tab, the three newest files peeking out, the name and file count. */
export function FolderTiles({ threads, peek, botOf, pictureUrl, onGo }: {
  threads: readonly LibraryThread[]; peek: (threadId: string) => readonly ViewFile[]; botOf: (thread: LibraryThread) => LibraryBot | undefined;
  pictureUrl: (file: ViewFile) => string | null; onGo: (thread: LibraryThread) => void;
}) {
  if (threads.length === 0) return null;
  return (
    <ul className="library-folder-cards" aria-label="Threads">
      {threads.map((thread) => {
        const bot = botOf(thread);
        return (
          <li className="library-folder-card" key={thread.id}>
            <Button variant="ghost" className="library-folder-card-main" onClick={() => onGo(thread)}>
              <span className="library-folder-card-art" aria-hidden="true">
                {peek(thread.id).slice(0, PEEK).map((file) => <PeekFile key={file.id} file={file} pictureUrl={pictureUrl} />)}
              </span>
              <span className="library-folder-card-front">
                <span className="library-folder-card-text">
                  <span className="library-truncate library-folder-card-name" dir="auto">{thread.title}</span>
                  <span className="library-truncate library-folder-card-detail">{fileCountLabel(thread.fileCount)}</span>
                </span>
                {bot ? <BotAvatar bot={bot} className="library-folder-card-owner" /> : null}
              </span>
            </Button>
          </li>
        );
      })}
    </ul>
  );
}
