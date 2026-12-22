//! Large reviews: a section with hundreds of hunks builds only the ones near the viewport.
use super::*;
use rune::{Env, Runtime};

thread_local! {
    /// The hunk cards built, in order (`hunk` pushes them).
    pub(super) static BUILT: RefCell<Vec<String>> = const { RefCell::new(Vec::new()) };
}

const N: usize = 500;
const SCROLL: &str = "review-scroll-g-all";

fn id(i: usize) -> String {
    format!("src/dir{}/file{i}.rs#{i:08x}", i % 7)
}

/// A group of [`N`] hunks, one per file, of 4 to 43 lines each; their texts loaded.
fn app() -> Runtime<App> {
    let mut s = App::default();
    crate::sample::review_group(&mut s);
    let r = s.review.as_mut().unwrap();
    let g = r.got.as_mut().unwrap();
    let hunk = |i: usize| json!({ "id": id(i), "path": format!("src/dir{}/file{i}.rs", i % 7), "oldStart": 1, "newStart": 1, "added": 4 + i % 40, "excerpt": ["+let x = 1;"] });
    g.guide.groups = serde_json::from_value(json!([{ "id": "all", "title": "All", "risk": "low", "attention": "skim", "summary": "", "why": "",
        "hunks": (0..N).map(|i| json!({ "id": id(i) })).collect::<Vec<_>>() }]))
    .unwrap();
    g.guide.mechanical.clear();
    g.skeleton.files =
        (0..N).map(|i| serde_json::from_value(json!({ "path": format!("src/dir{}/file{i}.rs", i % 7), "hunks": [hunk(i)] })).unwrap()).collect();
    g.state = Default::default();
    r.hunks = (0..N)
        .map(|i| {
            let lines: Vec<String> = (0..4 + i % 40).map(|j| format!("+let v{j} = {i}; // mark{i}x")).collect();
            let text = json!({ "id": id(i), "path": format!("src/dir{}/file{i}.rs", i % 7), "oldStart": 1, "newStart": 1, "lines": lines });
            (id(i), serde_json::from_value(text).unwrap())
        })
        .collect();
    r.loading.clear();
    r.selection = None;
    r.composer = None;
    r.step = Step::Group("all".into());
    BUILT.take();
    let mut rt = Runtime::new(s, crate::view::view, (1200.0, 800.0), Env::new(true, 1.0));
    settle(&mut rt);
    rt
}

fn settle(rt: &mut Runtime<App>) {
    for i in 0..6 {
        rt.frame(if i == 0 { 1.0 / 60.0 } else { 0.5 });
    }
}

/// The distinct cards built since the last call.
fn built() -> HashSet<String> {
    BUILT.take().into_iter().collect()
}

fn top(rt: &Runtime<App>, key: &str) -> Option<f32> {
    Some(rt.presented(key)?.0[1] - rt.presented(SCROLL)?.0[1])
}

fn shown(rt: &Runtime<App>, key: &str) -> bool {
    top(rt, key).is_some_and(|y| y >= -1.0 && y < rt.presented(SCROLL).unwrap().0[3])
}

#[test]
fn opening_and_scrolling_build_only_the_cards_near_the_viewport() {
    let mut rt = app();
    let n = built().len();
    assert!((3..30).contains(&n), "opening built {n} of {N} cards");
    let painted = rt.state.review.as_ref().unwrap().painted.borrow().len();
    assert!(painted <= n, "only built cards are highlighted: {painted}");
    let mounted = rt.elements().len();
    assert!(mounted < 6000, "{mounted} elements");
    // Rune wants low guesses for the cards it has not measured.
    let r = rt.state.review.as_ref().unwrap();
    for i in 0..3 {
        let real = rt.presented(&hunk_key(&id(i))).unwrap().0[3];
        let guess = card_height(r, &id(i));
        assert!(guess <= real && guess > real * 0.7, "card {i}: guessed {guess}, is {real}");
    }
    for step in 1..=5 {
        rt.update(move |_, tx| tx.scroll_to_instant(SCROLL, 0.0, step as f32 * 20_000.0));
        settle(&mut rt);
        let n = built().len();
        assert!((3..40).contains(&n), "a scroll built {n} cards");
    }
    rt.update(|_, tx| tx.scroll_to_bottom(SCROLL));
    settle(&mut rt);
    assert!(shown(&rt, "review-next-row"), "the section's end is under its last hunk");
    assert!(rt.presented(&hunk_key(&id(N - 1))).is_some());
}

#[test]
fn a_jump_and_find_reach_a_line_in_a_card_not_built() {
    let mut rt = app();
    assert!(rt.presented(&hunk_key(&id(350))).is_none());
    let to = crate::protocol::ReviewSymbolRef { hunk: id(350), line: Some(25), end_line: Some(26.0), removed: false };
    rt.update(move |s, tx| s.review_jump(to, tx));
    settle(&mut rt);
    let line = format!("review-line-{}-24", id(350));
    assert!(shown(&rt, &line), "the jump's line: {:?}", top(&rt, &line));
    // The file row stuck over the card does not cover it.
    let head = rt.presented(&format!("review-hunk-head-{}", id(350))).unwrap().0;
    assert!(rt.presented(&line).unwrap().0[1] >= head[1] + head[3] - 1.0, "under the stuck head");
    // Find: the only matches are in a card far away.
    rt.update(|s, _| {
        s.find_open();
        s.find.field = TextEdit::new("mark120x");
    });
    settle(&mut rt);
    rt.update(|s, tx| {
        s.find_step(true, tx);
    });
    settle(&mut rt);
    assert!(rt.presented(&hunk_key(&id(120))).is_some(), "find went to the match's card");
    assert!((0..4).any(|l| shown(&rt, &format!("review-line-{}-{l}", id(120)))));
}

#[test]
fn marks_folds_and_comments_work_far_down_and_nothing_jumps() {
    let mut rt = app();
    rt.update(|_, tx| tx.scroll_into_view(hunk_key(&id(200))));
    settle(&mut rt);
    rt.update(|_, tx| tx.scroll_key_to(hunk_key(&id(200)), -30.0));
    settle(&mut rt);
    let y = |rt: &Runtime<App>, i: usize| top(rt, &hunk_key(&id(i))).unwrap();
    assert!((y(&rt, 200) + 30.0).abs() < 1.5, "{}", y(&rt, 200));
    // V marks the topmost file; its card folds and stays on screen.
    rt.update(|s, _| s.review_toggle_visible_file());
    settle(&mut rt);
    let r = rt.state.review.as_ref().unwrap();
    assert!(r.file_reviewed(&r.hunk_path(&id(200)).unwrap()), "V marked the topmost card's file");
    assert_eq!(r.got.as_ref().unwrap().state.reviewed_hunks, [id(200)]);
    assert!(rt.presented(&format!("review-line-{}-0", id(200))).is_none(), "folded");
    let folded = rt.presented(&hunk_key(&id(200))).unwrap().0[3];
    let guess = card_height(rt.state.review.as_ref().unwrap(), &id(200));
    assert!(guess <= folded && guess > folded * 0.8, "folded: guessed {guess}, is {folded}");
    // Unmark it: it opens again.
    rt.update(|s, _| s.review_mark_file("src/dir4/file200.rs", false));
    settle(&mut rt);
    assert!(!rt.state.review.as_ref().unwrap().file_reviewed("src/dir4/file200.rs"));
    // A comment on a hunk shown: its composer is in the card, and the card's top stays put.
    let was = y(&rt, 201);
    rt.update(|s, _| s.review_compose(ReviewAnchor { hunk_id: Some(id(202)), ..Default::default() }));
    settle(&mut rt);
    assert!(rt.presented(COMPOSER_KEY).is_some());
    assert!((y(&rt, 201) - was).abs() < 1.0, "cards above the composer stay");
    // Hide reviewed leaves the marked file out and keeps the rest.
    rt.update(|s, _| {
        s.review_mark_file("src/dir5/file201.rs", true);
        s.review.as_mut().unwrap().hide_reviewed = true;
    });
    settle(&mut rt);
    assert!(rt.presented(&hunk_key(&id(201))).is_none());
    assert!(rt.presented(&hunk_key(&id(202))).is_some());
}

/// Texts arriving for the cards on screen, and for those above it, leave the reader's place.
#[test]
fn hunk_texts_arriving_keep_the_place() {
    let mut rt = app();
    let texts = std::mem::take(&mut rt.state.review.as_mut().unwrap().hunks);
    rt.update(|_, _| {});
    settle(&mut rt);
    rt.update(|_, tx| tx.scroll_key_to(hunk_key(&id(300)), 10.0));
    settle(&mut rt);
    let was = top(&rt, &hunk_key(&id(300))).unwrap();
    rt.update(move |s, _| s.review.as_mut().unwrap().hunks = texts);
    settle(&mut rt);
    let now = top(&rt, &hunk_key(&id(300))).expect("still there");
    assert!((was - now).abs() < 1.0, "{was} -> {now}");
}

#[test]
fn the_index_follows_the_marks() {
    let mut s = App::default();
    crate::sample::review_group(&mut s);
    let r = s.review.as_mut().unwrap();
    let files = r.all_files();
    for f in &files {
        let hunks = r.file_hunks(f);
        assert!(!hunks.is_empty());
        let st = &mut r.got.as_mut().unwrap().state;
        st.reviewed_hunks.retain(|h| !hunks.contains(h));
        assert!(!r.file_reviewed(f), "{f}");
        r.got.as_mut().unwrap().state.reviewed_hunks.extend(hunks);
        assert!(r.file_reviewed(f), "{f}");
    }
    let g = r.guide().unwrap().groups[0].id.clone();
    r.got.as_mut().unwrap().state.reviewed_groups.clear();
    assert!(r.reviewed(&g), "every file reviewed marks the section");
}

fn ms(t: std::time::Instant) -> f64 {
    t.elapsed().as_secs_f64() * 1e3
}

/// Median and worst of `n` runs, in milliseconds.
fn timed(what: &str, n: usize, mut f: impl FnMut()) {
    let mut v: Vec<f64> = (0..n)
        .map(|_| {
            let t = std::time::Instant::now();
            f();
            ms(t)
        })
        .collect();
    v.sort_by(f64::total_cmp);
    println!("{what:<44} median {:>9.2} ms   worst {:>9.2} ms   (n={n})", v[n / 2], v[n - 1]);
}

/// Timings on a real review, run by hand in release: `HELM_REVIEW_BENCH` is a directory with a
/// `review.get` result (`got.json`) and its hunk texts (`hunks.json`), `HELM_REVIEW_SECTION` the
/// group to open. `cargo test --release review_bench -- --ignored --nocapture`.
#[test]
#[ignore = "a benchmark on a local review"]
fn review_bench() {
    let Ok(dir) = std::env::var("HELM_REVIEW_BENCH") else { return };
    let section = std::env::var("HELM_REVIEW_SECTION").unwrap_or_else(|_| "unassigned".into());
    let read = |f: &str| std::fs::read_to_string(format!("{dir}/{f}")).unwrap();
    let (got, hunks) = (read("got.json"), read("hunks.json"));
    timed("parse review.get", 5, || drop(serde_json::from_str::<ReviewGetResult>(&got).unwrap()));
    let got: ReviewGetResult = serde_json::from_str(&got).unwrap();
    let all: Vec<ReviewHunkText> = serde_json::from_str(&hunks).unwrap();
    let ids: HashSet<String> = got.guide.groups.iter().find(|g| g.id == section).unwrap().hunks.iter().map(|h| h.id.clone()).collect();
    let texts: Vec<ReviewHunkText> = all.into_iter().filter(|h| ids.contains(&h.id)).collect();
    println!("{} hunks, {} lines", texts.len(), texts.iter().map(|h| h.lines.len()).sum::<usize>());
    timed("syntax + intraline, every hunk", 3, || texts.iter().for_each(|h| drop(paint::HunkPaint::of(h))));

    let mut s = App::default();
    crate::sample::review_group(&mut s);
    let mut r = Review::new(&got.thread_id, None);
    r.full = true;
    r.got = Some(got);
    s.review = Some(r);
    let mut rt = Runtime::new(s, crate::view::view, (1400.0, 900.0), Env::new(true, 1.0));
    for _ in 0..5 {
        rt.frame(0.5);
    }
    let step = Step::Group(section);
    let key = format!("review-scroll-{}", step_key(&step));
    let frame = |rt: &mut Runtime<App>, what: &str| {
        let t = std::time::Instant::now();
        rt.frame(1.0 / 60.0);
        println!("{what:<44} {:>9.2} ms", ms(t));
    };
    timed("overview: one state change + frame", 5, || {
        rt.update(|_, _| {});
        rt.frame(1.0 / 60.0);
    });
    let t = std::time::Instant::now();
    let go = step.clone();
    rt.update(move |s, _| s.review_go(go));
    println!("{:<44} {:>9.2} ms", "open: handler + view (excerpts)", ms(t));
    frame(&mut rt, "open: first frame (excerpts)");
    let t = std::time::Instant::now();
    rt.update(move |s, _| {
        let r = s.review.as_mut().unwrap();
        r.loading.clear();
        r.hunks.extend(texts.into_iter().map(|h| (h.id.clone(), h)));
    });
    println!("{:<44} {:>9.2} ms", "hunk texts arrive: view", ms(t));
    frame(&mut rt, "hunk texts arrive: first frame");
    for _ in 0..5 {
        rt.frame(0.5);
    }
    println!("elements mounted: {}", rt.elements().len());
    let mut y = 0.0;
    timed("scroll 300pt: one frame", 40, || {
        y += 300.0;
        let k = key.clone();
        rt.update(move |_, tx| tx.scroll_to_instant(k, 0.0, y));
        rt.frame(1.0 / 60.0);
    });
    timed("state change, nothing scrolled: one frame", 10, || {
        rt.update(|_, _| {});
        rt.frame(1.0 / 60.0);
    });
    let k = rune_kit::Kit::neutral(true);
    let s = &rt.state;
    let r = s.review.as_ref().unwrap();
    timed("  of which rail", 5, || drop(rail(&k, r)));
    timed("  of which meta", 5, || drop(meta(s, &k, r, r.got.as_ref().unwrap())));
    timed("  of which content (hunks)", 5, || drop(content(s, &k, r)));
    timed("  of which footer", 5, || drop(footer(s, &k, r)));
}
