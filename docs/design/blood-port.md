# Porting the Helm app from Rust to Blood

Status: every file of `app/` is ported (`sidecar/` stays), and on macOS the Blood app is the Helm.app that
`mise run app:install` and live reload install. `app/` stays as the way back (`mise run app:install-rust`) and as
Linux's app; it goes once the Blood app is checked by hand on a Mac (last section) and runs on Linux. Replaces the TypeScript window planned in
[effect-rune-port.md](effect-rune-port.md).

## Decisions

1. **The Blood app (`blood/`) replaces the Rust app (`app/`).** Both are clients of the same
   helmd, side by side, until the Blood one covers every pane; then `app/` goes.
2. **The TypeScript stays where it is**: helmd, the CLI and the Pi extension. A later move of
   those, mostly to Telos, is a separate piece of work. The socket protocol between the app and
   helmd is the seam for it, so nothing in `blood/` reaches around it.
3. **The protocol's Effect Schemas are its one source.** `mise run protocol:gen` writes the types
   for both apps from them.
4. **What Blood UI doesn't have is built here**, as small as it can be: selectable text, Markdown,
   popups, and a thin Mac layer through Blood's `objc` package for dropped files, menu bar items
   and pinches. When Blood grows one of these, ours goes.
5. **Bugs found in the Rust are fixed in the port**, not carried over.
6. **`sidecar/` stays Rust.** helmd starts it, not the app, and it is built on iroh, which gives it
   NAT traversal, relays and verified, resumable transfer; Blood 0.0.26 has plain QUIC but none of
   those. iroh's C interface (`iroh-c-ffi`) works from Blood, but leaves out `iroh-blobs` and the
   peer's key (our allowlist), and still compiles all of iroh. Look again when it covers those with
   prebuilt libraries, or when Blood gets NAT traversal.

## How it is built

`blood/AGENTS.md` has the rules for porting a module. In short: one Blood module for each Rust
one, with its tests beside it; `blood/app.blood` holds the whole state and what every event does
to it, without I/O; `desk.blood` carries out what that asks for; `view/` only draws.

## Keeping up with the Rust app

`blood/ported.json` records, for each Rust file that is fully ported, the commit content it was
ported from. `mise run blood:drift` lists the ones that changed since, and what is still to port.
Run it before every piece, and before deleting anything in `app/`.

## Pictures and layout checks

`app:snap`, `app:overflow` and `review:capture` use the Blood app only, on a Mac. They took from the Rust app: its scenes
with their sizes, one scene at a size in dark or light at two pixels a point once it settled, and the element tree for
`app/scripts/overflow.py`. The Blood app has the first two as flags and finds overflow itself (`--overflow`). Not carried
over: `--scale` (always two), and the `icon` scene, which `app:icon` still draws with the Rust app.

`review:capture` builds the base with the Blood version that commit names. It stops, saying why, when that one isn't
installed or is older than the installed `blood` accepts. For a base whose Blood app can't draw pictures it builds the
Rust app and says the two differ everywhere.

## Taking over Helm.app

The Blood app is installed under the Rust app's name, bundle id, icon and executable name (`helm-app`), so the Dock
entry stays and the installer finds the running app. Both are signed ad hoc, whose signature changes with every build:
macOS may ask again for a permission after an update, as it could with the Rust app. Neither registers `helm://` with macOS. It keeps its drafts, half-made annotations and acknowledged failures in the Rust app's files and
formats, both ways; its first start copies what the Rust app left to `~/.helm/run/rust-app-backup/<time>/`. Settings
are helmd's. Neither app remembers the window's size. `Helm Blood.app` and `blood:run`, to try a build, keep their own.

## What only a Mac can check

That the installer's quit, swap and relaunch work with the real app: the tests use stand-ins for `open` and quitting.

The Mac layer, notifications, VoiceOver, input methods and right-click (control-click too).
Also the window: its red button hides it, the Dock icon brings it back, and ⌘Q and the Dock's Quit
quit.
Linux builds the app and runs its tests and pictures, but nothing of AppKit.
