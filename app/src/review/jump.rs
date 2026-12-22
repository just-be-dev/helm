//! Going to a place in a guided review's diff from somewhere else in the review (a `callstack`
//! block's row, a `[[ref]]` link in the guide's prose): its group (or mechanical section), its file's card opened if it was collapsed,
//! scrolled to the function's first changed line, and the lines it changes in that hunk lit for
//! [`FLASH_SECS`]. A jump made before the hunk's text is loaded lands once it is.

use std::ops::Range;

use rune::Tx;
use rune_kit::markdown::MarkdownStyle;

use super::{DiffLine, Step, diff_lines};
use crate::protocol::ReviewSymbolRef;
use crate::state::App;

/// How long the lines a jump lands on stay lit.
pub const FLASH_SECS: f64 = 1.6;

/// A jump whose hunk's text is not loaded yet: where to land once it is.
#[derive(Clone, Debug, PartialEq)]
pub struct Jump {
    pub to: ReviewSymbolRef,
}

/// The lines a jump landed on, lit until `due` (on the frame clock, set by the first poll that
/// sees it).
#[derive(Clone, Debug, PartialEq)]
pub struct Flash {
    pub hunk: String,
    pub lines: Range<usize>,
    pub due: Option<f64>,
}

/// The lines of hunk `lines` to land on for `to`: the added and removed lines inside its function
/// (by new-side numbers, a removed line counted where it stood; old-side for a removed function),
/// first to last; else the hunk's first changed line; else its first line.
pub fn target(to: &ReviewSymbolRef, lines: &[DiffLine]) -> Range<usize> {
    let span = to.line.map(|a| (a, to.end_line.map_or(a, |e| e as u32).max(a)));
    let mut hit: Option<Range<usize>> = None;
    if let Some((a, e)) = span {
        for (i, l) in lines.iter().enumerate() {
            if l.mark == ' ' {
                continue;
            }
            let at = if to.removed {
                l.old
            } else {
                // A removed line stands where the next line with a new number is.
                l.new.or_else(|| lines[i..].iter().find_map(|x| x.new)).or_else(|| lines[..i].iter().rev().find_map(|x| x.new).map(|x| x + 1))
            };
            if at.is_some_and(|at| a <= at && at <= e) {
                hit = Some(hit.map_or(i..i + 1, |h| h.start..i + 1));
            }
        }
    }
    hit.or_else(|| lines.iter().position(|l| l.mark != ' ').map(|i| i..i + 1)).unwrap_or(0..1)
}

/// `style` with its diagrams laid out for a review column `width` wide, shrinking as far as they
/// must to fit (the guide's mermaid blocks, `review.rs`).
pub fn fit_diagrams(style: MarkdownStyle, width: f32) -> MarkdownStyle {
    style.diagram_max_width(width).diagram_min_scale(0.0)
}

impl App {
    /// Go to `to` in the diff: its hunk's section, its file's card opened (and "Show all" in a
    /// mechanical section when the hunk is outside the sample), then scroll to its lines (once its
    /// hunk's text is loaded). Nothing when no section holds the hunk.
    pub fn review_jump(&mut self, to: ReviewSymbolRef, tx: &mut Tx) {
        let Some(r) = self.review.as_ref() else { return };
        let hunk = to.hunk.clone();
        let Some(g) = r.guide() else { return };
        let step = g
            .groups
            .iter()
            .find(|x| x.hunks.iter().any(|h| h.id == hunk))
            .map(|x| Step::Group(x.id.clone()))
            .or_else(|| g.mechanical.iter().find(|m| m.hunks.contains(&hunk)).map(|m| Step::Mechanical(m.id.clone())));
        let Some(step) = step else { return };
        if r.step != step {
            self.review_go(step.clone());
        }
        let Some(r) = self.review.as_mut() else { return };
        if let Some(p) = r.hunk_path(&hunk).filter(|p| r.file_reviewed(p)) {
            r.expanded.insert(p);
        }
        if let Step::Mechanical(m) = &step
            && !r.shown_hunks(&step).contains(&hunk)
        {
            r.show_all.insert(m.clone());
        }
        r.jump = Some(Jump { to });
        if !r.hunks.contains_key(&hunk) {
            // The card is there before its text: scroll to it now, to the lines once loaded.
            tx.scroll_into_view_in(super::find::SCROLL_SCOPE, super::hunk_key(&hunk));
        }
        if !r.hunks.contains_key(&hunk) && !r.loading.contains(&hunk) {
            self.review_load(vec![hunk]);
        }
        self.review_jump_land(tx);
    }

    /// Go to the hunk of a guide's `[[ref]]` (a link in its prose), when helmd resolved it.
    pub fn review_ref(&mut self, r: &str, tx: &mut Tx) {
        let to = self.review.as_ref().and_then(|v| v.guide()).and_then(|g| g.refs.get(r)).cloned();
        if let Some(to) = to {
            self.review_jump(to, tx);
        }
    }

    /// Land a pending jump once its hunk's text is here: scroll to its lines and light them.
    pub(super) fn review_jump_land(&mut self, tx: &mut Tx) {
        let Some(r) = self.review.as_mut() else { return };
        let Some(j) = r.jump.as_ref() else { return };
        let Some(h) = r.hunks.get(&j.to.hunk) else { return };
        let lines = target(&j.to, &diff_lines(h));
        let hunk = j.to.hunk.clone();
        r.jump = None;
        tx.scroll_into_view_in(super::find::SCROLL_SCOPE, format!("{}/review-line-{hunk}-{}", super::hunk_key(&hunk), lines.start));
        r.flash = Some(Flash { hunk, lines, due: None });
    }
}

/// The app's `poll`: the lit lines go out when due.
pub fn poll(s: &mut App, now: f64, tx: &mut Tx) -> bool {
    let Some(f) = s.review.as_mut().and_then(|r| r.flash.as_mut()) else { return false };
    let due = *f.due.get_or_insert(now + FLASH_SECS);
    if now + 1e-3 >= due {
        s.review.as_mut().expect("flash is in a review").flash = None;
        return true;
    }
    tx.wake_at(due);
    false
}

#[cfg(test)]
mod tests {
    use super::*;

    fn to(line: u32, end: f64, removed: bool) -> ReviewSymbolRef {
        ReviewSymbolRef { hunk: "a.rs#1".into(), line: Some(line), end_line: Some(end), removed }
    }

    fn hunk(old: u32, new: u32, lines: &[&str]) -> Vec<DiffLine> {
        let h = serde_json::json!({ "id": "a.rs#1", "path": "a.rs", "oldStart": old, "newStart": new, "lines": lines });
        diff_lines(&serde_json::from_value(h).unwrap())
    }

    #[test]
    fn a_jump_lands_on_its_functions_own_changed_lines() {
        // New lines 10 `fn a() {`, 11 +x, 12 `}`, 13 `fn b() {`, 14 +z, 15 `}`; old 16 is the removed `gone`.
        let lines = hunk(10, 10, &[" fn a() {", "+x", "-y", " }", " fn b() {", "+z", "-w", " }", "-fn gone() {}"]);
        assert_eq!(target(&to(10, 12.0, false), &lines), 1..3, "a's added and removed lines");
        assert_eq!(target(&to(13, 15.0, false), &lines), 5..7, "b's, not a's");
        assert_eq!(target(&to(16, 16.0, true), &lines), 8..9, "a removed function by old lines");
        assert_eq!(target(&to(40, 41.0, false), &lines), 1..2, "outside the hunk: its first change");
        let bare = ReviewSymbolRef { hunk: "a.rs#1".into(), ..Default::default() };
        assert_eq!(target(&bare, &lines), 1..2, "no lines from helmd: the first change");
    }
}
