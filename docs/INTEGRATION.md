# Helm: integration notes

All five build packages are merged into `main`. They were built in parallel, each against
fakes of the others, so nothing has run end to end. This file collects what each package's
report said the others must provide, the decisions left open, and the known defects. It is
the work list for integration (WP7). Remove an item when it is settled, and delete the file
when it is empty.

## Defects seen on `main`

- `test/supervisor`: "answers user messages with captain.reply, batching queued ones into one
  run" failed in 2 of 3 consecutive runs of `mise run check` on `main` after the merge
  (passed alone on the WP2 branch). Timing-dependent.
- `test/pi-child/pi-child.test.ts` has hung once in several sessions under `mise run check`
  and left a `test/fixtures/fake-pi.ts` process behind. A leftover one was found after the
  runs above. Find the cause; a test run must never leave a process.

## Contracts between packages to check with the real parts

Supervisor (WP2) as relied on by the captain and crew tools (WP5):
- `crew.ask` leaves the thread `needs_input` after its run settles.
- `crew.report` notifies the captain.
- `digest.get` with an explicit `captainId` returns that captain; omitted means the global
  roll-up. The tools always pass `captainId`.
- Called from inside a real run, `crew.ask`, `crew.report`, `digest.set` and `needs_you` give
  the right end state and set `needsYouChanged`.
- The report text helmd sends (`src/daemon/supervisor/messages.ts`) matches what the captain
  prompt says about it (`src/extension/captain/prompt.ts`): it names the thread, its state and
  the end of its last message, and says it comes from Helm, not the user. Same for schedule
  wake-ups.
- A captain's own thread runs in its Drive, so Pi loads the Drive's `AGENTS.md` as a context
  file. The captain module must not inject it a second time (it has a skip for this; confirm
  it triggers with the real `pi`).

Supervisor as relied on by the bridge router (WP3):
- `captain.send` echoes the bridge's `messageId`.
- `captain.reply` carries `inReplyTo` (and `inReplyToAll` for a batched run) and
  `needsYouChanged`.
- `digest.changed` keeps needs-you item ids stable across updates; the bridge diffs by id.
- `routing.correct` finds the decision by `messageId`, resends, and writes a correction with
  `fromCaptainId`.
- No `captain.reply` is sent for an aborted run or a failed run with no text. The bridge must
  show `thread.state` `error` on a captain thread so a failed run is not silent.

Supervisor as relied on by the bridge UI (WP4):
- `thread.list {}` from a bridge connection returns all non-archived threads.
- `status.captains` counts agree with the `thread.state` events; `thread.state` carries `prev`.
- `thread.read` with a transcript works for captain threads; an unknown or archived id returns
  `NotFound`.
- `thread.archive` publishes `thread.archived`.

Launcher (WP5): starts the bridge with `--model` set to `models.bridge`; `helm open` calls
`thread.release`, then `thread.reclaim` when the interactive `pi` exits.

## Decisions left open

- The `/helm` dashboard (WP4) appends a `helm-routed` item with `step: "command"` when the
  user messages a captain from it. That type belongs to the router (WP3). Keep it, or have the
  dashboard call into the bridge module, but make sure a message is never shown twice.
- Notices may now show twice: the ui module's renderer and the bridge module's `ui.notify`.
- `captain.send` that times out leaves delivery unknown. Make it idempotent in helmd (ignore a
  repeated `messageId`) so the bridge can retry safely.
- `helm` passes `--model` on every launch, so a `/model` change in the bridge does not last.
- `/new` in the bridge starts a second bridge thread, which the next `helm` continues. The
  product promise is one thread.
- `helm open` runs plain `pi`, so the thread's captain or crew tools are missing there.
- The supervisor's turn timeout (3 hours) and stall check (10 minutes) are options, not config.
- `shutdown { force }` is not passed to plugins; a config reload does not re-check the running
  limit.
- npm packaging: `package.json` `files` lists `src` but not `dist`, while `bin/helm` needs
  `dist/` when installed under `node_modules`. Running from a checkout works.
- A message routed while the bridge model is streaming appears in the thread only when that
  turn ends.

## Not verified anywhere yet

- The whole chain with real parts: bridge → `captain.send` → captain → `crew_start` → crew
  work in a git worktree → report → `digest_set` → widget and `captain.reply` in the bridge.
- Children running with the user's normal Pi setup (their extensions, skills, MCP servers,
  subagent tools). Every live test so far turned those off.
- The router's items drawn by the ui module's renderers in a real `pi`.
- Bridge restart mid-conversation and the catch-up; helmd killed and restarted under a live
  bridge; the bridge under an RPC host.
- A captain model actually behaving as the prompt asks (delegates, keeps the digest short,
  ends its turn when a report changes nothing) on anything stronger than Haiku.
- Clef through Cloudflare AI Gateway: no Cloudflare credentials exist on this machine, so no
  live classifier call has ever been made. The `cf-aig-gateway-id` header on
  `api.cloudflare.com/client/v4/accounts/<account>/ai/run` is confirmed in Cloudflare's AI
  Gateway REST API docs. The Clef response shape and the added `input.model` field are not.
