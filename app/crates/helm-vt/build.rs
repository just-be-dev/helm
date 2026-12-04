//! Links the prebuilt static libghostty-vt 1.0.2 (macOS universal slice of the official
//! XCFramework). `mise run app:vt` downloads it, checks its SHA-256 and unpacks it into
//! `$GHOSTTY_VT_DIR` (default `~/.cache/helm/ghostty-vt-1.0.2`). The Rust bindings are checked
//! in (`src/ffi.rs`), so building needs neither Zig nor bindgen.

use std::path::PathBuf;

fn main() {
    println!("cargo:rerun-if-env-changed=GHOSTTY_VT_DIR");
    let dir = std::env::var_os("GHOSTTY_VT_DIR")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("HOME").map(|h| PathBuf::from(h).join(".cache/helm/ghostty-vt-1.0.2")));
    let Some(dir) = dir else { panic!("helm-vt: set GHOSTTY_VT_DIR (run `mise run app:vt`)") };
    let lib = dir.join("libghostty-vt.a");
    if !lib.is_file() {
        panic!("helm-vt: {} is missing; run `mise run app:vt` to fetch libghostty-vt 1.0.2", lib.display());
    }
    println!("cargo:rerun-if-changed={}", lib.display());
    println!("cargo:rustc-link-search=native={}", dir.display());
    println!("cargo:rustc-link-lib=static=ghostty-vt");
}
