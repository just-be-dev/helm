//! The sheet for a dialog a Orchestrator thread asks (confirm, select, input).

use crate::protocol::DispatchDialog;
use crate::state::App;
use rune::{El, Tx, col, row};
use rune_kit::{Button, ButtonVariant, Dialog, Kit, TextArea, TextInput};
use serde_json::json;

pub(super) fn dialog_sheet(s: &App, k: &Kit, d: &DispatchDialog, layer: &mut Vec<El>) {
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
