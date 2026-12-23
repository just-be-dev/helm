use super::*;
use rune::{Env, Key, KeyEvent, Runtime};

type Setup = fn(&mut App);

/// Every detail pane, with a key inside it and its close button.
const PANES: [(&str, Setup, &str, &str); 4] = [
    ("thread", crate::sample::thread, "inspector", "thread-close"),
    ("agent", crate::sample::thread_agent, "inspector", "thread-close"),
    ("artifact", crate::sample::artifact, "artifact-scroll", "artifact-close"),
    ("review", crate::sample::review_docked, "review-panel", "review-close"),
];

fn app(setup: Setup, w: f32) -> Runtime<App> {
    let mut s = App::default();
    setup(&mut s);
    // The scenes pick their own widths; these are the app's defaults.
    s.sidebar.set_width(272.0);
    s.inspector.set_width(420.0);
    let mut rt = Runtime::new(s, crate::view::view, (w, 760.0), Env::new(true, 1.0));
    rt.on_key = Some(crate::on_key);
    rt.poll = Some(crate::poll);
    settle(&mut rt);
    rt
}

fn settle(rt: &mut Runtime<App>) {
    for i in 0..6 {
        rt.frame(if i == 0 { 1.0 / 60.0 } else { 0.5 });
    }
}

fn resize(rt: &mut Runtime<App>, w: f32) {
    rt.set_viewport((w, 760.0), 1.0);
    settle(rt);
}

fn rect(rt: &Runtime<App>, key: &str) -> [f32; 4] {
    rt.elements().into_iter().find(|e| e.key.as_deref() == Some(key)).unwrap_or_else(|| panic!("no {key}")).rect
}

fn press(rt: &mut Runtime<App>, key: &str) {
    let (x, y) = rt.find(key).unwrap_or_else(|| panic!("no {key}"));
    rt.pointer_move(x, y);
    rt.pointer_down(x, y);
    rt.pointer_up(x, y);
    settle(rt);
}

fn esc(rt: &mut Runtime<App>) {
    rt.key(KeyEvent { key: Key::Escape, mods: Default::default() });
    settle(rt);
}

/// The detail pane is all there is beside the sidebar.
fn assert_swapped(rt: &Runtime<App>, key: &str, what: &str) {
    let win = rt.state.win_w;
    let [x, _, w, _] = rect(rt, key);
    let left = if fit(&rt.state, win).sidebar { 272.0 } else { FRAME };
    assert!((x - left - BORDER).abs() < 1.0 && (x + w - win).abs() < 1.0, "{what} at {win} fills the main pane's place: {x} {w}");
    assert!(rect(rt, "main-pane")[2] < 3.0, "{what} at {win}: no squeezed main pane");
}

fn assert_beside(rt: &Runtime<App>, key: &str, what: &str) {
    let win = rt.state.win_w;
    let main = rect(rt, "main-pane")[2];
    assert!(main >= MAIN_MIN - 0.5, "{what} at {win}: the main pane stays readable: {main}");
    let w = rect(rt, key)[2];
    assert!((PANE_MIN - 0.5..=720.0).contains(&w), "{what} at {win}: beside it: {w}");
}

#[test]
fn every_detail_pane_swaps_in_when_narrow_and_sits_beside_when_wide() {
    for (what, setup, key, close) in PANES {
        for w in [720.0, 760.0, 900.0, 1000.0, 1111.0] {
            let mut rt = app(setup, w);
            assert_swapped(&rt, key, what);
            let r = rect(&rt, close);
            assert!(r[0] + r[2] <= w && r[1] >= 0.0, "{what} at {w}: its close button is in view: {r:?}");
            press(&mut rt, close);
            // An artifact or review opened from a thread goes back to it first.
            while rt.state.inspector.is_open() {
                esc(&mut rt);
            }
            assert!(rect(&rt, "main-pane")[2] > w - 272.0 - 2.0 * FRAME, "{what} at {w}: closed, the main pane is back");
        }
        for w in [1112.0, 1180.0, 1400.0, 1800.0] {
            assert_beside(&app(setup, w), key, what);
        }
        let wide = app(setup, 1180.0);
        assert_eq!(rect(&wide, "main-pane")[2], 1180.0 - 272.0 - 420.0, "{what}: the default window is as it was");
    }
}

#[test]
fn esc_goes_back_to_the_main_pane() {
    for (what, setup, key, _) in PANES {
        let mut rt = app(setup, 900.0);
        assert_swapped(&rt, key, what);
        for _ in 0..3 {
            if rt.state.inspector.is_open() {
                esc(&mut rt);
            }
        }
        assert!(!rt.state.inspector.is_open() && rt.state.sidebar.is_open(), "{what}: Esc closes the pane, not the sidebar");
        assert!(rect(&rt, "main-pane")[2] > 600.0, "{what}");
    }
}

/// With the sidebar closed there is room for both in a narrower window.
#[test]
fn the_sidebar_counts() {
    let mut rt = app(crate::sample::thread, 1000.0);
    assert_swapped(&rt, "inspector", "thread");
    rt.update(|s, _| s.sidebar.set_open(false));
    settle(&mut rt);
    assert_beside(&rt, "inspector", "thread");
    resize(&mut rt, 800.0);
    let [x, y, w, _] = rect(&rt, "inspector");
    assert!(x < 12.0 && x + w > 798.0, "{x} {w}");
    assert!(y >= FRAME + 40.0, "the header clears the traffic lights and the sidebar toggle: {y}");
}

/// Dragging the pane's edge stops where the main pane would get too narrow; a pane left wide
/// gives the room back when the window shrinks, and takes it again when it grows.
#[test]
fn a_dragged_width_cannot_squeeze_the_main_pane() {
    let mut rt = app(crate::sample::thread, 1400.0);
    let drag = |rt: &mut Runtime<App>, dx: f32| {
        let (x, y) = rt.find("inspector-grip").expect("the grip");
        rt.pointer_move(x, y);
        rt.pointer_down(x, y);
        for i in 1..=10 {
            rt.pointer_move(x + dx * i as f32 / 10.0, y);
            rt.frame(1.0 / 60.0);
        }
        rt.pointer_up(x + dx, y);
        settle(rt);
    };
    drag(&mut rt, -290.0);
    assert_beside(&rt, "inspector", "dragged");
    assert_eq!(rect(&rt, "main-pane")[2], MAIN_MIN);
    resize(&mut rt, 1200.0);
    assert_eq!(rect(&rt, "inspector")[2], 1200.0 - 272.0 - MAIN_MIN);
    drag(&mut rt, 40.0);
    assert_eq!(rect(&rt, "inspector")[2], 1200.0 - 272.0 - MAIN_MIN - 40.0, "a drag starts at the width on screen");
    // In the main pane's place there is no edge to drag.
    resize(&mut rt, 1000.0);
    let before = rt.state.inspector.width();
    drag(&mut rt, 60.0);
    assert_eq!(rt.state.inspector.width(), before);
    resize(&mut rt, 1400.0);
    assert_eq!(rect(&rt, "inspector")[2], before, "the chosen width comes back");
}

/// Narrower and wider again: the same pane and the draft.
#[test]
fn a_resize_keeps_the_pane_and_the_draft() {
    for (what, setup, key, _) in PANES {
        let mut rt = app(setup, 1400.0);
        rt.update(|s, _| s.draft.text = "half a message".into());
        settle(&mut rt);
        let open = |s: &App| (s.thread.as_ref().map(|t| t.id.clone()), s.artifacts.panel.is_some(), s.review.is_some());
        let was = open(&rt.state);
        for w in [1000.0, 730.0, 1400.0] {
            resize(&mut rt, w);
            assert!(rt.find(key).is_some(), "{what} at {w}: still open");
            assert_eq!(open(&rt.state), was, "{what} at {w}");
            assert_eq!(rt.state.draft.text, "half a message", "{what} at {w}");
        }
    }
}

/// The first few uniquely keyed elements below the top of the scroll view `scroll`.
fn below_top(rt: &Runtime<App>, scroll: &str) -> Vec<String> {
    let [x, y, w, _] = rect(rt, scroll);
    let mut all = rt.elements();
    all.retain(|e| e.rect[0] >= x && e.rect[0] <= x + w && e.rect[1] > y && e.key.is_some());
    let unique = |k: &String| all.iter().filter(|e| e.key.as_ref() == Some(k)).count() == 1;
    all.iter().filter_map(|e| e.key.clone()).filter(unique).take(3).collect()
}

/// Scrolled down, a resize through the switch and back leaves each scroll view at the
/// same place: the main pane's under a thread, and every detail pane's own.
#[test]
fn a_resize_keeps_the_scroll() {
    for (what, setup, scroll) in [
        ("feed", crate::sample::feed_long as Setup, "transcript"),
        ("thread", crate::sample::thread, crate::view::THREAD_SCROLL),
        ("artifact", crate::sample::artifact_long_decisions, "artifact-scroll"),
        ("review", crate::sample::review_docked, "review-scroll-g-retry"),
    ] {
        let mut rt = app(setup, 1400.0);
        if what == "feed" {
            rt.update(|s, _| s.open_thread("board-4"));
            settle(&mut rt);
        }
        let top = |rt: &Runtime<App>, keys: &[String]| keys.iter().map(|k| rect(rt, k)[1] - rect(rt, scroll)[1]).collect::<Vec<_>>();
        let first = below_top(&rt, scroll);
        let unscrolled = top(&rt, &first);
        rt.update(move |_, tx| tx.scroll_to_instant(scroll, 0.0, 100.0));
        settle(&mut rt);
        assert_ne!(top(&rt, &first), unscrolled, "{what}: it scrolled");
        let keys = below_top(&rt, scroll);
        let was = top(&rt, &keys);
        for w in [1000.0, 730.0] {
            resize(&mut rt, w);
            assert!(pane_in_place(&rt.state), "{what} at {w}");
            let y = top(&rt, &keys)[0];
            assert!((-200.0..400.0).contains(&y), "{what} at {w}: still about there: {y}");
        }
        resize(&mut rt, 1400.0);
        // Text cut by the top edge wraps anew at each width, so the anchor can be a few lines off.
        let now = top(&rt, &keys);
        assert!(now.iter().zip(&was).all(|(a, b)| (a - b).abs() < 80.0), "{what}: back where it was: {was:?} {now:?}");
    }
}

/// The current agent in the sidebar brings its pane back; beside it, the thread stays.
#[test]
fn selecting_the_current_view_brings_it_back() {
    for (w, stays) in [(900.0, false), (1400.0, true)] {
        let mut rt = app(crate::sample::thread, w);
        press(&mut rt, "nav-board");
        assert_eq!(rt.state.thread.is_some(), stays, "at {w}");
        assert!(rect(&rt, "main-pane")[2] >= MAIN_MIN);
    }
}
