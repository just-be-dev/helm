//! Copy and Share for a picture: the large view (`lightbox.rs`), the image artifact panel's
//! header and the images a document embeds (`doc_images.rs`).
//!
//! Both go through Rune, so the app needs no pasteboard code of its own:
//! - **Copy** is `Tx::copy_rich` with the image (PNG, plus TIFF for apps that take only that,
//!   written by Rune's macOS clipboard) and, when it has one, the file's URL, so it pastes as a
//!   picture into Messages, Slack or Notes and as a file into Finder.
//! - **Share** is `Tx::share`: macOS's `NSSharingServicePicker`, anchored to the button (or the
//!   point right-clicked). It needs the file; an image without one only copies.
//!
//! A right-click on any of these images opens the same two as a menu.

use rune::{ClipboardContent, ClipboardImage, El, Icon, Pixels, PopupItem, PopupMenu, Share, Tx};
use rune_kit::{IconButton, Kit, glyphs};

use crate::notice::Notice;
use crate::state::App;

/// macOS's share glyph: a box with an arrow out of its top.
pub static SHARE: Icon = Icon {
    name: "helm-share",
    view: 16.0,
    body: r#"<path d="M5.5 6H4.5C3.95 6 3.5 6.45 3.5 7V12.5C3.5 13.05 3.95 13.5 4.5 13.5H11.5C12.05 13.5 12.5 13.05 12.5 12.5V7C12.5 6.45 12.05 6 11.5 6H10.5M8 9.5V2.5M5.75 4.5L8 2.25L10.25 4.5" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
};

const COPY_ID: &str = "copy-image";
const SHARE_ID: &str = "share-image";

/// What the clipboard gets for a picture: the file's own PNG when it is one (no re-encode, its
/// colour profile kept), else the pixels shown, encoded; and the file's URL when it has one.
/// `None` when there is neither.
pub fn clipboard(pixels: &Pixels, path: Option<&str>) -> Option<ClipboardContent> {
    let file = path.filter(|p| std::path::Path::new(p).is_file());
    let png = file.and_then(|p| std::fs::read(p).ok()).filter(|b| b.starts_with(b"\x89PNG\r\n\x1a\n"));
    let image = png.and_then(ClipboardImage::from_png).or_else(|| {
        let (w, h, rgba) = pixels.to_rgba()?;
        ClipboardImage::from_rgba(w, h, &rgba)
    });
    let mut content = ClipboardContent::default();
    let mut any = false;
    if let Some(image) = image {
        content = content.with_image(image);
        any = true;
    }
    if let Some(p) = file {
        content = content.with_files([std::path::PathBuf::from(p)]);
        any = true;
    }
    any.then_some(content)
}

/// Copy the picture, and say so.
pub fn copy(s: &mut App, tx: &mut Tx, pixels: &Pixels, path: Option<&str>) {
    match clipboard(pixels, path) {
        Some(content) => {
            tx.copy_rich(content);
            s.set_notice(Notice::success("Image copied."));
        }
        None => s.set_notice(Notice::error("Couldn't copy the image: it hasn't loaded.")),
    }
}

/// The share sheet for the picture's file, beside `anchor`.
pub fn share(tx: &mut Tx, title: &str, path: &str, anchor: impl Into<rune::PopupAnchor>) {
    let share = Share::new().title(title.to_string()).file(path.to_string());
    tx.share(share, anchor, |s: &mut App, result, _| {
        if let Err(e) = result
            && !matches!(e, rune::ShareError::Busy)
        {
            s.set_notice(Notice::error(format!("Couldn't share the image: {e}")));
        }
    });
}

/// The Copy and Share icon buttons, keyed `<key>-copy` and `<key>-share` (Share only with a file).
pub fn buttons(k: &Kit, key: &str, title: &str, pixels: &Pixels, path: Option<&str>) -> Vec<El> {
    let (px, file) = (pixels.clone(), path.map(str::to_string));
    let mut v = vec![
        crate::feed::icon_action(&glyphs::COPY, "Copy image", "Copy image (⌘C)")
            .on_press(move |s: &mut App, tx: &mut Tx| copy(s, tx, &px, file.as_deref()))
            .build(k)
            .key(format!("{key}-copy")),
    ];
    if let Some(path) = path.map(str::to_string) {
        let (title, anchor) = (title.to_string(), format!("{key}-share"));
        v.push(
            IconButton::new(&SHARE)
                .variant(rune_kit::IconButtonVariant::GhostMuted)
                .control_size(rune_kit::ControlSize::Small)
                .label("Share image")
                .help("Share…")
                .on_press(move |_: &mut App, tx: &mut Tx| share(tx, &title, &path, anchor.clone()))
                .build(k)
                .key(format!("{key}-share")),
        );
    }
    v
}

/// A right-click on `el` offers Copy Image and Share….
pub fn with_menu(el: El, title: String, pixels: Pixels, path: Option<String>) -> El {
    el.on_secondary_press(move |_: &mut App, press: rune::PointerPress, tx: &mut Tx| {
        let mut menu = PopupMenu::new().item(PopupItem::new(COPY_ID, "Copy Image").symbol("doc.on.doc"));
        if path.is_some() {
            menu = menu.item(PopupItem::new(SHARE_ID, "Share…").symbol("square.and.arrow.up"));
        }
        let (title, pixels, path) = (title.clone(), pixels.clone(), path.clone());
        let at = press;
        tx.popup_menu(menu, press, move |s: &mut App, picked, tx| match picked {
            Some(COPY_ID) => copy(s, tx, &pixels, path.as_deref()),
            Some(SHARE_ID) => {
                if let Some(p) = &path {
                    share(tx, &title, p, at);
                }
            }
            _ => {}
        });
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_picture_without_a_file_copies_its_pixels() {
        let px = crate::attach::sample_pixels(4, 3, [0, 0, 0], [255, 255, 255]);
        let c = clipboard(&px, None).expect("something to copy");
        assert_eq!(c.image().map(ClipboardImage::size), Some((4, 3)));
        assert!(c.files().is_empty());
        let c = clipboard(&px, Some("/no/such/file.png")).expect("the pixels still");
        assert!(c.files().is_empty(), "a missing file is not offered");
    }
}
