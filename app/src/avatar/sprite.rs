//! The 16×16 pixel character generator, ported from `explorations/pixel-agents/procedural.py`:
//! a front-view figure, mirrored, outlined, deterministic from `(name, seed, traits)`. The traits
//! (hat, chest item, outfit hue) come from helmd (`src/store/avatar.ts`); the name and seed pick
//! the skin and hair, and a seed above 0 also turns the outfit hue.

/// Sprite side in pixels.
pub const S: usize = 16;

pub type Rgba = [u8; 4];

/// Rows of pixels, `px[y][x]`; `None` is transparent.
#[derive(Clone, PartialEq, Eq, Debug)]
pub struct Sprite {
    pub px: [[Option<Rgba>; S]; S],
}

/// The hat, chest item and outfit hue (degrees). Unknown names draw nothing.
#[derive(Clone, PartialEq, Debug)]
pub struct Traits {
    pub hat: String,
    pub item: String,
    pub hue: f32,
}

/// Arms and eyes of one frame.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Pose {
    Rest,
    LeftUp,
    RightUp,
    RightUpBlink,
}

/// FNV-1a.
pub fn fnv(s: &str) -> u64 {
    s.bytes().fold(0xcbf2_9ce4_8422_2325u64, |h, b| (h ^ b as u64).wrapping_mul(0x100_0000_01b3))
}

struct Rng(u64);
impl Rng {
    fn next(&mut self) -> u64 {
        // splitmix64
        self.0 = self.0.wrapping_add(0x9e37_79b9_7f4a_7c15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
        z ^ (z >> 31)
    }
    fn pick<T: Copy>(&mut self, xs: &[T]) -> T {
        xs[(self.next() % xs.len() as u64) as usize]
    }
}

fn hsl(h: f32, s: f32, l: f32) -> Rgba {
    let h = h.rem_euclid(360.0) / 360.0;
    let q = if l < 0.5 { l * (1.0 + s) } else { l + s - l * s };
    let p = 2.0 * l - q;
    let ch = |t: f32| {
        let t = t.rem_euclid(1.0);
        let v = if t < 1.0 / 6.0 {
            p + (q - p) * 6.0 * t
        } else if t < 0.5 {
            q
        } else if t < 2.0 / 3.0 {
            p + (q - p) * (2.0 / 3.0 - t) * 6.0
        } else {
            p
        };
        (v * 255.0).round() as u8
    };
    [ch(h + 1.0 / 3.0), ch(h), ch(h - 1.0 / 3.0), 255]
}

const fn rgb(r: u8, g: u8, b: u8) -> Rgba {
    [r, g, b, 255]
}

struct Grid([[Option<Rgba>; S]; S]);
impl Grid {
    /// One unmirrored pixel.
    fn one(&mut self, x: i32, y: i32, c: Rgba) {
        if (0..S as i32).contains(&x) && (0..S as i32).contains(&y) {
            self.0[y as usize][x as usize] = Some(c);
        }
    }
    /// An inclusive rectangle given on the left half, mirrored onto the right.
    fn rect(&mut self, x0: i32, y0: i32, x1: i32, y1: i32, c: Rgba) {
        for x in x0..=x1 {
            for y in y0..=y1 {
                self.one(x, y, c);
                self.one(S as i32 - 1 - x, y, c);
            }
        }
    }
    /// An inclusive rectangle, unmirrored.
    fn block(&mut self, x0: i32, y0: i32, x1: i32, y1: i32, c: Rgba) {
        for x in x0..=x1 {
            for y in y0..=y1 {
                self.one(x, y, c);
            }
        }
    }
}

/// The character of `name` with `seed` and `traits`, in `pose`.
pub fn sprite(name: &str, seed: u64, t: &Traits, pose: Pose) -> Sprite {
    let mut r = Rng(fnv(name) ^ seed.wrapping_mul(0x9e37_79b9_7f4a_7c15));
    let skin = r.pick(&[(28.0, 0.55, 0.78), (25.0, 0.5, 0.66), (22.0, 0.45, 0.5), (20.0, 0.4, 0.36), (35.0, 0.6, 0.84)]);
    let skin = hsl(skin.0, skin.1, skin.2);
    let hair = r.pick(&[(25.0, 0.5, 0.2), (35.0, 0.6, 0.35), (48.0, 0.7, 0.55), (0.0, 0.0, 0.15), (10.0, 0.6, 0.4), (210.0, 0.1, 0.75)]);
    let hair = hsl(hair.0, hair.1, hair.2);
    let hue = if seed == 0 { t.hue } else { t.hue + 40.0 + (r.next() % 280) as f32 };
    let accent = hsl(hue, 0.65, 0.55);
    let accent_d = hsl(hue, 0.6, 0.38);
    let accent_l = hsl(hue, 0.7, 0.75);
    let (shirt, shirt_d) = (accent, accent_d);
    let eye = rgb(24, 20, 40);
    let (metal, metal_d) = (rgb(190, 196, 205), rgb(120, 128, 140));
    let gold = rgb(245, 200, 70);
    let white = rgb(245, 245, 245);
    let mut g = Grid([[None; S]; S]);
    let (hat, item) = (t.hat.as_str(), t.item.as_str());

    // Legs, torso, head (head rows 3-8, body 9-13, legs 14-15).
    g.rect(4, 14, 6, 15, shirt_d);
    g.rect(4, 9, 7, 13, shirt);
    g.rect(4, 13, 7, 13, shirt_d);
    // Arms: a raised arm is one pixel higher (the "working" tick).
    for (x0, up) in [(2, matches!(pose, Pose::LeftUp)), (12, matches!(pose, Pose::RightUp | Pose::RightUpBlink))] {
        let top = if up { 9 } else { 10 };
        g.block(x0, top, x0 + 1, top + 2, shirt);
        g.block(x0, top + 2, x0 + 1, top + 2, skin);
    }
    g.rect(4, 3, 7, 8, skin);
    g.rect(3, 4, 3, 7, skin);
    // Face: the eyes, and the colour they close to.
    let mut eyes = [(5, 6), (10, 6)];
    let mut lid = skin;
    g.one(5, 6, eye);
    g.one(10, 6, eye);
    if hat != "monitor" {
        g.one(7, 8, [skin[0].saturating_sub(50), skin[1].saturating_sub(50), skin[2].saturating_sub(50), 255]);
    }
    match hat {
        "hair" => {
            g.rect(3, 2, 7, 4, hair);
            g.rect(3, 5, 3, 7, hair);
        }
        "wizard" => {
            g.rect(2, 4, 7, 4, accent_d);
            g.rect(4, 2, 7, 3, accent);
            g.rect(6, 0, 7, 1, accent);
            g.one(7, 3, gold);
            g.one(8, 2, gold);
            g.rect(3, 7, 7, 8, white);
        }
        "hardhat" => {
            g.rect(3, 2, 7, 4, gold);
            g.rect(2, 4, 7, 4, rgb(230, 170, 40));
            g.rect(7, 1, 8, 1, gold);
        }
        "captain" => {
            g.rect(3, 2, 7, 3, white);
            g.rect(3, 4, 7, 4, accent_d);
            g.rect(6, 2, 9, 2, accent_d);
            g.one(7, 3, gold);
            g.one(8, 3, gold);
            g.rect(3, 5, 3, 6, hair);
        }
        "laurel" => {
            g.rect(3, 3, 7, 3, hair);
            g.rect(3, 4, 3, 4, rgb(90, 160, 80));
            g.rect(4, 3, 6, 3, rgb(90, 160, 80));
            g.rect(3, 7, 7, 9, white);
            g.rect(5, 8, 7, 8, white);
        }
        "antenna" => {
            g.rect(3, 2, 7, 3, metal);
            g.rect(4, 4, 7, 4, metal_d);
            g.one(7, 0, accent_l);
            g.one(8, 0, accent_l);
            g.rect(7, 1, 7, 1, metal_d);
            g.rect(3, 5, 3, 7, metal);
        }
        "dogears" => {
            g.rect(2, 2, 3, 6, hair);
            g.rect(4, 3, 7, 4, hair);
            g.rect(5, 8, 7, 8, white);
            g.one(7, 7, eye);
            g.one(8, 7, eye);
        }
        "goggles" => {
            g.rect(3, 2, 7, 3, hair);
            g.rect(3, 4, 7, 4, accent_d);
            g.rect(4, 5, 6, 6, accent_l);
            g.one(5, 6, eye);
            g.one(10, 6, eye);
            g.rect(3, 4, 3, 7, hair);
            lid = accent_l;
        }
        "monitor" => {
            let (case, screen) = (rgb(60, 66, 80), rgb(20, 30, 28));
            g.rect(2, 2, 7, 9, case);
            g.rect(3, 3, 7, 8, screen);
            g.one(5, 5, accent_l);
            g.one(10, 5, accent_l);
            g.rect(6, 7, 7, 7, accent_l);
            g.rect(5, 7, 5, 7, accent_l);
            g.rect(6, 10, 7, 10, case);
            eyes = [(5, 5), (10, 5)];
            lid = screen;
        }
        "hood" => {
            let shade = rgb(20, 18, 30);
            g.rect(3, 2, 7, 3, accent_d);
            g.rect(2, 3, 3, 8, accent_d);
            g.rect(4, 4, 7, 4, accent_d);
            g.rect(4, 5, 7, 8, shade);
            g.one(5, 6, accent_l);
            g.one(10, 6, accent_l);
            lid = shade;
        }
        "blob" => {
            g.rect(2, 1, 7, 4, accent_l);
            g.rect(3, 0, 6, 0, accent_l);
            g.one(2, 5, accent_l);
            g.one(2, 6, accent_l);
            g.one(5, 2, white);
        }
        "phones" => {
            let band = rgb(40, 40, 50);
            g.rect(3, 2, 7, 3, hair);
            g.rect(2, 4, 2, 7, band);
            g.rect(1, 5, 2, 7, accent);
            g.rect(3, 2, 3, 2, band);
            g.rect(4, 1, 7, 1, band);
        }
        "mohawk" => {
            g.rect(7, 0, 8, 4, accent);
            g.rect(3, 3, 6, 3, hair);
            g.rect(6, 1, 6, 2, accent);
            g.rect(3, 4, 3, 5, hair);
        }
        "spiky" => {
            g.rect(3, 3, 7, 4, accent_l);
            g.one(3, 1, accent_l);
            g.one(5, 1, accent_l);
            g.one(7, 0, accent_l);
            g.one(8, 0, accent_l);
            g.rect(7, 1, 8, 2, accent_l);
            g.one(4, 2, accent_l);
            g.rect(3, 5, 3, 5, accent_l);
        }
        "beanie" => {
            g.rect(3, 2, 7, 4, accent_d);
            g.rect(3, 4, 7, 4, accent_l);
            g.rect(7, 1, 8, 1, white);
        }
        _ => {}
    }
    match item {
        "tie" => {
            if hat == "spiky" {
                g.rect(4, 9, 6, 13, white);
            }
            g.rect(7, 9, 7, 12, accent_d);
        }
        "gem" => {
            g.rect(7, 10, 7, 11, accent_l);
            g.one(7, 10, white);
        }
        "wheel" => {
            g.rect(6, 10, 7, 11, gold);
            g.one(7, 10, accent_d);
            g.one(8, 10, accent_d);
        }
        "rune" => {
            g.rect(7, 10, 7, 12, accent_l);
            g.one(6, 11, accent_l);
            g.one(9, 11, accent_l);
        }
        "star" => {
            g.rect(7, 10, 7, 11, gold);
            g.one(6, 10, gold);
            g.one(9, 10, gold);
        }
        "cube" => {
            g.rect(6, 10, 7, 12, accent_l);
            g.rect(6, 10, 7, 10, white);
            g.one(9, 11, accent_d);
        }
        "gear" => {
            g.rect(6, 10, 7, 12, metal);
            g.one(7, 11, metal_d);
            g.one(8, 11, metal_d);
        }
        "wrench" => {
            g.rect(0, 8, 1, 8, metal);
            g.one(0, 8, metal_d);
            g.one(15, 8, metal_d);
            g.rect(1, 9, 1, 12, metal_d);
        }
        "scroll" => {
            g.rect(6, 11, 7, 13, rgb(235, 215, 160));
            g.one(6, 11, rgb(180, 150, 90));
            g.one(9, 11, rgb(180, 150, 90));
        }
        "mic" => {
            g.rect(1, 9, 1, 12, rgb(60, 60, 70));
            g.one(1, 8, accent_l);
            g.one(14, 8, accent_l);
            g.one(1, 7, accent_l);
            g.one(14, 7, accent_l);
        }
        _ => {}
    }
    if pose == Pose::RightUpBlink {
        for (x, y) in eyes {
            g.one(x, y, lid);
        }
    }
    outline(g.0)
}

/// A dark one-pixel outline around the figure.
fn outline(p: [[Option<Rgba>; S]; S]) -> Sprite {
    const OL: Rgba = rgb(14, 10, 22);
    let mut out = p;
    for y in 0..S {
        for x in 0..S {
            if p[y][x].is_none() {
                continue;
            }
            for (dx, dy) in [(1i32, 0i32), (-1, 0), (0, 1), (0, -1)] {
                let (nx, ny) = (x as i32 + dx, y as i32 + dy);
                if (0..S as i32).contains(&nx) && (0..S as i32).contains(&ny) && p[ny as usize][nx as usize].is_none() {
                    out[ny as usize][nx as usize] = Some(OL);
                }
            }
        }
    }
    Sprite { px: out }
}

/// The idle bob's low frame: the body one pixel down, the feet (the last two rows) where they were.
pub fn bob(base: &Sprite) -> Sprite {
    let mut px = [[None; S]; S];
    px[1..S - 1].copy_from_slice(&base.px[..S - 2]);
    for (row, feet) in px[S - 2..].iter_mut().zip(&base.px[S - 2..]) {
        for (p, f) in row.iter_mut().zip(feet) {
            if f.is_some() {
                *p = *f;
            }
        }
    }
    Sprite { px }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn traits(hat: &str, item: &str) -> Traits {
        Traits { hat: hat.into(), item: item.into(), hue: 215.0 }
    }

    #[test]
    fn deterministic_and_seeded() {
        let t = traits("captain", "wheel");
        let a = sprite("Helm", 0, &t, Pose::Rest);
        assert_eq!(a, sprite("Helm", 0, &t, Pose::Rest));
        assert_ne!(a, sprite("Helm", 1, &t, Pose::Rest));
        assert_ne!(a, sprite("Helm", 0, &traits("wizard", "star"), Pose::Rest));
        assert_ne!(a, sprite("Helm", 0, &t, Pose::LeftUp));
        assert_ne!(a, sprite("Helm", 0, &t, Pose::RightUpBlink));
    }

    #[test]
    fn rest_pose_is_mirrored_and_bob_keeps_the_feet() {
        let a = sprite("bark", 3, &traits("dogears", "gem"), Pose::Rest);
        for row in a.px {
            for x in 0..S {
                assert_eq!(row[x].is_some(), row[S - 1 - x].is_some());
            }
        }
        let b = bob(&a);
        assert_eq!(b.px[S - 1], a.px[S - 1]);
        assert_eq!(b.px[1], a.px[0]);
    }
}
