# BOT-3 · S1: render a thread in OpenBot's style, with switch markers

**Question.** Can a plugin page draw a real BB thread the OpenBot way, including a marker at the seam between two linked threads, for one manual and one automatic switch?

**Answer: yes, with route 1 (our own renderer over `threads.timeline`).** Route 2 (stacked `ThreadChat`) is a partial yes. Route 3 (content script on BB's own thread view) is a yes for the marker and a no for one continuous conversation.

| Route | Verdict | One line |
|---|---|---|
| 1. `threads.timeline` + own renderer | **Yes** | Matches OpenBot's measured marker and bubble styles exactly; we own every pixel, and we also own streaming, tool cards, paging and the composer. |
| 2. `ThreadChat` embedded, restyled | **Partial** | Several instances stack on one page, and the markers sit between them. Colours restyle through CSS variables, bubbles through fragile selectors; the layout stays BB's. Native streaming, tool cards and composer come free. |
| 3. Content script restyling BB's own view | **Marker yes, one conversation no** | It can inject the marker above a thread that continues another. The earlier thread is not in that DOM, and the script has no SDK or RPC. |
| Hybrid: route 1 history in `ThreadChat`'s `leadingContent` | **Yes** | Route 1 history and both markers above one native live thread with BB's composer. The live thread keeps BB's look. |

## What was run

Everything ran on Dahj, bound to `127.0.0.1`, with test content only. Nothing was installed on the live BB server.

- **Throwaway BB server.** The public npm package `bb-app@0.50.1` ships the real server and the web UI. The copy installed on Dahj (`~/.bb-machines/.../bb-app`) is a host-only subset with no `server/dist`, so it cannot serve. `spikes/BOT-3/up.sh start` installs the full package into `$ROOT/bbapp` and starts it with `--data-dir $ROOT/data --server-bind-host 127.0.0.1 --server-port 47301 --host-daemon-port 47302 --no-in-app-updates --bundled`. It needs no sign-in: the onboarding flow clicks through without connecting any account. A `tbb` wrapper unsets the thread env vars and pins `BB_SERVER_URL`/`BB_HOST_DAEMON_PORT`, so the CLI cannot reach the live server. BOT-2 is solving the same bring-up; this command may save them time.
- **Thread content without credentials.** `spikes/BOT-3/fake-acp-agent.mjs` is a small scripted ACP agent (about 80 lines). BB's built-in ACP provider runs it as a custom agent (`bb plugin config provider-acp set customAgents ...`), so BB produces real threads: user and assistant messages, a file read and a command tool call, a provisioning row. Three agents (Alpha, Beta, Gamma) stand in for three harnesses.
- **Spike plugin** `spikes/BOT-3/bb-plugin-bot3` (plugin id `bot3`, never `bots-sidebar`): `server.ts` stores the links (`bb bot3 link <from> <to> --kind manual|automatic --text ...`), `app.tsx` has the route 1 and route 2 pages, `content-script.ts` is route 3, `openbot.css` holds the styles.
- **Test chain.** Seam A (Alpha) → *manual switch* → Seam B (Beta) → *automatic switch* → Seam C (Gamma).
- **Browser.** BB's headless browser on Dahj (`bb browser-automation`), 1280×1000 viewport, closed at the end.

## The OpenBot anatomy

Source: `packages/ui/src/features/conversation/ChatActionMarker.tsx`, `styles/messages.css`, `ChatMessageRow.tsx`, `packages/ui/src/styles/primitives.css`, `packages/brand/src/tokens.css` in the OpenBot clone.

The reference frame is `docs/spikes/BOT-3/openbot-anatomy.jpg`. It is a static page (`spikes/BOT-3/reference/anatomy.html`) whose markup copies OpenBot's DOM and class names and which loads **OpenBot's own CSS files**. Its markup is hand-written, so it proves the CSS, not the Solid component logic. The BOT-7 reference frames do not exist yet; swap them in when they do.

Marker anatomy, as measured on that page and as drawn by route 1:

| Part | Value |
|---|---|
| Marker box | 680px wide (`min(680px, 100% - 24px)`), 24px high, centered, no background |
| Text | 13px / 18px, `#979797` (muted), letter-spacing 0 |
| Content | label + `<time>` side by side, 4px gap |
| Label | no wrap, **6px** end padding |
| Row spacing | 12px above every entry; the entry right after a marker sits 4px below it |
| Switch text | automatic: `Usage limit reached. Switched to {model}.` (OpenBot i18n `status.agent.modelSwitchedForLimit`); manual: our own `Switched to {model}.`, same anatomy |

**Correction to `openbot-design.md`.** The design doc says the label's end padding is 4px. OpenBot's source (`messages.css:1190-1195`) sets `--openbot-space-1-5`, which computes to 6px on the reference page. The spike uses 6px.

Message bubbles: 22px radius, padding 8px 12px, 15px / 1.625. Agent bubble `#212121` (`ui-bubble-variant-muted`), user bubble `#242424` (`secondary`), both with `#fff` text.

## Route 1: `threads.timeline` and our own renderer — **yes**

Frame: `docs/spikes/BOT-3/route1-transcript.jpg`. Both switch markers, next to the OpenBot ones they copy: `docs/spikes/BOT-3/markers-side-by-side.png` (left OpenBot, right route 1; top manual, bottom automatic).

![Markers, OpenBot left and route 1 right](BOT-3/markers-side-by-side.png)

- **Data path works.** `useSdk().threads.timeline({ threadId, includeNestedRows: "true" })` is available to a plugin page. There is no `readTimeline`; the call is `threads.timeline`. Rows come back as `conversation` (user and assistant text), `work` (file read, command, with `presentation` label, glyph and title), `system` (provisioning) and `turn` rows. A turn row's `children` hold the commentary and tool calls, and **the final assistant message is a sibling row after the turn row**. The renderer flattens `turn.children` and draws rows in order.
- **Assistant text** goes through the host `Markdown` component, so it brings BB's 13px typography, BB's block spacing and BB's inline-code chips. Three CSS rules fix those (`font-size: inherit`, 12px between blocks, a dark chip). Frame with a list, inline code and a code block: `docs/spikes/BOT-3/route1-markdown.jpg`. **The code block keeps BB's chrome** (language label, copy and wrap buttons, BB's syntax colours): matching OpenBot's `.message-code-block` means overriding more host classes or rendering markdown ourselves.
- **Style match, measured.** `spikes/BOT-3/measure-compare.js` loads the reference page and the route 1 page in one browser and compares computed styles. Result in `docs/spikes/BOT-3/measure-compare.json`: **0 differences** across nine elements: the marker box, content, label and time; the user and agent bubble containers; and the text inside them (`.message-copy` against `.ob-copy`, the markdown `p` and `strong`). Properties compared: font size, line height, weight, colour, background, radius, padding, margin, gap, label padding, and marker width and height. Bubble and text heights are excluded because the sample text differs. The first run of this compare, which only read the bubble containers, reported 0 differences too and missed two real ones in the text (user line-height 24.4px against OpenBot's 20px, bold 700 against 600); the compare now covers the inner text and both are fixed.
- **The seam.** The link (`from`, `to`, `kind`, label, time) is plugin-owned data in `bb.storage.kv`, written by `bb bot3 link`. The page follows `from → to` links, loads each thread's timeline and draws a marker before the first row of every thread that has an incoming link. This is the data BOT-9's bot store keeps; BB's native `sourceThreadId` (set by the composer handoff, BOT-5) would supply the link and the plugin only adds the reason.

What route 1 cannot do for free:

| Capability | Finding |
|---|---|
| **Streaming** | **Partial text is not in `threads.timeline` on this rig, but it is in the event log.** With a 10 s slow reply (`SLOWDEMO`), three probes ran during the turn. (a) `timeline` rows (`/plugins/bot3/streamprobe/<id>`): `maxSeq` rose 22 → 23 → 25 → 27 → 30 and the thread status was `active`, but the assistant row appeared only at the end, as one 420-character row. (b) The native `ThreadChat` whole-container text went 56 → 483 characters in one step at the same moment, so the native chat does not show partial text for this bridge either. (c) The raw event log (`bb thread log --format json`, the same endpoint as `threads.events.list`) showed `item/agentMessage/delta` events accumulating during the turn (2, 4, 7, 9, 10 events at about 1.5 s steps) and compacted into one after `turn/completed`. So a plugin can build live text from the delta events, at the cost of its own accumulation and compaction handling. I ran (c) through the CLI, not the SDK call. The scripted ACP agent is not a Claude or Codex bridge, so real streaming is **unverified**. |
| **Live updates** | The page polls every 1 s (a full `timeline` re-read). `afterTag` works and returns `{ maxSeq, tag, delta: { upsertRows, patchRows (ops like `["set",["children"],null]`), fields } }`, so a cheaper loop is possible but we would implement the patch-merge. The SDK also has `threads.events.wait` and `threads.wait` (long-poll style); I did not call them. I found no push channel for timeline reads; I have not proven there is none. Observed: a finished turn appeared within the 1 s poll. |
| **Tool cards** | We draw a one-line stand-in (glyph, label, title). Expandable output, diffs, approvals, questions, plan steps, delegation and workflow rows are all separate row kinds to render. The host's cards are not reusable from a plugin page. |
| **Scrolling and long threads** | Our page owns scrolling. The response pages by segment (`timelinePage.olderCursor`, `beforeAnchorId`, `segmentLimit`) and defers content (`contentDeferred`, `deferContent`). **Untested**: the test threads are short and `olderCursor` was null. |
| **Composer** | None. `ThreadChat` has no composer-only variant: `variant="full"` draws that thread's timeline as well as the composer. So the options are the hybrid below (the live thread renders BB's way) or our own composer on `threads.send`, which would have to rebuild attachments, mentions, queueing, steering and the permission picker. |
| **Light theme** | Dark scheme only in the spike. |

The host's own advice (`ThreadChat` docs) is not to rebuild the timeline. The spike shows the rebuild is feasible for messages and markers and costly for everything else.

## Route 2: `ThreadChat` embedded and restyled — **partial**

Frames: `docs/spikes/BOT-3/route2-threadchat.jpg` (timeline-only instances) and `docs/spikes/BOT-3/route2-with-composer.jpg` (last instance as `variant="full"`).

- **Several instances on one page: yes.** Three `ThreadChat variant="timeline" layout="document"` instances stack in a scrolling column, with our marker component between them. The marker is the same component as route 1, so both markers match OpenBot.
- **Streaming, tool cards, read tracking, copy actions: native**, because the host renders the chat. Tool calls collapse into BB's "Worked for 186ms" row.
- **Composer: yes, for one thread.** `variant="full"` on the last instance shows BB's composer, bound to that thread (here Seam C). Its column is wider than the timeline instances' (visible in the frame), so a stacked page needs spacing fixes.
- **Restyle depth.**
  - *CSS variables carry through.* Setting `--foreground`, `--background` and `--border` on a wrapper re-themed the chat to OpenBot's dark palette without touching host DOM.
  - *Bubble shape needs host selectors.* BB's user bubble is `rounded-xl border bg-surface-recessed px-4 py-2.5 text-sm`; getting OpenBot's 22px pill needs `[data-timeline-row-id] .rounded-xl.border { ... }` and for assistant text `[data-markdown-preview]:not(.rounded-xl *) { ... }`. The host exposes only a few stable data attributes (`data-timeline-row-id`, `data-message-column`, `data-markdown-preview`); the rest are Tailwind classes, so any BB release can break these rules. A first attempt double-wrapped the user bubble (my `[data-markdown-preview]` rule also matched the text inside it) and needed the `:not()` fix.
  - *Not restyleable by CSS:* the "Provisioned thread" and "Worked for" rows, the always-visible copy and time action rows (OpenBot shows them on hover), the 12px / 4px row rhythm and the agent avatar gutter. These are BB's structure.
- Not run: `messageActions` and `leadingContent` (the other two props of `ThreadChat`).

## Route 3: content script on BB's own view — **marker yes, continuity no**

Frame: `docs/spikes/BOT-3/route3-content-script.jpg` (BB's own page for Seam B, with the injected marker above its first row).

- A content script (`app.contentScripts.register`) can inject a `<style>` and a marker node into BB's DOM at `/projects/<p>/threads/<id>`. A `MutationObserver` keeps the marker in place and the disposer removes every node it added.
- The script gets no SDK, RPC or thread snapshot: its context type has only `pluginId`, `generation`, `signal` and an optional thread-row status setter, and the SDK docs say it "deliberately has no route/project/thread snapshot yet". The spike works around that by having the route 1 page write the links into `localStorage`. A production version would need a real channel, or a thread id parsed from the URL plus a fetch of the plugin's HTTP route.
- It decorates only the thread on screen. Seam A's history is not in Seam B's DOM, so there is no single-conversation view, and the marker is the first thing in the list.
- Restyling BB's DOM from a stylesheet has the route 2 fragility, and it also needs a matching dark app theme: the frame shows dark bubbles on BB's light page, and the bubble text, still BB's dark ink, is unreadable on them. `bb.themes` can ship an app-wide palette (Settings → Appearance) but cannot restructure DOM. **Not built**: it was out of the spike's scope and cannot change the verdict.
- Everything else (streaming, tool cards, composer, scrolling, live updates) stays BB's own, which is the route's one advantage.

## The hybrid: route 1 history above a native live thread — **works**

Frame: `docs/spikes/BOT-3/hybrid.jpg`. The page (`/plugins/bot3/hybrid/<root>`) renders one `ThreadChat variant="full" layout="contained"` for the last thread in the chain and passes the earlier threads' route 1 transcript and both markers as `leadingContent`. The history and markers scroll with the conversation above the live thread, and BB's composer sits below it, bound to the live thread. The test chain's live thread is Seam C; the automatic marker sits directly above it.

The price is visible in the frame: **the live thread renders in BB's style** (outlined user bubble row with copy actions, "Provisioned thread" and "Worked for" rows, hover actions, BB's column width), so the page changes look at the seam between history and live. Streaming, tool cards, approvals, questions and the composer are all native for that thread. When the thread settles, the next switch would turn it into history and route 1 would draw it.

## Recommendation for slice 1 (BOT-9)

**Use route 1 for finished history and markers, and the hybrid for the live thread.** Do not make route 1 the whole page until streaming is verified on a real provider.

Why: only route 1 gives OpenBot's exact message, marker and row rhythm (0 computed-style differences on the elements compared), and one continuous view across linked threads, with the seam data in the plugin's own store. Route 2 cannot reproduce OpenBot's structure, and route 3 cannot join threads. The live thread needs streaming, tool cards, approvals and a composer, which route 1 does not have and which `ThreadChat` provides.

What this costs BOT-9, in order of risk:

1. **The live thread does not look like OpenBot.** Decide whether slice 1 accepts that (the hybrid) or pays for our own live renderer. Restyling the live `ThreadChat` is the route 2 job: variables work, bubble shape works through fragile selectors, structure does not.
2. **Streaming in our own renderer**: the timeline does not show partial text on this rig; the event log does. If slice 1 wants OpenBot-styled live text, build it on `item/agentMessage/delta` events and verify on a real Claude or Codex thread first.
3. **Tool cards in history**: render the common ones (command, file read, file change, search, approval, question) ourselves, or fall back to a one-line row for the rest.
4. **Live updates and paging**: implement the `afterTag` delta merge and `olderCursor` paging, with a scroll anchor so loading older segments doesn't jump.
5. **Markdown**: the host `Markdown` brings BB's code-block chrome; matching OpenBot's code blocks needs more overrides or our own renderer.
6. **Light theme**: the design doc lists light tokens; the spike only built dark.

## Deviations from the design (build-design report)

| Element | OpenBot design | Built in the spike | Status |
|---|---|---|---|
| Marker box, label, time | 680 × 24, 13/18 muted, 4px gap, label end padding | same, label end padding 6px | Matches OpenBot's CSS; **corrects the design doc's 4px** |
| User and agent bubbles | 22px radius, 8/12 padding, 15px, `#242424` / `#212121` | same, text line-height 20px (user) | Matches (compared) |
| Switch label wording | automatic: "Usage limit reached. Switched to {model}." | same; manual: "Switched to {model}." | **Deviates**: OpenBot writes no manual marker; wording is ours |
| Marker content | optional actor avatar, reason, history toggle | label and time only | Not built |
| Tool calls | OpenBot's own steps UI | one-line glyph, label and title | **Deviates**: stand-in only |
| Code blocks | OpenBot `.message-code-block` | BB's host code block (label, copy, wrap) | **Deviates** |
| Theme | dark and light | dark only | Light missing |
| Entry animation, hover time and actions | per OpenBot | none | Not built |
| Avatar gutter, author names | per OpenBot | none | Not built |

## Things the spike did not settle

- Streaming on a real Claude or Codex bridge, long-thread paging, parallel instances beyond three, `bb.themes`, `threads.events.wait`, and the SDK form of the event-log call (I used the CLI).
- Whether `ThreadChat`'s idle "Working..." text, present in the DOM of each embedded instance, is ever visible. It was not visible in the frames.
- Marker `time` uses the browser's timezone; the test browser is UTC-5, so `10:42Z` shows as 5:42 AM.

## Reproduce

```sh
spikes/BOT-3/up.sh start                     # server on 127.0.0.1:47301, CLI at $ROOT/bin/tbb (ROOT defaults to /dev/shm/$USER/BOT-3)
T=${BOT3_ROOT:-/dev/shm/$USER/BOT-3}/bin/tbb
$T plugin config provider-acp set customAgents '[{"id":"alpha","displayName":"Alpha Agent","command":"node","args":["<repo>/spikes/BOT-3/fake-acp-agent.mjs","Alpha"]}, ...]'
(cd spikes/BOT-3/bb-plugin-bot3 && npm ci && $T plugin build && $T plugin install . --yes)
$T project create --name "Greeter demo" --root <a git repo> --host <host id>
$T thread spawn --project <id> --provider acp-alpha --title "Seam A" --prompt "... Show the tools you use."
$T bot3 link <A> <B> --kind manual --text "Switched to Beta Agent." --at 2026-11-28T10:42:00Z
# open http://127.0.0.1:47301/plugins/bot3/transcript/<A>   (route 1)
#      http://127.0.0.1:47301/plugins/bot3/embedded/<A>[/full]   (route 2)
#      http://127.0.0.1:47301/projects/<p>/threads/<B>   (route 3, after visiting route 1 once)
spikes/BOT-3/up.sh stop
```

Notes: the scripted agent answers every prompt with a tool-call transcript unless the prompt contains `MARKDOWNDEMO` (list and code block) or `SLOWDEMO` (a slow reply). All screenshots show made-up threads and a synthetic project.
