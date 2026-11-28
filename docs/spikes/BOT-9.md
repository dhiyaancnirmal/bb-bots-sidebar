# BOT-9 · Slice 1: sidebar and one bot page

Two surfaces, both built in the BOT-2 dev instance and never installed on a live
BB server:

1. **Home sidebar** (`experimental_threadList`, an exclusive slot). Bots with
   their threads inline, plus normal threads in the same list under "Threads",
   in OpenBot's row anatomy: avatar with a felt count badge, name and role
   badge, last message preview, clock time, a hover "+" for a new
   conversation, a context menu (new conversation, in project, in worktree,
   edit bot, projects).
2. **Bots nav panel** (`navPanel` with its own `experimental_sidebar`). The same
   list on the left; the page is OpenBot's agent page: header with avatar, name,
   role badge and thread tabs, then either the open thread (`ThreadChat`) or an
   empty-state welcome with the new-conversation composer. Routes:
   `/plugins/bots-sidebar/bots`, `/bots/<botId>`, `/bots/<botId>/<threadId>`.

## First check: tabs and relaunch

Question: does BB restore tabs and their routes on relaunch, and can a plugin
run `panel.newTab`?

**Plugin: no.** `PluginCommandContext` (SDK 0.6.79 declarations, read in full)
has three members: `threadId`, `projectId` and `openPanel(options)`. A command
cannot run a host action such as `panel.newTab`. `openPanel` opens one of the
plugin's own panel components in the focused side panel. For navigation,
`useBbNavigate().toPluginPanel(path, { subPath })` moves the current view to the
plugin panel and has no new-tab option.

**What Cmd+T does in the web build (BOT-2 dev instance, 0.6.157), observed:**
Ctrl+T on a thread page opened a "New tab" in that thread's right side panel,
beside the Info and Git tabs. After a reload the side panel came back with its
tabs. The state is stored per thread in localStorage under
`bb.thread.fixedPanelTabsState-<threadId>-1`, with a `lastUsedAt` stamp; the
bundle expires entries after 14 days (`12096e5` ms). The route in the main area
was reloaded from the URL, so a route restore comes from the URL, not from a
tab.

**Not verified here:** whether the Mac desktop shell's top-level tabs (the ones
BOT-6 saw in Devin Desktop and in bb.app's File > New Tab) restore their routes
after a relaunch. Dahj has no desktop shell, so I could only drive the web build,
where Cmd+T gave a side-panel tab. The coordinator should check
the desktop relaunch once on the Mac. BOT-6's conclusion stands until then:
Bots is a nav panel that the user opens in a second tab or window by hand.
Nothing in slice 1 depends on the answer.

## Mobile

- BB mobile has no tabs. Bots is reached from the rail, which holds the panel
  icon, and the Home list shows the same bots in the drawer.
- `isCompactViewport` flags phone widths. In headless Chrome it is true even at
  1440 wide, because that browser reports `hover: none` and `pointer: none`.
  The sidebar therefore also checks `(max-width: 767px)` before it switches to
  phone row metrics (`hooks/use-compact.ts`).
- On a phone the drawer is about 270 px wide beside the rail. The Home rows use
  `data-compact` metrics: 60 px avatar, 44 px thread rows, no hover-only
  controls, the row "+" is hidden on touch.
- OpenBot's mobile app is React Native, so its web CSS has no phone variant.
  The "phone" reference frame is OpenBot's desktop CSS stretched to 390 px.
  The compact numbers come from `apps/mobile/DESIGN.md`.

## Frames

Taken in the dev instance with synthetic data (two bots, three threads) and in
the reference page `spikes/BOT-9/reference/sidebar.html`, which loads OpenBot's
real CSS through symlinks. OpenBot is PolyForm Noncommercial, so none of its CSS
is copied into this repo.

| Pair | Ours | OpenBot (from source) |
| --- | --- | --- |
| Desktop sidebar | `sbs-sidebar-desktop.png` | same image, right half |
| Desktop page header and tabs | `sbs-header-desktop.png` | same image, right half |
| Phone sidebar | `sbs-sidebar-phone.png` | same image, right half |

Rebuild one with:

```
spikes/BOT-9/shoot.sh STEPS.js OUTDIR
python3 -I spikes/BOT-9/side-by-side.py OURS.png REF.png OUT.png --ours-box x,y,w,h --ref-box x,y,w,h --scale N
```

## Known differences

- The header pair shows our active tab truncated ("Plan the empty…") where
  OpenBot shows the full title. Both use OpenBot's 140 px tab width; the reference
  has fewer tabs and more room.
- The avatar art is Tobi's `BotIcon`, not OpenBot's Bloub shapes.
- The Bots section header has a "+" (create bot or project). OpenBot's sidebar
  has none, because its bot creation lives elsewhere.
- The bot page shows no OpenBot per-thread chrome (model and harness picker,
  switch markers, skills). Those are later slices.
- Mobile entry: Bots is reached from the rail icon. There is no "open Bots"
  control in the Home list's section header.
- Dark theme is not checked.

## Start a conversation, checked live

In the dev instance: Bots panel, Lyra, picked Demo 1 (the scripted ACP agent) in
the composer, typed a message, Enter. The page created thread `thr_ksh2yhhkkd`
through `conversation_create`, opened it, and the thread appeared under Lyra in
the panel sidebar and in the Home sidebar (frames `e5-panel-after.png` and
`e5-home-after.png`). The agent turn itself failed with MODULE_NOT_FOUND: the
dev instance's ACP provider still points at a deleted BOT-3 worktree path. That is a
dev-instance seed problem, not the plugin's.

## Reference setup

`spikes/BOT-9/reference/sidebar.html` loads OpenBot's real CSS, which is not in
this repo (PolyForm Noncommercial). To rebuild the reference frames:

1. Clone `github.com/nightly-labs/openbot` under `/dev/shm/dnirmal/`.
2. In an empty serving folder, copy `sidebar.html` and add symlinks: `ob` to the
   clone's `packages` folder, `app-shell.css` to
   `src/renderer/src/styles/app-shell.css`, and `inter.woff2` to BB's Inter
   Variable file (from the dev instance's `bb-app` assets).
3. Serve it with `python3 -m http.server --bind 127.0.0.1 <port>`, open
   `sidebar.html` (add `?phone` for the 390 px layout) and screenshot it.
