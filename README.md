# Bots Sidebar

Requires BB 0.51.0 or newer (Plugin SDK 0.6.216). Conversation menus and archive
buttons use BB's native thread actions, including confirmation, Undo, and actions
from other plugins. Rows follow native titles, links, draft indicators, plugin
statuses, and keyboard shortcuts. Provider session options from the native new
conversation composer are preserved when starting a bot conversation.

Bots are identities, not projects or working directories. A bot has a name,
avatar, operating instructions, memory, and linked projects. Its state stays
private in BB and follows its conversations through embedded instructions and
bot-scoped tools.

New conversations default to the project group the bot was clicked in, then a
project the bot owns, then one it is a member of, or to a personal workspace when
it has none. The composer starts on a machine with a checkout of that project:
the bot's own machine if it has one, else the project's default machine. Explicit project/worktree starts can choose any available work
project and join the selected bot to it. Creating a bot never creates a
backing BB project or writes `SOUL.md` into a repository.

## New conversation defaults

In **Edit bot → Bot → New conversations**, choose an optional preferred
harness, model, reasoning level, and service tier using BB's native picker.
Permissions follow the project unless you enable **Custom permissions**. The
pickers use the selected machine's live capabilities; BB reconciles unsupported
selections when opening the composer.

Choose **Fresh worktree** to make a bot's new chat start in a fresh worktree when
it starts in a project. Without a work project, a new chat still opens in Personal.
Explicit project/worktree actions keep their requested environment, and forks
keep their existing behavior. A **Starter prompt** prefills an empty new-chat
draft; it never sends automatically or replaces an existing draft.

Defaults are private bot metadata, saved with the rest of the editor in one
revision-checked transaction. Existing bots inherit project defaults. The
composer captures defaults when opened and remains editable; later refreshes
cannot reset a draft, and the server never reapplies a preset over your submitted
choices. Provider-specific session options remain available in the composer;
saved presets do not override them.

## Preview

[Open the screenshot gallery](docs/screenshots/index.html). All illustrations use
synthetic data; private-session captures do not belong in published assets.

Demo data only: [Sidebar](docs/screenshots/sidebar.png) ·
[Activity badge](docs/screenshots/bot-activity.png) ·
[Bot new-conversation action](docs/screenshots/bot-new-chat-hover.png) ·
[Hover archive](docs/screenshots/conversation-hover.png) ·
[Create bot](docs/screenshots/bot-create.png) ·
[Edit bot](docs/screenshots/bot-editor.png) ·
[Project roles](docs/screenshots/bot-projects.png) ·
[Create menu](docs/screenshots/create-menu.png) ·
[Project during bot creation](docs/screenshots/bot-new-project.png) ·
[State in Edit bot](docs/screenshots/bot-state.png) ·
[Appearance choices](docs/screenshots/bot-appearance.png)

## Private state

The plugin's SQLite database is the durable authority for bot rows, identity and
settings. Memory is kept in files, which are its source of truth (see Memory below).
Generated Markdown/JSON exports and the memory files live under the plugin's own BB data directory at `state/<bot-id>/`, with
private directory/file permissions. They are keyed by stable bot IDs, not names,
and are not execution workspaces. Agents do not need their physical locations.

| Logical file | Purpose |
| --- | --- |
| `SOUL.md` | Identity and personality; up to 8,192 characters |
| `MEMORY.md` | Durable facts, one dated entry each; loads up to 200 lines or 18,000 characters |
| `memory/<topic>.md` | Longer notes on one subject, read on demand |
| `memory/log/YYYY-MM-DD.md` | The bot's dated work log |
| `memory/archive.md` | Entries MEMORY.md's budget moved out |
| `settings.json` | Structured bot preferences; a JSON object up to 16,384 characters |

**Edit bot** has four tabs: **Bot**, **Skills**, **Context**, and **Projects**. Context has
one document picker for SOUL.md, MEMORY.md, and settings.json. Click the avatar
for appearance controls, or the small dice beside it to randomize its appearance.
Its explicit Save commits changes
together with revision/hash checks; invalid JSON or conflicts never partially save
other fields. Use this editor or the state tools—not direct edits to exports.
Export failures do not lose committed state or prevent conversations.
The working machine can be offline while state is still readable/editable in BB.

Sessions receive fixed tool/storage guidance, a bounded SOUL excerpt, MEMORY.md
(up to 200 lines or 18,000 characters), the topic index and the recent log days,
within BB's 32,768-character limit on plugin instructions. There is no per-bot AGENTS instruction
layer. Old bot AGENTS text remains archived in private storage and is not injected,
editable, or newly exported. Existing oversized memories remain readable without
truncating stored data; condense them before writing memory again. Existing provider sessions pick up changed system
instructions when they are reconstructed; tool reads always see current state.
The current project's own `AGENTS.md` continues to apply. Bot state is never
copied into that project's directory.

## Project roles

**Edit bot → Projects** shows only the bot's linked projects. Use **Add existing…**
to search for a project, **New project…** to create one, or **×** to unlink.
Each linked project has a **Member / Owner** selector.
Projects may have many members but only one owner. Claiming an already-owned
project is rejected; release its current ownership before assigning another bot.

- **Owner:** new ordinary project conversations default to this bot.
- **Member:** an explicitly selected bot, or a fork or handoff of a bot's
  conversation, overrides that default. A child thread a bot spawns or adopts is
  its subagent: it never becomes the bot and never takes the default. Starting under a bot joins it to the selected project
  if needed, without changing the project's owner.
- Existing conversations and main pointers never move. Ownership does not capture
  older unassigned conversations, including ones still waiting for their first send.
- Releasing ownership keeps membership. Leaving also releases ownership, without
  changing existing conversation bindings. Projectless chats stay projectless;
  personal and legacy bot-home projects cannot be owned.

Ownership is conversation routing, not filesystem ownership or an access-control
change. Existing memberships are **not** promoted automatically; choose Owner to
opt in. Role changes are atomic and survive reloads.

## Creating bots, sections, and projects

The **+** in the Bots header opens **Bot / Section / Project**. Standalone project
creation opens that work project without creating a bot.

You can also create a work project directly inside a new or existing bot's
**Projects** tab. Choose a machine and folder (or use **Browse…**). Missing folders
are created; existing files are not changed. The new project is selected as
**Owner** in the bot draft; click **Create bot / Save bot** to save that link.

**Create project** is an explicit, immediate action. Cancelling the bot afterwards
does not delete that project or its files. Unsaved project forms create nothing.
Retries retain the same request ID to avoid duplicate projects. Existing folder
registrations are rejected rather than silently reused. Bot state stays private
in BB; a bot still needs no project or special working directory.

## Memory

A bot keeps its memory with four tools, which run on BB's server and act only on
the calling conversation's own bot:

- `memory_update`: `append`, `supersede`, `replace` or `remove` one entry in
  MEMORY.md, or in `memory/<topic>.md` with `topic`. Past what loads, the oldest
  dated entries move to `memory/archive.md`.
- `memory_read`: a file's current text, or a day's log with `day`.
- `memory_log`: one line in today's work log.
- `memory_search`: plain-text search across MEMORY.md, topics, the archive and logs.

Every write is redacted, atomic and journaled with who, when, how, and the text
before and after. `bb bots memory <bot>` shows the files, `--log` lists the
journal, and `--undo <entry-id>` undoes the newest change to a file.

## State tools

- `bot_read_state({ target })` reads identity, memory, settings, or project roles.
- `bot_update_state({ target, action, ... })` is the durable-write gateway.

| Target | Action | Inputs / behavior |
| --- | --- | --- |
| `identity` | `set` | Fresh `expectedRevision`, plus name, role, and/or soul |
| `memory` | `append`, `forget` | One exact single-line `fact`; append adds a dated entry and deduplicates; forget removes that line |
| `memory` | `overwrite` | Full replacement `content` (up to 200 lines and 18,000 characters) and fresh `expectedSha256` from a memory read; no retry on conflict |
| `settings` | `set` | `values` merges selected top-level keys |
| `settings` | `unset` | `keys` removes only those keys |
| `project` | `join`, `leave` | Existing `projectId`; leave also releases ownership |
| `project` | `own`, `release` | Claim an unowned project (also joins), or release ownership while remaining a member |

For example:

```json
{"target":"memory","action":"append","fact":"The user prefers concise progress updates."}
```

All operations are scoped to the current bot. Tools cannot choose another bot or
an arbitrary path. Writes use SQLite transactions and expected hashes/revisions;
semantic memory/settings changes retry bounded conflicts against current state.
Memory reads include full content, sha256, characters, and maxCharacters. If memory
is full, read it, condense it, then overwrite with that hash. Whole-memory overwrites
never retry against a newer document; read and merge again after a conflict.
Fixed guidance uses BB’s static tool-instructions field. Dynamic identity/memory
stays within the plugin's 8,192-character budget, retaining full compliant memory and
shortening the SOUL excerpt as needed.
Unused optional tool fields may be omitted or null. Shared memory, routines,
channels, and scheduled skills are deliberately out of scope. Never store secrets
in bot state.

## Sidebar interactions

- Bots and ordinary chats share one list. The **View** menu in the sidebar header
  groups it by Agent (bots, then chats), Project, Machine, Status (Needs you,
  Working, Idle) or None, sorts it by Recent activity or Manual, and shows or hides
  a **Needs you** strip, completed conversations and hidden groups. The choice is
  kept per client. With Recent activity, a thread that finishes or needs input
  moves to the top of its group; the order holds while the pointer is over the list.
- The **Bots** header's **+** creates a bot and the **Chats** header's **+** starts a chat.
- Each bot has one conversation. Clicking the bot opens its newest segment. The
  subtitle says what the bot is doing, else its last message; a role chip follows the name.
- The chevron lists the threads that joined the bot later (a new thread in a project
  it owns, a handoff of a side thread) and its background threads. A thread the bot
  spawns is a background thread, shown on the row as "1 running in background", until
  **Show in sidebar** lists it under the conversation.
- Right-click a bot for **Edit bot**, its projects or **Delete bot**. Conversation
  menus use BB's native actions; **Assign to bot…** moves a chat to a bot and joins
  its work project as a member.
- **Complete** hides a conversation and its children; View → Show → Completed lists
  them again with **Reopen**. New activity, a question or queued input reopens one.
  In Settings → Plugins → Bots Sidebar, **Auto-complete** (on, 72 hours) and
  **Auto-archive** (off) never touch a bot's conversation, pinned threads or anything working.
- Every thread's header and Info tab show which bot it belongs to. Pick another bot
  to move it (with its child conversations), or **No bot** to take it out of the bot.
  Below it, **Bot prompt** shows what the bot adds to the system prompt.
- A model or reasoning change in the same harness happens in place. Another harness
  starts the next segment with an agent-only handoff; the earlier segment shows only
  **Continued →** to the newest. A BB handoff of the conversation becomes its next segment.
- Edit bot has **Bot**, **Skills**, **Context** and **Projects** tabs, one document
  editor and an explicit Save; Enter never submits text fields. New bots get a random
  chromatic appearance once per draft; neutral presets stay available by hand.
- Sidebar faces occasionally show a brief idle expression, then look bored after 30
  minutes and sleepy after two hours. Work, pending input and unread errors restore
  the chosen face. These are display-only and pause under reduced motion.
- The **Toggle Bots sidebar** footer button switches the sidebar between this list
  and Cursor Sidebar through the server-synced `sidebar.threadListProvider` preference.

## Delegate worker launches to an orchestrator

Set **Worker delegation** in Settings → Plugins → Bots Sidebar to a JSON object
mapping the dispatch-only bot IDs to their orchestrator bot IDs. Get the IDs
with `bb bots list --json`. For example, `{"bot_main":"bot_orchestrator"}` makes
`bb bots message bot_orchestrator "<brief>"` the handoff from `bot_main`.

The shell guard refuses direct launches from the dispatch-only bot. BB also
rejects worker turns parented below that bot. The orchestrator can still launch
workers and receive their reports. Set the value to `{}` to clear the configuration.

## Worker questions go to the parent

A worker below a bot does not open question dialogs to you, whatever harness
it runs on. When BB shows such a question, the plugin answers it at once. The
answer tells the worker to send its options and recommendation to its parent
thread with `bb thread tell <parent> --mode queue` and carry on. The question
itself goes to the parent thread as a queued message. BB refuses a typed
answer to a question that only takes a listed option (some ACP harnesses ask
those). The plugin then stops the worker's turn, which withdraws the question,
and sends the same instruction as the worker's next message.

Codex and ACP harnesses ask through BB's built-in **Ask User Question** plugin
(its `AskUserQuestion` tool), whose question is a plugin form, not a harness
question. The plugin answers that form the same way, with the instruction as
the typed answer and no option picked. If BB refuses the answer, the plugin
cancels the form and sends the instruction as the worker's next message. Other
plugins' forms stay with you.

A worker keeps its dialogs once you have typed into it yourself after its
brief. So do top-level threads and a bot's own conversation. To let a bot's
workers ask you directly, add the bot's ID to **Worker questions**, a JSON
array such as `["bot_abc123"]`. The default `[]` routes every bot's workers.

BB has no hook that runs before a question is shown. The dialog exists for a
moment before the plugin answers it. A question raised while the plugin is
reloading stays with you.

## Model catalog guard

A bot, or any agent below it, that runs `bb thread spawn` (or `create`/`new`, or
`bb bots thread new`) with both `--provider` and `--model` has the model checked
against `bb provider models <provider> --json` on the machine the launch will use:
its `--machine`/`--host`, else its `--environment`, else (a spawn in the caller's
own project, which BB puts on the caller's machine) the caller's environment, else
its `--project`. The wrapper refuses the launch with exit 2 when:

- the catalog does not list the model. The message names the newest ID in the
  model's family, or the start of the catalog, and the command that lists it.
- the catalog has a newer release in the same family, for example `claude-opus-5`
  next to `claude-opus-5-5`, or `gpt-6.1-sol` next to `gpt-6.2-sol`. The message
  names the newest ID.

A family is the ID without its version numbers: `claude-opus-#`, `gpt-#-sol`,
`swe-#-medium`. An ID with no version, or with more than one version number (Devin
fusion slugs), is only checked against the catalog. To launch an older release on
request, set `BB_SPAWN_ALLOW_MODEL=<exact id>` for that one command. The override
never admits an ID the catalog does not list. A Switchable ID (`harness::model`)
that its catalog leaves out is only checked for age, because that catalog drops
any harness whose model discovery failed.

The launch goes ahead, with one warning line, when the catalog cannot be read: an
error, no answer within 5 seconds, an empty list or unreadable output. A launch
without `--model` uses the project's default and is not checked. A launch
without `--provider` is not checked either.

## Plugin identity

The runtime ID is **`bots-sidebar`**, derived from package **`bb-plugin-bots-sidebar`**.
The community plugin named
`bots` is a different plugin; this one does not read its storage automatically.

The earlier private build used `bots`. Its local migration must preserve the entire
plugin database, private exports, and legacy KV records while the old plugin is
stopped. Pending startup tokens must be resolved before switching. Keep a backup,
retire the old namespace, and install the new ID; do not change bot IDs, main pointers,
thread bindings, or historical thread origin IDs. Client layout and compose-draft
keys intentionally remain stable. If a device explicitly pinned the old sidebar,
select **Bots Sidebar** again in Settings → Sidebar; Automatic needs no change.

## Migration and cleanup

Existing IDs, sections, avatars, linked projects, main pointers, and conversation
bindings are preserved. Version-2 home state is imported once after verifying its
ownership marker. Missing/offline/corrupt sources fall back to that bot's own cached
state with a warning; later source changes never overwrite newer private state.
Version-1 project-backed records are still imported from a one-time snapshot,
including reconciled live/archived history. Ordinary/new projects never become
bots automatically.

Migration never deletes or modifies legacy source files, project folders, or
conversations. Old home projects are retained for existing history but are not
used for new bot launches. Start an ordinary new conversation and reorder the
list to choose what opens when clicking the bot; old history remains accessible.

Cleanup of old generated project `SOUL.md` / `bot.json` files is a separate,
owner-approved operation: compare against saved migration hashes, keep tracked or
independently changed files, and move eligible files into private backups. Never
remove a project's `AGENTS.md`. Keep a consistent plugin database backup before
switching storage versions; the prior code checkpoint is
`checkpoint/home-project-bots`.

## Develop

Requires BB 0.51.0 or newer (Plugin SDK 0.6.216). Node 22 works.

```sh
git clone https://github.com/dhiyaancnirmal/bb-bots-sidebar.git
cd bb-bots-sidebar
npm ci
npm run typecheck
npm test
npm run build
```

This plugin is a live sidebar: build and verify on a dev instance and open a pull
request. Never install, reload or update it on the live server.

The Library plugin lives in `library/` and installs on its own. Its checks do not
run in the root `npm test`. After `npm ci` inside `library/`, run
`npm run typecheck:library` and `npm run test:library` from the root (or
`npm run typecheck` and `npm test` inside `library/`).

### SemGuard & UI boundary check (blocking)

`scripts/check-ui-boundary.mjs` and `.semguard/rules/ui-no-host-imports.dl` keep
Node builtins, host-only packages (`@get-bb/plugin-sdk/host`, `better-sqlite3`),
and server/store modules (`server.ts`, `host.ts`, `*-server.ts`, `*-store.ts`)
out of the UI bundle. Both start from `app.tsx`, `app/`, `components/`, and
`hooks/`, follow static value imports, re-exports, and literal dynamic imports
through shared modules, and allow type-only imports.

- `npm run check:boundary` runs the blocking TypeScript AST boundary check (no
  external binary required; also enforced in `npm run check` and `npm test` via
  `tests/ui-boundary.test.ts`).
- `semguard.toml` turns off the built-in packs and sets `deny = ["ui-no-host-imports"]`
  so violations fail with exit code 1 when [SemGuard](https://github.com/leostera/semguard)
  0.8 is installed:
  - `npm run semguard` checks the repo.
  - `npm run semguard:fixtures` proves the rule on `semguard/fixtures/` and checks
    the repo. Set `SEMGUARD=/path/to/semguard` when the binary is not on `PATH`.

The source began with BB's standard scaffold, not another sidebar plugin. Avatar
appearance options are adapted from [bloub](https://github.com/NorbertBodziony/bloub).
See [third-party notices](THIRD_PARTY_NOTICES.md) for its MIT attribution.
Dependencies are installed independently; no other BB plugin is required.

### Bot coordination

Type **@** followed by a bot name, role, or ID in a composer. Results appear under
**Bots**; **@bots** lists the available bots, including ones hidden from the sidebar.
Mentions use stable bot IDs, so duplicate names and later renames do not redirect
an existing reference. Selecting a bot inserts a mention—not a message or an
assignment. At send time it supplies only public name/role/ID and messaging guidance,
never that bot's private SOUL, memory, or settings.

Bot context states the current project relationship: owner, joined member (with the owner's name and ID), or not joined. Personal chats have no work-project role. `bot_read_state({"target":"project"})` refreshes this relationship alongside linked and available projects. Ownership routes new project conversations; it does not grant authority over other agents or the user.

```sh
bb bots list
bb bots list --json --limit 50 --offset 0
bb bots message <bot-id-or-exact-name> "Please review the changes"
bb bots message <bot-id> "My reply" --thread <sender-conversation-id>
```

Messages use BB's native queue: idle conversations start a turn, busy conversations receive the message later. The default destination is the recipient's conversation (its newest segment); `--thread` must belong to that bot, and one naming an earlier segment is delivered to the newest. Messages identify the invoking conversation and its bound bot, clearly distinguish agent coordination from user instructions, and include an asynchronous reply command. FYI messages need no acknowledgement. Unbound conversations and external CLI callers are labeled accurately. `bb bots message` does not create conversations or change membership, bindings, permissions, or private state.

### Starting or attaching a bot's thread

```sh
bb bots thread new <bot-id-or-exact-name> --prompt "Pick up the release from my notes"
bb bots thread new <bot> --provider acp-antigravity --model gemini-4-neon --reasoning-level high --prompt-file handoff.md
bb bots thread new <bot> --project <id-or-exact-name> --machine <id-or-name> --worktree --base-branch dev --title "Release" --prompt "…" --no-main --json
bb bots thread attach <bot-id-or-exact-name> <thread-id> [--no-main] [--force] [--json]
```

`thread new` starts a conversation as the bot through the same server path as the sidebar's **+** (`conversation_create`). Unless flags say otherwise it uses the bot's saved launch preset (model, reasoning level, permission mode, checkout or worktree; Switchable bots start on `bots-switchable`), the project the sidebar would pick (one it owns, then one it belongs to, its main conversation's first, else Personal) and a machine with a checkout of that project. `--provider` without `--model` leaves the model to BB's defaults. The thread is bound to the bot in BB's dispatch hook before its first turn runs, so that turn already has the bot's identity, memory, selected skills and `bb` wrapper. It is recorded as the bot's main thread (`main_set`'s `mainThreadId`) unless `--no-main` (a bot with no main thread still gets it). That record does not route messages: `bb bots message <bot>`, routines and the sidebar still use the bot's conversation (its newest segment), so reach the new thread with `bb bots message <bot> "…" --thread <thread-id>`. The first message is `--prompt`, the file `--prompt-file` names (read on the calling thread's machine, relative to its folder, up to 400 KB; refused from a bare terminal, whose machine the plugin cannot know, and when the thread's machine cannot be found, so it is never read from another machine; `-` is refused because bb does not forward stdin to plugin commands; use `--prompt "$(cat <file>)"` instead), or the bot's saved first message; one of them is required, since BB starts a turn with every new thread. Run from an agent's thread, the message arrives as **From <sender>** with an agent-only reply address and is never marked as Dhiyaan's own words; BB still draws it in the user's position, because a top-level thread start cannot name a sender thread. The bot must not be paused, and a work project is joined as membership.

`thread attach` binds an existing thread to the bot through the same path as the thread header's bot picker (`conversation_set_bot`) and records it as the bot's main thread (`main_set`) unless `--no-main`. A missing, archived or deleted thread is refused. A thread that belongs to another bot, or is a background thread under one, is refused unless `--force`, which moves it and the threads below it; the check runs inside the registry lock, so two concurrent attaches cannot both win. Run from a thread, it never attaches that thread or any thread above it (parent or fork source), even with `--force`: that would carry the caller into another bot's private memory. Hidden and archived threads below a moved thread stay with their old bot, as with the thread header's picker. An attached thread that a plugin did not start runs as one of the bot's agents (`bot_read_skill`, the host's full skill set and the `bb` wrapper, not its identity and memory); to hand a bot's work to a fresh thread, use `thread new`.

Listing exposes public bot metadata only and paginates at 100 bots maximum. Names must match exactly; use IDs for duplicate names. Quote messages (maximum 12,000 characters). Delivery receipts confirm acceptance, not task completion or a reply.

`bb bots list` also shows **STATUS**, **VISIBILITY**, **OWNED PROJECTS**, and
**JOINED PROJECTS** by name. Joined projects are memberships without ownership;
JSON includes both project IDs and names. The first column is the stable bot ID
accepted by `bb bots message`. Activity aggregates all non-archived bot conversations,
including forks, hidden conversations and the bot's subagents: waiting takes precedence over
working, then error, then idle. Visibility separately reflects the bot's hidden setting.

An incoming bot message shows a **From <sender>** line and the original message. The
delivery context and the exact reply command are agent-only. No custom timeline renderer is used.
