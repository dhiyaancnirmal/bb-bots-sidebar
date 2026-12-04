# BOT-39 · Plugin-sent messages look like Dhiyaan typed them

**Question.** Can a plugin send a message whose input is entirely agent-only and still draw a centred line for it through `experimental_messageMetadata`?

**Answer: no.** On bb 0.50.1, the version live Doji runs, a message with only agent-only parts renders nothing: no bubble, and `messageMetadata` never mounts for it, so the line has nothing to attach to. The task's fallback was built instead: the visible text stays, and a quiet label above the bubble says who sent it.

## Evidence

A throwaway probe plugin (`spikes/BOT-39/probe/`, first version) sent three shapes through `bb.sdk.threads.send` into one Claude Code thread on a dev BB (`spikes/BOT-39/dev.sh`, bb-app 0.50.1, port 47391), and drew `initiator` and `id` above every user message:

| Send | What the timeline shows |
|---|---|
| visible text only | a right-aligned user bubble, `initiator=user` |
| agent-only parts only | **nothing**: no bubble, no metadata line. The agent still got it and replied. |
| visible + agent-only | a right-aligned user bubble, `initiator=user` |
| visible + agent-only, with `senderThreadId` | BB's own left-aligned "Message from [thread]" row, `initiator=agent` |

![Probe: the agent-only send between "Visible text: probe" and "ok" draws nothing](BOT-39/probe-send-shapes.png)

So:

- **A send with a sender thread is already fine.** BB attributes it itself. `bb bots message` from inside a bot's conversation passes `senderThreadId`, so a bot-to-bot message shows as "Message from <the sender's thread>", not as Dhiyaan's. The task's Cause section says plugin sends carry no sender; that holds for the worker board and for `bb bots message` run from a bare CLI, not for bot-to-bot messages.
- **A send without a sender reads as the user's.** It is `initiator: "user"`, the same as a message Dhiyaan types. The metadata context gives no origin plugin and no text.
- **The event behind the message identifies it.** BB's id for a user message is `<threadId>:user-seed:<seq>`, and that seq is the message's `client/turn/requested` event, which records `originPluginId`, `initiator`, `senderThreadId` and the full input, agent-only parts included.

## What was built

- `plugin_message_labels` (keyed by message id) reads that one event and labels it only when all of these hold: it was this plugin's send (`originPluginId`), BB shows it as the user's (`initiator: "user"`, no sender), and it has an agent-only text part starting with the worker board's or the bot message's marker (`lib/plugin-messages.ts`). Dhiyaan can't type an agent-only part, and the plugin's own sends of his words (bot starts, failover resends) have no marker, so none of his messages are ever labelled. Anything unexpected labels nothing.
- `components/plugin-message-label.tsx` draws one line above the bubble: "Worker board · automatic", or "Sent with bb bots message" for a bot message without a sender. It is 12 px, muted and end-aligned, like BB's own metadata.
- The sends themselves are unchanged.

## On the dev instance

Real harness replies (Claude Code, Haiku 5.5), rendered on Doji's Radeon Vega 8 in headless Chromium:

| | Main timeline | Embedded `ThreadChat` |
|---|---|---|
| Worker board (the real 09:30 sweep) | ![](BOT-39/worker-board-main.png) | ![](BOT-39/worker-board-embedded.png) |
| `bb bots message` from a bare CLI | ![](BOT-39/bot-message-cli-main.png) | ![](BOT-39/bot-message-cli-embedded.png) |
| `bb bots message` run by Fixer's own turn | ![](BOT-39/bot-message-from-bot-main.png) BB's own row, no label | |

## Reproduce

```sh
spikes/BOT-39/dev.sh up
spikes/BOT-39/dev.sh install spikes/BOT-39/probe   # embedded ThreadChat page
spikes/BOT-39/dev.sh install .                      # this plugin
~/scratch/bot39/dev/bin/tbb plugin install builtin:tasks --yes
# a lead thread, a worker spawned with --parent-thread <lead>, a task with the worker attached
# and the his-call label: the next :00 or :30 sweep sends "Worker board · Holding" to the lead.
node spikes/BOT-39/shot.cjs <thread url> <out.png>  # headless Chromium on the Radeon GPU
spikes/BOT-39/dev.sh down
```
