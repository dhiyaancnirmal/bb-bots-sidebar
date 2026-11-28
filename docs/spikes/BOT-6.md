# BOT-6 · S4: bots in their own tab or window

Question: can BB's desktop shell open a plugin page in its own window, the way
Devin Desktop opens bots? If not, a tab.

**Answer: no, not from a plugin.** The installed desktop shell (bb.app 0.50.1)
and the host's plugin SDK (0.6.157) give a plugin no way to open a BB window.
A user can open a second BB window by hand and go to the plugin page there. Use
a Bots nav panel: a rail destination with its own sidebar, the same shape as
Devin's Bots.

**Correction (coordinator, 2026-11-28, after Dhiyaan's answer).** Devin's split
is a tab, not a window. Devin has browser-style tabs in its title bar. Dhiyaan
keeps two of them: Home first, for coding sessions, and Bots second. A new tab
(the "+" button) opens at Home. Each tab has its own rail and sidebar, so the
Home tab shows Sessions and the Bots tab shows the bot list. Checked with Cua
Driver: two tabs labelled "Bots" and "Home" in one 840 × 973 window.

BB has tabs too. File > New Tab (Cmd+T, command `panel.newTab`) and Reopen
Closed Tab (Cmd+Shift+T) open panel tabs at the default page. The app SDK's
`navigate` can open a plugin panel, a thread or a split, but it has no
new-tab option. So the Devin shape maps to BB this way: the user opens a
second tab once and points it at the Bots panel. Still open: whether BB
restores tabs and their routes on relaunch, and whether a plugin can run
`panel.newTab`.

The sidebar that shows bots and normal threads together is BB's Home sidebar
(Dhiyaan, 2026-11-28), not the Bots panel's. That needs the exclusive thread
list slot, as Tobi's plugin uses it, so it must be tried in BOT-2's dev
instance first.

Checked 2026-11-28 on the Mac: Devin Desktop 1.141.2, bb.app 0.50.1, host
plugin SDK 0.6.157 (`bb plugin types --check` in this repo reports
"host is 0.6.157"). The repo still pins SDK 0.6.79.

## Devin Desktop's split

Observed with Cua Driver, in the background, without starting a session or
changing a setting. The frames are kept outside the repo because they show
private sessions.

| Frame | What it shows |
|---|---|
| 01 | Launch state: one window titled "Bots Devin" with a single **Bots** tab |
| 02 | The same window after clicking **Home** on the rail: the tab becomes Home |
| 03 | A bot (clicked on the rail): the tab becomes the bot, the sidebar stays the Bots list |
| 04 | File > New Agent Window: a second window, same shell, opened at Home |

What Devin does:

- **I found no bots-only window.** Bots is a rail destination inside
  Devin's agent window, beside Home, Search, Security and More. Below a
  divider, the rail also pins each bot's avatar.
- **The rail swaps the sidebar.** Home shows a Sessions list (New session,
  Recent). Bots shows a Bots list (`+`, `…`, one row per bot with avatar,
  name and last message).
- **The window has browser-style tabs.** A tab strip sits in the title bar,
  with back and forward buttons and a `+` New tab button. A rail click
  navigates the current tab rather than opening a new one. The window title is
  "<tab title> Devin". New tab added a second tab in the accessibility tree;
  its frame could not be captured (see Limits).
- **Opening a bot keeps the Bots sidebar.** In frame 03 the bot's conversation
  fills the main area while the sidebar still lists bots, with the bot's
  Sessions underneath.
- **Second windows are generic.** File > New Agent Window opens another agent
  window at Home (frame 04). From there the user can click Bots, so "bots in
  another window" is just a second window navigated to Bots. File also has
  New IDE Window, for Devin's VS Code-based editor. A title-bar dropdown
  labelled "Agents" appears to switch between the two modes. That is inferred
  from the app's command strings ("Switch to IDE mode", "Switch to Devin Agent
  Window"); I did not open the dropdown or an IDE window.
- **Sizes.** Every agent window measured 840 × 973 pt. That is AeroSpace's
  tiling on this Mac, not Devin's default, so it says nothing about Devin's
  own sizing.

So the task's premise, that Devin opens bots in a separate window, is not
confirmed. What I saw is Bots as its own rail destination and sidebar in the
same window, which any agent window can show. Three menus stayed closed (see
Limits) and could still hold a pop-out item.

## BB's desktop shell

Evidence is the desktop shell's own TypeScript, recovered from the source maps
in `/Applications/bb.app/Contents/Resources/app.asar` (`dist/main.js.map`,
`dist/preload.cjs.map`), plus the host SDK's type declarations.

### 1. A plugin opening a BB window: no API

- The SDK has no window API. `bb-plugin-sdk-app.d.ts` (0.6.157) has no
  `openWindow`, `newWindow` or `BrowserWindow`. Plugins can register commands
  (`PluginAppCommands.register`) but cannot run the built-in `window.new`
  command.
- The preload bridge (`window.bbDesktop`, `preload.ts:666`) also has no
  "open window" call. Its `openApplicationUrl` hands a URL to the OS and
  refuses `http`, `https` and `bb` (`packages/domain/src/application-url.ts`),
  so it cannot open BB routes. The bridge is also not part of the SDK.
- No deep link opens a route. The bundled `main.js` contains no
  `setAsDefaultProtocolClient` or `open-url`, and `Info.plist` declares no
  `CFBundleURLTypes`. `second-instance` only focuses an existing window or
  opens one at the default URL (`main.ts:2923-2931`).

### 2. `window.open`, or navigation target `tab`, from the app: sent to the system browser

- Every BB window denies `window.open`. Any `http`, `https` or `mailto` URL
  goes to `shell.openExternal`, the system browser
  (`desktop-window-factory.ts:402-408`, `desktop-external-url.ts`).
- The SDK documents navigation target `"tab"` as opening "in a browser tab"
  and says native shells handle that new-window request "using their existing
  policy" (`ExperimentalSidebarNavigationActions.activate`). The bullet above
  is that policy, so in the desktop app a `tab` target should leave BB for the
  system browser. This is read from source and was not tried.
- Target `split` stays in the window: it opens the destination as a pane
  beside the current one, so Bots can sit next to a thread.
- The link context menu offers "Open in Browser" (system browser) and "Copy
  Link" (`desktop-context-menu.ts:139-150`), but no "Open in new window".

### 3. A user doing it by hand: possible, at the default page

Read from source; not tried on the live app.

- File > New Window (Cmd+Shift+N, `menu.ts:17`,
  `desktop-menu-shortcuts.ts:19`) calls `createApplicationWindow` with
  `initialUrl: currentWindowUrl` (`main.ts:833-838`). That is the server URL
  the shell last loaded (`main.ts:2198-2200`, `loadBbApp(serverUrl)` at
  `main.ts:2268-2270`).
- All three `createApplicationWindow` callers (`main.ts:834`, `2927`, `2940`)
  pass that same URL. No caller passes a route.
- Saved window state is bounds only, with no URL (`window-state.ts`,
  `types.ts:30`), so a second window does not reopen at the plugin page.
- A plugin page renders in any window. A navPanel owns the route
  `/plugins/<pluginId>/<path>/*`, so once a second window is open, clicking
  the Bots rail entry shows it there. That matches Devin's second-window
  behavior.

No test plugin was needed. The source answered the question, and none of the
three paths took a route URL.

## Recommended shape

**A Bots nav panel with its own sidebar.** It is BB's equivalent of Devin's
Bots rail destination.

- Register `app.slots.navPanel({ id: "bots", title: "Bots", path: "bots", … })`
  for the rail entry and the page. Use `experimental_useBadge` for live work
  or waiting input. Use `experimental_usePageTitle` so the window title follows
  the open bot, like Devin's "<tab> Devin".
- Use `experimental_sidebar` for the Bots list. While the panel route is
  active, it replaces BB's thread list. Home keeps BB's normal sidebar, the
  same way Devin's rail swaps Sessions for Bots.
- Render bot conversations inside the panel at `/plugins/<id>/bots/<botId>/<threadId>`,
  with `ThreadChat` (or S1's renderer). The SDK says other routes keep their
  usual sidebar. A bot conversation opened as a normal thread route would
  switch the sidebar back to BB's thread list, unlike Devin's frame 03.
  Rendering inside the panel keeps the Bots sidebar, and back and forward
  then walk bot history through `toPluginPanel(path, { subPath })`.
- Leave "Bots in its own window" to the user: New Window, then click Bots. No
  plugin code is involved, and it matches Devin's New Agent Window. If
  Dhiyaan wants a one-click "Open Bots in new window", BB's desktop shell
  needs a new SDK API. A plugin cannot add one.
- The panel is additive: no exclusive slot. It can run next to Tobi's sidebar
  on a dev instance.

**For the coordinator:**

- The brief says "the sidebar shows bots, with their threads inline, and
  normal threads together". With this shape, Home's sidebar stays BB's own
  list and the Bots sidebar is the panel's. The panel's sidebar can still list
  normal threads under the bots, through `experimental_useSidebarThreads()`.
  Dhiyaan should confirm which sidebar he means.
- Rendering bot threads inside the panel depends on S1 (BOT-3), which tests
  ThreadChat or a custom renderer on a plugin page.

## Limits

- Frames came from background capture. Under AeroSpace, a window on a hidden
  workspace stops repainting, so the two-tab state and the new-tab page were
  read from the accessibility tree and have no frame.
- Not seen: the "Agents" dropdown's options and Devin's IDE window. These
  menus were not opened: the rail's More, the Bots list's `…`, and the
  per-bot More. Web dropdowns in a background window refuse to open without
  bringing Devin to the front.
- BB's New Window path is read from source and was not run on the live app.
- The SDK claims cover host SDK 0.6.157 (also checked in 0.6.205), not the
  0.6.79 pin.
