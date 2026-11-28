# BOT-5 · S3: harness switch through BB's own handoff

**Question.** Can the plugin switch a bot's conversation to another harness by reusing BB's own composer handoff, and keep it one conversation?

**Answer: yes, with two corrections to what we assumed.**

1. **BB's handoff carries no history and no link.** The composer's "Hand off to new thread" creates an ordinary new thread whose first message is the text `Continue from @thread:<id>` plus a thread mention. It sets no `sourceThreadId`, no `parentThreadId` and no `originKind`, and the new agent receives only that literal text. The only "link" is the mention in the first message. **This corrects `docs/spikes/BOT-3.md`**, which says the composer handoff sets `sourceThreadId`.
2. **The plugin must build the history itself.** OpenBot's handoff carries about 32,000 characters of recent history and work log; BB's carries none. The spike ports OpenBot's builder (`spikes/BOT-5/bb-plugin-bot5/handoff-packet.ts`) and puts its output after BB's `Continue from` line. That keeps BB's own recognisable shape, and Tobi's `routeNewThread` binds the new thread to the same bot.

| Question | Answer | Evidence |
|---|---|---|
| Which call does the handoff make? | A plain create-thread request (`threads.spawn` from a plugin, `bb thread spawn` from the CLI). | App bundle: `vp()`, `xp()`, `Cp()` in `thread-detail-*.js` of `bb-app@0.50.1`. |
| What does it set? | `environment: reuse(source)`, `input` (the text and the mention), model, provider, `startedOnBehalfOf: null`. **Not** `sourceThreadId`, `parentThreadId` or `originKind`. | `Cp()`; rig run below. |
| What does the new thread receive? | The first message as written, after BB's own system block. Nothing else. | Echo agent dump, below. |
| Can a plugin add a structural link? | **No.** `sourceThreadId` alone is rejected (`HTTP 400: sourceThreadId requires an originKind`). With `originKind: "fork"` it is rejected too (`Cannot fork: source has no active session to clone`): a fork clones the source's provider session, so it cannot cross harnesses. | `bb bot5 switch --link source` and `--link fork`. |
| Does Tobi's `routeNewThread` keep a handoff with its bot? | **Yes**, for the native text and for plugin-spawned handoffs, with one gap (below). | Rig runs below, with a discriminating setup and two negative controls. |
| Does OpenBot's builder port? | Yes. Same 32,000 budget, 24,000 recent, 4,000 older (600-character excerpts), 2,000 work steps, 2,000 header. | `handoff-packet.ts`, 11 tests. |
| Real Claude to Codex? | **History: yes**, on the live server (Haiku 5.5 to GPT-6.2-Sol, answered from the packet). **Binding on that real pair: not shown**, because the bots plugin is not installed on live (`unknown plugin "bots-sidebar"`) and must not be. | Demos A and B below. |

## 1. The handoff path in BB

Source: the app bundle of `bb-app@0.50.1` (installed by BOT-3's `up.sh`; the copy under `bots-research/src/bb-app` has no server or web app, only the Electron shell) and the SDK 0.6.205 declarations.

- `vp(e)` builds the draft: text `Continue from @thread:<id>` and one `thread` mention (`label` = the source title).
- `xp(e, draft)` prepends that block to whatever the user typed, separated by a blank line. `Sp` and `Op` remove the block from the draft again, so the composer shows only the user's own text.
- `Cp({draft, execution, seed, sendAt})` builds the request: `environment: {type: "reuse", environmentId}` (or `project-default`), `executionInputSources` (all `explicit`), `input`, `model`, `permissionMode`, `projectId`, `providerId`, `reasoningLevel`, optional `serviceTier` and `sendAt`, and `startedOnBehalfOf: null`. That is the whole link.
- A fork, by contrast, sends `originKind: "fork"`, `sourceThreadId` and `sourceSeqEnd`.
- The SDK's `threads.spawn` takes the same `CreateThreadRequest`, so a plugin can send exactly this request. `bb guide threads` says the same: a handoff is `bb thread spawn` with `--prompt 'Continue from @thread:ID ...'`.
- The composer handle's `submit` and `setSelection` can start the native handoff from a plugin's own composer, as the picker does. The draft is what the user types, so it is a way to open BB's handoff, not to attach a plugin-built packet. (Not run.)

The agent receives the first message verbatim. On the rig, an echo agent recorded the whole prompt: BB's system block (11,918 characters here, mostly the skills list) comes first, then `Continue from @thread:thr_pfe8ya6x6u` and the user's text. The mention is not expanded.

## 2. Routing: does a handoff stay with its bot?

Setup on the throwaway rig (BB `0.50.1`, Tobi's plugin built from this checkout, ACP echo agents Alpha and Beta, made-up content): bot **Yuri** owns nothing; bot **Xena** owns project `proj_u6tu57sbf9`. Without handoff detection a new thread in that project would go to Xena (the project default), so the test discriminates.

| Thread | How it was made | Expected without handoff logic | Bound to |
|---|---|---|---|
| `thr_pfe8ya6x6u` (A) | assigned to Yuri before the test | – | **Yuri** |
| `thr_s39zsuhs8e` (H) | CLI spawn, first message `Continue from @thread:<A>` + question | Xena | **Yuri** |
| `thr_r2n6sff525` (control) | `@thread:<A>` mid-message, then "Continue from…" not at the start | Xena | Xena |
| `thr_gb5mdry6kh` (control) | "Please read this first." then `Continue from @thread:<A>` on a later line | Xena | Xena |

Order, in a second project with no owner (`proj_gmsq6rxe97`), so only the handoff can bind:

| Step | Yuri's `threadOrder` |
|---|---|
| A2 `thr_xmvababbzt` assigned first | `[A2]` |
| H4 `thr_zezibtwecq` handoff of A2 (Beta) | `[H4, A2]` |
| H5 `thr_qyk7p4fdcd` handoff of H4 (Alpha) | `[H5, H4, A2]` |

Each switch lands directly before the thread it continues, so a handoff of the main becomes main. `bb bots list` showed Yuri's `mainThreadId` follow it.

**Gap found.** `routeNewThread` returns early for a thread whose `originPluginId` is the bots plugin, and `conversation_create` binds the thread to the `botId` it is given but does not place it in `threadOrder`. I ran that path on the rig: `conversation_create` with the packet text created `thr_uv49928uvp`, bound to Yuri, **absent from `threadOrder`**, with Yuri's main unchanged (still `thr_d8r66tqvfk`). A switch started from the bots page must therefore place the new thread before the source itself (an `adoptInherited(..., placeBefore)` call, or a `replaces` field on `conversation_create`). Two more things to keep in mind:

- Placement works only when the source is already in `threadOrder`; with an unplaced source the new thread sorts newest-first, which is the same slot in practice.
- `routeNewThread` reads the source from `titleFallback`, which BB truncates (about 80 characters). The lead line `Continue from @thread:<id>` is short enough today. Keep it first.

The link has no structural form, so **the plugin must store each switch itself** (from, to, kind manual/automatic, reason, time). That is the seam data BOT-3's route 1 reads. As a fallback the chain can be rebuilt from the threads alone: each switched thread's first message starts with `Continue from @thread:<previous>` (the spike's chain walk does this).

## 3. The packet

`spikes/BOT-5/bb-plugin-bot5/handoff-packet.ts` is a pure function over messages, a port of OpenBot's `renderProviderHandoff` (`src/backend/agent/handoff-history.ts`, `HANDOFF_CHARACTERS = 32_000`).

| Part | Budget | OpenBot | Spike |
|---|---|---|---|
| Whole packet | 32,000 | `HANDOFF_CHARACTERS` | same, throws if exceeded |
| Header | 2,000 | `HEADER_CHARACTERS` | same |
| Recent messages | 24,000 (plus unused steps budget) | `RECENT_CHARACTERS` | same |
| Older messages | 4,000, 600 characters each | `OLDER_CHARACTERS` | same |
| Window read | newest messages until about 28,000 characters (recent + older) | `readHandoffHistory` | same; older ones are reachable only through the pointer |
| Work steps | 2,000, 1,000 per entry | `STEPS_CHARACTERS` | same |
| Latest user and assistant message | always kept, up to 8,000, then expanded with spare budget | yes | same |

Differences, on purpose:

- **Pointers.** OpenBot tells the next agent to call `history_read`. BB has no such tool, so every message carries a `[@thread:<id>#msg=<seq>]` label and cut text points at `bb thread log <id> --message <seq>`. `<seq>` is the timeline row's `messageSeq` (user and assistant rows both have it); `seq` does not exist, and a first draft that used the row `id` produced dead pointers. Checked: `bb thread log thr_9ymy9s5f44 --message 150` and `thr_d8r66tqvfk --message 9` print the right messages on the rig, and `--message 1`, `31`, `36` and `44` on the live Claude thread.
- **Input.** `adaptTimeline` turns BB's `threads.timeline` rows into messages, and folds each turn's work calls into one-line steps (OpenBot reads captured provider work steps). Checked on a rig thread that ran real tool calls (BOT-3's `fake-acp-agent`): the packet's work log read `- Read file: greeter.ts` and `- Ran command: npm test`. Claude and Codex rows were not read through the SDK. The live demo driver maps the raw event log instead, because the live server must not get a plugin.
- **Chains.** A switched thread's first message holds the previous packet. `stripHandoff` keeps only what the user typed, and the plugin walks `Continue from` links back (up to 8 threads), so packets never nest. Before this fix a switch of a switch produced a 30,589-character packet from a two-message thread; the walk gives 44 messages across 3 threads and a 26,857-character packet (after the 28,000-character window was added; 29,943 before).
- **No secret redaction.** OpenBot calls `redactSecrets`, from its logging package. The plugin must add one before it ships.
- **Order of text.** `Continue from @thread:<id>`, blank line, packet, then `--- current message ---` and the user's message. BB's own thread view shows the first message as written, packet included, so the bot page's renderer should hide the block (BOT-3 route 1 draws its own rows).

What the packet cannot do: facts only in the oldest turns are cut. A made-up code word in turn 1 of a 24-turn thread did not survive (`OSPREY-11` absent from the 29,943 characters), as in OpenBot ("Excerpts are not a complete summary"). The pointer lets the agent fetch them. A bot's MEMORY.md is the right place for facts that must survive.

Tests (`npx vitest run --config spikes/BOT-5/vitest.config.ts`, 11 pass): empty input, short thread kept whole, 120 messages of 1,500 characters stay within 32,000 and keep the newest, one 100,000-character message is cut with a pointer, no split surrogate pairs, the prompt starts with BB's line, chain stripping, no nesting, a chain stays within budget.

## 4. Demo A: rig, binding and chain (no credentials)

The rig is `bb-app@0.50.1` on `127.0.0.1:47351` with its own data dir (`BOT3_PORT` is new in `up.sh`: two spikes shared 47301, and BOT-4's CLI calls reached this rig for about ten minutes; its `customAgents` write was undone). The spike plugin `bot5` (`bb bot5 switch`) reads a thread's timeline, builds the packet and spawns the new thread. Source thread `thr_9ymy9s5f44` is a long Alpha thread (user messages of about 3,000 characters, 40 messages recorded), bound to Yuri.

| Step | Thread | Provider | Bound to | `threadOrder` (head) |
|---|---|---|---|---|
| source | `thr_9ymy9s5f44` | acp-alpha | Yuri | `[thr_9ymy9s5f44, …]` |
| switch 1 | `thr_qg62aiuzkj` | acp-beta | **Yuri** | `[thr_qg62aiuzkj, thr_9ymy9s5f44, …]` |
| switch 2 (of the switch) | `thr_d8r66tqvfk` | acp-alpha | **Yuri** | `[thr_d8r66tqvfk, thr_qg62aiuzkj, thr_9ymy9s5f44, …]` |

Switch 1 (before the 28,000-character window was added): 40 source messages, packet 29,510 characters, first message 29,610. The echo agent received exactly 29,610 characters after BB's 11,918-character system block. New threads carry `parentThreadId: null`, `sourceThreadId: null`, `originKind: null`, `originPluginId: "bot5"`.

## 5. Demo B: real Claude to Codex, on the live server

A Claude thread and its switch, both made-up content, no tools, medium reasoning, archived afterwards. The driver is `spikes/BOT-5/live-switch.mjs` (same builder, event log in place of `timeline`, `bb thread spawn --prompt-file`).

| | Thread | Provider and model | Notes |
|---|---|---|---|
| Source | `thr_z7rx7u7diz` | claude-code, `claude-haiku-5-5` | 2 turns: code word KESTREL-31, ticket 4471, city Lisbon |
| Switch | `thr_4xyzhkfe3f` | codex, `gpt-6.2-sol` | 4 source messages, packet 1,295 characters, first message 1,486 |

The Codex thread ran no tool items (its event log holds one `agentMessage` item and nothing else). Asked "What are the code word, the ticket number and the city from the earlier conversation?", the Codex thread answered: *"The code word is KESTREL-31, the ticket number is 4471, and the city is Lisbon."* That proves the history arrived across harnesses. Its fields: `parentThreadId: null`, `sourceThreadId: null`, `originKind: null`; its first message starts `Continue from @thread:thr_z7rx7u7diz`.

**Binding before and after on a real Claude to Codex pair is not shown.** The acceptance asks for it, but the bots plugin is not installed on the live server (`bb plugin rpc call bots-sidebar bots_list` there answers `unknown plugin`), the brief forbids installing it, and the rig has no credentials. So the evidence is split: binding and order on the rig (section 4, same first-message shape), and the harness change with history on live. The coordinator should rule whether that meets the line. Both live threads were created in the project's default environment, which is a worktree on the Mac, not on this machine; both environments report `destroyed` after archiving. I did not check the Mac's branch refs (`bb/bot-5-demo-switched-to-codex-thr_4xyzhkfe3f` was created).

## 6. What BOT-9 builds from this

1. `switchHarness(threadId, target)` in the plugin: read the timeline, build the packet, spawn with the bot's own request defaults, **then place the new thread before the source and store the link** (kind, reason, time). The link store feeds the switch marker (BOT-3).
2. Keep `Continue from @thread:<id>` as the first line, so BB's mention link, the "Continue from" display logic and `routeNewThread` still work. Automatic switches (usage limit) use the same function with `reason: "usage limit"`.
3. Put `redactSecrets` in front of the builder; hide the packet block in the bot page's renderer.
4. Add a `placeBefore` to `conversation_create` (or a `replaces` field), because that path binds without placing.
5. Keep BOT-3's hybrid in mind: the live thread is the newest in the chain; older threads render as history.

## Not settled

- Real-provider timeline rows: the builder read `threads.timeline` rows from the rig's ACP threads, and raw events on live. Claude and Codex rows (work-call labels, commentary inside turns) were not read through the SDK.
- The largest first message BB accepts: 30,023 characters went through the SDK and a 1,486-character file through `--prompt-file`. No limit was probed.
- Automatic switches (a provider failing mid-turn) were not run.
- BB's own composer handoff on the rig: the web UI was not driven. The path is read from the bundle and reproduced with the same first-message shape through spawn.
- The brief says the switch is "linked the way BB's composer handoff links threads". That link does not exist (section 1); the link has to be the plugin's own record plus the mention.

## Evidence files

`docs/spikes/BOT-5/`: `rig-switch-1.json`, `rig-switch-2.json` (the second is the first switch's successor, run before the chain fix), `live-switch.json`, `received-prompt-head.txt` (what the agent received, system block skipped), `rig-state.txt` (bots, order, bindings and thread fields after the runs). All content is synthetic.

## Reproduce

```sh
export BOT3_ROOT=/dev/shm/$USER/BOT-5 BOT3_PORT=47351
spikes/BOT-3/up.sh start                       # throwaway server; CLI at $BOT3_ROOT/bin/tbb
T=$BOT3_ROOT/bin/tbb
$T plugin config provider-acp set customAgents '[{"id":"alpha","displayName":"Alpha","command":"node","args":["<repo>/spikes/BOT-5/echo-acp-agent.mjs","Alpha"]}, ...]'
(cd <repo> && npm ci && $T plugin build && $T plugin install . --yes)                      # Tobi's plugin
(cd <repo>/spikes/BOT-5/bb-plugin-bot5 && npm install && $T plugin build && $T plugin install . --yes)
$T plugin rpc call bots-sidebar bot_create --input-file bot.json
$T bot5 switch <thread> --provider acp-beta --model demo-1 --message "..." [--dry-run]
node --experimental-strip-types spikes/BOT-5/live-switch.mjs <thread> --project <id> --provider codex --model gpt-6.2-sol
npx vitest run --config spikes/BOT-5/vitest.config.ts
spikes/BOT-3/up.sh stop
```

## Findings that came from the earlier Devin attempt (`thr_6ap8au8bi7`)

Little survived. Its session shows it read the repo docs and found that `bb thread fork` clones the same provider's session, so a cross-harness handoff is a new thread plus a `Continue from @thread:…` prompt (confirmed here). It also found that `bots-research/src/bb-app` has no server or web app, and spent its remaining time unpacking the Electron asar without reaching the web bundle. It committed no files and recorded no evidence. The web bundle came from installing `bb-app@0.50.1` through BOT-3's `up.sh`.
