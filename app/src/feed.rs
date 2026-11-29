//! Dispatch as a feed (docs/proposals/dispatch-feed.md, v1): the session's entries as feed items
//! instead of chat bubbles. Read from the top down it goes from general to specific: older days
//! as one-line rows, the newest day as cards, then the open needs-you items pinned right above the
//! composer, where they can be answered without scrolling.
//!
//! - [`project`] is the pure part: it turns the Dispatch timeline (items and notices) into
//!   [`Item`]s. Your message and the replies it drew are one [`Talk`]; consecutive crew lifecycle
//!   notices and Helm notes fold into one [`Lines`] row each; an answer folds into its card.
//!   Only what matters stays ([`shows_note`], [`shows_needs`]): the in-between status (crew
//!   started or finished, routine helmd notes, settled needs-you items and commands) is the
//!   transcript's.
//! - [`pane`] draws them, with the pinned strip ([`pinned`]) and the composer.
//!
//! App-only: everything comes from data the app already receives. The toolbar's view button
//! switches back to the transcript (`FeedState::transcript`).

use std::collections::HashSet;
use std::sync::OnceLock;

use rune::{Color, El, ScrollSpec, Tx, col, el, row, text};
use rune_kit::{Button, ButtonVariant, ControlSize, Kit, Spinner, glyphs};

use crate::command::{self, Phase};
use crate::links;
use crate::needs::{self, ItemState};
use crate::protocol::{CaptainDigest, DispatchItem, ImageRef, NeedsYouDetails, NoticeDetails, ReplyDetails, RoutedDetails, details};
use crate::state::{App, Entry};
use crate::ui::{self, plain};
use crate::view;

/// The feed's own state in the app: which view, and which rows the user opened.
#[derive(Default)]
pub struct FeedState {
    /// Show the chat transcript instead of the feed (the toolbar toggle).
    pub transcript: bool,
    /// Rows the user opened into cards (or cards closed), by item key.
    open: HashSet<String>,
    /// Talks showing their full reply (markdown, Run on shell blocks) instead of headlines.
    full: HashSet<String>,
}

impl FeedState {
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

/// One conversation: your message (absent when a captain or Dispatch spoke first), where it went,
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
    /// Dispatch's own messages and tool output.
    pub helm: Vec<&'a DispatchItem>,
    /// Latest activity: the feed orders by it, so a late reply brings its talk down.
    pub last: String,
    /// Your newest message: the one `/reroute` moves (the card's *Move* on a guessed route).
    pub newest: bool,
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
            last: time.to_string(),
            newest: false,
        }
    }

    fn touch(&mut self, time: &str) {
        if time > self.last.as_str() {
            self.last = time.to_string();
        }
    }

    /// Captains it went to that have not replied yet.
    pub fn waiting(&self) -> Vec<(&str, &str)> {
        let mut out: Vec<(&str, &str)> = Vec::new();
        for r in &self.routes {
            let replied = self.replies.iter().any(|(_, d)| d.captain_id == r.captain_id);
            if !replied && !r.captain_id.is_empty() && !out.iter().any(|(id, _)| *id == r.captain_id) {
                out.push((r.captain_id.as_str(), r.captain_name.as_str()));
            }
        }
        out
    }

    /// Dispatch's messages with something to show (text, or a failure).
    fn helm_said(&self) -> impl Iterator<Item = &DispatchItem> {
        self.helm.iter().copied().filter(|i| i.role == "assistant" && (!i.text.is_empty() || i.stop_reason.is_some()))
    }
}

/// What a [`Lines`] row rolls up.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum LinesKind {
    /// Crew threads that failed (`helm-notice` with `lifecycle`; started, finished and asking
    /// lines are the transcript's).
    Crew,
    /// Helm's own notes that warn: helmd and Dispatch notices with level warning or error.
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
}

impl Item<'_> {
    pub fn key(&self) -> &str {
        match self {
            Item::Talk(t) => &t.key,
            Item::Needs(i, ..) => &i.entry_id,
            Item::Lines(l) => l.lines.first().map(|l| l.key.as_str()).unwrap_or(""),
        }
    }

    /// When it last changed.
    pub fn time(&self) -> &str {
        match self {
            Item::Talk(t) => &t.last,
            Item::Needs(i, ..) => &i.timestamp,
            Item::Lines(l) => l.lines.last().map(|l| l.time.as_str()).unwrap_or(""),
        }
    }
}

type Live<'a> = Option<(&'a [CaptainDigest], &'a needs::History)>;

/// The timeline (`App::timeline`, oldest first) as feed items, oldest first by latest activity.
pub fn project<'a>(timeline: &[Entry<'a>], live: Live<'_>) -> Vec<Item<'a>> {
    let mut out: Vec<Item<'a>> = Vec::new();
    for entry in timeline {
        match entry {
            Entry::Notice(n) if shows_note(&n.level, None) => out.push(line_item(
                LinesKind::Notes,
                Line {
                    key: format!("notice-{}", n.id),
                    text: n.text.clone(),
                    level: n.level.clone(),
                    lifecycle: None,
                    thread_id: None,
                    time: n.time.clone(),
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
        "helm-reply" => {
            let d: ReplyDetails = details(item).unwrap_or_default();
            let target = out.iter_mut().rev().find_map(|i| match i {
                Item::Talk(t) => {
                    let fits = match &d.in_reply_to {
                        Some(id) => t.message_ids.contains(id),
                        // An older session without `inReplyTo`: the latest message to this
                        // captain it has not answered yet.
                        None => !d.catch_up && t.waiting().iter().any(|(c, _)| *c == d.captain_id),
                    };
                    fits.then_some(t)
                }
                _ => None,
            });
            match target {
                Some(t) => {
                    t.touch(time);
                    t.replies.push((item, d));
                }
                None => {
                    let mut t = Talk::new(&item.entry_id, time);
                    t.replies.push((item, d));
                    out.push(Item::Talk(t));
                }
            }
        }
        "helm-needs-you" => {
            let d: NeedsYouDetails = details(item).unwrap_or_default();
            if let Some(card) = needs::card(&d, live)
                && shows_needs(&d, &card, live)
            {
                out.push(Item::Needs(item, d, card));
            }
        }
        // An answer shows on its conversation and its card leaves the pinned strip: no row.
        "helm-answer" => {}
        "helm-notice" => {
            let d: NoticeDetails = details(item).unwrap_or_default();
            let text = if d.text.is_empty() { item.text.clone() } else { d.text.clone() };
            if !shows_note(&d.level, d.lifecycle.as_deref()) {
                return;
            }
            let kind = if d.lifecycle.is_some() { LinesKind::Crew } else { LinesKind::Notes };
            out.push(line_item(
                kind,
                Line { key: item.entry_id.clone(), text, level: d.level, lifecycle: d.lifecycle, thread_id: d.thread_id, time: time.into() },
            ));
        }
        _ => {}
    }
}

/// How much a note asks of the user: its `level`, and a crew lifecycle's own word (a crew
/// failure is sent as "info", since its captain handles it, but it is still something that went
/// wrong).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Weight {
    /// Routine: a crew thread started or finished, helmd reloaded, the app was rebuilt.
    Info,
    /// Something went wrong or needs a look: a failed build, a captain that stopped on an error.
    Attention,
}

pub fn weight(level: &str, lifecycle: Option<&str>) -> Weight {
    let wrong = matches!(level, "warning" | "warn" | "error") || matches!(lifecycle, Some("failed" | "error"));
    if wrong { Weight::Attention } else { Weight::Info }
}

/// Whether a notice (helmd's, Dispatch's, a crew lifecycle line) is a feed row: only when
/// something went wrong. The rest stays in the transcript.
pub fn shows_note(level: &str, lifecycle: Option<&str>) -> bool {
    weight(level, lifecycle) == Weight::Attention
}

/// Whether a needs-you card is a feed row: while an item on it waits for the user (it also shows
/// in the pinned strip), or its command is running or failed. Answered and resolved items, and
/// commands that ran or were declined, leave the feed: the answer shows on the conversation.
pub fn shows_needs(d: &NeedsYouDetails, card: &needs::Card, live: Live<'_>) -> bool {
    card.items.iter().any(|ci| {
        let snapshot = d.items.iter().find(|x| x.id == ci.id).and_then(|x| x.command.as_ref());
        let command = snapshot.and_then(|snap| match live {
            Some((digests, history)) => command::current(digests, Some(history), &d.captain_id, &ci.id, Some(snap)),
            None => Some(snap.clone()),
        });
        match command {
            Some(c) => match command::phase(&c) {
                Phase::Proposed => ci.state == ItemState::Open,
                Phase::Running | Phase::Lost => true,
                Phase::Ended(code) => code != 0,
                Phase::Declined => false,
            },
            None => ci.state == ItemState::Open,
        }
    })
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
        if cfg!(test) {
            return 0;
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
    pub fn quick_answer(&mut self, captain_id: &str, item_id: &str, option: &str) {
        let mut p = needs::Panel::new(captain_id, item_id);
        p.text.focused = false;
        p.quiet = true;
        p.toggle(option);
        self.need = Some(p);
        self.send_need();
    }

    /// *Reply* on a card: the composer, addressed to that captain, with what was typed kept.
    pub fn reply_to(&mut self, captain_id: &str) {
        let handle =
            self.mention_captains().iter().find(|c| c.id == captain_id).map(crate::mention::handle).unwrap_or_else(|| captain_id.to_string());
        let typed = self.draft.text.trim_start();
        // Replace an address already at the front; keep the rest of the draft.
        let rest = match typed.strip_prefix('@') {
            Some(after) => after.split_once(char::is_whitespace).map(|(_, r)| r.trim_start()).unwrap_or(""),
            None => typed,
        };
        self.draft = rune::TextEdit::new(format!("@{handle} {rest}"));
        self.draft.focused = true;
    }

    /// *Move* on a guessed route: the composer with `/reroute `, for the captain it should have gone to.
    pub fn move_last(&mut self) {
        self.draft = rune::TextEdit::new("/reroute @".to_string());
        self.draft.focused = true;
    }
}

// ---------------------------------------------------------------- the pane

/// The Dispatch pane as a feed.
pub fn pane(s: &App, k: &Kit) -> El {
    let timeline = s.timeline();
    let items = project(&timeline, s.needs_live());
    let offset = local_offset();
    let today = day(needs::now(), offset);
    let newest_day = items.last().and_then(|i| day_of(i.time(), offset));
    let mut list = col().key("feed-items").w_full().gap(10.0).px(28.0).py(20.0);
    if items.is_empty() && s.stream.is_none() {
        list = list.child(view::empty_dispatch(s, k));
    }
    let mut shown: Option<i64> = None;
    for item in items.iter() {
        let d = day_of(item.time(), offset);
        if let Some(d) = d.filter(|d| shown != Some(*d)) {
            list = list.child(day_header(k, d, today));
            shown = Some(d);
        }
        // The newest day reads as cards, older days as one-line rows; a click flips one.
        let card = (d.is_none() || d == newest_day) != s.feed.is_open(item.key());
        list = list.child(item_view(s, k, item, card, offset));
    }
    if let Some(stream) = &s.stream {
        list = list.child(view::stream_view(k, &stream.text, &stream.thinking, s.tool.as_deref()));
    } else if s.dispatch.busy {
        list = list.child(view::working(k, s.tool.as_deref()));
    }
    // Same key as the transcript: sending scrolls it to the bottom (`scroll_to_bottom`).
    let feed = col()
        .key("transcript")
        .w_full()
        .grow(1.0)
        .min_h(0.0)
        .scroll(ScrollSpec { stick_bottom: true })
        .scroll_edge_fade(12.0)
        .child(col().w_full().items_center().child(list.max_w(820.0)));
    let mut pane = col().key("dispatch-pane").w_full().h_full().min_h(0.0).child(feed);
    if let Some(strip) = pinned(s, k) {
        pane = pane.child(strip);
    }
    if let Some(strip) = view::activity_strip(s, k) {
        pane = pane.child(strip);
    }
    pane.child(view::composer(s, k, "Message Helm — @captain to address one, / for commands"))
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
        Item::Lines(l) => lines_view(k, l, s.feed.is_open(item.key()), offset),
    }
}

/// Who a talk is with: the captains that replied or were addressed, else Helm (Dispatch).
fn talk_people(t: &Talk<'_>) -> Vec<(String, String)> {
    let mut out: Vec<(String, String)> = Vec::new();
    let mut add = |id: &str, name: &str| {
        if !id.is_empty() && !out.iter().any(|(i, _)| i == id) {
            out.push((id.to_string(), name.to_string()));
        }
    };
    for (_, d) in &t.replies {
        add(&d.captain_id, &d.captain_name);
    }
    for r in &t.routes {
        add(&r.captain_id, &r.captain_name);
    }
    out
}

fn talk_title(t: &Talk<'_>) -> String {
    let people = talk_people(t);
    if people.is_empty() { "Helm".into() } else { people.iter().map(|(_, n)| n.as_str()).collect::<Vec<_>>().join(", ") }
}

/// The talk's headline: the first reply's first sentence, else Dispatch's, else your message.
fn talk_headline(t: &Talk<'_>) -> String {
    if let Some((item, d)) = t.replies.first() {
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

/// A talk as one line: ↩ who · You: … — headline · time. A click opens it as a card.
fn talk_line(s: &App, k: &Kit, t: &Talk<'_>, offset: i64) -> El {
    let key = t.key.clone();
    let mut words = String::new();
    if let Some(m) = &t.message {
        words.push_str(&format!("You: {} — ", view::one_line(m, 80)));
    }
    words.push_str(&talk_headline(t));
    let (mark, ink) = if t.replies.iter().any(|(_, d)| d.error.is_some()) { ("!", k.c.warning.icon) } else { ("↩", k.c.text_accent) };
    let _ = s;
    compact_row(k, format!("feed-{key}"), mark, ink, &talk_title(t), &words, &clock(&t.last, offset))
        .role("button")
        .label(format!("Open: {}", view::one_line(&words, 80)))
        .on_press(move |s: &mut App| s.feed.toggle_open(&key))
}

/// A one-line row: mark, who, what, time.
fn compact_row(k: &Kit, key: String, mark: &str, ink: Color, who: &str, what: &str, time: &str) -> El {
    row()
        .key(key)
        .w_full()
        .gap(8.0)
        .px(14.0)
        .py(5.0)
        .radius(8.0)
        .center_y()
        .hover_fill(k.c.surface_raised_hover)
        .child(text(mark.to_string()).font(k.ty.small_medium).color(ink).w(12.0))
        .child(text(who.to_string()).font(k.ty.small_medium).color(k.c.text_muted).truncate().max_w(140.0).shrink())
        .child(ui::line(text(what.to_string()).font(k.ty.small).color(k.c.text_muted)).grow(1.0))
        .child(text(time.to_string()).font(k.ty.small).color(k.c.text_faint))
}

/// The top line of a card: avatar, who, what happened, time; a click on the empty part folds it.
fn card_meta(k: &Kit, who: &str, kind: &str, kind_ink: Color, extra: Option<String>, time: &str) -> El {
    let mut r = row()
        .w_full()
        .gap(6.0)
        .center_y()
        .child(view::avatar(who, k))
        .child(ui::line(text(who.to_string()).font(k.ty.small_medium).color(k.c.text_base)))
        .child(text("·").font(k.ty.small).color(k.c.text_faint))
        .child(text(kind.to_string()).font(k.ty.small_medium).color(kind_ink));
    if let Some(x) = extra {
        r = r.child(text("·").font(k.ty.small).color(k.c.text_faint)).child(ui::line(text(x).font(k.ty.small).color(k.c.text_faint)));
    }
    r.child(el().grow(1.0)).child(text(time.to_string()).font(k.ty.small).color(k.c.text_faint))
}

fn small_button(label: &str, variant: ButtonVariant) -> Button {
    Button::new(label.to_string()).variant(variant).control_size(ControlSize::Small)
}

/// A talk as a card: what you said, then each reply's headline and two lines (or the whole
/// reply, with Run on its shell blocks and its artifact cards), then Reply / Show / Open thread.
fn talk_card(s: &App, k: &Kit, t: &Talk<'_>, offset: i64) -> El {
    let key = format!("feed-{}", t.key);
    let full = s.feed.full(&t.key);
    let people = talk_people(t);
    let waiting = t.waiting();
    let failed = t.replies.iter().any(|(_, d)| d.error.is_some()) || t.helm_said().any(|i| i.stop_reason.is_some() && !i.network);
    let (kind, kind_ink) = if failed {
        ("needs a look", k.c.warning.icon)
    } else if !t.replies.is_empty() {
        ("replied", k.c.text_accent)
    } else if !waiting.is_empty() {
        ("working", k.c.text_faint)
    } else if t.helm_said().next().is_some() {
        ("answered", k.c.text_accent)
    } else {
        ("sent", k.c.text_faint)
    };
    let thread = t.replies.iter().map(|(_, d)| d.thread_id.as_str()).find(|id| !id.is_empty()).map(str::to_string);
    let mut body = col().w_full().gap(8.0).child(card_meta(k, &talk_title(t), kind, kind_ink, None, &clock(&t.last, offset)));
    if let Some(m) = &t.message {
        let mut you = row()
            .key(format!("{key}-you"))
            .w_full()
            .gap(6.0)
            .pl(26.0)
            .child(text("You:").font(k.ty.small_medium).color(k.c.text_faint))
            .child(ui::line(text(view::one_line(m, 240)).font(k.ty.small).color(k.c.text_muted)).grow(1.0));
        if !t.images.is_empty() {
            you = you.child(text(format!("�� {}", t.images.len())).font(k.ty.small).color(k.c.text_faint));
        }
        body = body.child(you);
        let routed: Vec<String> = t.routes.iter().map(view::route_label).collect();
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
            part = part.child(ui::line(text(d.captain_name.clone()).font(k.ty.small_medium).color(k.c.text_muted)));
        }
        let (head, rest) = headline(&md);
        let short = is_short(&md);
        longer |= !short;
        if full || short {
            part = part.child(
                links::markdown(md.clone())
                    .selectable(true)
                    .code_frame(view::command_frame(k, s.project_dir_of(&d.captain_id), &d.captain_name))
                    .build(k),
            );
        } else {
            part = part.child(ui::para(text(head).font(k.ty.body_medium).color(k.c.text_strong)));
            if !rest.is_empty() {
                part = part.child(text(rest).font(k.ty.ui).color(k.c.text_muted).max_lines(2).wrap_anywhere().shrink());
            }
        }
        if let Some(cards) = crate::artifacts::cards(s, k, &ikey, &md) {
            part = part.child(cards);
        }
        if let Some(tag) = view::reply_tag(d) {
            part = part.child(ui::line(text(tag).font(k.ty.small).color(k.c.text_faint)));
        }
        if let Some(error) = &d.error {
            part = part.child(ui::para(text(format!("Incomplete: the captain's run failed ({error}).")).font(k.ty.small).color(k.c.warning.icon)));
        }
        body = body.child(part);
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
                ("No network: Dispatch answers when it is back.".to_string(), k.c.text_faint)
            } else if item.stop_reason.as_deref() == Some("aborted") {
                ("Stopped.".to_string(), k.c.text_faint)
            } else {
                (format!("The Dispatch model failed: {why}"), k.c.danger.icon)
            };
            part = part.child(ui::para(text(note).font(k.ty.small).color(ink)).selectable(true));
        }
        body = body.child(part);
    }
    for (id, name) in &waiting {
        let running = s.captain_digests().iter().any(|c| c.captain_id == *id && c.captain_thread_state == "running");
        let mut w = row().key(format!("{key}-wait-{id}")).gap(8.0).pl(26.0).center_y();
        if running {
            w = w.child(Spinner::new().size(12.0).color(k.c.icon_muted).build(k));
        }
        let words = if running { format!("{name} is working…") } else { format!("Waiting for {name}") };
        body = body.child(w.child(text(words).font(k.ty.small).color(k.c.text_faint)));
    }
    if s.show_tools {
        let tools: Vec<String> = t.helm.iter().filter_map(|i| i.tool_name.clone()).collect();
        if !tools.is_empty() {
            body = body.child(ui::line(text(format!("↳ {}", tools.join(", "))).font(k.ty.small.mono()).color(k.c.text_faint)).pl(26.0));
        }
    }
    // Actions: Reply to each captain, Show full reply / less, Open thread.
    let mut acts = row().key(format!("{key}-actions")).gap(6.0).pl(26.0).flex_wrap().center_y();
    for (id, name) in people.iter().take(3) {
        let cid = id.clone();
        let label = if people.len() > 1 { format!("Reply to {name}") } else { "Reply".to_string() };
        acts = acts.child(
            small_button(&label, ButtonVariant::Outline)
                .help(format!("Address your next message to {name}"))
                .on_press(move |s: &mut App| s.reply_to(&cid))
                .build(k)
                .key(format!("{key}-reply-{id}")),
        );
    }
    // The router guessed (the captain you last wrote to): offer to move it, while /reroute can.
    if t.newest && t.routes.iter().any(|r| r.guessed) {
        acts = acts.child(
            small_button("Move…", ButtonVariant::Outline)
                .help("The router guessed this captain: send the message to another one (/reroute)")
                .on_press(|s: &mut App| s.move_last())
                .build(k)
                .key(format!("{key}-move")),
        );
    }
    if longer {
        let tk = t.key.clone();
        acts = acts.child(
            small_button(if full { "Show less" } else { "Show full reply" }, ButtonVariant::Ghost)
                .on_press(move |s: &mut App| s.feed.toggle_full(&tk))
                .build(k)
                .key(format!("{key}-full")),
        );
    }
    if let Some(id) = thread {
        acts = acts.child(
            small_button("Open thread", ButtonVariant::Ghost).on_press(move |s: &mut App| s.open_thread(&id)).build(k).key(format!("{key}-thread")),
        );
    }
    if s.feed.is_open(&t.key) {
        let tk = t.key.clone();
        acts = acts.child(
            small_button("Fold", ButtonVariant::GhostMuted)
                .help("Back to one line")
                .on_press(move |s: &mut App| s.feed.toggle_open(&tk))
                .build(k)
                .key(format!("{key}-fold")),
        );
    }
    body = body.child(acts);
    let border = if failed { k.c.warning.icon.alpha(0.5) } else { k.c.border_weak };
    col().key(key).w_full().px(14.0).py(12.0).radius(12.0).fill(k.c.surface_raised_base).border(1.0, border).child(body)
}

/// A needs-you card in the timeline: one line saying where it is; open items point down at the
/// pinned strip. A click opens the full card (`view::needs_card`).
fn needs_item(s: &App, k: &Kit, item: &DispatchItem, d: &NeedsYouDetails, card: &needs::Card, open: bool, offset: i64) -> El {
    let key = format!("feed-{}", item.entry_id);
    let ek = item.entry_id.clone();
    let opened = s.feed.is_open(&item.entry_id);
    if opened {
        let fold =
            small_button("Fold", ButtonVariant::GhostMuted).on_press(move |s: &mut App| s.feed.toggle_open(&ek)).build(k).key(format!("{key}-fold"));
        return col()
            .key(key.clone())
            .w_full()
            .gap(4.0)
            .child(view::needs_card(s, k, format!("{key}-card"), d, card))
            .child(row().w_full().justify_end().child(fold));
    }
    let _ = open;
    let first = card.items.first();
    let command = first
        .and_then(|i| d.items.iter().find(|x| x.id == i.id))
        .and_then(|x| x.command.as_ref())
        .and_then(|snap| command::current(s.captain_digests(), s.needs_history.as_ref(), &d.captain_id, &first?.id, Some(snap)));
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
        (None, _) => first
            .and_then(|i| i.status.clone())
            .map(|(a, b, c)| format!("{a}{b}{c}"))
            .unwrap_or_else(|| needs::card_title(card.state, &d.captain_name)),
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
    compact_row(k, key, mark, ink, &d.captain_name, &format!("{what}{more} — {status}"), &clock(&item.timestamp, offset))
        .role("button")
        .label(format!("Show the card: {what}"))
        .on_press(move |s: &mut App| s.feed.toggle_open(&ek))
}

/// A rollup row: "3 crew updates: board-4 started · …"; a click lists each one.
fn lines_view(k: &Kit, l: &Lines, open: bool, offset: i64) -> El {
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
        let who = if l.kind == LinesKind::Crew { "Crew" } else { "Helm" };
        let mut r = compact_row(k, key, mark, ink, who, &plain(&x.text), &time);
        if let Some(id) = x.thread_id.clone() {
            r = r.role("button").label(format!("Open thread {id}")).on_press(move |s: &mut App| s.open_thread(&id));
        }
        return r;
    }
    let failed = l.lines.iter().any(|x| x.lifecycle.as_deref() == Some("failed") || x.level == "error");
    let (mark, ink) = if failed { ("!", k.c.warning.icon) } else { ("≡", k.c.text_faint) };
    let (who, noun) = match l.kind {
        LinesKind::Crew => ("Crew", "crew updates"),
        LinesKind::Notes => ("Helm", "notes"),
    };
    let summary = l.lines.iter().rev().take(3).map(|x| view::one_line(&plain(&x.text), 60)).collect::<Vec<_>>().join(" · ");
    let fk = first.clone();
    let head = compact_row(k, format!("{key}-head"), mark, ink, who, &format!("{} {noun}: {summary}", l.lines.len()), &time)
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
                .child(ui::line(text(plain(&x.text)).font(k.ty.small).color(k.c.text_faint)).grow(1.0))
                .child(text(clock(&x.time, offset)).font(k.ty.small).color(k.c.text_faint));
            if let Some(id) = x.thread_id.clone() {
                r = r.role("button").label(format!("Open thread {id}")).on_press(move |s: &mut App| s.open_thread(&id));
            }
            c = c.child(r);
        }
    }
    c
}

// ---------------------------------------------------------------- pinned needs-you

/// The open needs-you items of every captain, right above the composer: options as buttons (one
/// click answers), proposed commands with Run / Copy / Decline, answered items quiet until their
/// captain resolves them. None when nothing needs you.
pub fn pinned(s: &App, k: &Kit) -> Option<El> {
    let list = needs::entries(s.captain_digests());
    if list.is_empty() && s.need_sent.is_none() {
        return None;
    }
    let now = needs::now();
    let open = list.iter().filter(|n| !n.answered()).count();
    let mut c = col().key("needs").role("group").label("Needs you").w_full().gap(8.0).px(12.0).py(10.0);
    if !list.is_empty() {
        let mut title = vec![if open > 0 { format!("{open} need{} your call", if open == 1 { "s" } else { "" }) } else { String::new() }];
        let answered = list.len() - open;
        if answered > 0 {
            title.push(format!("{answered} answered, waiting for the captain"));
        }
        title.retain(|t| !t.is_empty());
        c = c.child(
            row()
                .w_full()
                .gap(8.0)
                .center_y()
                .child(text("⚑").font(k.ty.small_medium).color(if open > 0 { k.c.warning.icon } else { k.c.success.icon }))
                .child(ui::line(text(title.join(" · ")).font(k.ty.small_medium).color(k.c.text_muted)).grow(1.0)),
        );
    }
    for n in &list {
        c = c.child(pinned_row(s, k, n, now));
    }
    if let Some(sent) = &s.need_sent {
        c = c.child(ui::line(text(sent.clone()).key("need-sent").font(k.ty.small).color(k.c.success.icon)));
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

fn pinned_row(s: &App, k: &Kit, n: &needs::Need<'_>, now: i64) -> El {
    let key = format!("need-{}-{}", n.captain_id, n.item.id);
    let (cid, iid) = (n.captain_id.to_string(), n.item.id.clone());
    let quiet = s.need.as_ref().filter(|p| p.quiet && p.captain_id == n.captain_id && p.item_id == n.item.id);
    let sending = quiet.is_some_and(|p| p.sending);
    let age = n.state_label(now);
    let head = |mark: &'static str, ink: Color| {
        row()
            .w_full()
            .gap(8.0)
            .center_y()
            .child(text(mark).font(k.ty.small_medium).color(ink).w(12.0))
            .child(text(n.captain_name.to_string()).font(k.ty.small_medium).color(k.c.text_base).truncate().max_w(140.0).shrink())
            .child(
                ui::para(text(n.item.text.clone()).font(k.ty.small).color(if n.answered() { k.c.text_faint } else { k.c.text_base }))
                    .max_lines(2)
                    .grow(1.0),
            )
            .child(ui::line(text(age.clone()).font(k.ty.small).color(k.c.text_faint)).max_w(140.0))
    };
    let mut r = col().key(key.clone()).w_full().gap(6.0).px(6.0).py(4.0).radius(8.0);
    if let Some(cmd) = &n.item.command {
        // A proposed command: the exact command, and the card's buttons (`command.rs`).
        let ph = command::phase(cmd);
        r = r.child(head("$", if ph == Phase::Proposed { k.c.warning.icon } else { k.c.text_accent })).child(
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
        let busy = s.commands.pending(n.captain_id, &n.item.id);
        let offline = !s.connected();
        let mut acts = row().gap(6.0).pl(20.0).center_y().flex_wrap();
        if ph == Phase::Proposed {
            let (c2, i2) = (cid.clone(), iid.clone());
            acts = acts.child(
                small_button(if busy { "Opening…" } else { "Run" }, ButtonVariant::Submit)
                    .icon(&glyphs::TRIANGLE_RIGHT)
                    .disabled(busy || offline)
                    .help(format!("Run it now in {}", crate::run::terminal_app()))
                    .on_press(move |s: &mut App| s.run_proposed(&c2, &i2))
                    .build(k)
                    .key(format!("{key}-run")),
            );
        } else if let Some((mark, words, _)) = command::outcome(cmd) {
            acts = acts.child(ui::line(text(format!("{mark} {words}")).font(k.ty.small).color(k.c.text_accent)));
        }
        let copied = cmd.command.clone();
        acts = acts.child(
            small_button("Copy", ButtonVariant::Ghost)
                .icon(&glyphs::COPY)
                .on_press_tx(move |_: &mut App, tx: &mut Tx| tx.copy(copied.clone()))
                .build(k)
                .key(format!("{key}-copy")),
        );
        let (c2, i2) = (cid.clone(), iid.clone());
        acts = acts.child(
            small_button("Details…", ButtonVariant::Ghost)
                .help("Why, where it runs, who proposed it, and whether its output goes back")
                .on_press(move |s: &mut App| s.open_need(&c2, &i2))
                .build(k)
                .key(format!("{key}-details")),
        );
        let (c2, i2) = (cid.clone(), iid.clone());
        acts = acts.child(
            small_button(if ph == Phase::Running { "Stop waiting" } else { "Decline" }, ButtonVariant::GhostMuted)
                .disabled(busy || offline)
                .on_press(move |s: &mut App| s.decline_proposed(&c2, &i2))
                .build(k)
                .key(format!("{key}-decline")),
        );
        r = r.child(acts);
        if let Some(e) = s.commands.error(n.captain_id, &n.item.id) {
            r = r.child(ui::para(text(e.to_string()).font(k.ty.small).color(k.c.danger.icon)).pl(20.0));
        }
        return r;
    }
    if n.answered() {
        let said = needs::answer_text(n.item);
        return r.child(head("✓", k.c.success.icon)).child(
            ui::line(text(format!("you answered: {said} · waiting for {}", n.captain_name)).font(k.ty.small).color(k.c.success.icon)).pl(20.0),
        );
    }
    r = r.child(head("⚑", k.c.warning.icon));
    let mut acts = row().gap(6.0).pl(20.0).center_y().flex_wrap();
    for (i, o) in n.item.options.iter().enumerate().take(4) {
        let (c2, i2, label) = (cid.clone(), iid.clone(), o.label.clone());
        let mut b = small_button(&o.label, if i == 0 { ButtonVariant::Submit } else { ButtonVariant::Outline })
            .disabled(sending || !s.connected())
            .on_press(move |s: &mut App| s.quick_answer(&c2, &i2, &label));
        if let Some(d) = &o.description {
            b = b.help(d.clone());
        }
        acts = acts.child(b.build(k).key(format!("{key}-opt-{i}")));
    }
    let (c2, i2) = (cid.clone(), iid.clone());
    let answer = if n.item.options.is_empty() { "Answer…" } else { "Other…" };
    if needs::allows_text(n.item) || n.item.options.is_empty() || n.item.options.len() > 4 {
        acts = acts.child(
            small_button(answer, ButtonVariant::Ghost).on_press(move |s: &mut App| s.open_need(&c2, &i2)).build(k).key(format!("{key}-answer")),
        );
    }
    if let Some(thread) = n.item.thread_id.clone() {
        acts = acts.child(
            small_button("Open thread", ButtonVariant::Ghost)
                .on_press(move |s: &mut App| s.open_thread(&thread))
                .build(k)
                .key(format!("{key}-thread")),
        );
    }
    r = r.child(acts);
    if sending {
        r = r.child(ui::line(text("Sending…").font(k.ty.small).color(k.c.text_faint)).pl(20.0));
    }
    if let Some(e) = quiet.and_then(|p| p.error.clone()) {
        r = r.child(ui::para(text(e).key(format!("{key}-error")).font(k.ty.small).color(k.c.danger.icon)).pl(20.0));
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

    fn routed(id: &str, t: &str, msg: &str, captain: &str, text: &str) -> DispatchItem {
        helm(
            id,
            t,
            "helm-routed",
            json!({ "messageId": msg, "text": text, "captainId": captain, "captainName": captain, "step": "address", "delivery": "queue" }),
        )
    }

    fn reply(id: &str, t: &str, captain: &str, to: Option<&str>, text: &str) -> DispatchItem {
        let mut d = json!({ "captainId": captain, "captainName": captain, "threadId": format!("{captain}-captain"), "text": text });
        if let Some(to) = to {
            d["inReplyTo"] = json!(to);
        }
        helm(id, t, "helm-reply", d)
    }

    fn notice(id: &str, t: &str, lifecycle: Option<&str>, text: &str) -> DispatchItem {
        let mut d = json!({ "level": "info", "text": text, "captainId": "board", "threadId": "board-4" });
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
    fn dispatch_answers_and_tools_join_the_message() {
        let items = [
            item(json!({ "entryId": "u", "timestamp": "2026-11-24T17:36:00Z", "role": "user", "text": "what's up?" })),
            item(json!({ "entryId": "a1", "timestamp": "2026-11-24T17:36:04Z", "role": "assistant", "text": "", "toolCalls": ["helm_status"] })),
            item(json!({ "entryId": "t", "timestamp": "2026-11-24T17:36:05Z", "role": "tool", "toolName": "helm_status", "text": "3" })),
            item(json!({ "entryId": "a2", "timestamp": "2026-11-24T17:36:09Z", "role": "assistant", "text": "Two captains are busy." })),
        ];
        let f = feed(&items);
        assert_eq!(kinds(&f), ["talk:u+0r+3h"]);
        let Item::Talk(t) = &f[0] else { panic!() };
        assert_eq!(talk_headline(t), "Two captains are busy.");
    }

    #[test]
    fn a_split_message_is_one_item_with_both_replies() {
        let first = helm(
            "r1",
            "2026-11-24T17:30:00Z",
            "helm-routed",
            json!({ "messageId": "m1", "text": "fix it.", "captainId": "board", "captainName": "Board",
            "step": "address", "delivery": "queue", "split": { "index": 1, "count": 2, "message": "@board fix it. @docs note it." } }),
        );
        let second = helm(
            "r2",
            "2026-11-24T17:30:00Z",
            "helm-routed",
            json!({ "messageId": "m2", "text": "note it.", "captainId": "docs", "captainName": "Docs",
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
    fn notes_weigh_by_level_and_crew_failures() {
        assert_eq!(weight("info", None), Weight::Info);
        assert_eq!(weight("", None), Weight::Info);
        assert_eq!(weight("info", Some("started")), Weight::Info);
        assert_eq!(weight("info", Some("finished")), Weight::Info);
        assert_eq!(weight("info", Some("asking")), Weight::Info);
        assert_eq!(weight("info", Some("failed")), Weight::Attention, "a crew failure is sent as info");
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
        assert_eq!(kinds(&feed(&items)), ["talk:u+0r+0h", "Crew:2", "Notes:2"]);
    }

    #[test]
    fn helmd_notices_show_only_when_they_warn() {
        let n = |id: &str, level: &str, time: &str| crate::protocol::DispatchNotice {
            id: id.into(),
            level: level.into(),
            text: id.into(),
            time: time.into(),
        };
        let notices = [n("reloaded", "info", "2026-11-24T17:30:00Z"), n("offline", "warning", "2026-11-24T17:31:00Z")];
        let timeline: Vec<Entry<'_>> = notices.iter().map(Entry::Notice).collect();
        let f = project(&timeline, None);
        assert_eq!(kinds(&f), ["Notes:1"]);
        assert_eq!(f[0].key(), "notice-offline");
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
            helm(id, "2026-11-24T17:30:00Z", "helm-needs-you", json!({ "captainId": "board", "captainName": "Board", "items": items }))
        };
        let open = card("c", json!([{ "id": "m", "text": "Merge?" }]));
        let answered = card("c1", json!([{ "id": "a", "text": "Deploy?", "answer": { "option": "Yes", "answeredAt": "2026-11-24T17:31:00Z" } }]));
        let empty = card("c2", json!([]));
        let answer = helm(
            "a1",
            "2026-11-24T17:31:00Z",
            "helm-answer",
            json!({ "captainId": "board", "captainName": "Board", "itemId": "gone", "itemText": "?", "option": "Merge" }),
        );
        let items = [open, answered, empty, answer];
        assert_eq!(kinds(&feed(&items)), ["needs:c"]);
    }

    #[test]
    fn headlines_are_the_first_sentence() {
        assert_eq!(
            headline("Found it: the test raced the **payment iframe**. Crew thread `board-3` fixed it.\n\n- waits"),
            ("Found it: the test raced the payment iframe.".to_string(), "Crew thread board-3 fixed it. waits".to_string())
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
        s.reply_to("board");
        assert_eq!(s.draft.text, "@b ");
        assert!(s.draft.focused);
        s.draft = rune::TextEdit::new("@docs also the changelog");
        s.reply_to("ops");
        assert_eq!(s.draft.text, "@ops also the changelog");
        s.draft = rune::TextEdit::new("thanks");
        s.reply_to("docs");
        assert_eq!(s.draft.text, "@docs thanks");
    }

    #[test]
    fn an_option_answers_without_the_panel() {
        let mut s = App::default();
        crate::sample::needs(&mut s);
        let n = needs::entries(s.captain_digests()).into_iter().find(|n| !n.answered() && !n.item.options.is_empty()).unwrap();
        let (cid, iid, label) = (n.captain_id.to_string(), n.item.id.clone(), n.item.options[0].label.clone());
        s.quick_answer(&cid, &iid, &label);
        let p = s.need.as_ref().unwrap();
        assert!(p.quiet && p.option.as_deref() == Some(label.as_str()));
    }

    /// The whole pane, as the user sees it: the sample scenes draw, the pinned strip holds the
    /// open items (commands too) and closed commands are one-line rows.
    #[test]
    fn the_feed_scenes_draw() {
        use rune::{Env, Runtime};
        for scene in
            [crate::sample::feed as fn(&mut App), crate::sample::dispatch, crate::sample::proposed, crate::sample::cards, crate::sample::split]
        {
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
        assert!(rt.find("need-ops-n-6-decline").is_some(), "the running one with Stop waiting");
        let timeline = rt.state.timeline();
        let items = project(&timeline, rt.state.needs_live());
        let k = kinds(&items);
        assert!(!k.contains(&"needs:p1".to_string()) && !k.contains(&"needs:p2".to_string()), "declined and ran commands leave the feed: {k:?}");
        assert!(k.contains(&"needs:p3".to_string()) && k.contains(&"needs:p5".to_string()), "running and proposed ones stay: {k:?}");
    }
}
