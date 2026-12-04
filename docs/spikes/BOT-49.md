# BOT-49 · His messages never wait behind bot or agent messages

**Questions.**
1. What does a queued row say about who sent it?
2. Can `reorder` and `setGroupBoundary` put his rows first so they dispatch on their own?
3. Can a steer from a bot or agent without the urgent flag be turned into a queued message?

**Answers.**
1. Enough to tell him apart.
2. Yes with `reorder` alone. The group boundary merges rows into one turn, and is used only for theirs (see Chunking).
3. Yes. The dispatch hook holds it until the turn ends, and core re-attempts it then.

All three were measured on a dev BB (bb-app 0.50.1, the version live Doji runs, port 47491, `spikes/BOT-2/dev.sh` with `BOT2_ROOT`/`BOT2_PORT` set) with:
- a scripted ACP agent (`spikes/BOT-49/agent.mjs`). It logs every prompt it receives, so its log is BB's dispatch order. `HOLD<n>` keeps a turn running for n seconds.
- a throwaway probe plugin (`spikes/BOT-49/probe/`). It logs every `message.queued`, `message.dispatched` and dispatch-hook context.

Raw logs: [spike-runs.log](BOT-49/spike-runs.log) and [acceptance.log](BOT-49/acceptance.log).

## 1. Who sent a queued row

| Sent by | `initiator` | `senderThreadId` | `origin` | `originPluginId` |
|---|---|---|---|---|
| Dhiyaan in the composer (Ctrl+Enter queues) | user | null | null | null |
| `bb thread tell` outside any thread | user | null | null | null |
| `bb thread tell` inside a thread (`BB_THREAD_ID`) | agent | that thread | null | null |
| plugin send without a sender (worker board today) | **user** | null | plugin | the plugin |
| plugin send with a sender (`bb bots message` from a thread) | agent | that thread | plugin | the plugin |
| core notice (child finished, retry) | system | null | — | — |

His messages are `initiator: "user"`, no sender, no origin plugin (`isTyped` in `lib/message-lanes.ts`). A plugin send without a sender also says `initiator: "user"`, so `originPluginId` is what keeps the worker board out of his lane. A bare-CLI `bb thread tell` cannot be told from him. Every agent in a BB thread has `BB_THREAD_ID`, so in practice that is him at a terminal.

His words that this plugin sends for him also count as his: a bot start (his first message) and a failover resend of a prompt he typed. Both carry an agent-only `userWordsPart()` (`[user's own words]`). Only this plugin's sends with that part qualify; the same part from another plugin, or in visible text, does not.

## 2. Ordering

- **Rows dispatch one per turn, in queue order.** `groupWithNext` is false by default, and the drain starts the next row about 15 ms after `thread.idle` (run 4).
- **`reorder` moves a row before another** and leaves `groupWithNext` unchanged. Run 4 moved his row ahead of a held steer and an agent message. The agent log shows his row dispatching alone and first, then theirs.
- **A group boundary merges rows into one turn.** Passing `--group-boundary` to reorder (or calling `setGroupBoundary`) turns every row up to the boundary into one combined turn. In run 5, `h-3,h-1,h-2` arrived as one prompt. So the plugin never groups his rows. It groups only theirs (Chunking, below), and a reorder clears every group.
- `message.queued` fires 3–5 ms after the hook queues a row, long before the turn ends. The reorder can still lose a race when his message is queued just as a turn ends. The hook therefore also holds theirs while a typed row of his is waiting in the same thread.

## 3. Demoting a steer

The dispatch hook sees `attempt: "join-turn"` for every steer, including plain `bb thread tell`, whose default is steer. If it returns `wait`, core queues the row with `waitingOn: { kind: "plugin" }`, and the CLI prints "message queued (…reason…)". When the thread goes idle, core re-attempts the row by itself as a `start-turn`, about 13 ms later, with no `recheck` needed (run 3). A plain steer can therefore be demoted, and it is.

On an ACP agent, a steer is a `session/cancel` followed by a new prompt: the running turn stops. On Claude Code it is injected into the turn. Either way, a held steer never touches the running turn.

## What was built

- `lib/message-lanes.ts` (pure):
  - `isTyped`;
  - `lanePlan`, which puts his rows first with each lane keeping its order, and otherwise groups the leading run of one sender's rows into one turn;
  - `laneDecision`, the hook's answer;
  - `URGENT_REASONS` (`stop-work`, `blocking-question`, `conflict`) and `sendMode`.
- `lib/message-lanes-server.ts` keeps his waiting rows per thread from queue events. It applies `lanePlan` on every `message.queued`, `message.dispatched` and `message.cancelled` on the server and answers the dispatch hook from memory. It also calls `recheck` when one of his rows leaves the queue.
- The dispatch hook (`server.ts`) answers as follows:
  - his message, a composer-plugin submission, or a core notice: proceed;
  - any other steer: wait, unless it is this plugin's `bb bots message --urgent` with a listed reason, read from the agent-only part, never from visible text;
  - any other start: wait while one of his rows is waiting in that thread.
- `bb bots message <bot | thread ID> --urgent <reason>` sends with `steer-if-active`. A thread ID reaches any thread, such as a worker under an orchestrator; a bot's conversation given by thread ID is that bot's `--thread`. An unknown reason is refused before sending. The command prints what happened: "Steered into the running turn of …", "Started a turn in …", or "Queued for … behind N messages". The worker board sends through `sendMode(null)`.

## Acceptance on the dev instance

A 90-second turn in a bot's conversation. While it ran:
- an agent message in queue mode (`agent-3`);
- an agent message in BB's default steer mode (`agent-4`, held);
- a plugin message without a sender (`plugin-2`);
- then **his message, typed in the real composer** and queued with Ctrl+Enter (`his-2`);
- then `bb bots message Vega … --urgent stop-work` from the worker thread. `--urgent bogus` was refused first: "Unknown urgent reason "bogus". Use one of: stop-work, blocking-question, conflict."

![BB's Queue box: his message first, then the worker's, the held steer and the plugin message](BOT-49/queue-box.png)

```
16:32:15.137 prompt   long-turn
16:33:05.174 cancel   (the urgent steer joins the running turn)
16:33:05.366 prompt   urgent-1
16:33:05.600 prompt   his-2        ← his starts the next turn, alone
16:33:09.799 prompt   agent-3
16:33:09.986 prompt   plugin-2
16:33:10.214 prompt   agent-4      (the held steer)
```

In round 1, his composer Enter steered into the running turn ahead of three waiting messages, which followed after it.

Round 3 tested the two paths the first rounds never reached:
- **The gate.** Two agent rows were grouped so the reorder leaves the queue alone, with his bare-CLI row behind them. At idle the hook held the group ("Waiting behind your message"), and core went on to his row in the same drain, 14 ms later. The group dispatched after his turn with no manual step.
- **A move after another row.** Agent, his, agent, his were queued in one turn. The queue read his-b, his-d, agent-a, agent-c (the second move had a non-null previous row), and that is the order they dispatched.

### Rerun after review (`spikes/BOT-49/accept.sh`, [acceptance-rerun.log](BOT-49/acceptance-rerun.log))

One script sets up a fresh dev BB and runs six rounds. Every one passed:
1. **Bot conversation.** Theirs and his were queued during a turn, and the queue read his first. `--urgent bogus` was refused. `--urgent stop-work` printed "Steered into the running turn of Vega …". Dispatch order: urgent-bot, his-1, then agent-1 and the held agent-2 as one turn (same sender), then plugin-1 (no sender, so BB keeps it apart).
2. **Plain worker thread, no bot.** A plain `bb bots message <thread ID>` printed "Queued for thread … behind 1 message". `--urgent stop-work` printed "Steered into the running turn of thread …". Dispatch order: urgent-worker, his-2, fyi-worker.
3. **Gate and regroup.** A grouped agent pair had his-3 queued behind it. The move put his-3 first and cleared the group. His-3 dispatched alone, and the pair, regrouped, went as one prompt: `grouped-1,grouped-2`.
4. **Four rows.** Agent, his, agent, his dispatched as his-b, his-d, then `agent-a,agent-c` as one turn.
5. **Three agent messages, nothing of his:** one prompt, `chunk-1,chunk-2,chunk-3`.
6. **Two senders, two messages each:** two turns, `s-1,s-2` then `w-1,w-2`.

### Chunking (added after review)

Waiting messages from the same sender thread now go as one turn. BB already has this: a grouped prefix is dispatched as one prompt (run 5).

**BB groups one sender only.** BB refuses a group whose rows differ from the head row in `senderThreadId`, model, reasoning level, permission mode or service tier: "HTTP 409: Queued messages from different senders cannot be grouped" (`applyQueuedThreadMessageGroupBoundary` in bb-app 0.50.1). The same check runs for `reorder --group-boundary`. The first rerun's round 1 (an agent row, a sender-less plugin row and a held agent steer) hit it, and those three went one turn each. So no queue API can merge messages from two agents into one turn. That would take a BB change, or the plugin re-sending the rows as one combined message, which loses each row's own sender.

`lanePlan` uses what BB allows:
- When only theirs are waiting, it groups the leading run of rows that are ready (waiting, not scheduled for later) and match the head row's sender and options. It calls `setGroupBoundary`, whose expected prefix is the ids from the head through the boundary, in current order. Anything else gets a 409 (`spikes/BOT-49/group-probe.sh`).
- When one of his arrives, it moves his ahead. BB's reorder clears every group flag, so his go one turn each and theirs wait.
- When his dispatches, the handler groups theirs again. A row still dispatching blocks grouping, so it looks again every 500 ms, up to four times. On the dev instance his row had already left the list when `message.dispatched` arrived.
- A refused group (a 409 from a race) is skipped; the next queue event lays the queue out again.

An urgent message is never queued, so it is never grouped.

## An urgent message on a real harness (Claude Code)

On the scripted ACP agent, BB delivers a steer as `session/cancel` plus a new prompt. So the check was rerun with Claude Code (Haiku 5.5) on a dev BB on Doji, using `spikes/BOT-49/urgent-real.sh` (BOT-39's `dev.sh` with its own root and port, 127.0.0.1 only, and the machine's own Claude login through a directory link). Log: [urgent-real-claude.log](BOT-49/urgent-real-claude.log).

The lead's turn ran three 20-second shell commands. After the first finished, a sender thread sent three messages:
- a plain `bb bots message`, which printed "Queued … behind 0 messages";
- a plain `bb thread tell`, BB's default steer mode, which was held with "Bot and agent messages wait for the running turn to end";
- `bb bots message … --urgent stop-work`, which printed "Steered into the running turn".

The lead's event log:
```
  18   +23.5s turn=t5   command completed … output="step-1"
  24   +24.5s turn=t5   command started   (step-2)
  25   +25.9s turn=-    request … sender=thr_… "URGENT-1: st…"
  26   +25.9s turn=t5   input accepted     ← the urgent message enters the running turn t5
  27   +44.8s turn=t5   command completed … output="step-2"
  44   +49.6s turn=t5   agent says "Stopped before step 3, as requested. …"
  47   +49.7s turn=t5   turn/completed
  48   +50.1s turn=-    request … "PLAIN-1: whe…"   ← after the turn, the two plain ones together
  49   +50.1s turn=t7   turn/started
```
The urgent message was accepted into turn t5 while step-2 ran, and the agent stopped before step 3. The plain message and the held steer waited for t5 to end. They came from the same sender, so they then started one turn together (t7).

## Review fixes (BOT-57)

- **A lone held steer is released at idle.** BB's idle drain skips a row the plugin holds. So on `thread.idle` the plugin rechecks whenever one of its held rows is in the queue, even when no row of his is waiting.
- **His rows count however they entered the queue.** BB's queue-create endpoint writes a row without `message.queued`. So when theirs would start a turn, the hook reads the queue rather than trusting the event cache.
- **Only a turn he started is resent as his words.** A failover resend carries `userWordsPart()` only when the failed turn's original request was his (`isTyped`). A turn started by a bot, an agent or another plugin is resent in their lane.

Repros: `tests/bot57-review.test.ts`. The two that run BB 0.50.1's own queue code need `BOT57_BB_SERVER=<bb-app>/server/dist/start-server.js` and are skipped without it. `tests/message-lanes.test.ts` covers the same two rules on the fake host.

## Limits

- **Held steers can fall behind later rows.** Within the bot-and-agent lane, a held steer is re-attempted after rows that waited only on the busy thread (`agent-4` went after `plugin-2`). His lane is unaffected.
- **BB's Queue box can't show group labels.** The box is BB's. It already tells the lanes apart: agent rows carry "From <thread>", and a held row shows "Held by Bots Sidebar" with the reason. A plugin send without a sender has no "From" and looks like his; BOT-50 gives every plugin send a sender.
- **`bb thread tell` steers are held.** The urgent route into any thread is `bb bots message <thread ID> --urgent <reason>`. Dhiyaan can use Send now on a held row.
- **A failover resend was not run live.** It needs a real harness failure. Unit tests cover it: a resend of his turn goes ahead of agent and worker-board rows, and a resend of an agent's turn does not.
