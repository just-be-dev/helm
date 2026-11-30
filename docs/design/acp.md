# Helm as an ACP agent (design spike)

Status: proposal, no code. Question: should Helm speak the Agent Client Protocol (ACP) so ACP
clients such as Sesh (and maybe Zed) can drive it, and if so how?

**Recommendation: build it, small.** A `helm acp` stdio adapter that exposes **Dispatch as one
ACP session**, built on the `dispatch.*` methods the Helm app already uses. It needs no new helmd
methods. Ask Sesh for two small changes in parallel (an explicit "done" signal for work the agent
started on its own, and relaunching such agents after a seshd restart). Leave per-captain
sessions for phase 2, once the Dispatch session has been in use for a while.

Sources: ACP v1 spec pages `prompt-turn`, `subagents`, `elicitation`, `session-list`,
`session-setup`, `content`, `agent-plan`, `slash-commands`, `session-config-options`, and the v2
`prompt-lifecycle` page (agentclientprotocol.com, fetched 2026-05). Sesh at
`/Users/just-be/Code/sesh` (paths below are relative to it). Helm paths are relative to this repo.

## 1. Session mapping

| Option | What an ACP session is | For | Against |
| --- | --- | --- | --- |
| **A. Dispatch as one session** | The user's Dispatch chat | Same model as Helm: one chat, the router, `@mentions`, `/to`. The app's contract (`dispatch.*`) already serves this. Every reply and needs-you lands in one stream, as in the app. | Captains interleave in one transcript. A second Sesh session for Helm mirrors the same chat. |
| B. One session per captain | A captain's thread | Clean per-captain transcripts and plans. `session/list` → captains fits Sesh's "import a conversation" UI (`Sources/SeshDaemon/SessionManager+Conversations.swift:37-56`). | Skips Dispatch's routing, which is Helm's point. `session/new` = new captain needs a name and purpose that ACP has no fields for. Many sessions and agent processes. |
| C. A + captains as child sessions | Dispatch, with captains/crew as read-only subagents | Most faithful. | The v1 `subagent_update` shape (`subagents` page) is not what Sesh parses: Sesh reads `subagent_spawned` / `subagent_state_update` (`Sources/SeshACP/ACPUpdate.swift:182-190`). Two dialects to track. |

**Recommend A.** `session/new` always returns one id (`helm-dispatch`), ignores `cwd`, and does
not call `dispatch.new` (that would switch the app's Dispatch too). Advertise
`sessionCapabilities.resume`, so Sesh resumes rather than loads after a restart
(`Session.swift:1722-1730`; it ignores replayed updates on `session/load` anyway). Users should add
Helm as a no-project session so Sesh makes no worktree. Option B is phase 2:
`session/list` returns captains, `session/resume` attaches with `captain.send` plus
`events.subscribe`. Crew threads stay out of ACP; captains summarise them.

## 2. The async mismatch

Captain replies, needs-you items and crew reports arrive minutes later, outside any prompt.

**What ACP allows.**

- v1 `prompt-turn`: `notice` updates may come "at any point while a session exists, including
  outside prompt processing".
- v1 `subagents` ("After the parent's prompt response"): when a child reports back, the parent
  works "while no `session/prompt` request is pending" and sends `agent_message_chunk`,
  `tool_call`, `session/request_permission`. A client that advertises `subagents` "handles them
  as it does during a prompt turn"; `session/cancel` stops that work.
- v2 `prompt-lifecycle`: "Foreground work can also start without a prompt"; "Agent-initiated
  work does not require a `session/prompt` request". v2 marks the start and end with
  `state_update` (`running` / `idle`).

So pushing after the turn is within spec, and Sesh advertises `subagents`
(`Sources/SeshACP/ACPAgent.swift:186-197`).

**What Sesh does today** (`Sources/SeshDaemon/Session.swift`):

- Every update goes through `noticeActivity` (`:1981`). With no turn in flight, an
  `agent_message_chunk`, thought or `tool_call` starts a **self-started stretch**
  (`:2166-2178`, `beginSelfStarted` `:2181-2192`). The session then shows *working*, and the
  message is recorded and rendered like any reply.
- A permission request (`:1904`) or question (`:907`) outside a turn also starts a stretch and
  sets *needs input*.
- The stretch ends after **60 s** with nothing new and nothing open (`:2154`, `:2196-2207`),
  then records `turnEnded` and settles *idle*, which notifies the user (`:692`). It ends early on
  a `usage_update` whose `_meta["_claude/origin"].kind` is in `selfStartedOrigins`, e.g.
  `"task-notification"` (`:2069-2071`, `:2150`).
- **While a stretch runs, a new user message is queued, not sent** (`:313`).
- `user_message_chunk` updates are dropped (`:2139-2141`), so messages typed in the Helm app
  do not show in Sesh.

**Options.**

| Option | Verdict |
| --- | --- |
| Keep the prompt turn open until a reply | No. A reply can take an hour; several captains may answer; Sesh queues every message behind the open turn. |
| **End the turn, push later updates** | **Yes.** In spec, and Sesh renders them now. End each pushed reply with a `usage_update` carrying `_meta: {"_claude/origin": {"kind": "task-notification"}}` so the stretch ends at once instead of after 60 s. That relies on a Claude Code quirk Sesh happens to honour. |
| Queue until the next prompt | No. Replies would wait for the user to type: the opposite of what Helm is for. |
| Small Sesh change | Yes, alongside. Honour an explicit end (v2 `state_update: idle`, or a documented `_meta` flag) instead of the Claude origin hack; render `user_message_chunk` outside a turn. |

The turn of a prompt ends when Dispatch has handled it: the router decided (`helm-routed`) or the
Dispatch model replied. If `dispatch.send` returns `handled` and nothing was said, emit the
routing as a completed tool call ("→ Helm"), because Sesh reports an empty `end_turn` as an
error (`docs/agents.md:18`).

## 3. Mapping Helm features to ACP

The adapter is a `dispatch.*` client like the app: `dispatch.subscribe`, then on each `changed`
event `dispatch.read { sinceEntryId }` (`src/protocol/dispatch.ts:140-155`, `:196-206`). It turns
each `DispatchItem` (`:78-109`) into updates:

| Helm | ACP | Degrades |
| --- | --- | --- |
| Dispatch model text (`stream` events) | `agent_message_chunk`, `agent_thought_chunk` | — |
| `helm-routed` | `tool_call` (kind `other`, "→ Helm, queued"), completed | Reroute and correction buttons. |
| `helm-reply` (captain reply) | New `agent_message_chunk` with its own `messageId`, prefixed "**Helm:**" | Reply arrives whole, no streaming. |
| `helm-notice`, Dispatch notices | `notice` (Sesh advertises `session.notices`) | — |
| **Needs-you** item with options / free text | **`elicitation/create`** form: an `enum` field of the options, a `<id>_custom` string when `allowText` (Sesh's "type your own", `ElicitationForm.swift:14`), a single string field when there are no options. Answer → `needsYou.answer`. Resolved elsewhere → cancel the request (cancelling the request resolves Sesh's question as cancelled, `Session.swift:898-902`). | Images in answers. |
| **Proposed command** (`DigestItem.command`) | `tool_call` kind `execute` showing the script and why, plus an elicitation *Decline / Leave for the Helm app*. **Not** `session/request_permission`: Sesh auto-approves allow options in autonomous sessions (`Session.swift:1894-1901`), which would run commands unseen. | **Run.** `command.run` expects the caller to open a terminal on the user's machine (`src/protocol/methods.ts:813-819`); a Sesh client on a phone has none. MVP: decline here, run in the app. |
| Dispatch dialogs (`select`/`confirm`/`input`) | `elicitation/create` → `dispatch.respond` | — |
| Artifacts (`helm://artifact/…` links) | Rewrite to a `resource_link` with the title; Sesh renders it as a Markdown link (`ACPUpdate.swift:216-219`). Mermaid bodies inline as a ` ```mermaid ` fence (Sesh draws them, `docs/chat.md:40`). Image artifacts as `image` content. | `helm://` opens nothing in Sesh: no preview, versions, or comments. Phase 2: mirror into Sesh artifacts through Sesh's own MCP `create_artifact` (`docs/agents.md:73`), which `session/new` hands the adapter in `mcpServers` (`docs/agents.md:16`). |
| Digests | `plan`: one `in_progress` entry per captain (headline), a `pending` / `high` entry per open needs-you item. `session_info_update` title "Helm". | Done items and per-captain grouping. |
| Slash commands | `available_commands_update` with `DISPATCH_COMMANDS` (`/captain /to /reroute /costs /recent /helm-doctor`, `src/extension/shared/messages.ts:166`), sent as text through `dispatch.send`. | `UI_COMMANDS` (`/digest /activity /needs …`, `:167`) draw Pi TUI widgets; leave them out. |
| Delivery (`steer` / `followUp`) | `session/set_config_option` select "When busy" | — |
| Model / thinking | Read-only config options from `DispatchHostState.model` / `thinkingLevel` | Setting them needs a new `dispatch.setModel`. Captain settings wait for phase 2 (`captain.update`). |
| Images in | `promptCapabilities.image` → `dispatch.send { images }` | — |
| `session/cancel` | `dispatch.abort`; respond `cancelled` | Stops the Dispatch turn only, not captains already at work. |
| Auth | `authMethods: []`. The adapter connects to the local helmd socket as `cli` (`connectHelm`, `ensureDaemon`) | helmd must run on the Sesh host's machine. |

Two Sesh behaviours the adapter must handle:

- After a seshd restart mid-turn (or mid-stretch), Sesh sends a hidden prompt, "Sesh restarted
  while you were working…" (`Session.swift:1172`, `:1199-1205`). The adapter must drop it, or
  Dispatch routes it to a captain.
- After a seshd restart, agents are not relaunched until the session's next message
  (`Session.swift:1174-1177`). Until then nothing is pushed. On `session/resume` the adapter
  catches up from a cursor (the last `entryId` sent), kept in its own state file outside Helm
  state.

## 4. MVP scope and size

**In:** one Dispatch session; prompt with text and images; streamed Dispatch replies; pushed
captain replies and notices; needs-you and dialogs as elicitations; commands shown, declinable;
plan from digests; slash commands; cancel; resume with catch-up.
**Out:** per-captain sessions, running commands, artifact previews, model settings, crew threads.

**helmd methods used (all exist):** `dispatch.open`, `dispatch.subscribe` / `unsubscribe`,
`dispatch.state`, `dispatch.read`, `dispatch.send`, `dispatch.abort`, `dispatch.respond`,
`needsYou.answer`, `command.decline`, `digest.get`, `captain.list`, `artifact.get`,
`events.subscribe` (`digest.changed`, `command.changed`, `captain.changed`). The `dispatch.*`
methods are `cli`-only (`methods.ts:1165-1174`), which fits the adapter. Its subscription also
keeps the hosted Dispatch alive (it stops 300 s after the last subscriber,
`src/daemon/dispatch-host/host.ts:41`).

**New helmd methods:** none for the MVP. Later: `dispatch.setModel` (config option); a headless
`command.run` path (Sesh on a phone); for phase 2, nothing more (`captain.send`, `thread.read`,
`captain.update` exist).

**Code:** `src/acp/` (ACP JSON-RPC over stdio; Node built-ins only, like the CLI, so no ACP SDK
dependency), `helm acp` in `src/cli/`, an `npx`/binary entry for Sesh's **Custom…** agent
(`website/src/content/docs/more-agents.md:26-31`) and later the ACP Registry. About
1,200–1,800 lines with tests against a fake helmd and a scripted ACP client; **3–5 days**. Sesh
changes: about a day.

## 5. Alternatives

| Option | Fidelity | Cost | Async replies | Verdict |
| --- | --- | --- | --- | --- |
| **ACP adapter, Dispatch session** | Medium: chat, needs-you, plan; no artifact previews or command runs | 3–5 days, Helm-only | Pushed, in spec | **Build** |
| ACP adapter, a session per captain | Higher per captain, loses routing | +3–4 days | Same | Phase 2 |
| Helm as an MCP server (tools for an agent in Sesh) | Low: a model sits between the user and Helm | ~2 days | None: tools answer synchronously, the agent must poll | No. Good for "an agent asks Helm", not for driving it. |
| Native Helm integration in Sesh (Swift client of helmd's socket) | Highest: artifacts, commands, digest UI | 2+ weeks, in Sesh | Native | Not now; couples a general ACP client to Helm's protocol. |
| Do nothing | Helm app and Pi TUI only | 0 | — | Loses phone, iPad and remote access, which Sesh gives for free. |

Zed: not verified. Zed's handling of updates outside a turn was not checked; treat it as a
bonus, not a goal.

## Risks

1. **Leaning on Sesh internals.** Ending the stretch relies on Claude Code's
   `_claude/origin` meta, and needs-you relies on Sesh's elicitation form reading. Without the
   Sesh change, every pushed reply would show *working* for 60 s and queue the user's next
   message. Mitigation: the two Sesh changes, owned by the same person.
2. **Silent gaps.** After a seshd restart the adapter is not running until the user writes, so
   replies and needs-you are not pushed (no notification) until then. Catch-up on resume avoids
   loss, not delay.
3. **Two front ends on one Dispatch.** The app and Sesh share one Dispatch chat: messages typed
   in one are invisible in the other (Sesh drops `user_message_chunk`), and a needs-you answered
   in one must withdraw the open elicitation in the other. A bug here means double answers or
   stale cards.
