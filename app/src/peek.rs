//! Hover previews of a message's images: the feed's "You:" lines mark a message's images with an
//! image icon and their count ([`mark`]); resting the pointer on it for [`OPEN_DELAY`] shows the
//! images in a card beside it ([`layer`]), scaled to fit [`MAX`] and the window. The card stays
//! while the pointer is on the icon or the card, and goes [`CLOSE_DELAY`] after it leaves both. A
//! click on the icon (or on an image in the card) opens the image in the lightbox (`lightbox.rs`).
//!
//! The pixels come from [`Media`](crate::attach::Media), the same cache as the transcript's
//! thumbnails and the lightbox: decoded off the UI thread by Rune's image cache on first use (the
//! hover starts it, so it is usually ready when the card opens) and kept by image id.

use rune::{Align, Cursor, El, Side, Tx, col, el, row, text};
use rune_kit::{Kit, glyphs};

use crate::attach::{self, Thumb};
use crate::protocol::ImageRef;
use crate::state::App;

/// Seconds the pointer rests on the icon before the card opens.
pub const OPEN_DELAY: f64 = 0.25;
/// Seconds the card stays after the pointer left the icon and the card (time to cross the gap).
pub const CLOSE_DELAY: f64 = 0.15;
/// The largest the images take together, in points.
pub const MAX: (f32, f32) = (420.0, 300.0);
/// Images the card shows at most; the last shows "+N" for the rest.
pub const MAX_SHOWN: usize = 4;
/// Padding inside the card, and between its images.
const PAD: f32 = 6.0;
const GAP: f32 = 6.0;
/// The caption line under the images (its text and the gap above it).
const CAPTION: f32 = 22.0;
/// Between the icon and the card.
const TRIGGER_GAP: f32 = 6.0;
/// Rune keeps anchored overlays this far inside the window.
const WINDOW_MARGIN: f32 = 8.0;
/// What a missing image's placeholder takes, in points.
const MISSING: (u32, u32) = (180, 100);

/// The hovered icon, if any.
#[derive(Default)]
pub struct Peek {
    hover: Option<Hover>,
}

struct Hover {
    /// The icon's key: the card anchors to it.
    anchor: String,
    images: Vec<ImageRef>,
    open: bool,
    over_icon: bool,
    over_card: bool,
    /// When the card opens (closed) or goes (open), on the window clock.
    due: Option<f64>,
}

impl Peek {
    /// The pointer entered an icon: the card opens [`OPEN_DELAY`] later. Returns when to wake.
    pub fn enter(&mut self, anchor: &str, images: &[ImageRef], now: f64) -> Option<f64> {
        if let Some(h) = self.hover.as_mut().filter(|h| h.anchor == anchor) {
            h.over_icon = true;
            if h.open {
                h.due = None;
            }
            return h.due;
        }
        let due = now + OPEN_DELAY;
        self.hover =
            Some(Hover { anchor: anchor.to_string(), images: images.to_vec(), open: false, over_icon: true, over_card: false, due: Some(due) });
        Some(due)
    }

    /// The pointer left an icon: a card not yet open never opens; an open one goes
    /// [`CLOSE_DELAY`] later unless the pointer reaches it.
    pub fn leave(&mut self, anchor: &str, now: f64) -> Option<f64> {
        let h = self.hover.as_mut().filter(|h| h.anchor == anchor)?;
        h.over_icon = false;
        if !h.open {
            self.hover = None;
            return None;
        }
        if h.over_card {
            return None;
        }
        h.due = Some(now + CLOSE_DELAY);
        h.due
    }

    /// The pointer entered (`over`) or left the open card.
    pub fn card(&mut self, over: bool, now: f64) -> Option<f64> {
        let h = self.hover.as_mut().filter(|h| h.open)?;
        h.over_card = over;
        h.due = (!over && !h.over_icon).then_some(now + CLOSE_DELAY);
        h.due
    }

    /// The clock moved: open or close what is due. Whether anything changed.
    pub fn tick(&mut self, now: f64) -> bool {
        let Some(h) = self.hover.as_mut() else { return false };
        match h.due {
            Some(due) if due <= now => {
                h.due = None;
                if !h.open {
                    h.open = true;
                } else if !h.over_icon && !h.over_card {
                    self.hover = None;
                }
                true
            }
            _ => false,
        }
    }

    pub fn close(&mut self) {
        self.hover = None;
    }

    /// The open card: its icon's key and the images.
    pub fn shown(&self) -> Option<(&str, &[ImageRef])> {
        self.hover.as_ref().filter(|h| h.open).map(|h| (h.anchor.as_str(), h.images.as_slice()))
    }
}

/// Every frame: open or close the card when due.
pub fn poll(s: &mut App, now: f64) -> bool {
    s.peek.tick(now)
}

impl App {
    fn peek_hover(&mut self, anchor: &str, images: &[ImageRef], over: bool, tx: &mut Tx) {
        let due = if over {
            // Start decoding now, so the images are there when the card opens.
            for r in images {
                let _ = self.media.thumb(r);
            }
            self.peek.enter(anchor, images, tx.clock())
        } else {
            self.peek.leave(anchor, tx.clock())
        };
        if let Some(due) = due {
            tx.wake_at(due);
        }
    }

    /// Open an image of a hover card (or the icon's first) in the lightbox.
    fn peek_open(&mut self, r: &ImageRef) {
        self.peek.close();
        self.view_image(r);
    }
}

/// The room for the images: at most [`MAX`], inside the window less Rune's margin and the card's
/// padding, border and caption. Its height is at most half the window's, so the card fits on the
/// side of the icon with more room (the anchor flips to it). `window` is 0×0 before the first frame.
pub fn room(window: (f32, f32)) -> (f32, f32) {
    let chrome = 2.0 * (PAD + 1.0);
    let w = if window.0 > 0.0 { MAX.0.min(window.0 - 2.0 * WINDOW_MARGIN - chrome) } else { MAX.0 };
    let h = if window.1 > 0.0 { MAX.1.min(window.1 / 2.0 - TRIGGER_GAP - WINDOW_MARGIN - chrome - CAPTION - 12.0) } else { MAX.1 };
    (w.max(48.0), h.max(32.0))
}

/// An image of `size` pixels (4:3 when unknown) scaled to fit `room`, keeping its aspect ratio
/// and never larger than its pixels.
pub fn fit(size: Option<(u32, u32)>, room: (f32, f32)) -> (f32, f32) {
    let (w, h) = match size {
        Some((w, h)) if w > 0 && h > 0 => (w as f32, h as f32),
        _ => (room.0, room.0 * 0.75),
    };
    let k = (room.0 / w).min(room.1 / h).min(1.0);
    ((w * k).max(1.0).round(), (h * k).max(1.0).round())
}

/// The images' sizes in the card: one image fills the room; more go two to a row (at most
/// [`MAX_SHOWN`]), each fit to its cell. Also how many columns.
pub fn grid(sizes: &[Option<(u32, u32)>], room: (f32, f32)) -> (usize, Vec<(f32, f32)>) {
    let shown = sizes.len().min(MAX_SHOWN);
    if shown <= 1 {
        return (1, sizes.iter().take(1).map(|s| fit(*s, room)).collect());
    }
    let cols = 2;
    let rows = shown.div_ceil(cols);
    let cell = ((room.0 - GAP * (cols - 1) as f32) / cols as f32, (room.1 - GAP * (rows - 1) as f32) / rows as f32);
    (cols, sizes.iter().take(shown).map(|s| fit(*s, cell)).collect())
}

/// The card's outer size for images laid out by [`grid`].
#[cfg(test)]
pub fn card_size(cols: usize, cells: &[(f32, f32)]) -> (f32, f32) {
    let mut w: f32 = 0.0;
    let mut h = 0.0;
    for r in cells.chunks(cols.max(1)) {
        w = w.max(r.iter().map(|c| c.0).sum::<f32>() + GAP * (r.len() - 1) as f32);
        h += r.iter().map(|c| c.1).fold(0.0, f32::max);
    }
    let rows = cells.len().div_ceil(cols.max(1));
    h += GAP * rows.saturating_sub(1) as f32;
    let chrome = 2.0 * (PAD + 1.0);
    (w + chrome, h + CAPTION + chrome)
}

/// "Has 2 images": an image icon and the count. Hovering shows the images ([`layer`]); a click
/// opens the first in the lightbox. `key` must be unique: the card anchors to it.
pub fn mark(k: &Kit, key: String, images: &[ImageRef]) -> El {
    let n = images.len();
    let what = if n == 1 { "1 image".to_string() } else { format!("{n} images") };
    let anchor = key.clone();
    let refs = images.to_vec();
    let mut m = row()
        .key(key)
        .role("button")
        .label(format!("{what}: preview on hover, click to open"))
        .focusable(true)
        .cursor(Cursor::Pointer)
        .gap(3.0)
        .px(3.0)
        .radius(4.0)
        .center_y()
        .hover_fill(k.c.surface_raised_hover)
        .on_hover_change(move |s: &mut App, over, tx| s.peek_hover(&anchor, &refs, over, tx));
    if let Some(first) = images.first().cloned() {
        m = m.on_press(move |s: &mut App| s.peek_open(&first));
    }
    m.child(rune::icon(&glyphs::FILE_IMAGE, 12.0).color(k.c.icon_muted)).child(text(n.to_string()).font(k.ty.small).color(k.c.text_faint))
}

/// The open card, anchored under (or over) its icon.
pub fn layer(s: &App, k: &Kit, layer: &mut Vec<El>) {
    let Some((anchor, images)) = s.peek.shown() else { return };
    let thumbs: Vec<Thumb> = images.iter().take(MAX_SHOWN).map(|r| s.media.thumb(r)).collect();
    let sizes: Vec<Option<(u32, u32)>> = images
        .iter()
        .zip(&thumbs)
        .map(|(r, t)| match t {
            Thumb::Ready(_, size) => size.or(r.size()),
            Thumb::Loading => r.size(),
            Thumb::Missing => Some(MISSING),
        })
        .collect();
    let (w, h) = (s.lightbox.window[0], s.lightbox.window[1]);
    let (cols, cells) = grid(&sizes, room((w, h)));
    let more = images.len().saturating_sub(MAX_SHOWN);
    let mut body = col().gap(GAP);
    let mut i = 0;
    for chunk in cells.chunks(cols) {
        let mut r = row().gap(GAP).items_end();
        for &(cw, ch) in chunk {
            let last = i + 1 == cells.len();
            r = r.child(cell(k, &images[i], &thumbs[i], (cw, ch), format!("peek-{i}"), if last { more } else { 0 }));
            i += 1;
        }
        body = body.child(r);
    }
    let caption = if images.len() == 1 { attach::describe(images[0].name.as_deref(), images[0].size()) } else { format!("{} images", images.len()) };
    body = body.child(
        row()
            .gap(8.0)
            .pt(4.0)
            .center_y()
            .child(crate::ui::line(text(caption).font(k.ty.small).color(k.c.text_muted)).grow(1.0))
            .child(text("Click to open").font(k.ty.small).color(k.c.text_faint)),
    );
    let card = col()
        .key("peek-card")
        .role("group")
        .label("Image preview")
        .padding(PAD)
        .child(body)
        .on_hover_change(|s: &mut App, over, tx: &mut Tx| {
            if let Some(due) = s.peek.card(over, tx.clock()) {
                tx.wake_at(due);
            }
        })
        .anchored(anchor, Side::Bottom, Align::End, TRIGGER_GAP);
    layer.push(k.elevate(card.radius(10.0).fill(k.c.surface_raised).border(1.0, k.alpha(k.c.std_border, 0.5)), &k.elevation.md));
}

/// One image of the card: its pixels (a click opens it), a blank tile while it decodes, or "Image
/// not found"; `more` > 0 lays "+N" over it.
fn cell(k: &Kit, r: &ImageRef, t: &Thumb, (w, h): (f32, f32), key: String, more: usize) -> El {
    let mut c = el().key(key).size(w, h).radius(6.0).fill(k.c.surface_weak).clip_rounded(6.0);
    match t {
        Thumb::Ready(px, _) => {
            let r = r.clone();
            c = c
                .pixels_fit(px, rune::SurfaceFit::Fill)
                .role("button")
                .label(format!("Open image {}", attach::describe(r.name.as_deref(), r.size())))
                .cursor(Cursor::Pointer)
                .on_press(move |s: &mut App| s.peek_open(&r));
        }
        Thumb::Loading => {}
        Thumb::Missing => {
            c = c.border(1.0, k.c.border_weak).center().child(
                col()
                    .gap(4.0)
                    .items_center()
                    .child(rune::icon(&glyphs::FILE_IMAGE, 16.0).color(k.c.icon_muted))
                    .child(text("Image not found").font(k.ty.small).color(k.c.text_faint)),
            );
        }
    }
    if more > 0 {
        c = c.child(
            el().key(format!("{}-more", r.id))
                .w_full()
                .h_full()
                .fill(k.alpha(rune::Color::BLACK, 0.45))
                .center()
                .child(text(format!("+{more}")).font(k.ty.body_medium).color(rune::Color::WHITE)),
        );
    }
    c
}

#[cfg(test)]
mod tests {
    use super::*;

    fn img(id: &str) -> ImageRef {
        ImageRef { id: id.into(), ..Default::default() }
    }

    #[test]
    fn opens_after_the_delay_and_only_while_hovered() {
        let mut p = Peek::default();
        assert_eq!(p.enter("a", &[img("x")], 1.0), Some(1.0 + OPEN_DELAY));
        assert!(!p.tick(1.1) && p.shown().is_none(), "not before the delay");
        assert!(p.tick(1.0 + OPEN_DELAY));
        assert_eq!(p.shown().map(|(a, i)| (a, i.len())), Some(("a", 1)));

        // Leaving before the delay: it never opens.
        let mut q = Peek::default();
        q.enter("a", &[img("x")], 0.0);
        assert_eq!(q.leave("a", 0.1), None);
        assert!(!q.tick(1.0) && q.shown().is_none());
    }

    #[test]
    fn stays_while_the_pointer_crosses_to_the_card_and_goes_after_both() {
        let mut p = Peek::default();
        p.enter("a", &[img("x")], 0.0);
        p.tick(OPEN_DELAY);
        let due = p.leave("a", 1.0).expect("closes later");
        p.card(true, 1.05);
        assert!(!p.tick(due) || p.shown().is_some());
        assert!(p.shown().is_some(), "the pointer is on the card");
        let due = p.card(false, 2.0).expect("closes later");
        assert!(p.tick(due) && p.shown().is_none());

        // Back on the icon before the close is due: it stays.
        p.enter("a", &[img("x")], 3.0);
        p.tick(3.0 + OPEN_DELAY);
        p.leave("a", 4.0);
        assert_eq!(p.enter("a", &[img("x")], 4.05), None);
        assert!(!p.tick(5.0) && p.shown().is_some());
    }

    #[test]
    fn another_icon_replaces_the_card_and_a_stale_leave_is_ignored() {
        let mut p = Peek::default();
        p.enter("a", &[img("x")], 0.0);
        p.tick(1.0);
        p.enter("b", &[img("y"), img("z")], 1.0);
        assert!(p.shown().is_none(), "b waits for its delay");
        assert_eq!(p.leave("a", 1.1), None, "a's leave comes after b's enter");
        p.tick(1.0 + OPEN_DELAY);
        assert_eq!(p.shown().map(|(a, i)| (a, i.len())), Some(("b", 2)));
    }

    #[test]
    fn fits_keeping_the_aspect_ratio_without_upscaling() {
        assert_eq!(fit(Some((1280, 800)), MAX), (420.0, 263.0));
        assert_eq!(fit(Some((800, 1600)), MAX), (150.0, 300.0));
        assert_eq!(fit(Some((100, 50)), MAX), (100.0, 50.0), "small images stay their size");
        assert_eq!(fit(None, (400.0, 400.0)), (400.0, 300.0), "unknown: 4:3");
        assert_eq!(fit(Some((0, 10)), (40.0, 40.0)), (40.0, 30.0));
    }

    #[test]
    fn room_shrinks_with_the_window() {
        assert_eq!(room((0.0, 0.0)), MAX, "before the first frame");
        assert_eq!(room((1400.0, 900.0)), MAX);
        let (w, h) = room((300.0, 400.0));
        assert!(w <= 300.0 - 2.0 * WINDOW_MARGIN - 2.0 * PAD && h < 200.0, "{w}×{h}");
        assert_eq!(room((10.0, 10.0)), (48.0, 32.0), "never below a minimum");
    }

    #[test]
    fn several_images_go_two_to_a_row() {
        let big = Some((1600, 1200));
        let (cols, cells) = grid(&[big, big], MAX);
        assert_eq!(cols, 2);
        assert_eq!(cells, vec![(207.0, 155.0), (207.0, 155.0)]);
        let (_, cells) = grid(&[big; 7], MAX);
        assert_eq!(cells.len(), MAX_SHOWN, "the rest is +N on the last");
        let (w, h) = card_size(2, &cells);
        assert!(w <= MAX.0 + 2.0 * (PAD + 1.0) && h <= MAX.1 + CAPTION + 2.0 * (PAD + 1.0), "{w}×{h}");
        assert_eq!(grid(&[], MAX), (1, vec![]));
    }

    #[test]
    fn the_card_stays_inside_the_window_wherever_the_icon_is() {
        for window in [(1400.0, 900.0), (520.0, 800.0), (360.0, 420.0)] {
            let (cols, cells) = grid(&[Some((3000, 2000))], room(window));
            let size = card_size(cols, &cells);
            for y in [10.0, window.1 / 2.0, window.1 - 30.0] {
                for x in [10.0, window.0 - 30.0] {
                    let r = rune::anchor_rect([x, y, x + 20.0, y + 16.0], size, Side::Bottom, Align::End, TRIGGER_GAP, window);
                    assert!(r[0] >= 0.0 && r[2] <= window.0, "x {r:?} in {window:?}");
                    assert!(r[1] >= 0.0 && r[3] <= window.1, "y {r:?} in {window:?}");
                    assert!(r[3] <= y || r[1] >= y + 16.0, "beside the icon, not over it: {r:?} at {y}");
                }
            }
        }
    }
}
