//! Live decisions in a markdown artifact (docs/DESIGN.md "Artifacts", Decisions).
//!
//! helmd parses the version's `::decision{#id}` blocks at publish and keeps them, with their
//! byte ranges, on the version. The panel cuts the document at those ranges: the text between
//! them draws as markdown (selectable, commentable, searchable, each part keyed `s<n>` under
//! the document so a selection maps back to source bytes), each block as a card with its
//! question, its options (radio rows for `choose`, checkboxes for `multi`, a field for `text`),
//! the author's recommendation, the user's note and where the answer is: open, draft, sent,
//! changed, stale (the latest version no longer fits it) or settled (the author wrote the
//! answer down). A pick saves a draft at once (`artifact.decide`); drafts go with the comments'
//! Send, in one message. Older versions show their cards read-only.
//!
//! "Ask" on a card asks the author about the decision before answering it: a question like those on
//! a passage (`annotate.rs`), sent alone, with its answers and follow-ups drawn in the card.
//!
//! "Cancel plan" (here, in the panel's bar, and on the doc's needs-you item in Orchestrator) asks for
//! a confirmation and an optional reason, then `artifact.cancelDecisions`: the open cards read
//! "Plan cancelled" and take no answers until "Reopen plan" (`artifact.reopenDecisions`) or a new
//! version with open decisions.

use std::ops::Range;

use rune::{El, TextEdit, Tx, col, row, text};
use rune_kit::markdown::Highlight;
use rune_kit::{Badge, BadgeVariant, Button, ButtonVariant, ControlSize, Dialog, Kit, TextArea};
use serde_json::json;

use crate::artifacts::Panel;
use crate::protocol::{
    ArtifactCancelDecisionsResult, ArtifactComment, ArtifactDecideResult, ArtifactDecisionsResult, DecisionAnswer, DecisionBlock, DecisionsCancelled,
};
use crate::state::App;
use crate::ui;

/// The key of the note (or text answer) field being edited.
pub const NOTE_KEY: &str = "decision-note";
/// The key of the "Cancel plan" dialog's reason field.
pub const CANCEL_REASON_KEY: &str = "cancel-plan-reason";

/// The "Cancel plan" confirmation: which document, and the user's reason.
pub struct CancelPlan {
    pub agent_id: String,
    pub id: String,
    pub title: String,
    /// The version shown in the panel; None from the needs-you item (helmd takes the latest).
    pub version: Option<u32>,
    pub reason: TextEdit,
    pub sending: bool,
    pub error: Option<String>,
}

/// The artifact id of a doc's decisions needs-you item (`artifact:<id>`, helmd's).
pub fn decision_item_artifact(item_id: &str) -> Option<&str> {
    item_id.strip_prefix("artifact:").filter(|id| !id.is_empty())
}

/// The document's title in a decisions item's text ("Guest booking: 2 of 9 decisions open").
pub fn decision_item_title(text: &str) -> &str {
    match text.rsplit_once(": ") {
        Some((title, rest)) if rest.ends_with(" open") => title,
        _ => text,
    }
}

/// The panel's decisions: the user's answers and what they are doing with them.
#[derive(Clone, Default)]
pub struct Decisions {
    /// One per block id (`artifact.decisions`), `stale` against the latest version.
    pub answers: Vec<DecisionAnswer>,
    /// Ids of the latest version's open blocks.
    pub open: Vec<String>,
    /// How many blocks the latest version has.
    pub total: usize,
    pub loaded: bool,
    /// The note (or `text` answer) being written: the block id and its field.
    pub editing: Option<(String, TextEdit)>,
    pub error: Option<String>,
    /// The user cancelled the latest version's decisions.
    pub cancelled: Option<DecisionsCancelled>,
    /// "Reopen plan" in flight.
    pub reopening: bool,
    /// The decision list under "N of M decisions open" is showing.
    pub list_open: bool,
    /// The decision the list last jumped to: its card keeps the focus border until another
    /// jump or a pick.
    pub jumped: Option<String>,
}

impl Decisions {
    pub fn answer(&self, block_id: &str) -> Option<&DecisionAnswer> {
        self.answers.iter().find(|a| a.block_id == block_id)
    }
    /// Drafts that go with the next Send (a stale one waits to be confirmed).
    pub fn drafts(&self) -> usize {
        self.answers.iter().filter(|a| a.state == "draft" && !a.stale).count()
    }
    fn upsert(&mut self, a: DecisionAnswer) {
        match self.answers.iter_mut().find(|x| x.block_id == a.block_id) {
            Some(x) => *x = a,
            None => self.answers.push(a),
        }
    }
}

// ---------------------------------------------------------------- cutting the document

/// One part of the shown document: text (drawn as markdown), a block (drawn as a card) or a
/// question's long answer, open there (`annotate/answer.rs`).
#[derive(Clone, Debug, PartialEq)]
pub struct Segment {
    pub range: Range<usize>,
    /// Index into the version's blocks; None for text.
    pub block: Option<usize>,
    /// The question whose answer is open here, by comment id; its range is empty.
    pub answer: Option<String>,
}

impl Segment {
    pub fn text(range: Range<usize>) -> Self {
        Segment { range, block: None, answer: None }
    }
    pub fn answer(at: usize, id: &str) -> Self {
        Segment { range: at..at, block: None, answer: Some(id.to_string()) }
    }
    pub fn is_text(&self) -> bool {
        self.block.is_none() && self.answer.is_none()
    }
}

/// The parts of a document of `len` shown bytes cut at `blocks` (in document order); blocks
/// past the shown part are left out, and so are text parts with nothing but blank lines.
pub fn segments(src: &str, len: usize, blocks: &[DecisionBlock]) -> Vec<Segment> {
    let mut out = Vec::new();
    let mut at = 0;
    let text = |out: &mut Vec<Segment>, r: Range<usize>| {
        if src.get(r.clone()).is_some_and(|t| !t.trim().is_empty()) {
            out.push(Segment::text(r));
        }
    };
    for (i, b) in blocks.iter().enumerate() {
        if b.start < at || b.end > len || b.start >= b.end || !src.is_char_boundary(b.start) || !src.is_char_boundary(b.end) {
            continue;
        }
        text(&mut out, at..b.start);
        out.push(Segment { range: b.start..b.end, block: Some(i), answer: None });
        at = b.end;
    }
    text(&mut out, at..len);
    out
}

/// The panel's segments, or none when its document has no blocks to cut at and no answer open
/// in it (it then draws as one markdown).
pub fn panel_segments(p: &Panel) -> Vec<Segment> {
    let (Some(g), Some(t)) = (&p.got, &p.text) else { return Vec::new() };
    if p.kind != "markdown" || p.show_source {
        return Vec::new();
    }
    let segs = segments(t, t.len(), &g.version.decisions);
    let segs = if segs.iter().any(|s| s.block.is_some()) { segs } else { Vec::new() };
    crate::annotate::answer::placed(p, t, segs)
}

/// `src` with the blocks' bytes blanked (spaces, newlines kept), so find matches only what is
/// drawn as text and its offsets stay the source's.
pub fn masked(src: &str, segs: &[Segment]) -> String {
    let mut out = src.to_string();
    for s in segs.iter().filter(|s| s.block.is_some()) {
        let blank: String = src[s.range.clone()].chars().map(|c| if c == '\n' { '\n' } else { ' ' }).collect();
        // Every char becomes one byte: pad to keep the byte length.
        let pad = s.range.len() - blank.len();
        out.replace_range(s.range.clone(), &format!("{blank}{}", " ".repeat(pad)));
    }
    out
}

/// The highlights of the whole document that fall in `r`, clipped and moved to its own offsets.
pub fn shifted(all: &[(Vec<Range<usize>>, Highlight)], r: &Range<usize>) -> Vec<(Vec<Range<usize>>, Highlight)> {
    all.iter()
        .filter_map(|(ranges, h)| {
            let inside: Vec<Range<usize>> = ranges
                .iter()
                .filter(|x| x.start < r.end && x.end > r.start)
                .map(|x| x.start.max(r.start) - r.start..x.end.min(r.end) - r.start)
                .collect();
            (!inside.is_empty()).then(|| (inside, h.clone()))
        })
        .collect()
}

/// The segment key under the document (`s3`).
pub fn segment_key(i: usize) -> String {
    format!("s{i}")
}

/// A selection path under the document that starts in a text segment (`s3/b0/#0`): the
/// segment and the path under it.
pub fn split_segment(path: &str) -> Option<(usize, &str)> {
    let rest = path.strip_prefix('s')?;
    let (n, under) = rest.split_once('/')?;
    Some((n.parse().ok()?, under))
}

// ---------------------------------------------------------------- card state

/// Where a block's answer is, as its card says.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CardState {
    /// Nothing answered yet.
    Open,
    /// Answered, not sent.
    Draft,
    /// Sent, then changed: the change is a draft.
    Changed,
    Sent,
    /// Answered on an earlier version that no longer fits: confirm again.
    Stale,
    /// The author wrote the answer down.
    Settled,
    /// The user cancelled the plan before answering.
    Cancelled,
}

impl CardState {
    pub fn label(self) -> &'static str {
        match self {
            CardState::Open => "Open",
            CardState::Draft => "Draft",
            CardState::Changed => "Changed",
            CardState::Sent => "Sent",
            CardState::Stale => "Confirm again",
            CardState::Settled => "Settled",
            CardState::Cancelled => "Plan cancelled",
        }
    }
}

/// A card's state once the plan is cancelled: what was not sent or settled reads cancelled.
pub fn with_cancel(st: CardState, cancelled: bool) -> CardState {
    match st {
        CardState::Open | CardState::Draft | CardState::Changed | CardState::Stale if cancelled => CardState::Cancelled,
        _ => st,
    }
}

/// Whether `a` answers `b` as it is (a known type, picks that are its options).
pub fn fits(b: &DecisionBlock, a: &DecisionAnswer) -> bool {
    match b.kind.as_str() {
        "text" => a.picks.is_empty(),
        "choose" => a.picks.len() <= 1 && a.picks.iter().all(|k| b.options.iter().any(|o| &o.key == k)),
        _ => a.picks.iter().all(|k| b.options.iter().any(|o| &o.key == k)),
    }
}

/// The state of block `b`'s card with answer `a`; `latest` when the shown version is the latest
/// (helmd's `stale` is against the latest; an older version checks the answer itself).
pub fn card_state(b: &DecisionBlock, a: Option<&DecisionAnswer>, latest: bool) -> CardState {
    if !b.settled.is_empty() {
        return CardState::Settled;
    }
    let Some(a) = a else { return CardState::Open };
    if (latest && a.stale) || !fits(b, a) {
        return if latest { CardState::Stale } else { CardState::Open };
    }
    match (a.state.as_str(), a.previous.is_some()) {
        ("draft", true) => CardState::Changed,
        ("draft", false) => CardState::Draft,
        _ => CardState::Sent,
    }
}

/// The picks after pressing option `key`: `choose` takes it, `multi` toggles it. Picks that are
/// no longer options (a stale answer) fall away.
pub fn picked(b: &DecisionBlock, current: &[String], key: &str) -> Vec<String> {
    let known = |k: &String| b.options.iter().any(|o| &o.key == k);
    if b.kind == "choose" {
        return vec![key.to_string()];
    }
    let mut out: Vec<String> = current.iter().filter(|k| known(k)).cloned().collect();
    if let Some(i) = out.iter().position(|k| k == key) {
        out.remove(i);
    } else {
        out.push(key.to_string());
        // Document order, as the options are listed.
        out.sort_by_key(|k| b.options.iter().position(|o| &o.key == k));
    }
    out
}

/// "1 of 2 decisions open".
pub fn open_text(open: usize, total: usize) -> String {
    format!("{open} of {total} decision{} open", if total == 1 { "" } else { "s" })
}

/// Where block `b`'s question is in the document: what a question on the card quotes.
fn question_anchor(src: &str, b: &DecisionBlock) -> Option<crate::protocol::ArtifactCommentAnchor> {
    let block = src.get(b.start..b.end)?;
    let (at, len) = match block.find(&b.question) {
        Some(at) if !b.question.is_empty() => (at, b.question.len()),
        _ => (0, block.lines().next()?.len()),
    };
    let start = b.start + at;
    Some(crate::annotate::anchor_at(src, start..start + len, &ui::plain(&b.question)))
}

/// Whether `c` was made on a decision of the version shown and draws in that card: drafts, and
/// questions with their answers. The rest are in the margin or under "Earlier", like any comment.
pub fn in_card(p: &Panel, c: &ArtifactComment) -> bool {
    let (Some(id), Some(g)) = (&c.decision, &p.got) else { return false };
    c.version == g.version.version && (c.sent_at.is_none() || c.is_question()) && g.version.decisions.iter().any(|b| &b.id == id)
}

// ---------------------------------------------------------------- actions

/// The artifact a panel shows with its blocks: agent, id, version shown, whether it is the latest.
fn decidable(p: &Panel) -> Option<(String, String, u32, bool)> {
    let g = p.got.as_ref()?;
    (p.kind == "markdown" && !g.version.decisions.is_empty())
        .then(|| (g.artifact.agent_id.clone(), g.artifact.id.clone(), g.version.version, g.version.version == g.artifact.version))
}

impl App {
    fn decisions_of(&mut self, agent_id: &str, id: &str) -> Option<&mut Decisions> {
        let p = self.artifacts.panel.as_mut()?;
        let g = p.got.as_ref()?;
        (g.artifact.agent_id == agent_id && g.artifact.id == id).then_some(&mut p.decisions)
    }

    /// The answers (`artifact.decisions`), once a version with blocks is in the panel.
    pub fn load_decisions(&mut self) {
        let Some((agent_id, id, ..)) = self.artifacts.panel.as_ref().and_then(decidable) else { return };
        self.call_public("artifact.decisions", json!({ "agentId": agent_id, "id": id }), move |s, _, reply| {
            let Some(d) = s.decisions_of(&agent_id, &id) else { return };
            match reply {
                Ok(v) => {
                    let r = serde_json::from_value::<ArtifactDecisionsResult>(v).unwrap_or_default();
                    d.answers = r.answers;
                    d.open = r.open;
                    d.total = r.blocks.len();
                    d.cancelled = r.cancelled;
                    if d.cancelled.is_some() {
                        d.editing = None;
                    }
                    d.loaded = true;
                }
                Err(e) => d.error = (e.code != crate::client::codes::METHOD_NOT_FOUND).then_some(e.message),
            }
        });
    }

    /// `artifact.decision`: an answer changed (here or in another window): read them again.
    pub fn on_artifact_decision(&mut self, event: &crate::protocol::HelmEvent) {
        let (Some(agent), Some(id)) = (&event.agent_id, &event.artifact_id) else { return };
        if self.decisions_of(agent, id).is_some() {
            self.load_decisions();
        }
    }

    /// Save block `block_id`'s answer as a draft (`artifact.decide`): `picks` and `text`, or
    /// `clear` to take the draft back. The card shows it at once; a refusal reads them again.
    pub fn decide(&mut self, block_id: &str, picks: Vec<String>, text: Option<String>, clear: bool) {
        let Some(p) = self.artifacts.panel.as_mut() else { return };
        let Some((agent_id, id, version, true)) = decidable(p) else { return };
        let now = crate::activity::format_iso_ms(crate::activity::now_ms());
        if !clear {
            let old = p.decisions.answer(block_id).cloned();
            let previous = match &old {
                Some(o) if o.state == "sent" => Some(crate::protocol::DecisionPrevious { picks: o.picks.clone(), text: o.text.clone() }),
                Some(o) => o.previous.clone(),
                None => None,
            };
            p.decisions.upsert(DecisionAnswer {
                block_id: block_id.to_string(),
                version,
                picks: picks.clone(),
                text: text.clone(),
                state: "draft".into(),
                answered_at: now,
                previous,
                ..Default::default()
            });
        }
        p.decisions.error = None;
        let mut params = json!({ "agentId": agent_id, "id": id, "version": version, "blockId": block_id, "picks": picks });
        if let Some(t) = text {
            params["text"] = json!(t);
        }
        if clear {
            params["clear"] = json!(true);
        }
        let block = block_id.to_string();
        self.cue(crate::sound::Cue::Answered);
        self.call_public("artifact.decide", params, move |s, _, reply| {
            let Some(d) = s.decisions_of(&agent_id, &id) else { return };
            match reply {
                Ok(v) => match serde_json::from_value::<ArtifactDecideResult>(v).unwrap_or_default().answer {
                    Some(a) => d.upsert(a),
                    None => d.answers.retain(|a| a.block_id != block),
                },
                Err(e) => d.error = Some(e.message),
            }
            // The open count is helmd's: read it again either way.
            s.load_decisions();
        });
    }

    /// An option row pressed.
    pub fn decision_pick(&mut self, block_id: &str, key: &str) {
        let Some(p) = self.artifacts.panel.as_ref() else { return };
        let Some(b) = p.got.as_ref().and_then(|g| g.version.decisions.iter().find(|b| b.id == block_id)) else { return };
        let a = p.decisions.answer(block_id);
        let current = a.map(|a| a.picks.clone()).unwrap_or_default();
        let picks = picked(b, &current, key);
        if b.kind == "choose" && current == picks && !a.is_some_and(|a| a.stale) {
            return;
        }
        let text = a.and_then(|a| a.text.clone());
        self.decide(block_id, picks, text, false);
    }

    /// "Add note" / "Answer": open the block's field, prefilled.
    pub fn decision_note_start(&mut self, block_id: &str) {
        let Some(p) = self.artifacts.panel.as_mut() else { return };
        let block = p.got.as_ref().and_then(|g| g.version.decisions.iter().find(|b| b.id == block_id));
        let start = p.decisions.answer(block_id).and_then(|a| a.text.clone()).or_else(|| block.and_then(|b| b.default.clone()));
        let mut field = TextEdit::new(start.unwrap_or_default());
        field.focused = true;
        p.decisions.editing = Some((block_id.to_string(), field));
    }

    /// "Ask": a question to the author about block `block_id`, in its card. It is a comment of
    /// kind `question` like any other (`annotate.rs`), sent alone; picks and notes stay as they are.
    pub fn decision_ask_start(&mut self, block_id: &str) {
        let Some(p) = self.artifacts.panel.as_mut() else { return };
        let (Some(g), Some(src)) = (&p.got, &p.text) else { return };
        let Some(b) = g.version.decisions.iter().find(|b| b.id == block_id) else { return };
        if p.notes.composer.as_ref().is_some_and(|c| !c.field.text.trim().is_empty()) {
            p.notes.error = Some("Finish or cancel the comment you are writing first.".into());
            return;
        }
        let mut field = TextEdit::default();
        field.focused = true;
        p.notes.composer = Some(crate::annotate::Composer {
            version: g.version.version,
            anchor: question_anchor(src, b),
            field,
            ask: Some(true),
            decision: Some(b.id.clone()),
            ..Default::default()
        });
        p.notes.error = None;
        p.notes.sent_note = None;
        if let Some((_, note)) = p.decisions.editing.as_mut() {
            note.focused = false;
        }
    }

    pub fn decision_note_cancel(&mut self) {
        if let Some(p) = self.artifacts.panel.as_mut() {
            p.decisions.editing = None;
        }
    }

    /// Save the field: the note (or the `text` answer) with the block's picks.
    pub fn decision_note_save(&mut self) {
        let Some(p) = self.artifacts.panel.as_mut() else { return };
        let Some((block_id, field)) = p.decisions.editing.take() else { return };
        let t = field.text.trim().to_string();
        let picks = p.decisions.answer(&block_id).filter(|a| !a.stale).map(|a| a.picks.clone()).unwrap_or_default();
        let is_text = p.got.as_ref().and_then(|g| g.version.decisions.iter().find(|b| b.id == block_id)).is_some_and(|b| b.kind == "text");
        if t.is_empty() && (is_text || picks.is_empty()) {
            return;
        }
        self.decide(&block_id, if is_text { Vec::new() } else { picks }, (!t.is_empty()).then_some(t), false);
    }

    /// helmd sent drafts with the comments: they show as sent.
    pub fn on_decisions_sent(&mut self, agent_id: &str, id: &str, sent: Vec<DecisionAnswer>) {
        let Some(d) = self.decisions_of(agent_id, id) else { return };
        if sent.is_empty() {
            return;
        }
        for a in sent {
            d.upsert(a);
        }
        self.load_decisions();
    }
}

impl App {
    /// "Cancel plan" pressed: ask first (`cancel_sheet`).
    pub fn cancel_plan_start(&mut self, agent_id: &str, id: &str, title: &str, version: Option<u32>) {
        let mut reason = TextEdit::new("");
        reason.focused = true;
        self.cancel_plan = Some(CancelPlan {
            agent_id: agent_id.to_string(),
            id: id.to_string(),
            title: title.to_string(),
            version,
            reason,
            sending: false,
            error: None,
        });
    }

    /// The panel's "Cancel plan": the document shown, at its version.
    pub fn cancel_plan_from_panel(&mut self) {
        let Some(p) = self.artifacts.panel.as_ref() else { return };
        let Some((agent_id, id, version, true)) = decidable(p) else { return };
        // The title the panel shows: the version's, else the artifact's.
        let title =
            p.got.as_ref().map(|g| if g.version.title.is_empty() { g.artifact.title.clone() } else { g.version.title.clone() }).unwrap_or_default();
        self.cancel_plan_start(&agent_id, &id, &title, Some(version));
    }

    pub fn cancel_plan_close(&mut self) {
        if self.cancel_plan.as_ref().is_some_and(|c| !c.sending) {
            self.cancel_plan = None;
        }
    }

    /// Confirmed: `artifact.cancelDecisions` with the reason. The panel's cards follow the
    /// `artifact.plan` event (or this reply).
    pub fn cancel_plan_confirm(&mut self) {
        let Some(c) = self.cancel_plan.as_mut().filter(|c| !c.sending) else { return };
        c.sending = true;
        c.error = None;
        let (agent_id, id) = (c.agent_id.clone(), c.id.clone());
        let mut params = json!({ "agentId": agent_id, "id": id });
        if let Some(v) = c.version {
            params["version"] = json!(v);
        }
        let reason = c.reason.text.trim();
        if !reason.is_empty() {
            params["reason"] = json!(reason);
        }
        self.call_public("artifact.cancelDecisions", params, move |s, _, reply| match reply {
            Ok(v) => {
                s.cancel_plan = None;
                let r = serde_json::from_value::<ArtifactCancelDecisionsResult>(v).unwrap_or_default();
                if let Some(d) = s.decisions_of(&agent_id, &id) {
                    d.cancelled = Some(r.cancelled);
                    d.editing = None;
                    d.answers.retain(|a| !(a.state == "draft" && a.previous.is_none()));
                    d.open.clear();
                }
                s.load_decisions();
            }
            Err(e) => {
                if let Some(c) = s.cancel_plan.as_mut() {
                    c.sending = false;
                    c.error = Some(e.message);
                }
            }
        });
    }

    /// "Reopen plan": undo the cancel (`artifact.reopenDecisions`).
    pub fn reopen_plan(&mut self) {
        let Some(p) = self.artifacts.panel.as_mut() else { return };
        let Some((agent_id, id, _, true)) = decidable(p) else { return };
        if p.decisions.reopening {
            return;
        }
        p.decisions.reopening = true;
        p.decisions.error = None;
        self.call_public("artifact.reopenDecisions", json!({ "agentId": agent_id, "id": id }), move |s, _, reply| {
            let Some(d) = s.decisions_of(&agent_id, &id) else { return };
            d.reopening = false;
            match reply {
                Ok(_) => d.cancelled = None,
                Err(e) => d.error = Some(e.message),
            }
            s.load_decisions();
        });
    }
}

/// The panel bar's plan part: "N of M open" and "Cancel plan", or "Plan cancelled" and "Reopen
/// plan" (latest version only; an older one shows the count alone).
pub fn plan_controls(s: &App, k: &Kit, p: &Panel) -> Vec<El> {
    let d = &p.decisions;
    let latest = decidable(p).is_some_and(|(.., latest)| latest);
    let small = |label: &str| Button::new(label).variant(ButtonVariant::GhostMuted).control_size(ControlSize::Small);
    if let Some(c) = d.cancelled.as_ref().filter(|_| latest) {
        let mut label = text("Plan cancelled").key("plan-cancelled").font(k.ty.small).color(k.c.text_faint);
        if let Some(r) = c.reason.as_deref().filter(|r| !r.trim().is_empty()) {
            label = label.help(format!("Your reason: {}", ui::plain(r)));
        }
        let reopen = small(if d.reopening { "Reopening…" } else { "Reopen plan" })
            .disabled(d.reopening || !s.connected())
            .help("Open the decisions again; the captain is told")
            .on_press(|s: &mut App| s.reopen_plan())
            .build(k)
            .key("plan-reopen");
        return vec![label, reopen];
    }
    let count = text(open_text(d.open.len(), d.total))
        .key("decision-count")
        .role("button")
        .label("Show all decisions")
        .help("Show all the decisions; press one to jump to it")
        .focusable(true)
        .cursor(rune::Cursor::Pointer)
        .font(k.ty.small)
        .color(if d.list_open { k.c.text_base } else { k.c.text_muted })
        .hover_fill(k.c.hover)
        .radius(4.0)
        .on_press(|s: &mut App| s.decision_list_toggle());
    let mut out = vec![count];
    if latest && !d.open.is_empty() {
        out.push(
            small("Cancel plan")
                .disabled(!s.connected())
                .help("Drop the open decisions and tell the captain not to act on them")
                .on_press(|s: &mut App| s.cancel_plan_from_panel())
                .build(k)
                .key("plan-cancel"),
        );
    }
    out
}

pub const LIST_SCRIM_KEY: &str = "decision-list-scrim";
pub const LIST_KEY: &str = "decision-list";
/// The key of a decision list row.
pub fn list_row_key(id: &str) -> String {
    format!("decision-list-{id}")
}

/// The nearest heading above byte `at` of `src`.
fn heading_before(src: &str, at: usize) -> Option<String> {
    let head = src.get(..at)?;
    head.lines().rev().find(|l| l.starts_with('#')).map(|l| ui::plain(l).trim().to_string()).filter(|h| !h.is_empty())
}

/// What a list row says about block `b`: Open, Optional, the picked options' labels, or the state.
fn list_state(p: &Panel, b: &DecisionBlock) -> String {
    let latest = p.got.as_ref().is_some_and(|g| g.version.version == g.artifact.version);
    let d = &p.decisions;
    let a = d.answer(&b.id);
    let st = with_cancel(card_state(b, a, latest), latest && d.cancelled.is_some());
    let picks: Vec<String> = match st {
        CardState::Settled => b.settled.clone(),
        CardState::Draft | CardState::Changed | CardState::Sent => a.map(|a| a.picks.clone()).unwrap_or_default(),
        _ => Vec::new(),
    };
    if !picks.is_empty() {
        return if b.kind == "text" { picks.join(", ") } else { picks.iter().map(|k| label_of(b, k)).collect::<Vec<_>>().join(", ") };
    }
    match st {
        CardState::Draft | CardState::Changed | CardState::Sent => "Answered".into(),
        CardState::Open if b.optional => "Optional".into(),
        s => s.label().into(),
    }
}

/// The popover under "N of M decisions open": one row per decision block, in order, each with
/// its question, section and state. A press outside closes it; a row jumps to its card.
pub fn list_popover(s: &App, k: &Kit, cx: &rune::Cx<App>, layer: &mut Vec<El>) {
    let Some(p) = s.artifacts.panel.as_ref().filter(|p| p.decisions.list_open) else { return };
    let Some(g) = &p.got else { return };
    if cx.window_layout("decision-count").is_none() {
        return;
    }
    layer.push(rune::el().key(LIST_SCRIM_KEY).absolute(0.0, 0.0).w_full().h_full().on_press(|s: &mut App| s.decision_list_close()).a11y_hidden());
    let src = p.text.as_deref().unwrap_or_default();
    let mut rows = col().key("decision-list-rows").w_full().gap(2.0);
    for b in &g.version.decisions {
        let id = b.id.clone();
        let q = crate::view::one_line(&ui::plain(&b.question), 140);
        let mut words = col().grow(1.0).shrink().gap(2.0).a11y_hidden();
        words = words.child(text(q.clone()).font(k.ty.small_medium).color(k.c.text_base).wrap().w_full().max_lines(2));
        if let Some(h) = heading_before(src, b.start) {
            words = words.child(text(h).font(k.ty.small).color(k.c.text_faint).truncate());
        }
        let state = list_state(p, b);
        rows = rows.child(
            row()
                .key(list_row_key(&b.id))
                .role("button")
                .label(format!("{q}: {state}"))
                .focusable(true)
                .cursor(rune::Cursor::Pointer)
                .hover_fill(k.c.hover)
                .radius(6.0)
                .w_full()
                .gap(10.0)
                .px(8.0)
                .py(6.0)
                .items_start()
                .child(words)
                .child(text(crate::view::one_line(&state, 28)).font(k.ty.small).color(k.c.text_muted).a11y_hidden())
                .on_press(move |s: &mut App, tx: &mut Tx| s.decision_jump(&id, tx)),
        );
    }
    let card = col()
        .key(LIST_KEY)
        .role("group")
        .label("Decisions")
        .w(380.0)
        .gap(4.0)
        .padding(6.0)
        .on_key(|s: &mut App, ev, _| {
            let esc = ev.key == rune::Key::Escape;
            if esc {
                s.decision_list_close();
            }
            esc
        })
        .child(rows)
        .anchored("decision-count", rune::Side::Bottom, rune::Align::Start, 6.0);
    layer.push(k.elevate(card.radius(10.0).fill(k.c.surface_raised).border(1.0, k.alpha(k.c.std_border, 0.5)), &k.elevation.md));
}

impl App {
    pub fn decision_list_toggle(&mut self) {
        if let Some(p) = self.artifacts.panel.as_mut() {
            p.decisions.list_open = !p.decisions.list_open;
        }
    }
    pub fn decision_list_close(&mut self) {
        if let Some(p) = self.artifacts.panel.as_mut() {
            p.decisions.list_open = false;
        }
    }
    /// A list row pressed: the list closes and the decision's card is scrolled to and marked.
    pub fn decision_jump(&mut self, id: &str, tx: &mut Tx) {
        let Some(p) = self.artifacts.panel.as_mut() else { return };
        p.decisions.list_open = false;
        p.decisions.jumped = Some(id.to_string());
        tx.scroll_into_view(format!("decision-{id}"));
    }
}

/// The "Cancel plan" confirmation: what happens, an optional reason, Keep / Cancel plan.
pub fn cancel_sheet(s: &App, k: &Kit, layer: &mut Vec<El>) {
    let Some(c) = &s.cancel_plan else { return };
    let mut body = col().key("cancel-plan").gap(10.0).w_full().px(16.0).pb(16.0).shrink();
    body = body.child(ui::para(
        text(
            "Its open decisions are cancelled and their unsent picks discarded. The agent that published it is told once not to act on them. \
             You can reopen the plan from the document.",
        )
        .font(k.ty.small)
        .color(k.c.text_muted),
    ));
    let area = TextArea::new(&c.reason)
        .label("Reason (optional)")
        .placeholder("Why, for the captain (⌘↩ to cancel the plan)")
        .width(None)
        .auto_grow(2, 6)
        .on_edit(|s: &mut App| &mut s.cancel_plan.as_mut().expect("cancel dialog open").reason)
        .on_submit(|s: &mut App, _: &mut Tx| s.cancel_plan_confirm())
        .on_key(|s: &mut App, ev, _| {
            if ev.key == rune::Key::Escape {
                s.cancel_plan_close();
                return true;
            }
            false
        })
        .build(k)
        .key(CANCEL_REASON_KEY);
    body = body.child(area);
    if let Some(e) = &c.error {
        body = body.child(ui::para(text(e.clone()).key("cancel-plan-error").font(k.ty.small).color(k.c.danger.icon)));
    }
    let actions = row()
        .w_full()
        .gap(8.0)
        .center_y()
        .child(rune::el().grow(1.0))
        .child(
            Button::new("Keep plan")
                .variant(ButtonVariant::GhostMuted)
                .control_size(ControlSize::Small)
                .disabled(c.sending)
                .on_press(|s: &mut App| s.cancel_plan_close())
                .build(k)
                .key("cancel-plan-keep"),
        )
        .child(
            Button::new(if c.sending { "Cancelling…" } else { "Cancel plan" })
                .variant(ButtonVariant::Danger)
                .control_size(ControlSize::Small)
                .shortcut("cmd+enter")
                .disabled(c.sending || !s.connected())
                .on_press(|s: &mut App| s.cancel_plan_confirm())
                .build(k)
                .key("cancel-plan-confirm"),
        );
    body = body.child(actions);
    let title = if c.title.is_empty() { "Cancel this plan?".to_string() } else { format!("Cancel the plan in “{}”?", c.title) };
    Dialog::new("cancel-plan-sheet", crate::view::one_line(&title, 60))
        .open(true)
        .fit()
        .width(480.0)
        .child(body)
        .on_close(|s: &mut App| s.cancel_plan_close())
        .build(k, layer);
}

// ---------------------------------------------------------------- the card

fn small(k: &Kit, label: &str, key: String, f: impl Fn(&mut App) + 'static) -> El {
    Button::new(label.to_string()).variant(ButtonVariant::Ghost).control_size(ControlSize::Small).on_press(f).build(k).key(key)
}

fn state_badge(k: &Kit, st: CardState) -> El {
    let variant = match st {
        CardState::Open | CardState::Stale => BadgeVariant::Accent,
        CardState::Draft | CardState::Changed => BadgeVariant::Neutral,
        CardState::Sent | CardState::Settled | CardState::Cancelled => BadgeVariant::Subtle,
    };
    Badge::new(st.label()).variant(variant).build(k)
}

fn label_of(b: &DecisionBlock, key: &str) -> String {
    b.options.iter().find(|o| o.key == key).map_or_else(|| key.to_string(), |o| o.label.clone())
}

/// One option row: the radio (or checkbox) mark, then a column with the label, the
/// "Recommended" badge on its own line under a long label, and the description. Built here, not
/// with the kit's `RadioItem`/`Checkbox`, whose label does not wrap: a long label ran past the
/// card and under the badge. Label and description wrap at the card's inner width.
fn option_row(k: &Kit, b: &DecisionBlock, o: &crate::protocol::DecisionOption, on: bool, can: bool, why: String, press: (String, String)) -> El {
    let multi = b.kind == "multi";
    let c = &k.c;
    let mut mark = rune::el()
        .key("mark")
        .size(16.0, 16.0)
        .radius(if multi { 4.0 } else { 8.0 })
        .border(1.0, if on { c.bg_accent } else { c.border_strong })
        .fill(if on { c.bg_accent } else { c.bg_base })
        .a11y_hidden();
    if on {
        mark = mark.child(rune::el().key("dot").absolute(5.0, 5.0).size(6.0, 6.0).radius(if multi { 1.0 } else { 3.0 }).fill(c.knob_on));
    }
    let mut words = col()
        .key("text")
        .grow(1.0)
        .shrink()
        .gap(4.0)
        .a11y_hidden()
        .child(text(o.label.clone()).key("label").font(k.ty.ui).color(if can { c.text_base } else { c.text_muted }).wrap().w_full());
    if o.recommended {
        words = words.child(row().child(Badge::new("Recommended").variant(BadgeVariant::Subtle).build(k)));
    }
    if !why.is_empty() {
        words = words.child(text(why).key("description").font(k.ty.small).color(c.text_muted).wrap().w_full());
    }
    let mut line = row()
        .key(format!("decision-{}-o-{}", b.id, o.key))
        .role(if multi { "checkbox" } else { "radio" })
        .label(o.label.clone())
        .checked(on)
        .w_full()
        .gap(8.0)
        .items_start()
        .child(rune::el().size(16.0, 20.0).child(mark.absolute(0.0, 2.0)))
        .child(words);
    if can {
        let (id, ok) = press;
        line = line.focusable(true).cursor(rune::Cursor::Pointer).on_press(move |s: &mut App| s.decision_pick(&id, &ok));
    }
    line
}

/// Block `b`'s card in the document.
pub fn card(s: &App, k: &Kit, p: &Panel, b: &DecisionBlock) -> El {
    let latest = p.got.as_ref().is_some_and(|g| g.version.version == g.artifact.version);
    let d = &p.decisions;
    let a = d.answer(&b.id);
    let cancelled = latest && d.cancelled.is_some();
    let st = with_cancel(card_state(b, a, latest), cancelled);
    let settled = st == CardState::Settled;
    let can = latest && !settled && !cancelled && s.connected();
    // What the card shows as chosen: the author's settled keys, else the answer when it fits.
    let chosen: Vec<String> = if settled { b.settled.clone() } else { a.filter(|a| fits(b, a)).map(|a| a.picks.clone()).unwrap_or_default() };
    let key = |what: &str| format!("decision-{}-{what}", b.id);

    let head = row()
        .w_full()
        .gap(6.0)
        .center_y()
        .child(text("Decision").font(k.ty.small_medium).color(k.c.text_faint))
        .child(rune::el().grow(1.0))
        .child(if b.optional { text("optional").font(k.ty.small).color(k.c.text_faint) } else { rune::el() })
        .child(state_badge(k, st).key(key("state")));
    let mut c = col()
        .key(format!("decision-{}", b.id))
        .w_full()
        .gap(8.0)
        .px(12.0)
        .py(10.0)
        .radius(8.0)
        // Outlined, not filled: an unchecked checkbox's weak border vanishes on a weak fill.
        .border(
            1.0,
            if (matches!(st, CardState::Open | CardState::Stale) && latest) || d.jumped.as_deref() == Some(b.id.as_str()) {
                k.c.border_focus
            } else {
                k.c.std_border
            },
        )
        .child(head)
        .child(crate::links::markdown(b.question.clone()).build(k).key(key("question")));

    if st == CardState::Stale
        && let Some(a) = a
    {
        let was = if a.picks.is_empty() { a.text.clone().unwrap_or_default() } else { a.picks.join(", ") };
        c = c.child(ui::para(
            text(format!("The options changed since you answered ({was}). Pick again.")).key(key("stale")).font(k.ty.small).color(k.c.warning.icon),
        ));
    }

    let mut options = col().key(key("options")).w_full().gap(8.0);
    for o in &b.options {
        let on = chosen.iter().any(|x| x == &o.key);
        let (id, ok) = (b.id.clone(), o.key.clone());
        let why = o.why.as_deref().map(ui::plain).unwrap_or_default();
        let press = (id, ok);
        let line = option_row(k, b, o, on, can, why, press);
        options = options.child(line);
    }
    if !b.options.is_empty() {
        c = c.child(options);
    }

    // The text answer, or the note, and the field that edits it.
    let editing = d.editing.as_ref().filter(|(id, _)| id == &b.id).map(|(_, f)| f);
    let shown_text = if settled && b.kind == "text" { b.settled.first().cloned() } else { a.filter(|a| fits(b, a)).and_then(|a| a.text.clone()) };
    if let Some(field) = editing {
        let is_text = b.kind == "text";
        let area = TextArea::new(field)
            .label(if is_text { "Answer" } else { "Note" })
            .placeholder(if is_text { "Your answer (⌘↩ to save)" } else { "A note for the author (⌘↩ to save)" })
            .width(None)
            .auto_grow(2, 8)
            .on_edit(|s: &mut App| &mut s.artifacts.panel.as_mut().expect("panel open").decisions.editing.as_mut().expect("note open").1)
            .on_submit(|s: &mut App, _: &mut Tx| s.decision_note_save())
            .on_key(|s: &mut App, ev, _| {
                if ev.key == rune::Key::Escape {
                    s.decision_note_cancel();
                    return true;
                }
                false
            })
            .build(k)
            .key(NOTE_KEY);
        c = c.child(area).child(
            row().w_full().gap(6.0).child(rune::el().grow(1.0)).child(small(k, "Cancel", key("note-cancel"), |s| s.decision_note_cancel())).child(
                Button::new("Save")
                    .variant(ButtonVariant::Submit)
                    .control_size(ControlSize::Small)
                    .shortcut("cmd+enter")
                    .on_press(|s: &mut App| s.decision_note_save())
                    .build(k)
                    .key(key("note-save")),
            ),
        );
    } else if let Some(t) = shown_text.filter(|t| !t.is_empty()) {
        let what = if b.kind == "text" { t } else { format!("Note: {t}") };
        c = c.child(ui::para(text(what).key(key("note")).font(k.ty.small).color(k.c.text_muted)));
    } else if b.kind == "text"
        && let Some(def) = &b.default
    {
        c = c.child(ui::para(text(format!("Suggested: {def}")).key(key("default")).font(k.ty.small).color(k.c.text_faint)));
    }

    let mut foot = row().w_full().gap(4.0).center_y().flex_wrap();
    let mut said = match st {
        CardState::Sent => a.and_then(|a| a.sent_at.as_deref()).map(|t| format!("Sent {}", crate::recent::short_day(t))),
        CardState::Changed => a.and_then(|a| a.previous.as_ref()).map(|p| {
            let was = if p.picks.is_empty() {
                p.text.clone().unwrap_or_default()
            } else {
                p.picks.iter().map(|x| label_of(b, x)).collect::<Vec<_>>().join(", ")
            };
            format!("Was: {was}")
        }),
        CardState::Settled => Some("Decided in the document".into()),
        CardState::Cancelled => d.cancelled.as_ref().map(|c| match c.reason.as_deref().filter(|r| !r.trim().is_empty()) {
            Some(r) => format!("You cancelled the plan: {}", ui::plain(r)),
            None => "You cancelled the plan".into(),
        }),
        _ => None,
    };
    if !latest {
        said = Some("An older version: answer on the latest".into());
    }
    if let Some(t) = said {
        foot = foot.child(text(t).key(key("said")).font(k.ty.small).color(k.c.text_faint).wrap().shrink().min_w(0.0));
    }
    foot = foot.child(rune::el().grow(1.0));
    let asking = p.notes.composer.as_ref().filter(|c| c.editing.is_none() && c.decision.as_deref() == Some(b.id.as_str()));
    if asking.is_none() {
        let id = b.id.clone();
        foot = foot.child(
            Button::new("Ask")
                .variant(ButtonVariant::Ghost)
                .control_size(ControlSize::Small)
                .disabled(!s.connected())
                .help("Ask the author; your picks stay as they are")
                .on_press(move |s: &mut App, tx: &mut Tx| {
                    s.decision_ask_start(&id);
                    // The field opens under the card's last line, maybe below the fold.
                    if s.artifacts.panel.as_ref().and_then(|p| p.notes.composer.as_ref()).is_some() {
                        tx.scroll_into_view("comment-add");
                    }
                })
                .build(k)
                .key(key("ask")),
        );
    }
    if can && editing.is_none() {
        let id = b.id.clone();
        let label = match (b.kind == "text", a.and_then(|a| a.text.as_deref()).is_some_and(|t| !t.is_empty())) {
            (true, false) => "Answer",
            (true, true) => "Edit answer",
            (false, false) => "Add note",
            (false, true) => "Edit note",
        };
        foot = foot.child(small(k, label, key("note-edit"), move |s| s.decision_note_start(&id)));
        if matches!(st, CardState::Draft | CardState::Changed) {
            let id = b.id.clone();
            let undo = if st == CardState::Changed { "Undo change" } else { "Clear" };
            foot = foot.child(small(k, undo, key("clear"), move |s| s.decide(&id, Vec::new(), None, true)));
        }
    }
    c = c.child(foot);
    let (shown, src) = (p.got.as_ref().map_or(0, |g| g.version.version), p.text.as_deref().unwrap_or_default());
    for cm in p.notes.comments.iter().filter(|c| c.decision.as_deref() == Some(b.id.as_str()) && in_card(p, c)) {
        c = c.child(crate::annotate::card(s, k, &p.notes, cm, shown, src));
    }
    if let Some(composer) = asking {
        c = c.child(crate::annotate::composer_fields(k, composer));
    }
    c
}

/// The document cut at its blocks and open answers: text parts as selectable markdown (keyed by
/// [`segment_key`]) with the highlights in their range, blocks as cards.
pub fn document(s: &App, k: &Kit, p: &Panel, src: &str, segs: &[Segment], all: &[(Vec<Range<usize>>, Highlight)]) -> Vec<El> {
    let blocks = p.got.as_ref().map(|g| g.version.decisions.as_slice()).unwrap_or_default();
    segs.iter()
        .enumerate()
        .filter_map(|(i, seg)| match (seg.block, &seg.answer) {
            (Some(b), _) => blocks.get(b).map(|b| card(s, k, p, b)),
            (_, Some(id)) => crate::annotate::answer::in_document(s, k, p, id),
            _ => Some(
                crate::diagram_zoom::zoomable(crate::doc_links::markdown(src[seg.range.clone()].to_string(), p, k), s, k, &format!("s{i}-"))
                    .selectable(true)
                    .highlights(shifted(all, &seg.range))
                    .build(k)
                    .key(segment_key(i)),
            ),
        })
        .collect()
}

#[cfg(test)]
mod tests;
