//! The pinned file header: pinned mid-hunk, pushed out at the handoff, its Comment works.
use super::*;
use rune::{Env, Runtime};

fn settle(rt: &mut Runtime<App>) {
    for i in 0..6 {
        rt.frame(if i == 0 { 1.0 / 60.0 } else { 0.5 });
    }
}

/// The "wait" group (two hunks) in a short window, so it scrolls.
fn app() -> Runtime<App> {
    let mut s = App::default();
    crate::sample::review_group(&mut s);
    let r = s.review.as_mut().unwrap();
    r.step = Step::Group("wait".into());
    r.selection = None;
    let mut rt = Runtime::new(s, crate::view::view, (1100.0, 340.0), Env::new(true, 1.0));
    settle(&mut rt);
    rt
}

const SCROLL: &str = "review-scroll-g-wait";
const A: &str = "e2e/helpers/frames.ts#5e6f7a8b";
const B: &str = "e2e/pages/checkout.ts#9c0d1e2f";

fn rect(rt: &Runtime<App>, k: &str) -> [f32; 4] {
    rt.presented(k).unwrap_or_else(|| panic!("no {k}")).0
}

fn scroll(rt: &mut Runtime<App>, y: f32) {
    rt.update(move |_, tx| tx.scroll_to_instant(SCROLL, 0.0, y));
    settle(rt);
}

#[test]
fn pinned_head_math() {
    let cards = [("a", [0.0, -50.0, 100.0, 120.0], 40.0), ("b", [0.0, 70.0, 100.0, 200.0], 40.0)];
    assert_eq!(pinned_head(0.0, cards), Some(("a", 0.0)), "mid-file: at the top");
    let cards = [("a", [0.0, -100.0, 100.0, 120.0], 40.0), ("b", [0.0, 20.0, 100.0, 200.0], 40.0)];
    assert_eq!(pinned_head(0.0, cards), Some(("a", -20.0)), "the card's end pushes it up");
    let cards = [("a", [0.0, -120.0, 100.0, 120.0], 40.0), ("b", [0.0, -10.0, 100.0, 200.0], 40.0)];
    assert_eq!(pinned_head(0.0, cards), Some(("b", 0.0)), "the next takes over");
    assert_eq!(pinned_head(0.0, [("a", [0.0, 0.0, 100.0, 120.0], 40.0)]), None, "not before it scrolls");
}

#[test]
fn pins_mid_file_and_hands_off() {
    let mut rt = app();
    assert!(rt.presented("review-pin").is_none(), "nothing pinned at the top");
    let view = rect(&rt, SCROLL);
    let a = rect(&rt, &format!("review-hunk-{A}"));
    let rect0_b = rect(&rt, &format!("review-hunk-{B}"));
    // Mid-file: A's head is above the top, its body still shows.
    scroll(&mut rt, a[1] - view[1] + 60.0);
    let pin = rect(&rt, "review-pin");
    assert!((pin[1] - view[1]).abs() < 1.0, "pinned at the top: {pin:?} {view:?}");
    assert!(rt.find(&format!("review-pin-comment-{A}")).is_some(), "it is A's head");
    // The pinned Comment opens a hunk comment.
    let (x, y) = rt.find(&format!("review-pin-comment-{A}")).unwrap();
    rt.pointer_move(x, y);
    rt.frame(1.0 / 60.0);
    rt.pointer_down(x, y);
    rt.pointer_up(x, y);
    settle(&mut rt);
    let c = rt.state.review.as_ref().unwrap().composer.as_ref().map(|c| c.anchor.hunk_id.clone());
    assert_eq!(c, Some(Some(A.to_string())), "the pinned Comment works");
    rt.update(|s, _| s.review.as_mut().unwrap().composer = None);
    settle(&mut rt);
    // Handoff: A's end 10pt below the top pushes the pin up.
    let b = rect0_b;
    scroll(&mut rt, a[1] + a[3] - view[1] - 10.0);
    let pin = rect(&rt, "review-pin");
    assert!(pin[1] < view[1] - 1.0, "pushed up at the handoff: {pin:?} {view:?}");
    assert!(rt.find(&format!("review-pin-comment-{A}")).is_some(), "still A's");
    // Past A's end: B takes over.
    scroll(&mut rt, b[1] - view[1] + 20.0);
    assert!(rt.find(&format!("review-pin-comment-{B}")).is_some(), "B's head now");
    assert!(rt.find(&format!("review-pin-comment-{A}")).is_none());
}
