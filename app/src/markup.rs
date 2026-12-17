//! Annotating Helm's own UI: mark what you dislike and send it to the Helm agent.
//!
//! ⇧⌘A (or View › Annotate UI) starts **picking**. A catcher covers the window: moving the
//! pointer highlights the element under it, a click picks it, a drag marks a free rectangle. A
//! note box opens beside the pick; Enter adds the annotation, drawn on the window as a numbered
//! pin, and stops picking (⇧⌘A or Add another picks the next pin of the same draft). ⌘↩ sends every annotation as one user message to the Helm agent (`/to <it> …` through
//! `dispatch.send`, the composer's path), with screenshots, pins and all; a user without a Helm
//! agent gets one first (`agent.create`, [`agent`]).
//!
//! Picking and using the app are separate states. Scrolling always passes through the catcher
//! (to the viewport under the pointer, [`scroller_at`]), and holding ⌥ lifts the catcher so
//! clicks reach the app. Esc closes the note box, then stops picking, then asks to discard: the
//! pins stay in a draft (the bar, with their count) while the app is used as usual, until Add
//! another or ⇧⌘A picks again, Send or ⌘↩ sends them, or Discard (which asks) drops them.
//!
//! Screenshots: one per annotation, taken **when its note box opens** (the end of the pick or
//! drag), not when it is added: the box waits out a frame without the bar, box and highlight,
//! with the target's outline and pin drawn, and the screenshot is kept in the [`Editing`] with the
//! target's key, path, text, view and bounds, all frozen then. Adding takes the frozen snapshot
//! plus the note, whatever the UI did meanwhile. While the box is open the outline, pin and box
//! follow the target ([`Editing::followed`]): a keyed element is found again by its key, a free
//! rectangle rides the element under its centre (so it scrolls with its container); a target
//! that is gone stays at its last place with a "changed since you marked it" hint. Only the
//! outline moves: what is sent stays the frozen snapshot. Once added, a pin is not drawn again
//! (the app is used and may move): the shot closes. The message names the screenshot of each annotation.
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
use rune_kit::{Button, ButtonVariant, ControlSize, IconButton, IconButtonVariant, Kit, SegmentedControl, TextArea};
use serde_json::{Value, json};

use crate::notice::Notice;
use crate::state::{App, View};

/// The agent the annotations go to.
/// The prefix of every key this module draws: [`pick`] never picks its own layer.
pub const PREFIX: &str = "markup-";
/// A press that moves less than this is a click, not a drag (points).
const DRAG_MIN: f32 = 6.0;
const NOTE_W: f32 = 300.0;
/// The note box's height, as far as placement reserves (it grows with its text up to about this).
const NOTE_H: f32 = 200.0;
/// The gap kept between a popover and the window's edge, and between it and its place.
const POP_MARGIN: f32 = 8.0;

/// Where a popover of `size` goes for the place `r` (x, y, w, h) in a window of `win`: the top-left,
/// always inside the window with a margin. Below the place if it fits, else above, else beside
/// it (right, then left), else over the place's own area, else pinned to the window's edge.
/// Horizontally it follows the place's left edge, shifted to fit. Shared by every popover that
/// anchors to an annotation or pin (the note box, the Ask card).
pub fn place_popover(r: [f32; 4], size: [f32; 2], win: [f32; 2]) -> [f32; 2] {
    let m = POP_MARGIN;
    let (pw, ph) = (size[0].min(win[0] - 2.0 * m).max(0.0), size[1].min(win[1] - 2.0 * m).max(0.0));
    let fit_x = |x: f32| x.clamp(m, (win[0] - pw - m).max(m));
    let fit_y = |y: f32| y.clamp(m, (win[1] - ph - m).max(m));
    let (below, above) = (r[1] + r[3] + m, r[1] - m - ph);
    if below + ph <= win[1] - m {
        return [fit_x(r[0]), below];
    }
    if above >= m {
        return [fit_x(r[0]), above];
    }
    let (right, left) = (r[0] + r[2] + m, r[0] - m - pw);
    if right + pw <= win[0] - m {
        return [right, fit_y(r[1])];
    }
    if left >= m {
        return [left, fit_y(r[1])];
    }
    // Over the place: its bottom-left corner inside it, else the window's edge.
    [fit_x(r[0] + m), fit_y(r[1] + r[3] - ph - m)]
}

/// The native window's CGWindowID (0: none yet), set by `main.rs` from `App::on_window`.
static WINDOW: AtomicU32 = AtomicU32::new(0);

pub fn set_window(number: Option<u32>) {
    WINDOW.store(number.unwrap_or(0), Ordering::Relaxed);
}

/// What one annotation points at.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Target {
    /// "button", "Orchestrator feed item", "free rectangle", …
    pub kind: String,
    /// Its visible text (or label), cut to a few hundred characters.
    pub text: String,
    /// The key of the picked element, when it has one.
    pub key: Option<String>,
    /// The meaningful keys from the window down to it (`dispatch-pane › feed-e1 › feed-e1-e2`).
    pub chain: Vec<String>,
    /// Sidebar, main pane, inspector, artifact panel, …
    pub area: String,
    /// "agent board", "thread board-3": ids the keys mention that the app knows.
    pub ids: Vec<String>,
    /// Window points, `[x, y, w, h]`.
    pub rect: [f32; 4],
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Mark {
    pub note: String,
    /// A question to answer (the note box's Ask), not a change to make.
    pub ask: bool,
    /// The view it was made on, for its question's pin ([`ask::Ask::screen`]).
    pub screen: Option<View>,
    pub target: Target,
    /// The view it was made on ([`view_label`]).
    pub view: String,
    /// Its screenshot: an index into `Markup::shots`.
    pub shot: usize,
}

/// One screenshot and the pins on it (the marks whose `shot` is its index).
#[derive(Clone, Debug, PartialEq)]
pub struct Shot {
    pub view: String,
    /// The PNG, or why there is none; `None` while it is being taken.
    pub image: Option<Result<Vec<u8>, String>>,
    /// More pins may join it: still picking on the same view, nothing scrolled since.
    pub open: bool,
}

/// The note box's screenshot being taken: a frame without the bar, note box and highlight first.
#[derive(Clone, Debug, PartialEq)]
pub struct Capture {
    /// When the chrome has faded and the capture runs.
    pub at: Option<f64>,
    /// The capture is under way (off the UI thread).
    pub running: bool,
}

/// How the note box's outline finds its target again while it is open.
#[derive(Clone, Debug, Default, PartialEq)]
pub enum Follow {
    /// Stays where it was drawn (a free rectangle with nothing under it to follow).
    #[default]
    Fixed,
    /// The picked element, found again by its key (and, when several share it, its chain).
    Key,
    /// A free rectangle: it moves as the element under its centre does (`path`, whose `rect` was
    /// `at` when the rectangle was drawn), so it rides the scroll container it was drawn in.
    Region { path: String, at: [f32; 4] },
}

/// The note box: what it is for (its text is `Markup::note`). All of it but `live` and `gone`
/// is frozen when the box opens, from the UI as it was then: what the user marked is what is sent.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Editing {
    pub target: Target,
    /// The view (with its open panels) when it was picked ([`view_label`]).
    pub view: String,
    pub screen: Option<View>,
    /// The screenshot taken as the box opened (`None` while it is being taken), with the
    /// target's outline and pin and without the box.
    pub image: Option<Result<Vec<u8>, String>>,
    pub follow: Follow,
    /// Where the target is now: the outline, pin and note box are drawn here. Its last place
    /// when it is `gone`.
    pub live: [f32; 4],
    /// The target is no longer found (a keyed element that left, or scrolled out of view).
    pub gone: bool,
}

impl Editing {
    pub fn new(target: Target) -> Self {
        Editing { live: target.rect, target, ..Default::default() }
    }

    /// The target's place in the elements of the last frame; `None` when it is gone.
    pub fn followed(&self, elements: &[ElementInfo]) -> Option<[f32; 4]> {
        let visible = |e: &&ElementInfo| shown(e) && e.visible[2] > 0.0 && e.visible[3] > 0.0;
        match &self.follow {
            Follow::Fixed => Some(self.live),
            Follow::Key => {
                let key = self.target.key.as_deref()?;
                let same: Vec<&ElementInfo> = elements.iter().filter(|e| e.key.as_deref() == Some(key)).collect();
                let by_chain = same.iter().copied().filter(|e| self.target.chain.ends_with(&chain_of(&e.path))).find(visible);
                let found = by_chain.or_else(|| if same.len() == 1 { Some(same[0]).filter(visible) } else { None });
                found.map(|e| e.visible)
            }
            Follow::Region { path, at } => {
                let e = elements.iter().find(|e| &e.path == path).filter(|e| shown(e))?;
                let r = self.target.rect;
                Some([r[0] + e.rect[0] - at[0], r[1] + e.rect[1] - at[1], r[2], r[3]])
            }
        }
    }
}

#[derive(Clone, Debug, PartialEq)]
pub enum Send {
    /// Waiting for the last screenshot.
    Waiting,
    /// `dispatch.send` is under way.
    Sending,
}

#[derive(Clone, Default)]
pub struct Markup {
    /// The mode is on: the bar shows (picking, or using the app with a draft of pins).
    pub on: bool,
    /// The catcher takes clicks and drags (else the app is used as usual).
    pub picking: bool,
    /// ⌥ is held while picking: the catcher is lifted so clicks reach the app.
    pub passthrough: bool,
    /// The modifiers held now (from `on_modifiers`), for clicks that read them (⌘-click on an artifact card).
    pub held: rune::Mods,
    pub hover: Option<Target>,
    /// The pointer's last place over the catcher (window points).
    pub pointer: Option<[f32; 2]>,
    /// The path of the scroll viewport under the pointer: the catcher hands it the wheel.
    pub viewport: Option<String>,
    /// A drag in progress: start and current point.
    pub drag: Option<([f32; 2], [f32; 2])>,
    pub marks: Vec<Mark>,
    pub shots: Vec<Shot>,
    pub capture: Option<Capture>,
    /// Bumped when the mode ends: a screenshot of an earlier draft that lands late is dropped.
    pub session: u64,
    pub editing: Option<Editing>,
    /// The note box's text.
    pub note: TextEdit,
    /// The note box is in Ask mode: the note is a question, sent at once and answered at its pin.
    pub ask: bool,
    /// Questions sent, with their pins and answers ([`ask`]); they outlive the mode.
    pub asks: Vec<ask::Ask>,
    /// Discard with unsent notes: the bar asks before throwing them away.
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
    ("nav-dispatch", "sidebar: Orchestrator row"),
    ("nav-settings", "sidebar: Settings button"),
    ("nav-costs", "sidebar: cost counter"),
    ("nav-", "sidebar: agent row"),
    ("agents", "sidebar: agent list"),
    ("footer", "sidebar footer"),
    ("toolbar", "toolbar"),
    ("feed-day-", "Orchestrator feed: day"),
    ("feed-since", "Orchestrator feed: since you left"),
    ("feed-items", "Orchestrator feed"),
    ("feed-", "Orchestrator feed item"),
    ("item-", "Orchestrator transcript message"),
    ("transcript", "Orchestrator transcript"),
    ("need-", "needs-you item"),
    ("needs", "needs-you strip"),
    ("composer", "composer"),
    ("attachment-", "composer attachment"),
    ("agent-need-", "agent pane: needs-you item"),
    ("agent-digest-", "agent pane: digest item"),
    ("agent-deployment", "agent pane: deployment"),
    ("agent-settings", "agent settings"),
    ("agent-thread", "agent pane: agent thread"),
    ("agent-", "agent pane"),
    ("threads", "agent pane: thread list"),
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

/// The index of the root's child (the window's content, or a layer over it) that `e` is in.
fn layer_of(elements: &[ElementInfo], e: &ElementInfo) -> Option<usize> {
    let mut at = e.parent?;
    let mut i = elements.iter().position(|x| std::ptr::eq(x, e))?;
    while let Some(up) = elements[at].parent {
        i = at;
        at = up;
    }
    Some(i)
}

/// The index of the deepest element under `(x, y)` in the topmost layer drawn there. Layers are
/// the root's children in paint order: the window's content first, then sheets, dialogs, the
/// lightbox and popovers over it. Depth alone would let the content under a modal win, as its
/// elements sit deeper than the modal's.
pub fn under(elements: &[ElementInfo], x: f32, y: f32) -> Option<usize> {
    let hits: Vec<usize> = elements.iter().enumerate().filter(|(_, e)| shown(e) && contains(e.visible, x, y)).map(|(i, _)| i).collect();
    let top = hits.iter().filter_map(|&i| layer_of(elements, &elements[i])).max()?;
    hits.into_iter().filter(|&i| layer_of(elements, &elements[i]) == Some(top)).max_by_key(|&i| (depth(&elements[i]), i))
}

/// Whether `e` is in a layer over the window's content (the root's first child).
fn in_modal(elements: &[ElementInfo], e: &ElementInfo) -> bool {
    let first = elements.iter().position(|x| x.parent.is_some_and(|p| elements[p].path == "kit-root") && shown(x));
    layer_of(elements, e).is_some_and(|l| Some(l) != first)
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
/// with `id-` or holding `-id-`. Threads first (their ids hold their agent's).
pub fn ids_in(chain: &[String], agents: &[String], threads: &[String]) -> Vec<String> {
    let mentions = |seg: &str, id: &str| {
        !id.is_empty() && (seg == id || seg.ends_with(&format!("-{id}")) || seg.starts_with(&format!("{id}-")) || seg.contains(&format!("-{id}-")))
    };
    let mut out = Vec::new();
    let mut threads: Vec<&String> = threads.iter().collect();
    threads.sort_by_key(|t| std::cmp::Reverse(t.len()));
    for (what, ids) in [("thread", threads), ("agent", agents.iter().collect())] {
        for id in ids {
            let label = format!("{what} {id}");
            if chain.iter().any(|s| mentions(s, id)) && !out.contains(&label) {
                out.push(label);
            }
        }
    }
    out
}

/// What the app knows to name: agent ids and thread ids.
fn known_ids(s: &App) -> (Vec<String>, Vec<String>) {
    let mut agents: Vec<String> = s.status.as_ref().map(|st| st.agents.iter().map(|c| c.agent_id.clone()).collect()).unwrap_or_default();
    let mut threads = Vec::new();
    for (id, c) in &s.agents {
        if !agents.contains(id) {
            agents.push(id.clone());
        }
        threads.push(c.thread.id.clone());
        threads.extend(c.work_threads.iter().map(|t| t.id.clone()));
    }
    threads.extend(s.activity.iter().map(|a| a.thread_id.clone()));
    if let Some(t) = &s.thread {
        threads.push(t.id.clone());
    }
    agents.sort();
    agents.dedup();
    threads.sort();
    threads.dedup();
    (agents, threads)
}

/// The element under `(x, y)` worth annotating: the deepest one drawn there, or the nearest
/// ancestor with an interactive role or a key of the app's. A text inside a huge keyed block
/// (a paragraph of a long reply) still picks the block, with the paragraph's words in `text`.
pub fn pick(elements: &[ElementInfo], x: f32, y: f32, agents: &[String], threads: &[String]) -> Option<Target> {
    let deepest = under(elements, x, y)?;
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
    let mut chain = chain_of(&e.path);
    if in_modal(elements, e) {
        // Name the surface: `modal › dialog › dialog-d1-layer › …`.
        let area = area_of(&e.path);
        let mut head = vec!["modal".to_string()];
        if area != "window" {
            head.push(area);
        }
        chain.splice(0..0, head);
    }
    let mut text = text_in(elements, e);
    let under = &elements[deepest];
    if chosen != Some(deepest)
        && let Some(t) = under.text.as_deref().map(one_line).filter(|t| !t.is_empty())
        && text.chars().count() > 120
    {
        text = format!("{} (pointer on: “{}”)", cut(&text, 200), cut(&t, 120));
    }
    let ids = ids_in(&chain, agents, threads);
    Some(Target { kind: kind_of(e, &chain), text, key: e.key.clone().filter(|k| meaningful(k)), area: area_of(&e.path), chain, ids, rect: e.visible })
}

/// A free rectangle: the texts drawn inside it, and the deepest part of the UI holding it all.
pub fn region(elements: &[ElementInfo], r: [f32; 4], agents: &[String], threads: &[String]) -> Target {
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
        ids: ids_in(&keys, agents, threads),
        chain,
        rect: r,
    }
}

// ------------------------------------------------------------------ the message

/// Where the user is: the view, and the thread or artifact open beside it.
pub fn view_label(s: &App) -> String {
    let agent = |id: &str| {
        let name = s.status.as_ref().and_then(|st| st.agents.iter().find(|c| c.agent_id == id)).map(|c| c.name.clone());
        let name = name.or_else(|| s.agents.get(id).map(|c| c.agent.name.clone()));
        match name {
            Some(n) if n != id => format!("“{n}” ({id})"),
            _ => id.to_string(),
        }
    };
    let mut v = match &s.view {
        View::Dispatch if s.feed.transcript => "Orchestrator (transcript)".to_string(),
        View::Dispatch => "Orchestrator (feed)".to_string(),
        View::Agent(id) => format!("agent {}", agent(id)),
        View::AgentSettings(id) => format!("agent settings of {}", agent(id)),
        View::Settings => "Settings".to_string(),
        View::Costs => "Costs".to_string(),
        View::Characters(id) => format!("characters of {}", agent(id)),
    };
    if let Some(t) = &s.thread
        && s.inspector.is_open()
    {
        v.push_str(&format!("; thread {} open in the inspector", t.id));
    }
    if let Some(p) = &s.artifacts.panel {
        let id = p.target.as_ref().map(|t| format!(" ({}/{})", t.agent_id, t.id)).unwrap_or_default();
        v.push_str(&format!("; artifact panel open: “{}”{id}", p.title()));
    }
    v
}

fn bounds(r: [f32; 4]) -> String {
    format!("x {}, y {}, w {}, h {}", r[0].round(), r[1].round(), r[2].round(), r[3].round())
}

/// The message the agent gets (without the `/to <agent>` that addresses it).
/// `shots`: each screenshot taken (`Ok`) or why not, in order; the taken ones are attached in
/// that order. With more than one, each annotation names its own.
pub fn message(marks: &[Mark], window: [f32; 2], shots: &[Result<(), String>]) -> String {
    let n = marks.len();
    let q = marks.iter().filter(|m| m.ask).count();
    let mut out = match (q, n) {
        (0, _) => format!(
            "UI annotations from the Helm app ({n}): the user marked {} in Helm's own UI to fix or change.\n",
            if n == 1 { "one place" } else { "these places" }
        ),
        (q, n) if q == n => format!(
            "UI question from the Helm app: the user asks about {} in Helm's own UI.\n\
             Answer the question{} in your reply: explain how it works (read the code as needed). Don't change code or start work for it.\n\
             The Helm app shows your reply at the pin.\n",
            if n == 1 { "one place" } else { "these places" },
            if q == 1 { "" } else { "s" }
        ),
        (q, n) => format!(
            "UI annotations from the Helm app ({n}): the user marked these places in Helm's own UI: {} to fix or change, and {q} question{} (marked Question).\n\
             Answer the question{} in your reply, without changing code for {}; the Helm app shows your reply at {} pin{}.\n",
            n - q,
            if q == 1 { "" } else { "s" },
            if q == 1 { "" } else { "s" },
            if q == 1 { "it" } else { "them" },
            if q == 1 { "its" } else { "their" },
            if q == 1 { "" } else { "s" },
        ),
    };
    out.push_str(&format!("Window {}×{} points; bounds are window points from its top left.\n", window[0].round(), window[1].round()));
    let taken = shots.iter().filter(|s| s.is_ok()).count();
    let mut why: Vec<&str> = shots.iter().filter_map(|s| s.as_ref().err().map(String::as_str)).collect();
    why.dedup();
    match (taken, shots.len()) {
        (0, _) if why.is_empty() => out.push_str("No screenshot.\n"),
        (0, _) => out.push_str(&format!("No screenshot: {}.\n", why.join("; "))),
        (1, 1) => out.push_str("The attached screenshot shows the window with each annotation's numbered pin and red outline.\n"),
        (1, _) => out.push_str("The attached screenshot shows the window with its annotations' numbered pins and red outlines; each annotation names its screenshot.\n"),
        (k, _) => out.push_str(&format!(
            "The {k} attached screenshots show the window as it was when the annotations were made, with their numbered pins and red outlines; each annotation names its screenshot.\n"
        )),
    }
    // Attached image number of each shot (1-based), or why it has none.
    let mut next = 0;
    let numbered: Vec<Result<usize, String>> = shots
        .iter()
        .map(|s| match s {
            Ok(()) => {
                next += 1;
                Ok(next)
            }
            Err(e) => Err(e.clone()),
        })
        .collect();
    for (i, m) in marks.iter().enumerate() {
        let t = &m.target;
        let tag = if m.ask { "Question: " } else { "" };
        out.push_str(&format!("\n{}. {tag}{}\n", i + 1, m.note.trim().replace('\n', "\n   ")));
        out.push_str(&format!("   View: {}\n", m.view));
        if shots.len() > 1 {
            match numbered.get(m.shot) {
                Some(Ok(n)) => out.push_str(&format!("   Screenshot: {n} of {taken}\n")),
                Some(Err(e)) => out.push_str(&format!("   Screenshot: none ({e})\n")),
                None => out.push_str("   Screenshot: none\n"),
            }
        }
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

/// The confirmation of a message with questions: where the answer shows.
pub fn ask_sent_text(questions: usize, n: usize, created: bool) -> String {
    let what = match (questions, n) {
        (1, 1) => "your question".to_string(),
        (q, n) if q == n => format!("your {q} questions"),
        (1, n) => format!("your question and {} annotation{}", n - 1, if n == 2 { "" } else { "s" }),
        (q, n) => format!("your {q} questions and {} annotation{}", n - q, if n - q == 1 { "" } else { "s" }),
    };
    let to = if created { "a new Helm agent" } else { "Helm" };
    format!("Asked {to} {what}; the answer shows at the pin")
}

/// The confirmation.
pub fn sent_text(n: usize, created: bool) -> String {
    let what = if n == 1 { "1 annotation".to_string() } else { format!("{n} annotations") };
    if created { format!("Created a Helm agent and sent {what}") } else { format!("Sent {what} to Helm") }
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

pub(crate) fn encode_png(w: u32, h: u32, rgba: &[u8]) -> Result<Vec<u8>, String> {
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

impl Markup {
    /// A screenshot is being taken, or the message is on its way: input waits.
    pub fn busy(&self) -> bool {
        self.capture.is_some() || self.send.is_some()
    }

    /// The catcher covers the window and takes clicks (picking without ⌥, or a screenshot).
    pub fn catching(&self) -> bool {
        self.on && ((self.picking && !self.passthrough) || self.capture.is_some())
    }

    /// No more pins join the current screenshot: the page may have moved under them.
    fn close_shots(&mut self) {
        for s in &mut self.shots {
            s.open = false;
        }
    }

    /// Whether mark `i`'s pin is drawn: its shot is still open, on the view now shown.
    pub fn pinned(&self, i: usize, view: &str) -> bool {
        self.marks.get(i).and_then(|m| self.shots.get(m.shot)).is_some_and(|s| s.open && s.view == view)
    }
}

impl App {
    /// ⇧⌘A: start picking (from off, or from using the app with a draft: the next pick adds to
    /// it). Picking with nothing pinned yet, it leaves; with a draft it never drops or disarms
    /// (Esc and the bar do that).
    pub fn markup_toggle(&mut self) {
        if !self.markup.on {
            let (note, session, asks) = (self.markup.sent_note.take(), self.markup.session, std::mem::take(&mut self.markup.asks));
            self.markup = Markup { on: true, picking: true, sent_note: note, session, asks, ..Default::default() };
        } else if self.markup.picking && self.markup.marks.is_empty() && self.markup.editing.is_none() {
            self.markup_stop_picking();
        } else {
            self.markup_start_picking();
        }
    }

    /// Annotate (the bar) or ⇧⌘A while using the app: pick again.
    pub fn markup_start_picking(&mut self) {
        if !self.markup.on {
            return self.markup_toggle();
        }
        if self.markup.busy() {
            return;
        }
        let m = &mut self.markup;
        m.picking = true;
        m.passthrough = false;
        m.confirm_discard = false;
        m.error = None;
    }

    /// Back to using the app with the pins kept; out of the mode when there are none.
    pub fn markup_stop_picking(&mut self) {
        if self.markup.busy() {
            return;
        }
        if self.markup.marks.is_empty() {
            return self.markup_exit();
        }
        let m = &mut self.markup;
        m.picking = false;
        m.passthrough = false;
        m.editing = None;
        m.hover = None;
        m.drag = None;
        m.confirm_discard = false;
        m.close_shots();
    }

    /// Esc: cancel the discard question, else close the note box, else stop picking, else ask
    /// whether to discard the draft. It never throws notes away without that question.
    pub fn markup_escape(&mut self) -> bool {
        let m = &mut self.markup;
        if !m.on {
            return false;
        }
        if m.busy() {
            return true;
        }
        if m.confirm_discard {
            m.confirm_discard = false;
        } else if m.editing.is_some() {
            m.editing = None;
        } else if m.picking {
            self.markup_stop_picking();
        } else if !m.marks.is_empty() {
            m.confirm_discard = true;
        } else {
            return false;
        }
        true
    }

    /// Discard (the bar): asks first.
    pub fn markup_discard(&mut self) {
        if self.markup.marks.is_empty() {
            self.markup_exit();
        } else {
            self.markup.confirm_discard = true;
        }
    }

    pub fn markup_exit(&mut self) {
        let (note, session, asks) = (self.markup.sent_note.take(), self.markup.session + 1, std::mem::take(&mut self.markup.asks));
        self.markup = Markup { sent_note: note, session, asks, ..Default::default() };
    }

    /// A pick or a drag ends: the note box opens, and its target is frozen right now, with its
    /// screenshot (taken once the box has faded out of the frame, [`Self::markup_poll`]) and the
    /// view it is on. Later changes to the UI move the outline, never what is sent.
    fn markup_pick(&mut self, target: Target, follow: Follow) {
        let (view, screen) = (view_label(self), Some(self.view.clone()));
        let m = &mut self.markup;
        m.confirm_discard = false;
        m.error = None;
        m.hover = None;
        m.note = TextEdit::new("");
        m.note.focused = true;
        m.ask = false;
        m.editing = Some(Editing { view, screen, follow, ..Editing::new(target) });
        m.capture = Some(Capture { at: None, running: false });
    }

    /// Enter in the note box: the note becomes a numbered annotation with the target and screenshot
    /// frozen when the box opened (each annotation keeps its own). Picking stops (one pin is the
    /// common case): ⇧⌘A or "Add another" picks the next. Its shot is closed: the app is used
    /// from here and may move, so the pin is not drawn again (it is in the screenshot).
    pub fn markup_add(&mut self) {
        let m = &mut self.markup;
        if m.editing.is_none() {
            return;
        }
        let note = m.note.text.trim().to_string();
        if note.is_empty() || m.capture.is_some() {
            return;
        }
        let Some(e) = m.editing.take() else { return };
        m.note = TextEdit::new("");
        m.close_shots();
        let image = e.image.unwrap_or_else(|| Err("the screenshot was not taken".into()));
        m.shots.push(Shot { view: e.view.clone(), image: Some(image), open: false });
        let shot = m.shots.len() - 1;
        let ask = std::mem::take(&mut m.ask);
        m.marks.push(Mark { note, ask, screen: e.screen, target: e.target, view: e.view, shot });
        m.picking = false;
        m.passthrough = false;
        m.hover = None;
        m.drag = None;
        m.confirm_discard = false;
    }

    /// Undo: drop mark `i`; its screenshot goes with it. The other annotations keep theirs.
    pub fn markup_remove(&mut self, i: usize) {
        let m = &mut self.markup;
        if i >= m.marks.len() || m.busy() {
            return;
        }
        let shot = m.marks.remove(i).shot;
        if !m.marks.iter().any(|mk| mk.shot == shot) {
            m.shots.remove(shot);
            for mk in &mut m.marks {
                if mk.shot > shot {
                    mk.shot -= 1;
                }
            }
        }
        if m.marks.is_empty() && !m.picking {
            self.markup_exit();
        }
    }

    /// ↩ in the note box, or its Add / Ask: a note joins the draft; a question goes at once,
    /// with the draft (one message, one answer).
    pub fn markup_submit(&mut self) {
        if self.markup.ask { self.markup_send() } else { self.markup_add() }
    }

    /// ⌘↩ or Send: add the note being written, then send everything once the screenshots are in.
    pub fn markup_send(&mut self) {
        self.markup_add();
        let connected = self.client.is_some() && self.connected();
        let m = &mut self.markup;
        if m.marks.is_empty() || m.send.is_some() {
            return;
        }
        m.editing = None;
        m.hover = None;
        m.drag = None;
        m.confirm_discard = false;
        m.error = None;
        if !connected {
            m.error = Some("Not connected to helmd".into());
            return;
        }
        if m.capture.is_some() {
            m.send = Some(Send::Waiting);
        } else {
            self.markup_deliver();
        }
    }

    /// Every frame (`main.rs` `poll`): a screenshot once the pins-only frame is up, the sent note.
    pub fn markup_poll(&mut self, now: f64, tx: &mut Tx) -> bool {
        let changed = crate::notice::tick(&mut self.markup.sent_note, now, tx);
        self.markup_keep_draft(now, tx);
        self.markup_follow(tx);
        let Some(c) = self.markup.capture.clone() else { return changed };
        if c.running {
            return changed;
        }
        let Some(at) = c.at else {
            // Long enough for the bar's and note box's exit fades to finish.
            let due = now + 0.4;
            self.markup.capture = Some(Capture { at: Some(due), ..c });
            tx.wake_at(due);
            return true;
        };
        if now + 1e-3 < at {
            tx.wake_at(at);
            return changed;
        }
        self.markup.capture = Some(Capture { running: true, ..c.clone() });
        let session = self.markup.session;
        match self.client.as_ref() {
            // Off the UI thread: a capture can take a few hundred milliseconds.
            Some(client) => {
                let client = client.clone();
                std::thread::spawn(move || {
                    let image = capture();
                    client.post(Box::new(move |s: &mut App, _: &mut Tx| s.markup_captured(session, image)));
                });
            }
            None => self.markup_captured(session, capture()),
        }
        true
    }

    /// Keep the draft on disk (`draft.rs`): written `SAVE_DEBOUNCE` after the last edit, deleted
    /// when it ends (sent, discarded, cancelled).
    fn markup_keep_draft(&mut self, now: f64, tx: &mut Tx) {
        if self.reload.markup_path.is_none() {
            return;
        }
        let sig = self.markup.draft_signature();
        let r = &mut self.reload;
        if sig != r.markup_seen {
            r.markup_seen = sig;
            r.markup_changed_at = now;
        }
        if sig == r.markup_saved {
            return;
        }
        let due = r.markup_changed_at + draft::SAVE_DEBOUNCE;
        if now + 1e-3 < due {
            tx.wake_at(due);
        } else {
            self.save_markup_draft();
        }
    }

    /// While the note box is open: where its target is now (the outline, pin and box move with
    /// it), read from the last frame. Only `live` and `gone` change; what is sent does not.
    fn markup_follow(&mut self, tx: &mut Tx) {
        let m = &self.markup;
        if m.capture.is_some() || m.editing.as_ref().is_none_or(|e| e.follow == Follow::Fixed) {
            return;
        }
        let session = m.session;
        tx.read_elements(move |s: &mut App, elements, _| {
            if s.markup.session != session || s.markup.capture.is_some() {
                return;
            }
            let Some(e) = s.markup.editing.as_mut() else { return };
            let now = e.followed(elements);
            let (live, gone) = (now.unwrap_or(e.live), now.is_none());
            if (e.live, e.gone) != (live, gone) {
                (e.live, e.gone) = (live, gone);
            }
        });
    }

    /// The box's screenshot is in (or not): keep it with the frozen target, and open the box.
    pub fn markup_captured(&mut self, session: u64, image: Result<Vec<u8>, String>) {
        let m = &mut self.markup;
        if m.session != session {
            return;
        }
        m.capture = None;
        if let Some(e) = m.editing.as_mut() {
            e.image = Some(image);
        }
        if m.send == Some(Send::Waiting) {
            self.markup_deliver();
        }
    }

    /// Send the message with every screenshot taken.
    pub fn markup_deliver(&mut self) {
        let m = &mut self.markup;
        m.send = Some(Send::Sending);
        let marks = m.marks.clone();
        let mut images = Vec::new();
        let mut shots = Vec::new();
        for s in &m.shots {
            match &s.image {
                Some(Ok(png)) => {
                    let name = format!("helm-annotations-{}.png", images.len() + 1);
                    images.push(json!({ "mimeType": "image/png", "data": crate::attach::base64(png), "name": name }));
                    shots.push(Ok(()));
                }
                Some(Err(why)) => shots.push(Err(why.clone())),
                None => shots.push(Err("the screenshot was not taken".into())),
            }
        }
        let text = message(&marks, m.window, &shots);
        let n = marks.len();
        let session = m.session;
        // Questions: the message gets an id of ours, and each question a pin that waits for the
        // reply to it (`markup/ask.rs`).
        let asks: Vec<ask::Ask> = match marks.iter().any(|mk| mk.ask) {
            false => Vec::new(),
            true => {
                let id = ask::new_id();
                let first = marks.iter().filter(|mk| mk.ask).count() == 1;
                marks
                    .iter()
                    .enumerate()
                    .filter(|(_, mk)| mk.ask)
                    .map(|(i, mk)| ask::Ask {
                        n: i + 1,
                        target: mk.target.clone(),
                        screen: mk.screen.clone(),
                        turns: vec![(id.clone(), mk.note.clone())],
                        open: first,
                        ..Default::default()
                    })
                    .collect()
            }
        };
        // To the Helm agent; one is created first when there is none (`markup/agent.rs`).
        self.with_helm_agent(move |s, got| {
            if s.markup.session != session {
                return;
            }
            match got {
                Ok((id, created)) => s.markup_post(&id, text, images, n, created, asks),
                Err(why) => s.markup_failed(&why),
            }
        });
    }

    /// The Helm agent's id (and whether it was just created), for what the app sends Helm about
    /// itself (annotations, crash reports, `crash.rs`): the one `agent::find` picks from
    /// `agent.list`, else a new one through `agent.create`. Err: why not, for the user.
    pub fn with_helm_agent(&mut self, then: impl FnOnce(&mut App, Result<(String, bool), String>) + std::marker::Send + 'static) {
        self.call("agent.list", json!({ "includeArchived": true }), move |s, _, reply| {
            let agents: Vec<_> = match reply {
                Ok(v) => {
                    serde_json::from_value::<crate::protocol::AgentListResult>(v).unwrap_or_default().agents.into_iter().map(|c| c.agent).collect()
                }
                Err(e) => return then(s, Err(e.message)),
            };
            match agent::find(&agents, agent::is_checkout).map(|c| c.id.clone()) {
                Some(id) => then(s, Ok((id, false))),
                None => {
                    let params = agent::create_params(&agent::free_name(&agents), agent::local_checkout(agent::is_checkout).as_deref());
                    s.call("agent.create", params, move |s, _, reply| match reply {
                        Ok(v) => {
                            let id = v["agent"]["id"].as_str().unwrap_or(agent::HANDLE).to_string();
                            s.refresh_roster();
                            then(s, Ok((id, true)));
                        }
                        Err(e) => then(s, Err(format!("could not create a Helm agent: {}", e.message))),
                    });
                }
            }
        });
    }

    /// `/to <agent>` with the message and screenshots, through `dispatch.send`.
    /// With questions, under their message id, so the reply is their answer.
    fn markup_post(&mut self, agent: &str, text: String, images: Vec<Value>, n: usize, created: bool, mut asks: Vec<ask::Ask>) {
        let mut params = json!({ "text": format!("/to {agent} {text}") });
        if !images.is_empty() {
            params["images"] = Value::from(images);
        }
        if let Some(a) = asks.first() {
            params["messageId"] = Value::from(a.id());
        }
        for a in &mut asks {
            a.agent = agent.to_string();
        }
        let session = self.markup.session;
        self.call("dispatch.send", params, move |s, _, reply| match reply {
            Ok(_) => {
                s.markup_exit();
                let text = if asks.is_empty() { sent_text(n, created) } else { ask_sent_text(asks.len(), n, created) };
                s.markup.sent_note = Some(Notice::success(text));
                s.markup.asks.extend(asks);
                s.read_dispatch();
            }
            Err(e) if s.markup.session == session => s.markup_failed(&e.message),
            Err(_) => {}
        });
    }

    fn markup_failed(&mut self, why: &str) {
        self.markup.send = None;
        self.markup.error = Some(format!("Not sent: {why}"));
    }

    fn markup_hover(&mut self, x: f32, y: f32, tx: &mut Tx) {
        self.markup.pointer = Some([x, y]);
        if self.markup.busy() || self.markup.drag.is_some() {
            return;
        }
        // With the box open it only keeps the viewport a wheel scrolls up to date.
        self.markup_rehover(tx);
    }

    /// What is under the pointer now: the highlight, and the viewport a wheel there scrolls.
    fn markup_rehover(&mut self, tx: &mut Tx) {
        let Some([x, y]) = self.markup.pointer else { return };
        let (agents, threads) = known_ids(self);
        tx.read_elements(move |s: &mut App, elements, _| {
            s.markup.window = window_size(elements);
            s.markup.viewport = scroller_at(elements, x, y);
            if !s.markup.catching() || s.markup.editing.is_some() || s.markup.busy() {
                return;
            }
            let t = pick(elements, x, y, &agents, &threads);
            if s.markup.hover != t {
                s.markup.hover = t;
            }
        });
    }

    /// A wheel over the catcher: it scrolls the app (false: not taken), which ends the shot. The
    /// page holds still while a screenshot is taken; with the note box open it scrolls and the
    /// outline follows its target ([`Editing::followed`]).
    fn markup_wheel(&mut self, tx: &mut Tx) -> bool {
        if self.markup.busy() {
            return true;
        }
        self.markup.close_shots();
        self.markup_rehover(tx);
        false
    }

    fn markup_drag(&mut self, d: &mut Drag, tx: &mut Tx) {
        if self.markup.busy() || !self.markup.picking {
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
                let (agents, threads) = known_ids(self);
                match dragged {
                    Some((a, b)) => {
                        let r = rect_of(a, b);
                        tx.read_elements(move |s: &mut App, elements, _| {
                            s.markup.window = window_size(elements);
                            let follow = region_anchor(elements, r);
                            s.markup_pick(region(elements, r, &agents, &threads), follow);
                        });
                    }
                    None => {
                        tx.read_elements(move |s: &mut App, elements, _| {
                            s.markup.window = window_size(elements);
                            if let Some(t) = pick(elements, p[0], p[1], &agents, &threads) {
                                let follow = if t.key.is_some() { Follow::Key } else { Follow::Fixed };
                                s.markup_pick(t, follow);
                            }
                        });
                    }
                }
            }
        }
    }
}

/// What a free rectangle follows: the element under its centre.
fn region_anchor(elements: &[ElementInfo], r: [f32; 4]) -> Follow {
    match under(elements, r[0] + r[2] / 2.0, r[1] + r[3] / 2.0) {
        Some(i) => Follow::Region { path: elements[i].path.clone(), at: elements[i].rect },
        None => Follow::Fixed,
    }
}

/// The path of the innermost scroll viewport under `(x, y)` (our own layer aside).
pub fn scroller_at(elements: &[ElementInfo], x: f32, y: f32) -> Option<String> {
    let deepest = under(elements, x, y)?;
    let mut at = Some(deepest);
    while let Some(i) = at {
        let e = &elements[i];
        if e.scroll_axes[0] || e.scroll_axes[1] {
            return Some(e.path.clone());
        }
        at = e.parent;
    }
    None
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
        return s.markup_escape();
    }
    false
}

/// `main.rs` `on_key` while the mode is on: ⌘↩ sends (while picking, or with a draft), Esc
/// steps back (see [`App::markup_escape`]). True when taken; other keys stay the app's.
pub fn on_key(s: &mut App, ev: &rune::KeyEvent) -> bool {
    if !s.markup.on {
        return false;
    }
    if ev.key == rune::Key::Enter && ev.mods.cmd && (s.markup.picking || !s.markup.marks.is_empty()) {
        s.markup_send();
        return true;
    }
    if ev.key == rune::Key::Escape {
        return s.markup_escape();
    }
    false
}

/// `main.rs` `on_modifiers`: holding ⌥ alone while picking lifts the catcher (not while a note
/// is written, where ⌥ types characters).
pub fn on_modifiers(s: &mut App, mods: rune::Mods) {
    let m = &mut s.markup;
    m.held = mods;
    let through = m.on && m.picking && m.editing.is_none() && mods.alt && !mods.cmd && !mods.ctrl;
    if through == m.passthrough {
        return;
    }
    m.passthrough = through;
    if through {
        m.hover = None;
        m.drag = None;
        m.close_shots();
    }
}

/// Whether a key is ⇧⌘A.
pub fn is_toggle(ev: &rune::KeyEvent) -> bool {
    ev.is_command('a') && ev.mods.shift && !ev.mods.alt
}

// ------------------------------------------------------------------ drawing

fn outline(key: String, r: [f32; 4], color: rune::Color, fill: rune::Color) -> El {
    el().key(key).absolute(r[0] - 2.0, r[1] - 2.0).size(r[2] + 4.0, r[3] + 4.0).radius(4.0).border(2.0, color).fill(fill).inert().a11y_hidden()
}

fn badge(key: String, n: usize, k: &Kit) -> El {
    col()
        .key(key)
        .size(20.0, 20.0)
        .radius(10.0)
        .fill(accent(k))
        .border(1.5, rune::oklch(0.99, 0.0, 0.0))
        .center()
        .child(text(n.to_string()).font(k.ty.small_medium).color(rune::oklch(0.99, 0.0, 0.0)))
}

fn pin(key: String, n: usize, x: f32, y: f32, k: &Kit) -> El {
    badge(key, n, k).absolute((x - 9.0).max(2.0), (y - 9.0).max(2.0)).shadow(1.0, 4.0, rune::oklcha(0.0, 0.0, 0.0, 0.35)).inert()
}

fn accent(_: &Kit) -> rune::Color {
    rune::oklch(0.62, 0.21, 25.0)
}

fn small(label: &str, variant: ButtonVariant) -> Button {
    Button::new(label.to_string()).variant(variant).control_size(ControlSize::Small)
}

/// A pen drawing a line: the toolbar's Annotate UI button.
static PEN: rune::Icon = rune::Icon {
    name: "helm-annotate",
    view: 16.0,
    body: r#"<path d="M10.5 3.5L12.5 5.5L6 12H4V10L10.5 3.5Z" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round"/><path d="M9 13H12.5" stroke="currentColor" stroke-width="1.2" stroke-linecap="round"/>"#,
};

/// The toolbar's Annotate UI button (every view, `view.rs`): ⇧⌘A's toggle.
pub fn toolbar_button(s: &App, k: &Kit) -> El {
    IconButton::new(&PEN)
        .variant(IconButtonVariant::GhostMuted)
        .expanded(s.markup.on)
        .label("Annotate UI")
        .help("Annotate UI (⇧⌘A)")
        .on_press(|s: &mut App| s.markup_toggle())
        .build(k)
        .key("toolbar-annotate")
}

/// One of the app's `rune_kit::Dialog` sheets, or the lightbox's `Preview`, is up: an `El::modal`
/// that makes everything else inert, our own layer too unless it is a modal over it.
pub fn modal_open(s: &App) -> bool {
    !s.dispatch.dialogs.is_empty()
        || s.need.as_ref().is_some_and(|p| !p.quiet)
        || s.tasks.sheet.is_some()
        || s.cancel_plan.is_some()
        || s.archive.is_some()
        || s.viewing.is_some()
}

/// The mode's layer, pushed over everything else (`view/mod.rs`).
pub fn layer(s: &App, k: &Kit, _cx: &Cx<App>, out: &mut Vec<El>) {
    let m = &s.markup;
    // Questions' pins and answers, under the mode's own layer (not in a screenshot).
    if m.capture.is_none() && !modal_open(s) {
        ask::layer(s, k, out);
    }
    if !m.on {
        if let Some(n) = &m.sent_note {
            out.push(toast(k, n));
        }
        return;
    }
    let mut items = Vec::new();
    let layer = &mut items;
    let capturing = m.capture.is_some();
    let picking = m.picking && !m.passthrough && !capturing;
    let red = accent(k);
    if m.catching() {
        let mut catcher = el()
            .key(format!("{PREFIX}catcher"))
            .absolute(0.0, 0.0)
            .w_full()
            .h_full()
            .fill(rune::oklcha(0.5, 0.0, 0.0, 0.001))
            .cursor(if capturing { Cursor::Default } else { Cursor::Pointer })
            .on_pointer_move_local(|s: &mut App, p: PointerEvent, tx: &mut Tx| s.markup_hover(p.window_x, p.window_y, tx))
            .on_drag(|s: &mut App, d: &mut Drag, tx: &mut Tx| s.markup_drag(d, tx))
            .on_wheel(|s: &mut App, _, tx: &mut Tx| s.markup_wheel(tx))
            .a11y_hidden();
        // The wheel goes on to the viewport under the pointer, as if the catcher weren't there.
        if let Some(v) = &m.viewport {
            catcher = catcher.wheel_scrolls(v.clone());
        }
        layer.push(catcher);
    }
    let view = view_label(s);
    let pinned: Vec<usize> = (0..m.marks.len()).filter(|&i| m.pinned(i, &view)).collect();
    for &i in &pinned {
        layer.push(outline(format!("{PREFIX}mark-{}", i + 1), m.marks[i].target.rect, red, red.alpha(0.08)));
    }
    if picking {
        if let Some(h) = &m.hover {
            layer.push(outline(format!("{PREFIX}hover"), h.rect, k.c.text_accent, k.c.text_accent.alpha(0.10)));
            layer.push(hover_label(k, h, s.lightbox.window));
        }
        if let Some((a, b)) = m.drag {
            layer.push(outline(format!("{PREFIX}drag"), rect_of(a, b), k.c.text_accent, k.c.text_accent.alpha(0.10)));
        }
    }
    // The box's target, wherever it is now: in its screenshot too, without the box.
    if let Some(e) = &m.editing {
        layer.push(outline(format!("{PREFIX}picked"), e.live, red, red.alpha(0.10)));
    }
    for &i in &pinned {
        let r = m.marks[i].target.rect;
        layer.push(pin(format!("{PREFIX}pin-{}", i + 1), i + 1, r[0], r[1], k));
    }
    if let Some(e) = &m.editing {
        layer.push(pin(format!("{PREFIX}pin-new"), m.marks.len() + 1, e.live[0], e.live[1], k));
        if !capturing {
            layer.push(note_box(s, k, e));
        }
    }
    if !capturing {
        layer.push(bar(s, k));
    }
    // While it takes the pointer or a note, the mode is the window's topmost modal: an open
    // dialog, sheet or lightbox (`El::modal`) would otherwise make our catcher and note box inert,
    // and Esc would dismiss it rather than step back here. Rune traps input in the last modal
    // mounted, and ours is pushed last (`view/mod.rs`).
    if (m.catching() || m.editing.is_some()) && modal_open(s) {
        out.push(el().key(format!("{PREFIX}layer")).absolute(0.0, 0.0).w_full().h_full().children(items).on_key(note_key).modal_trap());
    } else {
        out.extend(items);
    }
}

fn hover_label(k: &Kit, h: &Target, window: [f32; 2]) -> El {
    let label = if h.text.is_empty() { h.kind.clone() } else { format!("{} · {}", h.kind, cut(&h.text, 48)) };
    let y = if h.rect[1] >= 22.0 { h.rect[1] - 22.0 } else { h.rect[1] + h.rect[3] + 4.0 };
    row()
        .key(format!("{PREFIX}hover-label"))
        .absolute(h.rect[0].max(4.0), y)
        // Kept inside the window: a pick near its right edge truncates the label.
        .max_w(if window[0] > 0.0 { (window[0] - h.rect[0].max(4.0) - 4.0).clamp(80.0, 420.0) } else { 420.0 })
        .px(6.0)
        .py(2.0)
        .radius(4.0)
        .fill(k.c.text_accent)
        .child(text(label).font(k.ty.small).color(rune::oklch(0.99, 0.0, 0.0)).truncate().min_w(0.0).shrink())
        .inert()
}

fn note_box(s: &App, k: &Kit, e: &Editing) -> El {
    let r = e.live;
    let win = s.markup.window;
    // The width the window has now (`win_w`): a restored draft carries the size of the window it was
    // saved in, which a hover only refreshes later.
    let w = match (win[0] > 0.0, s.win_w > 0.0) {
        (true, true) => win[0].min(s.win_w),
        (true, false) => win[0],
        // Not measured yet (the first frame): the narrowest window the box fits in, so it cannot run off
        // the right edge of a narrow one; the next frame has the size.
        (false, _) => s.win_w.max(NOTE_W + 2.0 * POP_MARGIN),
    };
    let h = if win[1] > 0.0 { win[1] } else { 760.0 };
    let [x, y] = place_popover(r, [NOTE_W, NOTE_H], [w, h]);
    let ask = s.markup.ask;
    let pick = SegmentedControl::new(&["Change", "Ask"], Some(usize::from(ask)))
        .label("Kind")
        .fit()
        .help(0, "Something to fix or change: joins the draft, sent with ⌘↩")
        .help(1, "A question about how this works: sent now, answered here at the pin; no code changes")
        .on_pick(|s: &mut App, i: usize, _: &mut Tx| s.markup.ask = i == 1)
        .build(k)
        .key(format!("{PREFIX}kind"));
    let field = TextArea::new(&s.markup.note)
        .label(if ask { "Question" } else { "Annotation note" })
        .placeholder(if ask { "What do you want to know about it?" } else { "What's wrong here?" })
        .auto_grow(2, 6)
        .on_edit(|s: &mut App| &mut s.markup.note)
        .on_submit(|s: &mut App, _: &mut Tx| s.markup_submit())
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
        .child(row().w_full().gap(8.0).center_y().child(pick).child(text(what).font(k.ty.small).color(k.c.text_muted).truncate().grow(1.0).shrink()))
        .child(field)
        .children(e.gone.then(|| text("Changed since you marked it").key(format!("{PREFIX}changed")).font(k.ty.small).color(k.c.text_faint)))
        .child(
            row()
                .w_full()
                .gap(6.0)
                .center_y()
                .child(
                    text(if ask { "↩ ask now · Esc" } else { "↩ add · ⌘↩ send all · Esc" })
                        .font(k.ty.small)
                        .color(k.c.text_faint)
                        .grow(1.0)
                        .shrink()
                        .truncate(),
                )
                .child(
                    small(if ask { "Ask" } else { "Add" }, ButtonVariant::Submit)
                        .on_press(|s: &mut App| s.markup_submit())
                        .build(k)
                        .key(format!("{PREFIX}add")),
                ),
        )
}

/// The bar's two lines: what state the mode is in, and how to get out of it.
pub fn bar_text(m: &Markup) -> (String, &'static str) {
    let n = m.marks.len();
    let count = match n {
        0 => "No annotations yet".to_string(),
        1 => "1 annotation".to_string(),
        n => format!("{n} annotations"),
    };
    if m.confirm_discard {
        let what = if n == 1 { "1 unsent annotation".to_string() } else { format!("{n} unsent annotations") };
        return (format!("Discard {what}?"), "Esc keeps them");
    }
    if m.send.is_some() {
        return (format!("Sending {count} to Helm…"), "");
    }
    if !m.picking {
        return (format!("{count} · using the app"), "⇧⌘A or Add another to pick more · ⌘↩ sends · Esc discards");
    }
    if m.passthrough {
        return (format!("{count} · ⌥ held: using the app"), "Release ⌥ to pick again");
    }
    if n == 0 {
        return ("Picking".to_string(), "Click to pick · drag for an area · scroll works · hold ⌥ to use the app · Esc to stop picking");
    }
    (format!("{count} · picking"), "Click to pick · scroll works · hold ⌥ to use the app · Esc to stop picking · ⌘↩ sends")
}

fn bar(s: &App, k: &Kit) -> El {
    let m = &s.markup;
    let n = m.marks.len();
    let (title, hint) = bar_text(m);
    let mut top = row().gap(8.0).center_y();
    let mark = if m.picking && !m.passthrough { accent(k) } else { k.c.text_faint };
    top = top
        .child(text("✎").font(k.ty.small_medium).color(mark))
        .child(text(title).key(format!("{PREFIX}title")).font(k.ty.small_medium).color(k.c.text_base).shrink().truncate());
    // The draft tray: a numbered badge per pin, its note on hover.
    if n > 0 && !m.confirm_discard {
        let mut tray = row().key(format!("{PREFIX}tray")).gap(3.0);
        for (i, mk) in m.marks.iter().enumerate().take(8) {
            tray = tray.child(badge(format!("{PREFIX}chip-{}", i + 1), i + 1, k).help(format!("{} ({})", cut(&mk.note, 120), mk.view)));
        }
        if n > 8 {
            tray = tray.child(text(format!("+{}", n - 8)).font(k.ty.small).color(k.c.text_muted));
        }
        top = top.child(tray);
    }
    if let Some(err) = &m.error {
        top = top.child(text(err.clone()).key(format!("{PREFIX}error")).font(k.ty.small).color(k.c.danger.icon));
    }
    let button =
        |label: &str, variant: ButtonVariant, key: &str, f: fn(&mut App)| small(label, variant).on_press(f).build(k).key(format!("{PREFIX}{key}"));
    if m.confirm_discard {
        top = top.child(button("Keep", ButtonVariant::Ghost, "keep", |s| s.markup.confirm_discard = false)).child(button(
            "Discard",
            ButtonVariant::Danger,
            "discard",
            |s| s.markup_exit(),
        ));
    } else if m.send.is_none() {
        if m.picking && n > 0 {
            top = top.child(button("Undo last", ButtonVariant::Ghost, "undo", |s| s.markup_remove(s.markup.marks.len().saturating_sub(1))));
        }
        if !m.picking {
            top = top.child(
                small("Add another", ButtonVariant::Ghost)
                    .icon(&PEN)
                    .help("Pick another part of the UI")
                    .shortcut("⇧⌘A")
                    .on_press(|s: &mut App| s.markup_start_picking())
                    .build(k)
                    .key(format!("{PREFIX}annotate")),
            );
        }
        if n > 0 {
            top = top.child(button("Send", ButtonVariant::Submit, "send", |s| s.markup_send()));
        }
        if m.picking {
            let label = if n > 0 { "Stop picking" } else { "Cancel" };
            top = top.child(button(label, ButtonVariant::Ghost, "stop", |s| s.markup_stop_picking()));
        } else {
            top = top.child(button("Discard", ButtonVariant::Ghost, "discard-all", |s| s.markup_discard()));
        }
    }
    let mut b = col()
        .key(format!("{PREFIX}bar"))
        .gap(2.0)
        .px(12.0)
        .py(6.0)
        .shrink()
        .radius(10.0)
        .fill(k.c.surface_raised_base)
        .border(1.0, k.c.border_base)
        .shadow(4.0, 16.0, rune::oklcha(0.0, 0.0, 0.0, 0.3))
        .child(top);
    if !hint.is_empty() {
        b = b.child(text(hint).key(format!("{PREFIX}hint")).font(k.ty.small).color(k.c.text_muted).truncate());
    }
    // Top centre, below the title bar, at its natural width while the window has room.
    row().key(format!("{PREFIX}bar-row")).absolute(0.0, 10.0).w_full().px(12.0).center().child(b)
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

pub mod agent;
pub mod ask;
pub mod draft;

#[cfg(test)]
mod tests;
