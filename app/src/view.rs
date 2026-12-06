//! The window: rune-kit's shell (sidebar, main pane, inspector) in the OpenCode theme.
//!
//! - Sidebar: Dispatch, then each agent (state, headline, needs-you count); helmd's state below.
//! - Main: the Dispatch transcript and composer, or an agent's digest and threads.
//! - Inspector: a thread's transcript.

use rune::{Align, Color, Cx, El, Icon, ScrollPos, ScrollSpec, Side, Tx, col, el, row, text};
use rune_kit::shell::{RowStatus, Sidebar, SidebarRow, SidebarSection, SidebarToggle, SplitView, Toolbar};
use rune_kit::{
    Badge, BadgeVariant, Button, ButtonVariant, CodeFrame, ControlSize, Dialog, IconButton, IconButtonVariant, Kit, PopupItem, PopupList, Spinner,
    TextArea, TextInput, glyphs,
};
use serde_json::json;

use crate::activity;
use crate::attach;
use crate::client::Link;
use crate::links;
use crate::mention::{Address, RowKind};
use crate::needs::{self, ItemState};
use crate::protocol::{
    AgentDigest, AnswerDetails, DispatchDialog, DispatchItem, DispatchNotice, ImageRef, NeedsYouDetails, NoticeDetails, ReplyDetails, RoutedDetails,
    Thread, details,
};
use crate::state::{App, DigestTarget, Entry, View};
use crate::thread;
use crate::ui::{self, plain};

static CHAT: Icon = Icon {
    name: "helm-chat",
    view: 16.0,
    body: r#"<path d="M3 4.5C3 3.67 3.67 3 4.5 3H11.5C12.33 3 13 3.67 13 4.5V9.5C13 10.33 12.33 11 11.5 11H7L4.5 13V11H4.5C3.67 11 3 10.33 3 9.5Z" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round" fill="none"/>"#,
};
static WHEEL: Icon = Icon {
    name: "helm-wheel",
    view: 16.0,
    body: r#"<circle cx="8" cy="8" r="4.5" stroke="currentColor" stroke-width="1.2" fill="none"/><circle cx="8" cy="8" r="1.3" fill="currentColor"/><path d="M8 1.5V3.5M8 12.5V14.5M1.5 8H3.5M12.5 8H14.5M3.4 3.4L4.8 4.8M11.2 11.2L12.6 12.6M3.4 12.6L4.8 11.2M11.2 4.8L12.6 3.4" stroke="currentColor" stroke-width="1.2" stroke-linecap="round"/>"#,
};
static PLUS: Icon = Icon {
    name: "helm-plus",
    view: 16.0,
    body: r#"<path d="M8 3.5V12.5M3.5 8H12.5" stroke="currentColor" stroke-width="1.2" stroke-linecap="round"/>"#,
};
static STOP: Icon = Icon { name: "helm-stop", view: 16.0, body: r#"<rect x="4.5" y="4.5" width="7" height="7" rx="1.5" fill="currentColor"/>"# };
static TOOLS: Icon = Icon {
    name: "helm-tools",
    view: 16.0,
    body: r#"<path d="M4 4H12M4 8H12M4 12H9" stroke="currentColor" stroke-width="1.2" stroke-linecap="round"/>"#,
};

/// The app icon on Apple's 1024-point grid: an 824-point rounded square, the wheel in it.
pub fn icon_view() -> El {
    let top = rune::oklch(0.42, 0.09, 230.0);
    let bottom = rune::oklch(0.24, 0.06, 250.0);
    let tile = col()
        .key("icon-tile")
        .size(824.0, 824.0)
        .radius(185.0)
        .gradient(top, bottom)
        .shadow(12.0, 28.0, rune::oklcha(0.0, 0.0, 0.0, 0.35))
        .center()
        .child(rune::icon(&WHEEL, 600.0).color(rune::oklch(0.97, 0.02, 85.0)));
    col().key("icon").w_full().h_full().center().child(tile)
}

pub fn view(s: &App, cx: &mut Cx<App>) -> El {
    if s.icon_only {
        return icon_view();
    }
    let k = rune_theme_opencode::kit(cx.system_dark());
    let mut layer = Vec::new();
    let main = match &s.view {
        View::Dispatch if s.feed.transcript => dispatch_pane(s, k),
        View::Dispatch => crate::feed::pane(s, k),
        View::Agent(id) => agent_pane(s, k, id),
        View::AgentSettings(id) => crate::agent_settings::pane(s, k, id, &mut layer),
        View::Settings => crate::settings::settings_pane(s, k),
        View::Costs => crate::costs::costs_pane(s, k),
    };
    let title = match &s.view {
        View::Dispatch => "Dispatch".to_string(),
        View::Agent(id) => agent_name(s, id),
        View::AgentSettings(id) => agent_name(s, id),
        View::Settings => "Settings".to_string(),
        View::Costs => "Costs".to_string(),
    };
    let mut toolbar = Toolbar::new().title(title);
    if s.view == View::Dispatch {
        if s.dispatch.busy {
            toolbar = toolbar.trailing(
                IconButton::new(&STOP)
                    .variant(IconButtonVariant::GhostMuted)
                    .label("Stop the Dispatch model")
                    .help("Stop")
                    .on_press(|s: &mut App| s.abort())
                    .build(k)
                    .key("toolbar-stop"),
            );
        }
        let to_feed = s.feed.transcript;
        toolbar = toolbar
            .trailing(
                Button::new(if to_feed { "Feed" } else { "Transcript" })
                    .variant(ButtonVariant::Ghost)
                    .control_size(ControlSize::Small)
                    .help(if to_feed { "Show Dispatch as a feed" } else { "Show Dispatch as the full chat transcript" })
                    .on_press(|s: &mut App| s.feed.transcript = !s.feed.transcript)
                    .build(k)
                    .key("toolbar-view"),
            )
            .trailing(
                IconButton::new(&TOOLS)
                    .variant(IconButtonVariant::GhostMuted)
                    .expanded(s.show_tools)
                    .label(if s.show_tools { "Hide tool output" } else { "Show tool output" })
                    .help(if s.show_tools { "Hide tool output" } else { "Show tool output" })
                    .on_press(|s: &mut App| s.show_tools = !s.show_tools)
                    .build(k)
                    .key("toolbar-tools"),
            );
    }
    // Annotate UI, in every view's toolbar (`markup.rs`).
    toolbar = toolbar.trailing(crate::markup::toolbar_button(s, k));
    mention_popup(s, k, &mut layer);
    crate::peek::layer(s, k, &mut layer);
    crate::lightbox::layer(s, k, cx, &mut layer);
    layer.extend(crate::annotate::floating(s, k, cx));
    for dialog in s.dispatch.dialogs.iter().take(1) {
        dialog_sheet(s, k, dialog, &mut layer);
    }
    if s.dispatch.dialogs.is_empty() {
        need_sheet(s, k, &mut layer);
    }
    if s.dispatch.dialogs.is_empty() && s.need.as_ref().is_none_or(|p| p.quiet) {
        crate::tasks::sheet(s, k, &mut layer);
    }
    // "Cancel plan"'s confirmation, over the needs-you panel it may come from (`decide.rs`).
    if s.dispatch.dialogs.is_empty() {
        crate::decide::cancel_sheet(s, k, &mut layer);
    }
    // "Archive agent?" (`archive.rs`).
    if s.dispatch.dialogs.is_empty() {
        crate::archive::sheet(s, k, &mut layer);
    }
    // Annotating the UI: over everything else (`markup.rs`).
    crate::markup::layer(s, k, cx, &mut layer);
    // The artifact panel's document, expanded to the whole window (`fullscreen.rs`).
    if let Some(p) = s.artifacts.panel.as_ref().filter(|_| s.is_expanded()) {
        return rune_kit::root(crate::fullscreen::view(s, k, cx, p), layer).on_layout(|s: &mut App, r| {
            crate::lightbox::measured(s, r);
            if (s.win_w - r[2]).abs() > 0.5 {
                s.win_w = r[2];
            }
        });
    }
    // A narrow window gives an open thread the whole width instead of squeezing three panes.
    if s.win_w > 0.0 && s.win_w < NARROW && s.inspector.is_open() {
        return rune_kit::root(inspector(s, k, cx).key("inspector-full"), layer).on_layout(|s: &mut App, r| {
            crate::lightbox::measured(s, r);
            if (s.win_w - r[2]).abs() > 0.5 {
                s.win_w = r[2];
            }
        });
    }
    let shell = SplitView::new(main)
        .sidebar(&s.sidebar, |s: &mut App| &mut s.sidebar, sidebar(s, k))
        .inspector(&s.inspector, |s: &mut App| &mut s.inspector, inspector(s, k, cx))
        .toolbar(toolbar)
        .titlebar_inset(cx.titlebar_inset())
        .frame_inset(8.0)
        .toolbar_in_panel()
        .sidebar_padding(18.0, 10.0)
        .sidebar_toggle(SidebarToggle::new().size(ControlSize::Large).past_lights(16.0).edge(18.0).gap(4.0).in_header())
        .reduced_motion(cx.is_reduced_motion())
        .build(k);
    rune_kit::root(shell, layer).on_layout(|s: &mut App, r| {
        crate::lightbox::measured(s, r);
        if (s.win_w - r[2]).abs() > 0.5 {
            s.win_w = r[2];
        }
    })
}

/// Below this window width an open thread replaces the other panes.
pub(crate) const NARROW: f32 = 760.0;

fn agent_name(s: &App, id: &str) -> String {
    s.status
        .as_ref()
        .and_then(|st| st.agents.iter().find(|c| c.agent_id == id))
        .map(|c| c.name.clone())
        .or_else(|| s.agents.get(id).map(|c| c.agent.name.clone()))
        .unwrap_or_else(|| id.to_string())
}

fn state_color(k: &Kit, state: &str) -> Color {
    match state {
        "running" => k.c.text_accent,
        "needs_input" | "interrupted" => k.c.warning.icon,
        "paused" => k.c.text_muted,
        "error" => k.c.danger.icon,
        "idle" => k.c.success.icon,
        _ => k.c.text_faint,
    }
}

pub fn dot(color: Color) -> El {
    el().size(7.0, 7.0).radius(3.5).fill(color)
}

fn money(usd: f64) -> String {
    if usd < 0.005 { "$0".into() } else { format!("${usd:.2}") }
}

/// A thread's cost, saying how much a subscription covers: "$4.10", "$4.10 sub" (all on a
/// subscription login, API-equivalent), "$0.20 API + $3.90 sub".
fn usage_money(u: &crate::protocol::ThreadUsage) -> String {
    let sub = u.subscription_usd.unwrap_or(0.0).clamp(0.0, u.cost_usd.max(0.0));
    if sub < 0.005 {
        return money(u.cost_usd);
    }
    let api = u.cost_usd - sub;
    if api < 0.005 { format!("{} sub", money(sub)) } else { format!("{} API + {} sub", money(api), money(sub)) }
}

// ---------------------------------------------------------------- sidebar

fn sidebar(s: &App, k: &Kit) -> El {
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
    let mut dispatch = SidebarRow::new("Dispatch")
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
    let agents: Vec<&AgentDigest> = s.status.as_ref().map(|st| st.agents.iter().filter(|c| c.state != "archived").collect()).unwrap_or_default();
    let rows = agents.iter().map(|c| agent_row(s, k, c));
    let section = SidebarSection::new("Agents")
        .key("agents")
        .count(agents.len())
        .collapsed(s.agents_collapsed)
        .on_toggle(|s: &mut App, _| s.agents_collapsed = !s.agents_collapsed)
        .rows(rows);
    // Right-click the section (its header) to restore archived agents.
    let section = crate::menus::with_menu(section.build(k), crate::menus::Target::Agents);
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

fn agent_row(s: &App, k: &Kit, c: &AgentDigest) -> El {
    let id = c.agent_id.clone();
    let headline = if c.digest.headline.is_empty() { "no digest yet".to_string() } else { c.digest.headline.clone() };
    // Open tasks first ("2 running · 3 ready"), then the headline.
    let headline = match crate::tasks::counts_line(&c.task_counts) {
        Some(counts) if c.digest.headline.is_empty() => counts,
        Some(counts) => format!("{counts} · {headline}"),
        None => headline,
    };
    let mut r = SidebarRow::new(c.name.clone())
        .avatar(avatar(&c.name, k))
        .subtitle(headline)
        .height(46.0)
        .selected(s.view == View::Agent(id.clone()))
        .on_select(move |s: &mut App, _| s.select(View::Agent(id.clone())));
    let open = c.digest.needs_you.iter().filter(|i| i.answer.is_none()).count();
    if open > 0 {
        r = r.badge(open.to_string()).status(RowStatus::Attention);
    } else if c.running > 0 {
        r = r.status(RowStatus::Busy);
    } else if c.agent_thread_state == "error" {
        r = r.status(RowStatus::Unread);
    }
    if let Some(live) = crate::deployments::sidebar_icon(k, &c.agent_id, &c.digest.deployments) {
        r = r.trailing(live);
    }
    crate::menus::with_menu(r.build(k).key(format!("nav-{}", c.agent_id)), crate::menus::Target::Agent(c.agent_id.clone()))
}

pub(crate) fn avatar(name: &str, k: &Kit) -> El {
    let initial = name.chars().next().unwrap_or('?').to_uppercase().to_string();
    let hue = name.bytes().fold(0u32, |h, b| h.wrapping_mul(31).wrapping_add(b as u32)) % 360;
    row()
        .size(18.0, 18.0)
        .radius(5.0)
        .center()
        .fill(rune::oklch(0.62, 0.12, hue as f32))
        .child(text(initial).font(k.ty.small_medium).color(Color::WHITE))
}

fn footer(s: &App, k: &Kit) -> El {
    let (color, line) = match &s.link {
        Link::Connected { daemon } => (k.c.success.icon, format!("helmd {}", daemon.version)),
        Link::Connecting { detail } if detail.is_empty() => (k.c.warning.icon, "connecting to helmd…".to_string()),
        Link::Connecting { detail } => (k.c.warning.icon, detail.clone()),
        Link::Stopped => (k.c.text_faint, "helmd is stopped (helm daemon start)".to_string()),
        Link::Failed { error, .. } => (k.c.danger.icon, format!("Could not start helmd: {error}")),
    };
    let mut c = col().key("footer").w_full().gap(4.0).px(10.0).py(8.0).child(
        row()
            .w_full()
            .gap(6.0)
            .center_y()
            .child(dot(color))
            .child(text(line).font(k.ty.small).color(k.c.text_muted).truncate().grow(1.0).shrink())
            .child(
                Button::new("Settings")
                    .variant(if s.view == View::Settings { ButtonVariant::Outline } else { ButtonVariant::GhostMuted })
                    .control_size(ControlSize::Small)
                    .on_press(|s: &mut App| s.open_settings())
                    .build(k)
                    .key("nav-settings"),
            ),
    );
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
    if let Some(st) = &s.status {
        let counts = &st.counts;
        let mut parts = vec![format!("{} running", counts.running)];
        if counts.waiting > 0 {
            parts.push(format!("{} waiting", counts.waiting));
        }
        if counts.needs_input > 0 {
            parts.push(format!("{} need input", counts.needs_input));
        }
        c = c
            .child(text(parts.join(" · ")).font(k.ty.small).color(k.c.text_faint).truncate())
            .child(row().w_full().child(cost_counter(s, k, &st.usage)));
    }
    // No network: one calm line and a retry button; Dispatch and the threads wait and go on by themselves.
    if let Some(offline) = crate::network::footer(s, k) {
        c = c.child(offline);
    }
    // A helmd restart under way: "Restarting helmd: pausing 2 threads", then "…: resuming 2 threads".
    if let Some(p) = s.status.as_ref().and_then(|st| st.daemon.pending_restart.as_ref()) {
        c = c.child(ui::para(
            text(p.line(crate::activity::now_ms()))
                .key("restart-pending")
                .font(k.ty.small)
                .color(k.c.text_faint)
                .help(format!("{} · helm daemon status shows what it waits for; helm daemon restart --cancel cancels it", p.reason)),
        ));
    } else if let Some(n) = s.status.as_ref().map(|st| st.daemon.resuming.len()).filter(|n| *n > 0) {
        c = c.child(ui::para(
            text(format!("Restarting helmd: resuming {n} thread{}", if n == 1 { "" } else { "s" }))
                .key("restart-resuming")
                .font(k.ty.small)
                .color(k.c.text_faint)
                .help("The restart paused these threads at a step boundary; they continue where they stopped"),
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
    c
}

/// The subscription allowance left and the API spend, or the cost without a subscription
/// (`allowance::counter`); a click opens the Costs view.
fn cost_counter(s: &App, k: &Kit, usage: &crate::protocol::ThreadUsage) -> El {
    let counter = crate::allowance::counter(usage, s.known_limits(), crate::activity::now_ms());
    let open = s.view == View::Costs;
    row()
        .key("nav-costs")
        .role("button")
        .label(format!("Cost analysis ({})", counter.text))
        .help(counter.help)
        .min_w(0.0)
        .shrink()
        .focusable(true)
        .cursor(rune::Cursor::Pointer)
        .gap(4.0)
        .center_y()
        .px(5.0)
        .py(1.0)
        .radius(5.0)
        .fill(if open { k.c.surface_raised_hover } else { Color::TRANSPARENT })
        .hover_fill(k.c.surface_raised_hover)
        .on_press(|s: &mut App| s.open_costs())
        .child(text(counter.text).font(k.ty.small_medium).color(if open { k.c.text_base } else { k.c.text_muted }).truncate().shrink())
        .child(text("›").font(k.ty.small).color(k.c.text_faint))
}

// ---------------------------------------------------------------- Dispatch pane

fn dispatch_pane(s: &App, k: &Kit) -> El {
    let mut list = col().key("transcript-items").w_full().gap(14.0).px(28.0).py(20.0);
    let timeline = s.timeline();
    if timeline.is_empty() && s.stream.is_none() {
        list = list.child(empty_dispatch(s, k));
    }
    for (i, entry) in timeline.iter().enumerate() {
        let view = match entry {
            Entry::Item(item) if item.role == "helm" && item.custom_type.as_deref() == Some("helm-answer") => answer_entry(k, &timeline, i, item),
            _ => entry_view(s, k, entry),
        };
        if let Some(e) = view {
            list = list.child(e);
        }
    }
    if let Some(stream) = &s.stream {
        list = list.child(stream_view(k, &stream.text, &stream.thinking, s.tool.as_deref(), Some(s)));
    } else if s.dispatch.busy {
        list = list.child(working(k, s.tool.as_deref()));
    }
    let transcript = col()
        .key("transcript")
        .w_full()
        .grow(1.0)
        .min_h(0.0)
        .scroll(ScrollSpec { stick_bottom: true })
        .scroll_edge_fade(12.0)
        .child(col().w_full().items_center().child(list.max_w(820.0)));
    let mut pane = col().key("dispatch-pane").w_full().h_full().min_h(0.0).child(transcript);
    if let Some(strip) = needs_strip(s, k) {
        pane = pane.child(strip);
    }
    if let Some(strip) = activity_strip(s, k) {
        pane = pane.child(strip);
    }
    pane.child(composer(s, k, "Message Helm — @agent to address one, / for commands"))
}

/// What running threads do now, above the composer: one row each (who, doing now, elapsed and
/// cost); a row opens its thread in the inspector. Absent when nothing runs.
pub(crate) fn activity_strip(s: &App, k: &Kit) -> Option<El> {
    if s.activity.is_empty() {
        return None;
    }
    let now = activity::now_ms();
    // The spinner keeps frames coming, so elapsed times stay current while something runs.
    let head = row()
        .w_full()
        .gap(8.0)
        .center_y()
        .child(Spinner::new().size(10.0).color(k.c.icon_muted).build(k))
        .child(ui::line(text(activity::strip_title(&s.activity)).font(k.ty.small_medium).color(k.c.text_muted)));
    let mut list = col().key("activity").role("group").label("Activity").w_full().gap(2.0).px(12.0).py(8.0).child(head);
    const MAX_ROWS: usize = 5;
    for a in s.activity.iter().take(MAX_ROWS) {
        let id = a.thread_id.clone();
        let selected = s.thread.as_ref().is_some_and(|o| o.id == a.thread_id);
        let doing_color = if a.quiet() { k.c.text_faint } else { k.c.text_base };
        let r = row()
            .key(format!("activity-{}", a.thread_id))
            .role("button")
            .label(format!("Open thread {}", a.label()))
            .focusable(true)
            .w_full()
            .gap(10.0)
            .px(6.0)
            .py(3.0)
            .radius(6.0)
            .center_y()
            .fill(if selected { k.c.surface_raised_hover } else { Color::TRANSPARENT })
            .hover_fill(k.c.surface_raised_hover)
            .on_press(move |s: &mut App| s.open_thread(&id))
            .child(dot(if a.queued() || a.paused() { k.c.text_faint } else { k.c.text_accent }))
            .child(text(a.label()).font(k.ty.small_medium).color(k.c.text_base).truncate().w(150.0).shrink());
        let r = if a.paused() { r.child(Badge::new("paused").variant(BadgeVariant::Subtle).build(k)) } else { r };
        let r = r
            .child(text(if a.paused() { String::new() } else { a.doing.clone() }).font(k.ty.small).color(doing_color).truncate().grow(1.0).shrink())
            .child(text(a.info(now)).font(k.ty.small.mono()).color(k.c.text_faint).truncate().max_w(120.0).shrink());
        list = list.child(r);
    }
    if s.activity.len() > MAX_ROWS {
        list = list.child(text(format!("{} more running", s.activity.len() - MAX_ROWS)).font(k.ty.small).color(k.c.text_faint).px(6.0));
    }
    let boxed = list.max_w(820.0).radius(k.radius.lg).fill(k.c.surface_weak).border(1.0, k.c.border_weak);
    Some(col().w_full().items_center().px(20.0).pt(6.0).child(boxed))
}

/// What agents need from the user, above the composer: one row per item (⚑ open, ✓ answered
/// and waiting for its agent); a row opens the answer panel. Absent when nothing is asked.
fn needs_strip(s: &App, k: &Kit) -> Option<El> {
    let list = needs::entries(s.agent_digests());
    // Nothing open or answered: no strip. ("Sent to …" is a note above the composer, `notice.rs`.)
    if list.is_empty() {
        return None;
    }
    let now = needs::now();
    let open = list.iter().filter(|n| !n.answered()).count();
    let answered = list.len() - open;
    let mut title = Vec::new();
    if open > 0 {
        title.push(format!("{open} need{} you", if open == 1 { "s" } else { "" }));
    }
    if answered > 0 {
        title.push(format!("{answered} answered, waiting for the agent"));
    }
    let head = row()
        .w_full()
        .gap(8.0)
        .center_y()
        .child(text("⚑").font(k.ty.small_medium).color(if open > 0 { k.c.warning.icon } else { k.c.success.icon }))
        .child(text(title.join(" · ")).font(k.ty.small_medium).color(k.c.text_muted).truncate().grow(1.0).shrink())
        .child(ui::line(text(if open > 0 { "click one to answer" } else { "" }).font(k.ty.small).color(k.c.text_faint)));
    let mut c = col().key("needs").role("group").label("Needs you").w_full().gap(2.0).px(12.0).py(8.0).child(head);
    const MAX_ROWS: usize = 4;
    for n in list.iter().take(MAX_ROWS) {
        let (cid, iid) = (n.agent_id.to_string(), n.item.id.clone());
        let selected = s.need.as_ref().is_some_and(|p| p.agent_id == n.agent_id && p.item_id == n.item.id);
        let (mark, ink) = if n.answered() { ("✓", k.c.success.icon) } else { ("⚑", k.c.warning.icon) };
        let right = match n.item.command.as_ref().map(crate::command::phase) {
            Some(crate::command::Phase::Running) => "running".to_string(),
            None if n.answered() => format!("answered: {}", needs::answer_text(n.item)),
            _ => n.state_label(now),
        };
        let verb = if n.item.command.is_some() { "Review the command from" } else { "Answer" };
        let key = format!("need-{}-{}", n.agent_id, n.item.id);
        let link = crate::feed::link_action(s, k, format!("{key}-link"), n.item.link.as_deref());
        let r = row()
            .key(key.clone())
            .role("button")
            .label(format!("{verb} {}: {}", n.agent_name, n.item.text))
            .hover_group()
            .focusable(true)
            .w_full()
            .gap(10.0)
            .px(6.0)
            .py(3.0)
            .radius(6.0)
            .center_y()
            .fill(if selected { k.c.surface_raised_hover } else { Color::TRANSPARENT })
            .hover_fill(k.c.surface_raised_hover)
            .on_press(move |s: &mut App| s.open_need(&cid, &iid))
            .child(text(mark).font(k.ty.small_medium).color(ink))
            .child(text(n.agent_name.to_string()).font(k.ty.small_medium).color(k.c.text_base).truncate().max_w(110.0).shrink())
            .child(
                text(n.item.text.clone())
                    .font(k.ty.small)
                    .color(if n.answered() { k.c.text_faint } else { k.c.text_base })
                    .truncate()
                    .grow(1.0)
                    .shrink(),
            )
            .children(link.map(|l| crate::feed::header_actions(format!("{key}-icons")).child(l)))
            .child(
                text(one_line(&right, 48))
                    .font(k.ty.small)
                    .color(if n.answered() { k.c.success.icon } else { k.c.text_faint })
                    .truncate()
                    .max_w(160.0)
                    .shrink(),
            );
        c = c.child(r);
    }
    if list.len() > MAX_ROWS {
        c = c.child(text(format!("{} more", list.len() - MAX_ROWS)).font(k.ty.small).color(k.c.text_faint).px(6.0));
    }
    let tint = if open > 0 { k.c.warning.icon.alpha(0.45) } else { k.c.border_weak };
    let boxed = c.max_w(820.0).radius(k.radius.lg).fill(k.c.surface_weak).border(1.0, tint);
    Some(col().w_full().items_center().px(20.0).pt(6.0).child(boxed))
}

/// The answer panel (opened by clicking an item): the item in context, its options, a reply
/// field, Send, and links to the agent and the thread. Esc or Close leaves it.
fn need_sheet(s: &App, k: &Kit, layer: &mut Vec<El>) {
    let Some(panel) = &s.need else { return };
    if panel.quiet {
        return;
    }
    let kept = s.command_item(&panel.agent_id, &panel.item_id);
    let Some(item) = kept.as_ref() else {
        // Resolved while open: say so instead of a stale question.
        Dialog::new("need-panel", "Resolved")
            .open(true)
            .fit()
            .width(440.0)
            .description("The agent resolved this item meanwhile.")
            .on_close(|s: &mut App| s.close_need())
            .build(k, layer);
        return;
    };
    let name = agent_name(s, &panel.agent_id);
    let now = needs::now();
    let asked = match activity::elapsed(item.asked_at.as_deref(), now).as_str() {
        "" => String::new(),
        "now" => " · asked just now".into(),
        a => format!(" · asked {a} ago"),
    };
    let mut body = col().gap(10.0).w_full().px(16.0).pb(16.0).shrink();
    if let Some(cmd) = &item.command {
        // A proposed command: its card (Run, Copy, Decline) instead of options and a reply.
        body = body.child(crate::command::card(s, k, "need-command", &panel.agent_id, &name, &item.id, &item.text, cmd));
        let cid = panel.agent_id.clone();
        body = body.child(
            row().w_full().gap(8.0).center_y().child(
                Button::new(format!("Go to {name}"))
                    .variant(ButtonVariant::GhostMuted)
                    .control_size(ControlSize::Small)
                    .on_press(move |s: &mut App| s.go_to_need(&cid, None))
                    .build(k)
                    .key("need-go-agent"),
            ),
        );
        Dialog::new("need-panel", format!("⚑ {name} proposes a command"))
            .open(true)
            .fit()
            .width(560.0)
            .description(format!("{}{asked}", item.id))
            .child(body)
            .on_close(|s: &mut App| s.close_need())
            .build(k, layer);
        return;
    }
    body = body.child(text(item.text.clone()).font(k.ty.body_medium).color(k.c.text_strong).wrap_anywhere().selectable(true));
    if let Some(context) = item.context.as_deref().filter(|c| !c.trim().is_empty()) {
        body = body.child(
            col()
                .key("need-context")
                .w_full()
                .shrink()
                .child(links::markdown(context.to_string()).style(crate::feed::compact_markdown(k)).selectable(true).build(k)),
        );
    }
    let mut refs = Vec::new();
    if let Some(t) = &item.thread_id {
        refs.push(format!("thread {t}"));
    }
    if let Some(l) = &item.link {
        refs.push(l.clone());
    }
    if !refs.is_empty() {
        body = body.child(text(refs.join(" · ")).font(k.ty.small.mono()).color(k.c.text_faint).wrap_anywhere().selectable(true));
    }
    if item.answer.is_some() {
        body = body.child(
            text(format!(
                "You answered: {}. Waiting for {name} to resolve it; you can answer again.",
                needs::answer_text(item).trim_end_matches('.')
            ))
            .key("need-answered")
            .font(k.ty.small)
            .wrap_anywhere()
            .color(k.c.success.icon),
        );
    }
    for (i, o) in item.options.iter().enumerate() {
        let picked = panel.option.as_deref() == Some(o.label.as_str());
        let label = o.label.clone();
        let mut choice = row()
            .key(format!("need-option-{i}"))
            .role("button")
            .label(format!("Pick {}", o.label))
            .focusable(true)
            .w_full()
            .gap(10.0)
            .px(12.0)
            .py(8.0)
            .shrink()
            .radius(8.0)
            .border(1.0, if picked { k.c.text_accent } else { k.c.border_weak })
            .fill(if picked { k.c.surface_raised_hover } else { k.c.surface_raised_base })
            .hover_fill(k.c.surface_raised_hover)
            .on_press(move |s: &mut App| {
                if let Some(p) = s.need.as_mut() {
                    p.toggle(&label);
                }
            })
            .child(text(if picked { "●" } else { "○" }).font(k.ty.ui).color(if picked { k.c.text_accent } else { k.c.text_faint }));
        let mut title =
            row().w_full().gap(8.0).center_y().child(text(o.label.clone()).font(k.ty.ui_medium).color(k.c.text_base).wrap_anywhere().shrink());
        if o.recommended {
            title = title.child(Badge::new("Recommended").variant(BadgeVariant::Accent).build(k));
        }
        let mut words = col().gap(2.0).grow(1.0).shrink().child(title);
        if let Some(d) = &o.description {
            words = words.child(text(d.clone()).font(k.ty.small).color(k.c.text_muted).wrap_anywhere());
        }
        choice = choice.child(words);
        body = body.child(choice);
    }
    if needs::allows_text(item) {
        let placeholder = if item.options.is_empty() { "Your answer" } else { "Add a note, or answer in your own words" };
        body = body.child(
            TextArea::new(&panel.text)
                .label("Answer")
                .placeholder(placeholder)
                .width(None)
                .auto_grow(2, 8)
                .on_edit(|s: &mut App| &mut s.need.as_mut().expect("panel open while editing").text)
                .on_submit(|s: &mut App, _: &mut Tx| s.send_need())
                .build(k)
                .key("need-text"),
        );
    }
    if let Some(err) = &panel.error {
        body = body.child(text(err.clone()).key("need-error").font(k.ty.small).color(k.c.danger.icon).wrap_anywhere());
    }
    let (cid, tid) = (panel.agent_id.clone(), item.thread_id.clone());
    let (cid2, tid2) = (cid.clone(), tid.clone());
    let mut actions = row().w_full().gap(8.0).center_y().child(
        Button::new(format!("Go to {name}"))
            .variant(ButtonVariant::GhostMuted)
            .control_size(ControlSize::Small)
            .on_press(move |s: &mut App| s.go_to_need(&cid, None))
            .build(k)
            .key("need-go-agent"),
    );
    actions = actions.children(crate::feed::link_action(s, k, "need-link", item.link.as_deref()));
    if let Some(rt) = item.link.as_deref().and_then(crate::review::parse_link) {
        let iid = item.id.clone();
        actions = actions.child(crate::review::review_button(k, "need-review", move |s: &mut App| {
            s.close_need();
            s.open_review(&rt, Some(iid.clone()));
        }));
    }
    if let Some(source) = item.source.clone() {
        let cid3 = panel.agent_id.clone();
        actions = actions.child(
            Button::new("Open conversation")
                .variant(ButtonVariant::GhostMuted)
                .control_size(ControlSize::Small)
                .icon(&crate::feed::CONVERSATION)
                .help("The agent's conversation, at the turn that asked this")
                .on_press(move |s: &mut App| s.open_need_source(&cid3, &source))
                .build(k)
                .key("need-go-conversation"),
        );
    }
    if tid.is_some() && tid.as_deref() != item.source.as_ref().map(|x| x.thread_id.as_str()) {
        actions = actions.child(
            Button::new("Open thread")
                .variant(ButtonVariant::GhostMuted)
                .control_size(ControlSize::Small)
                .on_press(move |s: &mut App| s.go_to_need(&cid2, tid2.as_deref()))
                .build(k)
                .key("need-go-thread"),
        );
    }
    actions = actions.child(el().grow(1.0)).child(
        Button::new(if panel.sending { "Sending…" } else { "Send answer" })
            .variant(ButtonVariant::Submit)
            .control_size(ControlSize::Small)
            .disabled(!panel.ready(item) || !s.connected())
            .on_press(|s: &mut App| s.send_need())
            .build(k)
            .key("need-send"),
    );
    body = body.child(actions);
    Dialog::new("need-panel", format!("⚑ {name} needs you"))
        .open(true)
        .fit()
        .width(520.0)
        .description(format!("{}{asked}", item.id))
        .child(body)
        .on_close(|s: &mut App| s.close_need())
        .build(k, layer);
}

pub(crate) fn empty_dispatch(s: &App, k: &Kit) -> El {
    let lead = if s.status.as_ref().is_some_and(|st| !st.agents.is_empty()) {
        "Say what you need. Helm sends it to the agent it belongs to, or asks."
    } else {
        "No agents yet. Tell Helm what you want to work on, for example: \"Set up a agent for the docs in ~/code/site\"."
    };
    col()
        .key("empty")
        .w_full()
        .py(64.0)
        .gap(10.0)
        .items_center()
        .child(rune::icon(&WHEEL, 28.0).color(k.c.icon_faint))
        .child(ui::line(text("One thread for many agents").font(k.ty.body_medium).color(k.c.text_base)))
        .child(ui::para(text(lead).font(k.ty.ui).color(k.c.text_muted)).max_w(460.0))
}

fn entry_view(s: &App, k: &Kit, entry: &Entry<'_>) -> Option<El> {
    match entry {
        Entry::Notice(n) => Some(notice_view(s, k, n)),
        Entry::Item(item) => item_view(s, k, item),
    }
}

fn user_bubble(s: &App, k: &Kit, key: String, body: &str, images: &[ImageRef]) -> El {
    let mut c = col().items_end().gap(6.0).max_w(560.0).shrink();
    if !images.is_empty() {
        c = c.child(image_row(s, k, &format!("{key}-img"), images));
    }
    if !body.trim().is_empty() || images.is_empty() {
        c = c.child(
            col()
                .px(14.0)
                .py(9.0)
                .radius(14.0)
                .fill(k.c.surface_raised_base)
                .border(1.0, k.c.border_weak)
                .shrink()
                .child(text(body.to_string()).font(k.ty.body).color(k.c.text_strong).wrap_anywhere().selectable(true)),
        );
    }
    row().key(key).w_full().justify_end().child(c)
}

/// The images of a transcript message: thumbnails (up to 160 points high) that open larger.
fn image_row(s: &App, k: &Kit, key: &str, images: &[ImageRef]) -> El {
    const H: f32 = 120.0;
    let mut r = row().key(key.to_string()).w_full().gap(6.0).flex_wrap().justify_end();
    for (i, img) in images.iter().enumerate() {
        let what = attach::describe(img.name.as_deref(), img.size());
        let w = match img.size() {
            Some((iw, ih)) if ih > 0 => (H * iw as f32 / ih as f32).clamp(48.0, 280.0),
            _ => H,
        };
        let mut tile = el().key(format!("{key}-{i}")).size(w, H).radius(10.0).fill(k.c.surface_weak).border(1.0, k.c.border_weak).help(what.clone());
        match s.media.pixels(img) {
            Some(px) => {
                let r = img.clone();
                tile = tile
                    .pixels_fit(&px, rune::SurfaceFit::Fill)
                    .role("button")
                    .label(format!("Open image {what}"))
                    .focusable(true)
                    .cursor(rune::Cursor::Pointer)
                    .help(format!("{what} · {}", crate::lightbox::ENLARGE))
                    .on_press(move |s: &mut App| s.view_image(&r));
            }
            None => {
                tile = tile.center().child(text(what.to_string()).font(k.ty.small).color(k.c.text_faint).truncate().px(8.0));
            }
        }
        r = r.child(tile);
    }
    r
}

/// "→ Board · part 1 of 2 · addressed · moved from Docs": the routing line's label.
pub(crate) fn route_label(d: &RoutedDetails) -> String {
    let how = match d.step.as_str() {
        "classifier" => match d.confidence {
            Some(p) => format!("{} {:.2}", d.classifier.as_deref().unwrap_or("classifier"), p),
            None => "classifier".into(),
        },
        "escalation" => "Dispatch model".into(),
        "command" => "/to".into(),
        "address" => "addressed".into(),
        "router" if d.guessed => "guessed".into(),
        other => other.to_string(),
    };
    let mut parts = vec![format!("→ {}", d.agent_name)];
    if let Some(split) = &d.split {
        parts.push(format!("part {} of {}", split.index, split.count));
    }
    parts.push(how);
    if d.delivery != "queue" && !d.delivery.is_empty() {
        parts.push(d.delivery.clone());
    }
    if let Some(from) = &d.rerouted_from {
        parts.push(format!("moved from {from}"));
    }
    if !d.images.is_empty() {
        parts.push(if d.images.len() == 1 { "1 image".into() } else { format!("{} images", d.images.len()) });
    }
    parts.join(" · ")
}

/// The tag next to a reply's agent: which part it answers and how many have answered, or catch-up.
pub(crate) fn reply_tag(d: &ReplyDetails) -> Option<String> {
    let mut tags = Vec::new();
    if let Some(split) = &d.split {
        tags.push(format!("part {} of {} · {} of {} replied", split.index, split.count, split.replied, split.count));
    }
    if d.catch_up {
        tags.push("while you were away".to_string());
    }
    if tags.is_empty() { None } else { Some(tags.join(" · ")) }
}

fn route_line(k: &Kit, key: String, d: &RoutedDetails) -> El {
    let mut line = col().key(key).w_full().gap(4.0).items_end().child(ui::line(text(route_label(d)).font(k.ty.small).color(k.c.text_faint)));
    // A part always shows its excerpt: that is how the user sees who got what.
    if d.split.is_some() || d.rerouted || (d.step == "escalation" && d.reworded) {
        line = line.child(
            text(format!("\u{201c}{}\u{201d}", one_line(&d.text, 160))).font(k.ty.small).color(k.c.text_muted).truncate().max_w(560.0).shrink(),
        );
    }
    line
}

fn item_view(s: &App, k: &Kit, item: &DispatchItem) -> Option<El> {
    let key = format!("item-{}", item.entry_id);
    match item.role.as_str() {
        "user" => Some(user_bubble(s, k, key, &item.text, &item.images)),
        "assistant" => assistant_view(s, k, key, item),
        "tool" => {
            if !s.show_tools {
                return None;
            }
            let name = item.tool_name.clone().unwrap_or_else(|| "tool".into());
            let ink = if item.is_error { k.c.danger.icon } else { k.c.text_faint };
            Some(
                col()
                    .key(key)
                    .w_full()
                    .gap(4.0)
                    .px(12.0)
                    .py(8.0)
                    .radius(8.0)
                    .fill(k.c.surface_weak)
                    .child(text(format!("↳ {name}")).font(k.ty.small_medium).color(ink))
                    .child(text(clip(&item.text, 1200)).font(k.ty.small.mono()).color(k.c.text_muted).wrap_anywhere().selectable(true)),
            )
        }
        "helm" => helm_item(s, k, key, item),
        "summary" => Some(text("Earlier conversation was summarized.").key(key).font(k.ty.small.italic()).color(k.c.text_faint)),
        "custom" => Some(text(item.text.clone()).key(key).font(k.ty.small).color(k.c.text_faint)),
        _ => None,
    }
}

fn assistant_view(s: &App, k: &Kit, key: String, item: &DispatchItem) -> Option<El> {
    let tools = item.tool_calls.clone().unwrap_or_default();
    let failed = item.stop_reason.is_some();
    let think = item.thinking.as_deref().filter(|t| !t.trim().is_empty());
    if item.text.is_empty() && !failed && think.is_none() && (!s.show_tools || tools.is_empty()) {
        return None;
    }
    let mut c = col().key(key.clone()).w_full().gap(6.0).child(speaker(k, "Helm", None));
    if let Some(t) = think {
        c = c.child(dispatch_thinking(s, k, &format!("{key}-think"), t, false));
    }
    if !item.text.is_empty() {
        c = c.child(links::markdown(item.text.clone()).selectable(true).code_frame(command_frame(k, None, "Helm")).build(k));
        if let Some(cards) = crate::artifacts::cards(s, k, &key, &item.text) {
            c = c.child(cards);
        }
    }
    if s.show_tools && !tools.is_empty() {
        let mut chips = row().gap(6.0);
        for t in tools {
            chips = chips.child(Badge::new(t).variant(BadgeVariant::Subtle).build(k));
        }
        c = c.child(chips);
    }
    if failed && item.network {
        // A network error: Dispatch answers again once the network is back. A note, not a failure.
        let why = item.error_message.clone().unwrap_or_default();
        c = c.child(
            ui::para(text("No network: Dispatch answers when it is back.").key(format!("{key}-network")).font(k.ty.small).color(k.c.text_faint))
                .help(why),
        );
    } else if failed {
        let why = item.error_message.clone().unwrap_or_else(|| item.stop_reason.clone().unwrap_or_default());
        let label = if item.stop_reason.as_deref() == Some("aborted") { "Stopped.".to_string() } else { format!("The Dispatch model failed: {why}") };
        c = c.child(ui::para(text(label).font(k.ty.small).color(k.c.danger.icon)).selectable(true));
    }
    Some(c)
}

/// Copy and Run above a finished shell code block (`run.rs`); other code blocks as they are.
/// Run opens the block in the terminal, in `project_dir` (else `$HOME`), where it waits for Return.
pub(crate) fn command_frame(k: &Kit, project_dir: Option<String>, from: &str) -> impl Fn(El, &CodeFrame<'_>) -> El + 'static {
    let (k, from) = (k.clone(), from.to_string());
    move |card, cf| {
        let Some(cmd) = (!cf.open).then(|| crate::run::command_of(cf.language, cf.source)).flatten() else {
            return card;
        };
        let copied = cmd.script.clone();
        let copy = Button::new("Copy")
            .icon(&glyphs::COPY)
            .variant(ButtonVariant::Ghost)
            .control_size(ControlSize::Small)
            .help("Copy the command")
            .on_press_tx(move |_: &mut App, tx: &mut Tx| tx.copy(copied.clone()))
            .build(&k)
            .key(format!("code-{}-copy", cf.index));
        let (dir, who) = (project_dir.clone(), from.clone());
        let app = crate::run::terminal_name();
        let run = Button::new("Run")
            .icon(&glyphs::TRIANGLE_RIGHT)
            .variant(ButtonVariant::Ghost)
            .control_size(ControlSize::Small)
            .help(format!("Open in {app}; it runs when you press Return there"))
            .on_press(move |s: &mut App| s.run_command(&cmd, dir.as_deref(), &who))
            .build(&k)
            .key(format!("code-{}-run", cf.index));
        let bar = row().w_full().gap(4.0).center_y().justify_end().child(copy).child(run);
        col().key(format!("code-{}", cf.index)).w_full().gap(2.0).child(bar).child(card)
    }
}

/// A reply's avatar, name and tag; the tag wraps under the name in a narrow window.
fn reply_header(k: &Kit, name: &str, tag: Option<El>) -> El {
    let mut r = row().w_full().gap(8.0).center_y().flex_wrap().child(avatar(name, k)).child(speaker(k, name, None));
    if let Some(t) = tag {
        r = r.child(t);
    }
    r
}

fn speaker(k: &Kit, name: &str, tag: Option<El>) -> El {
    let mut r = row().gap(8.0).center_y().child(ui::line(text(name.to_string()).font(k.ty.small_medium).color(k.c.text_muted)));
    if let Some(t) = tag {
        r = r.child(t);
    }
    r
}

fn helm_item(s: &App, k: &Kit, key: String, item: &DispatchItem) -> Option<El> {
    match item.custom_type.as_deref()? {
        "helm-routed" => {
            let d: RoutedDetails = details(item).unwrap_or_default();
            // A message the router consumed is only in this item: show it as the user's. A split
            // message is in its first part's item; the other parts are routing lines under it.
            let message = match &d.split {
                Some(split) => split.message.clone(),
                None if d.step == "escalation" || d.rerouted => None,
                None => Some(d.text.clone()),
            };
            let Some(message) = message else {
                return Some(route_line(k, key, &d));
            };
            Some(col().key(key.clone()).w_full().gap(4.0).child(user_bubble(s, k, format!("{key}-msg"), &message, &d.images)).child(route_line(
                k,
                format!("{key}-route"),
                &d,
            )))
        }
        "helm-reply" => {
            let d: ReplyDetails = details(item).unwrap_or_default();
            let tag = reply_tag(&d).map(|t| Badge::new(t).variant(BadgeVariant::Subtle).build(k));
            let body = if d.text.is_empty() { item.text.clone() } else { d.text.clone() };
            let artifacts = crate::artifacts::cards(s, k, &key, &body);
            let mut card = col()
                .key(key)
                .w_full()
                .gap(8.0)
                .px(16.0)
                .py(12.0)
                .radius(12.0)
                .fill(k.c.surface_raised_base)
                .border(1.0, k.c.border_weak)
                .child(reply_header(k, &d.agent_name, tag))
                .child(links::markdown(body).selectable(true).code_frame(command_frame(k, s.project_dir_of(&d.agent_id), &d.agent_name)).build(k));
            if let Some(cards) = artifacts {
                card = card.child(cards);
            }
            if let Some(error) = &d.error {
                card = card.child(ui::para(text(format!("Incomplete: the agent's run failed ({error}).")).font(k.ty.small).color(k.c.warning.icon)));
            }
            Some(card)
        }
        "helm-needs-you" => {
            let d: NeedsYouDetails = details(item).unwrap_or_default();
            let card = needs::card(&d, s.needs_live())?;
            Some(needs_card(s, k, key, &d, &card, Vec::new()))
        }
        "helm-answer" => {
            // The answer shows inside its card; this marks when (dispatch_pane hides it right
            // under the card) and scrolls back to the card.
            let d: AnswerDetails = details(item).unwrap_or_default();
            Some(answer_marker(k, key, &d, None))
        }
        "helm-notice" => {
            let d: NoticeDetails = details(item).unwrap_or_default();
            let body = if d.text.is_empty() { item.text.clone() } else { d.text };
            // A thread's lifecycle: its own mark, quiet text; clicking opens the thread.
            if let (Some(lifecycle), Some(thread)) = (d.lifecycle.as_deref(), d.thread_id.clone()) {
                let (mark, ink) = lifecycle_mark(k, lifecycle);
                return Some(
                    row()
                        .key(key)
                        .role("button")
                        .label(format!("Open thread {thread}"))
                        .w_full()
                        .gap(8.0)
                        .on_press(move |s: &mut App| s.open_thread(&thread))
                        .child(text(mark).font(k.ty.small_medium).color(ink))
                        .child(ui::line(text(plain(&body)).font(k.ty.small).color(k.c.text_faint)).grow(1.0)),
                );
            }
            let ink = level_color(k, &d.level);
            Some(
                row()
                    .key(key)
                    .w_full()
                    .gap(8.0)
                    .child(dot(ink).mt(6.0))
                    .child(ui::line(text(plain(&body)).font(k.ty.small).color(k.c.text_muted)).grow(1.0)),
            )
        }
        _ => None,
    }
}

/// The mark and ink of an item (or card) state.
pub(crate) fn state_mark(k: &Kit, state: ItemState) -> (&'static str, Color) {
    match state {
        ItemState::Open => ("•", k.c.text_faint),
        ItemState::Answered => ("✓", k.c.text_accent),
        ItemState::Resolved => ("✓", k.c.success.icon),
        ItemState::Dropped => ("–", k.c.text_faint),
        ItemState::Closed => ("·", k.c.text_faint),
    }
}

/// A `helm-needs-you` card: each item with its state now (`needs::card`). Bordered and loud while
/// something is open; quiet once nothing is. Right of the title, the header icons: one per
/// distinct link of its items (a design doc or a web page, `feed::link_action`), then `acts` (the
/// feed's Fold).
pub(crate) fn needs_card(s: &App, k: &Kit, key: String, d: &NeedsYouDetails, card: &needs::Card, acts: Vec<El>) -> El {
    let open = card.state == ItemState::Open;
    let (head_ink, border) = match card.state {
        ItemState::Open => (k.c.warning.icon, k.c.warning.icon.alpha(0.5)),
        ItemState::Resolved => (k.c.success.icon, k.c.border_weak),
        ItemState::Answered => (k.c.text_accent, k.c.border_weak),
        _ => (k.c.text_faint, k.c.border_weak),
    };
    // A card of proposed commands only: "Ops proposes a command" while one waits.
    let commands_only = card.items.iter().all(|i| d.items.iter().any(|x| x.id == i.id && x.command.is_some()));
    let title = if open && commands_only { format!("{} proposes a command", d.agent_name) } else { card.title.clone() };
    let ink = if open { k.c.text_base } else { k.c.text_muted };
    let mut icons = needs_links(s, k, &key, d, card);
    icons.extend(acts);
    let mut head = row().w_full().gap(8.0).center_y().child(dot(head_ink)).child(ui::line(text(title).font(k.ty.ui_medium).color(ink)).grow(1.0));
    if !icons.is_empty() {
        head = head.child(crate::feed::header_actions(format!("{key}-actions")).children(icons));
    }
    let mut c = col().key(key.clone()).w_full().gap(6.0).px(16.0).py(12.0).radius(12.0).border(1.0, border).hover_group().child(head);
    for item in &card.items {
        // A proposed command draws as its command card, with its state now (`command.rs`).
        let snapshot = d.items.iter().find(|i| i.id == item.id).and_then(|i| i.command.as_ref());
        if let Some(cmd) =
            snapshot.and_then(|snap| crate::command::current(s.agent_digests(), s.needs_history.as_ref(), &d.agent_id, &item.id, Some(snap)))
        {
            c = c.child(crate::command::card(s, k, &format!("{key}-{}", item.id), &d.agent_id, &d.agent_name, &item.id, &item.text, &cmd));
            continue;
        }
        let (mark, ink) = state_mark(k, item.state);
        let waiting = matches!(item.state, ItemState::Open | ItemState::Answered);
        let mut line =
            row().key(format!("{key}-{}", item.id)).w_full().gap(8.0).px(6.0).py(3.0).radius(6.0).child(text(mark).font(k.ty.ui).color(ink)).child(
                text(item.text.clone())
                    .font(k.ty.ui)
                    .color(match item.state {
                        ItemState::Open => k.c.text_base,
                        ItemState::Answered => k.c.text_muted,
                        _ => k.c.text_faint,
                    })
                    .wrap_anywhere()
                    .grow(1.0)
                    .shrink(),
            );
        // Open and answered items open the answer panel (to answer, or to change the answer).
        if waiting {
            let (cid, iid) = (d.agent_id.clone(), item.id.clone());
            line = line
                .role("button")
                .label(format!("Answer: {}", item.text))
                .hover_fill(k.c.surface_raised_hover)
                .on_press(move |s: &mut App| s.open_need(&cid, &iid));
        }
        if let Some(fresh) = item.fresh {
            line = line.child(Badge::new(fresh).variant(BadgeVariant::Accent).build(k));
        }
        if item.state == ItemState::Open {
            let label = if item.options == 0 { "Answer".to_string() } else { format!("{} options", item.options) };
            line = line.child(text(label).font(k.ty.small_medium).color(k.c.text_accent));
        }
        let mut block = col().w_full().gap(2.0).child(line);
        if let Some((before, option, after)) = &item.status {
            let tone = match item.state {
                ItemState::Resolved => k.c.success.icon,
                ItemState::Answered => k.c.text_muted,
                _ => k.c.text_faint,
            };
            let mut status = row().key(format!("{key}-{}-state", item.id)).w_full().pl(28.0).pr(6.0).flex_wrap();
            status = status.child(ui::para(text(before.clone()).font(k.ty.small).color(tone)));
            if !option.is_empty() {
                status = status.child(text(option.clone()).font(k.ty.small_medium).color(k.c.text_base).wrap_anywhere().shrink().selectable(true));
            }
            if !after.is_empty() {
                status = status.child(ui::para(text(after.clone()).font(k.ty.small).color(tone)));
            }
            block = block.child(status);
        }
        c = c.child(block);
    }
    c
}

/// A needs-you card's link icons: one per distinct link of its items, in their order.
fn needs_links(s: &App, k: &Kit, key: &str, d: &NeedsYouDetails, card: &needs::Card) -> Vec<El> {
    let mut seen: Vec<&str> = Vec::new();
    let mut icons = Vec::new();
    for item in &card.items {
        let link = d.items.iter().find(|x| x.id == item.id).and_then(|x| x.link.as_deref()).map(str::trim);
        if let Some(l) = link.filter(|l| !seen.contains(l)) {
            seen.push(l);
            icons.extend(crate::feed::link_action(s, k, format!("{key}-link-{}", item.id), Some(l)));
        }
    }
    icons
}

/// The quiet line a `helm-answer` leaves in the transcript: when the user answered, pointing at
/// the card (`card_key`) that holds the answer; a click scrolls there.
pub(crate) fn answer_marker(k: &Kit, key: String, d: &AnswerDetails, card_key: Option<String>) -> El {
    let said = [d.option.clone().unwrap_or_default(), d.text.as_deref().map(|t| one_line(t, 120)).unwrap_or_default()]
        .into_iter()
        .filter(|t| !t.is_empty())
        .collect::<Vec<_>>()
        .join(" — ");
    let r#where = match d.by.as_deref() {
        Some("helm-dispatch") => " in the terminal",
        Some("helm-cli") => " with helm answer",
        _ => "",
    };
    let label = if said.is_empty() {
        format!("You answered {}{}", d.agent_name, r#where)
    } else {
        format!("You answered {}{}: {said}", d.agent_name, r#where)
    };
    let mut line = row()
        .key(key)
        .w_full()
        .gap(8.0)
        .child(text("↩").font(k.ty.small_medium).color(k.c.success.icon))
        .child(text(label).font(k.ty.small).color(k.c.text_faint).truncate().grow(1.0).shrink())
        .help(format!("⚑ {}", one_line(&d.item_text, 120)));
    if let Some(card) = card_key {
        line = line
            .child(text("⚑ above").font(k.ty.small).color(k.c.text_accent))
            .role("button")
            .label(format!("Show the question: {}", one_line(&d.item_text, 80)))
            .on_press_tx(move |_: &mut App, tx| tx.scroll_center_in("transcript", card.clone()));
    }
    line
}

/// The marker of a `helm-answer` at `index` of the timeline: None when the card holding the
/// answer is right above it (the card says it all), else the marker pointing at that card.
fn answer_entry(k: &Kit, timeline: &[Entry<'_>], index: usize, item: &DispatchItem) -> Option<El> {
    let d: AnswerDetails = details(item).unwrap_or_default();
    let holds = |e: &Entry<'_>| match e {
        Entry::Item(i) if i.custom_type.as_deref() == Some("helm-needs-you") => {
            let c: NeedsYouDetails = details(i).unwrap_or_default();
            c.agent_id == d.agent_id && c.items.iter().any(|n| n.id == d.item_id)
        }
        _ => false,
    };
    let card = timeline[..index].iter().rposition(holds);
    if card.is_some() && card == index.checked_sub(1) {
        return None;
    }
    let card_key = card.and_then(|i| match &timeline[i] {
        Entry::Item(c) => Some(format!("item-{}", c.entry_id)),
        Entry::Notice(_) => None,
    });
    Some(answer_marker(k, format!("item-{}", item.entry_id), &d, card_key))
}

/// The mark of a thread lifecycle notice (Dispatch's renderer uses the same).
pub(crate) fn lifecycle_mark(k: &Kit, lifecycle: &str) -> (&'static str, Color) {
    match lifecycle {
        "started" => ("▸", k.c.text_accent),
        "finished" => ("✓", k.c.success.icon),
        "failed" => ("✗", k.c.warning.icon),
        "asking" => ("?", k.c.warning.icon),
        _ => ("·", k.c.text_faint),
    }
}

pub(crate) fn level_color(k: &Kit, level: &str) -> Color {
    match level {
        "error" => k.c.danger.icon,
        "warning" => k.c.warning.icon,
        _ => k.c.text_faint,
    }
}

fn notice_view(s: &App, k: &Kit, n: &DispatchNotice) -> El {
    let fixed = crate::notice_actions::all_done(s, n);
    let ink = if fixed { k.c.success.icon } else { level_color(k, &n.level) };
    let multi = n.text.contains('\n');
    let body = text(n.text.clone()).font(if multi { k.ty.small.mono() } else { k.ty.small }).color(k.c.text_muted).wrap_anywhere().selectable(true);
    row()
        .key(format!("notice-{}", n.id))
        .w_full()
        .gap(8.0)
        .px(12.0)
        .py(8.0)
        .radius(8.0)
        .fill(k.c.surface_weak)
        .child(dot(ink).mt(5.0))
        .child(col().grow(1.0).shrink().gap(6.0).child(body).children(crate::notice_actions::bar(s, k, &format!("notice-{}", n.id), n)))
}

pub(crate) fn working(k: &Kit, tool: Option<&str>) -> El {
    let label = match tool {
        Some(t) => format!("running {t}…"),
        None => "thinking…".to_string(),
    };
    row()
        .key("working")
        .gap(8.0)
        .center_y()
        .child(Spinner::new().size(12.0).color(k.c.icon_muted).build(k))
        .child(text(label).font(k.ty.small).color(k.c.text_faint))
}

/// A Dispatch reply's thinking as a collapsible block; `default` is its open state until toggled.
fn dispatch_thinking(s: &App, k: &Kit, key: &str, body: &str, default: bool) -> El {
    let expanded = default != s.dispatch_toggled.contains(key);
    let owned = key.to_string();
    crate::thread::thinking_block(k, key, body.trim(), expanded, move |s: &mut App| s.toggle_dispatch_block(&owned))
}

/// The reply Dispatch is streaming. With `transcript` (the Transcript view) its thinking shows as a
/// block, open until the answer starts; without (the feed) only the last line, until the answer starts.
pub(crate) fn stream_view(k: &Kit, body: &str, thinking: &str, tool: Option<&str>, transcript: Option<&App>) -> El {
    let mut c = col().key("stream").w_full().gap(6.0).child(speaker(k, "Helm", None));
    if let Some(s) = transcript {
        if !thinking.trim().is_empty() {
            c = c.child(dispatch_thinking(s, k, "stream-think", thinking, body.is_empty()));
        }
        c = c.child(if body.is_empty() { working(k, tool) } else { links::markdown(body.to_string()).streaming(true).build(k) });
        return c;
    }
    if body.is_empty() {
        let hint = if thinking.is_empty() { None } else { Some(one_line(thinking.lines().last().unwrap_or(""), 120)) };
        c = c.child(working(k, tool));
        if let Some(h) = hint {
            c = c.child(text(h).font(k.ty.small.italic()).color(k.c.text_faint).truncate());
        }
    } else {
        c = c.child(links::markdown(body.to_string()).streaming(true).build(k));
    }
    c
}

pub(crate) fn composer(s: &App, k: &Kit, placeholder: &str) -> El {
    let disabled = !s.connected();
    let field = TextArea::new(&s.draft)
        .label("Message")
        .placeholder(placeholder.to_string())
        .plain()
        .width(None)
        .auto_grow(1, 8)
        .scroll_bar(true)
        .disabled(disabled)
        .on_edit(|s: &mut App| &mut s.draft)
        .on_submit(|s: &mut App, tx: &mut Tx| s.submit(tx))
        .on_key(|s: &mut App, ev, _| s.mention_key(ev))
        .on_input_paste(|s: &mut App, content, _| s.paste(content))
        .build(k)
        .key("composer-field");
    let mut actions = row().w_full().px(10.0).pb(8.0).gap(8.0).center_y();
    if let Some(err) = &s.attachments.error {
        actions = actions.child(text(err.clone()).key("composer-attach-error").font(k.ty.small).color(k.c.warning.icon).grow(1.0).shrink());
    } else if let Some(err) = &s.dispatch_error {
        actions = actions.child(text(err.clone()).key("composer-error").font(k.ty.small).color(k.c.danger.icon).grow(1.0).shrink());
        if s.connected() && s.dispatch.status != "ready" {
            actions = actions.child(
                Button::new("Retry")
                    .variant(ButtonVariant::Ghost)
                    .control_size(ControlSize::Small)
                    .on_press(|s: &mut App| s.retry_dispatch())
                    .build(k)
                    .key("retry"),
            );
        }
    } else if let Some(n) = s.notice.as_ref().filter(|n| n.is_error()) {
        // A failure stays until dismissed (`notice.rs`).
        actions = actions.child(crate::notice::line(k, "composer-notice", n, |s: &mut App| s.dismiss_notice()));
        actions = actions.child(el().grow(1.0));
    } else if let Some(address) = s.mention_address() {
        // A complete leading `@name` or mentions anywhere: where it goes, or that sending creates an agent.
        let (hint, color) = match address {
            Address::Match(name) => (format!("→ {name}"), k.c.text_accent),
            Address::Create(name) => (format!("creates agent “{name}”"), k.c.warning.icon),
            Address::Archived(name) => (format!("@{name} is archived: /agent unarchive it first"), k.c.danger.icon),
            Address::Ambiguous(ids) => (format!("matches {}: Helm will ask which", ids.join(", ")), k.c.warning.icon),
            Address::Several(names) => (format!("mentions {}: Dispatch decides", names.join(", ")), k.c.warning.icon),
        };
        actions = actions.child(text(hint).key("composer-address").font(k.ty.small).color(color).truncate().grow(1.0).shrink());
    } else if let Some(n) = &s.notice {
        // "Sent to Board.": a few seconds, then the usual hint again (`notice.rs`).
        actions = actions.child(crate::notice::line(k, "composer-notice", n, |s: &mut App| s.dismiss_notice()));
        actions = actions.child(el().grow(1.0));
    } else {
        let hint = match &s.view {
            View::Agent(id) => format!("sends /to {id}"),
            View::Dispatch => s.dispatch.status_lines.get("helm-router").cloned().unwrap_or_default(),
            View::AgentSettings(id) => format!("sends /to {id}"),
            View::Settings | View::Costs => String::new(),
        };
        actions = actions.child(text(hint).font(k.ty.small).color(k.c.text_faint).truncate().grow(1.0).shrink());
    }
    if s.dispatch.busy && s.view == View::Dispatch {
        actions = actions.child(
            Button::new("Stop")
                .variant(ButtonVariant::Ghost)
                .control_size(ControlSize::Small)
                .on_press(|s: &mut App| s.abort())
                .build(k)
                .key("composer-stop"),
        );
    }
    let empty = s.draft.text.trim().is_empty() && s.attachments.is_empty();
    actions = actions.child(
        Button::new(if s.sending { "Sending…" } else { "Send" })
            .variant(ButtonVariant::Submit)
            .control_size(ControlSize::Small)
            .disabled(empty || disabled || s.sending)
            .on_press_tx(|s: &mut App, tx| s.submit(tx))
            .build(k)
            .key("composer-send"),
    );
    let mut boxed = col()
        .key("composer")
        .role("group")
        .label("Composer")
        .w_full()
        .max_w(820.0)
        .fill(k.c.surface_raised_base)
        .border(1.0, if s.drop_over { k.c.border_focus } else { k.c.border_base })
        .radius(k.radius.lg);
    if let Some(chips) = attachment_chips(s, k) {
        boxed = boxed.child(chips);
    }
    boxed = boxed.child(field).child(actions);
    // Drop image files anywhere on the composer (Finder, a browser, a screenshot thumbnail).
    col()
        .key("composer-drop")
        .w_full()
        .items_center()
        .px(20.0)
        .pb(16.0)
        .pt(8.0)
        .child(boxed)
        .on_drop_files(|s: &mut App, files, _| s.attach_files(files))
        .accepts_extensions(attach::EXTENSIONS)
        .on_drop_hover(|s: &mut App, over, _| s.drop_over = over)
}

/// The images waiting in the composer: thumbnails above the field, each with a remove button.
fn attachment_chips(s: &App, k: &Kit) -> Option<El> {
    if s.attachments.is_empty() {
        return None;
    }
    let mut r = row().key("composer-attachments").role("list").label("Attached images").w_full().gap(8.0).px(10.0).pt(10.0).flex_wrap();
    for a in &s.attachments.items {
        let key = a.key;
        let what = attach::describe(Some(&a.name), a.pixel_size());
        let thumb = el()
            .key(format!("attachment-{key}-thumb"))
            .size(attach::THUMB, attach::THUMB)
            .radius(8.0)
            .fill(k.c.surface_weak)
            .border(1.0, k.c.border_weak)
            .pixels_fit(&a.thumb, rune::SurfaceFit::Fill)
            .role("button")
            .label(format!("Open image {what}"))
            .focusable(true)
            .cursor(rune::Cursor::Pointer)
            .help(format!("{what} · {} · {}", attach::size_label(a.bytes.len()), crate::lightbox::ENLARGE))
            .on_press(move |s: &mut App| s.view_attachment(key));
        let remove = IconButton::new(&glyphs::CLOSE)
            .variant(IconButtonVariant::GhostMuted)
            .control_size(ControlSize::Small)
            .label(format!("Remove {}", a.name))
            .help("Remove")
            .on_press(move |s: &mut App| s.remove_attachment(key))
            .build(k)
            .key(format!("attachment-{key}-remove"));
        let chip = row()
            .key(format!("attachment-{key}"))
            .role("listitem")
            .max_w(240.0)
            .shrink()
            .gap(6.0)
            .padding(4.0)
            .pr(2.0)
            .radius(10.0)
            .center_y()
            .fill(k.c.surface_weak)
            .border(1.0, k.c.border_weak)
            .child(thumb)
            .child(
                col()
                    .gap(2.0)
                    .w(120.0)
                    .shrink()
                    .child(ui::line(text(a.name.clone()).font(k.ty.small_medium).color(k.c.text_base)))
                    .child(ui::line(text(attach::size_label(a.bytes.len())).font(k.ty.small).color(k.c.text_faint))),
            )
            .child(remove);
        r = r.child(chip);
    }
    Some(r)
}

/// The `@` popup above the Dispatch composer (see `mention.rs`). It takes no focus: the field keeps
/// typing, and its `on_key` moves the highlight, inserts (Tab, Enter) and closes (Esc).
fn mention_popup(s: &App, k: &Kit, layer: &mut Vec<El>) {
    let Some((query, rows)) = s.mention() else { return };
    let active = s.mention_highlight(&query, rows.len());
    let items: Vec<PopupItem> = rows
        .iter()
        .enumerate()
        .map(|(i, r)| {
            let item = PopupItem::new(i.to_string(), r.label.clone()).description(r.description.clone());
            match r.kind {
                RowKind::Agent { .. } => item,
                RowKind::Create { .. } => item.leading(rune::icon(&PLUS, 14.0).color(k.c.warning.icon)),
                RowKind::Archived { .. } => item.leading(dot(k.c.danger.icon)),
            }
        })
        .collect();
    PopupList::new("mentions", "composer")
        .anchored("composer", Side::Top, Align::Start, 6.0)
        .width(460.0)
        .items(items)
        .active(Some(active))
        .label("Agents")
        .on_active(|s: &mut App, i| s.hover_mention(i))
        .on_choose(|s: &mut App, id, _| s.choose_mention(id.parse().unwrap_or(0)))
        .build(k, layer);
}

// ---------------------------------------------------------------- agent pane

fn agent_pane(s: &App, k: &Kit, id: &str) -> El {
    let digest = s.status.as_ref().and_then(|st| st.agents.iter().find(|c| c.agent_id == id));
    let detail = s.agents.get(id);
    let mut body = col().key("agent-body").w_full().max_w(820.0).shrink().gap(20.0).px(28.0).py(20.0);

    let name = agent_name(s, id);
    let settings_id = id.to_string();
    let mut head = col().gap(6.0).child(
        row()
            .w_full()
            .gap(10.0)
            .center_y()
            .flex_wrap()
            .child(avatar(&name, k))
            .child(ui::line(text(name.clone()).font(k.ty.body_medium).color(k.c.text_strong)))
            .child(match detail.and_then(|d| d.agent.alias.clone()) {
                Some(alias) => Badge::new(format!("@{alias}")).variant(BadgeVariant::Subtle).build(k),
                None => el(),
            })
            .child(el().grow(1.0))
            .child(
                Button::new("Settings")
                    .variant(ButtonVariant::Ghost)
                    .control_size(ControlSize::Small)
                    .on_press(move |s: &mut App| s.select(View::AgentSettings(settings_id.clone())))
                    .build(k)
                    .key("agent-settings-open"),
            ),
    );
    if let Some(d) = detail {
        if !d.agent.purpose.is_empty() {
            head = head.child(text(d.agent.purpose.clone()).font(k.ty.ui).color(k.c.text_muted).wrap_anywhere());
        }
        let mut meta = vec![d.agent.model.short()];
        // Which account it runs on, once there is more than one (the picker is in its settings).
        if s.profiles.all().len() > 1 || d.agent.profile.is_some() {
            meta.push(crate::profiles::agent_profile_name(&s.profiles, &d.agent));
        }
        if let Some(dir) = &d.agent.project_dir {
            meta.push(dir.clone());
        }
        meta.push(format!("agent {}", d.thread.state_label()));
        head = head.child(text(meta.join(" · ")).font(k.ty.small).color(k.c.text_faint).wrap_anywhere());
    }
    if let Some(live) = digest.and_then(|c| crate::deployments::chips(k, id, &c.digest.deployments)) {
        head = head.child(live);
    }
    body = body.child(head);
    // The agent's own thread (state, cost, last reply) right under the header: the first thing
    // to read. Threads keep their list at the bottom.
    if let Some(d) = detail {
        body = body.child(col().key("agent-thread").gap(6.0).child(label(k, "Agent thread")).child(thread_row(s, k, &d.thread)));
    }
    if let Some(c) = digest {
        let dg = &c.digest;
        if !dg.headline.is_empty() {
            body = body.child(
                col().gap(4.0).child(label(k, "Headline")).child(text(dg.headline.clone()).font(k.ty.ui).color(k.c.text_base).wrap_anywhere()),
            );
        }
        if let Some(recent) = crate::recent::section(s, k, id) {
            body = body.child(recent);
        }
        body = body.child(needs_list(s, k, id, &dg.needs_you));
        // With tasks (helmd derives "In progress" from them), the Tasks section takes its place.
        if let Some(tasks) = crate::tasks::section(s, k, id) {
            body = body.child(tasks);
        } else {
            body = body.child(digest_list(s, k, id, "In progress", &dg.in_progress, k.c.text_accent, "Nothing in progress."));
        }
        // No "Done" section: finished tasks carry their outcome in the Tasks section, and the
        // digest's done list (outcomes without a task) reaches the pane through Recent work.
    } else if !s.connected() {
        body = body.child(text("Not connected to helmd.").font(k.ty.ui).color(k.c.text_muted));
    }
    if let Some(files) = crate::artifacts::agent_files(s, k, id) {
        body = body.child(files);
    }

    // With tasks, threads are reached through their task rows: the list keeps any
    // thread without a task.
    let tasks = s.tasks.by_agent.get(id);
    let threads: Vec<&Thread> =
        detail.map(|d| d.work_threads.iter().filter(|t| tasks.is_none_or(|ts| !ts.iter().any(|x| x.task.id == t.id))).collect()).unwrap_or_default();
    if !threads.is_empty() {
        let title = format!("Threads ({})", threads.len());
        let mut list = col().key("threads").gap(6.0).child(label(k, &title));
        for t in threads {
            list = list.child(thread_row(s, k, t));
        }
        body = body.child(list);
    }

    let scroll = col()
        .key("agent-scroll")
        .w_full()
        .grow(1.0)
        .min_h(0.0)
        .scroll(ScrollSpec { stick_bottom: false })
        .scroll_edge_fade(12.0)
        .child(col().w_full().items_center().child(body));
    col().key("agent-pane").w_full().h_full().min_h(0.0).child(scroll).child(composer(s, k, &format!("Message {name}")))
}

/// An agent's needs-you items; each opens the answer panel, and the thread chip of an item about
/// a thread opens that thread.
fn needs_list(s: &App, k: &Kit, agent_id: &str, items: &[crate::protocol::DigestItem]) -> El {
    let mut c = col().gap(6.0).child(label(k, "Needs you"));
    if items.is_empty() {
        c = c.child(text("Nothing waits on you.").font(k.ty.ui).color(k.c.text_faint));
    }
    for item in items {
        if let Some(cmd) = &item.command {
            let name = agent_name(s, agent_id);
            c = c.child(crate::command::card(s, k, &format!("agent-need-{}", item.id), agent_id, &name, &item.id, &item.text, cmd));
            continue;
        }
        let (cid, iid) = (agent_id.to_string(), item.id.clone());
        let answered = item.answer.is_some();
        let mut line = row()
            .key(format!("agent-need-{}", item.id))
            .role("button")
            .label(format!("Answer: {}", item.text))
            .focusable(true)
            .w_full()
            .gap(8.0)
            .px(6.0)
            .py(3.0)
            .radius(6.0)
            .hover_fill(k.c.surface_raised_hover)
            .on_press(move |s: &mut App| s.open_need(&cid, &iid))
            .child(dot(if answered { k.c.success.icon } else { k.c.warning.icon }).mt(6.0))
            .child(text(item.text.clone()).font(k.ty.ui).color(k.c.text_base).wrap_anywhere().grow(1.0).shrink());
        // The thread's chip even when a link wins the item's own click (`DigestTarget::of`).
        if let Some(tid) = item.thread_id.as_deref().map(str::trim).filter(|t| !t.is_empty()).map(str::to_string) {
            let name = s.thread_name(agent_id, &tid);
            let target = DigestTarget::Thread(tid.clone());
            line = line.child(
                row()
                    .key(format!("agent-need-thread-{}", item.id))
                    .role("button")
                    .label(format!("Open thread {name}"))
                    .help(format!("Open thread {tid}"))
                    .focusable(true)
                    .cursor(rune::Cursor::Pointer)
                    .px(4.0)
                    .radius(4.0)
                    .hover_fill(k.c.surface_raised_hover)
                    .max_w(180.0)
                    .shrink()
                    .on_press(move |s: &mut App| s.open_digest_item(&target))
                    .child(text(name).font(k.ty.small).color(k.c.text_muted).truncate().shrink()),
            );
        }
        if let Some(l) = crate::feed::link_action(s, k, format!("agent-need-link-{}", item.id), item.link.as_deref()) {
            line = line.hover_group().child(crate::feed::header_actions(format!("agent-need-icons-{}", item.id)).child(l));
        }
        if !answered && let Some(tid) = item.link.as_deref().and_then(crate::review::parse_link) {
            let (iid, key) = (item.id.clone(), format!("agent-need-review-{}", item.id));
            line = line.child(crate::review::review_button(k, key, move |s: &mut App| s.open_review(&tid, Some(iid.clone()))));
        }
        if answered {
            line = line.child(text(format!("answered: {}", one_line(&needs::answer_text(item), 40))).font(k.ty.small).color(k.c.success.icon));
        } else {
            line = line.child(text("Answer").font(k.ty.small_medium).color(k.c.text_accent));
        }
        c = c.child(line);
    }
    c
}

fn label(k: &Kit, t: &str) -> El {
    text(t.to_string()).font(k.ty.small_medium).color(k.c.text_faint)
}

/// In progress (before tasks). An item about a thread opens it on a click; one with only a web link
/// opens that in the browser; the rest are plain lines.
fn digest_list(s: &App, k: &Kit, agent_id: &str, title: &str, items: &[crate::protocol::DigestItem], color: Color, empty: &str) -> El {
    let mut c = col().gap(6.0).child(label(k, title));
    if items.is_empty() && !empty.is_empty() {
        c = c.child(text(empty.to_string()).font(k.ty.ui).color(k.c.text_faint));
    }
    for item in items {
        let mut line = row()
            .key(format!("agent-digest-{}", item.id))
            .w_full()
            .gap(8.0)
            .px(6.0)
            .py(3.0)
            .radius(6.0)
            .child(dot(color).mt(6.0))
            .child(text(item.text.clone()).font(k.ty.ui).color(k.c.text_base).wrap_anywhere().grow(1.0).shrink());
        let Some(target) = DigestTarget::of(item) else {
            c = c.child(line);
            continue;
        };
        let (what, hint) = match &target {
            DigestTarget::Thread(tid) => {
                let name = s.thread_name(agent_id, tid);
                (format!("Open thread {name}"), name)
            }
            DigestTarget::Link(url) => (format!("Open {url}"), format!("{} ↗", link_host(url))),
            DigestTarget::Artifact(t) => {
                let title = s.artifacts.known(t).map_or_else(|| t.id.clone(), |a| a.title.clone());
                (format!("Open artifact {title}"), "artifact".to_string())
            }
            DigestTarget::Review(tid) => (format!("Review {}", s.thread_name(agent_id, tid)), "review".to_string()),
        };
        line = line
            .role("button")
            .label(format!("{what}: {}", item.text))
            .focusable(true)
            .cursor(rune::Cursor::Pointer)
            .hover_fill(k.c.surface_raised_hover)
            .on_press(move |s: &mut App| s.open_digest_item(&target))
            .child(text(hint).font(k.ty.small).color(k.c.text_muted).truncate().max_w(180.0).shrink());
        c = c.child(line);
    }
    c
}

/// `https://github.com/a/b/pull/3` → `github.com`.
fn link_host(url: &str) -> &str {
    let rest = url.split_once("://").map_or(url, |(_, r)| r);
    rest.split(['/', '?', '#']).next().unwrap_or(rest)
}

fn thread_row(s: &App, k: &Kit, t: &Thread) -> El {
    let id = t.id.clone();
    let selected = s.thread.as_ref().is_some_and(|o| o.id == t.id);
    let mut title = row()
        .gap(8.0)
        .center_y()
        .child(dot(if (t.paused_for_restart.is_some() || t.waiting_for_network.is_some()) && t.state == "interrupted" {
            k.c.text_faint
        } else {
            state_color(k, &t.state)
        }))
        .child(ui::line(text(t.name.clone()).font(k.ty.ui_medium).color(k.c.text_base)));
    if t.role == "agent" {
        title = title.child(Badge::new("agent").variant(BadgeVariant::Subtle).build(k));
    }
    if t.state == "paused" {
        title = title.child(Badge::new("paused").variant(BadgeVariant::Subtle).build(k).key(format!("paused-{}", t.id)));
    }
    title = title
        .child(el().grow(1.0))
        .child(ui::line(text(format!("{} · {}", t.state_label(), usage_money(&t.usage))).font(k.ty.small).color(k.c.text_faint)));
    let sub = t.needs.clone().or_else(|| t.error.clone()).or_else(|| t.last_reply.clone()).or_else(|| t.task.clone()).unwrap_or_default();
    let mut c = col()
        .key(format!("thread-{}", t.id))
        .role("button")
        .label(format!("Open thread {}", t.name))
        .focusable(true)
        .w_full()
        .gap(3.0)
        .px(12.0)
        .py(9.0)
        .radius(10.0)
        .fill(if selected { k.c.surface_raised_hover } else { k.c.surface_raised_base })
        .hover_fill(k.c.surface_raised_hover)
        .border(1.0, k.c.border_weak)
        .on_press(move |s: &mut App| s.open_thread(&id))
        .child(title);
    if !sub.is_empty() {
        c = c.child(text(one_line(&sub, 200)).font(k.ty.small).color(k.c.text_muted).truncate());
    }
    let mut meta = vec![t.id.clone(), t.model.short()];
    if let Some(w) = &t.worktree {
        meta.push(w.branch.clone());
    }
    if let Some(kind) = &t.kind {
        meta.push(kind.clone());
    }
    let meta = text(meta.join(" · ")).font(k.ty.small.mono()).color(k.c.text_faint).truncate();
    // A finished branch can be reviewed from its row (guided review, `review.rs`).
    if t.worktree.is_some() && t.role == "thread" && t.state != "running" {
        let rid = t.id.clone();
        let review = crate::review::review_button(k, format!("thread-review-{}", t.id), move |s: &mut App| s.open_review(&rid, None));
        return c.child(row().w_full().gap(8.0).center_y().child(meta.grow(1.0).shrink()).child(review));
    }
    c.child(meta)
}

// ---------------------------------------------------------------- inspector

fn inspector(s: &App, k: &Kit, cx: &Cx<App>) -> El {
    if let Some(r) = &s.review {
        return crate::review::panel(s, k, r);
    }
    if let Some(p) = &s.artifacts.panel {
        return crate::artifacts::panel(s, k, cx, p);
    }
    let Some(open) = &s.thread else {
        return col().key("inspector-empty").w_full().padding(16.0).child(text("Pick a thread to read it.").font(k.ty.ui).color(k.c.text_faint));
    };
    let thread = open.read.as_ref().map(|r| &r.thread);
    let title = thread.map_or(open.id.clone(), |t| t.name.clone());
    let mut head = row().w_full().gap(8.0).center_y().child(text(title).font(k.ty.ui_medium).color(k.c.text_base).truncate().grow(1.0).shrink());
    if let Some(t) = thread
        && t.state == "paused"
    {
        let id = t.id.clone();
        let why = if t.pause.as_ref().is_some_and(|p| p.reason == "restart") { "Paused for a helmd restart" } else { "You paused it" };
        head = head.child(Badge::new("paused").variant(BadgeVariant::Subtle).build(k).key("thread-paused").help(why)).child(
            Button::new("Resume")
                .variant(ButtonVariant::Ghost)
                .control_size(ControlSize::Small)
                .on_press(move |s: &mut App| s.resume_thread(&id))
                .build(k)
                .key("thread-resume"),
        );
    } else if let Some(t) = thread
        && matches!(t.state.as_str(), "running" | "idle")
        && t.held_by.is_none()
    {
        let id = t.id.clone();
        let pausing = t.pause.is_some();
        head = head.child(
            Button::new(if pausing { "Pausing…" } else { "Pause" })
                .variant(ButtonVariant::Ghost)
                .control_size(ControlSize::Small)
                .disabled(pausing)
                .on_press(move |s: &mut App| s.pause_thread(&id))
                .build(k)
                .key("thread-pause"),
        );
    }
    if let Some(t) = thread
        && t.state == "running"
    {
        let id = t.id.clone();
        head = head.child(
            Button::new("Stop")
                .variant(ButtonVariant::Ghost)
                .control_size(ControlSize::Small)
                .on_press(move |s: &mut App| s.stop_thread(&id))
                .build(k)
                .key("thread-stop"),
        );
    }
    if let Some(t) = thread
        && t.state == "interrupted"
        && t.waiting_for_network.is_some()
    {
        let id = t.id.clone();
        let checking = s.network_retry.checking;
        head = head.child(
            Button::new(if checking { "Checking…" } else { "Retry now" })
                .variant(ButtonVariant::Ghost)
                .control_size(ControlSize::Small)
                .disabled(checking)
                .on_press(move |s: &mut App| s.retry_network(Some(id.clone())))
                .build(k)
                .key("thread-network-retry"),
        );
    }
    if let Some(t) = thread
        && t.worktree.is_some()
        && t.role == "thread"
    {
        let id = t.id.clone();
        head = head.child(crate::review::review_button(k, "thread-review", move |s: &mut App| s.open_review(&id, None)));
    }
    head = head.child(
        IconButton::new(&glyphs::CLOSE)
            .variant(IconButtonVariant::GhostMuted)
            .label("Close thread")
            .on_press(|s: &mut App| s.close_thread())
            .build(k)
            .key("thread-close"),
    );
    let running = thread.is_some_and(|t| t.state == "running");
    let role = thread.map_or("", |t| t.role.as_str());
    let mut meta = col().key("thread-meta").w_full().gap(2.0).px(12.0).pb(8.0);
    if let Some(t) = thread {
        let state = format!("{} · {} · {} turns · {}", t.state_label(), t.model.short(), t.usage.turns, usage_money(&t.usage));
        meta = meta.child(ui::para(text(state).font(k.ty.small).color(k.c.text_faint)));
        if let Some(w) = &t.worktree {
            meta = meta.child(ui::para(text(format!("{}  ({})", w.path, w.branch)).font(k.ty.small.mono()).color(k.c.text_faint)));
        }
        if let Some(files) = crate::artifacts::thread_files(s, k, &t.agent_id, &t.id) {
            meta = meta.child(files.mt(4.0));
        }
    }
    let body = thread::transcript(s, k, open, s.activity_of(&open.id), running, role);
    let scrolled_up = open.scrolled_up.clone();
    let len = open.read.as_ref().and_then(|r| r.transcript.as_ref()).map_or(0, |t| t.items.len());
    let mut pane = col().key("inspector").w_full().h_full().min_h(0.0).child(head.px(12.0).py(8.0)).child(meta).child(
        col()
            .key("thread-transcript")
            .w_full()
            .grow(1.0)
            .min_h(0.0)
            .scroll(ScrollSpec { stick_bottom: true })
            .scroll_anchor()
            .on_scroll_offset(move |p: ScrollPos| scrolled_up.set(p.offset[1] < p.max[1] - 24.0))
            .child(body),
    );
    if thread::show_pill(open.scrolled_up.get(), open.seen, len) {
        pane = pane.child(
            row().w_full().justify_center().py(8.0).child(
                Button::new("↓ New activity")
                    .variant(ButtonVariant::Contrast)
                    .control_size(ControlSize::Small)
                    .on_press_tx(|s: &mut App, tx| s.jump_to_latest(tx))
                    .build(k)
                    .key("thread-new-activity"),
            ),
        );
    }
    pane
}

// ---------------------------------------------------------------- dialogs

fn dialog_sheet(s: &App, k: &Kit, d: &DispatchDialog, layer: &mut Vec<El>) {
    let mut body = col().gap(8.0).w_full().px(16.0).pb(16.0);
    match d.method.as_str() {
        "select" => {
            for (i, option) in d.options.clone().unwrap_or_default().into_iter().enumerate() {
                let dialog = d.clone();
                let value = option.clone();
                body = body.child(
                    Button::new(option)
                        .variant(ButtonVariant::Outline)
                        .on_press(move |s: &mut App| s.answer(&dialog, json!({ "value": value })))
                        .build(k)
                        .key(format!("dialog-option-{i}")),
                );
            }
        }
        "confirm" => {
            let (yes, no) = (d.clone(), d.clone());
            body = body.child(
                row()
                    .gap(8.0)
                    .justify_end()
                    .child(
                        Button::new("Cancel")
                            .variant(ButtonVariant::Ghost)
                            .on_press(move |s: &mut App| s.answer(&no, json!({ "confirmed": false })))
                            .build(k)
                            .key("dialog-no"),
                    )
                    .child(
                        Button::new("Confirm")
                            .variant(ButtonVariant::Contrast)
                            .on_press(move |s: &mut App| s.answer(&yes, json!({ "confirmed": true })))
                            .build(k)
                            .key("dialog-yes"),
                    ),
            );
        }
        _ => {
            let ok = d.clone();
            let submit = d.clone();
            let field = if d.method == "editor" {
                TextArea::new(&s.dialog_edit).label(d.title.clone()).width(None).auto_grow(3, 12).on_edit(|s: &mut App| &mut s.dialog_edit).build(k)
            } else {
                TextInput::new(&s.dialog_edit)
                    .label(d.title.clone())
                    .placeholder(d.placeholder.clone().unwrap_or_default())
                    .width(None)
                    .on_edit(|s: &mut App| &mut s.dialog_edit)
                    .on_submit(move |s: &mut App, _: &mut Tx| {
                        let value = s.dialog_edit.text.clone();
                        s.answer(&submit, json!({ "value": value }));
                    })
                    .build(k)
            };
            body = body.child(field.key("dialog-field")).child(
                row().gap(8.0).justify_end().child(
                    Button::new("OK")
                        .variant(ButtonVariant::Contrast)
                        .on_press(move |s: &mut App| {
                            let value = s.dialog_edit.text.clone();
                            s.answer(&ok, json!({ "value": value }));
                        })
                        .build(k)
                        .key("dialog-ok"),
                ),
            );
        }
    }
    let cancel = d.clone();
    let mut dialog = Dialog::new(format!("dialog-{}", d.id), d.title.clone())
        .open(true)
        .fit()
        .width(420.0)
        .child(body)
        .on_close(move |s: &mut App| s.answer(&cancel, json!({ "cancelled": true })));
    if let Some(message) = &d.message {
        dialog = dialog.description(message.clone());
    }
    dialog.build(k, layer);
}

// ---------------------------------------------------------------- text helpers

pub(crate) fn one_line(t: &str, max: usize) -> String {
    let flat: String = t.split_whitespace().collect::<Vec<_>>().join(" ");
    clip(&flat, max)
}

fn clip(t: &str, max: usize) -> String {
    if t.chars().count() <= max {
        return t.to_string();
    }
    let mut s: String = t.chars().take(max.saturating_sub(1)).collect();
    s.push('…');
    s
}

#[cfg(test)]
mod tests {
    #[test]
    fn thread_cost_says_what_a_subscription_covers() {
        let u =
            |cost_usd, subscription_usd| crate::protocol::ThreadUsage { cost_usd, subscription_usd: Some(subscription_usd), ..Default::default() };
        assert_eq!(super::usage_money(&u(4.1, 0.0)), "$4.10");
        assert_eq!(super::usage_money(&u(4.1, 4.1)), "$4.10 sub");
        assert_eq!(super::usage_money(&u(4.1, 3.9)), "$0.20 API + $3.90 sub");
    }

    #[test]
    fn one_line_flattens_and_clips_with_an_ellipsis() {
        let t = "a  b\n\nc ".repeat(100);
        let s = super::one_line(&t, 20);
        assert_eq!(s.chars().count(), 20);
        assert!(s.ends_with('…') && !s.contains('\n') && !s.contains("  "));
        assert_eq!(super::one_line("short  text", 20), "short text");
    }

    use super::*;

    #[test]
    fn needs_strip_is_absent_when_nothing_needs_the_user() {
        let s = App::default();
        let k = rune_theme_opencode::kit(false);
        assert!(needs_strip(&s, k).is_none());
    }

    #[test]
    fn emptied_needs_you_item_renders_nothing() {
        let s = App::default();
        let k = rune_theme_opencode::kit(false);
        let item: DispatchItem = serde_json::from_value(serde_json::json!({
            "entryId": "e1", "timestamp": "2026-11-24T17:34:01Z", "role": "helm", "customType": "helm-needs-you",
            "text": "Board needs nothing from you now",
            "details": { "agentId": "c1", "agentName": "Board", "items": [], "added": [], "changed": [] }
        }))
        .unwrap();
        assert!(item_view(&s, k, &item).is_none());
    }

    fn helm(id: &str, t: &str, kind: &str, details: serde_json::Value) -> DispatchItem {
        serde_json::from_value(
            serde_json::json!({ "entryId": id, "timestamp": t, "role": "helm", "customType": kind, "text": "", "details": details }),
        )
        .unwrap()
    }

    #[test]
    fn needs_cards_draw_in_every_state() {
        let mut s = App::default();
        crate::sample::cards(&mut s);
        let k = rune_theme_opencode::kit(false);
        for item in s.items.iter().filter(|i| i.custom_type.as_deref() == Some("helm-needs-you")) {
            assert!(item_view(&s, k, item).is_some(), "{}", item.entry_id);
        }
        let live = s.needs_live();
        let states: Vec<ItemState> = s
            .items
            .iter()
            .filter(|i| i.custom_type.as_deref() == Some("helm-needs-you"))
            .map(|i| needs::card(&details(i).unwrap_or_default(), live).unwrap().state)
            .collect();
        assert_eq!(states, [ItemState::Resolved, ItemState::Answered, ItemState::Dropped, ItemState::Open]);
    }

    #[test]
    fn the_answer_line_hides_under_its_card_and_points_back_up_otherwise() {
        let k = rune_theme_opencode::kit(false);
        let card = helm(
            "c",
            "2026-11-24T17:30:00Z",
            "helm-needs-you",
            serde_json::json!({ "agentId": "helm", "agentName": "Helm", "items": [{ "id": "m", "text": "Merge?" }] }),
        );
        let answer = helm(
            "a",
            "2026-11-24T17:31:00Z",
            "helm-answer",
            serde_json::json!({ "agentId": "helm", "agentName": "Helm", "itemId": "m", "itemText": "Merge?", "option": "Merge" }),
        );
        let between: DispatchItem =
            serde_json::from_value(serde_json::json!({ "entryId": "u", "timestamp": "2026-11-24T17:30:30Z", "role": "user", "text": "hi" })).unwrap();
        let adjacent = [Entry::Item(&card), Entry::Item(&answer)];
        assert!(answer_entry(k, &adjacent, 1, &answer).is_none(), "right under its card: the card says it");
        let apart = [Entry::Item(&card), Entry::Item(&between), Entry::Item(&answer)];
        assert!(answer_entry(k, &apart, 2, &answer).is_some(), "further down: a one-line marker");
        let alone = [Entry::Item(&answer)];
        assert!(answer_entry(k, &alone, 0, &answer).is_some(), "no card (scrolled out of the read): still marked");
    }

    #[test]
    fn split_parts_label_their_lines_and_replies() {
        let routed = |details: serde_json::Value| -> RoutedDetails { serde_json::from_value(details).unwrap() };
        let first = routed(serde_json::json!({ "text": "fix the wrap.", "agentName": "Board", "step": "address", "delivery": "queue",
            "split": { "index": 1, "count": 2, "message": "@board fix the wrap. @docs note it." } }));
        assert_eq!(route_label(&first), "→ Board · part 1 of 2 · addressed");
        let moved = routed(serde_json::json!({ "text": "note it.", "agentName": "Ops", "step": "command", "delivery": "steer",
            "rerouted": true, "reroutedFrom": "Docs", "split": { "index": 2, "count": 2 } }));
        assert_eq!(route_label(&moved), "→ Ops · part 2 of 2 · /to · steer · moved from Docs");
        let single = routed(serde_json::json!({ "text": "x", "agentName": "Board", "step": "address", "delivery": "queue" }));
        assert_eq!(route_label(&single), "→ Board · addressed");

        let reply = |details: serde_json::Value| -> ReplyDetails { serde_json::from_value(details).unwrap() };
        assert_eq!(
            reply_tag(&reply(serde_json::json!({ "agentName": "Docs", "split": { "index": 2, "count": 2, "replied": 1 } }))).as_deref(),
            Some("part 2 of 2 · 1 of 2 replied")
        );
        assert_eq!(reply_tag(&reply(serde_json::json!({ "agentName": "Docs", "catchUp": true }))).as_deref(), Some("while you were away"));
        assert_eq!(reply_tag(&reply(serde_json::json!({ "agentName": "Docs" }))), None);
    }
}
