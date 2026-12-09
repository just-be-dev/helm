//! Orchestrator pane: the pinned needs-you strip and the sheet it opens.

use crate::activity;
use crate::links;
use crate::needs;
use crate::state::App;
use crate::ui;
use crate::view::agent_name;
use crate::view::text::one_line;
use rune::{Color, El, Tx, col, el, row, text};
use rune_kit::{Badge, BadgeVariant, Button, ButtonVariant, ControlSize, Dialog, Kit, TextArea};

/// What agents need from the user, above the composer: one row per item (⚑ open, ✓ answered
/// and waiting for its agent); a row opens the answer panel. Absent when nothing is asked.
pub(super) fn needs_strip(s: &App, k: &Kit) -> Option<El> {
    // Inline runs whose item helmd resolved stay for a beat after they end (`feed::kept_runs`).
    let kept = crate::feed::kept_runs(s);
    let mut list = needs::entries(s.agent_digests());
    list.extend(kept.iter().map(|(agent_id, agent_name, item)| needs::Need { agent_id, agent_name, item }));
    // Nothing open or answered: no strip. ("Sent to …" is a note above the composer, `notice.rs`.)
    if list.is_empty() {
        return None;
    }
    let now = needs::now();
    // A kept run whose command ended waits on nobody.
    let open = list
        .iter()
        .filter(|n| !n.answered() && !n.item.command.as_ref().is_some_and(|c| matches!(crate::command::phase(c), crate::command::Phase::Ended(_))))
        .count();
    let answered = list.iter().filter(|n| n.answered()).count();
    let mut title = Vec::new();
    if open > 0 {
        title.push(format!("{open} need{} you", if open == 1 { "s" } else { "" }));
    }
    if answered > 0 {
        title.push(format!("{answered} answered, waiting for the captain"));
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
        if n.item.command.is_some() {
            // A proposed command is a card here too: Run turns it into its terminal in place.
            c = c.child(crate::feed::pinned_row(s, k, n, now));
            continue;
        }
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
pub(in crate::view) fn need_sheet(s: &App, k: &Kit, layer: &mut Vec<El>) {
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
            .description("The captain resolved this item meanwhile.")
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
        refs.push(format!("crew thread {t}"));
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
    let mut actions = row().w_full().gap(8.0).center_y().flex_wrap().child(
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
                .help("The captain's conversation, at the turn that asked this")
                .on_press(move |s: &mut App| s.open_need_source(&cid3, &source))
                .build(k)
                .key("need-go-conversation"),
        );
    }
    if tid.is_some() && tid.as_deref() != item.source.as_ref().map(|x| x.thread_id.as_str()) {
        actions = actions.child(
            Button::new("Open crew")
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn needs_strip_is_absent_when_nothing_needs_the_user() {
        let s = App::default();
        let k = rune_theme_opencode::kit(false);
        assert!(needs_strip(&s, k).is_none());
    }
}
