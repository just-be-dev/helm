//! `:::gallery side-by-side` blocks in a guide's markdown (overview, a group's why): before/after
//! screenshots in one row, each with its caption and the one sentence on what to look at. helmd
//! copied the images into the review at submit (`src/daemon/review/gallery.ts`) and serves their
//! paths in `ReviewGetResult.assets`; the review decodes them in the image cache as it shows a
//! version ([`App::review_load_gallery`]). A click opens one in the lightbox. A `none` side (a
//! scene new on the branch has no before) is a quiet box of the same shape, and so is a side the
//! version has no asset for ("Screenshot missing"): a block is never drawn as raw Markdown.
//!
//! ```md
//! :::gallery side-by-side [The group page]
//! ![Before: the why is text only](before/review-group-dark.png "No pictures under the why")
//! ![After: the gallery under the why](after/review-group-dark.png "Both shots in one row")
//! :::
//! ```

use std::collections::HashMap;

use rune::{El, col, el, row, text};
use rune_kit::Kit;

use crate::artifacts::Picture;
use crate::state::App;
use crate::ui;

/// The `src` of a missing side.
pub const NONE: &str = "none";

/// What a side reads when the version has no image for it.
pub const MISSING: &str = "Screenshot missing";

/// The widest an image is drawn in the row (a click shows it whole).
const CELL_MAX_W: f32 = 520.0;

/// Width over height of a box with no picture to take it from.
const RATIO: f32 = 1.6;

#[derive(Clone, Debug, PartialEq)]
pub struct Item {
    pub caption: String,
    pub src: String,
    /// What to look at (the image's title).
    pub look: String,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Gallery {
    pub title: Option<String>,
    pub items: Vec<Item>,
}

/// The gallery images of the version on screen, by `src` as written.
#[derive(Clone, Default)]
pub struct Images(pub HashMap<String, Picture>);

impl std::fmt::Debug for Images {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_list().entries(self.0.keys()).finish()
    }
}

/// The line opens a gallery: its title, if any.
pub fn opens(line: &str) -> Option<Option<String>> {
    let t = line.strip_prefix("   ").or_else(|| line.strip_prefix("  ")).or_else(|| line.strip_prefix(' ')).unwrap_or(line);
    let rest = t.strip_prefix(":::")?.trim_start().strip_prefix("gallery")?;
    if rest.chars().next().is_some_and(|c| c.is_alphanumeric() || c == '_') {
        return None;
    }
    let title = rest.find('[').and_then(|a| rest[a + 1..].rfind(']').map(|b| rest[a + 1..a + 1 + b].trim().to_string()));
    Some(title.filter(|t| !t.is_empty()))
}

pub fn closes(line: &str) -> bool {
    line.trim() == ":::"
}

/// One image line: `![caption](src "what to look at")`.
pub fn parse_item(line: &str) -> Option<Item> {
    let t = line.trim();
    let rest = t.strip_prefix("![")?;
    let close = rest.find("](")?;
    let caption = rest[..close].trim().to_string();
    let inner = rest[close + 2..].strip_suffix(')')?.trim();
    let (src, after) = match inner.strip_prefix('<') {
        Some(r) => {
            let e = r.find('>')?;
            (r[..e].to_string(), r[e + 1..].trim())
        }
        None => match inner.find(char::is_whitespace) {
            Some(i) => (inner[..i].to_string(), inner[i..].trim()),
            None => (inner.to_string(), ""),
        },
    };
    let look = after.strip_prefix('"').and_then(|a| a.strip_suffix('"')).unwrap_or(after).trim().to_string();
    Some(Item { caption, src: src.trim().to_string(), look })
}

impl App {
    /// Decode the gallery images of the version on screen (`ReviewGetResult.assets`).
    pub(crate) fn review_load_gallery(&mut self) {
        let Some(cache) = self.media.cache.as_ref() else { return };
        let Some(r) = self.review.as_mut() else { return };
        let Some(got) = r.got.as_ref() else { return };
        let mut images = HashMap::new();
        for (src, path) in &got.assets {
            let keep = r.gallery.0.get(src).filter(|p| matches!(p, Picture::Image(i, _) if i.error().is_none())).cloned();
            images.insert(src.clone(), keep.unwrap_or_else(|| Picture::file(cache, path, 0.0)));
        }
        r.gallery = Images(images);
    }
}

/// A gallery drawn: its title, then its images side by side; `key` keys it.
pub fn view(s: &App, k: &Kit, g: &Gallery, key: &str) -> El {
    let r = s.review.as_ref();
    let images = r.map(|r| &r.gallery.0);
    let paths = r.and_then(|r| r.got.as_ref()).map(|got| &got.assets);
    let shown = |src: &str| images.and_then(|m| m.get(src)).and_then(Picture::shown);
    // Every box takes the first picture's shape, so the row lines up.
    let ratio = g.items.iter().find_map(|i| shown(&i.src)).map_or(RATIO, |(_, (w, h))| w.max(1) as f32 / h.max(1) as f32);
    let mut cells = row().key(format!("{key}-row")).w_full().gap(10.0);
    for (i, item) in g.items.iter().enumerate() {
        let ik = format!("{key}-item-{i}");
        let frame = el().key(format!("{ik}-image")).w_full().aspect_ratio(ratio).radius(6.0).border(1.0, k.c.border_weak);
        let failed = images.and_then(|m| m.get(&item.src)).and_then(Picture::failed);
        let picture = match shown(&item.src) {
            Some((px, (w, h))) => {
                let title = crate::attach::describe(Some(&item.caption), Some((w, h)));
                let path = paths.and_then(|p| p.get(&item.src)).cloned();
                let viewing = crate::attach::Viewing { title: title.clone(), pixels: px.clone(), size: Some((w, h)), path: path.clone() };
                crate::image_actions::with_menu(frame, title.clone(), px.clone(), path)
                    .role("button")
                    .label(format!("Enlarge image {title}"))
                    .focusable(true)
                    .cursor(rune::Cursor::Pointer)
                    .help(crate::lightbox::ENLARGE)
                    .on_press(move |s: &mut App| s.show_image(viewing.clone()))
                    .pixels_fit(&px, rune::SurfaceFit::Fit)
            }
            None => {
                // No asset for it: a guide stored before helmd copied images, or a file gone.
                let label = if item.src == NONE {
                    "New on the branch".to_string()
                } else if let Some(why) = failed {
                    why
                } else if paths.is_none_or(|p| !p.contains_key(&item.src)) {
                    MISSING.to_string()
                } else {
                    "Loading…".to_string()
                };
                frame.fill(k.c.surface_weak).center().padding(8.0).child(ui::para(text(label).font(k.ty.small).color(k.c.text_faint)))
            }
        };
        let mut cell = col().key(ik).grow(1.0).min_w(0.0).max_w(CELL_MAX_W).gap(4.0).child(picture);
        if !item.caption.is_empty() {
            cell = cell.child(ui::para(text(item.caption.clone()).font(k.ty.small_medium).color(k.c.text_strong)));
        }
        if !item.look.is_empty() {
            cell = cell.child(ui::para(text(item.look.clone()).font(k.ty.small).color(k.c.text_muted)));
        }
        cells = cells.child(cell);
    }
    let mut c = col().key(key.to_string()).w_full().gap(6.0);
    if let Some(t) = &g.title {
        c = c.child(ui::para(text(t.clone()).font(k.ty.small_medium).color(k.c.text_muted)));
    }
    c.child(cells)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_the_opening_line_and_its_title() {
        assert_eq!(opens(":::gallery side-by-side [The group page]"), Some(Some("The group page".into())));
        assert_eq!(opens("::: gallery side-by-side"), Some(None));
        assert_eq!(opens(":::galleryx"), None);
        assert_eq!(opens(":::note"), None);
        assert!(closes(" ::: "));
    }

    #[test]
    fn reads_caption_src_and_what_to_look_at() {
        assert_eq!(
            parse_item(r#"![Before: text](before/a-dark.png "No pictures")"#),
            Some(Item { caption: "Before: text".into(), src: "before/a-dark.png".into(), look: "No pictures".into() })
        );
        assert_eq!(
            parse_item(r#"![After](<after/a b.png> "Two")"#),
            Some(Item { caption: "After".into(), src: "after/a b.png".into(), look: "Two".into() })
        );
        assert_eq!(parse_item("![x](none)").map(|i| i.src), Some("none".into()));
        assert_eq!(parse_item("not an image"), None);
    }
}
