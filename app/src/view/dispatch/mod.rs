//! The Orchestrator pane: transcript, running strip, pinned needs-you, composer.
//!
//! Split by what each part draws: `running` (the strip over the feed), `needs_strip` (pinned
//! needs-you and its sheet), `transcript` (the feed's items), `needs_card` (needs-you cards and
//! answers), `notices` (notices, the live stream), `composer` (input, chips, mention popup).

use self::needs_card::answer_entry;
use self::needs_strip::needs_strip;
use self::transcript::entry_view;
use crate::state::{App, Entry};
use crate::ui;
use crate::view::WHEEL;
use rune::{El, ScrollSpec, col, text};
use rune_kit::Kit;

mod composer;
mod needs_card;
mod needs_strip;
mod notices;
mod pick_card;
mod quiet;
mod running;
mod transcript;

pub(crate) use composer::{composer, drop_target};
pub(in crate::view) use composer::{mention_popup, path_popup};
pub(crate) use needs_card::{needs_card, state_mark};
pub(in crate::view) use needs_strip::need_sheet;
pub(crate) use notices::{level_color, lifecycle_mark, stream_view, working};
pub(crate) use pick_card::pick_items;
pub(crate) use quiet::quiet_line;
pub(crate) use running::activity_strip;
pub(crate) use transcript::{command_frame, reply_tag, route_label};

pub(in crate::view) fn dispatch_pane(s: &App, k: &Kit) -> El {
    let mut list = col().key("transcript-items").w_full().gap(14.0).px(28.0).py(20.0);
    let timeline = s.timeline();
    if timeline.is_empty() && s.stream.is_none() {
        list = list.child(empty_dispatch(s, k));
    }
    for (i, entry) in timeline.iter().enumerate() {
        let view = match entry {
            Entry::Item(item) if item.role == "helm" && item.custom_type.as_deref() == Some("helm-answer") => answer_entry(k, &timeline, i, item),
            _ => entry_view(s, k, entry),
        };
        if let Some(e) = view {
            list = list.child(e);
        }
    }
    if let Some(stream) = &s.stream {
        list = list.child(stream_view(k, &stream.text, &stream.thinking, s.tool.as_deref(), Some(s)));
    } else if s.dispatch.busy {
        list = list.child(working(k, s.tool.as_deref()));
    }
    // A `select` the router asks (which agent?) is a card here, answered in place; then a line.
    list = list.children(pick_card::pick_items(s, k));
    let transcript = col()
        .key("transcript")
        .w_full()
        .grow(1.0)
        .min_h(0.0)
        .scroll(ScrollSpec { stick_bottom: true })
        .scroll_edge_fade(12.0)
        .child(col().w_full().items_center().child(list.max_w(820.0)));
    let mut pane = col().key("dispatch-pane").w_full().h_full().min_h(0.0).child(transcript);
    // The app crashed last time: offer its report to the Helm agent (`crash.rs`).
    pane = pane.children(crate::crash::strip(s, k, "crash-report"));
    // A provider login that stopped working: one card per profile and provider, with the fix.
    pane = pane.children(crate::login_fix::strips(s, k));
    // Delivered tasks wait for the user's acceptance: a card each, like a needs-you item.
    pane = pane.children(crate::tasks::delivered_cards(s, k));
    if let Some(strip) = needs_strip(s, k) {
        pane = pane.child(strip);
    }
    if let Some(line) = quiet_line(s, k) {
        pane = pane.child(line);
    }
    if let Some(strip) = activity_strip(s, k) {
        pane = pane.child(strip);
    }
    composer::drop_target(pane.child(composer(s, k, "Message Helm — @agent to address one, / for commands")))
}

pub(crate) fn empty_dispatch(s: &App, k: &Kit) -> El {
    let lead = if s.status.as_ref().is_some_and(|st| !st.agents.is_empty()) {
        "Say what you need. Helm sends it to the captain it belongs to, or asks."
    } else {
        "No captains yet. Tell Helm what you want to work on, for example: \"Set up a captain for the docs in ~/code/site\"."
    };
    col()
        .key("empty")
        .w_full()
        .py(64.0)
        .gap(10.0)
        .items_center()
        .child(rune::icon(&WHEEL, 28.0).color(k.c.icon_faint))
        .child(ui::line(text("One thread for many captains").font(k.ty.body_medium).color(k.c.text_base)))
        .child(ui::para(text(lead).font(k.ty.ui).color(k.c.text_muted)).max_w(460.0))
}
