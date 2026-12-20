//! A `:::gallery` block always draws as a gallery, never as raw text, even when the version has no
//! `assets` for it (a guide stored before helmd copied images, or an image that is gone).
use super::*;
use rune::{Env, Runtime};

/// helm-300's own overview: two galleries after the scenarios, stored without `assets`.
const OVERVIEW: &str = "Scenarios: a `:::gallery side-by-side` block in the overview.\n\n:::gallery side-by-side [The review panel, a group with two galleries]\n![Before: no gallery view](none \"The view is new on this branch\")\n![After: two galleries](after/review-gallery-dark.png \"Both shots in one row\")\n:::\n\n:::gallery side-by-side [At the narrowest panel width]\n![Before: no gallery view](none \"The view is new on this branch\")\n![After: 520 pt wide](after/review-gallery-narrow.png \"Captions wrap\")\n:::\n\nThese shots were taken with `mise run review:capture`.\n";

fn app() -> Runtime<App> {
    let mut s = App::default();
    crate::sample::review_open(&mut s, Step::Overview);
    let got = s.review.as_mut().and_then(|r| r.got.as_mut()).unwrap();
    got.guide.overview = OVERVIEW.into();
    got.assets.clear();
    let mut rt = Runtime::new(s, crate::view::view, (1600.0, 1000.0), Env::new(true, 1.0));
    for i in 0..6 {
        rt.frame(if i == 0 { 1.0 / 60.0 } else { 0.1 });
    }
    rt
}

fn texts(rt: &Runtime<App>) -> Vec<String> {
    rt.elements().into_iter().filter_map(|e| e.text).collect()
}

#[test]
fn a_gallery_without_assets_draws_its_frame_not_raw_text() {
    let rt = app();
    let t = texts(&rt);
    let raw: Vec<_> = t.iter().filter(|x| x.trim_start().starts_with(":::") || x.contains("![")).collect();
    assert!(raw.is_empty(), "no raw gallery lines: {raw:?}");
    assert!(rt.find("review-overview-gallery-1-item-1-image").is_some(), "the first gallery's after box");
    assert!(rt.find("review-overview-gallery-2-item-1-image").is_some(), "the second gallery's after box");
    assert_eq!(t.iter().filter(|x| x.as_str() == "New on the branch").count(), 2, "both none sides");
    assert_eq!(t.iter().filter(|x| x.as_str() == super::gallery::MISSING).count(), 2, "both after sides, missing");
    assert!(t.iter().any(|x| x == "The review panel, a group with two galleries"), "the title");
}
