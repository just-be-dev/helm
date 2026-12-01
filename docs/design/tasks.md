# Tasks: thread ids become tasks with dependencies (design)

Status: proposal, no code. The user's words: "Helm already has IDs for threads. Those IDs should
actually be tasks. When we're planning out a large project, it can outline the tasks that need to
be done. Some tasks can depend on others. When a task is done that blocked other tasks, the other
tasks will be available for the captain to pick up. I should be able to see tasks which haven't
started yet."

**Recommendation.** A **task** is a unit of crew work that helmd stores, and its id is the id
threads have today (`helm-34`). A task has at most one thread, under the same id, and the id
never changes: a retry is a new **attempt** of the same task (a fresh session in a new worktree
that starts from the previous attempt's branch), not a new id. Tasks are per captain. A task's dependencies are other tasks
of the same captain, and only **done** unblocks them. The captain, not the crew, marks a task
done, after accepting (and merging, if its rules say so) the work. The captain gets three new
tools (`task_plan`, `task_update`, `task_list`), and `crew_start` gains `taskId`. helmd never
starts work by itself in the MVP. The digest's `inProgress` is derived from active tasks. The
app's captain view gets a Tasks section (ready / blocked by what / running / done), and the CLI
gets `helm tasks`. Every existing thread becomes a task at the next helmd start, under the same
id, so the tools, CLI, digests and app links keep working.

Paths below are relative to the repo.

## What exists today

- **Ids.** `store.allocateThreadId` (`src/store/store.ts:217-227`) returns `<captainId>-<n>`, with
  n one more than the highest integer suffix among the captain's threads. The captain's own
  thread is `<captainId>-captain`. Threads are never deleted (`docs/DESIGN.md:145-146`), so ids
  are never reused.
- **Persistence.** One file per thread, `captains/<slug>/threads/<id>.json`
  (`src/store/paths.ts:145,151`). `Store` loads them all into memory at start
  (`store.ts:101-105`) and writes them with `writeJsonAtomic` (`store.ts:235-238`).
- **`Thread`** (`src/protocol/model.ts:159-209`) already holds a task's fields: `name`, `task` (the
  brief), `kind`, `worktree`, and `state` (`idle | running | needs_input | interrupted | error |
  stopped | archived`, `model.ts:62-83`).
- **Start.** `thread.start` (`src/daemon/supervisor/handlers.ts:714-860`) checks `maxCrew`
  (non-archived crew threads, default 12, `src/protocol/config.ts:324`), allocates the id,
  creates the worktree `helm/<captain>/<slug>` and sends the brief. `crew_start`
  (`src/extension/captain/tools.ts:68-130`) is a thin wrapper around it. `crew_archive`
  (`tools.ts:234`, `handlers.ts:903`) is how a captain says "finished" today.
- **Reports.** When a crew run settles, `supervisor.addReport` (`src/daemon/supervisor/supervisor.ts:1693`)
  queues a `ReportItem` (`messages.ts:93`). It wakes an idle captain, or is batched into its next
  run, subject to a wake-up limit per hour (`reportsCanWake`, `supervisor.ts:676`).
- **Digest.** `Digest { headline, needsYou, inProgress, done, deployments }` (`model.ts:356`). Its
  items carry an optional `threadId` (`model.ts:214`). The captain writes all of it with
  `digest_set`, except `deployments`, which helmd owns. The system prompt asks for "one line per
  active piece of work, with its thread id" (`src/extension/captain/prompt.ts:70-77`). The app
  shows it in `captain_pane` (`app/src/view.rs:1478`, "In progress" at `:1537`), above a flat
  "Threads" list built from `captain.get`'s `crewThreads` (`app/src/protocol.rs:425`).
- **Resumes happen by hand.** helm-24 ("Highlights + comments") broke during a restart, so the
  captain started helm-27 "(resume)", with a brief that explains which branch to start from. To
  Helm these are two unrelated threads.
- **`todo`** is not Helm's. It comes from a Pi package the user installed, which Helm loads in every child.
  Helm only knows it as an activity label ("updating its task list",
  `src/daemon/supervisor/activity.ts:142`).

## 1. Model

```ts
interface Task {
  id: string;               // "helm-34": same space as crew thread ids
  captainId: string;
  title: string;            // short, human (today's Thread.name)
  brief: string;            // the full text a run gets (today's Thread.task)
  status: "pending" | "active" | "done" | "cancelled";
  blockedBy: string[];      // task ids of the same captain
  parent?: string;          // grouping: a task with children (an "epic"); display only in the MVP
  kind?: CrewKind; model?: ModelRef; thinking?: ThinkingLevel;   // hints for the run
  attempts: Attempt[];      // oldest first; empty until started. The last one is current.
  outcome?: string;         // one line, set on done/cancelled
  createdBy: "captain" | "user" | "migration";
  createdAt: string; updatedAt: string; startedAt?: string; endedAt?: string;
}
interface Attempt {
  n: number;                // 1, 2, …: shown as "attempt 2", never part of an id
  worktree?: WorktreeInfo;  // this attempt's worktree and branch
  sessionFile: string;      // this attempt's Pi session
  startedAt: string; endedAt?: string;
  endState?: ThreadState;   // how it ended: error, interrupted, stopped, …
}
```

The crew thread `helm-34` is the task's live execution: its `worktree` and `sessionFile` are the
current attempt's. The id stays the same across attempts, so `Thread` needs no `taskId`. A crew
thread's id *is* its task id.

Helm stores only four statuses. What the user sees is a **phase** that helmd derives from the
dependencies and from the state of the task's thread, so the two never disagree:

| Stored | Phase | When |
| --- | --- | --- |
| `pending` | `blocked` | Some `blockedBy` task is not `done`. |
| `pending` | `ready` | Every `blockedBy` task is `done`, or there are none. |
| `active` | `running`, `needs_input`, `stopped` | From the thread (`interrupted` counts as running). |
| `active` | `reported` | The thread is `idle` after a report, so the captain should review it. |
| `active` | `failed` | The thread is `error`. The captain retries it or cancels the task. |
| `done` / `cancelled` | the same | Terminal, until the task is reopened. |

```mermaid
stateDiagram-v2
  [*] --> pending: task_plan / user adds
  state pending {
    blocked --> ready: last blocker done
    ready --> blocked: blocker added or reopened
  }
  pending --> active: crew_start taskId (thread helm-34, attempt 1)
  state active {
    running --> reported: run settles
    running --> needs_input: ask_captain
    running --> failed: error
    needs_input --> running: crew_send
    reported --> running: crew_send
    failed --> running: crew_send, or retry (attempt 2, new worktree)
  }
  active --> done: task_update done / crew_archive
  pending --> cancelled: task_update cancelled
  active --> cancelled: task_update cancelled (stops the run)
  done --> pending: reopen
  cancelled --> pending: reopen
```

**Decisions.**

- **One id per task, retries are attempts.** A task has one thread with the same id, so
  `crew_send helm-34` works as it does now. A retry (`crew_start { taskId, retry: true }`) keeps
  the id and adds an attempt. helmd stops the old Pi child if one is left, keeps the old worktree
  untouched, and creates a new worktree on branch `helm/<captain>/<slug>-2`. That branch starts
  from the last commit of the previous attempt's branch (or `baseBranch` with `fromScratch:
  true`). The attempt gets a fresh session (`sessions/helm-34.attempt-2.jsonl`; the file name is
  internal, and the old session file stays readable). Its first message is the task brief plus a
  `[helm]` note: which attempt this is, how the previous one ended, its branch, and the path of
  its old worktree, so it can salvage uncommitted changes. `worktree: "continue"` reuses the
  current worktree instead, for when only the session broke and the checkout is fine. This covers
  the helm-24 → helm-27 case without a new id or a hand-written resume brief. We rejected two
  alternatives. Fractional run ids (`helm-34.2`) add a second kind of id that every parser and
  chip has to know. A new task that supersedes the old one spends a new id on the same piece of
  work.
- **Captains do not share tasks.** A task belongs to one captain, and its `blockedBy` ids must be
  that captain's. Ids are globally unique anyway (prefixed by the captain), so cross-captain
  dependencies can come later without migration.
- **"Done" means the captain accepted the work.** A run that ends only makes the task `reported`.
  It does not unblock dependents. The captain marks the task done (after verifying, and merging
  when its AGENTS.md says so) with `task_update` or `crew_archive`. A crew run settling is too
  weak a signal: it also settles after a partial report, after a question in prose, or when
  tests fail. A dependent that starts from an unmerged or unaccepted branch builds on sand.
  Only `done` unblocks. A `cancelled` blocker keeps its dependents blocked, and helmd tells the
  captain to re-plan.
- **Ids.** `allocateTaskId` = the highest integer suffix over the captain's tasks *and* crew
  threads, plus one. Attempts never allocate an id. Ids keep their current shape
  (`<captain>-<n>`), so `THREAD_ID` in `src/daemon/work/summarize.ts:197`, mention parsing and the
  app's chips need no change. Tasks are never deleted (cancel instead).

## 2. Migration and storage

- **Where.** `captains/<slug>/tasks/<id>.json`, one file per task, written with `writeJsonAtomic`
  and loaded into memory at start, like `threads/`. `task_plan` validates the whole plan first
  (ids, cycles, limits), then writes the files. If helmd crashes in the middle, the plan is
  partial but every file in it is valid. The tool result lists what was created.
- **Backfill.** On every start, `Store.load` makes sure each crew thread has a task (idempotent):
  `id = thread.id`, `title = name`, `brief = task`, `kind`, one attempt from the
  thread's `worktree` and `sessionFile`, `createdBy: "migration"`. A non-archived thread becomes `active`. An archived one
  becomes `done` with `endedAt = archivedAt`. Today's archive does not say whether work was
  finished or abandoned, so treating it as done is the safe reading. helm-24 and helm-27
  stay two tasks.
- **Compatibility.** Thread ids, files and session paths do not change. Every crew_* tool and
  `thread.*` method takes the same ids. A `crew_start` without `taskId` creates an `active`
  task on the fly, so a captain that never plans still gets a task per thread. `DigestItem.threadId`
  and the app's thread chips work as before, because the thread's id is the task id. An older
  helmd ignores `tasks/`, so a downgrade is safe (a thread on its second attempt then simply
  shows the current attempt's worktree and session). Protocol changes are additive
  (new methods, optional fields), so there is no `PROTOCOL_VERSION` bump.

## 3. Captain tools and wake-ups

| Tool → method | Does |
| --- | --- |
| `task_plan` → `task.plan` | Creates many tasks in one call: `[{ key?, title, brief, kind?, blockedBy?: (id or key)[], parent? }]`. `key` lets tasks in the same plan refer to each other before they have ids. Rejects unknown ids, other captains' ids, self-dependencies and cycles (a DFS over existing tasks plus the new edges). Returns the ids, and which tasks are ready. |
| `task_update` → `task.update` | Edits title, brief, hints, `parent`, `addBlockedBy` / `removeBlockedBy` (cycle-checked), or sets `status` (`done`, `cancelled`, `pending` to reopen) with an `outcome`. `done` archives the task's thread (its worktrees are kept). `cancelled` stops it. Returns the tasks this made ready. |
| `task_list` → `task.list` | The captain's tasks grouped by phase, with blockers, attempts and branches. Done and cancelled tasks only with `includeDone`. |
| `crew_start { taskId }` → `thread.start { taskId }` | Starts the task's thread (attempt 1). Its brief is the task brief plus a helmd-written "Depends on" section that lists each blocker's title, branch, merged or not, and report file. Refuses to start a blocked task unless `force` is set. `retry: true` starts the next attempt under the same id (new worktree from the last branch; `worktree: "continue"` or `fromScratch: true` to change that). Without `taskId` it creates a task on the fly, as above. |
| `crew_archive` | Unchanged for the caller. It now also sets the task done, or cancelled with `outcome: "cancelled"`. |

**"Available for the captain to pick up".** helmd recomputes readiness on every change to a
task's status or dependencies.

- If the captain made the change itself (`task_update done`), the tool result already says
  "Now ready: helm-41 Add OAuth callback, helm-42 Store tokens". No wake-up is needed.
- If the change came from elsewhere (the user in the app or CLI; later another captain or
  auto-start), helmd queues a report item of a new kind `tasks` through `addReport`. It batches with crew
  reports and obeys the hourly wake limit: `[helm] Tasks now ready: helm-41 "Add OAuth
  callback", helm-42 "Store tokens". Start them with crew_start taskId when you choose.`
- Every crew report for a task gets one more line: `Task helm-34 is reported. 2 tasks wait on it
  (helm-41, helm-42). Mark it done with task_update once you accept the work.` This line keeps
  a captain from forgetting to close tasks, which would leave the whole plan stuck.

**Auto-start: not in the MVP.** The captain chooses what to start. Later, a per-captain setting
`tasks.autoStart: "off" | "ready"` with `tasks.maxActive` (default 3) would let helmd start ready
tasks that have a `kind` hint, oldest first, as active tasks finish. Existing limits still apply:
`maxCrewPerCaptain` counts live threads, and `maxRunningThreads` queues turns. The captain hears
`[helm] Auto-started helm-41, helm-42`. Pending tasks never count toward `maxCrew`.

**Prompt.** A new section, "Plan work as tasks", goes after "You coordinate" in
`src/extension/captain/prompt.ts`. Draft:

> Every crew thread runs a task, and its id is the task id. For work that has more than one
> piece, plan it first with task_plan: one task per piece a single thread can finish, each
> with a complete brief, and `blockedBy` where one piece needs another's result. The user sees
> your tasks, including the ones not started yet, so the plan is how they follow a large
> project. Start ready tasks with crew_start taskId. When a run reports, review the work. Once
> you accept it (and merge it, if your rules say so), mark the task done with task_update.
> Only done tasks unblock others. Cancel tasks that are no longer needed instead of leaving
> them. Keep goals and decisions in NOTES.md, and keep the list of work in tasks, not in NOTES.md
> or a todo list.

The digest section loses `inProgress` (see §5). The NOTES.md template's "Plan" heading points to
tasks for work items.

## 4. What the user sees

**Phase 1, CLI.** `helm tasks [captain] [--all] [--json]` groups tasks by phase: needs attention
(needs_input, failed, reported), running, ready, blocked (`after helm-40, helm-41`), and recently
done. `helm task <id>` shows the brief, dependencies (both directions) and attempts.

**Phase 2, app.** In the captain pane, a **Tasks** section replaces "In progress" and the flat
"Threads" list (the captain's own thread moves into the header):

- Groups as in the CLI. Each row shows an id chip, title, phase dot, kind, and "attempt 2"
  when there was a retry. A blocked row has "after helm-40" chips, colored by the blocker's phase.
  Clicking a chip scrolls to the blocker. Children of a `parent` are indented under it. Done
  tasks are collapsed to the last 10.
- Clicking a started task opens its thread, as thread chips do today. Clicking one not started opens
  a sheet with the brief and dependencies.
- The sidebar captain row shows counts: "2 running · 3 ready · 4 blocked" (an optional
  `taskCounts` on `CaptainDigest`).
- Actions: **Start** a ready task (`thread.start { taskId }`, the captain is told) and
  **Cancel** a task (`task.update`, the captain is told). Adding, editing and reordering go
  through the captain in chat for now.

**Later.** A global Tasks view across captains. A dependency graph, once plans grow past a
screen (the list with chips scales better and is cheaper to build). Adding, editing and dragging
to reorder in the app (needs an `order` field). Cross-captain dependencies. Auto-start.

**Protocol.** New methods `task.plan`, `task.update`, `task.list`, `task.get` (captain: its own
tasks; cli: all; crew: none), optional `taskId`, `retry`, `worktree` and `fromScratch` on `ThreadStartParams`, and an event
`task.changed { captainId, tasks, ready? }` that the app and Dispatch subscribe to. The app mirrors
`Task` in `app/src/protocol.rs` with `#[serde(default)]`.

## 5. Tasks, the digest and `todo`: one concept each

| Concept | Scope | Owner | Holds |
| --- | --- | --- | --- |
| `todo` (Pi package) | Inside one run | The thread, private | The steps of the current turn. Ephemeral, and Helm does not read it. |
| **Tasks** | A captain's work | helmd, written by captain and user | Every unit of crew work, planned or running or done, with dependencies. |
| **Digest** | A captain, summarized for the user | captain + helmd | `headline`, `needsYou` and `done` outcomes, written by the captain. `inProgress` is **derived from active tasks** (title, phase, task id), and helmd owns it as it owns `deployments`. |

Deriving `inProgress` removes the one real overlap: today the captain retypes its running
threads into the digest, and the copy goes stale. The field stays in `Digest`, so DIGEST.md,
Dispatch and the app's roll-up keep reading it unchanged. `digest_set` drops `inProgress`
from its schema, and helmd ignores the field if an older captain still sends it. `done`
stays the captain's: outcomes ("OAuth login shipped, deployed to prod") are coarser than tasks.
The captain prompt says to use tasks, not `todo`, for the plan. Crew threads keep using `todo`
freely.

## 6. MVP, phases and size

| Phase | Scope | Size |
| --- | --- | --- |
| **1. Core (MVP)** | `Task` types, `tasks/` store and backfill, id allocator, `task.*` handlers with cycle check, `thread.start { taskId, retry, force }` with attempts (new worktree from the last branch) and the "Depends on" section, done on archive, report lines and the `tasks` wake item, derived `inProgress`, the three captain tools, prompt and template, `helm tasks` / `helm task`. Tests with `FakePiWorld`. | ~1,800 lines with tests. One coding thread, 2–3 days. |
| **2. App** | Tasks section, task sheet, blocker chips, sidebar counts, Start and Cancel, `task.changed` handling, sample scene. | ~800 lines of Rust. 1–2 days. |
| 3. Later | Auto-start with `maxActive`, a global view, graph, add/edit/reorder in the app, cross-captain dependencies, parent roll-up (a parent is done when its children are). | — |

Risks: captains forget to mark tasks done, which stalls plans (mitigated by the report line and
the "reported" phase in the UI). The digest's `inProgress` stops being something the captain
controls. A retry's new worktree costs disk space and leaves the old one for `helm worktrees
--remove` to clean up.

## Open questions for the user

1. **What makes a task "done"?** *Recommended: the captain accepts it* (`task_update done` or
   `crew_archive`). The alternative is "the crew run reported", which is automatic but unblocks
   dependents on unreviewed or unmerged work.
2. **Retries.** *Recommended: same id, new attempt.* By default the retry gets a new worktree
   that starts from the previous attempt's branch, and the old worktree is kept for salvage.
   The alternatives: continue in the same worktree (available as an option), or start a new
   task that supersedes the old one.
3. **Should helmd start ready tasks by itself?** *Recommended: not in the MVP.* The captain is
   told and chooses. A per-captain auto-start with a limit on active tasks comes in phase 3.
4. **What can the user do from the app in phase 2?** *Recommended: view, Start and Cancel.*
   Adding, editing and reordering go through the captain in chat until phase 3.
5. **Should the digest's "In progress" come from tasks?** *Recommended: yes*, derived by helmd,
   with the captain keeping the headline, needs-you items and done.
6. **Dependencies across captains?** *Recommended: not now.* Ids are already global, so they can
   be added later without migration.
