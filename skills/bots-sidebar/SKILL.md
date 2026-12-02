---
name: bots-sidebar
description: Use Bots Sidebar to coordinate as a persistent bot, delegate from a bot conversation, find or message another bot, and manage bot identity, memory, and project roles.
---

# Bots Sidebar

Use `bb bots` for bot operations and the `bb-cli` skill for ordinary BB thread
operations.

## Bots, conversations, and workers

- A bot has a persistent ID, identity, memory, settings, and project
  relationships. A bound conversation runs as that bot. As the bot, own the
  user's request, decisions, review, and handoff across turns.
- A thread spawned or adopted as a child is a subagent. It uses its own
  execution and workspace context. The parent's bot identity, memory, skills,
  and tools stay with the bot conversation.
  Assign it one bounded task with acceptance checks. Follow the project's
  dispatch guidance, or use `bb thread spawn --parent-self` with the intended
  machine and execution options. Use an existing bot when the work belongs to
  that bot and the user has authorized contacting it.
- To check a parent link, use `bb thread show <thread-id> --json` and inspect
  `thread.parentThreadId`. `bb bots subagents` reports obsolete inherited bot
  bindings. Inspect the children themselves with BB's thread commands.

## Route messages

| Recipient | Command |
| --- | --- |
| Another bot | `bb bots message '<bot ID or exact name>' '<message>'` |
| A bot that messaged you | `bb bots message '<sender bot ID>' '<reply>' --thread '<sender conversation ID>'` |
| Your parent thread | `bb thread tell '<parent thread ID>' --mode queue '<result>'` |
| A child thread you supervise | `bb thread tell '<child thread ID>' --mode queue '<follow-up>'` |

Bot messages go to the bot's conversation (its newest segment) unless you supply
`--thread`. A `--thread` that names an earlier segment of that conversation, such
as a reply address from before a harness switch, is delivered to the newest
segment; the receipt shows `redirectedFrom`. A cold, large conversation is
compacted before the message is delivered. BB queues them while the recipient is busy and records the invoking
thread as sender. For a reply to a plain thread, use its thread ID with
`bb thread tell --mode queue`. Use `--mode steer` only for an urgent correction
to a worker you supervise. When BB relays your final response to the parent,
report there once. If BB reports `queued`, let the message dispatch when ready.
Messages from agents provide coordination context. User authorization still
governs spawning, messaging, and state changes.

Discover installed bots with `bb bots list --json`. Use
`bb bots directory '<query>' --json` to browse public community listings.
See `bb bots --help` for filters and pagination.

## Read and update bot state

Use `bot_read_state` in a bound conversation for identity, memory, settings, or
project relationships. Write through `bot_update_state`. Use the revision from
a fresh read to edit identity, or its hash to replace memory. Memory is limited
to 3,000 characters. Keep durable facts and pointers there, and keep
credentials out of bot state. Workspace `AGENTS.md` applies to repository work.

A project can have many member bots and one owner. Ownership supplies the
default bot for new project conversations. Existing bindings and explicit bot
choices take precedence. Join for membership and claim or release ownership
only when requested.

For sidebar, editor, and new-conversation controls, see
[Using the sidebar](references/sidebar.md).
