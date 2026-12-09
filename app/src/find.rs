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

use std::cell::RefCell;
use std::hash::{DefaultHasher, Hash, Hasher};
use std::ops::Range;

use rune::{El, Key, KeyEvent, TextEdit, Tx, row, text};
use rune_kit::markdown::{Case, Highlight};
use rune_kit::{Button, ButtonVariant, ControlSize, IconButton, IconButtonVariant, Kit, TextInput, glyphs};

use crate::artifacts::Panel;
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
        let n = self.count();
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
            *self.found.borrow_mut() = Found { doc: hash, query: self.query().to_string(), case: self.case, matches };
        }
        self.found.borrow()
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
    let c = &k.c;
    let ring = (c.info.icon, 1.0);
    for (i, m) in found.matches.iter().enumerate() {
        let h = if current == Some(i) {
            Highlight::current().bg(k.alpha(c.info.icon, if k.dark { 0.55 } else { 0.40 })).ring(ring.0, ring.1)
        } else {
            Highlight::new().bg(k.alpha(c.info.icon, if k.dark { 0.26 } else { 0.18 }))
        };
        out.push((m.clone(), h.key(match_key(i))));
    }
    out
}

impl App {
    /// ⌘F: open the bar (or focus it again, its query selected). `false` when the panel shows
    /// nothing to search, so the key goes on.
    pub fn find_open(&mut self) -> bool {
        if !self.artifacts.panel.as_ref().is_some_and(searchable) {
            return false;
        }
        let f = &mut self.find;
        f.open = true;
        let len = f.field.text.len();
        f.field.set_selection(0, len);
        f.field.focused = true;
        true
    }

    /// Esc: close the bar; its highlights go with it.
    pub fn find_close(&mut self) {
        self.find.open = false;
        self.find.field.focused = false;
    }

    /// The query or "Aa" changed: back to the first match.
    pub fn find_changed(&mut self, tx: &mut Tx) {
        self.find.current = 0;
        tx.scroll_into_view_in(SCROLL_KEY, match_key(0));
    }

    /// The next match (`forward`) or the previous one, wrapping around, scrolled to. `false`
    /// when the bar is closed or nothing matches.
    pub fn find_step(&mut self, forward: bool, tx: &mut Tx) -> bool {
        if !self.find.open || !self.artifacts.panel.as_ref().is_some_and(searchable) || !self.find.step(forward) {
            return false;
        }
        tx.scroll_into_view_in(SCROLL_KEY, match_key(self.find.current));
        true
    }

    /// Find's keys outside its field: ⌘F, ⌘G / ⇧⌘G, and Esc while the bar is open.
    pub fn find_key(&mut self, ev: &KeyEvent, tx: &mut Tx) -> bool {
        if ev.is_command('f') && !ev.mods.shift && !ev.mods.alt {
            return self.find_open();
        }
        if ev.is_command('g') && !ev.mods.alt {
            return self.find_step(!ev.mods.shift, tx);
        }
        if ev.key == Key::Escape && self.find.open && self.artifacts.panel.as_ref().is_some_and(searchable) {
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

/// The find bar, above the document, when open on a panel it can search. Build it after the
/// document so the counter reads this frame's matches.
pub fn bar(s: &App, k: &Kit, p: &Panel) -> Option<El> {
    let f = &s.find;
    if !f.open || !searchable(p) {
        return None;
    }
    let has = f.count() > 0;
    let count = text(counter(f))
        .key("find-count")
        .font(k.ty.small)
        .color(if has || f.query().is_empty() { k.c.text_faint } else { k.c.danger.icon })
        .nowrap();
    let field = TextInput::new(&f.field)
        .label("Find in document")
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
