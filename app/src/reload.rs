//! Live reload of the app itself (docs/guide.md "Live reload"), and the drafts that survive it.
//!
//! Two things replace a running app with a new build:
//!
//! - **Rune's installer** (`mise run app:install`, which helmd's live reload runs): it asks the
//!   running app to quit (a Cocoa quit, as ⌘Q), swaps the bundle, and opens the new one. It waits
//!   first while the app holds a *busy marker* (`~/Library/Caches/mac-app/busy/<pid>`, Rune's
//!   `mac-app` protocol), for up to 15 minutes.
//! - **The app's own watcher** (any other replacement of the executable, or a `cargo run` binary
//!   with `HELM_APP_RELOAD=1`): it looks at the executable every few seconds and, once it changed,
//!   relaunches itself (`open -n` for a bundle) when `decide` says so.
//!
//! Both follow one rule (`decide`): not while a message is being sent, a dialog is open or
//! Settings has unsaved fields, and **not while the user is typing**: a non-empty draft holds
//! the relaunch until nothing in it changed for `TYPING_PAUSE` (30 s). The app keeps the busy
//! marker exactly while `decide` says wait, so the installer waits too.
//!
//! The drafts are saved regardless, so even a relaunch that goes ahead loses nothing: the
//! Orchestrator composer (text, caret and selection, pasted images) and the needs-you answer panel.
//! They go to `$HELM_HOME/run/app-restore.json` (0600, images beside it in `app-restore-images/`,
//! 0700) with the view, on quit (the installer's, ⌘Q), before the watcher's relaunch, and
//! `SAVE_DEBOUNCE` after they last changed (so a crash keeps them too). The next start reads and
//! deletes the file and puts the drafts back in their fields, focused, **never sent**; the view
//! only when the file is fresh (`RESTORE_MAX_AGE_SECS`), the drafts whatever its age.
//!
//! The watcher is on by default when the app runs from an app bundle (`….app/Contents/MacOS/`);
//! `HELM_APP_RELOAD=1` turns it on elsewhere, `HELM_APP_RELOAD=0` off. Saving drafts is always on.

use std::collections::hash_map::DefaultHasher;
use std::hash::{Hash, Hasher};
use std::io::Write;
use std::os::unix::fs::{MetadataExt, OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Arc;
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};

use crate::client::ToUi;
use crate::state::{App, View};

/// How often the watcher looks at the executable.
const POLL: Duration = Duration::from_secs(3);
/// How often the drafts are looked at (saving, the typing pause, the busy marker).
const TICK: Duration = Duration::from_secs(2);
/// A draft unchanged for this long no longer holds a relaunch (it is carried over instead).
pub const TYPING_PAUSE: Duration = Duration::from_secs(30);
/// Drafts unchanged for this long are written to disk.
pub const SAVE_DEBOUNCE: Duration = Duration::from_secs(1);
/// A restore file older than this restores the drafts but not the view (a crash long ago).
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

/// Where Rune's installer looks for this process's busy marker (`scripts/mac-app`), on macOS.
pub fn busy_marker() -> Option<PathBuf> {
    if !cfg!(target_os = "macos") {
        return None;
    }
    let home = std::env::var_os("HOME")?;
    Some(PathBuf::from(home).join("Library/Caches/mac-app/busy").join(std::process::id().to_string()))
}

/// What the relaunch decision looks at.
#[derive(Clone, Copy, Debug)]
pub struct Inputs {
    /// Some draft holds something (Orchestrator text or images, the answer panel's text).
    pub has_draft: bool,
    /// Since a draft last changed.
    pub typing_idle: Duration,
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
pub fn decide(i: Inputs) -> Decision {
    if i.sending {
        return Decision::Wait("a message is being sent");
    }
    if i.dialog_open {
        return Decision::Wait("a dialog is open");
    }
    if i.settings_dirty {
        return Decision::Wait("Settings has unsaved fields");
    }
    if i.has_draft && i.typing_idle < TYPING_PAUSE {
        return Decision::Wait("you are typing");
    }
    Decision::Now
}

/// A composer image in the restore file: its bytes are `file` in the images directory.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct SavedImage {
    pub name: String,
    pub file: String,
    pub size: Option<(u32, u32)>,
    #[serde(skip)]
    pub bytes: Option<Arc<[u8]>>,
}

/// The needs-you answer panel's draft.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct NeedDraft {
    pub agent_id: String,
    pub item_id: String,
    pub option: Option<String>,
    pub text: String,
    pub quiet: bool,
}

/// What the new process restores.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Restore {
    /// "dispatch", "agent" or "settings".
    pub view: String,
    pub agent: Option<String>,
    pub thread: Option<String>,
    /// The Orchestrator composer's text, and its selection (byte offsets; equal for a caret).
    pub draft: String,
    pub anchor: usize,
    pub focus: usize,
    /// Images pasted or dropped into the composer.
    pub images: Vec<SavedImage>,
    /// Dropped files' path pills (absolute paths).
    pub files: Vec<PathBuf>,
    /// The needs-you answer panel, when one was open.
    pub need: Option<NeedDraft>,
    pub sidebar_open: bool,
    /// Orchestrator shows the chat transcript instead of the feed.
    pub transcript: bool,
    /// Unix seconds when it was written.
    pub written: u64,
}

impl Default for Restore {
    fn default() -> Self {
        Restore {
            view: "dispatch".into(),
            agent: None,
            thread: None,
            draft: String::new(),
            anchor: 0,
            focus: 0,
            images: Vec::new(),
            files: Vec::new(),
            need: None,
            sidebar_open: true,
            transcript: false,
            written: 0,
        }
    }
}

fn unix_now() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0)
}

/// The directory beside the restore file that holds its images.
fn images_dir(path: &Path) -> PathBuf {
    path.with_file_name(format!("{}-images", path.file_stem().and_then(|s| s.to_str()).unwrap_or("app-restore")))
}

/// Write `bytes` to `path` readable by the user only, replacing it atomically.
fn write_private(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    let tmp = path.with_extension("tmp");
    let mut f = std::fs::OpenOptions::new().write(true).create(true).truncate(true).mode(0o600).open(&tmp)?;
    f.write_all(bytes)?;
    // An older file may have been created with wider permissions.
    f.set_permissions(std::fs::Permissions::from_mode(0o600))?;
    drop(f);
    std::fs::rename(tmp, path)
}

/// Whether the drafts hold anything worth keeping.
fn has_draft(s: &App) -> bool {
    !s.draft.text.trim().is_empty()
        || !s.attachments.is_empty()
        || !s.file_refs.is_empty()
        || s.need.as_ref().is_some_and(|p| !p.text.text.trim().is_empty())
}

/// Changes whenever a draft does (text, selection, images, the answer panel).
fn drafts_signature(s: &App) -> u64 {
    let mut h = DefaultHasher::new();
    s.draft.text.hash(&mut h);
    (s.draft.anchor, s.draft.focus).hash(&mut h);
    for a in &s.attachments.items {
        a.key.hash(&mut h);
    }
    s.file_refs.hash(&mut h);
    if let Some(p) = &s.need {
        (&p.agent_id, &p.item_id, &p.option, &p.text.text).hash(&mut h);
    }
    h.finish()
}

impl Restore {
    pub fn capture(s: &App) -> Self {
        let (view, agent) = match &s.view {
            View::Dispatch => ("dispatch", None),
            View::Agent(id) => ("agent", Some(id.clone())),
            View::AgentSettings(id) => ("agent-settings", Some(id.clone())),
            View::Settings => ("settings", None),
            View::Costs => ("costs", None),
            View::Characters(id) => ("characters", Some(id.clone())),
        };
        let images = s
            .attachments
            .items
            .iter()
            .map(|a| SavedImage {
                name: a.name.clone(),
                file: format!("{}.{}", a.key, crate::attach::extension(a.mime)),
                size: a.size,
                bytes: Some(a.bytes.clone()),
            })
            .collect();
        let need = s.need.as_ref().map(|p| NeedDraft {
            agent_id: p.agent_id.clone(),
            item_id: p.item_id.clone(),
            option: p.option.clone(),
            text: p.text.text.clone(),
            quiet: p.quiet,
        });
        Restore {
            view: view.into(),
            agent,
            thread: s.thread.as_ref().map(|t| t.id.clone()),
            draft: s.draft.text.clone(),
            anchor: s.draft.anchor,
            focus: s.draft.focus,
            images,
            files: s.file_refs.clone(),
            need,
            sidebar_open: s.sidebar.is_open(),
            transcript: s.feed.transcript,
            written: unix_now(),
        }
    }

    /// Only the drafts, the view at its defaults (a restore file from long ago).
    fn drafts_only(self) -> Self {
        Restore {
            draft: self.draft,
            anchor: self.anchor,
            focus: self.focus,
            images: self.images,
            files: self.files,
            need: self.need,
            ..Default::default()
        }
    }

    /// Put the view and the drafts back. Drafts go into their fields, focused; nothing is sent.
    pub fn apply(&self, s: &mut App) {
        s.view = match (self.view.as_str(), &self.agent) {
            ("agent", Some(id)) => View::Agent(id.clone()),
            ("agent-settings", Some(id)) => View::AgentSettings(id.clone()),
            ("settings", _) => View::Settings,
            ("costs", _) => View::Costs,
            ("characters", Some(id)) => View::Characters(id.clone()),
            // "dispatch", and "bridge" (its name in a restore file from before the rename).
            _ => View::Dispatch,
        };
        if let Some(id) = &self.thread {
            s.thread = Some(crate::state::OpenThread { id: id.clone(), ..Default::default() });
            s.inspector.set_open(true);
        }
        if !self.draft.is_empty() && s.draft.text.is_empty() {
            s.draft = rune::TextEdit::new(self.draft.clone());
            s.draft.set_selection(self.anchor, self.focus);
            s.draft.focused = true;
        }
        for img in &self.images {
            if let Some(bytes) = &img.bytes {
                let _ = s.attachments.add(&img.name, bytes.clone(), img.size, s.media.cache.as_ref());
            }
        }
        for f in &self.files {
            s.add_file_ref(f);
        }
        if let Some(n) = &self.need
            && s.need.is_none()
        {
            let mut p = crate::needs::Panel::new(&n.agent_id, &n.item_id);
            p.option = n.option.clone();
            p.text = rune::TextEdit::new(n.text.clone());
            p.text.set_caret(n.text.len());
            p.text.focused = !s.draft.focused;
            p.quiet = n.quiet;
            s.need = Some(p);
        }
        s.sidebar.set_open(self.sidebar_open);
        s.feed.transcript = self.transcript;
    }

    /// Read and delete the restore file and its images. The view comes back only from a fresh
    /// file; the drafts from any.
    pub fn take(path: &Path) -> Option<Self> {
        let text = std::fs::read_to_string(path).ok();
        let _ = std::fs::remove_file(path);
        let dir = images_dir(path);
        let r = text.and_then(|t| serde_json::from_str::<Restore>(&t).ok()).map(|mut r| {
            r.images.retain_mut(|img| {
                // Only a plain file name: the restore file names nothing outside its directory.
                let plain = !img.file.is_empty() && Path::new(&img.file).file_name() == Some(std::ffi::OsStr::new(&img.file));
                img.bytes = plain.then(|| std::fs::read(dir.join(&img.file)).ok()).flatten().map(Into::into);
                img.bytes.is_some()
            });
            r
        });
        let _ = std::fs::remove_dir_all(&dir);
        let r = r?;
        Some(if unix_now().saturating_sub(r.written) <= RESTORE_MAX_AGE_SECS { r } else { r.drafts_only() })
    }

    /// Write the restore file (0600) and its images (in a 0700 directory beside it).
    pub fn save(&self, path: &Path) -> std::io::Result<()> {
        if let Some(dir) = path.parent() {
            std::fs::create_dir_all(dir)?;
        }
        let dir = images_dir(path);
        if self.images.is_empty() {
            let _ = std::fs::remove_dir_all(&dir);
        } else {
            std::fs::create_dir_all(&dir)?;
            std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700))?;
            // An image keeps its file name while it stays in the composer: write the new ones only.
            for img in &self.images {
                let file = dir.join(&img.file);
                if let Some(bytes) = &img.bytes
                    && !file.exists()
                {
                    write_private(&file, bytes)?;
                }
            }
            if let Ok(entries) = std::fs::read_dir(&dir) {
                for e in entries.flatten() {
                    if !self.images.iter().any(|i| e.file_name() == i.file.as_str()) {
                        let _ = std::fs::remove_file(e.path());
                    }
                }
            }
        }
        write_private(path, &serde_json::to_vec(self).unwrap_or_default())
    }
}

/// The app's side of live reload (in `App`).
#[derive(Default)]
pub struct Reload {
    /// The watcher saw a new build; relaunch when `decide` says so.
    pub ready: bool,
    /// Why it still waits (shown in the sidebar footer).
    pub waiting: Option<&'static str>,
    /// Where the drafts and the view are saved (`$HELM_HOME/run/app-restore.json`); none headless.
    pub restore_path: Option<PathBuf>,
    /// Rune's installer waits while this file exists (`busy_marker`); none outside a bundle.
    pub busy_marker: Option<PathBuf>,
    /// The busy marker is there.
    held: bool,
    /// The drafts as last seen, and when they changed to that.
    seen: Option<u64>,
    changed: Option<Instant>,
    /// The drafts as last written to `restore_path`.
    saved: Option<u64>,
}

impl Reload {
    /// Note the drafts as they are now; a change restarts the typing pause.
    fn note(&mut self, signature: u64, now: Instant) {
        if self.seen != Some(signature) {
            self.seen = Some(signature);
            self.changed = Some(now);
        }
    }

    /// Since the drafts last changed (long ago when they never did).
    fn typing_idle(&self, now: Instant) -> Duration {
        self.changed.map(|t| now - t).unwrap_or(Duration::MAX)
    }

    /// Put up or take down the busy marker.
    fn hold(&mut self, on: bool) {
        if self.held == on {
            return;
        }
        self.held = on;
        let Some(path) = &self.busy_marker else { return };
        if on {
            if let Some(dir) = path.parent() {
                let _ = std::fs::create_dir_all(dir);
            }
            let _ = std::fs::write(path, b"");
        } else {
            let _ = std::fs::remove_file(path);
        }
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

/// Look at the drafts every `TICK`: save them once they settle, end the typing pause.
pub fn tick(to_ui: ToUi<App>) {
    let _ = thread::Builder::new().name("helm-app-drafts".into()).spawn(move || {
        loop {
            thread::sleep(TICK);
            to_ui(Box::new(|s: &mut App, _| {
                s.on_drafts_tick(Instant::now());
                // The same clock tells whether the feed is in front of the user (`seen.rs`).
                s.on_seen_tick(Instant::now());
            }));
        }
    });
}

impl App {
    fn reload_inputs(&self, now: Instant) -> Inputs {
        Inputs {
            has_draft: has_draft(self),
            typing_idle: self.reload.typing_idle(now),
            sending: self.sending,
            dialog_open: !self.dispatch.dialogs.is_empty(),
            settings_dirty: self.settings.edits.values().any(|e| !e.text.is_empty()),
        }
    }

    /// Every frame (the app's `poll`): notice a draft changing at once, so the busy marker is up
    /// before the installer looks.
    pub fn on_frame(&mut self) {
        if self.reload.restore_path.is_none() {
            return;
        }
        let now = Instant::now();
        self.reload.note(drafts_signature(self), now);
        let wait = decide(self.reload_inputs(now)) != Decision::Now;
        self.reload.hold(wait);
    }

    /// Every `TICK`: save drafts that settled, and let the busy marker go after the typing pause.
    pub fn on_drafts_tick(&mut self, now: Instant) {
        let Some(path) = self.reload.restore_path.clone() else { return };
        let signature = drafts_signature(self);
        self.reload.note(signature, now);
        // Nothing typed since the start (or since the restore file was taken): nothing to write.
        if self.reload.saved.is_none() && !has_draft(self) {
            self.reload.saved = Some(signature);
        }
        if self.reload.saved != Some(signature) && self.reload.typing_idle(now) >= SAVE_DEBOUNCE {
            match Restore::capture(self).save(&path) {
                Ok(()) => self.reload.saved = Some(signature),
                Err(e) => eprintln!("helm-app: could not save the drafts: {e}"),
            }
        }
        let wait = decide(self.reload_inputs(now)) != Decision::Now;
        self.reload.hold(wait);
    }

    /// The app is quitting (⌘Q, the Dock, Rune's installer): save the drafts and the view.
    pub fn on_app_quit(&mut self) {
        if let Some(path) = &self.reload.restore_path
            && let Err(e) = Restore::capture(self).save(path)
        {
            eprintln!("helm-app: could not save the drafts: {e}");
        }
        self.reload.hold(false);
    }

    /// The watcher saw a new build (and keeps ticking): relaunch when nothing would be lost.
    pub fn on_reload_tick(&mut self) {
        let now = Instant::now();
        self.reload.ready = true;
        self.reload.note(drafts_signature(self), now);
        match decide(self.reload_inputs(now)) {
            Decision::Wait(why) => self.reload.waiting = Some(why),
            Decision::Now => {
                self.reload.waiting = None;
                relaunch(self);
            }
        }
    }
}

/// Save what to restore, start the new build, and exit.
fn relaunch(s: &mut App) {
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
        Ok(true) => {
            s.reload.hold(false);
            std::process::exit(0)
        }
        // Keep running the old build rather than leave the user without an app.
        Ok(false) => eprintln!("helm-app: could not start the new build"),
        Err(e) => eprintln!("helm-app: could not start the new build: {e}"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn inputs(has_draft: bool, idle: u64) -> Inputs {
        Inputs { has_draft, typing_idle: Duration::from_secs(idle), sending: false, dialog_open: false, settings_dirty: false }
    }

    fn temp(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("helm-app-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    const PNG: &[u8] = b"\x89PNG\r\n\x1a\n-not-really-a-png";

    #[test]
    fn an_old_restore_file_with_show_tools_still_loads() {
        let r: Restore = serde_json::from_str(r#"{"view":"dispatch","showTools":true,"transcript":true}"#).unwrap();
        assert!(r.transcript);
    }

    #[test]
    fn relaunches_when_nothing_would_be_lost() {
        assert_eq!(decide(inputs(false, 0)), Decision::Now, "an empty composer, even just typed in");
        assert_eq!(decide(inputs(false, u64::MAX)), Decision::Now);
    }

    #[test]
    fn waits_while_typing_and_until_the_typing_pause() {
        assert_eq!(decide(inputs(true, 0)), Decision::Wait("you are typing"));
        assert_eq!(decide(inputs(true, TYPING_PAUSE.as_secs() - 1)), Decision::Wait("you are typing"));
        assert_eq!(decide(inputs(true, TYPING_PAUSE.as_secs())), Decision::Now, "a paused draft is carried over");
    }

    #[test]
    fn waits_for_sends_dialogs_and_settings() {
        assert!(matches!(decide(Inputs { sending: true, ..inputs(false, 0) }), Decision::Wait(_)));
        assert!(matches!(decide(Inputs { dialog_open: true, ..inputs(false, 0) }), Decision::Wait(_)));
        assert!(matches!(decide(Inputs { settings_dirty: true, ..inputs(false, 0) }), Decision::Wait(_)));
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
        let dir = temp("reload");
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
    fn the_view_and_drafts_survive_a_relaunch_and_are_not_sent() {
        let mut s = App::default();
        s.view = View::Agent("board".into());
        s.thread = Some(crate::state::OpenThread { id: "board-3".into(), ..Default::default() });
        s.draft = rune::TextEdit::new("half typed");
        s.draft.set_selection(2, 6);
        s.attachments.add("shot.png", PNG.into(), Some((4, 3)), None).unwrap();
        s.open_need("board", "db");
        if let Some(p) = s.need.as_mut() {
            p.text = rune::TextEdit::new("after the deploy");
            p.option = Some("Yes".into());
        }
        let dir = temp("restore");
        let path = dir.join("app-restore.json");
        Restore::capture(&s).save(&path).unwrap();
        let mode = |p: &Path| std::fs::metadata(p).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode(&path), 0o600, "the restore file is private");
        assert_eq!(mode(&images_dir(&path)), 0o700, "so are its images");

        let mut fresh = App::default();
        Restore::take(&path).expect("a fresh restore file").apply(&mut fresh);
        assert_eq!(fresh.view, View::Agent("board".into()));
        assert_eq!(fresh.thread.as_ref().map(|t| t.id.as_str()), Some("board-3"));
        assert_eq!(fresh.draft.text, "half typed");
        assert_eq!((fresh.draft.anchor, fresh.draft.focus), (2, 6), "the selection too");
        assert!(fresh.draft.focused);
        assert_eq!(fresh.attachments.len(), 1);
        assert_eq!(&*fresh.attachments.items[0].bytes, PNG);
        assert_eq!(fresh.attachments.items[0].name, "shot.png");
        let need = fresh.need.as_ref().expect("the answer panel");
        assert_eq!((need.agent_id.as_str(), need.item_id.as_str()), ("board", "db"));
        assert_eq!(need.text.text, "after the deploy");
        assert_eq!(need.option.as_deref(), Some("Yes"));
        // Restored, never sent: the text sits in the composer and nothing is in flight.
        assert!(!fresh.sending && !need.sending);
        assert!(fresh.items.is_empty() && fresh.dispatch_error.is_none());

        assert!(!path.exists() && !images_dir(&path).exists(), "the files are gone after restoring");
        assert!(Restore::take(&path).is_none(), "read once");
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn an_old_restore_file_brings_back_the_drafts_but_not_the_view() {
        let mut s = App::default();
        s.view = View::Settings;
        s.draft = rune::TextEdit::new("from before the crash");
        let dir = temp("stale");
        let path = dir.join("app-restore.json");
        Restore { written: 1, ..Restore::capture(&s) }.save(&path).unwrap();
        let mut fresh = App::default();
        Restore::take(&path).expect("the drafts").apply(&mut fresh);
        assert_eq!(fresh.view, View::Dispatch);
        assert_eq!(fresh.draft.text, "from before the crash");
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_restore_file_names_no_image_outside_its_directory() {
        let dir = temp("escape");
        let path = dir.join("app-restore.json");
        std::fs::write(dir.join("secret"), PNG).unwrap();
        let r = Restore {
            images: vec![SavedImage { name: "x.png".into(), file: "../secret".into(), ..Default::default() }],
            written: unix_now(),
            ..Default::default()
        };
        std::fs::write(&path, serde_json::to_vec(&r).unwrap()).unwrap();
        assert!(Restore::take(&path).unwrap().images.is_empty());
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn drafts_are_saved_once_they_settle_and_the_marker_follows_the_typing_pause() {
        let dir = temp("tick");
        let path = dir.join("app-restore.json");
        let marker = dir.join("busy").join("123");
        let mut s = App::default();
        s.reload.restore_path = Some(path.clone());
        s.reload.busy_marker = Some(marker.clone());
        let t0 = Instant::now();

        s.on_drafts_tick(t0);
        assert!(!path.exists(), "nothing typed, nothing written");
        assert!(!marker.exists());

        s.draft = rune::TextEdit::new("hel");
        s.on_frame();
        assert!(marker.exists(), "typing holds the installer at once");
        s.on_drafts_tick(Instant::now());
        assert!(!path.exists(), "not while the keys still move");
        let later = Instant::now() + SAVE_DEBOUNCE;
        s.on_drafts_tick(later);
        assert!(path.exists(), "saved after the debounce");
        assert!(marker.exists(), "still in the typing pause");
        s.on_drafts_tick(later + TYPING_PAUSE);
        assert!(!marker.exists(), "a paused draft no longer holds the installer");

        s.draft = rune::TextEdit::new("");
        s.on_frame();
        assert!(!marker.exists(), "an empty composer holds nothing");
        s.draft = rune::TextEdit::new("hello");
        s.on_app_quit();
        assert!(!marker.exists());
        assert_eq!(Restore::take(&path).unwrap().draft, "hello", "quitting saves the latest draft");
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
