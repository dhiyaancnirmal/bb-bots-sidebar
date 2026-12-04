# BOT-37 · Proof: switch harness inside one thread with an OpenBot-style marker

**Question.** Can one BB thread switch between Claude Code, Codex and Devin in place, with OpenBot's centred grey "Switched to Codex · GPT-6.2 Sol" line in the timeline and no new thread or divider?

**Answer: yes, on today's SDK, with a plugin provider that drives the three agents over ACP.** One thread went Claude Code → Codex → Claude Code → Devin, each harness carried the conversation, and the marker is drawn above the message that switched. The cost is that the thread is no longer a native Claude Code or Codex thread, and it loses several things BB and Dhiyaan's plugins give those threads (finding 5).

**Recommendation: wait for BB.** Don't build the router on this yet. Reasons are at the end.

![One thread: Claude Code, then Codex, back to Claude Code, then Devin, with a switch marker above each switching message](BOT-37/one-thread-three-harnesses.png)

Recording (60 fps, 2880×1800, 66 s, Radeon Vega 8 on Doji): attached to BOT-37 as `bot37-switch.mp4`. Not committed (4.4 MB).

## What was built

All throwaway code is in `spikes/BOT-37/`. Nothing was installed on a live server.

- `dev.sh`: a dev BB on Doji (bb-app 0.51.0, own data dir `~/scratch/bot37/dev`, ports 47371/47372, 127.0.0.1). It's BOT-2's script with one change: the dev HOME reaches the machine's existing logins through **directory** symlinks (`~/.claude`, `~/.codex`, `~/.agents`, `~/.config/devin`, `~/.local/share/devin`). No credential file is copied, linked, read or printed. Every process starts from `env -i` plus `PATH`, `HOME`, `USER`, `LANG`; checked in `/proc/<pid>/environ` (only those four plus BB's own `BB_*` variables).
- `bb-plugin-bot37-switch/` (plugin id `bot37-switch`, provider "Switchable (BOT-37)"):
  - `server.ts` registers one provider. Its model picker lists every model of all three harnesses as `<harness>::<model>` ("Claude Code · Haiku 5.5", "Codex · GPT-6.2 Sol", "Devin · SWE-2.1"). Picking a model of another harness is the switch: BB treats it as an in-place model change on the same provider, so the thread never changes provider.
  - `host.ts` is the bridge. It wraps the SDK's stock ACP bridge (`experimental_acpProviderBridge`) and answers `model/list` from all three adapters. When a `turn/start` asks for another harness, it sends the stock bridge a `thread/start` for the same BB thread with the new harness's launch spec (the kit stops the old agent session itself), announces the new session with a `thread.identity` delta, records the switch as `extension.state`, and sends the turn with an agent-only note in front of the user's message. A switch that arrives as a `thread/resume` (session released while idle, model changed meanwhile) starts fresh with the note too.
  - `app.tsx` draws the marker in `experimental_messageMetadata` ("above"), fed by the bridge's `switches` extension state.
- Adapters: `@agentclientprotocol/claude-agent-acp@0.114.0`, `@agentclientprotocol/codex-acp@2.13.0` (installed locally so a switch never waits on npx), and `devin acp --process-model in-process`.
- `record.cjs`: drives the switch through BB's own picker and composer in headless Chromium on the GPU and records it.

## Finding 0: SDK versions

The task names SDK 0.6.219. **No bb-app release hosts it yet**: bb-app 0.51.0 (2026-12-02) runs 0.6.216 and refused the plugin until its floor was lowered ("requires bb plugin SDK >=0.6.219, running SDK is 0.6.216"). Everything here works on 0.6.216, so nothing new in 0.6.219 is needed. Live Doji is on bb 0.50.1, which was not tested.

## Finding 1: one thread switches Claude Code → Codex → Claude Code → Devin

Two threads did the full sequence: one from the CLI (`bb thread tell --model`), one through BB's picker and composer (the recording).

| Step (picker thread) | Bridge log | Reply |
|---|---|---|
| Claude Code · Haiku 5.5 | `thread/start harness=claude` | "a big potato salad, a grilled chicken or veggie skewer platter, and a watermelon feta salad…" |
| → Codex · GPT-6.2 Sol | `switch claude -> codex new session … in 2473 ms` (CLI thread) | "Potato salad, grilled chicken or veggie skewers, and watermelon-feta salad, with sparkling lemonade to drink." |
| → Claude Code · Haiku 5.5 | `switch codex -> claude … in 1348 ms` | "Potato salad, grilled halloumi and veggie skewers, watermelon-feta salad, and sparkling lemonade." |
| → Devin · SWE-2.1 | `switch claude -> devin new session spangled-alpaca in 1659 ms` | "Potato-salad ingredients; halloumi and vegetable skewer ingredients; watermelon, feta, mint, and sparkling lemonade." |

- A new agent session takes 1.2 to 2.5 s on an idle Doji, 9 to 12 s while ffmpeg was encoding on all four cores.
- **A model or reasoning change within one harness stays in place**: Haiku 5.5 → Sonnet 5.5 made no new session and no marker, and the reply was "I am Claude Sonnet 5.5."
- **BB draws nothing of its own for the switch**: no divider, no "session replaced" row, no handoff line. The provider id never changes, so BB sees a model change.
- **Restarts survive.** The bridge keeps each thread's harness and transcript in its plugin data dir. After a plugin reinstall (bridge restart) the next switch (Claude → Devin) worked from the saved state.

## Finding 2: the marker

The marker is a React component in `experimental_messageMetadata` with placement "above". It renders a centred line, 13 px, muted, at most 680 px wide, 24 px high, with the time: "Switched to Codex · GPT-6.2 Sol · 7:43 PM" (OpenBot's `ChatActionMarker` anatomy, `docs/plan/openbot-design.md` §8.4). It sits above the user message whose turn switched. The marker only needs the `switches` extension state the bridge emits.

Two details:

- **Matching a switch to its message.** The bridge never sees BB's message ids (`<thread>:user-seed:<event seq>`). The marker matches on the message text: the bridge records the first 200 characters of the text it got, and the component compares that with `experimental_useConversationOutline`'s preview for its message, within 10 minutes. My first version matched on time alone and also put the marker above the thread's first message when both fell within two minutes. After the fix, a thread whose first message and switch were under a minute apart shows the marker only on the switch (`BOT-37/marker-check.png`). A real build would want BB to give the bridge the message id or sequence of each `turn/start`.
- **The other option looks wrong.** An `extension` timeline item (setting `markerRow`) renders as a host-drawn tool row: left-aligned, with the provider glyph, inside the turn. `presentation.suppress` doesn't apply to extension items, and `experimental_timelineRenderer` only replaces the expanded body. So that route cannot give the centred line. In `BOT-37/item-row-variant.png` the top line is the marker and the left-aligned row below is the item.

## Finding 3: carrying the conversation across

The bridge sees every turn, so it keeps the public conversation itself: user text from `turn/start`, assistant text from `item.textDelta`/`item.textClose`. On a switch the new session's first prompt is:

```
[Handoff note] This conversation was running on Claude Code · Haiku 5.5 and now continues on Codex. Your session is new: … Earlier responses came from the harness named beside each one … The user's new message follows the note.

User message: …
Assistant response (from Claude Code · Haiku 5.5): …

[End of handoff note]
<the user's message>
```

- It is agent-only. The timeline shows only the user's message.
- It holds the newest turns that fit in 12,000 characters, oldest first, and follows prompt-cache's rules: public messages only, no reasoning, no tool output (`publicTranscript` and `handoffText` in `bb-plugin-prompt-cache`).
- **I did not reuse prompt-cache's note writer.** It spawns a summarising thread (Devin SWE-2.1 at max, then Haiku), which takes minutes and would hold the user's message that long. For a proof, the recent transcript is enough: every harness recalled the codewords (PLUM-42, FIG-7) and the menu. For long threads a real build needs a summary, written ahead of time like prompt-cache's pre-written notes.
- Labelling matters. In the first version, notes didn't say which harness wrote each reply. Claude then read Codex's "I'm GPT-6 running in the Codex harness" and answered "the earlier handoff note's claim that I'm GPT-6 on Codex doesn't match that." Labelling each reply fixed it.

## Finding 4: subscription logins through the ACP adapters

| Harness | Adapter | Login it used | Result |
|---|---|---|---|
| Claude Code | claude-agent-acp 0.114.0 | Doji's Claude login file under `~/.claude` (subscription OAuth) | **Works.** 14 models listed; Haiku 5.5 and Sonnet 5.5 answered. |
| Claude Code on the Mac | | Keychain | **Unknown.** Not run; this test ran on Doji, where the login is a file. |
| Codex | codex-acp 2.13.0 | `~/.codex` ChatGPT login | **Works.** 8 models listed; GPT-6.2 Sol answered. |
| Devin | `devin acp` | `~/.config/devin` | **Works.** 121 models listed; SWE-2.1 answered. |

Nothing printed or copied a credential. Two side effects to know about:

- The adapters run Dhiyaan's real `~/.claude/settings.json`, hooks included. The first turn failed until `~/.agents` was reachable, because the `UserPromptSubmit` hook runs `$HOME/.agents/lib/afk-guard.py`.
- Claude's auto-memory writes into the shared `~/.claude/projects/<cwd>/memory`, so one dev thread's "saved picnic menu" leaked into the next thread in the same folder. I deleted the synthetic memory and the scratch session files at cleanup.

## Finding 5: what this provider loses compared with native threads

| Feature | Status | Evidence |
|---|---|---|
| BB's account pool | **Broken** | `plugins/account-pool/src/server.ts` contributes env only to provider ids `claude-code` and `codex`. A plugin provider gets none of it. The same holds for Doji's own routes: `cliproxyapi` contributes only to `claude-code`, `devin-relay` only to `acp-devin`. One provider id carries all three harnesses, so env would also have to be split per harness inside the bridge. |
| Prompt-cache restart (CONF-40) | **Broken** | `bb-plugin-prompt-cache` acts only on `claude-code` (and reads `codex`). The ACP bridge reports no prompt-cache TTL either. |
| Skills | **Works** | BB's staged skills reach the prompt (`skills/configure` is on in the kit's handshake). Asked about `worker`, `bb-cli` and `show-images`, all three harnesses said yes; Codex checked the files. A bot's own skill list (BOT-4) was not tested. |
| Image attachments | **Works** | Claude, Codex and Devin each described the attached image ("a blue triangle pointing up"). |
| File attachments | **Works** | Arrive as a path. Codex and Devin read it with a tool ("orchid-17"). Claude didn't read it in a no-tools turn. |
| Approvals, Devin | **Works** | In `accept-edits`, `touch devin-approval.txt` raised a BB card (`command · pending`). Approving it ran the command. |
| Approvals, Claude | **Broken** | In `accept-edits`, Claude ran `touch claude-approval.txt` with no card. The generic ACP dialect doesn't pass BB's mode to claude-agent-acp, so Claude followed `~/.claude/settings.json` (`defaultMode: auto`). |
| Approvals, Codex | **Broken** | In Accept Edits, Codex ran `touch codex-approval.txt` with no card (frame `BOT-37/marker-check.png`). Same cause as Claude: the generic dialect maps no permission mode for codex-acp. |
| Per-harness session options | **Broken** | Devin publishes a "Speed" option. Once a thread was on Devin, BB's picker disabled all 22 Claude and Codex models, because they don't offer it. The spike drops every harness's session options to keep the picker open. |
| Native bridge features | **Lost** | Claude Code and Codex run through ACP adapters, not BB's own bridges. That drops plan mode, goals, service tiers, forks (the spike declares `fork: none`), manual compaction, rename and archive sync, the usage meter (`provider/usage` off), and BB's bridge-side fixes. Codex also showed a failed `mcp__bb-bridge__startup` tool row on one turn. Cause unknown. |
| Onboarding and health | **Broken** | The first-run guide lists the provider as "Couldn't load agent". The spike implements no `provider/health`. |

## Why wait for BB

1. **It works by intercepting the stock ACP bridge's stdout.** The kit has no API to change an agent's launch spec mid-thread (`reconcileExecutionSettings` never changes the command), so the bridge replaces `process.stdout.write` and sends the kit synthetic requests. That's fine for a proof. It isn't a contract: any kit release can break it.
2. **It trades Dhiyaan's routing for the switch.** Doji's Claude route (cliproxyapi), Devin route (devin-relay), the account pool and prompt-cache are all keyed by provider id. They'd each need a second registration and per-harness env splitting, and prompt-cache would need ACP cache TTLs that the adapters don't report.
3. **Claude and Codex lose their native bridges.** That costs more than the marker gains: plan mode, goals, forks, usage, approvals on Claude.

What would make it buildable, to ask BB for:

- A supported way for a provider to change the agent session's launch spec in place (or a "switch provider in place" for native threads).
- The turn's message id or sequence on `turn/start`, so a marker can attach to it exactly.
- Provider-env contributions that can follow a harness, not only a provider id.

Until then, the bots plugin's current approach (a new segment per harness switch, BOT-17) keeps native threads. The marker half of this proof can be reused there: `experimental_messageMetadata` can draw the same centred line above a segment's first message from the plugin's own data.

## Reproduce

```sh
spikes/BOT-37/dev.sh adapters && spikes/BOT-37/dev.sh up
spikes/BOT-37/dev.sh install spikes/BOT-37/bb-plugin-bot37-switch
T=~/scratch/bot37/dev/bin/tbb
$T thread spawn --project <id> --provider bot37-switch --model claude::haiku --reasoning-level medium --prompt "…"
$T thread tell <thread> --model codex::gpt-6.2-sol --reasoning-level medium "…"
node spikes/BOT-37/record.cjs http://127.0.0.1:47371/projects/<project>/threads/<thread> <thread> <out-dir>
spikes/BOT-37/dev.sh down
```
