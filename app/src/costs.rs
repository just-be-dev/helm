//! Costs: what the spend went to (`usage.summary`), opened from the cost counter at the foot of
//! the sidebar. A range picker, the total, a bar per day (per hour for today), the split by role
//! and by model, and the top captains and threads; a thread opens in the inspector, a captain
//! opens its pane.
//!
//! helmd reads the numbers out of every Pi session file (threads and Dispatch) into its usage
//! ledger, so archived threads and Dispatch count; the router's classifier reports no cost.

use std::borrow::Cow;

use rune::{Align, Color, El, ScrollSpec, TextStyle, Tx, col, el, row, text};
use rune_kit::{Cell, Kit, SegmentedControl, SortDir, Table, TableColumn, TableState};
use serde_json::json;

use crate::client::{RpcError, codes};
use crate::protocol::{UsageByCaptain, UsageByThread, UsageSummary, UsageTotals};
use crate::state::{App, View};

/// The ranges `usage.summary` takes, with their labels.
pub const RANGES: [(&str, &str); 4] = [("today", "Today"), ("7d", "7 days"), ("30d", "30 days"), ("all", "All time")];
/// Threads the view asks for.
const TOP_THREADS: usize = 25;
const NOT_IMPLEMENTED: i64 = -32000;

pub struct Costs {
    /// Index into `RANGES`.
    pub range: usize,
    pub result: Option<UsageSummary>,
    pub loading: bool,
    /// Another load was asked for while one ran.
    again: bool,
    pub error: Option<String>,
    pub threads: TableState,
    pub captains: TableState,
    /// Rows of `result.by_thread` / `by_captain` in the tables' order.
    pub thread_order: Vec<usize>,
    pub captain_order: Vec<usize>,
}

impl Default for Costs {
    fn default() -> Self {
        let mut threads = TableState::new().key("costs-threads");
        threads.set_sort("cost", SortDir::Descending);
        let mut captains = TableState::new().key("costs-captains");
        captains.set_sort("cost", SortDir::Descending);
        Costs {
            range: 1,
            result: None,
            loading: false,
            again: false,
            error: None,
            threads,
            captains,
            thread_order: Vec::new(),
            captain_order: Vec::new(),
        }
    }
}

impl Costs {
    pub fn thread(&self, i: usize) -> Option<&UsageByThread> {
        self.result.as_ref()?.by_thread.get(*self.thread_order.get(i)?)
    }

    pub fn captain(&self, i: usize) -> Option<&UsageByCaptain> {
        self.result.as_ref()?.by_captain.get(*self.captain_order.get(i)?)
    }

    /// Take a new summary and keep the tables' sorts.
    pub fn apply(&mut self, result: UsageSummary) {
        self.thread_order = sort_threads(&result.by_thread, self.threads.sort());
        self.captain_order = sort_captains(&result.by_captain, self.captains.sort());
        self.result = Some(result);
        self.error = None;
    }

    pub fn sort_threads(&mut self, column: &str, dir: SortDir) {
        self.threads.set_sort(column, dir);
        if let Some(r) = &self.result {
            self.thread_order = sort_threads(&r.by_thread, Some((column, dir)));
        }
    }

    pub fn sort_captains(&mut self, column: &str, dir: SortDir) {
        self.captains.set_sort(column, dir);
        if let Some(r) = &self.result {
            self.captain_order = sort_captains(&r.by_captain, Some((column, dir)));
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
            "captain" => x.captain_id.cmp(&y.captain_id),
            "model" => x.model.cmp(&y.model),
            "kind" => thread_kind(x).cmp(&thread_kind(y)),
            "state" => thread_state(x).cmp(&thread_state(y)),
            _ => by_totals(&x.totals, &y.totals, column),
        };
        dir.apply(o).then(a.cmp(&b))
    });
    order
}

pub fn sort_captains(rows: &[UsageByCaptain], sort: Option<(&str, SortDir)>) -> Vec<usize> {
    let (column, dir) = sort.unwrap_or(("cost", SortDir::Descending));
    let mut order: Vec<usize> = (0..rows.len()).collect();
    order.sort_by(|&a, &b| {
        let (x, y) = (&rows[a], &rows[b]);
        let o = match column {
            "captain" => captain_title(x).to_lowercase().cmp(&captain_title(y).to_lowercase()),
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
        self.load_costs();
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
        let Some(client) = &self.client else { return };
        self.costs.loading = true;
        let range = RANGES[self.costs.range].0;
        client.call("usage.summary", json!({ "range": range, "topThreads": TOP_THREADS }), move |s: &mut App, _: &mut Tx, reply| {
            s.costs.loading = false;
            let current = RANGES[s.costs.range].0 == range;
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

pub fn thread_title(t: &UsageByThread) -> String {
    t.name.clone().unwrap_or_else(|| t.thread_id.clone())
}

/// "captain" for a captain's own thread, else the crew kind ("coding", "simple", "trivial", "crew").
pub fn thread_kind(t: &UsageByThread) -> String {
    if t.role == "captain" { "captain".into() } else { t.kind.clone().unwrap_or_else(|| "crew".into()) }
}

/// "archived", or its state in words ("needs input").
pub fn thread_state(t: &UsageByThread) -> String {
    if t.archived { "archived".into() } else { t.state.clone().unwrap_or_default().replace('_', " ") }
}

pub fn captain_title(c: &UsageByCaptain) -> String {
    c.name.clone().unwrap_or_else(|| c.captain_id.clone())
}

/// What a role means, in a few words.
pub fn role_blurb(role: &str) -> &'static str {
    match role {
        // "bridge": the role's name in a helmd from before the rename.
        "dispatch" | "bridge" => "the Dispatch model",
        "captain" => "captains' own turns",
        "crew" => "crew threads",
        "compaction" => "context summaries",
        "summary" => "recent-work summaries",
        "classifier" => "router classifier (no cost data)",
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

fn role_color(k: &Kit, role: &str) -> Color {
    match role {
        "dispatch" | "bridge" => palette(k, 0),
        "captain" => palette(k, 1),
        "crew" => palette(k, 2),
        "compaction" => palette(k, 3),
        "summary" => palette(k, 4),
        _ => k.c.text_faint,
    }
}

/// A track with a filled part `share` (0–1) wide.
fn share_bar(k: &Kit, share: f64, color: Color) -> El {
    let share = share.clamp(0.0, 1.0) as f32;
    let mut track = row().w_full().h(6.0).radius(3.0).fill(k.c.surface_weak);
    if share > 0.0 {
        track = track.child(el().h(6.0).radius(3.0).fill(color).grow(share.max(0.004)));
    }
    if share < 1.0 {
        track = track.child(el().h(6.0).grow(1.0 - share));
    }
    track
}

fn headline(s: &App, k: &Kit, r: &UsageSummary) -> El {
    let t = &r.total;
    let big = TextStyle { size: 30.0, ..k.ty.body_medium };
    let since = r.since.as_deref().or(r.first_at.as_deref()).map(|d| point_label(&d[..10.min(d.len())]));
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
            "Cache reads / (input + cache reads + cache writes): caching is what keeps long threads cheap",
        ));
    col()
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
        .child(text(sub.join(" · ")).font(k.ty.small).color(k.c.text_faint))
        .child(stats.mt(6.0))
}

const CHART_H: f32 = 120.0;

fn trend_chart(k: &Kit, r: &UsageSummary) -> El {
    let max = r.trend.iter().map(|p| p.cost_usd).fold(0.0, f64::max);
    let n = r.trend.len();
    let mut bars = row().key("costs-bars").w_full().h(CHART_H).gap(if n > 40 { 1.0 } else { 3.0 }).items_end();
    let mut labels = row().w_full().gap(if n > 40 { 1.0 } else { 3.0 });
    for (i, p) in r.trend.iter().enumerate() {
        let h = if max > 0.0 { (p.cost_usd / max * CHART_H as f64) as f32 } else { 0.0 };
        let tip = format!("{}: {} · {} calls", point_label(&p.start), usd(p.cost_usd), group_digits(p.calls));
        let bar = col().key(format!("bar-{}", p.start)).grow(1.0).h(CHART_H).justify_end().help(tip).child(
            el().w_full().h(if p.cost_usd > 0.0 { h.max(2.0) } else { 1.0 }).radius(2.0).fill(if p.cost_usd > 0.0 {
                palette(k, 0)
            } else {
                k.c.border_weak
            }),
        );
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

fn roles_card(k: &Kit, r: &UsageSummary) -> El {
    let total = r.total.cost_usd;
    let mut c = card(k, "costs-roles").child(label(k, "By role"));
    let mut roles: Vec<_> = r.by_role.iter().filter(|x| x.totals.calls > 0).collect();
    roles.sort_by(|a, b| b.totals.cost_usd.total_cmp(&a.totals.cost_usd).then(b.totals.calls.cmp(&a.totals.calls)));
    for x in roles {
        c = c.child(share_row(
            k,
            format!("role-{}", x.role),
            role_color(k, &x.role),
            (x.role.clone(), role_blurb(&x.role).to_string()),
            &x.totals,
            total,
        ));
    }
    c
}

fn models_card(k: &Kit, r: &UsageSummary) -> El {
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

/// Shown once more than main has spent: each captain counts under the charter it sails under now.
fn show_charters(r: &UsageSummary) -> bool {
    r.by_charter.len() > 1 || r.by_charter.iter().any(|c| c.charter_id != "main")
}

fn charters_card(k: &Kit, r: &UsageSummary) -> El {
    let total = r.total.cost_usd;
    let mut c = card(k, "costs-charters").child(label(k, "By charter"));
    for (i, ch) in r.by_charter.iter().enumerate() {
        let name = ch.name.clone().unwrap_or_else(|| ch.charter_id.clone());
        let blurb = if ch.charter_id == "main" { "Pi's own login; Dispatch and router too".to_string() } else { ch.charter_id.clone() };
        c = c.child(share_row(k, format!("charter-{}", ch.charter_id), palette(k, i), (name, blurb), &ch.totals, total));
    }
    c
}

fn table_height(rows: usize) -> f32 {
    30.0 + 28.0 * rows.max(1) as f32 + 2.0
}

fn captains_table(s: &App, k: &Kit) -> El {
    let n = s.costs.captain_order.len();
    let total = s.costs.result.as_ref().map_or(0.0, |r| r.total.cost_usd);
    let table = Table::new(
        |s: &App| &s.costs.captains,
        |s: &mut App| &mut s.costs.captains,
        |s: &App| s.costs.captain_order.len(),
        |s: &App, i| Cow::Borrowed(s.costs.captain(i).map_or("", |c| c.captain_id.as_str())),
    )
    .name("Top captains by cost")
    .column(TableColumn::new("captain", "Captain").flex(2.0).min(140.0).sortable())
    .column(TableColumn::new("calls", "Calls").width(80.0).align(Align::End).sortable())
    .column(TableColumn::new("cache", "Cached").width(80.0).align(Align::End).sortable())
    .column(TableColumn::new("share", "Share").width(70.0).align(Align::End))
    .column(TableColumn::new("cost", "Cost").width(90.0).align(Align::End).sortable())
    .cell(move |s: &App, i, col| {
        let Some(c) = s.costs.captain(i) else { return Cell::text("") };
        match col {
            "captain" => {
                let name = captain_title(c);
                if c.archived { Cell::text(format!("{name} (archived)")).muted() } else { Cell::text(name) }
            }
            "calls" => Cell::text(group_digits(c.totals.calls)).mono().muted(),
            "cache" => Cell::text(format!("{:.0}%", cache_share(&c.totals) * 100.0)).mono().muted(),
            "share" => Cell::text(percent(c.totals.cost_usd, total)).mono().muted(),
            _ => Cell::text(usd(c.totals.cost_usd)).mono(),
        }
    })
    .on_sort(|s: &mut App, col, dir, _| s.costs.sort_captains(col, dir))
    .on_select(|s: &mut App, id, _| {
        if s.costs.result.as_ref().is_some_and(|r| r.by_captain.iter().any(|c| c.captain_id == id && c.name.is_some())) {
            s.select(View::Captain(id.to_string()));
        }
    })
    .build(s, k);
    card(k, "costs-captains")
        .child(label(k, "Top captains"))
        .child(col().key("costs-captains-table").w_full().h(table_height(n)).child(table.h(table_height(n))))
}

fn threads_table(s: &App, k: &Kit) -> El {
    let n = s.costs.thread_order.len();
    let table = Table::new(
        |s: &App| &s.costs.threads,
        |s: &mut App| &mut s.costs.threads,
        |s: &App| s.costs.thread_order.len(),
        |s: &App, i| Cow::Borrowed(s.costs.thread(i).map_or("", |t| t.thread_id.as_str())),
    )
    .name("Top threads by cost")
    .column(TableColumn::new("thread", "Thread").flex(3.0).min(160.0).sortable())
    .column(TableColumn::new("kind", "Kind").width(78.0).sortable())
    .column(TableColumn::new("state", "State").width(92.0).sortable())
    .column(TableColumn::new("captain", "Captain").flex(1.0).min(80.0).sortable())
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
            "captain" => {
                let name = s.costs.result.as_ref().and_then(|r| r.by_captain.iter().find(|c| c.captain_id == t.captain_id)).map(captain_title);
                Cell::text(name.unwrap_or_else(|| t.captain_id.clone())).muted()
            }
            // "opus-5-5": the column is narrow and nearly every model is a Claude.
            "model" => Cell::text(t.model.as_deref().map(short_model).unwrap_or("").trim_start_matches("claude-").to_string()).muted(),
            "calls" => Cell::text(group_digits(t.totals.calls)).mono().muted(),
            "cache" => Cell::text(format!("{:.0}%", cache_share(&t.totals) * 100.0)).mono().muted(),
            _ => dim(Cell::text(usd(t.totals.cost_usd)).mono()),
        }
    })
    .on_sort(|s: &mut App, col, dir, _| s.costs.sort_threads(col, dir))
    .on_select(|s: &mut App, id, _| s.open_thread(id))
    .build(s, k);
    let count = s.costs.result.as_ref().map_or(0, |r| r.thread_count as usize);
    let title = if count > n { format!("Top threads ({n} of {count})") } else { format!("Threads ({n})") };
    card(k, "costs-threads")
        .child(
            row()
                .w_full()
                .child(label(k, &title))
                .child(el().grow(1.0))
                .child(crate::ui::line(text("click a thread to read it").font(k.ty.small).color(k.c.text_faint))),
        )
        .child(col().key("costs-threads-table").w_full().h(table_height(n)).child(table.h(table_height(n))))
}

pub fn costs_pane(s: &App, k: &Kit) -> El {
    let names: Vec<&str> = RANGES.iter().map(|r| r.1).collect();
    let picker = SegmentedControl::new(&names, Some(s.costs.range))
        .label("Range")
        .fit()
        .on_pick(|s: &mut App, i, _| s.pick_cost_range(i))
        .build(k)
        .key("costs-range");
    let mut top = row().w_full().gap(12.0).center_y().child(picker).child(el().grow(1.0));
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
            if r.total.calls == 0 {
                body = body.child(text("Nothing was spent in this range.").font(k.ty.ui).color(k.c.text_muted));
            } else {
                body = body.child(trend_chart(k, r)).child(roles_card(k, r)).child(models_card(k, r));
                if show_charters(r) {
                    body = body.child(charters_card(k, r));
                }
                body = body.child(captains_table(s, k)).child(threads_table(s, k));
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

    fn summary() -> UsageSummary {
        serde_json::from_value(json!({
            "range": "7d", "until": "2026-11-25T17:00:00Z",
            "total": { "calls": 10, "inputTokens": 10, "outputTokens": 5, "cacheReadTokens": 80, "cacheWriteTokens": 10, "costUsd": 4.5 },
            "cacheReadShare": 0.8, "byRole": [], "byModel": [], "trendUnit": "day", "trend": [], "notes": [], "threadCount": 3,
            "byCaptain": [
                { "captainId": "a", "name": "Zed", "calls": 1, "costUsd": 1.0 },
                { "captainId": "b", "name": "Amy", "calls": 9, "costUsd": 3.5 }
            ],
            "byThread": [
                { "threadId": "a-1", "captainId": "a", "role": "crew", "name": "beta", "calls": 2, "costUsd": 2.0, "archived": true },
                { "threadId": "b-1", "captainId": "b", "role": "crew", "name": "Alpha", "calls": 7, "costUsd": 0.5 },
                { "threadId": "b-captain", "captainId": "b", "role": "captain", "calls": 1, "costUsd": 2.0, "inputTokens": 5, "cacheReadTokens": 95 }
            ]
        }))
        .unwrap()
    }

    #[test]
    fn the_summary_parses_with_flattened_totals() {
        let s = summary();
        assert_eq!(s.by_thread[0].totals.cost_usd, 2.0);
        assert!(s.by_thread[0].archived);
        assert_eq!(s.by_captain[1].totals.calls, 9);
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
            "case-insensitive; a nameless thread by id (b-captain < beta)"
        );
        assert_eq!(sort_threads(&s.by_thread, Some(("cache", SortDir::Descending)))[0], 2);
        assert_eq!(sort_captains(&s.by_captain, None), vec![1, 0]);
        assert_eq!(sort_captains(&s.by_captain, Some(("captain", SortDir::Ascending))), vec![1, 0]);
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
        assert_eq!(c.captain(0).map(captain_title).as_deref(), Some("Amy"));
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
    fn the_costs_pane_renders_with_and_without_numbers() {
        let k = rune_theme_opencode::kit(false);
        let mut s = App::default();
        s.view = View::Costs;
        let _ = costs_pane(&s, k);
        s.costs.apply(summary());
        let _ = costs_pane(&s, k);
    }
}
