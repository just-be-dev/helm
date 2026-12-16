//! Comments on a diagram's node (a flowchart box, a state, a participant) in a markdown
//! artifact. A click on a node in the rendered document opens the usual composer as a popover
//! at the node (`diagram_zoom.rs` hears the click and names the node by its hover area,
//! `hover:n:<id>`); the draft is an ordinary anchored comment, with no new anchor shape:
//!
//! - `quote` is the node's definition in the diagram's source inside the document (`D["packages/…
//!   defineFlag"]`, found by its id and, failing that, by its label), so helmd finds it in the
//!   version's text and the agent gets it with the heading and line, as for a selected passage;
//! - `text`, what the card shows, is `diagram node "<label>"`, the label as drawn.
//!
//! A draft finds its node again by that label (the diagram is laid out once for it), and the node
//! is lit while the draft stands: [`NodeNotes::marks`].

use std::ops::Range;

use rune::{TextEdit, Tx};
use rune_kit::markdown::MarkdownStyle;
use rune_kit::mermaid::DrawingModel;

use super::{Composer, MAX_QUOTE_CHARS, NEW_HL_KEY, anchor_at, commentable, highlight_key};
use crate::diagram_zoom::NodeMark;
use crate::protocol::{ArtifactComment, ArtifactCommentAnchor};
use crate::state::App;

/// What a node draft's card shows before the label.
const SHOWN: &str = "diagram node \"";

/// The text of a draft on node `label`.
pub fn shown(label: &str) -> String {
    format!("{SHOWN}{label}\"")
}

/// The label of the node a comment is on, if it is a node comment.
pub fn label_of(a: &ArtifactCommentAnchor) -> Option<&str> {
    a.text.as_deref()?.strip_prefix(SHOWN)?.strip_suffix('"')
}

/// Whether `c` is a comment on a diagram node.
pub fn is_node(c: &ArtifactComment) -> bool {
    c.anchor.as_ref().is_some_and(|a| label_of(a).is_some())
}

fn flat(t: &str) -> String {
    t.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn model(code: &str, dark: bool) -> Option<DrawingModel> {
    let style = MarkdownStyle::from_kit(rune_theme_opencode::kit(dark));
    rune_kit::mermaid::prepare(code, &style, 680.0)
}

/// Every node's `(id, label)` of a laid-out diagram, in drawing order; a label of several lines
/// is joined with spaces.
pub fn node_labels(m: &DrawingModel) -> Vec<(String, String)> {
    let mut out: Vec<(String, String)> = Vec::new();
    for (key, text) in m.labels() {
        let Some((id, n)) = key.strip_prefix("n:").and_then(|r| r.rsplit_once(".t")) else { continue };
        if n.is_empty() || !n.chars().all(|c| c.is_ascii_digit()) {
            continue;
        }
        match out.last_mut() {
            Some((last, label)) if last == id => {
                label.push(' ');
                label.push_str(&flat(text));
            }
            _ => out.push((id.to_string(), flat(text))),
        }
    }
    out
}

fn is_id_char(c: char) -> bool {
    c.is_alphanumeric() || c == '_'
}

/// Where `id` stands as a whole word in `code`.
fn words<'a>(code: &'a str, id: &'a str) -> impl Iterator<Item = usize> + 'a {
    code.match_indices(id)
        .map(|(i, _)| i)
        .filter(move |&i| !code[..i].chars().next_back().is_some_and(is_id_char) && !code[i + id.len()..].chars().next().is_some_and(is_id_char))
}

/// The end of the bracketed text that opens at `from` (`[`, `(` or `{`): the matching close
/// outside quotes, on the same line unless a quote spans lines.
fn closing(code: &str, from: usize) -> Option<usize> {
    let (mut depth, mut quoted) = (0i32, false);
    for (i, c) in code[from..].char_indices() {
        match c {
            '"' => quoted = !quoted,
            _ if quoted => {}
            '[' | '(' | '{' => depth += 1,
            ']' | ')' | '}' => {
                depth -= 1;
                if depth == 0 {
                    return Some(from + i + c.len_utf8());
                }
            }
            '\n' => return None,
            _ => {}
        }
    }
    None
}

/// The trimmed line of `code` that holds byte `at`.
fn line_at(code: &str, at: usize) -> Range<usize> {
    let start = code[..at].rfind('\n').map_or(0, |i| i + 1);
    let end = code[at..].find('\n').map_or(code.len(), |i| at + i);
    let line = &code[start..end];
    let lead = line.len() - line.trim_start().len();
    start + lead..start + lead + line.trim().len()
}

/// The node's definition in the diagram's source: its id with its bracketed label
/// (`D["packages/…"]`), else the line that holds its label, else the line that names it.
fn definition(code: &str, id: &str, label: &str) -> Option<Range<usize>> {
    for i in words(code, id) {
        let end = i + id.len();
        if code[end..].starts_with(['[', '(', '{'])
            && let Some(close) = closing(code, end)
        {
            return Some(i..close);
        }
    }
    let first = label.split_whitespace().next()?;
    if let Some(at) = code.find(label).or_else(|| code.find(first)) {
        return Some(line_at(code, at));
    }
    words(code, id).next().map(|i| line_at(code, i))
}

/// The anchor of node `id`, drawn as `label`, of the diagram whose source is `code`, in the
/// document `src`; None when the diagram or the node is not in the source or is too long to quote.
pub fn node_anchor(src: &str, code: &str, id: &str, label: &str) -> Option<ArtifactCommentAnchor> {
    let code = code.trim();
    let base = src.find(code)?;
    let r = definition(code, id, label)?;
    let range = base + r.start..base + r.end;
    if src[range.clone()].chars().count() > MAX_QUOTE_CHARS {
        return None;
    }
    Some(anchor_at(src, range, &shown(label)))
}

impl App {
    /// A click on the diagram `diagram` whose source is `code`, if the pointer is on one of its
    /// nodes (its hover area, or the node lit over it): a composer for it, popped over the node.
    /// A node that has a draft opens it instead.
    pub fn comment_node(&mut self, diagram: &str, code: &str, dark: bool, tx: &mut Tx) {
        let Some(p) = self.artifacts.panel.as_ref() else { return };
        let Some((.., version, src)) = commentable(p) else { return };
        let Some(m) = model(code.trim(), dark) else { return };
        let hovered = |id: &str| tx.is_hovered(&crate::diagram_zoom::node_path(diagram, &format!("hover:n:{id}")));
        let Some((id, label)) = node_labels(&m).into_iter().find(|(id, _)| hovered(id)) else { return };
        let hover = format!("hover:n:{id}");
        let Some(anchor) = node_anchor(src, code, &id, &label) else { return };
        let had = p.notes.comments.iter().find(|c| {
            c.sent_at.is_none() && c.version == version && c.anchor.as_ref().is_some_and(|a| a.start == anchor.start && a.text == anchor.text)
        });
        let had = had.map(|c| c.id.clone());
        if let Some(id) = had {
            return self.comment_edit(&id);
        }
        let p = self.artifacts.panel.as_mut().expect("panel open");
        if p.notes.composer.as_ref().is_some_and(|c| !c.field.text.trim().is_empty()) {
            return;
        }
        let mut field = TextEdit::default();
        field.focused = true;
        p.notes.composer =
            Some(Composer { version, anchor: Some(anchor), field, pin: Some(crate::diagram_zoom::node_path(diagram, &hover)), ..Default::default() });
        p.notes.error = None;
        p.notes.sent_note = None;
        p.notes.selection = None;
        tx.clear_text_selection();
    }
}

/// The node comments of the panel's document, as `zoomable` captures them for its diagrams.
#[derive(Clone, Debug, Default)]
pub struct NodeNotes {
    src: String,
    /// `(label, light key, current, start)` of each draft on the shown version, and of the
    /// composer being written (its pin is the diagram's key and the node).
    drafts: Vec<(String, String, bool, usize)>,
    pin: Option<String>,
}

impl NodeNotes {
    /// The drafts, and the questions asked on this version (sent, but their card still sits
    /// beside the passage, so the node must carry the light it is level with).
    pub fn of(s: &App) -> NodeNotes {
        let Some(p) = s.artifacts.panel.as_ref() else { return NodeNotes::default() };
        let Some((.., shown, src)) = commentable(p) else { return NodeNotes::default() };
        let n = &p.notes;
        let editing = n.composer.as_ref().and_then(|c| c.editing.as_deref());
        let mut drafts: Vec<_> = n
            .comments
            .iter()
            .filter(|c| (c.sent_at.is_none() || c.is_question()) && c.version == shown)
            .filter_map(|c| {
                let a = c.anchor.as_ref()?;
                let current = n.current.as_deref() == Some(c.id.as_str()) || editing == Some(c.id.as_str());
                Some((label_of(a)?.to_string(), highlight_key(&c.id), current, a.start))
            })
            .collect();
        let mut pin = None;
        if let Some(c) = n.composer.as_ref().filter(|c| c.editing.is_none() && c.pin.is_some())
            && let Some(a) = &c.anchor
        {
            drafts.push((label_of(a).unwrap_or_default().to_string(), NEW_HL_KEY.to_string(), true, a.start));
            pin = c.pin.clone();
        }
        NodeNotes { src: if drafts.is_empty() { String::new() } else { src.to_string() }, drafts, pin }
    }

    /// The nodes to light on the diagram `key` whose source is `code`.
    pub fn marks(&self, key: &str, code: &str, dark: bool) -> Vec<NodeMark> {
        if self.drafts.is_empty() {
            return Vec::new();
        }
        let code = code.trim();
        let Some(base) = self.src.find(code) else { return Vec::new() };
        let here = base..base + code.len();
        let mine = |hl: &str, start: usize| {
            if hl == NEW_HL_KEY {
                self.pin.as_deref().is_some_and(|p| p.starts_with(&crate::diagram_zoom::node_path(key, "")))
            } else {
                here.contains(&start)
            }
        };
        let wanted: Vec<_> = self.drafts.iter().filter(|(_, hl, _, start)| mine(hl, *start)).collect();
        if wanted.is_empty() {
            return Vec::new();
        }
        let Some(m) = model(code, dark) else { return Vec::new() };
        let labels = node_labels(&m);
        wanted
            .into_iter()
            .filter_map(|(label, hl, current, _)| {
                let (id, _) = labels.iter().find(|(_, l)| l == label || l.starts_with(label.as_str()))?;
                Some(NodeMark { id: id.clone(), hl: hl.clone(), current: *current })
            })
            .collect()
    }
}
