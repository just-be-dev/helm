//! Who gets the annotations: the Helm captain, created first when there is none.
//!
//! The Helm captain is an active captain whose id or alias is `helm`, else one whose project
//! directory is a Helm checkout (a git remote on github.com/just-be-dev/helm). A user without one
//! gets one through `captain.create`, named "Helm", in their local Helm checkout when the app can
//! find it ([`local_checkout`]); otherwise it has no project directory and clones Helm itself.

use std::path::{Path, PathBuf};

use serde_json::{Value, json};

use crate::protocol::Captain;

/// Where Helm's source lives.
pub const UPSTREAM: &str = "https://github.com/just-be-dev/helm";

/// The id or alias that names the Helm captain.
pub const HANDLE: &str = "helm";

/// The created captain's name.
pub const NAME: &str = "Helm";

/// The created captain's purpose: what it owns and how it handles changes to Helm.
pub fn purpose() -> String {
    format!(
        "Owns this user's copy of Helm, the app and daemon that run their captains. Source: {UPSTREAM}. \
         If there is no local checkout, clone it (e.g. to ~/Code/helm) and work there. Make changes locally \
         on the user's own copy and build/install it from there. The user sends annotations of Helm's UI \
         (notes pinned to screenshots of the app) for you to act on. When a task that changed Helm is \
         finished, offer the user to open a pull request upstream against just-be-dev/helm with the change: \
         ask first, and never push or open pull requests without their approval."
    )
}

/// The `captain.create` params of the Helm captain, named [`free_name`].
pub fn create_params(name: &str, project_dir: Option<&str>) -> Value {
    let mut params = json!({ "name": name, "purpose": purpose() });
    if let Some(dir) = project_dir {
        params["projectDir"] = Value::from(dir);
    }
    params
}

/// The Helm captain among `captains`: by id or alias first, then by its project directory, then
/// one named Helm. Archived captains do not count. `is_checkout` says whether a directory is a
/// Helm checkout.
pub fn find(captains: &[Captain], is_checkout: impl Fn(&str) -> bool) -> Option<&Captain> {
    let active = || captains.iter().filter(|c| c.state != "archived");
    let handle = |c: &&Captain| c.id.eq_ignore_ascii_case(HANDLE) || c.alias.as_deref().is_some_and(|a| a.eq_ignore_ascii_case(HANDLE));
    active()
        .find(handle)
        .or_else(|| active().find(|c| c.project_dir.as_deref().is_some_and(&is_checkout)))
        .or_else(|| active().find(|c| c.name.eq_ignore_ascii_case(NAME)))
}

/// A name for a new Helm captain that no captain (archived ones too) has as its name, alias or
/// id, since helmd refuses those (`Conflict`): "Helm", else "Helm 2", "Helm 3", …
pub fn free_name(captains: &[Captain]) -> String {
    let taken = |n: &str| {
        let slug = n.replace(' ', "-");
        captains
            .iter()
            .flat_map(|c| [Some(c.id.as_str()), Some(c.name.as_str()), c.alias.as_deref()])
            .flatten()
            .any(|h| h.eq_ignore_ascii_case(n) || h.eq_ignore_ascii_case(&slug))
    };
    (1..).map(|i| if i == 1 { NAME.to_string() } else { format!("{NAME} {i}") }).find(|n| !taken(n)).unwrap_or_default()
}

/// A git config names Helm's upstream as a remote (https or ssh, with or without `.git`).
pub fn is_helm_remote(git_config: &str) -> bool {
    git_config.lines().filter_map(|l| l.trim().strip_prefix("url")).filter_map(|l| l.trim_start().strip_prefix('=')).any(|url| {
        let url = url.trim().trim_end_matches('/').trim_end_matches(".git").to_ascii_lowercase();
        url.ends_with("github.com/just-be-dev/helm") || url.ends_with("github.com:just-be-dev/helm")
    })
}

/// `dir` is a git checkout (or worktree) of Helm.
pub fn is_checkout(dir: &str) -> bool {
    git_config(&expand(dir)).is_some_and(|c| is_helm_remote(&c))
}

/// The user's local Helm checkout: the one this app was built from, else ~/Code/helm. A Helm
/// worktree (`~/.helm/worktrees/…`, a crew thread's) is not the user's copy.
pub fn local_checkout(is_checkout: impl Fn(&str) -> bool) -> Option<String> {
    let built = Path::new(env!("CARGO_MANIFEST_DIR")).parent().map(|p| p.to_string_lossy().into_owned());
    let home = std::env::var("HOME").ok().map(|h| format!("{h}/Code/helm"));
    [built, home].into_iter().flatten().filter(|d| !d.contains("/.helm/worktrees/")).find(|d| is_checkout(d))
}

/// The text of `dir`'s git config; a worktree's `.git` file leads to its main repository's.
fn git_config(dir: &Path) -> Option<String> {
    let dot = dir.join(".git");
    let gitdir = if dot.is_file() {
        let line = std::fs::read_to_string(&dot).ok()?;
        let target = PathBuf::from(line.trim().strip_prefix("gitdir:")?.trim());
        let target = if target.is_absolute() { target } else { dir.join(target) };
        match std::fs::read_to_string(target.join("commondir")) {
            Ok(common) => target.join(common.trim()),
            Err(_) => target,
        }
    } else {
        dot
    };
    std::fs::read_to_string(gitdir.join("config")).ok()
}

fn expand(dir: &str) -> PathBuf {
    match (dir.strip_prefix("~/"), std::env::var("HOME")) {
        (Some(rest), Ok(home)) => Path::new(&home).join(rest),
        _ => PathBuf::from(dir),
    }
}
