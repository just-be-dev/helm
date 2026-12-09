//! Links in rendered Markdown (Orchestrator messages, the agent view, the thread inspector).
//!
//! Rune Kit's [`Markdown`] draws links as styled text only until it is given a handler: then a
//! link shows a hand and a solid underline under the pointer, takes a tooltip, is a Tab stop and
//! calls the handler on a click (Enter or Space when focused). The click is the link's own, so
//! the element around the Markdown does not also get it, and text selection still works. Every
//! message goes through [`markdown`] so its links open in the system's default handler, except
//! `helm://artifact/…` links, which open the artifact panel ([`App::open_link`] in `artifacts.rs`).

use rune_kit::Markdown;

use crate::state::App;

/// The destination to hand the system opener, or `None` for a link that does not open:
/// only `http(s)` and `mailto:` destinations do. Relative paths (`docs/plan.md`) have no base
/// to resolve against, and `file:` links or other schemes could launch programs, so they stay
/// inert rather than guessing.
pub fn openable(url: &str) -> Option<&str> {
    let url = url.trim();
    let (scheme, rest) = url.split_once(':')?;
    let web = (scheme.eq_ignore_ascii_case("https") || scheme.eq_ignore_ascii_case("http")) && rest.starts_with("//") && rest.len() > 2;
    let mail = scheme.eq_ignore_ascii_case("mailto") && !rest.is_empty();
    let clean = !url.chars().any(|c| c.is_whitespace() || c.is_control());
    ((web || mail) && clean).then_some(url)
}

/// Markdown whose links open on a click (an artifact in its panel, the rest in the browser or
/// mail app), with the destination as their tooltip.
pub fn markdown(src: impl Into<String>) -> Markdown {
    Markdown::new(src).on_link(|s: &mut App, url| s.open_link(url)).link_help(help)
}

/// [`markdown`] for an agent's own text: commit hashes link to its project's GitHub commit view
/// once pushed (`commits.rs`).
pub fn agent_markdown(s: &App, agent_id: &str, src: &str) -> Markdown {
    markdown(crate::commits::link(src, s.project_dir_of(agent_id).as_deref()))
}

pub(crate) fn help(url: &str) -> Option<String> {
    if crate::artifacts::parse_link(url).is_some() {
        return Some("Open the artifact".to_string());
    }
    Some(match openable(url) {
        Some(url) => url.to_string(),
        None => format!("{url} (only web and mailto links open)"),
    })
}

/// Opens an [`openable`] destination with `/usr/bin/open`; ignores anything else. Tests
/// record the destination instead of opening it.
pub fn open(url: &str) {
    let Some(url) = openable(url) else { return };
    #[cfg(test)]
    OPENED.with(|o| o.borrow_mut().push(url.to_string()));
    #[cfg(not(test))]
    {
        let _ = std::process::Command::new("/usr/bin/open").arg(url).spawn();
    }
}

/// The destinations [`open`] was given in this test thread since the last call.
#[cfg(test)]
pub(crate) fn take_opened() -> Vec<String> {
    OPENED.with(|o| std::mem::take(&mut *o.borrow_mut()))
}

#[cfg(test)]
thread_local! {
    static OPENED: std::cell::RefCell<Vec<String>> = const { std::cell::RefCell::new(Vec::new()) };
}

#[cfg(test)]
mod tests {
    use super::*;
    use rune::{Env, Runtime};

    #[test]
    fn only_web_and_mailto_links_open() {
        assert_eq!(openable("https://example.com/a?b=c"), Some("https://example.com/a?b=c"));
        assert_eq!(openable(" HTTP://example.com "), Some("HTTP://example.com"));
        assert_eq!(openable("mailto:me@example.com"), Some("mailto:me@example.com"));
        for no in [
            "docs/plan.md",
            "/Applications/Calculator.app",
            "file:///etc/passwd",
            "javascript:alert(1)",
            "helm:thread/board-3",
            "https:",
            "https://",
            "mailto:",
            "https://exa mple.com",
            "https://example.com/\nx",
            "",
        ] {
            assert_eq!(openable(no), None, "{no:?}");
        }
    }

    fn opened() -> Vec<String> {
        take_opened()
    }

    /// A few frames, so the transcript has scrolled to its newest message.
    fn settle(rt: &mut Runtime<App>) {
        for i in 0..10 {
            rt.frame(if i == 0 { 0.0 } else { 0.5 });
        }
        opened();
    }

    fn click(rt: &mut Runtime<App>, key: &str) {
        let (x, y) = rt.find(key).unwrap_or_else(|| panic!("no link {key}"));
        rt.pointer_move(x, y);
        rt.frame(1.0 / 60.0);
        assert_eq!(rt.cursor(), rune::Cursor::Pointer, "a hand over {key}");
        rt.pointer_down(x, y);
        rt.pointer_up(x, y);
        rt.frame(1.0 / 60.0);
    }

    /// The app's own view, as the user sees it: a bare URL and a `[text](url)` link in a
    /// agent's reply in Orchestrator, and in an assistant message in the thread inspector.
    #[test]
    fn clicking_a_link_in_a_message_opens_it() {
        let bare = "https://podcast-studio-app-prod-qdsmizkik4otp4l5.devtools-fm.workers.dev";
        let reply = format!("Deployed to {bare}. See [the PR](https://github.com/acme/shop/pull/7) or [notes](docs/plan.md).");
        let mut s = App::default();
        crate::sample::dispatch(&mut s);
        // Only these two messages, so both are on screen without scrolling.
        s.items.clear();
        s.items.push(
            serde_json::from_value(
                serde_json::json!({ "entryId": "x1", "timestamp": "", "role": "helm", "customType": "helm-reply", "text": "Board: …",
                "details": { "agentId": "board", "agentName": "Board", "text": reply } }),
            )
            .unwrap(),
        );
        s.items.push(
            serde_json::from_value(
                serde_json::json!({ "entryId": "x2", "timestamp": "", "role": "assistant", "text": "Also [mail me](mailto:me@example.com)." }),
            )
            .unwrap(),
        );
        let mut rt = Runtime::new(s, crate::view::view, (1180.0, 760.0), Env::new(true, 1.0));
        settle(&mut rt);
        click(&mut rt, bare);
        click(&mut rt, "https://github.com/acme/shop/pull/7");
        click(&mut rt, "docs/plan.md");
        click(&mut rt, "mailto:me@example.com");
        assert_eq!(opened(), [bare, "https://github.com/acme/shop/pull/7", "mailto:me@example.com"], "the relative link stays put");

        let mut s = App::default();
        crate::sample::thread(&mut s);
        if let Some(t) = s.thread.as_mut().and_then(|o| o.read.as_mut()).and_then(|r| r.transcript.as_mut()) {
            t.items.push(
                serde_json::from_value(serde_json::json!({ "entryId": "t99", "timestamp": "", "role": "assistant", "text": "Opened [the PR](https://example.com/pr/9).", "stopReason": "stop" }))
                    .unwrap(),
            );
        }
        let mut rt = Runtime::new(s, crate::view::view, (1400.0, 900.0), Env::new(true, 1.0));
        settle(&mut rt);
        click(&mut rt, "https://example.com/pr/9");
        assert_eq!(opened(), ["https://example.com/pr/9"]);
    }
}
