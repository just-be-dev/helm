use super::*;
use rune::{Env, Mods, Runtime, TextEdit};

fn key(k: Key, mods: Mods) -> KeyEvent {
    KeyEvent { key: k, mods }
}
fn esc() -> KeyEvent {
    key(Key::Escape, Mods::default())
}
fn toggle() -> KeyEvent {
    key(Key::Command('f'), Mods { cmd: true, shift: true, ..Default::default() })
}
fn find() -> KeyEvent {
    key(Key::Command('f'), Mods { cmd: true, ..Default::default() })
}

/// The sample artifact, with its comments and a long tail so the document scrolls anywhere.
fn app() -> Runtime<App> {
    let mut s = App::default();
    crate::sample::artifact_comments(&mut s);
    let p = s.artifacts.panel.as_mut().unwrap();
    p.notes.composer = None;
    let mut long = p.text.clone().unwrap();
    for i in 0..60 {
        long.push_str(&format!("\nParagraph {i}: the retry waits for the token before it posts again.\n"));
    }
    p.text = Some(long.clone());
    p.got.as_mut().unwrap().text = Some(long);
    let mut rt = Runtime::new(s, crate::view::view, (1400.0, 900.0), Env::new(true, 1.0));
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

fn press(rt: &mut Runtime<App>, k: &str) {
    let (x, y) = rt.find(k).unwrap_or_else(|| panic!("no {k}"));
    rt.pointer_move(x, y);
    rt.frame(1.0 / 60.0);
    rt.pointer_down(x, y);
    rt.pointer_up(x, y);
    settle(rt);
}

fn expanded(rt: &Runtime<App>) -> bool {
    rt.state.is_expanded() && rt.find("artifact-full").is_some()
}

/// The expand button, ⇧⌘F and the menu item's action enter; the exit button and ⇧⌘F go back to
/// the side panel; Esc closes it outright.
#[test]
fn enters_and_exits() {
    let mut rt = app();
    assert!(!expanded(&rt) && rt.find("artifact-expand").is_some(), "the panel offers to expand");
    assert!(rt.find("nav-dispatch").is_some());

    press(&mut rt, "artifact-expand");
    assert!(expanded(&rt), "the button expands");
    assert!(rt.find("nav-dispatch").is_none() && rt.find("artifact-expand").is_none(), "the document has the window");
    for k in ["artifact-full-title", "artifact-full-version", "artifact-full-source", "artifact-full-exit"] {
        assert!(rt.find(k).is_some(), "the title bar has {k}");
    }
    let r = rt.elements().into_iter().find(|e| e.path.ends_with("artifact-body")).unwrap().rect;
    assert!(
        r[2] <= READ_W + 2.0 * PAD + crate::annotate::MARGIN_SPAN + (crate::annotate::MARGIN_MAX_W - crate::annotate::MARGIN_W) + 1.0,
        "a reading column, not the window: {r:?}"
    );
    assert!(rt.find(crate::annotate::MARGIN_KEY).is_some(), "the comments sit in the margin");

    press(&mut rt, "artifact-full-exit");
    assert!(!expanded(&rt) && rt.find("artifact-expand").is_some(), "the exit button goes back");

    rt.key(toggle());
    settle(&mut rt);
    assert!(expanded(&rt), "⇧⌘F expands");
    rt.key(toggle());
    settle(&mut rt);
    assert!(!expanded(&rt), "⇧⌘F goes back");

    rt.update(|s, _| {
        s.toggle_expanded();
    });
    settle(&mut rt);
    rt.key(esc());
    settle(&mut rt);
    assert!(!expanded(&rt), "Esc leaves");
    assert!(rt.state.artifacts.panel.is_none() && !rt.state.inspector.is_open(), "and closes the side panel too");
    crate::sample::artifact_comments(&mut rt.state);
    settle(&mut rt);

    // Images have the lightbox instead.
    rt.update(|s, _| s.artifacts.panel.as_mut().unwrap().kind = "image".into());
    settle(&mut rt);
    assert!(rt.find("artifact-expand").is_none());
    rt.key(toggle());
    settle(&mut rt);
    assert!(!expanded(&rt));
}

/// Esc goes to the find field, then the open find bar, then the composer, before it exits.
#[test]
fn escape_goes_to_find_and_the_composer_first() {
    let mut rt = app();
    rt.key(toggle());
    settle(&mut rt);

    rt.key(find());
    settle(&mut rt);
    assert!(rt.state.find.open && rt.state.find.field.focused);
    rt.key(esc());
    settle(&mut rt);
    assert!(!rt.state.find.open, "the first Esc closes find");
    assert!(expanded(&rt), "and stays expanded");

    rt.update(|s, tx| s.comment_note(tx));
    settle(&mut rt);
    assert!(rt.state.artifacts.panel.as_ref().unwrap().notes.composer.is_some());
    rt.paste("Draft");
    settle(&mut rt);
    rt.key(esc());
    settle(&mut rt);
    assert!(rt.state.artifacts.panel.as_ref().unwrap().notes.composer.is_none(), "Esc cancels the composer");
    assert!(expanded(&rt), "and stays expanded");

    // The lightbox over it takes its own Esc.
    rt.update(|s, _| {
        s.viewing = Some(crate::attach::Viewing { title: "x".into(), pixels: rune::Pixels::default(), size: Some((10, 10)), path: None })
    });
    assert!(!rt.state.expand_key(&esc()), "not while an image is open");
    rt.update(|s, _| s.close_image());

    rt.key(esc());
    settle(&mut rt);
    assert!(!expanded(&rt), "then Esc exits");
}

/// Find, the comments' drafts and the composer, Source and the scroll position are the same
/// state in both layouts.
#[test]
fn state_carries_over() {
    let mut rt = app();
    // Find in the panel.
    rt.key(find());
    settle(&mut rt);
    rt.paste("retry");
    settle(&mut rt);
    rt.key(key(Key::Enter, Mods::default()));
    settle(&mut rt);
    let current = rt.state.find.current();
    assert_eq!(current, Some(1));
    // A composer with a draft in it.
    rt.update(|s, tx| s.comment_note(tx));
    settle(&mut rt);
    rt.update(|s, _| {
        s.artifacts.panel.as_mut().unwrap().notes.composer.as_mut().unwrap().field = TextEdit::new("Half a thought");
    });
    // Scrolled halfway.
    rt.update(|_, tx| tx.scroll_to_instant(SCROLL_KEY, 0.0, 0.0));
    settle(&mut rt);
    let seen = rt.state.artifacts.full.seen.get();
    assert!(!seen.full && seen.max > 200.0, "the panel scrolls: {seen:?}");
    let half = (seen.max / 2.0).round();
    rt.update(move |_, tx| tx.scroll_to_instant(SCROLL_KEY, 0.0, half));
    settle(&mut rt);
    let before = rt.state.artifacts.full.seen.get();
    let frac = before.offset / before.max;
    assert!((frac - 0.5).abs() < 0.02, "{before:?}");

    // By keyboard: a press on the button would be a press outside the open composer, which closes it.
    rt.key(toggle());
    settle(&mut rt);
    assert!(expanded(&rt));
    let after = rt.state.artifacts.full.seen.get();
    assert!(after.full, "the expanded scroll view reported in");
    assert!((after.offset / after.max - frac).abs() < 0.05, "the same place in the document: {before:?} → {after:?}");
    assert!(rt.find("find-bar").is_some() && rt.state.find.current() == current, "find carries over");
    assert!(rt.find(&crate::find::match_key(1)).is_some(), "with its highlights");
    let n = &rt.state.artifacts.panel.as_ref().unwrap().notes;
    assert_eq!(n.composer.as_ref().unwrap().field.text, "Half a thought", "the composer carries over");
    assert!(rt.find("comment-c2").is_some(), "the drafts show");

    // Source, toggled here, shows in the panel too.
    rt.update(|s, _| s.artifacts.panel.as_mut().unwrap().show_source = true);
    settle(&mut rt);
    rt.key(esc());
    settle(&mut rt);
    assert!(!rt.state.find.open && expanded(&rt), "Esc closes find first");
    rt.key(toggle()); // back to the side panel
    settle(&mut rt);
    assert!(!expanded(&rt));
    assert!(rt.state.artifacts.panel.as_ref().unwrap().notes.composer.is_some(), "the draft is kept");
    assert!(rt.state.artifacts.panel.as_ref().unwrap().show_source);
}

/// ⌘R keeps the document expanded.
#[test]
fn survives_reload() {
    let mut rt = app();
    rt.key(toggle());
    settle(&mut rt);
    rt.update(|s, _| s.reset_for_reload());
    settle(&mut rt);
    assert!(rt.state.artifacts.full.on, "still expanded");
    assert!(rt.find("artifact-full").is_some(), "while the artifact loads again");
}

/// The full-screen bar's file path copies the whole path on a click (not a window drag) and
/// says so; the panel's path line does the same.
#[test]
fn clicking_the_path_copies_it() {
    let mut s = App::default();
    crate::sample::artifact_report_file(&mut s);
    let path = s.artifacts.panel.as_ref().unwrap().file.as_ref().unwrap().path.clone();
    let mut rt = Runtime::new(s, crate::view::view, (1400.0, 900.0), Env::new(true, 1.0));
    let clip = rune::clipboard::memory();
    rt.use_clipboard(&clip);
    rt.on_key = Some(crate::on_key);
    rt.poll = Some(crate::poll);
    settle(&mut rt);
    press(&mut rt, "artifact-path");
    assert_eq!(clip.text().as_deref().map(String::as_str), Some(path.as_str()));
    rt.update(|s, _| {
        s.toggle_expanded();
    });
    settle(&mut rt);
    clip.set_text("other");
    let (x, y) = rt.find("artifact-full-path").expect("the path");
    rt.pointer_move(x, y);
    rt.frame(1.0 / 60.0);
    rt.pointer_down(x, y);
    rt.pointer_up(x, y);
    rt.frame(1.0 / 60.0);
    assert_eq!(clip.text().as_deref().map(String::as_str), Some(path.as_str()));
    assert!(rt.state.is_expanded(), "the click copies; it does not leave full screen");
    assert!(rt.state.artifacts.panel.as_ref().unwrap().path_copied.is_some(), "it reads Copied");
    for _ in 0..4 {
        rt.frame(0.5);
    }
    assert!(rt.state.artifacts.panel.as_ref().unwrap().path_copied.is_none(), "then the path again");
}

/// Esc closes the sidebar once nothing over it takes the key: the expanded document goes first,
/// with the right panel.
#[test]
fn escape_closes_the_sidebar_last() {
    let mut rt = app();
    rt.update(|s, _| s.sidebar.set_open(true));
    settle(&mut rt);
    rt.key(toggle());
    settle(&mut rt);
    assert!(expanded(&rt));
    rt.key(esc());
    settle(&mut rt);
    assert!(!expanded(&rt), "the first Esc leaves the expanded view");
    assert!(rt.state.artifacts.panel.is_none() && !rt.state.inspector.is_open(), "and closes the right panel");
    assert!(rt.state.sidebar.is_open(), "and the sidebar stays");

    // Docked in the side panel, Esc closes the panel, then the sidebar.
    crate::sample::artifact_comments(&mut rt.state);
    rt.state.artifacts.panel.as_mut().unwrap().notes.composer = None;
    settle(&mut rt);
    rt.update(|s, _| {
        s.viewing = Some(crate::attach::Viewing { title: "x".into(), pixels: rune::Pixels::default(), size: Some((10, 10)), path: None })
    });
    settle(&mut rt);
    rt.key(esc());
    settle(&mut rt);
    assert!(rt.state.sidebar.is_open(), "an open image keeps the sidebar");
    rt.update(|s, _| s.close_image());
    settle(&mut rt);

    assert!(rt.state.artifacts.panel.is_some());
    rt.key(esc());
    settle(&mut rt);
    assert!(rt.state.artifacts.panel.is_none(), "then Esc closes the right panel");
    assert!(rt.state.sidebar.is_open(), "and the sidebar stays");
    if rt.state.view != crate::state::View::Dispatch {
        rt.key(esc());
        settle(&mut rt);
        assert_eq!(rt.state.view, crate::state::View::Dispatch, "then Esc goes to Admiral");
        assert!(rt.state.sidebar.is_open(), "and the sidebar stays");
    }
    rt.key(esc());
    settle(&mut rt);
    assert!(!rt.state.sidebar.is_open(), "then Esc closes the sidebar");
}

/// Expanded, a video fits whole beside its feedback column in a wide window and above its
/// feedback in a narrow one, with the composer and drafts in view without scrolling.
#[test]
fn video_leaves_room_for_feedback() {
    for (w, h) in [(1180.0, 760.0), (1600.0, 1100.0), (640.0, 1000.0)] {
        let mut s = App::default();
        crate::sample::artifact_video_full(&mut s);
        let mut rt = Runtime::new(s, crate::view::view, (w, h), Env::new(true, 1.0));
        settle(&mut rt);
        let els = rt.elements();
        let rect = |key: &str| els.iter().find(|e| e.key.as_deref() == Some(key)).map(|e| e.rect).unwrap_or_else(|| panic!("no {key}"));
        let f = rect(crate::video::FRAME_KEY);
        let hint = rect(crate::video::HINT_KEY);
        let ratio = rt.state.artifacts.panel.as_ref().unwrap().video.as_ref().unwrap().ratio();
        assert!((f[2] / f[3] - ratio).abs() < 0.05, "keeps its ratio: {f:?}");
        assert!(hint[1] + hint[3] <= h + 1.0, "controls in view at {w}x{h}: {hint:?}");
        let composer = rect(crate::annotate::NEW_KEY);
        assert!(composer[1] + 40.0 <= h && composer[0] + composer[2] <= w + 1.0, "composer in view at {w}x{h}: {composer:?}");
        if w >= SIDE_MIN_W {
            let side = rect("video-feedback");
            assert!(side[2] >= SIDE_MIN - 1.0 && side[2] <= SIDE_MAX + 1.0, "column width: {side:?}");
            assert!(f[0] + f[2] <= side[0], "video left of the column: {f:?} {side:?}");
            assert!(composer[0] >= side[0], "composer in the column");
        } else {
            assert!(f[2] > w - 120.0, "the narrow window's width: {f:?}");
            assert!(composer[1] >= hint[1] + hint[3], "composer below the player");
        }
    }
}

#[test]
fn video_fit_math() {
    // Wide: a column of 300..=360 at the right, the frame fits the rest.
    let a = video_fit([1180.0, 700.0], 16.0 / 9.0, 100.0);
    assert_eq!(a.side, Some(354.0));
    assert!(a.frame_w <= 1180.0 - 354.0 - 2.0 * PAD);
    assert!(a.frame_w / (16.0 / 9.0) + 100.0 <= 700.0);
    assert_eq!(video_fit([2400.0, 900.0], 1.0, 100.0).side, Some(SIDE_MAX));
    assert_eq!(video_fit([900.0, 900.0], 1.0, 100.0).side, Some(SIDE_MIN));
    // Narrow: stacked, with room for the feedback under the controls.
    let b = video_fit([640.0, 1000.0], 16.0 / 9.0, 100.0);
    assert_eq!(b.side, None);
    let c = video_fit([640.0, 500.0], 16.0 / 9.0, 100.0);
    assert!(c.frame_w / (16.0 / 9.0) + 100.0 + FEEDBACK_MIN_H <= 500.0, "{c:?}");
}

/// "Comment on document" floats under its button, inside the window, however far the document
/// is scrolled; the draft saves as before and a press outside closes it.
#[test]
fn the_document_comment_floats_under_its_button() {
    let mut rt = app();
    rt.update(|s, _| s.artifacts.full.on = true);
    settle(&mut rt);
    rt.update(|_, tx| tx.scroll_to_instant(SCROLL_KEY, 0.0, 100000.0));
    settle(&mut rt);
    assert!(rt.state.artifacts.full.seen.get().offset > 200.0, "scrolled far down");
    press(&mut rt, "comment-note");
    let (bx, by) = rt.find("comment-note").expect("the button");
    let (_, ay) = rt.find("comment-actions").expect("the button lives in the comment bar");
    assert!((by - ay).abs() < 20.0, "in the comment bar's actions row: {by} vs {ay}");
    let (_, hy) = rt.find("artifact-full-bar").expect("the top bar");
    assert!(by > hy + 20.0, "not in the top bar: {by} vs {hy}");
    let (px, py) = rt.find(crate::annotate::DOC_POPOVER_KEY).expect("the popover is on screen");
    assert!(px >= 0.0 && py >= 0.0 && px < 1400.0 && py < 900.0, "({px}, {py}) inside the window");
    assert!(py > by && py - by < 200.0, "under the button: {py} vs {by}");
    assert!((px - bx).abs() < 400.0, "near the button: {px} vs {bx}");
    assert!(rt.find("comment-add").is_some());
    rt.update(|s, _| s.artifacts.panel.as_mut().unwrap().notes.composer.as_mut().unwrap().field = TextEdit::new("Say who it is for."));
    settle(&mut rt);
    press(&mut rt, "comment-add");
    let n = &rt.state.artifacts.panel.as_ref().unwrap().notes;
    assert!(n.comments.iter().any(|c| c.text == "Say who it is for."));
    assert!(rt.find(crate::annotate::DOC_POPOVER_KEY).is_none());
    press(&mut rt, "comment-note");
    assert!(rt.find(crate::annotate::DOC_POPOVER_KEY).is_some());
    rt.pointer_move(300.0, 500.0);
    rt.pointer_down(300.0, 500.0);
    rt.pointer_up(300.0, 500.0);
    settle(&mut rt);
    assert!(rt.state.artifacts.panel.as_ref().unwrap().notes.composer.is_none(), "a press outside closes it");
}

/// A conversation in the inspector: the header's button and ⇧⌘F move it between the side panel
/// and the main area (the sidebar kept), at the same place in its transcript; Esc closes it.
#[test]
fn a_conversation_expands_to_the_main_area() {
    let mut s = App::default();
    crate::sample::thread(&mut s);
    let mut rt = Runtime::new(s, crate::view::view, (1400.0, 900.0), Env::new(true, 1.0));
    rt.on_key = Some(crate::on_key);
    rt.poll = Some(crate::poll);
    settle(&mut rt);
    assert!(rt.find("inspector").is_some() && rt.find("thread-full").is_none());
    press(&mut rt, "thread-expand");
    assert!(rt.state.is_thread_expanded() && rt.find("thread-full").is_some(), "the button expands");
    assert!(rt.find("inspector").is_none() && rt.find("nav-dispatch").is_some(), "the sidebar stays");
    let el = rt.elements().into_iter().find(|e| e.key.as_deref() == Some("thread-full")).expect("laid out");
    let [x, _, w, _] = el.rect;
    assert!(x > 150.0 && w > 900.0, "it takes the main area: {x} {w}");
    let seen = rt.state.thread.as_ref().unwrap().seen_scroll.get();
    assert!(seen.full, "the expanded transcript reported in");

    // Scrolled up halfway, ⇧⌘F goes back to the panel at the same place.
    rt.update(|_, tx| tx.scroll_to_instant(crate::view::THREAD_SCROLL, 0.0, 0.0));
    settle(&mut rt);
    let max = rt.state.thread.as_ref().unwrap().seen_scroll.get().max;
    assert!(max > 200.0, "the transcript scrolls: {max}");
    let half = (max / 2.0).round();
    rt.update(move |_, tx| tx.scroll_to_instant(crate::view::THREAD_SCROLL, 0.0, half));
    settle(&mut rt);
    rt.key(toggle());
    settle(&mut rt);
    assert!(!rt.state.is_thread_expanded() && rt.find("inspector").is_some(), "⇧⌘F collapses");
    assert!(rt.state.thread.is_some(), "and does not close the thread");
    let after = rt.state.thread.as_ref().unwrap().seen_scroll.get();
    assert!(!after.full && (after.offset / after.max - 0.5).abs() < 0.05, "the same place: {after:?}");

    rt.key(toggle());
    settle(&mut rt);
    assert!(rt.state.is_thread_expanded(), "⇧⌘F expands");
    rt.key(toggle());
    settle(&mut rt);
    assert!(!rt.state.is_thread_expanded(), "and toggles back");

    // Esc from the expanded conversation closes it, not back to the panel.
    rt.key(toggle());
    settle(&mut rt);
    rt.key(esc());
    settle(&mut rt);
    assert!(rt.state.thread.is_none() && !rt.state.inspector.is_open(), "Esc closes it");
    assert!(rt.find("thread-full").is_none() && rt.find("nav-dispatch").is_some());
}

/// Expanded, the video's composer is whole inside the window at any height, with the list above it
/// scrolling in what is left (or, stacked in a narrow window, following the list).
#[test]
fn video_composer_stays_in_the_window() {
    type Setup = fn(&mut App);
    let setups: [(&str, Setup); 5] = [
            ("full", crate::sample::artifact_video_full), ("chat", crate::sample::artifact_video_chat), ("notes", crate::sample::artifact_video_full_notes),
            ("transcript", crate::sample::artifact_video_transcript_comments),
            ("drafts", |s| {
                crate::sample::artifact_video_transcript_drafts(s);
                s.artifacts.panel.as_mut().unwrap().video.as_mut().unwrap().transcript.tab = crate::video::transcript::Tab::Comments;
            }),
        ];
    for (name, setup) in setups {
        for (w, h) in [(1180.0, 739.0), (1180.0, 600.0), (1920.0, 1050.0)] {
            let mut s = App::default();
            setup(&mut s);
            let mut rt = Runtime::new(s, crate::view::view, (w, h), Env::new(true, 1.0));
            settle(&mut rt);
            let els = rt.elements();
            let rect = |key: &str| els.iter().find(|e| e.key.as_deref() == Some(key)).map(|e| e.rect).unwrap_or_else(|| panic!("no {key}"));
            for key in ["video-composer", "compose-input", "compose-add"] {
                let r = rect(key);
                assert!(r[1] >= 0.0 && r[1] + r[3] <= h + 0.5 && r[0] + r[2] <= w + 0.5, "{key} in the window ({name} {w}x{h}): {r:?}");
            }
        }
    }
}
