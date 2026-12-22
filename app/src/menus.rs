//! Context menus: a secondary press (right-click, or control-click on macOS) on a row opens a
//! native pop-up menu (`NSMenu` through Rune's `Tx::popup_menu`) of what can be done with it.
//!
//! One place for every row's menu: a row says what it is (`Target`), `menu` lists the items
//! that make sense for it now, and `pick` runs the chosen one. A new kind of row (a task, a thread
//! thread, a needs-you item) adds a `Target` variant and its arms; `with_menu` attaches it.
//!
//! Headless runs and tests: the menu stays open in `Runtime::popup_menu()` until it is answered
//! (`resolve_popup`, or a script's `{"type":"menu-pick","id":…}`).

use rune::{El, PopupItem, PopupMenu, Tx};

use crate::state::{App, View};

/// What a menu is about.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Target {
    /// The sidebar's Orchestrator row.
    Dispatch,
    /// An agent's sidebar row.
    Agent(String),
    /// The sidebar's "Agents" section header: restoring archived agents.
    Agents,
    /// The sidebar's sort button: Recent activity or Name.
    AgentSort,
    /// A review rail entry: a guide group or mechanical section of the open review.
    ReviewSection(String),
}

/// Item ids. A restore item is `restore:<agentId>`.
pub mod item {
    pub const OPEN: &str = "open";
    pub const MESSAGE: &str = "message";
    pub const SETTINGS: &str = "settings";
    pub const DRIVE: &str = "drive";
    pub const COPY_ID: &str = "copy-id";
    pub const ARCHIVE: &str = "archive";
    pub const COSTS: &str = "costs";
    pub const RESTORE: &str = "restore:";
    pub const SORT_RECENT: &str = "sort-recent";
    pub const SORT_NAME: &str = "sort-name";
    pub const NONE_ARCHIVED: &str = "none-archived";
    pub const MARK_REVIEWED: &str = "mark-reviewed";
    pub const MARK_UNREVIEWED: &str = "mark-unreviewed";
}

/// `el` opens `target`'s menu on a secondary press, at the pointer.
pub fn with_menu(el: El, target: Target) -> El {
    el.on_secondary_press(move |s: &mut App, press: rune::PointerPress, tx: &mut Tx| open(s, &target, press, tx))
}

/// Open `target`'s menu at `anchor` (a press point, or an element key).
pub fn open(s: &mut App, target: &Target, anchor: impl Into<rune::PopupAnchor>, tx: &mut Tx) {
    let Some(menu) = menu(s, target) else { return };
    let target = target.clone();
    tx.popup_menu(menu, anchor, move |s: &mut App, picked, tx| {
        if let Some(id) = picked {
            pick(s, &target, id, tx);
        }
    });
}

/// The items for `target` as things are now; `None` when there is nothing to offer.
pub fn menu(s: &App, target: &Target) -> Option<PopupMenu> {
    let connected = s.connected();
    let m = match target {
        Target::Dispatch => PopupMenu::new()
            .item(PopupItem::new(item::OPEN, "Open").symbol("bubble.left.and.bubble.right"))
            .item(PopupItem::new(item::MESSAGE, "Message…").symbol("square.and.pencil"))
            .separator()
            .item(PopupItem::new(item::COSTS, "Costs").symbol("chart.bar")),
        Target::Agent(id) => {
            let known = s.status.as_ref().is_some_and(|st| st.agents.iter().any(|c| &c.agent_id == id && c.state != "archived"));
            if !known {
                return None;
            }
            PopupMenu::new()
                .item(PopupItem::new(item::OPEN, "Open").symbol("arrow.up.forward.app"))
                .item(PopupItem::new(item::MESSAGE, "Message…").symbol("square.and.pencil"))
                .item(PopupItem::new(item::SETTINGS, "Settings").symbol("gearshape"))
                .separator()
                .item(PopupItem::new(item::DRIVE, "Open Drive in Finder").symbol("folder").enabled(connected || drive_path(s, id).is_some()))
                .item(PopupItem::new(item::COPY_ID, "Copy captain id").symbol("doc.on.doc"))
                .separator()
                .item(PopupItem::new(item::ARCHIVE, "Archive captain…").symbol("archivebox").enabled(connected))
        }
        Target::AgentSort => PopupMenu::new()
            .item(PopupItem::new(item::SORT_RECENT, "Recent activity").checked(s.agent_sort_recent))
            .item(PopupItem::new(item::SORT_NAME, "Name").checked(!s.agent_sort_recent)),
        Target::Agents => {
            let archived = crate::archive::archived(s);
            if archived.is_empty() {
                PopupMenu::new().item(PopupItem::new(item::NONE_ARCHIVED, "No archived captains").enabled(false))
            } else {
                let items =
                    archived.iter().map(|c| PopupItem::new(format!("{}{}", item::RESTORE, c.id), format!("Restore {}", c.name)).enabled(connected));
                PopupMenu::new().items(items)
            }
        }
        Target::ReviewSection(id) => {
            let r = s.review.as_ref()?;
            if r.got.is_none() || r.section_hunks(id).is_empty() {
                return None;
            }
            PopupMenu::new().item(if r.reviewed(id) {
                PopupItem::new(item::MARK_UNREVIEWED, "Mark unreviewed").symbol("circle")
            } else {
                PopupItem::new(item::MARK_REVIEWED, "Mark reviewed").symbol("checkmark.circle")
            })
        }
    };
    Some(m)
}

/// Run the item `id` of `target`'s menu.
pub fn pick(s: &mut App, target: &Target, id: &str, tx: &mut Tx) {
    match target {
        Target::Dispatch => match id {
            item::OPEN => s.select(View::Dispatch),
            item::MESSAGE => {
                s.select(View::Dispatch);
                tx.focus_when_shown("composer-field", false);
            }
            item::COSTS => s.open_costs(),
            _ => {}
        },
        Target::Agent(cid) => match id {
            item::OPEN => s.select(View::Agent(cid.clone())),
            // The agent's pane addresses its composer to it (`/to <agent>`).
            item::MESSAGE => {
                s.select(View::Agent(cid.clone()));
                tx.focus_when_shown("composer-field", false);
            }
            item::SETTINGS => s.select(View::AgentSettings(cid.clone())),
            item::DRIVE => reveal_drive(s, cid),
            item::COPY_ID => {
                tx.copy(cid.clone());
                s.set_notice(crate::notice::Notice::success(format!("Copied “{cid}”.")));
            }
            item::ARCHIVE => s.ask_archive(cid),
            _ => {}
        },
        Target::AgentSort => match id {
            item::SORT_RECENT => s.set_agent_sort(true),
            item::SORT_NAME => s.set_agent_sort(false),
            _ => {}
        },
        Target::Agents => {
            if let Some(cid) = id.strip_prefix(item::RESTORE) {
                s.restore_agent(cid);
            }
        }
        Target::ReviewSection(section) => match id {
            item::MARK_REVIEWED => s.review_mark_section_only(section, true),
            item::MARK_UNREVIEWED => s.review_mark_section_only(section, false),
            _ => {}
        },
    }
}

/// The agent's Drive, when `agent.get` has been read.
fn drive_path(s: &App, id: &str) -> Option<String> {
    s.agents.get(id).map(|d| d.drive_path.clone()).filter(|p| !p.is_empty())
}

/// Open the agent's Drive in Finder, reading where it is first when the app does not know.
fn reveal_drive(s: &mut App, id: &str) {
    if let Some(path) = drive_path(s, id) {
        s.reveal(&path);
        return;
    }
    let id = id.to_string();
    s.call_public("agent.get", serde_json::json!({ "agentId": id }), move |s, _, reply| match reply {
        Ok(v) => {
            let got: crate::protocol::AgentGetResult = serde_json::from_value(v).unwrap_or_default();
            let path = got.drive_path.clone();
            s.agents.insert(id, got);
            if path.is_empty() {
                s.set_notice(crate::notice::Notice::error("helmd did not say where that captain's Drive is."));
            } else {
                s.reveal(&path);
            }
        }
        Err(e) => s.set_notice(crate::notice::Notice::error(format!("Could not find the Drive: {}", e.message))),
    });
}
