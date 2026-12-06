//! The Helm app: a native window for Helm, built with Rune (docs/DESIGN.md "The Helm app").
//!
//! It talks to helmd over its socket: the Dispatch chat through the Dispatch host (`dispatch.*`), and
//! captains, threads and digests through the ordinary methods. Routing stays in helmd.
//!
//! `helm-app` opens the window. Headless (Rune's tooling, no helmd needed):
//! `helm-app --scene dispatch --snap dispatch.png` (scenes: dispatch, mention, stream, activity, needs, cards, captain, recent, dialog, offline, settings, costs, images, viewer).
//! Against a real helmd: `HELM_APP_CONNECT=1 helm-app --realtime --script s.json --snap out.png --at 20`.

#![forbid(unsafe_code)]

mod activity;
mod allowance;
mod annotate;
mod archive;
mod artifacts;
mod attach;
mod captain_settings;
mod client;
mod command;
mod costs;
mod decide;
mod deployments;
mod feed;
mod find;
mod fullscreen;
mod host;
mod lightbox;
mod links;
mod markup;
mod mention;
mod menus;
mod model_picker;
mod needs;
mod network;
mod notice;
mod peek;
mod profiles;
mod protocol;
mod protocol_gen;
mod pty;
mod recent;
mod refresh;
mod reload;
mod run;
mod sample;
mod settings;
mod state;
mod tasks;
mod terminal_view;
mod thread;
mod ui;
mod view;

use std::sync::Arc;

use rune::{AppSpec, Chrome, KeyEvent, MenuItem, Shortcut, Tx};

use crate::client::{Client, HelmPaths, ToUi};
use crate::state::App;

fn on_key(s: &mut App, ev: &KeyEvent, tx: &mut Tx) -> bool {
    // ⇧⌘A annotates Helm's own UI; while on, ⌘↩ sends and Esc steps back (`markup.rs`).
    if markup::is_toggle(ev) {
        s.markup_toggle();
        return true;
    }
    if markup::on_key(s, ev) {
        return true;
    }
    // ⌘F, ⌘G, ⇧⌘G and Esc in the artifact panel's document (`find.rs`); unclaimed elsewhere.
    if s.find_key(ev, tx) {
        return true;
    }
    // ⇧⌘F expands the artifact panel's document, or brings it back; Esc too (`fullscreen.rs`).
    if s.expand_key(ev) {
        return true;
    }
    if rune_kit::shell::is_sidebar_toggle(ev) {
        s.sidebar.toggle();
        return true;
    }
    if ev.is_command(',') {
        s.open_settings();
        return true;
    }
    if ev.is_command('.') {
        s.abort();
        return true;
    }
    // ⌘R reloads the window (`refresh.rs`); ⇧⌘R and ⌥⌘R stay free.
    if ev.is_command('r') && !ev.mods.shift && !ev.mods.alt {
        s.reload_window();
        return true;
    }
    false
}

/// View › Reload (⌘R). `keys_first`: the press reaches fields and `on_key` first, as without it.
fn reload_menu_item() -> Option<MenuItem<App>> {
    let key: Shortcut = "mod+r".parse().ok()?;
    Some(MenuItem::new("Reload", |s: &mut App, _| s.reload_window()).id("reload").menu("View").key_equivalent(key).keys_first())
}

/// View › Expand Document (⇧⌘F): the artifact panel's document fills the window, or goes back
/// to the panel (`fullscreen.rs`). `keys_first`, as Reload.
fn expand_menu_item() -> Option<MenuItem<App>> {
    let key: Shortcut = "mod+shift+f".parse().ok()?;
    let item = MenuItem::new("Expand Document", |s: &mut App, _| {
        s.toggle_expanded();
    });
    Some(item.id("expand-document").menu("View").key_equivalent(key).keys_first())
}

/// Edit › Comment (⌥⌘M): a comment on the passage selected in the artifact panel (`annotate.rs`).
fn comment_menu_item() -> Option<MenuItem<App>> {
    let key: Shortcut = "mod+alt+m".parse().ok()?;
    Some(MenuItem::new("Comment", |s: &mut App, tx| s.comment_start(tx)).id("comment").menu("Edit").key_equivalent(key))
}

/// View › Annotate UI (⇧⌘A): mark parts of Helm's UI and send them to the Helm captain
/// (`markup.rs`). `keys_first`, as Reload, so `on_key` sees the chord first.
fn markup_menu_item() -> Option<MenuItem<App>> {
    let key: Shortcut = "mod+shift+a".parse().ok()?;
    Some(MenuItem::new("Annotate UI", |s: &mut App, _| s.markup_toggle()).id("annotate-ui").menu("View").key_equivalent(key).keys_first())
}

/// Edit › Find (⌘F), Find Next (⌘G), Find Previous (⇧⌘G): in the artifact panel's document
/// (`find.rs`). `keys_first`: a field or `on_key` sees the chord first; the item only runs if
/// nothing took it, and does nothing when the panel shows nothing to search.
fn find_menu_items() -> Vec<MenuItem<App>> {
    let item = |title: &str, id: &str, key: &str, f: fn(&mut App, &mut Tx)| -> Option<MenuItem<App>> {
        let key: Shortcut = key.parse().ok()?;
        Some(MenuItem::new(title, f).id(id).menu("Edit").key_equivalent(key).keys_first())
    };
    [
        item("Find…", "find", "mod+f", |s, _| {
            s.find_open();
        }),
        item("Find Next", "find-next", "mod+g", |s, tx| {
            s.find_step(true, tx);
        }),
        item("Find Previous", "find-previous", "mod+shift+g", |s, tx| {
            s.find_step(false, tx);
        }),
    ]
    .into_iter()
    .flatten()
    .collect()
}

/// Every frame: the lightbox's zoom glide, and the drafts (`reload.rs`: the busy marker goes up
/// the moment one changes).
fn poll(s: &mut App, now: f64, tx: &mut Tx) -> bool {
    s.on_frame();
    fullscreen::poll(s, tx);
    let expired = notice::poll(s, now, tx) | s.markup_poll(now, tx);
    let peeked = peek::poll(s, now);
    lightbox::poll(s, now, tx) || expired || peeked
}

/// The app is quitting (⌘Q, the Dock, Rune's installer replacing it): keep the drafts.
fn on_quit(s: &mut App, _: &mut Tx) {
    s.on_app_quit();
    // A command running in a card goes on in its PTY host (`host.rs`); the next launch re-attaches.
}

type Scene = (&'static str, fn(&mut App));

const SCENES: &[Scene] = &[
    ("dispatch", sample::dispatch),
    ("mention", sample::mention),
    ("stream", sample::stream),
    ("activity", sample::activity),
    ("needs", sample::needs),
    ("needs-plan", sample::needs_plan),
    ("needs-context", sample::needs_context),
    ("needs-context-captain", sample::needs_context_captain),
    ("needs-conversation", sample::needs_conversation),
    ("sent", sample::sent),
    ("cards", sample::cards),
    ("commands", sample::commands),
    ("proposed", sample::proposed),
    ("proposed-panel", sample::proposed_panel),
    ("proposed-captain", sample::proposed_captain),
    ("inline-running", sample::inline_running),
    ("inline-password", sample::inline_password),
    ("inline-fullscreen", sample::inline_fullscreen),
    ("inline-ended", sample::inline_ended),
    ("captain", sample::captain),
    ("restart", sample::restart),
    ("recent", sample::recent),
    ("tasks", sample::tasks),
    ("task-sheet", sample::task_sheet),
    ("long-tasks", sample::long_tasks),
    ("dialog", sample::dialog),
    ("offline", sample::offline),
    ("no-network", sample::no_network),
    ("no-network-captain", sample::no_network_captain),
    ("no-network-checking", sample::no_network_checking),
    ("no-network-retried", sample::no_network_retried),
    ("settings", sample::settings),
    ("profiles", sample::profiles),
    ("captain-settings", sample::captain_settings),
    ("captain-model-picker", sample::captain_model_picker),
    ("captain-rename", sample::captain_rename),
    ("captain-archive", sample::captain_archive),
    ("settings-archived", sample::settings_archived),
    ("profiles-sub", sample::profiles_sub),
    ("profiles-key", sample::profiles_key),
    ("profiles-empty", sample::profiles_empty),
    ("profiles-waiting", sample::profiles_waiting),
    ("costs", sample::costs),
    ("images", sample::images),
    ("split", sample::split),
    ("viewer", sample::viewer),
    ("thread", sample::thread),
    ("thread-captain", sample::thread_captain),
    ("long", sample::long),
    ("long-modals", sample::long_modals),
    ("long-captain", sample::long_captain),
    ("long-recent", sample::long_recent),
    ("long-profiles", sample::long_profiles),
    ("long-costs", sample::long_costs),
    ("long-inspector", sample::long_inspector),
    ("artifact", sample::artifact),
    ("artifact-comments", sample::artifact_comments),
    ("artifact-margin", sample::artifact_margin),
    ("artifact-edit", sample::artifact_edit),
    ("artifact-decisions", sample::artifact_decisions),
    ("artifact-plan-cancel", sample::artifact_plan_cancel),
    ("artifact-plan-cancelled", sample::artifact_plan_cancelled),
    ("artifact-question", sample::artifact_question),
    ("artifact-find", sample::artifact_find),
    ("artifact-find-margin", sample::artifact_find_margin),
    ("artifact-cards", sample::artifact_cards),
    ("artifact-image", sample::artifact_image),
    ("artifact-zoom", sample::artifact_zoom),
    ("artifact-html", sample::artifact_html),
    ("artifact-page-cards", sample::artifact_page_cards),
    ("artifact-full", sample::artifact_full),
    ("artifact-full-find", sample::artifact_full_find),
    ("thread-files", sample::thread_files),
    ("icon", sample::icon),
    ("feed", sample::feed),
    ("feed-long", sample::feed_long),
    ("feed-cards", sample::feed_cards),
    ("feed-question", sample::feed_question),
    ("feed-question-answered", sample::feed_question_answered),
    ("feed-transcript", sample::feed_transcript),
    ("feed-peek", sample::feed_peek),
    ("markup", sample::markup),
    ("markup-idle", sample::markup_idle),
];

fn main() {
    // `helm-app --pty-host`: an inline run's host process (`host.rs`), not the app.
    if let Some(code) = host::main_from_args() {
        std::process::exit(code);
    }
    let spec = AppSpec {
        on_key: Some(on_key),
        poll: Some(poll),
        scenes: SCENES,
        fonts: rune_theme_opencode::FONTS,
        families: rune_theme_opencode::FAMILIES,
        min_size: Some((720.0, 480.0)),
        ..AppSpec::new("Helm", (1180.0, 760.0), App::default, view::view)
    };
    let chrome = Chrome { full_size_content: true, traffic_lights: Some((16.0, 25.0)), drag_regions: true };
    // Holding ⌥ while annotating lifts the catcher so clicks reach the app (`markup.rs`).
    let mut app = rune::App::new(spec).chrome(chrome).on_quit(on_quit).on_modifiers(|s: &mut App, mods, _| markup::on_modifiers(s, mods));
    if let Some(item) = reload_menu_item() {
        app = app.menu_item(item);
    }
    if let Some(item) = expand_menu_item() {
        app = app.menu_item(item);
    }
    if let Some(item) = markup_menu_item() {
        app = app.menu_item(item);
    }
    if let Some(item) = comment_menu_item() {
        app = app.menu_item(item);
    }
    for item in find_menu_items() {
        app = app.menu_item(item);
    }
    // The icon scene renders onto a transparent canvas (Rune's PNGs keep the alpha).
    let args: Vec<String> = std::env::args().collect();
    if args.windows(2).any(|w| w[0] == "--scene" && w[1] == "icon") {
        app = app.window_options(rune::WindowOptions { transparent: true, ..Default::default() });
    }
    // The window's CGWindowID, for the annotations' screenshot (`markup::capture`).
    app = app.on_window(|w: &rune::WindowHandle| markup::set_window(w.window_number()));
    let handle = app.handle();
    let image_handle = handle.clone();
    app.init(move || {
        let mut s = App::default();
        // Headless runs (snapshots, scripts) draw sample scenes and never touch helmd, unless
        // HELM_APP_CONNECT=1 (with Rune's --realtime, a scripted run against a real helmd).
        let connect = std::env::var("HELM_APP_CONNECT").is_ok_and(|v| v == "1");
        if !rune::tooling::is_headless() || connect {
            let paths = HelmPaths::from_env();
            // Images decode on Rune's worker; a finished one asks for a frame.
            let wake = image_handle.clone();
            s.media.cache = Some(rune::image::ImageCache::new(Arc::new(move || wake.update(|_: &mut App, _: &mut Tx| {}))));
            s.media.dir = Some(paths.attachments.clone());
            // Relaunched on a new build, or reopened after a quit or crash: the drafts (never
            // sent), and the view and open thread when that was a moment ago.
            if let Some(restore) = reload::Restore::take(&paths.restore) {
                restore.apply(&mut s);
            }
            let to_ui: ToUi<App> = Arc::new(move |job| handle.update(job));
            if !rune::tooling::is_headless() {
                // The login shell's PATH for inline runs, read once before the first Run.
                pty::warm_login_env();
                s.reload.restore_path = Some(paths.restore.clone());
                reload::tick(to_ui.clone());
                if let Ok(exe) = std::env::current_exe() {
                    // Rune's installer quits a bundled app; the busy marker holds it while typing.
                    if reload::bundle_of(&exe).is_some() {
                        s.reload.busy_marker = reload::busy_marker();
                    }
                    if reload::enabled(&exe, std::env::var("HELM_APP_RELOAD").ok().as_deref()) {
                        reload::watch(exe, to_ui.clone());
                    }
                }
            }
            allowance::poll(to_ui.clone());
            s.client = Some(Client::start(paths, to_ui, App::on_link, App::on_notification));
        }
        s
    })
    .run();
}
