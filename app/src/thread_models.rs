//! "Thread models", on an agent's settings page (`agent.update`) and as the defaults in Settings
//! (`settings.setModels`): the model and thinking level each thread kind starts with, and the
//! allowlist (the models an agent may pick for its threads, each with its highest thinking level).
//! Every pick saves at once.

use std::rc::Rc;

use rune::{El, Tx, col, row, text};
use rune_kit::{Button, ButtonVariant, ControlSize, Kit, Select, SelectAppearance};
use serde_json::{Value, json};

use crate::agent_settings::{THINKING, parse_model};
use crate::model_picker::{ModelPicker, thinking_levels};
use crate::protocol::{AgentGetResult, AllowedThreadModel, ModelsListResult, ThreadModelChoice, ThreadThinking};
use crate::settings::settings_error;
use crate::state::App;

pub const KINDS: [(&str, &str, &str); 3] = [
    ("coding", "Coding", "code changes and design"),
    ("simple", "Simple", "small, well-defined edits and lookups"),
    ("trivial", "Trivial", "renames, formatting, summaries"),
];

/// The allowlist's option for "no cap".
const ANY: &str = "any";

/// Whose settings a section edits.
#[derive(Clone, PartialEq)]
pub enum Scope {
    Agent(String),
    Defaults,
}

impl Scope {
    fn prefix(&self) -> &'static str {
        match self {
            Scope::Agent(_) => "agent-threads",
            Scope::Defaults => "default-threads",
        }
    }
}

/// One allowlist row.
struct Entry {
    model: String,
    max: Option<String>,
    /// The kinds this is the default model of: always allowed, so it has no remove button.
    kinds: Vec<String>,
    /// The entry as helmd takes it, without `maxThinking`.
    json: Value,
}

/// An allowlist entry as `threadAllowedAdd` takes it, its note, price and origin kept.
fn entry_json(c: &AllowedThreadModel) -> Value {
    let mut v = json!({ "model": { "provider": c.model.provider, "id": c.model.id } });
    if let Some(g) = &c.good_for {
        v["goodFor"] = json!(g);
    }
    if let Some(p) = &c.price {
        v["price"] = json!({ "input": p.input, "output": p.output });
        for (key, value) in [("cacheRead", p.cache_read), ("cacheWrite", p.cache_write)] {
            if let Some(value) = value {
                v["price"][key] = json!(value);
            }
        }
    }
    if let Some(by) = &c.allowed_by {
        v["allowedBy"] = json!({ "agentId": by.agent_id, "name": by.name, "at": by.at });
        if let Some(r) = &by.request {
            v["allowedBy"]["request"] = json!(r);
        }
    }
    v
}

fn entry(c: &AllowedThreadModel) -> Entry {
    Entry { model: c.model.full(), max: c.max_thinking.clone(), kinds: c.kinds.clone(), json: entry_json(c) }
}

fn default_entry(c: &ThreadModelChoice) -> Entry {
    entry(&AllowedThreadModel {
        model: c.model.clone(),
        max_thinking: c.max_thinking.clone(),
        good_for: c.good_for.clone(),
        price: c.price.clone(),
        allowed_by: c.allowed_by.clone(),
        kinds: Vec::new(),
    })
}

fn level_of<'a>(t: Option<&'a ThreadThinking>, kind: &str) -> Option<&'a str> {
    let t = t?;
    match kind {
        "coding" => t.coding.as_deref(),
        "simple" => t.simple.as_deref(),
        _ => t.trivial.as_deref(),
    }
}

impl App {
    fn save_thread_models(&mut self, scope: &Scope, patch: Value) {
        self.thread_models_open = None;
        if !self.connected() {
            return;
        }
        match scope {
            Scope::Agent(id) => self.agent_patch(id, patch, "Saved. It applies to threads started from now on."),
            Scope::Defaults => self.call_public("settings.setModels", patch, |s, _, reply| match reply {
                Ok(v) => {
                    s.settings.error = None;
                    s.settings.saved = Some("Saved. It applies to threads started from now on.".into());
                    s.apply_settings_public(v)
                }
                Err(e) => s.settings.error = Some(settings_error(&e)),
            }),
        }
    }

    fn toggle_thread_select(&mut self, key: &str) {
        self.thread_models_open = if self.thread_models_open.as_deref() == Some(key) { None } else { Some(key.to_string()) };
    }
}

fn close(s: &mut App, key: &str) {
    if s.thread_models_open.as_deref() == Some(key) {
        s.thread_models_open = None;
    }
}

/// A small dropdown of thinking levels; `on_choose` gets the picked option's index.
#[allow(clippy::too_many_arguments)]
fn level_select(
    s: &App,
    k: &Kit,
    layer: &mut Vec<El>,
    key: String,
    label: &str,
    width: f32,
    options: Vec<String>,
    at: Option<usize>,
    on_choose: impl Fn(&mut App, usize) + Clone + 'static,
) -> El {
    let labels: Vec<&str> = options.iter().map(String::as_str).collect();
    let (toggle, shut, owned) = (key.clone(), key.clone(), options.clone());
    Select::new(key.clone(), &labels)
        .appearance(SelectAppearance::Field)
        .width(width)
        .label(label.to_string())
        .current(at.and_then(|i| labels.get(i).copied()))
        .open(s.thread_models_open.as_deref() == Some(key.as_str()))
        .disabled(!s.connected())
        .on_toggle(move |s: &mut App| s.toggle_thread_select(&toggle))
        .on_close(move |s: &mut App| close(s, &shut))
        .on_choose(move |s: &mut App, v: &str, _: &mut Tx| {
            s.thread_models_open = None;
            if let Some(i) = owned.iter().position(|l| l == v)
                && Some(i) != at
            {
                on_choose(s, i);
            }
        })
        .build(k, layer)
}

/// A kind's default thinking level. On an agent the first option follows the default.
fn kind_thinking(
    s: &App,
    k: &Kit,
    layer: &mut Vec<El>,
    scope: &Scope,
    kind: &'static str,
    own: Option<&str>,
    default: &str,
    cap: Option<&str>,
) -> El {
    let levels = thinking_levels(&THINKING, cap, own.unwrap_or(default));
    let inherits = matches!(scope, Scope::Agent(_));
    let mut options: Vec<String> = levels.iter().map(|l| l.to_string()).collect();
    let mut values: Vec<Value> = levels.iter().map(|l| json!(l)).collect();
    if inherits {
        options.insert(0, format!("Default ({default})"));
        values.insert(0, Value::Null);
    }
    let set = if inherits { own } else { Some(own.unwrap_or(default)) };
    let at = values.iter().position(|v| v.as_str() == set);
    let sc = scope.clone();
    level_select(s, k, layer, format!("{}-{kind}-thinking", scope.prefix()), "Thinking", 160.0, options, at, move |s, i| {
        s.save_thread_models(&sc, json!({ "threadThinking": { kind: values[i] } }))
    })
}

fn picker(
    s: &App,
    k: &Kit,
    layer: &mut Vec<El>,
    key: String,
    label: &str,
    current: &str,
    list: Option<&ModelsListResult>,
    on_choose: Rc<dyn Fn(&mut App, &str)>,
) -> El {
    let (toggle, shut) = (key.clone(), key.clone());
    let open = s.thread_models_open.as_deref() == Some(key.as_str());
    ModelPicker { key, label: label.to_string(), current, list, open, disabled: !s.connected() }.build(
        k,
        layer,
        move |s: &mut App, _: &mut Tx| s.toggle_thread_select(&toggle),
        move |s: &mut App| close(s, &shut),
        move |s: &mut App, v: &str, _: &mut Tx| on_choose(s, v),
    )
}

fn kind_block(k: &Kit, name: &str, hint: &str, model: El, thinking: El) -> El {
    col()
        .w_full()
        .gap(6.0)
        .child(
            row()
                .w_full()
                .gap(8.0)
                .center_y()
                .child(text(name.to_string()).font(k.ty.small_medium).color(k.c.text_muted))
                .child(text(hint.to_string()).font(k.ty.small).color(k.c.text_faint).shrink().min_w(0.0).truncate()),
        )
        .child(row().w_full().gap(8.0).items_start().child(col().grow(1.0).shrink().min_w(0.0).child(model)).child(thinking))
}

fn allowed_row(s: &App, k: &Kit, layer: &mut Vec<El>, scope: &Scope, e: &Entry, cap: Option<&str>) -> El {
    let prefix = scope.prefix();
    let (provider, name) = e.model.split_once('/').unwrap_or(("", &e.model));
    let mut note = provider.to_string();
    if !e.kinds.is_empty() {
        note.push_str(&format!(" · {}", e.kinds.join(", ")));
    }
    let current = e.max.as_deref().unwrap_or(ANY);
    let levels = thinking_levels(&THINKING, cap, current);
    let mut options = vec![ANY.to_string()];
    options.extend(levels.iter().map(|l| l.to_string()));
    let at = options.iter().position(|o| o == current);
    let (sc, base, values) = (scope.clone(), e.json.clone(), options.clone());
    let max = level_select(s, k, layer, format!("{prefix}-max-{}", e.model), "Max thinking", 120.0, options, at, move |s, i| {
        let mut next = base.clone();
        if values[i] != ANY {
            next["maxThinking"] = json!(values[i]);
        }
        s.save_thread_models(&sc, json!({ "threadAllowedAdd": [next] }))
    });
    let mut r = row()
        .key(format!("{prefix}-allowed-{}", e.model))
        .w_full()
        .gap(8.0)
        .center_y()
        .child(
            row()
                .grow(1.0)
                .shrink()
                .min_w(0.0)
                .gap(8.0)
                .center_y()
                .child(text(name.to_string()).font(k.ty.small_medium).color(k.c.text_base).shrink().min_w(0.0).truncate())
                .child(text(note).font(k.ty.small).color(k.c.text_faint).shrink().min_w(0.0).truncate()),
        )
        .child(max);
    // A kind's model stays allowed whatever the list says: the empty slot keeps the columns aligned.
    let mut slot = row().w(28.0).center();
    if e.kinds.is_empty() {
        let (sc, model) = (scope.clone(), e.json["model"].clone());
        slot = slot.child(
            Button::new("✕")
                .variant(ButtonVariant::GhostMuted)
                .control_size(ControlSize::Small)
                .disabled(!s.connected())
                .on_press(move |s: &mut App| s.save_thread_models(&sc, json!({ "threadAllowedRemove": [model] })))
                .build(k)
                .help(format!("Remove {name}"))
                .key(format!("{prefix}-remove-{}", e.model)),
        );
    }
    r = r.child(slot);
    r
}

/// The allowlist: a row per model, a picker that adds one, and Reset when the list is its own.
fn allowlist(s: &App, k: &Kit, layer: &mut Vec<El>, scope: &Scope, entries: &[Entry], own: bool, list: Option<&ModelsListResult>) -> El {
    let prefix = scope.prefix();
    let source = match (scope, own) {
        (Scope::Agent(_), true) => "this agent's list",
        (Scope::Agent(_), false) => "the default list",
        (Scope::Defaults, true) => "",
        (Scope::Defaults, false) => "built-in list",
    };
    let mut head = row()
        .w_full()
        .gap(8.0)
        .center_y()
        .child(text("Allowed models").font(k.ty.small_medium).color(k.c.text_muted))
        .child(text(source).key(format!("{prefix}-source")).font(k.ty.small).color(k.c.text_faint))
        .child(rune::el().grow(1.0))
        .child(text("Max thinking").font(k.ty.small).color(k.c.text_faint));
    if own {
        let sc = scope.clone();
        head = head.child(
            text("Reset")
                .key(format!("{prefix}-reset"))
                .font(k.ty.small)
                .color(k.c.text_accent)
                .help(if matches!(scope, Scope::Defaults) { "Back to the built-in list" } else { "Back to the default list" })
                .on_press(move |s: &mut App| s.save_thread_models(&sc, json!({ "threadAllowed": null }))),
        );
    }
    let mut c = col().key(format!("{prefix}-allowlist")).w_full().gap(6.0).child(head);
    for e in entries {
        let cap = list.and_then(|l| l.models.iter().find(|m| m.id == e.model)).and_then(|m| m.thinking_cap.as_deref());
        c = c.child(allowed_row(s, k, layer, scope, e, cap));
    }
    // Only models not listed yet can be added.
    let rest = list.map(|l| {
        let mut l = l.clone();
        l.models.retain(|m| !entries.iter().any(|e| e.model == m.id));
        l
    });
    let sc = scope.clone();
    let add: Rc<dyn Fn(&mut App, &str)> = Rc::new(move |s, v| {
        if let Some(model) = parse_model(v) {
            s.save_thread_models(&sc, json!({ "threadAllowedAdd": [{ "model": model }] }))
        }
    });
    c.child(picker(s, k, layer, format!("{prefix}-add"), "Add a model", "", rest.as_ref(), add))
}

/// The section of an agent's settings. `model_field` draws its model dropdowns (their state is the page's).
pub fn agent_section(
    s: &App,
    k: &Kit,
    layer: &mut Vec<El>,
    d: &AgentGetResult,
    model_field: impl Fn(&mut Vec<El>, &'static str, &'static str) -> El,
) -> El {
    let c = &d.agent;
    let scope = Scope::Agent(c.id.clone());
    let list = s.agent_settings.models.as_ref().filter(|_| s.agent_settings.models_for == c.id);
    let mut b = col()
        .key("agent-thread")
        .w_full()
        .gap(16.0)
        .child(crate::ui::line(text("Thread models").font(k.ty.small_medium).color(k.c.text_faint)));
    for (kind, name, hint) in KINDS {
        let cap = s.agent_settings.model(s.agent_settings.value(kind)).and_then(|m| m.thinking_cap.as_deref());
        // helmd before `threadThinkingDefaults` ran the kinds at these levels.
        let default = level_of(d.thread_thinking_defaults.as_ref(), kind).unwrap_or(match kind {
            "coding" => "medium",
            "simple" => "low",
            _ => "off",
        });
        let model = model_field(layer, kind, name);
        let thinking = kind_thinking(s, k, layer, &scope, kind, level_of(c.thread_thinking.as_ref(), kind), default, cap);
        b = b.child(kind_block(k, name, hint, model, thinking));
    }
    let entries: Vec<Entry> = d.thread_choices.iter().map(entry).collect();
    b.child(allowlist(s, k, layer, &scope, &entries, d.thread_allowed_own, list))
}

/// Settings → Thread models: the kind models new agents start with, and the thinking levels and
/// allowlist of every agent without its own.
pub fn defaults_section(s: &App, k: &Kit, layer: &mut Vec<El>) -> El {
    let mut b = col()
        .key("settings-thread-models-section")
        .w_full()
        .gap(16.0)
        .child(
            col()
                .w_full()
                .gap(4.0)
                .child(crate::ui::line(text("Thread models").font(k.ty.body_medium).color(k.c.text_strong)))
                .child(crate::ui::para(
                    text("Kind models are for new agents; thinking and the allowed list for every agent without its own.")
                        .font(k.ty.small)
                        .color(k.c.text_faint),
                )),
        );
    let Some(d) = s.settings.result.as_ref().and_then(|r| r.thread_defaults.as_ref()) else {
        return b.child(crate::ui::line(text("Not available from this helmd.").font(k.ty.small).color(k.c.text_muted)));
    };
    let scope = Scope::Defaults;
    let list = s.settings.helper.models.as_ref();
    for (kind, name, hint) in KINDS {
        let current = match kind {
            "coding" => d.models.coding.full(),
            "simple" => d.models.simple.full(),
            _ => d.models.trivial.full(),
        };
        let cap = list.and_then(|l| l.models.iter().find(|m| m.id == current)).and_then(|m| m.thinking_cap.as_deref());
        let pick: Rc<dyn Fn(&mut App, &str)> = Rc::new(move |s, v| {
            if let Some(model) = parse_model(v) {
                s.save_thread_models(&Scope::Defaults, json!({ "threadModels": { kind: model } }))
            }
        });
        let model = picker(s, k, layer, format!("default-threads-{kind}-model"), name, &current, list, pick);
        let level = level_of(Some(&d.thinking), kind).unwrap_or("off");
        let thinking = kind_thinking(s, k, layer, &scope, kind, Some(level), level, cap);
        b = b.child(kind_block(k, name, hint, model, thinking));
    }
    let entries: Vec<Entry> = d.allowed.iter().map(default_entry).collect();
    b.child(allowlist(s, k, layer, &scope, &entries, d.allowed_set, list))
}

#[cfg(test)]
mod tests {
    use super::*;
    use rune::{Env, Runtime};

    fn app(fill: fn(&mut App)) -> Runtime<App> {
        let mut s = App::default();
        fill(&mut s);
        let mut rt = Runtime::new(s, crate::view::view, (1180.0, 4000.0), Env::new(true, 1.0));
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

    fn choose(rt: &mut Runtime<App>, key: &str, option: usize) {
        press(rt, &format!("{key}-trigger"));
        press(rt, &format!("{key}-scroll-area/scroll/rows/option{option}"));
    }

    /// The newest call of `method` made without a client: its params.
    fn saved(rt: &mut Runtime<App>, method: &str) -> Value {
        let calls: Vec<_> = rt.state.calls.borrow_mut().drain(..).collect();
        calls.into_iter().rfind(|(m, ..)| m == method).expect(method).1
    }

    #[test]
    fn an_agents_kind_thinking_saves_and_returns_to_the_default() {
        let mut rt = app(crate::sample::agent_settings);
        // The sample sets coding to high: option 0 is "Default (medium)".
        choose(&mut rt, "agent-threads-coding-thinking", 0);
        assert_eq!(
            saved(&mut rt, "agent.update"),
            json!({ "agentId": "board", "patch": { "threadThinking": { "coding": null } } })
        );
        choose(&mut rt, "agent-threads-simple-thinking", 1);
        assert_eq!(
            saved(&mut rt, "agent.update"),
            json!({ "agentId": "board", "patch": { "threadThinking": { "simple": "off" } } })
        );
    }

    #[test]
    fn an_agents_allowlist_caps_removes_and_resets() {
        let mut rt = app(crate::sample::agent_settings);
        let glm = json!({ "provider": "openrouter", "id": "glm-5" });
        // Changing the cap keeps the entry's note.
        choose(&mut rt, "agent-threads-max-openrouter/glm-5", 0);
        assert_eq!(
            saved(&mut rt, "agent.update")["patch"],
            json!({ "threadAllowedAdd": [{ "model": glm, "goodFor": "cheap bulk edits" }] })
        );
        press(&mut rt, "agent-threads-remove-openrouter/glm-5");
        assert_eq!(saved(&mut rt, "agent.update")["patch"], json!({ "threadAllowedRemove": [glm] }));
        assert!(rt.find("agent-threads-remove-anthropic/claude-opus-5-5").is_none(), "a kind model is always allowed");
        press(&mut rt, "agent-threads-reset");
        assert_eq!(saved(&mut rt, "agent.update")["patch"], json!({ "threadAllowed": null }));
    }

    #[test]
    fn the_defaults_save_through_settings_set_models() {
        let mut rt = app(crate::sample::settings);
        choose(&mut rt, "default-threads-coding-thinking", 0);
        assert_eq!(saved(&mut rt, "settings.setModels"), json!({ "threadThinking": { "coding": "off" } }));
        press(&mut rt, "default-threads-remove-anthropic/claude-haiku-4-5");
        assert_eq!(
            saved(&mut rt, "settings.setModels"),
            json!({ "threadAllowedRemove": [{ "provider": "anthropic", "id": "claude-haiku-4-5" }] })
        );
        assert!(rt.find("default-threads-reset").is_none(), "the built-in list has nothing to reset");
        press(&mut rt, "default-threads-add-trigger");
        press(&mut rt, "default-threads-add-scroll-area/scroll/rows/option0");
        assert!(saved(&mut rt, "settings.setModels")["threadAllowedAdd"][0]["model"]["id"].is_string());
    }
}
