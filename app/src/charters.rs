//! Settings → Charters: named sets of Pi credentials a captain sails under ("cantrip sails under
//! the Personal charter"). helmd keeps them (`charter.*`, src/protocol/charters.ts) and answers
//! only which providers hold a credential and of what kind; an API key typed here is sent once and
//! then dropped from the field (a secure `TextEdit`).
//!
//! A subscription login (Claude Pro/Max) is Pi's own `pi auth login`, which needs a terminal: the
//! app opens the user's terminal (`run::open_script`: the default app for `.command` files, or
//! `HELM_TERMINAL`) on `helm charter login <id> <provider>`.

use std::collections::HashMap;
use std::path::Path;

use rune::{El, TextEdit, Tx, col, row, text};
use rune_kit::{Badge, BadgeVariant, Button, ButtonVariant, ControlSize, Kit, TextInput};
use serde_json::{Value, json};

use crate::client::{RpcError, codes};
use crate::protocol::{Captain, CharterInfo, CharterListResult};
use crate::state::App;

const NOT_IMPLEMENTED: i64 = -32000;

/// How a credential is obtained.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Method {
    /// Pi's own `pi auth login` in the terminal.
    Login,
    /// A pasted API key.
    Key,
}

/// What each provider offers: (Pi's provider id, shown name, subscription's name, whether a key works).
/// Pi has a subscription login for Anthropic (Claude Pro/Max) and OpenAI (ChatGPT Plus/Pro,
/// provider `openai-codex`); Gemini and OpenRouter take keys.
const PROVIDERS: [(&str, &str, Option<&str>, bool); 5] = [
    ("anthropic", "Anthropic", Some("Claude Pro/Max"), true),
    ("openai-codex", "OpenAI", Some("ChatGPT Plus/Pro"), false),
    ("openai", "OpenAI", None, true),
    ("google", "Gemini", None, true),
    ("openrouter", "OpenRouter", None, true),
];

/// Where a charter's "Add credentials" control is.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub enum AddStep {
    #[default]
    Closed,
    /// Choosing what to add.
    Choose,
    /// Typing a key for this provider (a new one, or replacing one that is set).
    Key(String),
}

/// A login in Terminal that the card waits for.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Waiting {
    pub charter: String,
    pub provider: String,
}

#[derive(Default)]
pub struct Charters {
    pub list: Option<CharterListResult>,
    pub loading: bool,
    pub error: Option<String>,
    pub saved: Option<String>,
    /// What is being saved ("new", "<id>", "<id>/<provider>"), one at a time.
    pub busy: Option<String>,
    pub new_name: TextEdit,
    pub new_description: TextEdit,
    /// Description fields by charter id, filled from the list.
    pub descriptions: HashMap<String, TextEdit>,
    /// API key fields by charter id (secure).
    pub keys: HashMap<String, TextEdit>,
    /// The "Add credentials" step by charter id.
    pub add: HashMap<String, AddStep>,
    /// Terminal is open on a login; the list flips it to signed in when auth.json changes.
    pub waiting: Option<Waiting>,
    /// A charter whose Remove was pressed once.
    pub confirm_remove: Option<String>,
}

pub fn secure_blank() -> TextEdit {
    TextEdit::new("").secure()
}

/// "Anthropic", "OpenAI", ...; an unknown provider shows its id.
pub fn provider_name(provider: &str) -> String {
    PROVIDERS.iter().find(|p| p.0 == provider).map_or_else(|| provider.to_string(), |p| p.1.to_string())
}

/// One row of a charter's Credentials block.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CredentialRow {
    pub provider: String,
    pub name: String,
    /// "Claude Pro/Max subscription", "API key ••••1234", "API key", or "Stored by Pi".
    pub how: String,
    pub kind: Method,
    /// Whether Helm edits it (a shape Helm does not know is shown, with no action).
    pub editable: bool,
}

pub fn credential_rows(c: &CharterInfo) -> Vec<CredentialRow> {
    c.credentials
        .iter()
        .map(|k| {
            let (how, kind, editable) = match k.kind.as_str() {
                "api_key" => (
                    match k.key_hint.as_deref().filter(|h| !h.is_empty()) {
                        Some(h) => format!("API key \u{2022}\u{2022}\u{2022}\u{2022}{h}"),
                        None => "API key".to_string(),
                    },
                    Method::Key,
                    true,
                ),
                "oauth" => (
                    match PROVIDERS.iter().find(|p| p.0 == k.provider).and_then(|p| p.2) {
                        Some(plan) => format!("{plan} subscription"),
                        None => "Subscription login".to_string(),
                    },
                    Method::Login,
                    true,
                ),
                _ => ("Stored by Pi".to_string(), Method::Key, false),
            };
            CredentialRow { provider: k.provider.clone(), name: provider_name(&k.provider), how, kind, editable }
        })
        .collect()
}

/// One entry of "Add credentials".
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AddOption {
    pub provider: &'static str,
    pub method: Method,
    pub label: String,
}

/// What can be added to a charter: each provider not yet set, by its valid methods.
pub fn add_options(c: &CharterInfo) -> Vec<AddOption> {
    let mut out = Vec::new();
    for (id, name, plan, key) in PROVIDERS {
        if c.credentials.iter().any(|k| k.provider == id) {
            continue;
        }
        if let Some(plan) = plan {
            out.push(AddOption { provider: id, method: Method::Login, label: format!("{plan} login") });
        }
        if key {
            out.push(AddOption { provider: id, method: Method::Key, label: format!("{name} API key") });
        }
    }
    out
}

/// Captains that could be moved under this charter (not already on it).
pub fn assignable<'a>(c: &CharterInfo, roster: &'a [Captain]) -> Vec<&'a Captain> {
    roster.iter().filter(|x| !c.captains.contains(&x.id)).collect()
}

impl Charters {
    pub fn charter(&self, id: &str) -> Option<&CharterInfo> {
        self.list.as_ref()?.charters.iter().find(|c| c.id == id)
    }

    /// The charters a captain can be moved to, in list order.
    pub fn all(&self) -> &[CharterInfo] {
        self.list.as_ref().map(|l| l.charters.as_slice()).unwrap_or_default()
    }

    /// The step of a charter's "Add credentials" control.
    pub fn step(&self, id: &str) -> AddStep {
        self.add.get(id).cloned().unwrap_or_default()
    }

    /// Is this charter waiting for a login to this provider?
    pub fn waiting_for(&self, id: &str) -> Option<&Waiting> {
        self.waiting.as_ref().filter(|w| w.charter == id)
    }
}

fn charter_error(e: &RpcError) -> String {
    match e.code {
        codes::OFFLINE => "not connected to helmd".into(),
        codes::METHOD_NOT_FOUND | NOT_IMPLEMENTED => {
            "this helmd is older than the app and has no charters: restart it (helm daemon stop, then helm daemon start)".into()
        }
        _ => e.message.clone(),
    }
}

/// A charter's credentials in words, without values: "anthropic subscription login, openai API key".
#[cfg(test)]
pub fn credentials_text(c: &CharterInfo) -> String {
    if c.credentials.is_empty() {
        return "No credentials yet.".into();
    }
    c.credentials
        .iter()
        .map(|k| match k.kind.as_str() {
            "api_key" => format!("{} API key", k.provider),
            "oauth" => format!("{} subscription login", k.provider),
            _ => format!("{} (other)", k.provider),
        })
        .collect::<Vec<_>>()
        .join(", ")
}

/// The captain's charter for display: its name and how it was chosen.
#[cfg(test)]
pub fn captain_charter_text(s: &Charters, captain: &Captain) -> String {
    let id = captain.charter.as_deref().unwrap_or("main");
    let name = s.charter(id).map_or_else(|| id.to_string(), |c| c.name.clone());
    match &captain.charter_choice {
        Some(choice) if !choice.reason.is_empty() => format!("{name} charter ({})", choice.reason),
        _ => format!("{name} charter"),
    }
}

/// The name of the captain's charter ("Personal").
pub fn captain_charter_name(s: &Charters, captain: &Captain) -> String {
    let id = captain.charter.as_deref().unwrap_or("main");
    s.charter(id).map_or_else(|| id.to_string(), |c| c.name.clone())
}

/// Where a captain's charter came from, in words.
pub fn charter_source(captain: &Captain) -> String {
    match &captain.charter_choice {
        Some(ch) => {
            let how = match ch.by.as_str() {
                "user" => "set by you",
                "classifier" => "chosen by the classifier",
                "default" => "the default",
                other => other,
            };
            let reason = ch.reason.strip_prefix("classifier: ").unwrap_or(&ch.reason);
            if reason.is_empty() || ch.by == "user" { how.to_string() } else { format!("{how} ({reason})") }
        }
        None => "the default".to_string(),
    }
}

/// `s` with its first letter in upper case ("your terminal" starting a sentence).
fn capitalized(s: &str) -> String {
    let mut chars = s.chars();
    chars.next().map(|c| c.to_uppercase().chain(chars).collect()).unwrap_or_default()
}

/// The script the terminal runs for a login: `helm charter login <id> <provider>`, quoted for sh.
pub fn login_script(helm: &Path, charter: &str, provider: &str) -> String {
    let q = |s: &str| format!("'{}'", s.replace('\'', "'\\''"));
    format!(
        "#!/bin/sh\n# Opened by Helm.app: log the charter into a subscription with Pi's own login.\nexec {} charter login {} {}\n",
        q(&helm.display().to_string()),
        q(charter),
        q(provider)
    )
}

impl App {
    fn charter_call(&self, method: &str, params: Value, done: impl FnOnce(&mut App, &mut Tx, crate::client::Reply) + Send + 'static) {
        if let Some(client) = &self.client {
            client.call(method, params, done)
        }
    }

    pub fn load_charters(&mut self) {
        if self.charters.loading || self.client.is_none() {
            return;
        }
        self.charters.loading = true;
        self.charter_call("charter.list", json!({}), |s, _, reply| {
            s.charters.loading = false;
            match reply {
                Ok(v) => {
                    s.charters.error = None;
                    s.apply_charters(serde_json::from_value(v).unwrap_or_default());
                }
                Err(e) if e.code == codes::OFFLINE => {}
                Err(e) => s.charters.error = Some(charter_error(&e)),
            }
        });
    }

    pub fn apply_charters(&mut self, list: CharterListResult) {
        for c in &list.charters {
            let desc = c.description.clone().unwrap_or_default();
            // Keep what is being typed; refresh fields that still show the stored text.
            let stored = self.charters.charter(&c.id).and_then(|old| old.description.clone()).unwrap_or_default();
            let edit = self.charters.descriptions.entry(c.id.clone()).or_default();
            if edit.text.is_empty() || edit.text == stored {
                *edit = TextEdit::new(&desc);
            }
        }
        // The login the card waited for is there now: signed in.
        if let Some(w) = self.charters.waiting.clone()
            && list.charters.iter().any(|c| c.id == w.charter && c.credentials.iter().any(|k| k.provider == w.provider && k.kind == "oauth"))
        {
            self.charters.waiting = None;
            self.charters.error = None;
            self.charters.saved = Some(format!("Signed in to {}. Its captains use it from their next run.", provider_name(&w.provider)));
        }
        self.charters.list = Some(list);
    }

    /// Run a `charter.*` change and show the refreshed list (`charter` in the answer) or the error.
    fn charter_change(&mut self, busy: String, method: &'static str, params: Value, saved: &'static str) {
        if !self.connected() {
            self.charters.error = Some("not connected to helmd".into());
            return;
        }
        self.charters.busy = Some(busy);
        self.charters.error = None;
        self.charters.saved = None;
        self.charter_call(method, params, move |s, _, reply| {
            s.charters.busy = None;
            match reply {
                Ok(_) => {
                    s.charters.saved = Some(saved.into());
                    s.load_charters();
                }
                Err(e) => s.charters.error = Some(charter_error(&e)),
            }
        });
    }

    pub fn create_charter(&mut self) {
        let name = self.charters.new_name.text.trim().to_string();
        if name.is_empty() {
            return;
        }
        let description = self.charters.new_description.text.trim().to_string();
        let mut params = json!({ "name": name });
        if !description.is_empty() {
            params["description"] = json!(description);
        }
        self.charters.new_name = TextEdit::default();
        self.charters.new_description = TextEdit::default();
        self.charter_change("new".into(), "charter.create", params, "Charter added. Give it credentials: an API key, or a subscription login.");
    }

    pub fn save_description(&mut self, id: &str) {
        let text = self.charters.descriptions.get(id).map(|e| e.text.trim().to_string()).unwrap_or_default();
        let description = if text.is_empty() { Value::Null } else { Value::String(text) };
        self.charter_change(
            id.to_string(),
            "charter.update",
            json!({ "charterId": id, "patch": { "description": description } }),
            "Saved. New captains are matched against the descriptions.",
        );
    }

    pub fn make_default_charter(&mut self, id: &str) {
        self.charter_change(
            id.to_string(),
            "charter.setDefault",
            json!({ "charterId": id }),
            "Default charter changed. Existing captains keep theirs.",
        );
    }

    pub fn remove_charter(&mut self, id: &str) {
        if self.charters.confirm_remove.as_deref() != Some(id) {
            self.charters.confirm_remove = Some(id.to_string());
            return;
        }
        self.charters.confirm_remove = None;
        self.charter_change(id.to_string(), "charter.delete", json!({ "charterId": id }), "Charter and its credentials removed.");
    }

    pub fn save_charter_key(&mut self, id: &str) {
        let key = self.charters.keys.get(id).map(|e| e.text.trim().to_string()).unwrap_or_default();
        let AddStep::Key(provider) = self.charters.step(id) else { return };
        if key.is_empty() {
            return;
        }
        // Sent once; the field forgets it now.
        self.charters.keys.insert(id.to_string(), secure_blank());
        self.charters.add.remove(id);
        self.charter_change(
            format!("{id}/{provider}"),
            "charter.setCredentials",
            json!({ "charterId": id, "set": { provider: key } }),
            "Key stored. Its captains use it from their next run.",
        );
    }

    /// Open the "Add credentials" step: `Choose`, a key form for a provider, or closed.
    pub fn set_add_step(&mut self, id: &str, step: AddStep) {
        self.charters.keys.insert(id.to_string(), secure_blank());
        if step == AddStep::Closed {
            self.charters.add.remove(id);
        } else {
            self.charters.add.insert(id.to_string(), step);
        }
    }

    /// Pick an entry of "Add credentials": a login opens Terminal, a key opens its field.
    pub fn pick_add_option(&mut self, id: &str, provider: &str, method: Method) {
        match method {
            Method::Key => self.set_add_step(id, AddStep::Key(provider.to_string())),
            Method::Login => {
                self.set_add_step(id, AddStep::Closed);
                self.login_charter(id, provider);
            }
        }
    }

    pub fn cancel_login_wait(&mut self) {
        self.charters.waiting = None;
        self.charters.saved = None;
    }

    pub fn clear_charter_credential(&mut self, id: &str, provider: &str) {
        self.charter_change(
            format!("{id}/{provider}"),
            "charter.setCredentials",
            json!({ "charterId": id, "clear": [provider] }),
            "Signed out or removed.",
        );
    }

    /// Open the terminal on `helm charter login <id> <provider>` (Pi's login needs a terminal).
    pub fn login_charter(&mut self, id: &str, provider: &str) {
        let script = login_script(&crate::client::helm_bin(), id, provider);
        let path = std::env::temp_dir().join(format!("helm-charter-login-{id}.command"));
        let opened = std::fs::write(&path, script)
            .and_then(|()| {
                use std::os::unix::fs::PermissionsExt;
                std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o700))
            })
            .map_err(|e| e.to_string())
            .and_then(|()| crate::run::open_script(&path));
        match opened {
            Ok(()) => {
                self.charters.error = None;
                self.charters.saved = None;
                self.charters.waiting = Some(Waiting { charter: id.to_string(), provider: provider.to_string() });
            }
            Err(_) => {
                let app = crate::run::terminal_name();
                self.charters.error = Some(format!("could not open {app}; run this in a terminal: helm charter login {id} {provider}"));
            }
        }
    }

    /// Move a captain to another charter (`captain.update`); its threads switch on their next run.
    pub fn set_captain_charter(&mut self, captain: &str, charter: &str) {
        let (captain, charter) = (captain.to_string(), charter.to_string());
        self.charter_call("captain.update", json!({ "captainId": captain, "patch": { "charter": charter } }), move |s, _, reply| match reply {
            Ok(_) => {
                s.load_captain(&captain);
                s.load_charters();
            }
            Err(e) => s.charters.error = Some(charter_error(&e)),
        });
    }
}

// ---------------------------------------------------------------- view

fn small_button(k: &Kit, label: &str, variant: ButtonVariant, disabled: bool, key: String, f: impl Fn(&mut App) + 'static) -> El {
    Button::new(label.to_string()).variant(variant).control_size(ControlSize::Small).disabled(disabled).on_press(f).build(k).key(key)
}

fn dot(_k: &Kit, color: rune::Color) -> El {
    rune::el().size(7.0, 7.0).radius(3.5).fill(color)
}

fn label(k: &Kit, t: &str) -> El {
    crate::ui::line(text(t.to_string()).font(k.ty.small_medium).color(k.c.text_faint))
}

/// The Credentials block: a row per provider that is set, then waiting / key form / add control.
fn credentials_block(s: &App, k: &Kit, c: &CharterInfo, busy: bool) -> El {
    let id = c.id.clone();
    let step = s.charters.step(&c.id);
    let mut block = col().key(format!("charter-creds-{}", c.id)).w_full().gap(6.0).child(label(k, "Credentials"));
    let rows = credential_rows(c);
    let waiting = s.charters.waiting_for(&c.id).cloned();
    if rows.is_empty() && waiting.is_none() {
        block = block.child(crate::ui::para(text("Nothing yet: add a subscription login or an API key.").font(k.ty.small).color(k.c.warning.icon)));
    }
    for r in &rows {
        let line = row().w_full().gap(8.0).center_y().child(dot(k, if r.editable { k.c.success.icon } else { k.c.text_faint })).child(
            col()
                .gap(1.0)
                .grow(1.0)
                .shrink()
                .child(crate::ui::para(text(r.name.clone()).font(k.ty.ui_medium).color(k.c.text_base)))
                .child(crate::ui::para(text(r.how.clone()).font(k.ty.small).color(k.c.text_muted))),
        );
        let mut item = col().key(format!("charter-cred-{}-{}", c.id, r.provider)).w_full().gap(2.0).child(line);
        if !c.builtin && r.editable {
            // The action (sign out / remove) and a quiet way to swap the method, under the text.
            let mut actions = row().w_full().gap(4.0).px(15.0).flex_wrap();
            let (cid, provider) = (id.clone(), r.provider.clone());
            let name = if r.kind == Method::Login { "Sign out" } else { "Remove" };
            actions =
                actions.child(small_button(k, name, ButtonVariant::Outline, busy, format!("charter-clear-{}-{}", c.id, r.provider), move |s| {
                    s.clear_charter_credential(&cid, &provider)
                }));
            if step != AddStep::Key(r.provider.clone()) {
                let (cid, provider) = (id.clone(), r.provider.clone());
                let name = if r.kind == Method::Login { "Use a key instead" } else { "Replace\u{2026}" };
                actions =
                    actions.child(small_button(k, name, ButtonVariant::Ghost, busy, format!("charter-replace-{}-{}", c.id, r.provider), move |s| {
                        s.set_add_step(&cid, AddStep::Key(provider.clone()))
                    }));
            }
            item = item.child(actions);
        }
        if !c.builtin && r.editable && step == AddStep::Key(r.provider.clone()) {
            item = item.child(key_form(s, k, c, &r.provider, busy));
        }
        block = block.child(item);
    }
    if c.builtin {
        return block;
    }
    if let Some(w) = waiting {
        let cid = id.clone();
        block = block.child(
            col()
                .key(format!("charter-waiting-{}", c.id))
                .w_full()
                .gap(4.0)
                .child(
                    row()
                        .w_full()
                        .gap(8.0)
                        .center_y()
                        .child(dot(k, k.c.warning.icon))
                        .child(
                            col()
                                .gap(1.0)
                                .grow(1.0)
                                .shrink()
                                .child(crate::ui::para(text(provider_name(&w.provider)).font(k.ty.ui_medium).color(k.c.text_base)))
                                .child(crate::ui::para(
                                    text(format!("Waiting for login in {}\u{2026}", crate::run::terminal_name()))
                                        .font(k.ty.small)
                                        .color(k.c.warning.icon),
                                )),
                        )
                        .child(small_button(k, "Cancel", ButtonVariant::Ghost, false, format!("charter-wait-cancel-{}", c.id), move |s| {
                            let _ = &cid;
                            s.cancel_login_wait()
                        })),
                )
                .child(
                    crate::ui::para(
                        text(format!(
                            "{} is running Pi's login, which stores it in {}/auth.json. This updates when it finishes.",
                            capitalized(&crate::run::terminal_name()),
                            c.agent_dir
                        ))
                        .font(k.ty.small)
                        .color(k.c.text_faint),
                    )
                    .px(15.0),
                ),
        );
    }
    match step {
        AddStep::Key(provider) => {
            if !rows.iter().any(|r| r.provider == provider) {
                block = block.child(key_form(s, k, c, &provider, busy));
            }
        }
        AddStep::Choose => {
            let mut options = row().key(format!("charter-add-options-{}", c.id)).w_full().gap(6.0).flex_wrap();
            for o in add_options(c) {
                let (cid, provider, method) = (id.clone(), o.provider, o.method);
                options = options.child(small_button(
                    k,
                    &o.label,
                    ButtonVariant::Outline,
                    busy,
                    format!("charter-add-{}-{}-{}", c.id, o.provider, if o.method == Method::Login { "login" } else { "key" }),
                    move |s| s.pick_add_option(&cid, provider, method),
                ));
            }
            let cid = id.clone();
            options = options.child(small_button(k, "Cancel", ButtonVariant::Ghost, false, format!("charter-add-cancel-{}", c.id), move |s| {
                s.set_add_step(&cid, AddStep::Closed)
            }));
            block = block.child(options);
        }
        AddStep::Closed => {
            if !add_options(c).is_empty() && s.charters.waiting_for(&c.id).is_none() {
                let cid = id.clone();
                block = block.child(row().w_full().child(small_button(
                    k,
                    "Add credentials\u{2026}",
                    ButtonVariant::Outline,
                    !s.connected(),
                    format!("charter-add-open-{}", c.id),
                    move |s| s.set_add_step(&cid, AddStep::Choose),
                )));
            }
        }
    }
    block
}

fn key_form(s: &App, k: &Kit, c: &CharterInfo, provider: &str, busy: bool) -> El {
    let id = c.id.clone();
    let (eid, sid, cid) = (id.clone(), id.clone(), id.clone());
    let typed = s.charters.keys.get(&c.id).is_some_and(|e| !e.text.trim().is_empty());
    let blank = secure_blank();
    let edit = s.charters.keys.get(&c.id).unwrap_or(&blank);
    let input = TextInput::new(edit)
        .label(format!("{} API key", provider_name(provider)))
        .placeholder("paste the key".to_string())
        .width(None)
        .secure()
        .disabled(!s.connected())
        .on_edit(move |s: &mut App| s.charters.keys.entry(eid.clone()).or_insert_with(secure_blank))
        .on_submit(move |s: &mut App, _: &mut Tx| s.save_charter_key(&sid))
        .build(k)
        .key(format!("charter-key-{}", c.id))
        .grow(1.0)
        .shrink();
    let save = {
        let id = id.clone();
        small_button(k, "Save key", ButtonVariant::Submit, busy || !typed, format!("charter-key-save-{}", c.id), move |s| s.save_charter_key(&id))
    };
    let cancel = small_button(k, "Cancel", ButtonVariant::Ghost, false, format!("charter-key-cancel-{}", c.id), move |s| {
        s.set_add_step(&cid, AddStep::Closed)
    });
    col().w_full().gap(6.0).child(input.w_full()).child(row().w_full().gap(8.0).justify_end().child(cancel).child(save))
}

fn captains_block(s: &App, k: &Kit, c: &CharterInfo, busy: bool) -> El {
    let mut b = col().key(format!("charter-captains-{}", c.id)).w_full().gap(6.0).child(label(k, "Captains"));
    if c.captains.is_empty() {
        b = b.child(crate::ui::para(text("None sail under it.").font(k.ty.ui).color(k.c.text_base)));
    } else {
        // Each opens that captain's settings page.
        let mut using = row().w_full().gap(4.0).flex_wrap();
        for cap in &c.captains {
            let target = cap.clone();
            let name = s.roster.iter().find(|r| r.captain.id == *cap).map_or_else(|| cap.clone(), |r| r.captain.name.clone());
            using = using.child(small_button(k, &name, ButtonVariant::Outline, false, format!("charter-open-{}-{}", c.id, cap), move |s| {
                s.select(crate::state::View::CaptainSettings(target.clone()))
            }));
        }
        b = b.child(using);
    }
    let free = assignable(c, &s.roster.iter().map(|r| r.captain.clone()).collect::<Vec<_>>())
        .into_iter()
        .map(|x| (x.id.clone(), if x.name.is_empty() { x.id.clone() } else { x.name.clone() }))
        .collect::<Vec<_>>();
    if !free.is_empty() {
        let mut moves =
            row().w_full().gap(6.0).center_y().flex_wrap().child(crate::ui::line(text("Move here:").font(k.ty.small).color(k.c.text_faint)));
        for (cap, name) in free {
            let charter = c.id.clone();
            let cap2 = cap.clone();
            moves = moves.child(small_button(k, &name, ButtonVariant::Ghost, busy, format!("charter-assign-{}-{}", c.id, cap), move |s| {
                s.set_captain_charter(&cap2, &charter)
            }));
        }
        b = b.child(moves);
    }
    b
}

fn charter_card(s: &App, k: &Kit, c: &CharterInfo) -> El {
    let busy = s.charters.busy.is_some() || !s.connected();
    let id = c.id.clone();
    let mut head = row()
        .w_full()
        .gap(8.0)
        .center_y()
        .flex_wrap()
        .child(crate::ui::line(text(c.name.clone()).font(k.ty.body_medium).color(k.c.text_strong)))
        .child(crate::ui::line(text(c.id.clone()).font(k.ty.small.mono()).color(k.c.text_faint)));
    if c.default {
        head = head.child(Badge::new("default").variant(BadgeVariant::Accent).build(k));
    }
    if c.builtin {
        head = head.child(Badge::new("Pi's own login").variant(BadgeVariant::Subtle).build(k));
    }
    head = head.child(rune::el().grow(1.0));
    if !c.default {
        let id = id.clone();
        head = head.child(small_button(k, "Make default", ButtonVariant::Ghost, busy, format!("charter-default-{}", c.id), move |s| {
            s.make_default_charter(&id)
        }));
    }
    if !c.builtin && !c.default {
        let confirming = s.charters.confirm_remove.as_deref() == Some(c.id.as_str());
        let id = id.clone();
        head = head.child(small_button(
            k,
            if confirming { "Remove, with its credentials?" } else { "Remove" },
            if confirming { ButtonVariant::Danger } else { ButtonVariant::Ghost },
            busy || !c.captains.is_empty(),
            format!("charter-remove-{}", c.id),
            move |s| s.remove_charter(&id),
        ));
    }
    let mut card = col()
        .key(format!("charter-{}", c.id))
        .w_full()
        .gap(12.0)
        .px(16.0)
        .py(14.0)
        .radius(10.0)
        .fill(k.c.surface_raised_base)
        .border(1.0, if c.default { k.c.border_focus } else { k.c.border_weak })
        .child(head);
    if c.builtin {
        card = card.child(crate::ui::para(
            text(format!("Pi's own agent directory, {}: change its credentials with pi auth login, or /login in Pi.", c.agent_dir))
                .font(k.ty.small)
                .color(k.c.text_faint),
        ));
    }

    if let Some(edit) = s.charters.descriptions.get(&c.id) {
        let (sid, eid) = (id.clone(), id.clone());
        let changed = edit.text.trim() != c.description.as_deref().unwrap_or("").trim();
        let mut r = row().w_full().gap(8.0).items_end().child(
            TextInput::new(edit)
                .label("Description")
                .placeholder("What it is for, e.g. \"my personal projects\": new captains are matched against it".to_string())
                .width(None)
                .disabled(!s.connected())
                .on_edit(move |s: &mut App| s.charters.descriptions.entry(eid.clone()).or_default())
                .on_submit(move |s: &mut App, _: &mut Tx| s.save_description(&sid))
                .build(k)
                .key(format!("charter-desc-{}", c.id))
                .grow(1.0)
                .shrink(),
        );
        if changed {
            let id = id.clone();
            r = r.child(small_button(k, "Save", ButtonVariant::Outline, busy, format!("charter-desc-save-{}", c.id), move |s| {
                s.save_description(&id)
            }));
        }
        card = card.child(r);
    }

    card.child(credentials_block(s, k, c, busy)).child(captains_block(s, k, c, busy))
}

fn new_charter(s: &App, k: &Kit) -> El {
    let typed = !s.charters.new_name.text.trim().is_empty();
    let busy = s.charters.busy.is_some() || !s.connected();
    col()
        .key("charter-new")
        .w_full()
        .gap(8.0)
        .px(16.0)
        .py(14.0)
        .radius(10.0)
        .border(1.0, k.c.border_weak)
        .child(text("New charter").font(k.ty.ui_medium).color(k.c.text_base))
        .child(
            TextInput::new(&s.charters.new_name)
                .label("Name")
                .placeholder("e.g. Personal".to_string())
                .width(None)
                .disabled(!s.connected())
                .on_edit(|s: &mut App| &mut s.charters.new_name)
                .on_submit(|s: &mut App, _: &mut Tx| s.create_charter())
                .build(k)
                .key("charter-new-name"),
        )
        .child(
            TextInput::new(&s.charters.new_description)
                .label("Description")
                .placeholder("what it is for, e.g. \"my personal side projects\"".to_string())
                .width(None)
                .disabled(!s.connected())
                .on_edit(|s: &mut App| &mut s.charters.new_description)
                .on_submit(|s: &mut App, _: &mut Tx| s.create_charter())
                .build(k)
                .key("charter-new-description"),
        )
        .child(row().w_full().justify_end().child(small_button(
            k,
            "Add charter",
            ButtonVariant::Submit,
            busy || !typed,
            "charter-new-add".into(),
            |s| s.create_charter(),
        )))
}

/// The Charters section of Settings.
pub fn charters_section(s: &App, k: &Kit) -> El {
    let mut c = col()
        .key("settings-charters")
        .w_full()
        .gap(12.0)
        .child(text("Charters").font(k.ty.body_medium).color(k.c.text_strong))
        .child(
            text("A charter is the account a captain sails under: its API keys and subscription logins. A captain, its crew, their summaries and side calls all use their charter's credentials; Dispatch uses main. New captains get the charter whose description fits them best (when two or more have one), else the default. Keys are stored in the charter's own auth.json (mode 0600) and never shown again.")
                .font(k.ty.ui)
                .color(k.c.text_muted)
                .wrap_anywhere()
                .shrink(),
        );
    if let Some(err) = &s.charters.error {
        c = c.child(text(err.clone()).key("charters-error").font(k.ty.small).color(k.c.danger.icon).wrap_anywhere());
    } else if let Some(saved) = &s.charters.saved {
        c = c.child(text(saved.clone()).key("charters-saved").font(k.ty.small).color(k.c.success.icon).wrap_anywhere());
    }
    for charter in s.charters.all() {
        c = c.child(charter_card(s, k, charter));
    }
    if s.charters.list.is_some() {
        c = c.child(new_charter(s, k));
    }
    c
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::protocol::{CharterChoice, CharterCredential};

    fn list() -> CharterListResult {
        serde_json::from_value(json!({
            "charters": [
                { "id": "main", "name": "Main", "default": true, "builtin": true, "agentDir": "/Users/you/.pi/agent",
                  "credentials": [{ "provider": "anthropic", "kind": "oauth", "expiresAt": "2026-12-01T00:00:00.000Z" }], "captains": ["board"] },
                { "id": "personal", "name": "Personal", "description": "my side projects", "default": false, "builtin": false,
                  "agentDir": "/Users/you/.helm/charters/personal", "credentials": [], "captains": [] }
            ],
            "defaultId": "main"
        }))
        .unwrap()
    }

    #[test]
    fn the_list_parses_without_secrets_and_describes_credentials_by_kind() {
        let l = list();
        assert_eq!(credentials_text(&l.charters[0]), "anthropic subscription login");
        assert_eq!(credentials_text(&l.charters[1]), "No credentials yet.");
        let mut c = l.charters[1].clone();
        c.credentials = vec![CharterCredential { provider: "openai".into(), kind: "api_key".into(), ..Default::default() }];
        assert_eq!(credentials_text(&c), "openai API key");
    }

    #[test]
    fn a_captain_shows_its_charter_name_and_why() {
        let mut s = Charters { list: Some(list()), ..Default::default() };
        let mut captain = Captain { id: "cantrip".into(), ..Default::default() };
        assert_eq!(captain_charter_text(&s, &captain), "Main charter");
        captain.charter = Some("personal".into());
        captain.charter_choice = Some(CharterChoice { by: "classifier".into(), reason: "classifier: Personal 0.91".into() });
        assert_eq!(captain_charter_text(&s, &captain), "Personal charter (classifier: Personal 0.91)");
        s.list = None;
        assert_eq!(captain_charter_text(&s, &captain), "personal charter (classifier: Personal 0.91)");
    }

    #[test]
    fn the_login_script_quotes_everything() {
        let script = login_script(Path::new("/Users/o'neil/helm/bin/helm"), "personal", "anthropic");
        assert!(script.starts_with("#!/bin/sh\n"));
        assert!(script.ends_with("exec '/Users/o'\\''neil/helm/bin/helm' charter login 'personal' 'anthropic'\n"));
    }

    fn info(credentials: serde_json::Value) -> CharterInfo {
        serde_json::from_value(json!({ "id": "p", "name": "P", "agentDir": "/x", "credentials": credentials, "captains": ["a"] })).unwrap()
    }

    #[test]
    fn credential_rows_say_how_each_provider_is_authenticated() {
        let c = info(json!([
            { "provider": "anthropic", "kind": "oauth" },
            { "provider": "openai", "kind": "api_key", "keyHint": "1234" },
            { "provider": "openrouter", "kind": "api_key" },
            { "provider": "odd", "kind": "other" }
        ]));
        let rows = credential_rows(&c);
        let hows: Vec<(&str, &str)> = rows.iter().map(|r| (r.name.as_str(), r.how.as_str())).collect();
        assert_eq!(
            hows,
            [
                ("Anthropic", "Claude Pro/Max subscription"),
                ("OpenAI", "API key \u{2022}\u{2022}\u{2022}\u{2022}1234"),
                ("OpenRouter", "API key"),
                ("odd", "Stored by Pi")
            ]
        );
        assert_eq!(rows[0].kind, Method::Login);
        assert!(!rows[3].editable);
    }

    #[test]
    fn add_options_offer_only_providers_not_yet_set() {
        let labels = |c: &CharterInfo| add_options(c).into_iter().map(|o| o.label).collect::<Vec<_>>();
        assert_eq!(
            labels(&info(json!([]))),
            ["Claude Pro/Max login", "Anthropic API key", "ChatGPT Plus/Pro login", "OpenAI API key", "Gemini API key", "OpenRouter API key"]
        );
        let set = info(json!([{ "provider": "anthropic", "kind": "oauth" }, { "provider": "google", "kind": "api_key" }]));
        assert_eq!(labels(&set), ["ChatGPT Plus/Pro login", "OpenAI API key", "OpenRouter API key"]);
        let all = info(json!(["anthropic", "openai-codex", "openai", "google", "openrouter"].map(|p| json!({ "provider": p, "kind": "api_key" }))));
        assert!(add_options(&all).is_empty());
    }

    #[test]
    fn captains_to_assign_are_those_not_already_under_it() {
        let c = info(json!([]));
        let roster = [Captain { id: "a".into(), ..Default::default() }, Captain { id: "b".into(), ..Default::default() }];
        let ids: Vec<&str> = assignable(&c, &roster).iter().map(|x| x.id.as_str()).collect();
        assert_eq!(ids, ["b"]);
    }

    #[test]
    fn a_login_the_card_waits_for_flips_to_signed_in_when_the_list_shows_it() {
        let mut s = App::default();
        s.charters.waiting = Some(Waiting { charter: "personal".into(), provider: "anthropic".into() });
        s.apply_charters(list());
        assert!(s.charters.waiting.is_some(), "still no login in personal");
        let mut signed = list();
        signed.charters[1].credentials = vec![CharterCredential { provider: "anthropic".into(), kind: "oauth".into(), ..Default::default() }];
        s.apply_charters(signed);
        assert!(s.charters.waiting.is_none());
        assert!(s.charters.saved.as_deref().unwrap().starts_with("Signed in to Anthropic"));
        // A key for the provider is not the login being waited for.
        s.charters.waiting = Some(Waiting { charter: "personal".into(), provider: "openai-codex".into() });
        s.apply_charters(list());
        assert!(s.charters.waiting.is_some());
        s.cancel_login_wait();
        assert!(s.charters.waiting.is_none());
    }

    #[test]
    fn choosing_a_key_opens_its_field_and_a_saved_key_closes_it_and_is_dropped() {
        let mut s = App::default();
        s.charters.list = Some(list());
        s.pick_add_option("personal", "google", Method::Key);
        assert_eq!(s.charters.step("personal"), AddStep::Key("google".into()));
        s.charters.keys.insert("personal".into(), TextEdit::new("sk-FAKE").secure());
        s.save_charter_key("personal");
        assert_eq!(s.charters.step("personal"), AddStep::Closed);
        assert!(s.charters.keys["personal"].text.is_empty());
    }

    #[test]
    fn a_typed_key_is_dropped_after_saving_even_offline() {
        let mut s = App::default();
        s.charters.list = Some(list());
        s.set_add_step("personal", AddStep::Key("anthropic".into()));
        s.charters.keys.insert("personal".into(), TextEdit::new("sk-FAKE").secure());
        s.save_charter_key("personal");
        assert!(s.charters.keys["personal"].text.is_empty());
        assert!(s.charters.keys["personal"].is_secure());
    }
}
