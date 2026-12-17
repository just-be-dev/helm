//! Folding routine acknowledgements in the Orchestrator feed: "thanks → Anytime.", "pushed? →
//! Yes.", "ok → 👍". Consecutive ones read as one faint line ("3 quick replies · Ops “pushed?”
//! → Yes. · …") that a click opens. The words stay on the line, so a short "No." is not hidden.
//!
//! The heuristic ([`routine`]) looks at the talk alone; [`foldable`] adds the feed-wide safety
//! rules. A talk folds only when all of these hold:
//!
//! - **Short both ways:** you wrote one line of at most [`MAX_ASK`] characters (no images), and
//!   every reply is one line of at most [`MAX_REPLY`] characters.
//! - **Nothing attached:** no link (artifact, PR, review, web), no `#123` reference, no code span,
//!   no thread named, no open or answered question, no split; Orchestrator itself said nothing.
//! - **Settled:** it finished without a failure or a stop, and the feed already shows it as a
//!   done, compact row (`feed::compact_talks`: nothing of it still runs or waits).
//! - **Not the latest from an agent:** the newest talk of every agent in it stays visible.
//! - **Raised no need:** none of its agents has a needs-you item (open or answered) asked between
//!   the talk's start and a few minutes after its last reply ([`RAISED_SLACK_SECS`]). Until helmd
//!   stamps the source reply on each item, time is the link; the slack errs toward not folding.

use std::collections::{HashMap, HashSet};

use rune::{El, col, row, text};
use rune_kit::{Kit, glyphs};

use crate::activity::parse_iso_ms;
use crate::feed::{Item, Talk};
use crate::protocol::AgentDigest;
use crate::state::App;
use crate::ui;

/// Your message: at most this many characters.
pub const MAX_ASK: usize = 24;
/// Each reply: at most this many characters.
pub const MAX_REPLY: usize = 40;
/// A needs-you item asked up to this long after a talk's last reply still counts as raised by it.
pub const RAISED_SLACK_SECS: i64 = 5 * 60;

fn one_short_line(s: &str, max: usize) -> bool {
    let s = s.trim();
    !s.is_empty() && s.chars().count() <= max && !s.contains('\n')
}

/// Text that points somewhere or carries code: a link, a `#123` reference, a code span.
fn carries_something(s: &str) -> bool {
    let bytes = s.as_bytes();
    let reference = bytes.windows(2).any(|w| w[0] == b'#' && w[1].is_ascii_digit());
    s.contains("://") || s.contains('`') || reference
}

/// The reply's words as the feed shows them (the details' text, else the entry's).
pub fn reply_text<'a>(item: &'a crate::protocol::DispatchItem, d: &'a crate::protocol::ReplyDetails) -> &'a str {
    if d.text.is_empty() { &item.text } else { &d.text }
}

/// A routine acknowledgement, judged on the talk alone (see the module docs).
pub fn routine(t: &Talk<'_>) -> bool {
    let Some(ask) = t.message.as_deref() else { return false };
    if !one_short_line(ask, MAX_ASK) || carries_something(ask) || !t.images.is_empty() {
        return false;
    }
    if t.replies.is_empty() || t.helm_said().next().is_some() || !t.threads.is_empty() {
        return false;
    }
    if !t.finished() || t.acked || t.stopped() {
        return false;
    }
    t.replies.iter().all(|(item, d)| {
        let said = reply_text(item, d);
        one_short_line(said, MAX_REPLY) && !carries_something(said) && d.question.is_none() && d.error.is_none() && d.split.is_none()
    })
}

/// The keys of the talks that fold: [`routine`] ones that are compact (`compact`, from
/// `feed::compact_talks`), not the latest talk of any of their agents, and that raised no
/// needs-you item.
pub fn foldable(items: &[Item<'_>], agents: &[AgentDigest], compact: &HashSet<String>) -> HashSet<String> {
    // When each agent's needs-you items were asked (ms); items without a time are left out:
    // they cannot be placed, and the agent's latest talk never folds anyway.
    let mut asked: HashMap<&str, Vec<i64>> = HashMap::new();
    for c in agents {
        for i in &c.digest.needs_you {
            if let Some(at) = i.asked_at.as_deref().and_then(parse_iso_ms) {
                asked.entry(c.agent_id.as_str()).or_default().push(at);
            }
        }
    }
    let talks: Vec<&Talk<'_>> = items.iter().filter_map(|i| if let Item::Talk(t) = i { Some(t) } else { None }).collect();
    let mut seen: HashSet<String> = HashSet::new();
    let mut is_latest: HashSet<&str> = HashSet::new();
    for t in talks.iter().rev() {
        for (id, _) in crate::feed::talk_people(t) {
            if seen.insert(id) {
                is_latest.insert(t.key.as_str());
            }
        }
    }
    let mut out = HashSet::new();
    for t in talks {
        // Asked while it ran, or soon after its last reply (the digest lags the reply).
        let from = parse_iso_ms(&t.start).unwrap_or(i64::MIN);
        let until = parse_iso_ms(&t.last).map_or(i64::MAX, |l| l + RAISED_SLACK_SECS * 1000);
        let raised = crate::feed::talk_people(t)
            .iter()
            .any(|(id, _)| asked.get(id.as_str()).is_some_and(|times| times.iter().any(|at| *at >= from && *at <= until)));
        if routine(t) && compact.contains(&t.key) && !is_latest.contains(t.key.as_str()) && !raised {
            out.insert(t.key.clone());
        }
    }
    out
}

/// The fold group's key: its first talk's.
pub fn group_key(first: &Talk<'_>) -> String {
    format!("fold-{}", first.key)
}

/// "Ops “pushed?” → Yes."
fn summary(t: &Talk<'_>) -> String {
    let who = crate::feed::talk_people(t).into_iter().map(|(_, n)| n).collect::<Vec<_>>().join(", ");
    let said = t.replies.iter().map(|(i, d)| reply_text(i, d).trim().to_string()).collect::<Vec<_>>().join(" / ");
    format!("{who} “{}” → {said}", t.message.as_deref().unwrap_or("").trim())
}

/// The folded line: caret, "N quick replies", then each exchange's words. A click opens the
/// group (its talks show as their usual rows under the line) or closes it again.
pub fn fold_row(k: &Kit, talks: &[&Talk<'_>], open: bool) -> El {
    let key = group_key(talks[0]);
    let n = talks.len();
    let count = if n == 1 { "1 quick reply".to_string() } else { format!("{n} quick replies") };
    let words = talks.iter().map(|t| summary(t)).collect::<Vec<_>>().join(" · ");
    let k2 = key.clone();
    let caret = if open { &glyphs::CHEVRON_DOWN } else { &glyphs::CARET_RIGHT };
    row()
        .key(key.clone())
        .role("button")
        .label(format!("{} {count}", if open { "Fold" } else { "Show" }))
        .focusable(true)
        .cursor(rune::Cursor::Pointer)
        .w_full()
        .gap(8.0)
        .px(14.0)
        .py(3.0)
        .radius(8.0)
        .center_y()
        .hover_fill(k.c.surface_raised_hover)
        .on_press(move |s: &mut App| s.feed.toggle_open(&k2))
        .child(rune::icon(caret, 12.0).color(k.c.icon_muted).key(format!("{key}-caret")))
        .child(text(count).font(k.ty.small_medium).color(k.c.text_faint))
        .child(ui::line(text(words).font(k.ty.small).color(k.c.text_faint)).grow(1.0))
}

/// An open group: the line, then its talks.
pub fn open_group(k: &Kit, talks: &[&Talk<'_>], rows: Vec<El>) -> El {
    col().key(format!("{}-open", group_key(talks[0]))).w_full().gap(4.0).child(fold_row(k, talks, true)).children(rows)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::feed::{Work, compact_talks, project};
    use crate::protocol::DispatchItem;
    use crate::state::Entry;
    use serde_json::json;

    fn routed(n: &str, at: &str, text: &str, agent: &str) -> serde_json::Value {
        json!({ "entryId": format!("r{n}"), "timestamp": at, "role": "helm", "customType": "helm-routed", "text": "→",
            "details": { "messageId": format!("m{n}"), "text": text, "agentId": agent, "agentName": agent.to_uppercase(), "step": "address", "delivery": "queue" } })
    }
    fn reply(n: &str, at: &str, agent: &str, text: &str) -> serde_json::Value {
        json!({ "entryId": format!("a{n}"), "timestamp": at, "role": "helm", "customType": "helm-reply", "text": "…",
            "details": { "agentId": agent, "agentName": agent.to_uppercase(), "threadId": format!("{agent}-agent"), "seq": 1, "inReplyTo": format!("m{n}"), "text": text } })
    }
    fn items(v: Vec<serde_json::Value>) -> Vec<DispatchItem> {
        serde_json::from_value(serde_json::Value::Array(v)).unwrap()
    }
    fn agents(v: serde_json::Value) -> Vec<AgentDigest> {
        serde_json::from_value(v).unwrap()
    }

    /// The keys that fold, and each talk's (message, key) in feed order.
    fn fold(raw: &[DispatchItem], digests: &[AgentDigest]) -> (HashSet<String>, Vec<(String, String)>) {
        let timeline: Vec<Entry<'_>> = raw.iter().map(Entry::Item).collect();
        let feed = project(&timeline, None);
        let compact = compact_talks(&feed, &Work::default(), None, 0);
        let keys = foldable(&feed, digests, &compact);
        let talks = feed
            .iter()
            .filter_map(|i| if let Item::Talk(t) = i { Some((t.message.clone().unwrap_or_default(), t.key.clone())) } else { None })
            .collect();
        (keys, talks)
    }

    fn folded(keys: &HashSet<String>, talks: &[(String, String)]) -> Vec<String> {
        talks.iter().filter(|(_, k)| keys.contains(k)).map(|(m, _)| m.clone()).collect()
    }

    #[test]
    fn short_acknowledgements_fold_but_content_does_not() {
        let raw = items(vec![
            routed("1", "2026-03-01T10:00:00.000Z", "thanks", "docs"),
            reply("1", "2026-03-01T10:00:30.000Z", "docs", "Anytime."),
            routed("2", "2026-03-01T10:05:00.000Z", "done?", "docs"),
            reply("2", "2026-03-01T10:05:30.000Z", "docs", "Not yet: the install guide still needs the mise section."),
            routed("3", "2026-03-01T10:10:00.000Z", "pushed?", "ops"),
            reply("3", "2026-03-01T10:10:30.000Z", "ops", "Yes, see https://github.com/a/b/pull/1"),
            routed("4", "2026-03-01T10:15:00.000Z", "ok", "ops"),
            reply("4", "2026-03-01T10:15:30.000Z", "ops", "👍"),
            // The latest of each agent stays.
            routed("5", "2026-03-01T10:20:00.000Z", "thx", "docs"),
            reply("5", "2026-03-01T10:20:30.000Z", "docs", "👍"),
            routed("6", "2026-03-01T10:25:00.000Z", "ok", "ops"),
            reply("6", "2026-03-01T10:25:30.000Z", "ops", "No."),
        ]);
        let (keys, talks) = fold(&raw, &[]);
        assert_eq!(folded(&keys, &talks), vec!["thanks", "ok"]);
    }

    #[test]
    fn an_exchange_that_raised_a_need_never_folds() {
        let raw = items(vec![
            routed("1", "2026-03-01T10:00:00.000Z", "roll it?", "ops"),
            reply("1", "2026-03-01T10:00:30.000Z", "ops", "Proposed; needs your OK."),
            routed("2", "2026-03-01T10:10:00.000Z", "thanks", "ops"),
            reply("2", "2026-03-01T10:10:30.000Z", "ops", "Anytime."),
            routed("3", "2026-03-01T11:00:00.000Z", "ok", "ops"),
            reply("3", "2026-03-01T11:00:30.000Z", "ops", "👍"),
        ]);
        // Asked during talk 1: talk 1 is the one; "thanks" still folds.
        let d = agents(
            json!([{ "agentId": "ops", "name": "Ops", "digest": { "needsYou": [{ "id": "n", "text": "Run?", "askedAt": "2026-03-01T10:00:20.000Z" }] } }]),
        );
        let (keys, talks) = fold(&raw, &d);
        assert_eq!(folded(&keys, &talks), vec!["thanks"]);
        // Asked right after "thanks": that talk raised it and stays.
        let d = agents(
            json!([{ "agentId": "ops", "name": "Ops", "digest": { "needsYou": [{ "id": "n", "text": "Run?", "askedAt": "2026-03-01T10:12:00.000Z" }] } }]),
        );
        let (keys, talks) = fold(&raw, &d);
        assert_eq!(folded(&keys, &talks), vec!["roll it?"]);
    }

    #[test]
    fn the_heuristic() {
        let raw = items(vec![
            routed("1", "2026-03-01T10:00:00.000Z", "look at #12", "ops"),
            reply("1", "2026-03-01T10:00:30.000Z", "ops", "On it."),
            routed("2", "2026-03-01T10:01:00.000Z", "a much longer message than that", "ops"),
            reply("2", "2026-03-01T10:01:30.000Z", "ops", "Ok."),
            routed("3", "2026-03-01T10:02:00.000Z", "status", "ops"),
            reply("3", "2026-03-01T10:02:30.000Z", "ops", "Running `mise run check`."),
        ]);
        let timeline: Vec<Entry<'_>> = raw.iter().map(Entry::Item).collect();
        let feed = project(&timeline, None);
        assert!(feed.iter().all(|i| !matches!(i, Item::Talk(t) if routine(t))));
    }
}
