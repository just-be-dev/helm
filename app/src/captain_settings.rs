//! One captain's settings page (opened from its header): the profile it uses, its models
//! and thinking level, and read-only facts. Everything here is what `helm captain set` changes,
//! through `captain.update`; a change applies at once, and the page reloads from helmd's reply
//! and `captain.changed` / `settings.changed` events.

use rune::{El, ScrollSpec, TextEdit, Tx, col, row, text};
use rune_kit::{Button, ButtonVariant, ControlSize, Kit, SegmentedControl, TextInput};
use serde_json::{Value, json};

use crate::profiles::credential_rows;
use crate::protocol::{Captain, ModelRef};
use crate::state::{App, View};

pub const THINKING: [&str; 7] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

#[derive(Default)]
pub struct CaptainSettings {
    pub error: Option<String>,
    pub saved: Option<String>,
    /// "model", "coding", "simple", "trivial": a "provider/id" field each.
    pub fields: std::collections::HashMap<&'static str, TextEdit>,
    /// What each field held when filled from helmd (a field is edited when it differs).
    pub orig: std::collections::HashMap<&'static str, String>,
    /// The name and alias fields, saved together with `captain.rename`.
    pub name: TextEdit,
    pub alias: TextEdit,
    pub orig_name: String,
    pub orig_alias: String,
}

/// The `captain.rename` params for the name and alias fields; `None` when the name is blank or
/// nothing changed. An emptied alias field removes the alias; a leading `@` is dropped.
pub fn rename_params(id: &str, name: &str, alias: &str, orig_name: &str, orig_alias: &str) -> Option<Value> {
    let name = name.split_whitespace().collect::<Vec<_>>().join(" ");
    let alias = alias.trim().trim_start_matches('@');
    if name.is_empty() || (name == orig_name && alias == orig_alias) {
        return None;
    }
    let alias = if alias.is_empty() { Value::Null } else { Value::from(alias) };
    Some(json!({ "captainId": id, "name": name, "alias": alias }))
}

fn crew_model<'a>(c: &'a Captain, kind: &str) -> &'a ModelRef {
    match kind {
        "coding" => &c.crew_models.coding,
        "simple" => &c.crew_models.simple,
        _ => &c.crew_models.trivial,
    }
}

impl CaptainSettings {
    /// Load the fields from the captain. `force` (opening the page) replaces edits too; otherwise a
    /// field the user is typing in is kept.
    pub fn fill(&mut self, c: &Captain, force: bool) {
        for key in ["model", "coding", "simple", "trivial"] {
            let value = if key == "model" { c.model.full() } else { crew_model(c, key).full() };
            let edited = self.fields.get(key).is_some_and(|e| e.text != self.orig.get(key).cloned().unwrap_or_default());
            if force || !edited {
                self.fields.insert(key, TextEdit::new(&value));
            }
            self.orig.insert(key, value);
        }
        let alias = c.alias.clone().unwrap_or_default();
        if force || !self.renaming() {
            self.name = TextEdit::new(&c.name);
            self.alias = TextEdit::new(&alias);
        }
        self.orig_name = c.name.clone();
        self.orig_alias = alias;
    }

    /// Whether the name or alias field differs from what helmd has.
    pub fn renaming(&self) -> bool {
        self.name.text.trim() != self.orig_name || self.alias.text.trim().trim_start_matches('@') != self.orig_alias
    }

    pub fn edited(&self, key: &str) -> bool {
        match (self.fields.get(key), self.orig.get(key)) {
            (Some(e), Some(o)) => e.text.trim() != o && !e.text.trim().is_empty(),
            _ => false,
        }
    }
}

/// "anthropic/claude-sonnet-5-5" to a ModelRef; `None` when it has no provider and id.
pub fn parse_model(value: &str) -> Option<Value> {
    let v = value.trim();
    let slash = v.find('/')?;
    (slash > 0 && slash + 1 < v.len()).then(|| json!({ "provider": &v[..slash], "id": &v[slash + 1..] }))
}

/// The `captain.update` patch for saving one model field.
pub fn model_patch(key: &str, value: &str) -> Option<Value> {
    let model = parse_model(value)?;
    Some(if key == "model" { json!({ "model": model }) } else { json!({ "crewModels": { key: model } }) })
}

impl App {
    fn captain_patch(&mut self, id: &str, patch: Value, saved: &str) {
        let (id, saved) = (id.to_string(), saved.to_string());
        self.captain_settings.error = None;
        self.captain_settings.saved = None;
        self.call_public("captain.update", json!({ "captainId": id, "patch": patch }), move |s, _, reply| match reply {
            Ok(_) => {
                s.captain_settings.saved = Some(saved);
                s.load_captain(&id);
                s.load_profiles();
            }
            Err(e) => s.captain_settings.error = Some(e.message),
        });
    }

    pub fn save_captain_model(&mut self, id: &str, key: &'static str) {
        let value = self.captain_settings.fields.get(key).map(|e| e.text.clone()).unwrap_or_default();
        match model_patch(key, &value) {
            Some(patch) => self.captain_patch(id, patch, "Saved. It applies from the next run."),
            None => self.captain_settings.error = Some("A model is written provider/id, e.g. anthropic/claude-sonnet-5-5.".into()),
        }
    }

    /// Save the name and alias fields (`captain.rename`; helmd checks they are free).
    pub fn rename_captain(&mut self, id: &str) {
        let cs = &self.captain_settings;
        let Some(params) = rename_params(id, &cs.name.text, &cs.alias.text, &cs.orig_name, &cs.orig_alias) else {
            if self.captain_settings.name.text.trim().is_empty() {
                self.captain_settings.error = Some("A captain needs a name.".into());
            }
            return;
        };
        let id = id.to_string();
        self.captain_settings.error = None;
        self.captain_settings.saved = None;
        self.call_public("captain.rename", params, move |s, _, reply| match reply {
            Ok(_) => {
                s.captain_settings.saved = Some("Renamed. Its id, Drive and threads stay; the old name still reaches it.".into());
                // The page shows helmd's copy again (also when helmd tidied the name).
                s.captain_settings.name.text.clear();
                s.captain_settings.orig_name.clear();
                s.load_captain(&id);
                s.refresh_roster();
            }
            Err(e) => s.captain_settings.error = Some(e.message),
        });
    }

    pub fn set_captain_thinking(&mut self, id: &str, level: &str) {
        self.captain_patch(id, json!({ "thinking": level }), "Saved. It applies from the next run.");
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
                    .key(format!("captain-open-{name}")),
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

fn model_field(s: &App, k: &Kit, id: &str, key: &'static str, name: &str) -> El {
    let blank = TextEdit::new("");
    let edit = s.captain_settings.fields.get(key).unwrap_or(&blank);
    let (eid, sid, bid) = (id.to_string(), id.to_string(), id.to_string());
    let input = TextInput::new(edit)
        .label(name.to_string())
        .placeholder("provider/id".to_string())
        .width(None)
        .disabled(!s.connected())
        .on_edit(move |s: &mut App| {
            let _ = &eid;
            s.captain_settings.fields.entry(key).or_default()
        })
        .on_submit(move |s: &mut App, _: &mut Tx| s.save_captain_model(&sid, key))
        .build(k)
        .key(format!("captain-model-{key}"))
        .grow(1.0)
        .shrink();
    let mut r = row().w_full().gap(8.0).items_end().child(input);
    if s.captain_settings.edited(key) {
        r = r.child(
            Button::new("Save")
                .variant(ButtonVariant::Outline)
                .control_size(ControlSize::Small)
                .on_press(move |s: &mut App| s.save_captain_model(&bid, key))
                .build(k)
                .key(format!("captain-model-save-{key}")),
        );
    }
    r
}

/// The thinking levels as small buttons (they wrap in a narrow window); the current one is outlined.
fn thinking_row(k: &Kit, id: &str, current: &str) -> El {
    let mut r = row().key("captain-thinking").w_full().gap(4.0).flex_wrap();
    for level in THINKING {
        let cid = id.to_string();
        r = r.child(
            Button::new(level)
                .variant(if level == current { ButtonVariant::Outline } else { ButtonVariant::Ghost })
                .control_size(ControlSize::Small)
                .on_press(move |s: &mut App| s.set_captain_thinking(&cid, level))
                .build(k)
                .key(format!("captain-thinking-{level}")),
        );
    }
    r
}

/// The name and alias, saved together ("Rename"); the id stays.
fn name_block(s: &App, k: &Kit, id: &str) -> El {
    let cs = &s.captain_settings;
    let field = |edit: &TextEdit, which: &'static str, label: &str, placeholder: &str| {
        let sid = id.to_string();
        TextInput::new(edit)
            .label(label.to_string())
            .placeholder(placeholder.to_string())
            .width(None)
            .disabled(!s.connected())
            .on_edit(move |s: &mut App| if which == "name" { &mut s.captain_settings.name } else { &mut s.captain_settings.alias })
            .on_submit(move |s: &mut App, _: &mut Tx| s.rename_captain(&sid))
            .build(k)
            .key(format!("captain-rename-{which}"))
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
                .on_press(move |s: &mut App| s.rename_captain(&bid))
                .build(k)
                .key("captain-rename-save"),
        );
    }
    col()
        .key("captain-name")
        .w_full()
        .gap(6.0)
        .child(label(k, "Name"))
        .child(row().w_full().child(field(&cs.name, "name", "Name", "Board")))
        .child(label(k, "Alias (for @mentions)"))
        .child(alias_row)
        .child(crate::ui::para(
            text(format!("Renaming keeps the id ({id}), its Drive, threads and branches. Its old name and alias still reach it."))
                .font(k.ty.small)
                .color(k.c.text_faint),
        ))
}

fn profile_block(s: &App, k: &Kit, c: &Captain) -> El {
    let current = c.profile.clone().unwrap_or_else(|| "main".into());
    let mut b = col().key("captain-profile").w_full().gap(6.0).child(label(k, "Profile"));
    b = b.child(crate::ui::para(
        text(format!("{} profile", crate::profiles::captain_profile_name(&s.profiles, c))).font(k.ty.ui).color(k.c.text_base),
    ));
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
        let names: Vec<&str> = all.iter().map(|c| c.name.as_str()).collect();
        let ids: Vec<String> = all.iter().map(|c| c.id.clone()).collect();
        let selected = ids.iter().position(|id| *id == current);
        let captain_id = c.id.clone();
        b = b.child(
            SegmentedControl::new(&names, selected)
                .label("Profile")
                .fit()
                .on_pick(move |s: &mut App, i, _| {
                    if let Some(id) = ids.get(i)
                        && Some(i) != selected
                    {
                        s.set_captain_profile(&captain_id, id);
                    }
                })
                .build(k)
                .key("captain-profile-pick"),
        );
    }
    b
}

pub fn pane(s: &App, k: &Kit, id: &str) -> El {
    let mut body = col().key("captain-settings-body").w_full().max_w(720.0).shrink().gap(20.0).px(28.0).py(20.0);
    let back_id = id.to_string();
    body = body.child(
        row().child(
            Button::new("Back to captain")
                .variant(ButtonVariant::Ghost)
                .control_size(ControlSize::Small)
                .on_press(move |s: &mut App| s.select(View::Captain(back_id.clone())))
                .build(k)
                .key("captain-settings-back"),
        ),
    );
    let Some(d) = s.captains.get(id) else {
        return body.child(text("Loading…").font(k.ty.ui).color(k.c.text_muted));
    };
    let c = &d.captain;
    body = body.child(crate::ui::line(text(format!("{} settings", c.name)).font(k.ty.body_medium).color(k.c.text_strong)));
    if let Some(err) = &s.captain_settings.error {
        body = body.child(crate::ui::para(text(err.clone()).key("captain-settings-error").font(k.ty.small).color(k.c.danger.icon)));
    } else if let Some(saved) = &s.captain_settings.saved {
        body = body.child(crate::ui::para(text(saved.clone()).key("captain-settings-saved").font(k.ty.small).color(k.c.success.icon)));
    }
    if !s.connected() {
        body = body.child(text("Connecting to helmd…").font(k.ty.ui).color(k.c.warning.icon));
    }
    body = body.child(name_block(s, k, id));
    body = body.child(profile_block(s, k, c));

    let current = c.thinking.clone().unwrap_or_else(|| "medium".into());
    body = body.child(
        col()
            .key("captain-model")
            .w_full()
            .gap(6.0)
            .child(label(k, "Captain model"))
            .child(model_field(s, k, id, "model", "Captain model"))
            .child(label(k, "Thinking"))
            .child(thinking_row(k, id, &current)),
    );
    let mut crew = col().key("captain-crew").w_full().gap(6.0).child(label(k, "Crew models"));
    let kinds = [
        ("coding", "Coding", "code changes and design"),
        ("simple", "Simple", "small, well-defined edits and lookups"),
        ("trivial", "Trivial", "mechanical chores: renames, formatting, summaries"),
    ];
    for (key, name, hint) in kinds {
        crew = crew.child(
            col()
                .w_full()
                .gap(2.0)
                .child(crate::ui::line(text(name.to_string()).font(k.ty.small).color(k.c.text_muted)))
                .child(crate::ui::para(text(hint.to_string()).font(k.ty.small).color(k.c.text_faint)))
                .child(model_field(s, k, id, key, name)),
        );
    }
    body = body.child(crew);

    let mut facts = col().key("captain-facts").w_full().gap(4.0).child(label(k, "About"));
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
        .key("captain-settings-scroll")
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

    fn captain() -> Captain {
        serde_json::from_value(json!({
            "id": "board", "name": "Board", "model": { "provider": "anthropic", "id": "opus" },
            "crewModels": { "coding": { "provider": "anthropic", "id": "opus" }, "simple": { "provider": "a", "id": "b/c" } }
        }))
        .unwrap()
    }

    #[test]
    fn model_fields_fill_from_the_captain_and_keep_edits_on_reload() {
        let mut cs = CaptainSettings::default();
        cs.fill(&captain(), true);
        assert_eq!(cs.fields["model"].text, "anthropic/opus");
        assert_eq!(cs.fields["simple"].text, "a/b/c");
        assert_eq!(cs.fields["trivial"].text, "");
        assert!(!cs.edited("model"));
        cs.fields.insert("model", TextEdit::new("anthropic/sonnet"));
        assert!(cs.edited("model"));
        // A live reload does not clobber a field being typed in, but opening the page does.
        cs.fill(&captain(), false);
        assert_eq!(cs.fields["model"].text, "anthropic/sonnet");
        cs.fill(&captain(), true);
        assert_eq!(cs.fields["model"].text, "anthropic/opus");
    }

    #[test]
    fn a_model_field_becomes_the_matching_update_patch() {
        assert_eq!(model_patch("model", " anthropic/opus "), Some(json!({ "model": { "provider": "anthropic", "id": "opus" } })));
        assert_eq!(model_patch("coding", "a/b/c"), Some(json!({ "crewModels": { "coding": { "provider": "a", "id": "b/c" } } })));
        assert_eq!(model_patch("model", "opus"), None);
        assert_eq!(model_patch("model", "/x"), None);
        assert_eq!(model_patch("model", "x/"), None);
    }

    #[test]
    fn the_source_of_a_profile_is_said_in_words() {
        let mut c = captain();
        assert_eq!(crate::profiles::profile_source(&c), "the default");
        c.profile_choice = Some(crate::protocol::ProfileChoice { by: "user".into(), reason: "you said so".into() });
        assert_eq!(crate::profiles::profile_source(&c), "set by you");
        c.profile_choice = Some(crate::protocol::ProfileChoice { by: "classifier".into(), reason: "Work 0.88".into() });
        assert_eq!(crate::profiles::profile_source(&c), "chosen by the classifier (Work 0.88)");
    }

    #[test]
    fn the_name_fields_fill_keep_edits_and_become_rename_params() {
        let mut c = captain();
        c.alias = Some("brd".into());
        let mut cs = CaptainSettings::default();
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
            Some(json!({ "captainId": "board", "name": "Pin board", "alias": "pin" }))
        );
        assert_eq!(rename_params("board", "Board", "", "Board", "brd"), Some(json!({ "captainId": "board", "name": "Board", "alias": null })));
        assert_eq!(rename_params("board", "Board", "brd", "Board", "brd"), None);
        assert_eq!(rename_params("board", "   ", "x", "Board", "brd"), None);
    }

    #[test]
    fn the_page_renders_with_and_without_the_captain_loaded() {
        let mut s = App::default();
        s.view = View::CaptainSettings("board".into());
        let k = rune_theme_opencode::kit(true);
        let _ = pane(&s, k, "board");
        s.captains.insert("board".into(), crate::protocol::CaptainGetResult { captain: captain(), ..Default::default() });
        let _ = pane(&s, k, "board");
    }
}
