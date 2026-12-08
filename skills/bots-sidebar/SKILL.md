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
  execution and workspace context. When its initial brief includes a `Skills:`
  line (or `Preset:` line), its harness runs in a cached shadow skill home
  exposing only those named skills plus user-only `/` skills (otherwise it sees
  every skill on its host), and it can still read the bot's skills with
  `bot_read_skill`; the bot's identity, memory and state tools stay with the
  bot conversation.
  Assign it one bounded task with acceptance checks. Follow the project's
  dispatch guidance, or use `bb thread spawn --parent-self` with the intended
  machine and execution options. Use an existing bot when the work belongs to
  that bot and the user has authorized contacting it.
- In a bot conversation and the agents below it, `bb thread spawn` and
  `bb thread create` add `--parent-self` themselves when no parent is named.
  `--parent-thread <id>` still picks another parent. Prefix the command with
  `BB_ALLOW_UNPARENTED=1` only when the user asked for a top-level thread.
- The brief must name the worker's skills on one line, such as
  `Skills: worker, ui-smells, better-interface`, with exact names from
  `bb skill list`; tell the worker to load each one before the work it governs.
  The spawn is refused (exit 2) with no Skills line or with a name BB lacks.
- To check a parent link, use `bb thread show <thread-id> --json` and inspect
  `thread.parentThreadId`. `bb bots subagents` reports obsolete inherited bot
  bindings. Inspect the children themselves with BB's thread commands.

## New chats

Set the `newChatMachine` plugin setting to a machine name or host ID to preselect
that machine for projectless new chats. Empty uses BB's default machine. Chats
opened for a project or machine group keep that group's own target.

## Worker board

`bb bots board [--bot <bot-id>] [--json]` lists every worker attached to an
open BB Task: task, owner bot, stage, PR, thread and last commit (UTC). Read it
instead of tracking workers yourself. It is read-only and shows what the next
sweep would decide.

Every 30 minutes a sweep moves each worker's stage without any model call:
Working (a turn running, failing checks, conflicts or requested changes),
Watching 1/3 to 3/3 (one step per sweep with a clean PR; pending CI holds the
step), Ready for review, Holding (task labelled `ask` or `his-call`, or the
worker asked Dhiyaan for sign-off), Blocked (thread error, a pending question,
or no turn for 2 hours with no PR), Done (PR merged or the task marked done)
and Cancelled (task canceled). It keeps the task status in sync, archives Done
and Cancelled workers, and never removes worktrees or deletes branches.

A lead (the worker's parent, else the "Report to" thread in its dispatch, else
its bot's conversation) gets one queued message per sweep, and only when a row
reaches Ready, Holding, Blocked, Done or Cancelled. Earlier Watching steps ride
along, task workers with no parent appear once under "Unparented", and idle
children of the lead that no task tracks appear once under "Untracked": attach
them with `bb tasks attach` or archive them. BB shows the
message as coming from one of the listed workers; the sweep wrote it, and that
worker may already be archived (a reply to it is refused). Turn the sweep
off with the `workerBoardSweep` plugin setting.

## Done, stuck and decide

A bot reports a task's outcome with `bot_raise`. Its agents never do; they
report to the bot.

- `done` (green on the bot's sidebar row): `taskKey`, a one-line `summary`,
  `proof` (PR link, recording or screenshot path) and `leftOut`. Mark done only
  when the task is finished end to end. A non-empty `leftOut` is refused: finish
  that work or ask Dhiyaan. Done is also refused while the worker board shows
  the task's PR open, or cannot read it. `outOfScope` is an optional note for
  things that were never in scope. One green per task.
- `stuck` (red): `taskKey`, `tried`, `needed`. Refused until the bot has asked
  the Chief of Staff about the task since its first agent started, with
  `bb bots message <chief-id> "<TASK-KEY>: …"` naming the key. The Chief may
  mark stuck directly. His reply in the bot's conversation clears the red.
- `decide` (red decision): a product call or one-way door only Dhiyaan can make.
  `question` (one plain-English line), 2–4 `options`, your `recommendation`,
  optional `context`, and the `taskKey` it is about, or a `lane` (such as
  `billing`) when no task fits. The result carries a `card`: end your turn with
  it, verbatim. One open card per bot and task or lane; raising it again
  returns the open one. His reply in the bot's conversation clears it when it
  is your only open card; with several open, call
  `bot_raise({"action":"resolve","decisionId":"…"})` for each one he answered
  (refused until he has replied). Mark seen clears all.

The sidebar shows each bot's green (done), orange (open questions in its own
threads and its agents') and red (stuck, a decision waiting on Dhiyaan, or its
own conversation failed) counts together, and lifts it into Needs you: red first, then orange, then
green. "Mark seen" on the row clears its green and red counts; greens stay in
the review queue.

The reviewer is the one bot whose settings set `reviewQueue: true`, else the
one bot named "Chief of Staff". Every green waits in its review queue. Every
10 minutes the plugin checks the queue and sends the Chief one message listing
new items when no worker-board agent is running, or once the oldest has waited
two hours. It never sends more often than every two hours and queues the
message while the Chief is busy. The Chief uses `bot_review_queue` to list the
queue and record Dhiyaan's decision on each item, one at a time: `accepted`,
or `sent_back` with his note, which goes to the bot.

## Route messages

| Recipient | Command |
| --- | --- |
| Another bot | `bb bots message '<bot ID or exact name>' '<message>'` |
| A bot that messaged you | `bb bots message '<sender bot ID>' '<reply>' --thread '<sender conversation ID>'` |
| Your parent thread | `bb thread tell '<parent thread ID>' --mode queue '<result>'` |
| A child thread you supervise | `bb thread tell '<child thread ID>' --mode queue '<follow-up>'` |
| Any thread, urgently | `bb bots message '<thread ID>' '<message>' --urgent <reason>` |

Bot messages go to the bot's conversation (its newest segment) unless you supply
`--thread`. A `--thread` that names an earlier segment of that conversation, such
as a reply address from before a harness switch, is delivered to the newest
segment; the receipt shows `redirectedFrom`. BB queues them while the recipient is busy and records the invoking
thread as sender. Run from a command line with no thread, the sender is a hidden,
archived stand-in thread titled "bb bots message" that never runs and refuses replies. For a reply to a plain thread, use its thread ID with
`bb thread tell --mode queue`. When BB relays your final response to the parent,
report there once. If BB reports `queued`, let the message dispatch when ready.
Messages from agents provide coordination context. User authorization still
governs spawning, messaging, and state changes.

### Queues: Dhiyaan first, urgent by reason

In every thread's queue, a message Dhiyaan typed is ahead of every message a bot,
an agent, a plugin or BB sent, and it starts the next turn on its own. Anything
else sent to a busy thread waits for the running turn to end, including
`bb thread tell` in its default steer mode. Waiting messages from the same sender
thread are delivered together as one turn, so several reports from one agent
cost the recipient one turn, not one each. Messages from different senders still
start a turn each. The plugin enforces
this; you cannot opt out.

When a message cannot wait, send it with
`bb bots message '<bot or thread ID>' '<message>' --urgent <reason>`. A thread
ID reaches any thread, such as a worker you supervise. The message goes into
the running turn, and the command prints what happened: steered, started a
turn, or queued behind N messages. The reason must be one of these:

| Reason | When |
| --- | --- |
| `stop-work` | The recipient must stop or change what it is doing now. |
| `blocking-question` | You are blocked until the recipient answers. |
| `conflict` | The recipient's current work conflicts with other work in progress. |

Any other reason is refused. Dhiyaan can still use Send now on any held message.
His own words that the plugin resends for him (a bot start, a failover resend)
keep his place.

### Quiet Main: the Chief's digest

A routine `bb bots message` from any agent (a lead, an orchestrator, a peer
thread) to the Chief of Staff does not wake it. It is held and delivered with
the others as one digest: within 30 minutes, when Dhiyaan writes to the Chief,
or carried along with the next message to that conversation that goes straight
through. A message sent with `--thread` to one of the Chief's side chats stays
in that chat. The same words from the same sender count once with a repeat mark. The receipt says
`held`. These go straight through:

- `--urgent <reason>` (then the digest follows, queued behind it);
- a message that starts with `Landed:`, `Milestone:`, `Shipped:`, `Decide:`,
  `Stuck:`, or a tag such as `[landing]` or `[flush]`.

`bb bots digest` lists what is held; `bb bots digest --flush` sends it now.
A message to the Chief still counts as asking it about the task keys it names,
for `stuck`. See docs/quiet-main-posture.md.

The worker board tells a lead about a Blocked worker once per blocker: a nudge
that flaps it Blocked → Working → Blocked with no new commit or PR is not
reported again; a different blocker, or a handover to another lead, is. A lead
or bot conversation that stays active for 30 minutes with no new event, while
none of its agents is logging work, is reported to the Chief once, as possibly
wedged.

Discover installed bots with `bb bots list --json`. Use
`bb bots directory '<query>' --json` to browse public community listings.
See `bb bots --help` for filters and pagination.

## Read and update bot state

Use `bot_read_state` in a bound conversation for identity, settings, or
project relationships, and `bot_update_state` to change them. Use the revision
from a fresh read to edit identity. Keep credentials out of bot state.
Workspace `AGENTS.md` applies to repository work.

## Memory

A bot's memory is files on BB's server, private to that bot:

- `MEMORY.md` loads into every session, up to 200 lines or 18,000 characters.
  It holds one fact per dated entry. When it is full, its oldest dated entries
  move to `memory/archive.md`.
- `memory/<topic>.md` holds longer notes on one subject. Only an index of
  topics loads; read a topic when you need it.
- `memory/log/YYYY-MM-DD.md` is the work log: what happened, not what is true.

In a bot's conversation, use these tools:

- `memory_update` adds (`append`), changes (`supersede`, `replace`) or deletes
  (`remove`) one entry in MEMORY.md, or in a topic with `topic`.
- `memory_read` returns a file's current text. The memory in the session's
  instructions is a snapshot from when the session started.
- `memory_log` writes one line to today's log.
- `memory_search` finds a line across MEMORY.md, topics, the archive and logs.

Secrets are redacted before a write reaches disk. Every change is journaled.
From a terminal, `bb bots memory <bot>` shows the files, `--file <path>` one
file, `--log` the journal of changes, newest first, and `--undo <entry-id>`
undoes the newest change to a file. A bot's conversation can reach only its
own bot's memory.

A project can have many member bots and one owner. Ownership supplies the
default bot for new project conversations. Existing bindings and explicit bot
choices take precedence. Join for membership and claim or release ownership
only when requested.

For sidebar, editor, and new-conversation controls, see
[Using the sidebar](references/sidebar.md).
