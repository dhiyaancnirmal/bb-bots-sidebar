# Status and None rows: who a conversation is, and where its status sits

Synthetic data only: a dev instance seeded by `spikes/status-rows/seed.sh` (24 conversations without a bot across three projects, skewed toward one harness as on a real sidebar, plus three bots with five conversations, two pinned). Scripted ACP agents, 1440x900, shot with `spikes/status-rows/run.sh`. `before-*` is `main` at 96689fe; `after-*` is this branch.

| Frames | Shows |
| --- | --- |
| `before-status-*`, `before-none-*` | Every chat in Idle (or All) leads with the same grey split glyph. Bot conversations lead with a 22px face, including the Pinned and Needs you strips. |
| `after-status-*`, `after-none-*` | A chat leads with its project tile (two letters, a colour tied to the project id) and the harness mark in the corner. Status moved to the end of the row: nothing while idle, a dot when unread, dots while working. A bot's conversation is the bot's full row (46px face, name, role chip, time, status badge) in Pinned, Needs you and every group. |
| `before-project-*`, `after-project-*` | The same change under Group by Project. The Pinned strip now shows the pinned bot conversation as the full bot row; the pinned chat stays a thread row. |
| `before-agent-*`, `after-agent-*` | Agent view: the Chats rows had the same glyph column and get the same lead and trailing status. Bot conversation rows inside a bot keep their status-led form. |

What the harness mark shows here: the dev instance's `claude-code` and `codex` stand-ins are custom ACP agents, so BB gives them its generic glyph; `devin` carries Devin's own logo (see "Migrate logging…"). Real Claude Code and Codex marks come from BB's provider directory and were not framed.

Known limits shown in the frames: project colours come from a hash of the project id, so two projects can share a colour (here `api-gateway` and `storefront` are both green; the monogram still tells them apart). A run of chats from one project and one harness share a lead; the title is what separates them.

| Frames | Shows |
| --- | --- |
| `after-hover-chat-*` | A chat row on hover (and the active row below it). The harness mark's ring follows the hover colour. |
| `after-hover-bot-*` | A flat bot row on hover: the same hover surface as a bot row. |
| `after-menu-chat-*` | BB's thread menu open on a chat row. |
| `after-active-bot-*` | The active flat bot row (Pinned). |

Measured with `steps/states.js`: no flat bot row shows a truncated name beside a visible role chip (`violation: false`). A flat bot row reserves the same trailing width as a bot row with a conversation list, so the role chip drops out of the same names (Bartholomew, Orion) in both.
