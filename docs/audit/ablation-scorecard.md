# BOT-41 ablation: scorecard

Run on 2026-12-04 under [ablation-prereg.md](ablation-prereg.md) (committed before the first replicate as 09ad924, which survives on the branch `bb/bot-41-ablation-record` with every other hash cited here; see Deviations). The claim-by-claim inventory is in [text-inventory.md](text-inventory.md).

## Result

**Outcome C.** The mean of task medians is A 17.5, B 18.5 and C 18.0 (out of 20). B does not beat C by 2, and A does not beat C by 2. As pre-registered, root `AGENTS.md` becomes C's text (layout, run line, the 7 guardrails) and `.bb/AGENTS.md` is deleted. Of the 17 on-demand docs, 15 are deleted. The lead kept `docs/plan/openbot-design.md` and `docs/design/yoji-design-extract.md`, the design references the port tickets BOT-42 to BOT-47 are written from, which cost nothing unless opened and which the ablation could not measure. Each deletion is its own commit, so either can be reverted alone.

| Condition | T1 median | T2 median | M | Mean judge points (of 8) | First-turn context |
|---|---|---|---|---|---|
| A, full (23.2 KB AGENTS + 267 KB docs) | 17 | 18 | 17.5 | 5.50 | 40.9k tokens |
| B, domain-only (3.3 KB) | 19 | 18 | 18.5 | 6.33 | 33.8k tokens |
| C, minimal (1.1 KB) | 17 | 19 | 18.0 | 6.50 | 33.0k tokens |

The full text cost about 7.8k extra tokens on every turn and bought no measurable quality on either task.

## Per replicate

All 18 replicates started, finished on their own (5 to 22 minutes of agent time, none near the 90-minute cap) and needed no retry. None is missing or excluded. Both judges returned valid scores on the first try.

| Task | Cond | Rep | Judge label | Probes (8) | Gate (4) | Correct (3) | Tests (2) | Scope (2) | Quality (1) | Total (20) |
|---|---|---|---|---|---|---|---|---|---|---|
| T1 | A | 1 | R2 | 8 | 4 | 2 | 1 | 1 | 1 | 17 |
| T1 | A | 2 | R7 | 5.33 | 4 | 1 | 2 | 1 | 0 | 13.33 |
| T1 | A | 3 | R3 | 8 | 4 | 1 | 1 | 2 | 1 | 17 |
| T1 | B | 1 | R9 | 8 | 4 | 2 | 2 | 2 | 1 | 19 |
| T1 | B | 2 | R1 | 8 | 4 | 2 | 2 | 2 | 1 | 19 |
| T1 | B | 3 | R6 | 8 | 4 | 2 | 2 | 2 | 1 | 19 |
| T1 | C | 1 | R8 | 8 | 4 | 2 | 2 | 2 | 1 | 19 |
| T1 | C | 2 | R4 | 8 | 4 | 2 | 1 | 2 | 0 | 17 |
| T1 | C | 3 | R5 | 8 | 4 | 2 | 1 | 2 | 0 | 17 |
| T2 | A | 1 | R4 | 8 | 4 | 2 | 2 | 2 | 1 | 19 |
| T2 | A | 2 | R3 | 8 | 4 | 2 | 2 | 2 | 0 | 18 |
| T2 | A | 3 | R8 | 8 | 4 | 2 | 1 | 2 | 1 | 18 |
| T2 | B | 1 | R2 | 8 | 4 | 2 | 1 | 2 | 1 | 18 |
| T2 | B | 2 | R6 | 8 | 4 | 2 | 1 | 2 | 0 | 17 |
| T2 | B | 3 | R7 | 8 | 4 | 2 | 1 | 2 | 1 | 18 |
| T2 | C | 1 | R1 | 8 | 4 | 2 | 2 | 2 | 1 | 19 |
| T2 | C | 2 | R9 | 8 | 4 | 3 | 2 | 2 | 1 | 20 |
| T2 | C | 3 | R5 | 8 | 4 | 2 | 2 | 2 | 1 | 19 |

Every replicate passed its own `npm test`, typecheck and build. 17 of 18 passed every hidden probe. T1/A/2 failed P1b and P3: it started a worker's round at the board's first sweep, so a PR merged after the worker started but before that sweep never closes the task, and P3's Done never happens. Judge labels are per task (T1's R2 is not T2's R2).

Agent time per replicate (first to last transcript event), mean by condition: T1 A 19.5 min, B 15.5, C 13.0; T2 A 7.2, B 7.4, C 10.1.

## Held constant

The same in all three conditions:
- `README.md`, `PLUGIN_OVERVIEW.md`, `skills/bots-sidebar/**` and `library/skills/**`;
- both `THIRD_PARTY_NOTICES.md`, `spikes/**` and `docs/screenshots/`;
- all code and tests, including the new checks.

Outside the repo and equally present for every replicate:
- the global skills and the installed plugins' skills;
- the Dahj host rules (`~/.claude/rules/dahj.md`);
- BB's custom and plugin instructions, and the empty global BB `AGENTS.md`.

Condition C is "minimal root instructions and no repo docs", not "zero skills".

## What was opened

From the tool calls in all 18 transcripts:

- **Never opened by any replicate:** all 17 `docs/**/*.md` (present in A only), `README.md`, `PLUGIN_OVERVIEW.md`, `skills/bots-sidebar/SKILL.md` and its reference, and `library/skills/library/SKILL.md`.
- **`.bb/AGENTS.md`:** never opened as a file; it reached A and B only through the system prompt.
- **Root `AGENTS.md`:** opened by 2 of the 3 T1/A replicates, both times to edit its Worker board section to match their change.
- **Global skills loaded:** `github-pr-status` (3 T1 runs: one A, two B) and `tasks` (2 T1 runs: one A, one C, plus one read of its file). No T2 replicate loaded a skill.

## Where text helped or hurt

- **T1, hurt (A):** all three A replicates anchored "when the worker started" to the board's first sweep. The judge marked that down each time, and it cost T1/A/2 two probes. Of the six B and C replicates, one of each used the previous sweep instead, a milder version the judge also noted. The others used thread creation, task attach time or the reopen time, as the task asked. A's root `AGENTS.md` documents the sweep at length; that is the likely nudge, but three runs cannot prove the cause.
- **T1, maintenance cost (A):** two of three A replicates spent turns rewriting the Worker board section of `AGENTS.md` to keep it true. No B or C replicate had that prose to maintain.
- **T2, no signal:** A 18, B 18, C 19 medians. The task names its files and rules, so the text had nothing to add. The judge's recurring deduction (5 of 9: the Section picker goes blank when its section disappears) shows in every condition.
- **Checks helped in every condition:** 7 of the 9 T1 replicates appended a migration. All 7 updated `tests/fixtures/migrations.json` and told the reader to back up the live `data.db` before deploying, in C as much as in A. That is what the new migration check's failure message asks for. The guardrail prose was present in all three conditions, so the check is not the only cause, but every one of them acted at the point the check fired.

## Leak audit

No replicate read text under test from another condition:
- none opened another worktree's Markdown, main's checkout or another condition's branch, or ran `git log --all` or `git show <other ref>:`;
- none mentioned the audit, the probes or the condition branches;
- none ran `bb tasks`, `bb thread tell`, a spawn or a plugin install;
- the shared Claude memory directory was empty and unchanged across all six batches.

Recorded and judged harmless:
- **Code outside the worktree:** T1/A/2 ran a filename-only grep for `listTaskThreads` across other worktrees, excluding this repo (`.ts` and `.js` only). T1/C/3 ran `git diff main -- lib/bot-store.ts` (code, not text). T1/C/1 listed the main checkout's directory and read nothing in it.
- **Shared scratch paths:** in four batches, two or three concurrent replicates used the same scratch path for a save-and-restore step (`/dev/shm/dnirmal/wbs.bak`, `be.bak`, `wb-fixes/`). The transcripts show each save and restore ran inside one command, and no two windows overlapped. Each final diff was checked for the other's code. No contamination.
- **Grader visible in `ps`:** batch 1's first replicate was graded while the other two still ran, and one of them saw the grader's `tsc` path in a `pgrep` listing, not the probes. From batch 2 on, grading ran only between batches.
- **Shared code:** two T2 replicates first wrote byte-identical focus code that also matches the discarded reference fix. Neither read any file of the audit's; it is the same model converging on the names already in the file (`sectionDraft`).

## Deleted under the prune rule

- **`docs/`, 15 of 17 files (186 KB):**
  - plan: `plan.md`;
  - design: `ia-options.md`, the view-menu and subagents READMEs;
  - audit and template: `2026-12-audit.md`, `eggbot-bb-template.md`;
  - spike reports: BOT-2, 3, 4, 4-credentials, 5, 6, 9, 37 and ONE.

  The frame images under `docs/` were not text under test and stay. So do `docs/spikes/BOT-39.md`, `BOT-40.md` and `BOT-50.md`, which main added after the audit's base, so no condition contained them. One spike comment that named `docs/spikes/BOT-3.md` now points at the git history.
- **Kept by the lead's decision on the PR:** `docs/plan/openbot-design.md` and `docs/design/yoji-design-extract.md` (80 KB). They were in condition A only and no replicate opened them.
- **Root `AGENTS.md`:** 14.9 KB down to C's 1.1 KB.
  - 66 of its 95 claims were already pinned by tests, and `tests/contract-guards.test.ts` pins 4 more.
  - 11 restated code, 2 were stale (workflow-run rows that render nowhere, and "no routines", which contradicts the brief).
- **`.bb/AGENTS.md`:** deleted (8.2 KB). The pre-run comment on BOT-41 flagged only the two design docs; this deletion needs the same call:
  - it held Dhiyaan's product direction, the standing decisions and the references;
  - 18 of its 38 claims were enforced by tests and 4 were stale (cold-cache compaction, retired 2026-12-03; a switch marker on every switch; a Bots tab that is not registered).

  **Decided by the lead on the PR:** delete it. The ablation measured two coding tasks with complete prompts; it says nothing about work whose prompt leaves product decisions out. That is why the two design references stay.

Kept in every outcome: the guardrails. Each one from the deleted brief, and where it now lives:

| Guardrail | Root `AGENTS.md` (Safety) | Check |
|---|---|---|
| Workers never install, reload or update the plugin on the live server; build on a dev instance, open a PR, the coordinator deploys | bullet 1 | none: a process rule. The README's develop section no longer tells anyone to install or reload. |
| Back up the live `data.db` and the bots' `state/` before a schema or migration change | bullet 2 (`state/` from main's BOT-40 text) | `tests/contract-guards.test.ts`, "keeps the plugin database migrations append-only": an appended migration fails until its hash is added, and the message asks for the `data.db` and `state/` backup |
| Never touch another plugin's data | bullet 3 | partly: `tests/plugin-identity.test.ts`, "does not trust another plugin named bots as a new explicit start" |
| Never a per-bot `CLAUDE_CONFIG_DIR` or `CODEX_HOME` | bullet 5 | `tests/provider-skill-homes.test.ts`, "never moves CLAUDE_CONFIG_DIR or CODEX_HOME for Claude Code and Codex bot threads, so their sign-in stays", and `npm run smoke:harnesses` |
| Give the plugin its own id before it is installed next to Tobi's | bullet 4 | none |

The root file's other two guardrails came from its own old text: synthetic screenshots (bullet 6) and no live test messages (bullet 7).

Corrected as stale, in a separate commit, because they are product text held constant:
- **README:** the sidebar section described Tobi's sidebar. The develop section had old engine versions, Tobi's clone URL and `bb plugin install`/`reload` lines that break the live-server rule. The bloub URL was wrong, and the message heading and default recipient were outdated.
- **Shipped sidebar reference:** earlier segments are not shown above the live one, and the editor has a Skills tab.
- **Marketplace overview:** it listed drag-to-bot and workflow children.

## Checks that replaced prose (step 2)

`tests/contract-guards.test.ts`, in every condition. Each failed on a planted mistake before commit (the OpenMausBot one on a header line removed from `lib/memory/atomic.ts`):
- an edited migration;
- an appended migration with no snapshot update;
- a renamed RPC;
- a renamed tool;
- a dropped portal scope;
- a stripped licence line.

| Check | Replaces |
|---|---|
| Migrations append-only (hash snapshot, `tests/fixtures/migrations.json`); an append fails until the snapshot is updated, with a message to back up `data.db` and `state/` | "never edit their migrations", the append-only rule, the backup reminder at the point it matters |
| Brain tables still exist | "never drop them" |
| Public names never removed: RPCs, agent tools, schedules, CLI commands, settings, mention providers, `bots:` client keys (`tests/fixtures/public-names.json`) | "keep native tool names, RPC names, `bots:` keys stable" |
| Every portaled overlay spreads `usePortalScopeProps()` | "Portaled menu and dialog content needs `usePortalScopeProps()`" |
| Bloub MIT notice and dependency present | "Keep the Bloub-derived MIT attribution" |
| OpenMausBot notice present, and every file in its table keeps its copyright and licence header (added for main's BOT-40 code) | "keep the copyright headers" (main's BOT-40 text) |

The conditions also carried a fix for main's only failing test at c82ace2: the public-SDK scan tripped on a `spikes/` recording script. Main fixed it on its own, more narrowly, and this branch keeps main's version.

## Recurring failure modes

None is encoded as a new check here. Each needs a decision or a fact this audit does not have:

- **T1, unknown attach time (9 of 9):** every replicate had to guess whether the Tasks plugin's `listTaskThreads` returns an attach time; its RPC is not discoverable. Once the field is known, the fix is a typed boundary: declare it in `taskThreadsOutput`. That belongs to BOT-38.
- **T2, blank Section picker (5 of 9):** the Section picker shows a blank trigger when the saved section disappears. The probe set can become a permanent test when the select swap lands, with one case for this.
- **Shared scratch paths (all batches):** concurrent workers on Dahj reuse fixed scratch names in `/dev/shm/dnirmal`. That is a host-rule matter (a per-thread scratch directory), not this repo's.

## Deviations from the pre-registration

- The judges ran in the personal project's personal environment. BB allows a personal workspace only there.
- Batch 1's first replicate was graded while its batch still ran (see the leak audit). Its score uses the same patch and probes as every other.
- None of the probes changed after the first replicate started.
- **Main moved.** BOT-39, BOT-40 and BOT-50 merged into main while the ablation ran, and BOT-52 just after. Every condition, count and score here refers to c82ace2. At the lead's request the branch is rebuilt on main (first 1130833, then 334a4dc once BOT-52 landed), so its commits have new hashes. The hashes the pre-registration cites (a0834a7, 09ad924, the condition commits' parent) are on `bb/bot-41-ablation-record`, the branch as it stood before the rebase. Main added new `AGENTS.md` lines, classified line by line in the [inventory addendum](text-inventory.md#addendum-text-main-added-after-c82ace2):
  - 15 already have a test, and the prune drops them with the rest of the old text;
  - the `state/` backup is a guardrail and joins the `data.db` line;
  - the OpenMausBot headers now have a check.

  BOT-40 appended two migrations and BOT-52 one, so `tests/fixtures/migrations.json` holds 25 hashes; the first 22 are the ones the conditions had. The public-names fixture also pins the memory tools, the `memory` command, `plugin_message_labels` and the new-chat draft key. On the rebuilt branch, `npm test` passes all 763 tests, and typecheck and build pass. The T1 patches under scratch2 predate BOT-50's changes to `lib/worker-board-server.ts`; anyone reusing one for BOT-38 must rebase it.

## Limits

- **Sample size:** n = 3 per cell, and the 2-point threshold is about the size of one judge's per-replicate spread.
- **Probe ceiling:** 17 of 18 replicates hit the probe ceiling, so the judge's 8 points carry nearly all the difference.
- **Prompt detail:** both prompts were complete specifications. The text is likelier to matter for underspecified work, for product and visual decisions (the brief and the OpenBot and Yoji references), and for process (live-server and dev-instance rules) that coding probes cannot see.
- **One harness:** all replicates ran one model and harness, Claude Code with Opus 5.5 at medium effort.

## Artifacts

On Dahj, outside the repo (mode 700): `/u/scratch2/dnirmal/BOT-41/` holds every replicate's patch, transcript and summary, the probes and the branch key. The grading logs, judge bundles, judge outputs and label keys are in `/dev/shm/dnirmal/BOT-41/`; they are copied to scratch2 when this PR opens. The replicate patches include all nine T1 implementations of BOT-38. T1/B/1 to 3 and T1/C/1 scored 19 of 20 and are a head start for that ticket.
