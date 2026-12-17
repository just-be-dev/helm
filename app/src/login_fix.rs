//! Broken provider logins, and the one fix for them. helmd records a profile's failed logins
//! (`ProfileInfo.auth_problems`: a model call failed with `invalid_grant`, a 401, "no working
//! login"; cleared when a later call works or auth.json gets a new login). The Settings row of the
//! provider shows it in plain words and is where the fix lives (`profiles.rs`); everywhere else it
//! fails (a thread's error, an agent's pane and feed, the Admiral feed, the footer) an inline
//! "Sign in again" goes to that row and starts the login (`fix_login`): Pi's `helm profile login
//! <profile> <provider>` in the app's inline terminal, whose browser callback needs no typing.
//! No modals: each is a card or a button in place.
//!
//! One card per profile and provider, never one per failing thread: the Admiral feed takes
//! `strips`, an agent's pane `agent_cards` for its profile.

use rune::{El, col, row, text};
use rune_kit::{Button, ButtonVariant, ControlSize, Kit};

use crate::profiles::{AddStep, Method, Profiles, Waiting, provider_name};
use crate::protocol::{ProfileAuthProblem, ProfileInfo};
use crate::state::App;

/// What fixes this problem: a login for a subscription provider (or an oauth credential), a key otherwise.
pub fn method_for(c: &ProfileInfo, provider: &str) -> Method {
    if let Some(k) = c.credentials.iter().find(|k| k.provider == provider) {
        return if k.kind == "oauth" { Method::Login } else { Method::Key };
    }
    if crate::profiles::has_login(provider) { Method::Login } else { Method::Key }
}

/// The problem in plain words, for the provider's row and the cards.
pub fn words(c: &ProfileInfo, p: &ProfileAuthProblem) -> String {
    match (method_for(c, &p.provider), p.kind.as_str()) {
        (Method::Login, "expired") => "Login expired, sign in again".into(),
        (Method::Login, "missing") => "Not signed in, sign in".into(),
        (Method::Login, _) => "Login rejected, sign in again".into(),
        (Method::Key, "missing") => "No API key, add one".into(),
        (Method::Key, _) => "API key rejected, replace it".into(),
    }
}

/// The action's label.
pub fn button_label(c: &ProfileInfo, p: &ProfileAuthProblem) -> &'static str {
    match (method_for(c, &p.provider), p.kind.as_str()) {
        (Method::Login, "missing") => "Sign in",
        (Method::Login, _) => "Sign in again",
        (Method::Key, "missing") => "Add key",
        (Method::Key, _) => "Replace key",
    }
}

impl Profiles {
    /// Every profile's broken logins, in list order.
    pub fn problems(&self) -> Vec<(&ProfileInfo, &ProfileAuthProblem)> {
        self.all().iter().flat_map(|c| c.auth_problems.iter().map(move |p| (c, p))).collect()
    }

    /// The problem a profile has with a provider.
    pub fn problem(&self, profile: &str, provider: &str) -> Option<&ProfileAuthProblem> {
        self.profile(profile)?.auth_problems.iter().find(|p| p.provider == provider)
    }
}

impl App {
    /// The broken logins of an agent: those of its profile, or (its profile not loaded) of a profile
    /// one of its threads failed on.
    pub fn agent_login_problems(&self, agent_id: &str) -> Vec<(&ProfileInfo, &ProfileAuthProblem)> {
        let profile = self.agents.get(agent_id).map(|d| d.agent.profile.as_deref().unwrap_or(crate::profiles::MAIN_PROFILE));
        let prefix = format!("{agent_id}-");
        self.profiles
            .problems()
            .into_iter()
            .filter(|(c, p)| profile.map_or_else(|| p.threads.iter().any(|t| t.starts_with(&prefix)), |id| id == c.id))
            .collect()
    }

    /// "Sign in again": Settings on the profile's card, with the login started (or the key field open).
    pub fn fix_login(&mut self, profile: &str, provider: &str) {
        let method = self.profiles.profile(profile).map_or(Method::Login, |c| method_for(c, provider));
        self.open_settings();
        match method {
            Method::Key => self.set_add_step(profile, AddStep::Key(provider.to_string())),
            Method::Login if cfg!(test) => {
                // No PTY, no terminal app in tests: only the card's waiting state.
                self.profiles.waiting = Some(Waiting { profile: profile.to_string(), provider: provider.to_string(), inline: true });
            }
            Method::Login => {
                if self.profiles.waiting_for(profile).is_none() {
                    self.login_profile(profile, provider);
                }
            }
        }
    }
}

/// A small button that fixes the problem.
pub fn fix_button(k: &Kit, key: String, c: &ProfileInfo, p: &ProfileAuthProblem, variant: ButtonVariant) -> El {
    let (id, provider) = (c.id.clone(), p.provider.clone());
    Button::new(button_label(c, p))
        .variant(variant)
        .control_size(ControlSize::Small)
        .on_press(move |s: &mut App| s.fix_login(&id, &provider))
        .build(k)
        .key(key)
}

/// The inline card: what is wrong, which profile, and the action.
pub fn strip(k: &Kit, key: &str, c: &ProfileInfo, p: &ProfileAuthProblem) -> El {
    let title = format!("{}: {}", provider_name(&p.provider), words(c, p).to_lowercase());
    let sub = format!("Profile {}. {}", c.name, p.message);
    row()
        .key(key.to_string())
        .w_full()
        .gap(10.0)
        .center_y()
        .px(12.0)
        .py(8.0)
        .radius(8.0)
        .fill(k.c.danger.bg)
        .border(1.0, k.c.danger.border)
        .child(
            col()
                .gap(1.0)
                .grow(1.0)
                .shrink()
                .child(crate::ui::para(text(title).font(k.ty.ui_medium).color(k.c.danger.fg)))
                .child(text(sub).font(k.ty.small).color(k.c.text_muted).max_lines(2).wrap_anywhere().shrink()),
        )
        .child(fix_button(k, format!("{key}-fix"), c, p, ButtonVariant::Submit))
}

/// The Admiral feed's cards, one per profile and provider, set in from the pane's edges.
pub fn strips(s: &App, k: &Kit) -> Vec<El> {
    s.profiles
        .problems()
        .into_iter()
        .map(|(c, p)| col().w_full().px(28.0).py(4.0).child(strip(k, &format!("login-{}-{}", c.id, p.provider), c, p)))
        .collect()
}

/// An agent's pane cards: its profile's broken logins.
pub fn agent_cards(s: &App, k: &Kit, agent_id: &str) -> Vec<El> {
    s.agent_login_problems(agent_id).into_iter().map(|(c, p)| strip(k, &format!("agent-login-{}-{}", c.id, p.provider), c, p)).collect()
}

/// An inline button for an error of an agent's or thread's run, when its profile's login is the cause.
pub fn inline_fix(s: &App, k: &Kit, key: &str, agent_id: &str) -> Option<El> {
    let (c, p) = s.agent_login_problems(agent_id).into_iter().next()?;
    Some(fix_button(k, key.to_string(), c, p, ButtonVariant::Outline))
}

/// The footer's short label while any login is broken; a press opens Settings on it.
pub fn footer(s: &App, k: &Kit) -> Option<El> {
    let problems = s.profiles.problems();
    let (_, p) = problems.first()?;
    let label = match problems.len() {
        1 if p.kind == "expired" => "Login expired".to_string(),
        1 => "Login problem".to_string(),
        n => format!("{n} login problems"),
    };
    let help = problems.iter().map(|(c, p)| format!("{} · {}: {}", c.name, provider_name(&p.provider), words(c, p))).collect::<Vec<_>>().join("\n");
    Some(
        row()
            .key("login-problem")
            .w_full()
            .role("button")
            .label(label.clone())
            .focusable(true)
            .on_press(|s: &mut App| s.open_settings())
            .child(text(label).font(k.ty.small).color(k.c.danger.icon).truncate().help(help)),
    )
}

/// Whether an error text is about a login (so a notice that shows it can carry the fix).
pub fn is_login_error(text: &str) -> bool {
    let t = text.to_lowercase();
    [
        "oauth",
        "invalid_grant",
        "refresh token",
        "refresh failed",
        "unauthorized",
        "401",
        "no working login",
        "has no login",
        "api key",
        "not logged in",
    ]
    .iter()
    .any(|w| t.contains(w))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::protocol::ProfileListResult;
    use serde_json::json;

    fn list(problem: serde_json::Value, creds: serde_json::Value) -> ProfileListResult {
        serde_json::from_value(json!({
            "profiles": [
                { "id": "main", "name": "Main", "builtin": true, "default": true, "agentDir": "/p", "credentials": creds,
                  "agents": ["warp"], "authProblems": problem }
            ],
            "defaultId": "main"
        }))
        .unwrap()
    }

    fn expired() -> serde_json::Value {
        json!([{ "provider": "anthropic", "kind": "expired", "since": "t", "message": "Refresh token expired", "threads": ["warp-20"] }])
    }

    #[test]
    fn says_plainly_what_is_wrong_and_what_fixes_it() {
        let l = list(expired(), json!([{ "provider": "anthropic", "kind": "oauth" }]));
        let (c, p) = (&l.profiles[0], &l.profiles[0].auth_problems[0]);
        assert_eq!(words(c, p), "Login expired, sign in again");
        assert_eq!(button_label(c, p), "Sign in again");
        let l = list(
            json!([{ "provider": "anthropic", "kind": "rejected", "since": "t", "message": "401" }]),
            json!([{ "provider": "anthropic", "kind": "api_key" }]),
        );
        assert_eq!(words(&l.profiles[0], &l.profiles[0].auth_problems[0]), "API key rejected, replace it");
        let l = list(json!([{ "provider": "openai-codex", "kind": "missing", "since": "t", "message": "x" }]), json!([]));
        assert_eq!(button_label(&l.profiles[0], &l.profiles[0].auth_problems[0]), "Sign in");
    }

    #[test]
    fn a_broken_login_is_one_problem_per_profile_and_provider() {
        let mut s = App::default();
        s.apply_profiles(list(expired(), json!([{ "provider": "anthropic", "kind": "oauth" }])));
        assert_eq!(s.profiles.problems().len(), 1);
        assert!(s.profiles.problem("main", "anthropic").is_some());
        // Threads of the agent, by id, when its profile is not loaded.
        assert_eq!(s.agent_login_problems("warp").len(), 1);
        assert!(s.agent_login_problems("other").is_empty());
    }

    #[test]
    fn sign_in_again_opens_settings_on_the_card_and_waits_for_the_login() {
        let mut s = App::default();
        s.apply_profiles(list(expired(), json!([{ "provider": "anthropic", "kind": "oauth" }])));
        s.fix_login("main", "anthropic");
        assert_eq!(s.view, crate::state::View::Settings);
        assert_eq!(s.profiles.waiting.as_ref().map(|w| w.provider.as_str()), Some("anthropic"));
    }

    #[test]
    fn the_wait_ends_only_when_helmd_stops_calling_the_login_broken_and_offers_the_restart() {
        let mut s = App::default();
        s.apply_profiles(list(expired(), json!([{ "provider": "anthropic", "kind": "oauth" }])));
        s.fix_login("main", "anthropic");
        // The credential is there but helmd still says it is broken: keep waiting.
        s.apply_profiles(list(expired(), json!([{ "provider": "anthropic", "kind": "oauth" }])));
        assert!(s.profiles.waiting.is_some());
        s.apply_profiles(list(json!([]), json!([{ "provider": "anthropic", "kind": "oauth" }])));
        assert!(s.profiles.waiting.is_none());
        let offer = s.profiles.retry_offer.clone().unwrap();
        assert_eq!((offer.profile.as_str(), offer.threads.as_slice()), ("main", ["warp-20".to_string()].as_slice()));
        assert!(s.profiles.problems().is_empty());
    }

    #[test]
    fn only_login_errors_carry_the_action() {
        assert!(is_login_error("The model failed: OAuth refresh failed for anthropic"));
        assert!(is_login_error("401 Unauthorized"));
        assert!(!is_login_error("529 overloaded, retrying"));
    }
}
