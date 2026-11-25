//! What captains need from the user (needs-you items) and the answer panel's state. The view
//! draws the attention strip, the sidebar badge and the panel from these; answering goes to
//! helmd as `needsYou.answer` (src/protocol/methods.ts), which delivers it to the captain.
//!
//! Nothing here opens by itself: the panel opens when the user clicks an item.

use rune::TextEdit;
use serde_json::{Value, json};

use crate::activity::{elapsed, now_ms};
use crate::protocol::{CaptainDigest, DigestItem};

/// One needs-you item with its captain.
#[derive(Clone, Debug)]
pub struct Need<'a> {
    pub captain_id: &'a str,
    pub captain_name: &'a str,
    pub item: &'a DigestItem,
}

impl Need<'_> {
    pub fn answered(&self) -> bool {
        self.item.answer.is_some()
    }

    /// "asked 4m ago", "answered", or "" when the age is unknown.
    pub fn state_label(&self, now: i64) -> String {
        if self.answered() {
            return "answered".into();
        }
        match elapsed(self.item.asked_at.as_deref(), now).as_str() {
            "" => String::new(),
            "now" => "just now".into(),
            age => format!("{age} ago"),
        }
    }
}

/// Every needs-you item of the active captains: open ones first (oldest question first), then the
/// answered ones (newest answer first). The same order as the bridge's `/needs`.
pub fn entries(captains: &[CaptainDigest]) -> Vec<Need<'_>> {
    let mut out: Vec<Need<'_>> = captains
        .iter()
        .filter(|c| c.state != "archived")
        .flat_map(|c| c.digest.needs_you.iter().map(move |item| Need { captain_id: c.captain_id.as_str(), captain_name: c.name.as_str(), item }))
        .collect();
    out.sort_by(|a, b| {
        a.answered().cmp(&b.answered()).then_with(|| {
            if a.answered() {
                let at = |n: &Need<'_>| n.item.answer.as_ref().map(|x| x.answered_at.clone()).unwrap_or_default();
                at(b).cmp(&at(a))
            } else {
                // Unknown ages sort last; ISO times sort as text.
                let at = |n: &Need<'_>| n.item.asked_at.clone().unwrap_or_else(|| "~".into());
                at(a).cmp(&at(b))
            }
        })
    });
    out
}

/// How many items wait on the user (not answered yet).
pub fn open_count(captains: &[CaptainDigest]) -> usize {
    entries(captains).iter().filter(|n| !n.answered()).count()
}

/// "Blue/green — tonight", "Blue/green", or the text.
pub fn answer_text(item: &DigestItem) -> String {
    let Some(a) = &item.answer else { return String::new() };
    let text = a.text.as_deref().map(|t| t.split_whitespace().collect::<Vec<_>>().join(" ")).unwrap_or_default();
    match (a.option.as_deref(), text.is_empty()) {
        (Some(o), false) => format!("{o} — {text}"),
        (Some(o), true) => o.to_string(),
        (None, _) => text,
    }
}

/// The answer panel: one item, the option picked so far, and what the user writes.
#[derive(Debug)]
pub struct Panel {
    pub captain_id: String,
    pub item_id: String,
    pub option: Option<String>,
    pub text: TextEdit,
    pub sending: bool,
    pub error: Option<String>,
}

impl Panel {
    pub fn new(captain_id: &str, item_id: &str) -> Panel {
        let mut text = TextEdit::new("");
        text.focused = true;
        Panel { captain_id: captain_id.into(), item_id: item_id.into(), option: None, text, sending: false, error: None }
    }

    /// Pick an option, or unpick it when it is the one picked.
    pub fn toggle(&mut self, label: &str) {
        self.option = if self.option.as_deref() == Some(label) { None } else { Some(label.to_string()) };
        self.error = None;
    }

    /// Whether Send may be pressed for `item`: an option picked, or (when allowed) some text.
    pub fn ready(&self, item: &DigestItem) -> bool {
        !self.sending && (self.option.is_some() || (allows_text(item) && !self.text.text.trim().is_empty()))
    }

    /// The `needsYou.answer` params, or None when there is nothing to send.
    pub fn params(&self, item: &DigestItem) -> Option<Value> {
        let text = self.text.text.trim();
        let text = if allows_text(item) && !text.is_empty() { Some(text) } else { None };
        if self.option.is_none() && text.is_none() {
            return None;
        }
        let mut p = json!({ "captainId": self.captain_id, "itemId": self.item_id });
        if let Some(o) = &self.option {
            p["option"] = json!(o);
        }
        if let Some(t) = text {
            p["text"] = json!(t);
        }
        Some(p)
    }
}

/// Whether the user may write their own answer (absent `allowText`, or no options, means yes).
pub fn allows_text(item: &DigestItem) -> bool {
    item.allow_text != Some(false) || item.options.is_empty()
}

/// The current time, for ages (a function so the view and tests agree on one source).
pub fn now() -> i64 {
    now_ms()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::activity::format_iso_ms;
    use crate::protocol::{NeedsYouAnswer, NeedsYouOption};

    fn item(id: &str, asked_secs_ago: i64, now: i64) -> DigestItem {
        DigestItem { id: id.into(), text: format!("question {id}"), asked_at: Some(format_iso_ms(now - asked_secs_ago * 1000)), ..Default::default() }
    }

    fn captain(id: &str, items: Vec<DigestItem>) -> CaptainDigest {
        let mut c = CaptainDigest { captain_id: id.into(), name: id.to_uppercase(), state: "active".into(), ..Default::default() };
        c.digest.needs_you = items;
        c
    }

    #[test]
    fn open_items_come_first_oldest_first_then_answered_ones() {
        let now = now_ms();
        let mut answered = item("a", 900, now);
        answered.answer = Some(NeedsYouAnswer { text: Some("yes".into()), answered_at: format_iso_ms(now - 60_000), ..Default::default() });
        let caps = vec![captain("board", vec![item("b", 60, now), answered]), captain("docs", vec![item("c", 600, now)])];
        let list = entries(&caps);
        assert_eq!(list.iter().map(|n| n.item.id.as_str()).collect::<Vec<_>>(), ["c", "b", "a"]);
        assert_eq!(list[0].captain_name, "DOCS");
        assert_eq!(list[0].state_label(now), "10m ago");
        assert_eq!(list[2].state_label(now), "answered");
        assert_eq!(open_count(&caps), 2);
        let mut archived = captain("old", vec![item("z", 5, now)]);
        archived.state = "archived".into();
        assert_eq!(open_count(&[archived]), 0);
    }

    #[test]
    fn the_panel_sends_an_option_text_or_both_and_respects_allow_text() {
        let mut it = item("db", 10, now_ms());
        it.options =
            vec![NeedsYouOption { label: "Blue/green".into(), description: None }, NeedsYouOption { label: "In place".into(), description: None }];
        let mut p = Panel::new("board", "db");
        assert!(!p.ready(&it));
        assert!(p.params(&it).is_none());
        p.toggle("In place");
        assert!(p.ready(&it));
        assert_eq!(p.params(&it).unwrap(), json!({ "captainId": "board", "itemId": "db", "option": "In place" }));
        p.text = TextEdit::new("  tonight ");
        assert_eq!(p.params(&it).unwrap(), json!({ "captainId": "board", "itemId": "db", "option": "In place", "text": "tonight" }));
        p.toggle("In place");
        assert_eq!(p.params(&it).unwrap(), json!({ "captainId": "board", "itemId": "db", "text": "tonight" }));
        it.allow_text = Some(false);
        assert!(!p.ready(&it), "options only: text alone is not an answer");
        assert!(p.params(&it).is_none());
        p.toggle("Blue/green");
        assert_eq!(p.params(&it).unwrap(), json!({ "captainId": "board", "itemId": "db", "option": "Blue/green" }), "text is left out");
        p.sending = true;
        assert!(!p.ready(&it));
    }

    #[test]
    fn answers_read_as_one_line() {
        let mut it = DigestItem::default();
        assert_eq!(answer_text(&it), "");
        it.answer = Some(NeedsYouAnswer { option: Some("Merge".into()), text: Some("after\nthe release".into()), ..Default::default() });
        assert_eq!(answer_text(&it), "Merge — after the release");
        it.answer = Some(NeedsYouAnswer { text: Some("no".into()), ..Default::default() });
        assert_eq!(answer_text(&it), "no");
    }
}
