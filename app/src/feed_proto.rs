//! PROTOTYPE, THROWAWAY: two mockups of Dispatch as a feed (docs/proposals/dispatch-feed.md).
//!
//! Hard-coded sample content and layout only: nothing here reads helmd, and no button does
//! anything. Rendered by the `feed-a` and `feed-b` scenes (`sample::feed_a`, `sample::feed_b`).
//! Delete this file, the two scenes and `App::feed_proto` once a design is picked.

use rune::{Color, El, Icon, col, el, row, text};
use rune_kit::{Badge, BadgeVariant, Button, ButtonVariant, ControlSize, Kit};

use crate::state::App;
use crate::ui;

static DOC: Icon = Icon {
    name: "proto-doc",
    view: 16.0,
    body: r#"<path d="M4.5 2.5H9.5L12 5V13.5H4.5Z" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round" fill="none"/><path d="M6.5 8H10M6.5 10.5H10" stroke="currentColor" stroke-width="1.2" stroke-linecap="round"/>"#,
};

/// What a feed item is about; picks its mark and ink.
#[derive(Clone, Copy, PartialEq)]
enum Kind {
    Decision,
    Shipped,
    Problem,
    Reply,
    Artifact,
    Rollup,
    System,
}

fn mark(k: &Kit, kind: Kind) -> (&'static str, Color) {
    match kind {
        Kind::Decision => ("?", k.c.warning.icon),
        Kind::Shipped => ("✓", k.c.success.icon),
        Kind::Problem => ("!", k.c.danger.icon),
        Kind::Reply => ("↩", k.c.text_accent),
        Kind::Artifact => ("◆", k.c.text_accent),
        Kind::Rollup => ("≡", k.c.text_faint),
        Kind::System => ("·", k.c.text_faint),
    }
}

fn kind_label(kind: Kind) -> &'static str {
    match kind {
        Kind::Decision => "Needs your call",
        Kind::Shipped => "Done",
        Kind::Problem => "Failed",
        Kind::Reply => "Replied",
        Kind::Artifact => "Published",
        Kind::Rollup => "Crew",
        Kind::System => "Helm",
    }
}

pub fn avatar(k: &Kit, name: &str, size: f32) -> El {
    let initial = name.chars().next().unwrap_or('?').to_uppercase().to_string();
    let hue = name.bytes().fold(0u32, |h, b| h.wrapping_mul(31).wrapping_add(b as u32)) % 360;
    row()
        .size(size, size)
        .radius(size * 0.28)
        .center()
        .fill(rune::oklch(0.62, 0.12, hue as f32))
        .child(text(initial).font(k.ty.small_medium).color(Color::WHITE))
}

fn btn(k: &Kit, key: String, label: &str, v: ButtonVariant) -> El {
    Button::new(label.to_string()).variant(v).control_size(ControlSize::Small).build(k).key(key)
}

fn chip(k: &Kit, t: &str) -> El {
    Badge::new(t.to_string()).variant(BadgeVariant::Subtle).build(k)
}

fn section(k: &Kit, title: &str, count: Option<&str>, ink: Color) -> El {
    let mut r = row().w_full().gap(8.0).center_y().pt(6.0).child(text(title.to_string()).font(k.ty.small_medium).color(ink));
    if let Some(c) = count {
        r = r.child(text(c.to_string()).font(k.ty.small).color(k.c.text_faint));
    }
    r.child(el().h(1.0).grow(1.0).fill(k.c.border_weak))
}

/// The meta line of a card: avatar, "Board · Needs your call", time on the right.
fn meta(k: &Kit, captain: &str, kind: Kind, extra: Option<&str>, time: &str, unread: bool) -> El {
    let (_, ink) = mark(k, kind);
    let label_ink = if matches!(kind, Kind::Decision | Kind::Problem) { ink } else { k.c.text_muted };
    let mut r = row()
        .w_full()
        .gap(6.0)
        .center_y()
        .child(avatar(k, captain, 16.0))
        .child(text(captain.to_string()).font(k.ty.small_medium).color(k.c.text_base))
        .child(text("·").font(k.ty.small).color(k.c.text_faint))
        .child(text(kind_label(kind)).font(k.ty.small_medium).color(label_ink));
    if let Some(x) = extra {
        r = r.child(text("·").font(k.ty.small).color(k.c.text_faint)).child(ui::line(text(x.to_string()).font(k.ty.small).color(k.c.text_faint)));
    }
    r = r.child(el().grow(1.0));
    if unread {
        r = r.child(crate::view::dot(k.c.text_accent));
    }
    r.child(text(time.to_string()).font(k.ty.small).color(k.c.text_faint))
}

struct Card<'a> {
    key: &'a str,
    kind: Kind,
    captain: &'a str,
    extra: Option<&'a str>,
    time: &'a str,
    unread: bool,
    /// "You → Docs: …": the message this item answers (a conversation collapsed into one item).
    asked: Option<&'a str>,
    title: &'a str,
    body: Option<&'a str>,
    chips: &'a [&'a str],
    artifact: Option<(&'a str, &'a str)>,
    actions: &'a [(&'a str, ButtonVariant)],
}

impl Card<'_> {
    fn new<'a>(key: &'a str, kind: Kind, captain: &'a str, time: &'a str, title: &'a str) -> Card<'a> {
        Card { key, kind, captain, extra: None, time, unread: false, asked: None, title, body: None, chips: &[], artifact: None, actions: &[] }
    }
}

fn card(k: &Kit, c: &Card<'_>) -> El {
    let loud = matches!(c.kind, Kind::Decision);
    let (_, ink) = mark(k, c.kind);
    let mut body = col().w_full().gap(6.0).child(meta(k, c.captain, c.kind, c.extra, c.time, c.unread));
    if let Some(q) = c.asked {
        body = body.child(
            row()
                .w_full()
                .gap(6.0)
                .pl(22.0)
                .child(text("You:").font(k.ty.small_medium).color(k.c.text_faint))
                .child(ui::line(text(q.to_string()).font(k.ty.small).color(k.c.text_muted))),
        );
    }
    body = body.child(ui::para(text(c.title.to_string()).font(k.ty.body_medium).color(k.c.text_strong)).pl(22.0));
    if let Some(b) = c.body {
        body = body.child(text(b.to_string()).font(k.ty.ui).color(k.c.text_muted).max_lines(2).shrink().pl(22.0));
    }
    if !c.chips.is_empty() {
        let mut chips = row().gap(6.0).pl(22.0).flex_wrap();
        for t in c.chips {
            chips = chips.child(chip(k, t));
        }
        body = body.child(chips);
    }
    if let Some((name, what)) = c.artifact {
        body = body.child(
            row()
                .ml(22.0)
                .gap(10.0)
                .px(10.0)
                .py(8.0)
                .radius(8.0)
                .center_y()
                .fill(k.c.surface_weak)
                .border(1.0, k.c.border_weak)
                .child(rune::icon(&DOC, 16.0).color(k.c.text_accent))
                .child(
                    col()
                        .child(text(name.to_string()).font(k.ty.small_medium).color(k.c.text_base))
                        .child(text(what.to_string()).font(k.ty.small).color(k.c.text_faint)),
                ),
        );
    }
    if !c.actions.is_empty() {
        let mut acts = row().gap(6.0).pl(22.0).pt(2.0).flex_wrap();
        for (i, (label, v)) in c.actions.iter().enumerate() {
            acts = acts.child(btn(k, format!("{}-act-{i}", c.key), label, *v));
        }
        body = body.child(acts);
    }
    let border = if loud { k.c.warning.icon.alpha(0.55) } else { k.c.border_weak };
    let mut boxed =
        row().key(c.key.to_string()).w_full().px(14.0).py(12.0).radius(12.0).fill(k.c.surface_raised_base).border(1.0, border).child(body);
    if c.kind == Kind::Problem {
        boxed = boxed.border_sides([1.0, 1.0, 1.0, 3.0], ink.alpha(0.6));
    }
    boxed
}

/// A quiet one-line item: mark, captain, text, time. Read items and noise use it.
fn compact(k: &Kit, key: &str, kind: Kind, captain: &str, t: &str, time: &str, more: Option<&str>) -> El {
    let (m, ink) = mark(k, kind);
    let mut r = row()
        .key(key.to_string())
        .w_full()
        .gap(8.0)
        .px(14.0)
        .py(5.0)
        .center_y()
        .child(text(m).font(k.ty.small_medium).color(ink).w(12.0))
        .child(text(captain.to_string()).font(k.ty.small_medium).color(k.c.text_muted).w(44.0))
        .child(ui::line(text(t.to_string()).font(k.ty.small).color(k.c.text_muted)).grow(1.0));
    if let Some(m) = more {
        r = r.child(text(m.to_string()).font(k.ty.small_medium).color(k.c.text_accent));
    }
    r.child(text(time.to_string()).font(k.ty.small).color(k.c.text_faint))
}

fn pill(k: &Kit, label: &str, count: Option<&str>, on: bool, warn: bool) -> El {
    let mut r = row().gap(5.0).px(10.0).py(4.0).radius(999.0).center_y().child(text(label.to_string()).font(k.ty.small_medium).color(if on {
        k.c.text_strong
    } else {
        k.c.text_muted
    }));
    if let Some(c) = count {
        r = r.child(text(c.to_string()).font(k.ty.small_medium).color(if warn { k.c.warning.icon } else { k.c.text_faint }));
    }
    if on { r.fill(k.c.surface_raised_hover) } else { r.border(1.0, k.c.border_weak) }
}

/// The small composer of the mockups (the real one is `view::composer`).
fn composer(k: &Kit, placeholder: &str, target: &str) -> El {
    col()
        .key("proto-composer")
        .w_full()
        .gap(6.0)
        .px(12.0)
        .py(10.0)
        .radius(k.radius.lg)
        .fill(k.c.surface_raised_base)
        .border(1.0, k.c.border_base)
        .child(text(placeholder.to_string()).font(k.ty.ui).color(k.c.text_faint))
        .child(
            row()
                .w_full()
                .center_y()
                .gap(8.0)
                .child(text(target.to_string()).font(k.ty.small).color(k.c.text_faint))
                .child(el().grow(1.0))
                .child(btn(k, "proto-send".into(), "Send", ButtonVariant::Submit)),
        )
}

fn running_line(k: &Kit) -> El {
    row()
        .gap(6.0)
        .center_y()
        .child(crate::view::dot(k.c.text_accent))
        .child(text("3 running").font(k.ty.small_medium).color(k.c.text_muted))
        .child(text("· Board, board-4, Docs").font(k.ty.small).color(k.c.text_faint))
}

fn scroller(key: &str, list: El) -> El {
    col()
        .key(key.to_string())
        .w_full()
        .grow(1.0)
        .min_h(0.0)
        .scroll(rune::ScrollSpec { stick_bottom: false })
        .scroll_edge_fade(12.0)
        .child(col().w_full().items_center().child(list.max_w(760.0)))
}

// ---------------------------------------------------------------- A: one feed, newest first

pub fn feed_a(_s: &App, k: &Kit) -> El {
    use ButtonVariant::*;
    let filters = row()
        .w_full()
        .gap(6.0)
        .center_y()
        .child(pill(k, "All", None, true, false))
        .child(pill(k, "Needs you", Some("2"), false, true))
        .child(pill(k, "Done", Some("4"), false, false))
        .child(pill(k, "Problems", Some("1"), false, false))
        .child(pill(k, "Conversations", None, false, false))
        .child(el().grow(1.0))
        .child(running_line(k));
    let mut list = col().key("proto-feed-a").w_full().gap(10.0).px(24.0).py(16.0);
    list = list.child(composer(k, "Tell Helm or a captain… @captain to address one, / for commands", "→ routed by Helm")).child(filters);

    list = list.child(section(k, "Needs you", Some("2 open"), k.c.warning.icon));
    list = list.child(card(
        k,
        &Card {
            unread: true,
            extra: Some("board-4"),
            body: Some("v9 changes keyboard navigation in the picker. A flag lets support try it before customers see it."),
            actions: &[("Behind a flag", Contrast), ("Ship to everyone", Outline), ("Answer…", Ghost)],
            ..Card::new("a-need-1", Kind::Decision, "Board", "12m", "Ship the date picker behind a flag?")
        },
    ));
    list = list.child(card(
        k,
        &Card {
            extra: Some("docs-2"),
            chips: &["helm/docs-2", "+140 −12", "checks green"],
            actions: &[("Merge", Contrast), ("Open diff", Outline), ("Open thread", Ghost)],
            ..Card::new("a-need-2", Kind::Decision, "Docs", "1h", "Merge docs-2 “Changelog for 0.2” into main?")
        },
    ));

    list = list.child(section(k, "Today", None, k.c.text_muted));
    list = list.child(card(
        k,
        &Card {
            unread: true,
            asked: Some("mention the new mise tasks too"),
            body: Some("New “Tasks” section after Install: mise run check, test, app:run. The 0.2 changelog links to it."),
            actions: &[("Reply", Outline), ("Show full reply", Ghost)],
            ..Card::new("a-reply", Kind::Reply, "Docs", "2m", "Added a Tasks section to the install guide")
        },
    ));
    list = list.child(card(
        k,
        &Card {
            extra: Some("board-3"),
            chips: &["merged to main", "14m", "$0.94", "CI green"],
            actions: &[("Open thread", Ghost)],
            ..Card::new("a-ship", Kind::Shipped, "Board", "14m", "Flaky checkout test fixed and merged")
        },
    ));
    list = list.child(compact(
        k,
        "a-roll",
        Kind::Rollup,
        "Board",
        "3 crew updates: board-4 started · board-5 finished · board-5 asked Board",
        "20m",
        Some("Show"),
    ));
    list = list.child(card(
        k,
        &Card {
            artifact: Some(("Install guide 0.2 (draft)", "markdown · 3 versions")),
            actions: &[("Open", Outline)],
            ..Card::new("a-art", Kind::Artifact, "Docs", "40m", "Draft of the new install guide for review")
        },
    ));
    list = list.child(card(
        k,
        &Card {
            extra: Some("ops-7"),
            body: Some("Staging keys expired at 06:00. Ops retries once the keys are rotated."),
            actions: &[("Open thread", Outline), ("Run ops/rotate-keys.sh", Ghost)],
            ..Card::new("a-fail", Kind::Problem, "Ops", "1h", "Nightly deploy failed")
        },
    ));
    list = list.child(compact(k, "a-sys", Kind::System, "Helm", "helmd restarted; 2 paused threads resumed", "2h", None));

    list = list.child(section(k, "Yesterday", None, k.c.text_muted));
    list = list.child(compact(k, "a-y1", Kind::Shipped, "Board", "Checkout totals refactor merged (board-2)", "Tue", None));
    list = list.child(compact(
        k,
        "a-y2",
        Kind::Reply,
        "Docs",
        "You: where do the screenshots live? · In site/assets/guide, one folder per page",
        "Tue",
        None,
    ));
    list = list.child(compact(k, "a-y3", Kind::Shipped, "Ops", "Backups now run hourly", "Tue", None));

    col().key("proto-a").w_full().h_full().min_h(0.0).child(scroller("proto-a-scroll", list))
}

// ---------------------------------------------------------------- B: grouped by captain

struct Lane<'a> {
    name: &'a str,
    state: &'a str,
    headline: &'a str,
    ink: Color,
}

fn lane(k: &Kit, l: &Lane<'_>, need: Option<El>, lines: Vec<El>, more: Option<&str>) -> El {
    let head = row()
        .w_full()
        .gap(8.0)
        .center_y()
        .child(avatar(k, l.name, 20.0))
        .child(text(l.name.to_string()).font(k.ty.body_medium).color(k.c.text_strong))
        .child(crate::view::dot(l.ink))
        .child(text(l.state.to_string()).font(k.ty.small).color(k.c.text_faint))
        .child(el().grow(1.0))
        .child(btn(k, format!("lane-{}-open", l.name), "Open", ButtonVariant::Ghost));
    let mut c = col()
        .key(format!("lane-{}", l.name))
        .w_full()
        .gap(8.0)
        .px(14.0)
        .py(12.0)
        .radius(12.0)
        .fill(k.c.surface_raised_base)
        .border(1.0, k.c.border_weak)
        .child(head)
        .child(ui::para(text(l.headline.to_string()).font(k.ty.ui).color(k.c.text_base)).pl(28.0));
    if let Some(n) = need {
        c = c.child(n);
    }
    let mut feed = col().gap(0.0).ml(14.0);
    for line in lines {
        feed = feed.child(line);
    }
    c = c.child(feed);
    if let Some(m) = more {
        c = c.child(text(m.to_string()).font(k.ty.small_medium).color(k.c.text_accent).pl(28.0));
    }
    c
}

fn lane_need(k: &Kit, key: &str, q: &str, body: Option<&str>, actions: &[(&str, ButtonVariant)]) -> El {
    let mut c = col()
        .key(key.to_string())
        .gap(6.0)
        .ml(28.0)
        .px(12.0)
        .py(10.0)
        .radius(10.0)
        .border(1.0, k.c.warning.icon.alpha(0.55))
        .child(
            row()
                .gap(6.0)
                .center_y()
                .child(text("?").font(k.ty.small_medium).color(k.c.warning.icon))
                .child(text("Needs your call").font(k.ty.small_medium).color(k.c.warning.icon)),
        )
        .child(ui::para(text(q.to_string()).font(k.ty.ui_medium).color(k.c.text_strong)));
    if let Some(b) = body {
        c = c.child(text(b.to_string()).font(k.ty.small).color(k.c.text_muted).max_lines(2).shrink());
    }
    let mut acts = row().gap(6.0).flex_wrap();
    for (i, (label, v)) in actions.iter().enumerate() {
        acts = acts.child(btn(k, format!("{key}-act-{i}"), label, *v));
    }
    c.child(acts)
}

fn stat(k: &Kit, n: &str, label: &str, ink: Color) -> El {
    col()
        .gap(2.0)
        .px(14.0)
        .py(10.0)
        .grow(1.0)
        .radius(10.0)
        .fill(k.c.surface_weak)
        .border(1.0, k.c.border_weak)
        .child(text(n.to_string()).font(k.ty.body_medium).color(ink))
        .child(text(label.to_string()).font(k.ty.small).color(k.c.text_muted))
}

pub fn feed_b(_s: &App, k: &Kit) -> El {
    use ButtonVariant::*;
    let mut list = col().key("proto-feed-b").w_full().gap(12.0).px(24.0).py(16.0);
    list = list.child(
        row()
            .w_full()
            .gap(8.0)
            .child(stat(k, "2", "need you", k.c.warning.icon))
            .child(stat(k, "3", "running", k.c.text_accent))
            .child(stat(k, "4", "done today", k.c.success.icon))
            .child(stat(k, "1", "failed", k.c.danger.icon)),
    );
    list = list.child(lane(
        k,
        &Lane { name: "Board", state: "running · 2 crew", headline: "Upgrading the date picker to v9 (board-4)", ink: k.c.text_accent },
        Some(lane_need(
            k,
            "b-need-1",
            "Ship the date picker behind a flag?",
            Some("v9 changes keyboard navigation. A flag lets support try it first."),
            &[("Behind a flag", Contrast), ("Ship to everyone", Outline), ("Answer…", Ghost)],
        )),
        vec![
            compact(k, "b-b1", Kind::Shipped, "board-3", "Flaky checkout test fixed and merged · $0.94", "14m", None),
            compact(k, "b-b2", Kind::Rollup, "crew", "board-4 started · board-5 finished · board-5 asked Board", "20m", Some("Show")),
        ],
        Some("5 earlier today"),
    ));
    list = list.child(lane(
        k,
        &Lane { name: "Docs", state: "running", headline: "Rewriting the install guide for 0.2", ink: k.c.text_accent },
        Some(lane_need(k, "b-need-2", "Merge docs-2 “Changelog for 0.2” into main?", None, &[("Merge", Contrast), ("Open diff", Outline)])),
        vec![
            compact(k, "b-d1", Kind::Reply, "you", "mention the new mise tasks too → Added a Tasks section to the install guide", "2m", Some("Read")),
            compact(k, "b-d2", Kind::Artifact, "docs", "Published “Install guide 0.2 (draft)”", "40m", Some("Open")),
        ],
        None,
    ));
    list = list.child(lane(
        k,
        &Lane { name: "Ops", state: "idle", headline: "Nightly deploy failed: staging keys expired", ink: k.c.danger.icon },
        None,
        vec![compact(k, "b-o1", Kind::Problem, "ops-7", "Nightly deploy failed; retries after the keys are rotated", "1h", Some("Open"))],
        Some("2 earlier today"),
    ));
    list = list.child(compact(k, "b-sys", Kind::System, "Helm", "helmd restarted; 2 paused threads resumed", "2h", None));
    col().key("proto-b").w_full().h_full().min_h(0.0).child(scroller("proto-b-scroll", list)).child(
        col()
            .w_full()
            .items_center()
            .px(20.0)
            .pb(16.0)
            .pt(8.0)
            .child(composer(k, "Message Helm — @captain to address one, / for commands", "→ Docs (addressed)").max_w(760.0)),
    )
}
