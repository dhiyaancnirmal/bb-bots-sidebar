# BOT-4 follow-up: Claude and Codex bot threads start signed out

**Question.** Can per-bot skill isolation on Claude Code and Codex work without a per-bot `CLAUDE_CONFIG_DIR` / `CODEX_HOME`, which have no sign-in?

**Answer: no.** The plugin now sets no `CLAUDE_CONFIG_DIR` or `CODEX_HOME`. Per-bot skills apply on Devin only.

## Cause

`thread_skill_homes` pinned each bot thread to `<plugin data>/skill-homes/<bot>/claude` (or `/codex`). `lib/skill-home-fs.ts` never links `.credentials.json` / `auth.json`, on purpose: Claude rotates OAuth tokens by rewriting its credentials file, so a link can fork the token and sign out every Claude thread on the machine, and on macOS the login is in the Keychain keyed by config dir. On Doji (login in a file) every such thread was signed out. On Dahj and Soji it worked only because those hosts sign in through env tokens.

## Credential-free routes tried (Soji, Claude Code 2.1.327, Codex 0.170.0)

| Route | Result |
|---|---|
| `claude --settings <file>` with `skillOverrides: {name: "off"}` | Works: the model reports the skill missing, a control run reports it present. **Not reachable**: BB launches Claude through the SDK with `settingSources: ["user","project","local"]`, and a plugin can contribute env only (`experimental_contributeEnv`), not flags or settings. |
| `CLAUDE_CODE_MANAGED_SETTINGS_PATH=<file or dir>` with `skillOverrides` | No effect (three runs against a control). |
| `CLAUDE_CODE_HOST_SKILL_CATALOG='{"skills":[...]}'` | No effect. |
| Claude `skillOverrides` in `~/.claude/settings.json` | Works, but it is global to every thread. |
| Codex `[[skills.config]] enabled=false` | Lives in `config.toml` under `CODEX_HOME`; moving `CODEX_HOME` loses `auth.json`. Env has no config override. |
| Codex bridge `skills/configure` | Sets extra skill roots (adds only). |

The skill init list (`system/init` `skills`) does not reflect `skillOverrides`; ask the model instead.

## What happens to existing threads

The resolver contributes nothing for `claude-code` and `codex`, and ignores old pins (rows stay; no migration, no backup needed). Claude and Codex store sessions under the config dir, so a thread that ran under a per-bot home would lose its session on resume: measured on Soji, `claude --resume <id>` under the default dir says `No conversation found with session ID` until the transcript is in `~/.claude/projects/<slug>/`. So on each pinned thread's next turn the resolver asks the host to copy `projects/` (Claude) or `sessions/` and `archived_sessions/` (Codex) from the pinned home into the real store, then returns no env. It never copies credential files, never shortens a transcript, and refreshes a copy only when the source grew (a sibling thread may have been mid-turn at the first copy).

- **Threads that already ran signed out** (the Doji case): a signed-out Claude turn still creates a session id and a transcript (checked on Soji by running one turn with the env tokens removed and an empty `CLAUDE_CONFIG_DIR`). After the copy, `--resume` with the normal sign-in continues that session. Smoke leg `claude-code-resume-signed-out` covers it.
- **Threads with real history** (Dahj/Soji): `claude-code-resume-signed-in` resumes a session recorded under a retired per-bot home and recalls what it said.
- **Codex**: the same copy runs, but resume after the copy is **not tested** (Codex is not signed in on Soji outside BB). If BB's Claude bridge cannot resume a session whose transcript is missing, it is not known whether it starts fresh or errors; the copy exists to avoid that case.

## Repeat

```sh
npm run smoke:harnesses            # SMOKE_REQUIRE=claude-code,codex to turn a skipped leg into a failure
```

It runs the plugin's real resolver with real host filesystem code, asserts no override for Claude and Codex (fresh thread and stale pin) and a shadow HOME for Devin, then starts the real CLIs with that environment. It fails on the pre-fix code (checked against 5dc60e6). Legs for a CLI that is not signed in are reported as skipped.
