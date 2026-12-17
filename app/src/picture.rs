//! Comments on an image artifact (docs/DESIGN.md "Artifacts"; the same drafts, cards, questions
//! and "Send N comments" as documents and video, `annotate.rs`).
//!
//! On the image in the panel and expanded:
//!
//! - **click:** drops a numbered pin (a point);
//! - **drag:** draws a region;
//! - either one opens the new comment's card under the image (beside it when expanded wide), with
//!   the pin's number and its place in image pixels, the Comment / Question switch and Add;
//! - **Enlarge** is its own button in the image's corner: a click is a comment now, so it cannot
//!   also open the lightbox.
//!
//! Every comment of the shown version stays drawn on the image with its number, sent ones too;
//! a press on a pin lights its card and a press on a card lights its pin. Marks are kept in the
//! image's own pixels (`ArtifactImageMark`), so they stay right at any size the image is shown.
//! A new comment sends a crop of what it points at (the region, or the surroundings of the point
//! with the point ringed) cut from the decoded pixels, which helmd attaches to the message.

use rune::{Cx, Drag, El, Phase, Tx, col, el, row, text};
use rune_kit::{IconButton, IconButtonVariant, Kit};
use serde_json::{Value, json};

use crate::artifacts::Panel;
use crate::protocol::{ArtifactComment, ArtifactImageMark, ImagePoint, ImageRegion};
use crate::state::App;
use crate::ui;

/// The image's key (the gesture surface); the Enlarge button's is [`ENLARGE_KEY`].
pub const PICTURE_KEY: &str = "artifact-picture";
pub const ENLARGE_KEY: &str = "artifact-picture-enlarge";
/// The smallest box (a fraction of the image's width and height) that is a region; less is a click.
const MIN_REGION: f32 = 0.015;
/// The side, in image pixels, of the crop around a point.
const POINT_CROP: u32 = 240;
/// Longest side of a crop sent to the agent, in pixels.
const CROP_MAX: u32 = 1280;
/// The marks' colour (sRGB, for the crop) and the overlay's.
const MARK_RGB: [u8; 3] = [255, 122, 38];
fn mark_color() -> rune::Color {
    rune::oklch(0.72, 0.19, 45.0)
}
fn question_color() -> rune::Color {
    rune::oklch(0.72, 0.13, 250.0)
}

/// Whether the panel shows an artifact image that takes comments (a plain image file does not:
/// it has no agent to answer).
pub fn takes(p: &Panel) -> bool {
    p.kind == "image" && p.got.is_some() && p.picture.as_ref().is_some_and(|pic| pic.shown().is_some())
}

/// The image comments of the shown version, in the order they were made: the pin numbers.
fn marked(p: &Panel) -> Vec<&ArtifactComment> {
    let shown = p.got.as_ref().map_or(0, |g| g.version.version);
    let mut v: Vec<&ArtifactComment> = p.notes.comments.iter().filter(|c| c.version == shown && c.image.is_some()).collect();
    v.sort_by(|a, b| a.created_at.cmp(&b.created_at));
    v
}

/// A comment's pin number on the shown version (1-based; 0 when it is not on it).
pub fn number_of(p: &Panel, id: &str) -> usize {
    marked(p).iter().position(|c| c.id == id).map_or(0, |i| i + 1)
}

/// `412, 96` / `300×180 at 40, 120`: where a mark is, in image pixels.
pub fn place(m: &ArtifactImageMark) -> String {
    match (&m.region, &m.point) {
        (Some(r), _) => format!("region {}×{} at {}, {}", r.w.round(), r.h.round(), r.x.round(), r.y.round()),
        (None, Some(pt)) => format!("point {}, {}", pt.x.round(), pt.y.round()),
        _ => "whole image".into(),
    }
}

/// A card's place line: the pin's number in a chip, then where it is.
pub fn mark_line(k: &Kit, m: &ArtifactImageMark, number: usize, muted: bool) -> El {
    let chip = el()
        .key("picture-chip")
        .size(18.0, 18.0)
        .radius(9.0)
        .fill(if muted { k.c.surface_raised_hover } else { mark_color() })
        .center()
        .child(text(number.to_string()).font(k.ty.text_xsmall).color(if muted { k.c.text_faint } else { rune::oklch(0.2, 0.0, 0.0) }));
    row().key("picture-mark-line").w_full().gap(6.0).center_y().child(chip).child(text(place(m)).font(k.ty.small).color(if muted {
        k.c.text_faint
    } else {
        k.c.text_muted
    }))
}

/// The mark as `artifact.saveComment` takes it, with the crop inline when there is one.
pub fn mark_json(m: &ArtifactImageMark, crop: Option<&[u8]>) -> Value {
    let mut v = json!({ "width": m.width, "height": m.height });
    if let Some(p) = &m.point {
        v["point"] = json!({ "x": p.x, "y": p.y });
    }
    if let Some(r) = &m.region {
        v["region"] = json!({ "x": r.x, "y": r.y, "w": r.w, "h": r.h });
    }
    if let Some(png) = crop {
        let name = if m.region.is_some() { "region.png" } else { "point.png" };
        v["crop"] = json!({ "mimeType": "image/png", "data": crate::attach::base64(png), "name": name });
    }
    v
}

/// The pixels a mark points at, as a PNG: the region, or a square around the point with the
/// point ringed. Cut from the decoded pixels the panel shows (at their own scale, so a smaller
/// stand-in still gives the right part); None when they are not there.
pub fn crop_png(p: &Panel, m: &ArtifactImageMark) -> Option<Vec<u8>> {
    let (px, _) = p.picture.as_ref()?.shown()?;
    let (w, h, rgba) = px.to_rgba()?;
    let (rgba, cw, ch) = crop_rgba(&rgba, (w, h), m)?;
    crate::markup::encode_png(cw, ch, &rgba).ok()
}

/// [`crop_png`]'s cutting: RGBA of the crop and its size. `rgba` is `size` pixels; the mark is in
/// the image's own pixels (`m.width` × `m.height`), which `size` may scale.
pub fn crop_rgba(rgba: &[u8], size: (u32, u32), m: &ArtifactImageMark) -> Option<(Vec<u8>, u32, u32)> {
    let (w, h) = size;
    if w == 0 || h == 0 || m.width == 0 || m.height == 0 || rgba.len() < (w * h * 4) as usize {
        return None;
    }
    let (sx, sy) = (w as f64 / m.width as f64, h as f64 / m.height as f64);
    // The box to cut, in `size` pixels.
    let (x0, y0, x1, y1) = match (&m.region, &m.point) {
        (Some(r), _) => (r.x * sx, r.y * sy, (r.x + r.w) * sx, (r.y + r.h) * sy),
        (None, Some(pt)) => {
            let half = POINT_CROP as f64 / 2.0;
            let (cx, cy) = (pt.x * sx, pt.y * sy);
            let (bw, bh) = ((half * 2.0 * sx).min(w as f64), (half * 2.0 * sy).min(h as f64));
            let x0 = (cx - bw / 2.0).clamp(0.0, w as f64 - bw);
            let y0 = (cy - bh / 2.0).clamp(0.0, h as f64 - bh);
            (x0, y0, x0 + bw, y0 + bh)
        }
        _ => return None,
    };
    let (x0, y0) = (x0.floor().clamp(0.0, w as f64 - 1.0) as u32, y0.floor().clamp(0.0, h as f64 - 1.0) as u32);
    let (x1, y1) = (x1.ceil().clamp(x0 as f64 + 1.0, w as f64) as u32, y1.ceil().clamp(y0 as f64 + 1.0, h as f64) as u32);
    let (cw, ch) = (x1 - x0, y1 - y0);
    let mut out = Vec::with_capacity((cw * ch * 4) as usize);
    for y in y0..y1 {
        let from = ((y * w + x0) * 4) as usize;
        out.extend_from_slice(&rgba[from..from + (cw * 4) as usize]);
    }
    if m.region.is_none()
        && let Some(pt) = &m.point
    {
        let scale = ((sx + sy) / 2.0) as f32;
        ring(&mut out, (cw, ch), [(pt.x as f32 * sx as f32) - x0 as f32, (pt.y as f32 * sy as f32) - y0 as f32], 11.0 * scale);
    }
    // Nearest-neighbour down to the longest side the agent is sent.
    let long = cw.max(ch);
    if long > CROP_MAX {
        let f = CROP_MAX as f64 / long as f64;
        let (nw, nh) = (((cw as f64 * f).round() as u32).max(1), ((ch as f64 * f).round() as u32).max(1));
        let mut small = Vec::with_capacity((nw * nh * 4) as usize);
        for y in 0..nh {
            for x in 0..nw {
                let (fx, fy) = (((x as f64 + 0.5) / f) as u32, ((y as f64 + 0.5) / f) as u32);
                let from = ((fy.min(ch - 1) * cw + fx.min(cw - 1)) * 4) as usize;
                small.extend_from_slice(&out[from..from + 4]);
            }
        }
        return Some((small, nw, nh));
    }
    Some((out, cw, ch))
}

/// A ring (orange, with a white edge for contrast on any ground) drawn into `rgba`.
fn ring(rgba: &mut [u8], size: (u32, u32), at: [f32; 2], radius: f32) {
    let (w, h) = size;
    let reach = radius + 4.0;
    for y in (at[1] - reach).floor().max(0.0) as u32..((at[1] + reach).ceil() as u32).min(h) {
        for x in (at[0] - reach).floor().max(0.0) as u32..((at[0] + reach).ceil() as u32).min(w) {
            let d = ((x as f32 + 0.5 - at[0]).powi(2) + (y as f32 + 0.5 - at[1]).powi(2)).sqrt();
            let rgb = if (d - radius).abs() <= 1.5 {
                MARK_RGB
            } else if (d - radius).abs() <= 3.0 {
                [255, 255, 255]
            } else {
                continue;
            };
            let i = ((y * w + x) * 4) as usize;
            rgba[i..i + 3].copy_from_slice(&rgb);
            rgba[i + 3] = 255;
        }
    }
}

impl App {
    /// A gesture on the image ended on `m`: the new comment's card opens on it (a composer with
    /// text in it keeps its text and is re-aimed; a composer for something else must be finished
    /// first).
    pub fn picture_anchor(&mut self, m: ArtifactImageMark) {
        let Some(p) = self.artifacts.panel.as_mut() else { return };
        let Some(version) = p.got.as_ref().map(|g| g.version.version) else { return };
        let number = marked(p).len() + 1;
        match p.notes.composer.as_mut() {
            Some(c) if c.image.is_some() && c.editing.is_none() => {
                c.image = Some(m);
                c.field.focused = true;
            }
            Some(c) if !c.field.text.trim().is_empty() => {
                p.notes.error = Some("Add or cancel the comment you are writing first.".into());
                return;
            }
            _ => {
                let mut field = rune::TextEdit::default();
                field.focused = true;
                p.notes.composer = Some(crate::annotate::Composer { version, field, image: Some(m), number, ..Default::default() });
            }
        }
        p.notes.current = None;
        p.notes.error = None;
        p.notes.sent_note = None;
    }
}

/// The mark a gesture made, in image pixels: `r` is a box as fractions of the image (`[x, y, w, h]`
/// from the top-left) or None for a click at `at`.
pub fn mark_of(size: (u32, u32), at: [f32; 2], r: Option<[f32; 4]>) -> ArtifactImageMark {
    let (w, h) = (size.0 as f64, size.1 as f64);
    let px = |v: f32, of: f64| (v as f64 * of).round().clamp(0.0, of);
    match r {
        Some([x, y, rw, rh]) => {
            let (x0, y0) = (px(x, w), px(y, h));
            let (x1, y1) = (px(x + rw, w), px(y + rh, h));
            ArtifactImageMark {
                width: size.0,
                height: size.1,
                region: Some(ImageRegion { x: x0, y: y0, w: (x1 - x0).max(1.0), h: (y1 - y0).max(1.0) }),
                ..Default::default()
            }
        }
        None => {
            ArtifactImageMark { width: size.0, height: size.1, point: Some(ImagePoint { x: px(at[0], w), y: px(at[1], h) }), ..Default::default() }
        }
    }
}

fn pin(k: &Kit, key: String, number: usize, at: [f32; 2], look: (bool, bool, bool), decorate: impl FnOnce(El) -> El) -> El {
    let (current, muted, question) = look;
    const D: f32 = 22.0;
    let fill = if question { question_color() } else { mark_color() };
    let ring = if current { rune::oklch(1.0, 0.0, 0.0) } else { rune::oklcha(1.0, 0.0, 0.0, 0.85) };
    let dot = el()
        .key(key)
        .size(D, D)
        .absolute(-D / 2.0, -D / 2.0)
        .radius(D / 2.0)
        .fill(if muted { rune::oklcha(0.72, 0.19, 45.0, 0.6) } else { fill })
        .border(if current { 3.0 } else { 2.0 }, ring)
        .center()
        .child(text(number.to_string()).font(k.ty.text_xsmall).color(rune::oklch(0.15, 0.0, 0.0)));
    // A zero-size anchor at the point, `at` being fractions of the image: the spacers take
    // percentages of the layer, so the pin follows the image's size as laid out in this very
    // frame (a pixel position from last frame's layout lags a resize and the expand toggle).
    layer(at, decorate(dot))
}

/// A full-size layer over the image holding `mark` at `at` (fractions) through percentage spacers.
fn layer(at: [f32; 2], mark: El) -> El {
    el().pin(Some(0.0), Some(0.0), Some(0.0), Some(0.0)).child(
        col()
            .w_full()
            .h_full()
            .child(el().h_frac(at[1]))
            .child(row().w_full().h(0.0).child(el().w_frac(at[0]).h(0.0)).child(el().size(0.0, 0.0).child(mark))),
    )
}

fn region_box(k: &Kit, key: String, number: usize, r: [f32; 4], current: bool, question: bool, decorate: impl FnOnce(El) -> El) -> El {
    let c = if question { question_color() } else { mark_color() };
    let badge = el()
        .size(18.0, 18.0)
        .absolute(0.0, 0.0)
        .radius(3.0)
        .fill(c)
        .center()
        .child(text(number.to_string()).font(k.ty.text_xsmall).color(rune::oklch(0.15, 0.0, 0.0)));
    let boxed = el()
        .key(key)
        .w_frac(r[2])
        .h_full()
        .radius(3.0)
        .border(if current { 3.0 } else { 2.0 }, c)
        .fill(rune::oklcha(0.72, 0.19, 45.0, if current { 0.18 } else { 0.08 }))
        .child(badge);
    el().pin(Some(0.0), Some(0.0), Some(0.0), Some(0.0)).child(
        col().w_full().h_full().child(el().h_frac(r[1])).child(row().w_full().h_frac(r[3]).child(el().w_frac(r[0]).h_full()).child(decorate(boxed))),
    )
}

/// The image with its gesture, its marks and the Enlarge button (`artifacts::picture` calls this
/// for an artifact image).
pub fn surface(s: &App, k: &Kit, _cx: &Cx<App>, p: &Panel, view: crate::attach::Viewing, max_w: f32, ratio: f32) -> El {
    let Some((px, size)) = p.picture.as_ref().and_then(|pic| pic.shown()) else { return col() };
    let enlarge = view.clone();
    let _ = s;
    let mut f = el()
        .key(PICTURE_KEY)
        .role("image")
        .label(p.title())
        .w_full()
        .max_w(max_w)
        .aspect_ratio(ratio)
        .radius(6.0)
        .clip_rounded(6.0)
        .cursor(rune::Cursor::Crosshair)
        .help("Click for a comment on a point; drag a box for a region")
        .pixels_fit(&px, rune::SurfaceFit::Fit)
        .on_drag(move |s: &mut App, d: &mut Drag, tx: &mut Tx| {
            let (w, h) = (d.w.max(1.0), d.h.max(1.0));
            let norm = |x: f32, y: f32| [(x / w).clamp(0.0, 1.0), (y / h).clamp(0.0, 1.0)];
            let [x0, y0] = norm(d.start_x, d.start_y);
            let [x1, y1] = norm(d.x, d.y);
            let Some(p) = s.artifacts.panel.as_mut() else { return };
            match d.phase {
                Phase::Down => p.picture_drag = None,
                Phase::Move => {
                    p.picture_drag = Some([x0.min(x1), y0.min(y1), (x1 - x0).abs(), (y1 - y0).abs()]);
                    tx.instant();
                }
                Phase::Up => {
                    let dragged = p.picture_drag.take();
                    if d.cancelled() {
                        return;
                    }
                    let m = match dragged.filter(|r| r[2] > MIN_REGION && r[3] > MIN_REGION) {
                        Some(r) => mark_of(size, [x1, y1], Some(r)),
                        None => mark_of(size, [x1, y1], None),
                    };
                    s.picture_anchor(m);
                }
            }
        });
    {
        let current = p.notes.current.as_deref();
        let frac = |m: &ArtifactImageMark| (m.width.max(1) as f64, m.height.max(1) as f64);
        let composing = p.notes.composer.as_ref().filter(|c| c.editing.is_none()).and_then(|c| c.image.clone().map(|m| (m, c.number)));
        let comments = marked(p);
        let all = comments
            .iter()
            .enumerate()
            .filter_map(|(i, c)| {
                Some((format!("picture-pin-{}", c.id), Some(c.id.clone()), c.image.clone()?, i + 1, c.sent_at.is_some(), c.is_question()))
            })
            .chain(composing.map(|(m, n)| ("picture-pin-new".to_string(), None, m, n, false, false)));
        for (key, id, m, number, sent, question) in all {
            let is_current =
                id.is_none() || id.as_deref() == current || p.notes.composer.as_ref().and_then(|c| c.editing.as_deref()) == id.as_deref();
            let (mw, mh) = frac(&m);
            let press = id.map(|id| move |e: El| e.cursor(rune::Cursor::Pointer).on_press(move |s: &mut App, tx: &mut Tx| s.comment_focus(&id, tx)));
            let decorate = move |e: El| match press {
                Some(f) => f(e),
                None => e,
            };
            let mark = match (&m.region, &m.point) {
                (Some(r), _) => region_box(
                    k,
                    key,
                    number,
                    [(r.x / mw) as f32, (r.y / mh) as f32, (r.w / mw) as f32, (r.h / mh) as f32],
                    is_current,
                    question,
                    decorate,
                ),
                (None, Some(pt)) => {
                    pin(k, key, number, [(pt.x / mw) as f32, (pt.y / mh) as f32], (is_current, sent && !question, question), decorate)
                }
                _ => continue,
            };
            f = f.child(mark);
        }
    }
    if let Some(r) = p.picture_drag {
        f = f.child(region_box(k, "picture-drag".into(), marked(p).len() + 1, r, true, false, |e| e));
    }
    let button = IconButton::new(&crate::fullscreen::EXPAND)
        .variant(IconButtonVariant::Ghost)
        .label(format!("Enlarge image {}", enlarge.title))
        .help(crate::lightbox::ENLARGE)
        .on_press(move |s: &mut App| s.show_image(enlarge.clone()))
        .build(k)
        .key(ENLARGE_KEY);
    f.child(
        el().key("picture-enlarge-wrap")
            .pin(None, Some(8.0), Some(8.0), None)
            .radius(8.0)
            .fill(k.alpha(k.c.surface_raised, 0.92))
            .border(1.0, k.c.border_weak)
            .child(button),
    )
}

/// What the user is told under the image.
const HINT: &str = "Click the image for a numbered pin, drag a box for a region. The corner button enlarges it.";

/// The image, its hint and the comments: what the panel shows for an artifact image.
pub fn document(s: &App, k: &Kit, cx: &Cx<App>, p: &Panel, figure: El) -> El {
    let _ = cx;
    col().key("picture-body").w_full().gap(8.0).child(figure).child(hint(k)).children(feedback(s, k, p))
}

pub fn hint(k: &Kit) -> El {
    ui::para(text(HINT).font(k.ty.text_xsmall).color(k.c.text_faint)).key("picture-hint")
}

/// The comments of an image, oldest first like a chat: the sent ones folded under "Earlier",
/// then drafts and open questions, then the new comment's card.
pub fn feedback(s: &App, k: &Kit, p: &Panel) -> Vec<El> {
    let Some(g) = &p.got else { return Vec::new() };
    let shown = g.version.version;
    let n = &p.notes;
    let mut out = Vec::new();
    let beside = |c: &&ArtifactComment| c.sent_at.is_none() || (c.is_question() && c.version == shown);
    let sent: Vec<El> = n.comments.iter().filter(|c| !beside(c)).rev().map(|cm| crate::annotate::card(s, k, n, cm, shown, "")).collect();
    out.extend(crate::annotate::earlier(k, n, sent));
    let mut open: Vec<&ArtifactComment> = n.comments.iter().filter(beside).collect();
    open.sort_by(|a, b| a.created_at.cmp(&b.created_at));
    out.extend(open.into_iter().map(|cm| crate::annotate::card(s, k, n, cm, shown, "")));
    if let Some(c) = n.composer.as_ref().filter(|c| c.editing.is_none() && c.image.is_some()) {
        out.push(crate::annotate::new_card(k, c, crate::annotate::NEW_KEY));
    }
    out
}

#[cfg(test)]
mod tests;
