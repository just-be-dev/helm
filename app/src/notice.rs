//! Short notes about what the user just did ("Sent to Board."), and failures they should see.
//!
//! A [`Notice`] is one line of small text with a × to dismiss it, never a card. A success note
//! is transient: it goes after [`SHOW_SECS`] on the frame clock, or at the user's next action
//! (sending a message, opening an item, switching views). An error stays until dismissed. A
//! place holds at most one (`Option<Notice>`), so a new note replaces the last instead of
//! stacking.
//!
//! The timer follows Rune's timed-state pattern (`Tx::wake_at`): a success note gets its
//! deadline at the first frame that shows it (the app's `poll`, which knows the clock), the
//! poll asks to be woken then, and drops the note once the clock reaches it. Headless runs step
//! the clock virtually, so scenes and tests run the same.
//!
//! Places: `App::notice` (the line above the composer: needs-you answers) and the artifact
//! panel's comment bar (`annotate::Notes::sent_note`: comments sent).

use rune::{El, Tx, row, text};
use rune_kit::{ControlSize, IconButton, IconButtonVariant, Kit, glyphs};

use crate::state::App;

/// Seconds a success note shows.
pub const SHOW_SECS: f64 = 4.5;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Level {
    /// Something worked: transient.
    Success,
    /// Something did not: stays until dismissed.
    Error,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Notice {
    pub text: String,
    pub level: Level,
    /// When a success note goes, on the frame clock (set by the first poll that sees it).
    pub due: Option<f64>,
}

impl Notice {
    pub fn success(text: impl Into<String>) -> Self {
        Notice { text: text.into(), level: Level::Success, due: None }
    }

    pub fn error(text: impl Into<String>) -> Self {
        Notice { text: text.into(), level: Level::Error, due: None }
    }

    pub fn is_error(&self) -> bool {
        self.level == Level::Error
    }
}

/// Step one place's note on the frame clock: start a success note's timer, ask to be woken when
/// it is due, and drop it then. True when it dropped one.
pub fn tick(slot: &mut Option<Notice>, now: f64, tx: &mut Tx) -> bool {
    let Some(n) = slot.as_mut().filter(|n| n.level == Level::Success) else { return false };
    let due = *n.due.get_or_insert(now + SHOW_SECS);
    if now + 1e-3 >= due {
        *slot = None;
        return true;
    }
    tx.wake_at(due);
    false
}

/// The user did something else: a success note has done its job. Errors stay.
pub fn clear_success(slot: &mut Option<Notice>) {
    if slot.as_ref().is_some_and(|n| n.level == Level::Success) {
        *slot = None;
    }
}

/// The app's `poll`: every place's note.
pub fn poll(s: &mut App, now: f64, tx: &mut Tx) -> bool {
    let mut changed = tick(&mut s.notice, now, tx);
    if let Some(p) = s.artifacts.panel.as_mut() {
        changed |= tick(&mut p.notes.sent_note, now, tx);
    }
    changed
}

impl App {
    /// Show a note above the composer, replacing the last one.
    pub fn set_notice(&mut self, n: Notice) {
        self.notice = Some(n);
    }

    pub fn dismiss_notice(&mut self) {
        self.notice = None;
    }

    /// The user's next action: a success note above the composer goes.
    pub fn acted(&mut self) {
        clear_success(&mut self.notice);
    }
}

/// One note as a line: ✓ or ! in its color, the text, and a × that runs `dismiss`.
pub fn line(k: &Kit, key: &str, n: &Notice, dismiss: impl Fn(&mut App) + 'static) -> El {
    let (mark, ink, words) = match n.level {
        Level::Success => ("✓", k.c.success.icon, k.c.text_muted),
        Level::Error => ("!", k.c.danger.icon, k.c.danger.icon),
    };
    let close = IconButton::new(&glyphs::CLOSE)
        .variant(IconButtonVariant::GhostMuted)
        .control_size(ControlSize::Mini)
        .label("Dismiss")
        .help("Dismiss")
        .on_press(dismiss)
        .build(k)
        .key(format!("{key}-dismiss"));
    row()
        .key(key.to_string())
        .role("status")
        .label(n.text.clone())
        .gap(6.0)
        .center_y()
        .min_w(0.0)
        .shrink()
        .child(text(mark).font(k.ty.small_medium).color(ink))
        .child(text(n.text.clone()).font(k.ty.small).color(words).truncate().shrink())
        .child(close)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn success_clears_after_the_timeout() {
        let mut tx = Tx::default();
        let mut slot = Some(Notice::success("Sent to Board."));
        assert!(!tick(&mut slot, 10.0, &mut tx), "the first frame starts the timer");
        assert_eq!(slot.as_ref().and_then(|n| n.due), Some(10.0 + SHOW_SECS));
        assert!(!tick(&mut slot, 12.0, &mut tx));
        assert!(slot.is_some(), "still showing before the deadline");
        assert!(tick(&mut slot, 10.0 + SHOW_SECS, &mut tx));
        assert!(slot.is_none());
    }

    #[test]
    fn success_clears_on_the_next_action_errors_stay() {
        let mut s = App::default();
        s.set_notice(Notice::success("Sent to Board."));
        s.acted();
        assert!(s.notice.is_none());

        s.set_notice(Notice::error("That item was resolved by its captain."));
        s.acted();
        let mut tx = Tx::default();
        for now in [0.0, 5.0, 60.0, 3600.0] {
            assert!(!tick(&mut s.notice, now, &mut tx));
        }
        assert!(s.notice.as_ref().is_some_and(Notice::is_error), "an error stays until dismissed");
        s.dismiss_notice();
        assert!(s.notice.is_none());
    }

    #[test]
    fn a_new_note_replaces_the_last() {
        let mut s = App::default();
        s.set_notice(Notice::success("Sent to Board."));
        s.set_notice(Notice::success("Sent to Docs."));
        assert_eq!(s.notice.as_ref().map(|n| n.text.as_str()), Some("Sent to Docs."));
    }
}
