//! Dispatch pane: the running strip (what the agents are doing now).

use crate::activity;
use crate::state::App;
use crate::ui;
use crate::view::dot;
use rune::{Color, El, ScrollSpec, col, row, text};
use rune_kit::{Badge, BadgeVariant, Kit, Spinner};

/// Rows the Activity box shows before "N more running".
pub(crate) const ACTIVITY_MAX_ROWS: usize = 5;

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
    let expanded = s.activity_expanded && s.activity.len() > ACTIVITY_MAX_ROWS;
    let shown = if expanded { s.activity.len() } else { ACTIVITY_MAX_ROWS };
    let mut rows = col().w_full().gap(2.0);
    for a in s.activity.iter().take(shown) {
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
        rows = rows.child(r);
    }
    // Past a dozen rows the expanded list scrolls, so Dispatch keeps its room.
    list = list.child(if expanded && s.activity.len() > 12 { rows.max_h(300.0).scroll(ScrollSpec::default()) } else { rows });
    if s.activity.len() > ACTIVITY_MAX_ROWS {
        let more = s.activity.len() - ACTIVITY_MAX_ROWS;
        let (label, a11y) = if expanded {
            ("Show less".to_string(), "Show fewer running threads".to_string())
        } else {
            (format!("{more} more running"), format!("Show {more} more running threads"))
        };
        list = list.child(
            row()
                .key("activity-more")
                .role("button")
                .label(a11y)
                .focusable(true)
                .px(6.0)
                .py(2.0)
                .radius(6.0)
                .hover_fill(k.c.surface_raised_hover)
                .on_press(|s: &mut App| s.activity_expanded = !s.activity_expanded)
                .child(text(label).font(k.ty.small).color(k.c.text_muted)),
        );
    }
    let boxed = list.max_w(820.0).radius(k.radius.lg).fill(k.c.surface_weak).border(1.0, k.c.border_weak);
    Some(col().w_full().items_center().px(20.0).pt(6.0).child(boxed))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::activity::ThreadActivity;
    use rune::{Env, Runtime};

    fn settle(rt: &mut Runtime<App>) {
        for i in 0..4 {
            rt.frame(if i == 0 { 1.0 / 60.0 } else { 0.25 });
        }
    }

    fn press(rt: &mut Runtime<App>, key: &str) {
        let (x, y) = rt.find(key).unwrap_or_else(|| panic!("no {key}"));
        rt.pointer_move(x, y);
        rt.frame(1.0 / 60.0);
        rt.pointer_down(x, y);
        rt.pointer_up(x, y);
        settle(rt);
    }

    fn threads(n: usize) -> Vec<ThreadActivity> {
        (0..n).map(|i| ThreadActivity { thread_id: format!("t-{i}"), doing: "thinking".into(), ..Default::default() }).collect()
    }

    #[test]
    fn more_running_expands_to_every_row_and_collapses() {
        let mut s = App::default();
        s.set_activity(threads(8));
        let mut rt = Runtime::new(s, crate::view::view, (1400.0, 900.0), Env::new(true, 1.0));
        settle(&mut rt);
        assert!(rt.find("activity-t-4").is_some() && rt.find("activity-t-5").is_none());
        press(&mut rt, "activity-more");
        assert!(rt.state.activity_expanded);
        for i in 0..8 {
            assert!(rt.find(&format!("activity-t-{i}")).is_some(), "row {i} shown");
        }
        press(&mut rt, "activity-more");
        assert!(rt.find("activity-t-5").is_none(), "Show less collapses");
        rt.state.activity_expanded = true;
        rt.state.set_activity(threads(5));
        assert!(!rt.state.activity_expanded, "resets once the list fits");
    }
}
