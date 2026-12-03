//! Annotating Helm's own UI: mark what you dislike and send it to the Helm captain.
//!
//! ⇧⌘A (or View › Annotate UI) enters the mode. A catcher covers the window: moving the pointer
//! highlights the element under it, a click picks it, a drag marks a free rectangle. A note box
//! opens beside the pick; Enter adds the annotation, drawn on the window as a numbered pin. ⌘↩
//! sends every annotation as one user message to the captain `helm` (`/to helm …` through
//! `dispatch.send`, the composer's path), with a screenshot of the window, pins and all. Esc
//! closes the note box, then leaves the mode, asking first when notes would be thrown away.
//!
//! Picking reads Rune's element list of the last frame (`Tx::read_elements`): [`pick`] takes the
//! deepest element under the point and walks up to the first that names a part of the UI (an
//! interactive role, or a key the app gave it). Everything else here is plain data so the
//! message ([`message`]) and the choice of target are unit-tested without a window.
//!
//! The screenshot: Rune draws to the GPU swap chain and has no public readback of a live
//! window, so the app asks the window server for its own window's image
//! (`CGWindowListCreateImage` on the number Rune reports, `WindowHandle::window_number`), which
//! needs no Screen Recording permission. Only when that fails does it run
//! `screencapture -l <CGWindowID> -o -x`, which does need it. The PNG goes inline in `dispatch.send`'s
//! `images`, which helmd stores under `<HELM_HOME>/attachments` like any attached image. Without
//! a native window (headless runs) or when the capture fails, the message goes without it and
//! says so.

use std::sync::atomic::{AtomicU32, Ordering};

use rune::{Cursor, Cx, Drag, El, ElementInfo, Phase, PointerEvent, TextEdit, Tx, col, el, row, text};
use rune_kit::{Button, ButtonVariant, ControlSize, Kit, TextArea};
use serde_json::{Value, json};

use crate::notice::Notice;
use crate::state::{App, View};

/// The captain the annotations go to.
pub const CAPTAIN: &str = "helm";
/// The prefix of every key this module draws: [`pick`] never picks its own layer.
pub const PREFIX: &str = "markup-";
/// A press that moves less than this is a click, not a drag (points).
const DRAG_MIN: f32 = 6.0;
const NOTE_W: f32 = 300.0;

/// The native window's CGWindowID (0: none yet), set by `main.rs` from `App::on_window`.
static WINDOW: AtomicU32 = AtomicU32::new(0);

pub fn set_window(number: Option<u32>) {
    WINDOW.store(number.unwrap_or(0), Ordering::Relaxed);
}

/// What one annotation points at.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Target {
    /// "button", "Dispatch feed item", "free rectangle", …
    pub kind: String,
    /// Its visible text (or label), cut to a few hundred characters.
    pub text: String,
    /// The key of the picked element, when it has one.
    pub key: Option<String>,
    /// The meaningful keys from the window down to it (`dispatch-pane › feed-e1 › feed-e1-e2`).
    pub chain: Vec<String>,
    /// Sidebar, main pane, inspector, artifact panel, …
    pub area: String,
    /// "captain board", "thread board-3": ids the keys mention that the app knows.
    pub ids: Vec<String>,
    /// Window points, `[x, y, w, h]`.
    pub rect: [f32; 4],
}

#[derive(Clone, Debug, PartialEq)]
pub struct Mark {
    pub note: String,
    pub target: Target,
    /// The view it was made on ([`view_label`]).
    pub view: String,
}

/// The note box: what it is for (its text is `Markup::note`).
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Editing {
    pub target: Target,
}

#[derive(Clone, Debug, PartialEq)]
pub enum Send {
    /// Waiting for a frame without the note box and highlight, then capturing at `at`.
    Capturing { at: Option<f64> },
    /// The capture or `dispatch.send` is under way.
    Sending,
}

#[derive(Clone, Default)]
pub struct Markup {
    pub on: bool,
    pub hover: Option<Target>,
    /// A drag in progress: start and current point.
    pub drag: Option<([f32; 2], [f32; 2])>,
    pub marks: Vec<Mark>,
    pub editing: Option<Editing>,
    /// The note box's text.
    pub note: TextEdit,
    /// Esc with unsent notes: the bar asks before throwing them away.
    pub confirm_discard: bool,
    pub send: Option<Send>,
    pub error: Option<String>,
    /// "Sent 3 annotations to Helm", transient (`notice.rs`).
    pub sent_note: Option<Notice>,
    /// The window's size, from the last element list (for the message).
    pub window: [f32; 2],
}

// ------------------------------------------------------------------ picking

/// Keys rune-kit and the app reuse inside many components: they name no part of the UI.
const GENERIC: &[&str] = &[
    "kit-root",
    "shell",
    "split",
    "label",
    "icon",
    "lines",
    "line1",
    "line2",
    "subtitle",
    "badge",
    "status",
    "status-mark",
    "scroll",
    "input",
    "thumb",
    "thumb-slot",
    "scroll-bar",
    "scroll-scroll-area",
    "pane-content",
    "pane-body",
    "center",
    "leading",
    "trailing",
    "spacer",
    "title",
    "main-column",
    "main-row",
    "titlebar-strip",
    "pane-open",
    "pane-open-main",
    "avatar",
    "count",
    "disclosure",
    "section-title",
    "lists",
    "b0",
];

/// Roles that are a thing on their own: picked even when unkeyed.
const ROLES: &[&str] = &[
    "button",
    "link",
    "textbox",
    "listitem",
    "tab",
    "checkbox",
    "switch",
    "radio",
    "option",
    "treeitem",
    "menuitem",
    "row",
    "heading",
    "img",
    "image",
    "slider",
    "combobox",
    "dialog",
    "alertdialog",
    "toolbar",
    "progressbar",
];

/// Key prefixes → what the user sees there.
const KINDS: &[(&str, &str)] = &[
    ("nav-dispatch", "sidebar: Dispatch row"),
    ("nav-settings", "sidebar: Settings button"),
    ("nav-costs", "sidebar: cost counter"),
    ("nav-", "sidebar: captain row"),
    ("captains", "sidebar: captain list"),
    ("footer", "sidebar footer"),
    ("toolbar", "toolbar"),
    ("feed-day-", "Dispatch feed: day"),
    ("feed-items", "Dispatch feed"),
    ("feed-", "Dispatch feed item"),
    ("item-", "Dispatch transcript message"),
    ("transcript", "Dispatch transcript"),
    ("need-", "needs-you item"),
    ("needs", "needs-you strip"),
    ("composer", "composer"),
    ("attachment-", "composer attachment"),
    ("captain-need-", "captain pane: needs-you item"),
    ("captain-digest-", "captain pane: digest item"),
    ("captain-deployment", "captain pane: deployment"),
    ("captain-settings", "captain settings"),
    ("captain-thread", "captain pane: captain thread"),
    ("captain-", "captain pane"),
    ("threads", "captain pane: crew thread list"),
    ("thread-files", "thread: files"),
    ("thread-", "thread"),
    ("t-", "thread transcript item"),
    ("call-", "thread: tool call"),
    ("inspector", "inspector (thread panel)"),
    ("task", "task"),
    ("artifact-", "artifact panel"),
    ("comment", "artifact comment"),
    ("settings-", "settings"),
    ("profile", "profiles"),
    ("costs-", "costs"),
    ("limits-", "costs: limits"),
    ("dialog-", "dialog"),
    ("recent-", "recent work"),
    ("activity", "activity"),
    ("lightbox-", "image viewer"),
];

/// Path segments → the part of the window.
const AREAS: &[(&str, &str)] = &[
    ("lightbox-", "image viewer"),
    ("artifact-full", "expanded artifact"),
    ("artifact-panel", "artifact panel"),
    ("dialog-", "dialog"),
    ("need-sheet", "needs-you sheet"),
    ("task-sheet", "task sheet"),
    ("sidebar-pane", "sidebar"),
    ("inspector", "inspector (thread panel)"),
    ("main-pane", "main pane"),
];

fn last_segment(path: &str) -> &str {
    path.rsplit('/').next().unwrap_or(path)
}

/// A key the app gave a part of its UI (not rune-kit's inner `label`, nor an unkeyed `#3`).
pub fn meaningful(key: &str) -> bool {
    !(key.is_empty()
        || key.starts_with('#')
        || key.starts_with(PREFIX)
        || GENERIC.contains(&key)
        || (key.len() <= 4 && key.starts_with('d') && key[1..].chars().all(|c| c.is_ascii_digit())))
}

fn ours(e: &ElementInfo) -> bool {
    e.path.split('/').any(|s| s.starts_with(PREFIX))
}

fn contains(r: [f32; 4], x: f32, y: f32) -> bool {
    r[2] > 0.0 && r[3] > 0.0 && x >= r[0] && y >= r[1] && x < r[0] + r[2] && y < r[1] + r[3]
}

fn shown(e: &ElementInfo) -> bool {
    !e.exiting && !e.virtual_extent && e.opacity > 0.01 && !ours(e) && e.path != "kit-root"
}

fn depth(e: &ElementInfo) -> usize {
    e.path.matches('/').count()
}

fn kind_of(e: &ElementInfo, chain: &[String]) -> String {
    let key = e.key.as_deref().filter(|k| meaningful(k));
    let named =
        key.into_iter().chain(chain.iter().rev().map(String::as_str)).find_map(|k| KINDS.iter().find(|(p, _)| k.starts_with(p)).map(|(_, n)| *n));
    match (e.role, named) {
        ("group" | "text" | "region" | "list", Some(n)) => n.to_string(),
        ("group", None) => "panel".to_string(),
        (role, Some(n)) => format!("{role} in {n}"),
        (role, None) => role.to_string(),
    }
}

fn area_of(path: &str) -> String {
    for seg in path.split('/') {
        if let Some((_, a)) = AREAS.iter().find(|(p, _)| seg.starts_with(p)) {
            return a.to_string();
        }
    }
    "window".to_string()
}

fn chain_of(path: &str) -> Vec<String> {
    path.split('/').filter(|s| meaningful(s)).map(str::to_string).collect()
}

fn one_line(t: &str) -> String {
    t.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn cut(t: &str, max: usize) -> String {
    if t.chars().count() <= max {
        return t.to_string();
    }
    let mut s: String = t.chars().take(max).collect();
    s.push('…');
    s
}

/// The visible text of `e` and what's drawn inside it, in order, without repeats.
fn text_in(elements: &[ElementInfo], e: &ElementInfo) -> String {
    let inner = format!("{}/", e.path);
    let mut parts: Vec<String> = Vec::new();
    let own = e.text.clone().or_else(|| e.label.clone());
    for t in
        own.into_iter().chain(elements.iter().filter(|c| c.path.starts_with(&inner) && shown(c) && c.role == "text").filter_map(|c| c.text.clone()))
    {
        let t = one_line(&t);
        // Skip what is already said (a row's label repeats its lines) and lone letters (avatars).
        let said = parts.join(" ");
        if t.chars().count() > 1 && !said.contains(&t) {
            parts.push(t);
        }
    }
    let mut out = cut(&parts.join(" "), 300);
    if out.is_empty()
        && let Some(h) = e.help.as_ref().or(e.description.as_ref())
    {
        out = one_line(h);
    }
    out
}

/// Ids the app knows that the keys mention: a key equal to the id, ending in `-id`, starting
/// with `id-` or holding `-id-`. Threads first (their ids hold their captain's).
pub fn ids_in(chain: &[String], captains: &[String], threads: &[String]) -> Vec<String> {
    let mentions = |seg: &str, id: &str| {
        !id.is_empty() && (seg == id || seg.ends_with(&format!("-{id}")) || seg.starts_with(&format!("{id}-")) || seg.contains(&format!("-{id}-")))
    };
    let mut out = Vec::new();
    let mut threads: Vec<&String> = threads.iter().collect();
    threads.sort_by_key(|t| std::cmp::Reverse(t.len()));
    for (what, ids) in [("thread", threads), ("captain", captains.iter().collect())] {
        for id in ids {
            let label = format!("{what} {id}");
            if chain.iter().any(|s| mentions(s, id)) && !out.contains(&label) {
                out.push(label);
            }
        }
    }
    out
}

/// What the app knows to name: captain ids and thread ids.
fn known_ids(s: &App) -> (Vec<String>, Vec<String>) {
    let mut captains: Vec<String> = s.status.as_ref().map(|st| st.captains.iter().map(|c| c.captain_id.clone()).collect()).unwrap_or_default();
    let mut threads = Vec::new();
    for (id, c) in &s.captains {
        if !captains.contains(id) {
            captains.push(id.clone());
        }
        threads.push(c.thread.id.clone());
        threads.extend(c.crew_threads.iter().map(|t| t.id.clone()));
    }
    threads.extend(s.activity.iter().map(|a| a.thread_id.clone()));
    if let Some(t) = &s.thread {
        threads.push(t.id.clone());
    }
    captains.sort();
    captains.dedup();
    threads.sort();
    threads.dedup();
    (captains, threads)
}

/// The element under `(x, y)` worth annotating: the deepest one drawn there, or the nearest
/// ancestor with an interactive role or a key of the app's. A text inside a huge keyed block
/// (a paragraph of a long reply) still picks the block, with the paragraph's words in `text`.
pub fn pick(elements: &[ElementInfo], x: f32, y: f32, captains: &[String], threads: &[String]) -> Option<Target> {
    let deepest = elements.iter().enumerate().filter(|(_, e)| shown(e) && contains(e.visible, x, y)).max_by_key(|(i, e)| (depth(e), *i))?.0;
    let mut at = Some(deepest);
    let mut chosen = None;
    while let Some(i) = at {
        let e = &elements[i];
        let keyed = e.key.as_deref().is_some_and(meaningful) && meaningful(last_segment(&e.path));
        if ROLES.contains(&e.role) || keyed {
            chosen = Some(i);
            break;
        }
        at = e.parent;
    }
    let e = &elements[chosen.unwrap_or(deepest)];
    let chain = chain_of(&e.path);
    let mut text = text_in(elements, e);
    let under = &elements[deepest];
    if chosen != Some(deepest)
        && let Some(t) = under.text.as_deref().map(one_line).filter(|t| !t.is_empty())
        && text.chars().count() > 120
    {
        text = format!("{} (pointer on: “{}”)", cut(&text, 200), cut(&t, 120));
    }
    let ids = ids_in(&chain, captains, threads);
    Some(Target { kind: kind_of(e, &chain), text, key: e.key.clone().filter(|k| meaningful(k)), area: area_of(&e.path), chain, ids, rect: e.visible })
}

/// A free rectangle: the texts drawn inside it, and the deepest part of the UI holding it all.
pub fn region(elements: &[ElementInfo], r: [f32; 4], captains: &[String], threads: &[String]) -> Target {
    let inside = |e: &ElementInfo| {
        let v = e.visible;
        v[2] > 0.0
            && v[3] > 0.0
            && v[0] + v[2] / 2.0 >= r[0]
            && v[0] + v[2] / 2.0 <= r[0] + r[2]
            && v[1] + v[3] / 2.0 >= r[1]
            && v[1] + v[3] / 2.0 <= r[1] + r[3]
    };
    let mut parts: Vec<String> = Vec::new();
    for e in elements.iter().filter(|e| shown(e) && e.role == "text" && inside(e)) {
        if let Some(t) = e.text.as_deref().map(one_line).filter(|t| !t.is_empty())
            && !parts.contains(&t)
        {
            parts.push(t);
        }
    }
    // The deepest keyed element whose rect holds the whole rectangle.
    let holds = |e: &&ElementInfo| {
        let v = e.visible;
        v[0] <= r[0] + 0.5 && v[1] <= r[1] + 0.5 && v[0] + v[2] >= r[0] + r[2] - 0.5 && v[1] + v[3] >= r[1] + r[3] - 0.5
    };
    let within = elements
        .iter()
        .filter(|e| shown(e) && e.key.as_deref().is_some_and(meaningful) && meaningful(last_segment(&e.path)))
        .filter(holds)
        .max_by_key(|e| depth(e));
    let chain = within.map(|e| chain_of(&e.path)).unwrap_or_default();
    let mut keys = chain.clone();
    keys.extend(elements.iter().filter(|e| shown(e) && inside(e)).filter_map(|e| e.key.clone()).filter(|k| meaningful(k)));
    Target {
        kind: "free rectangle".into(),
        text: cut(&parts.join(" · "), 300),
        key: None,
        area: within.map(|e| area_of(&e.path)).unwrap_or_else(|| "window".into()),
        ids: ids_in(&keys, captains, threads),
        chain,
        rect: r,
    }
}

// ------------------------------------------------------------------ the message

/// Where the user is: the view, and the thread or artifact open beside it.
pub fn view_label(s: &App) -> String {
    let captain = |id: &str| {
        let name = s.status.as_ref().and_then(|st| st.captains.iter().find(|c| c.captain_id == id)).map(|c| c.name.clone());
        let name = name.or_else(|| s.captains.get(id).map(|c| c.captain.name.clone()));
        match name {
            Some(n) if n != id => format!("“{n}” ({id})"),
            _ => id.to_string(),
        }
    };
    let mut v = match &s.view {
        View::Dispatch if s.feed.transcript => "Dispatch (transcript)".to_string(),
        View::Dispatch => "Dispatch (feed)".to_string(),
        View::Captain(id) => format!("captain {}", captain(id)),
        View::CaptainSettings(id) => format!("captain settings of {}", captain(id)),
        View::Settings => "Settings".to_string(),
        View::Costs => "Costs".to_string(),
    };
    if let Some(t) = &s.thread
        && s.inspector.is_open()
    {
        v.push_str(&format!("; thread {} open in the inspector", t.id));
    }
    if let Some(p) = &s.artifacts.panel {
        let id = p.target.as_ref().map(|t| format!(" ({}/{})", t.captain_id, t.id)).unwrap_or_default();
        v.push_str(&format!("; artifact panel open: “{}”{id}", p.title()));
    }
    v
}

fn bounds(r: [f32; 4]) -> String {
    format!("x {}, y {}, w {}, h {}", r[0].round(), r[1].round(), r[2].round(), r[3].round())
}

/// The message the captain gets (without the `/to helm` that addresses it).
pub fn message(marks: &[Mark], window: [f32; 2], screenshot: Result<(), String>) -> String {
    let n = marks.len();
    let mut out = format!(
        "UI annotations from the Helm app ({n}): the user marked {} in Helm's own UI to fix or change.\n",
        if n == 1 { "one place" } else { "these places" }
    );
    out.push_str(&format!("Window {}×{} points; bounds are window points from its top left.\n", window[0].round(), window[1].round()));
    match screenshot {
        Ok(()) => out.push_str("The attached screenshot shows the window with each annotation's numbered pin and red outline.\n"),
        Err(why) => out.push_str(&format!("No screenshot: {why}.\n")),
    }
    for (i, m) in marks.iter().enumerate() {
        let t = &m.target;
        out.push_str(&format!("\n{}. {}\n", i + 1, m.note.trim().replace('\n', "\n   ")));
        out.push_str(&format!("   View: {}\n", m.view));
        let what = if t.text.is_empty() { t.kind.clone() } else { format!("{} “{}”", t.kind, t.text) };
        out.push_str(&format!("   Picked: {what}\n"));
        out.push_str(&format!("   Where: {}", t.area));
        if let Some(k) = &t.key {
            out.push_str(&format!("; key `{k}`"));
        }
        out.push('\n');
        if !t.chain.is_empty() {
            out.push_str(&format!("   Element path: {}\n", t.chain.join(" › ")));
        }
        if !t.ids.is_empty() {
            out.push_str(&format!("   Ids: {}\n", t.ids.join(", ")));
        }
        out.push_str(&format!("   Bounds: {}\n", bounds(t.rect)));
    }
    out
}

/// The confirmation.
pub fn sent_text(n: usize) -> String {
    if n == 1 { "Sent 1 annotation to Helm".into() } else { format!("Sent {n} annotations to Helm") }
}

// ------------------------------------------------------------------ the screenshot

/// The window as PNG bytes (macOS), or why there is none: the app's own window through
/// CoreGraphics first, which needs no Screen Recording permission, else `screencapture`.
pub fn capture() -> Result<Vec<u8>, String> {
    let id = WINDOW.load(Ordering::Relaxed);
    if id == 0 {
        return Err("no native window to capture".into());
    }
    if !cfg!(target_os = "macos") {
        return Err("window capture needs macOS".into());
    }
    let own = window_image::capture(id).and_then(|(w, h, rgba)| encode_png(w, h, &rgba));
    own.or_else(|why| screencapture(id).map_err(|e| format!("{why}; {e}")))
}

fn encode_png(w: u32, h: u32, rgba: &[u8]) -> Result<Vec<u8>, String> {
    let path = std::env::temp_dir().join(format!("helm-annotations-{}-{w}x{h}.png", std::process::id()));
    rune::render::write_png(&path, w, h, rgba).map_err(|e| format!("could not encode the window image: {e}"))?;
    let bytes = std::fs::read(&path).map_err(|e| format!("could not encode the window image: {e}"));
    let _ = std::fs::remove_file(&path);
    bytes
}

/// Tightly packed straight-alpha RGBA from a 32-bit, 8-bit-per-channel CoreGraphics bitmap
/// (`bitmap_info`: `CGBitmapInfo`'s alpha-info and byte-order bits), or `None` for any other
/// layout. Window images are BGRA premultiplied (little-endian, alpha first) in practice.
pub fn cg_to_rgba(data: &[u8], w: usize, h: usize, bytes_per_row: usize, bits_per_pixel: usize, bitmap_info: u32) -> Option<Vec<u8>> {
    if bits_per_pixel != 32 || bytes_per_row < w * 4 || data.len() < bytes_per_row * h.saturating_sub(1) + w * 4 {
        return None;
    }
    let ([r, g, b, a], has_alpha, premultiplied) = cg_layout(bitmap_info)?;
    let mut out = Vec::with_capacity(w * h * 4);
    for y in 0..h {
        let line = &data[y * bytes_per_row..y * bytes_per_row + w * 4];
        for p in line.as_chunks::<4>().0 {
            let alpha = if has_alpha { p[a] } else { 255 };
            let un = |c: u8| {
                if premultiplied && alpha > 0 && alpha < 255 { ((c as u32 * 255 + alpha as u32 / 2) / alpha as u32).min(255) as u8 } else { c }
            };
            out.extend_from_slice(&[un(p[r]), un(p[g]), un(p[b]), alpha]);
        }
    }
    Some(out)
}

/// Where R, G, B, A sit in each stored 4-byte pixel, whether alpha is real, whether premultiplied.
fn cg_layout(bitmap_info: u32) -> Option<([usize; 4], bool, bool)> {
    let alpha = bitmap_info & 0x1F;
    let little = match bitmap_info & 0x7000 {
        0 | 0x4000 => false,
        0x2000 => true,
        _ => return None,
    };
    // None 0, PremultipliedLast 1, PremultipliedFirst 2, Last 3, First 4, NoneSkipLast 5, NoneSkipFirst 6.
    let (first, has_alpha, premultiplied) = match alpha {
        0 | 5 => (false, false, false),
        6 => (true, false, false),
        1 => (false, true, true),
        2 => (true, true, true),
        3 => (false, true, false),
        4 => (true, true, false),
        _ => return None,
    };
    // Positions of R, G, B, A in each 4-byte pixel as stored in memory.
    let big = if first { [1, 2, 3, 0] } else { [0, 1, 2, 3] };
    Some((if little { big.map(|i| 3 - i) } else { big }, has_alpha, premultiplied))
}

#[cfg(target_os = "macos")]
mod window_image {
    //! The app's own window as pixels, from the window server (`CGWindowListCreateImage`). An app
    //! may always read its own windows, so this needs no Screen Recording permission, unlike
    //! `screencapture`, whose capture macOS attributes to Helm.app and refuses without it.
    //! Apple deprecated the call for ScreenCaptureKit, which does need the permission.
    use objc2_core_foundation::{CGPoint, CGRect, CGSize};
    use objc2_core_graphics::{CGDataProvider, CGImage, CGWindowImageOption, CGWindowListOption};

    /// (width, height, RGBA) of window `id` without its shadow, at the screen's pixel scale.
    pub fn capture(id: u32) -> Result<(u32, u32, Vec<u8>), String> {
        // CGRectNull: the window's own bounds.
        let null = CGRect::new(CGPoint::new(f64::INFINITY, f64::INFINITY), CGSize::new(0.0, 0.0));
        #[allow(deprecated)]
        let image = objc2_core_graphics::CGWindowListCreateImage(
            null,
            CGWindowListOption::OptionIncludingWindow,
            id,
            CGWindowImageOption::BoundsIgnoreFraming,
        )
        .ok_or("the window server returned no image of the window")?;
        let img = Some(&*image);
        let (w, h) = (CGImage::width(img), CGImage::height(img));
        if w == 0 || h == 0 {
            return Err("the window image is empty".into());
        }
        let data = CGImage::data_provider(img).and_then(|p| CGDataProvider::data(Some(&p))).ok_or("the window image has no pixels")?;
        let rgba = super::cg_to_rgba(&data.to_vec(), w, h, CGImage::bytes_per_row(img), CGImage::bits_per_pixel(img), CGImage::bitmap_info(img).0)
            .ok_or("the window image has an unexpected pixel format")?;
        Ok((w as u32, h as u32, rgba))
    }

    /// Whether Helm.app may record the screen (what `screencapture` needs).
    pub fn screen_recording_allowed() -> bool {
        objc2_core_graphics::CGPreflightScreenCaptureAccess()
    }
}

#[cfg(not(target_os = "macos"))]
mod window_image {
    pub fn capture(_id: u32) -> Result<(u32, u32, Vec<u8>), String> {
        Err("window capture needs macOS".into())
    }
    pub fn screen_recording_allowed() -> bool {
        false
    }
}

/// The fallback: macOS's `screencapture` on the window number. It needs Screen Recording
/// permission for Helm.app (System Settings › Privacy & Security › Screen Recording).
fn screencapture(id: u32) -> Result<Vec<u8>, String> {
    let path = std::env::temp_dir().join(format!("helm-annotations-{}-{id}.png", std::process::id()));
    let out = std::process::Command::new("/usr/sbin/screencapture")
        .args(["-x", "-o", "-t", "png", "-l", &id.to_string()])
        .arg(&path)
        .output()
        .map_err(|e| format!("screencapture: {e}"))?;
    let bytes = std::fs::read(&path).map_err(|_| {
        let err = String::from_utf8_lossy(&out.stderr).trim().to_string();
        let err = if err.is_empty() { "screencapture wrote no image".to_string() } else { format!("screencapture: {err}") };
        if window_image::screen_recording_allowed() {
            err
        } else {
            format!("{err} (Helm.app has no Screen Recording permission: System Settings › Privacy & Security › Screen Recording)")
        }
    });
    let _ = std::fs::remove_file(&path);
    let bytes = bytes?;
    if crate::attach::sniff(&bytes) != Some("image/png") {
        return Err("screencapture wrote no PNG".into());
    }
    Ok(bytes)
}

// ------------------------------------------------------------------ state changes

impl App {
    /// ⇧⌘A: enter annotate mode, or leave it (asking first when notes would be lost).
    pub fn markup_toggle(&mut self) {
        if self.markup.on {
            self.markup_escape();
        } else {
            self.markup = crate::markup::Markup { on: true, sent_note: self.markup.sent_note.take(), ..Default::default() };
        }
    }

    /// Esc: close the note box, else leave (asking first when there are notes).
    pub fn markup_escape(&mut self) {
        let m = &mut self.markup;
        if matches!(m.send, Some(Send::Sending)) {
            return;
        }
        if m.editing.is_some() {
            m.editing = None;
        } else if m.marks.is_empty() || m.confirm_discard {
            self.markup_exit();
        } else {
            m.confirm_discard = true;
        }
    }

    pub fn markup_exit(&mut self) {
        let note = self.markup.sent_note.take();
        self.markup = Markup { sent_note: note, ..Default::default() };
    }

    fn markup_pick(&mut self, target: Target) {
        let m = &mut self.markup;
        m.confirm_discard = false;
        m.error = None;
        m.hover = None;
        m.note = TextEdit::new("");
        m.note.focused = true;
        m.editing = Some(Editing { target });
    }

    /// Enter in the note box: the note becomes a numbered annotation.
    pub fn markup_add(&mut self) {
        let view = view_label(self);
        let m = &mut self.markup;
        let Some(e) = m.editing.as_ref() else { return };
        let note = m.note.text.trim().to_string();
        if note.is_empty() {
            return;
        }
        let target = e.target.clone();
        m.editing = None;
        m.note = TextEdit::new("");
        m.marks.push(Mark { note, target, view });
    }

    pub fn markup_remove(&mut self, i: usize) {
        if i < self.markup.marks.len() {
            self.markup.marks.remove(i);
        }
    }

    /// ⌘↩: add the note being written, then capture the window and send everything.
    pub fn markup_send(&mut self) {
        self.markup_add();
        let m = &mut self.markup;
        if m.marks.is_empty() || m.send.is_some() {
            return;
        }
        m.editing = None;
        m.hover = None;
        m.drag = None;
        m.confirm_discard = false;
        m.error = None;
        if self.client.is_none() || !self.connected() {
            self.markup.error = Some("Not connected to helmd".into());
            return;
        }
        // A frame without the note box and the bar first: the screenshot shows the pins only.
        self.markup.send = Some(Send::Capturing { at: None });
    }

    /// Every frame (`main.rs` `poll`): the capture once the pins-only frame is up, the sent note.
    pub fn markup_poll(&mut self, now: f64, tx: &mut Tx) -> bool {
        let changed = crate::notice::tick(&mut self.markup.sent_note, now, tx);
        let Some(Send::Capturing { at }) = self.markup.send.clone() else { return changed };
        let Some(at) = at else {
            // Long enough for the bar's and note box's exit fades to finish.
            let due = now + 0.4;
            self.markup.send = Some(Send::Capturing { at: Some(due) });
            tx.wake_at(due);
            return true;
        };
        if now + 1e-3 < at {
            tx.wake_at(at);
            return changed;
        }
        self.markup.send = Some(Send::Sending);
        match self.client.as_ref() {
            // Off the UI thread: screencapture takes a few hundred milliseconds.
            Some(client) => {
                let client = client.clone();
                std::thread::spawn(move || {
                    let shot = capture();
                    client.post(Box::new(move |s: &mut App, _: &mut Tx| s.markup_deliver(shot)));
                });
            }
            None => self.markup_deliver(capture()),
        }
        true
    }

    /// The screenshot is in (or not): send the message.
    pub fn markup_deliver(&mut self, shot: Result<Vec<u8>, String>) {
        let marks = self.markup.marks.clone();
        let shot_ok = shot.as_ref().map(|_| ()).map_err(String::clone);
        let text = message(&marks, self.markup.window, shot_ok);
        let mut params = json!({ "text": format!("/to {CAPTAIN} {text}") });
        if let Ok(png) = &shot {
            params["images"] =
                Value::from(vec![json!({ "mimeType": "image/png", "data": crate::attach::base64(png), "name": "helm-annotations.png" })]);
        }
        let n = marks.len();
        self.call("dispatch.send", params, move |s, _, reply| match reply {
            Ok(_) => {
                s.markup_exit();
                s.markup.sent_note = Some(Notice::success(sent_text(n)));
                s.read_dispatch();
            }
            Err(e) => {
                s.markup.send = None;
                s.markup.error = Some(format!("Not sent: {}", e.message));
            }
        });
    }

    fn markup_hover(&mut self, x: f32, y: f32, tx: &mut Tx) {
        if self.markup.editing.is_some() || self.markup.send.is_some() || self.markup.drag.is_some() {
            return;
        }
        let (captains, threads) = known_ids(self);
        tx.read_elements(move |s: &mut App, elements, _| {
            s.markup.window = window_size(elements);
            let t = pick(elements, x, y, &captains, &threads);
            if s.markup.hover != t {
                s.markup.hover = t;
            }
        });
    }

    fn markup_drag(&mut self, d: &mut Drag, tx: &mut Tx) {
        if self.markup.send.is_some() {
            return;
        }
        let p = d.window_point();
        let start = [p[0] - d.dx, p[1] - d.dy];
        match d.phase {
            Phase::Down => {
                self.markup.drag = None;
            }
            Phase::Move => {
                if d.dx.abs().max(d.dy.abs()) >= DRAG_MIN || self.markup.drag.is_some() {
                    self.markup.editing = None;
                    self.markup.hover = None;
                    self.markup.drag = Some((start, p));
                }
            }
            Phase::Up => {
                let dragged = self.markup.drag.take();
                if d.cancelled() {
                    return;
                }
                let (captains, threads) = known_ids(self);
                match dragged {
                    Some((a, b)) => {
                        let r = rect_of(a, b);
                        tx.read_elements(move |s: &mut App, elements, _| {
                            s.markup.window = window_size(elements);
                            s.markup_pick(region(elements, r, &captains, &threads));
                        });
                    }
                    None => {
                        tx.read_elements(move |s: &mut App, elements, _| {
                            s.markup.window = window_size(elements);
                            if let Some(t) = pick(elements, p[0], p[1], &captains, &threads) {
                                s.markup_pick(t);
                            }
                        });
                    }
                }
            }
        }
    }
}

fn window_size(elements: &[ElementInfo]) -> [f32; 2] {
    elements.iter().find(|e| e.path == "kit-root").map(|e| [e.rect[2], e.rect[3]]).unwrap_or_default()
}

pub fn rect_of(a: [f32; 2], b: [f32; 2]) -> [f32; 4] {
    [a[0].min(b[0]), a[1].min(b[1]), (a[0] - b[0]).abs(), (a[1] - b[1]).abs()]
}

/// The key the note box sends from: Enter adds (TextArea's submit), ⌘↩ sends, Esc closes.
fn note_key(s: &mut App, ev: &rune::KeyEvent, _: &mut Tx) -> bool {
    if ev.key == rune::Key::Enter && ev.mods.cmd {
        s.markup_send();
        return true;
    }
    if ev.key == rune::Key::Escape {
        s.markup_escape();
        return true;
    }
    false
}

/// `main.rs` `on_key` while the mode is on: ⌘↩ sends, Esc steps back. True when taken.
pub fn on_key(s: &mut App, ev: &rune::KeyEvent) -> bool {
    if !s.markup.on {
        return false;
    }
    if ev.key == rune::Key::Enter && ev.mods.cmd {
        s.markup_send();
        return true;
    }
    if ev.key == rune::Key::Escape {
        s.markup_escape();
        return true;
    }
    false
}

/// Whether a key is ⇧⌘A.
pub fn is_toggle(ev: &rune::KeyEvent) -> bool {
    ev.is_command('a') && ev.mods.shift && !ev.mods.alt
}

// ------------------------------------------------------------------ drawing

fn outline(key: String, r: [f32; 4], color: rune::Color, fill: rune::Color) -> El {
    el().key(key).absolute(r[0] - 2.0, r[1] - 2.0).size(r[2] + 4.0, r[3] + 4.0).radius(4.0).border(2.0, color).fill(fill).inert().a11y_hidden()
}

fn pin(key: String, n: usize, x: f32, y: f32, k: &Kit) -> El {
    col()
        .key(key)
        .absolute((x - 9.0).max(2.0), (y - 9.0).max(2.0))
        .size(20.0, 20.0)
        .radius(10.0)
        .fill(accent(k))
        .border(1.5, rune::oklch(0.99, 0.0, 0.0))
        .shadow(1.0, 4.0, rune::oklcha(0.0, 0.0, 0.0, 0.35))
        .center()
        .child(text(n.to_string()).font(k.ty.small_medium).color(rune::oklch(0.99, 0.0, 0.0)))
        .inert()
}

fn accent(_: &Kit) -> rune::Color {
    rune::oklch(0.62, 0.21, 25.0)
}

fn small(label: &str, variant: ButtonVariant) -> Button {
    Button::new(label.to_string()).variant(variant).control_size(ControlSize::Small)
}

/// The mode's layer, pushed over everything else (`view.rs`).
pub fn layer(s: &App, k: &Kit, _cx: &Cx<App>, layer: &mut Vec<El>) {
    let m = &s.markup;
    if !m.on {
        if let Some(n) = &m.sent_note {
            layer.push(toast(k, n));
        }
        return;
    }
    let capturing = m.send.is_some();
    let red = accent(k);
    layer.push(
        el().key(format!("{PREFIX}catcher"))
            .absolute(0.0, 0.0)
            .w_full()
            .h_full()
            .fill(rune::oklcha(0.5, 0.0, 0.0, 0.001))
            .cursor(Cursor::Pointer)
            .on_pointer_move_local(|s: &mut App, p: PointerEvent, tx: &mut Tx| s.markup_hover(p.window_x, p.window_y, tx))
            .on_drag(|s: &mut App, d: &mut Drag, tx: &mut Tx| s.markup_drag(d, tx))
            .a11y_hidden(),
    );
    for (i, mk) in m.marks.iter().enumerate() {
        layer.push(outline(format!("{PREFIX}mark-{}", i + 1), mk.target.rect, red, red.alpha(0.08)));
    }
    if !capturing {
        if let Some(h) = &m.hover {
            layer.push(outline(format!("{PREFIX}hover"), h.rect, k.c.text_accent, k.c.text_accent.alpha(0.10)));
            layer.push(hover_label(k, h));
        }
        if let Some((a, b)) = m.drag {
            layer.push(outline(format!("{PREFIX}drag"), rect_of(a, b), k.c.text_accent, k.c.text_accent.alpha(0.10)));
        }
        if let Some(e) = &m.editing {
            layer.push(outline(format!("{PREFIX}picked"), e.target.rect, red, red.alpha(0.10)));
        }
    }
    for (i, mk) in m.marks.iter().enumerate() {
        layer.push(pin(format!("{PREFIX}pin-{}", i + 1), i + 1, mk.target.rect[0], mk.target.rect[1], k));
    }
    if !capturing {
        if let Some(e) = &m.editing {
            layer.push(pin(format!("{PREFIX}pin-new"), m.marks.len() + 1, e.target.rect[0], e.target.rect[1], k));
            layer.push(note_box(s, k, e));
        }
        layer.push(bar(s, k));
    }
}

fn hover_label(k: &Kit, h: &Target) -> El {
    let label = if h.text.is_empty() { h.kind.clone() } else { format!("{} · {}", h.kind, cut(&h.text, 48)) };
    let y = if h.rect[1] >= 22.0 { h.rect[1] - 22.0 } else { h.rect[1] + h.rect[3] + 4.0 };
    row()
        .key(format!("{PREFIX}hover-label"))
        .absolute(h.rect[0].max(4.0), y)
        .max_w(420.0)
        .px(6.0)
        .py(2.0)
        .radius(4.0)
        .fill(k.c.text_accent)
        .child(text(label).font(k.ty.small).color(rune::oklch(0.99, 0.0, 0.0)).truncate())
        .inert()
}

fn note_box(s: &App, k: &Kit, e: &Editing) -> El {
    let r = e.target.rect;
    let win = s.markup.window;
    let (w, h) = (if win[0] > 0.0 { win[0] } else { s.win_w.max(800.0) }, if win[1] > 0.0 { win[1] } else { 760.0 });
    // Beside the pick: right of it when there's room, else left, else below.
    let mut x = r[0] + r[2] + 10.0;
    if x + NOTE_W > w - 8.0 {
        x = r[0] - NOTE_W - 10.0;
    }
    let mut y = r[1];
    if x < 8.0 {
        x = r[0].clamp(8.0, (w - NOTE_W - 8.0).max(8.0));
        y = r[1] + r[3] + 10.0;
    }
    y = y.clamp(8.0, (h - 150.0).max(8.0));
    let field = TextArea::new(&s.markup.note)
        .label("Annotation note")
        .placeholder("What's wrong here?")
        .auto_grow(2, 6)
        .on_edit(|s: &mut App| &mut s.markup.note)
        .on_submit(|s: &mut App, _: &mut Tx| s.markup_add())
        .on_key(note_key)
        .build(k)
        .key(format!("{PREFIX}note"));
    let what = if e.target.text.is_empty() { e.target.kind.clone() } else { format!("{} · {}", e.target.kind, cut(&e.target.text, 60)) };
    col()
        .key(format!("{PREFIX}note-box"))
        .absolute(x, y)
        .w(NOTE_W)
        .px(10.0)
        .py(10.0)
        .gap(8.0)
        .radius(8.0)
        .fill(k.c.surface_raised_base)
        .border(1.0, k.c.border_base)
        .shadow(4.0, 16.0, rune::oklcha(0.0, 0.0, 0.0, 0.3))
        .child(text(what).font(k.ty.small).color(k.c.text_muted).truncate())
        .child(field)
        .child(
            row()
                .w_full()
                .gap(6.0)
                .center_y()
                .child(text("↩ add · ⌘↩ send all · Esc").font(k.ty.small).color(k.c.text_faint).grow(1.0).shrink().truncate())
                .child(small("Add", ButtonVariant::Submit).on_press(|s: &mut App| s.markup_add()).build(k).key(format!("{PREFIX}add"))),
        )
}

fn bar(s: &App, k: &Kit) -> El {
    let m = &s.markup;
    let n = m.marks.len();
    let mut b = row()
        .key(format!("{PREFIX}bar"))
        .gap(10.0)
        .px(12.0)
        .py(6.0)
        .radius(10.0)
        .center_y()
        .fill(k.c.surface_raised_base)
        .border(1.0, k.c.border_base)
        .shadow(4.0, 16.0, rune::oklcha(0.0, 0.0, 0.0, 0.3));
    if m.confirm_discard {
        let what = if n == 1 { "1 unsent annotation".to_string() } else { format!("{n} unsent annotations") };
        b = b
            .child(text(format!("Discard {what}? Esc again discards.")).font(k.ty.small_medium).color(k.c.text_base))
            .child(small("Keep", ButtonVariant::Ghost).on_press(|s: &mut App| s.markup.confirm_discard = false).build(k).key(format!("{PREFIX}keep")))
            .child(small("Discard", ButtonVariant::Danger).on_press(|s: &mut App| s.markup_exit()).build(k).key(format!("{PREFIX}discard")));
    } else {
        let hint = match n {
            0 => "Annotate: click a part of Helm, or drag a rectangle".to_string(),
            1 => "1 annotation · ⌘↩ sends to Helm".to_string(),
            n => format!("{n} annotations · ⌘↩ sends to Helm"),
        };
        b = b.child(text("✎").font(k.ty.small_medium).color(accent(k))).child(text(hint).font(k.ty.small_medium).color(k.c.text_base));
        if let Some(err) = &m.error {
            b = b.child(text(err.clone()).key(format!("{PREFIX}error")).font(k.ty.small).color(k.c.danger.icon));
        }
        if n > 0 {
            b = b.child(
                small("Undo last", ButtonVariant::Ghost)
                    .on_press(|s: &mut App| s.markup_remove(s.markup.marks.len().saturating_sub(1)))
                    .build(k)
                    .key(format!("{PREFIX}undo")),
            );
            b = b.child(small("Send", ButtonVariant::Submit).on_press(|s: &mut App| s.markup_send()).build(k).key(format!("{PREFIX}send")));
        }
        b = b.child(small("Done", ButtonVariant::Ghost).on_press(|s: &mut App| s.markup_escape()).build(k).key(format!("{PREFIX}done")));
    }
    let w = s.markup.window[0].max(s.win_w);
    // Top centre, below the title bar; the root lays it out at its natural width.
    row().key(format!("{PREFIX}bar-row")).absolute(0.0, 10.0).w(if w > 0.0 { w } else { 1180.0 }).center().child(b)
}

fn toast(k: &Kit, n: &Notice) -> El {
    col()
        .key(format!("{PREFIX}sent"))
        .absolute(0.0, 0.0)
        .w_full()
        .h_full()
        .pb(84.0)
        .justify_end()
        .items_center()
        .child(
            row()
                .gap(8.0)
                .px(12.0)
                .py(6.0)
                .radius(10.0)
                .fill(k.c.surface_raised_base)
                .border(1.0, k.c.border_base)
                .shadow(4.0, 16.0, rune::oklcha(0.0, 0.0, 0.0, 0.3))
                .child(text("✓").font(k.ty.small_medium).color(k.c.success.icon))
                .child(text(n.text.clone()).font(k.ty.small).color(k.c.text_base)),
        )
        .inert()
}

#[cfg(test)]
mod tests;
