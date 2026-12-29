//! The Helm app: a native window for Helm, built with Rune (docs/DESIGN.md "The Helm app").
//!
//! It talks to helmd over its socket: the Orchestrator chat through the Orchestrator host (`dispatch.*`), and
//! agents, threads and digests through the ordinary methods. Routing stays in helmd.
//!
//! `helm-app` opens the window. Headless (Rune's tooling, no helmd needed):
//! `helm-app --scene dispatch --snap dispatch.png`; `helm-app --list-scenes` lists the scenes.
//! Against a real helmd: `HELM_APP_CONNECT=1 helm-app --realtime --script s.json --snap out.png --at 20`.

#![forbid(unsafe_code)]

mod activity;
mod agent_order;
mod agent_settings;
mod allowance;
mod annotate;
mod archive;
mod artifacts;
mod attach;
mod avatar;
mod characters;
mod client;
mod command;
mod commits;
mod compose_markdown;
mod computer;
mod costs;
mod crash;
mod days;
mod decide;
mod deployments;
mod diagram_zoom;
mod dither;
mod doc_images;
mod doc_links;
mod dock;
mod download;
mod feed;
mod find;
mod fold;
mod fullscreen;
mod host;
mod image_actions;
mod image_load;
mod lease;
mod lightbox;
mod links;
mod login_fix;
mod markup;
mod mcp_list;
mod mention;
mod menus;
mod mermaid_diff;
mod model_picker;
mod needs;
mod network;
mod notice;
mod notice_actions;
mod notify;
mod paths;
mod peek;
mod pick;
mod picture;
mod profiles;
mod protocol;
mod protocol_gen;
mod pty;
mod pulls;
mod purpose;
mod quote;
mod recent;
mod refresh;
mod reload;
mod review;
mod ribbon;
mod run;
mod sample;
mod seen;
mod services;
mod settings;
mod settings_models;
mod sound;
mod sounds_view;
mod state;
mod steer;
mod tasks;
mod terminal_view;
mod thread;
mod thread_compose;
mod thread_models;
mod ui;
mod unix_socket;
mod video;
mod view;
mod visitor;
mod waiting;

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
    // ⌘C copies the image the large view shows (`lightbox.rs`).
    if s.lightbox_key(ev, tx) {
        return true;
    }
    // ⌘F, ⌘G, ⇧⌘G and Esc in the review or the artifact panel's document (`find.rs`); unclaimed elsewhere.
    if s.find_key(ev, tx) {
        return true;
    }
    // ⌘+ / ⌘− / ⌘0 zoom the panel's diagram, and Esc fits a zoomed one (`diagram_zoom.rs`).
    if s.diagram_key(ev) {
        return true;
    }
    // ⇧⌘F expands the artifact panel's document, or brings it back; Esc closes it (`fullscreen.rs`).
    if s.expand_key(ev) {
        return true;
    }
    if rune_kit::shell::is_sidebar_toggle(ev) {
        s.sidebar.toggle();
        return true;
    }
    // Esc closes the right panel first (the review, else the artifact panel, else the open
    // thread), then the left sidebar, once nothing more specific (find, zoom, fullscreen, a
    // composer, a popover, an image or a dialog) took it.
    if ev.key == rune::Key::Escape && s.viewing.is_none() && s.dispatch.dialogs.is_empty() {
        // The purpose editor in the agent pane takes Esc before any panel (`purpose.rs`).
        if s.purpose_edit_escape() {
            return true;
        }
        if s.close_right_panel() {
            return true;
        }
        // The gallery goes back to where it was opened from.
        if matches!(s.view, state::View::Characters(_)) {
            s.characters_back();
            return true;
        }
        // Nothing left on the right: Esc pops to the bottom of the stack, the Admiral view (the
        // same path as its sidebar row).
        if s.view != state::View::Dispatch {
            s.select(state::View::Dispatch);
            return true;
        }
        if s.sidebar.is_open() {
            s.sidebar.toggle();
            return true;
        }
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
    // Space, ← → and , . play and step the panel's video (`video.rs`).
    if video::on_key(s, ev) {
        return true;
    }
    // J / K / R / ⇧R step through an open review (`review.rs`); text fields take letters first.
    s.review_key(ev)
}

/// View › Reload (⌘R). `keys_first`: the press reaches fields and `on_key` first, as without it.
fn reload_menu_item() -> Option<MenuItem<App>> {
    let key: Shortcut = "mod+r".parse().ok()?;
    Some(MenuItem::new("Reload", |s: &mut App, _| s.reload_window()).id("reload").menu("View").key_equivalent(key).keys_first())
}

/// View › Expand (⇧⌘F): the artifact panel's document or review fills the window, or the open
/// conversation the main area; or it goes back to the side panel (`fullscreen.rs`; Esc closes it
/// instead). `keys_first`, as Reload.
fn expand_menu_item() -> Option<MenuItem<App>> {
    let key: Shortcut = "mod+shift+f".parse().ok()?;
    let item = MenuItem::new("Expand", |s: &mut App, _| {
        s.toggle_expanded();
    });
    Some(item.id("expand-document").menu("View").key_equivalent(key).keys_first())
}

/// Edit › Comment (⌥⌘M): a comment on the passage selected in the artifact panel (`annotate.rs`).
fn comment_menu_item() -> Option<MenuItem<App>> {
    let key: Shortcut = "mod+alt+m".parse().ok()?;
    Some(
        MenuItem::new("Comment", |s: &mut App, tx| {
            if !s.quote_start() {
                s.comment_start(tx);
            }
        })
        .id("comment")
        .menu("Edit")
        .key_equivalent(key),
    )
}

/// View › Annotate UI (⇧⌘A): mark parts of Helm's UI and send them to the Helm agent
/// (`markup.rs`). `keys_first`, as Reload, so `on_key` sees the chord first.
fn markup_menu_item() -> Option<MenuItem<App>> {
    let key: Shortcut = "mod+shift+a".parse().ok()?;
    Some(MenuItem::new("Annotate UI", |s: &mut App, _| s.markup_toggle()).id("annotate-ui").menu("View").key_equivalent(key).keys_first())
}

/// Edit › Find (⌘F), Find Next (⌘G), Find Previous (⇧⌘G): in the open review, else the
/// artifact panel's document (`find.rs`). `keys_first`: a field or `on_key` sees the chord first; the item only runs if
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
    let scene = feed::poll(s, tx);
    let played = video::poll(s, tx);
    let expired = notice::poll(s, now, tx) | s.markup_poll(now, tx) | artifacts::poll_copied(s, now);
    let peeked = peek::poll(s, now) | review::jump_poll(s, now, tx);
    let waited = waiting::poll(s, activity::now_ms(), tx);
    lightbox::poll(s, now, tx) || waited || expired || peeked || played || scene
}

/// The app is quitting (⌘Q, the Dock, Rune's installer replacing it): keep the drafts.
fn on_quit(s: &mut App, _: &mut Tx) {
    s.on_app_quit();
    // A command running in a card goes on in its PTY host (`host.rs`); the next launch re-attaches.
}

type Scene = (&'static str, fn(&mut App));

/// A sample scene and how `mise run app:snap` renders it.
#[derive(Clone, Copy)]
struct SceneDef {
    name: &'static str,
    build: fn(&mut App),
    /// The snapshot window size, for scenes taller or wider than the default window.
    size: Option<(u32, u32)>,
    /// Whether `app:snap` renders it (the icon has its own task; some scenes are interactive only).
    snap: bool,
}

const fn scene(name: &'static str, build: fn(&mut App)) -> SceneDef {
    SceneDef { name, build, size: None, snap: true }
}

impl SceneDef {
    const fn size(self, w: u32, h: u32) -> Self {
        SceneDef { size: Some((w, h)), ..self }
    }
    const fn no_snap(self) -> Self {
        SceneDef { snap: false, ..self }
    }
}

/// The sample scenes: the one list `--scene`, `--list-scenes`, `mise run app:snap`/`app:overflow` and the
/// render test read. Add a scene here (and its builder in `sample.rs`); nothing else lists them.
const SCENE_DEFS: &[SceneDef] = &[
    scene("dispatch", sample::dispatch),
    scene("mention", sample::mention),
    scene("composer-markdown", sample::composer_markdown),
    scene("pick-agent", sample::pick_agent),
    scene("pick-agent-done", sample::pick_agent_done),
    scene("mention-ambiguous", sample::mention_ambiguous),
    scene("reply", sample::reply),
    scene("stream", sample::stream),
    scene("dispatch-thinking", sample::dispatch_thinking),
    scene("avatars-pixel", sample::avatars_pixel),
    scene("avatars-letters", sample::avatars_letters),
    scene("characters", sample::characters).size(1180, 1400),
    scene("characters-creator", sample::characters_creator),
    scene("agent-settings-character", sample::agent_settings_character),
    scene("agent-settings-character-phone", sample::agent_settings_character_phone),
    scene("settings-appearance", sample::settings_appearance),
    scene("agents-recent", sample::agents_recent),
    scene("usage-pace", sample::usage_pace),
    scene("usage-low", sample::usage_low),
    scene("usage-unused", sample::usage_unused),
    scene("usage-unavailable", sample::usage_unavailable),
    scene("usage-no-login", sample::usage_no_login),
    scene("usage-multi", sample::usage_multi),
    scene("usage-multi-zero", sample::usage_multi_zero),
    scene("usage-narrow", sample::usage_narrow),
    scene("usage-card", sample::usage_card),
    scene("usage-card-two", sample::usage_card_two),
    scene("activity", sample::activity),
    scene("waiting", sample::waiting),
    scene("waiting-working", sample::waiting_working),
    scene("waiting-several", sample::waiting_several),
    scene("waiting-long", sample::waiting_long),
    scene("waiting-narrow", sample::waiting_long).size(640, 760),
    scene("waiting-stopping", sample::waiting_stopping),
    scene("waiting-only", sample::waiting_only),
    scene("thread-starting", sample::thread_starting),
    scene("needs", sample::needs),
    scene("needs-plan", sample::needs_plan),
    scene("needs-context", sample::needs_context),
    scene("needs-context-narrow", sample::needs_context_narrow).size(520, 900),
    scene("needs-context-agent", sample::needs_context_agent),
    scene("needs-conversation", sample::needs_conversation),
    scene("pulls", sample::pulls),
    scene("sent", sample::sent),
    scene("cards", sample::cards).size(1180, 1000),
    scene("commands", sample::commands),
    scene("proposed", sample::proposed).size(1180, 1000),
    scene("proposed-panel", sample::proposed_panel),
    scene("proposed-agent", sample::proposed_agent),
    scene("inline-running", sample::inline_running),
    scene("inline-link", sample::inline_link),
    scene("inline-password", sample::inline_password),
    scene("inline-fullscreen", sample::inline_fullscreen),
    scene("inline-ended", sample::inline_ended),
    scene("inline-ended-expanded", sample::inline_ended_expanded),
    scene("agent", sample::agent),
    scene("agent-purpose-edit", sample::agent_purpose_edit),
    scene("agent-purpose-placeholder", sample::agent_purpose_placeholder),
    scene("restart", sample::restart),
    scene("restart-resuming", sample::restart_resuming),
    scene("paused", sample::paused),
    scene("recent", sample::recent),
    scene("tasks", sample::tasks),
    scene("task-sheet", sample::task_sheet),
    scene("task-mark-done", sample::task_mark_done),
    scene("task-delivered", sample::task_delivered),
    scene("task-delivered-changes", sample::task_delivered_changes),
    scene("delivered-feed", sample::delivered_feed),
    scene("delivered-feed-deduped", sample::delivered_feed_deduped),
    scene("delivered-feed-open", sample::delivered_feed_open),
    scene("delivered-feed-changes", sample::delivered_feed_changes),
    scene("artifact-delivered", sample::artifact_delivered),
    scene("long-tasks", sample::long_tasks),
    scene("dialog", sample::dialog),
    scene("offline", sample::offline),
    scene("ribbon-restart", sample::ribbon_restart),
    scene("ribbon-restart-open", sample::ribbon_restart_open),
    scene("ribbon-mismatch", sample::ribbon_mismatch),
    scene("ribbon-mismatch-open", sample::ribbon_mismatch_open),
    scene("ribbon-offline", sample::ribbon_offline),
    scene("ribbon-offline-open", sample::ribbon_offline_open),
    scene("ribbon-login", sample::ribbon_login),
    scene("ribbon-login-open", sample::ribbon_login_open),
    scene("ribbon-update", sample::ribbon_update),
    scene("ribbon-update-open", sample::ribbon_update_open),
    scene("ribbon-two", sample::ribbon_two),
    scene("ribbon-two-open", sample::ribbon_two_open),
    scene("no-network", sample::no_network),
    scene("no-network-agent", sample::no_network_agent),
    scene("no-network-checking", sample::no_network_checking),
    scene("no-network-retried", sample::no_network_retried),
    scene("settings", sample::settings),
    scene("settings-mcp", sample::settings_mcp),
    scene("settings-helper-models", sample::settings).size(1180, 2200),
    scene("settings-notifications", sample::settings_notifications).size(1180, 1500),
    scene("sounds", sample::sounds).size(1100, 1100),
    scene("agent-mcp-many", sample::agent_mcp_many).size(1100, 1500),
    scene("profiles", sample::profiles),
    scene("agent-held-elsewhere", sample::agent_held_elsewhere),
    scene("agent-switch-stalled", sample::agent_switch_stalled),
    scene("agent-lease-settings", sample::agent_lease_settings).size(1100, 1500),
    scene("profiles-machines", sample::profiles_machines).size(1100, 1500),
    scene("agent-settings", sample::agent_settings).size(1100, 1600),
    scene("agent-threads", sample::agent_threads).size(1100, 1900),
    scene("settings-threads", sample::settings_threads).size(1100, 2600),
    scene("agent-mcp", sample::agent_settings).size(1180, 2200),
    scene("agent-model-picker", sample::agent_model_picker),
    scene("agent-profile-picker", sample::agent_profile_picker),
    scene("agent-thinking-picker", sample::agent_thinking_picker),
    scene("agent-rename", sample::agent_rename),
    scene("agent-archive", sample::agent_archive),
    scene("settings-archived", sample::settings_archived),
    scene("profiles-sub", sample::profiles_sub),
    scene("profiles-key", sample::profiles_key),
    scene("profiles-expired", sample::profiles_expired).size(1100, 1500),
    scene("thread-login-expired", sample::thread_login_expired),
    scene("dispatch-login-expired", sample::dispatch_login_expired),
    scene("profiles-empty", sample::profiles_empty),
    scene("profiles-waiting", sample::profiles_waiting),
    scene("costs", sample::costs).size(1180, 1500),
    scene("costs-extra", sample::costs_extra).size(1180, 1700),
    scene("feed-usage-notice", sample::feed_usage_notice),
    scene("costs-profile", sample::costs_profile).size(1180, 1500),
    scene("images", sample::images),
    scene("split", sample::split),
    scene("viewer", sample::viewer),
    scene("thread", sample::thread),
    scene("readme-hero", sample::readme_hero),
    scene("admiral-busy", sample::admiral_busy),
    scene("admiral-parked", sample::admiral_parked),
    scene("sidebar-marks", sample::sidebar_marks),
    scene("agent-parked", sample::agent_parked),
    scene("agent-need-review", sample::agent_need_review),
    scene("thread-full", sample::thread_full),
    scene("thread-archived", sample::thread_archived),
    scene("thread-agent", sample::thread_agent),
    scene("thread-image", sample::thread_image),
    scene("thread-table", sample::thread_table),
    scene("long", sample::long),
    scene("long-modals", sample::long_modals),
    scene("long-agent", sample::long_agent),
    scene("long-recent", sample::long_recent),
    scene("long-profiles", sample::long_profiles),
    scene("long-costs", sample::long_costs).size(1180, 1500),
    scene("long-inspector", sample::long_inspector),
    scene("artifact", sample::artifact),
    scene("review", sample::review).size(1600, 1000),
    scene("review-callstack", sample::review_callstack).size(1600, 1000),
    scene("review-services", sample::review_services).size(1600, 1000),
    scene("review-refs", sample::review_refs).size(1600, 1000),
    scene("review-gallery", sample::review_gallery).size(1600, 1000),
    scene("review-group", sample::review_group).size(1600, 1000),
    scene("review-diagram", sample::review_diagram).size(1600, 1000),
    scene("review-diagram-group", sample::review_diagram_group).size(1600, 1000),
    scene("review-mermaid-diff", sample::review_mermaid_diff).size(1600, 1000),
    scene("review-mermaid-diff-group", sample::review_mermaid_diff_group).size(1600, 1000),
    scene("review-find", sample::review_find).size(1600, 1000),
    scene("review-full", sample::review_full).size(1600, 1000),
    scene("review-docked", sample::review_docked).size(1600, 1000),
    scene("review-range", sample::review_range).size(1600, 1000),
    scene("review-comment", sample::review_comment).size(1600, 1000),
    scene("review-follow-up", sample::review_follow_up).size(1600, 1000),
    scene("review-ask", sample::review_ask).size(1600, 1000),
    scene("review-collapsed", sample::review_collapsed).size(1600, 1000),
    scene("review-mechanical", sample::review_mechanical).size(1600, 1000),
    scene("review-gate", sample::review_gate).size(1600, 1000),
    scene("review-flat", sample::review_flat),
    scene("review-sticky", sample::review_sticky).size(1100, 340).no_snap(),
    scene("review-syntax", sample::review_syntax).size(1600, 1000),
    scene("review-done", sample::review_done).size(1600, 1000),
    scene("review-working", sample::review_working).size(1600, 1000),
    scene("review-newer", sample::review_newer).size(1600, 1000),
    scene("review-v2", sample::review_v2),
    scene("needs-review", sample::needs_review),
    scene("needs-elicitation", sample::needs_elicitation),
    scene("needs-computer", sample::needs_computer),
    scene("computer-lease", sample::computer_lease),
    scene("artifact-comments", sample::artifact_comments),
    scene("artifact-video", sample::artifact_video),
    scene("artifact-video-full", sample::artifact_video_full).size(1600, 1100),
    scene("artifact-video-hover", sample::artifact_video_hover).size(1600, 1100),
    scene("artifact-video-full-wide", sample::artifact_video_full).size(1180, 760),
    scene("artifact-video-full-tall", sample::artifact_video_full).size(640, 1000),
    scene("artifact-video-chat", sample::artifact_video_chat).size(1400, 860),
    scene("artifact-video-full-notes", sample::artifact_video_full_notes).size(1180, 760),
    scene("artifact-video-transcript", sample::artifact_video_transcript).size(1180, 1000),
    scene("artifact-video-transcript-full", sample::artifact_video_transcript_full).size(1400, 860),
    scene("artifact-video-transcript-tall", sample::artifact_video_transcript_full).size(760, 1100),
    scene("artifact-video-transcript-comments", sample::artifact_video_transcript_comments).size(1180, 739),
    scene("artifact-video-transcript-comments-short", sample::artifact_video_transcript_comments).size(1180, 600),
    scene("artifact-video-transcript-comment", sample::artifact_video_transcript_comment).size(1400, 860),
    scene("artifact-video-transcript-edit", sample::artifact_video_transcript_edit).size(1400, 860),
    scene("artifact-video-transcript-drafts", sample::artifact_video_transcript_drafts).size(1400, 860),
    scene("artifact-link-missing", sample::artifact_link_missing),
    scene("artifact-images", sample::artifact_images),
    scene("artifact-images-loading", sample::artifact_images_loading),
    scene("artifact-saved", sample::artifact_saved),
    scene("artifact-saved-images", sample::artifact_saved_images),
    scene("artifact-saved-full", sample::artifact_saved_full).size(1600, 1100),
    scene("artifact-doc-comment", sample::artifact_doc_comment).size(1600, 1100),
    scene("artifact-margin", sample::artifact_margin).size(1600, 1100),
    scene("artifact-node-comment", sample::artifact_node_comment).size(1600, 1100),
    scene("artifact-mermaid-diff", sample::artifact_mermaid_diff),
    scene("artifact-services", sample::artifact_services),
    scene("artifact-callstack", sample::artifact_callstack),
    scene("artifact-edit", sample::artifact_edit).size(1600, 1100),
    scene("artifact-decisions", sample::artifact_decisions),
    scene("artifact-decision-ask", sample::artifact_decision_ask).size(1400, 1100),
    scene("artifact-decision-ask-narrow", sample::artifact_decision_ask_narrow).size(1100, 1100),
    scene("artifact-decision-long-option", sample::artifact_decision_long_option),
    scene("artifact-decision-list", sample::artifact_decision_list),
    scene("artifact-long-decisions", sample::artifact_long_decisions),
    scene("artifact-plan-cancel", sample::artifact_plan_cancel),
    scene("artifact-plan-cancelled", sample::artifact_plan_cancelled),
    scene("artifact-question", sample::artifact_question).size(1600, 1100),
    scene("artifact-answer", sample::artifact_answer).size(1728, 1084),
    scene("artifact-answer-full", sample::artifact_answer_full).size(1728, 1084),
    scene("artifact-answer-full-narrow", sample::artifact_answer_full).size(1100, 800),
    scene("artifact-answer-open", sample::artifact_answer_open).size(1728, 1084),
    scene("artifact-answer-open-full", sample::artifact_answer_open_full).size(1728, 1084),
    scene("artifact-answer-open-full-narrow", sample::artifact_answer_open_full).size(1100, 800),
    scene("artifact-answer-earlier", sample::artifact_answer_earlier).size(1728, 2200),
    scene("artifact-answer-earlier-full", sample::artifact_answer_earlier_full).size(1728, 2000),
    scene("artifact-answer-earlier-open-full", sample::artifact_answer_earlier_open_full).size(1728, 1084),
    scene("artifact-answer-earlier-full-narrow", sample::artifact_answer_earlier_full).size(1100, 2000),
    scene("artifact-accepted", sample::artifact_accepted).size(1600, 1100),
    scene("artifact-full-accepted", sample::artifact_full_accepted).size(1512, 950),
    scene("artifact-note-scrolled", sample::artifact_note_scrolled).size(1512, 520),
    scene("artifact-find", sample::artifact_find),
    scene("artifact-find-margin", sample::artifact_find_margin).size(1600, 1100),
    scene("artifact-cards", sample::artifact_cards),
    scene("artifact-image", sample::artifact_image),
    scene("artifact-image-comments", sample::artifact_image_comments),
    scene("artifact-image-comments-full", sample::artifact_image_comments_full).size(1400, 860),
    scene("artifact-image-general", sample::artifact_image_general).size(1400, 860),
    scene("artifact-diagram-general", sample::artifact_diagram_general),
    scene("artifact-full-path-copied", sample::artifact_full_path_copied),
    scene("artifact-zoom", sample::artifact_zoom),
    scene("artifact-zoom-full", sample::artifact_zoom_full),
    scene("artifact-diagram-zoom", sample::artifact_diagram_zoom),
    scene("artifact-diagram-zoom-full", sample::artifact_diagram_zoom_full),
    scene("artifact-diagram-wide", sample::artifact_diagram_wide),
    scene("artifact-diagram-wide-full", sample::artifact_diagram_wide_full),
    scene("artifact-diagram-alone", sample::artifact_diagram_alone),
    scene("artifact-html", sample::artifact_html),
    scene("artifact-page-cards", sample::artifact_page_cards).size(1180, 1000),
    scene("artifact-full", sample::artifact_full),
    scene("artifact-tables", sample::artifact_tables).size(1180, 900),
    scene("artifact-tables-full", sample::artifact_tables_full).size(1920, 1000),
    scene("artifact-full-find", sample::artifact_full_find),
    scene("thread-files", sample::thread_files),
    scene("icon", sample::icon).no_snap(),
    scene("feed", sample::feed).size(1180, 1000),
    scene("feed-long", sample::feed_long),
    scene("feed-new-activity", sample::feed_new_activity),
    scene("feed-notice-actions", sample::feed_notice_actions),
    scene("feed-transfer-offer", sample::feed_transfer_offer),
    scene("feed-cards", sample::feed_cards).size(1180, 1000),
    scene("feed-flagged", sample::feed_flagged).size(1180, 1100),
    scene("feed-quiet", sample::feed_quiet).size(1180, 1000),
    scene("feed-days", sample::feed_days).size(1180, 1200),
    scene("feed-since", sample::feed_since).size(1180, 1100),
    scene("feed-question", sample::feed_question),
    scene("feed-question-answered", sample::feed_question_answered),
    scene("feed-failed", sample::feed_failed).size(1180, 1000),
    scene("crash-report", sample::crash_report).size(1180, 1000),
    scene("crash-report-narrow", sample::crash_report_narrow).size(720, 760),
    scene("feed-acked", sample::feed_acked).size(1180, 1000),
    scene("quote", sample::quote).size(1180, 1000),
    scene("feed-transcript", sample::feed_transcript).size(1180, 1000),
    scene("feed-peek", sample::feed_peek).no_snap(),
    scene("markup", sample::markup).no_snap(),
    scene("markup-restored", sample::markup_restored).size(1180, 760),
    scene("markup-idle", sample::markup_idle).no_snap(),
    scene("markup-dialog", sample::markup_dialog).size(1180, 760),
    scene("markup-ask", sample::markup_ask).size(1180, 760),
    scene("markup-changed", sample::markup_changed).size(1180, 760),
    scene("markup-bottom-left", sample::markup_bottom_left).size(1920, 1050),
    scene("markup-ask-waiting", sample::markup_ask_waiting).size(1180, 760),
    scene("markup-ask-answer", sample::markup_ask_answer).size(1180, 760),
    scene("visitor-one", sample::visitor_one).size(640, 360),
    scene("visitor-three-more", sample::visitor_three_more).size(640, 360),
    scene("visitor-bubble", sample::visitor_bubble).size(640, 360),
];

/// Rune's `(name, builder)` view of `SCENE_DEFS`.
const SCENES: [Scene; SCENE_DEFS.len()] = {
    let mut out: [Scene; SCENE_DEFS.len()] = [("", sample::dispatch); SCENE_DEFS.len()];
    let mut i = 0;
    while i < SCENE_DEFS.len() {
        out[i] = (SCENE_DEFS[i].name, SCENE_DEFS[i].build);
        i += 1;
    }
    out
};

/// `--list-scenes`: one line per scene, `name size snap` (size `WxH` or `-`; snap `snap` or `-`).
fn list_scenes() -> String {
    SCENE_DEFS
        .iter()
        .map(|d| {
            let size = d.size.map_or("-".to_string(), |(w, h)| format!("{w}x{h}"));
            format!("{} {} {}\n", d.name, size, if d.snap { "snap" } else { "-" })
        })
        .collect()
}

fn main() {
    if std::env::args().any(|a| a == "--list-scenes") {
        print!("{}", list_scenes());
        return;
    }
    // `helm-app --pty-host`: an inline run's host process (`host.rs`), not the app.
    if let Some(code) = host::main_from_args() {
        std::process::exit(code);
    }
    // A panic writes a crash report for the next launch to offer the Helm agent (`crash.rs`);
    // windowed runs only (snapshots and scripts run headless), or a headless run against helmd.
    if !rune::tooling::is_headless() || std::env::var("HELM_APP_CONNECT").is_ok_and(|v| v == "1") {
        crash::install(HelmPaths::from_env().crashes);
    }
    let spec = AppSpec {
        on_key: Some(on_key),
        poll: Some(poll),
        scenes: &SCENES,
        fonts: rune_theme_opencode::FONTS,
        families: rune_theme_opencode::FAMILIES,
        min_size: Some((720.0, 480.0)),
        ..AppSpec::new("Helm", (1180.0, 760.0), App::default, view::view)
    };
    let chrome = Chrome { full_size_content: true, traffic_lights: Some((16.0, 25.0)), drag_regions: true };
    // Holding ⌥ while annotating lifts the catcher so clicks reach the app (`markup.rs`).
    // Closing the window keeps the app running (⌘Q quits; the Dock icon reopens it), so the
    // needs-you visitors (`visitor.rs`) still come with no window open.
    let mut app = rune::App::new(spec)
        .chrome(chrome)
        .keep_running()
        .on_quit(on_quit)
        .on_focus(|s: &mut App, focused, _| s.visitors_focus(focused))
        .on_modifiers(|s: &mut App, mods, _| markup::on_modifiers(s, mods));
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
        app = app.window_options(rune::WindowOptions::default().transparent(true));
    }
    // The window's CGWindowID, for the annotations' screenshot (`markup::capture`).
    app = app.on_window(|w: &rune::WindowHandle| markup::set_window(w.window_number()));
    let handle = app.handle();
    let image_handle = handle.clone();
    let visitor_handle = handle.clone();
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
            let wake = image_handle.clone();
            commits::set_wake(Arc::new(move || wake.update(|_: &mut App, _: &mut Tx| {})));
            let wake = image_handle.clone();
            paths::set_wake(Arc::new(move || wake.update(|_: &mut App, _: &mut Tx| {})));
            s.media.dir = Some(paths.attachments.clone());
            // Relaunched on a new build, or reopened after a quit or crash: the drafts (never
            // sent), and the view and open thread when that was a moment ago.
            if let Some(restore) = reload::Restore::take(&paths.restore) {
                restore.apply(&mut s);
            }
            // An earlier run crashed: the strip that offers its report to the Helm agent.
            s.crash.load(paths.crashes.clone());
            // An annotation in progress: reopen the mode, pins and note box (`markup/draft.rs`).
            if let Some(draft) = markup::draft::load(&paths.markup_draft) {
                draft.apply(&mut s);
                s.reload.markup_saved = s.markup.draft_signature();
            }
            let to_ui: ToUi<App> = Arc::new(move |job| handle.update(job));
            if !rune::tooling::is_headless() {
                // The login shell's PATH for inline runs, read once before the first Run.
                pty::warm_login_env();
                s.reload.restore_path = Some(paths.restore.clone());
                s.reload.markup_path = Some(paths.markup_draft.clone());
                s.feed.keep_acked(paths.acked.clone());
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
            if !rune::tooling::is_headless() {
                let to_ui = notify::install(to_ui.clone());
                s.notifier.set_wake(to_ui);
                s.visitors.set_app(visitor_handle);
                if let Some(n) = std::env::var("HELM_APP_VISITORS_DEMO").ok().and_then(|v| v.parse().ok()) {
                    let leave = std::env::var("HELM_APP_VISITORS_DEMO_LEAVE").ok().and_then(|v| v.parse().ok());
                    s.visitors_demo(n, leave);
                }
            }
            s.client = Some(Client::start(paths, to_ui, App::on_link, App::on_notification));
        }
        s
    })
    .run();
}

#[cfg(test)]
mod esc_stack_tests {
    use super::*;
    use crate::state::View;
    use rune::{Key, Mods};

    fn esc(s: &mut App) -> bool {
        let mut tx = Tx::default();
        on_key(s, &KeyEvent { key: Key::Escape, mods: Mods::default() }, &mut tx)
    }

    fn agent_app() -> App {
        let mut s = App::default();
        s.select(View::Agent("a-1".into()));
        s
    }

    #[test]
    fn agent_view_goes_to_admiral() {
        let mut s = agent_app();
        assert!(esc(&mut s));
        assert_eq!(s.view, View::Dispatch);
    }

    #[test]
    fn settings_goes_to_admiral() {
        let mut s = App::default();
        s.select(View::Settings);
        assert!(esc(&mut s));
        assert_eq!(s.view, View::Dispatch);
    }

    #[test]
    fn panel_closes_first_then_admiral() {
        let mut s = agent_app();
        crate::sample::artifact_comments(&mut s);
        s.view = View::Agent("a-1".into());
        assert!(s.artifacts.panel.is_some());
        assert!(esc(&mut s));
        assert!(s.artifacts.panel.is_none());
        assert_eq!(s.view, View::Agent("a-1".into()), "the first Esc only closes the panel");
        assert!(esc(&mut s));
        assert_eq!(s.view, View::Dispatch);
    }

    #[test]
    fn overlay_keeps_the_view() {
        let mut s = agent_app();
        s.viewing = Some(crate::attach::Viewing { title: "x".into(), pixels: rune::Pixels::default(), size: Some((10, 10)), path: None });
        esc(&mut s);
        assert_eq!(s.view, View::Agent("a-1".into()), "an open image owns Esc");
    }

    #[test]
    fn admiral_is_a_no_op() {
        let mut s = App::default();
        s.sidebar.set_open(false);
        assert!(!esc(&mut s));
        assert_eq!(s.view, View::Dispatch);
    }
}

#[cfg(test)]
mod scene_tests {
    use super::*;
    use rune::{Env, Runtime};

    #[test]
    fn every_listed_scene_renders() {
        let list = list_scenes();
        let listed: Vec<&str> = list.lines().map(|l| l.split(' ').next().unwrap()).collect();
        assert_eq!(listed.len(), SCENE_DEFS.len());
        for def in SCENE_DEFS {
            assert_eq!(listed.iter().filter(|n| **n == def.name).count(), 1, "scene {} listed once", def.name);
            let mut s = App::default();
            (def.build)(&mut s);
            let (w, h) = def.size.unwrap_or((1180, 760));
            let mut rt = Runtime::new(s, view::view, (w as f32, h as f32), Env::new(true, 1.0));
            rt.on_key = Some(on_key);
            rt.poll = Some(poll);
            for i in 0..4 {
                rt.frame(if i == 0 { 1.0 / 60.0 } else { 0.25 });
            }
        }
    }
}
