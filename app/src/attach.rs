//! Images in the Orchestrator chat (docs/DESIGN.md "Images"): what the composer holds before sending
//! (`Attachments`: pasted with ⌘V or dropped files, shown as removable thumbnails above the field)
//! and the images of transcript messages (`Media`: read from helmd's attachment store, drawn as
//! thumbnails that open larger).
//!
//! helmd checks the images again (type by content, `attachments` limits in config.json); the
//! limits here are its defaults, so the composer refuses what helmd would.

use std::cell::RefCell;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use rune::Pixels;
use rune::image::{Image, ImageCache};
use serde_json::{Value, json};

use crate::protocol::ImageRef;

/// Images per message (helmd's `attachments.maxImages` default).
pub const MAX_IMAGES: usize = 8;
/// Bytes of one image (`attachments.maxImageBytes`).
pub const MAX_IMAGE_BYTES: usize = 10 * 1024 * 1024;
/// Bytes of all images of a message (`attachments.maxTotalBytes`).
pub const MAX_TOTAL_BYTES: usize = 24 * 1024 * 1024;
/// File extensions the composer takes.
pub const EXTENSIONS: &[&str] = &["png", "jpg", "jpeg", "gif", "webp"];
/// File extensions converted to JPEG before they are attached (iPhone photos): the models take
/// no HEIC.
pub const CONVERT_EXTENSIONS: &[&str] = &["heic", "heif"];
/// Long side of a converted photo, in pixels.
pub const MAX_CONVERTED_SIDE: u32 = 2048;
/// Side of a composer thumbnail, in points.
pub const THUMB: f32 = 56.0;

/// The image type by its first bytes (PNG, JPEG, GIF, WebP), as helmd decides it.
pub fn sniff(bytes: &[u8]) -> Option<&'static str> {
    if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        Some("image/png")
    } else if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        Some("image/gif")
    } else if bytes.len() >= 12 && &bytes[..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        Some("image/webp")
    } else if bytes.starts_with(&[0xff, 0xd8, 0xff]) {
        Some("image/jpeg")
    } else {
        None
    }
}

/// The stored file's extension for a type (helmd's `IMAGE_EXTENSIONS`).
pub fn extension(mime: &str) -> &'static str {
    match mime {
        "image/png" => "png",
        "image/jpeg" => "jpg",
        "image/gif" => "gif",
        "image/webp" => "webp",
        _ => "bin",
    }
}

/// Standard base64 with padding (what helmd's `data` takes).
pub fn base64(bytes: &[u8]) -> String {
    const ABC: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let n = (u32::from(chunk[0]) << 16) | (u32::from(*chunk.get(1).unwrap_or(&0)) << 8) | u32::from(*chunk.get(2).unwrap_or(&0));
        out.push(ABC[(n >> 18) as usize & 63] as char);
        out.push(ABC[(n >> 12) as usize & 63] as char);
        out.push(if chunk.len() > 1 { ABC[(n >> 6) as usize & 63] as char } else { '=' });
        out.push(if chunk.len() > 2 { ABC[n as usize & 63] as char } else { '=' });
    }
    out
}

fn megabytes(bytes: usize) -> String {
    format!("{:.0} MB", bytes as f64 / (1024.0 * 1024.0))
}

/// "1.2 MB", "340 KB".
pub fn size_label(bytes: usize) -> String {
    if bytes >= 1024 * 1024 { format!("{:.1} MB", bytes as f64 / (1024.0 * 1024.0)) } else { format!("{} KB", bytes.div_ceil(1024)) }
}

/// Whether a file is a HEIC/HEIF photo to convert ([`convert_heic`]) instead of attaching as is.
pub fn needs_conversion(path: &Path) -> bool {
    let ext = path.extension().and_then(|e| e.to_str()).unwrap_or("").to_ascii_lowercase();
    CONVERT_EXTENSIONS.contains(&ext.as_str())
}

/// A HEIC/HEIF photo as a JPEG: decoded by ImageIO (`sips`), turned upright by its EXIF
/// orientation, scaled to [`MAX_CONVERTED_SIDE`] on the long side. Returns the JPEG and its
/// pixel size. Slow (a few hundred ms): call it off the UI thread.
pub fn convert_heic(path: &Path) -> Result<(Vec<u8>, (u32, u32)), String> {
    use image::{ImageDecoder, ImageEncoder};
    let name = path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_else(|| "image".into());
    let fail = |why: String| format!("Could not convert {name}: {why}");
    static N: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let n = N.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let tmp = std::env::temp_dir().join(format!("helm-heic-{}-{n}.jpg", std::process::id()));
    let out = std::process::Command::new("sips")
        .args(["-s", "format", "jpeg", "-Z", &MAX_CONVERTED_SIDE.to_string()])
        .arg(path)
        .arg("--out")
        .arg(&tmp)
        .output()
        .map_err(|e| fail(e.to_string()))?;
    let jpeg = std::fs::read(&tmp);
    let _ = std::fs::remove_file(&tmp);
    if !out.status.success() {
        let err = String::from_utf8_lossy(&out.stderr).trim().to_string();
        return Err(fail(if err.is_empty() { "not a readable image".into() } else { err }));
    }
    let jpeg = jpeg.map_err(|e| fail(e.to_string()))?;
    let mut decoder = image::codecs::jpeg::JpegDecoder::new(std::io::Cursor::new(&jpeg)).map_err(|e| fail(e.to_string()))?;
    let orientation = decoder.orientation().unwrap_or(image::metadata::Orientation::NoTransforms);
    let mut img = image::DynamicImage::from_decoder(decoder).map_err(|e| fail(e.to_string()))?;
    img.apply_orientation(orientation);
    let img = img.into_rgb8();
    let (w, h) = img.dimensions();
    let mut bytes = Vec::new();
    image::codecs::jpeg::JpegEncoder::new_with_quality(&mut bytes, 85)
        .write_image(img.as_raw(), w, h, image::ExtendedColorType::Rgb8)
        .map_err(|e| fail(e.to_string()))?;
    Ok((bytes, (w, h)))
}

/// The attachment name of a converted photo: `IMG_1.HEIC` → `IMG_1.jpg`.
pub fn converted_name(path: &Path) -> String {
    let stem = path.file_stem().map(|n| n.to_string_lossy().into_owned()).unwrap_or_else(|| "image".into());
    format!("{stem}.jpg")
}

/// One image waiting in the composer.
pub struct Attachment {
    /// Stable key for the view (thumbnails, the remove button).
    pub key: u64,
    pub name: String,
    pub mime: &'static str,
    pub bytes: Arc<[u8]>,
    /// Pixel size, when known (a pasted image's header, or once decoded).
    pub size: Option<(u32, u32)>,
    /// What the thumbnail draws (filled when the image decodes).
    pub thumb: Pixels,
    /// Keeps the decoded thumbnail in the cache.
    image: Option<Image>,
}

impl Attachment {
    /// The pixel size: as given, else from the decoded thumbnail's source.
    pub fn pixel_size(&self) -> Option<(u32, u32)> {
        self.size.or_else(|| self.image.as_ref().and_then(|i| i.intrinsic_size()).map(|[w, h]| (w as u32, h as u32)))
    }
}

/// The images the composer holds until they are sent.
#[derive(Default)]
pub struct Attachments {
    pub items: Vec<Attachment>,
    next: u64,
    /// Why the last image was not added (too many, too large, not an image), shown above the field.
    pub error: Option<String>,
}

impl Attachments {
    pub fn is_empty(&self) -> bool {
        self.items.is_empty()
    }

    pub fn len(&self) -> usize {
        self.items.len()
    }

    fn total_bytes(&self) -> usize {
        self.items.iter().map(|a| a.bytes.len()).sum()
    }

    /// Add an image. Refused (with the reason in `error`, and returned) when it is no PNG, JPEG,
    /// GIF or WebP, or it would pass a limit. `images` decodes the thumbnail (none in tests).
    pub fn add(&mut self, name: &str, bytes: Arc<[u8]>, size: Option<(u32, u32)>, images: Option<&ImageCache>) -> Result<u64, String> {
        let result = self.check(name, &bytes);
        let mime = match result {
            Ok(mime) => mime,
            Err(e) => {
                self.error = Some(e.clone());
                return Err(e);
            }
        };
        let (thumb, image) = match images {
            Some(cache) => {
                let image = crate::image_load::thumb(cache, bytes.clone(), THUMB * 4.0);
                (image.pixels().clone(), Some(image))
            }
            None => (Pixels::new(), None),
        };
        self.next += 1;
        let key = self.next;
        self.items.push(Attachment { key, name: name.to_string(), mime, bytes, size, thumb, image });
        self.error = None;
        Ok(key)
    }

    fn check(&self, name: &str, bytes: &[u8]) -> Result<&'static str, String> {
        let mime = sniff(bytes).ok_or_else(|| format!("{name} is not a PNG, JPEG, GIF or WebP image"))?;
        if self.items.len() >= MAX_IMAGES {
            return Err(format!("A message can carry {MAX_IMAGES} images at most"));
        }
        if bytes.len() > MAX_IMAGE_BYTES {
            return Err(format!("{name} is {}; an image can have {} at most", size_label(bytes.len()), megabytes(MAX_IMAGE_BYTES)));
        }
        if self.total_bytes() + bytes.len() > MAX_TOTAL_BYTES {
            return Err(format!("The images would pass {} together", megabytes(MAX_TOTAL_BYTES)));
        }
        Ok(mime)
    }

    /// Add an image file (a drop, or files pasted from Finder). Files that are no image are refused.
    pub fn add_file(&mut self, path: &Path, images: Option<&ImageCache>) -> Result<u64, String> {
        let name = path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_else(|| "image".into());
        let ext = path.extension().and_then(|e| e.to_str()).unwrap_or("").to_ascii_lowercase();
        if !EXTENSIONS.contains(&ext.as_str()) {
            let e = format!("{name} is not a PNG, JPEG, GIF or WebP image");
            self.error = Some(e.clone());
            return Err(e);
        }
        match std::fs::metadata(path) {
            Ok(m) if m.len() as usize > MAX_IMAGE_BYTES => {
                let e = format!("{name} is {}; an image can have {} at most", size_label(m.len() as usize), megabytes(MAX_IMAGE_BYTES));
                self.error = Some(e.clone());
                return Err(e);
            }
            Err(err) => {
                let e = format!("Could not read {name}: {err}");
                self.error = Some(e.clone());
                return Err(e);
            }
            Ok(_) => {}
        }
        match std::fs::read(path) {
            Ok(bytes) => self.add(&name, bytes.into(), None, images),
            Err(err) => {
                let e = format!("Could not read {name}: {err}");
                self.error = Some(e.clone());
                Err(e)
            }
        }
    }

    /// Record why an image was not added (shown above the field).
    pub fn fail(&mut self, e: String) {
        self.error = Some(e);
    }

    pub fn remove(&mut self, key: u64) {
        self.items.retain(|a| a.key != key);
        self.error = None;
    }

    /// Take the images for sending (the composer is empty after).
    pub fn take(&mut self) -> Vec<Attachment> {
        self.error = None;
        std::mem::take(&mut self.items)
    }

    /// Put images back (a send failed), before any added meanwhile.
    pub fn restore(&mut self, mut items: Vec<Attachment>) {
        items.append(&mut self.items);
        self.items = items;
    }

    /// A sample thumbnail (headless scenes).
    pub fn push_sample(&mut self, name: &str, size: (u32, u32), bytes: usize, thumb: Pixels) {
        self.next += 1;
        let mut data = b"\x89PNG\r\n\x1a\n".to_vec();
        data.resize(bytes.max(8), 0);
        let bytes: Arc<[u8]> = data.into();
        self.items.push(Attachment { key: self.next, name: name.into(), mime: "image/png", bytes, size: Some(size), thumb, image: None });
    }
}

/// `dispatch.send`'s `images`: `{ mimeType, data, name }` each.
pub fn params(items: &[Attachment]) -> Vec<Value> {
    items.iter().map(|a| json!({ "mimeType": a.mime, "data": base64(&a.bytes), "name": a.name })).collect()
}

/// The images of transcript messages: decoded from helmd's attachment store on first draw.
#[derive(Default)]
pub struct Media {
    /// `<HELM_HOME>/attachments`.
    pub dir: Option<PathBuf>,
    pub cache: Option<ImageCache>,
    loaded: RefCell<HashMap<String, Image>>,
    /// Headless scenes: pixels by image id, instead of files.
    pub samples: HashMap<String, Pixels>,
}

impl Media {
    /// The stored file of an image.
    pub fn path(&self, r: &ImageRef) -> Option<PathBuf> {
        let dir = self.dir.as_ref()?;
        // Only ids helmd gives (64 hex digits): never a path out of the store.
        if r.id.len() != 64 || !r.id.bytes().all(|b| b.is_ascii_hexdigit()) {
            return None;
        }
        Some(dir.join(format!("{}.{}", r.id, extension(&r.mime_type))))
    }

    /// What to draw for an image (empty until it decodes), or `None` when it cannot be shown.
    pub fn pixels(&self, r: &ImageRef) -> Option<Pixels> {
        if let Some(p) = self.samples.get(&r.id) {
            return Some(p.clone());
        }
        let cache = self.cache.as_ref()?;
        let mut loaded = self.loaded.borrow_mut();
        if let Some(image) = loaded.get(&r.id) {
            return (image.error().is_none()).then(|| image.pixels().clone());
        }
        let path = self.path(r)?;
        let image = crate::image_load::file(cache, path, 0.0).0;
        let pixels = image.pixels().clone();
        loaded.insert(r.id.clone(), image);
        Some(pixels)
    }

    /// An image for a hover preview (`peek.rs`): decoded off the UI thread on first use and kept
    /// by id (shared with [`Media::pixels`]), with its pixel size once decoded. `Missing` when
    /// the file is not in the store (or cannot be decoded), or there is no store to read.
    pub fn thumb(&self, r: &ImageRef) -> Thumb {
        if let Some(p) = self.samples.get(&r.id) {
            return Thumb::Ready(p.clone(), r.size());
        }
        let (Some(cache), Some(path)) = (self.cache.as_ref(), self.path(r)) else { return Thumb::Missing };
        let mut loaded = self.loaded.borrow_mut();
        let image = loaded.entry(r.id.clone()).or_insert_with(|| crate::image_load::file(cache, path, 0.0).0);
        if !image.is_ready() {
            return Thumb::Loading;
        }
        if image.error().is_some() {
            return Thumb::Missing;
        }
        Thumb::Ready(image.pixels().clone(), image.size().map(|[w, h]| (w, h)))
    }

    /// An image file by its path (an HTML artifact's preview), decoded off the UI thread by the
    /// image cache and kept: `Loading` until it decodes, `None` when it cannot be shown.
    pub fn file(&self, path: &str) -> Option<FileImage> {
        if let Some(p) = self.samples.get(path) {
            return Some(FileImage::Ready(p.clone()));
        }
        let cache = self.cache.as_ref()?;
        let mut loaded = self.loaded.borrow_mut();
        let image = loaded.entry(format!("file:{path}")).or_insert_with(|| crate::image_load::file(cache, path, 0.0).0);
        if !image.is_ready() {
            return Some(FileImage::Loading);
        }
        (image.error().is_none()).then(|| FileImage::Ready(image.pixels().clone()))
    }
}

/// [`Media::thumb`]: decoding still, its pixels and pixel size, or not there.
#[derive(Clone)]
pub enum Thumb {
    Loading,
    Ready(Pixels, Option<(u32, u32)>),
    Missing,
}

/// [`Media::file`]: decoding still, or its pixels.
#[derive(Clone)]
pub enum FileImage {
    Loading,
    Ready(Pixels),
}

/// An image opened larger (click on a thumbnail).
#[derive(Clone)]
pub struct Viewing {
    pub title: String,
    pub pixels: Pixels,
    pub size: Option<(u32, u32)>,
    /// The file on disk, for "Open in Preview".
    pub path: Option<String>,
}

/// One line about an image: "shot.png · 1280×720".
pub fn describe(name: Option<&str>, size: Option<(u32, u32)>) -> String {
    let mut parts = Vec::new();
    if let Some(n) = name.filter(|n| !n.is_empty()) {
        parts.push(n.to_string());
    }
    if let Some((w, h)) = size {
        parts.push(format!("{w}×{h}"));
    }
    if parts.is_empty() { "image".into() } else { parts.join(" · ") }
}

/// A gradient swatch for the headless scenes.
pub fn sample_pixels(w: u32, h: u32, a: [u8; 3], b: [u8; 3]) -> Pixels {
    let mut data = Vec::with_capacity((w * h * 4) as usize);
    for y in 0..h {
        for x in 0..w {
            let t = (x + y) as f32 / (w + h) as f32;
            let mix = |i: usize| (a[i] as f32 * (1.0 - t) + b[i] as f32 * t) as u8;
            // A few lighter bars, so it reads as a screenshot.
            let bar = (y % 24 < 6) && x > w / 8 && x < w - w / 4;
            let lift = |c: u8| if bar { c.saturating_add(60) } else { c };
            data.extend_from_slice(&[lift(mix(0)), lift(mix(1)), lift(mix(2)), 255]);
        }
    }
    let p = Pixels::new();
    p.set(w, h, data);
    p
}

#[cfg(test)]
mod tests {
    use super::*;

    fn png(salt: u8, pad: usize) -> Arc<[u8]> {
        let mut v = b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR\0\0\0\x02\0\0\0\x03".to_vec();
        v.push(salt);
        v.extend(std::iter::repeat_n(0u8, pad));
        v.into()
    }

    #[test]
    fn sniffs_the_types_helmd_takes() {
        assert_eq!(sniff(&png(0, 0)), Some("image/png"));
        assert_eq!(sniff(b"GIF89a\x01\0\x01\0"), Some("image/gif"));
        assert_eq!(sniff(b"RIFF\0\0\0\0WEBPVP8L"), Some("image/webp"));
        assert_eq!(sniff(&[0xff, 0xd8, 0xff, 0xe0]), Some("image/jpeg"));
        assert_eq!(sniff(b"hello"), None);
        assert_eq!(extension("image/jpeg"), "jpg");
    }

    #[test]
    fn base64_matches_the_standard_alphabet_with_padding() {
        assert_eq!(base64(b""), "");
        assert_eq!(base64(b"f"), "Zg==");
        assert_eq!(base64(b"fo"), "Zm8=");
        assert_eq!(base64(b"foo"), "Zm9v");
        assert_eq!(base64(b"foobar"), "Zm9vYmFy");
        assert_eq!(base64(&[0xff, 0xfe, 0x00]), "//4A");
    }

    #[test]
    fn adds_removes_and_takes_images() {
        let mut a = Attachments::default();
        let k1 = a.add("one.png", png(1, 0), Some((2, 3)), None).unwrap();
        let k2 = a.add("two.png", png(2, 0), None, None).unwrap();
        assert_eq!(a.len(), 2);
        a.remove(k1);
        assert_eq!(a.items.iter().map(|i| i.key).collect::<Vec<_>>(), vec![k2]);
        let p = params(&a.items);
        assert_eq!(p[0]["mimeType"], "image/png");
        assert_eq!(p[0]["name"], "two.png");
        assert_eq!(p[0]["data"], base64(&png(2, 0)));
        let taken = a.take();
        assert!(a.is_empty());
        a.add("three.png", png(3, 0), None, None).unwrap();
        a.restore(taken);
        assert_eq!(a.items.iter().map(|i| i.name.as_str()).collect::<Vec<_>>(), vec!["two.png", "three.png"]);
    }

    #[test]
    fn refuses_what_helmd_would() {
        let mut a = Attachments::default();
        assert!(a.add("notes.txt", Arc::from(&b"plain text"[..]), None, None).is_err());
        assert!(a.error.as_deref().is_some_and(|e| e.contains("not a PNG")));
        for i in 0..MAX_IMAGES {
            a.add("x.png", png(i as u8, 0), None, None).unwrap();
        }
        assert!(a.error.is_none());
        let err = a.add("nine.png", png(99, 0), None, None).unwrap_err();
        assert!(err.contains("at most"), "{err}");
        assert_eq!(a.len(), MAX_IMAGES);

        let mut b = Attachments::default();
        let err = b.add("big.png", png(0, MAX_IMAGE_BYTES), None, None).unwrap_err();
        assert!(err.contains("big.png is 10.0 MB"), "{err}");
        b.add("a.png", png(1, MAX_IMAGE_BYTES - 64), None, None).unwrap();
        b.add("b.png", png(2, MAX_IMAGE_BYTES - 64), None, None).unwrap();
        let err = b.add("c.png", png(3, MAX_IMAGE_BYTES - 64), None, None).unwrap_err();
        assert!(err.contains("together"), "{err}");
    }

    #[test]
    fn add_file_checks_the_extension_and_reads_the_file() {
        let dir = std::env::temp_dir().join(format!("helm-app-attach-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let shot = dir.join("shot.png");
        std::fs::write(&shot, &*png(7, 0)).unwrap();
        let notes = dir.join("notes.md");
        std::fs::write(&notes, "# hi").unwrap();
        let mut a = Attachments::default();
        a.add_file(&shot, None).unwrap();
        assert_eq!(a.items[0].name, "shot.png");
        assert!(a.add_file(&notes, None).is_err());
        assert!(a.add_file(&dir.join("gone.png"), None).is_err());
        assert_eq!(a.len(), 1);
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn media_paths_stay_in_the_store() {
        let media = Media { dir: Some(PathBuf::from("/h/attachments")), ..Default::default() };
        let good = ImageRef { id: "a".repeat(64), mime_type: "image/jpeg".into(), ..Default::default() };
        assert_eq!(media.path(&good), Some(PathBuf::from(format!("/h/attachments/{}.jpg", "a".repeat(64)))));
        let bad = ImageRef { id: "../../etc/passwd".into(), mime_type: "image/png".into(), ..Default::default() };
        assert_eq!(media.path(&bad), None);
    }

    /// [`Media::thumb`] until it stops loading (the cache decodes on a worker).
    fn settled(media: &Media, r: &ImageRef) -> Thumb {
        for _ in 0..500 {
            match media.thumb(r) {
                Thumb::Loading => std::thread::sleep(std::time::Duration::from_millis(10)),
                t => return t,
            }
        }
        panic!("still loading");
    }

    #[test]
    fn hover_previews_read_the_store_by_id() {
        // A real 1×1 PNG.
        const PIXEL: &[u8] = b"\x89\x50\x4e\x47\x0d\x0a\x1a\x0a\x00\x00\x00\x0d\x49\x48\x44\x52\x00\x00\x00\x01\x00\x00\x00\x01\x08\x06\x00\x00\x00\x1f\x15\xc4\x89\x00\x00\x00\x0d\x49\x44\x41\x54\x78\x9c\x63\xf8\xcf\xc0\xf0\x1f\x00\x05\x00\x01\xff\x89\x99\x3d\x1d\x00\x00\x00\x00\x49\x45\x4e\x44\xae\x42\x60\x82";
        let dir = std::env::temp_dir().join(format!("helm-app-thumb-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let here = ImageRef { id: "b".repeat(64), mime_type: "image/png".into(), ..Default::default() };
        std::fs::write(dir.join(format!("{}.png", here.id)), PIXEL).unwrap();
        let gone = ImageRef { id: "c".repeat(64), mime_type: "image/png".into(), ..Default::default() };
        let bad = ImageRef { id: "../x".into(), mime_type: "image/png".into(), ..Default::default() };

        let none = Media::default();
        assert!(matches!(none.thumb(&here), Thumb::Missing), "no store, no image");

        let media = Media { dir: Some(dir.clone()), cache: Some(ImageCache::new(Arc::new(|| {}))), ..Default::default() };
        assert!(matches!(settled(&media, &here), Thumb::Ready(_, Some((1, 1)))), "<dir>/<id>.png, with its pixel size");
        assert!(matches!(settled(&media, &gone), Thumb::Missing), "not in the store");
        assert!(matches!(media.thumb(&bad), Thumb::Missing), "never a path out of the store");
        // Kept: the same handle once decoded, even after the file goes.
        std::fs::remove_dir_all(&dir).ok();
        assert!(matches!(media.thumb(&here), Thumb::Ready(..)));

        let mut samples = Media::default();
        samples.samples.insert(gone.id.clone(), sample_pixels(2, 2, [0, 0, 0], [9, 9, 9]));
        assert!(matches!(samples.thumb(&gone), Thumb::Ready(..)), "headless scenes");
    }

    #[test]
    fn describes_an_image() {
        assert_eq!(describe(Some("a.png"), Some((1280, 720))), "a.png · 1280×720");
        assert_eq!(describe(None, None), "image");
    }

    /// A real HEIC (made by `sips`) converts to an upright JPEG scaled to 2048 on the long side.
    #[cfg(target_os = "macos")]
    #[test]
    fn a_heic_photo_converts_to_a_scaled_jpeg() {
        use image::ImageEncoder;
        let dir = std::env::temp_dir().join(format!("helm-heic-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        // 3000×1000: red left half, blue right half.
        let (w, h) = (3000u32, 1000u32);
        let mut px = Vec::with_capacity((w * h * 3) as usize);
        for _ in 0..h {
            for x in 0..w {
                px.extend_from_slice(if x < w / 2 { &[255, 0, 0] } else { &[0, 0, 255] });
            }
        }
        let mut src = Vec::new();
        image::codecs::jpeg::JpegEncoder::new_with_quality(&mut src, 90).write_image(&px, w, h, image::ExtendedColorType::Rgb8).unwrap();
        let jpg = dir.join("src.jpg");
        std::fs::write(&jpg, src).unwrap();
        let heic = dir.join("IMG_1.HEIC");
        let ok = std::process::Command::new("sips").args(["-s", "format", "heic"]).arg(&jpg).arg("--out").arg(&heic).output().unwrap();
        assert!(ok.status.success());
        assert!(needs_conversion(&heic) && needs_conversion(Path::new("a.heif")) && !needs_conversion(&jpg));
        assert_eq!(converted_name(&heic), "IMG_1.jpg");
        let (bytes, size) = convert_heic(&heic).unwrap();
        assert_eq!(sniff(&bytes), Some("image/jpeg"));
        assert!(size.0 == 2048 && (682..=683).contains(&size.1), "{size:?}");
        let img = image::load_from_memory_with_format(&bytes, image::ImageFormat::Jpeg).unwrap().into_rgb8();
        assert_eq!(img.dimensions(), size);
        let (l, r) = (img.get_pixel(100, 300), img.get_pixel(1900, 300));
        assert!(l[0] > 200 && l[2] < 60 && r[2] > 200 && r[0] < 60, "{l:?} {r:?}");
        let mut a = Attachments::default();
        a.add(&converted_name(&heic), bytes.into(), Some(size), None).unwrap();
        assert_eq!(a.items[0].mime, "image/jpeg");
        // Not an image: the error, not a silent drop.
        let bad = dir.join("bad.heic");
        std::fs::write(&bad, b"nope").unwrap();
        assert!(convert_heic(&bad).unwrap_err().starts_with("Could not convert bad.heic"));
        let _ = std::fs::remove_dir_all(&dir);
    }
}
