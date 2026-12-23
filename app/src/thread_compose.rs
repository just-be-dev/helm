//! The inspector's composer: the user writes straight to the thread shown.
//!
//! - A worker thread gets `thread.send` as the user (helmd notes it for the thread's agent, with
//!   its next run). ↩ sends as the delivery menu says (`steer.rs`); ⌥↩ steers a running thread.
//! - An agent's own conversation (`role == "agent"`) is the same as addressing that agent from
//!   Orchestrator: `dispatch.send` with `/to <agent> …`, so it shows in the feed as usual.
//! - An archived thread cannot be written to: the field is disabled with a hint. A stopped or idle
//!   thread just starts a run with the message (helmd's `thread.send` does that).
//!
//! Drafts are kept per thread. Esc with text in the field is the field's (it does not close the
//! panel, helm-195); with an empty field it closes the panel as before.

use std::collections::HashMap;

use crate::compose_markdown;
use crate::state::App;
use crate::steer::{Mode, thread_target};
use rune::{El, Key, KeyEvent, TextEdit, Tx, col, row, text};
use rune_kit::{Button, ButtonVariant, ControlSize, Kit, TextArea};
use serde_json::{Value, json};

#[derive(Default)]
pub struct Compose {
    /// Draft per thread id.
    pub drafts: HashMap<String, TextEdit>,
    /// The thread a message is on its way to.
    pub sending: Option<String>,
    /// The last failure: (thread id, message).
    pub error: Option<(String, String)>,
}

/// What a message to `thread` is: a helmd method with its params.
pub fn request(thread: &crate::protocol::Thread, typed: &str, mode: Mode) -> (&'static str, Value) {
    if thread.role == "agent" {
        return ("dispatch.send", json!({ "text": format!("/to {} {}{typed}", thread.agent_id, mode.directive()) }));
    }
    let mut params = json!({ "threadId": thread.id, "text": typed });
    if mode != Mode::Queue {
        params["mode"] = Value::from(mode.id());
    }
    ("thread.send", params)
}

/// Why the composer is disabled for `thread`, if it is.
pub fn blocked(s: &App, thread: &crate::protocol::Thread) -> Option<&'static str> {
    if thread.state == "archived" {
        Some("Archived: unarchive it to write here")
    } else if !s.connected() {
        Some("Not connected to helmd")
    } else {
        None
    }
}

impl App {
    fn open_thread_record(&self) -> Option<crate::protocol::Thread> {
        self.thread.as_ref()?.read.as_ref().map(|r| r.thread.clone())
    }

    /// Bring an archived thread back (`thread.unarchive`) and reload it, so its composer works at once.
    pub fn unarchive_thread(&mut self, id: &str) {
        self.acted();
        let id = id.to_string();
        self.call("thread.unarchive", json!({ "threadId": id }), move |s, _, reply| match reply {
            Ok(_) => {
                if s.thread.as_ref().is_some_and(|t| t.id == id) {
                    s.load_thread(&id);
                }
                s.refresh_status();
                s.refresh_roster();
            }
            Err(e) => s.set_notice(crate::notice::Notice::error(format!("Could not unarchive: {}", e.message))),
        });
    }

    /// Send the open thread's draft, delivered as its menu says; `steer` for ⌥↩.
    pub fn send_to_thread(&mut self, steer: bool, tx: &mut Tx) {
        let Some(thread) = self.open_thread_record() else { return };
        let id = thread.id.clone();
        let typed = self.compose.drafts.get(&id).map(|d| d.text.trim().to_string()).unwrap_or_default();
        if typed.is_empty() || self.compose.sending.is_some() || blocked(self, &thread).is_some() {
            return;
        }
        self.acted();
        // A thread that is not running just starts with the message.
        let target = thread_target(&id);
        let mode = match thread.state == "running" {
            true if steer => Mode::Steer,
            true => self.steer.mode(&target),
            false => Mode::Queue,
        };
        let (method, params) = request(&thread, &typed, mode);
        self.steer.sent(&target);
        self.compose.drafts.remove(&id);
        self.compose.sending = Some(id.clone());
        self.compose.error = None;
        self.cue(crate::sound::Cue::Sent);
        self.call(method, params, move |s, _, reply| {
            s.compose.sending = None;
            match reply {
                Ok(_) => {
                    if method == "dispatch.send" {
                        s.read_dispatch();
                    }
                    if s.thread.as_ref().is_some_and(|t| t.id == id) {
                        s.load_thread(&id);
                    }
                }
                Err(e) => {
                    let d = s.compose.drafts.entry(id.clone()).or_default();
                    if d.text.is_empty() {
                        *d = TextEdit::new(typed);
                    }
                    s.steer.pick(&target, mode);
                    s.compose.error = Some((id, crate::state::dispatch_error_text(&e)));
                }
            }
        });
        tx.scroll_to_bottom("thread-transcript");
    }

    /// The field's keys: ⌥↩ steers; ↩ in a code fence adds a line; Esc with a draft stays in the field.
    pub fn thread_compose_key(&mut self, ev: &KeyEvent, tx: &mut Tx) -> bool {
        match ev.key {
            Key::Enter if ev.mods.alt && !ev.mods.shift => {
                self.send_to_thread(true, tx);
                true
            }
            Key::Escape => {
                let id = self.thread.as_ref().map(|t| t.id.clone()).unwrap_or_default();
                self.compose.drafts.get(&id).is_some_and(|d| !d.text.is_empty())
            }
            _ => {
                let id = self.thread.as_ref().map(|t| t.id.clone()).unwrap_or_default();
                self.compose.drafts.get_mut(&id).is_some_and(|d| compose_markdown::enter(d, ev))
            }
        }
    }
}

/// The composer under the transcript: one line that grows, a hint and Send (and how it is delivered while running).
pub fn composer(s: &App, k: &Kit, thread: &crate::protocol::Thread) -> El {
    let id = thread.id.clone();
    let blocked = blocked(s, thread);
    let empty = String::new();
    let draft_text = s.compose.drafts.get(&id).map_or(&empty, |d| &d.text);
    let draft = s.compose.drafts.get(&id).cloned().unwrap_or_default();
    let is_agent = thread.role == "agent";
    let placeholder = if is_agent { format!("Message {}", thread.agent_id) } else { format!("Message {}", thread.name) };
    let edit_id = id.clone();
    let area = TextArea::new(&draft)
        .label("Message the thread")
        .placeholder(placeholder)
        .plain()
        .width(None)
        .auto_grow(1, 6)
        .scroll_bar(true)
        .disabled(blocked.is_some())
        .on_edit(move |s: &mut App| s.compose.drafts.entry(edit_id.clone()).or_default())
        .on_submit(|s: &mut App, tx: &mut Tx| s.send_to_thread(false, tx))
        .on_key(|s: &mut App, ev, tx| s.thread_compose_key(ev, tx));
    let field = compose_markdown::styled(area, k, draft_text).build(k).key("thread-composer-field");
    let running = thread.state == "running";
    let sending = s.compose.sending.as_deref() == Some(id.as_str());
    let hint = if let Some(why) = blocked {
        (why.to_string(), k.c.text_faint)
    } else if let Some((_, err)) = s.compose.error.as_ref().filter(|(t, _)| *t == id) {
        (err.clone(), k.c.danger.icon)
    } else if running {
        let mode = s.steer.mode(&thread_target(&id));
        (if mode == Mode::Queue { format!("{} · ⌥↩ steers", mode.hint()) } else { mode.hint().to_string() }, k.c.text_faint)
    } else if is_agent {
        (format!("sends /to {}", thread.agent_id), k.c.text_faint)
    } else {
        (String::new(), k.c.text_faint)
    };
    let off = blocked.is_some() || draft_text.trim().is_empty() || sending;
    let mut actions = row().w_full().px(8.0).pb(6.0).gap(6.0).center_y();
    actions = actions.child(text(hint.0).key("thread-composer-hint").font(k.ty.small).color(hint.1).truncate().grow(1.0).shrink());
    if thread.state == "archived" && !is_agent {
        let uid = id.clone();
        actions = actions.child(
            Button::new("Unarchive")
                .variant(ButtonVariant::Outline)
                .control_size(ControlSize::Small)
                .on_press(move |s: &mut App| s.unarchive_thread(&uid))
                .build(k)
                .key("thread-composer-unarchive"),
        );
    }
    if running && blocked.is_none() {
        actions = actions.child(crate::steer::mode_trigger(s, k, &thread_target(&id)));
    }
    actions = actions.child(
        Button::new(if sending { "Sending…" } else { "Send" })
            .variant(ButtonVariant::Submit)
            .control_size(ControlSize::Small)
            .disabled(off)
            .on_press(|s: &mut App, tx: &mut Tx| s.send_to_thread(false, tx))
            .build(k)
            .key("thread-composer-send"),
    );
    let boxed = col()
        .key("thread-composer")
        .role("group")
        .label("Thread composer")
        .w_full()
        .fill(k.c.surface_raised_base)
        .border(1.0, k.c.border_base)
        .radius(k.radius.md)
        .child(field)
        .child(actions);
    col().w_full().px(12.0).pb(10.0).pt(6.0).child(boxed)
}

#[cfg(test)]
mod tests {
    use super::*;
    use rune::{Env, Runtime};

    fn app(role: &str, state: &str) -> Runtime<App> {
        let mut s = App::default();
        crate::sample::thread(&mut s);
        let t = &mut s.thread.as_mut().unwrap().read.as_mut().unwrap().thread;
        t.role = role.into();
        t.state = state.into();
        let mut rt = Runtime::new(s, crate::view::view, (1400.0, 900.0), Env::new(true, 1.0));
        rt.on_key = Some(crate::on_key);
        for i in 0..4 {
            rt.frame(if i == 0 { 1.0 / 60.0 } else { 0.25 });
        }
        rt
    }

    fn type_and(rt: &mut Runtime<App>, steer: bool) {
        rt.update(|s, tx| {
            let id = s.thread.as_ref().unwrap().id.clone();
            s.compose.drafts.insert(id, TextEdit::new("also check X"));
            s.send_to_thread(steer, tx);
        });
    }

    fn last_call(rt: &Runtime<App>) -> (String, Value) {
        let calls = rt.state.calls.borrow();
        let (m, p, _) = calls.last().expect("a call");
        (m.clone(), p.clone())
    }

    #[test]
    fn a_worker_thread_gets_thread_send_queue_or_steer() {
        let mut rt = app("thread", "running");
        rt.state.client = None;
        type_and(&mut rt, false);
        let (m, p) = last_call(&rt);
        assert_eq!(m, "thread.send");
        assert_eq!(p["threadId"], "board-4");
        assert_eq!(p["text"], "also check X");
        assert!(p.get("mode").is_none(), "queue is helmd's default");
        assert!(!rt.state.compose.drafts.contains_key("board-4"), "the draft is cleared");
        rt.update(|s, _| s.compose.sending = None);
        type_and(&mut rt, true);
        assert_eq!(last_call(&rt).1["mode"], "steer");
    }

    #[test]
    fn an_agent_conversation_routes_as_addressing_the_agent() {
        let mut rt = app("agent", "idle");
        type_and(&mut rt, false);
        let (m, p) = last_call(&rt);
        assert_eq!(m, "dispatch.send");
        assert_eq!(p["text"], "/to board also check X");
    }

    #[test]
    fn an_archived_thread_is_disabled() {
        let mut rt = app("thread", "archived");
        type_and(&mut rt, false);
        assert!(rt.state.calls.borrow().is_empty(), "nothing is sent");
        let t = rt.state.thread.as_ref().unwrap().read.as_ref().unwrap().thread.clone();
        assert!(blocked(&rt.state, &t).is_some());
    }

    #[test]
    fn an_archived_thread_offers_unarchive_in_composer_and_header() {
        let mut rt = app("thread", "archived");
        assert!(rt.find("thread-composer-hint").is_some());
        for key in ["thread-composer-unarchive", "thread-unarchive"] {
            rt.state.calls.borrow_mut().clear();
            let (x, y) = rt.find(key).unwrap_or_else(|| panic!("no {key}"));
            rt.pointer_move(x, y);
            rt.frame(1.0 / 60.0);
            rt.pointer_down(x, y);
            rt.pointer_up(x, y);
            rt.frame(1.0 / 60.0);
            let (m, p) = last_call(&rt);
            assert_eq!(m, "thread.unarchive");
            assert_eq!(p, json!({ "threadId": "board-4" }));
        }
        let live = app("thread", "idle");
        assert!(live.find("thread-composer-unarchive").is_none());
        assert!(live.find("thread-unarchive").is_none());
    }

    #[test]
    fn esc_with_a_draft_does_not_close_the_panel() {
        let mut rt = app("thread", "running");
        rt.update(|s, _| {
            s.compose.drafts.insert("board-4".into(), TextEdit::new("half"));
        });
        let esc = || KeyEvent { key: Key::Escape, mods: Default::default() };
        let took = std::rc::Rc::new(std::cell::Cell::new(false));
        let t = took.clone();
        rt.update(move |s, tx| t.set(s.thread_compose_key(&esc(), tx)));
        assert!(took.get(), "the field keeps Esc");
        rt.update(|s, _| s.compose.drafts.clear());
        let t = took.clone();
        rt.update(move |s, tx| t.set(s.thread_compose_key(&esc(), tx)));
        assert!(!took.get(), "an empty field lets Esc close the panel");
    }

    #[test]
    fn typing_then_esc_keeps_the_panel_open() {
        let mut rt = app("thread", "running");
        let (x, y) = rt.find("thread-composer-field").expect("the composer");
        rt.pointer_move(x, y);
        rt.pointer_down(x, y);
        rt.pointer_up(x, y);
        rt.frame(1.0 / 60.0);
        rt.paste("half a thought");
        rt.frame(1.0 / 60.0);
        assert_eq!(rt.state.compose.drafts.get("board-4").map(|d| d.text.as_str()), Some("half a thought"));
        rt.key(KeyEvent { key: Key::Escape, mods: Default::default() });
        rt.frame(1.0 / 60.0);
        assert!(rt.state.thread.is_some(), "Esc while typing does not close the thread panel");
    }

    #[test]
    fn enter_in_an_open_fence_adds_a_line_and_undoes_as_one_step() {
        let mut rt = app("thread", "running");
        let (x, y) = rt.find("thread-composer-field").expect("the composer");
        rt.pointer_move(x, y);
        rt.pointer_down(x, y);
        rt.pointer_up(x, y);
        rt.frame(1.0 / 60.0);
        let draft = |rt: &Runtime<App>| rt.state.compose.drafts.get("board-4").map(|d| d.text.clone()).unwrap_or_default();
        let enter = |mods| KeyEvent { key: Key::Enter, mods };
        rt.paste("```rust");
        rt.key(enter(Default::default()));
        rt.frame(1.0 / 60.0);
        assert_eq!(draft(&rt), "```rust\n");
        rt.update(|s, _| {
            s.compose.drafts.get_mut("board-4").unwrap().undo();
        });
        assert_eq!(draft(&rt), "```rust");
        rt.paste("\nx\n```");
        rt.key(enter(Default::default()));
        rt.frame(1.0 / 60.0);
        assert_eq!(draft(&rt), "", "Enter after the closing line sends");
        rt.update(|s, _| s.compose.sending = None);
        rt.frame(1.0 / 60.0);
        rt.paste("```\nopen");
        rt.key(enter(rune::Mods { cmd: true, ..Default::default() }));
        assert_eq!(draft(&rt), "", "⌘Enter sends from an open fence");
    }

    #[test]
    fn an_image_tool_result_shows_when_open_and_opens_the_lightbox() {
        let mut s = App::default();
        crate::sample::thread_image(&mut s);
        let mut rt = Runtime::new(s, crate::view::view, (1400.0, 900.0), Env::new(true, 1.0));
        for i in 0..4 {
            rt.frame(if i == 0 { 1.0 / 60.0 } else { 0.25 });
        }
        let (_, h) = rt.find("call-img-c1-img-0").expect("the image shows in the open call");
        assert!(h > 0.0);
        rt.update(|s, _| {
            s.thread.as_mut().unwrap().toggled.remove("call-img-c1");
        });
        rt.frame(0.25);
        assert!(rt.find("call-img-c1-img-0").is_none(), "a collapsed call shows no image");
    }
}
