//! Orchestrator pane: notices, lifecycle marks, and the live stream (working, thinking).

use super::transcript::speaker;
use crate::links;
use crate::protocol::DispatchNotice;
use crate::state::App;
use crate::view::dot;
use crate::view::text::one_line;
use rune::{Color, El, col, row, text};
use rune_kit::{Kit, Spinner};

/// The mark of a thread lifecycle notice (Orchestrator's renderer uses the same).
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

pub(super) fn notice_view(s: &App, k: &Kit, n: &DispatchNotice) -> El {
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

/// A Orchestrator reply's thinking as a collapsible block; `default` is its open state until toggled.
pub(super) fn dispatch_thinking(s: &App, k: &Kit, key: &str, body: &str, default: bool) -> El {
    let expanded = default != s.dispatch_toggled.contains(key);
    let owned = key.to_string();
    crate::thread::thinking_block(k, key, body.trim(), expanded, move |s: &mut App| s.toggle_dispatch_block(&owned))
}

/// The reply Orchestrator is streaming. With `transcript` (the Transcript view) its thinking shows as a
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
