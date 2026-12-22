//! Costs: what the spend went to (`usage.summary`), opened from the cost counter at the foot of
//! the sidebar. A range picker, the total, a bar per day (per hour for today), the split by role
//! and by model, and the top agents and threads; a thread opens in the inspector, an agent
//! opens its pane.
//!
//! Spend is split by how it is paid for: calls on a subscription login (Claude Pro/Max) are
//! priced at API rates ("API-equivalent", not a bill), calls on an API key are real spend. What
//! Claude took past the plan's limits (extra usage, credits) has its own card and is never added in.
//! A card per subscription login (Claude, ChatGPT) shows how much of its 5-hour and weekly
//! allowance is left (`usage.limits`).
//!
//! helmd reads the numbers out of every Pi session file (threads and Orchestrator) into its usage
//! ledger, so archived threads and Orchestrator count; the router's classifier reports no cost.

use std::borrow::Cow;

use rune::{Align, Color, El, ScrollSpec, TextStyle, Tx, col, el, row, text};
use rune_kit::{Cell, Kit, SegmentedControl, Select, SortDir, Table, TableColumn, TableState};
use serde_json::json;

use crate::client::{RpcError, codes};
use crate::protocol::{
    ExtraUsage, ExtraUsageHistory, SubscriptionLimits, UsageByAgent, UsageByThread, UsageLimitsResult, UsageSummaryResult, UsageTotals,
};
use crate::state::{App, View};

/// The ranges `usage.summary` takes, with their labels.
pub const RANGES: [(&str, &str); 4] = [("today", "Today"), ("7d", "7 days"), ("30d", "30 days"), ("all", "All time")];
/// Threads the view asks for.
const TOP_THREADS: usize = 25;
const NOT_IMPLEMENTED: i64 = -32000;

pub struct Costs {
    /// Index into `RANGES`.
    pub range: usize,
    /// The profile the view is narrowed to (`usage.summary`'s `profileId`); `None` for all.
    pub profile: Option<String>,
    /// The profile dropdown is open.
    pub profile_open: bool,
    pub result: Option<UsageSummaryResult>,
    /// Subscription allowance left; `None` until read, or from an older helmd.
    pub limits: Option<UsageLimitsResult>,
    /// The last read of `usage.limits` failed (the sidebar says so); `limits` keeps the last good one.
    pub limits_failed: bool,
    pub limits_loading: bool,
    /// When `usage.limits` last answered (`App::refresh_limits`).
    pub limits_at: Option<std::time::Instant>,
    /// Main's spend at API rates over `allowance::SPEND_RANGE`, for the sidebar footer; `None`
    /// until read, or from an older helmd.
    pub personal_usd: Option<f64>,
    /// The same per service family (`allowance::api_by_family`), for the footer's coloured amounts.
    pub personal_split: Vec<(String, f64)>,
    pub personal_loading: bool,
    pub loading: bool,
    /// Another load was asked for while one ran.
    again: bool,
    pub error: Option<String>,
    pub threads: TableState,
    pub agents: TableState,
    /// Rows of `result.by_thread` / `by_agent` in the tables' order.
    pub thread_order: Vec<usize>,
    pub agent_order: Vec<usize>,
}

impl Default for Costs {
    fn default() -> Self {
        let mut threads = TableState::new().key("costs-threads");
        threads.set_sort("cost", SortDir::Descending);
        let mut agents = TableState::new().key("costs-agents");
        agents.set_sort("cost", SortDir::Descending);
        Costs {
            range: 1,
            profile: None,
            profile_open: false,
            result: None,
            limits: None,
            limits_failed: false,
            limits_loading: false,
            limits_at: None,
            personal_usd: None,
            personal_split: Vec::new(),
            personal_loading: false,
            loading: false,
            again: false,
            error: None,
            threads,
            agents,
            thread_order: Vec::new(),
            agent_order: Vec::new(),
        }
    }
}

impl Costs {
    pub fn thread(&self, i: usize) -> Option<&UsageByThread> {
        self.result.as_ref()?.by_thread.get(*self.thread_order.get(i)?)
    }

    pub fn agent(&self, i: usize) -> Option<&UsageByAgent> {
        self.result.as_ref()?.by_agent.get(*self.agent_order.get(i)?)
    }

    /// Take a new summary and keep the tables' sorts.
    pub fn apply(&mut self, result: UsageSummaryResult) {
        self.thread_order = sort_threads(&result.by_thread, self.threads.sort());
        self.agent_order = sort_agents(&result.by_agent, self.agents.sort());
        self.result = Some(result);
        self.error = None;
    }

    pub fn sort_threads(&mut self, column: &str, dir: SortDir) {
        self.threads.set_sort(column, dir);
        if let Some(r) = &self.result {
            self.thread_order = sort_threads(&r.by_thread, Some((column, dir)));
        }
    }

    pub fn sort_agents(&mut self, column: &str, dir: SortDir) {
        self.agents.set_sort(column, dir);
        if let Some(r) = &self.result {
            self.agent_order = sort_agents(&r.by_agent, Some((column, dir)));
        }
    }
}

fn by_totals(a: &UsageTotals, b: &UsageTotals, column: &str) -> std::cmp::Ordering {
    match column {
        "calls" => a.calls.cmp(&b.calls),
        "cache" => cache_share(a).total_cmp(&cache_share(b)),
        _ => a.cost_usd.total_cmp(&b.cost_usd),
    }
}

/// The order of thread rows for a sort (cost, highest first, when none).
pub fn sort_threads(rows: &[UsageByThread], sort: Option<(&str, SortDir)>) -> Vec<usize> {
    let (column, dir) = sort.unwrap_or(("cost", SortDir::Descending));
    let mut order: Vec<usize> = (0..rows.len()).collect();
    order.sort_by(|&a, &b| {
        let (x, y) = (&rows[a], &rows[b]);
        let o = match column {
            "thread" => thread_title(x).to_lowercase().cmp(&thread_title(y).to_lowercase()),
            "agent" => x.agent_id.cmp(&y.agent_id),
            "model" => x.model.cmp(&y.model),
            "kind" => thread_kind(x).cmp(&thread_kind(y)),
            "state" => thread_state(x).cmp(&thread_state(y)),
            _ => by_totals(&x.totals, &y.totals, column),
        };
        dir.apply(o).then(a.cmp(&b))
    });
    order
}

pub fn sort_agents(rows: &[UsageByAgent], sort: Option<(&str, SortDir)>) -> Vec<usize> {
    let (column, dir) = sort.unwrap_or(("cost", SortDir::Descending));
    let mut order: Vec<usize> = (0..rows.len()).collect();
    order.sort_by(|&a, &b| {
        let (x, y) = (&rows[a], &rows[b]);
        let o = match column {
            "agent" => agent_title(x).to_lowercase().cmp(&agent_title(y).to_lowercase()),
            _ => by_totals(&x.totals, &y.totals, column),
        };
        dir.apply(o).then(a.cmp(&b))
    });
    order
}

/// An error worth showing; being offline is not one (the view says "Connecting to helmd…").
pub fn keep_error(e: &RpcError) -> Option<String> {
    (e.code != codes::OFFLINE).then(|| costs_error(e))
}

fn costs_error(e: &RpcError) -> String {
    match e.code {
        codes::OFFLINE => "not connected to helmd".into(),
        codes::METHOD_NOT_FOUND | NOT_IMPLEMENTED => {
            "this helmd is older than the app and has no cost analysis: it picks it up on its next restart (helm daemon restart --when-idle)".into()
        }
        _ => e.message.clone(),
    }
}

impl App {
    /// The cost counter was clicked.
    pub fn open_costs(&mut self) {
        self.select(View::Costs);
        // The profile dropdown lists them.
        self.load_profiles();
        self.load_costs();
    }

    /// Narrow the view to one profile (`None`: all of them).
    pub fn pick_cost_profile(&mut self, profile: Option<String>) {
        self.costs.profile_open = false;
        if profile != self.costs.profile {
            self.costs.profile = profile;
            self.costs.result = None;
            self.load_costs();
        }
    }

    pub fn pick_cost_range(&mut self, i: usize) {
        if i < RANGES.len() && i != self.costs.range {
            self.costs.range = i;
            self.costs.result = None;
            self.load_costs();
        }
    }

    pub fn load_costs(&mut self) {
        if self.costs.loading {
            self.costs.again = true;
            return;
        }
        if self.client.is_none() {
            return;
        }
        self.load_limits();
        let Some(client) = &self.client else { return };
        self.costs.loading = true;
        let range = RANGES[self.costs.range].0;
        let profile = self.costs.profile.clone();
        let mut params = json!({ "range": range, "topThreads": TOP_THREADS });
        if let Some(p) = &profile {
            params["profileId"] = json!(p);
        }
        client.call("usage.summary", params, move |s: &mut App, _: &mut Tx, reply| {
            s.costs.loading = false;
            let current = RANGES[s.costs.range].0 == range && s.costs.profile == profile;
            match reply {
                Ok(v) if current => s.costs.apply(serde_json::from_value(v).unwrap_or_default()),
                Ok(_) => {}
                Err(e) => s.costs.error = keep_error(&e),
            }
            if std::mem::take(&mut s.costs.again) || !current {
                s.load_costs();
            }
        });
    }
}

// ---------------------------------------------------------------- formatting

/// "$93.57", "$1,204", "<$0.01", "$0".
pub fn usd(v: f64) -> String {
    if !v.is_finite() || v <= 0.0 {
        "$0".into()
    } else if v < 0.01 {
        "<$0.01".into()
    } else if v >= 1000.0 {
        format!("${}", group_digits(v.round() as u64))
    } else {
        format!("${v:.2}")
    }
}

/// "1,480".
pub fn group_digits(n: u64) -> String {
    let s = n.to_string();
    let mut out = String::new();
    for (i, ch) in s.chars().enumerate() {
        if i > 0 && (s.len() - i).is_multiple_of(3) {
            out.push(',');
        }
        out.push(ch);
    }
    out
}

/// "624k", "1.1M", "206M", "1.2B".
pub fn tokens(n: u64) -> String {
    let f = n as f64;
    if n >= 1_000_000_000 {
        format!("{:.1}B", f / 1e9)
    } else if n >= 100_000_000 {
        format!("{:.0}M", f / 1e6)
    } else if n >= 1_000_000 {
        format!("{:.1}M", f / 1e6)
    } else if n >= 1_000 {
        format!("{:.0}k", f / 1e3)
    } else {
        n.to_string()
    }
}

/// "79%", "<1%", "" for nothing.
pub fn percent(part: f64, whole: f64) -> String {
    if whole <= 0.0 || part <= 0.0 {
        return String::new();
    }
    let p = part / whole * 100.0;
    if p < 1.0 { "<1%".into() } else { format!("{:.0}%", p) }
}

/// "3h 20m", "2d 4h", "now": time until `resets_at`; "" without one.
pub fn reset_in(resets_at: Option<&str>, now_ms: i64) -> String {
    let Some(at) = resets_at.and_then(crate::activity::parse_iso_ms) else { return String::new() };
    let ms = at - now_ms;
    if ms <= 60_000 {
        return "now".into();
    }
    let minutes = (ms + 30_000) / 60_000;
    if minutes < 60 {
        return format!("{minutes}m");
    }
    let hours = minutes / 60;
    if hours < 48 {
        return if minutes % 60 == 0 { format!("{hours}h") } else { format!("{hours}h {}m", minutes % 60) };
    }
    let days = hours / 24;
    if hours % 24 == 0 { format!("{days}d") } else { format!("{days}d {}h", hours % 24) }
}

/// What a billing mode is, in words: its name and what it means.
pub fn billing_words(mode: &str) -> (&'static str, &'static str) {
    match mode {
        "subscription" => ("subscription login", "API-equivalent, not a bill"),
        "api" => ("API key", "billed at API rates"),
        _ => ("other", "key from the environment or unknown"),
    }
}

/// "Claude · you@example.com" (or "ChatGPT") and "profile Main · pi-sub-anthropic".
pub fn login_title(l: &SubscriptionLimits) -> (String, String) {
    let name = crate::allowance::service_name(l);
    let who = match &l.account {
        Some(a) => format!("{name} · {a}"),
        None => name,
    };
    (who, format!("profile {} · {}", l.profile_name.as_deref().unwrap_or(&l.profile_id), l.provider))
}

/// Calls that report no tokens and no cost (the router classifier): show "—", not "$0".
pub fn no_cost_data(t: &UsageTotals) -> bool {
    t.calls > 0 && t.cost_usd == 0.0 && t.input_tokens + t.output_tokens + t.cache_read_tokens == 0
}

/// Share of prompt tokens read from the cache.
pub fn cache_share(t: &UsageTotals) -> f64 {
    let prompt = (t.input_tokens + t.cache_read_tokens + t.cache_write_tokens) as f64;
    if prompt > 0.0 { t.cache_read_tokens as f64 / prompt } else { 0.0 }
}

/// "claude-opus-5-5" from "anthropic/claude-opus-5-5".
pub fn short_model(model: &str) -> &str {
    model.rsplit('/').next().unwrap_or(model)
}

/// "opus-5-6" from "anthropic/claude-opus-5-6", for the narrow model column: nearly every model is
/// a Claude, so the prefix goes; other models keep their short id ("gpt-5").
pub fn model_column(model: &str) -> &str {
    let short = short_model(model);
    short.strip_prefix("claude-").unwrap_or(short)
}

pub fn thread_title(t: &UsageByThread) -> String {
    t.name.clone().unwrap_or_else(|| t.thread_id.clone())
}

/// "agent" for an agent's own thread, else the thread kind ("coding", "simple", "trivial", "thread").
pub fn thread_kind(t: &UsageByThread) -> String {
    if t.role == "agent" { role_name("agent") } else { t.kind.clone().unwrap_or_else(|| "thread".into()) }
}

/// "archived", or its state in words ("needs input").
pub fn thread_state(t: &UsageByThread) -> String {
    if t.archived { "archived".into() } else { t.state.clone().unwrap_or_default().replace('_', " ") }
}

pub fn agent_title(c: &UsageByAgent) -> String {
    c.name.clone().unwrap_or_else(|| c.agent_id.clone())
}

/// What a role means, in a few words.
/// A role's display name (the role id stays as helmd sends it).
pub fn role_name(role: &str) -> String {
    match role {
        "dispatch" | "bridge" => "admiral".into(),
        "agent" => "captain".into(),
        "thread" => "crew".into(),
        other => other.into(),
    }
}

pub fn role_blurb(role: &str) -> &'static str {
    match role {
        // "bridge": the role's name in a helmd from before the rename.
        "dispatch" | "bridge" => "orchestration agent",
        "agent" => "captains' own turns",
        "thread" => "crew threads",
        "compaction" => "context summaries",
        "summary" => "recent-work summaries",
        "classifier" => "router classifier (no cost data)",
        "activity" => "activity summaries",
        _ => "",
    }
}

const MONTHS: [&str; 12] = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/// "Nov 24" from "2026-11-24"; "14:00" from "2026-11-24T14".
pub fn point_label(start: &str) -> String {
    if let Some((_, hour)) = start.split_once('T') {
        return format!("{hour}:00");
    }
    let mut parts = start.split('-').skip(1);
    match (parts.next().and_then(|m| m.parse::<usize>().ok()), parts.next().and_then(|d| d.parse::<u32>().ok())) {
        (Some(m), Some(d)) if (1..=12).contains(&m) => format!("{} {d}", MONTHS[m - 1]),
        _ => start.to_string(),
    }
}

/// Which bars get a label under them: about six, always the first and the last.
pub fn labelled(i: usize, n: usize) -> bool {
    if n <= 8 {
        // Every other bar, ending on the last: a label is wider than its bar, so neighbours
        // would overlap in a narrow pane.
        return (n - 1 - i).is_multiple_of(2);
    }
    let step = n.div_ceil(6);
    i == n - 1 || (i.is_multiple_of(step) && n - 1 - i >= step / 2)
}

// ---------------------------------------------------------------- view

fn label(k: &Kit, t: &str) -> El {
    text(t.to_string()).font(k.ty.small_medium).color(k.c.text_faint)
}

fn card(k: &Kit, key: &str) -> El {
    col().key(key.to_string()).w_full().gap(10.0).px(16.0).py(14.0).radius(10.0).fill(k.c.surface_raised_base).border(1.0, k.c.border_weak)
}

/// Colours for the role and model shares, calm and distinct in both themes.
fn palette(k: &Kit, i: usize) -> Color {
    let l = if k.dark { 0.68 } else { 0.58 };
    let hues = [250.0, 165.0, 75.0, 25.0, 300.0, 200.0];
    rune::oklch(l, 0.1, hues[i % hues.len()])
}

/// A subscription's colour (`allowance::hues`): the same in the sidebar's bars and the card.
pub fn sub_color(k: &Kit, hue: Option<usize>) -> Color {
    hue.map_or(k.c.icon_accent, |i| palette(k, i))
}

fn role_color(k: &Kit, role: &str) -> Color {
    match role {
        "dispatch" | "bridge" => palette(k, 0),
        "agent" => palette(k, 1),
        "thread" => palette(k, 2),
        "compaction" => palette(k, 3),
        "summary" => palette(k, 4),
        "activity" => palette(k, 5),
        _ => k.c.text_faint,
    }
}

/// A track with a filled part `share` (0–1) wide.
fn share_bar(k: &Kit, share: f64, color: Color) -> El {
    let track = k.c.text_faint;
    rune::canvas_with(move |size, _| crate::dither::share_bar(size, share, color, track)).w_full().h(6.0)
}

fn headline(s: &App, k: &Kit, r: &UsageSummaryResult) -> El {
    let t = &r.total;
    let big = TextStyle { size: 30.0, ..k.ty.body_medium };
    let since = r.since.as_deref().or(r.first_at.as_deref()).map(|d| point_label(d.get(..10).unwrap_or(d)));
    let range = RANGES[s.costs.range].1;
    let mut sub = vec![format!("{} model calls", group_digits(t.calls))];
    if let Some(since) = since {
        sub.push(format!("since {since}"));
    }
    let stat = |name: &str, value: String, help: &str| {
        col()
            .gap(2.0)
            .help(help.to_string())
            .child(text(value).font(k.ty.ui_medium).color(k.c.text_base))
            .child(text(name.to_string()).font(k.ty.small).color(k.c.text_faint))
    };
    let stats = row()
        .key("costs-tokens")
        .gap(28.0)
        .flex_wrap()
        .child(stat("input", tokens(t.input_tokens), "Uncached input tokens"))
        .child(stat("output", tokens(t.output_tokens), "Output tokens"))
        .child(stat("cache read", tokens(t.cache_read_tokens), "Prompt tokens read from the cache (about a tenth of the input price)"))
        .child(stat("cache write", tokens(t.cache_write_tokens), "Prompt tokens written to the cache"))
        .child(stat(
            "of the prompt from cache",
            format!("{:.0}%", r.cache_read_share * 100.0),
            "Cache reads / (input + cache reads + cache writes): caching is what keeps long crew threads cheap",
        ));
    let split = (!r.by_billing.is_empty() && t.cost_usd > 0.0).then(|| billing_line(k, r));
    let mut head = col()
        .key("costs-headline")
        .gap(8.0)
        .child(
            row().gap(10.0).items_end().child(text(usd(t.cost_usd)).key("costs-total").font(big).color(k.c.text_strong)).child(
                text(if s.costs.range == 0 || s.costs.range == 3 { range.to_lowercase() } else { format!("last {range}") })
                    .font(k.ty.ui)
                    .color(k.c.text_muted)
                    .mb(5.0),
            ),
        )
        .child(text(sub.join(" · ")).font(k.ty.small).color(k.c.text_faint));
    if let Some(split) = split {
        head = head.child(split);
    }
    head.child(stats.mt(6.0))
}

/// "$0.40 billed at API rates · $4.87 on a subscription login (API-equivalent)".
fn billing_line(k: &Kit, r: &UsageSummaryResult) -> El {
    let cost = |m: &str| r.billing(m).map_or(0.0, |t| t.cost_usd);
    let stat = |key: &str, value: f64, what: &str, help: &str| {
        row()
            .key(key.to_string())
            .gap(5.0)
            .items_end()
            .help(help.to_string())
            .shrink()
            .child(text(usd(value)).font(k.ty.ui_medium).color(k.c.text_base))
            .child(text(what.to_string()).font(k.ty.small).color(k.c.text_faint).truncate().shrink())
    };
    let mut line = row()
        .key("costs-billing-line")
        .w_full()
        .gap(20.0)
        .flex_wrap()
        .child(stat("costs-api", cost("api"), "billed at API rates", "Calls on an API key: real spend"))
        .child(stat(
            "costs-subscription",
            cost("subscription"),
            "on a subscription login (API-equivalent)",
            "Calls on a subscription login (Claude Pro/Max), priced at API rates. Not a bill: whether a call drew on the plan or on extra usage is not known",
        ));
    if cost("other") > 0.0 {
        line = line.child(stat("costs-other", cost("other"), "other", "Calls whose credential Helm cannot tell (a key from the environment)"));
    }
    line
}

/// Spend by how it is paid for.
fn billing_card(k: &Kit, r: &UsageSummaryResult) -> El {
    let total = r.total.cost_usd;
    let mut c = card(k, "costs-billing").child(label(k, "By billing"));
    for (i, b) in r.by_billing.iter().filter(|b| b.totals.calls > 0).enumerate() {
        let (name, blurb) = billing_words(&b.billing);
        c = c.child(share_row(k, format!("billing-{}", b.billing), palette(k, i + 1), (name.to_string(), blurb.to_string()), &b.totals, total));
    }
    c
}

/// The logins of one profile (all of them for `None`).
pub fn limits_for(limits: &UsageLimitsResult, profile: Option<&str>) -> UsageLimitsResult {
    let mut out = limits.clone();
    if let Some(p) = profile {
        out.logins.retain(|l| l.profile_id == p);
    }
    out
}

/// Allowance left per subscription login (Claude, ChatGPT): a bar per window, filled by what is used.
fn limits_card(k: &Kit, limits: &UsageLimitsResult, now_ms: i64) -> El {
    let mut c = card(k, "costs-limits").child(label(k, "Subscription allowance left"));
    let hues = crate::allowance::hues(&limits.logins);
    for (i, l) in limits.logins.iter().enumerate() {
        let (who, whence) = login_title(l);
        let tint = hues[i];
        let mut login = col().key(format!("limits-{i}")).w_full().gap(6.0).child(
            row()
                .w_full()
                .gap(8.0)
                .center_y()
                .children(tint.map(|_| el().key(format!("limits-{i}-swatch")).size(8.0, 8.0).radius(2.0).fill(crate::costs::sub_color(k, tint))))
                .child(crate::ui::line(text(who).font(k.ty.ui_medium).color(k.c.text_base)))
                .child(text(whence).font(k.ty.small).color(k.c.text_faint).truncate().grow(1.0).shrink()),
        );
        let note = match l.status.as_str() {
            "expired" => Some("login token expired; Pi refreshes it on the next call that uses it".to_string()),
            "error" => Some(format!("could not read limits: {}", l.error.as_deref().unwrap_or("unknown error"))),
            _ if l.windows.is_empty() => Some("no active limit windows reported".to_string()),
            _ => None,
        };
        if let Some(note) = note {
            login = login.child(text(note).font(k.ty.small).color(k.c.text_muted).wrap_anywhere());
        }
        for w in &l.windows {
            let used = w.utilization.clamp(0.0, 100.0);
            // Several subscriptions: each in its own colour, as in the sidebar; one: by how much is used.
            let color = if tint.is_some() {
                crate::costs::sub_color(k, tint)
            } else if used >= 90.0 {
                k.c.danger.icon
            } else if used >= 75.0 {
                k.c.warning.icon
            } else {
                palette(k, 1)
            };
            let reset = reset_in(w.resets_at.as_deref(), now_ms);
            let detail = if reset.is_empty() { format!("{used:.0}% used") } else { format!("{used:.0}% used · resets in {reset}") };
            login = login.child(
                col()
                    .key(format!("limits-{i}-{}", w.id))
                    .w_full()
                    .gap(4.0)
                    .child(
                        row()
                            .w_full()
                            .gap(8.0)
                            .center_y()
                            .child(crate::ui::line(text(w.label.clone()).font(k.ty.small_medium).color(k.c.text_base)))
                            .child(text(detail).font(k.ty.small).color(k.c.text_faint).truncate().grow(1.0).shrink())
                            .child(
                                text(format!("{:.0}% left", 100.0 - used))
                                    .font(k.ty.ui_medium)
                                    .color(k.c.text_base)
                                    .w(80.0)
                                    .shrink()
                                    .align(Align::End),
                            ),
                    )
                    .child(share_bar(k, used / 100.0, color)),
            );
        }
        if let Some(x) = &l.extra_usage {
            login = login.child(text(format!("extra usage: {}", extra_words(x))).font(k.ty.small).color(k.c.text_faint));
        }
        c = c.child(login);
    }
    c
}

/// An extra-usage amount: "$12.50", or "12.50 EUR" for another currency.
fn credits(v: f64, currency: Option<&str>) -> String {
    currency.map_or_else(|| usd(v), |c| format!("{v:.2} {c}"))
}

/// "$117.22 this month, no monthly limit", "$12.50 of $50.00 this month", "off (out of credits)".
pub fn extra_words(x: &ExtraUsage) -> String {
    let money = |v: f64| credits(v, x.currency.as_deref());
    if x.enabled == Some(false) {
        let off = x.reason.as_ref().map_or_else(|| "off".to_string(), |r| format!("off ({r})"));
        return match x.used_usd {
            Some(v) if v > 0.0 => format!("{off}, {} used this month", money(v)),
            _ => off,
        };
    }
    match (x.used_usd, x.limit_usd) {
        (None, _) => "on, amount unknown".into(),
        (Some(v), None) => format!("{} this month, no monthly limit", money(v)),
        (Some(v), Some(l)) => format!("{} of {} this month{}", money(v), money(l), if x.limit_reached { ", limit reached" } else { "" }),
    }
}

/// "Nov 24 14:05", local time.
fn local_time(iso: &str, offset: i64) -> String {
    let Some(ms) = crate::activity::parse_iso_ms(iso) else { return iso.to_string() };
    let local = crate::activity::format_iso_ms(ms + offset * 1000);
    format!("{} {}", point_label(local.get(..10).unwrap_or("")), crate::feed::clock(iso, offset))
}

/// "Board ~$2.50 · unattributed ~$1.00": who drove the growth, an estimate.
pub fn extra_estimate(h: &ExtraUsageHistory) -> String {
    let money = |v: f64| credits(v, h.current.currency.as_deref());
    let mut parts: Vec<String> = h.by_agent.iter().map(|a| format!("{} ~{}", a.name, money(a.estimated_usd))).collect();
    if h.unattributed_usd > 0.0 {
        parts.push(format!("unattributed ~{}", money(h.unattributed_usd)));
    }
    parts.join(" · ")
}

/// Days listed per login; earlier ones are summed in one line.
const EXTRA_DAYS: usize = 10;

/// Claude extra usage per login: this month's total and what was added per day in the range.
/// Credits, so it stands apart from the API-equivalent dollars.
fn extra_card(k: &Kit, logins: &[ExtraUsageHistory], offset: i64) -> El {
    let faint = |t: String| text(t).font(k.ty.small).color(k.c.text_faint);
    let mut c = card(k, "costs-extra").child(
        col()
            .w_full()
            .gap(2.0)
            .child(label(k, "Claude extra usage"))
            .child(faint("Credits Anthropic reports for the account, not part of the costs on this page".into()).wrap_anywhere()),
    );
    for (i, h) in logins.iter().enumerate() {
        let money = |v: f64| credits(v, h.current.currency.as_deref());
        let name = h.profile_name.as_deref().unwrap_or(&h.profile_id);
        let who = h.account.as_ref().map_or_else(|| name.to_string(), |a| format!("{name} · {a}"));
        let mut login = col().key(format!("extra-{i}")).w_full().gap(5.0).child(
            row()
                .w_full()
                .gap(8.0)
                .center_y()
                .help(format!("Read {}, recorded since {}", local_time(&h.as_of, offset), local_time(&h.since, offset)))
                .child(text(who).font(k.ty.ui_medium).color(k.c.text_base).truncate().grow(1.0).shrink())
                .child(crate::ui::line(text(extra_words(&h.current)).font(k.ty.small).color(k.c.text_muted))),
        );
        if h.added_usd <= 0.0 {
            if h.current.enabled != Some(false) {
                login = login.child(faint(format!("nothing added in this range (recorded since {})", local_time(&h.since, offset))));
            }
            c = c.child(login);
            continue;
        }
        login = login.child(faint(format!("{} added in this range (recorded since {})", money(h.added_usd), local_time(&h.since, offset))));
        let max = h.days.iter().map(|d| d.added_usd).fold(0.0, f64::max);
        let (earlier, shown) = h.days.split_at(h.days.len().saturating_sub(EXTRA_DAYS));
        if !earlier.is_empty() {
            let sum: f64 = earlier.iter().map(|d| d.added_usd).sum();
            login = login.child(faint(format!("{} on {} earlier days", money(sum), earlier.len())));
        }
        for d in shown {
            login = login.child(
                row()
                    .key(format!("extra-{i}-{}", d.day))
                    .w_full()
                    .gap(12.0)
                    .center_y()
                    .child(faint(point_label(&d.day)).w(56.0).shrink())
                    .child(col().grow(1.0).child(share_bar(k, if max > 0.0 { d.added_usd / max } else { 0.0 }, palette(k, 2))))
                    .child(text(format!("+{}", money(d.added_usd))).font(k.ty.small).color(k.c.text_base).w(72.0).shrink().align(Align::End)),
            );
        }
        for g in &h.gaps {
            let (from, to) = (local_time(&g.from, offset), local_time(&g.to, offset));
            login = login
                .child(faint(format!("+{} between {from} and {to}: not read in between, so the day is unknown", money(g.added_usd))).wrap_anywhere());
        }
        login = login.child(
            faint(format!("Estimate by agent: {}", extra_estimate(h)))
                .key(format!("extra-{i}-estimate"))
                .wrap_anywhere()
                .help("The growth split by API-equivalent cost of the calls on this login in the same hours. Unattributed: Helm made no such calls then, so the account was probably used elsewhere"),
        );
        c = c.child(login);
    }
    c
}

const CHART_H: f32 = 120.0;

fn trend_chart(k: &Kit, r: &UsageSummaryResult) -> El {
    let max = r.trend.iter().map(|p| p.cost_usd).fold(0.0, f64::max);
    let n = r.trend.len();
    let mut bars = row().key("costs-bars").w_full().h(CHART_H).gap(if n > 40 { 1.0 } else { 3.0 }).items_end();
    let mut labels = row().w_full().gap(if n > 40 { 1.0 } else { 3.0 });
    for (i, p) in r.trend.iter().enumerate() {
        let h = if max > 0.0 { (p.cost_usd / max * CHART_H as f64) as f32 } else { 0.0 };
        let tip = if p.subscription_usd.unwrap_or(0.0) > 0.0 {
            format!(
                "{}: {} ({} on a subscription login) · {} calls",
                point_label(&p.start),
                usd(p.cost_usd),
                usd(p.subscription_usd.unwrap_or(0.0)),
                group_digits(p.calls)
            )
        } else {
            format!("{}: {} · {} calls", point_label(&p.start), usd(p.cost_usd), group_digits(p.calls))
        };
        let bar = col().key(format!("bar-{}", p.start)).grow(1.0).h(CHART_H).justify_end().help(tip).child(if p.cost_usd > 0.0 {
            let ink = k.c.icon_accent;
            rune::canvas_with(move |size, _| crate::dither::column(size, ink)).w_full().h(h.max(2.0))
        } else {
            el().w_full().h(1.0).fill(k.c.border_weak)
        });
        bars = bars.child(bar);
        let tag = if labelled(i, n) { point_label(&p.start) } else { String::new() };
        labels = labels.child(text(tag).font(k.ty.text_xsmall).color(k.c.text_faint).grow(1.0).w(0.0));
    }
    let title = if r.trend_unit == "hour" { "By hour" } else { "By day" };
    let peak = r.trend.iter().max_by(|a, b| a.cost_usd.total_cmp(&b.cost_usd)).filter(|p| p.cost_usd > 0.0);
    let mut head = row().w_full().child(label(k, title)).child(el().grow(1.0));
    if let Some(p) = peak {
        head = head.child(text(format!("peak {} on {}", usd(p.cost_usd), point_label(&p.start))).font(k.ty.small).color(k.c.text_faint));
    }
    card(k, "costs-trend").child(head).child(col().w_full().gap(4.0).child(bars).child(labels))
}

/// One row of a breakdown: a colour, a name and what it means, a share bar, the cost and share.
fn share_row(k: &Kit, key: String, color: Color, (name, blurb): (String, String), t: &UsageTotals, total: f64) -> El {
    let share = if total > 0.0 { t.cost_usd / total } else { 0.0 };
    let cost = if no_cost_data(t) { "—".to_string() } else { usd(t.cost_usd) };
    col()
        .key(key)
        .w_full()
        .gap(5.0)
        .child(
            row()
                .w_full()
                .gap(8.0)
                .center_y()
                .child(el().size(8.0, 8.0).radius(2.0).fill(color))
                .child(crate::ui::line(text(name).font(k.ty.ui_medium).color(k.c.text_base)))
                .child(text(blurb).font(k.ty.small).color(k.c.text_faint).truncate().grow(1.0).shrink())
                .child(crate::ui::line(text(format!("{} calls", group_digits(t.calls))).font(k.ty.small).color(k.c.text_faint)))
                .child(text(percent(t.cost_usd, total)).font(k.ty.small).color(k.c.text_muted).w(36.0).shrink().align(Align::End))
                .child(text(cost).font(k.ty.ui_medium).color(k.c.text_base).w(72.0).shrink().align(Align::End)),
        )
        .child(share_bar(k, share, color))
}

fn roles_card(k: &Kit, r: &UsageSummaryResult) -> El {
    let total = r.total.cost_usd;
    let mut c = card(k, "costs-roles").child(label(k, "By role"));
    let mut roles: Vec<_> = r.by_role.iter().filter(|x| x.totals.calls > 0).collect();
    roles.sort_by(|a, b| b.totals.cost_usd.total_cmp(&a.totals.cost_usd).then(b.totals.calls.cmp(&a.totals.calls)));
    for x in roles {
        c = c.child(share_row(
            k,
            format!("role-{}", x.role),
            role_color(k, &x.role),
            (role_name(&x.role), role_blurb(&x.role).to_string()),
            &x.totals,
            total,
        ));
    }
    c
}

fn models_card(k: &Kit, r: &UsageSummaryResult) -> El {
    let total = r.total.cost_usd;
    let mut c = card(k, "costs-models").child(label(k, "By model"));
    for (i, m) in r.by_model.iter().enumerate() {
        let provider = m.model.split('/').next().unwrap_or("").to_string();
        let blurb = format!("{provider} · {}% cached", (cache_share(&m.totals) * 100.0).round());
        let blurb = if no_cost_data(&m.totals) { format!("{provider} · no cost data") } else { blurb };
        c = c.child(share_row(k, format!("model-{i}"), palette(k, i), (short_model(&m.model).to_string(), blurb), &m.totals, total));
    }
    c
}

/// Shown once more than main has spent: each agent counts under the profile it uses now.
fn show_profiles(r: &UsageSummaryResult) -> bool {
    r.by_profile.len() > 1 || r.by_profile.iter().any(|c| c.profile_id != "main")
}

fn profiles_card(k: &Kit, r: &UsageSummaryResult) -> El {
    let total = r.total.cost_usd;
    let mut c = card(k, "costs-profiles").child(label(k, "By profile"));
    for (i, ch) in r.by_profile.iter().enumerate() {
        let name = ch.name.clone().unwrap_or_else(|| ch.profile_id.clone());
        let blurb = if ch.profile_id == "main" { "Pi's own login; Admiral and router too".to_string() } else { ch.profile_id.clone() };
        c = c.child(share_row(k, format!("profile-{}", ch.profile_id), palette(k, i), (name, blurb), &ch.totals, total));
    }
    c
}

fn table_height(rows: usize) -> f32 {
    30.0 + 28.0 * rows.max(1) as f32 + 2.0
}

fn agents_table(s: &App, k: &Kit) -> El {
    let n = s.costs.agent_order.len();
    let total = s.costs.result.as_ref().map_or(0.0, |r| r.total.cost_usd);
    let table = Table::new(
        |s: &App| &s.costs.agents,
        |s: &mut App| &mut s.costs.agents,
        |s: &App| s.costs.agent_order.len(),
        |s: &App, i| Cow::Borrowed(s.costs.agent(i).map_or("", |c| c.agent_id.as_str())),
    )
    .name("Top captains by cost")
    .column(TableColumn::new("agent", "Captain").flex(2.0).min(140.0).sortable())
    .column(TableColumn::new("calls", "Calls").width(80.0).align(Align::End).sortable())
    .column(TableColumn::new("cache", "Cached").width(80.0).align(Align::End).sortable())
    .column(TableColumn::new("share", "Share").width(70.0).align(Align::End))
    .column(TableColumn::new("cost", "Cost").width(90.0).align(Align::End).sortable())
    .cell(move |s: &App, i, col| {
        let Some(c) = s.costs.agent(i) else { return Cell::text("") };
        match col {
            "agent" => {
                let name = agent_title(c);
                if c.archived { Cell::text(format!("{name} (archived)")).muted() } else { Cell::text(name) }
            }
            "calls" => Cell::text(group_digits(c.totals.calls)).mono().muted(),
            "cache" => Cell::text(format!("{:.0}%", cache_share(&c.totals) * 100.0)).mono().muted(),
            "share" => Cell::text(percent(c.totals.cost_usd, total)).mono().muted(),
            _ => Cell::text(usd(c.totals.cost_usd)).mono(),
        }
    })
    .on_sort(|s: &mut App, col, dir, _| s.costs.sort_agents(col, dir))
    .on_select(|s: &mut App, id, _| {
        if s.costs.result.as_ref().is_some_and(|r| r.by_agent.iter().any(|c| c.agent_id == id && c.name.is_some())) {
            s.select(View::Agent(id.to_string()));
        }
    })
    .build(s, k);
    card(k, "costs-agents")
        .child(label(k, "Top captains"))
        .child(col().key("costs-agents-table").w_full().h(table_height(n)).child(table.h(table_height(n))))
}

fn threads_table(s: &App, k: &Kit) -> El {
    let n = s.costs.thread_order.len();
    let table = Table::new(
        |s: &App| &s.costs.threads,
        |s: &mut App| &mut s.costs.threads,
        |s: &App| s.costs.thread_order.len(),
        |s: &App, i| Cow::Borrowed(s.costs.thread(i).map_or("", |t| t.thread_id.as_str())),
    )
    .name("Top crew by cost")
    .column(TableColumn::new("thread", "Crew thread").flex(3.0).min(160.0).sortable())
    .column(TableColumn::new("kind", "Kind").width(78.0).sortable())
    .column(TableColumn::new("state", "State").width(92.0).sortable())
    .column(TableColumn::new("agent", "Captain").flex(1.0).min(80.0).sortable())
    .column(TableColumn::new("model", "Model").flex(1.0).min(90.0).sortable())
    .column(TableColumn::new("calls", "Calls").width(64.0).align(Align::End).sortable())
    .column(TableColumn::new("cache", "Cached").width(70.0).align(Align::End).sortable())
    .column(TableColumn::new("cost", "Cost").width(80.0).align(Align::End).sortable())
    .cell(|s: &App, i, col| {
        let Some(t) = s.costs.thread(i) else { return Cell::text("") };
        let dim = |c: Cell| if t.archived { c.muted() } else { c };
        match col {
            "thread" => dim(Cell::text(thread_title(t))),
            "kind" => Cell::text(thread_kind(t)).muted(),
            "state" => Cell::text(thread_state(t)).muted(),
            "agent" => {
                let name = s.costs.result.as_ref().and_then(|r| r.by_agent.iter().find(|c| c.agent_id == t.agent_id)).map(agent_title);
                Cell::text(name.unwrap_or_else(|| t.agent_id.clone())).muted()
            }
            "model" => Cell::text(t.model.as_deref().map(model_column).unwrap_or("").to_string()).muted(),
            "calls" => Cell::text(group_digits(t.totals.calls)).mono().muted(),
            "cache" => Cell::text(format!("{:.0}%", cache_share(&t.totals) * 100.0)).mono().muted(),
            _ => dim(Cell::text(usd(t.totals.cost_usd)).mono()),
        }
    })
    .on_sort(|s: &mut App, col, dir, _| s.costs.sort_threads(col, dir))
    .on_select(|s: &mut App, id, _| s.open_thread(id))
    .build(s, k);
    let count = s.costs.result.as_ref().map_or(0, |r| r.thread_count as usize);
    let title = if count > n { format!("Top crew ({n} of {count})") } else { format!("Crew ({n})") };
    card(k, "costs-threads")
        .child(
            row()
                .w_full()
                .child(label(k, &title))
                .child(el().grow(1.0))
                .child(crate::ui::line(text("click a crew thread to read it").font(k.ty.small).color(k.c.text_faint))),
        )
        .child(col().key("costs-threads-table").w_full().h(table_height(n)).child(table.h(table_height(n))))
}

const ALL_PROFILES: &str = "All profiles";

/// The profiles to narrow to, as `(id, name)`: the known ones, plus the picked one if it is gone.
pub fn profile_options(s: &App) -> Vec<(String, String)> {
    let mut out: Vec<(String, String)> = s.profiles.all().iter().map(|p| (p.id.clone(), p.name.clone())).collect();
    if let Some(p) = &s.costs.profile
        && !out.iter().any(|(id, _)| id == p)
    {
        out.push((p.clone(), p.clone()));
    }
    out
}

/// "All profiles", "Main", "Warp": shown once there is more than one profile (or one is picked).
fn profile_select(s: &App, k: &Kit, layer: &mut Vec<El>) -> Option<El> {
    let options = profile_options(s);
    if options.len() < 2 && s.costs.profile.is_none() {
        return None;
    }
    let mut names: Vec<&str> = vec![ALL_PROFILES];
    names.extend(options.iter().map(|(_, n)| n.as_str()));
    let current = match &s.costs.profile {
        Some(p) => options.iter().find(|(id, _)| id == p).map_or(ALL_PROFILES, |(_, n)| n.as_str()),
        None => ALL_PROFILES,
    };
    let select = Select::new("costs-profile", &names)
        .label("Profile")
        .current(Some(current))
        .width(180.0)
        .open(s.costs.profile_open)
        .on_toggle(|s: &mut App| s.costs.profile_open = !s.costs.profile_open)
        .on_close(|s: &mut App| s.costs.profile_open = false)
        .on_choose(move |s: &mut App, v: &str, _| {
            let id = profile_options(s).into_iter().find(|(_, n)| n == v).map(|(id, _)| id);
            s.pick_cost_profile(id);
        })
        .build(k, layer);
    Some(select)
}

pub fn costs_pane(s: &App, k: &Kit, layer: &mut Vec<El>) -> El {
    let names: Vec<&str> = RANGES.iter().map(|r| r.1).collect();
    let picker = SegmentedControl::new(&names, Some(s.costs.range))
        .label("Range")
        .fit()
        .on_pick(|s: &mut App, i, _| s.pick_cost_range(i))
        .build(k)
        .key("costs-range");
    let mut top = row().w_full().gap(12.0).center_y().flex_wrap().child(picker);
    if let Some(select) = profile_select(s, k, layer) {
        top = top.child(select);
    }
    top = top.child(el().grow(1.0));
    if s.costs.loading {
        top = top.child(text("updating…").font(k.ty.small).color(k.c.text_faint));
    }
    let mut body = col().key("costs-body").w_full().max_w(860.0).gap(16.0).px(28.0).py(20.0).child(top);
    if !s.connected() {
        body = body.child(text("Not connected to helmd.").font(k.ty.ui).color(k.c.warning.icon));
    }
    if let Some(err) = &s.costs.error {
        body = body.child(text(err.clone()).key("costs-error").font(k.ty.small).color(k.c.danger.icon).wrap_anywhere());
    }
    match &s.costs.result {
        Some(r) => {
            body = body.child(headline(s, k, r));
            if let Some(limits) = s.costs.limits.as_ref().map(|l| limits_for(l, s.costs.profile.as_deref())).filter(|l| !l.logins.is_empty()) {
                body = body.child(limits_card(k, &limits, crate::activity::now_ms()));
            }
            if !r.extra_usage.is_empty() {
                body = body.child(extra_card(k, &r.extra_usage, crate::feed::local_offset()));
            }
            if r.total.calls == 0 {
                body = body.child(text("Nothing was spent in this range.").font(k.ty.ui).color(k.c.text_muted));
            } else {
                body = body.child(trend_chart(k, r));
                if r.by_billing.iter().filter(|b| b.totals.calls > 0).count() > 0 {
                    body = body.child(billing_card(k, r));
                }
                body = body.child(roles_card(k, r)).child(models_card(k, r));
                if show_profiles(r) && s.costs.profile.is_none() {
                    body = body.child(profiles_card(k, r));
                }
                body = body.child(agents_table(s, k)).child(threads_table(s, k));
            }
            if !r.notes.is_empty() {
                let mut notes = col().key("costs-notes").gap(4.0);
                for n in &r.notes {
                    notes = notes.child(text(n.clone()).font(k.ty.small).color(k.c.text_faint).wrap_anywhere());
                }
                body = body.child(notes);
            }
        }
        None if s.costs.error.is_none() && s.connected() => {
            body = body.child(text("Reading usage…").font(k.ty.ui).color(k.c.text_faint));
        }
        None if s.costs.error.is_none() => {
            body = body.child(text("Connecting to helmd…").font(k.ty.ui).color(k.c.warning.icon));
        }
        None => {}
    }
    let scroll = col()
        .key("costs-scroll")
        .w_full()
        .grow(1.0)
        .min_h(0.0)
        .scroll(ScrollSpec { stick_bottom: false })
        .scroll_edge_fade(12.0)
        .child(col().w_full().items_center().child(body));
    col().key("costs-pane").w_full().h_full().min_h(0.0).child(scroll)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn summary() -> UsageSummaryResult {
        serde_json::from_value(json!({
            "range": "7d", "until": "2026-11-25T17:00:00Z",
            "total": { "calls": 10, "inputTokens": 10, "outputTokens": 5, "cacheReadTokens": 80, "cacheWriteTokens": 10, "costUsd": 4.5 },
            "cacheReadShare": 0.8, "byRole": [], "byModel": [], "trendUnit": "day", "trend": [], "notes": [], "threadCount": 3,
            "byAgent": [
                { "agentId": "a", "name": "Zed", "calls": 1, "costUsd": 1.0 },
                { "agentId": "b", "name": "Amy", "calls": 9, "costUsd": 3.5 }
            ],
            "byThread": [
                { "threadId": "a-1", "agentId": "a", "role": "thread", "name": "beta", "calls": 2, "costUsd": 2.0, "archived": true },
                { "threadId": "b-1", "agentId": "b", "role": "thread", "name": "Alpha", "calls": 7, "costUsd": 0.5 },
                { "threadId": "b-agent", "agentId": "b", "role": "agent", "calls": 1, "costUsd": 2.0, "inputTokens": 5, "cacheReadTokens": 95 }
            ]
        }))
        .unwrap()
    }

    #[test]
    fn roles_show_their_display_names() {
        assert_eq!((role_name("dispatch"), role_blurb("dispatch")), ("admiral".into(), "orchestration agent"));
        assert_eq!((role_name("agent"), role_blurb("agent")), ("captain".into(), "captains' own turns"));
        assert_eq!((role_name("thread"), role_blurb("thread")), ("crew".into(), "crew threads"));
        assert_eq!(role_name("compaction"), "compaction");
    }

    #[test]
    fn the_summary_parses_with_flattened_totals() {
        let s = summary();
        assert_eq!(s.by_thread[0].totals.cost_usd, 2.0);
        assert!(s.by_thread[0].archived);
        assert_eq!(s.by_agent[1].totals.calls, 9);
        assert_eq!(s.thread_count, 3);
    }

    #[test]
    fn rows_sort_by_cost_first_and_by_any_sortable_column() {
        let s = summary();
        assert_eq!(sort_threads(&s.by_thread, None), vec![0, 2, 1], "cost, highest first; ties keep helmd's order");
        assert_eq!(sort_threads(&s.by_thread, Some(("calls", SortDir::Descending))), vec![1, 0, 2]);
        assert_eq!(
            sort_threads(&s.by_thread, Some(("thread", SortDir::Ascending))),
            vec![1, 2, 0],
            "case-insensitive; a nameless thread by id (b-agent < beta)"
        );
        assert_eq!(sort_threads(&s.by_thread, Some(("cache", SortDir::Descending)))[0], 2);
        assert_eq!(sort_agents(&s.by_agent, None), vec![1, 0]);
        assert_eq!(sort_agents(&s.by_agent, Some(("agent", SortDir::Ascending))), vec![1, 0]);
    }

    #[test]
    fn applying_a_summary_keeps_the_chosen_sort() {
        let mut c = Costs::default();
        c.apply(summary());
        assert_eq!(c.thread(0).map(|t| t.thread_id.as_str()), Some("a-1"));
        c.sort_threads("calls", SortDir::Descending);
        assert_eq!(c.thread(0).map(|t| t.thread_id.as_str()), Some("b-1"));
        c.apply(summary());
        assert_eq!(c.thread(0).map(|t| t.thread_id.as_str()), Some("b-1"));
        assert_eq!(c.agent(0).map(agent_title).as_deref(), Some("Amy"));
    }

    #[test]
    fn numbers_read_plainly() {
        assert_eq!(usd(0.0), "$0");
        assert_eq!(usd(0.004), "<$0.01");
        assert_eq!(usd(93.567), "$93.57");
        assert_eq!(usd(1204.4), "$1,204");
        assert_eq!(group_digits(1480), "1,480");
        assert_eq!(group_digits(999), "999");
        assert_eq!(tokens(624_214), "624k");
        assert_eq!(tokens(1_091_456), "1.1M");
        assert_eq!(tokens(206_071_914), "206M");
        assert_eq!(percent(0.1, 93.0), "<1%");
        assert_eq!(percent(73.6, 93.6), "79%");
        assert_eq!(percent(0.0, 1.0), "");
        assert_eq!(short_model("cloudflare-workers-ai/@cf/cloudflare/clef-flash"), "clef-flash");
        assert_eq!(short_model("anthropic/claude-opus-5-6"), "claude-opus-5-6");
        assert_eq!(model_column("anthropic/claude-opus-5-6"), "opus-5-6");
        assert_eq!(model_column("pi-sub-anthropic/claude-sonnet-5-6"), "sonnet-5-6");
        assert_eq!(model_column("openai-codex/gpt-5"), "gpt-5");
        let t = UsageTotals { input_tokens: 10, cache_read_tokens: 80, cache_write_tokens: 10, ..Default::default() };
        assert!((cache_share(&t) - 0.8).abs() < 1e-9);
    }

    #[test]
    fn bars_are_labelled_by_day_or_hour_about_six_times() {
        assert_eq!(point_label("2026-11-24"), "Nov 24");
        assert_eq!(point_label("2026-11-24T09"), "09:00");
        assert_eq!((0..7).filter(|&i| labelled(i, 7)).collect::<Vec<_>>(), [0, 2, 4, 6]);
        let shown: Vec<usize> = (0..30).filter(|&i| labelled(i, 30)).collect();
        assert!(shown.contains(&0) && shown.contains(&29) && shown.len() <= 7, "{shown:?}");
    }

    #[test]
    fn the_counter_opens_costs_a_range_pick_clears_the_old_numbers_and_the_view_survives_a_relaunch() {
        let mut s = App::default();
        s.open_costs();
        assert_eq!(s.view, View::Costs);
        s.costs.apply(summary());
        s.pick_cost_range(3);
        assert_eq!(RANGES[s.costs.range].0, "all");
        assert!(s.costs.result.is_none(), "no stale 7-day numbers under the all-time label");
        s.pick_cost_range(9);
        assert_eq!(s.costs.range, 3);
        let restored = crate::reload::Restore::capture(&s);
        let mut fresh = App::default();
        restored.apply(&mut fresh);
        assert_eq!(fresh.view, View::Costs);
    }

    #[test]
    fn spend_splits_by_billing_and_limits_parse() {
        let mut v: serde_json::Value = serde_json::to_value(json!({
            "range": "7d", "until": "2026-11-25T17:00:00Z", "total": { "calls": 3, "costUsd": 5.0, "subscriptionUsd": 4.6, "apiUsd": 0.4 },
            "byBilling": [
                { "billing": "subscription", "calls": 2, "costUsd": 4.6, "subscriptionUsd": 4.6 },
                { "billing": "api", "calls": 1, "costUsd": 0.4, "apiUsd": 0.4 },
                { "billing": "other", "calls": 0, "costUsd": 0.0 }
            ]
        }))
        .unwrap();
        let s: UsageSummaryResult = serde_json::from_value(v.take()).unwrap();
        assert_eq!(s.total.subscription_usd, Some(4.6));
        assert_eq!(s.billing("api").map(|t| t.cost_usd), Some(0.4));
        assert_eq!(s.billing("subscription").map(|t| t.calls), Some(2));
        assert_eq!(billing_words("subscription").1, "API-equivalent, not a bill");
        let old: UsageSummaryResult = serde_json::from_value(json!({ "range": "7d", "total": { "costUsd": 1.0 } })).unwrap();
        assert!(old.by_billing.is_empty() && old.billing("api").is_none(), "an older helmd has no split");

        let limits: UsageLimitsResult = serde_json::from_value(json!({ "logins": [{
            "profileId": "main", "provider": "pi-sub-anthropic", "service": "claude", "status": "ok", "fetchedAt": "2026-11-25T17:00:00.000Z",
            "windows": [
                { "id": "five_hour", "label": "5-hour", "utilization": 42, "resetsAt": "2026-11-25T20:20:00.000Z" },
                { "id": "seven_day", "label": "weekly", "utilization": 8 }
            ]
        }]}))
        .unwrap();
        let l = &limits.logins[0];
        assert_eq!(l.windows[0].utilization, 42.0);
        assert_eq!(login_title(l), ("Claude".into(), "profile main · pi-sub-anthropic".into()));
        let now = crate::activity::parse_iso_ms("2026-11-25T17:00:00.000Z").unwrap();
        assert_eq!(reset_in(l.windows[0].resets_at.as_deref(), now), "3h 20m");
        assert_eq!(reset_in(None, now), "");
        assert_eq!(reset_in(Some("2026-11-25T16:00:00.000Z"), now), "now");
        assert_eq!(reset_in(Some("2026-11-25T17:45:00.000Z"), now), "45m");
        assert_eq!(reset_in(Some("2026-11-28T21:00:00.000Z"), now), "3d 4h");

        let k = rune_theme_opencode::kit(true);
        let mut app = App::default();
        app.view = View::Costs;
        app.costs.apply(s);
        app.costs.limits = Some(limits);
        let _ = costs_pane(&app, k, &mut Vec::new());
    }

    #[test]
    fn extra_usage_says_no_limit_and_off_and_labels_the_estimate() {
        let x = |v: serde_json::Value| extra_words(&serde_json::from_value(v).unwrap());
        assert_eq!(x(json!({ "enabled": true, "usedUsd": 117.22 })), "$117.22 this month, no monthly limit");
        assert_eq!(x(json!({ "enabled": true, "usedUsd": 50, "limitUsd": 50, "limitReached": true })), "$50.00 of $50.00 this month, limit reached");
        assert_eq!(x(json!({ "enabled": true, "usedUsd": 1, "limitUsd": 0 })), "$1.00 of $0 this month");
        assert_eq!(x(json!({ "enabled": false, "usedUsd": 0, "limitUsd": 100, "reason": "out of credits" })), "off (out of credits)");
        assert_eq!(x(json!({ "enabled": false, "usedUsd": 3 })), "off, $3.00 used this month");
        assert_eq!(x(json!({ "enabled": true })), "on, amount unknown");
        assert_eq!(x(json!({ "usedUsd": 2.0, "limitUsd": 5.0 })), "$2.00 of $5.00 this month", "an older helmd: on");
        let h: ExtraUsageHistory =
            serde_json::from_value(json!({ "byAgent": [{ "agentId": "b", "name": "Board", "estimatedUsd": 2.5 }], "unattributedUsd": 1.0 })).unwrap();
        assert_eq!(extra_estimate(&h), "Board ~$2.50 · unattributed ~$1.00");
        assert_eq!(local_time("2026-11-24T23:30:00.000Z", 3600), "Nov 25 00:30");
    }

    #[test]
    fn the_profile_dropdown_narrows_the_view_and_its_limits() {
        let k = rune_theme_opencode::kit(false);
        let mut s = App::default();
        s.view = View::Costs;
        s.costs.apply(summary());
        let mut layer = Vec::new();
        assert!(profile_select(&s, k, &mut layer).is_none(), "one profile (or none known): no dropdown");
        s.profiles.list = Some(
            serde_json::from_value(json!({ "profiles": [
                { "id": "main", "name": "Main", "credentials": [], "agents": [] },
                { "id": "warp", "name": "Warp", "credentials": [], "agents": ["w"] },
            ] }))
            .expect("profile list"),
        );
        assert_eq!(profile_options(&s), vec![("main".into(), "Main".into()), ("warp".into(), "Warp".into())]);
        assert!(profile_select(&s, k, &mut layer).is_some());
        s.costs.profile_open = true;
        let mut layer = Vec::new();
        let _ = costs_pane(&s, k, &mut layer);
        assert!(!layer.is_empty(), "the open dropdown puts its listbox in the layer");

        // Picking one closes the dropdown and drops the old numbers (offline here, so no reload).
        s.pick_cost_profile(Some("warp".into()));
        assert_eq!(s.costs.profile.as_deref(), Some("warp"));
        assert!(!s.costs.profile_open && s.costs.result.is_none());

        let limits: UsageLimitsResult = serde_json::from_value(json!({ "logins": [
            { "profileId": "main", "status": "ok", "windows": [] },
            { "profileId": "warp", "status": "ok", "windows": [] },
        ] }))
        .expect("limits");
        let warp = limits_for(&limits, Some("warp"));
        assert_eq!(warp.logins.iter().map(|l| l.profile_id.as_str()).collect::<Vec<_>>(), ["warp"]);
        assert_eq!(limits_for(&limits, None).logins.len(), 2);

        // A profile that has since been deleted stays pickable while it is the filter.
        s.costs.profile = Some("gone".into());
        assert_eq!(profile_options(&s).last(), Some(&("gone".to_string(), "gone".to_string())));
    }

    #[test]
    fn the_costs_pane_renders_with_and_without_numbers() {
        let k = rune_theme_opencode::kit(false);
        let mut s = App::default();
        s.view = View::Costs;
        let _ = costs_pane(&s, k, &mut Vec::new());
        s.costs.apply(summary());
        let _ = costs_pane(&s, k, &mut Vec::new());
    }
}
