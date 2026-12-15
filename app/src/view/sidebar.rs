//! The sidebar: Orchestrator, each agent's row, and the footer (helmd's state, costs, tools).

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
    let agents: Vec<&AgentDigest> = s.status.as_ref().map(|st| st.agents.iter().filter(|c| c.state != "archived").collect()).unwrap_or_default();
    let rows = agents.iter().map(|c| agent_row(s, k, c));
    let section = SidebarSection::new("Captains")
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
        .avatar(crate::avatar::avatar_in(crate::avatar::style(), &c.name, &c.agent_id, 18.0, k))
        .subtitle(headline)
        .height(46.0)
        .selected(s.view == View::Agent(id.clone()))
        .on_select(move |s: &mut App, _| s.select(View::Agent(id.clone())));
    let open = c.digest.needs_you.iter().filter(|i| crate::needs::waits(i)).count();
    if open > 0 {
        r = r.badge(open.to_string()).status(RowStatus::Attention);
    } else if c.running > 0 {
        r = r.status(RowStatus::Busy);
    } else if c.agent_thread_state == "error" {
        r = r.status(RowStatus::Unread);
    }
    let live = crate::deployments::sidebar_icon(k, &c.agent_id, &c.digest.deployments);
    match (crate::lease::row_holder(s, k, &c.agent_id), live) {
        (Some(h), Some(live)) => r = r.trailing(row().gap(6.0).center_y().child(h).child(live)),
        (Some(h), None) => r = r.trailing(h),
        (None, Some(live)) => r = r.trailing(live),
        (None, None) => {}
    }
    crate::menus::with_menu(r.build(k).key(format!("nav-{}", c.agent_id)), crate::menus::Target::Agent(c.agent_id.clone()))
}

pub(crate) fn avatar(s: &App, name: &str, k: &Kit) -> El {
    crate::avatar::avatar(s, name, 18.0, k)
}

fn footer(s: &App, k: &Kit) -> El {
    let (color, line) = match &s.link {
        Link::Connected { daemon } => (k.c.success.icon, format!("helmd {}", daemon.version)),
        Link::Connecting { detail } if detail.is_empty() => (k.c.warning.icon, "connecting to helmd…".to_string()),
        Link::Connecting { detail } => (k.c.warning.icon, detail.clone()),
        Link::Stopped => (k.c.text_faint, "helmd is stopped (helm daemon start)".to_string()),
        Link::Failed { error, .. } => (k.c.danger.icon, format!("Could not start helmd: {error}")),
    };
    let connected = matches!(s.link, Link::Connected { .. });
    // helmd's state folds into a dot while all is well (its version and the thread counts in the
    // hover; Orchestrator shows what runs); any other state says so in words.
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
    let mut status =
        row().w_full().gap(6.0).center_y().child(row().key("helmd-status").size(13.0, 18.0).center().help(daemon_help).child(dot(color)));
    if !connected {
        status = status.child(text(line).font(k.ty.small).color(k.c.text_muted).truncate().grow(1.0).shrink());
    } else {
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
        status = status.child(row().grow(1.0).shrink().min_w(0.0).children(warn));
    }
    let mut c = col().key("footer").w_full().gap(6.0).px(10.0).pt(6.0).pb(8.0).child(
        status.child(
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
    // No network: one calm line and a retry button; Orchestrator and the threads wait and go on by themselves.
    if let Some(offline) = crate::network::footer(s, k) {
        c = c.child(offline);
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
