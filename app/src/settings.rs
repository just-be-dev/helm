//! Settings: the provider credentials the Orchestrator router's classifier needs, entered here instead
//! of in environment variables. helmd stores them in Pi's auth.json (`settings.setCredentials`)
//! and answers only whether each is set (`settings.get`); a secret typed here is sent once and
//! then dropped from the field (Rune's secure `TextEdit` wipes its buffers).
//!
//! "Test" sends `/helm-doctor --live` to Orchestrator the app hosts and shows its answer.

use std::collections::{HashMap, HashSet};

use rune::{Color, El, ScrollSpec, Tx, col, row, text};
use rune_kit::{Button, ButtonVariant, Checkbox, ControlSize, Kit, TextInput};

use crate::ui;
use serde_json::{Map, Value, json};

use crate::client::{RpcError, codes};
use crate::protocol::{ClassifierCandidateStatus, CredentialStatus, SettingsGetResult, SettingsMcpResult, UpdateStatus};
use crate::state::{App, View};

/// A group of fields saved together.
pub struct Group {
    pub key: &'static str,
    pub title: &'static str,
    pub blurb: &'static str,
    pub fields: &'static [&'static str],
}

pub const CLOUDFLARE: Group = Group {
    key: "cloudflare",
    title: "Cloudflare Workers AI",
    blurb: "Clef and Clef Flash, the default classifiers. An API token that may run Workers AI, and your account ID.",
    fields: &["cloudflareApiKey", "cloudflareAccountId"],
};
pub const GATEWAY: Group = Group {
    key: "gateway",
    title: "Cloudflare AI Gateway",
    blurb: "Optional: send the Workers AI calls through a gateway. Without a token the Cloudflare API key authenticates to it.",
    fields: &["cloudflareGatewayId", "cloudflareGatewayToken"],
};

const SECRET_FIELDS: &[&str] = &["cloudflareApiKey", "cloudflareGatewayToken"];
const GATEWAY_FIELDS: &[&str] = &["cloudflareGatewayId", "cloudflareGatewayToken"];
const TEST_COMMAND: &str = "/helm-doctor --live";

fn blank(field: &str) -> rune::TextEdit {
    let edit = rune::TextEdit::new("");
    if SECRET_FIELDS.contains(&field) { edit.secure() } else { edit }
}

#[derive(Default)]
pub struct Settings {
    pub result: Option<SettingsGetResult>,
    pub loading: bool,
    pub edits: HashMap<&'static str, rune::TextEdit>,
    pub show_gateway: bool,
    /// The projects-root field, filled from helmd the first time settings load.
    pub root_edit: Option<rune::TextEdit>,
    pub saving: Option<&'static str>,
    pub error: Option<String>,
    pub saved: Option<String>,
    /// Notice ids that existed when Test was pressed; the answer is the first new doctor notice.
    pub test_before: Option<HashSet<String>>,
    pub test_error: Option<String>,
    /// `settings.mcp`: the Helm-wide MCP servers (`None` while loading).
    pub mcp: Option<Result<SettingsMcpResult, String>>,
    pub mcp_list: crate::mcp_list::McpListState,
    /// The Avatars dropdown is open.
    pub avatars_open: bool,
    /// Settings → Helper models (`settings_models.rs`).
    pub helper: crate::settings_models::HelperModels,
    /// Settings › Sound › Customize (`sounds_view.rs`).
    pub sounds: crate::sounds_view::Page,
    /// Auto-update (`update.status`); `None` until loaded, or from a helmd without it.
    pub update: Option<UpdateStatus>,
    /// "Check now" was pressed and `update.run` has not answered yet.
    pub update_checking: bool,
}

impl Settings {
    pub fn edit(&self, field: &str) -> Option<&rune::TextEdit> {
        self.edits.get(field)
    }

    pub fn status(&self, field: &str) -> Option<&CredentialStatus> {
        self.result.as_ref()?.credentials.iter().find(|c| c.field == field)
    }

    /// The `set` object for a group: the trimmed, non-empty values typed into its fields.
    pub fn typed(&self, fields: &[&str]) -> Map<String, Value> {
        let mut set = Map::new();
        for field in fields {
            if let Some(edit) = self.edits.get(field) {
                let value = edit.text.trim();
                if !value.is_empty() {
                    set.insert((*field).to_string(), Value::String(value.to_string()));
                }
            }
        }
        set
    }
}

/// An error worth showing; being offline is not one (the view says "Connecting to helmd…" and the
/// reconnect refetches).
pub fn keep_error(e: &RpcError) -> Option<String> {
    (e.code != codes::OFFLINE).then(|| settings_error(e))
}

pub fn settings_error(e: &RpcError) -> String {
    match e.code {
        codes::OFFLINE => "not connected to helmd".into(),
        codes::METHOD_NOT_FOUND | NOT_IMPLEMENTED => {
            "this helmd is older than the app and has no Settings: restart it (helm daemon stop, then helm daemon start)".into()
        }
        _ => e.message.clone(),
    }
}

const NOT_IMPLEMENTED: i64 = -32000;

fn edits_for(fields: &'static [&'static str]) -> impl Iterator<Item = (&'static str, rune::TextEdit)> {
    fields.iter().map(|f| (*f, blank(f)))
}

/// The newest notice from `/helm-doctor` that arrived after Test was pressed.
pub fn doctor_answer<'a>(notices: &'a [crate::protocol::DispatchNotice], before: &HashSet<String>) -> Option<&'a str> {
    notices.iter().rev().find(|n| !before.contains(&n.id) && n.text.starts_with("Helm doctor")).map(|n| n.text.as_str())
}

impl App {
    pub(crate) fn settings_call(&self, method: &str, params: Value, done: impl FnOnce(&mut App, &mut Tx, crate::client::Reply) + Send + 'static) {
        if let Some(client) = &self.client {
            client.call(method, params, done)
        }
    }

    pub fn open_settings(&mut self) {
        self.select(View::Settings);
        self.settings.sounds = Default::default();
        self.load_settings();
        self.load_helper_models();
        self.call_settings_mcp(json!({}), None);
        self.load_profiles();
        self.load_update_status();
    }

    /// Auto-update's last check (`update.status`). A helmd without it leaves the section hidden.
    pub fn load_update_status(&mut self) {
        self.settings_call("update.status", json!({}), |s, _, reply| {
            if let Ok(v) = reply {
                s.settings.update = serde_json::from_value(v).ok();
            }
        });
    }

    /// Auto-update on or off (config.json `autoUpdate.enabled`).
    pub fn set_auto_update(&mut self, on: bool) {
        if let Some(u) = self.settings.update.as_mut() {
            u.enabled = on;
        }
        self.settings_call("update.set", json!({ "enabled": on }), |s, _, reply| match reply {
            Ok(v) => s.settings.update = serde_json::from_value(v).ok(),
            Err(e) => s.settings.error = Some(settings_error(&e)),
        });
    }

    /// "Check now": fetch and fast-forward now (`update.run`); live reload applies a pull.
    pub fn check_update_now(&mut self) {
        if self.settings.update_checking || !self.connected() {
            return;
        }
        self.settings.update_checking = true;
        self.settings_call("update.run", json!({}), |s, _, reply| {
            s.settings.update_checking = false;
            match reply {
                Ok(v) => s.settings.update = serde_json::from_value(v).ok(),
                Err(e) => s.settings.error = Some(settings_error(&e)),
            }
        });
    }

    pub fn load_settings(&mut self) {
        if self.settings.edits.is_empty() {
            for group in [&CLOUDFLARE, &GATEWAY] {
                self.settings.edits.extend(edits_for(group.fields));
            }
        }
        if self.settings.loading {
            return;
        }
        if self.client.is_none() {
            return;
        }
        self.settings.loading = true;
        self.settings_call("settings.get", json!({}), |s, _, reply| {
            s.settings.loading = false;
            match reply {
                Ok(v) => {
                    s.settings.error = None;
                    s.apply_settings(v)
                }
                Err(e) => s.settings.error = keep_error(&e),
            }
        });
    }

    pub fn apply_settings_public(&mut self, v: Value) {
        self.apply_settings(v)
    }

    pub(crate) fn apply_settings(&mut self, v: Value) {
        let result: SettingsGetResult = serde_json::from_value(v).unwrap_or_default();
        // Open the gateway section when one is configured.
        if result.credentials.iter().any(|c| GATEWAY_FIELDS.contains(&c.field.as_str()) && (c.stored || c.environment)) {
            self.settings.show_gateway = true;
        }
        if self.settings.root_edit.is_none() {
            self.settings.root_edit = Some(rune::TextEdit::new(result.projects_root.clone().unwrap_or_default()));
        }
        crate::avatar::set_style(crate::avatar::Style::from_setting(result.avatars.as_deref().unwrap_or("pixel")));
        let recent = result.agent_sort.as_deref() != Some("name");
        if recent != self.agent_sort_recent {
            self.agent_sort_recent = recent;
            self.reorder_agents(true);
        }
        self.notifier.set_off(result.notifications_off.iter().cloned());
        self.visitors_setting();
        self.sounds.enabled = result.sounds.as_deref() != Some("off");
        self.sounds.volume = crate::sound::Volume::from_setting(result.sound_volume.as_deref().unwrap_or("medium"));
        self.sounds.map = result.sound_map.clone();
        self.sounds.library.user = result.user_sounds.clone();
        self.settings.result = Some(result);
    }

    /// Store the notifications the user switched off (`app.notificationsOff`).
    pub fn store_notifications_off(&mut self, off: Vec<String>) {
        if !self.connected() {
            return;
        }
        self.settings_call("settings.setApp", json!({ "notificationsOff": off }), |s, _, reply| match reply {
            Ok(v) => s.apply_settings(v),
            Err(e) => s.settings.error = Some(settings_error(&e)),
        });
    }

    /// Store the avatar style (`app.avatars`: "dithered" or "letters").
    pub fn set_avatars(&mut self, value: &'static str) {
        self.settings.avatars_open = false;
        crate::avatar::set_style(crate::avatar::Style::from_setting(value));
        if let Some(r) = self.settings.result.as_mut() {
            r.avatars = Some(value.into());
        }
        if !self.connected() {
            return;
        }
        self.settings_call("settings.setApp", json!({ "avatars": value }), |s, _, reply| match reply {
            Ok(v) => s.apply_settings(v),
            Err(e) => s.settings.error = Some(settings_error(&e)),
        });
    }

    /// Sound effects on or off (`app.sounds`); turning them on plays a click to hear the volume.
    pub fn set_sounds(&mut self, on: bool) {
        self.sounds.enabled = on;
        if let Some(r) = self.settings.result.as_mut() {
            r.sounds = Some(if on { "on" } else { "off" }.into());
        }
        self.cue(crate::sound::Cue::Answered);
        self.save_app_setting(json!({ "sounds": if on { "on" } else { "off" } }));
    }

    /// Their volume (`app.soundVolume`), played once at the new level.
    pub fn set_sound_volume(&mut self, volume: crate::sound::Volume) {
        self.sounds.dropdown_open = false;
        self.sounds.volume = volume;
        let value = crate::sound::Volume::ALL.iter().find(|o| o.0 == volume).map_or("medium", |o| o.2);
        if let Some(r) = self.settings.result.as_mut() {
            r.sound_volume = Some(value.into());
        }
        self.cue(crate::sound::Cue::Answered);
        self.save_app_setting(json!({ "soundVolume": value }));
    }

    pub(crate) fn save_app_setting(&mut self, params: serde_json::Value) {
        if !self.connected() {
            return;
        }
        self.settings_call("settings.setApp", params, |s, _, reply| match reply {
            Ok(v) => s.apply_settings(v),
            Err(e) => s.settings.error = Some(settings_error(&e)),
        });
    }

    /// Set one server "on", "off" or "inherit" for every agent (config.json `pi.mcp`).
    pub fn set_helm_mcp(&mut self, server: &str, setting: &str) {
        let key = match setting {
            "on" => "enable",
            "off" => "disable",
            _ => "inherit",
        };
        self.call_settings_mcp(json!({ key: [server] }), Some("Saved. Captains, crew and Admiral get it from their next run."));
    }

    /// Drop the whole Helm-wide `pi.mcp`.
    pub fn reset_helm_mcp(&mut self) {
        self.call_settings_mcp(json!({ "reset": true }), Some("Reset: every server as in your mcp.json."));
    }

    fn call_settings_mcp(&mut self, params: Value, saved: Option<&'static str>) {
        if saved.is_some() {
            self.settings.error = None;
            self.settings.saved = None;
        }
        self.settings_call("settings.mcp", params, move |s, _, reply| match reply.map(serde_json::from_value::<SettingsMcpResult>) {
            Ok(Ok(result)) => {
                s.settings.mcp = Some(Ok(result));
                if let Some(saved) = saved {
                    s.settings.saved = Some(saved.into());
                }
            }
            Ok(Err(e)) => s.settings.mcp = Some(Err(e.to_string())),
            Err(e) if saved.is_some() => s.settings.error = Some(settings_error(&e)),
            Err(e) => s.settings.mcp = Some(Err(e.message)),
        });
    }

    /// Store the projects root typed into its field (empty removes the setting).
    pub fn save_projects_root(&mut self) {
        if !self.connected() {
            self.settings.error = Some("not connected to helmd".into());
            return;
        }
        let root = self.settings.root_edit.as_ref().map(|e| e.text.trim().to_string()).unwrap_or_default();
        self.settings.saving = Some("projects-root");
        self.settings.error = None;
        self.settings.saved = None;
        self.settings_call("settings.setProjectsRoot", json!({ "root": root }), |s, _, reply| {
            s.settings.saving = None;
            match reply {
                Ok(v) => {
                    s.settings.saved = Some("Saved. New captains use it from now on.".into());
                    s.apply_settings(v);
                }
                Err(e) => s.settings.error = Some(settings_error(&e)),
            }
        });
    }

    /// Store what was typed into a group's fields.
    pub fn save_group(&mut self, group: &'static Group) {
        let set = self.settings.typed(group.fields);
        if set.is_empty() {
            return;
        }
        self.store_credentials(group.key, json!({ "set": set }), group.fields);
    }

    pub fn clear_field(&mut self, field: &'static str) {
        self.store_credentials(field, json!({ "clear": [field] }), &[]);
    }

    fn store_credentials(&mut self, what: &'static str, params: Value, typed: &'static [&'static str]) {
        if !self.connected() {
            self.settings.error = Some("not connected to helmd".into());
            return;
        }
        self.settings.saving = Some(what);
        self.settings.error = None;
        self.settings.saved = None;
        self.settings_call("settings.setCredentials", params, move |s, _, reply| {
            s.settings.saving = None;
            match reply {
                Ok(v) => {
                    // The secrets were sent; drop them from the fields.
                    for field in typed {
                        s.settings.edits.insert(field, blank(field));
                    }
                    let changed = v.get("changed").and_then(Value::as_array).map_or(0, Vec::len);
                    s.settings.saved = Some(if changed == 0 {
                        "Nothing changed.".into()
                    } else {
                        "Saved. Admiral uses it from the next message; no restart needed.".into()
                    });
                    s.apply_settings(v);
                }
                Err(e) => s.settings.error = Some(settings_error(&e)),
            }
        });
    }

    /// Ask the hosted Orchestrator for `/helm-doctor --live`; its notice is the answer.
    pub fn test_classifier(&mut self) {
        self.settings.test_error = None;
        self.settings.test_before = Some(self.dispatch.notices.iter().map(|n| n.id.clone()).collect());
        self.settings_call("dispatch.send", json!({ "text": TEST_COMMAND }), |s, _, reply| {
            if let Err(e) = reply {
                s.settings.test_before = None;
                s.settings.test_error = Some(crate::state::dispatch_error_text(&e));
            }
        });
    }
}

// ---------------------------------------------------------------- view

fn label(k: &Kit, t: &str) -> El {
    text(t.to_string()).font(k.ty.small_medium).color(k.c.text_faint)
}

/// What to say about a field's stored state.
pub fn field_state(c: &CredentialStatus) -> String {
    if c.stored_kind.as_deref() == Some("oauth") {
        return "signed in with /login".into();
    }
    let env_wins = GATEWAY_FIELDS.contains(&c.field.as_str());
    match (c.stored, c.environment) {
        (true, true) if env_wins => format!("set; helmd's environment ({}) wins for this one", c.env),
        (true, true) => format!("set (overrides {} in helmd's environment)", c.env),
        (true, false) => match &c.value {
            Some(v) => format!("set: {v}"),
            None => "set".into(),
        },
        (false, true) => format!("from helmd's environment ({})", c.env),
        (false, false) => format!("not set ({})", c.env),
    }
}

fn state_color(k: &Kit, c: &CredentialStatus) -> Color {
    if c.stored || c.environment { k.c.success.icon } else { k.c.text_faint }
}

fn field_row(s: &App, k: &Kit, field: &'static str, group: &'static Group) -> El {
    let status = s.settings.status(field);
    let title = status.map_or(field.to_string(), |c| c.label.clone());
    let mut head = row().w_full().gap(8.0).center_y().child(crate::ui::line(text(title.clone()).font(k.ty.ui_medium).color(k.c.text_base)));
    if let Some(c) = status {
        head = head.child(text(field_state(c)).font(k.ty.small).color(state_color(k, c)).truncate().grow(1.0).shrink());
        if c.stored && c.stored_kind.is_none() {
            head = head.child(
                Button::new("Clear")
                    .variant(ButtonVariant::Ghost)
                    .control_size(ControlSize::Small)
                    .disabled(s.settings.saving.is_some())
                    .on_press(move |s: &mut App| s.clear_field(field))
                    .build(k)
                    .key(format!("settings-clear-{field}")),
            );
        }
    }
    let secret = SECRET_FIELDS.contains(&field);
    let stored = status.is_some_and(|c| c.stored);
    let placeholder = match (secret, stored, field) {
        (_, true, _) => "stored; type a new value to replace it",
        (true, false, _) => "paste the key",
        (false, false, "cloudflareAccountId") => "the account ID from the Cloudflare dashboard",
        (false, false, _) => "the gateway's name",
    };
    let editable = status.is_none_or(|c| c.stored_kind.is_none());
    let mut c = col().key(format!("settings-field-{field}")).w_full().gap(6.0).child(head);
    if let Some(edit) = s.settings.edit(field) {
        let mut input = TextInput::new(edit)
            .label(title)
            .placeholder(placeholder.to_string())
            .width(None)
            .disabled(!s.connected() || !editable)
            .on_edit(move |s: &mut App| s.settings.edits.entry(field).or_insert_with(|| blank(field)))
            .on_submit(move |s: &mut App, _: &mut Tx| s.save_group(group));
        if secret {
            input = input.secure();
        }
        c = c.child(input.build(k).key(format!("settings-input-{field}")));
    }
    c
}

fn group_view(s: &App, k: &Kit, group: &'static Group) -> El {
    let mut c = col()
        .key(format!("settings-group-{}", group.key))
        .w_full()
        .gap(10.0)
        .px(16.0)
        .py(14.0)
        .radius(10.0)
        .fill(k.c.surface_raised_base)
        .border(1.0, k.c.border_weak)
        .child(text(group.title).font(k.ty.body_medium).color(k.c.text_strong))
        .child(text(group.blurb).font(k.ty.small).color(k.c.text_muted).wrap());
    for field in group.fields {
        c = c.child(field_row(s, k, field, group));
    }
    let typed = !s.settings.typed(group.fields).is_empty();
    let saving = s.settings.saving == Some(group.key);
    c.child(
        row().w_full().justify_end().child(
            Button::new(if saving { "Saving…" } else { "Save" })
                .variant(ButtonVariant::Submit)
                .control_size(ControlSize::Small)
                .disabled(!typed || s.settings.saving.is_some() || !s.connected())
                .on_press(move |s: &mut App| s.save_group(group))
                .build(k)
                .key(format!("settings-save-{}", group.key)),
        ),
    )
}

fn candidate_text(c: &ClassifierCandidateStatus) -> (String, bool) {
    match c.status.as_str() {
        "ready" => {
            let from = match c.source.as_deref() {
                Some("environment") => "helmd's environment",
                Some("login") => "/login",
                Some("oauth") => "helm cloudflare login",
                _ => "Settings",
            };
            (format!("credentials set ({from})"), true)
        }
        "no-credentials" if !c.missing.is_empty() => (format!("no credentials: {} missing", c.missing.join(", ")), false),
        "no-credentials" => ("no credentials".into(), false),
        "unchecked" => ("not managed here; /helm-doctor tells".into(), false),
        "invalid" => ("not provider/id".into(), false),
        other => (other.to_string(), false),
    }
}

fn classifiers_view(s: &App, k: &Kit) -> El {
    let mut c =
        col().key("settings-classifiers").w_full().gap(8.0).child(label(k, "Classifier candidates (router.classifiers, first ready one is used)"));
    let candidates = s.settings.result.as_ref().map(|r| r.classifiers.as_slice()).unwrap_or_default();
    for (i, cand) in candidates.iter().enumerate() {
        let (line, ok) = candidate_text(cand);
        c = c.child(
            row()
                .key(format!("settings-candidate-{i}"))
                .w_full()
                .gap(8.0)
                .center_y()
                .child(rune::el().size(7.0, 7.0).radius(3.5).fill(if ok { k.c.success.icon } else { k.c.warning.icon }))
                .child(crate::ui::line(text(cand.model.clone()).font(k.ty.small.mono()).color(k.c.text_base)))
                .child(text(line).font(k.ty.small).color(k.c.text_muted).truncate().grow(1.0).shrink()),
        );
    }
    let waiting = s.settings.test_before.is_some();
    let answer = s.settings.test_before.as_ref().and_then(|before| doctor_answer(&s.dispatch.notices, before));
    c = c.child(
        row()
            .w_full()
            .gap(8.0)
            .center_y()
            .child(
                text("Test asks Admiral for /helm-doctor --live: one real classifier call.")
                    .font(k.ty.small)
                    .color(k.c.text_faint)
                    .wrap()
                    .grow(1.0)
                    .shrink(),
            )
            .child(
                Button::new(if waiting && answer.is_none() { "Testing…" } else { "Test" })
                    .variant(ButtonVariant::Outline)
                    .control_size(ControlSize::Small)
                    .disabled(!s.connected() || (waiting && answer.is_none()))
                    .on_press(|s: &mut App| s.test_classifier())
                    .build(k)
                    .key("settings-test"),
            ),
    );
    if let Some(err) = &s.settings.test_error {
        c = c.child(text(err.clone()).font(k.ty.small).color(k.c.danger.icon).wrap_anywhere());
    }
    if let Some(answer) = answer {
        c = c.child(
            text(answer.to_string())
                .key("settings-test-answer")
                .font(k.ty.small.mono())
                .color(k.c.text_muted)
                .wrap_anywhere()
                .selectable(true)
                .px(10.0)
                .py(8.0)
                .radius(6.0)
                .fill(k.c.surface_weak),
        );
    }
    c
}

fn projects_root_view(s: &App, k: &Kit) -> El {
    let effective = s.settings.result.as_ref().and_then(|r| r.projects_root_effective.clone()).unwrap_or_default();
    let in_use = if effective.is_empty() {
        "No projects root in use: relative project names are refused.".to_string()
    } else {
        format!("In use: {effective}")
    };
    let mut c = col()
        .key("settings-projects")
        .w_full()
        .gap(10.0)
        .px(16.0)
        .py(14.0)
        .radius(10.0)
        .fill(k.c.surface_raised_base)
        .border(1.0, k.c.border_weak)
        .child(text("Projects root").font(k.ty.body_medium).color(k.c.text_strong))
        .child(
            text("Where your projects live. A captain created with a bare project name (\"shell\") gets <root>/shell, and Helm creates a missing project folder itself. Leave empty to use ~/Code when it exists.")
                .font(k.ty.small)
                .color(k.c.text_muted)
                .wrap(),
        )
        .child(text(in_use).font(k.ty.small).color(k.c.text_muted).wrap_anywhere());
    if let Some(edit) = &s.settings.root_edit {
        c = c.child(
            TextInput::new(edit)
                .label("Projects root")
                .placeholder("~/Code".to_string())
                .width(None)
                .disabled(!s.connected())
                .on_edit(|s: &mut App| s.settings.root_edit.get_or_insert_with(|| rune::TextEdit::new("")))
                .on_submit(|s: &mut App, _: &mut Tx| s.save_projects_root())
                .build(k)
                .key("settings-input-projects-root"),
        );
    }
    c.child(
        row().w_full().justify_end().child(
            Button::new(if s.settings.saving == Some("projects-root") { "Saving…" } else { "Save" })
                .variant(ButtonVariant::Submit)
                .control_size(ControlSize::Small)
                .disabled(s.settings.saving.is_some() || !s.connected())
                .on_press(|s: &mut App| s.save_projects_root())
                .build(k)
                .key("settings-save-projects-root"),
        ),
    )
}

fn mcp_view(s: &App, k: &Kit) -> El {
    let mut c =
        col().key("settings-mcp-section").w_full().gap(10.0).child(text("MCP servers (all agents)").font(k.ty.body_medium).color(k.c.text_strong));
    let mut card = col().w_full().px(16.0).py(10.0).radius(10.0).fill(k.c.surface_raised_base).border(1.0, k.c.border_weak);
    card = match &s.settings.mcp {
        None => card.child(crate::ui::line(text("Loading…").font(k.ty.small).color(k.c.text_muted))),
        Some(Err(e)) => card.child(crate::ui::para(text(e.clone()).key("settings-mcp-error").font(k.ty.small).color(k.c.danger.icon))),
        Some(Ok(r)) => card.child(crate::mcp_list::view(
            crate::mcp_list::McpList {
                key: "settings-mcp",
                title: "Servers",
                blurb: "Applies to every captain, crew thread and Admiral from their next run. A captain's own Tools settings can override this.",
                scope: crate::mcp_list::Scope::AllAgents,
                servers: &r.servers,
                warnings: &r.warnings,
                state: &s.settings.mcp_list,
                state_mut: |a: &mut App| &mut a.settings.mcp_list,
                enabled: s.connected(),
                set: std::rc::Rc::new(|a: &mut App, server: &str, setting: &str| a.set_helm_mcp(server, setting)),
                reset_all: std::rc::Rc::new(|a: &mut App| a.reset_helm_mcp()),
            },
            k,
        )),
    };
    c = c.child(card);
    c
}

/// Appearance: the avatar style (`app.avatars`), a dropdown.
fn avatars_view(s: &App, k: &Kit, layer: &mut Vec<El>) -> El {
    const OPTIONS: [(&str, &str); 2] = [("Pixel", "pixel"), ("Letters", "letters")];
    let labels: Vec<&str> = OPTIONS.iter().map(|o| o.0).collect();
    let current = if crate::avatar::style() == crate::avatar::Style::Letter { "Letters" } else { "Pixel" };
    let select = rune_kit::Select::new("settings-avatars", &labels)
        .appearance(rune_kit::SelectAppearance::Field)
        .label("Avatars")
        .width(180.0)
        .current(Some(current))
        .open(s.settings.avatars_open)
        .on_toggle(|s: &mut App| s.settings.avatars_open = !s.settings.avatars_open)
        .on_close(|s: &mut App| s.settings.avatars_open = false)
        .on_choose(|s: &mut App, v: &str, _| {
            if let Some(o) = OPTIONS.iter().find(|o| o.0 == v) {
                s.set_avatars(o.1);
            }
        })
        .build(k, layer);
    // Characters… opens the creator and gallery for the agent last edited, else the first one;
    // it has its own agent dropdown.
    let agents = s.status.as_ref().map(|st| st.agents.as_slice()).unwrap_or_default();
    let target = agents.iter().find(|c| c.agent_id == s.characters.agent).or_else(|| agents.first()).map(|c| c.agent_id.clone());
    let characters = rune_kit::Button::new("Characters…")
        .variant(rune_kit::ButtonVariant::Outline)
        .control_size(rune_kit::ControlSize::Small)
        .disabled(target.is_none())
        .on_press(move |s: &mut App| {
            if let Some(id) = &target {
                s.open_characters(id, View::Settings);
            }
        })
        .build(k)
        .key("settings-characters");
    col()
        .key("settings-appearance-section")
        .w_full()
        .gap(12.0)
        .child(text("Appearance").font(k.ty.body_medium).color(k.c.text_strong))
        .child(row().w_full().gap(12.0).center_y().flex_wrap().child(select).child(characters))
}

/// Notifications: a master switch and one per kind (`app.notificationsOff`), inline checkboxes.
fn notifications_view(s: &App, k: &Kit) -> El {
    use crate::notify::{ALL, Kind};
    let n = &s.notifier;
    let master = Checkbox::new(n.master_on())
        .label("Desktop notifications")
        .description("A banner when something needs you or finishes, unless you are looking at it in Helm.")
        .on_toggle(|s: &mut App| s.toggle_notifications(ALL))
        .build(k)
        .key("settings-notify-all");
    let mut c = col()
        .key("settings-notifications-section")
        .w_full()
        .gap(12.0)
        .child(ui::line(text("Notifications").font(k.ty.body_medium).color(k.c.text_strong)))
        .child(master);
    if !n.available() {
        c = c.child(ui::para(
            text("Banners show only from the installed Helm.app (mise run app:install); this build cannot post them.")
                .font(k.ty.small)
                .color(k.c.text_muted),
        ));
    }
    let mut kinds = col().w_full().gap(8.0).pl(24.0);
    for kind in Kind::ALL {
        kinds = kinds.child(
            Checkbox::new(n.enabled(kind))
                .label(kind.label())
                .description(kind.blurb())
                .disabled(!n.master_on())
                .on_toggle(move |s: &mut App| s.toggle_notifications(kind.key()))
                .build(k)
                .key(format!("settings-notify-{}", kind.key())),
        );
    }
    c.child(kinds).child(
        Checkbox::new(n.visitors_on())
            .label("Visitors on screen")
            .description(
                "When an agent needs you and Helm is in the background, its character walks onto your screen and waits in the \
                 bottom-right corner. Not over full-screen apps; Focus modes are not read.",
            )
            .on_toggle(|s: &mut App| s.toggle_notifications(crate::notify::VISITORS))
            .build(k)
            .key("settings-visitors"),
    )
}

/// Sound: effects on or off, and their volume (a dropdown).
fn sound_view(s: &App, k: &Kit, layer: &mut Vec<El>) -> El {
    use crate::sound::Volume;
    let labels: Vec<&str> = Volume::ALL.iter().map(|o| o.1).collect();
    let select = rune_kit::Select::new("settings-sound-volume", &labels)
        .appearance(rune_kit::SelectAppearance::Field)
        .label("Volume")
        .width(180.0)
        .current(Some(s.sounds.volume.label()))
        .open(s.sounds.dropdown_open)
        .on_toggle(|s: &mut App| s.sounds.dropdown_open = !s.sounds.dropdown_open)
        .on_close(|s: &mut App| s.sounds.dropdown_open = false)
        .on_choose(|s: &mut App, v: &str, _| {
            if let Some(o) = Volume::ALL.iter().find(|o| o.1 == v) {
                s.set_sound_volume(o.0);
            }
        })
        .build(k, layer);
    let on = s.sounds.enabled;
    col()
        .key("settings-sound-section")
        .w_full()
        .gap(12.0)
        .child(text("Sound").font(k.ty.body_medium).color(k.c.text_strong))
        .child(rune_kit::Switch::new(on).label("Sound effects").on_toggle(move |s: &mut App| s.set_sounds(!on)).build(k).key("settings-sounds"))
        .child(
            row().flex_wrap().gap(12.0).center_y().child(select).child(
                Button::new("Customize…")
                    .variant(ButtonVariant::Outline)
                    .control_size(ControlSize::Small)
                    .on_press(|s: &mut App| s.open_sounds_page())
                    .build(k)
                    .key("settings-sounds-customize"),
            ),
        )
}

/// The auto-update status line: "Up to date · checked 3 min ago".
pub fn update_line(u: &UpdateStatus, now_ms: i64) -> String {
    let Some(at) = u.checked_at.as_deref().and_then(crate::activity::parse_iso_ms) else { return u.text.clone() };
    let min = ((now_ms - at) / 60_000).max(0);
    let ago = match min {
        0 => "just now".to_string(),
        m if m < 60 => format!("{m} min ago"),
        m if m < 48 * 60 => format!("{} h ago", m / 60),
        m => format!("{} d ago", m / (24 * 60)),
    };
    format!("{} · checked {ago}", u.text)
}

/// Updates: auto-update on or off, the last check, and "Check now" (`update.*`).
fn update_view(s: &App, k: &Kit) -> Option<El> {
    let u = s.settings.update.as_ref()?;
    let mut c = col().key("settings-update-section").w_full().gap(12.0).child(text("Updates").font(k.ty.body_medium).color(k.c.text_strong));
    if u.mode == "release" {
        return Some(c.child(ui::para(text(u.text.clone()).font(k.ty.small).color(k.c.text_muted))));
    }
    let on = u.enabled;
    let branch = u.branch.clone().unwrap_or_else(|| "main".into());
    c = c.child(
        rune_kit::Switch::new(on)
            .label("Update automatically")
            .disabled(!s.connected())
            .on_toggle(move |s: &mut App| s.set_auto_update(!on))
            .build(k)
            .key("settings-update-auto"),
    );
    c = c.child(ui::para(
        text(format!(
            "Every {} min Helm fetches origin and fast-forwards {branch} when it is behind and clean, then restarts on the new code. Local commits are never touched: an ahead or diverged {branch} is skipped.",
            u.interval_minutes
        ))
        .font(k.ty.small)
        .color(k.c.text_muted)
        .wrap(),
    ));
    let color = if u.outcome.as_deref() == Some("error") { k.c.danger.icon } else { k.c.text_muted };
    let line = if s.settings.update_checking || u.running { "Checking…".to_string() } else { update_line(u, crate::activity::now_ms()) };
    Some(
        c.child(
            row()
                .w_full()
                .gap(12.0)
                .center_y()
                .child(text(line).key("settings-update-status").font(k.ty.small).color(color).wrap_anywhere().grow(1.0).min_w(0.0))
                .child(
                    Button::new("Check now")
                        .variant(ButtonVariant::Outline)
                        .control_size(ControlSize::Small)
                        .disabled(s.settings.update_checking || u.running || !s.connected())
                        .on_press(|s: &mut App| s.check_update_now())
                        .build(k)
                        .key("settings-update-check"),
                ),
        ),
    )
}

pub fn settings_pane(s: &App, k: &Kit, layer: &mut Vec<El>) -> El {
    if s.settings.sounds.open {
        return crate::sounds_view::sounds_page(s, k, layer);
    }
    let mut body = col().key("settings-body").w_full().max_w(720.0).gap(18.0).px(28.0).py(20.0);
    let file = s.settings.result.as_ref().map(|r| r.auth_file.clone()).filter(|f| !f.is_empty()).unwrap_or_else(|| "Pi's auth.json".into());
    if !s.connected() {
        body = body.child(text("Connecting to helmd…").font(k.ty.ui).color(k.c.warning.icon));
    }
    body = body.child(
        col()
            .key("settings-projects-section")
            .w_full()
            .gap(12.0)
            .child(text("Projects").font(k.ty.body_medium).color(k.c.text_strong))
            .child(projects_root_view(s, k)),
    );
    if let Some(update) = update_view(s, k) {
        body = body.child(update);
    }
    body = body.child(avatars_view(s, k, layer));
    body = body.child(sound_view(s, k, layer));
    body = body.child(mcp_view(s, k));
    if let Some(archived) = crate::archive::settings_list(s, k) {
        body = body.child(archived);
    }
    body = body.child(crate::profiles::profiles_section(s, k, layer));
    body = body.child(notifications_view(s, k));
    body = body.child(crate::thread_models::defaults_section(s, k, layer));
    body = body.child(crate::settings_models::helper_models_view(s, k, layer));
    body = body.child(
        col()
            .gap(6.0)
            .child(text("Classifier credentials").font(k.ty.body_medium).color(k.c.text_strong))
            .child(
                text(format!(
                    "The router classifies messages you do not @address with a small classifier model. Keys entered here are stored in {file} (mode 0600), where Admiral finds them, in a terminal too. They are never shown again; Settings only says whether each is set. A key stored here wins over the same environment variable. They belong to main, the profile Admiral and its router use."
                ))
                .font(k.ty.ui)
                .color(k.c.text_muted)
                .wrap(),
            ),
    );
    if let Some(err) = &s.settings.error {
        body = body.child(text(err.clone()).key("settings-error").font(k.ty.small).color(k.c.danger.icon).wrap_anywhere());
    } else if let Some(saved) = &s.settings.saved {
        body = body.child(text(saved.clone()).key("settings-saved").font(k.ty.small).color(k.c.success.icon).wrap_anywhere());
    }
    body = body.child(classifiers_view(s, k));
    body = body.child(group_view(s, k, &CLOUDFLARE));
    let toggle = Button::new(if s.settings.show_gateway { "Hide AI Gateway" } else { "Use Cloudflare AI Gateway…" })
        .variant(ButtonVariant::Ghost)
        .control_size(ControlSize::Small)
        .on_press(|s: &mut App| s.settings.show_gateway = !s.settings.show_gateway)
        .build(k)
        .key("settings-gateway-toggle");
    body = body.child(row().child(toggle));
    if s.settings.show_gateway {
        body = body.child(group_view(s, k, &GATEWAY));
    }
    let scroll = col()
        .key("settings-scroll")
        .w_full()
        .grow(1.0)
        .min_h(0.0)
        .scroll(ScrollSpec { stick_bottom: false })
        .scroll_edge_fade(12.0)
        .child(col().w_full().items_center().child(body));
    col().key("settings-pane").w_full().h_full().min_h(0.0).child(scroll)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::protocol::DispatchNotice;

    fn status(field: &str, stored: bool, environment: bool) -> CredentialStatus {
        CredentialStatus { field: field.into(), env: "ENV".into(), stored, environment, ..Default::default() }
    }

    #[test]
    fn typed_values_are_trimmed_and_empty_ones_skipped() {
        let mut s = Settings::default();
        s.edits.insert("cloudflareApiKey", rune::TextEdit::new("  key-FAKE  ").secure());
        s.edits.insert("cloudflareAccountId", rune::TextEdit::new("   "));
        let set = s.typed(CLOUDFLARE.fields);
        assert_eq!(Value::Object(set), json!({ "cloudflareApiKey": "key-FAKE" }));
    }

    #[test]
    fn secret_fields_start_secure() {
        assert!(blank("cloudflareApiKey").is_secure());
        assert!(blank("cloudflareGatewayToken").is_secure());
        assert!(!blank("cloudflareAccountId").is_secure());
    }

    #[test]
    fn field_states_say_where_a_value_comes_from() {
        assert_eq!(field_state(&status("cloudflareApiKey", false, false)), "not set (ENV)");
        assert_eq!(field_state(&status("cloudflareApiKey", false, true)), "from helmd's environment (ENV)");
        assert_eq!(field_state(&status("cloudflareApiKey", true, true)), "set (overrides ENV in helmd's environment)");
        assert_eq!(field_state(&status("cloudflareGatewayId", true, true)), "set; helmd's environment (ENV) wins for this one");
        let mut id = status("cloudflareAccountId", true, false);
        id.value = Some("acc".into());
        assert_eq!(field_state(&id), "set: acc");
        let mut oauth = status("cloudflareApiKey", true, false);
        oauth.stored_kind = Some("oauth".into());
        assert!(field_state(&oauth).contains("/login"));
    }

    #[test]
    fn settings_parse_without_secret_values() {
        let v = json!({
            "credentials": [{ "field": "cloudflareApiKey", "label": "Cloudflare API key", "env": "CLOUDFLARE_API_KEY", "secret": true, "stored": true, "environment": false }],
            "classifiers": [{ "model": "cloudflare-workers-ai/@cf/cloudflare/clef", "provider": "cloudflare-workers-ai", "status": "no-credentials", "missing": ["Cloudflare API key"] }],
            "authFile": "/tmp/auth.json",
            "changed": ["cloudflareApiKey"]
        });
        let r: SettingsGetResult = serde_json::from_value(v).unwrap();
        assert!(r.credentials[0].stored && r.credentials[0].value.is_none());
        assert_eq!(candidate_text(&r.classifiers[0]), ("no credentials: Cloudflare API key missing".to_string(), false));
    }

    #[test]
    fn the_update_line_says_how_long_ago_it_checked() {
        let at = crate::activity::parse_iso_ms("2030-01-01T09:00:00Z").unwrap();
        let mut u = UpdateStatus { text: "Up to date".into(), ..Default::default() };
        assert_eq!(update_line(&u, at), "Up to date");
        u.checked_at = Some("2030-01-01T09:00:00Z".into());
        assert_eq!(update_line(&u, at + 20_000), "Up to date · checked just now");
        assert_eq!(update_line(&u, at + 3 * 60_000), "Up to date · checked 3 min ago");
        assert_eq!(update_line(&u, at + 3 * 3_600_000), "Up to date · checked 3 h ago");
    }

    #[test]
    fn the_test_answer_is_the_first_new_doctor_notice() {
        let n = |id: &str, text: &str| DispatchNotice { id: id.into(), text: text.into(), ..Default::default() };
        let notices = vec![n("a", "Helm doctor\nold"), n("b", "something else"), n("c", "Helm doctor\nlive call: ok")];
        let before: HashSet<String> = ["a".to_string()].into();
        assert_eq!(doctor_answer(&notices, &before), Some("Helm doctor\nlive call: ok"));
        let all: HashSet<String> = ["a", "b", "c"].iter().map(|s| s.to_string()).collect();
        assert_eq!(doctor_answer(&notices, &all), None);
    }
}
