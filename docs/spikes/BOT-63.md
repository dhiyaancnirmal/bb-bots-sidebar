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
- A row BB can't rebuild (a removed personal workspace, a gone machine, or a restore that failed) shows **Continue in a new thread** instead of Unarchive; the reason is only in its tooltip. It starts a new thread in Personal, on the old thread's harness and model, whose first message is BB's handoff line `Continue from @thread:<old>`, opens it, and unarchives the old thread so it leaves the list.

  ![](BOT-63/archived-continue-dark.png)

- No warning before restoring a worktree whose branch is gone. At teardown BB's git-worktree provider deletes the branch itself when it holds no unpushed work, and keeps it when it does, so a missing branch is the ordinary case. A one-line warning (tried in this PR) showed on every removed-worktree row on the dev instance, so it was taken out.
- A real failed restore ("Icon sprite cleanup", its repo folder moved after the worktree was removed): the restore call resolved, the thread settled in `error`, and the reason came as a `system/error` event ("Path is not a git repository: …"). That row now switches to Continue in a new thread.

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
| Worktree whose branch is gone, no commits on it | **Works.** This is the usual state: at teardown BB deletes an owned branch with no unpushed work. Restore re-creates it from base. |
| Worktree whose branch had a commit on it | **BB keeps the branch** at teardown ("Kept branch … because it has commits that are on no remote or tag"), so restore can use it. Work is lost only if someone deletes that branch by hand afterwards: then restore reports success, attaches a fresh `bb/onboarding-copy-pass-…` at `main`'s first commit, and commit `5bc70e6` does not come back. |
| Machine gone | **Not tested.** The dev instance has one machine. BB's guide says restore is refused. |
| Reading a dead thread's history | **Works.** `bb thread output <id>` returns its transcript. |

**Dhiyaan's idea** (open it under Personal and let it move itself) does not work: a thread whose workspace is gone can't run a turn, and no call gives it a new one.

**Shipped (Dhiyaan's call):** "Continue in a new thread", always in Personal, with the old thread unarchived so it leaves the list. The recommendation below was the starting point.

**Recommended fallback:** "Continue in a new thread". Spawn a fresh thread in the right project (a new worktree on the old branch if it still exists), with a first message that links the old thread (`@thread:<id>`). The agent reads the old transcript with `bb thread output`. The old thread stays as read-only history. This uses only `threads.spawn`, which exists today. In the dev run, the handoff agent's sandbox blocked its own call to the dev server, which is a dev-instance quirk; the same read from the CLI worked.
