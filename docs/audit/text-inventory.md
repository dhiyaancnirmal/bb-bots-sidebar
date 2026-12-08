# Agent-facing text inventory (BOT-41)

Every Markdown file on `main` at c82ace2, with its size and a claim-by-claim classification for the files an agent reads as instructions. Classes:

- **R**: restates code or types (delete).
- **E**: already enforced by a test on main (delete the prose; the test is the rule).
- **M**: mechanically enforceable but unchecked; **M✓**: now checked by `tests/contract-guards.test.ts` (BOT-41).
- **J**: irreducible judgment, product decision or process; **G** marks a guardrail, exempt from the ablation's prune rule.
- **S**: stale, contradicts the code or a newer decision.

Test citations are `file: "test name"` and were read, not matched by name. What happened to each class is in [ablation-scorecard.md](ablation-scorecard.md).

| File | Bytes | Loaded | Claims | Tally |
|---|---|---|---|---|
| `AGENTS.md` | 14,929 | always | 95 | R 4 (+7 R/E), E 66, M 2, M✓ 4, J 7 (G 4), S 2 |
| `.bb/AGENTS.md` | 8,228 | always | 38 | R 1, E 18, J 15 (G 6), S 4 |
| `README.md` | 21,945 | on demand | 45 | R 5, E 17, J 4 (G 2), S 19 |
| `PLUGIN_OVERVIEW.md` | 1,447 | marketplace | 8 | R 2, E 3, S 3 |
| `skills/bots-sidebar/SKILL.md` | 4,732 | ships to bots | 15 | R 4, E 7, J 6 |
| `skills/bots-sidebar/references/sidebar.md` | 1,354 | ships to bots | 10 | E 7, S 2 |
| `library/skills/library/SKILL.md` | 1,030 | ships with Library | 6 | R 2, E 4 |
| 17 files under `docs/` | 266,507 | on demand | per file below | records and references |
| 7 other files (notices, spike fixtures) | 3,569 | never as instructions | per file below | legal and fixtures |

Total: 31 files, 323,761 bytes.

## AGENTS.md (14,929 B)

| # | Claim | Class | Evidence |
|---|---|---|---|
| 1 | Brief (.bb/AGENTS.md) wins; this file is the code contract | J | pointer |
| 2 | Bot state private, ID-keyed; never bot-home projects or special dirs | E | server.test.ts: "creates private ID-keyed state without projects or execution-host filesystem writes" |
| 3 | Never create a backing project for bot storage | E | server-migration.test.ts: "does not turn ordinary or newly-added projects into bots"; server.test.ts (#2) |
| 4 | Code-only downgrade is not a data rollback: keep DB backup before restoring older format | J·G | data.db backup guardrail |
| 5 | SQLite DB is durable authority; private Markdown/JSON exports under data dir | R/E | lib/private-state.ts; private-state.test.ts: "exports new ready bots under the SDK DB, offline…" |
| 6 | Embed identity/memory in context; tools infer bot ID from bindings | E | server.test.ts: "injects fixed guidance, SOUL and all compliant memory…"; state-actions.test.ts: "limits mutations to the current bot…" |
| 7 | Chats use personal workspaces or explicit projects; defaults follow ownership | E | worktree-launch.test.ts: "prefers an owned main project…", "does not treat membership… as ownership" |
| 8 | No state files in user repos; preserve histories; track legacy home IDs | E | project-creation.test.ts: "creates a work project … without writing bot files"; server-migration.test.ts: "migrates existing bot identities and all history once…" |
| 9 | Runtime ID `bots-sidebar`, package `bb-plugin-bots-sidebar`, name Bots Sidebar | E | plugin-identity.test.ts: "derives the non-conflicting bots-sidebar ID from its package name" |
| 10 | `bots` is another plugin: no runtime alias, never read its dir/KV | E (part) / M | plugin-identity.test.ts: "does not trust another plugin named bots as a new explicit start"; M: lint that source never names another plugin's data dir / KV namespace |
| 11 | Historical origin IDs unchanged; bindings identify old conversations | E | plugin-identity.test.ts: "preserves migrated bindings for historical bots-origin threads…" |
| 12 | New starts use `bb.pluginId` | E | plugin-identity.test.ts: "attributes new bot conversations to the new plugin ID before their first turn" |
| 13 | Keep tool, table, RPC names and `bots:` client keys stable | M✓ | contract-guards: "never removes or renames a public name other plugins, agents or clients use" |
| 14 | Never infer identity/activity/visibility/ownership from a linked project ID | E | conversations.test.ts: "does not infer ownership from a project or loop on malformed parent cycles" |
| 15 | One owner per project in `bot_project_owners`, unique key | R/E | lib/bot-store.ts migration; project-ownership.test.ts: "enforces unique ownership under concurrent claims…" |
| 16 | Owning implies membership; leaving releases; releasing keeps membership | E | project-ownership.test.ts: "release retains membership…", "unlinking in the editor releases ownership and owner-without-membership is rejected" |
| 17 | Never auto-promote membership to ownership | M | check: a join/assign never writes `bot_project_owners` |
| 18 | Binding precedence: binding > start token > fork/handoff > owner default | E | project-ownership.test.ts: "explicit bot starts beat the project default…", "a fork's bot context also beats the project default"; handoff.test.ts: "joins the continued bot…" |
| 19 | Never reassign old history or capture pre-claim threads | E | project-ownership.test.ts: "does not capture old history, old pending threads, or projectless conversations" |
| 20 | Explicit starts/continuations join project without changing owner | E | project-ownership.test.ts: "explicit bot starts beat the project default and join the member bot before spawning" |
| 21 | Personal/legacy-home projects cannot be owned | E | project-ownership.test.ts: "supports owner claims in creation and excludes legacy homes from ownership" |
| 22 | Unassigned conversations belong in Chats; preserve main pointers | E | bot-view.test.ts: "gives each bot one conversation… leaves unassigned threads as chats" |
| 23 | A child of a bot conversation is a subagent: no configure, binding, default, join | E | server.test.ts: "a child of a bot conversation is a subagent: no bot configuration, tools or binding; a fork still continues the bot"; project-ownership.test.ts: "a bot's subagent, even two levels down…" |
| 24 | Test is `sourceThreadId`, not absence of parent (BB sets both on forks) | E | same server.test.ts test (fork branch); conversations.test.ts: "owns bound threads and forks of them…" |
| 25 | Sidebar hides subagents as background threads until Show in sidebar | E | openbot-sidebar.test.tsx: "shows a bot's subagents only as background activity…"; server.test.ts: "stores Show in sidebar per subagent…" |
| 26 | Subagents sit in parent's project/machine group | E | view-groups.test.ts: "seats a subagent with the conversation it runs under…", "a subagent alone never puts its bot in the subagent's project or machine" |
| 27 | Completion/auto-archive treat subagents as parent subtree | E | completion.test.ts: "completes a parent only once its whole subtree qualifies" |
| 28 | `bb bots subagents` lists inherited bindings; never remove automatically | E | bots-cli.test.ts: "lists bindings that only parent inheritance could have written, and unbinds one on request" |
| 29 | Preserve first-turn dispatch binding before configure; config reads read-only | E | project-ownership.test.ts: "dispatch supplies the default when the creation event has not run", "configuration reads cannot preempt a new fork's atomic binding…" |
| 30 | Legacy migration snapshot-based, read-only, once, cached fallback | E | server-migration.test.ts (all 5); server.test.ts: "imports old home files once…", "uses its own cache if the legacy machine is offline…" |
| 31 | State writes: SQLite transactions + expected hashes; exports not a write interface | E | private-state.test.ts: "CASes canonical bytes atomically…", "never trusts manual export edits…" |
| 32 | Editing a bot never renames/relocates projects; tools expose no paths | E | state-actions.test.ts: "requires a fresh revision for identity and never renames linked projects"; server.test.ts: "…exposes no storage paths" |
| 33 | Brain tables stay; never drop or edit their migrations | M✓ | contract-guards: "keeps the retired Shared Founder Brain tables", "keeps the plugin database migrations append-only" |
| 34 | Prompt = identity, project block, SOUL, MEMORY within 8192 | R/E | lib/bot-instructions.ts:DYNAMIC_MAX_CHARS; bot-instructions.test.ts: "never exceeds the instruction cap…" |
| 35 | SOUL capped at 8192 (`SOUL_MAX_CHARS`) | R | lib/memory-limit.ts:SOUL_MAX_CHARS |
| 36 | bot_update_state requires target+action; identity/set needs fresh revision | E | state-actions.test.ts: "exposes object-root native schemas with target/action required", "requires a fresh revision…" |
| 37 | Memory ≤3000 every write; append/forget exact single-line facts | E | state-actions.test.ts: "allows exactly 3000 memory characters…", "appends, deduplicates, and forgets exact memory facts" |
| 38 | Overwrite needs content+fresh sha; never retries whole bytes | E | state-actions.test.ts: "overwrites only the memory read…", "never retries a whole-memory overwrite after a concurrent write" |
| 39 | Overflow errors explain read/condense/overwrite; oversized legacy readable | E | state-actions.test.ts: "…rejects overflow with compaction instructions", "keeps oversized legacy memory readable…" |
| 40 | settings set/unset touches selected keys only | E | state-actions.test.ts: "sets/unsets only selected settings and preserves concurrent keys" |
| 41 | project join/leave/own/release atomic; never files or bindings | E | state-actions.test.ts: "joins/leaves projects without moving projects, files, or existing conversations" |
| 42 | Semantic edits retry bounded CAS | E | state-actions.test.ts: "retries semantic memory edits…", "bounds retries when an external writer keeps changing state" |
| 43 | No shared-memory scope or routines | S/J | conflicts with brief: "memory first, then routines, approvals and delegation" (.bb/AGENTS.md) |
| 44 | Old sidebar UX contract retired; layout follows brief | J | pointer |
| 45 | One conversation = chain of segments (`SegmentRule`), cutover via `segments_since` | R/E | lib/segments.ts; segments.test.ts: "after the cutover grow only by harness switches…" |
| 46 | Old chat moved to bot later is not history | E | segments-migration.test.ts: "keeps an old chat moved to the bot with the picker out of the timeline…" |
| 47 | Native/handoff-plugin continuation = manual switch; backfill once | E | handoff.test.ts: "backfills an already-bound native handoff once…"; segments.test.ts: "folds a native handoff of a segment…" |
| 48 | Other later top-level threads are the bot's own, no Continued marker | E | segments-migration.test.ts: "keeps owner-routed and handed-off threads as the bot's own threads…"; openbot-sidebar.test.tsx: "lists a later thread that joined the bot without a harness switch under it…" |
| 49 | Segments sort createdAt then id; derived, nothing moved | E | segments.test.ts: "are the bot's threads not below another of its threads, oldest first, ties by id" |
| 50 | Newest segment = click target, protected main, default message recipient | E | completion.test.ts: "makes the newest segment main…"; completion-server.test.ts: "keeps the newest segment as the bot's default recipient…"; segments-migration.test.ts: "opens and messages the newest segment" |
| 51 | Newest segment shows nothing of earlier ones; earlier shows "Continued →" | E | harness-switch.test.tsx: "shows nothing on the live segment…", "links an older harness segment forward to the live thread only" |
| 52 | Earlier segments never auto-archived | E | completion-server.test.ts: "honours the settings: … immediate auto-archive that keeps every segment" |
| 53 | `bb bots segments` read-only migration listing | E | segments-migration.test.ts: "writes nothing: no binding, link, completion or thread changes" |
| 54 | Same-harness model/reasoning change in place | E | server.test.ts: "changes a same-provider %s in place, with no new thread or link" |
| 55 | Service tier belongs to BB's composer | E | server.test.ts / harness-switch.test.tsx: "leaves a same-provider service tier change to …composer" |
| 56 | Harness switch handoff agent-only; asks for one plain reply | E (part) | server.test.ts: "starts a new segment for another harness with an agent-only handoff…" (visible blocks = []); plain-reply wording R lib/handoff-packet.ts |
| 57 | Why: BB has no context-only seed (`agentContextSeed` fork-only) | J | rationale |
| 58 | Failover retry resends user's visible message | E | harness-failover.test.ts: "spawns one linked fallback thread with the replayed prompt…" |
| 59 | `--thread` to earlier segment redirects to newest (`redirectedFrom`) | E | bots-cli.test.ts: "delivers a reply addressed to an earlier segment to the conversation's current segment…" |
| 60 | Cold caches are prompt-cache's job; no hold/compaction here | E | bots-cli.test.ts: "sends a message to a cold, large conversation as is…", "lets a turn on a cold, large bot conversation through without compacting it" |
| 61 | Completion in plugin DB; activity reopens; subtree complete; working can't | E | completion.test.ts: "reopens on newer attention or live work", "keeps pinned, working, and waiting conversations" |
| 62 | Auto-complete 72h default, auto-archive off, every 15 min; skip main/pinned/busy | R/E | lib/completion-server.ts settings; completion.test.ts: "clamps invalid settings to safe defaults", "never archives main, pinned, or a subtree with an open child" |
| 63 | Header/Info picker is the one move path; subtree moves; No bot detaches | E | thread-bot.test.ts: "moves a conversation and its descendants…", "detaches a bound child … with No bot…" |
| 64 | Info prompt preview uses same `botAgentConfiguration` | E | thread-bot.test.ts: "previews exactly the prompt additions the agent configuration gives the thread" |
| 65 | Handoff joins continued thread's bot, placed before root; later mentions ignored | E | handoff.test.ts: "joins the continued bot in the continued conversation's place…", "ignores later mentions…" |
| 66 | Live workflow runs show as virtual child rows | S | `components/workflow-runs.tsx` is imported nowhere (no sidebar renderer); audit 2026-12 bug #7 |
| 67 | Assigning a chat joins work project as Member, moves nothing | E | conversation-assignment.test.ts: "assigns an unlinked work-project chat, joins the chosen bot as Member…" |
| 68 | Ownership-aware defaults; fresh managed worktree with explicit hostId | E | worktree-launch.test.ts: "never encodes reuse; always a fresh managed-worktree on the chosen host" |
| 69 | Composer seeds captured once, never reapplied | E | server.test.ts: "never overwrites a submitted execution choice with the bot's saved preset" |
| 70 | Editors save on explicit Save, atomically, with revision + hashes; conflict keeps drafts | E | bot-editor-state.test.tsx: "retains every draft across tabs and atomically submits all files with original hashes", "keeps state drafts and their original revisions on conflicts…" |
| 71 | launchPreset: omitted keeps, null clears | E | server.test.ts: "persists launch presets privately and preserves them through older clients…"; launch-presets.test.tsx: "lets an existing preset be reset…" |
| 72 | Avatars: drafts randomize once, chromatic only | E | avatar-appearance.test.tsx: "rolls a draft once…"; appearance.test.ts: "keeps generated avatars chromatic…" |
| 73 | Sidebar expressions never saved; reduced motion suppresses bursts | E | idle-expression.test.tsx: "changes only the sidebar expression…", "reacts to reduced-motion changes…" |
| 74 | Keep Bloub MIT attribution | M✓ | contract-guards: "keeps the Bloub MIT attribution for the avatars" |
| 75 | Portaled content needs `usePortalScopeProps()` | M✓ | contract-guards: "scopes every portaled overlay so the plugin's CSS reaches it" |
| 76 | Worker board: decide/IO split; 30-min sweep, setting, no model calls | R | lib/worker-board.ts, lib/worker-board-server.ts:SWEEP_CRON, workerBoardSweep |
| 77 | Tracks only open-task threads, one row per (task, thread) | R/E | worker_stages PK; worker-board-server.test.ts: "wakes each lead once per sweep…" |
| 78 | Reads three-valued; unreadable PR holds stage | E | worker-board.test.ts: "holds the stage when the PR cannot be read, and never calls that Stalled" |
| 79 | Done = merged PR(s); named PRs all merged, ignore pre-worker rounds | E (part) | worker-board.test.ts: "closes several named PRs only when all merged…" (env PR has no such guard: BOT-38 #1) |
| 80 | Done/Cancelled archive unless pinned/busy/bot conv/lead/busy subagent parent | E (part) | worker-board-server.test.ts: "…keeps a worker with a working subagent"; pinned/bot-conversation branches untested (R closeWorker) |
| 81 | Sweep never removes worktrees or deletes branches | E | worker-board-server.test.ts: "wakes each lead…" (`deleted` stays []) |
| 82 | Lead resolution order | E | worker-board-server.test.ts: "closes a canceled task's worker…" (newest Report to wins) |
| 83 | One queued message per lead per sweep at stage transitions | E | worker-board.test.ts: "batches one message per lead per sweep…", "sends nothing when nothing changed…" |
| 84 | Mark rows notified only after the send | R | sweep() ordering; failure path untested (BOT-38 #3) |
| 85 | `bb bots board` read-only, never counts a tick | E | worker-board-server.test.ts: "drops back to Working…" ("Reading the board never counts a tick") |
| 86 | Auto-complete/archive skip tracked workers (`exempt`) | E | completion.test.ts: "leaves workers on open BB Tasks to the worker board…" |
| 87 | Tracked screenshots synthetic; crop; verify | J·G | screenshot privacy |
| 88 | Private audit evidence outside repo; history keeps old images | J·G | screenshot privacy |
| 89 | Mentions via public API; search all bots; resolve at send; reference only | E | bot-mentions.test.ts (all 8) |
| 90 | Context states project relationship; config read-only | E | bots-cli.test.ts: "states current ownership/membership accurately without modifying membership" |
| 91 | `bb bots list` paginated public metadata | E | bots-cli.test.ts: "lists bounded public metadata and pagination without private state" |
| 92 | `bb bots message`: threads.send queue-if-active, senderThreadId, newest segment | E | bots-cli.test.ts: "uses native queue routing and verified sender…" |
| 93 | Sender from bindings/forks; subagent sends as itself; never forge/auto-create | E | bots-cli.test.ts: "a bot's subagent is neither a reply target … nor a sender…", "does not pretend an unbound or external sender is a bot" |
| 94 | Visible attribution + agent-only context with reply command, no ack loops | E | bots-cli.test.ts: "frames a clean visible attribution and keeps delivery guidance agent-only" |
| 95 | Test delivery with fake host; never send unsolicited live test messages | J·G | live test messages |

Tally: R 4 (+7 R/E) · E 66 · M 2 · M✓ 4 · J 7 (G 4) · S 2. Bytes ≈ E+R 11.6 KB · M/M✓ 0.9 KB · J 1.4 KB (G 0.9 KB) · S 0.4 KB.

## .bb/AGENTS.md (8,228 B)

| # | Claim | Class | Evidence |
|---|---|---|---|
| 1 | Plugin = Dhiyaan's fork of tobi/bb-bots-sidebar; goal Grok Bots with OpenBot look | J | product framing |
| 2 | Look needs polish only; backend (memory, routines, approvals, delegation) is the main work | J | product direction |
| 3 | BB already has the primitives (threads, spawn/tell, storage, configure…) | J | orientation |
| 4 | Brief wins; root AGENTS.md is code contract | J | precedence |
| 5 | Home stays BB's view; bots get own tab/window (Devin Desktop split) | S/J | openbot-sidebar.test.tsx: "registers only BB's Home thread list, with no Bots nav panel"; audit B1 "Not built" |
| 6 | Sidebar mixes bots (threads inline) and chats, never Tobi's split | E | view-menu.test.tsx: "starts grouped by agent: Bots, then Chats…" |
| 7 | OpenBot surfaces are the visual reference; mold, never copy, never own design | J | design judgment |
| 8 | Skip Workflows, Usage, Threads views; Library separate plugin | J | scope |
| 9 | View menu: Agent/Project/Machine/Status/None groupings | E | view-groups.test.ts (groupings), view-menu.test.tsx: "Group by Project…", "Group by Status…", "Group by None…" |
| 10 | Sort Recent (default)/Manual; Show toggles; persists per client | E | view-menu.test.tsx: "remembers the View choice for this client", "keeps today's bot order under Manual…" |
| 11 | Recent activity raises settled thread and its group; held while pointer over | E | view-groups.test.ts: "puts the newest activity first in a group…", "raises a bot when one of its conversations settles…"; view-menu.test.tsx: "holds the order while the pointer is over the list…" |
| 12 | No New thread/New bot at top; + on Bots and Chats headers | E | openbot-sidebar.test.tsx: "has no New bot or New thread row above the lists…" |
| 13 | Bot rows show the role chip after the name (restored 2026-12-06) | E | openbot-sidebar.test.tsx: "draws OpenBot's row anatomy: avatar, name, role badge…" |
| 14 | Tobi's data/logic layers being replaced; keep working + tests until a ticket replaces | J | process |
| 15 | Frontend (app.tsx, components/) stays | J | scope |
| 16 | One conversation per bot; row has no count, no New conversation | E | openbot-sidebar.test.tsx: "has no New conversation in the bot context menu…" |
| 17 | Subtitle = what bot is doing, else last message | E | openbot-sidebar.test.tsx: "shows an idle bot's last message as its subtitle, and what it is doing while it works" |
| 18 | Newest segment live and clean; earlier shows only Continued → | E | harness-switch.test.tsx: "shows nothing on the live segment…" |
| 19 | Model/reasoning change in place; harness switch = new segment, ~32k handoff agent-only | E | server.test.ts in-place test; handoff-packet.test.ts: "stays within the 32k packet budget…" |
| 20 | Pre-BOT-17 threads are earlier segments; continuation rules; other threads are own threads | E | segments-migration.test.ts (all); handoff.test.ts |
| 21 | Plugin messages to earlier segment go to newest; native tell sends where it points | E | bots-cli.test.ts: "delivers a reply addressed to an earlier segment…" |
| 22 | Cold cache >120k tokens is compacted before next turn | S | retired 2026-12-03 (CONF-40); bots-cli.test.ts: "lets a turn on a cold, large bot conversation through without compacting it" |
| 23 | Switch marker shows for every switch, manual and automatic | S/J | live segment shows nothing (harness-switch.test.tsx: "shows nothing on the live segment…"); only earlier segment shows "Continued →" |
| 24 | Spawned/adopted child is a subagent, hidden as background activity unless shown | E | server.test.ts subagent test; openbot-sidebar.test.tsx: "shows a bot's subagents only as background activity…" |
| 25 | Per-bot skill list: Devin shadow HOME; subagents not | E | provider-skill-homes.test.ts: "prepares, pins, and returns a shadow HOME for new Devin bot threads", "a bot's subagents start in the default home…" |
| 26 | Never set per-bot CLAUDE_CONFIG_DIR/CODEX_HOME (sign-in, OAuth rotation) | E·G | provider-skill-homes.test.ts: "never moves CLAUDE_CONFIG_DIR or CODEX_HOME…"; smoke/harnesses.smoke.test.ts (`npm run smoke:harnesses`) |
| 27 | Why no env-only route hides skills (checked flags/settings) | J | research record; could move to docs/spikes/BOT-4-credentials.md |
| 28 | Give the plugin its own id before installing next to Tobi's | J·G | package.json repository still tobi/bb-bots-sidebar (audit #17) |
| 29 | References: plan, openbot-design, OpenBot source, yoji extract, BOT-7 frames | J | pointers (BOT-7 is canceled → S for "acceptance test" phrase) |
| 30 | Live sidebar installed from main on Doji; data is his real bots | J·G | live server |
| 31 | Workers never install/reload/update on live server; dev instance + PR; coordinator deploys | J·G | live server |
| 32 | Back up live data.db before schema/migration change | J·G | data.db backup; M✓ migration append-only guard can point here |
| 33 | Don't touch any other plugin's data | J·G | other plugin data; M: callRpc target allowlist (tasks, bb--github-pr-status, bb--git) |
| 34 | Done = exercised on dev instance with real harness reply | J | process |
| 35 | `npm ci`, `npm test`, `npm run typecheck`, `npm run build` | R | package.json scripts |
| 36 | Installs/builds/tests on Dahj or Soji | J | host rule (duplicates global Dahj rules) |
| 37 | Spikes: one yes/no question, code under spikes/<ticket>, answer in docs/spikes/<ticket>.md, PR | J / M | M: each spikes/<T>/ has docs/spikes/<T>.md (fails today: BOT-36, BOT-IA, subagents, view-menu) |
| 38 | Skills by kind of work map | J | routing (overlaps worker skill table) |

Tally: R 1 · E 18 · M 0 (+2 partial) · J 15 (G 6) · S 4 (2 S/J). Bytes ≈ E 3.9 KB · J 3.5 KB (G 1.4 KB) · S 0.6 KB · R 0.1 KB.

## README.md (21,945 B)

| # | Claim | Class | Evidence |
|---|---|---|---|
| 1 | Requires BB 0.46.1 / SDK 0.6.49; Develop says Node 24 | S | package.json engines: bb >=0.47.1, bbPluginSdk >=0.6.79 |
| 2 | Menus use BB native thread actions; rows follow native titles/status | R | components/ob/thread-menu.tsx |
| 3 | Bots are identities, not projects; private state | E | AGENTS #2 tests |
| 4 | New conversations default to owned project else personal | E | worktree-launch.test.ts |
| 5 | New conversation defaults section (harness/model/permissions/worktree/starter) | E | launch-presets.test.tsx (all 4) |
| 6 | Screenshot gallery links | J | user docs |
| 7 | Private state table: SOUL 8192, MEMORY 3000, settings 16384 | R | lib/memory-limit.ts, lib/private-state.ts:26 |
| 8 | Edit bot tabs Bot/Context/Projects, one document picker | S (part) | editor also has a Skills tab (bot-editor-state.test.tsx: "edits per-bot skills in the Skills tab…") |
| 9 | Save atomic; invalid JSON/conflicts never partial | E | bot-editor-state.test.tsx: "rejects oversized canonical settings before any mutation" |
| 10 | Sessions get guidance, SOUL excerpt, full memory; no AGENTS layer | E | server.test.ts: "injects fixed guidance, SOUL and all compliant memory, without archived bot AGENTS" |
| 11 | Project roles: Member/Owner, one owner, release/leave semantics | E | project-ownership.test.ts |
| 12 | Subagent never becomes the bot | E | server.test.ts subagent test |
| 13 | Creating bots/sections/projects; project create idempotent request ID | E | project-creation.test.ts: "does not create twice when two identical requests overlap" |
| 14 | State tools table (targets/actions) | R/E | lib/state-actions.ts; state-actions.test.ts |
| 15 | Click bot opens first conversation in its list; chevron counts conversations | S | bot-view.test.ts: "gives each bot one conversation, its newest segment…"; brief: no count |
| 16 | Double-click name/avatar folds list | S | no onDoubleClick in components/ |
| 17 | Subtitle = role + owned project names | S | openbot-sidebar.test.tsx: "shows an idle bot's last message as its subtitle…" |
| 18 | Drag to reorder, Move to top, Shift-drop nests; activity never reshuffles | S | no drag/"Move to top" in components/ob; brief reversed reshuffle rule (view-groups.test.ts: "puts the newest activity first…") |
| 19 | Hover + opens composer; New conversation… in bot menu | S (part) | openbot-sidebar.test.tsx: "has no New conversation in the bot context menu…" |
| 20 | Drag chat onto bot / Assign to bot… joins as Member | S (part) | drag gone; "Assign to bot…" exists (components/ob/sidebar.tsx:322); conversation-assignment.test.ts |
| 21 | Complete checkbox on hover, archive below; N completed reveal | S (part) | completion moved to View > Show completed (openbot-sidebar.test.tsx: "lists a completed thread under the conversation while View shows completed, with Reopen") |
| 22 | Auto-complete on 3 days, auto-archive off 7 days | R/E | lib/completion-server.ts; completion.test.ts: "clamps invalid settings to safe defaults" |
| 23 | Header/Info bot picker; Bot prompt preview | E | thread-bot-ui.test.tsx (all 6) |
| 24 | Handoff of main makes new thread main | S (part) | segments: native handoff of a segment becomes next segment (handoff.test.ts) — wording predates BOT-17 |
| 25 | Workflow runs as virtual children | S | components/workflow-runs.tsx imported nowhere |
| 26 | Avatar spinner for first conversation; pulsing dots, 3 slots | S (part) | "first conversation" → newest segment; R components/sidebar-bot-icon.tsx |
| 27 | Main invisible section; Section picker Create New…; drag bots | S (part) | drag gone; section E openbot-sidebar.test.tsx: "keeps explicitly sectioned bots under their custom section" |
| 28 | 8 shapes, 16 expressions, 3 motions, 14 presets, no neutral presets | S (part) | appearance.test.ts: "keeps generated avatars chromatic while offering OpenBot's neutral presets manually" |
| 29 | Idle expressions timings | E | idle-expression.test.tsx: "uses bored after 30 minutes and sleepy after two hours", "waits minutes between short temporary looks…" |
| 30 | New conversation in worktree: fresh managed worktree on originating machine | E | worktree-launch.test.ts: "prefers the clicked conversation machine…" |
| 31 | Chats collapsible/resizable | S | components/resizable-chats.tsx imported nowhere (audit #7) |
| 32 | Toggle Bots sidebar footer button; `__automatic__` counts as Bots | E | sidebar-toggle.test.ts (all 3) |
| 33 | Use `bb plugin reload bots-sidebar` | J·G conflict | brief: workers never reload the live server |
| 34 | Earlier private build used `bots`; migration steps | J | historical procedure |
| 35 | Migration/cleanup: preserve IDs, import v2 once, never touch legacy files | E | server-migration.test.ts; server.test.ts import tests |
| 36 | Cleanup of old SOUL.md/bot.json is owner-approved; never remove project AGENTS.md | J·G | data safety |
| 37 | Develop: clone tobi/bb-bots-sidebar, `bb plugin install . --yes` | S + G conflict | live repo is dhiyaancnirmal/bb-bots-sidebar; install conflicts with live-server guardrail |
| 38 | Library checks run separately (`test:library`) | R | package.json scripts |
| 39 | Bloub from jeremy-prt/bloub | S | THIRD_PARTY_NOTICES.md cites NorbertBodziony/bloub |
| 40 | @ mentions: name/role/ID, @bots, stable IDs, reference only | E | bot-mentions.test.ts |
| 41 | Context states project relationship | E | bots-cli.test.ts: "states current ownership/membership accurately…" |
| 42 | `bb bots message` default = first visible ordered conversation | S | newest segment (completion-server.test.ts: "keeps the newest segment as the bot's default recipient…") |
| 43 | List ≤100, messages ≤12,000 chars | R | lib/bots-cli.ts:USAGE, MESSAGE_MAX_CHARS |
| 44 | bb bots list columns & activity precedence | E | bots-cli.test.ts: "lists named owned/joined projects, visibility and inherited activity…", "prioritizes waiting over work…" |
| 45 | Incoming message heading "🤖 Bot message · Name" | S | lib/bots-cli.ts:90 frames `**From <sender>**` |

Tally: R 5 · E 17 · J 4 (G 2) · S 19 (incl. partial). Bytes ≈ S 9.5 KB · E 7.5 KB · R 2.5 KB · J 1.5 KB. README is the stalest file: ~40% of it describes the pre-OpenBot (Tobi) sidebar.

## PLUGIN_OVERVIEW.md (1,447 B, marketplace text)

| # | Claim | Class | Evidence |
|---|---|---|---|
| 1 | Named bots, avatars, instructions, 3000-char memory | R | lib/memory-limit.ts |
| 2 | Per-bot new-conversation defaults | E | launch-presets.test.tsx |
| 3 | Sidebar folds older chats into trees; workflows appear as children | S | workflow-runs UI unused; trees by segment model |
| 4 | Drag-to-bot assignment, complete and archive controls | S (part) | no drag in components/ob |
| 5 | Idle chats complete after 3 days; first kept | S (part) | protected = newest segment (completion.test.ts: "makes the newest segment main…") |
| 6 | Header/Info bot picker; handoffs stay with bot | E | thread-bot-ui.test.tsx; handoff.test.ts |
| 7 | Membership + one owner; @ refs; bb bots message | E | project-ownership.test.ts; bot-mentions.test.ts; bots-cli.test.ts |
| 8 | Requirements BB 0.47.1+/SDK 0.6.79+; trust note | R/J | package.json engines (matches) |

Tally: R 2 · E 3 · J 0.5 · S 3. Product text (ships to marketplace): edits are product changes.

## skills/bots-sidebar/SKILL.md (4,732 B, ships to bots)

| # | Claim | Class | Evidence |
|---|---|---|---|
| 1 | Use `bb bots` for bot ops, bb-cli for threads | J | routing |
| 2 | Bot = ID, identity, memory, settings, projects; own the request across turns | J | role guidance |
| 3 | Spawned/adopted child is a subagent without bot identity; bounded task | E/J | server.test.ts subagent test; delegation advice J |
| 4 | Check parent link with `bb thread show --json`; `bb bots subagents` | R | CLI |
| 5 | `bb bots board` read-only listing | E | worker-board-server.test.ts ("Reading the board never counts a tick") |
| 6 | Stage ladder (Working, Watching 1/3–3/3, Ready, Holding, Blocked 2h, Done, Cancelled) | R/E | lib/worker-board.ts; worker-board.test.ts (ladder, holding, stalled tests) |
| 7 | Syncs task status, archives Done/Cancelled, never removes worktrees/branches | E | worker-board-server.test.ts |
| 8 | Lead order; one message per sweep at Ready/Holding/Blocked/Done/Cancelled; Untracked | E | worker-board.test.ts: "batches one message per lead…", "wakes the lead for Holding, Done and Cancelled too"; worker-board-server.test.ts: "…lists untracked children of the lead once" |
| 9 | `workerBoardSweep` setting | E | worker-board-server.test.ts: "does nothing when the sweep is turned off" |
| 10 | Routing table (bots message / thread tell) | J | agent guidance |
| 11 | Default newest segment; `--thread` earlier segment redirects | E | bots-cli.test.ts: "delivers a reply addressed to an earlier segment…" |
| 12 | Queue semantics, steer only urgent, agent messages ≠ user authorization | J | judgment |
| 13 | `bb bots list --json`, `bb bots directory` | R | lib/bots-cli.ts |
| 14 | State tools; revision/hash; memory 3,000; no credentials in state | R/J | lib/state-actions.ts; credentials J |
| 15 | Ownership routes defaults; join/claim only when requested | E/J | project-ownership.test.ts; "only when requested" J |

Tally: R 4 · E 7 · J 6. No S. Product: runtime skill; restated mechanics are the agent's only view of CLI behavior, so R here is not dead prose.

## skills/bots-sidebar/references/sidebar.md (1,354 B, ships)

| # | Claim | Class | Evidence |
|---|---|---|---|
| 1 | Runtime ID bots-sidebar; one conversation; row opens newest segment | E | bot-view.test.ts: "gives each bot one conversation, its newest segment…" |
| 2 | Older segments show in full above the first turn, divider per switch | S | harness-switch.test.tsx: "shows nothing on the live segment…"; components/earlier-segments.tsx doc comment |
| 3 | Only harness switch adds a segment; others listed under bot | E | segments-migration.test.ts |
| 4 | Child workers as background threads, can be shown | E | openbot-sidebar.test.tsx subagent tests |
| 5 | `bb bots segments` read-only | E | segments-migration.test.ts: "writes nothing…" |
| 6 | Model/reasoning in place; harness switch agent-only handoff; tier in composer | E | server.test.ts |
| 7 | Right-click Edit bot, projects, Delete; native conversation menus | E (part) | openbot-sidebar.test.tsx: "offers Edit bot from the row's context menu…"; silent-failures.test.tsx: "deletes a bot only after a confirm…" |
| 8 | Edit bot has Bot, Context, Projects tabs | S (part) | Skills tab exists |
| 9 | Avatar click customizes, dice randomizes, Save applies | E | avatar-appearance.test.tsx: "offers one small dice beside the avatar…" |
| 10 | New-conversation presets seed composer; drafts win | E | launch-presets.test.tsx; server.test.ts |

Tally: E 7 · S 2 (+1 part). Product fix needed for #2 and #8.

## library/skills/library/SKILL.md (1,030 B, ships with Library)

| # | Claim | Class | Evidence |
|---|---|---|---|
| 1 | Runtime ID `library`; nav panel lists thread-storage files grouped by bot/project/thread | E | library/tests/view-model.test.ts: "lists only bots and projects that hold files…" |
| 2 | Never moves/renames/deletes; opens, jumps, copies path, saves copy | E (part) | library/tests/library-page.test.tsx: "selects with Select … leaves originals alone" |
| 3 | Dot-files left out | R | library/server.ts:25 (no test found) → M |
| 4 | Offline machine keeps last files + note | E | library/tests/server.test.ts: "keeps old files and says so when a machine is offline" |
| 5 | Setting Bots plugin id (default bots-sidebar); clear → project only | E (part) | library/server.ts:34; library/tests/server.test.ts: "groups by project only when the bots plugin is missing…" |
| 6 | Only SQLite index of names/sizes/dates stored | R | library/server.ts |

Tally: R 2 · E 4. Product; accurate.

## Other markdown files

| Path | Bytes | Kind | Referenced by (path grep) | Note |
|---|---|---|---|---|
| docs/plan/plan.md | 4,502 | plan | .bb/AGENTS.md | phases/spikes plan; partly superseded (bot page removed) |
| docs/plan/openbot-design.md | 49,399 | design reference | .bb/AGENTS.md, docs/plan/plan.md, docs/design/yoji-design-extract.md, docs/spikes/BOT-37.md; BOT-39 task text | OpenBot tokens/anatomy; visual workers' reference |
| docs/design/yoji-design-extract.md | 30,940 | design reference | .bb/AGENTS.md | Yoji quality-bar extract, cited to source |
| docs/design/ia-options.md | 16,970 | design record | none | IA options exploration; decision taken (BOT-IA) |
| docs/design/view-menu/README.md | 2,085 | design record | none | View-menu frames index |
| docs/design/subagents/README.md | 4,162 | design record | none | subagent sidebar frames index |
| docs/audit/2026-12-audit.md | 35,409 | audit record | none (BOT-41 brief) | bugs #1-#4, #6, #10, #11, #14, #15 since fixed; #5, #8, #9 unchecked; #7, #12, #13, #16, #17 still open on main |
| docs/eggbot-bb-template.md | 6,629 | persona template | docs/audit/2026-12-audit.md | Dr Eggbot v2 SOUL template (product content, not agent instruction) |
| docs/spikes/BOT-2.md | 14,278 | spike record | none (brief: docs/spikes/<ticket>.md convention) | dev instance + screenshot loop; dev.sh still used by BOT-39 |
| docs/spikes/BOT-3.md | 19,613 | spike record | docs/spikes/BOT-5.md | OpenBot-style thread rendering |
| docs/spikes/BOT-4.md | 19,975 | spike record | none | per-bot skill lists |
| docs/spikes/BOT-4-credentials.md | 4,041 | spike record | docs/spikes/BOT-4.md | why no per-bot CLAUDE_CONFIG_DIR (backs the guardrail) |
| docs/spikes/BOT-5.md | 17,395 | spike record | none | harness switch via handoff |
| docs/spikes/BOT-6.md | 9,902 | spike record | none | bots tab/window |
| docs/spikes/BOT-9.md | 6,013 | spike record | none | slice 1 sidebar + bot page (page since removed) |
| docs/spikes/BOT-37.md | 14,303 | spike record | BOT-39 task text | in-thread harness switch marker |
| docs/spikes/BOT-ONE.md | 10,891 | spike record | none | one conversation per bot |
| spikes/BOT-3/reference/README.md | 675 | spike fixture doc | none | OpenBot anatomy page notes |
| spikes/BOT-4/bb-plugin-bot4/skills/*/SKILL.md (4 files) | 178–182 each | test fixture | spikes/BOT-4/bb-plugin-bot4/server.ts | spike plugin skills; not agent instructions |
| THIRD_PARTY_NOTICES.md | 1,378 | legal notice | README.md, new contract-guards test | Bloub MIT; keep |
| library/THIRD_PARTY_NOTICES.md | 816 | legal notice | — | keep |

Spike convention gap (for an M check): spikes/BOT-36, spikes/BOT-IA, spikes/subagents, spikes/view-menu have no docs/spikes/<name>.md (BOT-IA/subagents/view-menu are documented under docs/design/ instead).

## Addendum: text main added after c82ace2

BOT-39, BOT-40, BOT-50 and BOT-52 merged while the ablation ran or just after. Their new `AGENTS.md` lines were not in any condition. They are classified here by the same rules before the prune replaced `AGENTS.md` with C's text. Every line deleted has a cited test; the two that had none are kept or now checked. BOT-52 also appended a migration, so `tests/fixtures/migrations.json` holds 25 hashes.

| # | Claim (main's `AGENTS.md`) | Class | Evidence |
|---|---|---|---|
| N1 | SQLite is the authority for rows, identity and settings; memory files are memory's source of truth | E | private-state.test.ts: "keeps MEMORY.md's file as the truth: a refresh, a mirror or a reopened SQLite never rewrites it from the row" |
| N2 | SOUL.md and settings.json are exports (`exportedStateFiles`), not a write interface | R/E | lib/private-state.ts; private-state.test.ts: "never trusts manual export edits or a stale metadata snapshot…" |
| N3 | The prompt fits BB's 32,768-character cut (`DYNAMIC_MAX_CHARS`) | E | bot-instructions.test.ts: "fits the largest identity, project block, SOUL.md, MEMORY.md, topic index and log list whole inside BB's cap" |
| N4 | `bot_update_state` memory: dated deduplicated append, exact forget, hash-checked overwrite within what loads | E | state-actions.test.ts: "keeps bot_update_state memory facts exact…", "overwrites up to what loads and refuses more…" |
| N5 | File layout: MEMORY.md, `memory/<topic>.md`, `memory/log/`, `memory/archive.md` | R/E | lib/memory/store.ts; memory-store.test.ts: "lists topics and logs separately, markdown only" |
| N6 | The row's `memory` is a frozen pre-BOT-40 copy; nothing rewrites MEMORY.md from it | E | memory-tools.test.ts: "never rewrites MEMORY.md from the database row: a tool write survives bots_list, prepare and a reload" |
| N7 | `lib/memory/` ports OpenMausBot; keep the copyright headers | M✓ | contract-guards.test.ts: "keeps the OpenMausBot notice and the copyright header on every file ported from it" (new) |
| N8 | Path allowlist, `bot.json` marker, no symlinks or hard links, never creates the folder, atomic, 0600/0700, redacted | E | memory-store.test.ts: "refuses a topic file that is a symlink out of the folder", "…hard-linked…", "writes nothing into a folder without this bot's marker, nor creates the folder", "creates memory/ and memory/log 0700 and writes files 0600", "redacts secrets before they reach disk…" |
| N9 | Journal: who, how, thread, before/after, diff; bounded; disk edits are the person's; undo newest only, journaled; irreversible rows refused | E | memory-journal.test.ts: "records who, when, how, before and after…", "keeps the journal bounded per bot…", "records a change made outside the plugin as the person's…", "undoes only the newest change to a file…", "refuses an unknown row and an irreversible one" |
| N10 | Four server-side tools, own bot only, serialised per bot; MEMORY.md never fills (struck, expired, oldest move; undated and health facts stay) | E (archive-first order: R) | memory-tools.test.ts: "lands two concurrent appends…", "refuses an unassigned conversation and never writes another bot's folder"; memory-notes.test.ts: "moves struck lines first, then expired ones, then the oldest live ones, never a health fact or a hand-written line"; lib/memory/notes.ts |
| N11 | `bb bots memory`, `--log`, `--undo`; a conversation reaches only its own bot's memory | E | memory-tools.test.ts: "shows MEMORY.md with its size…", "lists the journal newest first… and undoes one change", "lets a bot's conversation reach only its own bot's memory" |
| N12 | Row-to-file migration: once, marked, additive, idempotent; sessions load the row until marked | E | memory-tools.test.ts: "moves each bot's row memory into MEMORY.md once, journaled, without changing the row; a second start changes nothing"; memory-journal.test.ts: "loads the row's copy into sessions…"; contract-guards migrations check |
| N13 | A code rollback rewrites MEMORY.md from the frozen row: back up `state/` with `data.db` | J·G | kept: folded into the `data.db` guardrail in `AGENTS.md` and the migration check's message |
| N14 | With no invoking thread, the hidden stand-in thread is the sender | E | bots-cli.test.ts: "sends from a bare command line as a hidden stand-in thread that never runs and refuses replies" |
| N15 | Every plugin send names a sender thread | E | plugin-sends.test.ts (named in the line itself) |
| N16 | What a thread gets from its bot, in three cases: its own conversation gets everything; an agent below it keeps only `bot_read_skill` (its harness sees every host skill), and the state tools refuse it; a thread bound only by project ownership gets nothing. The dispatch hook records the case, and `thread_bot_prompt` reads the same | E | agents-are-not-bots.test.ts: "case 1: the bot's own conversation gets the bot…", "case 2: an agent below the bot keeps bot_read_skill and nothing else…", "case 3: a thread bound only because the bot owns its project gets nothing, on every harness", "a harness switch's new segment is the bot's conversation from its first turn" (each also checks `thread_bot_prompt`) |
| N17 | A subagent gets only the bot's skills (BOT-52's change to the subagent line) | E | agents-are-not-bots.test.ts: "case 2…"; provider-skill-homes.test.ts: "a bot's subagents and forks are its agents: they share its skill home" |

The new `docs/spikes/BOT-39.md`, `BOT-40.md` and `BOT-50.md` are ticket records that no condition contained. They stay. Main's edits to `README.md`, `PLUGIN_OVERVIEW.md` and `skills/bots-sidebar/SKILL.md` are product text, held constant, and merged as they are.
