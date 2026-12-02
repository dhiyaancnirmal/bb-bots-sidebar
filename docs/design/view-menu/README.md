# Sidebar View menu: frames

Synthetic data only (a dev instance seeded by `spikes/view-menu/seed.sh`, scripted ACP agent, 1440x900, one frame per theme). Shot with `spikes/view-menu/run.sh`.

| Frame | Shows |
| --- | --- |
| `before-agent-default-{dark,light}` | main before this change: "New bot" row at the top, no View menu, and "Barth…" truncated while its role chip "C…" is still visible |
| `agent-*` | Group by Agent (default): View button, Needs you strip (only because one conversation failed), Bots with a + in its header, Chats with a + in its header, no New bot row |
| `project-*` | Group by Project: bots and chats together under each project, no Bots/Chats labels, a bot under every project it works in with only that project's count, Pinned and Needs you strips on top |
| `project-group-hover-*` | A group header on hover: collapse chevron and the 22px + that starts a chat in that project |
| `project-hidden-shown-*` | Show > Hidden groups on: groups hidden in BB (`scratch-notes`) appear dimmed under "Hidden in BB" |
| `machine-*` | Group by Machine (one machine in the seed) |
| `status-*` | Group by Status: Pinned, Needs you, Working (empty, not drawn), Idle; flat rows with the bot avatar (superseded by `../status-rows/`: bot conversations are full bot rows, chats lead with a project tile) |
| `none-*` | No grouping: one list, newest first, bot avatars (superseded by `../status-rows/`) |
| `menu-open-*` | The View menu: Group by, Sort by, Show toggles |
| `reorder-1-before-*` | Recent activity order before a conversation finishes |
| `reorder-2-held-*` | The same conversation finished while the pointer is over the list: its time and count update, the row stays put |
| `reorder-3-applied-*` | After the pointer leaves: the row moved to the top |
| `chip-branch-light` | Measured on this branch (`steps/chip.js`): no row has a truncated name beside a visible role chip. Bartholomew's name is cut by the time column only after the chip has already hidden |

Not shown: a conversation waiting for input (the dev instance's ACP provider cancels permission requests, so only the failed state is framed; waiting is covered by unit tests), and Group by Machine with more than one machine.
