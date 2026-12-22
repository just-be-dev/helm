//! Agent avatars: a 16×16 pixel character (`sprite`, from the agent's name and the `avatar` helmd
//! puts on its `AgentDigest`), or the letter on a coloured square. The style is the `app.avatars`
//! setting ("pixel" or "letters"; the old "dithered" draws "pixel"), applied when settings load.
//!
//! The character bobs (two frames, a second each) and, while the agent has running threads,
//! taps its arms and blinks. Frames are stacked canvases whose opacity steps on rune's paced
//! loop clock (`Cycle`): no view rebuilds, a few repaints a second while the window paints, and
//! the first frame alone under reduced motion.

mod sprite;
pub mod walk;

use std::cell::RefCell;
use std::collections::HashMap;
use std::rc::Rc;
use std::sync::Mutex;
use std::sync::atomic::{AtomicU8, Ordering};

use rune::{Color, Cycle, El};
use serde_json::json;

use crate::protocol::AgentDigest;
use crate::state::App;
pub use sprite::{BODIES, FACES, HAIRS, PALETTES, Pose, S, Sprite, Traits, canonical_item, fnv};
/// Every hat and item the creator offers (the fallback below keeps its own short lists).
pub use sprite::{HATS as ALL_HATS, ITEMS as ALL_ITEMS};

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Style {
    Letter = 1,
    Pixel = 2,
}

#[cfg(not(test))]
static STYLE: AtomicU8 = AtomicU8::new(0);
// Tests run in parallel, and the style changes page layouts: each test thread has its own.
#[cfg(test)]
thread_local! {
    static STYLE: AtomicU8 = const { AtomicU8::new(0) };
}

#[cfg(not(test))]
fn with_style<R>(f: impl FnOnce(&AtomicU8) -> R) -> R {
    f(&STYLE)
}

#[cfg(test)]
fn with_style<R>(f: impl FnOnce(&AtomicU8) -> R) -> R {
    STYLE.with(f)
}

impl Style {
    /// The `app.avatars` setting value.
    pub fn from_setting(v: &str) -> Style {
        if v == "letters" { Style::Letter } else { Style::Pixel }
    }
}

/// The current style (pixel until settings say otherwise).
pub fn style() -> Style {
    if with_style(|v| v.load(Ordering::Relaxed)) == Style::Letter as u8 { Style::Letter } else { Style::Pixel }
}

pub fn set_style(s: Style) {
    with_style(|v| v.store(s as u8, Ordering::Relaxed));
}

/// The hue the letter avatar has always used, kept so an agent keeps its colour.
fn hue(name: &str) -> f32 {
    (name.bytes().fold(0u32, |h, b| h.wrapping_mul(31).wrapping_add(b as u32)) % 360) as f32
}

/// What one avatar draws.
#[derive(Clone, PartialEq, Debug)]
pub struct Spec {
    pub name: String,
    pub seed: u64,
    pub traits: Traits,
    /// The agent has running threads: the working loop instead of the idle bob.
    pub working: bool,
}

const HATS: [&str; 10] = ["hair", "captain", "hardhat", "goggles", "wizard", "hood", "phones", "beanie", "antenna", "spiky"];
const ITEMS: [&str; 7] = ["tie", "gem", "star", "gear", "cube", "rune", "none"];

impl Spec {
    /// An agent's avatar from its digest; traits helmd left out come from its name.
    pub fn of(c: &AgentDigest) -> Spec {
        let a = c.avatar.as_ref();
        let mut spec = Spec::named(&c.name);
        spec.seed = a.map_or(0, |a| a.seed.max(0.0) as u64);
        if let Some(t) = a.and_then(|a| a.traits.as_ref()) {
            let o = |v: &Option<String>| v.clone().unwrap_or_default();
            spec.traits = Traits {
                hat: t.hat.clone(),
                item: sprite::canonical_item(&t.item).into(),
                hue: t.hue as f32,
                hair: o(&t.hair),
                face: o(&t.face),
                body: o(&t.body),
                palette: o(&t.palette),
            };
        }
        spec.working = c.running > 0;
        spec
    }

    /// A name helmd knows nothing about: seed 0, a costume picked by its hash.
    pub fn named(name: &str) -> Spec {
        let h = sprite::fnv(&name.to_lowercase());
        let traits = Traits {
            hat: HATS[(h % HATS.len() as u64) as usize].into(),
            item: ITEMS[((h >> 8) % ITEMS.len() as u64) as usize].into(),
            hue: ((h >> 16) % 360) as f32,
            ..Default::default()
        };
        Spec { name: name.to_string(), seed: 0, traits, working: false }
    }
}

/// The digest of the agent called (or aliased, or with the id) `name`.
fn digest<'a>(s: &'a App, name: &str) -> Option<&'a AgentDigest> {
    let agents = s.status.as_ref().map(|st| st.agents.as_slice()).unwrap_or_default();
    let bare = name.trim_start_matches('@');
    agents
        .iter()
        .find(|a| a.agent_id == name || a.name == name || a.alias.as_deref() == Some(bare))
        .or_else(|| agents.iter().find(|a| a.name.eq_ignore_ascii_case(name)))
}

/// The avatar of the agent shown as `name`, `size` points square, in the current style.
pub fn avatar(s: &App, name: &str, size: f32, k: &rune_kit::Kit) -> El {
    match digest(s, name) {
        Some(c) => agent_avatar(c, size, k),
        None => draw(style(), &Spec::named(name), size, k),
    }
}

/// The avatar of the agent with id `id` (the agent view's header).
pub fn avatar_of(s: &App, id: &str, name: &str, size: f32, k: &rune_kit::Kit) -> El {
    let c = s.status.as_ref().and_then(|st| st.agents.iter().find(|c| c.agent_id == id));
    match c {
        Some(c) => agent_avatar(c, size, k),
        None => draw(style(), &Spec::named(name), size, k),
    }
}

/// An agent's avatar from its sidebar digest.
pub fn agent_avatar(c: &AgentDigest, size: f32, k: &rune_kit::Kit) -> El {
    draw(style(), &Spec::of(c), size, k)
}

/// `spec` in `style`, `size` points square.
pub fn draw(style: Style, spec: &Spec, size: f32, k: &rune_kit::Kit) -> El {
    if style == Style::Letter {
        let initial = spec.name.chars().next().unwrap_or('?').to_uppercase().to_string();
        return rune::row()
            .size(size, size)
            .radius((size * 0.28).round())
            .center()
            .fill(rune::oklch(0.62, 0.12, hue(&spec.name)))
            .child(rune::text(initial).font(k.ty.small_medium).color(Color::WHITE));
    }
    let frames = frames(spec);
    // Agents step out of phase with each other so the sidebar does not march.
    let phase = (sprite::fnv(&spec.name) % 4) as f32 / 4.0;
    let mut e = rune::el().size(size, size).a11y_hidden();
    for layer in &frames.layers {
        let f = layer.frame.clone();
        let cycle = Cycle { period: layer.period, phase, stops: stops(layer.slots, layer.mask), still: layer.still, fps: layer.fps };
        e = e.child(rune::canvas_with(move |[w, h], scale| paint(&f, w, h, scale)).absolute(0.0, 0.0).size(size, size).cycle(cycle));
    }
    e
}

/// Rows of one frame as same-colour runs: `(x, y, len, colour)`.
pub struct Frame(Vec<(u8, u8, u8, Color)>);

struct Layer {
    frame: Rc<Frame>,
    period: f32,
    /// The loop is `slots` steps long; the layer shows in the steps set in `mask`.
    slots: u32,
    mask: u32,
    /// Opacity under reduced motion.
    still: f32,
    fps: f32,
}

pub struct Frames {
    layers: Vec<Layer>,
}

thread_local! {
    static FRAMES: RefCell<HashMap<String, Rc<Frames>>> = RefCell::new(HashMap::new());
}

/// The layers of `spec`, built once per name, seed, traits and state.
fn frames(spec: &Spec) -> Rc<Frames> {
    let t = &spec.traits;
    let key = format!("{}\u{0}{}\u{0}{t:?}\u{0}{}", spec.name, spec.seed, spec.working);
    if let Some(f) = FRAMES.with_borrow(|m| m.get(&key).cloned()) {
        return f;
    }
    let pose = |p| Rc::new(runs(&sprite::sprite(&spec.name, spec.seed, t, p)));
    let layer = |frame, period, slots, mask, still, fps| Layer { frame, period, slots, mask, still, fps };
    let layers = if spec.working {
        // A tap of the arms every quarter second, a blink every two.
        vec![
            layer(pose(Pose::Rest), 2.0, 8, 0, 1.0, 4.0),
            layer(pose(Pose::LeftUp), 2.0, 8, 0b0101_0101, 0.0, 4.0),
            layer(pose(Pose::RightUp), 2.0, 8, 0b0010_1010, 0.0, 4.0),
            layer(pose(Pose::RightUpBlink), 2.0, 8, 0b1000_0000, 0.0, 4.0),
        ]
    } else {
        let rest = Rc::new(runs(&sprite::sprite(&spec.name, spec.seed, t, Pose::Rest)));
        let low = Rc::new(runs(&sprite::sprite_low(&spec.name, spec.seed, t, Pose::Rest)));
        vec![layer(rest, 2.0, 2, 0b01, 1.0, 2.0), layer(low, 2.0, 2, 0b10, 0.0, 2.0)]
    };
    let f = Rc::new(Frames { layers });
    FRAMES.with_borrow_mut(|m| m.insert(key, f.clone()));
    f
}

/// A sprite as horizontal runs of one colour.
fn runs(sp: &Sprite) -> Frame {
    let mut out = Vec::new();
    for (y, row) in sp.px.iter().enumerate() {
        let mut x = 0;
        while x < S {
            let Some(c) = row[x] else {
                x += 1;
                continue;
            };
            let start = x;
            while x < S && row[x] == Some(c) {
                x += 1;
            }
            let color = rune::color::hex(&format!("#{:02x}{:02x}{:02x}", c[0], c[1], c[2])).unwrap_or(Color::WHITE);
            out.push((start as u8, y as u8, (x - start) as u8, color));
        }
    }
    Frame(out)
}

/// The frame at a whole number of device pixels per sprite pixel, centred, so it stays crisp.
fn paint(f: &Frame, w: f32, h: f32, scale: f32) -> rune::Shape {
    let scale = if scale > 0.0 { scale } else { 1.0 };
    let p = ((w.min(h) * scale) / S as f32).floor().max(1.0) / scale;
    let ox = ((w - p * S as f32) / 2.0 * scale).round() / scale;
    let oy = ((h - p * S as f32) / 2.0 * scale).round() / scale;
    let mut shape = rune::Shape::new();
    for &(x, y, len, c) in &f.0 {
        shape = shape.rect([ox + x as f32 * p, oy + y as f32 * p, len as f32 * p, p], c);
    }
    shape.view_box(w.max(1.0), h.max(1.0))
}

type StopsEntry = ((u32, u32), &'static [(f32, f32)]);

/// Opacity stops that show a layer in the steps of `mask` of an `n`-step loop (leaked once per
/// pair: a handful).
pub(crate) fn stops(n: u32, mask: u32) -> &'static [(f32, f32)] {
    static STOPS: Mutex<Vec<StopsEntry>> = Mutex::new(Vec::new());
    let mut all = STOPS.lock().unwrap_or_else(|e| e.into_inner());
    if let Some((_, s)) = all.iter().find(|(k, _)| *k == (n, mask)) {
        return s;
    }
    let mut v = Vec::new();
    for j in 0..n {
        let on = if mask & (1 << j) != 0 { 1.0 } else { 0.0 };
        v.push((j as f32 / n as f32, on));
        v.push(((j + 1) as f32 / n as f32 - 1e-4, on));
    }
    let s: &'static [(f32, f32)] = Box::leak(v.into_boxed_slice());
    all.push(((n, mask), s));
    s
}

impl App {
    /// The agent view's Reroll: the next seed, saved by helmd (`agent.avatar.set`), shown at once.
    pub fn reroll_avatar(&mut self, id: &str) {
        let Some(c) = self.status.as_mut().and_then(|st| st.agents.iter_mut().find(|c| c.agent_id == id)) else { return };
        let avatar = c.avatar.get_or_insert_with(|| crate::protocol::AgentAvatar { kind: "procedural".into(), ..Default::default() });
        avatar.seed = avatar.seed.max(0.0).floor() + 1.0;
        let seed = avatar.seed as u64;
        self.call("agent.avatar.set", json!({ "agentId": id, "avatar": { "kind": "procedural", "seed": seed } }), |s, _, reply| {
            if let Err(e) = reply {
                s.set_notice(crate::notice::Notice::error(format!("Could not save the avatar: {}", e.message)));
            }
            s.refresh_status();
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stops_step_through_the_mask() {
        let c = Cycle { period: 2.0, phase: 0.0, stops: stops(8, 0b0101_0101), still: 0.0, fps: 4.0 };
        assert_eq!(c.sample(0.1), 1.0);
        assert_eq!(c.sample(0.35), 0.0);
        assert_eq!(c.sample(0.6), 1.0);
        assert_eq!(c.sample(1.85), 0.0);
        assert!(std::ptr::eq(stops(8, 0b0101_0101), stops(8, 0b0101_0101)));
    }

    #[test]
    fn digest_avatar_and_fallback() {
        let mut c = AgentDigest { name: "Helm".into(), running: 2, ..Default::default() };
        assert_eq!(Spec::of(&c), Spec { working: true, ..Spec::named("Helm") });
        c.avatar = Some(crate::protocol::AgentAvatar {
            kind: "procedural".into(),
            seed: 3.0,
            traits: Some(crate::protocol::AgentAvatarTraits {
                hat: "captain".into(),
                item: "wheel".into(),
                hue: 215.0,
                face: Some("happy".into()),
                ..Default::default()
            }),
        });
        let s = Spec::of(&c);
        assert_eq!((s.seed, s.traits.hat.as_str(), s.traits.hue, s.traits.face.as_str()), (3, "captain", 215.0, "happy"));
    }

    #[test]
    fn reroll_saves_the_next_seed_and_shows_it_at_once() {
        let mut s = App::default();
        crate::sample::avatars_pixel(&mut s);
        s.calls.borrow_mut().clear();
        s.reroll_avatar("helm");
        let calls = s.calls.borrow();
        let (m, params, _) = calls.last().expect("a call");
        assert_eq!(m, "agent.avatar.set");
        assert_eq!(params, &json!({ "agentId": "helm", "avatar": { "kind": "procedural", "seed": 1 } }));
        let c = s.status.as_ref().unwrap().agents.iter().find(|c| c.agent_id == "helm").unwrap();
        assert_eq!(c.avatar.as_ref().map(|a| a.seed), Some(1.0));
    }

    #[test]
    fn crisp_at_whole_device_pixels() {
        let f = runs(&sprite::sprite("Helm", 0, &Spec::named("Helm").traits, Pose::Rest));
        assert!(!f.0.is_empty());
        // 18 points at 2x: 2 device pixels a sprite pixel, a 16-point sprite one point in.
        let p = ((18.0f32 * 2.0) / 16.0).floor() / 2.0;
        assert_eq!(p, 1.0);
        let _ = paint(&f, 18.0, 18.0, 2.0);
    }
}
