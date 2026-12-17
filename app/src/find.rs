//! Find in the artifact panel's document (⌘F).
//!
//! ⌘F (Edit › Find) opens a bar at the top of the panel, with focus in its field, when the panel
//! shows text: a rendered markdown document, or text shown as source (a text file, an HTML
//! page's source, SVG or mermaid source). Typing highlights every match, case-insensitive
//! unless "Aa" is on; the current one is emphasised and scrolled into view. ↩ or ⌘G goes to
//! the next match, ⇧↩ or ⇧⌘G to the previous one, both wrapping around; Esc closes the bar and
//! drops the highlights (the query stays for the next ⌘F, selected).
//!
//! Matching runs over what Rune draws, not the markdown source: [`rune_kit::markdown::find`]
//! searches each block's rendered text and maps a match back to the source bytes it covers (the
//! same parse `annotate.rs` maps selections with, [`rune_kit::markdown::Rendered`]), so `**load**
//! event` is found by "load event" and a match never lands on `**` or a link's URL. The source
//! ranges feed [`rune_kit::Markdown::highlights`] after the comments' highlights, in their own
//! colour (blue; comments are yellow), so both show and a match draws over a comment it overlaps.
//!
//! The panel's view hands the document it builds to [`highlights`], which keeps the matches of
//! the last (document, query) pair, so the counter and the keys read the same matches the view
//! draws, and a new version of the document or a Source toggle is searched again.
//!
//! The guided review uses the same bar and keys when it is open (it takes the panel's place):
//! [`crate::review::find`] searches the whole review, its overview and the diff lines of every
//! hunk in every section, hidden ones too; each match keeps where it is ([`Spot`]) so stepping
//! to one goes to its section first. The counter names the match's file ("3 of 17 · cart.ts"),
//! diff lines get [`rune::TextHighlight`]s in the same blue, and the overview markdown
//! highlights as a document does.

use std::cell::RefCell;
use std::collections::HashMap;
use std::hash::{DefaultHasher, Hash, Hasher};
use std::ops::Range;

use rune::{Color, El, Key, KeyEvent, TextEdit, TextHighlight, Tx, row, text};
use rune_kit::markdown::{Case, Highlight};
use rune_kit::{Button, ButtonVariant, ControlSize, IconButton, IconButtonVariant, Kit, TextInput, glyphs};

use crate::artifacts::Panel;
use crate::review::Review;
use crate::review::find::Spot;
use crate::state::App;

/// The find bar's field.
pub const INPUT_KEY: &str = "find-input";
/// The panel's scroll view, where a match is revealed.
const SCROLL_KEY: &str = "artifact-scroll";

/// The highlight key of match `i`, for scrolling to it.
pub fn match_key(i: usize) -> String {
    format!("find-hl-{i}")
}

/// The matches of one query in one document.
#[derive(Clone, Debug, Default, PartialEq)]
struct Found {
    doc: u64,
    query: String,
    case: bool,
    matches: Vec<Vec<Range<usize>>>,
    /// In the review: where each match is (parallel to `matches`); empty for a document.
    spots: Vec<Spot>,
}

/// What find searches: the artifact panel's document, or the open review.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Target {
    Document,
    Review,
}

#[derive(Default)]
pub struct Find {
    /// The bar is shown.
    pub open: bool,
    pub field: TextEdit,
    /// Match case ("Aa").
    pub case: bool,
    /// The current match, an index into the matches (clamped to their count).
    pub current: usize,
    /// The last search the view ran ([`highlights`]).
    found: RefCell<Found>,
}

impl Find {
    fn query(&self) -> &str {
        &self.field.text
    }

    /// How many matches the document shown has, as last drawn.
    pub fn count(&self) -> usize {
        self.found.borrow().matches.len()
    }

    /// The current match, when there is one.
    pub fn current(&self) -> Option<usize> {
        self.current_of(self.count())
    }

    fn current_of(&self, n: usize) -> Option<usize> {
        (n > 0).then(|| self.current.min(n - 1))
    }

    /// The matches of the query in `doc`, searched again when either changed.
    fn matches_in(&self, doc: &str) -> std::cell::Ref<'_, Found> {
        let mut h = DefaultHasher::new();
        doc.hash(&mut h);
        let hash = h.finish();
        let stale = {
            let f = self.found.borrow();
            f.doc != hash || f.query != self.query() || f.case != self.case
        };
        if stale {
            let case = if self.case { Case::Sensitive } else { Case::Insensitive };
            let matches = rune_kit::markdown::find(doc, self.query(), case);
            *self.found.borrow_mut() = Found { doc: hash, query: self.query().to_string(), case: self.case, matches, spots: Vec::new() };
        }
        self.found.borrow()
    }

    /// The matches of the query in the review, searched again when it or its loaded text changed.
    fn matches_in_review(&self, r: &Review) -> std::cell::Ref<'_, Found> {
        let hash = crate::review::find::fingerprint(r);
        let stale = {
            let f = self.found.borrow();
            f.doc != hash || f.query != self.query() || f.case != self.case
        };
        if stale {
            let (matches, spots) = crate::review::find::search(r, self.query(), self.case).into_iter().unzip();
            *self.found.borrow_mut() = Found { doc: hash, query: self.query().to_string(), case: self.case, matches, spots };
        }
        self.found.borrow()
    }

    /// Where match `i` of the review is.
    fn spot(&self, i: usize) -> Option<Spot> {
        self.found.borrow().spots.get(i).cloned()
    }

    /// The next or previous match, wrapping around; `false` when there are none.
    fn step(&mut self, forward: bool) -> bool {
        let n = self.count();
        let Some(at) = self.current() else { return false };
        self.current = if forward { (at + 1) % n } else { (at + n - 1) % n };
        true
    }
}

/// Whether the panel shows text find can search (HTML pages, shown as a preview, and SVG
/// drawings are not).
pub fn searchable(p: &Panel) -> bool {
    p.text.is_some()
        && match p.kind.as_str() {
            "markdown" | "text" => true,
            "svg" | "mermaid" => p.show_source,
            _ => false,
        }
}

/// The highlights the panel's document `doc` draws: the comments' (`others`), then every
/// match, the current one emphasised. With the bar closed, only `others`.
pub fn highlights(s: &App, k: &Kit, doc: &str, others: Vec<(Range<usize>, Highlight)>) -> Vec<(Vec<Range<usize>>, Highlight)> {
    let mut out: Vec<(Vec<Range<usize>>, Highlight)> = others.into_iter().map(|(r, h)| (vec![r], h)).collect();
    let f = &s.find;
    if !f.open || f.query().is_empty() {
        return out;
    }
    let found = f.matches_in(doc);
    let n = found.matches.len();
    let current = (n > 0).then(|| f.current.min(n - 1));
    for (i, m) in found.matches.iter().enumerate() {
        out.push((m.clone(), doc_highlight(k, current == Some(i), i)));
    }
    out
}

/// A match's fill: blue, stronger on the current one.
fn fill(k: &Kit, current: bool) -> Color {
    let a = match (current, k.dark) {
        (true, true) => 0.55,
        (true, false) => 0.40,
        (false, true) => 0.26,
        (false, false) => 0.18,
    };
    k.alpha(k.c.info.icon, a)
}

/// Match `i` in a markdown document, ringed when `current`.
fn doc_highlight(k: &Kit, current: bool, i: usize) -> Highlight {
    let h = if current { Highlight::current().bg(fill(k, true)).ring(k.c.info.icon, 1.0) } else { Highlight::new().bg(fill(k, false)) };
    h.key(match_key(i))
}

/// A review match on the section on screen: its index, ranges and spot.
type Here = (usize, Vec<Range<usize>>, Spot);

/// The open review's matches, with the bar open on a query: `(index, ranges, spot)` of those on
/// the section on screen, and the current match.
fn review_found(s: &App, r: &Review) -> Option<(Vec<Here>, Option<usize>)> {
    let f = &s.find;
    if !f.open || f.query().is_empty() {
        return None;
    }
    let found = f.matches_in_review(r);
    let here = found
        .matches
        .iter()
        .zip(&found.spots)
        .enumerate()
        .filter(|(_, (_, sp))| sp.step == r.step)
        .map(|(i, (m, sp))| (i, m.clone(), sp.clone()))
        .collect();
    Some((here, f.current_of(found.matches.len())))
}

/// The review overview's find highlights.
pub fn review_overview_highlights(s: &App, k: &Kit, r: &Review) -> Vec<(Vec<Range<usize>>, Highlight)> {
    let Some((here, current)) = review_found(s, r) else { return Vec::new() };
    here.into_iter().filter(|(_, _, sp)| sp.hunk.is_none()).map(|(i, m, _)| (m, doc_highlight(k, current == Some(i), i))).collect()
}

/// A hunk's find highlights in the review, by line index.
pub fn review_line_highlights(s: &App, k: &Kit, r: &Review, hunk: &str) -> HashMap<usize, Vec<TextHighlight>> {
    let mut out: HashMap<usize, Vec<TextHighlight>> = HashMap::new();
    let Some((here, current)) = review_found(s, r) else { return out };
    for (i, m, sp) in here.into_iter().filter(|(_, _, sp)| sp.hunk.as_deref() == Some(hunk)) {
        let now = current == Some(i);
        for range in m {
            let mut h = TextHighlight::new(range, fill(k, now)).key(match_key(i));
            if now {
                h = h.ring(k.c.info.icon, 1.0).color(k.c.text_strong);
            }
            out.entry(sp.line).or_default().push(h);
        }
    }
    out
}

impl App {
    /// What find searches now: the open review (it takes the panel's place), else the artifact
    /// panel's document when it shows text.
    pub fn find_target(&self) -> Option<Target> {
        if self.review.is_some() {
            return Some(Target::Review);
        }
        self.artifacts.panel.as_ref().is_some_and(searchable).then_some(Target::Document)
    }

    /// ⌘F: open the bar (or focus it again, its query selected). `false` when there is nothing
    /// to search, so the key goes on. In the review, every hunk's text is loaded to search.
    pub fn find_open(&mut self) -> bool {
        let Some(target) = self.find_target() else { return false };
        let f = &mut self.find;
        f.open = true;
        let len = f.field.text.len();
        f.field.set_selection(0, len);
        f.field.focused = true;
        if target == Target::Review {
            self.review_find_load();
        }
        true
    }

    /// Esc: close the bar; its highlights go with it.
    pub fn find_close(&mut self) {
        self.find.open = false;
        self.find.field.focused = false;
    }

    /// The query or "Aa" changed: back to the first match (in the review, the first from the
    /// section on screen on, so typing stays put while the section has a match).
    pub fn find_changed(&mut self, tx: &mut Tx) {
        self.find.current = 0;
        if let Some(r) = self.review.as_ref() {
            let here = crate::review::find::section_index(r, &r.step);
            let first = self.find.matches_in_review(r).spots.iter().position(|sp| sp.sec >= here);
            self.find.current = first.unwrap_or(0);
            self.find_reveal(tx);
            return;
        }
        tx.scroll_into_view_in(SCROLL_KEY, match_key(0));
    }

    /// Scroll to the current match; in the review, go to its section first.
    fn find_reveal(&mut self, tx: &mut Tx) {
        let Some(i) = self.find.current() else { return };
        match self.find.spot(i) {
            Some(spot) if self.review.is_some() => self.review_find_go(&spot, match_key(i), tx),
            _ => tx.scroll_into_view_in(SCROLL_KEY, match_key(i)),
        }
    }

    /// The next match (`forward`) or the previous one, wrapping around, scrolled to. `false`
    /// when the bar is closed or nothing matches.
    pub fn find_step(&mut self, forward: bool, tx: &mut Tx) -> bool {
        let Some(target) = self.find_target().filter(|_| self.find.open) else { return false };
        if target == Target::Review
            && let Some(r) = self.review.as_ref()
        {
            drop(self.find.matches_in_review(r));
        }
        if !self.find.step(forward) {
            return false;
        }
        self.find_reveal(tx);
        true
    }

    /// Find's keys outside its field: ⌘F, ⌘G / ⇧⌘G, and Esc while the bar is open (before the
    /// review or the panel takes Esc to close).
    pub fn find_key(&mut self, ev: &KeyEvent, tx: &mut Tx) -> bool {
        if ev.is_command('f') && !ev.mods.shift && !ev.mods.alt {
            return self.find_open();
        }
        if ev.is_command('g') && !ev.mods.alt {
            return self.find_step(!ev.mods.shift, tx);
        }
        if ev.key == Key::Escape && self.find.open && self.find_target().is_some() {
            self.find_close();
            return true;
        }
        false
    }
}

/// The field's own keys: ↩ next, ⇧↩ previous, Esc closes.
fn field_key(s: &mut App, ev: &KeyEvent, tx: &mut Tx) -> bool {
    match ev.key {
        Key::Enter if !ev.mods.cmd && !ev.mods.alt => {
            s.find_step(!ev.mods.shift, tx);
            true
        }
        Key::Escape => {
            s.find_close();
            true
        }
        _ => s.find_key(ev, tx),
    }
}

/// "3 of 12", "No matches", or nothing before a query.
pub fn counter(f: &Find) -> String {
    if f.query().is_empty() {
        return String::new();
    }
    match f.current() {
        Some(i) => format!("{} of {}", i + 1, f.count()),
        None => "No matches".into(),
    }
}

/// Where the current match of the review is: its file's name, or "Overview".
fn place(s: &App) -> Option<String> {
    let r = s.review.as_ref()?;
    let spot = s.find.spot(s.find.current()?)?;
    Some(match &spot.hunk {
        Some(h) => {
            let path = r.hunk_path(h).unwrap_or_else(|| h.split('#').next().unwrap_or(h).to_string());
            path.rsplit('/').next().unwrap_or(&path).to_string()
        }
        None => "Overview".into(),
    })
}

/// The find bar, above the document or the review, when open on something it can search. Build
/// the document before it so the counter reads this frame's matches (the review's are searched
/// here).
pub fn bar(s: &App, k: &Kit) -> Option<El> {
    let f = &s.find;
    let target = s.find_target().filter(|_| f.open)?;
    if let Some(r) = s.review.as_ref().filter(|_| target == Target::Review) {
        drop(f.matches_in_review(r));
    }
    let has = f.count() > 0;
    let mut label = counter(f);
    if let Some(p) = place(s).filter(|_| target == Target::Review) {
        label = format!("{label} · {p}");
    }
    let count =
        text(label).key("find-count").font(k.ty.small).color(if has || f.query().is_empty() { k.c.text_faint } else { k.c.danger.icon }).nowrap();
    let field = TextInput::new(&f.field)
        .label(if target == Target::Review { "Find in review" } else { "Find in document" })
        .placeholder("Find")
        .leading_icon(&glyphs::SEARCH)
        .width(None)
        .trailing(count)
        .on_edit(|s: &mut App| &mut s.find.field)
        .on_change(|s: &mut App, tx| s.find_changed(tx))
        .on_key(field_key)
        .build(k)
        .key(INPUT_KEY)
        .grow(1.0)
        .shrink();
    let icon = |glyph, label: &str, shortcut: &str, key: &str, forward: bool| {
        IconButton::new(glyph)
            .variant(IconButtonVariant::GhostMuted)
            .control_size(ControlSize::Small)
            .label(label.to_string())
            .shortcut(shortcut.to_string())
            .disabled(!has)
            .on_press(move |s: &mut App, tx: &mut Tx| {
                s.find_step(forward, tx);
                // Typing goes on in the field, as after ↩.
                s.find.field.focused = true;
            })
            .build(k)
            .key(key.to_string())
    };
    let case = Button::new("Aa")
        .variant(if f.case { ButtonVariant::Outline } else { ButtonVariant::Ghost })
        .control_size(ControlSize::Small)
        .help(if f.case { "Matching case; press to ignore case" } else { "Ignoring case; press to match case" })
        .on_press(|s: &mut App, tx: &mut Tx| {
            s.find.case = !s.find.case;
            s.find_changed(tx);
            s.find.field.focused = true;
        })
        .build(k)
        .key("find-case");
    let close = IconButton::new(&glyphs::CLOSE)
        .variant(IconButtonVariant::GhostMuted)
        .control_size(ControlSize::Small)
        .label("Close find")
        .shortcut("escape")
        .on_press(|s: &mut App| s.find_close())
        .build(k)
        .key("find-close");
    Some(
        row()
            .key("find-bar")
            .w_full()
            .gap(2.0)
            .center_y()
            .px(12.0)
            .pb(8.0)
            .child(field)
            .child(icon(&glyphs::CHEVRON_UP, "Previous match", "shift+enter", "find-prev", false))
            .child(icon(&glyphs::CHEVRON_DOWN, "Next match", "enter", "find-next", true))
            .child(case)
            .child(close),
    )
}

#[cfg(test)]
mod tests;
