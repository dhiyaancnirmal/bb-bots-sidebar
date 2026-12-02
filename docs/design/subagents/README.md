# Subagents: frames

These frames use synthetic data only: a dev instance seeded by `spikes/subagents/seed.sh` (the View-menu seed plus subagents), a scripted ACP agent, 1440x900, one frame per theme. They were shot with `spikes/subagents/run.sh PREFIX THEME OUTDIR MODES`.

The seed: Bartholomew (Chief of Staff, owns mobile-app) spawned three threads under "Plan the Q1 roadmap" with `thread spawn --parent-thread`:

- "Audit the release checklist", still working, in docs-site, a project Bartholomew is not in.
- "Collect crash logs", idle, in mobile-app.
- "Summarize the board memo", spawned after this change was installed.

Orion's "Cart drawer: empty state" was spawned the same way under "Redesign the cart drawer".

Neither set has #21's flat rows. The before frames were shot on `main` before #21. The after frames were shot on current `main`, which reverts #21 and includes #23, so the sidebar colour differs. The other bots' states also differ (Orion waiting, Lyra working), because the scripted agent's turns were at different points in each run. Only Bartholomew's row, and where its subagents appear, is this change.

In `after-visible-light`, the working subagent's scripted turn had ended before the shot, so Bartholomew's subtitle falls back to its project. That frame is about Orion's row.

| Frame | Shows |
| --- | --- |
| `before-agent-*` | `main` before this change. Each subagent was bound to its bot, so they are listed as the bot's own conversations, and Bartholomew's subtitle says "Working…" with no hint that the work is a subagent. |
| `before-project-*` | `main`, grouped by project. Bartholomew is listed under docs-site only because its subagent runs there, and the subagent joined Bartholomew to docs-site. |
| `after-agent-*` | This branch. The bot row only, with the subtitle "1 background thread". The working subagent drives the avatar badge. Subagents are not listed under Chats or as the bot's own conversations. |
| `after-hover-*` | The bot's hover card: its own conversations, then a Background section with every subagent. Each can be opened, and its context menu has "Show in sidebar". |
| `after-expanded-*` | The expanded list: the bot's own conversations, then a "3 background threads" toggle that lists the hidden subagents. |
| `after-project-*` | Grouped by project. Bartholomew is listed only under mobile-app, with its background threads. |
| `after-project-docs-*` | The same view scrolled to docs-site: Bartholomew is gone, although its working subagent runs there. |
| `after-visible-*` | Orion's "Cart drawer: empty state" after "Show in sidebar": a plain child row nested under "Redesign the cart drawer". Its menu offers "Hide from sidebar", not Complete. |

## The agent configuration (dev instance)

- On `main`, `thread_bot_prompt` for the subagent "Audit the release checklist" returned Bartholomew's bot context ("# Bot: Bartholomew"), plus `bot_read_skill`, `bot_read_state` and `bot_update_state`.
- On this branch, the newly spawned "Summarize the board memo" returned `{"botId":null,"tools":[],"skills":[],"sections":[]}`, and `thread_bot` returned `botId: null`. `bots_list` has no binding for it.
- After `bb bots subagents --unbind`, the older subagents return the same empty result.

## Migration on the dev instance

`bb bots subagents` listed exactly the three bindings that the old parent inheritance wrote on `main`, plus the membership it caused:

```
THREAD          BOT          PARENT          PROJECT     TITLE
thr_9nv4vx3gnn  Bartholomew  thr_ej85gw3hnw  docs-site   Audit the release checklist
thr_e8iaipr8jd  Orion        thr_zn42srp4s3  storefront  Cart drawer: empty state
thr_km4hsghwup  Bartholomew  thr_ej85gw3hnw  mobile-app  Collect crash logs

Memberships whose only conversations there are candidates:
Bartholomew in docs-site
```

`bb bots subagents --unbind <thread>` removed each binding. It changes nothing else: no detach, membership, order or project.

## Not shown

A subagent waiting for input. The dev instance's ACP provider cancels permission requests, so the unit tests cover it: the bot's badge says waiting, and the Needs you strip lists the subagent.
