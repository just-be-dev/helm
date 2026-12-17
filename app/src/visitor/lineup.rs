//! Who is on screen: the needs-you visitor's trigger and line-up rules, without windows or time
//! sources, so they are tested directly.
//!
//! An open needs-you item (no answer, not parked) that was not seen yet is *held* when it
//! arrives. It is *admitted* (it gets a character, or a place behind the +N pill) once Helm.app
//! is not frontmost, the setting is on, and it has been open for [`DEBOUNCE_MS`] (an item answered
//! at once never shows). Admitted items keep their arrival order: the first [`SLOTS`] have
//! characters, the rest are counted by the pill. An item leaves the line when it is answered or
//! parked anywhere, or dismissed; dismissed and opened items count as seen and never come back.
//! The first status of the process only learns the open items (as the banners do), so a relaunch
//! does not march every old item in again.

use std::collections::HashSet;

use crate::avatar::Spec;

/// Characters on screen at most; more show as a +N pill.
pub const SLOTS: usize = 3;
/// An item waits this long before it brings a character.
pub const DEBOUNCE_MS: i64 = 2_000;

/// One open needs-you item, as a visitor shows it.
#[derive(Clone, Debug, PartialEq)]
pub struct Need {
    pub agent_id: String,
    pub item_id: String,
    /// The agent's display name, for the bubble.
    pub agent: String,
    pub text: String,
    pub spec: Spec,
}

impl Need {
    pub fn key(&self) -> String {
        key(&self.agent_id, &self.item_id)
    }
}

pub fn key(agent_id: &str, item_id: &str) -> String {
    format!("{agent_id}\u{0}{item_id}")
}

#[derive(Default)]
pub struct Lineup {
    /// The "Visitors on screen" setting.
    pub on: bool,
    primed: bool,
    seen: HashSet<String>,
    /// Arrived, waiting for the debounce or for Helm to leave the front: (item, when it arrived).
    held: Vec<(Need, i64)>,
    /// On screen or behind the pill, in arrival order.
    admitted: Vec<Need>,
}

/// What the screen should show.
#[derive(Clone, Debug, PartialEq, Default)]
pub struct Shown {
    pub slots: Vec<Need>,
    /// Admitted items beyond the slots, and the oldest of them (the pill opens it).
    pub more: usize,
    pub oldest_more: Option<Need>,
}

impl Lineup {
    pub fn new(on: bool) -> Lineup {
        Lineup { on, ..Default::default() }
    }

    /// A new status: `open` lists every open, unparked item, `parked` the keys of parked ones
    /// (seen: they never come, not on unpark either, as with the banners). The first call only
    /// learns the open items.
    pub fn status(&mut self, open: Vec<Need>, parked: Vec<String>, now_ms: i64) {
        self.seen.extend(parked);
        let keys: HashSet<String> = open.iter().map(Need::key).collect();
        self.held.retain(|(n, _)| keys.contains(&n.key()));
        self.admitted.retain(|n| keys.contains(&n.key()));
        if !std::mem::replace(&mut self.primed, true) {
            self.seen.extend(keys);
            return;
        }
        for need in open {
            let k = need.key();
            if self.seen.contains(&k) {
                continue;
            }
            // A known item takes the newest text and costume.
            if let Some(n) = self.admitted.iter_mut().find(|n| n.key() == k) {
                *n = need;
            } else if let Some((n, _)) = self.held.iter_mut().find(|(n, _)| n.key() == k) {
                *n = need;
            } else {
                self.held.push((need, now_ms));
            }
        }
    }

    /// Admit the held items that may show now. Returns when the next held item is due, if one
    /// waits only for the debounce.
    pub fn admit(&mut self, frontmost: bool, now_ms: i64) -> Option<i64> {
        if !self.on || frontmost {
            return None;
        }
        let (due, wait): (Vec<_>, Vec<_>) = std::mem::take(&mut self.held).into_iter().partition(|(_, at)| now_ms - at >= DEBOUNCE_MS);
        self.admitted.extend(due.into_iter().map(|(n, _)| n));
        self.held = wait;
        self.held.iter().map(|(_, at)| at + DEBOUNCE_MS).min()
    }

    /// The user opened the item in Helm: a held one never comes; one on screen stays (it leaves
    /// when answered or dismissed, so a click cannot lose the reminder).
    pub fn opened(&mut self, key: &str) {
        if self.held.iter().any(|(n, _)| n.key() == key) {
            self.seen.insert(key.to_string());
            self.held.retain(|(n, _)| n.key() != key);
        }
    }

    /// The user dismissed its character (or the pill's oldest): it leaves and never comes back.
    pub fn dismiss(&mut self, key: &str) {
        self.seen.insert(key.to_string());
        self.held.retain(|(n, _)| n.key() != key);
        self.admitted.retain(|n| n.key() != key);
    }

    /// The setting changed. Off: everyone leaves and counts as seen.
    pub fn set_on(&mut self, on: bool) {
        self.on = on;
        if !on {
            self.seen.extend(self.held.drain(..).map(|(n, _)| n.key()));
            self.seen.extend(self.admitted.drain(..).map(|n| n.key()));
        }
    }

    pub fn shown(&self) -> Shown {
        let slots: Vec<Need> = self.admitted.iter().take(SLOTS).cloned().collect();
        let rest = &self.admitted[slots.len()..];
        Shown { slots, more: rest.len(), oldest_more: rest.first().cloned() }
    }

    pub fn find(&self, key: &str) -> Option<&Need> {
        self.admitted.iter().find(|n| n.key() == key)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn need(agent: &str, item: &str) -> Need {
        Need { agent_id: agent.into(), item_id: item.into(), agent: agent.into(), text: format!("{item}?"), spec: Spec::named(agent) }
    }

    fn keys(s: &Shown) -> Vec<String> {
        s.slots.iter().map(|n| n.item_id.clone()).collect()
    }

    /// A line-up past its first status, with `items` arrived at 0 and the debounce over.
    fn started(items: &[&str]) -> Lineup {
        let mut l = Lineup::new(true);
        l.status(vec![], vec![], 0);
        l.status(items.iter().map(|i| need("warp", i)).collect(), vec![], 0);
        l.admit(false, DEBOUNCE_MS);
        l
    }

    #[test]
    fn the_first_status_only_learns_the_open_items() {
        let mut l = Lineup::new(true);
        l.status(vec![need("warp", "a")], vec![], 0);
        assert_eq!(l.admit(false, 10_000), None);
        assert!(l.shown().slots.is_empty());
        l.status(vec![need("warp", "a"), need("warp", "b")], vec![], 10_000);
        l.admit(false, 20_000);
        assert_eq!(keys(&l.shown()), ["b"]);
    }

    #[test]
    fn a_new_item_waits_for_the_debounce() {
        let mut l = Lineup::new(true);
        l.status(vec![], vec![], 0);
        l.status(vec![need("warp", "a")], vec![], 1_000);
        assert_eq!(l.admit(false, 1_500), Some(1_000 + DEBOUNCE_MS));
        assert!(l.shown().slots.is_empty());
        // Answered within the debounce: it never shows.
        l.status(vec![], vec![], 2_000);
        assert_eq!(l.admit(false, 5_000), None);
        assert!(l.shown().slots.is_empty());
    }

    #[test]
    fn parked_items_never_come() {
        // Parked while on screen: it leaves.
        let mut l = started(&["a", "b"]);
        assert_eq!(keys(&l.shown()), ["a", "b"]);
        l.status(vec![need("warp", "b")], vec![key("warp", "a")], 9_000);
        assert_eq!(keys(&l.shown()), ["b"]);
        // Unparked later: not again.
        l.status(vec![need("warp", "a"), need("warp", "b")], vec![], 10_000);
        l.admit(false, 20_000);
        assert_eq!(keys(&l.shown()), ["b"]);
        // Parked as it arrives: never.
        l.status(vec![need("warp", "b")], vec![key("warp", "c")], 11_000);
        l.admit(false, 20_000);
        assert_eq!(keys(&l.shown()), ["b"]);
    }

    #[test]
    fn held_while_helm_is_frontmost_and_seen_when_opened_there() {
        let mut l = Lineup::new(true);
        l.status(vec![], vec![], 0);
        l.status(vec![need("warp", "a"), need("warp", "b")], vec![], 0);
        assert_eq!(l.admit(true, 9_000), None);
        assert!(l.shown().slots.is_empty());
        // Opened in Helm while in front: seen, it never walks in.
        l.opened(&key("warp", "a"));
        // Helm goes to the back: the other one walks in.
        l.admit(false, 9_500);
        assert_eq!(keys(&l.shown()), ["b"]);
        // Opening one on screen keeps it there.
        l.opened(&key("warp", "b"));
        assert_eq!(keys(&l.shown()), ["b"]);
    }

    #[test]
    fn the_setting_off_shows_nobody_and_clears_the_line() {
        let mut l = Lineup::new(false);
        l.status(vec![], vec![], 0);
        l.status(vec![need("warp", "a")], vec![], 0);
        assert_eq!(l.admit(false, 9_000), None);
        assert!(l.shown().slots.is_empty());
        let mut l = started(&["a", "b"]);
        l.set_on(false);
        assert!(l.shown().slots.is_empty());
        // Back on: those stay seen; a new one comes.
        l.set_on(true);
        l.status(vec![need("warp", "a"), need("warp", "b"), need("warp", "c")], vec![], 9_000);
        l.admit(false, 20_000);
        assert_eq!(keys(&l.shown()), ["c"]);
    }

    #[test]
    fn three_in_line_then_a_pill() {
        let l = started(&["a", "b", "c", "d", "e"]);
        let s = l.shown();
        assert_eq!(keys(&s), ["a", "b", "c"]);
        assert_eq!(s.more, 2);
        assert_eq!(s.oldest_more.map(|n| n.item_id), Some("d".into()));
    }

    #[test]
    fn leaving_moves_the_line_up() {
        let mut l = started(&["a", "b", "c", "d"]);
        // "a" is answered: "b" and "c" move towards the corner and "d" gets a character.
        l.status(["b", "c", "d"].iter().map(|i| need("warp", i)).collect(), vec![], 9_000);
        let s = l.shown();
        assert_eq!(keys(&s), ["b", "c", "d"]);
        assert_eq!(s.more, 0);
        // "c" is dismissed: it never comes back, though still open.
        l.dismiss(&key("warp", "c"));
        l.status(["b", "c", "d"].iter().map(|i| need("warp", i)).collect(), vec![], 10_000);
        l.admit(false, 20_000);
        assert_eq!(keys(&l.shown()), ["b", "d"]);
    }
}
