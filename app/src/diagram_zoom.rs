//! Zoom and pan for the artifact panel's diagrams (mermaid, alone or in a document, and SVG), in
//! place in their own card, in the panel and expanded.
//!
//! The view and its limits are rune-kit's image zoom ([`rune_kit::image_zoom::math`], what the
//! lightbox's `Preview` uses): a scale over the fitted size and an offset from the centre, held
//! so a zoomed drawing always covers its card. The drawing is drawn with [`rune::El::scale`]
//! rather than as a bigger bitmap: a mermaid diagram is shapes and text, and Rune rasterizes the
//! text at the scaled size once it rests, so labels stay sharp at any level. An SVG is a
//! picture, so its view asks the image cache for a raster at the zoomed scale (`sharp_scale`).
//!
//! A pinch or ⌘ + wheel zooms about the pointer; a drag or the wheel pans a zoomed diagram (an
//! unzoomed one lets the wheel scroll the panel); a double-click zooms to 2× about the pointer,
//! or back to fit. ⌘ + / ⌘ − step by √2 and ⌘ 0 fits the diagram under the pointer (or the
//! last one used). Escape fits a zoomed diagram first; the next Escape leaves as before (the
//! expanded view, the panel). The bar on hover: −, the level, +, Fit.

use std::collections::HashMap;

use rune::{Drag, El, Key, KeyEvent, Phase, Tx, el, row, text};
use rune_kit::image_zoom::math::{self, FIT_VIEW, STEP, ZoomBounds, ZoomView};
use rune_kit::{Button, ButtonVariant, ControlSize, IconButton, IconButtonVariant, Kit};

use crate::state::App;

/// The most a diagram zooms over its fit.
pub const MAX_SCALE: f32 = 8.0;
/// A double-click's level.
pub const DETAIL_SCALE: f32 = 2.0;
/// Every zoomable diagram's key starts so.
pub const KEY_PREFIX: &str = "diagram-zoom-";

/// The panel's diagrams' views, by key (an unlisted one is fitted).
#[derive(Clone, Default)]
pub struct DiagramZoom {
    views: HashMap<String, ZoomView>,
    /// Each diagram's card, as last laid out.
    sizes: HashMap<String, [f32; 2]>,
    /// The diagram under the pointer.
    pub hovered: Option<String>,
    /// The diagram last pressed or zoomed, for keys while the pointer is elsewhere.
    pub active: Option<String>,
    /// The view a drag started from.
    grab: Option<ZoomView>,
}

impl DiagramZoom {
    pub fn view(&self, key: &str) -> ZoomView {
        self.views.get(key).copied().unwrap_or(FIT_VIEW)
    }

    /// The level shown on the bar: 100 at fit.
    pub fn level(&self, key: &str) -> u32 {
        (self.view(key).scale * 100.0).round() as u32
    }

    pub fn zoomed(&self, key: &str) -> bool {
        self.view(key).scale > 1.0 + 1e-3
    }

    pub fn any_zoomed(&self) -> bool {
        self.views.keys().any(|k| self.zoomed(k))
    }

    /// A new document: every diagram fitted, nothing measured.
    pub fn reset(&mut self) {
        *self = DiagramZoom::default();
    }

    fn bounds(&self, key: &str) -> ZoomBounds {
        let [w, h] = self.sizes.get(key).copied().unwrap_or([1.0, 1.0]);
        ZoomBounds { width: w, height: h, viewport_width: w, viewport_height: h, max_scale: MAX_SCALE }
    }

    fn set(&mut self, key: &str, v: ZoomView) {
        let v = math::clamp_view(v, &self.bounds(key));
        if v.scale <= 1.0 + 1e-3 {
            self.views.remove(key);
        } else {
            self.views.insert(key.to_string(), v);
        }
        self.active = Some(key.to_string());
    }

    /// A sample scene's view: `scale` about the middle, before anything is measured.
    pub fn preset(&mut self, key: &str, scale: f32) {
        self.views.insert(key.to_string(), ZoomView { scale, x: 0.0, y: 0.0 });
        self.hovered = Some(key.to_string());
    }

    /// The card's layout: the size its view is held in.
    pub fn measured(&mut self, key: &str, size: [f32; 2]) {
        let old = self.sizes.insert(key.to_string(), size);
        if old != Some(size)
            && let Some(v) = self.views.get(key).copied()
        {
            self.views.insert(key.to_string(), math::clamp_view(v, &self.bounds(key)));
        }
    }

    fn zoom_at(&mut self, key: &str, scale: f32, at: [f32; 2]) {
        let v = math::zoom_at(self.view(key), scale, at, &self.bounds(key));
        self.set(key, v);
    }

    /// ⌘ + and the bar's +: √2 times, about the middle.
    pub fn zoom_in(&mut self, key: &str) {
        self.zoom_at(key, self.view(key).scale * STEP, [0.0, 0.0]);
    }

    /// ⌘ − and the bar's −.
    pub fn zoom_out(&mut self, key: &str) {
        self.zoom_at(key, self.view(key).scale / STEP, [0.0, 0.0]);
    }

    /// ⌘ 0 and Fit.
    pub fn fit(&mut self, key: &str) {
        self.set(key, FIT_VIEW);
    }

    /// A double-click at `at` (from the card's top-left): 2× about it, or back to fit.
    pub fn toggle(&mut self, key: &str, at: [f32; 2]) {
        if self.zoomed(key) {
            return self.fit(key);
        }
        let at = self.centred(key, at);
        self.zoom_at(key, DETAIL_SCALE, at);
    }

    fn centred(&self, key: &str, at: [f32; 2]) -> [f32; 2] {
        let b = self.bounds(key);
        [at[0] - b.viewport_width / 2.0, at[1] - b.viewport_height / 2.0]
    }

    /// A wheel over the card: ⌘ or Ctrl zooms about the pointer, a zoomed diagram pans, and an
    /// unzoomed one leaves the wheel to the panel's scroll (false).
    pub fn wheel(&mut self, key: &str, delta: [f32; 2], at: [f32; 2], zoom: bool) -> bool {
        let v = self.view(key);
        if zoom {
            let at = self.centred(key, at);
            self.zoom_at(key, v.scale * math::wheel_zoom_factor(-delta[1]), at);
            return true;
        }
        if !self.zoomed(key) {
            return false;
        }
        self.set(key, math::pan_by(v, delta, &self.bounds(key)));
        true
    }

    /// A pinch (macOS magnify): `delta` is the change in magnification.
    pub fn magnify(&mut self, key: &str, delta: f32, at: [f32; 2]) {
        let v = self.view(key);
        let at = self.centred(key, at);
        self.zoom_at(key, v.scale * (1.0 + delta).max(0.01), at);
    }

    /// A press on the card: a drag pans a zoomed diagram, a double-click toggles. True when the
    /// view moved with the hand (draw it at once).
    pub fn press(&mut self, key: &str, phase: Phase, travel: [f32; 2], clicks: u32, at: [f32; 2]) -> bool {
        match phase {
            Phase::Down => {
                self.active = Some(key.to_string());
                self.grab = self.zoomed(key).then(|| self.view(key));
                false
            }
            Phase::Move => match self.grab {
                Some(from) => {
                    let to = math::pan_by(from, travel, &self.bounds(key));
                    self.set(key, to);
                    true
                }
                None => false,
            },
            Phase::Up => {
                let moved = travel[0].abs() > 3.0 || travel[1].abs() > 3.0;
                self.grab = None;
                if clicks == 2 && !moved {
                    self.toggle(key, at);
                }
                false
            }
        }
    }

    /// The diagram keys act on: the one under the pointer, else the last one used, if it is
    /// still on screen (measured since the document opened).
    fn target(&self) -> Option<String> {
        self.hovered.clone().or_else(|| self.active.clone()).filter(|k| self.sizes.contains_key(k))
    }

    /// ⌘ + / ⌘ − / ⌘ 0 on the target diagram, and Escape, which fits every zoomed diagram
    /// before anything else takes it. True when the key was used.
    pub fn key(&mut self, ev: &KeyEvent) -> bool {
        let m = ev.mods;
        match &ev.key {
            Key::Escape if self.any_zoomed() => {
                let keys: Vec<String> = self.views.keys().cloned().collect();
                for k in keys {
                    self.fit(&k);
                }
                true
            }
            Key::Command(c) if !m.alt && !m.ctrl => {
                let Some(t) = self.target() else { return false };
                match c {
                    '=' | '+' => self.zoom_in(&t),
                    '-' | '_' => self.zoom_out(&t),
                    '0' => self.fit(&t),
                    _ => return false,
                }
                true
            }
            _ => false,
        }
    }

    /// The device pixels per point an SVG should rasterize at for its view: twice the zoom,
    /// rounded up to a whole step so a glide does not ask for a raster every frame.
    pub fn sharp_scale(&self, key: &str) -> f32 {
        (2.0 * self.view(key).scale.ceil()).min(2.0 * MAX_SCALE)
    }
}

impl App {
    /// The window's keys for the panel's diagrams; runs after the find bar and before the
    /// expanded view's Escape. The lightbox and dialogs keep their own keys.
    pub fn diagram_key(&mut self, ev: &KeyEvent) -> bool {
        if self.artifacts.panel.is_none() || self.viewing.is_some() || !self.dispatch.dialogs.is_empty() {
            return false;
        }
        self.diagram_zoom.key(ev)
    }
}

/// `md` with each diagram in a zoomable [`frame`]; `scope` tells apart documents drawn in
/// pieces (a decision document's text segments each count their diagrams from 0).
pub fn zoomable(md: rune_kit::Markdown, s: &App, k: &Kit, scope: &str) -> rune_kit::Markdown {
    let z = s.diagram_zoom.clone();
    let (dark, scope) = (k.dark, scope.to_string());
    md.diagram_frame(move |card, d| {
        let k = rune_theme_opencode::kit(dark);
        frame(&z, k, &key_in(&scope, d.index), card)
    })
}

/// The key of the `index`th diagram of a document's piece `scope`.
pub fn key_in(scope: &str, index: usize) -> String {
    format!("{KEY_PREFIX}{scope}{index}")
}

/// `content` (a diagram's card, filling the width) in a card-sized window that zooms and pans
/// it, with the zoom bar over its top-right corner while the pointer is on it or it is zoomed.
pub fn frame(z: &DiagramZoom, k: &Kit, key: &str, content: El) -> El {
    let v = z.view(key);
    let zoomed = z.zoomed(key);
    let hovered = z.hovered.as_deref() == Some(key);
    let (k1, k2, k3, k4, k5) = (key.to_string(), key.to_string(), key.to_string(), key.to_string(), key.to_string());
    let mut e = el()
        .key(key.to_string())
        .w_full()
        .clip_soft(0.0)
        .on_layout(move |s: &mut App, r| s.diagram_zoom.measured(&k1, [r[2], r[3]]))
        .on_hover_change(move |s: &mut App, inside, _| {
            if inside {
                s.diagram_zoom.hovered = Some(k2.clone());
            } else if s.diagram_zoom.hovered.as_deref() == Some(k2.as_str()) {
                s.diagram_zoom.hovered = None;
            }
        })
        .on_wheel(move |s: &mut App, ev, tx| {
            let used = s.diagram_zoom.wheel(&k3, [ev.dx, ev.dy], [ev.x, ev.y], ev.mods.cmd || ev.mods.ctrl);
            if used {
                tx.instant();
            }
            used
        })
        .on_magnify(move |s: &mut App, ev, tx| {
            s.diagram_zoom.magnify(&k4, ev.delta, [ev.x, ev.y]);
            tx.instant();
            true
        })
        .on_drag(move |s: &mut App, d: &mut Drag, tx: &mut Tx| {
            if s.diagram_zoom.press(&k5, d.phase, [d.dx, d.dy], d.clicks, [d.x, d.y]) {
                tx.instant();
            }
        })
        .child(content.scale(v.scale).offset(v.x, v.y));
    if zoomed {
        e = e.cursor(rune::Cursor::Grab);
    }
    if hovered || zoomed {
        e = e.child(row().pin(None, Some(6.0), Some(6.0), None).child(bar(z, k, key)));
    }
    e
}

/// −, the level, +, Fit.
fn bar(z: &DiagramZoom, k: &Kit, key: &str) -> El {
    let (a, b, c) = (key.to_string(), key.to_string(), key.to_string());
    let tnum = k.ty.small.features("'tnum' 1");
    let bar = row()
        .key(format!("{key}-bar"))
        .gap(2.0)
        .padding(2.0)
        .center_y()
        .radius(8.0)
        .fill(k.c.layer_01)
        .child(
            IconButton::new(k.glyph.dash)
                .variant(IconButtonVariant::Ghost)
                .label("Zoom out")
                .on_press(move |s: &mut App| s.diagram_zoom.zoom_out(&a))
                .build(k)
                .key(format!("{key}-out")),
        )
        .child(el().key(format!("{key}-level")).min_w(44.0).center().child(text(format!("{}%", z.level(key))).font(tnum).color(k.c.text_muted)))
        .child(
            IconButton::new(&crate::lightbox::PLUS)
                .variant(IconButtonVariant::Ghost)
                .label("Zoom in")
                .on_press(move |s: &mut App| s.diagram_zoom.zoom_in(&b))
                .build(k)
                .key(format!("{key}-in")),
        )
        .child(
            Button::new("Fit")
                .variant(ButtonVariant::Ghost)
                .control_size(ControlSize::Small)
                .help("Zoom to fit (⌘0)")
                .on_press(move |s: &mut App| s.diagram_zoom.fit(&c))
                .build(k)
                .key(format!("{key}-fit")),
        );
    bar.border(1.0, k.c.border_base)
}

#[cfg(test)]
mod tests {
    use rune::{Key, KeyEvent, Mods, Phase};

    use super::*;

    const K: &str = "diagram-zoom-0";

    fn measured() -> DiagramZoom {
        let mut z = DiagramZoom::default();
        z.measured(K, [600.0, 400.0]);
        z
    }

    fn cmd(c: char) -> KeyEvent {
        KeyEvent { key: Key::Command(c), mods: Mods { cmd: true, ..Default::default() } }
    }

    fn esc() -> KeyEvent {
        KeyEvent { key: Key::Escape, mods: Default::default() }
    }

    #[test]
    fn steps_by_root_two_and_stops_at_the_ends() {
        let mut z = measured();
        assert_eq!(z.level(K), 100);
        z.zoom_in(K);
        assert_eq!(z.level(K), 141);
        z.zoom_in(K);
        assert_eq!(z.level(K), 200);
        for _ in 0..20 {
            z.zoom_in(K);
        }
        assert_eq!(z.level(K), 800, "never past 8×");
        for _ in 0..20 {
            z.zoom_out(K);
        }
        assert_eq!(z.level(K), 100, "never below fit");
        assert!(!z.zoomed(K));
    }

    #[test]
    fn fit_and_double_click_toggle() {
        let mut z = measured();
        z.zoom_in(K);
        z.fit(K);
        assert!(!z.zoomed(K) && z.view(K).x == 0.0);
        // A double-click near the left edge: 2×, the point under it held still.
        z.press(K, Phase::Down, [0.0, 0.0], 2, [100.0, 200.0]);
        z.press(K, Phase::Up, [0.0, 0.0], 2, [100.0, 200.0]);
        assert_eq!(z.level(K), 200);
        assert_eq!(z.view(K).x, 200.0, "x: -200 from the centre stays put at 2×");
        z.press(K, Phase::Down, [0.0, 0.0], 2, [100.0, 200.0]);
        z.press(K, Phase::Up, [0.0, 0.0], 2, [100.0, 200.0]);
        assert!(!z.zoomed(K), "again: fit");
    }

    #[test]
    fn drags_and_wheels_pan_only_a_zoomed_diagram_and_stay_inside() {
        let mut z = measured();
        assert!(!z.wheel(K, [0.0, 40.0], [300.0, 200.0], false), "the panel scrolls");
        z.press(K, Phase::Down, [0.0, 0.0], 1, [300.0, 200.0]);
        assert!(!z.press(K, Phase::Move, [50.0, 0.0], 1, [350.0, 200.0]), "a fitted diagram does not pan");
        z.toggle(K, [300.0, 200.0]);
        z.press(K, Phase::Down, [0.0, 0.0], 1, [300.0, 200.0]);
        assert!(z.press(K, Phase::Move, [1000.0, -50.0], 1, [0.0, 0.0]));
        z.press(K, Phase::Up, [1000.0, -50.0], 1, [0.0, 0.0]);
        let v = z.view(K);
        assert_eq!((v.x, v.y), (300.0, -50.0), "held so the drawing covers the card");
        assert!(z.wheel(K, [0.0, 30.0], [300.0, 200.0], false));
        assert_eq!(z.view(K).y, -20.0);
        assert!(z.wheel(K, [0.0, 30.0], [300.0, 200.0], true), "⌘ + wheel zooms");
        assert!(z.level(K) > 200);
    }

    #[test]
    fn keys_act_on_the_diagram_under_the_pointer_or_the_last_used() {
        let mut z = measured();
        assert!(!z.key(&cmd('=')), "no diagram used yet: ⌘+ is not ours");
        z.hovered = Some(K.into());
        assert!(z.key(&cmd('=')));
        assert_eq!(z.level(K), 141);
        z.hovered = None;
        assert!(z.key(&cmd('=')), "the last one used");
        assert!(z.key(&cmd('0')));
        assert!(!z.zoomed(K));
        assert!(!z.key(&cmd('k')));
        z.reset();
        z.active = Some(K.into());
        assert!(!z.key(&cmd('=')), "a new document: the old diagram is gone");
    }

    #[test]
    fn escape_fits_first_then_lets_go() {
        let mut z = measured();
        z.zoom_in(K);
        z.measured("diagram-zoom-1", [600.0, 300.0]);
        z.zoom_in("diagram-zoom-1");
        assert!(z.key(&esc()), "the first Escape fits");
        assert!(!z.any_zoomed());
        assert!(!z.key(&esc()), "the next one is the panel's");
    }

    #[test]
    fn svgs_rasterize_at_the_zoomed_scale() {
        let mut z = measured();
        assert_eq!(z.sharp_scale(K), 2.0);
        z.zoom_in(K);
        assert_eq!(z.sharp_scale(K), 4.0);
        z.zoom_at(K, 3.0, [0.0, 0.0]);
        assert_eq!(z.sharp_scale(K), 6.0, "300% draws from a 6× raster");
    }
}
