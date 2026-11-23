# Helm

One chat thread for many agents, built on [Pi](https://pi.dev). You talk in a single Pi thread,
the **bridge**. A router sends each message to a **captain**: a long-lived Pi agent that owns one
area of work (a repository, a feature, a stream of tasks). Captains start **crew threads**, full
Pi sessions that do the work in their own git worktrees, read what the crew reports, and tell you
only what needs you. A widget above the editor summarizes all work in progress.

It is modeled on [Capy Captains](https://docs.capy.ai/captains) and
[Amp Spaces](https://ampcode.com/news/spaces), and runs entirely inside Pi and a small local
daemon (`helmd`). Nothing leaves your machine except the model calls Pi already makes (plus the
routing classifier's call, if you set one up).

```text
you ─► bridge (Pi) ─► router ─► captain ─► crew thread ─► crew thread …
        ▲  widget      │          │ (Pi, long-lived)  (Pi, own worktree and branch)
        │  /helm       └─ address · classifier · bridge model
        └──────────── helmd: owns every thread, keeps running when the bridge closes
```

Status: version 0.1.0, run end to end against Anthropic models only (Haiku 4.5, Sonnet 5.5,
Opus 5.5), on macOS. Read [Limits](#limits-you-should-know-about) before you rely on it.

## Install

You need:

- **Node 24 or later** on your `PATH` (`node --version`). Helm runs its TypeScript directly;
  there is no build step.
- **Pi** (`pi --version`; Helm is developed against 1.5.2), logged in to the providers you will
  use. The defaults are Anthropic models: `pi auth check --provider anthropic`.
- **git**, for crew worktrees.

From a checkout of this repository:

```sh
mise run link
```

(If mise has not installed this repository's tools yet, run `mise install` first; it also runs
`npm install`, which only development needs.) That symlinks `bin/helm` into `~/.local/bin` (set `HELM_BIN_DIR` for another directory) and tells
you if that directory is not on your `PATH`. Without mise, do the same by hand:

```sh
ln -s "$PWD/bin/helm" ~/.local/bin/helm
```

Nothing else is installed or written outside the checkout and `~/.helm`. (`npm install` is only
for working on Helm itself.) To uninstall, delete the link; see
[Resetting and uninstalling](docs/guide.md#resetting-and-uninstalling) for the state directory.

`npm pack` builds a package with `dist/` for installing outside a checkout
(`npm install -g helm-0.1.0.tgz`); Pi's own packages are peer dependencies that Pi provides.

Check the setup before the first run:

```console
$ helm doctor
✓ node (helm)             v26.12.1 at /Users/you/.local/share/mise/installs/node/26.12.1/bin/node
✓ node (helmd)            v26.12.1 from "/Users/you/.local/share/mise/installs/node/26.12.1/bin/node"
✓ pi                      /Users/you/.local/bin/pi (from PATH), version 1.5.2
✓ helm                    0.1.0, extension /Users/you/code/helm/src/extension/index.ts
✓ config                  /Users/you/.helm/config.json (not present; defaults)
✓ socket                  /Users/you/.helm/run/helm.sock (not present)
✓ helmd                   not running; the bridge or `helm daemon start` starts it
✓ model bridge            anthropic/claude-sonnet-5-5
✓ model captain           anthropic/claude-opus-5-5
✓ model crew coding       anthropic/claude-opus-5-5
✓ model crew simple       anthropic/claude-sonnet-5-5
✓ model crew trivial      anthropic/claude-haiku-5-5
! classifier credentials  none (cloudflare-workers-ai (not_ready), openrouter (not_ready), typesafe (not_ready)): every message escalates to the bridge model
✓ cloudflare ai gateway   not configured (CLOUDFLARE_GATEWAY_ID unset, CLOUDFLARE_ACCOUNT_ID unset, CLOUDFLARE_API_KEY unset)
```

(Paths differ on your machine.) A `✗` line is something to fix; `!` is a warning. The `!` on
classifier credentials is the normal state on a fresh install, and it is fine: without a
classifier, every message you do not address to a captain is routed by the bridge's own model,
at the price of one model turn each. Setting up the classifier is optional; see
[the guide](docs/guide.md#the-clef-classifier-through-cloudflare-ai-gateway).

## First session

This takes about ten minutes and, after step 2, makes real model calls: a new captain starts
working (and spending) as soon as it is created. Use a repository you don't mind a few extra
branches in.

**1. Open the bridge.**

```sh
helm
```

This starts `helmd` in the background if it is not running, creates `~/.helm` on first use, and
opens Pi as the bridge. With no captains the widget above the editor says so:

```text
 helm  no captains yet
   Say what you are working on, or /captain new
```

The bridge is your normal Pi with the Helm extension added, so your own Pi extensions, skills
and MCP servers load as usual. Only one bridge thread exists: running `helm` again continues it.

**2. Create a captain for a project.** Either say it in plain words ("I'm working on the REST
API in /Users/you/code/api; set up a captain for it") and the bridge model creates one, or use
the command:

```text
/captain new API: The REST API in /Users/you/code/api; endpoints, schema, releases --alias api --dir /Users/you/code/api
```

`--dir` must be an **absolute** path (`~` is not expanded) and should be a git repository: crew
threads get their own worktree and branch of it. Without arguments, `/captain new` asks for the
name, what it owns, and the directory. The command answers
`Created captain API (id api, @api). Address it with @api.`

The new captain's first job is to write its own plan and digest, so expect it to start a model
turn right away.

**3. Send it work.** Address the captain with `@`:

```text
@api add a --verbose flag to the CLI and a test for it
```

Your message is drawn with a routing line under it (`→ API  addressed`). The captain, not you,
decides how to do the work: typically it starts one or more crew threads, each in its own
worktree (`~/.helm/worktrees/api/<thread>`) on a new branch (`helm/api/<thread>`) of your
project, and goes quiet until they report. Your own checkout is left alone.

Messages without an `@` are routed for you: by the classifier if you have set one up, else by
the bridge model, which picks a captain or asks you. You can always force it with `@alias` or
`/to <captain> …`, and undo a wrong guess with `/reroute <captain>`.

**4. Watch it, and read the digest.** The widget updates as things happen (the text is whatever your captain writes into its digest):

```text
 helm  1 needs you · 2 running · 1 captain
 ⚑ API  merge helm/api/verbose-flag into main?                      2 running
```

- `/digest` prints every captain's digest into the thread; `/digest api` one captain's. From
  another terminal: `helm digest`, `helm status`.
- `/helm` opens the dashboard: captains, their crew threads, each one's state and transcript.
  `↑↓` select, `m` message the selected thread, `s` stop it, `t` print its transcript into the
  bridge, `Esc` closes.
- `helm threads api` lists the threads from the shell.

**5. Answer a needs-you item.** A captain adds an item to its digest when a decision is yours
(by default: merging, pushing, deleting, a change of scope). A `⚑ API needs you` block appears in
the thread and the widget marks the captain. Reply in the bridge, plainly or addressed:

```text
@api yes, merge it
```

The captain merges, drops the item from its digest, and the `⚑` goes away. (Whether a short
"yes, merge it" without `@api` reaches the right captain depends on the classifier or the bridge
model; if two captains are waiting on you, address it.)

**6. Close the bridge; the work continues.** Quit Pi as usual (Ctrl+D on an empty editor, or
Ctrl+C twice). `helmd`, the captains and any running crew threads keep going. Run `helm status`
from a shell to see them, `helm` to come back (the bridge shows what happened while you were
away), and `helm daemon stop` when you want everything to stop. Details:
[What keeps running](docs/guide.md#what-keeps-running-when-the-bridge-is-closed).

## Where to go next

- **[docs/guide.md](docs/guide.md)**: the reference. Routing and how to steer it, captains and
  their rules, crew threads and worktrees, the widget and dashboard, the `helm` CLI, every
  configuration option with its default, models and cost, setting up the Clef classifier,
  state on disk, troubleshooting.
- [docs/DESIGN.md](docs/DESIGN.md): the design record written for the builders (architecture,
  protocol, decisions). The code and the guide win where they disagree.
- [AGENTS.md](AGENTS.md) and [docs/PLAN.md](docs/PLAN.md): conventions for working on Helm itself.
  `mise run check` runs typecheck, lint, tests and the format check.

## Limits you should know about

- **The Clef classifier has never answered a live request.** Nobody who built Helm had Cloudflare
  credentials. Everything else about routing was run live; classifier routing was only tested
  against a scripted classifier. Until you set it up and check it with `/helm-doctor --live`,
  every unaddressed message goes through the bridge model.
- Only Anthropic models have been run end to end. Haiku 4.5 as a captain needed prompt changes
  to behave; the defaults (Opus 5.5 captains, Sonnet 5.5 bridge) are what was tested best.
- Captains and crew spend money in the background, including while the bridge is closed
  (scheduled tasks, reports). [Models and cost](docs/guide.md#models-and-cost) says what to expect
  and how to make it cheaper.
- A few rough edges are listed in the guide's
  [Known limits](docs/guide.md#known-limits) so you do not meet them as surprises.
