# Helm: build plan

The design is in [DESIGN.md](DESIGN.md). Work is split into packages that separate sessions
build on their own branches. Each package owns the paths listed; do not edit paths another
package owns without saying so in your final report.

Every package ends with `mise run check` passing and a final report that lists what was
built, what was verified against the real `pi`, and what was left out or changed from the
design. If Pi's real API differs from DESIGN.md, change DESIGN.md in the same branch.

## Layout

```text
bin/helm                 launcher and CLI (WP5)
src/protocol/            JSON-RPC methods, events, data model types (WP1)
src/store/               state on disk: registry, drives, digest files, event log (WP1)
src/pi-child/            run a thread as a `pi --mode rpc` child (WP1)
src/daemon/              helmd: server, supervisor, reports, scheduler, worktrees (WP1 skeleton, WP2)
src/client/              socket client used by the extension and the CLI (WP1)
src/extension/index.ts   entry: picks the role from HELM_ROLE (WP1 stub)
src/extension/bridge/    router, classifier, bridge tools and commands (WP3)
src/extension/ui/        digest widget, /digest, /helm dashboard, renderers (WP4)
src/extension/captain/   captain tools, prompt, Drive templates (WP5)
src/extension/crew/      crew rules injection, report and ask_captain tools (WP5)
src/cli/                 helm subcommands, doctor (WP5)
test/                    unit tests next to a fake Pi child and a fake classifier
docs/                    DESIGN.md, PLAN.md, user docs (WP6)
```

## Packages

| WP  | What                                                                                                                                                         | Depends on | Model                   |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------- | ----------------------- |
| 1   | Foundation: scaffold, protocol types, store, Pi child runner, daemon skeleton with socket server and event stream, client, extension entry stub              | none       | Opus 5.5                |
| 2   | Supervisor: captain and thread lifecycle, delivery modes, reports to captains, concurrency limit, idle stop, restart recovery, worktrees, digests, scheduler | 1          | Opus 5.5                |
| 3   | Bridge: router pipeline, classifier (Clef through Cloudflare AI Gateway), escalation tools, commands, captain replies in the thread, event catch-up          | 1          | Opus 5.5                |
| 4   | Bridge UI: digest widget, footer status, `/digest`, `/helm` dashboard, message renderers                                                                     | 1          | Opus 5.5                |
| 5   | Captain and crew roles, `helm` launcher and CLI, `helm doctor`                                                                                               | 1          | Opus 5.5                |
| 6   | README and user docs                                                                                                                                         | 2 to 5     | Sonnet 5.5              |
| 7   | Integration: merge, end-to-end test against the real `pi`, fixes                                                                                             | 2 to 5     | Opus 5.5                |
| 8   | Independent review of the merged result (correctness, failure handling, cost guardrails)                                                                     | 7          | Opus 5.5, fresh context |

WP2 to WP5 run in parallel after WP1 is merged to `main`.

## Status

Kept by the orchestrating session.

- [ ] WP1 Foundation
- [ ] WP2 Supervisor
- [ ] WP3 Bridge router
- [ ] WP4 Bridge UI
- [ ] WP5 Roles and CLI
- [ ] WP6 Docs
- [ ] WP7 Integration
- [ ] WP8 Review
