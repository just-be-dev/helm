//! Highlights and comments on a markdown artifact (docs/DESIGN.md "Artifacts", Comments).
//!
//! The user selects text in the rendered document (Rune's selectable text), presses "Comment"
//! (or ⌘⌥M), types and adds the comment; the passage gets a highlight. "Comment on document" makes
//! a comment on the whole document. Drafts can be edited and deleted until "Send N comments"
//! delivers them, as one user message, to the crew thread that published the artifact (helmd falls
//! back to its agent when that thread is archived or gone); then they show greyed, with the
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
//!
//! A video artifact takes the same comments, drafts and Send, pointed at a time instead of a
//! passage (`video.rs` draws the player and opens the composer with [`Composer::video`]).

use std::ops::Range;
use std::sync::atomic::{AtomicU32, Ordering};

use rune::{Align, Cx, El, Icon, SelectionChange, Side, TextEdit, TextSelection, Tx, col, row, text};
use rune_kit::markdown::{Block, Case, Highlight, Rendered, parse_cached};
use rune_kit::{Button, ButtonVariant, ControlSize, IconButton, IconButtonVariant, Kit, SegmentedControl, TextArea};
use serde_json::json;

use crate::artifacts::Panel;
use crate::protocol::{
    ARTIFACT_REPLY_USER, ArtifactComment, ArtifactCommentAnchor, ArtifactCommentReply, ArtifactCommentsResult, ArtifactFollowUpResult,
    ArtifactImageMark, ArtifactReplyProposal, ArtifactResolveProposalResult, ArtifactSaveCommentResult, ArtifactSendCommentsResult,
    ArtifactVideoMark, HelmEvent,
};
use crate::state::App;
use crate::ui;

/// The key of the panel's rendered document; selection paths are read relative to it.
pub const DOC_KEY: &str = "artifact-md";
/// The comment composer's text field.
pub const INPUT_KEY: &str = "comment-input";
/// The field of a proposed change being edited before it is accepted, and its note.
pub const PROPOSAL_INPUT_KEY: &str = "comment-proposal-input";
pub const PROPOSAL_NOTE_KEY: &str = "comment-proposal-note";
/// The follow-up field under a question.
pub const FOLLOW_INPUT_KEY: &str = "comment-follow-input";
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
#[cfg(test)]
pub fn source_range(src: &str, pieces: &[Piece]) -> Option<Range<usize>> {
    source_range_in(src, &[], pieces)
}

/// [`source_range`] in a document drawn in parts (`decide.rs`): a piece whose path starts with
/// a segment key (`s3/…`) is mapped in that segment's text, then moved to the whole source.
pub fn source_range_in(src: &str, segs: &[crate::decide::Segment], pieces: &[Piece]) -> Option<Range<usize>> {
    let map = |p: &Piece| -> Option<Vec<Range<usize>>> {
        if segs.is_empty() {
            return piece_ranges(src, p);
        }
        // Text of a card between the parts (an answer) is not the document's.
        let (i, under) = crate::decide::split_segment(&p.path)?;
        let r = segs.get(i).filter(|s| s.is_text())?.range.clone();
        let local = Piece { path: under.to_string(), ..p.clone() };
        Some(piece_ranges(src.get(r.clone())?, &local)?.into_iter().map(|x| x.start + r.start..x.end + r.start).collect())
    };
    let first = pieces.iter().find_map(map)?;
    let last = pieces.iter().rev().find_map(map)?;
    let (start, end) = (first.first()?.start, last.last()?.end);
    (start < end).then(|| balanced(src, start..end))
}

/// Where piece `p` is in `src`, as source ranges; None when it covers nothing.
fn piece_ranges(src: &str, p: &Piece) -> Option<Vec<Range<usize>>> {
    let rendered = Rendered::new(src);
    let texts: Vec<&str> = rendered.texts().collect();
    let all = slots(src);
    // Where a piece is in its block's visible text: its selected text, at the place nearest to
    // where its offset says (the drawn text has isolates the parse has not, so offsets drift).
    {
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
    }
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
        text: Some(shown.chars().take(MAX_QUOTE_CHARS).collect()),
    }
}

/// The selection's anchor in `src`, or None when it covers nothing of the document.
pub fn selection_anchor(src: &str, segs: &[crate::decide::Segment], sel: &TextSelection) -> Option<ArtifactCommentAnchor> {
    let pieces = pieces(sel);
    let range = source_range_in(src, segs, &pieces)?;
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
    /// Where the new node comment's light was laid out, so the view that floats its popover over it
    /// runs again when the light first appears or moves (`diagram_zoom.rs`).
    pub pin_at: Option<[f32; 4]>,
    pub error: Option<String>,
    /// What the last send did ("Sent 2 comments to …"), for a few seconds (`notice.rs`).
    pub sent_note: Option<crate::notice::Notice>,
    /// The comment last pressed (its card or its passage): its passage draws as the current
    /// highlight and its card stands out.
    pub current: Option<String>,
    /// A press is still making the document's selection: the floating "Comment" waits.
    pub selecting: bool,
    /// The sent comments' group is open.
    pub show_earlier: bool,
    /// Where the pointer last was over the document, in its own points: a press there on a
    /// highlighted passage opens that passage's comment. Not drawn.
    pub pointer: Option<[f32; 2]>,
    /// Questions being sent on their own (`artifact.sendComments` with one id), by id.
    pub asking: Vec<String>,
    /// The follow-up being written under a question.
    pub follow_up: Option<FollowUp>,
    /// Questions with an answer the user has not looked at yet (their card not pressed since).
    pub unread: Vec<String>,
    /// The proposed change being edited before it is accepted.
    pub proposal_edit: Option<ProposalEdit>,
    /// Questions whose long answer is open in the document (`annotate/answer.rs`), by id.
    pub open: Vec<String>,
    /// Proposed changes being accepted or dismissed (`artifact.resolveProposal`), as
    /// `(question id, reply id)`.
    pub resolving: Vec<(String, String)>,
}

/// A proposed change the user edits before accepting it: its text, prefilled, and a note.
#[derive(Clone, Default)]
pub struct ProposalEdit {
    /// The question's comment id.
    pub comment_id: String,
    pub reply_id: String,
    pub field: TextEdit,
    pub note: TextEdit,
}

/// The user's follow-up on a sent question, written in its card.
#[derive(Clone, Default)]
pub struct FollowUp {
    /// The question's comment id.
    pub id: String,
    pub field: TextEdit,
    pub sending: bool,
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
    /// A comment on a diagram node: the key path of the node's hover area. The popover is
    /// anchored to the light drawn over that node (`NEW_HL_KEY`; `node.rs`).
    pub pin: Option<String>,
    /// Ask (a question, answered inline) or Comment (a change, sent with the drafts), as the
    /// user picked it; None until they do, and then a text ending in "?" asks.
    pub ask: Option<bool>,
    /// A video comment: where it points (a point, region or range at a time; `snapshot` unset).
    pub video: Option<ArtifactVideoMark>,
    /// A comment on an image: the point or region, in image pixels (`picture.rs`; `crop` unset,
    /// it is made when the comment is added).
    pub image: Option<ArtifactImageMark>,
    /// The pin's number on the image (1-based), for the card's chip.
    pub number: usize,
    /// The new video comment's frame as a PNG, decoded from the mp4 (`video.rs`).
    pub snapshot: Snapshot,
    /// Add was pressed before the snapshot decoded: it goes once the snapshot is in.
    pub submit_waiting: bool,
    /// Written on a `::decision` card: the block's id. The card holds the field (`decide.rs`).
    pub decision: Option<String>,
}

/// A video comment's snapshot of its frame.
#[derive(Clone, Default, Debug, PartialEq)]
pub enum Snapshot {
    /// None asked for (not a video comment, or an edited one: it keeps the stored one).
    #[default]
    None,
    Pending,
    Ready(std::sync::Arc<[u8]>),
    /// The frame could not be decoded; the comment goes without one.
    Failed(String),
}

impl Composer {
    /// Whether the composer asks a question rather than leaves a comment.
    pub fn asks(&self) -> bool {
        self.ask.unwrap_or_else(|| self.field.text.trim_end().ends_with('?'))
    }
}

/// Whether a question waits for an answer: nothing answered it yet, or the user followed up last.
pub fn waiting(c: &ArtifactComment) -> bool {
    c.is_question() && c.sent_at.is_some() && c.replies.last().is_none_or(ArtifactCommentReply::by_user)
}

/// The proposed change of reply `reply_id` on question `comment_id`.
fn proposal_of<'a>(n: &'a Notes, comment_id: &str, reply_id: &str) -> Option<&'a ArtifactReplyProposal> {
    n.comments.iter().find(|c| c.id == comment_id)?.replies.iter().find(|r| r.id == reply_id)?.proposal.as_ref()
}

impl Notes {
    /// What stays when the panel goes to another version of the same artifact: its comments (until
    /// they are read again), the answers open in the document and what is being written. A
    /// follow-up whose card goes under "Earlier" opens that, so its field stays in sight.
    pub(crate) fn carried(&self) -> Notes {
        let answering = self.follow_up.iter().map(|f| &f.id).chain(self.proposal_edit.iter().map(|e| &e.comment_id));
        let hidden = answering.into_iter().any(|id| !self.open.contains(id));
        Notes {
            comments: self.comments.clone(),
            open: self.open.clone(),
            follow_up: self.follow_up.clone(),
            proposal_edit: self.proposal_edit.clone(),
            // A mark on a picture, video or diagram is of the version it was made on.
            composer: self.composer.clone().filter(|c| c.image.is_none() && c.video.is_none() && c.pin.is_none()),
            unread: self.unread.clone(),
            show_earlier: self.show_earlier || hidden,
            ..Default::default()
        }
    }

    /// The new comment being written follows its passage into `src`, the text of version `shown`.
    /// One whose passage is gone stays a comment on the version it was started on.
    pub(crate) fn rebase(&mut self, shown: u32, src: &str) {
        let Some(c) = self.composer.as_mut().filter(|c| c.editing.is_none() && c.version != shown) else { return };
        if let Some(a) = c.anchor.as_mut() {
            let Some(at) = resolve(a, src) else { return };
            let said = a.text.clone().unwrap_or_else(|| a.quote.clone());
            *a = anchor_at(src, at, &said);
        }
        c.version = shown;
    }

    pub fn drafts(&self) -> impl Iterator<Item = &ArtifactComment> {
        self.comments.iter().filter(|c| c.sent_at.is_none())
    }
    pub(crate) fn upsert(&mut self, c: ArtifactComment) {
        match self.comments.iter_mut().find(|x| x.id == c.id) {
            Some(x) => *x = c,
            None => self.comments.push(c),
        }
    }
}

pub(crate) fn new_id() -> String {
    static N: AtomicU32 = AtomicU32::new(0);
    format!("c{:x}{:x}", crate::activity::now_ms(), N.fetch_add(1, Ordering::Relaxed))
}

/// The artifact a panel shows, when it takes comments: a markdown version that has loaded,
/// rendered (its source has no highlights to anchor to).
fn commentable(p: &Panel) -> Option<(&str, &str, u32, &str)> {
    let g = p.got.as_ref()?;
    let t = p.text.as_deref()?;
    (p.kind == "markdown" && !p.show_source).then_some((g.artifact.agent_id.as_str(), g.artifact.id.as_str(), g.version.version, t))
}

/// The artifact a panel shows when it takes comments: (agent, id, version). A rendered markdown
/// version, a video, an image and an html page, SVG or diagram (those take general comments
/// only); a plain file, a markdown source view or another kind takes none.
fn owned(p: &Panel) -> Option<(&str, &str, u32)> {
    if let Some((a, id, v, _)) = commentable(p) {
        return Some((a, id, v));
    }
    let g = p.got.as_ref()?;
    let takes = match p.kind.as_str() {
        "video" | "html" | "svg" | "mermaid" => true,
        "image" => crate::picture::takes(p),
        _ => false,
    };
    takes.then_some((g.artifact.agent_id.as_str(), g.artifact.id.as_str(), g.version.version))
}

/// What a general comment is about, by the artifact's kind: "the whole image".
fn whole_noun(kind: &str) -> &'static str {
    match kind {
        "markdown" => "document",
        "image" => "image",
        "video" => "video",
        "html" => "page",
        "svg" => "drawing",
        "mermaid" => "diagram",
        _ => "artifact",
    }
}

/// The parts the panel's document is drawn in (none when it is drawn whole).
fn doc_segments(p: &Panel) -> Vec<crate::decide::Segment> {
    crate::decide::panel_segments(p)
}

/// Whether the panel's document takes comments (and so draws the margin when wide).
pub fn takes_comments(p: &Panel) -> bool {
    commentable(p).is_some()
}

/// "Sent 2 comments to …", with where they went and whether they wait.
pub fn sent_note(s: &App, r: &ArtifactSendCommentsResult) -> String {
    let what = with_decisions(&r.sent, r.decisions.len());
    let name = s.thread_name(&r.to.agent_id, &r.to.thread_id);
    let mut note = match &r.to.fallback_from {
        Some(from) => {
            format!("Sent {what} to the agent ({name}): {}, which published it, is archived or gone.", s.thread_name(&r.to.agent_id, from))
        }
        None => format!("Sent {what} to {name}."),
    };
    if r.delivery == "queued" || r.delivery == "waiting" {
        note.push_str(" It is busy; they wait in its queue.");
    }
    note
}

/// "2 comments", "1 decision", "1 comment and 2 decisions".
fn with_decisions(comments: &[ArtifactComment], decisions: usize) -> String {
    let d = if decisions == 1 { "1 decision".to_string() } else { format!("{decisions} decisions") };
    match (comments.is_empty(), decisions) {
        (_, 0) => counted(comments.iter()),
        (true, _) => d,
        (false, _) => format!("{} and {d}", counted(comments.iter())),
    }
}

/// "2 comments", "1 question", "1 comment and 2 questions".
fn counted<'a>(cs: impl Iterator<Item = &'a ArtifactComment>) -> String {
    let (mut comments, mut questions) = (0, 0);
    for c in cs {
        if c.is_question() {
            questions += 1;
        } else {
            comments += 1;
        }
    }
    let one = |n: usize, what: &str| if n == 1 { format!("1 {what}") } else { format!("{n} {what}s") };
    match (comments, questions) {
        (_, 0) => one(comments, "comment"),
        (0, _) => one(questions, "question"),
        _ => format!("{} and {}", one(comments, "comment"), one(questions, "question")),
    }
}

impl App {
    pub(crate) fn notes_of(&mut self, agent_id: &str, id: &str) -> Option<&mut Notes> {
        let p = self.artifacts.panel.as_mut()?;
        let g = p.got.as_ref()?;
        (g.artifact.agent_id == agent_id && g.artifact.id == id).then_some(&mut p.notes)
    }

    /// The artifact's comments (`artifact.comments`), once its version is in the panel.
    pub fn load_comments(&mut self) {
        let Some((agent_id, id, _)) = self.artifacts.panel.as_ref().and_then(owned) else { return };
        let (agent_id, id) = (agent_id.to_string(), id.to_string());
        self.call_public("artifact.comments", json!({ "agentId": agent_id, "id": id }), move |s, _, reply| {
            let Some(notes) = s.notes_of(&agent_id, &id) else { return };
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
        let segs = doc_segments(p);
        let anchor = commentable(p).zip(change.selection()).and_then(|((.., src), sel)| selection_anchor(src, &segs, sel));
        p.notes.selection = anchor;
        p.notes.selecting = change.dragging();
    }

    /// "Comment on the whole …" in the comment bar: a general comment, on the artifact as a
    /// whole (no passage, pin or time), whatever is selected. Every kind that takes comments.
    pub fn comment_note(&mut self, tx: &mut Tx) {
        let Some(p) = self.artifacts.panel.as_mut() else { return };
        p.notes.selection = None;
        tx.clear_text_selection();
        if commentable(p).is_some() {
            return self.comment_start(tx);
        }
        let Some((.., version)) = owned(p) else { return };
        // A general comment being written keeps its text.
        if p.notes.composer.as_ref().is_some_and(|c| doc_level(c) && c.editing.is_none() && !c.field.text.trim().is_empty()) {
            return;
        }
        let mut field = TextEdit::default();
        field.focused = true;
        p.notes.composer = Some(Composer { version, field, ..Default::default() });
        p.notes.error = None;
        p.notes.sent_note = None;
    }

    /// "Comment" (⌘⌥M): a comment on the selected passage, or on the whole document when
    /// nothing is selected.
    pub fn comment_start(&mut self, tx: &mut Tx) {
        let Some(p) = self.artifacts.panel.as_mut() else { return };
        let segs = doc_segments(p);
        let Some((.., version, src)) = commentable(p) else { return };
        let fresh = tx.text_selection().and_then(|sel| selection_anchor(src, &segs, sel));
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
        p.notes.composer = Some(Composer { editing: None, version, anchor: picked, field, ask: None, ..Default::default() });
        p.notes.error = None;
        p.notes.sent_note = None;
        tx.clear_text_selection();
    }

    /// Edit a draft's text.
    pub fn comment_edit(&mut self, id: &str) {
        let Some(p) = self.artifacts.panel.as_mut() else { return };
        let Some(c) = p.notes.comments.iter().find(|c| c.id == id && c.sent_at.is_none()) else { return };
        // A transcript edit is edited on its line (`video/transcript.rs`).
        if crate::video::transcript::line_edit(c).is_some() {
            return self.transcript_edit_draft(id);
        }
        let mut field = TextEdit::new(c.text.clone());
        field.focused = true;
        let ask = Some(c.is_question());
        p.notes.composer = Some(Composer {
            editing: Some(c.id.clone()),
            version: c.version,
            anchor: c.anchor.clone(),
            field,
            ask,
            video: c.video.clone(),
            image: c.image.clone(),
            number: crate::picture::number_of(p, &c.id),
            decision: c.decision.clone(),
            ..Default::default()
        });
        p.notes.current = Some(c.id.clone());
        p.notes.error = None;
    }

    /// The composer's Comment / Ask choice.
    pub fn comment_ask(&mut self, ask: bool) {
        if let Some(c) = self.artifacts.panel.as_mut().and_then(|p| p.notes.composer.as_mut()) {
            c.ask = Some(ask);
        }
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
        let Some((agent_id, artifact_id, _)) = owned(p) else { return };
        let (agent_id, artifact_id) = (agent_id.to_string(), artifact_id.to_string());
        let Some(c) = p.notes.composer.as_ref() else { return };
        let text = c.field.text.trim().to_string();
        if text.is_empty() {
            return;
        }
        // A new video comment waits for its frame's snapshot (a few frames at most).
        if c.snapshot == Snapshot::Pending {
            if let Some(c) = p.notes.composer.as_mut() {
                c.submit_waiting = true;
            }
            return;
        }
        // A new image comment sends the crop of what it points at, cut from the shown pixels.
        let crop = c.image.as_ref().filter(|_| c.editing.is_none()).and_then(|m| crate::picture::crop_png(p, m));
        let c = p.notes.composer.take().unwrap_or_default();
        let ask = c.asks();
        let kind = ask.then(|| "question".to_string());
        let now = crate::activity::format_iso_ms(crate::activity::now_ms());
        let old = c.editing.as_ref().and_then(|id| p.notes.comments.iter().find(|x| &x.id == id).cloned());
        let comment = match &old {
            Some(o) => ArtifactComment { text: text.clone(), updated_at: now, kind: kind.clone(), ..o.clone() },
            None => ArtifactComment {
                id: new_id(),
                version: c.version,
                anchor: c.anchor.clone(),
                text: text.clone(),
                created_at: now.clone(),
                updated_at: now,
                kind,
                video: c.video.clone(),
                image: c.image.clone(),
                decision: c.decision.clone(),
                ..Default::default()
            },
        };
        p.notes.current = Some(comment.id.clone());
        p.notes.upsert(comment.clone());
        let wire_kind = if ask { "question" } else { "comment" };
        let mut wire = json!({ "id": comment.id, "version": comment.version, "text": text, "kind": wire_kind });
        if let Some(a) = &comment.anchor {
            wire["anchor"] = serde_json::to_value(a).unwrap_or_default();
        }
        if let Some(d) = &comment.decision {
            wire["decision"] = json!(d);
        }
        // A draft being edited keeps its mark and snapshot; a new video comment sends both.
        if let (None, Some(m)) = (&old, &c.video) {
            wire["video"] = crate::video::mark_json(m, &c.snapshot);
        }
        if let (None, Some(m)) = (&old, &c.image) {
            wire["image"] = crate::picture::mark_json(m, crop.as_deref());
        }
        let params = json!({ "agentId": agent_id, "id": artifact_id, "comment": wire });
        self.call_public("artifact.saveComment", params, move |s, _, reply| {
            let Some(notes) = s.notes_of(&agent_id, &artifact_id) else { return };
            match reply {
                Ok(v) => {
                    let saved = serde_json::from_value::<ArtifactSaveCommentResult>(v).unwrap_or_default().comment;
                    let id = saved.id.clone();
                    notes.upsert(saved);
                    // A question goes at once, on its own; comments wait for "Send".
                    if ask {
                        s.question_send(&agent_id, &artifact_id, &id);
                    }
                }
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
        let Some((agent_id, artifact_id, _)) = owned(p) else { return };
        let (agent_id, artifact_id) = (agent_id.to_string(), artifact_id.to_string());
        if !p.notes.comments.iter().any(|c| c.id == id && c.sent_at.is_none()) {
            return;
        }
        let from = p.notes.comments.iter().find(|c| c.id == id).and_then(|c| c.proposed_in.clone());
        p.notes.comments.retain(|c| c.id != id);
        // A draft made from a proposed change: the proposal is open again (helmd does the same).
        if let Some(from) = from {
            let reply =
                p.notes.comments.iter_mut().find(|c| c.id == from.comment_id).and_then(|q| q.replies.iter_mut().find(|r| r.id == from.reply_id));
            if let Some(pr) = reply.and_then(|r| r.proposal.as_mut()).filter(|pr| pr.comment_id.as_deref() == Some(id)) {
                *pr = ArtifactReplyProposal { text: std::mem::take(&mut pr.text), ..Default::default() };
            }
        }
        if p.notes.composer.as_ref().and_then(|c| c.editing.as_deref()) == Some(id) {
            p.notes.composer = None;
        }
        let params = json!({ "agentId": agent_id, "id": artifact_id, "commentId": id });
        self.call_public("artifact.deleteComment", params, move |s, _, reply| {
            if let Err(e) = reply {
                if let Some(notes) = s.notes_of(&agent_id, &artifact_id) {
                    notes.error = Some(e.message);
                }
                s.load_comments();
            }
        });
    }

    /// "Send N comments" (`artifact.sendComments`): every draft, as one message.
    pub fn comments_send(&mut self) {
        let Some(p) = self.artifacts.panel.as_mut() else { return };
        let Some((agent_id, artifact_id, _)) = owned(p) else { return };
        let (agent_id, artifact_id) = (agent_id.to_string(), artifact_id.to_string());
        let decisions = p.decisions.drafts();
        if p.notes.sending || (p.notes.drafts().next().is_none() && decisions == 0) {
            return;
        }
        let ids: Vec<String> = p.notes.drafts().map(|c| c.id.clone()).collect();
        p.notes.sending = true;
        p.notes.error = None;
        let params = json!({ "agentId": agent_id, "id": artifact_id, "commentIds": ids, "includeDecisions": decisions > 0 });
        self.call_public("artifact.sendComments", params, move |s, _, reply| match reply {
            Ok(v) => s.on_comments_sent(&agent_id, &artifact_id, serde_json::from_value(v).unwrap_or_default()),
            Err(e) => {
                if let Some(notes) = s.notes_of(&agent_id, &artifact_id) {
                    notes.sending = false;
                    notes.error = Some(e.message);
                }
            }
        });
    }

    /// helmd sent them: they show as sent, with where they went.
    pub fn on_comments_sent(&mut self, agent_id: &str, artifact_id: &str, r: ArtifactSendCommentsResult) {
        let note = sent_note(self, &r);
        let decided = r.decisions.clone();
        let Some(notes) = self.notes_of(agent_id, artifact_id) else { return };
        notes.sending = false;
        for c in r.sent {
            notes.upsert(c);
        }
        notes.sent_note = Some(crate::notice::Notice::success(note));
        self.on_decisions_sent(agent_id, artifact_id, decided);
    }

    /// Send one question now (`artifact.sendComments` with its id), apart from the drafts.
    pub fn question_send(&mut self, agent_id: &str, artifact_id: &str, id: &str) {
        let Some(notes) = self.notes_of(agent_id, artifact_id) else { return };
        if notes.asking.iter().any(|x| x == id) || !notes.comments.iter().any(|c| c.id == id && c.sent_at.is_none()) {
            return;
        }
        notes.asking.push(id.to_string());
        notes.error = None;
        let (agent_id, artifact_id, id) = (agent_id.to_string(), artifact_id.to_string(), id.to_string());
        let params = json!({ "agentId": agent_id, "id": artifact_id, "commentIds": [id] });
        self.call_public("artifact.sendComments", params, move |s, _, reply| {
            if let Some(notes) = s.notes_of(&agent_id, &artifact_id) {
                notes.asking.retain(|x| x != &id);
            }
            match reply {
                Ok(v) => s.on_comments_sent(&agent_id, &artifact_id, serde_json::from_value(v).unwrap_or_default()),
                Err(e) => {
                    if let Some(notes) = s.notes_of(&agent_id, &artifact_id) {
                        notes.error = Some(e.message);
                    }
                }
            }
        });
    }

    /// "Ask" on a question that is still a draft (its first send failed).
    pub fn question_retry(&mut self, id: &str) {
        let Some((agent_id, artifact_id, ..)) = self.artifacts.panel.as_ref().and_then(commentable) else { return };
        let (agent_id, artifact_id) = (agent_id.to_string(), artifact_id.to_string());
        self.question_send(&agent_id, &artifact_id, id);
    }

    /// "Follow up" under a question: its field opens, focused.
    pub fn follow_up_start(&mut self, id: &str) {
        let Some(p) = self.artifacts.panel.as_mut() else { return };
        if p.notes.follow_up.as_ref().is_some_and(|f| f.id == id) {
            return;
        }
        let mut field = TextEdit::default();
        field.focused = true;
        p.notes.follow_up = Some(FollowUp { id: id.to_string(), field, sending: false });
        p.notes.current = Some(id.to_string());
        p.notes.unread.retain(|x| x != id);
    }

    pub fn follow_up_cancel(&mut self) {
        if let Some(p) = self.artifacts.panel.as_mut() {
            p.notes.follow_up = None;
        }
    }

    /// Send the follow-up (`artifact.followUp`): it shows under the question at once, and the
    /// question waits for the answer.
    pub fn follow_up_send(&mut self) {
        let Some(p) = self.artifacts.panel.as_mut() else { return };
        let Some((agent_id, artifact_id, _)) = owned(p) else { return };
        let (agent_id, artifact_id) = (agent_id.to_string(), artifact_id.to_string());
        let Some(f) = p.notes.follow_up.as_mut() else { return };
        let text = f.field.text.trim().to_string();
        if text.is_empty() || f.sending {
            return;
        }
        f.sending = true;
        let id = f.id.clone();
        let Some(q) = p.notes.comments.iter_mut().find(|c| c.id == id) else { return };
        let before = q.clone();
        let at = crate::activity::format_iso_ms(crate::activity::now_ms());
        q.replies.push(ArtifactCommentReply {
            id: "pending".into(),
            author: ARTIFACT_REPLY_USER.into(),
            text: text.clone(),
            at,
            ..Default::default()
        });
        p.notes.error = None;
        let params = json!({ "agentId": agent_id, "id": artifact_id, "commentId": id, "text": text });
        self.call_public("artifact.followUp", params, move |s, _, reply| {
            let Some(notes) = s.notes_of(&agent_id, &artifact_id) else { return };
            match reply {
                Ok(v) => {
                    let r: ArtifactFollowUpResult = serde_json::from_value(v).unwrap_or_default();
                    notes.upsert(r.comment);
                    if notes.follow_up.as_ref().is_some_and(|f| f.id == before.id) {
                        notes.follow_up = None;
                    }
                }
                Err(e) => {
                    notes.upsert(before);
                    if let Some(f) = notes.follow_up.as_mut() {
                        f.sending = false;
                    }
                    notes.error = Some(e.message);
                }
            }
        });
    }

    /// "Edit" on a proposed change: its text opens in a field, prefilled, with a field for a note.
    pub fn proposal_edit_start(&mut self, comment_id: &str, reply_id: &str) {
        let Some(p) = self.artifacts.panel.as_mut() else { return };
        let Some(proposal) = proposal_of(&p.notes, comment_id, reply_id) else { return };
        let mut field = TextEdit::new(proposal.text.clone());
        field.focused = true;
        p.notes.proposal_edit = Some(ProposalEdit { comment_id: comment_id.into(), reply_id: reply_id.into(), field, note: TextEdit::default() });
        p.notes.current = Some(comment_id.to_string());
    }

    pub fn proposal_edit_cancel(&mut self) {
        if let Some(p) = self.artifacts.panel.as_mut() {
            p.notes.proposal_edit = None;
        }
    }

    /// Accept (`accept`) or dismiss a reply's proposed change (`artifact.resolveProposal`).
    /// Accepting adds a draft comment on the question's passage, written as the user's (the text
    /// as edited, and the note, when the edit is open), which goes with the next Send like any
    /// draft: Send batches it with the other drafts and decisions instead of sending it alone.
    pub fn proposal_resolve(&mut self, comment_id: &str, reply_id: &str, accept: bool) {
        let Some(p) = self.artifacts.panel.as_mut() else { return };
        let Some((agent_id, artifact_id, _)) = owned(p) else { return };
        let (agent_id, artifact_id) = (agent_id.to_string(), artifact_id.to_string());
        let key = (comment_id.to_string(), reply_id.to_string());
        let Some(proposal) = proposal_of(&p.notes, comment_id, reply_id) else { return };
        if !proposal.is_open() || p.notes.resolving.contains(&key) {
            return;
        }
        let mut params = json!({
            "agentId": agent_id, "id": artifact_id, "commentId": comment_id, "replyId": reply_id,
            "action": if accept { "accept" } else { "dismiss" },
        });
        if let Some(e) = p.notes.proposal_edit.as_ref().filter(|e| accept && e.comment_id == comment_id && e.reply_id == reply_id) {
            let text = e.field.text.trim();
            if text.is_empty() {
                return;
            }
            if text != proposal.text.trim() {
                params["text"] = json!(text);
            }
            if !e.note.text.trim().is_empty() {
                params["note"] = json!(e.note.text.trim());
            }
        }
        p.notes.resolving.push(key.clone());
        p.notes.error = None;
        self.call_public("artifact.resolveProposal", params, move |s, _, reply| {
            let Some(notes) = s.notes_of(&agent_id, &artifact_id) else { return };
            notes.resolving.retain(|k| k != &key);
            match reply {
                Ok(v) => {
                    let r: ArtifactResolveProposalResult = serde_json::from_value(v).unwrap_or_default();
                    notes.upsert(r.comment);
                    if let Some(d) = r.draft {
                        notes.upsert(d);
                    }
                    if notes.proposal_edit.as_ref().is_some_and(|e| e.comment_id == key.0 && e.reply_id == key.1) {
                        notes.proposal_edit = None;
                    }
                }
                Err(e) => notes.error = Some(e.message),
            }
        });
    }

    /// `artifact.comment`: an agent answered a question (or the user followed one up from
    /// elsewhere). The panel showing the artifact takes the comment as stored; a new answer stays
    /// marked until its card is pressed.
    pub fn on_artifact_comment(&mut self, event: &HelmEvent) {
        let (Some(agent_id), Some(artifact_id), Some(c)) = (&event.agent_id, &event.artifact_id, &event.comment) else { return };
        let Some(notes) = self.notes_of(agent_id, artifact_id) else { return };
        let answered = c.replies.last().is_some_and(|r| !r.by_user());
        if answered && notes.current.as_deref() != Some(c.id.as_str()) && !notes.unread.contains(&c.id) {
            notes.unread.push(c.id.clone());
        }
        // Keep a follow-up still on its way (helmd has not stored it yet).
        let pending: Vec<ArtifactCommentReply> = notes
            .comments
            .iter()
            .find(|x| x.id == c.id)
            .map(|x| x.replies.iter().filter(|r| r.id == "pending" && !c.replies.iter().any(|s| s.by_user() && s.text == r.text)).cloned().collect())
            .unwrap_or_default();
        let mut c = c.clone();
        c.replies.extend(pending);
        notes.upsert(c);
    }

    /// A comment's card pressed: its passage becomes the current highlight, scrolled to.
    pub fn comment_show(&mut self, id: &str, tx: &mut Tx) {
        if let Some(p) = self.artifacts.panel.as_mut() {
            p.notes.current = Some(id.to_string());
            p.notes.unread.retain(|x| x != id);
            // A video comment: the player goes to its frame instead; an image comment lights its pin.
            let found = p.notes.comments.iter().find(|c| c.id == id);
            if let Some(d) = found.and_then(|c| c.decision.as_deref()) {
                // Drawn in its decision's card, unless it is on an earlier version.
                if !found.is_some_and(|c| crate::decide::in_card(p, c)) {
                    tx.scroll_into_view(format!("decision-{d}"));
                }
                return;
            }
            match found.and_then(|c| c.video.clone()) {
                Some(m) => crate::video::seek_to(p, &m),
                None if found.is_some_and(|c| c.image.is_some()) => {}
                None => tx.scroll_into_view(highlight_key(id)),
            }
        }
    }

    /// A highlighted passage pressed: its comment's card becomes the current one, scrolled to.
    pub fn comment_focus(&mut self, id: &str, tx: &mut Tx) {
        if let Some(p) = self.artifacts.panel.as_mut() {
            p.notes.current = Some(id.to_string());
            p.notes.unread.retain(|x| x != id);
            tx.scroll_into_view(format!("comment-{id}"));
        }
    }

    /// A press on the document at the pointer's last place: on a comment's passage (and not
    /// the end of a drag that selected text), that comment becomes the current one.
    fn doc_press(&mut self, hits: &[(String, [f32; 4])], tx: &mut Tx) {
        if tx.text_selection().is_some_and(|t| t.texts().iter().any(|x| x.is_selected())) {
            return;
        }
        let Some([x, y]) = self.artifacts.panel.as_ref().and_then(|p| p.notes.pointer) else { return };
        if let Some(id) = hit(hits, x, y) {
            self.comment_focus(&id, tx);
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
        // A comment on a diagram node lights the node (`node.rs`), not text.
        if node::is_node(c) {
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
    if let Some(a) = composing.filter(|c| c.editing.is_none() && c.pin.is_none()).and_then(|c| c.anchor.as_ref()) {
        let r = a.start..a.start + a.quote.len();
        // Not in a version its passage is gone from.
        if src.get(r.clone()) == Some(a.quote.as_str()) {
            out.push((r, Highlight::current().key("comment-hl-new")));
        }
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
    // A video comment's time and frame head its card (`video::mark_line`).
    if c.video.is_some() || c.image.is_some() {
        return parts.join(" · ");
    }
    if let Some(a) = &c.anchor {
        if !a.headings.is_empty() {
            parts.push(a.headings.join(" › "));
        }
        parts.push(format!("line {}", a.line));
        if !found && c.version != shown {
            parts.push(format!("not found in v{shown}"));
        }
    }
    // A general comment says so on its own line (`general_line`).
    parts.join(" · ")
}

/// Panel width (of its scrolling body) from which the comments sit in a margin beside the
/// document, each card level with its passage, as a word processor shows them. A narrower panel
/// lists them under the document, in the document's order.
pub const MARGIN_MIN_W: f32 = 620.0;
/// The margin's width.
pub const MARGIN_W: f32 = 232.0;
/// The widest the margin grows to with room to spare (fullscreen, `fullscreen::margin_extra`).
pub const MARGIN_MAX_W: f32 = 420.0;
const MARGIN_GAP: f32 = 14.0;
/// What the margin adds to the document's width: its cards and the gap before them.
pub const MARGIN_SPAN: f32 = MARGIN_W + MARGIN_GAP;
const CARD_GAP: f32 = 8.0;
/// A card's height before it has been laid out once.
const CARD_GUESS_H: f32 = 96.0;
/// The margin beside the document.
pub const MARGIN_KEY: &str = "comment-margin";
/// The document as the comments see it: highlight rects are read relative to it.
const DOC_WRAP_KEY: &str = "comment-doc";
/// The column that holds the document and its comments (the narrow composer floats in it).
const BODY_KEY: &str = "comment-body";
/// The whole-document notes, above the margin's cards (or the document, when narrow).
const TOP_KEY: &str = "comment-top";
/// The card of a new comment on a passage.
pub const NEW_KEY: &str = "comment-new";
pub const NEW_HL_KEY: &str = "comment-hl-new";

/// The comments sit in the margin: the panel is wide enough.
pub fn wide(cx: &Cx<App>) -> bool {
    cx.layout_with("artifact-scroll", |r| r[2] >= MARGIN_MIN_W).unwrap_or(false)
}

/// Card tops in the margin, for cards whose passages start at `desired` (in order) and that
/// are `heights` tall: each level with its passage unless the card above pushes it down, none
/// above `floor`. The `focus` card (the one being written, edited or pressed) stays level with
/// its passage when the cards before it can move up to make room.
pub fn stack(desired: &[f32], heights: &[f32], floor: f32, focus: Option<usize>) -> Vec<f32> {
    let down = |top: &mut Vec<f32>, from: usize, mut y: f32| {
        for i in from..desired.len() {
            top[i] = desired[i].max(y);
            y = top[i] + heights[i] + CARD_GAP;
        }
    };
    let mut top = vec![0.0; desired.len()];
    down(&mut top, 0, floor);
    if let Some(f) = focus.filter(|f| *f < desired.len() && top[*f] > desired[*f] + 0.5) {
        let mut moved = top.clone();
        moved[f] = desired[f];
        for i in (0..f).rev() {
            moved[i] = moved[i].min(moved[i + 1] - heights[i] - CARD_GAP);
        }
        if moved[..=f].iter().all(|t| *t >= floor - 0.5) {
            let below = moved[f] + heights[f] + CARD_GAP;
            down(&mut moved, f + 1, below);
            top = moved;
        }
    }
    top
}

/// The comment whose passage's rect (in the document's points) holds `x, y`; the smallest
/// when they nest.
fn hit(hits: &[(String, [f32; 4])], x: f32, y: f32) -> Option<String> {
    hits.iter()
        .filter(|(_, r)| x >= r[0] && x <= r[0] + r[2] && y >= r[1] && y <= r[1] + r[3])
        .min_by(|(_, a), (_, b)| (a[2] * a[3]).total_cmp(&(b[2] * b[3])))
        .map(|(id, _)| id.clone())
}

static COMMENT: Icon = Icon {
    name: "helm-comment",
    view: 16.0,
    body: r#"<path d="M3 4.5C3 3.67 3.67 3 4.5 3H11.5C12.33 3 13 3.67 13 4.5V9.5C13 10.33 12.33 11 11.5 11H7L4.5 13V11C3.67 11 3 10.33 3 9.5Z" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round" fill="none"/>"#,
};

/// The comment bar's "Comment on the whole …" icon, for any artifact that takes comments: a
/// general comment, pinned to nothing.
pub fn comment_button(k: &Kit, p: &Panel) -> Option<El> {
    owned(p)?;
    let what = whole_noun(&p.kind);
    let how = match p.kind.as_str() {
        "markdown" => "; select text to comment on a passage",
        "image" => "; click the image to pin one to a point",
        "video" => "; the field under the video comments on a moment",
        _ => "",
    };
    let mut b = IconButton::new(&COMMENT)
        .variant(IconButtonVariant::GhostMuted)
        .label(format!("Comment on the whole {what}"))
        .help(format!("A general comment on the whole {what}, not tied to a point{how}"))
        .on_press(|s: &mut App, tx: &mut Tx| s.comment_note(tx));
    // ⌘⌥M comments on the selection when there is one (the floating "Comment" has it then).
    if p.notes.selection.is_none() {
        b = b.shortcut("cmd+alt+m");
    }
    Some(b.build(k).key("comment-note"))
}

/// The compact bar between the panel's header and the document: how many drafts wait, "Send N
/// comments", and what went wrong or what the last send did. None when there is nothing to show.
pub fn bar(s: &App, k: &Kit, p: &Panel) -> Option<El> {
    owned(p)?;
    let n = &p.notes;
    let drafts = n.drafts().count();
    let decisions = p.decisions.drafts();
    let d = &p.decisions;
    let button = comment_button(k, p);
    if button.is_none() && drafts + decisions == 0 && !(d.loaded && d.total > 0) && n.error.is_none() && n.sent_note.is_none() {
        return None;
    }
    let mut r = row().key("comment-actions").w_full().gap(6.0).center_y().child(el_grow());
    if d.loaded && d.total > 0 {
        r = r.children(crate::decide::plan_controls(s, k, p));
    }
    if drafts + decisions > 0 {
        let what = if drafts + decisions == 1 { "1 draft".to_string() } else { format!("{} drafts", drafts + decisions) };
        r = r.child(text(what).key("comment-count").font(k.ty.small).color(k.c.text_faint));
        let these: Vec<ArtifactComment> = n.drafts().cloned().collect();
        let label = if n.sending { "Sending…".to_string() } else { format!("Send {}", with_decisions(&these, decisions)) };
        r = r.child(
            small(&label, ButtonVariant::Submit)
                .disabled(n.sending || !s.connected())
                .help("Send the comments and decisions to the crew thread that published this, as one message")
                .on_press(|s: &mut App| s.comments_send())
                .build(k)
                .key("comments-send"),
        );
    }
    if let Some(b) = button {
        r = r.child(b);
    }
    let mut c = col().key("comment-bar").w_full().gap(6.0).px(12.0).pb(8.0).child(r);
    if let Some(e) = &n.error {
        c = c.child(ui::para(text(e.clone()).key("comment-error").font(k.ty.small).color(k.c.danger.icon)));
    }
    if let Some(note) = &n.sent_note {
        c = c.child(crate::notice::line(k, "comment-sent", note, |s: &mut App| {
            if let Some(p) = s.artifacts.panel.as_mut() {
                p.notes.sent_note = None;
            }
        }));
    }
    Some(c)
}

fn el_grow() -> El {
    rune::el().grow(1.0)
}

/// The composer's field and its Cancel and Add (or Save) buttons.
pub(crate) fn composer_fields(k: &Kit, composer: &Composer) -> El {
    let editing = composer.editing.is_some();
    let has_text = !composer.field.text.trim().is_empty();
    let ask = composer.asks();
    let placeholder = match (ask, editing) {
        (true, _) => "Your question, answered here (⌘↩ to ask)",
        (false, true) => "Your comment (⌘↩ to save, Esc to cancel)",
        (false, false) => "Your comment (⌘↩ to add)",
    };
    let pick = SegmentedControl::new(&["Comment", "Ask"], Some(usize::from(ask)))
        .label("Kind")
        .fit()
        .help(0, "A change to the document: sent with your other comments, for a new version")
        .help(1, "A question: sent now on its own, answered under it; the document does not change")
        .on_pick(|s: &mut App, i: usize, _: &mut Tx| s.comment_ask(i == 1))
        .build(k)
        .key("comment-kind");
    let field = TextArea::new(&composer.field)
        .label(if ask { "Question" } else { "Comment" })
        .placeholder(placeholder)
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
            small(
                match (ask, editing) {
                    (true, _) => "Ask",
                    (false, true) => "Save",
                    (false, false) => "Add comment",
                },
                ButtonVariant::Submit,
            )
            .disabled(!has_text)
            .shortcut("cmd+enter")
            .on_press(|s: &mut App| s.comment_submit())
            .build(k)
            .key("comment-add"),
        );
    let mut c = col().w_full().gap(6.0);
    // On a decision's card the button pressed says which it is.
    if composer.decision.is_none() {
        c = c.child(row().w_full().child(pick));
    }
    c.child(field).child(buttons)
}

/// A card's frame: raised and outlined when it is the current one.
fn frame(k: &Kit, key: String, current: bool, muted: bool) -> El {
    col()
        .key(key)
        .w_full()
        .gap(4.0)
        .px(10.0)
        .py(8.0)
        .radius(8.0)
        .fill(if current && !muted { k.c.surface_raised_hover } else { k.c.surface_weak })
        .border(1.0, if current && !muted { k.c.border_focus } else { k.c.border_weak })
}

/// The passage a card is about, one line, with a marker in the highlight's colour.
fn passage(k: &Kit, a: &ArtifactCommentAnchor, muted: bool) -> El {
    let shown = a.text.as_ref().filter(|t| !t.is_empty()).unwrap_or(&a.quote);
    row().w_full().gap(6.0).child(rune::el().w(2.0).h(16.0).radius(1.0).fill(if muted { k.c.border_weak } else { k.c.warning.icon })).child(
        ui::line(
            text(node::label_of(a).map_or_else(|| quoted(shown), |l| format!("diagram node {}", quoted(l))))
                .key("comment-quote")
                .font(k.ty.small)
                .color(k.c.text_muted),
        )
        .grow(1.0),
    )
}

/// A general comment's head line, where a passage, pin or time would be: "General", with a
/// neutral marker (no number).
fn general_line(k: &Kit, key: String, muted: bool) -> El {
    row()
        .w_full()
        .gap(6.0)
        .child(rune::el().w(2.0).h(16.0).radius(1.0).fill(if muted { k.c.border_weak } else { k.c.text_faint }))
        .child(ui::line(text("General").key(key).font(k.ty.small_medium).color(if muted { k.c.text_faint } else { k.c.text_muted })).grow(1.0))
}

/// Whether a comment is a general one: on the whole artifact, pinned to nothing.
fn general(c: &ArtifactComment) -> bool {
    c.anchor.is_none() && c.video.is_none() && c.image.is_none()
}

/// The card of a new comment: its passage (or "General", or its place in a video or image)
/// and the composer.
pub(crate) fn new_card(k: &Kit, composer: &Composer, key: &str) -> El {
    let what = match (&composer.anchor, &composer.video, &composer.image) {
        (Some(a), ..) => passage(k, a, false),
        (None, Some(m), _) => crate::video::mark_line(k, m, false, 0.0),
        (None, None, Some(m)) => crate::picture::mark_line(k, m, composer.number, false),
        (None, None, None) => general_line(k, "comment-quote".into(), false),
    };
    frame(k, key.to_string(), true, false).shadow(4.0, 14.0, rune::oklcha(0.0, 0.0, 0.0, 0.25)).child(what).child(composer_fields(k, composer))
}

/// A comment's card. A draft's text opens it for editing (as its Edit does) and the card then
/// holds the composer, prefilled; a sent one is greyed with when it went.
pub(crate) fn card(s: &App, k: &Kit, n: &Notes, cm: &ArtifactComment, shown: u32, src: &str) -> El {
    let sent = cm.sent_at.is_some();
    let question = cm.is_question();
    // A sent question stays live (its answers come in under it); a sent comment greys.
    let muted = sent && !question;
    let found = cm.video.is_some() || cm.image.is_some() || located(cm, shown, src).is_some();
    let key = format!("comment-{}", cm.id);
    let editing = n.composer.as_ref().filter(|c| c.editing.as_deref() == Some(cm.id.as_str()) && !doc_level(c));
    let current = editing.is_some() || n.current.as_deref() == Some(cm.id.as_str());
    let fold = s.artifacts.panel.as_ref().map_or(answer::Fold::Whole, |p| answer::fold(p, cm));
    let mut card = frame(k, key.clone(), current, muted);
    if fold == answer::Fold::Closed {
        let id = cm.id.clone();
        card = card.hover_fill(k.c.surface_raised_hover).on_press(move |s: &mut App, tx: &mut Tx| s.answer_open(&id, tx));
    } else if fold == answer::Fold::Whole && found && editing.is_none() {
        let id = cm.id.clone();
        card = card.hover_fill(k.c.surface_raised_hover).on_press(move |s: &mut App, tx: &mut Tx| s.comment_show(&id, tx));
    }
    if !sent && editing.is_none() {
        // Return on a focused (pressed) draft edits it; Space stays the panel's (a video plays).
        let id = cm.id.clone();
        card = card.on_key(move |s: &mut App, ev: &rune::KeyEvent, _: &mut Tx| {
            if ev.key != rune::Key::Enter || ev.mods != rune::Mods::default() {
                return false;
            }
            s.comment_edit(&id);
            true
        });
    }
    if question {
        // In another version's text it says which one it is about.
        let what = if fold == answer::Fold::Open && cm.version != shown { format!("Question asked on v{}", cm.version) } else { "Question".into() };
        let mut tag = row().w_full().gap(6.0).center_y().child(text(what).key(format!("{key}-tag")).font(k.ty.small).color(k.c.text_accent));
        if n.unread.contains(&cm.id) {
            tag = tag
                .child(rune::el().w(6.0).h(6.0).radius(3.0).fill(k.c.icon_accent))
                .child(text("New answer").key(format!("{key}-unread")).font(k.ty.small).color(k.c.text_accent));
        }
        if fold == answer::Fold::Open {
            tag = tag.key(format!("{key}-top")).child(el_grow()).child(answer::close_button(k, &cm.id, format!("{key}-close")));
        }
        card = card.child(tag);
    } else if cm.proposed_in.is_some() {
        let tag =
            text("Proposed change, accepted").key(format!("{key}-tag")).font(k.ty.small).color(if muted { k.c.text_faint } else { k.c.text_accent });
        card = card.child(ui::line(tag));
    }
    // Inside its decision's card the question is right above: no passage, no place.
    let in_card = s.artifacts.panel.as_ref().is_some_and(|p| crate::decide::in_card(p, cm));
    if let Some(a) = cm.anchor.as_ref().filter(|_| !in_card) {
        card = card.child(passage(k, a, muted));
    }
    // A transcript edit is never general: it has its video mark.
    if general(cm) {
        card = card.child(general_line(k, format!("{key}-general"), muted));
    }
    if let Some(m) = &cm.image {
        card = card.child(crate::picture::mark_line(k, m, s.artifacts.panel.as_ref().map_or(0, |p| crate::picture::number_of(p, &cm.id)), muted));
    }
    if let Some(m) = &cm.video {
        // The panel's video says the rate that corrects a frame number saved before the fix.
        let fps = s.artifacts.panel.as_ref().and_then(|p| p.video.as_ref()).map_or(0.0, |v| v.fps);
        card = card.child(crate::video::mark_line(k, m, muted, fps));
    }
    if let Some(c) = editing {
        return card.child(composer_fields(k, c));
    }
    let fg = if muted { k.c.text_faint } else { k.c.text_base };
    let words = ui::para(text(cm.text.clone()).font(k.ty.ui).color(fg));
    card = if cm.text.trim().is_empty() {
        // A transcript edit has no note: its old and new words are the card.
        card
    } else if sent {
        card.child(words)
    } else {
        let (id, enter) = (cm.id.clone(), cm.id.clone());
        // Return edits the focused text, as a press does; Space stays the panel's (a video plays).
        let text_el = col().key(format!("{key}-text")).w_full().label("Edit this comment").on_press(move |s: &mut App| s.comment_edit(&id)).on_key(
            move |s: &mut App, ev: &rune::KeyEvent, _: &mut Tx| {
                if ev.key != rune::Key::Enter || ev.mods != rune::Mods::default() {
                    return false;
                }
                s.comment_edit(&enter);
                true
            },
        );
        card.child(text_el.child(words))
    };
    let at = if in_card { String::new() } else { place(cm, shown, found) };
    let mut meta = row().w_full().gap(4.0).center_y().child(ui::line(text(at).font(k.ty.small).color(k.c.text_faint)).grow(1.0));
    if let Some(at) = &cm.sent_at {
        let when = format!("{} {}", if question { "asked" } else { "sent" }, when(at));
        meta = meta.child(text(when.trim_end().to_string()).key(format!("{key}-sent")).font(k.ty.small).color(k.c.text_faint));
    } else if question {
        let asking = n.asking.contains(&cm.id);
        let delete = cm.id.clone();
        let id = cm.id.clone();
        meta = meta
            .child(
                small(if asking { "Asking…" } else { "Ask" }, ButtonVariant::Submit)
                    .disabled(asking || !s.connected())
                    .help("Send this question now")
                    .on_press(move |s: &mut App| s.question_retry(&id))
                    .build(k)
                    .key(format!("{key}-ask")),
            )
            .child(
                small("Delete", ButtonVariant::GhostMuted)
                    .disabled(asking)
                    .on_press(move |s: &mut App| s.comment_delete(&delete))
                    .build(k)
                    .key(format!("{key}-delete")),
            );
    } else {
        let (edit, delete) = (cm.id.clone(), cm.id.clone());
        meta = meta
            .child(small("Edit", ButtonVariant::Outline).on_press(move |s: &mut App| s.comment_edit(&edit)).build(k).key(format!("{key}-edit")))
            .child(
                small("Delete", ButtonVariant::GhostMuted)
                    .on_press(move |s: &mut App| s.comment_delete(&delete))
                    .build(k)
                    .key(format!("{key}-delete")),
            );
    }
    card = card.child(meta);
    if question && sent {
        card = card.child(match fold {
            answer::Fold::Closed => answer::preview(s, k, cm, &key),
            _ => side_thread(s, k, n, cm, &key, fold == answer::Fold::Open),
        });
    }
    card
}

/// "Nov 24 18:02" in local time.
fn when(at: &str) -> String {
    let offset = crate::feed::local_offset();
    format!("{} {}", crate::recent::short_day(at), crate::feed::clock(at, offset)).trim().to_string()
}

/// Who wrote a reply: "You", or the thread that answered.
fn author(s: &App, cm: &ArtifactComment, r: &ArtifactCommentReply) -> String {
    if r.by_user() {
        return "You".into();
    }
    let agent = cm.sent_to.as_ref().map_or("", |t| t.agent_id.as_str());
    s.thread_name(agent, &r.author)
}

/// Who wrote reply `r` and when, over it.
fn reply_head(s: &App, k: &Kit, cm: &ArtifactComment, r: &ArtifactCommentReply) -> El {
    let at = if r.id == "pending" { "sending…".to_string() } else { when(&r.at) };
    row()
        .w_full()
        .gap(6.0)
        .center_y()
        .child(text(author(s, cm, r)).font(k.ty.small_medium).color(k.c.text_muted).truncate().shrink())
        .child(el_grow())
        .child(text(at).font(k.ty.small).color(k.c.text_faint).nowrap())
}

/// "Waiting for …", while the user spoke last.
fn waiting_line(s: &App, k: &Kit, cm: &ArtifactComment, key: &str) -> El {
    let to = cm.sent_to.as_ref().map(|t| s.thread_name(&t.agent_id, &t.thread_id)).unwrap_or_else(|| "the crew thread".into());
    ui::line(text(format!("Waiting for {to}…")).key(format!("{key}-waiting")).font(k.ty.small).color(k.c.text_faint))
}

/// A question's side thread under its card: the answers (markdown) and the user's follow-ups,
/// oldest first, "Waiting for …" while the user spoke last, and the follow-up field. `open`: in
/// the document's text, where its tables know the width they have.
fn side_thread(s: &App, k: &Kit, n: &Notes, cm: &ArtifactComment, key: &str, open: bool) -> El {
    let mut style = rune_kit::markdown::MarkdownStyle::from_kit(k).body_font(k.ty.ui).list(18.0, 2.0).code_block_padding(8.0, 6.0);
    if let Some(w) = answer::width(s).filter(|_| open) {
        style = style.text_width(w).table_full_width(true);
    }
    let mut c = col().key(format!("{key}-replies")).w_full().gap(8.0).pt(4.0).border_sides([1.0, 0.0, 0.0, 0.0], k.c.border_weak);
    for r in &cm.replies {
        let body = if r.by_user() {
            ui::para(text(r.text.clone()).font(k.ty.ui).color(k.c.text_base))
        } else {
            crate::links::markdown(r.text.clone()).style(style.clone()).scroll_wide(true).selectable(true).build(k)
        };
        let mut m = col().key(format!("{key}-reply-{}", r.id)).w_full().gap(2.0).child(reply_head(s, k, cm, r)).child(body);
        if !r.by_user() {
            m = m.pl(8.0).border_sides([0.0, 0.0, 0.0, 2.0], k.c.icon_accent);
            if let Some(pr) = &r.proposal {
                m = m.child(proposal_box(s, k, n, cm, &r.id, pr, key));
            }
        }
        c = c.child(m);
    }
    if waiting(cm) {
        c = c.child(waiting_line(s, k, cm, key));
    }
    match n.follow_up.as_ref().filter(|f| f.id == cm.id) {
        Some(f) => c.child(follow_up_fields(s, k, f, key)),
        None => {
            let id = cm.id.clone();
            // At the end of a long answer too: its top may be far up.
            let close = open.then(|| answer::close_button(k, &cm.id, format!("{key}-close-end")));
            c.child(
                row()
                    .w_full()
                    .gap(6.0)
                    .child(
                        small("Follow up", ButtonVariant::Ghost)
                            .help("Ask more about this; the answer comes here")
                            .on_press(move |s: &mut App| s.follow_up_start(&id))
                            .build(k)
                            .key(format!("{key}-follow")),
                    )
                    .child(el_grow())
                    .children(close),
            )
        }
    }
}

/// The change an answer proposes, under it: open, with Accept (into the drafts), Edit and
/// Dismiss; being edited, with its text, a note and Add to drafts; or what became of it.
fn proposal_box(s: &App, k: &Kit, n: &Notes, cm: &ArtifactComment, reply_id: &str, pr: &ArtifactReplyProposal, key: &str) -> El {
    let key = format!("{key}-proposal-{reply_id}");
    let open = pr.is_open();
    let (state, color) = match pr.state.as_deref() {
        None => ("", k.c.text_accent),
        Some("accepted") => {
            let draft = pr.comment_id.as_deref().and_then(|id| n.comments.iter().find(|c| c.id == id));
            match draft.and_then(|d| d.sent_at.as_ref()) {
                Some(_) => ("Accepted · sent", k.c.success.icon),
                None => ("Accepted · in your drafts", k.c.success.icon),
            }
        }
        Some(_) => ("Dismissed", k.c.text_faint),
    };
    // The state goes under the title: beside it, "Accepted · in your drafts" overflows a
    // narrow card.
    let mut head =
        col().w_full().gap(2.0).child(text("Proposed change").font(k.ty.small_medium).color(if open { k.c.text_accent } else { k.c.text_muted }));
    if !state.is_empty() {
        head = head.child(ui::para(text(state).key(format!("{key}-state")).font(k.ty.small).color(color)));
    }
    let mut b = col()
        .key(key.clone())
        .w_full()
        .gap(6.0)
        .mt(4.0)
        .px(8.0)
        .py(6.0)
        .radius(6.0)
        .fill(if open { k.c.surface_raised_base } else { k.c.surface_weak })
        .border(1.0, if open { k.c.border_base } else { k.c.border_weak })
        .child(head);
    let editing = n.proposal_edit.as_ref().filter(|e| e.comment_id == cm.id && e.reply_id == reply_id);
    if let Some(e) = editing {
        return b.child(proposal_fields(s, k, n, e, &key));
    }
    let body = crate::links::markdown(pr.text.clone())
        .style(
            rune_kit::markdown::MarkdownStyle::from_kit(k)
                .body_font(k.ty.ui)
                .text(if open { k.c.text_base } else { k.c.text_faint })
                .list(18.0, 2.0)
                .code_block_padding(8.0, 6.0),
        )
        .selectable(true)
        .build(k);
    b = b.child(body);
    if !open {
        return b;
    }
    let busy = n.resolving.iter().any(|(c, r)| c == &cm.id && r == reply_id);
    let (accept, edit, dismiss) =
        ((cm.id.clone(), reply_id.to_string()), (cm.id.clone(), reply_id.to_string()), (cm.id.clone(), reply_id.to_string()));
    let buttons = row()
        .w_full()
        .gap(4.0)
        .center_y()
        .child(
            small(if busy { "Accepting…" } else { "Accept" }, ButtonVariant::Submit)
                .disabled(busy || !s.connected())
                .help("Add it to your drafts as a comment on this passage; Send sends it")
                .on_press(move |s: &mut App| s.proposal_resolve(&accept.0, &accept.1, true))
                .build(k)
                .key(format!("{key}-accept")),
        )
        .child(
            small("Edit", ButtonVariant::Outline)
                .disabled(busy)
                .help("Change it, or add a note, before accepting")
                .on_press(move |s: &mut App| s.proposal_edit_start(&edit.0, &edit.1))
                .build(k)
                .key(format!("{key}-edit")),
        )
        .child(el_grow())
        .child(
            small("Dismiss", ButtonVariant::GhostMuted)
                .disabled(busy || !s.connected())
                .on_press(move |s: &mut App| s.proposal_resolve(&dismiss.0, &dismiss.1, false))
                .build(k)
                .key(format!("{key}-dismiss")),
        );
    b.child(buttons)
}

/// A proposed change being edited: its text, an optional note, Cancel and Add to drafts.
fn proposal_fields(s: &App, k: &Kit, n: &Notes, e: &ProposalEdit, key: &str) -> El {
    fn edit(s: &mut App) -> &mut ProposalEdit {
        s.artifacts.panel.as_mut().expect("panel open while editing a proposal").notes.proposal_edit.as_mut().expect("proposal edit open")
    }
    let escape = |s: &mut App, ev: &rune::KeyEvent, _: &mut Tx| {
        if ev.key == rune::Key::Escape {
            s.proposal_edit_cancel();
            return true;
        }
        false
    };
    let ids = (e.comment_id.clone(), e.reply_id.clone());
    let submit = ids.clone();
    let submit2 = ids.clone();
    let field = TextArea::new(&e.field)
        .label("Proposed change")
        .width(None)
        .auto_grow(2, 10)
        .on_edit(|s: &mut App| &mut edit(s).field)
        .on_submit(move |s: &mut App, _: &mut Tx| s.proposal_resolve(&submit.0, &submit.1, true))
        .on_key(escape)
        .build(k)
        .key(PROPOSAL_INPUT_KEY);
    let note = TextArea::new(&e.note)
        .label("Note")
        .placeholder("Add a note (optional)")
        .width(None)
        .auto_grow(1, 4)
        .on_edit(|s: &mut App| &mut edit(s).note)
        .on_submit(move |s: &mut App, _: &mut Tx| s.proposal_resolve(&submit2.0, &submit2.1, true))
        .on_key(escape)
        .build(k)
        .key(PROPOSAL_NOTE_KEY);
    let busy = n.resolving.iter().any(|(c, r)| c == &ids.0 && r == &ids.1);
    let buttons = row()
        .w_full()
        .gap(6.0)
        .center_y()
        .child(el_grow())
        .child(small("Cancel", ButtonVariant::Ghost).on_press(|s: &mut App| s.proposal_edit_cancel()).build(k).key(format!("{key}-cancel")))
        .child(
            small(if busy { "Adding…" } else { "Add to drafts" }, ButtonVariant::Submit)
                .disabled(busy || e.field.text.trim().is_empty() || !s.connected())
                .shortcut("cmd+enter")
                .help("Accept it as your comment on this passage; Send sends it")
                .on_press(move |s: &mut App| s.proposal_resolve(&ids.0, &ids.1, true))
                .build(k)
                .key(format!("{key}-add")),
        );
    col().w_full().gap(6.0).child(field).child(note).child(buttons)
}

/// The follow-up's field and its Cancel and Send.
fn follow_up_fields(s: &App, k: &Kit, f: &FollowUp, key: &str) -> El {
    let has_text = !f.field.text.trim().is_empty();
    let field = TextArea::new(&f.field)
        .label("Follow-up")
        .placeholder("Ask more (⌘↩ to send, Esc to cancel)")
        .width(None)
        .auto_grow(1, 6)
        .on_edit(|s: &mut App| {
            &mut s.artifacts.panel.as_mut().expect("panel open while following up").notes.follow_up.as_mut().expect("follow-up open").field
        })
        .on_submit(|s: &mut App, _: &mut Tx| s.follow_up_send())
        .on_key(|s: &mut App, ev, _| {
            if ev.key == rune::Key::Escape {
                s.follow_up_cancel();
                return true;
            }
            false
        })
        .build(k)
        .key(FOLLOW_INPUT_KEY);
    let buttons = row()
        .w_full()
        .gap(6.0)
        .center_y()
        .child(el_grow())
        .child(small("Cancel", ButtonVariant::Ghost).on_press(|s: &mut App| s.follow_up_cancel()).build(k).key(format!("{key}-follow-cancel")))
        .child(
            small(if f.sending { "Sending…" } else { "Send" }, ButtonVariant::Submit)
                .disabled(!has_text || f.sending || !s.connected())
                .shortcut("cmd+enter")
                .on_press(|s: &mut App| s.follow_up_send())
                .build(k)
                .key(format!("{key}-follow-send")),
        );
    col().w_full().gap(6.0).child(field).child(buttons)
}

/// The sent comments, under the document: one line that opens them.
pub(crate) fn earlier(k: &Kit, n: &Notes, cards: Vec<El>) -> Option<El> {
    if cards.is_empty() {
        return None;
    }
    let label = format!("{} Earlier · {} sent", if n.show_earlier { "▾" } else { "▸" }, cards.len());
    let toggle = small(&label, ButtonVariant::GhostMuted)
        .on_press(|s: &mut App| {
            if let Some(p) = s.artifacts.panel.as_mut() {
                p.notes.show_earlier = !p.notes.show_earlier;
            }
        })
        .build(k)
        .key("comments-earlier-toggle");
    let mut c = col().key("comments-earlier").w_full().gap(CARD_GAP).pt(8.0).child(row().w_full().child(toggle));
    if n.show_earlier {
        c = c.children(cards);
    }
    Some(c)
}

/// A card of the margin (or the list under the document): where its passage starts in the
/// source, the key of its passage's highlight, and whether it is the focused one.
struct Placed {
    start: usize,
    hl: String,
    key: String,
    focus: bool,
    el: El,
}

/// The document with its comments. In a wide panel the cards sit in a margin to the right, each
/// level with its passage and pushed down by the one above; whole-document notes (and drafts
/// whose passage this version has not) head the margin. In a narrow one they follow the
/// document in its order, the notes head it, and a new comment's composer floats under its
/// passage. Sent comments wait, folded, at the end. A press on a highlighted passage makes its
/// comment the current one. `doc` is the rendered document; other panels pass through.
/// A composer for the whole document (new, or editing a whole-document draft): it floats under
/// the header's "Comment on document" button (see [`doc_popover`]), not in the document.
pub(crate) fn doc_level(c: &Composer) -> bool {
    c.anchor.is_none() && c.video.is_none() && c.image.is_none()
}

/// The key of the click-away layer under the document-comment popover.
const DOC_SCRIM_KEY: &str = "comment-doc-scrim";
/// The key of the document-comment popover.
pub const DOC_POPOVER_KEY: &str = "comment-doc-popover";
const DOC_POPOVER_W: f32 = 340.0;

/// The whole-document composer as a floating popover under the "Comment on document" button,
/// right-aligned and kept inside the window by rune's anchoring; a press outside closes it and
/// Escape (in the field) does too. Nothing when no such composer is open or the button is not
/// on screen.
pub fn doc_popover(s: &App, k: &Kit, cx: &Cx<App>, layer: &mut Vec<El>) {
    let Some(p) = s.artifacts.panel.as_ref() else { return };
    let Some(c) = p.notes.composer.as_ref().filter(|c| doc_level(c) || c.pin.is_some()) else { return };
    // A comment on a diagram node floats under the node (its light), left-aligned.
    let (anchor, side, align, what) = match (&c.pin, &c.anchor) {
        (Some(_), Some(a)) => {
            (NEW_HL_KEY, Side::Bottom, Align::Start, format!("Comment on {}", node::label_of(a).map_or("the node".to_string(), |l| format!("“{l}”"))))
        }
        _ => (
            "comment-note",
            Side::Bottom,
            Align::End,
            if c.editing.is_some() { "Edit general comment".to_string() } else { format!("Comment on the whole {}", whole_noun(&p.kind)) },
        ),
    };
    if cx.window_layout(anchor).is_none() {
        return;
    }
    layer.push(rune::el().key(DOC_SCRIM_KEY).absolute(0.0, 0.0).w_full().h_full().on_press(|s: &mut App| s.comment_cancel()).a11y_hidden());
    let card = col()
        .key(DOC_POPOVER_KEY)
        .role("group")
        .label(what.clone())
        .w(DOC_POPOVER_W)
        .gap(6.0)
        .padding(10.0)
        .child(ui::line(text(what).key("comment-quote").font(k.ty.small).color(k.c.text_muted)))
        .child(composer_fields(k, c))
        .anchored(anchor, side, align, 6.0)
        .anchored_unscaled();
    layer.push(k.elevate(card.radius(10.0).fill(k.c.surface_raised).border(1.0, k.alpha(k.c.std_border, 0.5)), &k.elevation.md));
}

pub fn document(s: &App, k: &Kit, cx: &Cx<App>, p: &Panel, doc: El) -> El {
    if p.kind == "video" && p.got.is_some() {
        return crate::video::document(s, k, cx, p);
    }
    if crate::picture::takes(p) {
        return crate::picture::document(s, k, cx, p, doc);
    }
    let Some((.., shown, src)) = commentable(p) else { return general_document(s, k, p, doc) };
    let n = &p.notes;
    let wide = wide(cx);
    let composer = n.composer.as_ref().filter(|c| c.editing.is_none() && !doc_level(c) && c.pin.is_none() && c.decision.is_none());

    let mut top = Vec::new();
    let mut placed = Vec::new();
    let mut sent = Vec::new();
    // Drafts, and questions asked on this version (their answers come in beside the passage).
    // Those made on a decision draw in its card (`decide::card`).
    let beside = |c: &&ArtifactComment| c.sent_at.is_none() || (c.is_question() && c.version == shown);
    for cm in n.comments.iter().filter(beside).filter(|c| !crate::decide::in_card(p, c)) {
        // Open in the document: drawn there (`answer::in_document`).
        if answer::fold(p, cm) == answer::Fold::Open {
            continue;
        }
        let el = card(s, k, n, cm, shown, src);
        match located(cm, shown, src) {
            Some(r) => {
                let focus =
                    n.current.as_deref() == Some(cm.id.as_str()) || n.composer.as_ref().and_then(|c| c.editing.as_deref()) == Some(cm.id.as_str());
                placed.push(Placed { start: r.start, hl: highlight_key(&cm.id), key: format!("comment-{}", cm.id), focus, el })
            }
            None => top.push(el),
        }
    }
    for cm in n.comments.iter().filter(|c| !beside(c) && answer::fold(p, c) != answer::Fold::Open).rev() {
        sent.push(card(s, k, n, cm, shown, src));
    }
    let floating = composer.and_then(|c| c.anchor.as_ref()).map(|a| (a.start, new_card(k, composer.expect("composer"), NEW_KEY)));

    // Highlights, in the document's points: a press on one opens its comment.
    let doc_at = cx.layout(DOC_WRAP_KEY);
    let hits: Vec<(String, [f32; 4])> = n
        .comments
        .iter()
        .filter_map(|c| {
            let (d, r) = (doc_at?, cx.layout(&highlight_key(&c.id))?);
            Some((c.id.clone(), [r[0] - d[0], r[1] - d[1], r[2], r[3]]))
        })
        .collect();
    let doc = col()
        .key(DOC_WRAP_KEY)
        .w_full()
        .on_pointer_move_local(|s: &mut App, e, tx: &mut Tx| {
            if let Some(p) = s.artifacts.panel.as_mut() {
                p.notes.pointer = Some([e.x, e.y]);
            }
            tx.live_only();
        })
        .on_background_press(move |s: &mut App, tx: &mut Tx| s.doc_press(&hits, tx))
        .child(doc);
    let top = (!top.is_empty()).then(|| col().key(TOP_KEY).w_full().gap(CARD_GAP).children(top));
    let sent = earlier(k, n, sent);

    if wide {
        let mut placed = placed;
        if let Some((start, el)) = floating {
            placed.push(Placed { start, hl: NEW_HL_KEY.into(), key: NEW_KEY.into(), focus: true, el });
        }
        let margin_y = cx.layout(MARGIN_KEY).map_or(0.0, |r| r[1]);
        let mut rows: Vec<(f32, Placed)> = placed.into_iter().map(|c| (cx.layout(&c.hl).map_or(f32::MAX / 4.0, |r| r[1] - margin_y), c)).collect();
        rows.sort_by(|(a, x), (b, y)| a.total_cmp(b).then(x.start.cmp(&y.start)));
        let desired: Vec<f32> = rows.iter().map(|(d, _)| d.min(1.0e6)).collect();
        let heights: Vec<f32> = rows.iter().map(|(_, c)| cx.layout_size(&c.key).map_or(CARD_GUESS_H, |s| s[1])).collect();
        let floor = top.as_ref().map_or(0.0, |_| cx.layout_size(TOP_KEY).map_or(0.0, |s| s[1]) + CARD_GAP);
        let focus = rows.iter().position(|(_, c)| c.focus);
        let tops = stack(&desired, &heights, floor, focus);
        let bottom = tops.iter().zip(&heights).map(|(t, h)| t + h).fold(floor, f32::max);
        let mw = MARGIN_W + crate::fullscreen::margin_extra(s, cx);
        let mut margin = col().key(MARGIN_KEY).w(mw).min_w(mw).min_h(bottom);
        if let Some(top) = top {
            margin = margin.child(top);
        }
        for ((_, c), y) in rows.into_iter().zip(tops) {
            margin = margin.child(c.el.absolute(0.0, y).w(mw));
        }
        let mut body = col().key(BODY_KEY).w_full().gap(8.0).child(row().w_full().gap(MARGIN_GAP).child(doc.grow(1.0).shrink()).child(margin));
        if let Some(sent) = sent {
            body = body.child(sent);
        }
        return body;
    }

    let mut body = col().key(BODY_KEY).w_full().gap(10.0);
    if let Some(top) = top {
        body = body.child(top);
    }
    body = body.child(doc);
    if !placed.is_empty() {
        placed.sort_by_key(|c| c.start);
        body = body.child(col().key("comments").w_full().gap(CARD_GAP).children(placed.into_iter().map(|c| c.el)));
    }
    if let Some(sent) = sent {
        body = body.child(sent);
    }
    // The new comment's composer floats over the document, just under its passage.
    if let Some((_, el)) = floating {
        let at = cx.layout(BODY_KEY).zip(cx.layout(NEW_HL_KEY)).map_or(0.0, |(b, h)| h[1] + h[3] - b[1] + 6.0);
        let h = cx.layout_size(NEW_KEY).map_or(CARD_GUESS_H * 1.5, |s| s[1]);
        body = body.min_h(at + h).child(el.pin(Some(0.0), Some(at), Some(0.0), None));
    }
    body
}

/// A page, SVG or diagram with its general comments (the only kind it takes): drafts and open
/// questions above it, oldest first, the sent ones folded under "Earlier" after it. Other
/// panels pass `doc` through.
fn general_document(s: &App, k: &Kit, p: &Panel, doc: El) -> El {
    let Some((.., shown)) = owned(p) else { return doc };
    let n = &p.notes;
    let beside = |c: &&ArtifactComment| c.sent_at.is_none() || (c.is_question() && c.version == shown);
    let mut open: Vec<&ArtifactComment> = n.comments.iter().filter(beside).collect();
    open.sort_by(|a, b| a.created_at.cmp(&b.created_at));
    let sent: Vec<El> = n.comments.iter().filter(|c| !beside(c)).rev().map(|cm| card(s, k, n, cm, shown, "")).collect();
    let mut body = col().key(BODY_KEY).w_full().gap(10.0);
    if !open.is_empty() {
        body = body.child(col().key(TOP_KEY).w_full().gap(CARD_GAP).children(open.into_iter().map(|cm| card(s, k, n, cm, shown, ""))));
    }
    body = body.child(doc);
    if let Some(sent) = earlier(k, n, sent) {
        body = body.child(sent);
    }
    body
}

/// The floating "Comment" by the end of the document's selection (window points), once the
/// press that makes it lets go; ⌘⌥M is its shortcut. None when nothing is selected in the
/// document or the selection's end is scrolled out of sight.
pub fn floating(s: &App, k: &Kit, cx: &Cx<App>) -> Option<El> {
    let p = s.artifacts.panel.as_ref()?;
    commentable(p)?;
    if p.notes.selection.is_none() || p.notes.selecting {
        return None;
    }
    let last = *cx.selection_rects().last()?;
    let view = cx.window_layout("artifact-scroll")?;
    let y = last[1] + last[3] + 4.0;
    if y < view[1] || y > view[1] + view[3] - 24.0 {
        return None;
    }
    let x = (last[0] + last[2] - 40.0).clamp(view[0], (view[0] + view[2] - 96.0).max(view[0]));
    Some(
        small("Comment", ButtonVariant::Submit)
            .shortcut("cmd+alt+m")
            .help("Comment on the selected passage (⌥⌘M)")
            .on_press(|s: &mut App, tx: &mut Tx| s.comment_start(tx))
            .build(k)
            .key("comment-start")
            .keeps_text_selection()
            .shadow(4.0, 12.0, rune::oklcha(0.0, 0.0, 0.0, 0.3))
            .absolute(x, y),
    )
}

pub mod answer;
pub mod node;

#[cfg(test)]
mod tests;
