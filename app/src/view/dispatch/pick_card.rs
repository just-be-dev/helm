//! Orchestrator pane: the card for a `select` the hosted Orchestrator asks, drawn in the feed
//! instead of a popup. Its router asks "Which agent is this for?" on an ambiguous address:
//! one button per candidate and `Create agent “name”`. Answered, it stays as a resolved line.

use crate::pick::{is_create, split_title};
use crate::protocol::DispatchDialog;
use crate::state::App;
use crate::ui;
use crate::view::PLUS;
use crate::view::dot;
use rune::{El, col, row, text};
use rune_kit::{Button, ButtonVariant, ControlSize, Kit};
use serde_json::json;

/// The selects answered since the last message (a line each), then those waiting (a card each).
pub(crate) fn pick_items(s: &App, k: &Kit) -> Vec<El> {
    let done = s.dialogs_picked.iter().map(|(d, choice)| picked_line(k, d, choice));
    done.chain(s.dispatch.dialogs.iter().filter(|d| d.method == "select").map(|d| pick_card(k, d))).collect()
}

/// A select waiting for an answer: bordered and loud, one button per option.
fn pick_card(k: &Kit, d: &DispatchDialog) -> El {
    let (head, quote) = split_title(&d.title);
    let mut c = col()
        .key(format!("pick-{}", d.id))
        .role("group")
        .label(head.to_string())
        .w_full()
        .gap(8.0)
        .px(16.0)
        .py(12.0)
        .radius(12.0)
        .border(1.0, k.c.warning.icon.alpha(0.5))
        .child(
            row()
                .w_full()
                .gap(8.0)
                .center_y()
                .child(dot(k.c.warning.icon))
                .child(ui::line(text(head.to_string()).font(k.ty.ui_medium).color(k.c.text_base)).grow(1.0)),
        );
    if let Some(q) = quote {
        c = c.child(ui::para(text(q.to_string()).font(k.ty.small).color(k.c.text_muted)));
    }
    let mut buttons = row().w_full().gap(8.0).flex_wrap();
    for (i, option) in d.options.clone().unwrap_or_default().into_iter().enumerate() {
        let (dialog, value) = (d.clone(), option.clone());
        let create = is_create(&option);
        let mut b = Button::new(option)
            .variant(if create { ButtonVariant::Ghost } else { ButtonVariant::Outline })
            .control_size(ControlSize::Small)
            .on_press(move |s: &mut App| s.answer(&dialog, json!({ "value": value })));
        if create {
            b = b.leading(rune::icon(&PLUS, 14.0));
        }
        buttons = buttons.child(b.build(k).key(format!("pick-{}-{i}", d.id)));
    }
    let cancel = d.clone();
    c.child(
        buttons.child(
            Button::new("Cancel")
                .variant(ButtonVariant::Ghost)
                .control_size(ControlSize::Small)
                .on_press(move |s: &mut App| s.answer(&cancel, json!({ "cancelled": true })))
                .build(k)
                .key(format!("pick-{}-cancel", d.id)),
        ),
    )
}

/// An answered select: a quiet line with the choice, in place of the card.
fn picked_line(k: &Kit, d: &DispatchDialog, choice: &str) -> El {
    let (head, _) = split_title(&d.title);
    row()
        .key(format!("pick-{}-done", d.id))
        .w_full()
        .gap(8.0)
        .px(16.0)
        .py(8.0)
        .radius(12.0)
        .border(1.0, k.c.border_weak)
        .child(text("✓").font(k.ty.ui).color(k.c.success.icon))
        .child(ui::para(text(format!("{head} {choice}")).font(k.ty.ui).color(k.c.text_muted)).grow(1.0))
}
