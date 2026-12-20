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

use rune::{Drag, El, Key, KeyEvent, Phase, Tx, col, el, row, text};
use rune_kit::image_zoom::math::{self, FIT_VIEW, STEP, ZoomBounds, ZoomView};
use rune_kit::{Button, ButtonVariant, ControlSize, IconButton, IconButtonVariant, Kit};

use crate::state::App;

/// The most a diagram zooms over its fit.
pub const MAX_SCALE: f32 = 8.0;
/// A double-click's level.
pub const DETAIL_SCALE: f32 = 2.0;
/// Every zoomable diagram's key starts so.
pub const KEY_PREFIX: &str = "diagram-zoom-";

/// The key of the diagram overlay's frame.
pub const ALONE_KEY: &str = "diagram-zoom-alone";

/// The diagram opened on its own over the whole window (the card's expand button).
#[derive(Clone, Debug, PartialEq)]
pub enum Alone {
    /// A mermaid diagram, by its source.
    Mermaid(String),
    /// The panel's SVG.
    Svg,
}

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
    /// A drag is panning now (the grabbing cursor).
    pub panning: bool,
    /// The diagram shown alone over the window, if any.
    pub alone: Option<Alone>,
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

    /// The expand button: `what` alone over the window, fitted.
    pub fn open(&mut self, what: Alone) {
        self.views.remove(ALONE_KEY);
        self.sizes.remove(ALONE_KEY);
        self.hovered = None;
        self.active = Some(ALONE_KEY.to_string());
        self.alone = Some(what);
    }

    /// The overlay's close button and its last Escape: back to the document.
    pub fn close(&mut self) {
        self.alone = None;
        self.views.remove(ALONE_KEY);
        self.sizes.remove(ALONE_KEY);
        if self.active.as_deref() == Some(ALONE_KEY) {
            self.active = None;
        }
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
                self.panning = self.grab.is_some();
                self.panning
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
                let was = std::mem::take(&mut self.panning);
                if clicks == 2 && !moved {
                    self.toggle(key, at);
                }
                was
            }
        }
    }

    /// The diagram keys act on: the one under the pointer, else the last one used, if it is
    /// still on screen (measured since the document opened).
    fn target(&self) -> Option<String> {
        if self.alone.is_some() {
            return Some(ALONE_KEY.to_string());
        }
        self.hovered.clone().or_else(|| self.active.clone()).filter(|k| self.sizes.contains_key(k))
    }

    /// ⌘ + / ⌘ − / ⌘ 0 on the target diagram, and Escape, which fits every zoomed diagram
    /// before anything else takes it. True when the key was used.
    pub fn key(&mut self, ev: &KeyEvent) -> bool {
        let m = ev.mods;
        match &ev.key {
            // Over the overlay, only its diagram counts: fit it, then close.
            Key::Escape if self.alone.is_some() => {
                if self.zoomed(ALONE_KEY) {
                    self.fit(ALONE_KEY);
                } else {
                    self.close();
                }
                true
            }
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
        if (self.artifacts.panel.is_none() && self.review.is_none()) || self.viewing.is_some() || !self.dispatch.dialogs.is_empty() {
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
    let notes = crate::annotate::node::NodeNotes::of(s);
    // Fit means the whole diagram: the default 60% floor cropped a wide flowchart's sides at
    // fit, with no way to pan to them. Zoom gives the detail back.
    // A document's tables size to its column: wrapping down to their columns' longest words, then
    // scrolling, and breaking out of the reading column when the expanded view has room.
    let mut style = rune_kit::markdown::MarkdownStyle::from_kit(k).diagram_min_scale(0.0);
    let mut md = md;
    if let Some(w) = s.artifacts.panel.as_ref().filter(|p| p.kind == "markdown").and_then(|p| crate::fullscreen::doc_width(s, p)) {
        style = style.text_width(w.text).table_full_width(true);
        if let Some(prose) = w.prose {
            style = style.prose_width(prose).prose_center(true);
        }
        md = md.scroll_wide(true);
    }
    md.style(style).diagram_frame(move |card, d| {
        let k = rune_theme_opencode::kit(dark);
        let alone = (!d.open).then(|| Alone::Mermaid(d.source.to_string()));
        let key = key_in(&scope, d.index);
        let hook = (!d.open).then(|| NodeHook { source: d.source.to_string(), dark, marks: notes.marks(&key, d.source, dark) });
        frame_with(&z, k, &key, card, alone, hook)
    })
}

/// `md` with each diagram in a zoomable [`frame`] that also opens on its own, for text outside
/// the artifact panel (the guided review's overview and group notes): `style` as the text has it,
/// no panel widths and no node comments (the caller fits the diagrams, `review::jump::fit_diagrams`).
/// `scope` keeps each text's diagrams apart.
pub fn zoomable_text(md: rune_kit::Markdown, s: &App, k: &Kit, style: rune_kit::markdown::MarkdownStyle, scope: &str) -> rune_kit::Markdown {
    let z = s.diagram_zoom.clone();
    let (dark, scope) = (k.dark, scope.to_string());
    md.style(style).diagram_frame(move |card, d| {
        let k = rune_theme_opencode::kit(dark);
        let alone = (!d.open).then(|| Alone::Mermaid(d.source.to_string()));
        frame(&z, k, &key_in(&scope, d.index), card, alone)
    })
}

/// The key of the `index`th diagram of a document's piece `scope`.
pub fn key_in(scope: &str, index: usize) -> String {
    format!("{KEY_PREFIX}{scope}{index}")
}

/// `content` (a diagram's card, filling the width) in a card-sized window that zooms and pans
/// it, with the zoom bar over its top-right corner while the pointer is on it or it is zoomed.
pub fn frame(z: &DiagramZoom, k: &Kit, key: &str, content: El, alone: Option<Alone>) -> El {
    frame_with(z, k, key, content, alone, None)
}

/// A node of a document's diagram that carries a comment, to light (`annotate/node.rs`).
#[derive(Clone, Debug, PartialEq)]
pub struct NodeMark {
    /// The node's Mermaid id.
    pub id: String,
    /// The key of the light, which the comment's card sits level with in the margin.
    pub hl: String,
    /// The comment is being written or is the one in focus.
    pub current: bool,
}

/// What lets a document's diagram take comments on its nodes: its source (to find the node in
/// the document), the palette it is drawn in, and the nodes to light.
#[derive(Clone, Debug)]
pub struct NodeHook {
    pub source: String,
    pub dark: bool,
    pub marks: Vec<NodeMark>,
}

/// [`frame`] for a diagram of a commentable document: a click on a node (without dragging)
/// opens the comment composer for it, and the nodes with a comment are lit.
pub fn frame_with(z: &DiagramZoom, k: &Kit, key: &str, content: El, alone: Option<Alone>, hook: Option<NodeHook>) -> El {
    let mut content = content;
    if let Some(h) = &hook {
        content = content.children(lights(k, key, &h.marks));
    }
    let v = z.view(key);
    let zoomed = z.zoomed(key);
    let hovered = z.hovered.as_deref() == Some(key);
    let (k1, k2, k3, k4, k5) = (key.to_string(), key.to_string(), key.to_string(), key.to_string(), key.to_string());
    let click = hook;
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
            // A click (no drag, not half of a double-click) on a node: comment on it.
            if let Some(h) = &click {
                let still = d.dx.abs() <= 3.0 && d.dy.abs() <= 3.0;
                if d.phase == Phase::Up && d.clicks == 1 && still {
                    s.comment_node(&k5, &h.source, h.dark, tx);
                }
            }
        })
        .child(content.scale(v.scale).offset(v.x, v.y));
    if zoomed {
        e = e.cursor(if z.panning { rune::Cursor::Grabbing } else { rune::Cursor::Grab });
    }
    if hovered || zoomed || key == ALONE_KEY {
        e = e.child(row().pin(None, Some(6.0), Some(6.0), None).child(bar(z, k, key, alone)));
    }
    e
}

/// The key path of a node's hover area (`hover:n:<id>`) in the diagram framed under `frame`:
/// the same key is in every diagram, so a layout read or an anchor names the whole chain
/// (the frame, the card, the drawing and its fitted wrapper, as Rune's markdown builds them).
pub fn node_path(frame: &str, hover: &str) -> String {
    format!("{frame}/card/diagram/fit/{hover}")
}

/// The lights over the commented nodes, in the diagram's own (scaled) space: each at its node's
/// laid-out rect, read from the node's hover area (`hover:n:<id>`) relative to the frame. Nothing
/// until the diagram has been laid out once.
fn lights(k: &Kit, key: &str, marks: &[NodeMark]) -> Vec<El> {
    let Some(f) = rune::memo::layout(key) else { return Vec::new() };
    marks
        .iter()
        .filter_map(|m| {
            // The hover area is laid out at the drawing's origin and moved into place by a visual
            // offset, which no layout read sees; the lit copy it holds is laid out the same
            // offset back (`-r * scale`), so the two give the node's drawn place.
            let hover = node_path(key, &format!("hover:n:{}", m.id));
            let (h, lit) = (rune::memo::layout(&hover)?, rune::memo::layout(&format!("{hover}/lit"))?);
            let r = [2.0 * h[0] - lit[0], 2.0 * h[1] - lit[1], h[2], h[3]];
            let (fill, edge) = if m.current { (0.22, 0.9) } else { (0.12, 0.55) };
            let new = m.hl == crate::annotate::NEW_HL_KEY;
            let light = el()
                .key(m.hl.clone())
                .hover_passes_below()
                .absolute(r[0] - f[0], r[1] - f[1])
                .w(r[2])
                .h(r[3])
                .radius(6.0)
                .fill(k.alpha(k.c.warning.icon, fill))
                .border(1.0, k.alpha(k.c.warning.icon, edge));
            // The popover floats over the new comment's light from the root view, which only
            // runs again for a state change: say where the light is.
            Some(if new {
                light.on_layout(|s: &mut App, r| {
                    if let Some(p) = s.artifacts.panel.as_mut().filter(|p| p.notes.pin_at != Some(r)) {
                        p.notes.pin_at = Some(r);
                    }
                })
            } else {
                light
            })
        })
        .collect()
}

/// −, the level, +, Fit.
fn bar(z: &DiagramZoom, k: &Kit, key: &str, alone: Option<Alone>) -> El {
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
    let bar = match alone {
        Some(what) => bar.child(
            IconButton::new(&crate::fullscreen::EXPAND)
                .variant(IconButtonVariant::Ghost)
                .label("Open the diagram on its own")
                .on_press(move |s: &mut App| s.diagram_zoom.open(what.clone()))
                .build(k)
                .key(format!("{key}-expand")),
        ),
        None => bar,
    };
    bar.border(1.0, k.c.border_base)
}

/// The padding around the overlay's diagram.
const ALONE_PAD: f32 = 24.0;
/// The overlay's title bar.
const ALONE_BAR_H: f32 = 52.0;

/// The diagram opened on its own (`DiagramZoom::alone`), filling the window over the panel or
/// the expanded document, with the same zoom and pan. Laid out for the window's width, so a wide
/// flowchart reads as it does best, and fitted whole into the room. `p` is the artifact panel
/// (an SVG's source), absent for a review's diagram; `title` heads the overlay.
pub fn overlay(s: &App, k: &Kit, cx: &rune::Cx<App>, p: Option<&crate::artifacts::Panel>, title: String) -> Option<El> {
    let what = s.diagram_zoom.alone.clone()?;
    let [ww, wh] = s.lightbox.window;
    let (ww, wh) = if ww > 0.0 { (ww, wh) } else { (s.win_w.max(800.0), 600.0) };
    let room = [(ww - 4.0 * ALONE_PAD).max(120.0), (wh - ALONE_BAR_H - 4.0 * ALONE_PAD).max(120.0)];
    let (drawing, size, fill, border) = match &what {
        Alone::Mermaid(src) => {
            let style = rune_kit::markdown::MarkdownStyle::from_kit(k).diagram_max_width(room[0]).diagram_min_scale(0.0);
            let d = rune_kit::mermaid::drawing(src, &style, room[0])?;
            (d.el, d.size, d.surface, d.surface_border)
        }
        Alone::Svg => {
            let p = p?;
            let (px, size) = crate::artifacts::alone_svg(s, p, room[0])?;
            let ratio = size[0] / size[1];
            let size = if room[0] / room[1] > ratio { [room[1] * ratio, room[1]] } else { [room[0], room[0] / ratio] };
            (
                el().w(size[0]).h(size[1]).role("image").label(p.title()).pixels_fit(&px, rune::SurfaceFit::Fit),
                size,
                k.c.surface_base,
                k.c.border_weak,
            )
        }
    };
    let size = [size[0] + 2.0 * ALONE_PAD, size[1] + 2.0 * ALONE_PAD];
    let fit = (room[0] / size[0].max(1.0)).min(room[1] / size[1].max(1.0)).min(2.0);
    // The card at its own size, centred and scaled to fit the room the frame zooms.
    let card = el().w(size[0]).h(size[1]).min_w(size[0]).padding(ALONE_PAD).center().radius(6.0).fill(fill).border(0.5, border).child(drawing);
    let content = col().w_full().h_full().center().child(card.scale(fit));
    // The frame is the whole room, so the bar sits in its corner clear of a fitted drawing.
    let framed = frame(&s.diagram_zoom, k, ALONE_KEY, content, None).h_full();
    let bar = row()
        .key("diagram-alone-bar")
        .w_full()
        .h(ALONE_BAR_H)
        .gap(8.0)
        .center_y()
        .pl(cx.titlebar_inset() + 16.0)
        .pr(12.0)
        .border_sides([0.0, 0.0, 1.0, 0.0], k.c.border_weak)
        .window_drag()
        .child(el().grow(1.0).shrink().min_w(0.0).child(text(title).key("diagram-alone-title").font(k.ty.ui_medium).color(k.c.text_base).truncate()))
        .child(
            IconButton::new(k.glyph.close)
                .variant(IconButtonVariant::GhostMuted)
                .label("Close the diagram")
                .shortcut("escape")
                .on_press(|s: &mut App| s.diagram_zoom.close())
                .build(k)
                .key("diagram-alone-close"),
        );
    Some(
        col()
            .key("diagram-alone")
            .w_full()
            .h_full()
            .min_h(0.0)
            .fill(k.c.surface_base)
            .child(bar)
            .child(col().key("diagram-alone-room").w_full().grow(1.0).min_h(0.0).center().padding(ALONE_PAD).child(framed)),
    )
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

    #[test]
    fn esc_in_the_overlay_fits_then_closes_and_leaves_the_rest() {
        let mut z = DiagramZoom::default();
        z.measured("diagram-zoom-0", [600.0, 300.0]);
        z.zoom_in("diagram-zoom-0");
        z.open(Alone::Mermaid("flowchart LR\n a --> b".into()));
        z.measured(ALONE_KEY, [1200.0, 800.0]);
        z.zoom_in(ALONE_KEY);
        let esc = esc();
        assert!(z.key(&esc) && z.alone.is_some() && !z.zoomed(ALONE_KEY), "first Esc fits");
        assert!(z.key(&esc) && z.alone.is_none(), "then closes");
        assert!(z.zoomed("diagram-zoom-0"), "the document's diagram behind is untouched");
    }

    #[test]
    fn a_drag_on_a_zoomed_diagram_is_panning_until_released() {
        let mut z = DiagramZoom::default();
        z.measured(K, [600.0, 300.0]);
        assert!(!z.press(K, Phase::Down, [0.0, 0.0], 1, [0.0, 0.0]) && !z.panning, "fitted: nothing to pan");
        z.press(K, Phase::Up, [0.0, 0.0], 1, [0.0, 0.0]);
        z.zoom_in(K);
        z.press(K, Phase::Down, [0.0, 0.0], 1, [0.0, 0.0]);
        assert!(z.panning);
        z.press(K, Phase::Up, [10.0, 0.0], 1, [0.0, 0.0]);
        assert!(!z.panning);
    }
}
