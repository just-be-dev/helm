//! Every image file the app shows loads through here: artifacts, output files, document embeds,
//! review galleries, transcript images and composer images.
//!
//! Rune reads the format from the bytes, not the name, but refuses a raster over [`TEXTURE_SIDE`]
//! pixels a side (a GPU texture's limit): a full-page screenshot is often taller. Those decode
//! scaled down to fit instead, and [`Picture`](crate::artifacts::Picture) keeps the file's own
//! size next to the smaller pixels, since image comments are in the file's pixels. Anything
//! else decodes as it is (a scaled load would stop an animation).
//!
//! helmd refuses to publish what this cannot show (`src/daemon/image-check.ts`, same limits).

use std::io::{BufRead, Cursor, Seek};
use std::path::Path;
use std::sync::Arc;

use rune::image::{Image, ImageCache, ImageLimits};

/// The longest side Rune decodes to (its `MAX_SIDE`).
const TEXTURE_SIDE: u32 = 8192;
/// The largest file scaled down: JPEG's longest side, and 1 GiB decoded for the formats that do
/// not decode row by row.
const SOURCE_SIDE: u32 = 65_535;
const SOURCE_PIXELS: u64 = 268_435_456;

fn limits() -> ImageLimits {
    ImageLimits::new().with_max_source_side(SOURCE_SIDE).with_max_source_pixels(SOURCE_PIXELS).with_max_source_alloc(SOURCE_PIXELS * 4)
}

fn oversized((w, h): (u32, u32)) -> bool {
    w.max(h) > TEXTURE_SIDE
}

/// The pixel size a raster's header gives; None for an SVG or a file it cannot read.
fn header_size(r: impl BufRead + Seek) -> Option<(u32, u32)> {
    // Rune's worker catches a codec's panic on a malformed file; this runs on the UI thread.
    std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| image::ImageReader::new(r).with_guessed_format().ok()?.into_dimensions().ok())).ok()?
}

/// An image file, and its own size when it decodes scaled down. An SVG rasterizes for `size_pt`.
pub fn file(cache: &ImageCache, path: impl AsRef<Path>, size_pt: f32) -> (Image, Option<(u32, u32)>) {
    let path = path.as_ref();
    // Regular files only: opening a FIFO would block.
    let size = path.is_file().then(|| std::fs::File::open(path).ok()).flatten().and_then(|f| header_size(std::io::BufReader::new(f)));
    match size.filter(|s| oversized(*s)) {
        Some(size) => (cache.file_scaled_with_limits(path, TEXTURE_SIDE as f32, 1.0, limits()), Some(size)),
        None => (cache.file(path, size_pt, 2.0), None),
    }
}

/// An image in memory, whole (scaled down only when it must be).
pub fn bytes(cache: &ImageCache, bytes: Arc<[u8]>) -> Image {
    match header_size(Cursor::new(&bytes)).is_some_and(oversized) {
        true => cache.load_scaled_with_limits(bytes, TEXTURE_SIDE as f32, 1.0, limits()),
        false => cache.load(bytes),
    }
}

/// An image in memory as a still of at most `px` pixels a side.
pub fn thumb(cache: &ImageCache, bytes: Arc<[u8]>, px: f32) -> Image {
    cache.load_scaled_with_limits(bytes, px, 1.0, limits())
}

/// The size to say and lay out: the file's own when the pixels were scaled down (turned like
/// them: a JPEG's header does not count its EXIF rotation), else the decoded one.
pub fn shown_size(image: &Image, full: Option<(u32, u32)>) -> Option<(u32, u32)> {
    let [w, h] = image.size()?;
    Some(match full {
        Some((fw, fh)) if (fw > fh) != (w > h) => (fh, fw),
        Some(full) => full,
        None => (w, h),
    })
}

/// Why an image is not shown, once it failed.
pub fn why(image: &Image) -> Option<String> {
    let error = image.error()?;
    if image.is_not_found() {
        return Some("The image file is missing.".into());
    }
    let reason = error.to_string();
    let reason = reason.trim().trim_end_matches('.');
    Some(format!("This image can't be shown: {}.", if reason.is_empty() { "the file is damaged" } else { reason }))
}

#[cfg(test)]
mod tests {
    use image::{DynamicImage, ImageFormat, RgbImage};

    use super::*;

    fn cache() -> ImageCache {
        ImageCache::new(Arc::new(|| {}))
    }

    /// Red above, blue below.
    fn encoded(w: u32, h: u32, format: ImageFormat) -> Vec<u8> {
        let img = RgbImage::from_fn(w, h, |_, y| image::Rgb(if y < h / 2 { [200, 0, 0] } else { [0, 0, 200] }));
        let mut out = Cursor::new(Vec::new());
        DynamicImage::ImageRgb8(img).write_to(&mut out, format).unwrap();
        out.into_inner()
    }

    fn saved(name: &str, bytes: &[u8]) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("helm-image-load-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join(name);
        std::fs::write(&path, bytes).unwrap();
        path
    }

    #[test]
    fn a_page_taller_than_a_texture_is_scaled_down_and_keeps_its_own_size() {
        let c = cache();
        // The size of the artifact that read "This image cannot be decoded.".
        for (name, format) in [("tall.png", ImageFormat::Png), ("tall.jpg", ImageFormat::Jpeg), ("tall.webp", ImageFormat::WebP)] {
            let path = saved(name, &encoded(1280, 8302, format));
            assert!(c.file(&path, 0.0, 2.0).wait().is_err(), "{name}: Rune takes it now, so the scaling can go");
            let (image, full) = file(&c, &path, 0.0);
            assert_eq!(image.wait(), Ok([1263, 8192]), "{name}");
            assert_eq!(shown_size(&image, full), Some((1280, 8302)), "{name}");
            let (w, h, rgba) = image.pixels().to_rgba().unwrap();
            let last = ((w * h - 1) * 4) as usize;
            assert!(rgba[0] > 150 && rgba[last + 2] > 150, "{name}: the whole page is there");
        }
    }

    #[test]
    fn a_composer_image_that_tall_decodes_too() {
        let (c, png) = (cache(), Arc::<[u8]>::from(encoded(300, 9000, ImageFormat::Png)));
        assert_eq!(bytes(&c, png.clone()).wait(), Ok([273, 8192]));
        assert_eq!(thumb(&c, png, 120.0).wait(), Ok([4, 120]));
    }

    #[test]
    fn the_format_comes_from_the_bytes_not_the_name() {
        let c = cache();
        let path = saved("really-a.png", &encoded(40, 30, ImageFormat::Jpeg));
        let (image, full) = file(&c, &path, 0.0);
        assert_eq!((image.wait(), full), (Ok([40, 30]), None));
        let path = saved("tall-jpeg.png", &encoded(20, 9000, ImageFormat::Jpeg));
        assert_eq!(file(&c, &path, 0.0).0.wait(), Ok([18, 8192]));
    }

    #[test]
    fn a_failure_says_why() {
        let c = cache();
        let png = encoded(400, 300, ImageFormat::Png);
        let (cut, _) = file(&c, saved("cut.png", &png[..60]), 0.0);
        assert!(cut.wait().is_err());
        let said = why(&cut).unwrap();
        assert!(said.starts_with("This image can't be shown: ") && said.len() > 35, "{said}");
        let (gone, _) = file(&c, "/nowhere/x.png", 0.0);
        assert!(gone.wait().is_err());
        assert_eq!(why(&gone).as_deref(), Some("The image file is missing."));
    }

    /// Every image under `HELM_IMAGE_DIR` (only read) decodes. By hand:
    /// `HELM_IMAGE_DIR=~/.helm/agents bash ../scripts/cargo.sh cargo test every_image_on_disk -- --ignored --nocapture`
    #[test]
    #[ignore = "reads the images of a real home"]
    fn every_image_on_disk_decodes() {
        fn walk(dir: &Path, out: &mut Vec<std::path::PathBuf>) {
            for e in std::fs::read_dir(dir).into_iter().flatten().flatten() {
                let (path, kind) = (e.path(), e.file_type().unwrap());
                if kind.is_dir() {
                    walk(&path, out);
                } else if kind.is_file() && crate::artifacts::file_kind(&path.to_string_lossy()) == crate::artifacts::FileKind::Image {
                    out.push(path);
                }
            }
        }
        let mut all = Vec::new();
        walk(Path::new(&std::env::var("HELM_IMAGE_DIR").unwrap()), &mut all);
        let (mut before, mut failed) = (0, 0);
        for path in &all {
            let c = cache();
            if let Err(e) = c.file(path, 0.0, 2.0).wait() {
                before += 1;
                println!("plain load: {}: {e}", path.display());
            }
            if let Err(e) = file(&c, path, 0.0).0.wait() {
                failed += 1;
                println!("FAILED: {}: {e}", path.display());
            }
        }
        println!("{} images; a plain load fails {before}, image_load {failed}", all.len());
        assert_eq!(failed, 0);
    }
}
