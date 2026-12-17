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
    // The commit the app is built from, for the ribbon's "helmd abc1234 · app def5678" line.
    let git = |args: &[&str]| {
        let out = std::process::Command::new("git").args(args).output().ok().filter(|o| o.status.success())?;
        Some(String::from_utf8_lossy(&out.stdout).trim().to_string())
    };
    for r in ["HEAD"].into_iter().map(String::from).chain(git(&["symbolic-ref", "-q", "HEAD"])) {
        if let Some(path) = git(&["rev-parse", "--git-path", &r]) {
            println!("cargo:rerun-if-changed={path}");
        }
    }
    let commit = git(&["rev-parse", "--short=7", "HEAD"]).filter(|c| !c.is_empty()).unwrap_or_else(|| env!("CARGO_PKG_VERSION").to_string());
    println!("cargo:rustc-env=HELM_APP_COMMIT={commit}");
}
