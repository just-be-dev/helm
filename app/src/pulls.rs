//! Pull requests an agent's work opened (`Digest.pullRequests`, tracked by helmd's `src/daemon/pulls`):
//! state chips in the agent's sidebar row, on its reply cards that mention them and in the agent
//! view, and the actions of a needs-you item a PR raised (`DigestItem.pullRequest`: review comments
//! or ready to merge).

use rune::{Color, El, Icon, row, text};
use rune_kit::{Button, ButtonVariant, ControlSize, Kit};
use serde_json::json;

use crate::links;
use crate::protocol::{DigestPullRequest, PullRequest};
use crate::state::App;

pub static BRANCH: Icon = Icon {
    name: "helm-pull-request",
    view: 16.0,
    body: r#"<circle cx="4.5" cy="3.5" r="1.6" stroke="currentColor" stroke-width="1.2" fill="none"/><circle cx="4.5" cy="12.5" r="1.6" stroke="currentColor" stroke-width="1.2" fill="none"/><circle cx="11.5" cy="12.5" r="1.6" stroke="currentColor" stroke-width="1.2" fill="none"/><path d="M4.5 5.1V10.9M11.5 10.9V6.5C11.5 5.4 10.6 4.5 9.5 4.5H7.5M8.8 3.2L7.5 4.5L8.8 5.8" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
};

/// The short word of a PR's state, as helmd's `attentionLabel` (`src/protocol/pull-requests.ts`).
pub fn label(p: &PullRequest) -> String {
    let ci = match p.checks.as_deref() {
        Some("passing") => "CI ✓",
        Some("failing") => "CI ✕",
        Some("pending") => "CI …",
        _ => "",
    };
    match p.attention.as_str() {
        "changes" => match p.unresolved_threads.unwrap_or(0) {
            0 => "changes requested".into(),
            1 => "1 review comment".into(),
            n => format!("{n} review comments"),
        },
        "merge" => "ready to merge".into(),
        "draft" if !ci.is_empty() => format!("draft · {ci}"),
        "draft" => "draft".into(),
        "failing" => "CI failing".into(),
        "conflict" => "conflict".into(),
        "waiting" if !ci.is_empty() => format!("in review · {ci}"),
        "waiting" => "in review".into(),
        "merged" => "merged".into(),
        "closed" => "closed".into(),
        _ => "not checked yet".into(),
    }
}

/// The dot's ink: orange for review comments, green ready to merge, red failing or conflict, a
/// check for merged, faint otherwise.
pub fn tone(k: &Kit, attention: &str) -> Color {
    match attention {
        "changes" => k.c.warning.icon,
        "merge" | "merged" => k.c.success.icon,
        "failing" | "conflict" => k.c.danger.icon,
        _ => k.c.text_faint,
    }
}

/// "Makisuo/bark#67 · Debug Okta extension\ndraft · CI ✓\nthread bark-3", a chip's tooltip.
pub fn describe(p: &PullRequest) -> String {
    let mut lines = vec![match p.title.as_deref().filter(|t| !t.is_empty()) {
        Some(t) => format!("{}#{} · {t}", p.repo, p.number),
        None => format!("{}#{}", p.repo, p.number),
    }];
    lines.push(label(p));
    if let Some(t) = p.thread_id.as_deref().filter(|t| !t.is_empty()) {
        lines.push(format!("thread {t}"));
    }
    if let Some(n) = p.note.as_deref().filter(|n| !n.is_empty()) {
        lines.push(n.to_string());
    }
    if let Some(e) = p.error.as_deref().filter(|e| !e.is_empty()) {
        lines.push(format!("not refreshed: {e}"));
    }
    lines.join("\n")
}

/// Whether a PR shows on an agent (pane chips, sidebar badge): only open ones, drafts included.
/// Merged and closed PRs stay in the digest for the done list but need nothing from the user.
pub fn is_open(p: &PullRequest) -> bool {
    p.state == "open"
}

fn open(pulls: &[PullRequest]) -> Vec<&PullRequest> {
    pulls.iter().filter(|p| is_open(p)).collect()
}

/// The mark before a chip's number: ✓ merged, ✕ closed, else a dot in the state's ink.
fn mark(k: &Kit, p: &PullRequest, size: f32) -> El {
    match p.state.as_str() {
        "merged" => text("✓").font(k.ty.small_medium).color(k.c.success.icon),
        "closed" => text("✕").font(k.ty.small_medium).color(k.c.text_faint),
        _ => rune::el().size(size, size).radius(size / 2.0).fill(tone(k, &p.attention)),
    }
}

/// One PR chip: "⎇ shop#67 ● draft · CI ✓", opening the PR on GitHub.
pub fn chip(k: &Kit, key: String, p: &PullRequest) -> El {
    let url = p.url.clone();
    let mut r = row()
        .key(key)
        .role("link")
        .label(format!("Open pull request {}#{}: {}", p.repo, p.number, label(p)))
        .help(describe(p))
        .gap(4.0)
        .center_y()
        .shrink();
    if links::openable(&p.url).is_some() {
        r = r.cursor(rune::Cursor::Pointer).focusable(true).on_press(move |_: &mut App| links::open(&url));
    }
    r.px(8.0)
        .py(2.0)
        .radius(6.0)
        .fill(k.c.surface_weak)
        .border(1.0, k.c.border_weak)
        .max_w(360.0)
        .child(rune::icon(&BRANCH, 12.0).color(k.c.text_faint))
        .child(text(format!("{}#{}", short_repo(&p.repo), p.number)).font(k.ty.small_medium).color(k.c.text_accent))
        .child(mark(k, p, 7.0))
        .child(text(label(p)).font(k.ty.small).color(k.c.text_muted).truncate().shrink())
}

/// "bark" for "Makisuo/bark": the chip keeps the repo's name, the tooltip the owner.
fn short_repo(repo: &str) -> &str {
    repo.rsplit_once('/').map_or(repo, |(_, name)| name)
}

/// How much a PR's state asks for, for the sidebar's one dot: review comments first.
fn urgency(p: &PullRequest) -> u8 {
    match p.attention.as_str() {
        "changes" => 5,
        "merge" => 4,
        "failing" | "conflict" => 3,
        "merged" => 1,
        "closed" => 0,
        _ => 2,
    }
}

/// The sidebar row's PR summary: "⎇ 3 ●" (how many, the most urgent state's dot), every PR in its
/// tooltip; opens the only PR when there is one. `None` with nothing to show.
pub fn sidebar_chips(k: &Kit, agent_id: &str, pulls: &[PullRequest]) -> Option<El> {
    let shown = open(pulls);
    let top = shown.iter().copied().max_by_key(|p| urgency(p))?;
    let tip: Vec<String> = shown.iter().map(|p| format!("#{} {}: {}", p.number, p.title.as_deref().unwrap_or(&p.repo), label(p))).collect();
    let mut r = row()
        .key(format!("nav-{agent_id}-pulls"))
        .role("link")
        .label(format!("{} pull request{}", shown.len(), if shown.len() == 1 { "" } else { "s" }))
        .help(tip.join("\n"))
        .gap(3.0)
        .center_y()
        .child(rune::icon(&BRANCH, 12.0).color(k.c.text_faint))
        .child(text(shown.len().to_string()).font(k.ty.small).color(k.c.text_muted))
        .child(mark(k, top, 6.0));
    if let [only] = shown.as_slice()
        && links::openable(&only.url).is_some()
    {
        let url = only.url.clone();
        r = r.cursor(rune::Cursor::Pointer).on_press(move |_: &mut App| links::open(&url));
    }
    Some(r)
}

/// The agent view's row of PR chips (newest first), or `None` without PRs.
pub fn chips(k: &Kit, agent_id: &str, pulls: &[PullRequest]) -> Option<El> {
    let pulls = open(pulls);
    if pulls.is_empty() {
        return None;
    }
    let mut r = row().key(format!("agent-{agent_id}-pulls")).w_full().gap(6.0).center_y().flex_wrap();
    for (i, p) in pulls.iter().enumerate() {
        r = r.child(chip(k, format!("agent-pull-{i}"), p));
    }
    Some(r)
}

/// The tracked PRs `md` mentions: by URL, `owner/name#n`, or "PR #n" / "#n" for a number tracked once.
pub fn mentioned<'a>(md: &str, pulls: &'a [PullRequest]) -> Vec<&'a PullRequest> {
    let lower = md.to_lowercase();
    pulls
        .iter()
        .filter(|p| {
            let url = p.url.to_lowercase();
            let full = format!("{}#{}", p.repo.to_lowercase(), p.number);
            let unique = pulls.iter().filter(|o| o.number == p.number).count() == 1;
            lower.contains(&url) || lower.contains(&full) || (unique && mentions_number(&lower, p.number))
        })
        .collect()
}

/// Whether `text` has "#n" not followed by another digit (so "#67" does not match "#678").
fn mentions_number(text: &str, n: u64) -> bool {
    let needle = format!("#{n}");
    text.match_indices(&needle).any(|(i, _)| !text[i + needle.len()..].starts_with(|c: char| c.is_ascii_digit()))
}

/// The chips under a reply card for the agent's PRs it mentions, or `None`.
pub fn reply_chips(s: &App, k: &Kit, key: &str, agent_id: &str, md: &str) -> Option<El> {
    let digest = s.agent_digests().iter().find(|c| c.agent_id == agent_id)?;
    let pulls = mentioned(md, &digest.digest.pull_requests);
    if pulls.is_empty() {
        return None;
    }
    let mut r = row().key(format!("{key}-pulls")).w_full().gap(6.0).center_y().flex_wrap();
    for (i, p) in pulls.into_iter().enumerate() {
        r = r.child(chip(k, format!("{key}-pull-{i}"), p));
    }
    Some(r)
}

fn small(label: &str, variant: ButtonVariant) -> Button {
    Button::new(label.to_string()).variant(variant).control_size(ControlSize::Small)
}

/// The extra buttons of a PR's open needs-you item in the pinned strip, after its options ("Ask
/// <agent> to address") and before "Answer…": Review (the guided review of the PR's thread, when
/// known), Checks ↗ and Not now. The header's link icon already opens the PR itself.
pub fn item_actions(s: &App, k: &Kit, key: &str, agent_id: &str, pr: &DigestPullRequest) -> Vec<El> {
    let mut out = Vec::new();
    if let Some(thread) = pr.thread_id.clone().filter(|t| !t.is_empty()) {
        out.push(crate::review::review_button(k, format!("{key}-pr-review"), move |s: &mut App| s.open_review(&thread, None)));
    }
    let checks = format!("{}/checks", pr.url.trim_end_matches('/'));
    if links::openable(&checks).is_some() {
        out.push(
            small("Checks ↗", ButtonVariant::GhostMuted)
                .help(checks.clone())
                .on_press(move |_: &mut App| links::open(&checks))
                .build(k)
                .key(format!("{key}-pr-checks")),
        );
    }
    let (cid, reference) = (agent_id.to_string(), pr.url.clone());
    out.push(
        small("Not now", ButtonVariant::GhostMuted)
            .disabled(!s.connected())
            .help("Drops this item without telling the agent; it comes back on the PR's next review activity")
            .on_press(move |s: &mut App| dismiss(s, &cid, &reference))
            .build(k)
            .key(format!("{key}-pr-dismiss")),
    );
    out
}

/// "Not now": helmd drops the PR's open item (`digest.pullRequest` dismiss), telling nobody.
pub fn dismiss(s: &mut App, agent_id: &str, reference: &str) {
    s.call_public("digest.pullRequest", json!({ "agentId": agent_id, "dismiss": reference }), |s, _, reply| {
        if let Err(e) = reply {
            s.set_notice(crate::notice::Notice::error(format!("Could not dismiss: {}", e.message)));
        }
        s.refresh_status();
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn pr(number: u64, attention: &str) -> PullRequest {
        PullRequest {
            repo: "Makisuo/bark".into(),
            number,
            url: format!("https://github.com/Makisuo/bark/pull/{number}"),
            state: "open".into(),
            attention: attention.into(),
            ..Default::default()
        }
    }

    #[test]
    fn labels_match_helmd() {
        let mut p = pr(67, "draft");
        p.checks = Some("passing".into());
        assert_eq!(label(&p), "draft · CI ✓");
        p.attention = "changes".into();
        p.unresolved_threads = Some(3);
        assert_eq!(label(&p), "3 review comments");
        assert_eq!(label(&pr(1, "merge")), "ready to merge");
        assert_eq!(label(&pr(1, "unknown")), "not checked yet");
    }

    #[test]
    fn mentions_by_url_full_ref_or_unique_number() {
        let pulls = vec![pr(67, "draft"), pr(9069, "merge")];
        let hit = |md: &str| mentioned(md, &pulls).iter().map(|p| p.number).collect::<Vec<_>>();
        assert_eq!(hit("Draft PR #67 open for the Okta fix."), vec![67]);
        assert_eq!(hit("see https://github.com/makisuo/bark/pull/9069"), vec![9069]);
        assert_eq!(hit("Makisuo/bark#67 and #9069"), vec![67, 9069]);
        assert!(hit("issue #678 and #90690").is_empty());
    }

    #[test]
    fn only_open_pulls_show_on_an_agent() {
        let k = rune_theme_opencode::kit(false);
        let mut closed = pr(2, "closed");
        closed.state = "closed".into();
        let mut merged = pr(3, "merged");
        merged.state = "merged".into();
        let all = [pr(1, "draft"), closed.clone(), merged.clone()];
        assert_eq!(open(&all).iter().map(|p| p.number).collect::<Vec<_>>(), vec![1]);
        assert!(chips(k, "a", &all).is_some());
        assert!(sidebar_chips(k, "a", &all).is_some());
        assert!(chips(k, "a", &[closed.clone(), merged.clone()]).is_none());
        assert!(sidebar_chips(k, "a", &[closed, merged]).is_none());
    }

    #[test]
    fn the_pulls_sample_parses() {
        let mut s = App::default();
        crate::sample::pulls(&mut s);
        let bark = s.status.as_ref().unwrap().agents.iter().find(|c| c.agent_id == "board").unwrap();
        assert_eq!(bark.digest.pull_requests[0].number, 418);
        assert!(bark.digest.needs_you.iter().any(|i| i.pull_request.as_ref().is_some_and(|p| p.attention == "changes")));
    }
}
