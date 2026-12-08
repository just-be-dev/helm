//! The usage glance at the foot of the sidebar: the user's own (Main profile's) Claude allowance
//! and money, at a glance. It answers three things:
//!
//! - **Personal money spent**: Main's spend billed at API rates (API keys and keys from the
//!   environment) over the last 7 days (`usage.summary` with `range: "7d"`, `profileId: "main"`).
//!   Subscription usage is not money and never shows as dollars here.
//! - **Running low**: Main's weekly allowance used ("38% used"), amber from `LOW_USED`, red from
//!   `CRITICAL_USED`; a nearly spent 5-hour window turns it amber too.
//! - **Lots unused late in the week**: the pace, used against the time gone in the weekly window
//!   (`Pace::elapsed`); with at most `LATE_LEFT_MS` to the reset and much left, an accent nudges
//!   toward using it ("62% unused · 28h left").
//!
//! The sidebar draws `Pace` as one dithered bar with a tick for the time gone
//! (`view/sidebar.rs`). Other profiles stay out of the footer except when one is nearly spent
//! (`Glance::others`); the hover and the Costs view carry every profile.
//!
//! The allowance comes from `usage.limits` (cached 60 s in helmd). The app reads it, and Main's
//! spend, on connect, after a turn finishes (at most once a minute) and every few minutes
//! otherwise; see `App::load_limits`.

use std::time::{Duration, Instant};

use crate::profiles::MAIN_PROFILE;
use crate::protocol::{SubscriptionLimits, SubscriptionWindow, UsageLimitsResult, UsageSummaryResult};
use crate::state::App;

/// How long a read of `usage.limits` counts as fresh (helmd caches it as long).
pub const FRESH: Duration = Duration::from_secs(60);
/// How often the app reads it with nothing happening (usage elsewhere, resets).
pub const POLL: Duration = Duration::from_secs(5 * 60);

/// The period of the personal spend (`usage.summary`'s range) and its label in the footer.
pub const SPEND_RANGE: &str = "7d";
pub const SPEND_LABEL: &str = "7d";

const HOUR_MS: i64 = 3_600_000;
const DAY_MS: i64 = 24 * HOUR_MS;
pub const WEEK_MS: i64 = 7 * DAY_MS;

/// A window this much used is running low (amber)…
pub const LOW_USED: f64 = 75.0;
/// …and this much, nearly gone (red). Another profile this much used gets a warning too.
pub const CRITICAL_USED: f64 = 90.0;
/// "Lots unused late in the week": at most this long to the reset,
pub const LATE_LEFT_MS: i64 = 2 * DAY_MS;
/// at least this much of the allowance left,
pub const UNUSED_MIN: f64 = 40.0;
/// and the use at least this many points behind the share of the window gone.
pub const BEHIND_BY: f64 = 20.0;

/// What the app knows about the subscription limits.
#[derive(Clone, Copy, Debug)]
pub enum Known<'a> {
    /// Not read yet, or being read.
    Loading,
    /// The read failed (or this helmd has no `usage.limits`).
    Failed,
    Read(&'a UsageLimitsResult),
}

/// How the allowance is doing, for the footer's colour and hint.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub enum Level {
    Normal,
    /// Much left with the reset near: an accent nudges toward using it.
    Unused,
    /// Running low (amber).
    Low,
    /// Nearly gone (red).
    Critical,
}

/// One window's use against the time gone in it.
#[derive(Clone, Debug, PartialEq)]
pub struct Pace {
    /// Used, 0–100 (0 once the window started over since helmd read it).
    pub used: f64,
    /// Share of the window gone, 0–1; `None` without a reset time or a known window length.
    pub elapsed: Option<f64>,
    /// The next reset (ms), rolled forward past now when the window started over.
    pub reset_ms: Option<i64>,
    /// The window's length (ms), from its id.
    pub span_ms: Option<i64>,
    /// "weekly", "5-hour".
    pub label: String,
}

impl Pace {
    /// Percent used as shown: rounded up, so "0% used" means nothing used.
    pub fn used_pct(&self) -> f64 {
        self.used.clamp(0.0, 100.0).ceil()
    }

    /// Percent left as shown: rounded down, so "100% left" means nothing used.
    pub fn left_pct(&self) -> f64 {
        100.0 - self.used_pct()
    }
}

/// The length of a window from the provider's id: `five_hour`, `seven_day…`.
pub fn window_span_ms(id: &str) -> Option<i64> {
    if id == "five_hour" {
        Some(5 * HOUR_MS)
    } else if id.starts_with("seven_day") {
        Some(WEEK_MS)
    } else {
        None
    }
}

/// The pace of `w` at `now_ms`. A reset time in the past means the window started over since
/// helmd read it: the reset moves on by whole windows and the old use no longer counts.
pub fn pace(w: &SubscriptionWindow, now_ms: i64) -> Pace {
    let span = window_span_ms(&w.id);
    let mut used = w.utilization.clamp(0.0, 100.0);
    let mut reset = w.resets_at.as_deref().and_then(crate::activity::parse_iso_ms);
    if let (Some(r), Some(span)) = (reset, span)
        && r <= now_ms
    {
        reset = Some(r + ((now_ms - r) / span + 1) * span);
        used = 0.0;
    }
    let elapsed = match (reset, span) {
        (Some(r), Some(span)) => Some((1.0 - (r - now_ms) as f64 / span as f64).clamp(0.0, 1.0)),
        _ => None,
    };
    Pace { used, elapsed, reset_ms: reset, span_ms: span, label: w.label.clone() }
}

/// How `p` is doing at `now_ms` (thresholds above).
pub fn level(p: &Pace, now_ms: i64) -> Level {
    if p.used >= CRITICAL_USED {
        return Level::Critical;
    }
    if p.used >= LOW_USED {
        return Level::Low;
    }
    if let (Some(elapsed), Some(reset), Some(span)) = (p.elapsed, p.reset_ms, p.span_ms)
        && span > LATE_LEFT_MS
        && reset - now_ms <= LATE_LEFT_MS
        && p.left_pct() >= UNUSED_MIN
        && p.used <= elapsed * 100.0 - BEHIND_BY
    {
        return Level::Unused;
    }
    Level::Normal
}

/// What the footer shows.
#[derive(Clone, Debug, PartialEq)]
pub struct Glance {
    /// Main's weekly window (or its tightest one without a weekly); `None`: no bar.
    pub pace: Option<Pace>,
    pub level: Level,
    /// "38% used · resets Sat", "Low: 8% left · resets Sat", "62% unused · 28h left",
    /// "No Claude login", "Claude limits unavailable".
    pub line: String,
    /// `line` for a narrow sidebar: "38% used", "Low: 8% left".
    pub short: String,
    /// Main's API spend over `SPEND_RANGE` ("$31.92"); `None` until read (or from an older helmd).
    pub spend: Option<String>,
    /// Other profiles nearly spent: "Warp 4% left".
    pub others: Option<String>,
    /// The hover: every profile, exact reset times, what the spend counts.
    pub help: String,
}

fn left(w: &SubscriptionWindow) -> f64 {
    (100.0 - w.utilization.clamp(0.0, 100.0)).floor()
}

/// The most constrained window of a login that reported some.
fn tightest(l: &SubscriptionLimits) -> Option<&SubscriptionWindow> {
    if l.status != "ok" {
        return None;
    }
    l.windows.iter().min_by(|a, b| left(a).total_cmp(&left(b)))
}

/// "Sat" for a reset more than a day away, "in 5h" for one sooner.
fn reset_short(reset_ms: i64, now_ms: i64, offset: i64) -> String {
    if reset_ms - now_ms >= DAY_MS {
        weekday(reset_ms, offset).into()
    } else {
        format!("in {}", crate::costs::reset_in(Some(&crate::activity::format_iso_ms(reset_ms)), now_ms))
    }
}

/// "Sat 14:00 (in 2d 6h)": the exact local reset time and how far off it is.
fn reset_exact(reset_ms: i64, now_ms: i64, offset: i64) -> String {
    let iso = crate::activity::format_iso_ms(reset_ms);
    let clock = crate::feed::clock(&iso, offset);
    format!("{} {clock} (in {})", weekday(reset_ms, offset), crate::costs::reset_in(Some(&iso), now_ms))
}

fn weekday(ms: i64, offset: i64) -> &'static str {
    const DAYS: [&str; 7] = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
    DAYS[(crate::feed::day(ms, offset) + 4).rem_euclid(7) as usize]
}

/// "me@example.com: 5-hour 58% left (resets Sat 14:00 (in 3h 20m)), weekly …".
fn login_line(l: &SubscriptionLimits, now_ms: i64, offset: i64) -> String {
    let who = match (&l.account, &l.profile_name) {
        (Some(a), Some(n)) => format!("{n} · {a}"),
        (Some(a), None) => format!("{} · {a}", l.profile_id),
        (None, Some(n)) => n.clone(),
        (None, None) => l.profile_id.clone(),
    };
    let what = match l.status.as_str() {
        "expired" => "login token expired, limits unknown".to_string(),
        "error" => format!("could not read limits ({})", l.error.as_deref().unwrap_or("unknown error")),
        _ if l.windows.is_empty() => "no active limit windows reported".to_string(),
        _ => l
            .windows
            .iter()
            .map(|w| {
                let p = pace(w, now_ms);
                match p.reset_ms {
                    Some(r) => format!("{} {:.0}% left (resets {})", w.label, p.left_pct(), reset_exact(r, now_ms, offset)),
                    None => format!("{} {:.0}% left", w.label, p.left_pct()),
                }
            })
            .collect::<Vec<_>>()
            .join(", "),
    };
    format!("{who}: {what}")
}

/// The window the bar shows for Main's logins: the tightest weekly one, else the tightest.
fn main_window<'a>(main: &[&'a SubscriptionLimits]) -> Option<&'a SubscriptionWindow> {
    let ok = || main.iter().filter(|l| l.status == "ok").flat_map(|l| l.windows.iter());
    let tight = |a: &&SubscriptionWindow, b: &&SubscriptionWindow| a.utilization.total_cmp(&b.utilization);
    ok().filter(|w| window_span_ms(&w.id) == Some(WEEK_MS)).max_by(tight).or_else(|| ok().max_by(tight))
}

/// The footer's glance for what is known of the limits and Main's spend (`spend_usd`).
pub fn glance(limits: Known, spend_usd: Option<f64>, now_ms: i64, offset: i64) -> Glance {
    let logins: &[SubscriptionLimits] = match limits {
        Known::Read(l) => &l.logins,
        _ => &[],
    };
    let main: Vec<&SubscriptionLimits> = logins.iter().filter(|l| l.profile_id == MAIN_PROFILE).collect();
    let mut help: Vec<String> = Vec::new();
    let main_pace = main_window(&main).map(|w| pace(w, now_ms));
    let mut level = main_pace.as_ref().map_or(Level::Normal, |p| level(p, now_ms));
    let (mut line, mut short) = match (&main_pace, limits) {
        (Some(p), _) => {
            let when = p.reset_ms.map(|r| reset_short(r, now_ms, offset));
            let resets = when.as_ref().map(|w| format!(" · resets {w}")).unwrap_or_default();
            help.push(match (p.reset_ms, p.elapsed) {
                (Some(r), Some(e)) => format!(
                    "Main · Claude: {:.0}% of the {} allowance used with {:.0}% of the window gone; resets {}",
                    p.used_pct(),
                    p.label,
                    e * 100.0,
                    reset_exact(r, now_ms, offset)
                ),
                _ => format!("Main · Claude: {:.0}% of the {} allowance used", p.used_pct(), p.label),
            });
            match level {
                Level::Low | Level::Critical => (format!("Low: {:.0}% left{resets}", p.left_pct()), format!("Low: {:.0}% left", p.left_pct())),
                Level::Unused => {
                    let r = p.reset_ms.map(|r| crate::costs::reset_in(Some(&crate::activity::format_iso_ms(r)), now_ms)).unwrap_or_default();
                    (format!("{:.0}% unused · {r} left", p.left_pct()), format!("{:.0}% unused", p.left_pct()))
                }
                Level::Normal => (format!("{:.0}% used{resets}", p.used_pct()), format!("{:.0}% used", p.used_pct())),
            }
        }
        (None, Known::Loading) => {
            help.push("Claude subscription limits: reading…".into());
            ("Reading limits…".into(), "Reading…".into())
        }
        (None, Known::Read(_)) if main.is_empty() => {
            help.push("Main has no Claude subscription login".into());
            ("No Claude login".into(), "No login".into())
        }
        (None, _) => {
            help.push(match limits {
                Known::Failed => "Claude subscription limits: helmd could not read them".to_string(),
                _ => "Claude subscription limits of Main: unknown".to_string(),
            });
            ("Claude limits unavailable".into(), "Limits unavailable".into())
        }
    };
    // A nearly spent 5-hour window blocks work now, whatever the week says.
    if level < Level::Low
        && let Some(p) = main
            .iter()
            .filter(|l| l.status == "ok")
            .flat_map(|l| l.windows.iter())
            .filter(|w| w.id == "five_hour")
            .map(|w| pace(w, now_ms))
            .find(|p| p.used >= CRITICAL_USED)
    {
        level = Level::Low;
        let r = p.reset_ms.map(|r| format!(" · resets in {}", crate::costs::reset_in(Some(&crate::activity::format_iso_ms(r)), now_ms)));
        line = format!("5-hour {:.0}% used{}", p.used_pct(), r.unwrap_or_default());
        short = format!("5-hour {:.0}% used", p.used_pct());
    }
    // Other profiles: in the hover, and in the footer only when nearly spent.
    let mut others: Vec<String> = Vec::new();
    let mut seen: Vec<&str> = Vec::new();
    for l in logins.iter().filter(|l| l.profile_id != MAIN_PROFILE) {
        if seen.contains(&l.profile_id.as_str()) {
            continue;
        }
        seen.push(&l.profile_id);
        let group: Vec<&SubscriptionLimits> = logins.iter().filter(|x| x.profile_id == l.profile_id).collect();
        let name = l.profile_name.as_deref().unwrap_or(&l.profile_id);
        match group.iter().filter_map(|x| tightest(x)).min_by(|a, b| left(a).total_cmp(&left(b))) {
            Some(w) => {
                help.push(format!("Profile {name}: {:.0}% of the {} allowance left", left(w), w.label));
                if w.utilization >= CRITICAL_USED {
                    others.push(format!("{name} {:.0}% left", left(w)));
                }
            }
            None => help.push(format!("Profile {name}: limits unknown")),
        }
    }
    help.extend(logins.iter().map(|l| login_line(l, now_ms, offset)));
    let spend = spend_usd.map(|usd| {
        help.push(format!(
            "Main's spend in the last 7 days: {} billed at API rates (API keys and keys from the environment; subscription use is not counted)",
            crate::costs::usd(usd)
        ));
        crate::costs::usd(usd)
    });
    help.push("Click for the cost analysis".into());
    Glance { pace: main_pace, level, line, short, spend, others: (!others.is_empty()).then(|| others.join(" · ")), help: help.join("\n") }
}

/// Main's spend at API rates from a `usage.summary` for Main: its `byProfile` row, else the total
/// of a summary narrowed to Main; `None` from an older helmd that knows no profiles.
pub fn personal_api_usd(r: &UsageSummaryResult) -> Option<f64> {
    let t = r
        .by_profile
        .iter()
        .find(|p| p.profile_id == MAIN_PROFILE)
        .map(|p| &p.totals)
        .or_else(|| (r.profile_id.as_deref() == Some(MAIN_PROFILE)).then_some(&r.total))?;
    Some((t.cost_usd - t.subscription_usd.unwrap_or(0.0).clamp(0.0, t.cost_usd)).max(0.0))
}

impl App {
    /// Read `usage.limits` and Main's spend now (on connect, and with the Costs view).
    pub fn load_limits(&mut self) {
        self.load_personal_spend();
        if self.costs.limits_loading {
            return;
        }
        let Some(client) = &self.client else { return };
        self.costs.limits_loading = true;
        client.call("usage.limits", serde_json::json!({}), |s: &mut App, _, reply| {
            s.costs.limits_loading = false;
            s.costs.limits_at = Some(Instant::now());
            match reply.ok().and_then(|v| serde_json::from_value::<UsageLimitsResult>(v).ok()) {
                Some(l) => {
                    s.costs.limits = Some(l);
                    s.costs.limits_failed = false;
                }
                // An older helmd has no usage.limits: the Costs card is left out, the sidebar
                // says the limits are unavailable.
                None => s.costs.limits_failed = true,
            }
        });
    }

    /// Main's spend at API rates over `SPEND_RANGE`, for the footer.
    fn load_personal_spend(&mut self) {
        if self.costs.personal_loading {
            return;
        }
        let Some(client) = &self.client else { return };
        self.costs.personal_loading = true;
        let params = serde_json::json!({ "range": SPEND_RANGE, "profileId": MAIN_PROFILE, "topThreads": 1 });
        client.call("usage.summary", params, |s: &mut App, _, reply| {
            s.costs.personal_loading = false;
            // A failed read keeps the last figure (an older helmd never has one).
            if let Some(r) = reply.ok().and_then(|v| serde_json::from_value::<UsageSummaryResult>(v).ok()) {
                s.costs.personal_usd = personal_api_usd(&r);
            }
        });
    }

    /// Read `usage.limits` unless the last read is younger than `fresh`.
    pub fn refresh_limits(&mut self, fresh: Duration) {
        if self.connected() && self.costs.limits_at.is_none_or(|at| at.elapsed() >= fresh) {
            self.load_limits();
        }
    }

    /// What the sidebar knows of the limits.
    pub fn known_limits(&self) -> Known<'_> {
        match &self.costs.limits {
            Some(l) => Known::Read(l),
            None if self.costs.limits_failed => Known::Failed,
            None => Known::Loading,
        }
    }
}

/// Re-read the limits every `POLL` while the app runs.
pub fn poll(to_ui: crate::client::ToUi<App>) {
    let _ = std::thread::Builder::new().name("helm-app-limits".into()).spawn(move || {
        loop {
            std::thread::sleep(POLL);
            to_ui(Box::new(|s: &mut App, _| s.refresh_limits(FRESH)));
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    /// A Thursday, 2027-01-14 08:00 UTC (tests run with a 0 offset).
    const NOW: i64 = 1_800_000_000_000 - 1_800_000_000_000 % DAY_MS - DAY_MS + 8 * HOUR_MS;

    fn limits(v: serde_json::Value) -> UsageLimitsResult {
        serde_json::from_value(v).unwrap()
    }

    fn login(profile: &str, status: &str, windows: serde_json::Value) -> serde_json::Value {
        json!({ "profileId": profile, "profileName": profile, "provider": "anthropic", "service": "claude",
                "status": status, "account": format!("{profile}@example.com"), "windows": windows, "fetchedAt": "" })
    }

    fn at(ms: i64) -> String {
        crate::activity::format_iso_ms(NOW + ms)
    }

    fn weekly(used: f64, reset_in: i64) -> SubscriptionWindow {
        serde_json::from_value(json!({ "id": "seven_day", "label": "weekly", "utilization": used, "resetsAt": at(reset_in) })).unwrap()
    }

    fn week(used: f64, reset_in: i64) -> UsageLimitsResult {
        limits(json!({ "logins": [login("main", "ok", json!([
            { "id": "five_hour", "label": "5-hour", "utilization": 8, "resetsAt": at(2 * HOUR_MS) },
            { "id": "seven_day", "label": "weekly", "utilization": used, "resetsAt": at(reset_in) },
        ]))] }))
    }

    #[test]
    fn now_is_a_thursday() {
        assert_eq!(weekday(NOW, 0), "Thu");
        assert_eq!(weekday(NOW + 2 * DAY_MS, 0), "Sat");
    }

    #[test]
    fn elapsed_is_the_share_of_the_window_gone() {
        let p = pace(&weekly(38.0, 3 * DAY_MS + 12 * HOUR_MS), NOW);
        assert_eq!(p.elapsed, Some(0.5));
        assert_eq!(p.used, 38.0);
        assert_eq!(pace(&weekly(0.0, WEEK_MS), NOW).elapsed, Some(0.0));
        assert_eq!(pace(&weekly(0.0, 60_000), NOW).elapsed.map(|e| e > 0.999), Some(true));
        // A reset further off than the window is long (clock skew): clamped.
        assert_eq!(pace(&weekly(0.0, WEEK_MS + DAY_MS), NOW).elapsed, Some(0.0));
    }

    #[test]
    fn a_passed_reset_starts_the_window_over() {
        // Read before the reset, which passed a day ago: a new week, a day in, nothing used yet.
        let p = pace(&weekly(97.0, -DAY_MS), NOW);
        assert_eq!(p.used, 0.0);
        assert_eq!(p.reset_ms, Some(NOW + 6 * DAY_MS));
        assert!((p.elapsed.unwrap() - 1.0 / 7.0).abs() < 1e-9);
        // Exactly at the reset: the new window just began.
        let p = pace(&weekly(50.0, 0), NOW);
        assert_eq!((p.used, p.elapsed, p.reset_ms), (0.0, Some(0.0), Some(NOW + WEEK_MS)));
        // More than a whole window ago: rolled by whole weeks.
        let p = pace(&weekly(50.0, -(WEEK_MS + 2 * DAY_MS)), NOW);
        assert_eq!(p.reset_ms, Some(NOW + 5 * DAY_MS));
        // Without a known window length there is nothing to roll by.
        let odd: SubscriptionWindow =
            serde_json::from_value(json!({ "id": "monthly", "label": "monthly", "utilization": 50, "resetsAt": at(-DAY_MS) })).unwrap();
        assert_eq!((pace(&odd, NOW).used, pace(&odd, NOW).elapsed), (50.0, None));
    }

    #[test]
    fn levels_follow_the_thresholds() {
        let lv = |used: f64, reset_in: i64| level(&pace(&weekly(used, reset_in), NOW), NOW);
        assert_eq!(lv(74.0, 3 * DAY_MS), Level::Normal);
        assert_eq!(lv(75.0, 3 * DAY_MS), Level::Low);
        assert_eq!(lv(89.9, 3 * DAY_MS), Level::Low);
        assert_eq!(lv(90.0, 3 * DAY_MS), Level::Critical);
        // Late in the week (2 days left, 5/7 ≈ 71% gone) with much left and far behind the pace.
        assert_eq!(lv(38.0, 2 * DAY_MS), Level::Unused);
        assert_eq!(lv(38.0, 2 * DAY_MS + HOUR_MS), Level::Normal, "not late yet");
        assert_eq!(lv(60.0, DAY_MS), Level::Unused, "40% left is enough");
        assert_eq!(lv(61.0, DAY_MS), Level::Normal, "39% left is not");
        // On pace (71% gone, 55% used: within BEHIND_BY) is not a nudge.
        assert_eq!(lv(55.0, 2 * DAY_MS), Level::Normal);
        // A 5-hour window is never "unused late".
        let five: SubscriptionWindow =
            serde_json::from_value(json!({ "id": "five_hour", "label": "5-hour", "utilization": 0, "resetsAt": at(HOUR_MS) })).unwrap();
        assert_eq!(level(&pace(&five, NOW), NOW), Level::Normal);
    }

    #[test]
    fn normal_pace_shows_use_and_the_reset_day() {
        let l = week(38.0, 2 * DAY_MS + 6 * HOUR_MS);
        let g = glance(Known::Read(&l), Some(31.92), NOW, 0);
        assert_eq!((g.level, g.line.as_str(), g.short.as_str()), (Level::Normal, "38% used · resets Sat", "38% used"));
        assert_eq!(g.spend.as_deref(), Some("$31.92"));
        assert!(g.help.contains("38% of the weekly allowance used with 68% of the window gone; resets Sat 14:00 (in 2d 6h)"), "{}", g.help);
        assert!(g.help.contains("5-hour 92% left (resets Thu 10:00 (in 2h))"), "{}", g.help);
        assert!(g.help.contains("$31.92 billed at API rates"), "{}", g.help);
        // Under a day to go: "in 5h" instead of the day.
        assert_eq!(glance(Known::Read(&week(70.0, 5 * HOUR_MS)), None, NOW, 0).line, "70% used · resets in 5h");
    }

    #[test]
    fn running_low_and_lots_unused_have_their_own_lines() {
        let g = glance(Known::Read(&week(92.4, 3 * DAY_MS)), Some(0.0), NOW, 0);
        assert_eq!((g.level, g.line.as_str()), (Level::Critical, "Low: 7% left · resets Sun"));
        assert_eq!(g.spend.as_deref(), Some("$0"));
        assert_eq!(glance(Known::Read(&week(80.0, 3 * DAY_MS)), None, NOW, 0).level, Level::Low);
        let g = glance(Known::Read(&week(38.0, DAY_MS + 4 * HOUR_MS)), None, NOW, 0);
        assert_eq!((g.level, g.line.as_str(), g.short.as_str()), (Level::Unused, "62% unused · 28h left", "62% unused"));
    }

    #[test]
    fn a_nearly_spent_five_hour_window_turns_it_amber() {
        let l = limits(json!({ "logins": [login("main", "ok", json!([
            { "id": "five_hour", "label": "5-hour", "utilization": 95, "resetsAt": at(2 * HOUR_MS) },
            { "id": "seven_day", "label": "weekly", "utilization": 30, "resetsAt": at(4 * DAY_MS) },
        ]))] }));
        let g = glance(Known::Read(&l), None, NOW, 0);
        assert_eq!((g.level, g.line.as_str()), (Level::Low, "5-hour 95% used · resets in 2h"));
        // The bar still shows the week.
        assert_eq!(g.pace.unwrap().used, 30.0);
    }

    #[test]
    fn other_profiles_stay_out_unless_nearly_spent() {
        let mut warp = login("warp", "ok", json!([{ "id": "seven_day", "label": "weekly", "utilization": 60 }]));
        warp["profileName"] = json!("Warp");
        let main = login("main", "ok", json!([{ "id": "seven_day", "label": "weekly", "utilization": 10, "resetsAt": at(4 * DAY_MS) }]));
        let l = limits(json!({ "logins": [warp.clone(), main.clone()] }));
        let g = glance(Known::Read(&l), None, NOW, 0);
        assert_eq!((g.line.as_str(), g.others.as_deref()), ("10% used · resets Mon", None));
        assert!(g.help.contains("Profile Warp: 40% of the weekly allowance left"), "{}", g.help);
        assert!(g.help.contains("Warp · warp@example.com: weekly 40% left"), "{}", g.help);
        warp["windows"][0]["utilization"] = json!(96.5);
        let l = limits(json!({ "logins": [warp, main] }));
        assert_eq!(glance(Known::Read(&l), None, NOW, 0).others.as_deref(), Some("Warp 3% left"));
    }

    #[test]
    fn several_main_logins_show_the_tightest_week() {
        let l = limits(json!({ "logins": [
            login("main", "ok", json!([{ "id": "seven_day", "label": "weekly", "utilization": 20, "resetsAt": at(4 * DAY_MS) }])),
            login("main", "ok", json!([{ "id": "seven_day_opus", "label": "weekly (Opus)", "utilization": 50, "resetsAt": at(4 * DAY_MS) }])),
        ] }));
        assert_eq!(glance(Known::Read(&l), None, NOW, 0).pace.unwrap().used, 50.0);
        // Only a 5-hour window: it shows, with its own tick.
        let l = limits(
            json!({ "logins": [login("main", "ok", json!([{ "id": "five_hour", "label": "5-hour", "utilization": 20, "resetsAt": at(HOUR_MS) }]))] }),
        );
        let e = glance(Known::Read(&l), None, NOW, 0).pace.unwrap().elapsed.unwrap();
        assert!((e - 0.8).abs() < 1e-9, "{e}");
    }

    #[test]
    fn without_main_limits_there_is_no_bar() {
        let none = limits(json!({ "logins": [] }));
        let g = glance(Known::Read(&none), Some(4.1), NOW, 0);
        assert_eq!((g.pace, g.line.as_str(), g.spend.as_deref()), (None, "No Claude login", Some("$4.10")));
        let warp_only = limits(json!({ "logins": [login("warp", "ok", json!([{ "id": "seven_day", "label": "weekly", "utilization": 10 }]))] }));
        assert_eq!(glance(Known::Read(&warp_only), None, NOW, 0).line, "No Claude login");
        let expired = limits(json!({ "logins": [login("main", "expired", json!([]))] }));
        let error = limits(json!({ "logins": [{ "profileId": "main", "status": "error", "error": "HTTP 500" }] }));
        let empty = limits(json!({ "logins": [login("main", "ok", json!([]))] }));
        for (known, line, why) in [
            (Known::Read(&expired), "Claude limits unavailable", "login token expired"),
            (Known::Read(&error), "Claude limits unavailable", "could not read limits (HTTP 500)"),
            (Known::Read(&empty), "Claude limits unavailable", "no active limit windows"),
            (Known::Loading, "Reading limits…", "reading…"),
            (Known::Failed, "Claude limits unavailable", "could not read them"),
        ] {
            let g = glance(known, None, NOW, 0);
            assert_eq!((g.pace.is_none(), g.line.as_str(), g.spend.is_none()), (true, line, true), "{known:?}");
            assert!(g.help.contains(why), "{known:?}: {}", g.help);
        }
    }

    #[test]
    fn personal_spend_is_mains_api_part() {
        let summary = |v: serde_json::Value| serde_json::from_value::<UsageSummaryResult>(v).unwrap();
        let totals = |cost: f64, sub: f64| json!({ "calls": 1, "inputTokens": 0, "outputTokens": 0, "cacheReadTokens": 0, "cacheWriteTokens": 0, "costUsd": cost, "subscriptionUsd": sub });
        let base = |extra: serde_json::Value| {
            let mut v = json!({ "range": "7d", "until": "", "total": totals(9.0, 5.0), "cacheReadShare": 0, "byRole": [], "byModel": [],
                                "byAgent": [], "byThread": [], "threadCount": 0, "trendUnit": "day", "trend": [], "notes": [] });
            v.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
            v
        };
        let mut main = totals(40.0, 8.0);
        main["profileId"] = json!("main");
        assert_eq!(personal_api_usd(&summary(base(json!({ "profileId": "main", "byProfile": [main] })))), Some(32.0));
        // Main had no usage: an empty byProfile, the total of the narrowed summary.
        assert_eq!(personal_api_usd(&summary(base(json!({ "profileId": "main", "byProfile": [] })))), Some(4.0));
        // An older helmd that ignores the filter and has no profiles: unknown, not everyone's spend.
        assert_eq!(personal_api_usd(&summary(base(json!({})))), None);
    }
}
