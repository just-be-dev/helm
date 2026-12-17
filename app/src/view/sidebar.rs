//! The sidebar: Orchestrator, each agent's row, and the footer (helmd's state, costs, tools).

use crate::client::Link;
use crate::needs;
use crate::protocol::AgentDigest;
use crate::state::{App, View};
use crate::ui;
use crate::view::CHAT;
use crate::view::dot;
use rune::Icon;
use rune::{Color, El, col, el, row, text};
use rune_kit::shell::{RowStatus, Sidebar, SidebarRow, SidebarSection};
use rune_kit::{Button, ButtonVariant, ControlSize, IconButton, IconButtonVariant, Kit, Spinner};

static SORT: Icon = Icon {
    name: "helm-sort",
    view: 16.0,
    body: r#"<path d="M4 5H12M5.5 8H10.5M7 11H9" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" fill="none"/>"#,
};

pub(super) fn sidebar(s: &App, k: &Kit) -> El {
    let dispatch_detail = if s.dispatch.busy {
        "thinking…".to_string()
    } else if let Some(line) = s.dispatch.status_lines.get("helm-router") {
        line.clone()
    } else {
        match s.dispatch.status.as_str() {
            "ready" => "ready".into(),
            "starting" => "starting…".into(),
            "error" => "stopped with an error".into(),
            _ => "not running".into(),
        }
    };
    let mut dispatch = SidebarRow::new("Admiral")
        .icon(&CHAT)
        .subtitle(dispatch_detail)
        .height(44.0)
        .selected(s.view == View::Dispatch)
        .on_select(|s: &mut App, _| s.select(View::Dispatch));
    let open_needs = needs::open_count(s.agent_digests());
    if open_needs > 0 {
        dispatch = dispatch.badge(format!("⚑ {open_needs}"));
    }
    if s.dispatch.busy {
        dispatch = dispatch.status(RowStatus::Busy);
    } else if !s.dispatch.dialogs.is_empty() || open_needs > 0 {
        dispatch = dispatch.status(RowStatus::Attention);
    }
    let agents: Vec<&AgentDigest> = s.ordered_agents();
    let rows = agents.iter().map(|c| agent_row(s, k, c));
    let section = SidebarSection::new("Agents")
        .key("agents")
        .action(
            IconButton::new(&SORT)
                .variant(IconButtonVariant::GhostMuted)
                .label("Sort agents")
                .help(if s.agent_sort_recent { "Sorted by recent activity" } else { "Sorted by name" })
                .build(k)
                .key("agents-sort")
                .on_press(|s: &mut App, tx: &mut rune::Tx| crate::menus::open(s, &crate::menus::Target::AgentSort, "agents-sort", tx)),
        )
        .count(agents.len())
        .collapsed(s.agents_collapsed)
        .on_toggle(|s: &mut App, _| s.agents_collapsed = !s.agents_collapsed)
        .rows(rows);
    // Right-click the section (its header) to restore archived agents.
    let section = crate::menus::with_menu(section.build(k), crate::menus::Target::Agents).on_hover_change(|s: &mut App, inside, _| {
        s.sidebar_hover = inside;
        // The pointer left: apply the reorder that was held back.
        if !inside {
            s.reorder_agents(false);
        }
    });
    Sidebar::new()
        .label("Helm")
        .inset(0.0)
        .header_gap(4.0)
        .header_padding(0.0, 12.0)
        .row_gap(4.0)
        .header(crate::menus::with_menu(dispatch.build(k).key("nav-dispatch"), crate::menus::Target::Dispatch))
        .child(section)
        .footer(footer(s, k))
        .build(k)
}

/// How long an agent with open work can go without activity (and nothing running) before its
/// sidebar row reads "Quiet", unless helmd says otherwise (`App::quiet_after_secs`, config
/// `limits.quietAfterMinutes`). helmd's quiet threads (the feed's quiet-work line) use the same window.
pub const QUIET_AFTER_SECS: i64 = 2 * 3600;

/// What an agent's sidebar row leads with, most urgent first.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum AgentState {
    /// Something on its needs-you list waits on the user: how long the oldest has waited.
    Waiting(Option<i64>),
    /// A thread of it runs, or the agent's own thread does.
    Working,
    /// Work is open (in progress or open tasks), nothing runs, and nothing happened for
    /// the quiet window ([`QUIET_AFTER_SECS`] by default): how long it has been quiet.
    Quiet(i64),
    /// Nothing waits, runs or stalls.
    Idle,
}

impl AgentState {
    pub fn of(c: &AgentDigest, now_ms: i64, quiet_after_secs: i64) -> AgentState {
        let waiting: Vec<_> = c.digest.needs_you.iter().filter(|i| needs::waits(i)).collect();
        if !waiting.is_empty() {
            let oldest = waiting.iter().filter_map(|i| crate::activity::secs_since(i.asked_at.as_deref(), now_ms)).max();
            return AgentState::Waiting(oldest);
        }
        if c.running > 0 || c.agent_thread_state == "running" {
            return AgentState::Working;
        }
        let open_tasks = c.task_counts.iter().any(|(phase, n)| *n > 0 && matches!(phase.as_str(), "running" | "ready" | "blocked" | "needs_input"));
        let open_work = !c.digest.in_progress.is_empty() || open_tasks;
        match crate::activity::secs_since(c.last_activity_at.as_deref(), now_ms) {
            Some(secs) if open_work && secs >= quiet_after_secs => AgentState::Quiet(secs),
            _ => AgentState::Idle,
        }
    }

    /// "Waiting on you 5h 10m", "Working", "Quiet 2d 2h", "Idle".
    pub fn label(self) -> String {
        match self {
            AgentState::Waiting(Some(secs)) => format!("Waiting on you {}", crate::activity::waited(secs)),
            AgentState::Waiting(None) => "Waiting on you".into(),
            AgentState::Working => "Working".into(),
            AgentState::Quiet(secs) => format!("Quiet {}", crate::activity::waited(secs)),
            AgentState::Idle => "Idle".into(),
        }
    }
}

/// The row's subtitle: the state, open tasks ("2 running · 3 ready"), then the headline.
pub fn agent_subtitle(c: &AgentDigest, state: AgentState) -> String {
    let mut parts = vec![state.label()];
    parts.extend(crate::tasks::counts_line(&c.task_counts));
    parts.push(if c.digest.headline.is_empty() { "no digest yet".to_string() } else { c.digest.headline.clone() });
    if c.digest.headline.is_empty() && parts.len() > 2 {
        parts.pop();
    }
    parts.join(" · ")
}

fn agent_row(s: &App, k: &Kit, c: &AgentDigest) -> El {
    let id = c.agent_id.clone();
    let state = AgentState::of(c, needs::now(), s.quiet_after_secs());
    let headline = agent_subtitle(c, state);
    let mut r = SidebarRow::new(c.name.clone())
        .avatar(crate::avatar::agent_avatar(c, 24.0, k))
        .subtitle(headline)
        .height(46.0)
        .selected(s.view == View::Agent(id.clone()))
        .on_select(move |s: &mut App, _| s.select(View::Agent(id.clone())));
    let delivered = c.task_counts.get("delivered").copied().unwrap_or(0) as usize;
    let open = c.digest.needs_you.iter().filter(|i| crate::needs::waits(i)).count() + delivered;
    let parked = c.digest.needs_you.iter().filter(|i| needs::listed(i) && needs::parked(i)).count();
    let quiet = matches!(state, AgentState::Quiet(_));
    // The front mark of the status slot: attention (yellow), else the busy spinner, else an error.
    let status = if open > 0 {
        r = r.badge(open.to_string());
        Some(RowStatus::Attention)
    } else if c.running > 0 {
        Some(RowStatus::Busy)
    } else if c.agent_thread_state == "error" {
        Some(RowStatus::Unread)
    } else {
        None
    };
    // Parked and quiet are muted dots stacked behind it, one ring for parked and one grey dot for
    // quiet: they never read as "needs you".
    if parked > 0 || quiet {
        r = r.status(RowStatus::Other(status_stack(k, &c.agent_id, parked, quiet, status)));
    } else if let Some(st) = status {
        r = r.status(st);
    }
    let live = crate::deployments::sidebar_icon(k, &c.agent_id, &c.digest.deployments);
    let pulls = crate::pulls::sidebar_chips(k, &c.agent_id, &c.digest.pull_requests);
    let live = match (pulls, live) {
        (Some(p), Some(l)) => Some(row().gap(6.0).center_y().child(p).child(l)),
        (p, l) => p.or(l),
    };
    match (crate::lease::row_holder(s, k, &c.agent_id), live) {
        (Some(h), Some(live)) => r = r.trailing(row().gap(6.0).center_y().child(h).child(live)),
        (Some(h), None) => r = r.trailing(h),
        (None, Some(live)) => r = r.trailing(live),
        (None, None) => {}
    }
    crate::menus::with_menu(r.build(k).key(format!("nav-{}", c.agent_id)), crate::menus::Target::Agent(c.agent_id.clone()))
}

/// The status slot of a row with muted marks: a ring for parked items ("N parked"), a grey dot for a
/// quiet agent, overlapped like stacked circles with the front mark (attention, spinner, error) on top.
fn status_stack(k: &Kit, agent_id: &str, parked: usize, quiet: bool, front: Option<RowStatus>) -> El {
    const D: f32 = 8.0;
    const STEP: f32 = 6.0;
    const H: f32 = 12.0;
    let mut marks: Vec<El> = Vec::new();
    if quiet {
        marks.push(
            el().key(format!("nav-{agent_id}-quiet"))
                .size(D, D)
                .radius(D / 2.0)
                .fill(k.c.text_faint)
                .help("Quiet: open work, no activity for a while"),
        );
    }
    if parked > 0 {
        marks
            .push(el().key(format!("nav-{agent_id}-parked")).size(D, D).radius(D / 2.0).border(1.5, k.c.text_muted).help(format!("{parked} parked")));
    }
    let spinner = matches!(front, Some(RowStatus::Busy));
    let front = front.map(|f| match f {
        RowStatus::Attention => el().size(D, D).radius(D / 2.0).fill(k.c.warning.icon).key(format!("nav-{agent_id}-attention")),
        RowStatus::Busy => Spinner::new().size(H).color(k.c.icon_muted).build(k),
        _ => dot(k.c.bg_accent),
    });
    let behind = marks.len() as f32 * STEP;
    let w = match (&front, spinner) {
        (None, _) => behind - STEP + D,
        (Some(_), true) => behind + H,
        (Some(_), false) => behind + D,
    };
    let mut stack = el().size(w, H);
    let mut x = 0.0;
    for m in marks {
        stack = stack.child(m.absolute(x, (H - D) / 2.0));
        x += STEP;
    }
    if let Some(f) = front {
        stack = stack.child(f.absolute(x, if spinner { 0.0 } else { (H - D) / 2.0 }));
    }
    stack
}

pub(crate) fn avatar(s: &App, name: &str, k: &Kit) -> El {
    crate::avatar::avatar(s, name, 18.0, k)
}

fn footer(s: &App, k: &Kit) -> El {
    let (color, line, label) = match &s.link {
        Link::Connected { daemon } => (k.c.success.icon, format!("helmd {}", daemon.version), ""),
        Link::Connecting { detail } if detail.is_empty() => (k.c.warning.icon, "connecting to helmd…".to_string(), "connecting…"),
        Link::Connecting { detail } => (k.c.warning.icon, detail.clone(), "reconnecting…"),
        Link::Stopped => (k.c.text_faint, "helmd is stopped (helm daemon start)".to_string(), "helmd stopped"),
        Link::Failed { error, .. } => (k.c.danger.icon, format!("Could not start helmd: {error}"), "helmd offline"),
    };
    let connected = matches!(s.link, Link::Connected { .. });
    // A healthy helmd takes no room: its version and the thread counts ride on Settings' hover
    // (Orchestrator shows what runs). Any other state shows a dot and a short label on the right.
    let mut daemon_help = line.clone();
    if let Some(st) = &s.status {
        let counts = &st.counts;
        daemon_help.push_str(&format!(" · {} running", counts.running));
        if counts.waiting > 0 {
            daemon_help.push_str(&format!(" · {} waiting", counts.waiting));
        }
        if counts.needs_input > 0 {
            daemon_help.push_str(&format!(" · {} need input", counts.needs_input));
        }
    }
    let settings = Button::new("Settings")
        .variant(if s.view == View::Settings { ButtonVariant::Outline } else { ButtonVariant::GhostMuted })
        .control_size(ControlSize::Small)
        .on_press(|s: &mut App| s.open_settings())
        .build(k)
        .key("nav-settings");
    let mut status = row().w_full().gap(6.0).center_y();
    if connected {
        status = status.child(settings.help(daemon_help));
        // Another profile nearly spent: the one exception to "Main only".
        let others = crate::allowance::glance(s.known_limits(), None, crate::activity::now_ms(), 0).others;
        let warn = others.map(|o| {
            text(format!("⚠ {o}"))
                .key("usage-others")
                .font(k.ty.small)
                .color(k.c.warning.icon)
                .truncate()
                .help("Another profile's subscription allowance is nearly spent; the hover on the usage below has every profile")
        });
        status = status.child(row().grow(1.0).shrink().min_w(0.0).justify_end().children(warn));
    } else {
        status = status.child(settings).child(
            row()
                .key("helmd-status")
                .grow(1.0)
                .shrink()
                .min_w(0.0)
                .gap(6.0)
                .center_y()
                .justify_end()
                .help(daemon_help)
                .child(dot(color))
                .child(text(label).font(k.ty.small).color(k.c.text_muted).truncate()),
        );
    }
    let mut c = col().key("footer").w_full().gap(6.0).px(10.0).pt(6.0).pb(8.0).child(status);
    if let Link::Failed { command, .. } = &s.link {
        c = c.child(text(format!("Ran: {command}. Log: ~/.helm/run/helmd.log")).font(k.ty.small).color(k.c.text_faint).wrap_anywhere()).child(
            Button::new("Retry")
                .variant(ButtonVariant::Outline)
                .control_size(ControlSize::Small)
                .on_press(|s: &mut App| {
                    if let Some(c) = &s.client {
                        c.retry();
                    }
                })
                .build(k)
                .key("retry-helmd"),
        );
    }
    // No network: one calm line and a retry button; Orchestrator and the threads wait and go on by themselves.
    if let Some(offline) = crate::network::footer(s, k) {
        c = c.child(offline);
    }
    // Status only when something is wrong: a provider login that stopped working.
    if let Some(login) = crate::login_fix::footer(s, k) {
        c = c.child(login);
    }
    // A helmd restart under way: "Restarting helmd: pausing 2 crew", then "…: resuming 2 threads".
    if let Some(p) = s.status.as_ref().and_then(|st| st.daemon.pending_restart.as_ref()) {
        // One line; the hover has the commits it waits to load and what it waits for.
        c = c.child(text(p.line(crate::activity::now_ms())).key("restart-pending").font(k.ty.small).color(k.c.text_faint).truncate().help(p.help()));
    } else if let Some(n) = s.status.as_ref().map(|st| st.daemon.resuming.len()).filter(|n| *n > 0) {
        c = c.child(ui::para(
            text(format!("Restarting helmd: resuming {n} crew"))
                .key("restart-resuming")
                .font(k.ty.small)
                .color(k.c.text_faint)
                .help("The restart paused these crew at a step boundary; they continue where they stopped"),
        ));
    }
    // ⌘R (`refresh.rs`): "Reloading…", or why it did not.
    if let Some((note, error)) = crate::refresh::footer_note(s) {
        let color = if error { k.c.danger.icon } else { k.c.text_muted };
        c = c.child(text(note).key("refresh-note").font(k.ty.small).color(color).wrap());
    }
    if s.reload.ready {
        let why = s.reload.waiting.unwrap_or("relaunching");
        c = c.child(
            text(format!("New build installed; relaunches when idle ({why})"))
                .key("reload-pending")
                .font(k.ty.small)
                .color(k.c.warning.icon)
                .truncate(),
        );
    }
    if s.status.is_some() {
        c = c.child(usage_glance(s, k));
    }
    c
}

/// The sidebar is narrower than this: the glance leaves out the reset ("38% used").
const NARROW: f32 = 240.0;
/// Horizontal space around the glance's bar inside the sidebar: the sidebar's own inset, the
/// footer's padding and the button's (checked against `--tree` in the scenes).
const BAR_INSET: f32 = 30.0;

/// Main's allowance and money (`allowance::glance`): "38% used · resets Sat" and "$31.92 7d" over
/// a dithered pace bar; a click opens the Costs view, the hover has every profile.
fn usage_glance(s: &App, k: &Kit) -> El {
    use crate::allowance::Level;
    let now = crate::activity::now_ms();
    let g = crate::allowance::glance_split(s.known_limits(), s.costs.personal_usd, &s.costs.personal_split, now, crate::feed::local_offset());
    let open = s.view == View::Costs;
    let (tone, ink) = match g.level {
        Level::Normal => (if open { k.c.text_base } else { k.c.text_muted }, k.c.icon_accent),
        Level::Unused => (k.c.text_accent, k.c.icon_accent),
        Level::Low => (k.c.warning.icon, k.c.warning.icon),
        Level::Critical => (k.c.danger.icon, k.c.danger.icon),
    };
    let width = s.sidebar.width();
    let line = if width < NARROW { g.short.clone() } else { g.line.clone() };
    let label = match &g.spend {
        Some(spend) => format!("Cost analysis ({line}; {spend} API, last 7 days)"),
        None => format!("Cost analysis ({line})"),
    };
    let mono = rune::TextStyle { size: 11.0, line_height: 16.0, ..k.ty.mono };
    let mut c = col()
        .key("nav-costs")
        .role("button")
        .label(label)
        .w_full()
        .min_w(0.0)
        .gap(3.0)
        .focusable(true)
        .cursor(rune::Cursor::Pointer)
        .px(5.0)
        .py(4.0)
        .radius(5.0)
        .fill(if open { k.c.surface_raised_hover } else { Color::TRANSPARENT })
        .hover_fill(k.c.surface_raised_hover)
        .on_press(|s: &mut App| s.open_costs())
        .on_hover_change(|s: &mut App, over, _| s.usage_hover = over);
    // Bars only; with none (no login, still reading) a short status line stands in.
    if g.pace.is_none() && g.bars.is_empty() {
        c = c.child(text(line).key("usage-line").font(k.ty.small_medium).color(tone).truncate().w_full());
    }
    let w = (width - BAR_INSET).max(40.0);
    if g.bars.len() > 1 {
        // Several subscriptions: a thin bar each in its own colour, tightest tick in its level's tone.
        let mut stack = col().key("usage-bars").w_full().gap(1.0);
        for (i, b) in g.bars.iter().enumerate() {
            let ink = crate::costs::sub_color(k, b.hue);
            let tick = tick_tone(k, b.level);
            let shape = crate::dither::thin_pace_bar(w, THIN_H, b.pace.used / 100.0, b.pace.elapsed, ink, k.c.text_faint, tick);
            stack = stack.child(rune::canvas(shape).key(format!("usage-bar-{i}")).w_full().h(THIN_H).help(b.tip.clone()));
        }
        c = c.child(stack);
    } else if let Some(p) = &g.pace {
        let shape = crate::dither::pace_bar(w, BAR_H, p.used / 100.0, p.elapsed, ink, k.c.text_faint, tone);
        let mut bar = rune::canvas(shape).key("usage-bar").w_full().h(BAR_H);
        if let [b] = g.bars.as_slice() {
            bar = bar.help(b.tip.clone());
        }
        c = c.child(bar);
    }
    // API spend above $0: one coloured amount per service, right-aligned under the bars.
    if !g.spends.is_empty() {
        let mut spend = row().key("usage-spend").w_full().gap(8.0).center_y().child(rune::el().grow(1.0));
        for (i, sp) in g.spends.iter().enumerate() {
            spend = spend.child(
                text(sp.text.clone()).key(format!("usage-spend-{i}")).font(mono).color(crate::costs::sub_color(k, sp.hue)).help(sp.tip.clone()),
            );
        }
        c = c.child(spend);
    }
    c
}

/// The tick's colour on a stacked bar: its level's tone (shared with the hover card's bars).
pub(super) fn tick_tone(k: &Kit, level: crate::allowance::Level) -> Color {
    use crate::allowance::Level;
    match level {
        Level::Low => k.c.warning.icon,
        Level::Critical => k.c.danger.icon,
        _ => k.c.text_muted,
    }
}

/// A stacked bar's height: two rows of dots and the tick.
pub(super) const THIN_H: f32 = 6.0;

/// The pace bar's height: four rows of dots and the tick above and below them.
const BAR_H: f32 = 12.0;

#[cfg(test)]
mod tests {
    use crate::client::Link;
    use crate::state::App;
    use rune::{Env, Runtime};

    fn keys(s: App) -> (Vec<String>, Vec<String>) {
        let mut rt = Runtime::new(s, crate::view::view, (1180.0, 760.0), Env::new(true, 1.0));
        for _ in 0..3 {
            rt.frame(1.0 / 60.0);
        }
        let els = rt.elements();
        let keys = els.iter().filter_map(|e| e.key.clone()).collect();
        let texts = els.iter().filter_map(|e| e.text.clone()).collect();
        (keys, texts)
    }

    fn agent(json: serde_json::Value) -> crate::protocol::AgentDigest {
        serde_json::from_value(json).unwrap()
    }

    #[test]
    fn agent_state_leads_with_what_matters() {
        use super::{AgentState, QUIET_AFTER_SECS, agent_subtitle};
        let now = crate::activity::parse_iso_ms("2026-03-03T12:00:00.000Z").unwrap();
        let waiting = agent(serde_json::json!({ "agentId": "b", "name": "B", "running": 1,
            "digest": { "headline": "Fix", "needsYou": [{ "id": "n", "text": "Merge?", "askedAt": "2026-03-03T06:50:00.000Z" }] } }));
        assert_eq!(AgentState::of(&waiting, now, QUIET_AFTER_SECS), AgentState::Waiting(Some(5 * 3600 + 10 * 60)));
        assert_eq!(agent_subtitle(&waiting, AgentState::of(&waiting, now, QUIET_AFTER_SECS)), "Waiting on you 5h 10m · Fix");
        let working = agent(serde_json::json!({ "agentId": "d", "name": "D", "running": 1, "taskCounts": { "running": 1 },
            "digest": { "headline": "Guide" } }));
        assert_eq!(agent_subtitle(&working, AgentState::of(&working, now, QUIET_AFTER_SECS)), "Working · 1 running · Guide");
        // Open work, nothing running, two days without activity: quiet.
        let quiet = agent(serde_json::json!({ "agentId": "m", "name": "M", "lastActivityAt": "2026-03-01T10:00:00.000Z",
            "digest": { "headline": "Push", "inProgress": [{ "id": "p", "text": "Push rework" }] } }));
        assert_eq!(AgentState::of(&quiet, now, QUIET_AFTER_SECS), AgentState::Quiet(2 * 86_400 + 2 * 3600));
        assert_eq!(AgentState::of(&quiet, now, QUIET_AFTER_SECS).label(), "Quiet 2d 2h");
        // Under the threshold, or nothing open: idle.
        let recent = agent(serde_json::json!({ "agentId": "m", "name": "M", "lastActivityAt": "2026-03-03T10:30:00.000Z",
            "digest": { "inProgress": [{ "id": "p", "text": "Push rework" }] } }));
        assert_eq!(AgentState::of(&recent, now, QUIET_AFTER_SECS), AgentState::Idle);
        let done = agent(serde_json::json!({ "agentId": "o", "name": "O", "lastActivityAt": "2026-03-01T10:00:00.000Z", "digest": {} }));
        assert_eq!(AgentState::of(&done, now, QUIET_AFTER_SECS), AgentState::Idle);
        assert_eq!(agent_subtitle(&done, AgentState::Idle), "Idle · no digest yet");
    }

    #[test]
    fn healthy_helmd_shows_no_status() {
        let mut s = App::default();
        s.link = Link::Connected { daemon: Box::default() };
        let (k, _) = keys(s);
        assert!(!k.iter().any(|k| k == "helmd-status"));
        assert!(k.iter().any(|k| k == "nav-settings"));
    }

    #[test]
    fn disconnected_helmd_shows_a_labelled_status() {
        let mut s = App::default();
        s.link = Link::Connecting { detail: "helmd is not answering".into() };
        let (k, t) = keys(s);
        assert!(k.iter().any(|k| k == "helmd-status"));
        assert!(t.iter().any(|t| t == "reconnecting…"), "{t:?}");
    }
}
