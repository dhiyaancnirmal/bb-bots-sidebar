import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import {
  definePluginApp,
  experimental_copyToClipboard,
  experimental_saveFile,
  useBbNavigate,
  useRealtime,
  useRpc,
} from "@get-bb/plugin-sdk/app";
import type { LibraryIndex } from "./contract";
import type { rpcContract } from "./contract";
import { LibraryPage, type LibraryActions } from "./components/library-page";
import { encodePath } from "./lib/scan";
import type { ViewFile } from "./lib/query";
import "./style.css";

/** Below this width of the page itself (not the window) the folder tree collapses into a menu. */
export const COMPACT_WIDTH = 720;
const POLL_MS = 1500;

/** BB marks its dark theme on the document root; follow it live. */
function readScheme(): "dark" | "light" {
  const root = document.documentElement;
  if (root.classList.contains("dark") || root.dataset.theme === "dark" || root.dataset.colorScheme === "dark") return "dark";
  if (root.classList.contains("light") || root.dataset.theme === "light" || root.dataset.colorScheme === "light") return "light";
  return window.matchMedia?.("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

function useScheme(): "dark" | "light" {
  const [scheme, setScheme] = useState(readScheme);
  useEffect(() => {
    const update = () => setScheme(readScheme());
    const observer = new MutationObserver(update);
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["class", "data-theme", "data-color-scheme"] });
    const media = window.matchMedia?.("(prefers-color-scheme: dark)");
    media?.addEventListener("change", update);
    return () => { observer.disconnect(); media?.removeEventListener("change", update); };
  }, []);
  return scheme;
}

function useWidth<T extends HTMLElement>(): [React.RefCallback<T>, number | null] {
  const [width, setWidth] = useState<number | null>(null);
  const observer = useRef<ResizeObserver | null>(null);
  const ref = useCallback((element: T | null) => {
    observer.current?.disconnect();
    observer.current = null;
    if (!element) return;
    setWidth(element.getBoundingClientRect().width);
    observer.current = new ResizeObserver(([entry]) => { if (entry) setWidth(entry.contentRect.width); });
    observer.current.observe(element);
  }, []);
  useEffect(() => () => observer.current?.disconnect(), []);
  return [ref, width];
}

function useLibraryIndex() {
  const rpc = useRpc<typeof rpcContract>();
  const [index, setIndex] = useState<LibraryIndex | null>(null);
  const [error, setError] = useState<string | null>(null);
  const sequence = useRef(0);
  const load = useCallback((refresh?: boolean) => {
    const mine = ++sequence.current;
    return rpc.call("library_index", refresh ? { refresh: true } : {}).then(
      (next) => { if (mine === sequence.current) { setIndex(next); setError(null); } return next; },
      (cause) => { if (mine === sequence.current) setError(cause instanceof Error ? cause.message : String(cause)); return null; },
    );
  }, [rpc]);
  useEffect(() => { void load(); return () => { sequence.current++; }; }, [load]);
  useRealtime("library-changed", () => { void load(); });
  const busy = index?.scanning === true || (index?.pendingDetails ?? 0) > 0;
  useEffect(() => {
    if (!busy) return;
    const timer = window.setInterval(() => { if (!document.hidden) void load(); }, POLL_MS);
    return () => window.clearInterval(timer);
  }, [busy, load]);
  return { index, error, retry: () => { void load(true); } };
}

function storageUrl(file: ViewFile): string {
  return `/api/v1/threads/${encodeURIComponent(file.threadId)}/thread-storage/files/${encodePath(file.path)}`;
}

function LibraryPanel() {
  const rpc = useRpc<typeof rpcContract>();
  const navigate = useBbNavigate();
  const scheme = useScheme();
  const [ref, width] = useWidth<HTMLDivElement>();
  const { index, error, retry } = useLibraryIndex();

  const actions = useMemo<LibraryActions>(() => ({
    open: (file) => {
      const opened = navigate.experimental_openFilePreview({ target: { kind: "thread-storage", threadId: file.threadId, path: file.path }, location: null });
      if (!opened) toast.error("Could not open the file");
    },
    openThread: (threadId) => navigate.toThread(threadId),
    copyPath: async (file) => {
      try {
        const { path } = await rpc.call("library_path", { threadId: file.threadId, path: file.path });
        if (await experimental_copyToClipboard({ text: path })) toast.success("Path copied");
        else toast.error("Could not copy the path");
      } catch {
        toast.error("Could not find the file on its machine");
      }
    },
    save: async (files, onProgress) => {
      let failed = 0;
      for (const [position, file] of files.entries()) {
        onProgress(position);
        if ((await experimental_saveFile({ fileName: file.name, url: storageUrl(file) })) === "failed") failed++;
      }
      onProgress(files.length);
      if (failed === 0 && files.length > 1) toast.success(`Saving ${files.length} files`);
      return failed;
    },
    previewBase: async (threadId) => (await rpc.call("library_preview", { threadId })).baseUrl,
  }), [rpc, navigate]);

  return (
    <div ref={ref} className="library-host">
      {width === null ? null : <LibraryPage index={index} error={error} onRetry={retry} actions={actions} scheme={scheme} compact={width < COMPACT_WIDTH} />}
    </div>
  );
}

export default definePluginApp((app) => {
  app.slots.navPanel({ id: "library", title: "Library", icon: "FolderOpen", path: "library", component: LibraryPanel });
});
