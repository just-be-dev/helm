//! A click on a `callstack` row or a prose `[[ref]]` link with a resolved ref goes to its function in the diff; line notes sit under their lines.
use super::*;
use rune::{Env, Runtime};

fn settle(rt: &mut Runtime<App>) {
    for i in 0..6 {
        rt.frame(if i == 0 { 1.0 / 60.0 } else { 0.1 });
    }
}

/// The overview with its callstack block in view.
fn app() -> Runtime<App> {
    let mut s = App::default();
    crate::sample::review_callstack(&mut s);
    let mut rt = Runtime::new(s, crate::view::view, (1600.0, 1000.0), Env::new(true, 1.0));
    settle(&mut rt);
    rt
}

const FRAMES: &str = "e2e/helpers/frames.ts#5e6f7a8b";
const SUBMIT: &str = "e2e/pages/checkout.ts#1a2b3c4d";
/// The overview's block is its second piece, after the opening paragraph.
const ROW: &str = "review-overview-callstack-1-row-";

fn click(rt: &mut Runtime<App>, row: usize) {
    let key = format!("{ROW}{row}");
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
fn a_row_with_a_ref_shows_where_a_click_goes() {
    let mut rt = app();
    let (x, y) = rt.find(&format!("{ROW}4")).unwrap();
    rt.pointer_move(x, y);
    settle(&mut rt);
    assert_eq!(rt.cursor(), rune::Cursor::Pointer, "a hand over a row with a ref");
    let helps: Vec<String> = rt.elements().into_iter().filter_map(|e| e.help.filter(|h| h.starts_with("Go to"))).collect();
    assert_eq!(
        helps,
        ["Go to e2e/pages/checkout.ts:12", "Go to e2e/helpers/frames.ts:4", "Go to e2e/pages/checkout.ts:41"],
        "each row with a ref says where it goes"
    );

    let (x, y) = rt.find(&format!("{ROW}2")).unwrap();
    rt.pointer_move(x, y);
    settle(&mut rt);
    assert_ne!(rt.cursor(), rune::Cursor::Pointer, "a row without a ref goes nowhere");
}

#[test]
fn clicking_a_row_selects_its_group_and_lands_on_its_lines() {
    let mut rt = app();
    click(&mut rt, 4);
    let r = review(&rt);
    assert_eq!(r.step, Step::Group("wait".into()), "the group holding waitForFrame's hunk");
    let f = r.flash.clone().expect("its lines are lit");
    assert_eq!((f.hunk.as_str(), f.lines.clone()), (FRAMES, 3..8), "the function's lines, not the import above it");
    settle(&mut rt);
    let line = rt.presented(&format!("review-line-{FRAMES}-3")).expect("the line is drawn").0;
    let view = rt.presented("review-scroll-g-wait").expect("the section's scroll view").0;
    assert!(line[1] >= view[1] - 1.0 && line[1] + line[3] <= view[1] + view[3] + 1.0, "scrolled into view: {line:?} in {view:?}");

    // `submit`, in the high-risk group: its first changed line, a removed one.
    rt.update(|s, _| s.review_go(Step::Overview));
    settle(&mut rt);
    click(&mut rt, 5);
    let r = review(&rt);
    assert_eq!(r.step, Step::Group("retry".into()));
    assert_eq!(r.flash.as_ref().map(|f| (f.hunk.as_str(), f.lines.start)), Some((SUBMIT, 1)));

    // The light goes out after a moment (the app's poll, on the frame clock).
    rt.update(|s, tx| assert!(!jump::poll(s, 10.0, tx), "lit at first"));
    assert!(review(&rt).flash.is_some());
    rt.update(|s, tx| assert!(jump::poll(s, 10.0 + jump::FLASH_SECS, tx)));
    assert!(review(&rt).flash.is_none());
}

#[test]
fn clicking_a_row_without_a_ref_goes_nowhere() {
    let mut rt = app();
    click(&mut rt, 0);
    assert_eq!(review(&rt).step, Step::Overview);
    assert!(review(&rt).flash.is_none());
}

#[test]
fn a_click_waits_for_its_hunks_text() {
    let mut rt = app();
    rt.state.review.as_mut().unwrap().hunks.remove(FRAMES);
    click(&mut rt, 4);
    let r = review(&rt);
    assert_eq!(r.step, Step::Group("wait".into()));
    assert!(r.flash.is_none() && r.jump.as_ref().is_some_and(|j| j.to.hunk == FRAMES), "pending until the text comes");
    let text = crate::sample::review_hunk(FRAMES);
    rt.update(move |s, tx| {
        s.review.as_mut().unwrap().hunks.insert(FRAMES.into(), text);
        s.review_jump_land(tx);
    });
    assert_eq!(review(&rt).flash.as_ref().map(|f| f.lines.clone()), Some(3..8));
}

/// The `review-refs` scene: refs in the retry group's why, a line note under line 48.
fn refs_app() -> Runtime<App> {
    let mut s = App::default();
    crate::sample::review_refs(&mut s);
    let mut rt = Runtime::new(s, crate::view::view, (1600.0, 1000.0), Env::new(true, 1.0));
    settle(&mut rt);
    rt
}

#[test]
fn a_ref_in_prose_is_a_link_to_its_function() {
    let mut rt = refs_app();
    assert!(rt.find("helm-ref:e2e/report.ts#logFlake").is_none(), "a ref helmd could not resolve is no link");
    let (x, y) = rt.find("helm-ref:e2e/helpers/frames.ts#waitForFrame").expect("the why's link");
    rt.pointer_move(x, y);
    rt.frame(1.0 / 60.0);
    assert_eq!(rt.cursor(), rune::Cursor::Pointer, "a hand over the link");
    rt.pointer_down(x, y);
    rt.pointer_up(x, y);
    rt.frame(1.0 / 60.0);
    let r = review(&rt);
    assert_eq!(r.step, Step::Group("wait".into()), "the group holding waitForFrame's hunk");
    assert_eq!(r.flash.as_ref().map(|f| (f.hunk.as_str(), f.lines.clone())), Some((FRAMES, 3..8)));
}

#[test]
fn a_line_note_sits_under_its_line() {
    let rt = refs_app();
    // New-side line 48 is the hunk's tenth line (after the context line, two removed, six added).
    let line = rt.presented(&format!("review-line-{SUBMIT}-9")).expect("line 48").0;
    let next = rt.presented(&format!("review-line-{SUBMIT}-10")).expect("line 49").0;
    let note = rt.presented(&format!("review-line-note-{SUBMIT}-0")).expect("the note is drawn").0;
    assert!(line[1] + line[3] <= note[1] + 0.5 && note[1] + note[3] <= next[1] + 0.5, "between 48 and 49: {line:?} {note:?} {next:?}");
    assert!(rt.find("helm-ref:e2e/helpers/frames.ts#waitForFrame").is_some(), "the note's markdown links its ref too");
}
