use super::*;
use rune::{Env, Runtime};

fn app(size: (f32, f32), scene: fn(&mut App)) -> Runtime<App> {
    let mut s = App::default();
    scene(&mut s);
    let mut rt = Runtime::new(s, crate::view::view, size, Env::new(true, 1.0));
    settle(&mut rt);
    rt
}

fn settle(rt: &mut Runtime<App>) {
    for _ in 0..90 {
        rt.frame(1.0 / 60.0);
    }
}

fn press(rt: &mut Runtime<App>, key: &str) {
    assert!(rt.find(key).is_some(), "{key} is drawn");
    rt.click(key);
    settle(rt);
}

/// The window rect of the element whose key is `key`.
fn rect(rt: &Runtime<App>, key: &str) -> [f32; 4] {
    let end = format!("/{key}");
    rt.elements().into_iter().find(|e| e.path.ends_with(&end)).map(|e| e.rect).unwrap_or_else(|| panic!("{key} is laid out"))
}

fn panel(rt: &Runtime<App>) -> &Panel {
    rt.state.artifacts.panel.as_ref().unwrap()
}

/// Every text of the answer's table and command under `card`, with its rect.
fn answer_texts(rt: &Runtime<App>, card: &str) -> Vec<(String, [f32; 4])> {
    let under = format!("/{card}/");
    rt.elements().into_iter().filter(|e| e.path.contains(&under)).filter_map(|e| Some((e.text.clone()?, e.rect))).collect()
}

const FULL: (f32, f32) = (1728.0, 1084.0);

/// A long answer is a preview in the margin; Read answer opens it in the document, as wide as
/// the text, with every column of its table inside the card; Close puts it back.
#[test]
fn a_long_answer_opens_in_the_document() {
    for (size, scene) in [
        (FULL, crate::sample::artifact_answer_full as fn(&mut App)),
        ((1100.0, 800.0), crate::sample::artifact_answer_full),
        (FULL, crate::sample::artifact_answer),
    ] {
        let mut rt = app(size, scene);
        assert!(rt.find("comment-q1-preview").is_some() && rt.find("comment-q1-replies").is_none(), "{size:?}: a preview");
        assert!(rect(&rt, "comment-q1")[3] < 260.0, "{size:?}: short in the margin");
        press(&mut rt, "comment-q1-read");
        assert!(rt.find("comment-q1-preview").is_none(), "{size:?}: one card, not two");
        let (card, doc) = (rect(&rt, "comment-q1"), rect(&rt, DOC_KEY));
        assert!(card[0] >= doc[0] - 0.5 && card[0] + card[2] <= doc[0] + doc[2] + 0.5, "{size:?}: in the text column");
        assert!(card[2] >= doc[2].min(crate::fullscreen::READ_W) - 1.0, "{size:?}: as wide as the text: {card:?}");
        let texts = answer_texts(&rt, "comment-q1");
        assert!(texts.iter().any(|(t, _)| t.contains("Two guests can press")), "the Why column is drawn");
        for (t, r) in texts.iter().filter(|(t, _)| !t.contains("rg --files")) {
            assert!(r[0] + r[2] <= card[0] + card[2] + 0.5, "{size:?}: {t:?} is inside the card: {r:?} in {card:?}");
        }
        press(&mut rt, "comment-q1-close");
        assert!(rt.find("comment-q1-preview").is_some(), "{size:?}: back in the margin");
    }
}

/// An answer on a passage opens right under its paragraph, before the next heading and card, and
/// the short comment on the same passage stays beside it.
#[test]
fn it_opens_under_its_passage() {
    let mut rt = app(FULL, crate::sample::artifact_answer_full);
    assert!(rt.find("comment-q2-replies").is_some(), "a short answer is whole in the margin");
    rt.update(|s, _| {
        let n = &mut s.artifacts.panel.as_mut().unwrap().notes;
        n.comments.iter_mut().find(|c| c.id == "q2").unwrap().replies[0].text = crate::sample::LONG_ANSWER.into();
    });
    settle(&mut rt);
    press(&mut rt, "comment-q2-read");
    // The draft is on the same passage, whose highlight is drawn once.
    let (_, hl) = rt.find(&highlight_key("c1")).unwrap();
    let (card, next) = (rect(&rt, "comment-q2"), rect(&rt, "decision-booking-link"));
    assert!(card[1] > hl && card[1] < hl + 60.0, "under its passage: {hl:?} {card:?}");
    assert!(next[1] >= card[1] + card[3], "the decision is below it, not under it");
    let draft = rect(&rt, "comment-c1");
    assert!(draft[0] >= card[0] + card[2], "the draft is still in the margin");
}

/// A follow-up being written stays through Close, Read answer and the other layout.
#[test]
fn an_unsent_follow_up_is_kept() {
    let mut rt = app(FULL, crate::sample::artifact_answer_open_full);
    rt.update(|s, _| s.follow_up_start("q1"));
    settle(&mut rt);
    rt.update(|s, _| s.artifacts.panel.as_mut().unwrap().notes.follow_up.as_mut().unwrap().field = TextEdit::new("And the emails?"));
    rt.update(|s, tx| s.answer_close("q1", tx));
    settle(&mut rt);
    assert_eq!(fold(panel(&rt), &panel(&rt).notes.comments[1]), Fold::Whole, "its field stays in sight");
    rt.update(|s, _| {
        s.toggle_expanded();
    });
    settle(&mut rt);
    rt.update(|s, tx| s.answer_open("q1", tx));
    settle(&mut rt);
    assert_eq!(panel(&rt).notes.follow_up.as_ref().unwrap().field.text, "And the emails?");
}

/// An answer that comes in above the line being read leaves that line where it is.
#[test]
fn an_answer_above_does_not_move_the_reader() {
    let mut rt = app((1100.0, 500.0), crate::sample::artifact_answer_open_full);
    rt.update(|_, tx| tx.scroll_to_instant(crate::fullscreen::SCROLL_KEY, 0.0, 100_000.0));
    settle(&mut rt);
    rt.update(|_, tx| tx.scroll_to_instant(crate::fullscreen::SCROLL_KEY, 0.0, 900.0));
    settle(&mut rt);
    let seen = |rt: &Runtime<App>| rect(rt, "decision-notify")[1];
    let before = seen(&rt);
    rt.update(|s, _| {
        let n = &mut s.artifacts.panel.as_mut().unwrap().notes;
        let c = n.comments.iter_mut().find(|c| c.id == "q1").unwrap();
        let more = ArtifactCommentReply { id: "q1-r2".into(), ..c.replies[0].clone() };
        c.replies.push(more);
    });
    settle(&mut rt);
    assert!(rt.find("comment-q1-reply-q1-r2").is_some());
    assert!((seen(&rt) - before).abs() < 1.0, "{before} then {}", seen(&rt));
}

/// Selecting in an open answer selects nothing of the document, and what is drawn after it still
/// maps to its place in the source.
#[test]
fn the_document_still_maps_to_its_source() {
    let rt = app(FULL, crate::sample::artifact_answer_open_full);
    let p = panel(&rt);
    let src = p.text.as_deref().unwrap();
    let segs = crate::decide::panel_segments(p);
    assert_eq!(segs[0].answer.as_deref(), Some("q1"), "at the top");
    let piece = |path: &str, text: &str| Piece { path: path.into(), range: 0..text.len(), text: text.into() };
    assert_eq!(source_range_in(src, &segs, &[piece("answer-q1/comment-q1/b0", "Guests")]), None);
    let at = source_range_in(src, &segs, &[piece("s1/b1", "Guests")]).unwrap();
    assert_eq!(at.start, src.find("Guests").unwrap());
}

/// The text is cut after the whole block a passage is in, never inside a list or a fence.
#[test]
fn blocks_are_not_cut() {
    let src = "One\ntwo.\n\n- a\n\n- b\n\n  more\n\n```\nx\n\n# y\n```\n\nLast.\n## Head\n\nEnd\n";
    let after = |q: &str| &src[block_end(src, src.find(q).unwrap() + q.len())..];
    assert!(after("One").starts_with("- a"));
    assert!(after("- a").starts_with("```\nx"));
    assert!(after("```\nx").starts_with("Last."));
    assert!(after("Last").starts_with("## Head"));
    assert_eq!(after("End").trim(), "");
}

/// Short answers stay whole in the margin; a table, code or a lot of text does not fit there.
#[test]
fn what_is_long() {
    assert!(!is_long("Yes: `slots` has it.\n\n- one\n- two"));
    for t in ["| a | b |\n|---|---|\n| c | d |", "Run:\n\n```sh\nls\n```", "- see\n\n  ```\n  x\n  ```", &"word ".repeat(80)] {
        assert!(is_long(t), "{t}");
    }
}

/// The agent publishes version 4 of the document in the panel, `edit`ed from the one shown.
fn publish(rt: &mut Runtime<App>, edit: fn(&str) -> String) {
    let p = panel(rt);
    let mut got = p.got.clone().unwrap();
    let old = p.text.clone().unwrap();
    let new = edit(&old);
    // Every edit here is above the decisions.
    for d in &mut got.version.decisions {
        d.start = d.start + new.len() - old.len();
        d.end = d.end + new.len() - old.len();
    }
    got.text = Some(new);
    got.version.version = 4;
    got.artifact.version = 4;
    let target = crate::artifacts::Target { agent_id: got.artifact.agent_id.clone(), id: got.artifact.id.clone(), version: None };
    rt.update(|s, _| {
        s.artifacts.panel.as_mut().unwrap().target = Some(target.clone());
        s.on_artifact_event("artifact.published", &target.agent_id, Some(&got.artifact));
    });
    settle(rt);
    assert_eq!(panel(rt).got.as_ref().unwrap().version.version, 3, "the page stays until the new one is here");
    assert!(rt.state.calls.borrow().iter().any(|c| c.0 == "artifact.get"));
    rt.update(|s, _| s.show_latest(target, got));
    settle(rt);
    assert_eq!(panel(rt).got.as_ref().unwrap().version.version, 4);
}

const ADDED: &str = "A new first part.\n\nIt has a few paragraphs.\n\nAnd one more.\n\n";

/// An open answer stays open when a new version arrives, says which one it was asked on, and
/// neither it nor the follow-up being written in it moves or is lost.
#[test]
fn an_open_answer_survives_a_new_version() {
    let mut rt = app((1100.0, 700.0), crate::sample::artifact_answer_open_full);
    rt.update(|s, _| {
        s.follow_up_start("q1");
        s.artifacts.panel.as_mut().unwrap().notes.follow_up.as_mut().unwrap().field = TextEdit::new("And the emails?");
    });
    settle(&mut rt);
    rt.update(|_, tx| tx.scroll_to_instant(crate::fullscreen::SCROLL_KEY, 0.0, 150.0));
    settle(&mut rt);
    let before = rect(&rt, "comment-q1-replies")[1];
    publish(&mut rt, |t| format!("{ADDED}{t}"));
    assert_eq!(fold(panel(&rt), panel(&rt).notes.comments.iter().find(|c| c.id == "q1").unwrap()), Fold::Open);
    assert_eq!(panel(&rt).notes.follow_up.as_ref().unwrap().field.text, "And the emails?");
    assert!((rect(&rt, "comment-q1-replies")[1] - before).abs() < 1.0, "{before} then {}", rect(&rt, "comment-q1-replies")[1]);
    assert!(rt.elements().iter().any(|e| e.text.as_deref() == Some("Question asked on v3")));
}

/// The line being read further down stays too, with text added above it.
#[test]
fn a_new_version_keeps_the_line_being_read() {
    let mut rt = app((1100.0, 500.0), crate::sample::artifact_answer_open_full);
    rt.update(|_, tx| tx.scroll_to_instant(crate::fullscreen::SCROLL_KEY, 0.0, 900.0));
    settle(&mut rt);
    let before = rect(&rt, "decision-notify")[1];
    publish(&mut rt, |t| format!("{ADDED}{t}"));
    assert!((rect(&rt, "decision-notify")[1] - before).abs() < 1.0, "{before} then {}", rect(&rt, "decision-notify")[1]);
}

/// In a new version an open answer is still right after its passage, at the top when the passage
/// is gone; Close opens "Earlier", where it goes, and shows it there.
#[test]
fn an_open_answer_of_another_version_closes_into_earlier() {
    let gone: fn(&str) -> String = |t| t.replace("the host shares one link", "nobody shares anything");
    for (edit, found) in [((|t| format!("{ADDED}{t}")) as fn(&str) -> String, true), (gone, false)] {
        let mut rt = app(FULL, crate::sample::artifact_answer_full);
        rt.update(|s, tx| {
            let n = &mut s.artifacts.panel.as_mut().unwrap().notes;
            n.comments.iter_mut().find(|c| c.id == "q2").unwrap().replies[0].text = crate::sample::LONG_ANSWER.into();
            s.answer_open("q2", tx);
        });
        settle(&mut rt);
        publish(&mut rt, edit);
        let p = panel(&rt);
        let src = p.text.as_deref().unwrap();
        let segs = placed(p, src, Vec::new());
        let at = segs.iter().position(|s| s.answer.as_deref() == Some("q2")).expect("open in the document");
        if found {
            let end = segs[at].range.start;
            assert!(src[..end].trim_end().ends_with("by hand."), "right after its paragraph: {:?}", &src[..end]);
        } else {
            assert_eq!((at, segs[at].range.start), (0, 0), "at the top");
        }
        assert!(!p.notes.show_earlier);
        rt.update(|_, tx| tx.scroll_into_view("comment-q2-close-end"));
        settle(&mut rt);
        press(&mut rt, "comment-q2-close-end");
        assert!(panel(&rt).notes.show_earlier && rt.find("comment-q2-close").is_none());
        let (card, view) = (rect(&rt, "comment-q2"), rect(&rt, crate::fullscreen::SCROLL_KEY));
        assert!(card[1] < view[1] + view[3] && card[1] + card[3] > view[1], "in sight: {card:?} in {view:?}");
        // As wide as the document and its margin: nothing of its table is cut off.
        assert!(rt.find("comment-q2-preview").is_none() && card[2] > crate::fullscreen::READ_W);
        for (t, r) in answer_texts(&rt, "comment-q2") {
            assert!(r[0] + r[2] <= card[0] + card[2] + 0.5, "{t:?} is inside the card");
        }
    }
}

/// A follow-up being written beside the document goes with its card under "Earlier", in sight.
#[test]
fn a_follow_up_survives_a_new_version() {
    let mut rt = app(FULL, crate::sample::artifact_answer_full);
    rt.update(|s, _| {
        s.follow_up_start("q2");
        s.artifacts.panel.as_mut().unwrap().notes.follow_up.as_mut().unwrap().field = TextEdit::new("And two hosts?");
    });
    settle(&mut rt);
    publish(&mut rt, |t| format!("{ADDED}{t}"));
    let n = &panel(&rt).notes;
    assert!(n.show_earlier && n.follow_up.as_ref().is_some_and(|f| f.field.text == "And two hosts?"));
}

/// So does a comment being written, on its passage in the new text.
#[test]
fn a_comment_being_written_follows_its_passage() {
    let mut rt = app(FULL, crate::sample::artifact_answer_full);
    let q = "the host shares one link";
    rt.update(|s, _| {
        let n = &mut s.artifacts.panel.as_mut().unwrap().notes;
        let at = crate::sample::DECISIONS_DOC.find(q).unwrap();
        let anchor = Some(anchor_at(crate::sample::DECISIONS_DOC, at..at + q.len(), q));
        n.composer = Some(Composer { version: 3, anchor, field: TextEdit::new("Say which"), ..Default::default() });
    });
    settle(&mut rt);
    publish(&mut rt, |t| format!("{ADDED}{t}"));
    let p = panel(&rt);
    let c = p.notes.composer.as_ref().expect("still being written");
    let at = c.anchor.as_ref().unwrap().start;
    assert_eq!((c.field.text.as_str(), c.version, p.text.as_ref().unwrap()[at..].starts_with(q)), ("Say which", 4, true));
}
