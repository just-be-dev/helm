# Helm

Many agents behind one chat thread, built on [Pi](https://pi.dev). You talk to **Dispatch**, a
single Pi thread. It routes each message to a **captain**, a long-lived Pi agent that owns one
area of work (a repository, a feature). Captains start **crew threads**, Pi sessions in their own
git worktrees, to do the work, and bring you only what needs your decision. Everything runs
locally in Pi and a small daemon, `helmd`.

![The Helm app: captains in the sidebar, the Dispatch chat with a needs-you item and running threads, and a crew thread's transcript](docs/images/helm-app.png)

```text
you ─► Dispatch (Pi) ─► router ─► captain ─► crew thread ─► crew thread …
        ▲  widget      │          │ (Pi, long-lived)  (Pi, own worktree and branch)
        │  /helm       └─ address · classifier · Dispatch model
        └──────────── helmd: owns every thread, keeps running when Dispatch closes
```

Status: 0.1.0, tested on macOS with Pi 1.5.2–1.6.0 and Anthropic models only.

## Install

Requires Node 24+, git, and [Pi](https://pi.dev) logged in to Anthropic
(`pi auth check --provider anthropic`). From a checkout:

```sh
mise install && mise run link   # or: ln -s "$PWD/bin/helm" ~/.local/bin/helm
helm doctor                     # check the setup
```

A `!` on classifier credentials is expected: without a classifier, Dispatch's own model routes
unaddressed messages. To package for install outside a checkout: `npm pack`.

## Before you start

- **It is expensive by default.** Captains and `coding` crew run on Opus 5.5 and keep working
  (and spending) in the background, even with Dispatch closed. Set cheaper models in
  `~/.helm/config.json` *before* creating captains; see
  [Models and cost](docs/guide.md#models-and-cost). A Claude subscription login is billed as
  extra usage.
- **Threads are not sandboxed.** They run model-written shell commands as you, with your full Pi
  setup (extensions, MCP servers), your credentials and Helm's own socket.

## Quick start

```sh
helm    # starts helmd and opens Dispatch
```

```text
/captain new API: The REST API; endpoints, schema, releases --alias api --dir ~/code/api
@api add a --verbose flag to the CLI and a test for it
```

The captain starts crew threads on `helm/api/…` branches in their own worktrees, then reports
back. When it needs a decision (merging, by default), a `⚑` item appears; reply with
`@api yes, merge it`. Unaddressed messages are routed for you; `/reroute <captain>` fixes a wrong
guess.

| Command | Does |
| --- | --- |
| `/digest`, `helm digest` | what each captain has done and needs |
| `/helm` | dashboard of captains, threads and transcripts |
| `helm status` | state from any shell |
| `helm worktrees --remove` | clean up finished worktrees |
| `helm daemon stop` | stop everything (closing Dispatch does not) |

## The Helm app (optional)

A native desktop window for Dispatch, written in Rust with [Rune](https://github.com/anomalyco/rune)
(`app/`).

```sh
mise run app:install   # build and install ~/Applications/Helm.app
helm app
```

## More

- [docs/guide.md](docs/guide.md): the full reference, including [known limits](docs/guide.md#known-limits).
- [docs/DESIGN.md](docs/DESIGN.md), [AGENTS.md](AGENTS.md), [docs/PLAN.md](docs/PLAN.md): for working on Helm itself.

## License

[Apache License 2.0](LICENSE).
