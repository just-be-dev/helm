//! Guided review: a thread's branch, step by step, in the artifact panel's place (the guided
//! review design, "App UI").
//!
//! helmd serves the guide (`review.get`): the author thread's groups in review order with risk
//! and why, the mechanical sections, an overview, the checks it ran; or helmd's flat guide when
//! the thread wrote none. The diff is never in the guide: the panel asks for the hunks of the
//! group on screen (`review.get` with `hunks`), so a 300-file branch costs one group at a time.
//!
//! - **Rail**: the overview first, then the groups (risk dot, hunk count, a check when reviewed),
//!   then the mechanical sections. "Hide mechanical" and "Hide reviewed" thin it.
//! - **Stepping**: `J` (or Next) goes to the next section, `K` back, `R` marks the group reviewed
//!   (and all its files) and goes on, `Shift-R` unmarks it. Marks persist in helmd (`review.setState`).
//! - **Files**: a file's "Reviewed" (or `V`, the topmost card's file) marks its hunks in every
//!   group and collapses its cards; a group whose files are all reviewed counts as reviewed. Hunk
//!   marks are content-addressed, so a file a new version changed comes back unreviewed.
//! - **Mechanical** sections show their reason and the spot-check sample; "Show all N hunks"
//!   behind a click.
//! - **Comments** on a group, a hunk, or a line range (click a line, then another to extend):
//!   drafts kept by helmd, "Send n comments" sends them to the crew thread as one message
//!   (`artifact.sendComments` with `review: true`).
//! - **Verdict** (pinned): Approve and Request changes answer the agent's needs-you item
//!   (`review.setState` `verdict`); the agent merges after an Approve. Soft gate: while a
//!   high-risk group is unreviewed, Approve warns first and a second click approves anyway.
//!   Request changes leaves the review where it is: the header reads "Changes requested ·
//!   <thread> working…" and the reader goes on (more comments, more requests).
//! - **Versions**: every guide the thread publishes is a version (helmd keeps them all). The
//!   panel stays on the version it shows (`Review::head`, sent as `head` with every call) and,
//!   when a new one lands, says "New version available" instead of moving; loading it keeps the
//!   reader's place (the section sharing the most hunks) and the marks helmd carries over. "v1
//!   of 2" with "‹ Older" / "Newer ›" as on an artifact. Comments written on another version
//!   are listed on the overview, marked with their version. An older version is read-only
//!   ([`Review::older`]): no new comments or edits, no Send, no verdict; the footer says so and
//!   offers "Go to latest". A draft written on an older version stays a draft and is sent from
//!   the latest (helmd quotes the code as that version had it).
//! - **No open question** (the item was answered by an earlier verdict, or never existed): the
//!   verdict names no item and helmd sends it, with the drafts, to the crew thread.
//! - **Diff lines** are painted as diffs.com paints them (`review/paint.rs`): syntax colours by
//!   the file's language on added, removed and unchanged lines, and the changed words of a
//!   replaced line on a stronger wash; painted once per hunk and kept (`Review::painted`).
//! - **Find** (⌘F): the bar searches the whole review, hidden sections too (`review/find.rs`).

pub mod callstack;
pub mod gallery;
pub(crate) use callstack::{closes, fence};
pub mod jump;
mod prose;
pub use jump::poll as jump_poll;
pub mod find;
mod index;
mod paint;

use std::cell::RefCell;
use std::collections::{HashMap, HashSet};
use std::rc::Rc;

use rune::{Cx, El, Key, KeyEvent, ScrollSpec, TextEdit, Tx, col, el, row, text};
use rune_kit::{Badge, BadgeVariant, Button, ButtonVariant, ControlSize, IconButton, IconButtonVariant, Kit, TextArea, glyphs};
use serde_json::{Value, json};

use crate::protocol::{
    DigestItem, ReviewAnchor, ReviewComment, ReviewCommentReply, ReviewFollowUpResult, ReviewGetResult, ReviewGroup, ReviewGuide, ReviewHunk,
    ReviewHunkText, ReviewLineNote, ReviewSetStateResult, ReviewStateResult, ReviewVersion,
};
use crate::state::App;
use crate::ui;

pub const LINK_PREFIX: &str = "helm://review/";
/// Hunks of a mechanical section drawn after "Show all" (the rest are counted, not drawn).
const MECHANICAL_SHOWN: usize = 40;
/// Lines of one hunk drawn; a longer hunk says how many more there are.
const HUNK_LINES: usize = 400;
/// Below this panel width the rail gives way to a one-line stepper.
const RAIL_MIN_PANEL: f32 = 600.0;
const COMPOSER_KEY: &str = "review-composer-input";
const SUMMARY_KEY: &str = "review-summary-input";
/// The follow-up field in a comment card.
pub const FOLLOW_KEY: &str = "review-follow-input";
/// `ReviewCommentReply.author` of the user's follow-ups (helmd's `REVIEW_REPLY_USER`).
pub const REPLY_USER: &str = "user";

/// `helm://review/<threadId>`: the thread whose review it opens.
pub fn parse_link(link: &str) -> Option<String> {
    let id = link.trim().strip_prefix(LINK_PREFIX)?;
    let ok = !id.is_empty() && id.len() <= 128 && id.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'));
    ok.then(|| id.to_string())
}

/// Where the reader is: the overview, a group, or a mechanical section.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub enum Step {
    #[default]
    Overview,
    Group(String),
    Mechanical(String),
}

/// Lines picked in one hunk for a line comment, as indices into its lines.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Selection {
    pub hunk: String,
    pub from: usize,
    pub to: usize,
}

/// A press on a diff line, followed while the button is held: where it started and whether the
/// pointer has reached another line (then it is a range pick, else a click).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LineDrag {
    pub hunk: String,
    pub start: usize,
    pub moved: bool,
}

/// The comment being written: where it points, and (editing a draft) which one.
#[derive(Clone, Debug, Default)]
pub struct Composer {
    pub anchor: ReviewAnchor,
    pub field: TextEdit,
    pub editing: Option<String>,
    /// "Ask" in flight (`review.ask`): the composer waits, then closes on success.
    pub asking: bool,
    /// Why the last Ask failed (shown in the composer; the text stays).
    pub error: Option<String>,
}

/// The user's follow-up on a sent comment the thread answered, written in its card.
#[derive(Clone, Debug, Default)]
pub struct FollowUp {
    /// The comment's id.
    pub id: String,
    pub field: TextEdit,
    pub sending: bool,
    /// Why the last send failed (shown in the card; the text stays).
    pub error: Option<String>,
}

/// Whether the user spoke last on a sent comment: a question asked with Ask, or a follow-up,
/// that the thread has not answered yet.
pub fn awaiting_reply(c: &ReviewComment) -> bool {
    c.sent_at.is_some()
        && match c.replies.last() {
            Some(r) => r.author.as_deref() == Some(REPLY_USER),
            None => c.asked,
        }
}

/// What the last verdict or send did, shown above the verdict bar.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Outcome {
    pub ok: bool,
    pub text: String,
}

#[derive(Clone, Debug, Default)]
pub struct Review {
    pub thread_id: String,
    /// The needs-you item the verdict answers when opened from one (else helmd finds it).
    pub item_id: Option<String>,
    pub got: Option<ReviewGetResult>,
    pub error: Option<String>,
    /// Hunk text by id, loaded per section.
    pub hunks: HashMap<String, ReviewHunkText>,
    pub loading: HashSet<String>,
    pub step: Step,
    pub hide_mechanical: bool,
    pub hide_reviewed: bool,
    /// Mechanical sections opened with "Show all".
    pub show_all: HashSet<String>,
    /// Reviewed files opened again (their cards otherwise collapse to the file row).
    pub expanded: HashSet<String>,
    pub selection: Option<Selection>,
    /// A line drag in progress.
    pub drag: Option<LineDrag>,
    pub composer: Option<Composer>,
    /// The footer's general comment on the whole review (`ReviewState.summary`, a draft helmd
    /// keeps): saved when it changed and the reader moves on, sends, gives a verdict or closes.
    pub summary: TextEdit,
    /// `summary` was edited since it was last saved.
    pub summary_dirty: bool,
    pub follow_up: Option<FollowUp>,
    /// The thread is archived or gone (from the agent's thread list, or helmd refused a
    /// follow-up): the cards say so instead of offering "Follow up".
    pub thread_closed: Option<String>,
    /// Approve was held back: the unreviewed high-risk groups; the next Approve overrides.
    pub gate: Option<Vec<String>>,
    /// A verdict or send in flight.
    pub busy: bool,
    pub outcome: Option<Outcome>,
    /// Expanded to the whole window: how a review opens; ⇧⌘F or the header's button docks it in
    /// the side panel and back (`fullscreen.rs`).
    pub full: bool,
    /// The version on screen (its guide's head), sent as `head` with every call; None until an
    /// author guide is shown (helmd's flat guide, or a stale one, follows the branch).
    pub head: Option<String>,
    /// A newer version than the one on screen, offered and never shown by itself.
    pub newer: Option<ReviewGetResult>,
    /// The topmost hunk on screen (`V` marks its file), as the hunk list reports it.
    pub top_hunk: Option<String>,
    /// A click on a callstack row waiting for its hunk's text.
    pub jump: Option<jump::Jump>,
    /// The lines a click on a callstack row landed on, lit briefly.
    pub flash: Option<jump::Flash>,
    /// The guide's before/after images (its `:::gallery` blocks), decoding or decoded.
    pub gallery: gallery::Images,
    /// Each loaded hunk's lines with their syntax colours and word changes, made on first draw.
    painted: RefCell<HashMap<String, Rc<paint::HunkPaint>>>,
    /// Lookups over the skeleton and the reviewed marks, made again when either changed.
    index: RefCell<Option<Rc<index::Index>>>,
}

impl Review {
    pub fn new(thread_id: &str, item_id: Option<String>) -> Review {
        Review { thread_id: thread_id.to_string(), item_id, ..Default::default() }
    }

    pub fn guide(&self) -> Option<&ReviewGuide> {
        self.got.as_ref().map(|g| &g.guide)
    }

    /// A group or mechanical section is reviewed when marked so, or when every file it touches is.
    pub fn reviewed(&self, group: &str) -> bool {
        self.got.as_ref().is_some_and(|g| g.state.reviewed_groups.iter().any(|x| x == group)) || self.index().is_some_and(|x| x.section_done(group))
    }

    /// Every hunk id of a group or mechanical section.
    pub fn section_hunks(&self, id: &str) -> Vec<String> {
        let Some(g) = self.guide() else { return Vec::new() };
        if let Some(x) = g.groups.iter().find(|x| x.id == id) {
            return x.hunks.iter().map(|h| h.id.clone()).collect();
        }
        g.mechanical.iter().find(|m| m.id == id).map_or_else(Vec::new, |m| m.hunks.clone())
    }

    /// The file paths a group or mechanical section touches, in order, once each.
    pub fn section_files(&self, id: &str) -> Vec<String> {
        let mut seen = HashSet::new();
        self.section_hunks(id).iter().filter_map(|h| self.hunk_path(h)).filter(|p| seen.insert(p.clone())).collect()
    }

    /// A hunk's file path (the skeleton's, else the id's prefix).
    pub fn hunk_path(&self, id: &str) -> Option<String> {
        self.skeleton_hunk(id).map(|h| h.path.clone()).or_else(|| self.hunks.get(id).map(|h| h.path.clone()))
    }

    /// Every hunk of a file in the branch diff.
    pub fn file_hunks(&self, path: &str) -> Vec<String> {
        self.index().map_or_else(Vec::new, |x| x.file_hunks(path).to_vec())
    }

    /// A file is reviewed when all its hunks are (hunk marks are content-addressed, so a file a
    /// newer version changed comes back unreviewed and an unchanged one stays reviewed).
    pub fn file_reviewed(&self, path: &str) -> bool {
        self.index().is_some_and(|x| x.file_reviewed(path))
    }

    /// Every file in the branch diff.
    pub fn all_files(&self) -> Vec<String> {
        self.index().map_or_else(Vec::new, |x| x.files.clone())
    }

    /// Hunks the section draws, less those of reviewed files when "Hide reviewed" is on (a
    /// reviewed file opened again stays).
    pub fn visible_hunks<'a>(&self, ids: impl IntoIterator<Item = &'a str>) -> Vec<&'a str> {
        let hidden = |p: String| self.file_reviewed(&p) && !self.expanded.contains(&p);
        ids.into_iter().filter(|h| !(self.hide_reviewed && self.hunk_path(h).is_some_and(hidden))).collect()
    }

    /// High-risk groups not marked reviewed: what the soft gate warns about.
    pub fn unreviewed_high_risk(&self) -> Vec<&ReviewGroup> {
        self.guide().map_or_else(Vec::new, |g| g.groups.iter().filter(|x| x.risk == "high" && !self.reviewed(&x.id)).collect())
    }

    /// Comments not sent yet, oldest first.
    /// The general comment as it will be sent (the field's text, trimmed).
    pub fn summary_text(&self) -> String {
        self.summary.text.trim().to_string()
    }

    /// What "Send" sends: the line drafts, plus one for a general comment.
    pub fn send_count(&self) -> usize {
        self.drafts().len() + usize::from(!self.summary_text().is_empty())
    }

    /// Take helmd's draft general comment into the field unless the reader is editing it.
    pub fn sync_summary(&mut self) {
        if self.summary_dirty || self.summary.focused {
            return;
        }
        let saved = self.got.as_ref().and_then(|g| g.state.summary.clone()).unwrap_or_default();
        if self.summary.text != saved {
            self.summary = TextEdit::new(&saved);
        }
    }

    pub fn drafts(&self) -> Vec<&ReviewComment> {
        self.got.as_ref().map_or_else(Vec::new, |g| g.state.comments.iter().filter(|c| c.sent_at.is_none()).collect())
    }

    /// The sections in rail order, without the hidden ones (the one on screen always stays).
    pub fn steps(&self) -> Vec<Step> {
        let mut v = vec![Step::Overview];
        let Some(g) = self.guide() else { return v };
        for x in &g.groups {
            let step = Step::Group(x.id.clone());
            if !(self.hide_reviewed && self.reviewed(&x.id)) || self.step == step {
                v.push(step);
            }
        }
        for m in &g.mechanical {
            let step = Step::Mechanical(m.id.clone());
            let hidden = self.hide_mechanical || (self.hide_reviewed && self.reviewed(&m.id));
            if !hidden || self.step == step {
                v.push(step);
            }
        }
        v
    }

    fn neighbour(&self, forward: bool) -> Option<Step> {
        let steps = self.steps();
        let i = steps.iter().position(|s| *s == self.step).unwrap_or(0);
        if forward { steps.get(i + 1).cloned() } else { i.checked_sub(1).and_then(|i| steps.get(i).cloned()) }
    }

    /// The group or mechanical section id on screen.
    pub fn section_id(&self) -> Option<&str> {
        match &self.step {
            Step::Overview => None,
            Step::Group(id) | Step::Mechanical(id) => Some(id),
        }
    }

    /// Hunk ids the step draws: a group's, a mechanical section's sample (all, capped, after
    /// "Show all").
    pub fn shown_hunks(&self, step: &Step) -> Vec<String> {
        let Some(g) = self.guide() else { return Vec::new() };
        match step {
            Step::Overview => Vec::new(),
            Step::Group(id) => g.groups.iter().find(|x| &x.id == id).map_or_else(Vec::new, |x| x.hunks.iter().map(|h| h.id.clone()).collect()),
            Step::Mechanical(id) => g.mechanical.iter().find(|m| &m.id == id).map_or_else(Vec::new, |m| {
                if self.show_all.contains(id) {
                    m.hunks.iter().take(MECHANICAL_SHOWN).cloned().collect()
                } else if m.sample.is_empty() {
                    m.hunks.iter().take(1).cloned().collect()
                } else {
                    m.sample.clone()
                }
            }),
        }
    }

    /// A loaded hunk's lines and paint, made once per hunk text.
    fn painted(&self, id: &str) -> Option<Rc<paint::HunkPaint>> {
        let h = self.hunks.get(id)?;
        if let Some(p) = self.painted.borrow().get(id).filter(|p| p.is_of(h)) {
            return Some(p.clone());
        }
        let p = Rc::new(paint::HunkPaint::of(h));
        self.painted.borrow_mut().insert(id.to_string(), p.clone());
        Some(p)
    }

    /// A hunk's stats and excerpt from the skeleton.
    pub fn skeleton_hunk(&self, id: &str) -> Option<&ReviewHunk> {
        let (file, hunk) = self.index()?.place(id)?;
        self.got.as_ref()?.skeleton.files.get(file)?.hunks.get(hunk)
    }

    /// Comments on the version on screen (and those from before versions), where `f` says.
    fn comments_on<'a>(&'a self, f: impl Fn(&ReviewAnchor) -> bool + 'a) -> impl Iterator<Item = &'a ReviewComment> + 'a {
        self.got.iter().flat_map(|g| g.state.comments.iter()).filter(move |c| !self.earlier(c) && f(&c.anchor))
    }

    /// Written on another version than the one on screen.
    pub fn earlier(&self, c: &ReviewComment) -> bool {
        c.guide_head.as_deref().is_some_and(|h| self.guide().is_some_and(|g| g.head != h))
    }

    /// The versions helmd knows, oldest first.
    pub fn versions(&self) -> &[ReviewVersion] {
        self.got.as_ref().map_or(&[], |g| g.versions.as_slice())
    }

    /// "v2" for a guide head, when it is a version.
    pub fn version_label(&self, head: &str) -> Option<String> {
        self.versions().iter().find(|v| v.head == head).map(|v| format!("v{}", v.revision))
    }

    /// The version on screen when it is not the latest: `(on screen, latest)` revisions. An older
    /// version is read-only: no new comments or edits, no verdict (they apply to the latest).
    pub fn older(&self) -> Option<(u32, u32)> {
        let g = self.got.as_ref()?;
        if g.guide.source != "author" {
            return None;
        }
        let all = &g.versions;
        let i = all.iter().position(|v| v.head == g.guide.head)?;
        let on = all[i].revision;
        if let Some(n) = &self.newer {
            let latest = n.guide.revision.or_else(|| n.versions.last().map(|v| v.revision)).unwrap_or(on + 1);
            return Some((on, latest.max(on + 1)));
        }
        (i + 1 < all.len()).then(|| (on, all[all.len() - 1].revision))
    }

    /// Changes were requested on the version on screen and no newer one is here yet.
    pub fn awaiting_changes(&self) -> bool {
        let Some(g) = &self.got else { return false };
        self.newer.is_none()
            && g.state.verdict.as_ref().is_some_and(|v| v.kind == "changes_requested" && v.guide_head.as_deref().is_none_or(|h| h == g.guide.head))
    }

    /// Where the reader lands in a newly loaded version: the section sharing the most of the
    /// hunks they were on, else one touching the same files, else the same id, else the overview.
    fn place_for(&self, old: &Step, hunks: &[String]) -> Step {
        let Some(g) = self.guide() else { return Step::Overview };
        if *old == Step::Overview {
            return Step::Overview;
        }
        let sections = g
            .groups
            .iter()
            .map(|x| (Step::Group(x.id.clone()), x.hunks.iter().map(|h| h.id.as_str()).collect::<Vec<_>>()))
            .chain(g.mechanical.iter().map(|m| (Step::Mechanical(m.id.clone()), m.hunks.iter().map(String::as_str).collect())));
        let file = |h: &str| h.split('#').next().unwrap_or(h).to_string();
        let files: HashSet<String> = hunks.iter().map(|h| file(h)).collect();
        let mut by_hunks: Option<(usize, Step)> = None;
        let mut by_file: Option<Step> = None;
        for (step, ids) in sections {
            let n = ids.iter().filter(|h| hunks.iter().any(|x| x == *h)).count();
            if n > 0 && by_hunks.as_ref().is_none_or(|(m, _)| n > *m) {
                by_hunks = Some((n, step.clone()));
            }
            if by_file.is_none() && ids.iter().any(|h| files.contains(&file(h))) {
                by_file = Some(step);
            }
        }
        by_hunks.map(|(_, s)| s).or(by_file).unwrap_or_else(|| old.clone())
    }
}

/// A line of a hunk: its mark, text, and old/new line numbers.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DiffLine {
    pub mark: char,
    pub text: String,
    pub old: Option<u32>,
    pub new: Option<u32>,
}

pub fn diff_lines(h: &ReviewHunkText) -> Vec<DiffLine> {
    let (mut old, mut new) = (h.old_start, h.new_start);
    h.lines
        .iter()
        .map(|l| {
            let mut chars = l.chars();
            let mark = chars.next().unwrap_or(' ');
            let text = chars.as_str().to_string();
            let (o, n) = match mark {
                '+' => (None, Some(new)),
                '-' => (Some(old), None),
                _ => (Some(old), Some(new)),
            };
            if o.is_some() {
                old += 1;
            }
            if n.is_some() {
                new += 1;
            }
            DiffLine { mark, text, old: o, new: n }
        })
        .collect()
}

/// The anchor of lines `from..=to`: new-side numbers, or old-side when only removed lines are
/// picked.
pub fn line_anchor(hunk: &str, lines: &[DiffLine], from: usize, to: usize) -> ReviewAnchor {
    let picked = lines.get(from..=to.min(lines.len().saturating_sub(1))).unwrap_or(&[]);
    let news: Vec<u32> = picked.iter().filter_map(|l| l.new).collect();
    let (side, nums) = if news.is_empty() { ("old", picked.iter().filter_map(|l| l.old).collect::<Vec<_>>()) } else { ("new", news) };
    ReviewAnchor {
        hunk_id: Some(hunk.to_string()),
        start_line: nums.first().copied(),
        end_line: nums.last().copied().filter(|e| Some(*e) != nums.first().copied()),
        side: (side == "old").then(|| "old".to_string()),
        group_id: None,
    }
}

/// The line of `hunk` under window height `y`, clamped to the hunk's first and last drawn line.
pub fn line_at(elements: &[rune::ElementInfo], hunk: &str, y: f32) -> Option<usize> {
    let prefix = format!("review-line-{hunk}-");
    let rows = elements.iter().filter_map(|e| {
        let i = e.key.as_deref()?.strip_prefix(&prefix)?.parse::<usize>().ok()?;
        (e.visible[3] > 0.0).then_some((i, e.visible[1], e.visible[1] + e.visible[3]))
    });
    let mut best: Option<(usize, f32)> = None;
    for (i, top, bottom) in rows {
        let dist = if y < top {
            top - y
        } else if y >= bottom {
            y - bottom
        } else {
            0.0
        };
        if best.is_none_or(|(_, b)| dist < b) {
            best = Some((i, dist));
        }
    }
    best.map(|(i, _)| i)
}

/// Whether line `i` of `lines` is in the lines `a` comments on.
fn anchor_covers(a: &ReviewAnchor, lines: &[DiffLine], i: usize) -> bool {
    let (Some(start), Some(l)) = (a.start_line, lines.get(i)) else { return false };
    let end = a.end_line.unwrap_or(start);
    let n = if a.side.as_deref() == Some("old") { l.old } else { l.new.or(l.old) };
    n.is_some_and(|n| start <= n && n <= end)
}

/// The index of the line a line comment ends on, to draw it under.
fn anchor_end_index(a: &ReviewAnchor, lines: &[DiffLine]) -> Option<usize> {
    let end = a.end_line.or(a.start_line)?;
    let old = a.side.as_deref() == Some("old");
    lines.iter().position(|l| if old { l.old == Some(end) } else { l.new == Some(end) })
}

/// "lines 12–14", "line 3 (old)".
fn lines_label(a: &ReviewAnchor) -> Option<String> {
    let start = a.start_line?;
    let mut s = match a.end_line.filter(|e| *e != start) {
        Some(e) => format!("lines {start}–{e}"),
        None => format!("line {start}"),
    };
    if a.side.as_deref() == Some("old") {
        s.push_str(" (old)");
    }
    Some(s)
}

/// The open needs-you item a verdict on `thread_id` answers, as helmd picks it: linked to the
/// review, else about the thread with an "Approve" option.
pub fn verdict_item<'a>(s: &'a App, thread_id: &str, item_id: Option<&str>) -> Option<(&'a str, &'a DigestItem)> {
    let st = s.status.as_ref()?;
    let link = format!("{LINK_PREFIX}{thread_id}");
    let open = || {
        st.agents
            .iter()
            .flat_map(|a| a.digest.needs_you.iter().map(move |i| (a.name.as_str(), i)))
            .filter(|(_, i)| i.answer.is_none() && i.command.is_none())
    };
    // A named item that is no longer open (an earlier verdict answered it) names nothing.
    if let Some(found) = item_id.and_then(|id| open().find(|(_, i)| i.id == id)) {
        return Some(found);
    }
    open().find(|(_, i)| i.link.as_deref().map(str::trim) == Some(link.as_str())).or_else(|| {
        open().find(|(_, i)| {
            i.thread_id.as_deref() == Some(thread_id) && i.options.iter().any(|o| o.label.trim().to_lowercase().starts_with("approve"))
        })
    })
}

fn short(sha: &str) -> &str {
    sha.get(..7).unwrap_or(sha)
}

impl App {
    /// Open a thread's review expanded to the whole window (closing an artifact in the panel),
    /// however it is opened; beside an expanded conversation it opens in the side panel instead.
    /// The collapse button (⇧⌘F) docks it in the side panel; Esc closes it (`fullscreen.rs`).
    /// `item_id`: the needs-you item it was opened from, which the verdict answers.
    pub fn open_review(&mut self, thread_id: &str, item_id: Option<String>) {
        let full = !self.is_thread_expanded();
        if self.review.as_ref().is_some_and(|r| r.thread_id == thread_id) {
            if item_id.is_some()
                && let Some(r) = self.review.as_mut()
            {
                r.item_id = item_id;
            }
            if let Some(r) = self.review.as_mut() {
                r.full = r.full || full;
            }
            self.open_inspector();
            return;
        }
        self.artifacts.panel = None;
        self.artifacts.full.on = false;
        let mut review = Review::new(thread_id, item_id);
        review.full = full;
        self.review = Some(review);
        self.open_inspector();
        // A diff wants room: the panel opens at its widest.
        let max = self.inspector.max_width();
        if self.inspector.width() < max {
            self.inspector.set_width(max);
        }
        self.review_fetch();
    }

    pub fn close_review(&mut self) {
        self.review_save_summary();
        self.review = None;
        if self.thread.is_none() && self.artifacts.panel.is_none() {
            self.inspector.set_open(false);
        }
    }

    /// `review.get`: guide, skeleton and state of the version on screen (the newest at first).
    fn review_fetch(&mut self) {
        let head = self.review.as_ref().and_then(|r| r.head.clone());
        self.review_open_version(head);
    }

    /// Load a version (`head`; None: the newest) in place of the one on screen.
    pub fn review_open_version(&mut self, head: Option<String>) {
        let Some(r) = &self.review else { return };
        let id = r.thread_id.clone();
        let mut params = json!({ "threadId": id });
        if let Some(h) = &head {
            params["head"] = json!(h);
        }
        self.call("review.get", params, move |s, _, reply| {
            if !s.review.as_ref().is_some_and(|r| r.thread_id == id) {
                return;
            }
            match reply {
                Ok(v) => s.review_show(serde_json::from_value(v).unwrap_or_default(), head),
                Err(e) => {
                    if let Some(r) = s.review.as_mut() {
                        r.error = Some(e.message);
                    }
                }
            }
        });
    }

    /// "Load v2": the newer version offered in the header.
    pub fn review_load_newer(&mut self) {
        let Some(n) = self.review.as_ref().and_then(|r| r.newer.as_ref()) else { return };
        let head = (n.guide.source == "author").then(|| n.guide.head.clone());
        self.review_open_version(head);
    }

    /// Show a `review.get` result. Another version keeps the reader's place (`place_for`), the
    /// composer and the toggles; the loaded hunk text and a line pick go.
    pub(crate) fn review_show(&mut self, got: ReviewGetResult, asked: Option<String>) {
        let Some(r) = self.review.as_mut() else { return };
        let same = r.got.as_ref().is_some_and(|g| g.head == got.head && g.guide.head == got.guide.head && g.guide.created_at == got.guide.created_at);
        let (old_step, old_hunks) = (r.step.clone(), r.shown_hunks(&r.step));
        if !same {
            r.hunks.clear();
            r.painted.get_mut().clear();
            r.top_hunk = None;
            r.loading.clear();
            r.selection = None;
            r.gate = None;
        }
        r.head = asked.or_else(|| (got.guide.source == "author" && got.stale.is_none()).then(|| got.guide.head.clone()));
        if r.newer.as_ref().is_some_and(|n| n.guide.head == got.guide.head && n.guide.created_at == got.guide.created_at) {
            r.newer = None;
        }
        r.got = Some(got);
        r.index.take();
        r.error = None;
        r.sync_summary();
        if !same {
            r.step = r.place_for(&old_step, &old_hunks);
        }
        self.review_load_gallery();
        let Some(r) = self.review.as_mut() else { return };
        if r.steps().iter().all(|x| *x != r.step) {
            r.step = Step::Overview;
        }
        self.review_load_hunks();
        if self.find.open {
            self.review_find_load();
        }
    }

    /// A guide was published: fetch the newest version and offer it (never shown by itself).
    fn review_check_newer(&mut self) {
        let Some(r) = &self.review else { return };
        let id = r.thread_id.clone();
        self.call("review.get", json!({ "threadId": id }), move |s, _, reply| {
            let Ok(v) = reply else { return };
            let got: ReviewGetResult = serde_json::from_value(v).unwrap_or_default();
            if s.review.as_ref().is_some_and(|r| r.thread_id == id && r.got.is_none()) {
                return s.review_show(got, None);
            }
            let Some(r) = s.review.as_mut().filter(|r| r.thread_id == id) else { return };
            let Some(shown) = r.got.as_mut() else { return };
            shown.versions = got.versions.clone();
            let other = got.guide.head != shown.guide.head || got.guide.created_at != shown.guide.created_at;
            if got.guide.source == "author" && other {
                r.newer = Some(got);
            }
        });
    }

    /// The hunks of the section on screen that are not loaded yet.
    fn review_load_hunks(&mut self) {
        let Some(r) = self.review.as_mut() else { return };
        let want: Vec<String> = r.shown_hunks(&r.step).into_iter().filter(|h| !r.hunks.contains_key(h) && !r.loading.contains(h)).collect();
        self.review_load(want);
    }

    pub fn review_go(&mut self, step: Step) {
        self.review_save_summary();
        let Some(r) = self.review.as_mut() else { return };
        if r.step != step {
            r.selection = None;
            if r.composer.as_ref().is_some_and(|c| c.field.text.trim().is_empty()) {
                r.composer = None;
            }
        }
        r.step = step;
        self.review_load_hunks();
    }

    /// `J` / Next, `K` / Previous.
    pub fn review_step(&mut self, forward: bool) {
        if let Some(next) = self.review.as_ref().and_then(|r| r.neighbour(forward)) {
            self.review_go(next);
        }
    }

    /// Mark a group or mechanical section reviewed (or not), with all its files; kept by helmd.
    pub fn review_mark(&mut self, section: &str, on: bool) {
        let Some(r) = self.review.as_ref() else { return };
        let hunks = r.section_files(section).iter().flat_map(|p| r.file_hunks(p)).collect();
        self.review_mark_marks(hunks, Some(section), on, false);
    }

    /// The rail menu's mark: only the section's own hunks, so a file split with another section
    /// counts as reviewed once both are.
    pub fn review_mark_section_only(&mut self, section: &str, on: bool) {
        let Some(r) = self.review.as_ref() else { return };
        let hunks = r.section_hunks(section);
        self.review_mark_marks(hunks, Some(section), on, true);
    }

    /// Mark one file reviewed (or not) in every card and group it shows in.
    pub fn review_mark_file(&mut self, path: &str, on: bool) {
        let Some(r) = self.review.as_ref() else { return };
        let hunks = r.file_hunks(path);
        self.review_mark_marks(hunks, None, on, false);
    }

    /// Mark hunks and maybe a section; the groups whose derived state changes go along, so
    /// helmd's high-risk gate sees what the rail shows. Unmarking with `section_only` leaves the
    /// marks of other sections that share a file.
    fn review_mark_marks(&mut self, hunks: Vec<String>, section: Option<&str>, on: bool, section_only: bool) {
        let Some(r) = self.review.as_mut() else { return };
        if r.got.is_none() {
            return;
        }
        let sections: Vec<String> =
            r.guide().map_or_else(Vec::new, |g| g.groups.iter().map(|x| x.id.clone()).chain(g.mechanical.iter().map(|m| m.id.clone())).collect());
        let Some(g) = r.got.as_mut() else { return };
        let st = &mut g.state;
        let before_h = st.reviewed_hunks.clone();
        let before_g = st.reviewed_groups.clone();
        if on {
            let mut have: HashSet<String> = st.reviewed_hunks.iter().cloned().collect();
            st.reviewed_hunks.extend(hunks.iter().filter(|h| have.insert((*h).clone())).cloned());
        } else {
            let gone: HashSet<&String> = hunks.iter().collect();
            st.reviewed_hunks.retain(|h| !gone.contains(h));
        }
        if let Some(id) = section {
            if on && !st.reviewed_groups.iter().any(|x| x == id) {
                st.reviewed_groups.push(id.to_string());
            }
            if !on {
                st.reviewed_groups.retain(|x| x != id);
            }
        }
        r.index.take();
        // Groups follow their files: all reviewed marks the group, one unmarked unmarks it.
        if on {
            let done: Vec<String> = sections
                .iter()
                .filter(|id| {
                    let f = r.section_files(id);
                    !f.is_empty() && f.iter().all(|p| r.file_reviewed(p))
                })
                .cloned()
                .collect();
            let st = &mut r.got.as_mut().expect("got").state;
            for id in done {
                if !st.reviewed_groups.contains(&id) {
                    st.reviewed_groups.push(id);
                }
            }
        } else {
            let touched: Vec<String> =
                sections.iter().filter(|id| !section_only && r.section_hunks(id).iter().any(|h| hunks.contains(h))).cloned().collect();
            r.got.as_mut().expect("got").state.reviewed_groups.retain(|x| !touched.contains(x));
        }
        if on && r.gate.is_some() {
            let left: Vec<String> = r.unreviewed_high_risk().iter().map(|g| g.id.clone()).collect();
            r.gate = (!left.is_empty()).then_some(left);
        }
        let st = &r.got.as_ref().expect("got").state;
        let diff = |now: &[String], was: &[String]| -> Vec<String> {
            let was: HashSet<&String> = was.iter().collect();
            now.iter().filter(|x| !was.contains(x)).cloned().collect()
        };
        let (add_h, rem_h) = (diff(&st.reviewed_hunks, &before_h), diff(&before_h, &st.reviewed_hunks));
        let (add_g, rem_g) = (diff(&st.reviewed_groups, &before_g), diff(&before_g, &st.reviewed_groups));
        if add_h.is_empty() && rem_h.is_empty() && add_g.is_empty() && rem_g.is_empty() {
            return;
        }
        let mut params = json!({ "threadId": r.thread_id });
        if !add_h.is_empty() || !add_g.is_empty() {
            params["reviewed"] = json!({ "groups": add_g, "hunks": add_h });
        }
        if !rem_h.is_empty() || !rem_g.is_empty() {
            params["unreviewed"] = json!({ "groups": rem_g, "hunks": rem_h });
        }
        self.review_set_state(params);
    }

    /// `V`: toggle the file of the topmost card on screen.
    pub fn review_toggle_visible_file(&mut self) {
        let Some(r) = self.review.as_ref() else { return };
        let shown = r.shown_hunks(&r.step);
        let id = r.top_hunk.clone().filter(|id| shown.contains(id)).or_else(|| shown.first().cloned());
        let Some(path) = id.and_then(|id| r.hunk_path(&id)) else { return };
        let on = !r.file_reviewed(&path);
        self.review_mark_file(&path, on);
    }

    /// `R`: mark the section on screen reviewed and go on.
    pub fn review_mark_and_next(&mut self) {
        let Some(id) = self.review.as_ref().and_then(|r| r.section_id().map(str::to_string)) else {
            return self.review_step(true);
        };
        self.review_mark(&id, true);
        self.review_step(true);
    }

    /// `J`, `K`, `R`, `Shift-R` while a review is open and nothing else takes letters.
    pub fn review_key(&mut self, ev: &KeyEvent) -> bool {
        let Some(r) = &self.review else { return false };
        if r.composer.is_some() || r.summary.focused || self.need.is_some() || !self.dispatch.dialogs.is_empty() || self.markup.on {
            return false;
        }
        if ev.mods.cmd || ev.mods.alt || ev.mods.ctrl || ev.mods.logo {
            return false;
        }
        let Key::Text(t) = &ev.key else { return false };
        match t.to_lowercase().as_str() {
            "j" => self.review_step(true),
            "k" => self.review_step(false),
            "r" if ev.mods.shift || t == "R" => {
                if let Some(id) = r.section_id().map(str::to_string) {
                    self.review_mark(&id, false);
                }
            }
            "r" => self.review_mark_and_next(),
            "v" => self.review_toggle_visible_file(),
            _ => return false,
        }
        true
    }

    fn review_set_state(&mut self, mut params: Value) {
        let Some(r) = &self.review else { return };
        let id = r.thread_id.clone();
        if let Some(h) = &r.head {
            params["head"] = json!(h);
        }
        self.call("review.setState", params, move |s, _, reply| {
            let Some(r) = s.review.as_mut().filter(|r| r.thread_id == id) else { return };
            match reply {
                Ok(v) => {
                    let res: ReviewSetStateResult = serde_json::from_value(v).unwrap_or_default();
                    if let Some(g) = r.got.as_mut() {
                        g.state = res.state;
                    }
                    r.sync_summary();
                }
                Err(e) => r.outcome = Some(Outcome { ok: false, text: e.message }),
            }
        });
    }

    /// Save the general comment as a draft when it changed (not on an older version, which is
    /// read-only); `then` runs once helmd has it (at once when there was nothing to save).
    fn review_save_summary_then(&mut self, then: impl FnOnce(&mut App) + Send + 'static) {
        let Some(r) = self.review.as_mut().filter(|r| r.summary_dirty && r.older().is_none()) else { return then(self) };
        r.summary_dirty = false;
        let id = r.thread_id.clone();
        let mut params = json!({ "threadId": id, "summary": r.summary_text() });
        if let Some(h) = &r.head {
            params["head"] = json!(h);
        }
        self.call("review.setState", params, move |s, _, reply| {
            let Some(r) = s.review.as_mut().filter(|r| r.thread_id == id) else { return };
            match reply {
                Ok(v) => {
                    let res: ReviewSetStateResult = serde_json::from_value(v).unwrap_or_default();
                    if let Some(g) = r.got.as_mut() {
                        g.state = res.state;
                    }
                    then(s);
                }
                Err(e) => {
                    r.summary_dirty = true;
                    r.outcome = Some(Outcome { ok: false, text: e.message });
                }
            }
        });
    }

    pub fn review_save_summary(&mut self) {
        self.review_save_summary_then(|_| {});
    }

    /// `review.changed`: a guide was published (a new version is offered) or the state changed
    /// (marks, drafts, replies; read for the version on screen).
    pub fn on_review_changed(&mut self, thread_id: Option<&str>, change: Option<&str>) {
        let Some(r) = &self.review else { return };
        if thread_id != Some(r.thread_id.as_str()) {
            return;
        }
        if change != Some("state") {
            return self.review_check_newer();
        }
        if !r.busy {
            let id = r.thread_id.clone();
            let mut params = json!({ "threadId": id });
            if let Some(h) = &r.head {
                params["head"] = json!(h);
            }
            self.call("review.state", params, move |s, _, reply| {
                if let (Some(r), Ok(v)) = (s.review.as_mut().filter(|r| r.thread_id == id), reply)
                    && let Some(g) = r.got.as_mut()
                {
                    g.state = serde_json::from_value::<ReviewStateResult>(v).unwrap_or_default().state;
                    r.sync_summary();
                }
            });
        }
    }

    /// A click on a diff line: pick it, or extend a one-line pick in the same hunk to it, or
    /// (clicking the picked line again) drop the pick.
    pub fn review_pick_line(&mut self, hunk: &str, i: usize) {
        let Some(r) = self.review.as_mut() else { return };
        r.selection = match r.selection.take() {
            Some(sel) if sel.hunk == hunk && sel.from == sel.to && sel.from == i => None,
            Some(sel) if sel.hunk == hunk && sel.from == sel.to => {
                Some(Selection { hunk: hunk.to_string(), from: sel.from.min(i), to: sel.from.max(i) })
            }
            _ => Some(Selection { hunk: hunk.to_string(), from: i, to: i }),
        };
    }

    /// The pointer went down on a diff line.
    pub fn review_line_down(&mut self, hunk: &str, i: usize) {
        if let Some(r) = self.review.as_mut() {
            r.drag = Some(LineDrag { hunk: hunk.to_string(), start: i, moved: false });
        }
    }

    /// The held pointer is over line `i` of the drag's hunk: select the start..i range.
    pub fn review_line_drag_to(&mut self, i: usize) {
        let Some(r) = self.review.as_mut() else { return };
        let Some(d) = r.drag.as_mut() else { return };
        if i == d.start && !d.moved {
            return;
        }
        d.moved = true;
        r.selection = Some(Selection { hunk: d.hunk.clone(), from: d.start.min(i), to: d.start.max(i) });
    }

    /// The pointer was released: a drag opens the composer on its range, a click picks.
    pub fn review_line_up(&mut self) {
        let Some(d) = self.review.as_mut().and_then(|r| r.drag.take()) else { return };
        if d.moved {
            self.review_compose_lines();
        } else {
            self.review_pick_line(&d.hunk, d.start);
        }
    }

    fn review_line_drag(&mut self, hunk: &str, i: usize, d: &rune::Drag, tx: &mut Tx) {
        match d.phase {
            rune::Phase::Down => self.review_line_down(hunk, i),
            rune::Phase::Move | rune::Phase::Up => {
                let up = d.phase == rune::Phase::Up;
                if up && d.cancelled() {
                    if let Some(r) = self.review.as_mut() {
                        r.drag = None;
                    }
                    return;
                }
                let y = d.window_point()[1];
                let h = hunk.to_string();
                tx.read_elements(move |s: &mut App, elements, _| {
                    if let Some(at) = line_at(elements, &h, y) {
                        s.review_line_drag_to(at);
                    }
                    if up {
                        s.review_line_up();
                    }
                });
            }
        }
    }

    /// Start a comment on `anchor` (a group, a hunk, or the picked lines).
    pub fn review_compose(&mut self, anchor: ReviewAnchor) {
        let Some(r) = self.review.as_mut().filter(|r| r.older().is_none()) else { return };
        let mut field = TextEdit::new("");
        field.focused = true;
        r.composer = Some(Composer { anchor, field, ..Default::default() });
    }

    /// Comment on the picked lines.
    pub fn review_compose_lines(&mut self) {
        let Some(r) = self.review.as_ref() else { return };
        let Some(sel) = r.selection.clone() else { return };
        let Some(h) = r.hunks.get(&sel.hunk) else { return };
        let anchor = line_anchor(&sel.hunk, &diff_lines(h), sel.from, sel.to);
        self.review_compose(anchor);
    }

    pub fn review_edit_comment(&mut self, id: &str) {
        let Some(r) = self.review.as_mut().filter(|r| r.older().is_none()) else { return };
        let Some(c) = r.got.as_ref().and_then(|g| g.state.comments.iter().find(|c| c.id == id)).cloned() else { return };
        let mut field = TextEdit::new(&c.text);
        field.focused = true;
        r.composer = Some(Composer { anchor: c.anchor, field, editing: Some(c.id), ..Default::default() });
    }

    pub fn review_compose_cancel(&mut self) {
        if let Some(r) = self.review.as_mut() {
            r.composer = None;
        }
    }

    /// Save the composer as a draft (new, or the edited one's new text).
    pub fn review_compose_submit(&mut self) {
        let Some(r) = self.review.as_mut() else { return };
        let Some(c) = r.composer.as_ref() else { return };
        let body = c.field.text.trim().to_string();
        if body.is_empty() || c.asking {
            return;
        }
        let c = r.composer.take().unwrap_or_default();
        r.selection = None;
        let id = c.editing.clone().unwrap_or_else(crate::annotate::new_id);
        let now = crate::activity::format_iso_ms(crate::activity::now_ms());
        if let Some(g) = r.got.as_mut() {
            let guide_head = (g.guide.source == "author").then(|| g.guide.head.clone());
            let comment = ReviewComment {
                id: id.clone(),
                anchor: c.anchor.clone(),
                text: body.clone(),
                created_at: now,
                sent_at: None,
                asked: false,
                replies: Vec::new(),
                guide_head,
                collapsed: false,
            };
            match g.state.comments.iter_mut().find(|x| x.id == id) {
                Some(x) => x.text = body.clone(),
                None => g.state.comments.push(comment),
            }
        }
        let anchor = serde_json::to_value(AnchorOut::from(&c.anchor)).unwrap_or(Value::Null);
        let params = json!({ "threadId": r.thread_id, "comment": { "id": id, "anchor": anchor, "text": body } });
        self.review_set_state(params);
    }

    /// "Ask": send the composer's comment (new, or the draft being edited) to the thread now as a
    /// question (`review.ask`), without a verdict. The composer waits and closes once helmd has
    /// it; the card then shows "asked · waiting for an answer" until the thread replies. A
    /// refusal (the thread archived) keeps the text, with the reason.
    pub fn review_compose_ask(&mut self) {
        let closed = self.review.as_ref().and_then(|r| self.review_thread_closed(r));
        let Some(r) = self.review.as_mut() else { return };
        let Some(c) = r.composer.as_mut() else { return };
        let body = c.field.text.trim().to_string();
        if body.is_empty() || c.asking {
            return;
        }
        if let Some(why) = closed {
            c.error = Some(why);
            return;
        }
        c.asking = true;
        c.error = None;
        let id = c.editing.clone().unwrap_or_else(crate::annotate::new_id);
        let anchor = serde_json::to_value(AnchorOut::from(&c.anchor)).unwrap_or(Value::Null);
        let thread_id = r.thread_id.clone();
        let mut params = json!({ "threadId": thread_id, "comment": { "id": id, "anchor": anchor, "text": body } });
        if let Some(h) = &r.head {
            params["head"] = json!(h);
        }
        self.call("review.ask", params, move |s, _, reply| {
            let Some(r) = s.review.as_mut().filter(|r| r.thread_id == thread_id) else { return };
            match reply {
                Ok(v) => {
                    let comment: ReviewComment = serde_json::from_value(v.get("comment").cloned().unwrap_or(Value::Null)).unwrap_or_default();
                    if let Some(g) = r.got.as_mut()
                        && comment.id == id
                    {
                        match g.state.comments.iter_mut().find(|x| x.id == id) {
                            Some(x) => *x = comment,
                            None => g.state.comments.push(comment),
                        }
                    }
                    if r.composer.as_ref().is_some_and(|c| c.asking) {
                        r.composer = None;
                        r.selection = None;
                    }
                }
                Err(e) => {
                    if e.message.contains("archived") {
                        r.thread_closed = Some(e.message.clone());
                    }
                    if let Some(c) = r.composer.as_mut() {
                        c.asking = false;
                        c.error = Some(e.message);
                    }
                }
            }
        });
    }

    /// "Follow up" on a comment the thread answered: its field opens in the card, focused.
    pub fn review_follow_up_start(&mut self, id: &str) {
        let closed = self.review.as_ref().and_then(|r| self.review_thread_closed(r));
        let Some(r) = self.review.as_mut() else { return };
        if let Some(why) = closed {
            r.thread_closed = Some(why);
            return;
        }
        if r.follow_up.as_ref().is_some_and(|f| f.id == id) {
            return;
        }
        let mut field = TextEdit::default();
        field.focused = true;
        r.follow_up = Some(FollowUp { id: id.to_string(), field, ..Default::default() });
    }

    pub fn review_follow_up_cancel(&mut self) {
        if let Some(r) = self.review.as_mut() {
            r.follow_up = None;
        }
    }

    /// Send the follow-up (`review.followUp`): it shows in the card at once, the card waits for
    /// the thread's answer, and a refusal (the thread archived) puts the text back with the reason.
    pub fn review_follow_up_send(&mut self) {
        let Some(r) = self.review.as_mut() else { return };
        let Some(f) = r.follow_up.as_mut() else { return };
        let text = f.field.text.trim().to_string();
        if text.is_empty() || f.sending {
            return;
        }
        f.sending = true;
        f.error = None;
        let comment_id = f.id.clone();
        let thread_id = r.thread_id.clone();
        let Some(g) = r.got.as_mut() else { return };
        // The version on screen (an author guide's head): the follow-up records it, like comments.
        let guide_head = (g.guide.source == "author").then(|| g.guide.head.clone());
        let Some(c) = g.state.comments.iter_mut().find(|c| c.id == comment_id) else { return };
        let before = c.clone();
        let at = crate::activity::format_iso_ms(crate::activity::now_ms());
        c.replies.push(ReviewCommentReply {
            id: Some("pending".into()),
            author: Some(REPLY_USER.into()),
            text: text.clone(),
            created_at: at,
            guide_head: guide_head.clone(),
        });
        let mut params = json!({ "threadId": thread_id, "commentId": comment_id, "text": text });
        if let Some(h) = guide_head {
            params["guideHead"] = json!(h);
        }
        self.call("review.followUp", params, move |s, _, reply| {
            let Some(r) = s.review.as_mut().filter(|r| r.thread_id == thread_id) else { return };
            let slot = r.got.as_mut().and_then(|g| g.state.comments.iter_mut().find(|c| c.id == before.id));
            match reply {
                Ok(v) => {
                    let res: ReviewFollowUpResult = serde_json::from_value(v).unwrap_or_default();
                    if let Some(c) = slot
                        && res.comment.id == before.id
                    {
                        *c = res.comment;
                    }
                    if r.follow_up.as_ref().is_some_and(|f| f.id == before.id) {
                        r.follow_up = None;
                    }
                }
                Err(e) => {
                    if let Some(c) = slot {
                        *c = before;
                    }
                    if e.message.contains("archived") {
                        r.thread_closed = Some(e.message.clone());
                    }
                    if let Some(f) = r.follow_up.as_mut() {
                        f.sending = false;
                        f.error = Some(e.message);
                    }
                }
            }
        });
    }

    /// Why follow-ups cannot reach the review's thread, when the agent's thread list says so.
    fn review_thread_closed(&self, r: &Review) -> Option<String> {
        if let Some(why) = &r.thread_closed {
            return Some(why.clone());
        }
        let agent = r.got.as_ref()?.agent_id.as_str();
        let d = self.agents.get(agent)?;
        let t = std::iter::once(&d.thread).chain(d.work_threads.iter()).find(|t| t.id == r.thread_id)?;
        (t.state == "archived").then(|| format!("Thread {} is archived, so nobody would answer a follow-up.", r.thread_id))
    }

    /// Fold or unfold a sent comment's conversation; helmd keeps it (`collapse`), and a new
    /// reply unfolds it there.
    pub fn review_collapse_comment(&mut self, id: &str, collapsed: bool) {
        let Some(r) = self.review.as_mut() else { return };
        if let Some(c) = r.got.as_mut().and_then(|g| g.state.comments.iter_mut().find(|c| c.id == id)) {
            c.collapsed = collapsed;
        }
        let params = json!({ "threadId": r.thread_id, "collapse": { "commentId": id, "collapsed": collapsed } });
        self.review_set_state(params);
    }

    pub fn review_delete_comment(&mut self, id: &str) {
        let Some(r) = self.review.as_mut() else { return };
        if let Some(g) = r.got.as_mut() {
            g.state.comments.retain(|c| c.id != id || c.sent_at.is_some());
        }
        let params = json!({ "threadId": r.thread_id, "deleteComment": id });
        self.review_set_state(params);
    }

    /// "Send n comments": the drafts and the general comment to the crew thread, as one message.
    pub fn review_send_comments(&mut self) {
        let Some(r) = self.review.as_ref() else { return };
        if r.busy || r.send_count() == 0 || r.older().is_some() {
            return;
        }
        self.review_save_summary_then(|s| s.review_send_drafts());
    }

    fn review_send_drafts(&mut self) {
        let Some(r) = self.review.as_mut() else { return };
        let Some(g) = &r.got else { return };
        let general = g.state.summary.as_deref().is_some_and(|t| !t.trim().is_empty());
        if r.busy || (r.drafts().is_empty() && !general) {
            return;
        }
        r.busy = true;
        let (agent, id) = (g.agent_id.clone(), r.thread_id.clone());
        self.call("artifact.sendComments", json!({ "agentId": agent, "id": id, "review": true }), move |s, _, reply| {
            let Some(r) = s.review.as_mut().filter(|r| r.thread_id == id) else { return };
            r.busy = false;
            match reply {
                Ok(v) => {
                    let sent: Vec<ReviewComment> = v.get("reviewSent").cloned().and_then(|x| serde_json::from_value(x).ok()).unwrap_or_default();
                    if let Some(g) = r.got.as_mut() {
                        for c in g.state.comments.iter_mut() {
                            if let Some(x) = sent.iter().find(|x| x.id == c.id) {
                                c.sent_at = x.sent_at.clone();
                            }
                        }
                    }
                    if general && let Some(g) = r.got.as_mut() {
                        g.state.summary = None;
                    }
                    if general && !r.summary_dirty {
                        r.summary = TextEdit::default();
                    }
                    let n = sent.len() + usize::from(general);
                    r.outcome = Some(Outcome { ok: true, text: format!("Sent {n} comment{} to the thread.", if n == 1 { "" } else { "s" }) });
                }
                Err(e) => r.outcome = Some(Outcome { ok: false, text: e.message }),
            }
        });
    }

    /// Approve: held back once while high-risk groups are unreviewed ("Approve anyway" then).
    pub fn review_approve(&mut self) {
        let Some(r) = self.review.as_mut() else { return };
        if r.busy {
            return;
        }
        let left: Vec<String> = r.unreviewed_high_risk().iter().map(|g| g.id.clone()).collect();
        let anyway = r.gate.is_some();
        if !left.is_empty() && !anyway {
            r.gate = Some(left);
            return;
        }
        self.review_verdict("approved", anyway);
    }

    pub fn review_request_changes(&mut self) {
        self.review_verdict("changes_requested", false);
    }

    fn review_verdict(&mut self, kind: &'static str, overrides: bool) {
        // Only the open item the footer shows is answered; a closed one (an earlier verdict
        // answered it) is left out, and helmd sends the verdict to the thread instead.
        let open_item = self.review.as_ref().and_then(|r| verdict_item(self, &r.thread_id, r.item_id.as_deref())).map(|(_, i)| i.id.clone());
        let Some(r) = self.review.as_mut().filter(|r| r.older().is_none()) else { return };
        r.busy = true;
        r.outcome = None;
        let id = r.thread_id.clone();
        let mut params = json!({ "threadId": id, "verdict": kind });
        // The general comment goes with the verdict as its summary body.
        if r.summary_dirty {
            params["summary"] = json!(r.summary_text());
            r.summary_dirty = false;
        }
        if overrides {
            params["override"] = json!(true);
        }
        if let Some(item) = open_item.filter(|i| r.item_id.as_ref() == Some(i)) {
            params["itemId"] = json!(item);
        }
        if let Some(h) = &r.head {
            params["head"] = json!(h);
        }
        self.call("review.setState", params, move |s, _, reply| {
            let Some(r) = s.review.as_mut().filter(|r| r.thread_id == id) else { return };
            r.busy = false;
            match reply {
                Ok(v) => {
                    let res: ReviewSetStateResult = serde_json::from_value(v).unwrap_or_default();
                    if let Some(g) = r.got.as_mut() {
                        g.state = res.state.clone();
                    }
                    r.summary.focused = false;
                    r.sync_summary();
                    if let Some(gate) = res.gate {
                        r.gate = Some(gate.unreviewed_high_risk);
                        return;
                    }
                    r.gate = None;
                    r.outcome = Some(Outcome { ok: true, text: verdict_text(kind, &res) });
                    // Approved: done, the outcome reads in the panel beside the feed. Changes
                    // requested: the work starts in the background and the reader stays put.
                    if kind == "approved" {
                        r.full = false;
                    }
                }
                Err(e) => r.outcome = Some(Outcome { ok: false, text: e.message }),
            }
        });
    }

    /// "Go to latest" from an older version: the newer one offered, else the newest.
    pub fn review_go_latest(&mut self) {
        if self.review.as_ref().is_some_and(|r| r.newer.is_some()) {
            self.review_load_newer();
        } else {
            self.review_open_version(None);
        }
    }

    /// The flat guide's "Ask the crew thread to write one", and a stale guide's "Ask for an update".
    pub fn review_ask_guide(&mut self) {
        let Some(r) = self.review.as_mut() else { return };
        let id = r.thread_id.clone();
        let text = "Please write a review guide for your branch as it is now: call review_skeleton, then review_guide.";
        r.outcome = None;
        self.call("thread.send", json!({ "threadId": id, "text": text }), move |s, _, reply| {
            if let Some(r) = s.review.as_mut().filter(|r| r.thread_id == id) {
                r.outcome = Some(match reply {
                    Ok(_) => Outcome { ok: true, text: "Asked the thread for a review guide.".into() },
                    Err(e) => Outcome { ok: false, text: e.message },
                });
            }
        });
    }
}

fn verdict_text(kind: &str, res: &ReviewSetStateResult) -> String {
    let mut t = if kind == "approved" { "Approved.".to_string() } else { "Changes requested.".to_string() };
    if let Some(sent) = &res.sent {
        t.push_str(&format!(" {} comment{} sent to the thread.", sent.count, if sent.count == 1 { "" } else { "s" }));
    }
    t.push_str(match (&res.answered, &res.notified, &res.sent, kind) {
        (Some(_), _, _, "approved") => " The agent has your answer and merges next.",
        (Some(_), _, _, _) => " The agent has your answer.",
        (None, Some(_), _, _) => " No open question from the agent, so the thread has it.",
        (None, None, Some(_), _) => "",
        (None, None, None, _) => " The verdict is recorded.",
    });
    t
}

/// `ReviewAnchor` as helmd reads it (absent fields left out).
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct AnchorOut {
    #[serde(skip_serializing_if = "Option::is_none")]
    group_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    hunk_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    start_line: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    end_line: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    side: Option<String>,
}

impl From<&ReviewAnchor> for AnchorOut {
    fn from(a: &ReviewAnchor) -> Self {
        AnchorOut { group_id: a.group_id.clone(), hunk_id: a.hunk_id.clone(), start_line: a.start_line, end_line: a.end_line, side: a.side.clone() }
    }
}

// ---------------------------------------------------------------- view

/// "Review": opens a thread's guided review (needs-you items, thread rows, the thread's head).
pub fn review_button(k: &Kit, key: impl Into<String>, f: impl Fn(&mut App) + 'static) -> El {
    Button::new("Review")
        .variant(ButtonVariant::Outline)
        .control_size(ControlSize::Small)
        .help("Open the guided review of this branch")
        .on_press(f)
        .build(k)
        .key(key.into())
}

fn small(k: &Kit, label: impl Into<String>, variant: ButtonVariant, key: impl Into<String>, f: impl Fn(&mut App) + 'static) -> El {
    Button::new(label).variant(variant).control_size(ControlSize::Small).on_press(f).build(k).key(key.into())
}

fn dot(c: rune::Color) -> El {
    el().size(8.0, 8.0).radius(4.0).fill(c)
}

fn risk_color(k: &Kit, risk: &str) -> rune::Color {
    match risk {
        "high" => k.c.danger.icon,
        "medium" => k.c.warning.icon,
        _ => k.c.text_faint,
    }
}

fn faint(k: &Kit, t: impl Into<String>) -> El {
    ui::para(text(t.into()).font(k.ty.small).color(k.c.text_faint))
}

/// How wide the panel is drawn: the window when narrow, else the inspector.
fn panel_width(s: &App, r: &Review) -> f32 {
    if r.full && s.win_w > 0.0 {
        return s.win_w;
    }
    if s.win_w > 0.0 && s.win_w < crate::view::NARROW { s.win_w } else { s.inspector.width() }
}

/// About how wide the content column is (the panel less the rail and padding), for drawings.
fn content_width(s: &App, r: &Review) -> f32 {
    let w = panel_width(s, r);
    let rail = if w >= RAIL_MIN_PANEL { 200.0 } else { 0.0 };
    (w - rail - 40.0).max(160.0)
}

/// The review, in the inspector's place.
pub fn panel(s: &App, k: &Kit, r: &Review) -> El {
    pane(s, k, r, 0.0)
}

/// The review expanded to the whole window: the panel laid out again, its header clear of the
/// traffic lights and moving the window. The rail stays left, the diff takes the rest.
pub fn full_view(s: &App, k: &Kit, cx: &Cx<App>, r: &Review) -> El {
    col().key("review-full").w_full().h_full().min_h(0.0).fill(k.c.surface_base).child(pane(s, k, r, cx.titlebar_inset()))
}

/// The panel; `inset`: room for the traffic lights when it fills the window.
fn pane(s: &App, k: &Kit, r: &Review, inset: f32) -> El {
    let title = r.guide().map(|g| g.title.clone()).filter(|t| !t.is_empty()).unwrap_or_else(|| format!("Review {}", r.thread_id));
    let mut head = row()
        .w_full()
        .gap(8.0)
        .center_y()
        .px(12.0)
        .py(8.0)
        .child(ui::line(text(title).font(k.ty.ui_medium).color(k.c.text_base)).grow(1.0))
        .child(Badge::new("Review").variant(BadgeVariant::Subtle).build(k))
        .child(crate::fullscreen::expand_icon(k, r.full).key("review-expand"));
    if r.full {
        head = head.pl(inset + 16.0).h(52.0).border_sides([0.0, 0.0, 1.0, 0.0], k.c.border_weak).window_drag();
    }
    head = head.child(
        IconButton::new(&glyphs::CLOSE)
            .variant(IconButtonVariant::GhostMuted)
            .label(if s.thread.is_some() { "Back to the thread" } else { "Close the review" })
            .on_press(|s: &mut App| s.close_review())
            .build(k)
            .key("review-close"),
    );
    let mut pane = col().key("review-panel").w_full().h_full().min_h(0.0).child(head);
    let Some(g) = &r.got else {
        let body = match &r.error {
            Some(e) => ui::para(text(e.clone()).font(k.ty.ui).color(k.c.danger.icon)),
            None => faint(k, "Loading the review…"),
        };
        return pane.child(col().w_full().px(12.0).child(body));
    };
    pane = pane.child(meta(s, k, r, g)).children(crate::find::bar(s, k));
    let wide = panel_width(s, r) >= RAIL_MIN_PANEL;
    let scroll = col()
        .key(format!("review-scroll-{}", step_key(&r.step)))
        .grow(1.0)
        .shrink()
        .w_full()
        .min_w(0.0)
        .min_h(0.0)
        .scroll(ScrollSpec { stick_bottom: false })
        .scroll_edge_fade(12.0)
        .child(content(s, k, r).px(12.0).pb(16.0).pt(4.0));
    let content = col().key("review-scroll-wrap").grow(1.0).shrink().w_full().min_w(0.0).min_h(0.0).clip_rounded(0.0).child(scroll);
    let body = if wide {
        row().key("review-body").w_full().grow(1.0).min_h(0.0).child(rail(k, r)).child(content)
    } else {
        col().key("review-body").w_full().grow(1.0).min_h(0.0).child(stepper(k, r)).child(content)
    };
    pane.child(body).child(footer(s, k, r))
}

fn step_key(step: &Step) -> String {
    match step {
        Step::Overview => "overview".into(),
        Step::Group(id) => format!("g-{id}"),
        Step::Mechanical(id) => format!("m-{id}"),
    }
}

/// Branch, size, source of the guide, progress and the rail toggles.
fn meta(s: &App, k: &Kit, r: &Review, g: &ReviewGetResult) -> El {
    let t = &g.skeleton.totals;
    let line = format!(
        "{} → {}{} · {} file{} · +{} −{} · {}",
        g.branch,
        g.base_ref,
        if g.merged { " (merged)" } else { "" },
        t.files,
        if t.files == 1 { "" } else { "s" },
        t.added,
        t.removed,
        s.thread_name(&g.agent_id, &g.thread_id)
    );
    let mut c = col().key("review-meta").w_full().gap(6.0).px(12.0).pb(8.0).child(ui::para(text(line).font(k.ty.small.mono()).color(k.c.text_faint)));
    if let Some(v) = versions(k, r, g) {
        c = c.child(v);
    }
    let ask = |label: &str| small(k, label, ButtonVariant::Outline, "review-ask", |s| s.review_ask_guide());
    if let Some(n) = &r.newer {
        let v = n.guide.revision.map_or_else(|| "the newest".to_string(), |v| format!("v{v}"));
        let msg = format!("New version available: {v} · {}", n.guide.title);
        let load = Button::new(format!("Load {v}"))
            .variant(ButtonVariant::Submit)
            .control_size(ControlSize::Small)
            .help("Show the new version here; your place and the marks on unchanged groups stay")
            .on_press(|s: &mut App| s.review_load_newer())
            .build(k)
            .key("review-newer-load");
        c = c.child(banner(k, "review-newer", &msg, k.c.text_accent, Some(load)));
    } else if r.awaiting_changes() {
        let who = &g.thread_id;
        let what = match thread_state(s, &g.agent_id, who).as_deref() {
            Some("running") => format!("{who} working…"),
            Some("needs_input") => format!("{who} is waiting for an answer"),
            _ => format!("waiting for {who}'s new version"),
        };
        c = c.child(
            row()
                .key("review-working")
                .w_full()
                .gap(6.0)
                .center_y()
                .child(text("↩").font(k.ty.small).color(k.c.text_faint))
                .child(ui::line(text(format!("Changes requested · {what}")).font(k.ty.small).color(k.c.text_muted)).grow(1.0)),
        );
    } else if let Some(st) = &g.stale {
        let msg = if r.head.is_some() {
            format!("The branch moved on to {} since this version; the next guide brings a new version.", short(&st.head))
        } else {
            format!("This guide is for {}; the branch is now {}. Groups may miss newer hunks.", short(&st.guide_head), short(&st.head))
        };
        c = c.child(banner(k, "review-stale", &msg, k.c.warning.icon, Some(ask("Ask for an update"))));
    } else if g.guide.source == "flat" {
        let msg = "No author guide: helmd grouped the diff by directory.";
        c = c.child(banner(k, "review-flat", msg, k.c.text_muted, Some(ask("Ask the thread to write one"))));
    }
    let groups = &g.guide.groups;
    let done = groups.iter().filter(|x| r.reviewed(&x.id)).count();
    let skim = groups.iter().filter(|x| x.attention == "skim").count();
    let files = r.all_files();
    let files_done = files.iter().filter(|p| r.file_reviewed(p)).count();
    let mut progress = format!("{done} of {} groups · {files_done} of {} files reviewed", groups.len(), files.len());
    if skim > 0 {
        progress.push_str(&format!(" · {skim} skim"));
    }
    if !g.guide.mechanical.is_empty() {
        let n = g.guide.mechanical.len();
        progress.push_str(&format!(" · {n} mechanical section{}", if n == 1 { "" } else { "s" }));
    }
    let toggle = |label: &str, on: bool, key: &str, f: fn(&mut Review)| {
        Button::new(if on { format!("✓ {label}") } else { label.to_string() })
            .variant(if on { ButtonVariant::Outline } else { ButtonVariant::GhostMuted })
            .control_size(ControlSize::Small)
            .on_press(move |s: &mut App| {
                if let Some(r) = s.review.as_mut() {
                    f(r);
                }
            })
            .build(k)
            .key(key.to_string())
    };
    let bar = row()
        .key("review-progress")
        .w_full()
        .gap(6.0)
        .center_y()
        .flex_wrap()
        .child(ui::line(text(progress).font(k.ty.small_medium).color(k.c.text_muted)).grow(1.0))
        .child(toggle("Hide mechanical", r.hide_mechanical, "review-hide-mechanical", |r| r.hide_mechanical = !r.hide_mechanical))
        .child(toggle("Hide reviewed", r.hide_reviewed, "review-hide-reviewed", |r| r.hide_reviewed = !r.hide_reviewed));
    c.child(bar)
}

/// "v1 of 2 · Nov 24" with "‹ Older" / "Newer ›", as on an artifact; None before any version.
fn versions(k: &Kit, r: &Review, g: &ReviewGetResult) -> Option<El> {
    let all = &g.versions;
    let i = all.iter().position(|v| v.head == g.guide.head && g.guide.source == "author")?;
    let v = &all[i];
    let mut line = vec![format!("v{} of {}", v.revision, all.len())];
    let day = crate::recent::short_day(&v.created_at);
    if !day.is_empty() {
        line.push(day);
    }
    let mut row = row()
        .key("review-version")
        .w_full()
        .gap(4.0)
        .center_y()
        .child(ui::line(text(line.join(" · ")).font(k.ty.small).color(k.c.text_faint)).grow(1.0));
    let step = |label: &str, key: &str, to: &ReviewVersion| {
        let head = to.head.clone();
        Button::new(label)
            .variant(ButtonVariant::Ghost)
            .control_size(ControlSize::Small)
            .on_press(move |s: &mut App| s.review_open_version(Some(head.clone())))
            .build(k)
            .key(key.to_string())
    };
    if let Some(o) = i.checked_sub(1).and_then(|j| all.get(j)) {
        row = row.child(step("‹ Older", "review-older", o));
    }
    if r.newer.is_none()
        && let Some(n) = all.get(i + 1)
    {
        row = row.child(step("Newer ›", "review-newer-step", n));
    }
    Some(row)
}

/// The thread's state, from the agent's loaded thread list.
fn thread_state(s: &App, agent_id: &str, thread_id: &str) -> Option<String> {
    let d = s.agents.get(agent_id)?;
    std::iter::once(&d.thread).chain(d.work_threads.iter()).find(|t| t.id == thread_id).map(|t| t.state.clone())
}

fn banner(k: &Kit, key: &str, msg: &str, color: rune::Color, action: Option<El>) -> El {
    let mut b = row()
        .key(key.to_string())
        .w_full()
        .gap(8.0)
        .center_y()
        .flex_wrap()
        .px(10.0)
        .py(6.0)
        .radius(8.0)
        .border(1.0, k.c.border_weak)
        .fill(k.c.surface_raised_base)
        .child(ui::para(text(msg.to_string()).font(k.ty.small).color(color)).grow(1.0));
    if let Some(a) = action {
        b = b.child(a);
    }
    b
}

/// The left rail: overview, groups, mechanical sections.
fn rail(k: &Kit, r: &Review) -> El {
    let mut c = col()
        .key("review-rail")
        .w(200.0)
        .h_full()
        .min_h(0.0)
        .gap(2.0)
        .pl(8.0)
        .pr(4.0)
        .pb(12.0)
        .scroll(ScrollSpec { stick_bottom: false })
        .border_sides([0.0, 1.0, 0.0, 0.0], k.c.border_weak);
    let Some(g) = r.guide() else { return c };
    for step in r.steps() {
        let (label, sub, risk, reviewed) = match &step {
            Step::Overview => ("Overview".to_string(), "the story first".to_string(), None, false),
            Step::Group(id) => {
                let Some(x) = g.groups.iter().find(|x| &x.id == id) else { continue };
                let n = x.hunks.len();
                let mut sub = format!("{} · {n} hunk{}", if x.attention == "skim" { "skim" } else { "judgment" }, if n == 1 { "" } else { "s" });
                let files = r.section_files(id);
                let done = files.iter().filter(|p| r.file_reviewed(p)).count();
                // A checked group (marked from the menu) may still share a file.
                if done > 0 && done < files.len() && !r.reviewed(id) {
                    sub.push_str(&format!(" · {done}/{} files", files.len()));
                }
                (x.title.clone(), sub, Some(x.risk.clone()), r.reviewed(id))
            }
            Step::Mechanical(id) => {
                let Some(m) = g.mechanical.iter().find(|m| &m.id == id) else { continue };
                let n = m.hunks.len();
                (m.reason.clone(), format!("mechanical · {} · {n} hunk{}", m.kind, if n == 1 { "" } else { "s" }), None, r.reviewed(id))
            }
        };
        let selected = r.step == step;
        let marker = match (&risk, reviewed) {
            (_, true) => text("✓").font(k.ty.small_medium).color(k.c.success.icon).w(10.0),
            (Some(risk), false) => dot(risk_color(k, risk)).mt(4.0).mr(1.0),
            (None, false) => el().w(10.0),
        };
        let go = step.clone();
        let item = row()
            .key(format!("review-rail-{}", step_key(&step)))
            .role("button")
            .label(format!("Go to {label}"))
            .focusable(true)
            .w_full()
            .gap(8.0)
            .px(8.0)
            .py(6.0)
            .radius(8.0)
            .fill(if selected { k.c.surface_raised_hover } else { rune::Color::TRANSPARENT })
            .hover_fill(k.c.surface_raised_hover)
            .on_press(move |s: &mut App| s.review_go(go.clone()))
            .child(marker)
            .child(
                col()
                    .gap(1.0)
                    .grow(1.0)
                    .shrink()
                    .min_w(0.0)
                    .child(ui::line(text(label).font(if selected { k.ty.small_medium } else { k.ty.small }).color(if reviewed {
                        k.c.text_muted
                    } else {
                        k.c.text_base
                    })))
                    .child(ui::line(text(sub).font(k.ty.small).color(k.c.text_faint))),
            );
        let item = match step {
            Step::Overview => item,
            Step::Group(id) | Step::Mechanical(id) => crate::menus::with_menu(item, crate::menus::Target::ReviewSection(id)),
        };
        c = c.child(item);
    }
    c
}

/// Narrow panels: "‹ 2 of 6 · Store writes ›" instead of the rail.
fn stepper(k: &Kit, r: &Review) -> El {
    let steps = r.steps();
    let i = steps.iter().position(|x| *x == r.step).unwrap_or(0);
    let name = section_title(r, &r.step);
    row()
        .key("review-stepper")
        .w_full()
        .gap(6.0)
        .center_y()
        .px(12.0)
        .pb(6.0)
        .child(small(k, "‹", ButtonVariant::GhostMuted, "review-prev", |s| s.review_step(false)))
        .child(ui::line(text(format!("{} of {} · {name}", i + 1, steps.len())).font(k.ty.small_medium).color(k.c.text_muted)).grow(1.0))
        .child(small(k, "›", ButtonVariant::GhostMuted, "review-next-top", |s| s.review_step(true)))
}

fn section_title(r: &Review, step: &Step) -> String {
    let g = r.guide();
    match step {
        Step::Overview => "Overview".into(),
        Step::Group(id) => g.and_then(|g| g.groups.iter().find(|x| &x.id == id)).map_or_else(|| id.clone(), |x| x.title.clone()),
        Step::Mechanical(id) => g.and_then(|g| g.mechanical.iter().find(|x| &x.id == id)).map_or_else(|| id.clone(), |x| x.reason.clone()),
    }
}

fn content(s: &App, k: &Kit, r: &Review) -> El {
    let Some(g) = r.guide() else { return col() };
    let mut c = col().w_full().gap(12.0);
    match &r.step {
        Step::Overview => {
            c = c.child(text("Overview").font(k.ty.body_medium).color(k.c.text_strong));
            if !g.overview.trim().is_empty() {
                let found = crate::find::review_overview_highlights(s, k, r);
                let style = jump::fit_diagrams(rune_kit::markdown::MarkdownStyle::from_kit(k), content_width(s, r));
                c = c.child(callstack::guide_text(s, k, &g.overview, style, "review-overview-", found).key("review-overview"));
            } else {
                c = c.child(faint(k, "The guide has no overview."));
            }
            if !g.checks.is_empty() {
                let mut checks =
                    col().key("review-checks").w_full().gap(4.0).child(text("Checks the thread ran").font(k.ty.small_medium).color(k.c.text_muted));
                for (i, x) in g.checks.iter().enumerate() {
                    checks = checks.child(
                        row()
                            .key(format!("review-check-{i}"))
                            .w_full()
                            .gap(6.0)
                            .child(text("✓").font(k.ty.small).color(k.c.success.icon))
                            .child(ui::para(text(x.clone()).font(k.ty.small).color(k.c.text_base))),
                    );
                }
                c = c.child(checks);
            }
            if let Some(got) = &r.got {
                let n = got.skeleton.commits;
                if n > 0 {
                    c = c.child(faint(k, format!("{n} commit{}, {}..{}", if n == 1 { "" } else { "s" }, short(&got.base), short(&got.head))));
                }
            }
            let mut plan = col().key("review-plan").w_full().gap(4.0).child(text("In this review").font(k.ty.small_medium).color(k.c.text_muted));
            for x in &g.groups {
                plan = plan.child(
                    row()
                        .w_full()
                        .gap(8.0)
                        .center_y()
                        .child(dot(risk_color(k, &x.risk)))
                        .child(ui::line(text(format!("{} — {}", x.title, x.summary)).font(k.ty.small).color(k.c.text_base))),
                );
            }
            c = c.child(plan);
            let earlier: Vec<El> =
                r.got.iter().flat_map(|g| g.state.comments.iter()).filter(|x| r.earlier(x)).map(|x| comment_card(k, r, x)).collect();
            if !earlier.is_empty() {
                c = c.child(
                    col()
                        .key("review-earlier")
                        .w_full()
                        .gap(6.0)
                        .child(text("Comments on earlier versions").font(k.ty.small_medium).color(k.c.text_muted))
                        .children(earlier),
                );
            }
            c = c.child(row().w_full().child(small(k, "Start the review ›", ButtonVariant::Outline, "review-start", |s| s.review_step(true))));
        }
        Step::Group(id) => {
            let Some(x) = g.groups.iter().find(|x| &x.id == id) else { return c };
            c = c.child(group_head(s, k, r, x));
            c = c.children(comments(k, r, |a| a.group_id.as_deref() == Some(id.as_str()) && a.hunk_id.is_none()));
            c = c.children(composer_if(k, r, |a| a.group_id.as_deref() == Some(id.as_str()) && a.hunk_id.is_none()));
            let ids = r.visible_hunks(x.hunks.iter().map(|h| h.id.as_str()));
            c = c.children(hunk_list(k, r, &ids));
            if ids.len() < x.hunks.len() {
                c = c.child(
                    faint(
                        k,
                        format!(
                            "{} hunk{} of reviewed files hidden.",
                            x.hunks.len() - ids.len(),
                            if x.hunks.len() - ids.len() == 1 { "" } else { "s" }
                        ),
                    )
                    .key("review-hidden-files"),
                );
            }
            c = c.child(next_row(k, r, id));
        }
        Step::Mechanical(id) => {
            let Some(m) = g.mechanical.iter().find(|m| &m.id == id) else { return c };
            let head = row()
                .w_full()
                .gap(8.0)
                .center_y()
                .child(ui::para(text(m.reason.clone()).font(k.ty.body_medium).color(k.c.text_strong)).grow(1.0))
                .child(Badge::new(format!("mechanical · {}", m.kind)).variant(BadgeVariant::Subtle).build(k));
            c = c.child(head);
            let all = r.show_all.contains(id);
            let n = m.hunks.len();
            let shown = r.shown_hunks(&r.step);
            c = c.child(faint(
                k,
                if all {
                    format!("All {n} hunks{}.", if n > shown.len() { format!(" (the first {} drawn)", shown.len()) } else { String::new() })
                } else {
                    format!("helmd's classifier tagged these {n} hunks {}. A sample to spot-check:", m.kind)
                },
            ));
            c = c.children(hunk_list(k, r, &r.visible_hunks(shown.iter().map(String::as_str))));
            if !all && n > shown.len() {
                let mid = id.clone();
                c = c.child(row().w_full().child(small(k, format!("Show all {n} hunks"), ButtonVariant::Outline, "review-show-all", move |s| {
                    if let Some(r) = s.review.as_mut() {
                        r.show_all.insert(mid.clone());
                    }
                    s.review_load_hunks();
                })));
            }
            c = c.child(next_row(k, r, id));
        }
    }
    c
}

/// A group's title, risk, attention, summary and why, with its mark and comment actions.
fn group_head(s: &App, k: &Kit, r: &Review, x: &ReviewGroup) -> El {
    let mut title = row()
        .w_full()
        .gap(8.0)
        .center_y()
        .child(dot(risk_color(k, &x.risk)))
        .child(ui::para(text(x.title.clone()).font(k.ty.body_medium).color(k.c.text_strong)).grow(1.0));
    let risk = match x.risk.as_str() {
        "high" => "High risk",
        "medium" => "Medium risk",
        _ => "Low risk",
    };
    title = title.child(Badge::new(risk).variant(if x.risk == "high" { BadgeVariant::Accent } else { BadgeVariant::Subtle }).build(k));
    title = title.child(Badge::new(if x.attention == "skim" { "Skim" } else { "Judgment" }).variant(BadgeVariant::Subtle).build(k));
    let mut c = col().key("review-group-head").w_full().gap(6.0).child(title);
    if !x.summary.is_empty() {
        c = c.child(ui::para(text(x.summary.clone()).font(k.ty.ui).color(k.c.text_base)));
    }
    if !x.why.trim().is_empty() {
        c = c.child(col().key("review-why").w_full().pl(10.0).border_sides([0.0, 0.0, 0.0, 2.0], risk_color(k, &x.risk)).child({
            let scope = format!("review-why-{}-", x.id);
            // The why is inset by its 10pt padding and 2pt rule.
            let style = jump::fit_diagrams(crate::feed::compact_markdown(k), content_width(s, r) - 12.0);
            callstack::guide_text(s, k, &x.why, style, &scope, Vec::new())
        }));
    }
    let gid = x.id.clone();
    let mut actions = row().w_full().gap(6.0).center_y().flex_wrap();
    actions = actions.child(mark_button(k, r, &x.id));
    if r.older().is_none() {
        actions = actions.child(small(k, "Comment on group", ButtonVariant::GhostMuted, "review-comment-group", move |s| {
            s.review_compose(ReviewAnchor { group_id: Some(gid.clone()), ..Default::default() })
        }));
    }
    c.child(actions)
}

fn mark_button(k: &Kit, r: &Review, id: &str) -> El {
    let (id, on) = (id.to_string(), r.reviewed(id));
    if on {
        Button::new("✓ Reviewed")
            .variant(ButtonVariant::Outline)
            .control_size(ControlSize::Small)
            .help("Unmark (⇧R)")
            .on_press(move |s: &mut App| s.review_mark(&id, false))
            .build(k)
            .key("review-unmark")
    } else {
        Button::new("Mark reviewed")
            .variant(ButtonVariant::Neutral)
            .control_size(ControlSize::Small)
            .help("Mark reviewed and go on (R)")
            .on_press(move |s: &mut App| {
                s.review_mark(&id, true);
                s.review_step(true);
            })
            .build(k)
            .key("review-mark")
    }
}

/// Under a section: its mark, and Next.
fn next_row(k: &Kit, r: &Review, id: &str) -> El {
    let mut c = row().key("review-next-row").w_full().gap(6.0).center_y().pt(4.0).child(mark_button(k, r, id)).child(el().grow(1.0));
    if r.neighbour(true).is_some() {
        c = c.child(
            Button::new("Next ›")
                .variant(ButtonVariant::GhostMuted)
                .control_size(ControlSize::Small)
                .help("Next section (J)")
                .on_press(|s: &mut App| s.review_step(true))
                .build(k)
                .key("review-next"),
        );
    }
    c
}

/// Heights of a diff line, a folded hunk card and an open card without its lines: what a card not
/// drawn yet is taken to measure. Low guesses: Rune mounts a few cards too many for a low one, and
/// tries again for a high one.
const LINE_H: f32 = 18.0;
const FOLDED_H: f32 = 32.0;
const CARD_H: f32 = 36.0;

/// The least a hunk's card measures (wrapped lines, notes and comments only add to it).
fn card_height(r: &Review, id: &str) -> f32 {
    let folded = r.hunk_path(id).is_some_and(|p| r.file_reviewed(&p) && !r.expanded.contains(&p));
    if folded {
        return FOLDED_H;
    }
    let lines = r.hunks.get(id).map_or_else(|| r.skeleton_hunk(id).map_or(0, |h| h.excerpt.len()), |h| h.lines.len().min(HUNK_LINES));
    CARD_H + lines as f32 * LINE_H
}

/// The key of a hunk's card, a row of [`hunk_list`]. `{hunk_key}/{key}` names something in it,
/// also while the card is not built (scrolled away): scroll requests go there.
pub(crate) fn hunk_key(id: &str) -> String {
    format!("review-hunk-{id}")
}

/// The section's hunk cards. Only those near the viewport are built, laid out and highlighted,
/// so a section of hundreds of hunks opens and scrolls like a small one.
fn hunk_list(k: &Kit, r: &Review, ids: &[&str]) -> Option<El> {
    if ids.is_empty() {
        return None;
    }
    let ids: Rc<[String]> = ids.iter().map(|id| id.to_string()).collect();
    let dark = k.dark;
    let (keys, rows, sizes, tops) = (ids.clone(), ids.clone(), ids.clone(), ids.clone());
    let version = (r.hunks.len(), r.loading.len(), r.expanded.len(), r.index().map(|x| x.reviewed_count()));
    Some(
        col()
            .key("review-hunks")
            .w_full()
            .min_w(0.0)
            .gap(12.0)
            .growth(rune::GrowthSpec::default())
            // Cards land at once: a folded or loaded hunk does not ease its height.
            .instant_changes()
            .virtual_rows(
                ids.len(),
                FOLDED_H,
                move |_: &App, i| hunk_key(&keys[i]).into(),
                move |s: &App, i| {
                    let Some(r) = s.review.as_ref() else { return el() };
                    let id = &rows[i];
                    let of =
                        r.guide().zip(r.section_id()).and_then(|(g, sec)| g.groups.iter().find(|x| x.id == sec)?.hunks.iter().find(|h| &h.id == id));
                    hunk(s, rune_theme_opencode::kit(dark), r, id, of.and_then(|h| h.note.as_deref()), of.map_or(&[], |h| &h.notes))
                },
            )
            // Also drops Rune's floor of 32 built rows: hunk cards are tall.
            .virtual_overscan(1.0, 0.5)
            .virtual_row_estimates(move |s: &App, i| s.review.as_ref().map(|r| card_height(r, &sizes[i])))
            .virtual_row_estimates_version(version)
            .on_visible_rows(move |s: &mut App, seen| {
                if let Some(r) = s.review.as_mut() {
                    r.top_hunk = tops.get(seen.start).cloned();
                }
                false
            }),
    )
}

/// One hunk: path and stats, the thread's note, the diff (or its excerpt while loading) with the
/// thread's line notes under their lines, its comments and the line comments under their lines.
fn hunk(s: &App, k: &Kit, r: &Review, id: &str, note: Option<&str>, line_notes: &[ReviewLineNote]) -> El {
    let sk = r.skeleton_hunk(id);
    #[cfg(test)]
    large_tests::BUILT.with_borrow_mut(|b| b.push(id.to_string()));
    let mut c = col()
        .key(hunk_key(id))
        .w_full()
        .min_w(0.0)
        .radius(8.0)
        .border(1.0, k.c.border_weak)
        .fill(k.c.surface_raised_base)
        .clip_rounded(8.0)
        // The head stays at the top of the section while its card scrolls under it, and the card's
        // end pushes it out.
        .child(
            file_head(k, r, id, "review-comment-hunk")
                .key(format!("review-hunk-head-{id}"))
                .fill(k.c.surface_raised_base)
                .sticky_top(0.0)
                .stuck_shadow(rune::Shadow { y: 2.0, blur: 6.0, color: rune::oklcha(0.0, 0.0, 0.0, 0.18), ..Default::default() }),
        );
    if r.hunk_path(id).is_some_and(|p| r.file_reviewed(&p) && !r.expanded.contains(&p)) {
        return c;
    }
    if let Some(n) = note.filter(|n| !n.trim().is_empty()) {
        let style = crate::feed::compact_markdown(k);
        c = c.child(col().w_full().px(10.0).py(6.0).child(callstack::guide_text(s, k, n, style, &format!("review-note-{id}-"), Vec::new())));
    }
    let hunk_comments = |a: &ReviewAnchor| a.hunk_id.as_deref() == Some(id) && a.start_line.is_none();
    match r.painted(id) {
        Some(painted) => {
            let lines = &painted.lines;
            let pal = paint::Palette::from_kit(k);
            let line_comments: Vec<&ReviewComment> = r.comments_on(|a| a.hunk_id.as_deref() == Some(id) && a.start_line.is_some()).collect();
            // An edited draft's composer is drawn in place of its card (`comment_card`), not here.
            let composing =
                r.composer.as_ref().filter(|c| c.editing.is_none() && c.anchor.hunk_id.as_deref() == Some(id) && c.anchor.start_line.is_some());
            let mut found = crate::find::review_line_highlights(s, k, r, id);
            let mut placed = vec![false; line_comments.len()];
            let mut composer_placed = false;
            let mut body = col().w_full().py(2.0);
            for (i, l) in lines.iter().enumerate().take(HUNK_LINES) {
                let commented = line_comments.iter().any(|cm| anchor_covers(&cm.anchor, lines, i))
                    || composing.is_some_and(|cp| anchor_covers(&cp.anchor, lines, i));
                let spans = painted.paint.get(i).map(|p| pal.spans(l.mark, p, l.text.len())).unwrap_or_default();
                body = body.child(diff_row(k, r, id, i, l, spans, found.remove(&i).unwrap_or_default(), commented));
                for (j, n) in line_notes.iter().enumerate() {
                    if note_line(lines, n.line) == Some(i) {
                        body = body.child(line_note(s, k, id, j, n));
                    }
                }
                for (j, cm) in line_comments.iter().enumerate() {
                    if !placed[j] && anchor_end_index(&cm.anchor, lines) == Some(i) {
                        placed[j] = true;
                        body = body.child(col().w_full().px(10.0).py(4.0).child(comment_card(k, r, cm)));
                    }
                }
                if let Some(cp) = composing
                    && !composer_placed
                    && anchor_end_index(&cp.anchor, lines) == Some(i)
                {
                    composer_placed = true;
                    body = body.child(col().w_full().px(10.0).py(4.0).child(composer(k, cp)));
                }
                if r.selection.as_ref().is_some_and(|sel| sel.hunk == id && sel.to == i) && composing.is_none() {
                    body = body.child(selection_bar(k, r));
                }
            }
            if lines.len() > HUNK_LINES {
                body = body.child(col().px(10.0).py(4.0).child(faint(k, format!("{} more lines not drawn.", lines.len() - HUNK_LINES))));
            }
            for (j, cm) in line_comments.iter().enumerate() {
                if !placed[j] {
                    body = body.child(col().w_full().px(10.0).py(4.0).child(comment_card(k, r, cm)));
                }
            }
            if let Some(cp) = composing.filter(|_| !composer_placed) {
                body = body.child(col().w_full().px(10.0).py(4.0).child(composer(k, cp)));
            }
            c = c.child(body);
        }
        None => {
            let mut body = col().w_full().px(10.0).py(6.0).gap(2.0);
            for l in sk.map_or(&[][..], |h| &h.excerpt[..]) {
                body = body.child(ui::para(text(l.clone()).font(k.ty.mono).color(k.c.text_faint)));
            }
            let loading = r.loading.contains(id);
            body = body.child(faint(k, if loading { "Loading the hunk…" } else { "This hunk is not in the branch any more." }));
            c = c.child(body);
        }
    }
    let notes: Vec<El> = comments(k, r, hunk_comments);
    let comp = composer_if(k, r, hunk_comments);
    if !notes.is_empty() || comp.is_some() {
        c = c.child(col().w_full().gap(6.0).px(10.0).py(8.0).border_sides([1.0, 0.0, 0.0, 0.0], k.c.border_weak).children(notes).children(comp));
    }
    c
}

/// A hunk's head: path, stats, Comment (keyed `{comment_key}-{id}`), and its `@@` line.
fn file_head(k: &Kit, r: &Review, id: &str, comment_key: &str) -> El {
    let sk = r.skeleton_hunk(id);
    let path = sk.map_or_else(|| id.split('#').next().unwrap_or(id).to_string(), |h| h.path.clone());
    let mut head = row()
        .w_full()
        .gap(8.0)
        .center_y()
        .px(10.0)
        .py(6.0)
        .child(ui::line(text(path.clone()).font(k.ty.small.mono()).color(k.c.text_base)).grow(1.0));
    if let Some(h) = sk {
        head = head.child(text(format!("+{}", h.added)).font(k.ty.small.mono()).color(k.c.success.icon));
        head = head.child(text(format!("−{}", h.removed)).font(k.ty.small.mono()).color(k.c.danger.icon));
    }
    let hid = id.to_string();
    if r.older().is_none() {
        head = head.child(small(k, "Comment", ButtonVariant::GhostMuted, format!("{comment_key}-{id}"), move |s| {
            s.review_compose(ReviewAnchor { hunk_id: Some(hid.clone()), ..Default::default() })
        }));
    }
    let done = r.file_reviewed(&path);
    if done {
        let open = r.expanded.contains(&path);
        let p = path.clone();
        head = head.child(small(
            k,
            if open { "Collapse" } else { "Expand" },
            ButtonVariant::GhostMuted,
            format!("{comment_key}-expand-{id}"),
            move |s| {
                if let Some(r) = s.review.as_mut()
                    && !r.expanded.remove(&p)
                {
                    r.expanded.insert(p.clone());
                }
            },
        ));
    }
    let p = path.clone();
    head = head.child(
        Button::new(if done { "✓ Reviewed" } else { "Reviewed" })
            .variant(if done { ButtonVariant::Outline } else { ButtonVariant::GhostMuted })
            .control_size(ControlSize::Small)
            .help(if done { "Mark this file unreviewed everywhere (V)" } else { "Mark this file reviewed everywhere (V)" })
            .on_press(move |s: &mut App| s.review_mark_file(&p, !done))
            .build(k)
            .key(format!("{comment_key}-file-{id}")),
    );
    let mut c = col().w_full().child(head.border_sides([0.0, 0.0, 1.0, 0.0], k.c.border_weak));
    let header = r.hunks.get(id).and_then(|h| h.header.clone()).or_else(|| sk.and_then(|h| h.header.clone()));
    if let Some(hd) = header.filter(|h| !h.is_empty()) {
        c = c.child(col().w_full().px(10.0).py(3.0).fill(k.c.surface_weak).child(ui::line(text(hd).font(k.ty.small.mono()).color(k.c.text_faint))));
    }
    c
}

/// The index of the line a line note stands under: the line with new-side number `line` (in
/// `lines` as drawn, up to [`HUNK_LINES`]); None when the hunk does not show it.
fn note_line(lines: &[DiffLine], line: u32) -> Option<usize> {
    lines.iter().take(HUNK_LINES).position(|l| l.new == Some(line))
}

/// A thread's note on one diff line, drawn under it: a subtle row, its markdown aligned with the
/// code, a rule in the left gutter.
fn line_note(s: &App, k: &Kit, hunk: &str, j: usize, n: &ReviewLineNote) -> El {
    let style = crate::feed::compact_markdown(k);
    let scope = format!("review-line-note-{hunk}-{j}-");
    // The line numbers' columns (2 × 34pt, gaps, the mark) put the text under the code.
    col()
        .key(format!("review-line-note-{hunk}-{j}"))
        .w_full()
        .min_w(0.0)
        .pl(LINE_NOTE_INDENT)
        .pr(10.0)
        .py(5.0)
        .fill(k.c.surface_weak)
        .border_sides([1.0, 0.0, 1.0, 2.0], k.c.border_weak)
        .child(callstack::guide_text(s, k, &n.text, style, &scope, Vec::new()))
}

/// Where a line note's text starts: under the diff line's code (`diff_row`'s columns).
const LINE_NOTE_INDENT: f32 = 6.0 + 34.0 + 4.0 + 34.0 + 4.0 + 10.0 + 4.0;

/// One diff line; `found`: find's highlights on it.
#[allow(clippy::too_many_arguments)]
fn diff_row(k: &Kit, r: &Review, hunk: &str, i: usize, l: &DiffLine, spans: Vec<rune::Span>, found: Vec<rune::TextHighlight>, commented: bool) -> El {
    let picked = r.selection.as_ref().is_some_and(|s| s.hunk == hunk && s.from <= i && i <= s.to)
        || r.flash.as_ref().is_some_and(|f| f.hunk == hunk && f.lines.contains(&i));
    let (fill, mark_color) = match l.mark {
        '+' => (Some(k.c.success.bg), k.c.success.icon),
        '-' => (Some(k.c.danger.bg), k.c.danger.icon),
        _ => (None, k.c.text_faint),
    };
    let num = |n: Option<u32>| text(n.map_or_else(String::new, |n| n.to_string())).font(k.ty.mono).color(k.c.text_faint).w(34.0);
    let h = hunk.to_string();
    let mut line = row()
        .key(format!("review-line-{hunk}-{i}"))
        .role("button")
        .label(format!("Pick line {}", l.new.or(l.old).unwrap_or(0)))
        .w_full()
        .min_w(0.0)
        .gap(4.0)
        .px(6.0)
        .hover_fill(k.c.surface_raised_hover)
        .cursor(rune::Cursor::Pointer)
        .on_drag(move |s: &mut App, d: &mut rune::Drag, tx: &mut Tx| s.review_line_drag(&h, i, d, tx))
        .child(num(l.old))
        .child(num(l.new))
        .child(text(l.mark.to_string()).font(k.ty.mono).color(mark_color).w(10.0))
        .child(
            ui::para(
                text(if l.text.is_empty() { " ".to_string() } else { l.text.clone() })
                    .font(k.ty.mono)
                    .color(k.c.text_base)
                    .spans(spans)
                    .text_highlights(found),
            )
            .grow(1.0),
        );
    if picked {
        line = line.fill(k.c.info.bg).border_sides([0.0, 0.0, 0.0, 2.0], k.c.info.icon);
    } else if commented {
        line = line.fill(fill.unwrap_or(k.c.surface_weak)).border_sides([0.0, 0.0, 0.0, 2.0], k.c.warning.icon);
    } else if let Some(f) = fill {
        line = line.fill(f);
    }
    line
}

/// Under a picked line or range: comment on it, or drop the pick.
fn selection_bar(k: &Kit, r: &Review) -> El {
    // An older version takes no comments, so a line pick offers nothing.
    let Some(sel) = r.selection.as_ref().filter(|_| r.older().is_none()) else { return el() };
    let label =
        r.hunks.get(&sel.hunk).map(|h| line_anchor(&sel.hunk, &diff_lines(h), sel.from, sel.to)).and_then(|a| lines_label(&a)).unwrap_or_default();
    let hint = if sel.from == sel.to { "Click another line to pick a range." } else { "" };
    row()
        .key("review-selection")
        .w_full()
        .gap(6.0)
        .center_y()
        .flex_wrap()
        .px(10.0)
        .py(4.0)
        .fill(k.c.surface_weak)
        .child(small(k, format!("Comment on {label}"), ButtonVariant::Outline, "review-comment-lines", |s| s.review_compose_lines()))
        .child(ui::line(text(hint).font(k.ty.small).color(k.c.text_faint)).grow(1.0))
        .child(small(k, "Clear", ButtonVariant::GhostMuted, "review-selection-clear", |s| {
            if let Some(r) = s.review.as_mut() {
                r.selection = None;
            }
        }))
}

fn comments<'a>(k: &Kit, r: &'a Review, f: impl Fn(&ReviewAnchor) -> bool + 'a) -> Vec<El> {
    r.comments_on(f).map(|c| comment_card(k, r, c)).collect()
}

/// The composer when it points where `f` says (and is not editing a draft shown elsewhere).
fn composer_if(k: &Kit, r: &Review, f: impl Fn(&ReviewAnchor) -> bool) -> Option<El> {
    r.composer.as_ref().filter(|c| c.editing.is_none() && f(&c.anchor)).map(|c| composer(k, c))
}

fn comment_card(k: &Kit, r: &Review, c: &ReviewComment) -> El {
    if let Some(cp) = r.composer.as_ref().filter(|cp| cp.editing.as_deref() == Some(c.id.as_str())) {
        return composer(k, cp);
    }
    let sent = c.sent_at.is_some();
    // A folded conversation is one line, unless its follow-up field is open.
    if sent && c.collapsed && r.follow_up.as_ref().is_none_or(|f| f.id != c.id) {
        return collapsed_card(k, r, c);
    }
    let mut head = row().w_full().gap(6.0).center_y().child(comment_badge(k, c));
    if r.earlier(c) {
        let v = c.guide_head.as_deref().and_then(|h| r.version_label(h)).unwrap_or_else(|| "earlier version".into());
        let place = c.anchor.hunk_id.as_deref().map(|h| h.split('#').next().unwrap_or(h).to_string());
        let label = match place {
            Some(p) => format!("on {v} · {p}"),
            None => format!("on {v}"),
        };
        head = head.child(text(label).font(k.ty.small).color(k.c.text_faint));
    }
    if let Some(l) = lines_label(&c.anchor) {
        head = head.child(text(l).font(k.ty.small).color(k.c.text_faint));
    }
    head = head.child(el().grow(1.0));
    if sent {
        let id = c.id.clone();
        head = head.child(
            Button::new("Collapse")
                .icon(&glyphs::CHEVRON_UP)
                .variant(ButtonVariant::GhostMuted)
                .control_size(ControlSize::Small)
                .help("Fold this conversation to one line")
                .on_press(move |s: &mut App| s.review_collapse_comment(&id, true))
                .build(k)
                .key(format!("review-collapse-{}", c.id)),
        );
    }
    if !sent {
        let (e, d) = (c.id.clone(), c.id.clone());
        if r.older().is_none() {
            head = head.child(small(k, "Edit", ButtonVariant::GhostMuted, format!("review-edit-{}", c.id), move |s| s.review_edit_comment(&e)));
        }
        head = head.child(small(k, "Delete", ButtonVariant::GhostMuted, format!("review-delete-{}", c.id), move |s| s.review_delete_comment(&d)));
    }
    col()
        .key(format!("review-comment-{}", c.id))
        .w_full()
        .gap(4.0)
        .px(10.0)
        .py(6.0)
        .radius(8.0)
        .border(1.0, if sent { k.c.border_weak } else { k.c.text_accent })
        .fill(k.c.surface_raised_base)
        .child(head)
        .child(ui::para(text(c.text.clone()).font(k.ty.ui).color(if sent { k.c.text_muted } else { k.c.text_base })).selectable(true))
        .children(c.replies.iter().map(|rp| reply(k, r, rp)))
        .children(conversation_foot(k, r, c))
}

fn comment_badge(k: &Kit, c: &ReviewComment) -> El {
    let sent = c.sent_at.is_some();
    Badge::new(if c.asked {
        "Asked"
    } else if sent {
        "Sent"
    } else {
        "Draft"
    })
    .variant(if sent { BadgeVariant::Subtle } else { BadgeVariant::Accent })
    .build(k)
}

/// A folded sent comment: badge, place, the comment's first line and the reply count, one line;
/// pressing it unfolds it. Still counted and placed like any comment.
fn collapsed_card(k: &Kit, r: &Review, c: &ReviewComment) -> El {
    let mut place = Vec::new();
    if r.earlier(c) {
        place.push(c.guide_head.as_deref().and_then(|h| r.version_label(h)).unwrap_or_else(|| "earlier version".into()));
    }
    if let Some(l) = lines_label(&c.anchor) {
        place.push(l);
    }
    let first = c.text.lines().map(str::trim).find(|l| !l.is_empty()).unwrap_or_default().to_string();
    let n = c.replies.len();
    let count = match n {
        0 if c.asked => "no answer yet".to_string(),
        1 => "1 reply".to_string(),
        n => format!("{n} replies"),
    };
    let id = c.id.clone();
    row()
        .key(format!("review-comment-{}", c.id))
        .w_full()
        .gap(6.0)
        .center_y()
        .px(10.0)
        .py(4.0)
        .radius(8.0)
        .border(1.0, k.c.border_weak)
        .fill(k.c.surface_raised_base)
        .hover_fill(k.c.surface_raised_hover)
        .on_press(move |s: &mut App| s.review_collapse_comment(&id, false))
        .child(comment_badge(k, c))
        .children((!place.is_empty()).then(|| text(place.join(" · ")).font(k.ty.small).color(k.c.text_faint)))
        .child(ui::line(text(first).font(k.ty.small).color(k.c.text_muted)).grow(1.0).min_w(0.0))
        .child(text(count).key(format!("review-comment-{}-count", c.id)).font(k.ty.small).color(k.c.text_faint))
        .child(
            IconButton::new(&glyphs::CHEVRON_DOWN)
                .variant(IconButtonVariant::GhostMuted)
                .help("Expand this conversation")
                .on_press({
                    let id = c.id.clone();
                    move |s: &mut App| s.review_collapse_comment(&id, false)
                })
                .build(k)
                .key(format!("review-expand-{}", c.id)),
        )
}

/// One turn after a sent comment, indented under it: the thread's answer (`review.reply`) or
/// the user's follow-up (`review.followUp`).
fn reply(k: &Kit, r: &Review, rp: &ReviewCommentReply) -> El {
    let by_user = rp.author.as_deref() == Some(REPLY_USER);
    // The thread that answered, by id (older files have no author: "Thread").
    let mut who = match rp.author.as_deref() {
        _ if by_user => "You followed up".to_string(),
        Some(a) if !a.is_empty() => format!("{a} replied"),
        _ => "Thread replied".to_string(),
    };
    // A turn from another version than the one on screen says which.
    if let (Some(h), Some(g)) = (rp.guide_head.as_deref(), r.guide())
        && g.head != h
    {
        who = format!("{who} · on {}", r.version_label(h).unwrap_or_else(|| "an earlier version".into()));
    }
    let body = if by_user {
        ui::para(text(rp.text.clone()).font(k.ty.ui).color(k.c.text_muted)).selectable(true)
    } else {
        crate::links::markdown(rp.text.clone()).selectable(true).build(k)
    };
    col()
        .w_full()
        .gap(2.0)
        .pl(8.0)
        .border_sides([0.0, 0.0, 0.0, 2.0], if by_user { k.c.text_accent } else { k.c.border_weak })
        .child(text(who).font(k.ty.small).color(k.c.text_faint))
        .child(body)
}

/// Under a sent comment's conversation: "Crew is replying…" while the user spoke last, the
/// follow-up field when open, else "Follow up" (or why the thread cannot answer).
fn conversation_foot(k: &Kit, r: &Review, c: &ReviewComment) -> Option<El> {
    if c.sent_at.is_none() || (c.replies.is_empty() && !c.asked) {
        return None;
    }
    let key = format!("review-comment-{}", c.id);
    let note = |t: String, color| ui::para(text(t).font(k.ty.small).color(color));
    let open = r.follow_up.as_ref().filter(|f| f.id == c.id);
    if awaiting_reply(c) && open.is_none_or(|f| f.sending) {
        let line = match &r.thread_closed {
            Some(why) => note(why.clone(), k.c.text_faint),
            None if c.replies.is_empty() => note("Asked · waiting for an answer".into(), k.c.text_faint),
            None => note("The thread is replying…".into(), k.c.text_faint),
        };
        return Some(line.key(format!("{key}-waiting")));
    }
    if let Some(f) = open {
        return Some(follow_up_field(k, f));
    }
    if let Some(why) = &r.thread_closed {
        return Some(note(why.clone(), k.c.text_faint).key(format!("{key}-closed")));
    }
    let id = c.id.clone();
    Some(
        row()
            .w_full()
            .child(small(k, "Follow up", ButtonVariant::GhostMuted, format!("review-follow-{}", c.id), move |s| s.review_follow_up_start(&id))),
    )
}

/// The follow-up's field in its card, with Cancel and Send.
fn follow_up_field(k: &Kit, f: &FollowUp) -> El {
    let has_text = !f.field.text.trim().is_empty();
    let field = TextArea::new(&f.field)
        .label("Follow-up")
        .placeholder("Ask the thread more about this (⌘↩ to send, Esc to cancel)")
        .width(None)
        .auto_grow(2, 8)
        .on_edit(|s: &mut App| &mut s.review.as_mut().expect("review open").follow_up.as_mut().expect("follow-up open").field)
        .on_submit(|s: &mut App, _: &mut Tx| s.review_follow_up_send())
        .on_key(|s: &mut App, ev, _| {
            if ev.key == Key::Escape {
                s.review_follow_up_cancel();
                return true;
            }
            false
        })
        .build(k)
        .key(FOLLOW_KEY);
    let mut buttons = row().w_full().gap(6.0).center_y();
    buttons = match &f.error {
        Some(e) => buttons.child(ui::line(text(e.clone()).font(k.ty.small).color(k.c.danger.icon)).grow(1.0)),
        None => buttons.child(el().grow(1.0)),
    };
    buttons = buttons.child(small(k, "Cancel", ButtonVariant::Ghost, "review-follow-cancel", |s| s.review_follow_up_cancel())).child(
        Button::new(if f.sending { "Sending…" } else { "Send" })
            .variant(ButtonVariant::Submit)
            .control_size(ControlSize::Small)
            .disabled(!has_text || f.sending)
            .shortcut("cmd+enter")
            .on_press(|s: &mut App| s.review_follow_up_send())
            .build(k)
            .key("review-follow-send"),
    );
    col().key("review-follow").w_full().gap(6.0).pt(2.0).child(field).child(buttons)
}

fn composer(k: &Kit, c: &Composer) -> El {
    let where_ = match (&c.anchor.group_id, &c.anchor.hunk_id, lines_label(&c.anchor)) {
        (_, Some(_), Some(l)) => format!("On {l}"),
        (_, Some(_), None) => "On this hunk".into(),
        _ => "On this group".into(),
    };
    let has_text = !c.field.text.trim().is_empty();
    let field = TextArea::new(&c.field)
        .label("Review comment")
        .placeholder("Your comment for the thread (⌘↩ to save as a draft, ⇧⌘↩ to ask now, Esc to cancel)")
        .width(None)
        .auto_grow(2, 8)
        .on_edit(|s: &mut App| &mut s.review.as_mut().expect("review open").composer.as_mut().expect("composer open").field)
        // ⇧⌘↩ asks now; caught before the field's own ⌘↩ (Add draft) sees it.
        .on_key_preview(|s: &mut App, ev: &KeyEvent, _| {
            if ev.key == Key::Enter && ev.mods.cmd && ev.mods.shift {
                s.review_compose_ask();
                return true;
            }
            false
        })
        .on_submit(|s: &mut App, _: &mut Tx| s.review_compose_submit())
        .on_key(|s: &mut App, ev, _| {
            if ev.key == Key::Escape {
                s.review_compose_cancel();
                return true;
            }
            false
        })
        .build(k)
        .key(COMPOSER_KEY);
    let status = match &c.error {
        Some(e) => ui::line(text(e.clone()).font(k.ty.small).color(k.c.danger.icon)),
        None => ui::line(text(where_).font(k.ty.small).color(k.c.text_faint)),
    };
    let buttons = row()
        .w_full()
        .gap(6.0)
        .center_y()
        .child(status.grow(1.0))
        .child(small(k, "Cancel", ButtonVariant::Ghost, "review-compose-cancel", |s| s.review_compose_cancel()))
        .child(
            Button::new(if c.asking { "Asking…" } else { "Ask" })
                .variant(ButtonVariant::Outline)
                .control_size(ControlSize::Small)
                .disabled(!has_text || c.asking)
                .shortcut("cmd+shift+enter")
                .on_press(|s: &mut App| s.review_compose_ask())
                .build(k)
                .key("review-compose-ask"),
        )
        .child(
            Button::new(if c.editing.is_some() { "Save" } else { "Add draft" })
                .variant(ButtonVariant::Submit)
                .control_size(ControlSize::Small)
                .disabled(!has_text || c.asking)
                .shortcut("cmd+enter")
                .on_press(|s: &mut App| s.review_compose_submit())
                .build(k)
                .key("review-compose-add"),
        );
    col().key("review-composer").w_full().gap(6.0).child(field).child(buttons)
}

/// The footer's general comment on the whole review: one line until focused or written in.
/// ⌘↩ sends it (with any line drafts); Approve / Request changes take it as their summary.
fn summary_field(k: &Kit, r: &Review) -> El {
    let open = r.summary.focused || !r.summary.text.is_empty();
    TextArea::new(&r.summary)
        .label("Comment on the whole review")
        .placeholder("Leave a comment on the whole review… (⌘↩ to send)")
        .width(None)
        .auto_grow(if open { 3 } else { 1 }, if open { 8 } else { 1 })
        .on_edit(|s: &mut App| &mut s.review.as_mut().expect("review open").summary)
        .on_change(|s: &mut App, _: &mut Tx| {
            if let Some(r) = s.review.as_mut() {
                r.summary_dirty = true;
            }
        })
        .on_submit(|s: &mut App, _: &mut Tx| s.review_send_comments())
        .build(k)
        .key(SUMMARY_KEY)
}

/// Pinned at the bottom: drafts to send, the outcome of the last action, the gate's warning,
/// and Approve / Request changes tied to the agent's question.
fn footer(s: &App, k: &Kit, r: &Review) -> El {
    let mut c = col().key("review-footer").w_full().gap(6.0).px(12.0).py(10.0).border_sides([1.0, 0.0, 0.0, 0.0], k.c.border_weak);
    // Approved is final; after Request changes the review goes on (more comments, more requests).
    let verdict = r.got.as_ref().and_then(|g| g.state.verdict.as_ref()).filter(|v| v.kind == "approved");
    let drafts = r.drafts().len();
    let sends = r.send_count();
    if let Some((on, latest)) = r.older() {
        // An older version is read-only: no sending, no verdict; they act on the latest.
        if let Some(o) = &r.outcome {
            c = c.child(
                ui::para(text(o.text.clone()).font(k.ty.small).color(if o.ok { k.c.success.icon } else { k.c.danger.icon })).key("review-outcome"),
            );
        }
        let mut msg = format!("Viewing v{on} — comments and verdicts apply to the latest version.");
        if drafts > 0 {
            msg.push_str(&format!(" {drafts} draft comment{} to send there.", if drafts == 1 { "" } else { "s" }));
        }
        return c.child(
            row()
                .key("review-older-notice")
                .w_full()
                .gap(8.0)
                .center_y()
                .flex_wrap()
                .child(ui::para(text(msg).font(k.ty.small).color(k.c.text_muted)).grow(1.0).min_w(120.0))
                .child(
                    Button::new(format!("Go to latest (v{latest})"))
                        .variant(ButtonVariant::Submit)
                        .control_size(ControlSize::Small)
                        .on_press(|s: &mut App| s.review_go_latest())
                        .build(k)
                        .key("review-go-latest"),
                ),
        );
    }
    if verdict.is_none() {
        c = c.child(summary_field(k, r));
    }
    if sends > 0 && verdict.is_none() {
        let label = if drafts == 0 { "Send comment".to_string() } else { format!("Send {sends} comment{}", if sends == 1 { "" } else { "s" }) };
        c = c.child(
            row()
                .key("review-drafts")
                .w_full()
                .gap(8.0)
                .center_y()
                .child(
                    ui::line(text(format!("{sends} draft comment{}", if sends == 1 { "" } else { "s" })).font(k.ty.small).color(k.c.text_muted))
                        .grow(1.0),
                )
                .child(
                    Button::new(label)
                        .variant(ButtonVariant::Outline)
                        .control_size(ControlSize::Small)
                        .disabled(r.busy)
                        .help("Send the drafts to the thread as one message, with the code they point at")
                        .on_press(|s: &mut App| s.review_send_comments())
                        .build(k)
                        .key("review-send"),
                ),
        );
    }
    if let Some(o) = &r.outcome {
        c = c.child(
            ui::para(text(o.text.clone()).font(k.ty.small).color(if o.ok { k.c.success.icon } else { k.c.danger.icon })).key("review-outcome"),
        );
    }
    if let Some(gate) = r.gate.as_ref().filter(|_| verdict.is_none()) {
        let names: Vec<String> = gate.iter().map(|id| section_title(r, &Step::Group(id.clone()))).collect();
        let n = names.len();
        let msg =
            format!("{n} high-risk group{} not reviewed: {}. Approve anyway, or review first.", if n == 1 { "" } else { "s" }, names.join(", "));
        c = c.child(
            row()
                .key("review-gate")
                .w_full()
                .gap(8.0)
                .px(10.0)
                .py(6.0)
                .radius(8.0)
                .fill(k.c.warning.bg)
                .border(1.0, k.c.warning.border)
                .child(text("⚠").font(k.ty.small).color(k.c.warning.icon))
                .child(ui::para(text(msg).font(k.ty.small).color(k.c.warning.fg)).grow(1.0)),
        );
    }
    let item = verdict_item(s, &r.thread_id, r.item_id.as_deref());
    let requested = r.got.as_ref().and_then(|g| g.state.verdict.as_ref()).filter(|v| v.kind == "changes_requested");
    let about = match (item, verdict, requested) {
        (_, Some(v), _) => {
            let what = if v.overrode { "Approved anyway" } else { "Approved" };
            format!("{what} {}", crate::recent::short_day(&v.at)).trim().to_string()
        }
        (Some((agent, i)), _, _) => format!("Answers {agent}: {}", ui::plain(&i.text)),
        (None, _, Some(v)) => format!("Changes requested {}; more comments go to the thread.", crate::recent::short_day(&v.at)).replace("  ", " "),
        (None, _, None) => "No open question from the agent; the verdict goes to the thread.".into(),
    };
    if verdict.is_some() {
        // Decided: the verdict state replaces the buttons.
        return c.child(
            row()
                .key("review-verdict")
                .w_full()
                .gap(8.0)
                .center_y()
                .child(text("✓").font(k.ty.small).color(k.c.success.icon))
                .child(ui::line(text(about).font(k.ty.small).color(k.c.text_muted)).grow(1.0).min_w(120.0)),
        );
    }
    let anyway = r.gate.is_some();
    let approve = Button::new(if r.busy {
        "Sending…"
    } else if anyway {
        "Approve anyway"
    } else {
        "Approve"
    })
    .variant(if anyway { ButtonVariant::Warning } else { ButtonVariant::Submit })
    .control_size(ControlSize::Small)
    .disabled(r.busy)
    .on_press(|s: &mut App| s.review_approve())
    .build(k)
    .key("review-approve");
    let changes = Button::new(if drafts > 0 { format!("Request changes ({drafts})") } else { "Request changes".into() })
        .variant(ButtonVariant::Outline)
        .control_size(ControlSize::Small)
        .disabled(r.busy)
        .help(if item.is_some() {
            "Send the drafts to the thread and answer the agent: changes requested"
        } else {
            "Send the drafts and the verdict to the thread (no open question from the agent)"
        })
        .on_press(|s: &mut App| s.review_request_changes())
        .build(k)
        .key("review-request-changes");
    // Changes already requested with no question open and nothing new to send: asking again
    // would say nothing new; more comments go through "Send".
    let offer_changes = item.is_some() || requested.is_none() || drafts > 0;
    c.child(
        row()
            .key("review-verdict")
            .w_full()
            .gap(8.0)
            .center_y()
            .flex_wrap()
            .child(ui::line(text(about).font(k.ty.small).color(k.c.text_faint)).grow(1.0).min_w(120.0))
            .children(offer_changes.then_some(changes))
            .child(approve),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fixture() -> Value {
        json!({
            "agentId": "b", "threadId": "b-3", "baseRef": "main", "branch": "helm/b-3", "base": "aaaaaaa1", "head": "bbbbbbb2", "link": "helm://review/b-3",
            "guide": { "version": 1, "threadId": "b-3", "base": "a", "head": "b", "source": "author", "title": "T", "overview": "O",
                "groups": [
                    { "id": "g1", "title": "Core", "summary": "s", "attention": "judgment", "risk": "high", "why": "w", "hunks": [{ "id": "a.ts#1" }] },
                    { "id": "g2", "title": "Edge", "summary": "s", "attention": "skim", "risk": "low", "why": "w", "hunks": [{ "id": "b.ts#2" }] }
                ],
                "mechanical": [{ "id": "m1", "reason": "lockfile", "kind": "lockfile", "hunks": ["l#1", "l#2", "l#3"], "sample": ["l#2"] }],
                "checks": [], "createdAt": "" },
            "skeleton": { "version": 1, "baseRef": "main", "branch": "helm/b-3", "base": "a", "head": "b", "commits": 2, "files": [],
                "totals": { "files": 3, "hunks": 5, "added": 10, "removed": 2, "mechanical": 3 } },
            "state": { "version": 1, "threadId": "b-3", "head": "b", "reviewedGroups": [], "reviewedHunks": [], "comments": [], "updatedAt": "" }
        })
    }

    fn open() -> App {
        let mut s = App::default();
        s.open_review("b-3", None);
        let (_, params, done) = s.calls.borrow_mut().remove(0);
        assert_eq!(params["threadId"], "b-3");
        let mut tx = Tx::default();
        done(&mut s, &mut tx, Ok(fixture()));
        s
    }

    #[test]
    fn follow_up_opens_sends_and_takes_the_answer() {
        let mut s = open();
        let sent = json!({ "id": "q1", "anchor": { "hunkId": "a.ts#1", "startLine": 3 }, "text": "Why?", "createdAt": "", "sentAt": "x",
            "replies": [{ "text": "Because.", "createdAt": "" }] });
        s.review.as_mut().unwrap().got.as_mut().unwrap().state.comments.push(serde_json::from_value(sent).unwrap());
        s.review_follow_up_start("q1");
        let f = s.review.as_ref().unwrap().follow_up.as_ref().expect("composer open");
        assert!(f.field.focused && f.id == "q1");
        s.review.as_mut().unwrap().follow_up.as_mut().unwrap().field = TextEdit::new("Which spec?");
        s.review_follow_up_send();
        let (method, params, done) = s.calls.borrow_mut().remove(0);
        assert_eq!(method, "review.followUp");
        assert_eq!(params["guideHead"], "b", "the version on screen goes along");
        assert_eq!(
            (params["threadId"].as_str(), params["commentId"].as_str(), params["text"].as_str()),
            (Some("b-3"), Some("q1"), Some("Which spec?"))
        );
        let c = |s: &App| s.review.as_ref().unwrap().got.as_ref().unwrap().state.comments[0].clone();
        assert!(awaiting_reply(&c(&s)), "shows at once, waiting for the thread");
        let stored = json!({ "threadId": "b-3", "delivery": "started", "messageId": "m", "link": "",
            "reply": { "id": "r2", "author": "user", "text": "Which spec?", "createdAt": "" },
            "comment": { "id": "q1", "anchor": {}, "text": "Why?", "createdAt": "", "sentAt": "x",
                "replies": [{ "id": "r1", "author": "b-3", "text": "Because.", "createdAt": "" }, { "id": "r2", "author": "user", "text": "Which spec?", "createdAt": "" }] } });
        done(&mut s, &mut Tx::default(), Ok(stored));
        assert!(s.review.as_ref().unwrap().follow_up.is_none(), "closes once sent");
        assert_eq!(c(&s).replies.iter().map(|r| r.id.clone().unwrap_or_default()).collect::<Vec<_>>(), ["r1", "r2"]);
        assert!(awaiting_reply(&c(&s)));
    }

    #[test]
    fn ask_sends_a_line_question_now_and_waits_for_the_answer() {
        let mut s = open();
        s.review_compose(ReviewAnchor { hunk_id: Some("a.ts#1".into()), start_line: Some(94), ..Default::default() });
        s.review.as_mut().unwrap().composer.as_mut().unwrap().field = TextEdit::new("What is the opaque type?");
        s.review_compose_ask();
        let (method, params, done) = s.calls.borrow_mut().remove(0);
        assert_eq!(method, "review.ask");
        assert_eq!(params["comment"]["text"], "What is the opaque type?");
        assert_eq!(params["comment"]["anchor"]["startLine"], 94);
        assert!(params.get("verdict").is_none());
        assert!(s.review.as_ref().unwrap().composer.as_ref().unwrap().asking, "the composer waits");
        s.review_compose_submit();
        assert!(s.calls.borrow().is_empty(), "no draft while asking");
        let id = params["comment"]["id"].as_str().unwrap().to_string();
        let stored = json!({ "threadId": "b-3", "delivery": "started", "messageId": "m", "link": "",
            "comment": { "id": id, "anchor": { "hunkId": "a.ts#1", "startLine": 94 }, "text": "What is the opaque type?", "createdAt": "", "sentAt": "x", "asked": true } });
        done(&mut s, &mut Tx::default(), Ok(stored));
        let r = s.review.as_ref().unwrap();
        assert!(r.composer.is_none(), "closes once asked");
        let c = &r.got.as_ref().unwrap().state.comments[0];
        assert!(c.asked && awaiting_reply(c), "asked · waiting for an answer");
        assert!(r.got.as_ref().unwrap().state.verdict.is_none(), "no verdict");
        let mut answered = c.clone();
        answered.replies.push(ReviewCommentReply { author: Some("b-3".into()), text: "A branded string.".into(), ..Default::default() });
        assert!(!awaiting_reply(&answered));
    }

    #[test]
    fn a_refused_ask_keeps_the_text_and_says_why() {
        let mut s = open();
        s.review_compose(ReviewAnchor { hunk_id: Some("a.ts#1".into()), ..Default::default() });
        s.review.as_mut().unwrap().composer.as_mut().unwrap().field = TextEdit::new("Why?");
        s.review_compose_ask();
        let (_, _, done) = s.calls.borrow_mut().remove(0);
        let err = crate::client::RpcError { code: -32602, message: "thread b-3 is archived".into() };
        done(&mut s, &mut Tx::default(), Err(err));
        let r = s.review.as_ref().unwrap();
        let c = r.composer.as_ref().expect("still open");
        assert_eq!(c.field.text, "Why?");
        assert!(!c.asking && c.error.is_some());
        assert!(r.got.as_ref().unwrap().state.comments.is_empty());
    }

    #[test]
    fn a_refused_follow_up_keeps_the_text_and_says_why() {
        let mut s = open();
        let sent =
            json!({ "id": "q1", "anchor": {}, "text": "Why?", "createdAt": "", "sentAt": "x", "replies": [{ "text": "Because.", "createdAt": "" }] });
        s.review.as_mut().unwrap().got.as_mut().unwrap().state.comments.push(serde_json::from_value(sent).unwrap());
        s.review_follow_up_start("q1");
        s.review.as_mut().unwrap().follow_up.as_mut().unwrap().field = TextEdit::new("Still there?");
        s.review_follow_up_send();
        let (_, _, done) = s.calls.borrow_mut().remove(0);
        let err = crate::client::RpcError { code: -32602, message: "thread b-3 is archived".into() };
        done(&mut s, &mut Tx::default(), Err(err));
        let r = s.review.as_ref().unwrap();
        let f = r.follow_up.as_ref().expect("still open");
        assert_eq!(f.field.text, "Still there?");
        assert!(!f.sending && f.error.is_some());
        assert_eq!(r.got.as_ref().unwrap().state.comments[0].replies.len(), 1, "the optimistic turn is taken back");
        assert!(r.thread_closed.is_some());
    }

    #[test]
    fn editing_a_line_comment_draws_one_composer() {
        use rune::{Env, Runtime};
        let composers = |s: App| {
            let mut rt = Runtime::new(s, crate::view::view, (1600.0, 1000.0), Env::new(true, 1.0));
            for i in 0..4 {
                rt.frame(if i == 0 { 0.0 } else { 0.5 });
            }
            let n = rt.elements().iter().filter(|e| e.key.as_deref() == Some(COMPOSER_KEY)).count();
            (n, rt.state)
        };
        let mut s = App::default();
        crate::sample::review_range(&mut s);
        s.review_compose_cancel();
        let c = s.review.as_ref().unwrap().got.as_ref().unwrap().state.comments.iter().find(|c| c.anchor.start_line.is_some()).unwrap().clone();
        s.review_edit_comment(&c.id);
        let (n, mut s) = composers(s);
        assert_eq!(n, 1, "the edit box is drawn once, in place of the card");
        // Cancel, then a new comment on the same lines still opens its own composer.
        s.review_compose_cancel();
        s.review_compose(c.anchor.clone());
        let (n, s) = composers(s);
        assert_eq!(n, 1);
        assert!(s.review.as_ref().unwrap().composer.as_ref().unwrap().editing.is_none());
    }

    #[test]
    fn parses_review_links() {
        assert_eq!(parse_link("helm://review/board-3"), Some("board-3".into()));
        assert_eq!(parse_link(" helm://review/helm-105 "), Some("helm-105".into()));
        for bad in ["helm://review/", "helm://review/a/b", "helm://artifact/b/x", "https://x", "helm://review/a?b"] {
            assert_eq!(parse_link(bad), None, "{bad}");
        }
    }

    #[test]
    fn a_review_link_opens_the_review_fullscreen() {
        let mut s = App::default();
        s.open_link("helm://review/b-3");
        assert_eq!(s.review.as_ref().map(|r| r.thread_id.as_str()), Some("b-3"));
        assert!(s.is_review_expanded());
        assert!(s.artifacts.panel.is_none());
        assert_eq!(s.calls.borrow()[0].0, "review.get");
    }

    #[test]
    fn expands_toggles_and_esc_exits() {
        let mut s = open();
        let ev = |key: Key, shift: bool, cmd: bool| KeyEvent { key, mods: rune::Mods { shift, cmd, ..Default::default() } };
        let esc = ev(Key::Escape, false, false);
        let toggle = ev(Key::Command('f'), true, true);
        assert!(s.is_review_expanded(), "a review opens fullscreen");
        assert!(s.expand_key(&toggle) && !s.is_review_expanded() && s.review.is_some(), "⇧⌘F docks it");
        assert!(!s.expand_key(&esc), "Esc in the side panel is the panel's (main.rs)");
        assert!(s.expand_key(&toggle) && s.is_review_expanded(), "⇧⌘F expands");
        // J still steps in fullscreen.
        assert!(s.review_key(&ev(Key::Text("j".into()), false, false)));
        assert!(s.is_review_expanded());
        // The composer takes Esc first.
        s.review_compose(ReviewAnchor { group_id: Some("g1".into()), ..Default::default() });
        assert!(!s.expand_key(&esc) && s.is_review_expanded());
        s.review_compose_cancel();
        assert!(s.expand_key(&esc), "then Esc closes it");
        assert!(s.review.is_none() && s.thread.is_none() && !s.inspector.is_open(), "side panel and all");
    }

    /// Esc from a full-window review opened over a thread in the side panel closes both.
    #[test]
    fn esc_from_a_full_review_closes_the_thread_too() {
        let mut s = App::default();
        s.open_thread("b-3");
        s.open_review("b-3", None);
        assert!(s.is_review_expanded(), "from the thread panel it opens full too");
        assert!(s.expand_key(&KeyEvent { key: Key::Escape, mods: Default::default() }));
        assert!(s.review.is_none() && s.thread.is_none() && !s.inspector.is_open());
    }

    /// Beside an expanded conversation a review opens in the side panel; Esc closes it, then
    /// a second Esc the conversation.
    #[test]
    fn beside_an_expanded_thread_esc_closes_the_side_panel_first() {
        let mut s = App::default();
        s.open_thread("b-3");
        assert!(s.toggle_expanded() && s.is_thread_expanded());
        s.open_review("b-3", None);
        assert!(s.review.is_some() && !s.is_review_expanded() && s.is_thread_expanded(), "beside it");
        let mut rt = rune::Runtime::new(s, crate::view::view, (1400.0, 900.0), rune::Env::new(true, 1.0));
        rt.on_key = Some(crate::on_key);
        rt.frame(1.0 / 60.0);
        let esc = KeyEvent { key: Key::Escape, mods: Default::default() };
        rt.key(esc.clone());
        rt.frame(1.0 / 60.0);
        assert!(rt.state.review.is_none() && rt.state.is_thread_expanded(), "the side panel closes first");
        rt.key(esc);
        rt.frame(1.0 / 60.0);
        assert!(rt.state.thread.is_none() && !rt.state.inspector.is_open(), "then the conversation");
    }

    #[test]
    fn a_needs_you_review_link_opens_expanded_and_approve_collapses() {
        let mut s = App::default();
        s.open_link_expanded("helm://review/b-3");
        assert!(s.is_review_expanded());
        let (_, _, done) = s.calls.borrow_mut().remove(0);
        let mut tx = Tx::default();
        done(&mut s, &mut tx, Ok(fixture()));
        s.calls.borrow_mut().clear();
        s.review_verdict("approved", true);
        let (m, _, done) = s.calls.borrow_mut().remove(0);
        assert_eq!(m, "review.setState");
        done(&mut s, &mut tx, Ok(json!({ "state": fixture()["state"].clone() })));
        assert!(s.review.is_some() && !s.is_review_expanded(), "the outcome reads in the panel");
    }

    #[test]
    fn request_changes_keeps_the_review_open_and_a_new_version_is_offered_not_shown() {
        let mut s = App::default();
        s.open_link_expanded("helm://review/b-3");
        let (_, _, done) = s.calls.borrow_mut().remove(0);
        let mut tx = Tx::default();
        let mut v1 = fixture();
        v1["guide"]["revision"] = json!(1);
        v1["versions"] = json!([{ "revision": 1, "head": "b", "title": "T", "createdAt": "" }]);
        done(&mut s, &mut tx, Ok(v1.clone()));
        s.review_step(true); // on g2 → its hunk b.ts#2
        s.review_step(true);
        assert_eq!(s.review.as_ref().unwrap().step, Step::Group("g2".into()));
        s.calls.borrow_mut().clear();
        s.review_verdict("changes_requested", false);
        let (m, p, done) = s.calls.borrow_mut().remove(0);
        assert_eq!((m.as_str(), p["head"].as_str()), ("review.setState", Some("b")), "the version on screen");
        let mut state = v1["state"].clone();
        state["verdict"] = json!({ "kind": "changes_requested", "at": "", "overrode": false, "guideHead": "b" });
        done(&mut s, &mut tx, Ok(json!({ "state": state })));
        let r = s.review.as_ref().unwrap();
        assert!(s.is_review_expanded(), "the reader stays where they were");
        assert_eq!(r.step, Step::Group("g2".into()));
        assert!(r.awaiting_changes());

        // The thread publishes v2: offered, never shown by itself.
        s.calls.borrow_mut().clear();
        s.on_review_changed(Some("b-3"), Some("guide"));
        let (m, p, done) = s.calls.borrow_mut().remove(0);
        assert_eq!(m, "review.get");
        assert!(p.get("head").is_none(), "asks for the newest");
        let mut v2 = fixture();
        v2["guide"]["head"] = json!("c");
        v2["guide"]["revision"] = json!(2);
        v2["guide"]["groups"] = json!([
            { "id": "x", "title": "Edge v2", "summary": "s", "attention": "skim", "risk": "low", "why": "w", "hunks": [{ "id": "b.ts#2" }] },
            { "id": "y", "title": "Core v2", "summary": "s", "attention": "judgment", "risk": "high", "why": "w", "hunks": [{ "id": "a.ts#9" }] }
        ]);
        v2["versions"] =
            json!([{ "revision": 1, "head": "b", "title": "T", "createdAt": "" }, { "revision": 2, "head": "c", "title": "T", "createdAt": "" }]);
        done(&mut s, &mut tx, Ok(v2.clone()));
        let r = s.review.as_ref().unwrap();
        assert_eq!(r.guide().unwrap().head, "b", "still on v1");
        assert!(r.newer.is_some() && !r.awaiting_changes());
        assert_eq!(r.versions().len(), 2);

        // Loading it keeps the place: the section holding the same hunk.
        s.calls.borrow_mut().clear();
        s.review_load_newer();
        let (m, p, done) = s.calls.borrow_mut().remove(0);
        assert_eq!((m.as_str(), p["head"].as_str()), ("review.get", Some("c")));
        done(&mut s, &mut tx, Ok(v2));
        let r = s.review.as_ref().unwrap();
        assert_eq!(r.guide().unwrap().head, "c");
        assert!(r.newer.is_none());
        assert_eq!(r.step, Step::Group("x".into()));
        assert_eq!(r.head.as_deref(), Some("c"));

        // ‹ Older goes back to v1 and stays there.
        s.calls.borrow_mut().clear();
        s.review_open_version(Some("b".into()));
        let (_, p, done) = s.calls.borrow_mut().remove(0);
        assert_eq!(p["head"], "b");
        done(&mut s, &mut tx, Ok(v1));
        let r = s.review.as_ref().unwrap();
        assert_eq!((r.guide().unwrap().head.as_str(), r.step.clone()), ("b", Step::Group("g2".into())));
    }

    #[test]
    fn comments_from_another_version_list_on_the_overview_only() {
        let mut s = open();
        let r = s.review.as_mut().unwrap();
        let g = r.got.as_mut().unwrap();
        g.state.comments = vec![
            ReviewComment { id: "old".into(), text: "t".into(), guide_head: Some("a0".into()), ..Default::default() },
            ReviewComment { id: "now".into(), text: "t".into(), guide_head: Some("b".into()), ..Default::default() },
            ReviewComment { id: "pre".into(), text: "t".into(), ..Default::default() },
        ];
        let r = s.review.as_ref().unwrap();
        let ids: Vec<&str> = r.comments_on(|_| true).map(|c| c.id.as_str()).collect();
        assert_eq!(ids, ["now", "pre"]);
        assert!(r.earlier(&r.got.as_ref().unwrap().state.comments[0]));
    }

    #[test]
    fn j_steps_through_sections_and_r_marks_and_advances() {
        let mut s = open();
        let key = |t: &str, shift: bool| KeyEvent { key: Key::Text(t.into()), mods: rune::Mods { shift, ..Default::default() } };
        assert!(s.review_key(&key("j", false)));
        assert_eq!(s.review.as_ref().unwrap().step, Step::Group("g1".into()));
        // Entering a group loads its hunks.
        let calls: Vec<(String, Value)> = s.calls.borrow().iter().map(|c| (c.0.clone(), c.1.clone())).collect();
        assert!(calls.iter().any(|(m, p)| m == "review.get" && p["hunks"] == json!(["a.ts#1"])), "{calls:?}");
        assert!(s.review_key(&key("r", false)));
        let r = s.review.as_ref().unwrap();
        assert!(r.reviewed("g1"));
        assert_eq!(r.step, Step::Group("g2".into()));
        assert!(s.calls.borrow().iter().any(|c| c.0 == "review.setState" && c.1["reviewed"]["groups"] == json!(["g1"])));
        assert!(s.review_key(&key("R", true)));
        assert!(!s.review.as_ref().unwrap().reviewed("g2"));
        s.review_step(true);
        assert_eq!(s.review.as_ref().unwrap().step, Step::Mechanical("m1".into()));
        assert_eq!(s.review.as_ref().unwrap().shown_hunks(&Step::Mechanical("m1".into())), vec!["l#2".to_string()]);
        // Hidden: reviewed groups and mechanical sections leave the rail (the open one stays).
        let r = s.review.as_mut().unwrap();
        r.hide_reviewed = true;
        r.hide_mechanical = true;
        r.step = Step::Overview;
        assert_eq!(r.steps(), vec![Step::Overview, Step::Group("g2".into())]);
    }

    /// Two groups sharing `a.ts`: g1 = a.ts#1 + b.ts#1, g2 = a.ts#2.
    fn files_app(reviewed_hunks: Value, a_hunks: [&str; 2]) -> App {
        let mut v = fixture();
        v["guide"]["groups"] = json!([
            { "id": "g1", "title": "Core", "summary": "s", "attention": "judgment", "risk": "high", "why": "w", "hunks": [{ "id": a_hunks[0] }, { "id": "b.ts#1" }] },
            { "id": "g2", "title": "Edge", "summary": "s", "attention": "skim", "risk": "low", "why": "w", "hunks": [{ "id": a_hunks[1] }] }
        ]);
        v["guide"]["mechanical"] = json!([]);
        v["skeleton"]["files"] = json!([
            { "path": "a.ts", "hunks": [{ "id": a_hunks[0], "path": "a.ts" }, { "id": a_hunks[1], "path": "a.ts" }] },
            { "path": "b.ts", "hunks": [{ "id": "b.ts#1", "path": "b.ts" }] }
        ]);
        v["state"]["reviewedHunks"] = reviewed_hunks;
        let mut s = App::default();
        s.open_review("b-3", None);
        let (_, _, done) = s.calls.borrow_mut().remove(0);
        done(&mut s, &mut Tx::default(), Ok(v));
        s.calls.borrow_mut().clear();
        s
    }

    fn last_set_state(s: &App) -> Value {
        s.calls.borrow().iter().rev().find(|c| c.0 == "review.setState").map(|c| c.1.clone()).expect("a setState call")
    }

    #[test]
    fn a_file_mark_applies_in_every_group_and_groups_follow_their_files() {
        let mut s = files_app(json!([]), ["a.ts#1", "a.ts#2"]);
        s.review_mark_file("a.ts", true);
        let r = s.review.as_ref().unwrap();
        assert!(r.file_reviewed("a.ts") && !r.file_reviewed("b.ts"));
        assert!(r.reviewed("g2"), "g2 touches only a.ts");
        assert!(!r.reviewed("g1"), "g1 still has b.ts");
        let p = last_set_state(&s);
        assert_eq!(p["reviewed"]["hunks"], json!(["a.ts#1", "a.ts#2"]));
        assert_eq!(p["reviewed"]["groups"], json!(["g2"]), "helmd's gate learns the derived group");
        s.review_mark_file("b.ts", true);
        assert!(s.review.as_ref().unwrap().reviewed("g1"));
        assert_eq!(last_set_state(&s)["reviewed"]["groups"], json!(["g1"]));
        // Unmarking a shared file unmarks every group that touches it.
        s.review_mark_file("a.ts", false);
        let r = s.review.as_ref().unwrap();
        assert!(!r.reviewed("g1") && !r.reviewed("g2") && r.file_reviewed("b.ts"));
        let p = last_set_state(&s);
        assert_eq!(p["unreviewed"]["hunks"], json!(["a.ts#1", "a.ts#2"]));
        assert_eq!(p["unreviewed"]["groups"], json!(["g2", "g1"]));
    }

    #[test]
    fn a_group_mark_marks_its_files_and_hide_reviewed_hides_their_cards() {
        let mut s = files_app(json!([]), ["a.ts#1", "a.ts#2"]);
        s.review_mark("g2", true);
        let r = s.review.as_mut().unwrap();
        assert!(r.file_reviewed("a.ts"), "the whole file, also its hunk in g1");
        assert_eq!(last_set_state(&s)["reviewed"]["hunks"], json!(["a.ts#1", "a.ts#2"]));
        let r = s.review.as_mut().unwrap();
        assert_eq!(r.visible_hunks(["a.ts#1", "b.ts#1"]), vec!["a.ts#1", "b.ts#1"]);
        r.hide_reviewed = true;
        assert_eq!(r.visible_hunks(["a.ts#1", "b.ts#1"]), vec!["b.ts#1"]);
        assert_eq!(r.steps(), vec![Step::Overview, Step::Group("g1".into())], "g2 is reviewed and leaves the rail");
        // `V` toggles the topmost card's file.
        s.review_go(Step::Group("g1".into()));
        s.calls.borrow_mut().clear();
        let key = KeyEvent { key: Key::Text("v".into()), mods: rune::Mods::default() };
        assert!(s.review_key(&key));
        assert!(!s.review.as_ref().unwrap().file_reviewed("a.ts"));
    }

    #[test]
    fn the_rail_menu_marks_and_unmarks_only_its_sections_hunks() {
        let mut s = files_app(json!([]), ["a.ts#1", "a.ts#2"]);
        // Full view: wide enough for the rail.
        s.review.as_mut().unwrap().full = true;
        let mut rt = rune::Runtime::new(s, crate::view::view, (1600.0, 900.0), rune::Env::new(true, 1.0));
        let settle = |rt: &mut rune::Runtime<App>| (0..4).for_each(|_| _ = rt.frame(0.5));
        let menu = |rt: &mut rune::Runtime<App>, pick: &str| {
            let (x, y) = rt.find("review-rail-g-g2").expect("rail entry");
            rt.pointer_move(x, y);
            rt.frame(1.0 / 60.0);
            rt.secondary_down(x, y);
            rt.secondary_up(x, y);
            settle(rt);
            rt.resolve_popup(Some(pick)).expect("the item is offered");
            settle(rt);
        };
        let shows = |rt: &rune::Runtime<App>, s: &str| rt.elements().iter().any(|e| e.text.as_deref().is_some_and(|t| t.contains(s)));
        settle(&mut rt);
        let step = rt.state.review.as_ref().unwrap().step.clone();
        assert!(shows(&rt, "0 of 2 groups · 0 of 2 files reviewed"));

        menu(&mut rt, crate::menus::item::MARK_REVIEWED);
        let r = rt.state.review.as_ref().unwrap();
        assert!(r.reviewed("g2") && !r.reviewed("g1") && !r.file_reviewed("a.ts"));
        assert_eq!(r.step, step, "right-click does not navigate");
        let p = last_set_state(&rt.state);
        assert_eq!(p["reviewed"], json!({ "groups": ["g2"], "hunks": ["a.ts#2"] }));
        assert!(shows(&rt, "1 of 2 groups") && shows(&rt, "✓"));

        // The other half of `a.ts` completes the file.
        rt.update(|s, _| s.review_mark_section_only("g1", true));
        settle(&mut rt);
        assert!(shows(&rt, "2 of 2 groups · 2 of 2 files reviewed"));

        menu(&mut rt, crate::menus::item::MARK_UNREVIEWED);
        let r = rt.state.review.as_ref().unwrap();
        assert!(r.reviewed("g1") && !r.reviewed("g2"), "g1 keeps its own mark");
        let p = last_set_state(&rt.state);
        assert_eq!(p["unreviewed"], json!({ "groups": ["g2"], "hunks": ["a.ts#2"] }));
        assert!(shows(&rt, "1 of 2 groups · 1 of 2 files reviewed"));
    }

    #[test]
    fn a_new_version_unmarks_only_the_files_it_changed() {
        // Marks were made on a.ts#1, a.ts#2 and b.ts#1; the new version rewrote a.ts's second hunk.
        let s = files_app(json!(["a.ts#1", "a.ts#2", "b.ts#1"]), ["a.ts#1", "a.ts#9"]);
        let r = s.review.as_ref().unwrap();
        assert!(!r.file_reviewed("a.ts"), "changed since last viewed");
        assert!(r.file_reviewed("b.ts"), "unchanged stays reviewed");
        assert!(!r.reviewed("g1") && !r.reviewed("g2"));
    }

    #[test]
    fn approve_warns_once_about_unreviewed_high_risk_groups_then_overrides() {
        let mut s = open();
        s.calls.borrow_mut().clear();
        s.review_approve();
        assert_eq!(s.review.as_ref().unwrap().gate, Some(vec!["g1".to_string()]));
        assert!(s.calls.borrow().is_empty(), "the first click only warns");
        s.review_approve();
        let calls = s.calls.borrow();
        assert_eq!(calls[0].0, "review.setState");
        assert_eq!(calls[0].1["verdict"], "approved");
        assert_eq!(calls[0].1["override"], true);
    }

    #[test]
    fn approve_without_high_risk_left_goes_straight_through() {
        let mut s = open();
        s.review_mark("g1", true);
        s.calls.borrow_mut().clear();
        s.review_approve();
        let calls = s.calls.borrow();
        assert_eq!(calls[0].1["verdict"], "approved");
        assert!(calls[0].1.get("override").is_none());
    }

    #[test]
    fn line_picks_become_new_side_anchors() {
        let h = ReviewHunkText {
            id: "a#1".into(),
            old_start: 10,
            new_start: 10,
            lines: vec![" a".into(), "-b".into(), "+c".into(), "+d".into(), " e".into()],
            ..Default::default()
        };
        let lines = diff_lines(&h);
        assert_eq!((lines[1].old, lines[1].new), (Some(11), None));
        assert_eq!((lines[2].old, lines[2].new), (None, Some(11)));
        assert_eq!((lines[4].old, lines[4].new), (Some(12), Some(13)));
        let a = line_anchor("a#1", &lines, 1, 3);
        assert_eq!((a.start_line, a.end_line, a.side.as_deref()), (Some(11), Some(12), None));
        let a = line_anchor("a#1", &lines, 1, 1);
        assert_eq!((a.start_line, a.end_line, a.side.as_deref()), (Some(11), None, Some("old")));
        assert_eq!(anchor_end_index(&line_anchor("a#1", &lines, 2, 3), &lines), Some(3));
        let mut s = App::default();
        s.review = Some(Review::new("t", None));
        s.review_pick_line("a#1", 3);
        s.review_pick_line("a#1", 1);
        assert_eq!(s.review.as_ref().unwrap().selection, Some(Selection { hunk: "a#1".into(), from: 1, to: 3 }));
    }

    #[test]
    fn dragging_from_one_line_to_another_selects_the_range_and_opens_the_composer() {
        let h = ReviewHunkText {
            path: "a.ts".into(),
            old_start: 10,
            new_start: 10,
            lines: vec![" a".into(), " b".into(), "+c".into(), "+d".into(), " e".into()],
            ..Default::default()
        };
        let mut s = App::default();
        let mut r = Review::new("t", None);
        r.hunks.insert("a#1".into(), h);
        s.review = Some(r);
        // Upward: down on line 3, over 2, then 1, release.
        s.review_line_down("a#1", 3);
        s.review_line_drag_to(2);
        assert_eq!(s.review.as_ref().unwrap().selection, Some(Selection { hunk: "a#1".into(), from: 2, to: 3 }));
        s.review_line_drag_to(1);
        s.review_line_up();
        let r = s.review.as_ref().unwrap();
        assert_eq!(r.selection, Some(Selection { hunk: "a#1".into(), from: 1, to: 3 }));
        let a = &r.composer.as_ref().expect("composer open").anchor;
        assert_eq!((a.hunk_id.as_deref(), a.start_line, a.end_line), (Some("a#1"), Some(11), Some(13)));
        assert_eq!(lines_label(a).as_deref(), Some("lines 11–13"));
        assert!(r.drag.is_none());
        // A press and release on one line is a click: it picks without a composer.
        s.review_compose_cancel();
        s.review.as_mut().unwrap().selection = None;
        s.review_line_down("a#1", 4);
        s.review_line_drag_to(4);
        s.review_line_up();
        let r = s.review.as_ref().unwrap();
        assert_eq!(r.selection, Some(Selection { hunk: "a#1".into(), from: 4, to: 4 }));
        assert!(r.composer.is_none());
    }

    #[test]
    fn drafts_are_saved_through_set_state_and_sent_in_one_call() {
        let mut s = open();
        s.calls.borrow_mut().clear();
        s.review_compose(ReviewAnchor { group_id: Some("g1".into()), ..Default::default() });
        s.review.as_mut().unwrap().composer.as_mut().unwrap().field = TextEdit::new("why retry?");
        s.review_compose_submit();
        {
            let calls = s.calls.borrow();
            assert_eq!(calls[0].1["comment"]["anchor"], json!({ "groupId": "g1" }));
            assert_eq!(calls[0].1["comment"]["text"], "why retry?");
        }
        assert_eq!(s.review.as_ref().unwrap().drafts().len(), 1);
        s.review_send_comments();
        let calls = s.calls.borrow();
        assert_eq!(calls[1].0, "artifact.sendComments");
        assert_eq!(calls[1].1, json!({ "agentId": "b", "id": "b-3", "review": true }));
    }
}

#[cfg(test)]
#[path = "review/sticky_tests.rs"]
mod sticky_tests;

#[cfg(test)]
#[path = "review/callstack_tests.rs"]
mod callstack_tests;
#[cfg(test)]
#[path = "review/gallery_tests.rs"]
mod gallery_tests;
#[cfg(test)]
#[path = "review/large_tests.rs"]
mod large_tests;
#[cfg(test)]
#[path = "review/version_tests.rs"]
mod version_tests;
