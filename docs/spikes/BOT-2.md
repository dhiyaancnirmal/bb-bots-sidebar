# BOT-2 · S0: dev instance and screenshot loop

**Question.** Can we run this plugin on Dahj without touching Dhiyaan's daily sidebar, and get a loop that renders a page, captures it and measures the difference from a reference PNG?

**Answer: yes, with a second BB server.** One command starts it, installs a checkout of the plugin, seeds synthetic data, opens a page in headless Chrome and saves a lossless PNG. A second step compares it with a reference PNG.

![Dev instance: the Bots sidebar, a thread and an unassigned chat, in BB's own chrome](BOT-2/dev-instance-thread.png)

## The two options, tested

| Option | Renders in real BB chrome? | Verdict |
|---|---|---|
| **Second BB server** (npm `bb-app@0.50.1`, own data dir and ports, `127.0.0.1`) | Yes: sidebar, nav rail, thread view, composer, header slots, plugin pages, real BB threads | **Use this.** |
| SDK `testing/app` and `testing/host` with `npm test` (vitest, jsdom) | No. It mounts the plugin's registered slot components in jsdom with a fake host: no BB shell, no layout, no pixels | Keep it for logic and interaction tests. |

`npm test` passes on this checkout (47 files, 480 tests, 27 s) and `npm run typecheck` is clean. The SDK harness cannot answer "does it look like OpenBot", which is this loop's job.

## Run it

```sh
# from the repo root, inside a BB thread (the browser runs through `bb browser-automation`)
spikes/BOT-2/run.sh                                  # up + install this checkout + seed + screenshot of /
spikes/BOT-2/run.sh --thread-title "Plan the empty state" --out shot.png --ref reference.png
spikes/BOT-2/run.sh --no-install --down              # reuse the installed plugin; stop the instance afterwards
# another plugin (this is the BOT-3 recipe; the page loaded in the check below):
spikes/BOT-2/run.sh --checkout spikes/BOT-3/bb-plugin-bot3 --thread-title "Plan the empty state" \
  --path '/plugins/bot3/transcript/{thread}' --out bot3.png
```

Measured: a cold start in a fresh root (npm pack and install of `bb-app`, plugin build and install, seed, screenshot) took 86 s. With the instance up, `--no-install` skips the first two. Options: `--checkout DIR`, `--path P` (`{thread}` and `{project}` become the ids of `--thread-title`'s thread), `--thread-title T`, `--out FILE`, `--ref FILE`, `--viewport WxH` (default 1440x900), `--no-install`, `--down`. The headless browser always closes on exit; the instance stays up unless you pass `--down`, so repeated runs are fast. Pass `BOT2_THREAD=<thread id>` to run outside a BB thread.

The pieces, each usable alone:

| Command | What it does |
|---|---|
| `spikes/BOT-2/dev.sh up` / `down` / `reset` / `status` | Start, stop, wipe or check the instance. `reset` keeps the `bb-app` install. |
| `spikes/BOT-2/dev.sh install <dir>` | `bb plugin build` and `bb plugin install` for any plugin checkout, against the dev instance only. |
| `spikes/BOT-2/dev.sh tbb <args>` | The pinned CLI (`$BOT2_ROOT/bin/tbb`): empty environment, its own `HOME`, `BB_SERVER_URL` and daemon port pinned to the dev instance, so it cannot reach the live server. |
| `spikes/BOT-2/seed.sh` | Scripted ACP agent, three git projects, four threads (one unassigned) and, when the bots plugin is installed, two bots (Orion, Lyra) bound to their threads. Synthetic only. Idempotent; the bot part also runs on a later call. |
| `python3 -I spikes/BOT-2/compare.py ACTUAL.png REF.png [--out diff.png] [--tolerance 8] [--max-ratio R]` | Prints one JSON line and writes the diff image. Needs only Pillow. |

Defaults: root `/dev/shm/$USER/BOT-2` (`BOT2_ROOT`), server `127.0.0.1:47331` and daemon `47332` (`BOT2_PORT`, daemon = port + 1). `down` and `reset` act on whatever lives under `BOT2_ROOT`, so **a second worker running at the same time sets its own `BOT2_ROOT` and `BOT2_PORT`**. BOT-3's `spikes/BOT-3/up.sh` hardcodes 47301/47302, and BOT-5's server holds those ports today.

### Credentials

Nothing here signs in to any account, and nothing inherits a credential. The server, host daemon, `bb-app` install, plugin build and `tbb` all start from an empty environment plus `PATH`, `HOME`, `USER` and `LANG` (checked in `/proc/<pid>/environ`: exactly those four names). `HOME` is `$BOT2_ROOT/home`, so no credential file is read.

An earlier version of this loop launched the server from the caller's shell and inherited its environment, including a provider token. Claude Code showed as "Ready" in the setup guide and the composer offered `Opus 5.5`. With the clean environment, Claude Code shows "Install", only the scripted Alpha agent is "Ready", and the composer's model picker shows "Demo 1" instead of `Opus 5.5`. The committed frames were retaken after the fix. The setup guide is clicked through (Continue, Continue, Continue, Start using bb) without connecting anything.

### The compare step

`compare.py` reports `diffRatio`, the share of pixels whose largest per-channel difference exceeds the tolerance (8 of 255), and `meanAbsDiff` (0 to 255). It writes the actual screenshot faded with the differing pixels in red. It does not resize: a reference with another size or scale is padded with magenta that always counts as different, and `sizeMismatch` is set. So **capture and reference must share viewport and `deviceScaleFactor` 1** (`--viewport` and the default do).

Measured, 1440x900:

| Comparison | diffRatio | meanAbsDiff |
|---|---|---|
| Same page, re-run (3 runs) | 0.00002 to 0.0008 | 0.0003 to 0.02 |
| Home page against the thread page | 0.0758 | 2.51 |

![Home page against the thread page, differences in red](BOT-2/dev-instance-home.diff.png)

The baseline noise is the animated bot avatars and the footer update button, which move between captures. Treat a diffRatio under 0.002 as "the same". `--max-ratio` makes the exit status a pass or fail. Against BOT-7's frames expect a large number, since OpenBot is a different app drawn in different tokens; the useful reading there is the diff image and the trend between runs.

PNG capture works because `page.screenshot({ path, type: "png" })` inside `bb browser-automation run` writes a lossless file on the browser host. The `screenshot` command and `page.shot()` return JPEG only and would add compression noise to every compare.

## Slots on the live server (read, not changed)

Read with `bb plugin list --json`, `bb settings ui list`, and the live plugins' own `app.js` bundles from `/api/v1/plugin-app-assets/<hash>/app.js` (a GET on the live server; nothing installed). I grepped those bundles for slot registrations in four plugins only.

| Slot | Registered by (verified in the bundle) | Notes |
|---|---|---|
| `threadList` (the sidebar list, **exclusive**) | `cursor-sidebar` (`git:wy3z/bb-plugin-cursor-sidebar@^0.2.1`, v0.2.4), `thread-list` (builtin), and this plugin as `bots-sidebar/bot-projects` | One is active, chosen by `sidebar.threadListProvider`. **Live today: `cursor-sidebar/cursor-sidebar`**, set explicitly. |
| `sidebarNavigation` | `navigation` (builtin): `rail` (left icon rail) and `top-list` (labeled rows) | Live `sidebar.navigationProvider` is `__automatic__`. By the setting's own description that is the first non-bundled navigation, falling back to `navigation/rail`; I did not find a non-bundled one among the live plugins I inspected, so the rail is likely, not proven. |
| `appOverlay` | `sidebar-toggle` (path plugin), one overlay with id `rpc-bridge` | Registers no list or navigation. What it does beyond that I did not read. |
| `threadAction` | `thread-list` (builtin) | `thread-move` (path plugin) also has an app bundle; I did not open it, so what it registers is unknown. |

`__automatic__` picks the first thread-list plugin other than the bundled one, so on the dev instance the bots plugin is active with no setting. To pin it, or to switch back and check normal threads:

```sh
spikes/BOT-2/dev.sh tbb settings ui set sidebar.threadListProvider bots-sidebar/bot-projects
spikes/BOT-2/dev.sh tbb settings ui set sidebar.threadListProvider thread-list/thread-list   # builtin
```

Both round-trip on the dev instance (checked). `cursor-sidebar` is not installed there, so only the bots plugin and the builtin `thread-list` compete. Normal threads render next to the bots through the plugin's own Chats section: the screenshots show an unassigned thread ("Loose chat", a thread in a project no bot owns) under CHATS, and the builtin list remains the fallback. The live server pins `cursor-sidebar`, so installing this plugin there would not take the slot by itself, but choosing it in Settings would replace the sidebar Dhiyaan uses every day. The brief forbids installing it on the live server, and the dev instance makes it unnecessary.

## What the instance can and cannot render

**Can:**
- Real BB chrome around a plugin: sidebar, nav rail, thread view, header actions (the "Orion" bot picker shows in the thread header), composer, side panel.
- Plugin pages at `/plugins/<id>/...` (BOT-3's route 1 page loaded at `/plugins/bot3/transcript/<thread>` next to this plugin) and plugin RPCs at `/api/v1/plugins/<id>/rpc/<name>` (a no-input RPC takes the body `null`, not `{}`).
- Real BB threads from a scripted ACP agent (`spikes/BOT-3/fake-acp-agent.mjs`): user and assistant messages, markdown, tool calls, a provisioning row. A prompt containing `MARKDOWNDEMO` gives a list and a code block; `SLOWDEMO` a slow reply. These are real timeline rows.
- Several plugins installed side by side (`dev.sh install` takes any plugin directory).

**Cannot (or not proven):**
- **Threads with real agents.** Dahj holds no credentials and the instance is not signed in, so no Claude, Codex or other keyed provider runs. Streaming from a real bridge is unverified (BOT-3 saw `item/agentMessage/delta` events only from the scripted agent).
- **Machines.** There is one machine, Dahj's own daemon. Adding another, or `bb connect`, needs an account sign-in (`The "manual" machine provider failed: Sign in to your bb account to use bb connect`, found by the previous worker). A bare `bb-server` without `bb-app` cannot register a host either; `bb-app --bundled` starts the host daemon with it, and `dev.sh` uses that.
- **Desktop-only features.** The headless Chrome shows BB's web app. The desktop shell's windows, native menus, tray, the desktop browser pane and anything that needs a second window do not exist here. Per the S4 answer in the plan, plugins cannot open BB windows anyway.
- **Mobile layouts** beyond what a different `--viewport` gives. No device frames.
- **The live look.** The dev instance has no `cursor-sidebar`, no personal plugins and BB's default theme, so frames differ from Dhiyaan's daily UI in chrome, not in the plugin. The composer's model picker shows "Demo 1" (the scripted agent), not a real model.
- **Bots with real conversation history**, usage, mobile apps. The footer update button animates.

## How BOT-3 and BOT-9 use it

**BOT-3 (S1, rendering a thread in OpenBot's style).** Its spike is already merged into this branch's base, and its instance used ports 47301/47302. To rerun or extend it here: `run.sh --checkout spikes/BOT-3/bb-plugin-bot3 --thread-title "<seeded thread>" --path '/plugins/bot3/transcript/{thread}'` (verified, see above). Extra threads: `dev.sh tbb thread spawn --provider acp-alpha ...`; the agent is configured by `seed.sh`.

**BOT-9 (slice 1) and later UI work.**
1. After each change: `spikes/BOT-2/run.sh --thread-title "Plan the empty state" --out frames/thread.png --ref <BOT-7 reference>.png`, then read `diffRatio` and open the diff image. The reference must be 1440x900 (or pass the same `--viewport`).
2. Use `--path` for the page you are building, and extend `seed.sh` (bots with other avatars, sections, a thread per tool kind) instead of describing data in prose.
3. For hover, menu-open and edit-open states, drive the page with `bb browser-automation run` against the running instance (`p.hover(...)`, `p.click(...)`, `p.screenshot({ path, type: "png" })`) and compare each frame; `AGENTS.md` asks for those checks on visual changes. This is described, not run here.
4. Keep logic and interaction tests in vitest (`npm test`); keep pixels here.
5. When judging small diffs, ignore the animated avatars and the footer update button, or raise `--tolerance`.

## Findings carried over from the previous worker (thr_kyt6cssx4q)

The first worker on this ticket (Devin, about two hours, nothing committed) left its full session. The coordinator asked me to say which findings came from it:
- **From it, reused:** `bb-server` alone starts but has no host, and `bb machine create --provider manual` fails without a sign-in, so `bb-app --bundled` is needed (BOT-3's `up.sh` already did that; I re-derived it independently). The first-run guide clicks through to the BOTS and CHATS sidebar. `bots_list` needs `null`, not `{}`. `bot_create` takes the fields in `contract.ts`. Its payload shape for Orion is what `seed.sh` uses.
- **From it, not carried:** its build hit a missing `npm/package.json` and it worked around that with `NODE_PATH`. I did not hit that: building through the pinned `tbb` wrapper (own `HOME`) worked without it.
- **Its dead end:** it looked for `pngjs`, `jpeg-js` and `pixelmatch`, found none and noted Pillow 10.2 is present. The session stops during onboarding exploration: no screenshot script or compare was written. `compare.py` uses Pillow, and capture uses `page.screenshot({ path, type: "png" })` (it had captured JPEG through `p.shot`).
- **Mine, not from it:** ports 47331/47332, the clean-environment launch, `run.sh`, `compare.py`, the seeds and the slot reading.

I stopped its still-running servers and deleted its scratch under `/dev/shm/dnirmal/BOT-2/` (instance data, `create-bot.json`, `home.html`, two synthetic repos) before the handoff message arrived. The session log recorded every command, and `seed.sh` rebuilds an equivalent synthetic set.

## Clean-up

`run.sh --down` stops the server and all its children (`dev.sh down` kills by the data-dir path in each process's command line) and the browser closes on exit. Verify with `pgrep -u dnirmal -af 'dnirmal/BOT-2|4733|chrom'`. The data dir stays at `/dev/shm/dnirmal/BOT-2/` (about 400 MB with `bb-app` installed); `dev.sh reset` wipes everything but the install.
