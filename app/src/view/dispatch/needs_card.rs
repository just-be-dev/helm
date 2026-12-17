//! Orchestrator pane: needs-you cards and the markers for the answers to them.

use crate::needs;
use crate::needs::ItemState;
use crate::protocol::{AnswerDetails, DispatchItem, NeedsYouDetails, details};
use crate::state::{App, Entry};
use crate::ui;
use crate::view::dot;
use crate::view::text::one_line;
use rune::{Color, El, col, row, text};
use rune_kit::{Badge, BadgeVariant, Kit};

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
        let mut park = None;
        if item.state == ItemState::Open {
            let parked = s.need_item(&d.agent_id, &item.id).is_some_and(needs::parked);
            let label = if parked {
                "parked".to_string()
            } else if item.options == 0 {
                "Answer".to_string()
            } else {
                format!("{} options", item.options)
            };
            line = line.child(text(label).font(k.ty.small_medium).color(if parked { k.c.text_faint } else { k.c.text_accent }));
            // Inline Park / Unpark, beside the row (its own click opens the answer panel).
            if s.need_item(&d.agent_id, &item.id).is_some() {
                park = Some(crate::feed::park_button(s, k, &format!("{key}-{}", item.id), &d.agent_id, &item.id, parked));
            }
        }
        let mut block = col().w_full().gap(2.0).child(match park {
            Some(p) => row().w_full().gap(4.0).center_y().child(line.grow(1.0).shrink()).child(p),
            None => line,
        });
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
            .on_press(move |_: &mut App, tx: &mut rune::Tx| tx.scroll_center_in("transcript", card.clone()));
    }
    line
}

/// The marker of a `helm-answer` at `index` of the timeline: None when the card holding the
/// answer is right above it (the card says it all), else the marker pointing at that card.
pub(super) fn answer_entry(k: &Kit, timeline: &[Entry<'_>], index: usize, item: &DispatchItem) -> Option<El> {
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

#[cfg(test)]
mod tests {
    use super::*;

    fn helm(id: &str, t: &str, kind: &str, details: serde_json::Value) -> DispatchItem {
        serde_json::from_value(
            serde_json::json!({ "entryId": id, "timestamp": t, "role": "helm", "customType": kind, "text": "", "details": details }),
        )
        .unwrap()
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
}
