# Helm guide

The working reference for Helm. The [README](../README.md) gets you from a clone to a working
captain; this file explains how things behave and what to change when they don't do what you
want. Everything here was checked against the code (not against `DESIGN.md`, which is the
builders' record and may lag) and, where a command is free to run, against its real output.

Where something has **not** been verified, or is a known rough edge, it is marked **Not verified**
or **Limit**, in the place where it matters. They are collected again under
[Known limits](#known-limits).

Contents:

1. [How the pieces fit](#how-the-pieces-fit)
2. [The bridge](#the-bridge)
3. [Routing](#routing)
4. [Captains](#captains)
5. [Crew threads, worktrees and branches](#crew-threads-worktrees-and-branches)
6. [The digest, the widget, and `/helm`](#the-digest-the-widget-and-helm)
7. [The `helm` command](#the-helm-command)
8. [Configuration](#configuration)
9. [Models and cost](#models-and-cost)
10. [The Clef classifier through Cloudflare AI Gateway](#the-clef-classifier-through-cloudflare-ai-gateway)
11. [What keeps running when the bridge is closed](#what-keeps-running-when-the-bridge-is-closed)
12. [Resetting and uninstalling](#resetting-and-uninstalling)
13. [State on disk](#state-on-disk)
14. [Troubleshooting](#troubleshooting)
15. [Known limits](#known-limits)

## How the pieces fit

| Piece | What it is |
| --- | --- |
| **Bridge** | The one Pi session you type in, started by `helm`. Pi plus the Helm extension in the `bridge` role. |
| **Router** | Not an agent: a function inside the bridge that decides, for every message you type, which captain gets it. |
| **Captain** | A long-lived Pi session (`captain` role) that owns one area. It plans, starts crew threads, reads their reports, keeps a digest, and talks to you only when it must. It is told not to do project work itself. |
| **Crew thread** | A full Pi session (`crew` role) a captain started for one piece of work, usually in its own git worktree. It has your normal Pi tools, skills and MCP servers. |
| **Drive** | A captain's folder of rules, notes, digest and reports (`~/.helm/captains/<id>/drive/`). |
| **Digest** | Per captain: a one-line headline, what needs you, what is in progress, what is done. The widget is the roll-up of all of them. |
| **`helmd`** | A background Node process that owns every thread and all state, and runs one `pi --mode rpc` child per thread that has work. The bridge and the `helm` command are its clients. |

`helmd` is started on demand and keeps running when you close the bridge. That is what lets
captains work while you are away, and it is why `helm daemon stop` exists. Each thread is an
ordinary Pi session file, so nothing is hidden: you can read any of them, or take one over with
`helm open`.

## The bridge

`helm` (no arguments) starts `helmd` if needed and runs this, in `~/.helm/bridge`:

```sh
pi --session-dir ~/.helm/bridge/sessions --continue [--model <models.bridge>] [--thinking <models.bridgeThinking>] \
   -e <helm>/src/extension/index.ts <pi.extraArgs> <anything after "helm --">
```

with `HELM_ROLE=bridge` in the environment. Consequences:

- **One bridge thread.** `--continue` resumes the newest session in the bridge's session
  directory, or creates the first. Running `helm` twice gives the same conversation. If you type
  `/new`, Pi's usual new-session command, Helm asks first ("Start a new bridge thread?"): the new
  thread becomes the one `helm` opens from now on, captains are unaffected, and their open
  needs-you items are listed again in the new thread. `/compact` shortens a long thread instead.
- **It is your Pi.** Your extensions, skills, prompt templates and MCP servers load in the
  bridge as in any Pi session (and so does your Pi default for thinking level, which was `high`
  on the machine this was tried on; see [`models.bridgeThinking`](#configuration)). Extra Pi
  arguments go after `--`: `helm -- --offline`.
- **Model.** `models.bridge` is passed as `--model` only when the bridge session is new or the
  configured value changed since the last launch (remembered in `~/.helm/bridge/launch.json`).
  Otherwise Pi restores the session's own model, so a `/model` switch made in the bridge sticks.
  The same holds for `models.bridgeThinking`.
- **What the bridge model may do.** It is told to route messages and manage captains, and not to
  do project work. Pi's `bash`, `edit`, `write` and `powershell` tools are removed from it; it can
  read files. Its own tools are `helm_route`, `helm_captain_create`, `helm_captain_update`,
  `helm_captain_archive`, `helm_status`, `helm_digest` and `helm_thread_read`. It only gets a
  turn when the router could not decide (see [Routing](#routing)) or when the message is about
  Helm itself ("what's going on?", "rename the API captain").
- **Commands.** `/captain`, `/to`, `/reroute`, `/digest`, `/helm`, `/thread`, `/helm-doctor`.
  Each is described below. They run without a model turn, and their output is not added to the
  bridge model's context.
- **Missed events.** The bridge remembers the last event it showed. When you open it again it
  catches up from `~/.helm/events.jsonl`: up to four missed items are shown one by one, tagged
  "while you were away"; more than that become one summary per captain. A brand-new bridge
  session starts at the present instead of replaying history, and lists open needs-you items.
- **What appears in the thread.** Messages the router sent (with a routing line), a captain's
  reply when it answers something you sent or when its needs-you list changed, `⚑ <captain> needs
  you` blocks, and notices (a captain stopped with an error, helmd restarted and interrupted
  some threads, a send failed). Other captain activity (reading crew reports, updating notes)
  stays out of the thread and only moves the digest.

## Routing

Every message you type in the bridge goes through the router, which decides in this order. The
first step that decides wins.

1. **Slash commands** run first; they are Pi's, not routed.
2. **Explicit address**: `@captain …`, or `captain=Name …`.
3. **Classifier**: one fast model call that scores the captains. Only used if one is set up
   ([setup](#the-clef-classifier-through-cloudflare-ai-gateway)).
4. **Escalation**: the bridge model takes the turn and decides, with a hidden hint describing why
   the router didn't.

A wrong confident route costs you more than a question, so every doubt escalates.

### 1. Explicit address

```text
@api add a --verbose flag
@api: add a --verbose flag
captain=API add a --verbose flag
captain="Warp agent" add a --verbose flag
```

- The address must be at the **start** of the message. `please ask @api` is not an address.
- Matching is case-insensitive. An exact **alias**, **id** or full **name** wins outright;
  otherwise the **start of the name** (two characters or more) or a **whole word** of the name
  matches. So `@warp` finds "Warp agent".
- If more than one captain matches, the TUI asks "Which captain?" (Esc cancels and puts your text
  back in the editor). Without a UI, the message escalates.
- An `@word` that names no captain is ordinary text (`@types/node` is fine). An unknown
  `captain=Name` escalates, and the bridge model tells you.
- `@api` with no text sends nothing: you get "Not sent: nothing to send to API" and your text
  back in the editor.
- Archived captains are not routable. Messages with images always escalate (a captain can only
  receive text).

### Delivery modes: `!queue`, `!steer`, `!interrupt`

A mode only matters when the captain is busy; an idle captain starts a turn in every mode.

| Mode | Captain is mid-turn |
| --- | --- |
| `queue` (default) | The message waits and is delivered when the current run finishes. |
| `steer` | Delivered into the current run, after the assistant message and tool calls in progress. For corrections that should apply now. |
| `interrupt` | The run is aborted and restarted with your message. Anything the turn had not finished is lost. |

How to ask for one, and where it goes:

- **After the address**: `@api !steer stop, use the v2 endpoint instead`.
- **`/to <captain> !steer <message>`** takes all three, including `!interrupt`.
- **`!interrupt` is not available after an `@address`**; use `/to`.

**Why the address comes first.** In Pi's editor, a line that starts with `!` is a *shell
command*: Pi runs it and the line never reaches Helm. A message like `!steer @api stop that`
would therefore execute `steer @api stop that` in a shell. Always put the address first in the
TUI. (RPC hosts, which don't treat `!` specially, accept either order.) `!queue` is the default
and only exists for symmetry.

### 2. The classifier

For a message with no address, when at least one captain exists and there are no images, the
router asks the classifier to score a closed set of labels: each captain's id, plus `helm` (about
Helm itself, status across captains, managing captains) and `unclear` (fits none, or several).
It sees your message; each captain's name, alias, purpose, headline, open needs-you items and how
long ago it last spoke to you; which captain spoke last and whether it asked a question; your
last few messages and captain replies with where each went; and your recent `/reroute`
corrections. It is told that a short answer ("yes, merge it") almost always belongs to the
captain that spoke last.

The top captain wins only if **both** hold:

- its probability is at least `router.minConfidence` (default **0.7**), and
- it leads the runner-up by at least `router.minMargin` (default **0.2**).

Otherwise, or if the top label is `helm` or `unclear`, the message escalates. A classifier that
errors, times out (`router.timeoutMs`, default **3000** ms) or answers nonsense counts as
unavailable for that message: it escalates, never fails.

**Not verified:** the Clef classifier has never answered a live request, because the machine
Helm was built on had no Cloudflare credentials. The code path is covered with a scripted
classifier. Treat classifier routing as untested until `/helm-doctor --live` works for you.
Without credentials, which is the default, step 3 is skipped and everything unaddressed
escalates.

### 3. Escalation to the bridge model

The bridge model takes the turn. It gets a hidden hint with the reason, the classifier's
probabilities if there were any, and every captain's purpose, headline and open needs-you items.
Reasons:

| Reason | Meaning |
| --- | --- |
| no captains | None exist yet; it offers to create one, or creates one if you asked. |
| classifier unavailable | No classifier, no credentials, error, or timeout. |
| low confidence | Below `minConfidence`, or within `minMargin` of the runner-up. |
| helm / unclear | The classifier said about Helm itself, or couldn't tell. |
| ambiguous address | `@x` matches several captains and you did not pick (no UI). |
| unknown captain | `captain=Name` names nobody. |
| images | The message has images. |
| send failed | The router picked a captain but delivery failed (you get a warning too). |
| helmd unavailable | Helm cannot reach `helmd`. |

The model then either calls `helm_route` (shown as `→ API  bridge model`), asks you a short
question, answers a status question itself, or creates a captain. `helm_route` ends its run, so
a routed escalation costs one model call. Your message appears once, as your own message; a quote
of what was sent is added only if the model reworded it.

Cost note: with no classifier, **every unaddressed message is one bridge-model turn**. Addressing
with `@alias` is free. See [Models and cost](#models-and-cost).

### Steering after the fact

- **`/reroute <captain>`** moves your last message to another captain. `helmd` resends it with
  the delivery mode it was first sent with, records a correction, and tells the captain it was
  taken from that the message moved away ("stop any work you started for it"). The correction
  goes into the classifier's examples (the last `router.maxCorrections`, default 10). Rerouting a
  message to the captain that already has it does nothing.
- **`/to <captain> [!steer|!interrupt|!queue] <message>`** sends directly and skips the router
  (logged as step `command`). Use it when `@` is awkward or you need `!interrupt`.
- **Answering a needs-you item**: reply in the bridge. With a classifier, or with the bridge
  model (which sees every captain's open items in its hint), a short "yes" normally reaches the
  captain that asked. If two captains are waiting on you, say which: `@api yes, merge it`.
- **The routing log** is `~/.helm/routing.jsonl`, one JSON record per decision (time, message id,
  your text, step: `command` / `address` / `classifier` / `escalation`, target, scores,
  classifier) and per correction. It contains your messages. `tail -n 3 ~/.helm/routing.jsonl`
  shows what the router did.
- **From a script**: `helm send <captain> <text>` goes straight to a captain without the router;
  see [The `helm` command](#the-helm-command).

The routing line under a message tells you how it got there: `→ API  addressed`,
`→ API  clef 0.93`, `→ API  bridge model`, plus the mode if it isn't `queue` and `moved from X`
after a reroute. In Pi's expanded view of an item (Ctrl+O) the message id is shown too.

## Captains

### Creating, listing, changing

```text
/captain new <Name>: <purpose> [--alias a] [--dir /absolute/path]
/captain list [all]
/captain show <captain>
/captain archive <captain>
/captain unarchive <captain>
/captain delete <captain> [--yes] [--worktrees]
```

- `/captain new` with missing parts asks for them (name, "What does X own?", directory). The
  purpose is the router's main signal: write it as what belongs to this captain
  ("Billing service: invoices, Stripe webhooks, the tax export"), not as a slogan.
- `--dir` must be an **absolute path** to an existing directory. `~` is **not** expanded here, and
  `helmd` answers "projectDir must be an absolute path". A git repository gets worktrees per crew
  thread; see [Crew threads](#crew-threads-worktrees-and-branches).
- The **id** is derived from the name (lowercase, hyphens, at most 24 characters) and is the
  directory name; it is how crew threads are named (`api-1`). The **alias** is optional, letters,
  digits, `-` and `_`, up to 32 characters, unique across ids and aliases.
- Creating a captain starts it immediately: it receives a setup note and is asked to write its
  rules, plan and first digest. That is a real model turn on the captain model.
- You can also ask for a captain in words. If you said what it is for (and the directory), the
  bridge model creates it with no further questions, and if your message was a request for work,
  passes it on as the captain's first task.
- To change a captain's name, alias, purpose or directory, ask the bridge ("rename the API captain
  to Backend", "the API captain's project is now /Users/you/code/api2"). There is no slash
  command for that. Model, thinking and limits cannot be changed from the bridge either; see
  [below](#per-captain-model-thinking-and-limits).
- `/captain show` prints purpose, project, model, headline, needs-you and in-progress items, crew
  threads, and the **Drive path**. `/captain list` prints one line per captain.
- **Archive** stops the captain's threads (running ones become `stopped`) and hides it from
  routing and the widget. Messages to an archived captain are refused ("captain api is archived";
  `helm send` shows the same error) until `/captain unarchive`. It's the way to retire a captain
  without losing anything. (`DESIGN.md` says messages for it wait; the code rejects them.)
- **Delete** asks for confirmation (in a non-interactive host, pass `--yes`). It archives all of
  the captain's threads and moves its whole directory to `~/.helm/deleted/<id>-<timestamp>/`,
  so Drive, thread records and sessions can still be recovered by hand. (The confirmation dialog
  says "removed… cannot be undone", which is stricter than what the code does.) `--worktrees`
  also removes the crew worktrees with `git worktree remove --force`, **discarding uncommitted
  changes in them**. Branches are never deleted.

### The Drive

Each captain has a Drive, `~/.helm/captains/<id>/drive/`, which is also the working directory of
the captain's own Pi process:

| File | Who writes it | What it is |
| --- | --- | --- |
| `AGENTS.md` | Helm creates it from a template; the captain and you edit it | The captain's own rules: which crew model for which work, what needs your approval, preferences. Injected into the captain's prompt on every run. |
| `CREW.md` | same | Standing rules every crew thread of this captain reads at every turn (conventions, how to test, how to report). |
| `NOTES.md` | same | The captain's plan and memory: goal, plan, threads, decisions, open questions. The captain re-reads it after Pi compacts its conversation. |
| `DIGEST.md`, `digest.json` | Helm, from the captain's `digest_set` | The rendered digest and its source. Don't edit. |
| `reports/` | crew threads (their `report` tool) | Long write-ups; the captain's next report from that thread lists the paths. |
| `skills/`, `handoffs/` | created empty | Reserved. |

The three Markdown files are created once and **never overwritten**. The default `AGENTS.md`
looks like this (abridged; `{{…}}` placeholders are filled when the captain is created):

```markdown
# API: captain rules

These are your own rules as captain. Helm shows them to you before every run. Change them when
the user tells you how to work, so the instruction outlasts your conversation.

## Models for crew threads
- `coding` (anthropic/claude-opus-5-5): code changes, debugging, design, anything that needs judgment.
- `simple` (anthropic/claude-sonnet-5-5): documentation, mechanical edits, research, summaries.
- `trivial` (anthropic/claude-haiku-5-5): lookups, renames, formatting, one command.

## What needs the user's approval
Ask the user (a needs-you item) before:
- Merging into the main branch, pushing, publishing, or deploying.
- Deleting data, branches with unmerged work, or anything that cannot be undone.
- Changing scope or direction from what the user asked for.
- Spending well beyond what the work calls for (many parallel threads, long runs).

## Preferences
- None yet. Record how the user wants to work here (review style, branch names, reporting).
```

### Changing a captain's rules

Two equivalent ways:

1. **Tell the captain**, in the bridge: `@api from now on, never start more than two crew threads
   at once, and always ask before touching the migrations folder`. Its prompt tells it to write
   instructions like that into `AGENTS.md` (or `CREW.md`, for rules crew threads need) so they
   outlast its conversation.
2. **Edit the file** under the captain's Drive. `AGENTS.md` is re-read at the start of every
   captain run and `CREW.md` at the start of every crew turn, so a change applies from the next
   run; no restart. `/captain show <captain>` prints the Drive path. A running turn keeps what it
   had.

Rules in `AGENTS.md` win over the built-in captain prompt where they differ ("if your rules say
otherwise, they win"), so this is also where you loosen defaults, for example to let a captain do
small edits itself, or to move the approval list.

Caveats:

- **The model table in `AGENTS.md` is a snapshot from creation time.** Helm chooses crew models
  from the captain's stored policy (`captain.json`), and the captain's system prompt states that
  live policy; editing the table in `AGENTS.md` does not change which model a `kind` maps to.
  To make a captain use a different model, say so in its rules ("always pass `model:
  anthropic/claude-sonnet-5-5` to crew_start") or change its stored policy (below).
- The default templates live in `src/extension/captain/templates/` in your checkout. Editing
  them changes the starting rules of **new** captains only.
- Pi also loads context files the usual way. The Drive's own `AGENTS.md` is the captain's
  rules; your global Pi `AGENTS.md` still applies to every thread (it's part of "your Pi").

### What a captain can do

The captain's tools (all talk to `helmd`):

| Tool | Does |
| --- | --- |
| `crew_start` | Start a crew thread: name, a complete task brief, `kind` (`coding`/`simple`/`trivial`) or an explicit `model`, optional thinking level, `worktree`, `baseBranch`, `cwd`. |
| `crew_send` | Message a crew thread, `queue` / `steer` / `interrupt`. |
| `crew_read`, `crew_list` | Look at a thread's state, last reply, transcript. |
| `crew_stop`, `crew_archive` | Abort a run; archive a finished thread (keeps the worktree unless told to remove it). |
| `digest_set`, `needs_you` | Update its digest; add or resolve one needs-you item. |
| `schedule` | Wake itself later: once (`at`), every N minutes, or daily at HH:MM (machine local time) on chosen days. |
| `captain_list`, `captain_digest` | Read other captains (read-only). |

It also has Pi's normal file and shell tools, which is how it edits its Drive files. Its prompt
tells it to delegate project work instead of doing it, to keep replies to a few sentences, to
ask you only what is yours to decide, to not poll, and to end turns that change nothing.

**Schedules** are stored in `captains/<id>/schedules.json` and fire as messages to the captain
while `helmd` is running. After downtime a missed schedule fires once. A scheduled wake-up is a
model call, so a captain with a frequent schedule costs money while the bridge is closed.

### Per-captain model, thinking and limits

A captain's model, thinking level, crew model policy and `limits.maxCrew` are copied from
`config.json` into its `captain.json` **when it is created**. Later edits to `models.*` apply to
new captains only. There is no slash command or CLI for changing them on an existing captain
(a gap), but `helmd`'s `captain.update` accepts them, and the client library can call it:

```sh
node --input-type=module -e '
import { connectHelm } from "/path/to/helm/src/client/index.ts";
const c = await connectHelm({ role: "cli" });
const { captain } = await c.request("captain.update", {
  captainId: "api",
  patch: {
    model: { provider: "anthropic", id: "claude-sonnet-5-5" },
    thinking: "low",
    crewModels: { coding: { provider: "anthropic", id: "claude-sonnet-5-5" } },
    limits: { maxCrew: 4 },
  },
});
console.log(captain.model, captain.thinking, captain.crewModels);
await c.close();'
```

Run it with `HELM_HOME` set if you don't use `~/.helm`. A changed captain model or thinking level
restarts the captain's process before its next run. `crewModels` takes only the kinds you name;
the others keep their value. The shape above was run against a test `helmd`, not a live captain.
`/path/to/helm` is your checkout.

## Crew threads, worktrees and branches

A captain starts a crew thread with `crew_start`. The thread is a separate Pi session that knows
only the task brief it was given, the captain's `CREW.md`, and what it finds in the code. No
human is watching it, so it cannot answer prompts: Pi dialogs from a crew thread are cancelled
and the thread is told to use `ask_captain` instead.

### Models and thinking by kind

| Kind | Default model | Default thinking | For |
| --- | --- | --- | --- |
| `coding` | `anthropic/claude-opus-5-5` | medium | code changes, debugging, design, judgment |
| `simple` | `anthropic/claude-sonnet-5-5` | low | docs, mechanical edits, research, summaries |
| `trivial` | `anthropic/claude-haiku-5-5` | off | lookups, renames, formatting, one command |

The captain picks the kind (it is told to use the cheapest that does the job, and `coding` when
unsure). A captain's own thinking level defaults to medium.

### Where a thread works

For a captain **with a project directory that is a git repository**, each thread gets its own
worktree and branch, so parallel threads don't collide and **your checkout is not touched**:

- worktree: `~/.helm/worktrees/<captain-id>/<thread-slug>/`
- branch: `helm/<captain-id>/<thread-slug>`, created from the project's **current branch at that
  moment** (or `baseBranch` if the captain passes one)
- `<thread-slug>` is the thread's name, slugified (up to 40 characters), with `-<n>` appended if
  that branch or directory already exists.
- If the project directory is a subdirectory of the repository, the thread's working directory is
  the same subdirectory of its worktree. A `cwd` inside the repository is treated the same way.
- The crew prompt tells the thread to work only in its worktree, never edit, commit or switch
  branches in your original checkout even if its task names that path, to commit on its own
  branch, and not to merge.

Other cases:

- A captain whose project is **not a git repository**: crew threads work in the project directory
  itself, shared with each other and with you.
- A captain with **no project**: each thread gets an empty scratch directory under
  `~/.helm/worktrees/<captain-id>/`, unless the captain passes `cwd`.
- A `cwd` **outside** the project's repository is used as given, with no worktree. Only
  `worktree: false` puts a thread into your own checkout; captains are told to do that only when
  you asked.
- A worktree contains only tracked files. Anything git ignores (`node_modules`, `.env`, build
  output) is not copied; Helm does nothing about that, so a thread that needs dependencies has to
  install them itself, and a project that needs untracked secrets to run its tests will make the
  thread stumble. Put such setup in `CREW.md` ("run `pnpm install` first", "copy `.env.example`").

### The thread's life

1. The captain starts it; it works immediately.
2. When its turn ends, errors, or it asks something, `helmd` sends the captain a **report**: the
   thread's name, id and state, and the start of its final message (cut after 2000 characters),
   plus paths of any files it left with `report`. Reports that arrive while the captain is busy
   are batched into one message. The captain reads, answers with `crew_send`, starts more
   threads, updates its digest, or adds a needs-you item for you.
3. A thread that needs a decision calls `ask_captain` and goes to state `needs_input`. The
   captain should answer it itself if it can and pass it to you (a needs-you item) only if the
   decision is yours.
4. When the thread is finished, the captain archives it (`crew_archive`). Archiving keeps the
   worktree and branch by default. With `removeWorktree` it runs `git worktree remove` **without**
   `--force`: uncommitted work makes it fail, leaving the thread `stopped`. The branch is never
   deleted.
5. **Merging** is a separate step the captain takes (or hands to a thread), by default only after
   asking you. After a merge, the branch and worktree stay unless someone removes them, so
   `helm/*` branches and `~/.helm/worktrees/` accumulate. Clean up with git:

   ```sh
   git -C /path/to/project worktree list
   git -C /path/to/project worktree remove ~/.helm/worktrees/api/verbose-flag
   git -C /path/to/project branch -d helm/api/verbose-flag
   git -C /path/to/project worktree prune      # after deleting worktree directories by hand
   ```

### Thread states

| State | Meaning |
| --- | --- |
| `idle` | No run in progress; a message starts one. Also the state after an idle stop. If a turn is waiting for a free slot, `helm threads` shows `idle (queued)`. |
| `running` | A run is in progress. |
| `needs_input` | The thread asked its captain something (`ask_captain`). A message starts a run and clears it. |
| `interrupted` | It was running when `helmd` stopped; its captain is told on restart. A message resumes it. |
| `error` | The last run failed (a provider error after Pi's retries, a crash, a timeout). Shown with `✗`. A message starts a new run. |
| `stopped` | The run was aborted, or the session was handed to `helm open` (shown `stopped (held)`). |
| `archived` | Finished; hidden from lists; messages are rejected. |

A thread with no work has no process: `helmd` stops a thread's Pi process `limits.idleStopSeconds`
(300) after its run ends and starts it again when a message arrives, on the same session file.

### Limits, queues, and guards

- `limits.maxRunningThreads` (6): how many threads may have a run at once. More wait in a queue
  (`helm status` shows "waiting"); captains go first, then the waiter whose captain holds the
  fewest slots, then the longest waiting. It is the main brake on spend and CPU.
- `limits.maxCrewPerCaptain` (12): at the limit `crew_start` fails with "has 12 crew threads
  (limit 12); archive finished ones first". Archived threads don't count. A captain can have its
  own limit (`limits.maxCrew`, [see above](#per-captain-model-thinking-and-limits)).
- A run longer than `limits.turnTimeoutMinutes` (180) is aborted and the thread set to `error`. A
  child that has been silent for `limits.stallMinutes` (10) is probed and killed if it doesn't
  answer within 30 s.
- **A crashed or failed thread is not restarted automatically**, to avoid crash loops that cost
  money. Its captain gets a report; the next message to it starts it again.
- **Report loop guard**: a crew report that was triggered only by the captain and got nothing
  done (no tool calls, a repeat, or a failure) counts toward a limit of three in a row per
  thread; after that, further such reports don't wake the captain until you or a schedule do. A
  captain is also woken by reports alone at most 60 times an hour.

### Talking to a crew thread yourself

- In `/helm`, select the thread, press `m`, and type: the message goes straight to that thread
  (not through the captain). The captain isn't told, but it will see the thread's next report.
- `helm open <thread-id>` hands the thread's session to an interactive Pi in the thread's working
  directory, with the Helm tools for its role loaded. While you hold it, `helmd` stops its
  process and holds messages for it (state `stopped (held)`); when you exit, it hands the thread
  back and delivers what waited. **Limit:** opening a thread that is mid-turn aborts that turn.
  If it was a captain reading a crew report, the report is in its session but it never acted on it.
  Open idle threads.

## The digest, the widget, and `/helm`

Each captain keeps a structured digest, updated through its `digest_set` tool:

- a **headline**: one line, at most 100 characters (the tool rejects longer);
- **needs you**: decisions and blockers that are yours;
- **in progress**: one line per active piece, with its thread id;
- **done**: recent outcomes (Helm keeps the last 10).

`helmd` renders them to each captain's `drive/DIGEST.md` and the roll-up to `~/.helm/DIGEST.md`
(needs-you first), with no model call.

### The widget

The widget sits above the editor and follows events live. This is a capture from the fixture
daemon used to test the UI (sample data, not a real session):

```text
 helm  1 needs you · 6 running · 3 captains
 ⚑ Board       merge #41?                                                                           2 running
 ● Warp agent  Codemode behind a flag; tests green                                                  4 running
 ○ Gatekeeper  Design doc done                                                                           idle
```

- Header: counts across captains. It says `reconnecting · as of 3m ago` when the picture is stale
  and `offline` when `helmd` is unreachable, and for a fresh install `no captains yet`.
- `⚑` a captain with needs-you items (its first item replaces the headline; `+N more` at the
  right), `✗` a captain whose own thread is in `error` or `interrupted`, `●` a captain with
  running threads, `○` idle.
- Row order: needs you, trouble, running, further needs-you items, idle captains (folded into
  `○ 3 idle: …` when space is short). If everything doesn't fit, the last line reads
  `… +5 busy · +6 idle  /helm for all`.
- `digest.widgetLines` (default **6**, at most 20) is the height including the header. Narrow
  terminals first shorten the right-hand column, then drop it, then trim header segments.
- The footer status shows the counts (`helm ⚑ 1 needs you · ● 6 running`) and, after it, the last
  routing decision.

### `/digest`

`/digest` prints the global digest into the thread; `/digest <captain>` one captain's. It is
stored as a notice, not part of the bridge model's context. From a shell: `helm digest`,
`helm digest <captain>`. Sample (fixture data):

```text
 Helm digest

 3 captains · 6 running · 1 needs you

 Board (@board)

 Inspector restyle merged; fixing e2e flake — 2 running

 Needs you:
 - merge #41?

 Warp agent

 Codemode behind a flag; tests green — 4 running
```

### `/helm`

`/helm` opens a dashboard over the editor (live view that polls `helmd` while open): captains,
each with its crew threads, state, last reply, age, and the transcript of the selected row.
(Fixture data; the transcript pane is trimmed here.)

```text
╭─ Helm  1 needs you · 6 running · 3 captains ──────────────────────────────────────────────── live ╮
│   ⚑ Board @board  needs you: merge #41?                                   4 crew · 2 running · 3m │
│     ✗ board-10  lint fix             error        anthropic: overloaded (529) after 3 retr…   12m │
│ ▶   ● board-1   fix e2e flake        running      Found the race: the inspector mounts bef…    1m │
│     ● board-2   task 2               running      Halfway through.                             2m │
│     ○ board-9   docs pass            idle         Docs updated; PR #44 open.                  40m │
│   ● Warp agent    Codemode behind a flag; tests green                     3 crew · 4 running · 3m │
│     ● warp-1    fix e2e flake        running      Found the race: the inspector mounts bef…    1m │
├─ board-1 · fix e2e flake ─────────────────────────────────────────────────────────────────────────┤
│ crew of board · running · claude-opus-5-5 · 3 turns · $0.42 · updated 1m ago                      │
│ user                                                                                              │
│   Fix the flaky inspector e2e test                                                                │
│ tool bash                                                                                         │
│   npx playwright test e2e/inspector.spec.ts                                                       │
│ assistant                                                                                         │
│   Found the race: the inspector mounts before fonts load. Patching the wait.                      │
├───────────────────────────────────────────────────────────────────────────────────────────────────┤
│ ↑↓ select  m message  s stop  a archive  t to thread  r refresh  esc close                        │
╰───────────────────────────────────────────────────────────────────────────────────────────────────╯
```

Keys: `↑`/`↓` (or `k`/`j`) and PageUp/PageDown select; `m` or Enter messages the selected row;
`s` stops it (asks `y`/`n`); `a` archives a crew thread (asks; the worktree is kept; captains are
archived with `/captain archive`); `t` prints its transcript into the bridge thread and closes the
dashboard; `r` refreshes; `Esc` or `q` closes. A message to a **captain** goes through the router
like `/to` (one routed item, logged, movable with `/reroute`); a message to a **crew thread**
goes straight to it.

`/thread <id>` prints a thread's recent transcript into the bridge thread (a notice, not in the
bridge model's context). Without an argument it offers a list; it also matches names and
captain ids.

## The `helm` command

All commands honor `HELM_HOME`. Read commands take `--json` (the raw `helmd` result). Captain
references accept an id, alias or name (case-insensitive), then the start of the name, then a
whole word of it; several matches is an error that lists them.

```console
$ helm --help
helm: one thread for many agents, built on Pi.

Usage:
  helm                          open the bridge (starts helmd if needed)
  helm -- <pi args>             open the bridge with extra pi arguments
  helm status [--all]           daemon, counts, usage, and every captain's headline
  helm digest [captain]         the global digest, or one captain's
  helm send <captain> <text…>   send a message to a captain as the user ("-" reads stdin)
       [--mode queue|steer|interrupt] [--wait] [--timeout <seconds>]
  helm captains [--all]         list captains
  helm threads [captain]        list threads [--state idle,running,…] [--all]
  helm open <thread>            take over a thread's session in an interactive pi
  helm daemon start|stop|status|logs [-n <lines>] [-f] [--force]
  helm doctor                   check pi, node, helmd, models, and classifier credentials

Read commands take --json. Environment: HELM_HOME (default ~/.helm), HELM_PI_BIN, HELM_NODE.
```

Also `helm --version`. The outputs below come from a real `helmd` with a fake Pi behind it (no
model calls), so replies and costs are placeholders.

| Command | What it does |
| --- | --- |
| `helm` | Opens the bridge (see [The bridge](#the-bridge)). Starts `helmd` first. |
| `helm status [--all]` | `helmd` version, pid, uptime, home; counts; token and cost totals; one line per captain. `--all` includes archived captains. |
| `helm digest [captain]` | The global digest as Markdown, or one captain's. |
| `helm captains [--all]` | Each captain: id and alias, purpose, headline, crew counts, model. |
| `helm threads [captain] [--state s,…] [--all]` | Threads, captain threads included. States: `idle`, `running`, `needs_input`, `interrupted`, `error`, `stopped`, `archived`. `--all` includes archived threads. It takes a captain, not a thread id. |
| `helm send <captain> <text…>` | Sends a message as you, **bypassing the router**. `-` reads the text from stdin. `--mode` is `queue` (default), `steer` or `interrupt`. With `--wait` it blocks until the captain's reply and prints it (`--timeout`, default 600 s; exit 2 on timeout). Without it, it prints the delivery. |
| `helm open <thread>` | See [Talking to a crew thread yourself](#talking-to-a-crew-thread-yourself). |
| `helm daemon start` | Starts `helmd` if it isn't running. |
| `helm daemon stop [--force] [--timeout s]` | Asks `helmd` to shut down and waits (default 30 s). `--force` gives children 1 s instead of 5 s to exit. |
| `helm daemon status` | Running or not. Exit code 3 when not running. |
| `helm daemon logs [-n N] [-f]` | Tail `run/helmd.log` (50 lines by default); `-f` follows until Ctrl+C. |
| `helm doctor [--json]` | Checks; exit 1 if any check is `✗`. Changes nothing and does not start `helmd`. |

```console
$ helm status
helmd 0.1.0 · pid 85766 · up 7s · ~/.helm
1 captain · 2 threads · 0 running · 0 need input · 0 waiting · 2 processes
usage: 3 turns · 820 in / 162 out · $0.00

⚑ API   Pagination fix in progress                                    needs you: Merge helm/api/fix-pagination-off-by-one into mai…

$ helm captains
API (api @api)
  purpose:  The REST API in /Users/you/code/api: endpoints, schema, release.
  headline: Pagination fix in progress
  crew:     1 threads, 0 running, 0 need input · model anthropic/claude-opus-5-5

$ helm threads
api-captain        idle           API                            Understood: [helm] Crew report
api-1              idle           Fix pagination off-by-one      Understood: Fix it

$ helm digest api
# API

Pagination fix in progress

## Needs you

- Merge helm/api/fix-pagination-off-by-one into main?

## In progress

- Fix pagination off-by-one (`api-1`)

_Updated 2026-11-23T20:04:40.009Z_

$ helm send api --wait hello
Understood: hello

$ helm daemon status
helmd 0.1.0 is running (pid 85766, up 8s)
socket: ~/.helm/run/helm.sock
home:   ~/.helm
log:    ~/.helm/run/helmd.log
```

Things to know:

- **Read commands start `helmd`.** `status`, `digest`, `captains`, `threads`, `send` and `open`
  start it if it isn't running (so `helm captains` on a fresh machine creates `~/.helm`).
  `daemon status`, `daemon stop` and `doctor` don't.
- `usage` counts turns and tokens of **captains and crew only**. The bridge's own turns and the
  classifier calls are not included. The dollar figure is the sum of the cost Pi reports per
  message; I did not check what Pi reports under a subscription login (Pi's own footer shows
  `(sub)` there), so treat `$0.00` with a subscription as "unknown", not "free".
- **Words that look like options.** `helm send` parses its own flags first. `helm send api fix the
  --verbose flag` fails with "Unknown option '--verbose'", and `helm send api fix the -n 5` sends
  "fix the" (`-n 5` was taken as `--lines`). Put `--` before the text (`helm send api -- fix the
  --verbose flag`), or pipe it: `echo "fix the --verbose flag" | helm send api -`.
- Plural slips in the text output (`1 threads`) are cosmetic.
- `helm send` to an archived captain, or one that doesn't exist, fails with an error and exit 1.
- `helm send` delivers the text as *your* message, so the captain's reply should also appear in an
  open bridge (or as catch-up later), like a reply to a message you typed there. (From the code;
  I did not run this with a real captain.)

## Configuration

`~/.helm/config.json`. Every key is optional; an absent or invalid key gets its default. A value
of the wrong type is **ignored with a warning** (`helm doctor` shows `! config … ignoring
limits.maxRunningThreads (wrong type)`, and `helmd.log` has it); `helmd` never refuses to start
over config. Model names are not validated at load, only when used: `helm doctor` marks a model
that `pi --list-models` doesn't list with `✗`.

```json
{
  "models": {
    "bridge": "anthropic/claude-sonnet-5-5",
    "bridgeThinking": "low",
    "captain": "anthropic/claude-opus-5-5",
    "crew": {
      "coding": "anthropic/claude-opus-5-5",
      "simple": "anthropic/claude-sonnet-5-5",
      "trivial": "anthropic/claude-haiku-5-5"
    }
  },
  "router": {
    "classifiers": [
      "cloudflare-workers-ai/@cf/cloudflare/clef-flash",
      "cloudflare-workers-ai/@cf/cloudflare/clef",
      "openrouter/cloudflare/clef",
      "typesafe/jev-latest"
    ],
    "minConfidence": 0.7,
    "minMargin": 0.2,
    "timeoutMs": 3000,
    "maxCorrections": 10
  },
  "limits": {
    "maxRunningThreads": 6,
    "maxCrewPerCaptain": 12,
    "idleStopSeconds": 300,
    "turnTimeoutMinutes": 180,
    "stallMinutes": 10
  },
  "digest": { "widgetLines": 6 },
  "pi": { "command": "pi", "extraArgs": [], "captainArgs": [], "crewArgs": [] }
}
```

(That's every key. `bridgeThinking` is the only one that is not set by default.)

| Key | Default | Meaning |
| --- | --- | --- |
| `models.bridge` | `anthropic/claude-sonnet-5-5` | Model of the bridge session. Applied by the launcher when the bridge session is new or this value changed. |
| `models.bridgeThinking` | unset | Pi thinking level for the bridge: `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`. Unset keeps Pi's default or what you chose in the session. An invalid value is silently ignored (no warning anywhere). |
| `models.captain` | `anthropic/claude-opus-5-5` | Model of a **new** captain. |
| `models.crew.coding` / `.simple` / `.trivial` | opus-5-5 / sonnet-5-5 / haiku-5-5 | Model of each crew kind for a **new** captain. |
| `router.classifiers` | the four above | Classifier models, tried in order; the first that is in Pi's catalog and has credentials is used. `[]` turns the classifier off. |
| `router.minConfidence` | `0.7` | Probability the top captain needs to win. |
| `router.minMargin` | `0.2` | How far ahead of the runner-up it must be. |
| `router.timeoutMs` | `3000` | Classifier budget, including connection time; on timeout the message escalates. |
| `router.maxCorrections` | `10` | Recent `/reroute` corrections shown to the classifier. |
| `limits.maxRunningThreads` | `6` | Concurrent runs across all threads; more wait. |
| `limits.maxCrewPerCaptain` | `12` | Crew threads (not archived) per captain. |
| `limits.idleStopSeconds` | `300` | Idle seconds after a run before a thread's Pi process is stopped. |
| `limits.turnTimeoutMinutes` | `180` | Longest a single run may take (must be > 0). |
| `limits.stallMinutes` | `10` | Silence after which a running child is probed (must be > 0). |
| `digest.widgetLines` | `6` | Widget height including the header, 1–20. |
| `pi.command` | `pi` | Pi binary for `helmd`'s children, `helm open` and `helm doctor`. `HELM_PI_BIN` overrides it. |
| `pi.extraArgs` | `[]` | Appended to the command line of **every** Pi Helm starts: the bridge and all children. |
| `pi.captainArgs` | `[]` | Appended after `extraArgs`, captain children only. |
| `pi.crewArgs` | `[]` | Appended after `extraArgs`, crew children only. |

Numeric values must be numbers ≥ 0 (`turnTimeoutMinutes` and `stallMinutes` > 0). Values that
make no sense are not rejected: `maxRunningThreads` below 1 behaves as 1, and
`maxCrewPerCaptain: 0` means no captain can start a crew thread.

**When changes take effect.** `helmd` reads `config.json` once, when it starts. The bridge reads
the router settings and `widgetLines` from `helmd` when it starts. So after editing:

1. Quit the bridge (otherwise it starts `helmd` again as soon as it notices it is gone).
2. `helm daemon stop` (children get 5 s each to exit; a running turn is cut short, the thread
   comes back `interrupted`, and its captain is told on restart).
3. `helm` again.

Exceptions: `models.bridge`, `models.bridgeThinking`, `pi.command` and `pi.extraArgs` for the
bridge itself are read by the `helm` launcher at each launch, so a restart of the bridge alone is
enough for those. `pi.captainArgs`, `pi.crewArgs` and `pi.extraArgs` for children need a `helmd`
restart. `models.captain`, `models.crew.*` and `limits.*` never change an existing captain's
copy; see [Per-captain model](#per-captain-model-thinking-and-limits).

### Environment variables

| Variable | Used for |
| --- | --- |
| `HELM_HOME` | State directory (default `~/.helm`). Set it to a temp directory to try Helm without touching your real state. |
| `HELM_SOCKET` | Socket path override. macOS limits a Unix socket path to 103 bytes; a deep `HELM_HOME` can exceed it, and `helm doctor` reports it. |
| `HELM_PI_BIN` | The `pi` binary to use everywhere, overriding `pi.command`. |
| `HELM_NODE` | The Node binary to start `helmd` with when Helm itself is launched from inside Pi. Must be Node 24+. |
| `CLOUDFLARE_API_KEY`, `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_GATEWAY_ID` | The classifier; see [below](#the-clef-classifier-through-cloudflare-ai-gateway). |
| `HELM_ROLE`, `HELM_THREAD_ID`, `HELM_CAPTAIN_ID`, `HELM_TOKEN` | Set by Helm for its own Pi processes. Don't set them. The `helm` command removes stale ones before it starts Pi. |

Which `pi` Helm uses: `HELM_PI_BIN`, else `pi.command` if it isn't `pi`, else the first `pi` on
`PATH` that is **not inside a `node_modules` directory** (in a checkout, mise puts the
development copy of Pi on `PATH`, which would be the wrong one).

## Models and cost

### Who calls which model

| Caller | When | Default model |
| --- | --- | --- |
| Classifier | Each message with no address, if one is set up | Cloudflare Clef (a small, cheap model) |
| Bridge | Each escalated message; status questions; creating or renaming captains | `claude-sonnet-5-5`, at your Pi default thinking |
| Captain | Each message routed to it; each batch of crew reports; each schedule; its setup | `claude-opus-5-5`, thinking medium |
| Crew thread | Every turn of every thread | by kind: opus / sonnet / haiku |

The big spender is normally crew threads on the `coding` kind, because they are long, tool-heavy
sessions. The captain is the second: it wakes for every batch of crew reports and for each
message you send it, and it runs on the most expensive default.

**No one has measured dollars per task.** The only measurements are token counts from the build:

- The prompt of a thread's first turn is about **7.8k tokens** for a captain started lean (no
  extensions, skills, MCP) and about **26k** (captain) and **22k** (crew) with the Pi setup of
  the machine it was measured on (five Pi packages and some MCP servers, Haiku 4.5). That is
  about **18k extra prompt tokens per thread**, written to Anthropic's prompt cache each time a
  thread's process starts and read on every turn. A thread with its process stopped after 300 s
  idle pays the write again. With ten crew threads on an Opus-class model that is real money
  before any work is done, and a different Pi setup gives different numbers.
- With the default prompts, on Opus 5.5, a captain split two requests into two parallel crew
  threads with complete briefs, kept replies to a few sentences and the digest short, and its
  crew stayed in their worktrees. That is behavior, not a cost figure.

### Watching spend

- `helm status` and `/helm` show per-thread and total turns, tokens, cost (from Pi's per-message
  cost; captains and crew only, not the bridge or the classifier).
- Pi's own footer in the bridge shows the bridge session's cost.
- `~/.helm/captains/<id>/threads/<thread>.json` holds each thread's `usage`.

### Making captains and crew cheaper or leaner

In rough order of impact:

1. **Use cheaper crew models.** Set `models.crew.coding` to a cheaper model before creating
   captains, or tell a captain to do so in its `AGENTS.md` ("use `kind: simple` for anything not
   changing production code"; "always pass `model: …` to crew_start"). The captain is told to use
   the cheapest kind that will do the work, and `coding` when unsure.
2. **Keep threads lean.** Children load your whole Pi setup by default (that's what makes a crew
   thread "a full Pi session"). To strip it for captains, which rarely need your coding tools:

   ```json
   { "pi": { "captainArgs": ["--no-extensions", "--no-mcp", "--no-skills", "--no-prompt-templates"] } }
   ```

   Helm's own extension still loads (it is passed explicitly with `-e`). Do the same with
   `crewArgs` if your crew don't need your extensions; leave them out if they do. A bonus: a
   captain with a subagent-manager extension has a way to do work itself instead of delegating.
   Pi flags are Pi's: see `pi --help`. **Not verified live:** these exact arguments in captains
   (the flags exist in Pi 1.5.2 and the measurement above used them).
3. **Lower `limits.maxRunningThreads` and `limits.maxCrewPerCaptain`**: fewer parallel threads.
4. **Make routing cost nothing**: address captains with `@alias`, or set up the classifier so the
   bridge model isn't called per message. Set `models.bridgeThinking` to `low` or `off` (the
   bridge only routes), or point `models.bridge` at a cheaper model.
5. **Be careful with captain schedules.** A "check every 10 minutes" schedule is a captain model
   call every 10 minutes, whether or not you have the bridge open.
6. **A smaller captain model.** Haiku 4.5 as a captain is cheap but was weaker in the live runs:
   before the prompt changes it answered a crew question you had reserved for yourself, wrote
   long report-style replies, and twice let a brief send a crew thread into your checkout. After
   the changes one small task on Haiku behaved (it delegated, the thread stayed in its worktree,
   two-sentence reply) but once ended a turn with tool calls only, which the bridge now labels.
   Sonnet as a captain has not been tried. Opus 5.5 captains were the best tested.
7. Everything else (a captain's `NOTES.md` growing, compaction) is Pi's: `/compact`, Pi's
   settings.

Everything above was only exercised against Anthropic models.

## The Clef classifier through Cloudflare AI Gateway

This is optional. It replaces a bridge-model turn per unaddressed message with a small fast
classifier call, and makes "yes, merge it" cheap and quick.

**Not verified: this procedure has never been run against Cloudflare.** The build machine had no
Cloudflare credentials, so no classifier request has ever been answered live. The request format
was checked against Pi's real transport with a fake `fetch` and against Cloudflare's published
documentation; whether Cloudflare accepts the request through a gateway and answers in the
expected shape is unconfirmed. The step "run `/helm-doctor --live`" below is how you find out.
Everything fails safe: if the classifier doesn't work, messages go to the bridge model.

How it works: Helm uses Pi's model registry (`classify`) with the first model of
`router.classifiers` that Pi knows and has credentials for. The default list is Clef Flash, Clef,
Clef through OpenRouter, then TypeSafe Jev. The Cloudflare models use Pi's `cloudflare-workers-ai`
provider, which posts to `https://api.cloudflare.com/client/v4/accounts/<account>/ai/run`. When
`CLOUDFLARE_GATEWAY_ID` is set, Helm adds the header `cf-aig-gateway-id: <id>`, which makes
Cloudflare route that request through your AI Gateway (logging, caching, rate limits). Helm also
adds the `model` selector (`clef` or `clef-flash`) that Cloudflare's schema asks for in the
request's input.

**Setup:**

1. In Cloudflare, get an API token that may call Workers AI, and your **account id**.
2. Optionally create an **AI Gateway** and note its **gateway id** (its name).
3. Give Pi the credentials. Either store them (`pi auth login cloudflare-workers-ai --api-key`,
   which writes `~/.pi/agent/auth.json`; the account id can go in that credential's `env` object)
   or export them in the shell that starts `helm`:

   ```sh
   export CLOUDFLARE_API_KEY=...
   export CLOUDFLARE_ACCOUNT_ID=...
   export CLOUDFLARE_GATEWAY_ID=...     # only for the gateway; omit to call Workers AI directly
   ```

   The gateway id may also come from the `env` of a stored `cloudflare-ai-gateway` credential.
   (Pi's `docs/providers.md` describes the credential formats.) The bridge process reads these, so
   they must be present when you run `helm`, not when `helmd` starts.
4. `helm doctor` should now say `✓ classifier credentials  ready: cloudflare-workers-ai (ready)`
   (plus the providers still missing) and, if you set the gateway, `✓ cloudflare ai gateway  in
   use: CLOUDFLARE_GATEWAY_ID set, …`. `helm doctor` cannot call the
   classifier itself (only a Pi process can); it only checks credentials.
5. In the bridge run `/helm-doctor`. With credentials you should see something like:

   ```text
   classifier: cloudflare-workers-ai/@cf/cloudflare/clef-flash via Cloudflare AI Gateway "my-gateway" (…/ai/run with cf-aig-gateway-id)
     cloudflare-workers-ai/@cf/cloudflare/clef-flash: available
     …
   ```

   (This is the format the code prints; it has not been seen with real credentials.) Without
   credentials, each candidate is listed as `no-credentials` (real output, see
   [Troubleshooting](#troubleshooting)).
6. Run **`/helm-doctor --live`**. It makes one real call with an example ("yes, merge it", two
   example captains) and prints `live call: <model> answered in N ms: board 0.9x, docs 0.0x, …`,
   or `live call failed: <the error>`. That is the first end-to-end test.
7. Send an unaddressed message. A routing line like `→ API  clef 0.93` means the classifier
   decided; `→ API  bridge model` means it escalated.

Caveats:

- The classifier's input includes your message text, the captains' names, purposes, headlines,
  open needs-you items and your recent conversation. That goes to Cloudflare (and to AI Gateway
  if you use it). Don't enable it for work you can't send there.
- Helm adds only the `cf-aig-gateway-id` header. I found nothing in the code that sets an
  AI Gateway authentication header, so a gateway with authentication turned on may refuse the
  request (unverified). If `--live` fails with an authorization error, try without
  `CLOUDFLARE_GATEWAY_ID` first.
- The 3000 ms budget includes the network round trip; if your latency is higher, raise
  `router.timeoutMs`. A timeout is not an error: the message escalates, and `/helm-doctor` shows
  `last classifier error: classifier timed out after 3000 ms`.
- The availability check is cached for about a minute; `/helm-doctor` refreshes it.
- To pin a model, or add others, set `router.classifiers` (`"provider/id"` strings; the id may
  contain slashes). Unknown models show as `unknown-model` in `/helm-doctor`.
- Tuning: if it escalates too much, lower `router.minConfidence` or `router.minMargin`; if it
  misroutes, raise them and use `/reroute`, which teaches it.

## What keeps running when the bridge is closed

Closing the bridge stops only the Pi process you type in: the widget, the router and the
classifier. **`helmd` and everything it started keep running.** In particular:

- Captains and crew threads that are mid-turn finish their turns and report. A captain reacts to
  reports, so a chain of work can continue for a long time with no bridge open.
- Scheduled wake-ups fire (while `helmd` runs).
- Needs-you items wait for you. Nothing notifies you outside the bridge; `helm status` or
  `helm digest` from a shell shows them, and the bridge shows what you missed on your next
  `helm`.
- Idle threads' processes stop after `limits.idleStopSeconds`; `helmd` itself stays up idle.

`helmd` is not a system service: nothing starts it at login. After a reboot it is down (no
schedules fire, no work happens) until you run `helm` or any CLI command that starts it.

**To stop everything:**

1. Quit the bridge. (If you leave it open, it restarts `helmd` within moments of its stopping.)
2. `helm daemon stop` (add `--force` to give children 1 s instead of 5 s). It refuses new
   messages, saves what is waiting, stops every Pi child, and exits. Runs that were cut short
   are marked `interrupted` the next time `helmd` starts, and their captains are told then.
3. `helm daemon status` should say it is not running (exit code 3).

Stopping does not wait for running turns to finish. If you want them to finish, wait until
`helm status` shows `0 running` first.

A stray crew process cannot outlive `helmd`'s stop in normal operation. If you suspect one,
`ps aux | grep 'pi --mode rpc'` shows them.

## Resetting and uninstalling

- **Remove the command:** delete the symlink (`rm ~/.local/bin/helm`, or `$HELM_BIN_DIR/helm`).
- **Forget one captain:** `/captain delete <captain>` (its files move to `~/.helm/deleted/`).
- **Reset everything:** quit the bridge, `helm daemon stop`, then delete `~/.helm`. That removes
  the captains, sessions, Drives, routing log and worktrees.
- **Then clean git.** Crew worktrees are registered inside your project repositories
  (`.git/worktrees/`), and their branches `helm/<captain>/<thread>` live there too. After deleting
  `~/.helm`, run `git worktree prune` in each project, and delete the branches you don't want
  (`git branch --list 'helm/*'`).
- Helm never touches Pi's own state (`~/.pi/agent`) except through Pi itself; the bridge's Pi
  sessions are under `~/.helm/bridge/sessions`.

## State on disk

Everything is under `HELM_HOME` (default `~/.helm`). Only `helmd` writes to it, with atomic
writes; you can read any of it, and hand-edit the Drive Markdown files.

```text
~/.helm/
  config.json               your settings (you write it; Helm never does)
  DIGEST.md                 global digest, rendered by helmd
  events.jsonl              append-only event log (every event has a seq); the bridge catches up from it
  routing.jsonl             routing decisions and /reroute corrections
  run/helm.sock             the JSON-RPC socket, mode 0600
  run/helmd.pid             single-instance lock
  run/helmd.log             helmd's log (what `helm daemon logs` shows)
  bridge/                   the bridge's working directory
  bridge/sessions/          the bridge's Pi sessions
  bridge/launch.json        the model/thinking the launcher last passed to the bridge
  captains/<id>/
    captain.json            name, alias, purpose, project dir, model, crew models, limits, state
    schedules.json
    drive/                  AGENTS.md  CREW.md  NOTES.md  DIGEST.md  digest.json  skills/  reports/  handoffs/
    threads/<thread>.json   per-thread metadata: state, model, worktree, usage, last reply
    sessions/<thread>.jsonl Pi session files of the captain (<id>-captain) and its crew (<id>-<n>)
    pending/<thread>.json   messages not yet inside a Pi process (so none is lost on a crash)
  worktrees/<captain>/<thread-slug>/    crew git worktrees (or scratch directories)
  deleted/<id>-<timestamp>/             a deleted captain's directory
```

Notes:

- Session files are ordinary Pi sessions; `helm open <thread>` or `pi --session <file>` reads them.
- `events.jsonl`, `routing.jsonl` and `run/helmd.log` **grow without bound**: nothing rotates or
  trims them. They are text; delete or truncate them when `helmd` is stopped if they get large
  (deleting `events.jsonl` loses the bridge's catch-up history, which is harmless).
- `routing.jsonl` and the sessions contain your messages and your code's content; keep the
  directory private (the socket is created `0600`, and `run/` is `0700`).

## Troubleshooting

Start with `helm doctor` (shell) and `/helm-doctor` (in the bridge). `helm doctor` checks the
environment without starting anything: Node for the CLI and for `helmd` (24+), the `pi` found and
its version, the extension file, `config.json` (with warnings), the socket path length and mode,
whether `helmd` answers, each configured model against `pi --list-models`, and classifier
credentials. A healthy fresh install is the output in the README. A broken config looks like:

```console
$ helm doctor
…
! config                  /tmp/hd.3Yh8/config.json: config.json: ignoring limits.maxRunningThreads (wrong type)
…
✗ model crew trivial      anthropic/claude-haiku-9 is not in `pi --list-models` (unknown model or no credentials)
! classifier credentials  none (cloudflare-workers-ai (not_ready), openrouter (not_ready), typesafe (not_ready)): every message escalates to the bridge model
```

(`helm doctor --json` prints `{ "ok": …, "checks": […] }`.) It exits 1 on any `✗`.

`/helm-doctor` runs inside the bridge and reports what the bridge itself sees:

```text
Helm doctor
mode: tui · HELM_HOME /tmp/hd.CQ3y
connection: connected · socket /tmp/hd.CQ3y/run/helm.sock
helmd 0.1.0 pid 84258 · up 1s · events head 1
captains 3 · threads 10 · running 6 · processes 0
router: minConfidence 0.7 · minMargin 0.2 · timeout 3000 ms
bridge: events cursor 1
classifier: none available; messages without an @address go to the bridge model
  cloudflare-workers-ai/@cf/cloudflare/clef-flash: no-credentials
  cloudflare-workers-ai/@cf/cloudflare/clef: no-credentials
  openrouter/cloudflare/clef: no-credentials
  typesafe/jev-latest: no-credentials
(/helm-doctor --live makes one classifier call)
```

(From the fixture daemon.) If `helmd` is unreachable, the third line is
`helmd: NOT CONNECTED (<reason>)`. Candidate statuses: `available`, `no-credentials`,
`unknown-model` (not in Pi's catalog), `invalid` (not `provider/id`).

| Symptom | Likely cause and fix |
| --- | --- |
| `helm: could not find the pi binary …` | No `pi` on `PATH` (or only one inside `node_modules`, which is skipped). Install Pi, or set `HELM_PI_BIN` or `pi.command`. |
| `helm doctor` says `✗ model …` | The model isn't in `pi --list-models`: misspelled in `config.json`, or no credentials for its provider (`pi auth login <provider>`). |
| `could not start helmd` / `helm daemon start` fails | Read `helm daemon logs`. Common: socket path over the limit (macOS: 103 bytes). `helm doctor` flags it; set `HELM_SOCKET` to a short path or use a shorter `HELM_HOME`. Another `helmd` already running for this home is not an error. |
| Widget says `offline` or `reconnecting · as of …` | `helmd` is down. The bridge tries to start it again before every reconnect; `helm daemon start` and `helm daemon logs` otherwise. After it is back, `/reload` redraws. |
| I stopped `helmd` and it came back | The bridge was still open and restarted it. Quit the bridge first. |
| Every message, even obvious ones, is slow and goes through the bridge model | No classifier (the default). Address captains with `@alias`, or [set one up](#the-clef-classifier-through-cloudflare-ai-gateway). `/helm-doctor` says which candidate is missing credentials. |
| A message went to the wrong captain | `/reroute <captain>`. To prevent it: address it, sharpen the captains' purposes (ask the bridge to update them), and let the classifier learn from corrections. |
| `/captain new … --dir ~/code/x` fails: "projectDir must be an absolute path" | `~` is not expanded. Write the full path. |
| A captain answered "(the captain ended its turn without a reply; …)" or an empty reply | The model ended a turn with tool calls only (seen on Haiku). `helm digest <captain>` shows its state; ask again. |
| A thread shows `✗` / state `error` | A provider error after Pi's retries (for example `overloaded (529)`), a crash, or a timeout. Nothing restarts it automatically: send it (or its captain) a message. Details: `/thread <id>`, `helm threads <captain> --state error`, `helm daemon logs`. A captain's own error also shows a notice "stopped with an error … Send it a message to retry." |
| Work is slow, threads show `idle (queued)` | You are at `limits.maxRunningThreads`. `helm status` shows "waiting". Raise it, or wait. |
| `crew_start` fails with "has 12 crew threads (limit 12)" | Archive finished crew threads (or ask the captain to), or raise `limits.maxCrewPerCaptain`. |
| A crew thread is stuck in `needs_input` | It asked its captain; the captain may have passed it on as a needs-you item. Answer it, or message the thread in `/helm`. |
| The captain keeps waking itself and spending | See the loop guard under [Crew threads](#limits-queues-and-guards); look at `helm daemon logs`; stop it with `/to <captain> !interrupt stop what you are doing`, or select it in `/helm` and press `s`. |
| My config change did nothing | `helmd` reads config at start. Quit the bridge, `helm daemon stop`, `helm`. Per-captain models never follow `config.json` after creation. `helm doctor` warns only about values of the wrong type, not about misspelled keys or an invalid `bridgeThinking`. |
| `git worktree` errors, `branch already exists` | A previous run left `helm/<captain>/<slug>` or its worktree. Use the cleanup commands under [Crew threads](#the-threads-life); `git worktree prune`. |
| A `helm send` message came out shorter than I typed, or an "Unknown option" error | Words starting with `-` were parsed as `helm`'s own flags. Use `helm send <captain> -- <text>` or pipe the text through `-`. |
| Lines like "MCP servers need attention" appear in the bridge | That is Pi, from your own MCP setup, not Helm. |

Where to look: `helm daemon logs -f` (the supervisor logs every child start, crash and
decision), `~/.helm/routing.jsonl` for routing, `/thread <id>` and `/helm` for what a thread
did, the session files for everything.

If you need to report a problem: `helm doctor --json`, the last lines of `helmd.log`, and
the `routing.jsonl` record for the message.

## Known limits

Most were found by the people who built Helm and are open. None is hidden by the interface, so
you may meet them:

- **The Clef classifier has never answered a live request** (see
  [setup](#the-clef-classifier-through-cloudflare-ai-gateway)). Routing without it, by `@address`
  and the bridge model, is the verified path.
- **Only Anthropic models, and only macOS, have been run end to end.** Verified live: the bridge
  (Sonnet 5.5, Haiku 4.5), Opus 5.5 captains and crew, Haiku 4.5 captains for one small task.
  Other providers, Linux and Windows are untested; the daemon uses a Unix socket and `git`.
- **Weaker captain models** (Haiku 4.5) disobey reserved decisions and over-report more than Opus;
  the prompts were tightened after those runs and re-tested once. A captain forwarding a crew
  question to you (`ask_captain` → needs-you) was not run on Opus.
- **`helm open` on a thread that is mid-turn aborts the turn.** If it was a captain reading a
  crew report, the report is in its session but it never acted on it.
- **A captain's reply to a crew report is shown in the bridge only if its needs-you list
  changed.** So "merged" after you approve a merge appears in the digest and widget, not as a
  message. This is the design; watch whether you miss it.
- **`helm_route` can refuse more often than needed.** Escalations the bridge model answers itself
  without routing stay open, and a later routing call without a message id is then refused (the
  refusal lists the ids).
- A retry of exactly one kind of send, one that Pi refused, after a `helmd` restart, could
  deliver it twice.
- The bridge's footer status keeps the last routing line (`→ API · started`) after `/reroute`.
- No per-captain model, thinking or limit changes from the bridge or CLI (see
  [above](#per-captain-model-thinking-and-limits)); no per-captain `AGENTS.md` model table sync.
- No log rotation for `events.jsonl`, `routing.jsonl` and `helmd.log`.
- `helmd` is not a login service; there are no desktop notifications.
- Worktrees hold tracked files only; `node_modules` and `.env` are not carried over.
- `helm send` and a few output strings have the rough edges noted in
  [The `helm` command](#the-helm-command).
