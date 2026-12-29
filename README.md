# Helm

Many agents behind one chat thread, built on [Pi](https://pi.dev). You talk to **Orchestrator**, a
single Pi thread. It routes each message to a **agent**, a long-lived Pi agent that owns one
area of work (a repository, a feature). Agents start **threads**, Pi sessions in their own
git worktrees, to do the work, and bring you only what needs your decision. Everything runs
locally in Pi and a small daemon, `helmd`.

<picture>
  <source media="(prefers-color-scheme: light)" srcset="docs/images/helm-hero-light.png">
  <img alt="The Helm app: agents with pixel-art avatars in the sidebar, the Orchestrator chat with agent replies, a needs-you item and a running-threads strip, and a running thread open in the inspector" src="docs/images/helm-hero-dark.png">
</picture>

```text
you ─► Orchestrator (Pi) ─► router ─► agent ─► thread ─► thread …
        ▲  widget      │          │ (Pi, long-lived)  (Pi, own worktree and branch)
        │  /helm       └─ address · classifier · Orchestrator model
        └──────────── helmd: owns every thread, keeps running when Orchestrator closes
```

Status: 0.1.0, tested on macOS with Pi 1.5.2–1.8.0 and Anthropic models only.

## Install

Requires Node 24+, git, and [Pi](https://pi.dev) logged in to Anthropic
(`pi auth check --provider anthropic`). From a checkout:

```sh
mise install && mise run link   # or: ln -s "$PWD/bin/helm" ~/.local/bin/helm
helm doctor                     # check the setup
```

A `!` on classifier credentials is expected: without a classifier, Orchestrator's own model routes
unaddressed messages. To package for install outside a checkout: `npm pack`.

## Before you start

- **It is expensive by default.** Agents and `coding` thread run on Opus 5.5 and keep working
  (and spending) in the background, even with Orchestrator closed. Set cheaper models in
  `~/.helm/config.json` *before* creating agents; see
  [Models and cost](docs/guide.md#models-and-cost). With a Claude subscription login,
  usage past the plan's limits can draw on extra usage (credits), if you have it on.
- **Threads are not sandboxed.** They run model-written shell commands as you, with your full Pi
  setup (extensions, MCP servers), your credentials and Helm's own socket.

## Quick start

```sh
helm    # starts helmd and opens Orchestrator
```

```text
/agent new API: The REST API; endpoints, schema, releases --alias api --dir ~/code/api
@api add a --verbose flag to the CLI and a test for it
```

The agent starts threads on `helm/api/…` branches in their own worktrees, then reports
back. When it needs a decision (merging, by default), a `⚑` item appears; reply with
`@api yes, merge it`. Unaddressed messages are routed for you; `/reroute <agent>` fixes a wrong
guess.

| Command | Does |
| --- | --- |
| `/digest`, `helm digest` | what each agent has done and needs |
| `/helm` | dashboard of agents, threads and transcripts |
| `helm status` | state from any shell |
| `helm worktrees --remove` | clean up finished worktrees |
| `helm daemon stop` | stop everything (closing Orchestrator does not) |

## The Helm app (optional)

A native desktop window for Orchestrator, written in [Blood](https://github.com/anomalyco/blood) (`blood/`). On
macOS it needs Blood's toolchain; Linux still gets the older Rust app (`app/`, `mise run app:build`).

```sh
mise run app:install   # build and install ~/Applications/Helm.app
helm app
```

## More

- [docs/guide.md](docs/guide.md): the full reference, including [known limits](docs/guide.md#known-limits).
- [docs/DESIGN.md](docs/DESIGN.md), [AGENTS.md](AGENTS.md), [docs/PLAN.md](docs/PLAN.md): for working on Helm itself.

## License

[Apache License 2.0](LICENSE).
