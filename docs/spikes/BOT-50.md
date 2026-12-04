# BOT-50 · Which thread sends a plugin message

**Question.** Can the worker's own thread be the sender of its worker board line, so BB draws "Message from <that agent>" and never Dhiyaan's bubble?

**Answer: yes**, with one cost. BB accepts an archived sender and still draws its own left-aligned "Message from" row (`initiator=agent`). It names an archived sender only "Agent", not by its title. A bare `bb bots message` has no worker thread to use, so it sends from one hidden, archived stand-in thread that never runs.

Rendering itself was proven in [BOT-39](BOT-39.md) (fourth row of its table) and was not re-tested.

## Probe

Dev BB from `spikes/BOT-39/dev.sh` (bb-app 0.50.1, the version live Doji runs, port 47391). The probe plugin `spikes/BOT-39/probe` sent into a Claude Code (Haiku 5.5) lead thread `thr_xdn6wrewsz`, with its worker `thr_cqkktnzeag` (spawned with `--parent-thread`).

| Check | Result |
|---|---|
| Sender archived (a Done or Cancelled row archives its worker before the message goes out) | Accepted (`delivery: sent`). The event is `initiator: "agent"`, `senderThreadId` the worker. BB draws its "Message from" row, but the chip reads **Agent**, not the worker's title, on every later load. A live sender shows its title. |
| Sender id that does not exist | Refused: `HTTP 400: Sender thread is invalid`. A sender must be a real thread. |
| Sender equal to the recipient | Accepted. `sendFromThread` refuses it anyway: a worker that is its own lead does not send to itself. |
| The lead replies with `bb thread tell <archived worker>` | Refused: `HTTP 409: Thread is archived`. No turn starts. A reply to a live worker reaches the worker, which the task allows. |
| One message per worker | Two back-to-back sends to an idle lead ran **two turns**: the first was `sent`, the second `queued` behind it and then ran. So the sweep keeps one message per lead per sweep, sent from its first listed worker, with the rest listed in it. |
| Sender on another machine | **Not tested**: the dev instance has one machine. BB validated only that the sender thread exists (the 400 above); the row is drawn by the client from the thread id. |

![Archived worker as sender: "Message from Agent"; a live thread as sender: "Message from Thread A"](BOT-50/live-vs-archived.png)

### The bare command line

Option 1 leaves nothing for a caller with no thread, and BB refuses an invented id. So option 2's plugin-owned thread is used only there:

- One stand-in per install, titled "bb bots message", created on the first bare send next to the recipient (`threads.spawn`, `visibility: "hidden"`, same project and environment).
- It never runs. A spawn always carries a first message, so the stand-in's (one agent-only line) is scheduled ten years out with `sendAt`; the thread stays `pending`, and the scheduled message is deleted at once.
- It is archived at once, so any reply to it is refused with 409 by BB itself: no turn nobody reads. That is enforced by BB, not by asking the recipient not to reply. The framing also gives no reply command for it.
- It carries this plugin's origin, so routing never binds it to a bot, even in an owned project.
- A deleted stand-in is replaced on the next send.

On the dev instance (`thr_zi6mdiqkt8`): `pending (archived)`, no queued messages, no assistant turns, no bot binding.

## Real runs on the dev instance

- The real 10:30 sweep, with Haiku 5.5 leads:
  - DEMO-2 (his-call, live worker `thr_wd2ujvnpnd`) sent Holding to `thr_xdn6wrewsz` from that worker.
  - DEMO-1 (cancelled) archived its worker `thr_z2ziaxc784`, then sent Cancelled to `thr_u94zbqncep` from it. In the frame, the BOT-39 label stays on the earlier Holding bubble and the new message is BB's own "Message from Agent" row. (This lead's Claude session was lost when the dev checkout was recreated, so it errors; the row is drawn before the turn.)
- `bb bots message Fixer … --thread <a Fixer chat>` from a bare CLI: `initiator: "agent"`, `senderThreadId` the stand-in, and Fixer replied "received".

| | Frame |
|---|---|
| Sweep, live worker (Holding) | ![](BOT-50/sweep-live-worker.png) |
| Sweep, archived worker (Cancelled), below an older labelled bubble | ![](BOT-50/sweep-archived-worker.png) |
| Bare `bb bots message`, stand-in sender, real reply | ![](BOT-50/bare-cli-message.png) |

One thing the run showed: the probe lead, a bare Haiku thread with no lead brief, declined to run `bb bots board`, because the message "came from a thread, not from you". The agent-only block now also says the sweep is the user's own tooling reporting on work the lead leads, so checking it is expected. It still says it is not user approval. Being named as sender gave the worker no turn and no queued message. At the 11:00 sweep, with the final build and a fresh lead (`thr_7p29rjgwt6`), the lead got Holding from its live worker, ran `bb bots board` straight away and did not reply to the worker. On the dev box the command could not reach BB, the same as for BOT-39's lead.

## Reproduce

```sh
spikes/BOT-39/dev.sh up
spikes/BOT-39/dev.sh install spikes/BOT-39/probe
T=~/scratch/bot39/dev/bin/tbb
$T bot39probe <lead> mixed <archived worker>      # draws "Message from Agent"
$T bot39probe <lead> mixed thr_doesnotexist1       # HTTP 400
$T thread tell <archived worker> 'x' --mode queue  # HTTP 409
$T bot39probe standin <project> <environment> later  # pending thread, no turn
spikes/BOT-39/dev.sh down
```
