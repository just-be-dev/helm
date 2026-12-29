//! The annotation draft that survives a relaunch (live reload restarts the app on every merge).
//!
//! Everything a half-made annotation needs is written to `$HELM_HOME/run/app-markup.json` (0600)
//! with the screenshots as PNGs in `app-markup-images/` beside it (0700; a file is named by a hash
//! of its bytes, so an edit rewrites the JSON and never the big images): the mode, every
//! annotation (number = position, target, note, view), each screenshot, and the open note box
//! with its half-typed text and cursor. The app saves [`SAVE_DEBOUNCE`] after the last edit, on
//! quit, and deletes the files once the draft is gone (sent, discarded, cancelled). The next launch
//! reads them ([`Draft::load`]) and [`Draft::apply`] reopens the mode on the restored view.
//!
//! A bounds that no longer match the layout are kept as drawn: the note box's target is followed
//! by key as always, and when it is not found it stays where it was with the "changed" hint. A
//! screenshot that is missing or unreadable becomes "could not be restored" (the message says so);
//! the note box's own screenshot is taken again. A corrupt or unknown file is ignored.

use std::collections::hash_map::DefaultHasher;
use std::hash::{Hash, Hasher};
use std::io::Write;
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};

use rune::TextEdit;
use serde::{Deserialize, Serialize};

use super::{Capture, Editing, Follow, Mark, Markup, Shot, Target};
use crate::state::{App, View};

/// Edits settle this long (seconds) before the draft is written.
pub const SAVE_DEBOUNCE: f64 = 0.3;
const VERSION: u32 = 1;

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct SavedView {
    pub kind: String,
    pub agent: Option<String>,
}

impl SavedView {
    fn of(v: &View) -> Self {
        let (kind, agent) = crate::reload::view_parts(v);
        SavedView { kind: kind.into(), agent }
    }
    fn view(&self) -> View {
        crate::reload::view_from(&self.kind, &self.agent)
    }
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct SavedTarget {
    pub kind: String,
    pub text: String,
    pub key: Option<String>,
    pub chain: Vec<String>,
    pub area: String,
    pub ids: Vec<String>,
    pub rect: [f32; 4],
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct SavedMark {
    pub note: String,
    pub ask: bool,
    pub screen: Option<SavedView>,
    pub target: SavedTarget,
    pub view: String,
    pub shot: usize,
}

/// A screenshot: a PNG file name, or why there is none.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct SavedImage {
    pub file: Option<String>,
    pub error: Option<String>,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct SavedShot {
    pub view: String,
    pub image: SavedImage,
    pub open: bool,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct SavedEditing {
    pub target: SavedTarget,
    pub view: String,
    pub screen: Option<SavedView>,
    /// `None`: not taken yet when the app went away; it is taken again.
    pub image: Option<SavedImage>,
    /// "key", "region" or "fixed".
    pub follow: String,
    pub region_path: String,
    pub region_at: [f32; 4],
    pub live: [f32; 4],
    pub gone: bool,
    /// The note box's text and selection (byte offsets; equal for a caret).
    pub note: String,
    pub anchor: usize,
    pub focus: usize,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Draft {
    pub version: u32,
    pub picking: bool,
    pub window: [f32; 2],
    pub marks: Vec<SavedMark>,
    pub shots: Vec<SavedShot>,
    pub editing: Option<SavedEditing>,
    /// The note box is in Ask mode.
    pub ask: bool,
}

fn target_out(t: &Target) -> SavedTarget {
    SavedTarget {
        kind: t.kind.clone(),
        text: t.text.clone(),
        key: t.key.clone(),
        chain: t.chain.clone(),
        area: t.area.clone(),
        ids: t.ids.clone(),
        rect: t.rect,
    }
}

fn target_in(t: &SavedTarget) -> Target {
    Target {
        kind: t.kind.clone(),
        text: t.text.clone(),
        key: t.key.clone(),
        chain: t.chain.clone(),
        area: t.area.clone(),
        ids: t.ids.clone(),
        rect: t.rect,
    }
}

fn hash_bytes(b: &[u8]) -> String {
    let mut h = DefaultHasher::new();
    b.hash(&mut h);
    format!("{:016x}-{}.png", h.finish(), b.len())
}

impl Markup {
    /// The draft holds something worth keeping: an annotation, or a note box open.
    pub fn has_draft(&self) -> bool {
        !self.marks.is_empty() || self.editing.is_some()
    }

    /// Changes whenever the draft does; 0 when there is none. Cheap: the screenshots count by size.
    pub fn draft_signature(&self) -> u64 {
        if !self.has_draft() {
            return 0;
        }
        let mut h = DefaultHasher::new();
        self.picking.hash(&mut h);
        self.ask.hash(&mut h);
        format!("{:?}{:?}", self.marks, self.window).hash(&mut h);
        for s in &self.shots {
            (&s.view, s.open).hash(&mut h);
            image_sig(&s.image).hash(&mut h);
        }
        if let Some(e) = &self.editing {
            format!("{:?}{:?}{:?}{}", e.target, e.follow, e.live, e.gone).hash(&mut h);
            (&e.view, image_sig(&e.image)).hash(&mut h);
            (&self.note.text, self.note.anchor, self.note.focus).hash(&mut h);
        }
        h.finish().max(1)
    }

    fn draft(&self, files: &mut Vec<(String, Vec<u8>)>) -> Draft {
        let mut image = |i: &Result<Vec<u8>, String>| match i {
            Ok(png) => {
                let file = hash_bytes(png);
                files.push((file.clone(), png.clone()));
                SavedImage { file: Some(file), error: None }
            }
            Err(why) => SavedImage { file: None, error: Some(why.clone()) },
        };
        let shots = self
            .shots
            .iter()
            .map(|s| SavedShot {
                view: s.view.clone(),
                image: s
                    .image
                    .as_ref()
                    .map(&mut image)
                    .unwrap_or_else(|| SavedImage { file: None, error: Some("the screenshot was not taken".into()) }),
                open: s.open,
            })
            .collect();
        let editing = self.editing.as_ref().map(|e| {
            let (follow, region_path, region_at) = match &e.follow {
                Follow::Fixed => ("fixed", String::new(), [0.0; 4]),
                Follow::Key => ("key", String::new(), [0.0; 4]),
                Follow::Region { path, at } => ("region", path.clone(), *at),
            };
            SavedEditing {
                target: target_out(&e.target),
                view: e.view.clone(),
                screen: e.screen.as_ref().map(SavedView::of),
                image: e.image.as_ref().map(&mut image),
                follow: follow.into(),
                region_path,
                region_at,
                live: e.live,
                gone: e.gone,
                note: self.note.text.clone(),
                anchor: self.note.anchor,
                focus: self.note.focus,
            }
        });
        Draft {
            version: VERSION,
            picking: self.picking,
            window: self.window,
            marks: self
                .marks
                .iter()
                .map(|m| SavedMark {
                    note: m.note.clone(),
                    ask: m.ask,
                    screen: m.screen.as_ref().map(SavedView::of),
                    target: target_out(&m.target),
                    view: m.view.clone(),
                    shot: m.shot,
                })
                .collect(),
            shots,
            editing,
            ask: self.ask,
        }
    }
}

fn image_sig(i: &Option<Result<Vec<u8>, String>>) -> (u8, usize) {
    match i {
        None => (0, 0),
        Some(Ok(b)) => (1, b.len()),
        Some(Err(e)) => (2, e.len()),
    }
}

/// The directory beside the draft file that holds its screenshots.
fn images_dir(path: &Path) -> PathBuf {
    path.with_file_name(format!("{}-images", path.file_stem().and_then(|s| s.to_str()).unwrap_or("app-markup")))
}

fn write_private(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    let tmp = path.with_extension("tmp");
    let mut f = std::fs::OpenOptions::new().write(true).create(true).truncate(true).mode(0o600).open(&tmp)?;
    f.write_all(bytes)?;
    f.set_permissions(std::fs::Permissions::from_mode(0o600))?;
    drop(f);
    std::fs::rename(tmp, path)
}

/// Write the draft of `m` (JSON and PNGs), or delete both when there is none.
pub fn save(m: &Markup, path: &Path) -> std::io::Result<()> {
    if !m.has_draft() {
        return clear(path);
    }
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let mut files = Vec::new();
    let draft = m.draft(&mut files);
    let dir = images_dir(path);
    std::fs::create_dir_all(&dir)?;
    std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700))?;
    for (name, bytes) in &files {
        let file = dir.join(name);
        if !file.exists() {
            write_private(&file, bytes)?;
        }
    }
    if let Ok(entries) = std::fs::read_dir(&dir) {
        for e in entries.flatten() {
            if !files.iter().any(|(n, _)| e.file_name() == n.as_str()) {
                let _ = std::fs::remove_file(e.path());
            }
        }
    }
    write_private(path, &serde_json::to_vec(&draft).unwrap_or_default())
}

/// Delete the draft's files.
pub fn clear(path: &Path) -> std::io::Result<()> {
    let _ = std::fs::remove_dir_all(images_dir(path));
    match std::fs::remove_file(path) {
        Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(e),
        _ => Ok(()),
    }
}

/// A draft read from disk, with its screenshots.
pub struct Loaded {
    draft: Draft,
    dir: PathBuf,
}

/// Read the draft at `path`. `None` when there is none or it is corrupt (then it is deleted so
/// it is not read again). The files stay otherwise: they are the draft until it ends.
pub fn load(path: &Path) -> Option<Loaded> {
    let text = std::fs::read_to_string(path).ok()?;
    match serde_json::from_str::<Draft>(&text) {
        Ok(d) if d.version == VERSION && (!d.marks.is_empty() || d.editing.is_some()) => Some(Loaded { draft: d, dir: images_dir(path) }),
        _ => {
            let _ = clear(path);
            None
        }
    }
}

impl Loaded {
    fn png(&self, i: &SavedImage) -> Result<Vec<u8>, String> {
        if let Some(why) = &i.error {
            return Err(why.clone());
        }
        let lost = || "the screenshot could not be restored".to_string();
        let file = i.file.as_deref().ok_or_else(lost)?;
        // Only a plain file name: the draft names nothing outside its directory.
        if Path::new(file).file_name() != Some(std::ffi::OsStr::new(file)) {
            return Err(lost());
        }
        std::fs::read(self.dir.join(file)).map_err(|_| lost())
    }

    /// Reopen the annotation mode with this draft (on the view already restored). Marks whose
    /// shot is out of range are dropped; the note box's screenshot is taken again if it was not.
    pub fn apply(&self, s: &mut App) {
        let d = &self.draft;
        let session = s.markup.session + 1;
        let shots: Vec<Shot> = d.shots.iter().map(|v| Shot { view: v.view.clone(), image: Some(self.png(&v.image)), open: v.open }).collect();
        let marks: Vec<Mark> = d
            .marks
            .iter()
            .filter(|m| m.shot < shots.len())
            .map(|m| Mark {
                note: m.note.clone(),
                ask: m.ask,
                screen: m.screen.as_ref().map(SavedView::view),
                target: target_in(&m.target),
                view: m.view.clone(),
                shot: m.shot,
            })
            .collect();
        let mut m = Markup { on: true, picking: d.picking, window: d.window, marks, shots, session, ..Default::default() };
        if let Some(e) = &d.editing {
            let target = target_in(&e.target);
            let follow = match e.follow.as_str() {
                "key" => Follow::Key,
                "region" => Follow::Region { path: e.region_path.clone(), at: e.region_at },
                _ => Follow::Fixed,
            };
            let image = e.image.as_ref().map(|i| self.png(i));
            let retake = image.is_none();
            m.editing = Some(Editing {
                target,
                view: e.view.clone(),
                screen: e.screen.as_ref().map(SavedView::view),
                image,
                follow,
                live: e.live,
                gone: e.gone,
            });
            // The mode is on with a box open: the catcher is up as when it was made.
            m.picking = true;
            let mut note = TextEdit::new(e.note.clone());
            let ok = |at: usize| at <= e.note.len() && e.note.is_char_boundary(at);
            if ok(e.anchor) && ok(e.focus) {
                note.set_selection(e.anchor, e.focus);
            } else {
                note.set_caret(e.note.len());
            }
            note.focused = true;
            m.note = note;
            m.ask = d.ask;
            if retake {
                m.capture = Some(Capture { at: None, running: false });
            }
        }
        if m.marks.is_empty() && m.editing.is_none() {
            return;
        }
        s.markup = m;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const PNG_A: &[u8] = b"\x89PNG\r\n\x1a\n-first";
    const PNG_B: &[u8] = b"\x89PNG\r\n\x1a\n-second one";

    fn temp(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("helm-app-draft-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn target(kind: &str, key: Option<&str>, rect: [f32; 4]) -> Target {
        Target {
            kind: kind.into(),
            text: "Send".into(),
            key: key.map(String::from),
            chain: vec!["main-pane".into(), "composer".into()],
            area: "main pane".into(),
            ids: vec!["agent board".into()],
            rect,
        }
    }

    /// Two annotations on Agent "board", and a third note box open with half a note.
    fn draft_app() -> App {
        let mut s = App::default();
        s.view = View::Agent("board".into());
        let m = &mut s.markup;
        m.on = true;
        m.picking = true;
        m.window = [1180.0, 760.0];
        m.shots = vec![
            Shot { view: "Agent board".into(), image: Some(Ok(PNG_A.to_vec())), open: false },
            Shot { view: "Agent board".into(), image: Some(Err("no permission".into())), open: false },
        ];
        m.marks = vec![
            Mark {
                note: "Send is faint".into(),
                screen: Some(View::Agent("board".into())),
                target: target("button", Some("composer-send"), [300.0, 520.0, 120.0, 30.0]),
                view: "Agent board".into(),
                shot: 0,
                ..Default::default()
            },
            Mark {
                note: "Why?".into(),
                ask: true,
                target: target("free rectangle", None, [60.0, 220.0, 260.0, 90.0]),
                view: "Agent board".into(),
                shot: 1,
                ..Default::default()
            },
        ];
        m.editing = Some(Editing {
            view: "Agent board".into(),
            screen: Some(View::Agent("board".into())),
            image: Some(Ok(PNG_B.to_vec())),
            follow: Follow::Key,
            live: [10.0, 20.0, 30.0, 40.0],
            ..Editing::new(target("button", Some("nav-board"), [10.0, 20.0, 30.0, 40.0]))
        });
        m.note = TextEdit::new("half ünicode typed");
        m.note.set_selection(5, 9);
        m.note.focused = true;
        s
    }

    #[test]
    fn a_draft_with_a_half_typed_note_round_trips_with_its_pngs() {
        let dir = temp("round");
        let path = dir.join("app-markup.json");
        let s = draft_app();
        save(&s.markup, &path).unwrap();
        let mode = |p: &Path| std::fs::metadata(p).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode(&path), 0o600);
        assert_eq!(mode(&images_dir(&path)), 0o700);

        let mut fresh = App::default();
        load(&path).expect("a draft").apply(&mut fresh);
        let (a, b) = (&s.markup, &fresh.markup);
        assert!(b.on && b.picking && b.window == [1180.0, 760.0]);
        assert_eq!(b.marks, a.marks, "numbers, targets, notes, views");
        assert_eq!(b.shots, a.shots, "the PNGs and the failed screenshot");
        assert_eq!(b.editing, a.editing, "the open note box, its target and screenshot");
        assert_eq!(b.note.text, "half ünicode typed");
        assert_eq!((b.note.anchor, b.note.focus), (5, 9), "the cursor too");
        assert!(b.note.focused && b.capture.is_none());
        assert_eq!(b.draft_signature(), a.draft_signature());
    }

    /// As `reload.rs`'s test of the same name, for the annotation draft.
    #[test]
    fn an_annotation_crosses_over_to_the_blood_app_and_back() {
        let fixtures = Path::new(env!("CARGO_MANIFEST_DIR")).join("../test/fixtures/app-state");
        let png = std::fs::read(fixtures.join("shot.png")).unwrap();
        let mut s = draft_app();
        s.markup.shots[0].image = Some(Ok(png.clone()));
        s.markup.editing.as_mut().unwrap().image = Some(Ok(png));
        if std::env::var("HELM_FIXTURES").as_deref() == Ok("write") {
            save(&s.markup, &fixtures.join("rust/app-markup.json")).unwrap();
        }
        for app in ["rust", "blood"] {
            let mut fresh = App::default();
            // Reading a draft that is whole leaves its files alone.
            load(&fixtures.join(app).join("app-markup.json")).expect(app).apply(&mut fresh);
            assert_eq!(fresh.markup.marks, s.markup.marks, "{app}");
            assert_eq!(fresh.markup.shots, s.markup.shots, "{app}");
            assert_eq!(fresh.markup.editing, s.markup.editing, "{app}");
            assert_eq!(fresh.markup.note.text, "half ünicode typed", "{app}");
        }
    }

    #[test]
    fn a_note_box_whose_screenshot_was_not_taken_takes_it_again() {
        let dir = temp("retake");
        let path = dir.join("app-markup.json");
        let mut s = draft_app();
        s.markup.editing.as_mut().unwrap().image = None;
        save(&s.markup, &path).unwrap();
        let mut fresh = App::default();
        load(&path).unwrap().apply(&mut fresh);
        assert!(fresh.markup.capture.is_some());
        assert_eq!(fresh.markup.editing.as_ref().unwrap().image, None);
    }

    #[test]
    fn a_missing_png_and_a_bad_cursor_do_not_break_the_restore() {
        let dir = temp("lost");
        let path = dir.join("app-markup.json");
        save(&draft_app().markup, &path).unwrap();
        for e in std::fs::read_dir(images_dir(&path)).unwrap() {
            std::fs::remove_file(e.unwrap().path()).unwrap();
        }
        let text = std::fs::read_to_string(&path).unwrap().replace("\"anchor\":5", "\"anchor\":6");
        std::fs::write(&path, text).unwrap();
        let mut fresh = App::default();
        load(&path).unwrap().apply(&mut fresh);
        let m = &fresh.markup;
        assert_eq!(m.shots[0].image, Some(Err("the screenshot could not be restored".into())));
        assert_eq!(m.marks.len(), 2, "the annotations are kept, with their stored bounds");
        assert_eq!(m.marks[0].target.rect, [300.0, 520.0, 120.0, 30.0]);
        // Byte 6 is inside "ü": the cursor goes to the end instead of splitting it.
        assert_eq!((m.note.anchor, m.note.focus), (m.note.text.len(), m.note.text.len()));
    }

    #[test]
    fn a_corrupt_or_unknown_file_is_ignored_and_removed() {
        let dir = temp("corrupt");
        let path = dir.join("app-markup.json");
        for bad in ["not json {", "{\"version\":99,\"marks\":[{}]}", "{\"version\":1}", "{\"version\":1,\"marks\":[{\"shot\":\"x\"}]}", ""] {
            std::fs::write(&path, bad).unwrap();
            assert!(load(&path).is_none(), "{bad:?}");
            assert!(!path.exists());
        }
        assert!(load(&dir.join("absent.json")).is_none());
        // A mark pointing at a screenshot that is not there is dropped, not a panic.
        let mut s = draft_app();
        s.markup.marks[0].shot = 9;
        save(&s.markup, &path).unwrap();
        let mut fresh = App::default();
        load(&path).unwrap().apply(&mut fresh);
        assert_eq!(fresh.markup.marks.len(), 1);
    }

    #[test]
    fn the_draft_is_cleared_after_sending_or_cancelling_and_kept_while_it_lives() {
        let dir = temp("clear");
        let path = dir.join("app-markup.json");
        for end in ["sent", "cancelled"] {
            let mut s = draft_app();
            s.reload.markup_path = Some(path.clone());
            s.save_markup_draft();
            assert!(path.exists() && images_dir(&path).exists(), "{end}: written while it lives");
            // Sending ends in `markup_exit` once `dispatch.send` answered; Discard and Esc do too.
            s.markup_exit();
            s.save_markup_draft();
            assert!(!path.exists() && !images_dir(&path).exists(), "{end}: cleared");
            assert!(load(&path).is_none());
        }
    }

    #[test]
    fn edits_are_saved_after_the_debounce_and_unchanged_drafts_are_not_rewritten() {
        let dir = temp("debounce");
        let path = dir.join("app-markup.json");
        let mut s = draft_app();
        s.reload.markup_path = Some(path.clone());
        let mut tx = rune::Tx::default();
        s.markup_keep_draft(10.0, &mut tx);
        assert!(!path.exists(), "not yet: it may still change");
        s.markup_keep_draft(10.1, &mut tx);
        assert!(!path.exists());
        s.markup_keep_draft(10.0 + SAVE_DEBOUNCE + 0.01, &mut tx);
        assert!(path.exists());
        // An edit starts the wait again.
        s.markup.note = TextEdit::new("more");
        s.markup_keep_draft(11.0, &mut tx);
        s.markup_keep_draft(11.1, &mut tx);
        assert!(std::fs::read_to_string(&path).unwrap().contains("half"));
        s.markup_keep_draft(11.0 + SAVE_DEBOUNCE + 0.01, &mut tx);
        assert!(std::fs::read_to_string(&path).unwrap().contains("more"));
        // Ending it deletes the files after the same wait; quitting does at once.
        s.markup_exit();
        s.on_app_quit();
        assert!(!path.exists());
    }
}
