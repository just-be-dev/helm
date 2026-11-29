//! Highlights and comments on a markdown artifact (docs/DESIGN.md "Artifacts", Comments).
//!
//! The user selects text in the rendered document (Rune's selectable text), presses "Comment"
//! (or ⌘⌥M), types and adds the comment; the passage gets a highlight. "Note on document" makes
//! a comment on the whole document. Drafts can be edited and deleted until "Send N comments"
//! delivers them, as one user message, to the thread that published the artifact (helmd falls
//! back to its captain when that thread is archived or gone); then they show greyed, with the
//! time they were sent. helmd keeps them in `artifacts/<id>/comments.json`
//! (`artifact.comments`, `saveComment`, `deleteComment`, `sendComments`).
//!
//! **Anchors.** A comment is tied to the version it was made on and anchored by its passage's
//! markdown source: the exact quote, about 50 characters before and after it, its byte offset,
//! line and the headings it is under. A selection maps back to the source through the parse Rune
//! draws from: [`slots`] names every drawn text of the document by the path Rune gives it (`b4/i1/#1/b0`
//! for a nested list item's paragraph) with the [`Rendered`] block it is part of, and
//! [`Rendered::source_ranges`] turns the selected part of that block into source bytes.
//! [`resolve`] finds a passage again in another text (a later version): the quote where its
//! context matches best, nearest its old offset, or none.

use std::ops::Range;
use std::sync::atomic::{AtomicU32, Ordering};

use rune::{El, SelectionChange, TextEdit, TextSelection, Tx, col, row, text};
use rune_kit::markdown::{Block, Case, Highlight, Rendered, parse_cached};
use rune_kit::{Button, ButtonVariant, ControlSize, Kit, TextArea};
use serde_json::json;

use crate::artifacts::Panel;
use crate::protocol::{ArtifactComment, ArtifactCommentAnchor, ArtifactCommentsResult, ArtifactSaveCommentResult, ArtifactSendCommentsResult};
use crate::state::App;
use crate::ui;

/// The key of the panel's rendered document; selection paths are read relative to it.
pub const DOC_KEY: &str = "artifact-md";
/// The comment composer's text field.
pub const INPUT_KEY: &str = "comment-input";
/// Characters of source context kept before and after a passage.
const CONTEXT_CHARS: usize = 50;
/// helmd's limit on a quote (`ARTIFACT_COMMENT_LIMITS.maxQuoteChars`).
const MAX_QUOTE_CHARS: usize = 4000;

// ---------------------------------------------------------------- anchors

/// One drawn text of a rendered document: its path under the document element, the
/// [`Rendered`] block it is part of, where it starts in that block's visible text (a diff's
/// lines are drawn one by one but are one block), and the text as drawn.
#[derive(Clone, Debug, PartialEq)]
pub struct Slot {
    pub path: String,
    pub block: usize,
    pub base: usize,
    pub drawn: String,
}

/// Every drawn text of `src` in document order, as `rune_kit::markdown` renders it: the same
/// walk as its `find` (`each_text`), naming each text by its element path.
pub fn slots(src: &str) -> Vec<Slot> {
    let blocks = parse_cached(src);
    let mut out = Vec::new();
    let mut next = 0;
    walk(&blocks, "", &mut next, &mut out);
    out
}

fn walk(blocks: &[Block], prefix: &str, next: &mut usize, out: &mut Vec<Slot>) {
    let push = |out: &mut Vec<Slot>, next: &mut usize, path: String, drawn: &str| {
        if !drawn.is_empty() {
            out.push(Slot { path, block: *next, base: 0, drawn: drawn.to_string() });
            *next += 1;
        }
    };
    for (i, b) in blocks.iter().enumerate() {
        let key = format!("{prefix}b{i}");
        match b {
            Block::Para(inl) | Block::Heading(_, inl) => push(out, next, key, &inl.text),
            Block::Image { alt, .. } => push(out, next, format!("{key}/#1"), alt),
            Block::Code(code) => push(out, next, format!("{key}/#0"), code),
            Block::Mermaid(code) if rune_kit::mermaid::supported(code) => {}
            Block::Mermaid(code) => push(out, next, format!("{key}/source/#0"), code),
            Block::Diff(code) => {
                if code.is_empty() {
                    continue;
                }
                let mut base = 0;
                for (j, line) in code.split('\n').enumerate() {
                    out.push(Slot { path: format!("{key}/l{j}/#0"), block: *next, base, drawn: line.to_string() });
                    base += line.len() + 1;
                }
                *next += 1;
            }
            Block::Table(t) => {
                for (j, cell) in t.head.iter().enumerate() {
                    push(out, next, format!("{key}/th/c{j}/#0"), &cell.text);
                }
                for (r, cells) in t.rows.iter().enumerate() {
                    for (j, cell) in cells.iter().enumerate() {
                        push(out, next, format!("{key}/r{r}/c{j}/#0"), &cell.text);
                    }
                }
            }
            Block::List { items, .. } => {
                for (j, item) in items.iter().enumerate() {
                    walk(item, &format!("{key}/i{j}/#1/"), next, out);
                }
            }
            Block::Quote(inner) => walk(inner, &format!("{key}/#1/"), next, out),
            Block::Rule => {}
        }
    }
}

/// Whether `c` is drawn but not part of the visible text: inline code's padding (narrow no-break
/// spaces) and the bidi isolates Rune writes around code and URLs (`El::isolate`).
fn is_mark(c: char) -> bool {
    matches!(c, '\u{202f}' | '\u{2066}'..='\u{2069}')
}

/// A drawn text as its visible text: no padding, no isolates.
pub fn visible(drawn: &str) -> String {
    drawn.chars().filter(|c| !is_mark(*c)).collect()
}

/// Byte `at` of a drawn text, as an offset into its visible text.
fn visible_offset(drawn: &str, at: usize) -> usize {
    drawn.char_indices().take_while(|(i, _)| *i < at).filter(|(_, c)| !is_mark(*c)).map(|(_, c)| c.len_utf8()).sum()
}

/// A selection piece: the path of a drawn text under the document, and its selected bytes.
#[derive(Clone, Debug, PartialEq)]
pub struct Piece {
    pub path: String,
    pub range: Range<usize>,
    /// The selected part as copying takes it.
    pub text: String,
}

/// The pieces of a selection inside the document keyed [`DOC_KEY`], paths relative to it.
pub fn pieces(sel: &TextSelection) -> Vec<Piece> {
    let marker = format!("{DOC_KEY}/");
    sel.texts()
        .iter()
        .filter(|t| t.is_selected())
        .filter_map(|t| {
            let at = t.path().find(&marker)?;
            // Under the document's column, the Markdown's own column (`#0`) holds the blocks.
            let rel = &t.path()[at + marker.len()..];
            let rel = rel.split_once('/').filter(|(root, _)| root.starts_with('#')).map_or(rel, |(_, r)| r);
            Some(Piece { path: rel.to_string(), range: t.range(), text: t.text().to_string() })
        })
        .collect()
}

/// The source bytes a selection covers, from its first piece's first byte to its last piece's
/// last; None when nothing in the document is selected. A piece whose path names no text of the
/// parse (a rune-kit that draws differently) is looked up by its text instead.
pub fn source_range(src: &str, pieces: &[Piece]) -> Option<Range<usize>> {
    let rendered = Rendered::new(src);
    let texts: Vec<&str> = rendered.texts().collect();
    let all = slots(src);
    // Where a piece is in its block's visible text: its selected text, at the place nearest to
    // where its offset says (the drawn text has isolates the parse has not, so offsets drift).
    let map = |p: &Piece| -> Option<Vec<Range<usize>>> {
        let want = visible(&p.text);
        if want.trim().is_empty() {
            return None;
        }
        if let Some(slot) = all.iter().find(|s| s.path == p.path) {
            let block = texts.get(slot.block).copied().unwrap_or("");
            let end = (slot.base + visible(&slot.drawn).len()).min(block.len());
            let est = slot.base + visible_offset(&slot.drawn, p.range.start);
            let found = block
                .get(slot.base..end)
                .into_iter()
                .flat_map(|t| t.match_indices(want.as_str()).map(|(i, _)| slot.base + i))
                .min_by_key(|at| at.abs_diff(est));
            if let Some(at) = found {
                let ranges = rendered.source_ranges(src, slot.block, at..at + want.len());
                if !ranges.is_empty() {
                    return Some(ranges);
                }
            }
        }
        rendered.find(src, want.trim(), Case::Sensitive).into_iter().next()
    };
    let first = pieces.iter().find_map(&map)?;
    let last = pieces.iter().rev().find_map(&map)?;
    let (start, end) = (first.first()?.start, last.last()?.end);
    (start < end).then(|| balanced(src, start..end))
}

/// `range` grown over the emphasis and code marks it leaves open (`*submit* click` rather
/// than `submit* click`), so the quote reads as markdown.
fn balanced(src: &str, mut range: Range<usize>) -> Range<usize> {
    for mark in ['`', '*', '~'] {
        for _ in 0..4 {
            if src[range.clone()].matches(mark).count() % 2 == 0 {
                break;
            }
            if src[range.end..].starts_with(mark) {
                range.end += 1;
            } else if src[..range.start].ends_with(mark) {
                range.start -= 1;
            } else {
                break;
            }
        }
    }
    range
}

/// The anchor of source bytes `range` of `src`: the quote, its context, line and headings, and
/// `shown`, the passage as drawn.
pub fn anchor_at(src: &str, range: Range<usize>, shown: &str) -> ArtifactCommentAnchor {
    let before = &src[..range.start];
    let after = &src[range.end..];
    let prefix_at = before.char_indices().rev().nth(CONTEXT_CHARS - 1).map_or(0, |(i, _)| i);
    let suffix_to = after.char_indices().nth(CONTEXT_CHARS).map_or(after.len(), |(i, _)| i);
    ArtifactCommentAnchor {
        quote: src[range.clone()].to_string(),
        prefix: before[prefix_at..].to_string(),
        suffix: after[..suffix_to].to_string(),
        start: range.start,
        line: before.matches('\n').count() as u32 + 1,
        headings: headings_at(src, range.start),
        text: shown.chars().take(MAX_QUOTE_CHARS).collect(),
    }
}

/// The selection's anchor in `src`, or None when it covers nothing of the document.
pub fn selection_anchor(src: &str, sel: &TextSelection) -> Option<ArtifactCommentAnchor> {
    let pieces = pieces(sel);
    let range = source_range(src, &pieces)?;
    let shown = pieces.iter().map(|p| p.text.as_str()).collect::<Vec<_>>().join(" ");
    Some(anchor_at(src, range, shown.trim()))
}

/// The ATX headings byte `at` of `src` is under, outermost first (none inside code fences).
pub fn headings_at(src: &str, at: usize) -> Vec<String> {
    let mut stack: Vec<(usize, String)> = Vec::new();
    let mut fence: Option<&str> = None;
    let mut pos = 0;
    for line in src.split_inclusive('\n') {
        if pos > at {
            break;
        }
        pos += line.len();
        let t = line.trim();
        if let Some(f) = fence {
            if t.starts_with(f) {
                fence = None;
            }
            continue;
        }
        if t.starts_with("```") || t.starts_with("~~~") {
            fence = Some(&t[..3]);
            continue;
        }
        let level = t.chars().take_while(|c| *c == '#').count();
        if (1..=6).contains(&level) && t[level..].starts_with([' ', '\t']) {
            let title = ui::plain(t[level..].trim().trim_end_matches('#').trim());
            stack.retain(|(l, _)| *l < level);
            stack.push((level, title.trim().to_string()));
        }
    }
    stack.into_iter().map(|(_, t)| t).collect()
}

fn common_prefix(a: &str, b: &str) -> usize {
    a.chars().zip(b.chars()).take_while(|(x, y)| x == y).count()
}

fn common_suffix(a: &str, b: &str) -> usize {
    a.chars().rev().zip(b.chars().rev()).take_while(|(x, y)| x == y).count()
}

/// Where `a`'s passage is in `src`: of the places its quote is, the one whose context matches
/// best, then the one nearest its old offset; None when the quote is not there.
pub fn resolve(a: &ArtifactCommentAnchor, src: &str) -> Option<Range<usize>> {
    if a.quote.is_empty() {
        return None;
    }
    let len = a.quote.len();
    src.match_indices(a.quote.as_str())
        .map(|(at, _)| {
            let context = common_suffix(&src[..at], &a.prefix) + common_prefix(&src[at + len..], &a.suffix);
            (at, context)
        })
        .max_by(|(x, cx), (y, cy)| cx.cmp(cy).then_with(|| y.abs_diff(a.start).cmp(&x.abs_diff(a.start))))
        .map(|(at, _)| at..at + len)
}

// ---------------------------------------------------------------- state

/// The comments of the artifact in the panel, and what the user is doing with them.
#[derive(Clone, Default)]
pub struct Notes {
    /// Every comment on the artifact (all versions), oldest first.
    pub comments: Vec<ArtifactComment>,
    pub loaded: bool,
    /// The text selected in the document, as an anchor in the shown version.
    pub selection: Option<ArtifactCommentAnchor>,
    pub composer: Option<Composer>,
    pub sending: bool,
    pub error: Option<String>,
    /// What the last send did ("Sent 2 comments to …").
    pub sent_note: Option<String>,
    /// The comment last pressed in the list: its passage draws as the current highlight.
    pub current: Option<String>,
}

/// A comment being written or edited.
#[derive(Clone, Default)]
pub struct Composer {
    /// The draft being edited; None for a new comment.
    pub editing: Option<String>,
    pub version: u32,
    /// None: a note on the whole document.
    pub anchor: Option<ArtifactCommentAnchor>,
    pub field: TextEdit,
}

impl Notes {
    pub fn drafts(&self) -> impl Iterator<Item = &ArtifactComment> {
        self.comments.iter().filter(|c| c.sent_at.is_none())
    }
    fn upsert(&mut self, c: ArtifactComment) {
        match self.comments.iter_mut().find(|x| x.id == c.id) {
            Some(x) => *x = c,
            None => self.comments.push(c),
        }
    }
}

fn new_id() -> String {
    static N: AtomicU32 = AtomicU32::new(0);
    format!("c{:x}{:x}", crate::activity::now_ms(), N.fetch_add(1, Ordering::Relaxed))
}

/// The artifact a panel shows, when it takes comments: a markdown version that has loaded.
fn commentable(p: &Panel) -> Option<(&str, &str, u32, &str)> {
    let g = p.got.as_ref()?;
    let t = p.text.as_deref()?;
    (p.kind == "markdown").then_some((g.artifact.captain_id.as_str(), g.artifact.id.as_str(), g.version.version, t))
}

/// "Sent 2 comments to …", with where they went and whether they wait.
pub fn sent_note(s: &App, r: &ArtifactSendCommentsResult) -> String {
    let n = r.sent.len();
    let what = if n == 1 { "1 comment".to_string() } else { format!("{n} comments") };
    let name = s.thread_name(&r.to.captain_id, &r.to.thread_id);
    let mut note = match &r.to.fallback_from {
        Some(from) => {
            format!("Sent {what} to the captain ({name}): {}, which published it, is archived or gone.", s.thread_name(&r.to.captain_id, from))
        }
        None => format!("Sent {what} to {name}."),
    };
    if r.delivery == "queued" || r.delivery == "waiting" {
        note.push_str(" It is busy; they wait in its queue.");
    }
    note
}

impl App {
    fn notes_of(&mut self, captain_id: &str, id: &str) -> Option<&mut Notes> {
        let p = self.artifacts.panel.as_mut()?;
        let g = p.got.as_ref()?;
        (g.artifact.captain_id == captain_id && g.artifact.id == id).then_some(&mut p.notes)
    }

    /// The artifact's comments (`artifact.comments`), once its version is in the panel.
    pub fn load_comments(&mut self) {
        let Some((captain_id, id, ..)) = self.artifacts.panel.as_ref().and_then(commentable) else { return };
        let (captain_id, id) = (captain_id.to_string(), id.to_string());
        self.call_public("artifact.comments", json!({ "captainId": captain_id, "id": id }), move |s, _, reply| {
            let Some(notes) = s.notes_of(&captain_id, &id) else { return };
            match reply {
                Ok(v) => {
                    notes.comments = serde_json::from_value::<ArtifactCommentsResult>(v).unwrap_or_default().comments;
                    notes.loaded = true;
                }
                // An older helmd has no comments: the panel works without them.
                Err(e) => notes.error = (e.code != crate::client::codes::METHOD_NOT_FOUND).then_some(e.message),
            }
        });
    }

    /// The document's selection changed: keep it as an anchor for "Comment".
    pub fn on_doc_selection(&mut self, change: &SelectionChange) {
        let Some(p) = self.artifacts.panel.as_mut() else { return };
        let anchor = commentable(p).zip(change.selection()).and_then(|((.., src), sel)| selection_anchor(src, sel));
        p.notes.selection = anchor;
    }

    /// "Comment" (⌘⌥M): a comment on the selected passage, or on the whole document when
    /// nothing is selected.
    pub fn comment_start(&mut self, tx: &mut Tx) {
        let Some(p) = self.artifacts.panel.as_mut() else { return };
        let Some((.., version, src)) = commentable(p) else { return };
        let fresh = tx.text_selection().and_then(|sel| selection_anchor(src, sel));
        let picked = fresh.or_else(|| p.notes.selection.clone());
        p.notes.selection = None;
        if picked.is_none() && p.notes.composer.as_ref().is_some_and(|c| !c.field.text.trim().is_empty()) {
            return;
        }
        if picked.as_ref().is_some_and(|a| a.quote.chars().count() > MAX_QUOTE_CHARS) {
            p.notes.error = Some(format!("Select a shorter passage: at most {MAX_QUOTE_CHARS} characters."));
            return;
        }
        let mut field = TextEdit::default();
        field.focused = true;
        p.notes.composer = Some(Composer { editing: None, version, anchor: picked, field });
        p.notes.error = None;
        p.notes.sent_note = None;
        tx.clear_text_selection();
    }

    /// Edit a draft's text.
    pub fn comment_edit(&mut self, id: &str) {
        let Some(p) = self.artifacts.panel.as_mut() else { return };
        let Some(c) = p.notes.comments.iter().find(|c| c.id == id && c.sent_at.is_none()) else { return };
        let mut field = TextEdit::new(c.text.clone());
        field.focused = true;
        p.notes.composer = Some(Composer { editing: Some(c.id.clone()), version: c.version, anchor: c.anchor.clone(), field });
        p.notes.current = Some(c.id.clone());
        p.notes.error = None;
    }

    pub fn comment_cancel(&mut self) {
        if let Some(p) = self.artifacts.panel.as_mut() {
            p.notes.composer = None;
        }
    }

    /// Add the composer's comment, or save the draft it edits (`artifact.saveComment`). The
    /// list shows it at once; a refusal takes it back and reopens the composer with the error.
    pub fn comment_submit(&mut self) {
        let Some(p) = self.artifacts.panel.as_mut() else { return };
        let Some((captain_id, artifact_id, ..)) = commentable(p) else { return };
        let (captain_id, artifact_id) = (captain_id.to_string(), artifact_id.to_string());
        let Some(c) = p.notes.composer.as_ref() else { return };
        let text = c.field.text.trim().to_string();
        if text.is_empty() {
            return;
        }
        let c = p.notes.composer.take().unwrap_or_default();
        let now = crate::activity::format_iso_ms(crate::activity::now_ms());
        let old = c.editing.as_ref().and_then(|id| p.notes.comments.iter().find(|x| &x.id == id).cloned());
        let comment = match &old {
            Some(o) => ArtifactComment { text: text.clone(), updated_at: now, ..o.clone() },
            None => ArtifactComment {
                id: new_id(),
                version: c.version,
                anchor: c.anchor.clone(),
                text: text.clone(),
                created_at: now.clone(),
                updated_at: now,
                ..Default::default()
            },
        };
        p.notes.current = Some(comment.id.clone());
        p.notes.upsert(comment.clone());
        let mut wire = json!({ "id": comment.id, "version": comment.version, "text": text });
        if let Some(a) = &comment.anchor {
            wire["anchor"] = serde_json::to_value(a).unwrap_or_default();
        }
        let params = json!({ "captainId": captain_id, "id": artifact_id, "comment": wire });
        self.call_public("artifact.saveComment", params, move |s, _, reply| {
            let Some(notes) = s.notes_of(&captain_id, &artifact_id) else { return };
            match reply {
                Ok(v) => notes.upsert(serde_json::from_value::<ArtifactSaveCommentResult>(v).unwrap_or_default().comment),
                Err(e) => {
                    match old {
                        Some(o) => notes.upsert(o),
                        None => notes.comments.retain(|x| x.id != comment.id),
                    }
                    if notes.composer.is_none() {
                        notes.composer = Some(Composer { field: TextEdit::new(text), ..c });
                    }
                    notes.error = Some(e.message);
                }
            }
        });
    }

    /// Delete a draft (`artifact.deleteComment`).
    pub fn comment_delete(&mut self, id: &str) {
        let Some(p) = self.artifacts.panel.as_mut() else { return };
        let Some((captain_id, artifact_id, ..)) = commentable(p) else { return };
        let (captain_id, artifact_id) = (captain_id.to_string(), artifact_id.to_string());
        if !p.notes.comments.iter().any(|c| c.id == id && c.sent_at.is_none()) {
            return;
        }
        p.notes.comments.retain(|c| c.id != id);
        if p.notes.composer.as_ref().and_then(|c| c.editing.as_deref()) == Some(id) {
            p.notes.composer = None;
        }
        let params = json!({ "captainId": captain_id, "id": artifact_id, "commentId": id });
        self.call_public("artifact.deleteComment", params, move |s, _, reply| {
            if let Err(e) = reply {
                if let Some(notes) = s.notes_of(&captain_id, &artifact_id) {
                    notes.error = Some(e.message);
                }
                s.load_comments();
            }
        });
    }

    /// "Send N comments" (`artifact.sendComments`): every draft, as one message.
    pub fn comments_send(&mut self) {
        let Some(p) = self.artifacts.panel.as_mut() else { return };
        let Some((captain_id, artifact_id, ..)) = commentable(p) else { return };
        let (captain_id, artifact_id) = (captain_id.to_string(), artifact_id.to_string());
        if p.notes.sending || p.notes.drafts().next().is_none() {
            return;
        }
        let ids: Vec<String> = p.notes.drafts().map(|c| c.id.clone()).collect();
        p.notes.sending = true;
        p.notes.error = None;
        let params = json!({ "captainId": captain_id, "id": artifact_id, "commentIds": ids });
        self.call_public("artifact.sendComments", params, move |s, _, reply| match reply {
            Ok(v) => s.on_comments_sent(&captain_id, &artifact_id, serde_json::from_value(v).unwrap_or_default()),
            Err(e) => {
                if let Some(notes) = s.notes_of(&captain_id, &artifact_id) {
                    notes.sending = false;
                    notes.error = Some(e.message);
                }
            }
        });
    }

    /// helmd sent them: they show as sent, with where they went.
    pub fn on_comments_sent(&mut self, captain_id: &str, artifact_id: &str, r: ArtifactSendCommentsResult) {
        let note = sent_note(self, &r);
        let Some(notes) = self.notes_of(captain_id, artifact_id) else { return };
        notes.sending = false;
        for c in r.sent {
            notes.upsert(c);
        }
        notes.sent_note = Some(note);
    }

    /// A comment pressed in the list: its passage becomes the current highlight, scrolled to.
    pub fn comment_show(&mut self, id: &str, tx: &mut Tx) {
        if let Some(p) = self.artifacts.panel.as_mut() {
            p.notes.current = Some(id.to_string());
            tx.scroll_into_view(highlight_key(id));
        }
    }
}

// ---------------------------------------------------------------- view

pub fn highlight_key(id: &str) -> String {
    format!("comment-hl-{id}")
}

/// Where comment `c`'s passage is in `src`, the text of version `shown`: at its offset on its
/// own version, else wherever [`resolve`] finds it.
fn located(c: &ArtifactComment, shown: u32, src: &str) -> Option<Range<usize>> {
    let a = c.anchor.as_ref()?;
    if c.version == shown && src.get(a.start..a.start + a.quote.len()) == Some(a.quote.as_str()) {
        return Some(a.start..a.start + a.quote.len());
    }
    resolve(a, src)
}

/// The highlights the panel's document draws: every draft's passage, sent comments' on their
/// own version, and the passage being commented on as the current one.
pub fn highlights(k: &Kit, p: &Panel) -> Vec<(Range<usize>, Highlight)> {
    let Some((.., shown, src)) = commentable(p) else { return Vec::new() };
    let n = &p.notes;
    let composing = n.composer.as_ref();
    let mut out = Vec::new();
    for c in &n.comments {
        let sent = c.sent_at.is_some();
        if sent && c.version != shown {
            continue;
        }
        let Some(r) = located(c, shown, src) else { continue };
        let current = n.current.as_deref() == Some(c.id.as_str()) || composing.and_then(|x| x.editing.as_deref()) == Some(c.id.as_str());
        let h = if current {
            Highlight::current()
        } else if sent {
            Highlight::new().bg(k.c.surface_raised_hover)
        } else {
            Highlight::new()
        };
        out.push((r, h.key(highlight_key(&c.id))));
    }
    if let Some(a) = composing.filter(|c| c.editing.is_none()).and_then(|c| c.anchor.as_ref()) {
        out.push((a.start..a.start + a.quote.len(), Highlight::current().key("comment-hl-new")));
    }
    out
}

fn small(label: &str, variant: ButtonVariant) -> Button {
    Button::new(label.to_string()).variant(variant).control_size(ControlSize::Small)
}

fn quoted(t: &str) -> String {
    let one: String = t.split_whitespace().collect::<Vec<_>>().join(" ");
    format!("“{one}”")
}

/// Where a comment is: its version, headings and line.
fn place(c: &ArtifactComment, shown: u32, found: bool) -> String {
    let mut parts = vec![format!("on v{}", c.version)];
    if let Some(a) = &c.anchor {
        if !a.headings.is_empty() {
            parts.push(a.headings.join(" › "));
        }
        parts.push(format!("line {}", a.line));
        if !found && c.version != shown {
            parts.push(format!("not found in v{shown}"));
        }
    } else {
        parts.push("whole document".into());
    }
    parts.join(" · ")
}

/// The bar between the panel's actions and the document: "Comment" for the selection or a
/// note on the document, the composer, and "Send N comments".
pub fn bar(s: &App, k: &Kit, p: &Panel) -> Option<El> {
    let (..) = commentable(p)?;
    let n = &p.notes;
    let mut c = col().key("comment-bar").w_full().gap(6.0).px(12.0).pb(8.0);
    if let Some(composer) = &n.composer {
        let what = match &composer.anchor {
            Some(a) => quoted(if a.text.is_empty() { &a.quote } else { &a.text }),
            None => "On the whole document".into(),
        };
        let editing = composer.editing.is_some();
        let has_text = !composer.field.text.trim().is_empty();
        let field = TextArea::new(&composer.field)
            .label("Comment")
            .placeholder("Your comment (⌘↩ to add)")
            .width(None)
            .auto_grow(2, 8)
            .on_edit(|s: &mut App| {
                &mut s.artifacts.panel.as_mut().expect("panel open while commenting").notes.composer.as_mut().expect("composer open").field
            })
            .on_submit(|s: &mut App, _: &mut Tx| s.comment_submit())
            .on_key(|s: &mut App, ev, _| {
                if ev.key == rune::Key::Escape {
                    s.comment_cancel();
                    return true;
                }
                false
            })
            .build(k)
            .key(INPUT_KEY);
        let buttons = row()
            .w_full()
            .gap(6.0)
            .center_y()
            .child(el_grow())
            .child(small("Cancel", ButtonVariant::Ghost).on_press(|s: &mut App| s.comment_cancel()).build(k).key("comment-cancel"))
            .child(
                small(if editing { "Save" } else { "Add comment" }, ButtonVariant::Submit)
                    .disabled(!has_text)
                    .shortcut("cmd+enter")
                    .on_press(|s: &mut App| s.comment_submit())
                    .build(k)
                    .key("comment-add"),
            );
        c = c.child(ui::line(text(what).key("comment-quote").font(k.ty.small).color(k.c.text_muted))).child(field).child(buttons);
    } else {
        let mut r = row().key("comment-actions").w_full().gap(6.0).center_y();
        if let Some(a) = &n.selection {
            r = r
                .child(
                    small("Comment", ButtonVariant::Outline)
                        .shortcut("cmd+alt+m")
                        .help("Comment on the selected passage")
                        .on_press_tx(|s: &mut App, tx: &mut Tx| s.comment_start(tx))
                        .build(k)
                        .key("comment-start")
                        .keeps_text_selection(),
                )
                .child(ui::line(text(quoted(&a.text)).key("comment-selection").font(k.ty.small).color(k.c.text_faint)).grow(1.0));
        } else {
            r = r
                .child(
                    small("Note on document", ButtonVariant::Ghost)
                        .help("A comment on the whole document; select text to comment on a passage")
                        .on_press_tx(|s: &mut App, tx: &mut Tx| s.comment_start(tx))
                        .build(k)
                        .key("comment-note"),
                )
                .child(el_grow());
        }
        let drafts = n.drafts().count();
        if drafts > 0 {
            let label = if n.sending {
                "Sending…".to_string()
            } else if drafts == 1 {
                "Send 1 comment".to_string()
            } else {
                format!("Send {drafts} comments")
            };
            r = r.child(
                small(&label, ButtonVariant::Submit)
                    .disabled(n.sending || !s.connected())
                    .help("Send the comments to the thread that published this, as one message")
                    .on_press(|s: &mut App| s.comments_send())
                    .build(k)
                    .key("comments-send"),
            );
        }
        c = c.child(r);
    }
    if let Some(e) = &n.error {
        c = c.child(ui::para(text(e.clone()).key("comment-error").font(k.ty.small).color(k.c.danger.icon)));
    }
    if let Some(note) = &n.sent_note {
        c = c.child(ui::para(text(note.clone()).key("comment-sent").font(k.ty.small).color(k.c.text_muted)));
    }
    Some(c)
}

fn el_grow() -> El {
    rune::el().grow(1.0)
}

/// The comments under the document: drafts first, then sent ones greyed with when they went.
pub fn list(s: &App, k: &Kit, p: &Panel) -> Option<El> {
    let (.., shown, src) = commentable(p)?;
    let n = &p.notes;
    if n.comments.is_empty() {
        return None;
    }
    let _ = s;
    let drafts = n.drafts().count();
    let title = match (drafts, n.comments.len() - drafts) {
        (d, 0) => format!("Comments · {d} not sent"),
        (0, sent) => format!("Comments · {sent} sent"),
        (d, sent) => format!("Comments · {d} not sent, {sent} sent"),
    };
    let mut c = col().key("comments").w_full().gap(8.0).pt(8.0).child(text(title).font(k.ty.small).color(k.c.text_faint));
    let offset = crate::feed::local_offset();
    let ordered = n.comments.iter().filter(|c| c.sent_at.is_none()).chain(n.comments.iter().filter(|c| c.sent_at.is_some()).rev());
    for cm in ordered {
        let sent = cm.sent_at.is_some();
        let found = located(cm, shown, src).is_some();
        let current = n.current.as_deref() == Some(cm.id.as_str());
        let (fg, muted) = if sent { (k.c.text_faint, k.c.text_faint) } else { (k.c.text_base, k.c.text_muted) };
        let key = format!("comment-{}", cm.id);
        let mut card = col()
            .key(key.clone())
            .w_full()
            .gap(4.0)
            .px(10.0)
            .py(8.0)
            .radius(8.0)
            .fill(if current && !sent { k.c.surface_raised_hover } else { k.c.surface_weak })
            .border(1.0, k.c.border_weak);
        if found {
            let id = cm.id.clone();
            card = card.hover_fill(k.c.surface_raised_hover).on_press_tx(move |s: &mut App, tx: &mut Tx| s.comment_show(&id, tx));
        }
        if let Some(a) = &cm.anchor {
            let shown_text = if a.text.is_empty() { &a.quote } else { &a.text };
            card = card.child(
                row()
                    .w_full()
                    .gap(6.0)
                    .child(rune::el().w(2.0).h(16.0).radius(1.0).fill(if sent { k.c.border_weak } else { k.c.warning.icon }))
                    .child(ui::line(text(quoted(shown_text)).font(k.ty.small).color(muted)).grow(1.0)),
            );
        }
        card = card.child(ui::para(text(cm.text.clone()).font(k.ty.ui).color(fg)));
        let mut meta =
            row().w_full().gap(6.0).center_y().child(ui::line(text(place(cm, shown, found)).font(k.ty.small).color(k.c.text_faint)).grow(1.0));
        if let Some(at) = &cm.sent_at {
            let when = format!("sent {} {}", crate::recent::short_day(at), crate::feed::clock(at, offset));
            meta = meta.child(text(when.trim_end().to_string()).key(format!("{key}-sent")).font(k.ty.small).color(k.c.text_faint));
        } else {
            let (edit, delete) = (cm.id.clone(), cm.id.clone());
            meta = meta
                .child(
                    small("Edit", ButtonVariant::GhostMuted).on_press(move |s: &mut App| s.comment_edit(&edit)).build(k).key(format!("{key}-edit")),
                )
                .child(
                    small("Delete", ButtonVariant::GhostMuted)
                        .on_press(move |s: &mut App| s.comment_delete(&delete))
                        .build(k)
                        .key(format!("{key}-delete")),
                );
        }
        c = c.child(card.child(meta));
    }
    Some(c)
}

#[cfg(test)]
mod tests;
