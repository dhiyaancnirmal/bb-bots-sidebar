Give recurring work a named specialist without tying its identity to one repository.

## What you get

- Named bots with avatars, their own instructions, and memory kept as files: MEMORY.md, topics, a dated work log, and a journal of every change with undo.
- Per-bot defaults for new conversations: harness, model, reasoning, permissions, starter prompt, checkout or worktree.
- A sidebar that lists bots and chats together, with one conversation per bot and View options to group by agent, project, machine or status.
- Assign a chat to a bot, plus complete and archive controls. Idle chats complete after 3 days; a bot's conversation is kept.
- Change a thread's bot from its header or Info tab, which also shows the bot's system-prompt additions. Handoffs stay with their bot.
- Project membership and one optional owner per project to route new conversations.
- `@` bot references and attributed coordination through `bb bots message`.

## How it works

A bot's `+` starts a conversation in a project it owns, or a personal workspace. Edit instructions, memory, settings, and project roles in one dialog. Bot state lives in BB's private plugin storage; agents use `bot_read_state` and `bot_update_state`.

## Requirements

BB 0.51.0+ with Plugin SDK 0.6.216+ and a configured agent provider. No extra account or service; provider costs apply. Bot instructions and memory enter provider context. Plugins run with BB's full trust; bot membership is not a security boundary. Project-folder creation accepts POSIX paths (including WSL).
