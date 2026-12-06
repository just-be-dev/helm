//! The sidebar: Dispatch, each agent's row, and the footer (helmd's state, costs, tools).

use crate::client::Link;
use crate::needs;
use crate::protocol::AgentDigest;
use crate::state::{App, View};
use crate::ui;
use crate::view::CHAT;
use crate::view::dot;
use rune::{Color, El, col, row, text};
use rune_kit::shell::{RowStatus, Sidebar, SidebarRow, SidebarSection};
use rune_kit::{Button, ButtonVariant, ControlSize, Kit};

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
