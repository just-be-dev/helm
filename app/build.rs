// Every checkout of Helm (the main one and each crew worktree) builds the app into one shared
// Cargo target directory (`CARGO_TARGET_DIR`, set in mise.toml), so Rune and the other
// dependencies are compiled once. Cargo names a path package's artifacts relative to its
// workspace root and checks freshness by mtime, so a worktree whose sources are older than the
// shared binary would be handed another worktree's build. mise sets `HELM_APP_CHECKOUT` to the
// checkout's root; when it changes, this script reruns and helm-app is recompiled (the
// dependencies are not).
fn main() {
    println!("cargo:rerun-if-changed=build.rs");
    println!("cargo:rerun-if-env-changed=HELM_APP_CHECKOUT");
}
