//! A video's transcript beside (or under) the player (docs/DESIGN.md "Artifacts", Video).
//!
//! The version's `transcript` (helmd keeps it from the manifest or a WebVTT/SRT file) is listed
//! by scene, each line with its time. A press on a line seeks the player to it; while it plays the
//! line on screen is highlighted and kept in view (unless the user scrolled the list in the last
//! few seconds). The list and the comments share one pane, switched by "Transcript · Comments".
//!
//! - **Comment:** select words (or press a line's Comment for all of it); the composer opens
//!   under the line, as a frame comment's does, and its draft joins the same batch. The mark is
//!   a range (the lines' times) with `transcript { segment, last?, quote }`.
//! - **Edit:** a line's Edit makes its text editable; "Queue edit" saves a draft whose
//!   `transcript.edit` is the new text (empty: remove it). Nothing is sent until Send, and the
//!   published version never changes: the agent re-renders and publishes a new one.
//!
//! Older videos have no transcript: the pane is then the comments alone, as before.

use std::time::{Duration, Instant};

use rune::{Cx, El, SelectionChange, TextEdit, Tx, WheelEvent, col, el, row, text};
use rune_kit::{Button, ButtonVariant, ControlSize, Kit, SegmentedControl, TextArea};
use serde_json::json;

use super::{Video, clock, panel_video};
use crate::artifacts::Panel;
use crate::protocol::{ArtifactComment, ArtifactSaveCommentResult, ArtifactVideoMark, VideoRange, VideoSegment, VideoTranscriptMark};
use crate::state::App;
use crate::ui;

/// The transcript list's own scroll (the reveal while playing stays inside it).
pub const LIST_KEY: &str = "video-transcript";
/// A narrow layout's list height: the player stays in view above it.
pub const BELOW_MAX_H: f32 = 340.0;
/// After the user scrolls the list, it does not follow the playing line for this long.
const HANDS_OFF: Duration = Duration::from_secs(4);

pub fn seg_key(i: usize) -> String {
    format!("transcript-seg-{i}")
}
fn text_key(i: usize) -> String {
    format!("transcript-text-{i}")
}

/// What the pane shows.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Tab {
    #[default]
    Transcript,
    Comments,
}

/// A line whose text is being edited.
#[derive(Clone, Debug, Default)]
pub struct LineEdit {
    pub segment: usize,
    pub field: TextEdit,
    /// The draft this edit changes again, if it was queued already.
    pub draft: Option<String>,
}

/// Selected transcript words: the first and last line and the words (one space between lines).
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Picked {
    pub first: usize,
    pub last: usize,
    pub quote: String,
}

/// The transcript's part of [`Video`].
#[derive(Clone, Debug, Default)]
pub struct Transcript {
    pub lines: Vec<VideoSegment>,
    pub tab: Tab,
    /// The line pressed last: it shows its Comment and Edit.
    pub picked: Option<usize>,
    pub selection: Option<Picked>,
    pub edit: Option<LineEdit>,
    /// The line last revealed while playing, and when the user last scrolled the list.
    pub followed: Option<usize>,
    pub scrolled_at: Option<Instant>,
}

impl Transcript {
    pub fn of(lines: Vec<VideoSegment>) -> Self {
        let tab = if lines.is_empty() { Tab::Comments } else { Tab::Transcript };
        Transcript { lines, tab, ..Default::default() }
    }

    pub fn has(&self) -> bool {
        !self.lines.is_empty()
    }

    /// The line on screen at `t`: the last voiced line that has started and not ended, else
    /// any line (captions, text on screen) that has.
    pub fn line_at(&self, t: f64) -> Option<usize> {
        let on = |s: &VideoSegment| s.start <= t && t < s.end;
        let voiced = |s: &VideoSegment| s.kind.as_deref() != Some("on-screen");
        let mut lines = self.lines.iter().enumerate().rev();
        lines.clone().find(|(_, s)| on(s) && voiced(s)).or_else(|| lines.find(|(_, s)| on(s))).map(|(i, _)| i)
    }
}

impl Video {
    /// A mark on lines `first..=last` of the transcript: their time range, scene and the words.
    pub fn transcript_mark(&self, first: usize, last: usize, quote: String, edit: Option<String>) -> Option<ArtifactVideoMark> {
        let lines = &self.transcript.lines;
        let (a, b) = (lines.get(first)?, lines.get(last.max(first))?);
        let scene = a.scene.clone().or_else(|| self.scene_at(a.start).map(|s| s.id.clone()));
        Some(ArtifactVideoMark {
            t: a.start,
            frame: self.frame_at(a.start) as f64,
            range: Some(VideoRange { start: a.start, end: b.end.max(a.start) }),
            scene,
            transcript: Some(VideoTranscriptMark { segment: first, last: (last > first).then_some(last), quote, edit }),
            ..Default::default()
        })
    }
}

/// One space between words, none at the ends (as helmd joins lines to check a quote).
fn squash(t: &str) -> String {
    t.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// The transcript words in a selection: the lines it covers, and their selected words.
pub fn picked(sel: &rune::TextSelection) -> Option<Picked> {
    let mut first = None;
    let mut last = 0;
    let mut words = Vec::new();
    for t in sel.texts().iter().filter(|t| t.is_selected()) {
        let Some(i) = t.key().and_then(|k| k.strip_prefix("transcript-text-")).and_then(|i| i.parse::<usize>().ok()) else { continue };
        first.get_or_insert(i);
        last = i;
        words.push(squash(t.text()));
    }
    let quote = squash(&words.join(" "));
    Some(Picked { first: first?, last, quote }).filter(|p| !p.quote.is_empty())
}

impl App {
    /// A transcript line pressed: the player goes to its start (not at the end of a selection).
    pub fn transcript_seek(&mut self, i: usize, tx: &mut Tx) {
        if tx.text_selection().is_some_and(|t| t.texts().iter().any(|x| x.is_selected())) {
            return;
        }
        let Some(v) = panel_video(self) else { return };
        let Some(start) = v.transcript.lines.get(i).map(|s| s.start) else { return };
        v.transcript.picked = Some(i);
        v.transcript.followed = Some(i);
        v.seek(start);
    }

    pub fn transcript_tab(&mut self, tab: Tab) {
        if let Some(v) = panel_video(self) {
            v.transcript.tab = tab;
        }
    }

    fn on_transcript_selection(&mut self, change: &SelectionChange) {
        if let Some(v) = panel_video(self) {
            v.transcript.selection = change.selection().and_then(picked);
        }
    }

    /// Comment on the selected words, or on all of line `i` with nothing selected there: the
    /// composer opens under the line (a snapshot of its first frame goes along).
    pub fn transcript_comment(&mut self, i: usize, tx: &mut Tx) {
        let fresh = tx.text_selection().and_then(picked);
        let Some(v) = panel_video(self) else { return };
        let pick = fresh.or_else(|| v.transcript.selection.clone()).filter(|p| p.first <= i && i <= p.last);
        let (first, last, quote) = match pick {
            Some(p) => (p.first, p.last, p.quote),
            None => match v.transcript.lines.get(i) {
                Some(s) => (i, i, squash(&s.text)),
                None => return,
            },
        };
        let Some(m) = v.transcript_mark(first, last, quote, None) else { return };
        v.transcript.selection = None;
        v.transcript.edit = None;
        v.transcript.picked = Some(first);
        v.seek(m.t);
        tx.clear_text_selection();
        self.video_comment(m);
    }

    /// Line `i`'s Edit: its text in a field, or the queued edit's when it has one.
    pub fn transcript_edit(&mut self, i: usize) {
        let Some(p) = self.artifacts.panel.as_mut() else { return };
        let shown = p.got.as_ref().map(|g| g.version.version);
        let queued =
            p.notes.comments.iter().find(|c| c.sent_at.is_none() && Some(c.version) == shown && line_edit(c).is_some_and(|t| t.segment == i));
        let draft = queued.map(|c| c.id.clone());
        let words = queued.and_then(line_edit).and_then(|t| t.edit.clone());
        let Some(v) = p.video.as_mut() else { return };
        let Some(line) = v.transcript.lines.get(i) else { return };
        let mut field = TextEdit::new(words.unwrap_or_else(|| line.text.clone()));
        field.focused = true;
        v.transcript.edit = Some(LineEdit { segment: i, field, draft });
        v.transcript.picked = Some(i);
        v.transcript.tab = Tab::Transcript;
        p.notes.composer = None;
    }

    /// A queued edit's Edit (in the comments): back to its line, its new text in the field.
    pub fn transcript_edit_draft(&mut self, id: &str) {
        let Some(p) = self.artifacts.panel.as_ref() else { return };
        let Some(i) = p.notes.comments.iter().find(|c| c.id == id).and_then(line_edit).map(|t| t.segment) else { return };
        self.transcript_edit(i);
    }

    pub fn transcript_edit_cancel(&mut self) {
        if let Some(v) = panel_video(self) {
            v.transcript.edit = None;
        }
    }

    /// "Queue edit": a draft change request with the line's new text (`artifact.saveComment`);
    /// sent with the other comments, never at once. Unchanged text queues nothing.
    pub fn transcript_edit_save(&mut self) {
        let Some(p) = self.artifacts.panel.as_mut() else { return };
        let Some(g) = p.got.as_ref() else { return };
        let (agent_id, artifact_id, version) = (g.artifact.agent_id.clone(), g.artifact.id.clone(), g.version.version);
        let Some(v) = p.video.as_mut() else { return };
        let Some(e) = v.transcript.edit.clone() else { return };
        let Some(line) = v.transcript.lines.get(e.segment) else { return };
        let new = squash(&e.field.text);
        if new == squash(&line.text) {
            return;
        }
        let Some(mark) = v.transcript_mark(e.segment, e.segment, squash(&line.text), Some(new)) else { return };
        v.transcript.edit = None;
        let now = crate::activity::format_iso_ms(crate::activity::now_ms());
        let old = e.draft.as_ref().and_then(|id| p.notes.comments.iter().find(|c| &c.id == id).cloned());
        let comment = match &old {
            Some(o) => ArtifactComment { video: Some(mark.clone()), updated_at: now, ..o.clone() },
            None => ArtifactComment {
                id: crate::annotate::new_id(),
                version,
                text: String::new(),
                created_at: now.clone(),
                updated_at: now,
                video: Some(mark.clone()),
                ..Default::default()
            },
        };
        p.notes.current = Some(comment.id.clone());
        p.notes.upsert(comment.clone());
        p.notes.error = None;
        let wire = json!({ "id": comment.id, "version": comment.version, "text": comment.text, "kind": "comment",
            "video": super::mark_json(&mark, &crate::annotate::Snapshot::None) });
        let params = json!({ "agentId": agent_id, "id": artifact_id, "comment": wire });
        self.call_public("artifact.saveComment", params, move |s, _, reply| {
            let Some(notes) = s.notes_of(&agent_id, &artifact_id) else { return };
            match reply {
                Ok(v) => notes.upsert(serde_json::from_value::<ArtifactSaveCommentResult>(v).unwrap_or_default().comment),
                Err(err) => {
                    match old {
                        Some(o) => notes.upsert(o),
                        None => notes.comments.retain(|x| x.id != comment.id),
                    }
                    notes.error = Some(err.message);
                    if let Some(v) = panel_video(s) {
                        v.transcript.edit = Some(e);
                    }
                }
            }
        });
    }
}

/// A comment's transcript edit, when it is one.
pub fn line_edit(c: &ArtifactComment) -> Option<&VideoTranscriptMark> {
    c.video.as_ref()?.transcript.as_ref().filter(|t| t.edit.is_some())
}

/// Every frame while it plays: keep the line on screen in view, unless the user scrolled the
/// list lately (their scroll wins until [`HANDS_OFF`] has passed).
pub fn follow(v: &mut Video, tx: &mut Tx) {
    if !v.playing() || !v.transcript.has() {
        return;
    }
    let Some(i) = v.transcript.line_at(v.now()) else { return };
    if v.transcript.followed == Some(i) || v.transcript.scrolled_at.is_some_and(|at| at.elapsed() < HANDS_OFF) {
        return;
    }
    v.transcript.followed = Some(i);
    tx.scroll_into_view_in(LIST_KEY, seg_key(i));
}

// ---------------------------------------------------------------- view

fn small(label: &str, variant: ButtonVariant) -> Button {
    Button::new(label.to_string()).variant(variant).control_size(ControlSize::Small)
}

/// "Transcript · Comments (n)".
pub fn tabs(k: &Kit, v: &Video, drafts: usize) -> El {
    let comments = if drafts > 0 { format!("Comments ({drafts})") } else { "Comments".to_string() };
    SegmentedControl::new(&["Transcript", comments.as_str()], Some(usize::from(v.transcript.tab == Tab::Comments)))
        .label("Show")
        .fit()
        .help(0, "The narration and text on screen: press a line to go to it")
        .help(1, "Your comments and queued edits")
        .on_pick(|s: &mut App, i: usize, _: &mut Tx| s.transcript_tab(if i == 1 { Tab::Comments } else { Tab::Transcript }))
        .build(k)
        .key("video-pane-tabs")
}

/// The list: scene headings, then each line with its time; `beside`: it fills the column.
pub fn list(s: &App, k: &Kit, cx: &Cx<App>, p: &Panel, v: &Video, beside: bool) -> El {
    let shown = p.got.as_ref().map_or(0, |g| g.version.version);
    let t = &v.transcript;
    let now = v.line_at_now();
    let mut rows = Vec::new();
    let mut scene: Option<Option<&str>> = None;
    for (i, line) in t.lines.iter().enumerate() {
        let sc = line.scene.as_deref();
        if scene != Some(sc) {
            scene = Some(sc);
            if let Some(h) = heading(k, v, sc, line.start) {
                rows.push(h);
            }
        }
        rows.push(line_row(s, k, cx, p, v, i, now == Some(i), shown));
    }
    let hint = "Press a line to go to it. Select words to comment; Edit queues new words for the next version.";
    let body = col()
        .key("video-transcript-lines")
        .w_full()
        .gap(2.0)
        .pb(8.0)
        .on_selection_change(|s: &mut App, change, _| s.on_transcript_selection(change))
        .children(rows)
        .child(ui::para(text(hint).font(k.ty.text_xsmall).color(k.c.text_faint)).key("video-transcript-hint").pt(6.0));
    let list = col()
        .key(LIST_KEY)
        .w_full()
        .min_h(0.0)
        .scroll(rune::ScrollSpec { stick_bottom: false })
        .scroll_edge_fade(12.0)
        .on_wheel(|s: &mut App, _: WheelEvent, _| {
            if let Some(v) = panel_video(s) {
                v.transcript.scrolled_at = Some(Instant::now());
            }
            false
        })
        .child(body);
    if beside { list.grow(1.0) } else { list.max_h(BELOW_MAX_H) }
}

/// A scene's heading: its name, start and source file.
fn heading(k: &Kit, v: &Video, id: Option<&str>, at: f64) -> Option<El> {
    let sc = v.scenes.iter().find(|s| Some(s.id.as_str()) == id)?;
    let name = if sc.name.is_empty() { sc.id.clone() } else { sc.name.clone() };
    let mut h = row()
        .key(format!("transcript-scene-{}", sc.id))
        .w_full()
        .gap(8.0)
        .center_y()
        .pt(10.0)
        .pb(2.0)
        .child(text(name).font(k.ty.small_medium).color(k.c.text_base).truncate().shrink())
        .child(text(clock(sc.start.min(at))).font(k.ty.text_xsmall.mono()).color(k.c.text_faint));
    if let Some(src) = &sc.source {
        let at = src.line.map_or(src.file.clone(), |l| format!("{}:{l}", src.file));
        h = h.child(el().grow(1.0)).child(text(at).font(k.ty.text_xsmall.mono()).color(k.c.text_faint).truncate().shrink());
    }
    Some(h)
}

/// `voiceover`, `caption`, `on screen` and who speaks, for a line's tag (voiceover alone: none).
fn tag(line: &VideoSegment) -> Option<String> {
    let kind = match line.kind.as_deref() {
        Some("on-screen") => Some("on screen"),
        Some("caption") => Some("caption"),
        _ => None,
    };
    let parts: Vec<&str> = kind.into_iter().chain(line.speaker.as_deref()).collect();
    (!parts.is_empty()).then(|| parts.join(" · "))
}

#[allow(clippy::too_many_arguments)]
fn line_row(s: &App, k: &Kit, _cx: &Cx<App>, p: &Panel, v: &Video, i: usize, on: bool, shown: u32) -> El {
    let t = &v.transcript;
    let line = &t.lines[i];
    let drafts: Vec<&ArtifactComment> = p
        .notes
        .comments
        .iter()
        .filter(|c| c.version == shown)
        .filter(|c| c.video.as_ref().and_then(|m| m.transcript.as_ref()).is_some_and(|m| m.segment <= i && i <= m.last.unwrap_or(m.segment)))
        .collect();
    let queued = drafts.iter().find(|c| c.sent_at.is_none() && line_edit(c).is_some_and(|m| m.segment == i)).copied();
    let picked = t.picked == Some(i);
    let editing = t.edit.as_ref().filter(|e| e.segment == i);
    let time = text(clock(line.start))
        .key(format!("transcript-time-{i}"))
        .font(k.ty.text_xsmall.mono())
        .color(if on { k.c.text_accent } else { k.c.text_faint })
        .w(52.0)
        .pt(2.0);
    let fg = if line.kind.as_deref() == Some("on-screen") { k.c.text_muted } else { k.c.text_base };
    let mut words = col().w_full().grow(1.0).shrink().min_w(0.0).gap(2.0);
    if let Some(tag) = tag(line) {
        words = words.child(text(tag).font(k.ty.text_xsmall).color(k.c.text_faint));
    }
    let said = text(line.text.clone()).key(text_key(i)).font(k.ty.ui).color(fg).selectable(true);
    words = match (editing, queued.and_then(|c| line_edit(c)).and_then(|m| m.edit.as_deref())) {
        (Some(_), _) => words.child(ui::para(said)),
        (None, Some(new)) => {
            let old = line.text.clone();
            let n = old.len();
            words.child(ui::para(text(old).key(text_key(i)).font(k.ty.ui).color(k.c.text_faint).strike(0, n, None).selectable(true))).child(ui::para(
                text(if new.is_empty() { "(remove this line)".to_string() } else { new.to_string() })
                    .key(format!("transcript-new-{i}"))
                    .font(k.ty.ui)
                    .color(k.c.text_accent),
            ))
        }
        (None, None) => words.child(ui::para(said)),
    };
    let notes = drafts.iter().filter(|c| line_edit(c).is_none()).count();
    let mut marks = row().gap(4.0).center_y();
    if queued.is_some() {
        marks = marks.child(text("Edit queued").key(format!("transcript-queued-{i}")).font(k.ty.text_xsmall).color(k.c.text_accent));
    }
    if notes > 0 {
        let dot = el().w(6.0).h(6.0).radius(3.0).fill(super::mark_color());
        marks = marks.child(dot).child(text(notes.to_string()).font(k.ty.text_xsmall).color(k.c.text_faint));
    }
    let head = row().w_full().gap(6.0).child(time).child(words).child(marks);
    let mut r = col()
        .key(seg_key(i))
        .w_full()
        .gap(6.0)
        .px(6.0)
        .py(4.0)
        .radius(5.0)
        .role("button")
        .label(format!("Go to {}", clock(line.start)))
        .cursor(rune::Cursor::Pointer)
        .hover_fill(k.c.surface_raised_hover)
        .on_press(move |s: &mut App, tx: &mut Tx| s.transcript_seek(i, tx))
        .child(head);
    if on {
        r = r.fill(k.c.surface_weak);
    }
    if let Some(e) = editing {
        return r.child(edit_fields(k, e, line));
    }
    let composing = p
        .notes
        .composer
        .as_ref()
        .filter(|c| c.editing.is_none())
        .filter(|c| c.video.as_ref().and_then(|m| m.transcript.as_ref()).is_some_and(|m| m.last.unwrap_or(m.segment) == i));
    if let Some(c) = composing {
        return r.child(crate::annotate::new_card(k, c, crate::annotate::NEW_KEY));
    }
    let selected = t.selection.as_ref().filter(|p| p.last == i);
    if picked || selected.is_some() {
        let label = if selected.is_some() { "Comment on selection" } else { "Comment" };
        let mut actions = row().w_full().gap(4.0).pl(58.0).center_y();
        actions = actions.child(
            small(label, ButtonVariant::Outline)
                .help("A comment on these words, sent with your other comments")
                .on_press(move |s: &mut App, tx: &mut Tx| s.transcript_comment(i, tx))
                .build(k)
                .key(format!("transcript-comment-{i}")),
        );
        if selected.is_none() {
            actions = actions.child(
                small(if queued.is_some() { "Change edit" } else { "Edit" }, ButtonVariant::Ghost)
                    .disabled(!s.connected())
                    .help("New words for this line, queued for the next version")
                    .on_press(move |s: &mut App| s.transcript_edit(i))
                    .build(k)
                    .key(format!("transcript-edit-{i}")),
            );
        }
        r = r.child(actions);
    }
    r
}

/// A line being edited: its new words, Cancel and "Queue edit".
fn edit_fields(k: &Kit, e: &LineEdit, line: &VideoSegment) -> El {
    let changed = squash(&e.field.text) != squash(&line.text);
    let field = TextArea::new(&e.field)
        .label("New words")
        .placeholder("The line's new words (empty: remove it)")
        .width(None)
        .auto_grow(2, 6)
        .on_edit(|s: &mut App| &mut panel_video(s).expect("video open while editing").transcript.edit.as_mut().expect("edit open").field)
        .on_submit(|s: &mut App, _: &mut Tx| s.transcript_edit_save())
        .on_key(|s: &mut App, ev, _| {
            if ev.key == rune::Key::Escape {
                s.transcript_edit_cancel();
                return true;
            }
            false
        })
        .build(k)
        .key("transcript-edit-input");
    let note = "Queued with your comments; the agent re-records the line and publishes a new version.";
    let buttons = row()
        .w_full()
        .gap(6.0)
        .center_y()
        .child(ui::line(text(note).font(k.ty.text_xsmall).color(k.c.text_faint)).grow(1.0).shrink())
        .child(small("Cancel", ButtonVariant::Ghost).on_press(|s: &mut App| s.transcript_edit_cancel()).build(k).key("transcript-edit-cancel"))
        .child(
            small(if e.draft.is_some() { "Save edit" } else { "Queue edit" }, ButtonVariant::Submit)
                .disabled(!changed)
                .shortcut("cmd+enter")
                .on_press(|s: &mut App| s.transcript_edit_save())
                .build(k)
                .key("transcript-edit-save"),
        );
    col().key("transcript-edit").w_full().gap(6.0).child(field).child(buttons)
}

/// A transcript mark on a card: the words commented on, or an edit's old and new words.
pub fn mark_words(k: &Kit, m: &VideoTranscriptMark, muted: bool) -> El {
    let quoted = |t: &str| format!("“{}”", squash(t));
    let Some(new) = &m.edit else {
        return ui::para(text(quoted(&m.quote)).key("comment-transcript-quote").font(k.ty.small).color(k.c.text_muted));
    };
    let old = quoted(&m.quote);
    let n = old.len();
    let new = if new.is_empty() { "Remove this line".to_string() } else { quoted(new) };
    col()
        .key("comment-transcript-edit")
        .w_full()
        .gap(2.0)
        .child(ui::para(text(old).font(k.ty.small).color(k.c.text_faint).strike(0, n, None)))
        .child(ui::para(text(new).font(k.ty.small).color(if muted { k.c.text_faint } else { k.c.text_accent })))
}

#[cfg(test)]
mod tests;
