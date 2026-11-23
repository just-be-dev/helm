# Helm: integration notes

WP7 ran the merged packages together against the real `pi` and settled the work list that was
here. What each package assumed about the others is now checked by the code on both sides,
`test/integration/chain.test.ts` (real helmd, supervisor, bridge, captain and crew modules; only
Pi faked), and the live runs recorded in DESIGN.md. The decisions are written into DESIGN.md
where they apply. This file keeps only what is still open. Remove an item when it is settled,
and delete the file when it is empty.

## Not verified

- **Clef through Cloudflare AI Gateway.** No Cloudflare credentials exist on this machine, so
  no live classifier call has been made. Every unaddressed message took the escalation path
  through the bridge model in the live runs (verified working on Haiku 4.5 and Sonnet 5.5);
  the classifier path is covered with a scripted classifier against the real supervisor.
- **Weaker captain models after the WP7 prompt changes.** On Haiku 4.5 (before the changes) a
  captain answered a crew thread's question itself although the user had said that decision
  was theirs, wrote long report-style replies, and twice let a brief send a crew thread into
  the user's checkout. Opus 5.5 with the changed prompts delegated, wrote complete briefs, kept
  replies to a few sentences, kept the digest short, and its crew stayed in their worktrees.
  One small task re-run on Haiku with the changed prompts: it delegated, the crew thread stayed
  in its worktree, and the reply was two sentences; it also once ended a turn with tool calls
  only (no text), which the bridge now labels instead of showing an empty reply. A captain
  passing a crew question on to the user (`ask_captain` → needs-you) was not run on Opus.

## Known limits

- `helm open` on a thread that is mid-turn aborts that turn (`thread.release`). If the turn was
  a captain reading a crew report, the report is in the session but the captain never acted on
  it; the user sees it in the opened session. `thread.release { waitForTurn }` exists, but the
  CLI does not use it, because a Ctrl+C while waiting would leave the thread held.
- Escalations the bridge model answers without routing stay open, so `helm_route` without a
  `messageId` is refused (and lists the open ids) more often than strictly needed.
- A captain's reply to a crew report is shown in the bridge only when its needs-you list
  changed. "Merged" after the user approved a merge therefore appears in the digest, not as a
  message. This is the design; watch whether users miss it. *WP8, live (Haiku):* after a crew
  thread crashed, the captain ended its report turn with "Want me to start a fresh thread to
  retry the task?" without a needs-you item; the question was never shown, and the widget only
  said "Sleep task killed by system (SIGKILL)." Recommendation: also show a captain reply that
  ends with a question (the router already treats that as "asked").

## Open after WP8 (decisions for the owner)

- **The bridge model keeps every tool of the user's Pi setup except `bash`, `edit`, `write`,
  `powershell`.** With a subagent manager, `ctx_execute`-style shell tools or MCP servers
  installed (all present on the WP8 machine), "limited to reading" does not hold: the bridge
  model can start agents or run shell commands in the user's checkout, outside any worktree.
  Recommendation: an allowlist (`read`, `grep`, `find`, `ls`, the `helm_*` tools), or start the
  bridge with `--no-extensions` plus Helm's own `-e`.
- **Children can act as the user.** Captain and crew children run model-written shell commands
  as the same user, with `HELM_HOME` in their environment; they can connect as `cli` (no token)
  and call `shutdown`, `captain.delete`, `captain.send`, or `thread.release withToken`. The role
  table is not a sandbox. Options: a token for `cli`/`bridge` too (a file in `run/`, 0600, which
  children could still read), drop `HELM_HOME`/`HELM_SOCKET` from what tools see (not possible
  per tool in Pi), or OS sandboxing. Recommendation: document it now; revisit with sandboxing.
- **`events.jsonl` grows without bound** and is read whole (one string) on every start, and
  each run adds up to ~12 KB. It gets slower and, past V8's string limit (~512 MB), helmd
  would not start. Recommendation: rotate (keep the tail, record the base seq).
- **Schedule limits** (`everyMinutes` ≥ 10, ≤ 20 enabled schedules per captain) and the
  restart-wake limit (2) are WP8's choice of numbers; schedules saved before keep their interval.
- **Captain ids are not reused** while a deleted captain's `worktrees/<id>` exists (a new
  "Board" becomes `board-2`). Needed only as defense in depth now that scratch directories are
  always new; drop it if stable ids matter more.
- **A pi child killed from outside (SIGKILL, OOM) orphans its tool processes** (a `sleep 120`
  from its bash tool kept running, reparented to init, reproduced live). Pi's bash tool puts
  commands in their own process group, so helmd cannot reach them; Pi itself cleans up on
  stdin EOF and SIGTERM, which is what helmd uses.
- **The "session file in use" check** behind taking back a dead `helm open`'s hold uses `ps`;
  where it is unavailable the thread stays held (safe, but stuck).
- The bridge's footer status keeps the last routing line (`→ Code · started`) after `/reroute`.
- `src/extension/captain/prompt.ts` imports a constant from `src/daemon/supervisor/messages.ts`
  (extension importing daemon code; that file uses only the store and Node built-ins).
- README.md has only install and first run; the user docs are WP6.
