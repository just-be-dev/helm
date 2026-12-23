//! The inspector: an open thread's transcript.

use crate::state::App;
use crate::thread;
use crate::ui;
use crate::view::text::usage_money;
use rune::{Cx, El, Icon, ScrollPos, ScrollSpec, col, el, row, text};
use rune_kit::{Badge, BadgeVariant, Button, ButtonVariant, ControlSize, IconButton, IconButtonVariant, Kit, glyphs};

/// Two bars: pause the thread at its next step.
static PAUSE: Icon = Icon {
    name: "helm-pause",
    view: 16.0,
    body: r#"<rect x="4.5" y="3.75" width="2.5" height="8.5" rx="1" fill="currentColor"/><rect x="9" y="3.75" width="2.5" height="8.5" rx="1" fill="currentColor"/>"#,
};
/// A right-pointing triangle: resume the thread.
static PLAY: Icon = Icon {
    name: "helm-play",
    view: 16.0,
    body: r#"<path d="M5 3.9v8.2c0 .6.65.95 1.15.63l6.3-4.1a.75.75 0 0 0 0-1.26l-6.3-4.1C5.65 2.95 5 3.3 5 3.9Z" fill="currentColor"/>"#,
};
/// A rounded square: stop the thread.
static STOP: Icon = Icon { name: "helm-stop", view: 16.0, body: r#"<rect x="4.5" y="4.5" width="7" height="7" rx="1.5" fill="currentColor"/>"# };

/// The thread's latest progress line (`progress` tool), with its image as a small thumbnail
/// that opens the lightbox.
fn progress_line(s: &App, k: &Kit, p: &crate::protocol::ThreadProgress) -> El {
    let mut line = row().key("thread-progress").w_full().gap(8.0).center_y().mt(2.0);
    if let Some(path) = &p.image
        && let Some(crate::attach::FileImage::Ready(px)) = s.media.file(path)
    {
        let name = path.rsplit('/').next().unwrap_or(path).to_string();
        let viewing = crate::attach::Viewing { title: name.clone(), pixels: px.clone(), size: None, path: Some(path.clone()) };
        line = line.child(
            el().key("thread-progress-image")
                .role("button")
                .label(format!("Enlarge image {name}"))
                .focusable(true)
                .cursor(rune::Cursor::Pointer)
                .help(crate::lightbox::ENLARGE)
                .on_press(move |s: &mut App| s.show_image(viewing.clone()))
                .w(64.0)
                .h(40.0)
                .radius(4.0)
                .border(1.0, k.c.border_weak)
                .pixels_fit(&px, rune::SurfaceFit::Fill),
        );
    }
    line.child(ui::para(text(p.text.clone()).font(k.ty.small_medium).color(k.c.text_base)).grow(1.0))
}

/// The transcript's scroll view, in the panel and expanded.
pub(crate) const THREAD_SCROLL: &str = "thread-transcript";
/// The expanded conversation's column: the feed's width.
const FULL_W: f32 = 820.0;

/// The side panel's review or artifact, if one is open: drawn beside an expanded conversation.
pub(super) fn side_panel(s: &App, k: &Kit, cx: &Cx<App>) -> Option<El> {
    if let Some(r) = &s.review {
        return Some(crate::review::panel(s, k, r));
    }
    s.artifacts.panel.as_ref().map(|p| crate::artifacts::panel(s, k, cx, p))
}

pub(super) fn inspector(s: &App, k: &Kit, cx: &Cx<App>) -> El {
    if let Some(p) = side_panel(s, k, cx) {
        return p;
    }
    let Some(open) = &s.thread else {
        return col().key("inspector-empty").w_full().padding(16.0).child(text("Pick a crew thread to read it.").font(k.ty.ui).color(k.c.text_faint));
    };
    conversation(s, k, open, false)
}

/// The open conversation expanded to the main area (`fullscreen.rs`): the panel's layout, each
/// part in a centred column of the feed's width.
pub(super) fn thread_full(s: &App, k: &Kit) -> Option<El> {
    s.thread.as_ref().filter(|_| s.is_thread_expanded()).map(|open| conversation(s, k, open, true))
}

/// `el` as it sits in the expanded layout: centred, at most [`FULL_W`] wide.
fn centred(full: bool, el: El) -> El {
    if full { col().w_full().items_center().child(el.max_w(FULL_W)) } else { el }
}

/// A thread's or agent's conversation: header, meta, transcript and composer. `full`: expanded.
fn conversation(s: &App, k: &Kit, open: &crate::state::OpenThread, full: bool) -> El {
    let thread = open.read.as_ref().map(|r| &r.thread);
    let title = thread.map_or(open.id.clone(), |t| t.name.clone());
    let mut head = row().w_full().gap(8.0).center_y().child(text(title).font(k.ty.ui_medium).color(k.c.text_base).truncate().grow(1.0).shrink());
    if let Some(t) = thread
        && t.state == "paused"
    {
        let id = t.id.clone();
        let why = if t.pause.as_ref().is_some_and(|p| p.reason == "restart") { "Paused for a helmd restart" } else { "You paused it" };
        head = head.child(Badge::new("paused").variant(BadgeVariant::Subtle).build(k).key("thread-paused").help(why)).child(
            IconButton::new(&PLAY)
                .variant(IconButtonVariant::GhostMuted)
                .label("Resume crew thread")
                .help("Resume")
                .on_press(move |s: &mut App| s.resume_thread(&id))
                .build(k)
                .key("thread-resume"),
        );
    } else if let Some(t) = thread
        && matches!(t.state.as_str(), "running" | "idle")
        && t.held_by.is_none()
    {
        let id = t.id.clone();
        let pausing = t.pause.is_some();
        head = head.child(
            IconButton::new(&PAUSE)
                .variant(IconButtonVariant::GhostMuted)
                .label(if pausing { "Pausing crew thread…" } else { "Pause crew thread" })
                .help(if pausing { "Pausing…" } else { "Pause" })
                .disabled(pausing)
                .on_press(move |s: &mut App| s.pause_thread(&id))
                .build(k)
                .key("thread-pause"),
        );
    }
    if let Some(t) = thread
        && t.state == "running"
    {
        let id = t.id.clone();
        head = head.child(
            IconButton::new(&STOP)
                .variant(IconButtonVariant::GhostMuted)
                .label("Stop this thread's run")
                .help("Stop this thread's run")
                .on_press(move |s: &mut App| s.stop_thread(&id))
                .build(k)
                .key("thread-stop"),
        );
    }
    if let Some(t) = thread
        && t.state == "interrupted"
        && t.waiting_for_network.is_some()
    {
        let id = t.id.clone();
        let checking = s.network_retry.checking;
        head = head.child(
            IconButton::new(&crate::network::REFRESH)
                .variant(IconButtonVariant::GhostMuted)
                .label(if checking { "Checking the network…" } else { "Retry now" })
                .help(if checking { "Checking…" } else { "Retry now" })
                .disabled(checking)
                .on_press(move |s: &mut App| s.retry_network(Some(id.clone())))
                .build(k)
                .key("thread-network-retry"),
        );
    }
    if let Some(t) = thread
        && t.state == "archived"
        && t.role == "thread"
    {
        let id = t.id.clone();
        head = head.child(
            Button::new("Unarchive")
                .variant(ButtonVariant::Outline)
                .control_size(ControlSize::Small)
                .help("Bring this thread back so you can message it")
                .on_press(move |s: &mut App| s.unarchive_thread(&id))
                .build(k)
                .key("thread-unarchive"),
        );
    }
    if let Some(t) = thread
        && t.worktree.is_some()
        && t.role == "thread"
    {
        let id = t.id.clone();
        head = head.child(crate::review::review_button(k, "thread-review", move |s: &mut App| s.open_review(&id, None)));
    }
    head = head.child(crate::fullscreen::expand_icon(k, full).key("thread-expand")).child(
        IconButton::new(&glyphs::CLOSE)
            .variant(IconButtonVariant::GhostMuted)
            .label("Close crew thread")
            .on_press(|s: &mut App| s.close_thread())
            .build(k)
            .key("thread-close"),
    );
    let running = thread.is_some_and(|t| t.state == "running");
    let role = thread.map_or("", |t| t.role.as_str());
    let mut meta = col().key("thread-meta").w_full().gap(2.0).px(12.0).pb(8.0);
    if let Some(t) = thread {
        let state = format!("{} · {} · {} turns · {}", t.state_label(), t.model.short(), t.usage.turns, usage_money(&t.usage));
        meta = meta.child(ui::para(text(state).font(k.ty.small).color(k.c.text_faint)));
        // The live picture has it first; the thread record keeps the latest after the run.
        if let Some(p) = s.activity_of(&t.id).and_then(|a| a.progress.as_ref()).or(t.progress.as_ref()) {
            meta = meta.child(progress_line(s, k, p));
        }
        if let Some(w) = &t.worktree {
            meta = meta.child(ui::para(text(format!("{}  ({})", w.path, w.branch)).font(k.ty.small.mono()).color(k.c.text_faint)));
        }
        if let Some(files) = crate::artifacts::thread_files(s, k, &t.agent_id, &t.id) {
            meta = meta.child(files.mt(4.0));
        }
    }
    let body = thread::transcript(s, k, open, s.activity_of(&open.id), running, role);
    let scrolled_up = open.scrolled_up.clone();
    let seen = open.seen_scroll.clone();
    let len = open.read.as_ref().and_then(|r| r.transcript.as_ref()).map_or(0, |t| t.items.len());
    let head = head.px(12.0).py(8.0);
    let (head, meta) = if full { (centred(true, head.pt(12.0)), centred(true, meta)) } else { (head, meta) };
    let mut pane = col().key(if full { "thread-full" } else { "inspector" }).w_full().h_full().min_h(0.0).child(head).child(meta).child(
        col()
            .key(THREAD_SCROLL)
            .w_full()
            .grow(1.0)
            .min_h(0.0)
            .scroll(ScrollSpec { stick_bottom: true })
            .scroll_anchor()
            .on_scroll_offset(move |p: ScrollPos| {
                scrolled_up.set(p.offset[1] < p.max[1] - 24.0);
                seen.set(crate::fullscreen::Seen { full, offset: p.offset[1], max: p.max[1] });
            })
            .child(centred(full, body)),
    );
    if thread::show_pill(open.scrolled_up.get(), open.seen, len) {
        pane = pane.child(
            row().w_full().justify_center().py(8.0).child(
                Button::new("↓ New activity")
                    .variant(ButtonVariant::Contrast)
                    .control_size(ControlSize::Small)
                    .on_press(|s: &mut App, tx: &mut rune::Tx| s.jump_to_latest(tx))
                    .build(k)
                    .key("thread-new-activity"),
            ),
        );
    }
    if let Some(t) = thread {
        pane = pane.child(centred(full, crate::thread_compose::composer(s, k, t)));
    }
    pane
}
