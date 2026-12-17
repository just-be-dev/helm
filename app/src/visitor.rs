//! The needs-you visitor (design "The agent walks onto the screen", v2): while Helm.app is not
//! frontmost, an agent whose needs-you item is new walks in from the right edge of the primary
//! screen, sits near the bottom-right corner and idles (`avatar::walk::IDLE`) until the item is answered, parked or
//! dismissed, then stands and walks off.
//!
//! - **Who** (`lineup.rs`): the trigger and line-up rules (new, unparked, unseen; held while Helm
//!   is in front; three characters, then a +N pill).
//! - **What** (`stage.rs`): one window's content, the frames derived at runtime from the agent's
//!   real sprite (`avatar/walk.rs`).
//! - **Where** (here): each character has its own small transparent overlay on the primary
//!   display's work area (above the Dock, below the menu bar), so no large area blocks clicks.
//!   While it walks, its window is the strip it walks along and passes every click through; once
//!   it sits, the window shrinks to the character and takes clicks (and grows for the bubble while
//!   hovered). No window is open when nobody visits, so an idle app draws nothing.
//!
//! The window is a non-activating panel that never takes keys, at the floating level, on every
//! Space but not over full-screen apps: Rune's overlay panels join full-screen Spaces too, so
//! [`native::normal_spaces_only`] clears that bit (the one native call; the design keeps
//! full-screen apps for a later setting). Reduce Motion fades in place instead of walking.
//!
//! macOS Focus is not read: its API (`INFocusStatusCenter`) needs the Intents framework, a usage
//! string and a permission prompt; the design's fallback (no status: not focused) applies.

pub mod lineup;
pub mod stage;

use std::time::Duration;

use rune::{DisplayTarget, KeyPolicy, OverlayHandle, OverlayInput, OverlayOptions, OverlayPlacement, OverlaySpec};

use crate::avatar::Spec;
use crate::state::App;
use lineup::{Lineup, Need};
use stage::{BUBBLE_H, BUBBLE_W, Look, PILL_H, PILL_W, SPRITE_H, SPRITE_W, Stage, Then};

/// From the work area's right edge to the first character, and between characters.
const MARGIN: f32 = 12.0;
const GAP: f32 = 4.0;
/// The fade that replaces the walk under Reduce Motion.
const FADE: Duration = Duration::from_millis(300);

/// The primary display's work area, in points from the display's top-left.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Area {
    pub x: f32,
    pub y: f32,
    pub w: f32,
    pub h: f32,
}

impl Area {
    /// The left edge of slot `i` (0 is nearest the corner).
    pub fn slot_x(&self, i: usize) -> f32 {
        self.x + self.w - MARGIN - (i as f32 + 1.0) * SPRITE_W - i as f32 * GAP
    }

    fn right(&self) -> f32 {
        self.x + self.w
    }

    fn bottom(&self) -> f32 {
        self.y + self.h
    }

    /// A strip along the bottom from `left` to `right`, one character high.
    pub fn strip(&self, left: f32, right: f32) -> OverlayPlacement {
        OverlayPlacement::Rect { x: left, y: self.bottom() - SPRITE_H, width: (right - left).max(SPRITE_W), height: SPRITE_H }
    }

    /// Slot `i`'s window: the character, or with the bubble above it while hovered.
    pub fn seat(&self, i: usize, hover: bool) -> OverlayPlacement {
        let x = self.slot_x(i);
        if hover {
            OverlayPlacement::Rect {
                x: x + SPRITE_W - BUBBLE_W,
                y: self.bottom() - SPRITE_H - BUBBLE_H,
                width: BUBBLE_W,
                height: SPRITE_H + BUBBLE_H,
            }
        } else {
            OverlayPlacement::Rect { x, y: self.bottom() - SPRITE_H, width: SPRITE_W, height: SPRITE_H }
        }
    }

    /// The +N pill, left of the last slot.
    pub fn pill(&self) -> OverlayPlacement {
        let x = self.slot_x(lineup::SLOTS - 1) - GAP - PILL_W;
        OverlayPlacement::Rect { x, y: self.bottom() - PILL_H - 8.0, width: PILL_W, height: PILL_H }
    }

    /// The primary display's, asked now (on the UI thread).
    fn primary() -> Option<Area> {
        let d = rune::displays().into_iter().find(|d| d.primary)?;
        let ((x, y), (w, h)) = d.work_area();
        let s = if d.scale > 0.0 { d.scale as f32 } else { 1.0 };
        Some(Area { x: (x - d.position.0) as f32 / s, y: (y - d.position.1) as f32 / s, w: w as f32 / s, h: h as f32 / s })
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Doing {
    Walking,
    Sitting,
    Leaving,
}

struct Window {
    key: String,
    handle: OverlayHandle<Stage>,
    slot: usize,
    doing: Doing,
}

pub struct Visitors {
    pub lineup: Lineup,
    /// The app's handle: set in a real run, so headless runs and tests open no windows.
    app: Option<rune::AppHandle<App>>,
    windows: Vec<Window>,
    pill: Option<(OverlayHandle<Stage>, usize)>,
    area: Option<Area>,
    /// A wake-up is scheduled for this time (ms) to admit an item past its debounce.
    tick_at: Option<i64>,
    /// `HELM_APP_VISITORS_DEMO`: sample visitors, and helmd's statuses are ignored.
    demo: bool,
    /// A snapshot scene (`sample.rs`): the windows' content drawn in the app's window instead.
    pub scene: Option<Vec<Stage>>,
}

impl Default for Visitors {
    fn default() -> Self {
        Visitors { lineup: Lineup::new(true), app: None, windows: Vec::new(), pill: None, area: None, tick_at: None, demo: false, scene: None }
    }
}

impl Visitors {
    pub fn set_app(&mut self, app: rune::AppHandle<App>) {
        self.app = Some(app);
    }

    /// Characters on screen (walking or sitting), for tests and the report.
    #[cfg_attr(not(test), allow(dead_code))]
    pub fn on_screen(&self) -> usize {
        self.windows.iter().filter(|w| w.doing != Doing::Leaving).count()
    }

    /// Open, move and close windows to match the line-up.
    fn sync(&mut self) {
        let Some(app) = self.app.clone() else { return };
        let shown = self.lineup.shown();
        if self.windows.is_empty() && self.pill.is_none() {
            // Nobody on screen: the Dock or the displays may have changed since.
            self.area = Area::primary();
        }
        let Some(area) = self.area else { return };
        let still = native::reduce_motion();
        for w in self.windows.iter_mut().filter(|w| w.doing != Doing::Leaving) {
            if !shown.slots.iter().any(|n| n.key() == w.key) {
                leave(&app, w, &area, still);
            }
        }
        for (i, need) in shown.slots.iter().enumerate() {
            let key = need.key();
            if let Some(w) = self.windows.iter_mut().find(|w| w.key == key && w.doing != Doing::Leaving) {
                let fresh = need.clone();
                w.handle.update(move |s: &mut Stage, _| s.need = fresh);
                if w.slot != i {
                    // Someone nearer the corner left: walk right to the free slot.
                    let (from, to) = (area.slot_x(w.slot), area.slot_x(i));
                    w.slot = i;
                    if still {
                        w.handle.set_placement(Some(area.seat(i, false)));
                        w.handle.update(|s: &mut Stage, _| s.hover = false);
                    } else {
                        w.doing = Doing::Walking;
                        w.handle.set_input(OverlayInput::None);
                        w.handle.set_placement(Some(area.strip(from, to + SPRITE_W)));
                        w.handle.update(move |s: &mut Stage, _| s.walk(0.0, to - from, Then::Sit));
                    }
                }
                continue;
            }
            self.windows.push(arrive(&app, need.clone(), i, &area, still));
        }
        match (shown.more, &self.pill) {
            (0, Some((h, _))) => {
                h.close();
                self.pill = None;
            }
            (0, None) => {}
            (n, Some((h, was))) if n != *was => {
                h.update(move |s: &mut Stage, _| s.look = Look::Pill { more: n });
                self.pill = Some((h.clone(), n));
            }
            (_, Some(_)) => {}
            (n, None) => {
                let Some(first) = shown.oldest_more.clone() else { return };
                let h = open_window(&app, first, Look::Pill { more: n }, area.pill(), OverlayInput::All);
                h.show();
                self.pill = Some((h, n));
            }
        }
    }
}

/// A new character: its window is the strip from its slot to the screen's edge, and it walks in.
fn arrive(app: &rune::AppHandle<App>, need: Need, slot: usize, area: &Area, still: bool) -> Window {
    let key = need.key();
    let handle = if still {
        let h = open_window(app, need, Look::Sit, area.seat(slot, false), OverlayInput::Regions);
        h.fade_in(FADE);
        h
    } else {
        let (left, right) = (area.slot_x(slot), area.right());
        let h = open_window(app, need, Look::walk(right - left, 0.0, Then::Sit), area.strip(left, right), OverlayInput::None);
        h.show();
        h
    };
    Window { key, handle, slot, doing: if still { Doing::Sitting } else { Doing::Walking } }
}

/// Stand up and walk off right (or fade out), then close.
fn leave(app: &rune::AppHandle<App>, w: &mut Window, area: &Area, still: bool) {
    w.doing = Doing::Leaving;
    if still {
        w.handle.fade_out(FADE);
        let h = w.handle.clone();
        let key = w.key.clone();
        later(app, FADE, move |s| {
            h.close();
            s.visitors.windows.retain(|w| !(w.key == key && w.doing == Doing::Leaving));
        });
        return;
    }
    let (left, right) = (area.slot_x(w.slot), area.right());
    w.handle.set_input(OverlayInput::None);
    w.handle.set_placement(Some(area.strip(left, right)));
    w.handle.update(move |s: &mut Stage, _| s.walk(0.0, right - left, Then::Gone));
}

fn open_window(app: &rune::AppHandle<App>, need: Need, look: Look, at: OverlayPlacement, input: OverlayInput) -> OverlayHandle<Stage> {
    let handle = app.clone();
    app.overlay(move || {
        let options = OverlayOptions { placement: Some(at), display: DisplayTarget::Primary, keys: KeyPolicy::None, input, ..Default::default() };
        let (w, h) = match at {
            OverlayPlacement::Rect { width, height, .. } => (width, height),
            _ => (SPRITE_W, SPRITE_H),
        };
        let spec = OverlaySpec::new("visitor", (w, h), stage::view)
            .options(options)
            .macos_level(native::FLOATING)
            .poll(stage::poll)
            .on_created(|c| native::normal_spaces_only(c.window_number));
        (spec, Stage::new(Some(handle), need, look))
    })
}

/// A snapshot scene: the window as the desktop, each window's content where `Area` puts
/// its window (slots from the corner, a hovered one grown for its bubble, the pill on the left).
pub fn scene_view(stages: &[Stage], k: &rune_kit::Kit, (w, h): (f32, f32)) -> rune::El {
    const DOCK: f32 = 18.0;
    let area = Area { x: 0.0, y: 0.0, w, h: h - DOCK };
    let mut desk = rune::el().key("visitor-scene").w_full().h_full().fill(rune::color::hex("#2b3a4e").unwrap_or(k.c.bg_base));
    desk = desk.child(rune::el().w_full().h(DOCK).fill(k.alpha(k.c.surface_raised_base, 0.6)).absolute(0.0, area.bottom()));
    let mut slot = 0;
    for s in stages {
        let at = match s.look {
            Look::Pill { .. } => area.pill(),
            _ => {
                slot += 1;
                area.seat(slot - 1, s.hover)
            }
        };
        let OverlayPlacement::Rect { x, y, width, height } = at else { continue };
        desk = desk.child(rune::el().size(width, height).absolute(x, y).child(stage::content(s, k)));
    }
    desk
}

/// Run `f` on the UI thread after `delay`.
fn later(app: &rune::AppHandle<App>, delay: Duration, f: impl FnOnce(&mut App) + Send + 'static) {
    let app = app.clone();
    let _ = std::thread::Builder::new().name("helm-app-visitor".into()).spawn(move || {
        std::thread::sleep(delay);
        app.update(move |s: &mut App, _| f(s));
    });
}

impl App {
    /// A new `status`: who needs the user now.
    pub fn visitors_status(&mut self) {
        if self.visitors.demo {
            return;
        }
        let Some(status) = &self.status else { return };
        let mut open = Vec::new();
        let mut parked = Vec::new();
        for agent in &status.agents {
            for item in agent.digest.needs_you.iter().filter(|i| i.answer.is_none()) {
                if item.parked_at.is_some() {
                    parked.push(lineup::key(&agent.agent_id, &item.id));
                    continue;
                }
                open.push(Need {
                    agent_id: agent.agent_id.clone(),
                    item_id: item.id.clone(),
                    agent: agent.name.clone(),
                    text: item.text.clone(),
                    spec: Spec::of(agent),
                });
            }
        }
        self.visitors.lineup.status(open, parked, crate::activity::now_ms());
        if let Some(p) = &self.need {
            self.visitors.lineup.opened(&lineup::key(&p.agent_id, &p.item_id));
        }
        self.visitors_admit();
    }

    /// Admit who may come now, schedule the next debounce, and update the windows.
    pub fn visitors_admit(&mut self) {
        let now = crate::activity::now_ms();
        let due = self.visitors.lineup.admit(rune_notify::app_focused(), now);
        if let (Some(due), Some(app)) = (due, self.visitors.app.clone())
            && self.visitors.tick_at.is_none_or(|t| due < t)
        {
            self.visitors.tick_at = Some(due);
            later(&app, Duration::from_millis((due - now).max(0) as u64 + 50), |s| {
                s.visitors.tick_at = None;
                s.visitors_admit();
            });
        }
        self.visitors.sync();
    }

    /// The app window gained or lost focus: held visitors may come now.
    pub fn visitors_focus(&mut self, focused: bool) {
        if !focused {
            self.visitors_admit();
        }
    }

    /// The "Visitors on screen" setting (loaded or switched).
    pub fn visitors_setting(&mut self) {
        let on = self.notifier.visitors_on();
        if self.visitors.lineup.on != on {
            self.visitors.lineup.set_on(on);
            self.visitors_admit();
        }
    }

    /// A walk ended: sit down in the slot (the window shrinks to the character), or close.
    pub fn visitor_walked(&mut self, key: &str, then: Then) {
        let Some(area) = self.visitors.area else { return };
        let v = &mut self.visitors;
        match then {
            Then::Gone => {
                if let Some(i) = v.windows.iter().position(|w| w.key == key && w.doing == Doing::Leaving) {
                    v.windows.remove(i).handle.close();
                }
            }
            Then::Sit => {
                if let Some(w) = v.windows.iter_mut().find(|w| w.key == key && w.doing == Doing::Walking) {
                    w.doing = Doing::Sitting;
                    w.handle.set_placement(Some(area.seat(w.slot, false)));
                    w.handle.set_input(OverlayInput::Regions);
                    w.handle.update(|s: &mut Stage, tx| {
                        s.sit();
                        // The idle's intro steps from the overlay's poll.
                        tx.wake_after(std::time::Duration::ZERO);
                    });
                }
            }
        }
    }

    /// The pointer went over a sitting character or off it: room for the bubble, or not.
    pub fn visitor_hover(&mut self, key: &str, over: bool) {
        let Some(area) = self.visitors.area else { return };
        if let Some(w) = self.visitors.windows.iter().find(|w| w.key == key && w.doing == Doing::Sitting) {
            w.handle.set_placement(Some(area.seat(w.slot, over)));
        }
    }

    /// A click on a character: Helm comes to the front on its item. The character stays until the
    /// item is answered, so the click cannot lose the reminder.
    pub fn visitor_open(&mut self, key: &str) {
        let Some(n) = self.visitors.lineup.find(key).cloned() else { return };
        if let Some(app) = &self.visitors.app {
            app.open();
        }
        rune_notify::bring_to_front();
        self.open_notification(&crate::notify::Target::Need { agent: n.agent_id, item: n.item_id });
    }

    /// The pill: open the oldest of those waiting behind it.
    pub fn visitor_open_more(&mut self) {
        if let Some(n) = self.visitors.lineup.shown().oldest_more {
            self.visitor_open(&n.key());
        }
    }

    /// `HELM_APP_VISITORS_DEMO=<n>` (a manual check without agents): `n` sample agents need the
    /// user, whether or not Helm is in front; `HELM_APP_VISITORS_DEMO_LEAVE=<s>` answers the
    /// first one after `s` seconds.
    pub fn visitors_demo(&mut self, n: usize, leave_after: Option<u64>) {
        let Some(app) = self.visitors.app.clone() else { return };
        self.visitors.demo = true;
        let names = ["warp", "scout", "bark", "nova", "bolt", "helm"];
        let texts = [
            "Merge the overlay spike into main? CI is green and the review guide is up.",
            "Which display should the visitors use when the laptop lid is closed?",
            "Approve: npm publish --tag next",
            "Pick a name for the new agent.",
            "The deploy needs a 2FA code.",
            "Review ready: needs-you visitor v1",
        ];
        let needs: Vec<Need> = (0..n)
            .map(|i| Need {
                agent_id: names[i % names.len()].into(),
                item_id: format!("demo-{i}"),
                agent: names[i % names.len()].into(),
                text: texts[i % texts.len()].into(),
                spec: Spec::named(names[i % names.len()]),
            })
            .collect();
        // A moment after launch, once the window (and so the displays) are there.
        let first = needs.clone();
        later(&app, Duration::from_millis(1500), move |s| {
            let l = &mut s.visitors.lineup;
            l.status(vec![], vec![], 0);
            l.status(first, vec![], 0);
            l.admit(false, lineup::DEBOUNCE_MS);
            s.visitors.sync();
        });
        if let Some(secs) = leave_after {
            later(&app, Duration::from_secs(secs), move |s| {
                s.visitors.lineup.status(needs[1..].to_vec(), vec![], 0);
                s.visitors.sync();
            });
        }
    }

    /// × or a right-click: it walks off and does not come back for this item.
    pub fn visitor_dismiss(&mut self, key: &str) {
        self.visitors.lineup.dismiss(key);
        self.visitors_admit();
    }
}

/// The macOS calls Rune does not make.
mod native {
    /// `NSWindow.Level.floating`: above app windows, below the Dock and menus.
    pub const FLOATING: isize = 3;

    /// Every Space but not full-screen ones: Rune's overlay panels also set
    /// `fullScreenAuxiliary`; this sets `canJoinAllSpaces | stationary | ignoresCycle` only.
    #[cfg(target_os = "macos")]
    pub fn normal_spaces_only(window: Option<u32>) {
        use objc2_app_kit::{NSApplication, NSWindowCollectionBehavior as B};
        let (Some(n), Some(mtm)) = (window, objc2_foundation::MainThreadMarker::new()) else { return };
        if let Some(w) = NSApplication::sharedApplication(mtm).windowWithWindowNumber(n as isize) {
            w.setCollectionBehavior(B::CanJoinAllSpaces | B::Stationary | B::IgnoresCycle);
        }
    }

    #[cfg(not(target_os = "macos"))]
    pub fn normal_spaces_only(_: Option<u32>) {}

    /// System Settings → Accessibility → Display → Reduce motion.
    #[cfg(target_os = "macos")]
    pub fn reduce_motion() -> bool {
        objc2_app_kit::NSWorkspace::sharedWorkspace().accessibilityDisplayShouldReduceMotion()
    }

    #[cfg(not(target_os = "macos"))]
    pub fn reduce_motion() -> bool {
        false
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn area() -> Area {
        // A 1512×982 display with the menu bar (33) and a 70-point Dock at the bottom.
        Area { x: 0.0, y: 33.0, w: 1512.0, h: 982.0 - 33.0 - 70.0 }
    }

    fn rect(p: OverlayPlacement) -> (f32, f32, f32, f32) {
        match p {
            OverlayPlacement::Rect { x, y, width, height } => (x, y, width, height),
            _ => panic!("a rect"),
        }
    }

    #[test]
    fn slots_line_up_from_the_corner_inside_the_work_area() {
        let a = area();
        let (x0, y0, w0, h0) = rect(a.seat(0, false));
        assert_eq!((x0 + w0, y0 + h0), (1512.0 - MARGIN, 982.0 - 70.0), "the first sits in the corner, on the Dock's edge");
        let (x1, ..) = rect(a.seat(1, false));
        assert_eq!(x1 + SPRITE_W + GAP, x0, "the next one to its left");
        let (px, _, pw, _) = rect(a.pill());
        assert!(px + pw < a.slot_x(2), "the pill left of the third");
        // Hovered, the window grows up and left for the bubble; the character stays put.
        let (hx, hy, hw, hh) = rect(a.seat(0, true));
        assert_eq!((hx + hw, hy + hh), (x0 + w0, y0 + h0));
        assert!(hy >= a.y);
    }

    #[test]
    fn the_walk_strip_reaches_the_edge() {
        let a = area();
        let (x, y, w, h) = rect(a.strip(a.slot_x(2), a.right()));
        assert_eq!((x, x + w, y + h, h), (a.slot_x(2), 1512.0, a.bottom(), SPRITE_H));
    }

    #[test]
    fn headless_runs_open_no_windows() {
        let mut s = App::default();
        s.visitors.lineup.status(vec![], vec![], 0);
        let n = Need { agent_id: "a".into(), item_id: "1".into(), agent: "warp".into(), text: "Merge?".into(), spec: Spec::named("warp") };
        s.visitors.lineup.status(vec![n], vec![], 0);
        s.visitors.lineup.admit(false, 10_000);
        s.visitors.sync();
        assert_eq!(s.visitors.on_screen(), 0);
        assert_eq!(s.visitors.lineup.shown().slots.len(), 1);
    }
}
