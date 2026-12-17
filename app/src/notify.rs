//! Desktop notifications: macOS banners for what finishes or needs the user, so the app need not
//! be watched. Rune's `rune-notify` does the OS work (UNUserNotificationCenter, the permission
//! request on first use, click delivery); this module decides *what* notifies and *when*. The OS
//! sits behind the small [`Sink`] trait so the rules are tested with a fake.
//!
//! What notifies (one banner each, deduped by a key):
//!
//! - **Needs you**: a new open needs-you item of any agent. Title: the agent's name; body: the
//!   item's text. Two sub-kinds read differently: a **review** (the item links `helm://review/…`,
//!   "Review ready") and a **command** to approve (the item carries a proposed command).
//! - **Reply**: Orchestrator's answer to a message the user sent it.
//! - **Choice**: a select card waiting in Orchestrator ("Which agent is this for?").
//! - **Failure**: a thread (or an agent's own thread) entering `error`.
//!
//! Not progress, not the user's own messages, and nothing the user is looking at: a notification
//! is dropped when the app window is in front **and** its view shows the place the banner would
//! open ([`Screen::shows`]); in the background everything notifies. Items seen before the first
//! `status` of this process, or already notified, never notify again (reconnects, helmd's live
//! reload, a `status` refetch). Several banners within [`BATCH`] become one, "3 things need you".
//!
//! A click brings the window forward and opens the [`Target`]. Settings keeps the kinds the user
//! switched off in helmd's config (`app.notificationsOff`: kind keys, or `all` for the master).

use std::collections::{BTreeSet, HashSet};
use std::time::Duration;

use crate::client::ToUi;
use crate::protocol::{AgentDigest, DispatchDialog, HelmEvent};
use crate::state::{App, DigestTarget, View};

/// Banners that arrive within this long of the first one go out as one.
pub const BATCH: Duration = Duration::from_secs(3);
/// The longest body a banner carries (macOS cuts it anyway).
const BODY_MAX: usize = 180;
/// The `all` entry of `app.notificationsOff`: the master switch.
pub const ALL: &str = "all";
/// The `visitors` entry: the needs-you visitors on the desktop are off ("Visitors on screen").
pub const VISITORS: &str = "visitors";

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Kind {
    NeedsYou,
    Review,
    Command,
    Reply,
    Choice,
    Failure,
}

impl Kind {
    pub const ALL: [Kind; 6] = [Kind::NeedsYou, Kind::Review, Kind::Command, Kind::Reply, Kind::Choice, Kind::Failure];

    /// The name in `app.notificationsOff`.
    pub fn key(self) -> &'static str {
        match self {
            Kind::NeedsYou => "needs-you",
            Kind::Review => "review",
            Kind::Command => "command",
            Kind::Reply => "reply",
            Kind::Choice => "choice",
            Kind::Failure => "failure",
        }
    }

    pub fn label(self) -> &'static str {
        match self {
            Kind::NeedsYou => "Needs you",
            Kind::Review => "Review ready",
            Kind::Command => "Command to approve",
            Kind::Reply => "Orchestrator's answers",
            Kind::Choice => "Choices in Orchestrator",
            Kind::Failure => "Failures",
        }
    }

    pub fn blurb(self) -> &'static str {
        match self {
            Kind::NeedsYou => "A new item an agent needs you for.",
            Kind::Review => "A merge review is ready to read.",
            Kind::Command => "A proposed command is waiting for your Run.",
            Kind::Reply => "The reply to a message you sent Orchestrator.",
            Kind::Choice => "A card asking you to choose, such as which agent a message is for.",
            Kind::Failure => "A thread or agent failed.",
        }
    }
}

/// Where a click on a banner goes.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Target {
    /// Only bring the app forward (a batch of banners for different places).
    Focus,
    /// Orchestrator's feed.
    Dispatch,
    /// One agent's pane.
    Agent(String),
    /// A needs-you item's answer panel.
    Need { agent: String, item: String },
    /// A merge review.
    Review(String),
    /// A thread, in its agent's pane.
    Thread { agent: String, thread: String },
}

impl Target {
    /// The user info a banner carries (strings only, as the OS keeps them).
    pub fn to_info(&self) -> Vec<(&'static str, String)> {
        match self {
            Target::Focus => vec![("to", "focus".into())],
            Target::Dispatch => vec![("to", "dispatch".into())],
            Target::Agent(a) => vec![("to", "agent".into()), ("agent", a.clone())],
            Target::Need { agent, item } => vec![("to", "need".into()), ("agent", agent.clone()), ("item", item.clone())],
            Target::Review(t) => vec![("to", "review".into()), ("thread", t.clone())],
            Target::Thread { agent, thread } => vec![("to", "thread".into()), ("agent", agent.clone()), ("thread", thread.clone())],
        }
    }

    pub fn from_info(get: impl Fn(&str) -> Option<String>) -> Target {
        let need = |k: &str| get(k).filter(|v| !v.is_empty());
        match get("to").as_deref() {
            Some("dispatch") => Target::Dispatch,
            Some("agent") => need("agent").map_or(Target::Focus, Target::Agent),
            Some("need") => match (need("agent"), need("item")) {
                (Some(agent), Some(item)) => Target::Need { agent, item },
                (Some(agent), None) => Target::Agent(agent),
                _ => Target::Focus,
            },
            Some("review") => need("thread").map_or(Target::Focus, Target::Review),
            Some("thread") => match (need("agent"), need("thread")) {
                (Some(agent), Some(thread)) => Target::Thread { agent, thread },
                (Some(agent), None) => Target::Agent(agent),
                _ => Target::Focus,
            },
            _ => Target::Focus,
        }
    }
}

/// One banner.
#[derive(Clone, Debug, PartialEq)]
pub struct Posted {
    pub id: String,
    pub title: String,
    pub body: String,
    pub target: Target,
}

/// The OS side.
pub trait Sink {
    /// Whether one of the app's windows is in front.
    fn app_focused(&self) -> bool;
    /// Whether banners can be shown at all (a bundled `.app` on macOS).
    fn available(&self) -> bool;
    fn post(&self, n: &Posted);
}

/// What the user sees now: the part of the app's state that decides suppression.
#[derive(Clone, Debug, Default)]
pub struct Screen {
    pub view: Option<View>,
    /// The answer panel's (agent, item).
    pub need: Option<(String, String)>,
    /// The open review's thread.
    pub review: Option<String>,
}

impl Screen {
    /// Whether the screen already shows what a banner for `t` would open.
    pub fn shows(&self, t: &Target) -> bool {
        match t {
            Target::Focus => false,
            Target::Dispatch => self.view == Some(View::Dispatch),
            Target::Agent(a) | Target::Thread { agent: a, .. } => self.view == Some(View::Agent(a.clone())),
            Target::Need { agent, item } => {
                self.need.as_ref().is_some_and(|(a, i)| a == agent && i == item) || self.view == Some(View::Agent(agent.clone()))
            }
            Target::Review(t) => self.review.as_deref() == Some(t.as_str()),
        }
    }
}

pub struct Notifier {
    sink: Box<dyn Sink>,
    off: BTreeSet<String>,
    seen: HashSet<String>,
    /// The first `status` of this process seeded `seen` (silently).
    primed: bool,
    last_seq: u64,
    /// A message of the user's is waiting for Orchestrator's answer.
    awaiting_reply: bool,
    pending: Vec<Posted>,
    scheduled: bool,
    batches: u32,
    wake: Option<ToUi<App>>,
}

impl Default for Notifier {
    fn default() -> Self {
        Notifier::with_sink(Box::new(Native))
    }
}

fn clip(text: &str) -> String {
    let t = crate::ui::plain(text);
    if t.chars().count() <= BODY_MAX {
        return t;
    }
    let cut: String = t.chars().take(BODY_MAX - 1).collect();
    format!("{}…", cut.trim_end())
}

impl Notifier {
    pub fn with_sink(sink: Box<dyn Sink>) -> Self {
        Notifier {
            sink,
            off: BTreeSet::new(),
            seen: HashSet::new(),
            primed: false,
            last_seq: 0,
            awaiting_reply: false,
            pending: Vec::new(),
            scheduled: false,
            batches: 0,
            wake: None,
        }
    }

    /// How the flush after [`BATCH`] reaches the UI thread.
    pub fn set_wake(&mut self, wake: ToUi<App>) {
        self.wake = Some(wake);
    }

    pub fn available(&self) -> bool {
        self.sink.available()
    }

    pub fn set_off(&mut self, off: impl IntoIterator<Item = String>) {
        self.off = off.into_iter().collect();
    }

    /// The needs-you visitors on the desktop ("Visitors on screen"; `visitor.rs`), apart from
    /// the banners' master switch.
    pub fn visitors_on(&self) -> bool {
        !self.off.contains(VISITORS)
    }

    pub fn master_on(&self) -> bool {
        !self.off.contains(ALL)
    }

    pub fn enabled(&self, kind: Kind) -> bool {
        self.master_on() && !self.off.contains(kind.key())
    }

    /// The `app.notificationsOff` list after switching `entry` (a kind key or `all`).
    pub fn toggled(&self, entry: &str) -> Vec<String> {
        let mut off = self.off.clone();
        if !off.remove(entry) {
            off.insert(entry.to_string());
        }
        off.into_iter().collect()
    }

    /// Queue a banner once per `key`, unless its kind is off or the user is looking at its place.
    fn offer(&mut self, key: String, kind: Kind, note: Posted, screen: &Screen) {
        if !self.seen.insert(key) || !self.enabled(kind) || self.hidden(&note, screen) {
            return;
        }
        self.pending.push(note);
        self.schedule();
    }

    fn hidden(&self, note: &Posted, screen: &Screen) -> bool {
        self.sink.app_focused() && screen.shows(&note.target)
    }

    fn schedule(&mut self) {
        if self.scheduled {
            return;
        }
        self.scheduled = true;
        let Some(wake) = self.wake.clone() else { return };
        let _ = std::thread::Builder::new().name("helm-app-notify".into()).spawn(move || {
            std::thread::sleep(BATCH);
            wake(Box::new(|s: &mut App, _| s.flush_notifications()));
        });
    }

    /// A new `status`: every open needs-you item not seen yet. The first one only learns them.
    pub fn status(&mut self, agents: &[AgentDigest], screen: &Screen) {
        let first = !std::mem::replace(&mut self.primed, true);
        for agent in agents {
            for item in agent.digest.needs_you.iter().filter(|i| i.answer.is_none()) {
                let key = format!("need:{}:{}", agent.agent_id, item.id);
                // Parked: never a banner, and not one on unpark either.
                if first || item.parked_at.is_some() {
                    self.seen.insert(key);
                    continue;
                }
                let review = match DigestTarget::of(item) {
                    Some(DigestTarget::Review(t)) => Some(t),
                    _ => None,
                };
                let (kind, target, body) = if let Some(thread) = review {
                    (Kind::Review, Target::Review(thread), format!("Review ready: {}", clip(&item.text)))
                } else if item.command.is_some() {
                    (
                        Kind::Command,
                        Target::Need { agent: agent.agent_id.clone(), item: item.id.clone() },
                        format!("Command to approve: {}", clip(&item.text)),
                    )
                } else {
                    (Kind::NeedsYou, Target::Need { agent: agent.agent_id.clone(), item: item.id.clone() }, clip(&item.text))
                };
                let note = Posted { id: key.clone(), title: agent.name.clone(), body, target };
                self.offer(key, kind, note, screen);
            }
        }
    }

    /// A helmd event: a thread entering `error`.
    pub fn event(&mut self, event: &HelmEvent, agent_name: Option<&str>, screen: &Screen) {
        if event.seq != 0 {
            if event.seq <= self.last_seq {
                return;
            }
            self.last_seq = event.seq;
        }
        if event.kind != "thread.state" || event.state.as_deref() != Some("error") {
            return;
        }
        let (Some(agent), Some(thread)) = (&event.agent_id, &event.thread_id) else { return };
        let own = *thread == crate::feed::own_thread_id(agent);
        let what = if own { "The agent failed" } else { "A thread failed" };
        let body = match event.error.as_deref().filter(|e| !e.trim().is_empty()) {
            Some(e) => format!("{what}: {}", clip(e)),
            None => what.to_string(),
        };
        let target = if own { Target::Agent(agent.clone()) } else { Target::Thread { agent: agent.clone(), thread: thread.clone() } };
        let key = format!("fail:{thread}:{}", event.seq);
        let note = Posted { id: key.clone(), title: agent_name.unwrap_or(agent).to_string(), body, target };
        self.offer(key, Kind::Failure, note, screen);
    }

    /// The transcript grew. `user` / `reply` say what the new entries were, in order: a message
    /// of the user's, then the answer to it. (An answer with no message of the user's before it,
    /// such as Orchestrator reacting to a report, does not notify.)
    pub fn transcript(&mut self, entries: &[Entry<'_>], screen: &Screen) {
        for e in entries {
            match e {
                Entry::User => self.awaiting_reply = true,
                Entry::Reply { id, text } => {
                    if std::mem::take(&mut self.awaiting_reply) {
                        let key = format!("reply:{id}");
                        let note = Posted { id: key.clone(), title: "Orchestrator".into(), body: clip(text), target: Target::Dispatch };
                        self.offer(key, Kind::Reply, note, screen);
                    }
                }
            }
        }
    }

    /// A select card.
    pub fn dialog(&mut self, d: &DispatchDialog, screen: &Screen) {
        if d.method != "select" {
            return;
        }
        let body = d.message.as_deref().filter(|m| !m.trim().is_empty()).map_or_else(|| clip(&d.title), clip);
        let key = format!("dialog:{}", d.id);
        let note = Posted { id: key.clone(), title: clip(&d.title), body, target: Target::Dispatch };
        self.offer(key, Kind::Choice, note, screen);
    }

    /// The batch window ended: post what is still worth posting, as one banner when several.
    pub fn flush(&mut self, screen: &Screen) {
        self.scheduled = false;
        let pending = std::mem::take(&mut self.pending);
        let mut live: Vec<Posted> = pending.into_iter().filter(|n| !self.hidden(n, screen)).collect();
        match live.len() {
            0 => {}
            1 => self.sink.post(&live.remove(0)),
            n => {
                self.batches += 1;
                let mut names: Vec<&str> = Vec::new();
                for p in &live {
                    if !names.contains(&p.title.as_str()) {
                        names.push(&p.title);
                    }
                }
                let target = if live.iter().all(|p| p.target == live[0].target) { live[0].target.clone() } else { Target::Focus };
                let note =
                    Posted { id: format!("batch-{}", self.batches), title: format!("{n} things need you"), body: clip(&names.join(", ")), target };
                self.sink.post(&note);
            }
        }
    }
}

/// A transcript entry, as far as notifying cares.
pub enum Entry<'a> {
    User,
    Reply { id: &'a str, text: &'a str },
}

/// The macOS implementation (a no-op where banners cannot show, such as a bare `cargo run`).
pub struct Native;

impl Sink for Native {
    fn app_focused(&self) -> bool {
        rune_notify::app_focused()
    }

    fn available(&self) -> bool {
        rune_notify::available()
    }

    fn post(&self, n: &Posted) {
        use std::sync::atomic::{AtomicBool, Ordering};
        static ASKED: AtomicBool = AtomicBool::new(false);
        if !rune_notify::available() {
            return;
        }
        let mut note = rune_notify::Notification::new(n.id.clone(), n.title.clone()).body(n.body.clone());
        for (k, v) in n.target.to_info() {
            note = note.info(k, v);
        }
        // The first post would ask and drop the banner: ask first, then post once allowed.
        if ASKED.swap(true, Ordering::SeqCst) {
            rune_notify::post(&note);
        } else {
            rune_notify::request_permission(move |p| {
                if matches!(p, rune_notify::Permission::Allowed | rune_notify::Permission::Provisional) {
                    rune_notify::post(&note);
                }
            });
        }
    }
}

/// At launch: route clicks to the UI thread, and give the notifier its wake-up.
pub fn install(to_ui: ToUi<App>) -> ToUi<App> {
    let clicks = to_ui.clone();
    rune_notify::on_click(move |click| {
        let target = Target::from_info(|k| click.get(k).map(str::to_string));
        clicks(Box::new(move |s: &mut App, _| {
            rune_notify::bring_to_front();
            s.open_notification(&target);
        }));
    });
    to_ui
}

impl App {
    /// What the user sees now.
    pub fn screen(&self) -> Screen {
        Screen {
            view: Some(self.view.clone()),
            need: self.need.as_ref().map(|p| (p.agent_id.clone(), p.item_id.clone())),
            review: self.review.as_ref().map(|r| r.thread_id.clone()),
        }
    }

    /// A new `status`: notify for its new needs-you items.
    pub fn notify_status(&mut self) {
        let screen = self.screen();
        let Some(status) = &self.status else { return };
        self.notifier.status(&status.agents, &screen);
    }

    pub fn notify_event(&mut self, event: &HelmEvent) {
        let screen = self.screen();
        let name = event.agent_id.as_deref().and_then(|id| self.agent_digests().iter().find(|d| d.agent_id == id)).map(|d| d.name.clone());
        self.notifier.event(event, name.as_deref(), &screen);
    }

    pub fn flush_notifications(&mut self) {
        let screen = self.screen();
        self.notifier.flush(&screen);
    }

    /// A click on a banner (the window is already in front).
    pub fn open_notification(&mut self, target: &Target) {
        match target {
            Target::Focus => {}
            Target::Dispatch => self.select(View::Dispatch),
            Target::Agent(id) => self.select(View::Agent(id.clone())),
            Target::Need { agent, item } => {
                self.select(View::Agent(agent.clone()));
                if self.need_item(agent, item).is_some() {
                    self.open_need(agent, item);
                }
            }
            Target::Review(thread) => self.open_review(thread, None),
            Target::Thread { agent, thread } => self.go_to_need(agent, Some(thread)),
        }
    }

    /// Switch one kind (or the master) and store the list in helmd.
    pub fn toggle_notifications(&mut self, entry: &str) {
        let off = self.notifier.toggled(entry);
        self.notifier.set_off(off.clone());
        if let Some(r) = self.settings.result.as_mut() {
            r.notifications_off = off.clone();
        }
        self.store_notifications_off(off);
        self.visitors_setting();
    }
}

#[cfg(test)]
mod tests;
