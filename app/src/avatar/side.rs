//! The needs-you visitor's side view (`visitor.rs`), derived at runtime from the real front render
//! of `sprite.rs`, so every hat, face, item, body and palette the generator draws survives.
//!
//! The head and torso are squeezed by the two centre columns (the face turns left, the head leads
//! by a pixel), the legs become a walking or sitting pair in the outfit's own leg colour, and the
//! sitting figure breathes and blinks. The design tool on the `helm-78` design branch
//! (`app/tools/walk_frames.rs`) drew the same frames with a flag; the flag was dropped.

use super::sprite::{Pose, Rgba, S, Sprite, Traits, sprite};

/// The canvas, in sprite pixels: the squeezed 14-column figure with room on the left for the
/// sitting legs and below for their outline.
pub const W: usize = 18;
pub const H: usize = 18;
/// The figure's top-left on the canvas.
const OX: i32 = 2;
const OY: i32 = 0;

/// Frames in one walk cycle, and in the sitting idle.
pub const WALK_FRAMES: usize = 6;
pub const SIT_FRAMES: usize = 3;
/// The sitting idle's loop, frame by step: rest, breathe in (a pixel lower), rest, blink.
pub const SIT_STEPS: [usize; 8] = [0, 0, 1, 1, 0, 0, 0, 2];

const OL: Rgba = [14, 10, 22, 255];
const SHOE: Rgba = [40, 34, 60, 255];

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

    /// Dark edge on the empty canvas around `added` (the legs and arm get the sprite's outline).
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

/// Which front-view columns the profile keeps: all but the two centre ones (the nose line), so the
/// eyes move together and the face reads as turned.
fn squeeze_x(x: usize) -> Option<usize> {
    match x {
        0..=6 => Some(x),
        7 | 8 => None,
        _ => Some(x - 2),
    }
}

/// The upper body (rows 0..=13, or 0..=15 for a robe) of the real render, squeezed, `dy` lower.
fn body(c: &mut Canvas, f: &Sprite, dy: i32, robe: bool) {
    let rows = if robe { 16 } else { 14 };
    for (y, row) in f.px.iter().enumerate().take(rows) {
        for (x, p) in row.iter().enumerate().take(S) {
            if let (Some(p), Some(nx)) = (*p, squeeze_x(x)) {
                // The head (rows 0..=8: hat, hair, face) leads one pixel to the left: the turn.
                let lead = if y <= 8 { -1 } else { 0 };
                c.put(OX + nx as i32 + lead, OY + y as i32 + dy, p);
            }
        }
    }
}

fn leg_colour(f: &Sprite) -> Rgba {
    f.px[14][6].or(f.px[14][5]).unwrap_or([60, 60, 90, 255])
}

/// Walk frames: body `dy`, arm pose, leg pixels relative to the figure (rows 14..=15), shoe pixels.
type Legs = &'static [(i32, i32)];
const WALK: [(i32, Pose, Legs, Legs); WALK_FRAMES] = [
    // Contact: the front leg reaches left, the back leg trails right.
    (1, Pose::LeftUp, &[(5, 14), (4, 15), (3, 15), (8, 15), (9, 15)], &[(3, 15), (8, 15)]),
    // Down: the front leg planted, the back leg swings through.
    (1, Pose::Rest, &[(5, 14), (5, 15), (4, 15), (7, 14), (7, 15)], &[(4, 15), (7, 15)]),
    // Passing, the body up.
    (0, Pose::RightUp, &[(5, 14), (5, 15), (4, 15), (7, 14), (6, 15)], &[(4, 15), (6, 15)]),
    // Contact, the other leg.
    (1, Pose::RightUp, &[(7, 14), (8, 15), (9, 15), (4, 15), (3, 15)], &[(3, 15), (8, 15)]),
    (1, Pose::Rest, &[(7, 14), (7, 15), (6, 15), (5, 14), (5, 15)], &[(6, 15), (5, 15)]),
    (0, Pose::LeftUp, &[(7, 14), (7, 15), (6, 15), (5, 14), (4, 15)], &[(6, 15), (4, 15)]),
];

/// Walk frame `i` (of [`WALK_FRAMES`]), facing left. The canvas is drawn mirrored to walk right.
pub fn walk(name: &str, seed: u64, t: &Traits, i: usize) -> Canvas {
    let (dy, pose, legs, shoes) = WALK[i % WALK_FRAMES];
    let f = sprite(name, seed, t, pose);
    let mut c = Canvas::blank();
    let robe = t.body == "robe";
    let lc = leg_colour(&f);
    let lc_l = f.px[12][6].unwrap_or(lc);
    let mut added = vec![];
    if !robe {
        for &(x, y) in legs {
            let col = if shoes.contains(&(x, y)) {
                SHOE
            } else if x <= 5 {
                lc_l
            } else {
                lc
            };
            c.put(OX + x, OY + y, col);
            added.push((OX + x, OY + y));
        }
    }
    body(&mut c, &f, dy, robe);
    if robe {
        // The robe hides the legs: two shoe tips peek out, alternating.
        let (a, b) = if i.is_multiple_of(3) { (3, 8) } else { (4, 7) };
        for x in [a, b] {
            c.put(OX + x, OY + 15 + dy, SHOE);
            added.push((OX + x, OY + 15 + dy));
        }
    }
    c.outline_over(&added);
    c
}

/// The sitting idle, frame `i` (of [`SIT_FRAMES`]): legs straight out to the left, arms down,
/// the body a pixel lower as it breathes, or the eyes closed for a blink: a calm "still here".
pub fn sit(name: &str, seed: u64, t: &Traits, i: usize) -> Canvas {
    let (bob, blink) = SIT[i % SIT_FRAMES];
    let mut f = sprite(name, seed, t, Pose::Rest);
    if blink {
        // The generator only blinks with an arm up: take its lids (the head pixels that differ
        // between the two raised-arm poses) onto the resting render.
        let (open, shut) = (sprite(name, seed, t, Pose::RightUp), sprite(name, seed, t, Pose::RightUpBlink));
        for y in 0..=8 {
            for x in 0..S {
                if open.px[y][x] != shut.px[y][x] && open.px[y][x] == f.px[y][x] {
                    f.px[y][x] = shut.px[y][x];
                }
            }
        }
    }
    let mut c = Canvas::blank();
    let robe = t.body == "robe";
    let lc = leg_colour(&f);
    let mut added = vec![];
    // Sitting: the torso's bottom on row 15 (16 while breathing in, where the legs cover it).
    body(&mut c, &f, 2 + bob as i32, false);
    // The legs (or the robe's skirt, spread on the ground).
    let reach = if robe { 11 } else { 8 };
    for x in 2..=reach {
        c.put(OX + x, OY + 16, lc);
        added.push((OX + x, OY + 16));
    }
    for x in [1, 2] {
        c.put(OX + x, OY + 16, SHOE);
        added.push((OX + x, OY + 16));
    }
    c.outline_over(&added);
    c
}

/// The idle's frames: resting, breathing in, blinking.
const SIT: [(bool, bool); SIT_FRAMES] = [(false, false), (true, false), (false, true)];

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

    #[test]
    fn every_frame_fits_the_canvas() {
        for (name, seed, t) in cast() {
            for i in 0..WALK_FRAMES {
                let c = walk(&name, seed, &t, i);
                assert_eq!(c.clipped, 0, "{name} walk {i} clipped");
                assert!(count(&c) > 60, "{name} walk {i} is drawn");
            }
            for i in 0..SIT_FRAMES {
                let c = sit(&name, seed, &t, i);
                assert_eq!(c.clipped, 0, "{name} sit {i} clipped");
                assert!(count(&c) > 60, "{name} sit {i} is drawn");
            }
        }
    }

    #[test]
    fn the_walk_moves_and_the_sitter_breathes_and_blinks() {
        for (name, seed, t) in cast() {
            let walks: Vec<Canvas> = (0..WALK_FRAMES).map(|i| walk(&name, seed, &t, i)).collect();
            assert!(walks.windows(2).all(|w| w[0] != w[1]), "{name}: each walk frame differs from the next");
            let sits: Vec<Canvas> = (0..SIT_FRAMES).map(|i| sit(&name, seed, &t, i)).collect();
            assert_ne!(sits[0], sits[1], "{name}: the body bobs");
            assert_ne!(sits[1], sits[2]);
        }
    }
    #[test]
    fn most_sitters_blink() {
        // Shades and screens have no eyes to close; everyone else blinks.
        let cast = cast();
        let blinks = cast.iter().filter(|(name, seed, t)| sit(name, *seed, t, 0) != sit(name, *seed, t, 2)).count();
        assert!(blinks * 10 >= cast.len() * 7, "{blinks} of {} blink", cast.len());
    }

    #[test]
    fn the_side_view_keeps_the_costume() {
        // The squeezed render keeps the front view's colours (hat, face, outfit): every colour of
        // the head and torso rows outside the two dropped columns shows up in the walk.
        for (name, seed, t) in cast() {
            let front = sprite(&name, seed, &t, Pose::Rest);
            let side = walk(&name, seed, &t, 1);
            let colours: std::collections::HashSet<Rgba> = side.px.iter().flatten().flatten().copied().collect();
            for (y, row) in front.px.iter().enumerate().take(14) {
                for (x, p) in row.iter().enumerate() {
                    if let (Some(p), Some(_)) = (p, squeeze_x(x)) {
                        assert!(colours.contains(p), "{name}: colour {p:?} at ({x},{y}) kept");
                    }
                }
            }
        }
    }

    #[test]
    fn same_character_same_frames() {
        let t = Traits::random(5);
        assert_eq!(walk("pip", 5, &t, 2), walk("pip", 5, &t, 2));
        assert_ne!(walk("pip", 5, &t, 2), walk("pip", 6, &Traits::random(6), 2));
    }
}
