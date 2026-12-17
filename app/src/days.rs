//! Older days in the Orchestrator feed fold into one line each (design "Admiral feed: attention
//! recommendations", #7): "Tue · 14 exchanges · 3 merged · 1 needs you". A click opens the day as
//! before (its header, its items); the choice holds while the app runs.
//!
//! Which days fold ([`folds`]): days before today, and before the feed's newest day (the latest
//! conversation stays readable when nothing happened today yet), whose every item the user has seen
//! (helmd's `dispatch.seen` mark as it stood when this visit began, `seen.rs`). A day with
//! something new since you left stays open, so the "Since you left" divider never hides in a fold.
//!
//! Safety: what still needs the user never hides inside a folded day ([`stays_out`]): an exchange
//! that raised a waiting needs-you item (flagged), a needs-you card still in the feed (it waits, or
//! its command runs), a failure not acknowledged yet, a notice with one-click fixes. They show
//! under the day's line as usual, and the line counts them ("1 needs you").

use std::collections::{HashMap, HashSet};

use rune::{El, row, text};
use rune_kit::{Kit, glyphs};

use crate::feed::{Item, day_label, day_of, raised_need, talk_people};
use crate::needs::Need;
use crate::protocol::AgentDigest;
use crate::state::App;
use crate::ui;

/// The open/closed key of a day's fold (`FeedState::open`).
pub fn key(d: i64) -> String {
    format!("day-{d}")
}

/// Whether an item stays visible when its day folds: something of it still needs the user.
pub fn stays_out(item: &Item<'_>, raised: &HashMap<(String, i64), Need<'_>>) -> bool {
    match item {
        Item::Talk(t) => raised_need(raised, t).is_some() || t.failed(),
        // In the feed only while an item on it waits for the user or its command runs.
        Item::Needs(..) => true,
        Item::Lines(l) => l.lines.iter().any(|l| l.notice.is_some()),
        Item::Handoff(..) | Item::Ran(_) => false,
    }
}

/// The days that fold: before `today` and before the newest item's day, and every item of the day at or before `seen_until` (ms;
/// none: the user has never looked, so nothing counts as new).
pub fn folds(items: &[Item<'_>], today: i64, offset: i64, seen_until: Option<i64>) -> HashSet<i64> {
    let newest = items.iter().filter_map(|i| day_of(i.time(), offset)).max().unwrap_or(today);
    let today = today.min(newest);
    let mut older: HashSet<i64> = HashSet::new();
    let mut unseen: HashSet<i64> = HashSet::new();
    for item in items {
        let Some(d) = day_of(item.time(), offset).filter(|d| *d < today) else { continue };
        older.insert(d);
        let ms = crate::activity::parse_iso_ms(item.time());
        if let (Some(until), Some(ms)) = (seen_until, ms)
            && ms > until
        {
            unseen.insert(d);
        }
    }
    older.retain(|d| !unseen.contains(d));
    older
}

/// One day's line: what happened, and what of it still needs the user.
#[derive(Debug, Default, PartialEq)]
pub struct Summary {
    pub day: i64,
    /// Talks: your message and the replies it drew.
    pub exchanges: usize,
    /// Pull requests merged that day (helmd's PR tracking, `closedAt`).
    pub merged: usize,
    /// Items that stay out of the fold ([`stays_out`]).
    pub needs_you: usize,
    /// The agents that took part, first seen first.
    pub agents: Vec<String>,
}

impl Summary {
    /// `items`: the day's items.
    pub fn of(d: i64, items: &[&Item<'_>], raised: &HashMap<(String, i64), Need<'_>>, agents: &[AgentDigest], offset: i64) -> Summary {
        let mut s = Summary { day: d, ..Summary::default() };
        for item in items {
            if stays_out(item, raised) {
                s.needs_you += 1;
            }
            let Item::Talk(t) = item else { continue };
            s.exchanges += 1;
            for (_, name) in talk_people(t) {
                if !name.is_empty() && !s.agents.contains(&name) {
                    s.agents.push(name);
                }
            }
        }
        s.merged = agents
            .iter()
            .flat_map(|a| &a.digest.pull_requests)
            .filter(|p| p.state == "merged" && p.closed_at.as_deref().and_then(|at| day_of(at, offset)) == Some(d))
            .count();
        s
    }

    /// "14 exchanges · 3 merged" (the parts after the day's name, without what needs you).
    pub fn counts(&self) -> String {
        let mut parts = vec![plural(self.exchanges, "exchange", "exchanges")];
        if self.merged > 0 {
            parts.push(format!("{} merged", self.merged));
        }
        parts.join(" · ")
    }
}

fn plural(n: usize, one: &str, many: &str) -> String {
    format!("{n} {}", if n == 1 { one } else { many })
}

/// The day's line: caret, "Tuesday", "14 exchanges · 3 merged", "1 needs you" in amber, then the
/// agents, faint. Open, it is the day's header with a caret that folds it again.
pub fn line(k: &Kit, sum: &Summary, today: i64, open: bool) -> El {
    let d = sum.day;
    let toggle = key(d);
    let caret = if open { &glyphs::CHEVRON_DOWN } else { &glyphs::CARET_RIGHT };
    let label = day_label(d, today);
    let mut r = row()
        .key(format!("feed-day-{d}"))
        .role("button")
        .label(format!("{} {label}", if open { "Fold" } else { "Show" }))
        .focusable(true)
        .cursor(rune::Cursor::Pointer)
        .w_full()
        .gap(8.0)
        .px(14.0)
        .py(6.0)
        .radius(8.0)
        .center_y()
        .hover_fill(k.c.surface_raised_hover)
        .on_press(move |s: &mut App| s.feed.toggle_open(&toggle))
        .child(rune::icon(caret, 12.0).color(k.c.icon_muted).key(format!("feed-day-{d}-caret")))
        .child(text(label).font(k.ty.small_medium).color(k.c.text_base));
    if open {
        return r.child(rune::el().h(1.0).grow(1.0).fill(k.c.border_weak));
    }
    // Needs-you first: on a narrow window the counts and agents truncate, never it.
    r = r.fill(k.c.surface_weak);
    if sum.needs_you > 0 {
        r = r.child(text(format!("· {} needs you", sum.needs_you)).font(k.ty.small_medium).color(k.c.warning.icon));
    }
    r = r.child(ui::line(text(format!("· {}", sum.counts())).font(k.ty.small).color(k.c.text_muted)));
    r.child(ui::line(text(sum.agents.join(", ")).font(k.ty.small).color(k.c.text_faint)).grow(1.0))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::feed::project;
    use crate::protocol::DispatchItem;
    use crate::state::Entry;
    use serde_json::json;

    fn routed(n: &str, at: &str, agent: &str) -> serde_json::Value {
        json!({ "entryId": format!("r{n}"), "timestamp": at, "role": "helm", "customType": "helm-routed", "text": "→",
            "details": { "messageId": format!("m{n}"), "text": format!("ask {n}"), "agentId": agent, "agentName": agent.to_uppercase(), "step": "address", "delivery": "queue" } })
    }
    fn reply(n: &str, at: &str, agent: &str) -> serde_json::Value {
        json!({ "entryId": format!("a{n}"), "timestamp": at, "role": "helm", "customType": "helm-reply", "text": "…",
            "details": { "agentId": agent, "agentName": agent.to_uppercase(), "threadId": format!("{agent}-agent"), "seq": n.parse::<i64>().unwrap() * 10, "inReplyTo": format!("m{n}"), "text": format!("Done with {n}.") } })
    }
    fn raw() -> Vec<DispatchItem> {
        serde_json::from_value(json!([
            // Day 20513 (2026-03-01), 20514, 20515 (today).
            routed("1", "2026-03-01T10:00:00.000Z", "ops"),
            reply("1", "2026-03-01T10:01:00.000Z", "ops"),
            routed("2", "2026-03-01T11:00:00.000Z", "docs"),
            reply("2", "2026-03-01T11:01:00.000Z", "docs"),
            routed("3", "2026-03-02T09:00:00.000Z", "ops"),
            reply("3", "2026-03-02T09:01:00.000Z", "ops"),
            routed("4", "2026-03-03T09:00:00.000Z", "ops"),
            reply("4", "2026-03-03T09:01:00.000Z", "ops"),
        ]))
        .unwrap()
    }
    const DAY1: i64 = 20513;
    const TODAY: i64 = 20515;

    fn ms(iso: &str) -> i64 {
        crate::activity::parse_iso_ms(iso).unwrap()
    }

    #[test]
    fn older_days_fold_unless_something_in_them_is_new() {
        let raw = raw();
        let timeline: Vec<Entry<'_>> = raw.iter().map(Entry::Item).collect();
        let items = project(&timeline, None);
        assert_eq!(day_of("2026-03-01T10:00:00.000Z", 0), Some(DAY1));
        // Never looked: every day before today folds; today never does.
        assert_eq!(folds(&items, TODAY, 0, None), HashSet::from([DAY1, DAY1 + 1]));
        // Nothing yet today: the newest day stays open too.
        assert_eq!(folds(&items, TODAY + 1, 0, None), HashSet::from([DAY1, DAY1 + 1]));
        assert_eq!(folds(&items[..3], TODAY, 0, None), HashSet::from([DAY1]));
        // Left after day 1's last reply: day 2 holds what is new and stays open.
        assert_eq!(folds(&items, TODAY, 0, Some(ms("2026-03-01T11:01:00.000Z"))), HashSet::from([DAY1]));
        // Left in the middle of day 1: both stay open.
        assert!(folds(&items, TODAY, 0, Some(ms("2026-03-01T10:30:00.000Z"))).is_empty());
    }

    #[test]
    fn a_flagged_exchange_stays_out_and_is_counted() {
        let raw = raw();
        let timeline: Vec<Entry<'_>> = raw.iter().map(Entry::Item).collect();
        let items = project(&timeline, None);
        // Ops's reply 1 (seq 10) raised a question that still waits; a PR merged that day.
        let agents: Vec<AgentDigest> = serde_json::from_value(json!([{ "agentId": "ops", "name": "Ops", "digest": {
            "needsYou": [{ "id": "n", "text": "Ship?", "askedAt": "2026-03-01T10:01:00.000Z", "source": { "threadId": "ops-agent", "replySeq": 10 } }],
            "pullRequests": [
                { "repo": "o/r", "number": 1, "url": "u", "via": "gh", "state": "merged", "attention": "merged", "registeredAt": "x", "closedAt": "2026-03-01T15:00:00.000Z" },
                { "repo": "o/r", "number": 2, "url": "u", "via": "gh", "state": "merged", "attention": "merged", "registeredAt": "x", "closedAt": "2026-03-02T15:00:00.000Z" },
                { "repo": "o/r", "number": 3, "url": "u", "via": "gh", "state": "open", "attention": "waiting", "registeredAt": "x" }
            ] } }]))
        .unwrap();
        let raised = crate::needs::raised_by(&agents);
        let day1: Vec<&Item<'_>> = items.iter().filter(|i| day_of(i.time(), 0) == Some(DAY1)).collect();
        let out: Vec<bool> = day1.iter().map(|i| stays_out(i, &raised)).collect();
        assert_eq!(out, vec![true, false], "the exchange that raised the question stays visible");
        let sum = Summary::of(DAY1, &day1, &raised, &agents, 0);
        assert_eq!(sum, Summary { day: DAY1, exchanges: 2, merged: 1, needs_you: 1, agents: vec!["OPS".into(), "DOCS".into()] });
        assert_eq!(sum.counts(), "2 exchanges · 1 merged");
    }
}
