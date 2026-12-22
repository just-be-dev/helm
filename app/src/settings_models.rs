//! Settings → Helper models: the models behind the app's side calls. "UI questions" answers Ask
//! mode (`models.question`, with its thinking level) and "Activity summaries" writes the few
//! words in the activity box (`models.activity`, switched off with the checkbox). helmd stores
//! them in config.json (`settings.setModels`) and says whether each model's provider has
//! credentials (`settings.get` → `sideModels`); a model without any is marked, since a call on it
//! falls back to another model (and logs a warning). The dropdowns are the shared model picker.

use rune::{El, Tx, col, row, text};
use rune_kit::{Checkbox, Kit, Select, SelectAppearance};
use serde_json::json;

use crate::model_picker::ModelPicker;
use crate::protocol::{ModelsListResult, SideModelStatus};
use crate::settings::settings_error;
use crate::state::App;
use crate::ui;

const THINKING: [&str; 7] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

/// The side-model dropdowns' own state.
#[derive(Default)]
pub struct HelperModels {
    /// `models.list` for the profile `main` (`None` while loading).
    pub models: Option<ModelsListResult>,
    pub loading: bool,
    /// The dropdown that is open: "question", "thinking" or "activity".
    pub open: Option<&'static str>,
}

/// What the line under a model says, and whether it is a warning.
pub fn status_text(m: &SideModelStatus) -> (String, bool) {
    match m.status.as_str() {
        "off" => ("Off: no summaries are written.".into(), true),
        "ready" => {
            let from = match m.source.as_deref() {
                Some("environment") => "helmd's environment",
                Some("models.json") => "models.json",
                _ => "a login",
            };
            (format!("Credentials found ({from})."), true)
        }
        "no-credentials" => (
            format!(
                "No credentials for {}: calls use another model (the agent's, or Haiku) until you pick one you are logged in to.",
                m.provider.as_deref().unwrap_or("this provider")
            ),
            false,
        ),
        "invalid" => ("Not \"provider/id\".".into(), false),
        _ => ("Credentials not checked.".into(), true),
    }
}

impl App {
    /// `models.list` for `main` (no agent id), for the pickers.
    pub fn load_helper_models(&mut self) {
        if self.settings.helper.loading || self.client.is_none() {
            return;
        }
        self.settings.helper.loading = true;
        self.call_public("models.list", json!({}), |s, _, reply| {
            s.settings.helper.loading = false;
            s.settings.helper.models = Some(match reply.map(serde_json::from_value::<ModelsListResult>) {
                Ok(Ok(list)) => list,
                Ok(Err(e)) => ModelsListResult { error: Some(e.to_string()), ..Default::default() },
                Err(e) => ModelsListResult { error: Some(e.message), ..Default::default() },
            });
        });
    }

    pub fn toggle_helper_select(&mut self, key: &'static str) {
        let h = &mut self.settings.helper;
        h.open = if h.open == Some(key) { None } else { Some(key) };
    }

    /// Save one or more of `question`, `questionThinking`, `activity` (`settings.setModels`).
    pub fn save_helper_models(&mut self, params: serde_json::Value) {
        self.settings.helper.open = None;
        if !self.connected() {
            return;
        }
        self.call_public("settings.setModels", params, |s, _, reply| match reply {
            Ok(v) => {
                s.settings.error = None;
                s.settings.saved = Some("Saved. It applies from the next call.".into());
                s.apply_settings_public(v)
            }
            Err(e) => s.settings.error = Some(settings_error(&e)),
        });
    }
}

fn entry<'a>(s: &'a App, setting: &str) -> Option<&'a SideModelStatus> {
    s.settings.result.as_ref()?.side_models.iter().find(|m| m.setting == setting)
}

fn caption(k: &Kit, key: String, m: Option<&SideModelStatus>) -> El {
    let Some(m) = m else { return col() };
    let (line, ok) = status_text(m);
    ui::para(text(line).key(key).font(k.ty.small).color(if ok { k.c.text_faint } else { k.c.warning.icon }))
}

fn picker(s: &App, k: &Kit, layer: &mut Vec<El>, key: &'static str, label: &str, current: &str, disabled: bool) -> El {
    ModelPicker {
        key: format!("helper-model-{key}"),
        label: label.to_string(),
        current,
        list: s.settings.helper.models.as_ref(),
        open: s.settings.helper.open == Some(key),
        disabled: disabled || !s.connected(),
        placeholder: "Choose a model",
    }
    .build(
        k,
        layer,
        move |s: &mut App, _: &mut Tx| s.toggle_helper_select(key),
        move |s: &mut App| {
            if s.settings.helper.open == Some(key) {
                s.settings.helper.open = None;
            }
        },
        move |s: &mut App, v: &str, _: &mut Tx| s.save_helper_models(json!({ key: v })),
    )
}

fn thinking_select(s: &App, k: &Kit, layer: &mut Vec<El>, current: &str) -> El {
    let at = THINKING.iter().position(|l| *l == current);
    let labels: Vec<&str> = THINKING.to_vec();
    Select::new("helper-thinking-pick", &labels)
        .appearance(SelectAppearance::Field)
        .width(180.0)
        .label("Thinking")
        .current(at.map(|i| THINKING[i]))
        .open(s.settings.helper.open == Some("thinking"))
        .disabled(!s.connected())
        .on_toggle(|s: &mut App| s.toggle_helper_select("thinking"))
        .on_close(|s: &mut App| {
            if s.settings.helper.open == Some("thinking") {
                s.settings.helper.open = None;
            }
        })
        .on_choose(|s: &mut App, v: &str, _: &mut Tx| s.save_helper_models(json!({ "questionThinking": v })))
        .build(k, layer)
}

pub fn helper_models_view(s: &App, k: &Kit, layer: &mut Vec<El>) -> El {
    let question = entry(s, "question");
    let activity = entry(s, "activity");
    let default_of = |m: Option<&SideModelStatus>| m.map(|m| m.default_model.clone()).unwrap_or_default();
    let q_model = question.map(|m| m.model.as_str()).unwrap_or_default();
    let q_think = question.and_then(|m| m.thinking.as_deref()).unwrap_or("low");
    let a_on = activity.is_some_and(|m| m.status != "off");
    let a_model = activity.map(|m| m.model.as_str()).unwrap_or_default();
    let a_default = default_of(activity);

    let toggle = Checkbox::new(a_on)
        .label("Activity summaries")
        .description("A few words on what each running thread is doing, written by a cheap model.")
        .disabled(!s.connected() || activity.is_none())
        .on_toggle(move |s: &mut App| {
            let next = if a_on { String::new() } else { a_default.clone() };
            s.save_helper_models(json!({ "activity": next }));
        })
        .build(k)
        .key("helper-activity-toggle");

    let mut c = col()
        .key("settings-helper-models-section")
        .w_full()
        .gap(12.0)
        .child(ui::line(text("Helper models").font(k.ty.body_medium).color(k.c.text_strong)))
        .child(ui::para(
            text("Small side calls Helm makes in the background. They run on the main profile's logins; a model without credentials is marked, and the call falls back to another model rather than fail.")
                .font(k.ty.ui)
                .color(k.c.text_muted),
        ))
        .child(ui::line(text("UI questions").font(k.ty.small_medium).color(k.c.text_faint)))
        .child(picker(s, k, layer, "question", "Model for the app's Ask mode", q_model, false))
        .child(caption(k, "helper-question-status".into(), question))
        .child(row().child(thinking_select(s, k, layer, q_think)))
        .child(toggle);
    if a_on {
        c = c.child(picker(s, k, layer, "activity", "Model for activity summaries", a_model, false)).child(caption(
            k,
            "helper-activity-status".into(),
            activity,
        ));
    } else {
        c = c.child(caption(k, "helper-activity-status".into(), activity));
    }
    c
}

#[cfg(test)]
mod tests {
    use super::*;

    fn m(status: &str, source: Option<&str>) -> SideModelStatus {
        SideModelStatus {
            setting: "question".into(),
            model: "pi-sub-anthropic/claude-sonnet-5-5".into(),
            provider: Some("pi-sub-anthropic".into()),
            status: status.into(),
            source: source.map(str::to_string),
            ..Default::default()
        }
    }

    #[test]
    fn a_model_without_credentials_is_marked_and_says_what_happens() {
        let (line, ok) = status_text(&m("no-credentials", None));
        assert!(!ok && line.contains("pi-sub-anthropic") && line.contains("another model"), "{line}");
        assert_eq!(status_text(&m("ready", Some("login"))), ("Credentials found (a login).".to_string(), true));
        assert!(status_text(&m("off", None)).0.starts_with("Off"));
    }

    use rune::{Env, Runtime};
    use serde_json::Value;

    fn app() -> Runtime<App> {
        let mut s = App::default();
        crate::sample::settings(&mut s);
        let mut rt = Runtime::new(s, crate::view::view, (1180.0, 2200.0), Env::new(true, 1.0));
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

    /// The newest `settings.setModels` call made without a client: its params.
    fn saved(rt: &mut Runtime<App>) -> Value {
        let calls: Vec<_> = rt.state.calls.borrow_mut().drain(..).collect();
        calls.into_iter().rfind(|(m, ..)| m == "settings.setModels").expect("settings.setModels").1
    }

    #[test]
    fn the_section_shows_both_models_and_marks_the_one_without_credentials() {
        let rt = app();
        assert!(rt.find("settings-helper-models-section").is_some());
        assert!(rt.find("helper-model-question-picker").is_some());
        assert!(rt.find("helper-model-activity-picker").is_some());
        assert!(rt.find("helper-question-status").is_some(), "the warning under the question model");
        assert!(rt.find("helper-activity-toggle").is_some());
    }

    #[test]
    fn thinking_and_the_activity_switch_save_through_settings_set_models() {
        let mut rt = app();
        press(&mut rt, "helper-thinking-pick-trigger");
        assert_eq!(rt.state.settings.helper.open, Some("thinking"));
        press(&mut rt, "helper-thinking-pick-scroll-area/scroll/rows/option0");
        assert_eq!(saved(&mut rt), json!({ "questionThinking": "off" }));
        assert_eq!(rt.state.settings.helper.open, None);
        // Activity is on in the sample: the checkbox switches it off ("" is off).
        press(&mut rt, "helper-activity-toggle");
        assert_eq!(saved(&mut rt), json!({ "activity": "" }));
    }
}
