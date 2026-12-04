use std::env;
use std::path::PathBuf;

fn main() {
    let dir = env::var("GHOSTTY_VT_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|_| PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("vendor/ghostty-vt-1.0.2-macos"));
    println!("cargo:rerun-if-env-changed=GHOSTTY_VT_DIR");
    println!("cargo:rustc-link-search=native={}", dir.display());
    println!("cargo:rustc-link-lib=static=ghostty-vt");
    let headers = dir.join("Headers");
    let bindings = bindgen::Builder::default()
        .header(headers.join("ghostty/vt.h").display().to_string())
        .clang_arg(format!("-I{}", headers.display()))
        .allowlist_function("ghostty_.*")
        .allowlist_type("Ghostty.*")
        .allowlist_var("GHOSTTY_.*")
        .prepend_enum_name(false)
        .generate()
        .expect("bindgen");
    bindings.write_to_file(PathBuf::from(env::var("OUT_DIR").unwrap()).join("vt.rs")).unwrap();
}
