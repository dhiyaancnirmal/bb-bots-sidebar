# BOT-ONE · Spike: one conversation per bot, full scrollback

**Question.** Can a timeline row in a new thread render the full transcript of one or more earlier threads (messages, tool calls, long outputs), completely, at acceptable speed, with scrolling that feels native?

**Answer: yes, but not through `experimental_timelineRenderer`.** A plugin cannot add a timeline row to a Claude Code, Codex or Devin thread. What works is a different slot that sits inside the same native timeline: `experimental_messageMetadata` with `placement: "above"`, mounted on the new segment's first user message (the handoff). It renders each earlier segment with BB's own `ThreadChat variant="timeline" layout="document"`, oldest first, with a divider after each one. On the dev instance a 223-turn chain (200 + 20 + 3, with ten 2,000-line command outputs) shows in full in the newest thread's own view at `/projects/<p>/threads/<id>`. That view is Home, not a plugin page.

![The divider between two segments, inside the newest segment's own thread view](BOT-ONE/divider.jpg)

## Why the timeline-row route is closed

These are read from the SDK's doc comments in both 0.6.157 (this repo's pin) and 0.6.214 (latest on npm today). No negative test was built.

- `PluginTimelineRendererRegistration` renders only "its own extension item kinds (`"<pluginId>/<name>"`, where `<pluginId>` is this plugin), and `"tool"` for the generic tool items of the providers this plugin registered". Core kinds, including message, command and delegation, "always use the core renderers".
- Extension items are emitted only by a provider's bridge: `PluginProviderDeclaration.extensionKinds` is "Extension kinds this provider's bridge may emit … The server validates extension payloads against these schemas at ingest". The payload doc comment on `PluginTimelineRendererProps.payload` says the same: "an extension item's payload (validated against the plugin's declared schema at ingest)". Bots run on Claude Code, Codex and Devin, whose bridges are not ours.
- `ThreadsArea` has no call that appends an item to another provider's thread. Its write calls are send, spawn, fork, compact, update, retry, edit message and metadata.
- `fork` cannot cross harnesses: it clones the source's provider session (BOT-5: `Cannot fork: source has no active session to clone`).
- `experimental_threadHeaderRow` sits between the header and the timeline and does not scroll with it. A message directive renders only in assistant Markdown, and the handoff is a user message. `experimental_threadRail` is a side column. A content script has no SDK and sees only the thread on screen (BOT-3, route 3).

## What was run

Everything ran on Soji, bound to `127.0.0.1`, with synthetic content only. The dev instance was `spikes/BOT-2/dev.sh` with `BOT2_ROOT=/dev/shm/dnirmal/BOT-ONE/dev` and `BOT2_PORT=47371`, `bb-app@0.50.1`, the same version as the live server. Nothing was installed on the live server.

- **Spike plugin** `spikes/BOT-ONE/bb-plugin-botone` (id `botone`, never `bots-sidebar`).
  - `server.ts` stores the segment links (`bb botone link <from> <to> <label>`). Its `chain_get` RPC returns the earlier segments, oldest first, and the id of the thread's first user message, taken from `threads.conversationOutline({ role: "user" })`.
  - `app.tsx` registers `experimental_messageMetadata({ placement: "above" })`. The component renders only on that first message, and only outside a history block. A React context marks nested `ThreadChat`s, so a segment's own handoff does not render history a second time. Measured: one history block, two dividers.
  - The plugin also has a comparison page that puts the same stack in `leadingContent` (`/plugins/botone/page/<thread>`). I did not measure it, because the native route answered the question.
- **Scripted agent** `spikes/BOT-ONE/fake-acp-agent.mjs`, extended from BOT-3's. `TURN-<seg>-<n>` gives a reply carrying a tag, a file read and, with `LONGDEMO`, a command with 2,000 lines of output. `FASTDEMO` streams without delay. Session ids are unique per process.
- **Seed** `spikes/BOT-ONE/seed.sh`:
  - SegA (Alpha agent): 200 turns, and every 20th turn has the long output.
  - SegB (Beta agent): 20 turns.
  - SegC (Alpha agent): 3 turns. Its first message stands in for the handoff.
  - Links A → B ("Alpha → Beta · handoff") and B → C. Seeding took 4 min 9 s.
- **Browser.** BB's headless browser on the same machine (`bb browser-automation`, local backend), 1440x900. It used real wheel events (`mouse.wheel`) and counted turn tags in `document.body.innerText`. The scripts are in `spikes/BOT-ONE/` (see Reproduce).

## Measurements

| Check | Result |
|---|---|
| **Open SegC (223-turn chain)** | Live segment's text present at 373 to 539 ms. History present at 1,067 to 1,474 ms (3 runs, from `goto`). Opens at the bottom of the live segment. |
| Baseline: open SegA alone in its own view | 521 ms to its first reply text |
| **Completeness** | Wheeling up (600 px every 120 ms) reached SegA turn 1. All 200 SegA turns were seen, 0 missing. SegB's 20 and SegC's turns were also present. |
| Time to wheel to the very top | 7.1 s for the chain in SegC, against 6.3 s for SegA alone in its own view. The per-turn cost is the same. |
| Paging and virtualisation | Each embedded segment first shows its last ~9 turns and loads older pages as you scroll up. Scroll height grew 7,076 → 33,570 px while `scrollTop` held at about 5,500, so the anchor holds and nothing jumps. DOM peaked at about 2,550 nodes (SegA alone: about 2,100), so off-screen rows are virtualised. |
| **Long outputs** | Turn 20 → "Worked for" → "Explored 1 file, ran 1 command" → "Ran npm run dump" shows all 2,000 lines and the end marker in BB's own command box, which scrolls internally (90,912 characters in the DOM). There was no truncation notice. |
| Tool calls | Same disclosure rows as a native thread: file read and command, collapsed under "Worked for". |
| Live turn on SegC while the history is mounted | The reply streamed in, the history stayed mounted (no remount event) and the view stayed pinned to the bottom (0 px from the end). |
| Look | BB's own rows, bubbles, disclosures and command box all the way up, because it is BB's renderer. The only plugin pixels are the divider. |

![The newest segment opened: SegB's last turn, the divider, then SegC](BOT-ONE/open-200-turns.jpg)

![Wheeled to the top inside SegC's view: SegA turn 1](BOT-ONE/scrolled-to-top.jpg)

![A 2,000-line command output from SegA, expanded inside SegC's view](BOT-ONE/long-output.jpg)

![A live turn on SegC with the history mounted above](BOT-ONE/live-turn.jpg)

## Limits and costs for the build

1. **The slot is experimental.** `experimental_messageMetadata` is listed in `docs/api_to_audit.md`. A BB release could change it, so pin the SDK and keep a fallback (below).
2. **It needs a first user message.** History appears once the new segment has its handoff message, and it sits above that message. The handoff text is visible as a user bubble. With a 32,000-character handoff that is a very tall bubble. The build should send a short visible prompt and put the long summary somewhere the agent reads but the timeline folds. Whether BB's `agentContextSeed` or an attachment can do that is unverified.
3. **One RPC per mounted message.** The component asks `chain_get` for every message the outer list mounts. The build should cache the chain per thread (one query per thread, invalidated on switch) and return early for threads with no earlier segment.
4. **Search and outline cover only the live segment.** BB's thread rail outline and `conversationOutline` list the current thread's messages. Earlier segments are in the DOM only while they are near the viewport, because of virtualisation.
5. **Payload and size caps don't apply.** The extension payload and its length-capped `presentation.detail` are not used. Each embedded segment pages through BB's own timeline window.
6. **Not run:** dark theme, real Claude, Codex or Devin bridges (no credentials on this machine), more than three segments, and a split pane. Dark and light frames belong to the build's frame pass. Real-harness streaming stays as BOT-3 left it: not checked on this rig.

## Fallback if the slot goes away

The best fallback is a **"Show earlier" control** in `experimental_threadHeaderRow` (fixed under the header). It opens the earlier segments in the right panel as the same stacked `ThreadChat` timeline. It loses the single scroll but keeps the full content. BOT-3's hybrid plugin page (history in `leadingContent` of a full `ThreadChat`) gives the single scroll, but on a plugin page, which conflicts with BOT-14's "bot threads open in Home". The comparison page in the spike plugin is that layout.

## Options for the coordinator

| Option | Single scroll in Home | Cost |
|---|---|---|
| **A. `messageMetadata` above the handoff (measured here)** | Yes | Experimental slot. Handoff bubble needs folding. One cached RPC per thread. |
| B. Header-row "Show earlier" opening a panel | No, two scroll areas | Stable-ish slots (header row and panel). An extra click. |
| C. Plugin page with history in `leadingContent` | Yes, but not in Home | Contradicts BOT-14. Two ways to open a bot thread. |

Recommendation: **A, with B as the fallback** behind the same chain RPC. Both use BB's renderer, so the history looks and behaves like the live thread.

## Other findings for step 2

- Model and reasoning changes in place: `bb thread tell` (and so `threads.send`) takes `--model` and `--reasoning-level` per message. `threads.update` exists too. No new segment is needed.
- Compaction: `threads.compact` exists, and `bb thread tell --compact-first` compacts an idle thread and then sends. That supports the cold-cache policy without a new segment.

## Reproduce

```sh
export BOT2_ROOT=/dev/shm/$USER/BOT-ONE/dev BOT2_PORT=47371
spikes/BOT-2/dev.sh up
spikes/BOT-2/dev.sh install spikes/BOT-ONE/bb-plugin-botone
TURNS_A=200 TURNS_B=20 spikes/BOT-ONE/seed.sh        # prints A, B, C thread ids and the project id
export BOTONE_SID=$(bb browser-automation open --backend local --headless --machine "$(hostname -f)" --thread "$BB_THREAD_ID" --json | node -pe 'JSON.parse(require("fs").readFileSync(0)).id')
M=spikes/BOT-ONE/measure
$M/run.sh $M/onboard.js                                   # click through the first-run guide
# navigate the page to /projects/<P>/threads/<C>, then:
$M/run.sh $M/wheel2.js SHOTNAME=chain DELTA=600 PAUSE=120  # wheel to the top, tally SegA turns 1..200
$M/run.sh $M/long.js TURNTAG=TURN-SegA-20 DIR=600 SHOTNAME=long20 && $M/run.sh $M/drill.js
bb browser-automation close "$BOTONE_SID"; spikes/BOT-2/dev.sh down
```

The live-turn probe was a one-off: open SegC, run `tbb thread tell <C> "TURN-SegC-4 …"`, and sample the history count and distance from the bottom every 250 ms.
