# BOT-2 · S0: dev instance and screenshot loop

**Question.** Can we run this plugin on Dahj without touching Dhiyaan's daily sidebar, and get a loop that renders a page, captures it and measures the difference from a reference PNG?

**Answer: yes, with a second BB server.** One command starts it, installs a checkout of the plugin, seeds synthetic data, opens a page in headless Chrome and saves a lossless PNG. A second command compares it with a reference.

![Dev instance: the Bots sidebar and a thread, in BB's own chrome](BOT-2/dev-instance-thread.png)

## The two options, tested

| Option | Renders in real BB chrome? | Verdict |
|---|---|---|
| **Second BB server** (npm `bb-app@0.50.1`, own data dir and ports, `127.0.0.1`) | Yes: sidebar, nav rail, thread view, composer, header slots, plugin pages, real BB threads | **Use this.** |
| SDK `testing/app` + `testing/host` and `npm test` (vitest, jsdom) | No. It mounts the plugin's registered slot components in jsdom with a fake host; there is no BB shell and no layout or pixels | Keep for logic and interaction tests. |

`npm test` passes on this checkout (47 files, 480 tests, 27 s) and `npm run typecheck` is clean. The SDK harness cannot answer "does it look like OpenBot", which is the job of this loop.

## Run it

```sh
# from the repo root, inside a BB thread (the browser runs through `bb browser-automation`)
spikes/BOT-2/run.sh                                  # up + install this checkout + seed + screenshot of /
spikes/BOT-2/run.sh --thread-title "Plan the empty state" --out shot.png --ref reference.png
spikes/BOT-2/run.sh --checkout ../other-worktree --path /plugins/bots-sidebar/... --no-seed
spikes/BOT-2/run.sh --no-install --down              # reuse the plugin already installed; stop the instance after
```

The first run takes about 70 s (it installs `bb-app` and builds the plugin). With the instance up and `--no-install` it skips both. `run.sh` options: `--checkout DIR`, `--path P`, `--thread-title T`, `--out FILE`, `--ref FILE`, `--viewport WxH` (default 1440x900), `--no-install`, `--no-seed`, `--down`. The headless browser always closes on exit; the instance stays up unless you pass `--down`, so repeated runs are fast.

The pieces, each usable alone:

| Command | What it does |
|---|---|
| `spikes/BOT-2/dev.sh up` / `down` / `reset` / `status` | Start, stop, wipe or check the instance. `reset` keeps the `bb-app` install. |
| `spikes/BOT-2/dev.sh install <dir>` | `bb plugin build` and `bb plugin install` for any plugin checkout, against the dev instance only. |
| `spikes/BOT-2/dev.sh tbb <args>` | The pinned CLI (`$BOT2_ROOT/bin/tbb`). It unsets `BB_THREAD_ID`, `BB_PROJECT_ID`, `BB_ENVIRONMENT_ID`, `BB_CLI` and `BB_THREAD_STORAGE`, pins `BB_SERVER_URL` and the daemon port, and sets its own `HOME`, so it cannot reach the live server. |
| `spikes/BOT-2/seed.sh` | Two git projects, a scripted ACP agent, two bots (Orion, Lyra) and three threads. Synthetic only. Idempotent. |
| `python3 -I spikes/BOT-2/compare.py ACTUAL.png REF.png [--out diff.png] [--tolerance 8] [--max-ratio R]` | Prints one JSON line and writes the diff image. Needs only Pillow. |

Defaults: root `/dev/shm/$USER/BOT-2` (`BOT2_ROOT`), server `127.0.0.1:47331` and daemon `47332` (`BOT2_PORT`, daemon = port + 1). BOT-3's `spikes/BOT-3/up.sh` hardcodes 47301/47302, and BOT-5's server holds those ports today, so two instances there collide: use this one.

Nothing signs in to any account. The onboarding guide is clicked through (Continue, Continue, Continue, Start using bb) without connecting anything, and the dev server never sees a credential file: its `HOME` is `$BOT2_ROOT/home`.

### The compare step

`compare.py` reports `diffRatio`, the share of pixels whose largest per-channel difference exceeds the tolerance (8 of 255), and `meanAbsDiff` (0 to 255). It writes the actual screenshot faded with the differing pixels in red. Different sizes are padded with magenta that always counts as different, and `sizeMismatch` is set.

Measured, on this instance, 1440x900:

| Comparison | diffRatio | meanAbsDiff |
|---|---|---|
| Same page, re-run in a fresh instance | 0.0003 to 0.0008 | 0.01 to 0.02 |
| Home page against the thread page | 0.0768 | 2.56 |

![Home page against the thread page, differences in red](BOT-2/dev-instance-home.diff.png)

The baseline noise is the animated bot avatars and the update button in the footer, which move between captures. Treat a diffRatio under 0.002 as "the same". For a pass or fail gate use `--max-ratio`; for look-alike checks against BOT-7's frames expect a much larger number, since OpenBot is a different app drawn in different tokens, so the useful reading is the diff image and the trend between runs, not zero.

PNG capture works because `page.screenshot({ path, type: "png" })` inside `bb browser-automation run` writes a lossless file on the browser host. The `screenshot` command and `page.shot()` return JPEG only and would add compression noise to every compare.

## Slots on the live server (read, not changed)

Read with `bb plugin list --json`, `bb settings ui list`, and the live plugins' own `app.js` bundles from `/api/v1/plugin-app-assets/<hash>/app.js` (a GET on the live server; nothing installed).

| Slot | Registered by | Notes |
|---|---|---|
| `threadList` (the sidebar list, **exclusive**) | `cursor-sidebar` (`git:wy3z/bb-plugin-cursor-sidebar@^0.2.1`, v0.2.4), `thread-list` (builtin), and this plugin as `bots-sidebar/bot-projects` | One is active, chosen by `sidebar.threadListProvider`. **Live today: `cursor-sidebar/cursor-sidebar`.** |
| `sidebarNavigation` | `navigation` (builtin): `rail` (left icon rail, `placement: rail`) and `top-list` | `sidebar.navigationProvider` is `__automatic__`, so the rail. |
| `appOverlay` | `sidebar-toggle` (path plugin, id `rpc-bridge`) | Not a list or a nav; it only toggles. Harmless next to the bots plugin. |
| `threadAction` | `thread-list` (builtin) | Plus `thread-move`, a path plugin. |

`__automatic__` picks the first thread-list plugin other than the bundled one, so on the dev instance the bots plugin is active with no setting. To pin it, or to switch back and check that normal threads still render:

```sh
spikes/BOT-2/dev.sh tbb settings ui set sidebar.threadListProvider bots-sidebar/bot-projects
spikes/BOT-2/dev.sh tbb settings ui set sidebar.threadListProvider thread-list/thread-list   # builtin
```

Both round-trip on the dev instance (checked). On the dev instance `cursor-sidebar` is not installed, so only the bots plugin and the builtin `thread-list` compete. Normal threads render next to bots through the plugin's own Chats section (the screenshots show it), and the builtin list is the fallback. Installing this plugin on the live server would flip the exclusive slot away from `cursor-sidebar` unless `sidebar.threadListProvider` stays pinned, which is why the brief forbids it.

## What the instance can and cannot render

**Can:**
- Real BB chrome around a plugin: sidebar, nav rail, thread view, header actions (the "Orion" bot picker shows in the thread header), composer, side panel.
- Plugin pages at `/plugins/<id>/...` and plugin RPCs at `/api/v1/plugins/<id>/rpc/<name>` (call a no-input RPC with body `null`, not `{}`).
- Real BB threads from a scripted ACP agent (`spikes/BOT-3/fake-acp-agent.mjs`): user and assistant messages, markdown, tool calls, a provisioning row. A prompt containing `MARKDOWNDEMO` gives a list and a code block; `SLOWDEMO` a slow reply. These are real timeline rows, so thread-style work (BOT-3) renders from real data.
- Multiple plugins installed side by side (`dev.sh install` takes any plugin directory).

**Cannot (or not proven):**
- **Threads with real agents.** Dahj holds no credentials and the instance is not signed in, so no Claude, Codex or other keyed provider runs. Streaming from a real bridge is unverified (BOT-3 saw `item/agentMessage/delta` events only from the scripted agent).
- **Machines.** There is one machine, Dahj's own daemon. Adding another machine, or `bb connect`, needs an account sign-in (`The "manual" machine provider failed: Sign in to your bb account to use bb connect`, found by the previous attempt on this ticket). A bare `bb-server` without `bb-app` cannot register a host either; `bb-app --bundled` starts the host daemon with it, and `dev.sh` uses that.
- **Desktop-only features.** The headless Chrome shows BB's web app. The desktop shell's own windows, native menus, tray, the desktop browser pane and anything that needs a second window do not exist here. Per the S4 answer in the plan, plugins cannot open BB windows anyway.
- **Mobile layouts** beyond what a different `--viewport` gives. No device frames.
- **The live look.** The dev instance has no cursor-sidebar, no personal plugins and BB's default theme, so frames differ from Dhiyaan's daily UI in chrome, not in the plugin.
- **Bots with real conversation history**, usage, mobile apps, the update button state: the footer shows an animated update button.

## How BOT-3 and BOT-9 use it

**BOT-3 (S1, rendering a thread in OpenBot's style).** The thread frames come from `run.sh --thread-title "<title>"` or `--path /plugins/<id>/...` against the spike plugin: `run.sh --checkout spikes/BOT-3/bb-plugin-bot3 --no-seed --path /plugins/bot3/transcript/<thread id>`. Seed its threads with `dev.sh tbb thread spawn ... --provider acp-alpha`. Use the port 47331 instance, not `up.sh`, while another instance holds 47301.

**BOT-9 (slice 1) and later UI work.**
1. `spikes/BOT-2/run.sh --thread-title "Plan the empty state" --out frames/thread.png --ref <BOT-7 reference>.png` after each change; read `diffRatio` and open the diff image.
2. Use `--path` for the page you are building, and add seeds to `seed.sh` (bots with different avatars, sections, a thread with each tool kind) rather than describing them in prose.
3. For hover, menu-open and edit-open states, drive the page with `bb browser-automation run` (open a session with `dev.sh up` running, then `p.hover(...)`, `p.click(...)`, `p.screenshot({path, type:"png"})`) and compare each frame; `AGENTS.md` asks for those checks on visual changes.
4. Keep logic and interaction tests in vitest (`npm test`); keep pixels here.
5. Mask or ignore the animated avatars and footer update button when judging small diffs, or lower the noise with `--tolerance`.

## Findings carried over from the previous worker (thr_kyt6cssx4q)

The first worker on this ticket (Devin, about two hours, nothing committed) left its full session. What it established, and which I reused rather than redid:
- `bb-server` alone starts but has no host; `bb machine create --provider manual` fails without a sign-in. `bb-app --bundled` is the way (it independently found what BOT-3's `up.sh` already does).
- `bb plugin install <dir> --yes` and `bb plugin build` work against a data dir pinned with `BB_SERVER_URL`; its build hit a missing `npm/package.json` and worked around it with `NODE_PATH`. I did not hit that: building through the pinned `tbb` wrapper (own `HOME`) worked without it, so the workaround is not in the scripts.
- The first-run guide clicks through to the BOTS and CHATS sidebar.
- `bots_list` needs `null`, not `{}`; `bot_create` takes the fields in `contract.ts`.
- It looked for `pngjs`, `jpeg-js` and `pixelmatch` and found none; Pillow 10.2 is present, which is why `compare.py` uses Pillow.

What I did differently: I used `page.screenshot({path, type: "png"})` for lossless captures (it captured JPEG with `p.shot`), ports 47331/47332, and wrote everything into `spikes/BOT-2/`. Its scratch dir (instance data, `create-bot.json`, `home.html`, synthetic bots) was removed by mistake before the handoff arrived; the session log recorded every command, and `seed.sh` rebuilds the same synthetic set.

## Clean-up

`run.sh --down` stops the server and all its children (`dev.sh down` kills by the data-dir path in each process's command line) and the browser closes on exit. Verify with `pgrep -u dnirmal -af 'dnirmal/BOT-2/|47331|chrom'`. The data dir stays at `/dev/shm/dnirmal/BOT-2/` (about 400 MB with `bb-app` installed); `dev.sh reset` wipes everything but the install.
