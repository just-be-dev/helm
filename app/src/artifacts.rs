//! Artifacts and output files (docs/DESIGN.md "Artifacts", The app).
//!
//! - The **panel** shows one artifact version, or one output file, in the inspector's place:
//!   Markdown (with native mermaid), mermaid, SVG (rasterized by Rune's resvg path, no scripts,
//!   nothing outside the file), images. HTML pages are never shown as source: a link, card or
//!   output entry of an HTML artifact opens the page in the browser (Rune has no web view;
//!   helmd stores pages with a no-network CSP). Cards and the panel (reached only when a panel
//!   following an artifact's latest version gets an HTML version) show the page's preview, a
//!   PNG helmd renders with Quick Look (`ArtifactVersion.preview`).
//! - **Cards** under a message for every `helm://artifact/…` link in its text.
//! - **Output files**: the inspector lists the open thread's, the agent pane its agent's
//!   (`output.list`). A click opens artifacts, Markdown, text and images in the panel and reveals
//!   anything else in Finder (a plain HTML file too: it has no CSP), so a declared script or app
//!   never runs on a click.

use std::collections::{HashMap, HashSet};
use std::path::Path;

use rune::{Cx, El, Icon, col, el, row, text};
use rune_kit::{Badge, BadgeVariant, Button, ButtonVariant, ControlSize, IconButton, IconButtonVariant, Kit, Markdown, glyphs};
use serde_json::json;

use crate::protocol::{Artifact, ArtifactGetResult, ArtifactListResult, ArtifactVersion, HelmEvent, OutputFile, OutputListResult};
use crate::state::App;
use crate::ui;

pub const LINK_PREFIX: &str = "helm://artifact/";
/// Text read from disk for the panel (an output file), as the design caps it.
const MAX_FILE_BYTES: u64 = 2 * 1024 * 1024;
/// Characters of source shown in the panel for HTML, SVG and diagram sources; the file has the
/// rest. Documents (markdown) are never shortened: their `::decision` blocks must all be drawn,
/// and `MAX_FILE_BYTES` already bounds them.
const MAX_SHOWN_CHARS: usize = 40_000;
/// Output files an agent pane lists before "Show all".
pub const AGENT_FILES: usize = 8;

/// Where an artifact link points.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Target {
    pub agent_id: String,
    pub id: String,
    pub version: Option<u32>,
}

/// `helm://artifact/<agentId>/<id>` with an optional `?v=<n>` (src/protocol/artifacts.ts
/// `parseArtifactLink`).
pub fn parse_link(link: &str) -> Option<Target> {
    let rest = link.trim().strip_prefix(LINK_PREFIX)?;
    let (path, query) = rest.split_once('?').unwrap_or((rest, ""));
    let mut parts = path.split('/');
    let (agent_id, id) = (parts.next()?, parts.next()?);
    if parts.next().is_some() || agent_id.is_empty() || !is_id(id) {
        return None;
    }
    let version = match query {
        "" => None,
        q => Some(q.strip_prefix("v=")?.parse().ok().filter(|v| *v > 0)?),
    };
    Some(Target { agent_id: agent_id.to_string(), id: id.to_string(), version })
}

fn is_id(id: &str) -> bool {
    id.len() <= 64
        && id.chars().next().is_some_and(|c| c.is_ascii_lowercase() || c.is_ascii_digit())
        && id.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
}

/// The artifacts a Markdown text links (`[label](helm://artifact/…)`), each once in the order
/// of their first link; the label of the first link, the version of the last.
pub fn links_in(md: &str) -> Vec<(String, Target)> {
    let mut out: Vec<(String, Target)> = Vec::new();
    let mut rest = md;
    while let Some(at) = rest.find(&format!("]({LINK_PREFIX}")) {
        let label_start = rest[..at].rfind('[').map_or(at, |i| i + 1);
        let label = rest[label_start..at].trim().to_string();
        let after = &rest[at + 2..];
        let end = after.find([')', ' ', '"']).unwrap_or(after.len());
        if let Some(t) = parse_link(&after[..end]) {
            match out.iter_mut().find(|(_, o)| o.agent_id == t.agent_id && o.id == t.id) {
                Some((_, o)) => o.version = t.version,
                None => out.push((label, t)),
            }
        }
        rest = &after[end..];
    }
    out
}

/// How the panel draws a file it reads from disk, by its extension.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum FileKind {
    Markdown,
    Text,
    Image,
    Svg,
    Html,
    /// Anything else: revealed in Finder, never opened.
    Other,
}

pub fn file_kind(path: &str) -> FileKind {
    let ext = Path::new(path).extension().and_then(|e| e.to_str()).unwrap_or("").to_ascii_lowercase();
    match ext.as_str() {
        "md" | "markdown" => FileKind::Markdown,
        "txt" | "log" | "json" | "jsonl" | "csv" | "tsv" | "yaml" | "yml" | "toml" | "xml" | "diff" | "patch" | "mmd" => FileKind::Text,
        "png" | "jpg" | "jpeg" | "gif" | "webp" | "bmp" => FileKind::Image,
        "svg" => FileKind::Svg,
        "html" | "htm" => FileKind::Html,
        _ => FileKind::Other,
    }
}

/// A picture in the panel: decoding (or decoded) in the image cache, or sample pixels.
#[derive(Clone)]
pub enum Picture {
    /// The image, and the file's own size when it decoded scaled down (`image_load.rs`).
    Image(rune::image::Image, Option<(u32, u32)>),
    Sample(rune::Pixels, (u32, u32)),
}

impl Picture {
    pub(crate) fn shown(&self) -> Option<(rune::Pixels, (u32, u32))> {
        match self {
            Picture::Image(i, full) => {
                let size = crate::image_load::shown_size(i, *full).filter(|_| i.is_ready() && i.error().is_none())?;
                Some((i.pixels().clone(), size))
            }
            Picture::Sample(p, size) => Some((p.clone(), *size)),
        }
    }
    /// Why it cannot be shown, once it failed to decode.
    pub(crate) fn failed(&self) -> Option<String> {
        match self {
            Picture::Image(i, _) => crate::image_load::why(i),
            Picture::Sample(..) => None,
        }
    }
    /// An image file (`image_load.rs`); an SVG rasterizes for `size_pt`.
    pub(crate) fn file(cache: &rune::image::ImageCache, path: &str, size_pt: f32) -> Picture {
        let (image, full) = crate::image_load::file(cache, path, size_pt);
        Picture::Image(image, full)
    }
}

/// What the panel shows.
#[derive(Clone, Default)]
pub struct Panel {
    /// Until when (frame clock) the header's path reads "Copied", after a click copied it.
    pub path_copied: Option<f64>,
    /// An artifact (with the version asked for; None is the latest), or None for a plain file.
    pub target: Option<Target>,
    /// The artifact version, once `artifact.get` answered.
    pub got: Option<ArtifactGetResult>,
    /// A plain output file: its path and title.
    pub file: Option<OutputFile>,
    /// `markdown`, `html`, `svg`, `mermaid`, `image` or `text`.
    pub kind: String,
    /// What the panel draws. A markdown document's ` ```mermaid diff ` and ` ```services ` blocks
    /// are already expanded here ([`crate::mermaid_diff::expand_doc`], [`crate::services::expand_doc`]), so find, comments and decisions all
    /// count bytes in the text drawn.
    pub text: Option<String>,
    /// The document as written, when it differs from `text`: what the Source view shows.
    pub written: Option<String>,
    pub picture: Option<Picture>,
    pub error: Option<String>,
    /// Markdown, SVG and mermaid: the source instead of the rendered document or the drawing.
    pub show_source: bool,
    /// Opened from the restore file: closes if the artifact is gone (`reload.rs`).
    pub restored: bool,
    /// The version note shows whole, not folded.
    pub note_open: bool,
    /// A markdown artifact's comments (`annotate.rs`).
    pub notes: crate::annotate::Notes,
    /// A markdown artifact's `::decision` answers (`decide.rs`).
    pub decisions: crate::decide::Decisions,
    /// A markdown artifact's relative links helmd resolved: destination → absolute path (or why
    /// not), for their tooltips (`doc_links.rs`).
    pub links: crate::doc_links::Resolved,
    /// A markdown artifact's embedded images that loaded, by source (`doc_images.rs`).
    pub images: crate::doc_images::Embeds,
    /// Embedded images helmd is still looking up (on another machine: fetching), shown as "Loading".
    pub images_loading: crate::doc_images::Loading,
    /// Why the last relative link clicked did not open, shown above the document.
    pub link_note: Option<String>,
    /// A video artifact's player (`video.rs`).
    pub video: Option<crate::video::Video>,
    /// A region being dragged on an artifact image, `[x, y, w, h]` in 0..1 (`picture.rs`).
    pub picture_drag: Option<[f32; 4]>,
    /// What the last Download click saved, or why it failed (`download.rs`).
    pub saved: Option<crate::download::Saved>,
}

impl Panel {
    /// A markdown document's `text` with its `mermaid diff`, `services` and `callstack` blocks expanded,
    /// keeping what was written in `written`; called whenever `text` is loaded.
    pub fn drawn(&mut self) {
        self.written = None;
        if self.kind != "markdown" {
            return;
        }
        let Some(t) = self.text.take() else { return };
        let diagrams = crate::mermaid_diff::expand_doc(&t);
        let owned = |c: std::borrow::Cow<'_, str>| match c {
            std::borrow::Cow::Owned(d) => Some(d),
            std::borrow::Cow::Borrowed(_) => None,
        };
        let services = owned(crate::services::expand_doc(&diagrams));
        let stacks = owned(crate::review::callstack::expand_doc(services.as_deref().unwrap_or(&diagrams)));
        let drawn = stacks.or(services).or_else(|| owned(diagrams));
        self.text = Some(match drawn {
            Some(d) => {
                self.written = Some(t);
                d
            }
            None => t,
        });
    }

    /// Whether the panel is on the artifact of `t`, whichever version.
    fn is_of(&self, t: &Target) -> bool {
        self.target.as_ref().is_some_and(|o| o.agent_id == t.agent_id && o.id == t.id)
    }

    /// What stays when the panel goes to another version of the artifact it shows.
    fn carried(&self) -> (crate::annotate::Notes, crate::decide::Decisions) {
        let d = &self.decisions;
        (self.notes.carried(), crate::decide::Decisions { reopening: false, list_open: false, error: None, jumped: None, ..d.clone() })
    }

    pub fn title(&self) -> String {
        if let Some(g) = &self.got {
            return g.version.title.clone();
        }
        if let Some(f) = &self.file {
            return f.title.clone().unwrap_or_else(|| file_name(&f.path));
        }
        self.target.as_ref().map_or_else(String::new, |t| t.id.clone())
    }
    pub fn path(&self) -> Option<&str> {
        self.got.as_ref().map(|g| g.path.as_str()).or_else(|| self.file.as_ref().map(|f| f.path.as_str()))
    }
}

#[derive(Default)]
pub struct Artifacts {
    pub panel: Option<Panel>,
    /// Per agent: `output.list`, newest first.
    pub outputs: HashMap<String, Vec<OutputFile>>,
    loading: HashSet<String>,
    /// Agents whose pane lists every output file.
    pub show_all: HashSet<String>,
    /// Threads whose "Files" row in the inspector is open.
    pub files_open: HashSet<String>,
    /// Artifacts the app has seen (`artifact.list`, `artifact.get`, `artifact.published`), by
    /// agent and id, for the cards' kind and version.
    pub known: HashMap<(String, String), Artifact>,
    /// The panel's document expanded to the whole window (`fullscreen.rs`).
    pub full: crate::fullscreen::Full,
}

impl Artifacts {
    pub fn known(&self, t: &Target) -> Option<&Artifact> {
        self.known.get(&(t.agent_id.clone(), t.id.clone()))
    }
    pub fn remember(&mut self, a: Artifact) {
        self.known.insert((a.agent_id.clone(), a.id.clone()), a);
    }
    /// A thread's output files, newest first.
    pub fn of_thread(&self, agent_id: &str, thread_id: &str) -> Vec<&OutputFile> {
        self.outputs.get(agent_id).map_or_else(Vec::new, |all| all.iter().filter(|f| f.thread_id == thread_id).collect())
    }
}

pub fn file_name(path: &str) -> String {
    Path::new(path).file_name().and_then(|n| n.to_str()).unwrap_or(path).to_string()
}

pub fn spawn_open(args: &[&str]) {
    #[cfg(test)]
    SPAWNED.with(|o| o.borrow_mut().push(args.join(" ")));
    if !cfg!(test) && !rune::tooling::is_headless() {
        let _ = std::process::Command::new("/usr/bin/open").args(args).spawn();
    }
}

/// What [`spawn_open`] was given in this test thread since the last call.
#[cfg(test)]
pub(crate) fn take_spawned() -> Vec<String> {
    SPAWNED.with(|o| std::mem::take(&mut *o.borrow_mut()))
}

#[cfg(test)]
thread_local! {
    static SPAWNED: std::cell::RefCell<Vec<String>> = const { std::cell::RefCell::new(Vec::new()) };
}

/// The version a link points at (the pinned one, or the latest) among the artifact's versions.
pub fn linked_version<'a>(a: &'a Artifact, t: &Target) -> Option<&'a ArtifactVersion> {
    let v = t.version.unwrap_or(a.version);
    a.versions.iter().find(|x| x.version == v)
}

/// Whether a link points at an HTML page, as far as the app knows (the pinned version's kind,
/// else the latest's).
pub fn is_page(a: &Artifact, t: &Target) -> bool {
    linked_version(a, t).map_or(a.kind.as_str(), |v| v.kind.as_str()) == "html"
}

impl App {
    /// A link clicked in rendered Markdown: an artifact opens (see [`App::open_artifact`]);
    /// anything else goes to [`crate::links::open`] (web and mailto links only).
    pub fn open_link(&mut self, url: &str) {
        if let Some(thread) = crate::review::parse_link(url) {
            return self.open_review(&thread, None);
        }
        match parse_link(url) {
            Some(t) => self.open_artifact(t),
            None => crate::links::open(url),
        }
    }

    /// A needs-you item's link: an artifact or a review opens expanded to the whole window (an HTML page
    /// still goes to the browser, an image stays in the panel); anything else as `open_link`.
    /// The exit button (⇧⌘F) drops back to the side panel; Esc closes it (`fullscreen.rs`).
    pub fn open_link_expanded(&mut self, url: &str) {
        if let Some(thread) = crate::review::parse_link(url) {
            return self.open_review(&thread, None);
        }
        let Some(t) = parse_link(url) else { return crate::links::open(url) };
        self.open_artifact_expanded(t);
    }

    /// Open an artifact expanded to the whole window, as `open_link_expanded` (an HTML page goes to
    /// the browser, an image stays in the panel).
    pub fn open_artifact_expanded(&mut self, t: Target) {
        self.open_artifact(t);
        if self.artifacts.panel.as_ref().is_some_and(crate::fullscreen::expandable) {
            self.artifacts.full.restore = Some(0.0);
            self.artifacts.full.on = true;
        }
    }

    /// Open an artifact (one version, or the latest): an HTML page in the browser, anything else
    /// in the panel. A page the app does not know yet as one finds out from `artifact.get` and
    /// then leaves the panel for the browser.
    pub fn open_artifact(&mut self, target: Target) {
        if self.artifacts.known(&target).is_some_and(|a| is_page(a, &target)) {
            return self.open_page(target);
        }
        self.load_panel(target, false);
    }

    /// An HTML artifact version in the browser, never in the panel.
    pub fn open_page(&mut self, target: Target) {
        self.call_public("artifact.get", get_params(&target), |s, _, reply| {
            if let Ok(v) = reply {
                let got: ArtifactGetResult = serde_json::from_value(v).unwrap_or_default();
                s.artifacts.remember(got.artifact.clone());
                if got.version.kind == "html" {
                    spawn_open(&[&got.path]);
                }
            }
        });
    }

    /// Load a version into the panel. `follow`: the panel follows a new latest version (no click
    /// asked for it), so an HTML page stays in the panel as its preview instead of opening the
    /// browser by itself.
    pub(crate) fn load_panel(&mut self, target: Target, follow: bool) {
        self.diagram_zoom.reset();
        let (notes, decisions) = self.artifacts.panel.as_ref().filter(|p| p.is_of(&target)).map(Panel::carried).unwrap_or_default();
        self.artifacts.panel = Some(Panel { target: Some(target.clone()), notes, decisions, ..Default::default() });
        self.review = None;
        self.open_inspector();
        self.call_public("artifact.get", get_params(&target), move |s, _, reply| {
            if s.artifacts.panel.as_ref().and_then(|p| p.target.as_ref()) != Some(&target) {
                return;
            }
            match reply {
                Ok(v) => s.on_artifact_got(serde_json::from_value(v).unwrap_or_default(), follow),
                Err(e) => {
                    if s.artifacts.panel.as_ref().is_some_and(|p| p.restored) {
                        s.close_panel();
                    } else if let Some(panel) = s.artifacts.panel.as_mut() {
                        panel.error = Some(e.message);
                    }
                }
            }
        });
    }

    /// The new latest version of the artifact in the panel. The version shown stays until the new
    /// one is here, so the page does not go blank and back to its top: the scroll view keeps the
    /// line being read (`fullscreen::scroller`).
    fn follow_latest(&mut self, target: Target) {
        self.review = None;
        self.open_inspector();
        self.call_public("artifact.get", get_params(&target), move |s, _, reply| {
            let Some(p) = s.artifacts.panel.as_ref().filter(|p| p.target.as_ref() == Some(&target)) else { return };
            match reply {
                Ok(v) => s.show_latest(target, serde_json::from_value(v).unwrap_or_default()),
                // The version shown is still right to read, and its header says it is not the latest.
                Err(_) if p.got.is_some() => {}
                Err(e) => s.artifacts.panel.as_mut().expect("the panel").error = Some(e.message),
            }
        });
    }

    /// The new latest version takes the place of the one in the panel, in one step.
    pub(crate) fn show_latest(&mut self, target: Target, got: ArtifactGetResult) {
        let (notes, decisions) = self.artifacts.panel.as_ref().map(Panel::carried).unwrap_or_default();
        self.diagram_zoom.reset();
        self.artifacts.panel = Some(Panel { target: Some(target), notes, decisions, ..Default::default() });
        self.on_artifact_got(got, true);
    }

    /// `artifact.get` answered for the panel.
    pub(crate) fn on_artifact_got(&mut self, got: ArtifactGetResult, follow: bool) {
        let s = self;
        s.artifacts.remember(got.artifact.clone());
        if got.version.kind == "html" && !follow {
            // A click asked for it: the page opens in the browser and the panel goes away.
            spawn_open(&[&got.path]);
            return s.close_panel();
        }
        let picture = match got.version.kind.as_str() {
            "svg" => got.text.as_ref().and_then(|t| s.media.cache.as_ref().map(|c| Picture::Image(c.svg(t.as_bytes().to_vec(), 640.0, 2.0), None))),
            "image" => s.media.cache.as_ref().map(|c| Picture::file(c, &got.path, 0.0)),
            _ => None,
        };
        let Some(panel) = s.artifacts.panel.as_mut() else { return };
        panel.kind = got.version.kind.clone();
        panel.restored = false;
        if !crate::fullscreen::expandable(panel) {
            // An image asked for expanded stays in the panel; the next document opens there too.
            s.artifacts.full.on = false;
        }
        // A page's source is never shown: the panel draws its preview.
        panel.text = if got.version.kind == "html" { None } else { got.text.clone() };
        panel.drawn();
        panel.picture = picture;
        panel.error = None;
        // `load_panel` and `show_latest` kept these from the version before. The cards draw the answers
        // known until they are read again, so they do not change height under the reader.
        panel.notes = panel.notes.carried();
        if let Some(text) = &panel.text {
            panel.notes.rebase(got.version.version, text);
        }
        panel.links = Default::default();
        panel.images = Default::default();
        panel.link_note = None;
        // A live app plays the mp4; headless runs show the poster.
        let keep = panel.video.as_ref().is_some_and(|v| v.path == got.path);
        if !keep {
            panel.video = (got.version.kind == "video").then(|| crate::video::Video::of(&got, s.client.is_some()));
        }
        let prefetch = (got.version.kind == "markdown").then(|| panel.target.clone().zip(got.text.clone())).flatten();
        panel.got = Some(got);
        if let Some((target, text)) = prefetch {
            s.prefetch_doc_links(&target, &text);
            s.load_doc_images(&target, &text);
        }
        s.load_comments();
        s.load_decisions();
    }

    /// Another version of the artifact in the panel.
    pub fn open_version(&mut self, version: u32) {
        let Some(t) = self.artifacts.panel.as_ref().and_then(|p| p.target.clone()) else { return };
        self.load_panel(Target { version: Some(version), ..t }, true);
    }

    /// A click on an output file (see the module notes).
    pub fn open_output(&mut self, agent_id: &str, file: &OutputFile) {
        if file.kind == "artifact"
            && let Some(id) = &file.artifact_id
        {
            return self.open_artifact(Target { agent_id: agent_id.to_string(), id: id.clone(), version: None });
        }
        let kind = file_kind(&file.path);
        let mut panel = Panel { file: Some(file.clone()), ..Default::default() };
        match kind {
            // A plain HTML file has no CSP: Finder, like anything that could run.
            FileKind::Other | FileKind::Html => return reveal(&file.path),
            FileKind::Image | FileKind::Svg => {
                panel.kind = if kind == FileKind::Svg { "svg" } else { "image" }.into();
                match self.media.cache.as_ref() {
                    Some(c) => panel.picture = Some(Picture::file(c, &file.path, 640.0)),
                    None => panel.error = Some("Images cannot be shown in this run.".into()),
                }
            }
            FileKind::Markdown | FileKind::Text => {
                panel.kind = if kind == FileKind::Markdown { "markdown" } else { "text" }.into();
                match read_text(&file.path) {
                    Ok(t) => {
                        panel.text = Some(t);
                        panel.drawn();
                    }
                    Err(e) => panel.error = Some(e),
                }
            }
        }
        self.diagram_zoom.reset();
        self.artifacts.panel = Some(panel);
        self.open_inspector();
    }

    /// Close the panel: back to the crew thread that was open, or no inspector.
    pub fn close_panel(&mut self) {
        self.diagram_zoom.reset();
        self.artifacts.panel = None;
        self.artifacts.full.on = false;
        if self.thread.is_none() {
            self.inspector.set_open(false);
        }
    }

    /// An agent's output files (`output.list`).
    pub fn load_outputs(&mut self, agent_id: &str) {
        if !self.artifacts.loading.insert(agent_id.to_string()) {
            return;
        }
        let id = agent_id.to_string();
        self.call_public("output.list", json!({ "agentId": id }), move |s, _, reply| {
            s.artifacts.loading.remove(&id);
            if let Ok(v) = reply {
                let got: OutputListResult = serde_json::from_value(v).unwrap_or_default();
                s.artifacts.outputs.insert(id, got.files);
            }
        });
    }

    /// An agent's artifacts (`artifact.list`), for the cards.
    pub fn load_artifacts(&mut self, agent_id: &str) {
        self.call_public("artifact.list", json!({ "agentId": agent_id }), |s, _, reply| {
            if let Ok(v) = reply {
                let got: ArtifactListResult = serde_json::from_value(v).unwrap_or_default();
                for a in got.artifacts {
                    s.artifacts.remember(a);
                }
            }
        });
    }

    /// `artifact.published` and `output.added`: lists of that agent read again, the panel
    /// follows a new version of the artifact it shows at its latest.
    pub fn on_artifact_event(&mut self, kind: &str, agent_id: &str, artifact: Option<&Artifact>) {
        if let Some(a) = artifact {
            self.artifacts.remember(a.clone());
        }
        if self.artifacts.outputs.contains_key(agent_id) || self.view == crate::state::View::Agent(agent_id.to_string()) {
            self.load_outputs(agent_id);
        }
        if kind == "artifact.published"
            && let Some(a) = artifact
            && let Some(t) = self.artifacts.panel.as_ref().and_then(|p| p.target.clone())
            && t.agent_id == agent_id
            && t.id == a.id
            && t.version.is_none()
        {
            self.follow_latest(t);
        }
    }

    /// `artifact.preview`: helmd rendered (or failed to render) a page's preview.
    pub fn on_artifact_preview(&mut self, event: &HelmEvent) {
        let (Some(agent), Some(id), Some(version)) =
            (&event.agent_id, &event.artifact_id, event.version.as_ref().and_then(|v| v.as_u64()).map(|v| v as u32))
        else {
            return;
        };
        let set = |v: &mut ArtifactVersion| {
            if v.version == version {
                v.preview = event.preview.clone();
                v.preview_failed = event.failed || event.preview.is_none();
            }
        };
        if let Some(a) = self.artifacts.known.get_mut(&(agent.clone(), id.clone())) {
            a.versions.iter_mut().for_each(set);
        }
        if let Some(g) = self.artifacts.panel.as_mut().and_then(|p| p.got.as_mut()).filter(|g| &g.artifact.agent_id == agent && &g.artifact.id == id)
        {
            set(&mut g.version);
            g.artifact.versions.iter_mut().for_each(set);
        }
    }
}

fn get_params(t: &Target) -> serde_json::Value {
    let mut params = json!({ "agentId": t.agent_id, "id": t.id });
    if let Some(v) = t.version {
        params["version"] = json!(v);
    }
    params
}

fn read_text(path: &str) -> Result<String, String> {
    let meta = std::fs::metadata(path).map_err(|e| format!("Cannot read {path}: {e}"))?;
    if meta.len() > MAX_FILE_BYTES {
        return Err(format!("{} is larger than 2 MB: open it from Finder.", file_name(path)));
    }
    let bytes = std::fs::read(path).map_err(|e| format!("Cannot read {path}: {e}"))?;
    Ok(String::from_utf8_lossy(&bytes).into_owned())
}

pub fn reveal(path: &str) {
    spawn_open(&["-R", path]);
}

// ---------------------------------------------------------------- view

fn kind_label(kind: &str) -> &str {
    match kind {
        "markdown" => "document",
        "html" => "HTML page",
        "svg" => "SVG",
        "mermaid" => "diagram",
        "image" => "image",
        "video" => "video",
        "report" => "report",
        "file" => "file",
        "artifact" => "artifact",
        _ => "text",
    }
}

pub(crate) fn clipped(t: &str) -> (String, bool) {
    match t.char_indices().nth(MAX_SHOWN_CHARS) {
        Some((i, _)) => (t[..i].to_string(), true),
        None => (t.to_string(), false),
    }
}

/// A fenced code block whose fence no line of `body` can close.
pub(crate) fn fenced(lang: &str, body: &str) -> String {
    let mut fence = "```".to_string();
    while body.contains(&fence) {
        fence.push('`');
    }
    format!("{fence}{lang}\n{body}\n{fence}")
}

/// The artifact panel, in the inspector's place.
pub fn panel(s: &App, k: &Kit, cx: &Cx<App>, p: &Panel) -> El {
    let mut head = row()
        .w_full()
        .gap(8.0)
        .center_y()
        .px(12.0)
        .py(8.0)
        .child(text(p.title()).font(k.ty.ui_medium).color(k.c.text_base).truncate().grow(1.0).shrink());
    if !p.kind.is_empty() {
        head = head.child(Badge::new(kind_label(&p.kind)).variant(BadgeVariant::Subtle).build(k));
    }
    head = head.children(header_icons(k, p));
    if crate::fullscreen::expandable(p) {
        head = head.child(crate::fullscreen::expand_button(k));
    }
    head = head.child(
        IconButton::new(&glyphs::CLOSE)
            .variant(IconButtonVariant::GhostMuted)
            .label(if s.thread.is_some() { "Back to the crew thread" } else { "Close" })
            .on_press(|s: &mut App| s.close_panel())
            .build(k)
            .key("artifact-close"),
    );

    let mut meta = col().key("artifact-meta").w_full().gap(8.0).px(12.0).pb(8.0);
    if let Some(g) = &p.got {
        let v = &g.version;
        let (n, latest) = (v.version, g.artifact.version);
        let mut line = vec![format!("v{n} of {latest}")];
        if !v.thread_id.is_empty() {
            line.push(s.thread_name(&g.artifact.agent_id, &v.thread_id));
        }
        let day = crate::recent::short_day(&v.created_at);
        if !day.is_empty() {
            line.push(day);
        }
        // One secondary line; the version steps sit at its end, as in the full-screen bar.
        let step = |label: &str, key: &str, help: &str, to: u32, on: bool| {
            Button::new(label)
                .variant(ButtonVariant::Ghost)
                .control_size(ControlSize::Small)
                .help(help.to_string())
                .disabled(!on)
                .on_press(move |s: &mut App| s.open_version(to))
                .build(k)
                .key(key.to_string())
        };
        let mut info = row()
            .key("artifact-meta-line")
            .w_full()
            .gap(2.0)
            .center_y()
            .child(text(line.join(" · ")).key("artifact-meta-text").font(k.ty.small).color(k.c.text_faint).truncate().grow(1.0).shrink());
        if latest > 1 {
            info = info.child(step("‹", "artifact-older", "Older version", n.saturating_sub(1), n > 1)).child(step(
                "›",
                "artifact-newer",
                "Newer version",
                n + 1,
                n < latest,
            ));
        }
        meta = meta.child(info);
        if let Some(note) = v.note.as_deref().map(str::trim).filter(|n| !n.is_empty()) {
            meta = meta.child(version_note(k, p, note));
        }
    } else if let Some(f) = &p.file {
        meta = meta.child(copy_path(k, p, &f.path, k.ty.small.mono(), "artifact-path"));
    }
    if let Some(a) = actions(k, p) {
        meta = meta.child(a);
    }
    if let Some(n) = crate::download::note(k, p) {
        meta = meta.child(n);
    }
    // The artifact of a delivered task: the user accepts it, or asks for changes, right here.
    if let Some(g) = &p.got
        && let Some(t) = crate::tasks::delivered_task_of(s, &g.artifact.agent_id, &g.artifact)
    {
        let key = "artifact-delivered";
        let mut bar = col().key(key).w_full().gap(6.0).child(ui::para(
            text(format!("Delivered: {} is waiting for you to accept it.", t.task.title)).font(k.ty.small_medium).color(k.c.warning.icon),
        ));
        bar = bar.child(crate::tasks::delivery_buttons(s, k, key, &g.artifact.agent_id, &t.task.id));
        if let Some(f) = crate::tasks::changes_form(s, k, key, &g.artifact.agent_id, &t.task.id) {
            bar = bar.child(f);
        }
        meta = meta.child(bar);
    }

    let body = col().key("artifact-body").w_full().gap(8.0).px(12.0).pb(16.0).child(crate::annotate::document(s, k, cx, p, body(s, k, cx, p)));
    let mut panel = col().key("artifact-panel").on_key(crate::video::panel_key).w_full().h_full().min_h(0.0).child(head);
    // After the document is built: the counter reads its matches (`find.rs`).
    if let Some(bar) = crate::find::bar(s, k) {
        panel = panel.child(bar);
    }
    panel = panel.child(meta);
    if let Some(bar) = crate::annotate::bar(s, k, p) {
        panel = panel.child(bar);
    }
    panel.child(crate::fullscreen::scroller(s, body))
}

/// Past this many characters or lines a version note folds to a few lines.
const NOTE_FOLD_CHARS: usize = 160;
const NOTE_FOLD_H: f32 = 72.0;

/// The publisher's note on this version: markdown on a muted ground with a rule at its left,
/// folded to a few lines behind "Show more" when it is long.
fn version_note(k: &Kit, p: &Panel, note: &str) -> El {
    let long = note.chars().count() > NOTE_FOLD_CHARS || note.lines().count() > 3;
    let folded = long && !p.note_open;
    let mut md = col()
        .key("artifact-note-text")
        .w_full()
        .child(crate::links::markdown(note.to_string()).style(crate::feed::compact_markdown(k)).selectable(true).build(k));
    if folded {
        md = md.max_h(NOTE_FOLD_H).clip_fade(0.0, 0.0, 0.0, 14.0);
    }
    let mut body = col().grow(1.0).shrink().min_w(0.0).gap(2.0).child(md);
    if long {
        let label = if p.note_open { "Show less" } else { "Show more" };
        body = body.child(small_button(k, label, "artifact-note-toggle", |s| {
            if let Some(p) = s.artifacts.panel.as_mut() {
                p.note_open = !p.note_open;
            }
        }));
    }
    row()
        .key("artifact-note")
        .w_full()
        .radius(4.0)
        .fill(k.c.surface_weak)
        .child(el().w(2.0).fill(k.c.border_base))
        .child(col().grow(1.0).shrink().min_w(0.0).px(10.0).py(6.0).child(body))
}

fn small_button(k: &Kit, label: &str, key: &str, f: impl Fn(&mut App) + 'static) -> El {
    Button::new(label).variant(ButtonVariant::Ghost).control_size(ControlSize::Small).on_press(f).build(k).key(key.to_string())
}

static FOLDER: Icon = Icon {
    name: "helm-folder",
    view: 16.0,
    body: r#"<path d="M2.5 4.5C2.5 3.95 2.95 3.5 3.5 3.5H6.3L7.8 5H12.5C13.05 5 13.5 5.45 13.5 6V11.5C13.5 12.05 13.05 12.5 12.5 12.5H3.5C2.95 12.5 2.5 12.05 2.5 11.5Z" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round" fill="none"/>"#,
};

/// A file path in a header (the panel's meta, the full-screen bar): a button that copies the
/// whole path and reads "Copied" for a moment. It wins over the full-screen bar's window drag.
pub fn copy_path(k: &Kit, p: &Panel, path: &str, font: rune::TextStyle, key: &str) -> El {
    let full = path.to_string();
    let shown = if p.path_copied.is_some() { "Copied".to_string() } else { path.to_string() };
    text(shown)
        .key(key.to_string())
        .font(font)
        .color(k.c.text_faint)
        .truncate()
        .role("button")
        .label("Copy path")
        .help(format!("Click to copy path\n{path}"))
        .focusable(true)
        .cursor(rune::Cursor::Pointer)
        .radius(3.0)
        .hover_fill(k.c.surface_raised_hover)
        .on_press(move |s: &mut App, tx: &mut rune::Tx| {
            tx.copy(full.clone());
            let due = tx.clock() + COPIED_SECS;
            if let Some(p) = s.artifacts.panel.as_mut() {
                p.path_copied = Some(due);
            }
            tx.wake_at(due);
        })
}

/// How long the path reads "Copied".
const COPIED_SECS: f64 = 1.5;

/// Every frame (`main.rs` `poll`): put the path back once "Copied" has shown. True when it did.
pub fn poll_copied(s: &mut App, now: f64) -> bool {
    let Some(p) = s.artifacts.panel.as_mut() else { return false };
    if p.path_copied.is_some_and(|due| now + 1e-3 >= due) {
        p.path_copied = None;
        return true;
    }
    false
}

/// The header's icon actions, in the panel and full screen: download an artifact's version
/// (`download.rs`) and reveal its file in Finder (the comment button is in the comment bar).
pub fn header_icons(k: &Kit, p: &Panel) -> Vec<El> {
    let mut v: Vec<El> = crate::download::button(k, p).into_iter().collect();
    // An image's Copy and Share (`image_actions.rs`), once it shows.
    if p.kind == "image"
        && let Some((px, size)) = p.picture.as_ref().and_then(Picture::shown)
    {
        let title = crate::attach::describe(Some(&p.title()), Some(size));
        v.extend(crate::image_actions::buttons(k, "artifact-image", &title, &px, p.path()));
    }
    if let Some(path) = p.path().map(str::to_string) {
        v.push(
            IconButton::new(&FOLDER)
                .variant(IconButtonVariant::GhostMuted)
                .label("Reveal in Finder")
                .on_press(move |_: &mut App| reveal(&path))
                .build(k)
                .key("artifact-reveal"),
        );
    }
    v
}

/// Open in the browser or Preview; None when there are none. (The source
/// view is full screen's; comment and reveal are header icons.)
fn actions(k: &Kit, p: &Panel) -> Option<El> {
    let mut any = false;
    let mut r = row().key("artifact-actions").w_full().gap(4.0).flex_wrap().center_y();
    if let Some(path) = p.path().map(str::to_string) {
        // Pages open in the browser; the other kinds are shown here already.
        if p.kind == "html" {
            any = true;
            let open = path.clone();
            let furl = file_url(&path);
            r = r.child(
                crate::feed::icon_action(&glyphs::COPY, "Copy link", "Copy link")
                    .on_press(move |s: &mut App, tx: &mut rune::Tx| copied_link(s, tx, &furl))
                    .build(k)
                    .key("artifact-copy-link"),
            );
            r = r.child(small_button(k, "Open in browser", "artifact-open", move |_| spawn_open(&[&open])));
        }
        if p.kind == "image" {
            any = true;
            r = r.child(crate::lightbox::open_in_preview(k, "artifact-preview", path));
        }
    }
    any.then_some(r)
}

fn note(k: &Kit, t: impl Into<String>) -> El {
    ui::para(text(t.into()).font(k.ty.small).color(k.c.text_faint))
}

pub fn body(s: &App, k: &Kit, cx: &Cx<App>, p: &Panel) -> El {
    if let Some(e) = &p.error {
        return ui::para(text(e.clone()).font(k.ty.ui).color(k.c.danger.icon));
    }
    if p.target.is_some() && p.got.is_none() {
        return note(k, "Loading…");
    }
    let source = |lang: &str, t: &str| {
        // A document's source is shown whole; other sources are shortened.
        let (shown, cut) = if lang == "markdown" { (t.to_string(), false) } else { clipped(t) };
        let doc = fenced(lang, &shown);
        let found = crate::find::highlights(s, k, &doc, Vec::new());
        let mut c = col().w_full().gap(6.0).child(Markdown::new(doc).selectable(true).highlights(found).build(k));
        if cut {
            c = c.child(note(k, "Shortened here; the file has the rest."));
        }
        c
    };
    match (p.kind.as_str(), &p.text) {
        ("markdown", Some(t)) if p.show_source => source("markdown", p.written.as_ref().unwrap_or(t)),
        ("markdown", Some(t)) => {
            // Whole: a shortened document would hide decisions the header counts as open.
            let shown = t.as_str();
            let comments = if p.got.is_some() { crate::annotate::highlights(k, p) } else { Vec::new() };
            let segs = crate::decide::panel_segments(p);
            let doc = col().key(crate::annotate::DOC_KEY).w_full().on_selection_change(|s: &mut App, change, _| s.on_doc_selection(change));
            let doc = if segs.is_empty() {
                let md = crate::diagram_zoom::zoomable(crate::doc_links::markdown(shown.to_string(), p, k), s, k, "")
                    .selectable(true)
                    .highlights(crate::find::highlights(s, k, shown, comments));
                doc.child(md.build(k))
            } else {
                // Cut at the `::decision` blocks: find sees only the text drawn as text.
                let all = crate::find::highlights(s, k, &crate::decide::masked(shown, &segs), comments);
                doc.gap(14.0).children(crate::decide::document(s, k, p, shown, &segs, &all))
            };
            col().w_full().gap(6.0).children(crate::doc_links::note(k, p)).child(doc)
        }
        ("mermaid", Some(t)) if p.show_source => source("", t),
        ("mermaid", Some(t)) => crate::diagram_zoom::zoomable(Markdown::new(fenced("mermaid", t)), s, k, "").build(k),
        ("svg", Some(t)) if p.show_source => source("xml", t),
        ("html", _) => match (&p.got, p.target.clone()) {
            (Some(g), Some(t)) => match page_preview(s, k, "artifact-page-preview", &g.version, &g.version.title, t) {
                Some(preview) => preview,
                None => note(k, "No preview of this page. It opens in your browser, with no network access."),
            },
            _ => note(k, "Nothing to show."),
        },
        ("text", Some(t)) => source("", t),
        _ => match &p.picture {
            Some(pic) => picture(s, k, cx, p, pic),
            None => note(k, "Nothing to show."),
        },
    }
}

/// The key of a panel SVG's zoomable frame.
pub const SVG_ZOOM_KEY: &str = "diagram-zoom-svg";

/// An SVG raster for the zoom the panel shows it at: the same drawing at more pixels a point.
fn sharp_svg(s: &App, p: &Panel, key: &str, width: f32) -> Option<Picture> {
    let scale = s.diagram_zoom.sharp_scale(key);
    if scale <= 2.0 && width <= 640.0 {
        return None;
    }
    let c = s.media.cache.as_ref()?;
    let i = match (&p.text, &p.file) {
        (Some(t), _) => c.svg(t.as_bytes().to_vec(), width, scale),
        (None, Some(f)) => c.file(&f.path, width, scale),
        _ => return None,
    };
    Some(Picture::Image(i, None))
}

/// The panel's SVG for the diagram overlay, rasterized for `width` points at its zoom, and the
/// size it says it has.
pub fn alone_svg(s: &App, p: &Panel, width: f32) -> Option<(rune::Pixels, [f32; 2])> {
    let (px, (w, h)) = p.picture.as_ref()?.shown()?;
    let key = crate::diagram_zoom::ALONE_KEY;
    let shown = sharp_svg(s, p, key, width).and_then(|sharp| sharp.shown()).map(|(px, _)| px).unwrap_or(px);
    Some((shown, [w.max(1) as f32, h.max(1) as f32]))
}

fn picture(s: &App, k: &Kit, cx: &Cx<App>, p: &Panel, pic: &Picture) -> El {
    if let Some(why) = pic.failed() {
        return note(k, &why);
    }
    let Some((px, (w, h))) = pic.shown() else { return note(k, "Loading…") };
    let ratio = w.max(1) as f32 / h.max(1) as f32;
    if p.kind == "svg" {
        // Zoomed in place, from a raster at the zoom once it decodes (the 2× one until then).
        let shown = sharp_svg(s, p, SVG_ZOOM_KEY, 640.0).and_then(|sharp| sharp.shown()).map(|(px, _)| px).unwrap_or(px);
        let drawing = el().key("artifact-picture").role("image").label(p.title()).w_full().h_full().pixels_fit(&shown, rune::SurfaceFit::Fit);
        return crate::diagram_zoom::frame(&s.diagram_zoom, k, SVG_ZOOM_KEY, drawing, Some(crate::diagram_zoom::Alone::Svg))
            .max_w((w as f32 / 2.0).max(64.0))
            .aspect_ratio(ratio)
            .radius(6.0);
    }
    let what = crate::attach::describe(Some(&p.title()), Some((w, h)));
    // SVGs open in their rasterized form; the file itself is markup, not a picture for Preview.
    let path = (p.kind == "image").then(|| p.path().map(str::to_string)).flatten();
    let viewing = crate::attach::Viewing { title: what.clone(), pixels: px.clone(), size: Some((w, h)), path };
    // Its own size at 2x at most, up to the panel's width. An artifact's image takes comments (a
    // click is a pin, a drag a region) and enlarges from its corner button (`picture.rs`).
    if crate::picture::takes(p) {
        let max_w = if s.is_expanded() { w as f32 } else { (w as f32 / 2.0).max(64.0) };
        return crate::picture::surface(s, k, cx, p, viewing, max_w, ratio);
    }
    // A plain file's image: a click opens it larger, a right-click copies or shares it.
    let picture = el().key("artifact-picture");
    let picture = crate::image_actions::with_menu(picture, viewing.title.clone(), px.clone(), viewing.path.clone());
    picture
        .role("button")
        .label(format!("Enlarge image {what}"))
        .focusable(true)
        .cursor(rune::Cursor::Pointer)
        .help(crate::lightbox::ENLARGE)
        .on_press(move |s: &mut App| s.show_image(viewing.clone()))
        .w_full()
        // Expanded, it fills the room `fullscreen::view` fits it to, up to its own pixels.
        .max_w(if s.is_expanded() { w as f32 } else { (w as f32 / 2.0).max(64.0) })
        .aspect_ratio(ratio)
        .radius(6.0)
        .pixels_fit(&px, rune::SurfaceFit::Fit)
}

/// One card per artifact the text links, or None.
pub fn cards(s: &App, k: &Kit, key: &str, md: &str) -> Option<El> {
    let links = links_in(md);
    if links.is_empty() {
        return None;
    }
    let mut c = col().key(format!("{key}-artifacts")).w_full().gap(6.0);
    for (i, (label, t)) in links.into_iter().enumerate() {
        c = c.child(card(s, k, &format!("{key}-artifact-{i}"), &label, t));
    }
    Some(c)
}

/// Aspect ratio of a page preview (the top of the page, as wide as Quick Look laid it out).
const PREVIEW_RATIO: f32 = 16.0 / 10.0;

/// What a page's preview shows now.
#[derive(Clone)]
pub enum PreviewShown {
    /// helmd is rendering it, or the PNG is decoding.
    Pending,
    Ready(rune::Pixels),
    /// No preview: rendering failed, or images cannot be shown in this run.
    None,
}

pub fn preview_of(s: &App, v: &ArtifactVersion) -> PreviewShown {
    if v.kind != "html" || v.preview_failed {
        return PreviewShown::None;
    }
    let Some(path) = &v.preview else { return PreviewShown::Pending };
    match s.media.file(path) {
        Some(crate::attach::FileImage::Ready(px)) => PreviewShown::Ready(px),
        Some(crate::attach::FileImage::Loading) => PreviewShown::Pending,
        None => PreviewShown::None,
    }
}

/// A page's preview, the top of the page; a click opens it in the browser. A placeholder while
/// it is being rendered, None when there is none.
fn page_preview(s: &App, k: &Kit, key: &str, v: &ArtifactVersion, title: &str, t: Target) -> Option<El> {
    let frame = el()
        .key(key.to_string())
        .role("button")
        .label(format!("Open {title} in browser"))
        .help(format!("Open {title} in browser"))
        .focusable(true)
        .cursor(rune::Cursor::Pointer)
        .on_press(move |s: &mut App| s.open_page(t.clone()))
        .w_full()
        .aspect_ratio(PREVIEW_RATIO)
        .radius(6.0)
        .border(1.0, k.c.border_weak);
    Some(match preview_of(s, v) {
        PreviewShown::Ready(px) => frame.pixels_fit(&px, rune::SurfaceFit::Fill).surface_anchor(rune::Align::Start, rune::Align::Start),
        PreviewShown::Pending => {
            frame.fill(k.c.surface_raised_hover).center().child(text("Rendering preview…").font(k.ty.small).color(k.c.text_faint))
        }
        PreviewShown::None => return None,
    })
}

fn card(s: &App, k: &Kit, key: &str, label: &str, t: Target) -> El {
    let known = s.artifacts.known(&t);
    if let Some(a) = known.filter(|a| is_page(a, &t)) {
        return page_card(s, k, key, a, t);
    }
    let title = known.map_or_else(|| if label.is_empty() { t.id.clone() } else { label.to_string() }, |a| a.title.clone());
    let mut sub = Vec::new();
    if let Some(a) = known {
        sub.push(kind_label(&a.kind).to_string());
    }
    // A video shows its poster in place of the kind mark, and its duration.
    let video = known.filter(|a| a.kind == "video").and_then(|a| linked_version(a, &t)).map(|v| crate::video::card_facts(s, &t.agent_id, &t.id, v));
    if let Some(d) = video.as_ref().and_then(|v| v.1) {
        sub.push(crate::video::short_clock(d));
    }
    match (t.version, known.map(|a| a.version)) {
        (Some(v), Some(latest)) if v < latest => sub.push(format!("v{v} of {latest}")),
        (Some(v), _) => sub.push(format!("v{v}")),
        (None, Some(latest)) => sub.push(format!("v{latest}")),
        (None, None) => {}
    }
    let mark = match &video {
        Some((poster, _)) => crate::video::card_poster(s, &format!("{key}-poster"), poster.as_deref()),
        None => kind_mark(k),
    };
    let open = s.artifacts.panel.as_ref().and_then(|p| p.target.as_ref()).is_some_and(|o| o.agent_id == t.agent_id && o.id == t.id);
    let mut info = col().gap(2.0).grow(1.0).shrink().child(ui::line(text(title.clone()).font(k.ty.ui_medium).color(k.c.text_base)));
    if !sub.is_empty() {
        info = info.child(ui::line(text(sub.join(" · ")).font(k.ty.small).color(k.c.text_faint)));
    }
    row()
        .key(key.to_string())
        .role("button")
        .label(format!("Open artifact {title}"))
        .help("Open full screen (⌘-click: open in the side panel)")
        .focusable(true)
        .cursor(rune::Cursor::Pointer)
        .w_full()
        .max_w(420.0)
        .gap(10.0)
        .center_y()
        .px(12.0)
        .py(8.0)
        .radius(10.0)
        .fill(if open { k.c.surface_raised_hover } else { k.c.surface_raised_base })
        .hover_fill(k.c.surface_raised_hover)
        .border(1.0, k.c.border_weak)
        .on_press(move |s: &mut App| {
            let m = s.markup.held;
            if m.cmd || m.alt { s.open_artifact(t.clone()) } else { s.open_artifact_expanded(t.clone()) }
        })
        .child(mark)
        .child(info)
        // The thread that published it (a thread's id; an agent's own thread shows none).
        .children(
            known
                .map(|a| a.thread_id.as_str())
                .filter(|id| crate::feed::is_work_thread(id))
                .map(|id| crate::feed::thread_chip(k, format!("{key}-thread"), id)),
        )
        .child(text("Open").font(k.ty.small_medium).color(k.c.text_accent))
}

/// An HTML artifact's card: its preview (or none), title, and "Open in browser"; a click
/// anywhere opens the page in the browser.
fn page_card(s: &App, k: &Kit, key: &str, a: &Artifact, t: Target) -> El {
    let v = linked_version(a, &t).cloned().unwrap_or_default();
    let title = if v.title.is_empty() { a.title.clone() } else { v.title.clone() };
    let mut sub = vec![kind_label("html").to_string()];
    match t.version {
        Some(n) if n < a.version => sub.push(format!("v{n} of {}", a.version)),
        _ => sub.push(format!("v{}", t.version.unwrap_or(a.version))),
    }
    if crate::feed::is_work_thread(&a.thread_id) {
        sub.push(a.thread_id.clone());
    }
    let info = col()
        .gap(2.0)
        .grow(1.0)
        .shrink()
        .min_w(96.0)
        .child(ui::line(text(title.clone()).font(k.ty.ui_medium).color(k.c.text_base)))
        .child(ui::line(text(sub.join(" · ")).font(k.ty.small).color(k.c.text_faint)));
    let foot = row()
        .w_full()
        .gap(10.0)
        .flex_wrap()
        .center_y()
        .child(kind_mark(k))
        .child(info)
        .child(copy_link_button(k, t.clone()).key(format!("{key}-copy-link")))
        .child(text("Open in browser").font(k.ty.small_medium).color(k.c.text_accent));
    let open = t.clone();
    col()
        .key(key.to_string())
        .role("button")
        .label(format!("Open {title} in browser"))
        .focusable(true)
        .cursor(rune::Cursor::Pointer)
        .w_full()
        .max_w(420.0)
        .gap(8.0)
        .px(8.0)
        .py(8.0)
        .radius(10.0)
        .fill(k.c.surface_raised_base)
        .hover_fill(k.c.surface_raised_hover)
        .border(1.0, k.c.border_weak)
        .on_press(move |s: &mut App| s.open_page(open.clone()))
        .children(page_preview(s, k, &format!("{key}-preview"), &v, &title, t))
        .child(foot.px(4.0))
}

/// The URL "Open in browser" opens: the page's file on disk (`open <path>`), as a file URL.
fn file_url(path: &str) -> String {
    let mut out = String::from("file://");
    for b in path.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'/' | b'-' | b'_' | b'.' | b'~' => out.push(b as char),
            _ => out.push_str(&format!("%{b:02X}")),
        }
    }
    out
}

fn copied_link(s: &mut App, tx: &mut rune::Tx, url: &str) {
    tx.copy(url.to_string());
    s.set_notice(crate::notice::Notice::success("Link copied."));
}

/// A copy-link icon button for a page card: fetches the page's path, then copies its file URL.
fn copy_link_button(k: &Kit, t: Target) -> El {
    crate::feed::icon_action(&glyphs::COPY, "Copy link", "Copy link")
        .on_press(move |s: &mut App, _: &mut rune::Tx| {
            s.call_public("artifact.get", get_params(&t), |s, tx, reply| {
                if let Ok(v) = reply {
                    let got: ArtifactGetResult = serde_json::from_value(v).unwrap_or_default();
                    if got.version.kind == "html" {
                        copied_link(s, tx, &file_url(&got.path));
                    }
                }
            });
        })
        .build(k)
}

fn kind_mark(k: &Kit) -> El {
    el().size(8.0, 28.0).radius(3.0).fill(k.c.text_accent)
}

/// One output file: title (or name), kind and day; a click opens it (see the module notes).
fn file_row(s: &App, k: &Kit, key: String, agent_id: &str, f: &OutputFile, with_thread: bool) -> El {
    let name = f.title.clone().filter(|t| !t.is_empty()).unwrap_or_else(|| file_name(&f.path));
    let mut sub = vec![kind_label(&f.kind).to_string()];
    if with_thread {
        sub.push(s.thread_name(agent_id, &f.thread_id));
    }
    let day = crate::recent::short_day(&f.time);
    if !day.is_empty() {
        sub.push(day);
    }
    if f.missing {
        sub.push("gone".into());
    }
    let reveals = f.kind != "artifact" && file_kind(&f.path) == FileKind::Other;
    let (cid, file) = (agent_id.to_string(), f.clone());
    row()
        .key(key)
        .role("button")
        .label(format!("{} {name}", if reveals { "Reveal" } else { "Open" }))
        .help(f.path.clone())
        .focusable(true)
        .cursor(rune::Cursor::Pointer)
        .w_full()
        .gap(8.0)
        .center_y()
        .px(6.0)
        .py(3.0)
        .radius(6.0)
        .hover_fill(k.c.surface_raised_hover)
        .on_press(move |s: &mut App| s.open_output(&cid, &file))
        .child(ui::line(text(name).font(k.ty.ui).color(if f.missing { k.c.text_faint } else { k.c.text_base })).grow(1.0))
        .child(ui::line(text(sub.join(" · ")).font(k.ty.small).color(k.c.text_faint)).max_w(200.0))
}

/// The inspector's "Files (n)" row for the open thread, opening to its list; None without files.
pub fn thread_files(s: &App, k: &Kit, agent_id: &str, thread_id: &str) -> Option<El> {
    let files = s.artifacts.of_thread(agent_id, thread_id);
    if files.is_empty() {
        return None;
    }
    let open = s.artifacts.files_open.contains(thread_id);
    let tid = thread_id.to_string();
    let mut c = col().key("thread-files").w_full().gap(2.0).child(
        row()
            .key("thread-files-toggle")
            .role("button")
            .label(if open { "Hide files" } else { "Show files" })
            .focusable(true)
            .cursor(rune::Cursor::Pointer)
            .gap(6.0)
            .on_press(move |s: &mut App| {
                if !s.artifacts.files_open.remove(&tid) {
                    s.artifacts.files_open.insert(tid.clone());
                }
            })
            .child(text(format!("{} Files ({})", if open { "▾" } else { "▸" }, files.len())).font(k.ty.small_medium).color(k.c.text_muted)),
    );
    if open {
        for (i, f) in files.into_iter().enumerate() {
            c = c.child(file_row(s, k, format!("thread-file-{i}"), agent_id, f, false));
        }
    }
    Some(c)
}

/// The agent pane's "Files" section: its threads' output files, newest first.
pub fn agent_files(s: &App, k: &Kit, agent_id: &str) -> Option<El> {
    let files = s.artifacts.outputs.get(agent_id).filter(|f| !f.is_empty())?;
    let all = s.artifacts.show_all.contains(agent_id);
    let mut c =
        col().key("agent-files").w_full().gap(6.0).child(text(format!("Files ({})", files.len())).font(k.ty.small_medium).color(k.c.text_faint));
    for (i, f) in files.iter().take(if all { usize::MAX } else { AGENT_FILES }).enumerate() {
        c = c.child(file_row(s, k, format!("agent-file-{i}"), agent_id, f, true));
    }
    if files.len() > AGENT_FILES {
        let id = agent_id.to_string();
        let label = if all { "Show fewer".to_string() } else { format!("Show all {}", files.len()) };
        c = c.child(small_button(k, &label, "agent-files-all", move |s| {
            if !s.artifacts.show_all.remove(&id) {
                s.artifacts.show_all.insert(id.clone());
            }
        }));
    }
    Some(c)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_artifact_links() {
        assert_eq!(
            parse_link("helm://artifact/helm/design-notes"),
            Some(Target { agent_id: "helm".into(), id: "design-notes".into(), version: None })
        );
        assert_eq!(parse_link("helm://artifact/helm/plan?v=3").and_then(|t| t.version), Some(3));
        for bad in [
            "helm://artifact/helm",
            "helm://artifact/helm/Plan",
            "helm://artifact/helm/a/b",
            "helm://artifact/helm/a?v=x",
            "helm://artifact/helm/a?v=0",
            "https://x.dev/a",
        ] {
            assert_eq!(parse_link(bad), None, "{bad}");
        }
    }

    #[test]
    fn finds_each_linked_artifact_once() {
        let md = "See [Plan](helm://artifact/b/plan) and the [diagram](helm://artifact/b/flow?v=2), then [Plan v2](helm://artifact/b/plan?v=2). [web](https://x.dev)";
        let links = links_in(md);
        assert_eq!(links.len(), 2);
        assert_eq!(links[0].0, "Plan");
        assert_eq!(links[0].1.version, Some(2), "the last link's version");
        assert_eq!(links[1].1.id, "flow");
        assert!(links_in("no links here").is_empty());
    }

    #[test]
    fn opens_by_extension_and_reveals_the_rest() {
        assert_eq!(file_kind("/r/notes.md"), FileKind::Markdown);
        assert_eq!(file_kind("/r/shot.PNG"), FileKind::Image);
        assert_eq!(file_kind("/r/chart.svg"), FileKind::Svg);
        assert_eq!(file_kind("/r/out.log"), FileKind::Text);
        assert_eq!(file_kind("/r/page.html"), FileKind::Html);
        for other in ["/r/run.sh", "/r/Tool.app", "/r/x.command", "/r/noext"] {
            assert_eq!(file_kind(other), FileKind::Other, "{other}");
        }
    }

    #[test]
    fn fences_hold_any_body() {
        assert_eq!(fenced("html", "<p>"), "```html\n<p>\n```");
        assert!(fenced("", "a\n```\nb").starts_with("````\n"));
    }

    #[test]
    fn clips_long_sources() {
        let long = "x".repeat(MAX_SHOWN_CHARS + 5);
        let (shown, cut) = clipped(&long);
        assert!(cut);
        assert_eq!(shown.len(), MAX_SHOWN_CHARS);
        assert!(!clipped("short").1);
    }

    #[test]
    fn opening_a_file_by_kind() {
        let dir = std::env::temp_dir().join(format!("helm-artifacts-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let md = dir.join("notes.md");
        std::fs::write(&md, "# Notes\n").unwrap();
        let mut s = App::default();
        let file = OutputFile { path: md.to_string_lossy().into(), thread_id: "b-3".into(), kind: "report".into(), ..Default::default() };
        s.open_output("b", &file);
        let p = s.artifacts.panel.as_ref().expect("a panel");
        assert_eq!((p.kind.as_str(), p.text.as_deref()), ("markdown", Some("# Notes\n")));
        assert!(s.inspector.is_open());
        // A script is revealed, not opened, and leaves the panel alone.
        s.close_panel();
        assert!(!s.inspector.is_open());
        s.open_output("b", &OutputFile { path: "/tmp/run.sh".into(), kind: "file".into(), ..Default::default() });
        assert!(s.artifacts.panel.is_none());
        // An artifact entry opens the artifact (loading until helmd answers).
        s.open_output("b", &OutputFile { kind: "artifact".into(), artifact_id: Some("plan".into()), ..Default::default() });
        assert_eq!(s.artifacts.panel.as_ref().and_then(|p| p.target.as_ref()).map(|t| t.id.as_str()), Some("plan"));
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn a_new_version_refreshes_only_a_panel_on_the_latest() {
        let mut s = App::default();
        s.open_artifact(Target { agent_id: "b".into(), id: "plan".into(), version: Some(1) });
        let a = Artifact { id: "plan".into(), agent_id: "b".into(), version: 2, title: "Plan".into(), ..Default::default() };
        s.on_artifact_event("artifact.published", "b", Some(&a));
        assert_eq!(s.artifacts.panel.as_ref().and_then(|p| p.target.as_ref()).and_then(|t| t.version), Some(1));
        assert_eq!(s.artifacts.known(&Target { agent_id: "b".into(), id: "plan".into(), version: None }).map(|a| a.version), Some(2));
    }

    /// One link handler for every message: an artifact link opens the panel, other links never
    /// do (web and mailto ones go to the browser through `links::open`).
    #[test]
    fn artifact_links_open_the_panel_and_others_do_not() {
        let mut s = App::default();
        for url in ["https://example.com", "mailto:me@example.com", "javascript:alert(1)", "docs/plan.md"] {
            s.open_link(url);
            assert!(s.artifacts.panel.is_none(), "{url}");
        }
        s.open_link("helm://artifact/b/plan?v=2");
        let target = s.artifacts.panel.as_ref().and_then(|p| p.target.clone());
        assert_eq!(target, Some(Target { agent_id: "b".into(), id: "plan".into(), version: Some(2) }));
    }

    fn page(id: &str, versions: u32) -> Artifact {
        let versions = (1..=versions)
            .map(|v| ArtifactVersion { version: v, kind: "html".into(), title: "Pricing".into(), file: format!("v{v}.html"), ..Default::default() })
            .collect();
        Artifact { id: id.into(), agent_id: "b".into(), kind: "html".into(), title: "Pricing".into(), version: 2, versions, ..Default::default() }
    }

    /// An HTML page never reaches the panel from a click: a known page goes straight to the
    /// browser, and one the app learns is a page from `artifact.get` opens there and closes the
    /// panel. A panel following the latest version keeps it, as its preview (never the source).
    #[test]
    fn html_artifact_links_open_the_browser_not_the_panel() {
        let mut s = App::default();
        s.artifacts.remember(page("pricing", 2));
        for url in ["helm://artifact/b/pricing", "helm://artifact/b/pricing?v=1"] {
            s.open_link(url);
            assert!(s.artifacts.panel.is_none(), "{url}");
            assert!(!s.inspector.is_open(), "{url}");
        }
        // Not known yet: the panel starts loading, then the reply says it is a page.
        take_spawned();
        s.open_link("helm://artifact/b/landing");
        assert!(s.artifacts.panel.is_some());
        let a = page("landing", 2);
        let got = ArtifactGetResult { version: a.versions[1].clone(), artifact: a, path: "/d/landing/v2.html".into(), text: Some("<p>".into()) };
        s.on_artifact_got(got.clone(), false);
        assert_eq!(take_spawned(), ["/d/landing/v2.html"]);
        assert!(s.artifacts.panel.is_none() && !s.inspector.is_open());
        // Following a new latest version: the panel keeps the page, without its source.
        s.artifacts.panel = Some(Panel { target: Some(Target { agent_id: "b".into(), id: "landing".into(), version: None }), ..Default::default() });
        s.on_artifact_got(got, true);
        assert!(take_spawned().is_empty());
        let p = s.artifacts.panel.as_ref().unwrap();
        assert_eq!((p.kind.as_str(), p.text.as_deref()), ("html", None));
        assert!(!crate::find::searchable(p) && !crate::fullscreen::expandable(p));
    }

    /// The needs-you link icon of a page says it opens the browser.
    #[test]
    fn a_page_link_icon_opens_the_browser() {
        let mut s = App::default();
        s.artifacts.remember(page("pricing", 2));
        s.artifacts.remember(Artifact {
            id: "plan".into(),
            agent_id: "b".into(),
            kind: "markdown".into(),
            title: "Plan".into(),
            version: 1,
            ..Default::default()
        });
        let view = |s: &App, cx: &mut rune::Cx<App>| {
            let k = rune_theme_opencode::kit(cx.system_dark());
            row().children(crate::feed::link_action(s, k, "page-link", Some("helm://artifact/b/pricing"))).children(crate::feed::link_action(
                s,
                k,
                "doc-link",
                Some("helm://artifact/b/plan"),
            ))
        };
        let mut rt = rune::Runtime::new(s, view, (400.0, 100.0), rune::Env::new(true, 1.0));
        rt.frame(0.0);
        let tree = rt.a11y_json();
        assert!(tree.contains("Open Pricing in browser"), "{tree}");
        assert!(tree.contains("Open design doc: Plan"), "{tree}");
        let (x, y) = rt.find("page-link").unwrap();
        rt.pointer_down(x, y);
        rt.pointer_up(x, y);
        rt.frame(1.0 / 60.0);
        assert!(rt.state.artifacts.panel.is_none(), "the page did not open in the panel");
    }

    /// A page's card shows its preview once the PNG is there, a placeholder while helmd renders
    /// it, and only the title and Open in browser when there is none; a click opens the browser.
    #[test]
    fn page_cards_show_the_preview_or_fall_back() {
        let mut s = App::default();
        let mut ready = page("ready", 2);
        ready.versions[1].preview = Some("/d/ready/v2.preview.png".into());
        s.media.samples.insert("/d/ready/v2.preview.png".into(), crate::attach::sample_pixels(16, 10, [0, 0, 0], [255, 255, 255]));
        let pending = page("pending", 2);
        let mut failed = page("failed", 2);
        failed.versions[1].preview_failed = true;
        for a in [ready, pending, failed] {
            s.artifacts.remember(a);
        }
        let view = |s: &App, cx: &mut rune::Cx<App>| {
            let md = "[a](helm://artifact/b/ready) [b](helm://artifact/b/pending) [c](helm://artifact/b/failed)";
            let k = rune_theme_opencode::kit(cx.system_dark());
            col().w(600.0).child(cards(s, k, "m", md).unwrap())
        };
        let mut rt = rune::Runtime::new(s, view, (600.0, 1400.0), rune::Env::new(true, 1.0));
        rt.frame(0.0);
        assert!(matches!(preview_of(&rt.state, &rt.state.artifacts.known[&("b".into(), "ready".into())].versions[1]), PreviewShown::Ready(_)));
        assert!(rt.find("m-artifact-0-preview").is_some(), "the rendered preview");
        assert!(rt.find("m-artifact-1-preview").is_some(), "a placeholder while rendering");
        assert!(rt.find("m-artifact-2-preview").is_none(), "no preview: title and Open in browser");
        assert!(rt.find("m-artifact-2").is_some());
        let (x, y) = rt.find("m-artifact-0-preview").unwrap();
        rt.pointer_down(x, y);
        rt.pointer_up(x, y);
        rt.frame(1.0 / 60.0);
        assert!(rt.state.artifacts.panel.is_none(), "a click goes to the browser, not the panel");
    }

    /// A feed card opens its artifact full screen; ⌘-click opens the side panel instead.
    #[test]
    fn a_card_click_opens_full_screen_and_cmd_click_the_panel() {
        let view = |s: &App, cx: &mut rune::Cx<App>| {
            let k = rune_theme_opencode::kit(cx.system_dark());
            col().w(600.0).child(cards(s, k, "feed-x-y", "[Plan](helm://artifact/b/plan)").unwrap())
        };
        let mut rt = rune::Runtime::new(App::default(), view, (600.0, 400.0), rune::Env::new(true, 1.0));
        rt.frame(0.0);
        let (x, y) = rt.find("feed-x-y-artifact-0").unwrap();
        rt.pointer_down(x, y);
        rt.pointer_up(x, y);
        rt.frame(1.0 / 60.0);
        assert!(rt.state.artifacts.panel.is_some());
        assert!(rt.state.artifacts.full.on, "a click opens full screen");
        rt.state.artifacts.full.on = false;
        rt.state.close_panel();
        rt.state.markup.held = rune::Mods { cmd: true, ..Default::default() };
        rt.frame(2.0 / 60.0);
        rt.pointer_down(x, y);
        rt.pointer_up(x, y);
        rt.frame(3.0 / 60.0);
        assert!(rt.state.artifacts.panel.is_some(), "⌘-click opens the panel");
        assert!(!rt.state.artifacts.full.on);
    }

    #[test]
    fn a_preview_event_updates_the_known_version() {
        let mut s = App::default();
        s.artifacts.remember(page("pricing", 2));
        let event: HelmEvent = serde_json::from_value(json!({ "type": "artifact.preview", "agentId": "b", "artifactId": "pricing",
            "version": 2, "preview": "/d/pricing/v2.preview.png" }))
        .unwrap();
        s.on_artifact_preview(&event);
        let a = &s.artifacts.known[&("b".into(), "pricing".into())];
        assert_eq!(a.versions[1].preview.as_deref(), Some("/d/pricing/v2.preview.png"));
        assert!(a.versions[0].preview.is_none());
        let event: HelmEvent = serde_json::from_value(json!({ "type": "artifact.preview", "agentId": "b", "artifactId": "pricing",
            "version": 1, "failed": true }))
        .unwrap();
        s.on_artifact_preview(&event);
        assert!(s.artifacts.known[&("b".into(), "pricing".into())].versions[0].preview_failed);
    }
}
