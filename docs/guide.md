# Helm guide

The working reference for Helm. The [README](../README.md) gets you from a clone to a working
agent; this file explains how things behave and what to change when they don't do what you
want. Everything here was checked against the code (not against `DESIGN.md`, which is the
builders' record and may lag) and, where a command is free to run, against its real output.

Where something has **not** been verified, or is a known rough edge, it is marked **Not verified**
or **Limit**, in the place where it matters. They are collected again under
[Known limits](#known-limits).

Contents:

1. [How the pieces fit](#how-the-pieces-fit)
2. [Orchestrator](#the-dispatch)
3. [Routing](#routing)
4. [Agents](#agents)
5. [Threads, worktrees and branches](#threads-worktrees-and-branches)
6. [The digest, the widget, and `/helm`](#the-digest-the-widget-and-helm)
7. [The `helm` command](#the-helm-command)
8. [Configuration](#configuration)
9. [Models and cost](#models-and-cost)
10. [Compaction](#compaction)
11. [The Clef classifier through Cloudflare AI Gateway](#the-clef-classifier-through-cloudflare-ai-gateway)
12. [What keeps running when Orchestrator is closed](#what-keeps-running-when-the-dispatch-is-closed)
13. [Resetting and uninstalling](#resetting-and-uninstalling)
14. [State on disk](#state-on-disk)
15. [Troubleshooting](#troubleshooting)
16. [Known limits](#known-limits)

## How the pieces fit

| Piece | What it is |
| --- | --- |
| **Orchestrator** | The one Pi session you type in, started by `helm`. Pi plus the Helm extension in the `dispatch` role. |
| **Router** | Not an agent: a function inside Orchestrator that decides, for every message you type, which agent gets it. |
| **Agent** | A long-lived Pi session (`agent` role) that owns one area. It plans, starts threads, reads their reports, keeps a digest, and talks to you only when it must. It is told not to do project work itself. |
| **Thread** | A full Pi session (`thread` role) an agent started for one piece of work, usually in its own git worktree. It has your normal Pi tools, skills and MCP servers. |
| **Drive** | An agent's folder of rules, notes, digest and reports (`~/.helm/agents/<id>/drive/`). |
| **Digest** | Per agent: a one-line headline, what needs you, what is in progress, what is done. The widget is the roll-up of all of them. |
| **Helm app** | Optional native window (`blood/`): the Orchestrator chat, agents, digests and threads. helmd runs its Orchestrator (see [The Helm app](#the-helm-app)). |
| **`helmd`** | A background Node process that owns every thread and all state, and runs one `pi --mode rpc` child per thread that has work. Orchestrator and the `helm` command are its clients. |

`helmd` is started on demand and keeps running when you close Orchestrator. That is what lets
agents work while you are away, and it is why `helm daemon stop` exists. Each thread is an
ordinary Pi session file, so nothing is hidden: you can read any of them, or take one over with
`helm open`.

## Orchestrator

Orchestrator was called "the bridge" before. The old names still work, so an existing install carries
on: a Helm home with `~/.helm/bridge/` and no `~/.helm/dispatch/` keeps using `bridge/` (its
session, `launch.json`; nothing is moved), config keys `models.bridge`, `models.bridgeThinking`,
`pi.cacheRetention.bridge` and `compaction.bridge` are read when the new key is absent (the file is
not rewritten; `helm doctor` lists an old key that a new one overrides), `helm bridge status|stop`
is `helm orchestrator` (alias `helm dispatch`), and helmd accepts the role `bridge`, the `bridge.*` methods (answering with
`bridge.event`) and `HELM_BRIDGE_HOSTED`, so an app or terminal from before the rename keeps
working across a live reload.

`helm` (no arguments) starts `helmd` if needed and runs this, in `~/.helm/dispatch`:

```sh
pi --session-dir ~/.helm/dispatch/sessions --continue [--model <models.dispatch>] [--thinking <models.dispatchThinking>] \
   -e <helm>/src/extension/index.ts <pi.extraArgs> <anything after "helm --">
```

with `HELM_ROLE=dispatch` in the environment. Consequences:

- **One Orchestrator thread.** `--continue` resumes the newest session in Orchestrator's session
  directory, or creates the first. Running `helm` twice gives the same conversation. If you type
  `/new`, Pi's usual new-session command, Helm asks first ("Start a new Orchestrator thread?"): the new
  thread becomes the one `helm` opens from now on, agents are unaffected, and their open
  needs-you items are listed again in the new thread. `/compact` shortens a long thread instead.
- **It is your Pi.** Your extensions, skills, prompt templates and MCP servers load in the
  Orchestrator as in any Pi session (and so does your Pi default for thinking level, which was `high`
  on the machine this was tried on; see [`models.dispatchThinking`](#configuration)). Extra Pi
  arguments go after `--`: `helm -- --offline`.
- **Model.** `models.dispatch` is passed as `--model` only when the Orchestrator session is new or the
  configured value changed since the last launch (remembered in `~/.helm/dispatch/launch.json`).
  Otherwise Pi restores the session's own model, so a `/model` switch made in Orchestrator sticks.
  The same holds for `models.dispatchThinking`.
- **What the Orchestrator model may do.** It is told to route messages and manage agents, and not to
  do project work, and it gets an **allowlist** of tools: Pi's `read`, `grep`, `find` and `ls`,
  and Helm's `helm_route`, `helm_agent_create`, `helm_agent_update`, `helm_agent_archive`,
  `helm_status`, `helm_digest` and `helm_thread_read`. Nothing else: no shell, no edits, and none
  of the tools your extensions or MCP servers add (subagents, codemode, `ctx_execute`, …). The
  list is set when Orchestrator starts, set again before every model run (MCP servers connect
  after start-up and add their tools then), and a call to any other tool that still gets through
  is blocked. Your extensions still load in Orchestrator and can add text to its prompt (the
  model may say a tool is "mentioned but not callable"); they just cannot be used by its model.
  It only gets a turn when the router could not decide (see [Routing](#routing)) or when the
  message is about Helm itself ("what's going on?", "rename the API agent").
- **Commands.** `/agent`, `/to`, `/reroute`, `/digest`, `/helm`, `/thread`, `/activity`, `/needs`, `/helm-doctor`,
  `/recent`, `/costs`. Each is described below. They run without a model turn, and their output is not added to the
  Orchestrator model's context.
- **Missed events.** Orchestrator remembers the last event it showed. When you open it again it
  catches up from `~/.helm/events.jsonl`: up to four missed items are shown one by one, tagged
  "while you were away"; more than that become one summary per agent. A brand-new Orchestrator
  session starts at the present instead of replaying history, and lists open needs-you items.
  So does a Orchestrator that was closed so long that `helmd` has compacted the events it missed (see
  [State on disk](#state-on-disk)); it says so.
- **What appears in the thread.** Messages the router sent (with a routing line), an agent's
  reply when it answers something you sent, when its needs-you list changed, or when it asks a
  question (a sentence ending in `?`, for example "Want me to start a fresh thread to retry?"
  after a thread crashed), `⚑ <agent> needs you` blocks (each item with its options while
  it is open, and as it stands now once it is not: see [Needs you](#needs-you-answering-in-place)),
  a quiet `↩ You answered <agent>: <choice>  ⚑ above` line when you answer (in `/needs`, the
  Helm app or with `helm answer`), and notices (an agent stopped
  with an error, helmd restarted and interrupted some threads, a send failed), and one short
  line per thread event: `▸ Board started board-4 "Upgrade the date picker"`,
  `✓ board-4 "Upgrade the date picker" finished (12m, $1.84): <start of its report>`,
  `✗ … failed: <error>`, `? … is asking Board: <question>`. These lines are entries: they never
  reach the Orchestrator model's context, never start a turn, and are not replayed after Orchestrator was
  closed. **Questions an agent hands to threads** are followed up: when an agent answers your
  message by starting or messaging a thread ("checking with a thread"), Helm keeps your
  message open, and the agent's later answer, written when the thread reports, shows in the
  thread as its reply to that message (`Board (answers "…")`). In the Helm app the card reads
  *waiting on thread* with the threads and how long it has been, then *answered*, and moves to the
  bottom when the answer lands. A question closes when answered, when the agent answers a
  newer message of yours and its threads is done, or after three days. Other agent activity
  (reading thread reports, updating notes) stays out of the thread;
  what a running thread is doing right now shows in the [activity widget](#live-activity-the-activity-widget-and-activity),
  not in the thread. Agents are told to put every question for you into a needs-you item as well, so the
  widget and `/digest` stay the one place to look.

## Routing

Every message you type in Orchestrator goes through the router, which decides in this order. The
first step that decides wins.

1. **Slash commands** run first; they are Pi's, not routed.
2. **Explicit address**: `@agent …`, or `agent=Name …`. A message that mentions two or more
   agents at the start of sentences or lines is [split](#one-message-for-several-agents)
   between them.
   (A message addressed this way also ends step 3's follow-up, below.)
3. **Follow-up to Orchestrator's own question**: when the Orchestrator model's last reply ended with a
   question ("Should I make the directory first?") less than 30 minutes ago, your next
   unaddressed message goes to the Orchestrator model, not an agent: "Yes" answers Orchestrator. The
   classifier still runs and its scores go into the hint, so "Yes, and also tell Helm X" can be
   split: Orchestrator acts on the yes and forwards X (`helm_route_split`). One message uses the
   question up. An agent's question does not set it (those replies are matched to the agent
   by the classifier, which knows who spoke last).
4. **Classifier**: one fast model call that scores the agents. Only used if one is set up
   ([setup](#the-clef-classifier-through-cloudflare-ai-gateway)).
5. **Escalation**: the Orchestrator model takes the turn and decides, with a hidden hint describing why
   the router didn't.

A wrong confident route costs you more than a question, so every doubt escalates.

### 1. Explicit address

```text
@api add a --verbose flag
@api: add a --verbose flag
agent=API add a --verbose flag
agent="Warp agent" add a --verbose flag
```

- **A mention anywhere** addresses the message too: `can you ask @api to add a --verbose flag`
  goes to API as typed (the mention stays in the text; only a leading address is removed). It
  counts at the start, middle or end, after punctuation or a newline, and inside brackets
  (`(cc @api)`). Not in an email (`me@api.dev`), a URL, a path, or backticks/code blocks. A
  mid-text `@word` that fits no agent is plain text and creates nothing. Mentions of **two or
  more different agents** mid-text (`tell @api that @docs is done`) go to the Orchestrator model,
  which sends it to one, splits it, or asks: such a mention is often only a reference. Sentence-
  or line-start mentions still [split](#one-message-for-several-agents) right away.
- **Mentions popup.** Typing `@` at the start of a word anywhere in a message (the terminal Orchestrator's editor, and the
  Orchestrator pane of the [Helm app](#the-helm-app)) lists the active agents: `@handle`, name, and
  headline or purpose. It filters as you type (start of the alias, id or name, a word of the
  name, then looser matches) with the best match selected; Tab or Enter inserts `@handle `
  (the alias, else the id, which always resolves exactly), ↑/↓ move, Esc closes it. When what
  you typed names no agent, the last row reads `Create agent “name”`: sending creates it
  (below). A name that belongs only to an archived agent shows `@name (archived)` instead.
  In the terminal, Pi's `@file` completion still works: the agents come first and the matching
  files follow them; an `@` glued to a word (`me@x`), inside backticks, or a path (`@src/…`)
  completes files only. Under the app's composer a hint says where the message goes:
  `→ API`, `creates agent “name”`, or `mentions API, Docs: Orchestrator decides`. The list comes from helmd (`agent.list`,
  refreshed at most every 3 s while you type); without helmd only files are offered.
- Matching is case-insensitive. An exact **alias**, **id** or full **name** wins outright;
  otherwise the **start of the name** (two characters or more) or a **whole word** of the name
  matches. So `@warp` finds "Warp agent".
- If more than one agent matches, Helm asks which one is meant. In the Helm app that is a **card
  in the Orchestrator feed** (not a popup): the message excerpt, one button per match, and
  `Create agent “warp”` when nothing is named exactly that; Cancel puts your text back. It is
  helmd's `select` dialog (`dispatch.dialog`, answered with `dispatch.respond`), drawn inline,
  and it resolves in place to a line with your choice. A match routes the original message to
  it; Create makes the agent with the auto-create params and the message as its first message,
  the same path as an unknown `@name` (an exact existing name, alias or id still refuses).
  With no app attached, the terminal shows Pi's `select` list with the same choices. Without a
  UI, the message escalates and Orchestrator's hint tells it to offer three choices (either
  match, or a new agent with that name) and to use `helm_agent_create` for the last.
- **A partial name that fits several agents can also be a new agent.** With "Warp Permissions"
  and "Warp Shell", `@warp` matches both and neither exactly (an exact id, alias or name
  would win outright), so it may be a new agent called "warp". Besides the card, the Helm app's
  composer hint reads `matches warp-permissions, warp-shell: Helm will ask which` with a
  `Create agent “warp”` button, and the `@` popup ends with the same row: it calls
  `agent.create` with the params auto-create builds, your message (without the leading
  `@warp`) as its first message and your images with it; a bare `@warp` just creates the agent
  and opens it. The `@` list while you type is completion and is unchanged.
- An `@name` or `agent=Name` that names no agent **creates that agent** and sends it your
  message as its first task; a notice in the thread says so. Its purpose starts as a placeholder
  ("Created on demand…" plus your first message). The agent asks you what it owns and, once you
  confirm, sets its own purpose with its `agent_set_purpose` tool. You can also set it yourself
  ([Changing an agent's purpose](#changing-an-agents-purpose)) or tell Orchestrator ("release-notes
  owns the changelog and release notes"); the router uses it. Only a word that
  matches nothing creates: if it fits several agents you pick one, and if it matches an
  archived agent the message escalates and you are told to unarchive it. `@types/node` and
  `@board's` are not addresses (the token must end at a space, `,` `:` `;` `!` `?` or the end).
- `@api` with no text sends nothing: you get "Not sent: nothing to send to API" and your text
  back in the editor.
- Archived agents are not routable.
- Images go with the message: `@board` plus a screenshot sends both to Board, and `@board` with
  only an image sends just the image. See [Images](#images).

### One message for several agents

Address several agents in one message and each gets its part:

```text
Before the release:
@board fix the modal wrap on narrow screens. @docs add the fix to the changelog.
```

Board gets "fix the modal wrap on narrow screens." and Docs "add the fix to the changelog.",
each sent right away, with no confirmation and no model call. The rules:

- **Where a mention splits.** An `@name` splits the message only at the start of the message,
  the start of a line (a list marker such as `-`, `*`, `1.` or `1)` before it is fine), or the
  start of a sentence (after `.` `!` or `?`, optionally followed by a closing quote or bracket,
  then a space). `fix it and ask @docs later` is a reference, not a split. The name ends like an
  address does (space, `,` `:` `;` `!` `?` or the end), so `me@example.com` and `@types/node`
  never split. Nothing inside backticks or a fenced code block counts.
- **It takes two different agents.** Mentions of one agent only (`@board fix it.\n@board
  test it.`) are a normal address. Names match as an address does (alias, id, name, start of
  the name, a word of it); a name that fits several agents cancels the split, and the message
  goes on as a normal address (which asks "Which agent?").
- **Segments.** Each part runs from its mention to the next splitting mention of a *different*
  agent; repeating the same agent keeps the text in its part. Two separate segments for one
  agent are joined into one part. Text before the first mention is a shared preamble added to
  the front of every part. A mention with nothing after it gets no part.
- **Unknown names create agents**, as a leading `@name` does, with its part as the first
  message.
- **Modes.** `!steer` or `!queue` right after a mention set that part's mode
  (`@board !steer stop. @docs note it.`). From an RPC host, a mode before the first mention
  applies to every part that has none (in the terminal a line starting with `!` is a shell
  command). `!interrupt` is not available in a split; use `/to`.
- **What each agent receives.** Its part, framed: "You were addressed in a message that also
  went to Docs. Do only your part; that agent handles the rest.", then "Your part:" and the
  part, then "Full message, for context:" and your whole message.
- **Automatic split.** A message with no mentions can be split too. When it would escalate
  anyway (no agent is confident) and the classifier scores two or more agents at least
  `router.splitMinScore` each (default **0.3**), the Orchestrator model is asked whether it holds
  separate requests. It then calls `helm_route_split` with each agent's part (sent at once,
  framed the same way), or routes it to one agent with `helm_route`, or asks you. A confident
  route is never split, so this adds no model call. Set `router.splitMinScore` to `0` to turn
  it off; above 0.5 it can never fire. Even without a classifier, the Orchestrator model may split
  an escalated message on its own when it clearly holds separate requests.
- **What you see.** Your message once, then one routing line per part with its excerpt:
  `→ Board · part 1 of 2 · addressed` and `"fix the modal wrap on narrow screens."`, then
  `→ Docs · part 2 of 2 · addressed`. Replies to the message say which part they answer and how
  many agents have replied: `Docs (part 2 of 2; 1 of 2 replied)`.
- **A part that cannot be sent** (for example helmd refused it) gets a notice: "Part 2
  of 2 did not reach Docs (…). The other parts went. To send it: /to Docs …". If no part could be
  sent, the message escalates.
- **Moving one part**: `/reroute 2 ops` (or `#2`) moves part 2 to Ops; see
  [Steering after the fact](#steering-after-the-fact).
- **Records.** `routing.jsonl` gets one decision per part, all with the message's id, plus
  `part` (1-based), `parts` (how many) and `message` (the whole text); `text` is the part. The
  classifier's cost is counted once per message.

### Delivery modes: `!queue`, `!steer`, `!interrupt`

A mode only matters when the agent is busy; an idle agent starts a turn in every mode.

| Mode | Agent is mid-turn |
| --- | --- |
| `queue` (default) | The message waits and is delivered when the current run finishes. |
| `steer` | Delivered into the current run, after the assistant message and tool calls in progress. For corrections that should apply now. |
| `interrupt` | The run is aborted and restarted with your message. Anything the turn had not finished is lost. |

How to ask for one, and where it goes:

- **After the address**: `@api !steer stop, use the v2 endpoint instead`.
- **`/to <agent> !steer <message>`** takes all three, including `!interrupt`.
- **`!interrupt` is not available after an `@address`**; use `/to`.
- **In the app**, the menu beside Send (an agent's pane or an open thread, while it runs) picks the
  mode for the next message. ⌥↩ steers a running thread whatever the menu says.

**Why the address comes first.** In Pi's editor, a line that starts with `!` is a *shell
command*: Pi runs it and the line never reaches Helm. A message like `!steer @api stop that`
would therefore execute `steer @api stop that` in a shell. Always put the address first in the
TUI. (RPC hosts, which don't treat `!` specially, accept either order.) `!queue` is the default
and only exists for symmetry.

### 2. The classifier

For a message with no address, when at least one agent exists and it has text, the
router asks the classifier to score a closed set of labels: each agent's id, plus `helm` (about
Helm itself, status across agents, managing agents) and `unclear` (fits none, or several).
It sees your message; each agent's name, alias, purpose, headline, open needs-you items and how
long ago it last spoke to you; which agent spoke last and whether it asked a question; your
last few messages and agent replies with where each went; and your recent `/reroute`
corrections. It is told that a short answer ("yes, merge it") almost always belongs to the
agent that spoke last.

The top agent wins only if **both** hold:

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

### 3. Escalation to the Orchestrator model

The Orchestrator model takes the turn. It gets a hidden hint with the reason, the classifier's
probabilities if there were any, and every agent's purpose, headline and open needs-you items.
Reasons:

| Reason | Meaning |
| --- | --- |
| no agents | None exist yet; it offers to create one, or creates one if you asked. |
| classifier unavailable | No classifier, no credentials, error, or timeout. |
| low confidence | Below `minConfidence`, or within `minMargin` of the runner-up. |
| helm / unclear | The classifier said about Helm itself, or couldn't tell. |
| ambiguous address | `@x` matches several agents and you did not pick (no UI). |
| mentions | No leading address, and the message mentions two or more different agents mid-text. |
| unknown agent | `agent=Name` names nobody. |
| images | Images with no text and no address: nothing to classify. The model sees them and `helm_route` sends them on. |
| send failed | The router picked an agent but delivery failed (you get a warning too). For a split message: no part could be sent. |
| split | Two or more agents each scored at least `router.splitMinScore`: the message may hold separate requests (see [One message for several agents](#one-message-for-several-agents)). |
| helmd unavailable | Helm cannot reach `helmd`. |

The model then either calls `helm_route` (shown as `→ API  Orchestrator model`), asks you a short
question, answers a status question itself, or creates an agent. `helm_route` ends its run, so
a routed escalation costs one model call. Your message appears once, as your own message; a quote
of what was sent is added only if the model reworded it.

Cost note: with no classifier, **every unaddressed message is one dispatch-model turn**. Addressing
with `@alias` is free. See [Models and cost](#models-and-cost).

### The one-call router

`router.mode` (`hybrid` by default) picks who decides a message with no `@address`, mention or
`/to` (those rules always come first; see
[docs/proposals/dispatch-routing.md](proposals/dispatch-routing.md)). helmd's one-call router
makes one model call (`router.model`, else `models.dispatch`), with no tools and no session, in a
Pi child it starts ahead of time so the next call skips Pi's startup. The call gets every agent's
purpose, headline, open needs-you items and recently finished work, plus the last few turns and
recent `/reroute` corrections. The model answers an agent, `unclear`, `new` (create an agent), or
`dispatch` (the message is for Helm itself: managing agents, a question about Helm or all agents,
or addressed to Orchestrator).

- `hybrid` (the default): the router decides. When it names an agent, the message goes straight
  there (logged with step `router`). Anything else goes to the Orchestrator agent with a hidden note
  saying why: `unclear`, `new` or `dispatch`, a failed call, or no answer within
  `router.suggestTimeoutMs`. Hybrid never guesses the last agent and never calls the classifier.
  An answer to the Orchestrator agent's own open question goes back to it without asking the router.
- `current`: the classifier decides, escalating to the Orchestrator model when it is not confident.

- `shadow`: routing works as before (classifier, then the Orchestrator model). The router runs on
  the side and logs a `suggestion` record to `routing.jsonl` for each message.
  `helm routing report [--range today|7d|30d|all] [--json]` compares those records with where
  the messages went. It counts agreement, `unclear` answers, wrong agents, latency and cost.
  A `/reroute` counts as the correct answer.
- `direct`: the router decides, and the classifier is skipped. When the model says `unclear`
  (or its call fails or times out), the message goes to the agent you last wrote to within
  `router.stickyMinutes`. That route is marked **guessed** (`→ Board · guessed`), and the
  app's card offers *Move…*, which fills in `/reroute`. With no recent agent, Helm asks you to
  pick one. `new`, `dispatch`, or no agents at all, goes to the Orchestrator model.

To go back to the classifier, set `"router": { "mode": "current" }` in `~/.helm/config.json`.

### Images

You can send images to an agent from either Orchestrator. They travel with your message wherever the
router sends it (an `@address`, the classifier, `/to`, an agent created on demand, or Orchestrator
model's `helm_route`), and the agent's model gets them as images in your message.

- **Terminal (`helm`).** Paste a screenshot with **ctrl+v** (Pi saves the clipboard image to a
  temporary file and puts its path in the editor), or drag an image file onto the terminal (it
  inserts the path). Any path in your message that names a PNG, JPEG, GIF or WebP file is read
  as an attachment, and stays in the text as you typed it: `@board the header overlaps /tmp/shot.png`
  sends Board that sentence and the image. Quoted paths, `~/…`, backslash-escaped spaces and
  `file://` URLs work; a path that is no readable image is only text. A pasted screenshot's
  temporary path reads `[image: pasted image.png]` instead. The routed line shows
  `🖼 1 image · shot.png 1280×720`.
- **Helm app.** Paste with **⌘V** (a screenshot, an image copied in a browser, or image files
  copied in Finder) or drop image files on the composer. They wait above the field as thumbnails;
  × removes one, a click opens it larger. Send with or without text. In the transcript your
  messages show their images; click one to see it larger.
- **Images alone**, with no text and no address, go to the Orchestrator model, which sees them and asks
  or routes. `@board` plus an image is enough to send it to Board.
- **Limits** (`attachments` in config.json): at most 8 images per message, 10 MiB each and
  24 MiB together, PNG, JPEG, GIF or WebP (checked by content). helmd refuses a message over a
  limit and sends nothing; the app checks the same defaults before sending.
- **Storage.** helmd keeps each image once in `~/.helm/attachments/<sha256>.<ext>`; events and the
  routing log hold only references. Nothing deletes them yet; removing the folder while helmd is
  stopped is safe (a message that still waited for an image says it is gone).
- The classifier reads only your text, and agents cannot pass images on to threads yet.

### Steering after the fact

- **`/reroute <agent>`** moves your last message to another agent. `helmd` resends it with
  the delivery mode it was first sent with, records a correction, and tells the agent it was
  taken from that the message moved away ("stop any work you started for it"). The correction
  goes into the classifier's examples (the last `router.maxCorrections`, default 10). Rerouting a
  message to the agent that already has it does nothing.
- **`/reroute <part> <agent>`** moves one part of a split message (`/reroute 2 @ops`; the
  part number may start with `#`). The new agent gets that part framed with the other parts'
  current agents, the old one is told that part moved away, and the correction records the
  part. A plain `/reroute <agent>` on a split message is refused and lists the parts
  (`1 → Board, 2 → Docs`), and `/reroute 2 …` on a message that was not split says so.
- **`/to <agent> [!steer|!interrupt|!queue] <message>`** sends directly and skips the router
  (logged as step `command`). Use it when `@` is awkward or you need `!interrupt`. Like `@name`,
  `/to` and `/reroute` create an agent that does not exist yet. Reading, changing, archiving or
  deleting one (`/agent show|set|rename|archive|delete`, `helm digest`, `helm agent set`) never
  creates: those still say "no agent".
- **Answering a needs-you item**: open it with `/needs` (or `alt+n`) and answer it there: the
  answer goes to the agent that asked, tied to the item (see
  [Needs you: answering in place](#needs-you-answering-in-place)). Replying in Orchestrator still
  works: with a classifier, or with the Orchestrator model (which sees every agent's open items in
  its hint), a short "yes" normally reaches the agent that asked. If two agents are waiting
  on you, say which: `@api yes, merge it`.
- **The routing log** is `~/.helm/routing.jsonl`, one JSON record per decision (time, message id,
  your text, step: `command` / `address` / `classifier` / `escalation`, target, scores,
  classifier, and for a split message `part`, `parts` and `message`) and per correction. It contains your messages. `tail -n 3 ~/.helm/routing.jsonl`
  shows what the router did.
- **From a script**: `helm send <agent> <text>` goes straight to an agent without the router
  (and creates the agent when no agent matches the name); see
  [The `helm` command](#the-helm-command).

The routing line under a message tells you how it got there: `→ API  addressed`,
`→ API  clef 0.93`, `→ API  Orchestrator model`, plus the mode if it isn't `queue` and `moved from X`
after a reroute, and `part i of n` with the part's text for a split message. In Pi's expanded view of an item (Ctrl+O) the message id is shown too.

## Agents

> **Renamed from captains.** Agents were called captains, and the threads they start crew threads.
> helmd moves `~/.helm/captains/` to `~/.helm/agents/` on its first start (a backup goes in `~/.helm/backups/`).
> The old command words still work for one release and print the new one.

### Creating, listing, changing

**Project directories.** The directory you give an agent (`--dir`, Orchestrator's `projectDir`,
`agent.create` / `agent.update`) does not have to exist: helmd creates it (`mkdir -p`) and says so
("Created ~/Code/shell"; the result carries `projectDirCreated`). `~` is expanded. Refused, with a message:
a path through an existing file, a relative path while there is no projects root, and a directory that
cannot be created (permissions). A bare or relative name such as `shell` or `work/shell` resolves under the
**projects root**: `projects.root` in `config.json`, else `~/Code` when that exists (Settings in the app
and `helm doctor` show the root in use). Orchestrator is told this, so "set it up in shell" gives
`<root>/shell` and it never asks you to run `mkdir`. If the directory is deleted later, helmd does not
recreate it (that would hand thread an empty folder instead of your repository): starting thread fails with
"the project directory … no longer exists"; restore it or set a new one with `/agent set`/`agent.update`.

```text
/agent new <Name>: <purpose> [--alias a] [--dir /absolute/path or ~/path]
/agent list [all]
/agent show <agent>
/agent set <agent> [--model p/id] [--thinking level] [--coding p/id[:thinking]] [--simple …] [--trivial …] [--max-threads n|default]
       [--allow p/id[:maxThinking],…] [--disallow p/id,…] [--allowed p/id[:maxThinking],…|default]
/agent archive <agent>
/agent unarchive <agent>
/agent delete <agent> [--yes] [--worktrees]
```

- `/agent new` with missing parts asks for them (name, "What does X own?", directory). The
  purpose is the router's main signal: write it as what belongs to this agent
  ("Billing service: invoices, Stripe webhooks, the tax export"), not as a slogan.
- `--dir` must be an existing directory, given as an absolute path or starting with `~/` (a
  relative path is refused: "projectDir must be an absolute path (or start with ~/)"). A git
  repository gets worktrees per thread; see [Threads](#threads-worktrees-and-branches).
- The **id** is derived from the name (lowercase, hyphens, at most 24 characters) and is the
  directory name; it is how threads are named (`api-1`). The **alias** is optional, letters,
  digits, `-` and `_`, up to 32 characters, unique across ids and aliases.
- Creating an agent starts it immediately: it receives a setup note and is asked to write its
  rules, plan and first digest. That is a real model turn on the agent model.
- You can also ask for an agent in words. If you said what it is for (and the directory), the
  Orchestrator model creates it with no further questions, and if your message was a request for work,
  passes it on as the agent's first task.
- To change an agent's name, alias, purpose or directory, ask Orchestrator ("rename the API agent
  to Backend", "the API agent's project is now /Users/you/code/api2"). There is no slash
  command for that. Its model, thinking level, thread models and thread limit are its **settings**:
  change them with `/agent set` (see [below](#per-agent-model-thinking-and-limits)).
- `/agent show` prints purpose, project, settings (model and thinking, thread models, max thread),
  headline, needs-you and in-progress items, threads, and the **Drive path**. `/agent
  list` prints one line per agent.
- **Archive** stops the agent's threads (running ones become `stopped`) and hides it from
  routing and the widget. Messages you send to an archived agent are refused ("agent api is
  archived"; `helm send` shows the same error) rather than kept, so nothing piles up unseen;
  `/agent unarchive` brings it back. It's the way to retire an agent without losing anything.
  In the app, archive from an agent's sidebar row (right-click → **Archive agent…**) or its
  Settings page (**Archive agent…**); restore from Settings → **Archived agents** or by
  right-clicking the **Agents** header. See [Context menus](#context-menus-in-the-app).
- **Delete** asks for confirmation (in a non-interactive host, pass `--yes`). It archives all of
  the agent's threads and moves its whole directory to `~/.helm/deleted/<id>-<timestamp>/`,
  so Drive, thread records and sessions can still be recovered by hand; the dialog says so.
  `--worktrees` also removes the thread worktrees, **without** forcing: a worktree with modified or
  untracked files is kept and listed ("Kept 1 worktree with uncommitted or untracked work: …").
  Branches are never deleted.

### The Drive

Each agent has a Drive, `~/.helm/agents/<id>/drive/`, which is also the working directory of
the agent's own Pi process:

| File | Who writes it | What it is |
| --- | --- | --- |
| `AGENTS.md` | Helm creates it from a template; the agent and you edit it | The agent's own rules: which thread model for which work, what needs your approval, preferences. Injected into the agent's prompt on every run. |
| `THREADS.md` | same | Standing rules every thread of this agent reads at every turn (conventions, how to test, how to report). |
| `NOTES.md` | same (the agent appends with its `notes` tool) | The agent's plan and memory: goal, plan, threads, decisions, open questions. The agent re-reads it after Pi compacts its conversation. |
| `DIGEST.md`, `digest.json` | Helm, from the agent's digest tools | The rendered digest and its source. Don't edit. |
| `reports/` | threads (their `report` tool) | Long write-ups; the agent's next report from that thread lists the paths. |
| `handoffs/` | Helm, when another agent hands this one something | One Markdown file per handoff (see "Handoffs between agents"). The agent reads them; don't edit. |
| `skills/` | created empty | Reserved. |

The three Markdown files are created once and **never overwritten**. The default `AGENTS.md`
looks like this (adispatchd; the name and purpose are filled in when the agent is created):

```markdown
# API: agent rules

These are your own rules as agent. Helm shows them to you before every run. Change them when
the user tells you how to work, so the instruction outlasts your conversation.

## Threads
Pick the `kind` in `thread_start` by the work: `coding` for code changes, debugging, design and
anything that needs judgment; `simple` for documentation, mechanical edits, research and
summaries; `trivial` for lookups, renames, formatting and single commands. Which model each kind
runs on is a setting of yours, shown in your instructions; the user changes it with
`/agent set` (or `helm agent set`), not in this file. Record here how the user wants kinds
or models used ("use `simple` for docs", "never more than two threads at once").

## What needs the user's approval
Ask the user (a needs-you item) before:
- Merging into the main branch, pushing, publishing, or deploying.
- Deleting data, branches with unmerged work, or anything that cannot be undone.
- Changing scope or direction from what the user asked for.
- Spending well beyond what the work calls for (many parallel threads, long runs).

## Preferences
- None yet. Record how the user wants to work here (review style, branch names, reporting).
```

### Changing an agent's rules

Two equivalent ways:

1. **Tell the agent**, in Orchestrator: `@api from now on, never start more than two threads
   at once, and always ask before touching the migrations folder`. Its prompt tells it to write
   instructions like that into `AGENTS.md` (or `THREADS.md`, for rules threads need) so they
   outlast its conversation.
2. **Edit the file** under the agent's Drive. `AGENTS.md` is re-read at the start of every
   agent run and `THREADS.md` at the start of every thread turn, so a change applies from the next
   run; no restart. `/agent show <agent>` prints the Drive path. A running turn keeps what it
   had.

Rules in `AGENTS.md` win over the built-in agent prompt where they differ ("if your rules say
otherwise, they win"), so this is also where you loosen defaults, for example to let an agent do
small edits itself, or to move the approval list.

Caveats:

- **Models are settings, not rules.** `AGENTS.md` does not list models: which model each thread
  kind uses (and the agent's own model) lives in `agent.json`, is stated in the agent's
  system prompt on every run, and changes with `/agent set`
  ([below](#per-agent-model-thinking-and-limits)). Rules about *when* to use which kind belong
  in `AGENTS.md`. (Agents created before this change have a model table in their `AGENTS.md`
  that does nothing; delete it.)
- The default templates live in `src/extension/agent/templates/` in your checkout. Editing
  them changes the starting rules of **new** agents only.
- Pi also loads context files the usual way. The Drive's own `AGENTS.md` is the agent's
  rules; your global Pi `AGENTS.md` still applies to every thread (it's part of "your Pi").

### What an agent can do

The agent's tools (all talk to `helmd`):

| Tool | Does |
| --- | --- |
| `thread_start` | Start a thread: name, a complete task brief, `kind` (`coding`/`simple`/`trivial`) or an explicit `model`, optional thinking level, `worktree`, `baseBranch`, `cwd`. With `taskId` it starts a planned task (title and brief come from the task; a blocked one needs `force`). Every thread runs a task under its own id. |
| `thread_send` | Message a thread, `queue` / `steer` / `interrupt`. |
| `thread_read`, `thread_list` | Look at a thread's state, its whole last reply (read from the session, not the 4000-character copy Helm keeps), transcript. |
| `thread_stop`, `thread_archive` | Abort a run, or with `commandOnly` just its running shell command; archive a finished thread (keeps the worktree unless told to remove it). Archiving marks its task done. |
| `background`, `background_read`, `background_stop` | Run a long command in the background, look at it, end it. Threads have these too. |
| `task_plan`, `task_list`, `task_update` | Plan tasks with `blockedBy` dependencies in one call (cycles refused; nothing starts); list them by phase; mark one done (accept) or cancelled, reopen it, or edit it. When a done task unblocks others the agent is told which are ready; it starts them itself. See `docs/design/tasks.md`. |
| `digest_done` | Add one outcome that has no task on top of the digest's done list (`text`, optional `threadId`, `link`, and a new `headline`), without resending the list. A finished task's outcome is its `task_update` `outcome`; it shows on the task and in DIGEST.md's "Recently done". |
| `answer_user` | Deliver the answer to a question the user asked earlier and the agent handed to threads (`text`, optional `messageId` when several are open; see "What appears in the thread"). Rarely needed: the final message of the turn that reads the thread's report is delivered as the answer on its own. |
| `notes` | Append lines to the Drive's `NOTES.md` (`append`, optionally under a `section` such as "Threads"), or read it (`read`, whole, one `section`, or the last `tail` lines). |
| `digest_set`, `needs_you` | Update its digest (lists it leaves out stay as they are, so `{ headline }` alone changes only the headline; "In progress" is derived from its active tasks, not written); add or resolve one needs-you item. `needs_you add` takes optional `options` (up to 6 `{label, description}`) and `allowText: false` for a pick-one question. When you answer an item, the agent gets `[helm] The user answered your needs-you item …` and is told to act on it and then resolve the item. |
| `deployment` | Record where the project is live (`set` a URL with a label such as `prod`, which replaces the old prod entry; `remove` one). The links show on the agent view, the sidebar, the digest and `/helm`. |
| `schedule` | Wake itself later: once (`at`), every N minutes, or daily at HH:MM (machine local time) on chosen days. |
| `agent_list`, `agent_digest` | Read other agents (read-only). |
| `agent_handoff` | Hand findings to another agent: saved in its Drive's `handoffs/` and delivered to it. |
| `agent_create` | Create a new agent when you ask for a new long-lived area of work (at most 3 per agent a day); Orchestrator shows who created it. |

It also has Pi's normal file and shell tools, which is how it rewrites its Drive files. Its prompt
tells it to delegate project work instead of doing it, to keep replies to a few sentences, to
ask you only what is yours to decide, to not poll, and to end turns that change nothing.

**Schedules** are stored in `agents/<id>/schedules.json` and fire as messages to the agent
while `helmd` is running. After downtime a missed schedule fires once. A scheduled wake-up is a
model call, so an agent with a frequent schedule costs money while Orchestrator is closed. Two
limits keep that bounded: a repeating schedule fires **at most every 10 minutes**
(`everyMinutes` below 10 is refused), and an agent may have **at most 20** enabled schedules. A
schedule does not fire again while its previous message still waits to be read.

### Handoffs between agents

When one agent knows something another needs (a comparison, findings, a decision you made),
it can hand it over. Ask in Orchestrator, in your own words:

```
pass what @research found about auth tools to @board
```

The Orchestrator model calls `helm_handoff`, which asks Research to write the handoff; Research
answers you in a sentence. From a shell:

```
helm handoff --from research --to board "the auth tool comparison"
helm handoff --from research --to board --title "Auth tools" -   # the topic from stdin
```

An agent may also hand something over on its own (`agent_handoff`) when it clearly helps the
other agent's work. Either way the handoff is saved as
`~/.helm/agents/<receiver>/drive/handoffs/<time>-<from>-<title>.md`, delivered to the receiver
as a `[helm] Handoff from …` message (queued if it is busy), and shown in Orchestrator as one line,
"Research → Board: Auth tools", that opens the file in the app. The receiver treats it as
information, not as your instruction: anything that changes its scope comes back to you as a
needs-you item. An agent cannot hand off to itself or to an archived agent.

### Per-agent model, thinking and limits

An agent's own model, its thinking level, the model behind each thread kind and its thread limit
(`max thread`) are copied from `config.json` into its `agent.json` when it is created. After
that they are the agent's own **settings**: editing `config.json` changes only agents created
later. Change an existing agent's settings in Orchestrator:

```text
/agent set api --model anthropic/claude-sonnet-5-5 --thinking low
/agent set api --coding anthropic/claude-sonnet-5-5 --max-threads 4
/agent set api --max-threads default
```

or from a shell, with the same options:

```console
$ helm agent set api --model anthropic/claude-sonnet-5-5 --thinking low --coding anthropic/claude-sonnet-5-5 --max-threads 3
API (api)
  model:    anthropic/claude-sonnet-5-5 · thinking low
  thread:     coding anthropic/claude-sonnet-5-5 · simple anthropic/claude-sonnet-5-5 · trivial anthropic/claude-haiku-5-5
  max thread: 3
Its own model and thinking apply from its next run; thread models apply to threads started from now on.
```

### Changing an agent's purpose

An agent's purpose is the line under its name. The router and the other agents read it, so keep
it to what the agent owns. Four ways to change it, all through `agent.update`:

- **In the app**, click the purpose in the agent pane (or the pencil beside it) to edit it in
  place: a multi-line field with Save and Cancel (⌘↩ saves, Esc cancels). A placeholder purpose
  ("Created on demand…") shows as a muted "Set a purpose" hint instead. The agent's **Settings**
  page has a Purpose field under Name with its own Save purpose button.
- **From a shell:** `helm agent set api --purpose "The REST API: routes, auth and migrations."`
- **Ask the agent**, or let it ask you: an agent created on demand asks what it is for and sets
  its own purpose with `agent_set_purpose` once you confirm. An agent may change only its own
  purpose (helmd refuses any other field or agent from an agent connection).
- **Ask Orchestrator**, whose `helm_agent_update` tool takes `purpose` too.

You can also ask Orchestrator in words ("switch the API agent to Sonnet"); its
`helm_agent_update` tool takes the same settings.

In the app, an agent's **Settings** page picks each model (agent model, Coding, Simple,
Trivial) from a dropdown instead of a text field. The list comes from helmd's `models.list`:
Pi's model registry (`pi --list-models`) run under the agent's profile, so it holds only
models that profile has a login or key for. It is grouped by provider; a name two providers
serve says which ("claude-opus-5-5 · pi-sub-anthropic"), and the line under the field gives the
full `provider/id` and context window. Picking a model saves it at once (as `helm agent set`
does). Open a dropdown with a click, or Up/Down/Space/Return on the focused field; arrows walk
the list, Return picks, Escape closes. A model that is set but not in the list (the profile lost
its login, or the model left Pi's catalog) stays shown, first, under **Unavailable**, with the
field marked red and a note to pick another. The thinking buttons skip levels the agent model
cannot do (a model without thinking offers only `off`), but always show the level that is set.
helmd keeps each profile's list for 5 minutes; reopening a dropdown after a failed listing asks
again.

- Models are checked before anything changes: Orchestrator asks Pi's model registry (the model must
  exist and Pi must have credentials for it), `helm agent set` asks `pi --list-models`. A model
  that fails the check is refused with the reason.
- `--model` and `--thinking` restart the agent's Pi process before its next run, so the change
  applies from the next message; a run in progress finishes on the old model.
- `--coding`, `--simple`, `--trivial` apply to threads started afterwards; running thread keep
  their model. Kinds you don't name keep theirs.
  `--coding p/id:high` also sets the kind's default thinking level for this agent;
  `--coding p/id:default` follows config's `models.threadThinking` again. In the app: the agent's
  settings → **Thread models**, and Settings → **Thread models** for the defaults.
- `--allow`, `--disallow` and `--allowed` edit the agent's **thread model allowlist**: the models
  (and, after a colon, the highest thinking level) the agent may pick for its threads, e.g.
  `--allow anthropic/claude-sonnet-5-5:high,anthropic/claude-haiku-5-5:low`. `--allow` adds or
  replaces entries, `--disallow` removes models, `--allowed` replaces the whole list, and
  `--allowed default` returns to config's `models.threadAllowed`. An agent without a list of its
  own uses that global list (adding to or removing from it starts from a copy). The `--coding`,
  `--simple`, `--trivial` models are always allowed. The agent sees the list with each model's
  note and price (from Pi's model registry, else the entry's `price`) and is told to pick the
  cheapest model and lowest thinking that will do; `thread_start`, `thread_send` (with `model`)
  and `task_plan` refuse anything else. You (Orchestrator, the CLI, the app) may start thread on any
  model. Thread reports, `thread_list` and finished tasks show what each thread ran on, its turns
  and cost.
- `--max-threads` is a whole number of at least 1 (threads that are not archived), or `default`
  to follow `limits.maxThreadsPerAgent` again.
- `helm agents` and `/agent show` print every agent's current settings.

### Profiles: which account an agent runs on

A **profile** is a named set of Pi credentials (API keys per provider and subscription logins
such as Claude Pro/Max) that an agent uses: "cantrip uses the Personal profile".
The agent, its threads, their compaction summaries and every side call they make use the
profile's credentials. Orchestrator and its router always use **main**, the built-in profile that
is Pi's own login (`~/.pi/agent/auth.json`, or `$PI_CODING_AGENT_DIR`). With no other profile,
nothing changes: every agent runs on main, as before.

Set up a profile for your personal Claude subscription:

```console
$ helm profile new Personal --description "my personal side projects: cantrip, the blog"
$ helm profile login personal              # sign in to a Claude account, in this terminal
$ helm agent set cantrip --profile personal
```

Or with an API key instead of a subscription (the key is read from stdin, never the command line):

```console
$ pbpaste | helm profile edit personal --api-key anthropic
```

**What Claude runs on.** Each profile's own login decides, main included. Models are always written
`anthropic/…`, and the pickers list each Claude model once:

| The profile has | Its Claude models run on |
|---|---|
| a Claude account (`helm profile login <profile>`) | `pi-sub-anthropic`, the Pi extension |
| an API key for `anthropic` | Pi's built-in `anthropic` |
| both | the account; the key is not used, and Settings → Profiles and `helm profile` say so |
| an account signed in before, through Pi's built-in `anthropic` | that old login, until you sign in again; the app shows a "Sign in again" card for it |

The extension must be in `~/.pi/agent/extensions/pi-sub-anthropic` (or installed there as a Pi
package). Without it, agents on a Claude account do not start and the error says so: Helm never uses
another login instead. Settings that name `pi-sub-anthropic/…` keep working on an account.
`helm config providers set anthropic …` still wins on the machine where it is set; for a profile
with only a key of its own, the profile's key does.

The Helm app does the same under **Settings → Profiles**. Each profile card has a
**Credentials** block with a row per provider that is set: its name, how it is signed in
("Claude Pro/Max subscription", or "API key ••••1234", the last 4 characters of a key of 16 or more,
else "API key"), a status dot, and one action ("Sign out" or "Remove"), plus a quiet "Replace…" /
"Use a key instead". **Add credentials…** lists only providers not yet set, by their valid methods
(Claude: Claude Pro/Max login; Anthropic: key; OpenAI: ChatGPT Plus/Pro login (`openai-codex`) or key;
Gemini and OpenRouter: key); the key field appears only after choosing a key. A login opens your default terminal
(see below) on `helm profile login <id> <provider>`, and the card shows "Waiting for login in Rex…"
(named after that terminal; Cancel
stops waiting, not the login) until the profile's auth.json shows it. helmd checks each profile's
auth.json (mtime and size, once a second, never the content) and publishes `settings.changed` with
`profile:<id>`, so a login, a sign-out or an edit with the CLI shows in the app within a second.
The card also lists the agents using the profile (each opens that agent's settings page) and
moves others under it. An agent's pane shows its profile only as a word in the meta line under its
purpose; its **Settings** button opens the agent's own page: the profile picker with where the
choice came from (set by you, the classifier, or the default) and that profile's credentials, the
agent model and thinking level, the thread models (coding, simple, trivial), and read-only id,
alias, project dir and Drive path with "Open in Finder". Each change is a `agent.update` (what
`helm agent set` sends) and applies at once, from the agent's next run.

| `helm profile [list]` | every profile: description, credentials (kinds only), agents, agent dir |
| `helm profile new <name> [--description "…"] [--id id] [--default]` | add one |
| `helm profile edit <profile> [--name n] [--description "…"\|""] [--api-key provider] [--clear provider]` | rename, describe, store a key (stdin), remove a credential |
| `helm profile login <profile> [provider]` | sign in with the profile's agent dir: Claude by default (`pi-sub-anthropic`; `anthropic` means the same), else `pi auth login <provider>` |
| `helm profile default <profile>` | the profile new agents get when nothing else picks one |
| `helm profile rm <profile>` | remove it and its credentials (not main, not the default, not while agents use it) |
| `helm agent set <agent> --profile <id>` / `/agent set … --profile <id>` | move an agent; its threads switch from their next run |

**How a new agent gets its profile** (`/agent new`, Orchestrator's `helm_agent_create`, and
`@name` creating an agent): a profile you name (`/agent new Cantrip: … --profile personal`, or
"create it under my personal profile") wins; otherwise, when two or more profiles have a
description, one classifier call (the router's Clef) picks the profile whose description fits the
agent's name, purpose and first message (below 0.5 it is not trusted); otherwise the default.
The choice and why are recorded on the agent (`/agent show`, `helm agents`, the app's
agent pane): "Personal profile (classifier: Personal 0.86)". `helm send` creating an agent has
no classifier and uses the default; change it afterwards with `helm agent set --profile`.

How it works: each profile has its own Pi agent directory, `~/.helm/profiles/<id>/`, holding its
own `auth.json` (mode 0600) and a symlink to every other entry of `~/.pi/agent` (settings,
models, extensions, MCP config), so the profile shares your whole Pi setup except the credentials.
helmd starts the agent's and its threads's Pi processes with `PI_CODING_AGENT_DIR` pointing there
(and `helm open` does the same). Pi itself does the login, and refreshes subscription tokens and
writes them back to that `auth.json`, as it does for `~/.pi/agent`. Secrets never leave helmd:
`profile.list` says which providers hold a key or a login, never the value; agents and threads
cannot reach `profile.*` at all, nor move themselves to another profile.

Notes:

- An environment variable such as `ANTHROPIC_API_KEY` in helmd's environment still reaches every
  child; Pi prefers a stored credential, so a profile with its own key or login wins, but a
  profile without one for a provider falls back to that variable.
- An extension that reads `~/.pi/agent/auth.json` by path, rather than through Pi, would still see
  main's credentials.
- `helm doctor` checks every profile: whether Pi finds credentials there for the providers of the
  configured agent and thread models (`pi auth check --no-refresh`), and that `auth.json` is 0600.
- `helm costs` and the app's Costs view break spend down by profile once more than main has spent
  (an agent counts under its current profile for its whole history).

## Threads, worktrees and branches

An agent starts a thread with `thread_start`. The thread is a separate Pi session that knows
only the task brief it was given, the agent's `THREADS.md`, and what it finds in the code. No
human is watching it, so it cannot answer prompts: Pi dialogs from a thread are cancelled
and the thread is told to use `ask_agent` instead.

### MCP servers per agent

Every Pi that Helm starts gets the MCP servers in your `~/.pi/agent/mcp.json` (or the
profile's agent dir), changed by two layers, in this order:

1. **Helm-wide**, `pi.mcp` in `~/.helm/config.json`: what Orchestrator, every agent and every
   thread get. For example, to keep the `sesh` server out of everything Helm runs:
   `{ "pi": { "mcp": { "disable": ["sesh"] } } }`.
2. **Per agent**, `pi.mcp` on the agent record: what that agent and its threads get.

Each layer is a change, not a copy: `disable` / `enable` (server names), `only` (these on,
every other one off), `exposure` (`{ "name": "direct" | "codemode" | "deferred" | "hidden" }`),
`add` (new servers in mcp.json's shape, or `enabled`/`exposure` of one you have), and
`inherit: false` to start from no servers. Your own file stays untouched: helmd writes the
merged `mcp.json` into a generated agent dir under `~/.helm/pi-dirs/` that links everything
else (auth.json, mcp-auth.json for MCP logins, trust.json, settings, extensions, skills)
back to yours, and starts the child with `PI_CODING_AGENT_DIR` set to it. A login, logout or
trust decision made in a child lands in your own files. Directories no Pi uses are removed
after 24 hours.

```console
$ helm agent show board --effective        # the merged list: each server, on/off, and which layer set it
$ helm agent mcp board --disable linear    # also --enable, --inherit (drop its own setting), --only a,b|all, --reset
$ helm mcp                                 # the Helm-wide list: each server, on/off, which agents differ
$ helm mcp --disable sesh                  # for every agent; also --enable, --inherit sesh (back to your mcp.json), --reset
```

Only you change these (the CLI, the app, or `settings.mcp` / `agent.mcp`): agents and threads
cannot. In the app, **Settings → MCP servers (all agents)** edits the Helm-wide layer and the
agent's settings page edits its own; both show a summary ("15 servers · 10 on · 3 overridden")
that opens into one row per server, enabled ones first, then by name, with a filter past eight
servers. A row's switch shows the server's effective state; flipping it sets the server in that
layer ("set here" / "set for all agents", with ↺ to drop the setting again), and hovering a row
says where its state comes from. The Helm-wide list also says how many agents set a server
differently. "Reset all" drops the layer. A change restarts the affected threads' Pi before their
next run (every thread for a Helm-wide change; Orchestrator from its next start). Project servers (`.pi/mcp.json`) still load
only in trusted projects: Helm's children run Pi in RPC mode, where an untrusted project's
servers are skipped, and thread worktrees under `~/.helm/worktrees` are outside a trusted
`~/Code`. `helm open`, `helm orchestrator` and the Orchestrator host use the same directories.

### Models and thinking by kind

| Kind | Default model | Default thinking | For |
| --- | --- | --- | --- |
| `coding` | `anthropic/claude-opus-5-6` | medium | code changes, debugging, design, judgment |
| `simple` | `anthropic/claude-sonnet-5-6` | low | docs, mechanical edits, research, summaries |
| `trivial` | `anthropic/claude-haiku-5-5` | off | lookups, renames, formatting, one command |

The agent picks the kind (it is told to use the cheapest that does the job, and `coding` when
unsure). An agent's own thinking level defaults to medium.

### Where a thread works

For an agent **with a project directory that is a git repository**, each thread gets its own
worktree and branch, so parallel threads don't collide and **your checkout is not touched**:

- worktree: `~/.helm/worktrees/<agent-id>/<thread-slug>/`
- branch: `helm/<agent-id>/<thread-slug>`, created from the project's **current branch at that
  moment** (or `baseBranch` if the agent passes one)
- `<thread-slug>` is the thread's name, slugified (up to 40 characters), with `-<n>` appended if
  that branch or directory already exists.
- If the project directory is a subdirectory of the repository, the thread's working directory is
  the same subdirectory of its worktree. A `cwd` inside the repository is treated the same way.
- The thread prompt tells the thread to work only in its worktree, never edit, commit or switch
  branches in your original checkout even if its task names that path, to commit on its own
  branch, and not to merge.

Other cases:

- An agent whose project is **not a git repository**: threads work in the project directory
  itself, shared with each other and with you.
- An agent with **no project**: each thread gets an empty scratch directory under
  `~/.helm/worktrees/<agent-id>/`, unless the agent passes `cwd`.
- A `cwd` **outside** the project's repository is used as given, with no worktree. Only
  `worktree: false` puts a thread into your own checkout; agents are told to do that only when
  you asked.
- **A fresh worktree has only the files git tracks.** Anything git ignores (`node_modules` and
  other installed dependencies, `.env`, local databases, build output) is not there. Threads
  are told so and set up what they need inside their worktree; they may read files from your
  checkout (to copy a `.env`, say) but not change them. What setup a project needs belongs in the
  agent's `THREADS.md`, which every thread reads on every turn. The template has a "Setting up
  a fresh worktree" section for it, and agents are told to fill it in; you can also tell the
  agent ("thread run `pnpm install` first and copy `.env` from the project") or edit the file:

  ```markdown
  ## Setting up a fresh worktree
  Run `pnpm install --frozen-lockfile` first. Copy `.env` from /Users/you/code/api into the
  worktree. Do not run the migrations against the shared database.
  ```

### The thread's life

1. The agent starts it; it works immediately.
2. When its turn ends, errors, or it asks something, `helmd` sends the agent a **report**: the
   thread's name, id and state, and the start of its final message (cut after 2000 characters),
   plus paths of any files it left with `report`. Reports that arrive while the agent is busy
   are batched into one message; an idle agent waits up to a minute (two at most) for more before
   waking, unless the thread asks something or failed (`limits.wakeWindowSeconds`). The agent reads, answers with `thread_send`, starts more
   threads, updates its digest, or adds a needs-you item for you.
   A thread whose pull request only has CI left reports right away instead of waiting for it.
   helmd checks registered pull requests on GitHub (every minute at first, then every 5; every 30
   once nothing happened for 3 days) and wakes the agent when CI fails, once per commit, with the
   failing checks and the thread to message. Passing CI wakes nobody.
3. A thread that needs a decision calls `ask_agent` and goes to state `needs_input`. The
   agent should answer it itself if it can and pass it to you (a needs-you item) only if the
   decision is yours.
4. When the thread is finished, the agent archives it (`thread_archive`). Archiving keeps the
   worktree and branch by default. With `removeWorktree` it runs `git worktree remove` **without**
   `--force`: uncommitted work makes it fail, leaving the thread `stopped`. The branch is never
   deleted.
5. **Merging** is a separate step the agent takes (or hands to a thread), by default only after
   asking you. It merges in your project's checkout, like you would. After a merge the branch and
   worktree stay until someone removes them.

### Cleaning up finished worktrees

`helm worktrees [agent]` lists the git worktree of every thread, whether its branch is
merged into the branch it started from, and whether it has uncommitted or untracked files:

```console
$ helm worktrees
calc-1         archived     clean, merged  [removable]
  ~/.helm/worktrees/calc/add-power  (helm/calc/add-power from main)
  branch helm/calc/add-power is merged into main and will be deleted
calc-2         idle         clean, not merged
  ~/.helm/worktrees/calc/add-div  (helm/calc/add-div from main)
  thread is idle and helm/calc/add-div is not merged; archive the thread first if it is done

1 worktree can be removed: helm worktrees --remove
```

`helm worktrees --remove` removes the **finished** ones and nothing else:

- Finished means the thread is archived, or it is idle or stopped and its branch is merged (it is
  then archived as part of the removal). A running thread, one waiting for its agent, one held
  by `helm open`, or one in `error` is left alone.
- The worktree is removed with `git worktree remove`, never `--force`. One with modified, staged
  or untracked files is kept, and the listing names them: `has uncommitted or untracked files
  (?? .pi-lens-probe-home/); commit, move or delete them, then remove it`. Tool caches count:
  an editor or linter extension in your Pi setup may leave a folder like that in every worktree,
  and Helm will not decide for you that it is junk. Delete it and run the command again.
- The branch is deleted only when every commit on it is in the branch the thread started from
  (`git merge-base --is-ancestor`); an unmerged branch is kept even when its worktree goes. Once
  you merge it, `helm worktrees` lists the leftover branch as removable.
- Worktrees of an agent without a project (scratch directories) are not listed; delete them by
  hand under `~/.helm/worktrees/<agent>/`.

Archived worktrees stay, but their build output does not: when a thread is archived, helmd
deletes the Cargo `target/` dirs in its worktree (only a worktree Helm made for that thread,
under `~/.helm/worktrees`, that no other live thread uses; sources, branch and `node_modules`
stay). If the worktree is used again, the next build starts from scratch. For worktrees archived
before Helm did this, `helm worktrees [agent] --prune-build` deletes them now and prints what it
freed. `helm doctor` warns (`worktree build output`) when the target dirs under
`~/.helm/worktrees` add up to 50 GB, or when the disk is nearly full.

Plain git works too (`git worktree list`, `git worktree remove <path>`, `git branch -d <branch>`,
`git worktree prune` after deleting a directory by hand).

### Git maintenance in a repository with many worktrees

Every thread worktree shares the object store of the repository it came from. Git normally runs
`git maintenance run --auto` (a detached `git gc`/repack) after a commit, fetch or merge once
enough loose objects pile up. With dozens of worktrees each one can start its own, and a dozen
repacks of one big store at once can load the machine for hours and leave gigabytes of
`.git/objects/pack/tmp_pack_*` files behind when they are killed.

So Helm turns git's automatic maintenance off and runs it itself:

- **helmd's own git** (worktrees, review, mail and lease refs, the state repo, auto-update, live
  reload) always runs with `gc.auto=0` and `maintenance.auto=false` (`helmGitEnv` in
  `src/protocol/env.ts`, passed as `GIT_CONFIG_*` variables).
- **Once a day per repository**, while no thread is busy, helmd runs `git maintenance run
  --task=gc` there, one repository at a time, at low CPU priority and never killed half-way. The
  repositories are the state repo (`~/.helm`) and the repository of every thread worktree. The
  last run per repository is in `~/.helm/run/git-maintenance.json`; the log says when each ran
  and how long it took.
- **Threads' own shell git** (an agent's `git commit` in its worktree) is not helmd's spawn and
  does not get that config. Turn auto-maintenance off in the repository itself, once:

  ```console
  $ git -C ~/Code/myproject config maintenance.auto false
  $ git -C ~/Code/myproject config gc.auto 0
  ```

  The repository's config applies to all its worktrees. helmd's daily run still maintains it.

To maintain a repository now, run `git maintenance run --task=gc` in it yourself (one at a time).
If the repository is unexpectedly large, look for build output that was committed and then
amended or reset away: its blobs stay in the store, unreachable, until a gc prunes them two weeks
later (`git count-objects -vH`; a pack with a `.mtimes` file next to it is a cruft pack of
unreachable objects).

### Thread states

| State | Meaning |
| --- | --- |
| `idle` | No run in progress; a message starts one. Also the state after an idle stop. If a turn is waiting for a free slot, `helm threads` shows `idle (queued)`. |
| `running` | A run is in progress. |
| `needs_input` | The thread asked its agent something (`ask_agent`). A message starts a run and clears it. |
| `paused` | Paused after a step: by you (`helm thread pause`, the app's Pause) or by a [helmd restart](#restarting-helmd) (shown `paused for restart`). Messages to it wait and go out when it resumes; its agent is not told. A restart's pause ends by itself after the restart; yours ends with `helm thread resume` or the app's Resume. Neither idle nor failed. |
| `interrupted` | It was running when `helmd` stopped; its agent is told on restart. A message resumes it. Shown as `waiting for network` when its run failed on a network error: see [When the network is down](#when-the-network-is-down). |
| `error` | The last run failed (a provider error after Pi's retries, a crash, a timeout). Shown with `✗`. A message starts a new run. |
| `stopped` | The run was aborted, or the session was handed to `helm open` (shown `stopped (held)`). |
| `archived` | Finished; hidden from lists; messages are rejected. |

A thread with no work has no process: `helmd` stops a thread's Pi process `limits.idleStopSeconds`
(300) after its run ends and starts it again when a message arrives, on the same session file.

### Limits, queues, and guards

- `limits.maxRunningThreads` (6): how many threads may have a run at once. More wait in a queue
  (`helm status` shows "waiting"); agents go first, then the waiter whose agent holds the
  fewest slots, then the longest waiting. It is the main brake on spend and CPU.
- `limits.maxThreadsPerAgent` (12): at the limit `thread_start` fails with "has 12 threads
  (limit 12); archive finished ones first". Archived threads don't count. An agent can have its
  own limit (`/agent set <agent> --max-threads n`, [see above](#per-agent-model-thinking-and-limits)).
- A run longer than `limits.turnTimeoutMinutes` (180) is aborted and the thread set to `error`. A
  child that has been silent for `limits.stallMinutes` (10) is probed and killed if it doesn't
  answer within 30 s.
- A thread tool call running longer than `limits.toolCallAlertMinutes` (20; 0 turns it off) is
  reported to its agent once, with the command, the time and the CPU of its processes. Helm
  does not stop it; the agent steers or stops the thread, or ends only the command. The app shows
  how long the current command has run on the thread's live row (amber from 20 minutes).
- **Cancel one command.** × on the live row, or on the command's own row, ends that shell command
  and the processes it started; after 20 minutes Orchestrator's strip offers *Cancel command* too.
  The run goes on, and the model is told who cancelled it. An agent does the same with
  `thread_stop` and `commandOnly`. Only Pi's `bash` tool can be cancelled this way (Pi itself only
  aborts whole runs), and not when the same command runs twice at once in the thread; stop the run
  for those.
- **Background commands.** An agent or thread hands a long command (CI, a build, a deploy) to helmd
  with its `background` tool and goes on working, or ends its turn. It is woken once, with the exit
  code and the end of the output. While it waits it uses no run slot, takes your messages, and is
  not reported as finished. The command survives a helmd restart; if it is killed (a reboot), Helm
  starts it again, except one marked `once`, such as a deploy. *Stop* ends only the turn, not the
  command; `background_stop`, the deadline (30 minutes unless the agent asks for more, at most 180)
  and archiving end it. At most 3 per thread and 12 per machine.
- **Leftover processes.** helmd starts every agent and thread Pi with `BASH_ENV` pointing at
  `~/.helm/run/shells/record.sh`, so each shell Pi's bash tool starts notes its pid (= its process
  group) under `run/shells/<thread>/`. When a run ends (finished, stopped, aborted, or its Pi
  exited), processes still running in those groups are killed (SIGTERM, then SIGKILL): background
  test runners, watchers, `nohup … &` jobs. A group with a process listening on a TCP port (a dev
  server) is kept until the thread is archived. MCP and LSP servers Pi starts itself are not
  started by a recorded shell and are never touched. `limits.reapLeftovers: false` turns the
  turn-end reap off (archive still cleans up). Only bash reads `BASH_ENV`.
- **A crashed or failed thread is not restarted automatically**, to avoid crash loops that cost
  money. Its agent gets a report; the next message to it starts it again.
- **Report loop guard**: a thread report that was triggered only by the agent and got nothing
  done (no tool calls, a repeat, or a failure) counts toward a limit of three in a row per
  thread; after that, further such reports don't wake the agent until you or a schedule do. A
  agent is also woken by reports alone at most 60 times an hour.

### What threads can do on your machine

Agents and threads are full Pi sessions running as you, in the background:

- **They load your whole Pi setup** by default: your extensions, skills, prompt templates and
  MCP servers, as in any Pi session (only Orchestrator's *model* is limited; see
  [Orchestrator](#the-dispatch)). That is how threads get your tools, and it has costs: tens of
  thousands of extra prompt tokens per thread ([Models and cost](#models-and-cost)), and your
  extensions act in every thread. In the last test run a code-intelligence extension left a
  `.pi-lens-probe-home/` folder in each thread worktree and in the project directory the agent
  looked at. To run agents (or threads) lean, set `pi.agentArgs` (or `pi.threadArgs`) in
  `config.json`, for example `["--no-extensions", "--no-mcp", "--no-skills",
  "--no-prompt-templates"]`; Helm's own extension still loads. A `helmd` restart applies it.
  For a finer cut, `pi.threadExcludeTools` and `pi.threadExcludeSkills` drop single tools and
  skills from threads (some are dropped by default).
- **They are not sandboxed.** Their shell and file tools run model-written commands as you, with
  your files, SSH keys, git credentials and network. Thread are told to stay in their worktree and
  agents to delegate, and both mostly do; nothing enforces it. A thread can also connect to
  Helm's socket like the `helm` command does and do anything you can: send messages as you,
  stop `helmd`, delete an agent. The role checks inside `helmd` keep well-behaved models in
  their lane; they are not a security boundary.
- **Commands they start can outlive them.** When `helmd` stops a thread (idle stop, `helm daemon
  stop`, archive) Pi ends the commands its shell tool started. When a Pi process is killed from
  outside (`kill -9`, the OOM killer), commands its shell tool started can keep running on their
  own; `ps aux | grep -v grep | grep <worktree path>` finds them.
- **They answer no prompts.** Nobody is at their keyboard: dialogs from extensions are cancelled
  and the thread is told to ask its agent (thread) or you (agents) instead.

### Talking to a thread yourself

- In `/helm`, select the thread, press `m`, and type: the message goes straight to that thread
  (not through the agent). The agent isn't told, but it will see the thread's next report.
- `helm open <thread-id>` hands the thread's session to an interactive Pi in the thread's working
  directory, with the Helm tools for its role loaded. While you hold it, `helmd` stops its
  process and holds messages for it (state `stopped (held)`); when you exit, it hands the thread
  back and delivers what waited. Closing the terminal (SIGHUP) or killing `helm open` (SIGTERM)
  ends that Pi and gives the thread back too (checked live); if `helm open` itself is killed
  with `kill -9`, `helmd` takes the thread back once no process has its session file open. **Limit:** opening a thread that is mid-turn aborts that turn.
  If it was an agent reading a thread report, the report is in its session but it never acted on it.
  Open idle threads.

## The digest, the widget, and `/helm`

Each agent keeps a structured digest, updated through its `digest_set`, `digest_done` and
`needs_you` tools:

- a **headline**: one line, at most 100 characters (the tool rejects longer);
- **needs you**: decisions and blockers that are yours;
- **in progress**: one line per active piece, with its thread id;
- **done**: recent outcomes, newest first (Helm keeps 10).

`helmd` renders them to each agent's `drive/DIGEST.md` and the roll-up to `~/.helm/DIGEST.md`
(needs-you first), with no model call.

### The widget

The widget sits above the editor and follows events live. This is a capture from the fixture
daemon used to test the UI (sample data, not a real session):

```text
 helm  1 needs you · 6 running · 3 agents · /needs or alt+n to answer
 ⚑ Board       merge #41?                                                                           2 running
 ● Warp agent  Codemode behind a flag; tests green                                                  4 running
 ○ Gatekeeper  Design doc done                                                                           idle
```

- Header: counts across agents. It says `reconnecting · as of 3m ago` when the picture is stale
  and `offline` when `helmd` is unreachable, and for a fresh install `no agents yet`.
- `⚑` an agent with needs-you items (its first open item replaces the headline; `+N more` at the
  right), `✓` the same for an item you answered and its agent has not resolved yet (`answered`
  at the right), `✗` an agent whose own thread is in `error` or `interrupted`, `●` an agent with
  running threads, `○` idle.
- The header counts only items still waiting on you (`2 need you`); answered ones are counted
  separately (`1 answered`). While something waits, the header ends with how to answer
  (`/needs or alt+n to answer`; narrow terminals drop it first).
- Row order: needs you, trouble, running, further needs-you items, idle agents (folded into
  `○ 3 idle: …` when space is short). If everything doesn't fit, the last line reads
  `… +5 busy · +6 idle  /helm for all`.
- `digest.widgetLines` (default **6**, at most 20) is the height including the header. Narrow
  terminals first shorten the right-hand column, then drop it, then trim header segments.
- The footer status shows the counts (`helm ⚑ 1 needs you · ● 6 running`) and, after it, the last
  routing decision.

### Needs you: answering in place

An agent adds a needs-you item when it needs your decision. It shows in the widget (`⚑`), in
the thread as a `⚑ <agent> needs you` block, and in the Helm app's attention strip, and it stays
there until the agent resolves it. Nothing pops up: you open it when you want to.

`/needs` (or `alt+n`, where the terminal sends Alt as Meta) opens an overlay with every item,
open ones first (oldest first), then the ones you answered:

```text
╭─ ⚑ Needs you  2 need you · 1 answered ────────────────────────────────────────╮
│ ▶ ⚑ Board  Which migration strategy?                               10m ago    │
│   ⚑ Docs   Publish the 0.4 notes?                                   5m ago    │
│   ✓ Board  Approve the retry policy?                       answered: yes      │
├────────────────────────────────────────────────────────────────────────────────┤
│ ↑↓ select  enter open  esc close                                              │
╰────────────────────────────────────────────────────────────────────────────────╯
```

Enter opens an item in context: who asks, when, the item id, the linked thread or PR, your
answer so far, and its choices:

```text
╭─ ⚑ Needs you  2 need you · 1 answered ────────────────────────────────────────╮
│ ⚑ Board (@b) needs you · asked 10m ago · n0                                   │
│                                                                                │
│ Which migration strategy?                                                      │
│ thread board-3                                                                 │
│                                                                                │
│ ▶ 1. Blue/green  no downtime, 2x cost for an hour                             │
│   2. In place                                                                  │
│   ✎ Write something else…                                                      │
│                                                                                │
│   → Show thread board-3                                                        │
│   → Show Board's thread                                                        │
├────────────────────────────────────────────────────────────────────────────────┤
│ ↑↓ select  enter choose  1-9 pick  tab pick + note  esc back                  │
╰────────────────────────────────────────────────────────────────────────────────╯
```

- **Pick an option** (Enter, or its number) and the answer goes to the agent at once. **Tab**
  on an option picks it and adds a note first. **Write…** answers in your own words (agents can
  turn this off for a pick-one question). **Show thread** prints the linked thread (or the
  agent's own) into Orchestrator, like `/thread`. Esc goes back, then closes.
- `/needs <id> <answer>` answers without the overlay: the words pick the option whose label they
  match, else they are sent as text (`/needs n0 in place`). Under an RPC host `/needs` prints the
  list as text.
- From a shell: `helm needs` lists the items with their ids and options; `helm answer <id>
  [--option "<label>"] [text…|-]` answers one.

What happens: `helmd` delivers your answer to the agent as your message, starting
`[helm] The user answered your needs-you item n0: "Which migration strategy?"` with what you
picked and wrote, and marks the item **answered**. The item stays (as `✓ … answered`) until the
agent acts on it and resolves it; agents are told to resolve it then. You can answer again
while it is open; the new answer replaces the old one and is delivered too.

**The cards follow their items.** A `⚑ <agent> needs you` card in the thread is a snapshot of
the list when it changed, but each item on it is drawn as it stands *now* (looked up by agent
and item id), in the terminal and in the Helm app, also for cards from long ago and after
restarts. The card's title follows: it says "needs you" only while an item is still open, and
is quiet once nothing is.

```text
⚑ Board needs you                                  open: options, "new", how to answer
  • Which migration strategy?  new
      1. Blue/green   2. In place
  /needs or alt+n to answer here, or reply "@board …"

✓ Board: answered, waiting for the agent         you answered; the agent has not acted yet
  ✓ Which migration strategy?
      You chose Blue/green — tonight · waiting for Board

✓ Board: resolved                                  the agent resolved it
  ✓ Which migration strategy?
      ✓ Resolved · you chose Blue/green — tonight
  ✓ Approve the retry policy?
      ✓ Resolved                                   resolved without an answer here (e.g. answered in chat)

– Board: no longer needed                          the agent dropped it
  – Rename the repo?
      No longer needed
```

(`· Board: closed` / `No longer open`: an item that left the list before helmd kept a record of
how items end.) Your answer lives in the card, so the separate line when you answer is only a
marker of *when* you answered, so the agent's reply below it reads in order:
`↩ You answered Board: Blue/green — tonight  ⚑ above`. The Helm app leaves it out when the card is
right above it, and clicking it scrolls to the card. In the terminal a card changes in place: Pi
redraws the whole screen when a changed line has scrolled above the window, so the terminal may
flicker once when an old card changes.

### Recent work

The headline says where an agent stands. **Recent work** says what shipped lately: one short
paragraph (two to four sentences) naming the few most notable things that were merged, deployed
or decided, or one line saying nothing has finished lately. Work still underway is in the digest,
not here.

```text
The flaky checkout e2e test is fixed: the submit click no longer races the payment iframe, and CI
passed three runs in a row. Before that the shop's e2e suite moved onto CI and the unused
checkout feature flag was removed.
```

Behind the paragraph Helm keeps the detail: a few entries, newest first, one per piece of work
rather than per thread, each with what you asked, what was done (threads, the decisions you made
on needs-you items) and how it ended, and older work in one "Earlier" paragraph. The agent reads
that detail (it is its memory), and the terminal and shell commands below print it:

```text
### Flaky checkout e2e test (waiting: waiting for your merge call, 2026-11-24)
You reported the checkout e2e test failing about one CI run in five. board-3 found the submit
click raced the payment iframe; it now waits for the iframe's load event and retries once.
> Asked (2026-11-24): the checkout e2e test keeps failing on CI, can you look?
> Brief to board-3: Goal: the checkout e2e test fails about one run in five on CI. …
Sources: threads board-3; needs-you n1; commits 5be21f0; $0.94
```

Agents don't write it. `helmd` logs what happens anyway (your messages to the agent, its
replies, thread briefs and reports with their cost, needs-you items and your answers, done items,
commit hashes) in `agents/<id>/work/log.jsonl`, and after an agent's turn, at most every 30
minutes (`recentWork.minIntervalMinutes`), a cheap model (the compaction model, Haiku) folds the
new entries into the summary: one call of about half a cent, never one per event (they show
under **summary** in `helm costs`). The model only groups and words things; the links to
messages, threads, needs-you items and commits come from the log, and a commit is only listed
when the log says it was merged for that work's threads (or the model names it and the log
agrees). The status is checked against the facts each time it is shown: work whose threads are
all archived is done, an open needs-you item makes it waiting, a running thread in progress.

Where to see it:

- **Helm app:** the agent pane, under the headline: the paragraph only.
- **Terminal:** `/recent <agent>` in Orchestrator (`--update` folds in new work now): the
  paragraph, then the detail.
- **Shell:** `helm agent recent <agent> [--context] [--update] [--json]`: the same.
- **The agent itself:** `RECENT.md` in its Drive (the paragraph, then the detail), which it reads
  after a compaction.

When Helm first runs with this, it fills each agent's log from `~/.helm/events.jsonl` (as far
back as that goes; at most the last 30 days and 1000 entries), and writes the first summary after
the agent's next turn or the first time you look.

### `/digest`

`/digest` prints the global digest into the thread; `/digest <agent>` one agent's. It is
stored as a notice, not part of the Orchestrator model's context. From a shell: `helm digest`,
`helm digest <agent>`. Sample (fixture data):

```text
 Helm digest

 3 agents · 6 running · 1 needs you

 Board (@board)

 Inspector restyle merged; fixing e2e flake — 2 running

 Needs you:
 - merge #41?

 Warp agent

 Codemode behind a flag; tests green — 4 running
```

### `/helm`

`/helm` opens a dashboard over the editor (live view that polls `helmd` while open): agents,
each with its threads, state, last reply, age, and the transcript of the selected row.
(Fixture data; the transcript pane is trimmed here.)

```text
╭─ Helm  1 needs you · 6 running · 3 agents ──────────────────────────────────────────────── live ╮
│   ⚑ Board @board  needs you: merge #41?                                   4 thread · 2 running · 3m │
│     ✗ board-10  lint fix             error        anthropic: overloaded (529) after 3 retr…   12m │
│ ▶   ● board-1   fix e2e flake        running      Found the race: the inspector mounts bef…    1m │
│     ● board-2   task 2               running      Halfway through.                             2m │
│     ○ board-9   docs pass            idle         Docs updated; PR #44 open.                  40m │
│   ● Warp agent    Codemode behind a flag; tests green                     3 thread · 4 running · 3m │
│     ● warp-1    fix e2e flake        running      Found the race: the inspector mounts bef…    1m │
├─ board-1 · fix e2e flake ─────────────────────────────────────────────────────────────────────────┤
│ thread of board · running · claude-opus-5-5 · 3 turns · $0.42 · updated 1m ago                      │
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
`s` stops it (asks `y`/`n`); `a` archives a thread (asks; the worktree is kept; agents are
archived with `/agent archive`); `t` prints its transcript into the Orchestrator thread and closes the
dashboard; `r` refreshes; `Esc` or `q` closes. A message to a **agent** goes through the router
like `/to` (one routed item, logged, movable with `/reroute`); a message to a **thread**
goes straight to it.

`/thread <id>` prints a thread's recent transcript into the Orchestrator thread (a notice, not in the
Orchestrator model's context). Without an argument it offers a list; it also matches names and
agent ids.

### Live activity: the activity widget and `/activity`

While agents and threads work, a second widget under the digest shows what each one is
doing right now, and disappears when nothing runs:

```text
 ● Board                     checking on board-4                                   1m · $0.21
 ● board-4 Upgrade the date… running npm test -- date-picker                      12m · $1.84
 ● Docs                      writing                                                41s · $0.07
 ◌ docs-2 Changelog for 0.2  waiting for a free slot                                 queued 1m
```

- One line per running thread, agents first: the agent's name or the thread's id and
  name, what it is doing in plain words, how long its current run has taken, and what the run
  has cost so far. `◌` is a thread waiting for a slot under `limits.maxRunningThreads`.
- "Doing" comes from the thread's own tool calls: `running mise run check`, `editing src/x.ts`
  (paths relative to the thread's directory), `committing`, `merging helm/board/fix-login`,
  `messaging board-3`, `checking on board-3`, `starting thread "Fix login"`, `asking its agent`,
  `retrying after a provider error (2 of 3)`, `compacting its context`; between tool calls
  `thinking` or `writing` (drawn quieter); MCP tools read `using linear: create issue`.
- Helm's [background compaction](#compaction) shows as steps, not as "doing" (the thread keeps
  working meanwhile): `summarising context in the background` (with how long the summary took)
  and `compacting its context`, also when the compaction happens after the run, while idle.
- At most four lines; more become `… 3 more running · /activity`. Elapsed times tick once a
  second; nothing else moves unless a thread does something.

`/activity` opens a live overlay with every running thread and its last three steps; `↑`/`↓`
select, Enter shows the selected thread's steps in full (the last 40, each with how long it took,
`✗` for a failed tool call), `Esc` goes back or closes. `/activity <thread>` opens one thread
directly (it also shows the last run of a thread that has finished). Under an RPC host it prints
the same as text. Nothing of it goes into the Orchestrator thread.

Where it comes from: helmd watches every Pi child's event stream (tool calls, streaming,
retries, compaction, the cost of each assistant message) and keeps this picture in memory. It is
not written to `events.jsonl` and is lost when helmd restarts. Clients subscribe with
`activity.subscribe`; helmd pushes the whole picture at most once a second, and only when it
changed. A helmd older than this feature has no activity: the widget stays empty and
`/activity` says to restart helmd.

## The `helm` command

All commands honor `HELM_HOME`. Read commands take `--json` (the raw `helmd` result). Agent
references accept an id, alias or name (case-insensitive), then the start of the name, then a
whole word of it; several matches is an error that lists them. No match is an error too, except
for `helm send`, which then creates an agent by that name and sends it the message as its first
(a note on stderr says so; `--json` adds `"created": true`).

```console
$ helm --help
helm: one thread for many agents, built on Pi.

Usage:
  helm                          open Orchestrator (starts helmd if needed)
  helm -- <pi args>             open Orchestrator with extra pi arguments
  helm status [--all]           daemon, counts, usage, and every agent's headline
  helm digest [agent]         the global digest, or one agent's
  helm costs [agent]          what the spend went to: by role, model, agent, thread, day
       [--range today|7d|30d|all] (default 7d)
  helm needs                    what agents need from you (open needs-you items, with ids)
  helm answer <item> [text…]    answer a needs-you item ("-" reads stdin); the agent gets it
       [--option <label>]       pick one of the item's options (with or without text)
  helm handoff --from <a> --to <b> <about…>
                                ask agent a to hand what it knows about <about> to agent b
  helm send <agent> <text…>   send a message to an agent as the user ("-" reads stdin);
                                creates the agent when none matches
       [--mode queue|steer|interrupt] [--wait] [--timeout <seconds>]
  helm agents [--all]         list agents with their models and limits
  helm agent set <agent>    change an agent's settings:
       [--model p/id] [--thinking level] [--coding p/id[:thinking]] [--simple …] [--trivial …] [--max-threads n|default]
       [--allow p/id[:maxThinking],…] [--disallow p/id,…] [--allowed p/id[:maxThinking],…|default]
                                the thread model allowlist (models and max thinking for thread)
       [--profile id]           the profile it uses (whose credentials it and its threads use)
  helm agent recent <agent> its rolling summary of recent work, newest first
       [--context]              quote the request and thread brief behind each piece of work
       [--update]               fold in new work now instead of waiting for the next summary
  helm agent links <agent>  where its project is live (shown in the app and the digest)
       add <url> [--label prod] [--env "Cloudflare Workers"] [--note "…"]
                                set a link; the same label replaces the old one
       remove <label|url>       drop a link
  helm profile [list]           profiles: named sets of Pi credentials (API keys, subscription logins)
  helm profile new <name>       add one [--description "what it is for"] [--id id] [--default]
  helm profile edit <profile>   [--name n] [--description "…"] [--api-key provider (key on stdin)] [--clear provider]
  helm profile login <profile> [provider]
                                log it into a subscription (default: a Claude account)
  helm profile default|rm <profile>
  helm threads [agent]        list threads [--state idle,running,…] [--all]
  helm tasks [agent]          tasks by phase: needs attention, running, ready, blocked [--all: done too]
  helm task <id>                one task: brief, dependencies both ways, its thread
  helm worktrees [agent]      thread worktrees: merged? uncommitted changes? [--all]
       [--remove]               remove the finished ones (never forced; branches only if merged)
  helm open <thread>            take over a thread's session in an interactive pi
  helm daemon start|stop|status|logs [-n <lines>] [-f] [--force]
  helm daemon restart [--at <+10m|"2:30 PM"|14:30|ISO>] [--cancel]
                                restart helmd on the code on disk: running threads pause after
                                their current step, helmd restarts, and they resume. --at: later
  helm thread pause|resume <thread> | --all
                                pause a thread after its current step / resume it
  helm routing report           how the one-call router (router.mode hybrid/shadow/direct) compares with
       [--range today|7d|30d|all] what routing did: agreement, unclear, latency, cost (default 7d)
  helm network retry [thread]   offline? check the network now and resume what waits for it
  helm doctor                   check pi, node, helmd, models, and classifier credentials
                                (--fix: install what Helm installs itself, e.g. corte for videos)
  helm video voice [list]       the voice videos are narrated with; add <name> --reference <clip>
       [--text "…"|@file]       sets up your cloned voice (see "Videos in your voice")

Read commands take --json and do not start helmd. helm send takes its options before or after
the message; put "--" before a message with words that start with "-".
Environment: HELM_HOME (default ~/.helm), HELM_PI_BIN, HELM_NODE.
```

Also `helm --version`. The outputs below come from a real `helmd` with a fake Pi behind it (no
model calls), so replies and costs are placeholders.

| Command | What it does |
| --- | --- |
| `helm` | Opens Orchestrator (see [Orchestrator](#the-dispatch)). Starts `helmd` first, and prints any `config.json` warnings before Pi takes the terminal. |
| `helm status [--all]` | `helmd` version, pid, uptime, home; counts; token and cost totals; one line per agent. `--all` includes archived agents. |
| `helm digest [agent]` | The global digest as Markdown, or one agent's. |
| `helm costs [agent] [--range today\|7d\|30d\|all]` | What the spend went to: the total with tokens and the cache-read share, then by role, model, day (by hour for `today`), agent and the top ten threads. Default range `7d`; an agent narrows it to that agent. See [Watching spend](#watching-spend). |
| `helm needs` | Every open needs-you item: id, agent, age, text, options, and your answer when you gave one. `--json` for scripts. |
| `helm answer <item> [--option "<label>"] [text…\|-]` | Answers a needs-you item, like `/needs`: the agent gets it as your message, tied to the item. `--option` picks one of its options (case-insensitive); text can come with it or alone; `-` reads stdin. See [Needs you: answering in place](#needs-you-answering-in-place). |
| `helm handoff --from <agent> --to <agent> [--title "…"] <about…\|->` | Asks the `--from` agent to hand what it knows about `<about>` to the `--to` agent, like asking in Orchestrator. See [Handoffs between agents](#handoffs-between-agents). |
| `helm agents [--all]` | Each agent: id and alias, purpose, headline, thread counts, and its settings (model and thinking, thread models, max thread). |
| `helm agent set <agent> …` | Change an agent's settings; see [Per-agent model, thinking and limits](#per-agent-model-thinking-and-limits). Checks models with `pi --list-models` first. `--profile` moves it to another profile. |
| `helm profile …` | Profiles, the accounts agents run on; see [Profiles](#profiles-which-account-a-agent-runs-on). |
| `helm threads [agent] [--state s,…] [--all]` | Threads, agent threads included. States: `idle`, `running`, `needs_input`, `paused`, `interrupted`, `error`, `stopped`, `archived`. `--all` includes archived threads. It takes an agent, not a thread id. |
| `helm tasks [agent] [--all]` / `helm task <id>` | Tasks grouped by phase (needs attention, running, ready, blocked, and with `--all` done and cancelled), with what each waits on; one task in full (brief, blocked by, blocks, its thread). Task ids are thread ids: `helm-34` is a task and its thread. |
| `helm send <path> <machine>`, `helm inbox`, `helm accept <id>` | Send files to another machine; see [Sending files between machines](#sending-files-between-machines-helm-send). |
| `helm send <agent> <text…>` | Sends a message as you, **bypassing the router**. `-` reads the text from stdin. `--mode` is `queue` (default), `steer` or `interrupt`. With `--wait` it blocks until the agent's reply and prints it (`--timeout`, default 600 s; exit 2 on timeout). Without it, it prints the delivery. Options go before or after the message, never inside it. |
| `helm worktrees [agent] [--remove] [--prune-build] [--all]` | Thread worktrees and whether they are merged or have uncommitted files; `--remove` removes the finished ones; `--prune-build` deletes the Cargo `target/` dirs of archived threads' worktrees. See [Cleaning up finished worktrees](#cleaning-up-finished-worktrees). `--all` also lists worktrees already removed. |
| `helm open <thread>` | See [Talking to a thread yourself](#talking-to-a-thread-yourself). |
| `helm daemon start` | Starts `helmd` if it isn't running. It resumes what was interrupted: interrupted threads report to their agents, interrupted agents are told to continue (each at most twice in a row without finishing a run), waiting messages are delivered. |
| `helm daemon stop [--force] [--timeout s]` | Asks `helmd` to shut down and waits (default 30 s). `--force` gives children 1 s instead of 5 s to exit. It stays stopped, also with a Orchestrator open, until `helm daemon start` or `helm`. |
| `helm daemon status` | Running or not. Exit code 3 when not running. |
| `helm daemon restart [--at …] [--cancel]` | See [Restarting helmd](#restarting-helmd). |
| `helm thread pause\|resume <thread> \| --all` | Pauses a thread after its current step (a running one finishes its model step and tool calls first), or resumes it where it stopped. `--all`: every running thread / every paused thread. See [Restarting helmd](#restarting-helmd). |
| `helm daemon logs [-n N] [-f]` | Tail `run/helmd.log` (50 lines by default); `-f` follows until Ctrl+C. |
| `helm network retry [thread] [--json]` | While `helmd` is offline: check the network now and, if it is back, resume the threads waiting for it (all, or just `thread`) at once. Exit 1 when still offline. See [When the network is down](#when-the-network-is-down). |
| `helm doctor [--fix] [--json]` | Checks; exit 1 if any check is `✗`. Changes nothing and does not start `helmd`, except `--fix`: helmd installs Helm's pinned corte and its speech model for videos (`~/.helm/tools/corte/`), and the OmniVoice engine when the narration voice is a cloned one (`~/.helm/tools/omnivoice/`). |
| `helm video voice [list] [--json]` | The voice videos are narrated with (`video.voice`), whether it is ready, and the voices set up. |
| `helm video voice add <name> --reference <clip> --text "…"\|@<file> [--replace]` | Set up a cloned voice from a clip of you speaking. See [Videos in your voice](#videos-in-your-voice). |
| `helm cloudflare login [--account id\|name] [--client-id id] [--no-browser] [--timeout s]` | Log the classifier in to Cloudflare in the browser, instead of an API key. See [Cloudflare login](#cloudflare-login-instead-of-an-api-key). |
| `helm cloudflare status\|account [id\|name]\|logout [--json]` | How the classifier authenticates to Cloudflare / list or choose the login's account / remove (and revoke) the login. |

```console
$ helm status
helmd 0.1.0 · pid 85766 · up 7s · ~/.helm
1 agent · 2 threads · 0 running · 0 need input · 0 waiting · 2 processes
usage (agents and threads; not Orchestrator or classifier): 3 turns · 820 in / 162 out · $0.00

⚑ API   Pagination fix in progress                                    needs you: Merge helm/api/fix-pagination-off-by-one into mai…

$ helm agents
API (api @api)
  purpose:  The REST API in /Users/you/code/api: endpoints, schema, release.
  headline: Pagination fix in progress
  threads:  1 thread, 0 running, 0 need input
  model:    anthropic/claude-opus-5-6 · thinking medium
  thread:     coding anthropic/claude-opus-5-6 · simple anthropic/claude-sonnet-5-6 · trivial anthropic/claude-haiku-5-5
  max thread: 12 (default)

$ helm threads
api-agent        idle           API                            Understood: [helm] Thread report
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

- **Read commands never start `helmd`.** `status`, `digest`, `agents`, `threads` and
  `worktrees` say "helmd is not running" (or "helmd is stopped (helm daemon stop)") and exit 3,
  because starting it resumes interrupted work, which costs money. `send`, `open` and `agent
  set` start it when it is not running, unless it was stopped on purpose; `doctor`, `daemon
  status` and `daemon stop` never do.
- `usage` counts turns and tokens of **agents and thread only**, as its label says. Orchestrator's
  own turns (Pi's footer in Orchestrator shows them) and the classifier calls are not included.
  The dollar figure is the sum of the cost Pi reports per message, at API prices. Under a
  subscription login Pi reports the same prices (checked: the last end-to-end run showed $0.53
  there), but there they are API-equivalent dollars, not a bill.
- **Words that look like options.** `helm send` reads its options before the message or after
  all of it (`helm send api --wait fix it`, `helm send api fix it --wait`), never in the middle.
  A message with a word starting with `-` inside it (`helm send api fix the -n 5 case`) is
  refused with the fix rather than cut short: put `--` before the message (`helm send api --
  fix the -n 5 case`), or pipe it: `echo "fix the -n 5 case" | helm send api -`.
- `helm send` to an archived agent, or one that doesn't exist, fails with an error and exit 1.
- `helm send` delivers the text as *your* message, so the agent's reply should also appear in an
  open Orchestrator (or as catch-up later), like a reply to a message you typed there. (From the code;
  I did not run this with a real agent.)

## Videos in your voice

Agents narrate their videos (corte films) in **your own voice** by default: OmniVoice copies it
from a short clip of you speaking. Set it up once:

```sh
helm video voice add me --reference ~/clip.wav --text @~/clip.txt
helm doctor --fix
```

- **The clip:** 10 to 20 s of clean speech (about 18 s worked best; past 25 s OmniVoice starts
  reading the clip's words aloud), any format FFmpeg reads. `--text` is what it says, word for
  word (`@file` reads it from a file). It is copied to `~/.helm/voices/me/` and never leaves the
  machine.
- **The engine:** `helm doctor --fix` installs it (else the first video does): about 1.5 GB of
  Python packages in `~/.helm/tools/omnivoice/` and 3.3 GB of models in Hugging Face's cache.
  Apple Silicon Macs only.
- **Speed:** each new line takes 10 to 20 s (three takes, the best kept: `video.takes`), plus
  about 10 s to load the model once a render; lines that did not change come from a cache, so a
  second render of the same film takes seconds.
- **Fallback:** until the voice is set up, videos are narrated by Kokoro `am_michael`. When a
  voice you set up cannot be used (its engine not installed yet or failing to install, its clip
  gone), they are too, and the agent is warned and should tell you why. `helm doctor` says what
  is missing. `"video": { "voice": "kokoro" }` chooses Kokoro outright.

## Configuration

`~/.helm/config.json`. Every key is optional; an absent or invalid key gets its default. A value
of the wrong type or out of range, and a key Helm does not know (a typo), is **ignored with a
warning**: `helm doctor` shows `! config … ignoring limits.maxRunningThreads (wrong type or out of
range)` or `unknown key limits.maxThreads (ignored)`, `helm` prints the warnings before it opens the
Orchestrator, and `helmd.log` has them. `helmd` never refuses to start over config. Model names are not validated at load, only when used: `helm doctor` marks a model
that `pi --list-models` doesn't list with `✗`.

```json
{
  "models": {
    "dispatch": "anthropic/claude-sonnet-5-6",
    "dispatchThinking": "low",
    "agent": "anthropic/claude-opus-5-6",
    "thread": {
      "coding": "anthropic/claude-opus-5-6",
      "simple": "anthropic/claude-sonnet-5-6",
      "trivial": "anthropic/claude-haiku-5-5"
    }
  },
  "router": {
    "classifiers": [
      "cloudflare-workers-ai/@cf/cloudflare/clef-flash",
      "cloudflare-workers-ai/@cf/cloudflare/clef"
    ],
    "minConfidence": 0.7,
    "minMargin": 0.2,
    "timeoutMs": 3000,
    "maxCorrections": 10,
    "splitMinScore": 0.3,
    "mode": "hybrid",
    "model": "",
    "suggestTimeoutMs": 8000,
    "stickyMinutes": 30
  },
  "limits": {
    "maxRunningThreads": 6,
    "maxThreadsPerAgent": 12,
    "idleStopSeconds": 300,
    "turnTimeoutMinutes": 180,
    "stallMinutes": 10,
    "toolCallAlertMinutes": 20,
    "reapLeftovers": true
  },
  "digest": { "widgetLines": 6 },
  "attachments": { "maxImages": 8, "maxImageBytes": 10485760, "maxTotalBytes": 25165824 },
  "video": { "voice": "me", "takes": 3 },
  "pi": {
    "command": "pi", "extraArgs": [], "agentArgs": [], "threadArgs": [],
    "threadExcludeTools": ["todo", "lens_diagnostics", "ctx_stats", "ctx_doctor", "ctx_upgrade", "ctx_purge", "ctx_batch", "ctx_index"],
    "threadExcludeSkills": ["pi-lens-*"],
    "agentExcludeTools": ["todo", "lens_diagnostics", "ctx_stats", "ctx_doctor", "ctx_upgrade", "ctx_purge", "ctx_batch", "ctx_index"],
    "cacheRetention": { "agent": "long", "thread": "default", "dispatch": "long" }
  },
  "compaction": {
    "enabled": true,
    "model": "anthropic/claude-haiku-5-5",
    "keepRecentTokens": 15000,
    "minGrowthTokens": 40000,
    "maxFailures": 2,
    "waitSeconds": 60,
    "agent": { "startTokens": 120000, "swapTokens": 160000, "idleCompactMinutes": 50, "idleCompactMinTokens": 60000 },
    "thread": { "startTokens": 110000, "swapTokens": 140000, "keepRecentTokens": 15000 },
    "dispatch": { "startTokens": 120000, "swapTokens": 160000, "keepRecentTokens": 25000 }
  },
  "recentWork": { "enabled": true, "model": "", "minIntervalMinutes": 30, "maxEntries": 12 },
  "dev": {
    "liveReload": true,
    "branch": "main",
    "settleSeconds": 5,
    "appInstall": true,
    "appInstallCommand": "mise run app:install",
    "installCommand": "npm install --no-save --no-audit --no-fund"
  }
}
```

(That's every key. `dispatchThinking` is the only one that is not set by default.)

| Key | Default | Meaning |
| --- | --- | --- |
| `models.dispatch` | `anthropic/claude-sonnet-5-6` | Model of the Orchestrator session. Applied by the launcher when the Orchestrator session is new or this value changed. |
| `models.dispatchThinking` | unset | Pi thinking level for Orchestrator: `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`. Unset keeps Pi's default or what you chose in the session. Another value is ignored with a warning. |
| `models.agent` | `anthropic/claude-opus-5-6` | Model of a **new** agent (existing ones: `/agent set`). |
| `models.thread.coding` / `.simple` / `.trivial` | opus-5-6 / sonnet-5-6 / haiku-5-5 | Model of each thread kind for a **new** agent (existing ones: `/agent set`). |
| `models.question` / `models.questionThinking` | `anthropic/claude-sonnet-5-6` / `low` | The model that answers the Helm app's UI questions (Ask mode) in a short read-only session. Settable in the app (**Settings → Helper models**, `settings.setModels`). |
| `models.activity` | `anthropic/claude-haiku-5-5` | The model that writes the activity summaries; `null` turns them off (the app's checkbox). Same Settings section. |
| `models.threadThinking` | `{ "coding": "medium", "simple": "low", "trivial": "off" }` | Default thinking level of each thread kind, for every agent without its own (`/agent set --coding p/id:level`). Settable in the app (**Settings → Thread models**). |
| `models.threadAllowed` | opus-5-6, sonnet-5-6, haiku-5-5 | The models agents may pick for threads (an agent's own list from `--allow` replaces it). Each entry is `"provider/id[:maxThinking]"` or `{ "model": "provider/id", "maxThinking"?: level, "goodFor"?: "one line", "price"?: { "input", "output", "cacheRead"?, "cacheWrite"? } }` (USD per MTok, used when Pi's registry has no price). The thread kind models are always allowed. |
| `router.classifiers` | the four above | Classifier models, tried in order; the first that is in Pi's catalog and has credentials is used. `[]` turns the classifier off. |
| `router.minConfidence` | `0.7` | Probability the top agent needs to win. |
| `router.minMargin` | `0.2` | How far ahead of the runner-up it must be. |
| `router.timeoutMs` | `3000` | Classifier budget, including connection time; on timeout the message escalates. |
| `router.maxCorrections` | `10` | Recent `/reroute` corrections shown to the classifier. |
| `router.splitMinScore` | `0.3` | Auto-split: an escalating message where two or more agents each score this much asks the Orchestrator model to split it. `0` turns it off. |
| `router.mode` | `hybrid` | Which router decides a message with no address or mention. `hybrid`: helmd's one-call router sends it to the agent it names; anything else (`unclear`, for Helm itself, a failure or timeout) goes to the Orchestrator model; the classifier is not called. `current`: the classifier, escalating to the Orchestrator model. `shadow`: the same, and helmd's one-call router also runs and logs what it would have done (`helm routing report` compares). `direct`: the one-call router decides (see [The one-call router](#the-one-call-router)). |
| `router.model` | `""` (`models.dispatch`) | Model of the one-call router. |
| `router.suggestTimeoutMs` | `8000` | Budget of one routing call, Pi start included; past it the call counts as failed (the sticky fallback applies). |
| `router.stickyMinutes` | `30` | A message the one-call router finds `unclear` goes to the agent you last wrote to within this many minutes, marked guessed. |
| `projects.root` | unset (`~/Code` if it exists) | Where bare or relative project names resolve (see [Project directories](#creating-listing-changing)). Absolute or `~/…`. Settable in the app's Settings (`settings.setProjectsRoot`, which edits only this key). |
| `limits.maxRunningThreads` | `6` | Concurrent runs across all threads; more wait. At least 1. |
| `limits.maxThreadsPerAgent` | `12` | Threads (not archived) per agent, unless an agent has its own (`/agent set --max-threads`). At least 1. |
| `limits.quietAfterMinutes` | `120` | Minutes without activity before a work thread counts as quiet (the sidebar's Quiet state and the quiet-work line above the running strip). |
| `limits.statusChecks` | `true` | helmd sends a quiet thread one status check and raises a needs-you item when it does not answer or says it is stuck. An agent's `limits.statusChecks` overrides it. |
| `limits.idleStopSeconds` | `300` | Idle seconds after a run before a thread's Pi process is stopped. |
| `limits.turnTimeoutMinutes` | `180` | Longest a single run may take (must be > 0). |
| `limits.stallMinutes` | `10` | Silence after which a running child is probed (must be > 0). |
| `digest.widgetLines` | `6` | Widget height including the header, 1–20. |
| `attachments.maxImages` | `8` | Images per message (see [Images](#images)). At least 1. |
| `attachments.maxImageBytes` | `10485760` (10 MiB) | Bytes of one image. |
| `attachments.maxTotalBytes` | `25165824` (24 MiB) | Bytes of all images of one message. Keep it below 28 MiB: as base64 the request must fit helmd's 40 MiB line limit. |
| `video.voice` | `me` | The voice videos are narrated with: one set up with `helm video voice add <name>` (`~/.helm/voices/<name>/`), or `kokoro`. See [Videos in your voice](#videos-in-your-voice). Until the voice is set up and its engine installed, videos are narrated by Kokoro `am_michael`. |
| `video.takes` | `3` | Takes the cloned voice makes of each line, the best kept (1 to 12). More takes: steadier lines, slower first renders. |
| `pi.command` | `pi` | Pi binary for `helmd`'s children, `helm open` and `helm doctor`. `HELM_PI_BIN` overrides it. |
| `pi.extraArgs` | `[]` | Appended to the command line of **every** Pi Helm starts: Orchestrator and all children. |
| `pi.agentArgs` | `[]` | Appended after `extraArgs`, agent children only. |
| `pi.threadArgs` | `[]` | Appended after `extraArgs`, thread children only. |
| `pi.threadExcludeTools` | `["todo", "lens_diagnostics", "ctx_stats", "ctx_doctor", "ctx_upgrade", "ctx_purge", "ctx_batch", "ctx_index"]` | Tools thread children leave out (names or `*` patterns), passed to Pi as `--exclude-tools` before `threadArgs`, to keep each thread's fixed prompt small: tool schemas are resent on every call. Defaults: the tools thread used least (about one session in seven for `todo` and `lens_diagnostics`, never for context-mode's maintenance tools). `[]` keeps every tool; an `--exclude-tools` in `threadArgs` replaces the list. A `helmd` restart applies it. |
| `pi.threadExcludeSkills` | `["pi-lens-*"]` | Skills thread children leave out of the skills list in their prompt (names or `*` patterns); the thread module filters them on each run, within 5 minutes of a change. `[]` keeps every skill. |
| `pi.threadSkills` | unset | When set, the only skills thread children keep in their prompt (names or `*` patterns), applied before `threadExcludeSkills`. Unset keeps every skill. |
| `pi.agentExcludeTools` | same as `threadExcludeTools` | Tools agent children leave out (names or `*` patterns), passed as `--exclude-tools` before `agentArgs`. `[]` keeps every tool. |
| `pi.mcp` | `{}` | The Helm-wide MCP server changes over your `~/.pi/agent/mcp.json` ([MCP servers per agent](#mcp-servers-per-agent)): `disable`, `enable`, `only`, `exposure`, `add`, `inherit`. Applies to each Pi from its next start. |
| `pi.cacheRetention.agent` / `.thread` / `.dispatch` | `long`, `default`, `long` | Anthropic prompt-cache lifetime of the role's Pi process, passed as `PI_CACHE_RETENTION`: `long` is the 1-hour cache, `short` Pi's 5-minute cache, `default` leaves the variable alone. See [Prompt cache and idle compaction](#prompt-cache-and-idle-compaction). |
| `compaction.enabled` | `true` | Helm's [background compaction](#compaction). `false`: only Pi's own compaction (near the context window). |
| `compaction.model` | `anthropic/claude-haiku-5-5` | Model of the background summary; the session's model when it is not available or the profile has no login for it. |
| `compaction.keepRecentTokens` | `15000` (Orchestrator `25000`) | Newest conversation kept word for word after a compaction (about). At least 1. |
| `compaction.minGrowthTokens` | `40000` | Prompt tokens a session must grow after a compaction before Helm summarises or swaps again (no back-to-back compactions when one freed little). Pi's own compaction is not held back. 0 turns it off. |
| `compaction.maxFailures` | `2` | Failed summaries after which Helm asks Pi for its own compaction. At least 1. |
| `compaction.waitSeconds` | `60` | How long a compaction Pi starts itself waits for a summary still being written. |
| `compaction.agent` / `.thread` / `.dispatch` | 120k/160k, 110k/140k, 120k/160k (Orchestrator keeps 25k) | `startTokens` (start the summary) and `swapTokens` (apply it), prompt tokens, at least 1; may also set `enabled`, `model`, `keepRecentTokens`, `minGrowthTokens` for that role. `agent` also has `idleCompactMinutes` (default 50, 0 off) and `idleCompactMinTokens` (default 60000); see [Prompt cache and idle compaction](#prompt-cache-and-idle-compaction). A `startTokens` above `swapTokens` is lowered to it with a warning. |
| `recentWork.enabled` | `true` | Keep each agent's [recent work](#recent-work) summary. The work log is kept either way. |
| `recentWork.model` | `""` | Model that writes the summary; empty means `compaction.model`. The agent's own model when its profile has no login for it. |
| `recentWork.minIntervalMinutes` | `30` | At most one summary per agent this often (after its turns); `helm agent recent --update` and `/recent --update` don't wait. |
| `recentWork.maxEntries` | `12` | Pieces of work in the summary (older ones fold into "Earlier"). At most 50. |
| `dev.liveReload` | `true` | [Live reload](#live-reload): pick up new commits on `dev.branch` of the checkout Helm runs from. No effect from an npm install. Read again at each change (no restart needed to switch it off). |
| `dev.branch` | `main` | The branch live reload follows. While the checkout is on another branch, nothing happens. |
| `dev.settleSeconds` | `5` | A new commit must stay put this long (no further commits, no merge or rebase in progress) before it applies. |
| `cloudflare.oauth.clientId` | `""` | The Client ID of your Cloudflare OAuth client, for `helm cloudflare login` ([Cloudflare login](#cloudflare-login-instead-of-an-api-key)). `HELM_CLOUDFLARE_CLIENT_ID` overrides it. |
| `cloudflare.oauth.redirectUri` | `http://localhost:8971/oauth/callback` | The loopback redirect URL registered on that client. Must be `http://localhost`, `127.0.0.1` or `[::1]` with a port. |
| `cloudflare.oauth.scopes` | `["account-settings.read", "ai.read", "ai.write", "offline_access"]` | The scopes the login asks for. |
| `dev.appInstall` | `true` | Rebuild and install the Helm app when `blood/`, the protocol or what packs the app changed (only when `~/Applications/Helm.app` exists and `app:install-rust` did not put it there, and only by the `helmd` on `~/.helm` and its default socket: the installer relaunches the app with `helmd`'s environment, so a `helmd` on another `HELM_HOME` would take the app over). |
| `dev.appInstallCommand` | `mise run app:install` | Shell command (`/bin/sh -c`, in the checkout, with `helmd`'s `PATH`) that builds and installs the app. The app it opens gets none of the mise task's variables. |
| `dev.installCommand` | `npm install --no-save --no-audit --no-fund` | Shell command run when `package.json` or `package-lock.json` changed. `--no-save` rewrites neither file. |

Numeric values must be numbers ≥ 0; `turnTimeoutMinutes` and `stallMinutes` must be above 0, and
`maxRunningThreads` and `maxThreadsPerAgent` at least 1 (0 would stop all work without saying
why). A value outside that is ignored with a warning and the default applies.

**When changes take effect.** `helmd` reads `config.json` once, when it starts. Orchestrator reads
the router settings and `widgetLines` from `helmd` when it starts. So after editing:

1. `helm daemon stop` (children get 5 s each to exit; a running turn is cut short, the thread
   comes back `interrupted`, and its agent is told on restart). An open Orchestrator shows `helmd
   stopped` and leaves it stopped.
2. Quit Orchestrator if it is open, and run `helm` again (it starts `helmd`).

Exceptions: `models.dispatch`, `models.dispatchThinking`, `pi.command` and `pi.extraArgs` for the
Orchestrator itself are read by the `helm` launcher at each launch, so a restart of Orchestrator alone is
enough for those. `pi.agentArgs`, `pi.threadArgs` and `pi.extraArgs` for children need a `helmd`
restart. `models.agent`, `models.thread.*` and `limits.maxThreadsPerAgent` set the starting
settings of agents created later; change existing agents with
[`/agent set`](#per-agent-model-thinking-and-limits).

### Environment variables

| Variable | Used for |
| --- | --- |
| `HELM_HOME` | State directory (default `~/.helm`). Set it to a temp directory to try Helm without touching your real state. |
| `HELM_SOCKET` | Socket path override. macOS limits a Unix socket path to 103 bytes; a deep `HELM_HOME` can exceed it, and `helm doctor` reports it. |
| `HELM_PI_BIN` | The `pi` binary to use everywhere, overriding `pi.command`. |
| `HELM_NODE` | The Node binary to start `helmd` with when Helm itself is launched from inside Pi. Must be Node 24+. |
| `CLOUDFLARE_API_KEY`, `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_GATEWAY_ID`, `CLOUDFLARE_GATEWAY_TOKEN` | The classifier; see [below](#the-clef-classifier-through-cloudflare-ai-gateway). |
| `HELM_CLOUDFLARE_CLIENT_ID` | The Cloudflare OAuth Client ID for `helm cloudflare login`, overriding `cloudflare.oauth.clientId`. |
| `HELM_ROLE`, `HELM_THREAD_ID`, `HELM_AGENT_ID`, `HELM_TOKEN` | Set by Helm for its own Pi processes. Don't set them. The `helm` command removes stale ones before it starts Pi. |

Which `pi` Helm uses: `HELM_PI_BIN`, else `pi.command` if it isn't `pi`, else the first `pi` on
`PATH` that is **not inside a `node_modules` directory** (in a checkout, mise puts the
development copy of Pi on `PATH`, which would be the wrong one).

## Models and cost

### Who calls which model

| Caller | When | Default model |
| --- | --- | --- |
| Classifier | Each message with no address, if one is set up | Cloudflare Clef (a small, cheap model) |
| Orchestrator | Each escalated message; status questions; creating or renaming agents | `claude-sonnet-5-6`, at your Pi default thinking |
| Agent | Each message routed to it; each batch of thread reports; each schedule; its setup | `claude-opus-5-6`, thinking medium |
| Thread | Every turn of every thread | by kind: opus / sonnet / haiku |

The big spender is normally threads on the `coding` kind, because they are long, tool-heavy
sessions. The agent is the second: it wakes for every batch of thread reports and for each
message you send it, and it runs on the most expensive default.

**One measurement of dollars per task.** In the last end-to-end run (Pi 1.6.0, the default
models, the tester's full Pi setup), a small task cost about **$0.55** by Pi's price table: the
agent's five turns on Opus 5.5 (setting itself up, starting a thread, reading its report
and asking to merge, merging; one more short answer after a switch to Sonnet) $0.41 together, one
`coding` thread on Opus 5.5 adding a function and its test to a toy Python repository
$0.12, and one dispatch-model turn $0.03. Most of it was prompt cache writes and reads of the
roughly 20k-token prompts your Pi setup adds. The same kind of task (add a `--verbose` flag and a
test to a toy CLI, then merge) with `models.agent` and `models.thread.coding` set to Sonnet 5.5
and lean agents (`pi.agentArgs` as below) cost **$0.14** for agent and threads, plus $0.03 in
Orchestrator; the Sonnet agent delegated, asked before merging and merged as the Opus one did.
Real projects have bigger prompts and longer thread runs. Token counts from the build:

- The prompt of a thread's first turn is about **7.8k tokens** for an agent started lean (no
  extensions, skills, MCP) and about **26k** (agent) and **22k** (thread) with the Pi setup of
  the machine it was measured on (five Pi packages and some MCP servers, Haiku 4.5). That is
  about **18k extra prompt tokens per thread**, written to Anthropic's prompt cache each time a
  thread's process starts and read on every turn. A thread with its process stopped after 300 s
  idle pays the write again. With ten threads on an Opus-class model that is real money
  before any work is done, and a different Pi setup gives different numbers.
- With the default prompts, on Opus 5.5, an agent split two requests into two parallel thread
  threads with complete briefs, kept replies to a few sentences and the digest short, and its
  thread stayed in their worktrees. That is behavior, not a cost figure.

### Watching spend

- **At a glance:** the counter at the foot of the app's sidebar. On a Claude subscription it
  shows the allowance left in the tightest window ("Claude 92% left"; hover for each login's
  windows and reset times), plus real API spend when there is some ("Claude 92% left · $0.20
  API": calls on an API key or a key from the environment, all time). It never shows the total
  or the subscription's API-equivalent dollars. When the limits cannot be read it says "Claude
  limits unavailable". Without a subscription login it shows the cost.
- **Where it went:** the app's **Costs** view (click the counter at the foot of the sidebar),
  `helm costs [agent] [--range today|7d|30d|all] [--json]`, or `/costs [range]` in Orchestrator.
  They show the same breakdown for today, the last 7 or 30 days, or all time: the total with
  input, output, cache-read and cache-write tokens and the share of prompt tokens read from the
  cache (caching is what keeps long threads affordable; a low share on a busy thread is worth a
  look), then the spend by role, by model, by day, by agent, and the top threads (archived ones
  included). Sample, from a real week of Helm:

  ```text
  Costs, all time (since 2026-11-23): $93.57 · 1,480 model calls · cache reads 97% of prompt tokens
  tokens: 624k in · 1.1M out · 206.1M cache read · 6.3M cache write

  By role
    thread           $73.57   79%   1,264 calls
    agent        $19.22   21%     178 calls
    dispatch          $0.68   <1%      19 calls
    compaction      $0.10   <1%       2 calls
    classifier          —            17 calls (no cost data)

  Top threads (3 of 22)
       $18.83  helm-agent           Helm                   agent · claude-opus-5-5 · idle
       $13.09  helm-12                Images in Orchestrator chat  coding · claude-opus-5-5 · archived
       $10.39  helm-10                Answerable needs-you…  coding · claude-opus-5-5 · archived
  ```

  The roles: **Orchestrator** is the Orchestrator model (its sessions under `~/.helm/dispatch/sessions/`);
  **agent** an agent's own turns; **thread** threads' turns; **compaction** the summaries
  that shrink a thread's context (Pi's own and Helm's [background ones](#compaction), whichever
  thread they were for); **summary** the [recent work](#recent-work) summaries; **classifier** the router's classifier calls, which report no cost, so
  they show as a count of calls at $0.
- **Claude extra usage:** the credits Anthropic takes once a plan's limits are used up, for a
  login that has extra usage on. The Costs view and `helm costs` show it per login, apart from the
  costs above: these are credits as Anthropic reports them, never added to the API-equivalent
  dollars, and not necessarily money you paid (credits can be free or prepaid).
  - **State:** "$117.22 this month, no monthly limit", "$12.50 of $50.00 this month", "off (out of
    credits)". `helm doctor` prints it too.
  - **Per day:** Anthropic only gives a running total for the month, so Helm records when it grows,
    in `~/.helm/extra-usage.json`, on this machine only. Nothing is known from before the first
    read. Growth while Helm was not reading (helmd stopped, the login not used) is shown as an
    amount between two times, not put on a day.
  - **Estimate by agent:** Anthropic does not say which calls used credits. Helm splits the growth
    by the API-equivalent cost of the calls on that login in the same hours. Growth with no such
    calls is "unattributed": the account was probably used elsewhere, such as in Claude Code.
  - **Notices:** one line in Orchestrator when a weekly allowance runs out (once per weekly reset)
    and when extra usage starts rising (again only after six hours without growth). With extra
    usage off, it says calls will likely be refused, not charged.
  - helmd reads the limits every 10 minutes while Helm makes calls on a login, hourly while its
    extra usage is on, and otherwise when a view asks. When a login's short-lived access token is past
    its time, helmd has Pi renew it first. If that fails, the usage card keeps the last numbers with
    their age and why ("as of 3h ago · could not reach Claude, next try in 8 min"). A limit that has
    reset since shows "–" instead of its old percentage. "Login expired, sign in again" means that
    Claude or ChatGPT refused the login.
  - It asks the service at most every 5 minutes for an account in use or one you look at (opening the
    usage card or Costs), and once an hour for an idle one, however many views are open. When Claude
    or ChatGPT limits how often it can check, the last numbers stay with their age ("as of 12 min
    ago · Claude is limiting how often we can check, next try in 8 min"), and helmd waits, longer
    each time, also across a restart. `helmd.log` has the details.
- **How it is counted.** helmd reads the usage Pi writes into every session file (each assistant
  message's tokens and cost by Pi's price table, each compaction summary's) into its usage
  ledger, `~/.helm/usage.jsonl`, which keeps the numbers after a session file is gone or a log is
  rotated. It reads new lines after each finished turn and every five minutes; the first start
  with the ledger reads every existing session file once (the backfill). Not counted: a
  [background summary](#compaction) discarded before it was saved (a session switch or stop in
  the middle of summarising), and anything Pi did not record.
- `helm status` and `/helm` show per-thread and total turns, tokens, cost (agents and threads
  only, from the thread records; the costs breakdown above also has Orchestrator and compaction).
- Pi's own footer in Orchestrator shows the Orchestrator session's cost.
- `~/.helm/agents/<id>/threads/<thread>.json` holds each thread's `usage`.

### Making agents and thread cheaper or leaner

In rough order of impact:

1. **Use cheaper models.** Set `models.agent` and `models.thread.coding` to a cheaper model before
   creating agents, or change an existing agent with `/agent set <agent> --model
   anthropic/claude-sonnet-5-5 --coding anthropic/claude-sonnet-5-5`. You can also tell an agent
   in its `AGENTS.md` which kind to use ("use `simple` for anything not changing production
   code"). The agent is told to use the cheapest kind that will do the work, and `coding` when
   unsure.
2. **Keep threads lean.** Children load your whole Pi setup by default (that's what makes a thread
   thread "a full Pi session"). To strip it for agents, which rarely need your coding tools:

   ```json
   { "pi": { "agentArgs": ["--no-extensions", "--no-mcp", "--no-skills", "--no-prompt-templates"] } }
   ```

   Helm's own extension still loads (it is passed explicitly with `-e`). Do the same with
   `threadArgs` if your threads don't need your extensions; leave them out if they do. A bonus: a
   agent without a subagent-manager extension has no way to do work itself instead of
   delegating. Pi flags are Pi's: see `pi --help`. Checked end to end: a lean Sonnet agent
   with full-setup thread did a small task and its merge (WP9).
3. **Lower `limits.maxRunningThreads` and `limits.maxThreadsPerAgent`**: fewer parallel threads.
4. **Make routing cost nothing**: address agents with `@alias`, or set up the classifier so the
   Orchestrator model isn't called per message. Set `models.dispatchThinking` to `low` or `off` (the
   Orchestrator only routes), or point `models.dispatch` at a cheaper model.
5. **Be careful with agent schedules.** A "check every 10 minutes" schedule (the shortest
   allowed) is an agent model call every 10 minutes, whether or not you have Orchestrator open, up
   to 20 schedules per agent.
6. **Set a limit for Claude extra usage.** Pi warns that "third-party harness usage draws from extra
   usage and is billed per token, not your Claude plan limits". Helm cannot see which of the two a
   call used: Anthropic reports the plan's windows and the month's extra usage for the whole
   account, not per call. What we saw on one login with extra usage on (December 2026): the plan's
   windows rose with Helm's calls while the extra-usage total stayed flat, so extra usage seems to
   start only once a window is used up. That is an observation, not a promise. So read `$` figures for a subscription login as API-equivalent, and look
   at **Claude extra usage** in the Costs view or `helm costs` for the credits really used. With
   extra usage on, set a monthly limit (<https://claude.ai/settings/usage>) before leaving agents
   working unattended; "no monthly limit" there means nothing stops it but your credits. With it
   off, calls past the plan's limits are likely refused.
7. **A smaller agent model.** Haiku 4.5 as an agent is cheap but was weaker in the live runs:
   before the prompt changes it answered a thread question you had reserved for yourself, wrote
   long report-style replies, and twice let a brief send a thread into your checkout. After
   the changes one small task on Haiku behaved (it delegated, the thread stayed in its worktree,
   two-sentence reply) but once ended a turn with tool calls only, which Orchestrator now labels.
   Sonnet as an agent has not been tried. Opus 5.5 agents were the best tested.
8. **Compact earlier.** Every turn re-reads the whole conversation. Helm compacts agents at
   160k prompt tokens and threads at 200k by default ([Compaction](#compaction)); lower
   `compaction.<role>.swapTokens` (and `startTokens`) to keep turns cheaper still.

Everything above was only exercised against Anthropic models.

## Guided review

Instead of reading a raw diff, review a finished branch from a guide the thread wrote.

**Opening it.** A merge question from your agent carries a **Review** button; so does any thread
row or header whose thread has a branch, and a `helm://review/<threadId>` link in chat. With no
author guide you get a flat guide (grouped by directory, mechanical changes collapsed, banner
"no author guide"); the thread can be asked to write one. A review opens expanded to the whole
window, however you open it (beside an expanded conversation it opens in the side panel
instead); the collapse button or ⇧⌘F docks it in the side panel. Esc closes it outright, side
panel and all, after any find bar, composer or image over it.

**Reading it.** The left rail lists the groups in review order with a risk dot, hunk count and a
check when reviewed. The overview comes first, then one group at a time: summary, why, and its
hunks as a diff. `J` goes to the next group, `R` marks its hunks reviewed (not those its files
have in other groups) and advances, `Shift-R` unmarks. **Reviewed** on a hunk (or `V`, for the
topmost one) marks and folds that hunk only, not the file's others; **Expand** opens it again. A
file counts as reviewed once all its hunks are, a group once you mark it or all its hunks are.
"Hide reviewed" hides reviewed hunks and groups. Mechanical changes (lockfiles, generated files,
renames, snapshots) are summarized with a sample; "Show all" opens them. A guide made for an
older head is marked stale: ask the thread to update it.

**Commenting.** Comment on a group, a hunk or a line range. Drafts collect in the panel. A
question gets an answer from the thread (`review_reply`).

A screenshot in a guide takes comments too, as an image artifact does. A click enlarges it, with
its comments beside it; there a click marks a point and a drag a region. The numbered marks also
show on the small picture, with their comments under it. The thread gets the place in words and
the part of the picture cut out. A later version shows the mark only while its picture is the same.

While an image is enlarged, **←** and **→** go to the one before and after it: in a document, a
section of a review guide, or a message with several images. The bar under it says which one it is
("2 of 6"). Zoom and place stay when the next image has the same proportions, so a before and an
after can be compared. **Esc** closes it, and the document shows the image you saw last. While you
write a comment on a screenshot, the arrows move the caret; diagrams are not among the images.

The field for the whole review takes images: paste with **⌘V** (dropping files there is not
supported). They wait under the field as thumbnails, are kept as a draft, and go with **Send**,
**Request changes** or **Approve**, with or without words. An approval with an image goes to the
agent, so nothing merges before it has looked.

**Verdict.** **Approve** answers the merge question; your agent then merges, as with any approved
merge (Helm has no Merge button). **Request changes** sends your drafts to the thread as one
message; the review stays open where you were ("Changes requested · board-3 working…"), and you
can keep commenting. When the thread publishes its next guide, the review says **New version
available** instead of switching; **Load v2** shows it at the same place, with your marks kept
on groups that did not change. "v1 of 2" with ‹ Older / Newer › moves between versions, and
comments from earlier versions are listed on the overview. If a high-risk group is unreviewed, Approve warns ("2 high-risk groups not reviewed")
and a second click, **Approve anyway**, goes through; it is never blocked.

**From the shell.** `helm review <thread>` prints the guide as text.

**Guide shape.** `title`, `overview`, ordered `groups` (`summary`, `attention` judgment or skim,
`risk` high, medium or low with `why`, hunk ids), `mechanical` summaries and `checks`; stored in
`~/.helm/agents/<agent>/drive/reviews/<threadId>/<head>/guide.json` with your marks and comments
in `review.json` beside it. See DESIGN.md "Guided review".

## Compaction

A long session gets slow, expensive (every turn sends the whole conversation) and worse at its
job well before the model's context window is full. Pi compacts on its own only near the window
(about 98% of 1M tokens for the Anthropic models), so Helm compacts its own sessions much
earlier, the way opencode does: it writes the summary **in the background** while the thread
keeps working, and swaps it in later, at a point between turns, with no model call at that
moment.

**How it works** (`src/extension/compaction/`, in every agent, thread and Orchestrator session):

1. **Background summary.** After a turn, once the prompt has reached `startTokens` (agents
   120k, thread 110k), Helm summarises everything before a cut point that keeps about
   `keepRecentTokens` (15k; Orchestrator 25k) of the newest conversation word for word. Tokens here are
   real ones: the planner's characters / 4 estimate is scaled by what the provider reported for
   the session's own calls (code and tool output come out about 1.65x the estimate, so before this
   a thread's "20k kept" was about 40k). The cut is always at a
   finished message (a user or assistant message, never a tool result), so nothing of the turn in
   progress is summarised. The summary is written by `compaction.model` (default
   `anthropic/claude-haiku-5-5`; the session's own model when that one is not available) through
   the thread's own Pi credentials. The summary is **thin**: it carries only what is needed to
   keep going, in fixed sections (Goal, Current State, Decisions, Next Step, User Preferences,
   Files & Branches, Errors) plus **Pointers**: up to 15 history refs (`helm-102:3f9a1c0e`), one
   line each saying what is there ("full test failure output", "user's answer on X"). Tool output,
   file contents and step-by-step narration are left out: the model reads them back with
   `history_read <ref>` or `history_search` when it needs them, and the summary ends with a note
   saying so (an agent's also names `NOTES.md` and `RECENT.md`). The summariser sees each message's
   ref; pointers to refs it was not shown are dropped. The model-written part is capped at 2,000
   tokens (one request to shorten it, then a hard cut that keeps every heading). From the second
   compaction on it is an *update*: the previous summary and the newer conversation are merged
   into one.
2. **Held, not applied.** The summary is kept (and saved in the session file as a
   `helm-compaction` entry, so a thread whose process was stopped while idle still has it). Using
   it right away would throw away the prompt cache for every turn until compaction is due.
3. **Swap.** Once the prompt reaches `swapTokens` (agents 160k, thread 140k), Helm swaps the held
   summary in at the next boundary between turns (Pi's `turn_end` or the end of the run, where Pi
   itself compacts): the old conversation is replaced by the summary and the kept recent part. A
   summary that is ready only after the run ended is applied while the thread is idle.
   **Catch-up.** What arrived while the summary was written and held would otherwise stay word for
   word too. So when, at the swap point, the held summary would keep more than `keepRecentTokens`
   plus a quarter of it, Helm first runs one *catch-up* summary in the background: the held
   summary updated with the conversation from its cut to a new cut that keeps about
   `keepRecentTokens`. The thread keeps working; the swap happens at the first boundary after the
   catch-up is ready, or with the held summary as it is once the prompt is `2 x keepRecentTokens`
   (at most 30k) past `swapTokens`. A thread's context after a swap is the fixed prompt
   (about 23k) plus the summary (about 1-1.5k) plus `keepRecentTokens`: about 40k with the defaults.
   A replay of 85 thread sessions (`test/compaction/replay.ts`, summaries taking 25 s + 1 s per 1k
   tokens) puts the median context after a swap at 53k, 35% of the size before it (the old
   settings: 68k, 48%), with a fifth fewer swaps.
   **Minimum growth.** After any compaction Helm does not summarise or swap again until the
   prompt has grown `minGrowthTokens` (40k) past its size right after the compaction (the first
   size Pi reports, or after a restart the first call after the compaction in the session file).
   Before, 71% of thread compactions came within five minutes of the previous one, each rewriting
   the prompt cache.
4. **After the swap.** An agent's summary ends with a **Helm state block** read from `helmd` at
   that moment, not written by the model: its threads that are not archived (id, name,
   state, branch), its open needs-you items (with your answer if you gave one) and its
   in-progress digest lines. Its next run starts with its `NOTES.md`, as before. A thread's
   task and its `THREADS.md` are part of its system prompt, which survives compaction.

**Fallbacks.** Pi's own compaction stays on as the safety net, so the worst case is what Pi did
before:

- When Pi compacts on its own (its threshold, a context overflow, `/compact`), Helm hands it the
  held summary if there is one, or waits up to `waitSeconds` (60) for one being written (not on an
  overflow), or lets Pi write its own. After Pi's own summary an agent's next run also gets the
  state block.
- A held summary that no longer fits is dropped and a new one is started: when the session was
  compacted or rewound since, or when the part kept word for word has grown past half of
  `swapTokens`.
- After `maxFailures` (2) failed summaries in a row (no credentials for the summary model, a
  provider error, a reply that ignores the template twice), Helm stops trying and asks Pi for its
  own compaction at the next idle point past `swapTokens`; the count starts again after any
  compaction.
- A summary call that has not answered after 5 minutes is given up and counts as a failure.
- The guard: once the prompt reaches 1.5x `swapTokens` (210k for threads, 240k for agents), Helm
  compacts at the next turn boundary whatever happened before, even mid-run: the run waits up to
  3 minutes for a summary. If none comes, Pi compacts when the run ends. `helmd.log` shows it as
  `compaction: GUARD: …`, next to the other compaction lines of each thread.
- Pi refuses to compact a session shorter than its own `keepRecentTokens` (20k); only matters
  with very low thresholds (the held summary then waits for the next turn boundary).

**Tool-output cap.** In the context the model is sent (Pi's `context` event; the session file is
never rewritten), a tool result's text is cut to about 10k tokens (40,000 characters), keeping
its head and tail, with a marker giving the result's history ref (`history_read` with `maxChars`
50000) or saying to rerun the command / read the file with an offset. Pi's own tools already stop
at 50 KB or 2000 lines and context-mode trims large outputs earlier, so this mostly catches
extension and MCP tools (in the sessions measured, 5 of 32,000 tool results were over it). Bash and
the context-mode tools (`ctx_execute`, `ctx_search`, …) are capped tighter, at 8,000 characters.

**Tool economy** (agents and threads, `src/extension/tool-economy/`). A `read` result over 16,000
characters keeps its first whole lines and ends with `Use offset=N to continue`. A `write` that
replaced an existing file (2 KB or more) while repeating most of it unchanged gets a one-line note
pointing to `edit`. The agent and thread prompts say the same in a sentence.

**What a summary loses.** Detail in the context: exact wording, tool output, reasoning, anything
the model did not point to. It is not gone: `history_read` and `history_search` read it back from
the session files. Each compaction summarises the previous summary again, so for an agent
that lives for weeks old detail fades with every cycle. That is why an agent keeps its plan,
decisions and open questions in `NOTES.md` and its threads and questions are restated from
`helmd`, and why thread report findings in files (`report`). The full conversation stays in the
session file; only what the model is sent shrinks.

**Cost.** One summary call per cycle on the summary model, reading the summarised part (with
Haiku 5.5, cents). It is not a prompt-cache hit (Pi does not let an extension reuse the
session's cached prefix), and a summary that is never used (an agent that goes quiet between
`startTokens` and `swapTokens`) is paid for anyway.

**Why thread are lower.** A thread re-reads its whole context on every call, so what it costs
grows with the context, and each swap rewrites the prompt cache once. What decides the cost is
how small the context is after a swap and how much room is left before the next one: a replay of
a week of thread history (25k calls) put 140k swap / ~45k after at about 12% under the old
130k / ~70k, with a third fewer compactions; 120–160k were within 3% of each other once the
after-size was small. Some detail is lost (agents re-read a few files after a swap). Agents stay at 120k/160k: their cost is cache rewrites after idle gaps,
which idle compaction (below) handles. Raise `compaction.thread.*` if summaries hurt a big thread.

### Prompt cache and idle compaction

Anthropic keeps a prompt cache for 5 minutes by default; a request after a longer gap writes the
whole context again. An agent wakes after gaps of minutes to hours, so most of an agent's cost
was such rewrites. Two settings cut that:

- **1-hour cache** (`pi.cacheRetention`). helmd starts agent and Orchestrator Pi processes with
  `PI_CACHE_RETENTION=long`, which Pi maps to `cache_control: { type: "ephemeral", ttl: "1h" }` on
  Anthropic requests (Pi's own provider, and the `pi-sub-anthropic` extension since its 04a7a6a: agent calls after a 5–60 minute gap hit the cache 108 times and missed 12 from Dec 3, against 4 and 127 before). Thread keep Pi's default (5 minutes): they run turn after
  turn. **A 1-hour cache write costs 2x the base input price, against 1.25x for 5 minutes**; reads
  stay at 0.1x. It pays when the agent wakes within the hour (the common case) and loses a little
  on an agent that is never woken again. Set `pi.cacheRetention.agent` to `short` to go back. Checked live with Haiku 4.5: with the variable a 17.9k-token prefix was a 1h write (`cacheWrite1h` 17905, $0.0358 = 2x), without it a 5-minute write ($0.0224 = 1.25x).
- **Idle compaction** (`compaction.agent.idleCompactMinutes`, default 50; 0 turns it off). A
  short gap now hits the warm cache, so Helm does not compact on every idle. When an agent has
  been idle that long (its 1-hour cache is about to expire), helmd compacts its session so that the
  next wake rewrites a small context, not 50-230k tokens. Only when the context is at least
  `idleCompactMinTokens` (default 60000). Because helmd stops idle Pi processes after
  `limits.idleStopSeconds` (5 minutes), the timer lives in helmd's supervisor, not in the Pi
  process: it starts a Pi process for the agent, sends Pi's `compact` command (the extension
  hands Pi the held background summary; with none held it first writes one with
  `compaction.model`, Haiku by default, not the session model), and stops the process again. It runs
  under the thread's lock: it never starts while a run is in progress, a new message starts the
  clock again, and a message that arrives during the compaction waits for it. The timer is in
  memory, so a helmd restart forgets it (an agent idle across a restart is not compacted). Keep
  `idleCompactMinutes` below the cache lifetime (60 with `long`, 5 with `short`).

**Settings** (`compaction` in [config.json](#configuration); a role's section overrides the shared
values for that role):

```json
{
  "compaction": {
    "enabled": true,
    "model": "anthropic/claude-haiku-5-5",
    "keepRecentTokens": 25000,
    "minGrowthTokens": 40000,
    "maxFailures": 2,
    "waitSeconds": 60,
    "agent": { "startTokens": 120000, "swapTokens": 160000, "idleCompactMinutes": 50, "idleCompactMinTokens": 60000 },
    "thread": { "startTokens": 110000, "swapTokens": 140000, "keepRecentTokens": 15000 },
    "dispatch": { "startTokens": 120000, "swapTokens": 160000 }
  }
}
```

`agent`, `thread` and `dispatch` may also set `enabled`, `model`, `keepRecentTokens` and
`minGrowthTokens`. The values
are absolute prompt tokens (the whole request: system prompt, tools and conversation), not a
share of the context window. Agent and thread processes read them from `helmd` when they start
and every five minutes after, so a change applies after `helm daemon stop` and the next start of
`helmd`, like other settings. `"enabled": false` leaves only Pi's own compaction.

**Watching it.** `/activity` and the app show `summarising context in the background` and
`compacting its context` as steps. Agent and thread processes write one line per step to their
stderr (`[helm] compaction: …`). In the session file a compaction is a `compaction` entry; Helm's
have `details.helm` (`path`: `boundary` or `hook`) and the summary model's usage.

**Verified live** (`test/live/compaction.live.ts`, Pi 1.6.0, Haiku 4.5, thresholds of 1 token):
a held summary applied while idle through Pi's `session_before_compact` hook, one swapped in at a
turn boundary inside a run with two tool calls, both with Helm's own `firstKeptEntryId`, and a
code word from the first message recalled after both. **Not verified:** a real agent or threads
thread at the default thresholds.

## The Clef classifier through Cloudflare AI Gateway

This is optional. It replaces a dispatch-model turn per unaddressed message with a small fast
classifier call, and makes "yes, merge it" cheap and quick.

**Not verified: this procedure has never been run against Cloudflare.** The build machine had no
Cloudflare credentials, so no classifier request has ever been answered live. The request format
was checked against Pi's real transport with a fake `fetch` and against Cloudflare's published
documentation; whether Cloudflare accepts the request through a gateway and answers in the
expected shape is unconfirmed. The step "run `/helm-doctor --live`" below is how you find out.
Everything fails safe: if the classifier doesn't work, messages go to the Orchestrator model.

How it works: Helm uses Pi's model registry (`classify`) with the first model of
`router.classifiers` that Pi knows and has credentials for. The default list is Clef Flash, then Clef. The Cloudflare models use Pi's `cloudflare-workers-ai`
provider, which posts to `https://api.cloudflare.com/client/v4/accounts/<account>/ai/run`. When
`CLOUDFLARE_GATEWAY_ID` is set, Helm adds the header `cf-aig-gateway-id: <id>`, which makes
Cloudflare route that request through your AI Gateway (logging, caching, rate limits). Helm also
adds the `model` selector (`clef` or `clef-flash`) that Cloudflare's schema asks for in the
request's input.

**Setup:**

1. In Cloudflare, get an API token that may call Workers AI, and your **account id**. Or skip
   the token and the account id: run `helm cloudflare login` (see
   [Cloudflare login](#cloudflare-login-instead-of-an-api-key)), then go on with step 4.
2. Optionally create an **AI Gateway** and note its **gateway id** (its name).
3. Give Pi the credentials. The easiest way is the Helm app's **Settings** (see
   [Classifier credentials in the app](#classifier-credentials-in-the-app) below). Or store them
   yourself (`pi auth login cloudflare-workers-ai --api-key`, which writes `~/.pi/agent/auth.json`;
   the account id can go in that credential's `env` object), or export them in the shell that
   starts `helm`:

   ```sh
   export CLOUDFLARE_API_KEY=...
   export CLOUDFLARE_ACCOUNT_ID=...
   export CLOUDFLARE_GATEWAY_ID=...     # only for the gateway; omit to call Workers AI directly
   export CLOUDFLARE_GATEWAY_TOKEN=...  # only for a gateway with authentication turned on
   ```

   The gateway id may also come from the `env` of a stored `cloudflare-ai-gateway` credential.
   For an **authenticated gateway** (AI Gateway's "Authenticated Gateway" setting), Helm sends
   `cf-aig-authorization: Bearer <CLOUDFLARE_GATEWAY_TOKEN>`, a Cloudflare API token allowed to
   run that gateway. Without `CLOUDFLARE_GATEWAY_TOKEN` it uses the header Pi itself would send
   for a stored `cloudflare-ai-gateway` credential (its API key), if you have one; otherwise it
   sends no gateway authentication, which an unauthenticated gateway does not need.
   (Pi's `docs/providers.md` describes the credential formats.) The Orchestrator process reads these, so
   they must be present when you run `helm`, not when `helmd` starts.
4. `helm doctor` should now say `✓ classifier credentials  ready: cloudflare-workers-ai (ready)`
   (plus the providers still missing) and, if you set the gateway, `✓ cloudflare ai gateway  in
   use: CLOUDFLARE_GATEWAY_ID set, …`. `helm doctor` cannot call the
   classifier itself (only a Pi process can); it only checks credentials.
5. In Orchestrator run `/helm-doctor`. With credentials you should see something like:

   ```text
   classifier: cloudflare-workers-ai/@cf/cloudflare/clef-flash via Cloudflare AI Gateway "my-gateway" (…/ai/run with cf-aig-gateway-id and cf-aig-authorization)
     cloudflare-workers-ai/@cf/cloudflare/clef-flash: available
     …
   ```

   (This is the format the code prints; it has not been seen with real credentials.) Without
   credentials, each candidate is listed as `no-credentials` (real output, see
   [Troubleshooting](#troubleshooting)).
6. Run **`/helm-doctor --live`**. It makes one real call with an example ("yes, merge it", two
   example agents) and prints `live call: <model> answered in N ms: board 0.9x, docs 0.0x, …`,
   or `live call failed: <the error>`. That is the first end-to-end test.
7. Send an unaddressed message. A routing line like `→ API  clef 0.93` means the classifier
   decided; `→ API  Orchestrator model` means it escalated.

Caveats:

- The classifier's input includes your message text, the agents' names, purposes, headlines,
  open needs-you items and your recent conversation. That goes to Cloudflare (and to AI Gateway
  if you use it). Don't enable it for work you can't send there.
- **Not verified: the authenticated gateway.** The `cf-aig-authorization` header is built from
  Cloudflare's documentation and checked only against Pi's transport with a fake `fetch`. Nobody
  has sent it to Cloudflare. If `--live` fails with an authorization error, check the token's
  permissions, then try without `CLOUDFLARE_GATEWAY_ID` (Workers AI directly) to tell the
  gateway apart from the rest.
- The 3000 ms budget includes the network round trip; if your latency is higher, raise
  `router.timeoutMs`. A timeout is not an error: the message escalates, and `/helm-doctor` shows
  `last classifier error: classifier timed out after 3000 ms`.
- The availability check is cached for about a minute; `/helm-doctor` and saving in the app's
  Settings refresh it.
- To pin a model, or add others, set `router.classifiers` (`"provider/id"` strings; the id may
  contain slashes). Unknown models show as `unknown-model` in `/helm-doctor`.
- Tuning: if it escalates too much, lower `router.minConfidence` or `router.minMargin`; if it
  misroutes, raise them and use `/reroute`, which teaches it.

### Cloudflare login instead of an API key

`helm cloudflare login` logs Helm in to Cloudflare with OAuth (Authorization Code with PKCE), so
the classifier needs no API token and no account id. **Not verified against Cloudflare:** the
flow is tested against a fake Cloudflare only, because the OAuth client did not exist yet.

**Create the OAuth client once** (Cloudflare dashboard, Manage Account > OAuth clients > Create;
Cloudflare's [Create an OAuth client](https://developers.cloudflare.com/fundamentals/oauth/create-an-oauth-client/)):

| Field | Value |
| --- | --- |
| Name | `Helm` |
| Response type | `code` |
| Grant types | `authorization_code` and `refresh_token` (without `refresh_token` the login lasts one hour) |
| Token endpoint auth method | `none` (a public client: PKCE, no client secret) |
| Redirect URL | `http://localhost:8971/oauth/callback` (exactly; or set `cloudflare.oauth.redirectUri` to what you register) |
| Scopes | `account-settings.read` (Account Settings Read: lists your accounts), `ai.read` (Workers AI Read), `ai.write` (Workers AI Write: in case running a model needs it), `offline_access` (refresh token) |
| Visibility | Private (only members of your account can authorize) |

The client's scopes must include every scope Helm asks for (`cloudflare.oauth.scopes`), or the
login is refused; if you register fewer, set `cloudflare.oauth.scopes` to match.

Then put its **Client ID** (not secret) in `~/.helm/config.json`:

```json
{ "cloudflare": { "oauth": { "clientId": "<client id>" } } }
```

(or export `HELM_CLOUDFLARE_CLIENT_ID`, or pass `--client-id` once) and run `helm cloudflare
login`. It opens the browser at `https://dash.cloudflare.com/oauth2/auth` (`--no-browser` prints
the URL instead), waits up to 5 minutes for the redirect on port 8971, exchanges the code at
`https://dash.cloudflare.com/oauth2/token`, and lists your accounts (`GET /accounts`). With one
account it is chosen; with several, the one in `CLOUDFLARE_ACCOUNT_ID` or the stored Workers AI
credential if it is among them, else pass `--account <id|name>` or run `helm cloudflare account
<id|name>` afterwards (`helm cloudflare account` lists them).

- **Where it goes.** Pi's `auth.json` (as for [the app's Settings](#classifier-credentials-in-the-app)),
  entry `helm-cloudflare-oauth`, an OAuth credential in Pi's format plus the client id, scopes
  and chosen account. Pi itself ignores the entry (no Pi provider has that id). Same lock, atomic
  replace and mode 0600 as Settings.
- **Refresh.** The access token lasts about an hour. Orchestrator refreshes it when less than five
  minutes are left, under Pi's lock on `auth.json` (so two Orchestrators refresh once) and stores the
  new tokens.
- **Precedence.** With a usable login (an account chosen, and a refresh token or an unexpired
  access token), Workers AI calls use it: `Authorization: Bearer <access token>` on the chosen
  account. Without one, or when a refresh fails, the classifier uses the API key and account id as
  before. `helm doctor` (`cloudflare auth`), `helm cloudflare status`, `/helm-doctor`
  (`classifier auth:`) and the app's Settings (Workers AI "credentials set (helm cloudflare login)") show which.
- **AI Gateway.** The gateway headers work the same with a login; an authenticated gateway still
  needs `CLOUDFLARE_GATEWAY_TOKEN` or a stored gateway credential.
- `helm cloudflare logout` removes the entry and asks Cloudflare to revoke the token.

### Helper models

Two background calls run on models you choose, not on an agent's own: the answers to the app's UI
questions (`models.question`, with `models.questionThinking`) and the activity summaries
(`models.activity`). In the app, **Settings → Helper models** has a dropdown for each (the same
model picker as an agent's Settings), the thinking level for questions, and a checkbox that
switches the summaries off. Each model's line says whether its provider has credentials in the
main profile (Pi's `auth.json`, `models.json`, or `<PROVIDER>_API_KEY`); a
Claude account counts for the Claude models. There is no `helm config set`: edit `config.json`.

The defaults use `anthropic/…`, like the agent and thread models. When a helper model's provider
has no credentials in the profile, the call runs on a fallback with the same profile, never on
another profile's login (the agent's own model for a question or recent work; for an activity summary
the `trivial` thread model, then the thread's own), helmd logs one warning per model (it does not try the failing model again for five minutes), and an error that
remains says to change the model in Settings → Helper models.

### Classifier credentials in the app

The Helm app's **Settings** (the Settings button at the bottom of the sidebar, or ⌘,) takes the
credentials of the default classifier candidates instead of environment variables: Cloudflare API
key and account ID, and optionally an AI Gateway ID and token. Above the fields it lists each candidate of `router.classifiers` as "credentials set"
or with what is missing, and **Test** sends `/helm-doctor --live` to the app's Orchestrator and shows
its answer (one real classifier call).

- **Where they go.** helmd writes them to Pi's own `auth.json` (`$PI_CODING_AGENT_DIR/auth.json`,
  else `~/.pi/agent/auth.json`) as API-key credentials, the format `pi auth login` writes:
  `cloudflare-workers-ai` with `CLOUDFLARE_ACCOUNT_ID` in its `env`; with a gateway, also
  `cloudflare-ai-gateway` with `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_GATEWAY_ID` in its `env` and
  the gateway token as its key (the Cloudflare API key when you give no separate token, as Pi's
  own gateway provider does). Every Pi process reads
  that file, so Orchestrator in a terminal uses them too, and so do your other Pi sessions. Other entries of the file
  (your Anthropic login, say) are left alone. helmd takes Pi's lock on the file, replaces it
  atomically and keeps it mode 0600.
- **No restart.** Pi re-reads `auth.json` when it changes, and helmd tells Orchestrator
  (`settings.changed`), which looks for a classifier again on the next message.
- **Secrets stay put.** The app sends a key once; helmd never sends it back, logs it or puts it in
  an error. Settings shows only "set" or "not set" (the account and gateway IDs, which are not
  secret, are shown). Clear removes a stored value. A value starting with `!` is refused (Pi would
  run it as a command; edit `auth.json` yourself for that).
- **Environment variables.** Pi prefers a stored credential to the environment, field by field
  for Cloudflare, so a key stored here wins over `CLOUDFLARE_API_KEY` and the others; a field you
  leave empty still comes from the environment. Exception: `CLOUDFLARE_GATEWAY_ID` and
  `CLOUDFLARE_GATEWAY_TOKEN` in Orchestrator's environment win over the stored gateway, as before.
  Settings marks a variable "from helmd's environment" when helmd's own environment sets it (the
  app's Orchestrator inherits helmd's environment; a terminal Orchestrator has the shell's).
- Settings can only judge the providers it manages; for other candidates (and for whether a call
  really works) use Test or `/helm-doctor --live`.

### Helm's Cloudflare OAuth client (maintainers)

A Cloudflare login for the classifier needs an OAuth client registered with Cloudflare. It is
defined in code with [Alchemy](https://alchemy.run) in `infra/` (`infra/alchemy.run.ts`, the
resource in `infra/src/OAuthClient.ts`) rather than set up in the dashboard. Users never run
this; the maintainer deploys it once and Helm ships the printed client ID (a public PKCE client
has no secret).

- The client: private, `grant_types` `["authorization_code", "refresh_token"]`, `response_types` `["code"]`,
  `token_endpoint_auth_method` `"none"`. Deploys never change `visibility` (public is permanent).
- Credentials: either an Alchemy profile (`cd infra && npx alchemy profile edit --add Cloudflare`)
  or, with `CI=true`, `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_API_TOKEN`. The token needs the
  account permission **OAuth Clients Write**.
- Settings (defaults in `infra/alchemy.run.ts`, matching Helm's login): the redirect URI
  `http://localhost:8971/oauth/callback` exactly (`localhost`, not `127.0.0.1`), and the scopes
  `account-settings.read`, `ai.read`, `ai.write`, `offline_access`. Override without editing with
  `HELM_OAUTH_REDIRECT_URIS` and `HELM_OAUTH_SCOPES` (comma-separated). Scope IDs:
  `GET /client/v4/oauth/scopes`.

```sh
mise run infra:install   # once: infra/ has its own package.json
mise run infra:check     # typecheck + tests against a mocked Cloudflare API
mise run infra:plan      # preview (reads the account, changes nothing)
mise run infra:deploy    # create or update the client; prints { clientId }
mise run infra:destroy   # delete it
```

The tasks use the stage `prod`. State is kept in `infra/.alchemy/` (gitignored: it records the
account ID); lose it and the next deploy finds the client by name and asks for `--adopt` instead
of creating a second one.

## The Helm app

`mise run app:install` builds a native window for Helm and installs it as `~/Applications/Helm.app`
(macOS; a development bundle signed ad hoc, so it shows in the Dock, Spotlight and Launchpad with
its own icon); `helm app` opens it, and running the task again updates it. The app (`blood/`) is
written in [Blood](https://github.com/anomalyco/blood), and it is another client of helmd, like
Orchestrator and the `helm` command. Building it needs the Blood version `blood/package.blood`
names; without it, or when the build fails, the task says what to do and leaves the installed app
alone. A new app that does not come up within 15 seconds is replaced by the one that was there.

**On Linux** `mise run app:build` builds the app to `blood/out/Helm` and `helm app` starts it. There is
no package yet. It needs Blood, clang, and [wgpu-native](https://github.com/gfx-rs/wgpu-native/releases)
v29 (`v29.0.1.1`), which no distribution has: put its headers in `/usr/include/webgpu`, its library in
`/usr/lib`, and compile with `-DUI_LINUX_HAS_WGPU=1` (a `clang` earlier on `PATH` that adds the flag does
it). Without wgpu-native the build works but the app says "built without the wgpu-native v29 renderer"
and draws nothing. The app was built, tested and drawn to a picture there, never used in a window; the
CLI and the terminal Orchestrator need none of this.

**One machine-wide gate for heavy checks.** `check`, `check:all`, `app:check`, `app:build`,
`app:overflow` and `app:snap` (and so `app:install`) run through `scripts/gate.sh`: at most
`HELM_CHECK_JOBS` (default 3; 0 turns it off) run at once on the machine, at `nice 5`. The rest
print "waiting for a check slot (N busy)" once and, when they start, how long they waited (flocks
on `~/.cache/helm/check-slots/`, so a killed job frees its slot). Five threads checking at once
used to stretch each heavy step from about 50 s to about 300 s; queueing finishes them sooner.
Nested gated calls (`check:all` runs `check` and `app:check`) reuse the slot they hold
(`HELM_CHECK_SLOT`). The sidecar's cargo tasks have a gate of their own, `scripts/cargo.sh`:
`HELM_CARGO_JOBS` (default 2) at once.

**Where routing happens.** The app never decides where a message goes. helmd's *Orchestrator host* runs
Orchestrator as one more Pi child (`pi --mode rpc`, `HELM_ROLE=dispatch`, the Helm extension) on the
same session file the terminal Orchestrator uses, and the app sends what you type to it. So the router,
the classifier, the Orchestrator model's escalation and every Orchestrator command (`/agent …`, `/to`,
`/reroute`, `/digest`, `/helm-doctor`) behave exactly as in the terminal; their text output appears
in the chat as notices, and their questions (the fields of `/agent new`, the confirmation of
`/agent delete`) as dialogs.

**The window.**

| Part | Shows |
| --- | --- |
| Sidebar | Orchestrator (with the router's last decision, and `⚑ N` while N needs-you items wait on you), each agent (state, headline, count of unanswered needs-you items), and helmd's version, running and waiting threads and total cost; click the cost for the Costs view. ⇧⌘B hides it, and so does Esc once nothing else takes the key; an open right panel (review, artifact panel or thread) closes first, so Esc closes the right panel, then the sidebar; anything expanded to the whole window (a review, an artifact, a conversation) closes with its side panel in one Esc, not back to the side panel (⇧⌘F or the collapse button docks it there; an artifact or review beside an expanded conversation closes first, then the conversation); ⌘R reloads the window (see Reloading below). |
| Orchestrator pane | Your messages, routing lines (`→ Board · clef 0.93`), the Orchestrator model's answers, agent replies and needs-you cards (each item as it stands now: open, answered and waiting, resolved with your choice, or no longer needed; click an open or answered item to answer it), `↩ You answered …` markers (hidden when the card is right above; click to scroll to the card), notices, and thread lifecycle lines (`▸` started, `✓` finished, `✗` failed, `?` asking; click one to open the thread). The Orchestrator model's turn streams in; Stop (or ⌘.) aborts it. The list icon shows tool calls and results. |
| Only your messages | The person button in Orchestrator's bar, or ⇧⌘M: the pane shows just what you wrote, to Orchestrator and to agents, and what you typed with a needs-you answer or a review. A button you pressed without typing is left out, and an app annotation shows only your own sentence. Under each message are small links: `in reply to …` for what it answered, and the tasks and threads it started with their state. A link is there only when Helm recorded it; tasks record the messages behind them since this view came, so older messages have few. Click a message's time to see it in the full feed. The title says `Orchestrator · only your messages` while it is on; a dot on the button means a reply or a needs-you item came meanwhile. The newest 300 entries of the session load first; **Load earlier messages** at the top reads further back, to its start. The choice survives a relaunch, and each view keeps its scroll position. |
| Activity strip | Above the composer while anything runs: a spinner with `3 running · 1 queued`, then one row per running thread (name, what it is doing now, elapsed · cost so far), as the terminal's [activity widget](#live-activity-the-activity-widget-and-activity). Click a row to open the thread. Gone when nothing runs. |
| Needs-you strip | Above the composer (and above the activity strip) while any agent needs you: `⚑ 2 need you · 1 answered, waiting for the agent`, then one row per item (`⚑` open with its age, `✓` answered with your answer). Click a row's buttons to answer, or open it in place. Gone when nothing is asked. |
| Answering | **Answer…**, **More…** or **Why?** opens an item where it stands (in the strip, or in the agent's pane): all of the question and its context, the agent's options as choices with their descriptions, a field for a note or your own words (absent for pick-one items), Send answer, and **Go to <agent>**, **Open conversation** and **Open thread** to look first. The caret starts in the field; Return sends, Shift-Return adds a line. Esc or **Less** folds the item; what you typed stays with it (also across views and ⌘R), and its button says **Draft…**. One item is open at a time. An option's button in a folded row answers at once, unless you wrote something for the item: then it opens, with the option picked. When the agent resolves an item you were writing for, your words stay in the strip until you **Discard** them. After sending, the item shows as answered until the agent resolves it, and a short "Sent to <agent>." note shows beside the composer for a few seconds (✕ dismisses it sooner; a failure stays until dismissed). |
| Agent pane | Purpose, model, project, the digest (needs you, each clickable to answer; in progress; done) and the threads with state, model, branch and cost. Typing here sends `/to <agent> …` through Orchestrator; slash commands go as typed. |
| Composer | In the Orchestrator pane, `@` at the start opens the [mentions popup](#1-explicit-address) above the field. While the message starts with a complete `@name `, the line under the field says where it goes: `→ Board`, `creates agent “name”`, `@name is archived` or `@name matches …`. ⌘V with an image (or image files copied in Finder), or a drop of image files, adds [images](#images): thumbnails above the field, × removes one, a click opens it larger. |
| Thread panel | A thread's transcript (`thread.read`), its worktree and cost; Stop for a running thread. While it runs, a "now" block on top says what it is doing and lists its latest steps (failed tool calls in amber). |
| Costs | What the spend went to (click the counter at the foot of the sidebar): a range (today, 7 days, 30 days, all time), the total with its tokens and the share read from the cache, a bar per day (per hour for today; hover a bar for its cost), the split by role and by model, and tables of the top agents and threads (sortable by any column; click a thread to read it, an agent to open it). See [Watching spend](#watching-spend). |
| Settings | Notifications (a master switch and one per kind), the projects root (a text field), archived agents (each with Restore) and the classifier's provider credentials (⌘, or the Settings button in the sidebar); see [Classifier credentials in the app](#classifier-credentials-in-the-app). |


### Desktop notifications

The app posts macOS notifications so you need not watch it. Only the installed `Helm.app` can
(`mise run app:install`, bundle id `dev.just-be.helm`; a bare `app:run` build cannot, and Settings
says so). The first notification asks macOS for permission; if you decline, enable it later in
System Settings → Notifications → Helm. It uses UNUserNotificationCenter.

| Notifies | Title and body |
| --- | --- |
| A new needs-you item | the agent's name; the item's text |
| A merge review ready (the item links `helm://review/…`) | the agent's name; "Review ready: …" |
| A proposed command waiting for your Run | the agent's name; "Command to approve: …" |
| Orchestrator's answer to a message you sent it | "Orchestrator"; the answer |
| A select card in Orchestrator ("Which agent is this for?") | the card's title; its message |
| A thread or an agent failing (state `error`) | the agent's name; "A thread failed: …" |

Not progress, not your own messages, and nothing you are looking at: a notification is dropped
when the Helm window is in front **and** its view already shows the place the notification opens
(that agent's pane, Orchestrator's feed, the review). A needs-you item counts
as shown on Orchestrator too, whose strip over the composer lists every open item, unless a thread,
document or review is open on the right, which could cover it. With the app in the background
everything notifies. Several within three seconds become one, "3 things need you".
Each item notifies once: items already open when the app starts, and those that return with a
reconnect or helmd's live reload, stay quiet. Clicking a notification brings Helm forward and opens
the agent, the review, the thread or Orchestrator's feed (a batch of different places only brings
Helm forward). One for a needs-you item opens Orchestrator at the item, or the document it is
about, as a click on its visitor does ("Visitors on screen").

**Settings → Notifications** has a master switch (default on) and one checkbox per kind. The choice
is stored by helmd in `config.json` as `app.notificationsOff` (the kinds switched off, `all` for the
master) and `settings.setApp` / `settings.get` carry it. helmd does not notify on its own: with the
app closed, nothing does (a possible follow-up is an opt-in `osascript` fallback in helmd).
Closing the window does not quit the app (⌘Q does; the Dock icon brings the window back).

### Visitors on screen

When an agent gets a new needs-you item while Helm.app is not frontmost, that agent's pixel
character walks in from the right edge of the main screen, facing you the whole time, sits in the
bottom-right corner (above the Dock) and waits: it breathes, looks to each side and blinks now and
then. It stays until the item is answered, parked or dismissed, then walks off.

- Up to three sit in line; more show as a **+N** pill, which opens the oldest of them.
- Hover: a bubble with the agent's name and the item. Click: Helm comes forward on Orchestrator
  at that item, whatever it showed before (the character stays until you answer). The item's row in
  the strip over the composer is open and in sight with its answers, and the feed goes to the item's
  card, unfolded, leaving "only your messages" for it. When the feed has not loaded that card it
  stays where it was; the strip has the item all the same. An item about a document opens the
  document in the whole window; closing it leaves you on Orchestrator at the item. **×** or right-click: it walks off and that item does not
  come back.
- An item is about a document when it is a document's open decisions or its link is a
  `helm://artifact/…` link (a review link opens the item). Open decisions open at the first one
  without an answer; answer them there and Send. Any other item is answered on Orchestrator,
  behind the document: close the document, and the item is there. An HTML page opens in the
  browser. If the document can't be read, Helm says so on Orchestrator, at the item. A comment, an
  answer, a purpose or an agent's settings you had begun are there again when you go back to them.
- Items that arrive while Helm is in front wait; opened there, they never come. Parked items do
  not come. Items already open when the app starts stay quiet, as with notifications.
- On every Space, but not over full-screen apps. macOS Focus is not read. With Reduce Motion they
  fade in and out in place.
- **Settings → Notifications → Visitors on screen** (default on), stored as `visitors` in
  `app.notificationsOff`.
- The idle is `IDLE` in `blood/avatar/walk.blood` (`breathe`); `HELM_APP_VISITOR_IDLE=hop` (a hop
  on arrival, then still) or `fidget` (taps a foot, looks from side to side) tries the others.

### Context menus in the app

Right-click (or control-click) a sidebar row for its menu, a native macOS menu:

| Row | Items |
| --- | --- |
| An agent | **Open**; **Message…** (opens its pane with the composer focused, which sends `/to <agent> …`); **Settings** (its settings page); **Open Drive in Finder**; **Copy agent id**; **Archive agent…** |
| Orchestrator | **Open**; **Message…**; **Costs** |
| The **Agents** header | **Restore <name>** for each archived agent (or "No archived agents") |

**Archive agent…** asks first and says what happens: the agent's running threads stop, it
leaves the sidebar, and its Drive, threads and worktrees are kept. Confirming calls
`agent.archive`; if that agent's pane, settings or one of its threads was open, the app goes
back to Orchestrator (also when it was archived from a terminal). The same button is at the bottom of
the agent's Settings page. Archived agents are listed under Settings → **Archived agents**,
each with **Restore** (`agent.unarchive`, the same as `/agent unarchive`). Deleting an agent
is never offered in the app; use `/agent delete`.

**Starting and stopping.** If helmd is not running, the app starts it with `helm daemon start`
(the `helm` of the checkout it was built from, else `helm` on `PATH`; `HELM_BIN` overrides),
through your login shell, so an app opened from the Dock finds `node` and `pi` as a terminal does.
At launch it starts helmd at once ("Starting helmd…" in the sidebar footer) and waits up to 15 s for the
socket. After a later disconnect (a live-reload restart, a crash) it keeps reconnecting and starts
helmd only if it stays down for 10 s and `run/helmd.pid` names no live process (a restart in
progress). It starts helmd once per outage; helmd's own lock makes "already running" a success. If
the start fails or times out the footer shows the error, the command it ran and `~/.helm/run/helmd.log`,
with a Retry button. After `helm daemon stop` it waits and says so, as Orchestrator does. The app's Orchestrator keeps running
while the app is open, so agent replies show up as they arrive; `limits.idleStopSeconds` after
the app closes (and the Orchestrator model is idle) helmd stops it. Its next start catches up like the
terminal Orchestrator.

**Reloading.** ⌘R (View › Reload) reloads the window, as a browser's refresh does: the app drops
its connection to helmd, connects again, forgets what helmd told it (agents, digests, the open
thread's transcript, the Orchestrator session and feed, needs-you history, costs, recent work,
artifacts) and fetches it all anew. The process keeps running, and so do the view (Orchestrator, a
agent pane, Settings or Costs), the open thread or artifact, the panes, the feed/Transcript/only-your-messages and
tool-call toggles, and every draft (composer text, selection and images, an open needs-you answer,
typed Settings fields). The sidebar footer says `Reloading…` until it is back. While a message is
being sent ⌘R does nothing and the footer says so; when helmd isn't reachable it says that instead.

**The app and the terminal Orchestrator.** Two Pi processes must not write the same session file, so
they take turns. `helm` stops the app's Orchestrator if the app is closed, and refuses while it is open:
close the app or run `helm orchestrator stop`. The app's Orchestrator does not start while a terminal Orchestrator
is connected (the app says so; Retry once you closed it). `helm orchestrator status` shows the app's
Orchestrator.

**Running a command from a reply.** A code block tagged `sh`, `bash`, `zsh`, `shell` or `console`
in a Orchestrator reply has Copy and Run above it (other languages, untagged blocks and inline code have
none). Run opens a new window of your default terminal: the app macOS opens `.command` files with
(`open <file>`; Terminal.app unless you changed it, e.g. Rex through Rex Launcher), or
`HELM_TERMINAL=iTerm` (another app name for `open -a`). Buttons and messages name it ("Rex",
"Terminal", else "your terminal"). It opens in the replying agent's project directory, or `~` for Orchestrator's own
replies. The window shows the command and runs it only when you press Return (Ctrl-C cancels); the
whole block runs as one script (`bash` for `bash`, `sh` for `sh`, else `zsh`), `$ ` prompts and a
console block's output lines removed, and the window then stays on a shell in that directory.

**Commands an agent proposes.** When an agent or threads needs you to run something (a login,
a token rotation), it proposes the command with `propose_command` instead of describing it. It
shows as a needs-you card: what it is for, the exact command, the directory and who proposed it,
with **Run**, **Open in terminal**, **Copy** and **Decline**. Nothing runs unless you click Run or
Open in terminal.

- **Run** runs it right in the card, in that directory: the card opens on a terminal that
  takes your typing, so you can answer prompts, type a password or 2FA code, or use a full-screen
  program (the terminal grows while one is on screen). ⌘V pastes; other ⌘ shortcuts stay the
  app's. While a program reads a password, the card says *Typing is hidden*: what you type is not
  shown and never goes to the proposer. **Stop** interrupts it (Ctrl-C, then harder after a few
  seconds). When it ends the card shows `✓ Ran · exit 0` (or `✗ Ran · exit 2`) under the final
  screen. Quitting Helm while a command runs asks first, and stops it if you quit.
  ![A proposed command run in the card: its output, a password typed with typing hidden, and the exit status](images/inline-run.png)
- **Open in terminal** opens it straight away in a new window of your default terminal (or
  `HELM_TERMINAL`), as before: no Return to press, the window stays on a shell afterwards.

Either way the agent gets the exit status and the output's last 40 lines (escape codes removed;
untick *Share the output's last lines* to send only the status), and the item is resolved. Decline
tells the agent it did not run; *Stop waiting* on a command running in your terminal stops the
card from waiting for its result.

The inline terminal is Ghostty's terminal emulation (libghostty-vt). `mise run app:vt` (run by
the other `app:*` tasks) downloads the prebuilt library once into `~/.cache/helm/ghostty-vt-1.0.2`;
offline, point `GHOSTTY_VT_ZIP` at a copy of the zip.

**Decisions in a document.** A plan or design doc can carry `::decision{#id}` blocks (the syntax
is in the `artifact_publish` tool description and DESIGN.md "Decisions"). The panel draws each as a
card in the document: pick an option (or tick several, or write the answer), add a note if you
like, and the pick is saved as a draft; the bar says how many are still open ("1 of 2 decisions
open"). "Send" delivers the drafts together with your comments, in one message to the thread that
published the document. Until every decision is sent or settled, Needs you holds one item for the
document ("<title>: 1 of 2 decisions open") that opens it. You can change a sent answer; it goes
again marked as a change. When the next version changes a block so your answer no longer fits,
its card asks you to confirm again; when the author has written the decision down (`settled:`),
the card shows it as settled.

**Cancelling a plan.** When a plan no longer matters (you went another way, the doc is obsolete),
press **Cancel plan**, in the document's bar or on its needs-you item in Orchestrator, instead of
answering every decision. It asks first and takes an optional reason. Then the open cards read
*Plan cancelled* and take no picks, unsent picks and notes are discarded (a changed answer goes
back to what you sent), the needs-you item is dropped, and the agent that published the doc gets
one message, with your reason, telling it not to act on those decisions. **Reopen plan** in the
bar undoes it. If the agent later publishes a new version with open decisions, they are open again
and a new needs-you item appears.

![Cancel plan's confirmation, with a reason](images/cancel-plan.png)
![A cancelled plan: the cards read "Plan cancelled", the bar offers "Reopen plan"](images/plan-cancelled.png)
![Cancel plan on a document's needs-you item in Orchestrator](images/needs-you-cancel-plan.png)

**Questions and proposed changes.** In a document's panel, a comment ending in "?" is sent as a
question at once and answered under it, without a new version. When the answer suggests a change,
the agent attaches it as a **Proposed change** box under its answer: **Accept** adds it to your
drafts as your comment on the same passage (it says "Proposed change, accepted"), **Edit** lets you
reword it or add a note first, and **Dismiss** drops it. An accepted change waits with your other
drafts and goes with the next "Send"; delete the draft before then and the box offers Accept again.

**Annotating the app.** To tell Helm what to change in its own UI, press the pen in the toolbar
(every view has it; its tooltip says *Annotate UI (⇧⌘A)*), ⇧⌘A, or View › Annotate UI. While
**picking**, the element under the pointer is outlined: click to pick it (or drag for a free
rectangle), write a note, press Enter, and a numbered pin marks it. Picking then stops: the app
gets clicks again, and the bar at the top keeps the draft (its count and numbers, **Add another**,
**Send**, **Discard**). One annotation is the common case, so ⌘↩ or **Send** sends it right away.
To add more, press **Add another** (or ⇧⌘A again): the next pick becomes pin 2, 3 and so on in the
same draft. Switch views or agents or scroll in between as you like. Scrolling still works while
picking, and holding ⌥ lets clicks through to the app. Esc steps back: it closes the note box, then
stops picking, then asks whether to discard the draft (Esc again keeps it); Discard asks first
too. ⌘↩ or **Send** sends them
all as one message to the Helm agent, with a screenshot per view (and per scroll position),
each pin drawn where it was put, and the message says which screenshot each annotation is on.
The Helm agent is the one with id or alias `helm`, else one whose project directory is a Helm
checkout (a git remote on github.com/just-be-dev/helm), else one named Helm (archived agents do
not count). When you have none, Send creates it first, as `/agent new` would: named Helm (Helm 2
when an archived agent holds that name), in your local Helm checkout when the app finds one (the
checkout it was built from, else `~/Code/helm`), otherwise with no project directory. Its purpose
tells it to own your copy of Helm, to clone it if needed, to make and install changes there, and to
offer (never without asking) a pull request upstream when a change is done. The confirmation then
says *Created a Helm agent and sent 2 annotations*.

**Asking about the app.** The note box has **Change / Ask**. Switch it to **Ask** to ask how
something works instead of asking for a change: Enter (or **Ask**) sends the question at once,
with the draft, as one message the Helm agent is told to answer without changing code. Its pin turns
into a "?" that stays on that view after annotating ends, with a card beside it that says *Waiting
for Helm…* until the agent replies; the reply then shows in the card. **Follow up** asks more in the
same card (it goes to that agent as a Reply to the question), **Hide** keeps only the pin (click it
to reopen the card) and **Dismiss** removes both. The question's card in Orchestrator has **Show at
pin**, which goes back to its view and opens the card. The link is the message id: the app sends the
question through `dispatch.send` with a `messageId` of its own, and Orchestrator records the agent's
reply with that id in `inReplyTo` (DESIGN.md "Client-chosen message ids"). The pins live for the app's run.

![Ask mode in the note box](images/markup-ask.png)
![A question's answer in the card at its pin](images/markup-ask-answer.png)

**When the app crashes.** The app's error output goes to `$HELM_HOME/run/app-last-run.log`, with the last
50 things you did in it. When that log ends in a crash, the next launch makes a report of it,
`$HELM_HOME/run/app-crashes/<time>-<pid>.json`: what went wrong and where in the source, a backtrace, the
app's commit and version, the view and window size, and those last things. Orchestrator then shows one
line above the pinned items: *Helm crashed last time*, with where, and three buttons:

- **Send to Helm agent** sends the report to the Helm agent (the same one annotations go to, and
  created the same way when you have none) as one message. The message asks the agent to find
  the root cause and fix it with a regression test.
- **Always send** does the same, and from then on later crash reports are sent on their own once
  the app connects to helmd. To turn it off, delete `$HELM_HOME/run/app-crashes/always-send`.
- **Dismiss** keeps the file but stops offering it.

A sent or dismissed report records that in its file (`sentAt`/`sentTo`, `dismissedAt`), so the app
never offers it again. Several crashes since the last report go out together in one message.
Sending is opt-in because the report holds UI text (the labels of what you pressed). An app
that was killed, or ended with the Mac, leaves no report.

**Checking it without helmd.** On a Mac, `mise run app:snap` draws the app's sample scenes
without a window, dark and light, to `blood/out/snaps/` (`mise run app:snap <scene>…` only those;
`blood/out/release/helm-app --list-scenes` lists them, `blood/sample.blood` has them).
`mise run app:overflow` fails when something new in one is wider than what holds it, and
`mise run review:capture <scene>…` draws before and after for a review.

## The browser extension

A side panel in Chrome (or Arc, Brave, Edge) for asking for changes to the page you are looking
at: point at elements, say what should change, and Orchestrator sends it to the agent that owns the
page. The agent gets the URL, the elements' selectors, text, styles and source location, and the
page's recent console errors.

**Install** (once):

```sh
helm browser install
```

It registers the native messaging host `dev.helm.browser` with every Chromium browser it finds
(Chrome always), builds the extension into `browser/dist` of the Helm checkout, and prints the
steps: open `chrome://extensions`, turn on Developer mode, **Load unpacked** →
`<checkout>/browser/dist`. The extension's id is always `kekaopemlgfhfhmdakkmhfgiaeimkebj`.
`helm browser status` shows what is registered; `helm browser uninstall` removes it (remove the
extension at `chrome://extensions`).

**Updates are automatic.** When the extension's sources change in the checkout helmd runs from (a
merge, a `git pull`, an edit) and [live reload](#live-reload) is on, helmd rebuilds `browser/dist`
within a few seconds, and the extension reloads itself within a minute. If the side panel is open
it waits: the panel says a new version is ready, with **Reload now**, or it reloads when you
close the panel. Your draft survives, and the panel says "Helm extension updated". helmd also keeps
the native host registration current. `chrome://extensions` shows the build id in the version
(`0.1.0 (3f2a…)`). As a fallback (live reload off, or helmd not running from a checkout), run
`helm browser install` and press reload on the extension's card.

**Use.** Pin Helm from the puzzle menu and click it to open the side panel. **⌖ Pick elements**
lets you click elements on the page (click again to unpick, Enter to finish, Esc to cancel); they
show as pills above the input. **Enter** sends (⇧↵ for a new line). The input works like Orchestrator's:
type `@` for a list of agents (↑↓, Tab or Enter to pick, Esc to close); `@docs ` at the start
sends the message to Docs whatever the page is, and the line under the input says where it will
go (`→ Docs`). ↑ in an empty input recalls earlier messages, a pasted image goes along with the
message, and `/agent list` or other Orchestrator commands run as in the app. Every message goes to Orchestrator as yours, like one
typed in the Helm app, and Orchestrator's router sends it on; you never pick an agent. The panel shows
your message with where it went ("→ Acme site") and the reply, from the agent or from Orchestrator.

To help the router, Helm matches the page to agents and sends the match with the message as a
hint (the header shows it: "Looks like: Acme site"):

- a site listed in an agent's deployments (`digest.deployment`, shown in the digest),
- a `localhost` dev server running in an agent's project directory, one of its threads worktrees,
  or a monorepo that contains the project,
- a `file://` page inside a project directory.

The router treats the match as strong evidence, but an `@address` in your text wins, and a message
that is clearly about another agent's area goes there. With no match, Orchestrator decides from the
URL and your text. The URL, title and match always go; "Page context" adds the picked elements and
the viewport, "Console errors" the page's last errors, "Screenshot" the visible tab as an image.
Sending needs helmd's Orchestrator, like the app: while Orchestrator is open in a terminal (`helm`), the
panel shows an error instead.

If the panel says "native host missing", run `helm browser install` again. `mise run
browser:e2e` runs the end-to-end smoke test (Chrome for Testing, a test helmd, no model calls).

## When the network is down

When the Mac loses its connection, Helm waits instead of failing every call. The app's sidebar
footer says "Offline: waiting for the network" (Orchestrator's terminal footer says it too), a
thread whose run failed on the network shows `waiting for network`, and messages you type to
Orchestrator are held. `helmd` checks again after 2 s, 5 s, 10 s, 20 s, 30 s, then every minute; once
the network answers, the waiting threads continue the same turn (with a short pause each, longer
for a thread that failed several times) and Orchestrator answers what it held.

You don't have to wait for the next check:

- **The app**: the refresh button (↻) at the end of the offline line checks now. While it checks
  the line reads "Offline: checking the network…". If the network is back, the line goes away and
  the waiting threads resume at once, without their pause; if not, "Checked: still offline"
  appears under it (hover for the error) and `helmd` keeps checking on its own.
- **One thread**: open a thread that is `waiting for network` and press **Retry now** in its
  header; the same check, then only that thread resumes.
- **The shell**: `helm network retry [thread]` does the same. It prints `Online. Resumed …` (exit
  0) or `Still offline: <error>` (exit 1); `--json` prints the `network.retry` result.

## helmd as a systemd user service (Linux)

On a headless Linux machine, `helm daemon install-service` writes
`~/.config/systemd/user/helmd.service`, which runs `node <checkout>/src/daemon/main.ts --foreground`
with `Restart=on-failure`; `--now` also runs `systemctl --user daemon-reload` and
`enable --now helmd.service`. Put secrets and extra variables in `$HELM_HOME/helmd.env` (the unit's
optional `EnvironmentFile`), never in the unit. Run `loginctl enable-linger $USER` so helmd keeps
running after logout. The unit sets `HELM_SUPERVISOR=systemd`: a requested restart (live reload,
`helm daemon restart`) then exits with code 75 and systemd starts helmd again, instead of helmd
spawning a detached successor. `helm doctor` reports whether the unit is current, enabled and
active. Stop a running helmd (`helm daemon stop`) before starting the service.

## Restarting helmd

`helmd` loads its code when it starts, so new code (a merge, a `git pull`, an upgrade) goes live
with a restart. [Live reload](#live-reload) does it by itself; `helm daemon restart` does it by
hand. Either way a restart is **pause all, restart, resume**:

1. No new turn starts: messages from you, thread sends, reports and schedules wait on disk.
2. Every running thread pauses after its current step: the model call and the tool calls it made
   finish and get their results, and the next model call does not start. Nothing is cut in half and
   no work is lost. A thread that is compacting finishes that first.
3. Once nothing runs, `helmd` restarts. There is no grace period or countdown: it waits only for
   each thread to reach the end of its step.
4. The new `helmd` resumes every thread the restart paused, on the same Pi session, with
   `[helm] helmd restarted while you were working; your turn was paused after a step for it.
   Continue where you left off.` followed by whatever waited for it. Its state then reads
   `running (resumed after restart)`. Its agent hears nothing: a pause is not a thread report.

If a thread has not reached the end of its step 90 s after the restart began (a tool call that
takes minutes), Helm stops it the way Pi's Escape does. Pi passes its abort signal to a running
`bash`, so a long build or test run ends early, and the model sees that in the tool result when it
resumes. The thread still resumes after the restart. If something is still busy 30 s after that (a
Pi process that does not answer, the hosted Orchestrator in a long turn), `helmd` restarts anyway, and
whatever was cut short then comes back `interrupted`, as with `helm daemon stop` and start.

`--at <time>` schedules a restart instead: `+10m`, `+1h30m`, `2:30 PM` or `14:30` (the next time the clock
shows it) or an ISO time. Nothing pauses until then. A scheduled restart is kept in
`run/restart.json`, so it still happens when `helmd` crashed or was stopped and started again
before then. `--cancel` drops a pending or scheduled restart; the threads it already paused resume
at once. A second request joins the first, and the earlier `--at` wins. `--drain` and
`--when-idle` are still accepted and do nothing.

**Pausing a thread yourself.** `helm thread pause <thread>` (or `--all`, or Pause in the app's
thread view) pauses a thread the same way: a running one finishes its step first. Messages sent to
it wait and are delivered when you resume it with `helm thread resume <thread>` (or Resume in the
app). A restart leaves your pauses alone: the thread is still paused afterwards.

**What you see.** The terminal Orchestrator shows a quiet line when a restart is scheduled and when it
starts pausing, and the footer reads `Restarting helmd: pausing 2 threads`. After the restart it
says `helmd restarted; 1 thread(s) paused for it resume now (board-4).`. The app shows it in the status ribbon
at the bottom of the sidebar (`Restart pending · 2 threads`; a press shows what it waits for, the new code and
`Restart now`), then the footer reads `Restarting helmd: resuming 2 threads` until their
runs start again. Paused threads have a `paused` badge in the running strip, the agent's thread
list and the thread view. `helm daemon status` prints the phase and what it waits for:

```text
restart pausing 2 running (board-agent, board-4) at the next step boundary: helm daemon restart
```

A restart that fails to come back loses nothing: the messages wait on disk
(`agents/<agent>/pending/<thread>.json`), the pause is in each thread's `thread.json`, and the next
`helmd` that starts delivers the messages and resumes the paused threads.

A `helmd` from before first-class pauses (the one you restart onto this code) does a draining
restart for `helm daemon restart`; the threads it paused resume on this code all the same.

## Live reload

When Helm runs from a git checkout (`bin/helm` linked with `mise run link`, which is how `helm
doctor` shows `extension …/src/extension/index.ts`), a new commit on `main` of that checkout is
picked up by everything that is running, with no steps of yours: a merge of a thread branch, your
own commit, a `git pull`. You turn it on once:

1. Restart `helmd` on code that has live reload: `helm daemon restart`. (A `helmd`
   from before it has no restart method; the command then waits in your terminal until no thread
   runs, and stops and starts it.)
2. Install the app once more so it can relaunch itself: `mise run app:install`.
3. Quit and reopen the terminal Orchestrator (`helm`), or run `/reload` in it.

From then on it is on by default; `"dev": { "liveReload": false }` in `config.json` turns it off
(read again at each change, no restart needed). An npm install (no `.git`) never live-reloads.

**How a change is noticed.** `helmd` reads the checkout's `.git/HEAD` and the branch's ref every
2 seconds (files only, no `git` process). A change applies when `HEAD` is on `dev.branch`, points
at a commit other than the one `helmd` started from, no merge, rebase, cherry-pick or revert is in
progress (`MERGE_HEAD`, `rebase-merge`, … or a locked index), and all of that held for
`dev.settleSeconds`. So a conflicted merge is waited out until you commit or abort it, a burst of
commits applies once, commits on other branches and in thread worktrees (which share the repository
but have their own `HEAD`) are ignored, and switching the checkout back to `main` counts as a
change. `helmd` itself watches, rather than git hooks or a launchd agent: it is the one process
that is always there while Helm runs, it knows which threads are busy, and it needs no setup.

**What reloads.** `git diff --name-only` between the two commits says what changed; helmd's code
and the extension's code are the import graphs from `src/daemon/main.ts` and
`src/extension/index.ts`, so `src/protocol/` is both, `src/cli/` neither (every `helm` command is a
fresh process), and docs nothing. In order:

| Changed | What happens |
| --- | --- |
| `package.json`, `package-lock.json` | `dev.installCommand` first. If it fails, nothing else applies (the new code may need the packages); Orchestrator and the app show the error. Your uncommitted `package-lock.json` is not rewritten (`--no-save`). |
| extension code | The terminal Orchestrator runs Pi's `/reload` (as `/helm-reload`) once its model is idle **and its editor is empty**; until then the footer says `Helm updated: reloads once the editor is empty (or run /reload)`. Agent and thread Pi processes with nothing to do stop now, busy ones as soon as their turn ends; each starts on the new code with its next message, like after an idle stop. Orchestrator `helmd` hosts for the app does the same. |
| `blood/`, `src/protocol/`, the install scripts | `dev.appInstallCommand` (about a minute). A failed build leaves the installed app untouched; the app and Orchestrator show the end of the build output, and `~/.helm/run/live-reload.log` has all of it. The running app notices its new binary and relaunches itself (below). |
| helmd's code | `helmd` restarts ([Restarting helmd](#restarting-helmd)): no new turn starts (messages wait on disk), running threads pause after their current step, and they resume after the restart. So the thread whose merge triggered the reload only finishes its step first, and a system where some thread always runs still restarts within seconds. It shuts down like `helm daemon stop` but leaves no `stopped` marker and starts its successor on the same socket from the same entry file; Orchestrator, the app and `helm` commands reconnect by themselves. `helm daemon status` shows the pending restart. |

The same restart is a command: see [Restarting helmd](#restarting-helmd).

**The app.** The installer (`mise run app:install`, which live reload runs) quits the running
Helm.app, swaps the bundle and opens the new one, but not while the app says it is busy: while a
message is being sent, a dialog is open, a Settings field is unsaved, or you are typing (a
non-empty draft that changed in the last 30 seconds). It waits up to 15 minutes, then gives up
and the build counts as failed. The same rule holds when the app notices a new executable by
itself (it looks every 3 seconds; then the status ribbon says `Update ready` and, expanded, `New build installed; relaunches
when idle (…)`). That watcher is on only when the app runs from an app bundle;
`HELM_APP_RELOAD=1` turns it on for a `cargo run` build, `HELM_APP_RELOAD=0` off.

Your drafts survive any quit: the Orchestrator composer (text, caret and selection, pasted images)
and an open needs-you answer. The app writes them to `~/.helm/run/app-restore.json` (readable by
you only; images in `app-restore-images/` beside it) a second after you stop typing and again
when it quits, so a relaunch, ⌘Q or a crash keeps them. The next start puts them back in their
fields and deletes the file; nothing is sent. Within 5 minutes it also reopens the same view
(Orchestrator, agent pane, Settings or Costs), the open thread, the sidebar and the open artifact
panel (version, expanded, Rendered or Source); an agent, thread or artifact that is gone falls
back to its agent, else the Orchestrator. Scroll positions are not kept. Dialog answers and
unsaved Settings fields are not saved (they hold the relaunch instead).

An annotation in progress survives too: `~/.helm/run/app-markup.json` (screenshots as PNGs in
`app-markup-images/`) is written 0.3 s after each edit and on quit, and deleted when you send,
discard or cancel. The next start reopens the annotation mode with the pins and the note box at
the same text and cursor, whatever the age of the file. Pins keep their stored bounds when the
layout changed; they are sent as drawn. Typing in an annotation also holds the relaunch.

**Edge cases.**

- A failed `npm install` or app build: the old code (or app) keeps running, a warning appears in
  Orchestrator and the app, and the next commit tries again.
- A tool call that runs for minutes holds the restart back for at most 90 s; then it is stopped
  and its thread resumes after the restart (see [Restarting helmd](#restarting-helmd)).
- Uncommitted edits in the checkout are not watched; the code on disk is what loads at the next
  restart anyway.
- History rewritten under `helmd` (a reset, a force-pull): when the diff cannot be computed,
  everything counts as changed.
- `mise run app:install` needs `mise` on `helmd`'s `PATH`, and Blood there or in `~/.blood/bin` (a `helmd` started from a
  terminal or by the app has your login `PATH`); otherwise set `dev.appInstallCommand` to full
  paths.

**Auto-update.** Live reload only notices commits that reach your checkout; auto-update brings
them in. About a minute after `helmd` starts and then every 15 minutes it fetches `origin/main`
and fast-forwards your `main` when it is strictly behind, on `main`, clean (untracked files are
fine) and not mid-merge or mid-rebase; live reload then does the rest. A `main` that is ahead of
or diverged from origin is left alone. After an update you see one note, "Helm updated to abc1234
(3 commits)"; a failed fetch shows once a day at most. `helm update` checks and pulls now, `helm
update --check` only says where things stand; Settings › Updates has a switch and "Check now".
`"autoUpdate": { "enabled": false }` in `config.json` turns it off, `intervalMinutes` changes how
often it checks.

## What keeps running when Orchestrator is closed

Closing Orchestrator stops only the Pi process you type in: the widget, the router and the
classifier. **`helmd` and everything it started keep running.** In particular:

- Agents and threads that are mid-turn finish their turns and report. An agent reacts to
  reports, so a chain of work can continue for a long time with no Orchestrator open.
- Scheduled wake-ups fire (while `helmd` runs).
- Needs-you items wait for you. With the Helm app running they also raise a
  [desktop notification](#desktop-notifications); without it nothing notifies you outside
  Orchestrator. `helm needs` from a shell lists them (and `helm answer` answers one), and
  Orchestrator shows what you missed on your next `helm`.
- Idle threads' processes stop after `limits.idleStopSeconds`; `helmd` itself stays up idle.

`helmd` is not a system service: nothing starts it at login, and it posts no desktop
notifications itself (the app does). After a reboot it is down (no schedules fire, no work happens) until you run
`helm`, `helm daemon start`, or a command that needs it (`helm send`, `helm open`, `helm agent
set`). Looking (`helm status`, `digest`, `agents`, `threads`, `worktrees`) never starts it.

**To stop everything:**

1. `helm daemon stop` (add `--force` to give children 1 s instead of 5 s), Orchestrator open or not.
   It refuses new messages, saves what is waiting, stops every Pi child, and exits. Runs that
   were cut short are marked `interrupted` the next time `helmd` starts, and their agents are
   told then.
2. It stays stopped: an open Orchestrator shows `helmd stopped · … · helm daemon start` and does not
   start it again (checked live), and `helm status` answers "helmd is stopped". After a crash
   (no deliberate stop) an open Orchestrator does bring it back.
3. `helm daemon status` says it is not running (exit code 3).

Starting it again (`helm daemon start` or `helm`) resumes interrupted work: each interrupted thread
thread reports to its agent and each interrupted agent is told to continue, which are model
calls. An agent is woken this way by at most two starts in a row without finishing a run; after
that its thread goes to `error` and waits for you, so a `helmd` that keeps crashing does not buy a
agent run every time.

Stopping does not wait for running turns to finish. If you want them to finish, wait until
`helm status` shows `0 running` first.

A stray thread process cannot outlive `helmd`'s stop in normal operation. If you suspect one,
`ps aux | grep 'pi --mode rpc'` shows them. Commands a thread's shell tool started can outlive a
Pi process that was killed from outside; see [What threads can do on your
machine](#what-threads-can-do-on-your-machine).

## Resetting and uninstalling

- **Remove the command:** delete the symlink (`rm ~/.local/bin/helm`, or `$HELM_BIN_DIR/helm`).
- **Forget one agent:** `/agent delete <agent>` (its files move to `~/.helm/deleted/`).
- **Reset everything:** `helm daemon stop`, quit Orchestrator, then delete `~/.helm`. That removes
  the agents, sessions, Drives, routing log and worktrees. (`helm worktrees --remove` first
  cleans up the finished worktrees and merged branches properly.)
- **Then clean git.** Thread worktrees are registered inside your project repositories
  (`.git/worktrees/`), and their branches `helm/<agent>/<thread>` live there too. After deleting
  `~/.helm`, run `git worktree prune` in each project, and delete the branches you don't want
  (`git branch --list 'helm/*'`).
- Helm never touches Pi's own state (`~/.pi/agent`) except through Pi itself; Orchestrator's Pi
  sessions are under `~/.helm/dispatch/sessions`.

## State on disk

Everything is under `HELM_HOME` (default `~/.helm`). Only `helmd` writes to it, with atomic
writes; you can read any of it, and hand-edit the Drive Markdown files.

```text
~/.helm/
  config.json               your settings (you write it; Helm never does)
  DIGEST.md                 global digest, rendered by helmd
  events.jsonl              event log (every event has a seq); Orchestrator catches up from it
  events.1.jsonl            older events, moved out when events.jsonl was compacted
  routing.jsonl             routing decisions and /reroute corrections
  routing.1.jsonl           older routing records
  usage.jsonl               the usage ledger: spend by source, hour, model and kind (helm costs, the app's Costs)
  extra-usage.json          when each Claude login's extra usage grew, as seen from this machine
  run/helm.sock             the JSON-RPC socket, mode 0600
  run/helmd.pid             single-instance lock
  run/helmd.log             helmd's log (what `helm daemon logs` shows); helmd.1.log the previous part
  run/stopped               present while helmd is stopped on purpose (helm daemon stop)
  dispatch/                   Orchestrator's working directory
  dispatch/sessions/          Orchestrator's Pi sessions
  dispatch/launch.json        the model/thinking the launcher last passed to Orchestrator
  profiles/profiles.json    profiles: ids, names, descriptions, the default (no secrets)
  profiles/<id>/            a profile's Pi agent dir: its own auth.json (0600), links to ~/.pi/agent
  agents/<id>/
    agent.json            name, alias, purpose, project dir, model, thread models, limits, profile, state
    schedules.json
    needs-you-history.json  how the last 200 needs-you items ended (resolved or dropped, with your answer)
    drive/                  AGENTS.md  THREADS.md  NOTES.md  DIGEST.md  digest.json  skills/  reports/  handoffs/
    threads/<thread>.json   per-thread metadata: state, model, worktree, usage, last reply
    sessions/<thread>.jsonl Pi session files of the agent (<id>-agent) and its threads (<id>-<n>)
    pending/<thread>.json   messages not yet inside a Pi process (so none is lost on a crash)
  worktrees/<agent>/<thread-slug>/    thread git worktrees (or scratch directories)
  deleted/<id>-<timestamp>/             a deleted agent's directory
```

Notes:

- Session files are ordinary Pi sessions; `helm open <thread>` or `pi --session <file>` reads them.
- **The logs have a size limit.** When `events.jsonl` passes 32 MB, `helmd` keeps its newest
  8 MB (tens of thousands of events) and moves the rest to `events.1.jsonl`, replacing the
  previous one; `routing.jsonl` does the same at 8 MB, keeping 2 MB; `run/helmd.log` is copied to
  `helmd.1.log` and emptied at 10 MB. So each stays below about twice its limit. A Orchestrator that was
  closed so long that the events it missed were compacted away says so and lists what is open
  instead of replaying. The `.1` files are for you; Helm does not read them, except that the
  usage ledger reads classifier calls out of `routing.1.jsonl` when `routing.jsonl` was compacted
  before it got to them. `usage.jsonl` has no such limit: it rewrites itself to one line per
  session file when it passes 4 MB.
- `routing.jsonl` and the sessions contain your messages and your code's content; keep the
  directory private (the socket is created `0600`, and `run/` is `0700`).

### Syncing state between machines (`helm state`)

`helm state init [--remote <url>]` makes `~/.helm` the checkout of a private git repo, `helm state
clone <remote>` joins one on another machine, and `helm state sync` commits, merges and pushes.
Only what travels is tracked (agents, profile definitions, leases, machine records, attachments,
`config.json`, `routing.jsonl`); logins (`auth.json`), `config.local.json`, `machine.json` and
the runtime files never are.

With a remote, `helm state init` also takes the lease of every agent in the home, and `helm state
clone` fetches the leases: a machine runs only the agents it holds. An agent nobody holds runs
nowhere until a machine takes it with `helm lease claim <agent>` (or `--all`, for every free one);
an agent you create runs on the machine you created it on.

- **Merges.** Helm registers two merge drivers in the repo's `.git/config` (on init, clone and
  every sync) and names them in `.gitattributes`: JSONL files (sessions, work logs, the routing
  log) keep both machines' entries, each once, identified by entry `id`; JSON stores under
  `agents/` (digest, tasks, questions, threads, schedules, …) merge key by key and record by
  record id, and a value both machines changed goes to the side with the newer timestamp. A git
  without those drivers configured falls back to its line merge, which stops with a conflict
  instead of losing anything.
- **Which agents a machine holds.** Each machine checks out a sparse set: an agent whose
  profile's machine policy does not allow this machine (and that profile's `.private.json`) is
  not checked out; an agent whose `agent.json` or profile cannot be read is left out too. `helm state status`
  lists what is left out and why.
- **This is not isolation.** The sparse set only keeps files off the disk; git still fetches
  every object, so anyone with the checkout (or the remote) can read an excluded agent's
  transcripts. When agents must really be kept apart (an employer's work on a personal
  machine), give them their own state repo on a separate remote that the other machines cannot
  read.

### Running an agent on several machines

With a state repo on a remote, any of your machines can run an agent, one at a time: the machine
that holds the agent's **lease** runs it; the others see it (transcripts, Drive, tasks after a
sync) but do not run it, and a send there is refused with the holder's name.

| `helm machines [list]` | machines Helm knows of: this one, lease holders, profile policies |
| `helm machines rename <name>` / `purge <machine>` | rename this machine (its id stays) / forget another |
| `helm lease [status] [agent] [--no-fetch]` | which machine runs which agent |
| `helm lease claim [--all \| <agent>…]` | take free leases for this machine (never one another machine holds) |
| `helm agent handover <agent> --to <machine> [--interrupt] [--timeout s]` | release it here for that machine |
| `helm agent acquire <agent> [--force]` | take it on this machine (`--force`: its holder's lease expired) |
| `helm profile policy <profile> [--allow m1,m2 \| --local-only \| --any]` | which machines may run its agents |
| `helm secrets [status] \| list [provider] \| test <ref>` | secret providers on this machine |

**Moving an agent.** On the machine that runs it, `helm agent handover cantrip --to retro`:
running turns pause at their next step (`--interrupt` stops them now), each thread's
uncommitted work is committed as `wip:` and its branch pushed to the project's remote, waiting
messages are saved, state is synced and the lease released. Then on retro, `helm agent acquire
cantrip`: Helm syncs, checks that the profile allows retro and that its secrets and logins are
ready here (before taking the lease), recreates each thread's worktree from its pushed branch
(a worktree left on retro from an earlier visit is fast-forwarded), points the sessions at the new
paths, and resumes the paused threads with a `[helm]` note that they moved and where they now
work. A thread whose old worktree on retro has changes of its own stays blocked with the reason.
The app does the same with **Switch here** on an agent another machine holds.

On a machine that only views the agent, `helm agent acquire cantrip` (or **Switch here**) asks the
holder to hand it over instead: the holder releases it as soon as the agent is idle, and this
machine takes it, usually within ten seconds. If the holder does not answer within a minute (it is
offline) or stays busy, you get a one-line error; the request stays open, and the app offers to
wait longer or to take the agent over once the holder's lease expires.

A project is found on the new machine by its remote: map it in `config.local.json` when the
checkout lives elsewhere there (`"projects": { "github.com/you/cantrip": "/srv/code/cantrip" }`).
A project without a remote cannot carry its thread branches; handover warns, and those threads
have to start again.

If the holder is gone (a laptop asleep), its lease expires 15 minutes after its last heartbeat;
then `helm agent acquire <agent> --force` takes it. Work the old holder did not push stays there.

**Keeping agents off a machine.** A profile's machine policy (`helm profile policy work --allow
work-mbp`) keeps its agents, and the profile's description, secret refs and logins, off every
other machine's checkout, and handover and acquire refuse a machine it does not allow. This is
not isolation (see above).

**Secrets.** A profile names secrets by reference, never by value (`op://Helm/Anthropic/key`);
each machine says in its `config.local.json` how to resolve them:

```json
{ "secrets": { "providers": { "op": { "account": "you.1password.com" } } } }
```

On a Mac, `op` goes through the 1Password app (Settings → Developer → Integrate with 1Password
CLI); a locked app makes acquire refuse with "unlock 1Password". `helm secrets` shows each
provider's state, `helm secrets test <ref>` resolves one (it prints only the length).

**A headless Linux machine** (for example retro):

1. Install Node 24+, Pi and git; clone Helm; `helm state clone <remote>`.
2. Run helmd as a service: `helm daemon install-service --now`, then `loginctl enable-linger
   $USER` so it keeps running after logout.
3. For 1Password, create a service account with read access to a vault for Helm (service
   accounts cannot read Private vaults), put its token in a `0600` file and point
   `config.local.json` at it: `"op": { "serviceAccountTokenFile": "/home/you/.config/helm/op-token" }`
   (or set `OP_SERVICE_ACCOUNT_TOKEN` in `$HELM_HOME/helmd.env`).
4. Make the subscription logins a profile lists (`helm profile login <profile>`): logins never
   travel, since their refresh tokens rotate.
5. Map the projects (`projects` in `config.local.json`), allow the machine in the profiles that
   should run there, and check with `helm doctor`, `helm secrets` and `helm machines`.
6. For `helm send` (below), have a C compiler and make (`build-essential` on Debian and Ubuntu):
   helmd builds its transfer sidecar with cargo on the machine the first time, a few minutes.

### Sending files between machines (`helm send`)

With a state repo on a remote, your machines send each other files directly, peer to peer
(encrypted, through NATs; a public relay only when no direct path is found). Nothing goes
through the state repo but a small offer, and nothing needs Tailscale or SSH.

```sh
helm send ~/.helm/voices/me retro     # on the Mac: offer your voice to retro
helm inbox                            # on retro: offers waiting here
helm accept 20261201t101500-3fa9c1    # fetch it; it lands in ~/.helm/voices/me/
```

| Command | What it does |
|---|---|
| `helm send <path> <machine>` | Offers a file or directory to a machine (by name, as `helm machines` lists it). A directory under `~/.helm/voices/` goes as a voice. Prints the offer's id. |
| `helm inbox [--all]` | Offers waiting on this machine; `--all` lists every transfer both ways, with its state. |
| `helm accept <id> [--replace]` | Fetches an offer. A voice lands in `~/.helm/voices/<name>/` (refused when you have one by that name, unless `--replace`); anything else in `~/.helm/inbox/<from>/<id>/`. |
| `helm dismiss <id>` | Rejects an offer without fetching it. |

A new offer shows in the feed ("mac sent voice me (3 files, 48 MB)"), and the sender's feed
says when it arrived or failed. Offers expire after 7 days. An interrupted fetch resumes: what
came over already is not fetched again. Each machine only serves the machines in your state repo
and the receivers of its own open offers. The first send or accept on a machine from a checkout
may wait a few minutes while helmd builds its transfer sidecar (`helm-iroh`; the log is
`~/.helm/run/helm-iroh-build.log`); `helm inbox --all` shows its state. On macOS the firewall
may ask once whether `helm-iroh` may accept incoming connections: allow it, or transfers fall
back to the relay.

## Troubleshooting

Start with `helm doctor` (shell) and `/helm-doctor` (in Orchestrator). `helm doctor` checks the
environment without starting anything: Node for the CLI and for `helmd` (24+), the `pi` found and
its version, the extension file, `config.json` (with warnings), the socket path length and mode,
whether `helmd` answers, each configured model against `pi --list-models`, and classifier
credentials. A healthy fresh install is the output in the README. A broken config looks like:

```console
$ helm doctor
…
! config                  /tmp/hd.3Yh8/config.json: config.json: ignoring limits.maxRunningThreads (wrong type or out of range)
…
✗ model thread trivial      anthropic/claude-haiku-9 is not in `pi --list-models` (unknown model or no credentials)
! classifier credentials  none (cloudflare-workers-ai (not_ready)): every message escalates to the Orchestrator model
```

(`helm doctor --json` prints `{ "ok": …, "checks": […] }`.) It exits 1 on any `✗`.

`/helm-doctor` runs inside Orchestrator and reports what Orchestrator itself sees:

```text
Helm doctor
mode: tui · HELM_HOME /tmp/hd.CQ3y
connection: connected · socket /tmp/hd.CQ3y/run/helm.sock
helmd 0.1.0 pid 84258 · up 1s · events head 1
agents 3 · threads 10 · running 6 · processes 0
router: minConfidence 0.7 · minMargin 0.2 · timeout 3000 ms
dispatch: events cursor 1
classifier: none available; messages without an @address go to the Orchestrator model
  cloudflare-workers-ai/@cf/cloudflare/clef-flash: no-credentials
  cloudflare-workers-ai/@cf/cloudflare/clef: no-credentials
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
| Widget says `offline` or `reconnecting · as of …` | `helmd` is down after a crash. Orchestrator tries to start it again before every reconnect; `helm daemon start` and `helm daemon logs` otherwise. After it is back, `/reload` redraws. |
| Widget says `helmd stopped · … · helm daemon start` | Someone ran `helm daemon stop`. Nothing runs until `helm daemon start` (or quitting and reopening Orchestrator). |
| `helm status` says "helmd is not running" | It is not running, and looking does not start it. `helm daemon start`. |
| Every message, even obvious ones, is slow and goes through the Orchestrator model | No classifier (the default). Address agents with `@alias`, or [set one up](#the-clef-classifier-through-cloudflare-ai-gateway). `/helm-doctor` says which candidate is missing credentials. |
| A message went to the wrong agent | `/reroute <agent>`. To prevent it: address it, sharpen the agents' purposes (ask Orchestrator to update them), and let the classifier learn from corrections. |
| `/agent new … --dir code/x` fails: "projectDir must be an absolute path (or start with ~/)" | A relative path. Write the full path or start it with `~/`. |
| The Orchestrator model says it cannot run a command or call a tool from my setup | By design: it may only read and search files and use Helm's tools. Send the work to an agent. |
| `helm worktrees --remove` removes nothing | Each entry says why: the thread is still active, its branch is not merged, or the worktree has uncommitted or untracked files (often a tool cache such as `.pi-lens-probe-home/`; delete it and retry). |
| An agent answered "(the agent ended its turn without a reply; …)" or an empty reply | The model ended a turn with tool calls only (seen on Haiku). `helm digest <agent>` shows its state; ask again. |
| A thread shows `✗` / state `error` | A provider error after Pi's retries (for example `overloaded (529)`), a crash, or a timeout. Nothing restarts it automatically: send it (or its agent) a message. Details: `/thread <id>`, `helm threads <agent> --state error`, `helm daemon logs`. An agent's own error also shows a notice "stopped with an error … Send it a message to retry." |
| Work is slow, threads show `idle (queued)` | You are at `limits.maxRunningThreads`. `helm status` shows "waiting". Raise it, or wait. |
| `thread_start` fails with "has 12 threads (limit 12)" | Archive finished threads (or ask the agent to), or raise `limits.maxThreadsPerAgent`. |
| A thread is stuck in `needs_input` | It asked its agent; the agent may have passed it on as a needs-you item. Answer it, or message the thread in `/helm`. |
| The agent keeps waking itself and spending | See the loop guard under [Threads](#limits-queues-and-guards); look at `helm daemon logs`; stop it with `/to <agent> !interrupt stop what you are doing`, or select it in `/helm` and press `s`. |
| My config change did nothing | `helmd` reads config at start: `helm daemon stop`, then `helm`. Existing agents keep their settings; use `/agent set`. `helm doctor` (and `helm`) print warnings for values of the wrong type, out of range, or under unknown keys. |
| `git worktree` errors, `branch already exists` | Helm picks a free name itself, so this comes from your own git commands. `helm worktrees` shows Helm's; `git worktree prune` after deleting directories by hand. |
| `helm send` says a word "looks like an option" | A word starting with `-` inside the message. Use `helm send <agent> -- <text>` or pipe the text through `-`. |
| Lines like "MCP servers need attention" appear in Orchestrator | That is Pi, from your own MCP setup, not Helm. |

Where to look: `helm daemon logs -f` (the supervisor logs every child start, crash and
decision), `~/.helm/routing.jsonl` for routing, `/thread <id>` and `/helm` for what a thread
did, the session files for everything.

If you need to report a problem: `helm doctor --json`, the last lines of `helmd.log`, and
the `routing.jsonl` record for the message.

## Approvals and questions from MCP servers

When an MCP server needs an approval or an answer, it shows up in needs-you like any other item. For an approval, open the link, approve in the browser, and answer in Helm; the call continues once the server accepts. Declining ends the request. Items expire and disappear if the thread ends or helmd restarts.

## Computer use

A thread can use your Mac (apps, and your logged-in Chrome) through
[cua-driver](https://github.com/trycua/cua), for example to attach a video to a pull request
comment. It is off until you turn it on per agent, and every use asks you first.

1. Install cua-driver once (Helm is tested with 0.82.1) and give CuaDriver.app Accessibility
   and Screen Recording in System Settings. `helm computer status` prints the exact commands;
   when a thread needs it and it is missing, Helm proposes them as a command card.
2. `helm computer enable board` gives Board and its threads the `computer` tools from their
   next run (`helm computer disable board` takes them away). Only you can do this.
3. When a thread first wants the computer, a card appears in needs-you: **Allow for 15 min**
   or **Deny**. Allowed, the thread holds the screen for 15 minutes or until its run ends;
   denied, it does not ask again in that run. One thread at a time: another one is told the
   computer is busy.
4. While a thread holds it, a strip over the composer says who and until when. **Stop** (or
   `helm computer stop`) ends it at once and revokes cua-driver's sessions.

The thread sees your screen and acts as you in your apps; screenshots go to the model
provider. Allow it for work you would watch.

## Known limits

Most were found by the people who built Helm and are open. None is hidden by the interface, so
you may meet them:

- **The Clef classifier has never answered a live request**, and the authenticated-gateway header
  has never been sent to Cloudflare (see [setup](#the-clef-classifier-through-cloudflare-ai-gateway)).
  Routing without it, by `@address` and the Orchestrator model, is the verified path.
- **Only Anthropic models, and only macOS, have been run end to end.** Verified live: Orchestrator
  (Sonnet 5.5, Haiku 4.5), Opus 5.5 agents and threads, Haiku 4.5 agents for one small task,
  on Pi 1.5.2, 1.6.0 and 1.8.0. Other providers, Linux and Windows are untested; the daemon uses a Unix
  socket and `git`.
- **Threads are not sandboxed** and load your whole Pi setup; see [What threads can do on your
  machine](#what-threads-can-do-on-your-machine).
- **Weaker agent models** (Haiku 4.5) disobey reserved decisions and over-report more than Opus;
  the prompts were tightened after those runs and re-tested once. An agent forwarding a thread
  question to you (`ask_agent` → needs-you) was not run on Opus.
- **`helm open` on a thread that is mid-turn aborts the turn.** If it was an agent reading a
  thread report, the report is in its session but it never acted on it.
- **An agent's turn that neither answers you, nor changes its needs-you list, nor asks a
  question stays out of Orchestrator.** So "merged" after you approve a merge may appear only in
  the digest and widget. Questions are shown, and agents are told to file them as needs-you
  items too.
- **A message you send while an agent is busy joins its current run**, and the run's last reply
  is shown as the answer to everything it took in. Usually that reply was written after the
  agent read your message; with unlucky timing (a message arriving as the run ends) the reply
  shown under it may have been about something else. Ask again if it does not fit.
- **`helm_route` can refuse more often than needed.** Escalations the Orchestrator model answers itself
  without routing stay open, and a later routing call without a message id is then refused (the
  refusal lists the ids).
- A retry of exactly one kind of send, one that Pi refused, after a `helmd` restart, could
  deliver it twice.
- Orchestrator's footer status keeps the last routing line (`→ API · started`) after `/reroute`.
- `helmd` is not a login service, and desktop notifications come from the Helm app: with the app
  closed, nothing notifies you.
- Worktrees hold tracked files only; `THREADS.md` has to say how to set one up. Tool caches your
  extensions leave in worktrees keep `helm worktrees --remove` from removing them until you
  delete the caches.
