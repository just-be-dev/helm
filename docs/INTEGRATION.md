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
- helmd remembers `captain.send` ids across a restart from `captain.message` events. A send
  that Pi refused (helmd kept it, `PiError`) publishes none, so a retry of exactly that send
  after a helmd restart would be delivered twice.
- Escalations the bridge model answers without routing stay open, so `helm_route` without a
  `messageId` is refused (and lists the open ids) more often than strictly needed.
- A captain's reply to a crew report is shown in the bridge only when its needs-you list
  changed. "Merged" after the user approved a merge therefore appears in the digest, not as a
  message. This is the design; watch whether users miss it.
- The bridge's footer status keeps the last routing line (`→ Code · started`) after `/reroute`.
- `src/extension/captain/prompt.ts` imports a constant from `src/daemon/supervisor/messages.ts`
  (extension importing daemon code; that file uses only the store and Node built-ins).
- README.md has only install and first run; the user docs are WP6.
