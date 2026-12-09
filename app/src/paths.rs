//! File path completion in the composer: when the word under the caret looks like a path
//! (`/…`, `~/…`, `./…`, `../…`), the popup lists the entries of its directory that start with the
//! typed leaf (case-insensitive), directories first. A bare `/word` at the very start of the
//! message is a slash command, not a path.
//!
//! Directories are read off the UI thread into a small cache: a miss starts a read and shows
//! nothing until it lands (then `wake` asks for a frame); a stale hit is shown and re-read.
//! Headless runs and tests read synchronously. An unreadable directory lists nothing.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

type Wake = Arc<dyn Fn() + Send + Sync>;

/// At most this many rows.
pub const LIMIT: usize = 50;
/// A cached listing older than this is re-read in the background (still shown meanwhile).
const FRESH: Duration = Duration::from_secs(3);

/// One directory entry.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Entry {
    pub name: String,
    pub dir: bool,
}

/// The path being typed: the word before the caret (back to whitespace), as a byte range of the text.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Token<'a> {
    pub start: usize,
    pub text: &'a str,
}

impl Token<'_> {
    /// What is typed up to and including the last `/` (the directory), and the leaf after it.
    pub fn split(&self) -> (&str, &str) {
        let cut = self.text.rfind('/').map_or(0, |i| i + 1);
        (&self.text[..cut], &self.text[cut..])
    }
}

/// The path token under the caret (a byte offset), if the word there looks like a path.
pub fn token(text: &str, caret: usize) -> Option<Token<'_>> {
    let before = text.get(..caret)?;
    let start = before.rfind(char::is_whitespace).map_or(0, |i| i + before[i..].chars().next().map_or(1, char::len_utf8));
    let word = &before[start..];
    let pathy = word.starts_with('/') || word.starts_with("~/") || word.starts_with("./") || word.starts_with("../");
    if !pathy {
        return None;
    }
    // `/word` opening the message is a slash command; a second `/` makes it a path again.
    if start == 0 && word.starts_with('/') && !word[1..].contains('/') {
        return None;
    }
    Some(Token { start, text: word })
}

/// The directory to list for `typed` (the part up to the last `/`): `~` is the home directory,
/// `./` and `../` are relative to `base`.
pub fn resolve(typed: &str, home: Option<&Path>, base: Option<&Path>) -> Option<PathBuf> {
    if let Some(rest) = typed.strip_prefix("~/") {
        return Some(home?.join(rest));
    }
    if typed.starts_with('/') {
        return Some(PathBuf::from(typed));
    }
    Some(base?.join(typed))
}

/// Reads `dir`, sorted (directories first, then by name, case-insensitive). Unreadable: empty.
pub fn read(dir: &Path) -> Vec<Entry> {
    let Ok(rd) = std::fs::read_dir(dir) else { return Vec::new() };
    let mut out: Vec<Entry> = rd
        .filter_map(Result::ok)
        .filter_map(|e| {
            let name = e.file_name().into_string().ok()?;
            // Follows symlinks, so a link to a folder completes like one.
            let dir = std::fs::metadata(e.path()).map(|m| m.is_dir()).unwrap_or(false);
            Some(Entry { name, dir })
        })
        .collect();
    out.sort_by(|a, b| b.dir.cmp(&a.dir).then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase())).then_with(|| a.name.cmp(&b.name)));
    out
}

/// The entries matching `leaf`: a case-insensitive prefix; dotfiles only when `leaf` starts with
/// `.`; at most `LIMIT`. Keeps `entries`' order.
pub fn filter(entries: &[Entry], leaf: &str) -> Vec<Entry> {
    let low = leaf.to_lowercase();
    let dots = leaf.starts_with('.');
    entries
        .iter()
        .filter(|e| (dots || !e.name.starts_with('.')) && e.name.to_lowercase().starts_with(&low) && (e.dir || e.name != leaf))
        .take(LIMIT)
        .cloned()
        .collect()
}

/// What accepting `entry` for `tok` does: the byte range of the leaf to replace and its text
/// (`name/` for a directory, which keeps the popup open on its children).
pub fn completion(tok: &Token, entry: &Entry) -> (std::ops::Range<usize>, String) {
    let (dir, _) = tok.split();
    let from = tok.start + dir.len();
    let to = tok.start + tok.text.len();
    (from..to, if entry.dir { format!("{}/", entry.name) } else { entry.name.clone() })
}

// ------------------------------------------------------------------ cache

#[derive(Default)]
struct Cache {
    dirs: HashMap<PathBuf, Slot>,
    live: bool,
}

struct Slot {
    entries: Option<Vec<Entry>>,
    read_at: Instant,
    reading: bool,
}

fn cache() -> &'static Mutex<Cache> {
    static C: OnceLock<Mutex<Cache>> = OnceLock::new();
    C.get_or_init(Default::default)
}

static WAKE: OnceLock<Wake> = OnceLock::new();

/// Turns on background reads (a live app); `wake` asks for a frame when a listing arrives.
pub fn set_wake(wake: Wake) {
    let _ = WAKE.set(wake);
    cache().lock().unwrap().live = true;
}

/// The listing of `dir`: cached, else read (in the background when live, `None` until it lands).
pub fn list(dir: &Path) -> Option<Vec<Entry>> {
    let mut c = cache().lock().unwrap();
    if !c.live {
        drop(c);
        return Some(read(dir));
    }
    if c.dirs.len() > 64 {
        c.dirs.retain(|_, s| s.read_at.elapsed() < FRESH * 10);
    }
    let slot = c.dirs.entry(dir.to_path_buf()).or_insert_with(|| Slot { entries: None, read_at: Instant::now(), reading: false });
    let stale = slot.entries.is_none() || slot.read_at.elapsed() > FRESH;
    if stale && !slot.reading {
        slot.reading = true;
        let dir = dir.to_path_buf();
        std::thread::spawn(move || {
            let entries = read(&dir);
            if let Some(s) = cache().lock().unwrap().dirs.get_mut(&dir) {
                s.entries = Some(entries);
                s.read_at = Instant::now();
                s.reading = false;
            }
            if let Some(w) = WAKE.get() {
                w();
            }
        });
    }
    slot.entries.clone()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tok(text: &str) -> Option<&str> {
        token(text, text.len()).map(|t| t.text)
    }

    #[test]
    fn detects_path_tokens() {
        assert_eq!(tok("/agent"), None, "a slash command at the start");
        assert_eq!(tok("/Users/just-be/"), Some("/Users/just-be/"));
        assert_eq!(tok("match /Users/just-be/Do"), Some("/Users/just-be/Do"));
        assert_eq!(tok("see /tmp"), Some("/tmp"), "a slash after whitespace mid-message");
        assert_eq!(tok("~/Co"), Some("~/Co"));
        assert_eq!(tok("in ./src/ma"), Some("./src/ma"));
        assert_eq!(tok("../x"), Some("../x"));
        assert_eq!(tok("and/or"), None);
        assert_eq!(tok("~foo"), None);
        assert_eq!(tok("hello"), None);
        assert_eq!(tok("path /tmp/x then"), None, "caret after a finished word");
        let t = token("@cad match /Users/just-be/Do", 28).unwrap();
        assert_eq!(t.split(), ("/Users/just-be/", "Do"));
        assert_eq!(t.start, 11);
    }

    #[test]
    fn resolves_home_and_relative() {
        let home = Path::new("/h");
        assert_eq!(resolve("~/a/", Some(home), None), Some(PathBuf::from("/h/a/")));
        assert_eq!(resolve("/x/", None, None), Some(PathBuf::from("/x/")));
        assert_eq!(resolve("./s/", None, Some(Path::new("/p"))), Some(PathBuf::from("/p/./s/")));
        assert_eq!(resolve("./s/", None, None), None);
    }

    fn temp() -> PathBuf {
        let d = std::env::temp_dir().join(format!("helm-paths-{}-{:?}", std::process::id(), std::thread::current().id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        for f in ["Documents", "downloads", "Desktop", ".config"] {
            std::fs::create_dir(d.join(f)).unwrap();
        }
        for f in ["doc.txt", ".hidden", "Zeta.md"] {
            std::fs::write(d.join(f), "").unwrap();
        }
        std::fs::write(d.join("Documents/a.md"), "").unwrap();
        d
    }

    #[test]
    fn filters_and_orders() {
        let d = temp();
        let all = read(&d);
        let names = |v: Vec<Entry>| v.into_iter().map(|e| e.name).collect::<Vec<_>>();
        assert_eq!(names(filter(&all, "do")), ["Documents", "downloads", "doc.txt"]);
        assert_eq!(names(filter(&all, "")), ["Desktop", "Documents", "downloads", "doc.txt", "Zeta.md"]);
        assert_eq!(names(filter(&all, ".")), [".config", ".hidden"]);
        assert!(read(&d.join("missing")).is_empty());
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn accepting_a_directory_chains() {
        let d = temp();
        let base = d.to_string_lossy().into_owned();
        let mut text = format!("see {base}/Docu");
        let t = token(&text, text.len()).unwrap();
        let (dir, leaf) = t.split();
        let hits = filter(&read(&resolve(dir, None, None).unwrap()), leaf);
        let (range, insert) = completion(&t, &hits[0]);
        text.replace_range(range, &insert);
        assert_eq!(text, format!("see {base}/Documents/"));
        let t = token(&text, text.len()).unwrap();
        let (dir, leaf) = t.split();
        let hits = filter(&read(&resolve(dir, None, None).unwrap()), leaf);
        assert_eq!(hits, [Entry { name: "a.md".into(), dir: false }]);
        let (range, insert) = completion(&t, &hits[0]);
        text.replace_range(range, &insert);
        assert_eq!(text, format!("see {base}/Documents/a.md"));
        let _ = std::fs::remove_dir_all(&d);
    }
}
