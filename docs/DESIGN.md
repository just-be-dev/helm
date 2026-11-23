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

| Term        | Meaning                                                                                                           |
| ----------- | ----------------------------------------------------------------------------------------------------------------- |
| Bridge      | The one Pi session you type in. Runs the Helm extension in the `bridge` role.                                     |
| Captain     | A long-lived Pi session that coordinates one area or feature. Never does the work itself unless its rules say so. |
| Crew thread | A full Pi session a captain started for one piece of work.                                                        |
| Thread      | A captain or a crew thread: one Pi session file plus Helm metadata.                                               |
| Drive       | A captain's folder of rules, plan, digest, and reports.                                                           |
| Digest      | Per captain: a headline, what needs you, what is in progress, what is done. Global: the roll-up of all captains.  |
| `helmd`     | The supervisor daemon. Owns all threads and state.                                                                |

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
   starts, feeds, and stops Pi children through Pi's exported `RpcClient` (**verify** the
   export and its surface in `@earendil-works/pi-coding-agent`). The bridge starts it on
   demand, detached, and it keeps running when the bridge closes, so captains and crew keep
   working.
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
the thread's working directory. This gives process isolation, real parallelism, steering and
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
  run/helmd.pid, run/helmd.log
  bridge/                   working directory and session dir of the bridge
  captains/<slug>/
    captain.json            id, name, alias, purpose, project dir, models, limits, state
    drive/
      AGENTS.md             the captain's own rules (models to use, what needs approval)
      CREW.md               rules every crew thread reads on every turn
      NOTES.md              the captain's plan and working notes
      DIGEST.md             rendered from the captain's structured digest
      digest.json           the structured digest (source of truth)
      skills/  reports/  handoffs/
    threads/<thread-id>.json   thread metadata
    sessions/               Pi session files of the captain and its crew
  worktrees/<captain-slug>/<thread-slug>/   git worktrees of crew threads
```

Writes are atomic (write to a temp file, then rename). `helmd` rebuilds its in-memory
registry from these files on start. A thread that was `running` when `helmd` stopped is
marked `interrupted`, and its captain is told on the next start.

## Data model

```ts
type ThreadState = "idle" | "running" | "needs_input" | "interrupted" | "error" | "stopped" | "archived";

interface Captain {
	id: string; // slug, unique
	name: string; // display name
	alias?: string; // short name for addressing, e.g. "mob"
	purpose: string; // one or two sentences; the router's main signal
	projectDir?: string; // crew threads start from this directory
	model: ModelRef; // the captain's own model
	crewModels: CrewModelPolicy;
	threadId: string; // the captain's own thread
	state: "active" | "archived";
	createdAt: string;
	updatedAt: string;
}

interface Thread {
	id: string; // e.g. "board-12"
	captainId: string;
	role: "captain" | "crew";
	name: string; // short, human
	task?: string; // the first message (crew)
	cwd: string;
	worktree?: { path: string; branch: string; baseBranch: string; repo: string };
	model: ModelRef;
	thinking: ThinkingLevel;
	sessionFile: string;
	state: ThreadState;
	lastReply?: string; // final assistant text of the last turn, truncated
	needs?: string; // what it waits on, when needs_input
	usage: { turns: number; inputTokens: number; outputTokens: number; costUsd: number };
	createdAt: string;
	updatedAt: string;
}

interface Digest {
	// per captain
	headline: string; // one line, at most 100 characters
	needsYou: DigestItem[]; // decisions and blockers that are the user's
	inProgress: DigestItem[];
	done: DigestItem[]; // recent; helmd trims to the last 10
	updatedAt: string;
}
interface DigestItem {
	id: string;
	text: string;
	threadId?: string;
	link?: string;
}

interface ModelRef {
	provider: string;
	id: string;
}
interface CrewModelPolicy {
	coding: ModelRef;
	simple: ModelRef;
	trivial: ModelRef;
}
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
[
	"cloudflare-workers-ai/@cf/cloudflare/clef-flash",
	"cloudflare-workers-ai/@cf/cloudflare/clef",
	"openrouter/cloudflare/clef",
	"typesafe/jev-latest"
]
```

Requests to Clef go through **Cloudflare AI Gateway** when `CLOUDFLARE_GATEWAY_ID` is set
(with `CLOUDFLARE_API_KEY` and `CLOUDFLARE_ACCOUNT_ID`): Helm points the Workers AI provider
at the gateway's Workers AI endpoint
(`https://gateway.ai.cloudflare.com/v1/<account>/<gateway>/workers-ai`). **Verify** how Pi lets
an extension or `models.json` override that provider's base URL and that the classifier API
works through it; if Pi cannot, implement a small direct `fetch` classifier for the gateway
behind the same interface. `helm doctor` makes one live classifier call and reports which
model answered and through which endpoint.

No classifier credentials is a supported state: every message escalates to the bridge model.

## Captains

A captain is a Pi session with the `captain` role. `helmd` gives it a system prompt addition
(what a captain is, its purpose, its Drive path, the model policy) and loads `AGENTS.md` from
its Drive. Its first user message says what it is for; it writes that into its rules and
plan.

Captain tools (all call `helmd`):

| Tool                             | Does                                                                                                                                                                                  |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `crew_start`                     | Start a crew thread: `name`, `task`, `kind` (`coding`, `simple`, `trivial`) or an explicit model, `thinking`, `worktree` (default true when the project is a git repo), `baseBranch`. |
| `crew_send`                      | Message a crew thread (`queue`, `steer`, or `interrupt`).                                                                                                                             |
| `crew_read`                      | A crew thread's state, last reply, and optionally its transcript since a seq.                                                                                                         |
| `crew_list`                      | The crew with states.                                                                                                                                                                 |
| `crew_stop`, `crew_archive`      | Stop a turn; archive a finished thread (worktree is kept unless `removeWorktree`).                                                                                                    |
| `digest_set`                     | Replace the captain's structured digest. `helmd` renders `DIGEST.md` and the global digest.                                                                                           |
| `needs_you`                      | Shortcut: add or resolve one needs-you item.                                                                                                                                          |
| `schedule`                       | Wake the captain later or on a schedule with a task (interval or daily time).                                                                                                         |
| `captain_list`, `captain_digest` | Read other captains' names, purposes, and digests (read-only).                                                                                                                        |

The captain edits `AGENTS.md`, `CREW.md`, and `NOTES.md` with its normal file tools.

**Reports.** When a crew thread's turn ends, errors, or needs input, `helmd` sends its captain
a report message: thread name and id, state, and the last reply (truncated, with a note to
use `crew_read` for more). Reports that arrive while the captain is busy are batched into one
follow-up message. The captain then updates its notes and digest, and steers or starts
threads as needed.

**Model policy.** Defaults, overridable per captain and in `config.json`:

| Use                                                          | Model                         |
| ------------------------------------------------------------ | ----------------------------- |
| Bridge (escalation, status questions)                        | `anthropic/claude-sonnet-5-5` |
| Captain                                                      | `anthropic/claude-opus-5-5`   |
| Crew, `coding`                                               | `anthropic/claude-opus-5-5`   |
| Crew, `simple` (docs, mechanical edits, research, summaries) | `anthropic/claude-sonnet-5-5` |
| Crew, `trivial` (lookups, renames, formatting)               | `anthropic/claude-haiku-5-5`  |

## Crew threads

A crew thread is a full Pi session with the `crew` role. The extension injects the captain's
`CREW.md` into the system prompt on every turn (re-read each turn, so rule changes apply) and
adds two tools: `report` (leave a file in the Drive's `reports/`) and `ask_captain` (set the
thread to `needs_input` with a question). The final assistant message of a turn is the
report the captain receives. Crew threads cannot start Helm threads; they can use whatever
subagent tools the user's Pi already has.

For a git project, a crew thread works in its own worktree on branch
`helm/<captain>/<thread-slug>`, created from `baseBranch` (default: the project's current
branch).

Child Pi processes have no human at the keyboard. `helmd` answers extension UI dialogs from
children itself: it cancels them and tells the thread to use `ask_captain` instead
(**verify** the RPC extension UI records).

## Delivery

`captain.send` and `thread.send` take a mode:

| Mode              | Idle thread   | Running thread                                                            |
| ----------------- | ------------- | ------------------------------------------------------------------------- |
| `queue` (default) | starts a turn | Pi `follow_up`: delivered when the current run finishes                   |
| `steer`           | starts a turn | Pi `steer`: delivered after the current assistant turn and its tool calls |
| `interrupt`       | starts a turn | abort the run, then start a turn with the message                         |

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
with `hello { role, threadId?, token? }`; `helmd` gives each child a token in its environment
and rejects captain-only methods from crew threads.

Methods: `status`, `captain.create|list|get|update|archive|unarchive|delete|send`,
`thread.start|list|get|read|send|stop|archive`, `digest.set|get|needsYou`,
`schedule.set|list|cancel`, `events.subscribe { sinceSeq }`, `routing.log|correct`,
`shutdown`.

Events (also the lines of `events.jsonl`): `thread.state`, `thread.reply`, `captain.reply`
(with `inReplyToUser`), `digest.changed`, `captain.changed`, `thread.created`,
`thread.archived`, `schedule.fired`.

The exact TypeScript types live in `src/protocol/` and are the contract between the daemon
and the extension.

## Configuration

`~/.helm/config.json`, all optional:

```json
{
	"models": {
		"bridge": "anthropic/claude-sonnet-5-5",
		"captain": "anthropic/claude-opus-5-5",
		"crew": {
			"coding": "anthropic/claude-opus-5-5",
			"simple": "anthropic/claude-sonnet-5-5",
			"trivial": "anthropic/claude-haiku-5-5"
		}
	},
	"router": { "classifiers": ["…"], "minConfidence": 0.7, "minMargin": 0.2, "timeoutMs": 3000 },
	"limits": { "maxRunningThreads": 6, "maxCrewPerCaptain": 12, "idleStopSeconds": 300 },
	"digest": { "widgetLines": 6 }
}
```

`maxRunningThreads` bounds cost: further turns wait in a queue.

## Technology

- TypeScript, ES modules. Runtime code must run on plain Node 24 or later, because `helmd`
  and the `helm` launcher start outside any project toolchain. Do not use Bun-only APIs in
  runtime code.
- mise pins the tools and defines the tasks; `mise run check` runs typecheck, lint, tests, and
  the format check.
- Tool parameter schemas use TypeBox, as Pi does.
- Few dependencies. `@earendil-works/pi-coding-agent` for `RpcClient` and the extension types.
- Tests do not call paid models by default. A fake Pi child and a fake classifier cover the
  logic. `mise run test:live` runs a small end-to-end test against the real `pi` with the
  cheapest model.

## Out of scope for the first version

Sharing and access control, cloud machines, Slack, a public HTTP API, and pull-request
tracking. The socket API and the `helm` CLI are the integration points for those later.
