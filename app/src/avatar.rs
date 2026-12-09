//! Agent avatars: the letter on a coloured square, or a dithered pattern in the dither-kit spirit
//! (tripwire.sh/dither-kit's `DitherAvatar`: deterministic per name). The style comes from
//! `HELM_AVATARS` (`letter`, `mirror`, `gradient`, `blob`; default `mirror`), an experiment
//! switch until one style is picked.

use std::sync::atomic::{AtomicU8, Ordering};

use rune::{Color, El};

use crate::dither::{PITCH, dithered};

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Style {
    Letter = 1,
    Mirror = 2,
    Gradient = 3,
    Blob = 4,
}

static STYLE: AtomicU8 = AtomicU8::new(0);

impl Style {
    pub fn parse(s: &str) -> Option<Style> {
        Some(match s {
            "letter" => Style::Letter,
            "mirror" => Style::Mirror,
            "gradient" => Style::Gradient,
            "blob" => Style::Blob,
            _ => return None,
        })
    }
}

/// The current style: set by `set_style` (sample scenes), else `HELM_AVATARS`, else mirror.
pub fn style() -> Style {
    match STYLE.load(Ordering::Relaxed) {
        1 => Style::Letter,
        2 => Style::Mirror,
        3 => Style::Gradient,
        4 => Style::Blob,
        _ => {
            let s = std::env::var("HELM_AVATARS").ok().and_then(|v| Style::parse(v.trim())).unwrap_or(Style::Mirror);
            STYLE.store(s as u8, Ordering::Relaxed);
            s
        }
    }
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
    fn unit(&mut self) -> f32 {
        (self.next() >> 40) as f32 / (1u64 << 24) as f32
    }
}

/// The avatar of `name`, `size` points square, in the current style.
pub fn avatar(name: &str, size: f32, k: &rune_kit::Kit) -> El {
    avatar_in(style(), name, size, k)
}

pub fn avatar_in(style: Style, name: &str, size: f32, k: &rune_kit::Kit) -> El {
    let h = hue(name);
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
    let field = density_field(style, seed(name));
    rune::el().size(size, size).radius(radius).fill(bg).child(rune::canvas_with(move |[w, hh], _| pattern(&field, w, hh, ink)).size(size, size))
}

/// Cells of the pattern grid (the field is sampled per dot).
const N: usize = 8;

/// A density (0–1) per cell of an `N`×`N` grid.
fn density_field(style: Style, seed: u64) -> [[f32; N]; N] {
    let mut r = Rng(seed);
    let mut f = [[0.0; N]; N];
    match style {
        Style::Letter => {}
        // Identicon-like: left half random cells in four levels, mirrored.
        Style::Mirror => {
            let levels = [0.0, 0.0, 0.5, 1.0];
            for row in f.iter_mut() {
                for x in 0..N / 2 {
                    let v = levels[(r.next() % 4) as usize];
                    row[x] = v;
                    row[N - 1 - x] = v;
                }
            }
        }
        // A linear ramp at a seeded angle.
        Style::Gradient => {
            let a = r.unit() * std::f32::consts::TAU;
            let (dx, dy) = (a.cos(), a.sin());
            for (y, row) in f.iter_mut().enumerate() {
                for (x, v) in row.iter_mut().enumerate() {
                    let (u, w) = ((x as f32 + 0.5) / N as f32 - 0.5, (y as f32 + 0.5) / N as f32 - 0.5);
                    *v = (0.5 + (u * dx + w * dy) * 1.4).clamp(0.0, 1.0);
                }
            }
        }
        // Metaballs: three seeded soft blobs.
        Style::Blob => {
            let balls: Vec<(f32, f32, f32)> = (0..3).map(|_| (0.2 + 0.6 * r.unit(), 0.2 + 0.6 * r.unit(), 0.10 + 0.12 * r.unit())).collect();
            for (y, row) in f.iter_mut().enumerate() {
                for (x, v) in row.iter_mut().enumerate() {
                    let (u, w) = ((x as f32 + 0.5) / N as f32, (y as f32 + 0.5) / N as f32);
                    let s: f32 = balls.iter().map(|&(cx, cy, rr)| (-((u - cx).powi(2) + (w - cy).powi(2)) / (rr * rr)).exp()).sum();
                    *v = s.clamp(0.0, 1.0);
                }
            }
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
        let a = density_field(Style::Mirror, seed("Helm"));
        assert_eq!(a, density_field(Style::Mirror, seed("Helm")));
        assert_ne!(a, density_field(Style::Mirror, seed("podcast-studio")));
        for row in a {
            for x in 0..N {
                assert_eq!(row[x], row[N - 1 - x]);
            }
        }
    }
}
