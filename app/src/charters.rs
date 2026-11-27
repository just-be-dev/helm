//! Settings → Charters: named sets of Pi credentials a captain sails under ("cantrip sails under
//! the Personal charter"). helmd keeps them (`charter.*`, src/protocol/charters.ts) and answers
//! only which providers hold a credential and of what kind; an API key typed here is sent once and
//! then dropped from the field (a secure `TextEdit`).
//!
//! A subscription login (Claude Pro/Max) is Pi's own `pi auth login`, which needs a terminal: the
//! app opens Terminal.app on `helm charter login <id> <provider>`.

use std::collections::HashMap;
use std::path::Path;

use rune::{El, TextEdit, Tx, col, row, text};
use rune_kit::{Badge, BadgeVariant, Button, ButtonVariant, ControlSize, Kit, SegmentedControl, TextInput};
use serde_json::{Value, json};

use crate::client::{RpcError, codes};
use crate::protocol::{Captain, CharterInfo, CharterListResult};
use crate::state::App;

/// Providers offered for API keys (any provider works from `helm charter edit`).
pub const KEY_PROVIDERS: [(&str, &str); 4] = [("anthropic", "Anthropic"), ("openai", "OpenAI"), ("google", "Gemini"), ("openrouter", "OpenRouter")];
const NOT_IMPLEMENTED: i64 = -32000;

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
    /// Index into `KEY_PROVIDERS` by charter id.
    pub provider: HashMap<String, usize>,
    /// A charter whose Remove was pressed once.
    pub confirm_remove: Option<String>,
}

pub fn secure_blank() -> TextEdit {
    TextEdit::new("").secure()
}

impl Charters {
    pub fn charter(&self, id: &str) -> Option<&CharterInfo> {
        self.list.as_ref()?.charters.iter().find(|c| c.id == id)
    }

    /// The charters a captain can be moved to, in list order.
    pub fn all(&self) -> &[CharterInfo] {
        self.list.as_ref().map(|l| l.charters.as_slice()).unwrap_or_default()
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
pub fn captain_charter_text(s: &Charters, captain: &Captain) -> String {
    let id = captain.charter.as_deref().unwrap_or("main");
    let name = s.charter(id).map_or_else(|| id.to_string(), |c| c.name.clone());
    match &captain.charter_choice {
        Some(choice) if !choice.reason.is_empty() => format!("{name} charter ({})", choice.reason),
        _ => format!("{name} charter"),
    }
}

/// The script Terminal runs for a login: `helm charter login <id> <provider>`, quoted for sh.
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
        if key.is_empty() {
            return;
        }
        let provider = KEY_PROVIDERS[self.charters.provider.get(id).copied().unwrap_or(0).min(KEY_PROVIDERS.len() - 1)].0;
        // Sent once; the field forgets it now.
        self.charters.keys.insert(id.to_string(), secure_blank());
        self.charter_change(
            format!("{id}/{provider}"),
            "charter.setCredentials",
            json!({ "charterId": id, "set": { provider: key } }),
            "Key stored. Its captains use it from their next run.",
        );
    }

    pub fn clear_charter_credential(&mut self, id: &str, provider: &str) {
        self.charter_change(
            format!("{id}/{provider}"),
            "charter.setCredentials",
            json!({ "charterId": id, "clear": [provider] }),
            "Credential removed.",
        );
    }

    /// Open Terminal.app on `helm charter login <id> <provider>` (Pi's login needs a terminal).
    pub fn login_charter(&mut self, id: &str, provider: &str) {
        let script = login_script(&crate::client::helm_bin(), id, provider);
        let path = std::env::temp_dir().join(format!("helm-charter-login-{id}.command"));
        let opened = std::fs::write(&path, script)
            .and_then(|()| {
                use std::os::unix::fs::PermissionsExt;
                std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o700))
            })
            .and_then(|()| std::process::Command::new("/usr/bin/open").args(["-a", "Terminal"]).arg(&path).status());
        match opened {
            Ok(st) if st.success() => {
                self.charters.error = None;
                self.charters.saved = Some("Finish the login in Terminal, then come back: the charter shows the login once Pi stored it.".into());
            }
            Ok(_) | Err(_) => {
                self.charters.error = Some(format!("could not open Terminal; run this in a terminal: helm charter login {id} {provider}"));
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

fn charter_card(s: &App, k: &Kit, c: &CharterInfo) -> El {
    let busy = s.charters.busy.is_some() || !s.connected();
    let id = c.id.clone();
    let mut head = row()
        .w_full()
        .gap(8.0)
        .center_y()
        .child(text(c.name.clone()).font(k.ty.body_medium).color(k.c.text_strong).truncate().shrink())
        .child(text(c.id.clone()).font(k.ty.small.mono()).color(k.c.text_faint).truncate().shrink());
    if c.default {
        head = head.child(Badge::new("default").variant(BadgeVariant::Accent).build(k));
    }
    if c.builtin {
        head = head.child(Badge::new("Pi's own login").variant(BadgeVariant::Subtle).build(k));
    }
    let mut actions = row().w_full().gap(8.0).center_y().justify_end();
    if !c.default {
        let id = id.clone();
        actions = actions.child(small_button(k, "Make default", ButtonVariant::Ghost, busy, format!("charter-default-{}", c.id), move |s| {
            s.make_default_charter(&id)
        }));
    }
    if !c.builtin && !c.default {
        let confirming = s.charters.confirm_remove.as_deref() == Some(c.id.as_str());
        let id = id.clone();
        actions = actions.child(small_button(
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
        .gap(10.0)
        .px(16.0)
        .py(14.0)
        .radius(10.0)
        .fill(k.c.surface_raised_base)
        .border(1.0, if c.default { k.c.border_focus } else { k.c.border_weak })
        .child(head);
    if !c.default {
        card = card.child(actions);
    }

    if let Some(edit) = s.charters.descriptions.get(&c.id) {
        let (sid, eid) = (id.clone(), id.clone());
        let changed = edit.text.trim() != c.description.as_deref().unwrap_or("").trim();
        card = card.child(
            row()
                .w_full()
                .gap(8.0)
                .center_y()
                .child(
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
                )
                .child({
                    let id = id.clone();
                    small_button(k, "Save", ButtonVariant::Outline, busy || !changed, format!("charter-desc-save-{}", c.id), move |s| {
                        s.save_description(&id)
                    })
                }),
        );
    }

    // Credentials: kinds only, never values.
    let mut creds = col().w_full().gap(4.0);
    if c.credentials.is_empty() {
        creds = creds.child(text("No credentials yet: add an API key or log in to a subscription.").font(k.ty.small).color(k.c.warning.icon));
    }
    for cred in &c.credentials {
        let what = match cred.kind.as_str() {
            "api_key" => "API key: set",
            "oauth" => "subscription login: signed in",
            _ => "stored",
        };
        let mut line = row()
            .key(format!("charter-cred-{}-{}", c.id, cred.provider))
            .w_full()
            .gap(8.0)
            .center_y()
            .child(rune::el().size(7.0, 7.0).radius(3.5).fill(k.c.success.icon))
            .child(text(cred.provider.clone()).font(k.ty.small.mono()).color(k.c.text_base).truncate().shrink())
            .child(text(what).font(k.ty.small).color(k.c.text_muted).grow(1.0).shrink().truncate());
        if !c.builtin {
            let (id, provider) = (id.clone(), cred.provider.clone());
            line = line.child(small_button(k, "Clear", ButtonVariant::Ghost, busy, format!("charter-clear-{}-{}", c.id, cred.provider), move |s| {
                s.clear_charter_credential(&id, &provider)
            }));
        }
        creds = creds.child(line);
    }
    card = card.child(creds);

    if c.builtin {
        card = card.child(
            text(format!("{} (Pi's own credentials). Change them with pi auth login, or /login in Pi.", c.agent_dir))
                .font(k.ty.small)
                .color(k.c.text_faint)
                .wrap_anywhere(),
        );
    } else {
        let picked = s.charters.provider.get(&c.id).copied().unwrap_or(0);
        let names: Vec<&str> = KEY_PROVIDERS.iter().map(|p| p.1).collect();
        let (pid, eid, sid) = (id.clone(), id.clone(), id.clone());
        let picker = SegmentedControl::new(&names, Some(picked))
            .label("Provider")
            .fit()
            .on_pick(move |s: &mut App, i, _| {
                s.charters.provider.insert(pid.clone(), i);
            })
            .build(k)
            .key(format!("charter-provider-{}", c.id));
        let typed = s.charters.keys.get(&c.id).is_some_and(|e| !e.text.trim().is_empty());
        let blank = secure_blank();
        let edit = s.charters.keys.get(&c.id).unwrap_or(&blank);
        let input = TextInput::new(edit)
            .label("API key")
            .placeholder(format!("paste the {} API key", KEY_PROVIDERS[picked.min(KEY_PROVIDERS.len() - 1)].1))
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
        card = card.child(row().child(picker)).child(row().w_full().gap(8.0).center_y().child(input).child(save));
        let login = {
            let id = id.clone();
            small_button(k, "Log in to Claude Pro/Max…", ButtonVariant::Outline, !s.connected(), format!("charter-login-{}", c.id), move |s| {
                s.login_charter(&id, "anthropic")
            })
        };
        card = card.child(
            row().w_full().gap(8.0).center_y().child(login).child(
                text(format!("Opens Terminal on helm charter login {}: Pi's own login, stored in {}/auth.json.", c.id, c.agent_dir))
                    .font(k.ty.small)
                    .color(k.c.text_faint)
                    .wrap_anywhere()
                    .grow(1.0)
                    .shrink(),
            ),
        );
    }
    let captains = if c.captains.is_empty() { "No captains sail under it.".to_string() } else { format!("Captains: {}", c.captains.join(", ")) };
    card.child(text(captains).font(k.ty.small).color(k.c.text_muted).wrap_anywhere())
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
            text("A charter is the account a captain sails under: its API keys and subscription logins. A captain, its crew, their summaries and side calls all use their charter's credentials; the bridge uses main. New captains get the charter whose description fits them best (when two or more have one), else the default. Keys are stored in the charter's own auth.json (mode 0600) and never shown again.")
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

/// The charter row of a captain's pane: which charter, why, and buttons to move it.
pub fn captain_charter_row(s: &App, k: &Kit, captain: &Captain) -> El {
    let current = captain.charter.clone().unwrap_or_else(|| "main".into());
    let mut r = col()
        .key("captain-charter")
        .w_full()
        .gap(6.0)
        .child(text("Charter").font(k.ty.small_medium).color(k.c.text_faint))
        .child(text(captain_charter_text(&s.charters, captain)).font(k.ty.ui).color(k.c.text_base).wrap_anywhere());
    if let Some(c) = s.charters.charter(&current) {
        r = r.child(text(credentials_text(c)).font(k.ty.small).color(k.c.text_faint).wrap_anywhere());
    }
    let all = s.charters.all();
    if all.len() > 1 {
        let names: Vec<&str> = all.iter().map(|c| c.name.as_str()).collect();
        let ids: Vec<String> = all.iter().map(|c| c.id.clone()).collect();
        let selected = ids.iter().position(|id| *id == current);
        let captain_id = captain.id.clone();
        r = r.child(
            SegmentedControl::new(&names, selected)
                .label("Charter")
                .fit()
                .on_pick(move |s: &mut App, i, _| {
                    if let Some(id) = ids.get(i)
                        && Some(i) != selected
                    {
                        s.set_captain_charter(&captain_id, id);
                    }
                })
                .build(k)
                .key("captain-charter-pick"),
        );
    }
    r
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
        c.credentials = vec![CharterCredential { provider: "openai".into(), kind: "api_key".into(), expires_at: None }];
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

    #[test]
    fn a_typed_key_is_dropped_after_saving_even_offline() {
        let mut s = App::default();
        s.charters.list = Some(list());
        s.charters.keys.insert("personal".into(), TextEdit::new("sk-FAKE").secure());
        s.save_charter_key("personal");
        assert!(s.charters.keys["personal"].text.is_empty());
        assert!(s.charters.keys["personal"].is_secure());
    }
}
