# BOT-40: memory migration proof

**Question.** Does the migration turn every bot's row memory into its MEMORY.md, without changing the row, and does a second start change nothing?

**Answer.** Yes: 8 bots in, 8 MEMORY.md files out, and a second start changes nothing.

## How

The test is `spikes/BOT-40/migration.proof.ts`. It runs the plugin's real startup path for memory: `createBotStore`, then `createPrivateBotState(...).prepare` for every ready bot, which mirrors and then migrates. It ran on Doji on 2026-12-04 against a copy of the live database:

1. A fresh `sqlite3 -readonly <live>/data.db ".backup <backup>/data.db"`, plus `cp -a <live>/state <backup>/state`. The backup is kept, owner-only, at `~/.bb-backups/bots-sidebar/pre-memory-files-20261204-100707/`. The live files were only read.
2. A shallow clone of this branch at 48c19b3, followed by `npm ci`, in a scratch folder.
3. `BOT40_DB=<backup>/data.db BOT40_STATE=<backup>/state npx vitest run --config spikes/BOT-40/vitest.config.ts`. The script copies the backup again into a fresh fake-host storage root, so even the backup is not written.

The script prints only counts and hashes. It prints no bot names, ids or memory text. The scratch folder was deleted afterwards.

## Result

| | Before | First start | Second start |
| --- | --- | --- | --- |
| Bots / ready | 8 / 8 | | |
| `prepare` succeeded / failed / warnings | | 8 / 0 / 0 | 8 / 0 / 0 |
| MEMORY.md files | 8 | 8 | 8 |
| ...equal to the row | 8 | 8 | 8 |
| ...redacted (file differs from row) | | 0 | 0 |
| Migration markers | 0 | 8 | 8 (same hash) |
| Journal rows | | 0 | 0 |
| Sessions loading from the file | | 8 | 8 |
| Longest prompt (cap 32,768) | | 5,271 | 5,271 |
| `bots` rows sha256 | `1f15c04e…` | `1f15c04e…` (unchanged) | `1f15c04e…` (unchanged) |
| `state/` files, sha256 of path + content + mode | 32, `d2ea5a77…` | 32, `d2ea5a77…` | 32, `d2ea5a77…` |

Every live bot already had a MEMORY.md, which the old mirror exported from its row. Each one matched its row and held no secret. The migration therefore wrote no file and no journal row: it checked each file and recorded the marker. The code paths that do write are covered in `tests/memory-tools.test.ts` (the "migration" tests) and on a synthetic pre-BOT-40 copy made with `origin/main`:

- A missing file is created from the row and journaled as an `import`/`migration` row that cannot be undone.
- An old export that holds a secret is rewritten redacted, and the row keeps the original.

## Rollback

Before BOT-40 the database row was the source of truth for memory, and the mirror rewrote MEMORY.md from it on every prepare. Rolling back the code therefore overwrites each MEMORY.md with the frozen row. Back up `state/` together with `data.db` before deploying, and again before any rollback. The new `memory_journal` table does not block older code: the SDK's migration runner checks only the migration indices that the code knows.

## Dev instance check with real Claude Code replies

`spikes/BOT-40/dev-check.sh` ran on Doji on 2026-12-04. It used BOT-37's `dev.sh`: bb-app 0.50.1 (the live version), its own data dir and ports (127.0.0.1:47401), an empty environment, and logins reached only through directory symlinks. The plugin was installed from this branch. The bot and fact were synthetic.

1. A bot conversation on Claude Code was asked to append "The dev check codeword is TEAL-40." with `memory_update`, then return `memory_read`'s text. It ran 2 tools and replied with MEMORY.md, which now held `- 2026-12-04 · from thread thr_j3uwkf9z5a · The dev check codeword is TEAL-40.`
2. A new conversation of the same bot, told to use no tools, answered `TEAL-40`: the fact loaded with the session.
3. `bb bots memory` showed the file (2/200 lines, 102/18000 characters). `--log` listed the bot's `memory_update` row and the create's editor row. `--undo` of the newest row put MEMORY.md back to its first line and journaled the undo.
4. On disk, the files were 0600 and the folders 0700.

The dev instance, its folder and the two Claude Code session folders it created were deleted afterwards. Codex and Devin were not run.
