//! Archiving and restoring captains from the app: "Archive captain…" (the sidebar row's context
//! menu, the captain's Settings) asks first, then `captain.archive`; archived captains are
//! restored with `captain.unarchive`, from the Captains header's context menu or Settings.
//!
//! Archiving stops the captain's running threads and hides it from the sidebar; helmd keeps its
//! Drive, threads and worktrees, and restoring brings it back as it was.

use rune::{El, col, row, text};
use rune_kit::{Button, ButtonVariant, ControlSize, Dialog, Kit};
use serde_json::json;

use crate::notice::Notice;
use crate::protocol::Captain;
use crate::state::{App, View};
use crate::ui;

/// The "Archive captain?" confirmation, while open.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct ArchiveConfirm {
    pub captain_id: String,
    pub name: String,
    /// `captain.archive` is in flight.
    pub sending: bool,
    pub error: Option<String>,
}

/// What the confirmation says happens.
pub fn consequences(name: &str) -> String {
    format!(
        "{name}'s running threads stop and it leaves the sidebar. Its Drive, threads and worktrees are kept. \
         Restore it any time: right-click the Captains header, use Settings → Archived captains, or /captain unarchive."
    )
}

/// Archived captains, by name (from `captain.list`, which the app keeps with archived ones).
pub fn archived(s: &App) -> Vec<&Captain> {
    let mut v: Vec<&Captain> = s.roster.iter().map(|c| &c.captain).filter(|c| c.state == "archived").collect();
    v.sort_by_key(|c| c.name.to_lowercase());
    v
}

fn name_of(s: &App, id: &str) -> String {
    s.status
        .as_ref()
        .and_then(|st| st.captains.iter().find(|c| c.captain_id == id))
        .map(|c| c.name.clone())
        .or_else(|| s.captains.get(id).map(|d| d.captain.name.clone()))
        .or_else(|| s.roster.iter().find(|c| c.captain.id == id).map(|c| c.captain.name.clone()))
        .unwrap_or_else(|| id.to_string())
}

/// Mark the captain's state in what the app holds, so the sidebar and lists follow at once
/// (helmd's `captain.changed` refreshes them properly).
fn set_state(s: &mut App, id: &str, state: &str) {
    if let Some(st) = s.status.as_mut() {
        for c in st.captains.iter_mut().filter(|c| c.captain_id == id) {
            c.state = state.into();
        }
    }
    for c in s.roster.iter_mut().filter(|c| c.captain.id == id) {
        c.captain.state = state.into();
    }
    if let Some(d) = s.captains.get_mut(id) {
        d.captain.state = state.into();
    }
}

impl App {
    /// "Archive captain…": ask first.
    pub fn ask_archive(&mut self, id: &str) {
        self.acted();
        self.archive = Some(ArchiveConfirm { captain_id: id.to_string(), name: name_of(self, id), ..Default::default() });
    }

    pub fn archive_close(&mut self) {
        if !self.archive.as_ref().is_some_and(|a| a.sending) {
            self.archive = None;
        }
    }

    /// The confirmation's "Archive": `captain.archive`, then the sidebar drops it and its views close.
    pub fn archive_confirm(&mut self) {
        let Some(a) = self.archive.as_mut().filter(|a| !a.sending) else { return };
        a.sending = true;
        a.error = None;
        let (id, name) = (a.captain_id.clone(), a.name.clone());
        self.call("captain.archive", json!({ "captainId": id }), move |s, _, reply| match reply {
            Ok(_) => {
                s.archive = None;
                s.captain_archived(&id);
                s.set_notice(Notice::success(format!("Archived {name}. Restore it from the Captains header's menu or Settings.")));
                s.refresh_status();
                s.refresh_roster();
            }
            Err(e) => {
                if let Some(a) = s.archive.as_mut() {
                    a.sending = false;
                    a.error = Some(e.message);
                }
            }
        });
    }

    /// A captain was archived (here or elsewhere): out of the sidebar, and a view of it goes
    /// back to Dispatch.
    pub fn captain_archived(&mut self, id: &str) {
        set_state(self, id, "archived");
        let showing = match &self.view {
            View::Captain(c) | View::CaptainSettings(c) => c == id,
            _ => false,
        };
        let thread_of_it = self.thread.as_ref().and_then(|t| t.read.as_ref()).is_some_and(|r| r.thread.captain_id == id);
        if showing || thread_of_it {
            self.select(View::Dispatch);
            self.close_thread();
        }
    }

    /// Restore an archived captain (`captain.unarchive`).
    pub fn restore_captain(&mut self, id: &str) {
        self.acted();
        let (id, name) = (id.to_string(), name_of(self, id));
        self.restoring.insert(id.clone());
        self.call("captain.unarchive", json!({ "captainId": id }), move |s, _, reply| {
            s.restoring.remove(&id);
            match reply {
                Ok(_) => {
                    set_state(s, &id, "active");
                    s.set_notice(Notice::success(format!("Restored {name}.")));
                    s.refresh_status();
                    s.refresh_roster();
                }
                Err(e) => s.set_notice(Notice::error(format!("Could not restore {name}: {}", e.message))),
            }
        });
    }
}

/// The "Archive captain?" dialog: what happens, Keep / Archive.
pub fn sheet(s: &App, k: &Kit, layer: &mut Vec<El>) {
    let Some(a) = &s.archive else { return };
    let mut body = col().key("archive-captain").gap(10.0).w_full().px(16.0).pb(16.0).shrink();
    body = body.child(ui::para(text(consequences(&a.name)).font(k.ty.small).color(k.c.text_muted)));
    if let Some(e) = &a.error {
        body = body.child(ui::para(text(e.clone()).key("archive-captain-error").font(k.ty.small).color(k.c.danger.icon)));
    }
    let actions = row()
        .w_full()
        .gap(8.0)
        .center_y()
        .child(rune::el().grow(1.0))
        .child(
            Button::new("Cancel")
                .variant(ButtonVariant::GhostMuted)
                .control_size(ControlSize::Small)
                .disabled(a.sending)
                .on_press(|s: &mut App| s.archive_close())
                .build(k)
                .key("archive-captain-cancel"),
        )
        .child(
            Button::new(if a.sending { "Archiving…" } else { "Archive" })
                .variant(ButtonVariant::Danger)
                .control_size(ControlSize::Small)
                .shortcut("cmd+enter")
                .disabled(a.sending || !s.connected())
                .on_press(|s: &mut App| s.archive_confirm())
                .build(k)
                .key("archive-captain-confirm"),
        );
    body = body.child(actions);
    Dialog::new("archive-captain-sheet", crate::view::one_line(&format!("Archive {}?", a.name), 60))
        .open(true)
        .fit()
        .width(440.0)
        .child(body)
        .on_close(|s: &mut App| s.archive_close())
        .build(k, layer);
}

/// The captain Settings' "Archive captain…" button.
pub fn settings_button(s: &App, k: &Kit, id: &str) -> El {
    let id = id.to_string();
    col()
        .key("captain-archive")
        .w_full()
        .gap(6.0)
        .child(ui::line(text("Archive").font(k.ty.small_medium).color(k.c.text_faint)))
        .child(ui::para(
            text("Stops its threads and hides it from the sidebar; everything is kept and it can be restored.")
                .font(k.ty.small)
                .color(k.c.text_faint),
        ))
        .child(
            row().child(
                Button::new("Archive captain…")
                    .variant(ButtonVariant::Danger)
                    .control_size(ControlSize::Small)
                    .disabled(!s.connected())
                    .on_press(move |s: &mut App| s.ask_archive(&id))
                    .build(k)
                    .key("captain-archive-button"),
            ),
        )
}

/// Settings → Archived captains: each with Restore. Nothing when none is archived.
pub fn settings_list(s: &App, k: &Kit) -> Option<El> {
    let archived = archived(s);
    if archived.is_empty() {
        return None;
    }
    let mut b =
        col().key("archived-captains").w_full().gap(6.0).child(ui::line(text("Archived captains").font(k.ty.body_medium).color(k.c.text_strong)));
    for c in archived {
        let id = c.id.clone();
        let busy = s.restoring.contains(&c.id);
        let mut line = col().grow(1.0).shrink().gap(2.0).child(ui::line(text(c.name.clone()).font(k.ty.ui).color(k.c.text_base)));
        if !c.purpose.is_empty() {
            line = line.child(ui::line(text(c.purpose.clone()).font(k.ty.small).color(k.c.text_faint)));
        }
        b = b.child(
            row().key(format!("archived-{}", c.id)).w_full().gap(8.0).center_y().child(line).child(
                Button::new(if busy { "Restoring…" } else { "Restore" })
                    .variant(ButtonVariant::Ghost)
                    .control_size(ControlSize::Small)
                    .disabled(busy || !s.connected())
                    .on_press(move |s: &mut App| s.restore_captain(&id))
                    .build(k)
                    .key(format!("archived-restore-{}", c.id)),
            ),
        );
    }
    Some(b)
}

#[cfg(test)]
mod tests {
    use rune::{Env, PopupEntry, Runtime};
    use serde_json::json;

    use crate::menus::item;
    use crate::protocol::CaptainInfo;
    use crate::state::{App, View};

    fn app(scene: fn(&mut App)) -> Runtime<App> {
        app_sized(scene, 760.0)
    }

    fn app_sized(scene: fn(&mut App), h: f32) -> Runtime<App> {
        let mut s = App::default();
        scene(&mut s);
        let mut rt = Runtime::new(s, crate::view::view, (1180.0, h), Env::new(true, 1.0));
        rt.on_key = Some(crate::on_key);
        rt.poll = Some(crate::poll);
        settle(&mut rt);
        rt
    }

    fn settle(rt: &mut Runtime<App>) {
        for i in 0..4 {
            rt.frame(if i == 0 { 1.0 / 60.0 } else { 0.25 });
        }
    }

    fn press(rt: &mut Runtime<App>, key: &str) {
        let (x, y) = rt.find(key).unwrap_or_else(|| panic!("no {key}"));
        rt.pointer_move(x, y);
        rt.frame(1.0 / 60.0);
        rt.pointer_down(x, y);
        rt.pointer_up(x, y);
        settle(rt);
    }

    fn right_click(rt: &mut Runtime<App>, key: &str) {
        let (x, y) = rt.find(key).unwrap_or_else(|| panic!("no {key}"));
        secondary_at(rt, x, y);
    }

    /// Right-click a section's header: the top of the section.
    fn right_click_header(rt: &mut Runtime<App>, key: &str) {
        let r = rt.elements().iter().find(|e| e.path.rsplit('/').next() == Some(key)).map(|e| e.rect).unwrap_or_else(|| panic!("no {key}"));
        secondary_at(rt, r[0] + r[2] / 2.0, r[1] + 8.0);
    }

    fn secondary_at(rt: &mut Runtime<App>, x: f32, y: f32) {
        rt.pointer_move(x, y);
        rt.frame(1.0 / 60.0);
        rt.secondary_down(x, y);
        rt.secondary_up(x, y);
        settle(rt);
    }

    fn item_ids(rt: &Runtime<App>) -> Vec<String> {
        let menu = rt.popup_menu().expect("a menu is open");
        menu.entries()
            .iter()
            .filter_map(|e| match e {
                PopupEntry::Item(i) => Some(i.id().to_string()),
                _ => None,
            })
            .collect()
    }

    /// Answer the oldest helmd call made without a client, checking its method.
    fn answer(rt: &mut Runtime<App>, method: &str, reply: serde_json::Value) -> serde_json::Value {
        let calls: Vec<_> = rt.state.calls.borrow_mut().drain(..).collect();
        let (m, params, done) = calls.into_iter().rfind(|(m, ..)| m == method).expect(method);
        assert_eq!(m, method);
        rt.update(move |s, tx| done(s, tx, Ok(reply)));
        settle(rt);
        params
    }

    fn sidebar_has(rt: &Runtime<App>, id: &str) -> bool {
        rt.find(&format!("nav-{id}")).is_some()
    }

    #[test]
    fn right_click_on_a_captain_row_opens_its_menu() {
        let mut rt = app(crate::sample::dispatch);
        right_click(&mut rt, "nav-board");
        let ids = item_ids(&rt);
        assert_eq!(ids, [item::OPEN, item::MESSAGE, item::SETTINGS, item::DRIVE, item::COPY_ID, item::ARCHIVE]);
        assert!(!ids.iter().any(|i| i.contains("delete")), "never delete from a menu");
        // Settings opens the captain's settings view.
        rt.resolve_popup(Some(item::SETTINGS)).expect("resolves");
        settle(&mut rt);
        assert_eq!(rt.state.view, View::CaptainSettings("board".into()));

        // The Dispatch row has its own small menu.
        right_click(&mut rt, "nav-dispatch");
        assert_eq!(item_ids(&rt), [item::OPEN, item::MESSAGE, item::COSTS]);
        rt.resolve_popup(Some(item::OPEN)).expect("resolves");
        settle(&mut rt);
        assert_eq!(rt.state.view, View::Dispatch);
    }

    #[test]
    fn archive_asks_then_archives_and_the_row_goes() {
        let mut rt = app(crate::sample::captain);
        assert_eq!(rt.state.view, View::Captain("board".into()));
        rt.state.calls.borrow_mut().clear();
        right_click(&mut rt, "nav-board");
        rt.resolve_popup(Some(item::ARCHIVE)).expect("resolves");
        settle(&mut rt);
        // Asks first: nothing is sent yet.
        assert!(rt.find("archive-captain-confirm").is_some(), "the confirmation shows");
        assert!(!rt.state.calls.borrow().iter().any(|(m, ..)| m == "captain.archive"));
        // Cancel keeps it.
        press(&mut rt, "archive-captain-cancel");
        assert!(rt.state.archive.is_none() && sidebar_has(&rt, "board"));

        right_click(&mut rt, "nav-board");
        rt.resolve_popup(Some(item::ARCHIVE)).expect("resolves");
        settle(&mut rt);
        press(&mut rt, "archive-captain-confirm");
        let params = answer(&mut rt, "captain.archive", json!({ "captain": { "id": "board", "state": "archived" } }));
        assert_eq!(params, json!({ "captainId": "board" }));
        assert!(rt.state.archive.is_none() && rt.find("archive-captain-confirm").is_none());
        assert!(!sidebar_has(&rt, "board"), "the row is gone");
        assert_eq!(rt.state.view, View::Dispatch, "its open view went back to Dispatch");
    }

    #[test]
    fn shift_f10_opens_the_focused_rows_menu() {
        let mut rt = app(crate::sample::dispatch);
        rt.update(|_, tx| tx.focus("nav-board", true));
        settle(&mut rt);
        rt.key(rune::KeyEvent { key: rune::Key::Function(10), mods: rune::Mods { shift: true, ..Default::default() } });
        settle(&mut rt);
        assert_eq!(item_ids(&rt).first().map(String::as_str), Some(item::OPEN));
    }

    #[test]
    fn archive_from_the_captain_settings_button() {
        let mut rt = app_sized(crate::sample::captain_settings, 1600.0);
        press(&mut rt, "captain-archive-button");
        assert_eq!(rt.state.archive.as_ref().map(|a| a.captain_id.as_str()), Some("board"));
        assert!(rt.find("archive-captain-confirm").is_some());
    }

    #[test]
    fn restore_from_the_captains_menu_and_settings() {
        let mut rt = app(crate::sample::settings);
        let mut docs = rt.state.status.as_ref().unwrap().captains.iter().find(|c| c.captain_id == "docs").cloned().unwrap();
        docs.state = "archived".into();
        rt.update(move |s, _| {
            for c in s.status.as_mut().unwrap().captains.iter_mut().filter(|c| c.captain_id == "docs") {
                c.state = "archived".into();
            }
            let mut info = CaptainInfo::default();
            info.captain.id = "docs".into();
            info.captain.name = "Docs".into();
            info.captain.state = "archived".into();
            s.roster = vec![info];
        });
        settle(&mut rt);
        assert!(!sidebar_has(&rt, "docs"));

        // The Captains header's menu lists it.
        right_click_header(&mut rt, "captains");
        assert_eq!(item_ids(&rt), ["restore:docs"]);
        rt.resolve_popup(None).expect("dismissed");
        settle(&mut rt);

        // Settings → Archived captains → Restore.
        press(&mut rt, "archived-restore-docs");
        let params = answer(&mut rt, "captain.unarchive", json!({ "captain": { "id": "docs", "state": "active" } }));
        assert_eq!(params, json!({ "captainId": "docs" }));
        assert!(sidebar_has(&rt, "docs"), "back in the sidebar");
        assert!(rt.find("archived-captains").is_none(), "none archived now");
        right_click_header(&mut rt, "captains");
        assert_eq!(item_ids(&rt), [item::NONE_ARCHIVED]);
    }

    #[test]
    fn archived_elsewhere_closes_its_view() {
        let mut s = App::default();
        crate::sample::captain(&mut s);
        let ev: crate::protocol::HelmEvent =
            serde_json::from_value(json!({ "type": "captain.changed", "seq": 9, "captainId": "board", "change": "archived" })).unwrap();
        App::on_notification(&mut s, &mut rune::Tx::default(), "event", json!({ "event": ev_json(&ev) }));
        assert_eq!(s.view, View::Dispatch);
    }

    fn ev_json(ev: &crate::protocol::HelmEvent) -> serde_json::Value {
        json!({ "type": ev.kind, "seq": ev.seq, "captainId": ev.captain_id, "change": ev.change })
    }
}
