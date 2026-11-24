//! The app's state and everything that changes it: connection events, helmd events, the bridge
//! stream, and what the user does. The view (`view.rs`) only reads it.

use std::collections::HashMap;

use rune::{TextEdit, Tx};
use rune_kit::shell::PaneState;
use serde::de::DeserializeOwned;
use serde_json::{Value, json};

use crate::client::{Client, Link, Reply, codes};
use crate::protocol::{
    BridgeDialog, BridgeEvent, BridgeHostState, BridgeItem, BridgeNotice, BridgeReadResult, CaptainGetResult, HelmEvent, StatusResult,
    ThreadReadResult,
};

#[derive(Clone, Debug, PartialEq)]
pub enum View {
    Bridge,
    Captain(String),
}

/// The assistant message the bridge model is writing right now.
#[derive(Clone, Debug, Default)]
pub struct Stream {
    pub text: String,
    pub thinking: String,
    /// It ended; keep showing it until the transcript read that has it lands.
    pub done: bool,
}

#[derive(Clone, Debug, Default)]
pub struct OpenThread {
    pub id: String,
    pub read: Option<ThreadReadResult>,
    pub error: Option<String>,
}

pub struct App {
    pub client: Option<Client<App>>,
    pub link: Link,
    pub status: Option<StatusResult>,
    pub view: View,

    // The bridge.
    pub bridge: BridgeHostState,
    pub items: Vec<BridgeItem>,
    pub cursor: Option<String>,
    pub session_file: Option<String>,
    reading: bool,
    read_again: bool,
    pub stream: Option<Stream>,
    pub tool: Option<String>,
    /// Why the bridge could not be opened or a message not sent (shown above the composer).
    pub bridge_error: Option<String>,
    pub draft: TextEdit,
    pub sending: bool,
    pub dialog_edit: TextEdit,

    // Captains and threads.
    pub captains: HashMap<String, CaptainGetResult>,
    pub thread: Option<OpenThread>,
    status_loading: bool,
    status_again: bool,

    pub sidebar: PaneState,
    pub inspector: PaneState,
    pub show_tools: bool,
    pub captains_collapsed: bool,
    /// The `icon` scene: draw only the app icon (`mise run app:icon` renders Helm.icns from it).
    pub icon_only: bool,
}

impl Default for App {
    fn default() -> Self {
        App {
            client: None,
            link: Link::Connecting { detail: String::new() },
            status: None,
            view: View::Bridge,
            bridge: BridgeHostState { status: "stopped".into(), ..Default::default() },
            items: Vec::new(),
            cursor: None,
            session_file: None,
            reading: false,
            read_again: false,
            stream: None,
            tool: None,
            bridge_error: None,
            draft: TextEdit::new(""),
            sending: false,
            dialog_edit: TextEdit::new(""),
            captains: HashMap::new(),
            thread: None,
            status_loading: false,
            status_again: false,
            sidebar: PaneState::new(272.0).range(200.0, 420.0),
            inspector: PaneState::new(420.0).range(300.0, 720.0).collapsed(),
            show_tools: false,
            captains_collapsed: false,
            icon_only: false,
        }
    }
}

/// What to tell the user when a `bridge.*` call fails.
pub fn bridge_error_text(e: &crate::client::RpcError) -> String {
    match e.code {
        codes::OFFLINE => "not connected to helmd".into(),
        // helmd from before the bridge host (WP10): it has no bridge.* methods.
        codes::METHOD_NOT_FOUND => {
            "this helmd is older than the app and cannot host the bridge: restart it from a checkout that has the bridge host (helm daemon stop, then helm daemon start)".into()
        }
        _ => e.message.clone(),
    }
}

fn parse<T: DeserializeOwned + Default>(value: Value) -> T {
    serde_json::from_value(value).unwrap_or_default()
}

impl App {
    fn call(&self, method: &str, params: Value, done: impl FnOnce(&mut App, &mut Tx, Reply) + Send + 'static) {
        if let Some(client) = &self.client {
            client.call(method, params, done)
        }
    }

    pub fn connected(&self) -> bool {
        matches!(self.link, Link::Connected { .. })
    }

    // ------------------------------------------------------------------ connection

    pub fn on_link(s: &mut App, tx: &mut Tx, link: Link) {
        let up = matches!(link, Link::Connected { .. });
        s.link = link;
        if !up {
            s.sending = false;
            s.stream = None;
            s.tool = None;
            s.bridge.dialogs.clear();
            return;
        }
        s.bridge_error = None;
        // Live helmd events (history is the bridge transcript's job), then the hosted bridge.
        s.call("events.subscribe", json!({}), |_, _, _| {});
        s.call("bridge.subscribe", json!({}), |s, _, reply| {
            if let Ok(v) = reply
                && let Some(state) = v.get("state")
            {
                s.bridge = parse(state.clone());
            }
        });
        s.call("bridge.open", json!({}), |s, _, reply| match reply {
            Ok(v) => {
                if let Some(state) = v.get("state") {
                    s.bridge = parse(state.clone());
                }
                s.read_bridge();
            }
            Err(e) => s.bridge_error = Some(bridge_error_text(&e)),
        });
        s.refresh_status();
        s.read_bridge();
        if let View::Captain(id) = s.view.clone() {
            s.load_captain(&id);
        }
        let _ = tx;
    }

    pub fn on_notification(s: &mut App, tx: &mut Tx, method: &str, params: Value) {
        match method {
            "event" => {
                let event: HelmEvent = params.get("event").cloned().map(parse).unwrap_or_default();
                s.on_helm_event(&event);
            }
            "bridge.event" => {
                let Some(raw) = params.get("event").cloned() else { return };
                if let Ok(event) = serde_json::from_value::<BridgeEvent>(raw) {
                    s.on_bridge_event(event, tx);
                }
            }
            _ => {}
        }
    }

    fn on_helm_event(&mut self, event: &HelmEvent) {
        // Counts, headlines and needs-you lists come from `status`; one refresh covers a burst.
        self.refresh_status();
        if let (View::Captain(id), Some(captain)) = (&self.view, &event.captain_id)
            && id == captain
        {
            let id = id.clone();
            self.load_captain(&id);
        }
        if let (Some(open), Some(thread)) = (&self.thread, &event.thread_id)
            && &open.id == thread
            && matches!(event.kind.as_str(), "thread.state" | "thread.reply" | "captain.reply")
        {
            let id = open.id.clone();
            self.load_thread(&id);
        }
    }

    fn on_bridge_event(&mut self, event: BridgeEvent, tx: &mut Tx) {
        match event {
            BridgeEvent::State { state } => {
                if state.session_file.is_some() && state.session_file != self.session_file && self.session_file.is_some() {
                    self.cursor = None; // a new session
                }
                if !state.busy {
                    self.tool = None;
                }
                self.bridge = state;
            }
            BridgeEvent::Changed {} => self.read_bridge(),
            BridgeEvent::Stream { text, thinking, done } => {
                let stream = self.stream.get_or_insert_with(Stream::default);
                stream.text = text;
                if let Some(t) = thinking {
                    stream.thinking = t;
                }
                stream.done = done;
                if done {
                    self.read_bridge();
                }
                tx.scroll_to_bottom("transcript");
            }
            BridgeEvent::Tool { name, phase, .. } => {
                self.tool = if phase == "start" { Some(name) } else { None };
            }
            BridgeEvent::Notice { notice } => {
                if !self.bridge.notices.iter().any(|n| n.id == notice.id) {
                    self.bridge.notices.push(notice);
                    tx.scroll_to_bottom("transcript");
                }
            }
            BridgeEvent::Status { key, text } => match text {
                Some(t) => {
                    self.bridge.status_lines.insert(key, t);
                }
                None => {
                    self.bridge.status_lines.remove(&key);
                }
            },
            BridgeEvent::Dialog { dialog } => {
                if !self.bridge.dialogs.iter().any(|d| d.id == dialog.id) {
                    self.dialog_edit = TextEdit::new(dialog.prefill.clone().unwrap_or_default());
                    self.dialog_edit.focused = true;
                    self.bridge.dialogs.push(dialog);
                }
            }
            BridgeEvent::DialogClosed { id } => self.bridge.dialogs.retain(|d| d.id != id),
            BridgeEvent::Unknown => {}
        }
    }

    // ------------------------------------------------------------------ reads

    pub fn refresh_status(&mut self) {
        if self.status_loading {
            self.status_again = true;
            return;
        }
        self.status_loading = true;
        self.call("status", json!({}), |s, _, reply| {
            s.status_loading = false;
            if let Ok(v) = reply {
                s.status = Some(parse(v));
            }
            if std::mem::take(&mut s.status_again) {
                s.refresh_status();
            }
        });
    }

    pub fn read_bridge(&mut self) {
        if self.reading {
            self.read_again = true;
            return;
        }
        self.reading = true;
        let params = match &self.cursor {
            Some(c) => json!({ "sinceEntryId": c }),
            None => json!({ "limit": 300 }),
        };
        let had_cursor = self.cursor.is_some();
        self.call("bridge.read", params, move |s, tx, reply| {
            s.reading = false;
            if let Ok(v) = reply {
                let read: BridgeReadResult = parse(v);
                s.apply_read(read, had_cursor);
                tx.scroll_to_bottom("transcript");
            }
            if std::mem::take(&mut s.read_again) {
                s.read_bridge();
            }
        });
    }

    pub fn apply_read(&mut self, read: BridgeReadResult, had_cursor: bool) {
        let other_session = read.session_file.is_some() && self.session_file.is_some() && read.session_file != self.session_file;
        if !had_cursor || read.reset || other_session {
            self.items = read.items;
        } else {
            for item in read.items {
                if !self.items.iter().any(|i| i.entry_id == item.entry_id) {
                    self.items.push(item);
                }
            }
        }
        if read.session_file.is_some() {
            self.session_file = read.session_file;
        }
        if read.last_entry_id.is_some() {
            self.cursor = read.last_entry_id;
        }
        if self.stream.as_ref().is_some_and(|st| st.done) {
            self.stream = None;
        }
    }

    pub fn load_captain(&mut self, id: &str) {
        let id = id.to_string();
        self.call("captain.get", json!({ "captainId": id }), move |s, _, reply| {
            if let Ok(v) = reply {
                s.captains.insert(id, parse(v));
            }
        });
    }

    pub fn load_thread(&mut self, id: &str) {
        let id = id.to_string();
        self.call("thread.read", json!({ "threadId": id, "transcript": true, "limit": 120 }), move |s, tx, reply| {
            let Some(open) = s.thread.as_mut().filter(|t| t.id == id) else { return };
            match reply {
                Ok(v) => {
                    open.read = Some(parse(v));
                    open.error = None;
                    tx.scroll_to_bottom("thread-transcript");
                }
                Err(e) => open.error = Some(e.message),
            }
        });
    }

    // ------------------------------------------------------------------ actions

    pub fn select(&mut self, view: View) {
        if let View::Captain(id) = &view {
            let id = id.clone();
            self.load_captain(&id);
        }
        if self.view != view {
            self.thread = None;
            self.inspector.set_open(false);
        }
        self.view = view;
    }

    pub fn open_thread(&mut self, id: &str) {
        self.thread = Some(OpenThread { id: id.to_string(), ..Default::default() });
        self.inspector.set_open(true);
        self.load_thread(id);
    }

    pub fn close_thread(&mut self) {
        self.thread = None;
        self.inspector.set_open(false);
    }

    /// What the composer sends: as typed in the bridge; `/to <captain> …` in a captain's pane
    /// (slash commands go as typed everywhere).
    pub fn outgoing(&self, typed: &str) -> String {
        match &self.view {
            View::Captain(id) if !typed.starts_with('/') => format!("/to {id} {typed}"),
            _ => typed.to_string(),
        }
    }

    pub fn submit(&mut self, tx: &mut Tx) {
        let typed = self.draft.text.trim().to_string();
        if typed.is_empty() {
            return;
        }
        if self.client.is_none() || !self.connected() {
            self.bridge_error = Some("not connected to helmd".into());
            return;
        }
        let text = self.outgoing(&typed);
        self.draft.clear();
        self.sending = true;
        self.bridge_error = None;
        let draft = typed.clone();
        self.call("bridge.send", json!({ "text": text }), move |s, _, reply| {
            s.sending = false;
            match reply {
                Ok(_) => s.read_bridge(),
                Err(e) => {
                    if s.draft.text.is_empty() {
                        s.draft = TextEdit::new(draft);
                    }
                    s.bridge_error = Some(bridge_error_text(&e));
                }
            }
        });
        tx.scroll_to_bottom("transcript");
    }

    pub fn abort(&mut self) {
        self.call("bridge.abort", json!({}), |_, _, _| {});
    }

    pub fn new_session(&mut self) {
        self.call("bridge.new", json!({}), |s, _, reply| match reply {
            Ok(v) if v.get("switched").and_then(Value::as_bool) == Some(true) => {
                s.cursor = None;
                s.items.clear();
                s.read_bridge();
            }
            Ok(_) => {}
            Err(e) => s.bridge_error = Some(bridge_error_text(&e)),
        });
    }

    pub fn retry_bridge(&mut self) {
        self.bridge_error = None;
        self.call("bridge.open", json!({}), |s, _, reply| match reply {
            Ok(v) => {
                if let Some(state) = v.get("state") {
                    s.bridge = parse(state.clone());
                }
                s.read_bridge();
            }
            Err(e) => s.bridge_error = Some(bridge_error_text(&e)),
        });
    }

    pub fn answer(&mut self, dialog: &BridgeDialog, answer: Value) {
        let id = dialog.id.clone();
        self.bridge.dialogs.retain(|d| d.id != id);
        self.call("bridge.respond", json!({ "dialogId": id, "answer": answer }), |_, _, _| {});
    }

    pub fn stop_thread(&mut self, id: &str) {
        self.call("thread.stop", json!({ "threadId": id }), |s, _, _| s.refresh_status());
    }

    // ------------------------------------------------------------------ derived

    /// Transcript items and host notices in time order (ISO timestamps sort as text).
    pub fn timeline(&self) -> Vec<Entry<'_>> {
        let mut out: Vec<Entry<'_>> = self.items.iter().map(Entry::Item).collect();
        let first = self.items.first().map(|i| i.timestamp.as_str()).unwrap_or("");
        for notice in &self.bridge.notices {
            if notice.time.as_str() >= first {
                out.push(Entry::Notice(notice));
            }
        }
        out.sort_by(|a, b| a.time().cmp(b.time()));
        out
    }
}

pub enum Entry<'a> {
    Item(&'a BridgeItem),
    Notice(&'a BridgeNotice),
}

impl Entry<'_> {
    pub fn time(&self) -> &str {
        match self {
            Entry::Item(i) => &i.timestamp,
            Entry::Notice(n) => &n.time,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn item(id: &str, t: &str) -> BridgeItem {
        BridgeItem { entry_id: id.into(), timestamp: t.into(), role: "user".into(), text: id.into(), ..Default::default() }
    }

    #[test]
    fn reads_append_from_the_cursor_and_replace_on_reset() {
        let mut s = App::default();
        s.apply_read(
            BridgeReadResult {
                items: vec![item("a", "1"), item("b", "2")],
                last_entry_id: Some("b".into()),
                session_file: Some("f".into()),
                ..Default::default()
            },
            false,
        );
        s.apply_read(
            BridgeReadResult {
                items: vec![item("b", "2"), item("c", "3")],
                last_entry_id: Some("c".into()),
                session_file: Some("f".into()),
                ..Default::default()
            },
            true,
        );
        assert_eq!(s.items.iter().map(|i| i.entry_id.as_str()).collect::<Vec<_>>(), ["a", "b", "c"]);
        assert_eq!(s.cursor.as_deref(), Some("c"));
        s.apply_read(
            BridgeReadResult { items: vec![item("x", "9")], last_entry_id: Some("x".into()), session_file: Some("g".into()), ..Default::default() },
            true,
        );
        assert_eq!(s.items.len(), 1, "another session replaces the transcript");
    }

    #[test]
    fn an_old_helmd_is_named_as_such() {
        let e = crate::client::RpcError { code: codes::METHOD_NOT_FOUND, message: "unknown method bridge.open".into() };
        assert!(bridge_error_text(&e).contains("older than the app"));
    }

    #[test]
    fn a_captain_pane_sends_through_to() {
        let mut s = App::default();
        assert_eq!(s.outgoing("hello"), "hello");
        s.view = View::Captain("board".into());
        assert_eq!(s.outgoing("fix the test"), "/to board fix the test");
        assert_eq!(s.outgoing("/digest"), "/digest");
    }

    #[test]
    fn notices_interleave_by_time() {
        let mut s = App { items: vec![item("a", "2026-01-01T00:00:01Z"), item("b", "2026-01-01T00:00:03Z")], ..Default::default() };
        s.bridge.notices =
            vec![BridgeNotice { id: "n".into(), level: "info".into(), text: "2 captains".into(), time: "2026-01-01T00:00:02Z".into() }];
        let order: Vec<&str> = s
            .timeline()
            .iter()
            .map(|e| match e {
                Entry::Item(i) => i.entry_id.as_str(),
                Entry::Notice(_) => "n",
            })
            .collect();
        assert_eq!(order, ["a", "n", "b"]);
    }
}
