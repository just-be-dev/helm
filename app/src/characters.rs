//! An agent's characters. The creator (a preview with a dropdown per trait, Shuffle colours /
//! Randomize / Save) sits inline in each agent's settings (`settings_section`), with Reroll and "Browse
//! gallery…", which opens `View::Characters`: the creator again, large, plus the gallery (many
//! seeds of the draft's costume, random remixes and every agent's current character) and an agent
//! dropdown. Settings → Appearance opens it too; Back and Esc return to where it was opened from.
//! Picking a gallery cell saves it at once (`agent.avatar.set`); the creator saves on Save. Both
//! save the traits explicitly, so they override the ones helmd derives from the agent's name and
//! purpose.

use rune::{Color, El, Tx, col, el, row, text};
use rune_kit::{Button, ButtonVariant, ControlSize, Kit, Select, SelectAppearance};
use serde_json::{Value, json};

use crate::avatar::{self, Spec, Style, Traits};
use crate::protocol::StatusResult;
use crate::state::{App, View};

/// Seeds in the gallery's first section, remixes in its second.
const SEEDS: u64 = 24;
const REMIXES: u64 = 16;

/// The creator's draft.
#[derive(Clone, Debug, Default)]
pub struct Characters {
    /// The agent the draft is for ("" before the view first opens).
    pub agent: String,
    pub name: String,
    pub seed: u64,
    pub traits: Traits,
    /// The preview runs the working loop instead of the idle bob.
    pub working: bool,
    /// The open dropdown.
    pub open: Option<&'static str>,
    /// The remix batch; Randomize moves it on.
    pub roll: u64,
    /// Where the gallery's Back and Esc go (the agent view when it opened another way).
    pub back: Option<View>,
    /// The gallery's agent dropdown is open.
    pub agent_open: bool,
}

impl Characters {
    /// A draft of `id`'s current character.
    pub fn fill(&mut self, id: &str, status: Option<&StatusResult>) {
        let c = status.and_then(|st| st.agents.iter().find(|c| c.agent_id == id));
        let spec = c.map_or_else(|| Spec::named(id), Spec::of);
        let back = self.back.take();
        *self = Characters { agent: id.into(), name: spec.name, seed: spec.seed, traits: spec.traits, roll: spec.seed, back, ..Default::default() };
    }

    fn spec(&self, seed: u64, traits: Traits, working: bool) -> Spec {
        Spec { name: self.name.clone(), seed, traits, working }
    }
}

/// The dropdowns: key, label, values (the first is the default).
const PICKS: [(&str, &str, &[&str]); 6] = [
    ("hat", "Hat", avatar::ALL_HATS),
    ("hair", "Hair", avatar::HAIRS),
    ("face", "Face", avatar::FACES),
    ("item", "Item", avatar::ALL_ITEMS),
    ("body", "Body", avatar::BODIES),
    ("palette", "Palette", avatar::PALETTES),
];

fn field<'a>(t: &'a mut Traits, key: &str) -> &'a mut String {
    match key {
        "hat" => &mut t.hat,
        "hair" => &mut t.hair,
        "face" => &mut t.face,
        "item" => &mut t.item,
        "body" => &mut t.body,
        _ => &mut t.palette,
    }
}

/// A value as the dropdown shows it.
fn label(key: &str, v: &str) -> String {
    let empty = match key {
        "hair" => "From seed",
        "face" => "Plain",
        "body" => "Regular",
        "palette" => "Classic",
        _ => "",
    };
    match v {
        "" => empty.to_string(),
        "none" if key == "hat" => "No hat".to_string(),
        "none" => "Nothing".to_string(),
        "catears" => "Cat ears".to_string(),
        "dogears" => "Dog ears".to_string(),
        "tophat" => "Top hat".to_string(),
        "hardhat" => "Hard hat".to_string(),
        "hair" => "Short hair".to_string(),
        _ => {
            let mut c = v.chars();
            c.next().map_or_else(String::new, |f| f.to_uppercase().chain(c).collect())
        }
    }
}

/// `traits` as `agent.avatar.set` takes them: the creator's empty values left out.
fn traits_json(t: &Traits) -> Value {
    let mut v = json!({ "hat": t.hat, "item": t.item, "hue": t.hue.round() as i64 });
    for (k, x) in [("hair", &t.hair), ("face", &t.face), ("body", &t.body), ("palette", &t.palette)] {
        if !x.is_empty() {
            v[k] = json!(x);
        }
    }
    v
}

fn traits_proto(t: &Traits) -> crate::protocol::AgentAvatarTraits {
    let o = |v: &String| (!v.is_empty()).then(|| v.clone());
    crate::protocol::AgentAvatarTraits {
        hat: t.hat.clone(),
        item: t.item.clone(),
        hue: t.hue.round() as f64,
        hair: o(&t.hair),
        face: o(&t.face),
        body: o(&t.body),
        palette: o(&t.palette),
    }
}

impl App {
    /// The draft for `id`, filled from its current character when the view opened another way
    /// (a restore after reload).
    fn draft(&mut self, id: &str) -> &mut Characters {
        if self.characters.agent != id {
            self.characters.fill(id, self.status.as_ref());
        }
        &mut self.characters
    }

    /// Open the gallery for `id`; its Back and Esc return to `back`.
    pub fn open_characters(&mut self, id: &str, back: View) {
        self.select(View::Characters(id.into()));
        self.characters.back = Some(back);
    }

    /// The gallery's Back and Esc: to where it was opened from.
    pub fn characters_back(&mut self) {
        match self.characters.back.clone() {
            Some(View::Settings) => self.open_settings(),
            Some(v) => self.select(v),
            None => {
                let id = self.characters.agent.clone();
                self.select(View::Agent(id));
            }
        }
    }

    /// Reroll in the agent's settings: the next seed, saved, and the draft follows it.
    pub fn character_reroll(&mut self, id: &str) {
        self.reroll_avatar(id);
        self.characters.fill(id, self.status.as_ref());
    }

    pub fn character_pick(&mut self, id: &str, key: &'static str, i: usize) {
        let d = self.draft(id);
        d.open = None;
        if let Some((_, _, values)) = PICKS.iter().find(|p| p.0 == key) {
            *field(&mut d.traits, key) = values.get(i).copied().unwrap_or_default().to_string();
        }
    }

    pub fn character_toggle(&mut self, id: &str, key: &'static str) {
        let d = self.draft(id);
        d.open = if d.open == Some(key) { None } else { Some(key) };
    }

    /// Every trait and the seed at random, and a new batch of remixes.
    pub fn character_randomize(&mut self, id: &str) {
        let d = self.draft(id);
        d.roll = d.roll.wrapping_add(1);
        let n = crate::avatar::fnv(&format!("{}:{}", d.name, d.roll));
        d.traits = Traits::random(n);
        d.seed = 1 + n % 997;
    }

    /// The next seed: other skin, hair and outfit colours, the same costume.
    pub fn character_shuffle(&mut self, id: &str) {
        let d = self.draft(id);
        d.seed += 1;
    }

    pub fn character_working(&mut self, id: &str) {
        let d = self.draft(id);
        d.working = !d.working;
    }

    /// Load a character into the draft without saving it.
    pub fn character_load(&mut self, id: &str, seed: u64, traits: Traits) {
        let d = self.draft(id);
        d.seed = seed;
        d.traits = Traits { item: avatar::canonical_item(&traits.item).into(), ..traits };
    }

    pub fn character_save(&mut self, id: &str) {
        let (seed, traits) = {
            let d = self.draft(id);
            (d.seed, d.traits.clone())
        };
        self.set_avatar(id, seed, &traits);
    }

    /// Save `seed` and `traits` as `id`'s avatar (`agent.avatar.set`), shown at once, and load
    /// them into the draft.
    pub fn set_avatar(&mut self, id: &str, seed: u64, traits: &Traits) {
        self.character_load(id, seed, traits.clone());
        if let Some(c) = self.status.as_mut().and_then(|st| st.agents.iter_mut().find(|c| c.agent_id == id)) {
            c.avatar = Some(crate::protocol::AgentAvatar { kind: "procedural".into(), seed: seed as f64, traits: Some(traits_proto(traits)) });
        }
        let avatar = json!({ "kind": "procedural", "seed": seed, "traits": traits_json(traits) });
        self.call("agent.avatar.set", json!({ "agentId": id, "avatar": avatar }), |s, _, reply| {
            if let Err(e) = reply {
                s.set_notice(crate::notice::Notice::error(format!("Could not save the avatar: {}", e.message)));
            }
            s.refresh_status();
        });
    }
}

/// The draft for `id`: the creator's when it is `id`'s, else `id`'s saved character.
fn draft_of(s: &App, id: &str) -> Characters {
    if s.characters.agent == id {
        s.characters.clone()
    } else {
        let mut d = Characters::default();
        d.fill(id, s.status.as_ref());
        d
    }
}

fn saved_of(s: &App, id: &str) -> Option<Spec> {
    s.status.as_ref().and_then(|st| st.agents.iter().find(|c| c.agent_id == id)).map(Spec::of)
}

/// The Character section of an agent's settings: the creator inline (its preview the character,
/// large and moving), Reroll, and "Browse gallery…". It shows in either avatar style, with a hint
/// under Letters.
pub fn settings_section(s: &App, k: &Kit, id: &str, layer: &mut Vec<El>) -> El {
    let d = draft_of(s, id);
    let saved = saved_of(s, id);
    let mut c = col().key("agent-character-section").w_full().gap(10.0).child(text("Character").font(k.ty.small_medium).color(k.c.text_muted));
    if avatar::style() == Style::Letter {
        c = c.child(crate::ui::para(
            text("Avatars show as letters; choose Pixel under Settings → Appearance to see characters.")
                .key("agent-character-letters")
                .font(k.ty.small)
                .color(k.c.text_faint),
        ));
    }
    c.child(creator(k, id, &d, saved.as_ref(), layer, true))
}

pub fn pane(s: &App, k: &Kit, id: &str, layer: &mut Vec<El>) -> El {
    let d = draft_of(s, id);
    let saved = saved_of(s, id);
    let back = match &s.characters.back {
        Some(View::Settings) => "Back to settings",
        Some(View::AgentSettings(_)) => "Back to agent settings",
        _ => "Back to agent",
    };
    let agents: Vec<(String, String)> =
        s.status.as_ref().map(|st| st.agents.iter().map(|c| (c.agent_id.clone(), c.name.clone())).collect()).unwrap_or_default();
    let names: Vec<&str> = agents.iter().map(|a| a.1.as_str()).collect();
    let current = agents.iter().find(|a| a.0 == id).map(|a| a.1.as_str());
    let picker = Select::new("characters-agent", &names)
        .appearance(SelectAppearance::Field)
        .width(180.0)
        .label("Agent")
        .current(current)
        .open(s.characters.agent_open)
        .on_toggle(|s: &mut App| s.characters.agent_open = !s.characters.agent_open)
        .on_close(|s: &mut App| s.characters.agent_open = false)
        .on_choose(move |s: &mut App, v: &str, _: &mut Tx| {
            s.characters.agent_open = false;
            let id = s.status.as_ref().and_then(|st| st.agents.iter().find(|c| c.name == v)).map(|c| c.agent_id.clone());
            if let Some(id) = id {
                s.select(View::Characters(id));
            }
        })
        .build(k, layer);
    let head = row()
        .w_full()
        .gap(10.0)
        .center_y()
        .flex_wrap()
        .child(text("Characters for").font(k.ty.body_medium).color(k.c.text_strong))
        .child(picker)
        .child(el().grow(1.0))
        .child(
            Button::new(back)
                .variant(ButtonVariant::Ghost)
                .control_size(ControlSize::Small)
                .on_press(|s: &mut App| s.characters_back())
                .build(k)
                .key("characters-back"),
        );
    col()
        .key("characters-body")
        .w_full()
        .max_w(1000.0)
        .gap(22.0)
        .px(28.0)
        .py(20.0)
        .child(head)
        .child(creator(k, id, &d, saved.as_ref(), layer, false))
        .child(gallery(s, k, id, &d, saved.as_ref()))
}

/// The creator; `inline` is the agent settings' version: a smaller preview, narrower dropdowns,
/// and Reroll and "Browse gallery…" beside Save.
fn creator(k: &Kit, id: &str, d: &Characters, saved: Option<&Spec>, layer: &mut Vec<El>, inline: bool) -> El {
    let preview = d.spec(d.seed, d.traits.clone(), d.working);
    let unsaved = saved.is_none_or(|v| v.seed != d.seed || v.traits != d.traits);
    let (box_, size, width) = if inline { (120.0, 88.0, 168.0) } else { (176.0, 128.0, 200.0) };
    let stage = row()
        .key("characters-preview")
        .size(box_, box_)
        .center()
        .radius(14.0)
        .fill(k.c.surface_raised)
        .border(1.0, k.c.border_weak)
        .child(avatar::draw(Style::Pixel, &preview, size, k));
    let wid = id.to_string();
    let toggle =
        rune_kit::Switch::new(d.working).label("Working").on_toggle(move |s: &mut App| s.character_working(&wid)).build(k).key("characters-working");
    let left = col().gap(10.0).center().child(stage).child(toggle);

    let mut grid = row().gap(12.0).flex_wrap().w_full();
    for (key, name, values) in PICKS {
        let labels: Vec<String> = values.iter().map(|v| label(key, v)).collect();
        let refs: Vec<&str> = labels.iter().map(String::as_str).collect();
        let mut current = d.traits.clone();
        let cur = values.iter().position(|v| v == field(&mut current, key)).map(|i| refs[i]);
        let (tid, cid, chid) = (id.to_string(), id.to_string(), id.to_string());
        let owned = labels.clone();
        let select = Select::new(format!("characters-{key}"), &refs)
            .appearance(SelectAppearance::Field)
            .width(width)
            .label(name.to_string())
            .current(cur)
            .open(d.open == Some(key))
            .on_toggle(move |s: &mut App| s.character_toggle(&tid, key))
            .on_close(move |s: &mut App| {
                if s.characters.agent == cid && s.characters.open == Some(key) {
                    s.characters.open = None;
                }
            })
            .on_choose(move |s: &mut App, v: &str, _: &mut Tx| {
                if let Some(i) = owned.iter().position(|l| l == v) {
                    s.character_pick(&chid, key, i);
                }
            })
            .build(k, layer);
        grid = grid.child(col().gap(4.0).child(text(name.to_string()).font(k.ty.small).color(k.c.text_faint)).child(select));
    }
    let (a, b, c) = (id.to_string(), id.to_string(), id.to_string());
    let mut buttons = row().gap(8.0).flex_wrap().center_y();
    if inline {
        let r = id.to_string();
        buttons = buttons.child(
            Button::new("Reroll")
                .variant(ButtonVariant::Outline)
                .control_size(ControlSize::Small)
                .on_press(move |s: &mut App| s.character_reroll(&r))
                .build(k)
                .key("agent-avatar-reroll"),
        );
    }
    buttons = buttons
        .child(
            Button::new("Shuffle colours")
                .variant(ButtonVariant::Outline)
                .control_size(ControlSize::Small)
                .on_press(move |s: &mut App| s.character_shuffle(&a))
                .build(k)
                .key("characters-shuffle"),
        )
        .child(
            Button::new("Randomize")
                .variant(ButtonVariant::Outline)
                .control_size(ControlSize::Small)
                .on_press(move |s: &mut App| s.character_randomize(&b))
                .build(k)
                .key("characters-randomize"),
        )
        .child(
            Button::new(if unsaved { "Save" } else { "Saved" })
                .variant(ButtonVariant::Submit)
                .control_size(ControlSize::Small)
                .disabled(!unsaved)
                .on_press(move |s: &mut App| s.character_save(&c))
                .build(k)
                .key("characters-save"),
        )
        .child(text(format!("seed {}", d.seed)).font(k.ty.small).color(k.c.text_faint));
    if inline {
        let g = id.to_string();
        buttons = buttons.child(el().grow(1.0)).child(
            Button::new("Browse gallery…")
                .variant(ButtonVariant::Ghost)
                .control_size(ControlSize::Small)
                .on_press(move |s: &mut App| s.open_characters(&g, View::AgentSettings(g.clone())))
                .build(k)
                .key("agent-avatar-gallery"),
        );
    }
    let right = col().gap(14.0).grow(1.0).shrink().min_w(200.0).child(grid).child(buttons);
    row().w_full().gap(24.0).flex_wrap().child(left).child(right)
}

/// One gallery cell: the character, a caption, and what a press does.
fn cell(k: &Kit, key: String, spec: Spec, caption: String, picked: bool, on_press: impl Fn(&mut App) + 'static) -> El {
    col()
        .key(key)
        .role("button")
        .label(caption.clone())
        .focusable(true)
        .cursor(rune::Cursor::Pointer)
        .w(84.0)
        .gap(4.0)
        .center()
        .py(8.0)
        .radius(10.0)
        .fill(if picked { k.c.surface_raised_hover } else { Color::TRANSPARENT })
        .border(1.0, if picked { k.c.border_strong } else { Color::TRANSPARENT })
        .hover_fill(k.c.surface_raised_hover)
        .on_press(on_press)
        .child(avatar::draw(Style::Pixel, &spec, 48.0, k))
        .child(text(caption).font(k.ty.small).color(k.c.text_faint).truncate().max_w(76.0))
}

fn section(k: &Kit, title: &str, hint: &str, cells: Vec<El>) -> El {
    col()
        .w_full()
        .gap(8.0)
        .child(
            row()
                .w_full()
                .gap(8.0)
                .center_y()
                .child(text(title.to_string()).font(k.ty.small_medium).color(k.c.text_strong))
                .child(text(hint.to_string()).font(k.ty.small).color(k.c.text_faint).truncate().shrink().min_w(0.0)),
        )
        .child(row().w_full().gap(4.0).flex_wrap().children(cells))
}

fn gallery(s: &App, k: &Kit, id: &str, d: &Characters, saved: Option<&Spec>) -> El {
    let is_saved = |seed: u64, t: &Traits| saved.is_some_and(|v| v.seed == seed && &v.traits == t);
    let seeds = (1..=SEEDS)
        .map(|seed| {
            let t = d.traits.clone();
            let picked = is_saved(seed, &t);
            let (aid, tt) = (id.to_string(), t.clone());
            cell(k, format!("characters-seed-{seed}"), d.spec(seed, t, false), format!("seed {seed}"), picked, move |s: &mut App| {
                s.set_avatar(&aid, seed, &tt)
            })
        })
        .collect();
    let remixes = (0..REMIXES)
        .map(|i| {
            let n = crate::avatar::fnv(&format!("{}:{}:{i}", d.name, d.roll));
            let (seed, t) = (1 + n % 997, Traits::random(n));
            let picked = is_saved(seed, &t);
            let caption = label("hat", &t.hat);
            let (aid, tt) = (id.to_string(), t.clone());
            cell(k, format!("characters-remix-{i}"), d.spec(seed, t, false), caption, picked, move |s: &mut App| s.set_avatar(&aid, seed, &tt))
        })
        .collect();
    let everyone = s
        .status
        .as_ref()
        .map(|st| st.agents.as_slice())
        .unwrap_or_default()
        .iter()
        .map(|c| {
            let spec = Spec::of(c);
            let (aid, seed, t) = (id.to_string(), spec.seed, spec.traits.clone());
            cell(k, format!("characters-agent-{}", c.agent_id), spec, c.name.clone(), c.agent_id == id, move |s: &mut App| {
                s.character_load(&aid, seed, t.clone())
            })
        })
        .collect();
    col()
        .w_full()
        .gap(18.0)
        .child(section(k, "Seeds", "this costume in other colours; click to use", seeds))
        .child(section(k, "Remixes", "random costumes; Randomize deals new ones", remixes))
        .child(section(k, "Everyone", "every agent's character; click to load it into the creator", everyone))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn creator_saves_explicit_traits() {
        let mut s = App::default();
        crate::sample::avatars_pixel(&mut s);
        s.select(View::Characters("helm".into()));
        assert_eq!(s.characters.traits.hat, "captain");
        s.character_pick("helm", "hat", avatar::ALL_HATS.iter().position(|h| *h == "catears").unwrap());
        s.character_pick("helm", "face", 1);
        s.calls.borrow_mut().clear();
        s.character_save("helm");
        let calls = s.calls.borrow();
        let (m, params, _) = calls.last().expect("a call");
        assert_eq!(m, "agent.avatar.set");
        assert_eq!(
            params,
            &json!({ "agentId": "helm", "avatar": { "kind": "procedural", "seed": 0,
                "traits": { "hat": "catears", "item": "wheel", "hue": 215, "face": "happy" } } })
        );
        let c = s.status.as_ref().unwrap().agents.iter().find(|c| c.agent_id == "helm").unwrap();
        assert_eq!(Spec::of(c).traits.face, "happy");
    }

    #[test]
    fn back_returns_to_where_it_opened() {
        let mut s = App::default();
        crate::sample::avatars_pixel(&mut s);
        s.open_characters("helm", View::Settings);
        s.select(View::Characters("bark".into()));
        assert_eq!(s.characters.agent, "bark");
        s.characters_back();
        assert_eq!(s.view, View::Settings, "the agent dropdown keeps where to go back to");
        s.open_characters("helm", View::AgentSettings("helm".into()));
        s.character_pick("helm", "face", 1);
        s.characters_back();
        assert_eq!(s.view, View::AgentSettings("helm".into()));
        s.select(View::Characters("helm".into()));
        assert_eq!(s.characters.traits.face, avatar::FACES[1], "the draft carries over");
    }

    #[test]
    fn randomize_changes_the_draft_deterministically() {
        let mut a = App::default();
        crate::sample::avatars_pixel(&mut a);
        a.select(View::Characters("helm".into()));
        let before = a.characters.traits.clone();
        a.character_randomize("helm");
        let after = a.characters.traits.clone();
        assert_ne!(before, after);
        let mut b = App::default();
        crate::sample::avatars_pixel(&mut b);
        b.select(View::Characters("helm".into()));
        b.character_randomize("helm");
        assert_eq!(b.characters.traits, after);
    }
}
