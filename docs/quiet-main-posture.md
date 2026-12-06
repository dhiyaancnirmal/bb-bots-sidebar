# Quiet Main: operating posture

Main is the Chief of Staff: the one bot whose settings set `reviewQueue: true`, else the one bot named
"Chief of Staff" (`reviewerBot` in `lib/raises.ts`). Dhiyaan talks to Main. Everything else should reach
Main as few times as possible, and reach Dhiyaan only when he is the one who has to decide.

An audit of real Grailstreet threads found the Main ↔ orchestrator split already absorbs ~99% of worker noise.
The friction left had three causes, and the plugin now enforces a fix for each:

| Gap | What the plugin does now | Where |
| --- | --- | --- |
| 54% of Main's machine wakes were single non-urgent `bb bots message` relays from leads | Routine relays to Main are held and delivered as one digest | `lib/main-digest*.ts`, `bot_digest_items` (#36) |
| A lead was told 5× about one stalled worker (`stalled 5h…6h…7h…11h…13h`) because nudges flapped it Blocked ↔ Working | A lead hears about a blocker once, until there is new progress | `lib/worker-board*.ts`, `board_alert_acks` (#37) |
| An orchestrator sat `active` with zero events for over an hour, unnoticed | A lead active with no event for 30 minutes is reported to Main once per stall | `lib/worker-board-server.ts` `watchStalls` |
| Product calls arrived as prose mixed into status | `bot_raise` `decide`: a red decision card on the bot's row | `lib/raises*.ts`, `bot_decisions` (#35) |

## The two lanes

**Engineering orchestrator.** Runs on the worker board's 30-minute sweep. It batches: one consolidated message
to Main per sweep or per landing, not one per worker. Routine status goes to Main as plain
`bb bots message`, which Main receives in its digest. It escalates to Dhiyaan only genuine one-way doors and
product calls, with `bot_raise` `decide` (question, 2–4 options, a recommendation). It never asks Main to
relay a decision; the red card is the ask.

**Design.** Reports per finish: each finished piece of design work goes to Main as it lands (start the message
with `Landed:` so it goes straight through). Dhiyaan has direct access to the Design worker. Main handles small
UI tweaks inline, or links him straight to the Design worker's thread. Nothing is relayed through a chain of
agents: no telephone game.

## The digest

Held: a `bb bots message` to Main from any agent thread (a bot, an orchestrator, a peer thread with no bot)
that is not `--urgent` and does not start with a pass marker.

Goes straight through, never held:

- `--urgent <reason>` steers into Main's running turn. Whatever was held follows right behind it, queued.
- A message starting with `Landed:`, `Landing:`, `Milestone:`, `Shipped:`, `Decide:`, `Decision needed:`,
  `Stuck:`, or a tag `[landing]`, `[milestone]`, `[shipped]`, `[decide]`, `[stuck]`, `[flush]`, `[now]`. It
  carries every held relay in the same message, so Main wakes once.
- Anything from Dhiyaan's own command line (no sender thread), and Main's own messages.
- `bot_raise` `stuck` and `decide`: they never message Main; they are red on the bot's row.

Delivered: when the oldest held relay has waited 30 minutes (checked every minute), when 20 are held, about a
second after Dhiyaan's own message to that conversation goes (queued behind his turn, never ahead of it; Send
now counts), with a pass-through message, or on `bb bots digest --flush`. One queued message per batch, grouped
by sender, each relay whole; the same words from the same sender appear once with `(×N)` (case counts). Two
conversations of one bot are told apart by thread id. A batch carries at most 20 relays and 24,000 characters;
the rest go in the next. A pass-through carries the held relays only when all of them fit beside it; otherwise
it goes alone and the digest follows it, queued.

Per conversation: relays are held for the conversation they were sent to. A relay to Main's conversation goes to
its newest segment; one sent with `--thread` to a side chat stays in that chat, and a pass-through to one never
carries the other's. When a conversation is archived, deleted or missing at delivery, its relays are dropped and
logged once, not retried forever. Deleting a bot removes the relays held for it; relays it sent are kept, named by
their thread.

At least once, never zero: a send claims its relays (a lease) and marks them delivered only after BB accepted
it. A failed send releases them; a claim left by a process that died mid-send is cleared at the next start, and a
lease older than 10 minutes is taken again. Relays BB accepted are never put back, even if recording or pruning
fails afterwards (a failure to record them can, after the lease, deliver them twice). Held relays are rows in
`bot_digest_items` and survive restarts. Before rolling the plugin back to a build without the digest, run
`bb bots digest --flush`: older code does not read the table.

### Urgent and peer threads

`bb bots message <thread-id> '<msg>' --urgent <reason>` works the same for a peer orchestrator thread with no
bot as for a bot: the plugin sends it with a validated reason, and the dispatch hook lets exactly those into a
running turn. A plain `bb thread tell` from another thread, even in steer mode, carries no reason, so the hook
holds it until the turn ends: BB shows that as "Held by Bots Sidebar". This is by design (BOT-49): an agent
cannot interrupt a busy thread without naming why. Use `bb bots message … --urgent` instead.

## Decisions

`bot_raise({"action":"decide", "taskKey" | "lane", "question", "options": [2–4], "recommendation", "context"?})`
records a decision card. The bot's row shows a red decision marker (red like stuck, listed first), lifts
the bot into Needs you, and survives compaction and restarts because it is a row in `bot_decisions`. Raising
the same task or lane again returns the open card instead of a second one. Dhiyaan's own message in the bot's
conversation clears it when it is the bot's only open card, once the message actually goes (a queued message
when it is sent, Send now included; another plugin's notice never). With several open, his message marks them
answered and none clears: the bot calls `bot_raise({"action":"resolve","decisionId"})` (or the card's taskKey or
lane) for the one he answered, which is refused until he has replied since it was raised. Mark seen clears all. The tool returns the card as Markdown and the bot ends its turn with
it, so the red marker opens onto the question.

## Worker board

- **Blocked once per blocker.** When a lead is told a worker is Blocked, the plugin records the block's kind
  (stalled, thread error, a pending question), the PR and the newest commit. A later Blocked with the same kind
  and PR and no newer commit is not reported again, however long the stall grows and however often a nudge
  flapped it through Working. A new commit or PR, a different kind of block (even while the worker never left
  Blocked: stalled, then a thread error), a different error or question (its newest event), or a stage that
  settles it (Watching, Ready, Holding, Done, Cancelled) makes the next Blocked a new one. What a lead heard is
  kept per lead: a worker handed to another lead while Blocked is reported to the new one.
- **Stalled-lead watchdog.** Every 5 minutes, every lead thread on the board and every bot conversation except
  Main's is checked. One that is `active`, has no pending question, whose newest thread event (or, with none
  yet, its last update) is 30 minutes old or more (`LEAD_STALL_MS`), and none of whose busy children or board
  workers logged anything in that window, is reported to Main once, from that thread, as possibly wedged. The
  stall is identified by its newest event: once the thread logs another, the next stall is reported again. It
  counts as reported only once Main's conversation accepted the alert; with no Main conversation yet, the next
  tick tries again. A thread whose events cannot be read is never reported, an event stamped in the future is
  never a stall, and a tick more than 15 minutes after the last (a sleeping laptop, a clock jump) only
  re-baselines. The `workerBoardSweep` setting turns this off with the sweep.
