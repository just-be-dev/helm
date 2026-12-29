//! Orchestrator pane: the running strip (what the agents are doing now).

use crate::activity;
use crate::activity::NowLine;
use crate::state::App;
use crate::ui;
use crate::view::dot;
use rune::{Color, El, ScrollSpec, col, row, text};
use rune_kit::{Badge, BadgeVariant, Kit, Spinner};

/// What running threads do now, above the composer: one row each (who, doing now, elapsed and
/// cost); a row opens its thread in the inspector. Under them, the command dock (`dock.rs`): the
/// proposed commands that run now. Absent when nothing runs.
pub(crate) fn activity_strip(s: &App, k: &Kit) -> Option<El> {
    let commands = crate::dock::runs(s);
    if s.activity.is_empty() && commands.is_empty() {
        return None;
    }
    let now = activity::now_ms();
    let mut title = vec![activity::strip_title(&s.activity)];
    if !commands.is_empty() {
        title.push(crate::dock::count_label(commands.len()));
    }
    title.retain(|t| !t.is_empty());
    // The spinner keeps frames coming, so elapsed times stay current while something runs. When
    // everything waits nothing moves, and `waiting::poll` keeps the times current.
    let still = commands.is_empty() && !s.activity.iter().any(|a| a.working() || a.starting());
    let mark = if still { crate::waiting::ring(k, 8.0) } else { Spinner::new().size(10.0).color(k.c.icon_muted).build(k) };
    let head = row()
        .w_full()
        .gap(8.0)
        .center_y()
        .child(mark)
        .child(ui::line(text(title.join(" · ")).key("activity-title").font(k.ty.small_medium).color(k.c.text_muted)));
    let mut list = col().key("activity").role("group").label("Activity").w_full().gap(2.0).px(12.0).py(8.0).child(head);
    let mut rows = col().w_full().gap(2.0);
    for a in &s.activity {
        let id = a.thread_id.clone();
        let selected = s.thread.as_ref().is_some_and(|o| o.id == a.thread_id);
        let doing_color = if a.quiet() { k.c.text_faint } else { k.c.text_base };
        let r = row()
            .key(format!("activity-{}", a.thread_id))
            .role("button")
            .label(format!("Open {}", a.label()))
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
            .child(if a.waits() || a.left_on() {
                crate::waiting::ring(k, 7.0)
            } else {
                dot(if a.working() { k.c.text_accent } else { k.c.text_faint })
            })
            .child(text(a.label()).font(k.ty.small_medium).color(k.c.text_base).truncate().w(150.0).shrink());
        let r = if a.paused() { r.child(Badge::new("paused").variant(BadgeVariant::Subtle).build(k)) } else { r };
        // The thread's own progress line (`progress` tool), else a fresh model summary, stands in for
        // the live step, which the inspector still shows.
        let now_line = match a.now_line(now) {
            NowLine::Progress(p) => text(p).key(format!("activity-progress-{}", a.thread_id)).font(k.ty.small_medium).color(k.c.text_base),
            NowLine::Summary(s) => text(s).key(format!("activity-summary-{}", a.thread_id)).font(k.ty.small).color(k.c.text_base),
            NowLine::Step(step) => text(step).font(k.ty.small).color(doing_color),
        };
        let r = r
            .child(now_line.truncate().grow(1.0).shrink())
            .child(text(a.info(now)).font(k.ty.small.mono()).color(k.c.text_faint).truncate().max_w(120.0).shrink());
        // A command running too long (the agent was told of it too) can be ended from here.
        let r = if a.step_for(now).is_some_and(|(_, long)| long) { r.children(crate::steer::cancel_current(s, k, a)) } else { r };
        // One command can be stopped from here; of several, each has its button in the thread.
        let r = match a.background.as_slice() {
            [one] if a.waits() => r.child(crate::waiting::stop_button(s, k, "box", &a.thread_id, one)),
            _ => r,
        };
        rows = rows.child(r);
    }
    // Every running and queued thread shows; past about ten rows the list scrolls, so Orchestrator keeps its room.
    if !s.activity.is_empty() {
        list = list.child(if s.activity.len() > 10 { rows.max_h(270.0).scroll(ScrollSpec::default()) } else { rows });
    }
    if !commands.is_empty() {
        list = list.child(crate::dock::rows(s, k, &commands));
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

    fn threads(n: usize) -> Vec<ThreadActivity> {
        (0..n).map(|i| ThreadActivity { thread_id: format!("t-{i}"), doing: "thinking".into(), ..Default::default() }).collect()
    }

    #[test]
    fn every_active_thread_shows_without_a_cap() {
        let mut s = App::default();
        s.activity = threads(12);
        let mut rt = Runtime::new(s, crate::view::view, (1400.0, 900.0), Env::new(true, 1.0));
        settle(&mut rt);
        for i in 0..10 {
            assert!(rt.find(&format!("activity-t-{i}")).is_some(), "row {i} shown");
        }
        assert!(rt.find("activity-more").is_none(), "no expand button");
    }

    #[test]
    fn a_progress_line_shows_in_its_row() {
        let mut s = App::default();
        s.activity = threads(2);
        s.activity[1].progress = Some(crate::protocol::ThreadProgress { text: "tests green".into(), ..Default::default() });
        let mut rt = Runtime::new(s, crate::view::view, (1400.0, 900.0), Env::new(true, 1.0));
        settle(&mut rt);
        assert!(rt.find("activity-progress-t-1").is_some(), "the progress line shows");
        assert!(rt.find("activity-progress-t-0").is_none(), "none without one");
    }

    fn iso(ms: i64) -> String {
        crate::activity::format_iso_ms(ms)
    }

    #[test]
    fn now_line_prefers_progress_then_a_fresh_summary_then_the_step() {
        let now = crate::activity::parse_iso_ms("2026-01-01T10:00:00.000Z").unwrap();
        assert_eq!(iso(now), "2026-01-01T10:00:00.000Z");
        let mut a = ThreadActivity { doing: "thinking".into(), ..Default::default() };
        assert_eq!(a.now_line(now), NowLine::Step("thinking".into()));
        a.summary = Some(crate::activity::ActivitySummary { text: "writing store tests".into(), at: iso(now - 30_000) });
        assert_eq!(a.now_line(now), NowLine::Summary("writing store tests".into()));
        a.summary.as_mut().unwrap().at = iso(now - 180_000);
        assert_eq!(a.now_line(now), NowLine::Step("thinking".into()), "a stale summary gives way");
        a.summary.as_mut().unwrap().at = iso(now);
        a.progress = Some(crate::protocol::ThreadProgress { text: "tests green".into(), ..Default::default() });
        assert_eq!(a.now_line(now), NowLine::Progress("tests green".into()));
    }

    #[test]
    fn a_fresh_summary_shows_in_its_row() {
        let mut s = App::default();
        s.activity = threads(2);
        s.activity[0].summary = Some(crate::activity::ActivitySummary { text: "testing video overlay".into(), at: iso(activity::now_ms()) });
        let mut rt = Runtime::new(s, crate::view::view, (1400.0, 900.0), Env::new(true, 1.0));
        settle(&mut rt);
        assert!(rt.find("activity-summary-t-0").is_some());
        assert!(rt.find("activity-summary-t-1").is_none());
    }
}
