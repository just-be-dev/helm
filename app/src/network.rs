//! "Retry now" while helmd is offline (docs/DESIGN.md "Offline"): the footer's refresh button next
//! to "Offline: waiting for the network", and the inspector's Retry now on a thread that waits for
//! the network. Both call `network.retry`: helmd checks at once instead of on its backoff and, when
//! the network answers, resumes the waiting threads without their resume backoff.
//!
//! While the call runs the footer line says "Offline: checking the network…" with a spinner. A check that finds the network
//! still down leaves one faint line under the offline line ("Checked: still offline"), shown while
//! that same offline spell lasts. When it is back, `network.changed` (and the reply) clear the
//! offline line, so there is nothing more to say.

use rune::{El, Icon, col, row, text};
use rune_kit::{ControlSize, IconButton, IconButtonVariant, Kit, Spinner};
use serde_json::{Value, json};

use crate::protocol::NetworkStatus;
use crate::state::App;
use crate::ui;

/// A circular arrow: check again.
pub(crate) static REFRESH: Icon = Icon {
    name: "helm-refresh",
    view: 16.0,
    body: r#"<path d="M12.46 9.62A4.75 4.75 0 1 1 11.36 4.64" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" fill="none"/><path d="M11.9 2.3V5H9.2" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
};

/// The retry in flight, and what the last one found.
#[derive(Default)]
pub struct Retry {
    /// A `network.retry` call is out.
    pub checking: bool,
    /// The last retry's outcome, for the offline spell it ran in (`NetworkStatus.since`).
    pub note: Option<Note>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Note {
    /// `since` of the offline status the check ran against: the note shows only while it lasts.
    pub since: String,
    pub text: String,
    /// The details (the probe's error), for the tooltip.
    pub help: String,
    /// helmd could not run the check (not a "still offline").
    pub error: bool,
}

/// What a `network.retry` reply says, for the note: (still offline, its error) or online.
fn outcome(value: &Value) -> Option<(NetworkStatus, usize)> {
    let network: NetworkStatus = serde_json::from_value(value.get("network")?.clone()).ok()?;
    let resumed = value.get("resumed").and_then(Value::as_array).map_or(0, Vec::len);
    Some((network, resumed))
}

impl App {
    /// The retry button (`thread`: the inspector's Retry now on one thread).
    pub fn retry_network(&mut self, thread: Option<String>) {
        if self.network_retry.checking {
            return;
        }
        let since = self.offline().map(|n| n.since.clone()).unwrap_or_default();
        self.network_retry.checking = true;
        self.network_retry.note = None;
        let params = match &thread {
            Some(id) => json!({ "threadId": id }),
            None => json!({}),
        };
        self.call("network.retry", params, move |s, _, reply| {
            s.network_retry.checking = false;
            let note = match reply.as_ref().ok().and_then(outcome) {
                Some((network, resumed)) => {
                    let online = !network.offline();
                    if let Some(st) = s.status.as_mut() {
                        st.daemon.network = Some(network.clone());
                    }
                    if online {
                        if resumed > 0 || thread.is_some() {
                            s.refresh_status();
                        }
                        None
                    } else {
                        let help = network.error.clone().unwrap_or_else(|| "The network did not answer.".into());
                        Some(Note { since: network.since.clone(), text: "Checked: still offline".into(), help, error: false })
                    }
                }
                None => {
                    let why = match &reply {
                        Err(e) => e.message.clone(),
                        Ok(_) => "unexpected reply".into(),
                    };
                    Some(Note { since: since.clone(), text: "Could not check the network".into(), help: why, error: true })
                }
            };
            s.network_retry.note = note;
        });
    }

    /// The last retry's note, while the offline spell it ran in lasts.
    pub fn network_note(&self) -> Option<&Note> {
        let n = self.offline()?;
        self.network_retry.note.as_ref().filter(|note| note.since == n.since)
    }
}

/// The footer's offline block: the line, the refresh button (or "Checking…"), and the last
/// check's note. `None` while online.
pub fn footer(s: &App, k: &Kit) -> Option<El> {
    let n = s.offline()?;
    let mut help = "Helm checks again with backoff; held messages and stopped runs go on when the network is back.".to_string();
    if let Some(e) = &n.error {
        help = format!("{e}\n{help}");
    }
    let checking = s.network_retry.checking;
    let words = if checking { "Offline: checking the network…" } else { "Offline: waiting for the network" };
    let mut line = row()
        .w_full()
        .gap(4.0)
        .center_y()
        .child(text(words).key("network-offline").font(k.ty.small).color(k.c.warning.icon).help(help).truncate().grow(1.0).shrink());
    line = if checking {
        // Where the button was, so nothing moves: the spinner (the line says "checking").
        line.child(
            row().key("network-checking").w(24.0).h(24.0).center_y().justify_center().child(Spinner::new().size(10.0).color(k.c.icon_muted).build(k)),
        )
    } else {
        line.child(
            IconButton::new(&REFRESH)
                .variant(IconButtonVariant::GhostMuted)
                .control_size(ControlSize::Small)
                .label("Retry now")
                .help("Check the network now and resume what waits for it")
                .on_press(|s: &mut App| s.retry_network(None))
                .build(k)
                .key("network-retry"),
        )
    };
    let mut c = col().w_full().gap(2.0).child(line);
    if let Some(note) = s.network_note() {
        let ink = if note.error { k.c.danger.icon } else { k.c.text_faint };
        c = c.child(ui::para(text(note.text.clone()).key("network-note").font(k.ty.small).color(ink).help(note.help.clone())));
    }
    Some(c)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn offline(s: &mut App) {
        crate::sample::no_network_captain(s);
    }

    fn answer(s: &mut App, reply: crate::client::Reply) -> (String, Value) {
        let (method, params, done) = s.calls.borrow_mut().pop().expect("a call");
        let mut tx = rune::Tx::default();
        done(s, &mut tx, reply);
        (method, params)
    }

    #[test]
    fn still_offline_leaves_a_note_for_this_offline_spell() {
        let mut s = App::default();
        offline(&mut s);
        let since = s.offline().unwrap().since.clone();
        s.retry_network(None);
        assert!(s.network_retry.checking);
        s.retry_network(None);
        assert_eq!(s.calls.borrow().len(), 1, "one check at a time");
        let reply = json!({ "network": { "state": "offline", "since": since, "error": "getaddrinfo ENOTFOUND api.anthropic.com" }, "resumed": [] });
        let (method, params) = answer(&mut s, Ok(reply));
        assert_eq!(method, "network.retry");
        assert_eq!(params, json!({}));
        assert!(!s.network_retry.checking);
        let note = s.network_note().expect("a note");
        assert_eq!(note.text, "Checked: still offline");
        assert!(note.help.contains("ENOTFOUND"));
        // A later offline spell does not show the old note.
        s.status.as_mut().unwrap().daemon.network.as_mut().unwrap().since = "2026-11-24T18:00:00Z".into();
        assert!(s.network_note().is_none());
    }

    #[test]
    fn back_online_clears_the_offline_line() {
        let mut s = App::default();
        offline(&mut s);
        s.retry_network(Some("board-3".into()));
        let reply = json!({ "network": { "state": "online", "since": "2026-11-24T17:45:00Z" }, "resumed": ["board-3"] });
        let (_, params) = answer(&mut s, Ok(reply));
        assert_eq!(params, json!({ "threadId": "board-3" }));
        assert!(s.offline().is_none());
        assert!(s.network_note().is_none());
    }

    #[test]
    fn a_failed_call_says_so() {
        let mut s = App::default();
        offline(&mut s);
        s.retry_network(None);
        answer(&mut s, Err(crate::client::RpcError { code: -1, message: "not connected to helmd".into() }));
        let note = s.network_note().expect("a note");
        assert!(note.error);
        assert_eq!(note.help, "not connected to helmd");
    }
}
