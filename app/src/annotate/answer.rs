//! A long answer opens in the document.
//!
//! The margin beside a document fits a note, not an answer with a table in it. So a question whose
//! conversation holds a long answer ([`is_long`]) shows a preview in its card, with "Read answer":
//! the card then moves into the document's text column, right after the block its passage is in
//! (at the top for a question on the whole document), as wide as the text. "Close" puts it back.
//! It is the same card in both places, on the same state, so a follow-up being written is kept.
//!
//! The document is drawn in parts there, as it is around its decision cards ([`Segment`]): an
//! open answer is one more part, so find, highlights and selections map as they do beside those.

use std::cell::RefCell;
use std::collections::HashMap;
use std::hash::{DefaultHasher, Hash, Hasher};
use std::ops::Range;

use rune_kit::markdown::{Block, parse, parse_cached};

use super::*;
use crate::decide::Segment;

/// The most an answer says in the margin, in characters: about ten lines of a card.
const SHORT: usize = 360;
/// The lines of an answer its preview shows.
const PREVIEW_LINES: usize = 4;

/// How a comment's card draws its conversation.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Fold {
    /// All of it, where the card is: nothing in it is long, or the card is not in the margin.
    Whole,
    /// A preview of the last answer, with "Read answer".
    Closed,
    /// All of it, in the document's text.
    Open,
}

/// An answer the margin has no room for: a lot of text, or a table, code or a drawing.
pub fn is_long(text: &str) -> bool {
    fn wide(blocks: &[Block]) -> bool {
        blocks.iter().any(|b| match b {
            Block::Para(_) | Block::Heading(..) | Block::Rule => false,
            Block::List { items, .. } => items.iter().any(|i| wide(i)),
            Block::Quote(inner) => wide(inner),
            _ => true,
        })
    }
    text.chars().count() > SHORT || wide(&parse_cached(text))
}

/// How `c`'s conversation draws in panel `p`. One being answered (a follow-up or a proposed
/// change open in it) stays whole, so the field in it does not go away.
pub fn fold(p: &Panel, c: &ArtifactComment) -> Fold {
    let Some((.., shown, _)) = commentable(p) else { return Fold::Whole };
    if !c.is_question() || c.sent_at.is_none() || crate::decide::in_card(p, c) {
        return Fold::Whole;
    }
    if !c.replies.iter().any(|r| !r.by_user() && is_long(&r.text)) {
        return Fold::Whole;
    }
    let n = &p.notes;
    if n.open.contains(&c.id) {
        return Fold::Open;
    }
    // Under "Earlier", which is as wide as the document and its margin.
    if c.version != shown {
        return Fold::Whole;
    }
    let writing = n.follow_up.as_ref().is_some_and(|f| f.id == c.id) || n.proposal_edit.as_ref().is_some_and(|e| e.comment_id == c.id);
    if writing { Fold::Whole } else { Fold::Closed }
}

/// `segs` (the whole of `src` when there are none) with the panel's open answers in their places.
pub fn placed(p: &Panel, src: &str, segs: Vec<Segment>) -> Vec<Segment> {
    let mut open: Vec<(Option<Range<usize>>, &ArtifactComment)> = p
        .notes
        .comments
        .iter()
        .filter(|c| fold(p, c) == Fold::Open)
        .map(|c| (located(c, p.got.as_ref().map_or(0, |g| g.version.version), src), c))
        .collect();
    if open.is_empty() {
        return segs;
    }
    open.sort_by_key(|(at, _)| at.as_ref().map(|r| r.start));
    let segs = if segs.is_empty() { vec![Segment::text(0..src.len())] } else { segs };
    let mut out: Vec<Segment> = open.iter().filter(|(at, _)| at.is_none()).map(|(_, c)| Segment::answer(0, &c.id)).collect();
    let mut rest = open.into_iter().filter_map(|(at, c)| Some((at?, c))).peekable();
    let last = segs.len() - 1;
    for (i, seg) in segs.into_iter().enumerate() {
        let (mut from, end) = (seg.range.start, seg.range.end);
        let text = seg.block.is_none();
        if !text {
            out.push(seg);
        }
        while let Some((at, c)) = rest.next_if(|(at, _)| at.start < end || i == last) {
            let cut = if text { from.max(seg_cut(src, from, end, at.end)) } else { end };
            if text && !src[from..cut].trim().is_empty() {
                out.push(Segment::text(from..cut));
            }
            out.push(Segment::answer(cut, &c.id));
            from = cut;
        }
        if text && !src[from..end].trim().is_empty() {
            out.push(Segment::text(from..end));
        }
    }
    out
}

/// Where the block byte `at` is in ends, in the text part `from..end` of `src`; `from` when that
/// block is before it (an earlier answer was placed after the same one).
fn seg_cut(src: &str, from: usize, end: usize, at: usize) -> usize {
    if at <= from { from } else { from + block_end(&src[from..end], at.min(end) - from) }
}

thread_local! {
    /// [`block_end`]s found, by the text and the place in it: a frame asks for the same few.
    static ENDS: RefCell<HashMap<(u64, usize), usize>> = RefCell::default();
}

/// The end of the top-level block that byte `at` of `src` is in: the first line start from there
/// on where cutting the text leaves both halves drawing just what the whole does. A list, a quote
/// or a fence is not cut; the end of `src` when nothing else will do.
fn block_end(src: &str, at: usize) -> usize {
    let mut h = DefaultHasher::new();
    src.hash(&mut h);
    let key = (h.finish(), at);
    if let Some(end) = ENDS.with_borrow(|m| m.get(&key).copied()) {
        return end;
    }
    let whole = parse_cached(src);
    let cuts = |cut: &usize| {
        let (mut a, b) = (parse(&src[..*cut]), parse(&src[*cut..]));
        a.extend(b);
        a == *whole
    };
    let mut pos = 0;
    let mut blank = false;
    let mut starts = Vec::new();
    for line in src.split_inclusive('\n') {
        // Blocks part at a blank line, or before a heading right under a paragraph.
        if pos >= at && !line.trim().is_empty() && (blank || line.starts_with('#')) {
            starts.push(pos);
        }
        blank = line.trim().is_empty();
        pos += line.len();
    }
    let end = starts.into_iter().find(cuts).unwrap_or(src.len());
    ENDS.with_borrow_mut(|m| {
        if m.len() > 64 {
            m.clear();
        }
        m.insert(key, end);
    });
    end
}

impl App {
    /// "Read answer": the conversation opens in the document, scrolled to.
    pub fn answer_open(&mut self, id: &str, tx: &mut Tx) {
        let Some(p) = self.artifacts.panel.as_mut() else { return };
        if !p.notes.open.iter().any(|x| x == id) {
            p.notes.open.push(id.to_string());
        }
        p.notes.current = Some(id.to_string());
        p.notes.unread.retain(|x| x != id);
        tx.scroll_into_view(format!("comment-{id}-top"));
    }

    /// "Close": the card goes back beside the document, at the passage it is about. One asked on
    /// another version goes back under "Earlier", which opens to show it.
    pub fn answer_close(&mut self, id: &str, tx: &mut Tx) {
        let Some(p) = self.artifacts.panel.as_mut() else { return };
        p.notes.open.retain(|x| x != id);
        let shown = p.got.as_ref().map_or(0, |g| g.version.version);
        let Some(c) = p.notes.comments.iter().find(|c| c.id == id) else { return };
        let (earlier, on_passage) = (c.version != shown, c.anchor.is_some());
        p.notes.show_earlier |= earlier;
        let on_passage = on_passage && !earlier;
        tx.scroll_into_view(if on_passage { highlight_key(id) } else { format!("comment-{id}") });
    }
}

/// The open answer `id` as a part of the document: its card, as wide as the text.
pub fn in_document(s: &App, k: &Kit, p: &Panel, id: &str) -> Option<El> {
    let (.., shown, src) = commentable(p)?;
    let c = p.notes.comments.iter().find(|c| c.id == id)?;
    let card = col().w_full().max_w(crate::fullscreen::READ_W).child(card(s, k, &p.notes, c, shown, src));
    Some(col().key(format!("answer-{id}")).w_full().items_center().child(card))
}

/// What an open answer's text lays out in: the text column less the card's frame and the bar.
pub fn width(s: &App) -> Option<f32> {
    let w = crate::fullscreen::doc_width(s, s.artifacts.panel.as_ref()?)?;
    Some(w.prose.unwrap_or(w.text).min(crate::fullscreen::READ_W) - 32.0)
}

pub fn close_button(k: &Kit, id: &str, key: String) -> El {
    let id = id.to_string();
    small("Close", ButtonVariant::Ghost)
        .help("Put this back beside the document")
        .on_press(move |s: &mut App, tx: &mut Tx| s.answer_close(&id, tx))
        .build(k)
        .key(key)
}

/// The conversation in a margin card: the start of the last answer, and "Read answer".
pub fn preview(s: &App, k: &Kit, cm: &ArtifactComment, key: &str) -> El {
    let mut c = col().key(format!("{key}-preview")).w_full().gap(4.0).pt(4.0).border_sides([1.0, 0.0, 0.0, 0.0], k.c.border_weak);
    if let Some(r) = cm.replies.iter().rev().find(|r| !r.by_user()) {
        let said = col()
            .w_full()
            .gap(2.0)
            .pl(8.0)
            .border_sides([0.0, 0.0, 0.0, 2.0], k.c.icon_accent)
            .child(reply_head(s, k, cm, r))
            .child(ui::para(text(opening(&r.text)).key(format!("{key}-opening")).font(k.ty.ui).color(k.c.text_base)).max_lines(PREVIEW_LINES));
        c = c.child(said);
    }
    if cm.replies.iter().any(|r| r.proposal.as_ref().is_some_and(|x| x.is_open())) {
        c = c.child(ui::line(text("Proposes a change").key(format!("{key}-proposes")).font(k.ty.small).color(k.c.text_accent)));
    }
    if waiting(cm) {
        c = c.child(waiting_line(s, k, cm, key));
    }
    let id = cm.id.clone();
    let label = if cm.replies.len() > 1 { format!("Read all {} replies", cm.replies.len()) } else { "Read answer".to_string() };
    c.child(
        row().w_full().child(
            small(&label, ButtonVariant::Outline)
                .help("Open it in the document, as wide as the text")
                .on_press(move |s: &mut App, tx: &mut Tx| s.answer_open(&id, tx))
                .build(k)
                .key(format!("{key}-read")),
        ),
    )
}

/// How an answer starts, as plain text: its first paragraphs, up to a table, code or drawing.
fn opening(text: &str) -> String {
    let mut out = String::new();
    for b in parse_cached(text).iter() {
        match b {
            Block::Para(i) | Block::Heading(_, i) => {
                if !out.is_empty() {
                    out.push(' ');
                }
                out.push_str(&visible(&i.text));
            }
            Block::Rule => {}
            _ if out.is_empty() => continue,
            _ => break,
        }
        if out.chars().count() > SHORT {
            break;
        }
    }
    if out.is_empty() { ui::plain(text) } else { out }
}

#[cfg(test)]
mod tests;
