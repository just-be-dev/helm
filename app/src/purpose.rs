//! An agent's purpose, edited in place under its name in the agent pane (and as a field on its
//! settings page, `agent_settings.rs`). Saved through `agent.update`, as `helm agent set --purpose`
//! does. An agent created on demand starts with a placeholder purpose ("Created on demand …"); the
//! pane shows it muted with a "Set a purpose" hint so the user knows to fill it in.

use rune::{Cursor, El, Icon, Key, TextEdit, Tx, col, el, row, text};
use rune_kit::{Button, ButtonVariant, ControlSize, IconButton, IconButtonVariant, Kit, TextArea};
use serde_json::{Value, json};

use crate::state::App;
use crate::ui;

/// How the placeholder purpose of an agent created on demand starts (`autoAgentPurpose`).
pub const PLACEHOLDER_PREFIX: &str = "Created on demand";

/// A pencil: edit.
pub(crate) static PENCIL: Icon = Icon {
    name: "helm-pencil",
    view: 16.0,
    body: r#"<path d="M10.8 2.7a1.5 1.5 0 0 1 2.1 2.1L5.4 12.3 2.5 13.1l.8-2.9z" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round" fill="none"/><path d="M9.6 3.9l2.5 2.5" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" fill="none"/>"#,
};

/// Whether the purpose is the placeholder of an agent created on demand, not one the user set.
pub fn is_placeholder(purpose: &str) -> bool {
    purpose.trim_start().starts_with(PLACEHOLDER_PREFIX)
}

/// The purpose being edited in the agent pane.
#[derive(Clone, Debug, Default)]
pub struct PurposeEdit {
    pub agent_id: String,
    pub field: TextEdit,
    pub error: Option<String>,
    pub saving: bool,
}

/// The `agent.update` params for saving `text` as the purpose; `None` when it is blank or unchanged.
pub fn purpose_params(id: &str, text: &str, current: &str) -> Option<Value> {
    let purpose = text.trim();
    (!purpose.is_empty() && purpose != current.trim()).then(|| json!({ "agentId": id, "patch": { "purpose": purpose } }))
}

impl App {
    /// Open the editor under the agent's name. A placeholder purpose starts an empty field.
    pub fn purpose_edit_start(&mut self, id: &str) {
        let current = self.agents.get(id).map(|d| d.agent.purpose.clone()).unwrap_or_default();
        let mut field = TextEdit::new(if is_placeholder(&current) { "" } else { &current });
        field.focused = true;
        self.purpose_edit = Some(PurposeEdit { agent_id: id.to_string(), field, ..Default::default() });
    }

    pub fn purpose_edit_cancel(&mut self) {
        self.purpose_edit = None;
    }

    /// Esc: close the editor if one is open. Whether the key was taken.
    pub fn purpose_edit_escape(&mut self) -> bool {
        self.purpose_edit.take().is_some()
    }

    pub fn purpose_edit_save(&mut self) {
        let Some(edit) = self.purpose_edit.as_mut() else { return };
        if edit.saving {
            return;
        }
        let id = edit.agent_id.clone();
        let current = self.agents.get(&id).map(|d| d.agent.purpose.clone()).unwrap_or_default();
        let Some(params) = purpose_params(&id, &edit.field.text, &current) else {
            if edit.field.text.trim().is_empty() {
                edit.error = Some("A purpose can't be empty.".into());
            } else {
                self.purpose_edit = None;
            }
            return;
        };
        edit.error = None;
        edit.saving = true;
        self.call_public("agent.update", params, move |s, _, reply| {
            let Some(edit) = s.purpose_edit.as_mut().filter(|e| e.agent_id == id) else { return };
            match reply {
                Ok(_) => {
                    s.purpose_edit = None;
                    s.load_agent(&id);
                }
                Err(e) => {
                    edit.saving = false;
                    edit.error = Some(e.message);
                }
            }
        });
    }
}

fn pencil(k: &Kit, id: &str) -> El {
    let sid = id.to_string();
    IconButton::new(&PENCIL)
        .variant(IconButtonVariant::GhostMuted)
        .control_size(ControlSize::Small)
        .label("Edit the purpose")
        .on_press(move |s: &mut App| s.purpose_edit_start(&sid))
        .build(k)
        .key("agent-purpose-edit")
}

/// The purpose under the agent's name: the text with a pencil (click either to edit), a muted
/// placeholder with a "Set a purpose" hint, or the editor.
pub fn block(s: &App, k: &Kit, id: &str, purpose: &str) -> El {
    if let Some(edit) = s.purpose_edit.as_ref().filter(|e| e.agent_id == id) {
        return editor(s, k, edit);
    }
    let placeholder = is_placeholder(purpose);
    let sid = id.to_string();
    let mut line = row().key("agent-purpose").w_full().gap(6.0).items_start();
    if purpose.is_empty() || placeholder {
        // The placeholder is a note to the agent, not for the user: the hint stands in for it.
        let c = col()
            .grow(1.0)
            .shrink()
            .child(text("Set a purpose: what does this agent own?").key("agent-purpose-hint").font(k.ty.ui).color(k.c.text_faint));
        line = line.child(c.cursor(Cursor::Pointer).on_press(move |s: &mut App| s.purpose_edit_start(&sid)));
    } else {
        line = line.child(
            text(purpose.to_string())
                .font(k.ty.ui)
                .color(k.c.text_muted)
                .wrap_anywhere()
                .cursor(Cursor::Pointer)
                .on_press(move |s: &mut App| s.purpose_edit_start(&sid))
                .grow(1.0)
                .shrink(),
        );
    }
    line.child(pencil(k, id))
}

fn editor(s: &App, k: &Kit, edit: &PurposeEdit) -> El {
    let has_text = !edit.field.text.trim().is_empty();
    let field = TextArea::new(&edit.field)
        .label("Purpose")
        .placeholder("What this agent owns and what it does not (⌘↩ to save, Esc to cancel)")
        .width(None)
        .auto_grow(2, 8)
        .disabled(!s.connected())
        .on_edit(|s: &mut App| &mut s.purpose_edit.as_mut().expect("purpose editor open").field)
        .on_submit(|s: &mut App, _: &mut Tx| s.purpose_edit_save())
        .on_key(|s: &mut App, ev, _| {
            if ev.key == Key::Escape {
                return s.purpose_edit_escape();
            }
            false
        })
        .build(k)
        .key("agent-purpose-input");
    let mut buttons = row().w_full().gap(6.0).center_y();
    buttons = match &edit.error {
        Some(e) => buttons.child(ui::line(text(e.clone()).key("agent-purpose-error").font(k.ty.small).color(k.c.danger.icon)).grow(1.0)),
        None => buttons.child(el().grow(1.0)),
    };
    buttons = buttons
        .child(
            Button::new("Cancel")
                .variant(ButtonVariant::Ghost)
                .control_size(ControlSize::Small)
                .on_press(|s: &mut App| s.purpose_edit_cancel())
                .build(k)
                .key("agent-purpose-cancel"),
        )
        .child(
            Button::new(if edit.saving { "Saving…" } else { "Save" })
                .variant(ButtonVariant::Submit)
                .control_size(ControlSize::Small)
                .disabled(!has_text || edit.saving)
                .shortcut("cmd+enter")
                .on_press(|s: &mut App| s.purpose_edit_save())
                .build(k)
                .key("agent-purpose-save"),
        );
    col().key("agent-purpose-edit-card").w_full().gap(6.0).child(field).child(buttons)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn app_with_agent(purpose: &str) -> App {
        let mut s = App::default();
        crate::sample::agent(&mut s);
        s.agents.get_mut("board").unwrap().agent.purpose = purpose.into();
        s
    }

    #[test]
    fn placeholders_are_recognised() {
        assert!(is_placeholder("Created on demand when the user wrote to \"warp\", which did not exist yet."));
        assert!(!is_placeholder("The shop's storefront."));
    }

    #[test]
    fn params_skip_blank_and_unchanged() {
        assert_eq!(purpose_params("board", "  New one \n", "Old"), Some(json!({ "agentId": "board", "patch": { "purpose": "New one" } })));
        assert_eq!(purpose_params("board", "  ", "Old"), None);
        assert_eq!(purpose_params("board", "Old ", "Old"), None);
    }

    #[test]
    fn editing_starts_from_the_purpose_and_a_placeholder_starts_empty() {
        let mut s = app_with_agent("The shop.");
        s.purpose_edit_start("board");
        assert_eq!(s.purpose_edit.as_ref().unwrap().field.text, "The shop.");
        let mut s = app_with_agent("Created on demand when the user wrote to \"warp\".");
        s.purpose_edit_start("board");
        assert_eq!(s.purpose_edit.as_ref().unwrap().field.text, "");
    }

    #[test]
    fn cancel_and_escape_close_the_editor_without_saving() {
        let mut s = app_with_agent("The shop.");
        s.purpose_edit_start("board");
        s.purpose_edit.as_mut().unwrap().field = TextEdit::new("Changed");
        assert!(s.purpose_edit_escape());
        assert!(s.purpose_edit.is_none());
        assert!(!s.purpose_edit_escape());
        assert!(s.calls.borrow().is_empty());
        s.purpose_edit_start("board");
        s.purpose_edit_cancel();
        assert!(s.purpose_edit.is_none());
    }

    #[test]
    fn save_calls_agent_update_and_closes_on_the_reply() {
        let mut s = app_with_agent("The shop.");
        s.purpose_edit_start("board");
        s.purpose_edit.as_mut().unwrap().field = TextEdit::new(" Everything checkout. ");
        s.purpose_edit_save();
        assert!(s.purpose_edit.as_ref().unwrap().saving);
        let (method, params, done) = s.calls.borrow_mut().remove(0);
        assert_eq!(method, "agent.update");
        assert_eq!(params, json!({ "agentId": "board", "patch": { "purpose": "Everything checkout." } }));
        let mut tx = Tx::default();
        done(&mut s, &mut tx, Err(crate::client::RpcError { code: -1, message: "nope".into() }));
        let e = s.purpose_edit.as_ref().unwrap();
        assert!(!e.saving);
        assert_eq!(e.error.as_deref(), Some("nope"));
    }

    #[test]
    fn saving_a_blank_purpose_is_refused_and_an_unchanged_one_just_closes() {
        let mut s = app_with_agent("The shop.");
        s.purpose_edit_start("board");
        s.purpose_edit.as_mut().unwrap().field = TextEdit::new("   ");
        s.purpose_edit_save();
        assert!(s.purpose_edit.as_ref().unwrap().error.is_some());
        assert!(s.calls.borrow().is_empty());
        s.purpose_edit.as_mut().unwrap().field = TextEdit::new("The shop.");
        s.purpose_edit_save();
        assert!(s.purpose_edit.is_none());
        assert!(s.calls.borrow().is_empty());
    }

    #[test]
    fn global_escape_cancels_the_editor_before_closing_panels() {
        let mut s = app_with_agent("The shop.");
        s.purpose_edit_start("board");
        let esc = rune::KeyEvent { key: Key::Escape, mods: Default::default() };
        let mut tx = Tx::default();
        assert!(crate::on_key(&mut s, &esc, &mut tx));
        assert!(s.purpose_edit.is_none());
    }
}
