# Proposal: faster Dispatch routing with much less code

Status: phase 1 built; superseded by the decision below. Measured on 2026-11-29/30 from
`~/.helm` (read only).

## Decision (2026-12-06)

- **Dispatch stays an agent.** It interprets plain-language intent ("make an agent for…"),
  answers questions addressed to it, and decides when a message is not for the last agent.
- **Hybrid adopted, and the default** (`router.mode: "hybrid"`). Rules first (Reply, `@mentions`,
  `/to`), then helmd's one-call router on a pre-started Pi child. An agent it names gets the
  message directly; `unclear`, `new`, `dispatch` (for Helm itself), an error or a timeout goes to
  the Dispatch agent. No sticky "last agent" guess, and the classifier is not called (its code
  stays; `router.mode: "current"` brings it back).
- **Phases 2 and 3 are dropped as written**: no routing in helmd without the Dispatch agent, and
  nothing below is deleted.
- Replayed on the week of shadow logs (27 messages, `helm routing report --range 7d`): 23 would
  have gone direct (22 right, 1 wrong), 4 to the Dispatch agent; at the time 12 of them went to
  the Dispatch model. A warm router call took 1.07 s at p50 (8 calls, Sonnet 5.5), against
  2.9 s cold in the shadow log.

## Summary

Routing a message today takes 0 s when you address an agent, about 0.9 s when the Cloudflare
classifier decides, and **5.4 s at p50 (11 s at p90)** when it escalates to the Dispatch model.
24 of the 38 messages in the log escalated. The Dispatch model almost always just routed (15 of
24 escalations were a single `helm_route` call), and its cost per message grew 15 times over the
day as its session grew.

The proposal: route in helmd with plain rules first (Reply, `@mentions` anywhere, `/to`), then
**one small model call with no tools and no session** that returns an agent, `unclear` or `new`,
and fall back to the agent you last talked to. Replayed on the 34 messages sent after the first
agent existed, one call to Sonnet 5.5 (thinking off) got 32 right, said `unclear` twice and got
none wrong, in **2.3 s wall at p50** including a cold `pi` start (about 1 s with a pre-started
child). With the sticky fallback for `unclear` it got all 34 right.

That removes the classifier from routing, the Dispatch model's session, its tools, the Dispatch
host, the transcript and the offline/reload/restart/catch-up machinery: roughly **5,000 of the
7,100 lines** of Dispatch source, plus most of its 5,000 lines of tests.

## How Dispatch works today

```mermaid
flowchart LR
  U[User: app composer or terminal] -->|dispatch.send| H[helmd Dispatch host<br/>host.ts, transcript.ts]
  H -->|RPC prompt| P["pi --mode rpc (Dispatch session)<br/>Helm extension, dispatch module"]
  P --> R{router}
  R -->|"@name, /to, split"| S[agent.send]
  R -->|otherwise| C[Cloudflare classifier<br/>clef-flash, 0.9 s]
  C -->|"p ≥ 0.7 and margin ≥ 0.2"| S
  C -->|"low, unclear, unavailable"| M["Dispatch model (Sonnet 5.5)<br/>growing session, 11 tools"]
  M -->|helm_route| S
  M -->|"answers, asks, creates agents"| P
  S --> E[(events.jsonl)]
  E -->|"catch-up, cursor"| P
  P -->|session file| H
  H -->|"dispatch.read = feed / transcript"| U
```

- Dispatch is a long-lived `pi --mode rpc` session that helmd hosts for the app (`src/daemon/dispatch-host`)
  or that `helm` runs in a terminal. Every message goes into that session.
- The router (`router.ts`) tries an explicit address, a split by mentions, then the classifier
  (`classifier.ts`). Below the thresholds, or when the classifier is unavailable, it escalates:
  the Dispatch model takes a turn with a hidden route hint and routes with `helm_route`.
- Agent replies, needs-you changes and notices are written back into the Dispatch session
  (`events.ts`, `emit.ts`) so the model sees them on a later escalation; a cursor entry tracks the
  last event shown. The app's feed and transcript are read from that session file
  (`dispatch.read`).
- Around it: offline handling (`offline.ts`), live reload and helmd restart footers (`reload.ts`,
  `restart.ts`), the host's own restart logic, slash commands (`commands.ts`), mention
  autocomplete in Pi's editor (`mentions.ts`), image paths pasted into Pi's TUI (`images.ts`),
  profile choice through the classifier (`profile-choice.ts`).

## Measurements

Data: `routing.jsonl` (58 rows, 38 messages), `events.jsonl` (903 events), the Dispatch session
(833 entries) and `usage.jsonl`, one day of real use with two agents (`helm`, and
`podcast-studio` from message 16 on). Small sample; read the numbers as directions, not
benchmarks.

### Which step decided

| First step | Messages | Notes |
| --- | ---: | --- |
| Escalation to the Dispatch model | 24 | 14 classifier unavailable (13 no credentials, 1 timeout), 4 no agents yet, 3 below threshold, 2 `unclear`, 1 split guard |
| Explicit address (`@name …` at the start) | 6 | |
| Classifier | 7 | 1 of the 7 was wrong at 0.97 confidence ("I'd like helm to support artifacts." → podcast-studio; the user later said so) |
| `/to` command | 1 | |

Of the 27 messages the classifier was asked about, it decided 7 (26 %), was below threshold on 6
and unavailable on 14 (52 %).

### Where the time goes (router start → message delivered to the agent)

| Path | n | p50 | p90 | max |
| --- | ---: | ---: | ---: | ---: |
| Address or `/to` | 7 | 0.00 s | 0.00 s | 0.00 s |
| Classifier decided | 7 | 0.89 s | 1.61 s | 1.72 s |
| Escalated, routed by the Dispatch model | 20 | **5.35 s** | **11.3 s** | 167 s |

Inside an escalation (24 messages):

| Part | p50 | p90 | Notes |
| --- | ---: | ---: | --- |
| Classifier before escalating | 0.9 s | 1.9 s | 0 s when unavailable; one 3 s timeout |
| Dispatch model, message in session → routed | 5.3 s | 11.0 s | max 88 s: four provider errors and retries on one message |
| of which model calls | 4.8 s | 10.4 s | the rest is tool execution and Pi |
| first model call alone | 3.1 s | 7.7 s | |
| model calls per escalation | 1 | 3 | mean 1.5 |
| single-call routes, prompt cache cold vs warm | 5.6 s vs 3.5 s | | the cache expires after 5 min idle; 10 of 24 escalations rewrote the whole context |
| delivery (decision → `agent.message`) | 0.00 s | 0.00 s | not a factor |

Two avoidable costs inside the model call: `helm_route` makes the model **re-type the message**
as a tool argument (146 to 1,238 output tokens per route; the longest message was 2,018
characters), and every escalation reads the **whole Dispatch session** (19k prompt tokens at the
first escalation after an agent existed, 58k at the last).

For scale: once delivered, an agent's first reply took 31 s at p50 and 86 s at p90. Routing is
the part the user waits on before anything happens, not the bulk of the wait.

### What the Dispatch model did on the 24 escalations

| Action | Count |
| --- | ---: |
| Routed with one `helm_route` call and nothing else | 15 |
| Routed after reading status or a thread (`helm_status`, `helm_thread_read`) | 2 |
| Routed and set the new agent's purpose (`helm_agent_update`) | 1 |
| Created the first agent (`helm_agent_create`) | 1 |
| Answered or asked back itself, no route (all before any agent existed, plus "Fix this" with a screenshot) | 4 |
| Provider error, then routed on a later retry or not at all | 2 |

So 18 of 24 escalations were routing and nothing else that a single call could not do; the
non-routing work was onboarding (no agents yet) and one purpose update.

### Sticky routing: how often the next message goes to the same agent

| Rule | Hit rate |
| --- | ---: |
| Same agent as the user's previous routed message | 23 / 33 (70 %) |
| Last agent that replied to the user (any window from 15 min to unlimited) | 18/27 to 21/33 (64–67 %) |
| Explicit address, then `@mention` anywhere, then sticky | 28 / 34 (82 %), 6 silent misroutes |

The user switched agents 11 times in 34 messages, and 9 of the 11 switches named the target
(`@name`, `/to`, or the agent's name in words such as "podcast studio"). Sticky alone is too
wrong to use without a model (one message in six would land silently at the wrong agent), but it
is a good fallback for the cases a model calls `unclear`.

### Cost

| | |
| --- | --- |
| Dispatch spend for the whole day | $1.72 (agents $23.21, thread $155.20): about 1 % of the total |
| Per escalated message | $0.06 p50, $0.14 p90; $0.009 at the first routed message, $0.146 at the last |
| Classifier | $0 (Workers AI free tier), 14 calls |
| One routing call (replay below) | $0.002 (Haiku 4.5) to $0.003 (Sonnet 5.5), about 1.6–2.2k input tokens |

Cost is not the reason to change: latency and code size are. But the current cost grows with the
age of the Dispatch session, and a stateless call does not.

### Prototype: one model call per message (replay)

Each of the 34 messages after the first agent existed was replayed through one `pi -p` call
with no tools, no session and thinking off, the same flags `piModelRunner`
(`src/daemon/work/summarize.ts`) uses. The prompt held what Helm knew at that moment: each
agent's id, name, purpose, digest headline, open needs-you items and when it last spoke, the
last six turns of the conversation, and the message (images as a note, "[the user attached an
image]"). It asks for one line of JSON: `{"route": "<agent id>" | "unclear" | "new", "why": …}`.
Ground truth is the final route, corrected where the user said it was wrong (the artifacts
message belongs to `helm`), with `new` for the message that created `podcast-studio`.

| Model, prompt | Calls | Right | `unclear` | Wrong | + sticky for `unclear` | Wall p50 / p90 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Sonnet 5.5, base prompt, 2 passes | 68 | 64 (94 %) | 4 | **0** | 68 (100 %) | 2.3 s / 3.0 s |
| Haiku 4.5, base prompt, 1 pass | 34 | 24 (71 %) | 9 | 1 | 31 (91 %) | 3.7 s / 4.8 s ¹ |
| Haiku 4.5, prompt with two more rules, 2 passes | 68 | 50 (74 %) | 14 | 4 | 62 (91 %) | 3.4 s / 4.4 s ¹ |
| Haiku 4.5, plus "you are inside the Helm app", 1 pass | 34 | 26 (76 %) | 7 | 1 | 31 (91 %) | 2.4 s / 3.8 s |

¹ two Haiku runs overlapped, which inflates wall time. In isolation, `pi` takes 1.2–1.3 s to start
and the request about 0.7 s (Haiku) or 1.0 s (Sonnet).

- Sonnet's two `unclear`s were "retry the failed sessions" and "resume": the right answer is the
  last agent, which the sticky fallback gives.
- Haiku's misses were mostly over-cautious `unclear`s on Helm app feedback ("links in messages
  aren't clickable", "the recent work view is too noisy") because the `helm` agent's purpose
  still names its first job (Cloudflare OAuth). Its one repeated wrong answer was "Fix this" with
  only a screenshot: it answered in prose instead of JSON. Twice it sent "links … aren't
  clickable" to podcast-studio.
- Sonnet 5.5 was **as fast as Haiku** and much more accurate here, for $0.001 more per message.

The replay leaves out what a live system would add: a Reply button (the feed now fills in
`@agent`), `@mentions` anywhere (on its own branch), and past corrections in the prompt. All three
help.

## Proposed architecture

```mermaid
flowchart LR
  U["User: app composer, helm send,<br/>(terminal client, see Q2)"] -->|"route.send {text, images, replyTo?}"| D
  subgraph helmd
    D{route} -->|"replyTo, @mention anywhere,<br/>/to, split by mentions"| S[agent.send]
    D -->|otherwise| F["one routing call<br/>Sonnet 5.5, no tools, no session<br/>~2k tokens, ~1 s warm"]
    F -->|agent id| S
    F -->|"unclear, error, timeout"| K{sticky:<br/>last agent within 30 min?}
    K -->|yes| S
    K -->|no| A[pick card in the feed]
    F -->|new| N[new-agent card<br/>one tap: agent.create]
    S --> L[(routing.jsonl)]
    S --> E[(events.jsonl)]
  end
  E -->|"feed.read / subscribe"| U
  U -.->|"move chip: routing.correct"| S
```

1. **Routing is a function in helmd**, a plugin with one method, `route.send { text, images?,
   replyTo?, mode? }`. The app's composer, `helm send` without an agent, and any terminal client
   call it. No Pi session behind it.
2. **Deterministic first.** `replyTo` (the card the user pressed Reply on) wins; then an `@mention`
   anywhere (the parallel branch's rules), `/to`, and the existing split by mentions
   (`src/protocol/split.ts` and `split.ts`, kept). These take 0 s and were 7 of 38 messages today;
   with the Reply button they will be more.
3. **Otherwise one routing call** (`models.router`, default `pi-sub-anthropic/claude-sonnet-5-5`,
   thinking off) through `piModelRunner`, with the prompt from the replay plus past corrections.
   To cut the 1.2 s `pi` start, helmd keeps **one pre-started child** and starts the next one after
   each call. Timeout 3 s.
4. **Fallbacks without a model.** `unclear`, a timeout or an error go to the agent the user last
   wrote to if that was within 30 minutes, shown with a "guessed" mark; otherwise a pick card with
   one button per agent. `new` shows a card proposing the agent's name (one tap creates it with
   the message as `firstMessage`); no agents at all does the same.
5. **Every route is visible and movable.** The feed shows `→ Agent` on each message with a move
   chip that calls the existing `routing.correct`; corrections go into the next routing prompts.
6. **The feed reads events, not a session.** A `feed.read` method (or the app itself) builds cards
   from `agent.message` (source `user`), `agent.reply` (`inReplyTo`), needs-you, routing
   decisions and notices in `events.jsonl`. That is what the feed already draws; today it gets it
   through the Dispatch session's copies.

### What gets deleted (estimates)

| Code | Lines today | After |
| --- | ---: | --- |
| `dispatch.ts` (runtime, escalation, event stream, catch-up) | 1,365 | 0 |
| `classifier.ts` (Cloudflare classifier, thresholds) | 620 | 0 (see Q3) |
| `tools.ts` (11 Dispatch model tools) | 514 | 0 |
| `events.ts`, `emit.ts`, `state.ts` (session items, cursor, memory) | 823 | 0 |
| `offline.ts`, `reload.ts`, `restart.ts` | 471 | 0 |
| `prompt.ts`, `profile-choice.ts` | 219 | ~60 (routing prompt; profile default without a classifier) |
| `commands.ts` | 651 | 0–200 (see "Features") |
| `router.ts`, `split.ts`, `images.ts`, `mentions.ts`, `index.ts` | 1,081 | ~350 moved to helmd (address matching, split, image refs) |
| `src/daemon/dispatch-host/*` (host, transcript) | 962 | 0; new route plugin ~400, `feed.read` ~150 |
| `src/protocol/dispatch.ts`, `src/cli/dispatch.ts`, `src/store/dispatch-session.ts` | 432 | ~80 (route and feed types) |
| **Dispatch source total** | **7,138** | **~1,000–1,250** |
| Tests: `test/dispatch/*`, `test/daemon/dispatch-host.test.ts` | 5,077 | ~1,000 |

Outside these: the extension's `shared/messages.ts` and the UI module's Dispatch renderers shrink
or go if terminal Dispatch goes (Q2); the app loses its Dispatch-host state and the transcript
toggle, and gains a pick card and a move chip.

### What changes for the user

| Today | Proposed |
| --- | --- |
| Routing waits 5–11 s whenever the classifier is unsure or unavailable | 0 s explicit; ~1–2 s otherwise |
| Ask Dispatch a general question ("is it possible to…", "what's everyone doing?") | Status is the feed, digests and needs strip. A general question goes to an agent via the routing call, or to a pick card. See Q4 for a concierge. |
| Dispatch creates agents from a conversation, sets purposes | `@name` creates on demand (exists); `new` from the routing call shows a one-tap card; an agent refines its own purpose with the user (needs a small `purpose_set` agent tool, or `helm agent set`) |
| Split a message by mentions | Same rule, in helmd |
| Split a message by meaning (`helm_route_split`) | Dropped: split by mentions only |
| Images | Go with the message to the agent (already supported by `agent.send`); the routing call sees only that there is one. Image-only messages go sticky or to the pick card. |
| Slash commands `/agent`, `/to`, `/reroute`, `/costs`, `/recent`, `/helm-doctor` | App views and `helm` CLI subcommands (most exist: `helm costs`, `helm digest`, `helm send`, `helm agent …`); `/to` becomes `@name`; `/reroute` the move chip |
| Dispatch transcript (`dispatch.read`, a Pi session file) | Gone. The feed is built from `events.jsonl`; `routing.jsonl` keeps every decision |
| Offline: Dispatch goes offline, queues, reports | The routing call fails fast and the message goes sticky or waits on a pick card; agents keep their own offline handling |
| Terminal `helm` opens a Pi TUI with Dispatch | See Q2 |
| Cloudflare classifier and its credentials | Not used for routing; see Q3 |

## Risks

- **Small sample.** One day, 38 messages, two agents. With five or ten agents of similar
  purpose, `unclear` will be more frequent and sticky less right. Phase 1 runs both systems side
  by side to measure this before anything is deleted.
- **Silent misroutes from sticky.** The fallback is right most of the time but not always; the
  "guessed" mark, the move chip and corrections in the prompt are the mitigation. Q1 asks whether
  to ask instead.
- **Stale purposes mislead the model.** The `helm` agent's purpose still describes its first job;
  that caused Haiku's misses. An agent needs a cheap way to keep its purpose current.
- **Dependence on one provider.** If the subscription or network is down, routing is rules plus
  sticky. Today the same outage also stops the Dispatch model, so this is no worse.
- **Losing the conversational Dispatch.** Some users like asking the orchestrator things. Today it
  happened only before the first agent existed. Q4.
- **The feed reads the Dispatch session today.** Moving it to events is real app work and must land
  before the host is deleted. Parallel branches (`@mentions` anywhere, the feed) touch the same code.
- **The Cloudflare OAuth work becomes unused for routing.** It was built for the classifier.

## Phased plan

1. **Phase 1, behind a flag (small).** `router.mode: "classic" | "fast"`, default `classic`. In the
   current Dispatch extension, `fast` replaces the classifier step with the one routing call
   (`helmd` method `route.suggest`, using `piModelRunner` and a warm child) and the sticky
   fallback, logs it to `routing.jsonl` as step `fast` with latency, and escalates to the Dispatch
   model only for `new` or no agents. `classic` can run the call in **shadow mode** and log
   whether it agreed. About 300 lines; nothing deleted. Run it for a week; compare misroutes
   (`routing.correct` counts) and latency.
2. **Phase 2, routing in helmd.** `route.send` in a helmd plugin; the app's composer calls it
   instead of `dispatch.send`; Reply passes `replyTo`; the feed reads from events (`feed.read`);
   pick card, new-agent card and move chip in the app. The Dispatch host stays for the
   transcript toggle and the terminal, unused by default.
3. **Phase 3, delete.** Remove the Dispatch host, the Dispatch session and extension module
   except what Q2 keeps, the classifier from routing (Q3), tools, offline/reload/restart,
   transcript, `dispatch.*` methods (one protocol bump), and the tests that cover them. Move the
   remaining slash commands to the CLI or app.

## Open questions

1. **`unclear` messages: guess or ask?** (a) Send to the last agent if you wrote to it in the last
   30 minutes, marked "guessed" with a move chip, else ask (recommended: it was right on both of Sonnet's
   `unclear`s in the replay); (b) always show a pick card and wait for a tap (never wrong, one more step).
2. **Terminal Dispatch.** (a) Drop it: the app plus `helm send` (recommended, least code); (b) keep a
   thin terminal client with no model that calls `route.send` and prints the feed (~400 lines);
   (c) keep today's Pi-based terminal Dispatch as is and only change the app.
3. **The Cloudflare classifier.** (a) Remove it, with its settings and the OAuth login, once
   phase 1 shows the routing call is good enough (recommended: it decided 7 of 27 messages, missed
   one at 0.97 and was unavailable half the time); (b) keep it as an optional first step before the
   routing call, which keeps ~900 lines and two code paths; (c) remove it from routing but keep the
   Cloudflare login for other Workers AI uses.
4. **A "Helm itself" concierge.** (a) None: status lives in the feed, digests and needs strip, and
   management in the app and CLI (recommended); (b) a built-in concierge agent, created on first
   run, that gets the general questions and holds the agent-management tools the Dispatch model
   has today (keeps a model conversation, at agent cost and speed).

## Method

Throwaway scripts (not committed) read `routing.jsonl`, `events.jsonl`, `usage.jsonl` and the
Dispatch session file, joined routing rows to `agent.message` and `agent.reply` by message id,
and split each escalation into the session's model calls and tool results by timestamp. The replay
rebuilt each message's context from the events before it and called `pi -p --mode json --model …
--thinking off --no-tools --no-session` (the summarizer's flags) about 280 times in total
(~$0.65). Nothing under `~/.helm` was written.
