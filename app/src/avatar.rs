//! Agent avatars: a mirrored dither pattern seeded from the agent's stable id, in the spirit of
//! tripwire.sh/dither-kit's `DitherAvatar`, or the letter on a coloured square. The style is the
//! `app.avatars` setting ("dithered" or "letters"), applied when settings load.

use std::sync::atomic::{AtomicU8, Ordering};

use rune::{Color, El};

use crate::dither::{PITCH, dithered};

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Style {
    Letter = 1,
    Mirror = 2,
}

static STYLE: AtomicU8 = AtomicU8::new(0);

impl Style {
    /// The `app.avatars` setting value.
    pub fn from_setting(v: &str) -> Style {
        if v == "letters" { Style::Letter } else { Style::Mirror }
    }
}

/// The current style (dithered until settings say otherwise).
pub fn style() -> Style {
    if STYLE.load(Ordering::Relaxed) == Style::Letter as u8 { Style::Letter } else { Style::Mirror }
}

pub fn set_style(s: Style) {
    STYLE.store(s as u8, Ordering::Relaxed);
}

/// The hue the letter avatar has always used, kept so an agent keeps its colour.
fn hue(name: &str) -> f32 {
    (name.bytes().fold(0u32, |h, b| h.wrapping_mul(31).wrapping_add(b as u32)) % 360) as f32
}

/// FNV-1a, the seed of the pattern.
fn seed(name: &str) -> u64 {
    name.bytes().fold(0xcbf2_9ce4_8422_2325u64, |h, b| (h ^ b as u64).wrapping_mul(0x100_0000_01b3))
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
}

/// The seed of `name`'s pattern: the id of the agent called (or aliased) `name`, else the name.
pub fn seed_for(s: &crate::state::App, name: &str) -> String {
    let agents = s.status.as_ref().map(|st| st.agents.as_slice()).unwrap_or_default();
    let bare = name.trim_start_matches('@');
    agents
        .iter()
        .find(|a| a.agent_id == name || a.name == name || a.alias.as_deref() == Some(bare))
        .or_else(|| agents.iter().find(|a| a.name.eq_ignore_ascii_case(name)))
        .map_or_else(|| name.to_string(), |a| a.agent_id.clone())
}

/// The avatar of the agent shown as `name`, `size` points square, in the current style.
pub fn avatar(s: &crate::state::App, name: &str, size: f32, k: &rune_kit::Kit) -> El {
    avatar_in(style(), name, &seed_for(s, name), size, k)
}

/// The avatar in `style`: the letter of `name`, or the pattern of `seed` (the agent's id).
pub fn avatar_in(style: Style, name: &str, seed_text: &str, size: f32, k: &rune_kit::Kit) -> El {
    let h = hue(if style == Style::Letter { name } else { seed_text });
    let radius = (size * 0.28).round();
    if style == Style::Letter {
        let initial = name.chars().next().unwrap_or('?').to_uppercase().to_string();
        return rune::row()
            .size(size, size)
            .radius(radius)
            .center()
            .fill(rune::oklch(0.62, 0.12, h))
            .child(rune::text(initial).font(k.ty.small_medium).color(Color::WHITE));
    }
    let bg = rune::oklch(0.30, 0.07, h);
    let ink = rune::oklch(0.80, 0.14, h);
    let field = mirror_field(seed(seed_text));
    rune::el().size(size, size).radius(radius).fill(bg).child(rune::canvas_with(move |[w, hh], _| pattern(&field, w, hh, ink)).size(size, size))
}

/// Cells of the pattern grid (the field is sampled per dot).
const N: usize = 8;

/// An identicon-like field: the left half random cells in four levels, mirrored.
fn mirror_field(seed: u64) -> [[f32; N]; N] {
    let mut r = Rng(seed);
    let levels = [0.0, 0.0, 0.5, 1.0];
    let mut f = [[0.0; N]; N];
    for row in f.iter_mut() {
        for x in 0..N / 2 {
            let v = levels[(r.next() % 4) as usize];
            row[x] = v;
            row[N - 1 - x] = v;
        }
    }
    f
}

/// The field as dots of `ink` on the `PITCH` grid, snapped to whole points so it stays crisp.
fn pattern(field: &[[f32; N]; N], w: f32, h: f32, ink: Color) -> rune::Shape {
    let (cols, rows) = (((w / PITCH) as usize).max(1), ((h / PITCH) as usize).max(1));
    let (ox, oy) = (((w - cols as f32 * PITCH) / 2.0).floor(), ((h - rows as f32 * PITCH) / 2.0).floor());
    let mut path = rune::Path::new();
    for y in 0..rows {
        for x in 0..cols {
            let d = field[y * N / rows][x * N / cols];
            if dithered(x, y, d) {
                let (l, t) = (ox + x as f32 * PITCH, oy + y as f32 * PITCH);
                path = path.move_to([l, t]).line_to([l + PITCH, t]).line_to([l + PITCH, t + PITCH]).line_to([l, t + PITCH]).close();
            }
        }
    }
    rune::Shape::new().fill_path(&path, ink).view_box(w.max(PITCH), h.max(PITCH))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fields_are_deterministic_and_mirrored() {
        let a = mirror_field(seed("Helm"));
        assert_eq!(a, mirror_field(seed("Helm")));
        assert_ne!(a, mirror_field(seed("podcast-studio")));
        for row in a {
            for x in 0..N {
                assert_eq!(row[x], row[N - 1 - x]);
            }
        }
    }
}
