// The Library page rendered against OpenBot's own, unmodified CSS (see reference.sh), with the same synthetic
// fixture the dev instance holds. URL: ?scheme=light|dark&view=mosaic|grid|list&compact=0|1&now=<ms>&at=all|bot:<name>|project:<name>
import { createRoot } from "react-dom/client";
import type { LibraryIndex } from "../../../contract";
import { LibraryPage, type LibraryActions } from "../../../components/library-page";
import type { LibraryLocation } from "../../../lib/locations";

const params = new URLSearchParams(location.search);
const now = Number(params.get("now")) || Date.now();
const scheme = params.get("scheme") === "dark" ? "dark" : "light";
document.documentElement.dataset.openbotColorScheme = scheme;

// `fixture.mjs json` output: every file with its size in bytes and age.
const fixture = (await (await fetch("./fixture.json")).json()) as { id: string; files: { path: string; bytes: number; ageMs: number }[] }[];

const threads = [
  { id: "t1", title: "Tidy the settings page", projectId: "pO", botId: "bOrion" },
  { id: "t2", title: "Plan the empty state", projectId: "pO", botId: "bOrion" },
  { id: "t3", title: "Draft release notes", projectId: "pL", botId: "bLyra" },
  { id: "t4", title: "Loose chat", projectId: "pN", botId: null },
];
const mime = (path: string) => (path.endsWith(".png") ? "image/png" : null);
const files = fixture.flatMap((thread) =>
  thread.files.map((file) => ({ id: `${thread.id}/${file.path}`, threadId: thread.id, path: file.path, name: file.path.split("/").at(-1)!, size: file.bytes, modifiedAt: now - file.ageMs, mimeType: mime(file.path) })),
);
const index: LibraryIndex = {
  files,
  threads: threads.map((thread) => ({ ...thread, hostId: "h", archived: false, updatedAt: now, fileCount: files.filter((file) => file.threadId === thread.id).length })),
  projects: [{ id: "pO", name: "Synthetic Orion" }, { id: "pL", name: "Synthetic Lyra" }, { id: "pN", name: "Synthetic Notes" }],
  bots: [{ id: "bOrion", name: "Orion", role: "Frontend designer", color: "#6d5efc" }, { id: "bLyra", name: "Lyra", role: "Release manager", color: "#e0612b" }],
  hosts: [{ id: "h", name: "Machine", connected: true }],
  scanning: false, pendingDetails: 0, scannedAt: now, warnings: [],
};

const at = params.get("at") ?? "all";
const initialLocation: LibraryLocation =
  at.startsWith("bot:") ? { kind: "bot", botId: at === "bot:Lyra" ? "bLyra" : "bOrion" }
  : at.startsWith("project:") ? { kind: "project", projectId: at === "project:Lyra" ? "pL" : at === "project:Notes" ? "pN" : "pO" }
  : { kind: "all" };

// Thumbnails: the gradient images the fixture writes, served next to this page.
const actions: LibraryActions = {
  open: () => undefined, openThread: () => undefined, copyPath: () => undefined, save: async () => 0,
  previewBase: async (threadId) => `./fixture/${threadId}`,
};

createRoot(document.getElementById("root")!).render(
  <LibraryPage index={index} actions={actions} scheme={scheme} compact={params.get("compact") === "1"} now={new Date(now)} initialLocation={initialLocation} initialView={(params.get("view") as "mosaic" | "grid" | "list" | null) ?? "mosaic"} />,
);
