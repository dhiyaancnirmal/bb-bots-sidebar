# Bots under projects: three sidebar layouts

Design only. Nothing here changes the production sidebar, the data model or any stored data. The three layouts are a throwaway prototype in [`spikes/BOT-IA/`](../../spikes/BOT-IA/), drawn on a dev instance with invented bots, projects and machines. Dhiyaan picks one; the pick becomes an implementation ticket.

**The problem.** In BB, projects are native. Today's Bots sidebar is bot-first (Bots, then Chats): a project never shows which bots work in it, a bot never sits under a project, and chats show no project (audit section 4). Dhiyaan: "in BB there are natively projects, but the sidebar currently does not show the bots visually under any project."

**The bar.** yoji.sh's Agents view (who needs you, what each agent is doing, "In flight", keyboard first) for what the list should answer, and OpenBot's desktop app for how it looks: the same `--ob-*` tokens, 46px Bloub avatars, felt status badges, 30px thread rows. All three options reuse today's CSS; none adds a token.

## What the three options share

The rules below hold in all three, so the comparison is about structure and not about data.

- **Bots stay identities across projects.** A bot has one set of avatar, role, SOUL and memory and many project seats (owner or member). Nothing in the data contract changes: membership, ownership and the personal workspace already exist (`bot_project_owners`, `linkedProjectIds`). The prototype only reads them.
- **A project has at most one owner and many members.** The owner is listed first. Seats with no conversations yet show "No conversations yet" (Ember in api-gateway, Juno in mobile-app).
- **Personal (no project) is a first-class place.** It holds a bot's own personal-workspace conversations (Lyra's "Weekly changelog draft", all of Ember's) and plain chats with no project. A bot with no project at all (Ember) appears only there.
- **BB's native features stay.** Pinned threads keep a Pinned section at the top. A group hidden with BB's "Hide from list" (`sidebar.hiddenGroups`, here `scratch-notes`) lives under More. Project order follows the list the user already set. The prototype does not read these settings (the plugin reads none of them today, audit section 4); a build would.
- **Rows keep their meaning.** Status glyphs, the felt badge on the avatar, nested child conversations, times, and the 30px thread row are unchanged.
- **Keyboard first.** `j`/`k` or the arrow keys move between rows, `←`/`→` fold and unfold, `Enter` opens. The frames named `waiting-keyboard` show focus on the waiting item reached with the keyboard only. Option B adds `P` for its project lens.

## The data behind every frame

Six bots, four visible projects and one hidden project, invented for this page.

| Project | Machine | Owner | Members | Notes |
|---|---|---|---|---|
| storefront | studio-mac | Orion | Orion, Juno | Orion waits on a question; Juno has an unread result |
| api-gateway | build-box | Lyra | Lyra, Ember | Lyra is mid-release; an unassigned chat failed |
| docs-site | studio-mac | Mira | Mira, **Orion** | Orion is a member here and the owner of storefront: the two-project bot |
| mobile-app | build-box | Atlas | Atlas, Juno | Atlas has a failed run |
| scratch-notes (hidden) | studio-mac | none | none | Only under More |

Unassigned chats exist in storefront, api-gateway and docs-site, and in Personal. Lyra and Ember also have personal conversations. "Redesign the cart drawer" and "Cut release 2.14" are pinned. Orion's two-project case is the one to watch in each option.

## Today, for comparison

| | Dark | Light |
|---|---|---|
| Today's sidebar on the dev instance, with its two seeded bots (the plugin on `main`, not this prototype). Bots first, then Chats; no project anywhere. | ![dark](ia-options/00-today-default-dark.png) | ![light](ia-options/00-today-default-light.png) |

## Option A: Projects first

*Axis: place.* The sidebar is BB's project tree with the bots drawn inside it. A bot that works in two projects appears under both, and each appearance shows only that project's conversations and that project's status badge (so the badge is per project, not the bot's total).

| Frame | Dark | Light |
|---|---|---|
| **Default.** Pinned on top, then one group per project (name and machine). Inside each group the bots with a seat there, then the project's unassigned chats under "Chats". Orion is listed under storefront and under docs-site; the link chip with `2` says he works in two projects. The open chat ("Why is the hero image so heavy?") is highlighted in its project. | ![dark](ia-options/a-projects-first-1-default-dark.png) | ![light](ia-options/a-projects-first-1-default-light.png) |
| **A bot expanded.** Orion under storefront: only storefront's conversations, with "Redesign the cart drawer" opened to its two children. His docs-site row below is untouched and keeps its own conversation. | ![dark](ia-options/a-projects-first-2-bot-expanded-dark.png) | ![light](ia-options/a-projects-first-2-bot-expanded-light.png) |
| **Hover.** Lyra's row shows the two inline actions: `+` starts a conversation for Lyra in api-gateway, and the chevron folds her list. The time gives way to them. | ![dark](ia-options/a-projects-first-3-hover-dark.png) | ![light](ia-options/a-projects-first-3-hover-light.png) |
| **A waiting state, by keyboard.** `j` from the top lands on Orion's row: amber badge on the avatar and amber state line ("Which breakpoint should…"). Focus ring only, no hover. | ![dark](ia-options/a-projects-first-4-waiting-keyboard-dark.png) | ![light](ia-options/a-projects-first-4-waiting-keyboard-light.png) |
| **Personal and More.** Scrolled to the bottom: Personal holds Lyra's and Ember's own conversations and the no-project chats; More (1 hidden) opens the hidden `scratch-notes` group, dimmed. Ember's personal row and Lyra's are expanded. | ![dark](ia-options/a-projects-first-5-personal-and-hidden-dark.png) | ![light](ia-options/a-projects-first-5-personal-and-hidden-light.png) |

**Tradeoff.** A answers Dhiyaan's complaint head on: open the sidebar and every project lists the bots working in it and the chats nobody owns, and it is the same model BB's own by-project list uses, so Pinned, More and project order carry over unchanged and a build could later follow `sidebar.organizationMode`. Personal gets an honest home instead of being a leftover. The price is that identity moves from the foreground to the background: avatars drop to 34px, a bot's total workload is split across its appearances (Orion's waiting question and his docs-site chat are in different groups, and nothing sums them), and a bot in several projects costs a row in each. The list grows with projects times bots, and a seat with no conversations yet ("Ember: No conversations yet") adds a row that carries no information. Attention is not surfaced: a waiting bot in a collapsed project shows only a dot on the group header.

## Option B: Bots first, with a project lens

*Axis: identity.* Today's list, kept: OpenBot's 46px bot rows on top, chats below. Every bot row and chat carries its project as a label, and one lens control narrows the whole list to a project or to Personal. A bot's badge and state line are the aggregate over everything it does in the lens, so with the lens on All projects Orion's waiting question counts for him in total.

| Frame | Dark | Light |
|---|---|---|
| **Default.** The lens control on top ("All projects", hint `P`), Pinned, then today's OpenBot bot rows with a third line: the project label, `+N` for more, and the time. Chats below, each with its project. | ![dark](ia-options/b-bots-first-1-default-dark.png) | ![light](ia-options/b-bots-first-1-default-light.png) |
| **A bot expanded.** Orion's conversations grouped under `storefront` and `docs-site` sub-labels, because he works in both. A bot in one project gets no sub-label. | ![dark](ia-options/b-bots-first-2-bot-expanded-dark.png) | ![light](ia-options/b-bots-first-2-bot-expanded-light.png) |
| **Hover.** Mira's row highlights and shows the fold chevron. | ![dark](ia-options/b-bots-first-3-hover-dark.png) | ![light](ia-options/b-bots-first-3-hover-light.png) |
| **A waiting state, by keyboard.** Focus on Orion's row, amber badge and state line. The project label says `storefront +1`, so the waiting work is not obviously in storefront until the row is opened. | ![dark](ia-options/b-bots-first-4-waiting-keyboard-dark.png) | ![light](ia-options/b-bots-first-4-waiting-keyboard-light.png) |
| **Lens open (`P`).** Projects with machine and a status dot, Personal, and Hidden at the bottom. The dots show where something waits (amber) or failed (red). | ![dark](ia-options/b-bots-first-5-project-lens-open-dark.png) | ![light](ia-options/b-bots-first-5-project-lens-open-light.png) |
| **Lens set to docs-site.** The whole list narrows: Mira, Orion (docs-site conversations only, so no waiting badge), and docs-site's chat. | ![dark](ia-options/b-bots-first-6-lens-docs-site-dark.png) | ![light](ia-options/b-bots-first-6-lens-docs-site-light.png) |

**Tradeoff.** B is the smallest step from today and keeps the premise the plugin was built on: bots are the product, projects are context. It keeps OpenBot's identity rows, adds the project label Dhiyaan says is missing, and the lens gives a by-project view on demand with a keyboard shortcut. But bots are still not "under" a project until the user picks one, which is the literal thing asked for, so B answers the complaint with a filter instead of a structure. The third line makes rows 76px, so six bots take about 480px, and at the default 270px sidebar a bot row shows only its first project plus `+N`, and in the Chats rows the project label truncates ("api-gate…") and squeezes the title. The aggregate badge hides which project holds the waiting work until the row is opened. The lens also adds a mode: what the list shows depends on a setting the user may have forgotten.

## Option C: Attention first

*Axis: state.* The top of the sidebar answers "who needs me, what is running" across every project, in the manner of Yoji's Agents view: a tinted "Needs you" panel and an "In flight" list, each row a bot, a conversation, the reason and the project. Projects follow as a compact index with the bots nested. Inside a project a bot's badge covers that project only; the strip rows are the cross-project view of the same conversations.

| Frame | Dark | Light |
|---|---|---|
| **Default.** "Needs you" (waiting first, then failed) and "In flight" (working) on top, each row naming the bot and project. Pinned, then Projects as a quiet index. Only storefront is open; the others show a count of what needs you. | ![dark](ia-options/c-attention-first-1-default-dark.png) | ![light](ia-options/c-attention-first-1-default-light.png) |
| **A bot expanded.** Orion under storefront with his conversations, in a dense 36px row with a 28px face. | ![dark](ia-options/c-attention-first-2-bot-expanded-dark.png) | ![light](ia-options/c-attention-first-2-bot-expanded-light.png) |
| **Hover.** The first Needs-you row; its time gives way to the `Enter` hint. | ![dark](ia-options/c-attention-first-3-hover-dark.png) | ![light](ia-options/c-attention-first-3-hover-light.png) |
| **A waiting state, by keyboard.** `j` from the top reaches the same row; focus ring plus the `Enter` hint. | ![dark](ia-options/c-attention-first-4-waiting-keyboard-dark.png) | ![light](ia-options/c-attention-first-4-waiting-keyboard-light.png) |
| **Every project open.** Orion and Juno appear in two projects each, Ember and Lyra in Personal, and More lists `scratch-notes`. | ![dark](ia-options/c-attention-first-5-all-projects-open-dark.png) | ![light](ia-options/c-attention-first-5-all-projects-open-light.png) |

**Tradeoff.** C is the only option that treats "which agent needs me" as the first question, and it makes the answer one glance and one key press (`j`, `Enter`) away, however many projects there are. It also solves the two-project case best: Orion's single waiting question appears once at the top with its project, and his two project rows stay quiet. The cost is that the top ~450px of the sidebar belongs to the strip whether or not anything is waiting, which pushes the project index below the fold; the strip repeats conversations that also sit in the tree and in Pinned (one thread, up to three places); and the rows are dense (36px, 28px faces), which moves away from OpenBot's identity-first look. When nothing needs you the panel must collapse to nothing, which the prototype does not do.

## Side by side

| | A: Projects first | B: Bots first + lens | C: Attention first |
|---|---|---|---|
| Axis | Place | Identity | State |
| Bots visibly under a project | Yes, always | Only with the lens set | Yes, in the index |
| Two-project bot | Listed in both, per-project badge | One row, `+1` label, aggregate badge | One strip row, listed in both below |
| Who needs me | Dots on group headers | Badge on the bot row | Top panel, any project |
| Personal | Its own group | A lens entry and a label | Its own group |
| Pinned and hidden | Same as BB | Pinned on top; hidden in the lens | Pinned under the strip; More |
| Bot row | 48px, 34px face | 76px, 46px face | 36px, 28px face |
| Change from today | Large (replaces Bots and Chats) | Small (adds labels and one control) | Large (adds a panel, replaces both) |
| Keyboard | `j`/`k`, `←`/`→`, `Enter` | the same plus `P` | the same; the panel is first in tab order |

## Recommendation

Build A, and add C's two strips to the top of it only while something is waiting or running. A is the only structure that changes what Dhiyaan sees (bots and chats under their project, personal in its own place) and it reuses BB's own model, so Pinned, More and ordering follow BB instead of being reinvented. C's strip is the part of Yoji worth copying and it works over A unchanged because it reads the same threads. It should disappear when empty, so the sidebar is plain A on a quiet day. B is the fallback if a smaller change is wanted first: its labels and lens can ship without restructuring, but it leaves the stated complaint partly open.

Decisions for Dhiyaan, whichever option is picked:

1. **Badge scope.** Per project (A, C) or the bot's total (B)? The prototype uses per project inside a project and total in B.
2. **Bot sections.** Today's named sections of bots ("Main" and custom) have no place in A or C, because projects take their job. Retire them, or keep them as an optional grouping inside Personal?
3. **Empty seats.** Show a bot with a seat and no conversations in the project ("No conversations yet"), or only after its first conversation?
4. **Naming.** "Personal" with the muted "no project", or another word?

## What is not proven

- **Synthetic and static.** Every row comes from `data.ts`. Clicking a row only moves the highlight. No real thread, binding, ownership, pinned or hidden setting is read, and nothing is written. The prototype does not follow `sidebar.organizationMode`, `sidebar.hiddenGroups` or pinned state; a build must.
- **One width.** All frames are 1440x900 with BB's default 270px sidebar. The 200px and phone widths, the resizable sidebar, and BB's compact layout were not drawn.
- **No drag, no menus, no sections.** Row context menus, drag to reorder or assign, completion, auto-archive and the "N completed" toggle from the UX contract are not drawn in any option.
- **No motion review.** The fold animation is OpenBot's existing one; reduced motion and slow-motion playback were not inspected.
- **Counts.** The mock has 6 bots and 4 projects. Twenty projects or fifty bots would stress A and C most.
- **Contrast.** Looked at in the frames, not measured. The amber and red state lines on the tinted panel in C are the pair to measure first.
- **The "No bot" chip** at the top right of every frame belongs to the main plugin's thread header (the prototype runs beside it so its avatars load); it is not part of any option.

## Run it

Everything runs on a BOT-2 dev instance and never on the live server.

```sh
export BOT2_ROOT=/dev/shm/$USER/BOT-IA BOT2_PORT=47451
spikes/BOT-2/dev.sh up
spikes/BOT-2/dev.sh install .                          # the main plugin: it serves the avatar images
spikes/BOT-2/seed.sh
ln -s ../../../node_modules spikes/BOT-IA/bb-plugin-botia/node_modules
spikes/BOT-IA/rebuild.sh                               # build and install the prototype
$BOT2_ROOT/bin/tbb settings ui set sidebar.threadListProvider botia/ia
```

Flip the options with the pill at the bottom of the page (`1`, `2`, `3`, or `←`/`→` outside the list); the choice is kept in `?v=`. Frames: `spikes/BOT-IA/frames.sh <1|2|3> <dark|light> <outdir>` and `spikes/BOT-IA/baseline.sh <dark|light> <outdir>`. The headless browser needs `runtime/chrome` linked in the browser-automation plugin's host data; a run is capped at 120 s, hence one option and one theme per run.
