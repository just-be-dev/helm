//! The model dropdown: every "provider/id" setting in the app picks from the models helmd lists
//! (`models.list`: Pi's registry, filtered by the profile's logged-in providers) instead of
//! taking typed text.
//!
//! Built on Rune's `Select` (an in-window listbox, so headless snaps and tests see it open):
//! options grouped by provider, a check on the current one, Escape or a press outside closes it,
//! Up/Down/Space/Return on the focused field open it and the arrows walk the list. A current value
//! that is not in the list stays shown, first, under "Unavailable".

use rune::{El, Tx, col, text};
use rune_kit::{Kit, Select, SelectAppearance};

use crate::protocol::{AvailableModel, ModelsListResult};

/// The group a current value not in the list is shown under.
pub const UNAVAILABLE: &str = "Unavailable";

/// The open listbox's width in points.
const LIST_WIDTH: f32 = 440.0;

/// One option: its provider group, what the list shows, the "provider/id" it sets, and a hint.
#[derive(Clone, Debug, PartialEq)]
pub struct ModelOption {
    pub group: String,
    /// The model's id within its provider (the group says the provider). Unique in the list: a
    /// name two providers serve gets its provider after it.
    pub label: String,
    pub id: String,
    pub detail: Option<String>,
}

/// "1M ctx", "200K ctx", "32K ctx".
fn context_hint(tokens: f64) -> String {
    if tokens >= 1_000_000.0 {
        format!("{}M ctx", (tokens / 1_000_000.0 * 10.0).round() / 10.0)
    } else {
        format!("{}K ctx", (tokens / 1000.0).round())
    }
}

fn hint(m: &AvailableModel) -> Option<String> {
    let mut parts = Vec::new();
    if let Some(c) = m.context_window.filter(|c| *c > 0.0) {
        parts.push(context_hint(c));
    }
    if m.thinking_cap.as_deref() == Some("off") {
        parts.push("no thinking".into());
    }
    (!parts.is_empty()).then(|| parts.join(" · "))
}

/// The options for `current`: an unavailable current value first (shown whole), then the listed
/// models in helmd's order (by provider).
pub fn options(models: &[AvailableModel], current: &str) -> Vec<ModelOption> {
    let mut out = Vec::new();
    if !current.is_empty() && !models.iter().any(|m| m.id == current) {
        out.push(ModelOption { group: UNAVAILABLE.into(), label: current.to_string(), id: current.to_string(), detail: Some("unavailable".into()) });
    }
    for m in models {
        // Two providers often serve a model of the same name (`anthropic/…`, `pi-sub-anthropic/…`).
        let shared = models.iter().filter(|o| o.name == m.name).count() > 1;
        let label = if shared { format!("{} · {}", m.name, m.provider) } else { m.name.clone() };
        out.push(ModelOption { group: m.provider.clone(), label, id: m.id.clone(), detail: hint(m) });
    }
    out
}

/// Whether `current` is set but not among `models` (only known once the list has loaded).
pub fn unavailable(list: Option<&ModelsListResult>, current: &str) -> bool {
    list.is_some_and(|l| l.error.is_none() && !current.is_empty() && !l.models.iter().any(|m| m.id == current))
}

/// The thinking levels a model takes: all of `levels` up to its cap (unknown cap: all), plus
/// `current` when it lies above, so the saved setting stays visible.
pub fn thinking_levels<'a>(levels: &[&'a str], cap: Option<&str>, current: &str) -> Vec<&'a str> {
    let Some(end) = cap.and_then(|c| levels.iter().position(|l| *l == c)) else {
        return levels.to_vec();
    };
    levels.iter().enumerate().filter(|(i, l)| *i <= end || **l == current).map(|(_, l)| *l).collect()
}

/// A model dropdown. `on_toggle` opens or closes it, `on_close` closes it (Escape, a press
/// outside), `on_choose` gets the picked "provider/id".
pub struct ModelPicker<'a> {
    pub key: String,
    pub label: String,
    pub current: &'a str,
    pub list: Option<&'a ModelsListResult>,
    pub open: bool,
    pub disabled: bool,
    /// What an empty field says once the list has loaded.
    pub placeholder: &'static str,
}

impl ModelPicker<'_> {
    pub fn build<S: 'static>(
        self,
        k: &Kit,
        layer: &mut Vec<El>,
        on_toggle: impl Fn(&mut S, &mut Tx) + Clone + 'static,
        on_close: impl Fn(&mut S) + 'static,
        on_choose: impl Fn(&mut S, &str, &mut Tx) + Clone + 'static,
    ) -> El {
        let models = self.list.map(|l| l.models.as_slice()).unwrap_or_default();
        let opts = options(models, self.current);
        let pairs: Vec<(&str, &str)> = opts.iter().map(|o| (o.group.as_str(), o.label.as_str())).collect();
        let details: Vec<Option<String>> = opts.iter().map(|o| o.detail.clone()).collect();
        let shown = opts.iter().find(|o| o.id == self.current);
        let current = shown.map(|o| o.label.as_str());
        // The Select hands back the label: turn it into the "provider/id" it stands for.
        let ids: Vec<(String, String)> = opts.iter().map(|o| (o.label.clone(), o.id.clone())).collect();
        let choose = move |s: &mut S, label: &str, tx: &mut Tx| {
            if let Some((_, id)) = ids.iter().find(|(l, _)| l == label) {
                on_choose(s, id, tx);
            }
        };
        let opener = on_toggle.clone();
        let open = self.open;
        let field = Select::grouped(self.key.clone(), &pairs)
            .details(&details)
            .appearance(SelectAppearance::Field)
            .width(360.0)
            .label(self.label.clone())
            .placeholder(if self.list.is_none() { "Loading models…" } else { self.placeholder })
            .current(current.or((!self.current.is_empty()).then_some(self.current)))
            .invalid(unavailable(self.list, self.current))
            .open(open)
            .disabled(self.disabled)
            .on_toggle_tx(on_toggle)
            .on_close(on_close)
            .on_choose(choose)
            .build(k, layer)
            // As wide as the page allows (the kit's field is a fixed 360), narrower in a narrow window.
            .w_full()
            .shrink()
            // Up and Down on the closed field open it, as a native pop-up button does.
            .on_key(move |s: &mut S, ev: &rune::KeyEvent, tx: &mut Tx| {
                if open || ev.mods != rune::Mods::default() || !matches!(ev.key, rune::Key::Up | rune::Key::Down) {
                    return false;
                }
                opener(s, tx);
                true
            });
        // The kit sizes its listbox for short labels (160 to 368 points); model ids and their
        // hints need more. The listbox is the last thing the Select pushed.
        if open && let Some(list) = layer.pop() {
            layer.push(list.min_w(LIST_WIDTH).max_w(LIST_WIDTH));
        }
        let mut c = col().key(format!("{}-picker", self.key)).w_full().gap(4.0).child(field);
        // The whole "provider/id" and the hint, which the list shows only by group.
        if let Some(o) = shown.filter(|o| o.group != UNAVAILABLE) {
            let mut caption = o.id.clone();
            if let Some(d) = &o.detail {
                caption = format!("{caption} · {d}");
            }
            c = c.child(crate::ui::line(text(caption).key(format!("{}-caption", self.key)).font(k.ty.small).color(k.c.text_faint)));
        }
        if unavailable(self.list, self.current) {
            c = c.child(crate::ui::para(
                text(format!("{} is unavailable: this profile has no login for it. Pick another.", self.current))
                    .key(format!("{}-unavailable", self.key))
                    .font(k.ty.small)
                    .color(k.c.warning.icon),
            ));
        }
        if let Some(err) = self.list.and_then(|l| l.error.as_deref()) {
            c = c.child(crate::ui::para(text(format!("Could not list models: {err}")).font(k.ty.small).color(k.c.danger.icon)));
        }
        c
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn model(id: &str, ctx: Option<f64>, cap: Option<&str>) -> AvailableModel {
        let (provider, name) = id.split_once('/').unwrap();
        AvailableModel { id: id.into(), provider: provider.into(), name: name.into(), thinking_cap: cap.map(Into::into), context_window: ctx }
    }

    #[test]
    fn options_are_grouped_by_provider_with_hints() {
        let models = [model("anthropic/haiku", Some(200_000.0), None), model("cf/@cf/clef", Some(32_768.0), Some("off"))];
        let o = options(&models, "anthropic/haiku");
        assert_eq!(o.len(), 2);
        assert_eq!((o[0].group.as_str(), o[0].label.as_str(), o[0].detail.as_deref()), ("anthropic", "haiku", Some("200K ctx")));
        assert_eq!(o[1].detail.as_deref(), Some("33K ctx · no thinking"));
        assert_eq!(context_hint(1_000_000.0), "1M ctx");
        // A name two providers serve says its provider.
        let both = [model("anthropic/opus", None, None), model("pi-sub/opus", None, None)];
        let labels: Vec<String> = options(&both, "").into_iter().map(|o| o.label).collect();
        assert_eq!(labels, ["opus · anthropic", "opus · pi-sub"]);
    }

    #[test]
    fn an_unavailable_current_value_is_listed_first_and_marked() {
        let models = [model("anthropic/haiku", None, None)];
        let o = options(&models, "openai/gpt-9");
        assert_eq!(
            o[0],
            ModelOption { group: UNAVAILABLE.into(), label: "openai/gpt-9".into(), id: "openai/gpt-9".into(), detail: Some("unavailable".into()) }
        );
        let list = ModelsListResult { models: models.to_vec(), ..Default::default() };
        assert!(unavailable(Some(&list), "openai/gpt-9"));
        assert!(!unavailable(Some(&list), "anthropic/haiku"));
        assert!(!unavailable(None, "openai/gpt-9"), "not known before the list loads");
        assert!(!unavailable(Some(&list), ""));
    }

    #[test]
    fn thinking_levels_stop_at_the_models_cap() {
        let all = ["off", "low", "high", "max"];
        assert_eq!(thinking_levels(&all, None, "low"), all.to_vec());
        assert_eq!(thinking_levels(&all, Some("off"), "off"), vec!["off"]);
        assert_eq!(thinking_levels(&all, Some("low"), "max"), vec!["off", "low", "max"]);
    }
}
