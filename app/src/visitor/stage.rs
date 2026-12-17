//! One visitor window's content: the character walking or sitting idle, its hover bubble
//! and ×, or the +N pill. Each runs in its own transparent overlay (`visitor.rs` places them);
//! the same view draws the snapshot scenes.
//!
//! Walking redraws at [`WALK_FPS`] from the overlay's own poll, and so does a sitting idle's intro
//! (played once on arrival); the idle's loop draws its frames as stacked canvases stepped by
//! rune's paced loop clock (no rebuilds), and only the first one under reduced motion.

use std::rc::Rc;
use std::time::Duration;

use rune::{Color, Cursor, Cycle, El, Tx, col, el, row, text};
use rune_kit::Kit;

use crate::avatar::side::{self, Canvas, H, Idle, W, WALK_FRAMES};
use crate::state::App;

use super::lineup::Need;

/// Points per sprite pixel: a 72-point character.
pub const P: f32 = 4.0;
pub const SPRITE_W: f32 = W as f32 * P;
pub const SPRITE_H: f32 = H as f32 * P;
/// The hover bubble above a sitting character.
pub const BUBBLE_W: f32 = 260.0;
pub const BUBBLE_H: f32 = 104.0;
pub const PILL_W: f32 = 44.0;
pub const PILL_H: f32 = 28.0;
/// Walking speed, points per second, and the walk cycle's step rate.
pub const SPEED: f32 = 150.0;
const STEP_FPS: f32 = 10.0;
const WALK_FPS: u64 = 30;

/// What a walk ends in.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Then {
    Sit,
    Gone,
}

#[derive(Clone, Debug, PartialEq)]
pub enum Look {
    /// From `from` to `to` (the sprite's left edge, window points), facing right when `to` is
    /// greater. `start` is the frame clock of the first frame.
    Walk {
        from: f32,
        to: f32,
        start: Option<f64>,
        then: Then,
    },
    Sit,
    Pill {
        more: usize,
    },
}

impl Look {
    /// A new walk (set `Stage::arrived` back to false with it: [`Stage::walk`]).
    pub fn walk(from: f32, to: f32, then: Then) -> Look {
        Look::Walk { from, to, start: None, then }
    }
}

/// The character's frames as same-colour runs, facing left and right.
pub struct Frames {
    walk_left: Vec<Rc<Runs>>,
    walk_right: Vec<Rc<Runs>>,
    sit: Vec<Rc<Runs>>,
}

impl Frames {
    pub fn of(n: &Need, idle: &Idle) -> Frames {
        let (name, seed, t) = (&n.spec.name, n.spec.seed, &n.spec.traits);
        let walk: Vec<Canvas> = (0..WALK_FRAMES).map(|i| side::walk(name, seed, t, i)).collect();
        Frames {
            walk_left: walk.iter().map(|c| Rc::new(runs(c, false))).collect(),
            walk_right: walk.iter().map(|c| Rc::new(runs(c, true))).collect(),
            sit: idle.frames.iter().map(|&p| Rc::new(runs(&side::sit(name, seed, t, p), false))).collect(),
        }
    }
}

/// `(x, y, len, colour)` rows of one frame.
pub struct Runs(Vec<(u8, u8, u8, Color)>);

fn runs(c: &Canvas, flip: bool) -> Runs {
    let mut out = Vec::new();
    for (y, row) in c.px.iter().enumerate() {
        let row: Vec<_> = if flip { row.iter().rev().copied().collect() } else { row.to_vec() };
        let mut x = 0;
        while x < W {
            let Some(p) = row[x] else {
                x += 1;
                continue;
            };
            let start = x;
            while x < W && row[x] == Some(p) {
                x += 1;
            }
            out.push((
                start as u8,
                y as u8,
                (x - start) as u8,
                rune::color::hex(&format!("#{:02x}{:02x}{:02x}", p[0], p[1], p[2])).unwrap_or(Color::WHITE),
            ));
        }
    }
    Runs(out)
}

/// A frame at whole device pixels per sprite pixel, so it stays crisp.
fn paint(r: &Runs, scale: f32) -> rune::Shape {
    let scale = if scale > 0.0 { scale } else { 1.0 };
    let p = (P * scale).floor().max(1.0) / scale;
    let mut shape = rune::Shape::new();
    for &(x, y, len, c) in &r.0 {
        shape = shape.rect([x as f32 * p, y as f32 * p, len as f32 * p, p], c);
    }
    shape.view_box(SPRITE_W, SPRITE_H)
}

fn frame(r: &Rc<Runs>) -> El {
    let r = r.clone();
    rune::canvas_with(move |_, scale| paint(&r, scale)).size(SPRITE_W, SPRITE_H)
}

/// One window's state.
pub struct Stage {
    /// Where clicks and walk ends go (none in the snapshot scenes).
    pub app: Option<rune::AppHandle<App>>,
    pub key: String,
    pub need: Need,
    pub frames: Rc<Frames>,
    pub look: Look,
    pub hover: bool,
    /// The pointer is over the character, over its bubble (`hover` is either).
    over: [bool; 2],
    /// The frame clock, for the walk.
    pub t: f64,
    /// The walk ended and the app was told.
    pub arrived: bool,
    /// How it sits ([`side::idle`]).
    pub idle: &'static Idle,
    /// Sitting down after a walk: the idle's intro plays first, from `sat` (the frame clock).
    pub intro: bool,
    sat: Option<f64>,
}

impl Stage {
    pub fn new(app: Option<rune::AppHandle<App>>, need: Need, look: Look) -> Stage {
        Stage::with_idle(app, need, look, side::idle())
    }

    pub fn with_idle(app: Option<rune::AppHandle<App>>, need: Need, look: Look, idle: &'static Idle) -> Stage {
        let frames = Rc::new(Frames::of(&need, idle));
        let key = need.key();
        Stage { app, key, need, frames, look, hover: false, over: [false; 2], t: 0.0, arrived: false, idle, intro: false, sat: None }
    }

    pub fn walk(&mut self, from: f32, to: f32, then: Then) {
        self.hover = false;
        self.over = [false; 2];
        self.arrived = false;
        self.look = Look::walk(from, to, then);
    }

    /// Sits down where the walk ended; the idle's intro plays first.
    pub fn sit(&mut self) {
        self.look = Look::Sit;
        self.intro = !self.idle.intro.is_empty();
        self.sat = None;
    }

    /// The intro's frame now, while it plays.
    fn intro_frame(&self) -> Option<usize> {
        let sat = self.sat?;
        let i = ((self.t - sat).max(0.0) * self.idle.fps as f64) as usize;
        self.idle.intro.get(i).copied()
    }

    fn over(&mut self, what: Over, over: bool) {
        self.over[what as usize] = over;
        let hover = self.over.contains(&true);
        if self.hover != hover {
            self.hover = hover;
            self.tell(move |a, key| a.visitor_hover(key, hover));
        }
    }

    fn tell(&self, f: impl FnOnce(&mut App, &str) + Send + 'static) {
        if let Some(app) = &self.app {
            let key = self.key.clone();
            app.update(move |s: &mut App, _: &mut Tx| f(s, &key));
        }
    }

    /// The walk's progress, 0 to 1, and where the sprite is.
    fn walked(&self) -> Option<(f32, f32, bool)> {
        let Look::Walk { from, to, start, .. } = self.look else { return None };
        let dur = ((to - from).abs() / SPEED).max(0.05) as f64;
        let p = start.map_or(0.0, |s| ((self.t - s) / dur).clamp(0.0, 1.0)) as f32;
        Some((p, from + (to - from) * p, to > from))
    }
}

/// The overlay's poll: step the walk and report its end, and play the idle's intro.
pub fn poll(s: &mut Stage, now: f64, tx: &mut Tx) -> bool {
    s.t = now;
    if s.look == Look::Sit && s.intro {
        s.sat.get_or_insert(now);
        if s.intro_frame().is_some() {
            tx.wake_after(Duration::from_millis((1000.0 / s.idle.fps) as u64));
        } else {
            s.intro = false;
        }
        return true;
    }
    let Look::Walk { start, then, .. } = &mut s.look else { return false };
    if start.is_none() {
        *start = Some(now);
    }
    let then = *then;
    match s.walked() {
        // At the end it stays put until the app has placed the window for what comes next.
        Some((p, _, _)) if p >= 1.0 => {
            if !std::mem::replace(&mut s.arrived, true) {
                s.tell(move |a, key| a.visitor_walked(key, then));
            }
        }
        _ => tx.wake_after(Duration::from_millis(1000 / WALK_FPS)),
    }
    true
}

pub fn view(s: &Stage, cx: &mut rune::Cx<Stage>) -> El {
    let k = rune_theme_opencode::kit(cx.system_dark());
    content(s, k)
}

/// The window's content, filling it: the sprite on the bottom edge.
pub fn content(s: &Stage, k: &Kit) -> El {
    match &s.look {
        Look::Pill { more } => pill(*more, k),
        Look::Walk { .. } => {
            let (_, x, right) = s.walked().unwrap_or((0.0, 0.0, false));
            let elapsed = match s.look {
                Look::Walk { start: Some(st), .. } => (s.t - st).max(0.0),
                _ => 0.0,
            };
            let i = (elapsed * STEP_FPS as f64) as usize % WALK_FRAMES;
            let f = if right { &s.frames.walk_right[i] } else { &s.frames.walk_left[i] };
            el().w_full().h_full().a11y_hidden().child(frame(f).pin(Some(x), None, None, Some(0.0)))
        }
        Look::Sit => sitting(s, k),
    }
}

/// Sitting idle, with the bubble and × while hovered.
fn sitting(s: &Stage, k: &Kit) -> El {
    let mut sprite = el().key("visitor-sprite").size(SPRITE_W, SPRITE_H);
    match s.intro.then(|| s.intro_frame()).flatten() {
        Some(i) => sprite = sprite.child(frame(&s.frames.sit[i])),
        None => {
            for (j, l) in idle_layers(s.idle).into_iter().enumerate() {
                let f = frame(&s.frames.sit[j]).absolute(0.0, 0.0);
                match l {
                    Some(cycle) => sprite = sprite.child(f.cycle(cycle)),
                    None if j == 0 => sprite = sprite.child(f),
                    None => {}
                }
            }
        }
    }
    let sprite = sprite
        .role("button")
        .label(format!("{} needs you: {}", s.need.agent, crate::ui::plain(&s.need.text)))
        .cursor(Cursor::Pointer)
        .on_press(|s: &mut Stage| s.tell(|a, key| a.visitor_open(key)))
        .on_secondary_press(|s: &mut Stage, _, _: &mut Tx| s.tell(|a, key| a.visitor_dismiss(key)));
    // The window takes the pointer only over the character and its bubble (`OverlayInput::Regions`),
    // so the grown window does not cover the neighbours' clicks.
    let mut figure = el()
        .key("visitor-figure")
        .size(SPRITE_W, SPRITE_H)
        .hit()
        .on_hover_change(|s: &mut Stage, over, _: &mut Tx| s.over(Over::Sprite, over))
        .child(sprite);
    if s.hover {
        figure = figure.child(close_button(k).absolute(SPRITE_W - 20.0, 2.0));
    }
    let mut root = col().key("visitor").w_full().h_full().items_end().justify_end();
    if s.hover {
        let b = bubble(&s.need, k)
            .key("visitor-said")
            .hit()
            .cursor(Cursor::Pointer)
            .on_press(|s: &mut Stage| s.tell(|a, key| a.visitor_open(key)))
            .on_secondary_press(|s: &mut Stage, _, _: &mut Tx| s.tell(|a, key| a.visitor_dismiss(key)))
            .on_hover_change(|s: &mut Stage, over, _: &mut Tx| s.over(Over::Bubble, over));
        root = root.child(b);
    }
    root.child(figure)
}

/// The idle loop's layers, one per frame: its opacity cycle, or none for a still loop (only the
/// rest, drawn plain) and for a frame the loop never shows.
fn idle_layers(idle: &Idle) -> Vec<Option<Cycle>> {
    let n = idle.steps.len() as u32;
    (0..idle.frames.len())
        .map(|j| {
            let mask = idle.steps.iter().enumerate().filter(|&(_, &f)| f == j).fold(0u32, |m, (step, _)| m | 1 << step);
            (n > 1 && mask != 0).then(|| Cycle {
                period: n as f32 / idle.fps,
                phase: 0.0,
                stops: crate::avatar::stops(n, mask),
                still: if j == 0 { 1.0 } else { 0.0 },
                fps: idle.fps,
            })
        })
        .collect()
}

#[derive(Clone, Copy)]
enum Over {
    Sprite,
    Bubble,
}

fn close_button(k: &Kit) -> El {
    row()
        .key("visitor-dismiss")
        .size(18.0, 18.0)
        .radius(9.0)
        .center()
        .fill(k.c.surface_raised_base)
        .border(1.0, k.c.border_base)
        .role("button")
        .label("Dismiss")
        .cursor(Cursor::Pointer)
        .on_press(|s: &mut Stage| s.tell(|a, key| a.visitor_dismiss(key)))
        .child(text("×").font(k.ty.small_medium).color(k.c.text_base))
}

/// The speech bubble: the agent's name and the item, its tail towards the character.
pub fn bubble(n: &Need, k: &Kit) -> El {
    let card = col()
        .key("visitor-bubble")
        .w(BUBBLE_W)
        .gap(4.0)
        .padding(10.0)
        .radius(10.0)
        .fill(k.c.surface_raised_base)
        .border(1.0, k.alpha(k.c.border_base, 0.8))
        .child(crate::ui::line(text(n.agent.clone()).font(k.ty.small_medium).color(k.c.text_strong)))
        .child(text(crate::ui::plain(&n.text)).font(k.ty.small).color(k.c.text_base).max_lines(3))
        .child(crate::ui::line(text("Click to open · right-click to dismiss").font(k.ty.small).color(k.c.text_faint)));
    let tail = el().size(10.0, 10.0).fill(k.c.surface_raised_base).mr(SPRITE_W / 2.0 - 5.0);
    col().items_end().pb(2.0).child(k.elevate(card, &k.elevation.md)).child(tail)
}

/// "+N": more visitors than slots; a click opens the oldest of them.
pub fn pill(more: usize, k: &Kit) -> El {
    row().w_full().h_full().items_end().justify_end().child(
        row()
            .key("visitor-more")
            .size(PILL_W, PILL_H)
            .radius(PILL_H / 2.0)
            .center()
            .fill(k.c.surface_raised_base)
            .border(1.0, k.c.border_base)
            .role("button")
            .label(format!("{more} more need you"))
            .cursor(Cursor::Pointer)
            .on_press(|s: &mut Stage| s.tell(|a, _| a.visitor_open_more()))
            .child(text(format!("+{more}")).font(k.ty.small_medium).color(k.c.text_strong)),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use rune::{Env, Runtime};

    fn need() -> Need {
        Need { agent_id: "a".into(), item_id: "1".into(), agent: "warp".into(), text: "Merge?".into(), spec: crate::avatar::Spec::named("warp") }
    }

    fn run(look: Look, size: (f32, f32)) -> Runtime<Stage> {
        let mut rt = Runtime::new(Stage::new(None, need(), look), view, size, Env::new(true, 1.0));
        rt.poll = Some(poll);
        rt.frame(0.0);
        rt
    }

    #[test]
    fn hovering_the_character_shows_the_bubble_and_leaving_hides_it() {
        let mut rt = run(Look::Sit, (BUBBLE_W, SPRITE_H + BUBBLE_H));
        assert!(rt.find("visitor-bubble").is_none());
        let (x, y) = rt.find("visitor-figure").expect("the character");
        rt.pointer_move(x, y);
        rt.frame(1.0 / 30.0);
        assert!(rt.state.hover);
        assert!(rt.find("visitor-bubble").is_some(), "the bubble");
        assert!(rt.find("visitor-dismiss").is_some(), "the ×");
        // Onto the bubble: still hovered.
        let (bx, by) = rt.find("visitor-bubble").expect("bubble");
        rt.pointer_move(bx, by);
        rt.frame(1.0 / 30.0);
        assert!(rt.state.hover, "the bubble keeps it open");
        rt.pointer_move(2.0, SPRITE_H + BUBBLE_H - 2.0);
        rt.frame(1.0 / 30.0);
        assert!(!rt.state.hover, "off both: gone");
    }

    #[test]
    fn a_walk_moves_and_ends_once() {
        let mut rt = run(Look::walk(200.0, 0.0, Then::Sit), (200.0 + SPRITE_W, SPRITE_H));
        let mut t = 0.0;
        while !rt.state.arrived && t < 5.0 {
            t += 1.0 / 30.0;
            rt.frame(1.0 / 30.0);
        }
        assert!(rt.state.arrived, "the walk ends");
        let expected = 200.0 / SPEED;
        assert!((t - expected as f64).abs() < 0.2, "at walking speed: {t}s for {expected}s");
        assert_eq!(rt.state.walked().map(|w| w.1), Some(0.0));
    }

    #[test]
    fn sitting_down_plays_the_intro_then_the_loop() {
        static HOP: Idle = side::HOP;
        let mut rt = Runtime::new(Stage::with_idle(None, need(), Look::Sit, &HOP), view, (SPRITE_W, SPRITE_H), Env::new(true, 1.0));
        rt.poll = Some(poll);
        rt.frame(0.0);
        rt.state.sit();
        assert!(rt.state.intro);
        rt.frame(1.0 / 30.0);
        let mut t = 0.0;
        while rt.state.intro && t < 5.0 {
            t += 1.0 / 30.0;
            rt.frame(1.0 / 30.0);
        }
        assert!(!rt.state.intro, "the intro ends");
        let expected = HOP.intro.len() as f64 / HOP.fps as f64;
        assert!((t - expected).abs() < 0.2, "{t}s for {expected}s");
    }

    #[test]
    fn idle_layers_cover_the_loop() {
        for idle in [side::BREATHE, side::HOP, side::FIDGET] {
            let layers = idle_layers(&idle);
            assert_eq!(layers.len(), idle.frames.len());
            let still = idle.steps.len() == 1;
            assert_eq!(layers.iter().all(Option::is_none), still, "{}: a still loop has no cycles", idle.name);
        }
    }

    #[test]
    fn frames_face_both_ways() {
        let f = Frames::of(&need(), &side::IDLE);
        assert_eq!((f.walk_left.len(), f.walk_right.len(), f.sit.len()), (WALK_FRAMES, WALK_FRAMES, side::IDLE.frames.len()));
        let mirror = |r: &Runs| {
            let mut v: Vec<_> = r.0.iter().map(|&(x, y, len, _)| (W as u8 - x - len, y, len)).collect();
            v.sort();
            v
        };
        let mut right: Vec<_> = f.walk_right[0].0.iter().map(|&(x, y, len, _)| (x, y, len)).collect();
        right.sort();
        assert_eq!(mirror(&f.walk_left[0]), right);
    }
}
