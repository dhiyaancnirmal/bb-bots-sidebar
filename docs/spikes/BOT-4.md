# BOT-4 · S2: per-bot skill lists inherited by child threads

> **Superseded for Claude Code and Codex (2026-12-01).** The per-bot `CLAUDE_CONFIG_DIR` and `CODEX_HOME` homes below hide skills, but the threads start signed out wherever the login is a credentials file (live: "Not logged in · Please run /login" on Doji). The plugin now isolates skills on Devin only. See `.bb/AGENTS.md` and `docs/spikes/BOT-4-credentials.md`.


**Question.** Can each bot's threads, and their child threads, see only that bot's skills, for Claude Code, Codex and Devin?

**Answer: yes for all three, through a per-thread provider home, not through the cheap route.** Caveat on the evidence: on the real providers the home came from **project-scoped env on a scratch project**, set by the coordinator, not from a `contributeEnv` plugin (nothing was installed on the live server). `contributeEnv` itself, per thread and inherited by children and grandchildren, was proven separately on a throwaway server with a scripted agent. What is shown is the effect of the three variables on real threads, and the plugin hook that would set them per thread.

Route 1 (`configure` plus bot-owned plugin skills) can add a bot's skills and children inherit them, but it cannot hide the global skills. Whether slimming the global set is acceptable is Dhiyaan's call (see route 1).

| Provider | Verdict | Mechanism | Skills seen: before → after (parent; child identical) |
|---|---|---|---|
| Claude Code | **Yes** | `CLAUDE_CONFIG_DIR` → per-bot dir with its own `skills/`; settings, hooks, rules, MCP carried by symlinks | 106 → 44 |
| Codex | **Yes** | `CODEX_HOME` → per-bot dir whose `config.toml` adds `[[skills.config]] enabled = false` for every skill the bot does not own | 88 → 36 |
| Devin | **Yes** | `HOME` → shadow home whose `~/.agents/skills` holds only the bot's skills (and no `skills/` under `.claude`, `.codex`, ...) | 97 → 34 |

Test bot "scout" owns two skills, `worker` and `show-images`. After the change the thread sees those two, **plus a floor it cannot hide**: BB's own `bb-global-skills` (29 in Claude, about 28 in Codex and Devin) and the provider's built-ins (13 bundled Claude skills such as `simplify`, `loop`, `init`; Codex `imagegen`, `openai-docs`, `skill-installer`; Devin `devin-cli`, `declarative-repo-setup`, `upload-secrets`). A bot's list can be "only these of ours, plus the platform's".

## Findings carried over from the previous worker

The earlier Devin worker (thr_ayqg7a7daz) stopped after about two hours without committing. I read its summary (`/dev/shm/$USER/BOT-4/handoff/assistant-notes.md`), **not** the 4.9 MB session log, so the lists below are its own account. It established, and I re-checked against the installed SDK types where noted:

- `bb.agents.configure` returns `{ tools, skills, instructions }`, and `skills` may name only the plugin's own manifest skills. Re-checked in `PluginAgentConfiguration` in the SDK.
- The configure context carries `thread.parentThreadId` and `sourceThreadId`; `experimental_contributeEnv` receives `{ threadId, projectId, hostId }`. Re-checked.
- From its read of the BB source (`/dev/shm/$USER/bot-4/bb-src`, not re-read by me): the server resolves configure first, then provider env, then stages `injectedSkillSources`. My throwaway-server log shows the same order (`configure` line, then `env` line, for each thread).
- What failed or was left undone, per its notes: `rg` was not installed; `bb skill list --json | head` was parsed by the BB CLI as an argument (rerun without the pipe); `/home/dhiyaan` does not exist on Dahj; an earlier Soji attempt (thr_ch2irwugty) failed twice with no cause given; no test thread was ever spawned (Codex returned 401 on Dahj at the time, Claude and Devin were never reached); no spike code or evidence was written. Codex works now and is tested for real below.

## What was run

- **Real provider threads** on Dahj through the live BB server, in a scratch project ("BOT-4 scratch (temporary)", `proj_u75gsdm3er`, repo `/dev/shm/$USER/BOT-4/scratch-repo`). The coordinator set `CLAUDE_CONFIG_DIR`, `CODEX_HOME` and `HOME` as **project-scoped machine env** on that project only (my credentials cannot change project env). Project env stands in for what `contributeEnv` returns for a bot's threads. Nothing was installed on the live server and the Bots project's env was not touched.
- **Throwaway server** (`spikes/BOT-4/up.sh`, bb-app 0.50.1, ports 47321/47322, own data dir) with the spike plugin `spikes/BOT-4/bb-plugin-bot4` (plugin id `bot4`, never `bots-sidebar`) and a scripted ACP agent (`fake-env-agent.mjs`) that echoes the `BOT4_*` variables it was launched with. This proves what the plugin hooks do per thread, including inheritance.
- **Per-bot homes** are made by `spikes/BOT-4/make-homes.mjs <out> <bot> <skill>...`. It skips `.credentials.json`, `auth.json` and `.env` by name, but links whole directories that contain stores (see the Devin section).
- Test threads: Claude Haiku 5.5, Codex gpt-6.2-sol, Devin SWE-2.1, all medium effort, at most three at a time; all archived.

Each thread was asked to print the skill names from its own context and a count. Model recitation can drop or double entries (Codex first answered 35, then corrected itself to 36 after missing `submit-a-plugin`; Devin's parent and child differ by one name), so counts are ±1. The pattern, not the exact count, is the evidence.

## Route 1: `configure` plus bot-owned skills. Adds skills, hides nothing

Spike plugin `bot4` declares four skills (`scout-triage`, `scout-notes`, `forge-build`, `forge-deploy`) and a `configure` that returns the skills of the thread's bot. Bot identity is a title tag for the spike (`[scout] ...`); the real plugin uses its binding.

- **Selection works per thread, and children inherit through `parentThreadId`.** On the throwaway server, five threads produced three staged skill catalogs (`docs/spikes/BOT-4/route1-catalogs.txt`): the scout parent, its child and its grandchild share one catalog holding `scout-notes` and `scout-triage`; the forge parent has `forge-build` and `forge-deploy`; the unbound chat has neither. The plugin's own log shows `configure thread=<child> parent=<scout parent> -> scout (parent ...)`.
- **Grandchildren need a trick.** `configure` is synchronous and sees only the immediate `parentThreadId`, so it cannot walk to a grandparent. The spike records the answer for each thread it resolves (a child's own `configure` runs before it can spawn anything), so the chain resolves one hop at a time. The real plugin should do the same, from its bot store.
- **It cannot hide anything by itself.** `skills` selects only the plugin's own manifest skills; the global skills (`~/.claude/skills`, `~/.agents/skills`, `~/.codex/skills`) reach the provider through other channels. The task's version of route 1 is to slim the global set and move role skills into the plugin. That is **not tested on real providers** and its cost is Dhiyaan's call: it removes skills from his collection for every harness and every non-bot thread at once, and it leaves a bot's list as 'whatever is in the plugin', which then has to be maintained twice (global and plugin). Workspace `.bb/skills` was not tested either.
- **The channel does reach all three providers.** The `bb-global-skills` entries in the real listings are BB-staged plugin skills (the earlier worker's source read says they are selected by a BB plugin's `configure` from settings); they show up in the Claude, Codex and Devin lists above, and the throwaway server's catalogs show the same mechanism carrying `scout-*` and `forge-*`. I did not run a bot-owned plugin skill through a real provider thread. The floor below is a BB setting, not something this plugin controls.
- **Takes effect on the next session.** Per the SDK docs, a busy runtime keeps its catalog until a safe relaunch.

## Route 2: a per-thread provider home from `contributeEnv`

`bb.providers.experimental_contributeEnv(providerId, resolver)` gets `threadId`. The spike registers one resolver each for `claude-code` (`CLAUDE_CONFIG_DIR`), `codex` (`CODEX_HOME`), `acp-devin` (`HOME`).

- **Per thread and inherited.** On the throwaway server the scripted agent reported `BOT4_BOT=scout` and the scout home for the parent, child and grandchild, `forge` and the forge home for the forge parent, and `(unset)` for the plain chat.
- **No clash with other contributors that I found.** The only `contributeEnv` in the config repo's plugins is `bb-plugin-cliproxyapi` for `claude-code` (`BB_CLAUDE_CODE_EXECUTABLE`, `ANTHROPIC_*`, `ENABLE_TOOL_SEARCH`); none of those names is a home variable. A grep of the BB source finds no builtin plugin contributing `CODEX_HOME`; the Codex bridge itself lists `CODEX_HOME` beside the two pool variables as ones it forwards. I did not echo a contributed `HOME` on the throwaway server (the scripted agent echoes `BOT4_HOME`), so that `HOME` is accepted as a contributed name is shown only by the project-env run, not by `contributeEnv`.
- **Env is resolved for model listing too, with `threadId` null.** The plugin log shows `env provider=claude-code thread=null`. The resolver must return `[]` then (the spike does).
- **Inheritance on the real providers is by project, not by parent link.** Because the scratch project carries the env, a child spawned with `--parent-thread` gets the same home trivially. The parent-link logic is proven on the throwaway server only.
- **Contributions override the host shell environment** (SDK docs), and the resolver has a 5-second limit. A throwing resolver contributes nothing, so a bot thread would silently see the full list again. Log it.

### Claude Code: yes

Per-bot dir `homes/scout/claude`: own `skills/` (`worker`, `show-images`); symlinks to `~/.claude/settings.json`, `CLAUDE.md`, `rules`, `plugins` and `~/.claude.json`. No credentials needed: the thread ran with no login file (Dahj's route comes from env).

- **Skills.** Baseline 106; with the home 44, identical in parent and child (`docs/spikes/BOT-4/r1-claude-parent.txt`, `r1-claude-child.txt`). The 44 are the two bot skills, 29 `bb-global-skills:*` and 13 Claude built-ins (`claude-api`, `code-review`, `dataviz`, `fewer-permission-prompts`, `init`, `keybindings-help`, `loop`, `plugin-authoring`, `run`, `security-review`, `simplify`, `update-config`, `workflow-authoring`).
- **What survives, tested in the parent thread** (the `Stop` hook is not covered by a run, see below). The rules text loaded (it answered yes to "does your context contain a rules file that begins `# Dahj host rules`", citing `CLAUDE.md` and `rules/dahj.md`). The `PreToolUse` hook fired: a bare `env` command was blocked with `secret-guard: blocked: bare env dumps secrets ...`. Hooks live in `settings.json`, and the home's `settings.json` resolves to `~/.claude/settings.json`: loading it from the home lists `PreToolUse`, `UserPromptSubmit` and `Stop`. The `Stop` hook (`home-tidy.py hook`) comes from that same file, but a `Stop` event is not visible in a transcript and I did not run one, so Stop survival is **inferred from the shared file, not observed**. Hook commands use `$HOME`, which is unchanged for Claude.
- **MCP servers** live in `.claude.json`. With `CLAUDE_CONFIG_DIR` set Claude reads `<dir>/.claude.json`, so the home links it. Not tested (no MCP server was configured for the test); inferred from the bridge code reading `$CLAUDE_CONFIG_DIR/.claude.json`.
- **What a per-bot dir loses.** Anything not linked: `projects/` (session transcripts), history, todos, shell snapshots, `cache`, `telemetry`, `backups`. Confirmed on disk: `homes/scout/claude/projects/` and `sessions/` hold the round-one transcripts. The consequence that matters: **sessions are stored under the config dir**, so a thread started under one dir cannot resume under another. A thread must keep the same home for life; assigning an existing thread to a bot, or changing a bot's skills (same dir, so fine) versus moving it to another bot, starts a new session. Linking `projects/` would share transcripts across bots; I did not test that.
- **A plugin carries these over** by (re)building each bot's dir from the real one on skill-list change: the symlink set above, a `skills/` of symlinks to the bot's skills, never `.credentials.json`.

### Codex: yes

Per-bot `homes/scout/codex`: a copy of `~/.codex/config.toml` plus 65 `[[skills.config]]` entries with `enabled = false` for every skill in `~/.agents/skills` the bot does not own; `AGENTS.md` symlinked. No `auth.json` was copied or linked, and the thread ran: Dahj's Codex route is the account pool's env (`CODEX_OPENAI_BASE_URL`, `CODEX_POOL_AUTH_TOKEN`).

- **Skills.** Baseline 88; with the home 36, identical in parent and child (`r1-codex-parent.txt`, `r1-codex-child.txt`). They are the two bot skills, the `bb-global-skills` and Codex's `.system` skills.
- **`CODEX_HOME` alone does not narrow Codex.** Codex also reads `~/.agents/skills`, which `CODEX_HOME` does not move. The `skills.config` disables are what hide them. This is a deny list: a skill added to `~/.agents/skills` later shows in every bot until the plugin regenerates the home. The plugin should regenerate on each thread start (cheap) rather than once.
- Codex also supports reconfiguring skills on an open session without a relaunch (`skills/configure` in its bridge, from the previous worker's read of the BB source), which would let a skill-list change reach a running thread. Not tested.
- **What the home loses:** Codex's sessions, sqlite state and goals under `~/.codex`. As with Claude, a thread keeps one home for life.

### Devin: yes, with the heaviest cost

Devin finds user skills at `~/.agents/skills`, `~/.config/devin/skills`, `~/.config/cognition/skills`, plus the other harnesses' dirs (`~/.claude/skills`, ...). Of these only `HOME` moves `~/.agents/skills`. The shadow home `homes/scout/home` symlinks every top-level entry of the real home except `.agents` (own `skills/` with the bot's two skills; the other `.agents` children linked) and the skill-bearing dirs `.claude`, `.codex`, `.cursor`, `.windsurf`, `.gemini`, `.opencode`, which become real dirs whose children are linked except `skills/`. A first version without that last step still listed the whole collection, because Devin imports `~/.claude/skills`.

- **Skills.** Baseline 97; with the shadow home 34, parent and child (`r2-devin-parent.txt`, `r2-devin-child.txt`). Devin's own CLI shows the home-level result without a model: `HOME=<shadow> devin skills list` → `show-images`, `worker`, `devin-cli`, `declarative-repo-setup`, `upload-secrets` (`devin-cli-listing-shadow-home.txt`); BB adds its `bb-global-skills` on top.
- **Devin still authenticates** under the shadow home, because `~/.local` and `~/.config` are symlinked. **I did not show Devin working without its store.** The shadow home links whole directories that hold stores (`.local`, `.config`, `.bb-machines`, `.gnupg`) and the Claude home links `~/.claude.json`; they are linked, never read or copied, but "no credential files" is true of the filenames the script skips, not of what those directories contain. The coordinator asked to be told if a leg needs a login file: the **Claude and Codex legs ran without one; the Devin leg needs its store through the link**.
- **No Devin daemon.** `devin --help` says `acp` clients can share a background daemon, which could serve threads from different homes. After the runs `pgrep` showed no Devin process and `devin daemon status` said none was running, and the Bots-project baseline (97) and scratch-project run (34) came out different minutes apart, so no shared daemon was seen. Not proven for two simultaneous Devin threads.
- **Cost.** `HOME` changes for everything the Devin process runs: shell commands, git, ssh, anything resolving `~`. New files at the top of `~` land in the shadow home (inside `/dev/shm`), not the real one. Symlinked entries still point at the real files, so edits to existing dotfiles go through, but new dotfiles and tools that replace a file by rename can detach it from the link. The tools and rules that rely on `$HOME` (hooks, `~/.agents/bin`) keep working because `.agents` children are linked. Anything that writes a new top-level file in `~` during a Devin thread is the thing to test before shipping this.
- A narrower lever would be a Devin setting for an extra skills filter; `devin --help` and `devin skills` show none. Not found, not proven absent.

## Recommendation for the Bots plugin

1. Use **route 2 for hiding** and **route 1 for adding**. Each bot owns a skill list (names from the shared collection). The plugin builds the per-bot homes and returns them from `contributeEnv`, keyed on the bot of the thread, resolved by walking `parentThreadId` through the bot store (not from project ids).
2. The bot's own plugin skills (per-bot custom skills, not in the shared collection) go through `configure.skills`, as in route 1.
3. Pin a thread's home for life. Moving a thread to another bot, or setting the bot after the first turn, means a new session on that provider; a bot's list changing is fine for Claude and Codex (same dir, new links), takes a relaunch to apply.
4. Update each home **in place** at thread start: refresh the symlinks and Codex's `config.toml` and leave everything else. `make-homes.mjs` does this (it removes only symlinks and `config.toml`; I checked that a file in `projects/` survives a re-run). A rebuild from scratch would wipe the bot's session store. This keeps settings, rules, hooks and MCP current and stops new global skills leaking into Codex bots (deny list).
5. Expect the floor (BB's `bb-global-skills`, provider built-ins) in every bot. Dhiyaan's "only some skills" holds for his own collection.
6. Devin is the one to approve separately: the shadow `HOME` works but changes where `~` writes land.

## Not settled

- The Stop hook, MCP servers and `home-tidy` on a real Stop were not exercised; they follow from the symlinks.
- Thread resume across a home change was not tested (reasoned from the session store location).
- Per-thread env on the real providers came from project env, not a plugin on the live server. `contributeEnv` itself was tested on a throwaway server with a scripted agent. Nothing ties those two together except that both end in the same process environment.
- Linking `projects/` or sessions across bots, `skills/configure` on Codex, and a Devin skills filter were not tested.
- One mishap: my first throwaway server did not start because BOT-5's server already held ports 47301/47302, and my CLI calls reached BOT-5's server for about ten minutes. I overwrote its `provider-acp` `customAgents` setting, installed and removed my plugin there, and left a project with five archived threads. I told the BOT-5 worker in its thread. `spikes/BOT-4/up.sh` now takes `BOT4_PORT` and `BOT4_DAEMON_PORT` (defaults 47321 and 47322).

## Reproduce

```sh
node spikes/BOT-4/make-homes.mjs /dev/shm/$USER/BOT-4/homes scout worker show-images
# real providers: set CLAUDE_CONFIG_DIR / CODEX_HOME / HOME (the paths printed above) as project env on a scratch project,
# then: bb thread spawn --project <scratch> --provider claude-code|codex|acp-devin --prompt-file <list-the-skills prompt>
#       bb thread spawn ... --parent-thread <first thread>        # the child
# throwaway server and plugin:
BOT4_ROOT=/dev/shm/$USER/BOT-4/srv spikes/BOT-4/up.sh start      # tbb at $BOT4_ROOT/bin/tbb
(cd spikes/BOT-4/bb-plugin-bot4 && npm ci && tbb plugin build && tbb plugin install . --yes)
tbb plugin config provider-acp set customAgents '[{"id":"bot4env","displayName":"Bot4 Env Agent","command":"node","args":["<repo>/spikes/BOT-4/fake-env-agent.mjs"]}]'
tbb thread spawn --project <p> --provider acp-bot4env --model demo-1 --title "[scout] parent" --prompt "report env"
tbb thread spawn ... --title "child" --parent-thread <that thread>
tbb bot4 log
```
