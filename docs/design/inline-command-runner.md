# Inline command runner

Status: phase 1 built (helm-68): see DESIGN.md "Inline runs". The spike became `app/crates/helm-vt`; its original code is in commit `10ba05e` (`spikes/ghostty-vt/`).

The user decided:

* **The PTY runs in the Helm app** (not helmd).
* **The MVP is a full interactive terminal in the card**, not a read-only stream.
* **The protocol additions ship with the MVP:** the optional `inline` field and the `pid` file.
* **libghostty-vt comes from Ghostty's prebuilt XCFramework**, pinned by SHA-256 (no Zig).

The sections below are written to those decisions; each decision card is kept where it was
made.

## The problem

Today, clicking Run on a proposed command (`propose_command`) opens the user's terminal with a
wrapper script (`app/src/run.rs`). The wrapper runs the command and writes the exit status, plus
a `script` transcript when output is shared, into the run's private `resultDir`. helmd
(`src/daemon/supervisor/commands.ts`) polls that directory and sends the proposer a `[helm]` note
with the status and the cleaned last 40 lines of output.

This works, but every Run opens a new terminal tab or window and pulls the user out of the app,
even for a five-second `gh auth status`. The goal is to run the command inside the command's card
in the Helm app, in a real terminal. Interactive commands (browser logins, 2FA, password prompts,
even `vim`) must keep working. "Open in terminal" stays available.

## Spike results: libghostty-vt is usable today

The spike (`spikes/ghostty-vt/` in commit `10ba05e`, about 500 lines) runs a command on a PTY with `portable-pty`
(already in the app's tree through Rune). It feeds the output to **libghostty-vt 1.0.2**, reads
the screen back as a grid, and encodes keys for the program with libghostty-vt's key encoder.
Results on this Mac (macOS 27.0.1, arm64):

| Scenario | Result |
| --- | --- |
| Colours and attributes | Bold, palette (resolved to RGB), truecolor, underline and inverse come back per cell, already resolved. Wide CJK and emoji cells are flagged as wide with a spacer tail. `\r` progress bars overwrite correctly. The OSC title is read. |
| Password prompt (`read -s`) | The typed password never appears on the screen or in the PTY output (`screen contains the password: false`). The PTY's termios reports `ECHO` off at the prompt and on again afterwards, which is a reliable "secret input" signal. libghostty-vt's own `cursor.password_input` flag stayed false: it is Ghostty-specific and must not be relied on. |
| `vim` | Uses the alternate screen; `~` lines are coloured. The encoder follows the terminal's modes: ArrowUp encodes as `ESC O A` (application cursor keys) inside vim. `:q!` exits 0 and the screen returns to primary. |
| Ctrl-C | Encodes to `0x03` and the program exits 1 with `^C` echoed by the tty. |
| Resize | `master.resize` + `terminal_resize` → the program gets `SIGWINCH` and sees 40x8. |
| `top -l 1` | Fine. Output beyond the screen goes to scrollback. |
| Throughput | `seq 1 300000` (2.3 MB) through PTY and VT in 0.64 s. Parser alone: 418 MB/s. A full 12-row grid read takes 65 µs. |
| Linking | A static library with no dylib dependencies beyond libSystem and libiconv. The spike binary is 2.2 MB. |

### How to get libghostty-vt into the build

* **Don't use the `libghostty-vt` crate (0.2.2).** It builds a pre-1.0 Ghostty commit from
  source and requires exactly Zig 0.15.2. Zig 0.15.2 cannot link anything on macOS 27 (every
  libSystem symbol is undefined), and Zig 0.17 is refused by that commit's build. Its bindings
  also use pre-1.0 names: nine functions (`*_setopt`, `terminal_mode_get/set`, and others) were
  renamed in 1.0, so they do not link against 1.0.2 either. It may become usable once it moves to
  1.0.
* **Prebuilt (works, no Zig).** Ghostty publishes
  `ghostty-vt-1.0.2.xcframework.zip` (16 MB, SHA-256
  `15477209…0bd6`) with a universal (arm64 + x86_64) `libghostty-vt.a` and the 1.0 headers. The
  spike links it and generates bindings with bindgen.
* **From source (works, needs Zig 0.17.1).** The release tarball builds with
  `zig build -Doptimize=ReleaseFast -Dcpu=baseline` in about 70 s cold, fetching its Zig deps or
  using the published `-deps` tarball offline. The spike links that build too.

Proposal: a small crate `app/crates/helm-vt`. It holds the unsafe FFI, since the app forbids
unsafe code, and exposes a safe API like the spike's `src/vt.rs`: `write`, `resize`, `frame()`
or dirty rows, `encode_key`, `paste`, `title`, `alternate_screen`. Its bindings are generated
once from the 1.0 headers and checked in, so the build needs no libclang. A mise task fetches the
pinned prebuilt zip, verifies its SHA-256 and unpacks it into the cache (see the `vt-source`
decision below). A source build with Zig 0.17.1 stays documented for anyone who wants to check the
binary, but no task needs Zig. The 1.0 C ABI is declared stable, so bumping is a new URL and hash.

## Design

### Where the PTY runs: in the app

::decision{#pty-host}
Where does the command's PTY live?

```yaml [props]
type: choose
settled: app
options:
  - key: app
    label: In the Helm app
    why: >-
      The app needs libghostty-vt anyway to draw the screen, and Rust has PTYs (portable-pty is
      already in the tree). helmd needs no change: the app writes the same `exit` and
      `output.log` into `resultDir` that the terminal wrapper writes today. A run survives the app
      quitting through a small PTY host process per run (see "The PTY host").
    recommended: true
  - key: helmd
    label: In helmd, streamed to the app
    why: >-
      Runs would survive an app restart and could show in other surfaces. But helmd may only use
      Node built-ins (node-pty is a native addon), so it needs a separate Rust PTY helper, plus
      new events for output and new methods for input and resize. The app still needs
      libghostty-vt. Roughly three times the work.
```
::

The PTY lives in the app. helmd keeps its current role: it records the run, owns `resultDir`,
watches it, and writes the note to the agent. With no app open there is nothing to run a
command in, as today, since only the app calls `command.run`. A run looks like this:

1. The user clicks **Run** on the card. The app calls `command.run` (unchanged) and gets back
   `run.cwd` and `run.resultDir`.
2. The app opens a PTY sized to the card. It spawns `<shell> <body>` in `run.cwd` with
   `TERM=xterm-256color`, writing the body file the same way `prepare_accepted` does today. The
   environment is the user's login-shell environment, not launchd's bare one: an app opened from
   the Dock has no mise or Homebrew PATH. The app resolves it once through `login_shell()` (as
   `client.rs` already does for `helm daemon start`) and caches it.
3. A reader thread hands output chunks to the UI thread through `AppHandle::update`. The UI
   thread feeds them to the terminal: `vt_write` runs at 400+ MB/s, so this is never the
   bottleneck. If output is shared, it also appends the raw bytes to `resultDir/output.log`.
4. When the child exits, the app writes `exit` atomically (`exit.tmp`, then a rename), exactly
   like the wrapper. helmd's watcher does the rest: `plainOutput`, the 40-line tail, and the
   `[helm]` note.

If the run cannot start (the PTY fails to open), the app calls `command.cancel` as it does today
when the terminal fails to open.

### The PTY host: runs outlive the app

The app does not own the PTY directly. Each run gets a small process of its own, the **PTY host**:
the app's own executable started as `helm-app --pty-host` (argv[0] `helm-pty-host`), in a process
group of its own, with the run (script, shell, cwd, `resultDir`, size, login environment) written
to its stdin as JSON. The host binds `resultDir/pty.sock` (or, when that path is over the 103
bytes a Unix socket may have, `/tmp/helm-<uid>/<hash>.sock`: `app/src/unix_socket.rs`), waits (up to 5 s) for the app that
launched it to attach, then spawns the command in the PTY and writes `pid`, `output.log` and
`exit` exactly as above. So a command survives the app quitting or relaunching, including
`mise run app:install` run from a card, which quits and replaces the very app it started from.

* **Attach protocol** (`app/src/host.rs`): frames of one kind byte, a big-endian u32 length and
  the payload. Host to app: `O` output, `H` typing hidden (1/0), `X` exit code. App to host: `I`
  input, `R` resize (cols, rows as u16), `S` Stop (the host runs the SIGINT/SIGTERM/SIGKILL
  ladder). On attach the host first sends what the command printed so far (the last 4 MB, held
  in memory, so an unshared run's screen never touches the disk).
* **Re-attach:** whenever `status` arrives, the app looks for open items whose run is inline,
  has no exit and is not lost, and has a `pty.sock` but no terminal in the app, and attaches to
  them. The card shows the screen so far and goes on live, with Stop and typing.
* **A run that ended while the app was away:** helmd's watcher reads `exit` as before, so the
  relaunched app shows the card finished (`Ran · exit 0`) and the agent has its note.
* **The installer:** Rune's `mac-app` finds running copies of the app by their command line
  (`ps`, the executable's path). The host's argv[0] is `helm-pty-host`, so it is not taken for
  the app and the installer neither waits for it nor quits it. It keeps running the old binary's
  inode after the bundle is replaced.
* With nothing attached the host still runs the command to its end and writes the result; it
  removes `pty.sock` and exits when the command ends. While the app runs it reaps its hosts;
  after that launchd does.

There is no quit guard any more: quitting the app leaves the command running.

### The card

* **Before the run:** the primary button is **Run** (inline). The secondary button **Open in
  terminal** keeps today's path exactly (the user's default terminal through NSWorkspace, such as
  Rex Launcher; never a hardcoded Terminal.app). **Decline** stays.
* **While running:** the card grows a terminal view, the full card width by about 12 rows. It
  grows to about 30 rows when the program switches to the alternate screen. The view takes
  keyboard focus at once, so a password prompt is ready to type into. The header shows
  `Running · zsh · ~/dir` and a **Stop** button (SIGINT, then SIGTERM after 2 s, then SIGKILL).
  When the PTY's termios has ECHO off, a lock badge reads "Typing is hidden". A running command
  cannot be moved to an external terminal, so "Open in terminal" is hidden at this point.
* **After it ends:** an exit badge (`exit 0` green, otherwise red, with the same hints as the
  note: 130 Ctrl-C, 143 stopped). The card collapses to its header (exit badge and a Show output toggle) and can be expanded
  and scrolled through its scrollback. The scrollback is held in memory only, until the app
  restarts.
* **Leaving the needs-you strip:** the strip is for active items only. Once helmd resolves the
  item, a finished run's row stays about 4 s (`LEAVE_AFTER`) so its exit badge is seen, then
  leaves on its own; there is no Dismiss button. While its output is expanded it stays; collapsing
  it starts the beat again. (An ended terminal never holds keyboard focus.)
* **Folding into the feed:** a run that ended (any exit, or lost) or was declined does not
  vanish: it becomes a compact feed row at the time it ended (`feed::Ran`), styled like the done
  talk rows: ▸, `$ <title>` over `→ exit 0` (green), `exit N` (red) or `declined`, then the
  agent and the time. The feed builds it from helmd data (the item's live state, its resolved
  record in `needs::History`, or the `helm-needs-you` entry's snapshot), so it survives a restart;
  it is hidden while the run is still in the strip. Expanded, it is the command card: the full
  command, the finished terminal with Show output and Details… while the app still holds the
  session; after a restart the exit status and the shared `outputTail`. This replaced helm-180's
  "Finished runs" list in the agent pane, which only lasted until restart.
* **Quitting the app with a run in progress** leaves the command running under its PTY host;
  the relaunched app re-attaches to it (see "The PTY host").

Rendering: Rune's `grid()` element is built for exactly this. It draws rows of narrow-cell text
with styled spans, wide cells pinned to their column, background fills, a caret, and caches each
row's shaping while the same `Rc<GridRow>` is handed back. Each frame rebuilds only the dirty
rows (`row_iterator_next_dirty`, then `render_state_clean`).

Input: the terminal view is `focusable(true)` with an `on_key` handler:

* `Key::Text` is written as UTF-8.
* Named keys (arrows, Enter, Tab, Escape, Backspace, Fn keys) and Ctrl/Alt combinations go
  through libghostty-vt's key encoder, which follows DECCKM, keypad and kitty-keyboard modes.
* Cmd-V goes through `ghostty_terminal_paste`, so bracketed paste is right.
* Cmd-C copies the selection.

Rune delivers key presses only, not releases. That is enough for legacy and xterm encodings;
full kitty-keyboard release events are out of scope.

### Output for the agent, and secrets

* **`shareOutput: false`** (asked by the agent, or switched off by the user on the card): the app
  writes no `output.log` at all, so the bytes never reach disk, and helmd sends only the exit
  status, as today.
* **Password prompts:** the program turns off echo, so the typed characters never appear in the
  PTY output, the screen or `output.log`. The spike verified this. The app never logs or stores
  keystrokes. Keys go straight to the PTY writer.
* **What the agent gets:** the same `[helm] The user ran your proposed command …` note as today:
  the exit status with its hint, and when output is shared, the last 40 lines, at most 3000
  characters (`COMMAND_TAIL_LINES`, `COMMAND_TAIL_CHARS`), with escape codes removed.
* **Cleaning:** with `output.log` as raw PTY bytes, helmd's existing `plainOutput` regexes clean
  it, as they do for `script` transcripts today. Later improvement (phase 2): the app also
  writes `output.txt`, the terminal's own plain-text rendering of scrollback plus screen through
  libghostty-vt's formatter API, and helmd prefers it when it exists. That is exact for cursor
  movement and full-screen programs, where regex stripping of raw bytes is lossy.

### Protocol

`command.run`, `resultDir`, `exit` and `output.log` are already runner-agnostic, so the inline
runner could ship without a protocol change. The MVP adds two small things anyway, so the notes
to the agent are accurate from the start:

* `CommandRunParams.inline?: boolean` → `CommandRun.inline?: boolean`, recorded by helmd. With
  it, the note to the agent can say "ran it in Helm", and `exitHint(129)` can read "Helm quit
  while it ran" instead of "the terminal window was closed". The app mirrors it with
  `#[serde(default)]`.
  `command.run` with `inline: true` is the only change in the method's params, and an old helmd
  ignores the unknown key, so it is compatible both ways. Run `mise run protocol:json-schema`
  and mirror the field in `app/src/protocol.rs`.
* `resultDir/pid`, written by the app right after the spawn, so helmd can mark a run `lost`
  when the app crashed and the process is gone (`process.kill(pid, 0)` fails with `ESRCH`).
  Today a run whose terminal crashed stays "running" until its directory disappears. The
  external-terminal wrapper can write the same file (`echo $$`), which fixes that for both
  runners.

::decision{#protocol}
Add the optional `inline` field (and the pid file) in the MVP, or ship with no protocol change
first?

```yaml [props]
type: choose
settled: with-mvp
options:
  - key: with-mvp
    label: In the MVP
    why: Small (one optional field, one note wording); agents get accurate notes from day one.
    recommended: true
  - key: later
    label: Later
    why: The MVP touches only `app/` plus the new crate.
```
::

### Scope and phases

The MVP is the full interactive terminal: the commands that most need a PTY (logins, 2FA,
password prompts) are exactly the ones a read-only stream would still send to the external
terminal.

::decision{#mvp}
What is the MVP?

```yaml [props]
type: choose
settled: full
options:
  - key: full
    label: Full interactive terminal in the card
    why: >-
      The spike shows the hard parts work (PTY, VT, key encoding, resize, alternate screen).
      Interactive commands (logins, 2FA, password prompts) are exactly the ones that need a PTY,
      and a read-only stream would still send them to the external terminal.
    recommended: true
  - key: stream
    label: Read-only output stream first
    why: >-
      Smaller first step (no key handling or focus), but every interactive command still opens
      a terminal, which is most of today's proposals.
```
::

1. **Phase 1, MVP:**
   * the `helm-vt` crate and the mise task that fetches the pinned prebuilt library
   * the inline run in the card: PTY, grid view, keys, resize, Stop, exit badge, the hidden-input
     badge
   * the `resultDir` contract (`exit`, `output.log`, `pid`) and the quit guard (since replaced by the PTY host)
   * `inline` in `command.run` and `CommandRun`; helmd's note wording; the `pid` liveness check
   * "Open in terminal" kept, unchanged
   * sample scenes for `app:snap` (running, password prompt, alternate screen, ended)
2. **Phase 2, polish:**
   * mouse selection and copy, scrollback scrolling, Cmd-V through bracketed paste
   * `output.txt` from the formatter, preferred by helmd
   * the app's other terminal launches run inline too (see "Other Run buttons" below)
   * a Settings switch "Run commands in: Helm / my terminal"
3. **Later, if wanted:** (done: runs survive app restarts through the app's PTY host), and plain user shells in the
   app.

### Files touched (phase 1)

| Path | Change |
| --- | --- |
| `app/crates/helm-vt/` (new) | Safe wrapper over libghostty-vt 1.0.2: checked-in bindings, `build.rs` that links the static library from the cache dir. The only crate with `unsafe`. |
| `mise.toml` | `app:vt` task: download the XCFramework zip, check SHA-256, unpack the macOS slice into `~/.cache/helm/ghostty-vt-1.0.2`; `app:build`/`app:check` depend on it. |
| `app/Cargo.toml` | Path dependency on `helm-vt`; `portable-pty` (already in the lockfile through Rune). |
| `app/src/pty.rs` (new) | A run: spawn, reader thread, writer, resize, Stop's signal ladder, the `resultDir` files, termios echo check. |
| `app/src/terminal_view.rs` (new) | The grid element from `helm-vt` frames, the dirty-row cache, the `on_key` mapping. |
| `app/src/command.rs` | The card's Run → inline, "Open in terminal" secondary, running and ended states. |
| `app/src/run.rs` | Reuse body-file preparation for the inline runner; the wrapper writes `pid`. |
| `app/src/host.rs` (later) | The PTY host process and its attach protocol (runs outlive the app). |
| `app/src/state.rs`, `app/src/main.rs` | Runs held in state; re-attach on `status`; `--pty-host` entry. |
| `app/src/protocol.rs`, `app/src/sample.rs` | Mirror `CommandRun.inline`; sample scenes. |
| `src/protocol/methods.ts`, `src/protocol/model.ts`, `docs/protocol.schema.json` | `inline?` on `CommandRunParams` and `CommandRun`. |
| `src/daemon/supervisor/commands.ts` | Record `inline`; note wording and `exitHint` for inline runs; `pid` liveness makes a run `lost`. |
| `docs/DESIGN.md` | "Proposed commands": the inline runner. |

### Test plan

* **`helm-vt` unit tests** (no PTY): feed fixed byte strings and assert the grid. Cover
  colours, wide cells, `\r` overwrite, the alternate screen and the title. Assert key encodings,
  including ArrowUp in normal and application-cursor mode, Ctrl-C and Enter.
* **`pty.rs` tests** (real PTY, no network):
  * `printf` plus an exit code writes `exit`, and `output.log` when shared.
  * `read -s` with typed input never puts the input in `output.log` or the screen.
  * With `shareOutput: false`, no `output.log` is written.
  * Stop ends `sleep` with 130 or 143.
  * Resize reaches the program as `SIGWINCH`.
* **helmd tests** (`test/daemon/`):
  * `inline` is recorded and changes the note wording.
  * A `pid` file naming a dead process marks the run `lost`.
  * An old-style run without `pid` behaves as today.
* **Protocol tests:** the JSON Schema and the Rust mirror are up to date (the existing
  `test/protocol/` checks).
* **`mise run app:snap`:** running, password prompt with the badge, vim on the alternate screen,
  ended with exit badge; check emoji and CJK.
* **Manual:** `gh auth login` (browser and code), `wrangler login`, `sudo -k; sudo true`, `vim`.

### Where libghostty-vt comes from

The build links Ghostty's prebuilt XCFramework, pinned by SHA-256 and cached by the `app:vt`
task. Nobody needs Zig.

::decision{#vt-source}
How does the build get libghostty-vt?

```yaml [props]
type: choose
settled: prebuilt
options:
  - key: prebuilt
    label: Ghostty's prebuilt XCFramework, SHA-256 pinned
    why: No Zig toolchain; one 16 MB download cached by mise; same bytes for everyone.
    recommended: true
  - key: source
    label: Build the release tarball with Zig 0.17.1
    why: No prebuilt binary to trust; costs Zig in mise and ~70 s on a cold cache.
```
::

### Other surfaces

* **The Helm app** is the only surface that runs proposed commands today: `command.run` is
  `cli`-only and only the app calls it. It gets the inline runner.
* **Dispatch in a terminal (Pi TUI) and the browser extension** do not render command cards
  with a Run button today, so nothing changes there. If they show the item, they point to the
  Helm app. Running inline elsewhere would need the helmd-hosted PTY (the "Later" phase).

### Other Run buttons

The app opens the terminal in two other places: Run on a shell block in a message
(`view/` → `state.run_command` → `run::open_in_terminal`), and a profile's subscription login
(`profiles.rs`, `pi auth login` through `run::open_script`). Neither is a proposal, so there is
no `resultDir` or agent note. Phase 2 reuses the same terminal view for them:

* A shell block opens an inline terminal under the block.
* A profile login runs in an inline terminal in the Profiles view. The existing wait for the
  credential finishes the step as it does now.

Both keep "Open in terminal".

## Risks

* **macOS only for now.** Fine for the app as it is. libghostty-vt also builds for Linux and
  Windows; portable-pty covers both.
* **`helm-vt` holds unsafe code.** It stays small, lives in its own crate, and every call follows
  the header's documented out-types. The spike's wrapper had no crashes across all scenarios, but
  it was not fuzzed.
* **Terminal-in-a-card UX:** focus stealing (the view takes focus only when Run is clicked), and
  Cmd shortcuts the app wants versus keys the program wants (the app keeps Cmd-*; everything else
  goes to the program).
* **Fonts:** the grid needs a monospace font with wide-glyph fallback. Rune's grid already pins
  wide cells; emoji fallback should be checked in `app:snap`.
