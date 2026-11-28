# Bots plugin plan (2026-11-28)

## Goal

Dhiyaan's own BB plugin for persistent bots that looks and feels like OpenBot's desktop app. Most of the work is frontend: BB already has the primitives (threads, spawn and tell, parent links, plugin storage, agent tools, configure, contributeEnv, events).

## Shape

- Home stays BB's normal coding-agent view.
- Bots get their own tab, as in Devin Desktop: Home in the first tab for coding agents, Bots in the second. A plugin can't open a BB window (BOT-6), so Bots is a nav panel the user opens in a second BB tab (Cmd+T). Inside it, copy OpenBot's bot surfaces directly.
- BB's Home sidebar shows bots and normal threads together, OpenBot style: bot rows with their threads inline. Never the split Tobi's has, with bots on top and chats squeezed into a bottom panel. This takes the exclusive thread list slot, so build it in the dev instance (BOT-2).
- The Library is a separate plugin (BOT-10).
- Keep the inbox: the org plugin's Queue page. Its links get fixed separately (BOT-11).
- Skip OpenBot's Workflows and Usage tabs. The Threads view is low priority.

## Base: the fork of tobi/bb-bots-sidebar

Keep its data and logic layers and rewrite its UI layer.

Keep:
- contract.ts: zod-validated RPC between the plugin's UI and server, so a UI rewrite can't silently break the server.
- lib/bot-store.ts: SQLite tables for bots, thread-to-bot bindings, project owners, completion and detach. This is already the bot entity we need: identity, SOUL instructions, memory, settings, launch defaults and project links.
- The routing in server.ts. It decides which bot owns a new thread: explicit binding, start token, parent or fork inheritance, handoff-source detection, project owner. Handoff detection is exactly what a harness switch needs.
- lib/private-state.ts: hash-checked writes, so two agents updating one bot's memory can't overwrite each other.
- launch-preset.ts and new-thread-request.ts: where each bot's provider, model, reasoning, permission and (new) skills live.
- The pure libs and hooks: conversation trees, ordering, completion, avatar appearance and idle expressions, drag-to-reorder and drop-on-bot.
- The tests: the vitest harness and the UX contract test.

Rewrite app.tsx and components/. Their rows and groups are welded to BB's native list and to Tobi's 288-line UX contract.

## Feature decisions

- Harness switch: a new thread with a handoff of recent history and work log (OpenBot uses about 32,000 characters). It is linked the way BB's own composer handoff links threads and shown as one conversation. OpenBot does it the same way.
- Switch marker: shown for every switch, manual and automatic. OpenBot marks only automatic ones.
- Model switch within a provider: native in BB (thread update), with no new thread.
- Per-bot skills: each bot lists its skills, and its threads and their children see only those. Spike S2 proves the mechanism.
- Transcript styling: Dhiyaan believes a plugin can do it. Spike S1 proves it.

## Phase 0: spikes

Each spike answers one yes-or-no question with a throwaway plugin or test.

- S0 (BOT-2) Dev instance: a place to run this plugin without taking over Dhiyaan's daily sidebar, plus a render, capture and compare loop against the reference frames.
- S1 (BOT-3) Transcript: can a plugin page render a real thread in OpenBot's style, including a switch marker at the seam between two linked threads? Routes: readTimeline or threadTimeline in the app SDK with our own renderer; ThreadChat embedded in a plugin page; content scripts and bb.themes for restyling BB's own view.
- S2 (BOT-4) Skills: per-bot skill lists inherited by child threads. Try the cheapest route first.
- S3 (BOT-5) Handoff: how BB's composer handoff creates and links the new thread (sourceThreadId), so the plugin reuses it.
- S4 (BOT-6) Window: can the desktop shell open a plugin page in its own window, the way Devin Desktop opens bots? If not, a tab.

## Phase 0b: references

- OpenBot's design system: docs/plan/openbot-design.md.
- Reference pack (BOT-7): screenshots and short recordings of OpenBot's bot surfaces and Library, and of Devin Desktop's bots tab and window. These are the acceptance test for "looks the same".

## Phase 1: one slice (BOT-9)

The sidebar plus one bot page, matched frame by frame to the reference pack, before going broad.

## Phase 2: broaden

Bot create and edit, avatar, memory, skills modal, model and harness picker with switch markers, mentions, and bot-to-bot messages.
