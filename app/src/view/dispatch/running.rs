//! Orchestrator pane: the running strip (what the agents are doing now).

use crate::activity;
use crate::state::App;
use crate::ui;
use crate::view::dot;
use rune::{Color, El, col, row, text};
use rune_kit::{Badge, BadgeVariant, Kit, Spinner};

/// What running threads do now, above the composer: one row each (who, doing now, elapsed and
/// cost); a row opens its thread in the inspector. Absent when nothing runs.
pub(crate) fn activity_strip(s: &App, k: &Kit) -> Option<El> {
    if s.activity.is_empty() {
        return None;
    }
    let now = activity::now_ms();
    // The spinner keeps frames coming, so elapsed times stay current while something runs.
    let head = row()
        .w_full()
        .gap(8.0)
        .center_y()
        .child(Spinner::new().size(10.0).color(k.c.icon_muted).build(k))
        .child(ui::line(text(activity::strip_title(&s.activity)).font(k.ty.small_medium).color(k.c.text_muted)));
    let mut list = col().key("activity").role("group").label("Activity").w_full().gap(2.0).px(12.0).py(8.0).child(head);
    const MAX_ROWS: usize = 5;
    for a in s.activity.iter().take(MAX_ROWS) {
        let id = a.thread_id.clone();
        let selected = s.thread.as_ref().is_some_and(|o| o.id == a.thread_id);
        let doing_color = if a.quiet() { k.c.text_faint } else { k.c.text_base };
        let r = row()
            .key(format!("activity-{}", a.thread_id))
            .role("button")
            .label(format!("Open thread {}", a.label()))
            .focusable(true)
            .w_full()
            .gap(10.0)
            .px(6.0)
            .py(3.0)
            .radius(6.0)
            .center_y()
            .fill(if selected { k.c.surface_raised_hover } else { Color::TRANSPARENT })
            .hover_fill(k.c.surface_raised_hover)
            .on_press(move |s: &mut App| s.open_thread(&id))
            .child(dot(if a.queued() || a.paused() { k.c.text_faint } else { k.c.text_accent }))
            .child(text(a.label()).font(k.ty.small_medium).color(k.c.text_base).truncate().w(150.0).shrink());
        let r = if a.paused() { r.child(Badge::new("paused").variant(BadgeVariant::Subtle).build(k)) } else { r };
        let r = r
            .child(text(if a.paused() { String::new() } else { a.doing.clone() }).font(k.ty.small).color(doing_color).truncate().grow(1.0).shrink())
            .child(text(a.info(now)).font(k.ty.small.mono()).color(k.c.text_faint).truncate().max_w(120.0).shrink());
        list = list.child(r);
    }
    if s.activity.len() > MAX_ROWS {
        list = list.child(text(format!("{} more running", s.activity.len() - MAX_ROWS)).font(k.ty.small).color(k.c.text_faint).px(6.0));
    }
    let boxed = list.max_w(820.0).radius(k.radius.lg).fill(k.c.surface_weak).border(1.0, k.c.border_weak);
    Some(col().w_full().items_center().px(20.0).pt(6.0).child(boxed))
}
