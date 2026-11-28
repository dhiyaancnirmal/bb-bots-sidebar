# BOT-13 reference loop: OpenBot's real Storybook next to the dev BB instance

OpenBot is PolyForm Noncommercial, so none of its source is in this repo. These
scripts render it from a local clone and shoot our plugin in the BOT-2 dev instance.

1. Clone `github.com/nightly-labs/openbot` under `/dev/shm/$USER/` (BOT-13 used `d3b579d`).
   Get bun (linux-aarch64 release zip) and run `bun install --ignore-scripts` in the clone (about 5 s).
2. The full Storybook build crawls (over 8 minutes and still transforming). Build only the stories
   that matter: copy `.storybook/` to `.storybook-min/` and set `stories` in its `main.ts` to
   `Sidebar`, `App`, `Avatars`, `AgentSettingsPanel` and `AgentThreads` under
   `src/renderer/stories/`, dropping the `apps/...` globs. Then
   `taskset -c 0-23 node_modules/.bin/storybook build -c .storybook-min -o <out> --disable-telemetry`
   (about 10 minutes on Dahj).
3. Serve `<out>` with `python3 -I -m http.server 46006 --bind 127.0.0.1`.
4. `ob-shoot.sh OUTDIR "story-id|light|1440x900|name" ...` shoots stories headless (one browser run
   per frame; `colorScheme` comes from Storybook globals). Useful ids: `app--expanded-sidebar`,
   `app--compact-sidebar`, `identity-agentavatar--plush-and-flat`, `identity-agentavatar--sizes-and-moods`,
   `settings-shared-agent-form--default`. `navigation-sidebar--*` errors in the static build
   ("Context can only be accessed under a reactive root").
5. Our frames: `spikes/BOT-9/shoot.sh spikes/BOT-13/ours-home.js OUTDIR` (also `ours-editor.js`,
   `ours-phone.js`) against the BOT-2 dev instance.
6. `python3 -I compose.py OUT.png "Title" "label|path|x,y,w,h|scale" ...` puts frames side by side.
