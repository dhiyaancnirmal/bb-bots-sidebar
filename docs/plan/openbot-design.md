---
name: openbot-desktop
version: 1.0.0
source: source-code
platform: desktop-web
framework: solidjs-2
port-target: react-19-tailwind-vendored-shadcn-radix
colors:
  dark:
    canvas: "#1a1a1a"
    frame: "#0d0d0d"
    surface: "#212121"
    surfaceRaised: "#242424"
    controlActive: "#2a2a2a"
    textPrimary: "#ffffff"
    textSecondary: "#dcdcdc"
    textMuted: "#979797"
    textDim: "#6a6a6a"
    accent: "#007cf7"
    accentText: "#42a0ff"
    success: "#31cf76"
    warning: "#ff9412"
    danger: "#fd2f3b"
    productionLogo: "#d6adf2"
  light:
    canvas: "#f5f5f6"
    frame: "#e8e8eb"
    surface: "#ffffff"
    sheetInset: "#f0f0f2"
    textPrimary: "#141414"
    textSecondary: "#3a3a3c"
    textMuted: "#6b6b70"
    textDim: "#8e8e93"
    accentText: "#0064c8"
    success: "#1fa85a"
    warning: "#f08a00"
    danger: "#e8222d"
  providers:
    claude: "#d97757"
    antigravity: "#8e75b2"
    codex: current-text-color
    grok: current-text-color
typography:
  sans: '-apple-system, BlinkMacSystemFont, "Inter Variable", "Segoe UI", "Noto Sans Arabic", sans-serif'
  mono: 'ui-monospace, SFMono-Regular, "SF Mono", Menlo, Monaco, Consolas, monospace'
  sizes:
    sm: 13px
    md: 14px
    lg: 15px
    xl: 16px
    "2xl": 18px
    "3xl": 24px
    display: 32px
  lineHeights:
    sm: 18px
    md: 20px
    lg: 22px
    xl: 22px
    "2xl": 24px
    "3xl": 30px
    display: 38px
  weights:
    regular: 400
    medium: 500
    semibold: 600
    bold: 700
  tracking:
    tight: -0.1px
    normal: 0
    wide: 0.02em
spacing:
  "0.5": 2px
  "1": 4px
  "1.5": 6px
  "2": 8px
  "3": 12px
  "4": 16px
  "6": 24px
  "8": 32px
radius:
  xs: 4px
  sm: 6px
  md: 8px
  lg: 12px
  card: 14px
  xl: 20px
  bubble: 22px
  modal: 30px
  pill: 999px
  logo: 20%
controls:
  xs: 24px
  sm: 28px
  md: 32px
  lg: 36px
  xl: 40px
icons:
  xs: 12px
  sm: 14px
  md: 16px
  lg: 20px
  stroke: 2
  largeStroke: 1.5
switch:
  default:
    width: 36px
    height: 20px
    thumb: 16px
    inset: 2px
  small:
    width: 24px
    height: 14px
    thumb: 12px
    inset: 1px
chat:
  entryGap: var(--openbot-space-3)
  markerGap: 4px
  markerHeight: 24px
  markerAvatar: 16px
  markerWidth: 680px
motion:
  durations:
    fast: 120ms
    hover: 0ms
    dialog: 100ms
    normal: 160ms
    slow: 200ms
    overlay: 240ms
    toastEnter: 340ms
    toastExit: 220ms
    islandContent: 340ms
    islandContentExit: 220ms
    agentActivityShowDelay: 750ms
    agentActivityExitDelay: 500ms
    loadingIndicatorDelay: 400ms
  easings:
    out: cubic-bezier(0.23, 1, 0.32, 1)
    inOut: cubic-bezier(0.77, 0, 0.175, 1)
    emphasizedOut: cubic-bezier(0.16, 1, 0.3, 1)
    standardOut: cubic-bezier(0.22, 1, 0.36, 1)
    accelerate: cubic-bezier(0.4, 0, 1, 1)
  springs:
    islandOpen:
      response: 0.5
      dampingFraction: 0.8
    islandClose:
      response: 0.45
      dampingFraction: 1
    islandContent:
      response: 0.34
      dampingFraction: 0.88
    browserSend:
      response: 0.43
      dampingFraction: 0.78
    liquidSoft:
      stiffness: 170
      damping: 19
    liquidSnappy:
      stiffness: 320
      damping: 24
    liquidWobbly:
      stiffness: 210
      damping: 13
    liquidOpen:
      stiffness: 190
      damping: 19
    liquidClose:
      stiffness: 280
      damping: 33
elevation:
  raised: 0 12px 32px var(--openbot-shadow-popover-ambient)
  card: transparent
  overlay: 0 12px 32px rgba(0, 0, 0, 0.48)
  focusRing: 0 0 0 1px var(--openbot-border-focus)
layers:
  dropdown: 40
  popover: 60
  dialog: 100
  toast: 120
  dialogHost: 160
  tooltip: 240
---

# OpenBot desktop design system

This document describes the existing OpenBot desktop interface. It is a reverse-engineering record, not a new design. Exact values come from `packages/brand/src/tokens.css`, `packages/brand/src/tokens-light.css`, `packages/ui/src`, and `src/renderer/src` unless another path is given. `Inference:` marks a claim that the source does not prove directly.

OpenBot desktop is SolidJS 2. Its behavior primitives are a patched `@kobalte/core` and its public shared components are shadcn-shaped: they use the same primitive names and anatomy as a shadcn/Radix kit (`Dialog.Root`, `Dialog.Portal`, `Dialog.Overlay`, `Dialog.Content`, `DropdownMenu.Item`, `Tabs.Content`, and so on). The direct Kobalte imports are centralized in `packages/ui/src/complex.tsx`; feature code imports `@openbot/ui`. Because of this, a BB React port can use vendored shadcn/Radix primitives with mostly mechanical component substitution. Solid reactivity, `class` attributes, control flow, and custom WAAPI motion still need conversion. Evidence: `skills-lock.json` contains `zaidan` and `react-to-solid` from `carere/zaidan`, and `packages/ui/src/complex.tsx` imports Kobalte parts directly.

## 1. Visual theme and atmosphere

The desktop product is a dense, dark-native agent console. The window frame is almost black (`#0d0d0d` in dark mode), the application canvas is one step lighter (`#1a1a1a`), and working surfaces rise in small steps (`#212121`, then `#242424`). The light theme is a quiet grey shell (`#f5f5f6` canvas, `#e8e8eb` frame, white sheets). Most dividers are 1px semantic borders, not black lines. Raised UI uses translucency and blur: menus use `--openbot-bg-sheet`, 65% frost, `blur(calc(var(--openbot-space-1) * 8))` = 32px, a 14px card radius, and 6px padding (`packages/ui/src/styles/action-menu.css`).

OpenBot does not look like a conventional chat web app because its persistent agents have faces. The Bloub/Plush avatar is a generated SVG creature with a stable seed, shape, color, and expression. Its mood is part of the interface state, not decoration. The rest of the chrome stays restrained so that status color, avatars, and motion carry meaning.

## 2. Color roles

### 2.1 Semantic roles

Dark theme (`packages/brand/src/tokens.css`):

- Canvas/frame: `#1a1a1a` and `#0d0d0d`.
- Surface/raised surface/control active: `#212121`, `#242424`, `#2a2a2a`.
- Text: primary `#ffffff`, secondary `#dcdcdc`, muted `#979797`, dim `#6a6a6a`.
- Accent: `#007cf7`; readable accent text `#42a0ff`.
- Status: success `#31cf76`, warning `#ff9412`, danger `#fd2f3b`.
- Production logo accent: `#d6adf2`.

Light theme (`packages/brand/src/tokens-light.css`):

- Canvas/frame/surface/sheet inset: `#f5f5f6`, `#e8e8eb`, `#ffffff`, `#f0f0f2`.
- Text: primary `#141414`, secondary `#3a3a3c`, muted `#6b6b70`, dim `#8e8e93`.
- Accent text `#0064c8`.
- Status: success `#1fa85a`, warning `#f08a00`, danger `#e8222d`.

Provider colors (`packages/brand/src/tokens.css`): Claude `#d97757`, Antigravity `#8e75b2`; Codex and Grok use the current text color.

Port rule: do not copy raw hex into components. Map each hex to the same semantic CSS variables or Tailwind theme tokens. The OpenBot UI lint (`bun scripts/ui-foundation-check.ts`, script `check:ui`) rejects literal colors, untokenized font sizes/radii/durations, native buttons/inputs in feature code, hand-rolled ARIA composites, dead CSS, and `data-testid`.

### 2.2 Menu and popover color construction

`packages/ui/src/styles/action-menu.css` builds a menu surface from color mixes rather than separate hard-coded greys:

- Edge: primary text mixed at 11%.
- Highlight: primary text mixed at 5%.
- Item hover: primary text mixed at 6%.
- Item selected: primary text mixed at 10%.
- Radius: `--openbot-radius-card` = 14px; padding: 6px.
- Item radius is derived from menu radius minus padding.
- Shadow: `--openbot-shadow-menu`.
- Frost: 65%; blur: 32px.

## 3. Typography

The default sans stack is `-apple-system, BlinkMacSystemFont, "Inter Variable", "Segoe UI", "Noto Sans Arabic", sans-serif`. Mono is `ui-monospace, SFMono-Regular, "SF Mono", Menlo, Monaco, Consolas, monospace` (`packages/brand/src/tokens.css`).

Use the exact scale:

| Token | Size | Leading | Common use |
|---|---:|---:|---|
| `--openbot-text-sm` | 13px | 18px | sidebar metadata, counts, marker text |
| `--openbot-text-md` | 14px | 20px | secondary controls, thread rows |
| `--openbot-text-lg` | 15px | 22px | menu rows, body controls |
| `--openbot-text-xl` | 16px | 22px | stronger body text |
| `--openbot-text-2xl` | 18px | 24px | section emphasis |
| `--openbot-text-3xl` | 24px | 30px | large headings |
| `--openbot-text-display` | 32px | 38px | display headings |

Weights are 400 regular, 500 medium, 600 semibold, 700 bold. Some local CSS uses numeric intermediate weights such as 450, 550, and 650; copy them where cited. Tracking tokens are tight `-0.1px`, normal `0`, wide `0.02em`. Use `font-variant-numeric: tabular-nums` for counts and times, as in sidebar thread time and section counts.

## 4. Spacing and layout

Spacing tokens are `--openbot-space-0-5` = 2px, `--openbot-space-1` = 4px, `--openbot-space-1-5` = 6px, `--openbot-space-2` = 8px, `--openbot-space-3` = 12px, `--openbot-space-4` = 16px, `--openbot-space-6` = 24px, and `--openbot-space-8` = 32px. Do not interpret these as Tailwind's default scale; map them explicitly.

Important layout measurements:

- Control heights: 24, 28, 32, 36, 40px (`--openbot-control-xs` through `--openbot-control-xl`).
- Conversation header: 38px high, horizontal padding 8px left and 12px right (`packages/ui/src/features/conversation/styles/header-layout.css`).
- Sidebar search wrap: padding `8px 8px 10px`; compact search is 32px high (`src/renderer/src/styles/app-shell.css`).
- Sidebar agent row: 62px high, 8px padding, 8px gap, 46px avatar, radius `--openbot-radius-md` (8px) (`src/renderer/src/styles/app-shell.css`).
- Sidebar thread row: 30px high, 6px gap, horizontal padding `--openbot-space-2`, radius 8px (`packages/ui/src/features/sidebar/sidebar-threads.css`).
- Sidebar section toggle: 32px high, 8px gap, horizontal padding 7px (`src/renderer/src/styles/app-shell.css`).
- Composer wrapper: padding `0 var(--openbot-space-1-5) var(--openbot-space-1-5)` (`packages/ui/src/features/conversation/styles/composer.css`).
- Composer compact pill: minimum height 48px, radius pill, padding `8px 10px`; small compact mode minimum height 40px and padding `5px 5px 5px 12px` (`packages/ui/src/features/conversation/styles/composer.css`).
- Composer editor maximum height: `max(48px, min(130px, 33dvh))` in normal wrap (`packages/ui/src/features/conversation/styles/composer.css`).

The main desktop shell composition is `WorkspaceShell.tsx`: `WorkspacePageRail` → `WorkspaceServerRail` → `WorkspaceSidebar` → resizable middle pane → overlays. The middle pane can show `agent`, `channel`, `direct`, `tasks`, and `agent-setup` modes (`src/renderer/src/WorkspaceShell.tsx`, `src/renderer/src/WorkspaceFrame.tsx`, `src/renderer/src/layout-constants.ts`).

## 5. Radius and shape

Copy the radius scale exactly:

- `xs` 4px: small chips/titles.
- `sm` 6px: compact search and small controls.
- `md` 8px: sidebar rows, sections, many inputs.
- `lg` 12px: composer reply preview and larger cards.
- `card` 14px: menus and stacked composer card.
- `xl` 20px: large panels.
- `bubble` 22px: message bubbles.
- `modal` 30px: modal shells.
- `pill` 999px: buttons, status badges, composer pill.
- `logo` 20%: server/logo rounding.

The shapes are not uniformly rounded. Dense lists use 8px, floating menu surfaces use 14px, and conversational/pill objects use 20-30px or full pill. This radius hierarchy is one of the strongest visual cues.

## 6. Elevation and depth

Elevation tokens (`packages/brand/src/tokens.css`):

- Raised: `0 12px 32px var(--openbot-shadow-popover-ambient)`.
- Card: transparent shadow; cards rely on surface and border.
- Overlay: `0 12px 32px rgba(0, 0, 0, 0.48)`.
- Focus ring: `0 0 0 1px var(--openbot-border-focus)`.

Layer tokens: dropdown 40, popover 60, dialog 100, toast 120, dialog host 160, tooltip 240.

Menus add blur and translucency rather than only shadow. Drag previews use raised surface plus `--openbot-shadow-raised` and 0.96 opacity (`src/renderer/src/styles/app-shell.css`).

## 7. Motion system

### 7.1 Core spring model

`packages/ui/src/spring-motion.ts` defines a damped spring with:

- `ISLAND_OPEN = { response: 0.5, dampingFraction: 0.8 }`
- `ISLAND_CLOSE = { response: 0.45, dampingFraction: 1 }`
- `ISLAND_CONTENT = { response: 0.34, dampingFraction: 0.88 }`
- `EASE_OUT = cubic-bezier(0.23, 1, 0.32, 1)`

The implementation uses angular frequency `2π / response`, damped-oscillator progress, normalizes the final value, and samples the result into 32 keyframe intervals. Browser dock motion also defines `SEND_SPRING = { response: 0.43, dampingFraction: 0.78 }` (`packages/ui/src/features/browser/dock-motion.ts`).

### 7.2 Liquid/goo spring model

`packages/ui/src/liquid.tsx` implements a stiffness/damping spring and SVG goo compositing:

- `LIQUID_PAD = 40`.
- Gaussian blur `stdDeviation = 9`.
- Color matrix alpha terms `24 -11`.
- `SLIDE_END = 0.42`.
- `SOFT = { stiffness: 170, damping: 19 }`.
- `SNAPPY = { stiffness: 320, damping: 24 }`.
- `WOBBLY = { stiffness: 210, damping: 13 }`.
- `LIQUID_OPEN = { stiffness: 190, damping: 19 }`.
- `LIQUID_CLOSE = { stiffness: 280, damping: 33 }`.
- Frame timestep is capped at 1/30s; each frame uses four substeps.

Under reduced motion, `Spring.to()` jumps directly to the target.

### 7.3 Global durations and easings

Brand tokens (`packages/brand/src/tokens.css`):

- Fast 120ms; hover 0ms; dialog 100ms; normal 160ms; slow 200ms; overlay 240ms.
- Toast enter 340ms; toast exit 220ms.
- Dynamic-island content enter 340ms; exit 220ms.
- Agent activity show delay 750ms; exit delay 500ms.
- Loading indicator delay 400ms.
- `--openbot-ease-out: cubic-bezier(0.23, 1, 0.32, 1)`.
- `--openbot-ease-in-out: cubic-bezier(0.77, 0, 0.175, 1)`.

Common non-token curves that are part of shipped effects:

- Menu and `SwapLabel` enter: `cubic-bezier(0.16, 1, 0.3, 1)`.
- Stagger/sliding tab/FLIP-like movement: `cubic-bezier(0.22, 1, 0.36, 1)`.
- Leave/accelerate: `cubic-bezier(0.4, 0, 1, 1)`.
- Composer shell movement often uses `cubic-bezier(0.32, 0.72, 0, 1)` (`src/renderer/src/styles/app-shell.css`).

### 7.4 Named effects and triggers

**Morph pills.** `packages/ui/src/morph-pill.tsx` measures a pill shell and animates width. It chooses `ISLAND_OPEN` when growing and `ISLAND_CLOSE` when shrinking. Content enters after layout change; the old face closes over about 35% of the close spring duration with 4px blur and scale 0.96. Reduced motion replaces the sequence with a 150ms opacity fade. Trigger: the pill's semantic key/content changes.

**Dynamic island.** `packages/ui/src/features/browser/dock-motion.ts` uses the island springs. `ISLAND_DURATION_MS` is `response * 1000` = 500ms for open. `morphDuration()` reads `--openbot-duration-overlay` (240ms) and multiplies it by 2.25 = 540ms. Text fades out with 3px blur; target face fades in with 4px blur. Reduced motion returns immediately. Trigger: browser/dock send or destination morph.

**Goo voice morph.** `packages/ui/src/features/conversation/VoiceRecordingMorph.tsx` uses a local goo filter with blur `stdDeviation=5` and alpha matrix `20 -8`. While recording, the composer input is replaced by waveform/status plus cancel and finish buttons. Voice countdown appears at 15 seconds remaining; warning tone at 10 seconds. Waveform translation is animated over the measured update interval, but skipped when the interval exceeds 500ms or reduced motion is active.

**SwapLabel.** `packages/ui/src/components/SwapLabel.tsx` swaps text horizontally by 20px with 2px blur. Enter is 200ms with `cubic-bezier(0.16, 1, 0.3, 1)`; leave is 140ms with `cubic-bezier(0.4, 0, 1, 1)`; width animation is 240ms with the enter curve. Leading digits use a vertical roll of about `0.7em`, 2px blur, and 240ms. It animates only when WAAPI exists and reduced motion is false. `COUNT_LABEL` is `/^(\d+)(\D.*)$/`.

**Digit roll.** `packages/ui/src/digit-roll.ts` uses a default settle delay of 400ms. `DigitRuns` renders digit runs so a numeric change rolls rather than replaces text.

**Stagger reveal.** `packages/ui/src/stagger.css`: duration 500ms, distance 12px, stagger 40ms, blur 3px, easing `cubic-bezier(0.22, 1, 0.36, 1)`. Trigger: lines/items enter. Reduced motion disables transitions.

**Sliding tabs.** `packages/ui/src/sliding-tabs.tsx` and `packages/ui/src/styles/sliding-tabs.css`: active pill movement 250ms with `cubic-bezier(0.22, 1, 0.36, 1)`; tab content movement 150ms, 4px vertical travel, 2px blur. Reduced motion disables transitions.

**Menu motion.** `packages/ui/src/menu-motion.tsx`: panel swap constant `SWAP_MS = 200`; submenu handoff preserves the old panel geometry and animates to the new panel. `packages/ui/src/styles/action-menu.css` sets menu open movement to 150ms with `cubic-bezier(0.16, 1, 0.3, 1)`. Reduced motion removes menu animation.

**Conversation tab drag and FLIP reorder.** `packages/ui/src/features/conversation/threads/ThreadTabs.tsx`: drag starts after 4px pointer travel; edge auto-scroll zone 40px; maximum auto-scroll 12px/frame. Reorder captures pre-layout positions, mutates order, flushes, measures new positions, applies inverse `translateX`, then clears transforms. This is FLIP. Keyboard operations: Delete/Backspace closes, F2 renames, Alt+Shift+ArrowLeft/Right moves a tab. A drag crossing the side-panel boundary can move a thread into the side panel.

**Mention/global-search moving highlight.** `packages/ui/src/features/conversation/mention-picker-motion.ts` inserts a `.mention-picker-highlight` element, matches active row height and `translateY`, and marks movement instant unless keyboard navigation caused it. `packages/ui/src/components/global-search-motion.ts` does the same for search results with a MutationObserver and tracks results height through ResizeObserver.

**Lightbox.** `packages/ui/src/features/conversation/lightbox-motion.ts`: zoom in 450ms with a generated spring (`damping 0.78`, frequency 21); zoom out 190ms (`damping 1`, frequency 32.4). Image fade in 200ms with `--openbot-ease-out`; fade out 260ms linear with opacity held until `190/260`; tile hide 70ms. Backdrop in 380ms after 60ms with `cubic-bezier(0.45, 0, 0.55, 1)`; backdrop out 200ms with `cubic-bezier(0.33, 1, 0.68, 1)`. Tiles recede with scale 0.9, blur 6px, maximum shift 60px, shift per pixel 0.25, maximum delay 40ms, delay per pixel 0.1.

**Streaming text reveal.** `packages/ui/src/features/conversation/streamingReveal.ts` reveals word-boundary chunks. Minimum speed is 120 characters/second. Backlog contributes `(backlog * stepMs) / max(catchUpMs, stepMs)` to the reveal budget. Markdown structural prefixes are included in the word regex.

**Marketplace page transitions.** `packages/ui/src/features/marketplace/marketplace-motion.ts` uses `document.startViewTransition` when available; types are `marketplace-forward`, `marketplace-back`, `marketplace-tab`, `marketplace-swap`, plus `marketplace-group` for shared transitions. Reduced motion or missing View Transitions calls the state update directly.

**Avatar motion.** `packages/ui/src/features/agents/AgentAvatar.tsx` renders Bloub/Plush at 80fps in the foreground and 30fps in the background. Working faces hold between 700ms and 3200ms. Activity expressions hold 1400ms. Generated avatars transition with the `pop` Plush transition by default. Hover can wink or use expressions `surpris`, `excite`, `attentif`, `curieux`. Reduced motion and the still-faces document attribute stop cycling.

**Ambient motion pause.** `src/renderer/src/window-ambient-motion.tsx` pauses ambient motion unless the app is focused or the pointer is in the window. It toggles `data-openbot-ambient-motion-paused` on the document element. `src/renderer/src/motion-preference.ts` has user-controlled background blur and moving-faces switches backed by local storage keys `openbot:background-blur` and `openbot:moving-faces`.

### 7.5 Reduced motion contract

`packages/ui/src/utils.ts` defines `REDUCED_MOTION_QUERY = "(prefers-reduced-motion: reduce)"` and `prefersReducedMotion()`. Behavior is consistent:

1. Springs jump to target rather than integrating.
2. WAAPI effects are skipped or replaced by a short opacity fade (usually 150ms).
3. CSS effects are disabled under `@media (prefers-reduced-motion: reduce)`.
4. `MotionSwitches` can separately disable background blur and moving faces (`src/renderer/src/features/settings/MotionSwitches.tsx`).

A faithful port must implement all three mechanisms, not merely reduce durations globally.

## 8. Surface anatomy

### 8.1 Sidebar

Files: `packages/ui/src/features/sidebar/Sidebar.tsx`, `SidebarFrame.tsx`, `SidebarNav.tsx`, `SidebarAgentRow.tsx`, `SidebarAgentThreads.tsx`, `SidebarAgentIndicator.tsx`, `packages/ui/src/features/sidebar/sidebar-threads.css`, `sidebar-felt-badges.css`, and `src/renderer/src/styles/app-shell.css`.

Structure:

1. `SidebarFrame` renders `<aside id="agent-sidebar" class="sidebar panel-edge">`; compact mode adds `sidebar-compact`.
2. `Sidebar` composes `SidebarTopbar`, `SidebarSearch`, `SidebarTabs`, `SidebarNav`, optional footer, and dialogs.
3. `SidebarNav` is `<nav class="agent-list">`; `.agent-list-content` contains ordered groups.
4. Groups are pinned, waiting, unread, sections/folders, people, and hidden agents. `SidebarChatOrder` can be `manual`, `recent`, `unread-group`, or `unread-first` (`sidebar-types.ts`).
5. Agent rows contain the Bloub avatar/mood, status badge, name, optional role badge, lock/window badges, and preview or waiting/limit chip.
6. Agent rows expand inline to show thread rows.

Measurements and states:

- `.agent-list`: vertical scroll, horizontal hidden, padding `4px 4px 0`, scrollbar hidden.
- `.agent-row`: 62px high, 8px padding/gap, 46px avatar, radius 8px.
- Hover: `background: var(--openbot-hover)`, primary text. Active/current: `background: var(--openbot-bg-surface)`. Press scale is often 0.96 in neighboring controls.
- `.agent-row-agent-status` is absolute at inline-end `-5px`, bottom `-3px`, with 2px sidebar-colored border and small shadow.
- Felt status badges use ring width 3.5px, border 3px, box 16px; waiting uses an 18px felt box. Unread uses plum gradient; waiting amber; routine failure raspberry (`sidebar-felt-badges.css`).
- Responded state is a 16px circular success badge.
- Working shows typing dots; routine queued/running and limited states use `Clock3`; failure uses X; waiting uses a reason-specific icon.
- Unread count changes use roll-in/roll-out classes and badge width animation (`SidebarAgentIndicator.tsx`).
- `.sidebar-section-toggle`: 32px high, 8px gap, 7px horizontal padding; count is 13px, tabular numerals; chevron appears on hover/focus.
- Section collapse animates CSS grid rows from `1fr` to `0fr` over `--openbot-duration-normal` with opacity over fast duration.
- Drop target: accent soft background plus inset 1px accent-strong ring. Before/after insertion line is 2px high, pill radius, inset 7px, accent-text color with 1px sidebar-colored outer shadow.
- Pinned grid: width `min(236px, 100%)`, gap 8px; pinned item width 72px; pinned name 13px, weight 450, line-height 16px.
- Inline thread rows: list gap 1px, bottom padding 6px; row height 30px, font 14px regular, time 13px tabular. Current thread uses `--openbot-bg-surface`; hover uses `--openbot-hover`.
- Thread disclosure toggle is 22×22px, top 9px, inline-end 6px; icon 16px; hidden until hover/focus/open.
- “N more” opens a 304px-wide action-menu card. Its rows are control-md (32px) high, use menu item radius, font 15px, icons 15px, and tabular 13px time (`sidebar-threads.css`).

Drag: rows use `touch-action: pan-y`, cursor grab/grabbing, transforms from `--sidebar-drag-x` and `--sidebar-drag-y`; dragged source becomes opacity 0 while a fixed raised preview follows the pointer.

### 8.2 Bot avatar, identity, profile, settings

Files: `packages/brand/src/bloub-avatar.ts`, `packages/brand/src/bloub-avatar-motion.ts`, `packages/ui/src/bloub-avatar.tsx`, `packages/ui/src/features/agents/AgentAvatar.tsx`, `packages/ui/src/features/agents/agent-avatar-mood.ts`, `packages/ui/src/features/settings/ProfileEditDialog.tsx`, `SettingsProfileTab.tsx`, `profile.css`.

Identity is generated from a stable avatar seed. Bloub shape choices include `cercle`, `galet`, `squircle`, `capsule`, `triangle`, `hexagone`, `nuage`, `carre`, `losange`, `pentagone`; `goutte` is not supported. Named silhouettes `fantome`, `meduse`, and `poulpe` map to lookalikes `squircle`, `galet`, and `nuage` for seed compatibility. Color choices include hue positions 0, 30, 55, 100, 150, 185, 215, 245, 280, 320 and presets: pink `#f27ba5`, sky `#38bdf8`, navy `#34479c`, wine `#a8324e`, brown `#8b5e3c`, sand `#d6b98c`, grey `#a3a3a3`.

Moods:

- idle → idle.
- working/connecting → thinking state, `attentif`, busy.
- waiting → notify state, `curieux`.
- failed → failed state.
- responded → idle state, `heureux`.
- asleep → asleep.

Step activity overrides while working: searching curious, browsing wide, reading attentive, running excited, editing proud, delegating wink, working attentive, reviewing the normal working mood. Mood computation is priority ordered: failed → waiting approval/prompt → working → responded (`agent-avatar-mood.ts`).

An uploaded image can replace the generated avatar. The image is clipped in the same avatar surface and can still breathe subtly when busy: `--agent-avatar-breathe: 0.03`. Generated avatar body uses `transform: scale(1.15)` in `AgentAvatar`.

The settings/profile surfaces reuse the same avatar editor and generated identity model. Do not invent a separate BB bot identity model: copy seed/hue/color/expression semantics, then wire them to the BB bot record.

### 8.3 Thread view chrome

Files: `src/renderer/src/features/conversation/ConversationHeader.tsx`, `packages/ui/src/features/conversation/threads/ThreadTabs.tsx`, `packages/ui/src/features/conversation/styles/header-layout.css`, `header-controls.css`, `layout.css`, `messages.css`, `timeline.css`.

Header:

- `.conversation-header`: 38px high, flex row, vertical centering, no bottom border, padding `0 12px 0 8px`.
- Heading group gap is 7px.
- The title can open agent settings; hover moves it to primary text.
- The conversation tab strip sits in the header and is independently reorderable.

Messages:

- Conversation visual continuity survives branches/provider changes: the thread remains one visual thread.
- Chat entry gap is `--openbot-space-3` (12px).
- Branch dividers and markers are centered in the message flow.
- Chat marker width is `min(var(--openbot-chat-marker-width), calc(100% - var(--openbot-space-6)))`; marker height 24px, maximum width token 680px, font 13px/18px, muted color.
- Marker content gap is `--openbot-space-1` (4px); label/time do not wrap; unavailable/context-reset/model-switch/channel-change labels get 6px inline-end padding (`--openbot-space-1-5`).
- Marker history open/close values: open 340ms with `cubic-bezier(0.4, 0, 0.2, 1)`; close 200ms with `cubic-bezier(0.32, 0.08, 0.24, 1)`; lift 170ms; fade 22px; entry 260ms; stagger 60ms (`messages.css`).

Thread tabs:

- Pointer drag threshold 4px; edge scroll zone 40px; maximum edge scroll 12px/frame.
- FLIP reorder as described in motion.
- Close/rename/move keyboard shortcuts are implemented.

### 8.4 Model/harness picker, pending model badge, switch marker

Files: `packages/ui/src/components/ProviderModelPicker.tsx`, `provider-accounts.ts`, `src/renderer/src/features/conversation/ConversationHeader.tsx`, `packages/ui/src/features/conversation/ChatActionMarker.tsx`, `packages/ui/src/features/conversation/styles/messages.css`.

Picker anatomy:

1. Trigger in the conversation header. Its label uses `SwapLabel`, so model/account text swaps horizontally rather than popping.
2. Popover/menu opens with a provider rail. Provider ids come from `PICKER_PROVIDERS`; a final `custom` rail is appended.
3. Rail entries can represent provider default, named accounts, or account pools. API-key accounts are separated; pool labels can say how many accounts are in the pool and which account is in use.
4. Model list rows show model name, availability, search hit, capability badges, reasoning effort, fast/ultrafast tier, and reset/limit chips.
5. Reasoning labels include `none`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`, `ultra` (`REASONING_LABEL`).
6. Usage reset chips use `formatUsageReset`; a timer is scheduled for the nearest visible reset, capped at 2,147,483,647ms.
7. Disabled/unavailable account states include `checking` and `sign-in-required` (`ProviderModelPicker.tsx`).
8. Selecting a model can carry a queued reasoning effort if the target model supports it; otherwise it falls back to allowed behavior in `selectModel`.

Exact picker chrome (`packages/ui/src/features/conversation/styles/header-controls.css`):

- Trigger: width max-content, maximum width 240px, height 28px, gap 6px, pill radius, overlay background, padding `0 9px 0 8px`, inset top highlight `inset 0 1px var(--openbot-hover)`. In the conversation header, its model/effort text is 13px; elsewhere it is 14px/18px.
- Trigger hover/open: strong border and surface background. Disabled uses dimmer text. At widths up to 720px, non-field triggers are capped at 148px.
- Provider rail: width 52px, padding `9px 7px`, sunken frosted background, 4px gaps. Rail buttons are 36×36px with menu-item radius; selected state is 8% primary-text fill plus inset menu edge. Unavailable/sign-in indication is a 6px round dot; sign-in/outdated uses warning color.
- Account badge on a rail button: minimum width 16px, height 16px, padding `0 3px`, pill radius, 13px text; its icon is 11px with stroke-width 2.75.
- Model option row: full width, 8px gap, menu-item radius, vertical padding `--openbot-space-1-5` (6px), left padding `menu inset + 16px icon + 8px gap`, right padding menu inset. A 16px circular radio-style mark sits at the left; selected mark is filled with primary text and the check is 14px, stroke-width 2.5, menu-background colored.
- Model option name: 14px/18px, 7px internal gap, wrapping anywhere. Small metadata pills are 13px/15px, weight 500, 7% primary-text background, padding `1px 6px`.
- Effort select content uses menu radius, frosted popover background/filter, menu shadow, and menu-in animation. Effort-limited panel width is 240px. Speed content width is 300px.

`pendingModel` displays a “model next turn” badge in `ConversationHeader`. Treat it as a small deferred-state chip next to the picker, not as a model switch that already happened.

Automatic switch marker:

- Automatic provider/model switches write system items with item type `model-switch:<reason>`.
- Documented reasons are `usage-limit`, `provider-error`, and `model-removed`.
- `ChatActionMarker` renders the marker centered in the timeline with width up to 680px, 24px minimum height, 13px muted text, 4px internal gap, optional actor avatar at 16px, label, time, reason, and expandable history.
- Agent-message marker targets tint hover background to the agent color at 16%; active background is 34% and text becomes primary; focus uses `--openbot-focus-ring` (`messages.css`).

Manual switch requirement for BB: Inference from the writer and item types in the current source is that manual picker changes do not write a `model-switch:*` marker. This absence is inferred because the automatic writer is visible but no separate manual writer was found. Dhiyaan's BB plugin should add a manual reason such as `model-switch:manual` while preserving the same anatomy and visual treatment.

### 8.5 Composer

Files: `packages/ui/src/features/conversation/ComposerEditor.tsx`, `ComposerSendControl.tsx`, `VoiceRecordingMorph.tsx`, `composer-attachments.tsx`, `styles/composer.css`, `styles/composer-stack.css`, `styles/voice.css`.

Core structure:

- The editor is a `contenteditable` surface, not a textarea. The source has a Biome accessibility suppression because inline agent chips require contenteditable (`ComposerEditor.tsx`).
- Placeholder is a separate absolutely positioned span.
- Mentions and skills serialize as `@[name](id)`. `$` opens the skill picker path; `@` opens mention/file paths.
- Mention picker uses a Kobalte Listbox through the shared adapter. Rows are keyed with `data-option-key`; entering rows get `data-entering`; active row highlight is an absolutely translated element.
- Attachment chips are `contenteditable=false` inline tokens with preview/name/size and a tooltip anchored to the active token.
- Copying selected attachment chips serializes text plus attachment data through `onCopyAttachments`.

Chrome:

- `.composer-wrap` has horizontal/bottom 6px token padding.
- `.composer` is a rounded shell. Compact mode uses grid columns `28px minmax(0,1fr) auto`, minimum height 48px, pill radius, padding `8px 10px`, gap 8px.
- Small compact mode minimum height 40px, padding `5px 5px 5px 12px`.
- Buttons `.composer-button`, `.dictation-button`, `.voice-button` are 28×28px pill grid centers, 16px icons, muted icon on hover background. Hover uses border-colored background and primary text.
- Spinner animation is `ui-spin 720ms linear infinite`.
- Editor maximum height is `max(48px, min(130px, 33dvh))` in the normal wrap.
- Focus-within border is `--openbot-text-dim`; disabled state returns to `--openbot-border`.
- Reply preview is minimum height 42px, 10px gap, margin `0 10px 6px`, radius 12px, control background, padding `6px 8px 6px 12px`, and shadow `0 7px 22px var(--openbot-shadow-popover-ambient)`.

Stacked notices/queue:

- `.composer-stack` uses inset `--openbot-space-3` and overlay duration 240ms.
- When content exists, the stack gets border 1px, radius card 14px, queue surface, and overlaps the composer pill by half its radius (`--composer-stack-overlap`, default 24px).
- Internal rows are 29px high with 5px gutter, 13px inset, 7px gap.

Send/stop/voice morph:

- `ComposerSendControl` switches between submit/send, active stop, and voice start/end states. It does not use three persistent buttons: the control morphs semantically.
- Stop state uses `voice-button voice-button-active`; voice start uses `AudioLines`; end uses a close-state icon; loading uses spinning `LoaderCircle`.
- Dictation adds a separate mic/control path and the goo recording morph described in motion.

### 8.6 Skills modal

Files: `src/renderer/src/features/conversation/AgentSkillsModal.tsx`, `LocalSkillsLibrary.tsx`, `packages/ui/src/features/conversation/SkillLibraryToolbar.tsx`, shared dialog/switch/tab primitives.

Anatomy:

- `Dialog.Root` controlled by `open`; portal contains overlay class `agent-memories-overlay` and large content surface.
- Modal shell: centered, width `min(560px, calc(100vw - 48px))`, height `min(456px, calc(100dvh - 48px))`, minimum height 320px, grid rows `auto minmax(0,1fr) auto`, control background, primary text (`agent-settings.css`).
- Header: minimum height 48px, bottom border, vertical padding `--openbot-space-2` (8px), horizontal padding 12px left and 8px right. Detail breadcrumb text is 15px/22px; crumb icon is 14px.
- Header changes from `skill.title` to a breadcrumb/detail title when a skill is selected: back button, `ChevronRight`, skill name.
- Description is visually hidden.
- Body uses sliding tabs. One tab is the assigned/per-agent view; `local` opens the local library; marketplace results and managed host skills share list rows.
- Per-agent enablement is a shared `Switch` (36×20px default, 24×14px small).
- Rows show assigned counts, source/state, install/update/remove actions, and managed-host messaging (`skill.managedOnHost`).
- Remove/replace uses `ConfirmDialog`; replace is default tone, remove is destructive. Modified local skills use a different confirmation body.
- Preview/detail shows parsed instructions with YAML front matter removed (`/^---\s*\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/u`).

Port note: the modal is mostly standard shadcn Dialog + Tabs + Switch + ConfirmDialog. The important product behavior is per-agent enable/disable plus marketplace/local/library source separation.

### 8.7 Library/files tab with marquee selection

Files: `packages/ui/src/features/files/LibraryPage.tsx`, `AgentFilesView.tsx`, `FileList.tsx`, `LibrarySelectionPill.tsx`, `LibraryFolderTiles.tsx`, `LibraryFolderTree.tsx`, `marquee-selection.ts`, `files.css`, and renderer adapters `src/renderer/src/features/files/LibraryPanel.tsx`, `ServerLibrary.tsx`, `ChatFilesPanel.tsx`, `library.css`.

Scope for a separate plugin:

- Library is a file browser, not a simple attachment list. It has list/grid views, search, sortable file rows, folder tree/tiles, drag/drop move, folder creation, workflow-file targets, and agent scoping.
- `LibraryPage` keeps a selection object `{ ids: Set<string>, anchor: string|null }`.
- `.library-frame` fills available height and clips overflow. `.library-page` is a vertical scrolling flex column with 16px gap and padding `32px 32px 24px`; when the selection pill is open, bottom padding becomes `calc(var(--openbot-space-8) * 3)` = 96px.
- Marquee mode sets default cursor and disables text selection. `.library-marquee` is absolute, z-index 2, 1px accent border, 6px radius, accent-soft background, pointer-events none (`files.css`).
- `.library-pill`: absolute bottom 24px, horizontally centered, height 44px, pill radius, raised surface, strong 1px border, inner ring shadow, z-index 5. Danger tone uses danger border and danger-soft gradient over raised surface. Pill face gaps are 4px, with 6px horizontal padding. Count/text is 13px, weight 620, tabular numerals. Progress fill is accent-soft and width-animated over 200ms; reduced motion disables it.
- Library head is a row with 12px gap; title is 18px semibold. Search width is `min(320px, 40vw)`.
- Grid list gap is 8px. Mosaic layout is absolutely positioned with `--library-tile-x`, `--library-tile-y`, `--library-tile-width`, and total `--library-mosaic-height`.
- File/picture cards are full width, card radius 14px, surface background, 1px border. Selected tile cards use accent border plus 1px accent outline; selected list rows use accent-soft background. Tile selection mark is 8px from top/inline-end.
- `createMarqueeSelection` attaches to `.library-page`; while dragging it computes `.library-marquee` box geometry and intersects selectable rows/tiles.
- The marquee rectangle is rendered in the page overlay when `marquee.box()` exists.
- Grid uses `<ul class="library-grid" data-layout={view()}>`; each tile is `.library-tile`, with file cards, preview pictures, source text, overflow menu, and `.library-tile-mark` selected state.
- `LibrarySelectionPill` is a floating batch action pill. It shows selected count, progress bar width `(progress ?? 0) * 100%`, move/new-folder actions where available, delete count text, status output, and pill buttons.
- Agent files view uses `CHAT_ROWS = 4` for compact chat-file sections.
- File preview surfaces include markdown, media, spreadsheet, and word preview components under `packages/ui/src/features/conversation/`.

Implement this as a separate BB plugin surface because its state model (selection, folders, drag/drop, file type previews, workflow destinations) is larger than chat chrome.

## 9. Component map: OpenBot/Kobalte to BB Radix/shadcn

OpenBot public primitives are exported from `packages/ui/src/index.ts`; Kobalte adapters are centralized in `packages/ui/src/complex.tsx`.

| OpenBot component | Kobalte part/adapter | BB React equivalent |
|---|---|---|
| `Button`, `IconButton` | native styled primitive in `packages/ui/src/button.tsx` | shadcn `Button` |
| `Input`, `Textarea` | native styled primitive in form files | shadcn `Input`, `Textarea` |
| `Field` | form wrapper | shadcn `Field`/composition |
| `Badge` | styled primitive, 22px high pill, 13px medium text | shadcn `Badge` |
| `Card`, `Surface` | styled primitives | shadcn `Card` or plain Tailwind surface |
| `Separator` | styled primitive | shadcn `Separator` |
| `Spinner`, `Skeleton` | styled primitives | project spinner/skeleton |
| `Kbd` | styled primitive | shadcn/kbd composition |
| `Switch` | custom control in `packages/ui/src/switch.tsx` | shadcn `Switch` (Radix Switch) with OpenBot dimensions |
| `Checkbox` | primitive file | shadcn `Checkbox` |
| `Dialog` | `@kobalte/core/dialog` | shadcn `Dialog` / Radix Dialog |
| `AlertDialog`, `ConfirmDialog` | `@kobalte/core/alert-dialog` | shadcn `AlertDialog` |
| `DropdownMenu` | `@kobalte/core/dropdown-menu` | shadcn `DropdownMenu` |
| `ContextMenu` | `@kobalte/core/context-menu` | shadcn `ContextMenu` |
| `Popover` | `@kobalte/core/popover` | shadcn `Popover` |
| `Tooltip`, `MotionTooltip` | `@kobalte/core/tooltip` + motion wrapper | Radix Tooltip plus OpenBot motion wrapper |
| `Tabs` | `@kobalte/core/tabs` | shadcn `Tabs` |
| `SlidingTabs` | custom wrapper | custom React wrapper around Radix Tabs |
| `RadioGroup` | `@kobalte/core/radio-group` | shadcn `RadioGroup` |
| `Select`, `NativeSelect` | `@kobalte/core/select` / native select primitive | shadcn `Select` |
| `Combobox` | `@kobalte/core/combobox` | shadcn `Combobox` composition (Command + Popover) |
| `Listbox` | `@kobalte/core/listbox` | Radix `Select`/`Listbox` pattern or custom `cmdk` list |
| `Toast` | patched `solid-sonner` adapter | `sonner` React or vendored toast wrapper |
| `Progress`, `RadialProgress` | custom styled primitives | shadcn Progress/custom radial |
| `Slider` | primitive file | shadcn Slider |

Port guidance: preserve OpenBot class anatomy (`Root`, `Portal`, `Overlay`, `Content`, `Trigger`, `Item`, `Section`, `ContentSlot`) even when React implementation details differ. Do not import Radix directly in feature components if BB has a vendored shadcn layer; mirror OpenBot's adapter boundary.

## 10. Icons

Icons are Lucide, patched as `lucide-solid`, and exported only through `packages/ui/src/icons.ts`. Feature code must not import `lucide-solid` directly. BB should use its vendored Lucide React equivalent and the same export boundary.

Size tokens: xs 12px, sm 14px, md 16px, lg 20px. Default stroke 2; large stroke 1.5. Composer buttons use 16px icons. Sidebar inline thread icons use 14px; thread card icons use 15px; waiting felt icons use 12px with stroke-width 2.75.

Frequently used bot-surface icons include `Bot`, `Hash`, `CheckCheck`, `FolderPlus`, `Clock3`, `X`, `Check`, `ChevronDown/Right/Left/Up`, `Search`, `Plus`, `Pin`, `PinOff`, `Archive`, `Mic`, `MicOff`, `AudioLines`, `LoaderCircle`, `Send`, `Square`, `Settings`, `Blocks`, `Puzzle`, `Sparkles`, `Store`, `PanelLeft`, `PanelRight`, `MessageSquare*`, `File*`, `Folder*`, `ArrowRight`, `AtSign`, `Paperclip`, `CircleAlert`, `CircleCheck`, `ShieldCheck`, `Eye`, `EyeOff`, `Lock`, `Unlock`, `Download`, `Upload`, `Trash2`, and `MoreHorizontal`. The exact complete export list is `packages/ui/src/icons.ts`.

## 11. What makes it feel good

1. **The surfaces are only one or two steps apart.** Dark frame `#0d0d0d`, canvas `#1a1a1a`, surface `#212121`, raised `#242424`; depth comes from small steps, not heavy contrast (`packages/brand/src/tokens.css`).
2. **Radius matches information density.** Dense rows use 8px; menus use 14px; composer and status controls are pills (`packages/brand/src/tokens.css`).
3. **Menus feel physical because they are frosted.** 65% frost, 32px blur, 14px radius, and mixed-alpha edges (`packages/ui/src/styles/action-menu.css`).
4. **Persistent bots have legible emotional state.** Bloub moods map to work, waiting, failure, response, and sleep; activity overrides expressions for only 1400ms (`packages/ui/src/features/agents/AgentAvatar.tsx`).
5. **Text does not merely replace itself.** `SwapLabel` slides, blurs, resizes, and rolls leading digits (`packages/ui/src/components/SwapLabel.tsx`).
6. **Numbers feel stable.** Counts/times use tabular numerals, and digit changes roll (`packages/ui/src/digit-roll.ts`).
7. **Pills resize instead of jumping.** Morph pills measure width and choose open/close springs based on direction (`packages/ui/src/morph-pill.tsx`).
8. **Thread reorder feels spatial.** FLIP preserves the visual position of other tabs while order changes (`packages/ui/src/features/conversation/threads/ThreadTabs.tsx`).
9. **Disclosure is lightweight.** Sidebar sections and inline threads animate grid rows, opacity, and small transforms rather than large panel motion (`src/renderer/src/styles/app-shell.css`, `packages/ui/src/features/sidebar/sidebar-threads.css`).
10. **Motion has an off switch at every level.** OS reduced motion, window focus ambient pause, and user switches for background blur/moving faces (`packages/ui/src/utils.ts`, `src/renderer/src/window-ambient-motion.tsx`, `src/renderer/src/motion-preference.ts`).

## Appendix: cited source paths

- `openbot/packages/ui/src/skill-preview.css`
- `openbot/packages/ui/src/features/conversation/styles/agent-settings.css`
- `openbot/skills-lock.json`
- `openbot/package.json`
- `openbot/packages/brand/src/tokens.css`
- `openbot/packages/brand/src/tokens-light.css`
- `openbot/packages/brand/src/tokens-native.css`
- `openbot/packages/brand/src/bloub-avatar.ts`
- `openbot/packages/brand/src/bloub-avatar-motion.ts`
- `openbot/packages/ui/src/index.ts`
- `openbot/packages/ui/src/complex.tsx`
- `openbot/packages/ui/src/icons.ts`
- `openbot/packages/ui/src/utils.ts`
- `openbot/packages/ui/src/spring-motion.ts`
- `openbot/packages/ui/src/liquid.tsx`
- `openbot/packages/ui/src/morph-pill.tsx`
- `openbot/packages/ui/src/menu-motion.tsx`
- `openbot/packages/ui/src/motion-tooltip.tsx`
- `openbot/packages/ui/src/ambient-motion.tsx`
- `openbot/packages/ui/src/components/SwapLabel.tsx`
- `openbot/packages/ui/src/digit-roll.ts`
- `openbot/packages/ui/src/digit-runs.tsx`
- `openbot/packages/ui/src/stagger.css`
- `openbot/packages/ui/src/sliding-tabs.tsx`
- `openbot/packages/ui/src/styles/sliding-tabs.css`
- `openbot/packages/ui/src/styles/action-menu.css`
- `openbot/packages/ui/src/components/ProviderModelPicker.tsx`
- `openbot/packages/ui/src/components/provider-accounts.ts`
- `openbot/packages/ui/src/components/global-search-motion.ts`
- `openbot/packages/ui/src/features/browser/dock-motion.ts`
- `openbot/packages/ui/src/features/marketplace/marketplace-motion.ts`
- `openbot/packages/ui/src/features/agents/AgentAvatar.tsx`
- `openbot/packages/ui/src/features/agents/agent-avatar-mood.ts`
- `openbot/packages/ui/src/bloub-avatar.tsx`
- `openbot/packages/ui/src/features/sidebar/Sidebar.tsx`
- `openbot/packages/ui/src/features/sidebar/SidebarFrame.tsx`
- `openbot/packages/ui/src/features/sidebar/SidebarNav.tsx`
- `openbot/packages/ui/src/features/sidebar/SidebarAgentRow.tsx`
- `openbot/packages/ui/src/features/sidebar/SidebarAgentThreads.tsx`
- `openbot/packages/ui/src/features/sidebar/SidebarAgentIndicator.tsx`
- `openbot/packages/ui/src/features/sidebar/sidebar-types.ts`
- `openbot/packages/ui/src/features/sidebar/sidebar-threads.css`
- `openbot/packages/ui/src/features/sidebar/sidebar-felt-badges.css`
- `openbot/packages/ui/src/features/conversation/ChatActionMarker.tsx`
- `openbot/packages/ui/src/features/conversation/ComposerEditor.tsx`
- `openbot/packages/ui/src/features/conversation/ComposerSendControl.tsx`
- `openbot/packages/ui/src/features/conversation/VoiceRecordingMorph.tsx`
- `openbot/packages/ui/src/features/conversation/mention-picker-motion.ts`
- `openbot/packages/ui/src/features/conversation/lightbox-motion.ts`
- `openbot/packages/ui/src/features/conversation/streamingReveal.ts`
- `openbot/packages/ui/src/features/conversation/styles/header-layout.css`
- `openbot/packages/ui/src/features/conversation/styles/header-controls.css`
- `openbot/packages/ui/src/features/conversation/styles/layout.css`
- `openbot/packages/ui/src/features/conversation/styles/messages.css`
- `openbot/packages/ui/src/features/conversation/styles/timeline.css`
- `openbot/packages/ui/src/features/conversation/styles/composer.css`
- `openbot/packages/ui/src/features/conversation/styles/composer-stack.css`
- `openbot/packages/ui/src/features/conversation/styles/voice.css`
- `openbot/packages/ui/src/features/files/LibraryPage.tsx`
- `openbot/packages/ui/src/features/files/AgentFilesView.tsx`
- `openbot/packages/ui/src/features/files/FileList.tsx`
- `openbot/packages/ui/src/features/files/LibrarySelectionPill.tsx`
- `openbot/packages/ui/src/features/files/LibraryFolderTiles.tsx`
- `openbot/packages/ui/src/features/files/LibraryFolderTree.tsx`
- `openbot/packages/ui/src/features/files/marquee-selection.ts`
- `openbot/packages/ui/src/features/files/files.css`
- `openbot/src/renderer/src/WorkspaceShell.tsx`
- `openbot/src/renderer/src/WorkspaceFrame.tsx`
- `openbot/src/renderer/src/layout-constants.ts`
- `openbot/src/renderer/src/styles/app-shell.css`
- `openbot/src/renderer/src/features/conversation/ConversationHeader.tsx`
- `openbot/src/renderer/src/features/conversation/AgentSkillsModal.tsx`
- `openbot/src/renderer/src/features/conversation/LocalSkillsLibrary.tsx`
- `openbot/packages/ui/src/features/conversation/threads/ThreadTabs.tsx`
- `openbot/src/renderer/src/features/files/LibraryPanel.tsx`
- `openbot/src/renderer/src/features/files/ServerLibrary.tsx`
- `openbot/src/renderer/src/features/files/ChatFilesPanel.tsx`
- `openbot/src/renderer/src/features/files/library.css`
- `openbot/src/renderer/src/motion-preference.ts`
- `openbot/src/renderer/src/window-ambient-motion.tsx`
- `openbot/src/renderer/src/features/settings/MotionSwitches.tsx`
