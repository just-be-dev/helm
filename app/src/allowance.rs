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

/// The length of a window from the provider's id: `five_hour…`, `seven_day…` (Claude's
/// `seven_day_opus`, ChatGPT's `five_hour_<limit>`).
pub fn window_span_ms(id: &str) -> Option<i64> {
    if id.starts_with("five_hour") {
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
    /// One bar per subscription login with allowance data; the footer stacks them when there
    /// are several (the line then speaks for the tightest).
    pub bars: Vec<Bar>,
    /// Main's API spend per service family, only those above $0 (the footer shows these).
    pub spends: Vec<Spend>,
    /// The hover card: every profile, exact reset times, what the spend counts.
    pub card: Card,
}

/// One subscription login's bar: its weekly window, else its most used one.
#[derive(Clone, Debug, PartialEq)]
pub struct Bar {
    /// Index into the palette; `None` while there is a single bar (the footer's own accent).
    pub hue: Option<usize>,
    pub pace: Pace,
    pub level: Level,
    /// Hover: "Claude · me@example.com · profile Main · anthropic: 28% used (weekly) · resets Fri".
    pub tip: String,
}

/// Whether a login has windows to draw.
pub fn has_data(l: &SubscriptionLimits) -> bool {
    l.status == "ok" && !l.windows.is_empty()
}

/// The service family of a provider id: "claude" (anthropic, pi-sub-anthropic), "chatgpt"
/// (openai, openai-codex), else the provider itself.
pub fn family_of(provider: &str) -> String {
    let p = provider.to_lowercase();
    if p.is_empty() || p.contains("anthropic") || p.contains("claude") {
        "claude".into()
    } else if p.contains("openai") || p.contains("chatgpt") || p.contains("codex") {
        "chatgpt".into()
    } else {
        p
    }
}

/// The family of a model id ("anthropic/claude-opus-5-5", "gpt-5").
pub fn model_family(model: &str) -> String {
    if let Some((p, _)) = model.split_once('/') {
        return family_of(p);
    }
    let m = model.to_lowercase();
    if m.starts_with("claude") {
        "claude".into()
    } else if m.starts_with("gpt") || m.starts_with("codex") || (m.starts_with('o') && m[1..].starts_with(|c: char| c.is_ascii_digit())) {
        "chatgpt".into()
    } else {
        "other".into()
    }
}

/// "Claude", "ChatGPT", else the family capitalised.
pub fn family_name(family: &str) -> String {
    match family {
        "claude" => "Claude".into(),
        "chatgpt" => "ChatGPT".into(),
        f => capital(f),
    }
}

fn login_family(l: &SubscriptionLimits) -> String {
    match l.service.as_str() {
        s @ ("claude" | "chatgpt") => s.into(),
        _ => family_of(&l.provider),
    }
}

/// The colour key: service family and profile, shared by a subscription and its API spend.
fn colour_key(family: &str, profile: &str) -> String {
    format!("{family}|{profile}")
}

const PALETTE_N: usize = 6;

/// Hash a key to a palette slot (FNV-1a: fixed across runs, unlike the std hasher), moved on to
/// the next free one on a clash.
fn slot(key: &str, taken: &[usize]) -> usize {
    let h = key.bytes().fold(0xcbf29ce484222325u64, |h, b| (h ^ b as u64).wrapping_mul(0x100000001b3));
    let mut i = (h % PALETTE_N as u64) as usize;
    for _ in 0..PALETTE_N {
        if !taken.contains(&i) {
            break;
        }
        i = (i + 1) % PALETTE_N;
    }
    i
}

/// The slot of each distinct colour key among the logins with data.
fn slots(logins: &[SubscriptionLimits]) -> Vec<(String, usize)> {
    let mut out: Vec<(String, usize)> = Vec::new();
    for l in logins.iter().filter(|l| has_data(l)) {
        let key = colour_key(&login_family(l), &l.profile_id);
        if !out.iter().any(|(k, _)| *k == key) {
            let taken: Vec<usize> = out.iter().map(|(_, i)| *i).collect();
            let i = slot(&key, &taken);
            out.push((key, i));
        }
    }
    out
}

/// A palette index per login, stable for a service family and profile (hashed, moved on to the
/// next free one on a clash). `None` for logins without data, and for all of them while at most
/// one has data: a lone subscription keeps the accent colour.
/// The footer and the Costs card both call this on the same logins, so the colours agree.
pub fn hues(logins: &[SubscriptionLimits]) -> Vec<Option<usize>> {
    if logins.iter().filter(|l| has_data(l)).count() < 2 {
        return vec![None; logins.len()];
    }
    let map = slots(logins);
    logins
        .iter()
        .map(|l| {
            let key = colour_key(&login_family(l), &l.profile_id);
            has_data(l).then(|| map.iter().find(|(k, _)| *k == key).map(|(_, i)| *i)).flatten()
        })
        .collect()
}

/// The colour of a family's API spend on a profile: its subscription's, when there is one.
pub fn spend_hue(logins: &[SubscriptionLimits], family: &str, profile: &str) -> Option<usize> {
    let key = colour_key(family, profile);
    let data: Vec<&SubscriptionLimits> = logins.iter().filter(|l| has_data(l)).collect();
    if data.len() < 2 {
        // A lone bar is in the accent colour: its own spend matches it, other spend gets a slot.
        return (!data.iter().any(|l| colour_key(&login_family(l), &l.profile_id) == key)).then(|| slot(&key, &[]));
    }
    let map = slots(logins);
    if let Some((_, i)) = map.iter().find(|(k, _)| *k == key) {
        return Some(*i);
    }
    let taken: Vec<usize> = map.iter().map(|(_, i)| *i).collect();
    Some(slot(&key, &taken))
}

/// One API-spend figure in the footer: a service family's spend on Main over `SPEND_RANGE`.
#[derive(Clone, Debug, PartialEq)]
pub struct Spend {
    pub hue: Option<usize>,
    /// "$1.20"
    pub text: String,
    /// "Claude API · Main: $1.20 (7d)"
    pub tip: String,
}

/// The window a login's bar shows: its tightest weekly one, else its most used.
fn bar_window(l: &SubscriptionLimits) -> Option<&SubscriptionWindow> {
    main_window(&[l])
}

/// The hover card's content (rendered by `view/usage_card.rs`).
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Card {
    /// Main first, then the other profiles.
    pub sections: Vec<Section>,
    /// "$31.92" of Main's API spend over `SPEND_RANGE`; `None` until read.
    pub spend: Option<String>,
}

/// One profile: "Main · Claude", a row per limit window, or the reason there are none.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Section {
    pub title: String,
    pub rows: Vec<Row>,
    /// Why there are no rows: "Login expired, sign in again".
    pub note: Option<String>,
}

/// One limit window: "Weekly", 25% used, "resets Sat 22:59 · 5d 6h", "on pace".
#[derive(Clone, Debug, PartialEq)]
pub struct Row {
    pub label: String,
    pub used: f64,
    pub level: Level,
    pub reset: Option<String>,
    pub pace: Option<&'static str>,
    /// Palette slot of the profile's subscription: the footer bar's (`Bar::hue`).
    pub hue: Option<usize>,
    /// Share of the window gone, 0–1: the footer bar's tick.
    pub elapsed: Option<f64>,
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

fn weekday(ms: i64, offset: i64) -> &'static str {
    const DAYS: [&str; 7] = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
    DAYS[(crate::feed::day(ms, offset) + 4).rem_euclid(7) as usize]
}

/// "Sat 22:59 · 5d 6h" (a day or more off) or "19:29 · 3h 14m": the local reset time and how far off.
fn reset_card(reset_ms: i64, now_ms: i64, offset: i64) -> String {
    let iso = crate::activity::format_iso_ms(reset_ms);
    let clock = crate::feed::clock(&iso, offset);
    let left = crate::costs::reset_in(Some(&iso), now_ms);
    if reset_ms - now_ms >= DAY_MS { format!("resets {} {clock} · {left}", weekday(reset_ms, offset)) } else { format!("resets {clock} · {left}") }
}

/// "Weekly" for "weekly", "5-hour" stays.
fn capital(s: &str) -> String {
    let mut c = s.chars();
    c.next().map(|f| f.to_uppercase().chain(c).collect()).unwrap_or_default()
}

/// How far the use is from an even spend of the window.
fn pace_hint(p: &Pace) -> Option<&'static str> {
    let gone = p.elapsed? * 100.0;
    Some(if p.used > gone + PACE_SLACK {
        "ahead of pace"
    } else if p.used < gone - PACE_SLACK {
        "under pace"
    } else {
        "on pace"
    })
}

/// Percentage points of use around the share of the window gone that still count as "on pace".
const PACE_SLACK: f64 = 10.0;

/// "Claude", "ChatGPT".
pub fn service_name(l: &SubscriptionLimits) -> String {
    match l.service.as_str() {
        "claude" => "Claude".into(),
        "chatgpt" => "ChatGPT".into(),
        "" if l.provider.is_empty() => "Claude".into(),
        "" => capital(&l.provider),
        s => capital(s),
    }
}

/// The card's section for one profile's logins of one subscription.
fn section(group: &[&SubscriptionLimits], hue: Option<usize>, now_ms: i64, offset: i64) -> Section {
    let first = group[0];
    let name = first.profile_name.clone().unwrap_or_else(|| first.profile_id.clone());
    let title = format!("{name} · {}", service_name(first));
    let mut rows = Vec::new();
    for l in group.iter().filter(|l| l.status == "ok") {
        for w in &l.windows {
            let p = pace(w, now_ms);
            let weekly = window_span_ms(&w.id) == Some(WEEK_MS);
            rows.push(Row {
                label: capital(&w.label),
                used: p.used_pct(),
                level: level(&p, now_ms),
                reset: p.reset_ms.map(|r| reset_card(r, now_ms, offset)),
                pace: if weekly { pace_hint(&p) } else { None },
                hue,
                elapsed: p.elapsed,
            });
        }
    }
    let note = rows.is_empty().then(|| match group.iter().find(|l| l.status != "ok") {
        Some(l) if l.status == "expired" => "Login expired, sign in again".to_string(),
        Some(l) => format!("Could not read limits ({})", l.error.as_deref().unwrap_or("unknown error")),
        None => "No active limit windows".to_string(),
    });
    Section { title, rows, note }
}

/// The window the bar shows for Main's logins: the tightest weekly one, else the tightest.
fn main_window<'a>(main: &[&'a SubscriptionLimits]) -> Option<&'a SubscriptionWindow> {
    let ok = || main.iter().filter(|l| l.status == "ok").flat_map(|l| l.windows.iter());
    let tight = |a: &&SubscriptionWindow, b: &&SubscriptionWindow| a.utilization.total_cmp(&b.utilization);
    ok().filter(|w| window_span_ms(&w.id) == Some(WEEK_MS)).max_by(tight).or_else(|| ok().max_by(tight))
}

/// The footer's glance for what is known of the limits and Main's spend (`spend_usd`).
pub fn glance(limits: Known, spend_usd: Option<f64>, now_ms: i64, offset: i64) -> Glance {
    glance_split(limits, spend_usd, &[], now_ms, offset)
}

/// `glance` with Main's API spend per service family (`api_by_family`).
pub fn glance_split(limits: Known, spend_usd: Option<f64>, split: &[(String, f64)], now_ms: i64, offset: i64) -> Glance {
    let logins: &[SubscriptionLimits] = match limits {
        Known::Read(l) => &l.logins,
        _ => &[],
    };
    let main: Vec<&SubscriptionLimits> = logins.iter().filter(|l| l.profile_id == MAIN_PROFILE).collect();
    let hue = hues(logins);
    let bars: Vec<Bar> = logins
        .iter()
        .zip(hue.iter().copied())
        .filter_map(|(l, hue)| {
            let p = pace(bar_window(l).filter(|_| has_data(l))?, now_ms);
            let level = level(&p, now_ms);
            let (who, whence) = crate::costs::login_title(l);
            let resets = p.reset_ms.map(|r| format!(" · resets {}", reset_short(r, now_ms, offset))).unwrap_or_default();
            let tip = format!("{who} · {whence}: {:.0}% used ({}){resets}", p.used_pct(), p.label);
            Some(Bar { hue, pace: p, level, tip })
        })
        .collect();
    // Several subscriptions: the line speaks for the tightest; one or none: Main's, as before.
    let main_pace = if bars.len() > 1 {
        bars.iter().max_by(|a, b| a.pace.used.total_cmp(&b.pace.used)).map(|b| b.pace.clone())
    } else {
        main_window(&main).map(|w| pace(w, now_ms))
    };
    let mut level = main_pace.as_ref().map_or(Level::Normal, |p| level(p, now_ms));
    let (mut line, mut short) = match (&main_pace, limits) {
        (Some(p), _) => {
            let when = p.reset_ms.map(|r| reset_short(r, now_ms, offset));
            let resets = when.as_ref().map(|w| format!(" · resets {w}")).unwrap_or_default();
            match level {
                Level::Low | Level::Critical => (format!("Low: {:.0}% left{resets}", p.left_pct()), format!("Low: {:.0}% left", p.left_pct())),
                Level::Unused => {
                    let r = p.reset_ms.map(|r| crate::costs::reset_in(Some(&crate::activity::format_iso_ms(r)), now_ms)).unwrap_or_default();
                    (format!("{:.0}% unused · {r} left", p.left_pct()), format!("{:.0}% unused", p.left_pct()))
                }
                Level::Normal => (format!("{:.0}% used{resets}", p.used_pct()), format!("{:.0}% used", p.used_pct())),
            }
        }
        (None, Known::Loading) => ("Reading limits…".into(), "Reading…".into()),
        (None, Known::Read(_)) if main.is_empty() => ("No Claude login".into(), "No login".into()),
        (None, _) => ("Claude limits unavailable".into(), "Limits unavailable".into()),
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
        if let Some(w) = group.iter().filter_map(|x| tightest(x)).min_by(|a, b| left(a).total_cmp(&left(b)))
            && w.utilization >= CRITICAL_USED
        {
            others.push(format!("{name} {:.0}% left", left(w)));
        }
    }
    let spend = spend_usd.map(crate::costs::usd);
    // The card: Main first, then the other profiles in the order helmd lists them.
    let mut sections: Vec<Section> = Vec::new();
    if main.is_empty() {
        let note = match limits {
            Known::Loading => "Reading limits…",
            Known::Failed => "helmd could not read the limits",
            Known::Read(_) => "No Claude login",
        };
        sections.push(Section { title: "Main · Claude".to_string(), rows: Vec::new(), note: Some(note.into()) });
    }
    // A section per profile and subscription: "Main · Claude", "Main · ChatGPT".
    let mut ids: Vec<(&str, &str)> = Vec::new();
    for l in logins.iter().filter(|l| l.profile_id == MAIN_PROFILE).chain(logins.iter().filter(|l| l.profile_id != MAIN_PROFILE)) {
        let id = (l.profile_id.as_str(), l.service.as_str());
        if !ids.contains(&id) {
            ids.push(id);
            let group: Vec<&SubscriptionLimits> = logins.iter().filter(|x| x.profile_id == l.profile_id && x.service == l.service).collect();
            let hue =
                logins.iter().zip(&hue).find(|(x, h)| h.is_some() && x.profile_id == l.profile_id && x.service == l.service).and_then(|(_, h)| *h);
            sections.push(section(&group, hue, now_ms, offset));
        }
    }
    let card = Card { sections, spend: spend.clone() };
    let spends = split
        .iter()
        .filter(|(_, usd)| *usd >= 0.005)
        .map(|(family, usd)| {
            let text = crate::costs::usd(*usd);
            Spend { hue: spend_hue(logins, family, MAIN_PROFILE), tip: format!("{} API · Main: {text} ({SPEND_LABEL})", family_name(family)), text }
        })
        .collect();
    Glance { pace: main_pace, level, line, short, spend, others: (!others.is_empty()).then(|| others.join(" · ")), bars, spends, card }
}

/// Main's API spend per service family from a `usage.summary` narrowed to Main (largest first).
pub fn api_by_family(r: &UsageSummaryResult) -> Vec<(String, f64)> {
    let mut out: Vec<(String, f64)> = Vec::new();
    for m in &r.by_model {
        let t = &m.totals;
        let usd = (t.cost_usd - t.subscription_usd.unwrap_or(0.0).clamp(0.0, t.cost_usd)).max(0.0);
        let f = model_family(&m.model);
        match out.iter_mut().find(|(k, _)| *k == f) {
            Some((_, v)) => *v += usd,
            None => out.push((f, usd)),
        }
    }
    out.sort_by(|a, b| b.1.total_cmp(&a.1));
    out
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
                s.costs.personal_split = api_by_family(&r);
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
        let main = &g.card.sections[0];
        assert_eq!((main.title.as_str(), main.note.as_deref(), g.card.sections.len()), ("main · Claude", None, 1));
        let [five, wk] = &main.rows[..] else { panic!("{:?}", main.rows) };
        assert_eq!((five.label.as_str(), five.used, five.reset.as_deref(), five.pace), ("5-hour", 8.0, Some("resets 10:00 · 2h"), None));
        assert_eq!((wk.label.as_str(), wk.used, wk.reset.as_deref()), ("Weekly", 38.0, Some("resets Sat 14:00 · 2d 6h")));
        assert_eq!(wk.pace, Some("under pace"));
        assert_eq!(g.card.spend.as_deref(), Some("$31.92"));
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
    fn the_line_speaks_for_the_tightest_subscription_with_a_bar_each() {
        let warp = login("warp", "ok", json!([{ "id": "seven_day", "label": "weekly", "utilization": 60 }]));
        let main = login("main", "ok", json!([{ "id": "seven_day", "label": "weekly", "utilization": 10, "resetsAt": at(4 * DAY_MS) }]));
        let l = limits(json!({ "logins": [warp, main] }));
        let g = glance(Known::Read(&l), None, NOW, 0);
        assert_eq!(g.short, "60% used");
        assert_eq!(g.bars.len(), 2);
        let (a, b) = (g.bars[0].hue, g.bars[1].hue);
        assert!(a.is_some() && b.is_some() && a != b);
        // A lone subscription keeps the accent.
        let l = limits(json!({ "logins": [login("main", "ok", json!([{ "id": "seven_day", "label": "weekly", "utilization": 10 }]))] }));
        assert_eq!(glance(Known::Read(&l), None, NOW, 0).bars[0].hue, None);
    }

    #[test]
    fn other_profiles_stay_out_unless_nearly_spent() {
        let mut warp = login("warp", "ok", json!([{ "id": "seven_day", "label": "weekly", "utilization": 60 }]));
        warp["profileName"] = json!("Warp");
        let main = login("main", "ok", json!([{ "id": "seven_day", "label": "weekly", "utilization": 10, "resetsAt": at(4 * DAY_MS) }]));
        let l = limits(json!({ "logins": [warp.clone(), main.clone()] }));
        let g = glance(Known::Read(&l), None, NOW, 0);
        assert_eq!((g.short.as_str(), g.others.as_deref()), ("60% used", None));
        // Two profiles: Main first, then Warp, each with its own header and rows.
        let titles: Vec<&str> = g.card.sections.iter().map(|c| c.title.as_str()).collect();
        assert_eq!(titles, ["main · Claude", "Warp · Claude"]);
        let warp_row = &g.card.sections[1].rows[0];
        assert_eq!((warp_row.label.as_str(), warp_row.used, warp_row.reset.as_deref(), warp_row.pace), ("Weekly", 60.0, None, None));
        warp["windows"][0]["utilization"] = json!(96.5);
        let l = limits(json!({ "logins": [warp, main] }));
        assert_eq!(glance(Known::Read(&l), None, NOW, 0).others.as_deref(), Some("Warp 3% left"));
    }

    #[test]
    fn api_spend_shares_its_subscriptions_colour() {
        let mut warp = login("warp", "ok", json!([{ "id": "seven_day", "label": "weekly", "utilization": 5, "resetsAt": at(DAY_MS) }]));
        warp["provider"] = json!("anthropic");
        let mut main = login("main", "ok", json!([{ "id": "seven_day", "label": "weekly", "utilization": 5, "resetsAt": at(DAY_MS) }]));
        main["provider"] = json!("pi-sub-anthropic");
        let l = limits(json!({ "logins": [main, warp] }));
        let h = hues(&l.logins);
        assert_eq!(spend_hue(&l.logins, "claude", MAIN_PROFILE), h[0]);
        assert_eq!(spend_hue(&l.logins, "claude", "warp"), h[1]);
        assert_ne!(h[0], h[1]);
        assert_eq!(model_family("anthropic/claude-opus-5-5"), "claude");
        assert_eq!(model_family("anthropic/claude-opus-5-6"), "claude");
        assert_eq!(model_family("claude-sonnet-5-6"), "claude");
        assert_eq!(model_family("openai-codex/gpt-5"), "chatgpt");
        let split = [("claude".to_string(), 1.2), ("chatgpt".to_string(), 0.0)];
        let g = glance_split(Known::Read(&l), Some(1.2), &split, NOW, 0);
        assert_eq!(g.spends.len(), 1);
        assert_eq!((g.spends[0].text.as_str(), g.spends[0].tip.as_str()), ("$1.20", "Claude API · Main: $1.20 (7d)"));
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
            (Known::Read(&expired), "Claude limits unavailable", "Login expired, sign in again"),
            (Known::Read(&error), "Claude limits unavailable", "Could not read limits (HTTP 500)"),
            (Known::Read(&empty), "Claude limits unavailable", "No active limit windows"),
            (Known::Loading, "Reading limits…", "Reading limits…"),
            (Known::Failed, "Claude limits unavailable", "helmd could not read the limits"),
            (Known::Read(&none), "No Claude login", "No Claude login"),
        ] {
            let g = glance(known, None, NOW, 0);
            assert_eq!((g.pace.is_none(), g.line.as_str(), g.spend.is_none()), (true, line, true), "{known:?}");
            assert_eq!(g.card.sections.len(), 1, "{known:?}");
            assert_eq!(g.card.sections[0].note.as_deref(), Some(why), "{known:?}");
            assert!(g.card.sections[0].rows.is_empty(), "{known:?}");
        }
    }

    #[test]
    fn an_expired_login_is_one_note_next_to_a_working_profile() {
        let personal = login("personal", "expired", json!([]));
        let main =
            login("main", "ok", json!([{ "id": "seven_day", "label": "weekly", "utilization": 25, "resetsAt": at(5 * DAY_MS + 6 * HOUR_MS) }]));
        let l = limits(json!({ "logins": [personal, main] }));
        let g = glance(Known::Read(&l), Some(0.0), NOW, 0);
        let s = &g.card.sections;
        assert_eq!(s.len(), 2, "one section per profile: {s:?}");
        assert_eq!((s[0].title.as_str(), s[0].rows.len()), ("main · Claude", 1));
        assert_eq!((s[1].title.as_str(), s[1].note.as_deref(), s[1].rows.len()), ("personal · Claude", Some("Login expired, sign in again"), 0));
        assert_eq!(s[0].rows[0].reset.as_deref(), Some("resets Tue 14:00 · 5d 6h"));
        assert_eq!(g.card.spend.as_deref(), Some("$0"));
    }

    #[test]
    fn a_chatgpt_login_gets_its_own_bar_colour_and_section() {
        let claude = login("main", "ok", json!([{ "id": "seven_day", "label": "weekly", "utilization": 25, "resetsAt": at(5 * DAY_MS) }]));
        let chatgpt = json!({ "profileId": "main", "profileName": "Main", "provider": "openai-codex", "service": "chatgpt",
            "status": "ok", "fetchedAt": "",
            "windows": [{ "id": "seven_day", "label": "weekly", "utilization": 3, "resetsAt": at(6 * DAY_MS) }] });
        let l = limits(json!({ "logins": [claude, chatgpt] }));
        let g = glance(Known::Read(&l), None, NOW, 0);
        assert_eq!(g.bars.len(), 2);
        assert!(g.bars[0].hue.is_some() && g.bars[1].hue.is_some() && g.bars[0].hue != g.bars[1].hue);
        assert!(g.bars[1].tip.starts_with("ChatGPT · profile Main · openai-codex: 3% used (weekly)"), "{}", g.bars[1].tip);
        let titles: Vec<&str> = g.card.sections.iter().map(|s| s.title.as_str()).collect();
        assert_eq!(titles, ["main · Claude", "Main · ChatGPT"]);
        assert_eq!(g.card.sections[1].rows.len(), 1);
        // The card's rows carry their subscription's footer-bar colour and tick.
        assert_eq!(g.card.sections[0].rows[0].hue, g.bars[0].hue);
        assert_eq!(g.card.sections[1].rows[0].hue, g.bars[1].hue);
        assert_eq!(g.card.sections[1].rows[0].elapsed, g.bars[1].pace.elapsed);
        assert_eq!(window_span_ms("five_hour_gpt_6"), Some(5 * HOUR_MS));
    }

    #[test]
    fn pace_hints_compare_use_with_the_window_gone() {
        let hint = |used: f64| pace_hint(&pace(&weekly(used, 3 * DAY_MS + 12 * HOUR_MS), NOW));
        assert_eq!(hint(50.0), Some("on pace"));
        assert_eq!(hint(61.0), Some("ahead of pace"));
        assert_eq!(hint(39.0), Some("under pace"));
        assert!(pace_hint(&pace(&weekly(10.0, 3 * DAY_MS), NOW)).is_some());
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
