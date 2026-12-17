//! The 16×16 pixel character generator, ported from `explorations/pixel-agents/procedural.py`:
//! a front-view figure, mirrored, outlined, deterministic from `(name, seed, traits)`. The traits
//! (hat, chest item, outfit hue) come from helmd (`src/store/avatar.ts`); the name and seed pick
//! the skin and hair, and a seed above 0 also turns the outfit hue. The later traits (hair colour,
//! face, body, palette) are empty unless the character creator set them, and empty draws exactly
//! what the generator drew before they existed.

/// Sprite side in pixels.
pub const S: usize = 16;

pub type Rgba = [u8; 4];

/// Rows of pixels, `px[y][x]`; `None` is transparent.
#[derive(Clone, PartialEq, Eq, Debug)]
pub struct Sprite {
    pub px: [[Option<Rgba>; S]; S],
}

/// The hat, chest item and outfit hue (degrees), and the optional hair colour, face, body and
/// palette ("" = the seed's hair, the plain face, the regular body, the classic palette). Unknown
/// names draw nothing.
#[derive(Clone, PartialEq, Debug, Default)]
pub struct Traits {
    pub hat: String,
    pub item: String,
    pub hue: f32,
    pub hair: String,
    pub face: String,
    pub body: String,
    pub palette: String,
}

/// Every value of each trait, for the creator's dropdowns and Randomize (the first is the default).
pub const HATS: &[&str] = &[
    "none", "hair", "long", "bun", "curly", "spiky", "mohawk", "captain", "hardhat", "goggles", "wizard", "hood", "phones", "beanie", "cap",
    "bandana", "tophat", "crown", "laurel", "halo", "horns", "antenna", "dogears", "catears", "blob", "monitor",
];
pub const HAIRS: &[&str] = &["", "black", "brown", "chestnut", "blonde", "ginger", "silver", "pink", "blue", "green"];
pub const FACES: &[&str] = &["", "happy", "blush", "sleepy", "glasses", "shades", "eyepatch", "mustache", "beard"];
pub const ITEMS: &[&str] = &[
    "none", "tie", "gem", "star", "heart", "badge", "gear", "cube", "rune", "wheel", "scroll", "phone", "handheld", "wrench", "mic", "coffee",
    "book", "flower", "lantern", "wand", "sword",
];
pub const BODIES: &[&str] = &["", "slim", "broad", "robe", "cape", "robot"];
pub const PALETTES: &[&str] = &["", "pastel", "neon", "earth", "night", "mono"];
/// The rare picks of Randomize (about one in eight each time).
pub const RARE: &[(&str, &str)] = &[("body", "robot"), ("body", "cape"), ("hat", "catears"), ("hat", "halo")];

impl Traits {
    /// A whole costume from `seed`: every trait picked, the rare ones seldom.
    pub fn random(seed: u64) -> Traits {
        let mut r = Rng(seed.wrapping_mul(0xd1b5_4a32_d192_ed03) ^ 0x5eed);
        let common = |xs: &[&'static str], r: &mut Rng| loop {
            let v = r.pick(xs);
            if !RARE.iter().any(|(_, x)| *x == v) {
                break v;
            }
        };
        let mut t = Traits {
            hat: common(HATS, &mut r).into(),
            item: r.pick(ITEMS).into(),
            hue: (r.next() % 360) as f32,
            hair: r.pick(HAIRS).into(),
            face: r.pick(FACES).into(),
            body: common(BODIES, &mut r).into(),
            palette: r.pick(PALETTES).into(),
        };
        if r.next().is_multiple_of(8) {
            let (k, v) = r.pick(RARE);
            if k == "body" { t.body = v.into() } else { t.hat = v.into() }
        }
        t
    }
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

/// A layer of pixels. `dy` moves everything drawn into it down; `lost` counts the pixels that
/// fell off the canvas (a bug for the item layer: the tests keep it at 0).
struct Grid {
    px: [[Option<Rgba>; S]; S],
    dy: i32,
    lost: usize,
}
impl Grid {
    fn new(dy: i32) -> Grid {
        Grid { px: [[None; S]; S], dy, lost: 0 }
    }
    /// One unmirrored pixel.
    fn one(&mut self, x: i32, y: i32, c: Rgba) {
        let y = y + self.dy;
        if (0..S as i32).contains(&x) && (0..S as i32).contains(&y) {
            self.px[y as usize][x as usize] = Some(c);
        } else {
            self.lost += 1;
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
    parts(name, seed, t, pose, false).sprite
}

/// The idle bob's low frame: the figure one pixel down, the feet (the last two rows) where they
/// were, and the item carried down with the hand, drawn on top of the legs.
pub fn sprite_low(name: &str, seed: u64, t: &Traits, pose: Pose) -> Sprite {
    parts(name, seed, t, pose, true).sprite
}

/// A frame with the item layer kept apart, for the tests.
#[cfg_attr(not(test), allow(dead_code))]
pub struct Parts {
    pub sprite: Sprite,
    /// The item's pixels as drawn (before the outline), `None` where it draws nothing.
    pub item: [[Option<Rgba>; S]; S],
    /// Item pixels that fell off the canvas.
    pub item_lost: usize,
}

/// The item an older saved choice stands for: the laptop became the phone.
pub fn canonical_item(item: &str) -> &str {
    match item {
        "laptop" => "phone",
        other => other,
    }
}

/// The last row an item may use in the rest frame: the torso ends at row 13, the legs start at
/// 14, and the low frame carries the item one row down.
#[cfg(test)]
pub const ITEM_LAST_ROW: usize = 12;

fn parts(name: &str, seed: u64, t: &Traits, pose: Pose, low: bool) -> Parts {
    let mut r = Rng(fnv(name) ^ seed.wrapping_mul(0x9e37_79b9_7f4a_7c15));
    let skin = r.pick(&[(28.0, 0.55, 0.78), (25.0, 0.5, 0.66), (22.0, 0.45, 0.5), (20.0, 0.4, 0.36), (35.0, 0.6, 0.84)]);
    let skin = hsl(skin.0, skin.1, skin.2);
    let hair = r.pick(&[(25.0, 0.5, 0.2), (35.0, 0.6, 0.35), (48.0, 0.7, 0.55), (0.0, 0.0, 0.15), (10.0, 0.6, 0.4), (210.0, 0.1, 0.75)]);
    let hair = match t.hair.as_str() {
        "black" => hsl(0.0, 0.0, 0.13),
        "brown" => hsl(25.0, 0.5, 0.24),
        "chestnut" => hsl(15.0, 0.55, 0.33),
        "blonde" => hsl(46.0, 0.75, 0.62),
        "ginger" => hsl(18.0, 0.7, 0.45),
        "silver" => hsl(210.0, 0.1, 0.78),
        "pink" => hsl(330.0, 0.7, 0.68),
        "blue" => hsl(205.0, 0.7, 0.5),
        "green" => hsl(140.0, 0.5, 0.42),
        _ => hsl(hair.0, hair.1, hair.2),
    };
    let hue = if seed == 0 { t.hue } else { t.hue + 40.0 + (r.next() % 280) as f32 };
    // The saturation and lightness of the main, dark and light outfit colours.
    let [(sm, lm), (sd, ld), (sl, ll)] = match t.palette.as_str() {
        "pastel" => [(0.55, 0.74), (0.5, 0.6), (0.6, 0.87)],
        "neon" => [(1.0, 0.55), (0.95, 0.4), (1.0, 0.72)],
        "earth" => [(0.35, 0.45), (0.32, 0.3), (0.38, 0.66)],
        "night" => [(0.45, 0.32), (0.4, 0.2), (0.5, 0.58)],
        "mono" => [(0.06, 0.55), (0.06, 0.34), (0.06, 0.8)],
        _ => [(0.65, 0.55), (0.6, 0.38), (0.7, 0.75)],
    };
    let accent = hsl(hue, sm, lm);
    let accent_d = hsl(hue, sd, ld);
    let accent_l = hsl(hue, sl, ll);
    let (shirt, shirt_d) = (accent, accent_d);
    let (metal, metal_d) = (rgb(190, 196, 205), rgb(120, 128, 140));
    let body = t.body.as_str();
    let robot = body == "robot";
    let skin = if robot { metal } else { skin };
    let eye = if robot { hsl(hue + 180.0, 0.9, 0.6) } else { rgb(24, 20, 40) };
    let gold = rgb(245, 200, 70);
    let white = rgb(245, 245, 245);
    let ink = rgb(24, 20, 40);
    let mut g = Grid::new(0);
    let mut ig = Grid::new(low as i32);
    let (hat, item) = (t.hat.as_str(), canonical_item(&t.item));

    // Legs, torso, head (head rows 3-8, body 9-13, legs 14-15). The arms sit outside the torso.
    let (tx, arm) = match body {
        "slim" => (5, 3),
        "broad" => (3, 1),
        _ => (4, 2),
    };
    if body == "cape" {
        let (cape, cape_d) = (hsl(hue + 160.0, 0.65, 0.45), hsl(hue + 160.0, 0.6, 0.32));
        g.rect(2, 9, 3, 15, cape);
        g.rect(1, 11, 1, 15, cape);
        g.rect(1, 15, 3, 15, cape_d);
    }
    if body == "robe" {
        g.rect(4, 9, 7, 15, shirt);
        g.rect(3, 14, 3, 15, shirt);
        g.rect(3, 15, 7, 15, shirt_d);
        g.rect(7, 9, 7, 15, shirt_d);
    } else {
        g.rect(tx, 14, 6, 15, if robot { metal_d } else { shirt_d });
        g.rect(tx, 9, 7, 13, shirt);
        g.rect(tx, 13, 7, 13, shirt_d);
    }
    if robot {
        g.rect(6, 10, 7, 10, metal_d);
        g.rect(2, 6, 2, 6, metal_d);
    }
    // Arms: a raised arm is one pixel higher (the "working" tick).
    for (x0, up) in [(arm, matches!(pose, Pose::LeftUp)), (S as i32 - 2 - arm, matches!(pose, Pose::RightUp | Pose::RightUpBlink))] {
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
    if robot {
        g.rect(6, 8, 7, 8, metal_d);
    } else if hat != "monitor" {
        g.one(7, 8, [skin[0].saturating_sub(50), skin[1].saturating_sub(50), skin[2].saturating_sub(50), 255]);
    }
    let (pink, mouth) = (rgb(240, 130, 150), rgb(150, 50, 70));
    match t.face.as_str() {
        "happy" => {
            g.rect(6, 8, 7, 8, mouth);
            g.rect(5, 7, 5, 7, mouth);
        }
        "blush" => {
            g.rect(4, 7, 4, 7, pink);
            g.rect(7, 8, 7, 8, mouth);
        }
        "sleepy" => {
            g.rect(4, 6, 5, 6, ink);
            g.one(13, 2, white);
            g.one(14, 1, white);
            lid = ink;
        }
        "glasses" => {
            let lens = rgb(200, 230, 245);
            g.rect(4, 5, 6, 6, lens);
            g.rect(7, 5, 7, 5, ink);
            g.one(5, 6, eye);
            g.one(10, 6, eye);
            lid = lens;
        }
        "shades" => {
            g.rect(4, 5, 6, 6, ink);
            g.rect(7, 5, 7, 5, ink);
            g.one(4, 5, white);
            g.one(11, 5, rgb(90, 90, 110));
            lid = ink;
        }
        "eyepatch" => {
            g.block(9, 5, 11, 6, ink);
            g.block(3, 4, 12, 4, ink);
        }
        "mustache" => {
            g.rect(5, 8, 7, 8, hair);
            g.rect(4, 8, 4, 8, hair);
        }
        "beard" => {
            g.rect(3, 6, 3, 8, hair);
            g.rect(4, 8, 7, 9, hair);
            g.rect(6, 8, 7, 8, mouth);
        }
        _ => {}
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
        "long" => {
            g.rect(3, 2, 7, 4, hair);
            g.rect(2, 4, 3, 10, hair);
        }
        "bun" => {
            g.rect(3, 2, 7, 4, hair);
            g.rect(6, 0, 7, 1, hair);
            g.rect(3, 5, 3, 6, hair);
        }
        "curly" => {
            g.rect(3, 2, 7, 3, hair);
            g.rect(4, 1, 4, 1, hair);
            g.rect(6, 1, 6, 1, hair);
            g.rect(2, 3, 3, 7, hair);
            g.rect(5, 4, 5, 4, hair);
        }
        "cap" => {
            g.rect(3, 2, 7, 3, accent);
            g.rect(2, 4, 7, 4, accent_d);
            g.rect(7, 1, 7, 1, accent_l);
            g.rect(3, 5, 3, 5, hair);
        }
        "bandana" => {
            g.rect(3, 2, 7, 4, accent);
            g.one(5, 3, white);
            g.one(9, 2, white);
            g.one(11, 4, white);
            g.block(13, 3, 14, 4, accent_d);
            g.rect(3, 5, 3, 6, hair);
        }
        "tophat" => {
            let felt = rgb(34, 32, 44);
            g.rect(4, 0, 7, 3, felt);
            g.rect(4, 2, 7, 2, accent);
            g.rect(2, 4, 7, 4, felt);
            g.rect(3, 5, 3, 5, hair);
        }
        "crown" => {
            g.rect(3, 4, 7, 4, hair);
            g.rect(4, 2, 7, 3, gold);
            g.rect(4, 1, 4, 1, gold);
            g.rect(6, 1, 6, 1, gold);
            g.one(7, 2, rgb(220, 50, 70));
            g.one(8, 2, rgb(220, 50, 70));
            g.rect(3, 5, 3, 6, hair);
        }
        "halo" => {
            g.rect(3, 3, 7, 4, hair);
            g.rect(4, 0, 7, 0, gold);
            g.rect(3, 5, 3, 5, hair);
        }
        "horns" => {
            let bone = rgb(235, 225, 200);
            g.rect(3, 3, 7, 4, hair);
            g.rect(3, 2, 3, 2, bone);
            g.rect(2, 0, 2, 1, bone);
            g.rect(3, 5, 3, 6, hair);
        }
        "catears" => {
            g.rect(3, 3, 7, 4, hair);
            g.rect(3, 1, 3, 2, hair);
            g.rect(4, 2, 4, 2, hair);
            g.rect(3, 2, 3, 2, pink);
            g.rect(3, 5, 3, 6, hair);
        }
        _ => {}
    }
    match item {
        "tie" => {
            if hat == "spiky" {
                ig.rect(4, 9, 6, 12, white);
            }
            ig.rect(7, 9, 7, 12, accent_d);
        }
        "gem" => {
            ig.rect(7, 10, 7, 11, accent_l);
            ig.one(7, 10, white);
        }
        "wheel" => {
            ig.rect(6, 10, 7, 11, gold);
            ig.one(7, 10, accent_d);
            ig.one(8, 10, accent_d);
        }
        "rune" => {
            ig.rect(7, 10, 7, 12, accent_l);
            ig.one(6, 11, accent_l);
            ig.one(9, 11, accent_l);
        }
        "star" => {
            ig.rect(7, 10, 7, 11, gold);
            ig.one(6, 10, gold);
            ig.one(9, 10, gold);
        }
        "cube" => {
            ig.rect(6, 10, 7, 12, accent_l);
            ig.rect(6, 10, 7, 10, white);
            ig.one(9, 11, accent_d);
        }
        "gear" => {
            ig.rect(6, 10, 7, 12, metal);
            ig.one(7, 11, metal_d);
            ig.one(8, 11, metal_d);
        }
        "wrench" => {
            ig.rect(0, 8, 1, 8, metal);
            ig.one(0, 8, metal_d);
            ig.one(15, 8, metal_d);
            ig.rect(1, 9, 1, 12, metal_d);
        }
        "scroll" => {
            ig.rect(6, 10, 7, 12, rgb(235, 215, 160));
            ig.one(6, 10, rgb(180, 150, 90));
            ig.one(9, 10, rgb(180, 150, 90));
        }
        "mic" => {
            ig.rect(1, 9, 1, 12, rgb(60, 60, 70));
            ig.one(1, 8, accent_l);
            ig.one(14, 8, accent_l);
            ig.one(1, 7, accent_l);
            ig.one(14, 7, accent_l);
        }
        "heart" => {
            let red = rgb(230, 60, 80);
            ig.rect(6, 10, 6, 10, red);
            ig.rect(6, 11, 7, 11, red);
            ig.rect(7, 12, 7, 12, red);
        }
        "badge" => {
            ig.block(5, 10, 6, 11, gold);
            ig.one(5, 12, accent_l);
            ig.one(6, 12, accent_d);
        }
        "phone" => {
            // Held up in front of the chest, the screen glowing; the working frames flicker it and tap
            // the thumb.
            let (case, glow, dim) = (rgb(48, 54, 74), rgb(150, 235, 255), rgb(70, 160, 205));
            let tap = matches!(pose, Pose::RightUp | Pose::RightUpBlink);
            let screen = if matches!(pose, Pose::LeftUp | Pose::RightUpBlink) { dim } else { glow };
            ig.block(9, 8, 12, 12, case);
            ig.block(10, 9, 11, 11, screen);
            if pose == Pose::LeftUp {
                ig.one(10, 10, white);
            }
            // The hand under the phone, and the thumb on the screen's edge.
            ig.block(9, 12, 10, 12, skin);
            if tap {
                ig.one(10, 11, skin);
            } else {
                ig.one(9, 11, skin);
            }
        }
        "handheld" => {
            // A game console held in both hands in front of the chest; the working frames press the
            // buttons and flicker the screen.
            let (case, glow, dim) = (rgb(48, 54, 74), rgb(150, 235, 255), rgb(70, 160, 205));
            let frame = match pose {
                Pose::Rest => 0,
                Pose::LeftUp => 1,
                Pose::RightUp => 2,
                Pose::RightUpBlink => 3,
            };
            ig.block(5, 9, 10, 12, case);
            ig.block(7, 10, 8, 11, if frame == 3 { dim } else { glow });
            if frame == 1 {
                ig.one(7, 10, white);
            }
            ig.one(6, 10, if frame == 1 { white } else { metal });
            ig.one(6, 11, metal);
            ig.one(9, 10, if frame == 2 { white } else { rgb(240, 90, 100) });
            ig.one(9, 11, if frame == 3 { white } else { gold });
            ig.block(4, 11, 4, 12, skin);
            ig.block(11, 11, 11, 12, skin);
        }
        "coffee" => {
            ig.block(14, 10, 15, 12, white);
            ig.block(14, 10, 15, 10, rgb(110, 70, 40));
        }
        "book" => {
            ig.block(0, 9, 1, 12, rgb(170, 60, 50));
            ig.block(1, 9, 1, 12, rgb(240, 230, 210));
        }
        "flower" => {
            let petal = rgb(250, 150, 190);
            ig.block(14, 9, 14, 12, rgb(80, 160, 80));
            ig.block(13, 7, 15, 7, petal);
            ig.block(14, 6, 14, 8, petal);
            ig.one(14, 7, gold);
        }
        "lantern" => {
            ig.block(14, 9, 15, 11, rgb(255, 214, 110));
            ig.block(14, 8, 15, 8, metal_d);
            ig.block(14, 12, 15, 12, metal_d);
        }
        "wand" => {
            ig.block(14, 7, 14, 12, rgb(90, 60, 40));
            ig.block(13, 5, 15, 5, gold);
            ig.block(14, 4, 14, 6, gold);
        }
        "sword" => {
            ig.block(14, 2, 14, 10, metal);
            ig.one(14, 2, white);
            ig.block(13, 11, 15, 11, gold);
            ig.one(14, 12, rgb(110, 70, 40));
        }
        _ => {}
    }
    if pose == Pose::RightUpBlink {
        for (x, y) in eyes {
            g.one(x, y, lid);
        }
    }
    let mut fig = g.px;
    if low {
        // The idle bob: everything above the legs one row down, the legs where they were.
        let mut px = [[None; S]; S];
        px[1..S - 1].copy_from_slice(&fig[..S - 2]);
        for (row, feet) in px[S - 2..].iter_mut().zip(&fig[S - 2..]) {
            for (p, f) in row.iter_mut().zip(feet) {
                if f.is_some() {
                    *p = *f;
                }
            }
        }
        fig = px;
    }
    // The item layer goes on last: over the body, the arms and the legs.
    for (row, item) in fig.iter_mut().zip(&ig.px) {
        for (p, i) in row.iter_mut().zip(item) {
            if i.is_some() {
                *p = *i;
            }
        }
    }
    Parts { sprite: outline(fig), item: ig.px, item_lost: ig.lost }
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

#[cfg(test)]
mod tests {
    use super::*;

    fn traits(hat: &str, item: &str) -> Traits {
        Traits { hat: hat.into(), item: item.into(), hue: 215.0, ..Default::default() }
    }

    #[test]
    fn every_trait_value_draws_and_random_is_deterministic() {
        let base = sprite("x", 1, &traits("hair", "none"), Pose::Rest);
        for (list, set) in [
            (HATS, (|t: &mut Traits, v: &str| t.hat = v.into()) as fn(&mut Traits, &str)),
            (ITEMS, |t, v| t.item = v.into()),
            (HAIRS, |t, v| t.hair = v.into()),
            (FACES, |t, v| t.face = v.into()),
            (BODIES, |t, v| t.body = v.into()),
            (PALETTES, |t, v| t.palette = v.into()),
        ] {
            for v in list.iter().filter(|v| !matches!(**v, "" | "none" | "hair")) {
                let mut t = traits("hair", "none");
                set(&mut t, v);
                assert_ne!(sprite("x", 1, &t, Pose::Rest), base, "{v} draws something");
            }
        }
        assert_eq!(Traits::random(7), Traits::random(7));
        assert_ne!(Traits::random(7), Traits::random(8));
        let rare = (0..400).filter(|&i| {
            let t = Traits::random(i);
            RARE.iter().any(|(_, v)| *v == t.body || *v == t.hat)
        });
        let n = rare.count();
        assert!(n > 10 && n < 120, "rare picks are rare: {n}");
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
    fn rest_pose_is_mirrored_and_the_low_frame_keeps_the_feet() {
        let a = sprite("bark", 3, &traits("dogears", "gem"), Pose::Rest);
        for row in a.px {
            for x in 0..S {
                assert_eq!(row[x].is_some(), row[S - 1 - x].is_some());
            }
        }
        let b = sprite_low("bark", 3, &traits("dogears", "none"), Pose::Rest);
        let c = sprite("bark", 3, &traits("dogears", "none"), Pose::Rest);
        assert_eq!(b.px[S - 1], c.px[S - 1]);
        assert_eq!(b.px[1], c.px[0]);
    }

    const POSES: [Pose; 4] = [Pose::Rest, Pose::LeftUp, Pose::RightUp, Pose::RightUpBlink];

    /// Every item in every body, pose and frame, as `parts` draws it.
    fn every_item_frame(mut f: impl FnMut(&str, &str, Pose, bool, &Parts)) {
        for item in ITEMS {
            for body in BODIES {
                for pose in POSES {
                    for low in [false, true] {
                        let t = Traits { body: body.to_string(), ..traits("hair", item) };
                        f(item, body, pose, low, &parts("x", 1, &t, pose, low));
                    }
                }
            }
        }
    }

    #[test]
    fn the_old_laptop_is_the_phone() {
        assert_eq!(canonical_item("laptop"), "phone");
        assert_eq!(canonical_item("gear"), "gear");
        for pose in POSES {
            assert_eq!(sprite("x", 1, &traits("hair", "laptop"), pose), sprite("x", 1, &traits("hair", "phone"), pose));
        }
        assert!(!ITEMS.contains(&"laptop"));
    }

    #[test]
    fn no_item_pixel_leaves_the_canvas_in_any_frame() {
        every_item_frame(|item, body, pose, low, p| {
            assert_eq!(p.item_lost, 0, "{item} on {body}, {pose:?}, low {low}");
            // The item stays above the legs (rows 14, 15), with the low frame's one row down too.
            for (y, row) in p.item.iter().enumerate() {
                assert!(row.iter().all(|c| c.is_none()) || y <= ITEM_LAST_ROW + low as usize, "{item} reaches row {y}");
            }
        });
    }

    #[test]
    fn the_item_is_drawn_after_the_legs() {
        // The hand-held items cover the torso, and the arms and legs under them: wherever the item draws,
        // the sprite shows the item's colour, in the rest frame and in the low one.
        every_item_frame(|item, body, pose, low, p| {
            for (y, row) in p.item.iter().enumerate() {
                for (x, c) in row.iter().enumerate() {
                    if c.is_some() {
                        assert_eq!(p.sprite.px[y][x], *c, "{item} on {body} at {x},{y}, {pose:?}, low {low}");
                    }
                }
            }
        });
        // The low frame carries the item down with the figure; the feet stay.
        let t = traits("hair", "phone");
        let (rest, low) = (parts("x", 1, &t, Pose::Rest, false), parts("x", 1, &t, Pose::Rest, true));
        assert_eq!(low.item[1..], rest.item[..S - 1]);
    }

    #[test]
    fn the_working_frames_animate_the_handhelds() {
        for item in ["phone", "handheld"] {
            let t = traits("hair", item);
            for (a, b) in [(Pose::Rest, Pose::LeftUp), (Pose::LeftUp, Pose::RightUp), (Pose::RightUp, Pose::RightUpBlink)] {
                assert_ne!(parts("x", 1, &t, a, false).item, parts("x", 1, &t, b, false).item, "{item} {a:?} vs {b:?}");
            }
        }
    }
}
