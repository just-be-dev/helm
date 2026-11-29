//! Live reload of the app itself (docs/guide.md "Live reload").
//!
//! A watcher thread looks at the app's own executable every few seconds. Once it changed (live
//! reload in helmd, or `mise run app:install`, replaced the installed app), the app relaunches
//! itself as soon as nothing would be lost: no message being sent, no open dialog, no unsaved
//! Settings fields, and no draft being typed (a draft untouched for a minute is kept: it is saved
//! with the view and restored by the new process). The old process starts the new one (`open -n`
//! for an app bundle), then exits.
//!
//! On by default when the app runs from an app bundle (`….app/Contents/MacOS/`); `HELM_APP_RELOAD=1`
//! turns it on elsewhere (a `cargo run` binary), `HELM_APP_RELOAD=0` off.

use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};

use crate::client::ToUi;
use crate::state::{App, View};

/// How often the watcher looks at the executable.
const POLL: Duration = Duration::from_secs(3);
/// A draft nobody touched for this long is carried over instead of waited for.
pub const DRAFT_IDLE: Duration = Duration::from_secs(60);
/// A restore file older than this is not ours (a crash long ago).
const RESTORE_MAX_AGE_SECS: u64 = 300;

/// Identifies one build of the executable: replacing the file changes its inode or mtime.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Stamp {
    ino: u64,
    mtime: i64,
    mtime_nsec: i64,
    len: u64,
}

pub fn stamp(path: &Path) -> Option<Stamp> {
    let m = std::fs::metadata(path).ok()?;
    Some(Stamp { ino: m.ino(), mtime: m.mtime(), mtime_nsec: m.mtime_nsec(), len: m.len() })
}

/// The `.app` bundle an executable is in (`/…/Helm.app/Contents/MacOS/helm-app` → `/…/Helm.app`).
pub fn bundle_of(exe: &Path) -> Option<PathBuf> {
    let macos = exe.parent()?;
    let contents = macos.parent()?;
    let bundle = contents.parent()?;
    let is_bundle = macos.file_name()? == "MacOS" && contents.file_name()? == "Contents" && bundle.extension()? == "app";
    is_bundle.then(|| bundle.to_path_buf())
}

/// Whether to watch for new builds: in a bundle by default; `HELM_APP_RELOAD` overrides.
pub fn enabled(exe: &Path, env: Option<&str>) -> bool {
    match env {
        Some("1") => true,
        Some("0") => false,
        _ => bundle_of(exe).is_some(),
    }
}

/// What the relaunch decision looks at.
#[derive(Clone, Copy, Debug)]
pub struct Inputs<'a> {
    pub draft: &'a str,
    /// Since the draft last changed.
    pub draft_idle: Duration,
    pub sending: bool,
    pub dialog_open: bool,
    pub settings_dirty: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Decision {
    Now,
    Wait(&'static str),
}

/// Relaunch now, or wait (and why).
pub fn decide(i: Inputs<'_>) -> Decision {
    if i.sending {
        return Decision::Wait("a message is being sent");
    }
    if i.dialog_open {
        return Decision::Wait("a dialog is open");
    }
    if i.settings_dirty {
        return Decision::Wait("Settings has unsaved fields");
    }
    if !i.draft.trim().is_empty() && i.draft_idle < DRAFT_IDLE {
        return Decision::Wait("you are typing");
    }
    Decision::Now
}

/// What the new process restores.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Restore {
    /// "dispatch", "captain" or "settings".
    pub view: String,
    pub captain: Option<String>,
    pub thread: Option<String>,
    pub draft: String,
    pub sidebar_open: bool,
    pub show_tools: bool,
    /// Dispatch shows the chat transcript instead of the feed.
    pub transcript: bool,
    /// Unix seconds when it was written.
    pub written: u64,
}

impl Default for Restore {
    fn default() -> Self {
        Restore {
            view: "dispatch".into(),
            captain: None,
            thread: None,
            draft: String::new(),
            sidebar_open: true,
            show_tools: false,
            transcript: false,
            written: 0,
        }
    }
}

fn unix_now() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0)
}

impl Restore {
    pub fn capture(s: &App) -> Self {
        let (view, captain) = match &s.view {
            View::Dispatch => ("dispatch", None),
            View::Captain(id) => ("captain", Some(id.clone())),
            View::CaptainSettings(id) => ("captain-settings", Some(id.clone())),
            View::Settings => ("settings", None),
            View::Costs => ("costs", None),
        };
        Restore {
            view: view.into(),
            captain,
            thread: s.thread.as_ref().map(|t| t.id.clone()),
            draft: s.draft.text.clone(),
            sidebar_open: s.sidebar.is_open(),
            show_tools: s.show_tools,
            transcript: s.feed.transcript,
            written: unix_now(),
        }
    }

    pub fn apply(&self, s: &mut App) {
        s.view = match (self.view.as_str(), &self.captain) {
            ("captain", Some(id)) => View::Captain(id.clone()),
            ("captain-settings", Some(id)) => View::CaptainSettings(id.clone()),
            ("settings", _) => View::Settings,
            ("costs", _) => View::Costs,
            // "dispatch", and "bridge" (its name in a restore file from before the rename).
            _ => View::Dispatch,
        };
        if let Some(id) = &self.thread {
            s.thread = Some(crate::state::OpenThread { id: id.clone(), ..Default::default() });
            s.inspector.set_open(true);
        }
        if !self.draft.is_empty() {
            s.draft = rune::TextEdit::new(self.draft.clone());
            s.draft.focused = true;
        }
        s.sidebar.set_open(self.sidebar_open);
        s.show_tools = self.show_tools;
        s.feed.transcript = self.transcript;
    }

    /// Read and delete the restore file, if a fresh one is there.
    pub fn take(path: &Path) -> Option<Self> {
        let text = std::fs::read_to_string(path).ok()?;
        let _ = std::fs::remove_file(path);
        let r: Restore = serde_json::from_str(&text).ok()?;
        (unix_now().saturating_sub(r.written) <= RESTORE_MAX_AGE_SECS).then_some(r)
    }

    pub fn save(&self, path: &Path) -> std::io::Result<()> {
        if let Some(dir) = path.parent() {
            std::fs::create_dir_all(dir)?;
        }
        let tmp = path.with_extension("json.tmp");
        std::fs::write(&tmp, serde_json::to_vec(self).unwrap_or_default())?;
        std::fs::rename(tmp, path)
    }
}

/// The app's side of live reload (in `App`).
#[derive(Default)]
pub struct Reload {
    /// A new build is installed; relaunch when `decide` says so.
    pub ready: bool,
    /// Why it still waits (shown in the sidebar footer).
    pub waiting: Option<&'static str>,
    /// Where the restore file goes (`$HELM_HOME/run/app-restore.json`).
    pub restore_path: Option<PathBuf>,
    draft_seen: String,
    draft_since: Option<Instant>,
}

impl Reload {
    /// Track when the draft last changed.
    fn draft_idle(&mut self, draft: &str) -> Duration {
        let now = Instant::now();
        if self.draft_since.is_none() || self.draft_seen != draft {
            self.draft_seen = draft.to_string();
            self.draft_since = Some(now);
        }
        now - self.draft_since.unwrap_or(now)
    }
}

/// Watch the executable; after it changes, tick the app every `POLL` so it can decide.
pub fn watch(exe: PathBuf, to_ui: ToUi<App>) {
    let Some(first) = stamp(&exe) else { return };
    let _ = thread::Builder::new().name("helm-app-reload".into()).spawn(move || {
        loop {
            thread::sleep(POLL);
            let now = stamp(&exe);
            // A missing file is an install in progress: look again next time.
            if now.is_some() && now != Some(first) {
                to_ui(Box::new(|s: &mut App, _| s.on_reload_tick()));
            }
        }
    });
}

impl App {
    /// The watcher saw a new build (and keeps ticking): relaunch when nothing would be lost.
    pub fn on_reload_tick(&mut self) {
        if !self.reload.ready {
            self.reload.ready = true;
            self.reload.draft_since = None;
        }
        let draft = self.draft.text.clone();
        let draft_idle = self.reload.draft_idle(&draft);
        let inputs = Inputs {
            draft: &draft,
            draft_idle,
            sending: self.sending,
            dialog_open: !self.dispatch.dialogs.is_empty(),
            settings_dirty: self.settings.edits.values().any(|e| !e.text.is_empty()),
        };
        match decide(inputs) {
            Decision::Wait(why) => self.reload.waiting = Some(why),
            Decision::Now => {
                self.reload.waiting = None;
                relaunch(self);
            }
        }
    }
}

/// Save what to restore, start the new build, and exit.
fn relaunch(s: &App) {
    let Ok(exe) = std::env::current_exe() else { return };
    if let Some(path) = &s.reload.restore_path
        && let Err(e) = Restore::capture(s).save(path)
    {
        eprintln!("helm-app: could not save the view for the relaunch: {e}");
    }
    let started = match bundle_of(&exe) {
        Some(bundle) => Command::new("/usr/bin/open").arg("-n").arg(&bundle).status().map(|st| st.success()),
        None => Command::new(&exe).args(std::env::args_os().skip(1)).spawn().map(|_| true),
    };
    match started {
        Ok(true) => std::process::exit(0),
        // Keep running the old build rather than leave the user without an app.
        Ok(false) => eprintln!("helm-app: could not start the new build"),
        Err(e) => eprintln!("helm-app: could not start the new build: {e}"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn inputs(draft: &str, idle: u64) -> Inputs<'_> {
        Inputs { draft, draft_idle: Duration::from_secs(idle), sending: false, dialog_open: false, settings_dirty: false }
    }

    #[test]
    fn relaunches_when_nothing_would_be_lost() {
        assert_eq!(decide(inputs("", 0)), Decision::Now);
        assert_eq!(decide(inputs("   \n", 0)), Decision::Now);
    }

    #[test]
    fn waits_for_a_draft_being_typed_but_not_forever() {
        assert_eq!(decide(inputs("half a mess", 5)), Decision::Wait("you are typing"));
        assert_eq!(decide(inputs("half a mess", DRAFT_IDLE.as_secs())), Decision::Now, "an idle draft is carried over");
    }

    #[test]
    fn waits_for_sends_dialogs_and_settings() {
        assert!(matches!(decide(Inputs { sending: true, ..inputs("", 0) }), Decision::Wait(_)));
        assert!(matches!(decide(Inputs { dialog_open: true, ..inputs("", 0) }), Decision::Wait(_)));
        assert!(matches!(decide(Inputs { settings_dirty: true, ..inputs("", 0) }), Decision::Wait(_)));
    }

    #[test]
    fn finds_the_bundle_and_gates_on_it() {
        let exe = Path::new("/Users/me/Applications/Helm.app/Contents/MacOS/helm-app");
        assert_eq!(bundle_of(exe), Some(PathBuf::from("/Users/me/Applications/Helm.app")));
        assert!(enabled(exe, None));
        assert!(!enabled(exe, Some("0")));
        let dev = Path::new("/src/helm/app/target/release/helm-app");
        assert_eq!(bundle_of(dev), None);
        assert!(!enabled(dev, None));
        assert!(enabled(dev, Some("1")));
    }

    #[test]
    fn a_replaced_file_has_a_new_stamp() {
        let dir = std::env::temp_dir().join(format!("helm-app-reload-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("bin");
        std::fs::write(&file, b"old").unwrap();
        let before = stamp(&file);
        let tmp = dir.join("bin.new");
        std::fs::write(&tmp, b"new build").unwrap();
        std::fs::rename(&tmp, &file).unwrap();
        assert_ne!(before, stamp(&file));
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn the_view_and_draft_survive_a_relaunch() {
        let mut s = App::default();
        s.view = View::Captain("board".into());
        s.thread = Some(crate::state::OpenThread { id: "board-3".into(), ..Default::default() });
        s.draft = rune::TextEdit::new("half typed");
        s.show_tools = true;
        let dir = std::env::temp_dir().join(format!("helm-app-restore-{}", std::process::id()));
        let path = dir.join("app-restore.json");
        Restore::capture(&s).save(&path).unwrap();

        let mut fresh = App::default();
        Restore::take(&path).expect("a fresh restore file").apply(&mut fresh);
        assert_eq!(fresh.view, View::Captain("board".into()));
        assert_eq!(fresh.thread.as_ref().map(|t| t.id.as_str()), Some("board-3"));
        assert_eq!(fresh.draft.text, "half typed");
        assert!(fresh.show_tools);
        assert!(Restore::take(&path).is_none(), "read once");

        let stale = Restore { written: 1, ..Restore::capture(&s) };
        stale.save(&path).unwrap();
        assert!(Restore::take(&path).is_none(), "an old file is ignored");
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn draft_idle_restarts_when_the_draft_changes() {
        let mut r = Reload::default();
        assert!(r.draft_idle("a") < Duration::from_secs(1));
        r.draft_since = Some(Instant::now() - Duration::from_secs(120));
        assert!(r.draft_idle("a") >= Duration::from_secs(119));
        assert!(r.draft_idle("ab") < Duration::from_secs(1));
    }
}
