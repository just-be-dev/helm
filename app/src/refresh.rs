//! ⌘R (View › Reload): reload the window, as a browser's refresh does, without restarting the app.
//!
//! The app drops its connection to helmd (`Client::reconnect`), and once the client is connected
//! again it throws away everything it learned from helmd (captains, digests, the open thread's
//! transcript, the Dispatch session and feed, needs-you history, costs, recent work, artifacts and
//! output lists) and fetches it all anew through the ordinary (re)connect path (`App::on_link`).
//! Kept, as a browser keeps the address and the form fields: the view (Dispatch, a captain, a
//! settings or costs page), the open thread or artifact panel, the panes, the feed/Transcript
//! toggle, the tool-call toggle, and every draft (the composer's text, selection and images, the
//! needs-you answer panel, the Settings fields). Images decoded from helmd's attachment store stay
//! cached: they are content-addressed and never change.
//!
//! A full relaunch (`reload.rs`) would do the same but costs a new window, a font and GPU start and
//! a round trip of the drafts through disk; reconnecting reuses the path every helmd restart takes.
//!
//! It refuses while a message is being sent (a short note says why) and when helmd is not
//! connected (the note says helmd isn't reachable; the client keeps trying as always). The footer
//! shows "Reloading…" until the client is back, and an error note if helmd went away meanwhile.

use crate::client::Link;
use crate::state::{App, OpenThread};

/// The reload in progress, and the last note about one (`App::refresh`).
#[derive(Default)]
pub struct Refresh {
    /// ⌘R dropped the connection; the next `Connected` resets and refetches.
    pub pending: bool,
    /// Why the last ⌘R did not reload: shown in the footer while it is still true.
    pub note: Option<Note>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Note {
    /// A message was being sent (shown until it is sent).
    Sending,
    /// helmd isn't reachable (shown until it is connected again).
    Unreachable(String),
}

/// What the footer says about a reload, if anything: (text, is an error).
pub fn footer_note(s: &App) -> Option<(String, bool)> {
    if s.refresh.pending {
        return Some(("Reloading…".into(), false));
    }
    match &s.refresh.note {
        Some(Note::Sending) if s.sending => Some(("Not reloaded: a message is being sent. Press ⌘R again once it is sent.".into(), false)),
        Some(Note::Unreachable(why)) if !s.connected() => Some((format!("Could not reload: helmd isn't reachable{why}."), true)),
        _ => None,
    }
}

impl App {
    /// ⌘R or View › Reload.
    pub fn reload_window(&mut self) {
        if self.refresh.pending {
            return;
        }
        if self.sending {
            self.refresh.note = Some(Note::Sending);
            return;
        }
        if !self.connected() {
            self.refresh.note = Some(Note::Unreachable(String::new()));
            // A failed start: try again, as the footer's Retry button does.
            if let (Some(c), Link::Failed { .. }) = (&self.client, &self.link) {
                c.retry();
            }
            return;
        }
        self.refresh.note = None;
        self.refresh.pending = true;
        if let Some(c) = &self.client {
            c.reconnect();
        }
    }

    /// The link changed while a reload waits: helmd stopped or failed to start (error note), or it
    /// is back (reset, then `on_link` refetches as on any reconnect). True when it reset.
    pub fn on_reload_link(&mut self, link: &Link) -> bool {
        if !self.refresh.pending {
            return false;
        }
        match link {
            Link::Connected { .. } => {
                self.reset_for_reload();
                true
            }
            Link::Connecting { .. } => false,
            Link::Stopped => {
                self.refresh = Refresh { pending: false, note: Some(Note::Unreachable(" (it is stopped)".into())) };
                false
            }
            Link::Failed { error, .. } => {
                self.refresh = Refresh { pending: false, note: Some(Note::Unreachable(format!(" ({error})"))) };
                false
            }
        }
    }

    /// Drop all that came from helmd; keep the view, the panes, the toggles and the drafts.
    pub fn reset_for_reload(&mut self) {
        let old = std::mem::take(self);
        let s = self;
        s.client = old.client;
        s.link = old.link;
        s.view = old.view;
        s.thread = old.thread.map(|t| OpenThread { id: t.id, limit: t.limit, toggled: t.toggled, ..Default::default() });
        s.sidebar = old.sidebar;
        s.inspector = old.inspector;
        s.win_w = old.win_w;
        s.show_tools = old.show_tools;
        s.captains_collapsed = old.captains_collapsed;
        s.icon_only = old.icon_only;
        s.feed.transcript = old.feed.transcript;
        // Drafts.
        s.draft = old.draft;
        s.dialog_edit = old.dialog_edit;
        s.attachments = old.attachments;
        s.need = old.need;
        // Settings pages hold typed fields; their data is fetched again on connect (`refetch_panels`).
        s.settings = old.settings;
        s.charters = old.charters;
        s.captain_settings = old.captain_settings;
        s.costs.range = old.costs.range;
        // Content-addressed images, the image open larger, and the relaunch watcher's state.
        s.media = old.media;
        s.viewing = old.viewing;
        s.lightbox = old.lightbox;
        s.reload = old.reload;
        // The artifact panel stays open and is read again below; the lists are fetched anew.
        s.artifacts.show_all = old.artifacts.show_all;
        s.artifacts.files_open = old.artifacts.files_open;
        // The expanded document stays expanded (`fullscreen.rs`).
        s.artifacts.full.on = old.artifacts.full.on;
        if let Some(panel) = old.artifacts.panel {
            match (panel.target, panel.file) {
                (Some(target), _) => s.open_artifact(target),
                (None, Some(file)) => s.open_output("", &file),
                (None, None) => {}
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use crate::state::{App, View};
    use rune::{Key, KeyEvent, Mods, Tx};

    fn cmd_r() -> KeyEvent {
        KeyEvent { key: Key::Command('r'), mods: Mods { cmd: true, ..Mods::default() } }
    }

    fn connected() -> crate::client::Link {
        crate::client::Link::Connected { daemon: Box::default() }
    }

    #[test]
    fn cmd_r_reloads_and_keeps_the_view_drafts_and_toggles() {
        let mut s = App::default();
        let mut tx = Tx::default();
        App::on_link(&mut s, &mut tx, connected());
        s.view = View::Captain("board".into());
        s.open_thread("helm-7");
        s.feed.transcript = true;
        s.show_tools = true;
        s.draft = rune::TextEdit::new("half a thought");
        s.draft.set_selection(2, 6);
        s.need = Some(crate::needs::Panel::new("board", "n1"));
        let mut png = b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR\0\0\0\x04\0\0\0\x03".to_vec();
        png.extend([8, 6, 0, 0, 0]);
        s.attachments.add("shot.png", std::sync::Arc::from(png), Some((4, 3)), None).unwrap();
        // What came from helmd, to be dropped.
        s.captains.insert("board".into(), Default::default());
        s.notice = Some(crate::notice::Notice::success("Sent to Board."));

        assert!(crate::on_key(&mut s, &cmd_r(), &mut tx), "⌘R is taken");
        assert_eq!(crate::refresh::footer_note(&s), Some(("Reloading…".into(), false)));
        // The old connection drops, the new one comes up.
        App::on_link(&mut s, &mut tx, crate::client::Link::Connecting { detail: "helmd closed the connection".into() });
        App::on_link(&mut s, &mut tx, connected());

        assert!(!s.refresh.pending);
        assert_eq!(crate::refresh::footer_note(&s), None);
        assert_eq!(s.view, View::Captain("board".into()));
        assert_eq!(s.thread.as_ref().map(|t| t.id.as_str()), Some("helm-7"));
        assert!(s.feed.transcript && s.show_tools);
        assert_eq!(s.draft.text, "half a thought");
        assert_eq!((s.draft.anchor, s.draft.focus), (2, 6));
        assert_eq!(s.need.as_ref().map(|p| p.item_id.as_str()), Some("n1"));
        assert_eq!(s.attachments.len(), 1);
        assert!(s.captains.is_empty(), "caches are dropped");
        assert!(s.notice.is_none());
    }

    #[test]
    fn cmd_r_refuses_while_sending_or_offline() {
        let mut s = App::default();
        let mut tx = Tx::default();
        assert!(crate::on_key(&mut s, &cmd_r(), &mut tx));
        assert!(!s.refresh.pending);
        assert!(crate::refresh::footer_note(&s).is_some_and(|(n, err)| err && n.contains("helmd isn't reachable")));

        App::on_link(&mut s, &mut tx, connected());
        s.sending = true;
        assert!(crate::on_key(&mut s, &cmd_r(), &mut tx));
        assert!(!s.refresh.pending);
        assert!(crate::refresh::footer_note(&s).is_some_and(|(n, _)| n.contains("being sent")));
        // Once it is sent, the note goes.
        s.sending = false;
        assert_eq!(crate::refresh::footer_note(&s), None);
    }

    #[test]
    fn a_reload_that_finds_helmd_gone_says_so() {
        let mut s = App::default();
        let mut tx = Tx::default();
        App::on_link(&mut s, &mut tx, connected());
        s.reload_window();
        assert!(s.refresh.pending);
        App::on_link(&mut s, &mut tx, crate::client::Link::Stopped);
        assert!(!s.refresh.pending);
        assert!(crate::refresh::footer_note(&s).is_some_and(|(n, err)| err && n.contains("isn't reachable")));
    }

    #[test]
    fn shift_cmd_r_is_not_reload() {
        let mut s = App::default();
        let ev = KeyEvent { key: Key::Command('r'), mods: Mods { cmd: true, shift: true, ..Mods::default() } };
        assert!(!crate::on_key(&mut s, &ev, &mut Tx::default()));
    }
}
