# Inline command runner

Status: design and spike (helm-68). Nothing here is built yet. The spike code is in
`spikes/ghostty-vt/`.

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

The spike (`spikes/ghostty-vt/`, about 500 lines) runs a command on a PTY with `portable-pty`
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
pinned prebuilt zip, verifies its SHA-256 and unpacks it into the cache. A source build with Zig
0.17.1 is the documented fallback. The 1.0 C ABI is declared stable, so bumping is a re-download.

## Design

### Where the PTY runs

::decision{#pty-host}
Where does the command's PTY live?

```yaml [props]
type: choose
options:
  - key: app
    label: In the Helm app
    why: >-
      The app needs libghostty-vt anyway to draw the screen, and Rust has PTYs (portable-pty is
      already in the tree). helmd needs no change: the app writes the same `exit` and
      `output.log` into `resultDir` that the terminal wrapper writes today. Cost: a running
      command dies if the app quits (ask before quitting; it reports exit 129).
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

With the app as the host, a run looks like this:

1. The user clicks **Run** on the card. The app calls `command.run` (unchanged) and gets back
   `run.cwd` and `run.resultDir`.
2. The app opens a PTY sized to the card. It spawns `<shell> <body>` in `run.cwd` with
   `TERM=xterm-256color` and the app's environment, the same way `prepare_accepted` writes the
   body today.
3. A reader thread hands output chunks to the UI thread through `AppHandle::update`. The UI
   thread feeds them to the terminal: `vt_write` runs at 400+ MB/s, so this is never the
   bottleneck. If output is shared, it also appends the raw bytes to `resultDir/output.log`.
4. When the child exits, the app writes `exit` atomically (`exit.tmp`, then a rename), exactly
   like the wrapper. helmd's watcher does the rest: `plainOutput`, the 40-line tail, and the
   `[helm]` note.

If the run cannot start (the PTY fails to open), the app calls `command.cancel` as it does today
when the terminal fails to open.

### The card

* **Before the run:** the primary button is **Run** (inline). The secondary button **Open in
  terminal** keeps today's path exactly (the user's default terminal through NSWorkspace, such as
  Rex Launcher; never a hardcoded Terminal.app). **Decline** stays.
* **While running:** the card grows a terminal view, the full card width by about 16 rows. It
  grows to about 30 rows when the program switches to the alternate screen. The view takes
  keyboard focus at once, so a password prompt is ready to type into. The header shows
  `Running · zsh · ~/dir` and a **Stop** button (SIGINT, then SIGTERM after 2 s, then SIGKILL).
  When the PTY's termios has ECHO off, a lock badge reads "Typing is hidden". A running command
  cannot be moved to an external terminal, so "Open in terminal" is hidden at this point.
* **After it ends:** an exit badge (`exit 0` green, otherwise red, with the same hints as the
  note: 130 Ctrl-C, 143 stopped). The terminal collapses to its last lines and can be expanded
  and scrolled through its scrollback. The scrollback is held in memory only and dropped when the
  item is dismissed.
* **Quitting the app with a run in progress** asks for confirmation. If the user quits anyway,
  the app sends SIGHUP and writes `exit` 129.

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
* **Cleaning:** with `output.log` as raw PTY bytes, helmd's existing `plainOutput` regexes clean
  it, as they do for `script` transcripts today. Optional improvement (phase 2): the app also
  writes `output.txt`, the terminal's own plain-text rendering of scrollback plus screen through
  libghostty-vt's formatter API, and helmd prefers it when it exists. That is exact for cursor
  movement and full-screen programs, where regex stripping of raw bytes is lossy.

### Protocol

The MVP needs **no protocol change**: `command.run`, `resultDir`, `exit` and `output.log` are
already runner-agnostic. Two optional additions make the notes accurate:

* `CommandRunParams.inline?: boolean` → `CommandRun.inline?: boolean`, recorded by helmd. With
  it, the note to the agent can say "ran it in Helm", and `exitHint(129)` can read "Helm quit
  while it ran" instead of "the terminal window was closed". The app mirrors it with
  `#[serde(default)]`.
* `resultDir/pid`, written by the app, so helmd can mark a run `lost` when the app crashed and
  the process is gone. Today a run whose terminal crashed stays "running" until its directory
  disappears; this fixes that for both runners.

::decision{#protocol}
Add the optional `inline` field (and the pid file) in the MVP, or ship with no protocol change
first?

```yaml [props]
type: choose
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

::decision{#mvp}
What is the MVP?

```yaml [props]
type: choose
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

1. **Phase 1, MVP (app only):**
   * the `helm-vt` crate and the mise fetch task
   * the inline run in the card: PTY, grid view, keys, resize, Stop, exit badge
   * the `resultDir` contract and the quit guard
   * "Open in terminal" kept
   * sample scenes for `app:snap` (running, password prompt, alternate screen, ended)
   * unit tests for the key mapping and the `exit`/`output.log` writing
2. **Phase 2, polish:**
   * mouse selection and copy, scrollback scrolling, bracketed paste
   * the hidden-input badge
   * `output.txt` from the formatter
   * `inline` and `pid` in the protocol, if not done in phase 1
   * a Settings switch "Run proposed commands in: Helm / Terminal"
3. **Later, if wanted:** a helmd-hosted PTY (survives app restarts, visible to Dispatch's TUI),
   and plain user shells in the app.

::decision{#vt-source}
How does the build get libghostty-vt?

```yaml [props]
type: choose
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
