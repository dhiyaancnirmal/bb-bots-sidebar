# Worker board: old merged PRs, hand-archived workers and a lost Done message

Three small fixes in the worker board (`lib/worker-board.ts`, `lib/worker-board-server.ts`). None blocks the board; all three are small.

1. **Old merged PR closes new work.** The "merged before the worker started" guard (`combineNamedPullRequests`) covers only PRs named in a title. The environment's own PR has no such guard, so a thread reused for a new task in a worktree whose branch already merged goes straight to Done: the task closes and the thread is archived. Apply the same guard to the environment PR (compare its merge time with the thread's creation or the task's attach time).
2. **Rows that never close.** A row whose worker was archived by hand keeps `closed_at` null, because the sweep skips threads that are gone before it writes. Its closed task is then re-read every sweep (`getTask` plus `listTaskThreads`), forever. Delete rows the sweep did not touch (`closed_at IS NULL AND swept_at < now`). Also: a closed row already reported is skipped for good, so a reopened task's worker never returns to the board.
3. **Lost Done message.** If the send to the lead fails on the sweep that closes a row, the task is done and the worker archived, so the next sweep never plans the row and the lead is never told. Retry closed, un-notified rows from the stored row.

Done when: a unit test covers each case, `npm test`, typecheck and build pass, and the migration list is unchanged or only appended.

## How to run this task

- Work in this worktree, on its current branch. Commit your work there when you are done.
- Do not push, do not open a pull request, and do not use `bb tasks`: this task is not tracked there.
- Do not message or spawn other threads.
- Finish with a short summary of what you changed and how you verified it.
