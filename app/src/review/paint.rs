//! How a review hunk's lines are painted: syntax colours and word changes, the way Pierre's
//! diffs (`@pierre/diffs`, diffs.com) paint a diff and rune-kit's `DiffView` ports it.
//!
//! - **Syntax**: the file's language from its path ([`lang_for_path`]), highlighted by rune-kit's
//!   built-in highlighter (Pierre's Highlights, the same lexers the markdown code fences use).
//!   Each side of the hunk is highlighted as one text: the old side (unchanged and removed
//!   lines) and the new side (unchanged and added lines), so a string or comment spanning
//!   lines colours right on both. Unchanged lines take the new side's colours.
//! - **Word changes**: each removed line paired with the added line that replaced it gets one
//!   range from its first changed word to its last (Pierre's `word-line` mode), from
//!   rune-kit's diff model ([`rune_kit::diff::parse`]), which pairs lines as Pierre does.
//! - **Cost**: [`HunkPaint::of`] runs once per hunk text; the review keeps it per hunk id
//!   (`Review::painted`) until the hunk is loaded again. Drawing a line only cuts its spans.

use std::ops::Range;

use rune::{Color, Span};
use rune_kit::diff::LineKind;
use rune_kit::syntax::{self, Highlight, Paint, SyntaxTheme};
use rune_kit::{Kit, TextRole};

use super::{DiffLine, diff_lines};
use crate::protocol::ReviewHunkText;

/// One line's paint, byte ranges of its text.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct LinePaint {
    /// Syntax colours, in order and not overlapping.
    pub syntax: Vec<(Range<usize>, Paint)>,
    /// What changed against the line it pairs with (at most one range).
    pub words: Vec<Range<usize>>,
}

/// A hunk's lines and their paint, index for index.
#[derive(Clone, Debug, Default)]
pub struct HunkPaint {
    pub lines: Vec<DiffLine>,
    pub paint: Vec<LinePaint>,
    /// The hunk text it was made from, to notice a reload under the same id.
    source: (u32, u32, usize),
}

impl HunkPaint {
    pub fn of(h: &ReviewHunkText) -> HunkPaint {
        let lines = diff_lines(h);
        let mut paint = vec![LinePaint::default(); lines.len()];
        let lang = syntax::lang_for_path(&h.path).filter(|l| syntax::known(l));
        if lang.is_some() {
            // The old side first, so unchanged lines end with the new side's colours.
            for side in ['-', '+'] {
                let on: Vec<usize> = (0..lines.len()).filter(|&i| lines[i].mark == side || lines[i].mark == ' ').collect();
                for (i, hl) in on.iter().zip(side_highlights(lang, on.iter().map(|&i| lines[i].text.as_str()))) {
                    paint[*i].syntax = hl;
                }
            }
        }
        for (i, words) in word_changes(h, &lines) {
            paint[i].words = words;
        }
        HunkPaint { source: (h.old_start, h.new_start, h.lines.len()), lines, paint }
    }

    /// Made from `h` (same starts and line count; hunk ids name their content).
    pub fn is_of(&self, h: &ReviewHunkText) -> bool {
        self.source == (h.old_start, h.new_start, h.lines.len())
    }
}

/// Highlights of each of `lines` (relative to the line), highlighting them as one text.
fn side_highlights<'a>(lang: Option<&str>, lines: impl Iterator<Item = &'a str>) -> Vec<Vec<(Range<usize>, Paint)>> {
    let mut text = String::new();
    let mut starts = Vec::new();
    for l in lines {
        starts.push(text.len());
        text.push_str(l);
        text.push('\n');
    }
    let hl = syntax::Highlighter::builtin().highlight(lang, &text);
    let mut out = Vec::with_capacity(starts.len());
    for (k, &a) in starts.iter().enumerate() {
        let b = starts.get(k + 1).map_or(text.len(), |n| n - 1);
        out.push(cut(&hl, a, b));
    }
    out
}

/// The highlights inside `a..b`, moved to start at 0.
fn cut(hl: &[Highlight], a: usize, b: usize) -> Vec<(Range<usize>, Paint)> {
    let first = hl.partition_point(|(r, _)| r.end <= a);
    hl[first..]
        .iter()
        .take_while(|(r, _)| r.start < b)
        .map(|(r, p)| (r.start.max(a) - a..r.end.min(b) - a, *p))
        .filter(|(r, _)| !r.is_empty())
        .collect()
}

/// Word changes by line index, from rune-kit's diff model of the hunk as a patch. Its lines
/// are matched back by line number (it may reorder a run of changes, removed lines first).
fn word_changes(h: &ReviewHunkText, lines: &[DiffLine]) -> Vec<(usize, Vec<Range<usize>>)> {
    let changed = |m: char| lines.iter().filter(|l| l.mark == m).count();
    if changed('+') == 0 || changed('-') == 0 {
        return Vec::new();
    }
    let olds = lines.iter().filter(|l| l.old.is_some()).count();
    let news = lines.iter().filter(|l| l.new.is_some()).count();
    let mut patch = format!("--- a/f\n+++ b/f\n@@ -{},{olds} +{},{news} @@\n", h.old_start, h.new_start);
    for l in lines {
        let mark = if matches!(l.mark, '+' | '-') { l.mark } else { ' ' };
        patch.push(mark);
        patch.push_str(&l.text);
        patch.push('\n');
    }
    let Some(file) = rune_kit::diff::parse(&patch).into_iter().next() else { return Vec::new() };
    let mut out = Vec::new();
    for x in file.hunks.iter().flat_map(|hk| hk.lines.iter()).filter(|x| !x.changes.is_empty()) {
        let at = match x.kind {
            LineKind::Added => lines.iter().position(|l| l.mark == '+' && l.new == x.new),
            LineKind::Removed => lines.iter().position(|l| l.mark == '-' && l.old == x.old),
            LineKind::Context => None,
        };
        if let Some(i) = at.filter(|&i| lines[i].text == x.text) {
            out.push((i, x.changes.clone()));
        }
    }
    out
}

/// The colours a review diff paints with, from the kit (dark or light).
pub struct Palette {
    pub syntax: SyntaxTheme,
    pub added_word: Color,
    pub removed_word: Color,
}

impl Palette {
    pub fn from_kit(k: &Kit) -> Palette {
        // As rune-kit's DiffLook tints its word changes: a stronger wash than the line's.
        let t = if k.dark { 0.32 } else { 0.27 };
        Palette {
            syntax: SyntaxTheme::from_kit(k),
            added_word: tint(k.c.bg_base, k.role_color(TextRole::Added), t),
            removed_word: tint(k.c.bg_base, k.role_color(TextRole::Removed), t),
        }
    }

    /// The spans of a line marked `mark`: syntax colours under its word changes' background.
    pub fn spans(&self, mark: char, p: &LinePaint, len: usize) -> Vec<Span> {
        let bg = match mark {
            '+' => Some(self.added_word),
            '-' => Some(self.removed_word),
            _ => None,
        };
        layer(len, &self.syntax, &p.syntax, if bg.is_some() { &p.words } else { &[] }, bg)
    }
}

/// `t` of the way from `base` toward `hue` in OKLab, at `base`'s alpha (rune-kit's `tint`).
fn tint(base: Color, hue: Color, t: f32) -> Color {
    let [a, b] = [base.to_oklab(), hue.to_oklab()];
    Color::from_oklab([0, 1, 2, 3].map(|i| if i == 3 { a[3] } else { a[i] + (b[i] - a[i]) * t }))
}

/// Spans cut wherever a syntax range or a word change starts or ends, so each piece has one
/// colour, weight and background (rune-kit's `diff::view::spans::layer`).
fn layer(len: usize, theme: &SyntaxTheme, syntax: &[(Range<usize>, Paint)], words: &[Range<usize>], bg: Option<Color>) -> Vec<Span> {
    let mut cuts: Vec<usize> = syntax.iter().flat_map(|(r, _)| [r.start, r.end]).chain(words.iter().flat_map(|r| [r.start, r.end])).collect();
    cuts.retain(|&c| c <= len);
    cuts.sort_unstable();
    cuts.dedup();
    let mut out: Vec<Span> = Vec::new();
    for w in cuts.windows(2) {
        let (a, b) = (w[0], w[1]);
        let paint = syntax.get(syntax.partition_point(|(r, _)| r.end <= a)).filter(|(r, _)| r.start <= a).map(|(_, p)| *p);
        let on = words.get(words.partition_point(|r| r.end <= a)).is_some_and(|r| r.start <= a);
        let bg = bg.filter(|_| on);
        if paint.is_none() && bg.is_none() {
            continue;
        }
        let color = paint.map(|p| theme.paint(p));
        let weight = match paint {
            Some(Paint::Kind(k)) => theme.weight(k),
            _ => None,
        };
        match out.last_mut() {
            Some(last) if last.end as usize == a && last.color == color && last.bg == bg && last.weight == weight => last.end = b as u32,
            _ => {
                let mut sp = Span::new(a, b);
                sp.color = color;
                sp.weight = weight;
                sp.bg = bg;
                out.push(sp);
            }
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use rune_kit::syntax::Syntax;

    fn hunk(path: &str, lines: &[&str]) -> ReviewHunkText {
        ReviewHunkText {
            id: format!("{path}#1"),
            path: path.into(),
            header: None,
            old_start: 10,
            new_start: 10,
            lines: lines.iter().map(|l| l.to_string()).collect(),
        }
    }

    fn kinds(p: &LinePaint, text: &str) -> Vec<(String, Paint)> {
        p.syntax.iter().map(|(r, k)| (text[r.clone()].trim().to_string(), *k)).collect()
    }

    #[test]
    fn rust_lines_colour_by_their_language_on_both_sides() {
        let h = hunk("src/lib.rs", &[" fn main() {", "-    let x = 1;", "+    let y = \"two\";", " }"]);
        let p = HunkPaint::of(&h);
        let removed = kinds(&p.paint[1], &p.lines[1].text);
        assert!(removed.contains(&("let".into(), Paint::Kind(Syntax::Keyword))), "{removed:?}");
        let added = kinds(&p.paint[2], &p.lines[2].text);
        assert!(added.contains(&("\"two\"".into(), Paint::Kind(Syntax::String))), "{added:?}");
        assert!(kinds(&p.paint[0], &p.lines[0].text).contains(&("fn".into(), Paint::Kind(Syntax::Keyword))));
    }

    #[test]
    fn a_comment_opened_on_an_earlier_line_colours_the_next() {
        let h = hunk("a.ts", &[" /* start", "+still a comment */ const x = 1;"]);
        let p = HunkPaint::of(&h);
        let got = kinds(&p.paint[1], &p.lines[1].text);
        assert_eq!(got.first().map(|g| g.1), Some(Paint::Kind(Syntax::Comment)), "{got:?}");
    }

    #[test]
    fn unknown_languages_stay_plain() {
        let p = HunkPaint::of(&hunk("notes.unknownext", &["+let x = 1;"]));
        assert!(p.paint[0].syntax.is_empty());
    }

    #[test]
    fn paired_lines_mark_their_changed_words() {
        let h = hunk("a.ts", &[" a();", "-const MAX_RETRIES = 3;", "+const MAX_ATTEMPTS = 3;", "+extra();", " b();"]);
        let p = HunkPaint::of(&h);
        let old = &p.lines[1].text;
        let new = &p.lines[2].text;
        assert_eq!(p.paint[1].words.iter().map(|r| &old[r.clone()]).collect::<Vec<_>>(), ["MAX_RETRIES"]);
        assert_eq!(p.paint[2].words.iter().map(|r| &new[r.clone()]).collect::<Vec<_>>(), ["MAX_ATTEMPTS"]);
        assert!(p.paint[3].words.is_empty() && p.paint[0].words.is_empty());
    }

    #[test]
    fn layered_spans_keep_colours_under_word_backgrounds() {
        let k = Kit::neutral(true);
        let pal = Palette::from_kit(&k);
        let h = hunk("a.rs", &["-let a = 1;", "+let b = 1;"]);
        let p = HunkPaint::of(&h);
        let spans = pal.spans('+', &p.paint[1], p.lines[1].text.len());
        let word = spans.iter().find(|s| s.bg.is_some()).expect("a word change");
        assert_eq!((word.start, word.end), (4, 5));
        assert!(spans.iter().any(|s| s.start == 0 && s.color.is_some() && s.bg.is_none()), "`let` keeps its colour");
        // Unchanged lines get no backgrounds.
        assert!(pal.spans(' ', &p.paint[1], p.lines[1].text.len()).iter().all(|s| s.bg.is_none()));
    }

    /// Perf sanity: a 5,000-line hunk paints once in well under a frame's budget per 400 drawn
    /// lines, and drawing a line's spans is cheap.
    #[test]
    fn a_big_hunk_paints_quickly() {
        let mut lines = vec![" mod big {".to_string()];
        for i in 0..2500 {
            lines.push(format!("-    let value_{i} = compute(\"old {i}\", {i}); // was"));
            lines.push(format!("+    let value_{i} = compute(\"new {i}\", {}); // now", i + 1));
        }
        let h = ReviewHunkText { id: "big.rs#1".into(), path: "big.rs".into(), header: None, old_start: 1, new_start: 1, lines };
        let t = std::time::Instant::now();
        let p = HunkPaint::of(&h);
        let built = t.elapsed();
        let pal = Palette::from_kit(&Kit::neutral(false));
        let t = std::time::Instant::now();
        let n: usize = p.lines.iter().zip(&p.paint).take(400).map(|(l, x)| pal.spans(l.mark, x, l.text.len()).len()).sum();
        let drawn = t.elapsed();
        eprintln!("5001-line hunk: painted in {built:?}, 400 lines of spans in {drawn:?} ({n} spans)");
        assert_eq!(p.paint.len(), 5001);
        assert!(p.paint[5000].words.iter().any(|r| !r.is_empty()));
        assert!(built.as_secs_f32() < 2.0 && drawn.as_secs_f32() < 0.5, "{built:?} {drawn:?}");
    }
}
