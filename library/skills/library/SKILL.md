---
name: library
description: Use Library to find the files agents wrote to thread storage on any enrolled machine, and to open or save them.
---

# Library

The runtime plugin ID is `library`. It adds a Library page (nav panel) that lists the files agents wrote
to their threads' storage, on every enrolled machine, grouped by bot (when the Bots Sidebar plugin says
who owns a thread), project and thread.

- Open the page from the navigation rail. It never moves, renames or deletes a file: it opens one in
  BB's own preview, jumps to the thread that made it, copies its path on the machine, or saves a copy.
- Files whose names start with a dot (agent notes, tool caches) are left out.
- A machine that is offline keeps its last known files and shows a note.
- The setting **Bots plugin id** (default `bots-sidebar`) names the plugin whose `bots_list` answer
  groups threads by bot. Clear it to group by project only.
- Nothing is stored outside the plugin's own SQLite index, which only caches file names, sizes and dates.
