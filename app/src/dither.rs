//! Ordered-dither (Bayer) dot fills, the look of the sidebar pace bar (after
//! tripwire.sh/dither-kit) shared by the Costs view's charts. Everything is drawn as shapes on
//! a grid of `DOT`-sized squares every `PITCH` points.

use rune::Color;

/// Dot pitch and size, in points.
pub const PITCH: f32 = 2.0;
pub const DOT: f32 = 1.5;
/// The 4×4 ordered-dither (Bayer) thresholds, 0–15.
const BAYER: [[u8; 4]; 4] = [[0, 8, 2, 10], [12, 4, 14, 6], [3, 11, 1, 9], [15, 7, 13, 5]];
/// The density of an unfilled track.
const TRACK: f32 = 0.25;

/// Whether the dot at column `x`, row `y` is on at `density` (0–1).
pub fn dithered(x: usize, y: usize, density: f32) -> bool {
    density > (BAYER[y % 4][x % 4] as f32 + 0.5) / 16.0
}

fn dot(path: &mut rune::Path, l: f32, top: f32) {
    *path = std::mem::take(path).move_to([l, top]).line_to([l + DOT, top]).line_to([l + DOT, top + DOT]).line_to([l, top + DOT]).close();
}

/// How many dots fit in `len` points (at least one).
fn fit(len: f32) -> usize {
    ((len / PITCH).floor() as usize).max(1)
}

/// The sidebar pace bar, `w` points wide and `h` high (four rows of dots, 2 points down): the
/// used share (0–1) in dots of `ink`, denser toward its edge, the rest a sparse dotted track,
/// and a tick in `tick` at the share of the window gone. Stretched to the element's width.
pub fn pace_bar(w: f32, h: f32, used: f64, elapsed: Option<f64>, ink: Color, track: Color, tick: Color) -> rune::Shape {
    pace_rows(w, h, 4, 2.0, used, elapsed, ink, track, tick)
}

/// A thinner pace bar for a stack of them: two rows of dots, 1 point down, in a `h` of 6.
pub fn thin_pace_bar(w: f32, h: f32, used: f64, elapsed: Option<f64>, ink: Color, track: Color, tick: Color) -> rune::Shape {
    pace_rows(w, h, 2, 1.0, used, elapsed, ink, track, tick)
}

#[allow(clippy::too_many_arguments)]
fn pace_rows(w: f32, h: f32, rows: usize, top: f32, used: f64, elapsed: Option<f64>, ink: Color, track: Color, tick: Color) -> rune::Shape {
    let cols = fit(w);
    let mut shape = row_fill(cols, rows, top, used, ink, track);
    if let Some(e) = elapsed {
        let x = (e.clamp(0.0, 1.0) as f32 * cols as f32 * PITCH).clamp(0.5, cols as f32 * PITCH - 0.5);
        shape = shape.line([x, 0.0], [x, h], 1.0, rune::LineCap::Butt, tick);
    }
    shape.view_box(cols as f32 * PITCH, h)
}

/// `rows` rows of `cols` dots from `top`: the first `share` of the columns lit in `ink`, from
/// half dense at the start to solid at the edge, the rest a sparse track.
fn row_fill(cols: usize, rows: usize, top: f32, share: f64, ink: Color, track: Color) -> rune::Shape {
    let lit = ((share.clamp(0.0, 1.0) * cols as f64).round() as usize).min(cols);
    let mut on = rune::Path::new();
    let mut off = rune::Path::new();
    for y in 0..rows {
        let t = top + y as f32 * PITCH;
        for x in 0..cols {
            let (path, density) = if x < lit { (&mut on, 0.5 + 0.5 * (x + 1) as f32 / lit as f32) } else { (&mut off, TRACK) };
            if dithered(x, y, density) {
                dot(path, x as f32 * PITCH, t);
            }
        }
    }
    rune::Shape::new().fill_path(&off, track.alpha(0.6)).fill_path(&on, ink)
}

/// A horizontal share bar filling a `[w, h]` element: like the pace bar without the tick.
pub fn share_bar([w, h]: [f32; 2], share: f64, ink: Color, track: Color) -> rune::Shape {
    let (cols, rows) = (fit(w), fit(h));
    row_fill(cols, rows, 0.0, share, ink, track).view_box(w.max(PITCH), h.max(PITCH))
}

/// A vertical bar filling a `[w, h]` element from the bottom: dots of `ink`, half dense at the
/// foot and solid at the top, the way the pace bar thickens toward its edge.
pub fn column([w, h]: [f32; 2], ink: Color) -> rune::Shape {
    let (cols, rows) = (fit(w), fit(h));
    let mut on = rune::Path::new();
    for y in 0..rows {
        // y counts from the top; the top row is solid.
        let density = 0.5 + 0.5 * (rows - y) as f32 / rows as f32;
        let top = h.max(PITCH) - (rows - y) as f32 * PITCH;
        for x in 0..cols {
            if dithered(x, y, density) {
                dot(&mut on, x as f32 * PITCH, top);
            }
        }
    }
    rune::Shape::new().fill_path(&on, ink).view_box(w.max(PITCH), h.max(PITCH))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_dither_fills_at_its_density() {
        let count = |d: f32| (0..4).flat_map(|y| (0..4).map(move |x| (x, y))).filter(|&(x, y)| dithered(x, y, d)).count();
        assert_eq!((count(0.0), count(0.25), count(0.5), count(1.0)), (0, 4, 8, 16));
    }
}
