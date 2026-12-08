//! The inspector: an open thread's transcript.

use crate::state::App;
use crate::thread;
use crate::ui;
use crate::view::text::usage_money;
use rune::{Cx, El, Icon, ScrollPos, ScrollSpec, col, row, text};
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

pub(super) fn inspector(s: &App, k: &Kit, cx: &Cx<App>) -> El {
    if let Some(r) = &s.review {
        return crate::review::panel(s, k, r);
    }
    if let Some(p) = &s.artifacts.panel {
        return crate::artifacts::panel(s, k, cx, p);
    }
    let Some(open) = &s.thread else {
        return col().key("inspector-empty").w_full().padding(16.0).child(text("Pick a thread to read it.").font(k.ty.ui).color(k.c.text_faint));
    };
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
                .label("Resume thread")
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
                .label(if pausing { "Pausing thread…" } else { "Pause thread" })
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
                .label("Stop thread")
                .help("Stop")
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
        && t.worktree.is_some()
        && t.role == "thread"
    {
        let id = t.id.clone();
        head = head.child(crate::review::review_button(k, "thread-review", move |s: &mut App| s.open_review(&id, None)));
    }
    head = head.child(
        IconButton::new(&glyphs::CLOSE)
            .variant(IconButtonVariant::GhostMuted)
            .label("Close thread")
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
        if let Some(w) = &t.worktree {
            meta = meta.child(ui::para(text(format!("{}  ({})", w.path, w.branch)).font(k.ty.small.mono()).color(k.c.text_faint)));
        }
        if let Some(files) = crate::artifacts::thread_files(s, k, &t.agent_id, &t.id) {
            meta = meta.child(files.mt(4.0));
        }
    }
    let body = thread::transcript(s, k, open, s.activity_of(&open.id), running, role);
    let scrolled_up = open.scrolled_up.clone();
    let len = open.read.as_ref().and_then(|r| r.transcript.as_ref()).map_or(0, |t| t.items.len());
    let mut pane = col().key("inspector").w_full().h_full().min_h(0.0).child(head.px(12.0).py(8.0)).child(meta).child(
        col()
            .key("thread-transcript")
            .w_full()
            .grow(1.0)
            .min_h(0.0)
            .scroll(ScrollSpec { stick_bottom: true })
            .scroll_anchor()
            .on_scroll_offset(move |p: ScrollPos| scrolled_up.set(p.offset[1] < p.max[1] - 24.0))
            .child(body),
    );
    if thread::show_pill(open.scrolled_up.get(), open.seen, len) {
        pane = pane.child(
            row().w_full().justify_center().py(8.0).child(
                Button::new("↓ New activity")
                    .variant(ButtonVariant::Contrast)
                    .control_size(ControlSize::Small)
                    .on_press_tx(|s: &mut App, tx| s.jump_to_latest(tx))
                    .build(k)
                    .key("thread-new-activity"),
            ),
        );
    }
    pane
}
