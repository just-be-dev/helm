//! "Since you left" in the Orchestrator feed (design "Admiral feed: attention recommendations",
//! #6): an accent line where the user's catch-up starts, "Since you left, 2h 30m ago: 7 exchanges ·
//! 3 need you".
//!
//! **Where it is kept.** helmd keeps the mark (`dispatch.seen`, `dispatch/seen.json`): the newest
//! feed entry the user had in front of them, and when. It outlives the app (a relaunch on a new
//! build, a crash) and is the same for every window or client of this helmd. It is per machine,
//! not in the state repo: the Orchestrator session it marks does not travel either, so another
//! machine's feed is a different feed.
//!
//! **When it moves (real data, not a guess).** The feed is *in front of the user* while the app is
//! the active one and shows the Orchestrator view. After [`DWELL`] of that, the app tells helmd the
//! newest entry's time, and again whenever a newer one arrives or [`REFRESH`] has passed.
//!
//! **Where the line sits.** A *visit* starts when the feed comes in front of the user after
//! [`AWAY`] without it (or at launch). Then the line's place (`anchor`) is the mark as it stood: it
//! sits above the first item newer than that. During the visit it stays put (so a glance at
//! another app does not take it away); the next visit moves it to where this one ended, which
//! clears it when nothing new came. A click on the line dismisses it at once.

use std::time::{Duration, Instant};

use rune::{El, el, row, text};
use rune_kit::Kit;
use serde_json::json;

use crate::protocol::DispatchSeen;
use crate::state::{App, View};

/// In front of the user this long before it counts as seen.
pub const DWELL: Duration = Duration::from_secs(10);
/// Away this long and the next look is a new visit (the line moves).
pub const AWAY: Duration = Duration::from_secs(30 * 60);
/// While the user stays, tell helmd again this often (its `at` says when they last looked).
pub const REFRESH: Duration = Duration::from_secs(60);

#[derive(Debug, Default)]
pub struct Seen {
    /// helmd's mark, once read (`loaded`).
    pub mark: Option<DispatchSeen>,
    loaded: bool,
    /// The line's place for this visit: the mark when the visit began (none: no line).
    pub anchor: Option<DispatchSeen>,
    /// When this visit began (ms), for "2h 30m ago".
    pub visit_at: i64,
    /// The user dismissed this visit's line.
    pub dismissed: bool,
    /// Since when the feed has been in front of the user, if it is.
    looking_since: Option<Instant>,
    /// The last moment it was.
    last_look: Option<Instant>,
    /// What the app last told helmd, and when.
    sent: Option<(String, Instant)>,
}

impl Seen {
    /// helmd's mark arrived (at connect).
    pub fn loaded(&mut self, mark: Option<DispatchSeen>) {
        self.mark = mark;
        self.loaded = true;
    }

    /// One look at the clock: `looking` whether the feed is in front of the user, `newest` its
    /// newest entry's time, `now_ms` the wall clock. Returns the time to tell helmd, if any.
    pub fn tick(&mut self, now: Instant, now_ms: i64, looking: bool, newest: Option<&str>) -> Option<String> {
        if !looking || !self.loaded {
            self.looking_since = None;
            return None;
        }
        let since = *self.looking_since.get_or_insert(now);
        if self.last_look.is_none_or(|t| now.saturating_duration_since(t) >= AWAY) {
            self.anchor = self.mark.clone();
            self.visit_at = now_ms;
            self.dismissed = false;
        }
        self.last_look = Some(now);
        let newest = newest?;
        if now.saturating_duration_since(since) < DWELL {
            return None;
        }
        let due = match &self.sent {
            Some((until, at)) => until.as_str() != newest || now.saturating_duration_since(*at) >= REFRESH,
            None => true,
        };
        if !due {
            return None;
        }
        self.sent = Some((newest.to_string(), now));
        Some(newest.to_string())
    }

    /// The anchor's time (ms), while the line shows.
    pub fn line_after(&self) -> Option<i64> {
        if self.dismissed {
            return None;
        }
        self.anchor.as_ref().and_then(|a| crate::activity::parse_iso_ms(&a.until))
    }

    /// The anchor as the day fold reads it (shown or dismissed: what was new this visit stays open).
    pub fn visit_until(&self) -> Option<i64> {
        self.anchor.as_ref().and_then(|a| crate::activity::parse_iso_ms(&a.until))
    }
}

impl App {
    /// Read helmd's mark (at connect). An older helmd without `dispatch.seen`: no line.
    pub fn load_seen(&self) {
        self.call("dispatch.seen", json!({}), |s, _, reply| {
            let mark = reply.ok().and_then(|v| serde_json::from_value::<crate::protocol::DispatchSeenResult>(v).ok()).and_then(|r| r.seen);
            s.seen.loaded(mark);
        });
    }

    /// Every few seconds (`reload::tick`): whether the feed is in front of the user; tell helmd.
    pub fn on_seen_tick(&mut self, now: Instant) {
        let looking = self.client.is_some() && self.view == View::Dispatch && crate::sound::app_active();
        let newest = self.timeline().iter().map(|e| e.time().to_string()).max();
        if let Some(until) = self.seen.tick(now, crate::needs::now(), looking, newest.as_deref()) {
            self.call("dispatch.seen", json!({ "until": until }), |s, _, reply| {
                if let Some(r) = reply.ok().and_then(|v| serde_json::from_value::<crate::protocol::DispatchSeenResult>(v).ok()) {
                    s.seen.mark = r.seen;
                }
            });
        }
    }
}

/// "45m", "2h 30m", "3d".
pub fn age(secs: i64) -> String {
    match secs.max(0) {
        s if s < 3600 => format!("{}m", (s / 60).max(1)),
        s if s < 86_400 => format!("{}h {:02}m", s / 3600, (s % 3600) / 60),
        s => format!("{}d", s / 86_400),
    }
}

/// The line: "Since you left, 2h 30m ago: 7 exchanges · 3 need you", in the accent ink, rules on
/// both sides. A click dismisses it for this visit.
pub fn line(k: &Kit, away_secs: i64, exchanges: usize, need_you: usize) -> El {
    let ink = k.c.text_accent;
    let mut what = format!("Since you left, {} ago", age(away_secs));
    let mut parts = Vec::new();
    if exchanges > 0 {
        parts.push(format!("{exchanges} exchange{}", if exchanges == 1 { "" } else { "s" }));
    }
    if need_you > 0 {
        parts.push(format!("{need_you} need{} you", if need_you == 1 { "s" } else { "" }));
    }
    if !parts.is_empty() {
        what = format!("{what}: {}", parts.join(" · "));
    }
    row()
        .key("feed-since")
        .role("button")
        .label(format!("{what}. Dismiss"))
        .help("Where you left off. Click to dismiss")
        .cursor(rune::Cursor::Pointer)
        .w_full()
        .gap(10.0)
        .center_y()
        .py(2.0)
        .on_press(|s: &mut App| s.seen.dismissed = true)
        .child(el().h(1.0).w(24.0).fill(ink))
        .child(text(what).font(k.ty.small_medium).color(ink))
        .child(el().h(1.0).grow(1.0).fill(ink))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn mark(until: &str) -> Option<DispatchSeen> {
        Some(DispatchSeen { until: until.into(), at: "2026-03-01T09:00:00.000Z".into() })
    }

    #[test]
    fn counts_as_seen_after_the_dwell_and_tells_helmd_again_only_when_due() {
        let t0 = Instant::now();
        let mut s = Seen::default();
        assert_eq!(s.tick(t0, 0, true, Some("b")), None, "not loaded yet");
        s.loaded(mark("a"));
        assert_eq!(s.tick(t0, 0, true, Some("b")), None, "just arrived");
        assert_eq!(s.anchor, mark("a"), "the visit's line sits after the old mark");
        assert_eq!(s.tick(t0 + DWELL, 0, true, Some("b")).as_deref(), Some("b"));
        assert_eq!(s.tick(t0 + DWELL + Duration::from_secs(2), 0, true, Some("b")), None, "already told");
        assert_eq!(s.tick(t0 + DWELL + Duration::from_secs(4), 0, true, Some("c")).as_deref(), Some("c"), "a newer entry");
        assert_eq!(s.tick(t0 + DWELL + REFRESH + Duration::from_secs(4), 0, true, Some("c")).as_deref(), Some("c"), "refresh");
        // Looking away resets the dwell.
        let back = t0 + DWELL + REFRESH + Duration::from_secs(10);
        assert_eq!(s.tick(back, 0, false, Some("d")), None);
        assert_eq!(s.tick(back + Duration::from_secs(1), 0, true, Some("d")), None);
    }

    #[test]
    fn the_line_stays_during_a_visit_and_moves_on_the_next() {
        let t0 = Instant::now();
        let mut s = Seen::default();
        s.loaded(mark("a"));
        s.tick(t0, 1, true, Some("b"));
        s.mark = mark("b"); // helmd took the mark
        // A glance at another app: same visit, same line.
        s.tick(t0 + Duration::from_secs(60), 2, false, Some("b"));
        s.tick(t0 + Duration::from_secs(120), 3, true, Some("b"));
        assert_eq!(s.anchor, mark("a"));
        assert_eq!(s.visit_at, 1);
        // Away for half an hour: the next look starts a visit after "b".
        s.tick(t0 + Duration::from_secs(120) + AWAY, 4, false, Some("c"));
        s.tick(t0 + Duration::from_secs(121) + AWAY, 5, true, Some("c"));
        assert_eq!(s.anchor, mark("b"));
        assert_eq!(s.visit_at, 5);
    }

    #[test]
    fn dismissing_hides_the_line_but_keeps_the_days_open() {
        let mut s = Seen::default();
        s.loaded(mark("2026-03-01T10:00:00.000Z"));
        s.tick(Instant::now(), 0, true, None);
        assert!(s.line_after().is_some());
        s.dismissed = true;
        assert_eq!(s.line_after(), None);
        assert!(s.visit_until().is_some());
    }

    #[test]
    fn ages() {
        assert_eq!(age(20), "1m");
        assert_eq!(age(9000), "2h 30m");
        assert_eq!(age(3 * 86_400 + 5), "3d");
    }
}
