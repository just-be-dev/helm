use rune::{Env, Runtime, Tx};
use serde_json::Value;

use super::*;

/// The `artifact-video-transcript` scene with no comments: paused at 4.0 s, line 2 pressed.
fn panel() -> App {
    let mut s = App::default();
    crate::sample::artifact_video_transcript(&mut s);
    s.artifacts.panel.as_mut().unwrap().notes.comments.clear();
    s
}

fn video(s: &App) -> &Video {
    s.artifacts.panel.as_ref().unwrap().video.as_ref().unwrap()
}

/// The last `artifact.saveComment`'s `comment`.
fn saved(s: &App) -> Value {
    let (method, params, _) = s.calls.borrow_mut().remove(0);
    assert_eq!(method, "artifact.saveComment");
    params["comment"].clone()
}

fn settle(rt: &mut Runtime<App>) {
    for _ in 0..4 {
        rt.frame(1.0 / 60.0);
    }
}

#[test]
fn the_line_on_screen() {
    let t = Transcript::of(crate::sample::artifact_video_transcript_lines());
    assert_eq!(t.line_at(1.0), Some(0), "the voice, not the title on screen at the same time");
    assert_eq!(t.line_at(2.85), Some(1), "the title once the voice has ended");
    assert_eq!(t.line_at(3.0), None, "between lines");
    assert_eq!(t.line_at(4.0), Some(2));
    assert_eq!(Transcript::of(Vec::new()).tab, Tab::Comments, "no transcript: the comments");
}

#[test]
fn a_press_on_a_line_seeks_to_its_start() {
    let mut s = panel();
    s.transcript_seek(4, &mut Tx::default());
    assert_eq!(video(&s).now(), 7.6);
    assert_eq!(video(&s).transcript.picked, Some(4));
}

/// The real view: a press on a line's words seeks there (headless: no player, `at` moves).
#[test]
fn clicking_a_line_in_the_view_seeks() {
    let mut s = panel();
    s.artifacts.full.on = true;
    let mut rt = Runtime::new(s, crate::view::view, (1400.0, 860.0), Env::new(true, 1.0));
    settle(&mut rt);
    let (x, y) = rt.find(&text_key(5)).expect("line 5 drawn");
    rt.pointer_move(x, y);
    rt.frame(1.0 / 60.0);
    rt.pointer_down(x, y);
    rt.pointer_up(x, y);
    settle(&mut rt);
    assert_eq!(video(&rt.state).now(), 10.0);
}

#[test]
fn a_transcript_comment_carries_the_words_and_the_lines_times() {
    let mut s = panel();
    s.artifacts.panel.as_mut().unwrap().video.as_mut().unwrap().transcript.selection =
        Some(Picked { first: 2, last: 3, quote: "every time. Say we're".into() });
    s.transcript_comment(3, &mut Tx::default());
    let p = s.artifacts.panel.as_mut().unwrap();
    let c = p.notes.composer.as_mut().expect("the composer opens");
    assert_eq!(p.video.as_ref().unwrap().transcript.tab, Tab::Transcript, "it opens under the line");
    c.field = rune::TextEdit::new("Slower here.");
    s.comment_submit();
    let c = saved(&s);
    assert_eq!(c["text"], "Slower here.");
    let v = &c["video"];
    assert_eq!((v["t"].as_f64(), v["range"]["start"].as_f64(), v["range"]["end"].as_f64()), (Some(3.2), Some(3.2), Some(7.3)));
    assert_eq!(v["scene"], "logo-reveal");
    assert_eq!(v["transcript"], serde_json::json!({ "segment": 2, "last": 3, "quote": "every time. Say we're" }));
}

#[test]
fn a_line_comment_without_a_selection_quotes_the_line() {
    let mut s = panel();
    s.transcript_comment(0, &mut Tx::default());
    let m = s.artifacts.panel.as_ref().unwrap().notes.composer.as_ref().unwrap().video.clone().unwrap();
    let t = m.transcript.unwrap();
    assert_eq!((t.segment, t.last, t.quote.as_str()), (0, None, "Agents are great at open-ended work."));
    assert_eq!(m.scene.as_deref(), Some("intro"));
}

#[test]
fn an_edit_is_queued_as_a_draft_and_changed_again() {
    let mut s = panel();
    s.transcript_edit(3);
    let e = video(&s).transcript.edit.clone().expect("the line is editable");
    assert_eq!(e.field.text, "Say we're onboarding new hires. We ask:");
    // Unchanged: nothing queued.
    s.transcript_edit_save();
    assert!(s.calls.borrow().is_empty());
    s.artifacts.panel.as_mut().unwrap().video.as_mut().unwrap().transcript.edit.as_mut().unwrap().field =
        rune::TextEdit::new("Say we're onboarding  a new engineer. We ask:");
    s.transcript_edit_save();
    let c = saved(&s);
    assert_eq!(c["text"], "");
    assert_eq!(c["kind"], "comment");
    assert!(c["video"].get("snapshot").is_none());
    assert_eq!(
        c["video"]["transcript"],
        serde_json::json!({ "segment": 3, "quote": "Say we're onboarding new hires. We ask:", "edit": "Say we're onboarding a new engineer. We ask:" })
    );
    assert_eq!((c["video"]["range"]["start"].as_f64(), c["video"]["range"]["end"].as_f64()), (Some(5.6), Some(7.3)));
    let id = c["id"].as_str().unwrap().to_string();
    let p = s.artifacts.panel.as_ref().unwrap();
    assert!(p.video.as_ref().unwrap().transcript.edit.is_none());
    assert!(p.notes.comments.iter().any(|x| x.id == id && x.sent_at.is_none()), "a draft, not sent");
    // The draft's Edit (from its card) reopens the line with the queued words; saving replaces them.
    s.comment_edit(&id);
    assert!(s.artifacts.panel.as_ref().unwrap().notes.composer.is_none(), "not the comment composer");
    let e = video(&s).transcript.edit.clone().unwrap();
    assert_eq!((e.field.text.as_str(), e.draft.as_deref()), ("Say we're onboarding a new engineer. We ask:", Some(id.as_str())));
    s.artifacts.panel.as_mut().unwrap().video.as_mut().unwrap().transcript.edit.as_mut().unwrap().field = rune::TextEdit::new("");
    s.transcript_edit_save();
    let c = saved(&s);
    assert_eq!(c["id"], id.as_str());
    assert_eq!(c["video"]["transcript"]["edit"], "", "empty: remove the line");
    assert_eq!(s.artifacts.panel.as_ref().unwrap().notes.comments.iter().filter(|x| line_edit(x).is_some()).count(), 1);
}

#[test]
fn a_frame_comment_shows_in_the_comments() {
    let mut s = panel();
    let m = video(&s).point_mark([0.5, 0.5]);
    s.video_comment(m);
    assert_eq!(video(&s).transcript.tab, Tab::Comments);
}

#[test]
fn labels_of_transcript_marks() {
    let s = panel();
    let v = video(&s);
    let m = v.transcript_mark(2, 3, "x".into(), None).unwrap();
    assert_eq!(crate::video::mark_label(&m, 30.0), "0:03.20–0:07.30 · lines 3–4 · logo-reveal · transcript");
    let m = v.transcript_mark(3, 3, "x".into(), Some("y".into())).unwrap();
    assert_eq!(crate::video::mark_label(&m, 30.0), "0:05.60–0:07.30 · line 4 · logo-reveal · edit");
}

/// Wide and expanded: the transcript is a column right of the video; narrow (and in the side
/// panel): under it, the player still in view.
#[test]
fn beside_when_wide_below_when_narrow() {
    for (w, h, full) in [(1400.0, 860.0, true), (760.0, 1100.0, true), (1180.0, 1000.0, false)] {
        let mut s = App::default();
        crate::sample::artifact_video_transcript(&mut s);
        s.artifacts.full.on = full;
        let mut rt = Runtime::new(s, crate::view::view, (w, h), Env::new(true, 1.0));
        settle(&mut rt);
        let els = rt.elements();
        let rect = |key: &str| els.iter().find(|e| e.key.as_deref() == Some(key)).map(|e| e.rect).unwrap_or_else(|| panic!("no {key} at {w}x{h}"));
        let f = rect(crate::video::FRAME_KEY);
        let list = rect(LIST_KEY);
        let hint = rect(crate::video::HINT_KEY);
        assert!(hint[1] + hint[3] <= h + 1.0, "controls in view at {w}x{h}");
        if full && w >= crate::fullscreen::SIDE_MIN_W {
            assert!(list[0] >= f[0] + f[2], "the transcript right of the video: {f:?} {list:?}");
            assert!(list[1] < f[1] + f[3], "level with it");
        } else {
            assert!(list[1] >= hint[1] + hint[3], "the transcript under the player: {hint:?} {list:?}");
            assert!(list[3] <= BELOW_MAX_H + 1.0, "it scrolls on its own, the player stays: {list:?}");
        }
        assert!(rt.find(&seg_key(0)).is_some(), "lines drawn at {w}x{h}");
        assert!(rt.find("transcript-scene-intro").is_some(), "scene headings at {w}x{h}");
    }
}

/// Without a transcript the pane is the comments alone, as before.
#[test]
fn no_transcript_no_pane() {
    let mut s = App::default();
    crate::sample::artifact_video_full(&mut s);
    let mut rt = Runtime::new(s, crate::view::view, (1400.0, 860.0), Env::new(true, 1.0));
    settle(&mut rt);
    assert!(rt.find("video-pane-tabs").is_none());
    assert!(rt.find(LIST_KEY).is_none());
}

/// Before a frame is presented the poster covers the (empty) video surface; headless runs
/// have no player, so this checks the poster path draws and the card has no empty note.
#[test]
fn a_queued_edit_card_has_no_empty_note() {
    let mut s = App::default();
    crate::sample::artifact_video_transcript_drafts(&mut s);
    let mut rt = Runtime::new(s, crate::view::view, (1400.0, 860.0), Env::new(true, 1.0));
    settle(&mut rt);
    assert!(rt.find("comment-transcript-edit").is_some(), "the edit card is drawn");
    let id = rt.state.artifacts.panel.as_ref().unwrap().notes.comments.iter().find(|c| line_edit(c).is_some()).unwrap().id.clone();
    assert!(rt.find(&format!("comment-{id}-text")).is_none(), "no empty note under the edit");
}
