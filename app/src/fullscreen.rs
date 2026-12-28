//! The artifact panel's document, expanded to the whole window (⇧⌘F, View › Expand,
//! or the panel's expand button). A guided review (`review.rs`) expands the same way: the same
//! keys and buttons toggle `Review::full`, and the window shows `review::full_view` instead.
//!
//! It is the panel, laid out again: the same [`crate::artifacts::body`] in the same
//! [`crate::annotate::document`], under the same find bar and comment bar, in a scroll view
//! with the same key (`artifact-scroll`). So find, the margin comments, the composer's draft and
//! the floating "Comment" work as in the panel, on the same state (`App::find`, `Panel::notes`):
//! nothing is copied in or out. The document reads in a centred column at most [`READ_W`]
//! wide, with the comment margin to its right (at the window's minimum width the
//! cards still sit beside their passages).
//!
//! A title bar replaces the toolbar: the artifact's title, its version (older / newer), the
//! Source toggle and a collapse button (back to the side panel, as ⇧⌘F). Esc closes it outright,
//! side panel and all, back to the feed or the agent pane ([`App::close_full`]), after whatever
//! else wants it first: a focused find field or comment composer, an open find bar (Esc closes
//! it), the image lightbox or a dialog.
//!
//! The scroll position carries over as a fraction of the document: the two layouts wrap the
//! text at different widths, so the same offset in points would land elsewhere. The scroll view
//! reports where it is ([`Seen`]); a toggle notes the fraction and the frame after the new
//! layout reports in, `poll` scrolls there.
//!
//! An open conversation (a thread's or an agent's, in the inspector) expands the same way, with
//! the same keys and button: `OpenThread::full` puts it in the main area, in place of the feed
//! or the agent pane, the sidebar kept, its transcript and composer in a centred column of the
//! feed's width (`view/inspector.rs`). An artifact or review opened from it then sits in the
//! side panel beside it (Esc closes that first, then the conversation). Its scroll position
//! carries over the same way, through `OpenThread::seen_scroll`; at the bottom it stays at the
//! bottom. Esc from it closes the conversation, not back to the panel.
//!
//! It does not enter macOS full screen: that moves the window to its own Space, an animation
//! and a context switch the user did not ask for, and leaving would have to remember whether
//! the window was in full screen before. The window's own ⌃⌘F (or the green button) does it
//! when wanted; the expanded document then fills the screen. Expanded survives ⌘R
//! (`refresh.rs`): the panel reloads its artifact in the expanded layout.

use std::cell::Cell;
use std::rc::Rc;

use rune::{Cx, El, Icon, Key, KeyEvent, ScrollPos, ScrollSpec, Tx, col, el, row, text};
use rune_kit::{Button, ButtonVariant, ControlSize, IconButton, IconButtonVariant, Kit, SegmentedControl};

use crate::artifacts::Panel;
use crate::state::App;

/// The reading column's widest text.
pub const READ_W: f32 = 760.0;
/// The document's padding on either side (as in the panel).
const PAD: f32 = 12.0;
/// The scroll view, in the panel and here.
pub const SCROLL_KEY: &str = "artifact-scroll";

pub(crate) static EXPAND: Icon = Icon {
    name: "helm-expand",
    view: 16.0,
    body: r#"<path d="M9.5 3.5H12.5V6.5M12.5 3.5L9 7M6.5 12.5H3.5V9.5M3.5 12.5L7 9" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
};
static COLLAPSE: Icon = Icon {
    name: "helm-collapse",
    view: 16.0,
    body: r#"<path d="M12.5 6.5H9.5V3.5M9.5 6.5L13 3M3.5 9.5H6.5V12.5M6.5 9.5L3 13" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
};

/// Where the scroll view was last: which layout drew it, and its offset and extent.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct Seen {
    pub full: bool,
    pub offset: f32,
    pub max: f32,
}

#[derive(Default)]
pub struct Full {
    /// The document fills the window.
    pub on: bool,
    /// The scroll view's last report (set from `on_scroll_offset`, which cannot touch state).
    pub seen: Rc<Cell<Seen>>,
    /// A toggle's scroll fraction, for the first frame of the other layout.
    pub restore: Option<f32>,
}

/// Whether the panel shows a document that expands: anything but an image (images have the
/// lightbox). An artifact still loading counts, so ⌘R does not drop back to the panel.
pub fn expandable(p: &Panel) -> bool {
    (p.kind != "image" || crate::picture::takes(p)) && p.kind != "html"
}

/// The (rendered, source) labels of the Source toggle, for kinds that have one.
pub fn source_labels(p: &Panel) -> Option<[&'static str; 2]> {
    p.text.as_ref()?;
    match p.kind.as_str() {
        "markdown" => Some(["Rendered", "Source"]),
        "svg" | "mermaid" => Some(["Drawing", "Source"]),
        _ => None,
    }
}

impl App {
    /// The panel's document is expanded now.
    pub fn is_expanded(&self) -> bool {
        self.artifacts.full.on && self.artifacts.panel.as_ref().is_some_and(expandable)
    }

    /// The open review fills the window now.
    pub fn is_review_expanded(&self) -> bool {
        self.review.as_ref().is_some_and(|r| r.full)
    }

    /// The open conversation fills the main area now (and no artifact or review fills the window).
    pub fn is_thread_expanded(&self) -> bool {
        self.thread.as_ref().is_some_and(|o| o.full) && !self.is_expanded() && !self.is_review_expanded()
    }

    /// ⇧⌘F, the expand button, the exit button: switch layouts, keeping the scroll's place.
    /// `false` when the panel shows nothing that expands.
    pub fn toggle_expanded(&mut self) -> bool {
        // The review is drawn over an artifact panel's place, so it wins.
        if let Some(r) = self.review.as_mut() {
            r.full = !r.full;
            return true;
        }
        if !self.is_expanded() && !self.artifacts.panel.as_ref().is_some_and(expandable) {
            return self.toggle_thread_expanded();
        }
        let seen = self.artifacts.full.seen.get();
        self.artifacts.full.restore = Some(if seen.max > 0.5 { (seen.offset / seen.max).clamp(0.0, 1.0) } else { 0.0 });
        self.artifacts.full.on = !self.is_expanded();
        true
    }

    /// The open conversation between the side panel and the main area. At the bottom it stays
    /// at the bottom; scrolled up, it keeps its fraction of the transcript.
    fn toggle_thread_expanded(&mut self) -> bool {
        let Some(open) = self.thread.as_mut() else { return false };
        let seen = open.seen_scroll.get();
        open.restore = Some(if !open.scrolled_up.get() {
            1.0
        } else if seen.max > 0.5 {
            (seen.offset / seen.max).clamp(0.0, 1.0)
        } else {
            0.0
        });
        open.full = !open.full;
        self.inspector.set_open(true);
        true
    }

    /// Esc from a full-window view: close it outright, not back to the side panel. An artifact or
    /// review over an expanded conversation closes back to that conversation; otherwise the
    /// whole right panel closes (the thread it was opened from too), back to the feed or the
    /// agent pane. An expanded conversation closes. `false` when nothing fills the window.
    pub fn close_full(&mut self) -> bool {
        let under_thread = self.thread.as_ref().is_some_and(|o| o.full);
        if self.is_review_expanded() {
            self.close_review();
        } else if self.is_expanded() {
            self.close_panel();
        } else if self.is_thread_expanded() {
            self.close_thread();
            return true;
        } else {
            return false;
        }
        if !under_thread {
            self.close_thread();
        }
        true
    }

    /// The window's keys: ⇧⌘F toggles, Esc closes ([`App::close_full`]). Runs after the find
    /// bar had its Esc.
    pub fn expand_key(&mut self, ev: &KeyEvent) -> bool {
        if ev.is_command('f') && ev.mods.shift && !ev.mods.alt {
            return self.toggle_expanded();
        }
        // The lightbox (an SVG's drawing, enlarged) and a dialog over it take their own Esc.
        if ev.key == Key::Escape && self.is_expanded() && self.viewing.is_none() && self.dispatch.dialogs.is_empty() {
            return self.close_full();
        }
        // An expanded conversation: Esc closes it once nothing beside it (an artifact or review
        // in the side panel) is left for Esc to close.
        if ev.key == Key::Escape
            && self.is_thread_expanded()
            && self.review.is_none()
            && self.artifacts.panel.is_none()
            && self.viewing.is_none()
            && self.dispatch.dialogs.is_empty()
        {
            return self.close_full();
        }
        // A review's composer takes its own Esc (cancel) first.
        if ev.key == Key::Escape
            && self.is_review_expanded()
            && self.review.as_ref().is_some_and(|r| r.composer.is_none())
            && self.viewing.is_none()
            && self.dispatch.dialogs.is_empty()
        {
            return self.close_full();
        }
        false
    }
}

/// Every frame: once the other layout's scroll view reports in, scroll it to the noted place.
pub fn poll(s: &mut App, tx: &mut Tx) -> bool {
    poll_thread(s, tx);
    let Some(frac) = s.artifacts.full.restore else { return false };
    let seen = s.artifacts.full.seen.get();
    if seen.full != s.is_expanded() {
        // Not drawn yet (or the panel closed meanwhile: then nothing will report).
        if s.artifacts.panel.is_none() {
            s.artifacts.full.restore = None;
        }
        return false;
    }
    s.artifacts.full.restore = None;
    if frac > 0.0 && seen.max > 0.0 {
        tx.scroll_to_y(SCROLL_KEY, (frac * seen.max).round());
    }
    false
}

/// The conversation's half of [`poll`]: once the transcript in the other layout reports in,
/// scroll it to the noted place (the bottom for 1.0).
fn poll_thread(s: &mut App, tx: &mut Tx) {
    let full = s.is_thread_expanded();
    let Some(open) = s.thread.as_mut() else { return };
    let Some(frac) = open.restore else { return };
    let seen = open.seen_scroll.get();
    if seen.full != full {
        return;
    }
    open.restore = None;
    if frac >= 1.0 {
        tx.scroll_to_bottom(crate::view::THREAD_SCROLL);
    } else if seen.max > 0.0 {
        tx.scroll_to_y(crate::view::THREAD_SCROLL, (frac * seen.max).round());
    }
}

/// The document's scroll view, in the panel or expanded, reporting where it is.
pub fn scroller(s: &App, body: El) -> El {
    let seen = s.artifacts.full.seen.clone();
    let full = s.is_expanded();
    col()
        .key(SCROLL_KEY)
        .w_full()
        .grow(1.0)
        .min_h(0.0)
        .scroll(ScrollSpec { stick_bottom: false })
        .scroll_edge_fade(12.0)
        // An answer that arrives or opens above the line being read does not move it.
        .scroll_anchor()
        .on_scroll_offset(move |at: ScrollPos| seen.set(Seen { full, offset: at.offset[1], max: at.max[1] }))
        .child(body)
}

/// The panel header's expand button.
pub fn expand_button(k: &Kit) -> El {
    expand_icon(k, false).key("artifact-expand")
}

/// The expand (or, `on`, collapse) icon button, toggling whatever the panel shows.
pub fn expand_icon(k: &Kit, on: bool) -> El {
    IconButton::new(if on { &COLLAPSE } else { &EXPAND })
        .variant(IconButtonVariant::GhostMuted)
        .label(if on { "Back to the side panel" } else { "Expand to the whole window" })
        .shortcut("cmd+shift+f")
        .on_press(|s: &mut App| {
            s.toggle_expanded();
        })
        .build(k)
}

/// The widest a table grows to in the expanded document, and the share of the window it takes
/// at most: prose keeps [`READ_W`], a table that needs more breaks out of that column.
const TABLE_MAX_W: f32 = 1400.0;
const TABLE_SHARE: f32 = 0.9;

/// The width of the expanded document's column (the room between its padding and the margin):
/// [`READ_W`], or wider when the window has room, up to [`TABLE_MAX_W`] and [`TABLE_SHARE`] of the
/// window, for the tables to break out into. The margin and the gap on the left keep the text
/// centred, so they come off both sides.
fn doc_w(win_w: f32, margin: bool) -> f32 {
    let span = if margin { crate::annotate::MARGIN_SPAN } else { 0.0 };
    let room = (win_w - 2.0 * PAD - 2.0 * span - 48.0).min(win_w * TABLE_SHARE - 2.0 * PAD - span).min(TABLE_MAX_W);
    room.max(READ_W)
}

/// The widths the document's markdown lays out in: the column's width (`text`, which the tables
/// size their columns to) and, when the column is wider than a reading line, the measure
/// (`prose`) the text keeps, centred. None before the window's width is known.
pub struct DocWidth {
    pub text: f32,
    pub prose: Option<f32>,
}

pub fn doc_width(s: &App, p: &Panel) -> Option<DocWidth> {
    if s.win_w <= 0.0 {
        return None;
    }
    let margin = crate::annotate::takes_comments(p) && s.win_w >= crate::annotate::MARGIN_MIN_W;
    let span = if margin { crate::annotate::MARGIN_SPAN } else { 0.0 };
    if s.is_expanded() {
        let w = doc_w(s.win_w, margin);
        let fits = s.win_w - 2.0 * PAD - span;
        return Some(match w > READ_W {
            true => DocWidth { text: w, prose: Some(READ_W) },
            false => DocWidth { text: READ_W.min(fits), prose: None },
        });
    }
    // The panel: the detail pane's width as drawn (`view/fit.rs`), the document's padding
    // off both sides and the margin beside it when it has one.
    let panel = crate::view::pane_width(s);
    let margin = crate::annotate::takes_comments(p) && panel >= crate::annotate::MARGIN_MIN_W;
    let span = if margin { crate::annotate::MARGIN_SPAN } else { 0.0 };
    Some(DocWidth { text: (panel - 24.0 - span).max(120.0), prose: None })
}

/// The reading column for `child`: [`doc_w`] of text, with room for the margin when the
/// document takes comments (`margin`). With room to spare, a gap as wide as the margin on the
/// left keeps the text itself centred.
fn column(win_w: f32, child: El, margin: bool, is_doc: bool) -> El {
    let base = if margin { crate::annotate::MARGIN_SPAN } else { 0.0 };
    let extra = extra_for(win_w, margin);
    let span = if margin { base + extra } else { 0.0 };
    let w = doc_w(win_w, margin) + 2.0 * PAD + span;
    let lead = if margin && (extra > 0.0 || win_w >= w + span + 48.0) { span } else { 0.0 };
    let inner = if margin && !is_doc { row().w_full().child(child.grow(1.0).shrink()).child(el().w(span).min_w(span)) } else { child };
    col().w_full().max_w(w + lead).pl(lead).child(inner)
}

/// How much wider than its base the comment margin gets in fullscreen: the spare width on the
/// right, down to [`EDGE`] from the window's edge, up to `annotate::MARGIN_MAX_W`. Growing it
/// by `e` also grows the leading gap by `e`, so the text stays where it was. 0 in the panel and
/// in windows too narrow for the centred layout.
pub fn margin_extra(s: &App, cx: &Cx<App>) -> f32 {
    if !s.is_expanded() || s.artifacts.panel.as_ref().is_some_and(|p| media_ratio(p).is_some()) {
        return 0.0;
    }
    extra_for(win_w(s, cx), true)
}

/// The window's width: `App::win_w`, or the scroll view's before the window reported it.
fn win_w(s: &App, cx: &Cx<App>) -> f32 {
    if s.win_w > 0.0 { s.win_w } else { cx.layout(SCROLL_KEY).map_or(0.0, |r| r[2]) }
}

fn extra_for(win_w: f32, margin: bool) -> f32 {
    if !margin {
        return 0.0;
    }
    let span = crate::annotate::MARGIN_SPAN;
    let w = doc_w(win_w, true) + 2.0 * PAD + span;
    if win_w < w + span + 48.0 {
        return 0.0;
    }
    ((win_w - (w + span)) / 2.0 - EDGE).clamp(0.0, crate::annotate::MARGIN_MAX_W - crate::annotate::MARGIN_W)
}

/// The room a widened margin leaves to the window's edge.
const EDGE: f32 = 24.0;

fn centred(c: El) -> El {
    col().w_full().items_center().child(c)
}

/// Under a video's frame in [`view`]: the timeline, the controls row and the hint, with their
/// gaps, until `video::chrome_height` measured them.
const VIDEO_CHROME: f32 = 104.0;
/// From this view width on, a video's feedback sits in a column at its right.
pub const SIDE_MIN_W: f32 = 860.0;
/// The feedback column's width bounds.
pub const SIDE_MIN: f32 = 300.0;
pub const SIDE_MAX: f32 = 360.0;
/// Below a video in a narrow window: the room kept for the composer and drafts.
pub const FEEDBACK_MIN_H: f32 = 180.0;
/// The key of the area under the bars that a video and its feedback share.
const STAGE_KEY: &str = "video-stage";

/// How an expanded video lays out in a view of `view` points: the frame's width, and the
/// feedback column's width when it sits beside the video (else the feedback goes below).
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct VideoFit {
    pub frame_w: f32,
    pub side: Option<f32>,
}

/// The [`VideoFit`] of a video of `ratio` with `chrome` points under its frame.
pub fn video_fit(view: [f32; 2], ratio: f32, chrome: f32) -> VideoFit {
    if view[0] >= SIDE_MIN_W {
        let side = (view[0] * 0.3).clamp(SIDE_MIN, SIDE_MAX);
        return VideoFit { frame_w: fit_width(view, ratio, chrome, side), side: Some(side) };
    }
    VideoFit { frame_w: fit_width(view, ratio, chrome + FEEDBACK_MIN_H, 0.0), side: None }
}
/// Room kept around a video or image that fills the window.
const MEDIA_EDGE: f32 = 16.0;

/// A video's or an image's width over height, when the panel shows one: it fills the window
/// expanded, instead of sitting in the reading column.
fn media_ratio(p: &Panel) -> Option<(f32, f32)> {
    if let Some(v) = &p.video {
        return Some((v.ratio().max(0.01), VIDEO_CHROME));
    }
    if p.kind != "image" {
        return None;
    }
    let (_, (w, h)) = p.picture.as_ref()?.shown()?;
    Some((w.max(1) as f32 / h.max(1) as f32, 0.0))
}

/// The width of a frame of `ratio` (with `chrome` points under it) that fits whole in a view
/// of `view` points (`[w, h]`), beside a comment margin of `span`.
pub fn fit_width(view: [f32; 2], ratio: f32, chrome: f32, span: f32) -> f32 {
    let room_w = view[0] - 2.0 * (PAD + MEDIA_EDGE) - span;
    let room_h = view[1] - 8.0 - MEDIA_EDGE - chrome;
    room_w.min(room_h * ratio).max(160.0)
}

/// The scroll view's size: laid out, else the window's less the title bar.
fn view_size(s: &App, cx: &Cx<App>) -> [f32; 2] {
    if let Some(r) = cx.layout(SCROLL_KEY).filter(|r| r[3] > 0.0) {
        return [r[2], r[3]];
    }
    let [w, h] = s.lightbox.window;
    [win_w(s, cx).max(w), if h > 0.0 { h - 52.0 } else { 600.0 }]
}

/// The expanded document, in the window's place (the view's layers still go over it).
pub fn view(s: &App, k: &Kit, cx: &Cx<App>, p: &Panel) -> El {
    // The margin shows when the scroll view (the window's width) has room (`annotate::wide`).
    let win_w = win_w(s, cx);
    let margin = crate::annotate::takes_comments(p) && win_w >= crate::annotate::MARGIN_MIN_W;
    let doc = crate::annotate::document(s, k, cx, p, crate::artifacts::body(s, k, cx, p));
    let media = media_ratio(p);
    let body = col().key("artifact-body").w_full().gap(8.0).px(PAD).pt(8.0).pb(if media.is_some() { MEDIA_EDGE } else { 48.0 }).child(doc);
    let mut page =
        col().key("artifact-full").on_key(crate::video::panel_key).w_full().h_full().min_h(0.0).fill(k.c.surface_base).child(title_bar(s, k, cx, p));
    // After the document is built: the counter reads its matches (`find.rs`).
    let bars: Vec<El> = [crate::find::bar(s, k), crate::download::note(k, p), crate::annotate::bar(s, k, p)].into_iter().flatten().collect();
    if !bars.is_empty() {
        page = page.child(centred(column(win_w, col().w_full().pt(10.0).children(bars), margin, false)));
    }
    if let (Some((ratio, _)), true) = (media, p.video.is_some()) {
        return page.child(video_stage(s, k, cx, p, ratio));
    }
    if let (Some((ratio, _)), true) = (media, crate::picture::takes(p)) {
        return page.child(picture_stage(s, k, cx, p, ratio));
    }
    if let Some((ratio, chrome)) = media {
        // Fitted whole, timeline and controls included, and centred with its margin.
        let span = if margin { crate::annotate::MARGIN_SPAN } else { 0.0 };
        let view = view_size(s, cx);
        let w = fit_width(view, ratio, chrome, span) + 2.0 * PAD + span;
        let lead = if margin && view[0] >= w + span + 2.0 * MEDIA_EDGE { span } else { 0.0 };
        return page.child(scroller(s, centred(col().w_full().max_w(w + lead).pl(lead).child(body))));
    }
    page.child(scroller(s, centred(column(win_w, body, margin, true))))
}

/// Under an image's frame in [`picture_stage`]: its hint line and the gap.
const PICTURE_CHROME: f32 = 40.0;

/// An expanded artifact image: fitted whole with its comments in a column beside it (their own
/// scroll, the new comment's card among them) or, in a narrow window, below it.
fn picture_stage(s: &App, k: &Kit, cx: &Cx<App>, p: &Panel, ratio: f32) -> El {
    let view = view_size(s, cx);
    let body = |c: El| col().key("artifact-body").w_full().gap(8.0).px(PAD).pt(8.0).pb(MEDIA_EDGE).child(c);
    let figure = col().w_full().gap(8.0).child(crate::artifacts::body(s, k, cx, p)).child(crate::picture::hint(k));
    let cards = crate::picture::feedback(s, k, p);
    if view[0] < SIDE_MIN_W {
        let w = fit_width(view, ratio, PICTURE_CHROME + FEEDBACK_MIN_H, 0.0);
        let all = figure.children(cards);
        return scroller(s, centred(col().w_full().max_w(w + 2.0 * PAD).child(body(all))));
    }
    let side = (view[0] * 0.3).clamp(SIDE_MIN, SIDE_MAX);
    let w = fit_width(view, ratio, PICTURE_CHROME, side);
    let left = col().grow(1.0).shrink().h_full().min_h(0.0).child(scroller(s, centred(col().w_full().max_w(w + 2.0 * PAD).child(body(figure)))));
    let list = if cards.is_empty() {
        vec![crate::ui::para(
            text("No comments yet. Click the image for a pin or drag a box.").key("picture-feedback-empty").font(k.ty.small).color(k.c.text_faint),
        )]
    } else {
        cards
    };
    let scroll = col()
        .key("picture-feedback-scroll")
        .w_full()
        .h_full()
        .min_h(0.0)
        .gap(8.0)
        .pl(4.0)
        .pr(PAD)
        .pt(8.0)
        .pb(MEDIA_EDGE)
        .scroll(rune::ScrollSpec { stick_bottom: true })
        .scroll_edge_fade(12.0)
        .children(list);
    let column = col().key("picture-feedback").w(side).min_w(side).h_full().min_h(0.0).child(scroll);
    col().key(STAGE_KEY).w_full().grow(1.0).min_h(0.0).child(row().w_full().h_full().min_h(0.0).child(left).child(column))
}

/// An expanded video: the player fitted whole with its feedback beside it (a column of its
/// own scroll) or, in a narrow window, below it, so both are in view while it plays.
fn video_stage(s: &App, k: &Kit, cx: &Cx<App>, p: &Panel, ratio: f32) -> El {
    let view = cx.layout(STAGE_KEY).filter(|r| r[3] > 0.0).map_or_else(|| view_size(s, cx), |r| [r[2], r[3]]);
    let chrome = crate::video::chrome_height(cx).unwrap_or(VIDEO_CHROME);
    let fit = video_fit(view, ratio, chrome);
    let Some(player) = crate::video::player_part(s, k, cx, p) else { return col().key(STAGE_KEY).w_full().grow(1.0).min_h(0.0) };
    let body = |c: El| col().key("artifact-body").w_full().gap(8.0).px(PAD).pt(8.0).pb(MEDIA_EDGE).child(c);
    let stage = col().key(STAGE_KEY).w_full().grow(1.0).min_h(0.0);
    let Some(side) = fit.side else {
        let c = player.children(crate::video::pane(s, k, cx, p, false));
        return stage.child(scroller(s, centred(col().w_full().max_w(fit.frame_w + 2.0 * PAD).child(body(c)))));
    };
    let left =
        col().grow(1.0).shrink().h_full().min_h(0.0).child(scroller(s, centred(col().w_full().max_w(fit.frame_w + 2.0 * PAD).child(body(player)))));
    // The transcript switch if there is one, then the comments with their composer pinned, or the transcript, each scrolling.
    let pane = crate::video::pane(s, k, cx, p, true);
    let column = col()
        .key("video-feedback")
        .w(side)
        .min_w(side)
        .h_full()
        .min_h(0.0)
        .child(col().w_full().h_full().min_h(0.0).gap(8.0).pl(4.0).pr(PAD).pt(8.0).pb(MEDIA_EDGE).children(pane));
    stage.child(row().w_full().h_full().min_h(0.0).child(left).child(column))
}

/// Title, version, Source toggle and exit, clear of the traffic lights; it moves the window.
fn title_bar(s: &App, k: &Kit, cx: &Cx<App>, p: &Panel) -> El {
    let mut info = col()
        .grow(1.0)
        .shrink()
        .min_w(0.0)
        .gap(2.0)
        .child(text(p.title()).key("artifact-full-title").font(k.ty.ui_medium).color(k.c.text_base).truncate());
    let mut sub = Vec::new();
    if let Some(g) = &p.got {
        if !g.version.thread_id.is_empty() {
            sub.push(s.thread_name(&g.artifact.agent_id, &g.version.thread_id));
        }
        let day = crate::recent::short_day(&g.version.created_at);
        if !day.is_empty() {
            sub.push(day);
        }
    } else if let Some(f) = &p.file {
        info = info.child(crate::artifacts::copy_path(k, p, &f.path, k.ty.small, "artifact-full-path"));
    }
    if !sub.is_empty() {
        info = info.child(text(sub.join(" · ")).font(k.ty.small).color(k.c.text_faint).truncate());
    }
    let mut bar = row()
        .key("artifact-full-bar")
        .w_full()
        .h(52.0)
        .gap(8.0)
        .center_y()
        .pl(cx.titlebar_inset() + 16.0)
        .pr(12.0)
        .border_sides([0.0, 0.0, 1.0, 0.0], k.c.border_weak)
        .window_drag()
        .child(info);
    if let Some(g) = &p.got {
        let (v, latest) = (g.version.version, g.artifact.version);
        let step = |label: &str, key: &str, help: &str, to: u32, enabled: bool| {
            Button::new(label)
                .variant(ButtonVariant::Ghost)
                .control_size(ControlSize::Small)
                .help(help.to_string())
                .disabled(!enabled)
                .on_press(move |s: &mut App| s.open_version(to))
                .build(k)
                .key(key.to_string())
        };
        bar = bar.child(
            row()
                .key("artifact-full-version")
                .gap(2.0)
                .center_y()
                .child(step("‹", "artifact-full-older", "Older version", v.saturating_sub(1), v > 1))
                .child(text(format!("v{v} of {latest}")).font(k.ty.small).color(k.c.text_muted).nowrap())
                .child(step("›", "artifact-full-newer", "Newer version", v + 1, v < latest)),
        );
    }
    if let Some(labels) = source_labels(p) {
        bar = bar.child(
            SegmentedControl::new(&labels, Some(usize::from(p.show_source)))
                .label("Show")
                .fit()
                .on_pick(|s: &mut App, i: usize, _: &mut Tx| {
                    if let Some(p) = s.artifacts.panel.as_mut() {
                        p.show_source = i == 1;
                    }
                })
                .build(k)
                .key("artifact-full-source"),
        );
    }
    bar.children(crate::artifacts::header_icons(k, p)).child(
        IconButton::new(&COLLAPSE)
            .variant(IconButtonVariant::GhostMuted)
            .label("Back to the side panel")
            .shortcut("cmd+shift+f")
            .on_press(|s: &mut App| {
                s.toggle_expanded();
            })
            .build(k)
            .key("artifact-full-exit"),
    )
}

#[cfg(test)]
mod tests;
