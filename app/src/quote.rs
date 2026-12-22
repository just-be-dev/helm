//! Commenting on text selected in a conversation (docs/DESIGN.md "Comments on selected text").
//!
//! Selecting text in the Orchestrator feed or transcript, an agent's pane or an open thread shows a
//! "Comment" button at the end of the selection; it (or ⌥⌘M) opens a note box like Annotate UI's
//! (`markup.rs`). Adding the note sends nothing: it puts the passage as a markdown quote with the
//! comment under it into the composer, addressed to whoever wrote the passage ([`To`]):
//!
//! - an agent's answer: `@agent`, with the answer as the reply target (as its card's Reply);
//! - the user's or Orchestrator's own text: no address;
//! - a thread's transcript: that thread's own composer.
//!
//! More comments append ([`append`]). Comments for several agents each start with their own
//! `@agent` line, which the router splits into one message per agent (`splitByMentions`).

use std::cell::Cell;

use rune::{Cx, El, TextEdit, TextSelection, Tx, col, el, row, text};
use rune_kit::{Button, ButtonVariant, ControlSize, Kit, TextArea};

use crate::feed::ReplyTarget;
use crate::mention;
use crate::state::{App, View};

/// The note box's field.
pub const INPUT_KEY: &str = "quote-input";
const BOX_W: f32 = 300.0;
/// The box's height as far as placement reserves.
const BOX_H: f32 = 170.0;

/// Where a comment on a text goes.
#[derive(Clone, Debug, PartialEq)]
pub enum To {
    /// The composer, addressed to this agent, as a reply to the card when there is one.
    Agent(ReplyTarget),
    /// The composer, with no address: the user's own text, or Orchestrator's.
    Nobody,
    /// The composer of this open thread.
    Thread(String),
}

impl To {
    /// An agent, but no one card of its.
    pub fn agent(id: &str, name: &str) -> Self {
        To::Agent(ReplyTarget { agent_id: id.to_string(), agent_name: name.to_string(), message_id: None, reply_id: None, quote: String::new() })
    }
}

/// The passage selected in a source, or being commented on.
#[derive(Clone, Debug, PartialEq)]
pub struct Passage {
    /// The key of the element it is in.
    pub source: String,
    pub to: To,
    pub text: String,
}

/// The open note box.
#[derive(Clone, Debug)]
pub struct Note {
    pub passage: Passage,
    pub field: TextEdit,
    /// Where the selection ended (window points: x, y, w, h).
    pub at: [f32; 4],
}

#[derive(Default)]
pub struct Quote {
    pub selected: Option<Passage>,
    /// A press is still making the selection: the button waits.
    pub selecting: bool,
    pub note: Option<Note>,
    /// The last line of the selection as last drawn, while the button shows.
    end: Cell<Option<[f32; 4]>>,
}

/// Selected text inside `source` (an element keyed `key`) can be commented on, to `to`.
pub fn source(el: El, key: &str, to: To) -> El {
    let key = key.to_string();
    el.on_selection_change(move |s: &mut App, change, _: &mut Tx| {
        // The selection may cover several sources, each of which hears it: the one it begins in has it.
        let picked = change.selection().filter(|sel| begins_in(sel, &key)).map(|sel| sel.text().trim_matches('\n').to_string());
        match picked.filter(|t| !t.trim().is_empty()) {
            Some(text) => s.quote.selected = Some(Passage { source: key.clone(), to: to.clone(), text }),
            None if s.quote.selected.as_ref().is_some_and(|p| p.source == key) => s.quote.selected = None,
            None => return,
        }
        s.quote.selecting = change.dragging();
    })
}

fn begins_in(sel: &TextSelection, key: &str) -> bool {
    sel.texts().iter().find(|t| t.is_selected()).is_some_and(|t| t.path().split('/').any(|p| p == key))
}

/// `text` as a markdown blockquote.
fn blockquote(text: &str) -> String {
    text.lines().map(|l| if l.trim().is_empty() { ">".to_string() } else { format!("> {l}") }).collect::<Vec<_>>().join("\n")
}

/// `@names` in backticks, where neither the app nor the router reads them as a mention: a quoted
/// "ask @docs" must not send the comment to Docs.
fn unmention(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    let mut prev: Option<char> = None;
    while let Some(i) = rest.find('@') {
        out.push_str(&rest[..i]);
        prev = rest[..i].chars().next_back().or(prev);
        let after = &rest[i + 1..];
        let end = after.find(|c: char| !(c.is_alphanumeric() || matches!(c, '_' | '.' | '-'))).unwrap_or(after.len());
        let name = after[..end].trim_end_matches('.');
        if name.is_empty() || prev.is_some_and(|c| c.is_alphanumeric() || c == '`') {
            out.push('@');
            prev = Some('@');
            rest = after;
        } else {
            out.push_str(&format!("`@{name}`"));
            prev = Some('`');
            rest = &after[name.len()..];
        }
    }
    out.push_str(rest);
    out
}

/// The passage quoted, with the comment under it.
pub fn block(passage: &str, comment: &str) -> String {
    format!("{}\n\n{}", blockquote(passage), comment.trim())
}

/// The last `@name` that starts a line of the draft: who its end is addressed to.
fn last_address(draft: &str) -> Option<&str> {
    draft.lines().rev().find_map(|l| l.trim_start().strip_prefix('@')?.split(|c: char| c.is_whitespace() || matches!(c, ',' | ':' | ';')).next())
}

/// `draft` with `block` after what is there, for the agent `handle` (None: no address). `same`
/// says whether an `@name` already in the draft is that agent. Also whether the draft then
/// addresses several agents (each its own part, so it replies to no single card).
pub fn append(draft: &str, block: &str, handle: Option<&str>, same: impl Fn(&str) -> bool) -> (String, bool) {
    let draft = draft.trim();
    let joined = |first: &str| if first.is_empty() { block.to_string() } else { format!("{first}\n\n{block}") };
    let Some(handle) = handle else { return (joined(draft), false) };
    let several = draft.lines().filter_map(|l| last_address(l)).any(|name| !same(name));
    match last_address(draft) {
        Some(name) if same(name) => (joined(draft), several),
        Some(_) => (format!("{draft}\n\n@{handle}\n\n{block}"), true),
        None if draft.is_empty() => (format!("@{handle}\n\n{block}"), false),
        None => (format!("@{handle} {}", joined(draft)), false),
    }
}

impl App {
    /// "Comment" on the selection: opens the note box. False when nothing to comment on is
    /// selected (⌥⌘M then belongs to the artifact panel).
    pub fn quote_start(&mut self) -> bool {
        let Some(at) = self.quote.end.get() else { return false };
        let Some(passage) = self.quote.selected.clone() else { return false };
        let mut field = TextEdit::default();
        field.focused = true;
        self.quote.note = Some(Note { passage, field, at });
        true
    }

    /// Esc or a press outside: the box goes, with what was typed.
    pub fn quote_close(&mut self) -> bool {
        self.quote.selected = None;
        self.quote.note.take().is_some()
    }

    /// The note goes into the composer it is for, focused, ready to edit and send.
    pub fn quote_add(&mut self, tx: &mut Tx) {
        let Some(note) = self.quote.note.take_if(|n| !n.field.text.trim().is_empty()) else { return };
        self.quote.selected = None;
        tx.clear_text_selection();
        let Passage { to, text, .. } = note.passage;
        let comment = &note.field.text;
        match to {
            To::Thread(id) => {
                let draft = self.compose.drafts.entry(id).or_default();
                *draft = focused(append(&draft.text, &block(&text, comment), None, |_| false).0);
            }
            To::Nobody => self.draft = focused(append(&self.draft.text, &block(&unmention(&text), comment), None, |_| false).0),
            To::Agent(target) => {
                let agents = self.mention_agents();
                let agent = agents.iter().find(|a| a.id == target.agent_id);
                let handle = agent.map(mention::handle).unwrap_or_else(|| target.agent_id.clone());
                let same = |name: &str| {
                    name.eq_ignore_ascii_case(&handle)
                        || matches!((mention::address(&format!("@{name} "), &agents), agent), (Some(mention::Address::Match(n)), Some(a)) if n == a.name)
                };
                // What is typed so far is a reply to another agent's card: say so in the text, or it
                // would go to this agent too.
                let mut typed = self.draft.text.trim().to_string();
                if let Some(t) = self.reply_target.as_ref().filter(|t| t.agent_id != target.agent_id)
                    && !typed.is_empty()
                    && last_address(&typed).is_none()
                {
                    let other = agents.iter().find(|a| a.id == t.agent_id).map(mention::handle).unwrap_or_else(|| t.agent_id.clone());
                    typed = format!("@{other} {typed}");
                }
                let (draft, several) = append(&typed, &block(&unmention(&text), comment), Some(&handle), same);
                self.draft = focused(draft);
                if several {
                    self.reply_target = None;
                } else if self.reply_target.as_ref().is_none_or(|t| t.agent_id != target.agent_id) {
                    self.reply_target = Some(target);
                }
            }
        }
    }
}

fn focused(draft: String) -> TextEdit {
    let mut field = TextEdit::new(draft);
    field.set_caret(field.text.len());
    field.focused = true;
    field
}

/// The scroll view the passage is in.
fn viewport(s: &App, to: &To) -> &'static str {
    match (to, &s.view) {
        (To::Thread(_), _) => crate::view::THREAD_SCROLL,
        (_, View::Agent(_)) => "agent-scroll",
        _ => crate::feed::TRANSCRIPT,
    }
}

/// The "Comment" button by the end of the selection, or the note box once pressed.
pub fn layer(s: &App, k: &Kit, cx: &Cx<App>, out: &mut Vec<El>) {
    s.quote.end.set(None);
    if s.markup.on {
        return;
    }
    if let Some(n) = &s.quote.note {
        // Takes the press outside the box, which closes it.
        out.push(
            el().key("quote-outside")
                .absolute(0.0, 0.0)
                .w_full()
                .h_full()
                .fill(rune::oklcha(0.5, 0.0, 0.0, 0.001))
                .on_press(|s: &mut App, tx: &mut Tx| {
                    s.quote_close();
                    tx.clear_text_selection();
                })
                .a11y_hidden(),
        );
        let (w, h) = cx.window_size();
        out.push(note_box(s, k, n, [w, h]));
        return;
    }
    let Some(p) = s.quote.selected.as_ref().filter(|_| !s.quote.selecting) else { return };
    let (Some(last), Some(view)) = (cx.selection_rects().last().copied(), cx.window_layout(viewport(s, &p.to))) else { return };
    // Scrolled out of sight.
    let y = last[1] + last[3] + 4.0;
    if y < view[1] || y > view[1] + view[3] - 24.0 {
        return;
    }
    s.quote.end.set(Some(last));
    let x = (last[0] + last[2] - 40.0).clamp(view[0], (view[0] + view[2] - 96.0).max(view[0]));
    out.push(
        small("Comment", ButtonVariant::Submit)
            .shortcut("cmd+alt+m")
            .help("Comment on the selected text (⌥⌘M)")
            .on_press(|s: &mut App| {
                s.quote_start();
            })
            .build(k)
            .key("quote-start")
            .keeps_text_selection()
            .shadow(4.0, 12.0, rune::oklcha(0.0, 0.0, 0.0, 0.3))
            .absolute(x, y),
    );
}

fn small(label: &str, variant: ButtonVariant) -> Button {
    Button::new(label.to_string()).variant(variant).control_size(ControlSize::Small)
}

/// The note box, drawn as Annotate UI's (`markup.rs` `note_box`).
fn note_box(s: &App, k: &Kit, n: &Note, win: [f32; 2]) -> El {
    let [x, y] = crate::markup::place_popover(n.at, [BOX_W, BOX_H], win);
    let who = match &n.passage.to {
        To::Agent(t) => format!("To {}", if t.agent_name.is_empty() { &t.agent_id } else { &t.agent_name }),
        To::Nobody => "Comment".to_string(),
        To::Thread(id) => {
            let name = s.thread.as_ref().filter(|o| o.id == *id).and_then(|o| o.read.as_ref()).map(|r| r.thread.name.clone());
            format!("To {}", name.unwrap_or_else(|| id.clone()))
        }
    };
    let field = TextArea::new(&n.field)
        .label("Comment on the selected text")
        .placeholder("What about it?")
        .auto_grow(2, 6)
        .on_edit(|s: &mut App| &mut s.quote.note.get_or_insert_with(Note::empty).field)
        .on_submit(|s: &mut App, tx: &mut Tx| s.quote_add(tx))
        .on_key(|s: &mut App, ev, _| ev.key == rune::Key::Escape && s.quote_close())
        .build(k)
        .key(INPUT_KEY);
    col()
        .key("quote-box")
        .role("group")
        .label("Comment on the selected text")
        .keeps_text_selection()
        .absolute(x, y)
        .w(BOX_W)
        .px(10.0)
        .py(10.0)
        .gap(8.0)
        .radius(8.0)
        .fill(k.c.surface_raised_base)
        .border(1.0, k.c.border_base)
        .shadow(4.0, 16.0, rune::oklcha(0.0, 0.0, 0.0, 0.3))
        .child(
            row().w_full().gap(8.0).center_y().child(text(who).font(k.ty.small_medium).color(k.c.text_base).truncate().max_w(140.0).shrink()).child(
                text(format!("“{}”", crate::view::one_line(&n.passage.text, 80)))
                    .font(k.ty.small)
                    .color(k.c.text_muted)
                    .truncate()
                    .grow(1.0)
                    .shrink(),
            ),
        )
        .child(field)
        .child(
            row()
                .w_full()
                .gap(6.0)
                .center_y()
                .child(text("↩ add to message · Esc").font(k.ty.small).color(k.c.text_faint).grow(1.0).shrink().truncate())
                .child(
                    small("Add", ButtonVariant::Submit)
                        .disabled(n.field.text.trim().is_empty())
                        .on_press(|s: &mut App, tx: &mut Tx| s.quote_add(tx))
                        .build(k)
                        .key("quote-add"),
                ),
        )
}

impl Note {
    fn empty() -> Self {
        Note { passage: Passage { source: String::new(), to: To::Nobody, text: String::new() }, field: TextEdit::default(), at: [0.0; 4] }
    }
}

#[cfg(test)]
mod tests;
