//! The status ribbon (direction D of docs: a tinted tab and a quiet status line): the last item
//! of the sidebar footer, below the usage glance. It replaces the footer's `restart-pending`,
//! `reload-pending`, offline and login lines and the composer's "helmd is older than the app"
//! error. One tab shows the most severe status with a "+N" for the rest; a press grows it upward
//! (the agent list gives way) to what it waits for, the new code, the versions and the actions.
//! No modal. Each status is read from the state the app already has; helmd adds nothing.
//!
//! Severity, most first: helmd older than the app (red), helmd offline (red), login expired
//! (amber), restart pending (accent), update ready (accent).

use rune::{Color, El, col, row, text};
use rune_kit::{Button, ButtonVariant, ControlSize, Kit};
use serde_json::json;

use crate::client::Link;
use crate::state::App;

/// The commit this app was built from (`build.rs`), or the crate version outside a checkout.
pub const APP_VERSION: &str = env!("HELM_APP_COMMIT");

/// What the daemon is told when "Restart now" is pressed (`daemon.restart`, as `helm daemon restart`).
pub const RESTART_REASON: &str = "restart now (Helm.app status ribbon)";

/// A status, most severe first (the derived order is the severity order).
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub enum Kind {
    Mismatch,
    Offline,
    Login,
    Restart,
    Update,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Tint {
    Red,
    Amber,
    Accent,
}

impl Kind {
    pub fn tint(self) -> Tint {
        match self {
            Kind::Mismatch | Kind::Offline => Tint::Red,
            Kind::Login => Tint::Amber,
            Kind::Restart | Kind::Update => Tint::Accent,
        }
    }
}

/// One status: the short collapsed line and what the expanded tab shows.
#[derive(Clone, Debug)]
pub struct Item {
    pub kind: Kind,
    /// "Restart pending · 2 threads".
    pub line: String,
    /// What it waits for: "cantrip-2 (tool call)", "helm-agent (turn running)".
    pub waiting: Vec<String>,
    /// The new code: "3a0d4a1 → f9f83b8 · 4 commits".
    pub range: Option<String>,
    /// Plain sentences under the facts.
    pub notes: Vec<String>,
    /// The hover on the collapsed line.
    pub help: Option<String>,
}

fn short(id: &str) -> &str {
    id.get(..7).unwrap_or(id)
}

fn plural(n: usize, one: &str) -> String {
    format!("{n} {one}{}", if n == 1 { "" } else { "s" })
}

/// "helmd abc1234 · app def5678": the commit helmd runs when it says (live reload), else its version.
pub fn versions(s: &App) -> String {
    let helmd = s
        .status
        .as_ref()
        .and_then(|st| st.daemon.live_reload.as_ref().and_then(|l| l.commit.clone()).or_else(|| Some(st.daemon.version.clone())))
        .or_else(|| if let Link::Connected { daemon } = &s.link { Some(daemon.version.clone()) } else { None })
        .filter(|v| !v.is_empty());
    match helmd {
        Some(h) => format!("helmd {} · app {}", short(&h), short(APP_VERSION)),
        None => format!("helmd not connected · app {}", short(APP_VERSION)),
    }
}

/// Every status that holds now, most severe first.
pub fn items(s: &App) -> Vec<Item> {
    let mut out = Vec::new();
    if s.helmd_older() {
        out.push(Item {
            kind: Kind::Mismatch,
            line: "helmd older than the app".into(),
            waiting: vec![],
            range: None,
            notes: vec!["Some features need the newer helmd. Restart it to load matching code; running threads pause and resume.".into()],
            help: None,
        });
    }
    match &s.link {
        Link::Failed { error, command } => out.push(Item {
            kind: Kind::Offline,
            line: "helmd offline".into(),
            waiting: vec![],
            range: None,
            notes: vec![format!("Could not start helmd: {error}"), format!("Ran: {command}")],
            help: None,
        }),
        Link::Stopped => out.push(Item {
            kind: Kind::Offline,
            line: "helmd stopped".into(),
            waiting: vec![],
            range: None,
            notes: vec!["helm daemon start starts it again.".into()],
            help: None,
        }),
        Link::Connecting { detail } if !detail.is_empty() => out.push(Item {
            kind: Kind::Offline,
            line: "helmd offline · reconnecting".into(),
            waiting: vec![],
            range: None,
            notes: vec![detail.clone(), "Threads keep running; the app reconnects by itself.".into()],
            help: None,
        }),
        Link::Connecting { .. } => {}
        Link::Connected { .. } => {
            if let Some(n) = s.offline() {
                let mut notes = vec!["Helm checks again with backoff; held messages and stopped runs go on when the network is back.".to_string()];
                if let Some(e) = &n.error {
                    notes.insert(0, e.clone());
                }
                if let Some(note) = s.network_note() {
                    notes.push(note.text.clone());
                }
                let line = if s.network_retry.checking { "No network · checking…" } else { "No network" };
                out.push(Item { kind: Kind::Offline, line: line.into(), waiting: vec![], range: None, notes, help: None });
            }
        }
    }
    let problems = s.profiles.problems();
    if let Some((_, p)) = problems.first() {
        let line = match problems.len() {
            1 if p.kind == "expired" => "Login expired".to_string(),
            1 => "Login problem".to_string(),
            n => format!("{n} login problems"),
        };
        let notes = problems
            .iter()
            .map(|(c, p)| format!("{} · {}: {}", c.name, crate::profiles::provider_name(&p.provider), crate::login_fix::words(c, p)))
            .collect();
        out.push(Item { kind: Kind::Login, line, waiting: vec![], range: None, notes, help: None });
    }
    if let Some(p) = s.status.as_ref().and_then(|st| st.daemon.pending_restart.as_ref()) {
        let n = p.waiting_for.len();
        let line = if p.phase.as_deref() == Some("scheduled") {
            let l = p.line(crate::activity::now_ms());
            l.strip_prefix("helmd r").map_or(l.clone(), |r| format!("R{r}"))
        } else if n > 0 {
            format!("Restart pending · {n} thread{}", if n == 1 { "" } else { "s" })
        } else {
            "Restart pending".to_string()
        };
        let range = p.changes.as_ref().map(|c| {
            let n = c.commits.len() + c.more_commits.unwrap_or(0.0) as usize;
            format!("{} → {} · {}", short(&c.from), short(&c.to), plural(n, "commit"))
        });
        let mut notes = Vec::new();
        if range.is_none() && !p.reason.is_empty() {
            notes.push(p.reason.clone());
        }
        notes.push("It restarts by itself once these reach a step boundary.".into());
        out.push(Item { kind: Kind::Restart, line, waiting: p.waiting_for.clone(), range, notes, help: Some(p.help()) });
    }
    if s.reload.ready {
        let why = s.reload.waiting.unwrap_or("relaunching");
        out.push(Item {
            kind: Kind::Update,
            line: "Update ready".into(),
            waiting: vec![],
            range: None,
            notes: vec![format!("New build installed; relaunches when idle ({why})")],
            help: None,
        });
    }
    out.sort_by_key(|i| i.kind);
    out
}

impl App {
    /// "Restart now": `daemon.restart` with no `at`, the call `helm daemon restart` makes. helmd
    /// pauses the running threads at a step boundary, restarts and resumes them.
    pub fn restart_helmd_now(&mut self) {
        self.call("daemon.restart", json!({ "reason": RESTART_REASON }), |s, _, reply| match reply {
            Ok(_) => {
                if s.helmd_older() {
                    s.dispatch_error = None;
                }
                s.refresh_status();
            }
            Err(e) => s.set_notice(crate::notice::Notice::error(crate::state::dispatch_error_text(&e))),
        });
    }

    /// "Open log": helmd's log in the default app.
    pub fn open_helmd_log(&self) {
        let home = self
            .status
            .as_ref()
            .map(|st| st.daemon.home.clone())
            .filter(|h| !h.is_empty())
            .or_else(|| std::env::var("HOME").ok().map(|h| format!("{h}/.helm")))
            .unwrap_or_default();
        crate::artifacts::spawn_open(&[&format!("{home}/run/helmd.log")]);
    }
}

struct Look {
    bg: Color,
    border: Color,
    ink: Color,
    icon: Color,
}

fn look(k: &Kit, t: Tint) -> Look {
    match t {
        Tint::Red => Look { bg: k.c.danger.bg, border: k.c.danger.border, ink: k.c.danger.fg, icon: k.c.danger.icon },
        Tint::Amber => Look { bg: k.c.warning.bg, border: k.c.warning.border, ink: k.c.warning.fg, icon: k.c.warning.icon },
        Tint::Accent => Look { bg: k.c.bg_accent.alpha(0.16), border: k.c.text_accent.alpha(0.45), ink: k.c.text_base, icon: k.c.text_accent },
    }
}

fn small(k: &Kit, s: impl Into<String>, c: Color) -> El {
    text(s.into()).font(k.ty.small).color(c)
}

fn button(k: &Kit, key: &str, label: &str, enabled: bool, on: impl Fn(&mut App) + Send + Sync + 'static) -> El {
    Button::new(label.to_string())
        .variant(ButtonVariant::Outline)
        .control_size(ControlSize::Small)
        .disabled(!enabled)
        .on_press(on)
        .build(k)
        .key(key.to_string())
}

/// The actions of the top status, as (key, label, enabled).
pub fn actions(s: &App, top: &Item) -> Vec<(&'static str, &'static str, bool)> {
    match top.kind {
        Kind::Mismatch | Kind::Restart => vec![("ribbon-restart", "Restart now", true), ("ribbon-log", "Open log", true)],
        Kind::Offline if matches!(s.link, Link::Failed { .. }) => vec![("ribbon-retry", "Retry now", true), ("ribbon-log", "Open log", true)],
        Kind::Offline if s.offline().is_some() => {
            vec![("ribbon-retry", if s.network_retry.checking { "Checking…" } else { "Retry now" }, !s.network_retry.checking)]
        }
        Kind::Offline => vec![("ribbon-log", "Open log", true)],
        Kind::Login | Kind::Update => vec![],
    }
}

/// The tab; `None` while nothing is wrong.
pub fn view(s: &App, k: &Kit) -> Option<El> {
    let items = items(s);
    let top = items.first()?;
    let l = look(k, top.kind.tint());
    let open = s.ribbon_open;
    let mut head =
        row().gap(8.0).center_y().w_full().child(crate::view::dot(l.icon)).child(crate::ui::line(small(k, top.line.clone(), l.ink)).grow(1.0));
    if items.len() > 1 {
        head = head.child(small(k, format!("+{}", items.len() - 1), l.ink).key("ribbon-more"));
    }
    head = head.child(small(k, if open { "⌄" } else { "⌃" }, k.c.text_faint));
    let head = row()
        .key("ribbon-toggle")
        .w_full()
        .role("button")
        .label(top.line.clone())
        .help(top.help.clone().unwrap_or_default())
        .focusable(true)
        .on_press(|s: &mut App| s.ribbon_open = !s.ribbon_open)
        .child(head);
    let mut tab = col().key("ribbon").w_full().fill(l.bg).border(1.0, l.border).radius(6.0).px(10.0).py(5.0).gap(6.0).child(head);
    if open {
        let faint = k.c.text_muted;
        let mut body = col().gap(4.0).w_full();
        if !top.waiting.is_empty() {
            body = body.child(small(k, "Waiting for", faint));
            for w in &top.waiting {
                body = body.child(crate::ui::para(small(k, w.clone(), l.ink)).key(format!("ribbon-wait-{w}")));
            }
        }
        if let Some(r) = &top.range {
            body = body.child(small(k, "New code", faint)).child(crate::ui::para(small(k, r.clone(), l.ink).key("ribbon-range")));
        }
        for n in &top.notes {
            body = body.child(crate::ui::para(small(k, n.clone(), faint)));
        }
        for other in &items[1..] {
            body = body.child(row().gap(6.0).center_y().child(crate::view::dot(look(k, other.kind.tint()).icon)).child(crate::ui::line(small(
                k,
                other.line.clone(),
                faint,
            ))));
        }
        body = body.child(small(k, versions(s), k.c.text_faint).key("ribbon-versions"));
        let mut acts = row().gap(6.0).w_full();
        for (key, label, enabled) in actions(s, top) {
            let b = match key {
                "ribbon-restart" => button(k, key, label, enabled, |s| s.restart_helmd_now()),
                "ribbon-log" => button(k, key, label, enabled, |s| s.open_helmd_log()),
                _ if matches!(s.link, Link::Failed { .. }) => button(k, key, label, enabled, |s| {
                    if let Some(c) = &s.client {
                        c.retry();
                    }
                }),
                _ => button(k, key, label, enabled, |s| s.retry_network(None)),
            };
            acts = acts.child(b);
        }
        if top.kind == Kind::Login
            && let Some((c, p)) = s.profiles.problems().first()
        {
            acts = acts.child(crate::login_fix::fix_button(k, "ribbon-login-fix".into(), c, p, ButtonVariant::Outline));
        }
        tab = tab.child(body).child(acts);
    }
    Some(col().w_full().px(0.0).pt(2.0).child(tab))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sample;
    use rune::{Env, Runtime};

    fn scene(f: fn(&mut App)) -> App {
        let mut s = App::default();
        f(&mut s);
        s
    }

    fn render(s: App) -> (Vec<String>, Vec<String>) {
        let mut rt = Runtime::new(s, crate::view::view, (1180.0, 760.0), Env::new(true, 1.0));
        for _ in 0..3 {
            rt.frame(1.0 / 60.0);
        }
        let els = rt.elements();
        (els.iter().filter_map(|e| e.key.clone()).collect(), els.iter().filter_map(|e| e.text.clone()).collect())
    }

    fn only(f: fn(&mut App)) -> Item {
        let items = items(&scene(f));
        assert_eq!(items.len(), 1, "{items:?}");
        items.into_iter().next().unwrap()
    }

    #[test]
    fn each_status_has_its_tint_and_text() {
        let i = only(sample::ribbon_restart);
        assert_eq!((i.kind, i.kind.tint(), i.line.as_str()), (Kind::Restart, Tint::Accent, "Restart pending · 2 threads"));
        assert_eq!(i.waiting, ["cantrip-2 (tool call)", "helm-agent (turn running)"]);
        assert_eq!(i.range.as_deref(), Some("3a0d4a1 → f9f83b8 · 4 commits"));
        let i = only(sample::ribbon_mismatch);
        assert_eq!((i.kind, i.kind.tint(), i.line.as_str()), (Kind::Mismatch, Tint::Red, "helmd older than the app"));
        let i = only(sample::ribbon_offline);
        assert_eq!((i.kind, i.kind.tint(), i.line.as_str()), (Kind::Offline, Tint::Red, "helmd offline · reconnecting"));
        let i = only(sample::ribbon_login);
        assert_eq!((i.kind, i.kind.tint(), i.line.as_str()), (Kind::Login, Tint::Amber, "Login expired"));
        let i = only(sample::ribbon_update);
        assert_eq!((i.kind, i.kind.tint(), i.line.as_str()), (Kind::Update, Tint::Accent, "Update ready"));
        let i = only(sample::no_network_agent);
        assert_eq!((i.kind, i.line.as_str()), (Kind::Offline, "No network"));
        assert!(items(&scene(sample::agent)).is_empty());
    }

    #[test]
    fn the_most_severe_leads_with_a_count_of_the_rest() {
        let s = scene(sample::ribbon_two);
        let kinds: Vec<_> = items(&s).iter().map(|i| i.kind).collect();
        assert_eq!(kinds, [Kind::Offline, Kind::Login, Kind::Restart]);
        let (keys, texts) = render(s);
        assert!(keys.iter().any(|k| k == "ribbon-more"));
        assert!(texts.iter().any(|t| t == "+2"), "{texts:?}");
        assert!(texts.iter().any(|t| t == "helmd offline"), "{texts:?}");
        // Mismatch outranks everything, an update ranks last.
        let mut s = scene(sample::ribbon_two);
        s.reload.ready = true;
        s.dispatch_error = Some(crate::state::HELMD_OLDER.into());
        let kinds: Vec<_> = items(&s).iter().map(|i| i.kind).collect();
        assert_eq!(kinds, [Kind::Mismatch, Kind::Offline, Kind::Login, Kind::Restart, Kind::Update]);
    }

    #[test]
    fn expanded_shows_the_details_and_collapsed_does_not() {
        let (keys, _) = render(scene(sample::ribbon_restart));
        assert!(keys.iter().any(|k| k == "ribbon-toggle") && !keys.iter().any(|k| k == "ribbon-restart"));
        let (keys, texts) = render(scene(sample::ribbon_restart_open));
        for k in ["ribbon-restart", "ribbon-log", "ribbon-versions", "ribbon-range", "ribbon-wait-cantrip-2 (tool call)"] {
            assert!(keys.iter().any(|x| x == k), "{k}: {keys:?}");
        }
        assert!(texts.iter().any(|t| t == "Restart now") && texts.iter().any(|t| t == "Open log"));
        assert!(texts.iter().any(|t| t.starts_with("helmd ") && t.contains(" · app ")), "{texts:?}");
    }

    #[test]
    fn the_old_surfaces_are_gone() {
        for f in [
            sample::ribbon_restart,
            sample::ribbon_update,
            sample::ribbon_login,
            sample::ribbon_offline,
            sample::no_network_agent,
            sample::ribbon_mismatch,
        ] {
            let (keys, _) = render(scene(f));
            for old in ["restart-pending", "reload-pending", "network-offline", "network-retry", "login-problem", "composer-error", "retry-helmd"] {
                assert!(!keys.iter().any(|k| k == old), "{old} still shown");
            }
            assert!(keys.iter().any(|k| k == "ribbon"));
        }
        // Other dispatch errors still show in the composer.
        let mut s = scene(sample::agent);
        s.view = crate::state::View::Dispatch;
        s.dispatch_error = Some("not connected to helmd".into());
        let (keys, _) = render(s);
        assert!(keys.iter().any(|k| k == "composer-error"));
        let mut s = scene(sample::ribbon_mismatch);
        s.view = crate::state::View::Dispatch;
        let (keys, _) = render(s);
        assert!(!keys.iter().any(|k| k == "composer-error") && keys.iter().any(|k| k == "ribbon"));
    }

    #[test]
    fn restart_now_calls_daemon_restart() {
        let mut s = scene(sample::ribbon_mismatch);
        s.restart_helmd_now();
        let (method, params, done) = s.calls.borrow_mut().pop().expect("a call");
        assert_eq!(method, "daemon.restart");
        assert_eq!(params, json!({ "reason": RESTART_REASON }));
        let mut tx = rune::Tx::default();
        done(&mut s, &mut tx, Ok(json!({ "restarting": true })));
        assert!(!s.helmd_older(), "the mismatch clears once helmd restarts");
        // Only secondary: an outline button after the status, never in the collapsed tab.
        assert_eq!(actions(&s, &only(sample::ribbon_restart))[0], ("ribbon-restart", "Restart now", true));
    }
}
