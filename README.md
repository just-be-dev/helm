# Helm

One chat thread for many agents, built on [Pi](https://pi.dev). You talk in a single Pi thread,
**Dispatch**. A router sends each message to a **captain**: a long-lived Pi agent that owns one
area of work (a repository, a feature, a stream of tasks). Captains start **crew threads**, full
Pi sessions that do the work in their own git worktrees, read what the crew reports, and tell you
only what needs you. A widget above the editor summarizes all work in progress.

It is modeled on [Capy Captains](https://docs.capy.ai/captains) and
[Amp Spaces](https://ampcode.com/news/spaces), and runs entirely inside Pi and a small local
daemon (`helmd`). Nothing leaves your machine except the model calls Pi already makes (plus the
routing classifier's call, if you set one up).

```text
you ─► Dispatch (Pi) ─► router ─► captain ─► crew thread ─► crew thread …
        ▲  widget      │          │ (Pi, long-lived)  (Pi, own worktree and branch)
        │  /helm       └─ address · classifier · Dispatch model
        └──────────── helmd: owns every thread, keeps running when Dispatch closes
```

Status: version 0.1.0, run end to end against Anthropic models only (Haiku 4.5, Sonnet 5.5,
Opus 5.5), on macOS, with Pi 1.5.2 and 1.6.0. Read [Before you start](#before-you-start-cost-and-trust)
and [Limits](#limits-you-should-know-about) before you rely on it.

## Install

You need:

- **Node 24 or later** on your `PATH` (`node --version`). Helm runs its TypeScript directly;
  there is no build step.
- **Pi** (`pi --version`; Helm is developed against 1.5.2 and was last run end to end on 1.6.0),
  logged in to the providers you will use. The defaults are Anthropic models:
  `pi auth check --provider anthropic`.
- **git**, for crew worktrees.

From a checkout of this repository:

```sh
mise run link
```

(If mise has not installed this repository's tools yet, run `mise install` first; it also runs
`npm install`, which only development needs.) This writes one file outside the checkout: a
symlink `~/.local/bin/helm` pointing at `bin/helm` (set `HELM_BIN_DIR` for another directory).
It tells you if that directory is not on your `PATH`. Without mise, do the same by hand:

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
✓ pi                      /Users/you/.local/bin/pi (from PATH), version 1.6.0
✓ helm                    0.1.0, extension /Users/you/code/helm/src/extension/index.ts
✓ config                  /Users/you/.helm/config.json (not present; defaults)
✓ socket                  /Users/you/.helm/run/helm.sock (not present)
✓ helmd                   not running; Dispatch or `helm daemon start` starts it
✓ model dispatch          anthropic/claude-sonnet-5-5
✓ model captain           anthropic/claude-opus-5-5
✓ model crew coding       anthropic/claude-opus-5-5
✓ model crew simple       anthropic/claude-sonnet-5-5
✓ model crew trivial      anthropic/claude-haiku-5-5
! classifier credentials  none (cloudflare-workers-ai (not_ready), openrouter (not_ready), typesafe (not_ready)): every message escalates to the Dispatch model
✓ cloudflare ai gateway   not configured (CLOUDFLARE_GATEWAY_ID unset, CLOUDFLARE_GATEWAY_TOKEN unset, CLOUDFLARE_ACCOUNT_ID unset, CLOUDFLARE_API_KEY unset)
```

(Paths differ on your machine.) A `✗` line is something to fix; `!` is a warning. The `!` on
classifier credentials is the normal state on a fresh install, and it is fine: without a
classifier, every message you do not address to a captain is routed by Dispatch's own model,
at the price of one model turn each. Setting up the classifier is optional: enter a provider key
in the Helm app's Settings (⌘,), or see
[the guide](docs/guide.md#the-clef-classifier-through-cloudflare-ai-gateway).

## Before you start: cost and trust

Helm runs Pi sessions in the background, on your machine, as you, for as long as `helmd` runs.
Four things follow from that.

**The defaults are the expensive models.** Dispatch runs on Sonnet 5.5, every captain on Opus
5.5 (thinking medium), and `coding` crew threads on Opus 5.5; `simple` crew use Sonnet 5.5 and
`trivial` crew Haiku 5.5. A captain wakes for every message you send it and every batch of crew
reports. To spend less, put cheaper models in `~/.helm/config.json` **before** you create
captains (create it: `mkdir -p ~/.helm`, then write the file):

```json
{
  "models": {
    "captain": "anthropic/claude-sonnet-5-5",
    "crew": { "coding": "anthropic/claude-sonnet-5-5" }
  }
}
```

A captain copies these when it is created. Change one later with `/captain set <captain>
--model … --coding …` in Dispatch, or `helm captain set <captain> --model …` from a shell.
For scale: the same small task (add a flag and a test to a toy CLI, then merge) cost about $0.55
with the defaults and $0.14 with these two lines plus the lean captains below, at API prices.
[Models and cost](docs/guide.md#models-and-cost) has the rest.

**A subscription login is billed as extra usage.** When Pi is logged in to Anthropic with a
Claude subscription, Pi warns: "Third-party harness usage draws from extra usage and is billed
per token, not your Claude plan limits." That applies to every Helm thread, including the ones
that run while you are away. Check your extra-usage settings at
<https://claude.ai/settings/usage> before you leave captains working unattended.

**Every thread loads your whole Pi setup.** Captains and crew are ordinary Pi sessions with your
extensions, skills, prompt templates and MCP servers, as Dispatch is. That is what lets crew
use your tools; it also costs prompt tokens in every thread (about 18k more per thread on the
machine Helm was measured on) and lets those tools act in the background (a code-intelligence
extension, for example, wrote a cache folder into a crew worktree and into the project during
the last test run). To make captains lean, add to `config.json`:

```json
{ "pi": { "captainArgs": ["--no-extensions", "--no-mcp", "--no-skills", "--no-prompt-templates"] } }
```

`pi.crewArgs` does the same for crew threads; leave it out if your crew need your extensions.
Dispatch's own model is limited by Helm to reading files and Helm's tools, whatever your setup
adds.

**Threads are not sandboxed.** A captain or crew thread runs model-written shell commands as you,
with your files, your git credentials and your network. Crew work in their own git worktrees and
are told to stay there, but nothing enforces it. A thread can also reach Helm's own socket and do
anything you can do with `helm` (stop helmd, delete a captain). Use Helm with repositories and
credentials you would let a Pi session use unattended.

## First session

This takes about ten minutes and, after step 2, makes real model calls: a new captain starts
working (and spending) as soon as it is created. Use a repository you don't mind a few extra
branches in.

**1. Open Dispatch.**

```sh
helm
```

This starts `helmd` in the background if it is not running, creates `~/.helm` on first use, and
opens Pi as Dispatch. With no captains the widget above the editor says so:

```text
 helm  no captains yet
   Say what you are working on, or /captain new
```

Dispatch is your normal Pi with the Helm extension added, so your own Pi extensions, skills
and MCP servers load as usual, but Dispatch's model may only read and search files and use
Helm's own tools: it routes and manages, and leaves the work to captains. Only one Dispatch thread
exists: running `helm` again continues it.

**2. Create a captain for a project.** Either say it in plain words ("I'm working on the REST
API in /Users/you/code/api; set up a captain for it") and the Dispatch model creates one, or use
the command:

```text
/captain new API: The REST API in /Users/you/code/api; endpoints, schema, releases --alias api --dir /Users/you/code/api
```

`--dir` is an absolute path or one starting with `~/`, and should be a git repository: crew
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
project, and goes quiet until they report. Crew threads do not touch your checkout.

**Where finished work shows up:** as commits on those `helm/api/…` branches in your repository
(`git branch --list 'helm/*'`). By default the captain asks you before merging one into your
main branch (step 5); merging changes your checkout's branch like any merge. After a merge,
`helm worktrees` lists the leftover worktrees and `helm worktrees --remove` takes away the
finished ones (it never removes uncommitted or untracked files, and deletes a branch only once
it is merged; a cache folder one of your Pi extensions left in a worktree counts as untracked,
and the listing names it so you can delete it).
A fresh worktree has only the files git tracks: no `node_modules`, no `.env`. Tell the captain how
your project is set up ("crew run `npm ci` first and copy `.env` from the project") and it writes
that into its `CREW.md` for every crew thread.

Messages without an `@` are routed for you: by the classifier if you have set one up, else by
the Dispatch model, which picks a captain or asks you. You can always force it with `@alias` or
`/to <captain> …`, and undo a wrong guess with `/reroute <captain>`. Addressing a captain that
does not exist yet (`@release-notes write the notes for 0.4`) creates it, with your message as
its first task; tell Dispatch what it owns afterwards so the router knows.

**4. Watch it, and read the digest.** The widget updates as things happen (the text is whatever your captain writes into its digest):

```text
 helm  1 needs you · 2 running · 1 captain
 ⚑ API  merge helm/api/verbose-flag into main?                      2 running
```

- `/digest` prints every captain's digest into the thread; `/digest api` one captain's. From
  another terminal: `helm digest`, `helm status`.
- `/helm` opens the dashboard: captains, their crew threads, each one's state and transcript.
  `↑↓` select, `m` message the selected thread, `s` stop it, `t` print its transcript into the
  Dispatch, `Esc` closes.
- `helm threads api` lists the threads from the shell.

**5. Answer a needs-you item.** A captain adds an item to its digest when a decision is yours
(by default: merging, pushing, deleting, a change of scope). A `⚑ API needs you` block appears in
the thread and the widget marks the captain. Reply in Dispatch, plainly or addressed:

```text
@api yes, merge it
```

The captain merges, drops the item from its digest, and the `⚑` goes away. (Whether a short
"yes, merge it" without `@api` reaches the right captain depends on the classifier or Dispatch
model; if two captains are waiting on you, address it.) A captain's replies appear in Dispatch
when they answer you, change what it needs from you, or ask a question; its other turns only
move the widget and the digest, so `/digest` is the place to look for what is done.

**6. Close Dispatch; the work continues.** Quit Pi as usual (Ctrl+D on an empty editor, or
Ctrl+C twice). `helmd`, the captains and any running crew threads keep going. Run `helm status`
from a shell to see them, and `helm` to come back (Dispatch shows what happened while you were
away).

**7. Stop everything** with `helm daemon stop`, from any shell, Dispatch open or not. It stays
stopped: an open Dispatch shows `helmd stopped` and does not start it again, and `helm status`
says it is stopped instead of starting it. `helm daemon start` (or `helm`) starts it again, and
it then resumes whatever was interrupted. After a reboot nothing runs until you do that. Details:
[What keeps running](docs/guide.md#what-keeps-running-when-the-dispatch-is-closed).

## The Helm app (optional)

A native desktop window for the same Dispatch, written in Rust with
[Rune](https://github.com/anomalyco/rune) (`app/`). The sidebar lists the captains with their
state, headline and needs-you count; the main pane is the Dispatch chat (captain replies and
needs-you lists inline, the Dispatch model's answer streaming); a captain's pane shows its digest
and threads, and opens a thread's transcript beside it. Routing does not move into the app:
helmd runs Dispatch itself (the same extension, the same session as `helm`) and the app only
sends what you type.

```sh
mise run app:install  # macOS: build (first time: a few minutes) and install ~/Applications/Helm.app
helm app              # open it (or use the Dock, Spotlight, Launchpad); it starts helmd if needed
mise run app:snap     # render its sample scenes headless to app/target/snaps, no helmd needed
```

`helm` alone still opens the terminal Dispatch; the app is `helm app`. Run `mise run app:install`
again after pulling changes to update the installed app.

You need the Rust toolchain mise pins (`mise install`). The app and the terminal Dispatch take
turns on the Dispatch session: `helm` stops the app's Dispatch when the app is closed, and refuses
while it is open (`helm dispatch stop` hands it over). macOS is the tested platform; Linux should
work; Windows is not supported (helmd's socket is a Unix socket). Details:
[The Helm app](docs/guide.md#the-helm-app).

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
  every unaddressed message goes through the Dispatch model.
- Only Anthropic models have been run end to end. Haiku 4.5 as a captain needed prompt changes
  to behave; the defaults (Opus 5.5 captains, Sonnet 5.5 for Dispatch) are what was tested best.
- Captains and crew spend money in the background, including while Dispatch is closed
  (scheduled tasks, reports). A captain's schedules fire at most every 10 minutes and at most 20
  per captain. [Models and cost](docs/guide.md#models-and-cost) says what to expect and how to
  make it cheaper. One small task (a captain on Opus 5.5 setting up, one Opus crew thread adding a
  function with a test, a merge) cost about $0.55 at API prices in the last test run.
- A thread killed from outside (`kill -9`, the OOM killer) can leave commands its shell tool
  started running; `helm daemon stop` and idle stops end threads cleanly and do not.
- A few rough edges are listed in the guide's
  [Known limits](docs/guide.md#known-limits) so you do not meet them as surprises.

## License

[Apache License 2.0](LICENSE).
