use super::*;
use rune::{Env, Key, KeyEvent, Mods, Runtime};

fn toggle() -> KeyEvent {
    KeyEvent { key: Key::Command('a'), mods: Mods { cmd: true, shift: true, ..Default::default() } }
}
fn plain(key: Key) -> KeyEvent {
    KeyEvent { key, mods: Mods::default() }
}
fn cmd_enter() -> KeyEvent {
    KeyEvent { key: Key::Enter, mods: Mods { cmd: true, ..Default::default() } }
}

fn app(scene: fn(&mut App)) -> Runtime<App> {
    let mut s = App::default();
    scene(&mut s);
    let mut rt = Runtime::new(s, crate::view::view, (1180.0, 760.0), Env::new(true, 1.0));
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

fn hover(rt: &mut Runtime<App>, x: f32, y: f32) {
    rt.pointer_move(x, y);
    settle(rt);
}

fn click(rt: &mut Runtime<App>, x: f32, y: f32) {
    hover(rt, x, y);
    rt.pointer_down(x, y);
    rt.pointer_up(x, y);
    settle(rt);
}

fn type_text(rt: &mut Runtime<App>, t: &str) {
    for c in t.chars() {
        rt.key(plain(Key::Text(c.to_string())));
    }
    rt.frame(1.0 / 60.0);
}

fn ids() -> (Vec<String>, Vec<String>) {
    (vec!["board".into(), "docs".into()], vec!["board-agent".into(), "board-3".into()])
}

fn target(kind: &str) -> Target {
    Target { kind: kind.into(), rect: [10.0, 20.0, 100.5, 30.0], area: "main pane".into(), ..Default::default() }
}

#[test]
fn shortcut_toggles_and_is_not_select_all() {
    assert!(is_toggle(&toggle()));
    assert!(!is_toggle(&KeyEvent { key: Key::Command('a'), mods: Mods { cmd: true, ..Default::default() } }), "⌘A stays select-all");
    let mut rt = app(crate::sample::agent);
    rt.key(toggle());
    settle(&mut rt);
    assert!(rt.state.markup.on && rt.find("markup-bar").is_some(), "⇧⌘A enters, with the bar");
    rt.key(toggle());
    settle(&mut rt);
    assert!(!rt.state.markup.on && rt.find("markup-bar").is_none(), "⇧⌘A leaves when there's nothing to lose");
}

#[test]
fn meaningful_keys() {
    for k in ["composer-send", "nav-board", "feed-e1", "agent-digest-0"] {
        assert!(meaningful(k), "{k}");
    }
    for k in ["", "#3", "label", "kit-root", "markup-pin-1", "d12", "icon"] {
        assert!(!meaningful(k), "{k}");
    }
}

#[test]
fn ids_name_threads_before_their_agent() {
    let (c, t) = ids();
    let chain = vec!["main-pane".to_string(), "thread-board-3".to_string()];
    assert_eq!(ids_in(&chain, &c, &t), vec!["thread board-3".to_string(), "agent board".to_string()]);
    assert_eq!(ids_in(&["nav-docs".to_string()], &c, &t), vec!["agent docs".to_string()]);
    assert!(ids_in(&["composer-send".to_string()], &c, &t).is_empty(), "no false hit on unrelated keys");
    assert!(ids_in(&["boardwalk".to_string()], &c, &t).is_empty(), "a prefix is not a mention");
}

#[test]
fn rect_of_any_drag_direction() {
    assert_eq!(rect_of([50.0, 40.0], [10.0, 100.0]), [10.0, 40.0, 40.0, 60.0]);
}

#[test]
fn message_numbers_each_annotation_with_its_context() {
    let mut a = target("button in composer");
    a.text = "Send".into();
    a.key = Some("composer-send".into());
    a.chain = vec!["main-pane".into(), "composer".into(), "composer-send".into()];
    a.ids = vec!["agent board".into()];
    let marks = vec![
        Mark { note: "Too small\nand grey".into(), target: a, view: "agent “Board” (board)".into(), shot: 0, ..Default::default() },
        Mark { note: "Cramped".into(), target: target("free rectangle"), view: "Orchestrator (feed)".into(), shot: 0, ..Default::default() },
    ];
    let m = message(&marks, [1180.0, 760.0], &[Ok(())]);
    assert!(m.starts_with("UI annotations from the Helm app (2)"), "{m}");
    assert!(m.contains("Window 1180×760 points"), "{m}");
    assert!(m.contains("attached screenshot"), "{m}");
    assert!(m.contains("\n1. Too small\n   and grey\n   View: agent “Board” (board)\n   Picked: button in composer “Send”\n"), "{m}");
    assert!(m.contains("   Where: main pane; key `composer-send`\n   Element path: main-pane › composer › composer-send\n   Ids: agent board\n   Bounds: x 10, y 20, w 101, h 30\n"), "{m}");
    assert!(m.contains("\n2. Cramped\n   View: Orchestrator (feed)\n   Picked: free rectangle\n   Where: main pane\n   Bounds:"), "{m}");
    let none = message(&marks[..1], [800.0, 600.0], &[Err("no native window to capture".into())]);
    assert!(none.contains("(1): the user marked one place") && none.contains("No screenshot: no native window to capture."), "{none}");
    assert_eq!(sent_text(1, false), "Sent 1 annotation to Helm");
    assert_eq!(sent_text(3, false), "Sent 3 annotations to Helm");
}

#[test]
fn pick_climbs_to_the_part_of_the_ui() {
    let rt = app(crate::sample::agent);
    let (c, t) = ids();
    let elements = rt.elements();
    let (x, y) = rt.find("composer-send").expect("the send button");
    let p = pick(&elements, x, y, &c, &t).expect("something under the send button");
    assert_eq!(p.key.as_deref(), Some("composer-send"), "{p:?}");
    assert!(p.kind.starts_with("button"), "{p:?}");
    assert!(p.rect[2] > 0.0 && p.rect[3] > 0.0);
    let (x, y) = rt.find("nav-board").expect("the sidebar row");
    let p = pick(&elements, x, y, &c, &t).expect("the row");
    assert_eq!(p.area, "sidebar", "{p:?}");
    assert!(p.ids.contains(&"agent board".to_string()), "{p:?}");
    assert!(p.text.contains("Board"), "{p:?}");
    assert_eq!(p.text.matches("Board").count(), 1, "the row's label and its lines are not repeated: {p:?}");
}

#[test]
fn two_annotations_then_send_without_helmd() {
    let mut rt = app(crate::sample::agent);
    rt.key(toggle());
    settle(&mut rt);

    // 1: hover highlights, a click picks, the note box opens; Enter adds pin 1.
    let (x, y) = rt.find("composer-send").expect("send button");
    hover(&mut rt, x, y);
    assert_eq!(rt.state.markup.hover.as_ref().and_then(|h| h.key.as_deref()), Some("composer-send"), "hover picks the button");
    assert!(rt.find("markup-hover").is_some(), "and outlines it");
    click(&mut rt, x, y);
    assert!(rt.state.markup.editing.is_some() && rt.find("markup-note").is_some(), "the note box opens");
    type_text(&mut rt, "Send button is too faint");
    rt.key(plain(Key::Enter));
    settle(&mut rt);
    assert_eq!(rt.state.markup.marks.len(), 1);
    assert_eq!(rt.state.markup.marks[0].note, "Send button is too faint");
    assert!(rt.state.markup.marks[0].view.starts_with("agent"), "{:?}", rt.state.markup.marks[0].view);
    // One note and picking stops: no catcher, no hover; the bar stays with Send and Add another.
    let m = &rt.state.markup;
    assert!(m.on && !m.picking && m.editing.is_none() && m.hover.is_none(), "picking stops after a note");
    assert!(rt.find("markup-catcher").is_none(), "the app gets clicks again");
    assert!(rt.find("markup-bar").is_some() && rt.find("markup-send").is_some() && rt.find("markup-annotate").is_some());
    hover(&mut rt, x, y);
    assert!(rt.state.markup.hover.is_none() && rt.find("markup-hover").is_none(), "no hover highlight");

    // 2: ⇧⌘A picks again with the draft kept; a drag marks a free rectangle.
    rt.key(toggle());
    settle(&mut rt);
    assert!(rt.state.markup.picking && rt.state.markup.marks.len() == 1, "⇧⌘A re-arms");
    rt.key(toggle());
    settle(&mut rt);
    assert!(rt.state.markup.on && rt.state.markup.picking, "⇧⌘A again keeps picking: it doesn't leave with a draft");
    rt.pointer_move(400.0, 200.0);
    rt.frame(1.0 / 60.0);
    rt.pointer_down(400.0, 200.0);
    for i in 1..=10 {
        rt.pointer_move(400.0 + 20.0 * i as f32, 200.0 + 8.0 * i as f32);
        rt.frame(1.0 / 60.0);
    }
    assert!(rt.state.markup.drag.is_some(), "dragging draws a rectangle");
    rt.pointer_up(600.0, 280.0);
    settle(&mut rt);
    let e = rt.state.markup.editing.clone().expect("a drag opens the note box");
    assert_eq!(e.target.kind, "free rectangle");
    assert_eq!(e.target.rect, [400.0, 200.0, 200.0, 80.0]);
    type_text(&mut rt, "Too much space here");

    // Esc closes the box (still picking), then stops picking: pin 1 is kept, nothing is asked.
    rt.key(plain(Key::Escape));
    settle(&mut rt);
    assert!(rt.state.markup.editing.is_none() && rt.state.markup.picking);
    rt.key(plain(Key::Escape));
    settle(&mut rt);
    let m = &rt.state.markup;
    assert!(m.on && !m.picking && !m.confirm_discard && m.marks.len() == 1, "stops picking, keeps the pin");
    assert!(rt.find("markup-catcher").is_none() && rt.find("markup-annotate").is_some(), "the app is usable again");
    // A third Esc asks to discard the draft; a fourth keeps it.
    rt.key(plain(Key::Escape));
    settle(&mut rt);
    assert!(rt.state.markup.confirm_discard && rt.find("markup-discard").is_some(), "Esc then asks to discard");
    rt.key(plain(Key::Escape));
    settle(&mut rt);
    assert!(rt.state.markup.on && !rt.state.markup.confirm_discard && rt.state.markup.marks.len() == 1);

    // The panel's Add another picks again, pin 2, then ⌘↩ from the note box adds it and sends; offline, it says so and keeps both.
    press_key(&mut rt, "markup-annotate");
    assert!(rt.state.markup.picking);
    let (x, y) = rt.find("composer-send").expect("send button");
    click(&mut rt, x, y);
    assert!(rt.state.markup.editing.is_some());
    type_text(&mut rt, "Too much space here");
    rt.key(cmd_enter());
    settle(&mut rt);
    let m = &rt.state.markup;
    assert_eq!(m.marks.len(), 2, "⌘↩ adds the open note first");
    assert_eq!(m.error.as_deref(), Some("Not connected to helmd"));
    assert!(m.on && m.send.is_none());
}

#[test]
fn one_note_sends_with_cmd_enter_without_picking() {
    let mut rt = app(crate::sample::agent);
    rt.key(toggle());
    settle(&mut rt);
    let (x, y) = rt.find("composer-send").expect("send button");
    click(&mut rt, x, y);
    type_text(&mut rt, "faint");
    rt.key(plain(Key::Enter));
    settle(&mut rt);
    assert!(!rt.state.markup.picking && rt.state.markup.marks.len() == 1);
    rt.key(cmd_enter());
    settle(&mut rt);
    let m = &rt.state.markup;
    assert_eq!(m.error.as_deref(), Some("Not connected to helmd"), "⌘↩ sends the one pin");
    assert_eq!(m.marks.len(), 1);
}

#[test]
fn discard_asks_first() {
    let mut rt = app(crate::sample::agent);
    rt.key(toggle());
    settle(&mut rt);
    let (x, y) = rt.find("composer-send").expect("send button");
    click(&mut rt, x, y);
    type_text(&mut rt, "faint");
    rt.key(plain(Key::Enter));
    settle(&mut rt);
    press_key(&mut rt, "markup-discard-all");
    assert!(rt.state.markup.confirm_discard && rt.find("markup-discard").is_some(), "asks first");
    press_key(&mut rt, "markup-keep");
    assert!(!rt.state.markup.confirm_discard && rt.state.markup.marks.len() == 1);
    press_key(&mut rt, "markup-discard-all");
    press_key(&mut rt, "markup-discard");
    assert!(!rt.state.markup.on && rt.state.markup.marks.is_empty());
}

#[test]
fn the_app_is_used_between_annotations() {
    let mut rt = app(crate::sample::long_agent);
    rt.key(toggle());
    settle(&mut rt);
    assert!(rt.state.markup.picking && rt.find("markup-catcher").is_some());

    // Pin 1 on this view: its screenshot is taken right away (headless: none, and it says why).
    let (x, y) = rt.find("composer-send").expect("send button");
    click(&mut rt, x, y);
    type_text(&mut rt, "one");
    rt.key(plain(Key::Enter));
    settle(&mut rt);
    let m = &rt.state.markup;
    assert_eq!((m.marks.len(), m.shots.len(), m.marks[0].shot), (1, 1, 0));
    assert!(m.capture.is_none() && matches!(m.shots[0].image, Some(Err(_))), "{:?}", m.shots);
    assert!(!m.picking && !m.shots[0].open, "picking stops; the shot closes once its screenshot is in");
    rt.key(toggle());
    settle(&mut rt);

    // The wheel over the catcher scrolls the transcript under it, and ends the shot.
    let (sx, sy) = (500.0, 300.0);
    hover(&mut rt, sx, sy);
    let viewport = rt.state.markup.viewport.clone().expect("a scroll viewport under the pointer");
    let before: Vec<(String, f32)> =
        rt.elements().iter().filter(|e| e.path.starts_with(&viewport) && e.path != viewport).map(|e| (e.path.clone(), e.rect[1])).collect();
    let moved_from = |rt: &Runtime<App>| {
        let after = rt.elements();
        before.iter().any(|(p, y)| after.iter().any(|e| &e.path == p && (e.rect[1] - y).abs() > 1.0))
    };
    rt.wheel_event(rune::WheelEvent::new(0.0, -300.0).at(sx, sy));
    settle(&mut rt);
    let mut moved = moved_from(&rt);
    if !moved {
        rt.wheel_event(rune::WheelEvent::new(0.0, 300.0).at(sx, sy));
        settle(&mut rt);
        moved = moved_from(&rt);
    }
    assert!(moved, "the wheel scrolled {viewport}");
    assert!(rt.state.markup.picking && !rt.state.markup.shots[0].open, "still picking; the shot is closed");
    assert!(rt.find("markup-pin-1").is_none(), "its pin is no longer drawn where things moved");

    // Holding ⌥ lifts the catcher: a click reaches the app.
    rt.update(|s, _| crate::markup::on_modifiers(s, Mods { alt: true, ..Default::default() }));
    settle(&mut rt);
    assert!(rt.state.markup.passthrough && rt.find("markup-catcher").is_none());
    rt.update(|s, _| crate::markup::on_modifiers(s, Mods::default()));
    settle(&mut rt);
    assert!(!rt.state.markup.passthrough && rt.find("markup-catcher").is_some());

    // Pin 2 after scrolling starts a new screenshot; Esc stops picking; another view; pin 3 there.
    let (x, y) = rt.find("composer-send").expect("send button");
    click(&mut rt, x, y);
    type_text(&mut rt, "two");
    rt.key(plain(Key::Enter));
    settle(&mut rt);
    assert!(!rt.state.markup.picking && rt.state.markup.marks.len() == 2);
    rt.update(|s, _| crate::sample::settings(s));
    settle(&mut rt);
    rt.key(toggle());
    settle(&mut rt);
    assert!(rt.state.markup.picking && rt.state.markup.marks.len() == 2, "⇧⌘A picks again, the draft kept");
    let (x, y) = (300.0, 300.0);
    click(&mut rt, x, y);
    assert!(rt.state.markup.editing.is_some(), "a pick on the settings view");
    type_text(&mut rt, "three");
    rt.key(plain(Key::Enter));
    settle(&mut rt);
    let m = &rt.state.markup;
    let shots: Vec<usize> = m.marks.iter().map(|mk| mk.shot).collect();
    assert_eq!(shots, vec![0, 1, 2]);
    assert_ne!(m.marks[0].view, m.marks[2].view);
    assert!(rt.find("markup-pin-1").is_none());
    let (title, _) = bar_text(m);
    assert_eq!(title, "3 annotations · using the app");
    let text = message(&m.marks, [1180.0, 760.0], &[Ok(()), Err("x".into()), Ok(())]);
    assert!(text.contains("The 2 attached screenshots"), "{text}");
    assert!(
        text.contains("   Screenshot: 1 of 2\n") && text.contains("   Screenshot: none (x)\n") && text.contains("   Screenshot: 2 of 2\n"),
        "{text}"
    );
}

fn press_key(rt: &mut Runtime<App>, k: &str) {
    let (x, y) = rt.find(k).unwrap_or_else(|| panic!("no {k}"));
    // The catcher is under the bar: the button is drawn above it.
    rt.pointer_move(x, y);
    rt.frame(1.0 / 60.0);
    rt.pointer_down(x, y);
    rt.pointer_up(x, y);
    settle(rt);
}

#[test]
fn capture_runs_after_a_frame_without_the_note_box() {
    let mut s = App::default();
    s.markup.on = true;
    s.markup.picking = true;
    s.markup.editing = Some(Editing::new(target("panel")));
    s.markup.capture = Some(Capture { at: None, running: false });
    let mut rt = Runtime::new(s, crate::view::view, (900.0, 600.0), Env::new(true, 1.0));
    rt.poll = Some(crate::poll);
    rt.frame(1.0 / 60.0);
    assert!(rt.find("markup-note").is_none() && rt.find("markup-bar").is_none(), "the screenshot frame shows the target only");
    assert!(rt.find("markup-pin-new").is_some() && rt.find("markup-picked").is_some(), "with its outline and pin");
    for _ in 0..4 {
        rt.frame(0.25);
    }
    // No window (headless): the capture fails, and the box opens with that on record.
    assert!(rt.state.markup.capture.is_none());
    assert!(matches!(rt.state.markup.editing.as_ref().and_then(|e| e.image.as_ref()), Some(Err(_))));
    assert!(rt.find("markup-note").is_some(), "the box opens once the capture is in");
}

/// Pick the send button on the agent view and let its capture finish (headless: it fails).
fn open_box_on_send(rt: &mut Runtime<App>) -> (f32, f32) {
    rt.key(toggle());
    settle(rt);
    let (x, y) = rt.find("composer-send").expect("send button");
    click(rt, x, y);
    (x, y)
}

#[test]
fn the_box_freezes_its_target_when_it_opens() {
    let mut rt = app(crate::sample::agent);
    open_box_on_send(&mut rt);
    let e = rt.state.markup.editing.clone().expect("the box is open");
    assert!(e.image.is_some(), "the screenshot was taken as the box opened, not at submit");
    assert_eq!(e.target.key.as_deref(), Some("composer-send"));
    assert!(e.view.starts_with("agent"), "{:?}", e.view);
    // The UI changes before the user is done: another view is shown, the window is resized.
    let frozen = e.clone();
    rt.state.view = crate::state::View::Settings;
    rt.set_viewport((900.0, 500.0), 1.0);
    settle(&mut rt);
    type_text(&mut rt, "faint");
    // Poke the capture slot with a different image: it must not be taken again at submit.
    rt.state.markup.editing.as_mut().unwrap().image = Some(Ok(vec![1, 2, 3]));
    rt.key(plain(Key::Enter));
    settle(&mut rt);
    let m = &rt.state.markup;
    assert_eq!(m.marks.len(), 1);
    assert_eq!(m.marks[0].target, frozen.target, "the target is the one drawn around");
    assert_eq!(m.marks[0].view, frozen.view, "and the view it was drawn on");
    assert_eq!(m.shots[m.marks[0].shot].image, Some(Ok(vec![1, 2, 3])), "the image is the box-open capture");
    assert!(m.capture.is_none(), "submitting takes no screenshot");
}

#[test]
fn each_annotation_keeps_its_own_capture() {
    let mut rt = app(crate::sample::agent);
    let (x, y) = open_box_on_send(&mut rt);
    rt.state.markup.editing.as_mut().unwrap().image = Some(Ok(vec![1]));
    type_text(&mut rt, "one");
    rt.key(plain(Key::Enter));
    settle(&mut rt);
    rt.key(toggle());
    settle(&mut rt);
    click(&mut rt, x, y);
    rt.state.markup.editing.as_mut().unwrap().image = Some(Ok(vec![2]));
    type_text(&mut rt, "two");
    rt.key(plain(Key::Enter));
    settle(&mut rt);
    let m = &rt.state.markup;
    assert_eq!(m.marks.len(), 2);
    assert_ne!(m.marks[0].shot, m.marks[1].shot);
    assert_eq!(m.shots[m.marks[0].shot].image, Some(Ok(vec![1])));
    assert_eq!(m.shots[m.marks[1].shot].image, Some(Ok(vec![2])));
    // Undoing the first keeps the second's.
    rt.state.markup_remove(0);
    assert_eq!(rt.state.markup.shots.len(), 1);
    assert_eq!(rt.state.markup.shots[rt.state.markup.marks[0].shot].image, Some(Ok(vec![2])));
}

#[test]
fn the_outline_follows_a_keyed_element_and_keeps_the_hint_when_it_vanishes() {
    let mut rt = app(crate::sample::agent);
    open_box_on_send(&mut rt);
    let before = rt.state.markup.editing.clone().unwrap();
    assert!(!before.gone && before.live == before.target.rect);
    // The layout moves: a narrower and shorter window carries the composer along.
    rt.set_viewport((1130.0, 600.0), 1.0);
    settle(&mut rt);
    let (x, y) = rt.find("composer-send").expect("the button is still there");
    let e = rt.state.markup.editing.clone().unwrap();
    assert!(!e.gone);
    assert_ne!(e.live, e.target.rect, "the outline moved");
    assert!(
        (e.live[0] + e.live[2] / 2.0 - x).abs() < 1.0 && (e.live[1] + e.live[3] / 2.0 - y).abs() < 1.0,
        "to where the button is: {:?} vs {x},{y}",
        e.live
    );
    assert!(rt.find("markup-changed").is_none());
    let moved = rt.find("markup-picked").expect("the outline");
    assert!((moved.0 - (e.live[0] + e.live[2] / 2.0)).abs() < 3.0, "drawn at the new place");
    // The element leaves: the outline stays at its last place, with the hint.
    rt.state.markup.editing.as_mut().unwrap().target.key = Some("no-such-key".into());
    settle(&mut rt);
    let gone = rt.state.markup.editing.clone().unwrap();
    assert!(gone.gone && gone.live == e.live, "kept at its last bounds");
    assert!(rt.find("markup-changed").is_some(), "the hint shows");
    assert_eq!(gone.target.rect, before.target.rect, "what is sent still names the frozen bounds");
}

#[test]
fn a_free_rectangle_rides_the_element_under_its_centre() {
    let rt = app(crate::sample::agent);
    let elements = rt.elements();
    let (x, y) = rt.find("composer-send").unwrap();
    let r = [x - 5.0, y - 5.0, 10.0, 10.0];
    let follow = region_anchor(&elements, r);
    assert!(matches!(follow, Follow::Region { .. }), "{follow:?}");
    let e = Editing { follow, ..Editing::new(Target { rect: r, ..target("free rectangle") }) };
    assert_eq!(e.followed(&elements), Some(r), "unmoved");
    let mut moved = elements.clone();
    for el in &mut moved {
        el.rect[1] -= 40.0;
    }
    assert_eq!(e.followed(&moved), Some([r[0], r[1] - 40.0, 10.0, 10.0]), "scrolled up 40");
    moved.clear();
    assert_eq!(e.followed(&moved), None, "its anchor left");
}

#[test]
fn sent_note_is_transient() {
    let mut s = App::default();
    s.markup.sent_note = Some(Notice::success(sent_text(2, false)));
    let mut rt = Runtime::new(s, crate::view::view, (900.0, 600.0), Env::new(true, 1.0));
    rt.poll = Some(crate::poll);
    rt.frame(1.0 / 60.0);
    assert!(rt.find("markup-sent").is_some(), "the note shows");
    for _ in 0..30 {
        rt.frame(0.25);
    }
    assert!(rt.state.markup.sent_note.is_none() && rt.find("markup-sent").is_none(), "and goes");
}

#[test]
fn window_pixels_become_straight_rgba() {
    // BGRA, premultiplied, little-endian (what the window server hands back): one opaque red
    // pixel, one half-transparent green one, then row padding.
    let little_first = 0x2000 | 2;
    let data = [0, 0, 255, 255, 0, 128, 0, 128, 9, 9, 9, 9];
    let rgba = cg_to_rgba(&data, 2, 1, 12, 32, little_first).expect("a known layout");
    assert_eq!(rgba, vec![255, 0, 0, 255, 0, 255, 0, 128]);
    // RGBX, big-endian: alpha is ignored.
    assert_eq!(cg_to_rgba(&[1, 2, 3, 0], 1, 1, 4, 32, 5).unwrap(), vec![1, 2, 3, 255]);
    // Anything else, or too few bytes, is refused rather than guessed.
    assert!(cg_to_rgba(&[0; 8], 1, 1, 8, 64, 0).is_none());
    assert!(cg_to_rgba(&[0; 4], 2, 1, 8, 32, little_first).is_none());
}

#[test]
fn toolbar_pen_toggles_the_mode() {
    for scene in [crate::sample::agent as fn(&mut App), crate::sample::dispatch, crate::sample::settings] {
        let mut rt = app(scene);
        assert!(rt.find("toolbar-annotate").is_some(), "every view has the pen");
        press_key(&mut rt, "toolbar-annotate");
        assert!(rt.state.markup.on && rt.state.markup.picking, "it starts picking");
    }
}

fn agent_of(id: &str, alias: Option<&str>, dir: Option<&str>, state: &str) -> crate::protocol::Agent {
    crate::protocol::Agent {
        id: id.into(),
        name: id.into(),
        alias: alias.map(Into::into),
        project_dir: dir.map(Into::into),
        state: state.into(),
        ..Default::default()
    }
}

#[test]
fn the_helm_agent_is_found_by_handle_or_checkout() {
    let checkout = |d: &str| d == "~/Code/helm";
    let list = [agent_of("ops", None, Some("~/Code/helm"), "active"), agent_of("tools", Some("Helm"), None, "active")];
    assert_eq!(agent::find(&list, checkout).map(|c| c.id.as_str()), Some("tools"), "id or alias first");
    assert_eq!(agent::find(&list[..1], checkout).map(|c| c.id.as_str()), Some("ops"), "else a agent in a Helm checkout");
    let archived = [agent_of("helm", None, None, "archived"), agent_of("docs", None, Some("~/Code/docs"), "active")];
    assert!(agent::find(&archived, checkout).is_none(), "archived ones and other projects do not count");
    let named = [agent_of("helm-2", None, None, "active")];
    let named = [crate::protocol::Agent { name: "helm".into(), ..named[0].clone() }];
    assert_eq!(agent::find(&named, checkout).map(|c| c.id.as_str()), Some("helm-2"), "else one named Helm");
    // helmd refuses a name another agent (archived too) has as its name, alias or id.
    assert_eq!(agent::free_name(&[]), "Helm");
    assert_eq!(agent::free_name(&archived), "Helm 2");
    let both = [agent_of("helm", None, None, "archived"), agent_of("x", Some("helm-2"), None, "active")];
    assert_eq!(agent::free_name(&both), "Helm 3");

    for url in ["https://github.com/just-be-dev/helm.git", "git@github.com:just-be-dev/helm.git", "https://github.com/Just-Be-Dev/helm/"] {
        assert!(agent::is_helm_remote(&format!("[remote \"origin\"]\n\turl = {url}\n")), "{url}");
    }
    assert!(!agent::is_helm_remote("[remote \"origin\"]\n\turl = https://github.com/just-be-dev/helmet\n"));

    let params = agent::create_params("Helm", Some("/Users/me/Code/helm"));
    assert_eq!(params["name"], "Helm");
    assert_eq!(params["projectDir"], "/Users/me/Code/helm");
    let purpose = params["purpose"].as_str().unwrap();
    for part in ["https://github.com/just-be-dev/helm", "clone it", "~/Code/helm", "pull request upstream", "never push"] {
        assert!(purpose.contains(part), "{part}: {purpose}");
    }
    assert!(agent::create_params("Helm", None).get("projectDir").is_none(), "no checkout: the agent clones it");
}

/// Two annotations with their screenshot, ready to send.
fn ready(rt: &mut Runtime<App>) {
    rt.update(|s, _| {
        let target = Target { kind: "button".into(), rect: [10.0, 10.0, 40.0, 20.0], ..Default::default() };
        let mark = |note: &str| Mark { note: note.into(), target: target.clone(), view: "Orchestrator".into(), shot: 0, ..Default::default() };
        s.markup = Markup { on: true, marks: vec![mark("a"), mark("b")], ..Default::default() };
        s.markup.shots = vec![Shot { view: "Orchestrator".into(), image: Some(Ok(vec![1, 2, 3])), open: false }];
        s.markup_deliver();
    });
}

/// Answer the oldest call made without helmd; its method and params.
fn reply(rt: &mut Runtime<App>, result: serde_json::Value) -> (String, serde_json::Value) {
    let (method, params, done) = rt.state.calls.borrow_mut().remove(0);
    rt.update(move |s, tx| done(s, tx, Ok(result)));
    (method, params)
}

#[test]
fn a_user_without_a_helm_agent_gets_one() {
    let mut rt = app(crate::sample::dispatch);
    rt.state.calls.borrow_mut().clear();
    ready(&mut rt);
    let others = json!({ "agents": [{ "agent": { "id": "docs", "name": "Docs", "state": "active" }, "digest": {} }] });
    assert_eq!(reply(&mut rt, others).0, "agent.list");
    let (method, params) = reply(&mut rt, json!({ "agent": { "id": "helm", "name": "Helm" } }));
    assert_eq!((method.as_str(), params["name"].as_str()), ("agent.create", Some("Helm")));
    assert_eq!(params["purpose"].as_str(), Some(agent::purpose().as_str()));
    // Creating refreshes the roster, then sends.
    let calls: Vec<String> = rt.state.calls.borrow().iter().map(|c| c.0.clone()).collect();
    let at = calls.iter().position(|m| m == "dispatch.send").expect("sent after creating");
    rt.state.calls.borrow_mut().drain(..at);
    let (_, params) = reply(&mut rt, json!({}));
    assert!(params["text"].as_str().unwrap().starts_with("/to helm "), "{params}");
    assert_eq!(params["images"].as_array().map(Vec::len), Some(1));
    assert!(!rt.state.markup.on);
    assert_eq!(rt.state.markup.sent_note.as_ref().map(|n| n.text.as_str()), Some("Created a Helm agent and sent 2 annotations"));
}

#[test]
fn an_existing_helm_agent_only_gets_the_message() {
    let mut rt = app(crate::sample::dispatch);
    rt.state.calls.borrow_mut().clear();
    ready(&mut rt);
    let list = json!({ "agents": [{ "agent": { "id": "tools", "name": "Tools", "alias": "helm", "state": "active" }, "digest": {} }] });
    reply(&mut rt, list);
    let (method, params) = reply(&mut rt, json!({}));
    assert_eq!(method, "dispatch.send", "no agent.create");
    assert!(params["text"].as_str().unwrap().starts_with("/to tools "), "{params}");
    assert_eq!(rt.state.markup.sent_note.as_ref().map(|n| n.text.as_str()), Some("Sent 2 annotations to Helm"));
}

#[test]
fn pick_takes_the_topmost_layer_over_deeper_content_under_it() {
    let rt = app(crate::sample::dialog);
    let (c, t) = ids();
    let elements = rt.elements();
    let (x, y) = rt.find("dialog-yes").expect("the dialog's option");
    // The content under the dialog is nested deeper than the option; the dialog still wins.
    let deeper = elements.iter().filter(|e| e.path.starts_with("kit-root/shell/") && contains(e.visible, x, y)).map(depth).max().unwrap_or(0);
    assert!(deeper > depth(&elements[under(&elements, x, y).unwrap()]), "the content under it is deeper");
    let p = pick(&elements, x, y, &c, &t).expect("the option");
    assert_eq!(p.key.as_deref(), Some("dialog-yes"), "{p:?}");
    assert_eq!(p.chain[..2], ["modal".to_string(), "dialog".to_string()], "{p:?}");
    assert_eq!(p.area, "dialog");
    // Beside the dialog, the scrim (still the modal) is under the pointer, not the shell.
    let p = pick(&elements, 5.0, 5.0, &c, &t).expect("the scrim");
    assert_eq!(p.chain.first().map(String::as_str), Some("modal"), "{p:?}");
    // Without a modal, the window's content is not called one.
    let rt = app(crate::sample::agent);
    let elements = rt.elements();
    let (x, y) = rt.find("composer-send").unwrap();
    assert!(!pick(&elements, x, y, &c, &t).unwrap().chain.contains(&"modal".to_string()));
}

#[test]
fn annotating_a_dialog_keeps_it_open() {
    let mut rt = app(crate::sample::dialog);
    rt.key(toggle());
    settle(&mut rt);
    assert!(rt.state.markup.picking, "the chord works with the dialog open");
    let (x, y) = rt.find("dialog-yes").unwrap();
    hover(&mut rt, x, y);
    assert_eq!(rt.state.markup.hover.as_ref().and_then(|h| h.key.as_deref()), Some("dialog-yes"));
    // Our outline is drawn after (over) the dialog.
    let elements = rt.elements();
    let pos = |k: &str| elements.iter().position(|e| e.path.ends_with(k) && !e.exiting);
    assert!(pos("markup-hover").unwrap() > pos("dialog-d1-dialog").unwrap(), "outline above the modal");
    click(&mut rt, x, y);
    assert!(rt.state.markup.editing.is_some(), "the pick opens the note box");
    assert_eq!(rt.state.dispatch.dialogs.len(), 1, "the click did not answer the dialog");
    for _ in 0..2 {
        rt.key(plain(Key::Escape));
        settle(&mut rt);
    }
    assert!(!rt.state.markup.picking && rt.state.markup.editing.is_none(), "Esc twice: note box, then picking");
    assert_eq!(rt.state.dispatch.dialogs.len(), 1, "Esc stepped back out of picking, not out of the dialog");
    assert!(rt.find("dialog-d1-dialog").is_some());
}

#[test]
fn annotating_the_lightbox_picks_its_image() {
    let mut rt = app(crate::sample::artifact_image);
    let (x, y) = rt.find("artifact-picture").unwrap();
    click(&mut rt, x, y);
    assert!(rt.state.viewing.is_some());
    rt.key(toggle());
    settle(&mut rt);
    let (x, y) = rt.find("lightbox-image").unwrap();
    hover(&mut rt, x + 3.0, y + 3.0);
    hover(&mut rt, x, y);
    let h = rt.state.markup.hover.clone().expect("hover over the lightbox");
    assert_eq!(h.chain[..2], ["modal".to_string(), "image viewer".to_string()], "{h:?}");
    click(&mut rt, x, y);
    assert!(rt.state.markup.editing.is_some());
    for _ in 0..2 {
        rt.key(plain(Key::Escape));
        settle(&mut rt);
    }
    assert!(!rt.state.markup.picking);
    assert!(rt.state.viewing.is_some(), "the lightbox stays open");
}

// ------------------------------------------------------------------ questions (`ask.rs`)

fn answer_call(rt: &mut Runtime<App>, method: &str, reply: Result<Value, crate::client::RpcError>) -> Value {
    let calls: Vec<_> = rt.state.calls.borrow_mut().drain(..).collect();
    let (_, params, done) = calls.into_iter().rfind(|(m, ..)| m == method).expect(method);
    rt.update(move |s, tx| done(s, tx, reply));
    settle(rt);
    params
}

fn reply_item(id: &str, in_reply_to: &str, text: &str) -> crate::protocol::DispatchItem {
    serde_json::from_value(json!({ "entryId": id, "timestamp": "2026-11-24T17:40:00Z", "role": "helm", "customType": "helm-reply", "text": "",
        "details": { "agentId": "board", "agentName": "Board", "threadId": "board", "text": text, "inReplyTo": in_reply_to } }))
    .unwrap()
}

#[test]
fn a_question_is_framed_to_be_answered_not_built() {
    let ask = |note: &str| Mark { note: note.into(), ask: true, target: target("button"), view: "Orchestrator (feed)".into(), ..Default::default() };
    let change = Mark { note: "Too faint".into(), target: target("button"), view: "Orchestrator (feed)".into(), ..Default::default() };
    let one = message(&[ask("Why is this grey?")], [800.0, 600.0], &[Ok(())]);
    assert!(one.starts_with("UI question from the Helm app: the user asks about one place"), "{one}");
    assert!(one.contains("Answer the question in your reply") && one.contains("Don't change code"), "{one}");
    assert!(one.contains("\n1. Question: Why is this grey?\n"), "{one}");
    let mixed = message(&[change, ask("Why is this grey?")], [800.0, 600.0], &[Ok(())]);
    assert!(mixed.starts_with("UI annotations from the Helm app (2)"), "{mixed}");
    assert!(mixed.contains("1 to fix or change, and 1 question (marked Question)"), "{mixed}");
    assert!(mixed.contains("\n1. Too faint\n") && mixed.contains("\n2. Question: Why is this grey?\n"), "{mixed}");
    assert_eq!(ask_sent_text(1, 1, false), "Asked Helm your question; the answer shows at the pin");
    assert_eq!(ask_sent_text(1, 3, false), "Asked Helm your question and 2 annotations; the answer shows at the pin");
    assert_eq!(ask_sent_text(2, 2, true), "Asked a new Helm agent your 2 questions; the answer shows at the pin");
}

#[test]
fn ask_mode_sends_the_note_at_once() {
    let mut rt = app(crate::sample::agent);
    rt.key(toggle());
    settle(&mut rt);
    let (x, y) = rt.find("composer-send").expect("send button");
    click(&mut rt, x, y);
    assert!(rt.find("markup-kind").is_some(), "the note box has Change / Ask");
    rt.state.markup.ask = true;
    type_text(&mut rt, "why grey?");
    rt.key(plain(Key::Enter));
    settle(&mut rt);
    let m = &rt.state.markup;
    assert_eq!(m.marks.len(), 1);
    assert!(m.marks[0].ask && m.marks[0].screen.as_ref() == Some(&rt.state.view), "{:?}", m.marks[0]);
    assert_eq!(m.error.as_deref(), Some("Not connected to helmd"), "↩ in Ask mode sends, not only adds");
    assert!(!m.ask, "the next note starts as a change");
}

#[test]
fn a_question_goes_with_its_id_and_its_answer_shows_at_the_pin() {
    let mut rt = app(crate::sample::agent);
    let view = rt.state.view.clone();
    let mark = |note: &str, ask: bool| Mark { note: note.into(), ask, screen: Some(view.clone()), target: target("button"), ..Default::default() };
    let asks = vec![ask::Ask {
        n: 2,
        target: target("button"),
        screen: Some(view.clone()),
        turns: vec![("m-ask-x".into(), "why grey?".into())],
        open: true,
        ..Default::default()
    }];
    let text = message(&[mark("Too faint", false), mark("why grey?", true)], [1180.0, 760.0], &[]);
    rt.update(move |s, _| s.markup_post("board", text, Vec::new(), 2, false, asks));
    let params = answer_call(&mut rt, "dispatch.send", Ok(json!({})));
    assert_eq!(params["messageId"], "m-ask-x", "{params}");
    assert!(params["text"].as_str().unwrap().starts_with("/to board UI annotations"), "{params}");
    let a = &rt.state.markup.asks[0];
    assert_eq!(a.agent, "board");
    assert!(ask::waiting(&rt.state.items, a));
    assert!(rt.find("markup-ask-0-pin").is_some() && rt.find("markup-ask-0-waiting").is_some(), "pin and waiting card");

    // A reply to another message is not the answer; the one with its id is.
    let it = reply_item("e1", "m-other", "unrelated");
    rt.update(move |s, _| s.items.push(it));
    let it = reply_item("e2", "m-ask-x", "Because it is **disabled**.");
    rt.update(move |s, _| s.items.push(it));
    settle(&mut rt);
    assert_eq!(ask::replies(&rt.state.items, "m-ask-x").len(), 1);
    assert!(!ask::waiting(&rt.state.items, &rt.state.markup.asks[0]));
    assert!(rt.find("markup-ask-0-waiting").is_none(), "answered");
    assert!(rt.find("markup-ask-0-answer-0-0").is_some(), "the answer in the card");

    // Follow up: a Reply to the question's card, under a new id that the next answer carries.
    rt.update(|s, _| s.ask_follow_start(0));
    rt.state.markup.asks[0].follow.as_mut().unwrap().text = "and when enabled?".into();
    rt.update(|s, _| s.ask_follow_send(0));
    let params = answer_call(&mut rt, "dispatch.send", Ok(json!({})));
    assert_eq!(params["replyTo"], json!({ "agentId": "board", "messageId": "m-ask-x" }), "{params}");
    let follow = params["messageId"].as_str().unwrap().to_string();
    assert_ne!(follow, "m-ask-x");
    let a = &rt.state.markup.asks[0];
    assert_eq!(a.turns.len(), 2);
    assert!(a.follow.is_none() && a.has(&follow) && ask::waiting(&rt.state.items, a));
    let it = reply_item("e3", &follow, "Then it is blue.");
    rt.update(move |s, _| s.items.push(it));
    settle(&mut rt);
    assert!(rt.find("markup-ask-0-answer-1-0").is_some());

    // Dismiss hides pin and card; "Show at pin" in Orchestrator brings them back on their view.
    rt.update(|s, _| s.ask_dismiss(0));
    settle(&mut rt);
    assert!(rt.find("markup-ask-0-pin").is_none());
    rt.update(|s, _| s.select(View::Dispatch));
    settle(&mut rt);
    rt.update(|s, _| s.ask_show("m-ask-x"));
    settle(&mut rt);
    assert_eq!(rt.state.view, view);
    assert!(rt.find("markup-ask-0-pin").is_some() && rt.find("markup-ask-0").is_some());
}

#[test]
fn a_failed_follow_up_keeps_the_text() {
    let mut rt = app(crate::sample::markup_ask_answer);
    rt.update(|s, _| s.ask_follow_start(0));
    rt.state.markup.asks[0].follow.as_mut().unwrap().text = "more?".into();
    rt.update(|s, _| s.ask_follow_send(0));
    answer_call(&mut rt, "dispatch.send", Err(crate::client::RpcError { code: -1, message: "boom".into() }));
    let a = &rt.state.markup.asks[0];
    assert_eq!(a.error.as_deref(), Some("Not sent: boom"));
    assert_eq!(a.turns.len(), 1);
    assert_eq!(a.follow.as_ref().map(|f| f.text.as_str()), Some("more?"));
}

#[test]
fn popovers_stay_inside_the_window_at_every_edge_and_corner() {
    let win = [1920.0, 1050.0];
    let sizes = [[NOTE_W, NOTE_H], [340.0, 300.0]];
    let (xs, ys) = ([0.0, 117.0, 960.0, 1800.0], [0.0, 400.0, 749.0, 1000.0]);
    let rects = [[0.0, 0.0, 120.0, 50.0], [1800.0, 0.0, 120.0, 50.0], [0.0, 1000.0, 120.0, 50.0], [1800.0, 1000.0, 120.0, 50.0]];
    let mut all: Vec<[f32; 4]> = rects.to_vec();
    all.push([117.0, 749.0, 504.0, 301.0]); // the report: touches the bottom edge
    all.push([0.0, 0.0, 1920.0, 1050.0]); // everything
    all.push([600.0, 0.0, 300.0, 1050.0]); // tall
    all.push([0.0, 300.0, 1920.0, 100.0]); // wide
    for &x in &xs {
        for &y in &ys {
            all.push([x, y, 60.0, 40.0]);
        }
    }
    for r in all {
        for size in sizes {
            let [x, y] = place_popover(r, size, win);
            assert!(x >= 8.0 && y >= 8.0 && x + size[0] <= win[0] - 8.0 && y + size[1] <= win[1] - 8.0, "{r:?} {size:?} -> {x},{y}");
        }
    }
    // Below when it fits, above when not.
    assert_eq!(place_popover([100.0, 100.0, 50.0, 20.0], [300.0, 200.0], win)[1], 128.0);
    assert!(place_popover([117.0, 749.0, 504.0, 301.0], [300.0, 200.0], win)[1] < 749.0 + 301.0);
}

#[test]
fn a_restored_draft_reopens_the_note_box_without_a_new_screenshot() {
    let rt = app(crate::sample::markup_restored);
    let m = &rt.state.markup;
    assert!(m.on && m.capture.is_none(), "{:?}", m.capture);
    assert_eq!(m.marks.len(), 3);
    assert_eq!(m.note.text, "Half a note, typed when the app rest");
    assert!(m.editing.is_some());
}
