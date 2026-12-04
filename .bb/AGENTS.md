# Bots plugin

Dhiyaan's BB plugin for persistent bots, forked from tobi/bb-bots-sidebar. The goal is to bring Grok Bots to BB: bots that work like Grok Bot and look as good as OpenBot's desktop app. The look is in good shape and needs polish only. The main work is the backend, what makes a bot a bot (memory first, then routines, approvals and delegation), because the layer inherited from Tobi is not good enough (Dhiyaan, 2026-12-03). BB already has the primitives (threads, spawn and tell, parent links, plugin storage, agent tools, configure, contributeEnv, events).

This file is the project brief and wins on product, UI and process. The root AGENTS.md holds only the code-level data contract and the behaviours every UI keeps. Its plugin identity section changes when this plugin gets its own id.

## Product

- Home stays BB's own coding-agent view. Bots get their own tab, or their own window if the desktop shell allows it. Devin Desktop is the reference for that split.
- The sidebar shows bots, with their threads inline, and normal threads together. Never Tobi's split, with bots on top and chats squeezed into a bottom panel.
- OpenBot's bot surfaces are the visual reference: sidebar rows, avatar and identity, bot page, model and harness picker, switch markers, composer and skills modal. Mold them for BB, as the plugin has so far; never a 1:1 copy, and never a design of our own (Dhiyaan, 2026-12-03).
- Skip OpenBot's Workflows, Usage and Threads views. The Library is a separate plugin.

## Standing decisions

- Sidebar views (Dhiyaan, 2026-12-01): a View menu in the sidebar header, like BB's native sort/filter, with Group by Agent (bots, then chats), Project (each project lists its bots and chats together, no "Bots"/"Chats" labels inside), Machine, Status (Needs you / Working / Idle) and None (flat, newest first); Sort by Recent activity (default) or Manual; Show toggles for a "Needs you" strip, completed conversations and hidden groups. The choice persists per client. With Recent activity, a thread that finishes or needs input moves to the top of its group and its whole group moves to the top; reordering is held while the pointer is over the sidebar. This replaces the old rule that activity never reshuffles rows. No "New thread" or "New bot" buttons at the top: the Bots header has a + (new bot) and the Chats header has a + (new chat). Bot rows show no role chip (Dhiyaan, 2026-12-01: "useless, just drop them entirely"); the role stays in the accessible name and the editor.

- Tobi's data and logic layers (contract.ts, lib/bot-store.ts, the routing in server.ts, lib/private-state.ts) are being replaced, memory first (Dhiyaan, 2026-12-03: "Tobi's work is not good enough"). This reverses the earlier rule to keep them. Until a ticket replaces a layer, keep it working and keep its tests. The frontend (app.tsx, components/) stays.
- Each bot has one conversation, a single timeline (BOT-17). Its row has no conversation count and no "New conversation" items; the subtitle says what the bot is doing, else its last message. Clicking a bot opens the newest segment. Segments are BB threads under the conversation: the newest is live and starts clean: it shows no earlier segments, divider, harness label or way back (Dhiyaan, 2026-12-02). An earlier segment shows only "Continued →" to the newest. A model or reasoning change in the same harness happens in place. Only a harness switch starts a new segment: a new thread whose handoff (about 32,000 characters of recent history and work log) is agent-only, so nothing of it shows. A bot's threads from before BOT-17 shipped stay as earlier segments. A native BB or handoff-plugin continuation of a segment is a manual switch into the next segment (existing post-cutover native handoffs are backfilled once). Any other new top-level thread that joins the bot later (owned-project default, a handoff of a side thread, bot picker, or a second handoff from an already-continued segment) is the bot's own thread, listed under it, never a segment. Plugin messages addressed to an earlier segment go to the newest one; native `bb thread tell` and the composer send where they point. A cold cache (the provider's cache expired, else last turn over 1 h ago) over about 120k tokens is compacted before the next turn; otherwise the thread resumes.
- A switch marker shows for every switch, manual and automatic.
- A thread a bot spawns or adopts (`parentThreadId`) is its subagent, never the bot (Dhiyaan, 2026-12-01: "I asked you to parent that thread to make it your subagent, not make it a bot of yours"). It gets no bot identity, memory, skills or tools. The sidebar hides it and shows it only as background activity on the bot row ("1 running in background"), in the hover card and in the expanded list, unless Dhiyaan picks "Show in sidebar" on it: "All threads the bot spawns should look like this unless I specifically ask for them to be visible in the sidebar."
- Each bot has its own skill list. On Devin, its own threads and their forks see only those skills (a shadow HOME); its subagents do not. On Claude Code and Codex the list does not hide anything: the plugin never sets `CLAUDE_CONFIG_DIR` or `CODEX_HOME`, because a per-bot directory has no sign-in. Claude and Codex keep it in that directory (a credentials file; on macOS the Keychain, keyed by config dir), and linking or copying credentials would fork Claude's rotating OAuth token. No env-only route hides skills (checked on the real CLIs: `--settings` with `skillOverrides` works but the plugin cannot pass flags; `CLAUDE_CODE_MANAGED_SETTINGS_PATH` and `CLAUDE_CODE_HOST_SKILL_CATALOG` do nothing; Codex's `skills/configure` only adds roots). Never reintroduce a per-bot `CLAUDE_CONFIG_DIR` or `CODEX_HOME` without a credential-free way to sign in. `npm run smoke:harnesses` guards this.
- Give the plugin its own id before it is installed anywhere next to Tobi's.

## References

- docs/plan/plan.md: the phases and spikes.
- docs/plan/openbot-design.md: OpenBot's design system, covering tokens, motion, surface anatomy and a Kobalte-to-shadcn map. OpenBot's components are shadcn-shaped, so porting them to BB's kit is close to mechanical.
- OpenBot source: github.com/nightly-labs/openbot.
- yoji.sh (github.com/firecrawl/yoji, Apache-2.0) is Dhiyaan's quality bar for interaction, density, keyboard-first navigation and motion: `docs/design/yoji-design-extract.md` (tokens, sidebar anatomy, row metrics, shortcut hints, decision cards, springs, each cited to source). Borrow its patterns and measurements; don't copy its branding or pink accent.
- The reference frames (BOT-7) are the acceptance test for "looks the same". Dhiyaan makes them with one visual worker.

## Safety

- This plugin is Dhiyaan's live sidebar (`sidebar.threadListProvider` = `bots-sidebar/bot-projects` on the Doji server), installed from `main` of github.com/dhiyaancnirmal/bb-bots-sidebar. Its data holds his real bots.
- Workers never install, reload or update the plugin on the live server. Build and verify on a dev instance (BOT-2) and open a PR. The coordinator merges and runs `bb plugin update bots-sidebar` on Doji after checking the PR on the dev instance.
- Back up the live `data.db` before deploying a schema or migration change.
- Don't touch any other plugin's data.
- "Done" for a user-facing flow means it was exercised on the dev instance with a real harness reply (Claude, Codex and Devin where relevant), not only unit tests.

## Run and verify

- `npm ci`, then `npm test` (vitest) and `npm run typecheck`. `npm run build` runs `bb plugin build`.
- Installs, builds and tests run on Dahj or Soji, not the Mac.
- Each spike answers one yes-or-no question. Put throwaway code under spikes/<ticket>/. Write the answer, with evidence (commands, screenshots, file paths), in docs/spikes/<ticket>.md. Open a pull request to main.

## Skills by kind of work

- Every task: worker.
- Plugin code: bb-plugin-authoring.
- Matching OpenBot's look: build-design and emil-design-eng. Motion: better-motion.
- Screenshots of a local server: browser-automation, headless on Dahj or Soji. Mac apps: browser, which routes them to Cua Driver.
- Showing frames to Dhiyaan: show-images.
