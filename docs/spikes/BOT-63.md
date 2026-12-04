# BOT-63 · Archived section; Unarchive also restores the workspace

Evidence from a dev BB on Doji (bb-app 0.50.1, port 47631, its own data dir, `spikes/BOT-39/dev.sh` with `BOT37_ROOT=~/scratch/bot63/dev`). Every project, thread and repo is synthetic (`acme-web`, `orbit-api`, local repos with one commit). Frames come from `spikes/BOT-63/shot.cjs` in headless Chromium on Doji's GPU.

## Is the error true?

Yes. Archiving retires the environment; after the 5-minute grace window the git-worktree provider removes the worktree (`lifecycle.phase` and `status` go to `destroyed`). Unarchive does not rebuild it. While the thread is archived, `canRestoreEnvironment` is false. Right after unarchive it turns true for a removed worktree.

## What the SDK gives (no gaps)

| Need | SDK |
|---|---|
| Archived threads, newest first, paged | `experimental_useSidebarThreads({ experimental_lifecycles: ["archived"] })`, with `experimental_archived.fetchNextPage()`. 50 per page on the dev instance. |
| Unarchive | `threads.unarchive` |
| Can BB rebuild it? | `threads.get` → `canRestoreEnvironment`; `environments.get` → `lifecycle.phase`, `workspaceProvisionType`, `hostLifecycle` |
| Rebuild it | `threads.restoreEnvironment`. It returns in about 0.5 s with the thread still `starting`; the new worktree (new environment id, `<thread>-2` folder) is attached a moment later. |
| Why a rebuild failed | `threads.events.list({ types: ["system/error"] })`. A provider failure does not reject `restoreEnvironment`: the call resolves, the thread settles in `error`, and the reason is a new `system/error` event (`data.detail`). |

BB's own thread list has no reusable archived view for a plugin sidebar, so the section draws its own rows from that hook.

## Part 1, on the dev instance

| | Dark | Light |
|---|---|---|
| Section open | ![](BOT-63/archived-open-dark.png) | ![](BOT-63/archived-open-light.png) |
| Mid-unarchive (restoring) | ![](BOT-63/archived-restoring-dark.png) | ![](BOT-63/archived-restoring-light.png) |

- One click on Unarchive for "Cache warmup job" (worktree removed): the row showed "Restoring workspace…". The thread came back with a ready worktree and opened. "Add rate-limit headers", "Onboarding copy pass" and "Retry webhook deliveries" behaved the same.
- Paging: with 74 archived threads the first page showed 50. "Show more" loaded the other 24.
- Unarchiving inside the grace window ("Cache warmup job", archived and unarchived 30 s later): retirement is cancelled (`phase=active`, `retireAt=null`). After the original retire time the worktree was still `ready`, so no restore is needed or attempted.
- A row BB can't rebuild (a removed personal workspace, a gone machine, or a restore that failed) shows **Continue in a new thread** instead of Unarchive; the reason is only in its tooltip. It starts a new thread in Personal, on the old thread's harness and model, whose first message is BB's handoff line `Continue from @thread:<old>`, and opens it. The old thread stays archived, so Chats shows only the new one, and its plugin metadata (`continuedIn`) names the new thread: pressing Continue again opens that thread instead of starting a second copy. On the dev instance, two presses on "Q" opened `thr_m59ujuwxys` both times, leaving one continuation and the old thread still archived. If the old thread was unarchived by a restore that failed in that same session, Continue archives it again.

  ![](BOT-63/archived-continue-dark.png)

- No warning before restoring a worktree whose branch is gone. The rule is to ask only when the branch held work that isn't on the default branch, and BB's records can't tell that.
  - At teardown, BB's git-worktree provider deletes a branch with no unpushed work (empty or merged) and keeps a branch with work.
  - A gone branch therefore means either BB deleted it as empty or merged, or BB kept it and someone deleted it by hand later.
  - The stored record is the same in both cases. It has no head SHA and no cleanup result (`teardown_message` is null), and once the workspace is removed its pull request field reads only "Environment is not ready".
  - Commands that show this on a dev BB: `bb thread show <id> --json` (`environment.branchName`, `lifecycle.teardown`, `pullRequest`), `bb environment show <env> --json`, and `sqlite3 bb.db "select branch_name, teardown_status, teardown_message, pending_log from environments where id='<env>'"`.
  - A one-line warning for every gone branch (tried earlier in this PR) showed on every removed-worktree row.
- After a failed restore, the row offers **Try again** and **Continue in a new thread**, with no sentence. The thread goes back to Archived, and its plugin metadata (`restoreFailed`) brings both buttons back after a reload. On the dev BB, "Release checklist" was restored with its repo folder moved, and the page reloaded. Both buttons were there, and the thread was still archived.
- Continue never makes a second thread for the same archived thread (BOT-67):
  - The new thread is tagged at spawn with the thread it continues (`continues`).
  - A press first looks for an existing continuation: one this page started, the old thread's `continuedIn`, or a Personal thread tagged with it. That covers a failed `continuedIn` write, after a reload too.
  - Presses that find nothing share one spawn. On the dev BB, two presses opened `thr_ynywvvhrts` both times.
- A real failed restore ("Icon sprite cleanup", its repo folder moved after the worktree was removed): the restore call resolved, the thread settled in `error`, and the reason came as a `system/error` event ("Path is not a git repository: …"). That row now switches to Continue in a new thread.

## Worst-case data (break-ui)

Run on the dev BB only. `spikes/BOT-63/seed-worst.sh` seeds the threads (synthetic) and `spikes/BOT-63/break.cjs` takes the frames. The section's data comes from BB's server, so the worst case enters as real archived threads, not a fixture toggle. The seeded threads have:

- a long title (151 characters; BB accepts 300), a pasted URL with no spaces, one-letter titles (`x`, `Q`), Arabic, Chinese and Vietnamese titles, emoji with a skin tone and a ZWJ, and an untitled thread;
- a long project name (`Northwind Industries Holdings · Customer Data Platform Migration (EMEA, phase 2)`; BB accepts 200) and an Arabic project name;
- rows BB can't rebuild (personal workspaces), and 500 more archived threads for paging.

Each was checked at the default sidebar (261 px), the narrowest (181 px, after dragging BB's resize handle), 200% zoom (BB's mobile shelf), and in dark and light.

The "after" frame and the sidebar frame are from the build merged with main (Split View row and the #53 bot-row changes).

| Before, narrowest sidebar | After |
|---|---|
| ![](BOT-63/break-before-narrow-dark.png) | ![](BOT-63/break-after-narrow-dark.png) |

![](BOT-63/archived-merged-dark.png)

What broke, and the fix:

1. **Broken.** At the narrowest sidebar, "Continue in a new thread" ran past the sidebar's edge, clipping its label. The button now stays inside the row and wraps its label (`openbot.css`, `.ob-archived .obf-button.ob-archived-button`).
2. **Broken.** An Arabic project name reordered the meta line around it ("2:41 · واجهة المتجر PM"). The project name is now isolated in `<bdi>`.
3. **Broken.** A long project name truncated the archive time off the row. The project name now gives way, and the time always shows.
4. **Ugly.** Titles cut to one line, about 13 characters at the default width and 9 at the narrowest, so "Investigate why the…" and "https://github.com/…" can't be told apart. Titles now get two lines, then truncate, breaking anywhere so a URL wraps. The full title stays in the `title` tooltip.
5. **Fragile.** An archive from another year showed no year ("Mar 14"). The year is now added when the archive isn't from this year.
6. **Fragile.** A row whose project isn't in the sidebar's project list said "Personal". It now shows only the time. BB deletes a project's threads with it, so this needed the jsdom fixture to reproduce.

What held: zero archived threads ("No archived threads."), one-letter titles, emoji and ZWJ sequences, Vietnamese diacritics (no clipping under the two-line clamp), Chinese, Arabic titles (`dir="auto"`), the untitled thread (BB titles it from the reply), 500 more archived threads (515 in all: 11 pages of 50 with Show more, loaded in about 5 s, no row overflowing), a row mid-restore at the narrowest sidebar ("Restoring workspace…" with the spinner in place of the label), the Continue tooltip (one line, above the row), 200% zoom, and light mode.

The deleted-branch confirmation is no longer part of this PR (see Part 1), so it wasn't tested.

## Part 2: threads BB cannot restore

Each row was run on the dev instance unless it says otherwise.

| Tried | Result |
|---|---|
| `restore-environment` on a personal-workspace thread | **Does not work.** 409 "Thread environment is unavailable". |
| Sending to that thread after unarchive | **Does not work.** Refused: "Its workspace was removed and its environment provider cannot restore it. Start a new thread to continue." The thread can't run a turn, so it can't move itself. |
| `thread fork` of that thread, into a new personal workspace, a project checkout path, or another environment id | **Does not work.** "Source thread must have a ready environment to fork". |
| `thread update` / SDK `threads.update` | **Does not work.** No environment, directory or project field (title, parent, section, model, reasoning, visibility, notifications only). |
| `update_environment_directory` (the agent's "move to another directory" tool) on a *live* personal thread, to the `orbit-api` checkout | **Works for the directory only.** The thread moved to a new environment at that path, but its project stayed `proj_personal`. It is an agent tool, so it needs a turn, and a dead thread can't run one. |
| Change a thread's project | **Does not work.** Nothing found: no field in update, fork has no project, and the directory move keeps the project. Forking a personal thread into a project path is refused ("Personal project threads must use a personal workspace"). |
| Worktree whose branch is gone, no commits on it ("Empty spike"), or merged into main ("Merged footer fix") | **Works.** This is the usual state: at teardown BB deletes an owned branch with no unpushed work. Restore re-creates it from base, which already has the merged commit. Unarchive asked nothing. |
| Worktree whose branch had a commit on it | **BB keeps the branch** at teardown ("Kept branch … because it has commits that are on no remote or tag"), so restore uses it. "Pricing page copy" came back with commit `8282493` and asked nothing. Work is lost only if someone deletes that branch by hand afterwards. For "Checkout copy rewrite", the branch was deleted by hand after BB kept it for commit `062c95c`; its environment record matched the empty branch's field for field, Unarchive asked nothing, and the restore rebuilt the branch from `main` without `062c95c`. That commit survives only as an unreferenced object in the repository. |
| Machine gone | **Not tested.** The dev instance has one machine. BB's guide says restore is refused. |
| Reading a dead thread's history | **Works.** `bb thread output <id>` returns its transcript. |

**Dhiyaan's idea** (open it under Personal and let it move itself) does not work: a thread whose workspace is gone can't run a turn, and no call gives it a new one.

**Shipped (Dhiyaan's call):** "Continue in a new thread", always in Personal, with the old thread unarchived so it leaves the list. The recommendation below was the starting point.

**Recommended fallback:** "Continue in a new thread". Spawn a fresh thread in the right project (a new worktree on the old branch if it still exists), with a first message that links the old thread (`@thread:<id>`). The agent reads the old transcript with `bb thread output`. The old thread stays as read-only history. This uses only `threads.spawn`, which exists today. In the dev run, the handoff agent's sandbox blocked its own call to the dev server, which is a dev-instance quirk; the same read from the CLI worked.
