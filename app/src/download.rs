//! The artifact panel's Download button: saves the version shown to `~/Downloads`, with no dialog.
//!
//! - What it saves: the version's file as helmd stored it (`artifact.get`'s `path`), byte for
//!   byte: a document's `.md` source with its `helm://artifact` image links unresolved, a
//!   diagram's `.mmd`, an SVG, a page's `.html`, an image or a video's original file.
//! - A markdown document whose embedded images loaded (`doc_images.rs`) also offers a
//!   self-contained copy, inline in the confirmation note: the same source with each loaded
//!   image as a `data:` URI, so it reads anywhere with its pictures.
//! - The name: the title slugified, then `-v<n>` and the file's extension (`why-checkout-flakes-v3.md`).
//!   An existing file is never overwritten: the next free ` (2)`, ` (3)`… is taken.
//! - The confirmation: an inline note under the header, "Saved to ~/Downloads/<file> · Reveal".
//!
//! The app reads the file helmd named, like the panel does to show it; no protocol method is
//! involved. Tests and headless runs never write to the real `~/Downloads`.

use std::fs::OpenOptions;
use std::io::{ErrorKind, Write};
use std::path::{Path, PathBuf};

use rune::{El, Icon, row, text};
use rune_kit::{IconButton, IconButtonVariant, Kit};

use crate::artifacts::{Panel, reveal};
use crate::state::App;

/// What the last Download click did, shown under the panel's header.
#[derive(Clone, Debug, PartialEq)]
pub enum Saved {
    /// Saved to this path; `with_images` when it is the self-contained copy.
    File {
        path: PathBuf,
        with_images: bool,
    },
    Failed(String),
}

pub static DOWNLOAD: Icon = Icon {
    name: "helm-download",
    view: 16.0,
    body: r#"<path d="M8 2.5V10M4.75 6.75L8 10L11.25 6.75M2.5 10.5V12.5C2.5 13.05 2.95 13.5 3.5 13.5H12.5C13.05 13.5 13.5 13.05 13.5 12.5V10.5" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
};

/// Longest slug kept, in characters (the version and extension come on top).
const SLUG_MAX: usize = 80;

/// The title as a file name: lowercase letters and digits (any script), runs of anything else
/// as one `-`, none at the ends; "artifact" when nothing is left.
pub fn slug(title: &str) -> String {
    let mut out = String::new();
    for c in title.chars().flat_map(char::to_lowercase) {
        if c.is_alphanumeric() {
            if out.chars().count() >= SLUG_MAX {
                break;
            }
            out.push(c);
        } else if !out.is_empty() && !out.ends_with('-') {
            out.push('-');
        }
    }
    let out = out.trim_end_matches('-').to_string();
    if out.is_empty() { "artifact".into() } else { out }
}

/// The extension a version's file is saved with: its own, else the kind's.
pub fn extension(path: &str, kind: &str) -> String {
    if let Some(ext) = Path::new(path).extension().and_then(|e| e.to_str()).filter(|e| !e.is_empty()) {
        return ext.to_ascii_lowercase();
    }
    match kind {
        "markdown" => "md",
        "mermaid" => "mmd",
        "svg" => "svg",
        "html" => "html",
        "video" => "mp4",
        "image" => "png",
        _ => "txt",
    }
    .into()
}

/// Creates the first free `<stem>.<ext>`, `<stem> (2).<ext>`… in `dir` (never one that exists,
/// even if another writer races us) and returns it, open for writing.
fn create_free(dir: &Path, stem: &str, ext: &str) -> std::io::Result<(PathBuf, std::fs::File)> {
    std::fs::create_dir_all(dir)?;
    for n in 1..10_000 {
        let name = if n == 1 { format!("{stem}.{ext}") } else { format!("{stem} ({n}).{ext}") };
        let path = dir.join(name);
        match OpenOptions::new().write(true).create_new(true).open(&path) {
            Ok(f) => return Ok((path, f)),
            Err(e) if e.kind() == ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(e),
        }
    }
    Err(std::io::Error::new(ErrorKind::AlreadyExists, "no free file name"))
}

/// Copies `src` into `dir` under a free name from `stem` and `ext`.
pub fn save_copy(src: &Path, dir: &Path, stem: &str, ext: &str) -> std::io::Result<PathBuf> {
    // Fail before taking a name when the source is gone.
    std::fs::metadata(src)?;
    let (path, file) = create_free(dir, stem, ext)?;
    drop(file);
    if let Err(e) = std::fs::copy(src, &path) {
        let _ = std::fs::remove_file(&path);
        return Err(e);
    }
    Ok(path)
}

/// Writes `bytes` into `dir` under a free name from `stem` and `ext`.
pub fn save_bytes(bytes: &[u8], dir: &Path, stem: &str, ext: &str) -> std::io::Result<PathBuf> {
    let (path, mut file) = create_free(dir, stem, ext)?;
    if let Err(e) = file.write_all(bytes) {
        let _ = std::fs::remove_file(&path);
        return Err(e);
    }
    Ok(path)
}

/// The MIME type of an embedded image, by its file's extension.
fn image_mime(path: &str) -> &'static str {
    match Path::new(path).extension().and_then(|e| e.to_str()).unwrap_or("").to_ascii_lowercase().as_str() {
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "svg" => "image/svg+xml",
        "bmp" => "image/bmp",
        _ => "image/png",
    }
}

/// The markdown with each image source in `images` (source as written → its file) replaced by a
/// `data:` URI of the file; a file that cannot be read keeps its source.
pub fn inline_images<'a>(md: &str, images: impl IntoIterator<Item = (&'a str, &'a str)>) -> String {
    let mut out = md.to_string();
    for (src, file) in images {
        let Ok(bytes) = std::fs::read(file) else { continue };
        let uri = format!("data:{};base64,{}", image_mime(file), crate::attach::base64(&bytes));
        // `![alt](src)` and `![alt](src "title")`.
        for end in [")", " "] {
            out = out.replace(&format!("]({src}{end}"), &format!("]({uri}{end}"));
        }
    }
    out
}

/// `~/Downloads`, or None in tests and headless runs (which never write there).
fn downloads_dir() -> Option<PathBuf> {
    #[cfg(test)]
    return TEST_DIR.with(|d| d.borrow().clone());
    #[cfg(not(test))]
    {
        if rune::tooling::is_headless() {
            return None;
        }
        crate::run::home().map(|h| h.join("Downloads"))
    }
}

#[cfg(test)]
thread_local! {
    static TEST_DIR: std::cell::RefCell<Option<PathBuf>> = const { std::cell::RefCell::new(None) };
}

/// Where this test thread's downloads go.
#[cfg(test)]
pub(crate) fn set_test_dir(dir: Option<PathBuf>) {
    TEST_DIR.with(|d| *d.borrow_mut() = dir);
}

/// A path for the note: `~/…` under the home directory.
fn shown(path: &Path) -> String {
    if let Some(home) = crate::run::home()
        && let Ok(rest) = path.strip_prefix(&home)
    {
        return format!("~/{}", rest.display());
    }
    path.display().to_string()
}

/// Whether the panel's document can be saved with its images: markdown with any loaded.
pub fn offers_images(p: &Panel) -> bool {
    p.kind == "markdown" && p.got.is_some() && !p.images.is_empty()
}

impl App {
    /// The Download button: the version in the panel into `~/Downloads`; `with_images` saves a
    /// markdown document self-contained (see the module notes).
    pub fn download_artifact(&mut self, with_images: bool) {
        let Some(p) = self.artifacts.panel.as_mut() else { return };
        let Some(g) = &p.got else { return };
        let stem = format!("{}-v{}", slug(&g.version.title), g.version.version);
        let ext = extension(&g.path, &g.version.kind);
        let result = match downloads_dir() {
            None => Err("Downloads are off in this run.".to_string()),
            Some(dir) if with_images => {
                let md = g.text.clone().map_or_else(|| std::fs::read_to_string(&g.path), Ok);
                md.and_then(|md| {
                    let inlined = inline_images(&md, p.images.iter().map(|(src, e)| (src.as_str(), e.path.as_str())));
                    save_bytes(inlined.as_bytes(), &dir, &format!("{stem}-with-images"), &ext)
                })
                .map_err(|e| e.to_string())
            }
            Some(dir) => save_copy(Path::new(&g.path), &dir, &stem, &ext).map_err(|e| e.to_string()),
        };
        p.saved = Some(match result {
            Ok(path) => Saved::File { path, with_images },
            Err(e) => Saved::Failed(format!("Could not save: {e}")),
        });
    }
}

/// The header's Download button; None when the panel shows no artifact version.
pub fn button(k: &Kit, p: &Panel) -> Option<El> {
    p.got.as_ref()?;
    Some(
        IconButton::new(&DOWNLOAD)
            .variant(IconButtonVariant::GhostMuted)
            .label("Download to ~/Downloads")
            .on_press(|s: &mut App| s.download_artifact(false))
            .build(k)
            .key("artifact-download"),
    )
}

/// The note after a Download click: where it went, with Reveal (and, for a document with
/// images, the self-contained copy), or why it failed. None before any click.
pub fn note(k: &Kit, p: &Panel) -> Option<El> {
    let saved = p.saved.as_ref()?;
    let link = |label: &str, key: &str, f: Box<dyn Fn(&mut App)>| {
        text(label.to_string())
            .key(key.to_string())
            .font(k.ty.small_medium)
            .color(k.c.text_muted)
            .nowrap()
            .role("button")
            .label(label.to_string())
            .focusable(true)
            .cursor(rune::Cursor::Pointer)
            .radius(3.0)
            .hover_fill(k.c.surface_raised_hover)
            .on_press(move |s: &mut App| f(s))
    };
    let dot = || text("·").font(k.ty.small).color(k.c.text_faint);
    let mut r = row().key("artifact-saved").w_full().gap(6.0).center_y();
    match saved {
        Saved::File { path, with_images } => {
            let shown = shown(path);
            let at = path.display().to_string();
            r = r
                .child(text(format!("Saved to {shown}")).key("artifact-saved-text").font(k.ty.small).color(k.c.text_faint).truncate().shrink())
                .child(dot())
                .child(link("Reveal", "artifact-saved-reveal", Box::new(move |_| reveal(&at))));
            if !with_images && offers_images(p) {
                r = r.child(dot()).child(link("Save with images", "artifact-saved-images", Box::new(|s| s.download_artifact(true))));
            }
        }
        Saved::Failed(e) => r = r.child(text(e.clone()).key("artifact-saved-text").font(k.ty.small).color(k.c.danger.icon).truncate().shrink()),
    }
    Some(r)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("helm-download-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    #[test]
    fn slugs_titles() {
        assert_eq!(slug("Why checkout flakes"), "why-checkout-flakes");
        assert_eq!(slug("  Plan: v2 / API (draft)!  "), "plan-v2-api-draft");
        assert_eq!(slug("Café — Überblick"), "café-überblick");
        assert_eq!(slug("???"), "artifact");
        assert_eq!(slug(&"a".repeat(200)).len(), SLUG_MAX);
    }

    #[test]
    fn extensions_come_from_the_file_then_the_kind() {
        assert_eq!(extension("/d/artifacts/x/v3.md", "markdown"), "md");
        assert_eq!(extension("/d/artifacts/x/v1.MMD", "mermaid"), "mmd");
        assert_eq!(extension("/d/artifacts/x/v2.mp4", "video"), "mp4");
        assert_eq!(extension("/d/artifacts/x/v2", "mermaid"), "mmd");
        assert_eq!(extension("/d/artifacts/x/v2", "html"), "html");
    }

    #[test]
    fn never_overwrites() {
        let dir = temp("free");
        let src = dir.join("v1.md");
        std::fs::write(&src, "# Plan\n").unwrap();
        let out = dir.join("out");
        let a = save_copy(&src, &out, "plan-v1", "md").unwrap();
        let b = save_copy(&src, &out, "plan-v1", "md").unwrap();
        let c = save_copy(&src, &out, "plan-v1", "md").unwrap();
        assert_eq!(a, out.join("plan-v1.md"));
        assert_eq!(b, out.join("plan-v1 (2).md"));
        assert_eq!(c, out.join("plan-v1 (3).md"));
        assert_eq!(std::fs::read_to_string(&c).unwrap(), "# Plan\n");
        // A missing source takes no name.
        assert!(save_copy(&dir.join("gone.md"), &out, "plan-v1", "md").is_err());
        assert!(!out.join("plan-v1 (4).md").exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn inlines_loaded_images_only() {
        let dir = temp("inline");
        let png = dir.join("shot.png");
        std::fs::write(&png, b"abc").unwrap();
        let png = png.to_string_lossy().into_owned();
        let md = "![a](helm://artifact/board/shot)\n![b](helm://artifact/board/shot \"t\")\n![c](helm://artifact/board/other)\n";
        let out = inline_images(md, [("helm://artifact/board/shot", png.as_str()), ("helm://artifact/board/other", "/nope.png")]);
        assert_eq!(out, "![a](data:image/png;base64,YWJj)\n![b](data:image/png;base64,YWJj \"t\")\n![c](helm://artifact/board/other)\n");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn the_button_saves_the_version_shown_and_says_where() {
        let dir = temp("panel");
        let src = dir.join("v3.md");
        std::fs::write(&src, "# Why checkout flakes\n\n![x](helm://artifact/board/x)\n").unwrap();
        let mut s = App::default();
        crate::sample::artifact(&mut s);
        let p = s.artifacts.panel.as_mut().unwrap();
        p.got.as_mut().unwrap().path = src.to_string_lossy().into_owned();
        p.got.as_mut().unwrap().text = None;

        // No downloads directory (tests by default): it says so and writes nothing.
        set_test_dir(None);
        s.download_artifact(false);
        assert!(matches!(&s.artifacts.panel.as_ref().unwrap().saved, Some(Saved::Failed(_))));

        let out = dir.join("Downloads");
        set_test_dir(Some(out.clone()));
        s.download_artifact(false);
        s.download_artifact(false);
        let v = s.artifacts.known.get(&("board".into(), "checkout-flake".into())).unwrap().version;
        let first = out.join(format!("why-checkout-flakes-v{v}.md"));
        assert_eq!(std::fs::read(&first).unwrap(), std::fs::read(&src).unwrap(), "the source, links unresolved");
        let second = out.join(format!("why-checkout-flakes-v{v} (2).md"));
        assert_eq!(s.artifacts.panel.as_ref().unwrap().saved, Some(Saved::File { path: second, with_images: false }));

        // With images: the loaded embed inlined.
        let png = dir.join("x.png");
        std::fs::write(&png, b"abc").unwrap();
        let p = s.artifacts.panel.as_mut().unwrap();
        let cache = rune::image::ImageCache::new(std::sync::Arc::new(|| {}));
        let image = cache.svg(b"<svg xmlns='http://www.w3.org/2000/svg'/>".to_vec(), 16.0, 1.0);
        p.images.insert("helm://artifact/board/x".into(), crate::doc_images::Embed { image, full: None, path: png.to_string_lossy().into_owned() });
        assert!(offers_images(p));
        s.download_artifact(true);
        let with = out.join(format!("why-checkout-flakes-v{v}-with-images.md"));
        assert!(std::fs::read_to_string(&with).unwrap().contains("](data:image/png;base64,YWJj)"));
        set_test_dir(None);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
