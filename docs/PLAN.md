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
src/extension/dispatch/    router, classifier, dispatch tools and commands (WP3)
src/extension/ui/        digest widget, /digest, /helm dashboard, renderers (WP4)
src/extension/shared/    types both Orchestrator modules import: message types, command and UI key names
src/extension/agent/   agent tools, prompt, Drive templates (WP5)
src/extension/thread/      thread rules injection, report and ask_agent tools (WP5)
src/cli/                 helm subcommands, doctor (WP5)
test/                    unit tests next to a fake Pi child and a fake classifier
docs/                    DESIGN.md, PLAN.md, user docs (WP6)
src/daemon/dispatch-host/  helmd hosts Orchestrator as a Pi child for the app (WP10)
blood/                   the Helm app: desktop client of helmd, in Blood
app/                     the Rust app it replaced: Linux, and the way back on macOS (WP10)
```

## Packages

| WP | What | Depends on | Model |
| --- | --- | --- | --- |
| 1 | Foundation: scaffold, protocol types, store, Pi child runner, daemon skeleton with socket server and event stream, client, extension entry stub | none | Opus 5.5 |
| 2 | Supervisor: agent and thread lifecycle, delivery modes, reports to agents, concurrency limit, idle stop, restart recovery, worktrees, digests, scheduler | 1 | Opus 5.5 |
| 3 | Orchestrator: router pipeline, classifier (Clef through Cloudflare AI Gateway), escalation tools, commands, agent replies in the thread, event catch-up | 1 | Opus 5.5 |
| 4 | Orchestrator UI: digest widget, footer status, `/digest`, `/helm` dashboard, message renderers | 1 | Opus 5.5 |
| 5 | Agent and thread roles, `helm` launcher and CLI, `helm doctor` | 1 | Opus 5.5 |
| 6 | README and user docs | 2 to 5 | Sonnet 5.5 |
| 7 | Integration: merge, end-to-end test against the real `pi`, fixes | 2 to 5 | Opus 5.5 |
| 8 | Independent review of the merged result (correctness, failure handling, cost guardrails) | 7 | Opus 5.5, fresh context |
| 10 | The Helm app: helmd Orchestrator host (`src/daemon/dispatch-host/`, `dispatch.*` methods) and a native Rust + Rune client (`app/`) | 9 | Opus 5.5 |

WP2 to WP5 run in parallel after WP1 is merged to `main`.

## Status

Kept by the orchestrating session.

- [x] WP1 Foundation (merged)
- [x] WP2 Supervisor (merged)
- [x] WP3 Orchestrator router (merged)
- [x] WP4 Orchestrator UI (merged)
- [x] WP5 Roles and CLI (merged)
- [x] WP6 Docs (merged)
- [x] WP7 Integration (merged; open items in INTEGRATION.md)
- [x] WP8 Review (merged)
- [x] WP9 Fix pass after the review (merged)
- [x] WP10 The Helm app (Orchestrator host in helmd, Rune client in `app/`; open items in INTEGRATION.md)
