//! Images embedded in a markdown artifact (`![alt](src)`), drawn inline in the panel:
//!
//! - `helm://artifact/<agentId>/<id>` (`?v=<n>` pins a version, else the latest): an image or
//!   SVG artifact, through `artifact.get`;
//! - a relative path (`shots/x.png`) to an image next to the document the publisher wrote,
//!   through `artifact.resolveLink` (the same guard as relative links, `doc_links.rs`).
//!
//! helmd gives the file's path (a Drive on another machine: its holder's copy, fetched into
//! `~/.helm/cache/remote/` first, which can take a few seconds); the image cache reads and
//! decodes it off the UI thread. While helmd looks a source up, its box reads "Loading". Each
//! picture fits the column, keeping its aspect ratio, and opens in the lightbox on a click. An
//! image that does not load (any other source, a missing or non-image artifact, a headless run)
//! or is still decoding shows a placeholder: a quiet box with an image icon and its alt text,
//! never Chromium's broken-image glyph. Rune's Markdown only lets an app restyle images it has a
//! picture for, so those get a tiny shared [`placeholder`] picture that `image_frame` replaces.

use std::collections::{HashMap, HashSet};

use rune::image::{Image, ImageCache};
use rune::{El, row, text};
use rune_kit::{Kit, Markdown, MissingImage, Spinner, glyphs};
use serde_json::json;

use crate::artifacts::{FileKind, Panel, Target, file_kind, parse_link};
use crate::doc_links::{is_relative, panel_on, resolve_params};
use crate::protocol::{ArtifactGetResult, ArtifactResolveLinkResult};
use crate::state::App;

/// Images looked up when a document opens, at most.
const LOAD_MAX: usize = 40;
/// Points an SVG is rasterized for: the widest a panel column gets.
const SVG_PT: f32 = 960.0;

/// A loaded embed: the picture and its file (for the lightbox's "Open in Preview").
#[derive(Clone)]
pub struct Embed {
    pub image: Image,
    /// The file's own size when it decoded scaled down (`image_load.rs`).
    pub full: Option<(u32, u32)>,
    pub path: String,
}

/// Embeds by source as written in the document; one that did not load has no entry.
pub type Embeds = HashMap<String, Embed>;

/// Sources helmd is still looking up (or fetching from another machine).
pub type Loading = HashSet<String>;

/// The image sources in a Markdown text (`![alt](src)`, `![alt](<src> "title")`), in order,
/// each once.
pub fn image_srcs(md: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    let mut rest = md;
    while let Some(i) = rest.find("![") {
        rest = &rest[i + 2..];
        let Some(close) = rest.find("](") else { break };
        // Alt text stays on one line; a `]` without `(` is not an image.
        if rest[..close].contains('\n') {
            continue;
        }
        rest = &rest[close + 2..];
        let dest = match rest.strip_prefix('<') {
            Some(r) => r.split_once('>').map_or("", |(d, _)| d),
            None => rest.split([')', ' ', '\n']).next().unwrap_or(""),
        };
        if !dest.is_empty() && !out.iter().any(|d| d == dest) {
            out.push(dest.to_string());
        }
    }
    out
}

thread_local! {
    // Its own cache, so headless runs (no app cache) have it too; kept for the worker's sake.
    static PLACEHOLDER: (ImageCache, Image) = {
        let cache = ImageCache::new(std::sync::Arc::new(|| {}));
        let image = cache.svg(&br#"<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>"#[..], 1.0, 1.0);
        let _ = image.wait();
        (cache, image)
    };
}

/// The picture standing in for an image without one, replaced by [`missing`] when drawn.
fn placeholder() -> Image {
    PLACEHOLDER.with(|(_, i)| i.clone())
}

/// An image that is not shown: its alt text in a quiet box with an image icon, or with a spinner
/// and "Loading" while helmd looks it up.
fn missing(k: &Kit, alt: &str, loading: bool) -> El {
    let alt = if alt.trim().is_empty() { "Image" } else { alt };
    let (label, icon) = if loading {
        (format!("Loading {alt}…"), Spinner::new().size(14.0).color(k.c.icon_muted).build(k))
    } else {
        (alt.to_string(), rune::icon(&glyphs::FILE_IMAGE, 14.0).color(k.c.icon_muted).a11y_hidden())
    };
    row()
        .role("image")
        .label(label.clone())
        .w_full()
        .gap(8.0)
        .px(12.0)
        .py(10.0)
        .center_y()
        .radius(6.0)
        .fill(k.c.surface_raised_base)
        .border(1.0, k.c.border_weak)
        .child(icon)
        .child(crate::ui::para(text(label).font(k.ty.small).color(k.c.text_muted)).shrink())
}

/// Markdown with the panel's embeds wired in: loaded pictures inline (a click enlarges them),
/// a placeholder with the alt text for the rest.
pub fn wire(md: Markdown, p: &Panel, k: &Kit) -> Markdown {
    let (shown, paths, loading, k) = (p.images.clone(), p.images.clone(), p.images_loading.clone(), k.clone());
    let ready = |i: &Image| i.is_ready() && i.error().is_none();
    let images = move |src: &str| Some(shown.get(src).map(|e| e.image.clone()).filter(ready).unwrap_or_else(placeholder));
    md.missing_image(MissingImage::AltText).images(images).image_frame(move |el: El, f| {
        if f.image.id() == placeholder().id() {
            let why = paths.get(f.src).and_then(|e| crate::image_load::why(&e.image));
            return match why {
                Some(why) if f.alt.trim().is_empty() => missing(&k, &why, false),
                Some(why) => missing(&k, &format!("{}: {why}", f.alt), false),
                None => missing(&k, f.alt, loading.contains(f.src)),
            };
        }
        let size = crate::image_load::shown_size(f.image, paths.get(f.src).and_then(|e| e.full));
        let title = crate::attach::describe(Some(if f.alt.is_empty() { "Image" } else { f.alt }), size);
        let viewing =
            crate::attach::Viewing { title: title.clone(), pixels: f.image.pixels().clone(), size, path: paths.get(f.src).map(|e| e.path.clone()) };
        // A right-click copies or shares it (`image_actions.rs`).
        let el = crate::image_actions::with_menu(el, title.clone(), viewing.pixels.clone(), viewing.path.clone());
        el.role("button")
            .label(format!("Enlarge image {title}"))
            .focusable(true)
            .cursor(rune::Cursor::Pointer)
            .help(crate::lightbox::ENLARGE)
            .on_press(move |s: &mut App| s.show_image(viewing.clone()))
    })
}

impl App {
    /// Load a document's embedded images as it opens (see the module docs).
    pub(crate) fn load_doc_images(&mut self, target: &Target, src: &str) {
        if self.media.cache.is_none() {
            return;
        }
        for href in image_srcs(src).into_iter().take(LOAD_MAX) {
            let (doc, href) = (target.clone(), href.trim().to_string());
            let (artifact, relative) = (parse_link(&href), is_relative(&href));
            if (artifact.is_some() || relative)
                && let Some(p) = panel_on(self, target)
            {
                p.images_loading.insert(href.clone());
            }
            if let Some(t) = artifact {
                let mut params = json!({ "agentId": t.agent_id, "id": t.id });
                if let Some(v) = t.version {
                    params["version"] = json!(v);
                }
                self.call_public("artifact.get", params, move |s, _, reply| {
                    s.done_loading(&doc, &href);
                    let Ok(v) = reply else { return };
                    let got: ArtifactGetResult = serde_json::from_value(v).unwrap_or_default();
                    s.artifacts.remember(got.artifact.clone());
                    if matches!(got.version.kind.as_str(), "image" | "svg") {
                        s.show_embed(&doc, href, got.path);
                    }
                });
            } else if relative {
                self.call_public("artifact.resolveLink", resolve_params(target, &href), move |s, _, reply| {
                    s.done_loading(&doc, &href);
                    let Ok(v) = reply else { return };
                    let r: ArtifactResolveLinkResult = serde_json::from_value(v).unwrap_or_default();
                    if r.kind == "file" && matches!(file_kind(&r.path), FileKind::Image | FileKind::Svg) {
                        s.show_embed(&doc, href, r.path);
                    }
                });
            }
        }
    }

    /// helmd answered for `href` (a path, or why not): no longer "Loading".
    fn done_loading(&mut self, doc: &Target, href: &str) {
        if let Some(p) = panel_on(self, doc) {
            p.images_loading.remove(href);
        }
    }

    /// An embed's file, decoding in the image cache, for the panel when it still shows `doc`.
    fn show_embed(&mut self, doc: &Target, href: String, path: String) {
        let Some(cache) = self.media.cache.as_ref() else { return };
        let (image, full) = crate::image_load::file(cache, &path, SVG_PT);
        if let Some(p) = panel_on(self, doc) {
            p.images.insert(href, Embed { image, full, path });
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_image_sources_once_in_order() {
        let md = "![Before](helm://artifact/helm/before)\n\n[Open image](helm://artifact/helm/before)\n\
                  ![a](shots/a.png \"A\") and ![b](<shots/b c.png>) ![Before again](helm://artifact/helm/before)\n\
                  [not ![an image]\n](x.png) ![](helm://artifact/helm/after?v=2)";
        assert_eq!(image_srcs(md), ["helm://artifact/helm/before", "shots/a.png", "shots/b c.png", "helm://artifact/helm/after?v=2"]);
    }

    #[test]
    fn a_document_without_images_has_none() {
        assert!(image_srcs("[link](helm://artifact/helm/x) and `![code]` text").is_empty());
    }
}
