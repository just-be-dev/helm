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
2. [Dispatch](#the-dispatch)
3. [Routing](#routing)
4. [Captains](#captains)
5. [Crew threads, worktrees and branches](#crew-threads-worktrees-and-branches)
6. [The digest, the widget, and `/helm`](#the-digest-the-widget-and-helm)
7. [The `helm` command](#the-helm-command)
8. [Configuration](#configuration)
9. [Models and cost](#models-and-cost)
10. [Compaction](#compaction)
11. [The Clef classifier through Cloudflare AI Gateway](#the-clef-classifier-through-cloudflare-ai-gateway)
12. [What keeps running when Dispatch is closed](#what-keeps-running-when-the-dispatch-is-closed)
13. [Resetting and uninstalling](#resetting-and-uninstalling)
14. [State on disk](#state-on-disk)
15. [Troubleshooting](#troubleshooting)
16. [Known limits](#known-limits)

## How the pieces fit

| Piece | What it is |
| --- | --- |
| **Dispatch** | The one Pi session you type in, started by `helm`. Pi plus the Helm extension in the `dispatch` role. |
| **Router** | Not an agent: a function inside Dispatch that decides, for every message you type, which captain gets it. |
| **Captain** | A long-lived Pi session (`captain` role) that owns one area. It plans, starts crew threads, reads their reports, keeps a digest, and talks to you only when it must. It is told not to do project work itself. |
| **Crew thread** | A full Pi session (`crew` role) a captain started for one piece of work, usually in its own git worktree. It has your normal Pi tools, skills and MCP servers. |
| **Drive** | A captain's folder of rules, notes, digest and reports (`~/.helm/captains/<id>/drive/`). |
| **Digest** | Per captain: a one-line headline, what needs you, what is in progress, what is done. The widget is the roll-up of all of them. |
| **Helm app** | Optional native window (`app/`, Rust + Rune): the Dispatch chat, captains, digests and threads. helmd runs its Dispatch (see [The Helm app](#the-helm-app)). |
| **`helmd`** | A background Node process that owns every thread and all state, and runs one `pi --mode rpc` child per thread that has work. Dispatch and the `helm` command are its clients. |

`helmd` is started on demand and keeps running when you close Dispatch. That is what lets
captains work while you are away, and it is why `helm daemon stop` exists. Each thread is an
ordinary Pi session file, so nothing is hidden: you can read any of them, or take one over with
`helm open`.

## Dispatch

Dispatch was called "the bridge" before. The old names still work, so an existing install carries
on: a Helm home with `~/.helm/bridge/` and no `~/.helm/dispatch/` keeps using `bridge/` (its
session, `launch.json`; nothing is moved), config keys `models.bridge`, `models.bridgeThinking`,
`pi.cacheRetention.bridge` and `compaction.bridge` are read when the new key is absent (the file is
not rewritten; `helm doctor` lists an old key that a new one overrides), `helm bridge status|stop`
is `helm dispatch`, and helmd accepts the role `bridge`, the `bridge.*` methods (answering with
`bridge.event`) and `HELM_BRIDGE_HOSTED`, so an app or terminal from before the rename keeps
working across a live reload.

`helm` (no arguments) starts `helmd` if needed and runs this, in `~/.helm/dispatch`:

```sh
pi --session-dir ~/.helm/dispatch/sessions --continue [--model <models.dispatch>] [--thinking <models.dispatchThinking>] \
   -e <helm>/src/extension/index.ts <pi.extraArgs> <anything after "helm --">
```

with `HELM_ROLE=dispatch` in the environment. Consequences:

- **One Dispatch thread.** `--continue` resumes the newest session in Dispatch's session
  directory, or creates the first. Running `helm` twice gives the same conversation. If you type
  `/new`, Pi's usual new-session command, Helm asks first ("Start a new Dispatch thread?"): the new
  thread becomes the one `helm` opens from now on, captains are unaffected, and their open
  needs-you items are listed again in the new thread. `/compact` shortens a long thread instead.
- **It is your Pi.** Your extensions, skills, prompt templates and MCP servers load in the
  Dispatch as in any Pi session (and so does your Pi default for thinking level, which was `high`
  on the machine this was tried on; see [`models.dispatchThinking`](#configuration)). Extra Pi
  arguments go after `--`: `helm -- --offline`.
- **Model.** `models.dispatch` is passed as `--model` only when the Dispatch session is new or the
  configured value changed since the last launch (remembered in `~/.helm/dispatch/launch.json`).
  Otherwise Pi restores the session's own model, so a `/model` switch made in Dispatch sticks.
  The same holds for `models.dispatchThinking`.
- **What the Dispatch model may do.** It is told to route messages and manage captains, and not to
  do project work, and it gets an **allowlist** of tools: Pi's `read`, `grep`, `find` and `ls`,
  and Helm's `helm_route`, `helm_captain_create`, `helm_captain_update`, `helm_captain_archive`,
  `helm_status`, `helm_digest` and `helm_thread_read`. Nothing else: no shell, no edits, and none
  of the tools your extensions or MCP servers add (subagents, codemode, `ctx_execute`, …). The
  list is set when Dispatch starts, set again before every model run (MCP servers connect
  after start-up and add their tools then), and a call to any other tool that still gets through
  is blocked. Your extensions still load in Dispatch and can add text to its prompt (the
  model may say a tool is "mentioned but not callable"); they just cannot be used by its model.
  It only gets a turn when the router could not decide (see [Routing](#routing)) or when the
  message is about Helm itself ("what's going on?", "rename the API captain").
- **Commands.** `/captain`, `/to`, `/reroute`, `/digest`, `/helm`, `/thread`, `/activity`, `/needs`, `/helm-doctor`,
  `/recent`, `/costs`. Each is described below. They run without a model turn, and their output is not added to the
  Dispatch model's context.
- **Missed events.** Dispatch remembers the last event it showed. When you open it again it
  catches up from `~/.helm/events.jsonl`: up to four missed items are shown one by one, tagged
  "while you were away"; more than that become one summary per captain. A brand-new Dispatch
  session starts at the present instead of replaying history, and lists open needs-you items.
  So does a Dispatch that was closed so long that `helmd` has compacted the events it missed (see
  [State on disk](#state-on-disk)); it says so.
- **What appears in the thread.** Messages the router sent (with a routing line), a captain's
  reply when it answers something you sent, when its needs-you list changed, or when it asks a
  question (a sentence ending in `?`, for example "Want me to start a fresh thread to retry?"
  after a crew thread crashed), `⚑ <captain> needs you` blocks (each item with its options while
  it is open, and as it stands now once it is not: see [Needs you](#needs-you-answering-in-place)),
  a quiet `↩ You answered <captain>: <choice>  ⚑ above` line when you answer (in `/needs`, the
  Helm app or with `helm answer`), and notices (a captain stopped
  with an error, helmd restarted and interrupted some threads, a send failed), and one short
  line per crew thread event: `▸ Board started board-4 "Upgrade the date picker"`,
  `✓ board-4 "Upgrade the date picker" finished (12m, $1.84): <start of its report>`,
  `✗ … failed: <error>`, `? … is asking Board: <question>`. These lines are entries: they never
  reach the Dispatch model's context, never start a turn, and are not replayed after Dispatch was
  closed. **Questions a captain hands to crew** are followed up: when a captain answers your
  message by starting or messaging a crew thread ("checking with a crew thread"), Helm keeps your
  message open, and the captain's later answer, written when the crew reports, shows in the
  thread as its reply to that message (`Board (answers "…")`). In the Helm app the card reads
  *waiting on crew* with the threads and how long it has been, then *answered*, and moves to the
  bottom when the answer lands. A question closes when answered, when the captain answers a
  newer message of yours and its crew is done, or after three days. Other captain activity
  (reading crew reports, updating notes) stays out of the thread;
  what a running thread is doing right now shows in the [activity widget](#live-activity-the-activity-widget-and-activity),
  not in the thread. Captains are told to put every question for you into a needs-you item as well, so the
  widget and `/digest` stay the one place to look.

## Routing

Every message you type in Dispatch goes through the router, which decides in this order. The
first step that decides wins.

1. **Slash commands** run first; they are Pi's, not routed.
2. **Explicit address**: `@captain …`, or `captain=Name …`. A message that mentions two or more
   captains at the start of sentences or lines is [split](#one-message-for-several-captains)
   between them.
   (A message addressed this way also ends step 3's follow-up, below.)
3. **Follow-up to Dispatch's own question**: when the Dispatch model's last reply ended with a
   question ("Should I make the directory first?") less than 30 minutes ago, your next
   unaddressed message goes to the Dispatch model, not a captain: "Yes" answers Dispatch. The
   classifier still runs and its scores go into the hint, so "Yes, and also tell Helm X" can be
   split: Dispatch acts on the yes and forwards X (`helm_route_split`). One message uses the
   question up. A captain's question does not set it (those replies are matched to the captain
   by the classifier, which knows who spoke last).
4. **Classifier**: one fast model call that scores the captains. Only used if one is set up
   ([setup](#the-clef-classifier-through-cloudflare-ai-gateway)).
5. **Escalation**: the Dispatch model takes the turn and decides, with a hidden hint describing why
   the router didn't.

A wrong confident route costs you more than a question, so every doubt escalates.

### 1. Explicit address

```text
@api add a --verbose flag
@api: add a --verbose flag
captain=API add a --verbose flag
captain="Warp agent" add a --verbose flag
```

- **A mention anywhere** addresses the message too: `can you ask @api to add a --verbose flag`
  goes to API as typed (the mention stays in the text; only a leading address is removed). It
  counts at the start, middle or end, after punctuation or a newline, and inside brackets
  (`(cc @api)`). Not in an email (`me@api.dev`), a URL, a path, or backticks/code blocks. A
  mid-text `@word` that fits no captain is plain text and creates nothing. Mentions of **two or
  more different captains** mid-text (`tell @api that @docs is done`) go to the Dispatch model,
  which sends it to one, splits it, or asks: such a mention is often only a reference. Sentence-
  or line-start mentions still [split](#one-message-for-several-captains) right away.
- **Mentions popup.** Typing `@` at the start of a word anywhere in a message (the terminal Dispatch's editor, and the
  Dispatch pane of the [Helm app](#the-helm-app)) lists the active captains: `@handle`, name, and
  headline or purpose. It filters as you type (start of the alias, id or name, a word of the
  name, then looser matches) with the best match selected; Tab or Enter inserts `@handle `
  (the alias, else the id, which always resolves exactly), ↑/↓ move, Esc closes it. When what
  you typed names no captain, the last row reads `Create captain “name”`: sending creates it
  (below). A name that belongs only to an archived captain shows `@name (archived)` instead.
  In the terminal, Pi's `@file` completion still works: the captains come first and the matching
  files follow them; an `@` glued to a word (`me@x`), inside backticks, or a path (`@src/…`)
  completes files only. Under the app's composer a hint says where the message goes:
  `→ API`, `creates captain “name”`, or `mentions API, Docs: Dispatch decides`. The list comes from helmd (`captain.list`,
  refreshed at most every 3 s while you type); without helmd only files are offered.
- Matching is case-insensitive. An exact **alias**, **id** or full **name** wins outright;
  otherwise the **start of the name** (two characters or more) or a **whole word** of the name
  matches. So `@warp` finds "Warp agent".
- If more than one captain matches, the TUI asks "Which captain?" (Esc cancels and puts your text
  back in the editor). Without a UI, the message escalates.
- An `@name` or `captain=Name` that names no captain **creates that captain** and sends it your
  message as its first task; a notice in the thread says so. Its purpose starts as a placeholder
  ("Created on demand…" plus your first message), so tell Dispatch what it owns ("release-notes
  owns the changelog and release notes") and it sets the purpose the router uses. Only a word that
  matches nothing creates: if it fits several captains you pick one, and if it matches an
  archived captain the message escalates and you are told to unarchive it. `@types/node` and
  `@board's` are not addresses (the token must end at a space, `,` `:` `;` `!` `?` or the end).
- `@api` with no text sends nothing: you get "Not sent: nothing to send to API" and your text
  back in the editor.
- Archived captains are not routable.
- Images go with the message: `@board` plus a screenshot sends both to Board, and `@board` with
  only an image sends just the image. See [Images](#images).

### One message for several captains

Address several captains in one message and each gets its part:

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
- **It takes two different captains.** Mentions of one captain only (`@board fix it.\n@board
  test it.`) are a normal address. Names match as an address does (alias, id, name, start of
  the name, a word of it); a name that fits several captains cancels the split, and the message
  goes on as a normal address (which asks "Which captain?").
- **Segments.** Each part runs from its mention to the next splitting mention of a *different*
  captain; repeating the same captain keeps the text in its part. Two separate segments for one
  captain are joined into one part. Text before the first mention is a shared preamble added to
  the front of every part. A mention with nothing after it gets no part.
- **Unknown names create captains**, as a leading `@name` does, with its part as the first
  message.
- **Modes.** `!steer` or `!queue` right after a mention set that part's mode
  (`@board !steer stop. @docs note it.`). From an RPC host, a mode before the first mention
  applies to every part that has none (in the terminal a line starting with `!` is a shell
  command). `!interrupt` is not available in a split; use `/to`.
- **What each captain receives.** Its part, framed: "You were addressed in a message that also
  went to Docs. Do only your part; that captain handles the rest.", then "Your part:" and the
  part, then "Full message, for context:" and your whole message.
- **Automatic split.** A message with no mentions can be split too. When it would escalate
  anyway (no captain is confident) and the classifier scores two or more captains at least
  `router.splitMinScore` each (default **0.3**), the Dispatch model is asked whether it holds
  separate requests. It then calls `helm_route_split` with each captain's part (sent at once,
  framed the same way), or routes it to one captain with `helm_route`, or asks you. A confident
  route is never split, so this adds no model call. Set `router.splitMinScore` to `0` to turn
  it off; above 0.5 it can never fire. Even without a classifier, the Dispatch model may split
  an escalated message on its own when it clearly holds separate requests.
- **What you see.** Your message once, then one routing line per part with its excerpt:
  `→ Board · part 1 of 2 · addressed` and `"fix the modal wrap on narrow screens."`, then
  `→ Docs · part 2 of 2 · addressed`. Replies to the message say which part they answer and how
  many captains have replied: `Docs (part 2 of 2; 1 of 2 replied)`.
- **A part that cannot be sent** (for example helmd refused it) gets a notice: "Part 2
  of 2 did not reach Docs (…). The other parts went. To send it: /to Docs …". If no part could be
  sent, the message escalates.
- **Moving one part**: `/reroute 2 ops` (or `#2`) moves part 2 to Ops; see
  [Steering after the fact](#steering-after-the-fact).
- **Records.** `routing.jsonl` gets one decision per part, all with the message's id, plus
  `part` (1-based), `parts` (how many) and `message` (the whole text); `text` is the part. The
  classifier's cost is counted once per message.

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

For a message with no address, when at least one captain exists and it has text, the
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

### 3. Escalation to the Dispatch model

The Dispatch model takes the turn. It gets a hidden hint with the reason, the classifier's
probabilities if there were any, and every captain's purpose, headline and open needs-you items.
Reasons:

| Reason | Meaning |
| --- | --- |
| no captains | None exist yet; it offers to create one, or creates one if you asked. |
| classifier unavailable | No classifier, no credentials, error, or timeout. |
| low confidence | Below `minConfidence`, or within `minMargin` of the runner-up. |
| helm / unclear | The classifier said about Helm itself, or couldn't tell. |
| ambiguous address | `@x` matches several captains and you did not pick (no UI). |
| mentions | No leading address, and the message mentions two or more different captains mid-text. |
| unknown captain | `captain=Name` names nobody. |
| images | Images with no text and no address: nothing to classify. The model sees them and `helm_route` sends them on. |
| send failed | The router picked a captain but delivery failed (you get a warning too). For a split message: no part could be sent. |
| split | Two or more captains each scored at least `router.splitMinScore`: the message may hold separate requests (see [One message for several captains](#one-message-for-several-captains)). |
| helmd unavailable | Helm cannot reach `helmd`. |

The model then either calls `helm_route` (shown as `→ API  Dispatch model`), asks you a short
question, answers a status question itself, or creates a captain. `helm_route` ends its run, so
a routed escalation costs one model call. Your message appears once, as your own message; a quote
of what was sent is added only if the model reworded it.

Cost note: with no classifier, **every unaddressed message is one dispatch-model turn**. Addressing
with `@alias` is free. See [Models and cost](#models-and-cost).

### The one-call router

`router.mode` (`current` by default) switches on helmd's one-call router, the first phase of
[docs/proposals/dispatch-routing.md](proposals/dispatch-routing.md). It handles messages with
no `@address`, mention or `/to`. helmd makes one model call (`router.model`, else
`models.dispatch`), with no tools and no session. The call gets every captain's purpose, headline,
open needs-you items and recently finished work, plus the last few turns and recent `/reroute`
corrections. The model answers a captain, `unclear`, or `new`.

- `shadow`: routing works as before (classifier, then the Dispatch model). The router runs on
  the side and logs a `suggestion` record to `routing.jsonl` for each message.
  `helm routing report [--range today|7d|30d|all] [--json]` compares those records with where
  the messages went. It counts agreement, `unclear` answers, wrong captains, latency and cost.
  A `/reroute` counts as the correct answer.
- `direct`: the router decides, and the classifier is skipped. When the model says `unclear`
  (or its call fails or times out), the message goes to the captain you last wrote to within
  `router.stickyMinutes`. That route is marked **guessed** (`→ Board · guessed`), and the
  app's card offers *Move…*, which fills in `/reroute`. With no recent captain, Helm asks you to
  pick one. `new`, or no captains at all, goes to the Dispatch model, which creates a captain.

### Images

You can send images to a captain from either Dispatch. They travel with your message wherever the
router sends it (an `@address`, the classifier, `/to`, a captain created on demand, or Dispatch
model's `helm_route`), and the captain's model gets them as images in your message.

- **Terminal (`helm`).** Paste a screenshot with **ctrl+v** (Pi saves the clipboard image to a
  temporary file and puts its path in the editor), or drag an image file onto the terminal (it
  inserts the path). Any path in your message that names a PNG, JPEG, GIF or WebP file is read
  as an attachment: `@board the header overlaps /tmp/shot.png` sends Board "the header overlaps
  [image: shot.png]" with the image. Quoted paths, `~/…`, backslash-escaped spaces and
  `file://` URLs work; a path that is no readable image stays text. The routed line shows
  `🖼 1 image · shot.png 1280×720`.
- **Helm app.** Paste with **⌘V** (a screenshot, an image copied in a browser, or image files
  copied in Finder) or drop image files on the composer. They wait above the field as thumbnails;
  × removes one, a click opens it larger. Send with or without text. In the transcript your
  messages show their images; click one to see it larger.
- **Images alone**, with no text and no address, go to the Dispatch model, which sees them and asks
  or routes. `@board` plus an image is enough to send it to Board.
- **Limits** (`attachments` in config.json): at most 8 images per message, 10 MiB each and
  24 MiB together, PNG, JPEG, GIF or WebP (checked by content). helmd refuses a message over a
  limit and sends nothing; the app checks the same defaults before sending.
- **Storage.** helmd keeps each image once in `~/.helm/attachments/<sha256>.<ext>`; events and the
  routing log hold only references. Nothing deletes them yet; removing the folder while helmd is
  stopped is safe (a message that still waited for an image says it is gone).
- The classifier reads only your text, and captains cannot pass images on to crew threads yet.

### Steering after the fact

- **`/reroute <captain>`** moves your last message to another captain. `helmd` resends it with
  the delivery mode it was first sent with, records a correction, and tells the captain it was
  taken from that the message moved away ("stop any work you started for it"). The correction
  goes into the classifier's examples (the last `router.maxCorrections`, default 10). Rerouting a
  message to the captain that already has it does nothing.
- **`/reroute <part> <captain>`** moves one part of a split message (`/reroute 2 @ops`; the
  part number may start with `#`). The new captain gets that part framed with the other parts'
  current captains, the old one is told that part moved away, and the correction records the
  part. A plain `/reroute <captain>` on a split message is refused and lists the parts
  (`1 → Board, 2 → Docs`), and `/reroute 2 …` on a message that was not split says so.
- **`/to <captain> [!steer|!interrupt|!queue] <message>`** sends directly and skips the router
  (logged as step `command`). Use it when `@` is awkward or you need `!interrupt`. Like `@name`,
  `/to` and `/reroute` create a captain that does not exist yet. Reading, changing, archiving or
  deleting one (`/captain show|set|rename|archive|delete`, `helm digest`, `helm captain set`) never
  creates: those still say "no captain".
- **Answering a needs-you item**: open it with `/needs` (or `alt+n`) and answer it there: the
  answer goes to the captain that asked, tied to the item (see
  [Needs you: answering in place](#needs-you-answering-in-place)). Replying in Dispatch still
  works: with a classifier, or with the Dispatch model (which sees every captain's open items in
  its hint), a short "yes" normally reaches the captain that asked. If two captains are waiting
  on you, say which: `@api yes, merge it`.
- **The routing log** is `~/.helm/routing.jsonl`, one JSON record per decision (time, message id,
  your text, step: `command` / `address` / `classifier` / `escalation`, target, scores,
  classifier, and for a split message `part`, `parts` and `message`) and per correction. It contains your messages. `tail -n 3 ~/.helm/routing.jsonl`
  shows what the router did.
- **From a script**: `helm send <captain> <text>` goes straight to a captain without the router
  (and creates the captain when no captain matches the name); see
  [The `helm` command](#the-helm-command).

The routing line under a message tells you how it got there: `→ API  addressed`,
`→ API  clef 0.93`, `→ API  Dispatch model`, plus the mode if it isn't `queue` and `moved from X`
after a reroute, and `part i of n` with the part's text for a split message. In Pi's expanded view of an item (Ctrl+O) the message id is shown too.

## Captains

### Creating, listing, changing

**Project directories.** The directory you give a captain (`--dir`, Dispatch's `projectDir`,
`captain.create` / `captain.update`) does not have to exist: helmd creates it (`mkdir -p`) and says so
("Created ~/Code/shell"; the result carries `projectDirCreated`). `~` is expanded. Refused, with a message:
a path through an existing file, a relative path while there is no projects root, and a directory that
cannot be created (permissions). A bare or relative name such as `shell` or `work/shell` resolves under the
**projects root**: `projects.root` in `config.json`, else `~/Code` when that exists (Settings in the app
and `helm doctor` show the root in use). Dispatch is told this, so "set it up in shell" gives
`<root>/shell` and it never asks you to run `mkdir`. If the directory is deleted later, helmd does not
recreate it (that would hand crew an empty folder instead of your repository): starting crew fails with
"the project directory … no longer exists"; restore it or set a new one with `/captain set`/`captain.update`.

```text
/captain new <Name>: <purpose> [--alias a] [--dir /absolute/path or ~/path]
/captain list [all]
/captain show <captain>
/captain set <captain> [--model p/id] [--thinking level] [--coding p/id] [--simple p/id] [--trivial p/id] [--max-crew n|default]
       [--allow p/id[:maxThinking],…] [--disallow p/id,…] [--allowed p/id[:maxThinking],…|default]
/captain archive <captain>
/captain unarchive <captain>
/captain delete <captain> [--yes] [--worktrees]
```

- `/captain new` with missing parts asks for them (name, "What does X own?", directory). The
  purpose is the router's main signal: write it as what belongs to this captain
  ("Billing service: invoices, Stripe webhooks, the tax export"), not as a slogan.
- `--dir` must be an existing directory, given as an absolute path or starting with `~/` (a
  relative path is refused: "projectDir must be an absolute path (or start with ~/)"). A git
  repository gets worktrees per crew thread; see [Crew threads](#crew-threads-worktrees-and-branches).
- The **id** is derived from the name (lowercase, hyphens, at most 24 characters) and is the
  directory name; it is how crew threads are named (`api-1`). The **alias** is optional, letters,
  digits, `-` and `_`, up to 32 characters, unique across ids and aliases.
- Creating a captain starts it immediately: it receives a setup note and is asked to write its
  rules, plan and first digest. That is a real model turn on the captain model.
- You can also ask for a captain in words. If you said what it is for (and the directory), the
  Dispatch model creates it with no further questions, and if your message was a request for work,
  passes it on as the captain's first task.
- To change a captain's name, alias, purpose or directory, ask Dispatch ("rename the API captain
  to Backend", "the API captain's project is now /Users/you/code/api2"). There is no slash
  command for that. Its model, thinking level, crew models and crew limit are its **settings**:
  change them with `/captain set` (see [below](#per-captain-model-thinking-and-limits)).
- `/captain show` prints purpose, project, settings (model and thinking, crew models, max crew),
  headline, needs-you and in-progress items, crew threads, and the **Drive path**. `/captain
  list` prints one line per captain.
- **Archive** stops the captain's threads (running ones become `stopped`) and hides it from
  routing and the widget. Messages you send to an archived captain are refused ("captain api is
  archived"; `helm send` shows the same error) rather than kept, so nothing piles up unseen;
  `/captain unarchive` brings it back. It's the way to retire a captain without losing anything.
  In the app, archive from a captain's sidebar row (right-click → **Archive captain…**) or its
  Settings page (**Archive captain…**); restore from Settings → **Archived captains** or by
  right-clicking the **Captains** header. See [Context menus](#context-menus-in-the-app).
- **Delete** asks for confirmation (in a non-interactive host, pass `--yes`). It archives all of
  the captain's threads and moves its whole directory to `~/.helm/deleted/<id>-<timestamp>/`,
  so Drive, thread records and sessions can still be recovered by hand; the dialog says so.
  `--worktrees` also removes the crew worktrees, **without** forcing: a worktree with modified or
  untracked files is kept and listed ("Kept 1 worktree with uncommitted or untracked work: …").
  Branches are never deleted.

### The Drive

Each captain has a Drive, `~/.helm/captains/<id>/drive/`, which is also the working directory of
the captain's own Pi process:

| File | Who writes it | What it is |
| --- | --- | --- |
| `AGENTS.md` | Helm creates it from a template; the captain and you edit it | The captain's own rules: which crew model for which work, what needs your approval, preferences. Injected into the captain's prompt on every run. |
| `CREW.md` | same | Standing rules every crew thread of this captain reads at every turn (conventions, how to test, how to report). |
| `NOTES.md` | same (the captain appends with its `notes` tool) | The captain's plan and memory: goal, plan, threads, decisions, open questions. The captain re-reads it after Pi compacts its conversation. |
| `DIGEST.md`, `digest.json` | Helm, from the captain's digest tools | The rendered digest and its source. Don't edit. |
| `reports/` | crew threads (their `report` tool) | Long write-ups; the captain's next report from that thread lists the paths. |
| `skills/`, `handoffs/` | created empty | Reserved. |

The three Markdown files are created once and **never overwritten**. The default `AGENTS.md`
looks like this (adispatchd; the name and purpose are filled in when the captain is created):

```markdown
# API: captain rules

These are your own rules as captain. Helm shows them to you before every run. Change them when
the user tells you how to work, so the instruction outlasts your conversation.

## Crew threads
Pick the `kind` in `crew_start` by the work: `coding` for code changes, debugging, design and
anything that needs judgment; `simple` for documentation, mechanical edits, research and
summaries; `trivial` for lookups, renames, formatting and single commands. Which model each kind
runs on is a setting of yours, shown in your instructions; the user changes it with
`/captain set` (or `helm captain set`), not in this file. Record here how the user wants kinds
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

### Changing a captain's rules

Two equivalent ways:

1. **Tell the captain**, in Dispatch: `@api from now on, never start more than two crew threads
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

- **Models are settings, not rules.** `AGENTS.md` does not list models: which model each crew
  kind uses (and the captain's own model) lives in `captain.json`, is stated in the captain's
  system prompt on every run, and changes with `/captain set`
  ([below](#per-captain-model-thinking-and-limits)). Rules about *when* to use which kind belong
  in `AGENTS.md`. (Captains created before this change have a model table in their `AGENTS.md`
  that does nothing; delete it.)
- The default templates live in `src/extension/captain/templates/` in your checkout. Editing
  them changes the starting rules of **new** captains only.
- Pi also loads context files the usual way. The Drive's own `AGENTS.md` is the captain's
  rules; your global Pi `AGENTS.md` still applies to every thread (it's part of "your Pi").

### What a captain can do

The captain's tools (all talk to `helmd`):

| Tool | Does |
| --- | --- |
| `crew_start` | Start a crew thread: name, a complete task brief, `kind` (`coding`/`simple`/`trivial`) or an explicit `model`, optional thinking level, `worktree`, `baseBranch`, `cwd`. With `taskId` it starts a planned task (title and brief come from the task; a blocked one needs `force`). Every thread runs a task under its own id. |
| `crew_send` | Message a crew thread, `queue` / `steer` / `interrupt`. |
| `crew_read`, `crew_list` | Look at a thread's state, its whole last reply (read from the session, not the 4000-character copy Helm keeps), transcript. |
| `crew_stop`, `crew_archive` | Abort a run; archive a finished thread (keeps the worktree unless told to remove it). Archiving marks its task done. |
| `task_plan`, `task_list`, `task_update` | Plan tasks with `blockedBy` dependencies in one call (cycles refused; nothing starts); list them by phase; mark one done (accept) or cancelled, reopen it, or edit it. When a done task unblocks others the captain is told which are ready; it starts them itself. See `docs/design/tasks.md`. |
| `digest_done` | Add one outcome that has no task on top of the digest's done list (`text`, optional `threadId`, `link`, and a new `headline`), without resending the list. A finished task's outcome is its `task_update` `outcome`; it shows on the task and in DIGEST.md's "Recently done". |
| `answer_user` | Deliver the answer to a question the user asked earlier and the captain handed to crew (`text`, optional `messageId` when several are open; see "What appears in the thread"). Rarely needed: the final message of the turn that reads the crew's report is delivered as the answer on its own. |
| `notes` | Append lines to the Drive's `NOTES.md` (`append`, optionally under a `section` such as "Threads"), or read it (`read`, whole, one `section`, or the last `tail` lines). |
| `digest_set`, `needs_you` | Update its digest (lists it leaves out stay as they are, so `{ headline }` alone changes only the headline; "In progress" is derived from its active tasks, not written); add or resolve one needs-you item. `needs_you add` takes optional `options` (up to 6 `{label, description}`) and `allowText: false` for a pick-one question. When you answer an item, the captain gets `[helm] The user answered your needs-you item …` and is told to act on it and then resolve the item. |
| `deployment` | Record where the project is live (`set` a URL with a label such as `prod`, which replaces the old prod entry; `remove` one). The links show on the captain view, the sidebar, the digest and `/helm`. |
| `schedule` | Wake itself later: once (`at`), every N minutes, or daily at HH:MM (machine local time) on chosen days. |
| `captain_list`, `captain_digest` | Read other captains (read-only). |

It also has Pi's normal file and shell tools, which is how it rewrites its Drive files. Its prompt
tells it to delegate project work instead of doing it, to keep replies to a few sentences, to
ask you only what is yours to decide, to not poll, and to end turns that change nothing.

**Schedules** are stored in `captains/<id>/schedules.json` and fire as messages to the captain
while `helmd` is running. After downtime a missed schedule fires once. A scheduled wake-up is a
model call, so a captain with a frequent schedule costs money while Dispatch is closed. Two
limits keep that bounded: a repeating schedule fires **at most every 10 minutes**
(`everyMinutes` below 10 is refused), and a captain may have **at most 20** enabled schedules. A
schedule does not fire again while its previous message still waits to be read.

### Per-captain model, thinking and limits

A captain's own model, its thinking level, the model behind each crew kind and its crew limit
(`max crew`) are copied from `config.json` into its `captain.json` when it is created. After
that they are the captain's own **settings**: editing `config.json` changes only captains created
later. Change an existing captain's settings in Dispatch:

```text
/captain set api --model anthropic/claude-sonnet-5-5 --thinking low
/captain set api --coding anthropic/claude-sonnet-5-5 --max-crew 4
/captain set api --max-crew default
```

or from a shell, with the same options:

```console
$ helm captain set api --model anthropic/claude-sonnet-5-5 --thinking low --coding anthropic/claude-sonnet-5-5 --max-crew 3
API (api)
  model:    anthropic/claude-sonnet-5-5 · thinking low
  crew:     coding anthropic/claude-sonnet-5-5 · simple anthropic/claude-sonnet-5-5 · trivial anthropic/claude-haiku-5-5
  max crew: 3
Its own model and thinking apply from its next run; crew models apply to crew threads started from now on.
```

You can also ask Dispatch in words ("switch the API captain to Sonnet"); its
`helm_captain_update` tool takes the same settings.

In the app, a captain's **Settings** page picks each model (captain model, Coding, Simple,
Trivial) from a dropdown instead of a text field. The list comes from helmd's `models.list`:
Pi's model registry (`pi --list-models`) run under the captain's profile, so it holds only
models that profile has a login or key for. It is grouped by provider; a name two providers
serve says which ("claude-opus-5-5 · pi-sub-anthropic"), and the line under the field gives the
full `provider/id` and context window. Picking a model saves it at once (as `helm captain set`
does). Open a dropdown with a click, or Up/Down/Space/Return on the focused field; arrows walk
the list, Return picks, Escape closes. A model that is set but not in the list (the profile lost
its login, or the model left Pi's catalog) stays shown, first, under **Unavailable**, with the
field marked red and a note to pick another. The thinking buttons skip levels the captain model
cannot do (a model without thinking offers only `off`), but always show the level that is set.
helmd keeps each profile's list for 5 minutes; reopening a dropdown after a failed listing asks
again.

- Models are checked before anything changes: Dispatch asks Pi's model registry (the model must
  exist and Pi must have credentials for it), `helm captain set` asks `pi --list-models`. A model
  that fails the check is refused with the reason.
- `--model` and `--thinking` restart the captain's Pi process before its next run, so the change
  applies from the next message; a run in progress finishes on the old model.
- `--coding`, `--simple`, `--trivial` apply to crew threads started afterwards; running crew keep
  their model. Kinds you don't name keep theirs.
- `--allow`, `--disallow` and `--allowed` edit the captain's **crew model allowlist**: the models
  (and, after a colon, the highest thinking level) the captain may pick for its crew threads, e.g.
  `--allow anthropic/claude-sonnet-5-5:high,anthropic/claude-haiku-5-5:low`. `--allow` adds or
  replaces entries, `--disallow` removes models, `--allowed` replaces the whole list, and
  `--allowed default` returns to config's `models.crewAllowed`. A captain without a list of its
  own uses that global list (adding to or removing from it starts from a copy). The `--coding`,
  `--simple`, `--trivial` models are always allowed. The captain sees the list with each model's
  note and price (from Pi's model registry, else the entry's `price`) and is told to pick the
  cheapest model and lowest thinking that will do; `crew_start`, `crew_send` (with `model`)
  and `task_plan` refuse anything else. You (Dispatch, the CLI, the app) may start crew on any
  model. Crew reports, `crew_list` and finished tasks show what each thread ran on, its turns
  and cost.
- `--max-crew` is a whole number of at least 1 (crew threads that are not archived), or `default`
  to follow `limits.maxCrewPerCaptain` again.
- `helm captains` and `/captain show` print every captain's current settings.

### Profiles: which account a captain runs on

A **profile** is a named set of Pi credentials (API keys per provider and subscription logins
such as Claude Pro/Max) that a captain uses: "cantrip uses the Personal profile".
The captain, its crew threads, their compaction summaries and every side call they make use the
profile's credentials. Dispatch and its router always use **main**, the built-in profile that
is Pi's own login (`~/.pi/agent/auth.json`, or `$PI_CODING_AGENT_DIR`). With no other profile,
nothing changes: every captain runs on main, as before.

Set up a profile for your personal Claude subscription:

```console
$ helm profile new Personal --description "my personal side projects: cantrip, the blog"
$ helm profile login personal              # Pi's own login in this terminal (default provider: anthropic)
$ helm captain set cantrip --profile personal
```

Or with an API key instead of a subscription (the key is read from stdin, never the command line):

```console
$ pbpaste | helm profile edit personal --api-key anthropic
```

The Helm app does the same under **Settings → Profiles**. Each profile card has a
**Credentials** block with a row per provider that is set: its name, how it is signed in
("Claude Pro/Max subscription", or "API key ••••1234", the last 4 characters of a key of 16 or more,
else "API key"), a status dot, and one action ("Sign out" or "Remove"), plus a quiet "Replace…" /
"Use a key instead". **Add credentials…** lists only providers not yet set, by their valid methods
(Anthropic: Claude Pro/Max login or key; OpenAI: ChatGPT Plus/Pro login (`openai-codex`) or key;
Gemini and OpenRouter: key); the key field appears only after choosing a key. A login opens your default terminal
(see below) on `helm profile login <id> <provider>`, and the card shows "Waiting for login in Rex…"
(named after that terminal; Cancel
stops waiting, not the login) until the profile's auth.json shows it. helmd checks each profile's
auth.json (mtime and size, once a second, never the content) and publishes `settings.changed` with
`profile:<id>`, so a login, a sign-out or an edit with the CLI shows in the app within a second.
The card also lists the captains using the profile (each opens that captain's settings page) and
moves others under it. A captain's pane shows its profile only as a word in the meta line under its
purpose; its **Settings** button opens the captain's own page: the profile picker with where the
choice came from (set by you, the classifier, or the default) and that profile's credentials, the
captain model and thinking level, the crew models (coding, simple, trivial), and read-only id,
alias, project dir and Drive path with "Open in Finder". Each change is a `captain.update` (what
`helm captain set` sends) and applies at once, from the captain's next run.

| `helm profile [list]` | every profile: description, credentials (kinds only), captains, agent dir |
| `helm profile new <name> [--description "…"] [--id id] [--default]` | add one |
| `helm profile edit <profile> [--name n] [--description "…"\|""] [--api-key provider] [--clear provider]` | rename, describe, store a key (stdin), remove a credential |
| `helm profile login <profile> [provider]` | `pi auth login <provider>` with the profile's agent dir (default `anthropic`) |
| `helm profile default <profile>` | the profile new captains get when nothing else picks one |
| `helm profile rm <profile>` | remove it and its credentials (not main, not the default, not while captains use it) |
| `helm captain set <captain> --profile <id>` / `/captain set … --profile <id>` | move a captain; its threads switch from their next run |

**How a new captain gets its profile** (`/captain new`, Dispatch's `helm_captain_create`, and
`@name` creating a captain): a profile you name (`/captain new Cantrip: … --profile personal`, or
"create it under my personal profile") wins; otherwise, when two or more profiles have a
description, one classifier call (the router's Clef) picks the profile whose description fits the
captain's name, purpose and first message (below 0.5 it is not trusted); otherwise the default.
The choice and why are recorded on the captain (`/captain show`, `helm captains`, the app's
captain pane): "Personal profile (classifier: Personal 0.86)". `helm send` creating a captain has
no classifier and uses the default; change it afterwards with `helm captain set --profile`.

How it works: each profile has its own Pi agent directory, `~/.helm/profiles/<id>/`, holding its
own `auth.json` (mode 0600) and a symlink to every other entry of `~/.pi/agent` (settings,
models, extensions, MCP config), so the profile shares your whole Pi setup except the credentials.
helmd starts the captain's and its crew's Pi processes with `PI_CODING_AGENT_DIR` pointing there
(and `helm open` does the same). Pi itself does the login, and refreshes subscription tokens and
writes them back to that `auth.json`, as it does for `~/.pi/agent`. Secrets never leave helmd:
`profile.list` says which providers hold a key or a login, never the value; captains and crew
cannot reach `profile.*` at all, nor move themselves to another profile.

Notes:

- An environment variable such as `ANTHROPIC_API_KEY` in helmd's environment still reaches every
  child; Pi prefers a stored credential, so a profile with its own key or login wins, but a
  profile without one for a provider falls back to that variable.
- An extension that reads `~/.pi/agent/auth.json` by path, rather than through Pi, would still see
  main's credentials.
- `helm doctor` checks every profile: whether Pi finds credentials there for the providers of the
  configured captain and crew models (`pi auth check --no-refresh`), and that `auth.json` is 0600.
- `helm costs` and the app's Costs view break spend down by profile once more than main has spent
  (a captain counts under its current profile for its whole history).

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
- **A fresh worktree has only the files git tracks.** Anything git ignores (`node_modules` and
  other installed dependencies, `.env`, local databases, build output) is not there. Crew threads
  are told so and set up what they need inside their worktree; they may read files from your
  checkout (to copy a `.env`, say) but not change them. What setup a project needs belongs in the
  captain's `CREW.md`, which every crew thread reads on every turn. The template has a "Setting up
  a fresh worktree" section for it, and captains are told to fill it in; you can also tell the
  captain ("crew run `pnpm install` first and copy `.env` from the project") or edit the file:

  ```markdown
  ## Setting up a fresh worktree
  Run `pnpm install --frozen-lockfile` first. Copy `.env` from /Users/you/code/api into the
  worktree. Do not run the migrations against the shared database.
  ```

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
   asking you. It merges in your project's checkout, like you would. After a merge the branch and
   worktree stay until someone removes them.

### Cleaning up finished worktrees

`helm worktrees [captain]` lists the git worktree of every crew thread, whether its branch is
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
  then archived as part of the removal). A running thread, one waiting for its captain, one held
  by `helm open`, or one in `error` is left alone.
- The worktree is removed with `git worktree remove`, never `--force`. One with modified, staged
  or untracked files is kept, and the listing names them: `has uncommitted or untracked files
  (?? .pi-lens-probe-home/); commit, move or delete them, then remove it`. Tool caches count:
  an editor or linter extension in your Pi setup may leave a folder like that in every worktree,
  and Helm will not decide for you that it is junk. Delete it and run the command again.
- The branch is deleted only when every commit on it is in the branch the thread started from
  (`git merge-base --is-ancestor`); an unmerged branch is kept even when its worktree goes. Once
  you merge it, `helm worktrees` lists the leftover branch as removable.
- Worktrees of a captain without a project (scratch directories) are not listed; delete them by
  hand under `~/.helm/worktrees/<captain>/`.

Plain git works too (`git worktree list`, `git worktree remove <path>`, `git branch -d <branch>`,
`git worktree prune` after deleting a directory by hand).

### Thread states

| State | Meaning |
| --- | --- |
| `idle` | No run in progress; a message starts one. Also the state after an idle stop. If a turn is waiting for a free slot, `helm threads` shows `idle (queued)`. |
| `running` | A run is in progress. |
| `needs_input` | The thread asked its captain something (`ask_captain`). A message starts a run and clears it. |
| `interrupted` | It was running when `helmd` stopped; its captain is told on restart. A message resumes it. Shown as `paused for restart` when a [draining restart](#restarting-helmd) paused it: then it resumes by itself after the restart and its captain is not told. Shown as `waiting for network` when its run failed on a network error: see [When the network is down](#when-the-network-is-down). |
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
  own limit (`/captain set <captain> --max-crew n`, [see above](#per-captain-model-thinking-and-limits)).
- A run longer than `limits.turnTimeoutMinutes` (180) is aborted and the thread set to `error`. A
  child that has been silent for `limits.stallMinutes` (10) is probed and killed if it doesn't
  answer within 30 s.
- A crew tool call running longer than `limits.toolCallAlertMinutes` (20; 0 turns it off) is
  reported to its captain once, with the command, the time and the CPU of its processes. Helm
  does not stop it; the captain steers or stops the thread. The app shows how long the current
  command has run on the thread's live row (amber from 20 minutes).
- **Leftover processes.** helmd starts every captain and crew Pi with `BASH_ENV` pointing at
  `~/.helm/run/shells/record.sh`, so each shell Pi's bash tool starts notes its pid (= its process
  group) under `run/shells/<thread>/`. When a run ends (finished, stopped, aborted, or its Pi
  exited), processes still running in those groups are killed (SIGTERM, then SIGKILL): background
  test runners, watchers, `nohup … &` jobs. A group with a process listening on a TCP port (a dev
  server) is kept until the thread is archived. MCP and LSP servers Pi starts itself are not
  started by a recorded shell and are never touched. `limits.reapLeftovers: false` turns the
  turn-end reap off (archive still cleans up). Only bash reads `BASH_ENV`.
- **A crashed or failed thread is not restarted automatically**, to avoid crash loops that cost
  money. Its captain gets a report; the next message to it starts it again.
- **Report loop guard**: a crew report that was triggered only by the captain and got nothing
  done (no tool calls, a repeat, or a failure) counts toward a limit of three in a row per
  thread; after that, further such reports don't wake the captain until you or a schedule do. A
  captain is also woken by reports alone at most 60 times an hour.

### What threads can do on your machine

Captains and crew threads are full Pi sessions running as you, in the background:

- **They load your whole Pi setup** by default: your extensions, skills, prompt templates and
  MCP servers, as in any Pi session (only Dispatch's *model* is limited; see
  [Dispatch](#the-dispatch)). That is how crew threads get your tools, and it has costs: tens of
  thousands of extra prompt tokens per thread ([Models and cost](#models-and-cost)), and your
  extensions act in every thread. In the last test run a code-intelligence extension left a
  `.pi-lens-probe-home/` folder in each crew worktree and in the project directory the captain
  looked at. To run captains (or crew) lean, set `pi.captainArgs` (or `pi.crewArgs`) in
  `config.json`, for example `["--no-extensions", "--no-mcp", "--no-skills",
  "--no-prompt-templates"]`; Helm's own extension still loads. A `helmd` restart applies it.
  For a finer cut, `pi.crewExcludeTools` and `pi.crewExcludeSkills` drop single tools and
  skills from crew threads (some are dropped by default).
- **They are not sandboxed.** Their shell and file tools run model-written commands as you, with
  your files, SSH keys, git credentials and network. Crew are told to stay in their worktree and
  captains to delegate, and both mostly do; nothing enforces it. A thread can also connect to
  Helm's socket like the `helm` command does and do anything you can: send messages as you,
  stop `helmd`, delete a captain. The role checks inside `helmd` keep well-behaved models in
  their lane; they are not a security boundary.
- **Commands they start can outlive them.** When `helmd` stops a thread (idle stop, `helm daemon
  stop`, archive) Pi ends the commands its shell tool started. When a Pi process is killed from
  outside (`kill -9`, the OOM killer), commands its shell tool started can keep running on their
  own; `ps aux | grep -v grep | grep <worktree path>` finds them.
- **They answer no prompts.** Nobody is at their keyboard: dialogs from extensions are cancelled
  and the thread is told to ask its captain (crew) or you (captains) instead.

### Talking to a crew thread yourself

- In `/helm`, select the thread, press `m`, and type: the message goes straight to that thread
  (not through the captain). The captain isn't told, but it will see the thread's next report.
- `helm open <thread-id>` hands the thread's session to an interactive Pi in the thread's working
  directory, with the Helm tools for its role loaded. While you hold it, `helmd` stops its
  process and holds messages for it (state `stopped (held)`); when you exit, it hands the thread
  back and delivers what waited. Closing the terminal (SIGHUP) or killing `helm open` (SIGTERM)
  ends that Pi and gives the thread back too (checked live); if `helm open` itself is killed
  with `kill -9`, `helmd` takes the thread back once no process has its session file open. **Limit:** opening a thread that is mid-turn aborts that turn.
  If it was a captain reading a crew report, the report is in its session but it never acted on it.
  Open idle threads.

## The digest, the widget, and `/helm`

Each captain keeps a structured digest, updated through its `digest_set`, `digest_done` and
`needs_you` tools:

- a **headline**: one line, at most 100 characters (the tool rejects longer);
- **needs you**: decisions and blockers that are yours;
- **in progress**: one line per active piece, with its thread id;
- **done**: recent outcomes, newest first (Helm keeps 10).

`helmd` renders them to each captain's `drive/DIGEST.md` and the roll-up to `~/.helm/DIGEST.md`
(needs-you first), with no model call.

### The widget

The widget sits above the editor and follows events live. This is a capture from the fixture
daemon used to test the UI (sample data, not a real session):

```text
 helm  1 needs you · 6 running · 3 captains · /needs or alt+n to answer
 ⚑ Board       merge #41?                                                                           2 running
 ● Warp agent  Codemode behind a flag; tests green                                                  4 running
 ○ Gatekeeper  Design doc done                                                                           idle
```

- Header: counts across captains. It says `reconnecting · as of 3m ago` when the picture is stale
  and `offline` when `helmd` is unreachable, and for a fresh install `no captains yet`.
- `⚑` a captain with needs-you items (its first open item replaces the headline; `+N more` at the
  right), `✓` the same for an item you answered and its captain has not resolved yet (`answered`
  at the right), `✗` a captain whose own thread is in `error` or `interrupted`, `●` a captain with
  running threads, `○` idle.
- The header counts only items still waiting on you (`2 need you`); answered ones are counted
  separately (`1 answered`). While something waits, the header ends with how to answer
  (`/needs or alt+n to answer`; narrow terminals drop it first).
- Row order: needs you, trouble, running, further needs-you items, idle captains (folded into
  `○ 3 idle: …` when space is short). If everything doesn't fit, the last line reads
  `… +5 busy · +6 idle  /helm for all`.
- `digest.widgetLines` (default **6**, at most 20) is the height including the header. Narrow
  terminals first shorten the right-hand column, then drop it, then trim header segments.
- The footer status shows the counts (`helm ⚑ 1 needs you · ● 6 running`) and, after it, the last
  routing decision.

### Needs you: answering in place

A captain adds a needs-you item when it needs your decision. It shows in the widget (`⚑`), in
the thread as a `⚑ <captain> needs you` block, and in the Helm app's attention strip, and it stays
there until the captain resolves it. Nothing pops up: you open it when you want to.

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

- **Pick an option** (Enter, or its number) and the answer goes to the captain at once. **Tab**
  on an option picks it and adds a note first. **Write…** answers in your own words (captains can
  turn this off for a pick-one question). **Show thread** prints the linked thread (or the
  captain's own) into Dispatch, like `/thread`. Esc goes back, then closes.
- `/needs <id> <answer>` answers without the overlay: the words pick the option whose label they
  match, else they are sent as text (`/needs n0 in place`). Under an RPC host `/needs` prints the
  list as text.
- From a shell: `helm needs` lists the items with their ids and options; `helm answer <id>
  [--option "<label>"] [text…|-]` answers one.

What happens: `helmd` delivers your answer to the captain as your message, starting
`[helm] The user answered your needs-you item n0: "Which migration strategy?"` with what you
picked and wrote, and marks the item **answered**. The item stays (as `✓ … answered`) until the
captain acts on it and resolves it; captains are told to resolve it then. You can answer again
while it is open; the new answer replaces the old one and is delivered too.

**The cards follow their items.** A `⚑ <captain> needs you` card in the thread is a snapshot of
the list when it changed, but each item on it is drawn as it stands *now* (looked up by captain
and item id), in the terminal and in the Helm app, also for cards from long ago and after
restarts. The card's title follows: it says "needs you" only while an item is still open, and
is quiet once nothing is.

```text
⚑ Board needs you                                  open: options, "new", how to answer
  • Which migration strategy?  new
      1. Blue/green   2. In place
  /needs or alt+n to answer here, or reply "@board …"

✓ Board: answered, waiting for the captain         you answered; the captain has not acted yet
  ✓ Which migration strategy?
      You chose Blue/green — tonight · waiting for Board

✓ Board: resolved                                  the captain resolved it
  ✓ Which migration strategy?
      ✓ Resolved · you chose Blue/green — tonight
  ✓ Approve the retry policy?
      ✓ Resolved                                   resolved without an answer here (e.g. answered in chat)

– Board: no longer needed                          the captain dropped it
  – Rename the repo?
      No longer needed
```

(`· Board: closed` / `No longer open`: an item that left the list before helmd kept a record of
how items end.) Your answer lives in the card, so the separate line when you answer is only a
marker of *when* you answered, so the captain's reply below it reads in order:
`↩ You answered Board: Blue/green — tonight  ⚑ above`. The Helm app leaves it out when the card is
right above it, and clicking it scrolls to the card. In the terminal a card changes in place: Pi
redraws the whole screen when a changed line has scrolled above the window, so the terminal may
flicker once when an old card changes.

### Recent work

The headline says where a captain stands. **Recent work** says what shipped lately: one short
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
on needs-you items) and how it ended, and older work in one "Earlier" paragraph. The captain reads
that detail (it is its memory), and the terminal and shell commands below print it:

```text
### Flaky checkout e2e test (waiting: waiting for your merge call, 2026-11-24)
You reported the checkout e2e test failing about one CI run in five. board-3 found the submit
click raced the payment iframe; it now waits for the iframe's load event and retries once.
> Asked (2026-11-24): the checkout e2e test keeps failing on CI, can you look?
> Brief to board-3: Goal: the checkout e2e test fails about one run in five on CI. …
Sources: threads board-3; needs-you n1; commits 5be21f0; $0.94
```

Captains don't write it. `helmd` logs what happens anyway (your messages to the captain, its
replies, crew briefs and reports with their cost, needs-you items and your answers, done items,
commit hashes) in `captains/<id>/work/log.jsonl`, and after a captain's turn, at most every 30
minutes (`recentWork.minIntervalMinutes`), a cheap model (the compaction model, Haiku) folds the
new entries into the summary: one call of about half a cent, never one per event (they show
under **summary** in `helm costs`). The model only groups and words things; the links to
messages, threads, needs-you items and commits come from the log, and a commit is only listed
when the log says it was merged for that work's threads (or the model names it and the log
agrees). The status is checked against the facts each time it is shown: work whose threads are
all archived is done, an open needs-you item makes it waiting, a running thread in progress.

Where to see it:

- **Helm app:** the captain pane, under the headline: the paragraph only.
- **Terminal:** `/recent <captain>` in Dispatch (`--update` folds in new work now): the
  paragraph, then the detail.
- **Shell:** `helm captain recent <captain> [--context] [--update] [--json]`: the same.
- **The captain itself:** `RECENT.md` in its Drive (the paragraph, then the detail), which it reads
  after a compaction.

When Helm first runs with this, it fills each captain's log from `~/.helm/events.jsonl` (as far
back as that goes; at most the last 30 days and 1000 entries), and writes the first summary after
the captain's next turn or the first time you look.

### `/digest`

`/digest` prints the global digest into the thread; `/digest <captain>` one captain's. It is
stored as a notice, not part of the Dispatch model's context. From a shell: `helm digest`,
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
archived with `/captain archive`); `t` prints its transcript into the Dispatch thread and closes the
dashboard; `r` refreshes; `Esc` or `q` closes. A message to a **captain** goes through the router
like `/to` (one routed item, logged, movable with `/reroute`); a message to a **crew thread**
goes straight to it.

`/thread <id>` prints a thread's recent transcript into the Dispatch thread (a notice, not in the
Dispatch model's context). Without an argument it offers a list; it also matches names and
captain ids.

### Live activity: the activity widget and `/activity`

While captains and crew threads work, a second widget under the digest shows what each one is
doing right now, and disappears when nothing runs:

```text
 ● Board                     checking on board-4                                   1m · $0.21
 ● board-4 Upgrade the date… running npm test -- date-picker                      12m · $1.84
 ● Docs                      writing                                                41s · $0.07
 ◌ docs-2 Changelog for 0.2  waiting for a free slot                                 queued 1m
```

- One line per running thread, captains first: the captain's name or the crew thread's id and
  name, what it is doing in plain words, how long its current run has taken, and what the run
  has cost so far. `◌` is a thread waiting for a slot under `limits.maxRunningThreads`.
- "Doing" comes from the thread's own tool calls: `running mise run check`, `editing src/x.ts`
  (paths relative to the thread's directory), `committing`, `merging helm/board/fix-login`,
  `messaging board-3`, `checking on board-3`, `starting crew "Fix login"`, `asking its captain`,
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
the same as text. Nothing of it goes into the Dispatch thread.

Where it comes from: helmd watches every Pi child's event stream (tool calls, streaming,
retries, compaction, the cost of each assistant message) and keeps this picture in memory. It is
not written to `events.jsonl` and is lost when helmd restarts. Clients subscribe with
`activity.subscribe`; helmd pushes the whole picture at most once a second, and only when it
changed. A helmd older than this feature has no activity: the widget stays empty and
`/activity` says to restart helmd.

## The `helm` command

All commands honor `HELM_HOME`. Read commands take `--json` (the raw `helmd` result). Captain
references accept an id, alias or name (case-insensitive), then the start of the name, then a
whole word of it; several matches is an error that lists them. No match is an error too, except
for `helm send`, which then creates a captain by that name and sends it the message as its first
(a note on stderr says so; `--json` adds `"created": true`).

```console
$ helm --help
helm: one thread for many agents, built on Pi.

Usage:
  helm                          open Dispatch (starts helmd if needed)
  helm -- <pi args>             open Dispatch with extra pi arguments
  helm status [--all]           daemon, counts, usage, and every captain's headline
  helm digest [captain]         the global digest, or one captain's
  helm costs [captain]          what the spend went to: by role, model, captain, thread, day
       [--range today|7d|30d|all] (default 7d)
  helm needs                    what captains need from you (open needs-you items, with ids)
  helm answer <item> [text…]    answer a needs-you item ("-" reads stdin); the captain gets it
       [--option <label>]       pick one of the item's options (with or without text)
  helm send <captain> <text…>   send a message to a captain as the user ("-" reads stdin);
                                creates the captain when none matches
       [--mode queue|steer|interrupt] [--wait] [--timeout <seconds>]
  helm captains [--all]         list captains with their models and limits
  helm captain set <captain>    change a captain's settings:
       [--model p/id] [--thinking level] [--coding p/id] [--simple p/id] [--trivial p/id] [--max-crew n|default]
       [--allow p/id[:maxThinking],…] [--disallow p/id,…] [--allowed p/id[:maxThinking],…|default]
                                the crew model allowlist (models and max thinking for crew)
       [--profile id]           the profile it uses (whose credentials it and its crew use)
  helm captain recent <captain> its rolling summary of recent work, newest first
       [--context]              quote the request and crew brief behind each piece of work
       [--update]               fold in new work now instead of waiting for the next summary
  helm captain links <captain>  where its project is live (shown in the app and the digest)
       add <url> [--label prod] [--env "Cloudflare Workers"] [--note "…"]
                                set a link; the same label replaces the old one
       remove <label|url>       drop a link
  helm profile [list]           profiles: named sets of Pi credentials (API keys, subscription logins)
  helm profile new <name>       add one [--description "what it is for"] [--id id] [--default]
  helm profile edit <profile>   [--name n] [--description "…"] [--api-key provider (key on stdin)] [--clear provider]
  helm profile login <profile> [provider]
                                log it into a subscription with Pi's own login (default anthropic)
  helm profile default|rm <profile>
  helm threads [captain]        list threads [--state idle,running,…] [--all]
  helm tasks [captain]          tasks by phase: needs attention, running, ready, blocked [--all: done too]
  helm task <id>                one task: brief, dependencies both ways, its thread
  helm worktrees [captain]      crew worktrees: merged? uncommitted changes? [--all]
       [--remove]               remove the finished ones (never forced; branches only if merged)
  helm open <thread>            take over a thread's session in an interactive pi
  helm daemon start|stop|status|logs [-n <lines>] [-f] [--force]
  helm daemon restart [--drain | --when-idle] [--at <+10m|14:30|ISO>] [--cancel]
                                restart helmd on the code on disk (now: running turns are cut
                                short). --drain: no new turns, running ones finish or pause after
                                daemon.restartGraceMinutes and resume after it. --when-idle: once
                                nothing runs. --at: later (draining unless --when-idle).
  helm routing report           how the one-call router (router.mode shadow/direct) compares with
       [--range today|7d|30d|all] what routing did: agreement, unclear, latency, cost (default 7d)
  helm network retry [thread]   offline? check the network now and resume what waits for it
  helm doctor                   check pi, node, helmd, models, and classifier credentials

Read commands take --json and do not start helmd. helm send takes its options before or after
the message; put "--" before a message with words that start with "-".
Environment: HELM_HOME (default ~/.helm), HELM_PI_BIN, HELM_NODE.
```

Also `helm --version`. The outputs below come from a real `helmd` with a fake Pi behind it (no
model calls), so replies and costs are placeholders.

| Command | What it does |
| --- | --- |
| `helm` | Opens Dispatch (see [Dispatch](#the-dispatch)). Starts `helmd` first, and prints any `config.json` warnings before Pi takes the terminal. |
| `helm status [--all]` | `helmd` version, pid, uptime, home; counts; token and cost totals; one line per captain. `--all` includes archived captains. |
| `helm digest [captain]` | The global digest as Markdown, or one captain's. |
| `helm costs [captain] [--range today\|7d\|30d\|all]` | What the spend went to: the total with tokens and the cache-read share, then by role, model, day (by hour for `today`), captain and the top ten threads. Default range `7d`; a captain narrows it to that captain. See [Watching spend](#watching-spend). |
| `helm needs` | Every open needs-you item: id, captain, age, text, options, and your answer when you gave one. `--json` for scripts. |
| `helm answer <item> [--option "<label>"] [text…\|-]` | Answers a needs-you item, like `/needs`: the captain gets it as your message, tied to the item. `--option` picks one of its options (case-insensitive); text can come with it or alone; `-` reads stdin. See [Needs you: answering in place](#needs-you-answering-in-place). |
| `helm captains [--all]` | Each captain: id and alias, purpose, headline, crew counts, and its settings (model and thinking, crew models, max crew). |
| `helm captain set <captain> …` | Change a captain's settings; see [Per-captain model, thinking and limits](#per-captain-model-thinking-and-limits). Checks models with `pi --list-models` first. `--profile` moves it to another profile. |
| `helm profile …` | Profiles, the accounts captains run on; see [Profiles](#profiles-which-account-a-captain-runs-on). |
| `helm threads [captain] [--state s,…] [--all]` | Threads, captain threads included. States: `idle`, `running`, `needs_input`, `interrupted`, `error`, `stopped`, `archived`. `--all` includes archived threads. It takes a captain, not a thread id. |
| `helm tasks [captain] [--all]` / `helm task <id>` | Tasks grouped by phase (needs attention, running, ready, blocked, and with `--all` done and cancelled), with what each waits on; one task in full (brief, blocked by, blocks, its thread). Task ids are thread ids: `helm-34` is a task and its thread. |
| `helm send <captain> <text…>` | Sends a message as you, **bypassing the router**. `-` reads the text from stdin. `--mode` is `queue` (default), `steer` or `interrupt`. With `--wait` it blocks until the captain's reply and prints it (`--timeout`, default 600 s; exit 2 on timeout). Without it, it prints the delivery. Options go before or after the message, never inside it. |
| `helm worktrees [captain] [--remove] [--all]` | Crew worktrees and whether they are merged or have uncommitted files; `--remove` removes the finished ones. See [Cleaning up finished worktrees](#cleaning-up-finished-worktrees). `--all` also lists worktrees already removed. |
| `helm open <thread>` | See [Talking to a crew thread yourself](#talking-to-a-crew-thread-yourself). |
| `helm daemon start` | Starts `helmd` if it isn't running. It resumes what was interrupted: interrupted crew threads report to their captains, interrupted captains are told to continue (each at most twice in a row without finishing a run), waiting messages are delivered. |
| `helm daemon stop [--force] [--timeout s]` | Asks `helmd` to shut down and waits (default 30 s). `--force` gives children 1 s instead of 5 s to exit. It stays stopped, also with a Dispatch open, until `helm daemon start` or `helm`. |
| `helm daemon status` | Running or not. Exit code 3 when not running. |
| `helm daemon logs [-n N] [-f]` | Tail `run/helmd.log` (50 lines by default); `-f` follows until Ctrl+C. |
| `helm network retry [thread] [--json]` | While `helmd` is offline: check the network now and, if it is back, resume the threads waiting for it (all, or just `thread`) at once. Exit 1 when still offline. See [When the network is down](#when-the-network-is-down). |
| `helm doctor [--json]` | Checks; exit 1 if any check is `✗`. Changes nothing and does not start `helmd`. |
| `helm cloudflare login [--account id\|name] [--client-id id] [--no-browser] [--timeout s]` | Log the classifier in to Cloudflare in the browser, instead of an API key. See [Cloudflare login](#cloudflare-login-instead-of-an-api-key). |
| `helm cloudflare status\|account [id\|name]\|logout [--json]` | How the classifier authenticates to Cloudflare / list or choose the login's account / remove (and revoke) the login. |

```console
$ helm status
helmd 0.1.0 · pid 85766 · up 7s · ~/.helm
1 captain · 2 threads · 0 running · 0 need input · 0 waiting · 2 processes
usage (captains and crew; not Dispatch or classifier): 3 turns · 820 in / 162 out · $0.00

⚑ API   Pagination fix in progress                                    needs you: Merge helm/api/fix-pagination-off-by-one into mai…

$ helm captains
API (api @api)
  purpose:  The REST API in /Users/you/code/api: endpoints, schema, release.
  headline: Pagination fix in progress
  threads:  1 crew thread, 0 running, 0 need input
  model:    anthropic/claude-opus-5-5 · thinking medium
  crew:     coding anthropic/claude-opus-5-5 · simple anthropic/claude-sonnet-5-5 · trivial anthropic/claude-haiku-5-5
  max crew: 12 (default)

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

- **Read commands never start `helmd`.** `status`, `digest`, `captains`, `threads` and
  `worktrees` say "helmd is not running" (or "helmd is stopped (helm daemon stop)") and exit 3,
  because starting it resumes interrupted work, which costs money. `send`, `open` and `captain
  set` start it when it is not running, unless it was stopped on purpose; `doctor`, `daemon
  status` and `daemon stop` never do.
- `usage` counts turns and tokens of **captains and crew only**, as its label says. Dispatch's
  own turns (Pi's footer in Dispatch shows them) and the classifier calls are not included.
  The dollar figure is the sum of the cost Pi reports per message, at API prices. Under an
  Anthropic subscription login Pi reports the same prices (checked: the last end-to-end run
  showed $0.53 there), and per Pi's warning that is what extra usage bills.
- **Words that look like options.** `helm send` reads its options before the message or after
  all of it (`helm send api --wait fix it`, `helm send api fix it --wait`), never in the middle.
  A message with a word starting with `-` inside it (`helm send api fix the -n 5 case`) is
  refused with the fix rather than cut short: put `--` before the message (`helm send api --
  fix the -n 5 case`), or pipe it: `echo "fix the -n 5 case" | helm send api -`.
- `helm send` to an archived captain, or one that doesn't exist, fails with an error and exit 1.
- `helm send` delivers the text as *your* message, so the captain's reply should also appear in an
  open Dispatch (or as catch-up later), like a reply to a message you typed there. (From the code;
  I did not run this with a real captain.)

## Configuration

`~/.helm/config.json`. Every key is optional; an absent or invalid key gets its default. A value
of the wrong type or out of range, and a key Helm does not know (a typo), is **ignored with a
warning**: `helm doctor` shows `! config … ignoring limits.maxRunningThreads (wrong type or out of
range)` or `unknown key limits.maxCrew (ignored)`, `helm` prints the warnings before it opens the
Dispatch, and `helmd.log` has them. `helmd` never refuses to start over config. Model names are not validated at load, only when used: `helm doctor` marks a model
that `pi --list-models` doesn't list with `✗`.

```json
{
  "models": {
    "dispatch": "anthropic/claude-sonnet-5-5",
    "dispatchThinking": "low",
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
    "maxCorrections": 10,
    "splitMinScore": 0.3,
    "mode": "current",
    "model": "",
    "suggestTimeoutMs": 8000,
    "stickyMinutes": 30
  },
  "limits": {
    "maxRunningThreads": 6,
    "maxCrewPerCaptain": 12,
    "idleStopSeconds": 300,
    "turnTimeoutMinutes": 180,
    "stallMinutes": 10,
    "toolCallAlertMinutes": 20,
    "reapLeftovers": true
  },
  "digest": { "widgetLines": 6 },
  "attachments": { "maxImages": 8, "maxImageBytes": 10485760, "maxTotalBytes": 25165824 },
  "pi": {
    "command": "pi", "extraArgs": [], "captainArgs": [], "crewArgs": [],
    "crewExcludeTools": ["todo", "lens_diagnostics", "ctx_stats", "ctx_doctor", "ctx_upgrade", "ctx_purge"],
    "crewExcludeSkills": ["pi-lens-*"],
    "cacheRetention": { "captain": "long", "crew": "default", "dispatch": "long" }
  },
  "compaction": {
    "enabled": true,
    "model": "anthropic/claude-haiku-5-5",
    "keepRecentTokens": 25000,
    "minGrowthTokens": 40000,
    "maxFailures": 2,
    "waitSeconds": 60,
    "captain": { "startTokens": 120000, "swapTokens": 160000, "idleCompactMinutes": 50, "idleCompactMinTokens": 60000 },
    "crew": { "startTokens": 110000, "swapTokens": 140000, "keepRecentTokens": 15000 },
    "dispatch": { "startTokens": 120000, "swapTokens": 160000 }
  },
  "recentWork": { "enabled": true, "model": "", "minIntervalMinutes": 30, "maxEntries": 12 },
  "dev": {
    "liveReload": true,
    "branch": "main",
    "settleSeconds": 5,
    "quietSeconds": 10,
    "appInstall": true,
    "appInstallCommand": "mise run app:install",
    "installCommand": "npm install --no-save --no-audit --no-fund"
  }
}
```

(That's every key. `dispatchThinking` is the only one that is not set by default.)

| Key | Default | Meaning |
| --- | --- | --- |
| `models.dispatch` | `anthropic/claude-sonnet-5-5` | Model of the Dispatch session. Applied by the launcher when the Dispatch session is new or this value changed. |
| `models.dispatchThinking` | unset | Pi thinking level for Dispatch: `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`. Unset keeps Pi's default or what you chose in the session. Another value is ignored with a warning. |
| `models.captain` | `anthropic/claude-opus-5-5` | Model of a **new** captain (existing ones: `/captain set`). |
| `models.crew.coding` / `.simple` / `.trivial` | opus-5-5 / sonnet-5-5 / haiku-5-5 | Model of each crew kind for a **new** captain (existing ones: `/captain set`). |
| `models.crewAllowed` | opus-5-5, sonnet-5-5, haiku-5-5 | The models captains may pick for crew threads (a captain's own list from `--allow` replaces it). Each entry is `"provider/id[:maxThinking]"` or `{ "model": "provider/id", "maxThinking"?: level, "goodFor"?: "one line", "price"?: { "input", "output", "cacheRead"?, "cacheWrite"? } }` (USD per MTok, used when Pi's registry has no price). The crew kind models are always allowed. |
| `router.classifiers` | the four above | Classifier models, tried in order; the first that is in Pi's catalog and has credentials is used. `[]` turns the classifier off. |
| `router.minConfidence` | `0.7` | Probability the top captain needs to win. |
| `router.minMargin` | `0.2` | How far ahead of the runner-up it must be. |
| `router.timeoutMs` | `3000` | Classifier budget, including connection time; on timeout the message escalates. |
| `router.maxCorrections` | `10` | Recent `/reroute` corrections shown to the classifier. |
| `router.splitMinScore` | `0.3` | Auto-split: an escalating message where two or more captains each score this much asks the Dispatch model to split it. `0` turns it off. |
| `router.mode` | `current` | Which router decides a message with no address or mention. `current`: the classifier, escalating to the Dispatch model. `shadow`: the same, and helmd's one-call router also runs and logs what it would have done (`helm routing report` compares). `direct`: the one-call router decides (see [The one-call router](#the-one-call-router)). |
| `router.model` | `""` (`models.dispatch`) | Model of the one-call router. |
| `router.suggestTimeoutMs` | `8000` | Budget of one routing call, Pi start included; past it the call counts as failed (the sticky fallback applies). |
| `router.stickyMinutes` | `30` | A message the one-call router finds `unclear` goes to the captain you last wrote to within this many minutes, marked guessed. |
| `projects.root` | unset (`~/Code` if it exists) | Where bare or relative project names resolve (see [Project directories](#creating-listing-changing)). Absolute or `~/…`. Settable in the app's Settings (`settings.setProjectsRoot`, which edits only this key). |
| `limits.maxRunningThreads` | `6` | Concurrent runs across all threads; more wait. At least 1. |
| `limits.maxCrewPerCaptain` | `12` | Crew threads (not archived) per captain, unless a captain has its own (`/captain set --max-crew`). At least 1. |
| `limits.idleStopSeconds` | `300` | Idle seconds after a run before a thread's Pi process is stopped. |
| `limits.turnTimeoutMinutes` | `180` | Longest a single run may take (must be > 0). |
| `limits.stallMinutes` | `10` | Silence after which a running child is probed (must be > 0). |
| `digest.widgetLines` | `6` | Widget height including the header, 1–20. |
| `attachments.maxImages` | `8` | Images per message (see [Images](#images)). At least 1. |
| `attachments.maxImageBytes` | `10485760` (10 MiB) | Bytes of one image. |
| `attachments.maxTotalBytes` | `25165824` (24 MiB) | Bytes of all images of one message. Keep it below 28 MiB: as base64 the request must fit helmd's 40 MiB line limit. |
| `pi.command` | `pi` | Pi binary for `helmd`'s children, `helm open` and `helm doctor`. `HELM_PI_BIN` overrides it. |
| `pi.extraArgs` | `[]` | Appended to the command line of **every** Pi Helm starts: Dispatch and all children. |
| `pi.captainArgs` | `[]` | Appended after `extraArgs`, captain children only. |
| `pi.crewArgs` | `[]` | Appended after `extraArgs`, crew children only. |
| `pi.crewExcludeTools` | `["todo", "lens_diagnostics", "ctx_stats", "ctx_doctor", "ctx_upgrade", "ctx_purge"]` | Tools crew children leave out (names or `*` patterns), passed to Pi as `--exclude-tools` before `crewArgs`, to keep each crew thread's fixed prompt small: tool schemas are resent on every call. Defaults: the tools crew used least (about one session in seven for `todo` and `lens_diagnostics`, never for context-mode's maintenance tools). `[]` keeps every tool; an `--exclude-tools` in `crewArgs` replaces the list. A `helmd` restart applies it. |
| `pi.crewExcludeSkills` | `["pi-lens-*"]` | Skills crew children leave out of the skills list in their prompt (names or `*` patterns); the crew module filters them on each run, within 5 minutes of a change. `[]` keeps every skill. |
| `pi.cacheRetention.captain` / `.crew` / `.dispatch` | `long`, `default`, `long` | Anthropic prompt-cache lifetime of the role's Pi process, passed as `PI_CACHE_RETENTION`: `long` is the 1-hour cache, `short` Pi's 5-minute cache, `default` leaves the variable alone. See [Prompt cache and idle compaction](#prompt-cache-and-idle-compaction). |
| `compaction.enabled` | `true` | Helm's [background compaction](#compaction). `false`: only Pi's own compaction (near the context window). |
| `compaction.model` | `anthropic/claude-haiku-5-5` | Model of the background summary; the session's model when it is not available. |
| `compaction.keepRecentTokens` | `25000` | Newest conversation kept word for word after a compaction (about). At least 1. |
| `compaction.minGrowthTokens` | `40000` | Prompt tokens a session must grow after a compaction before Helm summarises or swaps again (no back-to-back compactions when one freed little). Pi's own compaction is not held back. 0 turns it off. |
| `compaction.maxFailures` | `2` | Failed summaries after which Helm asks Pi for its own compaction. At least 1. |
| `compaction.waitSeconds` | `60` | How long a compaction Pi starts itself waits for a summary still being written. |
| `compaction.captain` / `.crew` / `.dispatch` | 120k/160k, 110k/140k (crew keeps 15k), 120k/160k | `startTokens` (start the summary) and `swapTokens` (apply it), prompt tokens, at least 1; may also set `enabled`, `model`, `keepRecentTokens`, `minGrowthTokens` for that role. `captain` also has `idleCompactMinutes` (default 50, 0 off) and `idleCompactMinTokens` (default 60000); see [Prompt cache and idle compaction](#prompt-cache-and-idle-compaction). A `startTokens` above `swapTokens` is lowered to it with a warning. |
| `recentWork.enabled` | `true` | Keep each captain's [recent work](#recent-work) summary. The work log is kept either way. |
| `recentWork.model` | `""` | Model that writes the summary; empty means `compaction.model`. |
| `recentWork.minIntervalMinutes` | `30` | At most one summary per captain this often (after its turns); `helm captain recent --update` and `/recent --update` don't wait. |
| `recentWork.maxEntries` | `12` | Pieces of work in the summary (older ones fold into "Earlier"). At most 50. |
| `dev.liveReload` | `true` | [Live reload](#live-reload): pick up new commits on `dev.branch` of the checkout Helm runs from. No effect from an npm install. Read again at each change (no restart needed to switch it off). |
| `dev.branch` | `main` | The branch live reload follows. While the checkout is on another branch, nothing happens. |
| `dev.settleSeconds` | `5` | A new commit must stay put this long (no further commits, no merge or rebase in progress) before it applies. |
| `dev.quietSeconds` | `10` | A when-idle `helmd` restart waits until nothing has run for this long. |
| `dev.restartMode` | `drain` | How live reload restarts `helmd` on new code: `drain` ([Restarting helmd](#restarting-helmd): new turns wait, running ones get `daemon.restartGraceMinutes`, then pause and resume after it) or `idle` (wait until nothing runs, however long that takes). |
| `cloudflare.oauth.clientId` | `""` | The Client ID of your Cloudflare OAuth client, for `helm cloudflare login` ([Cloudflare login](#cloudflare-login-instead-of-an-api-key)). `HELM_CLOUDFLARE_CLIENT_ID` overrides it. |
| `cloudflare.oauth.redirectUri` | `http://localhost:8971/oauth/callback` | The loopback redirect URL registered on that client. Must be `http://localhost`, `127.0.0.1` or `[::1]` with a port. |
| `cloudflare.oauth.scopes` | `["account-settings.read", "ai.read", "ai.write", "offline_access"]` | The scopes the login asks for. |
| `daemon.restartGraceMinutes` | `5` | How long a [draining restart](#restarting-helmd) lets running turns finish before it pauses them. `0` pauses at once. |
| `dev.appInstall` | `true` | Rebuild and install the Helm app when `app/` changed (only when `~/Applications/Helm.app` exists, and only by the `helmd` on `~/.helm` and its default socket: the installer relaunches the app with `helmd`'s environment, so a `helmd` on another `HELM_HOME` would take the app over). |
| `dev.appInstallCommand` | `mise run app:install` | Shell command (`/bin/sh -c`, in the checkout, with `helmd`'s `PATH`) that builds and installs the app. |
| `dev.installCommand` | `npm install --no-save --no-audit --no-fund` | Shell command run when `package.json` or `package-lock.json` changed. `--no-save` rewrites neither file. |

Numeric values must be numbers ≥ 0; `turnTimeoutMinutes` and `stallMinutes` must be above 0, and
`maxRunningThreads` and `maxCrewPerCaptain` at least 1 (0 would stop all work without saying
why). A value outside that is ignored with a warning and the default applies.

**When changes take effect.** `helmd` reads `config.json` once, when it starts. Dispatch reads
the router settings and `widgetLines` from `helmd` when it starts. So after editing:

1. `helm daemon stop` (children get 5 s each to exit; a running turn is cut short, the thread
   comes back `interrupted`, and its captain is told on restart). An open Dispatch shows `helmd
   stopped` and leaves it stopped.
2. Quit Dispatch if it is open, and run `helm` again (it starts `helmd`).

Exceptions: `models.dispatch`, `models.dispatchThinking`, `pi.command` and `pi.extraArgs` for the
Dispatch itself are read by the `helm` launcher at each launch, so a restart of Dispatch alone is
enough for those. `pi.captainArgs`, `pi.crewArgs` and `pi.extraArgs` for children need a `helmd`
restart. `models.captain`, `models.crew.*` and `limits.maxCrewPerCaptain` set the starting
settings of captains created later; change existing captains with
[`/captain set`](#per-captain-model-thinking-and-limits).

### Environment variables

| Variable | Used for |
| --- | --- |
| `HELM_HOME` | State directory (default `~/.helm`). Set it to a temp directory to try Helm without touching your real state. |
| `HELM_SOCKET` | Socket path override. macOS limits a Unix socket path to 103 bytes; a deep `HELM_HOME` can exceed it, and `helm doctor` reports it. |
| `HELM_PI_BIN` | The `pi` binary to use everywhere, overriding `pi.command`. |
| `HELM_NODE` | The Node binary to start `helmd` with when Helm itself is launched from inside Pi. Must be Node 24+. |
| `CLOUDFLARE_API_KEY`, `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_GATEWAY_ID`, `CLOUDFLARE_GATEWAY_TOKEN` | The classifier; see [below](#the-clef-classifier-through-cloudflare-ai-gateway). |
| `HELM_CLOUDFLARE_CLIENT_ID` | The Cloudflare OAuth Client ID for `helm cloudflare login`, overriding `cloudflare.oauth.clientId`. |
| `HELM_ROLE`, `HELM_THREAD_ID`, `HELM_CAPTAIN_ID`, `HELM_TOKEN` | Set by Helm for its own Pi processes. Don't set them. The `helm` command removes stale ones before it starts Pi. |

Which `pi` Helm uses: `HELM_PI_BIN`, else `pi.command` if it isn't `pi`, else the first `pi` on
`PATH` that is **not inside a `node_modules` directory** (in a checkout, mise puts the
development copy of Pi on `PATH`, which would be the wrong one).

## Models and cost

### Who calls which model

| Caller | When | Default model |
| --- | --- | --- |
| Classifier | Each message with no address, if one is set up | Cloudflare Clef (a small, cheap model) |
| Dispatch | Each escalated message; status questions; creating or renaming captains | `claude-sonnet-5-5`, at your Pi default thinking |
| Captain | Each message routed to it; each batch of crew reports; each schedule; its setup | `claude-opus-5-5`, thinking medium |
| Crew thread | Every turn of every thread | by kind: opus / sonnet / haiku |

The big spender is normally crew threads on the `coding` kind, because they are long, tool-heavy
sessions. The captain is the second: it wakes for every batch of crew reports and for each
message you send it, and it runs on the most expensive default.

**One measurement of dollars per task.** In the last end-to-end run (Pi 1.6.0, the default
models, the tester's full Pi setup), a small task cost about **$0.55** by Pi's price table: the
captain's five turns on Opus 5.5 (setting itself up, starting a crew thread, reading its report
and asking to merge, merging; one more short answer after a switch to Sonnet) $0.41 together, one
`coding` crew thread on Opus 5.5 adding a function and its test to a toy Python repository
$0.12, and one dispatch-model turn $0.03. Most of it was prompt cache writes and reads of the
roughly 20k-token prompts your Pi setup adds. The same kind of task (add a `--verbose` flag and a
test to a toy CLI, then merge) with `models.captain` and `models.crew.coding` set to Sonnet 5.5
and lean captains (`pi.captainArgs` as below) cost **$0.14** for captain and crew, plus $0.03 in
Dispatch; the Sonnet captain delegated, asked before merging and merged as the Opus one did.
Real projects have bigger prompts and longer crew runs. Token counts from the build:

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

- **At a glance:** the counter at the foot of the app's sidebar. On a Claude subscription it
  shows the allowance left in the tightest window ("Claude 92% left"; hover for each login's
  windows and reset times), plus real API spend when there is some ("Claude 92% left · $0.20
  API": calls on an API key or a key from the environment, all time). It never shows the total
  or the subscription's API-equivalent dollars. When the limits cannot be read it says "Claude
  limits unavailable". Without a subscription login it shows the cost.
- **Where it went:** the app's **Costs** view (click the counter at the foot of the sidebar),
  `helm costs [captain] [--range today|7d|30d|all] [--json]`, or `/costs [range]` in Dispatch.
  They show the same breakdown for today, the last 7 or 30 days, or all time: the total with
  input, output, cache-read and cache-write tokens and the share of prompt tokens read from the
  cache (caching is what keeps long threads affordable; a low share on a busy thread is worth a
  look), then the spend by role, by model, by day, by captain, and the top threads (archived ones
  included). Sample, from a real week of Helm:

  ```text
  Costs, all time (since 2026-11-23): $93.57 · 1,480 model calls · cache reads 97% of prompt tokens
  tokens: 624k in · 1.1M out · 206.1M cache read · 6.3M cache write

  By role
    crew           $73.57   79%   1,264 calls
    captain        $19.22   21%     178 calls
    dispatch          $0.68   <1%      19 calls
    compaction      $0.10   <1%       2 calls
    classifier          —            17 calls (no cost data)

  Top threads (3 of 22)
       $18.83  helm-captain           Helm                   captain · claude-opus-5-5 · idle
       $13.09  helm-12                Images in Dispatch chat  coding · claude-opus-5-5 · archived
       $10.39  helm-10                Answerable needs-you…  coding · claude-opus-5-5 · archived
  ```

  The roles: **Dispatch** is the Dispatch model (its sessions under `~/.helm/dispatch/sessions/`);
  **captain** a captain's own turns; **crew** crew threads' turns; **compaction** the summaries
  that shrink a thread's context (Pi's own and Helm's [background ones](#compaction), whichever
  thread they were for); **summary** the [recent work](#recent-work) summaries; **classifier** the router's classifier calls, which report no cost, so
  they show as a count of calls at $0.
- **How it is counted.** helmd reads the usage Pi writes into every session file (each assistant
  message's tokens and cost by Pi's price table, each compaction summary's) into its usage
  ledger, `~/.helm/usage.jsonl`, which keeps the numbers after a session file is gone or a log is
  rotated. It reads new lines after each finished turn and every five minutes; the first start
  with the ledger reads every existing session file once (the backfill). Not counted: a
  [background summary](#compaction) discarded before it was saved (a session switch or stop in
  the middle of summarising), and anything Pi did not record.
- `helm status` and `/helm` show per-thread and total turns, tokens, cost (captains and crew
  only, from the thread records; the costs breakdown above also has Dispatch and compaction).
- Pi's own footer in Dispatch shows the Dispatch session's cost.
- `~/.helm/captains/<id>/threads/<thread>.json` holds each thread's `usage`.

### Making captains and crew cheaper or leaner

In rough order of impact:

1. **Use cheaper models.** Set `models.captain` and `models.crew.coding` to a cheaper model before
   creating captains, or change an existing captain with `/captain set <captain> --model
   anthropic/claude-sonnet-5-5 --coding anthropic/claude-sonnet-5-5`. You can also tell a captain
   in its `AGENTS.md` which kind to use ("use `simple` for anything not changing production
   code"). The captain is told to use the cheapest kind that will do the work, and `coding` when
   unsure.
2. **Keep threads lean.** Children load your whole Pi setup by default (that's what makes a crew
   thread "a full Pi session"). To strip it for captains, which rarely need your coding tools:

   ```json
   { "pi": { "captainArgs": ["--no-extensions", "--no-mcp", "--no-skills", "--no-prompt-templates"] } }
   ```

   Helm's own extension still loads (it is passed explicitly with `-e`). Do the same with
   `crewArgs` if your crew don't need your extensions; leave them out if they do. A bonus: a
   captain without a subagent-manager extension has no way to do work itself instead of
   delegating. Pi flags are Pi's: see `pi --help`. Checked end to end: a lean Sonnet captain
   with full-setup crew did a small task and its merge (WP9).
3. **Lower `limits.maxRunningThreads` and `limits.maxCrewPerCaptain`**: fewer parallel threads.
4. **Make routing cost nothing**: address captains with `@alias`, or set up the classifier so the
   Dispatch model isn't called per message. Set `models.dispatchThinking` to `low` or `off` (the
   Dispatch only routes), or point `models.dispatch` at a cheaper model.
5. **Be careful with captain schedules.** A "check every 10 minutes" schedule (the shortest
   allowed) is a captain model call every 10 minutes, whether or not you have Dispatch open, up
   to 20 schedules per captain.
6. **A subscription is billed as extra usage.** With Pi logged in to Anthropic through a Claude
   subscription, Pi warns that "third-party harness usage draws from extra usage and is billed
   per token, not your Claude plan limits". Helm's threads count. Set a limit for extra usage
   (<https://claude.ai/settings/usage>) before leaving captains working unattended, and read
   `$` figures as real spend.
7. **A smaller captain model.** Haiku 4.5 as a captain is cheap but was weaker in the live runs:
   before the prompt changes it answered a crew question you had reserved for yourself, wrote
   long report-style replies, and twice let a brief send a crew thread into your checkout. After
   the changes one small task on Haiku behaved (it delegated, the thread stayed in its worktree,
   two-sentence reply) but once ended a turn with tool calls only, which Dispatch now labels.
   Sonnet as a captain has not been tried. Opus 5.5 captains were the best tested.
8. **Compact earlier.** Every turn re-reads the whole conversation. Helm compacts captains at
   160k prompt tokens and crew at 200k by default ([Compaction](#compaction)); lower
   `compaction.<role>.swapTokens` (and `startTokens`) to keep turns cheaper still.

Everything above was only exercised against Anthropic models.

## Compaction

A long session gets slow, expensive (every turn sends the whole conversation) and worse at its
job well before the model's context window is full. Pi compacts on its own only near the window
(about 98% of 1M tokens for the Anthropic models), so Helm compacts its own sessions much
earlier, the way opencode does: it writes the summary **in the background** while the thread
keeps working, and swaps it in later, at a point between turns, with no model call at that
moment.

**How it works** (`src/extension/compaction/`, in every captain, crew and Dispatch session):

1. **Background summary.** After a turn, once the prompt has reached `startTokens` (captains
   120k, crew 110k), Helm summarises everything before a cut point that keeps about
   `keepRecentTokens` (25k, crew 15k) of the newest conversation word for word. Tokens here are
   real ones: the planner's characters / 4 estimate is scaled by what the provider reported for
   the session's own calls (code and tool output come out about 1.65x the estimate, so before this
   a crew's "20k kept" was about 40k). The cut is always at a
   finished message (a user or assistant message, never a tool result), so nothing of the turn in
   progress is summarised. The summary is written by `compaction.model` (default
   `anthropic/claude-haiku-5-5`; the session's own model when that one is not available) through
   the thread's own Pi credentials, with fixed sections: Objective, Requirements, Decisions, Work
   State, Next Move, Relevant Files, Important Context. From the second compaction on it is an
   *update*: the previous summary and the newer conversation are merged into one.
2. **Held, not applied.** The summary is kept (and saved in the session file as a
   `helm-compaction` entry, so a thread whose process was stopped while idle still has it). Using
   it right away would throw away the prompt cache for every turn until compaction is due.
3. **Swap.** Once the prompt reaches `swapTokens` (captains 160k, crew 140k), Helm swaps the held
   summary in at the next boundary between turns (Pi's `turn_end` or the end of the run, where Pi
   itself compacts): the old conversation is replaced by the summary and the kept recent part. A
   summary that is ready only after the run ended is applied while the thread is idle.
   **Catch-up.** What arrived while the summary was written and held would otherwise stay word for
   word too. So when, at the swap point, the held summary would keep more than `keepRecentTokens`
   plus a quarter of it, Helm first runs one *catch-up* summary in the background: the held
   summary updated with the conversation from its cut to a new cut that keeps about
   `keepRecentTokens`. The thread keeps working; the swap happens at the first boundary after the
   catch-up is ready, or with the held summary as it is once the prompt is `2 x keepRecentTokens`
   (at most 30k) past `swapTokens`. A crew thread's context after a swap is the fixed prompt
   (about 23k) plus the summary (about 4k) plus `keepRecentTokens`: about 45k with the defaults.
   A replay of 85 crew sessions (`test/compaction/replay.ts`, summaries taking 25 s + 1 s per 1k
   tokens) puts the median context after a swap at 53k, 35% of the size before it (the old
   settings: 68k, 48%), with a fifth fewer swaps.
   **Minimum growth.** After any compaction Helm does not summarise or swap again until the
   prompt has grown `minGrowthTokens` (40k) past its size right after the compaction (the first
   size Pi reports, or after a restart the first call after the compaction in the session file).
   Before, 71% of crew compactions came within five minutes of the previous one, each rewriting
   the prompt cache.
4. **After the swap.** A captain's summary ends with a **Helm state block** read from `helmd` at
   that moment, not written by the model: its crew threads that are not archived (id, name,
   state, branch), its open needs-you items (with your answer if you gave one) and its
   in-progress digest lines. Its next run starts with its `NOTES.md`, as before. A crew thread's
   task and its `CREW.md` are part of its system prompt, which survives compaction.

**Fallbacks.** Pi's own compaction stays on as the safety net, so the worst case is what Pi did
before:

- When Pi compacts on its own (its threshold, a context overflow, `/compact`), Helm hands it the
  held summary if there is one, or waits up to `waitSeconds` (60) for one being written (not on an
  overflow), or lets Pi write its own. After Pi's own summary a captain's next run also gets the
  state block.
- A held summary that no longer fits is dropped and a new one is started: when the session was
  compacted or rewound since, or when the part kept word for word has grown past half of
  `swapTokens`.
- After `maxFailures` (2) failed summaries in a row (no credentials for the summary model, a
  provider error, a reply that ignores the template twice), Helm stops trying and asks Pi for its
  own compaction at the next idle point past `swapTokens`; the count starts again after any
  compaction.
- Pi refuses to compact a session shorter than its own `keepRecentTokens` (20k); only matters
  with very low thresholds (the held summary then waits for the next turn boundary).

**What a summary loses.** Detail: exact wording, tool output, reasoning, anything the model did
not think worth keeping. Each compaction summarises the previous summary again, so for a captain
that lives for weeks old detail fades with every cycle. That is why a captain keeps its plan,
decisions and open questions in `NOTES.md` and its threads and questions are restated from
`helmd`, and why crew report findings in files (`report`). The full conversation stays in the
session file; only what the model is sent shrinks.

**Cost.** One summary call per cycle on the summary model, reading the summarised part (with
Haiku 5.5, cents). It is not a prompt-cache hit (Pi does not let an extension reuse the
session's cached prefix), and a summary that is never used (a captain that goes quiet between
`startTokens` and `swapTokens`) is paid for anyway.

**Why crew are lower.** A crew thread re-reads its whole context on every call, so what it costs
grows with the context, and each swap rewrites the prompt cache once. What decides the cost is
how small the context is after a swap and how much room is left before the next one: a replay of
a week of crew history (25k calls) put 140k swap / ~45k after at about 12% under the old
130k / ~70k, with a third fewer compactions; 120–160k were within 3% of each other once the
after-size was small. Some detail is lost (agents re-read a few files after a swap). Captains stay at 120k/160k: their cost is cache rewrites after idle gaps,
which idle compaction (below) handles. Raise `compaction.crew.*` if summaries hurt a big thread.

### Prompt cache and idle compaction

Anthropic keeps a prompt cache for 5 minutes by default; a request after a longer gap writes the
whole context again. A captain wakes after gaps of minutes to hours, so most of a captain's cost
was such rewrites. Two settings cut that:

- **1-hour cache** (`pi.cacheRetention`). helmd starts captain and Dispatch Pi processes with
  `PI_CACHE_RETENTION=long`, which Pi maps to `cache_control: { type: "ephemeral", ttl: "1h" }` on
  Anthropic requests (Pi's own provider, and the `pi-sub-anthropic` extension since its 04a7a6a: captain calls after a 5–60 minute gap hit the cache 108 times and missed 12 from Dec 3, against 4 and 127 before). Crew keep Pi's default (5 minutes): they run turn after
  turn. **A 1-hour cache write costs 2x the base input price, against 1.25x for 5 minutes**; reads
  stay at 0.1x. It pays when the captain wakes within the hour (the common case) and loses a little
  on a captain that is never woken again. Set `pi.cacheRetention.captain` to `short` to go back. Checked live with Haiku 4.5: with the variable a 17.9k-token prefix was a 1h write (`cacheWrite1h` 17905, $0.0358 = 2x), without it a 5-minute write ($0.0224 = 1.25x).
- **Idle compaction** (`compaction.captain.idleCompactMinutes`, default 50; 0 turns it off). A
  short gap now hits the warm cache, so Helm does not compact on every idle. When a captain has
  been idle that long (its 1-hour cache is about to expire), helmd compacts its session so that the
  next wake rewrites a small context, not 50-230k tokens. Only when the context is at least
  `idleCompactMinTokens` (default 60000). Because helmd stops idle Pi processes after
  `limits.idleStopSeconds` (5 minutes), the timer lives in helmd's supervisor, not in the Pi
  process: it starts a Pi process for the captain, sends Pi's `compact` command (the extension
  hands Pi the held background summary; with none held it first writes one with
  `compaction.model`, Haiku by default, not the session model), and stops the process again. It runs
  under the thread's lock: it never starts while a run is in progress, a new message starts the
  clock again, and a message that arrives during the compaction waits for it. The timer is in
  memory, so a helmd restart forgets it (a captain idle across a restart is not compacted). Keep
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
    "captain": { "startTokens": 120000, "swapTokens": 160000, "idleCompactMinutes": 50, "idleCompactMinTokens": 60000 },
    "crew": { "startTokens": 110000, "swapTokens": 140000, "keepRecentTokens": 15000 },
    "dispatch": { "startTokens": 120000, "swapTokens": 160000 }
  }
}
```

`captain`, `crew` and `dispatch` may also set `enabled`, `model`, `keepRecentTokens` and
`minGrowthTokens`. The values
are absolute prompt tokens (the whole request: system prompt, tools and conversation), not a
share of the context window. Captain and crew processes read them from `helmd` when they start
and every five minutes after, so a change applies after `helm daemon stop` and the next start of
`helmd`, like other settings. `"enabled": false` leaves only Pi's own compaction.

**Watching it.** `/activity` and the app show `summarising context in the background` and
`compacting its context` as steps. Captain and crew processes write one line per step to their
stderr (`[helm] compaction: …`). In the session file a compaction is a `compaction` entry; Helm's
have `details.helm` (`path`: `boundary` or `hook`) and the summary model's usage.

**Verified live** (`test/live/compaction.live.ts`, Pi 1.6.0, Haiku 4.5, thresholds of 1 token):
a held summary applied while idle through Pi's `session_before_compact` hook, one swapped in at a
turn boundary inside a run with two tool calls, both with Helm's own `firstKeptEntryId`, and a
code word from the first message recalled after both. **Not verified:** a real captain or crew
thread at the default thresholds.

## The Clef classifier through Cloudflare AI Gateway

This is optional. It replaces a dispatch-model turn per unaddressed message with a small fast
classifier call, and makes "yes, merge it" cheap and quick.

**Not verified: this procedure has never been run against Cloudflare.** The build machine had no
Cloudflare credentials, so no classifier request has ever been answered live. The request format
was checked against Pi's real transport with a fake `fetch` and against Cloudflare's published
documentation; whether Cloudflare accepts the request through a gateway and answers in the
expected shape is unconfirmed. The step "run `/helm-doctor --live`" below is how you find out.
Everything fails safe: if the classifier doesn't work, messages go to the Dispatch model.

How it works: Helm uses Pi's model registry (`classify`) with the first model of
`router.classifiers` that Pi knows and has credentials for. The default list is Clef Flash, Clef,
Clef through OpenRouter, then TypeSafe Jev. The Cloudflare models use Pi's `cloudflare-workers-ai`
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
   (Pi's `docs/providers.md` describes the credential formats.) The Dispatch process reads these, so
   they must be present when you run `helm`, not when `helmd` starts.
4. `helm doctor` should now say `✓ classifier credentials  ready: cloudflare-workers-ai (ready)`
   (plus the providers still missing) and, if you set the gateway, `✓ cloudflare ai gateway  in
   use: CLOUDFLARE_GATEWAY_ID set, …`. `helm doctor` cannot call the
   classifier itself (only a Pi process can); it only checks credentials.
5. In Dispatch run `/helm-doctor`. With credentials you should see something like:

   ```text
   classifier: cloudflare-workers-ai/@cf/cloudflare/clef-flash via Cloudflare AI Gateway "my-gateway" (…/ai/run with cf-aig-gateway-id and cf-aig-authorization)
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
   decided; `→ API  Dispatch model` means it escalated.

Caveats:

- The classifier's input includes your message text, the captains' names, purposes, headlines,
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
- **Refresh.** The access token lasts about an hour. Dispatch refreshes it when less than five
  minutes are left, under Pi's lock on `auth.json` (so two Dispatches refresh once) and stores the
  new tokens.
- **Precedence.** With a usable login (an account chosen, and a refresh token or an unexpired
  access token), Workers AI calls use it: `Authorization: Bearer <access token>` on the chosen
  account. Without one, or when a refresh fails, the classifier uses the API key and account id as
  before. `helm doctor` (`cloudflare auth`), `helm cloudflare status`, `/helm-doctor`
  (`classifier auth:`) and the app's Settings (Workers AI "credentials set (helm cloudflare login)") show which.
- **AI Gateway.** The gateway headers work the same with a login; an authenticated gateway still
  needs `CLOUDFLARE_GATEWAY_TOKEN` or a stored gateway credential.
- `helm cloudflare logout` removes the entry and asks Cloudflare to revoke the token.

### Classifier credentials in the app

The Helm app's **Settings** (the Settings button at the bottom of the sidebar, or ⌘,) takes the
credentials of the default classifier candidates instead of environment variables: Cloudflare API
key and account ID, optionally an AI Gateway ID and token, an OpenRouter API key, and a TypeSafe
API key. Above the fields it lists each candidate of `router.classifiers` as "credentials set"
or with what is missing, and **Test** sends `/helm-doctor --live` to the app's Dispatch and shows
its answer (one real classifier call).

- **Where they go.** helmd writes them to Pi's own `auth.json` (`$PI_CODING_AGENT_DIR/auth.json`,
  else `~/.pi/agent/auth.json`) as API-key credentials, the format `pi auth login` writes:
  `cloudflare-workers-ai` with `CLOUDFLARE_ACCOUNT_ID` in its `env`; with a gateway, also
  `cloudflare-ai-gateway` with `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_GATEWAY_ID` in its `env` and
  the gateway token as its key (the Cloudflare API key when you give no separate token, as Pi's
  own gateway provider does); `openrouter` and `typesafe` with their keys. Every Pi process reads
  that file, so Dispatch in a terminal uses them too, and so do your other Pi sessions (an
  OpenRouter key also makes OpenRouter's chat models available in Pi). Other entries of the file
  (your Anthropic login, say) are left alone. helmd takes Pi's lock on the file, replaces it
  atomically and keeps it mode 0600.
- **No restart.** Pi re-reads `auth.json` when it changes, and helmd tells Dispatch
  (`settings.changed`), which looks for a classifier again on the next message.
- **Secrets stay put.** The app sends a key once; helmd never sends it back, logs it or puts it in
  an error. Settings shows only "set" or "not set" (the account and gateway IDs, which are not
  secret, are shown). Clear removes a stored value. A value starting with `!` is refused (Pi would
  run it as a command; edit `auth.json` yourself for that).
- **Environment variables.** Pi prefers a stored credential to the environment, field by field
  for Cloudflare, so a key stored here wins over `CLOUDFLARE_API_KEY` and the others; a field you
  leave empty still comes from the environment. Exception: `CLOUDFLARE_GATEWAY_ID` and
  `CLOUDFLARE_GATEWAY_TOKEN` in Dispatch's environment win over the stored gateway, as before.
  Settings marks a variable "from helmd's environment" when helmd's own environment sets it (the
  app's Dispatch inherits helmd's environment; a terminal Dispatch has the shell's).
- **OpenRouter through `/login`.** If OpenRouter is signed in with `/login openrouter`, Settings
  says so and does not touch it; `pi auth logout openrouter` first to use a key instead.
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
its own icon); `helm app` opens it, and running the task again updates it. Elsewhere,
`mise run app:build` builds `app/target/release/helm-app` and `helm app` starts that. The app
(`app/`) is Rust with [Rune](https://github.com/anomalyco/rune) and the OpenCode look from
rune-kit, and it is another client of helmd, like Dispatch and the `helm` command.

**One build directory for every checkout.** mise sets `CARGO_TARGET_DIR` to
`~/.cache/helm/cargo-target` (override with `HELM_CARGO_TARGET_DIR`), so the main checkout and
every crew worktree share compiled dependencies: a worktree's first build recompiles only
`helm-app` (about 20 s) instead of all of Rune (2-5 minutes and 3-6 GB per worktree).
`app/build.rs` recompiles `helm-app` whenever a different checkout built last (mise sets
`HELM_APP_CHECKOUT`), and the `app:*` tasks copy the finished binary to
`app/target/release/helm-app`, so `helm app` and `app:install` always use this checkout's build.
Cargo locks the directory while it builds: a build may wait for another checkout's.

**Where routing happens.** The app never decides where a message goes. helmd's *Dispatch host* runs
Dispatch as one more Pi child (`pi --mode rpc`, `HELM_ROLE=dispatch`, the Helm extension) on the
same session file the terminal Dispatch uses, and the app sends what you type to it. So the router,
the classifier, the Dispatch model's escalation and every Dispatch command (`/captain …`, `/to`,
`/reroute`, `/digest`, `/helm-doctor`) behave exactly as in the terminal; their text output appears
in the chat as notices, and their questions (the fields of `/captain new`, the confirmation of
`/captain delete`) as dialogs.

**The window.**

| Part | Shows |
| --- | --- |
| Sidebar | Dispatch (with the router's last decision, and `⚑ N` while N needs-you items wait on you), each captain (state, headline, count of unanswered needs-you items), and helmd's version, running and waiting threads and total cost; click the cost for the Costs view. ⇧⌘B hides it; ⌘R reloads the window (see Reloading below). |
| Dispatch pane | Your messages, routing lines (`→ Board · clef 0.93`), the Dispatch model's answers, captain replies and needs-you cards (each item as it stands now: open, answered and waiting, resolved with your choice, or no longer needed; click an open or answered item to answer it), `↩ You answered …` markers (hidden when the card is right above; click to scroll to the card), notices, and crew lifecycle lines (`▸` started, `✓` finished, `✗` failed, `?` asking; click one to open the thread). The Dispatch model's turn streams in; Stop (or ⌘.) aborts it. The list icon shows tool calls and results. |
| Activity strip | Above the composer while anything runs: a spinner with `3 running · 1 queued`, then one row per running thread (name, what it is doing now, elapsed · cost so far), as the terminal's [activity widget](#live-activity-the-activity-widget-and-activity). Click a row to open the thread. Gone when nothing runs. |
| Needs-you strip | Above the composer (and above the activity strip) while any captain needs you: `⚑ 2 need you · 1 answered, waiting for the captain`, then one row per item (`⚑` open with its age, `✓` answered with your answer). Click a row to open the answer panel. Gone when nothing is asked. |
| Answer panel | Opens only when you click a needs-you item (strip, transcript card, captain pane): the item with its id and age, the linked thread or PR, the captain's options as choices with their descriptions, a field for a note or your own words (absent for pick-one items), Send answer, and **Go to <captain>** / **Open <thread>** to look first. Esc or ✕ closes it. After sending, the item shows as answered until the captain resolves it, and a short "Sent to <captain>." note shows beside the composer for a few seconds (✕ dismisses it sooner; a failure stays until dismissed). |
| Captain pane | Purpose, model, project, the digest (needs you, each clickable to answer; in progress; done) and the threads with state, model, branch and cost. Typing here sends `/to <captain> …` through Dispatch; slash commands go as typed. |
| Composer | In the Dispatch pane, `@` at the start opens the [mentions popup](#1-explicit-address) above the field. While the message starts with a complete `@name `, the line under the field says where it goes: `→ Board`, `creates captain “name”`, `@name is archived` or `@name matches …`. ⌘V with an image (or image files copied in Finder), or a drop of image files, adds [images](#images): thumbnails above the field, × removes one, a click opens it larger. |
| Thread panel | A thread's transcript (`thread.read`), its worktree and cost; Stop for a running thread. While it runs, a "now" block on top says what it is doing and lists its latest steps (failed tool calls in amber). |
| Costs | What the spend went to (click the counter at the foot of the sidebar): a range (today, 7 days, 30 days, all time), the total with its tokens and the share read from the cache, a bar per day (per hour for today; hover a bar for its cost), the split by role and by model, and tables of the top captains and threads (sortable by any column; click a thread to read it, a captain to open it). See [Watching spend](#watching-spend). |
| Settings | The projects root (a text field), archived captains (each with Restore) and the classifier's provider credentials (⌘, or the Settings button in the sidebar); see [Classifier credentials in the app](#classifier-credentials-in-the-app). |


### Context menus in the app

Right-click (or control-click) a sidebar row for its menu, a native macOS menu:

| Row | Items |
| --- | --- |
| A captain | **Open**; **Message…** (opens its pane with the composer focused, which sends `/to <captain> …`); **Settings** (its settings page); **Open Drive in Finder**; **Copy captain id**; **Archive captain…** |
| Dispatch | **Open**; **Message…**; **Costs** |
| The **Captains** header | **Restore <name>** for each archived captain (or "No archived captains") |

**Archive captain…** asks first and says what happens: the captain's running threads stop, it
leaves the sidebar, and its Drive, threads and worktrees are kept. Confirming calls
`captain.archive`; if that captain's pane, settings or one of its threads was open, the app goes
back to Dispatch (also when it was archived from a terminal). The same button is at the bottom of
the captain's Settings page. Archived captains are listed under Settings → **Archived captains**,
each with **Restore** (`captain.unarchive`, the same as `/captain unarchive`). Deleting a captain
is never offered in the app; use `/captain delete`.

**Starting and stopping.** If helmd is not running, the app starts it with `helm daemon start`
(the `helm` of the checkout it was built from, else `helm` on `PATH`; `HELM_BIN` overrides),
through your login shell, so an app opened from the Dock finds `node` and `pi` as a terminal does.
At launch it starts helmd at once ("Starting helmd…" in the sidebar footer) and waits up to 15 s for the
socket. After a later disconnect (a live-reload restart, a crash) it keeps reconnecting and starts
helmd only if it stays down for 10 s and `run/helmd.pid` names no live process (a restart in
progress). It starts helmd once per outage; helmd's own lock makes "already running" a success. If
the start fails or times out the footer shows the error, the command it ran and `~/.helm/run/helmd.log`,
with a Retry button. After `helm daemon stop` it waits and says so, as Dispatch does. The app's Dispatch keeps running
while the app is open, so captain replies show up as they arrive; `limits.idleStopSeconds` after
the app closes (and the Dispatch model is idle) helmd stops it. Its next start catches up like the
terminal Dispatch.

**Reloading.** ⌘R (View › Reload) reloads the window, as a browser's refresh does: the app drops
its connection to helmd, connects again, forgets what helmd told it (captains, digests, the open
thread's transcript, the Dispatch session and feed, needs-you history, costs, recent work,
artifacts) and fetches it all anew. The process keeps running, and so do the view (Dispatch, a
captain pane, Settings or Costs), the open thread or artifact, the panes, the feed/Transcript and
tool-call toggles, and every draft (composer text, selection and images, an open needs-you answer,
typed Settings fields). The sidebar footer says `Reloading…` until it is back. While a message is
being sent ⌘R does nothing and the footer says so; when helmd isn't reachable it says that instead.

**The app and the terminal Dispatch.** Two Pi processes must not write the same session file, so
they take turns. `helm` stops the app's Dispatch if the app is closed, and refuses while it is open:
close the app or run `helm dispatch stop`. The app's Dispatch does not start while a terminal Dispatch
is connected (the app says so; Retry once you closed it). `helm dispatch status` shows the app's
Dispatch.

**Running a command from a reply.** A code block tagged `sh`, `bash`, `zsh`, `shell` or `console`
in a Dispatch reply has Copy and Run above it (other languages, untagged blocks and inline code have
none). Run opens a new window of your default terminal: the app macOS opens `.command` files with
(`open <file>`; Terminal.app unless you changed it, e.g. Rex through Rex Launcher), or
`HELM_TERMINAL=iTerm` (another app name for `open -a`). Buttons and messages name it ("Rex",
"Terminal", else "your terminal"). It opens in the replying captain's project directory, or `~` for Dispatch's own
replies. The window shows the command and runs it only when you press Return (Ctrl-C cancels); the
whole block runs as one script (`bash` for `bash`, `sh` for `sh`, else `zsh`), `$ ` prompts and a
console block's output lines removed, and the window then stays on a shell in that directory.

**Commands a captain proposes.** When a captain or crew thread needs you to run something (a login,
a token rotation), it proposes the command with `propose_command` instead of describing it. It
shows as a needs-you card: what it is for, the exact command, the directory and who proposed it,
with **Run**, **Open in terminal**, **Copy** and **Decline**. Nothing runs unless you click Run or
Open in terminal.

- **Run** runs it right in the card, in that directory: the answer panel opens on a terminal that
  takes your typing, so you can answer prompts, type a password or 2FA code, or use a full-screen
  program (the terminal grows while one is on screen). ⌘V pastes; other ⌘ shortcuts stay the
  app's. While a program reads a password, the card says *Typing is hidden*: what you type is not
  shown and never goes to the proposer. **Stop** interrupts it (Ctrl-C, then harder after a few
  seconds). When it ends the card shows `✓ Ran · exit 0` (or `✗ Ran · exit 2`) under the final
  screen. Quitting Helm while a command runs asks first, and stops it if you quit.
  ![A proposed command run in the card: its output, a password typed with typing hidden, and the exit status](images/inline-run.png)
- **Open in terminal** opens it straight away in a new window of your default terminal (or
  `HELM_TERMINAL`), as before: no Return to press, the window stays on a shell afterwards.

Either way the captain gets the exit status and the output's last 40 lines (escape codes removed;
untick *Share the output's last lines* to send only the status), and the item is resolved. Decline
tells the captain it did not run; *Stop waiting* on a command running in your terminal stops the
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
press **Cancel plan**, in the document's bar or on its needs-you item in Dispatch, instead of
answering every decision. It asks first and takes an optional reason. Then the open cards read
*Plan cancelled* and take no picks, unsent picks and notes are discarded (a changed answer goes
back to what you sent), the needs-you item is dropped, and the agent that published the doc gets
one message, with your reason, telling it not to act on those decisions. **Reopen plan** in the
bar undoes it. If the agent later publishes a new version with open decisions, they are open again
and a new needs-you item appears.

![Cancel plan's confirmation, with a reason](images/cancel-plan.png)
![A cancelled plan: the cards read "Plan cancelled", the bar offers "Reopen plan"](images/plan-cancelled.png)
![Cancel plan on a document's needs-you item in Dispatch](images/needs-you-cancel-plan.png)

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
same draft. Switch views or captains or scroll in between as you like. Scrolling still works while
picking, and holding ⌥ lets clicks through to the app. Esc steps back: it closes the note box, then
stops picking, then asks whether to discard the draft (Esc again keeps it); Discard asks first
too. ⌘↩ or **Send** sends them
all as one message to the Helm captain, with a screenshot per view (and per scroll position),
each pin drawn where it was put, and the message says which screenshot each annotation is on.
The Helm captain is the one with id or alias `helm`, else one whose project directory is a Helm
checkout (a git remote on github.com/just-be-dev/helm), else one named Helm (archived captains do
not count). When you have none, Send creates it first, as `/captain new` would: named Helm (Helm 2
when an archived captain holds that name), in your local Helm checkout when the app finds one (the
checkout it was built from, else `~/Code/helm`), otherwise with no project directory. Its purpose
tells it to own your copy of Helm, to clone it if needed, to make and install changes there, and to
offer (never without asking) a pull request upstream when a change is done. The confirmation then
says *Created a Helm captain and sent 2 annotations*.

**Checking it without helmd.** Every build has Rune's headless tooling: `mise run app:snap`
renders the sample scenes (`dispatch`, `mention`, `stream`, `activity`, `needs`, `cards` (needs-you cards in each state), `commands` (Run buttons on shell blocks), `proposed`/`proposed-panel`/`proposed-captain` (proposed commands), `inline-running`/`inline-password`/`inline-fullscreen`/`inline-ended` (a command running in the card), `captain`, `dialog`, `offline`, `no-network`/`no-network-checking`/`no-network-retried` (the offline footer and its retry button), `settings`, `costs`, `images`, `viewer`, dark and light) to
`app/target/snaps/`. `HELM_APP_CONNECT=1 helm-app --realtime --script s.json --snap out.png --at 20`
drives a real helmd with scripted input (`app/scripts/live-notes.json` addresses a captain named
Notes).

## The browser extension

A side panel in Chrome (or Arc, Brave, Edge) for asking for changes to the page you are looking
at: point at elements, say what should change, and Dispatch sends it to the captain that owns the
page. The captain gets the URL, the elements' selectors, text, styles and source location, and the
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
show as pills above the input. **Enter** sends (⇧↵ for a new line). The input works like Dispatch's:
type `@` for a list of captains (↑↓, Tab or Enter to pick, Esc to close); `@docs ` at the start
sends the message to Docs whatever the page is, and the line under the input says where it will
go (`→ Docs`). ↑ in an empty input recalls earlier messages, a pasted image goes along with the
message, and `/captain list` or other Dispatch commands run as in the app. Every message goes to Dispatch as yours, like one
typed in the Helm app, and Dispatch's router sends it on; you never pick a captain. The panel shows
your message with where it went ("→ Acme site") and the reply, from the captain or from Dispatch.

To help the router, Helm matches the page to captains and sends the match with the message as a
hint (the header shows it: "Looks like: Acme site"):

- a site listed in a captain's deployments (`digest.deployment`, shown in the digest),
- a `localhost` dev server running in a captain's project directory, one of its crew worktrees,
  or a monorepo that contains the project,
- a `file://` page inside a project directory.

The router treats the match as strong evidence, but an `@address` in your text wins, and a message
that is clearly about another captain's area goes there. With no match, Dispatch decides from the
URL and your text. The URL, title and match always go; "Page context" adds the picked elements and
the viewport, "Console errors" the page's last errors, "Screenshot" the visible tab as an image.
Sending needs helmd's Dispatch, like the app: while Dispatch is open in a terminal (`helm`), the
panel shows an error instead.

If the panel says "native host missing", run `helm browser install` again. `mise run
browser:e2e` runs the end-to-end smoke test (Chrome for Testing, a test helmd, no model calls).

## When the network is down

When the Mac loses its connection, Helm waits instead of failing every call. The app's sidebar
footer says "Offline: waiting for the network" (Dispatch's terminal footer says it too), a
thread whose run failed on the network shows `waiting for network`, and messages you type to
Dispatch are held. `helmd` checks again after 2 s, 5 s, 10 s, 20 s, 30 s, then every minute; once
the network answers, the waiting threads continue the same turn (with a short pause each, longer
for a thread that failed several times) and Dispatch answers what it held.

You don't have to wait for the next check:

- **The app**: the refresh button (↻) at the end of the offline line checks now. While it checks
  the line reads "Offline: checking the network…". If the network is back, the line goes away and
  the waiting threads resume at once, without their pause; if not, "Checked: still offline"
  appears under it (hover for the error) and `helmd` keeps checking on its own.
- **One thread**: open a thread that is `waiting for network` and press **Retry now** in its
  header; the same check, then only that thread resumes.
- **The shell**: `helm network retry [thread]` does the same. It prints `Online. Resumed …` (exit
  0) or `Still offline: <error>` (exit 1); `--json` prints the `network.retry` result.

## Restarting helmd

`helmd` loads its code when it starts, so new code (a merge, a `git pull`, an upgrade) goes live
with a restart. [Live reload](#live-reload) does it by itself; `helm daemon restart` does it by
hand. There are three kinds:

| Command | What happens to running turns |
| --- | --- |
| `helm daemon restart` | Restarts now. Running turns are cut short, as with stop and start: they come back `interrupted` and their captains are told. |
| `helm daemon restart --drain` | **Drains.** No new turn starts: messages from you, crew sends, reports and schedules wait on disk. Running turns get `daemon.restartGraceMinutes` (default 5) to finish; whatever still runs then is paused at a tool boundary. `helmd` restarts as soon as nothing runs, and the paused threads resume on the new `helmd`. The command returns at once. |
| `helm daemon restart --when-idle` | Waits until nothing has run for `dev.quietSeconds`, however long that takes; nothing is held back meanwhile. |

`--at <time>` schedules a restart instead: `+10m`, `+1h30m`, `14:30` (the next time the clock
shows it) or an ISO time. At that time it starts draining (or waiting, with `--when-idle`). A
scheduled restart is kept in `run/restart.json`, so it still happens when `helmd` crashed or was
stopped and started again before then. `--cancel` drops a pending or scheduled restart; a drain
that is cancelled starts what waited and resumes threads it had paused. A second request joins
the first: a drain wins over when-idle, an earlier `--at` wins, and the grace period keeps its
deadline.

**What a draining thread sees.** A turn that is running keeps going and still takes your
`!queue` and `!steer` messages; an `!interrupt` is steered into it instead (an interrupt would
start a new turn). When the grace period ends, Helm takes back the messages queued into the turn
and aborts it the way Pi's Escape does: the agent stops after the tool call that runs now returns,
so no file write is cut in half by Helm. (Pi does pass its abort signal to a running `bash`
command, which ends a long build or test run early; the model sees that in the tool result when it
resumes.) A thread that is compacting is left to finish first; compaction counts as running. The
thread shows `paused for restart` (state `interrupted`) and its captain hears nothing: the pause is
not a crew report. When the new `helmd` starts, each paused thread gets, on the same Pi session,
`[helm] helmd restarted while you were working; your turn was paused between tool calls for it.
Continue where you left off.`, followed by whatever waited for it; its state then reads `running
(resumed after restart)`. Messages that waited for idle threads are delivered once, as after any
restart.

**What you see.** The terminal Dispatch shows one quiet line when a restart is scheduled, starts
draining and starts pausing, and a footer such as `helmd restarting in 3m (draining 2 threads)`
that counts down; after the restart, `helmd restarted; 1 thread(s) paused for it resume now
(board-4).`. The app shows the same footer line under the sidebar's counts, and threads read
`paused for restart` or `running (resumed after restart)`. `helm daemon status` prints the phase,
the deadline and what it waits for:

```text
restart draining since 2026-03-02T10:00:00.000Z: helm daemon restart; no new turns start; waiting for board-captain, board-4; running turns pause in 3m (2026-03-02T10:05:00.000Z)
```

If something is still busy 2 minutes after the pause (a Pi process that does not answer, the
hosted Dispatch in a long turn), `helmd` restarts anyway, and whatever was cut short then comes
back `interrupted` as with a plain restart. A restart that fails to come back loses nothing: the
messages wait on disk (`captains/<captain>/pending/<thread>.json`), and the next `helmd` that
starts delivers them and resumes the paused threads.

A `helmd` from before draining restarts (the one you restart onto this code) does a when-idle
restart for `--drain` and refuses `--at`; restart it once with `--when-idle`.

## Live reload

When Helm runs from a git checkout (`bin/helm` linked with `mise run link`, which is how `helm
doctor` shows `extension …/src/extension/index.ts`), a new commit on `main` of that checkout is
picked up by everything that is running, with no steps of yours: a merge of a crew branch, your
own commit, a `git pull`. You turn it on once:

1. Restart `helmd` on code that has live reload: `helm daemon restart --when-idle`. (A `helmd`
   from before it has no restart method; the command then waits in your terminal until no thread
   runs, and stops and starts it.)
2. Install the app once more so it can relaunch itself: `mise run app:install`.
3. Quit and reopen the terminal Dispatch (`helm`), or run `/reload` in it.

From then on it is on by default; `"dev": { "liveReload": false }` in `config.json` turns it off
(read again at each change, no restart needed). An npm install (no `.git`) never live-reloads.

**How a change is noticed.** `helmd` reads the checkout's `.git/HEAD` and the branch's ref every
2 seconds (files only, no `git` process). A change applies when `HEAD` is on `dev.branch`, points
at a commit other than the one `helmd` started from, no merge, rebase, cherry-pick or revert is in
progress (`MERGE_HEAD`, `rebase-merge`, … or a locked index), and all of that held for
`dev.settleSeconds`. So a conflicted merge is waited out until you commit or abort it, a burst of
commits applies once, commits on other branches and in crew worktrees (which share the repository
but have their own `HEAD`) are ignored, and switching the checkout back to `main` counts as a
change. `helmd` itself watches, rather than git hooks or a launchd agent: it is the one process
that is always there while Helm runs, it knows which threads are busy, and it needs no setup.

**What reloads.** `git diff --name-only` between the two commits says what changed; helmd's code
and the extension's code are the import graphs from `src/daemon/main.ts` and
`src/extension/index.ts`, so `src/protocol/` is both, `src/cli/` neither (every `helm` command is a
fresh process), and docs nothing. In order:

| Changed | What happens |
| --- | --- |
| `package.json`, `package-lock.json` | `dev.installCommand` first. If it fails, nothing else applies (the new code may need the packages); Dispatch and the app show the error. Your uncommitted `package-lock.json` is not rewritten (`--no-save`). |
| extension code | The terminal Dispatch runs Pi's `/reload` (as `/helm-reload`) once its model is idle **and its editor is empty**; until then the footer says `Helm updated: reloads once the editor is empty (or run /reload)`. Captain and crew Pi processes with nothing to do stop now, busy ones as soon as their turn ends; each starts on the new code with its next message, like after an idle stop. Dispatch `helmd` hosts for the app does the same. |
| `app/` | `dev.appInstallCommand` (about a minute). A failed build leaves the installed app untouched; the app and Dispatch show the end of the build output, and `~/.helm/run/live-reload.log` has all of it. The running app notices its new binary and relaunches itself (below). |
| helmd's code | `helmd` restarts **draining** ([Restarting helmd](#restarting-helmd)): no new turn starts (messages wait on disk), running turns get `daemon.restartGraceMinutes` (5) to finish, and those still running then pause at a tool boundary and resume after the restart. So the thread whose merge triggered the reload usually finishes its turn first, and a system where some thread always runs still restarts within minutes. With `dev.restartMode: "idle"` it waits instead until no thread has a turn running or waiting for a slot, the hosted Dispatch is not busy, and that has lasted `dev.quietSeconds`. Either way it shuts down like `helm daemon stop` but leaves no `stopped` marker and starts its successor on the same socket from the same entry file; Dispatch, the app and `helm` commands reconnect by themselves. `helm daemon status` shows the pending restart. |

The same restart is a command: see [Restarting helmd](#restarting-helmd).

**The app.** The installer (`mise run app:install`, which live reload runs) quits the running
Helm.app, swaps the bundle and opens the new one, but not while the app says it is busy: while a
message is being sent, a dialog is open, a Settings field is unsaved, or you are typing (a
non-empty draft that changed in the last 30 seconds). It waits up to 15 minutes, then gives up
and the build counts as failed. The same rule holds when the app notices a new executable by
itself (it looks every 3 seconds; then the sidebar footer says `New build installed; relaunches
when idle (…)`). That watcher is on only when the app runs from an app bundle;
`HELM_APP_RELOAD=1` turns it on for a `cargo run` build, `HELM_APP_RELOAD=0` off.

Your drafts survive any quit: the Dispatch composer (text, caret and selection, pasted images)
and an open needs-you answer. The app writes them to `~/.helm/run/app-restore.json` (readable by
you only; images in `app-restore-images/` beside it) a second after you stop typing and again
when it quits, so a relaunch, ⌘Q or a crash keeps them. The next start puts them back in their
fields and deletes the file; nothing is sent. Within 5 minutes it also reopens the same view
(Dispatch, captain pane, Settings or Costs) and the open thread. Dialog answers and unsaved
Settings fields are not saved (they hold the relaunch instead).

**Edge cases.**

- A failed `npm install` or app build: the old code (or app) keeps running, a warning appears in
  Dispatch and the app, and the next commit tries again.
- With `dev.restartMode: "idle"`, a thread that never goes idle holds a `helmd` restart back;
  `helm daemon status` names it, and `helm daemon restart` (plain) forces it, `--drain` drains it.
- A turn that starts in the instant between the idle check and the shutdown (idle mode) is
  interrupted like any restart, and its captain is told.
- Uncommitted edits in the checkout are not watched; the code on disk is what loads at the next
  restart anyway.
- History rewritten under `helmd` (a reset, a force-pull): when the diff cannot be computed,
  everything counts as changed.
- `mise run app:install` needs `mise` and `cargo` on `helmd`'s `PATH` (a `helmd` started from a
  terminal or by the app has your login `PATH`); otherwise set `dev.appInstallCommand` to full
  paths.

## What keeps running when Dispatch is closed

Closing Dispatch stops only the Pi process you type in: the widget, the router and the
classifier. **`helmd` and everything it started keep running.** In particular:

- Captains and crew threads that are mid-turn finish their turns and report. A captain reacts to
  reports, so a chain of work can continue for a long time with no Dispatch open.
- Scheduled wake-ups fire (while `helmd` runs).
- Needs-you items wait for you. Nothing notifies you outside Dispatch; `helm needs` from a
  shell lists them (and `helm answer` answers one), and Dispatch shows what you missed on your
  next `helm`.
- Idle threads' processes stop after `limits.idleStopSeconds`; `helmd` itself stays up idle.

`helmd` is not a system service: nothing starts it at login, and there are no desktop
notifications. After a reboot it is down (no schedules fire, no work happens) until you run
`helm`, `helm daemon start`, or a command that needs it (`helm send`, `helm open`, `helm captain
set`). Looking (`helm status`, `digest`, `captains`, `threads`, `worktrees`) never starts it.

**To stop everything:**

1. `helm daemon stop` (add `--force` to give children 1 s instead of 5 s), Dispatch open or not.
   It refuses new messages, saves what is waiting, stops every Pi child, and exits. Runs that
   were cut short are marked `interrupted` the next time `helmd` starts, and their captains are
   told then.
2. It stays stopped: an open Dispatch shows `helmd stopped · … · helm daemon start` and does not
   start it again (checked live), and `helm status` answers "helmd is stopped". After a crash
   (no deliberate stop) an open Dispatch does bring it back.
3. `helm daemon status` says it is not running (exit code 3).

Starting it again (`helm daemon start` or `helm`) resumes interrupted work: each interrupted crew
thread reports to its captain and each interrupted captain is told to continue, which are model
calls. A captain is woken this way by at most two starts in a row without finishing a run; after
that its thread goes to `error` and waits for you, so a `helmd` that keeps crashing does not buy a
captain run every time.

Stopping does not wait for running turns to finish. If you want them to finish, wait until
`helm status` shows `0 running` first.

A stray crew process cannot outlive `helmd`'s stop in normal operation. If you suspect one,
`ps aux | grep 'pi --mode rpc'` shows them. Commands a thread's shell tool started can outlive a
Pi process that was killed from outside; see [What threads can do on your
machine](#what-threads-can-do-on-your-machine).

## Resetting and uninstalling

- **Remove the command:** delete the symlink (`rm ~/.local/bin/helm`, or `$HELM_BIN_DIR/helm`).
- **Forget one captain:** `/captain delete <captain>` (its files move to `~/.helm/deleted/`).
- **Reset everything:** `helm daemon stop`, quit Dispatch, then delete `~/.helm`. That removes
  the captains, sessions, Drives, routing log and worktrees. (`helm worktrees --remove` first
  cleans up the finished worktrees and merged branches properly.)
- **Then clean git.** Crew worktrees are registered inside your project repositories
  (`.git/worktrees/`), and their branches `helm/<captain>/<thread>` live there too. After deleting
  `~/.helm`, run `git worktree prune` in each project, and delete the branches you don't want
  (`git branch --list 'helm/*'`).
- Helm never touches Pi's own state (`~/.pi/agent`) except through Pi itself; Dispatch's Pi
  sessions are under `~/.helm/dispatch/sessions`.

## State on disk

Everything is under `HELM_HOME` (default `~/.helm`). Only `helmd` writes to it, with atomic
writes; you can read any of it, and hand-edit the Drive Markdown files.

```text
~/.helm/
  config.json               your settings (you write it; Helm never does)
  DIGEST.md                 global digest, rendered by helmd
  events.jsonl              event log (every event has a seq); Dispatch catches up from it
  events.1.jsonl            older events, moved out when events.jsonl was compacted
  routing.jsonl             routing decisions and /reroute corrections
  routing.1.jsonl           older routing records
  usage.jsonl               the usage ledger: spend by source, hour, model and kind (helm costs, the app's Costs)
  run/helm.sock             the JSON-RPC socket, mode 0600
  run/helmd.pid             single-instance lock
  run/helmd.log             helmd's log (what `helm daemon logs` shows); helmd.1.log the previous part
  run/stopped               present while helmd is stopped on purpose (helm daemon stop)
  dispatch/                   Dispatch's working directory
  dispatch/sessions/          Dispatch's Pi sessions
  dispatch/launch.json        the model/thinking the launcher last passed to Dispatch
  profiles/profiles.json    profiles: ids, names, descriptions, the default (no secrets)
  profiles/<id>/            a profile's Pi agent dir: its own auth.json (0600), links to ~/.pi/agent
  captains/<id>/
    captain.json            name, alias, purpose, project dir, model, crew models, limits, profile, state
    schedules.json
    needs-you-history.json  how the last 200 needs-you items ended (resolved or dropped, with your answer)
    drive/                  AGENTS.md  CREW.md  NOTES.md  DIGEST.md  digest.json  skills/  reports/  handoffs/
    threads/<thread>.json   per-thread metadata: state, model, worktree, usage, last reply
    sessions/<thread>.jsonl Pi session files of the captain (<id>-captain) and its crew (<id>-<n>)
    pending/<thread>.json   messages not yet inside a Pi process (so none is lost on a crash)
  worktrees/<captain>/<thread-slug>/    crew git worktrees (or scratch directories)
  deleted/<id>-<timestamp>/             a deleted captain's directory
```

Notes:

- Session files are ordinary Pi sessions; `helm open <thread>` or `pi --session <file>` reads them.
- **The logs have a size limit.** When `events.jsonl` passes 32 MB, `helmd` keeps its newest
  8 MB (tens of thousands of events) and moves the rest to `events.1.jsonl`, replacing the
  previous one; `routing.jsonl` does the same at 8 MB, keeping 2 MB; `run/helmd.log` is copied to
  `helmd.1.log` and emptied at 10 MB. So each stays below about twice its limit. A Dispatch that was
  closed so long that the events it missed were compacted away says so and lists what is open
  instead of replaying. The `.1` files are for you; Helm does not read them, except that the
  usage ledger reads classifier calls out of `routing.1.jsonl` when `routing.jsonl` was compacted
  before it got to them. `usage.jsonl` has no such limit: it rewrites itself to one line per
  session file when it passes 4 MB.
- `routing.jsonl` and the sessions contain your messages and your code's content; keep the
  directory private (the socket is created `0600`, and `run/` is `0700`).

## Troubleshooting

Start with `helm doctor` (shell) and `/helm-doctor` (in Dispatch). `helm doctor` checks the
environment without starting anything: Node for the CLI and for `helmd` (24+), the `pi` found and
its version, the extension file, `config.json` (with warnings), the socket path length and mode,
whether `helmd` answers, each configured model against `pi --list-models`, and classifier
credentials. A healthy fresh install is the output in the README. A broken config looks like:

```console
$ helm doctor
…
! config                  /tmp/hd.3Yh8/config.json: config.json: ignoring limits.maxRunningThreads (wrong type or out of range)
…
✗ model crew trivial      anthropic/claude-haiku-9 is not in `pi --list-models` (unknown model or no credentials)
! classifier credentials  none (cloudflare-workers-ai (not_ready), openrouter (not_ready), typesafe (not_ready)): every message escalates to the Dispatch model
```

(`helm doctor --json` prints `{ "ok": …, "checks": […] }`.) It exits 1 on any `✗`.

`/helm-doctor` runs inside Dispatch and reports what Dispatch itself sees:

```text
Helm doctor
mode: tui · HELM_HOME /tmp/hd.CQ3y
connection: connected · socket /tmp/hd.CQ3y/run/helm.sock
helmd 0.1.0 pid 84258 · up 1s · events head 1
captains 3 · threads 10 · running 6 · processes 0
router: minConfidence 0.7 · minMargin 0.2 · timeout 3000 ms
dispatch: events cursor 1
classifier: none available; messages without an @address go to the Dispatch model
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
| Widget says `offline` or `reconnecting · as of …` | `helmd` is down after a crash. Dispatch tries to start it again before every reconnect; `helm daemon start` and `helm daemon logs` otherwise. After it is back, `/reload` redraws. |
| Widget says `helmd stopped · … · helm daemon start` | Someone ran `helm daemon stop`. Nothing runs until `helm daemon start` (or quitting and reopening Dispatch). |
| `helm status` says "helmd is not running" | It is not running, and looking does not start it. `helm daemon start`. |
| Every message, even obvious ones, is slow and goes through the Dispatch model | No classifier (the default). Address captains with `@alias`, or [set one up](#the-clef-classifier-through-cloudflare-ai-gateway). `/helm-doctor` says which candidate is missing credentials. |
| A message went to the wrong captain | `/reroute <captain>`. To prevent it: address it, sharpen the captains' purposes (ask Dispatch to update them), and let the classifier learn from corrections. |
| `/captain new … --dir code/x` fails: "projectDir must be an absolute path (or start with ~/)" | A relative path. Write the full path or start it with `~/`. |
| The Dispatch model says it cannot run a command or call a tool from my setup | By design: it may only read and search files and use Helm's tools. Send the work to a captain. |
| `helm worktrees --remove` removes nothing | Each entry says why: the thread is still active, its branch is not merged, or the worktree has uncommitted or untracked files (often a tool cache such as `.pi-lens-probe-home/`; delete it and retry). |
| A captain answered "(the captain ended its turn without a reply; …)" or an empty reply | The model ended a turn with tool calls only (seen on Haiku). `helm digest <captain>` shows its state; ask again. |
| A thread shows `✗` / state `error` | A provider error after Pi's retries (for example `overloaded (529)`), a crash, or a timeout. Nothing restarts it automatically: send it (or its captain) a message. Details: `/thread <id>`, `helm threads <captain> --state error`, `helm daemon logs`. A captain's own error also shows a notice "stopped with an error … Send it a message to retry." |
| Work is slow, threads show `idle (queued)` | You are at `limits.maxRunningThreads`. `helm status` shows "waiting". Raise it, or wait. |
| `crew_start` fails with "has 12 crew threads (limit 12)" | Archive finished crew threads (or ask the captain to), or raise `limits.maxCrewPerCaptain`. |
| A crew thread is stuck in `needs_input` | It asked its captain; the captain may have passed it on as a needs-you item. Answer it, or message the thread in `/helm`. |
| The captain keeps waking itself and spending | See the loop guard under [Crew threads](#limits-queues-and-guards); look at `helm daemon logs`; stop it with `/to <captain> !interrupt stop what you are doing`, or select it in `/helm` and press `s`. |
| My config change did nothing | `helmd` reads config at start: `helm daemon stop`, then `helm`. Existing captains keep their settings; use `/captain set`. `helm doctor` (and `helm`) print warnings for values of the wrong type, out of range, or under unknown keys. |
| `git worktree` errors, `branch already exists` | Helm picks a free name itself, so this comes from your own git commands. `helm worktrees` shows Helm's; `git worktree prune` after deleting directories by hand. |
| `helm send` says a word "looks like an option" | A word starting with `-` inside the message. Use `helm send <captain> -- <text>` or pipe the text through `-`. |
| Lines like "MCP servers need attention" appear in Dispatch | That is Pi, from your own MCP setup, not Helm. |

Where to look: `helm daemon logs -f` (the supervisor logs every child start, crash and
decision), `~/.helm/routing.jsonl` for routing, `/thread <id>` and `/helm` for what a thread
did, the session files for everything.

If you need to report a problem: `helm doctor --json`, the last lines of `helmd.log`, and
the `routing.jsonl` record for the message.

## Known limits

Most were found by the people who built Helm and are open. None is hidden by the interface, so
you may meet them:

- **The Clef classifier has never answered a live request**, and the authenticated-gateway header
  has never been sent to Cloudflare (see [setup](#the-clef-classifier-through-cloudflare-ai-gateway)).
  Routing without it, by `@address` and the Dispatch model, is the verified path.
- **Only Anthropic models, and only macOS, have been run end to end.** Verified live: Dispatch
  (Sonnet 5.5, Haiku 4.5), Opus 5.5 captains and crew, Haiku 4.5 captains for one small task,
  on Pi 1.5.2 and 1.6.0. Other providers, Linux and Windows are untested; the daemon uses a Unix
  socket and `git`.
- **Threads are not sandboxed** and load your whole Pi setup; see [What threads can do on your
  machine](#what-threads-can-do-on-your-machine).
- **Weaker captain models** (Haiku 4.5) disobey reserved decisions and over-report more than Opus;
  the prompts were tightened after those runs and re-tested once. A captain forwarding a crew
  question to you (`ask_captain` → needs-you) was not run on Opus.
- **`helm open` on a thread that is mid-turn aborts the turn.** If it was a captain reading a
  crew report, the report is in its session but it never acted on it.
- **A captain's turn that neither answers you, nor changes its needs-you list, nor asks a
  question stays out of Dispatch.** So "merged" after you approve a merge may appear only in
  the digest and widget. Questions are shown, and captains are told to file them as needs-you
  items too.
- **A message you send while a captain is busy joins its current run**, and the run's last reply
  is shown as the answer to everything it took in. Usually that reply was written after the
  captain read your message; with unlucky timing (a message arriving as the run ends) the reply
  shown under it may have been about something else. Ask again if it does not fit.
- **`helm_route` can refuse more often than needed.** Escalations the Dispatch model answers itself
  without routing stay open, and a later routing call without a message id is then refused (the
  refusal lists the ids).
- A retry of exactly one kind of send, one that Pi refused, after a `helmd` restart, could
  deliver it twice.
- Dispatch's footer status keeps the last routing line (`→ API · started`) after `/reroute`.
- `helmd` is not a login service; there are no desktop notifications.
- Worktrees hold tracked files only; `CREW.md` has to say how to set one up. Tool caches your
  extensions leave in worktrees keep `helm worktrees --remove` from removing them until you
  delete the caches.
