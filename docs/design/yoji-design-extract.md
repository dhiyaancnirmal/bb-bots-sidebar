# Yoji × Capy reference teardown (Wave 0)

Source basis: `github.com/firecrawl/yoji` cloned with `--depth 1` at `/dev/shm/dnirmal/yoji-ref`, commit `fe64777` (`Export yoji from fa64f3b84a54 (#4)`), inspected 2026-11-30. Capy evidence is the public `https://capy.ai/` page inspected without signing in. Unless marked **Inference**, every claim below is verified in the cited file/line range or public page.

## Exact tokens

### Color and theme

Yoji is a dark-native neutral interface with a pink accent. Dark tokens are real CSS custom properties, not Tailwind assumptions (`src/renderer/src/styles.css:18-53`):

- Surfaces: `--bg: oklch(14.66% .0015 286.15)`, `--panel: oklch(18.59% .0017 286.15)`, `--card: oklch(20.77% .0018 286.15)`, `--card-hover: oklch(23.34% .0019 286.15)`, `--popover: oklch(24.31% .0019 286.15)`, `--muted: oklch(33.05% .0023 286.15)`.
- Text/icons: `--text: oklch(97.02% .0006 286.15)`, `--text-2:#8E8E91`, `--text-3:#636366`, `--icon:#6E6E72`.
- Border/highlight opacity is mostly white alpha: `--b1` 8%, `--b2` 12%, `--b3` 16%; `--section` 3.5%, `--sec` 8%, `--sec-h` 11%, `--row-hover` 2.5%, `--sel` 6%, `--focus` 20% (`src/renderer/src/styles.css:28-36`).
- Accent: `--acc:#FF6FFF`; `--acc-soft:color-mix(in oklab,#FF6FFF 16%,transparent)`; filled accent `--acc-fill:#E44DE4` with `--on-acc:#FFFFFF` (`src/renderer/src/styles.css:41-43`).
- Status hues: red `oklch(64% .19 25)`, orange `oklch(74% .15 55)`, yellow `oklch(85% .14 95)`, green `oklch(70% .15 155)`, purple `oklch(62% .17 295)`, blue `oklch(68% .15 250)` (`src/renderer/src/styles.css:44`).

Light mode is warm-neutral rather than inverted blue-grey: `--bg:#f5f5f4`, `--panel:#fcfcfb`, `--card:#fff`, text `oklch(23.5% .003 90)`, text-2 `oklch(46.5% .005 90)`, icon `oklch(56% .005 90)`; borders switch to black alpha (`--b1` 8.5%, `--b2` 12%, `--b3` 20%); accent becomes `#E44DE4`, accent text `#B32FB4` (`src/renderer/src/styles.css:56-82`).

### Elevation, borders, radii, focus

- Shadows are small layered black-alpha shadows. Dark popover: `0 16px 40px oklch(0% 0 0/.38),0 3px 8px .../.18,0 1px 1px .../.13`; card `0 1px 2px .../.18`; lift `0 6px 18px .../.35`; toast `0 1px 2px #0003,0 8px 24px #0005` (`src/renderer/src/styles.css:37-40`). Light mode uses much softer versions (`src/renderer/src/styles.css:74-77`).
- Window geometry: outer window radius 16px, inset 8px, panel radius `calc(16px - 8px)` = 8px; the panel has 1px `--b1`, inset top highlight, and no heavy outer shadow (`src/renderer/src/styles.css:110-118`, `217-224`).
- Radius hierarchy is component-specific: 4-7px for dense controls/rows/calendar blocks, 8-10px for inputs/cards/docs tiles, 11px popovers, 12px Captain decision cards, 14px decided-card pills and docs pages, 16px window. Do not flatten this into one radius.
- Focus is tokenized three ways: inset hairline `--focus-ring`, round 2px ring `--focus-ring-round`, and ring past a gap `--focus-ring-gap`; normal browser outlines are removed and keyboard focus is gated by `:root:not(.pointer)` (`src/renderer/src/styles.css:35-36`, `101-105`).

### Spacing scale — important negative finding

There is **no global spacing scale** like OpenBot's `--openbot-space-*`. Yoji uses exact local geometry: 1px row gaps, 4/6/8/10/12/14/16/20/24/40/44/52px recurring component measurements. Examples: sidebar padding `0 10px 10px`, nav row padding `0 8px`, view header `0 14px 0 24px`, task rows `0 24px`, chat max width 720px (`src/renderer/src/styles.css:127-160`, `217-239`; `src/renderer/src/Agents.css:51-56`). **Do not invent a Yoji spacing token scale.** Map values deliberately to BB/OpenBot spacing tokens or preserve component-local measurements.

## Typography

- Bundled fonts are local variable fonts: Inter and Geist Mono, both `font-weight:100 900`, `font-display:block`; nothing loads from the network (`src/renderer/src/fonts.css:1-18`). Japanese extends the sans stack with Hiragino/Yu Gothic/Noto (`src/renderer/src/styles.css:89`).
- Body: `font:450 13px/1.4 var(--sans)`, `letter-spacing:-.01em`, optical sizing and antialiasing (`src/renderer/src/styles.css:94`). Buttons/inputs inherit the same font (`src/renderer/src/styles.css:95-97`).
- Mono is only for identifiers/code: `.id` uses Geist Mono weight 450 (`src/renderer/src/styles.css:99`); markdown inline code 12.5px and pre 12px/1.55 (`src/renderer/src/Agents.css:84-85`).
- Recurring type sizes: sidebar rows 13px/500; brand and view titles 14px/560 with `-.02em`; unread badge 10px/650; section labels 11.5-12px/500-600; task rows inherit 13px; metadata pills 11.5-12px; inbox detail body 14px/1.65; agent message text 14px/1.6; quick-add title input 18px/28px/500; document editor title 34px/1.22/600 (`src/renderer/src/styles.css:134-165`, `222-239`, `422-448`; `src/renderer/src/Inbox.css:58-64`; `src/renderer/src/Agents.css:64-85`; `src/renderer/src/Documents.css:42-44`).
- Times/counts use `font-variant-numeric:tabular-nums` in sidebar keys, inbox times, menus, document dates, and progress lines (`src/renderer/src/styles.css:163`; `src/renderer/src/Inbox.css:21`; `src/renderer/src/Agents.css:124-130`).

## Sidebar

Verified anatomy (`src/renderer/src/Sidebar.tsx:73-120`, `181-253`; `src/renderer/src/styles.css:127-216`):

1. Top traffic-light strip is 42px high; brand row is 36px high with logo + `yoji`, search (`⌘K`) and new-task (`N`) 28×28px icon buttons (`src/renderer/src/Sidebar.tsx:83-103`; `src/renderer/src/styles.css:130-148`).
2. Default width is 236px, user-resizable through `--side-user`; it becomes 200px below 1240px window width and an 84px icon rail below 980px (`src/renderer/src/styles.css:128-129`, `800-824`). The rail itself is an 8px hit target positioned 4px inside the sidebar edge (`src/renderer/src/styles.css:144-146`).
3. Primary nav rows are 30px high, 7px radius, 10px icon-title gap, `0 8px` padding, 13px/500 text, 16px icon slot, 1px vertical gaps. Hover is `--section`; selected is stronger `--sec`; both lift text/icon color (`src/renderer/src/styles.css:149-156`).
4. Titles ellipsize; accessories never wrap. At narrow widths rows progressively hide numbered command hints and other accessories through `data-steps` (`src/renderer/src/styles.css:157-164`; `src/renderer/src/Sidebar.tsx:91-103`, `241-253`).
5. Unread/count pill is minimum 16×16px, 8px radius, pink fill, white 10px/650 tabular count, and negative right margin so it aligns inside the row (`src/renderer/src/styles.css:165`). Overdue uses orange text/dot (`src/renderer/src/styles.css:161-176`).
6. Primary nav order in source: Inbox, Tasks, Agents, Calendar, Documents. Inbox and Agents badges are live counts; Agents icon switches to the animated thinking grid when any agent is working (`src/renderer/src/Sidebar.tsx:104-119`).
7. Projects appear under a 12px/500 muted section label with a hover-only 22px add button. Project rows reuse `.ni`; a shift-hint keyboard affordance shows `⇧1…⇧9` after Shift is held for 60ms outside editable text (`src/renderer/src/Sidebar.tsx:24-52`, `181-253`; `src/renderer/src/styles.css:965-978`).
8. Sidebar hide/show is a 250ms width + negative-margin slide using the standard curve. The panel margin animates with it; contents fade through `--side-fade` during edge drags (`src/renderer/src/styles.css:137-146`).
9. The bottom account row is 44px high, 9px radius, 28px circular avatar with a 1px border shadow, two lines (13px/500 name, 12px muted workspace/status), chevron at the end (`src/renderer/src/styles.css:206-215`).

## Cards

There are two card families.

### Generic task/board cards

Board columns are 272px wide, 12px radius, `--well` background, 4px padding; cards are 9px radius, `--card` background, 1px `--b1`, inset top highlight plus `--sh-card`, padding `9px 11px 10px`, hover raises only to `--card-hover`; selected strengthens border to `--b3` (`src/renderer/src/styles.css:702-735`).

### Captain ship/decision/form cards

These are the important reference for BB bot decision UX.

- Base card: max-width 560px, grid with 2px vertical gap, padding `11px 14px 12px`, 12px radius, `--card` surface, 1px `--b1`, inset highlight + card shadow, 13px/1.45 text (`src/renderer/src/Agents.css:177-178`).
- Kind header: 11.5px/600/16px in accent ink with icon, 5px gap (`src/renderer/src/Agents.css:180`). Title 13px/1.35/550; summary 12.5px/18px muted and one-line until opened; metadata 11.5px/16px Geist Mono (`src/renderer/src/Agents.css:181-188`).
- Actions row wraps with 8px gaps and 11px top margin. Lead action is solid pink; other options sit on quiet surface; ghost Other… is quieter. Buttons scale to `.97` on press through the global press rule (`src/renderer/src/Agents.css:191-199`; `src/renderer/src/styles.css:1002-1004`).
- Ship card anatomy: kind `Ship request`, PR title, one-line summary, repo#number + head commit in mono, Approve as lead, Deny as secondary (`src/renderer/src/Captains.tsx:636-670`).
- Decision card anatomy: kind `Decision`, question title, optional summary, optional image thumbnails, decision id in mono, first option as lead, remaining options quieter, optional Other… freeform field (`src/renderer/src/Captains.tsx:718-797`).
- Decision pictures use 112px-high rounded-square thumbnails (`border-radius: thumb/9`), 10px gaps, captions 12px/16px; width expands by aspect ratio up to 2.5× thumb height (`src/renderer/src/Agents.css:240-251`; `src/renderer/src/Captains.tsx:672-717`).
- After a choice, the card morphs into a compact settled pill: two quiet lines, max-width `min(560px,100%)`, padding `4px 9px 4px 5px`, 14px radius, 16px status mark, 12.5px/18px text; opening it reveals details under the title column (`src/renderer/src/Agents.css:211-241`).
- The card-to-pill morph is not a simple fade: it uses spring physics mass 1, stiffness 500, damping 38 (damping ratio .85), sampled into CSS `linear()` over 400ms; comments state 0.6% overshoot, within 1% by 200ms (`src/shared/motion.ts:35-47`).
- Draft behavior is product-significant: Other… text is durable per card, survives rerenders/relaunch, and a card being written in stays open even if a newer card arrives (`src/renderer/src/Captains.tsx:725-729`; `src/renderer/src/cardDrafts.ts:1-8`).

## Inbox

The open-source Inbox is **not** the decision-card inbox. It is a two-pane triage surface; decision cards live inside Captain chats in Agents.

- Layout: left list width 380px, flex-basis auto, minimum 320px, border-right `--b1`, vertical padding `6px 0 24px`; right pane minimum 300px (`src/renderer/src/Inbox.css:8-10`, `49-58`). In React the list is `role="listbox"`; rows are `role="option"` with `aria-selected` (`src/renderer/src/Inbox.tsx:542-563`, `580-606`).
- Row anatomy: horizontal avatar + content, padding `8px 14px 8px 22px`, margin `4px 6px 0`, 8px radius. Hover `--section`, selected `--sec`, active `--sec-h` (`src/renderer/src/Inbox.css:10-14`).
- Unread state is a 6px blue dot at `left:8px;top:19px`; unread author becomes primary text/600 and title becomes primary; read rows are muted (`src/renderer/src/Inbox.css:15-21`, `35-37`).
- First line: author 13px/500 ellipsis + time 12px muted tabular. Title is 13px/18px clamped to two lines. Context line is 12px muted single-line ellipsis (`src/renderer/src/Inbox.css:17-37`).
- Hover quick actions replace/hide the time: small floating cluster at top-right, 2px padding, 7px radius, `--section` plus 1px border shadow; buttons are 24×24px (`src/renderer/src/Inbox.css:21-29`; `src/renderer/src/Inbox.tsx:585-599`).
- Detail pane header is 44px high with source chip and actions. Document body scrolls with padding `32px 40px 64px 28px`; children max-width 680px. H1 18px/600/`-.02em`; body 14px/1.65 in 86% text mix (`src/renderer/src/Inbox.css:49-64`).
- Reply composer is max-width 680px, margin `0 40px 20px 28px`, padding `8px 8px 8px 14px`, 10px radius, 1px border that strengthens on focus; send is a 28×28px square using text-on-background inversion (`src/renderer/src/Inbox.css:102-123`).

## Tasks

- Default row height is `--row-h:40px`; compact density changes it to 33px (`src/renderer/src/styles.css:53`, `86`).
- List rows are CSS grid columns `--cols:16px 50px 16px minmax(0,1fr) auto` with 12px column gaps and `0 24px` padding. Columns are checkbox/priority, id, status, title, metadata (`src/renderer/src/styles.css:241-284`; `src/renderer/src/TasksView.tsx:185-259`).
- Content stops at a 1100px line so metadata stays near titles; blank space to the right intentionally releases focus (`src/renderer/src/styles.css:242-244`).
- Groups have sticky 36px headers (`32px` nested under project sections), 13px/500, chevron rotation 150ms, hidden hover-only add/hide 24px buttons. Collapse animates `grid-template-rows` from 1fr to 0fr over 200ms (`src/renderer/src/styles.css:245-260`, `1026-1041`; `src/renderer/src/TasksView.tsx:422-480`).
- Hover row background is only 2.5% white in dark. Selection keeps the same background but adds a 2px inset accent strip at the left, not a heavy fill (`src/renderer/src/styles.css:268-270`).
- Metadata chips are 22px high, 11px pill radius, `0 8px` padding, 1px `--b1`, 12px text; late red, today orange, soon yellow (`src/renderer/src/styles.css:277-283`).
- Multi-select uses hover-revealed 14px square checkboxes in a 24px left gutter; picked rows use an 8% accent fill and drop reorder lines are 2px accent bars (`src/renderer/src/styles.css:826-846`).
- Project overview has 44px-high horizontal project tabs, 28px pill-ish tab buttons, then sticky project section headers at 40px and nested status headers/rows indented to 46px (`src/renderer/src/styles.css:1026-1041`; `src/renderer/src/TasksView.tsx:556-560`, `680-856`).
- Hidden statuses are chips in a tray: 26px high, 7px radius, `0 9px`, border `--b1`; they restore a hidden status in one click (`src/renderer/src/styles.css:261-267`; `src/renderer/src/TasksView.tsx:54-73`).

### Quick add

- Main quick-add modal is 690px wide, uses popover surface, and its title input is 18px/28px/500 with tight `-.02em` tracking. Chips are 26px high, 6px radius, 12px/500; footer hints are 12px muted (`src/renderer/src/styles.css:422-448`).
- Subtask rows inside quick-add are 28px high, 6px radius on hover, 15px checkbox squares, 13px text; remove buttons are 20px and hover-revealed (`src/renderer/src/layers/QuickAdd.css:8-20`).
- Field picker popovers are 280px (400px wide variant), 9px radius, 36px search field, 32px option rows, 228px max body (`src/renderer/src/layers/QuickAdd.css:21-45`).

## Calendar

- Core dimensions: hour height 52px, gutter 58px (68px Spanish, 62px Japanese), day header 40px, all-day row minimum 30px, all-day chips 21px high (`src/renderer/src/styles.css:53`, `89-93`, `286-317`).
- Week grid columns are `var(--gut) var(--days)`; `CalendarView` builds `--days` as `minmax(0,1fr)` for weekdays and `minmax(0,.55fr)` for weekend days in week view (`src/renderer/src/styles.css:291-322`; `src/renderer/src/CalendarView.tsx:222-224`).
- Hour grid height is `calc(var(--hour) * 24)`; hour lines are generated by a 1px linear gradient repeating every 52px, not individual borders. Weekend columns get `--faint` background (`src/renderer/src/styles.css:317-323`).
- Current time uses a 2px accent line plus a 3×10px rounded tick at the left; all-week line is a lighter 1px accent mix (`src/renderer/src/styles.css:321-326`; `src/renderer/src/CalendarView.tsx:299-310`).
- Event blocks: absolute, 5px radius, fill `color-mix(in oklab,var(--c) 30%,var(--panel))`, 1px inset border at 38% color mix, padding `3px 6px 4px 13px`, plus a separate 3px wide color bar inset at left 4px. Hover deepens fill to 38%; selected/lifted/new becomes nearly solid color with lift shadow and white text (`src/renderer/src/styles.css:327-356`).
- Event title is 12px/16px/600; meta line 11px/15px/450 at 82% opacity. Done events reduce fill to 14%, mute text, and strike titles (`src/renderer/src/styles.css:338-356`).
- Resize hit areas are 8px strips extending 2px above/below blocks; drag pill is a fixed popover card with 8px radius and max-width 280px (`src/renderer/src/styles.css:366-368`). During drag/resize the old position remains as a faded `.held` copy while the active copy floats (`src/renderer/src/CalendarView.tsx:101-126`).
- Month view is a seven-column CSS grid with 1px borders; day cells padding `6px 6px 4px`, events 20px high, 4px radius, 11.5px text; all-day events use 14% color fill plus a 2px inset color bar (`src/renderer/src/MonthView.css:1-24`).

## Docs / library layout

Yoji Documents is both an index and a paper-like editor.

- Index rows are grid columns `minmax(0,1fr) 104px 104px 28px`, 16px gaps, 42px header row height and 52px document row height, padding `0 14px 0 24px`, bottom hairline. Hover uses `--section`; selected uses `--sel`; more button is 28×28px and hover/focus revealed (`src/renderer/src/Documents.css:16-39`).
- Row title is 13px/500 with a 12px muted preview line underneath; search matches use `--acc-soft` highlight (`src/renderer/src/Documents.css:24-31`).
- Editor canvas uses the darker `--bg`; the page is `width:min(100% - 48px,780px)`, margin `22px auto 64px`, padding `44px 76px 96px`, 14px radius, `--card` surface, card shadow plus inset border (`src/renderer/src/Documents.css:40-45`).
- Document title is 34px/1.22/600 with `-.024em`; metadata row is 13px muted with a 7px rounded-square folder color chip (`src/renderer/src/Documents.css:42-45`).
- Grid/library cards render miniature paper: a 540px-wide inner page scaled by `--paper-scale`, inside `height:var(--paper-h)`, 10px radius, card shadow and inset hairline. Grid skeleton uses `repeat(auto-fill,minmax(220px,1fr))` with 20px gaps (`src/renderer/src/Documents.css:218-246`).
- File tiles are 50px high, 10px radius, card surface, 30px colored icon well (`color` at 15%), 13px/500 title, 12px muted tabular metadata (`src/renderer/src/Documents.css:251-262`).
- Markdown/raw mode is 13.5px/1.7 Geist Mono with tab-size 4 (`src/renderer/src/Documents.css:266-276`). Subpages appear as 168px-wide miniature paper thumbnails inside the editor (`src/renderer/src/Documents.css:52-67`).
- React evidence shows folders, rows, grid/list switching, a searchable index, Tiptap editor, subpages, markdown mode, mentions, slash menu, uploads, deletion dialog, and conflict/recovery alerts (`src/renderer/src/Documents.tsx:504-541`, `674-860`).

## Crew topology

### Verified in Yoji source

Yoji integrates Capy Captains as long-lived orchestrators with crews (`src/shared/captains.ts:1-9`).

- Captain status union: `working | waiting | idle | failed | archived` (`src/shared/captains.ts:9`). Captain records carry `needsYou`, `crewNeedsYou`, and `crewCount` (`src/shared/captains.ts:11-41`).
- A crew thread counts as waiting on you only when not archived, not working, `needsYou`, and mentioned; a crew thread still in flight is not archived and is working/waiting/queued (`src/shared/captains.ts:297-317`).
- Captain row anatomy in Agents list: unread dot, 28px default CaptainFace, name/time/pin first line, status word second line. Rows reuse the Inbox row geometry rather than OpenBot-style large avatar rows (`src/renderer/src/Captains.tsx:174-238`; `src/renderer/src/Agents.css:17-38`).
- Captain faces are rounded squares (`border-radius:25%`) with white initials/emoji; need badges are pink pills bottom-right. The generic agent badge system also has dot and grid variants (`src/renderer/src/Agents.css:3-15`, `145-156`, `253-255`).
- Captain pane header displays Captain status with crew count (`status · N crew`); body is one centered chat column max-width 720px (`src/renderer/src/Captains.tsx:1114-1117`; `src/renderer/src/Agents.css:51-56`).
- "Needs you" is a tinted accent panel: 12px radius, `color-mix(in oklab,var(--acc) 9%,var(--section))`, padding `12px 14px`, 13.5px/1.5. It contains direct asks and a crew-waiting subsection (`src/renderer/src/Agents.css:145-156`; `src/renderer/src/Captains.tsx:1124-1132`).
- Crew waiting items are compact text links; crew forms render full form cards inline. The pane then renders chat messages and inline Ship/Decision cards under the relevant Captain message (`src/renderer/src/Captains.tsx:1124-1188`).
- Resting state is a quiet line under chat explaining whether the Captain is waiting on you and/or crew threads; it uses live crew status lines from In flight (`src/renderer/src/Captains.tsx:799-827`, `934-935`, `1182`).

### Verified public Capy Captains material (`https://capy.ai/`)

The public page states:

- "Capy Captains are long-lived orchestrator agents. One Captain orchestrates hundreds of agents and ships thousands of features, and only tells you what needs you."
- The embedded Captain demo has a user instruction "Ship everything in the Q4 roadmap"; Captain actions read `q4-roadmap.md`, read 120 issues, and created 120 threads.
- The topology visualization is a dense scrolling list of threads. Rows show a work item title plus provider/model, recency, and often PR count, e.g. `[OpenAI] GPT-6.1 Sol · 1m · 2 PRs`, `[Anthropic] Claude Opus 5.5 · now`, `[Gemini] Gemini 3.8 Flash · 12s`.
- The end state is a Captain message: "48 PRs are ready" with a single aggregate "Merge all" action.
- The same public page emphasizes multiplayer threads, autofix loops, guided review, Drive as shared rules/skills/files outside git, live previews, and threads moving between cloud/laptop/server machines.

**Inference:** the public Capy visual tone is playful mascot-led but operationally dense: capybara illustrations soften the shell while the actual topology bar is a high-density operational list. The marketing demo rows are evidence of information hierarchy, not production CSS measurements. The public page does not expose trustworthy exact row heights, colors, or typography for the Captains UI without signing in; do not invent them.

## Interaction / motion

- Core durations: instant 100ms, fast 150ms, base 200ms, slow 250ms, long 600ms, highlight 1200ms. Curves: standard `cubic-bezier(.35,.67,.04,.98)`, enter `cubic-bezier(.23,1,.32,1)`, exit `cubic-bezier(.4,0,1,1)` (`src/renderer/src/styles.css:1-17`; `src/shared/motion.ts:1-12`).
- `src/shared/motion.ts` is the cross-platform authority; a test keeps CSS variables equal to it. Slow is for slides/resizes, fast for small appearances, base for panels/toasts, highlight for change flashes (`src/shared/motion.ts:1-8`).
- Sidebar hide/resize uses slow+standard. Group collapse uses base+enter. Chevron rotations use fast+standard. Small menus/popovers use fast+enter and usually translate only 2-6px or scale `.96-.985` (`src/renderer/src/styles.css:137-150`, `245-252`, `380-421`, `763-799`).
- Pressable controls scale to `.97` on `:active` over 150ms enter; under reduced motion the transform is removed and a brightness filter is used instead (`src/renderer/src/styles.css:1002-1015`).
- Keyboard-originated input disables popover animation (`:root[data-input=key] .pop{animation:none}`), matching the "do not animate keyboard-initiated repeated actions" principle (`src/renderer/src/styles.css:1007`).
- Toasts enter over 200ms with opacity + blur(3px) + translateY(8px) + scale(.96), stack with 9px vertical compression and 3.5% scale reduction, expand to 44px spacing, and leave downward over 200ms exit (`src/renderer/src/styles.css:534-554`).
- Reduced motion is explicit throughout: connection/update pulses, toast motion, quick-add chips, sidebar/panel transitions, decision thumbnails, spinners, calendar cards, document transitions all reduce to fade/no movement (`examples: src/renderer/src/styles.css:184-205`, `554`, `929-930`, `1009-1015`; `src/renderer/src/Agents.css:15`, `252`; `src/renderer/src/CalendarCard.css:44-46`; `src/renderer/src/Documents.css:263`).

## Accessibility

- Keyboard focus is visually deliberate but pointer-aware: focus rings appear when the root is not in pointer mode. Flush controls receive an inset hairline; round/small controls receive a 2px ring; color-filled primary actions receive a ring separated by a popover-colored gap (`src/renderer/src/styles.css:35-36`, `101-105`; examples `src/renderer/src/Agents.css:193`, `313-315`).
- Rows use appropriate listbox/option semantics in Inbox and Captain lists (`src/renderer/src/Inbox.tsx:542-606`; `src/renderer/src/Captains.tsx:207-238`). Calendar blocks are focusable and receive the standard focus ring (`src/renderer/src/CalendarCard.css:44-45`).
- Compact density is a first-class setting (`body[data-density=compact]` row height 33px), but touch-specific adaptations are not visible in the open-source desktop CSS. Do not infer mobile behavior from it.
- Internationalization affects layout: Japanese changes font stack/line breaking; Spanish and Japanese widen the calendar gutter (`src/renderer/src/styles.css:89-93`).
- Color is never the only state cue in the best patterns: unread also changes weight, done also strikes text, selected calendar blocks also raise/change text color, and decision settlement uses a check/cross plus words. Preserve that.
- **Caution:** many text colors are low-contrast muted greys by design. Before copying to BB, measure contrast with BB's tokens; do not treat Yoji's exact muted alpha as an accessibility approval.

## Collisions with OpenBot constraints

Compared only against `/dev/shm/dnirmal/bb-worktrees/thr_geekvhhhg7-1/bots/docs/plan/openbot-design.md`:

1. **Accent collision.** OpenBot accent is blue `#007cf7`/readable `#42a0ff`; Yoji accent is pink `#FF6FFF`/fill `#E44DE4`. Do not overwrite OpenBot's global accent. If Yoji decision cards need pink urgency, introduce a scoped decision/captain accent or consciously choose one product accent.
2. **Sidebar collision.** OpenBot sidebar agent rows are 62px high with 46px Bloub avatars; Yoji Captain/Agents rows are dense Inbox-like rows with 28px faces. BB should keep OpenBot bot rows for persistent identity, but use Yoji's dense rows inside crew/thread topology lists.
3. **Radius collision.** OpenBot hierarchy is 8px dense rows / 12px larger cards / 14px menus. Yoji uses 7px dense rows, 9px board cards, 11px popovers, 12px decision cards, 14px settled pills/docs pages, and a 16px window. Prefer OpenBot tokens globally; borrow Yoji only where a component is directly ported.
4. **Motion collision.** OpenBot is spring-first and has ambient avatar motion. Yoji uses a small shared bezier scale for ordinary UI plus one carefully tuned spring for card→settled morph. These can coexist: use OpenBot springs for bot presence, Yoji bezier for utilitarian chrome, and the exact Yoji spring for decision settlement.
5. **Surface collision.** Both are dark-neutral and low-contrast, but OpenBot uses `#0d0d0d/#1a1a1a/#212121/#242424`; Yoji uses OKLCH steps around 14.66/18.59/20.77/24.31 lightness. Do not mix raw values in one component; map to semantic tokens.
6. **Library overlap.** OpenBot already specifies a files/library tab with marquee selection. Yoji Documents contributes the paper-preview metaphor and miniature scaled pages; treat that as inspiration for document previews, not a replacement for OpenBot library selection behavior.

## Do not copy / do not invent

- Do not copy Yoji/Capy branding, capybara mascot, logo, product name, or marketing illustrations. `TRADEMARKS.md` exists in the repo; this teardown is for interaction/visual principles only.
- Do not invent a global Yoji spacing scale; none exists in source.
- Do not invent exact Capy Captains CSS. Public marketing material verifies hierarchy and copy, not implementation measurements.
- Do not treat the marketing demo's future-looking model names as real provider/model requirements.
- Do not put ship/decision cards into BB's Inbox by analogy: in Yoji they are inline in Captain chat and in a Needs-you panel, not rows of the generic Inbox.
- Do not copy the open-source export's neutral/missing private brand assets as intentional design. `src/renderer/src/overlay.ts:1-3` says private assets are left out of the export.
- Do not copy muted colors blindly without contrast measurement in BB light/dark themes.
- Do not animate high-frequency keyboard navigation; Yoji explicitly disables pop animation for keyboard input.

## Implementation recommendations for BB

1. **Token mapping first.** Implement a small Yoji adaptation layer mapping `bg/panel/card/popover/text/border/section/accent` onto BB/OpenBot semantic tokens. Preserve Yoji relationships (panel lighter than bg, card lighter than panel, border alpha 8/12/16%) rather than copying raw OKLCH everywhere.
2. **Decision Card component.** Build one reusable card with Yoji anatomy: 560px max, 12px radius, `11px 14px 12px` padding, 11.5px accent kind header, 13px/550 title, 12.5px summary, mono metadata, lead+quiet actions, Other… draft field, settled two-line pill. Use the exact 400ms mass-1/stiffness-500/damping-38 morph if feasible.
3. **Crew topology bar.** For BB bots, use a compact topology strip/list separate from the OpenBot sidebar bot row: Captain/bot face at 28px, name, status word, crew count, needs-you count; dense child rows with title + model/provider + elapsed time + PR/output count. Do not shrink the persistent bot sidebar rows themselves.
4. **Needs-you panel.** Put direct asks and crew waits in one tinted accent panel above the chat, but scope the tint to BB's accent. Use 12px radius, `12px 14px` padding, 13.5px/1.5 text, small caps-like 12px/600 accent heading.
5. **List density.** Use Yoji's 30px sidebar row, 40px task row, 52px document row, and 21-22px pills as references. Preserve OpenBot's 62px bot identity row where identity/mood matters.
6. **Selection language.** Prefer Yoji's restrained row selection (2.5-6% fill plus a 2px inset accent strip) for operational lists; reserve stronger accent-soft fills for drop targets and multi-select.
7. **Motion.** Adopt the duration/curve scale wholesale for utility chrome: 100/150/200/250/600/1200ms and the three cubic beziers. Keep motion transform/opacity-only, disable popovers for keyboard-driven opening, and implement reduced-motion as fade/no movement rather than zero feedback.
8. **Empty/loading states.** Copy the pattern, not exact copy text: centered muted icon well (36px, 10px radius), 14px/560 title, 13px muted body, one optional button; skeleton rows shimmer with `--section → --shine → --section` over 1.4s (`src/renderer/src/styles.css:882-909`).
9. **Verification matrix.** Implementations should screenshot dark/light, default/compact density, 236/200/84px sidebar widths, keyboard focus, reduced motion, empty/loading, and decision card open/sending/settled/expanded states.
10. **Priority for Wave 0 implementation swarm.** Highest-leverage items to copy exactly are: (a) decision-card anatomy and settlement morph, (b) dense Captain/crew row hierarchy, (c) Needs-you tinted panel, (d) restrained hover/selected rows, (e) the motion scale, and (f) responsive sidebar width behavior.
