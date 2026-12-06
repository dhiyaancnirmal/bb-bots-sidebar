# Simplification: before/after scorecard

Branch `refactor/ambitious-simplification`, measured on 2026-12-06. Before is `main` at 9bdf177 (with [#75 Thinking Orbs](https://github.com/dhiyaancnirmal/bb-bots-sidebar/pull/75)), which the branch has merged, so both sides ship the same features.

## Result

| Goal | Met? | Before → after |
|---|---|---|
| Cut non-test LOC and branch count 3–4× | **No.** See "Hard limit" below | SLOC 20,756 → 17,548 (1.18×); decisions 6,983 → 6,120 (1.14×); tokens 1.10× |
| Zero unchecked casts | Yes | `as` 191 → 0, `!` 192 → 0, `any` 2 → 0. ESLint `consistent-type-assertions: never` enforces it |
| Zero dead code | Yes in knip's default mode | 249 findings → 0 (files, exports, types, devDependencies, duplicates) |
| Zero dead code in production-only mode | Partly | `knip --production`: files 7 → 0, exports 283 → 75, types 47 → 5. The 80 left are used in production but exported only so tests can import them |
| Strict, type-aware lint | Yes | 2,414 errors → 0 under the same `strictTypeChecked` config on both trees. 128 complexity/size warnings remain (151 before) |
| Strict compiler flags | Yes | `tsconfig.json` now turns on 7 more flags. Main fails them with 117 errors; the branch has 0 |
| Zero illegal-state types | Partly; no tool can prove it | Optional fields 590 → 492. Lint bans type predicates, enums and `z.any`, and switches must be exhaustive. The optional fields left are mostly wire shapes that are frozen: `bots.data`, the RPC contract live clients call, and SDK mirrors |
| No SQLite regression | Yes | Migrations #1–37 untouched. `metadataSchema` (`bots.data`) is unchanged. All migration, rollback and strict-decoder guard tests pass and none of them were edited |
| No user-facing regression | Yes, with one race now handled differently | 17 screens pixel-identical on a dev BB, and a real flow works end to end (see "Verification") |

## Full scorecard

`node scripts/scorecard.ts --full --compare before.json`. Both trees are judged by this branch's `eslint.config.js`, `knip.json` and strict compiler flags. Source files are tracked `.ts`/`.tsx` files outside `tests/`, `smoke/`, `spikes/`, `library/`, `docs/` and `scripts/`.

| Metric | Before | After | Before ÷ After |
|---|---|---|---|
| Source files | 154 | 139 | 1.11× |
| lines | 23042 | 19594 | 1.18× |
| sloc | 20756 | 17548 | 1.18× |
| formattedSloc | 37653 | 33888 | 1.11× |
| tokens | 262823 | 238627 | 1.10× |
| functions | 3536 | 3339 | 1.06× |
| decisions | 6983 | 6120 | 1.14× |
| maxCyclomatic | 162 | 64 | 2.53× |
| any | 2 | 0 | → 0 |
| asCasts | 191 | 0 | → 0 |
| nonNull | 192 | 0 | → 0 |
| tsDirectives | 0 | 0 | = |
| lintDisables | 0 | 0 | = |
| optionalFields | 590 | 492 | 1.20× |
| cyclomaticSum | 10519 | 9459 | 1.11× |
| CSS non-blank lines | 2466 | 2133 | 1.16× |
| app.js bytes | 687473 | 674216 | 1.02× |
| app.js gzip | 221135 | 217278 | 1.02× |
| app.css bytes | 195026 | 180214 | 1.08× |
| app.css gzip | 24548 | 23700 | 1.04× |
| server.js bytes | 581437 | 561220 | 1.04× |
| server.js gzip | 180415 | 177502 | 1.02× |
| host.js bytes | 925167 | 924864 | 1.00× |
| host.js gzip | 272318 | 272629 | 1.00× |
| lint errors | 2414 | 0 | → 0 |
| lint warnings (complexity/size) | 151 | 128 | 1.18× |
| strict-flag tsc errors | 117 | 0 | → 0 |
| knip files | 5 | 0 | → 0 |
| knip devDependencies | 6 | 0 | → 0 |
| knip exports | 199 | 0 | → 0 |
| knip types | 38 | 0 | → 0 |
| knip duplicates | 1 | 0 | → 0 |
| knip --production files | 7 | 0 | → 0 |
| knip --production exports | 283 | 75 | 3.77× |
| knip --production types | 47 | 5 | 9.40× |
| knip --production duplicates | 1 | 0 | → 0 |

Tests: main passes 1,102 (4 skipped) in 99 files; the branch passes 1,054 (4 skipped) in 96 files. The tests that went were for files that were already dead, plus duplicate cases merged into one. Two new regression tests came from review.

## By feature

| Feature | Files before | Tokens before | Decisions before | Tokens after | Before ÷ After |
|---|--:|--:|--:|--:|--:|
| Harness switching | 35 | 39,686 | 1,260 | 37,549 | 1.06× |
| Memory & state | 19 | 34,420 | 958 | 31,737 | 1.08× |
| Routines | 8 | 25,088 | 648 | 22,495 | 1.12× |
| Coordination (board, raises, digest, lanes, CLI) | 25 | 57,646 | 1,794 | 53,222 | 1.08× |
| Server, contract, store core | 3 | 34,977 | 685 | 34,790 | 1.01× |
| Sidebar shell & editor UI | 64 | 71,006 | 1,638 | 58,834 | 1.21× |

## Hard limit

A 3× cut means at most 87.6k tokens of source. No feature area got past 1.21×. Little of the cost was layering or duplication; most of it is behavior users rely on. Examples: the many states of a worker-board stage, harness failover and its handoff packets, memory journaling with conflict checks, routine schedules, and rollback-safe SQLite reads.

Even deleting whole features does not reach 3×:

- Deleting Routines, Coordination and Harness switching entirely would leave 125.4k tokens (2.10×).
- Also deleting Memory & state would leave 93.6k (2.81×).

So 3× needs four of the six shipped feature areas gone. That is a product cut, and the brief rules it out with "zero user-facing regressions". The bar is reachable only by deciding which features to retire; better structure alone cannot get there.

What the branch did instead:

- Parse every SQLite row and stored JSON at the boundary with zod. This replaced 191 casts.
- Model state as discriminated unions: sidebar overlays, live data (`loading | failed | ready`), PR reads (`available | absent | unknown`), and memory updates.
- Remove layers: one kernel for primitives that existed in several copies, one paged thread lister, one new-bot builder and handoff recorder on the server, one responsive dialog in the UI, one overlay state in the sidebar.
- Delete dead files, components and devDependencies.
- Gate lint on errors, keep complexity rules as warnings, and turn on the strict compiler flags.

## Verification

- `npm run typecheck`, `npx eslint .` (0 errors), `npx knip` (clean), `npx vitest run` (1,054 passed, 4 skipped), `npm run build`. `npm run smoke:harnesses` asserts that no per-bot `CLAUDE_CONFIG_DIR` or `CODEX_HOME` is set.
- **Dev BB 0.51.0 on a Purdue compute VM**, isolated from live `doji`, seeded with synthetic bots and chats. The upgrade path ran main → branch → main → branch.
  - 17 screens were captured on main and on the branch at 1440×900 and 390×844: the sidebar, an expanded bot, the bot menu, the View menu, the editor, Create bot, Memory & journal, projects, Delete, Create project, and a thread view. All are pixel-identical except for content that changes on its own: the random avatar face in Create bot, and an unread count and NEW divider that changed because the capture itself opened a thread. Recapturing main after rolling back gave 0 differing pixels against the branch at both sizes.
  - A real flow on the branch: create a bot in the UI, which opens its composer; send a first message on the fake Alpha harness and get the reply; rename the bot; delete it. Its conversation stays as an unassigned chat, as the Delete dialog promises. No warnings or errors were logged after the upgrade.
- **Review:** GPT-6.2 Sol ran two rounds against main.
  - Round 1 found two P1s, both fixed with a regression test that fails without its fix:
    - A slow bot launch could replace an open Create project form and lose its draft. Now a dialog opened while the bot prepares stays open. On main, the composer opened underneath the form; now the user clicks the bot again. Preparing only reads, so nothing is left half-done.
    - A failed project lookup was cached for the plugin's lifetime, which kept a merged PR "unknown". The cache now lasts one board read or sweep, as on main.
  - Round 2 found nothing at P0 or P1.

## Needs Dhiyaan's call

- The branch removes client keys `bots:chats-collapsed` and `bots:chats-height` from `tests/fixtures/public-names.json`. Only `components/resizable-chats.tsx` read them, and main imports that component nowhere (see the [text inventory](text-inventory.md), row 31). The guard test asks for Dhiyaan's sign-off.

## Pre-existing bugs found, not fixed here

These are on main too. Fixing them is outside a behavior-preserving refactor.

- A check-back of "in 5 constructor" parses to NaN.
- The stuck check waits on `workStartedAt` even for Chief.
- Catch-up rows can show owner "-" and an empty title.
- The topic name allows 200 characters, but the panel regex allows 197.
- The memory panel's journal read asks for 4× its limit.
- The divider says "model unavailable" where other copy says "model removed".
- Phone dialogs never returned focus to the control that opened them.
- `pause_set` accepts a null `targetId`.
- The `workflow_runs` RPC has no frontend reader. It is kept because it is a frozen public name.
