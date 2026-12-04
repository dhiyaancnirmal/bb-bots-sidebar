# Using the sidebar

- The runtime plugin ID is `bots-sidebar`. Each bot has one conversation. A bot
  row opens its newest segment, which shows nothing of earlier ones; an earlier
  segment shows only "Continued →" to the newest. Only a harness switch adds
  a segment. Other threads that join the bot later, such as a new thread in a
  project it owns or a BB handoff, are listed under it as its own threads. The
  chevron lists them and the bot's background threads. Child workers appear as
  background threads and can be shown individually in the sidebar.
  `bb bots segments` lists every bot's segments, read-only.
- Switch harness keeps a model or reasoning change in the same harness on the
  same thread. Another harness starts the next segment with an agent-only
  handoff. Change the service tier from BB's composer.
- Right-click for Edit bot, projects or Delete. Conversation menus use BB's
  native actions, including archive confirmation and Undo.
- Edit bot has Bot, Skills, Context, and Projects tabs. Context has one document
  picker. Click the avatar to customize it or use the adjacent dice to
  randomize it. Save to apply changes.
- New conversations can have a model, permission mode, checkout or fresh
  worktree preference, and starter prompt. These values seed the composer.
  Existing drafts and submitted choices take precedence.
