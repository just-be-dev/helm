//! Recent work: a captain's rolling summary (`work.recent`), shown in its pane under the headline
//! as one short paragraph of what shipped lately (the summary's `recap`). helmd keeps each
//! captain's work log and a cheap model folds it into the recap and, behind it, a structured list
//! the captain and `helm captain recent` read; the app shows only the paragraph. helmd pushes
//! `work.changed` when a new summary lands.

use std::collections::{HashMap, HashSet};

use rune::{El, col, text};
use rune_kit::Kit;
use serde_json::json;

use crate::protocol::WorkRecentResult;
use crate::state::App;
use crate::ui;

#[derive(Default)]
pub struct Recent {
    /// Per captain, the last answer of `work.recent`.
    pub by_captain: HashMap<String, WorkRecentResult>,
    loading: HashSet<String>,
}

impl App {
    /// Ask helmd for a captain's summary.
    pub fn load_recent(&mut self, captain_id: &str) {
        if !self.recent.loading.insert(captain_id.to_string()) {
            return;
        }
        let id = captain_id.to_string();
        let Some(client) = &self.client else {
            self.recent.loading.remove(&id);
            return;
        };
        client.call("work.recent", json!({ "captainId": id }), move |s: &mut App, _, reply| {
            s.recent.loading.remove(&id);
            // An older helmd without the method: the section stays hidden.
            if let Ok(v) = reply {
                s.recent.by_captain.insert(id, serde_json::from_value(v).unwrap_or_default());
            }
        });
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
    let c = col().key("recent-work").w_full().gap(4.0).child(super_label(k, "Recent work"));
    let recap = recent.summary.as_ref().and_then(|s| s.recap.as_ref()).filter(|r| !r.trim().is_empty());
    let Some(recap) = recap else {
        // No paragraph yet: the first summary (or the first with a recap) is on its way.
        let note = if recent.running {
            "Summarising the recent work…".to_string()
        } else if let Some(e) = &recent.last_error {
            format!("The summary could not be written: {e}")
        } else if recent.pending > 0 && recent.summary.is_none() {
            "The summary is written after the captain's next turn.".to_string()
        } else {
            return None;
        };
        return Some(c.child(ui::para(text(note).font(k.ty.ui).color(k.c.text_faint))));
    };
    let mut c = c.child(ui::para(text(recap.clone()).font(k.ty.ui).color(k.c.text_base)));
    let mut foot = Vec::new();
    if let Some(day) = recent.summary.as_ref().map(|s| short_day(&s.updated_at)).filter(|d| !d.is_empty()) {
        foot.push(format!("as of {day}"));
    }
    if recent.running {
        foot.push("updating…".to_string());
    }
    if let Some(e) = &recent.last_error {
        foot.push(format!("last update failed: {e}"));
    }
    if !foot.is_empty() {
        c = c.child(ui::para(text(foot.join(" · ")).font(k.ty.small).color(k.c.text_faint)));
    }
    Some(c)
}

fn super_label(k: &Kit, t: &str) -> El {
    ui::line(text(t.to_string()).font(k.ty.small_medium).color(k.c.text_faint))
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
    fn work_recent_parses_the_recap_and_ignores_the_rest() {
        let r: WorkRecentResult = serde_json::from_value(json!({
            "pending": 2, "running": false,
            "summary": { "captainId": "helm", "recap": "Shipped text wrapping.", "earlier": "", "updatedAt": "2026-11-27T02:46:00Z",
                "throughSeq": 9, "entries": [{ "id": "w-1", "title": "Text wrapping", "summary": "s", "status": "done" }] }
        }))
        .unwrap();
        assert_eq!(r.summary.unwrap().recap.as_deref(), Some("Shipped text wrapping."));
        let empty: WorkRecentResult = serde_json::from_value(json!({ "pending": 0, "running": false })).unwrap();
        assert!(empty.summary.is_none());
    }

    #[test]
    fn the_section_hides_without_a_recap_and_shows_the_paragraph() {
        let mut s = App::default();
        let k = rune_theme_opencode::kit(false);
        assert!(section(&s, k, "helm").is_none());
        s.recent.by_captain.insert("helm".into(), WorkRecentResult::default());
        assert!(section(&s, k, "helm").is_none());
        // A summary from before recaps, being rewritten: a note, not the old list.
        let old: WorkRecentResult = serde_json::from_value(json!({ "pending": 0, "running": true,
            "summary": { "captainId": "helm", "updatedAt": "2026-11-27T02:46:00Z" } }))
        .unwrap();
        s.recent.by_captain.insert("helm".into(), old);
        assert!(section(&s, k, "helm").is_some());
        crate::sample::recent(&mut s);
        assert!(section(&s, k, "board").is_some());
    }
}
