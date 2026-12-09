//! Commit hashes in agent text as links to GitHub's commit view.
//!
//! An agent's project may have a GitHub remote (`origin`, else the first github.com remote).
//! Then a bare commit-like token in its prose (7–40 lowercase hex, at least one digit and one
//! letter) becomes a link to `https://github.com/owner/repo/commit/<sha>`, but only once git
//! says the sha is a commit of that repository *and* a remote-tracking branch contains it:
//! unpushed commits (GitHub would show a 404) and random hex stay plain text. Tokens inside
//! code spans, code blocks and existing links are left alone.
//!
//! The git calls never run on the UI thread: a miss is queued on a background thread, the
//! token stays plain until the answer arrives, and the [`set_wake`] callback asks for a frame.
//! Answers are cached for the app's lifetime (per project directory, and per sha within it).

use std::collections::HashMap;
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex, OnceLock};

type Wake = Arc<dyn Fn() + Send + Sync>;

#[derive(Default)]
struct Repo {
    /// `None` while being looked up; `Some(None)` when the project has no GitHub remote.
    base: Option<Option<String>>,
    /// Per sha: `None` while being checked, `Some(linkable)` after.
    shas: HashMap<String, Option<bool>>,
}

#[derive(Default)]
struct Cache {
    repos: HashMap<String, Repo>,
    /// Headless runs (snaps, tests) never spawn git; only seeded answers count.
    live: bool,
}

fn cache() -> &'static Mutex<Cache> {
    static C: OnceLock<Mutex<Cache>> = OnceLock::new();
    C.get_or_init(Default::default)
}

static WAKE: OnceLock<Wake> = OnceLock::new();

/// Turns on the git lookups (a connected app); `wake` asks for a frame when an answer arrives.
pub fn set_wake(wake: Wake) {
    let _ = WAKE.set(wake);
    cache().lock().unwrap().live = true;
}

/// Seeds the cache (sample scenes): `dir`'s GitHub base and its linkable shas.
pub fn seed(dir: &str, base: Option<&str>, pushed: &[&str]) {
    let mut c = cache().lock().unwrap();
    let r = c.repos.entry(dir.to_string()).or_default();
    r.base = Some(base.map(str::to_string));
    for sha in pushed {
        r.shas.insert(sha.to_string(), Some(true));
    }
}

/// The GitHub web base (`https://github.com/owner/repo`) of a remote URL in the ssh
/// (`git@github.com:owner/repo.git`, `ssh://git@github.com/owner/repo`) or https form.
pub fn github_base(remote: &str) -> Option<String> {
    let r = remote.trim();
    let path = if let Some(p) = r.strip_prefix("git@github.com:") {
        p
    } else {
        let rest = r.split_once("://")?.1;
        let rest = rest.rsplit_once('@').map_or(rest, |(_, h)| h);
        let (host, p) = rest.split_once('/')?;
        if !host.eq_ignore_ascii_case("github.com") && !host.eq_ignore_ascii_case("www.github.com") {
            return None;
        }
        p
    };
    let path = path.trim_end_matches('/');
    let path = path.strip_suffix(".git").unwrap_or(path);
    let (owner, repo) = path.split_once('/')?;
    let ok = |s: &str| !s.is_empty() && s.chars().all(|c| c.is_ascii_alphanumeric() || "-_.".contains(c));
    (ok(owner) && ok(repo)).then(|| format!("https://github.com/{owner}/{repo}"))
}

/// Whether `w` looks like a commit hash: 7–40 lowercase hex with a digit and a letter.
pub fn is_commit_like(w: &str) -> bool {
    (7..=40).contains(&w.len())
        && w.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
        && w.bytes().any(|b| b.is_ascii_digit())
        && w.bytes().any(|b| b.is_ascii_alphabetic())
}

/// The commit-like tokens of `md` outside code and links, as byte ranges.
pub fn tokens(md: &str) -> Vec<std::ops::Range<usize>> {
    let mut out = Vec::new();
    let mut fence: Option<&str> = None;
    let mut off = 0;
    for line in md.split_inclusive('\n') {
        let start = off;
        off += line.len();
        let t = line.trim_start();
        if let Some(f) = fence {
            if t.starts_with(f) {
                fence = None;
            }
            continue;
        }
        if t.starts_with("```") || t.starts_with("~~~") {
            fence = Some(&t[..3]);
            continue;
        }
        if line.starts_with("    ") || line.starts_with('\t') {
            continue; // indented code block
        }
        scan_line(line, start, &mut out);
    }
    out
}

fn scan_line(line: &str, base: usize, out: &mut Vec<std::ops::Range<usize>>) {
    let b = line.as_bytes();
    let mut i = 0;
    let word = |c: u8| c.is_ascii_alphanumeric() || c == b'_';
    while i < b.len() {
        match b[i] {
            b'`' => {
                // A code span: skip to the matching run of backticks (or the line's end).
                let n = b[i..].iter().take_while(|&&c| c == b'`').count();
                let tick = "`".repeat(n);
                i = line[i + n..].find(&tick).map_or(b.len(), |e| i + n + e + n);
            }
            b']' if b.get(i + 1) == Some(&b'(') => {
                i = line[i..].find(')').map_or(b.len(), |e| i + e + 1); // a link destination
            }
            b'<' => {
                i = line[i..].find('>').map_or(i + 1, |e| i + e + 1); // autolink or HTML
            }
            c if word(c) => {
                let s = i;
                while i < b.len() && (word(b[i]) || b[i] == b'/' || b[i] == b':' || b[i] == b'-') {
                    i += 1;
                }
                // A word joined to a path, URL or name (`a/1e40ed4`, `x-1e40ed4`) is not a hash.
                let before = s.checked_sub(1).map(|p| b[p]);
                let plain = !matches!(before, Some(b'/' | b'#' | b'-' | b'.' | b'@' | b'['));
                if plain && is_commit_like(&line[s..i]) {
                    out.push(base + s..base + i);
                }
            }
            _ => i += 1,
        }
    }
}

/// `md` with its commit tokens as links into `base` (`https://github.com/owner/repo`), for the
/// tokens `linkable` accepts.
pub fn link_with(md: &str, base: &str, mut linkable: impl FnMut(&str) -> bool) -> String {
    let mut out = String::with_capacity(md.len());
    let mut last = 0;
    for r in tokens(md) {
        let sha = &md[r.clone()];
        if !linkable(sha) {
            continue;
        }
        out.push_str(&md[last..r.start]);
        out.push_str(&format!("[{sha}]({base}/commit/{sha})"));
        last = r.end;
    }
    out.push_str(&md[last..]);
    out
}

/// `md` with the commit hashes of the project at `dir` linked (see the module docs). Never
/// blocks: what is not known yet stays plain and is looked up in the background.
pub fn link(md: &str, dir: Option<&str>) -> String {
    let Some(dir) = dir.filter(|d| !d.is_empty()) else { return md.to_string() };
    let toks = tokens(md);
    if toks.is_empty() {
        return md.to_string();
    }
    let mut c = cache().lock().unwrap();
    let live = c.live;
    let repo = c.repos.entry(dir.to_string()).or_default();
    let mut todo = Vec::new();
    let Some(Some(base)) = repo.base.clone() else {
        if repo.base.is_none() && live && !repo.shas.contains_key("") {
            repo.shas.insert(String::new(), None); // marks the base lookup as started
            for r in &toks {
                repo.shas.entry(md[r.clone()].to_string()).or_insert(None);
                todo.push(md[r.clone()].to_string());
            }
            drop(c);
            spawn(dir.to_string(), true, todo);
        }
        return md.to_string();
    };
    for r in &toks {
        let sha = &md[r.clone()];
        if !repo.shas.contains_key(sha) {
            repo.shas.insert(sha.to_string(), None);
            todo.push(sha.to_string());
        }
    }
    let shas = repo.shas.clone();
    drop(c);
    if live && !todo.is_empty() {
        spawn(dir.to_string(), false, todo);
    }
    link_with(md, &base, |s| shas.get(s) == Some(&Some(true)))
}

fn spawn(dir: String, with_base: bool, shas: Vec<String>) {
    std::thread::spawn(move || {
        let base = with_base.then(|| remote_base(&dir));
        let has_base = base.as_ref().is_none_or(Option::is_some);
        let checked: Vec<(String, bool)> = shas
            .into_iter()
            .map(|s| {
                let ok = has_base && pushed(&dir, &s);
                (s, ok)
            })
            .collect();
        {
            let mut c = cache().lock().unwrap();
            let r = c.repos.entry(dir).or_default();
            if let Some(b) = base {
                r.base = Some(b);
            }
            for (s, ok) in checked {
                r.shas.insert(s, Some(ok));
            }
        }
        if let Some(w) = WAKE.get() {
            w();
        }
    });
}

fn git(dir: &str, args: &[&str]) -> Option<String> {
    let o = Command::new("git").arg("-C").arg(dir).args(args).stdin(Stdio::null()).stderr(Stdio::null()).output().ok()?;
    o.status.success().then(|| String::from_utf8_lossy(&o.stdout).into_owned())
}

fn remote_base(dir: &str) -> Option<String> {
    if let Some(b) = git(dir, &["remote", "get-url", "origin"]).as_deref().and_then(github_base) {
        return Some(b);
    }
    let names = git(dir, &["remote"])?;
    names.lines().find_map(|n| git(dir, &["remote", "get-url", n.trim()]).as_deref().and_then(github_base))
}

/// The sha is a commit here and some remote-tracking branch contains it.
fn pushed(dir: &str, sha: &str) -> bool {
    git(dir, &["cat-file", "-e", &format!("{sha}^{{commit}}")]).is_some()
        && git(dir, &["branch", "-r", "--contains", sha]).is_some_and(|o| !o.trim().is_empty())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn remote_urls() {
        let want = Some("https://github.com/just-be/helm".to_string());
        assert_eq!(github_base("git@github.com:just-be/helm.git"), want);
        assert_eq!(github_base("git@github.com:just-be/helm"), want);
        assert_eq!(github_base("https://github.com/just-be/helm.git"), want);
        assert_eq!(github_base("https://github.com/just-be/helm/"), want);
        assert_eq!(github_base("ssh://git@github.com/just-be/helm.git"), want);
        assert_eq!(github_base("https://user:tok@github.com/just-be/helm"), want);
        assert_eq!(github_base("git@gitlab.com:just-be/helm.git"), None);
        assert_eq!(github_base("https://example.com/just-be/helm"), None);
        assert_eq!(github_base("/local/path"), None);
    }

    #[test]
    fn commit_like_words() {
        for w in ["1e40ed4", "5cddd76", "0123456789abcdef0123456789abcdef01234567"] {
            assert!(is_commit_like(w), "{w}");
        }
        for w in ["deadbeef", "1234567", "1e40ed", "1E40ED4", "facade1g", &"a1".repeat(21)] {
            assert!(!is_commit_like(w), "{w}");
        }
        let md = "merged 1e40ed4. `5cddd76` and [x](https://x/abc1234) a/bcd1234 x-cde1234\n```\nfff1234\n```\n(9a8b7c6)";
        let found: Vec<&str> = tokens(md).into_iter().map(|r| &md[r]).collect();
        assert_eq!(found, ["1e40ed4", "9a8b7c6"]);
    }

    #[test]
    fn links_a_recent_work_recap() {
        let md = "Shipped the classifier login (merged 1e40ed4). Fixed the app's overflow (merged 5cddd76); 7abc123 is local.";
        let out = link_with(md, "https://github.com/o/r", |s| s != "7abc123");
        assert_eq!(
            out,
            "Shipped the classifier login (merged [1e40ed4](https://github.com/o/r/commit/1e40ed4)). Fixed the app's overflow (merged [5cddd76](https://github.com/o/r/commit/5cddd76)); 7abc123 is local."
        );
        // Through the cache: seeded answers only (no git in tests).
        seed("/tmp/helm-commits-test", Some("https://github.com/o/r"), &["1e40ed4"]);
        let out = link(md, Some("/tmp/helm-commits-test"));
        assert!(out.contains("[1e40ed4](https://github.com/o/r/commit/1e40ed4)") && !out.contains("[5cddd76]"), "{out}");
        assert_eq!(link(md, None), md);
    }
}
