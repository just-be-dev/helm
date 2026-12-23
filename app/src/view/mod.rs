//! The window: rune-kit's shell (sidebar, main pane, inspector) in the OpenCode theme.
//!
//! - Sidebar: Orchestrator, then each agent (state, headline, needs-you count); helmd's state below.
//! - Main: the Orchestrator transcript and composer, or an agent's digest and threads.
//! - Inspector: a thread's transcript, an artifact or a review; beside the main pane, or in its
//!   place when the window has no room for both (`fit.rs`).

use crate::state::{App, View};
use crate::view::agent::agent_pane;
use crate::view::dialogs::dialog_sheet;
use crate::view::dispatch::dispatch_pane;
use crate::view::dispatch::need_sheet;
use crate::view::dispatch::{mention_popup, path_popup};
use crate::view::inspector::{inspector, side_panel, thread_full};
use crate::view::sidebar::sidebar;
use rune::{Color, Cx, El, Icon, Tx, col, el};
use rune_kit::shell::{SidebarToggle, SplitView, Toolbar};
use rune_kit::{ControlSize, IconButton, IconButtonVariant, Kit};

mod agent;
mod dialogs;
mod dispatch;
mod fit;
mod inspector;
pub(crate) mod sidebar;
mod text;
mod usage_card;

pub(crate) use dispatch::{
    activity_strip, command_frame, composer, drop_target, empty_dispatch, level_color, lifecycle_mark, needs_card, pick_items, quiet_line, reply_tag,
    route_label, state_mark, stream_view, working,
};
pub(crate) use fit::{pane_in_place, pane_width};
pub(crate) use inspector::THREAD_SCROLL;
pub(crate) use sidebar::avatar;
pub(crate) use text::one_line;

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
    crate::crash::observe(s);
    if let Some(stages) = &s.visitors.scene {
        return crate::visitor::scene_view(stages, k, cx.window_size());
    }
    let mut layer = Vec::new();
    // An expanded conversation takes the main area's place (`fullscreen.rs`); the side panel
    // keeps only an artifact or review opened beside it.
    let full_thread = thread_full(s, k);
    let main = match &s.view {
        _ if full_thread.is_some() => rune::el(),
        View::Dispatch if s.feed.transcript => dispatch_pane(s, k),
        View::Dispatch => crate::feed::pane(s, k),
        View::Agent(id) => agent_pane(s, k, id),
        View::AgentSettings(id) => crate::agent_settings::pane(s, k, id, &mut layer),
        View::Settings => crate::settings::settings_pane(s, k, &mut layer),
        View::Costs => crate::costs::costs_pane(s, k, &mut layer),
        View::Characters(id) => crate::characters::pane(s, k, id, &mut layer),
    };
    let title = match &s.view {
        View::Dispatch => "Admiral".to_string(),
        View::Agent(id) => agent_name(s, id),
        View::AgentSettings(id) => agent_name(s, id),
        View::Settings => "Settings".to_string(),
        View::Costs => "Costs".to_string(),
        View::Characters(id) => format!("{} · Characters", agent_name(s, id)),
    };
    let title = match (&full_thread, s.thread.as_ref().and_then(|o| o.read.as_ref())) {
        (Some(_), Some(r)) => agent_name(s, &r.thread.agent_id),
        _ => title,
    };
    let fit = fit::fit(s, cx.window_size().0);
    let mut toolbar = Toolbar::new().title(title);
    if s.view == View::Dispatch && full_thread.is_none() {
        if s.dispatch.busy {
            toolbar = toolbar.trailing(
                IconButton::new(&STOP)
                    .variant(IconButtonVariant::GhostMuted)
                    .label("Stop the Admiral's run")
                    .help("Stop the Admiral's run")
                    .on_press(|s: &mut App| s.abort())
                    .build(k)
                    .key("toolbar-stop"),
            );
        }
        let to_feed = s.feed.transcript;
        toolbar = toolbar.trailing(
            IconButton::new(&crate::feed::CONVERSATION)
                .variant(if to_feed { IconButtonVariant::Ghost } else { IconButtonVariant::GhostMuted })
                .label(if to_feed { "Feed view" } else { "Transcript view" })
                .help(if to_feed { "Feed view" } else { "Transcript view" })
                .on_press(|s: &mut App| s.feed.transcript = !s.feed.transcript)
                .build(k)
                .key("toolbar-view"),
        );
    }
    // Annotate UI, in every view's toolbar (`markup.rs`).
    toolbar = toolbar.trailing(crate::markup::toolbar_button(s, k));
    if fit.swapped {
        // The main pane is out of sight: so are its toolbar and its composer's popups.
        toolbar = Toolbar::new();
    } else {
        mention_popup(s, k, &mut layer);
        path_popup(s, k, &mut layer);
    }
    crate::steer::layer(s, k, fit.swapped, &mut layer);
    crate::peek::layer(s, k, &mut layer);
    usage_card::layer(s, k, &mut layer);
    crate::lightbox::layer(s, k, cx, &mut layer);
    layer.extend(crate::annotate::floating(s, k, cx));
    crate::quote::layer(s, k, cx, &mut layer);
    crate::annotate::doc_popover(s, k, cx, &mut layer);
    crate::decide::list_popover(s, k, cx, &mut layer);
    // A select is a card in the Orchestrator feed (`view/dispatch/pick_card.rs`), not a sheet.
    for dialog in s.dispatch.dialogs.iter().filter(|d| d.method != "select").take(1) {
        dialog_sheet(s, k, dialog, &mut layer);
    }
    if s.dispatch.dialogs.iter().all(|d| d.method == "select") {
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
    // One diagram of the artifact panel on its own, over the panel or the expanded document
    // (`diagram_zoom.rs`), or of the guided review's text.
    let alone = match (s.artifacts.panel.as_ref(), s.review.as_ref()) {
        (Some(p), _) => crate::diagram_zoom::overlay(s, k, cx, Some(p), p.title()),
        (None, Some(r)) => {
            let title = r.guide().map_or_else(|| "Review".to_string(), |g| g.title.clone());
            crate::diagram_zoom::overlay(s, k, cx, None, title)
        }
        (None, None) => None,
    };
    if let Some(o) = alone {
        return root(o, layer);
    }
    // The artifact panel's document, expanded to the whole window (`fullscreen.rs`).
    if let Some(p) = s.artifacts.panel.as_ref().filter(|_| s.is_expanded()) {
        return root(crate::fullscreen::view(s, k, cx, p), layer);
    }
    // The guided review, expanded the same way (`review.rs`, `fullscreen.rs`).
    if let Some(r) = s.review.as_ref().filter(|r| r.full) {
        return root(crate::review::full_view(s, k, cx, r), layer);
    }
    let (main, side) = match full_thread {
        Some(t) => (t, side_panel(s, k, cx)),
        None => (main, Some(inspector(s, k, cx))),
    };
    let mut shell = SplitView::new(fit.main(main)).sidebar(&fit.sidebar(s), |s: &mut App| &mut s.sidebar, sidebar(s, k));
    if let Some(side) = side {
        shell = fit.inspector(s, k, shell, side);
    }
    let shell = shell
        .toolbar(toolbar)
        .titlebar_inset(cx.titlebar_inset())
        .frame_inset(fit::FRAME)
        .toolbar_in_panel()
        .sidebar_padding(18.0, 10.0)
        .sidebar_toggle(SidebarToggle::new().size(ControlSize::Large).past_lights(16.0).edge(18.0).gap(4.0).in_header())
        .reduced_motion(cx.is_reduced_motion())
        .build(k)
        .children(fit.cover(k));
    root(shell, layer)
}

/// The window's root: measures the window, and notes every press for a crash report (`crash.rs`).
fn root(content: El, layer: Vec<El>) -> El {
    rune_kit::root(content, layer)
        .on_layout(|s: &mut App, r| {
            crate::lightbox::measured(s, r);
            if (s.win_w - r[2]).abs() > 0.5 {
                s.win_w = r[2];
            }
        })
        .on_any_press(|_: &mut App, _, p: rune::PointerEvent, tx: &mut Tx| crate::crash::on_press(p.window_x, p.window_y, tx))
}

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
