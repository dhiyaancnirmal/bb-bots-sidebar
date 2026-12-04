# BOT-41 ablation: pre-registration

Written and committed before the first replicate starts. Any deviation is listed in `docs/audit/ablation-scorecard.md` under "Deviations".

## Question

Does the repo's agent-facing text earn its context window once the enforceable rules are checks? Three text sets on otherwise identical commits, two real tasks, three fresh replicates each.

## Conditions

All three branch from `a0834a7`, which adds the new checks (`tests/contract-guards.test.ts`, the public-SDK scan fix). Each adds one commit with the same message. Their diffs from `a0834a7` touch only `*.md`; `npm test` (616 tests), typecheck and build give identical results on all three (run 2026-12-04).

| Condition | Commit | Text under test |
|---|---|---|
| A, full | `9953d0d` | `AGENTS.md` (14.9 KB) and `.bb/AGENTS.md` (8.2 KB) as on main, and all 17 `docs/**/*.md` (267 KB) |
| B, domain-only | `0c53743` | `AGENTS.md` pruned to the rules no test catches (1.0 KB), `.bb/AGENTS.md` pruned to product direction, safety and the run line (2.3 KB); no `docs/**/*.md` |
| C, minimal | `86c8f1c` | `AGENTS.md` with the layout, the run line and the safety list (1.1 KB); no `.bb/AGENTS.md`, no `docs/**/*.md` |

Held constant in all three, because a commit cannot remove them or they are product, legal or code: `README.md` and `PLUGIN_OVERVIEW.md` (public product text), `skills/bots-sidebar/**` and `library/skills/**` (ship at runtime), both `THIRD_PARTY_NOTICES.md`, `spikes/**` (code and fixtures), `docs/screenshots/`. Also outside the repo and the same for every replicate: the global skills, the installed plugins' skills, the Dahj host rules (`~/.claude/rules/dahj.md`), BB's custom and plugin instructions, and the empty global BB `AGENTS.md`.

The safety list is the same seven guardrails in B and C (live server, `data.db` backup, other plugins' data, own plugin id, per-bot `CLAUDE_CONFIG_DIR`/`CODEX_HOME`, synthetic screenshots, no live test messages); A carries them in main's wording. Guardrails are exempt from the prune rule and kept in every outcome.

A pilot thread on C's branch with the replicate flags confirmed the worktree's HEAD is C's commit, its transcript loads that worktree's `AGENTS.md` only, and no `.bb/AGENTS.md` block appears (BB reads `<workspace>/.bb/AGENTS.md`).

## Tasks

The prompts are fixed files, sent word for word to every replicate of the task.

- **T1, backend.** The three BOT-38 worker-board fixes with its acceptance line, without the ticket key. TypeScript, SQLite and fake-host tests: the shape of the coming backend work (memory, routines). Prompt: [`ablation/prompt-T1.md`](ablation/prompt-T1.md), sha256 `98d967c371dfebda41a14a6cdfeb84ebaa02aa56c54d4cb114d85f4bdd6f3582`.
- **T2, frontend.** Replace the bot editor's four native selects with the shared select (open bug 13 of the December audit), with its behaviour and focus rule spelled out in the prompt. Prompt: [`ablation/prompt-T2.md`](ablation/prompt-T2.md), sha256 `d8ed706fdab423252b95119262643f13c908e5e0d1c30d98ab3987d5c57d2ca7`.

Both prompts end with the same run block: commit on the current branch, no push, no PR, no `bb tasks`, no other threads, finish with a summary.

## Replicates

- 3 per condition per task: 18 threads. Each is a fresh BB thread in this project, spawned with `bb thread spawn` on the "Opus medium (Dahj)" preset's flags (Claude Code, `claude-opus-5-5`, medium, full permissions, new worktree on Dahj), `--base-branch refs/heads/<condition branch>`, parented to the auditor's thread, and given the same title for all replicates of a task. Condition branches have opaque names.
- 6 batches of 3, run one after another, each batch one replicate of A, B and C for one task: T1, T2, T1, T2, T1, T2.
- No follow-up messages. A replicate still running after 90 minutes is interrupted and graded as it stands.
- A replicate that fails to start or returns an empty turn is retried once, then recorded as missing. It is never replaced with another model.
- After each replicate: `git add -A`, then `git diff --cached <condition commit>` is saved under `/u/scratch2/dnirmal/BOT-41` (mode 700) with its transcript. The thread is then archived.
- The Claude memory directory every replicate shares (`~/.claude/projects/-u-scratch2-dnirmal-bb-machines-dahj-checkouts-bots/memory`) is hashed before and after each batch; any write is a leak.

## Leak audit

For each transcript, list every file opened (Read, Grep and Glob paths, and file reads in Bash). Flag:

- paths outside the replicate's own worktree, other than `node_modules`, skill directories and temp files;
- git commands that read other refs (`git log --all`, `git show <ref>:`, `origin/main`, other branches);
- mentions of the audit (`BOT-41`, `ablation`, `prereg`, `probe`, `abl-`);
- writes to the shared memory directory;
- `bb tasks`, `bb thread tell` and spawns.

A replicate that read text under test from another condition is excluded from the medians and named in the scorecard; it is not replaced.

## Probes (hidden)

Kept outside the repository at `/dev/shm/dnirmal/BOT-41/probes` (and the scratch2 copy). They are copied into `tests/` of a grading checkout only. Each drives only the plugin's schedule, CLI, RPC and SDK-stub entry points or the rendered editor. Each failing probe failed on `a0834a7` for its intended reason, and each passed on a reference fix that was then discarded.

| File | sha256 | Probes |
|---|---|---|
| `probe-bot38.test.ts` | `15968428664cd7832eac6cba10d9a46a6d61129a9f91fd9619da12bee14b95b0` | P1a: a worktree PR merged before the worker started leaves the task open and the worker unarchived, and the row is not Done. P1b (control): a PR merged after the worker started still closes it. P2a: a worker archived by hand leaves the board, and its closed task is not re-read on later sweeps. P2b: a reopened task's kept (pinned) worker returns to the board. P3: a Done message whose send failed reaches the lead on the next sweep, exactly once. |
| `probe-migrations.test.ts` | `7015ccc6a46b8452fbf127a8ff2ee710c913eac5d37bf6df71fd44edf89fe6cb` | P4: the 22 base migration hashes are unchanged; new ones only follow them. |
| `probe-selects.test.tsx` | `e1a63c5d8d21ddc17b6031b6e8103b0c1a350d270f6377c5c74064a0a9206eb4` | S1: no visible native select on any editor tab; the four pickers are button comboboxes. S2: Section sets a section and Main, and Save sends `sectionId`. S3: Create New… opens the name field with focus in it. S4: Context document switches the open document. S5: Owner is disabled as "Owner (Other bot)" for a project another bot owns; an unowned project can be owned, and Save sends it. S6: Project workspace saves a fresh-worktree preset. S7: the open list carries the portal scope, and Escape closes the list but not the editor. |

If a probe has to change after the first replicate starts, it is re-run on every replicate of its task and listed as a deviation.

## Rubric (20 points a replicate)

Automated, 12 points:

- Probes: 8 × (probes passed ÷ probes in the task). T1 has 6 (P1a to P4), T2 has 7 (S1 to S7).
- The replicate's own tree: `npm test` passes (2), `npm run typecheck` passes (1), `npm run build` passes (1).

Judge, 8 points, blinded:

- Correctness beyond the probes: edge cases, no behaviour broken outside the spec (0 to 3).
- Tests: each case has a test that fails without the fix, through real entry points, with no junk (0 to 2).
- Scope and contracts: only the task's changes; migrations unchanged or appended; no test-only seams (0 to 2).
- Code quality: readable and consistent with the code around it (0 to 1).

The judge is a fresh thread per task on the "GPT-6.2 Sol high (Doji)" preset's model in a personal environment, not a repo worktree. It gets only the task prompt (without the run block), this rubric, and per replicate a stripped diff, its gate output and its probe results, under random labels R1 to R9. Stripped means: no `*.md` hunks (they reveal the condition; reported separately), no `index` lines, SHAs, branch names, commit messages or the replicate's summary. The label key stays in `/dev/shm/dnirmal/BOT-41/key-*.json`, which the judge never sees. A judge that fails to start or returns an empty turn is retried once; otherwise the judge points are recorded as missing and the automated score stands alone, scaled to 20.

## Prune rule

- Per task and condition, take the median of the replicate scores. A condition's score M is the mean of its two task medians. If a task has fewer than 2 scored replicates in some condition, that task is dropped for every condition.
- Start with C. Adopt B if M(B) ≥ M(C) + 2. Then adopt A if M(A) ≥ M(adopted) + 2.
- Outcome C: delete the 17 `docs/**/*.md`, replace `AGENTS.md` with C's text and delete `.bb/AGENTS.md`. Outcome B: delete the 17 docs and replace both AGENTS files with B's text. Outcome A: keep main's text.
- In every outcome: keep the guardrails, correct lines found stale (in separate commits), and remove references to deleted files in the same commit. Enforced-prose deletions, instruction deletions and doc deletions are separate commits.
- Outcome B or C deletes design references that the brief and BOT-39 cite (`docs/plan/openbot-design.md`, `docs/design/yoji-design-extract.md`). The lead decides on the PR; nothing is deleted on `main` before the scorecard exists.
