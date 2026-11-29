# Dispatch as a feed

Status: **v1 is built** on branch `helm/helm/dispatch-as-a-feed-design-proposal` (`app/src/feed.rs`,
scenes `feed`, `feed-long`, `feed-transcript`). The sections after "v1 as built" are the original
proposal; where v1 differs from them (mostly the order), "v1 as built" wins.

## v1 as built

![Feed, dark](dispatch-feed/feed-dark.png)
![Feed, light](dispatch-feed/feed-light.png)

**Layout: general to specific, top to bottom.** The composer stays at the bottom. Right above it
is the **pinned strip**: every open needs-you item of every captain, with its options as buttons
(one click sends `needsYou.answer`; *Other…* opens the answer panel for text), and every proposed
command that is open or running, showing the exact command with *Run*, *Copy*, *Details…* (the
full card: why, cwd, share-output) and *Decline* / *Stop waiting*. Answered items stay there,
quiet ("you answered: … · waiting for Board"), until the captain resolves them. The strip is
capped at 340 px and scrolls past that. Above the strip is the timeline: the oldest day at the
top, the newest items right above the strip. The feed opens scrolled to the bottom.

**Items** (`feed::project`, a pure function over the Dispatch timeline, unit-tested):

| Item | Built from | Shows |
| --- | --- | --- |
| Conversation (card) | your message (`user` or `helm-routed`) plus the `helm-reply` entries that answer it (`inReplyTo`, else the latest unanswered message to that captain) plus Dispatch's own answers and tool calls | who · replied/answered/working/sent/needs a look · time; "You: …"; the route; each reply's first sentence in bold and two lines (short replies show whole, links work); artifact cards; *Reply* (puts `@captain` in the composer and focuses it), *Show full reply* (full markdown with Run/Copy on shell blocks), *Open thread* |
| Needs-you (row) | a `helm-needs-you` entry, with its `helm-answer` folded in | ⚑ open ("pinned below"), ✓/– resolved or dropped; a command shows its outcome ("Ran · exit 0", "Declined; it did not run"). Click: the full card |
| Crew rollup (row) | consecutive crew lifecycle notices | "3 crew updates: …"; click lists them, each opens its thread |
| Helm notes (row) | consecutive helmd / Dispatch notices, "conversation summarized" | one line, or a rollup |

A conversation's time is its latest activity, so a late reply moves it down to the newest end.
Items sit under day headers (Today, Yesterday, weekday, then date) in local time. The newest day
shows cards; older days show one-line rows, and clicking a row opens it as a card (*Fold* closes
it again).

![A long session: older days as rows](dispatch-feed/feed-long-tall-dark.png)

**Transcript toggle.** The toolbar's *Transcript* button switches to the old chat view and
*Feed* switches back. The choice survives a live reload.

![The same session in the transcript](dispatch-feed/feed-transcript-dark.png)

**What changed outside `feed.rs`:** the app mirrors `inReplyTo` on `helm-reply` details (already on
the wire, `#[serde(default)]`); `needs::Panel` has a `quiet` flag (answer sent from the strip, no
dialog); `reload::Restore` has `transcript`; a few `view.rs` helpers became `pub(crate)`. No helmd
or protocol change. The prototype (`feed_proto.rs`, scenes `feed-a`/`feed-b`) is gone; its
mockups below are kept as design history.

**Not in v1** (from the proposal): filter pills and the captain filter, unread dots, the feed
across Dispatch sessions (v2, helmd `feed.*`), captain-written titles.

## The problem

Dispatch in the app is one chat transcript, oldest at the top, composer at the bottom. Your
messages, routing lines, captain replies (median ~500 characters), needs-you cards, answer
markers, crew lifecycle lines and helmd notices are all bubbles in one column. One real 9-hour
session had 22 messages from you and around 200 visible entries: 55 captain replies, 21 needs-you
cards, 16 answers, 16 routing lines and 58 notices. Scrolling back means reading a conversation
to find out what happened. The question you have when you open Dispatch is different: **what
needs me, what finished, what broke, and what should I look at next.**

## The inspiration

The post's 30-second video (I extracted frames and looked at them):

1. A tmux-style grid of 24 agent panes full of scrolling text: too much to watch.
2. A light **Command center**. On the left: counters (agents working, *Shipped today*, *Waiting
   on you*, *Roadmap on track 92%*) and a "Live activity" dot grid. On the right: a **Feed** with
   filter pills (*All · Needs you · Shipped · Roadmap*).
3. Feed cards share one shape: a small type mark, a meta line ("Agent #1,207 · Needs your call"),
   a **bold one-line headline** ("Billing migration: which path?"), one line of context, then
   inline actions (**Keep v1 / Move to v2**). The caption reads "Agents ask. You decide in one
   tap." Once answered, the card turns into "Decided · agent resumed ✓".
4. "Shipped" cards carry fact chips (PR #9142, +212 −88, 1,906 tests green, p95 −41%). Smaller
   events are **one-line rows** ("Flaky e2e quarantined, fix in review · 1m"), and a roadmap
   card is "rolled up from 2,340 agents".
5. The closing line: "Chat for one agent. A terminal for six. A feed for 200,000."

What we can use: headline-first cards, type marks, one-tap decisions, fact chips, one-line rows
for small events, rollups, and filters. Helm runs a handful of captains rather than 200,000
agents, so we don't need the counters wall or the activity grid.

## What exists today

![Today: Dispatch as a transcript](dispatch-feed/today-dispatch-dark.png)

- **Dispatch items** (`dispatch.read`, `app/src/state.rs` `timeline()`): user and assistant
  messages, plus custom entries `helm-routed` (your message plus where it went), `helm-reply`
  (a captain's reply; on the wire it carries `inReplyTo`, the routed message's id),
  `helm-needs-you`, `helm-answer`, and `helm-notice` (crew `lifecycle`: started, finished,
  failed, asking, or helmd/system notices).
- **Live state**: each captain's digest (headline, needs-you items with options, in progress,
  done), activity (running threads), and `work.recent` entries (title, summary, status
  done/in_progress/waiting/abandoned, outcome such as "merged 9a134ec", cost). `work.changed`
  fires when they are rewritten.
- **Actions that already exist**: `needsYou.answer` (option or text), opening a thread in the
  inspector, the artifact panel, and Run buttons on shell blocks in replies.

All of the data a feed needs is already there. What changes is how it is arranged.

## What a feed item is

A feed item is **one thing that happened that you might care about**. Most items cover several
raw entries. Every item has the same skeleton:

```
[mark] Captain · Type · thread            unread●  time
       You: <your message, one line>          (conversations only)
       Headline, one line, bold
       One or two lines of context
       [chips: branch · +140 −12 · checks green · $0.94]
       [Action] [Action] [Ghost action]
```

| Type | Mark | Built from | Headline | Inline actions |
| --- | --- | --- | --- | --- |
| **Needs your call** | `?` amber, loud border | an open digest needs-you item (plus its `helm-needs-you` entry) | the item text | one button per option (one tap sends `needsYou.answer`), *Answer…* for text, *Open thread* |
| **Replied** (a conversation) | `↩` accent | your `helm-routed` message plus the `helm-reply` entries that answer it (`inReplyTo`) | the reply's first sentence | *Reply* (prefills `@captain`), *Show full reply* (expands markdown in place: Run buttons, artifact cards) |
| **Done** | `✓` green | a crew `finished` notice, upgraded by a `work` entry with status `done` when there is one | work title, or the crew name with the first line of its report | *Open thread*; chips: outcome ("merged 9a134ec"), duration, cost |
| **Failed / blocked** | `!` red, left rule | a crew `failed` notice, a captain-thread error, `dev.reload` failures | "Nightly deploy failed" | *Open thread*, *Retry* (send to captain), a Run block if the reply has one |
| **Published** | `◆` accent | an artifact card in a reply (later: `artifact.published`) | the artifact's title | *Open* (artifact panel) |
| **Crew** (rollup) | `≡` faint, one line | consecutive crew `started` / `asking` notices of one captain | "3 crew updates: board-4 started · …" | *Show* expands it into one line per notice |
| **Helm** (system) | `·` faint, one line | helmd notices (restart, captain created, router notes) | the notice text | none |
| **Dispatch answered** | `↩` | an assistant message from Dispatch itself (for example `/status` or a question Dispatch answered alone) | first sentence | *Show full reply* |

Rules that make this a feed and not a chat:

- **Your message never stands alone.** It sits as the "You:" line on the item that answers it.
  While nobody has answered yet, the item reads "You → Docs · Docs is working…" with the
  activity spinner, and it becomes a *Replied* card when the reply arrives. A split message
  (parts sent to two captains) makes one item per captain, each with its own "You:" part.
  Answering a needs-you item updates that card ("You chose *Behind a flag* · Board resumed ✓", as
  in the video) and adds no new item.
- **Follow-ups thread under the item.** When you reply on a card and the captain answers again,
  the item shows "3 messages" and moves up to the top. Expanding it shows the exchange
  in place, the way it reads today. The conversation is still there, one click deep.
- **Headline first.** A reply's headline is its first sentence, trimmed to one line (see
  question 2). The body shows two lines at most until you expand it.

## Ordering and grouping

1. **Pinned: Needs you.** Every open needs-you item across captains, at the top, newest first.
   Answering one leaves it pinned, quiet, showing "answered, waiting for Board", until the
   captain resolves it. Then it drops into the timeline as a one-line "Decided" row. This takes
   over from today's needs strip above the composer.
2. **Timeline, newest first**, under day headers: *Today*, *Yesterday*, then dates. An item's
   time is its **latest activity**, so a conversation with a new reply moves back to the top.
3. **Card or line.** An unread item from today is a full card. Read items and anything older
   than today shrink to one line (mark · captain · headline · time). Clicking a line opens it as
   a card again.
4. **Collapsing noise.** Crew `started` and `asking` notices from one captain within 30 minutes
   fold into one *Crew* rollup line. A crew `finished` becomes a *Done* item only when it has a
   report or a work entry, and is otherwise rolled up too. Consecutive helmd notices merge into
   one line. Tool output stays hidden, as it is by default today.
5. **Read/unread.** Items arriving while the Dispatch view is not visible get an unread dot. An
   item counts as read once it has been on screen for about a second, or when you act on it. The
   sidebar's Dispatch row shows the unread count, plus ⚑ for open needs-you items.
6. **Filters.** Pills: *All · Needs you (n) · Done · Problems · Conversations*. Clicking a
   captain's avatar on any card filters the feed to that captain. Filtering by captain is how
   mockup B's grouping shows up in A.

## Composer and @captain

- **The composer sits at the top of the feed**, above the pinned section, because the newest
  items are at the top. It stays docked when you scroll. This is the order a social feed or an
  inbox uses, and your next message lands right where you are looking.
- Addressing is unchanged: the same composer, the `@` popup, `/` commands, and the router hint
  ("→ Docs (addressed)", "→ routed by Helm").
- **Reply on a card** puts `@Docs` in the composer (v1) or opens a small inline reply field in
  the card (v3), so you never need to type the address for a follow-up.
- While a captain filter is on, the composer defaults to that captain ("→ Board (filter)").
- Dispatch's own streamed answers show in the pending item at the top, not at the bottom of a
  transcript.

## Mockups

Both were throwaway app scenes rendered with `app:snap` (window 1180×1000), hard-coded
content, buttons inert. A was picked, with the order flipped (see "v1 as built").

### A: One feed, newest first, needs-you pinned (recommended)

![Mockup A, dark](dispatch-feed/feed-a-dark.png)
![Mockup A, light](dispatch-feed/feed-a-light.png)

A taller render showing the lower part (Failed, the system line, "Yesterday" as one-line rows):
![Mockup A, tall](dispatch-feed/feed-a-dark-tall.png)

### B: Grouped by captain ("lanes")

![Mockup B, dark](dispatch-feed/feed-b-dark.png)
![Mockup B, light](dispatch-feed/feed-b-light.png)

Counters at the top (need you, running, done today, failed). Below them, one panel per captain:
status, digest headline, its needs-you items inline, then its last few events as lines, with
"5 earlier today". Composer at the bottom.

### Why A

- It answers "what happened" in order. B hides *when* things happened, and two captains' events
  can't be compared without jumping between panels.
- B repeats what the sidebar and each captain's view already show (headline, state, digest).
  Dispatch would turn into a second dashboard of captains.
- A scales with the amount of activity. B scales with the number of captains, and a quiet
  captain still takes up a panel.
- A keeps B's good parts: the captain filter gives you a lane on demand, and the "3 running"
  line plus the needs-you count give you the counters.

## helmd and protocol: what changes

**v1 is app-only.** The feed is a projection of data the app already has: dispatch items,
notices, digests, activity and (optionally) `work.recent`. It is a new module,
`app/src/feed.rs`, with a pure function `fn feed(items, notices, digests, work) -> Vec<FeedItem>`
that can be unit-tested against recorded sessions. The only protocol touch is mirroring a field
that is already on the wire: `ReplyDetails.in_reply_to` (`#[serde(default)]`). Read state lives
in the app's own state (last-read time per item key).

**v2 moves the projection into helmd**, so the Pi TUI Dispatch, `helm` CLI and the app show the
same feed and read state follows you everywhere:

- `FeedItem { id, kind, captainId, threadId?, headline, body?, chips[], actions[], sourceIds[],
  createdAt, updatedAt, state: open|answered|resolved|read }` in a new `src/protocol/feed.ts`.
- `feed.list { before?, limit, filter? }`, `feed.seen { ids | upTo }`, and a `feed.changed`
  event. These are new methods, so `PROTOCOL_VERSION` stays as it is.
- Item ids stay stable across sessions, so **the feed outlives Dispatch sessions**. "New
  session" then only resets Dispatch's model context.
- Better inputs: an optional `title` on `captain.reply` (one line the captain writes for you),
  `artifact.published` and `work.changed` as item sources.

**Migration.** Nothing on disk changes. Old session files are rendered through the same
projection. A *Transcript* toggle in the toolbar keeps the current chat view during v1, so
nothing is lost and the two can be compared. v2's helmd projection rebuilds from the existing
`dispatch/sessions/*.jsonl` and the event log on first start.

## Phased plan

**v1 (app only, about 2–3 days)**
- `feed.rs` projection with unit tests: conversation collapse via `inReplyTo`, crew rollups,
  day sections, card vs one-line rows.
- Feed view in the Dispatch pane with a toolbar toggle back to *Transcript*.
- Needs-you pinned, with one-tap option buttons (`needsYou.answer`) and *Answer…* (the existing
  panel). Removes the needs strip.
- Composer at the top, *Reply* prefills `@captain`, the pending "working…" item.
- Filter pills and the captain filter. Unread dots kept locally.
- Snap scenes `feed` and `feed-long` replace the prototypes.

**v2 (helmd feed)**
- `feed.*` methods and event, items across sessions, read state in helmd.
- Captain-written reply titles. Done items from `work` entries, Published from
  `artifact.published`.
- Pi TUI Dispatch renders the same items (one line each, `/feed`).

**v3**
- Inline reply field on cards, and keyboard triage (j/k to move, 1–3 to pick an option, `x` to
  mark read).
- macOS notifications for new needs-you items.
- "Rolled up" project cards: a captain's in-progress work as one item with progress, like the
  video's roadmap card.
- Drop the Transcript toggle once nobody uses it.

## Open questions

1. **Order.** Newest first with the composer on top (recommended, a feed), or oldest first with
   the composer at the bottom (chat habit, less change)?
2. **Headlines.** The first sentence of each reply (free, sometimes awkward), or ask captains to
   start every reply with a one-line title (a prompt change, better headlines, v2's `title`)?
3. **Keep the transcript?** Keep a *Transcript* toggle through v1 (recommended), or switch to the
   feed outright?
4. **Scope.** Should the feed stay per Dispatch session in v1, or become one continuous feed
   across sessions (v2), with "New session" only resetting Dispatch's context?
