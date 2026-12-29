# Porting the Helm app from Rust to Blood

Status: under way. Replaces the TypeScript window planned in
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

## What only a Mac can check

The Mac layer, notifications, VoiceOver, input methods and right-click (control-click too).
Linux builds the app and runs its tests and pictures, but nothing of AppKit.
