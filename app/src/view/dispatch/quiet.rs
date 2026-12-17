//! The quiet-work line above the running strip: threads helmd found quiet (docs/DESIGN.md
//! "Quiet threads", `AgentDigest.quiet_threads`), with a Nudge and a way in.

use crate::activity;
use crate::state::App;
use crate::ui;
use rune::{El, col, row, text};
use rune_kit::{Button, ButtonVariant, ControlSize, Kit};

/// A quiet thread with its agent's name.
pub(crate) struct QuietEntry<'a> {
    pub agent: &'a str,
    pub thread: &'a crate::protocol::QuietThread,
}

/// Every agent's quiet threads, quiet longest first.
pub(crate) fn quiet_entries(s: &App) -> Vec<QuietEntry<'_>> {
    let mut out: Vec<QuietEntry<'_>> =
        s.agent_digests().iter().flat_map(|c| c.quiet_threads.iter().map(move |q| QuietEntry { agent: c.name.as_str(), thread: q })).collect();
    out.sort_by(|a, b| a.thread.since.cmp(&b.thread.since));
    out
}

/// "Okta · Bark quiet 2h 10m", "+2" when more are quiet, "· no answer" once a status check went
/// unanswered (a needs-you item says so too).
pub(crate) fn quiet_text(entries: &[QuietEntry<'_>], now_ms: i64) -> Option<String> {
    let first = entries.first()?;
    let age = activity::secs_since(Some(&first.thread.since), now_ms).map(activity::waited).unwrap_or_default();
    let mut line = format!("{} · {} quiet {age}", first.thread.name, first.agent);
    if first.thread.graduated {
        line.push_str(" · no answer");
    }
    if entries.len() > 1 {
        line.push_str(&format!(" +{}", entries.len() - 1));
    }
    Some(line)
}

/// One unboxed line, about 25 px: the thread quiet longest. Absent when none is quiet.
pub(crate) fn quiet_line(s: &App, k: &Kit) -> Option<El> {
    let entries = quiet_entries(s);
    let line = quiet_text(&entries, activity::now_ms())?;
    let tid = entries.first()?.thread.thread_id.clone();
    let (nudge, open) = (tid.clone(), tid.clone());
    let button = |label: &str| Button::new(label.to_string()).variant(ButtonVariant::GhostMuted).control_size(ControlSize::Small);
    let r = row()
        .key("quiet-line")
        .role("group")
        .label("Quiet work")
        .w_full()
        .h(25.0)
        .gap(8.0)
        .px(14.0)
        .center_y()
        .child(text("◌").font(k.ty.small).color(k.c.warning.icon))
        .child(ui::line(text(line).key("quiet-line-text").font(k.ty.small).color(k.c.text_muted)).grow(1.0).shrink())
        .child(button("Nudge").on_press(move |s: &mut App| s.nudge_thread(&nudge)).build(k).key(format!("quiet-{tid}-nudge")))
        .child(button("Open").on_press(move |s: &mut App| s.open_thread(&open)).build(k).key(format!("quiet-{tid}-open")));
    Some(col().w_full().items_center().px(20.0).child(r.max_w(820.0)))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::protocol::QuietThread;

    fn q(id: &str, name: &str, since: &str, graduated: bool) -> QuietThread {
        QuietThread { thread_id: id.into(), name: name.into(), since: since.into(), graduated }
    }

    #[test]
    fn line_names_the_longest_quiet_thread() {
        let now = activity::parse_iso_ms("2026-12-17T12:00:00Z").unwrap();
        let okta = q("bark-1", "Okta", "2026-12-17T09:50:00Z", false);
        let docs = q("site-2", "Docs", "2026-12-17T07:00:00Z", true);
        assert_eq!(quiet_text(&[], now), None);
        let one = [QuietEntry { agent: "Bark", thread: &okta }];
        assert_eq!(quiet_text(&one, now).as_deref(), Some("Okta · Bark quiet 2h 10m"));
        let two = [QuietEntry { agent: "Site", thread: &docs }, QuietEntry { agent: "Bark", thread: &okta }];
        assert_eq!(quiet_text(&two, now).as_deref(), Some("Docs · Site quiet 5h 00m · no answer +1"));
    }
}
