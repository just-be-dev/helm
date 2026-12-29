//! The app's state and everything that changes it: connection events, helmd events, Orchestrator
//! stream, and what the user does. The view (`view/`) only reads it.

use std::collections::HashMap;

use rune::{TextEdit, Tx};
use rune_kit::shell::PaneState;
use serde::de::DeserializeOwned;
use serde_json::{Value, json};

use crate::activity::{ActivityPicture, ThreadActivity};
use crate::client::{Client, Link, Reply, codes};
use crate::mention::{self, MentionAgent, MentionRow};
use crate::protocol::{
    AgentGetResult, AgentInfo, AgentListResult, DispatchDialog, DispatchEvent, DispatchHostState, DispatchItem, DispatchNotice, DispatchNoticeAction,
    DispatchReadResult, HelmEvent, StatusResult, ThreadReadResult,
};

/// What clicking a digest item opens: the thread it is about, else its web link. Items with
/// neither are not clickable.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum DigestTarget {
    Thread(String),
    Link(String),
    /// A `helm://artifact/…` link: the deliverable the item is about.
    Artifact(crate::artifacts::Target),
    /// A `helm://review/<threadId>` link: the thread's guided review.
    Review(String),
}

impl DigestTarget {
    /// An artifact link wins (it is what the item points at), then the thread, then a web link;
    /// only `http(s)` links open in the browser.
    pub fn of(item: &crate::protocol::DigestItem) -> Option<Self> {
        if let Some(t) = item.link.as_deref().and_then(crate::review::parse_link) {
            return Some(Self::Review(t));
        }
        if let Some(t) = item.link.as_deref().and_then(crate::artifacts::parse_link) {
            return Some(Self::Artifact(t));
        }
        if let Some(id) = item.thread_id.as_deref().map(str::trim).filter(|t| !t.is_empty()) {
            return Some(Self::Thread(id.to_string()));
        }
        let link = item.link.as_deref().map(str::trim)?;
        (link.starts_with("https://") || link.starts_with("http://")).then(|| Self::Link(link.to_string()))
    }
}

#[derive(Clone, Debug, PartialEq)]
pub enum View {
    Dispatch,
    Agent(String),
    /// One agent's own settings (`agent_settings.rs`): profile, models, read-only facts.
    AgentSettings(String),
    /// Classifier credentials (`settings.rs`).
    Settings,
    /// What the spend went to (`costs.rs`), from the sidebar's cost counter.
    Costs,
    /// One agent's character creator and gallery (`characters.rs`), from its settings or Settings.
    Characters(String),
}

/// The assistant message the Orchestrator model is writing right now.
#[derive(Clone, Debug, Default)]
pub struct Stream {
    pub text: String,
    pub thinking: String,
    /// It ended; keep showing it until the transcript read that has it lands.
    pub done: bool,
}

#[derive(Clone, Debug, Default)]
pub struct OpenThread {
    pub id: String,
    pub read: Option<ThreadReadResult>,
    pub error: Option<String>,
    /// Blocks flipped from their default open/closed state (thread.rs keys; `all:<key>` for "show all").
    pub toggled: std::collections::HashSet<String>,
    /// The user scrolled away from the bottom (set from the scroll viewport, no rebuild).
    pub scrolled_up: std::rc::Rc<std::cell::Cell<bool>>,
    /// Items counted when the view was last at the bottom: more than this is "New activity".
    pub seen: usize,
    /// How many items `thread.read` is asked for; "Load older messages" raises it.
    pub limit: u32,
    /// A transcript entry to scroll to once it is loaded (a needs-you item's "Open conversation").
    pub seek: Option<String>,
    /// The block `seek` landed on, marked in the transcript.
    pub anchor: Option<String>,
    /// The conversation fills the main area instead of the side panel (⇧⌘F, the header's
    /// expand button; `fullscreen.rs`). Session only: a newly opened thread starts in the panel.
    pub full: bool,
    /// Opened from the restore file: if helmd no longer has it, it closes (`reload.rs`).
    pub restored: bool,
    /// Where the transcript's scroll view was last (set from `on_scroll_offset`).
    pub seen_scroll: std::rc::Rc<std::cell::Cell<crate::fullscreen::Seen>>,
    /// A toggle's scroll fraction, for the first frame of the other layout.
    pub restore: Option<f32>,
}

/// How far back "Open conversation" pages for its entry before it settles for the newest page.
pub const SEEK_LIMIT: u32 = THREAD_PAGE * 8;

pub const THREAD_PAGE: u32 = 120;

/// Tests: a helmd call made without a client: method, params, what runs on its reply.
#[cfg(test)]
pub type TestCall = (String, Value, Box<dyn FnOnce(&mut App, &mut Tx, Reply)>);

pub struct App {
    pub client: Option<Client<App>>,
    /// Tests: the calls made without a client, with what runs on their reply.
    #[cfg(test)]
    pub calls: std::cell::RefCell<Vec<TestCall>>,
    pub link: Link,
    pub status: Option<StatusResult>,
    pub view: View,

    // Orchestrator.
    pub dispatch: DispatchHostState,
    pub items: Vec<DispatchItem>,
    pub cursor: Option<String>,
    pub session_file: Option<String>,
    reading: bool,
    read_again: bool,
    pub stream: Option<Stream>,
    pub tool: Option<String>,
    /// Why Orchestrator could not be opened or a message not sent (shown above the composer).
    pub dispatch_error: Option<String>,
    /// The status ribbon (`ribbon.rs`) is expanded.
    pub ribbon_open: bool,
    pub draft: TextEdit,
    pub sending: bool,
    pub dialog_edit: TextEdit,
    /// Selects answered since the last message: the dialog and the option chosen (the feed keeps
    /// them as a line where the card was).
    pub dialogs_picked: Vec<(DispatchDialog, String)>,
    /// Every agent with its purpose (`agent.list`, archived ones too), for the `@` popup.
    pub roster: Vec<AgentInfo>,
    roster_loading: bool,
    roster_again: bool,
    /// The highlighted row of the `@` popup, for the query in `mention_for`.
    pub mention_active: usize,
    mention_for: String,
    /// The draft text the popup was dismissed (Esc) for; it reopens once the text changes.
    mention_closed: Option<String>,

    /// What running threads are doing now (`activity.subscribe` and its notifications).
    pub activity: Vec<ThreadActivity>,
    activity_sub: Option<String>,

    // Agents and threads.
    pub agents: HashMap<String, AgentGetResult>,
    pub thread: Option<OpenThread>,
    status_loading: bool,
    status_again: bool,

    pub sidebar: PaneState,
    pub inspector: PaneState,
    /// The window's width in points (reported by the root's layout); 0 until the first layout.
    pub win_w: f32,
    /// Orchestrator transcript blocks (thinking) the user opened or closed against their default.
    pub dispatch_toggled: std::collections::HashSet<String>,
    pub agents_collapsed: bool,
    /// The sidebar lists agents by recent activity (`app.agentSort`), not by name.
    pub agent_sort_recent: bool,
    /// Agent ids in the order the sidebar shows them; see `agent_order.rs`.
    pub agent_order: Vec<String>,
    /// The pointer is over the sidebar's agent list: its order is held.
    pub sidebar_hover: bool,
    /// The `icon` scene: draw only the app icon (`mise run app:icon` renders Helm.icns from it).
    pub icon_only: bool,
    /// Orchestrator as a feed (`feed.rs`): the transcript toggle and the rows opened into cards.
    pub feed: crate::feed::FeedState,
    /// Where the user last caught up with the feed, and this visit's "Since you left" line (`seen.rs`).
    pub seen: crate::seen::Seen,
    /// The Settings view's state (`settings.rs`).
    pub settings: crate::settings::Settings,
    /// Desktop notifications (`notify.rs`).
    pub notifier: crate::notify::Notifier,
    /// The needs-you visitors on the desktop (`visitor.rs`).
    pub visitors: crate::visitor::Visitors,
    /// Sound effects (`sound.rs`).
    pub sounds: crate::sound::Sounds,
    /// Settings → Profiles, also read by the agent pane (`profiles.rs`).
    pub profiles: crate::profiles::Profiles,
    pub leases: crate::lease::Leases,
    /// Who drives the computer through cua-driver (the screen lease) and the Stop chip.
    pub computer: crate::computer::Computer,
    pub agent_settings: crate::agent_settings::AgentSettings,
    /// The open dropdown of a "Thread models" section (`thread_models.rs`).
    pub thread_models_open: Option<String>,
    pub characters: crate::characters::Characters,
    /// The purpose being edited under the agent's name in its pane (`purpose.rs`).
    pub purpose_edit: Option<crate::purpose::PurposeEdit>,
    /// The Costs view's state (`costs.rs`).
    pub costs: crate::costs::Costs,
    /// Agents' recent-work summaries (`recent.rs`).
    pub recent: crate::recent::Recent,
    /// Relaunching on a new build (`reload.rs`).
    pub reload: crate::reload::Reload,
    /// ⌘R reloading the window in place (`refresh.rs`).
    pub refresh: crate::refresh::Refresh,
    /// The offline footer's retry button (`network.rs`).
    pub network_retry: crate::network::Retry,
    /// The needs-you answer panel, while the user has one open (`needs.rs`).
    pub need: Option<crate::needs::Panel>,
    /// Needs-you items expanded in Orchestrator's strip (context, option descriptions), by
    /// `agent/item`.
    pub needs_expanded: std::collections::HashSet<String>,
    /// The note above the composer (`notice.rs`): "Sent to Board." after an answer, for a few
    /// seconds; an error until dismissed.
    pub notice: Option<crate::notice::Notice>,
    /// How needs-you items ended (`needsYou.history`, then `digest.changed`), so the transcript's
    /// cards show each item's state now. None until loaded.
    pub needs_history: Option<crate::needs::History>,
    /// Images in the composer, sent with the next message (`attach.rs`).
    pub attachments: crate::attach::Attachments,
    /// The feed card the next message replies to (Reply on a card; a chip above the field).
    pub reply_target: Option<crate::feed::ReplyTarget>,
    /// Images of transcript messages, read from helmd's attachment store.
    pub media: crate::attach::Media,
    /// The hover preview of a message's images (`peek.rs`).
    pub peek: crate::peek::Peek,
    /// The pointer is on the sidebar's usage glance: its hover card is open (`view/usage_card.rs`).
    pub usage_hover: bool,
    /// Files and folders dropped on the composer that are not images: pills that send only their
    /// absolute paths (`[file] <path>` lines appended to the message), never their content.
    pub file_refs: Vec<std::path::PathBuf>,
    /// The inspector's composer: drafts per thread (`thread_compose.rs`).
    pub compose: crate::thread_compose::Compose,
    /// How a message reaches a run, and cancelling one command (`steer.rs`).
    pub steer: crate::steer::Steer,
    /// Background commands: their last output lines, and those being stopped (`waiting.rs`).
    pub waiting: crate::waiting::Waiting,
    /// Commenting on text selected in a conversation (`quote.rs`).
    pub quote: crate::quote::Quote,
    /// A file drag is over the composer.
    pub drop_over: bool,
    /// An image opened larger.
    pub viewing: Option<crate::attach::Viewing>,
    /// The large view's zoom and window (`lightbox.rs`).
    pub lightbox: crate::lightbox::Lightbox,
    /// The artifact panel's diagrams zoomed in place (`diagram_zoom.rs`).
    pub diagram_zoom: crate::diagram_zoom::DiagramZoom,
    /// The artifact panel, output files and known artifacts (`artifacts.rs`).
    pub artifacts: crate::artifacts::Artifacts,
    /// A thread's guided review, in the panel's place (`review.rs`).
    pub review: Option<crate::review::Review>,
    /// Find in the artifact panel's document (`find.rs`).
    pub find: crate::find::Find,
    /// Run / Decline clicks on proposed commands in flight, and their errors (`command.rs`).
    pub commands: crate::command::Commands,
    /// Proposed commands running (or ended) in the app's own terminal (`terminal_view.rs`).
    pub terminals: crate::terminal_view::Terminals,
    /// Notice actions (`notice_actions.rs`) that could not start, by run key.
    pub notice_action_errors: std::collections::HashMap<crate::terminal_view::RunKey, String>,
    /// Agents' tasks and the task sheet (`tasks.rs`).
    pub tasks: crate::tasks::Tasks,
    /// The "Cancel plan" confirmation, while open (`decide.rs`).
    pub cancel_plan: Option<crate::decide::CancelPlan>,
    /// Annotating Helm's own UI (⇧⌘A, `markup.rs`).
    pub markup: crate::markup::Markup,
    /// Crash reports from earlier runs, to send to the Helm agent (`crash.rs`).
    pub crash: crate::crash::Crashes,
    /// The "Archive agent?" confirmation, while open (`archive.rs`).
    pub archive: Option<crate::archive::ArchiveConfirm>,
    /// Agents whose `agent.unarchive` is in flight.
    pub restoring: std::collections::HashSet<String>,
}

impl Default for App {
    fn default() -> Self {
        App {
            client: None,
            notifier: Default::default(),
            visitors: Default::default(),
            #[cfg(test)]
            calls: Default::default(),
            link: Link::Connecting { detail: String::new() },
            status: None,
            view: View::Dispatch,
            dispatch: DispatchHostState { status: "stopped".into(), ..Default::default() },
            items: Vec::new(),
            cursor: None,
            session_file: None,
            reading: false,
            read_again: false,
            stream: None,
            tool: None,
            dispatch_error: None,
            ribbon_open: false,
            draft: TextEdit::new(""),
            sending: false,
            dialog_edit: TextEdit::new(""),
            dialogs_picked: Vec::new(),
            roster: Vec::new(),
            roster_loading: false,
            roster_again: false,
            mention_active: 0,
            mention_for: String::new(),
            mention_closed: None,
            activity: Vec::new(),
            activity_sub: None,
            agents: HashMap::new(),
            thread: None,
            status_loading: false,
            status_again: false,
            sidebar: PaneState::new(272.0).range(200.0, 420.0),
            inspector: PaneState::new(420.0).range(300.0, 720.0).collapsed(),
            win_w: 0.0,
            dispatch_toggled: Default::default(),
            agents_collapsed: false,
            agent_sort_recent: true,
            agent_order: Vec::new(),
            sidebar_hover: false,
            icon_only: false,
            feed: Default::default(),
            seen: Default::default(),
            settings: Default::default(),
            sounds: Default::default(),
            agent_settings: Default::default(),
            thread_models_open: None,
            characters: Default::default(),
            purpose_edit: None,
            profiles: Default::default(),
            leases: Default::default(),
            computer: Default::default(),
            costs: Default::default(),
            recent: Default::default(),
            reload: Default::default(),
            refresh: Default::default(),
            network_retry: Default::default(),
            need: None,
            needs_expanded: Default::default(),
            notice: None,
            needs_history: None,
            attachments: Default::default(),
            reply_target: None,
            media: Default::default(),
            peek: Default::default(),
            usage_hover: false,
            file_refs: Vec::new(),
            compose: Default::default(),
            steer: Default::default(),
            waiting: Default::default(),
            quote: Default::default(),
            drop_over: false,
            viewing: None,
            lightbox: Default::default(),
            diagram_zoom: Default::default(),
            artifacts: Default::default(),
            review: None,
            find: Default::default(),
            commands: Default::default(),
            terminals: Default::default(),
            notice_action_errors: Default::default(),
            tasks: Default::default(),
            cancel_plan: None,
            markup: Default::default(),
            crash: Default::default(),
            archive: None,
            restoring: Default::default(),
        }
    }
}

/// What a `dispatch.*` call that helmd does not know means: it is older than the app. The status
/// ribbon (`ribbon.rs`) shows it as "helmd older than the app"; the composer does not.
pub const HELMD_OLDER: &str = "this helmd is older than the app and cannot host Admiral: restart it from a checkout that has the Admiral host (helm daemon stop, then helm daemon start)";

/// What to tell the user when a `dispatch.*` call fails.
pub fn dispatch_error_text(e: &crate::client::RpcError) -> String {
    match e.code {
        codes::OFFLINE => "not connected to helmd".into(),
        // helmd from before the Orchestrator host (WP10): it has no dispatch.* methods.
        codes::METHOD_NOT_FOUND => HELMD_OLDER.into(),
        _ => e.message.clone(),
    }
}

fn parse<T: DeserializeOwned + Default>(value: Value) -> T {
    serde_json::from_value(value).unwrap_or_default()
}

impl App {
    /// A `dispatch.*` call showed that helmd is older than the app.
    pub fn helmd_older(&self) -> bool {
        self.dispatch_error.as_deref() == Some(HELMD_OLDER)
    }

    pub fn call_public(&self, method: &str, params: Value, done: impl FnOnce(&mut App, &mut Tx, Reply) + Send + 'static) {
        self.call(method, params, done)
    }

    pub(crate) fn call(&self, method: &str, params: Value, done: impl FnOnce(&mut App, &mut Tx, Reply) + Send + 'static) {
        match &self.client {
            Some(client) => client.call(method, params, done),
            #[cfg(test)]
            None => self.calls.borrow_mut().push((method.to_string(), params, Box::new(done))),
            #[cfg(not(test))]
            None => {}
        }
    }

    pub fn connected(&self) -> bool {
        matches!(self.link, Link::Connected { .. })
    }

    // ------------------------------------------------------------------ connection

    pub fn on_link(s: &mut App, tx: &mut Tx, link: Link) {
        let up = matches!(link, Link::Connected { .. });
        // ⌘R (`refresh.rs`): back from the reconnect it asked for, drop all helmd told us first.
        s.on_reload_link(&link);
        s.link = link;
        if !up {
            s.sending = false;
            s.stream = None;
            s.tool = None;
            s.dispatch.dialogs.clear();
            s.activity.clear();
            s.waiting.reset();
            s.activity_sub = None;
            return;
        }
        s.dispatch_error = None;
        // Live helmd events (history is the Orchestrator transcript's job), then the hosted Orchestrator.
        s.call("events.subscribe", json!({}), |_, _, _| {});
        // What running threads do now. A helmd older than `activity.*` answers with an error: no strip.
        s.call("activity.subscribe", json!({}), |s, _, reply| {
            if let Ok(v) = reply {
                let picture: ActivityPicture = parse(v);
                s.activity_sub = Some(picture.subscription_id);
                s.activity = picture.threads;
            }
        });
        s.call("dispatch.subscribe", json!({}), |s, _, reply| {
            if let Ok(v) = reply
                && let Some(state) = v.get("state")
            {
                s.dispatch = parse(state.clone());
            }
        });
        s.call("dispatch.open", json!({}), |s, _, reply| match reply {
            Ok(v) => {
                if let Some(state) = v.get("state") {
                    s.dispatch = parse(state.clone());
                }
                s.read_dispatch();
            }
            Err(e) => s.dispatch_error = Some(dispatch_error_text(&e)),
        });
        s.refresh_status();
        s.refresh_roster();
        s.crash_on_connect();
        s.load_needs_history();
        s.load_seen();
        s.read_dispatch();
        if let View::Agent(id) = s.view.clone() {
            s.load_agent(&id);
            s.load_tasks(&id);
        }
        if let Some(id) = s.thread.as_ref().map(|t| t.id.clone()) {
            s.load_thread(&id);
        }
        s.restore_panel();
        s.refetch_panels();
        let _ = tx;
    }

    /// The connection is (re)established: drop what the panels learned while offline (a sticky
    /// "not connected" error, a load that never answered) and fetch again what is on screen.
    pub fn refetch_panels(&mut self) {
        self.settings.error = None;
        self.settings.loading = false;
        self.costs.error = None;
        self.costs.loading = false;
        self.costs.limits_loading = false;
        self.costs.personal_loading = false;
        // The sidebar's usage glance is always on screen.
        self.load_limits();
        self.profiles.error = None;
        self.profiles.loading = false;
        // The agent pane shows profiles too; the list is small.
        self.load_profiles();
        // Who holds each agent (inert without a state remote).
        self.leases.loading = false;
        self.load_leases(true);
        // Who drives the computer (the screen lease's Stop strip).
        self.computer.loading = false;
        self.load_computer();
        // Always: the avatar style lives in settings.
        self.load_settings();
        if self.view == View::Costs {
            self.load_costs();
        }
    }

    pub fn on_notification(s: &mut App, tx: &mut Tx, method: &str, params: Value) {
        match method {
            "event" => {
                let event: HelmEvent = params.get("event").cloned().map(parse).unwrap_or_default();
                s.on_helm_event(&event);
            }
            "activity" => {
                let picture: ActivityPicture = parse(params);
                s.apply_activity(picture);
            }
            "dispatch.event" => {
                let Some(raw) = params.get("event").cloned() else { return };
                if let Ok(event) = serde_json::from_value::<DispatchEvent>(raw) {
                    s.on_dispatch_event(event, tx);
                }
            }
            _ => {}
        }
    }

    /// A pushed activity picture replaces the last one (pushes of an old subscription are ignored).
    pub fn apply_activity(&mut self, picture: ActivityPicture) {
        if self.activity_sub.as_deref() == Some(picture.subscription_id.as_str()) {
            self.activity = picture.threads;
            self.waiting.keep(&self.activity);
        }
    }

    /// The activity of one thread, while it runs, waits or starts.
    pub fn activity_of(&self, thread_id: &str) -> Option<&ThreadActivity> {
        self.activity.iter().find(|a| a.thread_id == thread_id)
    }

    fn on_helm_event(&mut self, event: &HelmEvent) {
        // helmd's connectivity check: the sidebar's offline line follows at once (before `status`).
        if event.kind == "network.changed"
            && let (Some(st), Some(network)) = (&mut self.status, &event.network)
        {
            st.daemon.network = Some(network.clone());
        }
        // Counts, headlines and needs-you lists come from `status`; one refresh covers a burst.
        self.refresh_status();
        self.notify_event(event);
        if !event.resolved.is_empty()
            && let Some(history) = &mut self.needs_history
        {
            crate::needs::remember(history, event.resolved.iter().cloned());
        }
        if event.kind == "agent.changed" {
            self.refresh_roster();
            // Archived elsewhere (the TUI, Orchestrator): its views close here too.
            if event.change.as_deref() == Some("archived")
                && let Some(id) = event.agent_id.clone()
            {
                self.agent_archived(&id);
            }
        }
        if event.kind == "settings.changed" && self.view == View::Settings {
            self.load_settings();
            self.load_update_status();
        }
        if event.kind == "dev.update" {
            self.on_dev_update(event);
        }
        if event.kind == "usage.notice" {
            self.on_usage_notice(event);
        }
        if event.kind == "transfer.changed" {
            self.on_transfer(event);
        }
        if event.kind == "computer.changed" {
            self.load_computer();
        }
        if event.kind == "lease.changed" || event.kind == "agent.changed" {
            self.load_leases(false);
        }
        if event.kind == "settings.changed" || event.kind == "agent.changed" {
            self.load_profiles();
        }
        // A finished turn used some allowance: the sidebar reads the limits again (helmd caches
        // them a minute, so a burst of replies costs one read).
        if matches!(event.kind.as_str(), "thread.reply" | "agent.reply") {
            self.refresh_limits(crate::allowance::FRESH);
        }
        // A finished turn spent something: the open Costs view reads the ledger again.
        if self.view == View::Costs && matches!(event.kind.as_str(), "thread.reply" | "agent.reply") {
            self.load_costs();
        }
        if event.kind == "dev.reload" {
            self.on_dev_reload(event);
        }
        if event.kind == "artifact.preview" {
            self.on_artifact_preview(event);
        }
        if event.kind == "artifact.comment" {
            self.on_artifact_comment(event);
        }
        if event.kind == "review.changed" {
            self.on_review_changed(event.thread_id.as_deref(), event.change.as_deref());
        }
        if event.kind == "artifact.decision" || event.kind == "artifact.plan" {
            self.on_artifact_decision(event);
        }
        if matches!(event.kind.as_str(), "artifact.published" | "output.added")
            && let Some(agent) = &event.agent_id
        {
            let agent = agent.clone();
            self.on_artifact_event(&event.kind, &agent, event.artifact.as_ref());
        }
        // A new summary, or a turn that may have started one: the open agent's section reloads.
        if let (View::Agent(id), Some(agent)) = (&self.view, &event.agent_id)
            && id == agent
            && matches!(event.kind.as_str(), "work.changed" | "agent.reply")
        {
            let id = id.clone();
            self.load_recent(&id);
        }
        // A task changed (a delivery, an acceptance): counts and cards follow `status`.
        if event.kind == "task.changed" {
            self.refresh_status();
        }
        // A task or one of its threads changed: the open agent's Tasks section reads them again.
        if let (View::Agent(id), Some(agent)) = (&self.view, &event.agent_id)
            && id == agent
            && matches!(event.kind.as_str(), "task.changed" | "thread.created" | "thread.state" | "thread.archived")
        {
            let id = id.clone();
            self.load_tasks(&id);
        }
        if let (View::Agent(id) | View::AgentSettings(id), Some(agent)) = (&self.view, &event.agent_id)
            && id == agent
        {
            let id = id.clone();
            self.load_agent(&id);
        }
        // A new progress line: the open thread's header shows it (no reload).
        if event.kind == "thread.progress"
            && let (Some(open), Some(thread), Some(progress)) = (&mut self.thread, &event.thread_id, &event.progress)
            && &open.id == thread
            && let Some(read) = &mut open.read
        {
            read.thread.progress = Some(progress.clone());
        }
        if let (Some(open), Some(thread)) = (&self.thread, &event.thread_id)
            && &open.id == thread
            && matches!(event.kind.as_str(), "thread.state" | "thread.background" | "thread.reply" | "agent.reply")
        {
            let id = open.id.clone();
            self.load_thread(&id);
        }
    }

    pub(crate) fn on_dispatch_event(&mut self, event: DispatchEvent, tx: &mut Tx) {
        match event {
            DispatchEvent::State { state } => {
                if state.session_file.is_some() && state.session_file != self.session_file && self.session_file.is_some() {
                    self.cursor = None; // a new session
                }
                if !state.busy {
                    self.tool = None;
                }
                self.dispatch = state;
            }
            DispatchEvent::Changed {} => self.read_dispatch(),
            DispatchEvent::Stream { text, thinking, done } => {
                if self.stream.is_none() {
                    // A new reply: its live thinking starts at its default (open until the answer).
                    self.dispatch_toggled.remove("stream-think");
                }
                let stream = self.stream.get_or_insert_with(Stream::default);
                stream.text = text;
                if let Some(t) = thinking {
                    stream.thinking = t;
                }
                stream.done = done;
                if done {
                    self.cue(crate::sound::Cue::Reply);
                    self.read_dispatch();
                }
                // Only at the bottom: a reader who scrolled up stays put and gets the pill.
                if self.feed.follows() {
                    tx.scroll_to_bottom(crate::feed::TRANSCRIPT);
                }
            }
            DispatchEvent::Tool { name, phase, .. } => {
                self.tool = if phase == "start" { Some(name) } else { None };
            }
            DispatchEvent::Notice { notice } => {
                if !self.dispatch.notices.iter().any(|n| n.id == notice.id) {
                    self.dispatch.notices.push(notice);
                    if self.feed.follows() {
                        tx.scroll_to_bottom(crate::feed::TRANSCRIPT);
                    }
                }
            }
            DispatchEvent::Status { key, text } => match text {
                Some(t) => {
                    self.dispatch.status_lines.insert(key, t);
                }
                None => {
                    self.dispatch.status_lines.remove(&key);
                }
            },
            DispatchEvent::Dialog { dialog } => {
                if !self.dispatch.dialogs.iter().any(|d| d.id == dialog.id) {
                    self.dialog_edit = TextEdit::new(dialog.prefill.clone().unwrap_or_default());
                    self.dialog_edit.focused = true;
                    if dialog.method == "select" {
                        // The card is in Orchestrator's feed: show it.
                        self.select(View::Dispatch);
                    }
                    // After the switch above: a card already on screen needs no banner.
                    let screen = self.screen();
                    self.notifier.dialog(&dialog, &screen);
                    self.dispatch.dialogs.push(dialog);
                }
            }
            DispatchEvent::DialogClosed { id } => self.dispatch.dialogs.retain(|d| d.id != id),
            DispatchEvent::Unknown => {}
        }
    }

    /// Live reload in helmd: show what failed (and the app rebuild starting) above the composer's
    /// transcript, as a host notice. The relaunch itself is `reload.rs`'s.
    fn on_dev_reload(&mut self, event: &HelmEvent) {
        let level = match event.phase.as_deref() {
            Some("app_failed") | Some("deps_failed") => "warning",
            Some("app_building") | Some("app_installed") => "info",
            _ => return,
        };
        let mut text = event.text.clone().unwrap_or_default();
        if let Some(error) = event.error.as_deref().filter(|e| !e.is_empty() && level == "warning") {
            let tail: String = error.chars().rev().take(600).collect::<Vec<_>>().into_iter().rev().collect();
            text = format!("{text}\n{tail}");
        }
        let id = format!("dev-reload-{}", event.seq);
        if !self.dispatch.notices.iter().any(|n| n.id == id) {
            self.dispatch.notices.push(DispatchNotice { id, level: level.into(), text, time: event.time.clone(), actions: Vec::new() });
        }
    }

    /// Auto-update: one quiet note after a pull, a warning when it failed (helmd sends each failure
    /// at most once a day). Live reload's notices follow for the rebuild.
    fn on_dev_update(&mut self, event: &HelmEvent) {
        let level = if event.phase.as_deref() == Some("failed") { "warning" } else { "info" };
        let id = format!("dev-update-{}", event.seq);
        if !self.dispatch.notices.iter().any(|n| n.id == id) {
            let text = event.text.clone().unwrap_or_default();
            self.dispatch.notices.push(DispatchNotice { id, level: level.into(), text, time: event.time.clone(), actions: Vec::new() });
        }
        if self.view == View::Settings {
            self.load_update_status();
        }
    }

    /// A Claude weekly allowance ran out or extra usage started rising: one inline note (helmd sends
    /// each once), and an open Costs view reads again.
    pub(crate) fn on_usage_notice(&mut self, event: &HelmEvent) {
        let id = format!("usage-{}", event.seq);
        if !self.dispatch.notices.iter().any(|n| n.id == id) {
            let text = event.text.clone().unwrap_or_default();
            self.dispatch.notices.push(DispatchNotice { id, level: "warning".into(), text, time: event.time.clone(), actions: Vec::new() });
        }
        if self.view == View::Costs {
            self.load_costs();
        }
    }

    /// Machine-to-machine transfer (`helm send`): an offer to this machine is a notice with Accept and
    /// Dismiss, which run `helm accept` / `helm dismiss` like any notice action; every other change
    /// (fetched, landed, failed, the receiver's answer to an offer sent from here) is a plain note.
    pub(crate) fn on_transfer(&mut self, event: &HelmEvent) {
        let text = event.text.clone().unwrap_or_default();
        let offer = event.offer.as_ref();
        let field = |k: &str| offer.and_then(|o| o.get(k)).and_then(|v| v.as_str()).unwrap_or_default().to_string();
        let (id, status) = (field("id"), field("status"));
        if id.is_empty() || text.is_empty() {
            return;
        }
        let incoming = event.direction.as_deref() == Some("in");
        let level = if status == "failed" { "warning" } else { "info" };
        let actions = if incoming && status == "offered" {
            let action = |label: &str, cmd: &str| DispatchNoticeAction {
                kind: "transfer".into(),
                label: label.into(),
                command: format!("helm {cmd} {id}"),
                target: format!("{cmd}-{id}"),
            };
            vec![action("Accept", "accept"), action("Dismiss", "dismiss")]
        } else {
            Vec::new()
        };
        let nid = format!("transfer-{id}-{status}-{}", event.direction.as_deref().unwrap_or(""));
        if !self.dispatch.notices.iter().any(|n| n.id == nid) {
            self.dispatch.notices.push(DispatchNotice { id: nid, level: level.into(), text, time: event.time.clone(), actions });
        }
    }

    // ------------------------------------------------------------------ reads

    pub fn refresh_status(&mut self) {
        if self.status_loading {
            self.status_again = true;
            return;
        }
        self.status_loading = true;
        self.call("status", json!({}), |s, _, reply| {
            s.status_loading = false;
            if let Ok(v) = reply {
                let status: StatusResult = parse(v);
                let open =
                    crate::needs::entries(&status.agents).iter().filter(|n| !n.answered()).map(|n| format!("{}/{}", n.agent_id, n.item.id)).collect();
                if s.sounds.new_needs(open) {
                    s.cue(crate::sound::Cue::NeedArrived);
                }
                // Delivered tasks show as cards in the feed: read the lists of agents that have some.
                let delivered: Vec<String> =
                    status.agents.iter().filter(|a| a.task_counts.get("delivered").copied().unwrap_or(0) > 0).map(|a| a.agent_id.clone()).collect();
                s.status = Some(status);
                s.validate_restored();
                for id in delivered {
                    let shown = s.tasks.by_agent.get(&id).map_or(0, |l| l.iter().filter(|t| t.phase == "delivered").count());
                    if shown as u32
                        != s.status
                            .as_ref()
                            .and_then(|st| st.agents.iter().find(|a| a.agent_id == id))
                            .map_or(0, |a| a.task_counts.get("delivered").copied().unwrap_or(0))
                    {
                        s.load_tasks(&id);
                        s.load_artifacts(&id);
                    }
                }
                s.reorder_agents(false);
                s.notify_status();
                s.visitors_status();
                s.reattach_runs();
            }
            if std::mem::take(&mut s.status_again) {
                s.refresh_status();
            }
        });
    }

    /// How needs-you items ended. A helmd from before `needsYou.history` answers with an error:
    /// then only items still open or in a digest's done list have a known state.
    pub fn load_needs_history(&mut self) {
        self.call("needsYou.history", json!({}), |s, _, reply| {
            let mut history = crate::needs::History::new();
            if let Ok(v) = reply {
                crate::needs::remember(&mut history, parse::<crate::protocol::NeedsYouHistoryResult>(v).records);
            }
            s.needs_history = Some(history);
        });
    }

    /// What the transcript's needs-you cards look their items up in, once `status` and the
    /// history are loaded.
    pub fn needs_live(&self) -> Option<(&[crate::protocol::AgentDigest], &crate::needs::History)> {
        Some((self.status.as_ref()?.agents.as_slice(), self.needs_history.as_ref()?))
    }

    /// Reload the agents for the `@` popup (purposes, aliases, archived ones); headlines and
    /// needs-you counts come from the fresher `status`.
    pub fn refresh_roster(&mut self) {
        if self.roster_loading {
            self.roster_again = true;
            return;
        }
        self.roster_loading = true;
        self.call("agent.list", json!({ "includeArchived": true }), |s, _, reply| {
            s.roster_loading = false;
            if let Ok(v) = reply {
                s.roster = parse::<AgentListResult>(v).agents;
            }
            if std::mem::take(&mut s.roster_again) {
                s.refresh_roster();
            }
        });
    }

    /// helmd cannot reach the network (its last check failed).
    pub fn offline(&self) -> Option<&crate::protocol::NetworkStatus> {
        self.status.as_ref()?.daemon.network.as_ref().filter(|n| n.offline())
    }

    pub fn read_dispatch(&mut self) {
        if self.reading {
            self.read_again = true;
            return;
        }
        self.reading = true;
        let params = match &self.cursor {
            Some(c) => json!({ "sinceEntryId": c }),
            None => json!({ "limit": 300 }),
        };
        let had_cursor = self.cursor.is_some();
        self.call("dispatch.read", params, move |s, tx, reply| {
            s.reading = false;
            if let Ok(v) = reply {
                let read: DispatchReadResult = parse(v);
                let grew = s.apply_read(read, had_cursor);
                if grew && s.feed.follows() {
                    tx.scroll_to_bottom(crate::feed::TRANSCRIPT);
                }
            }
            if std::mem::take(&mut s.read_again) {
                s.read_dispatch();
            }
        });
    }

    /// Returns whether the read brought anything new (a reset counts).
    pub fn apply_read(&mut self, read: DispatchReadResult, had_cursor: bool) -> bool {
        let before = self.items.len();
        let mut grew = false;
        let other_session = read.session_file.is_some() && self.session_file.is_some() && read.session_file != self.session_file;
        if !had_cursor || read.reset || other_session {
            grew = true;
            self.items = read.items;
        } else {
            // Orchestrator's answer to the user's message notifies (`notify.rs`).
            let fresh: Vec<&DispatchItem> = read.items.iter().filter(|n| !self.items.iter().any(|i| i.entry_id == n.entry_id)).collect();
            let entries: Vec<crate::notify::Entry> = fresh
                .iter()
                .filter_map(|i| match i.role.as_str() {
                    "user" if i.custom_type.is_none() => Some(crate::notify::Entry::User),
                    "assistant" if !i.text.trim().is_empty() && i.tool_calls.as_ref().is_none_or(|t| t.is_empty()) && i.error_message.is_none() => {
                        Some(crate::notify::Entry::Reply { id: &i.entry_id, text: &i.text })
                    }
                    _ => None,
                })
                .collect();
            let screen = self.screen();
            self.notifier.transcript(&entries, &screen);
            for item in read.items {
                if !self.items.iter().any(|i| i.entry_id == item.entry_id) {
                    // Another network failure right after one: one note (helmd collapses within a read).
                    if item.network_failure() && self.items.last().is_some_and(|l| l.network_failure()) {
                        self.items.pop();
                    }
                    self.items.push(item);
                    grew = true;
                }
            }
        }
        if read.session_file.is_some() {
            self.session_file = read.session_file;
        }
        if read.last_entry_id.is_some() {
            self.cursor = read.last_entry_id;
        }
        if self.stream.as_ref().is_some_and(|st| st.done) {
            self.stream = None;
        }
        grew || self.items.len() != before
    }

    pub fn load_agent(&mut self, id: &str) {
        let id = id.to_string();
        self.call("agent.get", json!({ "agentId": id }), move |s, _, reply| {
            if let Ok(v) = reply {
                let got: AgentGetResult = parse(v);
                if s.view == View::AgentSettings(id.clone()) {
                    s.agent_settings.fill(&got.agent, false);
                }
                s.agents.insert(id, got);
            }
        });
    }

    /// `thread.read` failed for the open thread: show why, or (opened from the restore file, so
    /// maybe gone) close it and stay on its agent.
    pub fn on_thread_read_error(&mut self, message: &str) {
        let Some(open) = self.thread.as_mut() else { return };
        if open.restored {
            self.thread = None;
            if self.artifacts.panel.is_none() && self.review.is_none() {
                self.inspector.set_open(false);
            }
        } else {
            open.error = Some(message.to_string());
        }
    }

    pub fn load_thread(&mut self, id: &str) {
        let id = id.to_string();
        let limit = self.thread.as_ref().filter(|t| t.id == id).map_or(THREAD_PAGE, |t| t.limit.max(THREAD_PAGE));
        let params = json!({ "threadId": id, "transcript": true, "limit": limit, "maxItemChars": crate::thread::ITEM_CHARS });
        self.call("thread.read", params, move |s, tx, reply| {
            let Some(open) = s.thread.as_mut().filter(|t| t.id == id) else { return };
            match reply {
                Ok(v) => {
                    let first = open.read.is_none();
                    // Still placing "Open conversation"'s entry: this read is a first view too.
                    let placing = open.seek.is_some();
                    open.read = Some(parse(v));
                    open.error = None;
                    open.restored = false;
                    let len = open.read.as_ref().and_then(|r| r.transcript.as_ref()).map_or(0, |t| t.items.len());
                    let mut again = false;
                    if let Some(entry) = open.seek.clone() {
                        let tr = open.read.as_ref().and_then(|r| r.transcript.as_ref());
                        match tr.and_then(|t| crate::thread::anchor_key(&t.items, &entry)) {
                            Some(key) => {
                                open.scrolled_up.set(true);
                                tx.scroll_center_in("thread-transcript", key.clone());
                                open.anchor = Some(key);
                            }
                            // Not on this page: ask for older ones, up to a bound.
                            None if tr.is_some_and(|t| t.truncated) && open.limit < SEEK_LIMIT => {
                                open.limit = (open.limit.max(THREAD_PAGE) * 2).min(SEEK_LIMIT);
                                again = true;
                            }
                            None => {}
                        }
                        if !again {
                            open.seek = None;
                            open.seen = len;
                        }
                    }
                    // Rune keeps a viewport that is at its bottom there as items arrive; a reader
                    // who scrolled up stays put and gets the "New activity" pill.
                    if (first || placing) && !again && open.anchor.is_none() {
                        tx.scroll_to_bottom("thread-transcript");
                    }
                    if !open.scrolled_up.get() {
                        open.seen = len;
                    }
                    // The inspector lists the thread's output files; its messages' cards want the
                    // agent's artifacts.
                    let agent = open.read.as_ref().map(|r| r.thread.agent_id.clone()).filter(|c| !c.is_empty());
                    if first && let Some(c) = agent {
                        s.load_outputs(&c);
                        s.load_artifacts(&c);
                    }
                    if again {
                        s.load_thread(&id);
                    }
                }
                Err(e) => s.on_thread_read_error(&e.message),
            }
        });
    }

    // ------------------------------------------------------------------ actions

    pub fn select(&mut self, view: View) {
        self.acted();
        // The draft carries over between the agent's settings and its gallery.
        if let View::Characters(id) = &view
            && self.characters.agent != *id
        {
            self.characters.fill(id, self.status.as_ref());
        }
        if let View::AgentSettings(id) = &view {
            let id = id.clone();
            if let Some(d) = self.agents.get(&id) {
                let c = d.agent.clone();
                self.agent_settings.fill(&c, true);
            }
            self.load_agent(&id);
            self.load_models(&id);
            self.load_agent_mcp(&id);
            if self.profiles.list.is_none() {
                self.load_profiles();
            }
        }
        if let View::Agent(id) = &view {
            let id = id.clone();
            self.load_agent(&id);
            self.load_recent(&id);
            self.load_tasks(&id);
            self.load_outputs(&id);
            self.load_artifacts(&id);
            if self.profiles.list.is_none() {
                self.load_profiles();
            }
        }
        // Going where you are already brings the main pane back from under a detail pane.
        if self.view == view && crate::view::pane_in_place(self) {
            self.close_thread();
        }
        if self.view != view {
            self.purpose_edit = None;
            self.tasks.sheet = None;
            self.thread = None;
            self.artifacts.panel = None;
            self.review = None;
            self.inspector.set_open(false);
        }
        self.view = view;
    }

    /// Open or close one block of the thread transcript (a tool call, a card, thinking…).
    pub fn toggle_block(&mut self, key: &str) {
        if let Some(open) = self.thread.as_mut()
            && !open.toggled.remove(key)
        {
            open.toggled.insert(key.to_string());
        }
    }

    /// Open or close one block of the Orchestrator transcript (a reply's thinking).
    pub fn toggle_dispatch_block(&mut self, key: &str) {
        if !self.dispatch_toggled.remove(key) {
            self.dispatch_toggled.insert(key.to_string());
        }
    }

    /// "Load older messages": ask for another page of history.
    pub fn load_older(&mut self) {
        let Some(open) = self.thread.as_mut() else { return };
        open.limit = open.limit.max(THREAD_PAGE) + THREAD_PAGE;
        let id = open.id.clone();
        self.load_thread(&id);
    }

    /// The "↓ New activity" pill.
    pub fn jump_to_latest(&mut self, tx: &mut Tx) {
        if let Some(open) = self.thread.as_mut() {
            open.scrolled_up.set(false);
            open.seen = open.read.as_ref().and_then(|r| r.transcript.as_ref()).map_or(0, |t| t.items.len());
        }
        tx.scroll_to_bottom("thread-transcript");
    }

    pub fn open_thread(&mut self, id: &str) {
        self.open_thread_at(id, None);
    }

    /// Open a thread scrolled to one transcript entry (`entry`), its block marked; the newest
    /// messages when the entry is gone or too far back.
    pub fn open_thread_at(&mut self, id: &str, entry: Option<&str>) {
        self.acted();
        crate::crash::record(format!("open thread {id}"));
        let seek = entry.map(str::to_string);
        // Switching conversations while one is expanded keeps the expanded layout.
        let full = self.thread.as_ref().is_some_and(|o| o.full);
        self.thread = Some(OpenThread { id: id.to_string(), limit: THREAD_PAGE, seek, full, ..Default::default() });
        self.artifacts.panel = None;
        self.review = None;
        self.open_inspector();
        self.load_thread(id);
    }

    /// Esc: close the right panel, the review, else the artifact panel, else the open thread.
    /// False when none is open.
    pub fn close_right_panel(&mut self) -> bool {
        if self.review.is_some() {
            self.close_review();
        } else if self.artifacts.panel.is_some() {
            self.close_panel();
        } else if self.thread.is_some() || self.inspector.is_open() {
            self.close_thread();
        } else {
            return false;
        }
        true
    }

    pub fn close_thread(&mut self) {
        self.thread = None;
        self.artifacts.panel = None;
        self.review = None;
        self.inspector.set_open(false);
    }

    /// What the composer sends: as typed in Orchestrator; `/to <agent> …` in an agent's pane
    /// (slash commands go as typed everywhere).
    pub fn outgoing(&self, typed: &str) -> String {
        match &self.view {
            // Images alone and a typed `!steer` keep their own form.
            View::Agent(id) if !typed.starts_with('/') => {
                let mode = if typed.is_empty() || typed.starts_with('!') { "" } else { self.agent_mode(id).directive() };
                format!("/to {id} {mode}{typed}")
            }
            _ => typed.to_string(),
        }
    }

    /// The delivery picked in an agent's pane; the default once its run is over.
    fn agent_mode(&self, id: &str) -> crate::steer::Mode {
        if self.agent_runs(id) { self.steer.mode(&crate::steer::agent_target(id)) } else { Default::default() }
    }

    pub fn submit(&mut self, tx: &mut Tx) {
        let typed = self.draft.text.trim().to_string();
        if typed.is_empty() && self.attachments.is_empty() && self.file_refs.is_empty() {
            return;
        }
        self.acted();
        self.dialogs_picked.clear();
        if self.client.is_none() || !self.connected() {
            self.dispatch_error = Some("not connected to helmd".into());
            return;
        }
        // Images alone in an agent's pane still go to that agent. A reply goes to its card's agent
        // anyway, so it needs no `/to` (helmd puts its marker before the text).
        let target = self.reply_target.take();
        let mut text = if target.is_some() {
            typed.clone()
        } else if typed.is_empty() {
            self.outgoing("").trim_end().to_string()
        } else {
            self.outgoing(&typed)
        };
        let picked = match &self.view {
            View::Agent(id) => Some((crate::steer::agent_target(id), self.agent_mode(id))),
            _ => None,
        };
        if let Some((t, _)) = &picked {
            self.steer.sent(t);
        }
        let files = std::mem::take(&mut self.file_refs);
        text = with_file_refs(&text, &files);
        self.draft.clear();
        self.sending = true;
        self.dispatch_error = None;
        self.cue(crate::sound::Cue::Sent);
        let draft = typed.clone();
        let images = self.attachments.take();
        let mut params = json!({ "text": text });
        if !images.is_empty() {
            params["images"] = Value::from(crate::attach::params(&images));
        }
        if let Some(t) = &target {
            params["replyTo"] = t.params();
        }
        self.call("dispatch.send", params, move |s, _, reply| {
            s.sending = false;
            match reply {
                Ok(_) => s.read_dispatch(),
                Err(e) => {
                    if s.draft.text.is_empty() {
                        s.draft = TextEdit::new(draft);
                    }
                    s.attachments.restore(images);
                    if s.file_refs.is_empty() {
                        s.file_refs = files;
                    }
                    if s.reply_target.is_none() {
                        s.reply_target = target;
                    }
                    if let Some((t, mode)) = &picked {
                        s.steer.pick(t, *mode);
                    }
                    s.dispatch_error = Some(dispatch_error_text(&e));
                }
            }
        });
        // The user's own message: back to the bottom, following again.
        self.feed.jump_to_latest(tx);
    }

    // ------------------------------------------------------------------ images

    /// A paste into the composer: an image (a screenshot, an image copied in a browser) or image
    /// files copied in Finder become attachments. Returns whether it took the paste (text then
    /// is not inserted); a paste of text goes to the field as usual.
    pub fn paste(&mut self, content: &rune::ClipboardContent) -> bool {
        let files: Vec<std::path::PathBuf> = content
            .files()
            .iter()
            .filter(|p| p.extension().and_then(|e| e.to_str()).is_some_and(|e| crate::attach::EXTENSIONS.contains(&e.to_ascii_lowercase().as_str())))
            .cloned()
            .collect();
        if !files.is_empty() {
            self.attach_files(&files);
            return true;
        }
        if let Some(image) = content.image()
            && content.text().trim().is_empty()
        {
            let n = self.attachments.len() + 1;
            let name = if n == 1 { "pasted image.png".to_string() } else { format!("pasted image {n}.png") };
            let _ = self.attachments.add(&name, std::sync::Arc::from(image.png()), Some(image.size()), self.media.cache.as_ref());
            return true;
        }
        false
    }

    /// Files dropped on the composer (or pasted from Finder): images become attachments, any
    /// other file or folder a path pill.
    pub fn attach_files(&mut self, files: &[std::path::PathBuf]) {
        for f in files {
            let image = !f.is_dir()
                && f.extension().and_then(|e| e.to_str()).is_some_and(|e| crate::attach::EXTENSIONS.contains(&e.to_ascii_lowercase().as_str()));
            if !image && !crate::attach::needs_conversion(f) {
                self.add_file_ref(f);
                continue;
            }
            if crate::attach::needs_conversion(f) {
                self.attach_heic(f.clone());
                continue;
            }
            if self.attachments.add_file(f, self.media.cache.as_ref()).is_err() {
                break;
            }
        }
    }

    /// A HEIC/HEIF photo: converted to JPEG off the UI thread, then attached (or its error shown).
    fn attach_heic(&mut self, path: std::path::PathBuf) {
        let name = crate::attach::converted_name(&path);
        match self.client.as_ref() {
            Some(client) => {
                let client = client.clone();
                std::thread::spawn(move || {
                    let result = crate::attach::convert_heic(&path);
                    client.post(Box::new(move |s: &mut App, _: &mut Tx| s.heic_converted(&name, result)));
                });
            }
            None => self.heic_converted(&name, crate::attach::convert_heic(&path)),
        }
    }

    fn heic_converted(&mut self, name: &str, result: Result<(Vec<u8>, (u32, u32)), String>) {
        match result {
            Ok((bytes, size)) => {
                let _ = self.attachments.add(name, std::sync::Arc::from(bytes), Some(size), self.media.cache.as_ref());
            }
            Err(e) => self.attachments.fail(e),
        }
    }

    /// Add a path pill (absolute; once per path).
    pub fn add_file_ref(&mut self, path: &std::path::Path) {
        let abs = std::path::absolute(path).unwrap_or_else(|_| path.to_path_buf());
        if !self.file_refs.contains(&abs) {
            self.file_refs.push(abs);
        }
    }

    pub fn remove_file_ref(&mut self, index: usize) {
        if index < self.file_refs.len() {
            self.file_refs.remove(index);
        }
    }

    pub fn remove_attachment(&mut self, key: u64) {
        self.attachments.remove(key);
    }

    /// Open a transcript image larger.
    pub fn view_image(&mut self, r: &crate::protocol::ImageRef) {
        if let Some(pixels) = self.media.pixels(r) {
            let title = crate::attach::describe(r.name.as_deref(), r.size());
            let path = self.media.path(r).map(|p| p.to_string_lossy().into_owned());
            self.show_image(crate::attach::Viewing { title, pixels, size: r.size(), path });
        }
    }

    /// Open a composer image larger.
    pub fn view_attachment(&mut self, key: u64) {
        let Some(a) = self.attachments.items.iter().find(|a| a.key == key) else { return };
        let size = a.pixel_size();
        // The thumbnail until the whole image decodes, so the large view is never a blown-up thumbnail.
        let full = self.media.cache.as_ref().map(|c| crate::image_load::bytes(c, a.bytes.clone()));
        let pixels = full.as_ref().map_or_else(|| a.thumb.clone(), |i| i.pixels().clone());
        let title = crate::attach::describe(Some(&a.name), size);
        self.show_image(crate::attach::Viewing { title, pixels, size, path: None });
        self.lightbox.decoding = full;
    }

    // ------------------------------------------------------------------ @ mentions

    /// The agents the `@` popup lists: the roster, with headlines and needs-you counts from
    /// `status`; only `status`'s agents (no purposes) until the roster has loaded.
    pub fn mention_agents(&self) -> Vec<MentionAgent> {
        let digests = self.status.as_ref().map(|st| st.agents.as_slice()).unwrap_or_default();
        if self.roster.is_empty() {
            return digests
                .iter()
                .map(|d| MentionAgent {
                    id: d.agent_id.clone(),
                    name: d.name.clone(),
                    alias: d.alias.clone(),
                    former_aliases: Vec::new(),
                    about: d.digest.headline.clone(),
                    needs_you: d.digest.needs_you.iter().filter(|i| crate::needs::waits(i)).count(),
                    archived: d.state == "archived",
                })
                .collect();
        }
        self.roster
            .iter()
            .map(|info| {
                let c = &info.agent;
                let digest = digests.iter().find(|d| d.agent_id == c.id).map(|d| &d.digest).unwrap_or(&info.digest);
                let about = if digest.headline.is_empty() { c.purpose.clone() } else { digest.headline.clone() };
                MentionAgent {
                    id: c.id.clone(),
                    name: c.name.clone(),
                    alias: c.alias.clone(),
                    former_aliases: c.former_aliases.clone(),
                    about,
                    needs_you: digest.needs_you.iter().filter(|i| crate::needs::waits(i)).count(),
                    archived: c.state == "archived",
                }
            })
            .collect()
    }

    /// The open `@` popup: the query and its rows. Only in Orchestrator (an agent's pane already
    /// addresses its agent), with a caret and no selection, unless dismissed for this text.
    pub fn mention(&self) -> Option<(String, Vec<MentionRow>)> {
        if self.view != View::Dispatch || self.draft.anchor != self.draft.focus {
            return None;
        }
        if self.mention_closed.as_deref() == Some(self.draft.text.as_str()) {
            return None;
        }
        let query = mention::query(&self.draft.text, self.draft.focus)?;
        let rows = mention::rows(query, &self.mention_agents());
        (!rows.is_empty()).then(|| (query.to_string(), rows))
    }

    /// The highlighted row for the open popup (the first one for a new query).
    pub fn mention_highlight(&self, query: &str, len: usize) -> usize {
        if query == self.mention_for { self.mention_active.min(len.saturating_sub(1)) } else { 0 }
    }

    /// Keys for the open popup: ↑/↓ move, Tab or Enter insert, Esc closes. False when it is closed.
    pub fn mention_key(&mut self, ev: &rune::KeyEvent) -> bool {
        let Some((query, rows)) = self.mention() else { return false };
        let active = self.mention_highlight(&query, rows.len());
        let plain = !(ev.mods.shift || ev.mods.cmd || ev.mods.alt || ev.mods.ctrl);
        match ev.key {
            rune::Key::Down | rune::Key::Up => {
                let n = rows.len();
                self.mention_active = if ev.key == rune::Key::Down { (active + 1) % n } else { (active + n - 1) % n };
                self.mention_for = query;
                true
            }
            rune::Key::Tab | rune::Key::Enter if plain => {
                self.choose_mention(active);
                true
            }
            rune::Key::Escape => {
                self.mention_closed = Some(self.draft.text.clone());
                true
            }
            _ => false,
        }
    }

    /// The pointer moved over row `index` of the open popup.
    pub fn hover_mention(&mut self, index: usize) {
        if let Some((query, _)) = self.mention() {
            self.mention_active = index;
            self.mention_for = query;
        }
    }

    /// Insert row `index` of the open popup as `@handle `.
    pub fn choose_mention(&mut self, index: usize) {
        let Some((query, rows)) = self.mention() else { return };
        let Some(row) = rows.get(index) else { return };
        if let mention::RowKind::CreateNew { name } = &row.kind {
            self.mention_closed = Some(self.draft.text.clone());
            self.create_agent_named(name.clone());
            return;
        }
        let (range, insert) = mention::completion(&self.draft.text, self.draft.focus, &query, &row.handle);
        self.draft.set_selection(range.start, range.end);
        self.draft.insert(&insert);
        self.mention_active = 0;
        self.mention_for.clear();
    }

    /// "Create agent “name”" on an ambiguous address: `agent.create` as auto-create builds it
    /// (`autoAgentParams`), with the composed message (the draft without its leading `@name`) and
    /// its images as the first message. A bare `@name` creates the agent and opens it.
    pub fn create_agent_named(&mut self, name: String) {
        if self.sending || self.client.is_none() || !self.connected() {
            return;
        }
        self.acted();
        let message = mention::message_for_new(&self.draft.text, &name);
        let draft = self.draft.text.clone();
        let images = self.attachments.take();
        let mut params = json!({ "name": name, "purpose": mention::new_purpose(&name, &message) });
        if !message.is_empty() || !images.is_empty() {
            params["firstMessage"] = Value::from(if !message.is_empty() {
                message.clone()
            } else if images.len() == 1 {
                "(an image)".to_string()
            } else {
                format!("({} images)", images.len())
            });
            if !images.is_empty() {
                params["images"] = Value::from(crate::attach::params(&images));
            }
        }
        let bare = message.is_empty() && images.is_empty();
        self.draft.clear();
        self.sending = true;
        self.dispatch_error = None;
        self.call("agent.create", params, move |s, _, reply| {
            s.sending = false;
            match reply {
                Ok(v) => {
                    s.refresh_roster();
                    s.read_dispatch();
                    if bare && let Some(id) = v["agent"]["id"].as_str() {
                        s.select(View::Agent(id.to_string()));
                    }
                }
                Err(e) => {
                    if s.draft.text.is_empty() {
                        s.draft = TextEdit::new(draft);
                    }
                    s.attachments.restore(images);
                    s.dispatch_error = Some(format!("could not create agent: {}", e.message));
                }
            }
        });
    }

    // ------------------------------------------------------------------ file paths

    /// The open path popup (`paths.rs`): the typed path and the matching entries. In every
    /// composer, with a caret and no selection, unless dismissed for this text.
    pub fn path_completion(&self) -> Option<(String, Vec<crate::paths::Entry>)> {
        if self.draft.anchor != self.draft.focus || self.mention_closed.as_deref() == Some(self.draft.text.as_str()) {
            return None;
        }
        let tok = crate::paths::token(&self.draft.text, self.draft.focus)?;
        let (dir, leaf) = tok.split();
        let home = std::env::var_os("HOME").map(std::path::PathBuf::from);
        let base = match &self.view {
            View::Agent(id) | View::AgentSettings(id) => self.project_dir_of(id).map(|d| crate::paths::resolve(&d, home.as_deref(), None)),
            _ => None,
        }
        .flatten()
        .or_else(|| home.clone());
        let path = crate::paths::resolve(dir, home.as_deref(), base.as_deref())?;
        let rows = crate::paths::filter(&crate::paths::list(&path)?, leaf);
        (!rows.is_empty()).then(|| (tok.text.to_string(), rows))
    }

    /// Keys for the path popup, like `mention_key`.
    pub fn path_key(&mut self, ev: &rune::KeyEvent) -> bool {
        let Some((query, rows)) = self.path_completion() else { return false };
        let active = self.mention_highlight(&query, rows.len());
        let plain = !(ev.mods.shift || ev.mods.cmd || ev.mods.alt || ev.mods.ctrl);
        match ev.key {
            rune::Key::Down | rune::Key::Up => {
                let n = rows.len();
                self.mention_active = if ev.key == rune::Key::Down { (active + 1) % n } else { (active + n - 1) % n };
                self.mention_for = query;
                true
            }
            rune::Key::Tab | rune::Key::Enter if plain => {
                self.choose_path(active);
                true
            }
            rune::Key::Escape => {
                self.mention_closed = Some(self.draft.text.clone());
                true
            }
            _ => false,
        }
    }

    pub fn hover_path(&mut self, index: usize) {
        if let Some((query, _)) = self.path_completion() {
            self.mention_active = index;
            self.mention_for = query;
        }
    }

    /// Insert entry `index`: a directory as `name/` (the popup moves into it), a file as its name
    /// (the popup closes).
    pub fn choose_path(&mut self, index: usize) {
        let Some((_, rows)) = self.path_completion() else { return };
        let Some(entry) = rows.get(index) else { return };
        let Some(tok) = crate::paths::token(&self.draft.text, self.draft.focus) else { return };
        let (range, insert) = crate::paths::completion(&tok, entry);
        self.draft.set_selection(range.start, range.end);
        self.draft.insert(&insert);
        self.mention_active = 0;
        self.mention_for.clear();
        if !entry.dir {
            self.mention_closed = Some(self.draft.text.clone());
        }
    }

    /// What a complete leading `@name` does when sent (the hint under the Orchestrator composer).
    pub fn mention_address(&self) -> Option<mention::Address> {
        if self.view != View::Dispatch {
            return None;
        }
        mention::address(&self.draft.text, &self.mention_agents())
    }

    pub fn abort(&mut self) {
        self.call("dispatch.abort", json!({}), |_, _, _| {});
    }

    pub fn retry_dispatch(&mut self) {
        self.dispatch_error = None;
        self.call("dispatch.open", json!({}), |s, _, reply| match reply {
            Ok(v) => {
                if let Some(state) = v.get("state") {
                    s.dispatch = parse(state.clone());
                }
                s.read_dispatch();
            }
            Err(e) => s.dispatch_error = Some(dispatch_error_text(&e)),
        });
    }

    pub fn answer(&mut self, dialog: &DispatchDialog, answer: Value) {
        let id = dialog.id.clone();
        if let (Some(chosen), "select") = (answer.get("value").and_then(Value::as_str), dialog.method.as_str()) {
            self.dialogs_picked.push((dialog.clone(), chosen.to_string()));
        }
        self.dispatch.dialogs.retain(|d| d.id != id);
        self.call("dispatch.respond", json!({ "dialogId": id, "answer": answer }), |_, _, _| {});
    }

    // ------------------------------------------------------------------ needs you

    /// The agents of the last `status` (needs-you lists come from there).
    pub fn agent_digests(&self) -> &[crate::protocol::AgentDigest] {
        self.status.as_ref().map(|st| st.agents.as_slice()).unwrap_or_default()
    }

    /// A needs-you item by agent and id, if it is still open.
    pub fn need_item(&self, agent_id: &str, item_id: &str) -> Option<&crate::protocol::DigestItem> {
        self.agent_digests().iter().find(|c| c.agent_id == agent_id)?.digest.needs_you.iter().find(|i| i.id == item_id)
    }

    /// Open the answer panel on one item (the user clicked it).
    pub fn open_need(&mut self, agent_id: &str, item_id: &str) {
        self.need = Some(crate::needs::Panel::new(agent_id, item_id));
        self.visitors.lineup.opened(&crate::visitor::lineup::key(agent_id, item_id));
        self.acted();
    }

    /// Expand or collapse one needs-you item in Orchestrator's strip.
    pub fn toggle_need_expanded(&mut self, agent_id: &str, item_id: &str) {
        let key = format!("{agent_id}/{item_id}");
        if !self.needs_expanded.remove(&key) {
            self.needs_expanded.insert(key);
        }
    }

    /// Park (`needsYou.park`) or unpark an open item: set aside without answering, no message to
    /// the agent. The item moves from the tray to "Parked" when the `status` that follows arrives.
    pub fn park_need(&mut self, agent_id: &str, item_id: &str, park: bool) {
        if !self.connected() {
            self.set_notice(crate::notice::Notice::error("Not connected to helmd."));
            return;
        }
        let method = if park { "needsYou.park" } else { "needsYou.unpark" };
        self.call(method, json!({ "agentId": agent_id, "itemId": item_id }), move |s, _, reply| match reply {
            Ok(_) => s.refresh_status(),
            Err(e) => s.set_notice(crate::notice::Notice::error(dispatch_error_text(&e))),
        });
    }

    pub fn need_expanded(&self, agent_id: &str, item_id: &str) -> bool {
        self.needs_expanded.contains(&format!("{agent_id}/{item_id}"))
    }

    pub fn close_need(&mut self) {
        // A finished inline run stays in the needs-you strip until dismissed there.
        self.need = None;
    }

    /// Send the panel's answer (`needsYou.answer`). The panel closes when helmd took it; the item
    /// then shows as answered (from the `digest.changed` that follows) until the agent resolves it.
    pub fn send_need(&mut self) {
        let Some(panel) = self.need.as_ref() else { return };
        let Some(item) = self.need_item(&panel.agent_id, &panel.item_id) else {
            self.need = None;
            self.set_notice(crate::notice::Notice::error("That item was resolved by its agent."));
            return;
        };
        let Some(params) = panel.params(item) else { return };
        let link = crate::needs::link_to_open(item, panel.option.as_deref()).map(str::to_string);
        if !self.connected() {
            if let Some(p) = self.need.as_mut() {
                p.error = Some("not connected to helmd".into());
            }
            return;
        }
        let name =
            self.agent_digests().iter().find(|c| c.agent_id == panel.agent_id).map(|c| c.name.clone()).unwrap_or_else(|| panel.agent_id.clone());
        let (agent_id, item_id) = (panel.agent_id.clone(), panel.item_id.clone());
        if let Some(p) = self.need.as_mut() {
            p.sending = true;
            p.error = None;
        }
        // An `openLink` option ("Open approval") opens the item's link first, then answers.
        if let Some(url) = link {
            crate::links::open(&url);
        }
        self.cue(crate::sound::Cue::Answered);
        self.call("needsYou.answer", params, move |s, _, reply| {
            let same = s.need.as_ref().is_some_and(|p| p.agent_id == agent_id && p.item_id == item_id);
            match reply {
                Ok(v) => {
                    let kept = v.pointer("/send/delivery").and_then(Value::as_str) == Some("waiting");
                    // Short: the item itself now shows as answered.
                    s.set_notice(crate::notice::Notice::success(format!("Sent to {name}{}.", if kept { " (kept for its next run)" } else { "" })));
                    if same {
                        s.need = None;
                    }
                    s.refresh_status();
                    s.read_dispatch();
                }
                Err(e) => {
                    if let Some(p) = s.need.as_mut().filter(|_| same) {
                        p.sending = false;
                        p.error = Some(dispatch_error_text(&e));
                    }
                }
            }
        });
    }

    /// "Go to": the agent's pane, with the linked thread (or the agent's own) in the inspector.
    pub fn go_to_need(&mut self, agent_id: &str, thread_id: Option<&str>) {
        self.need = None;
        self.select(View::Agent(agent_id.to_string()));
        let thread = thread_id.map(str::to_string).unwrap_or_else(|| crate::feed::own_thread_id(agent_id));
        self.open_thread(&thread);
    }

    /// "Open conversation" on a needs-you item: its agent's pane with the thread that asked open
    /// in the inspector, scrolled to the turn that asked.
    pub fn open_need_source(&mut self, agent_id: &str, source: &crate::protocol::NeedsYouSource) {
        self.need = None;
        self.select(View::Agent(agent_id.to_string()));
        self.open_thread_at(&source.thread_id, source.entry_id.as_deref());
    }

    /// A click on an agent's digest item (see [`DigestTarget::of`]).
    pub fn open_digest_item(&mut self, target: &DigestTarget) {
        match target {
            DigestTarget::Thread(id) => self.open_thread(id),
            DigestTarget::Artifact(t) => self.open_artifact(t.clone()),
            DigestTarget::Review(t) => self.open_review(t, None),
            DigestTarget::Link(url) => {
                if !cfg!(test) {
                    let _ = std::process::Command::new("/usr/bin/open").arg(url).spawn();
                }
            }
        }
    }

    /// An agent's project directory, from its loaded record or the roster.
    pub fn project_dir_of(&self, agent_id: &str) -> Option<String> {
        self.agents
            .get(agent_id)
            .map(|d| &d.agent)
            .or_else(|| self.roster.iter().map(|c| &c.agent).find(|c| c.id == agent_id))
            .and_then(|c| c.project_dir.clone())
    }

    /// A Run click on a shell block (`run.rs`): open it in the terminal, where it waits for Return.
    pub fn run_command(&mut self, cmd: &crate::run::Command, project_dir: Option<&str>, from: &str) {
        if cfg!(test) {
            return;
        }
        match crate::run::open_in_terminal(cmd, project_dir, from) {
            Ok(()) => self.dispatch_error = None,
            Err(e) => self.dispatch_error = Some(e),
        }
    }

    /// A thread's name, from the agent's loaded thread list (the id until it is loaded).
    pub fn thread_name(&self, agent_id: &str, thread_id: &str) -> String {
        self.agents
            .get(agent_id)
            .and_then(|d| std::iter::once(&d.thread).chain(d.work_threads.iter()).find(|t| t.id == thread_id))
            .map_or_else(|| thread_id.to_string(), |t| t.name.clone())
    }

    pub fn stop_thread(&mut self, id: &str) {
        self.call("thread.stop", json!({ "threadId": id }), |s, _, _| s.refresh_status());
    }

    /// Send a quiet thread a status check now (`thread.statusCheck`): the quiet-work line's Nudge.
    pub fn nudge_thread(&mut self, id: &str) {
        self.call("thread.statusCheck", json!({ "threadId": id }), |s, _, _| s.refresh_status());
    }

    /// How long without activity counts as quiet: helmd's `limits.quietAfterMinutes`, else
    /// [`crate::view::sidebar::QUIET_AFTER_SECS`] (2 h).
    pub fn quiet_after_secs(&self) -> i64 {
        match self.status.as_ref().and_then(|st| st.quiet_after_minutes) {
            Some(m) if m > 0.0 => (m * 60.0) as i64,
            _ => crate::view::sidebar::QUIET_AFTER_SECS,
        }
    }

    /// Pause a thread (`thread.pause`): a running one finishes its step and stops before the next.
    pub fn pause_thread(&mut self, id: &str) {
        let tid = id.to_string();
        self.call("thread.pause", json!({ "threadId": id }), move |s, _, _| {
            s.refresh_status();
            s.load_thread(&tid);
        });
    }

    /// Resume a user-paused thread (`thread.resume`): it continues where it stopped.
    pub fn resume_thread(&mut self, id: &str) {
        let tid = id.to_string();
        self.call("thread.resume", json!({ "threadId": id }), move |s, _, _| {
            s.refresh_status();
            s.load_thread(&tid);
        });
    }

    // ------------------------------------------------------------------ derived

    /// Transcript items and host notices in time order (ISO timestamps sort as text).
    pub fn timeline(&self) -> Vec<Entry<'_>> {
        let mut out: Vec<Entry<'_>> = self.items.iter().map(Entry::Item).collect();
        let first = self.items.first().map(|i| i.timestamp.as_str()).unwrap_or("");
        for notice in &self.dispatch.notices {
            if notice.time.as_str() >= first {
                out.push(Entry::Notice(notice));
            }
        }
        out.sort_by(|a, b| a.time().cmp(b.time()));
        out
    }
}

pub enum Entry<'a> {
    Item(&'a DispatchItem),
    Notice(&'a DispatchNotice),
}

impl Entry<'_> {
    pub fn time(&self) -> &str {
        match self {
            Entry::Item(i) => &i.timestamp,
            Entry::Notice(n) => &n.time,
        }
    }
}

/// The message text with one `[file] <absolute path>` line per dropped file: the agent reads the
/// path and opens the file itself (nothing is uploaded).
pub fn with_file_refs(text: &str, files: &[std::path::PathBuf]) -> String {
    let mut out = text.to_string();
    for f in files {
        if !out.is_empty() {
            out.push('\n');
        }
        out.push_str(FILE_REF_PREFIX);
        out.push_str(&f.to_string_lossy());
    }
    out
}

/// What starts a dropped file's line in a sent message.
pub const FILE_REF_PREFIX: &str = "[file] ";

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn close_right_panel_closes_the_inspector_and_leaves_the_sidebar() {
        let mut s = App::default();
        let sidebar = s.sidebar.is_open();
        assert!(!s.close_right_panel(), "nothing on the right: Esc is not taken");
        assert_eq!(s.sidebar.is_open(), sidebar);
        s.open_thread("t-1");
        assert!(s.inspector.is_open());
        assert!(s.close_right_panel());
        assert!(!s.inspector.is_open() && s.thread.is_none());
        assert_eq!(s.sidebar.is_open(), sidebar, "closing the right panel leaves the sidebar alone");
        assert!(!s.close_right_panel());
    }

    fn item(id: &str, t: &str) -> DispatchItem {
        DispatchItem { entry_id: id.into(), timestamp: t.into(), role: "user".into(), text: id.into(), ..Default::default() }
    }

    fn png() -> Vec<u8> {
        let mut v = b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR\0\0\0\x04\0\0\0\x03".to_vec();
        v.extend([8, 6, 0, 0, 0]);
        v
    }

    #[test]
    fn esc_closes_the_right_panel_before_the_sidebar() {
        let mut s = App::default();
        s.open_thread("t-1");
        assert!(s.sidebar.is_open());
        let esc = rune::KeyEvent { key: rune::Key::Escape, mods: Default::default() };
        let mut tx = rune::Tx::default();
        assert!(crate::on_key(&mut s, &esc, &mut tx));
        assert!(s.thread.is_none());
        assert!(s.sidebar.is_open());
        assert!(crate::on_key(&mut s, &esc, &mut tx));
        assert!(!s.sidebar.is_open());
    }

    #[test]
    fn open_conversation_opens_the_asking_thread_at_its_entry_and_items_expand_one_by_one() {
        let mut s = App::default();
        s.toggle_need_expanded("board", "n-3");
        assert!(s.need_expanded("board", "n-3"));
        assert!(!s.need_expanded("docs", "n-3"));
        s.toggle_need_expanded("board", "n-3");
        assert!(!s.need_expanded("board", "n-3"));

        let source = crate::protocol::NeedsYouSource { thread_id: "board-agent".into(), entry_id: Some("k6".into()), reply_seq: None };
        s.open_need_source("board", &source);
        assert_eq!(s.view, View::Agent("board".into()));
        let open = s.thread.as_ref().expect("the thread is open");
        assert_eq!(open.id, "board-agent");
        assert_eq!(open.seek.as_deref(), Some("k6"));
        // Without an entry (the session could not be read): the thread at its newest messages.
        s.open_need_source("board", &crate::protocol::NeedsYouSource { thread_id: "board-4".into(), entry_id: None, reply_seq: None });
        assert_eq!(s.thread.as_ref().and_then(|t| t.seek.clone()), None);
    }

    #[test]
    fn a_pasted_image_or_image_files_become_attachments_text_pastes_as_usual() {
        let mut s = App::default();
        let image = rune::ClipboardImage::from_png(png()).expect("a PNG header");
        assert!(s.paste(&rune::ClipboardContent::new("").with_image(image.clone())));
        assert_eq!(s.attachments.len(), 1);
        assert_eq!(s.attachments.items[0].name, "pasted image.png");
        assert_eq!(s.attachments.items[0].size, Some((4, 3)));
        assert!(s.paste(&rune::ClipboardContent::new("").with_image(image.clone())));
        assert_eq!(s.attachments.items[1].name, "pasted image 2.png");
        // Text (even with an image beside it, as browsers copy) goes to the field.
        assert!(!s.paste(&rune::ClipboardContent::new("hello")));
        assert!(!s.paste(&rune::ClipboardContent::new("caption").with_image(image)));
        // Files copied in Finder: the images among them.
        let dir = std::env::temp_dir().join(format!("helm-app-paste-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let shot = dir.join("Shot.PNG");
        std::fs::write(&shot, png()).unwrap();
        assert!(s.paste(&rune::ClipboardContent::new("").with_files([shot, dir.join("notes.txt")])));
        assert_eq!(s.attachments.items.last().map(|a| a.name.as_str()), Some("Shot.PNG"));
        assert!(!s.paste(&rune::ClipboardContent::new("").with_files([dir.join("notes.txt")])));
        std::fs::remove_dir_all(&dir).ok();
        let key = s.attachments.items[0].key;
        s.remove_attachment(key);
        assert_eq!(s.attachments.len(), 2);
    }

    #[test]
    fn dropped_files_become_path_pills_and_go_as_file_lines() {
        let mut s = App::default();
        let dir = std::env::temp_dir().join(format!("helm-app-drop-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let pdf = dir.join("x.pdf");
        std::fs::write(&pdf, b"%PDF").unwrap();
        s.attach_files(&[pdf.clone(), dir.clone(), pdf.clone()]);
        assert_eq!(s.file_refs, vec![pdf.clone(), dir.clone()], "one pill per path, folders too");
        assert!(s.attachments.is_empty(), "no content is attached");
        s.remove_file_ref(1);
        assert_eq!(s.file_refs, vec![pdf.clone()]);
        assert_eq!(with_file_refs("read this", &s.file_refs), format!("read this\n[file] {}", pdf.display()));
        assert_eq!(with_file_refs("", &s.file_refs), format!("[file] {}", pdf.display()));
        // Sending with pills alone is allowed; when it cannot start, they stay.
        let mut tx = rune::Tx::default();
        s.submit(&mut tx);
        assert_eq!(s.file_refs, vec![pdf]);
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn images_alone_can_be_sent_and_come_back_when_the_send_cannot_start() {
        let mut s = App::default();
        s.attachments.add("a.png", png().into(), None, None).unwrap();
        let mut tx = rune::Tx::default();
        s.submit(&mut tx);
        assert_eq!(s.dispatch_error.as_deref(), Some("not connected to helmd"));
        assert_eq!(s.attachments.len(), 1, "nothing was taken");
        // In an agent's pane, images alone still go there.
        s.view = View::Agent("board".into());
        assert_eq!(s.outgoing("").trim_end(), "/to board");
    }

    #[test]
    fn digest_items_open_their_thread_else_their_web_link() {
        let item = |v: serde_json::Value| -> crate::protocol::DigestItem { serde_json::from_value(v).unwrap() };
        let both = item(json!({ "id": "a", "text": "x", "threadId": "board-3", "link": "https://example.com/pr/1" }));
        assert_eq!(DigestTarget::of(&both), Some(DigestTarget::Thread("board-3".into())), "the thread wins over a link");
        let link = item(json!({ "id": "b", "text": "x", "link": " https://example.com/pr/1 " }));
        assert_eq!(DigestTarget::of(&link), Some(DigestTarget::Link("https://example.com/pr/1".into())));
        assert_eq!(DigestTarget::of(&item(json!({ "id": "c", "text": "x" }))), None);
        assert_eq!(DigestTarget::of(&item(json!({ "id": "d", "text": "x", "threadId": " " }))), None, "a blank thread id is no thread");
        assert_eq!(DigestTarget::of(&item(json!({ "id": "e", "text": "x", "link": "docs/plan.md" }))), None, "only web links open");

        let mut s = App::default();
        crate::sample::agent(&mut s);
        assert_eq!(s.thread_name("board", "board-3"), "Fix flaky checkout test");
        assert_eq!(s.thread_name("board", "board-9"), "board-9", "unknown threads show their id");
        s.close_thread();
        s.open_digest_item(&DigestTarget::Thread("board-3".into()));
        assert_eq!(s.thread.as_ref().map(|t| t.id.as_str()), Some("board-3"));
        assert!(s.inspector.is_open(), "the inspector shows it, as from the thread list");
        // A link leaves the open thread alone (it goes to the browser).
        s.open_digest_item(&DigestTarget::Link("https://example.com".into()));
        assert_eq!(s.thread.as_ref().map(|t| t.id.as_str()), Some("board-3"));
    }

    #[test]
    fn transcript_images_open_larger() {
        let mut s = App::default();
        let r = crate::protocol::ImageRef {
            id: "a".repeat(64),
            mime_type: "image/png".into(),
            name: Some("x.png".into()),
            width: Some(10),
            height: Some(5),
            ..Default::default()
        };
        s.view_image(&r);
        assert!(s.viewing.is_none(), "no store, no sample: nothing to show");
        s.media.samples.insert(r.id.clone(), crate::attach::sample_pixels(4, 4, [0, 0, 0], [255, 255, 255]));
        s.view_image(&r);
        assert_eq!(s.viewing.as_ref().map(|v| v.title.as_str()), Some("x.png · 10×5"));
    }

    #[test]
    fn reads_append_from_the_cursor_and_replace_on_reset() {
        let mut s = App::default();
        s.apply_read(
            DispatchReadResult {
                items: vec![item("a", "1"), item("b", "2")],
                last_entry_id: Some("b".into()),
                session_file: Some("f".into()),
                ..Default::default()
            },
            false,
        );
        s.apply_read(
            DispatchReadResult {
                items: vec![item("b", "2"), item("c", "3")],
                last_entry_id: Some("c".into()),
                session_file: Some("f".into()),
                ..Default::default()
            },
            true,
        );
        assert_eq!(s.items.iter().map(|i| i.entry_id.as_str()).collect::<Vec<_>>(), ["a", "b", "c"]);
        assert_eq!(s.cursor.as_deref(), Some("c"));
        s.apply_read(
            DispatchReadResult { items: vec![item("x", "9")], last_entry_id: Some("x".into()), session_file: Some("g".into()), ..Default::default() },
            true,
        );
        assert_eq!(s.items.len(), 1, "another session replaces the transcript");
    }

    #[test]
    fn an_old_helmd_is_named_as_such() {
        let e = crate::client::RpcError { code: codes::METHOD_NOT_FOUND, message: "unknown method dispatch.open".into() };
        assert!(dispatch_error_text(&e).contains("older than the app"));
    }

    #[test]
    fn a_agent_pane_sends_through_to() {
        let mut s = App::default();
        assert_eq!(s.outgoing("hello"), "hello");
        s.view = View::Agent("board".into());
        assert_eq!(s.outgoing("fix the test"), "/to board fix the test");
        assert_eq!(s.outgoing("/digest"), "/digest");
    }

    fn key(k: rune::Key) -> rune::KeyEvent {
        rune::KeyEvent { key: k, mods: Default::default() }
    }

    fn with_agents() -> App {
        let mut s = App::default();
        let info = |id: &str, name: &str, alias: Option<&str>, state: &str| AgentInfo {
            agent: crate::protocol::Agent {
                id: id.into(),
                name: name.into(),
                alias: alias.map(Into::into),
                purpose: format!("{name} purpose"),
                state: state.into(),
                ..Default::default()
            },
            digest: Default::default(),
            ..Default::default()
        };
        s.roster = vec![info("board", "Board", Some("brd"), "active"), info("docs", "Docs", None, "active"), info("old", "Oldie", None, "archived")];
        s
    }

    fn type_text(s: &mut App, t: &str) {
        s.draft = TextEdit::new(t);
        s.draft.set_caret(t.len());
    }

    #[test]
    fn at_opens_the_agent_popup_and_tab_inserts() {
        let mut s = with_agents();
        type_text(&mut s, "@");
        let (q, rows) = s.mention().expect("popup");
        assert_eq!(q, "");
        assert_eq!(rows.iter().map(|r| r.label.as_str()).collect::<Vec<_>>(), ["@brd", "@docs"]);
        assert!(s.mention_key(&key(rune::Key::Down)));
        assert_eq!(s.mention_highlight("", 2), 1);
        assert!(s.mention_key(&key(rune::Key::Tab)));
        assert_eq!(s.draft.text, "@docs ");
        assert!(s.mention().is_none());
        assert!(!s.mention_key(&key(rune::Key::Enter)), "Enter submits once the popup is closed");
        type_text(&mut s, "@docs fix the typo");
        assert_eq!(s.mention_address(), Some(mention::Address::Match("Docs".into())));
    }

    #[test]
    fn at_mid_message_opens_the_popup_and_inserts_there() {
        let mut s = with_agents();
        type_text(&mut s, "can you ask @do");
        let (q, rows) = s.mention().expect("popup");
        assert_eq!(q, "do");
        assert_eq!(rows[0].label, "@docs");
        assert!(s.mention_key(&key(rune::Key::Tab)));
        assert_eq!(s.draft.text, "can you ask @docs ");
        type_text(&mut s, "can you ask @docs to fix the typo");
        assert_eq!(s.mention_address(), Some(mention::Address::Match("Docs".into())));
        type_text(&mut s, "mail me@do");
        assert!(s.mention().is_none(), "an email is no mention");
    }

    #[test]
    fn a_select_is_a_card_in_the_feed_and_resolves_in_place() {
        use crate::pick::{is_create, split_title};
        let mut s = with_agents();
        s.view = View::Agent("board".into());
        let dialog: DispatchDialog = serde_json::from_value(serde_json::json!({
            "id": "p1", "method": "select", "time": "t",
            "title": "Which agent is this for?\n“@doc hi”", "options": ["Docs (docs)", "Create agent “doc”"] }))
        .unwrap();
        assert_eq!(split_title(&dialog.title), ("Which agent is this for?", Some("“@doc hi”")));
        assert_eq!(split_title("Which agent?"), ("Which agent?", None));
        assert!(is_create("Create agent “doc”") && !is_create("Docs (docs)"));
        s.on_dispatch_event(DispatchEvent::Dialog { dialog: dialog.clone() }, &mut rune::Tx::default());
        assert_eq!(s.view, View::Dispatch, "the card is in Orchestrator's feed, so it opens there");
        assert_eq!(s.dispatch.dialogs.len(), 1);
        s.answer(&dialog, serde_json::json!({ "value": "Create agent “doc”" }));
        assert!(s.dispatch.dialogs.is_empty());
        assert_eq!(s.dialogs_picked.len(), 1);
        assert_eq!(s.dialogs_picked[0].1, "Create agent “doc”");
        s.answer(&dialog, serde_json::json!({ "cancelled": true }));
        assert_eq!(s.dialogs_picked.len(), 1, "a cancel leaves no line");
    }

    #[test]
    fn an_ambiguous_name_offers_the_create_action_and_row() {
        let mut s = with_agents();
        s.roster.push(AgentInfo {
            agent: crate::protocol::Agent { id: "docs-site".into(), name: "Docs Site".into(), state: "active".into(), ..Default::default() },
            ..Default::default()
        });
        s.view = View::Dispatch;
        type_text(&mut s, "@doc check it");
        let Some(mention::Address::Ambiguous { name, ids }) = s.mention_address() else { panic!("ambiguous") };
        assert_eq!(name, "doc");
        assert_eq!(ids.len(), 2);
        type_text(&mut s, "@doc");
        let (_, rows) = s.mention().expect("popup");
        assert_eq!(rows.last().unwrap().kind, mention::RowKind::CreateNew { name: "doc".into() });
        // Not connected: nothing is created and the draft stays.
        s.create_agent_named("doc".into());
        assert_eq!(s.draft.text, "@doc");
    }

    #[test]
    fn an_unknown_name_offers_to_create_and_esc_dismisses() {
        let mut s = with_agents();
        type_text(&mut s, "@garden");
        let (_, rows) = s.mention().expect("popup");
        assert_eq!(rows.last().unwrap().label, "Create captain “garden”");
        assert!(s.mention_key(&key(rune::Key::Enter)));
        assert_eq!(s.draft.text, "@garden ");
        assert_eq!(s.mention_address(), Some(mention::Address::Create("garden".into())));

        type_text(&mut s, "@bo");
        assert!(s.mention_key(&key(rune::Key::Escape)));
        assert!(s.mention().is_none());
        type_text(&mut s, "@boa");
        assert!(s.mention().is_some(), "typing again reopens it");

        s.view = View::Agent("board".into());
        assert!(s.mention().is_none(), "a agent pane is already addressed");
    }

    #[test]
    fn activity_pushes_replace_the_picture_of_the_current_subscription_only() {
        use crate::activity::{ActivityPicture, ThreadActivity};
        let mut s = App { activity_sub: Some("act-1".into()), ..App::default() };
        let one = |id: &str| ThreadActivity { thread_id: id.into(), doing: "thinking".into(), ..Default::default() };
        s.apply_activity(ActivityPicture { subscription_id: "act-1".into(), threads: vec![one("board-3")] });
        assert_eq!(s.activity.len(), 1);
        assert!(s.activity_of("board-3").is_some());
        s.apply_activity(ActivityPicture { subscription_id: "act-0".into(), threads: vec![] });
        assert_eq!(s.activity.len(), 1, "an old subscription's push is ignored");
        s.apply_activity(ActivityPicture { subscription_id: "act-1".into(), threads: vec![] });
        assert!(s.activity.is_empty());
    }

    #[test]
    fn the_needs_panel_opens_on_click_only_and_closes_when_its_item_is_gone() {
        let mut s = App::default();
        assert!(s.need.is_none(), "nothing opens by itself");
        s.status = Some(
            serde_json::from_value(json!({ "agents": [
            { "agentId": "board", "name": "Board", "state": "active",
              "digest": { "needsYou": [{ "id": "db", "text": "Which migration?", "options": [{ "label": "Blue/green" }] }] } }
        ] }))
            .unwrap(),
        );
        s.open_need("board", "db");
        assert!(s.need_item("board", "db").is_some());
        s.need.as_mut().unwrap().toggle("Blue/green");
        // Not connected: the panel stays open and says why.
        s.send_need();
        assert_eq!(s.need.as_ref().and_then(|p| p.error.as_deref()), Some("not connected to helmd"));
        // The agent resolved it meanwhile: sending closes the panel and says so.
        s.status = Some(serde_json::from_value(json!({ "agents": [{ "agentId": "board", "name": "Board", "state": "active" }] })).unwrap());
        s.send_need();
        assert!(s.need.is_none());
        assert_eq!(s.notice, Some(crate::notice::Notice::error("That item was resolved by its agent.")));
        s.go_to_need("board", Some("board-3"));
        assert_eq!(s.view, View::Agent("board".into()));
        assert_eq!(s.thread.as_ref().map(|t| t.id.as_str()), Some("board-3"));
    }

    #[test]
    fn reconnecting_clears_offline_errors_and_loads() {
        let mut s = App { view: View::Settings, ..Default::default() };
        s.settings.error = Some("not connected to helmd".into());
        s.settings.loading = true;
        s.costs.error = Some("not connected to helmd".into());
        s.costs.loading = true;
        s.refetch_panels();
        assert!(s.settings.error.is_none() && s.costs.error.is_none());
        assert!(!s.costs.loading);
        // No client here, so nothing is left "loading" forever.
        assert!(!s.settings.loading);
    }

    #[test]
    fn offline_failures_are_not_kept_as_errors() {
        let mut s = App::default();
        let offline = crate::client::RpcError { code: codes::OFFLINE, message: "x".into() };
        s.settings.error = crate::settings::keep_error(&offline);
        s.costs.error = crate::costs::keep_error(&offline);
        assert!(s.settings.error.is_none() && s.costs.error.is_none());
        let other = crate::client::RpcError { code: 5, message: "bad".into() };
        assert_eq!(crate::settings::keep_error(&other).as_deref(), Some("bad"));
    }

    #[test]
    fn notices_interleave_by_time() {
        let mut s = App { items: vec![item("a", "2026-01-01T00:00:01Z"), item("b", "2026-01-01T00:00:03Z")], ..Default::default() };
        s.dispatch.notices = vec![DispatchNotice {
            id: "n".into(),
            level: "info".into(),
            text: "2 captains".into(),
            time: "2026-01-01T00:00:02Z".into(),
            actions: Vec::new(),
        }];
        let order: Vec<&str> = s
            .timeline()
            .iter()
            .map(|e| match e {
                Entry::Item(i) => i.entry_id.as_str(),
                Entry::Notice(_) => "n",
            })
            .collect();
        assert_eq!(order, ["a", "n", "b"]);
    }

    #[test]
    fn resolved_needs_you_items_from_digest_changed_update_the_history_once_loaded() {
        let mut s = App::default();
        let event: HelmEvent = serde_json::from_value(json!({
            "type": "digest.changed", "seq": 5, "time": "2026-11-24T17:40:00Z", "agentId": "board",
            "resolved": [{ "agentId": "board", "itemId": "db", "text": "Which migration?", "outcome": "resolved", "via": "needsYou",
                           "answer": { "option": "Blue/green", "answeredAt": "2026-11-24T17:39:00Z", "messageId": "a1" },
                           "resolvedAt": "2026-11-24T17:40:00Z" }]
        }))
        .unwrap();
        s.on_helm_event(&event);
        assert!(s.needs_history.is_none(), "not loaded yet: needsYou.history brings it all");
        s.needs_history = Some(Default::default());
        s.on_helm_event(&event);
        let r = &s.needs_history.as_ref().unwrap()[&("board".to_string(), "db".to_string())];
        assert_eq!(r.outcome, "resolved");
        assert_eq!(r.answer.as_ref().and_then(|a| a.option.as_deref()), Some("Blue/green"));
        assert!(s.needs_live().is_none(), "no status yet");
    }
}
