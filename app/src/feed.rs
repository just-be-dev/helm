//! Orchestrator as a feed (docs/proposals/dispatch-feed.md, v1): the session's entries as feed items
//! instead of chat bubbles. Read from the top down it goes from general to specific: older days
//! as one-line rows, the newest day as cards, then the open needs-you items pinned right above the
//! composer, where they can be answered without scrolling.
//!
//! - [`project`] is the pure part: it turns the Orchestrator timeline (items and notices) into
//!   [`Item`]s. Your message and the replies it drew are one [`Talk`]; consecutive thread lifecycle
//!   notices and Helm notes fold into one [`Lines`] row each; an answer folds into its card.
//!   Only what matters stays ([`shows_note`], [`shows_needs`]): the in-between status (thread
//!   started or finished, routine helmd notes, settled needs-you items) is the transcript's.
//!   Commands that ran or were declined fold into a compact [`Ran`] row.
//! - [`pane`] draws them, with the pinned strip ([`pinned`]) and the composer.
//!
//! App-only: everything comes from data the app already receives. The toolbar's view button
//! switches back to the transcript (`FeedState::transcript`).

use std::collections::{HashMap, HashSet};
use std::sync::OnceLock;

use rune::{Color, El, Icon, ScrollSpec, Tx, col, el, row, text};
use rune_kit::{Button, ButtonVariant, ControlSize, IconButton, IconButtonVariant, Kit, Spinner, glyphs};

use crate::command::{self, Phase};
use crate::links;
use crate::needs::{self, ItemState};
use crate::protocol::{
    AgentDigest, DispatchItem, DispatchNotice, HandoffDetails, ImageRef, NeedsYouDetails, NoticeDetails, OutputFile, ReplyDetails, ReplyQuestion,
    RoutedDetails, details,
};
use crate::quote::{self, To};
use crate::state::{App, Entry, View};
use crate::ui::{self, plain};
use crate::view;
use crate::waiting::AgentWait;

/// The feed's own state in the app: which view, and which rows the user opened.
#[derive(Default)]
pub struct FeedState {
    /// Show the chat transcript instead of the feed (the toolbar toggle).
    pub transcript: bool,
    /// Rows the user opened into cards (or cards closed), by item key.
    open: HashSet<String>,
    /// Talks showing their full reply (markdown, Run on shell blocks) instead of headlines.
    full: HashSet<String>,
    /// Talks whose failure the user acknowledged ("Got it"): they read as done and collapse.
    acked: HashSet<String>,
    /// Where `acked` is kept between runs (`$HELM_HOME/run/app-feed-acked.json`); none headless.
    acked_path: Option<std::path::PathBuf>,
    /// The transcript stands more than [`PIN_GAP`] above its bottom: the user scrolled up to read,
    /// so new activity must not move it ([`FeedState::follows`]).
    pub scrolled_up: bool,
    /// Something arrived below while scrolled up: the "↓ New activity" pill shows (only ever set
    /// while scrolled up; reaching the bottom clears it).
    pub unseen: bool,
    /// A sample scene's start: scroll the transcript to this offset, then mark activity unseen
    /// ([`poll`]), as if items arrived while the user read up there.
    pub scene_scrolled: Option<f32>,
}

/// Each frame: plays [`FeedState::scene_scrolled`]. Returns whether the view changed.
pub fn poll(s: &mut App, tx: &mut Tx) -> bool {
    let Some(y) = s.feed.scene_scrolled else { return false };
    if !s.feed.scrolled_up {
        // Another frame until the transcript reports it stands up there.
        tx.scroll_to_instant(TRANSCRIPT, 0.0, y);
        return true;
    }
    s.feed.scene_scrolled = None;
    s.feed.unseen = true;
    true
}

/// How far above its bottom (points) the transcript still counts as at the bottom.
pub const PIN_GAP: f32 = 24.0;

impl FeedState {
    /// Whether new activity may scroll the transcript to the bottom: only while the user is there.
    /// When they scrolled up it marks the activity unseen instead (the pill).
    pub fn follows(&mut self) -> bool {
        if self.scrolled_up {
            self.unseen = true;
        }
        !self.scrolled_up
    }

    /// The transcript's distance from its bottom crossed [`PIN_GAP`]; returns whether the view
    /// changed. Reaching the bottom, by any means, clears the pill.
    pub fn set_scrolled_up(&mut self, up: bool) -> bool {
        let before = (self.scrolled_up, self.unseen);
        self.scrolled_up = up;
        // (A sample scene holds its pill until it scrolled up: a snapshot may draw one frame.)
        if !up && self.scene_scrolled.is_none() {
            self.unseen = false;
        }
        before != (self.scrolled_up, self.unseen)
    }

    /// The pill, or the user's own send: back to the bottom, following again.
    pub fn jump_to_latest(&mut self, tx: &mut Tx) {
        self.scrolled_up = false;
        self.unseen = false;
        tx.scroll_to_bottom(TRANSCRIPT);
    }

    /// Keep acknowledgements in `path`, and read the ones saved there.
    pub fn keep_acked(&mut self, path: std::path::PathBuf) {
        let saved = std::fs::read_to_string(&path).ok().and_then(|t| serde_json::from_str::<Vec<String>>(&t).ok());
        self.acked.extend(saved.unwrap_or_default());
        self.acked_path = Some(path);
    }

    pub fn is_acked(&self, key: &str) -> bool {
        self.acked.contains(key)
    }

    /// "Got it": the talk stops needing a look and collapses to its one-line row.
    pub fn acknowledge(&mut self, key: &str) {
        self.acked.insert(key.to_string());
        self.open.remove(key);
        self.full.remove(key);
        let Some(path) = &self.acked_path else { return };
        let mut keys: Vec<&String> = self.acked.iter().collect();
        keys.sort();
        if let Some(dir) = path.parent() {
            let _ = std::fs::create_dir_all(dir);
        }
        if let Ok(json) = serde_json::to_string(&keys) {
            let tmp = path.with_extension("tmp");
            if std::fs::write(&tmp, json).is_ok() {
                let _ = std::fs::rename(&tmp, path);
            }
        }
    }

    pub fn is_open(&self, key: &str) -> bool {
        self.open.contains(key)
    }

    pub fn toggle_open(&mut self, key: &str) {
        if !self.open.remove(key) {
            self.open.insert(key.to_string());
        }
    }

    fn full(&self, key: &str) -> bool {
        self.full.contains(key)
    }

    fn toggle_full(&mut self, key: &str) {
        if !self.full.remove(key) {
            self.full.insert(key.to_string());
        }
    }
}

// ---------------------------------------------------------------- the projection

/// One conversation: your message (absent when an agent or Orchestrator spoke first), where it went,
/// and what came back.
#[derive(Debug)]
pub struct Talk<'a> {
    pub key: String,
    pub message: Option<String>,
    pub images: Vec<ImageRef>,
    /// The router's message ids of this message's parts (`helm-routed`), for `inReplyTo`.
    pub message_ids: Vec<String>,
    pub routes: Vec<RoutedDetails>,
    pub replies: Vec<(&'a DispatchItem, ReplyDetails)>,
    /// Orchestrator's own messages and tool output.
    pub helm: Vec<&'a DispatchItem>,
    /// The threads this exchange is about, first seen first ([`talk_threads`]).
    pub threads: Vec<String>,
    /// Latest activity: the feed orders by it, so a late reply brings its talk down.
    pub last: String,
    /// Your newest message: the one `/reroute` moves (the card's *Move* on a guessed route).
    pub newest: bool,
    /// The user acknowledged its failure: it no longer counts as failed (set by [`pane`]).
    pub acked: bool,
}

impl Talk<'_> {
    fn new(key: &str, time: &str) -> Self {
        Talk {
            key: key.to_string(),
            message: None,
            images: Vec::new(),
            message_ids: Vec::new(),
            routes: Vec::new(),
            replies: Vec::new(),
            helm: Vec::new(),
            threads: Vec::new(),
            last: time.to_string(),
            newest: false,
            acked: false,
        }
    }

    fn touch(&mut self, time: &str) {
        if time > self.last.as_str() {
            self.last = time.to_string();
        }
    }

    /// Agents it went to that have not replied yet.
    pub fn waiting(&self) -> Vec<(&str, &str)> {
        let mut out: Vec<(&str, &str)> = Vec::new();
        for r in &self.routes {
            let replied = self.replies.iter().any(|(_, d)| d.agent_id == r.agent_id);
            if !replied && !r.agent_id.is_empty() && !out.iter().any(|(id, _)| *id == r.agent_id) {
                out.push((r.agent_id.as_str(), r.agent_name.as_str()));
            }
        }
        out
    }

    /// Whether it talked with this agent (addressed it, or the agent replied).
    fn involves(&self, agent_id: &str) -> bool {
        self.routes.iter().any(|r| r.agent_id == agent_id) || self.replies.iter().any(|(_, d)| d.agent_id == agent_id)
    }

    fn add_thread(&mut self, id: &str) {
        if is_work_thread(id) && !self.threads.iter().any(|t| t == id) {
            self.threads.push(id.to_string());
        }
    }

    /// Its reply has come and nothing went wrong: no agent still to answer, no failed run.
    pub fn finished(&self) -> bool {
        let answered = !self.replies.is_empty() || self.helm_said().next().is_some();
        answered && self.waiting().is_empty() && !self.failed() && !self.stopped() && self.pending().is_none()
    }

    /// An agent deferred its answer to its threads (an open question) and the answer has not come yet:
    /// the reply that deferred.
    pub fn pending(&self) -> Option<&ReplyDetails> {
        let (_, open) = self.replies.iter().rev().find(|(_, d)| d.question.as_ref().is_some_and(|q| !q.answered()))?;
        let answered = self.replies.iter().any(|(_, d)| d.agent_id == open.agent_id && d.question.as_ref().is_some_and(|q| q.answered()));
        if answered { None } else { Some(open) }
    }

    /// A reply that answers an open question of this talk.
    pub fn is_answer(d: &ReplyDetails) -> bool {
        d.question.as_ref().is_some_and(|q| q.answered())
    }

    /// An agent's run was stopped before it answered (and nothing answered after).
    pub fn stopped(&self) -> bool {
        self.replies.iter().any(|(_, d)| d.stopped)
    }

    /// An agent's run failed, or the Orchestrator model did (not a lost network).
    pub fn failed(&self) -> bool {
        !self.acked
            && (self.replies.iter().any(|(_, d)| d.error.is_some() && !d.stopped) || self.helm_said().any(|i| i.stop_reason.is_some() && !i.network))
    }

    /// Orchestrator's messages with something to show (text, or a failure).
    pub(crate) fn helm_said(&self) -> impl Iterator<Item = &DispatchItem> {
        self.helm.iter().copied().filter(|i| i.role == "assistant" && (!i.text.is_empty() || i.stop_reason.is_some()))
    }
}

/// What a [`Lines`] row rolls up.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum LinesKind {
    /// Threads that failed (`helm-notice` with `lifecycle`; started, finished and asking
    /// lines are the transcript's).
    Thread,
    /// Helm's own notes that warn: helmd and Orchestrator notices with level warning or error.
    Notes,
}

#[derive(Clone, Debug)]
pub struct Line {
    pub key: String,
    pub text: String,
    pub level: String,
    pub lifecycle: Option<String>,
    pub thread_id: Option<String>,
    pub time: String,
    /// A Orchestrator notice with one-click fixes (`notice_actions.rs`); such a line stands alone.
    pub notice: Option<DispatchNotice>,
}

#[derive(Debug)]
pub struct Lines {
    pub kind: LinesKind,
    pub lines: Vec<Line>,
}

#[derive(Debug)]
pub enum Item<'a> {
    Talk(Talk<'a>),
    /// A needs-you card (its answers fold into it); open items also show in the pinned strip.
    Needs(&'a DispatchItem, NeedsYouDetails, needs::Card),
    Lines(Lines),
    /// One agent handed information to another: a line that opens the handoff file.
    Handoff(&'a DispatchItem, HandoffDetails),
    /// A proposed command that ran or was declined: a compact row at the time it finished.
    Ran(Box<Ran>),
}

/// A finished (or declined) proposed command, from helmd's data (the item's latest state: the
/// open item, its resolved record, or the entry's snapshot), so it survives a restart.
#[derive(Debug)]
pub struct Ran {
    pub key: String,
    pub agent_id: String,
    pub agent_name: String,
    pub item_id: String,
    /// The item's text ("Run `…`").
    pub title: String,
    pub command: crate::protocol::CommandProposal,
    /// When it ended or was declined, else the entry's time.
    pub time: String,
}

impl Item<'_> {
    pub fn key(&self) -> &str {
        match self {
            Item::Talk(t) => &t.key,
            Item::Needs(i, ..) => &i.entry_id,
            Item::Lines(l) => l.lines.first().map(|l| l.key.as_str()).unwrap_or(""),
            Item::Handoff(i, _) => &i.entry_id,
            Item::Ran(r) => &r.key,
        }
    }

    /// When it last changed.
    pub fn time(&self) -> &str {
        match self {
            Item::Talk(t) => &t.last,
            Item::Needs(i, ..) => &i.timestamp,
            Item::Lines(l) => l.lines.last().map(|l| l.time.as_str()).unwrap_or(""),
            Item::Handoff(i, _) => &i.timestamp,
            Item::Ran(r) => &r.time,
        }
    }
}

type Live<'a> = Option<(&'a [AgentDigest], &'a needs::History)>;

/// The timeline (`App::timeline`, oldest first) as feed items, oldest first by latest activity.
pub fn project<'a>(timeline: &[Entry<'a>], live: Live<'_>) -> Vec<Item<'a>> {
    let mut out: Vec<Item<'a>> = Vec::new();
    for entry in timeline {
        match entry {
            // A notice with actions (a transfer offer's Accept / Dismiss) waits on the user too.
            Entry::Notice(n) if shows_note(&n.level, None) || !n.actions.is_empty() => out.push(line_item(
                LinesKind::Notes,
                Line {
                    key: format!("notice-{}", n.id),
                    text: n.text.clone(),
                    level: n.level.clone(),
                    lifecycle: None,
                    thread_id: None,
                    time: n.time.clone(),
                    notice: (!n.actions.is_empty()).then(|| (*n).clone()),
                },
            )),
            Entry::Notice(_) => {}
            Entry::Item(item) => place(&mut out, item, live),
        }
    }
    if let Some(t) = out.iter_mut().rev().find_map(|i| match i {
        Item::Talk(t) if t.message.is_some() => Some(t),
        _ => None,
    }) {
        t.newest = true;
    }
    // Stable: equal times keep their order.
    out.sort_by(|a, b| a.time().cmp(b.time()));
    let mut merged: Vec<Item<'a>> = Vec::with_capacity(out.len());
    for item in out {
        if let (Some(Item::Lines(prev)), Item::Lines(next)) = (merged.last_mut(), &item)
            && prev.kind == next.kind
            && prev.lines.iter().chain(&next.lines).all(|l| l.notice.is_none())
        {
            prev.lines.extend(next.lines.iter().cloned());
            continue;
        }
        merged.push(item);
    }
    merged
}

fn line_item<'a>(kind: LinesKind, line: Line) -> Item<'a> {
    Item::Lines(Lines { kind, lines: vec![line] })
}

fn last_talk<'b, 'a>(out: &'b mut [Item<'a>]) -> Option<&'b mut Talk<'a>> {
    out.iter_mut().rev().find_map(|i| match i {
        Item::Talk(t) => Some(t),
        _ => None,
    })
}

fn place<'a>(out: &mut Vec<Item<'a>>, item: &'a DispatchItem, live: Live<'_>) {
    let time = item.timestamp.as_str();
    match item.role.as_str() {
        "user" => {
            let mut t = Talk::new(&item.entry_id, time);
            t.message = Some(item.text.clone());
            t.images = item.images.clone();
            out.push(Item::Talk(t));
        }
        "assistant" | "tool" => {
            let shows = item.role == "assistant" && (!item.text.is_empty() || item.stop_reason.is_some());
            match last_talk(out) {
                Some(t) => {
                    t.helm.push(item);
                    if shows {
                        t.touch(time);
                    }
                }
                None => {
                    let mut t = Talk::new(&item.entry_id, time);
                    t.helm.push(item);
                    out.push(Item::Talk(t));
                }
            }
        }
        // "Earlier conversation was summarized" and other extensions' messages: the transcript's.
        "helm" => place_helm(out, item, live),
        _ => {}
    }
}

fn place_helm<'a>(out: &mut Vec<Item<'a>>, item: &'a DispatchItem, live: Live<'_>) {
    let time = item.timestamp.as_str();
    match item.custom_type.as_deref().unwrap_or("") {
        "helm-routed" => {
            let d: RoutedDetails = details(item).unwrap_or_default();
            // As in the transcript: the message is on this item unless the router only moved or
            // reworded it, or it is a later part of a split message.
            let message = match &d.split {
                Some(split) => split.message.clone(),
                None if d.step == "escalation" || d.rerouted => None,
                None => Some(d.text.clone()),
            };
            if let Some(message) = message {
                let mut t = Talk::new(&item.entry_id, time);
                t.message = Some(message);
                t.images = d.images.clone();
                t.message_ids.push(d.message_id.clone());
                t.routes.push(d);
                out.push(Item::Talk(t));
                return;
            }
            let id = d.message_id.clone();
            let found = out.iter_mut().rev().find_map(|i| match i {
                Item::Talk(t) if !id.is_empty() && t.message_ids.contains(&id) => Some(t),
                _ => None,
            });
            let target = match found {
                Some(t) => Some(t),
                None => last_talk(out),
            };
            match target {
                Some(t) => {
                    if !id.is_empty() && !t.message_ids.contains(&id) {
                        t.message_ids.push(id);
                    }
                    t.routes.push(d);
                }
                None => {
                    let mut t = Talk::new(&item.entry_id, time);
                    t.message_ids.push(id);
                    t.routes.push(d);
                    out.push(Item::Talk(t));
                }
            }
        }
        "helm-reply" => place_reply(out, item, live),
        "helm-needs-you" => {
            let d: NeedsYouDetails = details(item).unwrap_or_default();
            let Some(card) = needs::card(&d, live) else { return };
            place_runs(out, item, &d, live);
            if shows_needs(&d, &card, live) {
                out.push(Item::Needs(item, d, card));
            }
        }
        // An answer shows on its conversation and its card leaves the pinned strip: no row.
        "helm-answer" => {}
        "helm-handoff" => {
            let d: HandoffDetails = details(item).unwrap_or_default();
            if !d.path.is_empty() {
                out.push(Item::Handoff(item, d));
            }
        }
        "helm-notice" => {
            let d: NoticeDetails = details(item).unwrap_or_default();
            let text = if d.text.is_empty() { item.text.clone() } else { d.text.clone() };
            if d.lifecycle.is_some()
                && let (Some(agent), Some(thread)) = (d.agent_id.as_deref(), d.thread_id.as_deref())
            {
                attach_thread(out, agent, thread);
            }
            if !shows_note(&d.level, d.lifecycle.as_deref()) {
                return;
            }
            let kind = if d.lifecycle.is_some() { LinesKind::Thread } else { LinesKind::Notes };
            out.push(line_item(
                kind,
                Line {
                    key: item.entry_id.clone(),
                    text,
                    level: d.level,
                    lifecycle: d.lifecycle,
                    thread_id: d.thread_id,
                    time: time.into(),
                    notice: None,
                },
            ));
        }
        _ => {}
    }
}

/// A proposed command that ran or was declined: one [`Ran`] row per item, once (the same item
/// shows on every `helm-needs-you` entry of its agent while it is open).
fn place_runs<'a>(out: &mut Vec<Item<'a>>, item: &'a DispatchItem, d: &NeedsYouDetails, live: Live<'_>) {
    for x in &d.items {
        let Some(snap) = x.command.as_ref() else { continue };
        let c = match live {
            Some((digests, history)) => command::current(digests, Some(history), &d.agent_id, &x.id, Some(snap)),
            None => Some(snap.clone()),
        };
        let Some(c) = c.filter(|c| matches!(command::phase(c), Phase::Ended(_) | Phase::Lost | Phase::Declined)) else { continue };
        let key = format!("ran-{}-{}", d.agent_id, x.id);
        if out.iter().any(|i| i.key() == key) {
            continue;
        }
        let at = match &c.declined {
            Some(dec) => dec.at.clone(),
            None => c.run.as_ref().and_then(|r| r.ended_at.clone()).unwrap_or_default(),
        };
        out.push(Item::Ran(Box::new(Ran {
            key,
            agent_id: d.agent_id.clone(),
            agent_name: d.agent_name.clone(),
            item_id: x.id.clone(),
            title: x.text.clone(),
            time: if at.is_empty() { item.timestamp.clone() } else { at },
            command: c,
        })));
    }
}

fn place_reply<'a>(out: &mut Vec<Item<'a>>, item: &'a DispatchItem, live: Live<'_>) {
    let time = item.timestamp.as_str();
    let d: ReplyDetails = details(item).unwrap_or_default();
    // A later answer to an open question joins the talk of the message it answers.
    let answers = d.question.as_ref().filter(|q| q.answered() && !q.message_id.is_empty()).map(|q| q.message_id.clone());
    let target = out.iter().rposition(|i| match i {
        Item::Talk(t) => match d.in_reply_to.as_ref().or(answers.as_ref()) {
            Some(id) => t.message_ids.contains(id),
            // An older session without `inReplyTo`: the latest message to this agent it has
            // not answered yet.
            None => !d.catch_up && t.waiting().iter().any(|(c, _)| *c == d.agent_id),
        },
        _ => false,
    });
    let at = match target {
        Some(at) => at,
        None => {
            out.push(Item::Talk(Talk::new(&item.entry_id, time)));
            out.len() - 1
        }
    };
    let Item::Talk(t) = &mut out[at] else { return };
    t.touch(time);
    let md = if d.text.is_empty() { item.text.as_str() } else { d.text.as_str() };
    // Its thread ids carry its id, or after a rename its new name (`AgentDigest.idPrefixes`).
    let digest = live.and_then(|(digests, _)| digests.iter().find(|g| g.agent_id == d.agent_id));
    let mut prefixes = vec![d.agent_id.as_str()];
    prefixes.extend(digest.into_iter().flat_map(|g| g.id_prefixes.iter().map(String::as_str)));
    for id in mentioned_threads(md, &prefixes) {
        t.add_thread(&id);
    }
    t.replies.push((item, d));
}

/// A thread lifecycle notice names its thread: the thread belongs to the latest talk with its
/// agent at the time, unless an earlier talk already has it (a thread that started for one
/// request and finished after the next one began stays with the first).
fn attach_thread(out: &mut [Item<'_>], agent_id: &str, thread_id: &str) {
    let known = out.iter().any(|i| matches!(i, Item::Talk(t) if t.threads.iter().any(|x| x == thread_id)));
    if known {
        return;
    }
    let found = out.iter_mut().rev().find_map(|i| match i {
        Item::Talk(t) if t.involves(agent_id) => Some(t),
        _ => None,
    });
    if let Some(t) = found {
        t.add_thread(thread_id);
    }
}

/// A thread's id (`<agent>-<n>`), not an agent's own thread (`<agent>-agent`, or
/// `<agent>-captain` in data from before the agents rename).
pub fn is_work_thread(id: &str) -> bool {
    !id.is_empty() && !id.ends_with("-agent") && !id.ends_with("-captain")
}

/// The id of an agent's own thread.
pub fn own_thread_id(agent_id: &str) -> String {
    format!("{agent_id}-agent")
}

/// Whether `id` is the agent's own thread, in either spelling (old events keep `-captain`).
pub fn is_own_thread(id: &str, agent_id: &str) -> bool {
    id.strip_prefix(agent_id).is_some_and(|rest| rest == "-agent" || rest == "-captain")
}

/// The thread ids an agent's reply names: `<prefix>-<n>` for one of its id prefixes (its id,
/// and the names it had when helmd allocated them: `allocateIds`), standing alone (not inside a
/// longer word or path). In order, once each.
pub fn mentioned_threads(md: &str, prefixes: &[&str]) -> Vec<String> {
    let mut found: Vec<(usize, String)> = prefixes.iter().flat_map(|p| mentions_with(md, p)).collect();
    found.sort_by_key(|(at, _)| *at);
    let mut out: Vec<String> = Vec::new();
    for (_, id) in found {
        if !out.contains(&id) {
            out.push(id);
        }
    }
    out
}

/// `mentioned_threads` for one prefix, with where each mention starts.
fn mentions_with(md: &str, id_prefix: &str) -> Vec<(usize, String)> {
    let mut out = Vec::new();
    if id_prefix.is_empty() {
        return out;
    }
    let prefix = format!("{id_prefix}-");
    let word = |c: char| c.is_alphanumeric() || c == '_' || c == '-';
    let mut from = 0;
    while let Some(i) = md[from..].find(&prefix) {
        let start = from + i;
        let after = start + prefix.len();
        from = after;
        if md[..start].chars().next_back().is_some_and(word) {
            continue;
        }
        let digits: String = md[after..].chars().take_while(char::is_ascii_digit).collect();
        let end = after + digits.len();
        if digits.is_empty() || md[end..].chars().next().is_some_and(|c| c.is_alphanumeric() || c == '_') {
            continue;
        }
        out.push((start, format!("{prefix}{digits}")));
    }
    out
}

/// How much a note asks of the user: its `level`, and a thread lifecycle's own word (a thread
/// failure is sent as "info", since its agent handles it, but it is still something that went
/// wrong).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Weight {
    /// Routine: a thread started or finished, helmd reloaded, the app was rebuilt.
    Info,
    /// Something went wrong or needs a look: a failed build, an agent that stopped on an error.
    Attention,
}

pub fn weight(level: &str, lifecycle: Option<&str>) -> Weight {
    let wrong = matches!(level, "warning" | "warn" | "error") || matches!(lifecycle, Some("failed" | "error"));
    if wrong { Weight::Attention } else { Weight::Info }
}

/// Whether a notice (helmd's, Orchestrator's, a thread lifecycle line) is a feed row: only when
/// something went wrong. The rest stays in the transcript.
pub fn shows_note(level: &str, lifecycle: Option<&str>) -> bool {
    weight(level, lifecycle) == Weight::Attention
}

/// Whether a needs-you card is a feed row: while an item on it waits for the user (it also shows
/// in the pinned strip), or its command is running. Answered and resolved items leave the feed:
/// the answer shows on the conversation. Commands that ran or were declined become [`Ran`] rows.
pub fn shows_needs(d: &NeedsYouDetails, card: &needs::Card, live: Live<'_>) -> bool {
    card.items.iter().any(|ci| {
        let snapshot = d.items.iter().find(|x| x.id == ci.id).and_then(|x| x.command.as_ref());
        let command = snapshot.and_then(|snap| match live {
            Some((digests, history)) => command::current(digests, Some(history), &d.agent_id, &ci.id, Some(snap)),
            None => Some(snap.clone()),
        });
        match command {
            // Ended, lost or declined: its own compact row ([`Ran`]).
            Some(c) => match command::phase(&c) {
                Phase::Proposed => ci.state == ItemState::Open,
                Phase::Running => true,
                Phase::Ended(_) | Phase::Lost | Phase::Declined => false,
            },
            None => ci.state == ItemState::Open,
        }
    })
}

// ---------------------------------------------------------------- done or still going

/// What is still going on, from live state: threads that run (or wait on an answer) and
/// open needs-you or command items. [`Work::of`] reads it from the app.
#[derive(Debug, Default)]
pub struct Work {
    /// Threads running, queued or waiting on an answer.
    pub running: HashSet<String>,
    /// Open items that name a thread.
    pub open_threads: HashSet<String>,
    /// Agents with an open item that names no thread (it holds the agent's latest talk).
    pub open_agents: HashSet<String>,
}

impl Work {
    pub fn of(s: &App) -> Work {
        let mut w = Work::default();
        // `activity` lists every thread that runs now (and queued ones), for all agents.
        for a in s.activity.iter().filter(|a| a.role != "agent") {
            w.running.insert(a.thread_id.clone());
        }
        // Thread lists of agents the app has loaded (the agent view): their states.
        for got in s.agents.values() {
            for t in got.work_threads.iter().filter(|t| matches!(t.state.as_str(), "running" | "needs_input")) {
                w.running.insert(t.id.clone());
            }
        }
        for c in s.agent_digests().iter().filter(|c| c.state != "archived") {
            for item in &c.digest.needs_you {
                // A command that ran, failed or was declined no longer waits on anyone.
                let open = item.command.as_ref().is_none_or(|cmd| matches!(command::phase(cmd), Phase::Proposed | Phase::Running));
                if !open {
                    continue;
                }
                match item.thread_id.as_deref().filter(|t| is_work_thread(t)) {
                    Some(t) => w.open_threads.insert(t.to_string()),
                    None => w.open_agents.insert(c.agent_id.clone()),
                };
            }
        }
        w
    }

    /// Whether something of this talk still goes on: one of its threads runs or has an open
    /// item, or `agent_open` (an open item of an agent whose latest talk this is).
    fn busy(&self, t: &Talk<'_>, agent_open: bool) -> bool {
        agent_open || t.threads.iter().any(|id| self.running.contains(id) || self.open_threads.contains(id))
    }
}

/// The talks that show as one compact row until opened, by key. A talk is *done* when its reply
/// has come without a failure ([`Talk::finished`]) and nothing of it still goes on ([`Work`]);
/// done talks are compact. The newest talk stays a full card, and so does one still going on.
/// On older days a talk that never got its reply is compact too (it is stale, not in progress).
pub fn compact_talks(items: &[Item<'_>], work: &Work, newest_day: Option<i64>, offset: i64) -> HashSet<String> {
    let mut out = HashSet::new();
    let mut latest_of: HashSet<String> = HashSet::new();
    let mut newest = true;
    for item in items.iter().rev() {
        let Item::Talk(t) = item else { continue };
        // An open item without a thread holds its agent's latest talk.
        let mut agent_open = false;
        for (id, _) in talk_people(t) {
            if work.open_agents.contains(&id) && latest_of.insert(id) {
                agent_open = true;
            }
        }
        let today = newest_day.is_none() || day_of(&t.last, offset) == newest_day;
        // An acknowledged failure folds even as the newest talk.
        if t.acked || (!newest && !work.busy(t, agent_open) && (t.finished() || !today)) {
            out.insert(t.key.clone());
        }
        newest = false;
    }
    out
}

// ---------------------------------------------------------------- text and time

/// A reply's headline (its first sentence, one line) and the rest, from its markdown. Code
/// blocks and table rules are left out; they show in the full reply.
pub fn headline(md: &str) -> (String, String) {
    let mut kept = Vec::new();
    let mut fenced = false;
    for l in md.lines() {
        let t = l.trim();
        if t.starts_with("```") {
            fenced = !fenced;
            continue;
        }
        if fenced || (t.starts_with('|') && t.trim_matches(|c| c == '|' || c == '-' || c == ':' || c == ' ').is_empty()) {
            continue;
        }
        kept.push(t.trim_matches('|').replace(" | ", " · "));
    }
    let flat = plain(&kept.join("\n")).split_whitespace().collect::<Vec<_>>().join(" ");
    let chars: Vec<char> = flat.chars().collect();
    let end =
        chars.iter().enumerate().position(|(i, c)| matches!(c, '.' | '?' | '!') && i >= 8 && chars.get(i + 1).is_none_or(|n| n.is_whitespace()));
    match end {
        Some(i) if i < 160 => {
            let head: String = chars[..=i].iter().collect();
            let rest: String = chars[i + 1..].iter().collect();
            (head, rest.trim().to_string())
        }
        _ if chars.len() <= 120 => (flat, String::new()),
        _ => {
            let cut = chars[..120].iter().rposition(|c| c.is_whitespace()).unwrap_or(120);
            let mut head: String = chars[..cut].iter().collect();
            head.push('…');
            (head, chars[cut..].iter().collect::<String>().trim().to_string())
        }
    }
}

/// A reply short enough to show whole in its card (links work, no Show full reply): a few
/// lines of prose, no code block or table.
pub fn is_short(md: &str) -> bool {
    md.chars().count() <= 280 && md.trim().lines().count() <= 3 && !md.contains("```") && !md.lines().any(|l| l.trim_start().starts_with('|'))
}

/// The local time zone's offset from UTC, in seconds (from `date +%z`, once; 0 in tests).
pub fn local_offset() -> i64 {
    static OFFSET: OnceLock<i64> = OnceLock::new();
    *OFFSET.get_or_init(|| {
        // Tests: the zone in which it is now about noon. The samples are stamped minutes and hours
        // back from now, so at a fixed offset they straddle midnight (and fold) for part of every day.
        if cfg!(test) {
            return 43_200 - (crate::activity::now_ms() / 1000).rem_euclid(86_400);
        }
        let out = std::process::Command::new("date").arg("+%z").output().ok();
        out.and_then(|o| parse_offset(String::from_utf8_lossy(&o.stdout).trim())).unwrap_or(0)
    })
}

/// "+0100" / "-0530" as seconds.
fn parse_offset(z: &str) -> Option<i64> {
    let (sign, digits) = match z.as_bytes().first()? {
        b'+' => (1, &z[1..]),
        b'-' => (-1, &z[1..]),
        _ => return None,
    };
    if digits.len() != 4 || !digits.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let h: i64 = digits[..2].parse().ok()?;
    let m: i64 = digits[2..].parse().ok()?;
    Some(sign * (h * 3600 + m * 60))
}

/// The local day number (days since 1970-01-01) of a millisecond time.
pub fn day(ms: i64, offset: i64) -> i64 {
    (ms / 1000 + offset).div_euclid(86_400)
}

pub fn day_of(iso: &str, offset: i64) -> Option<i64> {
    crate::activity::parse_iso_ms(iso).map(|ms| day(ms, offset))
}

/// "Today", "Yesterday", a weekday within the week, else "Tue 24 Nov".
pub fn day_label(d: i64, today: i64) -> String {
    const WEEKDAYS: [&str; 7] = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
    const MONTHS: [&str; 12] = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    let weekday = WEEKDAYS[(d + 4).rem_euclid(7) as usize];
    match today - d {
        0 => "Today".into(),
        1 => "Yesterday".into(),
        2..=6 => weekday.into(),
        _ => {
            let iso = crate::activity::format_iso_ms(d * 86_400_000);
            let month: usize = iso.get(5..7).and_then(|m| m.parse().ok()).unwrap_or(1);
            let date: u32 = iso.get(8..10).and_then(|m| m.parse().ok()).unwrap_or(1);
            format!("{} {date} {}", &weekday[..3], MONTHS[month.clamp(1, 12) - 1])
        }
    }
}

/// Local wall-clock "14:05" of an ISO time ("" when unknown).
pub fn clock(iso: &str, offset: i64) -> String {
    let Some(ms) = crate::activity::parse_iso_ms(iso) else { return String::new() };
    crate::activity::format_iso_ms(ms + offset * 1000).get(11..16).unwrap_or("").to_string()
}

// ---------------------------------------------------------------- actions

impl App {
    /// An option button in the pinned strip: answer at once, without the answer panel.
    pub fn quick_answer(&mut self, agent_id: &str, item_id: &str, option: &str) {
        let mut p = needs::Panel::new(agent_id, item_id);
        p.text.focused = false;
        p.quiet = true;
        p.toggle(option);
        self.need = Some(p);
        self.send_need();
    }

    /// *Reply* on a card: the composer, addressed to that agent (what was typed kept), with the
    /// card as the reply target (a chip above the field; helmd tells the agent which exchange).
    pub fn reply_to(&mut self, target: ReplyTarget) {
        let agent_id = target.agent_id.clone();
        let handle = self.mention_agents().iter().find(|c| c.id == agent_id).map(crate::mention::handle).unwrap_or_else(|| agent_id.to_string());
        let typed = self.draft.text.trim_start();
        // Replace an address already at the front; keep the rest of the draft.
        let rest = match typed.strip_prefix('@') {
            Some(after) => after.split_once(char::is_whitespace).map(|(_, r)| r.trim_start()).unwrap_or(""),
            None => typed,
        };
        self.draft = rune::TextEdit::new(format!("@{handle} {rest}"));
        self.draft.focused = true;
        self.reply_target = Some(target);
    }

    /// The chip's ×: the next message is no reply (its @address stays).
    pub fn clear_reply(&mut self) {
        self.reply_target = None;
    }

    /// *Move* on a guessed route: the composer with `/reroute `, for the agent it should have gone to.
    pub fn move_last(&mut self) {
        self.draft = rune::TextEdit::new("/reroute @".to_string());
        self.draft.focused = true;
    }
}

/// The feed card the next message replies to (`dispatch.send`'s `replyTo`).
#[derive(Clone, Debug, Default, PartialEq)]
pub struct ReplyTarget {
    pub agent_id: String,
    pub agent_name: String,
    /// The card's user message (`helm-routed` `messageId`).
    pub message_id: Option<String>,
    /// The Orchestrator entry id of the agent's reply on the card.
    pub reply_id: Option<String>,
    /// What the chip quotes: the answer's headline, else your question.
    pub quote: String,
}

impl ReplyTarget {
    /// The target of Reply to `agent_id` on a card: its latest reply from that agent, and the
    /// message that agent got.
    pub fn of(t: &Talk<'_>, agent_id: &str, agent_name: &str) -> Self {
        let reply = t.replies.iter().rev().find(|(_, d)| d.agent_id == agent_id);
        let message_id = t
            .routes
            .iter()
            .find(|r| r.agent_id == agent_id && !r.message_id.is_empty())
            .map(|r| r.message_id.clone())
            .or_else(|| reply.and_then(|(_, d)| d.in_reply_to.clone()))
            .or_else(|| t.message_ids.first().cloned());
        let quote = match reply {
            Some((item, d)) => headline(if d.text.is_empty() { &item.text } else { &d.text }).0,
            None => t.message.clone().unwrap_or_default(),
        };
        ReplyTarget {
            agent_id: agent_id.to_string(),
            agent_name: agent_name.to_string(),
            message_id,
            reply_id: reply.map(|(item, _)| item.entry_id.clone()),
            quote: view::one_line(&quote, 120),
        }
    }

    /// `dispatch.send`'s `replyTo`.
    pub fn params(&self) -> serde_json::Value {
        let mut v = serde_json::json!({ "agentId": self.agent_id });
        if let Some(m) = &self.message_id {
            v["messageId"] = m.clone().into();
        }
        if let Some(r) = &self.reply_id {
            v["replyId"] = r.clone().into();
        }
        v
    }
}

// ---------------------------------------------------------------- the pane

/// The Orchestrator pane as a feed.
pub fn pane(s: &App, k: &Kit) -> El {
    let timeline = s.timeline();
    let mut items = project(&timeline, s.needs_live());
    for item in items.iter_mut() {
        if let Item::Talk(t) = item {
            t.acked = s.feed.is_acked(&t.key);
        }
    }
    let offset = local_offset();
    let today = day(needs::now(), offset);
    let newest_day = items.last().and_then(|i| day_of(i.time(), offset));
    let compact = compact_talks(&items, &Work::of(s), newest_day, offset);
    // Routine acknowledgements fold into one line per run of them (`fold.rs`).
    let folds = crate::fold::foldable(&items, s.agent_digests(), &compact);
    let mut list = col().key("feed-items").w_full().gap(10.0).px(28.0).py(20.0);
    if items.is_empty() && s.stream.is_none() {
        list = list.child(view::empty_dispatch(s, k));
    }
    let raised = needs::raised_by(s.agent_digests());
    // Older days the user has seen fold to one line each (`days.rs`); "Since you left" goes above
    // the first item newer than where this visit's catch-up starts (`seen.rs`).
    let folded_days = crate::days::folds(&items, today, offset, s.seen.visit_until());
    let mut since = s.seen.line_after().map(|after| since_line(s, k, &items, after));
    let mut folded = false;
    let mut shown: Option<i64> = None;
    let mut run: Vec<&Talk<'_>> = Vec::new();
    // The folded line of `run` (or, opened, the line and its talks as compact rows).
    let flush = |run: &mut Vec<&Talk<'_>>, list: El| -> El {
        if run.is_empty() {
            return list;
        }
        let open = s.feed.is_open(&crate::fold::group_key(run[0]));
        let group = if open {
            // Its talks as their compact rows; a click opens one into its card in place.
            let rows = run.iter().map(|t| if s.feed.is_open(&t.key) { talk_card(s, k, t, offset) } else { talk_line(s, k, t, offset) }).collect();
            crate::fold::open_group(k, run, rows)
        } else {
            crate::fold::fold_row(k, run, false)
        };
        run.clear();
        list.child(group)
    };
    for item in items.iter() {
        // A run whose item is still open (helmd has not resolved it yet) folds in once it is.
        if let Item::Ran(r) = item
            && s.need_item(&r.agent_id, &r.item_id).is_some()
        {
            continue;
        }
        let d = day_of(item.time(), offset);
        if let Some(d) = d.filter(|d| shown != Some(*d)) {
            list = flush(&mut run, list);
            folded = false;
            if folded_days.contains(&d) {
                let open = s.feed.is_open(&crate::days::key(d));
                let of_day: Vec<&Item<'_>> = items.iter().filter(|i| day_of(i.time(), offset) == Some(d)).collect();
                let sum = crate::days::Summary::of(d, &of_day, &raised, s.agent_digests(), offset);
                list = list.child(crate::days::line(k, &sum, today, open));
                folded = !open;
            } else {
                list = list.child(day_header(k, d, today));
            }
            shown = Some(d);
        }
        if let Some((after, _)) = &since
            && crate::activity::parse_iso_ms(item.time()).is_some_and(|ms| ms > *after)
            && let Some((_, line)) = since.take()
        {
            list = flush(&mut run, list);
            list = list.child(line);
        }
        // A folded day: only what still needs the user shows under its line.
        if folded && !crate::days::stays_out(item, &raised) {
            continue;
        }
        if let Item::Talk(t) = item
            && folds.contains(&t.key)
        {
            run.push(t);
            continue;
        }
        list = flush(&mut run, list);
        // Talks: done ones are compact rows, the rest cards ([`compact_talks`]). Other items: the
        // newest day reads as cards, older days as one-line rows. A click flips one.
        let default_card = match item {
            Item::Talk(t) => !compact.contains(&t.key),
            Item::Ran(_) => false,
            _ => d.is_none() || d == newest_day,
        };
        // The exchange that raised a waiting needs-you item: always a card, flagged.
        if let Item::Talk(t) = item
            && let Some(n) = raised_need(&raised, t)
        {
            list = list.child(flagged(k, n, item_view(s, k, item, true, offset)));
            continue;
        }
        let card = default_card != s.feed.is_open(item.key());
        list = list.child(item_view(s, k, item, card, offset));
    }
    list = flush(&mut run, list);
    list = list.children(view::pick_items(s, k));
    if let Some(stream) = &s.stream {
        list = list.child(view::stream_view(k, &stream.text, &stream.thinking, s.tool.as_deref(), None));
    } else if s.dispatch.busy {
        list = list.child(view::working(k, s.tool.as_deref()));
    }
    let feed = transcript_scroller(s, k, list.max_w(820.0));
    let mut pane = col().key("dispatch-pane").w_full().h_full().min_h(0.0).child(feed);
    // The app crashed last time: offer its report to the Helm agent (`crash.rs`).
    pane = pane.children(crate::crash::strip(s, k, "crash-report"));
    // A provider login that stopped working: one card per profile and provider, with the fix.
    pane = pane.children(crate::login_fix::strips(s, k));
    // A thread drives the computer (the screen lease): who, until when, and Stop.
    pane = pane.children(crate::computer::strip(s, k, "computer-lease"));
    if let Some(strip) = pinned(s, k) {
        pane = pane.child(strip);
    }
    if let Some(line) = view::quiet_line(s, k) {
        pane = pane.child(line);
    }
    if let Some(strip) = view::activity_strip(s, k) {
        pane = pane.child(strip);
    }
    view::drop_target(pane.child(view::composer(s, k, "Message Helm — @agent to address one, / for commands")))
}

/// The scroll key of Orchestrator's feed and chat transcript (the same viewport in either view).
pub const TRANSCRIPT: &str = "transcript";

/// Orchestrator's scroller around `list` (the feed's or the chat transcript's items). At its
/// bottom it follows new content (`stick_bottom`); scrolled up it stays where the user put it:
/// the row at the top of the view holds still while content above it changes (`scroll_anchor`),
/// and new activity below shows a "↓ New activity" pill over its bottom edge instead
/// ([`FeedState::follows`]). Clicking it scrolls back down; reaching the bottom hides it.
pub fn transcript_scroller(s: &App, k: &Kit, list: El) -> El {
    let scroll = col()
        .key(TRANSCRIPT)
        .w_full()
        .grow(1.0)
        .min_h(0.0)
        .scroll(ScrollSpec { stick_bottom: true })
        .scroll_anchor()
        .scroll_edge_fade(12.0)
        .on_scroll_tail_gap_if(PIN_GAP, |s: &mut App, up| s.feed.set_scrolled_up(up))
        .child(col().w_full().items_center().child(list));
    let mut frame = col().key("transcript-frame").w_full().grow(1.0).min_h(0.0).child(scroll);
    if s.feed.unseen {
        frame = frame.child(
            row().key("transcript-new-activity").justify_center().pin(Some(0.0), None, Some(0.0), Some(12.0)).child(
                Button::new("↓ New activity")
                    .variant(ButtonVariant::Contrast)
                    .control_size(ControlSize::Small)
                    .on_press(|s: &mut App, tx: &mut Tx| s.feed.jump_to_latest(tx))
                    .build(k)
                    .key("transcript-new-activity-button"),
            ),
        );
    }
    frame
}

/// The "Since you left" line for a catch-up after `after` (ms), with that time: what came since
/// (exchanges, open needs-you items asked since) and how long ago the user last looked.
fn since_line(s: &App, k: &Kit, items: &[Item<'_>], after: i64) -> (i64, El) {
    let newer = |iso: Option<&str>| iso.and_then(crate::activity::parse_iso_ms).is_some_and(|ms| ms > after);
    let exchanges = items.iter().filter(|i| matches!(i, Item::Talk(_)) && newer(Some(i.time()))).count();
    let need_you = needs::entries(s.agent_digests()).iter().filter(|n| needs::waits(n.item) && newer(n.item.asked_at.as_deref())).count();
    let left = s.seen.anchor.as_ref().and_then(|a| crate::activity::parse_iso_ms(&a.at)).unwrap_or(s.seen.visit_at);
    (after, crate::seen::line(k, (s.seen.visit_at - left) / 1000, exchanges, need_you))
}

fn day_header(k: &Kit, d: i64, today: i64) -> El {
    row()
        .key(format!("feed-day-{d}"))
        .w_full()
        .gap(10.0)
        .center_y()
        .pt(6.0)
        .child(text(day_label(d, today)).font(k.ty.small_medium).color(k.c.text_muted))
        .child(el().h(1.0).grow(1.0).fill(k.c.border_weak))
}

fn item_view(s: &App, k: &Kit, item: &Item<'_>, card: bool, offset: i64) -> El {
    match item {
        Item::Talk(t) if card => talk_card(s, k, t, offset),
        Item::Talk(t) => talk_line(s, k, t, offset),
        Item::Needs(i, d, c) => needs_item(s, k, i, d, c, card, offset),
        Item::Lines(l) => lines_view(s, k, l, s.feed.is_open(item.key()), offset),
        Item::Handoff(i, d) => handoff_row(k, i, d, offset),
        Item::Ran(r) => ran_view(s, k, r, card, offset),
    }
}

/// A finished or declined command: ▸, "$ title" over "→ exit 0" (green), "exit N" (red) or
/// "declined", the agent and the time. Opened, it is the command's card: the full command, and
/// the finished terminal (Show output) while the app still has it, else the shared output tail;
/// with a fold icon in its header.
fn ran_view(s: &App, k: &Kit, r: &Ran, open: bool, offset: i64) -> El {
    let fkey = format!("feed-{}", r.key);
    let key = r.key.clone();
    // This session's run: the copy its terminal kept, with the exit the terminal saw.
    let live = s.command_item(&r.agent_id, &r.item_id).filter(|i| i.command.is_some());
    let c = live.as_ref().and_then(|i| i.command.as_ref()).unwrap_or(&r.command);
    if open {
        let k2 = key.clone();
        let fold = icon_action(&FOLD, "Fold", "Fold back to one line")
            .on_press(move |s: &mut App| s.feed.toggle_open(&k2))
            .build(k)
            .key(format!("{fkey}-fold"));
        let card = command::card_with(s, k, &format!("{fkey}-card"), &r.agent_id, &r.agent_name, &r.item_id, &r.title, c, Some(fold));
        return col().key(fkey).w_full().gap(6.0).child(card);
    }
    let first = if r.title.trim().is_empty() { &c.command } else { &r.title };
    let (status, ink) = match command::phase(c) {
        Phase::Ended(0) => ("→ exit 0".to_string(), k.c.success.icon),
        Phase::Ended(code) => (format!("exit {code}"), k.c.danger.icon),
        Phase::Lost => ("result lost".to_string(), k.c.danger.icon),
        Phase::Declined if c.run.is_some() => ("stopped waiting".to_string(), k.c.text_faint),
        _ => ("declined".to_string(), k.c.text_faint),
    };
    let what = col()
        .gap(2.0)
        .grow(1.0)
        .shrink()
        .min_w(0.0)
        .child(
            row()
                .w_full()
                .gap(6.0)
                .center_y()
                .child(text("$").font(k.ty.small_medium.mono()).color(k.c.text_faint))
                .child(ui::line(text(view::one_line(first, 160)).key(format!("{fkey}-title")).font(k.ty.small).color(k.c.text_base)).grow(1.0)),
        )
        .child(text(status).key(format!("{fkey}-status")).font(k.ty.small_medium.mono()).color(ink));
    row()
        .key(fkey.clone())
        .role("button")
        .label(format!("Expand: {}", view::one_line(first, 80)))
        .focusable(true)
        .cursor(rune::Cursor::Pointer)
        .w_full()
        .gap(8.0)
        .px(14.0)
        .py(6.0)
        .radius(8.0)
        .center_y()
        .hover_fill(k.c.surface_raised_hover)
        .on_press(move |s: &mut App| s.feed.toggle_open(&key))
        .child(rune::icon(&glyphs::CARET_RIGHT, 12.0).color(k.c.icon_muted).key(format!("{fkey}-expand")))
        .child(what)
        .child(agent_link(
            k,
            format!("{fkey}-agent"),
            &r.agent_id,
            &r.agent_name,
            text(r.agent_name.clone()).font(k.ty.small_medium).color(k.c.text_muted).truncate().max_w(140.0).shrink(),
        ))
        .child(text(clock(&r.time, offset)).font(k.ty.small).color(k.c.text_faint))
}

/// "Research → Helm: title": a click opens the handoff file in the panel.
fn handoff_row(k: &Kit, item: &DispatchItem, d: &HandoffDetails, offset: i64) -> El {
    let what = format!("→ {}: {}", d.to_name, plain(&d.title));
    let file = OutputFile {
        path: d.path.clone(),
        thread_id: String::new(),
        kind: "file".into(),
        title: Some(d.title.clone()),
        time: item.timestamp.clone(),
        ..Default::default()
    };
    let agent = d.to_agent_id.clone();
    compact_row(
        k,
        format!("feed-{}", item.entry_id),
        ("⇢", k.c.text_accent),
        (&d.from_name, &d.from_agent_id),
        &what,
        &[],
        &clock(&item.timestamp, offset),
    )
    .role("button")
    .label(format!("Open the handoff from {} to {}", d.from_name, d.to_name))
    .on_press(move |s: &mut App| s.open_output(&agent, &file))
}

/// Who a talk is with: the agents that replied or were addressed, else Helm (Orchestrator).
pub(crate) fn talk_people(t: &Talk<'_>) -> Vec<(String, String)> {
    let mut out: Vec<(String, String)> = Vec::new();
    let mut add = |id: &str, name: &str| {
        if !id.is_empty() && !out.iter().any(|(i, _)| i == id) {
            out.push((id.to_string(), name.to_string()));
        }
    };
    for (_, d) in &t.replies {
        add(&d.agent_id, &d.agent_name);
    }
    for r in &t.routes {
        add(&r.agent_id, &r.agent_name);
    }
    out
}

fn talk_title(t: &Talk<'_>) -> String {
    let people = talk_people(t);
    if people.is_empty() { "Helm".into() } else { people.iter().map(|(_, n)| n.as_str()).collect::<Vec<_>>().join(", ") }
}

/// The talk's headline: the first reply's first sentence, else Orchestrator's, else your message.
fn talk_headline(t: &Talk<'_>) -> String {
    // An answered question: the answer, not the acknowledgement that deferred it.
    let answer = t.replies.iter().rev().find(|(_, d)| Talk::is_answer(d));
    if let Some((item, d)) = answer.or(t.replies.first()) {
        return headline(if d.text.is_empty() { &item.text } else { &d.text }).0;
    }
    if let Some(i) = t.helm_said().find(|i| !i.text.is_empty()) {
        return headline(&i.text).0;
    }
    match (t.waiting().first(), &t.message) {
        (Some((_, name)), _) => format!("Waiting for {name}…"),
        (None, Some(m)) => view::one_line(m, 120),
        (None, None) => String::new(),
    }
}

/// A thread's id as a small chip; a click opens the thread.
pub(crate) fn thread_chip(k: &Kit, key: String, id: &str) -> El {
    let tid = id.to_string();
    row()
        .key(key)
        .role("button")
        .label(format!("Open crew thread {id}"))
        .help(format!("Open crew thread {id}"))
        .focusable(true)
        .cursor(rune::Cursor::Pointer)
        .px(6.0)
        .py(1.0)
        .radius(5.0)
        .border(1.0, k.c.border_weak)
        .hover_fill(k.c.surface_raised_hover)
        .on_press(move |s: &mut App| s.open_thread(&tid))
        .child(text(id.to_string()).font(k.ty.small.mono()).color(k.c.text_muted))
}

/// Up to three thread chips, then "+2"; None for none.
pub(crate) fn thread_chips(k: &Kit, key: &str, ids: &[String]) -> Option<El> {
    if ids.is_empty() {
        return None;
    }
    let mut r = row().key(format!("{key}-threads")).gap(4.0).center_y().flex_wrap().justify_end().shrink().min_w(0.0);
    for id in ids.iter().take(3) {
        r = r.child(thread_chip(k, format!("{key}-thread-{id}"), id));
    }
    if ids.len() > 3 {
        r = r.child(text(format!("+{}", ids.len() - 3)).font(k.ty.small).color(k.c.text_faint).help(ids[3..].join(", ")));
    }
    Some(r)
}

/// The distinct `helm://artifact/…` links in `md`, first seen first, each with its Markdown
/// label when it is the target of `[label](url)`.
pub(crate) fn artifact_links(md: &str) -> Vec<(String, Option<String>)> {
    const PREFIX: &str = "helm://artifact/";
    let mut out: Vec<(String, Option<String>)> = Vec::new();
    let mut from = 0;
    while let Some(i) = md[from..].find(PREFIX).map(|i| i + from) {
        let end = md[i..].find(|c: char| c.is_whitespace() || matches!(c, ')' | ']' | '>' | '"' | '\'' | '`')).map_or(md.len(), |e| i + e);
        let url = md[i..end].trim_end_matches(['.', ',', ';']).to_string();
        from = end.max(i + PREFIX.len());
        if crate::artifacts::parse_link(&url).is_none() {
            continue;
        }
        // `[label](url)`: the label runs back from the `](` before the url to its `[`.
        let label = md[..i].strip_suffix("](").and_then(|head| {
            let mut depth = 0usize;
            for (j, c) in head.char_indices().rev() {
                match c {
                    ']' => depth += 1,
                    '[' if depth == 0 => return Some(head[j + 1..].trim().to_string()).filter(|l| !l.is_empty()),
                    '[' => depth -= 1,
                    _ => {}
                }
            }
            None
        });
        match out.iter_mut().find(|(u, _)| *u == url) {
            Some((_, l)) => {
                if l.is_none() {
                    *l = label;
                }
            }
            None => out.push((url, label)),
        }
    }
    out
}

/// The artifact links in all of a talk's replies, deduplicated, in order.
fn talk_artifact_links(t: &Talk<'_>) -> Vec<(String, Option<String>)> {
    let mut out: Vec<(String, Option<String>)> = Vec::new();
    for (item, d) in &t.replies {
        for (url, label) in artifact_links(if d.text.is_empty() { &item.text } else { &d.text }) {
            if !out.iter().any(|(u, _)| *u == url) {
                out.push((url, label));
            }
        }
    }
    out
}

/// A play triangle, for a video artifact.
static PLAY: Icon = Icon {
    name: "helm-play",
    view: 16.0,
    body: r#"<path d="M5 3.5V12.5L12.5 8L5 3.5Z" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round" fill="none"/>"#,
};

/// An artifact link as a small chip: its kind's icon and title; a click opens it in the panel.
fn artifact_chip(s: &App, k: &Kit, key: String, url: &str, label: Option<&str>) -> El {
    let t = crate::artifacts::parse_link(url);
    let known = t.as_ref().and_then(|t| s.artifacts.known(t).map(|a| (a, crate::artifacts::linked_version(a, t))));
    let title = known
        .map(|(a, v)| v.map_or(a.title.as_str(), |v| v.title.as_str()).to_string())
        .or_else(|| label.map(str::to_string))
        .or_else(|| t.as_ref().map(|t| t.id.clone()))
        .unwrap_or_default();
    let kind = known.map_or("", |(a, v)| v.map_or(a.kind.as_str(), |v| v.kind.as_str()));
    let icon = match kind {
        "markdown" | "report" | "text" => &glyphs::FILE_TEXT,
        "html" => &glyphs::FILE_CODE,
        "image" | "svg" => &glyphs::FILE_IMAGE,
        "video" => &PLAY,
        "mermaid" => &glyphs::FILE,
        _ => &DOC,
    };
    let version = t.as_ref().and_then(|t| t.version).or(known.map(|(a, _)| a.version));
    let help = match version {
        Some(v) => format!("{title} (version {v})"),
        None => title.clone(),
    };
    let url = url.to_string();
    row()
        .key(key)
        .role("button")
        .label(format!("Open {title}"))
        .help(help)
        .focusable(true)
        .cursor(rune::Cursor::Pointer)
        .gap(4.0)
        .center_y()
        .px(6.0)
        .py(1.0)
        .radius(5.0)
        .border(1.0, k.c.border_weak)
        .hover_fill(k.c.surface_raised_hover)
        .shrink()
        .min_w(0.0)
        .max_w(200.0)
        .on_press(move |s: &mut App| s.open_link(&url))
        .child(rune::icon(icon, 12.0).color(k.c.text_accent))
        .child(text(title).font(k.ty.small).color(k.c.text_accent).truncate().shrink().min_w(0.0))
}

/// Up to three artifact chips, then "+2"; None for none.
fn artifact_chips(s: &App, k: &Kit, key: &str, links: &[(String, Option<String>)]) -> Option<El> {
    if links.is_empty() {
        return None;
    }
    let mut r = row().key(format!("{key}-artifacts")).gap(4.0).center_y().justify_end().shrink().min_w(0.0);
    for (i, (url, label)) in links.iter().take(3).enumerate() {
        r = r.child(artifact_chip(s, k, format!("{key}-artifact-{i}"), url, label.as_deref()));
    }
    if links.len() > 3 {
        let rest = links[3..].iter().map(|(u, l)| l.clone().unwrap_or_else(|| u.clone())).collect::<Vec<_>>().join(", ");
        r = r.child(text(format!("+{}", links.len() - 3)).font(k.ty.small).color(k.c.text_faint).help(rest));
    }
    Some(r)
}

/// The action a talk's reply took, in one line: its headline, else what is still awaited.
fn talk_action(t: &Talk<'_>) -> String {
    talk_headline(t)
}

/// A done talk as a compact row: ▸, "You: request" over "→ what was done", the thread chips,
/// who and when. A click (or the chevron) opens the full card; a chip opens its thread, and with
/// no thread the agent's name opens the agent's thread.
fn talk_line(s: &App, k: &Kit, t: &Talk<'_>, offset: i64) -> El {
    let key = t.key.clone();
    let fkey = format!("feed-{key}");
    let action = talk_action(t);
    let mut what = col().gap(2.0).grow(1.0).shrink().min_w(0.0);
    if let Some(m) = &t.message {
        let mut you = row()
            .w_full()
            .gap(6.0)
            .center_y()
            .child(text("You:").font(k.ty.small_medium).color(k.c.text_faint))
            .child(ui::line(text(view::one_line(m, 160)).key(format!("{fkey}-request")).font(k.ty.small).color(k.c.text_base)).grow(1.0));
        if !t.images.is_empty() {
            you = you.child(crate::peek::mark(k, format!("{fkey}-images"), &t.images));
        }
        what = what.child(you);
    }
    let (arrow, ink) = if t.failed() { ("!", k.c.warning.icon) } else { ("→", k.c.text_accent) };
    let threads = &t.threads;
    what = what.child(
        row()
            .w_full()
            .gap(6.0)
            .center_y()
            .child(text(arrow).font(k.ty.small_medium).color(ink))
            .child(ui::line(text(action.clone()).key(format!("{fkey}-action")).font(k.ty.small).color(k.c.text_muted)).grow(1.0))
            .children(artifact_chips(s, k, &fkey, &talk_artifact_links(t)))
            .children(thread_chips(k, &fkey, threads)),
    );
    let mut r = row()
        .key(fkey.clone())
        .role("button")
        .label(format!("Expand: {}", view::one_line(&action, 80)))
        .focusable(true)
        .cursor(rune::Cursor::Pointer)
        .w_full()
        .gap(8.0)
        .px(14.0)
        .py(6.0)
        .radius(8.0)
        .center_y()
        .hover_fill(k.c.surface_raised_hover)
        .on_press(move |s: &mut App| s.feed.toggle_open(&key))
        .child(rune::icon(&glyphs::CARET_RIGHT, 12.0).color(k.c.icon_muted).key(format!("{fkey}-expand")))
        .child(what);
    let who = text(talk_title(t)).font(k.ty.small_medium).color(k.c.text_muted).truncate().max_w(140.0).shrink();
    let first = talk_people(t).into_iter().next().unwrap_or_default();
    r = r.child(agent_link(k, format!("{fkey}-agent"), &first.0, &first.1, who));
    r.child(text(clock(&t.last, offset)).font(k.ty.small).color(k.c.text_faint))
}

/// A one-line row: mark, who, what, thread chips, time.
fn compact_row(k: &Kit, key: String, (mark, ink): (&str, Color), (who, who_id): (&str, &str), what: &str, threads: &[String], time: &str) -> El {
    let chips = thread_chips(k, &key, threads);
    let name_key = key.clone();
    let r = row()
        .key(key)
        .w_full()
        .gap(8.0)
        .px(14.0)
        .py(5.0)
        .radius(8.0)
        .center_y()
        .hover_fill(k.c.surface_raised_hover)
        .child(text(mark.to_string()).font(k.ty.small_medium).color(ink).w(12.0))
        .child(agent_link(
            k,
            format!("{name_key}-agent"),
            who_id,
            who,
            text(who.to_string()).font(k.ty.small_medium).color(k.c.text_muted).truncate().max_w(140.0).shrink(),
        ))
        .child(ui::line(text(what.to_string()).font(k.ty.small).color(k.c.text_muted)).grow(1.0));
    let r = match chips {
        Some(c) => r.child(c),
        None => r,
    };
    r.child(text(time.to_string()).font(k.ty.small).color(k.c.text_faint))
}

/// Wraps an agent's name or avatar so a click opens that agent's page, the same selection as its
/// sidebar row. The press is the wrapper's own, so the card or row around it keeps its other clicks.
/// With no id (Helm, Crew) the content comes back unchanged.
fn agent_link(k: &Kit, key: String, id: &str, name: &str, content: El) -> El {
    if id.is_empty() {
        return content;
    }
    let id = id.to_string();
    row()
        .key(key)
        .role("button")
        .label(format!("Open {name}"))
        .help(format!("Open {name}"))
        .focusable(true)
        .cursor(rune::Cursor::Pointer)
        .center_y()
        .radius(4.0)
        .hover_fill(k.c.surface_raised_hover)
        .shrink()
        .min_w(0.0)
        .on_press(move |s: &mut App| s.select(View::Agent(id.clone())))
        .child(content)
}

/// The top line of a card: avatar, who, what happened, its icon actions, time.
fn card_meta(s: &App, k: &Kit, key: &str, people: &[(String, String)], (kind, kind_ink): (&str, Color), acts: El, time: &str) -> El {
    let who = if people.is_empty() { "Helm".to_string() } else { people.iter().map(|(_, n)| n.as_str()).collect::<Vec<_>>().join(", ") };
    let first = people.first().cloned().unwrap_or_default();
    let mut names = row().gap(2.0).center_y().shrink().min_w(0.0);
    for (i, (id, name)) in people.iter().enumerate() {
        let sep = if i + 1 < people.len() { "," } else { "" };
        let label = ui::line(text(format!("{name}{sep}")).font(k.ty.small_medium).color(k.c.text_base));
        names = names.child(agent_link(k, format!("{key}-agent-{id}"), id, name, label));
    }
    if people.is_empty() {
        names = names.child(ui::line(text(who.clone()).font(k.ty.small_medium).color(k.c.text_base)));
    }
    row()
        .w_full()
        .gap(5.0)
        .center_y()
        .child(agent_link(k, format!("{key}-avatar"), &first.0, &first.1, view::avatar(s, &who, k)))
        .child(names)
        .child(text("·").font(k.ty.small).color(k.c.text_faint))
        .child(ui::line(text(kind.to_string()).font(k.ty.small_medium).color(kind_ink)))
        .child(el().grow(1.0))
        .child(acts)
        .child(text(time.to_string()).font(k.ty.small).color(k.c.text_faint))
}

// ---------------------------------------------------------------- card icon actions
//
// A card's common, low-risk actions (Reply, Open crew, Show full reply, Fold, Copy) are muted
// icon buttons on the right of its header, each with a tooltip and an accessible name. They
// rest at reduced opacity and light up while the pointer is on the card or keyboard focus is in
// it (`hover_group`), so a feed of many cards stays quiet but the actions are always visible.
// Primary or consequential actions (Run, Decline, an option of a needs-you item, Move…, Send)
// stay text buttons, where an icon would be ambiguous.

/// Reply: an arrow curving back.
pub(crate) static REPLY: Icon = Icon {
    name: "helm-reply",
    view: 16.0,
    body: r#"<path d="M6.5 4L3 7.5L6.5 11M3.5 7.5H9.5C11.43 7.5 13 9.07 13 11V12" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
};
/// Open crew: an arrow out of a box.
pub(crate) static OPEN: Icon = Icon {
    name: "helm-open",
    view: 16.0,
    body: r#"<path d="M9 3H13V7M13 3L7.5 8.5M11.5 9.5V12C11.5 12.55 11.05 13 10.5 13H4C3.45 13 3 12.55 3 12V5.5C3 4.95 3.45 4.5 4 4.5H6.5" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
};
/// A conversation: a speech bubble with two lines.
pub(crate) static CONVERSATION: Icon = Icon {
    name: "helm-conversation",
    view: 16.0,
    body: r#"<path d="M3 4.5C3 3.67 3.67 3 4.5 3H11.5C12.33 3 13 3.67 13 4.5V9.5C13 10.33 12.33 11 11.5 11H7L4.5 13V11C3.67 11 3 10.33 3 9.5V4.5Z" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round" fill="none"/><path d="M5.5 6H10.5M5.5 8.25H9" stroke="currentColor" stroke-width="1.2" stroke-linecap="round"/>"#,
};
/// Fold back to one line: two arrows meeting at a line.
pub(crate) static FOLD: Icon = Icon {
    name: "helm-fold",
    view: 16.0,
    body: r#"<path d="M5.5 2.5L8 5L10.5 2.5M5.5 13.5L8 11L10.5 13.5M3 8H13" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
};

/// A needs-you item's design doc (an artifact link): a page with a folded corner and two lines.
pub(crate) static DOC: Icon = Icon {
    name: "helm-doc",
    view: 16.0,
    body: r#"<path d="M9.5 2.5H4.5C4.22 2.5 4 2.72 4 3V13C4 13.28 4.22 13.5 4.5 13.5H11.5C11.78 13.5 12 13.28 12 13V5L9.5 2.5ZM9.5 2.5V5H12M6 8.5H10M6 11H10" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
};
/// A needs-you item's web link (a PR, say): an arrow leaving a square, for the browser.
pub(crate) static EXTERNAL: Icon = Icon {
    name: "helm-external",
    view: 16.0,
    body: r#"<path d="M6.5 3H3.5C3.22 3 3 3.22 3 3.5V12.5C3 12.78 3.22 13 3.5 13H12.5C12.78 13 13 12.78 13 12.5V9.5M9.5 3H13V6.5M13 3L7.5 8.5" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
};

/// The icon action that opens a needs-you item's `link`, or None when it has none that opens: a
/// `helm://artifact/…` link opens the artifact expanded to the whole window (a document icon, "Open design doc: <title>"
/// once the artifact's title is known) or, for an HTML page, the browser (an external-link icon,
/// "Open <title> in browser"); an http(s) link the browser (an external-link icon)
/// (`App::open_link_expanded`; a link clicked in a message opens the panel instead).
pub(crate) fn link_action(s: &App, k: &Kit, key: impl Into<String>, link: Option<&str>) -> Option<El> {
    let url = link.map(str::trim).filter(|l| !l.is_empty())?.to_string();
    let (icon, label, help) = if let Some(t) = crate::artifacts::parse_link(&url) {
        match s.artifacts.known(&t) {
            // An HTML page opens in the browser, never in the panel.
            Some(a) if crate::artifacts::is_page(a, &t) => {
                let title = crate::artifacts::linked_version(a, &t).map_or(a.title.as_str(), |v| v.title.as_str());
                let label = format!("Open {title} in browser");
                (&EXTERNAL, label.clone(), label)
            }
            Some(a) => {
                let label = format!("Open design doc: {}", a.title);
                (&DOC, label.clone(), label)
            }
            None => (&DOC, "Open link".to_string(), "Open link".to_string()),
        }
    } else if url.starts_with("https://") || url.starts_with("http://") {
        (&EXTERNAL, "Open link".to_string(), format!("Open link: {url}"))
    } else {
        return None;
    };
    Some(icon_action(icon, label, help).on_press(move |s: &mut App| s.open_link_expanded(&url)).build(k).key(key.into()))
}

/// Opacity of a card's icon actions at rest; 1 while the card is hovered or focused within.
const ICONS_AT_REST: f32 = 0.6;

/// A card's icon action: a small muted ghost square named `label` with `help` as its tooltip.
/// Markdown at UI size, for a needs-you item's context in a strip or panel.
pub(crate) fn compact_markdown(k: &Kit) -> rune_kit::markdown::MarkdownStyle {
    rune_kit::markdown::MarkdownStyle::from_kit(k).body_font(k.ty.ui)
}

/// "Open conversation" on a needs-you item: the conversation that asked it, scrolled to the turn
/// (`DigestItem::source`). None for items without one (older helmd, the CLI).
pub(crate) fn conversation_action(k: &Kit, key: &str, agent_id: &str, item: &crate::protocol::DigestItem) -> Option<El> {
    let source = item.source.clone()?;
    let cid = agent_id.to_string();
    Some(
        icon_action(&OPEN, "Open conversation", "Open the conversation at the turn that asked this")
            .on_press(move |s: &mut App| s.open_need_source(&cid, &source))
            .build(k)
            .key(format!("{key}-conversation")),
    )
}

pub(crate) fn icon_action(icon: &'static Icon, label: impl Into<String>, help: impl Into<String>) -> IconButton {
    IconButton::new(icon).variant(IconButtonVariant::GhostMuted).control_size(ControlSize::Small).label(label).help(help)
}

/// The row that holds a card header's icon actions, dimmed until its card (a `hover_group`) is
/// hovered or has focus.
pub(crate) fn header_actions(key: impl Into<String>) -> El {
    row().key(key.into()).gap(2.0).center_y().group_opacity(ICONS_AT_REST, 1.0)
}

fn small_button(label: &str, variant: ButtonVariant) -> Button {
    Button::new(label.to_string()).variant(variant).control_size(ControlSize::Small)
}

/// A talk as a card: what you said, then each reply's headline and two lines (or the whole
/// reply, with Run on its shell blocks and its artifact cards), then Reply / Show / Open crew.
fn talk_card(s: &App, k: &Kit, t: &Talk<'_>, offset: i64) -> El {
    let key = format!("feed-{}", t.key);
    let full = s.feed.full(&t.key);
    let people = talk_people(t);
    let waiting = t.waiting();
    let failed = t.failed();
    let pending = t.pending();
    let (kind, kind_ink) = if t.acked {
        ("acknowledged", k.c.text_faint)
    } else if failed {
        ("needs a look", k.c.warning.icon)
    } else if pending.is_some() {
        ("waiting on crew", k.c.text_faint)
    } else if t.stopped() && !t.replies.iter().any(|(_, d)| !d.stopped) {
        ("stopped", k.c.text_faint)
    } else if t.replies.iter().any(|(_, d)| Talk::is_answer(d)) {
        ("answered", k.c.text_accent)
    } else if !t.replies.is_empty() {
        ("replied", k.c.text_accent)
    } else if !waiting.is_empty() && waiting.iter().all(|(id, _)| matches!(s.agent_wait(id, 60), Some(AgentWait::On(_)))) {
        ("waiting", k.c.text_faint)
    } else if !waiting.is_empty() {
        ("working", k.c.text_faint)
    } else if t.helm_said().next().is_some() {
        ("answered", k.c.text_accent)
    } else {
        ("sent", k.c.text_faint)
    };
    let thread = t.replies.iter().map(|(_, d)| d.thread_id.as_str()).find(|id| !id.is_empty()).map(str::to_string);
    let reply = |id: &str, name: &str| {
        let target = ReplyTarget::of(t, id, name);
        let label = if people.len() > 1 { format!("Reply to {name}") } else { "Reply".to_string() };
        icon_action(&REPLY, label, format!("Reply to this message: {name} gets your next message with a reference to it"))
            .on_press(move |s: &mut App| s.reply_to(target.clone()))
            .build(k)
            .key(format!("{key}-reply-{id}"))
    };
    // With several agents, each one's Reply sits on its own name line; the rest go up top.
    let mut replied_inline: Vec<&str> = Vec::new();
    let mut body = col().w_full().gap(8.0);
    // A reply to an earlier card (Reply): which message it answers.
    if let Some(r) = t.routes.iter().find_map(|r| r.reply_to.as_ref()) {
        let to = if r.quote.is_empty() { "an earlier message".to_string() } else { format!("“{}”", view::one_line(&r.quote, 100)) };
        body = body.child(ui::line(text(format!("↩ reply to {to}")).font(k.ty.small).color(k.c.text_faint)).key(format!("{key}-replying")).pl(26.0));
    }
    if let Some(m) = &t.message {
        let mut you = row()
            .key(format!("{key}-you"))
            .w_full()
            .gap(6.0)
            .pl(26.0)
            .child(text("You:").font(k.ty.small_medium).color(k.c.text_faint))
            .child(ui::line(text(view::one_line(m, 240)).font(k.ty.small).color(k.c.text_muted)).grow(1.0));
        if !t.images.is_empty() {
            you = you.child(crate::peek::mark(k, format!("{key}-you-images"), &t.images));
        }
        body = body.child(you);
        // A question asked at a pin in the app (`markup/ask.rs`): back to its view and card.
        if let Some(a) = s.markup.asks.iter().find(|a| t.message_ids.iter().any(|id| a.has(id))) {
            let id = a.id().to_string();
            body = body.child(
                row().pl(26.0).child(
                    small_button("Show at pin", ButtonVariant::Ghost)
                        .help("Open the view it was asked on, with the answer at its pin")
                        .on_press(move |s: &mut App| s.ask_show(&id))
                        .build(k)
                        .key(format!("{key}-ask-pin")),
                ),
            );
        }
        // Once an agent replied or was stopped, "started" / "steer" no longer describes anything.
        let routed: Vec<String> = t
            .routes
            .iter()
            .map(|r| {
                if t.replies.iter().any(|(_, d)| d.agent_id == r.agent_id) && !r.delivery.is_empty() {
                    view::route_label(&RoutedDetails { delivery: String::new(), ..r.clone() })
                } else {
                    view::route_label(r)
                }
            })
            .collect();
        if !routed.is_empty() {
            body = body.child(ui::line(text(routed.join("  ")).font(k.ty.small).color(k.c.text_faint)).pl(26.0));
        }
    }
    let mut longer = false;
    let many = t.replies.len() + t.helm_said().count() > 1;
    for (item, d) in &t.replies {
        let md = if d.text.is_empty() { item.text.clone() } else { d.text.clone() };
        let ikey = format!("{key}-{}", item.entry_id);
        let mut part = col().key(ikey.clone()).w_full().gap(6.0).pl(26.0);
        if many {
            let mut name =
                row().w_full().gap(4.0).center_y().child(ui::line(text(d.agent_name.clone()).font(k.ty.small_medium).color(k.c.text_muted)));
            if people.len() > 1 && !d.agent_id.is_empty() && !replied_inline.contains(&d.agent_id.as_str()) {
                replied_inline.push(&d.agent_id);
                name = name.child(header_actions(format!("{ikey}-actions")).child(reply(&d.agent_id, &d.agent_name)));
            }
            part = part.child(name);
        }
        let (head, rest) = headline(&md);
        let short = is_short(&md);
        longer |= !short;
        if full || short {
            part = part.child(
                links::agent_markdown(s, &d.agent_id, &md)
                    .selectable(true)
                    .code_frame(view::command_frame(k, s.project_dir_of(&d.agent_id), &d.agent_name))
                    .build(k),
            );
        } else {
            part = part.child(ui::para(text(head).font(k.ty.body_medium).color(k.c.text_strong)).selectable(true));
            if !rest.is_empty() {
                part = part.child(text(rest).font(k.ty.ui).color(k.c.text_muted).max_lines(2).wrap_anywhere().shrink().selectable(true));
            }
        }
        if let Some(cards) = crate::artifacts::cards(s, k, &ikey, &md) {
            part = part.child(cards);
        }
        if let Some(pulls) = crate::pulls::reply_chips(s, k, &ikey, &d.agent_id, &md) {
            part = part.child(pulls);
        }
        if let Some(tag) = view::reply_tag(d) {
            part = part.child(ui::line(text(tag).font(k.ty.small).color(k.c.text_faint)));
        }
        if let Some(q) = d.question.as_ref().filter(|q| !q.answered())
            && pending.is_some_and(|p| std::ptr::eq(p, d))
        {
            part = part.child(pending_line(s, k, &ikey, d, q));
        }
        if d.stopped {
            part = part.child(
                ui::line(
                    text(d.error.as_ref().map_or("Stopped by you".to_string(), |e| format!("Stopped: {e}"))).font(k.ty.small).color(k.c.text_faint),
                )
                .key(format!("{ikey}-stopped")),
            );
        } else if let Some(error) = &d.error {
            part = part.child(ui::para(text(format!("Incomplete: the captain's run failed ({error}).")).font(k.ty.small).color(k.c.warning.icon)));
            if crate::login_fix::is_login_error(error) {
                part = part.children(crate::login_fix::inline_fix(s, k, &format!("{ikey}-fix"), &d.agent_id).map(|b| row().child(b)));
            }
        }
        // Selected text is commented on to the agent that wrote it, as a reply to this answer.
        let to = match d.agent_id.as_str() {
            "" => To::Nobody,
            id => To::Agent(ReplyTarget {
                reply_id: Some(item.entry_id.clone()),
                message_id: d.in_reply_to.clone(),
                quote: view::one_line(&headline(&md).0, 120),
                ..ReplyTarget::of(t, id, &d.agent_name)
            }),
        };
        body = body.child(quote::source(part, &ikey, to));
    }
    for item in t.helm_said() {
        let ikey = format!("{key}-{}", item.entry_id);
        let mut part = col().key(ikey.clone()).w_full().gap(6.0).pl(26.0);
        if many || !people.is_empty() {
            part = part.child(ui::line(text("Helm").font(k.ty.small_medium).color(k.c.text_muted)));
        }
        if !item.text.is_empty() {
            let (head, rest) = headline(&item.text);
            let short = is_short(&item.text);
            longer |= !short;
            if full || short {
                part = part.child(links::markdown(item.text.clone()).selectable(true).code_frame(view::command_frame(k, None, "Helm")).build(k));
            } else {
                part = part.child(ui::para(text(head).font(k.ty.body_medium).color(k.c.text_strong)));
                if !rest.is_empty() {
                    part = part.child(text(rest).font(k.ty.ui).color(k.c.text_muted).max_lines(2).wrap_anywhere().shrink());
                }
            }
            if let Some(cards) = crate::artifacts::cards(s, k, &ikey, &item.text) {
                part = part.child(cards);
            }
        }
        if item.stop_reason.is_some() {
            let why = item.error_message.clone().unwrap_or_else(|| item.stop_reason.clone().unwrap_or_default());
            let (note, ink) = if item.network {
                ("No network: Admiral answers when it is back.".to_string(), k.c.text_faint)
            } else if item.stop_reason.as_deref() == Some("aborted") {
                ("Stopped.".to_string(), k.c.text_faint)
            } else {
                (format!("The Admiral model failed: {why}"), k.c.danger.icon)
            };
            part = part.child(ui::para(text(note).font(k.ty.small).color(ink)).selectable(true));
        }
        body = body.child(quote::source(part, &ikey, To::Nobody));
    }
    for (id, name) in &waiting {
        let digest = s.agent_digests().iter().find(|c| c.agent_id == *id);
        let running = digest.is_some_and(|c| c.agent_thread_state == "running");
        // Its run could not start (no login, Pi refused the message): say so, not "Waiting for".
        if let Some(error) = digest.filter(|c| c.agent_thread_state == "error").and_then(|c| c.agent_thread_error.as_deref()) {
            let words = format!("{name} could not run: {error}. The message is kept for its next run.");
            let fix = crate::login_fix::is_login_error(error).then(|| crate::login_fix::inline_fix(s, k, &format!("{key}-fix-{id}"), id)).flatten();
            body = body.child(
                row()
                    .key(format!("{key}-wait-{id}"))
                    .pl(26.0)
                    .gap(8.0)
                    .center_y()
                    .child(ui::para(text(words).font(k.ty.small).color(k.c.danger.icon)).selectable(true).shrink())
                    .children(fix),
            );
            continue;
        }
        let mut w = row().key(format!("{key}-wait-{id}")).gap(8.0).pl(26.0).center_y();
        if let Some(AgentWait::On(words)) = s.agent_wait(id, 60) {
            body = body.child(w.child(crate::waiting::ring(k, 8.0)).child(ui::line(text(words).font(k.ty.small).color(k.c.text_faint))));
            continue;
        }
        if running {
            w = w.child(Spinner::new().size(12.0).color(k.c.icon_muted).build(k));
        }
        let words = if running { format!("{name} is working…") } else { format!("Waiting for {name}") };
        body = body.child(w.child(text(words).font(k.ty.small).color(k.c.text_faint)));
    }
    // Below the reply: Move… (consequential, so a text button) and the thread chips.
    let mut extras = row().key(format!("{key}-extras")).gap(6.0).pl(26.0).flex_wrap().center_y();
    let mut has_extras = !t.threads.is_empty();
    // The router guessed (the agent you last wrote to): offer to move it, while /reroute can.
    if t.newest && t.routes.iter().any(|r| r.guessed) {
        has_extras = true;
        extras = extras.child(
            small_button("Move…", ButtonVariant::Outline)
                .help("The router guessed this captain: send the message to another one (/reroute)")
                .on_press(|s: &mut App| s.move_last())
                .build(k)
                .key(format!("{key}-move")),
        );
    }
    // The threads it started or reported on, each a chip that opens it.
    extras = extras.children(thread_chips(k, &key, &t.threads));
    if has_extras {
        body = body.child(extras);
    }
    // The header's icon actions: Reply (to the agents without one on their name line), Show
    // full reply / less, Open crew, Fold.
    let mut acts = header_actions(format!("{key}-actions"));
    for (id, name) in people.iter().filter(|(id, _)| !replied_inline.contains(&id.as_str())).take(3) {
        acts = acts.child(reply(id, name));
    }
    acts = acts.children(talk_icons(s, k, t, &key, longer, thread));
    if failed {
        let tk = t.key.clone();
        let got = icon_action(&glyphs::CHECK_SMALL, "Got it", "Acknowledge: it stops needing a look and folds to one line")
            .on_press(move |s: &mut App| s.feed.acknowledge(&tk))
            .build(k)
            .key(format!("{key}-ack"));
        acts = row().gap(2.0).center_y().child(got).child(acts);
    }
    let meta = card_meta(s, k, &key, &talk_people(t), (kind, kind_ink), acts, &clock(&t.last, offset));
    let body = col().w_full().gap(8.0).child(meta).child(body);
    let border = if failed { k.c.warning.icon.alpha(0.5) } else { k.c.border_weak };
    col().key(key).w_full().px(14.0).py(12.0).radius(12.0).fill(k.c.surface_raised_base).border(1.0, border).hover_group().child(body)
}

/// The waiting needs-you item one of this talk's replies raised (helmd's `replySeq` stamp).
pub(crate) fn raised_need<'a>(raised: &'a HashMap<(String, i64), needs::Need<'a>>, t: &Talk<'_>) -> Option<&'a needs::Need<'a>> {
    t.replies.iter().find_map(|(_, d)| raised.get(&(d.agent_id.clone(), d.seq?)))
}

/// An exchange that raised a waiting needs-you item: an amber rail and a "⚑ Needs you · agent ·
/// question · waiting 2h 20m" line with Answer above the card. Gone once it is answered or resolved.
fn flagged(k: &Kit, n: &needs::Need<'_>, card: El) -> El {
    let ink = k.c.warning.icon;
    let age = crate::activity::elapsed(n.item.asked_at.as_deref(), needs::now());
    let (cid, iid) = (n.agent_id.to_string(), n.item.id.clone());
    let mut head = row()
        .w_full()
        .gap(8.0)
        .px(14.0)
        .pt(8.0)
        .pb(2.0)
        .center_y()
        .child(text("⚑ Needs you").font(k.ty.small_medium).color(ink))
        .child(ui::line(text(format!("· {} · {}", n.agent_name, n.item.text)).font(k.ty.small).color(k.c.text_muted)).grow(1.0));
    if !age.is_empty() {
        let age = if age == "now" { "waiting just now".to_string() } else { format!("waiting {age}") };
        head = head.child(ui::line(text(age).font(k.ty.small).color(ink)));
    }
    head = head.child(
        small_button("Answer", ButtonVariant::Outline)
            .help("Answer this needs-you item")
            .on_press(move |s: &mut App| s.open_need(&cid, &iid))
            .build(k)
            .key(format!("feed-flag-{}-{}", n.agent_id, n.item.id)),
    );
    // The rail sits in the list's left padding, so the card keeps its full width.
    col()
        .key(format!("feed-flagged-{}-{}", n.agent_id, n.item.id))
        .w_full()
        .radius(12.0)
        .fill(ink.alpha(0.07))
        .child(el().absolute(-7.0, 0.0).w(3.0).h_full().fill(ink).radius(2.0).a11y_hidden())
        .child(head)
        .child(card)
}

/// Under a reply that deferred to its threads: a spinner, who works on it, and how long the question has
/// been open ("Waiting on board-1 for the answer · 12m").
fn pending_line(s: &App, k: &Kit, key: &str, d: &ReplyDetails, q: &ReplyQuestion) -> El {
    let threads = if q.thread_ids.is_empty() { "thread".to_string() } else { q.thread_ids.join(", ") };
    let since = crate::activity::elapsed(Some(&q.asked_at), crate::activity::now_ms());
    let running = q.thread_ids.iter().any(|id| s.activity_of(id).is_some())
        || s.agent_digests().iter().any(|c| c.agent_id == d.agent_id && c.agent_thread_state == "running");
    let mut r = row().key(format!("{key}-pending")).gap(8.0).center_y();
    if let Some(words) = s.threads_wait(&q.thread_ids) {
        return r.child(crate::waiting::ring(k, 8.0)).child(ui::line(text(words).font(k.ty.small).color(k.c.text_faint)));
    }
    if running {
        r = r.child(Spinner::new().size(12.0).color(k.c.icon_muted).build(k));
    }
    let words =
        if since.is_empty() { format!("Waiting on {threads} for the answer") } else { format!("Waiting on {threads} for the answer · {since}") };
    r.child(ui::line(text(words).font(k.ty.small).color(k.c.text_faint)))
}

/// A talk card's header icons after Reply: Show full reply / less (when a reply is longer than
/// its headline), Open crew thread (the agent's thread), Fold (when the user opened a done talk).
fn talk_icons(s: &App, k: &Kit, t: &Talk<'_>, key: &str, longer: bool, thread: Option<String>) -> Vec<El> {
    let mut out = Vec::new();
    if longer {
        let full = s.feed.full(&t.key);
        let tk = t.key.clone();
        let (icon, label) = if full { (&glyphs::CHEVRON_UP, "Show less") } else { (&glyphs::CHEVRON_DOWN, "Show full reply") };
        out.push(icon_action(icon, label, label).on_press(move |s: &mut App| s.feed.toggle_full(&tk)).build(k).key(format!("{key}-full")));
    }
    if let Some(id) = thread {
        let help = format!("Open crew thread {id}");
        out.push(icon_action(&OPEN, "Open crew", help).on_press(move |s: &mut App| s.open_thread(&id)).build(k).key(format!("{key}-thread")));
    }
    {
        let tk = t.key.clone();
        out.push(
            icon_action(&FOLD, "Fold", "Fold back to one line")
                .on_press(move |s: &mut App| s.feed.toggle_open(&tk))
                .build(k)
                .key(format!("{key}-fold")),
        );
    }
    out
}

/// A needs-you card in the timeline: one line saying where it is; open items point down at the
/// pinned strip. A click opens the full card (`view::needs_card`).
fn needs_item(s: &App, k: &Kit, item: &DispatchItem, d: &NeedsYouDetails, card: &needs::Card, open: bool, offset: i64) -> El {
    let key = format!("feed-{}", item.entry_id);
    let ek = item.entry_id.clone();
    let opened = s.feed.is_open(&item.entry_id);
    if opened {
        let fold = icon_action(&FOLD, "Fold", "Fold back to one line")
            .on_press(move |s: &mut App| s.feed.toggle_open(&ek))
            .build(k)
            .key(format!("{key}-fold"));
        return col().key(key.clone()).w_full().child(view::needs_card(s, k, format!("{key}-card"), d, card, vec![fold]));
    }
    let _ = open;
    let first = card.items.first();
    let command = first
        .and_then(|i| d.items.iter().find(|x| x.id == i.id))
        .and_then(|x| x.command.as_ref())
        .and_then(|snap| command::current(s.agent_digests(), s.needs_history.as_ref(), &d.agent_id, &first?.id, Some(snap)));
    let what = first.map(|i| view::one_line(&i.text, 140)).unwrap_or_default();
    let more = if card.items.len() > 1 { format!(" (+{} more)", card.items.len() - 1) } else { String::new() };
    let status = match (&command, card.state) {
        (Some(c), _) => match command::outcome(c) {
            Some((_, words, _)) => words,
            None => "pinned below".into(),
        },
        (None, ItemState::Open | ItemState::Answered) => {
            if card.state == ItemState::Open {
                "pinned below".into()
            } else {
                "answered, waiting for the captain".into()
            }
        }
        (None, _) => {
            first.and_then(|i| i.status.clone()).map(|(a, b, c)| format!("{a}{b}{c}")).unwrap_or_else(|| needs::card_title(card.state, &d.agent_name))
        }
    };
    let (mark, ink) = match (&command, card.state) {
        (Some(c), _) => match command::phase(c) {
            Phase::Proposed => ("$", k.c.warning.icon),
            Phase::Running => ("▶", k.c.text_accent),
            Phase::Ended(0) => ("✓", k.c.success.icon),
            Phase::Ended(_) | Phase::Lost => ("✗", k.c.danger.icon),
            Phase::Declined => ("–", k.c.text_faint),
        },
        (None, ItemState::Open) => ("⚑", k.c.warning.icon),
        (None, st) => view::state_mark(k, st),
    };
    let mut threads: Vec<String> = Vec::new();
    for x in &d.items {
        if let Some(t) = x.thread_id.as_deref().filter(|t| is_work_thread(t) && card.items.iter().any(|ci| ci.id == x.id))
            && !threads.iter().any(|y| y == t)
        {
            threads.push(t.to_string());
        }
    }
    compact_row(k, key, (mark, ink), (&d.agent_name, &d.agent_id), &format!("{what}{more} — {status}"), &threads, &clock(&item.timestamp, offset))
        .role("button")
        .label(format!("Show the card: {what}"))
        .on_press(move |s: &mut App| s.feed.toggle_open(&ek))
}

/// A rollup row: "3 thread updates: board-4 started · …"; a click lists each one.
fn lines_view(s: &App, k: &Kit, l: &Lines, open: bool, offset: i64) -> El {
    let first = l.lines.first().map(|x| x.key.clone()).unwrap_or_default();
    let key = format!("feed-{first}");
    let time = clock(l.lines.last().map(|x| x.time.as_str()).unwrap_or(""), offset);
    let line_mark = |x: &Line| -> (&'static str, Color) {
        match x.lifecycle.as_deref() {
            Some(lc) => view::lifecycle_mark(k, lc),
            None => ("·", view::level_color(k, &x.level)),
        }
    };
    if l.lines.len() == 1 {
        let x = &l.lines[0];
        let (mark, ink) = line_mark(x);
        if let Some(n) = &x.notice {
            let fixed = crate::notice_actions::all_done(s, n);
            let (mark, ink) = if fixed { ("✓", k.c.success.icon) } else { (mark, ink) };
            let what = if fixed { format!("{} (fixed)", plain(&x.text)) } else { plain(&x.text) };
            let head = compact_row(k, format!("{key}-head"), (mark, ink), ("Helm", ""), &what, &[], &time);
            let mut c = col().key(key.clone()).w_full().gap(4.0).child(head);
            if let Some(bar) = crate::notice_actions::bar(s, k, &key, n) {
                c = c.child(bar.pl(34.0).pr(14.0).pb(4.0));
            }
            return c;
        }
        let who = if l.kind == LinesKind::Thread { "Crew" } else { "Helm" };
        let threads: Vec<String> = x.thread_id.iter().filter(|t| is_work_thread(t)).cloned().collect();
        let mut r = compact_row(k, key, (mark, ink), (who, ""), &plain(&x.text), &threads, &time);
        if let Some(id) = x.thread_id.clone() {
            r = r.role("button").label(format!("Open crew thread {id}")).on_press(move |s: &mut App| s.open_thread(&id));
        }
        return r;
    }
    let failed = l.lines.iter().any(|x| x.lifecycle.as_deref() == Some("failed") || x.level == "error");
    let (mark, ink) = if failed { ("!", k.c.warning.icon) } else { ("≡", k.c.text_faint) };
    let (who, noun) = match l.kind {
        LinesKind::Thread => ("Crew", "crew updates"),
        LinesKind::Notes => ("Helm", "notes"),
    };
    let summary = l.lines.iter().rev().take(3).map(|x| view::one_line(&plain(&x.text), 60)).collect::<Vec<_>>().join(" · ");
    let fk = first.clone();
    let head = compact_row(k, format!("{key}-head"), (mark, ink), (who, ""), &format!("{} {noun}: {summary}", l.lines.len()), &[], &time)
        .role("button")
        .label(format!("{} {noun}", if open { "Hide the" } else { "Show the" }))
        .on_press(move |s: &mut App| s.feed.toggle_open(&fk));
    let mut c = col().key(key).w_full().gap(0.0).child(head);
    if open {
        for x in &l.lines {
            let (m, ink) = line_mark(x);
            let mut r = row()
                .key(format!("feed-line-{}", x.key))
                .w_full()
                .gap(8.0)
                .pl(34.0)
                .pr(14.0)
                .py(2.0)
                .child(text(m).font(k.ty.small_medium).color(ink).w(12.0))
                .child(ui::line(text(plain(&x.text)).font(k.ty.small).color(k.c.text_faint)).grow(1.0));
            let ids: Vec<String> = x.thread_id.iter().filter(|t| is_work_thread(t)).cloned().collect();
            if let Some(chips) = thread_chips(k, &format!("feed-line-{}", x.key), &ids) {
                r = r.child(chips);
            }
            r = r.child(text(clock(&x.time, offset)).font(k.ty.small).color(k.c.text_faint));
            if let Some(id) = x.thread_id.clone() {
                r = r.role("button").label(format!("Open crew thread {id}")).on_press(move |s: &mut App| s.open_thread(&id));
            }
            c = c.child(r);
        }
    }
    c
}

// ---------------------------------------------------------------- pinned needs-you

/// The open needs-you items of every agent, right above the composer: options as buttons (one
/// click answers), proposed commands with Run / Copy / Decline, answered items quiet until their
/// agent resolves them. None when nothing needs you. A command leaves once Run is clicked: it
/// runs in the command dock (`dock.rs`).
pub fn pinned(s: &App, k: &Kit) -> Option<El> {
    // Parked items are not here: they live in their agent's pane (`view/agent.rs`).
    let list: Vec<_> = needs::entries(s.agent_digests()).into_iter().filter(|n| !n.parked()).collect();
    let delivered = crate::tasks::delivered_list(s);
    if list.is_empty() && delivered.is_empty() {
        return None;
    }
    let now = needs::now();
    let open = list.iter().filter(|n| !n.answered()).count() + delivered.len();
    let mut c = col().key("needs").role("group").label("Needs you").w_full().gap(2.0).px(10.0).py(6.0);
    if !list.is_empty() {
        let mut title = vec![if open > 0 { format!("{open} need{} your call", if open == 1 { "s" } else { "" }) } else { String::new() }];
        let answered = list.iter().filter(|n| n.answered()).count();
        if answered > 0 {
            title.push(format!("{answered} answered, waiting for the captain"));
        }
        title.retain(|t| !t.is_empty());
        // `entries` lists open items oldest first: the first one has waited longest.
        let oldest = list.iter().find(|n| !n.answered()).and_then(|n| crate::activity::secs_since(n.item.asked_at.as_deref(), now));
        c = c.child(
            row()
                .w_full()
                .gap(8.0)
                .px(6.0)
                .pb(2.0)
                .center_y()
                .child(text("⚑").font(k.ty.small_medium).color(if open > 0 { k.c.warning.icon } else { k.c.success.icon }))
                .child(ui::line(text(title.join(" · ")).font(k.ty.small_medium).color(k.c.text_muted)).grow(1.0))
                .children(
                    oldest.map(|secs| text(format!("oldest waiting {}", crate::activity::waited(secs))).font(k.ty.small).color(waited_ink(k, secs))),
                ),
        );
    }
    for n in &list {
        c = c.child(tray_row(s, k, n, now));
    }
    for (agent_id, name, t) in &delivered {
        c = c.child(delivered_row(s, k, agent_id, name, t, now));
    }
    let tint = if open > 0 { k.c.warning.icon.alpha(0.45) } else { k.c.border_weak };
    // Capped: with many open items the strip scrolls instead of pushing the feed away.
    let boxed = col()
        .key("needs-scroll")
        .w_full()
        .max_h(340.0)
        .scroll(ScrollSpec { stick_bottom: false })
        .child(c)
        .max_w(820.0)
        .radius(k.radius.lg)
        .fill(k.c.surface_weak)
        .border(1.0, tint);
    Some(col().w_full().items_center().px(20.0).pt(6.0).child(boxed))
}

/// *Park* (set the item aside: out of the tray and the counts, still open and answerable, the agent
/// is not told) or, on a parked item, *Unpark*. Inline, no dialog.
pub fn park_button(s: &App, k: &Kit, key: &str, agent_id: &str, item_id: &str, parked: bool) -> El {
    let (c2, i2) = (agent_id.to_string(), item_id.to_string());
    small_button(if parked { "Unpark" } else { "Park" }, ButtonVariant::GhostMuted)
        .disabled(!s.connected())
        .help(if parked {
            "Put it back in the tray"
        } else {
            "Set it aside for now: it stays open and you can still answer it, but it leaves the tray and the counts"
        })
        .on_press(move |s: &mut App| s.park_need(&c2, &i2, !parked))
        .build(k)
        .key(format!("{key}-park"))
}

/// Past this, how long an item has waited reads amber.
const LONG_WAIT_SECS: i64 = 4 * 3600;

fn waited_ink(k: &Kit, secs: i64) -> Color {
    if secs >= LONG_WAIT_SECS { k.c.warning.icon } else { k.c.text_faint }
}

/// At most this many characters of option labels show as buttons in a compact tray row; with more
/// only the recommended option does, and *More…* opens the panel with all of them.
const TRAY_OPTION_CHARS: usize = 36;

/// One line of the pinned tray: ⚑, the agent, the question (one line; the whole text in its
/// tooltip and the panel), its thread chip and icons, the answers, and how long it has waited.
/// A proposed command, an answered item and an item opened with *Why?* keep the full row
/// ([`pinned_row`]): a command shows its exact text before Run.
fn tray_row(s: &App, k: &Kit, n: &needs::Need<'_>, now: i64) -> El {
    // An answer on its way (or one that failed) shows under the full row.
    let quiet = s.need.as_ref().filter(|p| p.quiet && p.agent_id == n.agent_id && p.item_id == n.item.id);
    let sending = quiet.is_some_and(|p| p.sending || p.error.is_some());
    if n.item.command.is_some() {
        return pinned_row(s, k, n, now);
    }
    let expandable = needs::has_details(n.item);
    let expanded = expandable && !n.answered() && s.need_expanded(n.agent_id, &n.item.id);
    let key = format!("need-{}-{}", n.agent_id, n.item.id);
    let (cid, iid) = (n.agent_id.to_string(), n.item.id.clone());
    let link = link_action(s, k, format!("{key}-link"), n.item.link.as_deref());
    let thread = n.item.thread_id.clone().filter(|t| !is_work_thread(t) && n.item.source.is_none()).map(|thread| {
        icon_action(&OPEN, "Open crew", format!("Open crew thread {thread}"))
            .on_press(move |s: &mut App| s.open_thread(&thread))
            .build(k)
            .key(format!("{key}-thread"))
    });
    let talk = conversation_action(k, &key, n.agent_id, n.item);
    if n.answered() {
        return answered_row(k, n, &key, now, link, talk);
    }
    let mut acts = row().gap(6.0).center_y();
    if let Some(thread) = n.item.link.as_deref().and_then(crate::review::parse_link) {
        let i2 = iid.clone();
        acts = acts.child(crate::review::review_button(k, format!("{key}-review"), move |s: &mut App| s.open_review(&thread, Some(i2.clone()))));
    }
    if let Some(pr) = &n.item.pull_request {
        acts = acts.children(crate::pulls::item_actions(s, k, &key, n.agent_id, pr));
    }
    let options = &n.item.options;
    let first = needs::recommended(n.item).unwrap_or(0);
    let all = options.len() <= 2 && options.iter().map(|o| o.label.chars().count()).sum::<usize>() <= TRAY_OPTION_CHARS;
    for (i, o) in options.iter().enumerate().filter(|(i, _)| all || *i == first) {
        let (c2, i2, label) = (cid.clone(), iid.clone(), o.label.clone());
        let mut b = small_button(&o.label, if i == first { ButtonVariant::Submit } else { ButtonVariant::Outline })
            .disabled(sending || !s.connected())
            .on_press(move |s: &mut App| s.quick_answer(&c2, &i2, &label));
        if let Some(d) = &o.description {
            b = b.help(d.clone());
        }
        acts = acts.child(b.build(k).key(format!("{key}-opt-{i}")));
    }
    let more = if options.is_empty() {
        Some("Answer…")
    } else if !all {
        Some("More…")
    } else if needs::allows_text(n.item) {
        Some("Other…")
    } else {
        None
    };
    if let Some(label) = more {
        let (c2, i2) = (cid.clone(), iid.clone());
        acts = acts.child(
            small_button(label, ButtonVariant::Ghost).on_press(move |s: &mut App| s.open_need(&c2, &i2)).build(k).key(format!("{key}-answer")),
        );
    }
    acts = acts.child(park_button(s, k, &key, n.agent_id, &n.item.id, n.parked()));
    // The toggle keeps its slot in both states (a chevron that turns); rows without context keep
    // the slot empty so the icons line up from row to row.
    if expandable {
        let (c2, i2) = (cid.clone(), iid.clone());
        let (glyph, words, help) = if expanded {
            (&glyphs::CHEVRON_UP, "Less", "Less")
        } else {
            (&glyphs::CHEVRON_DOWN, "Why?", "Why? The captain's context and what each option changes")
        };
        acts = acts.child(
            icon_action(glyph, words, help).on_press(move |s: &mut App| s.toggle_need_expanded(&c2, &i2)).build(k).key(format!("{key}-expand")),
        );
    } else {
        acts = acts.child(row().w(TOGGLE_SLOT_W));
    }
    // A doc's open decisions (`artifact:<id>`): cancel the plan from here too (`decide.rs`).
    if let Some(aid) = crate::decide::decision_item_artifact(&n.item.id).filter(|_| wide(s, DROP_CANCEL_BELOW_W)) {
        let (c2, a2, title) = (cid.clone(), aid.to_string(), crate::decide::decision_item_title(&n.item.text).to_string());
        acts = acts.child(
            small_button("Cancel plan", ButtonVariant::GhostMuted)
                .disabled(!s.connected())
                .help("Drop the document's open decisions and tell the captain not to act on them")
                .on_press(move |s: &mut App| s.cancel_plan_start(&c2, &a2, &title, None))
                .build(k)
                .key(format!("{key}-cancel-plan")),
        );
    }
    let secs = crate::activity::secs_since(n.item.asked_at.as_deref(), now);
    let parked = n.parked();
    let waited = if parked {
        text(n.parked_label(now)).key(format!("{key}-waited")).font(k.ty.small).color(k.c.text_faint)
    } else {
        text(secs.map(crate::activity::waited).unwrap_or_default())
            .key(format!("{key}-waited"))
            .font(k.ty.small)
            .color(secs.map_or(k.c.text_faint, |secs| waited_ink(k, secs)))
    };
    // A parked row is muted: it is set aside, not asking.
    let (mark_ink, name_ink, text_ink) =
        if parked { (k.c.text_faint, k.c.text_muted, k.c.text_muted) } else { (k.c.warning.icon, k.c.text_base, k.c.text_base) };
    let head = row()
        .gap(8.0)
        .center_y()
        .child(text("⚑").font(k.ty.small_medium).color(mark_ink).w(12.0))
        .child(
            row()
                .key(format!("{key}-agent"))
                .center_y()
                .shrink()
                .min_w(TRAY_NAME_MIN_W)
                .on_press({
                    let (c2, i2) = (cid.clone(), iid.clone());
                    move |s: &mut App| s.toggle_need_expanded(&c2, &i2)
                })
                .child(text(n.agent_name.to_string()).font(k.ty.small_medium).color(name_ink).truncate().max_w(110.0).shrink()),
        )
        .child(
            ui::line(text(n.item.text.clone()).key(format!("{key}-text")).help(n.item.text.clone()).font(k.ty.small).color(text_ink))
                .grow(1.0)
                .on_press({
                    let (c2, i2) = (cid.clone(), iid.clone());
                    move |s: &mut App| s.toggle_need_expanded(&c2, &i2)
                }),
        )
        .children(
            n.item.thread_id.as_deref().filter(|t| is_work_thread(t) && wide(s, DROP_CHIP_BELOW_W)).map(|t| thread_chip(k, format!("{key}-chip"), t)),
        )
        .child(header_actions(format!("{key}-icons")).children(link).children(thread).children(talk));
    // One line when the tray is wide enough for the question next to its answers (the question
    // takes what is left, at least TRAY_QUESTION_MIN_W); narrower, the answers wrap under it.
    // The header is the same whether the row is open or not; opening only adds the body and footer.
    let header = row()
        .w_full()
        .flex_wrap()
        .gap(8.0)
        .center_y()
        .child(head.w(TRAY_QUESTION_MIN_W).grow(1.0).shrink().min_w(TRAY_HEAD_MIN_W))
        .child(acts.flex_wrap().shrink().min_w(0.0).child(waited.w(if parked { 96.0 } else { 56.0 }).justify_end()));
    let mut r = col().key(key.clone()).w_full().gap(4.0).px(6.0).py(2.0).radius(6.0).hover_group().hover_fill(k.c.surface_raised_hover).child(header);
    if expanded {
        r = r.children(expanded_body(s, k, n, &key, all, sending));
    } else {
        if sending {
            r = r.child(ui::line(text("Sending…").font(k.ty.small).color(k.c.text_faint)).pl(20.0));
        }
        if let Some(e) = quiet.and_then(|p| p.error.clone()) {
            r = r.child(ui::para(text(e).key(format!("{key}-error")).font(k.ty.small).color(k.c.danger.icon)).pl(20.0));
        }
    }
    r
}

/// A delivered task as a tray row: ◆ (blue, not the ⚑ flag), the agent, the title, the task chip,
/// ↗ Open, Accept, Request changes…, the chevron and its age. The outcome and the Request-changes
/// field are in the expanded body, so the collapsed row is one line.
pub(crate) fn delivered_row(s: &App, k: &Kit, agent_id: &str, agent_name: &str, t: &crate::protocol::TaskInfo, now: i64) -> El {
    let tid = t.task.id.clone();
    let key = format!("delivered-{tid}");
    let outcome = t.task.outcome.as_deref().map(str::trim).filter(|o| !o.is_empty());
    let changes = crate::tasks::changes_form(s, k, &key, agent_id, &tid);
    let expandable = outcome.is_some();
    let expanded = changes.is_some() || (expandable && s.need_expanded(agent_id, &tid));
    let toggle = {
        let (c2, i2) = (agent_id.to_string(), tid.clone());
        move |s: &mut App| s.toggle_need_expanded(&c2, &i2)
    };
    let open_url = crate::tasks::delivered_url(s, agent_id, &tid);
    let open = {
        let (url, t2) = (open_url.clone(), tid.clone());
        small_button("↗ Open", ButtonVariant::GhostMuted)
            .help(if open_url.is_some() { "Open what it delivered" } else { "Open its thread" })
            .on_press(move |s: &mut App| match &url {
                Some(url) => s.open_link_expanded(url),
                None => s.open_thread(&t2),
            })
            .build(k)
            .key(format!("{key}-open"))
    };
    let roomy = wide(s, DROP_CANCEL_BELOW_W);
    let head = row()
        .gap(8.0)
        .center_y()
        .child(text("◆").key(format!("{key}-mark")).font(k.ty.small_medium).color(k.c.info.icon).w(12.0))
        .child(
            text(agent_name.to_string())
                .key(format!("{key}-agent"))
                .font(k.ty.small_medium)
                .color(k.c.text_base)
                .truncate()
                .min_w(TRAY_NAME_MIN_W)
                .max_w(110.0)
                .shrink(),
        )
        .child(
            ui::line(text(t.task.title.clone()).key(format!("{key}-text")).help(t.task.title.clone()).font(k.ty.small).color(k.c.text_base))
                .grow(1.0)
                .on_press(toggle.clone()),
        )
        .children((wide(s, DROP_CHIP_BELOW_W)).then(|| thread_chip(k, format!("{key}-chip"), &tid)))
        .children(roomy.then(|| header_actions(format!("{key}-icons")).child(open.clone())));
    // Narrow: Open wraps down with the buttons so the title keeps its room.
    let mut acts = row().gap(6.0).center_y().children((!roomy).then_some(open)).children(crate::tasks::delivery_list(s, k, &key, agent_id, &tid));
    acts = acts.child(if expandable {
        icon_action(if expanded { &glyphs::CHEVRON_UP } else { &glyphs::CHEVRON_DOWN }, if expanded { "Less" } else { "Details" }, "The outcome")
            .on_press(toggle)
            .build(k)
            .key(format!("{key}-expand"))
    } else {
        row().w(TOGGLE_SLOT_W)
    });
    let secs = crate::activity::secs_since(Some(&t.task.updated_at), now);
    let age = text(secs.map(crate::activity::waited).unwrap_or_default())
        .key(format!("{key}-waited"))
        .font(k.ty.small)
        .color(secs.map_or(k.c.text_faint, |secs| waited_ink(k, secs)));
    let header = row()
        .w_full()
        .flex_wrap()
        .gap(8.0)
        .center_y()
        .child(head.w(TRAY_QUESTION_MIN_W).grow(1.0).shrink().min_w(TRAY_HEAD_MIN_W))
        .child(acts.flex_wrap().shrink().min_w(0.0).child(age.w(56.0).justify_end()));
    let mut r = col()
        .key(key.clone())
        .role("group")
        .label(format!("{agent_name} delivered {}", t.task.title))
        .w_full()
        .gap(4.0)
        .px(6.0)
        .py(2.0)
        .radius(6.0)
        .hover_group()
        .hover_fill(k.c.surface_raised_hover)
        .child(header);
    if expanded {
        if let Some(o) = outcome {
            r = r.child(ui::para(text(o.to_string()).key(format!("{key}-outcome")).font(k.ty.small).color(k.c.text_muted)).pl(20.0));
        }
        if let Some(f) = changes {
            r = r.child(col().w_full().pl(20.0).child(f));
        }
    }
    r
}

/// The width the toggle's slot keeps in a row without one (an icon button, small).
const TOGGLE_SLOT_W: f32 = 28.0;

/// What opening a tray row adds under its unchanged header: the agent's context, what each option
/// changes, then a footer with only the actions the header does not have (the options it left
/// out, Open conversation).
fn expanded_body(s: &App, k: &Kit, n: &needs::Need<'_>, key: &str, all: bool, sending: bool) -> Vec<El> {
    let (cid, iid) = (n.agent_id.to_string(), n.item.id.clone());
    let mut out = Vec::new();
    if let Some(context) = n.item.context.as_deref() {
        out.push(
            col()
                .key(format!("{key}-context"))
                .w_full()
                .shrink()
                .pl(20.0)
                .pr(8.0)
                .child(links::markdown(context.to_string()).style(compact_markdown(k)).selectable(true).build(k)),
        );
    }
    let mut md = String::new();
    for o in n.item.options.iter().take(4) {
        if let Some(d) = &o.description {
            let star = if o.recommended { " (recommended)" } else { "" };
            md.push_str(&format!("- **{}**{star}: {d}\n", o.label));
        }
    }
    if !md.is_empty() {
        out.push(
            col()
                .key(format!("{key}-descriptions"))
                .w_full()
                .shrink()
                .pl(20.0)
                .pr(8.0)
                .child(links::markdown(md).style(compact_markdown(k)).selectable(true).build(k)),
        );
    }
    let first = needs::recommended(n.item).unwrap_or(0);
    let mut foot = row().key(format!("{key}-footer")).w_full().gap(6.0).pl(20.0).center_y().flex_wrap();
    let mut any = false;
    if !all {
        for (i, o) in n.item.options.iter().enumerate().take(4).filter(|(i, _)| *i != first) {
            let (c2, i2, label) = (cid.clone(), iid.clone(), o.label.clone());
            foot = foot.child(
                small_button(&o.label, ButtonVariant::Outline)
                    .disabled(sending || !s.connected())
                    .on_press(move |s: &mut App| s.quick_answer(&c2, &i2, &label))
                    .build(k)
                    .key(format!("{key}-opt-{i}")),
            );
            any = true;
        }
    }
    if let Some(source) = n.item.source.clone() {
        let c2 = cid.clone();
        foot = foot.child(
            small_button("Open conversation", ButtonVariant::GhostMuted)
                .icon(&OPEN)
                .help("The captain's conversation, at the turn that asked this")
                .on_press(move |s: &mut App| s.open_need_source(&c2, &source))
                .build(k)
                .key(format!("{key}-open-conversation")),
        );
        any = true;
    }
    if any {
        out.push(foot);
    }
    if sending {
        out.push(ui::line(text("Sending…").font(k.ty.small).color(k.c.text_faint)).pl(20.0));
    }
    s.need.as_ref().filter(|p| p.quiet && p.agent_id == n.agent_id && p.item_id == n.item.id).and_then(|p| p.error.clone()).into_iter().for_each(
        |e| {
            out.push(ui::para(text(e).key(format!("{key}-error")).font(k.ty.small).color(k.c.danger.icon)).pl(20.0));
        },
    );
    out
}

/// An answered item on one line: ✓, agent, the muted question (truncated first), then the answer in
/// green where the buttons were (truncated, full text in its tooltip), the thread chip, the links
/// and the state.
fn answered_row(k: &Kit, n: &needs::Need<'_>, key: &str, now: i64, link: Option<El>, talk: Option<El>) -> El {
    let said = needs::answer_text(n.item);
    let full = if n.item.elicitation.is_some() {
        format!("✓ {said} · {}", needs::WAITING_IN_BROWSER)
    } else {
        format!("✓ {said} · waiting for {}", n.agent_name)
    };
    row()
        .key(key.to_string())
        .w_full()
        .gap(8.0)
        .px(6.0)
        .py(2.0)
        .radius(6.0)
        .center_y()
        .hover_group()
        .hover_fill(k.c.surface_raised_hover)
        .child(text("✓").font(k.ty.small_medium).color(k.c.success.icon).w(12.0))
        .child(
            text(n.agent_name.to_string()).key(format!("{key}-agent")).font(k.ty.small_medium).color(k.c.text_base).truncate().max_w(110.0).shrink(),
        )
        .child(
            ui::line(text(n.item.text.clone()).key(format!("{key}-text")).help(n.item.text.clone()).font(k.ty.small).color(k.c.text_faint))
                .grow(1.0)
                .shrink()
                .min_w(0.0),
        )
        .child(text(full.clone()).key(format!("{key}-answered")).help(full).font(k.ty.small).color(k.c.success.icon).truncate().max_w(260.0).shrink())
        .children(n.item.thread_id.as_deref().filter(|t| is_work_thread(t)).map(|t| thread_chip(k, format!("{key}-chip"), t)))
        .child(header_actions(format!("{key}-icons")).children(link).children(talk))
        .child(
            ui::line(
                text(
                    crate::activity::secs_since(n.item.asked_at.as_deref(), now)
                        .filter(|_| false)
                        .map(crate::activity::waited)
                        .unwrap_or_else(|| n.state_label(now)),
                )
                .font(k.ty.small)
                .color(k.c.text_faint),
            )
            .w(56.0)
            .justify_end(),
        )
}

/// The width a tray row's question keeps before its answers wrap under it.
const TRAY_QUESTION_MIN_W: f32 = 280.0;

/// The least a row's head (marker, agent, title) is squeezed to: past it the controls wrap under
/// it, so the name and the title never vanish (the title truncates instead).
const TRAY_HEAD_MIN_W: f32 = 170.0;
/// The least the agent name and the title keep inside the head.
const TRAY_NAME_MIN_W: f32 = 40.0;
/// Narrower windows drop the lower-priority controls: the thread chip first, then Cancel plan.
const DROP_CHIP_BELOW_W: f32 = 640.0;
const DROP_CANCEL_BELOW_W: f32 = 520.0;

/// The window is at least `w` wide (0 before the first layout).
fn wide(s: &App, w: f32) -> bool {
    s.win_w >= w
}

/// A pinned command row's buttons: Run / Open in terminal / Decline (the strip only holds
/// commands not run yet; a running one is in the dock). Why and where it runs are in the row's
/// tooltip and its conversation.
fn command_acts(s: &App, k: &Kit, n: &needs::Need<'_>, key: &str) -> El {
    let (cid, iid) = (n.agent_id.to_string(), n.item.id.clone());
    let busy = s.commands.pending(n.agent_id, &n.item.id);
    let offline = !s.connected();
    let mut acts = row().gap(6.0).pl(20.0).center_y().flex_wrap();
    let (c2, i2) = (cid.clone(), iid.clone());
    acts = acts.child(
        small_button(if busy { "Starting…" } else { "Run" }, ButtonVariant::Submit)
            .icon(&glyphs::TRIANGLE_RIGHT)
            .disabled(busy || offline)
            .help("Run it now here: its terminal opens in the running dock, where you can answer its prompts")
            .on_press(move |s: &mut App| s.run_proposed(&c2, &i2, true))
            .build(k)
            .key(format!("{key}-run")),
    );
    let (c2, i2) = (cid.clone(), iid.clone());
    acts = acts.child(
        small_button("Open in terminal", ButtonVariant::Outline)
            .disabled(busy || offline)
            .help(format!("Run it in {} instead; the result still goes back", crate::run::terminal_name()))
            .on_press(move |s: &mut App| s.run_proposed(&c2, &i2, false))
            .build(k)
            .key(format!("{key}-external")),
    );
    let (c2, i2) = (cid.clone(), iid.clone());
    acts.child(
        small_button("Decline", ButtonVariant::GhostMuted)
            .disabled(busy || offline)
            .on_press(move |s: &mut App| s.decline_proposed(&c2, &i2))
            .build(k)
            .key(format!("{key}-decline")),
    )
    .child(park_button(s, k, key, &cid, &iid, n.parked()))
}

/// A proposed command's card (the exact command, Run / Open in terminal / Decline).
pub(crate) fn pinned_row(s: &App, k: &Kit, n: &needs::Need<'_>, now: i64) -> El {
    let key = format!("need-{}-{}", n.agent_id, n.item.id);
    // How long an open item has waited (amber when long), as in the compact rows; else its state.
    let waited = crate::activity::secs_since(n.item.asked_at.as_deref(), now).filter(|_| !n.answered());
    let age = waited.map_or_else(|| n.state_label(now), crate::activity::waited);
    let age_ink = waited.map_or(k.c.text_faint, |secs| waited_ink(k, secs));
    // The item's design doc or web link, first among the header icons.
    let link = link_action(s, k, format!("{key}-link"), n.item.link.as_deref());
    let head = |mark: &'static str, ink: Color, acts: Vec<El>| {
        row()
            .w_full()
            .gap(8.0)
            .center_y()
            .child(text(mark).font(k.ty.small_medium).color(ink).w(12.0))
            .child(
                text(n.agent_name.to_string())
                    .key(format!("{key}-agent"))
                    .font(k.ty.small_medium)
                    .color(k.c.text_base)
                    .truncate()
                    .max_w(140.0)
                    .shrink(),
            )
            .child(
                ui::para(text(n.item.text.clone()).font(k.ty.small).color(if n.answered() { k.c.text_faint } else { k.c.text_base }))
                    .max_lines(2)
                    .grow(1.0),
            )
            .children(n.item.thread_id.as_deref().filter(|t| is_work_thread(t)).map(|t| thread_chip(k, format!("{key}-chip"), t)))
            .child(header_actions(format!("{key}-icons")).children(acts))
            .child(ui::line(text(age.clone()).font(k.ty.small).color(age_ink)).max_w(140.0))
    };
    let mut r = col().key(key.clone()).w_full().gap(6.0).px(6.0).py(4.0).radius(8.0).hover_group();
    if let Some(cmd) = &n.item.command {
        // A proposed command not run yet: the exact command and Run / Open in terminal /
        // Decline. Once run it leaves for the command dock (`dock.rs`).
        let copied = cmd.command.clone();
        let copy = icon_action(&glyphs::COPY, "Copy", "Copy the command")
            .on_press(move |_: &mut App, tx: &mut Tx| tx.copy(copied.clone()))
            .build(k)
            .key(format!("{key}-copy"));
        r = r
            .child(head("$", k.c.warning.icon, link.into_iter().chain([copy]).chain(conversation_action(k, &key, n.agent_id, n.item)).collect()))
            .child(
                text(cmd.command.clone())
                    .key(format!("{key}-code"))
                    .font(k.ty.small.mono())
                    .color(k.c.text_strong)
                    .wrap_anywhere()
                    .max_lines(4)
                    .selectable(true)
                    .px(10.0)
                    .py(6.0)
                    .radius(6.0)
                    .fill(k.c.surface_raised_base)
                    .ml(20.0),
            );
        r = r.child(command_acts(s, k, n, &key));
        if let Some(e) = s.commands.error(n.agent_id, &n.item.id) {
            r = r.child(ui::para(text(e.to_string()).font(k.ty.small).color(k.c.danger.icon)).pl(20.0));
        }
        return r;
    }
    r
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn item(v: serde_json::Value) -> DispatchItem {
        serde_json::from_value(v).unwrap()
    }

    fn helm(id: &str, t: &str, kind: &str, details: serde_json::Value) -> DispatchItem {
        item(json!({ "entryId": id, "timestamp": t, "role": "helm", "customType": kind, "text": "", "details": details }))
    }

    fn routed(id: &str, t: &str, msg: &str, agent: &str, text: &str) -> DispatchItem {
        helm(
            id,
            t,
            "helm-routed",
            json!({ "messageId": msg, "text": text, "agentId": agent, "agentName": agent, "step": "address", "delivery": "queue" }),
        )
    }

    fn reply(id: &str, t: &str, agent: &str, to: Option<&str>, text: &str) -> DispatchItem {
        let mut d = json!({ "agentId": agent, "agentName": agent, "threadId": format!("{agent}-agent"), "text": text });
        if let Some(to) = to {
            d["inReplyTo"] = json!(to);
        }
        helm(id, t, "helm-reply", d)
    }

    fn notice(id: &str, t: &str, lifecycle: Option<&str>, text: &str) -> DispatchItem {
        let mut d = json!({ "level": "info", "text": text, "agentId": "board", "threadId": "board-4" });
        if let Some(l) = lifecycle {
            d["lifecycle"] = json!(l);
        }
        helm(id, t, "helm-notice", d)
    }

    fn kinds(items: &[Item<'_>]) -> Vec<String> {
        items
            .iter()
            .map(|i| match i {
                Item::Talk(t) => format!("talk:{}+{}r+{}h", t.key, t.replies.len(), t.helm.len()),
                Item::Needs(i, ..) => format!("needs:{}", i.entry_id),
                Item::Lines(l) => format!("{:?}:{}", l.kind, l.lines.len()),
                Item::Handoff(i, d) => format!("handoff:{}:{}>{}", i.entry_id, d.from_agent_id, d.to_agent_id),
                Item::Ran(r) => r.key.clone(),
            })
            .collect()
    }

    fn feed(items: &[DispatchItem]) -> Vec<Item<'_>> {
        let timeline: Vec<Entry<'_>> = items.iter().map(Entry::Item).collect();
        project(&timeline, None)
    }

    #[test]
    fn a_message_and_its_replies_are_one_item() {
        let items = [
            routed("e1", "2026-11-24T17:30:00Z", "m1", "board", "fix the test"),
            routed("e2", "2026-11-24T17:31:00Z", "m2", "docs", "update the guide"),
            reply("e3", "2026-11-24T17:34:00Z", "board", Some("m1"), "Found it. The test raced."),
            reply("e4", "2026-11-24T17:35:00Z", "docs", None, "Done. Added a section."),
            reply("e5", "2026-11-24T17:36:00Z", "ops", Some("m9"), "Unrelated news."),
        ];
        let f = feed(&items);
        // e1 moves below e2: its reply came later; ops' reply answers nothing here.
        assert_eq!(kinds(&f), ["talk:e1+1r+0h", "talk:e2+1r+0h", "talk:e5+1r+0h"]);
        let Item::Talk(t) = &f[0] else { panic!() };
        assert_eq!(t.last, "2026-11-24T17:34:00Z");
        assert!(t.waiting().is_empty());
    }

    #[test]
    fn a_stopped_run_ends_the_wait() {
        let mut stopped = reply("e2", "2026-11-24T17:31:00Z", "board", Some("m1"), "");
        stopped.details.as_mut().unwrap()["stopped"] = json!(true);
        // The outcome is part of the stored item, so it reads the same after a restart.
        let items = [routed("e1", "2026-11-24T17:30:00Z", "m1", "board", "try again"), stopped];
        let f = feed(&items);
        let Item::Talk(t) = &f[0] else { panic!() };
        assert!(t.waiting().is_empty());
        assert!(t.stopped() && !t.failed() && !t.finished());
        // A later message to the same agent waits as usual.
        let items = [items[0].clone(), items[1].clone(), routed("e3", "2026-11-24T17:32:00Z", "m2", "board", "again")];
        let f = feed(&items);
        let Item::Talk(t) = &f[1] else { panic!() };
        assert_eq!(t.waiting(), [("board", "board")]);
    }

    #[test]
    fn dispatch_answers_and_tools_join_the_message() {
        let items = [
            item(json!({ "entryId": "u", "timestamp": "2026-11-24T17:36:00Z", "role": "user", "text": "what's up?" })),
            item(json!({ "entryId": "a1", "timestamp": "2026-11-24T17:36:04Z", "role": "assistant", "text": "", "toolCalls": ["helm_status"] })),
            item(json!({ "entryId": "t", "timestamp": "2026-11-24T17:36:05Z", "role": "tool", "toolName": "helm_status", "text": "3" })),
            item(json!({ "entryId": "a2", "timestamp": "2026-11-24T17:36:09Z", "role": "assistant", "text": "Two agents are busy." })),
        ];
        let f = feed(&items);
        assert_eq!(kinds(&f), ["talk:u+0r+3h"]);
        let Item::Talk(t) = &f[0] else { panic!() };
        assert_eq!(talk_headline(t), "Two agents are busy.");
    }

    #[test]
    fn a_split_message_is_one_item_with_both_replies() {
        let first = helm(
            "r1",
            "2026-11-24T17:30:00Z",
            "helm-routed",
            json!({ "messageId": "m1", "text": "fix it.", "agentId": "board", "agentName": "Board",
            "step": "address", "delivery": "queue", "split": { "index": 1, "count": 2, "message": "@board fix it. @docs note it." } }),
        );
        let second = helm(
            "r2",
            "2026-11-24T17:30:00Z",
            "helm-routed",
            json!({ "messageId": "m2", "text": "note it.", "agentId": "docs", "agentName": "Docs",
            "step": "address", "delivery": "queue", "split": { "index": 2, "count": 2 } }),
        );
        let items = [first, second, reply("p1", "2026-11-24T17:32:00Z", "docs", Some("m2"), "Noted.")];
        let f = feed(&items);
        assert_eq!(kinds(&f), ["talk:r1+1r+0h"]);
        let Item::Talk(t) = &f[0] else { panic!() };
        assert_eq!(t.message.as_deref(), Some("@board fix it. @docs note it."));
        assert_eq!(t.waiting(), [("board", "Board")]);
    }

    fn warn(id: &str, t: &str, text: &str) -> DispatchItem {
        helm(id, t, "helm-notice", json!({ "level": "warning", "text": text }))
    }

    #[test]
    fn notes_weigh_by_level_and_thread_failures() {
        assert_eq!(weight("info", None), Weight::Info);
        assert_eq!(weight("", None), Weight::Info);
        assert_eq!(weight("info", Some("started")), Weight::Info);
        assert_eq!(weight("info", Some("finished")), Weight::Info);
        assert_eq!(weight("info", Some("asking")), Weight::Info);
        assert_eq!(weight("info", Some("failed")), Weight::Attention, "a thread failure is sent as info");
        assert_eq!(weight("warning", None), Weight::Attention);
        assert_eq!(weight("error", None), Weight::Attention);
    }

    #[test]
    fn only_what_went_wrong_is_a_row_and_it_rolls_up() {
        let items = [
            notice("n1", "2026-11-24T17:30:00Z", Some("started"), "board-4 started"),
            notice("n2", "2026-11-24T17:31:00Z", Some("finished"), "board-4 finished"),
            notice("n3", "2026-11-24T17:32:00Z", None, "The Helm app is rebuilt; it relaunches itself once its composer is idle."),
            item(json!({ "entryId": "s", "timestamp": "2026-11-24T17:33:00Z", "role": "summary", "text": "" })),
            item(json!({ "entryId": "x", "timestamp": "2026-11-24T17:33:30Z", "role": "custom", "text": "an extension's note" })),
            item(json!({ "entryId": "u", "timestamp": "2026-11-24T17:34:00Z", "role": "user", "text": "hi" })),
            notice("n4", "2026-11-24T17:35:00Z", Some("failed"), "board-5 failed"),
            notice("n5", "2026-11-24T17:35:30Z", Some("failed"), "board-6 failed"),
            notice("n6", "2026-11-24T17:36:00Z", Some("started"), "board-7 started"),
            warn("w1", "2026-11-24T17:37:00Z", "The Helm app did not build; the installed app is unchanged."),
            warn("w2", "2026-11-24T17:38:00Z", "Board stopped with an error. Send it a message to retry."),
        ];
        // The routine lines before the talk leave no empty roll-up; the started line between the
        // failures does not split them.
        assert_eq!(kinds(&feed(&items)), ["talk:u+0r+0h", "Thread:2", "Notes:2"]);
    }

    #[test]
    fn helmd_notices_show_when_they_warn_or_have_actions() {
        let n = |id: &str, level: &str, time: &str| crate::protocol::DispatchNotice {
            id: id.into(),
            level: level.into(),
            text: id.into(),
            time: time.into(),
            actions: Vec::new(),
        };
        let notices = [n("reloaded", "info", "2026-11-24T17:30:00Z"), n("offline", "warning", "2026-11-24T17:31:00Z")];
        let timeline: Vec<Entry<'_>> = notices.iter().map(Entry::Notice).collect();
        let f = project(&timeline, None);
        assert_eq!(kinds(&f), ["Notes:1"]);
        assert_eq!(f[0].key(), "notice-offline");

        // An info notice with actions (an incoming transfer offer) waits on the user: it shows.
        let mut offer = n("transfer-t1-offered-in", "info", "2026-11-24T17:32:00Z");
        offer.actions.push(crate::protocol::DispatchNoticeAction { kind: "transfer".into(), label: "Accept".into(), ..Default::default() });
        let notices = [n("reloaded", "info", "2026-11-24T17:30:00Z"), offer];
        let timeline: Vec<Entry<'_>> = notices.iter().map(Entry::Notice).collect();
        let f = project(&timeline, None);
        assert_eq!(f.iter().map(|i| i.key()).collect::<Vec<_>>(), ["notice-transfer-t1-offered-in"]);
    }

    /// A day of routine lines only has no items, so the pane draws no header for it.
    #[test]
    fn a_day_of_routine_lines_is_empty() {
        let items = [
            notice("n1", "2026-11-23T17:30:00Z", Some("started"), "board-4 started"),
            notice("n2", "2026-11-23T18:30:00Z", Some("finished"), "board-4 finished"),
            item(json!({ "entryId": "u", "timestamp": "2026-11-24T09:00:00Z", "role": "user", "text": "hi" })),
        ];
        let f = feed(&items);
        let days: Vec<_> = f.iter().filter_map(|i| day_of(i.time(), 0)).collect();
        assert_eq!(days, [day_of("2026-11-24T09:00:00Z", 0).unwrap()]);
    }

    #[test]
    fn answered_and_resolved_cards_leave_the_feed() {
        let card = |id: &str, items: serde_json::Value| {
            helm(id, "2026-11-24T17:30:00Z", "helm-needs-you", json!({ "agentId": "board", "agentName": "Board", "items": items }))
        };
        let open = card("c", json!([{ "id": "m", "text": "Merge?" }]));
        let answered = card("c1", json!([{ "id": "a", "text": "Deploy?", "answer": { "option": "Yes", "answeredAt": "2026-11-24T17:31:00Z" } }]));
        let empty = card("c2", json!([]));
        let answer = helm(
            "a1",
            "2026-11-24T17:31:00Z",
            "helm-answer",
            json!({ "agentId": "board", "agentName": "Board", "itemId": "gone", "itemText": "?", "option": "Merge" }),
        );
        let items = [open, answered, empty, answer];
        assert_eq!(kinds(&feed(&items)), ["needs:c"]);
    }

    fn command_card(id: &str, t: &str, item: &str, extra: serde_json::Value) -> DispatchItem {
        let mut c = json!({ "command": "mise run deploy", "why": "ship", "shell": "zsh", "cwd": "/tmp", "proposedBy": "ops-agent",
                            "proposedAt": t });
        if let (Some(o), Some(e)) = (c.as_object_mut(), extra.as_object()) {
            o.extend(e.clone());
        }
        helm(id, t, "helm-needs-you", json!({ "agentId": "ops", "agentName": "Ops", "items": [{ "id": item, "text": "Deploy", "command": c }] }))
    }

    #[test]
    fn finished_and_declined_commands_fold_into_compact_rows_at_their_end() {
        let ran = |code: i64, at: &str| {
            json!({ "run": { "startedAt": "x", "cwd": "/tmp", "resultDir": "/r", "exitCode": code, "endedAt": at,
                                                    "outputTail": "ok" } })
        };
        let items = [
            command_card("c1", "2026-11-24T17:00:00Z", "ok", ran(0, "2026-11-24T17:40:00Z")),
            // The same item again on a later entry: still one row.
            command_card("c2", "2026-11-24T17:10:00Z", "ok", ran(0, "2026-11-24T17:40:00Z")),
            command_card("c3", "2026-11-24T17:20:00Z", "bad", ran(2, "2026-11-24T17:25:00Z")),
            command_card("c4", "2026-11-24T17:30:00Z", "no", json!({ "declined": { "at": "2026-11-24T17:31:00Z" } })),
            command_card("c5", "2026-11-24T17:35:00Z", "open", json!({})),
        ];
        let f = feed(&items);
        assert_eq!(kinds(&f), ["ran-ops-bad", "ran-ops-no", "needs:c5", "ran-ops-ok"]);
        assert_eq!(f[3].time(), "2026-11-24T17:40:00Z", "at the time it ended");
    }

    #[test]
    fn a_finished_run_row_expands_into_its_card_with_output() {
        let mut rt = scene(|s| {
            s.items = vec![
                command_card(
                    "c1",
                    "2026-11-24T17:00:00Z",
                    "ok",
                    json!({ "run": { "startedAt": "x", "cwd": "/tmp", "resultDir": "/r", "exitCode": 0,
                                     "endedAt": "2026-11-24T17:01:00Z", "outputTail": "deployed v42" } }),
                ),
                command_card("c2", "2026-11-24T17:02:00Z", "no", json!({ "declined": { "at": "2026-11-24T17:03:00Z" } })),
            ];
        });
        assert!(rt.find("feed-ran-ops-ok-status").is_some(), "compact row");
        assert!(rt.find("feed-ran-ops-no-status").is_some(), "declined row");
        assert!(rt.find("feed-ran-ops-ok-card-tail").is_none());
        click(&mut rt, "feed-ran-ops-ok");
        assert!(rt.find("feed-ran-ops-ok-card-code").is_some(), "the full command");
        assert!(rt.find("feed-ran-ops-ok-card-tail").is_some(), "the shared output tail");
        assert!(rt.state.feed.is_open("ran-ops-ok"));
        click(&mut rt, "feed-ran-ops-no");
        assert!(rt.state.feed.is_open("ran-ops-no"), "a declined row expands too");
        click(&mut rt, "feed-ran-ops-ok-fold");
        assert!(!rt.state.feed.is_open("ran-ops-ok"), "fold toggled");
        assert!(rt.find("feed-ran-ops-ok-card-code").is_none(), "folded");
    }

    #[test]
    fn a_handoff_is_its_own_row_and_needs_a_file() {
        let d = json!({ "fromAgentId": "research", "fromName": "Research", "toAgentId": "board", "toName": "Board",
                        "title": "Auth tools", "path": "/d/handoffs/x.md", "seq": 3 });
        let mut no_path = d.clone();
        no_path["path"] = json!("");
        let items = [helm("h1", "2026-11-24T17:30:00Z", "helm-handoff", d), helm("h2", "2026-11-24T17:31:00Z", "helm-handoff", no_path)];
        assert_eq!(kinds(&feed(&items)), ["handoff:h1:research>board"]);
    }

    #[test]
    fn artifact_links_are_distinct_and_in_order() {
        let md = "Deck: [Malleable software (talk slides)](helm://artifact/helm/deck) and helm://artifact/helm/notes?v=2.\n\
                  Again [Deck](helm://artifact/helm/deck), [web](https://x.dev), [bad](helm://artifact/helm/BAD)";
        assert_eq!(
            artifact_links(md),
            vec![
                ("helm://artifact/helm/deck".to_string(), Some("Malleable software (talk slides)".to_string())),
                ("helm://artifact/helm/notes?v=2".to_string(), None),
            ]
        );
    }

    #[test]
    fn summaries_show_link_titles_not_urls() {
        let (head, _) = headline("The fallback deck is ready: [Malleable software (talk slides)](helm://artifact/helm/deck)");
        assert_eq!(head, "The fallback deck is ready: Malleable software (talk slides)");
        assert_eq!(plain("See [a](https://x.dev) and [b] (c)"), "See a and [b] (c)");
    }

    #[test]
    fn headlines_are_the_first_sentence() {
        assert_eq!(
            headline("Found it: the test raced the **payment iframe**. Thread `board-3` fixed it.\n\n- waits"),
            ("Found it: the test raced the payment iframe.".to_string(), "Thread board-3 fixed it. waits".to_string())
        );
        let (h, rest) = headline("Run this:\n\n```sh\nmise run deploy\n```\n\nThen check.");
        assert_eq!(h, "Run this: Then check.");
        assert!(rest.is_empty());
        let long = "word ".repeat(60);
        let (h, rest) = headline(&long);
        assert!(h.ends_with('…') && h.chars().count() <= 121 && !rest.is_empty());
        assert_eq!(headline("| a | b |\n| --- | --- |\n| c | d |").0, "a · b c · d");
    }

    #[test]
    fn short_replies_show_whole() {
        assert!(is_short("Deployed to https://example.com. See [the PR](https://x/7)."));
        assert!(!is_short("Run this:\n\n```sh\nmise run deploy\n```"));
        assert!(!is_short("| a | b |\n| - | - |"));
        assert!(!is_short(&"word ".repeat(80)));
    }

    #[test]
    fn days_and_clocks_follow_the_local_offset() {
        assert_eq!(parse_offset("+0100"), Some(3600));
        assert_eq!(parse_offset("-0530"), Some(-19800));
        assert_eq!(parse_offset("UTC"), None);
        let t = "2026-11-24T23:30:00Z";
        assert_eq!(clock(t, 0), "23:30");
        assert_eq!(clock(t, 3600), "00:30");
        let utc = day_of(t, 0).unwrap();
        assert_eq!(day_of(t, 3600), Some(utc + 1), "past midnight in Berlin");
        assert_eq!(day_label(utc, utc), "Today");
        assert_eq!(day_label(utc, utc + 1), "Yesterday");
        assert_eq!(day_label(utc, utc + 3), "Tuesday");
        assert_eq!(day_label(utc, utc + 30), "Tue 24 Nov");
    }

    #[test]
    fn reply_prefills_the_address_and_keeps_the_draft() {
        let mut s = App::default();
        crate::sample::dispatch(&mut s);
        let to = |id: &str| ReplyTarget { agent_id: id.into(), ..Default::default() };
        s.reply_to(to("board"));
        assert_eq!(s.draft.text, "@b ");
        assert!(s.draft.focused);
        s.draft = rune::TextEdit::new("@docs also the changelog");
        s.reply_to(to("ops"));
        assert_eq!(s.draft.text, "@ops also the changelog");
        s.draft = rune::TextEdit::new("thanks");
        s.reply_to(to("docs"));
        assert_eq!(s.draft.text, "@docs thanks");
        assert_eq!(s.reply_target.as_ref().map(|t| t.agent_id.as_str()), Some("docs"));
        s.clear_reply();
        assert!(s.reply_target.is_none());
        assert_eq!(s.draft.text, "@docs thanks", "clearing the target keeps the address");
    }

    #[test]
    fn an_option_answers_without_the_panel() {
        let mut s = App::default();
        crate::sample::needs(&mut s);
        let n = needs::entries(s.agent_digests()).into_iter().find(|n| !n.answered() && !n.item.options.is_empty()).unwrap();
        let (cid, iid, label) = (n.agent_id.to_string(), n.item.id.clone(), n.item.options[0].label.clone());
        s.quick_answer(&cid, &iid, &label);
        let p = s.need.as_ref().unwrap();
        assert!(p.quiet && p.option.as_deref() == Some(label.as_str()));
    }

    #[test]
    fn thread_ids_come_from_lifecycle_notices_and_the_reply() {
        let n = |id: &str, t: &str, l: &str, agent: &str, thread: &str| {
            helm(id, t, "helm-notice", json!({ "level": "info", "text": id, "agentId": agent, "threadId": thread, "lifecycle": l }))
        };
        let items = [
            routed("r1", "2026-11-24T17:30:00Z", "m1", "board", "fix the test"),
            n("n1", "2026-11-24T17:31:00Z", "started", "board", "board-4"),
            routed("r2", "2026-11-24T17:32:00Z", "m2", "docs", "update the guide"),
            n("n2", "2026-11-24T17:33:00Z", "started", "docs", "docs-2"),
            // Board's thread finishes after Docs' talk began: it stays with Board's talk.
            n("n3", "2026-11-24T17:34:00Z", "finished", "board", "board-4"),
            reply("p1", "2026-11-24T17:35:00Z", "board", Some("m1"), "Fixed in board-4; board-40x is not an id, nor is `docs-2`, but board-5 is."),
            n("n4", "2026-11-24T17:36:00Z", "started", "ops", "ops-1"),
        ];
        let f = feed(&items);
        let threads: Vec<(&str, Vec<String>)> = f
            .iter()
            .filter_map(|i| match i {
                Item::Talk(t) => Some((t.key.as_str(), t.threads.clone())),
                _ => None,
            })
            .collect();
        // ops-1 has no talk with Ops to join: no chip anywhere. An agent's thread is no thread.
        assert_eq!(threads, [("r2", vec!["docs-2".to_string()]), ("r1", vec!["board-4".to_string(), "board-5".to_string()])]);
        assert_eq!(mentioned_threads("see helm-19, helm-2x and helm-19. (helm-20)", &["helm"]), ["helm-19", "helm-20"]);
        assert!(mentioned_threads("myhelm-3 /helm-3a helm-captain", &["helm"]).is_empty());
        // A renamed agent's thread ids carry its old id or its new name: both count, in order.
        assert_eq!(mentioned_threads("telos-157 follows plato-156; telos-157 again", &["plato", "telos"]), ["telos-157", "plato-156"]);
        assert!(!is_work_thread("board-agent") && !is_work_thread("board-agent") && is_work_thread("board-3"));
        assert!(is_own_thread("board-agent", "board") && is_own_thread("board-agent", "board"));
        assert!(!is_own_thread("board-3", "board") && !is_own_thread("boardx-agent", "board"));
        assert_eq!(own_thread_id("foo-agent"), "foo-agent-agent");
    }

    #[test]
    fn done_talks_are_compact_and_open_work_keeps_a_card() {
        let items = [
            routed("r1", "2026-11-24T17:30:00Z", "m1", "board", "fix the test"),
            notice("n1", "2026-11-24T17:31:00Z", Some("started"), "board-4 started"),
            reply("p1", "2026-11-24T17:32:00Z", "board", Some("m1"), "Started board-4."),
            routed("r2", "2026-11-24T17:33:00Z", "m2", "docs", "update the guide"),
            reply("p2", "2026-11-24T17:34:00Z", "docs", Some("m2"), "Done."),
            routed("r3", "2026-11-24T17:35:00Z", "m3", "ops", "renew the cert"),
            reply("p3", "2026-11-24T17:36:00Z", "ops", Some("m3"), "Renewed."),
            // Not answered yet, today: in progress.
            routed("r4", "2026-11-24T17:37:00Z", "m4", "docs", "and the changelog"),
            routed("r5", "2026-11-24T17:38:00Z", "m5", "ops", "thanks"),
            reply("p5", "2026-11-24T17:39:00Z", "ops", Some("m5"), "You're welcome."),
        ];
        let f = feed(&items);
        let day = day_of("2026-11-24T17:39:00Z", 0);
        let compact = |w: &Work| {
            let mut v: Vec<String> = compact_talks(&f, w, day, 0).into_iter().collect();
            v.sort();
            v
        };
        // Nothing runs: every answered talk but the newest is compact; the waiting one is a card.
        assert_eq!(compact(&Work::default()), ["r1", "r2", "r3"]);
        // board-4 still runs, or waits on an open item: its talk stays a card.
        let running = Work { running: ["board-4".to_string()].into(), ..Default::default() };
        assert_eq!(compact(&running), ["r2", "r3"]);
        let asking = Work { open_threads: ["board-4".to_string()].into(), ..Default::default() };
        assert_eq!(compact(&asking), ["r2", "r3"]);
        // Ops has an open item with no thread: it holds Ops' latest talk only (the newest, r5).
        let ops = Work { open_agents: ["ops".to_string()].into(), ..Default::default() };
        assert_eq!(compact(&ops), ["r1", "r2", "r3"]);
        let docs = Work { open_agents: ["docs".to_string()].into(), ..Default::default() };
        assert_eq!(compact(&docs), ["r1", "r2", "r3"], "it holds docs' latest talk, r4, not r2");
        // A failed reply is no done talk.
        let failed = [
            routed("r1", "2026-11-24T17:30:00Z", "m1", "board", "fix"),
            helm("p1", "2026-11-24T17:31:00Z", "helm-reply", json!({ "agentId": "board", "agentName": "board", "inReplyTo": "m1", "error": "boom" })),
            routed("r2", "2026-11-24T17:32:00Z", "m2", "docs", "hi"),
        ];
        let f2 = feed(&failed);
        assert!(compact_talks(&f2, &Work::default(), day, 0).is_empty());
        // On an older day an unanswered talk is stale, not in progress: compact.
        let old = [routed("r1", "2026-11-20T17:30:00Z", "m1", "board", "fix"), routed("r2", "2026-11-24T17:32:00Z", "m2", "docs", "hi")];
        let f3 = feed(&old);
        assert_eq!(compact_talks(&f3, &Work::default(), day, 0).into_iter().collect::<Vec<_>>(), ["r1"]);
    }

    #[test]
    fn work_reads_running_threads_and_open_items() {
        let mut s = App::default();
        crate::sample::feed(&mut s);
        let w = Work::of(&s);
        // n1 asks about board-3; n2 (answered, no thread) still waits on Board.
        assert!(w.open_threads.contains("board-3"), "{w:?}");
        assert!(w.open_agents.contains("board"), "{w:?}");
    }

    fn scene(f: fn(&mut App)) -> rune::Runtime<App> {
        use rune::{Env, Runtime};
        let mut s = App::default();
        f(&mut s);
        // Tall enough that the whole sample feed is on screen (clicks land on what is drawn).
        let mut rt = Runtime::new(s, crate::view::view, (1180.0, 3000.0), Env::new(true, 1.0));
        for _ in 0..4 {
            rt.frame(0.5);
        }
        rt
    }

    fn click(rt: &mut rune::Runtime<App>, key: &str) {
        let (x, y) = rt.find(key).unwrap_or_else(|| panic!("no {key}"));
        rt.pointer_move(x, y);
        rt.frame(1.0 / 60.0);
        rt.pointer_down(x, y);
        rt.pointer_up(x, y);
        for _ in 0..3 {
            rt.frame(1.0 / 30.0);
        }
    }

    /// Regression (Dec 17): the needs-you chip opened helm-76, whose report had `·` seven bytes
    /// after a character; the bare-URL autolinker sliced inside it and the app panicked.
    #[test]
    fn a_needs_you_chip_opens_a_thread_whose_text_has_multibyte_characters() {
        let mut rt = scene(crate::sample::feed);
        click(&mut rt, "need-board-n1-chip");
        assert_eq!(rt.state.thread.as_ref().map(|t| t.id.as_str()), Some("board-3"));
        let calls: Vec<_> = rt.state.calls.borrow_mut().drain(..).collect();
        let (_, params, done) = calls.into_iter().rfind(|(m, ..)| m == "thread.read").expect("thread.read");
        assert_eq!(params["threadId"], "board-3");
        let text = (0..10).map(|n| format!("{}· status → ribbon… helm://review/board-3", "x".repeat(n))).collect::<Vec<_>>().join("\n\n");
        let reply = json!({
            "thread": { "id": "board-3", "agentId": "board", "role": "thread", "name": "Board work", "state": "idle" },
            "transcript": { "items": [
                { "entryId": "e1", "timestamp": "2026-12-17T19:19:20.900Z", "role": "assistant", "text": text }
            ], "truncated": false },
        });
        rt.update(move |s, tx| done(s, tx, Ok(reply)));
        for _ in 0..4 {
            rt.frame(1.0 / 30.0);
        }
        assert!(rt.state.thread.as_ref().is_some_and(|t| t.read.is_some()), "the thread rendered");
    }

    /// At ~400pt the name and the title keep room (the title truncates, never vanishes) in both
    /// kinds of tray row.
    #[test]
    fn narrow_tray_rows_keep_their_name_and_title() {
        use rune::{Env, Runtime};
        for (scene, keys) in [
            (crate::sample::feed as fn(&mut App), vec!["need-board-n1-agent", "need-board-n1-text"]),
            (crate::sample::delivered_feed, vec!["delivered-board-9-agent", "delivered-board-9-text"]),
        ] {
            let mut s = App::default();
            scene(&mut s);
            let mut rt = Runtime::new(s, crate::view::view, (400.0, 3000.0), Env::new(true, 1.0));
            for _ in 0..4 {
                rt.frame(0.5);
            }
            for key in keys {
                let ([_, _, w, h], _) = rt.presented(key).unwrap_or_else(|| panic!("no {key}"));
                let least = if key.ends_with("-text") { 60.0 } else { 30.0 };
                assert!(w >= least && h > 0.0, "{key} is visible: {w}x{h}");
            }
        }
    }

    #[test]
    fn the_review_button_on_a_needs_you_item_opens_the_review_fullscreen() {
        let mut rt = scene(|s| {
            crate::sample::feed(s);
            let status = s.status.as_mut().expect("feed sets status");
            let n = status.agents.iter_mut().flat_map(|a| a.digest.needs_you.iter_mut()).find(|n| n.id == "n1").expect("n1");
            n.link = Some("helm://review/board-3".into());
        });
        click(&mut rt, "need-board-n1-review");
        let r = rt.state.review.as_ref().expect("review opened");
        assert_eq!(r.thread_id, "board-3");
        assert_eq!(r.item_id.as_deref(), Some("n1"));
        assert!(r.full, "fullscreen");
    }

    #[test]
    fn older_days_fold_but_what_needs_you_stays_out_and_a_click_opens_one() {
        let mut rt = scene(crate::sample::feed_days);
        // Three days ago is one line; the exchange that raised Board's waiting question shows under it.
        assert!(rt.find("feed-flagged-board-n9").is_some(), "the flagged exchange never hides in a fold");
        assert!(rt.find("feed-d3bu-request").is_none() && rt.find("feed-d3bu-actions").is_none(), "the rest of the day is folded");
        // Two days ago: folded; a click opens it, another folds it again.
        assert!(rt.find("feed-d2au-request").is_none());
        let d2 = day_of(&rt.state.items.iter().find(|i| i.entry_id == "d2ar").unwrap().timestamp, local_offset()).unwrap();
        click(&mut rt, &format!("feed-day-{d2}"));
        assert!(rt.find("feed-d2au-request").is_some(), "opened");
        click(&mut rt, &format!("feed-day-{d2}"));
        assert!(rt.find("feed-d2au-request").is_none(), "folded again");
        // Four days ago was opened in the sample; today is never folded.
        assert!(rt.find("feed-d4au-request").is_some());
        assert!(rt.find("feed-f1-actions").is_some());
        assert!(rt.find("feed-since").is_none(), "dismissed");
    }

    #[test]
    fn since_you_left_sits_above_the_first_new_item_and_a_click_dismisses_it() {
        let mut rt = scene(crate::sample::feed_since);
        assert!(rt.find("feed-since").is_some());
        let at = |rt: &rune::Runtime<App>, key: &str| rt.find(key).unwrap().1;
        assert!(at(&rt, "feed-g1-request") < at(&rt, "feed-since"), "what was seen is above");
        assert!(at(&rt, "feed-since") < at(&rt, "feed-f1-actions"), "what is new is below");
        // Yesterday was seen: folded.
        assert!(rt.find("feed-y1-request").is_none());
        click(&mut rt, "feed-since");
        assert!(rt.find("feed-since").is_none());
    }

    #[test]
    fn a_done_talk_is_one_row_that_expands_and_opens_its_thread() {
        let mut rt = scene(crate::sample::feed);
        // Docs' changelog talk: done (docs-2 finished, nothing open), so a compact row with its chip.
        assert!(rt.find("feed-g1-request").is_some() && rt.find("feed-g1-action").is_some(), "compact row");
        assert!(rt.find("feed-g1-actions").is_none(), "no reply button while compact");
        assert!(rt.find("feed-g1-thread-docs-2").is_some(), "the thread chip");
        // Board's talk still has an open item about board-3: a full card, with its chips too.
        assert!(rt.find("feed-f1-actions").is_some(), "board's talk is a card");
        assert!(rt.find("feed-f1-thread-board-3").is_some());
        // The pinned needs-you item names its thread.
        assert!(rt.find("need-board-n1-chip").is_some());
        // The newest talk is a card; Docs' answer before it is done, so a row.
        assert!(rt.find("feed-p4-actions").is_some());
        assert!(rt.find("feed-f11-action").is_some());
        // A click on the row expands it into today's card; the chevron is on the row.
        assert!(rt.find("feed-g1-expand").is_some());
        click(&mut rt, "feed-g1-action");
        assert!(rt.find("feed-g1-actions").is_some(), "expanded");
        assert!(rt.find("feed-g1-request").is_none());
        // The chip opens the thread.
        let mut rt = scene(crate::sample::feed);
        click(&mut rt, "feed-g1-thread-docs-2");
        assert_eq!(rt.state.thread.as_ref().map(|t| t.id.as_str()), Some("docs-2"));
        assert!(!rt.state.feed.is_open("g1"), "the chip does not also expand the row");
    }

    /// An agent's name or avatar on a feed row opens that agent's page (as its sidebar row does).
    #[test]
    fn expanding_a_tray_row_keeps_its_header_controls_where_they_were() {
        let keys = ["need-board-n-3-expand", "need-board-n-3-opt-0", "need-board-n-3-park", "need-board-n-3-waited"];
        let mut rt = scene(crate::sample::needs_context);
        assert!(rt.state.need_expanded("board", "n-3"));
        let open: Vec<_> = keys.iter().map(|k| rt.find(k).unwrap_or_else(|| panic!("no {k}"))).collect();
        assert!(rt.find("need-board-n-3-context").is_some());
        click(&mut rt, "need-board-n-3-expand");
        assert!(!rt.state.need_expanded("board", "n-3"));
        let shut: Vec<_> = keys.iter().map(|k| rt.find(k).unwrap()).collect();
        // The feed may scroll as the row grows: compare x, and y relative to the toggle.
        let rel = |v: &[(f32, f32)]| v.iter().map(|p| (p.0, p.1 - v[0].1)).collect::<Vec<_>>();
        assert_eq!(rel(&open), rel(&shut), "same x and same line open and shut");
        assert!(rt.find("need-board-n-3-context").is_none());
    }

    #[test]
    fn clicking_an_agent_name_in_the_feed_opens_its_page() {
        let mut rt = scene(crate::sample::feed_cards);
        rt.state.select(View::Dispatch);
        for key in ["feed-f1-avatar", "feed-f1-agent-board"] {
            let mut rt = scene(crate::sample::feed);
            click(&mut rt, key);
            assert_eq!(rt.state.view, View::Agent("board".into()), "{key}");
        }
    }

    /// A needs-you item with a design doc: a document icon in the pinned row's header and in the
    /// opened card's, named after the artifact, that opens the artifact panel; a web link gets an
    /// external-link icon that opens the browser.
    #[test]
    fn a_needs_you_link_is_a_header_icon_that_opens_it() {
        let mut rt = scene(crate::sample::feed_cards);
        for key in ["need-board-n1-link", "feed-f6-card-link-n1", "need-board-n2-link"] {
            assert!(rt.find(key).is_some(), "{key}");
        }
        let a11y = rt.accessibility_json().to_string();
        assert!(a11y.matches("Open design doc: Why checkout flakes").count() >= 2, "both icons are named after the doc (label and tooltip)");
        assert!(a11y.contains("\"Open link\""), "the answered item's PR");
        assert!(rt.find("need-ops-n-7-link").is_none(), "a proposed command has no link");
        click(&mut rt, "feed-f6-card-link-n1");
        let t = rt.state.artifacts.panel.as_ref().and_then(|p| p.target.clone()).expect("the artifact panel opened");
        assert_eq!((t.agent_id.as_str(), t.id.as_str()), ("board", "checkout-flake"));
        assert!(rt.state.is_expanded(), "it opens expanded, not in the sidebar");
        rt.frame(0.0);
        assert!(rt.find("artifact-full").is_some(), "the full screen view shows");
        assert!(rt.state.toggle_expanded() && rt.state.artifacts.panel.is_some(), "collapsing leaves it in the panel");
        assert!(rt.state.feed.is_open("f6"), "the click is the icon's own: the card stays open");
        let mut rt = scene(crate::sample::feed);
        click(&mut rt, "need-board-n1-link");
        assert!(rt.state.is_expanded(), "the pinned row's icon opens it expanded too");
        let mut rt = scene(crate::sample::feed);
        click(&mut rt, "need-board-n2-link");
        assert_eq!(crate::links::take_opened(), ["https://github.com/acme/shop/pull/12"]);
    }

    #[test]
    fn no_glyph_the_font_lacks() {
        // The image count was an emoji (U+1F5BC) the app's font has no glyph for.
        let mut sources = vec![include_str!("feed.rs").to_string()];
        let mut dirs = vec![std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src/view")];
        while let Some(dir) = dirs.pop() {
            for entry in std::fs::read_dir(dir).unwrap() {
                let path = entry.unwrap().path();
                if path.is_dir() {
                    dirs.push(path);
                } else {
                    sources.push(std::fs::read_to_string(path).unwrap());
                }
            }
        }
        for src in &sources {
            assert!(!src.chars().any(|c| c as u32 > 0xFFFF || c == '\u{FFFD}'), "an astral-plane character (emoji)");
        }
        let d = RoutedDetails { agent_name: "Helm".into(), step: "escalation".into(), images: vec![Default::default()], ..Default::default() };
        assert_eq!(view::route_label(&d), "→ Helm · Admiral model · 1 image");
    }

    fn question(status: &str) -> serde_json::Value {
        json!({ "messageId": "m1", "status": status, "text": "which provider?", "askedAt": "2026-11-24T17:30:00Z", "threadIds": ["board-7"] })
    }

    /// An open question keeps its talk a pending card; the later answer (no `inReplyTo`) joins the
    /// same talk, which moves below newer ones and is done.
    #[test]
    fn a_deferred_answer_joins_its_question() {
        let mut ack = reply("b", "2026-11-24T17:31:00Z", "board", Some("m1"), "Checking with its crew.");
        ack.details.as_mut().unwrap()["question"] = question("open");
        let mut answer = reply("e", "2026-11-24T17:50:00Z", "board", None, "Stripe in test mode.");
        answer.details.as_mut().unwrap()["question"] = question("answered");
        let pending = [
            routed("a", "2026-11-24T17:30:00Z", "m1", "board", "which provider?"),
            ack.clone(),
            routed("c", "2026-11-24T17:40:00Z", "m2", "docs", "changelog live?"),
            reply("d", "2026-11-24T17:41:00Z", "docs", Some("m2"), "Yes."),
        ];
        let items = feed(&pending);
        assert_eq!(kinds(&items), ["talk:a+1r+0h", "talk:c+1r+0h"]);
        let Item::Talk(t) = &items[0] else { panic!() };
        assert!(t.pending().is_some() && !t.finished(), "waiting on crew: not done");
        let work = Work::default();
        assert!(!compact_talks(&items, &work, None, 0).contains("a"), "a pending question keeps its card");

        let mut answered = pending.to_vec();
        answered.push(answer);
        let items = feed(&answered);
        assert_eq!(kinds(&items), ["talk:c+1r+0h", "talk:a+2r+0h"], "the answer brings the question down");
        let Item::Talk(t) = &items[1] else { panic!() };
        assert_eq!(t.replies.len(), 2);
        assert!(t.pending().is_none() && t.finished());
        assert_eq!(talk_headline(t), "Stripe in test mode.", "a compact row shows the answer");
    }

    /// "Got it" on a failed talk: it stops being failed, collapses to its row, expands again with
    /// its chevron, and the acknowledgement survives a restart.
    #[test]
    fn acknowledging_a_failed_talk_collapses_it_and_persists() {
        use rune::{Env, Runtime};
        let path = std::env::temp_dir().join(format!("helm-acked-{}-{}.json", std::process::id(), line!()));
        let _ = std::fs::remove_file(&path);
        let mut s = App::default();
        crate::sample::feed_failed(&mut s);
        s.feed.keep_acked(path.clone());
        let mut rt = Runtime::new(s, crate::view::view, (1180.0, 1000.0), Env::new(true, 1.0));
        for _ in 0..4 {
            rt.frame(0.5);
        }
        assert!(rt.find("feed-q2-ack").is_some() && rt.find("feed-q2-fold").is_some(), "a card with Got it and a fold chevron");
        click(&mut rt, "feed-q2-ack");
        assert!(rt.find("feed-q2-ack").is_none() && rt.find("feed-q2-fold").is_none(), "collapsed to a row");
        assert!(rt.find("feed-q2-expand").is_some(), "its one-line row");
        click(&mut rt, "feed-q2-expand");
        assert!(rt.find("feed-q2-fold").is_some() && rt.find("feed-q2-ack").is_none(), "expanded again, no longer needing a look");
        // A new run of the app reads it back.
        let mut again = FeedState::default();
        assert!(!again.is_acked("q2"));
        again.keep_acked(path.clone());
        assert!(again.is_acked("q2"));
        let _ = std::fs::remove_file(&path);
    }

    /// The whole pane, as the user sees it: the sample scenes draw, the pinned strip holds the
    /// open items (commands too) and closed commands are one-line rows.
    #[test]
    fn the_feed_scenes_draw() {
        use rune::{Env, Runtime};
        for scene in [
            crate::sample::feed as fn(&mut App),
            crate::sample::dispatch,
            crate::sample::proposed,
            crate::sample::cards,
            crate::sample::split,
            crate::sample::feed_question,
            crate::sample::feed_question_answered,
            crate::sample::feed_failed,
            crate::sample::feed_acked,
        ] {
            let mut s = App::default();
            scene(&mut s);
            let mut rt = Runtime::new(s, crate::view::view, (1180.0, 1000.0), Env::new(true, 1.0));
            for _ in 0..4 {
                rt.frame(0.5);
            }
        }
        let mut s = App::default();
        crate::sample::proposed(&mut s);
        let mut rt = Runtime::new(s, crate::view::view, (1180.0, 1000.0), Env::new(true, 1.0));
        for _ in 0..4 {
            rt.frame(0.5);
        }
        assert!(rt.find("need-ops-n-7-run").is_some(), "the open command is pinned with Run");
        assert!(rt.find("need-ops-n-6").is_none(), "the running one left Needs-you");
        assert!(rt.find("dock-ops-n-6-decline").is_some(), "for the dock, with Stop waiting");
        let timeline = rt.state.timeline();
        let items = project(&timeline, rt.state.needs_live());
        let k = kinds(&items);
        assert!(!k.contains(&"needs:p1".to_string()) && !k.contains(&"needs:p2".to_string()), "declined and ran commands leave the feed: {k:?}");
        assert!(k.contains(&"needs:p3".to_string()) && k.contains(&"needs:p5".to_string()), "running and proposed ones stay: {k:?}");
    }

    #[test]
    fn a_parked_item_is_not_in_the_tray_at_all() {
        let rt = scene(crate::sample::admiral_parked);
        assert_eq!(needs::open_count(rt.state.agent_digests()), 2, "the parked one is not counted");
        assert!(rt.find("need-billing-n2").is_none(), "out of the tray");
        assert!(rt.find("need-board-n1").is_some(), "the others stay");
        assert!(rt.find("need-board-n1-park").is_some(), "every open item can be parked");
        assert!(rt.find("parked-tray-toggle").is_none() && rt.find("parked-tray").is_none(), "no parked UI in the tray");
        let rt = scene(|s| {
            crate::sample::admiral_parked(s);
            crate::sample::park(s, "board", "n1", 60);
            crate::sample::park(s, "ops", "n3", 60);
        });
        assert_eq!(needs::open_count(rt.state.agent_digests()), 0);
        assert!(rt.find("needs").is_none(), "only parked items: no tray");
    }

    #[test]
    fn the_sidebar_marks_parked_agents_without_lighting_the_attention_dot() {
        let rt = scene(crate::sample::sidebar_marks);
        assert!(rt.find("nav-billing-parked").is_some(), "parked only: the ring");
        assert!(rt.find("nav-billing-attention").is_none(), "and no yellow dot");
        assert!(rt.find("nav-ops-parked").is_some() && rt.find("nav-ops-attention").is_some(), "both");
        assert!(rt.find("nav-board-parked").is_none() && rt.find("nav-board-attention").is_none(), "board: attention is the stock dot");
        assert!(rt.find("nav-docs-parked").is_none(), "nothing parked, no ring");
        assert!(rt.find("nav-mobile-quiet").is_some(), "a quiet agent");
        assert!(rt.find("nav-mobile-parked").is_none());
    }

    #[test]
    fn clicking_a_tray_rows_title_or_name_toggles_it_and_goes_nowhere() {
        let mut rt = scene(crate::sample::feed_cards);
        rt.state.select(View::Dispatch);
        let view = rt.state.view.clone();
        for key in ["need-board-n1-text", "need-board-n1-agent"] {
            assert!(!rt.state.need_expanded("board", "n1"));
            click(&mut rt, key);
            assert!(rt.state.need_expanded("board", "n1"), "{key} opens the row");
            click(&mut rt, key);
            assert!(!rt.state.need_expanded("board", "n1"), "{key} closes it again");
            assert_eq!(rt.state.view, view, "{key} does not change the view");
        }
    }

    #[test]
    fn the_agent_pane_lists_parked_items_in_their_own_section() {
        let rt = scene(|s| {
            crate::sample::needs(s);
            s.close_need();
            crate::sample::park(s, "board", "n1", 3 * 3600);
            s.select(crate::state::View::Agent("board".into()));
        });
        assert!(rt.find("agent-parked").is_some(), "always open");
        assert!(rt.find("agent-need-n1").is_some());
        assert!(rt.find("agent-need-n1-park").is_some(), "Unpark is on the row");
    }

    /// The long feed in a normal window, with the app's per-frame poll, at the transcript's bottom.
    fn long_feed() -> rune::Runtime<App> {
        use rune::{Env, Runtime};
        let mut s = App::default();
        crate::sample::feed_long(&mut s);
        let mut rt = Runtime::new(s, crate::view::view, (1180.0, 760.0), Env::new(true, 1.0));
        rt.poll = Some(crate::poll);
        settle(&mut rt);
        rt
    }

    fn settle(rt: &mut rune::Runtime<App>) {
        for _ in 0..8 {
            rt.frame(0.25);
        }
    }

    fn offset(rt: &rune::Runtime<App>) -> f64 {
        rt.scroll_offset_f64(TRANSCRIPT).expect("the transcript scrolls").1
    }

    /// New activity below: Orchestrator's live reply streaming in, and a notice.
    fn activity(rt: &mut rune::Runtime<App>, n: usize) {
        let text = "A reply that keeps growing. ".repeat(40 * n);
        let stream: crate::protocol::DispatchEvent = serde_json::from_value(json!({ "type": "stream", "text": text })).unwrap();
        rt.update(move |s, tx| s.on_dispatch_event(stream, tx));
        settle(rt);
    }

    /// The user scrolled up to read: new activity does not move the view; a pill says it came,
    /// and clicking it goes back to the bottom, which follows new content again.
    #[test]
    fn scrolled_up_the_feed_stays_put_and_the_pill_jumps_back() {
        let mut rt = long_feed();
        assert!(!rt.state.feed.scrolled_up && rt.scroll_pinned(TRANSCRIPT) == Some(true), "opens at the bottom");
        rt.update(|_, tx| tx.scroll_to_instant(TRANSCRIPT, 0.0, 300.0));
        settle(&mut rt);
        assert!(rt.state.feed.scrolled_up, "300 pt down from the top is up");
        assert!(rt.find("transcript-new-activity-button").is_none(), "nothing new yet: no pill");
        let before = offset(&rt);
        activity(&mut rt, 1);
        activity(&mut rt, 2);
        assert!((offset(&rt) - before).abs() < 0.5, "the view did not move: {before} -> {}", offset(&rt));
        assert!(rt.find("transcript-new-activity-button").is_some(), "the pill");

        click(&mut rt, "transcript-new-activity-button");
        settle(&mut rt);
        assert!(!rt.state.feed.scrolled_up && !rt.state.feed.unseen, "back at the bottom");
        assert!(rt.find("transcript-new-activity-button").is_none(), "the pill is gone");
        assert_eq!(rt.scroll_pinned(TRANSCRIPT), Some(true), "and pinned");
        let pinned = offset(&rt);
        activity(&mut rt, 3);
        assert!(offset(&rt) > pinned, "it follows new content again");
        assert_eq!(rt.scroll_pinned(TRANSCRIPT), Some(true));
    }

    /// At the bottom new content keeps it there, with no pill.
    #[test]
    fn at_the_bottom_the_feed_follows_new_content() {
        let mut rt = long_feed();
        let before = offset(&rt);
        activity(&mut rt, 2);
        assert!(offset(&rt) > before, "it scrolled with the reply: {before} -> {}", offset(&rt));
        assert_eq!(rt.scroll_pinned(TRANSCRIPT), Some(true));
        assert!(!rt.state.feed.scrolled_up && rt.find("transcript-new-activity-button").is_none());
    }

    /// Scrolling back down by hand hides the pill too.
    #[test]
    fn reaching_the_bottom_by_hand_hides_the_pill() {
        let mut rt = long_feed();
        rt.update(|_, tx| tx.scroll_to_instant(TRANSCRIPT, 0.0, 300.0));
        settle(&mut rt);
        activity(&mut rt, 1);
        assert!(rt.find("transcript-new-activity-button").is_some());
        rt.update(|_, tx| tx.scroll_to_bottom_instant(TRANSCRIPT));
        settle(&mut rt);
        assert!(rt.find("transcript-new-activity-button").is_none() && !rt.state.feed.unseen);
    }

    /// The scene: scrolled up with the pill showing.
    #[test]
    fn the_new_activity_scene_shows_the_pill() {
        use rune::{Env, Runtime};
        let mut s = App::default();
        crate::sample::feed_new_activity(&mut s);
        let mut rt = Runtime::new(s, crate::view::view, (1180.0, 760.0), Env::new(true, 1.0));
        rt.poll = Some(crate::poll);
        settle(&mut rt);
        assert!(rt.state.feed.scrolled_up && rt.find("transcript-new-activity-button").is_some());
    }
}
