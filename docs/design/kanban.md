# Kanban board for an agent's tasks (design)

Status: decisions settled by the user (per-agent fullscreen board with the list kept; accept by drag with confirm; six columns; no reordering in v1). No code yet. Mockup: see the companion artifact "Kanban board mockup".

## Recommendation in five lines

1. A **per-agent board**, opened fullscreen from the agent pane's Tasks section (List | Board toggle). The list stays: it is the narrow-pane view. An all-agents board is v2.
2. **Six columns**: Blocked, Ready, Running, Needs you, Reported, Done. Cancelled is a fold under Done plus a drop strip, not a column.
3. **Cards are compact**: id, title, state dot, kind, model, turns, cost, one chip for the reason (`after helm-126`, `asks`, `failed`). Click opens the existing task sheet.
4. **Three drags do real things**: Ready→Running (Start), Reported→Done (Accept, with confirm), any→cancel strip (Cancel). Everything else refuses and says why. No new protocol in v1; planning, editing and ordering stay with the agent.
5. **v1 is one new app file (`app/src/board.rs`) over the data and events the list already uses.** Reordering, an all-agents board, epics as swimlanes and dependency lines come later.

## What exists (so v1 can be small)

- `task.list` returns `TaskInfo { task, phase, waitingOn, dependents, thread }`; `task.changed` events already trigger a refetch (`app/src/state.rs`). The list, the sheet and the sidebar counts read this.
- `task.update` already accepts `status: done` (accept; archives the thread, keeps its worktree), `cancelled` and `pending` (reopen, only for a task that never started). `thread.start {taskId}` starts a ready task. The app uses only Start and Cancel today; Accept is available without protocol work.
- `app/src/fullscreen.rs` gives a fullscreen shell with Esc to close; `tasks::phase_color`, `ordered` and `id_chip` can be reused.

## 1. Where the board lives

**Per-agent, fullscreen, reached from the Tasks section; the list stays.**

- The agent pane is a narrow column (digest, threads, tasks). Five-plus columns do not fit, so the board is not embedded in it. The Tasks section header gets a `List | Board` toggle; Board (or the sidebar task counts, now clickable) opens the board in the fullscreen layer. Esc returns to the pane.
- Add, don't replace: the list is the right view for a narrow pane, for a handful of tasks, and as the fallback on an older helmd. Both read the same `TaskInfo` list, so keeping both costs a few hundred lines.
- A **board per agent**, not one global board: ids, `blockedBy` and `parent` are per agent, and the user's mental model is "what is Helm working on". An **all-agents board** (one swimlane per agent, same columns) is a v2 view on the same card widget; it is mostly layout. Putting it first would make the cards smaller and mix concerns before we know the single board works.
- No new sidebar entry in v1: the agent row already shows counts; they become the entry point.

## 2. Columns

| Column | Phases | Notes |
| --- | --- | --- |
| Blocked | `blocked` | Sorted by how close the blockers are (blocker already running first). |
| Ready | `ready` | Start lives here. |
| Running | `running` | Includes interrupted/paused threads. |
| Needs you | `needs_input`, `failed`, `stopped` | Everything that waits on the user or the agent to unstick. The chip says which: `asks` (amber), `failed` (red), `stopped`. |
| Reported | `reported` | The run settled; the agent should review. Own column because Accept is the one action only this column offers. |
| Done | `done` | Last 8, then "Show N more". Dimmed. `cancelled` tasks sit in a "Cancelled · n" fold at the foot of the column. |

This differs from `TASK_GROUPS` (which merges reported into "Needs attention") on purpose: on a board, flow left to right matters and Accept is a column-level move. The list keeps its groups.

- **Dependencies.** Each blocked card has a chip `after helm-126 ● running`: the dot is the blocker's phase colour, so you can see whether it is close. More than two blockers collapse to `after 3 tasks`. Selecting any card outlines its blockers and dependents (amber); this gives the "what does this unblock" answer without drawing lines. Lines between columns are v2 (they get noisy fast and need layout work in Rune).
- **Parent/child.** v1: a child shows a `↑ helm-120` chip; the parent is a normal card with a progress bar (`3/5 done`). A `Group: epic ▾` control filters to one epic's tasks. v2: swimlane per epic.
- **Cancelled.** Hidden by default behind the fold; shown dimmed with strike-through id and the outcome line. A cancelled blocker keeps its dependents blocked (per tasks.md), so a blocked card whose blocker is cancelled gets a red chip `after helm-9 ✕ cancelled`, the one case where a blocked card needs action from the agent.
- **Long Done.** Last 8 by `endedAt`, "Show N more" expands in place (to 30, then a scroll). Search/filter finds older ones.

## 3. Cards

Two densities, picked automatically per column (comfortable ≤ 12 cards, compact above) and togglable:

- **Comfortable** (3 lines): row 1: state dot, id, `↑ parent` chip, right-aligned age. Row 2: title (2 lines max). Row 3: kind, model (+thinking if set), turns, cost; the one reason chip.
- **Compact** (1 line): dot, id, title, one chip. Hover shows the full card in a popover.
- Per phase: running shows age and turns/cost; needs_input shows the question's first line and an `Answer` button (the existing needs-you link); failed shows the error line; reported shows `Review` (only if a review exists) and `Accept`; done shows outcome and cost; blocked shows the blocker chip and no cost.
- **Click** opens the existing task sheet (brief, outcome, dependencies, run stats, Start/Cancel/Accept). `O` or double-click opens the thread. Chips are their own targets: id chip → thread, blocker chip → that task's sheet, `Review` → the review view, `Answer` → the needs-you item.
- **Hover/selected quick actions** (top right): `▶ Start` (ready), `✕ Cancel` (not terminal), `✓ Accept` (reported). Always visible on the selected card, so the keyboard and mouse paths are the same.

## 4. Interactions

Rule: **a drag is allowed only when it equals an action the app can already perform or that is a single `task.update`**. The target column highlights while dragging a legal move; an illegal target shows a tooltip with the reason. No silent bounces.

| Move | Result | Protocol |
| --- | --- | --- |
| Ready → Running | Start the task (helmd may queue it when slots are full; the card lands in Running with a "queued" chip, `Thread.queuedSince`) | `thread.start {taskId}` (exists) |
| Reported → Done | Accept. Confirm popover: outcome line (prefilled, editable), and the note "does not merge; the worktree is kept" | `task.update {status: done, outcome}` (exists) |
| Any not-terminal → cancel strip | Cancel; confirm if the task is running (it stops the run) | `task.update {status: cancelled}` (exists) |
| Needs you → Running, Reported → Running | Not a drag: the agent resumes a thread with a message. Refused: "send it a message instead", plus an `Ask…` button that focuses the chat composer prefilled with the thread id | none |
| Blocked → Ready | Refused: "waits on helm-126". The user cannot override a dependency; removing one goes through the agent (or the sheet's v2 edit) | none in v1 |
| Running → anything | Refused (cancel strip aside) | none |
| Done/Cancelled → anywhere | Refused in v1. Reopen is `task.update {status: pending}` and only works for never-started tasks, so the board would offer it only on cancelled-before-start cards in v2 | exists, deferred |
| Reorder within a column | v1: none. Order is by task number (as today). v2 needs an optional `Task.order` and `task.update {order}` / `moveBefore` | new, optional field |

**Planning stays with the agent.** The board has an `Add task` text field at the head of Ready that sends "plan this: …" to the agent's chat (not `task.plan` directly), so briefs, kinds and dependencies are still written by the model. Editing the brief, dependencies and model stay in chat in v1; a later sheet-edit mode can call `task.update` (it already takes `title`, `brief`, `model`, `thinking`, `parent`, `addBlockedBy`, `removeBlockedBy`).

**Keyboard** (same family as the review's J/R):

- `J`/`K` or ↓/↑ next/previous card in the column; `H`/`L` or ←/→ previous/next column (keeps the row index where it can).
- `Enter` task sheet · `O` open thread · `S` start (ready) · `A` accept (reported) · `X` cancel (confirm) · `R` open review.
- `M` move mode: the card lifts, `H`/`L` pick the column, `Enter` commits through the same rules and confirmations as a drop, `Esc` aborts. This is the accessible path to everything a drag does.
- `/` filter · `D` toggle density · `1`–`6` jump to a column · `Esc` closes the board.

## 5. Live updates and scale

- **Updates**: reuse `task.changed`, `thread.state`, `thread.created` and `thread.archived`; today these refetch `task.list`. The board redraws from the new list; a card that changes column flashes for ~1 s. While a drag or move-mode is active, updates are held and applied on drop, so cards do not jump under the cursor. The age/cost on running cards ticks on the same refresh (no polling).
- **0 tasks**: one centred empty state: "No tasks yet. Ask Helm to plan some." with a `Plan with Helm` button focusing the composer. The six column headers are not drawn.
- **5 tasks**: columns with no cards render as a narrow rail (header + count), so five tasks do not look like a six-column desert. Clicking the rail expands it.
- **60+ tasks**: each column scrolls on its own, header sticky. Done is capped (8 + "show more"), Cancelled folded, density flips to compact in columns above 12, and `/` filters by id, title or parent. Blocked is the column that realistically gets long; it can group by blocker ("after helm-126 (4)") in v2.
- Rendering: Rune's lists are not virtualised, so cap to ~40 visible cards per column with a "Show N more" row. That covers realistic use without virtualising.

## 6. Phasing

**v1 (small, no protocol change)**
- `app/src/board.rs`: columns, cards, the two densities, chip reasons, selection outline for dependencies, Esc.
- List | Board toggle on the Tasks section; sidebar counts open the board in fullscreen.
- Click → sheet, `O` → thread; Start, Accept (new in the app) and Cancel from buttons, keyboard and the three legal drags (or buttons-only if drag is awkward in Rune; see decision on drag).
- Sample scenes for the board (SCENE_DEFS) with a 10-task and a 60-task fixture; `app:overflow` check.
- Tests: pure functions for column mapping, fold/cap and legal-move table (Rust unit tests). No daemon changes.

**v1.1**: M move mode, filter, epic filter, density toggle, "Add task → message the agent".

**v2**: all-agents board (swimlane per agent); epic swimlanes; dependency lines; `Task.order` and in-column reorder; sheet edit mode (title, brief, model, blockers via `task.update`); reopen from Done/Cancelled with the daemon allowing it for started tasks (needs a decision in tasks.md: today it is only for never-started tasks).

## Decisions (settled)

::decision{#placement}
Where does the board live?

```yaml [props]
type: choose
settled: agent-fullscreen-add
options:
  - key: agent-fullscreen-add
    label: Per-agent fullscreen board, list stays
    why: List | Board toggle on the Tasks section; the narrow pane keeps the list. All-agents board later.
    recommended: true
  - key: agent-replace
    label: Per-agent board replaces the Tasks list
    why: One view to maintain, but the board does not fit the narrow agent pane and the list is better for few tasks.
  - key: all-agents-first
    label: Start with an all-agents board (swimlane per agent)
    why: Best overview across agents, but small cards, more layout work, and the per-agent view is what is asked for.
```
::

::decision{#done-drag}
What does dragging a card to Done do?

```yaml [props]
type: choose
settled: accept-confirm
options:
  - key: accept-confirm
    label: Reported → Done accepts, with a confirm and an editable outcome
    why: "Uses task.update {status: done}, which exists. It does not merge; the confirm says so. Unblocks dependents."
    recommended: true
  - key: button-only
    label: Accept only by button/key, never by drag
    why: Safest, since accepting unblocks dependents and cannot be undone for started tasks. Costs the board its most natural gesture.
  - key: agent-only
    label: The user cannot accept; a drop sends the agent "please review and accept helm-N"
    why: Keeps "done means the agent verified/merged" strictly, at the price of a slower, indirect move.
```
::

::decision{#columns}
How many columns?

```yaml [props]
type: choose
settled: six
options:
  - key: six
    label: "Six: Blocked, Ready, Running, Needs you, Reported, Done"
    why: Reported is its own column, because Accept is the move only it offers. Cancelled is a fold under Done.
    recommended: true
  - key: five
    label: "Five: the existing list groups (Reported merged into Needs attention)"
    why: Matches the list and the digest exactly; but Accept then happens in a mixed column.
  - key: nine
    label: One column per phase (nine)
    why: Faithful to the model, too wide; most columns would be empty most of the time.
```
::

::decision{#reorder}
Should the user be able to reorder cards within a column in v1?

```yaml [props]
type: choose
settled: no
options:
  - key: no
    label: No; order by task number, the agent decides what to start
    why: No protocol change. "Planning through the agent" stays true. Ship v1 without it.
    recommended: true
  - key: yes
    label: Yes; add Task.order and task.update {order}
    why: The user can prioritise Ready directly, but the agent and user would both write order, which needs conflict rules, and the Task schema changes.
```
::

## Risks and open points

- Drag and drop in Rune: not checked that Rune supports drag gestures. If not, v1 ships with buttons and keys (every legal drag has one) and drag follows; the design does not depend on it.
- Accept does not merge. If the agent's AGENTS.md says it merges before done, a user accept may skip that. The confirm text and a "branch ahead N" chip on reported cards make it visible; the agent also sees the user's `task.changed`.
- Reopen semantics (tasks.md) are narrower than a board suggests; the board refuses and says so rather than widening the daemon.
