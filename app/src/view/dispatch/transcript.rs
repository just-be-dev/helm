//! Orchestrator pane: the transcript's items (user bubbles, routing lines, replies, Helm's items).

use super::needs_card::answer_marker;
use super::needs_card::needs_card;
use super::notices::dispatch_thinking;
use super::notices::level_color;
use super::notices::lifecycle_mark;
use super::notices::notice_view;
use crate::attach;
use crate::links;
use crate::needs;
use crate::protocol::{AnswerDetails, DispatchItem, ImageRef, NeedsYouDetails, NoticeDetails, ReplyDetails, RoutedDetails, details};
use crate::state::{App, Entry};
use crate::ui::{self, plain};
use crate::view::dot;
use crate::view::sidebar::avatar;
use crate::view::text::clip;
use crate::view::text::one_line;
use rune::{El, Tx, col, el, row, text};
use rune_kit::{Badge, BadgeVariant, Button, ButtonVariant, CodeFrame, ControlSize, Kit, glyphs};

pub(super) fn entry_view(s: &App, k: &Kit, entry: &Entry<'_>) -> Option<El> {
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
        "escalation" => "Orchestrator model".into(),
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
        // A network error: Orchestrator answers again once the network is back. A note, not a failure.
        let why = item.error_message.clone().unwrap_or_default();
        c = c.child(
            ui::para(text("No network: Orchestrator answers when it is back.").key(format!("{key}-network")).font(k.ty.small).color(k.c.text_faint))
                .help(why),
        );
    } else if failed {
        let why = item.error_message.clone().unwrap_or_else(|| item.stop_reason.clone().unwrap_or_default());
        let label =
            if item.stop_reason.as_deref() == Some("aborted") { "Stopped.".to_string() } else { format!("The Orchestrator model failed: {why}") };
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

pub(super) fn speaker(k: &Kit, name: &str, tag: Option<El>) -> El {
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
                .child(
                    links::agent_markdown(s, &d.agent_id, &body)
                        .selectable(true)
                        .code_frame(command_frame(k, s.project_dir_of(&d.agent_id), &d.agent_name))
                        .build(k),
                );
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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::needs::ItemState;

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
