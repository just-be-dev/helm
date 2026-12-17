//! What agents need from the user (needs-you items) and the answer panel's state. The view
//! draws the attention strip, the sidebar badge and the panel from these; answering goes to
//! helmd as `needsYou.answer` (src/protocol/methods.ts), which delivers it to the agent.
//!
//! Nothing here opens by itself: the panel opens when the user clicks an item.

use rune::TextEdit;
use serde_json::{Value, json};

use std::collections::HashMap;

use crate::activity::{elapsed, now_ms};
use crate::protocol::{AgentDigest, DigestItem, NeedsYouAnswer, NeedsYouDetails, NeedsYouRecord};

/// One needs-you item with its agent.
#[derive(Clone, Debug)]
pub struct Need<'a> {
    pub agent_id: &'a str,
    pub agent_name: &'a str,
    pub item: &'a DigestItem,
}

impl Need<'_> {
    pub fn answered(&self) -> bool {
        self.item.answer.is_some()
    }

    /// Set aside by the user (`needsYou.park`): still open and answerable, but out of the tray and
    /// every count. An answered item is never parked (helmd unparks it on an answer).
    pub fn parked(&self) -> bool {
        parked(self.item)
    }

    /// "parked 3h 05m" ("parked" when the time is unknown).
    pub fn parked_label(&self, now: i64) -> String {
        match elapsed(self.item.parked_at.as_deref(), now).as_str() {
            "" => "parked".into(),
            "now" => "parked just now".into(),
            age => format!("parked {age}"),
        }
    }

    /// "asked 4m ago", "answered", or "" when the age is unknown.
    pub fn state_label(&self, now: i64) -> String {
        if self.answered() {
            return if self.item.elicitation.is_some() { WAITING_IN_BROWSER.into() } else { "answered".into() };
        }
        match elapsed(self.item.asked_at.as_deref(), now).as_str() {
            "" => String::new(),
            "now" => "just now".into(),
            age => format!("{age} ago"),
        }
    }
}

/// Whether an item on an agent's needs-you list is the user's to deal with: a question, or a
/// proposed command not run yet. Once Run is clicked the command is no longer a needs-you (it
/// shows in the command dock, `dock.rs`, while it runs); one that ended or was declined waits on
/// nobody, though helmd may not have resolved it yet.
pub fn listed(item: &DigestItem) -> bool {
    item.command.as_ref().is_none_or(|c| crate::command::phase(c) == crate::command::Phase::Proposed)
}

/// Whether the user parked an item: set aside, not answered. Parked items leave the tray for its
/// "Parked" list and do not count (see [`waits`]).
pub fn parked(item: &DigestItem) -> bool {
    item.parked_at.is_some() && item.answer.is_none()
}

/// Whether an item waits on the user: listed ([`listed`]), not answered and not parked. What every
/// needs-you count counts (the tray, the sidebar badges, the `@` popup, "Waiting on you").
pub fn waits(item: &DigestItem) -> bool {
    item.answer.is_none() && listed(item) && !parked(item)
}

/// Every needs-you item of the active agents: open ones first (oldest question first), then the
/// answered ones (newest answer first). The same order as Orchestrator's `/needs`. Commands that
/// run or ran are left out ([`listed`]).
pub fn entries(agents: &[AgentDigest]) -> Vec<Need<'_>> {
    let mut out: Vec<Need<'_>> = agents
        .iter()
        .filter(|c| c.state != "archived")
        .flat_map(|c| {
            c.digest.needs_you.iter().filter(|item| listed(item)).map(move |item| Need {
                agent_id: c.agent_id.as_str(),
                agent_name: c.name.as_str(),
                item,
            })
        })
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

/// The open item each feed reply raised, by (agent id, reply seq): helmd stamps the `agent.reply`
/// seq of the asking turn on the items it added (`NeedsYouSource.replySeq`), so the feed flags that
/// exchange. Only waiting items ([`waits`]) with the stamp count; the oldest wins a shared reply.
pub fn raised_by(agents: &[AgentDigest]) -> HashMap<(String, i64), Need<'_>> {
    let mut out = HashMap::new();
    for n in entries(agents).into_iter().filter(|n| waits(n.item)) {
        if let Some(seq) = n.item.source.as_ref().and_then(|s| s.reply_seq) {
            out.entry((n.agent_id.to_string(), seq as i64)).or_insert(n);
        }
    }
    out
}

/// How many items wait on the user (not answered, not parked).
pub fn open_count(agents: &[AgentDigest]) -> usize {
    entries(agents).iter().filter(|n| !n.answered() && !n.parked()).count()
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

// ---------------------------------------------------------------- cards in the transcript

/// How needs-you items ended, by agent id and item id (`needsYou.history` plus each
/// `digest.changed`'s `resolved`; the newest record of an id wins).
pub type History = HashMap<(String, String), NeedsYouRecord>;

pub fn remember(history: &mut History, records: impl IntoIterator<Item = NeedsYouRecord>) {
    for r in records {
        history.insert((r.agent_id.clone(), r.item_id.clone()), r);
    }
}

/// Where a needs-you item stands now (src/protocol/needs-you.ts, `NeedsYouItemState`).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ItemState {
    /// On the list, not answered.
    Open,
    /// On the list with the user's answer, waiting for the agent.
    Answered,
    /// The agent dealt with it.
    Resolved,
    /// Taken off as no longer needed.
    Dropped,
    /// Not on the list and no record of how it ended.
    Closed,
}

/// The state of an item a card shows, and the user's answer if any. `live`: the agents (from
/// `status`) and the history, once both are loaded; without them the card's snapshot is all
/// there is (answered when it carries an answer).
pub fn item_state(live: Option<(&[AgentDigest], &History)>, agent_id: &str, snapshot: &DigestItem) -> (ItemState, Option<NeedsYouAnswer>) {
    let Some((agents, history)) = live else {
        return match &snapshot.answer {
            Some(a) => (ItemState::Answered, Some(a.clone())),
            None => (ItemState::Open, None),
        };
    };
    let digest = agents.iter().find(|c| c.agent_id == agent_id).map(|c| &c.digest);
    if let Some(open) = digest.and_then(|d| d.needs_you.iter().find(|i| i.id == snapshot.id)) {
        return match &open.answer {
            Some(a) => (ItemState::Answered, Some(a.clone())),
            None => (ItemState::Open, None),
        };
    }
    // Gone from the list: an answer the snapshot had still counts when the record has none.
    let fallback = || snapshot.answer.clone();
    if let Some(r) = history.get(&(agent_id.to_string(), snapshot.id.clone())) {
        let state = if r.outcome == "dropped" { ItemState::Dropped } else { ItemState::Resolved };
        return (state, r.answer.clone().or_else(fallback));
    }
    if let Some(done) = digest.and_then(|d| d.done.iter().find(|i| i.id == snapshot.id)) {
        return (ItemState::Resolved, done.answer.clone().or_else(fallback));
    }
    (ItemState::Closed, fallback())
}

/// The card's state from its items': open while any is open, answered while any waits for the
/// agent, resolved once all ended and one was resolved, else dropped (or closed).
pub fn card_state(states: &[ItemState]) -> ItemState {
    for s in [ItemState::Open, ItemState::Answered, ItemState::Resolved, ItemState::Dropped] {
        if states.contains(&s) {
            return s;
        }
    }
    ItemState::Closed
}

/// One item of a card as drawn.
#[derive(Clone, Debug)]
pub struct CardItem {
    pub id: String,
    pub text: String,
    pub state: ItemState,
    /// "new" / "updated" in this change, only while open.
    pub fresh: Option<&'static str>,
    /// Options to pick from, only while open.
    pub options: usize,
    /// The line under an item that is no longer open, split around the chosen option so it can be
    /// bold: (before, option, after). `option` empty when there is none.
    pub status: Option<(String, String, String)>,
}

impl CardItem {
    /// The status line as one string.
    #[cfg(test)]
    pub fn status_text(&self) -> Option<String> {
        self.status.as_ref().map(|(a, b, c)| format!("{a}{b}{c}"))
    }
}

#[derive(Clone, Debug)]
pub struct Card {
    pub state: ItemState,
    pub title: String,
    pub items: Vec<CardItem>,
}

fn flat(t: &str) -> String {
    t.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// "you chose " + option + " — note", or "you wrote "text"", split for the bold option.
fn chose(answer: Option<&NeedsYouAnswer>) -> Option<(String, String, String)> {
    let a = answer?;
    let option = a.option.as_deref().map(flat).unwrap_or_default();
    let text = a.text.as_deref().map(flat).unwrap_or_default();
    if !option.is_empty() {
        let note = if text.is_empty() { String::new() } else { format!(" — {text}") };
        return Some(("you chose ".into(), option, note));
    }
    if text.is_empty() {
        return None;
    }
    let mut quoted: String = text.chars().take(120).collect();
    if text.chars().count() > 120 {
        quoted.pop();
        quoted.push('…');
    }
    Some((format!("you wrote \u{201c}{quoted}\u{201d}"), String::new(), String::new()))
}

/// "You chose Merge · waiting for Board", "✓ Resolved · you chose Merge", "No longer needed".
pub fn status_line(state: ItemState, answer: Option<&NeedsYouAnswer>, agent: &str) -> Option<(String, String, String)> {
    let said = chose(answer);
    let with = |lead: &str| match &said {
        Some((a, b, c)) => (format!("{lead} · {a}"), b.clone(), c.clone()),
        None => (lead.to_string(), String::new(), String::new()),
    };
    match state {
        ItemState::Open => None,
        ItemState::Answered => Some(match said {
            Some((a, b, c)) => {
                let mut cap = a.clone();
                cap.replace_range(..1, "Y");
                (cap, b, format!("{c} · waiting for {agent}"))
            }
            None => (format!("Answered · waiting for {agent}"), String::new(), String::new()),
        }),
        ItemState::Resolved => Some(with("✓ Resolved")),
        ItemState::Dropped => Some(with("No longer needed")),
        ItemState::Closed => Some(with("No longer open")),
    }
}

pub fn card_title(state: ItemState, agent: &str) -> String {
    match state {
        ItemState::Open => format!("{agent} needs you"),
        ItemState::Answered => format!("{agent}: answered, waiting for the captain"),
        ItemState::Resolved => format!("{agent}: resolved"),
        ItemState::Dropped => format!("{agent}: no longer needed"),
        ItemState::Closed => format!("{agent}: closed"),
    }
}

/// A `helm-needs-you` card with each item's state now; None for an emptied list.
pub fn card(d: &NeedsYouDetails, live: Option<(&[AgentDigest], &History)>) -> Option<Card> {
    if d.items.is_empty() {
        return None;
    }
    let items: Vec<CardItem> = d
        .items
        .iter()
        .map(|item| {
            let (state, answer) = item_state(live, &d.agent_id, item);
            let open = state == ItemState::Open;
            let fresh = if !open {
                None
            } else if d.added.contains(&item.id) {
                Some("new")
            } else if d.changed.contains(&item.id) {
                Some("updated")
            } else {
                None
            };
            CardItem {
                id: item.id.clone(),
                text: item.text.clone(),
                state,
                fresh,
                options: if open { item.options.len() } else { 0 },
                status: status_line(state, answer.as_ref(), &d.agent_name),
            }
        })
        .collect();
    let state = card_state(&items.iter().map(|i| i.state).collect::<Vec<_>>());
    Some(Card { state, title: card_title(state, &d.agent_name), items })
}

/// The answer panel: one item, the option picked so far, and what the user writes.
#[derive(Debug)]
pub struct Panel {
    pub agent_id: String,
    pub item_id: String,
    pub option: Option<String>,
    pub text: TextEdit,
    pub sending: bool,
    pub error: Option<String>,
    /// Sent from the feed's pinned strip (`feed::pinned`): no dialog; the strip shows its progress.
    pub quiet: bool,
}

impl Panel {
    pub fn new(agent_id: &str, item_id: &str) -> Panel {
        let mut text = TextEdit::new("");
        text.focused = true;
        Panel { agent_id: agent_id.into(), item_id: item_id.into(), option: None, text, sending: false, error: None, quiet: false }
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
        let mut p = json!({ "agentId": self.agent_id, "itemId": self.item_id });
        if let Some(o) = &self.option {
            p["option"] = json!(o);
        }
        if let Some(t) = text {
            p["text"] = json!(t);
        }
        Some(p)
    }
}

/// The label of an answered elicitation item that is still open: the MCP server waits for the
/// user's decision on the page the "Open approval" option opened.
pub const WAITING_IN_BROWSER: &str = "waiting for decision in browser";

/// The link to open before answering with `option`: the item's `link` when the option has
/// `openLink` (an MCP URL elicitation's "Open approval").
pub fn link_to_open<'a>(item: &'a DigestItem, option: Option<&str>) -> Option<&'a str> {
    let o = item.options.iter().find(|o| Some(o.label.as_str()) == option)?;
    if !o.open_link {
        return None;
    }
    item.link.as_deref().filter(|l| !l.is_empty())
}

/// Whether the user may write their own answer (absent `allowText`, or no options, means yes).
/// Whether an item has more to show than its line: the agent's context or an option's description.
pub fn has_details(item: &DigestItem) -> bool {
    item.context.as_deref().is_some_and(|c| !c.trim().is_empty()) || item.options.iter().any(|o| o.description.is_some())
}

/// The option the agent recommends, by index.
pub fn recommended(item: &DigestItem) -> Option<usize> {
    item.options.iter().position(|o| o.recommended)
}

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

    #[test]
    fn raised_by_matches_the_stamped_reply_only() {
        let digest = |items: Value| -> AgentDigest {
            serde_json::from_value(json!({
                "agentId": "board", "name": "Board", "state": "active",
                "digest": { "headline": "", "needsYou": items, "inProgress": [], "done": [], "updatedAt": "" }
            }))
            .unwrap()
        };
        let agents = vec![digest(json!([
            { "id": "a", "text": "Merge?", "askedAt": "2026-01-01T00:00:00Z", "source": { "threadId": "board-agent", "replySeq": 15 } },
            { "id": "b", "text": "No stamp", "source": { "threadId": "board-agent" } },
            { "id": "c", "text": "Answered", "source": { "threadId": "board-agent", "replySeq": 20 },
              "answer": { "text": "yes", "answeredAt": "2026-01-01T00:00:00Z", "messageId": "m" } }
        ]))];
        let map = raised_by(&agents);
        assert_eq!(map.len(), 1, "no stamp and answered items flag nothing");
        assert_eq!(map.get(&("board".to_string(), 15)).map(|n| n.item.id.as_str()), Some("a"));
    }

    #[test]
    fn open_link_options_and_waiting_label() {
        let mut it: DigestItem = serde_json::from_value(json!({
            "id": "e", "text": "Approve", "link": "https://example.com/approve",
            "elicitation": { "threadId": "t", "server": "s", "mode": "url" },
            "options": [ { "label": "Open approval", "openLink": true }, { "label": "Decline" } ]
        }))
        .unwrap();
        assert_eq!(link_to_open(&it, Some("Open approval")), Some("https://example.com/approve"));
        assert_eq!(link_to_open(&it, Some("Decline")), None);
        assert_eq!(link_to_open(&it, None), None);
        it.answer = Some(NeedsYouAnswer { option: Some("Open approval".into()), ..Default::default() });
        let n = Need { agent_id: "a", agent_name: "a", item: &it };
        assert_eq!(n.state_label(0), WAITING_IN_BROWSER);
        it.link = None;
        assert_eq!(link_to_open(&it, Some("Open approval")), None);
    }
    use crate::activity::format_iso_ms;
    use crate::protocol::{NeedsYouAnswer, NeedsYouOption};

    fn item(id: &str, asked_secs_ago: i64, now: i64) -> DigestItem {
        DigestItem { id: id.into(), text: format!("question {id}"), asked_at: Some(format_iso_ms(now - asked_secs_ago * 1000)), ..Default::default() }
    }

    fn agent(id: &str, items: Vec<DigestItem>) -> AgentDigest {
        let mut c = AgentDigest { agent_id: id.into(), name: id.to_uppercase(), state: "active".into(), ..Default::default() };
        c.digest.needs_you = items;
        c
    }

    #[test]
    fn open_items_come_first_oldest_first_then_answered_ones() {
        let now = now_ms();
        let mut answered = item("a", 900, now);
        answered.answer = Some(NeedsYouAnswer { text: Some("yes".into()), answered_at: format_iso_ms(now - 60_000), ..Default::default() });
        let caps = vec![agent("board", vec![item("b", 60, now), answered]), agent("docs", vec![item("c", 600, now)])];
        let list = entries(&caps);
        assert_eq!(list.iter().map(|n| n.item.id.as_str()).collect::<Vec<_>>(), ["c", "b", "a"]);
        assert_eq!(list[0].agent_name, "DOCS");
        assert_eq!(list[0].state_label(now), "10m ago");
        assert_eq!(list[2].state_label(now), "answered");
        assert_eq!(open_count(&caps), 2);
        let mut archived = agent("old", vec![item("z", 5, now)]);
        archived.state = "archived".into();
        assert_eq!(open_count(&[archived]), 0);
    }

    #[test]
    fn parked_items_stay_open_but_do_not_count() {
        let now = now_ms();
        let mut pk = item("p", 600, now);
        pk.parked_at = Some(format_iso_ms(now - 3_600_000));
        let caps = vec![agent("board", vec![item("b", 60, now), pk.clone()])];
        assert_eq!(entries(&caps).len(), 2, "still on the list, so still answerable");
        assert_eq!(open_count(&caps), 1);
        assert!(!waits(&pk) && parked(&pk));
        let n = entries(&caps).into_iter().find(|n| n.item.id == "p").unwrap();
        assert!(n.parked());
        assert_eq!(n.parked_label(now), "parked 1h 00m");
        // The sidebar's "Waiting on you" looks at `waits`: only the parked item left, nothing waits.
        let only = agent("docs", vec![pk.clone()]);
        assert_eq!(crate::view::sidebar::AgentState::of(&only, now, 7200), crate::view::sidebar::AgentState::Idle);
        // An answered item is never parked.
        pk.answer = Some(NeedsYouAnswer::default());
        assert!(!parked(&pk));
    }

    #[test]
    fn the_panel_sends_an_option_text_or_both_and_respects_allow_text() {
        let mut it = item("db", 10, now_ms());
        it.options = vec![
            NeedsYouOption { label: "Blue/green".into(), ..Default::default() },
            NeedsYouOption { label: "In place".into(), ..Default::default() },
        ];
        let mut p = Panel::new("board", "db");
        assert!(!p.ready(&it));
        assert!(p.params(&it).is_none());
        p.toggle("In place");
        assert!(p.ready(&it));
        assert_eq!(p.params(&it).unwrap(), json!({ "agentId": "board", "itemId": "db", "option": "In place" }));
        p.text = TextEdit::new("  tonight ");
        assert_eq!(p.params(&it).unwrap(), json!({ "agentId": "board", "itemId": "db", "option": "In place", "text": "tonight" }));
        p.toggle("In place");
        assert_eq!(p.params(&it).unwrap(), json!({ "agentId": "board", "itemId": "db", "text": "tonight" }));
        it.allow_text = Some(false);
        assert!(!p.ready(&it), "options only: text alone is not an answer");
        assert!(p.params(&it).is_none());
        p.toggle("Blue/green");
        assert_eq!(p.params(&it).unwrap(), json!({ "agentId": "board", "itemId": "db", "option": "Blue/green" }), "text is left out");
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

    fn details(items: serde_json::Value) -> NeedsYouDetails {
        serde_json::from_value(json!({ "agentId": "helm", "agentName": "Helm", "items": items, "added": ["merge"] })).unwrap()
    }

    fn record(item: &str, outcome: &str, option: Option<&str>) -> NeedsYouRecord {
        NeedsYouRecord {
            agent_id: "helm".into(),
            item_id: item.into(),
            text: "Merge it?".into(),
            outcome: outcome.into(),
            via: "needsYou".into(),
            answer: option.map(|o| NeedsYouAnswer { option: Some(o.into()), ..Default::default() }),
            command: None,
            resolved_at: "2026-11-24T17:40:00Z".into(),
            ..Default::default()
        }
    }

    /// The card as text: title, then each item and its status line.
    fn draw(card: &Card) -> String {
        let mut out = vec![card.title.clone()];
        for i in &card.items {
            let badges = [i.fresh.unwrap_or_default().to_string(), if i.options > 0 { format!("{} options", i.options) } else { String::new() }]
                .into_iter()
                .filter(|b| !b.is_empty())
                .collect::<Vec<_>>()
                .join(" ");
            out.push(format!("{:?} {}{}", i.state, i.text, if badges.is_empty() { String::new() } else { format!(" [{badges}]") }));
            if let Some(t) = i.status_text() {
                out.push(format!("  {t}"));
            }
        }
        out.join("\n")
    }

    #[test]
    fn cards_show_each_item_as_it_stands_now() {
        let d = details(json!([{ "id": "merge", "text": "Merge it?", "options": [{ "label": "Merge" }, { "label": "Wait" }] }]));
        let open = DigestItem { id: "merge".into(), text: "Merge it?".into(), ..Default::default() };
        let mut answered = open.clone();
        answered.answer = Some(NeedsYouAnswer { option: Some("Merge".into()), text: Some("squash\nit".into()), ..Default::default() });
        let none = History::new();
        let mut history = History::new();

        // Open: as asked, with its badges.
        let caps = vec![agent("helm", vec![open.clone()])];
        assert_eq!(draw(&card(&d, Some((&caps, &none))).unwrap()), "Helm needs you\nOpen Merge it? [new 2 options]");
        // Answered: the choice inside the card, the badges gone.
        let caps = vec![agent("helm", vec![answered.clone()])];
        assert_eq!(
            draw(&card(&d, Some((&caps, &none))).unwrap()),
            "Helm: answered, waiting for the captain\nAnswered Merge it?\n  You chose Merge — squash it · waiting for Helm"
        );
        let c = card(&d, Some((&caps, &none))).unwrap();
        assert_eq!(c.items[0].status.as_ref().unwrap().1, "Merge", "the option apart, to draw it bold");
        // Resolved, after an answer and without one.
        let caps = vec![agent("helm", vec![])];
        remember(&mut history, [record("merge", "resolved", Some("Merge"))]);
        assert_eq!(draw(&card(&d, Some((&caps, &history))).unwrap()), "Helm: resolved\nResolved Merge it?\n  ✓ Resolved · you chose Merge");
        remember(&mut history, [record("merge", "resolved", None)]);
        assert_eq!(draw(&card(&d, Some((&caps, &history))).unwrap()), "Helm: resolved\nResolved Merge it?\n  ✓ Resolved");
        // Dropped.
        remember(&mut history, [record("merge", "dropped", None)]);
        assert_eq!(draw(&card(&d, Some((&caps, &history))).unwrap()), "Helm: no longer needed\nDropped Merge it?\n  No longer needed");
        // No record: the done list (resolved before the record existed), else closed.
        let mut done = agent("helm", vec![]);
        done.digest.done = vec![answered.clone()];
        assert_eq!(item_state(Some((&[done], &none)), "helm", &open).0, ItemState::Resolved);
        assert_eq!(draw(&card(&d, Some((&caps, &none))).unwrap()), "Helm: closed\nClosed Merge it?\n  No longer open");
        // Not loaded yet: the snapshot.
        assert_eq!(card(&d, None).unwrap().state, ItemState::Open);
        // An emptied list draws nothing.
        assert!(card(&details(json!([])), None).is_none());
    }

    #[test]
    fn a_card_is_open_while_any_item_is_then_answered_then_resolved() {
        use ItemState::*;
        assert_eq!(card_state(&[Resolved, Open]), Open);
        assert_eq!(card_state(&[Resolved, Answered, Dropped]), Answered);
        assert_eq!(card_state(&[Dropped, Resolved]), Resolved);
        assert_eq!(card_state(&[Closed, Dropped]), Dropped);
        assert_eq!(card_state(&[Closed]), Closed);
        // A written answer reads as words.
        let a = NeedsYouAnswer { text: Some("not yet".into()), ..Default::default() };
        assert_eq!(status_line(Resolved, Some(&a), "Helm").unwrap().0, "✓ Resolved · you wrote \u{201c}not yet\u{201d}");
        assert_eq!(status_line(Answered, None, "Helm").unwrap().0, "Answered · waiting for Helm");
    }
}
