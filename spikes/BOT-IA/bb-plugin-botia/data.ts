// Synthetic data for the BOT-IA prototype. Nothing here is real: bots, projects, machines and
// conversations are invented. The shapes mirror what the production sidebar knows
// (bot + project membership/ownership, thread tree, native pinned/hidden state).

export type Status = "idle" | "unread" | "working" | "error" | "waiting";
const RANK: Record<Status, number> = { idle: 0, unread: 1, working: 2, error: 3, waiting: 4 };
export const strongest = (statuses: Iterable<Status>): Status => {
  let best: Status = "idle";
  for (const s of statuses) if (RANK[s] > RANK[best]) best = s;
  return best;
};

export type Avatar = { color: string; shape: "squircle" | "goutte" | "hexagone" | "nuage" | "galet" | "capsule"; expression: "heureux" | "curieux" | "neutre" | "attentif" | "fier" | "timide" };

export type Bot = { id: string; name: string; role: string; avatar: Avatar };
/** owner: one bot at most owns a project. member: linked but not owner. */
export type Project = { id: string; name: string; machine: string; owner: string | null; members: string[]; hidden?: boolean };

export type Thread = {
  id: string;
  title: string;
  status: Status;
  /** minutes since last activity */
  age: number;
  /** null = unassigned chat */
  botId: string | null;
  /** null = personal workspace (no project) */
  projectId: string | null;
  pinned?: boolean;
  /** what the agent asks / failed on / is doing: the subtitle text for waiting, error and working */
  note?: string;
  children?: Thread[];
};

export const BOTS: Bot[] = [
  { id: "orion", name: "Orion", role: "Frontend designer", avatar: { color: "#8b5cf6", shape: "squircle", expression: "curieux" } },
  { id: "lyra", name: "Lyra", role: "Release manager", avatar: { color: "#f08a24", shape: "goutte", expression: "fier" } },
  { id: "atlas", name: "Atlas", role: "Mobile engineer", avatar: { color: "#3b93f0", shape: "hexagone", expression: "attentif" } },
  { id: "mira", name: "Mira", role: "Technical writer", avatar: { color: "#e152b0", shape: "nuage", expression: "heureux" } },
  { id: "juno", name: "Juno", role: "QA", avatar: { color: "#3ecf8e", shape: "galet", expression: "neutre" } },
  { id: "ember", name: "Ember", role: "On-call", avatar: { color: "#e8483f", shape: "capsule", expression: "timide" } },
];

export const PROJECTS: Project[] = [
  { id: "storefront", name: "storefront", machine: "studio-mac", owner: "orion", members: ["orion", "juno"] },
  { id: "api-gateway", name: "api-gateway", machine: "build-box", owner: "lyra", members: ["lyra", "ember"] },
  // Orion is a member here and the owner of storefront: the two-project bot.
  { id: "docs-site", name: "docs-site", machine: "studio-mac", owner: "mira", members: ["mira", "orion"] },
  { id: "mobile-app", name: "mobile-app", machine: "build-box", owner: "atlas", members: ["atlas", "juno"] },
  // A group hidden through BB's own "Hide from list": it only appears under More.
  { id: "scratch", name: "scratch-notes", machine: "studio-mac", owner: null, members: [], hidden: true },
];

const t = (id: string, title: string, status: Status, age: number, botId: string | null, projectId: string | null, extra: Partial<Thread> = {}): Thread => ({ id, title, status, age, botId, projectId, ...extra });

export const THREADS: Thread[] = [
  // storefront
  t("t-cart", "Redesign the cart drawer", "waiting", 3, "orion", "storefront", {
    pinned: true, note: "Which breakpoint should the drawer become a sheet?",
    children: [
      t("t-cart-spike", "Spike: sheet vs drawer", "idle", 41, "orion", "storefront"),
      t("t-cart-focus", "Audit focus order", "working", 1, "orion", "storefront", { note: "Reading the focus traps in checkout" }),
    ],
  }),
  t("t-settings", "Tidy the settings page", "idle", 124, "orion", "storefront"),
  t("t-empty", "Plan the empty state", "idle", 301, "orion", "storefront"),
  t("t-sweep", "Regression sweep: checkout", "unread", 12, "juno", "storefront", { children: [t("t-sweep-flaky", "Flaky test: promo-code", "idle", 1440, "juno", "storefront")] }),
  t("t-hero", "Why is the hero image so heavy?", "idle", 180, null, "storefront"),
  t("t-licence", "Quick question about licensing", "idle", 1500, null, "storefront"),
  // api-gateway
  t("t-release", "Cut release 2.14", "working", 0, "lyra", "api-gateway", {
    pinned: true, note: "Running the migration dry-run",
    children: [
      t("t-release-dry", "Run migration dry-run", "working", 0, "lyra", "api-gateway", { note: "Step 4 of 7" }),
      t("t-release-notes", "Draft release notes", "idle", 20, "lyra", "api-gateway"),
    ],
  }),
  t("t-certs", "Rotate staging certs", "idle", 2880, "lyra", "api-gateway"),
  t("t-ci", "Why is CI slow?", "error", 6, null, "api-gateway", { note: "Runner pool timed out" }),
  // docs-site
  t("t-quickstart", "Rewrite the quickstart", "working", 2, "mira", "docs-site", { note: "Rewriting step 3, the install flow" }),
  t("t-changelog", "Changelog for 2.14", "idle", 66, "mira", "docs-site"),
  t("t-codeblocks", "Docs theme: dark code blocks", "idle", 25, "orion", "docs-site"),
  t("t-links", "Broken link on /pricing", "idle", 240, null, "docs-site"),
  // mobile-app
  t("t-crash", "Crash on cold start (iOS 19)", "error", 9, "atlas", "mobile-app", { note: "Symbolication failed: missing dSYM" }),
  t("t-upload", "Profile image upload", "idle", 190, "atlas", "mobile-app", { children: [t("t-upload-retry", "Retry on flaky networks", "idle", 200, "atlas", "mobile-app")] }),
  // hidden group
  t("t-scratch", "Notes on the pricing experiment", "idle", 4000, null, "scratch"),
  // personal workspace: bot conversations and plain chats with no project
  t("t-oncall", "Plan the on-call rotation", "idle", 360, "ember", null),
  t("t-vendors", "Evaluate log vendors", "idle", 2900, "ember", null),
  t("t-weekly", "Weekly changelog draft", "idle", 1700, "lyra", null),
  t("t-packing", "Trip packing list", "idle", 2800, null, null),
  t("t-gift", "Birthday gift ideas", "idle", 4400, null, null),
];

/** The conversation that is open in BB's main pane, so the sidebar highlights it. */
export const CURRENT_THREAD = "t-hero";

export const flat = (threads: readonly Thread[]): Thread[] => threads.flatMap((th) => [th, ...flat(th.children ?? [])]);
export const ALL = flat(THREADS);
export const bot = (id: string) => BOTS.find((b) => b.id === id)!;
export const project = (id: string | null) => PROJECTS.find((p) => p.id === id) ?? null;

export function ago(minutes: number) {
  if (!Number.isFinite(minutes)) return "";
  if (minutes < 1) return "now";
  if (minutes < 60) return `${Math.round(minutes)}m`;
  if (minutes < 1440) return `${Math.round(minutes / 60)}h`;
  return `${Math.round(minutes / 1440)}d`;
}

/** Roots that belong to `botId` in `projectId` (null = personal workspace). */
export const botRoots = (botId: string, projectId: string | null) => THREADS.filter((th) => th.botId === botId && th.projectId === projectId);
export const projectChats = (projectId: string | null) => THREADS.filter((th) => th.botId === null && th.projectId === projectId);
export const statusOf = (roots: readonly Thread[]) => strongest(roots.flatMap((th) => flat([th])).map((th) => th.status));
export const newest = (roots: readonly Thread[]) => roots.flatMap((th) => flat([th])).reduce((m, th) => Math.min(m, th.age), Infinity);

/** Projects a bot belongs to, owner first. */
export const botProjects = (botId: string) =>
  PROJECTS.filter((p) => p.owner === botId || p.members.includes(botId)).sort((a, b) => Number(b.owner === botId) - Number(a.owner === botId));
/** Bots that have a seat in the project, owner first. */
export const projectBots = (projectId: string) => {
  const p = project(projectId)!;
  return [...new Set([...(p.owner ? [p.owner] : []), ...p.members])].map(bot);
};

/** The line under a bot's name: what it asks, failed on or is doing; otherwise its latest conversation. */
export function subtitle(roots: readonly Thread[]): string {
  const all = roots.flatMap((th) => flat([th]));
  const pick = (s: Status) => all.filter((th) => th.status === s).sort((a, b) => a.age - b.age)[0];
  const status = statusOf(roots);
  const lead = status === "idle" || status === "unread" ? [...roots].sort((a, b) => a.age - b.age)[0] : pick(status);
  if (!lead) return "No conversations yet";
  return lead.note && status !== "idle" && status !== "unread" ? lead.note : lead.title;
}
export const statusWord = (s: Status) => s === "waiting" ? "Waiting for you" : s === "error" ? "Failed" : s === "working" ? "Working" : s === "unread" ? "Unread" : "";
