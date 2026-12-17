//! Relative links in a markdown artifact (`[mockup](landing-page-mockup.html)`,
//! `[shots](landing-page/)`): they name files next to the document the publisher wrote, in its
//! worktree. helmd resolves them (`artifact.resolveLink`: relative paths only, never outside the
//! publisher's worktree, and the target must exist); the app opens the result:
//!
//! - an HTML file in the default browser, as a `file://` URL (a mockup's relative fonts and
//!   images load, which the panel's no-network page view would block);
//! - a folder in Finder (a bundle such as `X.app` is revealed instead, so nothing launches);
//! - Markdown, text and images with their default app; anything else is revealed in Finder.
//!
//! A link that does not resolve leaves a note above the document. Only artifact documents get
//! this: chat and feed Markdown have no base, so [`crate::links::openable`] keeps their relative
//! links inert.

use std::collections::HashMap;
use std::path::Path;

use rune::{El, row, text};
use rune_kit::{Button, ButtonVariant, ControlSize, Kit, Markdown};
use serde_json::json;

use crate::artifacts::{FileKind, Panel, Target, file_kind, reveal, spawn_open};
use crate::protocol::ArtifactResolveLinkResult;
use crate::state::App;
use crate::ui;

/// Links looked up when a document opens, at most (for their tooltips).
const PREFETCH_MAX: usize = 20;

/// Whether `url` is a relative path a document may link to: no scheme, not absolute or under
/// `~`, not just an in-page `#anchor`, no whitespace or control characters.
pub fn is_relative(url: &str) -> bool {
    let url = url.trim();
    if url.is_empty() || url.starts_with(['/', '\\', '~', '#', '?']) {
        return false;
    }
    if url.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return false;
    }
    // A scheme: letters, digits, `+ . -` before the first `:` (and before any `/`).
    let scheme = url.split_once(':').map(|(s, _)| s);
    let has_scheme = scheme.is_some_and(|s| {
        let mut cs = s.chars();
        cs.next().is_some_and(|c| c.is_ascii_alphabetic()) && cs.all(|c| c.is_ascii_alphanumeric() || "+.-".contains(c))
    });
    !has_scheme
}

/// The relative link destinations in a Markdown text, in order, each once: inline links and
/// images (`[t](dest)`, `[t](<dest>)`, with or without a title).
pub fn relative_hrefs(src: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    let mut rest = src;
    while let Some(i) = rest.find("](") {
        rest = &rest[i + 2..];
        let dest = match rest.strip_prefix('<') {
            Some(r) => r.split_once('>').map_or("", |(d, _)| d),
            None => rest.split([')', ' ', '\n']).next().unwrap_or(""),
        };
        if is_relative(dest) && !out.iter().any(|d| d == dest) {
            out.push(dest.to_string());
        }
    }
    out
}

/// `file://` URL of an absolute path, percent-encoding all but unreserved characters and `/`.
pub fn file_url(path: &str) -> String {
    let mut url = String::from("file://");
    for b in path.bytes() {
        if b.is_ascii_alphanumeric() || b"/-._~".contains(&b) {
            url.push(b as char);
        } else {
            url.push_str(&format!("%{b:02X}"));
        }
    }
    url
}

/// Markdown for a panel's document: relative links resolve against the artifact (see the module
/// docs), images embed (`doc_images.rs`), the rest behave as in [`crate::links::markdown`]. A
/// plain file has no artifact, so its relative links stay inert.
pub fn markdown(src: impl Into<String>, p: &Panel, k: &Kit) -> Markdown {
    let Some(target) = p.target.clone() else { return crate::links::markdown(src) };
    let known = p.links.clone();
    crate::doc_images::wire(Markdown::new(src), p, k).on_link(move |s: &mut App, url| s.open_doc_link(&target, url)).link_help(move |url| {
        match is_relative(url) {
            true => Some(known.get(url).cloned().unwrap_or_else(|| format!("{url} (next to the document the publisher wrote)"))),
            false => crate::links::help(url),
        }
    })
}

/// The note a link that did not open leaves above the document, with a button to dismiss it.
pub fn note(k: &Kit, p: &Panel) -> Option<El> {
    let msg = p.link_note.clone()?;
    let close = Button::new("Dismiss")
        .variant(ButtonVariant::Ghost)
        .control_size(ControlSize::Small)
        .on_press(|s: &mut App| {
            if let Some(p) = s.artifacts.panel.as_mut() {
                p.link_note = None;
            }
        })
        .build(k)
        .key("artifact-link-note-dismiss");
    Some(
        row()
            .key("artifact-link-note")
            .w_full()
            .gap(6.0)
            .center_y()
            .child(ui::para(text(msg).font(k.ty.small).color(k.c.danger.icon)).shrink())
            .child(close),
    )
}

/// Open what helmd resolved a link to (see the module docs).
pub fn open_resolved(r: &ArtifactResolveLinkResult) {
    let path = r.path.as_str();
    if r.kind == "dir" {
        // A bundle (`X.app`, `Y.pkg`) is a folder that `open` would launch: reveal it instead.
        return match Path::new(path).extension() {
            Some(_) => reveal(path),
            None => spawn_open(&[path]),
        };
    }
    match file_kind(path) {
        FileKind::Html => spawn_open(&[&file_url(path)]),
        FileKind::Markdown | FileKind::Text | FileKind::Image | FileKind::Svg => spawn_open(&[path]),
        FileKind::Other => reveal(path),
    }
}

pub(crate) fn resolve_params(target: &Target, href: &str) -> serde_json::Value {
    let mut params = json!({ "agentId": target.agent_id, "id": target.id, "href": href });
    if let Some(v) = target.version {
        params["version"] = json!(v);
    }
    params
}

/// The panel, when it still shows `target`.
pub(crate) fn panel_on<'a>(s: &'a mut App, target: &Target) -> Option<&'a mut Panel> {
    s.artifacts.panel.as_mut().filter(|p| p.target.as_ref() == Some(target))
}

impl App {
    /// A link clicked in an artifact's document: a relative one is resolved by helmd and opened
    /// ([`open_resolved`]), or leaves a note; anything else goes to [`App::open_link`].
    pub fn open_doc_link(&mut self, target: &Target, url: &str) {
        if !is_relative(url) {
            return self.open_link(url);
        }
        let (target, href) = (target.clone(), url.trim().to_string());
        self.call_public("artifact.resolveLink", resolve_params(&target, &href), move |s, _, reply| match reply {
            Ok(v) => {
                let r: ArtifactResolveLinkResult = serde_json::from_value(v).unwrap_or_default();
                if let Some(p) = panel_on(s, &target) {
                    p.link_note = None;
                    p.links.insert(href, r.path.clone());
                }
                open_resolved(&r);
            }
            Err(e) => {
                if let Some(p) = panel_on(s, &target) {
                    p.link_note = Some(format!("Cannot open {href}: {}", e.message));
                }
            }
        });
    }

    /// Look up a document's relative links as it opens, so their tooltips show where they lead.
    pub(crate) fn prefetch_doc_links(&mut self, target: &Target, src: &str) {
        for href in relative_hrefs(src).into_iter().take(PREFETCH_MAX) {
            let target = target.clone();
            self.call_public("artifact.resolveLink", resolve_params(&target, &href), move |s, _, reply| {
                let Some(p) = panel_on(s, &target) else { return };
                let path = match reply {
                    Ok(v) => serde_json::from_value::<ArtifactResolveLinkResult>(v).unwrap_or_default().path,
                    Err(e) => format!("{href}: {}", e.message),
                };
                p.links.insert(href, path);
            });
        }
    }
}

/// Resolved links by destination, as kept on the panel.
pub type Resolved = HashMap<String, String>;

#[cfg(test)]
mod tests {
    use super::*;
    use crate::artifacts::take_spawned;
    use crate::client::{Reply, RpcError};
    use crate::protocol::{Artifact, ArtifactGetResult, ArtifactVersion};

    #[test]
    fn only_plain_relative_paths_count() {
        for yes in ["landing-page-mockup.html", "./a.md", "landing-page/", "../README.md", "docs/a%20b.md#x", "a.md?raw"] {
            assert!(is_relative(yes), "{yes}");
        }
        for no in [
            "https://x.dev",
            "mailto:a@b.c",
            "file:///etc/passwd",
            "javascript:alert(1)",
            "helm://artifact/b/x",
            "/etc/passwd",
            "~/x",
            "#top",
            "",
            "a b.md",
            "C:x",
        ] {
            assert!(!is_relative(no), "{no}");
        }
    }

    #[test]
    fn finds_relative_destinations_once() {
        let md = "See [m](landing-page-mockup.html) and [shots](landing-page/ \"t\"), ![i](<shots/a b.png>), \
                  [web](https://x.dev), [again](landing-page-mockup.html), [top](#top).";
        assert_eq!(relative_hrefs(md), ["landing-page-mockup.html", "landing-page/"]);
    }

    #[test]
    fn file_urls_are_escaped() {
        assert_eq!(file_url("/Users/me/a b/mock#1.html"), "file:///Users/me/a%20b/mock%231.html");
    }

    #[test]
    fn opens_each_kind_safely() {
        take_spawned();
        let open = |path: &str, kind: &str| open_resolved(&ArtifactResolveLinkResult { path: path.into(), kind: kind.into() });
        open("/w/docs/mockup.html", "file");
        open("/w/docs/shots", "dir");
        open("/w/docs/Tool.app", "dir");
        open("/w/docs/a.png", "file");
        open("/w/docs/run.command", "file");
        assert_eq!(take_spawned(), ["file:///w/docs/mockup.html", "/w/docs/shots", "-R /w/docs/Tool.app", "/w/docs/a.png", "-R /w/docs/run.command"]);
    }

    fn doc_panel(s: &mut App) -> Target {
        let target = Target { agent_id: "p".into(), id: "design".into(), version: None };
        s.open_artifact(target.clone());
        s.calls.borrow_mut().clear();
        let v = ArtifactVersion { version: 1, kind: "markdown".into(), title: "Design".into(), file: "v1.md".into(), ..Default::default() };
        let a = Artifact {
            id: "design".into(),
            agent_id: "p".into(),
            kind: "markdown".into(),
            version: 1,
            versions: vec![v.clone()],
            ..Default::default()
        };
        let text = "[mockup](landing-page-mockup.html) [web](https://x.dev)".to_string();
        s.on_artifact_got(ArtifactGetResult { artifact: a, version: v, path: "/d/v1.md".into(), text: Some(text) }, false);
        target
    }

    fn answer(s: &mut App, method: &str, reply: Reply) -> serde_json::Value {
        let i = s.calls.borrow().iter().position(|c| c.0 == method).expect("a call");
        let (_, params, done) = s.calls.borrow_mut().remove(i);
        done(s, &mut rune::Tx::default(), reply);
        params
    }

    /// Opening the document looks its relative links up (tooltips); a click resolves and opens
    /// the page in the browser; a failure leaves a note; other links keep their usual path.
    #[test]
    fn a_relative_link_in_an_artifact_resolves_and_opens() {
        let mut s = App::default();
        let target = doc_panel(&mut s);
        let mockup = "/w/docs/design/landing-page-mockup.html";
        let params = answer(&mut s, "artifact.resolveLink", Ok(json!({ "path": mockup, "kind": "file" })));
        assert_eq!(params, json!({ "agentId": "p", "id": "design", "href": "landing-page-mockup.html" }));
        assert_eq!(s.artifacts.panel.as_ref().unwrap().links.get("landing-page-mockup.html").map(String::as_str), Some(mockup));
        s.calls.borrow_mut().clear();
        take_spawned();

        s.open_doc_link(&target, "landing-page-mockup.html");
        answer(&mut s, "artifact.resolveLink", Ok(json!({ "path": mockup, "kind": "file" })));
        assert_eq!(take_spawned(), [format!("file://{mockup}")]);

        s.open_doc_link(&target, "gone.html");
        answer(&mut s, "artifact.resolveLink", Err(RpcError { code: -32004, message: "File not found: gone.html".into() }));
        let note = s.artifacts.panel.as_ref().unwrap().link_note.clone();
        assert_eq!(note.as_deref(), Some("Cannot open gone.html: File not found: gone.html"));
        assert!(take_spawned().is_empty());

        // Not relative: no lookup; web links still go to the browser, file: links nowhere.
        s.open_doc_link(&target, "file:///etc/passwd");
        s.open_doc_link(&target, "https://x.dev");
        assert!(s.calls.borrow().iter().all(|c| c.0 != "artifact.resolveLink"));
        assert_eq!(crate::links::take_opened(), ["https://x.dev"]);
    }

    /// Chat and feed Markdown keep relative links inert (no artifact to resolve them against).
    #[test]
    fn outside_an_artifact_relative_links_stay_inert() {
        let mut s = App::default();
        s.open_link("landing-page-mockup.html");
        assert!(s.calls.borrow().is_empty() && crate::links::take_opened().is_empty() && take_spawned().is_empty());
    }
}
