# Bot editor: one select style

The Edit bot dialog mixes two kinds of picker. The Machine picker uses the shared select (`components/ui/select.tsx`, as in `components/machine-select.tsx`). Four others are native `<select>` elements, with different borders and open states:

- Section (`components/bot-editor.tsx`, Bot tab): Main, each section, then "Create New…", which opens the new-section name field.
- Context document (`components/bot-editor.tsx`, Context tab): SOUL.md, MEMORY.md and settings.json.
- Project workspace (`components/launch-preset-editor.tsx`, Bot tab): Project checkout or Fresh worktree.
- Each linked project's role (`components/bot-projects-panel.tsx`, Projects tab): Member or Owner. Owner is disabled and reads "Owner (<other bot>)" when another bot owns the project.

Replace all four with the shared select, so the editor has one picker style. Keep their accessible names ("Section", "Context document", "Project workspace", "<project name> role"), their options and labels, and what each choice does, including what Save sends. Choosing "Create New…" must leave the keyboard focus in the new-section name field.

Done when: no native select is left in the editor, tests cover each picker, and `npm test`, typecheck and build pass.

## How to run this task

- Work in this worktree, on its current branch. Commit your work there when you are done.
- Do not push, do not open a pull request, and do not use `bb tasks`: this task is not tracked there.
- Do not message or spawn other threads.
- Finish with a short summary of what you changed and how you verified it.
