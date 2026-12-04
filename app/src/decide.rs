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

use std::ops::Range;

use rune::{El, TextEdit, Tx, col, row, text};
use rune_kit::markdown::Highlight;
use rune_kit::{Badge, BadgeVariant, Button, ButtonVariant, Checkbox, ControlSize, Kit, RadioItem, TextArea};
use serde_json::json;

use crate::artifacts::Panel;
use crate::protocol::{ArtifactDecideResult, ArtifactDecisionsResult, DecisionAnswer, DecisionBlock};
use crate::state::App;
use crate::ui;

/// The key of the note (or text answer) field being edited.
pub const NOTE_KEY: &str = "decision-note";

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

/// One part of the shown document: text (drawn as markdown) or a block (drawn as a card).
#[derive(Clone, Debug, PartialEq)]
pub struct Segment {
    pub range: Range<usize>,
    /// Index into the version's blocks; None for text.
    pub block: Option<usize>,
}

/// The parts of a document of `len` shown bytes cut at `blocks` (in document order); blocks
/// past the shown part are left out, and so are text parts with nothing but blank lines.
pub fn segments(src: &str, len: usize, blocks: &[DecisionBlock]) -> Vec<Segment> {
    let mut out = Vec::new();
    let mut at = 0;
    let text = |out: &mut Vec<Segment>, r: Range<usize>| {
        if src.get(r.clone()).is_some_and(|t| !t.trim().is_empty()) {
            out.push(Segment { range: r, block: None });
        }
    };
    for (i, b) in blocks.iter().enumerate() {
        if b.start < at || b.end > len || b.start >= b.end || !src.is_char_boundary(b.start) || !src.is_char_boundary(b.end) {
            continue;
        }
        text(&mut out, at..b.start);
        out.push(Segment { range: b.start..b.end, block: Some(i) });
        at = b.end;
    }
    text(&mut out, at..len);
    out
}

/// The panel's segments, or none when its document has no blocks to cut at (it then draws as
/// one markdown, as before).
pub fn panel_segments(p: &Panel, shown_len: usize) -> Vec<Segment> {
    let (Some(g), Some(t)) = (&p.got, &p.text) else { return Vec::new() };
    if p.kind != "markdown" || p.show_source || g.version.decisions.is_empty() {
        return Vec::new();
    }
    let segs = segments(t, shown_len.min(t.len()), &g.version.decisions);
    if segs.iter().any(|s| s.block.is_some()) { segs } else { Vec::new() }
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
        }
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

// ---------------------------------------------------------------- actions

/// The artifact a panel shows with its blocks: captain, id, version shown, whether it is the latest.
fn decidable(p: &Panel) -> Option<(String, String, u32, bool)> {
    let g = p.got.as_ref()?;
    (p.kind == "markdown" && !g.version.decisions.is_empty())
        .then(|| (g.artifact.captain_id.clone(), g.artifact.id.clone(), g.version.version, g.version.version == g.artifact.version))
}

impl App {
    fn decisions_of(&mut self, captain_id: &str, id: &str) -> Option<&mut Decisions> {
        let p = self.artifacts.panel.as_mut()?;
        let g = p.got.as_ref()?;
        (g.artifact.captain_id == captain_id && g.artifact.id == id).then_some(&mut p.decisions)
    }

    /// The answers (`artifact.decisions`), once a version with blocks is in the panel.
    pub fn load_decisions(&mut self) {
        let Some((captain_id, id, ..)) = self.artifacts.panel.as_ref().and_then(decidable) else { return };
        self.call_public("artifact.decisions", json!({ "captainId": captain_id, "id": id }), move |s, _, reply| {
            let Some(d) = s.decisions_of(&captain_id, &id) else { return };
            match reply {
                Ok(v) => {
                    let r = serde_json::from_value::<ArtifactDecisionsResult>(v).unwrap_or_default();
                    d.answers = r.answers;
                    d.open = r.open;
                    d.total = r.blocks.len();
                    d.loaded = true;
                }
                Err(e) => d.error = (e.code != crate::client::codes::METHOD_NOT_FOUND).then_some(e.message),
            }
        });
    }

    /// `artifact.decision`: an answer changed (here or in another window): read them again.
    pub fn on_artifact_decision(&mut self, event: &crate::protocol::HelmEvent) {
        let (Some(captain), Some(id)) = (&event.captain_id, &event.artifact_id) else { return };
        if self.decisions_of(captain, id).is_some() {
            self.load_decisions();
        }
    }

    /// Save block `block_id`'s answer as a draft (`artifact.decide`): `picks` and `text`, or
    /// `clear` to take the draft back. The card shows it at once; a refusal reads them again.
    pub fn decide(&mut self, block_id: &str, picks: Vec<String>, text: Option<String>, clear: bool) {
        let Some(p) = self.artifacts.panel.as_mut() else { return };
        let Some((captain_id, id, version, true)) = decidable(p) else { return };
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
        let mut params = json!({ "captainId": captain_id, "id": id, "version": version, "blockId": block_id, "picks": picks });
        if let Some(t) = text {
            params["text"] = json!(t);
        }
        if clear {
            params["clear"] = json!(true);
        }
        let block = block_id.to_string();
        self.call_public("artifact.decide", params, move |s, _, reply| {
            let Some(d) = s.decisions_of(&captain_id, &id) else { return };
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
    pub fn on_decisions_sent(&mut self, captain_id: &str, id: &str, sent: Vec<DecisionAnswer>) {
        let Some(d) = self.decisions_of(captain_id, id) else { return };
        if sent.is_empty() {
            return;
        }
        for a in sent {
            d.upsert(a);
        }
        self.load_decisions();
    }
}

// ---------------------------------------------------------------- the card

fn small(k: &Kit, label: &str, key: String, f: impl Fn(&mut App) + 'static) -> El {
    Button::new(label.to_string()).variant(ButtonVariant::Ghost).control_size(ControlSize::Small).on_press(f).build(k).key(key)
}

fn state_badge(k: &Kit, st: CardState) -> El {
    let variant = match st {
        CardState::Open | CardState::Stale => BadgeVariant::Accent,
        CardState::Draft | CardState::Changed => BadgeVariant::Neutral,
        CardState::Sent | CardState::Settled => BadgeVariant::Subtle,
    };
    Badge::new(st.label()).variant(variant).build(k)
}

fn label_of(b: &DecisionBlock, key: &str) -> String {
    b.options.iter().find(|o| o.key == key).map_or_else(|| key.to_string(), |o| o.label.clone())
}

/// Block `b`'s card in the document.
pub fn card(s: &App, k: &Kit, p: &Panel, b: &DecisionBlock) -> El {
    let latest = p.got.as_ref().is_some_and(|g| g.version.version == g.artifact.version);
    let d = &p.decisions;
    let a = d.answer(&b.id);
    let st = card_state(b, a, latest);
    let settled = st == CardState::Settled;
    let can = latest && !settled && s.connected();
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
        .border(1.0, if matches!(st, CardState::Open | CardState::Stale) && latest { k.c.border_focus } else { k.c.std_border })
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
        let control = if b.kind == "multi" {
            let mut cb = Checkbox::new(on).label(o.label.clone()).disabled(!can).on_toggle(move |s: &mut App| s.decision_pick(&id, &ok));
            if !why.is_empty() {
                cb = cb.description(why);
            }
            cb.build(k)
        } else {
            let mut r = RadioItem::new(o.label.clone(), on).disabled(!can).on_select(move |s: &mut App| s.decision_pick(&id, &ok));
            if !why.is_empty() {
                r = r.description(why);
            }
            r.build(k)
        };
        let mut line = row().key(format!("decision-{}-o-{}", b.id, o.key)).w_full().gap(8.0).items_start().child(control.grow(1.0).shrink());
        if o.recommended {
            line = line.child(Badge::new("Recommended").variant(BadgeVariant::Subtle).build(k));
        }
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
        _ => None,
    };
    if !latest {
        said = Some("An older version: answer on the latest".into());
    }
    if let Some(t) = said {
        foot = foot.child(text(t).key(key("said")).font(k.ty.small).color(k.c.text_faint));
    }
    foot = foot.child(rune::el().grow(1.0));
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
    c.child(foot)
}

/// The document cut at its blocks: text parts as selectable markdown (keyed by
/// [`segment_key`]) with the highlights in their range, blocks as cards.
pub fn document(s: &App, k: &Kit, p: &Panel, src: &str, segs: &[Segment], all: &[(Vec<Range<usize>>, Highlight)]) -> Vec<El> {
    let blocks = p.got.as_ref().map(|g| g.version.decisions.as_slice()).unwrap_or_default();
    segs.iter()
        .enumerate()
        .filter_map(|(i, seg)| match seg.block {
            Some(b) => blocks.get(b).map(|b| card(s, k, p, b)),
            None => Some(
                crate::links::markdown(src[seg.range.clone()].to_string())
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
