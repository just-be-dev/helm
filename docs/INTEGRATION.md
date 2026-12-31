# Helm: integration notes

What is still open after WP9 (the last fix pass). Decisions are in DESIGN.md where they apply;
the user-facing side of each item is in docs/guide.md ("Known limits"). Remove an item when it is
settled, and delete the file when it is empty.

## Not verified

- **Clef through Cloudflare AI Gateway, including the authenticated gateway.** No Cloudflare
  credentials exist on the machines Helm was built on, so no live classifier call has been made
  and the `cf-aig-authorization` header (from `CLOUDFLARE_GATEWAY_TOKEN`, WP9) has never reached
  Cloudflare. Every unaddressed message took the escalation path through the Orchestrator model in the
  live runs; the classifier path is covered with a scripted classifier against the real
  supervisor and with Pi's real transport against a fake `fetch`.
- **Agent models other than Opus 5.5.** Haiku 4.5 needed the WP7 prompt changes and was re-run
  on one small task. In WP9 one small task ran on a lean Sonnet 5.5 agent (`pi.agentArgs`
  from the README) with Sonnet thread: it delegated, asked before merging and merged, for $0.14.
  It also called `needs_you` add, then `digest_set` without `needsYou`, then `needs_you` add
  again, which showed the user the question twice; `digest_set` now keeps lists it is not given.
  An agent passing a thread question on to the user (`ask_agent` → needs-you) was not run on
  Opus.
- **Pi versions.** Developed against Pi 1.5.2; the WP9 live tests and end-to-end run used Pi
  1.6.0 (the version on the machine's `PATH`). Pi 1.12.0 (the release binary) passed the live
  tests for RPC semantics, compaction, MCP elicitation, tool pairing and resuming in another
  directory against a fake model server, not a paid model. A sign-in, a token refresh and
  Anthropic's own answers on 1.12.0 are not verified.

- **The Helm app (WP10) on platforms other than macOS.** Built and run on macOS (Apple
  silicon, Rune's Metal backend) only. Verified there: helmd's Orchestrator host with the real `pi` 1.6.0
  (`test/live/dispatch-host.live.ts`: a Orchestrator command handled without a model turn, an escalation
  to Haiku 4.5 streamed and read back from the session file), and the app itself against a real
  helmd through Rune's `--realtime --script` (`HELM_APP_CONNECT=1`): an agent created through the
  Orchestrator model, an `@notes` message typed in the composer routed by address, the agent's reply
  drawn as a card, the agent pane and a thread transcript, and `/agent delete`'s confirmation
  relayed as a dialog. Not verified: a real window clicked by a person (the machine gave no
  accessibility or screen-recording permission), Linux.

## Known limits (accepted for now)

- **The app's Orchestrator and the terminal Orchestrator take turns.** Two Pi processes must not write one
  session file, so `helm` refuses while the app is open and the host refuses while a terminal
  Orchestrator is connected (DESIGN.md "The Helm app"). The host recognises its own child by the pid in
  `hello`; a `pi` started through a wrapper that does not exec would look like a terminal Orchestrator.

- **Children can act as the user.** Agent and thread children run model-written shell commands
  as the same user, with `HELM_HOME` in their environment; they can connect as `cli` (no token)
  and call `shutdown`, `agent.delete`, `agent.send`, or `thread.release withToken`. The role
  table is not a sandbox. Documented in README.md and the guide; revisit with OS sandboxing
  (a token for `cli`/`dispatch` in a 0600 file would not help, children can read it).
- **A pi child killed from outside (SIGKILL, OOM) orphans its tool processes** (a `sleep 120`
  from its bash tool kept running, reparented to init, reproduced live in WP8). Pi's bash tool
  puts commands in their own process group, so helmd cannot reach them; Pi cleans up on stdin
  EOF and SIGTERM, which is what helmd uses. Documented.
- **User extensions write in the background.** In the WP9 run pi-lens left an untracked
  `.pi-lens-probe-home/` in the thread worktree and in the project checkout. Such folders make
  `helm worktrees --remove` refuse (it never removes untracked files); the listing names them.
  An allowlist of known caches was considered and rejected: Helm cannot tell a cache from work.
- `helm open` on a thread that is mid-turn aborts that turn (`thread.release`). If the turn was
  an agent reading a thread report, the report is in the session but the agent never acted on
  it. `thread.release { waitForTurn }` exists, but the CLI does not use it, because a Ctrl+C
  while waiting would leave the thread held.
- Escalations the Orchestrator model answers without routing stay open, so `helm_route` without a
  `messageId` is refused (and lists the open ids) more often than strictly needed.
- An agent turn that answers nothing, changes no needs-you item and asks no question stays out
  of Orchestrator ("Merged" after an approved merge shows in the digest only). Watch whether users
  miss it.
- A user message that reaches an agent as its run ends can be listed in `inReplyTo` of that
  run's reply although the text was written before the agent read it (WP7 late notice, rated
  low; not reproduced).
- The "session file in use" check behind taking back a dead `helm open`'s hold uses `ps`; where
  it is unavailable the thread stays held (safe, but stuck).
- Agent ids are not reused while a deleted agent's `worktrees/<id>` exists (a new "Board"
  becomes `board-2`). Defense in depth only; drop it if stable ids matter more.
- Orchestrator's footer status keeps the last routing line (`→ Code · started`) after `/reroute`.
- `src/extension/agent/prompt.ts` imports a constant from `src/daemon/supervisor/messages.ts`
  (extension importing daemon code; that file uses only the store and Node built-ins).
