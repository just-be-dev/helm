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
    let mut dispatch = SidebarRow::new("Orchestrator")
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
                .help("Another profile's Claude allowance is nearly spent; the hover on the usage below has every profile")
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
    let g = crate::allowance::glance(s.known_limits(), s.costs.personal_usd, now, crate::feed::local_offset());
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
    let mut head =
        row().w_full().gap(6.0).center_y().child(text(line).key("usage-line").font(k.ty.small_medium).color(tone).truncate().grow(1.0).shrink());
    if let Some(spend) = g.spend {
        head = head.child(
            row()
                .key("usage-spend")
                .gap(3.0)
                .center_y()
                .child(text(spend).font(mono).color(if open { k.c.text_base } else { k.c.text_muted }))
                .child(text(crate::allowance::SPEND_LABEL).font(mono).color(k.c.text_faint)),
        );
    }
    let mut c = col()
        .key("nav-costs")
        .role("button")
        .label(label)
        .help(g.help)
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
        .child(head);
    if let Some(p) = &g.pace {
        let w = (width - BAR_INSET).max(40.0);
        let shape = dither_bar(w, p.used / 100.0, p.elapsed, ink, k.c.text_faint, tone);
        c = c.child(rune::canvas(shape).key("usage-bar").w_full().h(BAR_H));
    }
    c
}

/// The pace bar's height: four rows of dots and the tick above and below them.
const BAR_H: f32 = 12.0;
const ROWS: usize = 4;
/// Dot pitch and size, in points.
const PITCH: f32 = 2.0;
const DOT: f32 = 1.5;
/// The 4×4 ordered-dither (Bayer) thresholds, 0–15.
const BAYER: [[u8; 4]; 4] = [[0, 8, 2, 10], [12, 4, 14, 6], [3, 11, 1, 9], [15, 7, 13, 5]];

/// Whether the dot at column `x`, row `y` is on at `density` (0–1).
fn dithered(x: usize, y: usize, density: f32) -> bool {
    density > (BAYER[y % 4][x % 4] as f32 + 0.5) / 16.0
}

/// The pace bar, `w` points wide: the used share (0–1) in ordered-dither dots of `ink`, denser
/// toward its edge, the rest a sparse dotted track, and a tick in `tick` at the share of the
/// window gone. Drawn as shapes (no image), stretched to the element's width.
fn dither_bar(w: f32, used: f64, elapsed: Option<f64>, ink: Color, track: Color, tick: Color) -> rune::Shape {
    let cols = ((w / PITCH).floor() as usize).max(1);
    let lit = ((used.clamp(0.0, 1.0) * cols as f64).round() as usize).min(cols);
    let mut on = rune::Path::new();
    let mut off = rune::Path::new();
    for y in 0..ROWS {
        let top = 2.0 + y as f32 * PITCH;
        for x in 0..cols {
            let (path, density) = if x < lit {
                // From half dense at the start to solid at the edge.
                (&mut on, 0.5 + 0.5 * (x + 1) as f32 / lit as f32)
            } else {
                (&mut off, 0.25)
            };
            if dithered(x, y, density) {
                let l = x as f32 * PITCH;
                *path = std::mem::take(path).move_to([l, top]).line_to([l + DOT, top]).line_to([l + DOT, top + DOT]).line_to([l, top + DOT]).close();
            }
        }
    }
    let mut shape = rune::Shape::new().fill_path(&off, track.alpha(0.6)).fill_path(&on, ink);
    if let Some(e) = elapsed {
        let x = (e.clamp(0.0, 1.0) as f32 * cols as f32 * PITCH).clamp(0.5, cols as f32 * PITCH - 0.5);
        shape = shape.line([x, 0.0], [x, BAR_H], 1.0, rune::LineCap::Butt, tick);
    }
    shape.view_box(cols as f32 * PITCH, BAR_H)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_dither_fills_at_its_density() {
        let count = |d: f32| (0..4).flat_map(|y| (0..4).map(move |x| (x, y))).filter(|&(x, y)| dithered(x, y, d)).count();
        assert_eq!((count(0.0), count(0.25), count(0.5), count(1.0)), (0, 4, 8, 16));
    }
}
