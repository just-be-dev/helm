//! Where a captain's project is live (`Digest.deployments`, set with helmd's `digest.deployment`):
//! link chips in the captain view's header, which open in the browser and can be removed, and a
//! small globe in the captain's sidebar row whose tooltip lists the links.

use rune::{El, Icon, row, text};
use rune_kit::{IconButton, IconButtonVariant, Kit, glyphs};
use serde_json::json;

use crate::links;
use crate::protocol::Deployment;
use crate::state::App;

pub static GLOBE: Icon = Icon {
    name: "helm-globe",
    view: 16.0,
    body: r#"<circle cx="8" cy="8" r="5.5" stroke="currentColor" stroke-width="1.2" fill="none"/><path d="M2.5 8H13.5M8 2.5C9.6 4 10.3 6 10.3 8S9.6 12 8 13.5C6.4 12 5.7 10 5.7 8S6.4 4 8 2.5Z" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round" fill="none"/>"#,
};

/// The host of a web URL, without `www.` ("podcast-studio.workers.dev"); the URL itself when it
/// has none.
pub fn host(url: &str) -> String {
    let rest = url.split_once("://").map(|(_, r)| r).unwrap_or(url);
    let host = rest.split(['/', '?', '#']).next().unwrap_or(rest);
    let host = host.rsplit_once('@').map(|(_, h)| h).unwrap_or(host);
    host.strip_prefix("www.").unwrap_or(host).to_string()
}

/// "prod · podcast-studio.workers.dev", or just the host without a label.
pub fn chip_text(d: &Deployment) -> String {
    match d.label.as_deref().filter(|l| !l.is_empty()) {
        Some(label) => format!("{label} · {}", host(&d.url)),
        None => host(&d.url),
    }
}

/// The URL, then where it runs and the note, one per line (a chip's tooltip).
pub fn describe(d: &Deployment) -> String {
    let mut lines = vec![d.url.clone()];
    lines.extend(d.env.iter().filter(|e| !e.is_empty()).cloned());
    lines.extend(d.note.iter().filter(|n| !n.is_empty()).cloned());
    lines.join("\n")
}

/// What a remove names: its label, else its URL.
fn reference(d: &Deployment) -> String {
    d.label.clone().filter(|l| !l.is_empty()).unwrap_or_else(|| d.url.clone())
}

/// The captain view's "Live at" row of chips, or `None` without deployments.
pub fn chips(k: &Kit, captain_id: &str, deployments: &[Deployment]) -> Option<El> {
    if deployments.is_empty() {
        return None;
    }
    let mut r = row().key("captain-deployments").w_full().gap(6.0).center_y().flex_wrap().child(rune::icon(&GLOBE, 14.0).color(k.c.text_faint));
    for (i, d) in deployments.iter().enumerate() {
        r = r.child(chip(k, captain_id, i, d));
    }
    Some(r)
}

fn chip(k: &Kit, captain_id: &str, i: usize, d: &Deployment) -> El {
    let url = d.url.clone();
    let opens = links::openable(&d.url).is_some();
    let what = chip_text(d);
    let mut link = row()
        .key(format!("captain-deployment-{i}"))
        .role("link")
        .label(format!("Open {what}"))
        .help(describe(d))
        .focusable(opens)
        .max_w(320.0)
        .shrink()
        .child(text(what).font(k.ty.small_medium).color(if opens { k.c.text_accent } else { k.c.text_muted }).truncate().shrink());
    if opens {
        link = link.cursor(rune::Cursor::Pointer).on_press(move |_: &mut App| links::open(&url));
    }
    let (cid, target) = (captain_id.to_string(), reference(d));
    let remove = IconButton::new(&glyphs::CLOSE)
        .variant(IconButtonVariant::GhostMuted)
        .label(format!("Remove the link {}", chip_text(d)))
        .help("Remove this link")
        .on_press(move |s: &mut App| remove_deployment(s, &cid, &target))
        .build(k)
        .key(format!("captain-deployment-remove-{i}"));
    row()
        .gap(2.0)
        .center_y()
        .pl(8.0)
        .pr(2.0)
        .radius(6.0)
        .fill(k.c.surface_weak)
        .border(1.0, k.c.border_weak)
        .max_w(360.0)
        .shrink()
        .child(link)
        .child(remove)
}

/// Asks helmd to drop one deployment; the `digest.changed` that follows refreshes the view.
pub fn remove_deployment(s: &mut App, captain_id: &str, reference: &str) {
    s.call_public("digest.deployment", json!({ "captainId": captain_id, "remove": reference }), |s, _, _| s.refresh_status());
}

/// The sidebar row's globe, with every link in its tooltip; `None` without deployments.
pub fn sidebar_icon(k: &Kit, captain_id: &str, deployments: &[Deployment]) -> Option<El> {
    if deployments.is_empty() {
        return None;
    }
    let help = deployments.iter().map(|d| match d.label.as_deref().filter(|l| !l.is_empty()) {
        Some(label) => format!("{label}: {}", d.url),
        None => d.url.clone(),
    });
    let help = format!("Live at\n{}", help.collect::<Vec<_>>().join("\n"));
    Some(rune::icon(&GLOBE, 12.0).color(k.c.text_faint).key(format!("nav-{captain_id}-live")).help(help))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn dep(url: &str, label: Option<&str>) -> Deployment {
        Deployment { url: url.into(), label: label.map(Into::into), ..Default::default() }
    }

    #[test]
    fn host_drops_scheme_path_credentials_and_www() {
        assert_eq!(host("https://podcast-studio-app-prod.devtools-fm.workers.dev"), "podcast-studio-app-prod.devtools-fm.workers.dev");
        assert_eq!(host("https://www.example.com/docs?x=1"), "example.com");
        assert_eq!(host("http://user@example.com:8080/a"), "example.com:8080");
        assert_eq!(host("not a url"), "not a url");
    }

    #[test]
    fn chip_text_puts_the_label_first() {
        assert_eq!(chip_text(&dep("https://a.dev/x", Some("prod"))), "prod · a.dev");
        assert_eq!(chip_text(&dep("https://a.dev/x", None)), "a.dev");
        assert_eq!(chip_text(&dep("https://a.dev/x", Some(""))), "a.dev");
    }

    #[test]
    fn describe_lists_url_env_and_note() {
        let mut d = dep("https://a.dev", Some("prod"));
        d.env = Some("Cloudflare Workers".into());
        d.note = Some("from main".into());
        assert_eq!(describe(&d), "https://a.dev\nCloudflare Workers\nfrom main");
    }

    #[test]
    fn nothing_renders_without_deployments() {
        let k = rune_theme_opencode::kit(false);
        assert!(chips(k, "board", &[]).is_none());
        assert!(sidebar_icon(k, "board", &[]).is_none());
        assert!(chips(k, "board", &[dep("https://a.dev", Some("prod"))]).is_some());
        assert!(sidebar_icon(k, "board", &[dep("https://a.dev", None)]).is_some());
    }

    #[test]
    fn the_board_sample_has_links_and_they_parse() {
        let mut s = App::default();
        crate::sample::captain(&mut s);
        let board = s.status.as_ref().unwrap().captains.iter().find(|c| c.captain_id == "board").unwrap();
        assert_eq!(board.digest.deployments.len(), 2);
        assert_eq!(board.digest.deployments[0].label.as_deref(), Some("prod"));
    }
}
