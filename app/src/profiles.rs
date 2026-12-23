//! Settings → Profiles: named sets of Pi credentials an agent uses ("cantrip uses
//! the Personal profile"). helmd keeps them (`profile.*`, src/protocol/profiles.ts) and answers
//! only which providers hold a credential and of what kind; an API key typed here is sent once and
//! then dropped from the field (a secure `TextEdit`).
//!
//! A subscription login (Claude Pro/Max, ChatGPT Plus/Pro) is Pi's own `pi auth login`, which needs
//! a terminal: `helm profile login <id> <provider>` runs in an inline terminal under the profile's
//! card (`terminal_view.rs` under a PTY host, docs/design/inline-command-runner.md "Other Run
//! buttons"). "Open in terminal" opens the user's terminal on it instead (`run::open_script`: the
//! default app for `.command` files, or `HELM_TERMINAL`). Either way the card waits for the
//! credential to show up in the profile's auth.json (helmd's `profile.changed`).

use std::collections::HashMap;
use std::path::Path;

use rune::{El, TextEdit, Tx, col, row, text};
use rune_kit::{Badge, BadgeVariant, Button, ButtonVariant, ControlSize, Kit, TextInput};
use serde_json::{Value, json};

use crate::client::{RpcError, codes};
use crate::protocol::{Agent, ProfileInfo, ProfileListResult};
use crate::state::App;

/// Pi's own login (`MAIN_PROFILE_ID` in src/protocol/profiles.ts): agents without a profile, Orchestrator and the router.
pub const MAIN_PROFILE: &str = "main";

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

/// Where a profile's "Add credentials" control is.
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
    pub profile: String,
    pub provider: String,
    /// The login runs in the app's inline terminal ([`login_run_key`]), not the user's terminal app.
    pub inline: bool,
}

/// The inline terminal of a profile's login.
pub fn login_run_key(profile: &str) -> crate::terminal_view::RunKey {
    ("profile-login".to_string(), profile.to_string())
}

#[derive(Default)]
pub struct Profiles {
    pub list: Option<ProfileListResult>,
    pub loading: bool,
    pub error: Option<String>,
    pub saved: Option<String>,
    /// What is being saved ("new", "<id>", "<id>/<provider>"), one at a time.
    pub busy: Option<String>,
    pub new_name: TextEdit,
    pub new_description: TextEdit,
    /// Description fields by profile id, filled from the list.
    pub descriptions: HashMap<String, TextEdit>,
    /// API key fields by profile id (secure).
    pub keys: HashMap<String, TextEdit>,
    /// The "Add credentials" step by profile id.
    pub add: HashMap<String, AddStep>,
    /// Terminal is open on a login; the list flips it to signed in when auth.json changes.
    pub waiting: Option<Waiting>,
    /// A profile whose Remove was pressed once.
    pub confirm_remove: Option<String>,
    /// After signing in again: the threads that stopped on the login, to restart on a click.
    pub retry_offer: Option<RetryOffer>,
}

/// "Restart the N threads that stopped on the login?"
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RetryOffer {
    pub profile: String,
    pub provider: String,
    pub threads: Vec<String>,
}

pub fn secure_blank() -> TextEdit {
    TextEdit::new("").secure()
}

/// Whether the provider has a subscription login in Pi.
pub fn has_login(provider: &str) -> bool {
    // Pi's subscription extensions (`pi-sub-anthropic`) register providers with a login and no key.
    provider.starts_with("pi-sub-") || PROVIDERS.iter().any(|p| p.0 == provider && p.2.is_some())
}

/// "Anthropic", "OpenAI", ...; an unknown provider shows its id.
pub fn provider_name(provider: &str) -> String {
    PROVIDERS.iter().find(|p| p.0 == provider).map_or_else(|| provider.to_string(), |p| p.1.to_string())
}

/// One row of a profile's Credentials block.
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

pub fn credential_rows(c: &ProfileInfo) -> Vec<CredentialRow> {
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

/// What can be added to a profile: each provider not yet set, by its valid methods.
pub fn add_options(c: &ProfileInfo) -> Vec<AddOption> {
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

/// Agents that could be moved under this profile (not already on it).
pub fn assignable<'a>(c: &ProfileInfo, roster: &'a [Agent]) -> Vec<&'a Agent> {
    roster.iter().filter(|x| !c.agents.contains(&x.id)).collect()
}

impl Profiles {
    pub fn profile(&self, id: &str) -> Option<&ProfileInfo> {
        self.list.as_ref()?.profiles.iter().find(|c| c.id == id)
    }

    /// The profiles an agent can be moved to, in list order.
    pub fn all(&self) -> &[ProfileInfo] {
        self.list.as_ref().map(|l| l.profiles.as_slice()).unwrap_or_default()
    }

    /// The step of a profile's "Add credentials" control.
    pub fn step(&self, id: &str) -> AddStep {
        self.add.get(id).cloned().unwrap_or_default()
    }

    /// Is this profile waiting for a login to this provider?
    pub fn waiting_for(&self, id: &str) -> Option<&Waiting> {
        self.waiting.as_ref().filter(|w| w.profile == id)
    }
}

fn profile_error(e: &RpcError) -> String {
    match e.code {
        codes::OFFLINE => "not connected to helmd".into(),
        codes::METHOD_NOT_FOUND | NOT_IMPLEMENTED => {
            "this helmd is older than the app and has no profiles: restart it (helm daemon stop, then helm daemon start)".into()
        }
        _ => e.message.clone(),
    }
}

/// A profile's credentials in words, without values: "anthropic subscription login, openai API key".
#[cfg(test)]
pub fn credentials_text(c: &ProfileInfo) -> String {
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

/// The agent's profile for display: its name and how it was chosen.
#[cfg(test)]
pub fn agent_profile_text(s: &Profiles, agent: &Agent) -> String {
    let id = agent.profile.as_deref().unwrap_or("main");
    let name = s.profile(id).map_or_else(|| id.to_string(), |c| c.name.clone());
    match &agent.profile_choice {
        Some(choice) if !choice.reason.is_empty() => format!("{name} profile ({})", choice.reason),
        _ => format!("{name} profile"),
    }
}

/// The name of the agent's profile ("Personal").
pub fn agent_profile_name(s: &Profiles, agent: &Agent) -> String {
    let id = agent.profile.as_deref().unwrap_or("main");
    s.profile(id).map_or_else(|| id.to_string(), |c| c.name.clone())
}

/// Where an agent's profile came from, in words.
pub fn profile_source(agent: &Agent) -> String {
    match &agent.profile_choice {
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

/// The script the terminal runs for a login: `helm profile login <id> <provider>`, quoted for sh.
pub fn login_script(helm: &Path, profile: &str, provider: &str) -> String {
    let q = |s: &str| format!("'{}'", s.replace('\'', "'\\''"));
    format!(
        "#!/bin/sh\n# Opened by Helm.app: log the profile into a subscription with Pi's own login.\nexec {} profile login {} {}\n",
        q(&helm.display().to_string()),
        q(profile),
        q(provider)
    )
}

impl App {
    fn profile_call(&self, method: &str, params: Value, done: impl FnOnce(&mut App, &mut Tx, crate::client::Reply) + Send + 'static) {
        if let Some(client) = &self.client {
            client.call(method, params, done)
        }
    }

    pub fn load_profiles(&mut self) {
        if self.profiles.loading || self.client.is_none() {
            return;
        }
        self.profiles.loading = true;
        self.profile_call("profile.list", json!({}), |s, _, reply| {
            s.profiles.loading = false;
            match reply {
                Ok(v) => {
                    s.profiles.error = None;
                    s.apply_profiles(serde_json::from_value(v).unwrap_or_default());
                }
                Err(e) if e.code == codes::OFFLINE => {}
                Err(e) => s.profiles.error = Some(profile_error(&e)),
            }
        });
    }

    pub fn apply_profiles(&mut self, list: ProfileListResult) {
        for c in &list.profiles {
            let desc = c.description.clone().unwrap_or_default();
            // Keep what is being typed; refresh fields that still show the stored text.
            let stored = self.profiles.profile(&c.id).and_then(|old| old.description.clone()).unwrap_or_default();
            let edit = self.profiles.descriptions.entry(c.id.clone()).or_default();
            if edit.text.is_empty() || edit.text == stored {
                *edit = TextEdit::new(&desc);
            }
        }
        // The login the card waited for is there now (and helmd no longer calls it broken): signed in.
        if let Some(w) = self.profiles.waiting.clone()
            && list.profiles.iter().any(|c| {
                c.id == w.profile
                    && c.credentials.iter().any(|k| k.provider == w.provider && k.kind == "oauth")
                    && !c.auth_problems.iter().any(|p| p.provider == w.provider)
            })
        {
            // What stopped on the broken login, to offer a restart.
            let stopped = self.profiles.problem(&w.profile, &w.provider).map(|p| p.threads.clone()).unwrap_or_default();
            self.profiles.retry_offer =
                (!stopped.is_empty()).then(|| RetryOffer { profile: w.profile.clone(), provider: w.provider.clone(), threads: stopped });
            self.profiles.waiting = None;
            self.profiles.error = None;
            self.terminals.discard(&login_run_key(&w.profile));
            self.profiles.saved = Some(format!("Signed in to {}. Its captains use it from their next run.", provider_name(&w.provider)));
        }
        self.profiles.list = Some(list);
    }

    /// Run a `profile.*` change and show the refreshed list (`profile` in the answer) or the error.
    fn profile_change(&mut self, busy: String, method: &'static str, params: Value, saved: &'static str) {
        if !self.connected() {
            self.profiles.error = Some("not connected to helmd".into());
            return;
        }
        self.profiles.busy = Some(busy);
        self.profiles.error = None;
        self.profiles.saved = None;
        self.profile_call(method, params, move |s, _, reply| {
            s.profiles.busy = None;
            match reply {
                Ok(_) => {
                    s.profiles.saved = Some(saved.into());
                    s.load_profiles();
                }
                Err(e) => s.profiles.error = Some(profile_error(&e)),
            }
        });
    }

    pub fn create_profile(&mut self) {
        let name = self.profiles.new_name.text.trim().to_string();
        if name.is_empty() {
            return;
        }
        let description = self.profiles.new_description.text.trim().to_string();
        let mut params = json!({ "name": name });
        if !description.is_empty() {
            params["description"] = json!(description);
        }
        self.profiles.new_name = TextEdit::default();
        self.profiles.new_description = TextEdit::default();
        self.profile_change("new".into(), "profile.create", params, "Profile added. Give it credentials: an API key, or a subscription login.");
    }

    pub fn save_description(&mut self, id: &str) {
        let text = self.profiles.descriptions.get(id).map(|e| e.text.trim().to_string()).unwrap_or_default();
        let description = if text.is_empty() { Value::Null } else { Value::String(text) };
        self.profile_change(
            id.to_string(),
            "profile.update",
            json!({ "profileId": id, "patch": { "description": description } }),
            "Saved. New captains are matched against the descriptions.",
        );
    }

    /// Replace a profile's machine policy (`None` clears it: any machine).
    pub fn set_machine_policy(&mut self, profile: &str, policy: Option<Value>) {
        self.leases.policy_open = None;
        self.profile_change(
            profile.to_string(),
            "profile.update",
            json!({ "profileId": profile, "patch": { "machinePolicy": policy } }),
            "Machine policy saved.",
        );
    }

    pub fn make_default_profile(&mut self, id: &str) {
        self.profile_change(
            id.to_string(),
            "profile.setDefault",
            json!({ "profileId": id }),
            "Default profile changed. Existing captains keep theirs.",
        );
    }

    pub fn remove_profile(&mut self, id: &str) {
        if self.profiles.confirm_remove.as_deref() != Some(id) {
            self.profiles.confirm_remove = Some(id.to_string());
            return;
        }
        self.profiles.confirm_remove = None;
        self.profile_change(id.to_string(), "profile.delete", json!({ "profileId": id }), "Profile and its credentials removed.");
    }

    pub fn save_profile_key(&mut self, id: &str) {
        let key = self.profiles.keys.get(id).map(|e| e.text.trim().to_string()).unwrap_or_default();
        let AddStep::Key(provider) = self.profiles.step(id) else { return };
        if key.is_empty() {
            return;
        }
        // Sent once; the field forgets it now.
        self.profiles.keys.insert(id.to_string(), secure_blank());
        self.profiles.add.remove(id);
        self.profile_change(
            format!("{id}/{provider}"),
            "profile.setCredentials",
            json!({ "profileId": id, "set": { provider: key } }),
            "Key stored. Its captains use it from their next run.",
        );
    }

    /// Open the "Add credentials" step: `Choose`, a key form for a provider, or closed.
    pub fn set_add_step(&mut self, id: &str, step: AddStep) {
        self.profiles.keys.insert(id.to_string(), secure_blank());
        if step == AddStep::Closed {
            self.profiles.add.remove(id);
        } else {
            self.profiles.add.insert(id.to_string(), step);
        }
    }

    /// Pick an entry of "Add credentials": a login opens Terminal, a key opens its field.
    pub fn pick_add_option(&mut self, id: &str, provider: &str, method: Method) {
        match method {
            Method::Key => self.set_add_step(id, AddStep::Key(provider.to_string())),
            Method::Login => {
                self.set_add_step(id, AddStep::Closed);
                self.login_profile(id, provider);
            }
        }
    }

    pub fn cancel_login_wait(&mut self) {
        if let Some(w) = self.profiles.waiting.take() {
            self.terminals.discard(&login_run_key(&w.profile));
        }
        self.profiles.saved = None;
    }

    /// "Restart": the threads of the profile that stopped on its login go on (`profile.retry`).
    pub fn retry_profile(&mut self, id: &str) {
        self.profiles.retry_offer = None;
        let id = id.to_string();
        self.profile_call("profile.retry", json!({ "profileId": id }), move |s, _, reply| match reply {
            Ok(v) => {
                let n = v.get("resumed").and_then(Value::as_array).map_or(0, Vec::len);
                s.profiles.saved = Some(format!("Restarted {n} thread{}.", if n == 1 { "" } else { "s" }));
            }
            Err(e) => s.profiles.error = Some(profile_error(&e)),
        });
    }

    pub fn clear_profile_credential(&mut self, id: &str, provider: &str) {
        self.profile_change(
            format!("{id}/{provider}"),
            "profile.setCredentials",
            json!({ "profileId": id, "clear": [provider] }),
            "Signed out or removed.",
        );
    }

    /// Run `helm profile login <id> <provider>` (Pi's login needs a terminal) in an inline
    /// terminal under the card; the user's terminal app when that cannot start.
    pub fn login_profile(&mut self, id: &str, provider: &str) {
        match self.login_inline(id, provider) {
            Ok(()) => {
                self.profiles.error = None;
                self.profiles.saved = None;
                self.profiles.waiting = Some(Waiting { profile: id.to_string(), provider: provider.to_string(), inline: true });
            }
            Err(_) => self.login_profile_in_terminal(id, provider),
        }
    }

    /// The login in a PTY of the app's own (a host process, so it outlives an app relaunch).
    fn login_inline(&mut self, id: &str, provider: &str) -> Result<(), String> {
        if cfg!(test) {
            return Err("no PTY in tests".into());
        }
        let to_ui = self.client.as_ref().map(|c| c.to_ui()).ok_or("not connected to helmd")?;
        let key = login_run_key(id);
        self.terminals.discard(&key);
        // The host writes pid, exit and output.log into a result directory; nobody reads them here.
        let dir = std::env::temp_dir().join(format!("helm-profile-login-{id}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
        let script = login_script(&crate::client::helm_bin(), id, provider);
        let cwd = crate::run::home().unwrap_or_else(std::env::temp_dir);
        let spec = crate::pty::Spec {
            script: &script,
            interpreter: "sh",
            cwd: &cwd,
            result: Some(&dir),
            share_output: false,
            size: (self.terminals.cols, crate::terminal_view::ROWS),
            env: crate::pty::login_env(),
        };
        let t = crate::terminal_view::start(&spec, key.clone(), to_ui)?;
        self.terminals.insert(key, t);
        Ok(())
    }

    /// Open the user's terminal app on `helm profile login <id> <provider>` ("Open in terminal").
    pub fn login_profile_in_terminal(&mut self, id: &str, provider: &str) {
        self.terminals.discard(&login_run_key(id));
        let script = login_script(&crate::client::helm_bin(), id, provider);
        let path = std::env::temp_dir().join(format!("helm-profile-login-{id}.command"));
        let opened = std::fs::write(&path, script)
            .and_then(|()| {
                use std::os::unix::fs::PermissionsExt;
                std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o700))
            })
            .map_err(|e| e.to_string())
            .and_then(|()| crate::run::open_script(&path));
        match opened {
            Ok(()) => {
                self.profiles.error = None;
                self.profiles.saved = None;
                self.profiles.waiting = Some(Waiting { profile: id.to_string(), provider: provider.to_string(), inline: false });
            }
            Err(_) => {
                let app = crate::run::terminal_name();
                self.profiles.error = Some(format!("could not open {app}; run this in a terminal: helm profile login {id} {provider}"));
            }
        }
    }

    /// Move an agent to another profile (`agent.update`); its threads switch on their next run.
    pub fn set_agent_profile(&mut self, agent: &str, profile: &str) {
        let (agent, profile) = (agent.to_string(), profile.to_string());
        self.profile_call("agent.update", json!({ "agentId": agent, "patch": { "profile": profile } }), move |s, _, reply| match reply {
            Ok(_) => {
                s.load_agent(&agent);
                s.load_profiles();
            }
            Err(e) => s.profiles.error = Some(profile_error(&e)),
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
fn credentials_block(s: &App, k: &Kit, c: &ProfileInfo, busy: bool) -> El {
    let id = c.id.clone();
    let step = s.profiles.step(&c.id);
    let mut block = col().key(format!("profile-creds-{}", c.id)).w_full().gap(6.0).child(label(k, "Credentials"));
    let mut rows = credential_rows(c);
    // A login that failed with no credential left (never set, or signed out) still has its row.
    let known: Vec<String> = rows.iter().map(|r| r.provider.clone()).collect();
    for p in c.auth_problems.iter().filter(|p| !known.contains(&p.provider)) {
        let kind = crate::login_fix::method_for(c, &p.provider);
        rows.push(CredentialRow {
            provider: p.provider.clone(),
            name: provider_name(&p.provider),
            how: "No credential".into(),
            kind,
            editable: false,
        });
    }
    let waiting = s.profiles.waiting_for(&c.id).cloned();
    if let Some(offer) = s.profiles.retry_offer.as_ref().filter(|o| o.profile == c.id) {
        let n = offer.threads.len();
        let id = c.id.clone();
        block = block.child(
            row()
                .key(format!("profile-retry-{}", c.id))
                .w_full()
                .gap(8.0)
                .center_y()
                .child(dot(k, k.c.success.icon))
                .child(crate::ui::para(
                    text(format!(
                        "Signed in to {}. {n} thread{} stopped on the login.",
                        provider_name(&offer.provider),
                        if n == 1 { "" } else { "s" }
                    ))
                    .font(k.ty.small)
                    .color(k.c.text_base),
                ))
                .child(small_button(k, "Restart them", ButtonVariant::Submit, busy, format!("profile-retry-go-{}", c.id), {
                    let id = id.clone();
                    move |s| s.retry_profile(&id)
                }))
                .child(small_button(k, "Not now", ButtonVariant::Ghost, false, format!("profile-retry-skip-{}", c.id), |s| {
                    s.profiles.retry_offer = None
                })),
        );
    }
    if rows.is_empty() && waiting.is_none() {
        block = block.child(crate::ui::para(text("Nothing yet: add a subscription login or an API key.").font(k.ty.small).color(k.c.warning.icon)));
    }
    for r in &rows {
        let problem = c.auth_problems.iter().find(|p| p.provider == r.provider);
        let mut detail = col()
            .gap(1.0)
            .grow(1.0)
            .shrink()
            .child(crate::ui::para(text(r.name.clone()).font(k.ty.ui_medium).color(k.c.text_base)))
            .child(crate::ui::para(text(r.how.clone()).font(k.ty.small).color(k.c.text_muted)));
        if let Some(p) = problem {
            detail = detail
                .child(crate::ui::para(
                    text(crate::login_fix::words(c, p))
                        .key(format!("profile-problem-{}-{}", c.id, r.provider))
                        .font(k.ty.small_medium)
                        .color(k.c.danger.icon),
                ))
                .child(crate::ui::para(text(p.message.clone()).font(k.ty.small).color(k.c.text_faint)));
            if !p.users.is_empty() {
                detail = detail.child(crate::ui::para(
                    text(format!("Used by {}", p.users.join(", ")))
                        .key(format!("profile-problem-users-{}-{}", c.id, r.provider))
                        .font(k.ty.small)
                        .color(k.c.text_muted),
                ));
            }
        }
        let dot_color = if problem.is_some() {
            k.c.danger.icon
        } else if r.editable {
            k.c.success.icon
        } else {
            k.c.text_faint
        };
        let line = row().w_full().gap(8.0).center_y().child(dot(k, dot_color)).child(detail);
        let mut item = col().key(format!("profile-cred-{}-{}", c.id, r.provider)).w_full().gap(2.0).child(line);
        if let Some(p) = problem.filter(|p| s.profiles.waiting_for(&c.id).is_none_or(|w| w.provider != p.provider)) {
            // The fix, right on the row: the login (or the key field) for this provider.
            item = item.child(row().w_full().gap(4.0).px(15.0).child(crate::login_fix::fix_button(
                k,
                format!("profile-fix-{}-{}", c.id, r.provider),
                c,
                p,
                ButtonVariant::Submit,
            )));
        }
        if !c.builtin && r.editable {
            // The action (sign out / remove) and a quiet way to swap the method, under the text.
            let mut actions = row().w_full().gap(4.0).px(15.0).flex_wrap();
            let (cid, provider) = (id.clone(), r.provider.clone());
            let name = if r.kind == Method::Login { "Sign out" } else { "Remove" };
            actions =
                actions.child(small_button(k, name, ButtonVariant::Outline, busy, format!("profile-clear-{}-{}", c.id, r.provider), move |s| {
                    s.clear_profile_credential(&cid, &provider)
                }));
            if step != AddStep::Key(r.provider.clone()) {
                let (cid, provider) = (id.clone(), r.provider.clone());
                let name = if r.kind == Method::Login { "Use a key instead" } else { "Replace\u{2026}" };
                actions =
                    actions.child(small_button(k, name, ButtonVariant::Ghost, busy, format!("profile-replace-{}-{}", c.id, r.provider), move |s| {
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
    if let Some(w) = waiting {
        let cid = id.clone();
        let run_key = login_run_key(&c.id);
        let term = w.inline.then(|| s.terminals.get(&run_key)).flatten();
        let ended = term.filter(|t| !t.running()).and_then(|t| t.exit);
        let status = match (w.inline, ended) {
            (false, _) => format!("Waiting for login in {}\u{2026}", crate::run::terminal_name()),
            (true, None) => "Logging in below\u{2026}".to_string(),
            (true, Some(code)) => format!("The login ended (exit {code}) without a credential."),
        };
        let note = if w.inline {
            format!("Pi's login stores it in {}/auth.json; this updates when it finishes. Answer its prompts in the terminal below.", c.agent_dir)
        } else {
            format!(
                "{} is running Pi's login, which stores it in {}/auth.json. This updates when it finishes.",
                capitalized(&crate::run::terminal_name()),
                c.agent_dir
            )
        };
        let (oid, oprov) = (c.id.clone(), w.provider.clone());
        let open_external = w.inline.then(|| {
            small_button(k, "Open in terminal", ButtonVariant::Ghost, false, format!("profile-wait-open-{}", c.id), move |s| {
                s.login_profile_in_terminal(&oid, &oprov)
            })
        });
        block = block.child(
            col()
                .key(format!("profile-waiting-{}", c.id))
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
                                .child(crate::ui::para(text(status).font(k.ty.small).color(k.c.warning.icon))),
                        )
                        .child(small_button(k, "Cancel", ButtonVariant::Ghost, false, format!("profile-wait-cancel-{}", c.id), move |s| {
                            let _ = &cid;
                            s.cancel_login_wait()
                        })),
                )
                .child(crate::ui::para(text(note).font(k.ty.small).color(k.c.text_faint)).px(15.0))
                .children(term.map(|t| crate::terminal_view::view(t, &run_key, &format!("profile-login-{}", c.id))))
                .children(open_external.map(|b| row().w_full().px(15.0).child(b))),
        );
    }
    if c.builtin {
        return block;
    }
    match step {
        AddStep::Key(provider) => {
            if !rows.iter().any(|r| r.provider == provider) {
                block = block.child(key_form(s, k, c, &provider, busy));
            }
        }
        AddStep::Choose => {
            let mut options = row().key(format!("profile-add-options-{}", c.id)).w_full().gap(6.0).flex_wrap();
            for o in add_options(c) {
                let (cid, provider, method) = (id.clone(), o.provider, o.method);
                options = options.child(small_button(
                    k,
                    &o.label,
                    ButtonVariant::Outline,
                    busy,
                    format!("profile-add-{}-{}-{}", c.id, o.provider, if o.method == Method::Login { "login" } else { "key" }),
                    move |s| s.pick_add_option(&cid, provider, method),
                ));
            }
            let cid = id.clone();
            options = options.child(small_button(k, "Cancel", ButtonVariant::Ghost, false, format!("profile-add-cancel-{}", c.id), move |s| {
                s.set_add_step(&cid, AddStep::Closed)
            }));
            block = block.child(options);
        }
        AddStep::Closed => {
            if !add_options(c).is_empty() && s.profiles.waiting_for(&c.id).is_none() {
                let cid = id.clone();
                block = block.child(row().w_full().child(small_button(
                    k,
                    "Add credentials\u{2026}",
                    ButtonVariant::Outline,
                    !s.connected(),
                    format!("profile-add-open-{}", c.id),
                    move |s| s.set_add_step(&cid, AddStep::Choose),
                )));
            }
        }
    }
    block
}

fn key_form(s: &App, k: &Kit, c: &ProfileInfo, provider: &str, busy: bool) -> El {
    let id = c.id.clone();
    let (eid, sid, cid) = (id.clone(), id.clone(), id.clone());
    let typed = s.profiles.keys.get(&c.id).is_some_and(|e| !e.text.trim().is_empty());
    let blank = secure_blank();
    let edit = s.profiles.keys.get(&c.id).unwrap_or(&blank);
    let input = TextInput::new(edit)
        .label(format!("{} API key", provider_name(provider)))
        .placeholder("paste the key".to_string())
        .width(None)
        .secure()
        .disabled(!s.connected())
        .on_edit(move |s: &mut App| s.profiles.keys.entry(eid.clone()).or_insert_with(secure_blank))
        .on_submit(move |s: &mut App, _: &mut Tx| s.save_profile_key(&sid))
        .build(k)
        .key(format!("profile-key-{}", c.id))
        .grow(1.0)
        .shrink();
    let save = {
        let id = id.clone();
        small_button(k, "Save key", ButtonVariant::Submit, busy || !typed, format!("profile-key-save-{}", c.id), move |s| s.save_profile_key(&id))
    };
    let cancel = small_button(k, "Cancel", ButtonVariant::Ghost, false, format!("profile-key-cancel-{}", c.id), move |s| {
        s.set_add_step(&cid, AddStep::Closed)
    });
    col().w_full().gap(6.0).child(input.w_full()).child(row().w_full().gap(8.0).justify_end().child(cancel).child(save))
}

fn agents_block(s: &App, k: &Kit, c: &ProfileInfo, busy: bool) -> El {
    let mut b = col().key(format!("profile-agents-{}", c.id)).w_full().gap(6.0).child(label(k, "Captains"));
    if c.agents.is_empty() {
        b = b.child(crate::ui::para(text("No captain uses it.").font(k.ty.ui).color(k.c.text_base)));
    } else {
        // Each opens that agent's settings page.
        let mut using = row().w_full().gap(4.0).flex_wrap();
        for cap in &c.agents {
            let target = cap.clone();
            let name = s.roster.iter().find(|r| r.agent.id == *cap).map_or_else(|| cap.clone(), |r| r.agent.name.clone());
            using = using.child(small_button(k, &name, ButtonVariant::Outline, false, format!("profile-open-{}-{}", c.id, cap), move |s| {
                s.select(crate::state::View::AgentSettings(target.clone()))
            }));
        }
        b = b.child(using);
    }
    let free = assignable(c, &s.roster.iter().map(|r| r.agent.clone()).collect::<Vec<_>>())
        .into_iter()
        .map(|x| (x.id.clone(), if x.name.is_empty() { x.id.clone() } else { x.name.clone() }))
        .collect::<Vec<_>>();
    if !free.is_empty() {
        let mut moves =
            row().w_full().gap(6.0).center_y().flex_wrap().child(crate::ui::line(text("Move here:").font(k.ty.small).color(k.c.text_faint)));
        for (cap, name) in free {
            let profile = c.id.clone();
            let cap2 = cap.clone();
            moves = moves.child(small_button(k, &name, ButtonVariant::Ghost, busy, format!("profile-assign-{}-{}", c.id, cap), move |s| {
                s.set_agent_profile(&cap2, &profile)
            }));
        }
        b = b.child(moves);
    }
    b
}

fn profile_card(s: &App, k: &Kit, layer: &mut Vec<El>, c: &ProfileInfo) -> El {
    let busy = s.profiles.busy.is_some() || !s.connected();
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
    if c.machine_policy.as_ref().is_some_and(|p| p.mode != "any") {
        head = head.child(
            rune::icon(&crate::lease::LOCK, 13.0)
                .color(k.c.warning.icon)
                .key(format!("profile-head-lock-{}", c.id))
                .help("Only some machines may run this profile"),
        );
    }
    if c.builtin {
        head = head.child(Badge::new("Pi's own login").variant(BadgeVariant::Subtle).build(k));
    }
    head = head.child(rune::el().grow(1.0));
    if !c.default {
        let id = id.clone();
        head = head.child(small_button(k, "Make default", ButtonVariant::Ghost, busy, format!("profile-default-{}", c.id), move |s| {
            s.make_default_profile(&id)
        }));
    }
    if !c.builtin && !c.default {
        let confirming = s.profiles.confirm_remove.as_deref() == Some(c.id.as_str());
        let id = id.clone();
        head = head.child(small_button(
            k,
            if confirming { "Remove, with its credentials?" } else { "Remove" },
            if confirming { ButtonVariant::Danger } else { ButtonVariant::Ghost },
            busy || !c.agents.is_empty(),
            format!("profile-remove-{}", c.id),
            move |s| s.remove_profile(&id),
        ));
    }
    let mut card = col()
        .key(format!("profile-{}", c.id))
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
            text(format!("Pi's own captain directory, {}: change its credentials with pi auth login, or /login in Pi.", c.agent_dir))
                .font(k.ty.small)
                .color(k.c.text_faint),
        ));
    }

    if let Some(edit) = s.profiles.descriptions.get(&c.id) {
        let (sid, eid) = (id.clone(), id.clone());
        let changed = edit.text.trim() != c.description.as_deref().unwrap_or("").trim();
        let mut r = row().w_full().gap(8.0).items_end().child(
            TextInput::new(edit)
                .label("Description")
                .placeholder("What it is for, e.g. \"my personal projects\": new captains are matched against it".to_string())
                .width(None)
                .disabled(!s.connected())
                .on_edit(move |s: &mut App| s.profiles.descriptions.entry(eid.clone()).or_default())
                .on_submit(move |s: &mut App, _: &mut Tx| s.save_description(&sid))
                .build(k)
                .key(format!("profile-desc-{}", c.id))
                .grow(1.0)
                .shrink(),
        );
        if changed {
            let id = id.clone();
            r = r.child(small_button(k, "Save", ButtonVariant::Outline, busy, format!("profile-desc-save-{}", c.id), move |s| {
                s.save_description(&id)
            }));
        }
        card = card.child(r);
    }

    card.child(credentials_block(s, k, c, busy)).child(crate::lease::policy_block(s, k, layer, c, busy)).child(agents_block(s, k, c, busy))
}

fn new_profile(s: &App, k: &Kit) -> El {
    let typed = !s.profiles.new_name.text.trim().is_empty();
    let busy = s.profiles.busy.is_some() || !s.connected();
    col()
        .key("profile-new")
        .w_full()
        .gap(8.0)
        .px(16.0)
        .py(14.0)
        .radius(10.0)
        .border(1.0, k.c.border_weak)
        .child(text("New profile").font(k.ty.ui_medium).color(k.c.text_base))
        .child(
            TextInput::new(&s.profiles.new_name)
                .label("Name")
                .placeholder("e.g. Personal".to_string())
                .width(None)
                .disabled(!s.connected())
                .on_edit(|s: &mut App| &mut s.profiles.new_name)
                .on_submit(|s: &mut App, _: &mut Tx| s.create_profile())
                .build(k)
                .key("profile-new-name"),
        )
        .child(
            TextInput::new(&s.profiles.new_description)
                .label("Description")
                .placeholder("what it is for, e.g. \"my personal side projects\"".to_string())
                .width(None)
                .disabled(!s.connected())
                .on_edit(|s: &mut App| &mut s.profiles.new_description)
                .on_submit(|s: &mut App, _: &mut Tx| s.create_profile())
                .build(k)
                .key("profile-new-description"),
        )
        .child(row().w_full().justify_end().child(small_button(
            k,
            "Add profile",
            ButtonVariant::Submit,
            busy || !typed,
            "profile-new-add".into(),
            |s| s.create_profile(),
        )))
}

/// The Profiles section of Settings.
pub fn profiles_section(s: &App, k: &Kit, layer: &mut Vec<El>) -> El {
    let mut c = col()
        .key("settings-profiles")
        .w_full()
        .gap(12.0)
        .child(text("Profiles").font(k.ty.body_medium).color(k.c.text_strong))
        .child(
            text("A profile is the account a captain uses: its API keys and subscription logins. A captain, its crew, their summaries and side calls all use their profile's credentials; Admiral uses main. New captains get the profile whose description fits them best (when two or more have one), else the default. Keys are stored in the profile's own auth.json (mode 0600) and never shown again.")
                .font(k.ty.ui)
                .color(k.c.text_muted)
                .wrap_anywhere()
                .shrink(),
        );
    if let Some(err) = &s.profiles.error {
        c = c.child(text(err.clone()).key("profiles-error").font(k.ty.small).color(k.c.danger.icon).wrap_anywhere());
    } else if let Some(saved) = &s.profiles.saved {
        c = c.child(text(saved.clone()).key("profiles-saved").font(k.ty.small).color(k.c.success.icon).wrap_anywhere());
    }
    for profile in s.profiles.all() {
        c = c.child(profile_card(s, k, layer, profile));
    }
    if s.profiles.list.is_some() {
        c = c.child(new_profile(s, k));
    }
    c
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::protocol::{ProfileChoice, ProfileCredentialStatus};

    fn list() -> ProfileListResult {
        serde_json::from_value(json!({
            "profiles": [
                { "id": "main", "name": "Main", "default": true, "builtin": true, "agentDir": "/Users/you/.pi/agent",
                  "credentials": [{ "provider": "anthropic", "kind": "oauth", "expiresAt": "2026-12-01T00:00:00.000Z" }], "agents": ["board"] },
                { "id": "personal", "name": "Personal", "description": "my side projects", "default": false, "builtin": false,
                  "agentDir": "/Users/you/.helm/profiles/personal", "credentials": [], "agents": [] }
            ],
            "defaultId": "main"
        }))
        .unwrap()
    }

    #[test]
    fn the_list_parses_without_secrets_and_describes_credentials_by_kind() {
        let l = list();
        assert_eq!(credentials_text(&l.profiles[0]), "anthropic subscription login");
        assert_eq!(credentials_text(&l.profiles[1]), "No credentials yet.");
        let mut c = l.profiles[1].clone();
        c.credentials = vec![ProfileCredentialStatus { provider: "openai".into(), kind: "api_key".into(), ..Default::default() }];
        assert_eq!(credentials_text(&c), "openai API key");
    }

    #[test]
    fn a_agent_shows_its_profile_name_and_why() {
        let mut s = Profiles { list: Some(list()), ..Default::default() };
        let mut agent = Agent { id: "cantrip".into(), ..Default::default() };
        assert_eq!(agent_profile_text(&s, &agent), "Main profile");
        agent.profile = Some("personal".into());
        agent.profile_choice = Some(ProfileChoice { by: "classifier".into(), reason: "classifier: Personal 0.91".into(), ..Default::default() });
        assert_eq!(agent_profile_text(&s, &agent), "Personal profile (classifier: Personal 0.91)");
        s.list = None;
        assert_eq!(agent_profile_text(&s, &agent), "personal profile (classifier: Personal 0.91)");
    }

    #[test]
    fn the_login_script_quotes_everything() {
        let script = login_script(Path::new("/Users/o'neil/helm/bin/helm"), "personal", "anthropic");
        assert!(script.starts_with("#!/bin/sh\n"));
        assert!(script.ends_with("exec '/Users/o'\\''neil/helm/bin/helm' profile login 'personal' 'anthropic'\n"));
    }

    fn info(credentials: serde_json::Value) -> ProfileInfo {
        serde_json::from_value(json!({ "id": "p", "name": "P", "agentDir": "/x", "credentials": credentials, "agents": ["a"] })).unwrap()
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
        let labels = |c: &ProfileInfo| add_options(c).into_iter().map(|o| o.label).collect::<Vec<_>>();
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
    fn agents_to_assign_are_those_not_already_under_it() {
        let c = info(json!([]));
        let roster = [Agent { id: "a".into(), ..Default::default() }, Agent { id: "b".into(), ..Default::default() }];
        let ids: Vec<&str> = assignable(&c, &roster).iter().map(|x| x.id.as_str()).collect();
        assert_eq!(ids, ["b"]);
    }

    #[test]
    fn an_inline_login_terminal_goes_when_the_login_lands_or_is_cancelled() {
        use crate::terminal_view::{ROWS, Terminal};
        let mut s = App::default();
        let key = login_run_key("personal");
        s.terminals.insert(key.clone(), Terminal::replay(40, ROWS, b"Open this URL to log in"));
        s.profiles.waiting = Some(Waiting { profile: "personal".into(), provider: "openai-codex".into(), inline: true });
        s.apply_profiles(list());
        assert!(s.terminals.get(&key).is_some(), "kept while the login runs");
        let mut signed = list();
        signed.profiles[1].credentials =
            vec![ProfileCredentialStatus { provider: "openai-codex".into(), kind: "oauth".into(), ..Default::default() }];
        s.apply_profiles(signed);
        assert!(s.profiles.waiting.is_none());
        assert!(s.terminals.get(&key).is_none(), "the login's terminal goes with the wait");
        s.terminals.insert(key.clone(), Terminal::replay(40, ROWS, b"..."));
        s.profiles.waiting = Some(Waiting { profile: "personal".into(), provider: "openai-codex".into(), inline: true });
        s.cancel_login_wait();
        assert!(s.terminals.get(&key).is_none());
    }

    #[test]
    fn a_login_the_card_waits_for_flips_to_signed_in_when_the_list_shows_it() {
        let mut s = App::default();
        s.profiles.waiting = Some(Waiting { profile: "personal".into(), provider: "anthropic".into(), inline: false });
        s.apply_profiles(list());
        assert!(s.profiles.waiting.is_some(), "still no login in personal");
        let mut signed = list();
        signed.profiles[1].credentials = vec![ProfileCredentialStatus { provider: "anthropic".into(), kind: "oauth".into(), ..Default::default() }];
        s.apply_profiles(signed);
        assert!(s.profiles.waiting.is_none());
        assert!(s.profiles.saved.as_deref().unwrap().starts_with("Signed in to Anthropic"));
        // A key for the provider is not the login being waited for.
        s.profiles.waiting = Some(Waiting { profile: "personal".into(), provider: "openai-codex".into(), inline: true });
        s.apply_profiles(list());
        assert!(s.profiles.waiting.is_some());
        s.cancel_login_wait();
        assert!(s.profiles.waiting.is_none());
    }

    #[test]
    fn choosing_a_key_opens_its_field_and_a_saved_key_closes_it_and_is_dropped() {
        let mut s = App::default();
        s.profiles.list = Some(list());
        s.pick_add_option("personal", "google", Method::Key);
        assert_eq!(s.profiles.step("personal"), AddStep::Key("google".into()));
        s.profiles.keys.insert("personal".into(), TextEdit::new("sk-FAKE").secure());
        s.save_profile_key("personal");
        assert_eq!(s.profiles.step("personal"), AddStep::Closed);
        assert!(s.profiles.keys["personal"].text.is_empty());
    }

    #[test]
    fn a_typed_key_is_dropped_after_saving_even_offline() {
        let mut s = App::default();
        s.profiles.list = Some(list());
        s.set_add_step("personal", AddStep::Key("anthropic".into()));
        s.profiles.keys.insert("personal".into(), TextEdit::new("sk-FAKE").secure());
        s.save_profile_key("personal");
        assert!(s.profiles.keys["personal"].text.is_empty());
        assert!(s.profiles.keys["personal"].is_secure());
    }
}
