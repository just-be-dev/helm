# Helm: integration notes

What is still open after WP9 (the last fix pass). Decisions are in DESIGN.md where they apply;
the user-facing side of each item is in docs/guide.md ("Known limits"). Remove an item when it is
settled, and delete the file when it is empty.

## Not verified

- **Clef through Cloudflare AI Gateway, including the authenticated gateway.** No Cloudflare
  credentials exist on the machines Helm was built on, so no live classifier call has been made
  and the `cf-aig-authorization` header (from `CLOUDFLARE_GATEWAY_TOKEN`, WP9) has never reached
  Cloudflare. Every unaddressed message took the escalation path through the bridge model in the
  live runs; the classifier path is covered with a scripted classifier against the real
  supervisor and with Pi's real transport against a fake `fetch`.
- **Captain models other than Opus 5.5.** Haiku 4.5 needed the WP7 prompt changes and was re-run
  on one small task. Sonnet 5.5 as a captain answered one short question in WP9 (after `/captain
  set`); a full task on it has not been run. A captain passing a crew question on to the user
  (`ask_captain` → needs-you) was not run on Opus.
- **`pi.captainArgs` with lean flags in a full run.** The live tests run children with
  `--no-extensions --no-skills --no-context-files --no-mcp --no-prompt-templates`; a whole
  captain-and-crew task with lean captains and full crew has not been run.
- **Pi versions.** Developed against Pi 1.5.2; the WP9 live tests and end-to-end run used Pi
  1.6.0 (the version on the machine's `PATH`). Nothing else was tried.

## Known limits (accepted for now)

- **Children can act as the user.** Captain and crew children run model-written shell commands
  as the same user, with `HELM_HOME` in their environment; they can connect as `cli` (no token)
  and call `shutdown`, `captain.delete`, `captain.send`, or `thread.release withToken`. The role
  table is not a sandbox. Documented in README.md and the guide; revisit with OS sandboxing
  (a token for `cli`/`bridge` in a 0600 file would not help, children can read it).
- **A pi child killed from outside (SIGKILL, OOM) orphans its tool processes** (a `sleep 120`
  from its bash tool kept running, reparented to init, reproduced live in WP8). Pi's bash tool
  puts commands in their own process group, so helmd cannot reach them; Pi cleans up on stdin
  EOF and SIGTERM, which is what helmd uses. Documented.
- **User extensions write in the background.** In the WP9 run pi-lens left an untracked
  `.pi-lens-probe-home/` in the crew worktree and in the project checkout. Such folders make
  `helm worktrees --remove` refuse (it never removes untracked files); the listing names them.
  An allowlist of known caches was considered and rejected: Helm cannot tell a cache from work.
- `helm open` on a thread that is mid-turn aborts that turn (`thread.release`). If the turn was
  a captain reading a crew report, the report is in the session but the captain never acted on
  it. `thread.release { waitForTurn }` exists, but the CLI does not use it, because a Ctrl+C
  while waiting would leave the thread held.
- Escalations the bridge model answers without routing stay open, so `helm_route` without a
  `messageId` is refused (and lists the open ids) more often than strictly needed.
- A captain turn that answers nothing, changes no needs-you item and asks no question stays out
  of the bridge ("Merged" after an approved merge shows in the digest only). Watch whether users
  miss it.
- A user message that reaches a captain as its run ends can be listed in `inReplyTo` of that
  run's reply although the text was written before the captain read it (WP7 late notice, rated
  low; not reproduced).
- The "session file in use" check behind taking back a dead `helm open`'s hold uses `ps`; where
  it is unavailable the thread stays held (safe, but stuck).
- Captain ids are not reused while a deleted captain's `worktrees/<id>` exists (a new "Board"
  becomes `board-2`). Defense in depth only; drop it if stable ids matter more.
- The bridge's footer status keeps the last routing line (`→ Code · started`) after `/reroute`.
- `src/extension/captain/prompt.ts` imports a constant from `src/daemon/supervisor/messages.ts`
  (extension importing daemon code; that file uses only the store and Node built-ins).
