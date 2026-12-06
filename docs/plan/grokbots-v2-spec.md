# GrokBots v2 Master Spec (`bb-bots-sidebar`)

- **Repository:** `dhiyaancnirmal/bb-bots-sidebar` (baseline `main @ f232a7e`)
- **Target Platform:** BB `v0.51.0` · `@get-bb/plugin-sdk@0.6.216` (repo currently pins `0.6.157`; bump in Wave 1)
- **Audited References:**
  - **OpenMausBot** (`milind-soni/OpenMausBot` — docs & server/UI source audited on 2026-12-05)
  - **OpenBot** (`doji:~/Code/openbot-ref` — architecture docs, channel/routine/template specs & design tokens)
  - **Existing `bb-bots-sidebar`** (`server.ts`, `contract.ts`, `app.tsx`, `lib/*`, `components/*`, `spikes/BOT-37`)
  - **BB Stack** (`bb-plugin-unified-pool`, BB `v0.51.0` builtin `automations` plugin, `@get-bb/plugin-sdk@0.6.216` bundled `.d.ts`)
- **Status:** Proposed — ready for review & wave-by-wave PR execution

---

## 1. Vision & Composition Principles

Bring **GrokBot-like specialist agents** into BB ("GrokBots for Cursor"): persistent, opinionated specialist bots that live in your sidebar, switch harnesses seamlessly mid-conversation, collaborate in shared project/topic channels (`#grailstreet`, `#personal`), run quiet proactive routines with one-click pause controls, export/import as portable Markdown playbooks, and expose transparent memory, journal, and team work surfaces — **without duplicating a single primitive BB already owns.**

### Composes Natively with BB — Do NOT Duplicate

| Concern | Already Owned By | How `bb-bots-sidebar` v2 Composes With It |
|---|---|---|
| Machines & compute (`Macbook`, `doji`, `dahj`, `soji`) | BB Hosts + Environments (`bb.sdk.hosts`, `bb.sdk.environments`) | Bots carry default `hostId` and launch presets; never manage SSH/VMs or custom computer-use layers. |
| Desktop & browser automation | Cua Driver (`cua-driver`), OpenCode Browse, BB headless browser (`bb browser-automation`) | Zero browser/VM packaging in plugin; bots use installed skills and BB tools. |
| Connected apps / MCPs (Gmail, GitHub, Linear, Calendar, etc.) | **Executor** (`http://localhost:4789`, already wired into all 4 harnesses) | Playbooks declare app requirements by name; GitHub private-repo import reuses Executor's GitHub tool/token — zero custom OAuth or Composio relay. |
| Auth, API keys, quota failover | **`unified-pool`** (Claude Code, Codex, Devin, Antigravity) | Never set per-bot `CLAUDE_CONFIG_DIR` or `CODEX_HOME`. Respect `unified-pool` env contributions and `provider-retry` decisions. |
| Approvals & question cards | BB native interactions (`bb.sdk.threads.interactions`) | Never build custom approval modals or `ask_ui` widgets; let BB native interactions surface inline and route attention. |
| Remote access & mobile push | BB Connect + BB Push Notifications (`push-notifications` RPC `notifications.send`) | Use `bb.sdk.plugins.callRpc({ pluginId: "push-notifications", method: "notifications.send" })` only for non-quiet actionable events. |
| Scheduling engine & cron runtime | BB builtin **`automations`** plugin (`automations_*` RPCs) | Wire every bot routine and one-shot `check_back` onto BB `automations` — **never build a second cron scheduler**. |
| Prompt caching & cold restarts | `bb-plugin-prompt-cache` | Keep `bb.experimental_hooks.on("message.dispatch")` focused on message lanes and bot pause enforcement; never hold turns for cold caches. |
| Default model routing & review seats | `~/.agents/pstack-models.md` | Seed provider presets and Wave implementation routing directly from `pstack-models.md`. |

---

## 2. Three-Way Code Audit Summary

### What `bb-bots-sidebar` (`main @ f232a7e`) Already Built (Preserve & Build Upon)

Reading the live repo revealed several substantial systems already shipped on `main` that v2 must build on rather than rebuild:

1. **OpenBot visual foundation & Bloub avatars:** `openbot.css`, `openbot-forms.css`, `docs/plan/openbot-design.md`, `components/bot-icon.tsx`, `components/ob/sidebar.tsx` (grouped views, hover cards, FLIP animation, archived section).
2. **BOT-40 file-based memory backend (`lib/memory/`):** `MEMORY.md`, `memory/<topic>.md`, `memory/archive.md`, `memory/log/YYYY-MM-DD.md`, secret redaction (`lib/memory/redact.ts`), `memory_journal` SQLite table (migration #23) with `can_revert`, and all four agent tools (`memory_update`, `memory_read`, `memory_log`, `memory_search`). **Gap:** Zero frontend UI or RPCs expose topics, archive, logs, budget gauge, or journal undo — only a raw textarea for `MEMORY.md` in `components/bot-editor.tsx`.
3. **BOT-52 strict bot vs. subagent isolation (`server.ts:98-179`):** Only the bot's own conversation receives its `SOUL.md`, memory, and state tools; spawned subagents receive only `bot_read_skill` (and skill homes on Devin); project-default threads receive nothing.
4. **Dhiyaan's message lane (`lib/message-lanes-server.ts`):** `message.dispatch` hook + `threads.queuedMessages.reorder` / `setGroupBoundary` guarantees Dhiyaan's typed messages always jump ahead of bot-to-bot/agent chatter and group non-user messages cleanly.
5. **BOT-36 worker board (`worker_stages`) & BOT-48 raises (`bot_raises`):** SQLite-backed task stage tracking (`lib/worker-board-server.ts`) and green/red done/stuck escalation queue (`lib/raises-server.ts`) with Chief-of-Staff review tools (`bot_raise`, `bot_review_queue`).
6. **Dual harness-switching groundwork:**
   - **On `main`:** Segment-based cross-provider handoff (`switchHarness` in `server.ts:412-499`, `lib/handoff-packet.ts`, `lib/harness-failover.ts`, `lib/segments-server.ts`, `components/harness-switch.tsx`, `harness_switches` table). Same-provider model switches update in place via `bb.sdk.threads.update`.
   - **In `spikes/BOT-37/bb-plugin-bot37-switch/`:** A working proof-of-concept **composite ACP provider bridge** (`bb.providers.register` + `experimental_defineProviderBridge` wrapping `experimental_acpProviderBridge`) that drives Claude Code, Codex, and Devin under one BB provider (`<harness>::<model>`), keeping a **single BB thread** across harness switches and rendering OpenBot's inline `"Switched to Codex · GPT-6.2 Sol · 9:41 PM"` divider via `experimental_messageMetadata` + `extension.state`.

### High-Value Gems Discovered in OpenMausBot & OpenBot

| Gem | Source | Why It Matters for BB | Target Wave |
|---|---|---|---|
| **Provider Rail + Favorite Models + "Follow Bot Model"** | OpenMausBot (`src/components/ModelPickerFull.tsx`) | Fast icon-rail switching across Claude / Codex / Antigravity / Devin with status dots & search, replacing multi-click dropdowns. | Wave 1 |
| **Per-(Channel, Bot) Hidden Execution Threads + Parallel Independent Context Packets** | OpenBot (`docs/architecture/channels-and-messaging.md`) | Each bot in a channel keeps its own hidden BB thread (so channel work never corrupts its 1:1 thread); parallel responders don't see each other's in-flight replies so each gives an unbiased specialist view. | Wave 2 |
| **Fast Decision Auto-Router (0.6 threshold, 1.5s budget, fail-open)** | OpenMausBot (`docs/decision-model.md`, `server/decider/room-routing.ts`) | Routes unmentioned room messages in ~300ms for fractions of a cent; `<0.6` or any failure falls back cleanly to room lead; shows quiet *"Picked by … · 94%"* attribution. | Wave 2 |
| **Structured Quiet Routine Runs (`routine_no_update` + `[[no-update]]`)** | OpenBot (`docs/architecture/agents.md`) & OpenMausBot (`docs/proactive-routines.md`) | Models struggle to output bare sentinel tokens reliably; pairing a `routine_no_update` tool with `[[no-update]]`/`[SILENT]` keeps quiet ticks out of unread dots, sidebar previews, and push notifications. | Wave 3 |
| **One-Shot `check_back` Tool** | OpenMausBot (`docs/routine-schedules.md`) | Lets a bot self-schedule "check CI in 5m" or "chase PR Friday 9am" using BB's native one-shot `automations`, with a quiet inline `"Will check back Fri 9:00 · Cancel"` line. | Wave 3 |
| **Pause Bot / Department / All with Quiet Routine Skip** | OpenMausBot (`docs/pausing-bots.md`) | One kill-switch to stop active turns, pause automations, skip the bot in rooms (room continues with remaining bots), and refuse new sends without deleting anything. | Wave 3 |
| **BotMRR Markdown v2 + Script Secret Refusal** | OpenMausBot (`docs/team-sharing.md`, `shared/share-folder.ts`, `shared/package-format.ts`) | Human/AI-readable `bot.md` / `team.md` + YAML frontmatter + `skills/<name>/SKILL.md` + bounded `skillFiles`. Never rewrites a script to hide a secret — refuses/excludes the file instead. Routines arrive paused; skills arrive off. | Wave 4 |
| **Recent-Work Brief + Conversation-Scoped Memory (`memory/threads/<id>.md`)** | OpenMausBot (`docs/memory.md`) | 350-token summary of a bot's other recent 1:1/room activity so standups work without pasting transcripts; per-thread scratch memory for multi-client/multi-matter bots. | Wave 5 |
| **Contact-Style Context Menu + Failed-Turn Inline Model Switcher** | OpenMausBot (`src/components/SidebarBotMenu.tsx`, `FailedTurnFix.tsx`) | Pin, Mark read/unread, Pause, Duplicate, Export, Copy ID right on the bot row; one-click model switch right on a failed turn. | Wave 5 |

---

## 3. Verified BB Plugin SDK `0.6.216` Surface & Honest Constraints

Every SDK symbol below was verified directly against `@get-bb/plugin-sdk@0.6.216` (`bundled-types/bb-plugin-sdk.d.ts`, `bundled-types/bb-plugin-sdk-app.d.ts`) and BB `v0.51.0` runtime code on `doji`.

### Verified Available Surfaces

- **Backend (`BbPluginApi`):**
  - `bb.storage.database()`, `bb.storage.migrate(db, statements)` (currently 27 append-only migrations in `lib/bot-store.ts`), `bb.storage.kv`
  - `bb.settings.define(...)` (supports secret server-only settings for optional router keys)
  - `bb.rpc.register(contract, handlers)` + `defineRpcContract` + `experimental_PluginRpcRefusal`
  - `bb.realtime.publish(channel, payload)`
  - `bb.cli.register(...)`, `bb.http.route(...)`, `bb.http.experimental_websocket(...)`
  - `bb.agents.configure(fn)` (**synchronous**; 32,768-char dynamic instructions cap), `bb.agents.registerTool(...)`
  - `bb.providers.register(declaration)` + `experimental_defineProviderBridge` + `experimental_acpProviderBridge` (for `BOT-37` graduation)
  - `bb.events.on(...)`: `thread.created`, `thread.active`, `thread.idle`, `thread.failed`, `thread.archived`, `thread.unarchived`, `thread.deleted`, `turn.failed`, `interaction.pending`, `message.queued`, `message.dispatched`, `message.cancelled`, `experimental_thread.settled`, `experimental_thread.read`, `experimental_thread.events`
  - `bb.experimental_hooks.on("message.dispatch", ...)` + `bb.experimental_hooks.recheck("message.dispatch")` + `on("thread.delete_finalize", ...)`
  - `bb.sdk.threads`: `spawn` (supports `visibility: "hidden"` & `pluginMetadata`), `fork`, `send`, `update`, `stop`, `list`, `get`, `timeline`, `output`, `conversationOutline`, `defaultExecutionOptions`, `markRead`, `markUnread`, `pin`, `unpin`, `archive`, `unarchive`, `getPluginMetadata`, `updatePluginMetadata`, `queuedMessages.{list,reorder,setGroupBoundary,delete}`, `events.list`
  - `bb.sdk.plugins.callRpc({ pluginId, method, input, outputSchema, signal })`
  - `bb.sdk.files`: `read`, `write` (with `expectedSha256` CAS & `rootPath` confinement), `list`, `listPaths`, `mkdir`, `move`, `remove`, `createPreview`
  - `bb.sdk.skills`, `bb.sdk.projects`, `bb.sdk.hosts`, `bb.sdk.environments`, `bb.sdk.providers`
- **Frontend (`@get-bb/plugin-sdk/app`):**
  - `app.slots.experimental_threadList` (already owned by `BotsList`)
  - `app.slots.navPanel` (full-pane plugin view + optional custom sidebar, navigated via `useBbNavigate().toPluginPanel(path, { subPath })`) — **the exact verified surface for Wave 2 Channels/Rooms & Wave 5 Team Hub**
  - `app.slots.experimental_threadAction` (thread menu & header actions), `app.slots.experimental_threadHeaderRow`, `app.slots.experimental_threadHeaderTitle`, `app.slots.experimental_threadInfoRow`, `app.slots.experimental_threadInfoSection`, `app.slots.experimental_threadContextCardRow`, `app.slots.experimental_threadContextCardSection`, `app.slots.experimental_messageMetadata`, `app.slots.experimental_appOverlay`, `app.slots.experimental_tab`
  - Host components: `ThreadChat`, `Markdown`, `UrlLink`, `experimental_ProviderModelPicker`, `experimental_PermissionModePicker`, `experimental_NewThreadComposer`, `experimental_FileLink`, `experimental_FilePreview`, `experimental_SourceCode`, `experimental_Diff`, `experimental_ProviderIcon`, `experimental_Icon`, `experimental_InfoSection`, `experimental_DetailRow`, `experimental_InfoList`, `experimental_InfoListRow`, `experimental_ThreadContextCardRow`
  - Hooks: `useRpc`, `useSdk`, `useRealtime`, `useRealtimeConnectionState`, `useBbNavigate`, `useSettings`, `experimental_useSidebarThreads`, `experimental_useProviders`, `experimental_useThread`, `experimental_useThreadExtensionState`, `experimental_useConversationOutline`, `experimental_useAppPanel`

### Hard BB `v0.51.0` / SDK `0.6.216` Constraints & Clean Workarounds

| # | Verified Constraint | Impact | Clean Workaround in This Spec |
|---|---|---|---|
| **C1** | **`threads.update` cannot change `providerId`.** `updateThreadRequestSchema` only permits `model`, `reasoningLevel`, `sessionOptions`, `title`, `sectionId`, `parentThreadId`, `parentNotifications`, `visibility`. | Stock BB threads are pinned to their initial provider for life. | **Wave 1 Dual-Path:** Graduate `spikes/BOT-37` (`bots-switchable` composite ACP provider) for seamless single-thread switching; preserve linked-segment handoff (`harness_switches`) for threads created on stock native providers. |
| **C2** | **`unified-pool` contributes env by exact `providerId`.** `bb-plugin-unified-pool/src/server.ts` calls `bb.providers.experimental_contributeEnv` only for `"claude-code"`, `"codex"`, `"acp-devin"`, `"acp-antigravity"`. | A new provider ID (`bots-switchable`) will **not** receive `unified-pool` proxy URLs, machine tokens, or `devin-pool`/`agy-pool` launchers automatically. | **Wave 1 Companion Prereq:** Ship a tiny (~40-line) companion PR on `bb-plugin-unified-pool` registering `experimental_contributeEnv` for `"bots-switchable"` (or passing per-harness pooled env under prefixed vars consumed by the bridge per-child, stripped before reaching the agent). Until that PR lands, `bots-switchable` is opt-in per bot/thread and native-provider segment switching remains the zero-regression default. |
| **C3** | **Composite ACP bridge (`BOT-37`) drops native provider-only features.** Because `experimental_acpProviderBridge` normalizes to ACP, `bots-switchable` threads lose `supportsServiceTier`, `supportsManualCompaction`, `supportsNativeUserQuestion`, `fork`, and per-harness `bb/session-options`. | Users who need native Claude/Codex service tiers, native thread forks, or native AskUserQuestion on a thread may still prefer stock providers. | Support **both** seamlessly in Wave 1: bots can launch on `bots-switchable` (single-thread switching) OR on native `claude-code`/`codex`/`acp-antigravity`/`acp-devin` (in-place model switch + one-click provider-rail cross-harness segment handoff). |
| **C4** | **Builtin `automations` RPCs are NOT marked `discoverable`.** `bb plugin rpc list automations` returns empty, though `builtin-plugins/automations/dist/server.js` registers 10 RPCs (`automations_overview`, `automations_list`, `automations_get`, `automations_create`, `automations_update`, `automations_delete`, `automations_pause`, `automations_resume`, `automations_run`, `automations_runs`). | `bb.sdk.plugins.callRpc` can invoke them directly today, but because they are non-discoverable internal RPCs, a future BB upgrade could rename fields. | Wrap every call in `lib/automations-bridge.ts` with strict Zod validation, explicit version/availability detection (`bb.sdk.plugins.list`), and graceful read-only/CLI fallback guidance if `automations` is disabled or changes shape. |
| **C5** | **No generic `bb.sdk.ai.complete()` primitive.** `bb.experimental_aiServices` only lets plugins *register* title/commit/voice providers; plugins cannot call BB's own LLM directly. | Wave 2's `<1.5s` room auto-router cannot call an unconfigured built-in classifier. | Provide a clean pluggable decider in Wave 2 (`server/decider`): supports Cloudflare Workers AI (`@cf/cloudflare/clef-flash`), OpenRouter Decisions/Flash, TypeSafe Jev, or OpenAI-compatible custom endpoint via BB server-only secret settings (`bb.settings.define`), failing open to lead mode in `<=1.5s` when unconfigured or slow. |
| **C6** | **`bb.agents.configure` is synchronous and capped at 32,768 chars.** | Async DB/SDK reads cannot happen inside `configure`; oversized memory/context gets truncated. | Keep the existing pattern (`server.ts:104-174`): warm caches in `message.dispatch` hook / startup / realtime updates, and enforce deterministic per-section character budgets in `lib/bot-instructions.ts`. |
| **C7** | **No custom React select controls in thread header actions.** `experimental_threadAction` (`placement: "header"`) renders host buttons/menus only (`app.tsx:24`). | Provider rail popover cannot live directly inside a thread header action button. | Trigger the Provider Rail from `experimental_threadHeaderRow` (compact floating pill / rail trigger) or `experimental_appOverlay` (opened by header action & keyboard shortcut `⌘⇧M`), plus inline inside `navPanel` room views. |

---

## 4. Database & Live Data Safety Policy (Applies to All 5 Waves)

Dhiyaan's live Doji `data.db` and private `state/` folder hold real bots, memory, raises, and thread bindings.

1. **Append-only migrations:** `lib/bot-store.ts` currently has **27** entries in `bb.storage.migrate(db, [...])`. Every wave appends new statements strictly at index **#28+** using `CREATE TABLE IF NOT EXISTS` / `CREATE INDEX IF NOT EXISTS`. Existing indices `1..27` are **never** modified or reordered.
2. **Additive JSON metadata:** `metadataSchema` (`contract.ts`) keeps every new bot field `.optional()` with safe defaults on decode so existing rows in `bots.data` parse untouched and rollbacks never corrupt rows.
3. **Pre-deploy backup ritual:** Before merging/deploying any wave that adds migrations (Waves 1–5), the coordinator backs up both `data.db` (plus `-wal`/`-shm`) and the sibling `state/` folder per `AGENTS.md`.
4. **Zero secrets in `data.db` or `state/`:** Every user-provided router token or secret lives strictly in `bb.settings` (secret fields, server-side only). Every memory write, handoff packet, and playbook export passes `redactSecretsInText`.

---

## 5. Wave-by-Wave Implementation Spec

---

### Wave 1 — Mid-Conversation Harness & Model Switching

**Goal:** Graduate `spikes/BOT-37` into a production-grade switchable experience + OpenMausBot's **Provider Rail** + `~/.agents/pstack-models.md` defaults so switching between Claude Opus 5.5 (`medium`), Codex GPT-6.2 Sol (`high`), Antigravity Gemini 4 Neon (`high`), and Devin SWE-2.1 Medium mid-conversation feels effortless, calm, and unified.

#### 1.1 User Experience & Exact Interaction Flow
- **Quick-Switch Provider Rail (`components/provider-rail.tsx`):**
  - Accessible via a compact model/harness pill in `experimental_threadHeaderRow` (for bot conversations), the thread menu (`Switch harness…`), and keyboard shortcut `⌘⇧M` (rendered via `experimental_appOverlay`).
  - Left vertical icon rail (36px buttons, OpenMausBot `ModelEngineRail` pattern): **Claude Code**, **Codex**, **Antigravity**, **Devin** (with live availability dot from `experimental_useProviders()` and `unified-pool` health).
  - Right pane: search input (`experimental_searchPickerOptions`), pinned **pstack defaults** at top (`Claude Opus 5.5 · medium`, `GPT-6.2 Sol · high`, `Gemini 4 Neon · high`, `SWE-2.1 Medium`), full provider model list with reasoning effort pills (`low` / `medium` / `high` — capping out `max` unless explicitly toggled, respecting `pstack-models.md` hard caps), and a **"Use bot's default"** row (`FollowBotModelRow`).
  - **Same-harness change:** Updates `model` and `reasoningLevel` in place immediately (`bb.sdk.threads.update`) with zero new thread and zero interruption.
  - **Cross-harness change on a `bots-switchable` thread (Path A — Primary Seamless Path):**
    - User picks `<targetHarness>::<targetModel>` and sends their next message (or clicks **Switch now**).
    - The bridge spins up the target harness's ACP session in the same workspace, injects the redacted agent-only handoff transcript (`NOTE_MAX_CHARS = 16_000`), emits `extension.state` (`switches`), and keeps the user on the **exact same BB thread** with continuous scrollback.
    - Above the switching user message, `experimental_messageMetadata` (`placement: "above"`) renders OpenBot's centered muted divider (`max-w-[680px]`, 13/18px, `opacity: 0.55`):
      `Switched to Codex · GPT-6.2 Sol · 9:41 PM` (with small provider glyph).
  - **Cross-harness change on a stock native-provider thread (Path B — Compatibility & Full-Native Path):**
    - Keeps existing `switchHarness` (`server.ts:412-499`) with the new Provider Rail UI replacing the bare modal dropdown.
    - Preserves `harness_switches` link, automatic failover (`lib/harness-failover.ts`), and `Continued →` marker on older segments, plus adds an optional collapsible **"Show earlier messages"** drawer in `HarnessSwitchMarker` (`ThreadChat` `variant="timeline"` for the previous segment) for users who want inline scrollback on native-provider switches without cluttering the default clean view.
- **Failed-turn inline switch (OpenMausBot `FailedTurnFix`):** When a bot turn ends in `error` (quota/overload after `provider-retry` declines), `experimental_threadHeaderRow` surfaces a quiet one-line recovery bar with a direct **Switch harness** trigger pre-focused on the bot's configured `fallback` harness.
- **Bot defaults (`components/launch-preset-editor.tsx`):** Add a "Mode" selector in bot setup: **Switchable (single thread)** (default for new bots once `unified-pool` companion PR is installed) vs. **Native provider** (default fallback if `unified-pool` companion PR is not yet active). Seed default presets from `~/.agents/pstack-models.md` tuples.

#### 1.2 Backward-Compatible SQLite Schema & Migration Plan
- **Existing tables preserved:** `harness_switches` (migrations #10–14) stays untouched.
- **New migrations (appended at #28–29 in `lib/bot-store.ts`):**
  - `#28`: `CREATE TABLE IF NOT EXISTS switch_history (id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, bot_id TEXT, at INTEGER NOT NULL, client_request_id TEXT, from_harness TEXT NOT NULL, from_model TEXT NOT NULL, to_harness TEXT NOT NULL, to_model TEXT NOT NULL, reason TEXT NOT NULL DEFAULT 'manual', note_chars INTEGER NOT NULL DEFAULT 0)`
  - `#29`: `CREATE INDEX IF NOT EXISTS switch_history_by_thread ON switch_history(thread_id, at)`
- **`contract.ts` additions (additive, optional):**
  - `bots.data`: optional `favoriteModels?: string[]` (max 12) and `preferSwitchableProvider?: boolean` (defaults `false` for existing bots so live bots never silently change provider).
  - Bump `@get-bb/plugin-sdk` in `package.json` from `0.6.157` to `0.6.216`.

#### 1.3 Verified BB Plugin SDK `0.6.216` Surfaces & Gaps
- **Used:** `bb.providers.register`, `experimental_defineProviderBridge`, `experimental_acpProviderBridge`, `bb.sdk.threads.update`, `bb.sdk.threads.spawn`, `bb.sdk.providers.list`, `app.slots.experimental_messageMetadata`, `app.slots.experimental_threadHeaderRow`, `app.slots.experimental_appOverlay`, `experimental_useThreadExtensionState`, `experimental_useConversationOutline`, `experimental_useProviders`, `experimental_ProviderIcon`, `experimental_searchPickerOptions`.
- **Graduation fixes required over `spikes/BOT-37`:**
  1. **Add 4th harness (`antigravity`)** to `HARNESS_SPECS` (alongside `claude`, `codex`, `devin`) using the host's configured Antigravity ACP launcher.
  2. **Secret redaction in bridge handoff note:** Run `lib/memory/redact.ts` (`redactSecretsInText`) on `handoffNote()` in `host.ts` before forwarding prior transcript to a different vendor's harness.
  3. **Atomic state persistence:** Replace bare `writeFileSync` in `spikes/BOT-37/host.ts:68` with temp-file + atomic rename (`0600`) so a mid-write crash never truncates `threads.json`.
  4. **Isolate `process.stdout` framing:** Never monkey-patch `process.stdout.write` blindly if SDK `0.6.216` bridge transport adds framed writers; guard JSON parsing and preserve backpressure return values.
  5. **Deterministic `unified-pool` integration (C2):** Open a ~40-line companion PR in `bb-plugin-unified-pool` calling `bb.providers.experimental_contributeEnv("bots-switchable", ...)` with namespaced `BB_SWITCH_CLAUDE_*`, `BB_SWITCH_CODEX_*`, `BB_SWITCH_DEVIN_*`, `BB_SWITCH_ANTIGRAVITY_*` entries; the bridge maps only the active child's prefixed env into that child's `acpLaunchSpec.env` and strips the other three harnesses' vars so Claude never sees Codex's token and vice versa.

#### 1.4 Security & Safety Invariants
- **Never set `CLAUDE_CONFIG_DIR` or `CODEX_HOME`** on any child process (existing `npm run smoke:harnesses` must remain green and expand to cover `bots-switchable`).
- **Cross-vendor secret fence:** Every handoff note passed between harnesses is scrubbed via `redactSecretsInText`.
- **Per-harness env isolation:** Child ACP processes only receive their own harness's `unified-pool` proxy env, never sibling harnesses' tokens.
- **No model cap violations:** Default rail omits Claude Fable, GPT Astra, SWE-2 Flash, and `max` effort per `~/.agents/pstack-models.md` (users can still search/type them manually if needed).
- **Subagent isolation (BOT-52):** Switching harness on a bot's main conversation preserves `kind: "conversation"`; subagents never gain bot identity or state tools on switch.

#### 1.5 Ground-Truth Verification Plan & Dev-Instance Checklist
- **Unit/contract tests (`vitest`):**
  - `splitModel` / composite ID parsing across all 4 harnesses (`claude`, `codex`, `antigravity`, `devin`).
  - Bridge switch state machine: `turn/start` cross-harness switch, `thread/resume` after harness change while idle, failed target startup leaves previous harness intact, secret redaction in `handoffNote`.
  - Migration test: load anonymized snapshot of live `data.db` (27 migrations), run #28–29, verify all existing bots/bindings/switches intact.
  - `npm run smoke:harnesses` passes.
- **Dev-instance ground-truth verification (synthetic bots only, NEVER live server):**
  1. Start dev BB `v0.51.0` instance with `unified-pool` + `bb-bots-sidebar` Wave 1 build.
  2. Start a conversation on `Claude Opus 5.5 · medium`, send turn 1.
  3. Open Provider Rail (`⌘⇧M`), switch to `Codex · GPT-6.2 Sol · high`, send turn 2 — verify same thread ID, unified scrollback, inline centered `"Switched to Codex · GPT-6.2 Sol · …"` divider, and Codex recalls turn 1 context.
  4. Switch to `Antigravity · Gemini 4 Neon · high` and `Devin · SWE-2.1 Medium` — verify both respond and divider renders cleanly in dark + light themes at desktop & narrow widths.
  5. Test native-provider thread same-harness model change (in-place) and cross-harness segment handoff (`Continued →` + optional earlier-messages toggle).
  6. Open every screenshot visually before committing.

#### 1.6 Implementation Routing (`~/.agents/pstack-models.md`)
- **Implementation (bridge, backend RPCs, Provider Rail UI, CSS):** `claude-code:claude-opus-5-5:medium`
- **Adversarial review (especially bridge stdio framing, env isolation, race conditions):** `codex:gpt-6.2-sol:high`
- **Visual QA & orchestration (dark/light rail screenshots, divider alignment, dev-instance verification):** `acp-antigravity:gemini-4-neon:high`

---

### Wave 2 — Multi-Bot Channels / Rooms & Auto-Routing

**Goal:** Bring OpenMausBot + OpenBot group channels (`#grailstreet`, `#personal`, `#engineering`) into BB: one shared transcript, room instructions/bulletin, working folder/project environment, bot roster, `@bot` / `@everyone` mention routing, and a `<1.5s` fail-open fast auto-router with lead fallback.

#### 2.1 User Experience & Exact Interaction Flow
- **Sidebar integration (`components/ob/sidebar.tsx`):**
  - A dedicated **Channels** group (`#grailstreet`, `#personal`, …) rendered cleanly inside `BotsList` (collapsible, with `+ New channel` action, unread dot, active-speaker indicator, and right-click context menu: Open, Room settings, Mark read, Archive/Delete).
  - Clicking a channel navigates via `useBbNavigate().toPluginPanel("channels", { subPath: channel.id })`.
- **Channel View (`app.slots.navPanel`, path `"channels"`):**
  - **Header:** `#channel-name`, member avatar stack (clicking opens right-hand **Room Settings** drawer: purpose/bulletin, linked BB project/environment, member roster add/remove, responder mode, lead selector).
  - **Responder Modes (matching OpenMausBot `checkedGroupResponder`):**
    1. **Auto** (default when decider is configured): fast classifier picks 1 specialist (`p >= 0.6`), `__everyone__` (`p >= 0.6`), or falls back to the room's **Lead** bot.
    2. **Lead** (`member`): designated lead bot answers unmentioned messages.
    3. **Everyone** (`everyone`): every non-paused member answers in parallel.
    4. **Mentions only** (`mentions`): bots answer only when explicitly `@mentioned` (or `@everyone`).
  - **Transcript & Composer:**
    - Canonical room timeline rendered with BB's host `Markdown` component so typography, code blocks, and links match BB chat 1:1. Each bot message shows its Bloub avatar, speaker name (in bot identity color, 13px/600), timestamp, and — when chosen by the auto-router — a subtle muted caption: *Picked by Clef · 94%* (or *Fallback to Lead*).
    - Composer supports `@bot` and `@everyone` autocomplete, file/image attachments (`bb.sdk.projects.attachments.upload`), and reply-to-message targeting (replying to a specific bot routes directly to that bot without invoking the router).
    - **Live activity:** Streaming/working indicator per active speaking bot (`"Scout is working…"`), plus a one-click **Stop** button that stops all active room turns (`bb.sdk.threads.stop`).
    - **Deep-inspect escape hatch:** Clicking a bot reply's subtle "Open execution" action opens that bot's underlying hidden BB thread (`navigate.toThread(execThreadId, { split: true })`) to inspect full tool calls, diffs, or pending approvals.
- **How Bots Execute Room Turns (OpenBot Hidden Execution-Thread Model):**
  - Each `(channelId, botId)` pair has its own dedicated **hidden BB thread** (`visibility: "hidden"`, `origin: "plugin"`, `pluginMetadata: { kind: "channel-exec", channelId, botId }`) bound to the channel's BB project/environment (or personal project for projectless channels).
  - A bot's 1:1 main conversation is **never** polluted by channel traffic.
  - When a user sends a message in `#channel`:
    1. Message is persisted immediately to `channel_messages` and broadcast over `bb.realtime.publish("channel-changed", ...)` — send returns immediately.
    2. **Deterministic routing runs first (0ms, no LLM):** explicit `@mentions` → `@everyone` → reply-to-bot → single non-paused member → responder mode (`lead` / `everyone` / `mentions`).
    3. Only when mode is `auto` and no deterministic rule matched does `decideRoomResponder` run with a hard **1,500ms** abort timeout.
    4. **Parallel independent packets (OpenBot invariant):** When multiple bots are selected for the same user message, each receives a bounded self-contained context packet (room name, bulletin, active roster, last `6,000` chars of prior transcript + versioned older summary, current message) **without** seeing sibling bots' in-flight replies to the same message, preventing groupthink.
    5. When a bot's hidden turn finishes (`experimental_thread.settled`), its final assistant text is appended to `channel_messages`, broadcast via realtime, and mirrored to the channel's read/unread state.
  - **Room Agent Tools (only injected into `kind: "channel-exec"` threads):**
    - `room_history({ beforeSeq?, limit? })`: paginate older room messages.
    - `room_assign({ botName, prompt })`: hand off a sub-part to another member bot in the same room (bounded depth max 2 to prevent infinite bot ping-pong loops; skipped with a clear error if target bot is paused).

#### 2.2 Backward-Compatible SQLite Schema & Migration Plan
Appended at **#30–34** in `lib/bot-store.ts`:
- `#30`: `CREATE TABLE IF NOT EXISTS channels (id TEXT PRIMARY KEY, name TEXT NOT NULL, slug TEXT NOT NULL UNIQUE, bulletin TEXT NOT NULL DEFAULT '', project_id TEXT NOT NULL, environment_id TEXT, host_id TEXT, responder_mode TEXT NOT NULL DEFAULT 'lead' CHECK (responder_mode IN ('auto','lead','everyone','mentions')), lead_bot_id TEXT, archived_at INTEGER, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)`
- `#31`: `CREATE TABLE IF NOT EXISTS channel_members (channel_id TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE, bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE, added_at INTEGER NOT NULL, PRIMARY KEY (channel_id, bot_id))`
- `#32`: `CREATE TABLE IF NOT EXISTS channel_exec_threads (channel_id TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE, bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE, thread_id TEXT NOT NULL UNIQUE, last_delivered_seq INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL, PRIMARY KEY (channel_id, bot_id))`
- `#33`: `CREATE TABLE IF NOT EXISTS channel_messages (id TEXT PRIMARY KEY, channel_id TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE, seq INTEGER NOT NULL, author_kind TEXT NOT NULL CHECK (author_kind IN ('user','bot','system')), author_bot_id TEXT, reply_to_id TEXT, source_thread_id TEXT, text TEXT NOT NULL, routing_json TEXT, created_at INTEGER NOT NULL, UNIQUE (channel_id, seq))`
- `#34`: `CREATE TABLE IF NOT EXISTS channel_reads (channel_id TEXT PRIMARY KEY REFERENCES channels(id) ON DELETE CASCADE, last_read_seq INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL)`
- `#35`: `CREATE TABLE IF NOT EXISTS decider_log (id TEXT PRIMARY KEY, at INTEGER NOT NULL, seam TEXT NOT NULL, provider TEXT NOT NULL, model TEXT, ok INTEGER NOT NULL, choice TEXT, p_top REAL, latency_ms INTEGER NOT NULL, reason TEXT, state_hash TEXT NOT NULL)` (holds zero message text, zero bot descriptions, zero keys — matches OpenMausBot privacy rule; pruned to 180 days / 10,000 rows).

#### 2.3 Verified BB Plugin SDK `0.6.216` Surfaces & Gaps
- **Used:** `app.slots.navPanel` (path `"channels"`), `useBbNavigate().toPluginPanel`, `Markdown`, `experimental_FileLink`, `bb.sdk.threads.spawn({ visibility: "hidden", pluginMetadata })`, `bb.sdk.threads.send`, `bb.sdk.threads.stop`, `bb.sdk.threads.output`, `bb.events.on("experimental_thread.settled")`, `bb.events.on("interaction.pending")` (surface pending tool approvals from hidden room threads directly as a banner with an "Approve / Answer" button opening the execution thread!), `bb.settings.define` (secret settings for optional decider provider/token), `bb.realtime.publish`.
- **Gap & Workaround (C5):** BB has no built-in `bb.sdk.ai.complete()`. Solution: implement `lib/decider/` modeled directly on OpenMausBot's `server/decider/` supporting:
  1. **Cloudflare Workers AI** (`@cf/cloudflare/clef-flash` — free 10k Neurons/day; `workersAiAccountId` + secret `workersAiToken`)
  2. **OpenRouter** (`typesafe/jev-1.13` Decisions API or `google/gemini-2.5-flash` strict JSON schema; secret `openrouterKey`)
  3. **Custom OpenAI-compatible / System One endpoint** (`customBaseUrl` https-or-loopback only + `customModel` + secret `customKey`)
  - **Fail-open guarantee:** When unconfigured, slow (`>1,500ms`), low confidence (`pTop < 0.6`), or errored, silently falls back to `lead_bot_id` (or first active member) without delaying message delivery.

#### 2.4 Security & Safety Invariants
- **Dhiyaan's message lane always wins:** A new user message in a channel immediately preempts pending bot-to-bot `room_assign` handoffs; `room_assign` is capped at depth 2 and cannot trigger `@everyone`.
- **Subagents never become bots:** `channel_exec_threads` threads are explicitly tagged `kind: "channel-exec"` in `roles` (a third role alongside `"conversation"` and `"agent"`): they receive the bot's `SOUL.md`, read-only memory snapshot, and `room_*` tools — **not** `bot_update_state` (identity/project mutations stay in 1:1) and any subagent spawned *under* a channel execution thread reverts strictly to `kind: "agent"` (skills only).
- **Zero secret leakage to decider:** Decider requests strip secrets via `redactSecretsInText` before sending room state externally; `decider_log` stores only a 16-char SHA-256 `state_hash`, never raw text.
- **Hidden execution thread cleanup:** Archiving/deleting a channel stops and archives all of its `channel_exec_threads` in a `finally`-safe sweep so hidden agent runtimes never linger.
- **SSRF guard on custom decider URL:** Only `https://` or loopback `http://127.0.0.1` / `http://localhost` accepted.

#### 2.5 Ground-Truth Verification Plan & Dev-Instance Checklist
- **Unit/contract tests (`vitest`):**
  - Routing precedence matrix: `@bot` > `@everyone` > reply-to-bot > single member > responder mode (`auto`/`lead`/`everyone`/`mentions`).
  - Decider fail-open tests: timeout (`>1500ms`), HTTP 429/500, invalid JSON, unknown bot ID, `pTop = 0.59` → all deterministically fall back to lead; `pTop = 0.60` → routes to specialist; `__everyone__` at `0.85` → routes to all non-paused members.
  - Parallel packet isolation test: two bots selected for one prompt neither see each other's in-flight output; subsequent follow-up includes both completed replies.
  - Bot ping-pong loop cap: `room_assign` depth 3 refused.
  - Hidden thread cleanup on channel archive/delete.
- **Dev-instance ground-truth verification:**
  1. Create `#dev-room` with 3 synthetic specialist bots (e.g., Frontend, Backend, Ops) in a dev project workspace.
  2. Test `@Backend` mention → only Backend responds, Frontend/Ops stay idle, Backend's 1:1 thread stays untouched.
  3. Test `@everyone` → all 3 respond in parallel with independent answers; UI renders all 3 avatars/names cleanly.
  4. Test **Auto** mode with a configured test decider (or local mock endpoint) → verify ~300ms routing + *Picked by … · XX%* caption + fallback when mock delays >1.5s.
  5. Trigger a tool approval inside a hidden room turn → verify the channel shows an inline "Waiting for approval" banner that opens the execution thread cleanly.

#### 2.6 Implementation Routing (`~/.agents/pstack-models.md`)
- **Implementation (channel store, orchestrator, decider, navPanel UI, sidebar section):** `claude-code:claude-opus-5-5:medium`
- **Adversarial review (race conditions in concurrent room turns, loop prevention, hidden thread leaks, SSRF):** `codex:gpt-6.2-sol:high`
- **Visual QA & E2E verification:** `acp-antigravity:gemini-4-neon:high`

---

### Wave 3 — Proactive Routines & Pause Controls

**Goal:** Give every bot (and channel) scheduled routines and self-scheduled `check_back` follow-ups powered **100% by BB's native `automations` plugin**, paired with quiet/unread hygiene and one-click **Pause Bot / Pause Section / Pause All / Pause Routines** controls.

#### 3.1 User Experience & Exact Interaction Flow
- **Per-Bot Routines Tab (`components/bot-editor.tsx` → new `Routines` tab, plus sidebar quick action):**
  - Lists all BB automations owned by this bot, showing: name, human-readable cadence + timezone + next 3 scheduled run times (using existing `cron-parser` dependency already in `package.json`!), mode (`Agent` or `Script`), target (`Bot's main chat` / `Fresh run thread` / `Channel #name`), `Quiet when nothing new` toggle, last run status (`Checked 12m ago · nothing new` vs. `Reported 2h ago` vs. `Failed`), **Run now**, **Pause/Resume** switch, **Edit**, **Delete**, and **Run history** drawer.
  - **Create / Edit Routine:** Uses BB's host `experimental_ProviderModelPicker` & `experimental_PermissionModePicker` (defaulting to the bot's preset) + cadence presets (Daily, Weekdays, Weekly, Monthly + Last day, Interval, Custom 5-field cron, One-shot) + IANA timezone (defaulting to browser zone). Creating/updating/pausing/resuming/deleting calls BB's builtin `automations` plugin directly via `lib/automations-bridge.ts`, so every routine also appears natively in BB's Automations panel!
- **Quiet / Unread Hygiene (OpenBot + OpenMausBot hybrid):**
  - Every bot routine prompt created with `quietWhenNothingNew: true` (default **on**) receives an agent-only suffix instructing the bot to call `routine_no_update({ reason })` (or reply with exact `[[no-update]]` / `[SILENT]`) when there is nothing actionable.
  - When a routine run settles (`experimental_thread.settled`):
    - **If quiet** (`routine_no_update` called with no generated files/questions, OR final assistant text trims to `[[no-update]]` / `[SILENT]` / `{"quiet": true}`):
      - Recorded in `bot_routine_runs` as `quiet = 1`.
      - Calls `bb.sdk.threads.markRead({ threadId })` immediately so the thread **never** lights up an unread dot or steals the bot's sidebar preview.
      - Sends **zero** BB Push Notifications.
      - Updates routine subtitle to `"Checked <time> · nothing new"`.
    - **If actionable (non-quiet) or failed:**
      - Keeps thread unread (and for fresh-thread routines, optionally posts a 1-line summary pointer or opens cleanly from the routine row).
      - Sends one BB Push Notification via `push-notifications` RPC `notifications.send` (throttled to 1 per failure streak on consecutive errors).
      - Manual **Run now** (test runs) are **never** suppressed as quiet so Dhiyaan always gets immediate feedback.
- **One-Shot `check_back` Tool (OpenMausBot `docs/routine-schedules.md`):**
  - Exposed to 1:1 bot conversations (`kind === "conversation"`): `check_back({ when, note, condition? })` (supports relative `"in 15m"`, `"in 2h"`, or ISO-8601 timestamp; validated 1 minute to 90 days ahead; capped at 10 pending per thread and 50 per bot).
  - Creates a native BB **one-shot automation** (`triggerType: "once"`, `targetThreadId: ctx.threadId`) through `lib/automations-bridge.ts` and records it in `bot_check_backs`.
  - Renders a quiet inline metadata line under the bot's message (`experimental_messageMetadata`): `Will check back Fri 9:00 · Cancel` → turns into `Checked back Fri 9:00` on completion.
  - Refused cleanly if called from a room, subagent, or another routine run (prevents runaway self-spawning loops).
- **One-Click Pause Controls (OpenMausBot `docs/pausing-bots.md`):**
  - **Pause Bot / Resume Bot:** In bot sidebar context menu + bot editor header.
  - **Pause Routines / Resume Routines:** Per-bot quick toggle to pause *only* the bot's scheduled automations while keeping interactive chat open.
  - **Pause Section / Resume Section:** In section header context menu (pauses every bot in that section; moving a bot into a paused section inherits the pause).
  - **Pause Every Bot / Resume Every Bot:** Under `More` in any bot menu (global emergency stop; resuming all preserves individually paused bots/sections).
  - **Immediate effects of pausing a bot:**
    1. Stops every currently active thread of that bot (`bb.sdk.threads.stop`) including its active channel execution threads.
    2. Pauses all enabled BB automations owned by that bot (`automations_pause`), recording `paused_by_hold = 1` in `bot_routines` so **Resume** re-enables *only* the routines that were active before the hold (never turning on routines the user had manually paused!).
    3. `bb.experimental_hooks.on("message.dispatch")` returns `{ action: "reject", message: "<Bot> is paused. Resume it from the sidebar to send messages." }` for any send to that bot's threads (including CLI `bb bots message`, other bots, and stray triggers).
    4. Wave 2 rooms silently skip paused bots and proceed with remaining active members.
    5. Sidebar row shows a calm muted `Paused` badge/subtitle (and Bloub avatar switches to sleeping expression!).

#### 3.2 Backward-Compatible SQLite Schema & Migration Plan
Appended at **#36–39** in `lib/bot-store.ts`:
- `#36`: `CREATE TABLE IF NOT EXISTS bot_routines (automation_id TEXT PRIMARY KEY, bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE, project_id TEXT NOT NULL, channel_id TEXT, quiet_enabled INTEGER NOT NULL DEFAULT 1, paused_by_hold INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)`
- `#37`: `CREATE TABLE IF NOT EXISTS bot_routine_runs (run_key TEXT PRIMARY KEY, automation_id TEXT NOT NULL REFERENCES bot_routines(automation_id) ON DELETE CASCADE, bot_id TEXT NOT NULL, thread_id TEXT, quiet INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL, summary TEXT, finished_at INTEGER NOT NULL)`
- `#38`: `CREATE TABLE IF NOT EXISTS bot_check_backs (id TEXT PRIMARY KEY, automation_id TEXT NOT NULL UNIQUE, bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE, thread_id TEXT NOT NULL, project_id TEXT NOT NULL, message_id TEXT, due_at INTEGER NOT NULL, note TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','done','cancelled','failed')), created_at INTEGER NOT NULL)`
- `#39`: `CREATE TABLE IF NOT EXISTS pause_holds (kind TEXT NOT NULL CHECK (kind IN ('bot','section','all')), target_id TEXT NOT NULL, paused_at INTEGER NOT NULL, reason TEXT, PRIMARY KEY (kind, target_id))`
- **Bot deletion cascade:** Updating `store.deleteBot(id)` deletes linked BB automations via `automations_delete` (best-effort) so deleting a bot never leaves orphaned schedules firing in BB.

#### 3.3 Verified BB Plugin SDK `0.6.216` Surfaces & Gaps
- **Used:**
  - `bb.sdk.plugins.callRpc` → builtin `automations` plugin methods verified in BB `0.51.0`: `automations_list`, `automations_get`, `automations_create`, `automations_update`, `automations_delete`, `automations_pause`, `automations_resume`, `automations_run`, `automations_runs`
  - `bb.sdk.plugins.callRpc` → builtin `push-notifications` method `notifications.send` (verified discoverable!)
  - `bb.experimental_hooks.on("message.dispatch")` (pause enforcement gate)
  - `bb.events.on("experimental_thread.settled")` (quiet-run detection + `bot_check_backs` completion)
  - `bb.sdk.threads.stop`, `bb.sdk.threads.markRead`, `bb.agents.registerTool` (`routine_no_update`, `check_back`)
  - Frontend: `experimental_ProviderModelPicker`, `experimental_PermissionModePicker`, `experimental_messageMetadata`
- **Gap & Workaround (C4):** Because `automations` RPCs are non-discoverable, `lib/automations-bridge.ts` validates all inputs/outputs with strict Zod schemas matching BB `0.51.0` (`co`, `lo`, `Pe`, `uo`, `mo`, `fo` verified from `builtin-plugins/automations/dist/server.js`), checks `bb.sdk.plugins.list()` to confirm `automations` is enabled/running, and surfaces a clear banner if `automations` is disabled. Note also: `server.ts:557` (`if (thread.originPluginId === "automations") return null`) is refined to check `bot_routines` / `bot_check_backs` first so bot-owned routine threads bind cleanly to their owning bot with routine-scoped tools, while ordinary user automations remain unbound!

#### 3.4 Security & Safety Invariants
- **No recursive routine creation:** `check_back` refuses calls from routine runs, rooms, and subagents; BB's own `automations` plugin additionally forbids automation-created threads from creating automations.
- **Zero duplicate scheduler:** `bb-bots-sidebar` registers **zero** new `bb.background.schedule` cron loops for routines — BB `automations`'s `automation-sweep` service is the sole scheduling authority.
- **Pause is hard-enforced server-side:** Even if a client is stale or another bot calls `bb bots message <paused-bot>`, `message.dispatch` rejects it (`409 dispatch_rejected` / clear CLI error) and `room` orchestration skips it.
- **Dhiyaan's message lane always wins:** Routine re-prompts on a bot's main thread arrive with `originPluginId === "automations"` (non-user lane), so `lib/message-lanes-server.ts` automatically keeps Dhiyaan's typed messages ahead of queued routine ticks.

#### 3.5 Ground-Truth Verification Plan & Dev-Instance Checklist
- **Unit/contract tests (`vitest`):**
  - `automations-bridge` contract tests against fake host RPC handler matching BB `0.51.0` schemas.
  - Quiet detection tests: `routine_no_update` tool call (with/without generated file), bare `[[no-update]]`, `[SILENT]`, `{"quiet":true}`, mixed prose containing `[[no-update]]` (must NOT be quiet!), and manual Run-now (never quiet).
  - Pause hierarchy tests: pausing bot stops active turns & pauses only enabled routines; resuming restores only `paused_by_hold = 1` routines; pausing section holds newly moved-in bots; resuming "all" leaves individually paused bots paused.
  - `check_back` bounds: `<1m` refused, `>90d` refused, 11th per thread refused, refused inside routine/room/subagent.
- **Dev-instance ground-truth verification:**
  1. Create a real bot routine via the bot's `Routines` tab on dev BB → verify it appears identically in `bb automation list --project <id> --json` and BB's native Automations panel.
  2. Trigger a quiet run (`routine_no_update`) → verify zero unread dot, zero push notification, sidebar subtitle unchanged, run log shows `Checked · nothing new`.
  3. Trigger a non-quiet run → verify unread dot appears and push notification fires.
  4. Ask bot in 1:1 chat to check back in 2 minutes → verify inline `"Will check back … · Cancel"` line, verify real BB one-shot automation fires at +2m, verify status updates to `"Checked back …"`.
  5. Click **Pause bot** while a turn is actively running → verify turn stops immediately, linked BB automation becomes paused, sending a message returns the paused refusal, and **Resume bot** re-enables the automation cleanly.

#### 3.6 Implementation Routing (`~/.agents/pstack-models.md`)
- **Implementation (`automations-bridge`, quiet-run handler, `check_back`, pause holds, Routines UI):** `claude-code:claude-opus-5-5:medium`
- **Adversarial review (pause/resume state restoration, race between `automations` fire and pause hold, runaway `check_back` prevention):** `codex:gpt-6.2-sol:high`
- **Visual QA & live dev-instance sweep:** `acp-antigravity:gemini-4-neon:high`

---

### Wave 4 — Portable Team & Bot Playbooks (Import/Export `.md` + YAML)

**Goal:** Enable sharing, versioning, and importing individual specialist bots or whole departments/teams in a clean, secret-free **BotMRR Markdown v2** (`.md` + YAML frontmatter) format compatible with OpenMausBot (`milind-soni/openmausbot-teams`).

#### 4.1 User Experience & Exact Interaction Flow
- **Portable Format (100% compatible with OpenMausBot BotMRR v2):**
  ```text
  <slug>/
    bot.md  (or team.md)         YAML frontmatter (botmrr: 2) + readable Markdown body
    skills/<name>/SKILL.md       Each enabled skill as standard Agent Skills Markdown
    skills/<name>/<relpath>      Optional bounded supporting text files listed in frontmatter skillFiles
    avatars/<key>.webp           Optional custom image <= 64 KB (or Bloub appearance fields in frontmatter)
  ```
  - Also supports single-file `.md` (inline `bot.md` / `team.md` without companion folder), legacy `botmrr.md` (v1), and `*.openmaus.json` / `team.mausteam.json` on import.
  - **Frontmatter fields mapped cleanly between OpenMausBot ↔ BB:**
    - `botmrr: 2`, `id`, `release`, `name`, `tagline`, `summary`, `category`, `author`
    - `agents[]`: `{ key, name, title (→ role), soul (→ SOUL.md), appearance (color/shape/expression/motion), skills[], skillFiles? }`
    - `rooms[]` (Wave 2 channels): `{ key, name, members[], bulletin, defaultResponder }` (unknown responder kinds degrade gracefully to lead, matching OpenMausBot `knownRoomResponder`)
    - `routines[]` (Wave 3 automations): `{ key, agent, name, prompt, schedule (cron+tz / daily / interval / once), quietWhenNothingNew }`
    - `requirements`: `{ apps[] (Executor tool hints, informational), capabilities[] }`
  - **Never carried in exports or accepted as trusted on import:** chat transcripts, `MEMORY.md` / topics / logs, API keys/tokens/passwords, model/provider/machine/approval locks, local filesystem paths, or active/enabled routine flags.
- **Export Flow (Bot or Department/Section):**
  - Entry points: Bot context menu → **Export playbook…**; Section header menu → **Export department…**; CLI `bb bots export <bot-id|section-id> --out <dir|file>`.
  - Server builds the BotMRR v2 bundle, runs `redactSecretsInText` + PII scrubber (replaces home paths, emails, phone numbers, personal names with placeholders and reports exact counts), validates skill supporting files (text-only, <=30/skill, <=128 KB each, <=512 KB/skill, <=6 dirs deep; skips `.env`, `*.pem`, `*.key`, `node_modules`, `__pycache__`, binaries, and **excludes** any script containing a secret pattern instead of mangling its code!).
  - Shows a concise **Export Summary Card** listing included bots/skills/rooms/routines, any **Redacted / Left out** items, and two actions: **Download `.zip` / `.md`** or **Save folder on host…** (via `bb.sdk.files.write` with path picker).
- **Import Flow (Local File/Folder OR GitHub URL):**
  - Entry points: Sidebar `+` menu → **Import playbook…**; CLI `bb bots import <path-or-github-url> [--dry-run]`.
  - Accepts:
    1. Drag-and-drop / file picker (`.md`, `.zip`, or folder upload via `<input webkitdirectory>`).
    2. GitHub URL (`https://github.com/<owner>/<repo>/tree/<ref>/<path>`, `blob/<ref>/<path>/bot.md`, or repo root): server fetches via GitHub public REST/raw API with hard size/file caps (`<=4 MB` total, `<=300` files, `<=1 MB` manifest, only paths named in frontmatter!). If 404 on public GitHub, offers private-repo read through **Executor's** GitHub tool/token if configured (never asking for a separate GitHub OAuth flow).
  - **Mandatory Preview & Review Modal (never auto-installs without confirmation):**
    - Shows template metadata (name, author, tagline, source URL/file).
    - Lists every bot (with editable name collision suffix if a bot with that name already exists, target `hostId` selector, and SOUL preview).
    - Lists every skill with individual checkboxes — **all imported skills arrive unchecked/disabled by default** so untrusted prompt text never activates silently; user explicitly checks the skills to install (installed into BB's skill library or bot-scoped skills via `bb.sdk.skills`).
    - Lists every channel/room and every routine with a clear pill: **`Arrives paused`** (enforced server-side: `enabled: false` on `automations_create`).
    - Lists `requirements.apps` as informational hints ("Requires GitHub & Gmail in Executor").
    - Clicking **Import** executes atomically: creates section (for team imports), bots, skills (disabled/selected), channels, and paused routines, stamping `installed_playbooks` provenance. On mid-import failure, rolls back partially created bots/channels/routines cleanly.

#### 4.2 Backward-Compatible SQLite Schema & Migration Plan
Appended at **#40** in `lib/bot-store.ts`:
- `#40`: `CREATE TABLE IF NOT EXISTS playbook_installs (id TEXT PRIMARY KEY, source_kind TEXT NOT NULL CHECK (source_kind IN ('file','folder','github')), source_ref TEXT NOT NULL, package_id TEXT NOT NULL, release TEXT NOT NULL, sha256 TEXT NOT NULL, scope TEXT NOT NULL CHECK (scope IN ('bot','department')), created_bot_ids TEXT NOT NULL, created_channel_ids TEXT NOT NULL, created_automation_ids TEXT NOT NULL, installed_at INTEGER NOT NULL)`
- **`contract.ts` additions (additive, optional):**
  - `bots.data`: optional `installedFrom?: { installId: string; packageId: string; release: string; sourceRef: string }`.

#### 4.3 Verified BB Plugin SDK `0.6.216` Surfaces & Gaps
- **Used:** `bb.rpc.register` (`playbook_export`, `playbook_preview`, `playbook_import`), `bb.http.route` (for binary `.zip` download & multipart upload if >RPC JSON ergonomics), `bb.sdk.files.{read,write,listPaths,mkdir}`, `bb.sdk.skills.{list,update}`, `bb.cli.register` (`bb bots export`, `bb bots import`), Wave 2 channel creation, Wave 3 `automations-bridge` (`enabled: false`).
- **Gap & Workaround:** BB has no built-in ZIP helper or YAML parser in `@get-bb/plugin-sdk`; add lightweight pure-JS `yaml` (already used by OpenMausBot with `maxAliasCount: 0` against YAML bombs) and `fflate` (tiny zero-dep zip reader/writer) to `package.json` dependencies.

#### 4.4 Security & Safety Invariants
- **Untrusted input gate (`lib/playbooks/parse.ts`):** Pure validator with `yaml.parse(..., { maxAliasCount: 0 })` (blocks billion-laughs YAML bombs), strict path sanitization (rejects `..`, leading `/`, backslashes, NUL bytes, hidden `.` segments, symlinks via `lstatSync` + `realpathSync` containment), and hard caps (`4 MB` total, `300` files, `256 KB` per `SKILL.md`, `64 KB` per avatar, `24 KB` per `SOUL.md`).
- **Zero auto-execution on import:**
  - Every imported routine is forced `enabled: false` (`paused`) at the server boundary, regardless of manifest contents.
  - Every imported skill arrives **unchecked** in the review modal; script files beside skills are written without execute bits (`0644`).
  - No imported bot ever overrides BB permission ceilings (stays at default permission mode).
- **Export secret gate:** Runs `redactSecretsInText` + `scrubTree` (paths/emails/phones) on Markdown/frontmatter; **refuses** to include any skill script matching secret regexes (never silently edits code).
- **SSRF guard on GitHub URL import:** Strictly allowlist `https://github.com/...` and `https://raw.githubusercontent.com/...` / `https://api.github.com/...` only — reject arbitrary URLs, redirects to non-GitHub hosts, or private IPs.

#### 4.5 Ground-Truth Verification Plan & Dev-Instance Checklist
- **Unit/contract tests (`vitest`):**
  - Round-trip export → import of a single bot and a 3-bot department with channels, routines, skills, and avatars.
  - Compatibility fixtures copied (anonymized) from OpenMausBot's BotMRR v2 (`bot.md`, `team.md`) and v1 (`botmrr.md`) formats parse cleanly.
  - Security tests: YAML alias bomb rejected; `../../etc/passwd` path traversal rejected; symlink escape rejected; secret in `SOUL.md` redacted on export; secret in `skills/x/run.py` causes script to be omitted (not rewritten) and listed under "Left out"; imported routine always lands `enabled: false`; non-GitHub URL rejected.
- **Dev-instance ground-truth verification:**
  1. Export a synthetic 2-bot department with 1 channel, 1 routine, and 1 skill to a folder and `.md`.
  2. Open the exported `team.md` in an editor — verify zero secrets, zero memory, zero machine paths, readable Markdown body + valid YAML frontmatter.
  3. Import an actual public OpenMausBot template URL from `https://github.com/milind-soni/openmausbot-teams` (read-only fetch) into the dev BB instance → verify Preview modal renders bots/skills/routines accurately, skills default off, routines land paused in `bb automation list`, and bots are immediately usable.

#### 4.6 Implementation Routing (`~/.agents/pstack-models.md`)
- **Implementation (BotMRR v2 parser/exporter, GitHub fetcher, Preview/Review modal, CLI):** `claude-code:claude-opus-5-5:medium`
- **Adversarial review (YAML bomb, path traversal, zip-slip, SSRF, secret scrubbing, rollback atomicity):** `codex:gpt-6.2-sol:high`
- **Visual QA & live OpenMausBot-template import verification:** `acp-antigravity:gemini-4-neon:high`

---

### Wave 5 — OpenBot/OpenMausBot UX Polish & Memory/Team Surfaces

**Goal:** Unlock the rich memory & team-work backends already sitting in `bb-bots-sidebar`, upgrade the sidebar bot context menu to OpenMausBot's contact-style ergonomics, and add the highest-leverage OpenBot/OpenMausBot UX gems discovered during our code audit.

#### 5.1 User Experience & Exact Interaction Flow
1. **Rich Memory, Topics, Logs & Journal Editor (`components/bot-memory-panel.tsx` — upgrades `BotEditor` Context tab + reachable directly from bot menu & thread Info):**
   - **Budget Gauge Header** (reading `MEMORY_MAX_LINES = 200` and `MEMORY_MAX_CHARS = 24_000` from `lib/memory-limit.ts`): live progress bar turning amber at 80%, red over budget, with OpenMausBot's exact clarity line *"Only the first 200 lines load each turn"* and overflow line count.
   - **File Switcher:**
     - `This thread` (new optional **conversation-scoped notes**, `memory/threads/<threadId>.md`, 100 lines / 12 KB cap — for multi-matter 1:1 threads outside the bot's main thread, keeping client/matter notes isolated from global `MEMORY.md`!)
     - `Everywhere · MEMORY.md` (editable, cannot be deleted, can be emptied)
     - `Topics` (`memory/<topic>.md`, create/edit/delete, shows frontmatter `title`/`description`/`aliases` pills)
     - `Archive` (`memory/archive.md`, read/edit/prune)
     - `Daily logs` (`memory/log/YYYY-MM-DD.md`, read-only viewer + delete day)
   - **Conflict-safe CAS saving:** Carries `expectedHash`; on `409` conflict (bot wrote while user was editing), displays inline conflict bar *"Bot changed this file while you were editing"* with **Reload (keep my draft below)** and **Overwrite with mine** — zero lost keystrokes.
   - **Journal Tab (`memory_journal` table already in SQLite!):** Chronological audit log showing actor (`bot` / `person` / `import`), via (`memory_update`, `editor`, `undo`), relative timestamp, `+added / -removed` line counts, expandable unified diff (`experimental_Diff`), and **one-click Undo** (disabled with clear reason when `can_revert = 0`, e.g., redacted credential or initial migration).
2. **Contact-Style Bot Context Menu (`components/ob/sidebar.tsx`):**
   - Upgrades the current 4-item bot context menu to OpenMausBot's clean grouped structure (using Radix `ContextMenu` + `Sub` flyouts):
     - **Pin / Unpin bot** (pinned bots stay at the top of the sidebar in a compact pinned strip/order)
     - **Move to section ▸** (lists sections + `New section…` + `Remove from section`)
     - **Mark read / Mark unread** (calls `bb.sdk.threads.markRead` / `markUnread` on the bot's active threads + clears `bot_raises` seen state)
     - *(separator)*
     - **New conversation**
     - **Edit bot…** / **Memory & journal…** / **Routines…** / **Manage projects…**
     - *(separator)*
     - **Pause bot** (or **Resume bot**) · **Pause routines**
     - **Export playbook…**
     - **Copy bot ID** (and **Copy conversation ID** when active)
     - **More ▸** (`Duplicate bot`, `Hide until activity`, `Pause every bot`, `Delete bot…`)
   - **Duplicate bot:** Clones `name` ("<Name> copy"), `role`, `avatar`, `soul`, `skillIds`, `launchPreset`, `fallback`, `sectionId`, `hostId`, and `linkedProjectIds` (as member, never stealing project ownership) — **never** copies `MEMORY.md`, conversations, routines, or secrets.
3. **Team Work Board & Shared Team Files (`app.slots.navPanel`, path `"team"`):**
   - **Work Board tab:** Surfaces existing `worker_stages` (BOT-36) + `bot_raises` (BOT-48) + Wave 2 channel assignments in OpenMausBot's calm status vocabulary (`Needs you`, `Working`, `Up next`, `Done`, `Stopped`) — zero extra forms to fill in; clicking any item opens its thread (`navigate.toThread`), and Chief-of-Staff review items support one-click **Accept** / **Send back** right from the card.
   - **Team Files tab:** Shared folder per section/workspace (e.g., `<pluginDataDir>/team-files/<scope>/` or configured project folder on host), browsed with breadcrumbs, file size, last-modified attribution (*"Changed by Scout · 5m ago"*), preview via BB's host `experimental_FilePreview` / `experimental_FileLink`, upload/new folder/rename/delete via `bb.sdk.files` (with `rootPath` confinement). Per-bot **Can edit team files** toggle (default read-only) injected into `botInstructions`.
4. **Discovered High-Leverage Polish Gems:**
   - **Recent-Work Brief (OpenMausBot `docs/memory.md`):** Append a compact (<=350-token, <=10-line) summary of the bot's newest messages across its *other* active 1:1 and channel conversations over the last 48h into `botInstructions` (respecting the 32,768-char cap). Makes standups and cross-chat continuity work effortlessly without pasting transcripts.
   - **Branch / Fork Conversation Action:** Expose `conversation_fork` (already implemented in `server.ts:862`!) cleanly in the thread row context menu as **Branch conversation…**, reusing BB's native `bb.sdk.threads.fork`.
   - **Bloub Mood Reactivity:** Wire `paused` → sleeping expression, `stuck` raise → worried/alert expression, `working` → active motion, `idle` → calm rest (respecting `prefers-reduced-motion`).

#### 5.2 Backward-Compatible SQLite Schema & Migration Plan
Appended at **#41–42** in `lib/bot-store.ts`:
- `#41`: `CREATE TABLE IF NOT EXISTS bot_pins (bot_id TEXT PRIMARY KEY REFERENCES bots(id) ON DELETE CASCADE, pinned_at INTEGER NOT NULL, sort_order INTEGER NOT NULL DEFAULT 0)`
- `#42`: `CREATE TABLE IF NOT EXISTS team_files_activity (id TEXT PRIMARY KEY, scope_id TEXT NOT NULL, path TEXT NOT NULL, action TEXT NOT NULL CHECK (action IN ('upload','edit','mkdir','rename','delete')), actor_kind TEXT NOT NULL CHECK (actor_kind IN ('user','bot')), actor_bot_id TEXT, at INTEGER NOT NULL)`
- **Additive JSON metadata (`contract.ts`):**
  - `bots.data`: optional `canEditTeamFiles?: boolean` (default `false`), `threadMemoryEnabled?: boolean` (default `true`).
- **Private state filesystem:** Adds optional `state/<botId>/memory/threads/<threadId>.md` (created lazily on first scoped save, deleted automatically when its thread is deleted via `thread.deleted` event).

#### 5.3 Verified BB Plugin SDK `0.6.216` Surfaces & Gaps
- **Used:** `bb.rpc.register` (`memory_overview`, `memory_file_read`, `memory_file_write`, `memory_file_delete`, `memory_journal_list`, `memory_journal_revert`, `bot_duplicate`, `bot_pin_set`, `team_board_list`, `team_files_*`), `bb.sdk.threads.{markRead,markUnread,fork}`, `bb.sdk.files.{listPaths,read,write,mkdir,move,remove,createPreview}`, `app.slots.navPanel` (path `"team"`), `experimental_Diff`, `experimental_FilePreview`, `experimental_FileLink`, `experimental_copyToClipboard`, `bb.events.on("thread.deleted")` (clean up `memory/threads/<threadId>.md`).
- **Gap & Workaround:** BB does not expose a native "Open folder in Finder / Obsidian" IPC from remote web clients. Follow OpenMausBot's exact rule (`docs/memory.md:31-34`): show a **Copy path** button everywhere, and avoid assuming local OS launcher access.

#### 5.4 Security & Safety Invariants
- **Journal immutability:** `memory_journal` lives in SQLite outside the bot's workspace; bots can never alter or erase their audit trail. Irreversible rows (redacted credentials) stay permanently non-revertible (`can_revert = 0`).
- **Thread-memory isolation:** `memory/threads/<threadId>.md` is never loaded into other threads, rooms, or `MEMORY.md` exports, and is deleted when its thread is deleted.
- **Team Files path confinement:** Every `team_files_*` operation enforces `rootPath` confinement via `bb.sdk.files` and rejects `..`, NUL bytes, and symlinks; bots default to read-only unless `canEditTeamFiles` is explicitly enabled.
- **Duplicate bot hygiene:** `bot_duplicate` never copies memory files, journal entries, chats, routines, or project ownership.

#### 5.5 Ground-Truth Verification Plan & Dev-Instance Checklist
- **Unit/contract tests (`vitest`):**
  - Memory RPC suite: overview budget calculation (normal / 80% amber / >200 lines red), CAS `409` conflict preserves server text, topic CRUD, log read-only enforcement, journal revert creates a new undo journal entry and refuses `can_revert = 0`.
  - Thread-scoped memory isolation & deletion cleanup on `thread.deleted`.
  - `bot_duplicate` leaves original untouched and carries zero memory/ownership.
  - `team_files_*` rejects traversal paths and enforces read-only when `canEditTeamFiles` is false.
- **Dev-instance ground-truth verification:**
  1. Open **Memory & journal** on a synthetic bot → edit `MEMORY.md`, trigger a bot `memory_update` while editor is open, click Save → verify conflict bar appears with **Reload (keep draft)** and **Overwrite with mine**.
  2. Create a topic file, view a daily log, then click **Undo** on a journal row → verify file reverts and diff renders cleanly via `experimental_Diff`.
  3. Right-click bot row → exercise Pin, Mark unread/read, Duplicate, Copy ID, Move to section → verify keyboard navigation (`ArrowUp`/`ArrowDown`/`ArrowRight`/`Escape`) and dark/light rendering.
  4. Open **Team** navPanel → verify Work Board lists active `worker_stages`/`bot_raises` and Team Files previews Markdown/image files via BB's host preview.

#### 5.6 Implementation Routing (`~/.agents/pstack-models.md`)
- **Implementation (Memory/Journal UI, Context Menu, Team navPanel, Recent-Work Brief):** `claude-code:claude-opus-5-5:medium`
- **Adversarial review (CAS races, path confinement, journal revert edge cases, prompt budget overflow):** `codex:gpt-6.2-sol:high`
- **Bulk test sweeps (if needed through 2026-12-08):** `acp-devin:swe-2-1-medium`
- **Visual QA & dark/light screenshot sign-off:** `acp-antigravity:gemini-4-neon:high`

---

## 6. Cross-Wave Dependency & PR Sequencing Map

```mermaid
flowchart LR
  W1["Wave 1: Harness Switching + Provider Rail (PR #1 + unified-pool env prereq)"]
  W2["Wave 2: Multi-Bot Channels & Auto-Router (PR #2)"]
  W3["Wave 3: Proactive Routines & Pause Controls (PR #3)"]
  W4["Wave 4: Portable Playbooks BotMRR v2 (PR #4)"]
  W5["Wave 5: Memory/Journal UI, Context Menu & Team Hub (PR #5)"]

  W1 --> W2
  W1 --> W3
  W2 --> W3
  W2 --> W4
  W3 --> W4
  W3 --> W5
  W2 --> W5
```

- **Each wave is independently shippable and revertible:**
  - **Wave 1** stands alone (and upgrades `@get-bb/plugin-sdk` to `0.6.216`). The `unified-pool` companion PR unlocks pooled `bots-switchable` threads; even before it merges, Path B + Provider Rail + pstack defaults ship cleanly with zero regression.
  - **Wave 2** adds channels & auto-routing without touching existing 1:1 bot threads.
  - **Wave 3** adds native BB `automations` routines + pause controls (integrating with Wave 2 channels when present, and working standalone for 1:1 bots).
  - **Wave 4** exports/imports bots, skills, Wave 2 channels, and Wave 3 routines (gracefully omitting empty sections).
  - **Wave 5** exposes the BOT-40 memory/journal UI, upgrades the contact context menu (wiring Wave 3 pause + Wave 4 export), and adds the Team Board & Files hub.

### Global Verification Floor (Required for Every Wave PR)
1. `npm ci && npm run typecheck && npm test && npm run build && npm run smoke:harnesses` — all green.
2. Live `data.db` migration dry-run test against an anonymized copy of the 27-migration baseline schema.
3. Ground-truth interactive verification on a **dev BB `v0.51.0` instance** (never live Doji) with synthetic data only.
4. Adversarial review by `codex:gpt-6.2-sol:high` (every finding requires *"how would a real user hit this?"*; Claude decides and writes fixes).
5. Dark + light cropped screenshots visually inspected before commit; coordinator merges and performs the `data.db` + `state/` backup before live deploy.
