//! Questions about Helm's own UI, answered at their pin.
//!
//! The note box's Ask mode makes an annotation a question: Ask (or ↩) sends the draft at once,
//! framed as a question to answer without changing code ([`super::message`]). The message goes
//! with a `messageId` the app picks ([`new_id`], `dispatch.send`'s `messageId`), so the agent's
//! normal reply, which Orchestrator records as `helm-reply` with `inReplyTo` that id, is the answer:
//! no new tool. Each question becomes an [`Ask`] that outlives the annotation mode: a "?" pin at
//! the place it was asked about, on the view it was asked on, with a card that shows "Waiting
//! for …" until the reply is in the Orchestrator transcript, then the answer (markdown), a Follow up
//! field (sent as a Reply to the question's card, with its own id) and Dismiss. The feed card of
//! the message has "Show at pin", which reopens the view and the card.

use std::sync::atomic::{AtomicU64, Ordering};

use rune::{El, ScrollSpec, TextEdit, Tx, col, el, row, text};
use rune_kit::{ButtonVariant, Kit, TextArea};
use serde_json::json;

use super::{PREFIX, Target, small};
use crate::protocol::{DispatchItem, ReplyDetails, details};
use crate::state::{App, View};
use crate::ui;

const CARD_W: f32 = 340.0;

/// One question asked at a pin, and its follow-ups.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Ask {
    /// The agent it went to.
    pub agent: String,
    /// Its number in the message (the pin's number in the screenshot).
    pub n: usize,
    pub target: Target,
    /// The view it was asked on: the pin and card show there only.
    pub screen: Option<View>,
    /// The question, then each follow-up: the message id the answer replies to, and the text.
    pub turns: Vec<(String, String)>,
    /// The card is open (else only the pin shows).
    pub open: bool,
    /// Dismissed: neither pin nor card shows until "Show at pin" in Orchestrator.
    pub dismissed: bool,
    /// The follow-up field, while it is open.
    pub follow: Option<TextEdit>,
    pub sending: bool,
    pub error: Option<String>,
}

impl Ask {
    /// The first message's id: the question's key.
    pub fn id(&self) -> &str {
        self.turns.first().map_or("", |t| t.0.as_str())
    }

    pub fn has(&self, message_id: &str) -> bool {
        self.turns.iter().any(|t| t.0 == message_id)
    }
}

/// A message id for a question: unique in this app run and across runs (the clock).
pub fn new_id() -> String {
    static NEXT: AtomicU64 = AtomicU64::new(0);
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis()).unwrap_or_default();
    format!("m-ask-{now:x}-{}", NEXT.fetch_add(1, Ordering::Relaxed))
}

/// The replies to `message_id` in the Orchestrator transcript, oldest first: replies with that
/// `inReplyTo`, and a later answer to it when the first reply deferred to threads.
pub fn replies(items: &[DispatchItem], message_id: &str) -> Vec<ReplyDetails> {
    items
        .iter()
        .filter(|i| i.role == "helm" && i.custom_type.as_deref() == Some("helm-reply"))
        .filter_map(details::<ReplyDetails>)
        .filter(|d| d.in_reply_to.as_deref() == Some(message_id) || d.question.as_ref().is_some_and(|q| q.answered() && q.message_id == message_id))
        .collect()
}

/// Whether the latest turn still waits for its answer (none yet, or only a reply that deferred).
pub fn waiting(items: &[DispatchItem], a: &Ask) -> bool {
    let Some((id, _)) = a.turns.last() else { return false };
    !replies(items, id).iter().any(|d| d.question.as_ref().is_none_or(|q| q.status != "open"))
}

impl App {
    /// "Show at pin" (the question's feed card): its view, with the card open.
    pub fn ask_show(&mut self, id: &str) {
        let Some(a) = self.markup.asks.iter_mut().find(|a| a.id() == id) else { return };
        a.dismissed = false;
        a.open = true;
        if let Some(v) = a.screen.clone()
            && v != self.view
        {
            self.select(v);
        }
    }

    pub fn ask_toggle(&mut self, i: usize) {
        if let Some(a) = self.markup.asks.get_mut(i) {
            a.open = !a.open;
        }
    }

    pub fn ask_dismiss(&mut self, i: usize) {
        if let Some(a) = self.markup.asks.get_mut(i) {
            a.dismissed = true;
            a.follow = None;
        }
    }

    pub fn ask_follow_start(&mut self, i: usize) {
        if let Some(a) = self.markup.asks.get_mut(i) {
            let mut f = TextEdit::new("");
            f.focused = true;
            a.follow = Some(f);
            a.error = None;
        }
    }

    /// Send the follow-up: a Reply to the question's card (straight to its agent, with a
    /// reference to the exchange), under a new id the answer comes back with.
    pub fn ask_follow_send(&mut self, i: usize) {
        let Some(a) = self.markup.asks.get_mut(i) else { return };
        let Some(text) = a.follow.as_ref().map(|f| f.text.trim().to_string()).filter(|t| !t.is_empty()) else { return };
        if a.sending {
            return;
        }
        a.sending = true;
        a.error = None;
        let id = new_id();
        let first = a.id().to_string();
        let params = json!({
            "text": format!("UI question follow-up from the Helm app (about question {} at its pin): {text}\n\nAnswer it; don't change code.", a.n),
            "replyTo": { "agentId": a.agent, "messageId": first },
            "messageId": id,
        });
        self.call("dispatch.send", params, move |s, _, reply| {
            let Some(a) = s.markup.asks.iter_mut().find(|a| a.id() == first) else { return };
            a.sending = false;
            match reply {
                Ok(_) => {
                    a.turns.push((id, text));
                    a.follow = None;
                    s.read_dispatch();
                }
                Err(e) => a.error = Some(format!("Not sent: {}", e.message)),
            }
        });
    }
}

/// The questions' pins and cards on the view now shown (`markup::layer`).
pub fn layer(s: &App, k: &Kit, out: &mut Vec<El>) {
    for (i, a) in s.markup.asks.iter().enumerate() {
        if a.dismissed || a.screen.as_ref() != Some(&s.view) {
            continue;
        }
        let r = fit(s, a.target.rect);
        let blue = k.c.text_accent;
        out.push(super::outline(format!("{PREFIX}ask-{i}-outline"), r, blue.alpha(0.7), blue.alpha(0.05)));
        let wait = waiting(&s.items, a);
        let pin = col()
            .key(format!("{PREFIX}ask-{i}-pin"))
            .absolute((r[0] - 9.0).max(2.0), (r[1] - 9.0).max(2.0))
            .size(20.0, 20.0)
            .radius(10.0)
            .fill(if wait { k.c.surface_raised_base } else { blue })
            .border(1.5, if wait { blue } else { rune::oklch(0.99, 0.0, 0.0) })
            .center()
            .shadow(1.0, 4.0, rune::oklcha(0.0, 0.0, 0.0, 0.35))
            .label(if wait { "Question, waiting for the answer" } else { "Question, answered" })
            .help(format!("{} ({})", super::cut(a.turns.first().map_or("", |t| t.1.as_str()), 120), if wait { "waiting" } else { "answered" }))
            .on_press(move |s: &mut App| s.ask_toggle(i))
            .child(text(if wait { "…" } else { "?" }).font(k.ty.small_medium).color(if wait { blue } else { rune::oklch(0.99, 0.0, 0.0) }));
        out.push(pin);
        if a.open {
            out.push(card(s, k, i, a, wait));
        }
    }
}

/// The agent's name, else its id.
fn agent_name(s: &App, id: &str) -> String {
    s.agents
        .get(id)
        .map(|c| c.agent.name.clone())
        .filter(|n| !n.is_empty())
        .unwrap_or_else(|| if id.is_empty() { "Helm".into() } else { id.to_string() })
}

/// The window's size (points), once laid out.
fn window(s: &App) -> (f32, f32) {
    let win = s.lightbox.window;
    (if win[0] > 0.0 { win[0] } else { s.win_w.max(800.0) }, if win[1] > 0.0 { win[1] } else { 760.0 })
}

/// The place asked about, kept in the window: it may have shrunk since.
fn fit(s: &App, r: [f32; 4]) -> [f32; 4] {
    let (w, h) = window(s);
    let (rw, rh) = (r[2].min(w - 16.0).max(4.0), r[3].min(h - 16.0).max(4.0));
    [r[0].clamp(8.0, (w - rw - 8.0).max(8.0)), r[1].clamp(8.0, (h - rh - 8.0).max(8.0)), rw, rh]
}

fn card(s: &App, k: &Kit, i: usize, a: &Ask, wait: bool) -> El {
    let key = format!("{PREFIX}ask-{i}");
    let r = fit(s, a.target.rect);
    let (w, h) = window(s);
    // Beside the pin as the note box was: right of the place, else left, else below.
    let cw = CARD_W.min(w - 16.0).max(200.0);
    let mut x = r[0] + r[2] + 10.0;
    if x + cw > w - 8.0 {
        x = r[0] - cw - 10.0;
    }
    let mut y = r[1];
    if x < 8.0 {
        x = r[0].clamp(8.0, (w - cw - 8.0).max(8.0));
        y = r[1] + r[3] + 10.0;
    }
    let max_h = 420.0_f32.min((h - 16.0).max(160.0));
    y = y.clamp(8.0, (h - max_h.min(260.0) - 8.0).max(8.0));
    let head = row()
        .w_full()
        .gap(6.0)
        .center_y()
        .child(text("Question").key(format!("{key}-tag")).font(k.ty.small_medium).color(k.c.text_accent))
        .child(el().grow(1.0))
        .child(
            small("Hide", ButtonVariant::GhostMuted)
                .help("Keep only the pin")
                .on_press(move |s: &mut App| s.ask_toggle(i))
                .build(k)
                .key(format!("{key}-hide")),
        )
        .child(
            small("Dismiss", ButtonVariant::GhostMuted)
                .help("Remove the pin; the answer stays in Orchestrator")
                .on_press(move |s: &mut App| s.ask_dismiss(i))
                .build(k)
                .key(format!("{key}-dismiss")),
        );
    let mut thread = col().key(format!("{key}-thread")).w_full().gap(8.0);
    for (t, (id, said)) in a.turns.iter().enumerate() {
        let words = text(said.clone()).font(k.ty.ui).color(k.c.text_base);
        thread = thread.child(if t == 0 {
            ui::para(words).key(format!("{key}-question"))
        } else {
            col().w_full().gap(2.0).child(text("You").font(k.ty.small_medium).color(k.c.text_muted)).child(ui::para(words))
        });
        for (j, d) in replies(&s.items, id).iter().enumerate() {
            let name = if d.agent_name.is_empty() { agent_name(s, &d.agent_id) } else { d.agent_name.clone() };
            let body = crate::links::markdown(d.text.clone())
                .style(rune_kit::markdown::MarkdownStyle::from_kit(k).body_font(k.ty.ui).list(18.0, 2.0).code_block_padding(8.0, 6.0))
                .selectable(true)
                .build(k);
            thread = thread.child(
                col()
                    .key(format!("{key}-answer-{t}-{j}"))
                    .w_full()
                    .gap(2.0)
                    .pl(8.0)
                    .border_sides([0.0, 0.0, 0.0, 2.0], k.c.icon_accent)
                    .child(text(name).font(k.ty.small_medium).color(k.c.text_muted).truncate())
                    .child(body),
            );
        }
    }
    if wait {
        let to = agent_name(s, &a.agent);
        thread = thread.child(ui::line(text(format!("Waiting for {to}…")).key(format!("{key}-waiting")).font(k.ty.small).color(k.c.text_faint)));
    }
    let mut c = col()
        .key(key.clone())
        .absolute(x, y)
        .w(cw)
        .px(10.0)
        .py(10.0)
        .gap(8.0)
        .radius(8.0)
        .fill(k.c.surface_raised_base)
        .border(1.0, k.c.border_base)
        .shadow(4.0, 16.0, rune::oklcha(0.0, 0.0, 0.0, 0.3))
        .child(head)
        .child(col().key(format!("{key}-scroll")).w_full().max_h(max_h - 110.0).scroll(ScrollSpec { stick_bottom: true }).child(thread));
    if let Some(err) = &a.error {
        c = c.child(ui::line(text(err.clone()).font(k.ty.small).color(k.c.danger.icon)));
    }
    c.child(follow_up(k, i, a, &key))
}

fn follow_up(k: &Kit, i: usize, a: &Ask, key: &str) -> El {
    let Some(f) = &a.follow else {
        return row().w_full().child(
            small("Follow up", ButtonVariant::Ghost)
                .help("Ask more about this; the answer comes here")
                .on_press(move |s: &mut App| s.ask_follow_start(i))
                .build(k)
                .key(format!("{key}-follow")),
        );
    };
    let field = TextArea::new(f)
        .label("Follow-up question")
        .placeholder("Ask more (↩ to send)")
        .auto_grow(1, 5)
        .on_edit(move |s: &mut App| s.markup.asks[i].follow.as_mut().expect("follow-up field open"))
        .on_submit(move |s: &mut App, _: &mut Tx| s.ask_follow_send(i))
        .on_key(move |s: &mut App, ev, _| {
            if ev.key == rune::Key::Escape {
                if let Some(a) = s.markup.asks.get_mut(i) {
                    a.follow = None;
                }
                return true;
            }
            false
        })
        .build(k)
        .key(format!("{key}-follow-field"));
    let has_text = !f.text.trim().is_empty();
    col().w_full().gap(6.0).child(field).child(
        row()
            .w_full()
            .gap(6.0)
            .center_y()
            .child(el().grow(1.0))
            .child(
                small("Cancel", ButtonVariant::Ghost)
                    .on_press(move |s: &mut App| {
                        if let Some(a) = s.markup.asks.get_mut(i) {
                            a.follow = None;
                        }
                    })
                    .build(k)
                    .key(format!("{key}-follow-cancel")),
            )
            .child(
                small(if a.sending { "Sending…" } else { "Send" }, ButtonVariant::Submit)
                    .disabled(!has_text || a.sending)
                    .on_press(move |s: &mut App| s.ask_follow_send(i))
                    .build(k)
                    .key(format!("{key}-follow-send")),
            ),
    )
}
