# Bots plugin: code and data contract

The project brief is `.bb/AGENTS.md`: product, standing decisions, safety and how
to verify. Read it first; it wins over this file. This file holds the code-level
contract that every UI must keep.

Bot state is private and ID-keyed, never bot-home projects or special execution
directories. Explicit user-created work projects are allowed, but never create a
backing project for bot storage. A code-only downgrade is not a data rollback:
keep the plugin DB backup before restoring an older metadata format.

Private state design: use the plugin SQLite database as the durable authority,
with private per-bot Markdown/JSON exports under its own data directory. Embed
identity/instructions/memory into agent context; tools infer bot ID from explicit
thread bindings. Bot chats use personal workspaces or explicit work projects;
new-chat defaults follow project ownership without changing storage location.
No new backing projects, no state files in user repositories. Preserve
existing conversation histories and track legacy home project IDs for compatibility.

## Plugin identity

- Runtime ID: `bots-sidebar`; package: `bb-plugin-bots-sidebar`; display name:
  Bots Sidebar. The sidebar heading can remain Bots.
- `bots` is another marketplace plugin's ID. Do not add a runtime alias or read
  its private directory/KV automatically. Our old local namespace was migrated
  explicitly with backups. Historical thread origin IDs remain unchanged; durable
  bindings identify our old conversations. New starts must use `bb.pluginId`.
- Keep native tool names, SQL table names, RPC names, and existing `bots:` client
  preference/composer-draft keys stable. They are not runtime plugin identities.

## Data and state contract

- A bot has its own ID/name/private state and many linked projects. Never infer identity,
  activity, visibility, or thread ownership from a linked project's ID.
- A work project may have exactly one owner, independently of its many members.
  Persist ownership in `bot_project_owners` with a unique project key. Owning
  implies membership; leaving releases ownership; releasing keeps membership.
  Never automatically promote an existing membership to ownership.
- Existing thread bindings win, then explicit server-issued bot-start tokens
  (harness switches use these), then a continuation of the same conversation: a
  fork (`sourceThreadId`) or a BB handoff. Only otherwise default NEW project
  threads to its owner. Never reassign old history or capture threads created
  before a claim. Explicit bot starts and new continuations join that bot to the
  work project without changing its owner. Personal/legacy-home projects cannot be
  owned. Unassigned conversations still belong in Chats. Preserve all main pointers.
- A child (`parentThreadId`) of a bot conversation, spawned by the bot or adopted
  later, is a subagent and never becomes the bot. It gets nothing from
  `bb.agents.configure` (no identity, memory, skills, tools or skill home), is never
  bound, never takes a project-owner default, and never joins the bot to a project.
  The test is `sourceThreadId`, not the absence of a parent: BB sets both on forks.
  The sidebar hides subagents and shows them as the bot's background threads (subtitle,
  avatar status, hover card, expanded list) until "Show in sidebar" (`subagent_visible`),
  which nests them under their parent as plain threads. They always sit in their parent
  conversation's project/machine group. Completion and auto-archive still treat them as
  part of the parent's subtree. `bb bots subagents` lists bindings old parent
  inheritance wrote; never remove them automatically.
- Preserve the first-turn dispatch binding before agent configuration; a
  fire-and-forget thread.created event alone is insufficient. Configuration
  lookups are read-only; they must not preempt an inherited binding + join.
- Legacy migration is snapshot-based and read-only for old projects. Keep old
  main pointers/history. Import v2 state from legacy homes once when available,
  preserving a cached fallback and warning if unavailable; never overwrite newer
  private state on a later retry.
- Bot state belongs to plugin storage, never a working repository. State writes
  use SQLite transactions and expected hashes/revisions. Markdown/JSON files are
  private exports, not a second write interface or runtime working directory.
- Editing a bot must not rename or relocate linked projects. Native tools act
  only on the current bot and should not expose storage paths to the agent.
- Shared Founder Brain state is private plugin SQLite state. `brain_rules` holds bounded single-line rules keyed by lane, `brain_bot_config` maps bots to injection/source lanes, and `brain_cursors` tracks scanned conversation segments. `bot_state.brain_status` is operational metadata only. Brain prompt text has its own 3500-character budget and is appended after the separate 4096-character SOUL/MEMORY/project instructions budget; never move Brain content into MEMORY.md or SOUL.md.
- `bot_update_state` is the durable-write tool: always require target + action.
  Identity/set requires a fresh revision. Memory is at most 3000 characters on every
  write; append/forget operates on exact single-line facts. Memory overwrite requires
  content + expectedSha256 from a fresh read, and never retries whole-document bytes
  against a newer hash. Overflow errors explain read/condense/overwrite. Preserve
  older oversized memories for reading and explicit compaction; settings set/unset only changes selected top-level keys;
  project join/leave/own/release changes membership/ownership atomically, never
  project files or historical conversation bindings. Reapply semantic edits on bounded CAS
  retries, never retry stale whole-file bytes. No shared-memory scope or routines.

## Behaviour every UI keeps

The old sidebar UX contract is retired; the layout, rows and menus follow
`.bb/AGENTS.md`. These behaviours are data or routing rules and still hold:

- A bot has one conversation, a chain of segments (`lib/segments.ts`, `SegmentRule`). Its
  top-level threads (not below another of its threads) created and bound before
  `segments_since` (`bot_state`, set once at the first start of BOT-17; `thread_bound_at`
  records each later binding) are all segments: existing history is kept whole, and an old
  chat moved to the bot later is not history. After it, only a harness switch out of a
  segment adds one (also when that segment is archived); a native BB or handoff-plugin continuation of a
  segment is recorded as a manual harness switch, and already-bound native handoffs are backfilled once.
  The bot's first thread is always one. Every other later top-level thread (owned-project default, a handoff
  of a non-segment side thread, bot picker, or a second handoff from an already-continued segment) is the
  bot's own thread, listed under it, with no history above it and no "Continued" marker. Segments sort by createdAt, then id, and are derived:
  nothing is moved, archived or rebound. The newest segment is the conversation: the row's
  click target, the protected main for completion, and the default `bb bots message`
  recipient. Earlier segments render in full above the first message BB shows of the
  newest one's first turn (`experimental_messageMetadata`, placement "above";
  `anchorMessageIds`), each followed by a divider; harness links label dividers. Earlier
  segments may be completed but are never auto-archived. `bb bots segments` is the
  migration listing; apart from the one-time native-handoff link backfill it is read-only, and the offline
  dry run (no `segments_since`) treats every root as history.
- A model or reasoning change in the same harness is in place (`threads.update`): no new
  thread, link or start token. BB's composer owns the service tier. A harness switch sends
  its handoff agent-only (no visible "Continue from" line). BB starts a turn with every
  spawn and has no context-only seed for a new thread (`agentContextSeed` is fork-only), so
  a manual switch asks for one plain reply without tools: its work summary would otherwise
  sit above the history. A failover retry resends the user's visible message instead.
- `bb bots message --thread` naming an earlier segment of the recipient delivers to its
  newest segment (`redirectedFrom` in the receipt); any other thread gets it as addressed.
  Native `bb thread tell` and the composer are BB's and send where they point.
- Before a new user turn on a bot's own thread, the dispatch hook compacts a cold, large
  context first (`lib/cold-compaction.ts`: over 120k tokens, and the provider's cache has
  expired per BB's `usage.compactionOfferAt`, else the last turn was over 1 h ago). The hook
  can only proceed, wait or reject, so it calls `threads.compact` and waits; BB's `/compact`
  turn passes the hook and the held turn goes once that finishes. The plugin's own sends
  (`bb bots message`) use `threads.send({ compactFirst: true })` instead, and send as is when BB
  refuses it (HTTP 409 for a harness without manual compaction). The hook cannot tell
  a core retry from a follow-up (both have no origin or sender), so a cold retry compacts
  too; BB may refuse to compact an errored thread, and the hook then fails open. It never
  waits longer than 10 minutes, and skips system turns, joins, subagents and unassigned chats.
- Completion lives in the plugin DB (`thread_completion`), never BB thread state.
  Live work, a pending question, queued input or attention newer than completedAt
  reopens a conversation. Completing covers the subtree; reopening affects one row;
  working rows cannot be completed. The viewed conversation stays visible with its
  ancestors. Auto-complete (default 72 h idle) and auto-archive (default off) run every
  15 minutes and never touch the main, pinned or busy conversations.
- The thread header and Info tab bot picker is the one place a conversation moves
  between bots (`conversation_set_bot`): its subtree moves with it, the target joins a
  work project as Member, main pointers stay. "No bot" writes `thread_detached`, which
  stops fork inheritance and subagent anchoring until an explicit assignment. Routing
  never steals.
- The Info tab bot prompt preview uses `thread_bot_prompt`, built by the same
  `botAgentConfiguration` as `bb.agents.configure`. Never fork a second formatter.
- A new top-level thread whose first message is BB's handoff (`Continue from
  @thread:<id>`) or a handoff plugin attachment joins the continued thread's bot, placed
  just before the continued root. When the continued thread is a conversation segment it becomes the
  next segment through a manual harness link; otherwise it stays the bot's own side thread. Never reassign
  on later mentions.
- Live workflow runs show as virtual child rows of the conversation that started them.
- Assigning a chat to a bot joins a valid work project as Member in the same write;
  never move its project, environment, history or main pointers. Personal chats need
  no membership.
- New conversations use ownership-aware defaults: an owned project first, else
  personal; membership alone never chooses. Worktree starts always seed a fresh managed
  worktree with an explicit hostId. Composer seeds are captured once and never
  reapplied over the user's choices.
- Editors save only on an explicit Save, atomically, with the original revision and
  per-file hashes; a conflict keeps every draft. Optional launchPreset metadata saves
  with the identity revision; omitted means keep, null means clear.
- Avatars: new drafts randomize once and use chromatic colours only. Sidebar
  expressions are a presentation layer: never saved, never a write RPC; reduced motion
  suppresses random bursts. Keep the Bloub-derived MIT attribution.
- Portaled menu and dialog content needs `usePortalScopeProps()` so scoped plugin CSS
  applies.

## Screenshot privacy

- Tracked screenshots must use synthetic bots, projects, machines, and conversations.
  Never capture live private sidebars, chat content, identity, memory, or host labels.
  Crop to the component being illustrated and verify every image before committing.
- Keep original private audit evidence outside the repository. Replacing a tracked
  screenshot does not remove its earlier versions from Git history; inspect history
  separately before public publication.

## Bot coordination

- Use the public mention-provider API for @ completion. Search all bots by name,
  role, or stable ID without project/visibility filtering; @bots is discovery.
  Bound results and resolve IDs against current metadata at send time. A mention
  is a reference only: never send, create a main, reassign, join/own projects, or
  disclose private SOUL/memory/settings as a side effect.

- Agent context states its relationship to the current project (owner/member/unjoined),
  naming the owner when present. Personal and legacy-home chats are explicit exceptions.
  Configuration stays read-only; project state reads refresh the relationship.
- `bb bots list` exposes paginated public metadata, never private bot documents.
  `bb bots message` uses native `threads.send` with `queue-if-active` and the invoking
  `senderThreadId`. Default to the bot's conversation (its newest segment); explicit reply threads must resolve
  to the recipient bot. Resolve sender identity from bindings and fork continuations, not project ownership; a subagent sends as itself, never as its bot.
  Never forge a sender, auto-create a conversation, or change permissions/bindings to send.
- Frame messages with a clean visible attribution and body; put asynchronous coordination context in an
  agent-only block. It must state that this is not user approval, include an exact sender-conversation reply
  command, and discourage acknowledgement-only loops.
  Test delivery with the SDK fake host; never send unsolicited live test messages.
