//! Recent work: a captain's rolling summary (`work.recent`), shown in its pane under the headline.
//! helmd keeps each captain's work log (requests, crew briefs and reports, needs-you decisions)
//! and a cheap model folds it into a few entries per piece of work. Each entry expands to the
//! context that drove it: the user's request, the crew brief, decisions and the latest result.
//! helmd pushes `work.changed` when a new summary lands.

use std::collections::{HashMap, HashSet};

use rune::{El, col, el, icon, row, text};
use rune_kit::Kit;
use serde_json::json;

use crate::protocol::{WorkEntry, WorkLogEntry, WorkRecent};
use crate::state::App;
use crate::ui;

/// Entries shown before "Show all".
const COLLAPSED_COUNT: usize = 5;

#[derive(Default)]
pub struct Recent {
    /// Per captain, the last answer of `work.recent`.
    pub by_captain: HashMap<String, WorkRecent>,
    /// Expanded entries, as "captain/entry".
    pub open: HashSet<String>,
    /// Captains whose whole list is shown.
    pub show_all: HashSet<String>,
    loading: HashSet<String>,
}

impl App {
    /// Ask helmd for a captain's summary (with the context the entries expand to).
    pub fn load_recent(&mut self, captain_id: &str) {
        if !self.recent.loading.insert(captain_id.to_string()) {
            return;
        }
        let id = captain_id.to_string();
        let Some(client) = &self.client else {
            self.recent.loading.remove(&id);
            return;
        };
        client.call("work.recent", json!({ "captainId": id, "context": true }), move |s: &mut App, _, reply| {
            s.recent.loading.remove(&id);
            // An older helmd without the method: the section stays hidden.
            if let Ok(v) = reply {
                s.recent.by_captain.insert(id, serde_json::from_value(v).unwrap_or_default());
            }
        });
    }

    pub fn toggle_recent(&mut self, captain_id: &str, entry_id: &str) {
        let key = format!("{captain_id}/{entry_id}");
        if !self.recent.open.remove(&key) {
            self.recent.open.insert(key);
        }
    }

    pub fn toggle_recent_all(&mut self, captain_id: &str) {
        if !self.recent.show_all.remove(captain_id) {
            self.recent.show_all.insert(captain_id.to_string());
        }
    }
}

fn status_color(k: &Kit, status: &str) -> rune::Color {
    match status {
        "done" => k.c.success.icon,
        "in_progress" => k.c.text_accent,
        "waiting" => k.c.warning.icon,
        _ => k.c.text_faint,
    }
}

fn status_label(status: &str) -> &str {
    match status {
        "in_progress" => "in progress",
        "done" => "done",
        "waiting" => "waiting",
        "abandoned" => "abandoned",
        other => other,
    }
}

/// "Nov 27" from an ISO time ("" when it does not parse).
pub fn short_day(iso: &str) -> String {
    const MONTHS: [&str; 12] = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    let month = iso.get(5..7).and_then(|m| m.parse::<usize>().ok()).filter(|m| (1..=12).contains(m));
    let day = iso.get(8..10).and_then(|d| d.parse::<u32>().ok());
    match (month, day) {
        (Some(m), Some(d)) => format!("{} {d}", MONTHS[m - 1]),
        _ => String::new(),
    }
}

/// The "Recent work" section of a captain's pane; None while there is nothing to show (an older
/// helmd, or a captain without any logged work).
pub fn section(s: &App, k: &Kit, captain_id: &str) -> Option<El> {
    let recent = s.recent.by_captain.get(captain_id)?;
    let mut c = col().key("recent-work").w_full().gap(6.0).child(super_label(k, "Recent work"));
    let Some(summary) = &recent.summary else {
        if recent.pending == 0 && !recent.running {
            return None;
        }
        let note = if recent.running {
            "Summarising the recent work…".to_string()
        } else if let Some(e) = &recent.last_error {
            format!("The summary could not be written: {e}")
        } else {
            "The summary is written after the captain's next turn.".to_string()
        };
        return Some(c.child(ui::para(text(note).font(k.ty.ui).color(k.c.text_faint))));
    };
    if summary.entries.is_empty() && summary.earlier.is_empty() {
        return None;
    }
    let all = s.recent.show_all.contains(captain_id);
    let shown = if all { summary.entries.len() } else { summary.entries.len().min(COLLAPSED_COUNT) };
    for entry in &summary.entries[..shown] {
        let open = s.recent.open.contains(&format!("{captain_id}/{}", entry.id));
        c = c.child(entry_view(k, captain_id, entry, open));
    }
    let hidden = summary.entries.len() - shown;
    if hidden > 0 || all && summary.entries.len() > COLLAPSED_COUNT {
        let cid = captain_id.to_string();
        let label = if all { "Show fewer".to_string() } else { format!("Show {hidden} more") };
        c = c.child(
            row()
                .key("recent-more")
                .role("button")
                .label(label.clone())
                .focusable(true)
                .px(6.0)
                .py(2.0)
                .radius(6.0)
                .hover_fill(k.c.surface_raised_hover)
                .on_press(move |s: &mut App| s.toggle_recent_all(&cid))
                .child(ui::line(text(label).font(k.ty.small_medium).color(k.c.text_accent))),
        );
    }
    if !summary.earlier.is_empty() && (all || hidden == 0) {
        c = c.child(
            col()
                .key("recent-earlier")
                .w_full()
                .gap(2.0)
                .px(6.0)
                .child(ui::line(text("Earlier").font(k.ty.small_medium).color(k.c.text_faint)))
                .child(ui::para(text(summary.earlier.clone()).font(k.ty.small).color(k.c.text_muted))),
        );
    }
    let mut foot = Vec::new();
    if recent.running {
        foot.push("updating…".to_string());
    } else if recent.pending > 0 {
        foot.push("newer work is summarised after the captain's next turn".to_string());
    }
    if let Some(e) = &recent.last_error {
        foot.push(format!("last update failed: {e}"));
    }
    if !foot.is_empty() {
        c = c.child(ui::para(text(foot.join(" · ")).font(k.ty.small).color(k.c.text_faint)).px(6.0));
    }
    Some(c)
}

fn super_label(k: &Kit, t: &str) -> El {
    ui::line(text(t.to_string()).font(k.ty.small_medium).color(k.c.text_faint))
}

fn entry_view(k: &Kit, captain_id: &str, entry: &WorkEntry, open: bool) -> El {
    let (cid, eid) = (captain_id.to_string(), entry.id.clone());
    let glyph = if open { k.glyph.triangle_down } else { k.glyph.triangle_right };
    let mut meta = vec![status_label(&entry.status).to_string()];
    if let Some(o) = entry.outcome.as_ref().filter(|o| !o.is_empty()) {
        // The dot carries the status; the outcome says more.
        meta[0] = o.clone();
    }
    let day = short_day(&entry.updated_at);
    if !day.is_empty() {
        meta.push(day);
    }
    let head = row()
        .key(format!("recent-{}", entry.id))
        .role("button")
        .label(format!("{}: {}", if open { "Collapse" } else { "Expand" }, entry.title))
        .expanded(open)
        .focusable(true)
        .w_full()
        .gap(8.0)
        .px(6.0)
        .py(3.0)
        .radius(6.0)
        .center_y()
        .hover_fill(k.c.surface_raised_hover)
        .on_press(move |s: &mut App| s.toggle_recent(&cid, &eid))
        .child(el().size(14.0, 14.0).center().child(icon(glyph, 12.0).color(k.c.text_faint)))
        .child(crate::view::dot(status_color(k, &entry.status)))
        .child(ui::line(text(entry.title.clone()).font(k.ty.ui_medium).color(k.c.text_base)))
        .child(el().grow(1.0))
        .child(ui::line(text(meta.join(" · ")).font(k.ty.small).color(k.c.text_faint)).max_w(320.0));
    let mut c = col().w_full().gap(2.0).child(head);
    // The summary always shows: it is the point of the section. The sources open on demand.
    c = c.child(ui::para(text(entry.summary.clone()).font(k.ty.ui).color(k.c.text_muted)).ml(42.0).mr(6.0));
    if open {
        c = c.child(details(k, entry).ml(42.0).mr(6.0).shrink());
    }
    c
}

/// The context of an expanded entry: the user's requests, briefs, decisions, the latest result and
/// the sources (threads, needs-you items, commits, cost).
fn details(k: &Kit, entry: &WorkEntry) -> El {
    let mut c = col().key(format!("recent-{}-details", entry.id)).gap(8.0).pt(4.0).pb(6.0);
    if let Some(ctx) = &entry.context {
        for ask in ctx.asks.iter().take(4) {
            let who = match ask.kind.as_str() {
                "answer" => "You answered",
                "schedule" => "Schedule",
                _ => "You asked",
            };
            c = c.child(quote(k, &format!("{who} · {}", short_day(&ask.time)), &ask.text, 600));
        }
        for brief in ctx.briefs.iter().take(3) {
            c = c.child(quote(k, &format!("Brief to {}", thread_label(brief)), &brief.text, 500));
        }
        for d in ctx.decisions.iter().take(4) {
            let head = if d.kind == "resolved" {
                format!("Decided{}", d.answer.as_ref().map(|a| format!(": {a}")).unwrap_or_default())
            } else {
                "Asked you".to_string()
            };
            c = c.child(quote(k, &head, &d.text, 300));
        }
        if let Some(latest) = &ctx.latest {
            let head = match latest.kind.as_str() {
                "crew_report" => format!("Report from {}", thread_label(latest)),
                "done" => "Done".to_string(),
                _ => "Captain".to_string(),
            };
            c = c.child(quote(k, &head, &latest.text, 500));
        }
    }
    let mut src = Vec::new();
    if !entry.sources.thread_ids.is_empty() {
        src.push(entry.sources.thread_ids.join(", "));
    }
    if !entry.sources.commits.is_empty() {
        src.push(entry.sources.commits.join(", "));
    }
    if let Some(cost) = entry.cost_usd {
        src.push(crate::costs::usd(cost));
    }
    if !src.is_empty() {
        c = c.child(ui::para(text(src.join(" · ")).font(k.ty.small.mono()).color(k.c.text_faint)));
    }
    c
}

fn thread_label(e: &WorkLogEntry) -> String {
    match (&e.thread_id, &e.thread_name) {
        (Some(id), Some(name)) => format!("{id} ({name})"),
        (Some(id), None) => id.clone(),
        _ => "crew".to_string(),
    }
}

fn quote(k: &Kit, head: &str, body: &str, max: usize) -> El {
    col()
        .gap(2.0)
        .pl(10.0)
        .border_sides([0.0, 0.0, 0.0, 2.0], k.c.border_weak)
        .child(ui::line(text(head.to_string()).font(k.ty.small_medium).color(k.c.text_faint)))
        .child(ui::para(text(clip(&ui::plain(body), max)).font(k.ty.small).color(k.c.text_base)))
}

fn clip(t: &str, max: usize) -> String {
    if t.chars().count() <= max { t.to_string() } else { format!("{}…", t.chars().take(max).collect::<String>()) }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn short_day_reads_iso_dates() {
        assert_eq!(short_day("2026-11-27T02:46:00Z"), "Nov 27");
        assert_eq!(short_day("nope"), "");
    }

    #[test]
    fn work_recent_parses_with_context_and_without_optional_fields() {
        let r: WorkRecent = serde_json::from_value(json!({
            "pending": 2, "running": false,
            "summary": { "captainId": "helm", "earlier": "", "updatedAt": "2026-11-27T02:46:00Z", "throughSeq": 9,
                "entries": [{ "id": "w-1", "title": "Text wrapping", "summary": "s", "status": "done", "outcome": "merged 9a134ec",
                    "updatedAt": "2026-11-27T02:00:00Z", "costUsd": 3.5,
                    "sources": { "logIds": ["e1"], "messageIds": ["m1"], "threadIds": ["helm-23"], "needsYouIds": [], "commits": ["9a134ec"] },
                    "context": { "asks": [{ "id": "e1", "seq": 1, "time": "2026-11-26T10:00:00Z", "kind": "ask", "text": "wrap it" }],
                        "briefs": [], "decisions": [] } }] }
        }))
        .unwrap();
        let s = r.summary.unwrap();
        assert_eq!(s.entries[0].sources.commits, vec!["9a134ec"]);
        assert_eq!(s.entries[0].context.as_ref().unwrap().asks[0].text, "wrap it");
        let empty: WorkRecent = serde_json::from_value(json!({ "pending": 0, "running": false })).unwrap();
        assert!(empty.summary.is_none());
    }

    #[test]
    fn the_section_hides_without_work_and_shows_entries() {
        let mut s = App::default();
        let k = rune_theme_opencode::kit(false);
        assert!(section(&s, k, "helm").is_none());
        s.recent.by_captain.insert("helm".into(), WorkRecent::default());
        assert!(section(&s, k, "helm").is_none());
        crate::sample::recent(&mut s);
        assert!(section(&s, k, "board").is_some());
    }
}
