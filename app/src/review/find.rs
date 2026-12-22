//! Find (⌘F) in the guided review: what it searches and where a match is (`find.rs` owns the
//! bar, the keys and the highlights).
//!
//! It searches the whole review, not the section on screen: the overview (its rendered text, as
//! the artifact panel's find does) and the diff lines of every hunk, in rail order (the overview,
//! the groups, then the mechanical sections; a mechanical section's sample and the hunks "Show
//! all" draws). Opening find loads the text of every hunk not loaded yet in one `review.get`.
//! Sections hidden by "Hide reviewed" or "Hide mechanical" and collapsed reviewed files are
//! searched too: going to a match there selects its section, opens the file's card (an opened
//! file stays shown under "Hide reviewed") and "Show all" when the match is outside the sample.
//! Lines past the [`HUNK_LINES`] a card draws are not searched.

use std::hash::{DefaultHasher, Hash, Hasher};
use std::ops::Range;

use rune::Tx;
use rune_kit::markdown::Case;
use serde_json::json;

use super::{HUNK_LINES, MECHANICAL_SHOWN, Review, Step, diff_lines};
use crate::state::App;

/// The scope the review's matches are revealed in (its scroll view's wrapper).
pub const SCROLL_SCOPE: &str = "review-scroll-wrap";

/// Where a match is: its section (`sec`, its index in rail order, the overview 0) and, in a
/// diff, its hunk and line index.
#[derive(Clone, Debug, PartialEq)]
pub struct Spot {
    pub sec: usize,
    pub step: Step,
    pub hunk: Option<String>,
    pub line: usize,
}

/// Every section in rail order, hidden ones too, with the hunks find searches in it.
fn sections(r: &Review) -> Vec<(Step, Vec<String>)> {
    let mut out = vec![(Step::Overview, Vec::new())];
    let Some(g) = r.guide() else { return out };
    for x in &g.groups {
        out.push((Step::Group(x.id.clone()), x.hunks.iter().map(|h| h.id.clone()).collect()));
    }
    for m in &g.mechanical {
        let ids = m.hunks.iter().enumerate().filter(|(j, h)| *j < MECHANICAL_SHOWN || m.sample.contains(h)).map(|(_, h)| h.clone());
        out.push((Step::Mechanical(m.id.clone()), ids.collect()));
    }
    out
}

/// The rail index of `step` (0 when it is not in the guide).
pub fn section_index(r: &Review, step: &Step) -> usize {
    sections(r).iter().position(|(s, _)| s == step).unwrap_or(0)
}

/// What the matches depend on besides the query: the version, its overview, and which hunks
/// have their text.
pub fn fingerprint(r: &Review) -> u64 {
    let mut h = DefaultHasher::new();
    "review".hash(&mut h);
    if let Some(g) = r.guide() {
        (&g.head, &g.created_at, &g.overview).hash(&mut h);
    }
    for (_, ids) in sections(r) {
        for id in ids {
            (r.hunks.get(&id).map(|t| t.lines.len()), id).hash(&mut h);
        }
    }
    h.finish()
}

/// Non-overlapping occurrences of `q` in `text`, as byte ranges; case-insensitive unless `case`.
pub fn find_in(text: &str, q: &str, case: bool) -> Vec<Range<usize>> {
    if q.is_empty() {
        return Vec::new();
    }
    if case {
        return text.match_indices(q).map(|(i, m)| i..i + m.len()).collect();
    }
    let qs: Vec<char> = q.chars().flat_map(char::to_lowercase).collect();
    let mut out = Vec::new();
    let mut i = 0;
    while i < text.len() {
        let (mut k, mut end) = (0, None);
        'chars: for (o, c) in text[i..].char_indices() {
            for l in c.to_lowercase() {
                if qs.get(k) != Some(&l) {
                    break 'chars;
                }
                k += 1;
            }
            if k == qs.len() {
                end = Some(i + o + c.len_utf8());
                break;
            }
        }
        match end {
            Some(e) => {
                out.push(i..e);
                i = e;
            }
            None => i += text[i..].chars().next().map_or(1, char::len_utf8),
        }
    }
    out
}

/// Every match of `q` in the review, in rail order: the overview's (source ranges of the
/// rendered markdown), then each loaded hunk's drawn lines.
pub fn search(r: &Review, q: &str, case: bool) -> Vec<(Vec<Range<usize>>, Spot)> {
    let mut out = Vec::new();
    if q.is_empty() {
        return out;
    }
    let Some(g) = r.guide() else { return out };
    let mode = if case { Case::Sensitive } else { Case::Insensitive };
    for m in rune_kit::markdown::find(&g.overview, q, mode) {
        out.push((m, Spot { sec: 0, step: Step::Overview, hunk: None, line: 0 }));
    }
    for (sec, (step, ids)) in sections(r).into_iter().enumerate() {
        for id in ids {
            let Some(h) = r.hunks.get(&id) else { continue };
            for (i, l) in diff_lines(h).iter().enumerate().take(HUNK_LINES) {
                for range in find_in(&l.text, q, case) {
                    out.push((vec![range], Spot { sec, step: step.clone(), hunk: Some(id.clone()), line: i }));
                }
            }
        }
    }
    out
}

impl App {
    /// Load the text of every hunk find searches that is not loaded or loading yet.
    pub fn review_find_load(&mut self) {
        let Some(r) = self.review.as_ref() else { return };
        let mut want: Vec<String> = Vec::new();
        for id in sections(r).into_iter().flat_map(|(_, ids)| ids) {
            if !r.hunks.contains_key(&id) && !r.loading.contains(&id) && !want.contains(&id) {
                want.push(id);
            }
        }
        self.review_load(want);
    }

    /// Show a match: its section, its file's card opened, "Show all" when it is outside the
    /// sample; then scroll to its highlight (`key`).
    pub fn review_find_go(&mut self, spot: &Spot, key: String, tx: &mut Tx) {
        let Some(r) = self.review.as_ref() else { return };
        if r.step != spot.step {
            self.review_go(spot.step.clone());
        }
        let Some(r) = self.review.as_mut() else { return };
        if let Some(h) = &spot.hunk {
            if let Some(p) = r.hunk_path(h).filter(|p| r.file_reviewed(p)) {
                r.expanded.insert(p);
            }
            if let Step::Mechanical(id) = &spot.step
                && !r.shown_hunks(&spot.step).contains(h)
                && !r.show_all.remove(id)
            {
                r.show_all.insert(id.clone());
            }
        }
        // Its card may not be built yet (scrolled away): name the match inside it.
        let key = spot.hunk.as_ref().map_or(key.clone(), |h| format!("{}/{key}", super::hunk_key(h)));
        tx.scroll_into_view_in(SCROLL_SCOPE, key);
    }

    /// `review.get` with `hunks`: the text of `want`, kept in the review.
    pub(super) fn review_load(&mut self, want: Vec<String>) {
        let Some(r) = self.review.as_mut() else { return };
        if want.is_empty() {
            return;
        }
        r.loading.extend(want.iter().cloned());
        let id = r.thread_id.clone();
        let mut params = json!({ "threadId": id, "hunks": want });
        if let Some(h) = &r.head {
            params["head"] = json!(h);
        }
        self.call("review.get", params, move |s, tx, reply| {
            let Some(r) = s.review.as_mut().filter(|r| r.thread_id == id) else { return };
            for h in &want {
                r.loading.remove(h);
            }
            match reply {
                Ok(v) => {
                    let got: crate::protocol::ReviewGetResult = serde_json::from_value(v).unwrap_or_default();
                    for h in got.hunks {
                        r.painted.get_mut().remove(&h.id);
                        r.hunks.insert(h.id.clone(), h);
                    }
                    s.review_jump_land(tx);
                }
                Err(e) => r.error = Some(e.message),
            }
        });
    }
}

#[cfg(test)]
mod tests {
    use super::find_in;

    #[test]
    fn finds_plain_text_with_and_without_case() {
        let t = "Wait for wait, WAİT";
        assert_eq!(find_in(t, "wait", false), [0..4, 9..13]);
        assert_eq!(find_in(t, "Wait", true), vec![0..4]);
        assert_eq!(find_in("aaaa", "aa", false), [0..2, 2..4]);
        assert!(find_in(t, "", false).is_empty());
    }
}
