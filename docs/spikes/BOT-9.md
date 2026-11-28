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

**Answer: neither matters for a top-level Bots tab, because BB's tabs are not
top-level.** Cmd+T (`panel.newTab`) opens a tab in a thread's side panel, not a
second app tab with its own route.

Evidence, from the 0.6.157 host bundle and the pinned SDK declarations:

- `panel.newTab`, `panel.nextNewTabItem` and `panel.previousNewTabItem` sit in
  the keybinding table with the other `panel.*` actions (side panel).
- The tab state key is `bb.thread.fixedPanelTabsState`. The persisted entry
  has a 14 day TTL (`12096e5` ms) and holds panel tab ids such as
  `new-tab:new-tab:none` and `git-diff:git-diff:none`. Tab restore is therefore
  per thread side panel, with a 14 day cutoff. A route is not restored by it.
- `PluginCommandContext` carries `threadId`, `projectId` and `openPanel`. It
  has nothing that runs a host action, so a plugin cannot invoke `panel.newTab`.
- `useBbNavigate().toPluginPanel(path, { subPath })` is the one way a plugin
  moves to its panel. It navigates the current view.

Consequence for the plan in `docs/plan/plan.md`: Bots is a rail destination in
the main view, not a second app tab. Dhiyaan can still keep a second BB window on
the Bots rail icon by hand (BOT-6).
No code depends on this. I did not drive Cmd+T in the dev instance; the
statements above come from the bundle and declarations, not from a recorded
relaunch.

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

- The avatar art is Tobi's `BotIcon`, not OpenBot's Bloub shapes.
- The Bots section header has a "+" (create bot or project). OpenBot's sidebar
  has none, because its bot creation lives elsewhere.
- The bot page shows no OpenBot per-thread chrome (model and harness picker,
  switch markers, skills). Those are later slices.
- On the dev instance a message cannot be sent from the composer: no model is
  configured there, so the send button stays disabled. Starting a conversation
  is covered by `tests/bot-page.test.tsx` (the page calls `conversation_create`
  with the composer's request) and by the server tests that call
  `conversation_create` against the SDK fake host.
