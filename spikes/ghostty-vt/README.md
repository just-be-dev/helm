# Spike: PTY + libghostty-vt (helm-68)

Throwaway code. It is not part of the app and is not built by any mise task. See
`docs/design/inline-command-runner.md` for the design it informs.

It runs a command on a PTY (`portable-pty`), feeds the output to libghostty-vt 1.0.2 and reads
the screen back as a grid (text, resolved colours, bold/italic/inverse/underline, wide cells,
cursor, alternate screen, title). It also sends keys through libghostty-vt's key encoder.
`src/vt.rs` is a small safe wrapper over the C API, shaped like the `helm-vt` crate the design
proposes. The app itself forbids unsafe code.

## Build

It links the prebuilt macOS static library from Ghostty's release, so it needs no Zig:

```sh
cd spikes/ghostty-vt
# fetch + verify (sha256 15477209ce86ad1c944f217e925c84acf796ecc51aba7a935aaa1a7769890bd6)
curl -LO https://release.files.ghostty.org/libghostty-vt/1.0.2/ghostty-vt-1.0.2.xcframework.zip
shasum -a 256 ghostty-vt-1.0.2.xcframework.zip
unzip -q ghostty-vt-1.0.2.xcframework.zip
mkdir -p vendor && cp -R ghostty-vt.xcframework/macos-arm64_x86_64 vendor/ghostty-vt-1.0.2-macos
mise exec -- sh -c 'CARGO_TARGET_DIR=$PWD/target cargo run --release -- password'
```

`GHOSTTY_VT_DIR=<dir with libghostty-vt.a and Headers/>` links a different build instead, such
as one built from the source tarball with Zig 0.17.1:
`zig build -Doptimize=ReleaseFast -Dcpu=baseline --prefix out`.

Bindings are generated with bindgen, which needs libclang from Xcode.

## Scenarios

`colors`, `password`, `vim`, `top`, `ctrlc`, `resize`, `bench`.
