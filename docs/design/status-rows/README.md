# Status and None rows: who a conversation is, and where its status sits

Synthetic data only: a dev instance seeded by `spikes/status-rows/seed.sh` (24 conversations without a bot across three projects, skewed toward one harness as on a real sidebar, plus two bots with four conversations, two pinned). Scripted ACP agents, 1440x900, shot with `spikes/status-rows/run.sh`. `before-*` is `main` at 96689fe; `after-*` is this branch.

| Frames | Shows |
| --- | --- |
| `before-status-*`, `before-none-*` | Every chat in Idle (or All) leads with the same grey split glyph. Bot conversations lead with a 22px face, including the Pinned and Needs you strips. |
| `after-status-*`, `after-none-*` | A chat leads with its project tile (two letters, a colour tied to the project id) and the harness mark in the corner. Status moved to the end of the row: nothing while idle, a dot when unread, dots while working. A bot's conversation is the bot's full row (46px face, name, role chip, time, status badge) in Pinned, Needs you and every group. |
| `before-project-*`, `after-project-*` | The same change under Group by Project. The Pinned strip now shows the pinned bot conversation as the full bot row; the pinned chat stays a thread row. |
| `before-agent-*`, `after-agent-*` | Agent view: the Chats rows had the same glyph column and get the same lead and trailing status. Bot conversation rows inside a bot keep their status-led form. |

What the harness mark shows here: the dev instance's `claude-code` and `codex` stand-ins are custom ACP agents, so BB gives them its generic glyph; `devin` carries Devin's own logo (see "Migrate logging…"). Real Claude Code and Codex marks come from BB's provider directory and were not framed.
