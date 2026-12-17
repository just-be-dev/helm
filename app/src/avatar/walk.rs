//! The needs-you visitor's frames (`visitor.rs`), made at runtime from the real front render of
//! `sprite.rs`, so every hat, face, item, body and palette the generator draws survives. The
//! character faces the person the whole time (no side view): it walks with its arms swinging and
//! its legs stepping, and sits with its feet pointing out of the screen, idling in one of the [`Idle`]s.

use super::sprite::{Pose, Rgba, S, Sprite, Traits, sprite, sprite_low};

/// The canvas, in sprite pixels: the 16-pixel figure with two rows above it for the hop.
pub const W: usize = S;
pub const H: usize = S + 2;
/// The standing figure's top on the canvas.
const STAND: i32 = 2;
/// The sitting figure's top: three rows lower, its feet on the bottom row.
const SEAT: i32 = 3;

/// Frames in one walk cycle.
pub const WALK_FRAMES: usize = 4;

const OL: Rgba = [14, 10, 22, 255];
/// The soles, lighter than the outline so the feet read.
const SHOE: Rgba = [120, 106, 150, 255];

/// One frame, `px[y][x]`; `clipped` counts pixels that fell outside (the tests want none).
#[derive(Clone, PartialEq, Eq, Debug)]
pub struct Canvas {
    pub px: [[Option<Rgba>; W]; H],
    pub clipped: usize,
}

impl Canvas {
    fn blank() -> Canvas {
        Canvas { px: [[None; W]; H], clipped: 0 }
    }

    fn put(&mut self, x: i32, y: i32, col: Rgba) {
        if (0..W as i32).contains(&x) && (0..H as i32).contains(&y) {
            self.px[y as usize][x as usize] = Some(col);
        } else {
            self.clipped += 1;
        }
    }

    /// Rows `rows` of the render, `dy` lower.
    fn copy(&mut self, f: &Sprite, rows: std::ops::Range<usize>, dy: i32) {
        for y in rows {
            for (x, p) in f.px[y].iter().enumerate() {
                if let Some(p) = *p {
                    self.put(x as i32, y as i32 + dy, p);
                }
            }
        }
    }

    /// Dark edge on the empty canvas around `added` (the feet get the sprite's outline).
    fn outline_over(&mut self, added: &[(i32, i32)]) {
        for &(x, y) in added {
            for (dx, dy) in [(1, 0), (-1, 0), (0, 1), (0, -1)] {
                let (nx, ny) = (x + dx, y + dy);
                if (0..W as i32).contains(&nx) && (0..H as i32).contains(&ny) && self.px[ny as usize][nx as usize].is_none() {
                    self.px[ny as usize][nx as usize] = Some(OL);
                }
            }
        }
    }
}

/// The leg pixels of the render's bottom row (not the outline, the cape or a robe's hem edge
/// colour): the columns that step.
fn legs(f: &Sprite) -> Vec<usize> {
    let leg = f.px[S - 1][6].or(f.px[S - 1][5]);
    (0..S).filter(|&x| leg.is_some() && f.px[S - 1][x] == leg).collect()
}

/// Walk frame `i` (of [`WALK_FRAMES`]): one arm up and the leg on that side lifted, the body
/// bobbing down between steps.
pub fn walk(name: &str, seed: u64, t: &Traits, i: usize) -> Canvas {
    let (pose, low, lift) = match i % WALK_FRAMES {
        0 => (Pose::LeftUp, false, Some(true)),
        2 => (Pose::RightUp, false, Some(false)),
        _ => (Pose::Rest, true, None),
    };
    let mut f = if low { sprite_low(name, seed, t, pose) } else { sprite(name, seed, t, pose) };
    if let Some(left) = lift {
        // The lifted leg is a row shorter: its bottom pixels become the outline under it.
        for x in legs(&f) {
            if (x < S / 2) == left {
                f.px[S - 1][x] = Some(OL);
            }
        }
    }
    let mut c = Canvas::blank();
    c.copy(&f, 0..S, STAND);
    c
}

/// Where the eyes are, open and shut: the head pixels that differ between the generator's two
/// raised-arm poses (it only blinks with an arm up). None for shades, screens and the like.
fn eyes(name: &str, seed: u64, t: &Traits) -> Vec<(usize, usize, Rgba, Rgba)> {
    let (open, shut) = (sprite(name, seed, t, Pose::RightUp), sprite(name, seed, t, Pose::RightUpBlink));
    let mut v = vec![];
    for y in 0..=8 {
        for x in 0..S {
            if let (Some(o), Some(s)) = (open.px[y][x], shut.px[y][x])
                && o != s
            {
                v.push((x, y, o, s));
            }
        }
    }
    v
}

/// One sitting frame: feet out in front, arms down. The idles below are made of these.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Sit {
    Rest,
    /// Breathing in: the body a pixel lower.
    Breathe,
    /// The eyes closed (the generator's own lids).
    Blink,
    /// The eyes a pixel to one side.
    LookLeft,
    LookRight,
    /// One foot up: a tap.
    Tap,
    /// Crouched for a hop, and in the air.
    Crouch,
    Air,
}

/// The sitting frame `pose`.
pub fn sit(name: &str, seed: u64, t: &Traits, pose: Sit) -> Canvas {
    let mut f = sprite(name, seed, t, Pose::Rest);
    let look = match pose {
        Sit::LookLeft => Some(-1),
        Sit::LookRight => Some(1),
        _ => None,
    };
    if pose == Sit::Blink || look.is_some() {
        let eyes = eyes(name, seed, t);
        for &(x, y, open, shut) in &eyes {
            if f.px[y][x] == Some(open) {
                f.px[y][x] = Some(shut);
            }
        }
        if let Some(dx) = look {
            for &(x, y, open, _) in &eyes {
                let nx = x as i32 + dx;
                if (0..S as i32).contains(&nx) {
                    f.px[y][nx as usize] = Some(open);
                }
            }
        }
    }
    let (bob, lift) = match pose {
        Sit::Breathe | Sit::Crouch => (1, 0),
        Sit::Air => (0, 2),
        _ => (0, 0),
    };
    let mut c = Canvas::blank();
    // Sitting is a row shorter: the body down to the first leg row, one row lower than standing,
    // so the bottom row is left for the feet.
    let top = SEAT + bob - lift;
    c.copy(&f, 0..S - 1 - bob as usize, top);
    // The feet point at the person: a shoe under each leg, a pixel wider on the outside. Breathing
    // in, the body settles onto them.
    let ground = H as i32 - 1 - lift;
    let legs = legs(&f);
    let mut added = vec![];
    if let (Some(&a), Some(&b)) = (legs.first(), legs.last()) {
        let (a, b) = (a as i32, b as i32);
        // Apart, with the outline between them when the legs leave room.
        let feet = [(a - 1, a, pose == Sit::Tap), (b, b + 1, false)];
        for (x0, x1, tap) in feet {
            let y = if tap { ground - 1 } else { ground };
            for x in x0..=x1 {
                c.put(x, y, SHOE);
                added.push((x, y));
            }
        }
    }
    c.outline_over(&added);
    c
}

/// A sitting idle: its frames, an intro played once on arrival, then a loop (indices into
/// `frames`, one per step at `fps`). A loop of one frame is still.
pub struct Idle {
    pub name: &'static str,
    pub frames: &'static [Sit],
    pub intro: &'static [usize],
    pub steps: &'static [usize],
    pub fps: f32,
}

/// Breathing, now and then a look to each side and a blink: calm. The default ([`IDLE`]).
pub const BREATHE: Idle = Idle {
    name: "breathe",
    frames: &[Sit::Rest, Sit::Breathe, Sit::LookLeft, Sit::LookRight, Sit::Blink],
    intro: &[],
    steps: &[0, 0, 0, 1, 1, 0, 0, 0, 1, 1, 0, 0, 2, 2, 2, 0, 3, 3, 3, 0, 1, 1, 0, 4],
    fps: 4.0,
};

/// A small hop on arrival, then still.
pub const HOP: Idle = Idle { name: "hop", frames: &[Sit::Rest, Sit::Crouch, Sit::Air], intro: &[1, 2, 2, 1, 0, 1, 2, 1, 0], steps: &[0], fps: 8.0 };

/// Impatient: tapping a foot, looking from side to side.
pub const FIDGET: Idle = Idle {
    name: "fidget",
    frames: &[Sit::Rest, Sit::Tap, Sit::LookLeft, Sit::LookRight],
    intro: &[],
    steps: &[0, 1, 0, 1, 0, 1, 0, 0, 2, 2, 2, 0, 3, 3, 3, 0],
    fps: 4.0,
};

/// The idle the visitors use.
pub const IDLE: Idle = BREATHE;

/// The visitors' idle: [`IDLE`], or another by name in `HELM_APP_VISITOR_IDLE` (`breathe`, `hop`,
/// `fidget`) to try them.
pub fn idle() -> &'static Idle {
    static ALL: [Idle; 3] = [BREATHE, HOP, FIDGET];
    static DEFAULT: Idle = IDLE;
    static PICK: std::sync::OnceLock<&'static Idle> = std::sync::OnceLock::new();
    PICK.get_or_init(|| {
        let name = std::env::var("HELM_APP_VISITOR_IDLE").unwrap_or_default();
        ALL.iter().find(|i| i.name == name).unwrap_or(&DEFAULT)
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn cast() -> Vec<(String, u64, Traits)> {
        let tr = |hat: &str, item: &str, hue: f32, hair: &str, face: &str, body: &str, palette: &str| Traits {
            hat: hat.into(),
            item: item.into(),
            hue,
            hair: hair.into(),
            face: face.into(),
            body: body.into(),
            palette: palette.into(),
        };
        let mut v = vec![
            ("warp".into(), 26, tr("hardhat", "none", 200.0, "", "shades", "slim", "")),
            ("helm".into(), 1, tr("wizard", "scroll", 260.0, "", "", "robe", "")),
            ("bark".into(), 3, tr("dogears", "phone", 30.0, "", "happy", "", "neon")),
            ("scout".into(), 7, tr("tophat", "coffee", 340.0, "", "mustache", "broad", "earth")),
            ("bolt".into(), 9, tr("antenna", "handheld", 120.0, "", "", "robot", "")),
            ("nova".into(), 12, tr("crown", "wand", 300.0, "pink", "glasses", "cape", "pastel")),
        ];
        for seed in 0..40u64 {
            v.push((format!("r{seed}"), seed, Traits::random(seed)));
        }
        v
    }

    fn count(c: &Canvas) -> usize {
        c.px.iter().flatten().filter(|p| p.is_some()).count()
    }

    const ALL_SITS: [Sit; 8] = [Sit::Rest, Sit::Breathe, Sit::Blink, Sit::LookLeft, Sit::LookRight, Sit::Tap, Sit::Crouch, Sit::Air];

    #[test]
    fn every_frame_fits_the_canvas() {
        for (name, seed, t) in cast() {
            for i in 0..WALK_FRAMES {
                let c = walk(&name, seed, &t, i);
                assert_eq!(c.clipped, 0, "{name} walk {i} clipped");
                assert!(count(&c) > 80, "{name} walk {i} is drawn");
            }
            for pose in ALL_SITS {
                let c = sit(&name, seed, &t, pose);
                assert_eq!(c.clipped, 0, "{name} sit {pose:?} clipped");
                assert!(count(&c) > 80, "{name} sit {pose:?} is drawn");
            }
        }
    }

    #[test]
    fn the_walk_steps_and_each_sitting_pose_shows() {
        for (name, seed, t) in cast() {
            let walks: Vec<Canvas> = (0..WALK_FRAMES).map(|i| walk(&name, seed, &t, i)).collect();
            assert!(walks.windows(2).all(|w| w[0] != w[1]), "{name}: each walk frame differs from the next");
            assert_ne!(walks[0], walks[2], "{name}: the two steps differ");
            let rest = sit(&name, seed, &t, Sit::Rest);
            // Blinking and looking need eyes (shades, screens): these always show.
            for pose in [Sit::Breathe, Sit::Tap, Sit::Crouch, Sit::Air] {
                assert_ne!(rest, sit(&name, seed, &t, pose), "{name}: {pose:?} shows");
            }
        }
    }

    #[test]
    fn the_figure_faces_front_and_keeps_its_costume() {
        // The walk's head and torso are the front render itself, pixel for pixel.
        for (name, seed, t) in cast() {
            let front = sprite(&name, seed, &t, Pose::LeftUp);
            let c = walk(&name, seed, &t, 0);
            for y in 0..S - 2 {
                assert_eq!(c.px[y + STAND as usize], front.px[y], "{name}: row {y}");
            }
        }
    }

    #[test]
    fn most_sitters_blink_and_look_around() {
        let cast = cast();
        for pose in [Sit::Blink, Sit::LookLeft, Sit::LookRight] {
            let n = cast.iter().filter(|(name, seed, t)| sit(name, *seed, t, Sit::Rest) != sit(name, *seed, t, pose)).count();
            assert!(n * 10 >= cast.len() * 7, "{pose:?}: {n} of {}", cast.len());
        }
    }

    #[test]
    fn the_idles_are_well_formed() {
        for idle in [BREATHE, HOP, FIDGET] {
            let n = idle.frames.len();
            assert!(idle.steps.iter().chain(idle.intro).all(|&i| i < n), "{}: steps in range", idle.name);
            // The loop is drawn as one layer per frame with opacity stops (a bit mask).
            assert!(idle.steps.len() <= 32 && !idle.steps.is_empty(), "{}", idle.name);
            assert_eq!(idle.frames[0], Sit::Rest, "{}: the still frame (reduced motion) is the rest", idle.name);
            assert_eq!(idle.intro.last().copied().unwrap_or(0), 0, "{}: the intro ends at rest", idle.name);
        }
    }

    #[test]
    fn same_character_same_frames() {
        let t = Traits::random(5);
        assert_eq!(walk("pip", 5, &t, 2), walk("pip", 5, &t, 2));
        assert_ne!(walk("pip", 5, &t, 2), walk("pip", 6, &Traits::random(6), 2));
    }
}
