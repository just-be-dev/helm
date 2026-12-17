//! One agent's settings page (opened from its header): the profile it uses, its models
//! and thinking level, and read-only facts. Everything here is what `helm agent set` changes,
//! through `agent.update`; a change applies at once, and the page reloads from helmd's reply
//! and `agent.changed` / `settings.changed` events. Its MCP servers (`helm agent mcp`) go
//! through `agent.mcp` and the shared list in `mcp_list.rs`: each server inherits, or is set on or
//! off for this agent and its threads.

use rune::{El, ScrollSpec, TextEdit, Tx, col, row, text};
use rune_kit::{Button, ButtonVariant, ControlSize, Kit, Select, SelectAppearance, TextArea, TextInput};
use serde_json::{Value, json};

use crate::model_picker::{ModelPicker, thinking_levels};
use crate::profiles::credential_rows;
use crate::protocol::{Agent, AgentMcpResult, ModelRef, ModelsListResult};
use crate::state::{App, View};

pub const THINKING: [&str; 7] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

#[derive(Default)]
pub struct AgentSettings {
    pub error: Option<String>,
    pub saved: Option<String>,
    /// "model", "coding", "simple", "trivial": the "provider/id" each is set to (helmd's copy).
    pub fields: std::collections::HashMap<&'static str, String>,
    /// The dropdown that is open, if any: a model key, "profile" or "thinking".
    pub open: Option<&'static str>,
    /// `models.list` for the agent shown (`None` while loading), and whose it is.
    pub models: Option<ModelsListResult>,
    pub models_for: String,
    /// The name and alias fields, saved together with `agent.rename`.
    pub name: TextEdit,
    pub alias: TextEdit,
    pub orig_name: String,
    pub orig_alias: String,
    /// The purpose field, saved with `agent.update` ("Save purpose").
    pub purpose: TextEdit,
    pub orig_purpose: String,
    /// `agent.mcp` for the agent shown (`None` while loading), and whose it is.
    pub mcp: Option<Result<AgentMcpResult, String>>,
    pub mcp_for: String,
    pub mcp_list: crate::mcp_list::McpListState,
}

/// The `agent.mcp` params that set one server to `setting` ("inherit", "on" or "off").
pub fn mcp_params(id: &str, server: &str, setting: &str) -> Value {
    let key = match setting {
        "on" => "enable",
        "off" => "disable",
        _ => "inherit",
    };
    json!({ "agentId": id, key: [server] })
}

/// The `agent.rename` params for the name and alias fields; `None` when the name is blank or
/// nothing changed. An emptied alias field removes the alias; a leading `@` is dropped.
pub fn rename_params(id: &str, name: &str, alias: &str, orig_name: &str, orig_alias: &str) -> Option<Value> {
    let name = name.split_whitespace().collect::<Vec<_>>().join(" ");
    let alias = alias.trim().trim_start_matches('@');
    if name.is_empty() || (name == orig_name && alias == orig_alias) {
        return None;
    }
    let alias = if alias.is_empty() { Value::Null } else { Value::from(alias) };
    Some(json!({ "agentId": id, "name": name, "alias": alias }))
}

fn thread_model<'a>(c: &'a Agent, kind: &str) -> &'a ModelRef {
    match kind {
        "coding" => &c.thread_models.coding,
        "simple" => &c.thread_models.simple,
        _ => &c.thread_models.trivial,
    }
}

impl AgentSettings {
    /// Load the fields from the agent. `force` (opening the page) also replaces a name being
    /// typed; the models are always helmd's (a pick saves at once).
    pub fn fill(&mut self, c: &Agent, force: bool) {
        for key in ["model", "coding", "simple", "trivial"] {
            let value = if key == "model" { c.model.full() } else { thread_model(c, key).full() };
            self.fields.insert(key, value);
        }
        if force {
            self.open = None;
        }
        let alias = c.alias.clone().unwrap_or_default();
        if force || !self.renaming() {
            self.name = TextEdit::new(&c.name);
            self.alias = TextEdit::new(&alias);
        }
        if force || !self.purpose_changed() {
            self.purpose = TextEdit::new(&c.purpose);
        }
        self.orig_purpose = c.purpose.clone();
        self.orig_name = c.name.clone();
        self.orig_alias = alias;
    }

    /// Whether the name or alias field differs from what helmd has.
    pub fn renaming(&self) -> bool {
        self.name.text.trim() != self.orig_name || self.alias.text.trim().trim_start_matches('@') != self.orig_alias
    }

    /// Whether the purpose field differs from what helmd has.
    pub fn purpose_changed(&self) -> bool {
        self.purpose.text.trim() != self.orig_purpose.trim()
    }

    pub fn value(&self, key: &str) -> &str {
        self.fields.get(key).map(String::as_str).unwrap_or("")
    }

    /// The listed model `id`, if the list has it.
    pub fn model(&self, id: &str) -> Option<&crate::protocol::AvailableModel> {
        self.models.as_ref()?.models.iter().find(|m| m.id == id)
    }
}

/// "anthropic/claude-sonnet-5-5" to a ModelRef; `None` when it has no provider and id.
pub fn parse_model(value: &str) -> Option<Value> {
    let v = value.trim();
    let slash = v.find('/')?;
    (slash > 0 && slash + 1 < v.len()).then(|| json!({ "provider": &v[..slash], "id": &v[slash + 1..] }))
}

/// The `agent.update` patch for saving one model field.
pub fn model_patch(key: &str, value: &str) -> Option<Value> {
    let model = parse_model(value)?;
    Some(if key == "model" { json!({ "model": model }) } else { json!({ "threadModels": { key: model } }) })
}

impl App {
    fn agent_patch(&mut self, id: &str, patch: Value, saved: &str) {
        let (id, saved) = (id.to_string(), saved.to_string());
        self.agent_settings.error = None;
        self.agent_settings.saved = None;
        self.call_public("agent.update", json!({ "agentId": id, "patch": patch }), move |s, _, reply| match reply {
            Ok(_) => {
                s.agent_settings.saved = Some(saved);
                s.load_agent(&id);
                s.load_profiles();
            }
            Err(e) => {
                s.agent_settings.error = Some(e.message);
                s.load_agent(&id);
            }
        });
    }

    /// Ask helmd for the models this agent's profile can use (`models.list`), for the dropdowns.
    pub fn load_models(&mut self, id: &str) {
        if self.agent_settings.models_for != id {
            self.agent_settings.models = None;
            self.agent_settings.models_for = id.to_string();
        }
        let id = id.to_string();
        self.call_public("models.list", json!({ "agentId": id }), move |s, _, reply| {
            if s.agent_settings.models_for != id {
                return;
            }
            s.agent_settings.models = Some(match reply.map(serde_json::from_value::<ModelsListResult>) {
                Ok(Ok(list)) => list,
                Ok(Err(e)) => ModelsListResult { error: Some(e.to_string()), ..Default::default() },
                Err(e) => ModelsListResult { error: Some(e.message), ..Default::default() },
            });
        });
    }

    /// A model picked in a dropdown: close it and save it (`agent.update`, as `helm agent set`).
    pub fn pick_agent_model(&mut self, id: &str, key: &'static str, value: &str) {
        self.agent_settings.open = None;
        if self.agent_settings.value(key) == value {
            return;
        }
        match model_patch(key, value) {
            Some(patch) => {
                // Shown at once; helmd's reply reloads the agent either way.
                self.agent_settings.fields.insert(key, value.to_string());
                self.agent_patch(id, patch, "Saved. It applies from the next run.");
            }
            None => self.agent_settings.error = Some(format!("{value} is not a provider/id model.")),
        }
    }

    pub fn toggle_model_picker(&mut self, id: &str, key: &'static str) {
        let cs = &mut self.agent_settings;
        cs.open = if cs.open == Some(key) { None } else { Some(key) };
        if cs.open.is_some() && (cs.models_for != id || cs.models.as_ref().is_some_and(|m| m.error.is_some())) {
            self.load_models(id);
        }
    }

    /// Save the purpose field (`agent.update`); blank is refused.
    pub fn save_purpose(&mut self, id: &str) {
        let cs = &self.agent_settings;
        let Some(params) = crate::purpose::purpose_params(id, &cs.purpose.text, &cs.orig_purpose) else {
            if cs.purpose.text.trim().is_empty() {
                self.agent_settings.error = Some("A purpose can't be empty.".into());
            }
            return;
        };
        self.agent_patch(id, params["patch"].clone(), "Purpose saved. The router uses it from now on.");
    }

    /// Save the name and alias fields (`agent.rename`; helmd checks they are free).
    pub fn rename_agent(&mut self, id: &str) {
        let cs = &self.agent_settings;
        let Some(params) = rename_params(id, &cs.name.text, &cs.alias.text, &cs.orig_name, &cs.orig_alias) else {
            if self.agent_settings.name.text.trim().is_empty() {
                self.agent_settings.error = Some("A captain needs a name.".into());
            }
            return;
        };
        let id = id.to_string();
        self.agent_settings.error = None;
        self.agent_settings.saved = None;
        self.call_public("agent.rename", params, move |s, _, reply| match reply {
            Ok(_) => {
                s.agent_settings.saved = Some("Renamed. Its id, Drive and crew stay; the old name still reaches it.".into());
                // The page shows helmd's copy again (also when helmd tidied the name).
                s.agent_settings.name.text.clear();
                s.agent_settings.orig_name.clear();
                s.load_agent(&id);
                s.refresh_roster();
            }
            Err(e) => s.agent_settings.error = Some(e.message),
        });
    }

    /// Ask helmd for the MCP servers this agent's Pi gets (`agent.mcp` without changes).
    pub fn load_agent_mcp(&mut self, id: &str) {
        if self.agent_settings.mcp_for != id {
            self.agent_settings.mcp = None;
            self.agent_settings.mcp_for = id.to_string();
        }
        self.call_agent_mcp(json!({ "agentId": id }), None);
    }

    /// Set one server to inherit, on or off for this agent; the reply is the new list.
    pub fn set_agent_mcp(&mut self, id: &str, server: &str, setting: &str) {
        self.agent_settings.error = None;
        self.agent_settings.saved = None;
        self.call_agent_mcp(mcp_params(id, server, setting), Some("Saved. Its crew get the servers from their next run."));
    }

    /// Clear the agent's own MCP settings: every server inherits.
    pub fn reset_agent_mcp(&mut self, id: &str) {
        self.agent_settings.error = None;
        self.agent_settings.saved = None;
        self.call_agent_mcp(json!({ "agentId": id, "reset": true }), Some("Reset: every server inherits."));
    }

    fn call_agent_mcp(&mut self, params: Value, saved: Option<&'static str>) {
        let id = params["agentId"].as_str().unwrap_or_default().to_string();
        self.call_public("agent.mcp", params, move |s, _, reply| {
            if s.agent_settings.mcp_for != id {
                return;
            }
            match reply.map(serde_json::from_value::<AgentMcpResult>) {
                Ok(Ok(result)) => {
                    s.agent_settings.mcp = Some(Ok(result));
                    if let Some(saved) = saved {
                        s.agent_settings.saved = Some(saved.into());
                        s.load_agent(&id);
                    }
                }
                Ok(Err(e)) => s.agent_settings.mcp = Some(Err(e.to_string())),
                Err(e) if saved.is_some() => s.agent_settings.error = Some(e.message),
                Err(e) => s.agent_settings.mcp = Some(Err(e.message)),
            }
        });
    }

    /// Open or close a dropdown that is not a model picker ("profile", "thinking").
    pub fn toggle_agent_select(&mut self, key: &'static str) {
        let cs = &mut self.agent_settings;
        cs.open = if cs.open == Some(key) { None } else { Some(key) };
    }

    pub fn set_agent_thinking(&mut self, id: &str, level: &str) {
        self.agent_settings.open = None;
        self.agent_patch(id, json!({ "thinking": level }), "Saved. It applies from the next run.");
    }

    /// Reveal a path in Finder (`open -R` for a file, `open` for a directory).
    pub fn reveal(&self, path: &str) {
        let _ = std::process::Command::new("/usr/bin/open").arg(path).spawn();
    }
}

fn label(k: &Kit, t: &str) -> El {
    crate::ui::line(text(t.to_string()).font(k.ty.small_medium).color(k.c.text_faint))
}

fn fact(k: &Kit, name: &str, value: &str, open: Option<String>) -> El {
    let mut v = col().grow(1.0).shrink().gap(2.0).child(crate::ui::para(text(value.to_string()).font(k.ty.small.mono()).color(k.c.text_muted)));
    if let Some(path) = open {
        v = v.child(
            row().child(
                Button::new("Open in Finder")
                    .variant(ButtonVariant::Ghost)
                    .control_size(ControlSize::Small)
                    .on_press(move |s: &mut App| s.reveal(&path))
                    .build(k)
                    .key(format!("agent-open-{name}")),
            ),
        );
    }
    row()
        .w_full()
        .gap(8.0)
        .items_start()
        .child(col().w(64.0).child(crate::ui::line(text(name.to_string()).font(k.ty.small).color(k.c.text_faint))))
        .child(v)
}

fn model_field(s: &App, k: &Kit, layer: &mut Vec<El>, id: &str, key: &'static str, name: &str) -> El {
    let cs = &s.agent_settings;
    let (tid, cid) = (id.to_string(), id.to_string());
    ModelPicker {
        key: format!("agent-model-{key}"),
        label: name.to_string(),
        current: cs.value(key),
        list: cs.models.as_ref().filter(|_| cs.models_for == id),
        open: cs.open == Some(key),
        disabled: !s.connected(),
    }
    .build(
        k,
        layer,
        move |s: &mut App, _: &mut Tx| s.toggle_model_picker(&tid, key),
        move |s: &mut App| {
            if s.agent_settings.open == Some(key) {
                s.agent_settings.open = None;
            }
        },
        move |s: &mut App, v: &str, _: &mut Tx| s.pick_agent_model(&cid, key, v),
    )
}

/// A dropdown of plain values (the profile, the thinking level): the same `Select` the model
/// pickers use. `options` are (label, detail); `on_choose` gets the picked option's index.
#[allow(clippy::too_many_arguments)]
fn value_select(
    s: &App,
    k: &Kit,
    layer: &mut Vec<El>,
    key: &'static str,
    label: &str,
    options: &[(String, Option<String>)],
    current: Option<usize>,
    on_choose: impl Fn(&mut App, usize) + Clone + 'static,
) -> El {
    let labels: Vec<&str> = options.iter().map(|o| o.0.as_str()).collect();
    let details: Vec<Option<String>> = options.iter().map(|o| o.1.clone()).collect();
    let owned: Vec<String> = options.iter().map(|o| o.0.clone()).collect();
    let open = s.agent_settings.open == Some(key);
    Select::new(format!("agent-{key}-pick"), &labels)
        .details(&details)
        .appearance(SelectAppearance::Field)
        .width(360.0)
        .label(label.to_string())
        .current(current.and_then(|i| labels.get(i).copied()))
        .open(open)
        .disabled(!s.connected())
        .on_toggle(move |s: &mut App| s.toggle_agent_select(key))
        .on_close(move |s: &mut App| {
            if s.agent_settings.open == Some(key) {
                s.agent_settings.open = None;
            }
        })
        .on_choose(move |s: &mut App, v: &str, _: &mut Tx| {
            s.agent_settings.open = None;
            if let Some(i) = owned.iter().position(|l| l == v) {
                on_choose(s, i);
            }
        })
        .build(k, layer)
        .w_full()
        .shrink()
}

/// The thinking level as a dropdown. Levels above the agent model's cap (when helmd's list says
/// it) are left out; the saved level stays listed.
fn thinking_select(s: &App, k: &Kit, layer: &mut Vec<El>, id: &str, current: &str, cap: Option<&str>) -> El {
    let levels = thinking_levels(&THINKING, cap, current);
    let options: Vec<(String, Option<String>)> = levels.iter().map(|l| (l.to_string(), None)).collect();
    let at = levels.iter().position(|l| *l == current);
    let cid = id.to_string();
    value_select(s, k, layer, "thinking", "Thinking", &options, at, move |s: &mut App, i| {
        if let Some(level) = levels.get(i)
            && Some(i) != at
        {
            s.set_agent_thinking(&cid, level);
        }
    })
}

/// A profile's login state for its dropdown option: "no login", "login expired" (a subscription
/// token past its expiry; Pi refreshes it on the next run) or "logged in".
pub fn login_state(p: &crate::protocol::ProfileInfo, now_ms: i64) -> &'static str {
    if p.credentials.is_empty() {
        return "no login";
    }
    let expired = p.credentials.iter().any(|c| c.expires_at.as_deref().and_then(crate::activity::parse_iso_ms).is_some_and(|t| t < now_ms));
    if expired { "login expired" } else { "logged in" }
}

/// The purpose: what the agent owns, shown under its name; saved with its own button.
fn purpose_block(s: &App, k: &Kit, id: &str) -> El {
    let cs = &s.agent_settings;
    let sid = id.to_string();
    let field = TextArea::new(&cs.purpose)
        .placeholder("What this agent owns and what it does not")
        .width(None)
        .auto_grow(2, 8)
        .disabled(!s.connected())
        .on_edit(|s: &mut App| &mut s.agent_settings.purpose)
        .on_submit(move |s: &mut App, _: &mut Tx| s.save_purpose(&sid))
        .build(k)
        .key("agent-purpose-field");
    let mut c = col().key("agent-purpose-block").w_full().gap(6.0).child(label(k, "Purpose")).child(field);
    if crate::purpose::is_placeholder(&cs.orig_purpose) {
        c = c.child(crate::ui::para(
            text("This is a placeholder from when the agent was created on demand. Say what it owns; it can set this itself once you tell it.")
                .font(k.ty.small)
                .color(k.c.text_faint),
        ));
    }
    if cs.purpose_changed() {
        let bid = id.to_string();
        c = c.child(
            row().w_full().justify_end().child(
                Button::new("Save purpose")
                    .variant(ButtonVariant::Outline)
                    .control_size(ControlSize::Small)
                    .shortcut("cmd+enter")
                    .on_press(move |s: &mut App| s.save_purpose(&bid))
                    .build(k)
                    .key("agent-purpose-save"),
            ),
        );
    }
    c
}

/// The name and alias, saved together ("Rename"); the id stays.
fn name_block(s: &App, k: &Kit, id: &str) -> El {
    let cs = &s.agent_settings;
    let field = |edit: &TextEdit, which: &'static str, label: &str, placeholder: &str| {
        let sid = id.to_string();
        TextInput::new(edit)
            .label(label.to_string())
            .placeholder(placeholder.to_string())
            .width(None)
            .disabled(!s.connected())
            .on_edit(move |s: &mut App| if which == "name" { &mut s.agent_settings.name } else { &mut s.agent_settings.alias })
            .on_submit(move |s: &mut App, _: &mut Tx| s.rename_agent(&sid))
            .build(k)
            .key(format!("agent-rename-{which}"))
            .grow(1.0)
            .shrink()
    };
    let mut alias_row = row().w_full().gap(8.0).items_end().child(field(&cs.alias, "alias", "Alias", "none"));
    if cs.renaming() {
        let bid = id.to_string();
        alias_row = alias_row.child(
            Button::new("Rename")
                .variant(ButtonVariant::Outline)
                .control_size(ControlSize::Small)
                .on_press(move |s: &mut App| s.rename_agent(&bid))
                .build(k)
                .key("agent-rename-save"),
        );
    }
    col()
        .key("agent-name")
        .w_full()
        .gap(6.0)
        .child(label(k, "Name"))
        .child(row().w_full().child(field(&cs.name, "name", "Name", "Board")))
        .child(label(k, "Alias (for @mentions)"))
        .child(alias_row)
        .child(crate::ui::para(
            text(format!("Renaming keeps the id ({id}), its Drive, crew and branches. Its old name and alias still reach it."))
                .font(k.ty.small)
                .color(k.c.text_faint),
        ))
}

fn profile_block(s: &App, k: &Kit, layer: &mut Vec<El>, c: &Agent) -> El {
    let current = c.profile.clone().unwrap_or_else(|| "main".into());
    let mut b = col().key("agent-profile").w_full().gap(6.0).child(label(k, "Profile"));
    b = b.child(crate::ui::para(text(format!("{} profile", crate::profiles::agent_profile_name(&s.profiles, c))).font(k.ty.ui).color(k.c.text_base)));
    b = b.child(crate::ui::para(text(format!("Source: {}.", crate::profiles::profile_source(c))).font(k.ty.small).color(k.c.text_faint)));
    if let Some(ch) = s.profiles.profile(&current) {
        let rows = credential_rows(ch);
        if rows.is_empty() {
            b = b.child(crate::ui::para(text("No credentials yet: add them in Settings → Profiles.").font(k.ty.small).color(k.c.warning.icon)));
        }
        for r in rows {
            let dot = rune::el().size(7.0, 7.0).radius(3.5).fill(if r.editable { k.c.success.icon } else { k.c.text_faint });
            b = b.child(row().w_full().gap(8.0).center_y().child(dot).child(
                col().grow(1.0).shrink().child(crate::ui::para(text(format!("{}: {}", r.name, r.how)).font(k.ty.small).color(k.c.text_muted))),
            ));
        }
    }
    let all = s.profiles.all();
    if all.len() > 1 {
        let now = crate::activity::now_ms();
        let options: Vec<(String, Option<String>)> = all.iter().map(|p| (p.name.clone(), Some(login_state(p, now).to_string()))).collect();
        let ids: Vec<String> = all.iter().map(|c| c.id.clone()).collect();
        let selected = ids.iter().position(|id| *id == current);
        let agent_id = c.id.clone();
        b = b.child(value_select(s, k, layer, "profile", "Profile", &options, selected, move |s: &mut App, i| {
            if let Some(id) = ids.get(i)
                && Some(i) != selected
            {
                s.set_agent_profile(&agent_id, id);
            }
        }));
    }
    b
}

fn mcp_block(s: &App, k: &Kit, id: &str) -> El {
    let cs = &s.agent_settings;
    let b = col().key("agent-mcp-section").w_full().gap(6.0).child(label(k, "MCP servers"));
    let result = match cs.mcp.as_ref().filter(|_| cs.mcp_for == id) {
        None => return b.child(crate::ui::line(text("Loading…").font(k.ty.small).color(k.c.text_muted))),
        Some(Err(e)) => return b.child(crate::ui::para(text(e.clone()).key("agent-mcp-error").font(k.ty.small).color(k.c.danger.icon))),
        Some(Ok(r)) => r,
    };
    let (aid, rid) = (id.to_string(), id.to_string());
    b.child(crate::mcp_list::view(
        crate::mcp_list::McpList {
            key: "agent-mcp",
            title: "Servers",
            blurb: "Inherits your Pi servers and the all-agents settings. Changes apply from the next run.",
            scope: crate::mcp_list::Scope::Agent,
            servers: &result.servers,
            warnings: &result.warnings,
            state: &cs.mcp_list,
            state_mut: |a: &mut App| &mut a.agent_settings.mcp_list,
            enabled: s.connected(),
            set: std::rc::Rc::new(move |a: &mut App, server: &str, setting: &str| a.set_agent_mcp(&aid, server, setting)),
            reset_all: std::rc::Rc::new(move |a: &mut App| a.reset_agent_mcp(&rid)),
        },
        k,
    ))
}

pub fn pane(s: &App, k: &Kit, id: &str, layer: &mut Vec<El>) -> El {
    let mut body = col().key("agent-settings-body").w_full().max_w(720.0).shrink().gap(20.0).px(28.0).py(20.0);
    let back_id = id.to_string();
    body = body.child(
        row().child(
            Button::new("Back to captain")
                .variant(ButtonVariant::Ghost)
                .control_size(ControlSize::Small)
                .on_press(move |s: &mut App| s.select(View::Agent(back_id.clone())))
                .build(k)
                .key("agent-settings-back"),
        ),
    );
    let Some(d) = s.agents.get(id) else {
        return body.child(text("Loading…").font(k.ty.ui).color(k.c.text_muted));
    };
    let c = &d.agent;
    body = body.child(crate::ui::line(text(format!("{} settings", c.name)).font(k.ty.body_medium).color(k.c.text_strong)));
    if let Some(err) = &s.agent_settings.error {
        body = body.child(crate::ui::para(text(err.clone()).key("agent-settings-error").font(k.ty.small).color(k.c.danger.icon)));
    } else if let Some(saved) = &s.agent_settings.saved {
        body = body.child(crate::ui::para(text(saved.clone()).key("agent-settings-saved").font(k.ty.small).color(k.c.success.icon)));
    }
    if !s.connected() {
        body = body.child(text("Connecting to helmd…").font(k.ty.ui).color(k.c.warning.icon));
    }
    body = body.child(name_block(s, k, id));
    body = body.child(crate::characters::settings_section(s, k, id, layer));
    body = body.child(purpose_block(s, k, id));
    body = body.child(profile_block(s, k, layer, c));
    if let Some(lease) = crate::lease::settings_block(s, k, id) {
        body = body.child(lease);
    }

    let current = c.thinking.clone().unwrap_or_else(|| "medium".into());
    body = body.child(
        col()
            .key("agent-model")
            .w_full()
            .gap(16.0)
            .child(col().w_full().gap(6.0).child(label(k, "Captain model")).child(model_field(s, k, layer, id, "model", "Captain model")))
            .child(col().w_full().gap(6.0).child(label(k, "Thinking")).child(thinking_select(
                s,
                k,
                layer,
                id,
                &current,
                s.agent_settings.model(s.agent_settings.value("model")).and_then(|m| m.thinking_cap.as_deref()),
            ))),
    );
    let mut work_thread = col().key("agent-thread").w_full().gap(16.0).child(label(k, "Crew models"));
    let kinds = [
        ("coding", "Coding", "code changes and design"),
        ("simple", "Simple", "small, well-defined edits and lookups"),
        ("trivial", "Trivial", "mechanical chores: renames, formatting, summaries"),
    ];
    for (key, name, hint) in kinds {
        work_thread = work_thread.child(
            col()
                .w_full()
                .gap(6.0)
                .child(
                    col()
                        .w_full()
                        .gap(2.0)
                        .child(crate::ui::line(text(name.to_string()).font(k.ty.small_medium).color(k.c.text_muted)))
                        .child(crate::ui::para(text(hint.to_string()).font(k.ty.small).color(k.c.text_faint))),
                )
                .child(model_field(s, k, layer, id, key, name)),
        );
    }
    body = body.child(work_thread);
    body = body.child(mcp_block(s, k, id));

    let mut facts = col().key("agent-facts").w_full().gap(4.0).child(label(k, "About"));
    facts = facts.child(fact(k, "id", &c.id, None));
    if let Some(a) = &c.alias {
        facts = facts.child(fact(k, "alias", &format!("@{a}"), None));
    }
    if !c.former_aliases.is_empty() {
        facts = facts.child(fact(k, "was", &c.former_aliases.join(", "), None));
    }
    if let Some(dir) = &c.project_dir {
        facts = facts.child(fact(k, "project", dir, Some(dir.clone())));
    }
    if !d.drive_path.is_empty() {
        facts = facts.child(fact(k, "drive", &d.drive_path, Some(d.drive_path.clone())));
    }
    body = body.child(facts);
    body = body.child(crate::archive::settings_button(s, k, id));
    col()
        .key("agent-settings-scroll")
        .w_full()
        .grow(1.0)
        .min_h(0.0)
        .scroll(ScrollSpec { stick_bottom: false })
        .scroll_edge_fade(12.0)
        .child(col().w_full().items_center().child(body))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn agent() -> Agent {
        serde_json::from_value(json!({
            "id": "board", "name": "Board", "model": { "provider": "anthropic", "id": "opus" },
            "threadModels": { "coding": { "provider": "anthropic", "id": "opus" }, "simple": { "provider": "a", "id": "b/c" } }
        }))
        .unwrap()
    }

    #[test]
    fn model_fields_fill_from_the_agent() {
        let mut cs = AgentSettings::default();
        cs.fill(&agent(), true);
        assert_eq!(cs.value("model"), "anthropic/opus");
        assert_eq!(cs.value("simple"), "a/b/c");
        assert_eq!(cs.value("trivial"), "");
    }

    use rune::{Env, Runtime};

    fn app() -> Runtime<App> {
        let mut s = App::default();
        crate::sample::agent_settings(&mut s);
        s.agent_settings.models = None;
        let mut rt = Runtime::new(s, crate::view::view, (1180.0, 1600.0), Env::new(true, 1.0));
        rt.on_key = Some(crate::on_key);
        rt.poll = Some(crate::poll);
        settle(&mut rt);
        rt
    }

    fn settle(rt: &mut Runtime<App>) {
        for i in 0..4 {
            rt.frame(if i == 0 { 1.0 / 60.0 } else { 0.25 });
        }
    }

    fn press(rt: &mut Runtime<App>, key: &str) {
        let (x, y) = rt.find(key).unwrap_or_else(|| panic!("no {key}"));
        rt.pointer_move(x, y);
        rt.frame(1.0 / 60.0);
        rt.pointer_down(x, y);
        rt.pointer_up(x, y);
        settle(rt);
    }

    /// Answer the newest helmd call of `method` made without a client; its params.
    fn answer(rt: &mut Runtime<App>, method: &str, reply: Value) -> Value {
        let calls: Vec<_> = rt.state.calls.borrow_mut().drain(..).collect();
        let (_, params, done) = calls.into_iter().rfind(|(m, ..)| m == method).expect(method);
        rt.update(move |s, tx| done(s, tx, Ok(reply)));
        settle(rt);
        params
    }

    /// The page with `models.list` asked and answered (as opening it does).
    fn loaded() -> Runtime<App> {
        let mut rt = app();
        rt.update(|s, _| s.load_models("board"));
        let params = answer(&mut rt, "models.list", serde_json::to_value(models_json()).unwrap());
        assert_eq!(params, json!({ "agentId": "board" }));
        rt
    }

    fn models_json() -> Value {
        json!({ "profileId": "work", "models": [
            { "id": "anthropic/claude-opus-5-5", "provider": "anthropic", "name": "claude-opus-5-5", "contextWindow": 1000000 },
            { "id": "anthropic/claude-sonnet-5-5", "provider": "anthropic", "name": "claude-sonnet-5-5" },
            { "id": "cf/clef", "provider": "cf", "name": "clef", "thinkingCap": "off" }
        ] })
    }

    #[test]
    fn the_dropdown_lists_the_models_from_helmd() {
        let mut rt = loaded();
        assert_eq!(rt.state.agent_settings.models.as_ref().map(|m| m.models.len()), Some(3));
        assert!(rt.find("agent-model-coding-content").is_none(), "closed until pressed");
        press(&mut rt, "agent-model-coding-trigger");
        assert_eq!(rt.state.agent_settings.open, Some("coding"));
        assert!(rt.find("agent-model-coding-content").is_some(), "the listbox shows");
        // helmd's three models, under their providers; the current one is listed (no "Unavailable").
        assert!(rt.find("agent-model-coding-scroll-area/scroll/rows/option2").is_some());
        assert!(rt.find("agent-model-coding-scroll-area/scroll/rows/option3").is_none());
        assert!(rt.find("agent-model-coding-scroll-area/scroll/rows/group2").is_some(), "the cf group starts at the third option");
        // Escape closes it.
        rt.key(rune::KeyEvent { key: rune::Key::Escape, mods: Default::default() });
        settle(&mut rt);
        assert_eq!(rt.state.agent_settings.open, None);
    }

    #[test]
    fn the_keyboard_opens_the_dropdown_and_escape_closes_it() {
        let mut rt = loaded();
        rt.update(|_, tx| tx.focus("agent-model-simple-trigger", true));
        settle(&mut rt);
        rt.key(rune::KeyEvent { key: rune::Key::Down, mods: Default::default() });
        settle(&mut rt);
        assert_eq!(rt.state.agent_settings.open, Some("simple"));
        rt.key(rune::KeyEvent { key: rune::Key::Escape, mods: Default::default() });
        settle(&mut rt);
        assert_eq!(rt.state.agent_settings.open, None);
    }

    #[test]
    fn picking_a_model_saves_it_through_agent_update() {
        let mut rt = loaded();
        press(&mut rt, "agent-model-coding-trigger");
        press(&mut rt, "agent-model-coding-scroll-area/scroll/rows/option2");
        assert_eq!(rt.state.agent_settings.open, None);
        assert_eq!(rt.state.agent_settings.value("coding"), "cf/clef");
        let params = answer(&mut rt, "agent.update", json!({}));
        assert_eq!(params, json!({ "agentId": "board", "patch": { "threadModels": { "coding": { "provider": "cf", "id": "clef" } } } }));
        // Picking the current value saves nothing.
        rt.update(|s, _| s.pick_agent_model("board", "model", "anthropic/claude-opus-5-5"));
        assert!(!rt.state.calls.borrow().iter().any(|(m, ..)| m == "agent.update"));
    }

    #[test]
    fn an_unavailable_current_value_is_shown_and_marked() {
        let mut rt = loaded();
        // The trivial thread model, Haiku, is not in this profile's list.
        assert!(rt.find("agent-model-trivial-unavailable").is_some());
        assert!(rt.find("agent-model-coding-unavailable").is_none());
        press(&mut rt, "agent-model-trivial-trigger");
        assert!(rt.find("agent-model-trivial-scroll-area/scroll/rows/group0").is_some(), "listed first, under Unavailable");
        let opts = crate::model_picker::options(&rt.state.agent_settings.models.as_ref().unwrap().models, "anthropic/claude-haiku-4-5");
        assert_eq!((opts[0].group.as_str(), opts[0].detail.as_deref()), (crate::model_picker::UNAVAILABLE, Some("unavailable")));
    }

    #[test]
    fn thinking_stops_at_the_agent_models_cap() {
        let mut rt = loaded();
        press(&mut rt, "agent-thinking-pick-trigger");
        assert!(rt.find("agent-thinking-pick-scroll-area/scroll/rows/option6").is_some(), "all seven levels");
        rt.update(|s, _| {
            s.agent_settings.fields.insert("model", "cf/clef".into());
        });
        settle(&mut rt);
        // off, plus the saved level.
        assert!(rt.find("agent-thinking-pick-scroll-area/scroll/rows/option1").is_some());
        assert!(rt.find("agent-thinking-pick-scroll-area/scroll/rows/option2").is_none());
    }

    #[test]
    fn picking_a_thinking_level_saves_it() {
        let mut rt = loaded();
        press(&mut rt, "agent-thinking-pick-trigger");
        assert_eq!(rt.state.agent_settings.open, Some("thinking"));
        press(&mut rt, "agent-thinking-pick-scroll-area/scroll/rows/option0");
        assert_eq!(rt.state.agent_settings.open, None);
        let params = answer(&mut rt, "agent.update", json!({}));
        assert_eq!(params, json!({ "agentId": "board", "patch": { "thinking": "off" } }));
    }

    #[test]
    fn the_profile_select_lists_profiles_with_their_login() {
        let p = |c: serde_json::Value| {
            serde_json::from_value::<crate::protocol::ProfileInfo>(json!({ "id": "x", "name": "X", "credentials": c })).unwrap()
        };
        assert_eq!(login_state(&p(json!([])), 0), "no login");
        assert_eq!(login_state(&p(json!([{ "provider": "anthropic", "kind": "oauth", "expiresAt": "2030-01-01T00:00:00.000Z" }])), 0), "logged in");
        assert_eq!(
            login_state(&p(json!([{ "provider": "anthropic", "kind": "oauth", "expiresAt": "2000-01-01T00:00:00.000Z" }])), i64::MAX),
            "login expired"
        );
    }

    #[test]
    fn a_model_field_becomes_the_matching_update_patch() {
        assert_eq!(model_patch("model", " anthropic/opus "), Some(json!({ "model": { "provider": "anthropic", "id": "opus" } })));
        assert_eq!(model_patch("coding", "a/b/c"), Some(json!({ "threadModels": { "coding": { "provider": "a", "id": "b/c" } } })));
        assert_eq!(model_patch("model", "opus"), None);
        assert_eq!(model_patch("model", "/x"), None);
        assert_eq!(model_patch("model", "x/"), None);
    }

    #[test]
    fn the_source_of_a_profile_is_said_in_words() {
        let mut c = agent();
        assert_eq!(crate::profiles::profile_source(&c), "the default");
        c.profile_choice = Some(crate::protocol::ProfileChoice { by: "user".into(), reason: "you said so".into(), ..Default::default() });
        assert_eq!(crate::profiles::profile_source(&c), "set by you");
        c.profile_choice = Some(crate::protocol::ProfileChoice { by: "classifier".into(), reason: "Work 0.88".into(), ..Default::default() });
        assert_eq!(crate::profiles::profile_source(&c), "chosen by the classifier (Work 0.88)");
    }

    #[test]
    fn the_name_fields_fill_keep_edits_and_become_rename_params() {
        let mut c = agent();
        c.alias = Some("brd".into());
        let mut cs = AgentSettings::default();
        cs.fill(&c, true);
        assert_eq!((cs.name.text.as_str(), cs.alias.text.as_str()), ("Board", "brd"));
        assert!(!cs.renaming());
        cs.name = TextEdit::new("Pinboard");
        assert!(cs.renaming());
        // A live reload keeps the name being typed; opening the page resets it.
        cs.fill(&c, false);
        assert_eq!(cs.name.text, "Pinboard");
        cs.fill(&c, true);
        assert_eq!(cs.name.text, "Board");

        assert_eq!(
            rename_params("board", "  Pin   board ", "@pin", "Board", "brd"),
            Some(json!({ "agentId": "board", "name": "Pin board", "alias": "pin" }))
        );
        assert_eq!(rename_params("board", "Board", "", "Board", "brd"), Some(json!({ "agentId": "board", "name": "Board", "alias": null })));
        assert_eq!(rename_params("board", "Board", "brd", "Board", "brd"), None);
        assert_eq!(rename_params("board", "   ", "x", "Board", "brd"), None);
    }

    #[test]
    fn the_purpose_field_fills_keeps_edits_and_saves_through_agent_update() {
        let mut cs = AgentSettings::default();
        let mut c = agent();
        c.purpose = "The shop.".into();
        cs.fill(&c, true);
        assert_eq!(cs.purpose.text, "The shop.");
        assert!(!cs.purpose_changed());
        cs.purpose = TextEdit::new("The shop and its docs.");
        assert!(cs.purpose_changed());
        // A live reload keeps the text being typed; opening the page resets it.
        cs.fill(&c, false);
        assert_eq!(cs.purpose.text, "The shop and its docs.");
        cs.fill(&c, true);
        assert_eq!(cs.purpose.text, "The shop.");

        let mut s = App::default();
        s.agent_settings = cs;
        s.agent_settings.purpose = TextEdit::new(" New purpose ");
        s.save_purpose("board");
        let (method, params, _) = s.calls.borrow_mut().remove(0);
        assert_eq!(method, "agent.update");
        assert_eq!(params, json!({ "agentId": "board", "patch": { "purpose": "New purpose" } }));
        s.agent_settings.purpose = TextEdit::new("  ");
        s.save_purpose("board");
        assert!(s.calls.borrow().is_empty());
        assert!(s.agent_settings.error.is_some());
    }

    #[test]
    fn an_mcp_toggle_saves_through_agent_mcp() {
        let mut rt = loaded();
        rt.update(|s, _| s.agent_settings.mcp_list.open = false);
        settle(&mut rt);
        assert!(rt.find("agent-mcp-summary").is_some(), "a collapsed summary first");
        assert!(rt.find("agent-mcp-projects-switch").is_none());
        rt.update(|s, _| s.agent_settings.mcp_list.open = true);
        settle(&mut rt);
        assert!(rt.find("agent-mcp-projects-switch").is_some(), "one row per server once open");
        rt.update(|s, _| s.set_agent_mcp("board", "projects", "off"));
        let mut reply = serde_json::to_value(json!({
            "agent": { "id": "board", "name": "Board" },
            "servers": [{ "name": "projects", "transport": "http", "enabled": false, "from": "user", "changedBy": "agent", "agent": "off" }],
            "baseDir": "/u", "warnings": []
        }))
        .unwrap();
        reply["agent"]["pi"] = json!({ "mcp": { "disable": ["projects"] } });
        let params = answer(&mut rt, "agent.mcp", reply);
        assert_eq!(params, json!({ "agentId": "board", "disable": ["projects"] }));
        let mcp = rt.state.agent_settings.mcp.as_ref().unwrap().as_ref().unwrap();
        assert_eq!(mcp.servers[0].agent, "off");
        assert!(rt.state.agent_settings.saved.as_deref().unwrap_or_default().starts_with("Saved"));
        assert!(rt.find("agent-mcp-projects-reset").is_some(), "an overridden row has ↺");
        assert!(rt.find("agent-mcp-projects-tag").is_some());
        assert!(rt.find("agent-mcp-reset-all").is_some());
        assert_eq!(mcp_params("board", "x", "inherit"), json!({ "agentId": "board", "inherit": ["x"] }));
        assert_eq!(mcp_params("board", "x", "on"), json!({ "agentId": "board", "enable": ["x"] }));
    }

    #[test]
    fn the_page_renders_with_and_without_the_agent_loaded() {
        let mut s = App::default();
        s.view = View::AgentSettings("board".into());
        let k = rune_theme_opencode::kit(true);
        let _ = pane(&s, k, "board", &mut Vec::new());
        s.agents.insert("board".into(), crate::protocol::AgentGetResult { agent: agent(), ..Default::default() });
        let _ = pane(&s, k, "board", &mut Vec::new());
    }
}
