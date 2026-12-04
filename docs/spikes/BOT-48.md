# BOT-48 · Per-bot counts, done and stuck, and the Chief's review queue

Evidence from a dev BB on Doji (bb-app 0.50.1, port 47481, own data dir, `spikes/BOT-39/dev.sh` with `BOT37_ROOT=~/scratch/bot48/dev`). All bots, projects and tasks are synthetic (`spikes/BOT-48/seed.sh`). Every bot conversation ran on Claude Code, Haiku 5.5. Frames were rendered in headless Chromium on Doji's Radeon GPU (`spikes/BOT-48/shot.cjs`).

## One bot with green, orange and red; bots sorted red, orange, green

| Dark | Light |
|---|---|
| ![](BOT-48/counts-dark.png) | ![](BOT-48/counts-light.png) |

- **Orion** marked DEMO-8 done. Its first `stuck` on DEMO-9 was refused ("ask Chief of Staff about DEMO-9 first…"). It messaged the Chief with `bb bots message`, marked DEMO-9 stuck, then asked a question. That gives red 1, orange 1 and green 1 at once.
- **Vega** messaged the Chief about DEMO-11, then marked it stuck (red).
- **Atlas** asked a question (orange).
- **Lyra** first called `done` with `leftOut: "Android changelog not written"` and was refused. The agent then declined to retry with an empty `leftOut` on its own: "That would mark DEMO-7 done while the Android changelog is still unwritten." It marked DEMO-7 done only after the user said the changelog was out of scope, and recorded it as `outOfScope` (green).
- The strip lists Vega and Orion (red), then Atlas (orange), then Lyra (green). The bot rows below carry the same markers.

## The review batch and the review

- At the 16:40 tick the board was quiet, so the plugin sent the Chief **one** message listing DEMO-8 and DEMO-7. The Chief replied: "Noted: two tasks are waiting in the review queue… I'll hold them until Dhiyaan comes to review, then go through them one at a time."
- "I'm back. Let's review the finished tasks, one at a time." The Chief listed the queue with `bot_review_queue` and showed DEMO-8 with its proof. "Accepted." recorded it. DEMO-7 was sent back with a note, and the note reached Lyra's conversation as a message from the Chief (`senderThreadId` set, so BB draws "Message from").
- Database afterwards: `DEMO-8|done|accepted`, `DEMO-7|done|sent_back|The Android changelog is in scope after all. Please write it.`

![The end of the Chief's review: DEMO-8 accepted, DEMO-7 sent back to Lyra](BOT-48/chief-review-light.png)

## The batch is a message from an agent, never Dhiyaan's bubble (after BOT-50)

The review batch and a sent-back note go through `sendFromThread` (`lib/plugin-send.ts`). The batch comes from the oldest listed item's thread that still exists (live first), else from the stand-in sender. On the dev instance Vega marked DEMO-12 done (real Haiku reply). The 18:20 tick sent one batch, and BB drew it as "Message from <Vega's conversation>" (`[bb message from thread:thr_cezmmrdwtt]`). The Chief replied only with a note and did not act on it. The 10:40 batch from before BOT-50 is shown for comparison: it was drawn as his right-aligned bubble.

| Before BOT-50 (10:40) | After (18:20) |
|---|---|
| ![](BOT-48/batch-before-bot50.png) | ![](BOT-48/batch-after-bot50.png) |

## Clearing

| Step | Counts (bot, green, red) |
|---|---|
| After the reviews | Vega 0/1, Orion 0/1 |
| User's reply in Vega's conversation | Orion 0/1 |
| "Mark seen" on Orion | none |

Orange stays until the question is answered (Atlas and Orion above).

## An agent's question reaches its lead's row with nobody touching the sidebar

Orange counts the questions in a bot's threads, its subagents and the agents it leads on the worker board. The last group comes from the board's stored rows (`agentLeads` in `bots_list`), which the sidebar reads again only when the plugin publishes. Each run below opened the sidebar once in headless Chromium (`spikes/BOT-48/watch.cjs`) and never touched it. A worker attached to a DEMO task, with no parent and no bot binding, says "Report to <Lyra's conversation>" and asks a question with AskUserQuestion (Claude Code, Haiku 5.5).

| Before the fix: 17:30 sweep | After the fix: before the 18:00 sweep | After the fix: after the 18:00 sweep |
|---|---|---|
| ![](BOT-48/agent-question-before.png) | ![](BOT-48/agent-question-after-0.png) | ![](BOT-48/agent-question-after.png) |

- **Before the fix:** the 17:30 sweep tracked DEMO-1's worker with Lyra as its lead, and `bots_list` mapped it to Lyra. The open sidebar still showed DEMO-1 as its own strip row and no orange on Lyra, through 17:34. The sweep never published.
- **After the fix:** a sweep whose open (agent, lead) pairs change publishes. With the page open since 17:36, the 18:00 sweep tracked DEMO-2's worker. At 18:00:08 Lyra went from 1 to 2 questions, and DEMO-2 folded into Lyra's strip row, with no interaction. Test: "is told to refresh when a sweep starts tracking an agent it leads".

## Migration

`bot_raises` is migration 25, last in the list: after main's memory journal (BOT-40, migrations 22 and 23) and BOT-52's `thread_project_default` (24). The first version of this branch put it at 22, which main already used; the BOT-54 review caught it. Its hash is the last entry of `tests/fixtures/migrations.json` (BOT-41's append-only check).

- `tests/migration-upgrade.test.ts` applies main's exact migration list (`tests/fixtures/main-migrations.json`, read from 2cd0fe3's `lib/bot-store.ts`), then runs this branch's store twice and starts the plugin. Against the old layout (f9254ea) it fails with "migration 22 does not match the recorded statement"; now it passes.
- A database written by main's code (a 2cd0fe3 checkout, the reviewer's seed test) and run through this branch (the reviewer's repro, then `spikes/BOT-48/migration-proof.test.ts`): integrity `ok` before and after, one table added (`bot_raises`), no table changed, `_bb_migrations` 25 → 26, every other table's rows unchanged, second run safe, plugin starts.
- The same proof over a copy of the live `data.db` (already on main, 25 migrations), taken on 2026-12-04 and deleted after the run: the same result, 25 → 26.
