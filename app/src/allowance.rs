//! The usage counter at the foot of the sidebar: on a Claude subscription it says how much
//! allowance is left ("Claude 92% left"), plus real API spend when there is some ("Claude 92% left
//! · $0.20 API"). It never shows the total or the subscription's API-equivalent dollars; the
//! Costs view has the full breakdown. Without a subscription login it shows the cost as before.
//!
//! "API spend" is everything not covered by a subscription login (`cost_usd - subscription_usd`
//! of `status.usage`, all time, agents and threads): calls on an API key and calls with a key from
//! the environment ("other" billing), both billed at API rates.
//!
//! The allowance comes from `usage.limits` (cached 60 s in helmd). The app reads it on connect,
//! after a turn finishes (at most once a minute) and every few minutes otherwise; see
//! `App::load_limits`.

use std::time::{Duration, Instant};

use crate::protocol::{SubscriptionLimits, SubscriptionWindow, ThreadUsage, UsageLimitsResult};
use crate::state::App;

/// How long a read of `usage.limits` counts as fresh (helmd caches it as long).
pub const FRESH: Duration = Duration::from_secs(60);
/// How often the app reads it with nothing happening (usage elsewhere, resets).
pub const POLL: Duration = Duration::from_secs(5 * 60);

/// What the app knows about the subscription limits.
#[derive(Clone, Copy, Debug)]
pub enum Known<'a> {
    /// Not read yet, or being read.
    Loading,
    /// The read failed (or this helmd has no `usage.limits`).
    Failed,
    Read(&'a UsageLimitsResult),
}

/// The counter's text and its hover.
#[derive(Clone, Debug, PartialEq)]
pub struct Counter {
    pub text: String,
    pub help: String,
}

fn money(usd: f64) -> String {
    if usd < 0.005 { "$0".into() } else { format!("${usd:.2}") }
}

/// Percent left of a window, rounded down (so "100% left" means nothing used).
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

/// "Work · me@example.com: 5-hour 58% left (resets in 3h 20m), weekly 19% left (resets in 4d 6h)".
fn login_line(l: &SubscriptionLimits, now_ms: i64) -> String {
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
                let reset = crate::costs::reset_in(w.resets_at.as_deref(), now_ms);
                if reset.is_empty() {
                    format!("{} {:.0}% left", w.label, left(w))
                } else {
                    format!("{} {:.0}% left (resets in {reset})", w.label, left(w))
                }
            })
            .collect::<Vec<_>>()
            .join(", "),
    };
    format!("{who}: {what}")
}

/// The logins grouped by profile, `main` first, then in helmd's order.
fn by_profile(logins: &[SubscriptionLimits]) -> Vec<(&str, Vec<&SubscriptionLimits>)> {
    let mut groups: Vec<(&str, Vec<&SubscriptionLimits>)> = Vec::new();
    for l in logins {
        match groups.iter_mut().find(|(id, _)| *id == l.profile_id) {
            Some((_, g)) => g.push(l),
            None => groups.push((l.profile_id.as_str(), vec![l])),
        }
    }
    groups.sort_by_key(|(id, _)| *id != crate::profiles::MAIN_PROFILE);
    groups
}

/// The tightest window of a profile's logins, with the login it belongs to.
fn tightest_of<'a>(logins: &[&'a SubscriptionLimits]) -> Option<(&'a SubscriptionLimits, &'a SubscriptionWindow)> {
    logins.iter().filter_map(|l| tightest(l).map(|w| (*l, w))).min_by(|a, b| left(a.1).total_cmp(&left(b.1)))
}

/// "Claude 92% · Warp 40% left": with logins on several profiles, the tightest window of each,
/// tagged with its profile's name unless it is Main; `None` when no profile's limits are known.
fn per_profile_text(groups: &[(&str, Vec<&SubscriptionLimits>)]) -> Option<String> {
    let parts: Vec<String> = groups
        .iter()
        .filter_map(|(id, g)| {
            let (l, w) = tightest_of(g)?;
            let tag = if *id == crate::profiles::MAIN_PROFILE { "Claude" } else { l.profile_name.as_deref().unwrap_or(id) };
            Some(format!("{tag} {:.0}%", left(w)))
        })
        .collect();
    (!parts.is_empty()).then(|| format!("{} left", parts.join(" · ")))
}

/// "Profile Warp: 40% of the weekly allowance left, resets in 4d 6h".
fn profile_line(id: &str, logins: &[&SubscriptionLimits], now_ms: i64) -> String {
    let name = logins.first().and_then(|l| l.profile_name.as_deref()).unwrap_or(id);
    match tightest_of(logins) {
        Some((_, w)) => {
            let reset = crate::costs::reset_in(w.resets_at.as_deref(), now_ms);
            let reset = if reset.is_empty() { String::new() } else { format!(", resets in {reset}") };
            format!("Profile {name}: {:.0}% of the {} allowance left{reset}", left(w), w.label)
        }
        None => format!("Profile {name}: limits unknown"),
    }
}

/// The sidebar counter for `usage` (`status.usage`) and what is known of the limits.
pub fn counter(usage: &ThreadUsage, limits: Known, now_ms: i64) -> Counter {
    let cost = usage.cost_usd.max(0.0);
    let sub = usage.subscription_usd.unwrap_or(0.0).clamp(0.0, cost);
    let api = cost - sub;
    let api_note = format!("{} API spend so far (API keys and keys from the environment, billed at API rates)", money(api));
    let with_api = |head: String| if api >= 0.005 { format!("{head} · {} API", crate::costs::usd(api)) } else { head };
    let logins: &[SubscriptionLimits] = match limits {
        Known::Read(l) => &l.logins,
        _ => &[],
    };
    // No subscription login (or none known and none used): the cost, as before.
    let no_login = match limits {
        Known::Read(_) => logins.is_empty(),
        _ => sub < 0.005,
    };
    if no_login {
        return Counter { text: money(cost), help: "Cost analysis: what the spend went to".into() };
    }
    let mut help: Vec<String> = Vec::new();
    let groups = by_profile(logins);
    let pick = logins.iter().filter_map(|l| tightest(l).map(|w| (l, w))).min_by(|a, b| left(a.1).total_cmp(&left(b.1)));
    let text = match pick {
        // Logins on several profiles: one figure each, so Warp's allowance is not hidden behind Main's.
        Some(_) if groups.len() > 1 => {
            help.extend(groups.iter().map(|(id, g)| profile_line(id, g, now_ms)));
            with_api(per_profile_text(&groups).unwrap_or_default())
        }
        Some((l, w)) => {
            let reset = crate::costs::reset_in(w.resets_at.as_deref(), now_ms);
            let mut head = format!("Claude subscription: {:.0}% of the {} allowance left", left(w), w.label);
            if !reset.is_empty() {
                head.push_str(&format!(", resets in {reset}"));
            }
            if logins.len() > 1 {
                head.push_str(&format!(" (the tightest of {} logins: {})", logins.len(), l.profile_name.as_deref().unwrap_or(&l.profile_id)));
            }
            help.push(head);
            with_api(format!("Claude {:.0}% left", left(w)))
        }
        None => {
            help.push(match limits {
                Known::Loading => "Claude subscription limits: reading…".to_string(),
                Known::Failed => "Claude subscription limits: helmd could not read them".to_string(),
                Known::Read(_) => "Claude subscription limits: unknown".to_string(),
            });
            with_api("Claude limits unavailable".to_string())
        }
    };
    help.extend(logins.iter().map(|l| login_line(l, now_ms)));
    if api >= 0.005 {
        help.push(api_note);
    }
    help.push("Click for the cost analysis".into());
    Counter { text, help: help.join("\n") }
}

impl App {
    /// Read `usage.limits` now (on connect, and with the Costs view).
    pub fn load_limits(&mut self) {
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

    /// Read `usage.limits` unless the last read is younger than `fresh`.
    pub fn refresh_limits(&mut self, fresh: Duration) {
        if self.connected() && self.costs.limits_at.is_none_or(|at| at.elapsed() >= fresh) {
            self.load_limits();
        }
    }

    /// What the sidebar counter knows of the limits.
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

    const NOW: i64 = 1_800_000_000_000;

    fn usage(cost_usd: f64, subscription_usd: f64) -> ThreadUsage {
        ThreadUsage { cost_usd, subscription_usd: Some(subscription_usd), ..Default::default() }
    }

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

    #[test]
    fn subscription_shows_the_tightest_window_with_its_reset() {
        let l = limits(json!({ "logins": [login("work", "ok", json!([
            { "id": "five_hour", "label": "5-hour", "utilization": 8, "resetsAt": at(3 * 3_600_000 + 20 * 60_000) },
            { "id": "seven_day", "label": "weekly", "utilization": 81.4, "resetsAt": at(4 * 86_400_000 + 6 * 3_600_000) },
        ]))] }));
        let c = counter(&usage(3.9, 3.9), Known::Read(&l), NOW);
        assert_eq!(c.text, "Claude 18% left");
        assert!(c.help.contains("18% of the weekly allowance left, resets in 4d 6h"), "{}", c.help);
        assert!(c.help.contains("5-hour 92% left (resets in 3h 20m)"), "{}", c.help);
        assert!(!c.help.contains("$3.90") && !c.text.contains('$'), "no subscription dollars: {c:?}");
    }

    #[test]
    fn a_missing_five_hour_window_uses_the_others() {
        let l = limits(json!({ "logins": [login("work", "ok", json!([{ "id": "seven_day", "label": "weekly", "utilization": 8 }]))] }));
        assert_eq!(counter(&usage(0.0, 0.0), Known::Read(&l), NOW).text, "Claude 92% left");
    }

    #[test]
    fn api_spend_is_added_but_never_the_total() {
        let l = limits(json!({ "logins": [login("work", "ok", json!([{ "id": "five_hour", "label": "5-hour", "utilization": 8 }]))] }));
        let c = counter(&usage(4.1, 3.9), Known::Read(&l), NOW);
        assert_eq!(c.text, "Claude 92% left · $0.20 API");
        assert!(!c.help.contains("$4.10") && !c.help.contains("$3.90"), "{}", c.help);
        assert!(c.help.contains("$0.20 API spend"), "{}", c.help);
    }

    #[test]
    fn several_profiles_show_each_one_main_untagged() {
        let mut warp = login("warp", "ok", json!([{ "id": "seven_day", "label": "weekly", "utilization": 60 }]));
        warp["profileName"] = json!("Warp");
        let l = limits(json!({ "logins": [
            warp,
            login("main", "ok", json!([{ "id": "five_hour", "label": "5-hour", "utilization": 10 }])),
            login("old", "expired", json!([])),
        ] }));
        let c = counter(&usage(1.0, 1.0), Known::Read(&l), NOW);
        // Main first and untagged, then the others by name; a profile with no known limits is left out.
        assert_eq!(c.text, "Claude 90% · Warp 40% left");
        assert!(c.help.contains("Profile main: 90% of the 5-hour allowance left"), "{}", c.help);
        assert!(c.help.contains("Profile Warp: 40% of the weekly allowance left"), "{}", c.help);
        assert!(c.help.contains("Profile old: limits unknown"), "{}", c.help);
        assert!(c.help.contains("Warp · warp@example.com: weekly 40% left"), "{}", c.help);
        assert!(c.help.contains("old · old@example.com: login token expired"), "{}", c.help);
        assert_eq!(counter(&usage(4.1, 3.9), Known::Read(&l), NOW).text, "Claude 90% · Warp 40% left · $0.20 API");
    }

    #[test]
    fn several_logins_of_one_profile_show_the_tightest() {
        let l = limits(json!({ "logins": [
            login("work", "ok", json!([{ "id": "five_hour", "label": "5-hour", "utilization": 10 }])),
            login("work", "ok", json!([{ "id": "seven_day", "label": "weekly", "utilization": 60 }])),
        ] }));
        let c = counter(&usage(1.0, 1.0), Known::Read(&l), NOW);
        assert_eq!(c.text, "Claude 40% left");
        assert!(c.help.contains("tightest of 2 logins: work"), "{}", c.help);
    }

    #[test]
    fn no_subscription_login_shows_the_cost_as_before() {
        let none = limits(json!({ "logins": [] }));
        assert_eq!(counter(&usage(4.1, 0.0), Known::Read(&none), NOW).text, "$4.10");
        assert_eq!(counter(&usage(0.0, 0.0), Known::Read(&none), NOW).text, "$0");
        // Not read yet, but nothing ran on a subscription either.
        assert_eq!(counter(&usage(4.1, 0.0), Known::Loading, NOW).text, "$4.10");
        assert_eq!(counter(&usage(4.1, 0.0), Known::Failed, NOW).text, "$4.10");
    }

    #[test]
    fn unknown_limits_fall_back_without_subscription_dollars() {
        let expired = limits(json!({ "logins": [login("work", "expired", json!([]))] }));
        let error = limits(json!({ "logins": [{ "profileId": "work", "status": "error", "error": "HTTP 500" }] }));
        let empty = limits(json!({ "logins": [login("work", "ok", json!([]))] }));
        for (known, why) in [
            (Known::Read(&expired), "login token expired"),
            (Known::Read(&error), "could not read limits (HTTP 500)"),
            (Known::Read(&empty), "no active limit windows"),
            (Known::Loading, "reading…"),
            (Known::Failed, "could not read them"),
        ] {
            let c = counter(&usage(3.9, 3.9), known, NOW);
            assert_eq!(c.text, "Claude limits unavailable", "{known:?}");
            assert!(c.help.contains(why), "{known:?}: {}", c.help);
            assert!(!c.help.contains("$3.90"), "{}", c.help);
            let c = counter(&usage(4.1, 3.9), known, NOW);
            assert_eq!(c.text, "Claude limits unavailable · $0.20 API", "{known:?}");
        }
    }
}
