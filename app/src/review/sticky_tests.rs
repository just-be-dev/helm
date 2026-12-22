//! The sticky file header: held mid-hunk, pushed out at the handoff, its Comment works.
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

/// How far hunk `id`'s drawn head sits below the viewport's top.
fn head(rt: &Runtime<App>, id: &str) -> f32 {
    rect(rt, &format!("review-hunk-head-{id}"))[1] - rect(rt, SCROLL)[1]
}

#[test]
fn sticks_mid_file_and_hands_off() {
    let mut rt = app();
    assert!(head(&rt, A) > 1.0, "nothing stuck at the top");
    let view = rect(&rt, SCROLL);
    let a = rect(&rt, &hunk_key(A));
    let b = rect(&rt, &hunk_key(B));
    // Mid-file: A's card starts above the top, its body still shows.
    scroll(&mut rt, a[1] - view[1] + 60.0);
    assert!(rect(&rt, &hunk_key(A))[1] < view[1] - 50.0);
    assert!(head(&rt, A).abs() < 1.0, "held at the top: {}", head(&rt, A));
    // The stuck Comment opens a hunk comment.
    let (x, y) = rt.find(&format!("review-comment-hunk-{A}")).unwrap();
    assert!(y < view[1] + 40.0, "it is the stuck head's");
    rt.pointer_move(x, y);
    rt.frame(1.0 / 60.0);
    rt.pointer_down(x, y);
    rt.pointer_up(x, y);
    settle(&mut rt);
    let c = rt.state.review.as_ref().unwrap().composer.as_ref().map(|c| c.anchor.hunk_id.clone());
    assert_eq!(c, Some(Some(A.to_string())), "the stuck Comment works");
    rt.update(|s, _| s.review.as_mut().unwrap().composer = None);
    settle(&mut rt);
    // Handoff: A's end 10pt below the top pushes its head up.
    scroll(&mut rt, a[1] + a[3] - view[1] - 10.0);
    assert!(head(&rt, A) < -1.0, "pushed up at the handoff: {}", head(&rt, A));
    // Past A's end: B takes over.
    scroll(&mut rt, b[1] - view[1] + 20.0);
    assert!(head(&rt, B).abs() < 1.0, "B's head now: {}", head(&rt, B));
}
