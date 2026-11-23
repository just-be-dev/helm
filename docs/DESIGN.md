# Helm: design

Helm is a meta-orchestrator built on [Pi](https://pi.dev). You talk in one Pi thread, the
**bridge**. Each message is routed to a **captain**: a long-lived Pi agent that owns one area
of work, starts **crew threads** to do it, reads their reports, and tells you only what needs
you. A **digest** above the editor summarizes all work in progress at a very high level.

It is modeled on [Capy Captains](https://docs.capy.ai/captains) and
[Amp Spaces](https://ampcode.com/news/spaces). It is driven from Pi itself and does not depend
on any other app.

This document is the contract for the build. Where it says **verify**, the implementer must
check the claim against the installed Pi (`pi --version`, the docs under the Pi install's
`docs/`, and the package's `.d.ts` files) and update this document if Pi differs.

## Terms

| Term | Meaning |
| --- | --- |
| Bridge | The one Pi session you type in. Runs the Helm extension in the `bridge` role. |
| Captain | A long-lived Pi session that coordinates one area or feature. Never does the work itself unless its rules say so. |
| Crew thread | A full Pi session a captain started for one piece of work. |
| Thread | A captain or a crew thread: one Pi session file plus Helm metadata. |
| Drive | A captain's folder of rules, plan, digest, and reports. |
| Digest | Per captain: a headline, what needs you, what is in progress, what is done. Global: the roll-up of all captains. |
| `helmd` | The supervisor daemon. Owns all threads and state. |

## Architecture

```text
 you
  │  one thread
┌─▼──────────────────────────── pi (TUI) ─────────────────────────────┐
│ Helm extension, role = bridge                                       │
│  input hook ─► router: address ─► classifier ─► escalate to model   │
│  digest widget · /digest · /helm dashboard · captain replies        │
└─┬───────────────────────────────────────────────────────────────────┘
  │ JSON-RPC over ~/.helm/run/helm.sock (requests + event stream)
┌─▼──────────────────────────── helmd ────────────────────────────────┐
│ registry · drives · digests · event log · worktrees · scheduler     │
│ one `pi --mode rpc` child per thread with work to do                │
└─┬──────────────────────────┬────────────────────────────────────────┘
  │ Pi RPC (stdio)           │ Pi RPC (stdio)
┌─▼────────────────────┐   ┌─▼────────────────────┐
│ captain (pi child)   │   │ crew thread (pi child)│  each child loads the Helm
│ role = captain       │   │ role = crew           │  extension and calls helmd
│ tools: crew_*, digest│   │ CREW.md rules, report │  over the same socket
└──────────────────────┘   └───────────────────────┘
```

Three kinds of process, one package:

1. **`helmd`**, a plain Node program with no TUI. It is the only writer of Helm state. It
   starts, feeds, and stops Pi children through its own JSONL client for Pi's RPC protocol
   (`src/pi-child/`). The bridge starts it on demand, detached, and it keeps running when the
   bridge closes, so captains and crew keep working.

   *Verified in WP1:* Pi 1.5.2 exports `RpcClient`, but it does not fit: it spawns
   `node <cliPath>`, so it cannot run the installed `pi` (a compiled Bun binary); it has no way
   to answer extension UI dialogs; it copies the child's stderr to ours; and `stop()` sends
   SIGTERM with a 1 s SIGKILL deadline instead of Pi's orderly stdin-EOF shutdown. Helm speaks
   the same wire format itself and only uses Pi's exported *types* (`JsonAgentSessionEvent`,
   `RpcExtensionUIRequest`), so helmd has no runtime dependency on the Pi package.
2. **The Helm Pi extension**, one entry point with three roles chosen by `HELM_ROLE`
   (`bridge`, `captain`, `crew`). With no role it registers nothing, so installing the package
   globally does not change ordinary Pi sessions.
3. **The `helm` launcher**, which opens the bridge: it starts Pi with `HELM_ROLE=bridge`,
   the bridge's working directory (`~/.helm/bridge`), and continues the bridge session, so
   there is always one thread. It also has subcommands for scripts (`helm status`,
   `helm digest`, `helm send`, `helm daemon`, `helm doctor`, `helm open <thread>`).

### Why a daemon

Captains are long-lived. If the supervisor lived in the bridge's Pi process, closing the
terminal or running `/reload` would stop every thread. With `helmd`, the bridge is a client:
it can restart, and a second client (the `helm` CLI) can read the same state.

### Why Pi RPC children

Each thread is an ordinary persisted Pi session, run as `pi --mode rpc --session <file>` in
the thread's working directory (*verified:* `--session <path>` with a path that does not exist
yet creates the session at exactly that path on the first message; a second process with the
same path continues it). This gives process isolation, real parallelism, steering and
abort, and the user's normal Pi setup (extensions, skills, subagents, MCP) in every thread. A
thread with nothing to do has no process: `helmd` stops idle children after
`limits.idleStopSeconds` and starts them again when a message arrives. Because threads are
normal session files, `helm open <thread>` can hand one to an interactive Pi.

## State on disk

`HELM_HOME` defaults to `~/.helm`.

```text
~/.helm/
  config.json               user configuration (see Configuration)
  DIGEST.md                 global digest, rendered by helmd
  events.jsonl              append-only event log, each event has a monotonic seq
  routing.jsonl             routing decisions and corrections
  run/helm.sock             JSON-RPC socket, mode 0600
  run/helmd.pid, run/helmd.log   single-instance lock (pid), daemon log
  bridge/                   working directory of the bridge
  bridge/sessions/          session dir of the bridge (`pi --session-dir`)
  captains/<slug>/
    captain.json            id, name, alias, purpose, project dir, models, limits, state
    schedules.json          the captain's schedules (WP1 addition: the scheduler needs them on disk)
    drive/
      AGENTS.md             the captain's own rules (models to use, what needs approval)
      CREW.md               rules every crew thread reads on every turn
      NOTES.md              the captain's plan and working notes
      DIGEST.md             rendered from the captain's structured digest
      digest.json           the structured digest (source of truth)
      skills/  reports/  handoffs/
    threads/<thread-id>.json   thread metadata
    sessions/<thread-id>.jsonl Pi session files of the captain and its crew
    pending/<thread-id>.json   messages not yet inside a Pi process (WP2, see Supervisor)
  worktrees/<captain-slug>/<thread-slug>/   git worktrees of crew threads (scratch dirs
                            for crew of a captain without a project)
  deleted/<slug>-<time>/    a deleted captain's directory (threads are never deleted)
```

Writes are atomic (write to a temp file, then rename). `helmd` rebuilds its in-memory
registry from these files on start. A thread that was `running` when `helmd` stopped is
marked `interrupted`, and its captain is told on the next start (see Supervisor).

Thread ids: crew threads are `<captain-slug>-<n>` (`board-12`); a captain's own thread is
`<captain-slug>-captain`. The Drive's `AGENTS.md`, `CREW.md`, and `NOTES.md` are created from
the templates in `src/extension/captain/templates/` (`{{name}}`, `{{purpose}}`, model
placeholders) and never overwritten afterwards.

## Data model

```ts
type ThreadState = "idle" | "running" | "needs_input" | "interrupted" | "error" | "stopped" | "archived";

interface Captain {
  id: string;            // slug, unique
  name: string;          // display name
  alias?: string;        // short name for addressing, e.g. "mob"
  purpose: string;       // one or two sentences; the router's main signal
  projectDir?: string;   // crew threads start from this directory
  model: ModelRef;       // the captain's own model
  crewModels: CrewModelPolicy;
  threadId: string;      // the captain's own thread
  state: "active" | "archived";
  createdAt: string; updatedAt: string;
}

interface Thread {
  id: string;            // e.g. "board-12"
  captainId: string;
  role: "captain" | "crew";
  name: string;          // short, human
  task?: string;         // the first message (crew)
  cwd: string;
  worktree?: { path: string; branch: string; baseBranch: string; repo: string };
  model: ModelRef; thinking: ThinkingLevel;
  sessionFile: string;
  state: ThreadState;
  lastReply?: string;    // final assistant text of the last turn, truncated
  needs?: string;        // what it waits on, when needs_input
  usage: { turns: number; inputTokens: number; outputTokens: number; costUsd: number };
  createdAt: string; updatedAt: string;
}

interface Digest {        // per captain
  headline: string;       // one line, at most 100 characters
  needsYou: DigestItem[]; // decisions and blockers that are the user's
  inProgress: DigestItem[];
  done: DigestItem[];     // recent; helmd trims to the last 10
  updatedAt: string;
}
interface DigestItem { id: string; text: string; threadId?: string; link?: string }

interface ModelRef { provider: string; id: string }
interface CrewModelPolicy { coding: ModelRef; simple: ModelRef; trivial: ModelRef }
```

## The router

The top-level orchestrator is a loop, not an agent. The bridge extension handles Pi's `input`
event for every message you type and decides in this order. The first step that decides
wins.

1. **Commands.** Pi runs `/…` extension commands before `input` fires.
2. **Explicit address.** `@board fix the flaky e2e test` or `captain=Board …` goes to that
   captain. Matching accepts the alias, the slug, the start of the name, or a whole word of
   it; more than one match asks you to pick. A leading `!queue` or `!steer` sets the delivery
   mode; the default interrupts nothing and queues behind the captain's current turn (see
   Delivery).
3. **Classifier.** One call to a classifier model (Cloudflare **Clef** by default, see
   Classifier) with the message, the captains (name, purpose, headline, open needs-you items),
   which captain spoke last and when, and recent corrections. The question is a `choice` whose
   labels are the captain ids plus `helm` (about Helm itself, status across captains, or
   managing captains) and `unclear` (fits no captain, or could fit several). The message goes
   to the top captain when its probability is at least `router.minConfidence` (default 0.7)
   and leads the runner-up by at least `router.minMargin` (default 0.2). Then the handler
   returns `handled`: no bridge model turn runs.
4. **Escalation.** Otherwise the handler returns `continue` and the bridge's own model takes
   the turn, with the classifier's probabilities attached as a hint. It has tools to route the
   message, create or change captains, read digests and threads, and ask you. This also
   covers: no captains yet, classifier unavailable or slower than `router.timeoutMs`
   (default 3000), and anything addressed to Helm itself.

Every decision is appended to `routing.jsonl` (time, message, probabilities, decision, step
that decided). `/reroute <captain>` moves your last message to another captain and records a
correction; the last corrections are passed to the classifier as examples.

The bridge shows each routed message with a line such as `→ Board  (clef 0.93)` and each
captain reply under the captain's name. A reply appears in the bridge when it answers a
message you sent, or when the captain's needs-you list changed. Other captain turns (reading
crew reports, updating notes) stay out of the thread and only move the digest.

The bridge keeps the last event `seq` it has shown (as a custom session entry) and catches up
from `events.jsonl` when it starts, so nothing is lost while it was closed.

### Classifier

The router talks to an interface, not to a model:

```ts
interface RouteClassifier {
  readonly label: string; // e.g. "clef"
  classify(input: RouteInput, signal: AbortSignal): Promise<RouteScores | undefined>; // undefined = unavailable
}
```

The default implementation calls `ctx.modelRegistry.classify()` with the first available
model of `router.classifiers` in `config.json`. The default list is Cloudflare Clef, then
TypeSafe Jev where credentials exist:

```json
["cloudflare-workers-ai/@cf/cloudflare/clef-flash", "cloudflare-workers-ai/@cf/cloudflare/clef",
 "openrouter/cloudflare/clef", "typesafe/jev-latest"]
```

Requests to Clef go through **Cloudflare AI Gateway** when `CLOUDFLARE_GATEWAY_ID` is set
(with `CLOUDFLARE_API_KEY` and `CLOUDFLARE_ACCOUNT_ID`): Helm points the Workers AI provider
at the gateway's Workers AI endpoint
(`https://gateway.ai.cloudflare.com/v1/<account>/<gateway>/workers-ai`). **Verify** how Pi lets
an extension or `models.json` override that provider's base URL and that the classifier API
works through it; if Pi cannot, implement a small direct `fetch` classifier for the gateway
behind the same interface. `helm doctor` makes one live classifier call and reports which
model answered and through which endpoint.

*WP1 checked only* that `ModelRegistry.classify(model, context, options)` exists in Pi
1.5.2's typings; the gateway override and live behavior remain for WP3 to verify (this machine
has only Anthropic credentials).

No classifier credentials is a supported state: every message escalates to the bridge model.

## Captains

A captain is a Pi session with the `captain` role. It gets a system prompt addition
(what a captain is, its purpose, its Drive path, the model policy) and its Drive's `AGENTS.md`.
*Decided in WP1:* the captain module of the extension adds these in `before_agent_start`
(from `hello`'s `self`); helmd passes no prompt text, only the environment and
`-e <extension entry>`. Its first user message says what it is for; it writes that into its rules and
plan.

Captain tools (all call `helmd`):

| Tool | Does |
| --- | --- |
| `crew_start` | Start a crew thread: `name`, `task`, `kind` (`coding`, `simple`, `trivial`) or an explicit model, `thinking`, `worktree` (default true when the project is a git repo), `baseBranch`. |
| `crew_send` | Message a crew thread (`queue`, `steer`, or `interrupt`). |
| `crew_read` | A crew thread's state, last reply, and optionally its transcript since a seq. |
| `crew_list` | The crew with states. |
| `crew_stop`, `crew_archive` | Stop a turn; archive a finished thread (worktree is kept unless `removeWorktree`). |
| `digest_set` | Replace the captain's structured digest. `helmd` renders `DIGEST.md` and the global digest. |
| `needs_you` | Shortcut: add or resolve one needs-you item. |
| `schedule` | Wake the captain later or on a schedule with a task (interval or daily time). |
| `captain_list`, `captain_digest` | Read other captains' names, purposes, and digests (read-only). |

The captain edits `AGENTS.md`, `CREW.md`, and `NOTES.md` with its normal file tools.

**Reports.** When a crew thread's turn ends, errors, or needs input, `helmd` sends its captain
a report message: thread name and id, state, and the last reply (truncated, with a note to
use `crew_read` for more). Reports that arrive while the captain is busy are batched into one
message. The captain then updates its notes and digest, and steers or starts threads as
needed. *WP2:* batching does not use Pi `follow_up`: helmd holds reports while the captain's
run is going and sends them all as one message when it settles (any captain run, whatever
started it, takes every held report along). See Supervisor for the report loop guard.

**Model policy.** Defaults, overridable per captain and in `config.json`:

| Use | Model |
| --- | --- |
| Bridge (escalation, status questions) | `anthropic/claude-sonnet-5-5` |
| Captain | `anthropic/claude-opus-5-5` |
| Crew, `coding` | `anthropic/claude-opus-5-5` |
| Crew, `simple` (docs, mechanical edits, research, summaries) | `anthropic/claude-sonnet-5-5` |
| Crew, `trivial` (lookups, renames, formatting) | `anthropic/claude-haiku-5-5` |

## Crew threads

A crew thread is a full Pi session with the `crew` role. The extension injects the captain's
`CREW.md` into the system prompt on every turn (re-read each turn, so rule changes apply) and
adds two tools: `report` (leave a file in the Drive's `reports/`) and `ask_captain` (set the
thread to `needs_input` with a question). The final assistant message of a turn is the
report the captain receives. Crew threads cannot start Helm threads; they can use whatever
subagent tools the user's Pi already has.

For a git project, a crew thread works in its own worktree on branch
`helm/<captain>/<thread-slug>`, created from `baseBranch` (default: the project's current
branch). *WP2:* the thread slug is the slugified name, with `-<n>` appended when that branch
or directory already exists. When `projectDir` is a subdirectory of the repository, the
thread's `cwd` is the same subdirectory of the worktree. `thread.archive` keeps the worktree;
with `removeWorktree` it runs `git worktree remove` without `--force`, so uncommitted work makes
it fail (InvalidState, thread left `stopped`); the branch is never deleted. A project that
is not a git repository runs crew in the project directory; a captain without a project gets
a scratch directory per crew thread under `worktrees/<captain>/`.

Child Pi processes have no human at the keyboard. `helmd` answers extension UI dialogs from
children itself: it cancels them and tells the thread to use `ask_captain` instead.
*Verified in WP1* against Pi 1.5.2: `select`/`confirm`/`input`/`editor` arrive as
`extension_ui_request` records and block until an `extension_ui_response` with the same id;
`{"cancelled": true}` makes `confirm` return `false` and `select` return `undefined`.
`RpcPiChild` cancels by default (pluggable `dialogHandler`) and emits a `dialog` event with
the request and answer, which is where WP2 can tell the thread to use `ask_captain`.
Fire-and-forget records (`notify`, `setStatus`, `setWidget`, …) are emitted as `ui` events.

## Delivery

`captain.send` and `thread.send` take a mode:

| Mode | Idle thread | Running thread |
| --- | --- | --- |
| `queue` (default) | starts a turn | Pi `follow_up`: delivered when the current run finishes |
| `steer` | starts a turn | Pi `steer`: delivered after the current assistant turn and its tool calls |
| `interrupt` | starts a turn | abort the run, then start a turn with the message |

*Verified in WP2* against Pi 1.5.2 (`test/live/pi-rpc-semantics.live.ts`):

- Raw `steer` and `follow_up` commands sent to an **idle** child only queue: they return
  `queued`, start no run, and sit in Pi's queue until the next prompt. So helmd never uses
  them. It sends every message as `prompt` with `streamingBehavior` (`followUp` for `queue`,
  `steer` for `steer`): on an idle session that starts a run (`started`), on a running one it
  queues (`queued`) and the message is answered in the same run before one `agent_settled`.
  A prompt that races the end of a run is deferred by Pi and starts the next run (from
  Pi's source, not reproduced live); helmd attaches it to the run Pi starts.
- `agent_settled` (`aborted: true`) arrives before the `abort` response. `abort` keeps
  queued messages in Pi's queue (they would ride along with the next prompt); `clear_queue`
  returns them. So `interrupt` is: `clear_queue`, `abort`, `prompt` the new message, then
  re-send the cleared messages as follow-ups. `thread.stop` keeps the cleared messages for the
  thread's next run instead.
- A run's final text is only the last assistant message's text: when several messages are
  answered in one run, `captain.reply.text` answers the last one (`inReplyToAll` lists all).

## Supervisor

WP2's part of helmd (`src/daemon/supervisor/`), as built:

- **Children.** A thread gets a `pi --mode rpc --session <file>` child when it has work. The
  child runs in `Thread.cwd` (a captain's own thread runs in its Drive, so Pi also loads the
  Drive's `AGENTS.md` as a context file), with `--model`, `--thinking`, `--name "<name>
  (<id>)"`, `-e <Helm extension entry>`, `pi.extraArgs`, and the environment `HELM_ROLE`,
  `HELM_HOME`, `HELM_SOCKET`, `HELM_THREAD_ID`, `HELM_CAPTAIN_ID`, `HELM_TOKEN`. Default
  thinking: captain `medium`; crew by kind `coding` medium, `simple` low, `trivial` off.
- **Slots.** A thread holds one of `limits.maxRunningThreads` slots from the moment helmd
  starts a run (including starting the process) until it settles or the process dies.
  Messages queued into a running run need no slot. Without a free slot a message waits
  (`waiting`, `Thread.queuedSince`). When a slot frees, captain threads go first, then the
  waiter whose captain holds the fewest slots, then the longest waiting. A run Pi starts on its
  own (an extension, a racing prompt) is counted even above the limit.
- **Idle stop.** `limits.idleStopSeconds` after a run settles, the process is stopped; the
  thread stays `idle` and the next message starts a new process on the same session file.
  Changing a captain's model or thinking restarts its process before the next run.
- **Crashes and hangs.** A child that exits during a run ends it with `error` (the exit code
  and stderr tail in `Thread.error`); a crew thread's captain gets a report. helmd does not
  restart it on its own (no crash loops that cost money): the next message does. A run longer
  than 3 hours is aborted (`error`); a child silent for 10 minutes gets a `get_state` probe and
  is killed if it does not answer within 30 s. Both are supervisor options, not config. A
  child that cannot be started or refuses the prompt sets `error` and keeps the message.
- **No message is lost silently.** Each thread's waiting messages, messages carried over
  after a stop or crash, and a captain's held reports are saved to
  `captains/<slug>/pending/<thread-id>.json`. Messages queued into a running Pi are saved as
  in flight until Pi's `queue_update` shows them consumed; after helmd dies they are sent
  again (with the fake child, which emits no `queue_update`, possibly twice). After a run
  settles, helmd checks Pi's queue (`get_state`) and re-sends anything left stranded.
- **Reports and replies.** A crew run that settles (`idle`, `needs_input`, `error`) reports to
  its captain; aborted runs do not, and a stop reports only when the user (not the captain)
  stopped it. A captain run that settles without error publishes `captain.reply` with the
  user message ids it consumed (`inReplyTo`, `inReplyToAll`) and whether its needs-you list
  changed; an interrupted run's user messages carry over to the run that replaced it. A
  captain run that fails with no reply text publishes only `thread.state` `error`; aborted
  captain runs publish no `captain.reply`. Stopping, archiving, or deleting by helm itself
  (captain archive or delete) sends no report.
- **Report loop guard.** A crew report counts toward the guard when its run was triggered
  only by the captain and got nothing done: no tool calls (one assistant message), a repeat
  of its last report, or a failure (error, crash, start failure). After 3 such reports in a
  row from one thread, further ones do not wake the captain; they wait (marked) until
  something else wakes it. Any message from the user or a schedule, or a run that did work,
  resets the count. A captain is woken by reports alone at most 60 times an hour.
- **Dialogs.** Children's dialogs are cancelled; the first in a run is followed by a steer
  telling the thread to use `ask_captain` (crew) or `needs_you` (captain).
- **Restart.** On `daemon.started` helmd sends a report for each interrupted crew thread,
  wakes each interrupted captain with a note to continue, re-sends in-flight messages, and
  delivers everything that waited. On shutdown it refuses new messages (`Unavailable`), saves
  what waits, and stops every child (stdin EOF, then signals); runs cut short stay `running`
  on disk so the next start marks them `interrupted`.
- **Deleting a captain** stops and archives all its threads, removes worktrees only with
  `removeWorktrees`, and moves the captain's directory to `~/.helm/deleted/<slug>-<time>/`.
  Archiving a captain stops its threads (`running` ones become `stopped`); messages and
  reports for it wait until it is unarchived. `thread.archive` drops messages still waiting
  for the thread (logged). `thread.release` keeps the messages queued behind an aborted run
  and sends them, with everything that arrived meanwhile, on `thread.reclaim`; a reclaimed
  captain also gets the crew reports held while it was released.
- **Schedules** fire through the captain's normal delivery (`source: "schedule"`). After
  downtime a missed schedule fires once and its next time is computed from now. A `once`
  schedule in the past fires once, then is disabled.

## Digest

Each captain owns a structured digest (`digest_set`). `helmd` renders:

- `captains/<slug>/drive/DIGEST.md` per captain.
- `~/.helm/DIGEST.md` globally: one block per captain with its headline, counts of running
  and waiting threads, and its needs-you items; needs-you first.

No model call is needed for the roll-up. In the bridge:

- A **widget** above the editor shows the roll-up in a few lines and updates on events:

  ```text
  helm  3 captains · 5 running · 2 need you
  ⚑ Board       Inspector restyle merged; fixing e2e flake      2 running · needs you: merge #41?
  ● Warp agent  Codemode behind a flag; tests green             3 running
  ○ Gatekeeper  Design doc done                                 idle
  ```

- The footer status shows the counts.
- `/digest` prints the full global digest; `/digest <captain>` one captain's.
- `/helm` opens a dashboard overlay: captains, their crew, each thread's state and last
  reply, and a transcript tail; keys to message, stop, or archive.

To answer a needs-you item, reply in the bridge ("merge #41"); the router sends it to the
captain, which acts and drops the item.

## Bridge commands and tools

Commands: `/captain new|list|show|archive|unarchive|delete`, `/to <captain> <message>`,
`/reroute <captain>`, `/digest [captain]`, `/helm`, `/thread <id>`, `/helm-doctor`.

Tools for the bridge model (used only on escalation): `helm_route`, `helm_captain_create`,
`helm_captain_update`, `helm_captain_archive`, `helm_status`, `helm_digest`,
`helm_thread_read`. The bridge model is told to route and manage, and not to do project work
itself. Its file tools are limited to reading.

## helmd API

Newline-delimited JSON-RPC 2.0 over the Unix socket. A connection identifies itself first
with `hello { role, protocolVersion, threadId?, token? }`; roles are `bridge`, `cli`,
`captain`, `crew`. `helmd` gives each child a token in its environment (`HELM_TOKEN`) and
checks it with the thread id; the bridge and CLI need no token (the socket is mode 0600). For
children, the `hello` result includes `self { thread, captain, drivePath }`. Every method has
a list of allowed roles (`METHOD_ROLES`), enforced before the handler runs; handlers also
scope captain connections to their own captain and crew, and crew connections to their own
thread.

Methods: `hello`, `status`, `config.get`, `shutdown`,
`captain.create|list|get|update|archive|unarchive|delete|send`,
`thread.start|list|get|read|send|stop|archive|release|reclaim`, `crew.report|ask`, `digest.set|get|needsYou`,
`schedule.set|list|cancel`, `events.subscribe { sinceSeq }`, `events.unsubscribe`,
`routing.log|correct|recent`.

WP1 additions to the original list: `config.get` (the bridge and UI need router thresholds and
widget size), `crew.report` and `crew.ask` (the crew tools `report` and `ask_captain` write
Helm state, which only helmd may do), `events.unsubscribe`, and `routing.recent` (the
classifier's recent corrections), and `thread.release`/`thread.reclaim` (stop a thread's
Pi process and hold it, so `helm open <thread>` can use its session file without two writers;
messages wait until the CLI reclaims it). `status` also returns
usage totals for cost guardrails. `thread.read` takes Pi's session entry id as its transcript
cursor (`sinceEntryId`), not a Helm seq: entry ids are Pi's durable cursors and helmd reads the
transcript straight from the session file.

Events (also the lines of `events.jsonl`): `thread.state`, `thread.reply`, `captain.reply`
(with `inReplyToUser`, `inReplyTo`, `needsYouChanged`), `captain.message`, `digest.changed`,
`captain.changed`, `thread.created`, `thread.report`, `thread.archived`, `schedule.fired`,
`daemon.started` (with the threads marked `interrupted`), `daemon.stopping`. Each has `seq`,
`time`, and, when it concerns one, `captainId` and `threadId`. `events.subscribe` returns
`{ subscriptionId, headSeq, replayCount }`, then pushes the replay and live events as
notifications `{"method":"event","params":{"subscriptionId","event"}}`.

The exact TypeScript types live in `src/protocol/` and are the contract between the daemon
and the extension. Error codes are in `src/protocol/errors.ts` (`NotImplemented`,
`Unauthorized`, `Forbidden`, `NotFound`, `Conflict`, `InvalidState`, `LimitReached`,
`PiError`, `Unavailable`, `VersionMismatch`, plus the JSON-RPC standard codes).

## Configuration

`~/.helm/config.json`, all optional:

```json
{
  "models": {
    "bridge": "anthropic/claude-sonnet-5-5",
    "captain": "anthropic/claude-opus-5-5",
    "crew": { "coding": "anthropic/claude-opus-5-5", "simple": "anthropic/claude-sonnet-5-5", "trivial": "anthropic/claude-haiku-5-5" }
  },
  "router": { "classifiers": ["…"], "minConfidence": 0.7, "minMargin": 0.2, "timeoutMs": 3000 },
  "limits": { "maxRunningThreads": 6, "maxCrewPerCaptain": 12, "idleStopSeconds": 300 },
  "digest": { "widgetLines": 6 },
  "pi": { "command": "pi", "extraArgs": [] }
}
```

`maxRunningThreads` bounds cost: further turns wait in a queue. `router.maxCorrections`
(default 10) is how many recent corrections the classifier sees. `pi.command` is the Pi
binary helmd runs for children (`HELM_PI_BIN` overrides it) and `pi.extraArgs` are appended to
every child's command line. A field of the wrong type is ignored with a warning in the log;
helmd never refuses to start over config. *Verified:* the default models exist in Pi 1.5.2's
catalog (`pi --list-models anthropic`).

Environment: `HELM_HOME` (state dir), `HELM_SOCKET` (socket path override; macOS limits socket
paths to 103 bytes), `HELM_ROLE`, `HELM_THREAD_ID`, `HELM_CAPTAIN_ID`, `HELM_TOKEN` (set by
helmd for children), `HELM_PI_BIN`, `HELM_NODE` (Node binary for helmd when started from
inside Pi).

## Technology

- TypeScript, ES modules. Runtime code must run on plain Node 24 or later, because `helmd`
  and the `helm` launcher start outside any project toolchain. Do not use Bun-only APIs in
  runtime code. Decision (WP1): the source runs directly with Node's built-in type stripping
  (erasable TypeScript only, `.ts` import specifiers); `mise run build` emits `dist/` for npm
  installs, because Node does not strip types under `node_modules/`. See `AGENTS.md`.
- *Verified:* Pi itself is a compiled Bun binary (`process.versions.bun` is set inside
  extensions and `process.execPath` is `pi`), so the bridge starts helmd with `node` from PATH
  (or `HELM_NODE`), never with `process.execPath`. Pi loads the extension's `.ts` files,
  including `.ts` import specifiers and `import.meta.url`, without a build.
- mise pins the tools and defines the tasks; `mise run check` runs typecheck, lint, tests, and
  the format check.
- Tool parameter schemas use TypeBox, as Pi does.
- Few dependencies. `@earendil-works/pi-coding-agent` (peer + dev dependency) for the
  extension API and Pi's RPC types; helmd, the store, the client, and the CLI use only Node
  built-ins at runtime. Tests use `node:test`; Biome lints and formats.
- Tests do not call paid models by default. A fake Pi child and a fake classifier cover the
  logic. `mise run test:live` runs a small end-to-end test against the real `pi` with the
  cheapest model.

## Out of scope for the first version

Sharing and access control, cloud machines, Slack, a public HTTP API, and pull-request
tracking. The socket API and the `helm` CLI are the integration points for those later.
