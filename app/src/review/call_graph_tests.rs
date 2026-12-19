//! A click on a call graph node goes to its function in the diff.
use super::*;
use rune::{Env, Runtime};

fn settle(rt: &mut Runtime<App>) {
    for i in 0..6 {
        rt.frame(if i == 0 { 1.0 / 60.0 } else { 0.1 });
    }
}

/// The overview with the call graph in view.
fn app() -> Runtime<App> {
    let mut s = App::default();
    crate::sample::review_call_graph(&mut s);
    let mut rt = Runtime::new(s, crate::view::view, (1600.0, 1000.0), Env::new(true, 1.0));
    settle(&mut rt);
    rt
}

const FRAMES: &str = "e2e/helpers/frames.ts#5e6f7a8b";
const SUBMIT: &str = "e2e/pages/checkout.ts#1a2b3c4d";

fn click(rt: &mut Runtime<App>, node: &str) {
    click_in(rt, "review-call-graph", node);
}

fn click_in(rt: &mut Runtime<App>, section: &str, node: &str) {
    let key = call_graph::node_path(section, node);
    let (x, y) = rt.find(&key).unwrap_or_else(|| panic!("no {key}"));
    rt.pointer_move(x, y);
    rt.frame(1.0 / 60.0);
    rt.pointer_down(x, y);
    rt.pointer_up(x, y);
    rt.frame(1.0 / 60.0);
}

fn review(rt: &Runtime<App>) -> &Review {
    rt.state.review.as_ref().unwrap()
}

#[test]
fn a_node_shows_where_a_click_goes() {
    let mut rt = app();
    let (x, y) = rt.find(&call_graph::node_path("review-call-graph", "n3")).unwrap();
    rt.pointer_move(x, y);
    settle(&mut rt);
    assert_eq!(review(&rt).graph_hover.as_deref(), Some("n3"));
    assert_eq!(rt.cursor(), rune::Cursor::Pointer, "a hand over a changed function");
    let help = rt.elements().into_iter().find_map(|e| e.help.filter(|h| h.starts_with("Go to"))).expect("a tooltip");
    assert_eq!(help, "Go to e2e/helpers/frames.ts:4");

    let (x, y) = rt.find(&call_graph::node_path("review-call-graph", "n2")).unwrap();
    rt.pointer_move(x, y);
    settle(&mut rt);
    assert_eq!(review(&rt).graph_hover.as_deref(), Some("n2"));
    assert_ne!(rt.cursor(), rune::Cursor::Pointer, "an unchanged function goes nowhere");
    assert!(rt.elements().into_iter().any(|e| e.help.as_deref() == Some("e2e/pages/checkout.ts:30")), "it says where it is");
}

#[test]
fn clicking_a_node_selects_its_group_and_lands_on_its_lines() {
    let mut rt = app();
    click(&mut rt, "n3");
    let r = review(&rt);
    assert_eq!(r.step, Step::Group("wait".into()), "the group holding waitForFrame's hunk");
    let f = r.flash.clone().expect("its lines are lit");
    assert_eq!((f.hunk.as_str(), f.lines.clone()), (FRAMES, 3..8), "the function's lines, not the import above it");
    settle(&mut rt);
    let line = rt.presented(&format!("review-line-{FRAMES}-3")).expect("the line is drawn").0;
    let view = rt.presented("review-scroll-g-wait").expect("the section's scroll view").0;
    assert!(line[1] >= view[1] - 1.0 && line[1] + line[3] <= view[1] + view[3] + 1.0, "scrolled into view: {line:?} in {view:?}");

    // Changed `submit`, in the high-risk group: its first changed line, a removed one.
    rt.update(|s, _| s.review_go(Step::Overview));
    settle(&mut rt);
    click(&mut rt, "n0");
    let r = review(&rt);
    assert_eq!(r.step, Step::Group("retry".into()));
    assert_eq!(r.flash.as_ref().map(|f| (f.hunk.as_str(), f.lines.start)), Some((SUBMIT, 1)));

    // The light goes out after a moment (the app's poll, on the frame clock).
    rt.update(|s, tx| assert!(!call_graph::poll(s, 10.0, tx), "lit at first"));
    assert!(review(&rt).flash.is_some());
    rt.update(|s, tx| assert!(call_graph::poll(s, 10.0 + call_graph::FLASH_SECS, tx)));
    assert!(review(&rt).flash.is_none());
}

#[test]
fn clicking_an_unchanged_node_goes_nowhere() {
    let mut rt = app();
    click(&mut rt, "n2");
    assert_eq!(review(&rt).step, Step::Overview);
    assert!(review(&rt).flash.is_none());
}

#[test]
fn a_click_waits_for_its_hunks_text() {
    let mut rt = app();
    rt.state.review.as_mut().unwrap().hunks.remove(FRAMES);
    click(&mut rt, "n3");
    let r = review(&rt);
    assert_eq!(r.step, Step::Group("wait".into()));
    assert!(r.flash.is_none() && r.jump.as_ref().is_some_and(|j| j.hunk == FRAMES), "pending until the text comes");
    let text = crate::sample::review_hunk(FRAMES);
    rt.update(move |s, tx| {
        s.review.as_mut().unwrap().hunks.insert(FRAMES.into(), text);
        s.review_graph_land(tx);
    });
    assert_eq!(review(&rt).flash.as_ref().map(|f| f.lines.clone()), Some(3..8));
}

#[test]
fn a_groups_own_call_graph_goes_too() {
    let mut rt = app();
    rt.update(|s, _| s.review_go(Step::Group("wait".into())));
    settle(&mut rt);
    click_in(&mut rt, "review-call-graph-group", "n1");
    let r = review(&rt);
    assert_eq!(r.step, Step::Group("wait".into()));
    // `open`: its removed and added line, under the unchanged `goto`.
    assert_eq!(r.flash.as_ref().map(|f| (f.hunk.as_str(), f.lines.clone())), Some(("e2e/pages/checkout.ts#9c0d1e2f", 2..4)));
}
