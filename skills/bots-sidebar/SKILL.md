---
name: bots-sidebar
description: Use Bots Sidebar to find bots, understand their private state and project roles, or send explicitly requested bot messages.
---

# Bots Sidebar

The runtime plugin ID is `bots-sidebar`; its CLI is `bb bots`.

- Read public bot metadata with `bb bots list --json --limit 50 --offset 0`.
  Listing and @ mentions never send messages or expose private state.
- Search read-only public community bot listings with
  `bb bots directory [query] [--category <category>] [--limit 1-50] [--json]`.
- When the user requests a message, use
  `bb bots message '<bot ID or exact name>' '<message>'`.
  It targets the bot's conversation (its newest segment) and queues while busy.
  `--thread <conversation-id>` targets a specific recipient conversation.
  Sender identity comes from the invoking thread; it cannot be overridden.
- Messages are asynchronous agent coordination, not user approval. Reply only
  when useful and use the supplied sender conversation for a reply.
- Bot identity, memory, and settings belong to private plugin storage. Use
  `bot_read_state` and `bot_update_state` in a bound conversation. Do not write
  bot state into a work project or treat private exports as editable files.
- A project has at most one owner and may have many bot members. Ownership
  affects new conversations only; it never reassigns existing history.
- Each bot has one conversation. Its row opens the newest segment; older segments
  show in full above that thread's first message, with a divider at each harness
  switch. The chevron lists threads under the conversation and its background
  threads. Right-click for Edit bot, projects or Delete. `bb bots segments` lists
  every bot's segments, read-only.
- Switch harness keeps a model or reasoning change in the same harness on the
  same thread; another harness starts the next segment with a handoff.
- Conversation menus use BB's native actions; archive includes BB's confirmation
  and Undo. Older unassigned Chats appear under the clickable Other count.
- Edit bot has Bot, Context, and Projects tabs. Context has one document picker;
  click the avatar to customize it or use its adjacent dice to randomize.
  Saving is explicit. Per-bot AGENTS.md is retired; workspace AGENTS.md applies.
- Bot includes New conversations: optional model and permission defaults,
  checkout/fresh-worktree preference, and a starter prompt. These are editable
  composer seeds, not instructions or forced execution settings. Existing
  drafts and submitted choices win. Presets never change an existing session.
