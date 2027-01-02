# Helm: design

Helm is a meta-orchestrator built on [Pi](https://pi.dev). You talk in one Pi thread, the
**Orchestrator**. Each message is routed to a **agent**: a long-lived Pi agent that owns one area
of work, starts **threads** to do it, reads their reports, and tells you only what needs
you. A **digest** above the editor summarizes all work in progress at a very high level.

It is modeled on [Capy Agents](https://docs.capy.ai/agents) and
[Amp Spaces](https://ampcode.com/news/spaces). It is driven from Pi itself and does not depend
on any other app.

This document is the contract for the build. Where it says **verify**, the implementer must
check the claim against the installed Pi (`pi --version`, the docs under the Pi install's
`docs/`, and the package's `.d.ts` files) and update this document if Pi differs.

## Terms

| Term | Meaning |
| --- | --- |
| Orchestrator | The one Pi session you type in. Runs the Helm extension in the `dispatch` role. |
| Agent | A long-lived Pi session that coordinates one area or feature. Never does the work itself unless its rules say so. |
| Thread | One Pi session file plus Helm metadata: an agent's own thread (`<agent>-agent`), or one an agent started for a piece of work (`<agent>-<n>`). "Thread" without more usually means the second kind. |
| Drive | An agent's folder of rules, plan, digest, and reports. |
| Digest | Per agent: a headline, what needs you, what is in progress, what is done. Global: the roll-up of all agents. |
| `helmd` | The supervisor daemon. Owns all threads and state. |

**Renamed.** Agents were called *captains* and threads they start *crew threads* until protocol v2
(docs/design/agents-rename.md). helmd migrates `~/.helm/captains/` to `agents/` on start and still
accepts v1 clients, the old CLI words (`helm captain`, `--captain`, `--max-crew`, `/captain`), old
config keys and environment variables, and old tool names in resumed sessions, for one release.

## Architecture

```text
 you
  │  one thread
┌─▼──────────────────────────── pi (TUI) ─────────────────────────────┐
│ Helm extension, role = dispatch                                     │
│  input hook ─► router: address ─► classifier ─► escalate to model   │
│  digest widget · /digest · /helm dashboard · agent replies        │
└─┬───────────────────────────────────────────────────────────────────┘
  │ JSON-RPC over ~/.helm/run/helm.sock (requests + event stream)
┌─▼──────────────────────────── helmd ────────────────────────────────┐
│ registry · drives · digests · event log · worktrees · scheduler     │
│ one `pi --mode rpc` child per thread with work to do                │
└─┬──────────────────────────┬────────────────────────────────────────┘
  │ Pi RPC (stdio)           │ Pi RPC (stdio)
┌─▼────────────────────┐   ┌─▼────────────────────┐
│ agent (pi child)   │   │ thread (pi child)│  each child loads the Helm
│ role = agent       │   │ role = thread           │  extension and calls helmd
│ tools: thread_*, digest│   │ THREADS.md rules, report │  over the same socket
└──────────────────────┘   └───────────────────────┘
```

Three kinds of process, one package:

1. **`helmd`**, a plain Node program with no TUI. It is the only writer of Helm state. It
   starts, feeds, and stops Pi children through its own JSONL client for Pi's RPC protocol
   (`src/pi-child/`). Orchestrator starts it on demand, detached, and it keeps running when
   Orchestrator closes, so agents and thread keep working.

   *Verified in WP1:* Pi 1.5.2 exports `RpcClient`, but it does not fit: it spawns
   `node <cliPath>`, so it cannot run the installed `pi` (a compiled Bun binary); it has no way
   to answer extension UI dialogs; it copies the child's stderr to ours; and `stop()` sends
   SIGTERM with a 1 s SIGKILL deadline instead of Pi's orderly stdin-EOF shutdown. Helm speaks
   the same wire format itself and only uses Pi's exported *types* (`JsonAgentSessionEvent`,
   `RpcExtensionUIRequest`), so helmd has no runtime dependency on the Pi package.
2. **The Helm Pi extension**, one entry point with three roles chosen by `HELM_ROLE`
   (`dispatch`, `agent`, `thread`). With no role it registers nothing, so installing the package
   globally does not change ordinary Pi sessions.
3. **The `helm` launcher**, which opens Orchestrator: it starts Pi with `HELM_ROLE=dispatch`,
   Orchestrator's working directory (`~/.helm/dispatch`), and continues the Orchestrator session, so
   there is always one thread. It also has subcommands for scripts (`helm status`,
   `helm digest`, `helm send`, `helm agents`, `helm agent set`, `helm threads`,
   `helm worktrees`, `helm daemon`, `helm doctor`, `helm open <thread>`). *WP9:* the read
   commands (`status`, `digest`, `agents`, `threads`, `worktrees`) never start helmd (that
   resumes interrupted work, which costs money); they exit 3 with "helmd is not running" or
   "helmd is stopped". `helm send` reads its options before or after the message, never inside
   it, and refuses a dash word in the middle instead of taking it as an option. `helm send` to a
   name that matches no agent creates one (see "Agents created on demand").

   *Verified in WP5* against Pi 1.5.2: the launcher runs
   `pi --session-dir ~/.helm/dispatch/sessions --continue --model <models.dispatch> -e <extension>
   [pi.extraArgs] [args after "helm --"]` in `~/.helm/dispatch`. `--continue` on an empty
   session directory creates the first session, and later runs continue the newest one (a
   second `helm` run remembered the first). `/new` inside Orchestrator therefore starts the
   thread that the next `helm` continues. *Decided in WP7:* that is allowed (it is how a user
   clears a long Orchestrator thread; agents live in helmd and are unaffected, and the new session
   lists open needs-you items), but in the TUI Orchestrator asks first (`session_before_switch`),
   saying the new thread replaces this one and pointing to `/compact`. The launcher starts helmd first (`ensureDaemon`) and
   sets `HELM_PI_BIN` to the `pi` it found, so helmd's children use the same Pi. It finds the
   real `pi` by skipping PATH entries inside `node_modules` (mise puts the dev dependency's
   `node_modules/.bin/pi` on PATH in a checkout). `bin/helm` runs `src/cli/main.ts` on plain
   Node 24, or `dist/cli/main.js` when installed under `node_modules`.

### Why a daemon

Agents are long-lived. If the supervisor lived in Orchestrator's Pi process, closing the
terminal or running `/reload` would stop every thread. With `helmd`, Orchestrator is a client:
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
  events.jsonl              append-only event log, each event has a monotonic seq (compacted, see below)
  routing.jsonl             routing decisions and corrections (compacted)
  events.1.jsonl, routing.1.jsonl   what the last compaction moved out (WP9)
  usage.jsonl               the usage ledger: spend per source, hour, model and kind (see helmd API, Usage)
  extra-usage.json          Claude extra usage per login: when it grew (see helmd API, Extra usage)
  run/helm.sock             JSON-RPC socket, mode 0600 (run/ is 0700, HELM_HOME itself 0700); under a
                            HELM_HOME too long for a socket path: /tmp/helm-<uid>/<hash>.sock
  run/helmd.pid, run/helmd.log   single-instance lock (pid), daemon log (run/helmd.1.log: previous part)
  run/main-moves.json       main's last tips per repository, and the notices about them (see Main moved under a thread)
  run/merges.json           merges the user picked that are not finished and told yet (see Merge on pick)
  run/usage-limits.json     last subscription limits and the waits after a refusal (src/daemon/usage/gate.ts)
  run/stopped               present while helmd is stopped on purpose (see Supervisor, Restart)
  run/app-crashes/          the app's own crash reports (written by the app, not helmd;
                            `blood/crash_log.blood`, guide "When the app crashes")
  dispatch/                   working directory of Orchestrator (`bridge/` in a home from before the rename)
  dispatch/sessions/          session dir of Orchestrator (`pi --session-dir`)
  agents/<slug>/
    agent.json            id, name, alias, purpose, project dir, models, limits, state
    ids.json                the highest task and thread number given out (see Thread ids)
    schedules.json          the agent's schedules (WP1 addition: the scheduler needs them on disk)
    needs-you-history.json  how needs-you items ended (`NeedsYouRecord`, newest 200; see Answering needs-you items)
    drive/
      AGENTS.md             the agent's own rules (models to use, what needs approval)
      THREADS.md               rules every thread reads on every turn
      NOTES.md              the agent's plan and working notes
      DIGEST.md             rendered from the agent's structured digest
      digest.json           the structured digest (source of truth)
      skills/  reports/  handoffs/
      artifacts/<artifact-id>/   published artifacts: artifact.json + v1.md, v2.md… (see Artifacts)
    outputs.json            files the agent's threads produced (see Artifacts, Output files)
    avatar.json             its pixel avatar `{ kind: "procedural", seed, traits? }` (missing: seed 0; see Avatar)
    threads/<thread-id>.json   thread metadata
    sessions/<thread-id>.jsonl Pi session files of the agent and its threads
    pending/<thread-id>.json   messages not yet inside a Pi process (WP2, see Supervisor)
  worktrees/<agent-slug>/<thread-slug>/   git worktrees of threads (scratch dirs
                            for thread of an agent without a project)
  attachments/<sha256>.<ext>   images of user messages, stored once by content (see Images)
  deleted/<slug>-<time>/    a deleted agent's directory (threads are never deleted)
```

Writes are atomic (write to a temp file, then rename). `helmd` rebuilds its in-memory
registry from these files on start. A thread that was `running` when `helmd` stopped is
marked `interrupted`, and its agent is told on the next start (see Supervisor).

*WP8:* `helm` and helmd create HELM_HOME 0700 and helmd chmods an existing one to 0700 at
start (it was 0755 when the `helm` launcher created it first, so every local user could read
transcripts and events). The pid lock only blocks a start when its live holder's command line
names helmd's entry (`daemon/main`): a pid file left by a crash whose pid an unrelated process
reused after a reboot used to stop helmd from ever starting. A routing.jsonl with a torn last
line gets the next record on a fresh line, as events.jsonl does.

*WP9, size limits* (`src/store/rotate.ts`): `events.jsonl` past 32 MB is compacted to its newest
whole lines of at most 8 MB, the older part written to `events.1.jsonl` (replacing it); also at
start, for a file from before. Keeping the tail in place keeps the seq going and the newest events
replayable. `EventLog.oldestSeq` is the first seq still in the file; `status` and
`events.subscribe` return it (`oldestSeq`, optional). A Orchestrator whose cursor is below `oldestSeq -
1` starts at the head like a new session and says that history was compacted, with the open
needs-you items. `routing.jsonl` is compacted the same way at 8 MB (keeps 2 MB, so recent
corrections and the decisions `routing.correct` looks up stay). `run/helmd.log` is copied to
`helmd.1.log` and truncated at 10 MB: copy-truncate, because helmd's stdout and stderr are an
O_APPEND descriptor on that file (`ensureDaemon`), which a rename would point at the archive.

Thread ids: threads are `<agent-slug>-<n>` (`board-12`); an agent's own thread is
`<agent-slug>-agent`. A task has its thread's id. An id is never given out twice: `Store.allocateIds`
saves the agent's counter (`ids.json`) before it returns, because `thread.start` asks git about the
repository between choosing the id and saving the thread, and a `task.plan` may run meanwhile. The
counter starts from the files in `tasks/`, `threads/` and `sessions/` when it is missing or behind,
also those that do not load. Ids in `deleted/` are skipped, so a new agent with a deleted one's name
does not repeat them. A refused start or plan leaves a gap. The store refuses (`Conflict`) to save a
task or thread over a different one with the same id. The Drive's `AGENTS.md`, `THREADS.md`, and `NOTES.md` are created from
the templates in `src/extension/agent/templates/` (`{{name}}`, `{{purpose}}`) and never
overwritten afterwards. *WP9:* `AGENTS.md` no longer copies the thread model table: models are the
agent's settings (`agent.json`, stated in its system prompt every run, changed with
`agent.update`); a copy in a file that looks editable went stale and did nothing when edited.

## Data model

```ts
type ThreadState = "idle" | "running" | "needs_input" | "interrupted" | "error" | "stopped" | "archived";

interface Agent {
  id: string;            // slug, unique
  name: string;          // display name
  alias?: string;        // short name for addressing, e.g. "mob"
  purpose: string;       // one or two sentences; the router's main signal
  projectDir?: string;   // threads start from this directory
  model: ModelRef;       // the agent's own model
  threadModels: ThreadModelPolicy;
  threadThinking?: ThreadThinking; // default thinking by kind; absent: config's
  threadId: string;      // the agent's own thread
  state: "active" | "archived";
  createdAt: string; updatedAt: string;
}

interface Thread {
  id: string;            // e.g. "board-12"
  agentId: string;
  role: "agent" | "thread";
  name: string;          // short, human
  task?: string;         // the first message (thread)
  cwd: string;
  worktree?: { path: string; branch: string; baseBranch: string; repo: string };
  worktreePending?: string; // since when its worktree is being made; absent once it is there
  startId?: string;      // the caller's id of the start; the same id again returns this thread
  model: ModelRef; thinking: ThinkingLevel;
  sessionFile: string;
  state: ThreadState;
  lastReply?: string;    // final assistant text of the last turn (a thread: see "Reports"), truncated
  needs?: string;        // what it waits on, when needs_input
  usage: { turns: number; inputTokens: number; outputTokens: number; costUsd: number };
  createdAt: string; updatedAt: string;
}

interface Digest {        // per agent
  headline: string;       // one line, at most 100 characters
  needsYou: DigestItem[]; // decisions and blockers that are the user's
  inProgress: DigestItem[];
  done: DigestItem[];     // recent, newest first; helmd keeps 10
  updatedAt: string;
}
interface DigestItem {
  id: string; text: string; threadId?: string; link?: string;
  // needs-you items only (all optional; see "Answering needs-you items"):
  options?: { label: string; description?: string }[]; // at most 6, labels unique
  allowText?: boolean;    // false: the user must pick an option
  askedAt?: string;       // set by helmd when the item first appears
  answer?: { option?: string; text?: string; answeredAt: string; messageId: string; by?: string }; // set by helmd
}

interface ModelRef { provider: string; id: string }
interface ThreadModelPolicy { coding: ModelRef; simple: ModelRef; trivial: ModelRef }
```

## The router

The top-level orchestrator is a loop, not an agent. The Orchestrator extension handles Pi's `input`
event for every message you type and decides in this order. The first step that decides
wins.

1. **Commands.** Pi runs `/…` extension commands before `input` fires.
2. **Explicit address.** `@board fix the flaky e2e test` or `agent=Board …` goes to that
   agent. Matching accepts the alias, the slug, the start of the name (two characters or
   more), or a whole word of it; more than one match asks you to pick. An `@word` that does not
   end at whitespace, `,` `:` `;` `!` `?` or the end of the text is ordinary text (*WP8:*
   `@types/node` was routed to an agent named "Types…"; `@board's` is text too). An `@name` or
   `agent=Name` that names no agent **creates** one (see "Agents created on demand" below);
   when that fails (the name matches an archived agent, helmd refuses) the message escalates
   with reason `unknown-agent`. `!queue` or
   `!steer` sets the delivery mode; the default interrupts nothing and queues behind the
   agent's current turn (see Delivery). *Verified in WP3:* in Pi's TUI a line that starts
   with `!` is a shell command and never reaches `input`, so the mode goes after the address
   there (`@board !steer stop that`); RPC hosts can use either order. *Mentions:* typing `@` at
   the start of a word anywhere in a message opens a list of agents in Orchestrator's editor (an autocomplete
   provider stacked on Pi's, `src/extension/dispatch/mentions.ts`) and in the app's composer
   (`blood/mention.blood`), filtered as you type and inserting
   `@<alias or id> `; when the router would not resolve what was typed, the last row says that
   sending creates the agent (or that the name is archived). Both lists accept everything
   `matchAgents` accepts, so the agent a send would reach is always listed. *Decided:* Pi's
   own `@` completion attaches files, so in the TUI the agents come first and Pi's file matches
   for the same prefix follow; an `@` glued to a word (`me@x`), inside backticks or a fence, or a
   path token (`@src/`) is left to Pi alone.
   **Mentions anywhere** (after the leading address, `readMentions` over `findMentions` in
   `split.ts`): without a leading address, an `@name` at any word start (mid-sentence, at the end,
   after punctuation or a newline, before a closing bracket or quote) addresses the message. It is
   not glued to a word, path or address before it (`me@ops.com`, `x/@ops`), not in code or a
   URL, and ends like an address. Only names that fit an active agent count; an unknown `@word`
   mid-text is plain text and creates nothing (a leading one still creates). One agent
   (mentioned once or more) routes as an address (step `address`, mode `queue` or a leading
   `!steer`/`!queue`), skipping the classifier, and the text is sent **as typed**: "can you ask
   @ops to rotate the keys" reads naturally to Ops, so nothing is stripped (only a leading address
   is). One name that fits several agents is `ambiguous-address` (the TUI asks which).
   *Decided:* mentions of two or more different agents mid-text escalate with reason
   `mentions` and the mentioned agents as candidates; the Orchestrator model routes it to one,
   splits it with `helm_route_split`, or asks. Delivering to each would send "tell @ops that
   @board is done" to Board, which is only a reference; mid-sentence mentions are references in
   the split rules too, and a wrong delivery costs more than a model turn. Sentence- and
   line-start mentions of several agents still split without a model call. The app's hint
   reads `mentions Ops, Board: Orchestrator decides`.
   **Split by mentions** (checked before the single address): two or more different agents
   mentioned at the start of the message, a line or a sentence make a split message (see "Split
   messages" below). It skips the classifier.
3. **Classifier.** One call to a classifier model (Cloudflare **Clef** by default, see
   Classifier) with the message, the agents (name, purpose, headline, open needs-you items),
   which agent spoke last and when, and recent corrections. The question is a `choice` whose
   labels are the agent ids plus `helm` (about Helm itself, status across agents, or
   managing agents) and `unclear` (fits no agent, or could fit several); an agent whose id
   is `helm` or `unclear` is labelled `agent-<id>`, with a numeric suffix if that is another
   agent's id. The message goes
   to the top agent when its probability is at least `router.minConfidence` (default 0.7)
   and leads the runner-up by at least `router.minMargin` (default 0.2). Then the handler
   returns `handled`: no Orchestrator model turn runs.
   **Follow-up (before the classifier's verdict).** `Orchestrator` keeps `pendingQuestion`, set on
   `agent_end` when the last assistant text ends with `?` (cleared when it does not, and by any
   routed message or `/to`). While it is under 30 minutes old, an unaddressed message escalates
   with reason `followup` (logged step `escalation`, note "reply to Orchestrator's own open
   question"); the classifier still runs so the hint carries its scores for `helm_route_split`.
4. **Escalation.** Otherwise the handler returns `continue` and Orchestrator's own model takes
   the turn, with the classifier's probabilities attached as a hint. It has tools to route the
   message, create or change agents, read digests and threads, and ask you. This also
   covers: no agents yet, classifier unavailable or slower than `router.timeoutMs`
   (default 3000), anything addressed to Helm itself, images without any text to classify
   (reason `images`; images with text go wherever the text goes, see Images), a failed
   `agent.send` (except `PiError`: helmd kept the message and
   delivers it with the agent's next run, so Orchestrator counts it as sent and shows a warning),
   and helmd being unreachable. The hint is a
   hidden custom message (`helm-route-hint`, `display: false`) sent with `deliverAs:
   "nextTurn"` when idle, or with the input's own `streamingBehavior` while the model streams.

*Verified in WP3 (Pi 1.5.2 source and the real `pi`, TUI and RPC):* `input` fires for typed,
RPC, and `pi.sendUserMessage` input (`source` "interactive" / "rpc" / "extension"), idle or
while the model streams (`streamingBehavior`). `handled` skips the model also mid-stream: the
text is not queued as a steer or follow-up. A throwing handler is reported and the message
continues to the model. Orchestrator routes only `interactive` and `rpc` input; text from other
extensions and unclaimed `/…` input (skills, prompt templates) go to the model unchanged. The
Orchestrator serializes its handler, so messages reach agents in the order they were typed.

Every decision is appended to `routing.jsonl` (time, message, probabilities, decision, step
that decided). `/reroute <agent>` moves your last message to another agent and records a
correction; the last corrections are passed to the classifier as examples.

Orchestrator shows each routed message with a line such as `→ Board  (clef 0.93)` and each
agent reply under the agent's name. A message the router consumed (address, classifier,
`/to`, the `/helm` dashboard) is drawn as a user message with that line under it: the item is its
only copy. A message the Orchestrator model routed is already in the thread as the user's own message,
so its item is the routing line alone (`→ Board  Orchestrator model`), with a quote of what was sent
only when the model reworded it; `/reroute` adds a line with a short dim quote. The same holds
for the plain-text `content` RPC hosts see. A user message is never shown twice: the item for a
(message, agent) pair is shown once, even when helmd answers a resend as a duplicate. A reply
appears in Orchestrator when it answers a message you sent, when the agent's needs-you list
changed, or (*WP9*) when it asks something: a sentence ending in `?` (`asksQuestion`). WP8 saw a
agent ask "Want me to start a fresh thread to retry?" after a thread crash, in prose only, and
the user never saw it. The agent prompt also says that every question for the user goes into a
needs-you item, so the digest stays the one place to look. Other agent turns (reading thread
reports, updating notes) stay out of the thread and only move the digest. A reply whose run ended in an error (`agent.reply.error`) is marked
incomplete.

### Open questions

*Built after a user report:* asked "can you see if psychoscript is used in opencode?", a
agent replied "I'm checking now" and started a thread; the real answer came in the turn
that read the thread's report, a turn no user message started, so Orchestrator dropped it (the rule
above). Now helmd tracks such a message as an **open question**
(`src/daemon/supervisor/questions.ts`, one `QuestionBook` for all agents, persisted in
`agents/<id>/questions.json`):

- **Open.** An agent run that answers a user message (`source: "user"` delivery with a
  `messageId`) and in the same run starts or messages thread (`thread.start` or `thread.send` from
  the agent's connection, recorded on the run as `threadTouched`) defers its answer. helmd opens
  a question on the newest such message, with the threads it waits on and the reply as its
  `ack`, and sets `agent.reply.question` (`status: "open"`) on that reply. *Decided:* automatic
  detection on the tool calls, not on the reply's wording ("I'm checking"): the calls are a fact,
  wording is a guess. A run that failed opens nothing.
- **Answer.** A later run of that agent that consumes a report of one of the question's
  threads (report deliveries carry `reportThreadIds`) and starts or messages no thread itself
  answers it: its `agent.reply` carries `question.status: "answered"` with the question's
  `messageId`. A run that defers again (messages thread once more) adds its threads to the
  question and stays hidden. The agent can also answer explicitly with `answer_user`
  (`agent.answer`, agent connections only): helmd publishes a `agent.reply` with the text
  and `question.status: "answered"`. With several open questions `answer_user` needs `messageId`.
- **Close.** A question is closed, with a `question.closed` event (`reason`), when it is
  answered, when the agent answers a newer user message directly while none of the question's
  threads still works (`superseded`; a busy thread keeps it open), or after
  `QUESTION_TTL_MS` (three days, checked every minute: `expired`).
- **Orchestrator.** A `agent.reply` with `question.status: "answered"` shows like a reply to the
  user (`HelmReplyDetails.question`; the plain text says what it answers). Other report turns
  stay hidden as before.
- **The app** (`blood/feed.blood`) keeps a talk whose reply opened a question as a card marked
  "waiting on thread", with a pending line (spinner while a thread or the agent runs, the
  threads, the time since asking). The answer joins the same card (`question.messageId` stands
  in for `inReplyTo`), the card moves to the bottom of the feed (its latest activity) and reads
  "answered"; once done it folds to a row headed by the answer. The browser side panel and its
  transcript attach the answer to the message it answers the same way; the TUI shows it as a
  reply.

**Client-chosen message ids.** `dispatch.send` takes an optional `messageId`, so a client can
find the reply to a message it sent without a new tool: the host appends a final marker line
`[helm:message-id <id>]` (`src/protocol/message-id.ts`) to the text it hands Orchestrator (it survives
slash commands such as `/to`), Orchestrator splits it off before routing and uses the id as the routed
item's and the delivery's `messageId`, so the agent's reply carries it in `inReplyTo` (or
`question.messageId` for a deferred answer). The app's UI questions use it (`blood/markup/ask.blood`):
a question asked at a pin is answered in a card at that pin.

**UI questions.** A user message to an agent whose text is a pure UI question from the app (a
line starting "UI question from the Helm app" or "UI question follow-up from the Helm app"; mixed
change-and-question annotations do not count) never reaches the agent's conversation: helmd's
`agent.send` answers it in a one-prompt Pi session (`src/daemon/supervisor/ui-questions.ts`) on
`models.question` (default `anthropic/claude-sonnet-5-6`, set in Settings → Helper models, `settings.setModels`; on missing credentials it falls back to the agent's model, `src/daemon/side-models.ts`; thinking `models.questionThinking`,
default `low`), with only `read,grep,find,ls` (never bash: a UI question must not run commands;
bash, edit and write are also excluded explicitly), no extensions or context files, in the agent's
`projectDir` (else its thread's cwd), stopped after a hard 5-minute limit (`QUESTION_TIMEOUT_MS`). The answer is published as the agent's `agent.reply` with
`inReplyTo` = the message id, so the feed and the pin's card work unchanged; a failure is a reply
with `error`. A follow-up starts a new session: its text already carries the earlier exchange
(the reply marker's context). *Decided:* a one-shot child, not a thread: nothing to archive, no
slot, no worktree.

What the Orchestrator model sees later (WP3): routed messages, agent replies (text capped at 1500
characters; the renderer shows all of it), needs-you changes that add or reword items, and the
catch-up summary are custom *messages* sent with `triggerTurn: false` (they never start a turn).
Needs-you changes that only remove items, and notices (send failures, an agent thread in
`error`, helmd restarts) are custom *entries*, kept out of the model's context. In the TUI the
entry is a notice's only display (`ui.notify` would add a second "Warning: …" line there); RPC
hosts, which run no entry renderers, also get warnings with `ui.notify`. Command output
(`/agent list`, `/helm-doctor`) goes to `ui.notify` only.

*Decided in WP7:* while the Orchestrator model streams, Pi 1.5.2 holds a `triggerTurn: false` message
until the current turn ends (`_pendingCustomMessages`) and loses it if Orchestrator quits first.
So a message item that arrives then (a message routed mid-turn, the routing line `helm_route`
adds, a reply) is shown at once as a custom *entry* (persisted at once, drawn by the same
renderer; RPC hosts also get its text with `ui.notify`, except helmd's Orchestrator host, which shows
the entry from the session file), and its copy for the model's context is sent with
`display: false`, which Pi appends when the turn ends. Shown once, at once, and still in the
model's context; a quit mid-turn loses only the context copy. The Orchestrator host's transcript skips
hidden Helm messages, since each is the copy of an entry it already shows.

Orchestrator keeps the last event `seq` it has shown (as a custom session entry,
`helm-dispatch-cursor`, written at once after anything is shown and otherwise at most every
15 s, but never while the Orchestrator model streams: then it waits for `agent_settled`, when Pi has
appended everything it held) and catches up from `events.jsonl` when it starts, so nothing is
lost while it was closed and nothing is shown twice. On start the cursor is the highest of the
cursor entries and the seqs of the items in the session (entries and messages). Up to four
missed items are shown one by one (marked `catchUp`); more become one summary per agent. A
Orchestrator session with no cursor yet (a new session) starts at the head of the log instead of
replaying all history, and lists the open needs-you items.

*WP8:* an escalated message whose route hint is not followed by any assistant message and that
nothing routed (Orchestrator was closed or killed while its model decided) reached no agent,
although the user's text is in the thread. On start Orchestrator says so with a warning notice
(`unhandledMessageId`, shown once) asking the user to send it again or use `/to`.

### Split messages

*Decided (the user asked for "mentions + auto-split, send right away"):* one message may carry
requests for several agents. Each agent gets its part at once; nothing asks for
confirmation.

- **Mention split** (`src/extension/dispatch/split.ts`, `splitByMentions`, deterministic). Code
  (fenced blocks, backtick spans) is masked first. A split point is an `@name` token (ending
  like an address) at the start of the message (after an optional `!queue`/`!steer`), at the
  start of a line (after an optional list marker `-` `*` `+` `•` `1.` `1)`), or after a sentence
  end (`.` `!` `?`, optional closing quote or bracket, whitespace). Mid-sentence mentions are
  references, and `a@b.c` never starts a token. Names resolve with `matchAgents`; no match is a
  new agent (created like an unknown address, its part as first message); several matches
  cancel the whole split, so the address step asks. A segment runs to the next split point of a
  different agent; one agent's segments merge (blank line between); a mention with an empty
  body is dropped. Fewer than two agents left: no split. Text before the first split point is
  a preamble prefixed to every part (`partText`). `!steer`/`!queue` after a mention sets that
  part's mode; one before the first mention is the default for the rest.
- **Auto-split** (`decideRoute`). Only for a message that already escalates (low confidence,
  or top label `helm`/`unclear`): when two or more agents each score at least
  `router.splitMinScore` (default 0.3), the reason is `split` and the hint asks the model to call
  `helm_route_split` (or `helm_route`, or ask). A confident route is never split, so the feature
  adds no model call. *Evidence (the author's `routing.jsonl`, 32 classified messages,
  2026-11-23…27):* the runner-up agent never scored above 0.18 and no message held separate
  requests, so 0.3 fires on none of them; two-agent messages were not in the data. 0.35 each,
  or "top two above 0.7 together", were considered: a per-agent floor is simpler to explain,
  and with three labels besides the agents (`helm`, `unclear`) two agents above 0.35 each is
  rare even for a real two-part message. Tune it once real split messages are logged.
- **`helm_route_split`** (`parts: [{agent, text, mode?}]`, at least 2, optional `messageId`)
  follows `helm_route`: only for the escalated message, once; every agent resolves before
  anything is sent (an unknown or ambiguous name, an empty part, or all parts for one agent is
  an error); parts for one agent merge.
- **Delivery** (`Orchestrator.sendSplit`). All parts share the message's `messageId` (helmd dedups
  per agent and message, so the parts do not collide). Each agent receives
  `frameSplitPart` (`src/protocol/split.ts`, shared with helmd): the other agents, its part,
  and the full message. Parts are sent in order; a failed part gets a notice with a `/to` line
  and the rest still go; if none went, the message escalates with `send-failed`.
- **Records.** One `routing.jsonl` decision per part: `text` is the part, plus `part`
  (1-based), `parts` and `message`. The usage ledger counts classifier calls once per
  `messageId`, so a split costs what one message costs.
- **Display.** One `helm-routed` item per part with `split: {index, count}`; the first item of
  a router split also carries `split.message`, so the thread shows the whole message once (a
  model split is already in the thread as the user's message) and then a line per part with its
  excerpt. A reply to a split message carries `split: {index, count, replied}` ("1 of 2
  replied"). The app and the terminal renderer draw both.
- **`/reroute <part> <agent>`** calls `routing.correct` with `part`: helmd takes the newest
  decision for that part, frames it for its new agent (naming the other parts' current
  agents), resends it under the same `messageId` (forgetting the dedup entry when the target
  already holds another part), records the correction with `part`, and tells the old agent
  that this part moved. A plain `/reroute` on a split message is refused with the part list.

Orchestrator marks a message id as its own before `agent.send` (helmd publishes
`agent.message` before it answers), so the classifier's history counts each routed message
once.

### Classifier

The router talks to an interface, not to a model:

```ts
interface RouteClassifier {
  readonly label: string; // e.g. "clef"
  classify(input: RouteInput, signal: AbortSignal): Promise<RouteScores | undefined>; // undefined = unavailable
}
```

The default implementation (`PiRegistryClassifier`) calls `ctx.modelRegistry.classify()`
with the first model of `router.classifiers` in `config.json` that is in Pi's catalog and has
credentials (`getAvailableOfType("classifier", provider)`), with `maxRetries: 0` and the
`router.timeoutMs` budget. The default list is Cloudflare Clef Flash, then Clef (Workers AI
is the only classifier provider Helm sets up):

```json
["cloudflare-workers-ai/@cf/cloudflare/clef-flash", "cloudflare-workers-ai/@cf/cloudflare/clef"]
```

Requests to Clef go through **Cloudflare AI Gateway** when `CLOUDFLARE_GATEWAY_ID` is set
(environment, or the `env` of a stored `cloudflare-ai-gateway` credential), with
`CLOUDFLARE_API_KEY` and `CLOUDFLARE_ACCOUNT_ID` as for Workers AI. *WP9:* for an authenticated
gateway Helm also sends `cf-aig-authorization: Bearer <CLOUDFLARE_GATEWAY_TOKEN>`, or, without
that variable, the `cf-aig-authorization` header Pi resolves for a stored `cloudflare-ai-gateway`
credential (Pi's own gateway provider sends that credential's API key there). **Not verified
live**, like the rest of this path. *Cloudflare login:* `helm cloudflare login` (Authorization Code
with PKCE against a user-created public OAuth client, `cloudflare.oauth.clientId`) stores an OAuth
credential as `helm-cloudflare-oauth` in Pi's `auth.json` with the chosen account; when it is usable
the classifier passes its access token as the Workers AI request's API key (Bearer) and its account
as `CLOUDFLARE_ACCOUNT_ID`, refreshing under Pi's lock, and falls back to the API key otherwise
(`src/daemon/settings/cloudflare-oauth.ts`, guide "Cloudflare login"). *Decided in WP3:* no base
URL override and no direct client. Pi 1.5.2's Workers AI classifier transport posts
`{ model, input }` to `https://api.cloudflare.com/client/v4/accounts/<account>/ai/run`, which
is AI Gateway's universal endpoint; Cloudflare routes a request through a gateway when it
carries a `cf-aig-gateway-id` header ("AI Gateway › REST API › Call a Workers AI model"). Pi's
`classify` options take `headers`, and request headers win over auth headers, so Helm adds
that header. The older `gateway.ai.cloudflare.com/v1/<account>/<gateway>/workers-ai/<model>`
URL would not fit Pi's transport (it posts to `<baseUrl>/run` with an envelope). Helm also adds
Clef's `input.model` selector ("clef" / "clef-flash"), which Cloudflare's Clef schema lists as
required and Pi 1.5.2 does not send. `/helm-doctor` reports the model in use, the endpoint,
and why each candidate was skipped; `/helm-doctor --live` makes one classifier call.
`helm doctor` (the CLI, outside Pi) does not call the classifier, because
`ModelRegistry.classify()` exists only inside a Pi process; it reports which classifier
providers have credentials (`pi auth check --provider <p> --json` for each provider in
`router.classifiers`) and whether the AI Gateway variables are set.

*Verified in WP3 without credentials:* Pi's real transport (pi-ai 1.5.2) with a fake `fetch`
produces the URL, `Authorization`, `cf-aig-gateway-id`, and body above, and reads Clef's
response (Cloudflare envelope around `{ model, answers, usage }`) and its errors. **Not
verified live:** that Cloudflare accepts the request through a gateway and answers in that
shape. Every failure (no model, no credentials, timeout, an error or malformed answer) makes
the classifier unavailable for that message, which escalates.

What the classifier is asked (one `choice` question, `route`): the message; each agent's
label, name, alias, purpose, headline, open needs-you items, and minutes since it last spoke to
the user; `last_agent_to_speak` (what it said, whether it asked something: its turn added or
reworded a needs-you item, or the text ends with a question; its open
needs-you items); the last few user messages and agent replies with where each went; and
recent `/reroute` corrections. The instructions say that a short reply ("yes, merge it")
almost always answers the agent that spoke last.

No classifier credentials is a supported state: every message escalates to the Orchestrator model.

## Agents

An agent is a Pi session with the `agent` role. It gets a system prompt addition
(what an agent is, its purpose, its Drive path, the model policy) and its Drive's `AGENTS.md`.
*Decided in WP1:* the agent module of the extension adds these in `before_agent_start`
(from `hello`'s `self`); helmd passes no prompt text, only the environment and
`-e <extension entry>`. Its first message (from helmd, starting with `[helm]`) says what it is
for and asks it to write its rules, plan, and digest. *WP7:* when `agent.create` has a
`firstMessage`, that message follows the setup note in the same delivery ("The user's first
message: …"), delivered as the user's message under `params.messageId` (or a generated id,
returned as `messageId`), so the agent's answer is a `agent.reply` with `inReplyToUser` and
shows in Orchestrator; `agent.message` carries only the user's text. Without `firstMessage`
the setup note is a system message.

*Built in WP5* (`src/extension/agent/`): on every run the module sets two Pi system prompt
sections through `event.systemPromptOptions.sections`: `helm_agent` (what Helm and an agent
are, its purpose, delegation and complete task briefs, the thread model policy by kind, how
reports arrive and not to poll, the digest rules, answering the user briefly and ending turns
that change nothing so agents and thread do not wake each other in a loop, the Drive files,
the project directory) and `agent_rules` (the Drive's `AGENTS.md`, re-read each run, left out
when Pi's context files already hold that file with the same text). *WP7:* the paths are
compared by real path (Pi 1.5.2 names context files from `process.cwd()`, the physical path,
while the Drive path comes from `HELM_HOME` as given, which may be a symlink such as macOS
`/tmp`), and the text is compared too, because Pi reads context files once at process start:
after the agent rewrites `AGENTS.md`, Pi's copy is stale until the process restarts, so the
fresh file is injected. *Verified:* Pi diffs sections between runs and sends a patch only when
one changed, so re-reading costs nothing while files stay the same;
`before_agent_start` fires once per run (per prompt), not per model turn. The agent's info is
refreshed with `agent.get`/`thread.get` each run, falling back to `hello`'s `self` and then to
the files on disk. After any compaction (Helm's own, see Compaction, or Pi's `session_compact`),
the next run starts with the Drive's `NOTES.md` as a hidden custom message, since the plan lives
there; after a compaction Pi summarised itself, that message also carries the Helm state block.

*WP7:* `helm_agent` also says that every message from Helm starts with `[helm]`
(reports, scheduled tasks, the restart note, dialog and moved-message notices) and anything
else is from the user; that a report holds the start of the thread's final message, cut after
2000 characters, or each answer since the last report when messages arrived behind one; that threads of a git project get their own worktree and branch, so
briefs name files and goals and never send a thread to the main checkout or the main branch,
and that merging is the agent's separate step; that thread of an agent without a project
start in scratch directories; and that replies to the user are a few sentences of plain prose
(no headings or checkmark lists), because the digest carries status. A live Haiku agent wrote
multi-section reports before that last rule.

*WP9:* an agent's settings (its model and thinking, `threadModels`, `limits.maxThreads`) change after
creation with `agent.update`, from Orchestrator (`/agent set <agent> --model … --thinking …
--coding … --simple … --trivial … --max-threads n|default`, or `helm_agent_update`, which takes the
same settings) and the CLI (`helm agent set`, same flags). Both parse with
`src/protocol/agent-settings.ts` and check models first: Orchestrator with Pi's model registry
(`find` and `hasConfiguredAuth`), the CLI with `pi --list-models`. helmd checks `maxThreads` is a
whole number ≥ 1 (`limits: null` goes back to `limits.maxThreadsPerAgent`). A changed model or
thinking restarts the agent's process before its next run; thread models apply to thread started
afterwards. The agent cannot change its own settings (`agent.update` is USER only) and is
told to point the user to `/agent set`.

*Avatar:* the app draws each agent as a 16×16 pixel character (`blood/avatar/`) from its name
and `AgentDigest.avatar`: helmd reads `agents/<id>/avatar.json` (seed 0 when missing) and fills
missing `traits` (hat, chest item, hue) from the name and purpose by a keyword map
(`src/store/avatar.ts`). `agent.avatar.set { agentId, avatar }` (USER only) writes the file and
publishes `agent.changed`; the app's Reroll sends seed + 1. It bobs while idle and taps and
blinks while the agent has running threads; static under reduced motion.

*Rename:* `agent.rename { agentId, name, alias? }` (USER only) changes an agent's display
name and @alias; its id stays, and with it the Drive, threads, thread ids, worktrees, branches,
events and logs, so nothing moves on disk while threads run. Name and alias follow the creation
rules and may not be another agent's id, alias or name. The old name and alias go to
`Agent.formerAliases` (`src/protocol/agent-names.ts`): hidden handles that still resolve an
exact `@old` (in the router, the store's `findAgent`, the CLI and the app's mention list) after
every current handle, so an agent that takes one later wins. They are never offered as
completions or shown to the classifier, whose label is the id. helmd publishes `agent.changed`
(`updated`, with `renamedFrom`), renames the agent's own thread and rewrites DIGEST.md's heading;
the agent sees the new name on its next turn (`loadSelf` reads it fresh). Ways in: `helm agent
rename <agent> <new name…> [--alias a]`, `/agent rename …` in Orchestrator, and the Name fields on
the app's agent settings page.

Agent tools (all call `helmd`):

| Tool | Does |
| --- | --- |
| `thread_start` | Start a thread: `name`, `task`, `kind` (`coding`, `simple`, `trivial`) or an explicit model, `thinking` (default by kind), `worktree` (default true when the working directory, `cwd` or else the project, is inside any git repository), `baseBranch`, `cwd`. |
| `thread_send` | Message a thread (`queue`, `steer`, or `interrupt`). |
| `thread_read` | A thread's state, last reply, and optionally its transcript since a Pi entry id (`sinceEntryId`). *WP9:* the last reply in full (`thread.read { fullReply }` reads the last assistant text from the session file, or every answer of the last report when it held several; `Thread.lastReply` is cut at 4000 characters), clipped only past the tool's 40k output with a pointer to the session file. |
| `thread_list` | The thread with states. |
| `thread_stop`, `thread_archive` | Stop a turn (`commandOnly`: just its running shell command); archive a finished thread (worktree is kept unless `removeWorktree`). |
| `background`, `background_read`, `background_stop` | Run a long command in helmd and be woken with its result; look at one; end one (see [Background commands](#background-commands)). |
| `digest_set` | Replace the agent's structured digest. `helmd` renders `DIGEST.md` and the global digest. A headline over 100 characters is rejected (the model shortens it rather than having it cut); an item without an id whose text matches a current item keeps that item's id, so rewriting the digest does not make old needs-you items look new. *WP9:* a list the call leaves out keeps its items (an empty list clears it); a live Sonnet agent updated its headline without `needsYou` and so cleared, then re-added, an open question. |
| `digest_done` | Add one done item on top of the list without resending it (`digest.done { add: {text, threadId?, link?}, headline? }`, USER and AGENT). An item with the same text (or id) moves to the top instead of showing twice; the list keeps the newest 10. `headline`, when given, is set in the same write. The done list holds outcomes **without a task**: a finished task's outcome is `task_update { status: "done", outcome }`, shown on the task's row in the app and, merged with the done list, as "Recently done" in DIGEST.md and the router's prompt (`recentOutcomes`). Resolved needs-you items and proposed-command cards never go to the done list; they leave the needs-you list, and their record (`needs-you-history.json`) keeps how they ended. `thread_archive` takes no done line: archiving is also used for abandoned work, and `task_update` covers accepted work. |
| `needs_you` | Shortcut: add or resolve one needs-you item. A resolved item goes on top of `done`. |
| `notes` | Append to or read the Drive's `NOTES.md` without a shell (`src/extension/agent/notes.ts`, in the agent's process, no helmd call): `append { text, section? }` adds the lines as given at the end of the file, or at the end of a `##` section (matched case-insensitively, created at the end of the file when missing); `read { section?, tail? }` returns the file, a section, or its last N lines (cut at 20k characters). The path is fixed to `<drive>/NOTES.md`; a NOTES.md symlinked outside the Drive is refused. Rewrites still use Pi's edit/write. |
| `deployment` | Record (`set`) or `remove` a link where the project is live: `{url, label?, env?, note?}`, http(s) only. Stored on the digest as `deployments` (`digest.deployment`), which only helmd writes: `digest_set` keeps them, setting a label again replaces that entry (a new prod URL replaces the old one), at most 8 per agent. Shown as link chips on the app's agent view, a globe icon on its sidebar row, a "Live at" section in `DIGEST.md`, a `Live:` line in the roll-up, and a `live:` line in `/helm`. The user sets them with `helm agent links`. |
| `pull_request` | Register (`set`) or `remove` the pull requests the agent's work opened: `{url}` or `{repo, number}`, plus `threadId?`, `taskId?`, `note?` (`digest.pullRequest`, any role; a thread writes only to its own agent and its id is the default `threadId`). Agents and threads register every PR they open, fork PRs included; helmd also registers the URL a `gh pr create` run prints (`via: "detected"`). Stored on the digest as `pullRequests` (helmd-owned like `deployments`, at most 20); see "Pull requests" under Digest. |
| `schedule` | Wake the agent later or on a schedule with a task (`at` once, `everyMinutes`, or `dailyAt` with `days`); also `list` and `cancel`. |
| `agent_list`, `agent_digest` | Read other agents' names, purposes, and digests (read-only). |
| `agent_handoff` | Hand findings to another agent (`to`, `title`, `body`, optional `refs`): `agent.handoff`, see "Handoffs". |
| `agent_create` | Create a new agent when the user asks for a new long-lived area of work (`name`, `purpose`, optional `projectDir`, `firstMessage` brief, `userRequest`, `profile`, `model`, `thinking`): `agent.create` from an agent connection, the user's creation path plus `Agent.createdBy`, a `[helm]` first message naming the creator, a cap of `AGENT_CREATES_PER_DAY` (3) per agent per 24 hours, and an Orchestrator line. The profile is chosen as Orchestrator chooses it (`profile.list` is open to agents for this). |

The agent edits `AGENTS.md`, `THREADS.md`, and `NOTES.md` with its normal file tools, and appends
to `NOTES.md` with `notes`. *Why the bookkeeping tools:* across all agent sessions, 38% of tool
calls were bash (mostly `echo "- …" >> NOTES.md`) and 17% `digest_set`, which had to resend the
whole done list to add one item; `digest_done`, task outcomes and `notes` make each
of those one small call.

**Done order.** `done` is newest first, the way agents already wrote it: `digest.done` puts
new items on top, and a list longer than 10 keeps its first 10 (it used to keep
the last 10, which cut the newest items of a newest-first list). `digest.set` otherwise behaves as
before: a given `done` list is stored in the order given, an omitted one is kept by the tool.

**Reports.** When a thread's turn ends, errors, or needs input, `helmd` sends its agent
a report message: thread name and id, state, and the last reply (truncated, with a note to
use `thread_read` for more). Reports that arrive while the agent is busy are batched into one
message. The agent then updates its notes and digest, and steers or starts threads as
needed. *WP2:* batching does not use Pi `follow_up`: helmd holds reports while the agent's
run is going and sends them all as one message when it settles (any agent run, whatever
started it, takes every held report along). See Supervisor for the report loop guard.

A report carries **every answer the thread finished since its last report**, oldest first, each later
one under "Later answer (2 of 3):". Pi takes a message that was queued while the thread wrote its report
up in the same run, so the run's last text may be only a remark about a notice. helmd does not guess
which answer is the result, and does not send each at once: that would wake the agent more than once a
run, and before the run's state (idle, failed, a question) is known.

- `answer_end` saves the answer uncut in the thread's pending file (`answers`); it leaves only once a
  report with it is saved. So a failed or crashed run, the user's stop and a helmd restart report it
  too; a stop or interrupt by the agent, a pause or a network wait, which report nothing, keep it for
  the next report.
- A run that ends waiting on a background command still holds its report. Its last text is not reported
  (it says that the thread waits); the answers finished before that go with the next report.
- The answers share the 2000 characters: short ones stay whole, the long ones split the rest. The report
  names each answer that was cut, with its length, and `thread_read` returns them all in full, from
  `reported` in the pending file.
- `Thread.lastReply` and `thread.reply` hold the same answers, cut the same way to 4000 characters, so
  the app's thread list and the suggested task outcome start with the first answer, not the remark.

**Wake window.** An idle agent is not woken by each notification on its own: a thread report
(finished, stopped, interrupted, a long tool call), a handoff, a task that became ready, or a
command card's clean exit or decline, or failing CI on a pull request opens a wake window (config `limits.wakeWindowSeconds`,
default 60; 0 turns it off). Each further notification extends it, up to
`limits.wakeWindowMaxSeconds` (default 120) after the first; when it closes, everything waiting
goes out as one turn. What does not wait, and closes an open window early taking the rest along:
the user's messages (answers to needs-you items, decisions, artifact and review comments), schedules,
a thread's question (`needs_input`) or failure (`error`), a command that failed or was lost, and
helm's own notes (setup, restart, network resume). Notes that need no action do not wake the
agent at all and ride along with its next turn: the user closing, cancelling or starting a task
in the app, or archiving a thread, when no task became ready (`quiet` report items). What a
window holds is already in the agent's `pending/` file, so a restart loses nothing; the next
helmd holds reports again for a window, and a delivered batch is removed before its run starts.

**Model policy.** Defaults, overridable per agent and in `config.json`:

| Use | Model |
| --- | --- |
| Orchestrator (escalation, status questions) | `anthropic/claude-sonnet-5-6` |
| Agent | `anthropic/claude-opus-5-6` |
| Thread, `coding` | `anthropic/claude-opus-5-6` |
| Thread, `simple` (docs, mechanical edits, research, summaries) | `anthropic/claude-sonnet-5-6` |
| Thread, `trivial` (lookups, renames, formatting) | `anthropic/claude-haiku-5-5` |

*Verified in WP7* with the real `pi` (Orchestrator under tmux and under an RPC host, a throwaway git
repository): Orchestrator created an agent on request, routed messages by address, by the
Orchestrator model on escalation, and by `/reroute`; the agent started threads in worktrees,
read their reports, set its digest and needs-you item, and its replies appeared in Orchestrator;
"yes, go ahead" reached the agent that asked; the widget followed. With the default models
(Opus 5.5 agent and coding thread, Sonnet 5.5 for Orchestrator) and the WP7 prompts, the agent split
two requests into two parallel threads with complete briefs, kept replies to a few
sentences and the digest to one-line items, ended report turns that changed nothing with a
short note, asked before merging, and had a thread merge both branches. Haiku 4.5 as a
agent (before the WP7 prompt changes) wrote long replies and decided a question the user had
reserved; see INTEGRATION.md.

### Profiles: per-agent credentials

*Why:* the user runs some agents on a personal Claude subscription and others on a work
account. A **profile** (`src/protocol/profiles.ts`) is a named set of Pi credentials; an agent
references one by id (`Agent.profile`, with `profileChoice { by, reason, at }`), and its own
thread, its threads, their compaction summaries and side calls use it. The built-in `main` profile
is Pi's own agent directory (today's behaviour); an agent without `profile` uses it, and
so do Orchestrator and its router (Settings' classifier credentials live there, and the terminal
Orchestrator reads them, so moving Orchestrator with "the default" would silently break routing).

*Pi 1.6.0, measured:* credentials (API keys, `type: "api_key"`; subscription logins,
`type: "oauth"` with `access`, `refresh`, `expires`) live in `<agent dir>/auth.json`, and the
agent dir is `PI_CODING_AGENT_DIR` (default `~/.pi/agent`). `pi auth check|login|print-api-key`
and `pi --mode rpc` all honour it; extensions, `settings.json` and `models.json` are read from
the same directory and work through symlinks. `pi auth login` refuses to run without an
interactive terminal. Pi refreshes an expired OAuth token when it is used and writes it back to
that `auth.json` under its proper-lockfile lock. `ANTHROPIC_OAUTH_TOKEN` exists but is a static
token (no refresh), and `--api-key` puts a key on the command line, so neither suits long-lived
children.

*Storage:* `~/.helm/profiles/profiles.json` (ids, names, descriptions, `defaultId`; 0600, no
secrets) and one agent directory per profile, `~/.helm/profiles/<id>/` (0700): its own
`auth.json` (0600, Pi's format) plus a symlink to every other entry of the shared agent
directory except `sessions`, refreshed whenever a child starts (`prepareProfileAgentDir`, real
files Pi created there are left alone). helmd's profiles plugin (`src/daemon/profiles/`) writes
keys with the same lock and atomic 0600 write as Settings (`updatePiAuth`). An unreadable
`profiles.json` reads as main only and refuses changes (it would be overwritten).

*Compat:* profiles were called charters. On start helmd moves `~/.helm/charters/` to
`~/.helm/profiles/` (renaming `charters.json` and its `charters` list) unless `profiles/` exists;
agent records and old `agent.changed` lines with `charter`/`charterChoice` read as
`profile`/`profileChoice` (`renameLegacyProfileFields`), and `helm charter …`/`--charter` remain
hidden aliases.

*Children:* the supervisor adds `PI_CODING_AGENT_DIR=<profile dir>` to a thread's environment
when its agent has a profile other than main, and refuses to start it when that profile no
longer exists (rather than run on other credentials). `agent.update { profile }` restarts every
thread of the agent before its next run. `thread.release` returns the same `env` to `helm open`.

*Methods:* `profile.list` (Orchestrator, CLI; descriptions and credential kinds only),
`profile.create|update|delete|setDefault|setCredentials|login` (CLI only: the `helm` command and
the app). Agents and thread can call none of them, and `agent.update` is not theirs either, so
an agent can neither read credentials nor move itself to another account. `profile.login`
prepares the directory and answers `{ env, args: ["auth","login",provider] }`; the CLI runs Pi
with it in the terminal, the app opens the default terminal (or `HELM_TERMINAL`) on `helm profile login`. Changes publish
`settings.changed { fields: ["profile:<id>"] }`.

*Auth health* (`daemon/profiles/auth-health.ts`): a run or start that fails with an auth error
(`invalid_grant`, "refresh failed", 401, "no working login") records a problem for the agent's
profile and provider, in memory, with no secret (a credential is kept only as a hash). It shows in
`profile.list` as the optional `ProfileInfo.authProblems` (`provider`, `kind` expired|missing|rejected|moved,
`message`, `since`, `threads`, `users`), once per profile and provider however many threads fail. A later
successful run on that provider clears it, and so does an auth.json change that leaves a different,
unexpired credential (a new login). It also goes once nothing on the profile uses the provider
(`provider-users.ts`: agents' models, thread defaults and model lists, open threads and tasks, and
helper models it has a login for: without one they fall back, `side-models.ts`); `users` names what still does. `profile.retry { profileId }` (CLI role, the app) restarts the
profile's threads that stopped in `error` on a login problem, each with a short note. The app shows
the problem on the provider's Settings row ("Login expired, sign in again" and a "Sign in again"
button that runs `helm profile login` in the inline terminal; Pi's browser callback needs no typing),
inline on the thread error, the agent pane and feed, as one card per profile and provider in the
Admiral feed, and as "Login expired" in the footer.

*Choosing for a new agent* (`decideProfile`, `pickProfile`; Orchestrator's
`extension/dispatch/profile-choice.ts`): an explicit profile first; else, with more than one
described profile, one call to the router's classifier (`RouteClassifier.choose`, a `choice`
question over profile ids with the agent's name, purpose and first message); the top profile
at ≥ 0.5 wins, else the default; no classifier means the default. Orchestrator passes `profile` and
`profileChoice` to `agent.create`; helmd validates and records them, and applies the default
itself when none is given (the CLI's `helm send` auto-create). With only main, nothing is recorded.

*Usage:* `usage.summary.byProfile` groups each agent's rows under its current profile, the
Orchestrator and classifier under main.

### MCP servers per agent: generated Pi agent dirs

An agent's Pi config differs from the user's only in MCP servers (v1). The layers are the
user's `mcp.json` (in the profile's agent dir, else `~/.pi/agent`), then config.json `pi.mcp`
(Helm-wide), then `Agent.pi.mcp`; each is a `PiMcpConfig` change set (`disable`, `enable`,
`only`, `exposure`, `add`, `inherit`), merged by `mergeMcp` (`src/protocol/pi-mcp.ts`). When a
layer changes anything, helmd writes `~/.helm/pi-dirs/<hash>/` (`src/store/pi-dirs.ts`): the
merged `mcp.json`, a `helm-pi-dir.json` marker naming the base, and a symlink per other entry
of the base, plus links to `auth.json`, `mcp-auth.json` and `trust.json` even before they exist,
so Pi's writes land in the user's files. The hash covers the base and the merged text, so equal
configs share a directory. The child gets `PI_CODING_AGENT_DIR`; a helmd started inside a
generated dir follows the marker back to the base. Agents and threads use their agent's layers,
Orchestrator (host, `helm dispatch`) only the Helm-wide one (`pi.env`). Directories are leased while
a child (or a `helm open` holder) runs; the rest are removed after 24 hours untouched, checked at
start and on every change. `agent.mcp` (user only, so an agent cannot widen its own tools) edits
the agent's layer and restarts its threads before their next run.

## Machines, profile policy, leases (portable agents)

One agent can run on any of the user's machines, one machine at a time. Helm state moves through
a private git repo; one machine at a time holds an agent's **lease** and runs it; the agent's
**profile** says which machines may hold it. Regular Pi (RPC children) runs everywhere.

*Machines.* `~/.helm/machine.json` (`src/store/machine.ts`) is this machine's identity: an id (a
slug of the hostname, made once, never rewritten, so a hostname change keeps it), a display name,
the platform. `machines/<id>.json` in the state repo lets other machines name it
(`helm machines`).

*State repo* (`src/state/`). `helm state init|clone|sync|status`: `~/.helm` is the checkout of a
private repo. Tracked: agents (records, sessions, Drive, work log, threads, tasks), profile
definitions, machine records, attachments, `config.json`, `routing.jsonl`. Never tracked:
`auth.json` (logins stay per machine; refresh tokens rotate), `config.local.json`, `machine.json`,
`history.db` (rebuilt), `events.jsonl`, `run/`, `logs/`, worktrees (their branches travel),
`pi-dirs/`. Two merge drivers (`merge-drivers.ts`): JSONL by entry id (both machines' entries,
each once), JSON stores key by key and record by record id, newer timestamp wins a clash.

*Profile machine policy.* `ProfileRecord.machinePolicy` is `{ mode: "allow", machines: [ids] }`;
none means any machine; "local-only" is stored as `allow` with the creating machine's id.
`canRunOn` fails closed (a profile that cannot be read allows nothing). It is enforced at three
points: the **sparse checkout** (`sparse.ts`: an agent whose profile does not allow this machine,
and that profile's `profiles/<id>.private.json` with its description, secret refs and logins, are
not checked out), **handover** (release to, and acquire on, a disallowed machine are refused with
the profile and policy named), and **profile edits** (private fields change only on an allowed
machine). The sparse set keeps files off the disk, not out of git: real isolation needs a separate
state remote.

*Secrets* (`src/daemon/secrets/`). A profile maps names to references (`secrets: { NAME:
"op://Vault/Item/field" }`), never values. Providers are enabled per machine in
`config.local.json` (`secrets.providers`): `env://` always, `file://` for tests, `op://` through
the 1Password CLI (desktop-app integration on macOS, a service-account token on a headless
machine). At child start helmd resolves the agent's profile secrets into the Pi child's
environment; a `<PROVIDER>_API_KEY` one is also written into the profile's machine-local
`auth.json` as an `api_key` login. Values stay in helmd (cache of 5 minutes, cleared on release).
`profileReadiness` lists what a machine lacks for a profile: a provider that is not enabled or not
ready ("unlock 1Password"), a listed login (`logins`) not made here.

*Leases* (`src/daemon/lease/`). Each agent has a branch `refs/heads/leases/<agent>` on the state
remote holding `leases/<agent>.json` (`{ holder, epoch, since, heartbeat, handoverTo? }`). A move
is a commit on the fetched tip pushed without force: a rejected push means another machine moved
first (compare-and-swap, no server). That includes a push overtaken inside the remote, which git
reports as `cannot lock ref`, in words that differ between git versions (`LOST_RACE` in `refs.ts`);
the loser fetches and decides again. The holder heartbeats every 5 minutes; a lease expires after
15. A machine without the lease is a **viewer**: the lease gate refuses starts and sends to the
agent's threads, and no schedule fires there; a message to the agent itself is forwarded (below).
`helm agent acquire --force` takes an expired lease. Without a state remote leases are `local` and
everything runs here as before.

*Forwarded messages* (`src/daemon/mail/`). `agent.send`, and every other send to an agent (needs-you
answers, messages and handoffs between agents), on a viewer writes the message to the agent's inbox branch `inbox/<agentId>` on the state
remote (one file per message, named by a ULID and the sender; images inline) and returns `queued`
with `forwardedTo: <holder>`; `agent.message` carries the same field. During a handover from here
or after a release to a machine, it goes to the inbox too and the next holder takes it. A free
agent nobody was handed is still refused. Every helmd that holds agents polls the mailbox tips with
one `git ls-remote` every 4 s (and on a send, a relay or an acquire), fetches only a box whose tip
moved, delivers each message as a local send under the sender's message id, records the mail id in
`run/mail.json` (machine-local) before removing the file with a compare-and-swap push, and never
delivers a recorded id again. `handover.json` carries those records to the next holder. The
holder relays the agent's `agent.reply` events that answer a forwarded message into the sender's
`replies/<machineId>` branch; the sender's helmd (polling while it waits on a reply, up to a day)
publishes them as its own `agent.reply`, so Orchestrator there shows the message answered. Measured
with two local helmds and a bare repo at a 100 ms poll: delivered in ~0.5 s, the reply on the viewer
in ~1.4 s; at the default 4 s poll, expect up to ~4 s each way plus the push and fetch.

*Machine-to-machine transfer* (`src/daemon/transfer/`, `sidecar/`). Files move between machines
peer to peer over [iroh](https://iroh.computer) (QUIC, hole punching, n0's public relays as the
fallback), never through the state repo, and with no Tailscale or SSH. The data plane is
`helm-iroh`, a Rust sidecar (iroh 1.0.0, iroh-blobs 0.105.0, pinned in `sidecar/Cargo.lock`)
that helmd spawns and supervises (restart with backoff) and talks to over stdio, one JSON object
per line: `import(path) -> {hash, format, size, files}` (a directory becomes a `hashseq`: a
manifest blob of `[{path, size, hash}]` followed by every file, so the receiver can verify and
resume per file), `fetch(nodeId, hash, format, dest[, addrs])` (resumable: blobs already in the
local store are not fetched again), `status`, and `allow(nodeIds)`. Its secret key is
`~/.helm/iroh/secret.key` (its node id is stable) and its store `~/.helm/iroh/blobs/`. It serves
only node ids on the allowlist, which lives in memory and helmd sets at every start: the
`irohNodeId` of every other machine record, plus the `acceptNode` of each open offer it sent.
Other connections are refused before a byte is read; peers can read blobs, never push them. The
sidecar starts lazily, once the home has a state remote (or on the first send or accept), and
helmd publishes its node id in this machine's record (`machine.json`, then the state repo).
When the binary can't be started at all (missing, not executable), sends and accepts fail at once
with the reason, also between attempts, while the restarts go on.
helmd running from a checkout builds the binary itself (`mise run sidecar:build`, the Rust
toolchain mise pins) when it is missing or older than `sidecar/`'s sources, as after an
auto-update pull, and restarts the sidecar once no fetch runs; a failed build is retried after
an hour (`run/helm-iroh-build.log`; a log that can't be written is only a warning). Linux machines build it the same way, on the machine. The
sidecar needs no change for remote Drive reads (a later `transfer.fetch`): those are imports on
the holder and fetches on the reader.

The control plane uses the same refs as forwarded messages: an offer is a JSON file in the
receiver's `transfers/<machineId>` branch on the state remote (`TransferOffer`: id, from, to,
`kind` `voice`, `dir` or `file`, name, root hash, format, files, size, the sender's node id and
expiry, 7 days). `transfer.send` imports the path, records the offer in `run/transfers.json`
(machine-local), and pushes it. Each helmd polls its own box and the boxes it sent to with one
`git ls-remote` (every 10 s while the state remote is shared, and right after a send or an
accept); a new offer becomes a `transfer.changed` event (direction `in`, text "alpha sent voice
me (3 files, 48 MB)"). `transfer.accept` writes `accepted` with its own node id (`acceptNode`)
into the offer, so the sender allows it at its next poll even before the machine records sync,
then fetches with retries (1 s to 30 s backoff, about a minute in all) into a staging dir and moves it into place: a `voice` to
`~/.helm/voices/<name>/` (refused when it exists unless `replace`; replaced only after the fetch
succeeded), anything else to `~/.helm/inbox/<from>/<id>/<name>`. The outcome (`received` with
`landedAt`, or `failed` with the error) goes back into the offer; the sender reports it as its
own `transfer.changed` (direction `out`) and removes ended offers from the box.
`transfer.reject` marks it `rejected` without fetching. `transfer.list` reads the ledger and the
sidecar's state.

*Handover requests* ("Switch here", `helm agent acquire` on a viewer). `handover.acquire` of an
agent another machine holds with a live lease never takes it: it writes a `handover-request` file
(`kind`, the requesting machine) into the agent's inbox and waits (`waitMs`, default 60 s). The
holder takes it in order with the messages, answers `handover-ack` into the requester's replies
box, and runs `handover.release` to the requester as soon as no turn of the agent runs (`refused`
with the reason when the release fails). The requester keeps the request in `run/mail.json`, polls
every 1 s while it is open, and runs `handover.acquire` when the release lands, also after the call
timed out (the request stays open 15 min). The timeout says "busy" when the holder answered and
"may be offline" when not; `takeOver: true` waits instead until the lease expires and takes it over
then. An expired lease is taken over directly (`force`), as before.

With a remote, helmd acts only for the agents whose lease it holds (`actsHere`): at start, after a
claim, and in every background path (leftover runs settled, restart recovery, waiting messages,
schedules, digest and needs-you writes, work-log backfill). A **free** agent (no lease, or released
and not yet taken) runs nowhere, so two machines sharing a home never both act for it; the one
exception is an agent created on this machine, which runs while its claim is in flight or retried
on the heartbeat. `helm state init --remote` claims the lease of every agent in the home, `helm
state clone` fetches the leases, and `lease.claim` (`helm lease claim [--all | <agent>…]`) takes
free leases on a home shared before that: never one another machine holds or one handed over to
another machine, and it moves no worktree or thread (that is `acquire`). helmd then does for the
claimed agent what its start skipped.

*Handover* (`src/daemon/handover/`). `handover.release` (`helm agent handover <agent> --to <m>`):
check the target's policy; quiesce (running turns pause at a step boundary, or stop now with
`interrupt`); `wip:` commit and push every thread branch to the project's remote; move waiting
messages into `agents/<id>/handover.json`; sync state; release the lease with `handoverTo`; clear
the secrets cache. A failure puts everything back and the agent runs here again.
`handover.acquire` (`helm agent acquire <agent>`): sync; refuse on policy or readiness before
the lease is touched; take the lease; find the project (the `config.local.json` map from the
normalized remote, else the stored path); per thread rebase paths from the old Helm home,
recreate the worktree from the pushed branch (one still here from before is fast-forwarded to
it; one with later local changes or a diverged branch blocks the thread with the reason), and
rewrite the session header's `cwd` (Pi runs tools in the header's cwd, spike P0-13); restore
waiting messages; rebuild history for the agent; resume paused threads with a `[helm]` note that
they moved machines and where they now work; run the scheduler once (an overdue schedule fires
once). The integration test `test/integration/portable.test.ts` runs this across three temp
homes; `test/live/handover.live.ts` checks the resume on the real Pi.

*Work log ids.* Event seqs are per machine, so `WorkLog` shifts a batch below the log's last seq
past it and ends every new entry id with a 4-character tag of the machine id (`e601-k3x9`): ids
stay unique when two machines' logs merge, and the log keeps growing on the machine an agent
moved to.

## Threads

A thread is a full Pi session with the `thread` role. The extension injects the agent's
`THREADS.md` into the system prompt on every turn (re-read each turn, so rule changes apply) and
adds the background tools (see Background commands), `report` (leave a file in the Drive's `reports/`; the agent is not woken for
it, helmd lists the file's path in the thread's next report) and `ask_agent` (set the
thread to `needs_input` with a question). The final assistant message of a turn is the
report the agent receives. Threads cannot start Helm threads; they can use whatever
subagent tools the user's Pi already has.

*Built in WP5* (`src/extension/thread/`): "every turn" means every run (`before_agent_start`).
Three prompt sections: `helm_thread` (who the thread works for, where it works, that no human
watches, that `[helm]` messages come from Helm and the rest from its agent, that its final
message is a report for a reader who did not watch it work, when to use `ask_agent`), `thread_task` (the thread's original task, so it survives compaction), and
`thread_rules` (`THREADS.md`, re-read each run). `ask_agent` tells the model to end its turn after
asking; helmd (WP2) must keep the thread `needs_input` when that run settles.

For a git project, a thread works in its own worktree on branch
`helm/<agent>/<thread-slug>`, created from `baseBranch` (default: the current branch of the
repository it works in). *WP2:* the thread slug is the slugified name, with `-<n>` appended when that branch
or directory already exists (*WP8:* then `-<n>-2`, `-<n>-3`, … until both are free). When `projectDir` is a subdirectory of the repository, the
thread's `cwd` is the same subdirectory of the worktree. *WP7, WP8:* a `cwd` passed to
`thread.start` that lies inside **any** git repository (the project, another checkout of it,
another repository, also for an agent without a project) gets a worktree of that repository by
default, and the thread works in the same place of it; only a `cwd` outside every repository is
used as given, and `worktree: true` with such a `cwd` is rejected. Only `worktree: false` puts a
thread in the user's own checkout. (WP8 found that an agent without a project, which its prompt
tells to pass a repository as `cwd`, put thread straight into the user's checkout.) `baseBranch`
must resolve to a commit and must not start with `-` (it was passed to `git worktree add` where
`--no-checkout` was read as an option); git gets `--` before paths. A bare repository or a
directory inside `.git` is refused as `projectDir` or `cwd`. helmd's git calls and its Pi children
do not inherit `GIT_DIR`, `GIT_WORK_TREE`, `GIT_INDEX_FILE` and the other variables that
redirect git to another repository. The thread prompt tells a thread with a worktree to work only there: the
original checkout (`worktree.repo`) belongs to the user, so it must not edit, commit, or switch
branches there even when its task names that path (a live thread whose brief said
"Repository: /tmp/proj on the main branch" committed on `main` in the user's checkout), and it
commits on its own branch without merging unless asked. `thread.archive` keeps the worktree (`thread.unarchive`, user or agent, restores the thread as `stopped` and its done task to active; refused when the worktree is gone);
with `removeWorktree` it runs `git worktree remove` without `--force`, so uncommitted work makes
it fail (InvalidState, thread left `stopped`); the branch is never deleted. Note that git
deletes *ignored* files (`.env`, local databases, `node_modules`, build output) of a worktree it
removes without asking; only modified and untracked files make it refuse.

**Build output on archive** (`src/daemon/build-output.ts`). A kept worktree still drops its
rebuildable build output: when a thread is archived (`thread.archive`, a task done or cancelled,
`agent.delete` without `removeWorktrees`), helmd deletes the Cargo `target/` dirs of its worktree
in the background (`target/` with a `CACHEDIR.TAG` inside or a `Cargo.toml` beside, up to 3
levels down, never through a symlink, `node_modules` or `.git`). Guards (`pruneRefusal`): the
thread has a worktree of its own, it resolves (realpath) strictly inside `~/.helm/worktrees`, it
is not the repository itself, and no other thread that is not archived has it as worktree or
works inside it. Each dir is renamed into `~/.helm/worktrees/.trash/` first, so a build in a
reused (unarchived) worktree finds no target and rebuilds, then removed by `nice rm -rf`; the
log names what was freed, and failures. Sources, branches, `node_modules` (an APFS clone) and
the worktree stay. `helm worktrees --prune-build` does the same, with the same guards, for
archived threads' worktrees on demand; `helm doctor` sums the target dirs under the worktrees
root (one `du`, stopped after 5 s: then "at least") and warns at 50 GB, or at 1 GB when the
disk has under 10% free. A shared `CARGO_TARGET_DIR` was ruled out: it still rebuilt per worktree.

**Starting a thread** (`Supervisor.startWorktree`, `thread-worktree.ts`). `thread.start` checks its
parameters, saves the thread with `worktreePending`, queues the task and answers; the worktree is
made and seeded after that, one at a time per repository, and the first run starts when it is
there. (It used to be made before the answer: in a large repository that took 85–95 s, clients gave
up after 30 s with "timed out", and the thread appeared anyway, so agents started it twice.)
Meanwhile the thread is `idle`, shown as starting; messages to it wait for the first run. A failure
sets `error` with git's reason and reports to the agent; the next message tries again. Stop,
archive and a handover end the making (git and the clone run in their own process group) and throw
away what it left. A restart does too, and the next helmd makes the worktree again; it first ends
a git that a killed helmd left running. A branch that has commits of its own is never thrown away:
the thread fails instead. `thread_start` sends a `startId`; when the reply is lost it looks for
the thread with that id, and never tells the model to just try again.

**Worktree seeding** (`src/daemon/supervisor/worktree-seed.ts`). Right after `git worktree add`,
helmd gives the new worktree the ignored dependency and build directories of the checkout it was
made from, as copy-on-write clones: APFS `clonefileat(2)` (run through `/usr/bin/perl`'s
`syscall`, as Node has no binding) or GNU `cp -a --reflink=always` on Linux. APFS holds the
volume's write lock for the whole of one directory clone, so helmd clones in pieces of at most
2000 entries (`CLONE_PIECE_ENTRIES`): a larger directory is recreated with its mode and times and
its entries cloned the same way. In one call, a 640k-entry `node_modules` (warp-monorepo) took
52 s, and every write on the volume (helmd's state files, the app, the editor) waited that long:
the app froze on each thread start. In pieces it takes 85–95 s and no write waited over 70 ms.
Both fail instead of copying, so another filesystem or volume gets nothing (`cp -c` is not
used: it falls back to a full copy). Which directories: `seed` in `.helm/worktree.json` of the
worktree (`false`, or a list of paths or `{ path, match }`), else detected from tracked files:
`node_modules` next to each `package.json` with a lockfile in its directory or above, `target`
next to each `Cargo.toml`. A directory is cloned only when git ignores it in the source, it is a
real directory there, it is absent in the worktree, and every `match` file (a `node_modules`'s
lockfile) is byte-identical in the source and the worktree's base commit; otherwise the thread
installs as before. The clone goes to a hidden sibling and is renamed into place, so a failure
leaves nothing. Seeding never fails thread creation: outcomes go to helmd's log. Measured on
Helm (750 MB `node_modules`): 0.4 s and ~20 MB of real disk instead of `npm ci`'s 6–7 s and
775 MB. Clones share blocks until either side writes; deleting a cloned file (`npm`, `cargo
gc`) frees only blocks no one else holds and never touches the source. Tracked files stay with
`git worktree add`: they are a few MB in every project (Helm 12 MB), where `git-twig` measured
1.2 s against git's 0.16 s; a repository can opt in with `"twig": true` in `.helm/worktree.json`
of its checkout, and helmd then runs `git-twig new` when it is on PATH, falling back to git when
twig fails before creating anything.

*WP9, cleaning up:* `worktree.list { agentId?, includeRemoved? }` describes each thread's
git worktree (`ThreadWorktree`: exists, branch exists, dirty, merged into `baseBranch`, removable,
and a note naming the first changed paths), and `worktree.remove { threadId, deleteMergedBranch?
}` removes a finished one: the thread is archived, or it is `idle`/`stopped`, not held or
queued, its branch merged and its worktree clean (then it is archived as part of the removal).
The worktree goes with `git worktree remove` (never `--force`); the branch with `git branch -D`
only after `git merge-base --is-ancestor <branch> <base>` (or the repository's HEAD when the
base was a commit). `helm worktrees [agent] [--remove] [--all]` is the CLI. Live, the user's
pi-lens extension left an untracked `.pi-lens-probe-home/` in every worktree, which makes them
dirty; Helm names such paths and leaves deleting them to the user. A fresh worktree has only
tracked files: the thread prompt says so (set up inside the worktree, read but never change the
original checkout), the agent prompt tells the agent to record project setup in `THREADS.md`,
and the `THREADS.md` template has a "Setting up a fresh worktree" section for it. A project that
is not a git repository runs thread in the project directory; an agent without a project gets
a new, empty scratch directory per thread under `worktrees/<agent>/` (*WP8:* never an
existing directory, which could be a deleted agent's worktree). An agent id is not reused
while `agents/<id>` or `worktrees/<id>` exists, so a new agent with an old name gets
`<name>-2`.

Child Pi processes have no human at the keyboard. `helmd` answers extension UI dialogs from
children itself: it cancels them and tells the thread to use `ask_agent` instead.
*Verified in WP1* against Pi 1.5.2: `select`/`confirm`/`input`/`editor` arrive as
`extension_ui_request` records and block until an `extension_ui_response` with the same id;
`{"cancelled": true}` makes `confirm` return `false` and `select` return `undefined`.
`RpcPiChild` cancels by default (pluggable `dialogHandler`) and emits a `dialog` event with
the request and answer, which is where WP2 can tell the thread to use `ask_agent`.
Fire-and-forget records (`notify`, `setStatus`, `setWidget`, …) are emitted as `ui` events.

## Delivery

`agent.send` and `thread.send` take a mode:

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
- Pi's RPC cannot abort one tool call, only the run. `thread.cancelTool` therefore ends the process
  tree of one `bash` call: the shell's record (`BASH_ENV`) holds its command, helmd matches it to the
  open call and refuses when it finds none or two, and Pi's tool returns as if the command had died.
  A `tool_result` hook (`src/extension/tool-cancel`) adds who cancelled it.
- A run's final text is only the last assistant message's text. When the model has finished an answer
  and Pi goes on in the same run with a queued message, `RpcPiChild` emits `answer_end`, and helmd
  publishes that answer as its own `agent.reply` at once; the rest of the run counts as a new turn.
  So a `[helm]` message, or another user message, taken up behind an answer never replaces it. Messages
  steered in between tool calls share the one answer (`inReplyToAll` lists them). A thread's answer is
  not sent at once but kept for its report (`PendingState.answers`, see "Reports").
- A `[helm]` note that should not cause a turn (`noteForNextRun`: a merged or closed pull request, a
  quiet thread, the user writing to a thread directly) is never put into a running turn: it waits for
  the thread's next run. A pull request's note is dropped, when made or when it would go out, once its
  task is over or its thread archived and no worktree is left; the digest keeps the done line.

*WP7:* `agent.send` is idempotent on `messageId` per agent. A second send with an id
helmd already accepted for that agent (a retry after a reconnect, an escalation that routes a
message the router already sent, or the same request twice at once) delivers nothing and
returns the original `agentId`, `messageId`, and `delivery` with `duplicate: true`. A send
that failed with `PiError` kept the message for the next run, so it counts as accepted
(`delivery: "waiting"`); other failures are forgotten and a retry delivers. helmd remembers the
last 2000 ids and seeds them on start from the user `agent.message` events at the tail of
`events.jsonl`, so retries across a restart are recognized (*WP8:* a `PiError` send also
publishes `agent.message` with `delivery: "waiting"`, so it is seeded too). The key is
(agent, message id): `routing.correct` resending the same id to another agent is a new
delivery, and so is moving it back to an agent it was moved away from (A → B → A; WP8 found
that this delivered nothing although A had been told to drop it).

## Handoffs

An agent passes what it knows to another agent with a **handoff**: a self-contained write-up
saved in the receiver's Drive and delivered to it as a `[helm]` message. Two paths share one
delivery:

- **Direct.** The agent calls `agent_handoff { to, title, body, refs? }` → `agent.handoff`
  (AGENT role only; the sender is the connection's agent). Agents use it when the user asks or
  when it clearly helps the other agent's work, never to assign tasks (agent prompt).
- **Through Orchestrator or the CLI.** The user says "pass what Research found about X to Board".
  The Orchestrator model calls `helm_handoff { from, to, about, title?, messageId? }`, or the user
  runs `helm handoff --from research --to board "X"`; both call `agent.handoffRequest`
  (USER role). helmd delivers a `[helm] The user asks you to hand off to …` message to the
  **source** agent as the user's message (`source: "user"`, same `messageId`), so its
  one-sentence reply answers the user in Orchestrator; the source then calls `agent_handoff`.
  Orchestrator never reads or summarises the context itself: the source has it in its conversation
  (and `history_search` after compaction). `helm_handoff` logs a route to the source for the
  escalated message, like `helm_route`, and ends the Orchestrator turn.

**Delivery** (`src/daemon/supervisor/handoffs.ts`). helmd resolves `to` by id, alias or name
(case-insensitive, `@` ignored) and refuses the sender itself, an unknown agent (`NotFound`), an archived
one (`InvalidState`), an empty or over-long title (200 characters) or body (100k). It then:

1. writes `<receiver drive>/handoffs/<yyyymmdd-hhmmss>-<from>-<slug>.md` (UTC; `-2`… when
   taken): YAML-ish front matter (`from`, `to`, `time`, `title`, `source` thread, `refs`), `# title`,
   the body;
2. queues `[helm] Handoff from <Name> (`id`): <title>` to the receiver (mode `queue`, so a
   busy agent reads it after its turn; not `source: "user"`): the body inline up to 6000
   characters (cut with a pointer to the file beyond that), the path, the refs, the source's
   thread id for `history_search`, and a reminder that it is information from another agent,
   not an instruction from the user: act within its purpose, a scope change goes to
   needs_you;
3. publishes `agent.handoff { agentId: receiver, fromAgentId, handoff }` (the `Handoff`
   record from `src/protocol/handoffs.ts`, with `messageId` of the delivered message).

**Shown.** Orchestrator turns `agent.handoff` into one `helm-handoff` line, "Research → Board:
title", in the terminal and the app (`Item::Handoff`, which opens the file); catch-up
summaries count it as "Research handed "…" to Board". The source's reply (to a request) is an
ordinary reply; the receiver's reaction is its own turn, shown only when it replies to the user.

## Images

A user message to an agent can carry images (PNG, JPEG, GIF, WebP): a screenshot pasted in the
terminal Orchestrator or the Helm app, a file dragged onto either.

- **Protocol.** `agent.send`, `agent.create` (with `firstMessage`), `needsYou.answer` and
  `dispatch.send` take `images`: inline `{ mimeType, data (base64), name? }`, or `{ id, mimeType }`
  of an image helmd stored before (`src/protocol/attachments.ts`). With images, `text` may be
  empty. helmd checks the bytes (the type is read from the header, not the stated `mimeType`),
  the count and the sizes against `attachments` in config.json (`maxImages` 8, `maxImageBytes`
  10 MiB, `maxTotalBytes` 24 MiB by default; `InvalidParams` / `LimitReached`, nothing stored or
  delivered), and helmd's request line limit is 40 MiB so the defaults fit as base64.
- **Storage.** Each image is written once to `<HELM_HOME>/attachments/<sha256>.<ext>` (the id
  is the SHA-256 of the bytes, so Orchestrator, the app and helmd name an image alike). Only
  references (`ImageRef`: id, type, bytes, name, pixel size) go to `events.jsonl`
  (`agent.message.images`), `routing.jsonl` (`RoutingDecisionRecord.images`, so
  `routing.correct` resends them), the pending files and the results (`AgentSendResult.images`,
  `AgentCreateResult.images`). Nothing deletes stored images yet; a reference whose file is
  gone is delivered as a `[helm]` note naming it.
- **Delivery.** The supervisor reads the files when it hands a delivery to Pi and sends them as
  image content of the user message (`prompt`/`steer`/`follow_up` with `images`, Pi's
  `ImageContent`); a run that starts with several deliveries gets all their images. Pi resizes
  them for the model (`images.autoResize`).
- **Router.** Images no longer escalate: an addressed (`@board`), classified, `/to`, or
  auto-created message carries its images (the classifier reads only the text). Images with no
  text and no address escalate (reason `images`), and the Orchestrator model sees them; `helm_route`
  and `helm_agent_create` forward an escalation's images with it.
- **Terminal Orchestrator.** Pi's TUI pastes a clipboard image (ctrl+v) as the path of a temporary file
  (`pi-clipboard-<uuid>.png`), and terminals insert the path of a dragged file. Orchestrator reads
  image file paths in a message (absolute, `~/`, quoted, backslash-escaped, `file://`) as
  attachments and keeps the paths in the text as typed (a `pi-clipboard-*` file, or a copy helmd
  stored for `/to`, reads `[image: name]` instead); on escalation it attaches them to the model's
  message too (`transform`). The routed item shows `🖼 1 image · name W×H`.
- **Helm app.** Images are sent with `dispatch.send { images }` and reach the hosted Orchestrator as RPC
  image content. Pi hands a slash command only its argument text, so for `/to …` (an agent's
  pane) helmd stores the images and appends their file paths instead, which `/to` reads like a
  pasted path. `dispatch.read` returns the images of user messages (`DispatchItem.images`, stored
  as it reads); routed items carry theirs in `details.images`. The app reads the stored files
  to draw thumbnails.
- **Not yet:** agents cannot pass images to threads (`thread.send`, `thread_send`), and the
  classifier does not look at images.

## Artifacts

Two things the user can open from the Helm app besides the chat.

- **Published artifacts** (like Claude.ai's): an agent or threads deliberately publishes a
  document, page, diagram or image to show the user. It has an id, keeps every version, is linked
  from the chat message (and from digest items) and opens in a panel of the app.
- **Output files**: files a thread produced (thread reports, artifacts, and files a thread
  declares: a screenshot, a generated doc). Listed per thread (the inspector) and per agent (the
  agent pane); each opens from the app.

### Artifact model

`src/protocol/artifacts.ts`.

```text
Artifact          { id, agentId, threadId (first publisher), title, kind, version (latest),
                    createdAt, updatedAt, versions: ArtifactVersion[] (oldest first) }
ArtifactVersion   { version (1, 2, …), threadId, title, kind, file (name in the artifact's
                    directory), bytes, mimeType, createdAt, note?, video? }
kind              "markdown" | "html" | "svg" | "mermaid" | "image" | "video"
ArtifactVideoInfo { durationSeconds?, fps?, width?, height?, codec? (ffprobe), poster? (file),
                    manifest? (file), scenes?: VideoScene[], transcript?: VideoSegment[] }
VideoScene        { id, name, start, end (seconds), source?: { file, line? } }
VideoSegment      { start, end (seconds, film time), text, kind?: "voiceover" | "caption" |
                    "on-screen", scene? (filled in from the midpoint), speaker? }
```

- **Video.** `kind: "video"` publishes an mp4 from `path` (checked by its `ftyp` header), copied
  atomically (temp file, rename) as `v<n>.mp4`, at most `artifacts.maxVideoBytes` (config,
  default 500 MiB; `LimitReached` names it). helmd runs `ffprobe` for the facts and `ffmpeg` for
  a poster (`v<n>.poster.jpg`) unless the publisher gives `poster`; both are optional, and
  without them the publish succeeds with `warnings`. An optional scene manifest (`manifest`,
  `{ scenes: VideoScene[], transcript?: VideoSegment[] }`, a file path or the JSON itself when the
  value starts with `{`) is validated and kept as
  `v<n>.scenes.json`; an invalid one is ignored with a warning. The transcript is one flat list
  in film time next to the scenes (at most 5000 segments of 2000 characters; sorted by start; a
  segment without `scene` gets the scene its midpoint is in); a bad transcript drops only the
  transcript, with its own warning. The publisher may instead give a WebVTT or SRT file
  (`transcript`): a cue with a `<v Name>` voice is voiceover (speaker Name), others captions;
  when the manifest has a transcript too, the manifest's wins with a warning. Comments on a video carry `video: { t, frame, point?, region?, range?,
  scene?, snapshot?, transcript? }` (point and region in 0..1 fractions; scene must be in the manifest); Send writes their place
  ("at 0:12.4 (frame 372, scene intro, Film.ts:140)") and attaches the snapshots as images.
  Comments on an image carry `image: { width, height, point?, region?, crop? }`: point and region
  in the image's own pixels from the top-left, `width`×`height` its size, `crop` the region (or the
  surroundings of the point, ringed) as an image; Send writes "On v2, point (412, 96) of 1280×800
  (crop attached):" and attaches the crops. The app (`blood/picture.blood`) makes them: a click on
  the image drops a pin, a drag draws a region; the explicit Enlarge button opens the lightbox.
  `transcript: { segment, last?, quote, edit? }` marks a comment on transcript text (segment
  indexes into the version's transcript, `quote` must be in the text of segments `segment..last`);
  with `edit` it is a **transcript edit**: one segment's full new text (empty: remove the line),
  queued as a draft like any comment, its `text` an optional note. The published version is never
  changed: Send asks the agent to change the narration or caption to the new words, re-render and
  publish a new version ("Transcript edit on v1: change the voiceover from 0:08.2 to 0:11.0
  (scene prompt, Film.ts:383, segment 3) from "…" to "…".").  The
  CLI shows them with `helm artifact list|show`. The app (`blood/video.blood`) plays the mp4 with
  AVFoundation in the panel and full screen (space, frame step, scrub, time/frame/scene
  readout): a click on the frame makes a point comment, a dragged box a region, a ⇧-drag on the
  timeline a range; each new one sends the exact frame (decoded from the mp4, mark drawn on) as
  its snapshot. Comments of the version show as pins, boxes and timeline ticks; cards show the
  poster and duration. The timeline draws the scenes as faintly tinted segments with a hairline gap;
  hovering it shows a card (`4 · Security boundaries`, the time, a thumbnail decoded per 2 s bucket
  after a 90 ms rest, cached). The speed button next to Play cycles 1× 1.25× 1.5× 2× 0.75× (`<` `>`
  climb a ladder), kept for the session; the frame number is time × the manifest's fps (not the
  player's `minFrameDuration`, a timescale tick); older comments' numbers are recomputed from `t`.
  With a transcript (`blood/video.blood`) a "Transcript ·
  Comments" pane lists its lines by scene with their times: beside the expanded video from 860 pt
  wide (`SIDE_MIN_W`), under the player otherwise (capped at 340 pt so the player stays in view).
  A press on a line seeks to it; while playing the line on screen is highlighted and kept in view
  (not for 4 s after the user scrolls the list). Selected words (or a whole line) get a transcript
  comment, composed under the line; a line's Edit queues a transcript edit as a draft.

- **Corte films.** Agents make videos as corte films (TypeScript; the `helm-video` skill in
  `src/extension/skills/`, added through Pi's `resources_discover`). helmd owns one pinned corte
  toolchain in `~/.helm/tools/corte/` (`video.ensureCorte`, `src/daemon/video/`): the pin
  (`CORTE_TOOLCHAIN`, `src/protocol/video.ts`) is installed with `bun install` (Bun from PATH,
  else mise's), then `corte install speech kokoro` into corte's own cache, then stamped
  (`helm-toolchain.json`) with a `bin/corte` wrapper; one install at a time, a call waits at most
  20 s and answers `installing` (call again). `helm doctor` checks Bun, FFmpeg (never installed
  by Helm: `brew install ffmpeg`), the pin, the speech model and the narration voice; `--fix`
  runs the install.
  `artifact_publish` with `film` (a directory, relative to the agent's Drive: `films/<name>`)
  runs in the agent's or thread's process (`src/extension/agent/video/`): a directory without
  `Film.ts` gets the starter instead of a publish; otherwise it links the film's `node_modules`
  to the toolchain's (one `corte-video`, so fonts work), renders `out/film.mp4` with
  `--incremental`, turns `corte timeline --json` into `out/manifest.helm.json` (a scene per shot,
  id the slug of its key, source the `Film.shot(` line or the shot's first spoken line found by
  text; a `voiceover` segment per dialogue line) and publishes both through the usual
  `artifact.publish`.
- **Narration voice.** Films cast their narrator with `helmVoice()` from `helm-voice`, a package
  helmd writes into the toolchain's `node_modules` (source `src/daemon/video/helm-voice/`; the
  `bin/corte` wrapper sets `HELM_HOME`). It reads `video.voice` (config.json, default `me`) and
  the profile `~/.helm/voices/<name>/voice.json` with its `reference.wav`, set up by
  `video.addVoice` (`helm video voice add <name> --reference <clip> --text …`, CLI only; the clip
  and its transcript stay on the machine). An `omnivoice` profile narrates in the user's cloned
  voice: helmd installs the OmniVoice engine (`OMNIVOICE_TOOLCHAIN`: a uv venv in
  `~/.helm/tools/omnivoice/` with Helm's `helm_omnivoice.py`, models in Hugging Face's cache;
  Apple Silicon only) in the same `video.ensureCorte` job, after corte, when the configured voice
  needs it; a failed engine install leaves corte ready and is retried only with `retryVoice`
  (`helm doctor --fix`) or a restart. Corte's custom-voice hook (`Speech.cached`) calls the engine
  once per render with every line not yet in corte's speech cache (keyed by the text, the
  reference's hash, the model and `video.takes`); the engine makes `video.takes` takes a line
  (default 3), scores each like the voice lab's pipeline (ECAPA likeness to the reference, pitch
  range and pace, Whisper rejecting misread words and long stalls), keeps the best, trims and
  levels it to -20 LUFS. When the voice cannot be used (not set up, reference gone, engine
  missing) the film is narrated by Kokoro `am_michael`; `helm-voice` writes what narrated it to
  `out/voice.helm.json`, which `renderFilm` turns into a warning (fallback) or a note (new lines,
  seconds, likeness). `voice: "kokoro"` asks for Kokoro outright; a voice set up and not
  configured is not a fallback (no warning), nor is the default `me` before any clone exists.
- **Id.** A slug (`[a-z0-9][a-z0-9-]*`, at most 64), unique per agent: the agent and its threads
  share one namespace. `artifact.publish` without an `id` allocates a new one from the title
  (`design-notes`, then `design-notes-2`); with the `id` of an existing artifact it adds a version.
  So republishing is explicit: an agent reuses the id the first publish returned.
- **Versions** are immutable files; the title and kind may change between versions (the
  artifact's title and kind are its latest version's). Nothing deletes artifacts in v1.
- **Limits.** Text kinds at most 2 MiB (UTF-8), images at most 10 MiB and PNG/JPEG/GIF/WebP by
  their header (as Images), 200 versions per artifact. `InvalidParams` / `LimitReached`, nothing
  stored.
- **Images must be showable.** helmd checks an image artifact, a given video poster and a review
  gallery's files before storing them (`src/daemon/image-check.ts`): whole, a variant the app
  decodes, at most 65,535 px a side and 256 Mpx; else `InvalidParams` says what is wrong. PNG is
  checked to the last row; JPEG, GIF and WebP by structure. The app scales an image over 8192 px a
  side down to show it (`blood/image_load.blood`); the stored file and comments keep its own pixels.

### Storage

In the agent's Drive: `drive/artifacts/<id>/artifact.json` (the `Artifact`, rewritten
atomically on each version) and `v<n>.<ext>` (`md`, `html`, `svg`, `mmd`, `png`/`jpg`/`gif`/`webp`),
and `images/<content hash>.<ext>`, the copies of the local images its markdown versions embed.
The Drive is the agent's home, so the agent reads its artifacts with its own file tools, and
an agent's artifacts go where the agent goes (archived with it, moved to `deleted/` with it).
Only helmd writes there, like the rest of Helm state.

**A document keeps its images** (`src/daemon/supervisor/artifact-images.ts`). A document is often
written in a worktree that is removed after the merge, so `artifact.publish` copies every image a
markdown body embeds by relative path (`![a](before/a.png)`; reference style too, not in code) and
records them on the version: `images`, normalised relative path → file name. An image that is the
same in several versions is stored once. The source is found under the rules of
`artifact.resolveLink`; PNG, JPEG, GIF and WebP up to 10 MB, SVG up to 2 MB, at most 100 images and
50 MB a version. An image that is missing, too large, outside the root or damaged does not stop the
publish: the result's `warnings` name it, so the agent can fix it and publish again. Other relative
links (a page, a folder, a video) are not copied: what they need in turn has no bound, so they work
only while their files exist.

Versions published before this get their copies in the background when helmd starts and when the
document is opened (`artifact.get`), from what the source files hold then. That is safe to repeat:
images already kept are not read again, missing ones are tried again, and `artifact.json` is written
only when an image was found. Only the machine that holds the agent does it.

### Tools and the chat link

- **`artifact_publish`** (agent and threads): `{ title, kind, body? , path?, id?, note? }`. `body` is
  the text (markdown, HTML, SVG, mermaid source); `path` names a file to copy instead (an image
  or screenshot, or a large text file; absolute, a regular file). One of the two. It calls
  `artifact.publish` and returns the artifact, the new version, and its **link**.
- **The link** is `helm://artifact/<agentId>/<artifactId>` (`?v=<n>` for one version). Agents put
  it in their message as a Markdown link (`[Design notes](helm://artifact/helm/design-notes)`).
  The app opens the artifact panel on a click, and draws a card under every message whose text
  links artifacts (title, kind, "Open"). Terminal Orchestrator shows it as a plain link. A digest
  item may carry the same link (`link`), and a click on the item opens the artifact.
- **Reports to the agent.** An artifact a thread published during its run is listed in
  the run's thread report (`Artifacts published: [title](link) (v2)`, as `Report files:` lists reports), so
  the agent can pass the link on.
- **Report or artifact?** (the prompts say this): a *report* is a write-up for the agent
  (findings, logs), read by agents; an *artifact* is something the user is meant to look at
  (a design doc to review, a diagram, a mockup, a chart, a screenshot) and may be revised.

### helmd methods and events

- `artifact.publish { agentId?, threadId?, id?, title, kind, body?, path?, note? }` →
  `{ artifact, version, link }`. Agent and threads (their own thread: the publisher is the calling
  thread), and the CLI (with `agentId`). Publishes `artifact.published { agentId, threadId,
  artifact, version }`.
- `artifact.list { agentId?, threadId? }` → `{ artifacts }` (newest change first; `threadId`:
  those the thread published a version of). All roles, scoped to the caller's own agent.
- `artifact.get { agentId?, id, version? }` → `{ artifact, version, path, text? }`: the absolute
  path of the version's file, and the text for text kinds. All roles, scoped likewise.
- `artifact.resolveLink { agentId, id, version?, href }` → `{ path, kind: "file" | "dir" }`: a
  relative link in a markdown artifact (`[mockup](mockup.html)`). An image the version keeps
  (`images`, above) is its copy in the Drive, fetched from the holder when the agent runs on another
  machine. Anything else resolves against the version's
  `linkBase`, which publish records: the published file's directory (`from: "file"`, exact), or
  for a body the publisher's cwd (`from: "cwd"`, then a unique match at most 4 directories below
  it, skipping `node_modules`, `.git` and dot directories). Versions from before have no
  `linkBase` and use the publishing thread's cwd the same way. `root` is the thread's worktree (or
  cwd) when the base is inside it: only plain relative paths resolve (no scheme, no absolute or
  `~` path), never outside `root` (`..` or a symlink), and the target must exist (NotFound
  otherwise). The user's views only. The app opens the result (`blood/doc_links.blood`): HTML in
  the browser as a `file://` URL, a folder in Finder, Markdown, text and images with their
  default app, anything else revealed; a failure is a note above the document. Chat and feed
  Markdown have no base, so their relative links stay inert.
- Images in a markdown artifact (`blood/doc_images.blood`): `![alt](helm://artifact/<agentId>/<id>)`
  (`?v=<n>` pins a version) embeds an image or SVG artifact through `artifact.get`, and a relative
  path to an image file embeds it through `artifact.resolveLink`; the app decodes the file at the
  path helmd returns, fits it to the column and opens it in the lightbox on a click. Any other
  source, or one that does not load, is a placeholder with the alt text. The `artifact_publish`
  tool description tells agents to embed images this way.
- `output.add { threadId?, path, title? }` → `{ file }`: a thread declares a file it produced.
  Agent and threads, their own thread only. Publishes `output.added { agentId, threadId, file }`.
- `output.list { agentId?, threadId? }` → `{ files }`: newest first, each with `bytes` and
  `missing` (the file is gone) checked at the call. All roles, scoped likewise.

### Output files

No scanning of worktrees: a thread's output files are the ones Helm saw it make.

- `thread.report` adds the report (`kind: "report"`), `artifact.publish` adds the artifact (`kind:
  "artifact"`, one entry per artifact, moved to the top on each version), `output.add` adds a
  declared file (`kind: "file"`). The index is `agents/<id>/outputs.json` (`OutputFile { path,
  threadId, kind, title?, artifactId?, time }`, newest last, at most 1000), written by helmd.
- **`share_file`** (agent and threads) wraps `output.add`: "list a file you made (screenshot,
  generated doc, export) so the user can open it". The path stays where it is; helmd records it
  (absolute, an existing regular file) and does not copy it.
- Reports written before the index existed are found in `drive/reports/` (that directory is
  Helm's; the thread id is in each report's header) and merged into `output.list`.

### The app

- **Artifact panel.** An artifact opens in the inspector's place (closing it returns to the
  thread that was open). Head: title, kind, "v2 of 3", publisher, time, the version's note;
  "‹ Older" / "Newer ›" step through versions ("Open in browser" for HTML); header icons
  comment on the document, download the version shown and reveal it in Finder (in full screen
  too, where "Source" shows markdown, SVG and mermaid as text). Download copies the version's
  file (`artifact.get`'s `path`: a document's `.md` source with its `helm://artifact` links
  unresolved, `.mmd`, `.svg`, `.html`, the image or the mp4) into `~/Downloads` as
  `<title-slug>-v<n>.<ext>`, with no dialog and never over an existing file (` (2)`…); an inline
  note says "Saved to ~/Downloads/… · Reveal" and, for a document whose images loaded, offers
  "Save with images" (the same source with those images as `data:` URIs). A panel showing the latest version
  follows `artifact.published`. Body by kind:
  - `markdown`: Markdown, with native mermaid diagrams
    and links that open artifacts or the browser;
  - `mermaid`: the source drawn by the same native renderer (a fenced block);
  - `svg`: rasterized in-app, which resolves nothing outside the SVG's own
    bytes (no files, no network, raster-only `data:` images; size and node budgets). No scripts:
    resvg does not run any;
  - `image`: decoded in-app, fit to the panel;
  - `html`: **not rendered in-app** (the app has no web view) and its source is never shown. A
    click on an HTML artifact (a message link, a card, a needs-you link icon, an output entry)
    opens the page in the browser (`open <path>` on the version file); the panel keeps an HTML
    version only when it follows a new latest version, showing its preview. Cards show the
    preview with "Open in browser". The preview is a PNG helmd renders once per version with
    macOS Quick Look (`qlmanage -t`, WebKit, offline), at publish and lazily for older versions
    on `artifact.list`/`artifact.get`, one at a time; it is stored as `v<n>.preview.png` next to
    the version (`v<n>.preview.failed` marks a failure, never retried). `ArtifactVersion.preview`
    / `previewFailed` carry it, and `artifact.preview` announces it. helmd stores HTML with a Content-Security-Policy `<meta>` it inserts first in
    `<head>`: `default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src
    data: blob:; font-src data:; media-src data: blob:; form-action 'none'; base-uri 'none'`, so a page runs its own inline code but loads and
    sends nothing over the network (no CDN scripts, no beacons, no form posts to elsewhere).
    Why allow inline scripts: interactive pages (a chart, a mockup) are a main use, the author is
    the user's own agent, which already runs shell commands on this machine, and a `file://` page
    in the browser has no more reach than that agent; what the CSP takes away is the network, so
    a page cannot pull in remote code or leak what it shows. The tool asks for self-contained
    pages.
- **Cards in messages.** A message (agent replies in Orchestrator, thread transcripts) whose text
  links artifacts gets a card per artifact under it; the inline link opens it too. The Markdown
  only gains a link handler, so other changes to message rendering stay separate.
- **Output files.** The inspector lists the open thread's files (collapsed to a "Files (n)" row);
  the agent pane lists the agent's (newest 8, then "Show all"); both reload on
  `output.added` and `artifact.published`. A click opens: an artifact in
  its panel; Markdown and text files and images in the same panel, read from disk (at most 2 MiB);
  anything else is revealed in Finder (`open -R`), never opened, so a declared script or app does
  not run on a click.
- **Not in v1:** in-app HTML (a sandboxed web view), deleting or renaming artifacts, artifacts
  in the terminal Orchestrator beyond the link, diffs between versions, sharing outside the machine.

### Comments and questions

The user marks up a markdown artifact in the panel: select a passage (or the header's "Comment on document" icon)
and write. The composer offers **Comment** or **Ask** (a text ending in "?" starts on Ask; the
user's pick wins).

- **Comments** ask for a change. They stay drafts (editable, deletable) until "Send n comments",
  which sends them together; the agent answers with a new version.
- **Parts of a diagram.** In a mermaid diagram (in a document, on its own over the window, or a
  mermaid artifact) a press on a part opens the composer at it, and the part is lit while its draft
  stands; hovering shows what a press would pick. Parts (`blood/parts.blood`): nodes, edges and
  subgraph titles of flowcharts, and the same of state and class diagrams; participants, actors,
  messages, notes, block labels and branches of sequence diagrams; slices of pies. The comment icon in
  the diagram's corner is for the diagram as a whole, also when it can't be drawn. A drag pans, a
  double-click zooms. The anchor has no new shape: `quote` is the part's source line (a node's
  definition), `start` tells equal lines apart, and `text` is its title, `diagram message "hi" from
  "Alice" to "B" (2 of 2)` or `diagram as a whole`, which helmd puts beside the line for the agent.
  Review guides' diagrams have no comments of their own.
- **Questions** ask about the artifact and need no new version. One goes at once, on its own
  (`artifact.sendComments` with its id), and its answer shows under it in the panel, as a side
  thread: answers (markdown), the user's follow-ups, oldest first, "Waiting for <thread>…" while
  the user spoke last, and a "Follow up" field. A new answer marks the card ("New answer") until
  it is pressed. A question asked on the shown version sits beside its passage; older ones fold
  under "Earlier" with the sent comments.
  A long answer (over 360 characters, or with a table, code or a drawing) does not fit the margin
  (232 pt), so its card shows a preview with **Read answer**, which moves the card into the
  document's text column, after the block its passage is in (at the top for a question on the whole
  document); **Close** puts it back. The card is one more part of the cut document, like a
  decision's card (`blood/annotate/answer.blood`).
  A new version takes the place of the one shown in one step, and the line being read stays where
  it is. An open answer stays open by its passage ("Question asked on v2"), and Close then puts it
  under "Earlier", which is as wide as the document and its margin and so shows answers whole. A
  follow-up or comment being written, and the decision answers known, stay too.
- **Proposed changes.** When an answer suggests a change, the agent puts it in `artifact_reply`'s
  `proposal` (one short paragraph or a list, markdown, at most 4,000 characters) instead of asking
  the user to leave a comment. The panel shows it under the answer as a "Proposed change" box with
  **Accept**, **Edit** (change the text and add a note first) and **Dismiss**.
  `artifact.resolveProposal { agentId, id, commentId, replyId, action: "accept" | "dismiss",
  text?, note? }` (user only) resolves it. Accept adds a draft comment (a revision comment, the
  user's, `proposedIn: { commentId, replyId }`) on the question's passage and version, with the
  proposal's text, or `text` when edited, and the note after a blank line. It goes with the next
  "Send" like any draft, batched with the other drafts and decisions rather than sent at once,
  and its message says it is a change the agent proposed and the user accepted. Dismiss only
  marks it. The reply keeps `proposal: { text, state?: "accepted" | "dismissed", commentId?,
  resolvedAt? }` (no `state` while open; `commentId` is the draft). Each proposal resolves once;
  deleting its draft before Send opens it again. Replies without `proposal` (older files) propose
  nothing.
- **Storage.** `drive/artifacts/<id>/comments.json`, written by helmd only. `ArtifactComment.kind`
  is `"comment"` (the default; older files have none) or `"question"`; a question keeps
  `replies: [{ id, author, text, at, sentTo? }]`, where `author` is `"user"` or the answering
  thread's id. At most 100 replies of 16,000 characters each.
- **Who gets it.** Like comments: the thread that published the shown version, or its agent
  when that thread is archived or gone. One message carries both kinds in separate sections
  ("Questions: answer each with `artifact_reply`, do not publish" / "Comments: revise and
  publish"). A follow-up (`artifact.followUp { agentId, id, commentId, text }`, user only)
  stores the user's reply and sends a message quoting the passage, the question and the
  exchange so far, so the agent has the context even after a compaction.
- **`artifact_reply`** (agent and threads): `{ artifactId, commentId, text, proposal? }` → `artifact.reply`,
  which appends the answer to a sent question and changes nothing else (no version, no digest
  item, no needs-you). Both methods publish `artifact.comment { agentId, artifactId, threadId?,
  comment }`; the panel showing that artifact takes the comment as stored.

### Decisions

A markdown artifact can ask the user to decide something where the trade-offs are written down: a
Comark block component, portable to Obsidian and other Comark readers rather than a Helm-only
fence. There is no Plan entity; decisions belong to the artifact (`artifact.decide`,
`artifact.decisions`).

````md
::decision{#booking-link}
Which **booking link** model for v1?

```yaml [props]
type: choose            # choose | multi | text
options:
  - key: a
    label: One reusable link per show
    why: What was asked for.       # markdown
    recommended: true
  - key: b
    label: One link per invited guest
```
::
````

- **Parsing** (`src/store/decision-blocks.ts`). helmd parses the blocks at `artifact.publish` and
  keeps them on the version (`ArtifactVersion.decisions`: id, question, type, options, `default`,
  `settled`, `optional`, and the block's UTF-8 byte range and line). The props are a documented
  YAML subset parsed by hand (no dependency): `key: value` pairs, an `options` list of flat maps,
  plain/quoted scalars, booleans, flow and block lists, `|`/`>` block scalars, `#` comments.
  Anything else, a duplicate id, an unknown `settled` key or a limit (`DECISION_LIMITS`: 50
  blocks, 20 options) fails the publish with an error naming the line. Fence lines inside code
  blocks are not live, so a document can show an example.
- **Answers** (`src/store/artifact-decisions.ts`) live in `drive/artifacts/<id>/decisions.json`,
  one per block id: `picks` (option keys), `text` (a `text` answer, or a note), `state` `draft` or
  `sent`, and `previous` when a sent answer was changed. Only the latest version takes answers
  (`artifact.decide { agentId, id, version, blockId, picks, text?, clear? }`). An answer carries
  over to a new version while the block keeps its id, type and the picked keys; otherwise
  `artifact.decisions` marks it `stale` and the card asks the user to confirm again. A block the
  author wrote `settled:` into shows as decided and is never open. **Open** = not optional, not
  settled, and without a fitting sent answer.
- **Delivery.** Draft answers go with the comments' Send (`artifact.sendComments` with
  `includeDecisions`), in one message to the same thread as the comments:
  `[helm] The user decided in "<title>" (artifact <id>, vN): …`, each with its question and the
  pick, marked when it differs from the recommendation or changes an earlier answer, then the
  blocks still open, and the instruction to record the answers with `settled:` in the next
  version. Every change publishes `artifact.decision { agentId, artifactId, blockId, answer? }`.
- **Asking first.** "Ask" on a card asks the author a question (the same questions as above, with
  `ArtifactComment.decision` the block's id): it goes alone, at once, and leaves picks, notes and the
  open count as they are. The message carries the block's question and options and says where the
  decision stands (open: the question is not an answer; answered, settled or cancelled: it changes
  nothing). The question and its side thread draw inside the card. Settled, sent, cancelled and
  older-version cards take questions too.
- **Needs you.** One digest item per document with open blocks ("<title>: 1 of 2 decisions open",
  `link` to the artifact, the open questions as context; `decision-digest.ts`), added at publish,
  updated on every answer and send, and closed once nothing is open. A document with nine
  decisions makes one item, not nine.
- **Cancel the plan** (`artifact.cancelDecisions { agentId, id, version?, reason? }`, user only).
  When the plan is dead (the work went elsewhere, the doc is obsolete), the user drops the latest
  version's open decisions instead of answering them: "Cancel plan" in the panel's bar or on the
  doc's needs-you item asks first, with an optional reason. helmd records
  `cancelled { version, at, reason?, blockIds }` in `decisions.json` (beside `answers`), discards
  every unsent draft (a never-sent one is removed, a changed sent answer goes back to what was
  sent), drops the needs-you item (`dropped`, answer "Plan cancelled: <reason>") and sends the
  publisher one message, `[helm] The user cancelled the plan in "<title>" (artifact <id>, vN)`,
  with the reason and the cancelled questions, saying not to act on them. While it holds,
  `artifact.decisions` returns `cancelled` and no open blocks, and `artifact.decide` refuses. The
  record only applies to its version: a later version with open decisions opens them again and
  adds a fresh item. `artifact.reopenDecisions { agentId, id }` undoes it on the same version
  (item back, the publisher told). Both publish `artifact.plan { agentId, artifactId,
  cancelled?, open }`.
- **In the app** (`blood/decide.blood`). The panel cuts the document at the blocks' byte ranges:
  the text between them draws as markdown (each part keyed `s<n>`, so a selection maps back to
  source bytes and comments anchor as before; find searches the text with the blocks blanked
  out), each block as a card: the question, radio rows (`choose`) or checkboxes (`multi`) with
  label and `why`, a "Recommended" badge, a note field (the answer field for `text`), and the
  state (Open, Draft, Changed, Sent, Confirm again, Settled, Plan cancelled). A pick saves a draft
  at once; the bar shows "1 of 2 decisions open", "Cancel plan" and "Send 1 comment and 1
  decision" (once cancelled: "Plan cancelled" and "Reopen plan"; the cards take no picks and show
  the reason). Older versions show their cards read-only; Source shows the raw blocks.

## Guided review

A thread that finishes a branch writes a **review guide**; the user reviews the branch in the app
from that guide instead of from a raw diff. helmd does what must be correct (the diff, hunk ids,
validation); the thread supplies the story. helmd makes no model call, so the usage ledger has
no entry for it.

### Flow

1. The thread calls `review_skeleton` (helmd's `review.skeleton`): the `baseBranch...branch`
   diff as files and hunks with stable ids (`<path>:<head>:h<n>`), small excerpts, and a
   mechanical classifier (generated, lockfile, snapshot, rename, whitespace, docs, repeated
   edits). A skeleton over 12,000 characters goes to a scratch file (`$TMPDIR/helm-review/`);
   the tool returns its path and a per-file summary, and the thread reads it in parts.
2. It calls `review_guide` (`review.submitGuide`) with groups that reference hunk ids only,
   inline or, for a big guide, as a JSON or Markdown file it passes by `path` (format in
   `src/daemon/review/guide-file.ts`): a refused file is fixed in place instead of re-sent.
   helmd validates against the real diff: every id resolves, none twice, at most 8 groups and
   14 hunks per group, and a classifier-mechanical hunk may be promoted into a judgment group
   but a non-mechanical hunk cannot be demoted into the mechanical set. Omitted hunks go to an
   "Unassigned" group. A refused guide returns every error at once for one retry: unknown ids
   with the nearest real ids, and the hunks no group places. Text over a length limit is cut
   with a warning (the overview with a visible note), never refused; a guide file has longer
   text limits (`REVIEW_FILE_LIMITS`: overview 6000, why 1500, notes 800).
3. No guide (never submitted, thread archived, or two refusals): `review.get` serves a **flat
   guide** (`source: "flat"`: grouped by directory, non-mechanical first, banner "no author
   guide").
4. The agent links `helm://review/<threadId>` on its merge needs-you item (options Approve /
   Request changes). The app shows a Review button on such items and on thread rows with a branch.
5. The user steps through groups (`J` next, `R` reviewed), comments on groups, hunks or lines,
   and answers. A question can be answered by the thread with `review_reply` (`review.reply`).
6. **Approve** answers the needs-you item. When the item offers a merge of the version on screen and
   there are no comments, words or images with the approval, helmd merges it ("Merge on pick"; the footer says
   so before the press). Otherwise the agent is woken and merges. **Request changes** sends the
   drafted comments to the thread as one numbered message and answers "Changes requested". The
   review stays open where the user was ("Changes requested · <thread> working…"); more comments
   and another Request changes go to the thread as before.

A guide is keyed by `(thread, head sha)`. When the branch head moves the guide is **stale**
(shown as "guide is for abc123, branch is now def456") and the thread is asked to update it.

**Versions.** Every guide for a new head is a new version (`revision` 1, 2, …, numbered by
`createdAt`); helmd keeps them all, and a resubmit for the same head keeps its number.
`review.get` serves the newest by default and lists `versions`; `head` asks for an older one
(its guide, its own diff and hunk text, `stale` against the branch). `review.state` and
`review.setState` take the same `head`: marks are stored with the version's group ids
(`state.guideHead`), and moving to another version carries a group's mark only when the new
version has a group with exactly the same hunks. Comments and the verdict record the version
they were made on (`guideHead`). The app stays on the version it shows: a new one is offered
("New version available: v2", Load v2), never shown by itself; loading it keeps the reader's
place (the section sharing the most hunks). "v1 of 2" with ‹ Older / Newer › as on an artifact;
comments made on another version are listed on the overview, labelled with their version.

### Schema

`src/protocol/review.ts` (Effect Schema; the app's types generated). Stored by helmd only, in
`drive/reviews/<threadId>/<headSha>/guide.json`; the diff is never stored, only hunk ids.

```
guide    { version: 1, threadId, base, head, source: "author"|"flat", title,
           overview (markdown, <=1500; file <=6000), groups[], mechanical[], checks[], revision? }
group    { id, title, summary, attention: "judgment"|"skim", risk: "high"|"medium"|"low",
           why (<=600; file <=1500), hunks: [{ id, note? }] }          // order = review order
mechanical { id, reason, kind: rename|generated|lockfile|snapshot|docs|format, hunks[], sample[] }
```

Review state (`review.json` beside it, written through `review.setState`, user connections
only): per-hunk and per-group `reviewed`, comments, the verdict. A hunk's "Reviewed" marks that
hunk alone, a section's marks the section's own hunks (not those its files have in other sections);
the app derives the rest: a file is reviewed once all its hunks are, a group once it is
marked or all its own hunks are (the app then sends the group's mark too). `helm review <thread>` prints
a guide as text.

A comment on a gallery picture carries `anchor.image`: `{ src, asset, caption, width, height, point?,
region? }` in the picture's own pixels, as on an image artifact, and `crop`, the place cut out. It is
in the section that shows the picture (`groupId`, or none for the overview). `asset` is the picture's
content hash: a later version draws the mark only on the very same picture; otherwise the comment is
listed under its own version, and the message to the thread says so. A draft's words can change, its
place cannot. `summaryImages` are the pasted images of the general comment (`ImageRef`s of the
attachments, "Images"). They count as a comment without words, so an approval with one goes to the
agent instead of merging. The thread gets those images first, then the crops, as real images; the
agent gets the comment's images with the verdict.

### Soft gate

While a high-risk group is unreviewed, Approve shows "N high-risk groups not reviewed"; a
second click, "Approve anyway", overrides. It is never blocked.

### Methods

`review.get`, `review.skeleton`, `review.state` (any role), `review.submitGuide` (cli, thread; a
thread only its own), `review.setState` (user), `review.reply` (cli, agent, thread).

## Compaction

*Built after WP10* (`src/extension/compaction/`, registered by the agent, thread and Orchestrator
modules with their role). Pi compacts by itself only at `contextWindow - reserveTokens` (about
98% of a 1M window); no Helm session had ever got there (the largest reached 410k). Helm compacts
earlier, opencode-style: a summary written in the background and swapped in later at a boundary.

- **Thresholds** are absolute prompt tokens (`getContextUsage().tokens`, the whole request), per
  role: agent 120k start / 160k swap, thread 110k / 140k, Orchestrator 120k / 160k; 15k kept verbatim
  for agents and threads, 25k for Orchestrator (agents went from 25k to 15k with thin summaries: see
  "Thin summaries" below). The planner's token counts are its characters / 4 estimate times `tokenScale`
  (`plan.ts`): real prompt growth between consecutive assistant calls (their `usage`) over the
  estimate of what came between, pairs straddling the base compaction skipped, clamped to
  0.75-2.5, 1 with nothing to measure. Measured on thread sessions: about 1.65.
- **Minimum growth** (`minGrowthTokens`, default 40k): after any compaction the controller neither
  starts a summary nor swaps until the prompt is that far past its post-compaction size (the
  first `getContextUsage().tokens` after the compaction, which Pi reports as null until the next
  response; on `session_start`, `promptAfterBase`, the first call after the base compaction).
  Pi's own compaction is not held back.
- **Background summary** (`controller.ts`): at `turn_end`, `agent_before_settle` or
  `agent_settled` past `startTokens`, with no summary held or in flight and fewer than
  `maxFailures` failures, `planSummary` (`plan.ts`) walks Pi's session projection back from the
  end until `keepRecentTokens` and on to the nearest valid cut (a user, assistant, bash-execution
  or custom message, never a tool result). The model-visible messages before the cut (after the
  last compaction; system messages left out) go to `summarizeWithModel` (`summarize.ts`):
  `serializeConversation(convertToLlm(...))`, the newest part if too long for the model,
  `ctx.modelRegistry.complete` on `compaction.model` (else, or when the profile has no login for it, the session's model), one nudge if the
  reply misses a template heading. `prompt.ts` holds the thin template and the update variant
  (previous summary plus newer history); see "Thin summaries". Never awaited by Pi; aborted on `session_shutdown` and
  when any compaction lands. Status `helm-compaction` while it runs.
- **Thin summaries** (`prompt.ts`, `summarize.ts`): sections Goal, Current State, Decisions,
  Next Step, User Preferences, Files & Branches, Errors, Pointers. `planSummary` returns the
  session entry id of every summarised message (`entryIds`); with `historyThreadId` (the
  session's `HELM_THREAD_ID`; not for Orchestrator, which has no history tools) the transcript puts
  `[ref <thread>:<entryId>]` before each entry and the model lists up to 15 of them under
  Pointers. `cleanPointers` keeps only refs it showed (or the previous summary's), completes bare
  entry ids, drops duplicates. Over `SUMMARY_MAX_TOKENS` (2000, chars / 4) one follow-up asks for
  a shorter one, then `capSummary` drops lines from the longest section until it fits (headings
  stay). `finishSummary` appends a `<helm-recall>` note (use `history_read` / `history_search`;
  agents: NOTES.md and RECENT.md hold the plan) before the state block; both blocks are stripped
  before an update and from the history index. Replay (`test/compaction/replay.ts
  --summary-tokens`, `test/compaction/thin-sample.ts` for real summaries): Haiku 4.5 wrote thin
  summaries of median 1.08k tokens where the same compactions had 1.79k (thread sessions' Helm
  summaries overall: median 3.2k); with agents at 15k kept, post-swap context median 59k → 50k
  and ~4% less cache cost per 100 turns on 5 agent sessions; threads (15k kept, unchanged)
  57k → 51k, ~2%.
- **Tool-output cap** (`tool-cap.ts`, Pi's `context` event): each tool result's text over 40,000
  characters (~10k tokens; 8,000 for bash and the context-mode tools, `TOOL_OUTPUT_MAX_CHARS_BY_TOOL`) is cut to head and tail with a marker naming its history ref (the
  entry holding the result, from `getBranch()` by `toolCallId`) or saying to rerun / read with an
  offset. Deterministic, so the cached prefix stays stable; the planner's estimate counts results
  as capped.
- **Held**: `{ summary, cutEntryId, baseId (the compaction it builds on), model, usage,
  stateBlock }`, saved as a `helm-compaction` custom entry (a boundary draft, or `appendEntry`
  when idle) and restored on `session_start` if `baseId` still matches.
- **Swap.** Past `swapTokens` at `turn_end`/`agent_before_settle` (outcome `completed`), a held
  summary that still fits (`checkHeld`: same base, cut still projected, verbatim part at most
  `max(2 × keepRecentTokens, swapTokens / 2)`) is returned as a `compaction` boundary draft with
  `firstKeptEntryId` = the cut. No model call; Pi fires no `session_compact` for drafts, so the
  controller resets and re-injects itself. A summary that is ready only while idle is applied
  with `ctx.compact()`; `session_before_compact` returns it (Pi's `compact()` first runs its own
  `prepareCompaction`, which fails for sessions under Pi's `keepRecentTokens`; the summary then
  waits for the next boundary). Swapping at boundaries rather than with `ctx.compact()` from
  `agent_settled` is deliberate: `compact()` aborts the agent first and Pi rejects a `prompt`
  while it runs, so helmd's next message could race it (`RpcPiChild.prompt` retries "while
  compaction is in progress" for up to five minutes for the idle cases; while it waits,
  `PiChild.compacting` is true and the supervisor's `commandTimeoutMs` deadline on the prompt is
  paused, so the five-minute limit is the bound, after which the start fails with `error` and the
  message is kept), and a thread's run
  is often one long run that never settles before the threshold.
- **Pi-initiated** (`threshold`, `overflow`, `manual`): `session_before_compact` returns the held
  summary if it fits, waits up to `waitSeconds` for one in flight (not on `overflow`, honouring
  `event.signal`), else returns nothing and Pi summarises. A stale summary is dropped and redone
  at the next boundary. After `maxFailures` failures in a cycle, `ctx.compact()` once at the next
  `agent_settled` past `swapTokens` (Pi's own summary). Any compaction resets the cycle.
- **Summary timeout**: a background summary still running after 5 minutes is aborted and counts
  as a failure. Without it a call that never settled (a stalled stream) held the in-flight slot for
  the life of the process, which blocked every later summary and the failure fallback: cantrip-2
  started one summary at 110k, it never returned, and the thread grew to 430k in one long run.
- **Guard** (`FORCE_FACTOR` 1.5: 210k for threads, 240k for agents and Orchestrator, from each
  role's `swapTokens`): at a turn boundary past it, Helm compacts whatever its state, ignoring
  `maxFailures` and `minGrowthTokens`: the held summary if it fits, else it holds the boundary (the
  run waits) up to 3 minutes for the summary in flight (dropped if it has run longer) or a fresh one.
  Without a summary in time the next try waits for 20k more and, once the run settles, Helm calls
  `ctx.compact()` (Pi's hook path above). It fires again only after 10k of growth since the last
  compaction. Logged as `compaction: GUARD: …`.
- **Logs**: the extension writes `[helm] compaction: …` to Pi's stderr; `RpcPiChild` emits each
  such line as a `log` event and the supervisor writes it to `helmd.log` under the thread id
  (`GUARD` lines as warnings).
- **`firstKeptEntryId`** (checked in Pi 1.6.0's bundled source and live): Pi does not validate it.
  `appendCompaction` stores it as given (and a boundary draft's `tokensBefore` is recomputed);
  `buildContextEntries` keeps path entries from that id on and keeps none when it is not on the
  path. So any entry id works mechanically; Helm cuts only where Pi's `findCutPoint` would, since
  a kept part starting at a tool result would orphan it from its call.
- **Agent state block** (`agent/state-block.ts`): `thread.list { role: "thread" }` and
  `digest.get`, formatted as open threads (id, name, state, needs/error, branch), open
  needs-you items (with answers) and in-progress lines, in `<helm-state>` markers appended to the
  summary at swap time (from summary time if helmd does not answer within 3 s) and stripped
  before an update summary, so the model never carries it. After Pi's own summary it goes into
  the NOTES.md reminder. Thread need nothing extra: `thread_task` and `thread_rules` are system prompt
  sections, which Pi keeps through a compaction (the compaction entry stores the system message).
- **Activity**: see Supervisor (Live activity).

## Supervisor

WP2's part of helmd (`src/daemon/supervisor/`), as built:

- **Children.** A thread gets a `pi --mode rpc --session <file>` child when it has work. The
  child runs in `Thread.cwd` (an agent's own thread runs in its Drive, so Pi also loads the
  Drive's `AGENTS.md` as a context file), with `--model`, `--thinking`, `--name "<name>
  (<id>)"`, `-e <Helm extension entry>`, `pi.extraArgs` then `pi.agentArgs` or
  `pi.threadArgs` (WP7), and the environment `HELM_ROLE`,
  `HELM_HOME`, `HELM_SOCKET`, `HELM_THREAD_ID`, `HELM_AGENT_ID`, `HELM_TOKEN`. Default
  thinking: agent `medium`; thread by kind (`models.threadThinking`, or the agent's own `threadThinking`) `coding` medium, `simple` low, `trivial` off.
- **Slots.** A thread holds one of `limits.maxRunningThreads` slots from the moment helmd
  starts a run (including starting the process) until it settles or the process dies.
  Messages queued into a running run need no slot. Without a free slot a message waits
  (`waiting`, `Thread.queuedSince`). When a slot frees, agent threads go first, then the
  waiter whose agent holds the fewest slots, then the longest waiting. A run Pi starts on its
  own (an extension, a racing prompt) is counted even above the limit.
- **Idle stop.** `limits.idleStopSeconds` after a run settles, the process is stopped; the
  thread stays `idle` and the next message starts a new process on the same session file.
  Changing an agent's model or thinking restarts its process before the next run.
- **Crashes and hangs.** A child that exits during a run ends it with `error` (the exit code
  and stderr tail in `Thread.error`); a thread's agent gets a report. helmd does not
  restart it on its own (no crash loops that cost money): the next message does. A run longer
  than `limits.turnTimeoutMinutes` (default 180) is aborted (`error`); a child silent for
  `limits.stallMinutes` (default 10) gets a `get_state` probe and is killed if it does not
  answer within 30 s (*WP7:* config, read at start; supervisor options override them in
  tests). A child that cannot be started or refuses the prompt sets `error` and keeps the
  message; a process left alive by that is stopped after `idleStopSeconds` like an idle one.
- **No message is lost silently.** Each thread's waiting messages, messages carried over
  after a stop or crash, and an agent's held reports are saved to
  `agents/<slug>/pending/<thread-id>.json`. Messages queued into a running Pi are saved as
  in flight until Pi's `queue_update` shows them consumed; after helmd dies they are sent
  again (with the fake child, which emits no `queue_update`, possibly twice). After a run
  settles, helmd checks Pi's queue (`get_state`) and re-sends anything left stranded. The file
  also holds the user message ids of a run in progress (`runUserIds`): after helmd stopped
  mid-run, the next run lists them in `inReplyTo`, so its reply still reaches Orchestrator, and a
  agent's restart-wake count (`restartWakes`, see Restart), and a thread's answers no report has
  carried yet (`answers`) and those of its last report (`reported`, see "Reports").
- **Reports and replies.** A thread run that settles (`idle`, `needs_input`, `error`) reports to
  its agent; aborted runs do not, and a stop reports only when the user (not the agent)
  stopped it. An agent run that settles without error publishes `agent.reply` with the
  user message ids it consumed (`inReplyTo`, `inReplyToAll`) and whether its needs-you list
  changed; an interrupted run's user messages carry over to the run that replaced it, and so
  do its report files (listed in the replacement's report) and, for agents, the digest from
  before it (so `needsYouChanged` counts changes made by the interrupted run). An agent run
  that fails with no reply text publishes only `thread.state` `error`; one that fails after
  writing some text publishes `agent.reply` with that text and `error`. Aborted agent runs
  publish no `agent.reply`. When a thread already in `error` fails to start again, helmd
  publishes `thread.state` with `state` and `prev` both `error` and the new `error`, so the
  message that waited is not silent. Stopping, archiving, or deleting by helm itself
  (agent archive or delete) sends no report.
- **Report loop guard.** A thread report counts toward the guard when its run was triggered
  only by the agent and got nothing done: no tool calls (one assistant message), a repeat
  of its last report, or a failure (error, crash, start failure; *WP8:* also an error after
  tool calls, which used to reset the count and let "retry → fail" run to the hourly cap). After 3 such reports in a
  row from one thread, further ones do not wake the agent; they wait (marked) until
  something else wakes it. Any message from the user or a schedule to the agent resets the
  counts of all its threads; a run that did work resets its own. An agent is woken by
  reports alone at most 60 times an hour.
- **Dialogs.** Children's dialogs are cancelled; the first in a run is followed by a steer
  telling the thread to use `ask_agent` (thread) or `needs_you` (agent).
- **`[helm]`.** Every message helmd itself sends a thread starts with `[helm]` (an agent's
  setup note, reports, scheduled tasks, restart notes, dialog notices, moved-message notes),
  so the prompts can tell the models that anything else is from the user (agents) or the
  agent (thread).
- **Restart.** On `daemon.started` helmd sends a report for each interrupted thread,
  wakes each interrupted agent with a note to continue, re-sends in-flight messages, and
  delivers everything that waited. *WP8:* an agent is woken this way by at most 2 starts in a
  row without one of its runs settling (`MAX_RESTART_WAKES`); on the next, its thread goes to
  `error` saying so, and its reports and helm's notes wait for a message from the user or a
  schedule, so a helmd that keeps dying does not buy an agent run per restart.
  A deliberate stop (`shutdown`, a signal) writes `run/stopped`, which helmd removes when it
  starts: clients then do not start helmd again on their own when they reconnect (an open
  Orchestrator used to undo `helm daemon stop` within 300 ms and wake the interrupted agents), and
  CLI commands other than `helm daemon start` and `helm` refuse instead of starting it (and
  the read commands never start it, WP9). After a
  crash there is no marker and Orchestrator brings helmd back as before. On shutdown it refuses new messages (`Unavailable`), saves
  what waits, and stops every child (stdin EOF, then signals); runs cut short stay `running`
  on disk so the next start marks them `interrupted`. Each child gets 5 s after stdin closes
  before it is signalled; with `shutdown { force: true }` (`helm daemon stop --force`) 1 s, and
  each plugin disposer at most 5 s. Neither waits for running turns to finish.
- **Pause** (`thread.pause` / `thread.resume`, `helm thread pause|resume <id>|--all`, the app's
  Pause/Resume in the inspector). `Thread.pause { reason: "user" | "restart", since, midRun? }`
  marks a paused thread; it is saved in `thread.json`, so it survives a helmd restart. Pausing an
  idle thread makes it `paused` at once. Pausing a running thread sets `pause` and leaves the state
  `running`: `clear_queue` takes back what was queued into the run (to the front of the inbox), and
  the run goes on to its next **step boundary**. That boundary is Pi's `turn_end` event, seen by
  Helm's extension in the child (`src/extension/pause-gate`): the model step and every tool call it
  made have finished and been answered, and the next model call has not started. If the thread's
  record holds a pause there, the gate calls `ctx.abort()`, so the session ends with no
  unanswered tool_use and nothing to repair. (A turn without tool calls ends the run anyway; the
  gate leaves it alone.) The supervisor then sets `paused` with `midRun: true`, sends no thread
  report and no agent reply, and keeps the run's user message ids (`runUserIds`). While a thread is
  paused nothing starts it: every delivery (user, thread send, report, schedule) waits in
  `pending/<thread>.json`. `thread.resume` clears the pause (`idle`, or `needs_input`), and a
  mid-run pause gets a note first in its inbox (`RESUME_AFTER_PAUSE_NOTE`, or
  `RESUME_AFTER_RESTART_NOTE`), followed by everything that waited, all in one prompt on the same
  session. Pi has no "continue without a message" in RPC mode, so the note is the nudge. A thread
  still on its way to the boundary just goes on. A user pause takes over a restart pause, so the
  restart does not resume it. `paused` is neither idle nor failed: the activity strip lists a
  mid-run paused thread with `‖`, and `thread_list`, reports and the app show `paused`.
- **Restarts** (`src/daemon/lifecycle.ts`; the supervisor's `pauseForRestart`/`stopForRestart`/
  `cancelRestartPause`). Every `daemon.restart` (`helm daemon restart`, live reload) works the same
  way: **pause all → restart → resume**. The timeline, as `status.daemon.pendingRestart.phase` and
  the `daemon.restart` event show it:
  1. `scheduled` (only with `at`, `helm daemon restart --at`): a timer. The schedule is kept in
     `run/restart.json`, so a crashed or restarted helmd schedules it again (one whose time has
     passed is dropped: that start did it). It stays because a scheduled restart still has to wait
     somewhere; nothing is paused meanwhile.
  2. `pausing`: the lifecycle tells its pausers to `pause`. The supervisor starts no new turn
     (deliveries and turns waiting for a slot wait in the inbox on disk; idle compaction does not
     start) and pauses every running thread with reason `restart`, as above. helmd restarts as
     soon as the busy checks are empty (the supervisor names threads with a run in progress, the
     Orchestrator host names the hosted Orchestrator while it runs or shows a dialog). There is no grace
     period and no quiet period. A thread that is compacting (`compaction_start` …
     `compaction_end`; busy, like a run) is paused once its compaction ends.
  3. Safety timeout: still busy `PAUSE_TIMEOUT_MS` (90 s) after pausing began, the pausers `stop`.
     The supervisor aborts each run that has not reached its boundary (Pi's `abort`, which waits for
     the running tool call to return but passes its abort signal to it, so a long `bash` ends early).
     The thread is still marked paused for the restart. If a tool_use is cut off, the tool-pairing
     extension (`src/extension/tool-pairing`) repairs it. `STOP_TIMEOUT_MS` (30 s) later helmd
     restarts anyway, and whatever was still cut short is an ordinary interruption.
  4. The restart: shutdown as above (no stopped marker), and a successor on the same socket. On
     startup the supervisor resumes every thread whose `pause.reason` is `restart` (and the
     `pausedForRestart` threads of a helmd before first-class pauses). Threads the user paused stay
     paused. Until each resumed thread's run starts it is listed in `status.daemon.resuming`, and
     its run sets `resumedAfterRestart` (`thread.state { restart: "resumed" }`). Paused threads are
     not `interrupted`: they get no thread report and no agent wake, and the restart-wake limit is
     untouched.
  `daemon.restart { cancel }` while pausing tells the pausers to `resume`: the threads the restart
  paused resume at once (with `RESUME_AFTER_CANCELLED_RESTART_NOTE`) and waiting messages go out.
  A second request joins a pending one (the reasons add up and the earlier `at` wins). `drain`,
  `whenIdle` and `graceMinutes` in `daemon.restart`, `helm daemon restart --drain|--when-idle`, and
  the config keys `daemon.restartGraceMinutes` and `dev.restartMode` are accepted and ignored. The
  CLI still sends `drain`/`whenIdle`, so a helmd from before first-class pauses does a draining
  restart.
- **Deleting an agent** stops and archives all its threads, removes worktrees only with
  `removeWorktrees` (*WP8:* without `--force`: worktrees with modified or untracked files are
  kept and listed in the result's `keptWorktrees`), and moves the agent's directory to `~/.helm/deleted/<slug>-<time>/`.
  Archiving an agent stops its threads (`running` ones become `stopped`); `agent.send` to an
  archived agent is refused (`InvalidState`, "agent X is archived"; the user sees it at
  once), while thread reports and Helm's own notes for it wait until it is unarchived. `thread.archive` drops messages still waiting
  for the thread (logged). `thread.release` keeps the messages queued behind an aborted run
  and sends them, with everything that arrived meanwhile, on `thread.reclaim`; a reclaimed
  agent also gets the thread reports held while it was released. *WP7:* only a release that
  cut a run short makes the thread `stopped`; an idle thread stays idle. With `withToken`
  (CLI connections only) the result carries the thread's `HELM_TOKEN`, and `helm open` runs
  the interactive Pi with `-e <extension>` and the thread's `HELM_ROLE`, `HELM_THREAD_ID`,
  `HELM_AGENT_ID`, and token, so an opened agent keeps its threads and digest tools and its
  prompt, and an opened thread its `report` and `ask_agent`. *WP8:* a hold lasts while
  the holder's connection is open: when it closes without `thread.reclaim` (a killed `helm
  open`), or helmd starts with a thread still held, helmd takes the thread back once no process
  has the session file on its command line (`ps`; checked at once, after 2 s, 10 s, 30 s, then
  every minute; a failed check counts as in use). `helm open` passes SIGHUP and SIGTERM to its
  Pi and reclaims after Pi exits. Before, a thread held by a dead `helm open` stayed held
  forever and every message to it waited.
- **Schedules** fire through the agent's normal delivery (`source: "schedule"`). After
  downtime a missed schedule fires once and its next time is computed from now. A `once`
  schedule in the past fires once, then is disabled. *WP8 cost limits:* `everyMinutes` must be
  at least 10 and an agent may have at most 20 enabled schedules (`MIN_INTERVAL_MINUTES`,
  `MAX_ENABLED_SCHEDULES`; schedules saved before keep firing), and a fire is skipped while the
  same schedule's previous message still waits for a slot or sits unconsumed in Pi's queue.

### Offline

When the host loses its connection, Helm waits for it instead of failing every call.

- **What counts as a network error** (`isNetworkError`, `src/protocol/network.ts`, shared by helmd
  and the extension): an error code or message naming ENOTFOUND, EAI_AGAIN, ECONNRESET,
  ECONNREFUSED, ETIMEDOUT, ENETUNREACH and their relatives, "socket connection was closed",
  "socket hang up", "fetch failed", or an undici connect timeout, looked for in the error, its
  `code` and its `cause` chain. An OAuth refresh that failed on one of these counts too. A real
  error wins whenever both appear: an HTTP 4xx, invalid key, quota or billing, model not found,
  or an `invalid_grant` refresh. Such errors still show as before. 429 and 529 are neither; Pi
  retries them itself.
- **Connectivity** (`NetworkMonitor`, `src/daemon/network.ts`, `ctx.network`): it is shared and
  starts `online`, and nothing polls while online. A call that fails on the network tells it
  (`network.report { error }` from Pi processes, `ctx.network.report` inside helmd). It then
  checks with a TCP connect to port 443 of `api.anthropic.com` and of up to three hosts that
  failing calls named (ENOTFOUND messages carry them). If any connect succeeds, the host is
  online. The check takes up to 5 s. If it fails, helmd goes `offline` and checks again after 2 s,
  5 s, 10 s, 20 s, 30 s, then every 60 s, and goes back online on the first success, or when a
  model call gets through (`noteSuccess`). Each transition publishes `network.changed
  { network: NetworkStatus }`, and `status()` carries the same object in `DaemonInfo.network`.
  Pi's own retry (`retry.enabled`, 3 attempts with backoff) still runs first, so helmd only sees
  a run that Pi gave up on.
- **Retry now** (`network.retry { threadId? }`, user roles only; the app's footer button, the
  inspector's Retry now on a waiting thread, `helm network retry [thread]`): helmd checks at once
  (`NetworkMonitor.check`, joining a check already running) instead of waiting for its backoff.
  Online: the supervisor's `retryNetworkNow` clears each waiting thread's resume timer and starts
  its resume now, skipping the 0–120 s resume backoff (all waiting threads, or only `threadId`;
  without one, held reports and notes start too, as on `network.changed`). Still offline: nothing
  changes (the failed check reschedules the next one per the backoff). The result is
  `{ network: NetworkStatus, resumed: threadIds }`. The app shows "Offline: checking the
  network…" with a spinner while the call runs, and "Checked: still offline" (the error on hover)
  under the offline line for the rest of that offline spell (`blood/network.blood`).
- **Threads** (supervisor): when an agent's or thread run ends with a network error, the thread
  does not go to `error`. It goes `interrupted` with `waitingForNetwork` (when) and `networkError`
  (the line). The state event carries `networkWait: "waiting"`. The first item in the inbox becomes
  a `network: true` resume note ("your last run stopped on a network error … continue where you
  left off"), in the same session. Messages that were deferred go behind it. Nothing starts while
  helmd is offline, except a user or schedule message. Once `network.changed` says online, the
  resume starts after 0 s, 10 s, 30 s, 60 s or 120 s, depending on the attempt (`networkWait:
  "resumed"`). A failed attempt sends no thread report and no agent reply. After
  `MAX_NETWORK_RESUMES` (5) resumes in a row the thread goes to `error`. Its error says so, and
  the agent gets the one report. A clean settle resets the count, and a stop, release or hold
  cancels the wait. `pending.json` keeps the count and the note, so a helmd restart resumes the
  wait. The app, `/helm`, the dashboard and the header widget show the state as "waiting for
  network" (`AgentDigest.agentWaitingForNetwork` for an agent's own thread), muted, not as
  trouble.
- **Held credential-store lock** (`isCredentialLockError`, `src/protocol/network.ts`): Pi
  takes a file lock on its auth store to refresh a subscription OAuth token; when several Pi
  processes refresh at once, one fails with "Credential store modify failed for … Lock file is
  already being held" (proper-lockfile `ELOCKED`). This is not a network error. The supervisor
  puts the thread `interrupted`, queues a `lock: true` resume note (`RESUME_AFTER_LOCK_NOTE`) and
  starts it after a jittered delay (`lockRetryDelayMs`, default 2 s, so 2–4 s), so the colliding
  processes do not collide again. A failed attempt sends no thread report and no agent reply.
  After `MAX_LOCK_RETRIES` (3) in a row the thread goes to `error` with a note saying so, and the
  agent gets the one report. The count is in memory only; a clean settle, stop, release or hold
  resets it.
- **Orchestrator** (`DispatchOffline`, `src/extension/dispatch/offline.ts`): when the Orchestrator model's
  run fails on the network, Orchestrator reports it to helmd and replaces the red error with a
  status line (`OFFLINE_TEXT`, in the terminal footer and in the app, which shows the failed
  turn as one muted "No network" note; repeats collapse). A message typed while offline does not
  start another doomed turn. It is held in the session as a visible `helm-held` entry, and the
  status counts the held messages. Once helmd says online, one hidden `helm-network-retry` note
  starts one turn that answers the failed message and the held ones. If the run fails while
  helmd still thinks the host is online (a blip), Orchestrator retries 4 times after 2 s, 10 s, 30 s
  and 60 s, then lets the error show.
- **Background calls** fail quietly and recover on their own. The Recent work summarizer
  records no `lastError` and runs again on `network.changed` online. Subscription limits keep
  the last numbers and say how old they are. The classifier already falls back to the Orchestrator model. A Cloudflare OAuth
  token request reports a one-line network error.

## Digest

Each agent owns a structured digest (`digest_set`). `helmd` renders:

- `agents/<slug>/drive/DIGEST.md` per agent.
- `~/.helm/DIGEST.md` globally: one block per agent with its headline, counts of running
  and waiting threads, and its needs-you items; needs-you first.

No model call is needed for the roll-up. In Orchestrator:

- A **widget** above the editor shows the roll-up in a few lines and updates on events:

  ```text
  helm  1 needs you · 5 running · 3 agents · /needs or alt+n to answer
  ⚑ Board       merge #41?                                       2 running
  ● Warp agent  Codemode behind a flag; tests green              3 running
  ○ Gatekeeper  Design doc done                                       idle
  ```

  *Decided in WP4* (what earns a line, in order): the header (counts, and `reconnecting · as
  of 3m ago` / `offline` when the picture is stale); one line per agent with needs-you items,
  showing its first item instead of the headline (`+N more` on the right); agents whose own
  thread is in `error` or `interrupted` (`✗`); agents with running threads; further needs-you
  items; idle agents, folded into one `○ 3 idle: …` line when space is short. When not
  everything fits, the last line is `… +5 busy · +6 idle  /helm for all`. `digest.widgetLines`
  counts every line including the header. Narrow terminals shorten the counts column
  (`2 run`), then drop it, then drop header segments from the end, before cutting text.
- The footer status shows the counts (`helm ⚑ 2 need you · ● 5 running`).
- `/digest` prints the full global digest; `/digest <agent>` one agent's.
- `/helm` opens a dashboard overlay: agents, their threads, each thread's state and last
  reply, and a transcript tail; keys to message (`m`/Enter; a message to an agent goes through
  Orchestrator's router like `/to`: one routed item, logged with step `command`, and `/reroute`
  moves it), stop (`s`), or archive (`a`,
  thread only), print the thread into Orchestrator (`t`), refresh (`r`), close (Esc). There is no
  per-token stream from helmd: the overlay polls `thread.list` and `thread.read` while open.
- `/thread <id>` prints a thread's recent transcript into Orchestrator.

*Verified in WP4* against Pi 1.5.2 (in the TUI under tmux, and with `pi --mode rpc`):

- `ctx.ui.setWidget(key, factory)` gets the real width at render time; a `string[]` widget is
  capped by Pi at 10 lines and padded one column. In the TUI the ui module uses a component
  factory, so `digest.widgetLines` may go up to 20 there; under an RPC host (`string[]`) Pi's cap
  of 10 applies. Under an RPC host (`ctx.mode === "rpc"`)
  component factories are ignored and `custom()` returns `undefined`, so the ui module sends
  the widget as plain `string[]` lines (laid out for 100 columns), and `/helm` prints a text
  dashboard instead of the overlay.
- Footer statuses of all extensions share one line, sorted by key and truncated to the width,
  so `helm-digest` (counts) comes before `helm-router` (the Orchestrator module's status).
- `/digest`, `/thread`, and the text dashboard are custom **entries** (`pi.appendEntry` with an
  entry renderer): they show in the thread but stay out of the Orchestrator model's context. An RPC
  host receives them as `entry_appended` (Pi runs no renderers there), so the ui module also
  sends their text with `notify`.
- Pi adds the blank line before a custom message or entry; message renderers get `outputPad`,
  entry renderers do not. A renderer that throws falls back to Pi's default box, so the ui
  renderers catch everything themselves and fall back to the message `content`.
- Runtime imports of `@earendil-works/pi-tui` and `@earendil-works/pi-coding-agent` from the
  extension resolve to the host Pi's own copies (virtual modules in the compiled binary), so
  themes and keybindings are the host's.
- When helmd goes away, Orchestrator's client starts it again before reconnecting
  (`ensureDaemon` in `beforeReconnect`), unless it was stopped on purpose (`run/stopped`, WP8);
  the widget shows the stale picture until then, and a `/reload` reconnects and redraws. *WP9:*
  while `run/stopped` exists the widget and footer say `helmd stopped · … · helm daemon start`
  instead of `reconnecting` (verified live with `helm daemon stop` and Orchestrator open).

To answer a needs-you item, reply in Orchestrator ("merge #41"); the router sends it to the
agent, which acts and drops the item. Or answer it in place (below).

### Pull requests

`Digest.pullRequests` lists the PRs an agent's work opened (`src/daemon/pulls/`,
`src/protocol/pull-requests.ts`). Entries come from the `pull_request` tool or from helmd seeing a
`gh pr create` run print a PR URL; branch matching is not used (it misses fork PRs). Only helmd
writes the list: `digest_set` keeps it.

- **Polling**: the lease holder runs one batched `gh api graphql` query for every open PR every
  5 minutes (a 1-minute tick; backoff while `gh` fails, each PR then shows the error). No webhooks.
- **Attention**, derived in helmd from the poll: `changes` (changes requested or unresolved review
  threads from someone other than the author or a bot), `merge` (approved, CI green, mergeable,
  not a draft), then `draft`, `failing`, `conflict`, `waiting`, `merged`, `closed`, `unknown`.
- **Needs-you items**: only `changes` and `merge` raise one (`DigestItem.pullRequest` set, the PR
  as `link`). A `changes` item carries the open threads as `context` and one option, "Ask
  <agent> to address"; its answer message carries the PR and the threads. The item rewords in
  place while the state holds, and resolves itself when the threads are resolved, the PR merges
  (a done line is added) or closes (dropped). Failing CI and conflicts are the agent's job, not the
  user's: chips only. An item the agent resolved does not come back for the same signal.
- **Failing CI wakes the agent**: when a poll finds the newest commit's checks failing, the agent
  gets one `[helm]` message with the PR, the failing checks (from the commit's first 100) and the
  thread; it waits in the wake window like a thread report. `PullRequest.ciFailedCommits` (the last
  20) records the commit before the message goes out, so reruns, flapping checks and restarts do not
  repeat it; a new failing commit does send one. Passing CI sends nothing, nor do merged, closed and
  removed PRs. GitHub calls a commit failing at its first failed check, so the message says how many
  are still running. A PR already stored as failing without a record (from before this existed) is
  recorded silently. The thread is not told: its prompt says to register the PR and report without
  waiting for CI, and the agent messages it when a failure needs a fix.
- **Not now**: `digest.pullRequest {dismiss}` drops the open item without messaging the agent; it
  returns only on a new signal (new review activity, or a fresh transition into `merge`).
- **Shown** as a `## Pull requests` section in `DIGEST.md`, open PRs under each agent in the
  global digest, chips in the app (a "⎇ n ●" summary on the agent's sidebar row, a chip per PR on
  the agent view and on reply cards that mention one), and Review / Checks ↗ / Not now on a PR's
  needs-you item. Merged and closed PRs leave the sidebar after a day and the list after 30 days.
  Merging from Helm is not built yet.

### Background commands

A thread or agent hands helmd a long command (CI, a build, a deploy) instead of waiting for it in
the shell (`src/daemon/supervisor/background.ts`). It goes on working, or ends its turn; the result
comes as one `[helm]` message.

- **Tools** (`src/extension/shared/background-tools.ts`, agents and threads): `background { command,
  waitingOn, deadlineMinutes?, once? }`, `background_read { id }`, `background_stop { id }`; methods
  `background.start`, `background.read`, `background.stop`. An agent or thread reaches only its own
  commands. The prompts say when to use it, and not to `sleep`, poll or watch other threads.
- **State**: `Thread.background` lists the running ones (`thread.background` events, also on
  `thread.state`). An `idle` thread with a list waits: its task's phase stays `running`, `activity`
  shows "waiting on …", the quiet check skips it, and it holds no run slot (its Pi is stopped like any
  idle one). Older apps see an idle thread.
- **Reports**: a thread's turn that ends with a command running is not reported, unless you or the
  agent wrote to it in that turn: then its reply goes out as "replied, and still waits". An agent's
  replies always go out.
- **Results** join a running turn, or start one (through the inbox, so they queue for a slot). The
  message has the exit code, the last 40 lines (3,000 characters) and the path of the whole output.
  An agent's results come with its reports and count toward the limit of 60 wakes an hour.
- **Exactly once**: the first of exit, stop, deadline and loss ends the entry; the message is on disk
  before the entry is cleared, and a helmd that starts in between finds it there, or in the session,
  and does not send it again.
- **Records**: `agents/<id>/background/<thread>.json` (machine-local); script, output and exit code
  in `run/background/<bg-id>/`. The command runs under a small wrapper in its own process group, which starts it only
  after helmd has the process on record, and writes the exit code to a file. So it goes on while helmd restarts.
- **Identity** is boot id, pid and process start time together: after a reboot a reused pid is
  neither taken for the command nor signalled.
- **Killed without an exit code** (reboot, crash): what is left of it is ended, then it starts again
  with the same id and the thread is not woken; after 5 restarts it is reported lost. A `once`
  command is never started again: its thread is told to check its effect. Time when neither helmd nor
  the command ran does not count toward the deadline.
- **Ending one**: `background.stop` from the user or the agent ("Stop waiting") ends the whole process group
  and tells the thread to go on without it; the thread's own `background_stop` is silent. The normal
  Stop (`thread.stop`) leaves commands running; their results wait for the thread's next turn.
  Archive and delete end them before the worktree goes, without a message.
- **In the app** (`blood/waiting.blood`): an idle thread with a command on *waits*. Its row in
  the running box, the open thread, the talk card and, with nothing of the agent running, the agent's sidebar row say
  "Waiting on <waitingOn>" with the time the command has run and a still ring; no spinner, no warning colour. Stop
  waiting is in the running box (for one command) and on each command's card in the open thread, which also shows the
  deadline, the command's first line and the last output line, or "No output yet" (`background.read` every 5 s, only
  while the thread is open). A press opens the card in place: the whole command and the end of its output, to select
  and copy, which follows its end until the user scrolls up. The running box's row, the talk card's line and the agent
  page's "Waiting on a command" open that thread. A working thread's commands are listed as "Background: …". A thread whose worktree is still being made is "starting", not waiting.
- **Handover**: release ends them and puts them into `handover.json`; acquire starts them again once
  the worktree is there, and reports `once` commands as lost.
- **Limits**: 3 per thread, 12 per machine; deadline 30 minutes by default, at most 180; 50 MB of
  output. After three in a row that each ended within a minute, new ones are refused for ten minutes.

### Quiet threads

A work thread can go silent without finishing: a run stuck in a tool, or a run that was
interrupted or failed and nobody picked it up. helmd watches for that (`src/daemon/quiet`) and
asks once before it bothers the user.

- **Quiet**: a work thread that runs, or whose run was interrupted or failed (the turn timeout
  included), with no activity for `limits.quietAfterMinutes` (default 120, the same window as
  the app sidebar's Quiet state). Activity is its Pi child's events (tool calls, streaming, a
  settled run), a progress line, and before the spell its turns and state changes. Never quiet:
  a thread that waits on an answer (`needs_input`), is paused, held by another program, waits
  for the network or a slot, is idle because it finished, or is archived; such a thread's spell ends.
- **The spell** is stored on the thread (`Thread.quiet`: `since`, `checkSentAt`, `answeredAt`,
  `graduatedAt`, `itemId`; `thread.quiet` events), so a restart neither forgets it nor sends its
  check again. helmd setting it does not count as the thread's activity (`updatedAt` is untouched).
- **Status check**: when a spell begins, helmd sends the thread itself one `[helm]` message
  "Status check from <agent>: …" (steered into a running turn, starting a run for an interrupted
  or failed thread), asking for one line that starts with WORKING or STUCK, or `ask_agent` when it
  waits on a decision. The agent is not woken for it. A thread already quiet for two windows when
  helmd first sees it gets no automatic check (it shows on the line; Nudge sends one).
- **Outcomes**: activity after the check marks it answered; when that run settles the spell
  ends, unless its reply starts with STUCK. A question through `ask_agent` makes it `needs_input`,
  which ends the spell and takes the normal route to a needs-you item. No activity for another
  window after the check, or a STUCK reply, raises a needs-you item on the agent ("Okta has been
  quiet 4h and didn't answer a status check", "Okta says it is stuck: …") and tells the agent at
  its next run. The item resolves by itself when the thread is active again.
- **One check per spell**; activity ends the spell and the clock starts over.
- **Settings**: config `limits.statusChecks` (default true) turns the checks off for every agent;
  an agent's `limits.statusChecks` (`agent.update`) overrides it either way. With checks off,
  quiet threads still show on the line.
- **Portable agents**: only the machine that acts for the agent (`actsHere`) checks its threads.
- **App**: `AgentDigest.quietThreads` lists what the quiet-work line shows (quiet with no check
  out, or unanswered past its window), and `status` carries `quietAfterMinutes`. The line sits
  above the running strip, one unboxed row: "◌ <thread> · <agent> quiet <age> [· no answer] +N",
  Nudge (`thread.statusCheck`: a check now, from the user) and Open.

### Main moved under a thread

When a project's main branch gets commits that change files an unmerged thread branch changed too,
helmd tells the thread once to rebase before it reports (`src/daemon/main-moves`). helmd only reads:
it never fetches, rebases or touches a worktree.

- **Noticing.** Every 10 s helmd reads main's ref files (local and `origin/<main>`; no git process,
  `packed-refs` only when it changed) in each repository that has a thread worktree based on main.
  A move counts once it held for one tick, so a burst is one move. It does not matter who moved
  main: a merge, a push, a pull, or a fetch. Main is what `origin/HEAD` names, else `main`, else
  `master`, else the checkout's branch. Commits main already had under its other ref are not news.
- **Comparing.** Only after a move, git compares trees (`diff --name-only`) for what landed and what
  the branch changed since its merge-base, and asks `git status` about the landed paths only (at most
  2000) for uncommitted changes. Each call has a 20 s limit and no lazy fetch; a check that fails
  three times is dropped until the next move.
- **Not told**: no common file; a branch that has the commits; files that are the same on main
  (merged, also by squash); an archived thread; a thread whose base is not main, or whose own
  commits include the tip of another live thread's branch (stacked). During a rebase helmd waits.
- **Delivery** (`Supervisor.setNotice`). A running thread gets the line after its current tool calls.
  An idle one gets it at the start of its next turn: a notice never starts a run. If an idle
  thread's branch waits for the user (a needs-you item with its review link, its pull request to
  merge or an Approve option; or its task is delivered), its agent gets the line instead, also
  without being woken. There is at most one unread notice per thread: a later move replaces it with
  one that covers both, and it is taken back when a rebase or merge settled it.
- **State**: `run/main-moves.json` has main's last tips per repository, the threads still to check and
  the notices out. A move while helmd was down is seen at the next start; no notice is repeated. A
  repository seen for the first time starts from main as it is then.

### Answering needs-you items

Needs-you items are the user's queue, so they get their own presence and can be answered where
they are shown, without taking over the screen: nothing opens unless the user opens it.

- **Agent side.** `needs_you add` takes optional `options` (`{ label, description? }`, at most
  6, labels at most 60 characters and unique case-insensitively) and `allowText: false` (pick one
  of the options). helmd validates them (`checkOptions`, `digest.needsYou` and `digest.set`),
  stamps `askedAt`, and keeps `askedAt`, `options` and `answer` across an agent's `digest_set`
  (an agent cannot set or forge `answer`; rewording an item's text is a new question and drops
  its answer).
- **`needsYou.answer { agentId?, itemId, option?, text?, messageId?, mode? }`** (Orchestrator and
  CLI roles only: agents and threads cannot answer for the user). The option must name one of the
  item's options (case-insensitive; the item's own label is recorded), text is refused when
  `allowText` is false, one of the two is required. helmd delivers to the agent as the user's
  message (`fromUser`, so its reply shows in Orchestrator as an answer) the text
  `[helm] The user answered your needs-you item <id>: "<item text>"` (the id in backticks),
  then `They picked: **<label>**` and/or the user's words as a quote, and the instruction to act and then resolve
  the item. `agent.message` carries the short form `Answer to ⚑ <id> "<text>": <answer>`. After
  delivery helmd records `answer` on the item (if the agent has not resolved it meanwhile) and
  publishes `digest.changed` (`needsYouChanged` stays false: no new question). Answering again
  replaces the answer and delivers again. States: *open* (no `answer`) → *answered, waiting for
  the agent* (`answer` set, item still in `needsYou`) → *resolved* (the agent's
  `needs_you resolve` takes it off the list; it does not go to `done`) or *dropped* (`resolve`
  with `drop`).
- **How items ended (the resolution record).** A resolved or dropped item leaves the digest, so
  helmd records every item that leaves an agent's open list as a `NeedsYouRecord`
  (`agentId`, `itemId`, `text`, `outcome` `resolved|dropped`, `via` `needsYou|digest`,
  `answer?`, `askedAt?`, `resolvedAt`) in `agents/<slug>/needs-you-history.json`: the newest
  `NEEDS_YOU_HISTORY_MAX` (200) per agent, a re-recorded id replacing its old record, written
  atomically, reloaded on start, removed with the agent. `Digests.set` derives the records from
  the list before and after any change (`leftNeedsYou`): via `digest.needsYou` an item is
  resolved unless `drop`; via a whole `digest.set` it is resolved when the new digest lists it as
  done (by id or text) or the user had answered it, else dropped. The `digest.changed` of that
  change carries them as `resolved` (optional; absent when none left), so open views update
  live; `needsYou.history { agentId? }` (Orchestrator, CLI, and an agent for its own) returns them,
  oldest first, all active agents when `agentId` is omitted.
- **Cards follow their items.** A `helm-needs-you` item is a snapshot of the list, but both UIs
  draw each of its items as it stands now (`needsYouItemState` in `src/protocol/needs-you.ts`,
  mirrored by `needs::item_state` in the app): open or answered from the agent's live digest,
  else resolved/dropped from the record, else resolved from the digest's `done` list (items that
  left before the record existed), else *closed* (unknown). The card's title follows
  (`needsYouCardState`): `<agent> needs you` while any item is open, then `answered, waiting
  for the agent`, `resolved`, `no longer needed` (or `closed`); options, `new`/`updated` and
  the way to answer show only on open items; answered and ended items show the choice under them
  (`You chose **Merge** — note · waiting for Board`, `✓ Resolved · you chose Merge`,
  `✓ Resolved`, `No longer needed`). Without a live picture (helmd not reached yet, an RPC host,
  an older helmd) a card shows its snapshot, answered items as answered.
  *Terminal:* Pi's TUI keeps the component a renderer returns and renders every chat component
  on each frame (Pi 1.6 `CustomEntryComponent`/`CustomMessageComponent`, pi-tui `Container`),
  redrawing the whole screen when a changed line is above the viewport. So `renderNeedsYou`
  returns a `LiveNeedsCard` that looks its items up in the ui module's `UiSync` picture on every
  frame (`setNeedsLookup`; `needsYou.history` on each resync, `resolved` from each
  `digest.changed`) and rebuilds its text only when the lines change; the digest widget's
  `requestRender` on every picture change triggers the frame.
  *The answer line.* The answer now shows inside its card, so a `helm-answer` (still emitted,
  one per new answer, so the session records when it was given) is drawn as a one-line marker,
  `↩ You answered Board: Merge  ⚑ above`, that keeps the transcript in order: the agent's
  reply follows it. The app omits it when the card holding the item is the entry right above,
  and a click on it scrolls to that card (`Tx::scroll_center_in`). Removing it altogether would
  leave an agent's "Merged." reply with nothing before it when the card is far up the
  transcript.
- **Orchestrator (TUI).** The widget marks open items `⚑` and answered ones `✓` (`answered` on the
  right); the header counts only open items (`2 need you`, then `1 answered`) and ends with
  `/needs or alt+n to answer`. `/needs` (and the `alt+n` shortcut) opens an overlay
  (`src/extension/ui/needs-view.ts`): a list (open first, oldest first; answered after), Enter
  opens an item in context (agent, age, id, thread/link, answer so far) with its choices:
  options (Enter or 1–9 sends; Tab adds a note), "Write an answer…", show the linked thread or the
  agent's thread. Esc goes back, then closes. `/needs <id> <words>` answers without the overlay
  (an option when the words match its label). The `⚑ <agent> needs you` block lists each
  item's options and its state now (see "Cards follow their items" above); every
  `digest.changed` carrying an answer Orchestrator has not seen becomes a `helm-answer` entry
  (drawn as the marker `↩ You answered <agent>: <choice>  ⚑ above`), whichever client
  answered. Answers already on items when Orchestrator starts are not shown again.
- **App.** A needs-you strip above the composer (above the activity strip), a `⚑ N` badge on the
  sidebar's Orchestrator row, and clickable items in the strip, the transcript's needs-you cards and
  the agent pane; a click opens the item where it stands (a feed card leads to the strip's row): its
  context, its options as choices with descriptions, a note field (absent for pick-one items),
  Send answer, and Go to the agent or Open the linked thread (agent pane plus inspector). The
  answer begun for each item is kept by its id (`App.need`, the open one; `App.needs_kept`), so
  it survives folding, a change of view, a digest and ⌘R; with words in it, it outlives the item
  until the user discards it (`helm.needs.settle`). It calls `needsYou.answer` directly.
  In the Orchestrator feed (the default view, `blood/feed.blood`, docs/proposals/dispatch-feed.md) the
  strip is the pinned section: options are buttons that answer in one click (*Other…*
  opens it), and proposed commands not run yet show their command with Run, Open in terminal,
  Copy and Decline (a running one is in the command dock, "Proposed commands"). The toolbar's *Transcript* button switches back to the chat view.
- **CLI.** `helm needs` lists open items with ids and options; `helm answer <id> [--option
  <label>] [text…|-]` answers one.

### Merge on pick

The user's pick of a merge option merges, at once and exactly the commit they were asked about
(`src/daemon/merge`). It is for projects that merge locally; a branch with an open tracked pull
request is refused.

- **The offer is explicit.** `needs_you add` takes `merge`: `option` (the label that merges),
  `branch`, `commit` (the branch's head, the commit that was reviewed), `message`, and optionally `into`
  (default `main`), `push` (default true) and `project` (default the agent's). For example:

  ```json
  { "action": "add", "text": "Merge helm-34 (login redirect)?", "threadId": "helm-34",
    "link": "helm://review/helm-34",
    "options": [{ "label": "Merge", "recommended": true }, { "label": "Not yet" }],
    "merge": { "option": "Merge", "branch": "helm/helm/login-redirect", "commit": "4be19c0",
               "message": "Merge helm-34: login redirect" } }
  ```

  helmd checks it then (`checkOffer`) and refuses one it could not do. It is kept as
  `DigestItem.merge`; only `digest.needsYou` can write it. Nothing is ever inferred from a label: an
  item without `merge` wakes the agent as before.
- **Only the user's pick merges.** The answer must name the option, carry no note or image, and carry
  `mergeCommit`, the commit the client showed. The app, `/needs` and the guided review send it; `helm
  answer` does not, so it wakes the agent, as any other answer does. Agent and thread connections are
  refused. This is no sandbox: an agent with a shell could run `git push` itself.
- **How.** Fetch, check, build the merge commit beside the checkout (`git merge-tree`, `git
  commit-tree`; always a merge commit), push it (never forced), and only then fast-forward local
  main. So a conflict or a refused push leaves local and origin main where they were. Nothing is
  forced, stashed, reset or discarded. One merge at a time per repository.
- **It stops**, and wakes the agent with the reason, on a conflict; uncommitted changes to tracked
  files, an untracked file in the way, or a merge, rebase or other git command under way in main's
  checkout; local commits origin lacks; a failed fetch or a refused push; a commit hook only `git
  merge` would run; a missing branch. The item then shows why and waits for the agent.
- **A branch that moved** since the offer merges nothing: the item opens again and names the new commit.
- **After it**: the item is resolved, the thread's task is done and the thread archived (its worktree
  stays), the user gets one line (`merge.changed`), and the agent reads the result at its next turn. It
  is woken only when the merge stopped or tasks became ready that nobody started. Main's move is
  noticed as any other ("Main moved under a thread").
- **The next task.** `autoStart: true` in `task_plan` or `task_update` queues a task. After a merge
  that worked, helmd starts the agent's first ready queued task through `thread.start`, within its
  thread limit. One per merge; a task that is not queued never starts by itself.
- **Restarts.** The job is in `run/merges.json` from the pick until its end was told, with the merge
  commit's id before anything moves. The next helmd asks origin (or local main) for that id, and pushes
  the same commit again if it is not there, so nothing merges twice.
- **When origin has it but local main could not follow** (files changed during the push), it counts as
  merged, and both the user and the agent are told that local main is behind. When a push was cut off
  and origin can't be asked, the item says that it is not known.

### Proposed commands

When an agent or threads needs the user to run something (a browser login, 2FA, a
credential rotation, anything on the user's machine), it proposes the exact command instead of
writing instructions into a needs-you item. The user reads it and clicks Run, Copy or Decline.
Nothing runs without that click.

- **Tool.** `propose_command { command, why, cwd?, shell?, title?, shareOutput? }` (agent and
  thread, `src/extension/agent/command-tool.ts`) calls `command.propose`. `command` is at most
  `COMMAND_MAX_CHARS` (8000), `why` at most `COMMAND_WHY_MAX_CHARS`; `shell` is `zsh` (default),
  `bash` or `sh`; `cwd` defaults to the thread's directory (a thread's worktree), `~`
  expanded, relative paths against the thread's directory. The tool returns at once; the result
  comes later as a `[helm]` note.
- **Item.** helmd adds a needs-you item with `command: CommandProposal` (the text verbatim, minus
  trailing whitespace; `why`, `shell`, `cwd`, `cwdNote` when the given directory does not exist and
  `~` is used instead, `shareOutput`, `proposedBy`, `proposedAt`) and the text `title` or
  ``Run `first line` ``. A thread proposal links its thread (`threadId`). An agent's `digest_set`
  keeps `command` and cannot add or forge one. `needsYou.answer` refuses command items.
  `command.changed { phase: proposed | started | ended | declined | cancelled, agentId,
  threadId, itemId, command }` records each step in the event log (who proposed, when, the run's
  start, exit status and end).
- **Run.** The app calls `command.run { itemId, command, shareOutput? }` (CLI role only: only the
  app runs commands). helmd refuses unless `command` is exactly the stored text (the app sends the
  text it showed) and the item has not run. It records `run { startedAt, by, cwd, resultDir }`
  (cwd falls back to `~` if it vanished meanwhile) with a fresh private (0700) result directory
  under `run/commands/`. `shareOutput: false` keeps this run's output from the proposer; the user
  can only turn sharing off, never on. With `inline` the app runs it in the card (see "Inline
  runs"); otherwise ("Open in terminal") it opens the command in the user's terminal
  (`run::open_accepted_in_terminal`; `HELM_TERMINAL` picks the app as for Run on code blocks).
  The command is written to a private script file and run by the named interpreter in the cwd
  (no Return prompt: the click was the acceptance). The wrapper shows a header (who proposed it,
  where), runs it in a visible window so the user can answer prompts, writes the exit status to
  `<resultDir>/exit` atomically (130/129/143 when interrupted, the window closed, or terminated),
  and leaves a login shell in the directory. With shared output it runs the script under
  `script -q <resultDir>/output.log`, which keeps a real tty (interactive prompts still work) and
  records a transcript. Nothing is added to the command's environment. If the terminal cannot be
  opened the app calls `command.cancel { itemId, error }`, which clears the run (the item is open
  again).
- **Result.** helmd polls running result directories (1 s). When `exit` appears it records
  `exitCode`, `endedAt` and, when shared, `outputTail` (the transcript's last
  `COMMAND_TAIL_LINES` lines or `COMMAND_TAIL_CHARS` characters with ANSI and carriage returns
  removed), deletes the directory, resolves the item (the `NeedsYouRecord` keeps `command`), and
  tells the proposer: ``[helm] The user ran your proposed command `…` (item `id`) in <dir>: exit
  0.`` followed by the tail in a code block (or "Its output was not shared"). A directory that
  disappears without `exit` ends the run as `lost`. After a restart helmd resumes watching runs
  that have no result yet.
- **Decline.** `command.decline { itemId, text? }` (Orchestrator and CLI) drops the item and tells
  the proposer ``[helm] The user declined your proposed command `…`; it did not run.``, plus the
  user's words. While a run is under way the app offers *Stop waiting* (the same call). The
  proposer then hears the result is unknown.
- **App.** A command item renders as a command card (`blood/command.blood`, self-contained so it
  can become a feed item): title, why, the command in a code block, `in <dir> · from <proposer> ·
  <age>`, the cwd note, then a *Share the output's last lines* checkbox (only when the proposal
  shares), **Run** (inline, below), **Open in terminal**, **Copy** and **Decline** while open,
  the terminal with **Stop** (inline) or *Running in your terminal* plus Copy and Stop waiting
  while it runs, and the outcome (`✓ Ran · exit 0` with the output tail, `✗ Ran ·
  exit 2`, `Declined; it did not run`) after. The card appears in the Orchestrator transcript's
  needs-you card (titled `<agent> proposes a command`), the agent pane's Needs you list, and
  the opened item. The needs-you strip shows `running` for a running command. The TUI Orchestrator
  lists command items like other needs-you items but cannot run them; answering one says to use
  the app.

#### Inline runs (the app's own terminal)

Run on a command card runs the command **in the card**, in a PTY the app owns; *Open in
terminal* beside it keeps the external path above. Design and decisions:
`docs/design/inline-command-runner.md`.

- **Protocol.** `command.run { …, inline: true }` records `run.inline`. helmd's note then says
  "in the Helm app", and exit 129 reads "the Helm app quit while it ran" (for an external run it
  means the window was closed). The result directory contract is the wrapper's, plus a `pid` file:
  the app writes the command's pid right after the spawn, and helmd ends a run as `lost` when that
  process is gone for `PID_GONE_MS` (5 s) with no `exit` (the app crashed). A missing `pid` (an
  external run, an older app) changes nothing.
- **No mise task in the environment.** `mise run app:install`, which live reload runs too, opens the app, so
  the app used to keep the task's variables and hand them to all it started: `MISE_PROJECT_ROOT` then pointed
  into Helm's checkout in every other project. The installer now opens it without them
  (`scripts/without-mise-task.ts`), and the app (`helm.mise_env.leave`) and helmd (`leaveMiseTask` in
  `src/store/mise-env.ts`) drop them from their own environment as the first thing they do, so terminals, Pi,
  background commands and git inherit none. The user's own `MISE_*` settings stay, and the task's tool
  directories go behind the rest of `PATH`. Both sides are tested on `test/fixtures/mise-env.json`.
- **Process (`blood/host.blood`).** Each run has a small host program of its own, `helm-pty-host`, so
  the command survives the app quitting or relaunching. It starts the interpreter on the script file
  in a PTY, in the cwd, with the user's login-shell environment (`blood/login_env.blood`) and
  `TERM=xterm-256color`, appends the PTY's bytes to `output.log` (only when shared; with
  `shareOutput: false` the file is never created), hands them to every app attached to its socket
  (`blood/remote.blood`), and writes `exit` atomically after the last output is drained.
  Killed by a signal, the status is 128 + the signal. **Stop** sends SIGINT to the process group,
  then SIGTERM after 2 s and SIGKILL after 4 s while it still runs. Keystrokes go straight to the
  PTY and are never logged or stored.
- **Screen (`blood/terminal.blood`).** Blood's `ui.terminal` keeps the screen, the scrollback, the
  selection and the links; `blood/view/terminal.blood` draws it. The card's width sets the columns;
  12 rows, 30 on the alternate screen; the wheel scrolls the scrollback. Keys go to the program as
  it asked for them, ⌘V pastes (bracketed when asked), ⌘C copies the selection; other ⌘ chords
  stay the app's. Once Run is clicked the item is **no longer a needs-you** (`helm.needs.listed`): it
  leaves the Needs-you strip and every needs-you count (strip, sidebar badges) and moves to the
  **command dock** (`blood/dock.blood`), pinned above the composer under the running threads (and in
  the agent's own pane): `$ <title> · <agent> · running 4m`, the last line it printed, **Show /
  Hide** (the live terminal under the row, at most 260 pt tall, scrolling inside; remembered per
  run) and **Stop**. Run shows the terminal and focuses it there, so prompts can be answered at
  once. A run in the user's terminal app is in the dock too, with **Stop waiting**. The command's
  card elsewhere says it runs, with *Show in dock* and Stop, and no second terminal.
- **Secrets.** The card shows *Typing is hidden* while the program reads with echo off and
  canonical mode on (`tcgetattr` on the PTY: a password or 2FA prompt; full-screen programs turn
  canonical mode off too). Echo off means the typed text is not in the output, so it is in neither
  `output.log` nor the note. The live test types a password and checks both the note and the
  drawn screen for it.
- **After the run.** helmd cleans the tail as for external runs (last `COMMAND_TAIL_LINES` = 40
  lines, at most `COMMAND_TAIL_CHARS` = 3000 characters, escape codes and carriage returns
  removed) and resolves the item. The dock row stays while the process runs; once it exits the row
  shows the exit for a beat (`helm.command.LEAVE_AFTER`) and leaves, and the feed's ran-command
  card keeps the outcome (`✓` or `✗ exit N`). The terminal keeps a copy of the item, so a row whose
  item helmd resolved stays for its beat. After a relaunch the dock lists what helmd says still
  runs (re-attached through the PTY host); helmd marks a dead run lost, so no stale "running" stays.
- **Quitting** the app leaves the command running under its host; the next start attaches again.
- **Elsewhere.** The TUI Orchestrator and the browser extension cannot run commands (as before); the
  app is the only runner.
- **Tests.** `blood/host_tests.blood` (real PTYs), `terminal_tests.blood` and `command_tests.blood`.
  `test/supervisor/commands.test.ts`: inline notes, lost runs by pid. `test/live/inline-run.live.ts`
  (no model calls): a real helmd and the built app clicking Run, typing a password and checking
  the agent's note. Sample scenes `inline-running`, `inline-password`, `inline-fullscreen`,
  `inline-ended`, `inline-ended-expanded`.

## Elicitation

MCP servers can ask the user for something mid-call: approve an action in a browser (URL mode) or fill a form. Pi's `McpClient` does not handle this, so Helm answers it for Pi and shows it as a needs-you item.

- **Transport wrapper** (`src/extension/mcp-elicit/`). `ElicitingTransport` wraps a thread's MCP transport. It declares the `elicitation` capability (`form`, `url`), and handles `-32042` (URLElicitationRequiredError, 2025-11-25), `input_required` (MRTR, 2026-07-28) and server `elicitation/create` requests. Each is asked through helmd; on accept the call is retried (new JSON-RPC id, answered to Pi under the original id), with synthetic progress notifications so Pi's timeout does not fire. Aborted calls drop their items. Pi never sees the elicitation.
- **helmd plugin** (`src/daemon/elicitation/`). `elicitation.open` adds a needs-you item on the thread's agent, owned by the calling thread (`DigestItem.elicitation`). `needsYou.answer` on it records the answer and publishes `elicitation.answered` to the waiting thread; the agent gets no `[helm]` message. `elicitation.close`, the item's `expiresAt`, the thread ending and a helmd restart remove the item.
- **Needs-you mapping** (`src/protocol/elicitation-map.ts`, pure). URL mode: the item's link is the URL, options "Open approval" / "Decline". Form mode: yes/no or option buttons and free text derived from `requestedSchema`; the answer is validated against the schema and a bad one is re-asked.
- **Trust.** Only the browser grant approves a URL elicitation. Answering "Open approval" in Helm only means the user went to the page; the server decides when the call may proceed, and Helm never treats the answer as the approval itself. Neither the agent nor the model can answer an item.

## Computer use

Threads can drive the user's Mac (apps, and the user's logged-in Chrome) through
[cua-driver](https://github.com/trycua/cua) (pinned `CUA_DRIVER_VERSION`, 0.82.1), an MCP server
that acts on windows in the background. Slice 1, desktop-first; spec:
`design-computer-use-for-helm-agents` v2 in the Helm agent's drive.

- **Enable (user only).** `computer.enable` (`helm computer enable <agent>`) adds the `computer`
  server (`computerMcpServer`: `cua-driver mcp --grant existing-profile`, the grant
  `browser_prepare` needs to attach to the user's Chrome profile) to the agent's own MCP layer
  through `agent.mcp` with its new `add`/`remove` edits; both are user-only, so an agent cannot
  give itself the screen. cua-driver runs in its `standard` permission mode.
- **Screen lease** (`src/daemon/computer/`, in memory). One thread at a time holds it.
  `computer.acquire` answers `granted` (the caller holds it), `busy` (another thread does),
  `denied` (the user said no or pressed Stop, for the rest of that run), `setup` (cua-driver
  missing or without Accessibility / Screen Recording: a proposed-command card with the pinned
  install or `cua-driver permissions grant`, one per agent; Helm never installs or grants), or
  `pending` with a new approval card. The lease lasts `COMPUTER_LEASE_MINUTES` (15) and ends
  when its time is up, when the holder's run ends (any `thread.state` but `running`), on
  `computer.release`, on `computer.stop`, and with helmd (leftover cards are dropped at start).
  Changes go out as `computer.changed`.
- **Approval card.** A needs-you item with `DigestItem.computer`, options "Allow for 15 min" /
  "Deny", no free text, dropped unanswered after `COMPUTER_APPROVAL_MINUTES` (5). Inline in the
  pinned strip, never a modal. Only the user answers it (`needsYou.answer` from an agent or
  thread connection is `Forbidden`); the agent gets no `[helm]` message.
- **Gate** (`src/extension/computer-gate/`). A Pi `tool_call` handler in agents and threads
  calls `computer.acquire` before every `mcp__computer__*` call except `get_guide`
  (`needsScreenLease`), waits on `computer.changed` for a pending card, and blocks the call with
  helmd's reason otherwise. Screenshots count: they send the screen to the model provider.
  helmd unreachable blocks the call. The holder is a Pi session (a thread, or the agent's own
  thread, which gets the same MCP layer); Orchestrator has no `computer` server.
- **Stop.** `computer.stop` (user only; the app's strip over the composer, `helm computer stop`)
  ends the lease, denies that run, and runs `cua-driver revoke --all`.
- **Status.** `computer.status` (`helm computer status`): the lease, open cards, agents with the
  server on, and with `driver: true` the cua-driver probe (`src/daemon/computer/driver.ts`:
  `--version`, `permissions status --json`).
- **Skill.** `github-pr-attach` (`src/extension/skills/`) attaches a file to a PR comment in the
  user's Chrome: `browser_set_input_files` first, the macOS open panel as fallback, and checks
  the result with `gh`.

## Recent work

The digest says where an agent stands; **recent work** says what it has done lately. The user
sees one short paragraph, the **recap**: what shipped or finished lately (merged, deployed,
decided), the few most notable things, 2–4 sentences and under ~80 words, or one line saying
nothing has. Behind it helmd keeps a structured narrative, newest first, one entry per piece of
work (not per thread), each tied to the user's request and the thread brief that drove it: the
model needs it to fold new work in accurately (which piece a report belongs to, what is still
open), and the agent reads it as memory. helmd keeps both (`src/daemon/work/`); agents write
nothing for it.

- **Work log** (`agents/<id>/work/log.jsonl`, one `WorkLogEntry` per line, oldest first). The
  work plugin turns events helmd publishes anyway into entries, with no model call: the user's
  messages to the agent (`ask`; `answer` for needs-you answers, `schedule` for schedules), the
  agent's replies (`reply`), thread starts with the brief (`thread_start`, the thread's `task`),
  thread reports with the turn's cost (`thread_report`), failed and archived thread (`thread_end`), new
  needs-you items (`needs_you`), resolved ones with the answer (`resolved`), and new done items
  (`done`). Commit hashes in replies, reports and done items are kept as `commits`. An entry's id
  is `e<seq>` of its event (`e<seq>.<n>` when one event gives several). Text is cut per kind
  (`WORK_TEXT_MAX`); the log keeps the newest 1000 entries and nothing older than 30 days.
- **Summary** (`agents/<id>/work/summary.json`, `WorkSummary`): at most `recentWork.maxEntries`
  entries (default 12, at most 50), each with a title, a 1–3 sentence summary, a status (`done`,
  `in_progress`, `waiting`, `abandoned`), an outcome ("merged 9a134ec"), and `sources` (log ids,
  message ids, thread ids, needs-you ids, commits), plus `earlier`, one paragraph for older work,
  and `recap`, the user's paragraph (at most `WORK_RECAP_MAX` = 600 characters; no list, no
  statuses, ids or hashes; in-progress work left out). The model rewrites the recap on every run
  from the updated entries; a reply without one keeps the previous recap.
  A cheap model writes it (`recentWork.model`, default `compaction.model`, Haiku; the agent's own model when its profile has no login for it): it gets the
  current summary and the log entries newer than `throughSeq`, and answers JSON in which each
  entry is kept by id, updated, or new, citing the log ids it covers and the commits it produced.
  **helmd derives every source from those ids** (the model cannot invent a message, thread or
  commit), merges them into
  the entry's earlier sources, caps the text, orders entries by their newest source, never reuses
  an id (`nextId`), and keeps the previous summary if the reply is not usable. Backlogs larger
  than ~12k tokens are folded in batches (at most six; older entries beyond them are skipped).
- **Commits** (`entryCommits`): not every hash in a cited log entry (an agent's reply names
  several merges, a thread report the main commit it rebased onto). An entry keeps (a) merges the
  log ties to its threads: a hash in a sentence that says it was merged ("not merged" does not
  count), in the part of it that names one of the entry's threads, or no thread in a log entry of
  one of them, and not right after "onto", "main", "on top of" and the like; and (b) hashes the
  model lists for the entry, only when a cited log entry names them and not only as a base or
  another thread's merge.
- **Status from facts** (`src/daemon/work/status.ts`): the model's status is what it thought at
  its last run. Whenever a summary is shown (`work.recent`, RECENT.md, the next prompt) helmd
  checks it: an open needs-you item of the entry → `waiting`; a thread running, asking its
  agent or queued → `in_progress`; all its threads archived or gone → `done` ("merged <hash>"
  or "threads closed"; `abandoned` stays); still "in progress" with threads left idle or failed →
  `waiting`; only needs-you items, all answered → `done` ("decided"). With no facts the model's
  word stands. The stored summary keeps the model's status; RECENT.md is rewritten when a thread
  is archived or the digest changes.
- **The call.** helmd cannot call a model itself, so it runs one short-lived `pi --mode rpc`
  with no tools, skills, context files or thinking, the summary instructions as
  `--append-system-prompt`, under the agent's profile, with `pi.extraArgs`. Extensions stay on
  (with `HELM_ROLE` cleared) because a provider can come from one (`pi-sub-anthropic`): with
  `--no-extensions` Pi reports such a model as not found. That error names the setting
  (`recentWork.model` or `compaction.model`). Its session goes to
  `agents/<id>/work/sessions/<time>.jsonl` (kept 7 days), which the usage ledger reads as role
  `summary`, so `helm costs`, `/costs` and the Costs view count it; the summary also keeps
  `lastCostUsd` and `totalCostUsd`. A batch costs about $0.004 on Haiku.
- **When.** After an agent's turn (`agent.reply`), if the log has entries newer than the
  summary, at most once per `recentWork.minIntervalMinutes` (default 30) per agent: a turn inside
  the interval schedules one run at its end. `work.summarize` runs one now; `work.recent` on a
  agent with a backlog and no summary starts the first one. One run per agent at a time.
  Never one call per event. A summary written before recaps existed gets one on its next run even
  with nothing new in the log (`work.recent` starts it, within the interval; the prompt then has
  no new entries and the entries stay).
- **Memory.** Each summary is also written as `drive/RECENT.md`: the recap first, then the
  entries and "Earlier" under "## Details". The user's paragraph is too thin to resume from, so
  the agent keeps the detail; its prompt names the file and the post-compaction note points to
  it next to NOTES.md.
- **Backfill.** At start, an agent without a log file gets one from what `events.jsonl` still
  holds (events are kept since helmd first ran on that home), then the first summary is written
  after its next turn or when someone reads it.
- **Methods** (`src/protocol/work.ts`): `work.recent { agentId?, context? }` →
  `{ summary?, pending, running, lastError? }`; with `context: true` each entry carries the log
  entries behind it (`asks`, `briefs`, `decisions`, `latest`) and every entry the summed cost of
  its threads (`costUsd`). `work.summarize { agentId? }` → `{ started, reason? }`. Both are
  for the user's clients and agents; an agent may only use its own (an omitted `agentId`
  means its own), threads are refused. `work.changed { agentId, updatedAt, entries }` is
  published when a summary lands.
- **Views.** The app's agent pane (`blood/recent.blood`) shows "Recent work" under the
  headline: the recap paragraph and "as of <day>" (with "updating…" or the last error); it reads
  only `recap` and asks `work.recent` without context. Before the first recap it shows a one-line
  note while one is written, else nothing. `helm agent recent <agent> [--context] [--update]
  [--json]` and Orchestrator's `/recent <agent> [--update]` print RECENT.md's Markdown: the recap,
  then the detail.

## Orchestrator commands and tools

Commands: `/agent new|list|show|set|archive|unarchive|delete`, `/to <agent> <message>`,
`/reroute <agent>`, `/digest [agent]`, `/helm`, `/thread <id>`, `/activity [thread]`,
`/needs [item] [answer]`, `/helm-doctor`, `/recent <agent> [--update]` (`work.recent`, see
Recent work), `/costs [today|7d|30d|all]` (`usage.summary` as text, the same formatter as `helm
costs`, without the trend).

Tools for the Orchestrator model (used only on escalation): `helm_route`, `helm_agent_create`,
`helm_agent_update`, `helm_agent_archive`, `helm_status`, `helm_digest`,
`helm_thread_read`, `helm_handoff` ("Handoffs"). The Orchestrator model is told to route and manage, and not to do project work
itself (a `helm_dispatch` section in `systemPromptOptions.sections`).

*WP9, tool allowlist* (was a denylist of `bash`, `edit`, `write`, `powershell`, which left a
user's subagent manager, `ctx_execute`-style shell tools and MCP tools to the Orchestrator model):
`DISPATCH_ALLOWED_TOOLS` is Pi's `read`, `grep`, `find`, `ls` and the seven `helm_*` tools. How Pi
1.5.2/1.6.0 exposes tools, and where each layer applies: `pi.setActiveTools(names)` at
`session_start` (the allowlist ∩ `pi.getAllTools()`); but tools registered later are activated by
Pi on registration (MCP servers connect after start-up; a direct tool is active unless
`defaultActive: false`), so `before_agent_start` sets `systemPromptOptions.selectedTools` to the
allowlist again on every run (Pi applies a changed selection to both the prompt and the provider
tools); and a `tool_call` handler blocks any call outside the allowlist, for a tool another
extension activates in the middle of a run (the MCP extension registers tools from its own
`tool_call` handler) or one reached through another tool. *Verified live*
(`test/live/dispatch-tools.live.ts`, Pi 1.6.0): with a probe extension registering a tool at load
and one 300 ms after start, the first provider request declared only the allowlist (Anthropic
names `Read`, `Grep` for Pi's built-ins); after the probe forced `bash` and its late tool into
the active set mid-run, the model called both and both were blocked with Helm's reason. In the
WP9 end-to-end run with the tester's full setup (context-mode, pi-lens, web access, a todo
extension, MCP servers for Linear and Sesh), the Orchestrator model listed exactly the 11 allowed tools
and could not create a file. Other extensions' prompt text still mentions their tools (the model
noticed `ctx_execute` and `codemode` "mentioned but not callable"). `helm_route` routes each
escalated message at most once (it reuses the message's id, so `routing.jsonl` gets a second
decision with the same `messageId`) and ends the model's run (`terminate: true`), so a
routed escalation costs one model call. Without `messageId` it routes the only open escalated
message; with more than one open it refuses and asks for `messageId` (the hint gives it), so a
later "yes" is never sent in place of the message it answers. Because helmd delivers a repeated
(agent, `messageId`) only once and answers `duplicate: true`, a resend after a timeout is safe,
and a duplicate counts as sent.

`helm_agent_create` creates directly when the user asked for an agent and said what it is
for (and the directory, for code); the Orchestrator model proposes and waits only when the agent is
its own suggestion. `firstMessage` is the user's own request, verbatim, and only when they asked
for work; it is left out when they only asked to set up an agent. With it, the tool passes the
escalated message's id (`AgentCreateParams.messageId`), so helmd delivers it as that user
message and the agent's answer shows in Orchestrator; the escalation counts as routed to the new
agent (routing line and `routing.log` decision).

`/to <agent> [!steer|!interrupt] <message>` sends with routing step `command`.

**Agents created on demand.** Sending to an agent that does not exist creates it rather than
failing: an `@name …` or `agent=Name …` address, `/to <name> …`, `/reroute <name>`, and
`helm send <name> …`. "Does not exist" means the reference matches no agent at all, archived
ones included: an ambiguous reference still asks (or fails), and one that matches only an
archived agent fails with "unarchive it" instead of creating a second one. Orchestrator
(`Orchestrator.createAgentFor`) and the CLI build the params with `src/protocol/auto-agent.ts`
and call the ordinary `agent.create`, so the name rules, Drive, thread and setup note are the
same as for any agent: the name is the reference as typed (without `@`), the id its slug, and
the purpose a placeholder that says the agent was created on demand and quotes the first
message (the router's only signal until a real purpose is set: by the user in the app or `helm agent set --purpose`, by the agent itself with `agent_set_purpose` once the user confirms, or with `helm_agent_update`;
the Orchestrator prompt tells the model to). `agent.update` is open to agent connections for `purpose` only, on the agent's own record. The message goes as `firstMessage` with the message id,
so it is delivered as the user's and its answer shows in Orchestrator; Orchestrator shows the
routing line, logs the decision (step `address` or `command`), and adds a notice saying it
created the agent. `/reroute` creates the agent with only the setup note, then moves the
message with `routing.correct`. Nothing else creates an agent: reading (`/agent show`,
`helm digest`, `helm threads`, `helm_digest`), changing (`/agent set`, `helm agent set`,
`helm_agent_update`), removing (`archive`, `unarchive`, `delete`), the Orchestrator model's
`helm_route` (it has `helm_agent_create`, with a real purpose), and helmd's own methods
(`agent.send` with an unknown id is still `NotFound`) all fail on a missing agent as before.
`/reroute <agent>` calls `routing.correct` (resend) for your last message and shows the
delivery mode helmd used; helmd tells the original agent the message moved ("Moved to Docs;
Board was told to drop it." when `fromNotified`). When helmd lacks it, Orchestrator resends with `agent.send` and
says the correction was not recorded and the original agent was not told.

*WP7, `routing.correct` in helmd:* the message is taken from where it is now: the newest
earlier correction of the same message (a second `/reroute`), else the decision's target
(`record.fromAgentId`). helmd resends it first, with the original decision's mode (returned as
`mode`), and records the correction only when the resend succeeded. Then it tells the agent
it was taken from, with a `steer` system message: `[helm] The user moved their message "<first
200 characters>" to agent <Name>. It was not for you: stop any work you started for it …`
(`fromNotified` in the result). Moving a message to the agent that already has it delivers
nothing (`send.duplicate`) and tells no one.
`/agent new [<name>: <purpose>] [--alias a] [--dir path]` asks for missing fields in the
TUI (*WP9:* helmd expands a leading `~/` in `projectDir` and `cwd`); `/agent delete` asks to
confirm (or takes `--yes`), saying the directory moves to `~/.helm/deleted/` and which worktrees
go.

The Orchestrator module does not change the session's model. The launcher (`helm`) passes `--model`
from `models.dispatch`, and `--thinking` from the optional `models.dispatchThinking`, only when the
Orchestrator session is new or the config value differs from the one it last passed (recorded in
`$HELM_HOME/dispatch/launch.json`); otherwise Pi restores the session's own model and thinking
level, so `/model` and thinking changes made in Orchestrator last.

## helmd API

Newline-delimited JSON-RPC 2.0 over the Unix socket. A connection identifies itself first
with `hello { role, protocolVersion, threadId?, token? }`; roles are `dispatch`, `cli`,
`agent`, `thread`. `helmd` gives each child a token in its environment (`HELM_TOKEN`) and
checks it with the thread id; Orchestrator and CLI need no token (the socket is mode 0600). For
children, the `hello` result includes `self { thread, agent, drivePath }`. Every method has
a list of allowed roles (`METHOD_ROLES`), enforced before the handler runs; handlers also
scope agent connections to their own agent and threads, and thread connections to their own
thread (and to reading their own agent: `agent.get`, `digest.get`).

*WP8:* `status` from a thread connection lists only its own agent. Revoking a thread's token
(archive, agent delete) also closes the connections that signed in with it, so an old
session cannot act as a new agent that later gets the same id. helmd drops a connection
whose request line exceeds 8 MB (the line reader no longer rescans the buffer per chunk; the
limit is 40 MiB since requests carry images, see Images).
Note what the role table does *not* protect: every child runs model-written shell commands as
the same user with `HELM_HOME` in its environment, so it can connect as `cli` (no token) and do
anything the user can. The table keeps honest models in their lane; it is not a sandbox.

Methods: `hello`, `status`, `config.get`, `shutdown`,
`agent.create|list|get|update|archive|unarchive|delete|send`,
`thread.start|list|get|read|send|stop|archive|release|reclaim`, `worktree.list|remove` (WP9,
Orchestrator and CLI), `thread.report|ask`, `digest.set|get|needsYou`, `needsYou.answer` (Orchestrator and
CLI), `needsYou.history` (Orchestrator, CLI, an agent for its own),
`schedule.set|list|cancel`, `events.subscribe { sinceSeq }`, `events.unsubscribe`,
`routing.log|correct|recent`, `dispatch.*` (WP10, below), `settings.get|setCredentials`,
`profile.list|create|update|delete|setDefault|setCredentials|login` ("Profiles" above),
`daemon.restart { whenIdle?, drain?, at?, graceMinutes?, cancel? }` (Orchestrator and CLI), `activity.get|subscribe|unsubscribe`,
`usage.summary|limits` (Orchestrator and CLI).

*Live reload:* helmd follows the git checkout it runs from (`src/daemon/live-reload/`): a settled
new commit on `dev.branch` installs dependencies, publishes `dev.reload` events (the terminal
Orchestrator `/reload`s itself, the app relaunches on its new binary), recycles idle Pi processes, and
restarts helmd through `ctx.lifecycle`, which pauses running threads first ("Restarts" under
Supervisor). Plugins register busy checks, recyclers and pausers there. docs/guide.md "Live
reload" has the details.

*Auto-update* (`src/daemon/auto-update/`, `src/protocol/update.ts`): live reload follows the local
ref and never fetches; auto-update supplies the pull. When helmd runs from a git checkout (not a
linked worktree), it runs `git fetch origin +refs/heads/<dev.branch>:refs/remotes/origin/<dev.branch>`
60 s after start and then every `autoUpdate.intervalMinutes` (config.json `autoUpdate: { enabled:
true, intervalMinutes: 15 }`, read again at every tick, so a hand edit applies without a restart).
It runs `git merge --ff-only` only when all of these hold: HEAD is on `dev.branch`, no merge, rebase,
cherry-pick or revert is in progress (`readCheckoutState`), `git status --porcelain
--untracked-files=no` is empty, and the branch is strictly behind origin's (`rev-list --left-right
--count`: 0 ahead, more than 0 behind). Ahead or diverged is skipped quietly; a local `main` that
is ahead of GitHub is normal. It never resets, rebases or stashes. One check runs at a time.
Everything after the pull is live reload's: it sees the new commit on `dev.branch` and installs
dependencies, restarts helmd (running threads pause and resume), and rebuilds the app. What the
user sees: one `dev.update { phase: "updated", text: "Helm updated to abc1234 (3 commits)" }`
(the app and the terminal Orchestrator show it as a quiet notice); a fetch or merge error is
logged every time and sent as `dev.update { phase: "failed" }` at most once a day per distinct
text (kept in `run/auto-update.json` with the last status). Skips and "up to date" publish
nothing. Methods: `update.status` (the last check: outcome, text, ahead/behind, `checkedAt`),
`update.run { pull? }` (check now; `pull: false` only fetches and reports), `update.set { enabled?,
intervalMinutes? }` (config.json `autoUpdate`, CLI and app only). `helm update` runs a check and
pull now, `helm update --check` reports only; the app's Settings › Updates has the switch, the
status line ("Up to date · checked 3 min ago") and "Check now". Without a checkout (a release
build) the plugin only reports "auto-update: release mode not built yet" (phase 2: a signed release
and a custom updater).

*Git maintenance* (`src/daemon/git-maintenance/`, `helmGitEnv` in `src/protocol/env.ts`): every
git helmd spawns carries `gc.auto=0` and `maintenance.auto=false`, so thread worktrees sharing one
object store never each start a detached auto-repack. In their place, hourly while no thread is
busy, helmd runs `git maintenance run --task=gc` in the most overdue repository (the state repo and
every thread worktree's repository; due once a day; last runs in `run/git-maintenance.json`), one at
a time, at nice 19, without a timeout (a killed repack leaves `tmp_pack_*` behind).

*Live activity* (`src/protocol/activity.ts`, the supervisor's `activity.ts`): Orchestrator and CLI
only. The supervisor lets an `ActivityTracker` watch every current Pi child's events
(`Supervisor.watchChildren`): `run_start`, `tool_execution_start/end`, `message_update`
(thinking/writing transitions only), assistant `message_end` (cost), `auto_retry_*`,
`compaction_*`, `entry_appended` compaction entries (Helm's swap at a turn boundary has no
`compaction_start`), the extension's `helm-compaction` UI status (the background summary, shown as
a step with its duration, not as "doing"), `settled`/`exit`; a compaction while idle is noted on
the last run without starting one. Per thread it keeps a plain-language `doing` line
(`describeTool`: "running mise run check", "editing src/x.ts", "messaging board-3"), when the
run and the current step started, tool calls and cost so far, and the last 40 steps. The picture
lists threads that are `running` or wait for a slot (`queuedSince`), agents first. It is not
an event: nothing is written to `events.jsonl` (tool calls would swamp it) and it is lost on a
restart. `activity.subscribe` returns the picture and then pushes
`{"method":"activity","params":{"subscriptionId","threads"}}` with the whole picture, at most once
per second per subscriber (leading call, then one trailing call per window) and only when it
changed; elapsed times are computed by the client. `activity.get { threadId }` returns one thread
with all kept steps, its last run when it no longer runs. Orchestrator draws it in its activity
widget and `/activity`, the app in its activity strip and thread panel. Orchestrator also turns
thread `thread.created`/`thread.reply`/`thread.state` events into lifecycle notices (entries, not
model context, skipped during catch-up).

*Activity summaries* (`src/daemon/supervisor/activity-summary.ts`): a cheap model
(`models.activity`, default `anthropic/claude-haiku-5-5`, settable like `models.question`, falling back to the `trivial` thread model, then the thread's own, without credentials; thinking off; `null` turns it
off) says in at most 8 words what each running thread is doing, from its title, last 10 steps and
latest assistant text (about 2k tokens). helmd looks every 10 s and calls for a thread only when
those changed since its last summary and that summary is at least 50 s old, one call at a time,
never for idle threads. The text lands on `ThreadActivity.summary { text, at }` (this run only).
The app's activity box shows the thread's progress line, else a summary under 2 minutes old
(`ACTIVITY_SUMMARY_FRESH_MS`), else the raw step. Calls run in `activity/sessions/` (kept a day)
and count in the usage ledger as role `activity`.

*Settings:* `settings.get` (Orchestrator and CLI) and `settings.setCredentials { set?, clear? }` (CLI
only: the Helm app) manage the classifier's provider credentials (`src/protocol/settings.ts`,
helmd's `src/daemon/settings/`). They are stored in Pi's own `auth.json`
(`$PI_CODING_AGENT_DIR`, else `~/.pi/agent`) as `api_key` credentials with an `env` object
(`cloudflare-workers-ai` + `CLOUDFLARE_ACCOUNT_ID`; `cloudflare-ai-gateway` +
`CLOUDFLARE_ACCOUNT_ID`/`CLOUDFLARE_GATEWAY_ID` with the gateway token, else the API key, as
key), because that is what every Pi process reads without
environment variables, the terminal Orchestrator included, and Pi re-reads it when the file changes.
helmd takes Pi's proper-lockfile lock (`<realpath>.lock` directory), writes atomically with
mode 0600, keeps every other entry, and refuses values starting with `!` (a Pi command). Results
carry set/unset flags, the non-secret ids, whether helmd's environment sets each variable, and
per-candidate credential status; secret values are never returned, logged, or put in errors.
A change publishes `settings.changed { fields }` (names only); Orchestrator then drops its cached
classifier choice. Stored values win over the environment (Pi's precedence), except the gateway
id/token, where Orchestrator's environment wins (the classifier's existing order).

*Usage* (`src/protocol/usage.ts`, helmd's `src/daemon/usage/`): where the spend went, for the
app's Costs view, `helm costs` and Orchestrator's `/costs`. `usage.summary { range?: "today" | "7d"
| "30d" | "all", agentId?, topThreads? }` (dispatch and CLI; children are refused) returns the
total (`calls`, input/output/cache-read/cache-write tokens, `costUsd`) and `cacheReadShare`
(cache reads / all prompt tokens), then the same totals `byRole` (`dispatch`, `agent`, `thread`,
`compaction`, `summary`, `classifier`, `activity`, always all seven), `byModel`, `byAgent` (with its name and whether it
is archived), `byThread` (the top `topThreads`, default 20, with name, role, kind, model, state,
archived and the compaction share; `threadCount` says how many there were), and `trend`: one
point per local hour for `today`, per local day otherwise (every day of the range, zero ones
included; `all` from the first recorded day). Ranges end now and start at local midnight
(`today`), or 6 and 29 days before it. `notes` state what the numbers leave out.

The numbers come from the usage ledger, `$HELM_HOME/usage.jsonl`, not from `events.jsonl` (which
is compacted, so it cannot give all-time totals) nor from the thread records' `usage` (no Orchestrator,
no time, no model split). The ledger reads Pi's session files, which record every model call:
each thread's (`agents/<id>/sessions/<thread>.jsonl`; role `agent` or `thread` from the thread
record or the id), helmd's recent-work summary calls (`agents/<id>/work/sessions/*.jsonl`, role
`summary`, for that agent, no thread) and Orchestrator's (`dispatch/sessions/*.jsonl`, role
`dispatch`). Per entry:

- an assistant `message` with `usage` is a `turn` row: its model, tokens and `usage.cost.total`
  (Pi's price table);
- a `compaction` (or `branch_summary`) entry with `usage` (Pi's own summary, or Helm's compaction module when it had to
  summarise at the cut) is a `compaction` row on the model in `details.helm.model` or the
  thread's last model;
- a `helm-compaction` custom entry with `data.usage` (a [background summary](#compaction) the
  extension saved when it finished) is a `compaction` row; the `compaction` entry that later
  applies it (`details.helm.summarisedAt` set) carries the same usage and is skipped, so a
  summary is counted once;
- `routing.jsonl` decisions where the classifier answered (not an error), once per message, are
  `classifier` rows with no tokens and no cost (the classifier reports none), so they count as
  calls.

Rows are summed per source, local hour, model and kind. helmd reads each source from the byte
offset where it stopped (whole lines only) and appends one ledger line per source that grew,
carrying the new offset, so a crash re-reads at most one read and never counts one twice. The
first read of a source starts at 0: on the first start with the ledger that is a one-time
backfill of every session file still on disk (all of Helm's history on a normal install: session
files are never deleted; an agent deleted before then is not read, its directory having moved
to `deleted/`). A source that shrank was rewritten
(Pi migrating a session, `routing.jsonl` compacting, with its older part read from
`routing.1.jsonl`): it is read again and only entries newer than the last one counted
(`lt`) count. helmd reads after every `thread.reply` and
`daemon.started` (after 3 s), every 5 minutes, and on each `usage.summary`. Rows outlive their
sources. The ledger is rewritten (atomically) to one line per source when it passes 4 MB.

*Billing mode:* each row is also tagged with how its calls are paid for (`UsageBilling`,
`src/daemon/usage/billing.ts`): `subscription` when the provider's credential in the agent's
profile's auth.json is an `oauth` login (a Claude subscription, `pi-sub-anthropic`; OpenRouter's
login mints a metered key, so it counts as `api`), `api` for an `api_key` credential, `other` with
no stored credential (an environment variable, models.json). The tag is the ledger tuple's tenth
field; rows written before it are resolved when read. Summaries carry `total.subscriptionUsd`,
`total.apiUsd`, `subscriptionUsd`/`apiUsd` on each breakdown row, `byBilling`, and
`subscriptionUsd` per trend point. Subscription cost is the API-equivalent price (Pi's table),
shown as "on a subscription login (API-equivalent)": not a bill, and no claim that the plan covered
it, since no call says whether it drew on the plan or on extra usage. `Thread.usage` keeps
`subscriptionUsd` the same way (the supervisor asks the same resolver per run), so status lines
read "$0.20 API + $3.90 sub".

*Claude logins:* the profile's credential picks the provider (`claudeLogin`, `profileProviderMap` in
`src/store/profiles.ts`): an account runs `anthropic/…` on `pi-sub-anthropic`, an API key on Pi's
`anthropic`, an account wins over a key. `ProviderMapper.wrap` (`src/daemon/provider-map.ts`) maps every
child and loads the extension with `-e` (needed under `--no-extensions`); without the extension the
child is not started. `pi auth login` loads no extensions, so `profile.login` starts Pi with
`src/extension/claude-login`, which runs the extension's own login. `ProfileInfo.claude` says which one
is used; an account on the built-in `anthropic` (`old_account`) keeps running and has a `moved` problem.

*Subscription allowance:* `usage.limits { look?, refresh? }` (Orchestrator and CLI,
`src/daemon/usage/limits.ts`) finds every Claude subscription login in every profile's auth.json
(`oauth` credentials of `pi-sub-anthropic` or `anthropic`, or holding an `sk-ant-oat` token; not an
old `anthropic` one beside `pi-sub-anthropic`; one account on two profiles counts once) and asks
`GET https://api.anthropic.com/api/oauth/usage` (`anthropic-beta: oauth-2025-04-20`), the
undocumented endpoint Claude Code's `/usage` reads. Each login answers `windows` (`five_hour`,
`seven_day`, model-specific weekly ones when active) with `utilization` (percent used) and
`resetsAt`, plus `extraUsage` when enabled. Read-only, 10 s timeout. A login
whose access token is past its time is renewed first (below); until that worked it answers its last
good numbers, or status `error` when there are none. Only a login the service refused is
`expired`, with `access: "refused"`, and only that reads "sign in again". Tokens never leave helmd. `helm costs`, `/costs`, `helm doctor` and
the Costs view show it; an older helmd without the method shows costs only.

*When the service is asked:* only `LimitsGate` (`src/daemon/usage/gate.ts`) lets a request out, one
gate per account and service, for every caller. Overlapping reads share one request. A login is asked
about when its numbers are old enough for who needs them:
- In use (Helm made a call on it in the last 15 minutes, `use.ts`): 5 minutes.
- Idle: an hour, counted from the last try. The app polls every 5 minutes, and that does not count as looking.
- The user looks (`look`: the usage card or Costs opens, `helm costs`, `/costs`, `helm doctor`): 5
  minutes, idle logins too.
- A window started over since: an idle login is read once, a minute after the reset.
- `refresh`, or a new token: 2 minutes, never less.

`idle` in the answer says which promise holds, so people read "as of …" only past it (15 and 75
minutes). After a failure nothing is sent until the
wait is over, `refresh` and a new token included:
- 429: 5 minutes, doubling to 2 hours, plus up to 20% jitter; a `Retry-After` replaces it when it is
  longer (followed up to 6 hours).
- Other errors: the same, up to 30 minutes. A refused token (401) also ends its wait with a new token.
- No connection: 2 minutes.

*Renewing a login:* when a read is due and the access token is past its time, helmd starts a Pi that only
renews that login (`src/daemon/usage/renew.ts`, `src/extension/renew-login`; Claude's with the
`pi-sub-anthropic` plugin, ChatGPT's with Pi's own code). Pi takes its lock on auth.json, reads the login
again, renews it only if it is still past its time, and saves before it lets go, so two processes never
spend one refresh token. That Pi is never killed: it finishes when helmd stops. At most one renewal per 10
minutes and login; a failed one doubles that up to 2 hours. A refused one (`invalid_grant`, 401) is not
repeated until the saved login changes; the login then reads "sign in again" here, and in Settings and the
profile menu when an agent uses it. A login copied into two profiles is not renewed (`access: "lapsed"`): that would end the other copy.

Meanwhile the login answers its last good windows (`fetchedAt` says from when) with `waiting`
(`reason`, `nextTryAt`); with no numbers yet the status is `error`. Waits and numbers live in
`run/usage-limits.json` (a hash of the token, never the token), so a helmd restart neither asks
at once nor forgets a wait. helmd.log has a line per request, failure (HTTP status, `Retry-After`)
and wait, with the login's requests in the last hour; people read "Claude is limiting how often we
can check, next try in 8 min".

*Extra usage:* the same Claude answer has `extra_usage`, the credits used past the plan's limits this
month, for the whole account. `ExtraUsage` keeps `enabled`, `usedUsd`, `limitUsd` (absent: no
monthly limit, not $0), `limitReached` and `reason` (why it is off). It is credits, not cash paid,
and never summed with API-equivalent dollars. `ExtraUsageStore` (`src/daemon/usage/extra.ts`) takes
every read, whoever asked, and keeps per login (profile, provider, account) in
`extra-usage.json`, on this machine only:
- The first read is a baseline. Growth is a rise between two reads; it counts on its local day
  unless the reads lie on different days and over 90 minutes apart, which is a `gap`.
- A smaller amount in a new month is a new period and what it already shows is growth; within a
  month it is a correction and only the next baseline.
- `usage.summary` without `agentId` returns `extraUsage` (`ExtraUsageHistory` per login: current
  state, `days`, `gaps`, and the estimate `byAgent` with `unattributedUsd`). The estimate splits each
  rise by API-equivalent cost over the subscription rows of that login in the rise's hours; a rise
  with none is unattributed.
- `usage.notice` (event; one inline warning in Orchestrator and the app, none in a hosted session)
  says `allowance_out` once per weekly window and reset, and `extra_usage_rising` once per episode
  (six hours without growth end one). What was told is saved before the event goes out.
- `ExtraUsageSampler` runs on the ledger's five-minute interval and reads a login when nobody else
  did for 10 minutes and Helm made calls on it since, or for an hour while its extra usage is on.
  Not offline, and not with an expired token.

Not counted: a background summary discarded before the extension saved it (a session switch or
stop mid-summary), the classifier's cost (no provider reports it to the router), and anything Pi
itself did not record. `status.usage` (the thread records' sums) stays as it was; the ledger's
totals are higher because they include Orchestrator and compaction.

WP1 additions to the original list: `config.get` (Orchestrator and UI need router thresholds and
widget size), `thread.report` and `thread.ask` (the thread tools `report` and `ask_agent` write
Helm state, which only helmd may do), `events.unsubscribe`, and `routing.recent` (the
classifier's recent corrections), and `thread.release`/`thread.reclaim` (stop a thread's
Pi process and hold it, so `helm open <thread>` can use its session file without two writers;
messages wait until the CLI reclaims it). `status` also returns
usage totals for cost guardrails. `thread.read` takes Pi's session entry id as its transcript
cursor (`sinceEntryId`), not a Helm seq: entry ids are Pi's durable cursors and helmd reads the
transcript straight from the session file.

Events (also the lines of `events.jsonl`): `thread.state`, `thread.reply`, `agent.reply`
(with `inReplyToUser`, `inReplyTo`, `needsYouChanged`, `error` when the run failed after
some text, and `question` for open questions), `question.closed`, `agent.message`, `digest.changed` (with `resolved`, the `NeedsYouRecord`s of
items the change took off the open list),
`agent.changed`, `thread.created`, `thread.report`, `thread.archived`, `schedule.fired`,
`daemon.started` (with the threads marked `interrupted`, and those the restart paused as
`resumed`), `daemon.stopping`, `daemon.restart` (a pending restart's `phase` and `pending`: scheduled,
pausing, cancelled, restarting; `waiting` and `draining` only from a helmd before first-class pauses), `settings.changed`
(the classifier credentials changed; field names only), `work.changed` (a new recent-work
summary). Each has `seq`,
`time`, and, when it concerns one, `agentId` and `threadId`. `events.subscribe` returns
`{ subscriptionId, headSeq, replayCount }`, then pushes the replay and live events as
notifications `{"method":"event","params":{"subscriptionId","event"}}`.

The exact TypeScript types live in `src/protocol/` and are the contract between the daemon
and the extension. Error codes are in `src/protocol/errors.ts` (`NotImplemented`,
`Unauthorized`, `Forbidden`, `NotFound`, `Conflict`, `InvalidState`, `LimitReached`,
`PiError`, `Unavailable`, `VersionMismatch`, plus the JSON-RPC standard codes).

## The Helm app (WP10)

A native desktop window for Helm, written in [Blood](https://github.com/anomalyco/blood)
(`blood/`; `blood/AGENTS.md` has its rules). It replaces the terminal Orchestrator as the place you talk to Helm. The terminal Orchestrator
(`helm`) still works; the two take turns on the same Orchestrator session.

```text
 Helm app (Blood)                 one window: agents · Orchestrator chat · digest · threads
  │ JSON-RPC, role cli            dispatch.* (chat) + status/agent/thread/digest/events (state)
┌─▼──────────────────────────── helmd ────────────────────────────────┐
│ Orchestrator host (src/daemon/dispatch-host/)                           │
│   hosted Orchestrator: pi --mode rpc, HELM_ROLE=dispatch, same session  │
│   streams its turn, forwards its dialogs and notices to the app     │
│ supervisor, agents, thread … (unchanged)                            │
└─────────────────────────────────────────────────────────────────────┘
```

**The window's code.** `blood/app.blood` holds the whole state and what every event does to it, without
I/O; `desk.blood` carries out what that asks for; `view/` only draws, and `view/window.blood` lays the
panes out. `fit.blood` shares the window's width: the main pane keeps at least 480 pt, a detail pane
beside it (thread, artifact, review) gives way down to 360 pt, and with less room it takes the main
pane's place until it closes. The Orchestrator feed's own grouping lives in `feed.blood`.

**Routing lives in helmd.** The app is a thin client: it sends what you type with `dispatch.send`
and never decides where a message goes. helmd's *Orchestrator host* runs Orchestrator itself as one more
supervised Pi child (`pi --mode rpc --session <file>` in `$HELM_HOME/dispatch`, `HELM_ROLE=dispatch`,
the Helm extension, `pi.extraArgs`), so the router, the classifier (which needs Pi's model
registry and credentials), escalation to the Orchestrator model, the Orchestrator commands (`/agent`, `/to`,
`/reroute`, `/digest`, …) and catch-up are the same code as in the terminal. The hosted Orchestrator's
session is the terminal Orchestrator's session: the newest `*.jsonl` in `dispatch/sessions/` (what
`--continue` picks), or a new file there. The model follows the launcher's rule
(`dispatch/launch.json`: `models.dispatch` and `models.dispatchThinking` are passed only for a new
session or a changed config value).

**One writer.** Two Pi processes must never append to the same session file. The host does not
start its Orchestrator while another `dispatch` connection is signed in (a terminal Orchestrator; the host knows
its own child by pid), and `dispatch.open` fails with `Conflict` saying so. The `helm` launcher calls
`dispatch.state` first and refuses while the host's Orchestrator runs (`helm` tells you to close the app
or run `helm orchestrator stop`).

**Lifetime.** The host starts its Orchestrator on `dispatch.open` (the app calls it on start) and keeps it
while any client is subscribed (`dispatch.subscribe`), so agent replies appear as they happen.
`limits.idleStopSeconds` after the last subscriber left and Orchestrator settled, it stops the
process; the next `dispatch.open` continues the session, and Orchestrator's catch-up shows what was
missed. A crashed Orchestrator is not restarted on its own: the next `dispatch.open` or `dispatch.send`
starts it.

**Methods** (role `cli`; the hosted Orchestrator itself may not call them):

| Method | Does |
| --- | --- |
| `dispatch.state` | The host's state without starting anything: `status` (`stopped`, `starting`, `ready`, `error`), `busy`, session file, open dialogs, recent notices, status lines. |
| `dispatch.open` | Start Orchestrator if needed; returns the state. |
| `dispatch.send { text, behavior?, images? }` | Start it if needed, then send `text` as a prompt (`behavior` `steer`, default, or `followUp` while a turn runs). Slash commands work as typed. `images` (base64, see Images) go as image content, or as stored file paths appended to a slash command; with images, `text` may be empty. Returns Pi's disposition (`handled` = the router consumed it). |
| `dispatch.read { sinceEntryId?, limit? }` | The Orchestrator transcript from the session file: user (with `images`, stored references), assistant (with tool call names), tool results, and Helm items (`customType` `helm-routed` / `helm-reply` / `helm-needs-you` / `helm-answer` / `helm-notice` with their `details`), from custom messages and custom entries alike. Entry ids are the cursor. |
| `dispatch.abort` | Abort the Orchestrator model's turn. |
| `dispatch.respond { dialogId, answer }` | Answer a dialog Orchestrator asked (`/agent new` fields, `/agent delete` confirmation, starting a new session). |
| `dispatch.new` | Start a new Orchestrator session (Pi's `new_session`; Orchestrator asks to confirm through a dialog). The app no longer offers it; kept for other clients. |
| `dispatch.stop` | Stop the hosted Orchestrator process (`helm orchestrator stop`, to hand the session to the terminal). |
| `dispatch.seen { until? }` | Where the user last caught up with the feed (`dispatch/seen.json`: `until`, the newest entry they had in front of them, and `at`, when). With `until` the app moves it first (`until` never goes back). Per machine, like the session it marks. |
| `dispatch.subscribe` / `dispatch.unsubscribe` | Stream `dispatch.event` notifications to this connection. |

`dispatch.event` notifications are **not** written to `events.jsonl` (they are a live view of one
process, and the transcript is in the session file): `state` (the host state changed), `changed`
(the session file grew: read from your cursor), `stream` (the text of the assistant message being
written so far, at most ~20 per second; `stream` with `done` when it ends), `tool` (a Orchestrator tool
started or ended), `notice` (`ui.notify`: the output of `/agent list`, `/helm-doctor`, warnings),
`status` (`ui.setStatus` lines such as the router's last decision), `dialog` and `dialogClosed`.
A dialog waits for the first `dispatch.respond` from any subscriber, and is cancelled when no client
is subscribed or nobody answers within 10 minutes.

**The app** (`blood/`, executable `helm-app`): a socket client (`HELM_SOCKET`, else
`$HELM_HOME/run/helm.sock`; `hello` as `cli` with client name `helm-app`; `client.blood` hands
responses and notifications to the window through `mailbox.blood`), and one window:

- **Sidebar:** Orchestrator (with `⚑ N` while N needs-you items wait), then each agent with its
  state, headline, and count of unanswered needs-you items;
  footer with helmd's state, running and waiting threads, and total cost. The cost is a button
  (hover fill, pointer, tooltip) that opens the Costs view.
- **Orchestrator pane:** the transcript (user messages, the Orchestrator model's answers as Markdown, routing
  lines, agent replies as Markdown cards, needs-you cards with each item's state now from
  `status` plus `needsYou.history` and each `digest.changed`'s `resolved` (`blood/needs.blood`
  `card`), answer markers, notices), the needs-you strip, whose items are answered in place (see "Answering
  needs-you items"), the live stream of the
  Orchestrator model's turn, and a composer (Return sends, Shift-Return adds a line, Stop aborts).
  Images pasted (⌘V: a screenshot, or image files copied in Finder) or dropped on the composer
  wait above the field as thumbnails with a remove button and go with the message
  (`dispatch.send { images }`, `blood/attach.blood`); images in the transcript (routed messages,
  messages the Orchestrator model read) are thumbnails read from `$HELM_HOME/attachments/`, and a click
  opens one larger.
- **Agent pane:** the agent's digest (headline, then "Recent work", see Recent work, then
  needs you, in progress, done), its threads with state, model and cost, and a thread's transcript (`thread.read`). Typing there sends
  `/to <agent> …` through Orchestrator, so routing log and replies work as in the chat.
- **Settings** (⌘, or the sidebar footer, `blood/settings.blood`): the classifier credentials
  through `settings.get`/`settings.setCredentials`, secret fields masked (cleared
  after saving), each candidate's credential status, and Test, which sends
  `/helm-doctor --live` through `dispatch.send` and shows the doctor notice it answers with.
- **Costs** (`blood/costs.blood`): `usage.summary` for a range picked with a segmented control
  (today, 7 days, 30 days, all time): the total with token counts and the cache-read share, a bar
  per day or hour (tooltip per bar), by-role and by-model share bars, and tables of the
  top agents and threads, sorted by cost and sortable by any column; a thread row opens the
  thread panel, an agent row its pane. It reloads on a finished turn while open.
- **Dialogs** Orchestrator asks are shown as modal sheets; **notices** inline in the chat.
- It refreshes agents and digests from `events.subscribe` (from the head; history is the
  Orchestrator transcript's job) and re-reads the transcript on `changed`.
- If helmd is not running and was not stopped on purpose, the app starts it with `helm daemon
  start` (the `helm` next to the checkout it was built from, else on `PATH`; `HELM_BIN`
  overrides). The app draws its scenes with sample data to pictures without a window
  (`mise run app:snap`) so its look is checked without helmd.

**Protocol types are generated.** The app's types for the protocol live in
`blood/protocol/gen.blood`, generated from the Effect Schemas (through the JSON Schema,
`docs/protocol.schema.json`) by `mise run protocol:gen` (`scripts/protocol-blood/`). One file,
`scripts/protocol-blood/types.ts`, lists the entry points the app reads (method results, records) and
has the rules; every struct they reference is generated too, each with every field of its schema, so a
new protocol field reaches the app without an edit there. Every field has a default, so records from an
older or newer helmd parse. `blood/protocol/protocol.blood` holds what stays hand-written: the app's
helpers on those types, the event unions, and the `details` shapes of Helm items in the Orchestrator
thread, which are not protocol schemas. `test/protocol/schema.test.ts` fails when `gen.blood` is stale.

To add a protocol field: add it to the schema in `src/protocol/`, run `mise run protocol:gen`,
commit the three files. Use it from the app if it needs it.

### Comments on selected text

Text selected in the Orchestrator feed or transcript, an agent's pane (headline, recent work) or an
open thread shows a "Comment" button at the end of the selection (⌥⌘M; `blood/quote.blood`). Its note
box sends nothing: Add puts the passage as a markdown quote, with the comment under it, into the
composer, where it can be edited and more comments added.

- An agent's text is addressed `@agent`, and the message is a reply (`replyTo`) to that answer.
- Comments for several agents each start with their own `@agent` line, so the router splits them
  into one message per agent; the message is then a reply to no single card.
- The user's or Orchestrator's own text gets no address. A thread's text goes to that thread's
  composer; an archived thread's takes no comments.
- `@names` inside the quoted passage are put in backticks, so they address no one.
- The quote is the text as drawn, without its markdown (bold, links). A selection across two
  messages belongs to the one it begins in. Needs-you cards and one-line rows take no comments yet.

## Browser extension

A Chrome (MV3) extension with a side panel for asking for changes to the web page in the current
tab. Every message goes to Orchestrator as the user's message, the same as one typed in the Helm app,
with a `[browser]` block: the page, the picked elements, and the agent Helm matched to the page,
as a routing hint. Orchestrator's router picks the agent; the user never picks one in the panel. The
panel shows the browser's exchanges: each message, where it went ("→ Acme site"), and the reply. Chromium browsers (Arc, Brave, Edge, Vivaldi,
Chrome for Testing) work the same; Firefox is out of scope.

**Pieces.**

| Path | Runs in | Does |
| --- | --- | --- |
| `browser/manifest.json`, `browser/static/` | Chrome | MV3 manifest (pinned `key`, so the id is always `kekaopemlgfhfhmdakkmhfgiaeimkebj`), side panel HTML/CSS |
| `browser/src/sidepanel.ts` | side panel | UI; talks to the native host over `chrome.runtime.connectNative` (`native.ts`) |
| `browser/src/composer.ts`, `compose-text.ts` | side panel | the input box: `@` completion, address line, history, pasted images (see "Composer") |
| `browser/src/background.ts`, `update.ts` | service worker | self-reload when `browser/dist` holds a newer build (see "Updates") |
| `browser/src/picker.ts` | page, main world, on demand | element picker (`chrome.scripting`), selectors (`selector.ts`), styles, framework source hints |
| `browser/src/selection-page.ts`, `selection.ts`, `top-layer.ts` | page, isolated world, while the panel is open | the comment bubble on highlighted text (see "Comment bubble"); `top-layer.ts` keeps it and the picker above modal dialogs |
| `browser/src/describe.ts` | page | `describeElement`: selector, tag, classes, styles, source hints (picker and bubble) |
| `browser/src/console-hook.ts` | page, main world, document_start | keeps the last 20 console errors, exceptions, rejections |
| `browser/src/context.ts` | side panel | the `[browser]` context block put after the user's text |
| `src/browser/` | Node (native host) | framing, the host (`host.ts`), tab matching (`match.ts`), dev server lookup (`ports.ts`), the panel↔host messages (`messages.ts`), the panel's conversation from the Orchestrator transcript (`conversation.ts`) |
| `src/browser/context-block.ts` | all three | the block's header and hint lines, and `splitBrowserContext`, which Orchestrator's router uses |
| `src/browser/compose.ts` | Node (native host) | the `mentions` request: completion rows and the address, with Orchestrator's own `findMention`/`parseAddress`/`readMentions` |
| `src/browser/build-id.ts`, `scripts/browser-build.ts` | Node | the build id of the extension's inputs; the build, swapped into `browser/dist` whole |
| `src/browser/host-files.ts` | Node | the wrapper and host manifests, for `helm browser install` and helmd |
| `src/daemon/browser-sync/` | helmd | rebuilds dist and rewrites the host files when they are out of date |
| `src/cli/browser.ts` | CLI | `helm browser install|uninstall|status` |

**Connection.** No port is opened: Chrome starts the native host `dev.helm.browser` (a
`/bin/sh` wrapper at `<HELM_HOME>/browser/native-host` that runs `src/browser/main.ts` with Node)
when the panel connects, and stops it when the panel closes. Frames are Chrome's: a 4-byte
little-endian length, then UTF-8 JSON (host → browser at most 1 MiB; browser → host accepted up
to 64 MiB, for screenshots). The host connects to helmd as a `cli` client (`helm-browser`),
starting helmd unless the user stopped it on purpose. The wrapper unsets `HELM_ROLE`,
`HELM_TOKEN`, `HELM_THREAD_ID`, `HELM_AGENT_ID` and `HELM_SOCKET` (a browser launched from a
Helm session would otherwise pose as that child) and exports what `helm browser install` saw.
The manifest's `allowed_origins` lists only the pinned extension id.

**Panel ↔ host messages** (`src/browser/messages.ts`, requests carry an `id`): `hello`,
`match { url }` (the match below, plus `hints`: the candidates as the block names them),
`conversation { limit? }` (from `dispatch.read`, see below), `mentions { text, cursor }` (see
"Composer"), `send { text, images? }`
(`dispatch.send`: helmd's hosted Orchestrator gets it as the user's message, exactly as the Helm app
sends it), `subscribe` (then `{ push: "event" }` for `agent.reply`, and `{ push: "status" }`
when helmd drops or returns). Like the app, sending fails while Orchestrator is open in a terminal
(`helm`): the hosted Orchestrator does not start beside it, and the panel shows the error.

**The match is a hint.** `matchTab` scores every agent, best first:

1. `deployment`: the page's origin (`www.` ignored) equals one of the agent's
   `digest.deployments`; a longer matching path prefix wins (two GitHub Pages sites on one host).
2. `worktree`: a localhost page whose dev server runs in `<HELM_HOME>/worktrees/<agent>/…`.
3. `projectDir`: the dev server's directory (or a `file://` page) is inside the agent's
   project dir; the deepest project dir wins.
4. `projectParent`: the dev server runs from a directory containing the project dir (a monorepo
   root); weakest.

The host finds a localhost port's server with `lsof -nP -iTCP:<port> -sTCP:LISTEN` and the
process's cwd (`/proc/<pid>/cwd` on Linux); any failure leaves the port alone, unmatched. The
panel's header shows the best candidates as information ("Looks like: Acme site"); there is no
picker and no per-origin choice (the old picker's `overrides` in `chrome.storage.local` are
removed when the panel opens).

**What is sent.** What the user typed, a blank line, then the block. URL, origin, title and the
hint lines always go (Orchestrator routes by them); "Page context" adds the viewport and the picked
elements, "Console errors" the errors:

```
The save button looks disabled. Make it the brand violet and bold.

[browser] Sent from the Helm browser extension, about this page:
- URL: http://localhost:5173/settings
- Origin: http://localhost:5173
- Title: Settings
- Matched agent (hint): Acme site [acme-site], by dev server cwd /Users/me/Code/acme (port 5173); project dir /Users/me/Code/acme
- Viewport: 1280×800
Elements they picked (1):
1. `#save`
   <button id="save" class="btn primary">, 131×41 at (270, 322)
   text: "Save changes"
   source: component SaveButton at src/Form.tsx:42:7
   styles: background-color: …; color: …; padding: 9px 18px
   html: <button id="save" class="btn primary">Save changes</button>
Recent console errors (1):
- error: Failed to load /api/plan: 500
```

There is one hint line per candidate (at most 3, best first). The reason reads `deployment URL
<url> (<label>)`, `thread worktree: dev server cwd <dir> (port N)`, `dev server cwd <dir> (port N)`,
`monorepo parent: dev server cwd <dir> (port N)` or `file in <dir>`. With no match the one line is
`- Matched agent (hint): none (no agent lists this site as a deployment or runs its dev server)`.

Selectors prefer a unique `#id`, then a unique test/name attribute, then a short
`tag.class:nth-of-type` path up to the nearest anchor; generated ids and classes (CSS modules,
emotion, React `useId`, hashes) are skipped. `source` comes from `data-source*`/inspector
attributes or React (`_debugSource`), Vue (`__file`) and Svelte (`__svelte_meta`) dev builds. Text
is cut at 160 characters, HTML at 600, console errors to the last 5. A screenshot (off by
default) is `chrome.tabs.captureVisibleTab`, sent as an image with the message (see "Images").

**How Orchestrator routes it.** The router (`route` in `src/extension/dispatch/dispatch.ts`) splits the
block off with `splitBrowserContext`, so `@addresses`, mentions and the classifier read only what
the user typed; an address still wins over the hint. The classifier gets the page as
`browser_page { url, matched_agents: [{ label, why }] }` (only agents that still exist) and an
instruction that the matched agents are strong evidence for the first of them unless the message
clearly concerns another agent's area. helmd's one-call router (`router.mode` "hybrid", the
default, "direct" or "shadow") gets the typed text plus "Helm matched this page to agent <id> (<name>), by …" lines,
and its system prompt says the same. When the router escalates, the matched agents become the
candidates of the Orchestrator model's route hint (unless the decision has its own), and Orchestrator's
system prompt tells the model about the block. Whatever the route, the agent gets the whole
message, block included, so it sees the page. With no match Orchestrator decides from the URL and the
text as for any message.

**What the panel shows.** `conversation` reads the Orchestrator transcript and keeps only the
browser's exchanges (`browserConversation`): a user message or `helm-routed` item whose text has a
`[browser]` block, the agent names of the `helm-routed` items for it (the "→ Acme site" label;
a `/reroute` replaces it), the `helm-reply` items whose `inReplyTo` is its message id, and
Orchestrator's own assistant text until the user's next message. The panel folds the block under "Page
context". A pushed `agent.reply` to one of those message ids shows at once; while a reply is
awaited (up to 10 minutes) the panel re-reads the transcript, so Orchestrator's own replies and the
label appear without a push.

**Composer.** The panel's input follows the Helm app's and the terminal Orchestrator's composer. Typing
`@` at the start of the message (or after a space, as Orchestrator's `findMention` reads it) asks the
host for `mentions { text, cursor }`; the host lists agents (`agent.list`, cached 5 s) and
answers with the same rows Orchestrator's popup shows: `@handle`, the purpose line, archived agents
marked, and a "Create agent “x”" row when nothing matches exactly. ↑/↓ move, Tab or Enter accepts,
Esc closes. Accepting writes `@handle ` (the alias, else the id, then a space), the exact token
Orchestrator's `parseAddress` reads as an address, so the router sends the message to that agent
without asking the classifier; the hint in the `[browser]` block does not override it. The same
reply carries the address of the whole text, shown under the field as in the app: `→ Docs`,
`creates agent “x”`, `@x is archived: /agent unarchive it first`, `matches a, b: Helm will ask
which` or `mentions A, B: Orchestrator decides`.
Enter sends, ⇧↵/⌥↵ insert a newline (⌘↵ also sends). ↑ in an empty field (or on the first line
while walking) recalls earlier messages, ↓ walks forward; the last 100 are kept in
`chrome.storage.local`, with the draft (text and picked elements, per tab URL). A pasted image is
added as a thumbnail and sent with the message, like a screenshot. A message starting with `/`
(`/agent list`, `/to …`) goes to Orchestrator as typed, without the `[browser]` block, so Orchestrator
runs the command. Skipped: the Helm app's drop of image files (the side panel gets drops from the
page, not files) and Orchestrator's `!queue`/`!steer` prefixes, which only make sense from the
terminal.

**Comment bubble.** While the panel is open, highlighting text on its tab opens a small bubble just
below the selection (above it when there is no room; always inside the viewport, in the top
layer like the picker). The page's selection and copy are untouched until the user comments:
typing a letter with the bubble open, or clicking into it, focuses it (the highlight is then drawn
over the text). Enter sends, ⇧↵ is a newline, Esc or a click outside closes it without sending.
After sending it shows "Sent ✓" and closes; on failure it shows the error and keeps the text. No
bubble for selections in inputs, textareas, contenteditable regions or the bubble itself.

How: when the panel loads a tab it injects `selection.js` (isolated world, so the page cannot
reach the extension through it) and opens a port to it (`chrome.tabs.connect`, `helm-selection`).
The page script installs its listeners only while a port is connected (`PanelGate`) and removes
them when the last one disconnects, which Chrome does when the panel closes, switches to another
tab, or the page navigates (the panel then injects and connects again). A submitted comment goes
over the port to the panel, which sends it exactly like Send (`send` to Orchestrator, the same hints,
and "Console errors" when checked) and shows it in its feed. When the panel's draft starts with an
address (`@docs …`, picked with the composer's `@` completion) and the comment has none, the
comment gets that address. The block carries the highlight instead of picked elements:

```
Text they highlighted (their comment is about it):
   "Save changes"
   in `main > div.actions` <div class="actions">
   before: "…Email ada@example.com "
   after: " Cancel"
```

The highlighted text is cut at 1000 characters, `before`/`after` at 160 each, taken from the
element around the selection or an ancestor with enough text. The isolated world cannot read
framework expandos, so `source` comes only from `data-source*`/inspector attributes there.

**Updates.** The extension is loaded unpacked from `browser/dist` of the checkout, so an update is
"rebuild dist, then make Chrome reload it". Both happen without the user:

1. *Build id.* `scripts/browser-build.ts` hashes everything a build reads (the TypeScript sources,
   the static files, the manifest, the build script) into a 12-character build id
   (`src/browser/build-id.ts`). It is baked into the bundles (`HELM_BUILD_ID`), added to the
   manifest's `version_name` (`0.1.0 (3f2a…)`, visible on `chrome://extensions`), and written to
   `dist/build.json`. Each build is made in a sibling directory and renamed over `dist` in one
   step, so Chrome never reads a half-written build.
2. *Rebuild.* helmd's `browser-sync` plugin, when helmd runs from a checkout with `dev.liveReload`
   on and `browser/dist` was built once (the extension is in use), hashes the inputs every 3 s.
   When they differ from `dist/build.json` and stayed the same over one more poll (an edit, merge
   or checkout has settled), it runs the build. A failed build is logged and retried only after
   the sources change again. Since helmd restarts after a merge (live reload), its start also
   catches a dist left stale while it was down. At start it also rewrites the native host's
   wrapper and manifests (`syncHostFiles`) when this Helm would write them differently, and only
   if `helm browser install` ran before.
3. *Reload.* The service worker fetches its own `/build.json` (an unpacked extension's files are
   read from disk) at start, every minute (`chrome.alarms`) and when the last panel closes, and
   compares it with its `HELM_BUILD_ID`. When they differ and no panel is open it calls
   `chrome.runtime.reload()`. With a panel open it does not (a reload closes the panel): it tells
   the panel, which says a new version is ready with **Reload now**; the reload happens on
   that click or when the panel closes. Before reloading it stores `{ from, to }`; the reopened
   panel shows "Helm extension updated (from → to)" once and restores the draft from storage.

Chrome disables an unpacked extension that reloads itself unless Developer mode is on, which it
must be to load one unpacked anyway (`browser:e2e` turns it on in its profile). `helm browser
install` still exists for the first install and as a fallback (it builds and registers too).

**Not in the first version:** Firefox; a store-published extension; screenshots of one element;
network errors; streaming partial replies; answering needs-you items from the panel.

## Configuration

`~/.helm/config.json`, all optional:

```json
{
  "models": {
    "dispatch": "anthropic/claude-sonnet-5-6",
    "agent": "anthropic/claude-opus-5-6",
    "thread": { "coding": "anthropic/claude-opus-5-6", "simple": "anthropic/claude-sonnet-5-6", "trivial": "anthropic/claude-haiku-5-5" },
    "dispatchThinking": "low"
  },
  "router": { "classifiers": ["…"], "minConfidence": 0.7, "minMargin": 0.2, "timeoutMs": 3000 },
  "limits": { "maxRunningThreads": 6, "maxThreadsPerAgent": 12, "idleStopSeconds": 300,
              "turnTimeoutMinutes": 180, "stallMinutes": 10,
              "toolCallAlertMinutes": 20, "reapLeftovers": true,
              "quietAfterMinutes": 120, "statusChecks": true },
  "digest": { "widgetLines": 6 },
  "attachments": { "maxImages": 8, "maxImageBytes": 10485760, "maxTotalBytes": 25165824 },
  "pi": { "command": "pi", "extraArgs": [], "agentArgs": [], "threadArgs": [],
          "cacheRetention": { "agent": "long", "thread": "default", "dispatch": "long" } },
  "compaction": { "enabled": true, "model": "anthropic/claude-haiku-5-5", "keepRecentTokens": 15000,
                  "minGrowthTokens": 40000, "maxFailures": 2, "waitSeconds": 60,
                  "agent": { "startTokens": 120000, "swapTokens": 160000,
                               "idleCompactMinutes": 50, "idleCompactMinTokens": 60000 },
                  "thread": { "startTokens": 110000, "swapTokens": 140000, "keepRecentTokens": 15000 },
                  "dispatch": { "startTokens": 120000, "swapTokens": 160000, "keepRecentTokens": 25000 } },
  "recentWork": { "enabled": true, "model": "", "minIntervalMinutes": 30, "maxEntries": 12 }
}
```

`compaction` (see Compaction) is read by the extension through `config.get`, per role with
`compactionSettings(config, role)`: a role section overrides `enabled`, `model`,
`keepRecentTokens` and `minGrowthTokens`; `startTokens` above `swapTokens` is lowered with a warning.

`pi.cacheRetention.<role>` (`long`, `short`, `default`) sets `PI_CACHE_RETENTION` in the
environment of that role's Pi process (supervisor `ensureChild`, Orchestrator host start): `long` is
Anthropic's 1-hour prompt cache (writes 2x base input, not 1.25x). Agent and Orchestrator default to
`long`, thread to `default` (Pi's 5 minutes).

*Idle compaction* (`compaction.agent.idleCompactMinutes`, `idleCompactMinTokens`): the supervisor
arms a per-runner timer when an agent settles (`armIdleCompact`), cleared when a run starts. It
outlives the child, which stops after `limits.idleStopSeconds`. At the deadline, under the
runner's lock and only if no run is tracked, it starts the child if needed, reads
`get_session_stats.contextUsage.tokens`, and below the floor does nothing; otherwise sends Pi's
`compact` command (the compaction hook applies the held summary, or with none held and none in flight starts one with `compaction.model` and waits for it, up to `waitSeconds`), then stops a
child it started. Once per idle period; in memory only.

`models.dispatchThinking` (optional, a Pi thinking level `off`…`max`) is Orchestrator's thinking
level; unset, Orchestrator keeps Pi's default or whatever was chosen in the session. Only the
launcher reads it (see Orchestrator commands and tools). *WP9:* it is part of the shared config type
and parser, so an invalid value is a warning like any other; `limits.maxRunningThreads` and
`limits.maxThreadsPerAgent` below 1 are refused with a warning (0 stopped all work silently);
unknown keys are reported (`unknown key limits.maxThreads (ignored)`); and `helm` prints config
warnings before it starts Pi. `maxRunningThreads` bounds cost: further
turns wait in a queue. `turnTimeoutMinutes` and `stallMinutes` bound a single run (see
Supervisor; they must be above 0). `toolCallAlertMinutes` reports a thread tool call that runs
that long to its agent (0: off) and `reapLeftovers` kills what a run's shell commands left
running when it ends (`src/daemon/supervisor/shells.ts`, `tool-watchdog.ts`). helmd reads `config.json` once, at start: change it and
restart helmd (`helm daemon stop`). `router.maxCorrections`
(default 10) is how many recent corrections the classifier sees. `pi.command` is the Pi
binary helmd runs for children (`HELM_PI_BIN` overrides it) and `pi.extraArgs` are appended to
every Pi command line Helm starts (Orchestrator and children); `pi.agentArgs` and `pi.threadArgs`
(WP7) are appended after them for agent or thread children only (see "The user's Pi setup in
children"). `attachments` limits the images of one message (see Images; keep `maxTotalBytes`
below 28 MiB, or the base64 request passes helmd's 40 MiB line limit). A field of the wrong type
is ignored with a warning in the log;
helmd never refuses to start over config. *Verified:* the default models exist in Pi 1.5.2's
catalog (`pi --list-models anthropic`).

Environment: `HELM_HOME` (state dir), `HELM_SOCKET` (socket path override; macOS limits socket
paths to 103 bytes), `HELM_ROLE`, `HELM_THREAD_ID`, `HELM_AGENT_ID`, `HELM_TOKEN` (set by
helmd for children), `HELM_PI_BIN`, `HELM_NODE` (Node binary for helmd when started from
inside Pi).

### The user's Pi setup in children

*Measured in WP7* on a machine with five Pi packages (a subagent manager, a context tool, a todo
tool, a code-intelligence extension, web access) and MCP servers configured, Haiku 4.5:

| | lean (`--no-extensions --no-skills --no-mcp --no-prompt-templates`) | user's setup |
| --- | --- | --- |
| `pi --mode rpc` answers `get_state` | ~0.2 s | ~0.45 s |
| first-turn prompt (system prompt + tools), agent | ~7.8k tokens | ~26.4k tokens |
| first-turn prompt, thread | — | ~22k tokens |
| interaction with nobody at the keyboard | none | none: only fire-and-forget `setStatus`, `setWidget`, and a `notify` ("MCP server needs sign-in"); no dialogs |

So the user's setup costs about 18k extra prompt tokens per thread: written to the cache once
per process start (and after the cache expires), read on every turn. On Opus-class models that
is real money across many threads, and the extra tools (a subagent manager in particular) give
an agent a way to do work itself instead of delegating.

*Decided:* children keep the user's setup by default, because that is the product promise (a
thread is a full Pi session with the user's tools, skills, and MCP servers) and nothing
in it blocked a child. Users who want lean threads set `pi.agentArgs` (agents coordinate
and rarely need the user's coding extensions, e.g. `["--no-extensions", "--no-mcp"]`) or
`pi.threadArgs`; `pi.extraArgs` also applies to Orchestrator. Explicit `-e` paths (Helm's own
extension) still load with `--no-extensions`.

*WP9, end-to-end with the tester's setup* (Pi 1.6.0; context-mode, pi-lens, web access, a todo
extension, MCP servers): an agent and one thread on Opus 5.5 did a small task for about
$0.53 (helm status); nothing in the setup blocked a child. pi-lens left an untracked
`.pi-lens-probe-home/` folder in the thread worktree and in the project checkout (where the agent
ran commands), so user extensions do write in the background. Decided to leave the default
(children keep the user's setup) and say it in README.md ("Before you start") and the guide
("What threads can do on your machine"), with `pi.agentArgs` and `pi.threadArgs` as the way to
lean threads, together with what is not protected (no sandbox, the socket, orphaned commands of
a child killed from outside).

## Technology

- TypeScript, ES modules. Runtime code must run on plain Node 24 or later, because `helmd`
  and the `helm` launcher start outside any project toolchain. Do not use Bun-only APIs in
  runtime code. Decision (WP1): the source runs directly with Node's built-in type stripping
  (erasable TypeScript only, `.ts` import specifiers); `mise run build` emits `dist/` for npm
  installs, because Node does not strip types under `node_modules/`. See `AGENTS.md`.
- *Install (WP7):* from a checkout, `mise run link` symlinks `bin/helm` into `~/.local/bin`
  (`HELM_BIN_DIR` overrides); it runs `src/` directly, no build. The npm package lists `dist`
  in `files` and builds it in `prepack`; Pi's packages are optional peer dependencies, since Pi
  provides them to the extension at runtime and npm would otherwise install all of Pi.
  *Verified:* `npm pack` and `npm install -g --prefix <temp>` give a `helm` that runs `doctor`,
  Orchestrator, and an agent from `dist/`. A first run with an empty `HELM_HOME` creates the
  state directory, starts helmd, and opens Orchestrator with the default models.
- *Verified:* Pi itself is a compiled Bun binary (`process.versions.bun` is set inside
  extensions and `process.execPath` is `pi`), so Orchestrator starts helmd with `node` from PATH
  (or `HELM_NODE`), never with `process.execPath`. Pi loads the extension's `.ts` files,
  including `.ts` import specifiers and `import.meta.url`, without a build.
- mise pins the tools and defines the tasks; `mise run check` runs typecheck, lint, tests, and
  the format check; `mise run check:all` runs it and the app's `app:check` in parallel, the
  latter only when `blood/` or the generated schema changed against main.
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
