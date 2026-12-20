use super::*;
use rune::{Env, Runtime};

/// A document with every kind of block the panel draws text for.
const DOC: &str = "## Summary\n\nThe *submit* click raced the `iframe` here &amp; [link](https://x.dev).\n\n```mermaid\nsequenceDiagram\n    A->>B: x\n```\n\n## Fix\n\n### Steps\n\n- Wait for the **load** event.\n- Retry once.\n  - nested item\n\n> quoted line\n> second\n\n| a | b |\n|---|---|\n| c1 | d1 |\n\n```js\nlet x = 1;\n```\n\n```diff\n-a\n+b\n```\n\n1. one\n2. two\n   > deep `q` [l](https://y.dev)\n\n- [x] done\n\n![alt text](x.png)\n\n```mermaid\nnot a diagram\n```\n\n---\n\nend *em* **strong** ~~del~~\n";

struct Doc {
    sel: Option<ArtifactCommentAnchor>,
}

fn doc_view(_: &Doc, _: &mut rune::Cx<Doc>) -> El {
    let k = Kit::neutral(true);
    col().key("root").child(
        col()
            .key(DOC_KEY)
            .on_selection_change(|s: &mut Doc, ch, _| s.sel = ch.selection().and_then(|sel| selection_anchor(DOC, &[], sel)))
            .child(rune_kit::Markdown::new(DOC).on_link(|_: &mut Doc, _| {}).selectable(true).build(&k)),
    )
}

fn frames<S: 'static>(rt: &mut Runtime<S>) {
    for _ in 0..3 {
        rt.frame(1.0 / 60.0);
    }
}

/// [`slots`] names the texts Rune draws: every selectable text of the rendered document is a
/// slot with that path and text, and every slot is drawn.
#[test]
fn slots_are_the_drawn_texts() {
    let mut rt = Runtime::new(Doc { sel: None }, doc_view, (800.0, 1400.0), Env::new(true, 1.0));
    frames(&mut rt);
    let marker = format!("{DOC_KEY}/");
    let drawn: Vec<(String, String)> = rt
        .elements()
        .into_iter()
        .filter_map(|e| {
            let at = e.path.find(&marker)?;
            let rel = e.path[at + marker.len()..].to_string();
            // `#0/b3` → `b3`: the Markdown's own root column.
            let rel = rel.strip_prefix("#0/").map(str::to_string).unwrap_or(rel);
            Some((rel, e.text.clone()?))
        })
        .collect();
    let all = slots(DOC);
    assert!(all.len() > 15, "{all:?}");
    for s in &all {
        assert!(drawn.iter().any(|(p, t)| p == &s.path && visible(t) == visible(&s.drawn)), "slot {s:?} is not drawn; drawn: {drawn:#?}");
    }
    let r = Rendered::new(DOC);
    let texts: Vec<&str> = r.texts().collect();
    for s in &all {
        let vis = visible(&s.drawn);
        assert_eq!(texts[s.block].get(s.base..s.base + vis.len()), Some(vis.as_str()), "{s:?}");
    }
}

fn select(rt: &mut Runtime<Doc>, key: &str, range: Range<usize>) -> ArtifactCommentAnchor {
    let key = format!("root/{DOC_KEY}/#0/{key}");
    rt.update(move |_, tx| tx.select_text(key.clone(), range.clone()));
    frames(rt);
    rt.state.sel.clone().expect("a selection")
}

/// A selection in the rendered document becomes the markdown source it covers.
#[test]
fn a_selection_maps_to_its_source() {
    let mut rt = Runtime::new(Doc { sel: None }, doc_view, (800.0, 1400.0), Env::new(true, 1.0));
    frames(&mut rt);
    // "submit click" in "The submit click raced …": the source keeps the emphasis.
    let a = select(&mut rt, "b1", 4..16);
    assert_eq!(a.quote, "*submit* click");
    assert_eq!(&DOC[a.start..a.start + a.quote.len()], a.quote);
    assert_eq!(a.line, 3);
    assert_eq!(a.headings, ["Summary"]);
    assert_eq!(a.text.as_deref(), Some("submit click"));
    assert!(a.prefix.ends_with("The "), "{:?}", a.prefix);
    assert!(a.suffix.starts_with(" raced"), "{:?}", a.suffix);

    // Across inline code: the drawn text pads and isolates it; the quote is its source.
    let drawn = rt.elements().into_iter().find(|e| e.path.ends_with(&format!("{DOC_KEY}/#0/b1"))).and_then(|e| e.text).unwrap();
    let from = drawn.find("raced").unwrap();
    let to = drawn.find(" here").unwrap();
    let a = select(&mut rt, "b1", from..to);
    assert_eq!(a.quote, "raced the `iframe`");
    assert_eq!(a.text.as_deref(), Some("raced the iframe"));
    // Text after the code: offsets in the drawn text are past its marks.
    let at = drawn.find("here").unwrap();
    assert_eq!(select(&mut rt, "b1", at..at + 4).quote, "here");

    // A nested list item, under two headings.
    let a = select(&mut rt, "b5/i1/#1/b1/i0/#1/b0", 0..6);
    assert_eq!(a.quote, "nested");
    assert_eq!(a.headings, ["Fix", "Steps"]);
    assert_eq!(a.line, DOC[..DOC.find("nested").unwrap()].matches('\n').count() as u32 + 1);

    // A table cell and a code block.
    assert_eq!(select(&mut rt, "b7/r0/c0/#0", 0..2).quote, "c1");
    assert_eq!(select(&mut rt, "b8/#0", 4..5).quote, "x");
}

/// Pieces of several texts (a drag across blocks) cover the source from the first to the last.
#[test]
fn a_selection_across_blocks_covers_them() {
    let pieces = [Piece { path: "b0".into(), range: 0..7, text: "Summary".into() }, Piece { path: "b1".into(), range: 0..3, text: "The".into() }];
    let r = source_range(DOC, &pieces).unwrap();
    assert_eq!(&DOC[r], "Summary\n\nThe");
    // A path the parse has no text for falls back to the text.
    let r = source_range(DOC, &[Piece { path: "zz9".into(), range: 0..4, text: "load".into() }]).unwrap();
    assert_eq!(&DOC[r], "load");
    assert_eq!(source_range(DOC, &[Piece { path: "zz9".into(), range: 0..4, text: "nowhere".into() }]), None);
    assert_eq!(source_range(DOC, &[]), None);
}

fn anchor(src: &str, quote: &str) -> ArtifactCommentAnchor {
    let at = src.find(quote).unwrap();
    anchor_at(src, at..at + quote.len(), quote)
}

/// An anchor finds its passage again in a version with unrelated edits.
#[test]
fn anchors_survive_unrelated_edits() {
    let v1 = "# Plan\n\nWe ship on Friday.\n\n## Risks\n\nThe cache may go stale.\n";
    let a = anchor(v1, "cache may go stale");
    assert_eq!(a.headings, ["Plan", "Risks"]);
    let v2 = "# Plan\n\nA new intro paragraph that moves everything down.\n\nWe ship on Monday.\n\n## Risks\n\nThe cache may go stale.\n\n## More\n";
    let r = resolve(&a, v2).unwrap();
    assert_eq!(&v2[r.clone()], "cache may go stale");
    assert!(r.start > a.start);
}

/// Of several copies of the quote, the one whose context matches.
#[test]
fn anchors_pick_the_copy_by_context() {
    let v1 = "- retry: once\n- timeout: once\n";
    let a = anchor(&v1[v1.find("timeout").unwrap()..], "once");
    let a = ArtifactCommentAnchor { start: v1.rfind("once").unwrap(), prefix: "- timeout: ".into(), ..a };
    let v2 = "intro\n- timeout: once\n- retry: once\n";
    let r = resolve(&a, v2).unwrap();
    assert_eq!(&v2[..r.start], "intro\n- timeout: ");
}

/// A quote that is gone resolves to nothing: no highlight, and the list says so.
#[test]
fn a_missing_quote_is_handled() {
    let a = anchor("Keep the cache warm.\n", "cache warm");
    assert_eq!(resolve(&a, "Everything changed.\n"), None);
    assert_eq!(resolve(&ArtifactCommentAnchor::default(), "x"), None);
    let c = ArtifactComment { id: "c1".into(), version: 1, anchor: Some(a), text: "?".into(), ..Default::default() };
    assert_eq!(located(&c, 2, "Everything changed.\n"), None);
    assert_eq!(place(&c, 2, false), "on v1 · line 1 · not found in v2");
}

#[test]
fn headings_skip_code_fences() {
    let src = "intro\n# A\n\n```\n# not a heading\n```\n\n## B\n\ntext\n";
    assert_eq!(headings_at(src, src.find("text").unwrap()), ["A", "B"]);
    assert_eq!(headings_at(src, src.find("not").unwrap()), ["A"]);
    assert!(headings_at(src, 0).is_empty());
}

#[test]
fn context_is_about_fifty_characters() {
    let src = format!("{}QUOTE{}", "a".repeat(80), "b".repeat(80));
    let a = anchor(&src, "QUOTE");
    assert_eq!(a.prefix.len(), 50);
    assert_eq!(a.suffix.len(), 50);
    assert_eq!(a.start, 80);
}

/// The anchor serializes as helmd's `ArtifactCommentAnchor`.
#[test]
fn anchors_serialize_for_helmd() {
    let a = anchor("# T\n\nhello world\n", "world");
    let v = serde_json::to_value(&a).unwrap();
    assert_eq!(v["quote"], "world");
    assert_eq!(v["start"], 11);
    assert_eq!(v["line"], 3);
    assert_eq!(v["headings"], json!(["T"]));
    let none = serde_json::to_value(anchor("hello world", "world")).unwrap();
    assert!(none.get("headings").is_none());
}

// ---------------------------------------------------------------- the panel

fn app() -> Runtime<App> {
    let mut s = App::default();
    crate::sample::artifact(&mut s);
    s.artifacts.panel.as_mut().unwrap().notes.loaded = true;
    let mut rt = Runtime::new(s, crate::view::view, (1400.0, 900.0), Env::new(true, 1.0));
    for i in 0..6 {
        rt.frame(if i == 0 { 0.0 } else { 0.5 });
    }
    rt
}

fn notes(rt: &Runtime<App>) -> &Notes {
    &rt.state.artifacts.panel.as_ref().unwrap().notes
}

/// Frames long enough for the panel's growth animations to finish.
fn settle(rt: &mut Runtime<App>) {
    for _ in 0..6 {
        rt.frame(0.5);
    }
}

fn press(rt: &mut Runtime<App>, key: &str) {
    settle(rt);
    let (x, y) = rt.find(key).unwrap_or_else(|| panic!("no {key}"));
    rt.pointer_move(x, y);
    rt.frame(1.0 / 60.0);
    rt.pointer_down(x, y);
    rt.pointer_up(x, y);
    settle(rt);
}

/// Select, comment, edit, delete and send, as the user does in the panel.
#[test]
fn the_panel_comments_on_a_selection() {
    let mut rt = app();
    assert!(rt.find("comment-note").is_some(), "a note on the whole document, with nothing selected");
    assert!(rt.find("comments-send").is_none(), "nothing to send");

    // Select "submit click" in the first paragraph: the bar offers "Comment".
    rt.update(|_, tx| tx.select_text(format!("{DOC_KEY}/b1"), 4..16));
    frames(&mut rt);
    let sel = notes(&rt).selection.clone().expect("the selection is kept");
    assert_eq!(sel.quote, "submit click");
    assert_eq!(sel.headings, ["Summary"]);
    press(&mut rt, "comment-start");
    let composer = notes(&rt).composer.clone().expect("the composer opens");
    assert_eq!(composer.anchor.as_ref().map(|a| a.quote.as_str()), Some("submit click"));
    assert_eq!(composer.version, 3);
    assert!(rt.find("comment-hl-new").is_some(), "the passage is highlighted while commenting");

    rt.paste("Which click? Name the test.");
    frames(&mut rt);
    press(&mut rt, "comment-add");
    let n = notes(&rt);
    assert!(n.composer.is_none());
    assert_eq!(n.comments.len(), 1);
    let c = n.comments[0].clone();
    assert_eq!((c.text.as_str(), c.version, c.sent_at.is_none()), ("Which click? Name the test.", 3, true));
    assert!(rt.find(&highlight_key(&c.id)).is_some(), "the comment's passage is highlighted");
    assert!(rt.find("comments-send").is_some());

    // A note on the whole document.
    rt.update(|s, tx| s.comment_start(tx));
    frames(&mut rt);
    assert!(notes(&rt).composer.as_ref().unwrap().anchor.is_none());
    rt.paste("Add a reproduction section.");
    frames(&mut rt);
    rt.update(|s, _| s.comment_submit());
    frames(&mut rt);
    assert_eq!(notes(&rt).drafts().count(), 2);
    assert!(rt.find("comments-send").is_some());

    // Edit the first.
    press(&mut rt, &format!("comment-{}-edit", c.id));
    assert_eq!(notes(&rt).composer.as_ref().unwrap().editing.as_deref(), Some(c.id.as_str()));
    rt.update(|s, _| {
        let f = &mut s.artifacts.panel.as_mut().unwrap().notes.composer.as_mut().unwrap().field;
        *f = TextEdit::new("Which click? Name the failing test.");
    });
    rt.update(|s, _| s.comment_submit());
    frames(&mut rt);
    let n = notes(&rt);
    assert_eq!(n.comments.len(), 2);
    assert_eq!(n.comments[0].text, "Which click? Name the failing test.");
    assert_eq!(n.comments[0].id, c.id);

    // Delete the note.
    let note = n.comments[1].id.clone();
    press(&mut rt, &format!("comment-{note}-delete"));
    assert_eq!(notes(&rt).comments.len(), 1);

    // Send: helmd marks them sent; they grey out with the time and leave the drafts.
    rt.update(|s, _| s.comments_send());
    // Not connected (no helmd in tests): nothing is sent.
    assert!(notes(&rt).sending);
    let mut sent = notes(&rt).comments[0].clone();
    sent.sent_at = Some("2026-11-24T18:02:00Z".into());
    let result = ArtifactSendCommentsResult {
        sent: vec![sent],
        to: crate::protocol::ArtifactCommentTarget { thread_id: "board-3".into(), agent_id: "board".into(), fallback_from: None },
        delivery: "queued".into(),
        ..Default::default()
    };
    rt.update(move |s, _| s.on_comments_sent("board", "checkout-flake", result.clone()));
    frames(&mut rt);
    let n = notes(&rt);
    assert!(!n.sending);
    assert_eq!(n.drafts().count(), 0);
    assert!(n.sent_note.as_ref().unwrap().text.contains("busy"), "{:?}", n.sent_note);
    assert!(rt.find("comments-send").is_none());
    assert!(rt.find(&format!("comment-{}-sent", c.id)).is_none(), "sent comments wait, folded");
    press(&mut rt, "comments-earlier-toggle");
    assert!(rt.find(&format!("comment-{}-sent", c.id)).is_some(), "sent comments show when");
    assert!(rt.find(&format!("comment-{}-text", c.id)).is_none(), "their text opens nothing");
    assert!(rt.find(&format!("comment-{}-edit", c.id)).is_none(), "and can no longer change");
}

fn wide_app() -> Runtime<App> {
    let mut s = App::default();
    crate::sample::artifact_comments(&mut s);
    s.inspector.set_width(720.0);
    let p = s.artifacts.panel.as_mut().unwrap();
    p.notes.composer = None;
    let mut rt = Runtime::new(s, crate::view::view, (1600.0, 1100.0), Env::new(true, 1.0));
    settle(&mut rt);
    rt
}

/// A wide panel puts the cards in a margin beside the document, each level with its passage;
/// a narrow one lists them under it.
#[test]
fn wide_panels_show_comments_in_the_margin() {
    let rt = wide_app();
    assert!(rt.find(MARGIN_KEY).is_some(), "the margin is there");
    let (doc_x, _) = rt.find(DOC_KEY).unwrap();
    let (card_x, card_y) = rt.find("comment-c2").unwrap();
    let (_, hl_y) = rt.find(&highlight_key("c2")).unwrap();
    assert!(card_x > doc_x, "the card is beside the document");
    assert!((card_y - hl_y).abs() < 60.0, "the card is level with its passage: {card_y} vs {hl_y}");

    let mut rt = app();
    rt.update(|s, tx| s.comment_note(tx));
    frames(&mut rt);
    assert!(rt.find(MARGIN_KEY).is_none(), "a narrow panel has no margin");
}

/// Pressing a draft's text opens it for editing, prefilled with Save; Save keeps it, edited, on
/// the same passage; Escape leaves it as it was.
#[test]
fn a_drafts_text_opens_it_for_editing() {
    let mut rt = wide_app();
    let before = notes(&rt).comments.iter().find(|c| c.id == "c2").cloned().unwrap();
    press(&mut rt, "comment-c2-text");
    let composer = notes(&rt).composer.clone().expect("the composer opens");
    assert_eq!(composer.editing.as_deref(), Some("c2"));
    assert_eq!(composer.field.text, before.text, "prefilled");
    assert!(rt.find("comment-c2-edit").is_none(), "the card holds the composer");
    assert!(rt.find(INPUT_KEY).is_some() && rt.find("comment-add").is_some());

    // Escape: nothing changes.
    rt.key(rune::KeyEvent { key: rune::Key::Escape, mods: Default::default() });
    frames(&mut rt);
    assert!(notes(&rt).composer.is_none());
    assert_eq!(notes(&rt).comments.iter().find(|c| c.id == "c2").unwrap().text, before.text);

    // Edit and save.
    press(&mut rt, "comment-c2-edit");
    rt.update(|s, _| {
        let f = &mut s.artifacts.panel.as_mut().unwrap().notes.composer.as_mut().unwrap().field;
        *f = TextEdit::new("Retry only when no POST went out.");
    });
    frames(&mut rt);
    press(&mut rt, "comment-add");
    let after = notes(&rt).comments.iter().find(|c| c.id == "c2").cloned().unwrap();
    assert_eq!(after.text, "Retry only when no POST went out.");
    assert_eq!((after.anchor, after.version, after.sent_at), (before.anchor, before.version, None), "same passage, still a draft");
    assert!(rt.find(&highlight_key("c2")).is_some(), "still highlighted");
    assert!(rt.find("comment-c2-edit").is_some());
}

/// Pressing a highlighted passage makes its comment the current one.
#[test]
fn pressing_a_passage_focuses_its_card() {
    let mut rt = wide_app();
    assert_ne!(notes(&rt).current.as_deref(), Some("c2"));
    press(&mut rt, &highlight_key("c2"));
    assert_eq!(notes(&rt).current.as_deref(), Some("c2"));
}

/// Margin cards keep their passage's level unless the one above pushes them down; the card
/// being written stays level when the ones above can make room.
#[test]
fn margin_cards_stack() {
    assert_eq!(stack(&[10.0, 200.0], &[50.0, 50.0], 0.0, None), [10.0, 200.0]);
    assert_eq!(stack(&[10.0, 20.0], &[50.0, 50.0], 0.0, None), [10.0, 68.0]);
    assert_eq!(stack(&[100.0, 120.0], &[50.0, 50.0], 0.0, Some(1)), [62.0, 120.0]);
    assert_eq!(stack(&[10.0, 20.0], &[50.0, 50.0], 0.0, Some(1)), [10.0, 68.0], "no room above");
    assert_eq!(stack(&[0.0], &[50.0], 40.0, None), [40.0], "under the notes");
}

/// Escape closes the composer; an empty comment is not added.
#[test]
fn the_composer_cancels_and_needs_text() {
    let mut rt = app();
    press(&mut rt, "comment-note");
    assert!(notes(&rt).composer.is_some());
    rt.update(|s, _| s.comment_submit());
    assert!(notes(&rt).comments.is_empty() && notes(&rt).composer.is_some());
    press(&mut rt, "comment-cancel");
    assert!(notes(&rt).composer.is_none());
}

/// Comments of an older version stay "on v1"; a sent one there is not highlighted.
#[test]
fn old_comments_stay_on_their_version() {
    let mut s = App::default();
    crate::sample::artifact_comments(&mut s);
    let mut rt = Runtime::new(s, crate::view::view, (1400.0, 900.0), Env::new(true, 1.0));
    frames(&mut rt);
    assert!(rt.find(&highlight_key("c2")).is_some() && rt.find("comment-hl-new").is_some());
    assert!(rt.find(&highlight_key("c1")).is_none(), "sent on v2: not drawn on v3");
    let p = rt.state.artifacts.panel.as_ref().unwrap();
    assert_eq!(place(&p.notes.comments[0], 3, true), "on v2 · Summary · line 3");
}

/// Where the comments went, as the panel says it.
#[test]
fn the_sent_note_names_the_thread_or_the_agent() {
    let mut s = App::default();
    crate::sample::artifact(&mut s);
    let to = |fallback: Option<&str>| crate::protocol::ArtifactCommentTarget {
        thread_id: "board-agent".into(),
        agent_id: "board".into(),
        fallback_from: fallback.map(str::to_string),
    };
    let r = ArtifactSendCommentsResult { sent: vec![ArtifactComment::default(); 2], to: to(None), delivery: "started".into(), ..Default::default() };
    assert!(sent_note(&s, &r).starts_with("Sent 2 comments to "), "{}", sent_note(&s, &r));
    let r = ArtifactSendCommentsResult {
        sent: vec![ArtifactComment::default()],
        to: to(Some("board-3")),
        delivery: "started".into(),
        ..Default::default()
    };
    let note = sent_note(&s, &r);
    assert!(note.starts_with("Sent 1 comment to the agent"), "{note}");
    assert!(note.contains("archived or gone"), "{note}");
}

/// The reply of `artifact.sendComments` reads as helmd writes it.
#[test]
fn the_send_result_parses() {
    let v = json!({
        "sent": [{ "id": "c1", "version": 2, "text": "x", "createdAt": "t", "updatedAt": "t", "sentAt": "2026-11-24T18:02:00Z",
                   "sentTo": { "threadId": "board-agent", "agentId": "board", "fallbackFrom": "board-3" },
                   "anchor": { "quote": "q", "prefix": "", "suffix": "", "start": 4, "line": 2, "headings": ["A"] } }],
        "to": { "threadId": "board-agent", "agentId": "board", "fallbackFrom": "board-3" },
        "delivery": "queued",
        "messageId": "m",
    });
    let r: ArtifactSendCommentsResult = serde_json::from_value(v).unwrap();
    assert_eq!(r.to.fallback_from.as_deref(), Some("board-3"));
    assert_eq!(r.sent[0].anchor.as_ref().unwrap().headings, ["A"]);
}

// ---------------------------------------------------------------- questions

fn question_app() -> Runtime<App> {
    let mut s = App::default();
    crate::sample::artifact_question(&mut s);
    let mut rt = Runtime::new(s, crate::view::view, (1600.0, 1100.0), Env::new(true, 1.0));
    settle(&mut rt);
    rt
}

/// A text ending in "?" asks unless the user picks Comment; the composer says what it does.
#[test]
fn the_composer_asks_or_comments() {
    let mut rt = app();
    press(&mut rt, "comment-note");
    assert!(rt.find("comment-kind").is_some(), "Comment / Ask");
    rt.paste("Why the load event?");
    frames(&mut rt);
    assert!(notes(&rt).composer.as_ref().unwrap().asks(), "a question mark asks");
    rt.update(|s, _| s.comment_ask(false));
    assert!(!notes(&rt).composer.as_ref().unwrap().asks(), "the user's pick wins");
    rt.update(|s, _| s.comment_ask(true));
    rt.update(|s, _| s.comment_submit());
    frames(&mut rt);
    let n = notes(&rt);
    let q = n.comments[0].clone();
    assert!(q.is_question() && q.sent_at.is_none(), "kept as a question (not connected: not sent)");
    assert_eq!(n.drafts().count(), 1);
    assert!(rt.find(&format!("comment-{}-ask", q.id)).is_some(), "an unsent question offers Ask");

    let mut c = Composer { field: TextEdit::new("Add a section."), ..Default::default() };
    assert!(!c.asks());
    c.field = TextEdit::new("Is this right?  ");
    assert!(c.asks());
}

/// Answers and follow-ups show under the question, oldest first; a question whose last word is
/// the user's waits.
#[test]
fn a_question_shows_its_answers() {
    let rt = question_app();
    for key in ["comment-q1-replies", "comment-q1-reply-r1", "comment-q1-reply-r2", "comment-q1-reply-r3", "comment-q1-unread"] {
        assert!(rt.find(key).is_some(), "{key}");
    }
    let (_, y1) = rt.find("comment-q1-reply-r1").unwrap();
    let (_, y3) = rt.find("comment-q1-reply-r3").unwrap();
    assert!(y1 < y3, "oldest first");
    assert!(rt.find("comment-q1-waiting").is_none(), "answered");
    let n = notes(&rt);
    let q2 = n.comments.iter().find(|c| c.id == "q2").unwrap();
    assert!(waiting(q2));
    assert!(!waiting(n.comments.iter().find(|c| c.id == "q1").unwrap()));
    assert!(!waiting(n.comments.iter().find(|c| c.id == "c3").unwrap()), "a comment never waits");
}

/// Follow up: the text shows under the question at once and it waits; an answer arriving as an
/// `artifact.comment` event replaces it with the stored exchange and marks the card.
#[test]
fn a_follow_up_waits_for_its_answer() {
    let mut rt = question_app();
    press(&mut rt, "comment-q1");
    assert!(notes(&rt).unread.is_empty(), "pressing the card reads the answer");
    press(&mut rt, "comment-q1-follow");
    assert!(rt.find(FOLLOW_INPUT_KEY).is_some());
    rt.paste("Who sets data-ready?");
    frames(&mut rt);
    rt.update(|s, _| s.follow_up_send());
    frames(&mut rt);
    let q = notes(&rt).comments.iter().find(|c| c.id == "q1").cloned().unwrap();
    assert_eq!(q.replies.last().map(|r| (r.id.as_str(), r.text.as_str())), Some(("pending", "Who sets data-ready?")));
    assert!(waiting(&q) && rt.find("comment-q1-waiting").is_some());

    // helmd stores it and the thread answers.
    let mut stored = q.clone();
    stored.replies.pop();
    for (id, author, text) in [("r4", "user", "Who sets data-ready?"), ("r5", "board-3", "The form, once the token is in.")] {
        stored.replies.push(ArtifactCommentReply {
            id: id.into(),
            author: author.into(),
            text: text.into(),
            at: "2026-11-24T18:40:00Z".into(),
            ..Default::default()
        });
    }
    rt.update(|s, _| s.artifacts.panel.as_mut().unwrap().notes.current = None);
    let event: HelmEvent = serde_json::from_value(json!({
        "seq": 9, "time": "2026-11-24T18:40:00Z", "type": "artifact.comment", "agentId": "board", "artifactId": "checkout-flake",
        "threadId": "board-3", "comment": {
            "id": "q1", "version": 3, "kind": "question", "text": stored.text, "createdAt": stored.created_at, "updatedAt": stored.updated_at,
            "sentAt": stored.sent_at, "sentTo": { "threadId": "board-3", "agentId": "board" },
            "replies": stored.replies.iter().map(|r| json!({ "id": r.id, "author": r.author, "text": r.text, "at": r.at })).collect::<Vec<_>>(),
        },
    }))
    .unwrap();
    rt.update(move |s, _| s.on_artifact_comment(&event));
    settle(&mut rt);
    let n = notes(&rt);
    let q = n.comments.iter().find(|c| c.id == "q1").unwrap();
    assert_eq!(q.replies.iter().map(|r| r.id.as_str()).collect::<Vec<_>>(), ["r1", "r2", "r3", "r4", "r5"]);
    assert!(!waiting(q));
    assert_eq!(n.unread, ["q1"]);
    assert!(rt.find("comment-q1-reply-r5").is_some() && rt.find("comment-q1-unread").is_some());
}

/// The send button and the sent note count comments and questions apart.
#[test]
fn counts_name_comments_and_questions() {
    let c = |kind: Option<&str>| ArtifactComment { kind: kind.map(str::to_string), ..Default::default() };
    assert_eq!(counted([c(None), c(Some("comment"))].iter()), "2 comments");
    assert_eq!(counted([c(Some("question"))].iter()), "1 question");
    assert_eq!(counted([c(None), c(Some("question")), c(Some("question"))].iter()), "1 comment and 2 questions");
}

// ---------------------------------------------------------------- proposed changes

/// Run the oldest call the app made without a client with `reply`; its method and params.
fn answer_call(rt: &mut Runtime<App>, reply: crate::client::Reply) -> (String, serde_json::Value) {
    let (method, params, done) = rt.state.calls.borrow_mut().remove(0);
    rt.update(move |s, tx| done(s, tx, reply));
    settle(rt);
    (method, params)
}

fn question(rt: &Runtime<App>) -> ArtifactComment {
    notes(rt).comments.iter().find(|c| c.id == "q1").cloned().unwrap()
}

/// The answer's proposed change shows under it with Accept, Edit and Dismiss; Accept asks helmd
/// for a draft on the question's passage, which then waits in the drafts and goes with Send.
#[test]
fn accepting_a_proposal_adds_a_draft_sent_with_the_next_send() {
    let mut rt = question_app();
    for key in ["comment-q1-proposal-r3", "comment-q1-proposal-r3-accept", "comment-q1-proposal-r3-edit", "comment-q1-proposal-r3-dismiss"] {
        assert!(rt.find(key).is_some(), "{key}");
    }
    let drafts_before = notes(&rt).drafts().count();
    rt.update(|s, _| s.proposal_resolve("q1", "r3", true));
    rt.update(|s, _| s.proposal_resolve("q1", "r3", true));
    assert_eq!(rt.state.calls.borrow().len(), 1, "one accept at a time");
    // helmd's answer: the question with its proposal accepted, and the draft.
    let q = question(&rt);
    let mut stored = q.clone();
    let pr = stored.replies[2].proposal.as_mut().unwrap();
    pr.state = Some("accepted".into());
    pr.comment_id = Some("q1-r3".into());
    let reply = json!({
        "comment": {
            "id": "q1", "version": 3, "kind": "question", "text": q.text, "createdAt": q.created_at, "updatedAt": q.updated_at,
            "sentAt": q.sent_at, "anchor": q.anchor,
            "replies": stored.replies.iter().map(|r| {
                let mut v = json!({ "id": r.id, "author": r.author, "text": r.text, "at": r.at });
                if let Some(p) = &r.proposal {
                    v["proposal"] = json!({ "text": p.text, "state": p.state, "commentId": p.comment_id });
                }
                v
            }).collect::<Vec<_>>(),
        },
        "draft": { "id": "q1-r3", "version": 3, "text": stored.replies[2].proposal.as_ref().unwrap().text, "anchor": q.anchor,
                   "createdAt": "t", "updatedAt": "t", "proposedIn": { "commentId": "q1", "replyId": "r3" } },
    });
    let (method, params) = answer_call(&mut rt, Ok(reply));
    assert_eq!(method, "artifact.resolveProposal");
    assert_eq!(params["action"], "accept");
    assert_eq!((params["commentId"].as_str(), params["replyId"].as_str()), (Some("q1"), Some("r3")));
    assert!(params.get("text").is_none() && params.get("note").is_none(), "accepted as written");
    let n = notes(&rt);
    assert_eq!(n.drafts().count(), drafts_before + 1);
    let draft = n.comments.iter().find(|c| c.id == "q1-r3").unwrap();
    assert_eq!(draft.anchor, q.anchor, "on the question's passage");
    assert!(draft.sent_at.is_none() && !draft.is_question());
    assert!(rt.find("comment-q1-proposal-r3-accept").is_none(), "no more buttons");
    assert!(rt.find("comment-q1-proposal-r3-state").is_some(), "Accepted · in your drafts");
    assert!(rt.find("comment-q1-r3-tag").is_some(), "the draft says where it came from");

    // Send: the draft goes with the others, in one artifact.sendComments.
    rt.update(|s, _| s.comments_send());
    let (method, params) = answer_call(&mut rt, Err(crate::client::RpcError { code: -1, message: "offline".into() }));
    assert_eq!(method, "artifact.sendComments");
    let ids: Vec<&str> = params["commentIds"].as_array().unwrap().iter().filter_map(|v| v.as_str()).collect();
    assert!(ids.contains(&"q1-r3"), "{ids:?}");
}

/// Dismiss resolves the proposal (no draft); Edit sends the edited text and the note.
#[test]
fn a_proposal_dismisses_or_is_edited_first() {
    let mut rt = question_app();
    rt.update(|s, _| s.proposal_edit_start("q1", "r3"));
    settle(&mut rt);
    assert!(rt.find(PROPOSAL_INPUT_KEY).is_some() && rt.find(PROPOSAL_NOTE_KEY).is_some());
    rt.update(|s, _| {
        let e = s.artifacts.panel.as_mut().unwrap().notes.proposal_edit.as_mut().unwrap();
        e.field = TextEdit::new("Set data-ready on the form.");
        e.note = TextEdit::new("Keep the load wait as a fallback.");
    });
    rt.update(|s, _| s.proposal_resolve("q1", "r3", true));
    let (_, params) = answer_call(&mut rt, Err(crate::client::RpcError { code: -1, message: "nope".into() }));
    assert_eq!(params["text"], "Set data-ready on the form.");
    assert_eq!(params["note"], "Keep the load wait as a fallback.");
    assert!(notes(&rt).proposal_edit.is_some(), "a refusal keeps the edit");
    assert_eq!(notes(&rt).error.as_deref(), Some("nope"));

    rt.update(|s, _| s.proposal_edit_cancel());
    rt.update(|s, _| s.proposal_resolve("q1", "r3", false));
    let q = question(&rt);
    let mut replies: Vec<serde_json::Value> =
        q.replies.iter().map(|r| json!({ "id": r.id, "author": r.author, "text": r.text, "at": r.at })).collect();
    replies[2]["proposal"] = json!({ "text": "x", "state": "dismissed", "resolvedAt": "t" });
    let reply = json!({ "comment": { "id": "q1", "version": 3, "kind": "question", "text": q.text, "createdAt": "t", "updatedAt": "t",
                                     "sentAt": q.sent_at, "anchor": q.anchor, "replies": replies } });
    let drafts = notes(&rt).drafts().count();
    let (_, params) = answer_call(&mut rt, Ok(reply));
    assert_eq!(params["action"], "dismiss");
    assert_eq!(notes(&rt).drafts().count(), drafts, "no draft");
    assert_eq!(question(&rt).replies[2].proposal.as_ref().unwrap().state.as_deref(), Some("dismissed"));
    assert!(rt.find("comment-q1-proposal-r3-dismiss").is_none());
    assert!(rt.find("comment-q1-proposal-r3-state").is_some(), "Dismissed");
}

/// Replies from before proposals (no `proposal`) parse and show no box.
#[test]
fn old_replies_propose_nothing() {
    let c: ArtifactComment = serde_json::from_value(json!({
        "id": "q", "version": 1, "text": "Why?", "createdAt": "t", "updatedAt": "t", "kind": "question", "sentAt": "t",
        "replies": [{ "id": "r1", "author": "board-3", "text": "Because.", "at": "t" }],
    }))
    .unwrap();
    assert!(c.replies[0].proposal.is_none() && c.proposed_in.is_none());
    let rt = question_app();
    assert!(rt.find("comment-q1-proposal-r1").is_none(), "r1 proposes nothing");
}

// ---------------------------------------------------------------- diagram nodes

fn node_app() -> Runtime<App> {
    let mut s = App::default();
    crate::sample::artifact_node_comment(&mut s);
    // Nothing drafted or open: the test clicks.
    let n = &mut s.artifacts.panel.as_mut().unwrap().notes;
    n.comments.clear();
    n.composer = None;
    let mut rt = Runtime::new(s, crate::view::view, (1600.0, 1100.0), Env::new(true, 1.0));
    for i in 0..8 {
        rt.frame(if i == 0 { 0.0 } else { 0.5 });
    }
    rt
}

const NODE_D: &str = "hover:n:D";
const D_LABEL: &str = "packages/flags/feature-flags/key.ts defineFlag: key, owner, default";

fn click(rt: &mut Runtime<App>, key: &str) {
    settle(rt);
    let (x, y) = rt.find(key).unwrap_or_else(|| panic!("no {key}"));
    rt.pointer_move(x, y);
    rt.frame(1.0 / 60.0);
    rt.pointer_down(x, y);
    rt.pointer_up(x, y);
    settle(rt);
}

#[test]
fn a_node_is_found_in_the_diagrams_source() {
    let code = "flowchart TD\n  A[Start] --> B{Ok?}\n  B -- no --> D[\"a (b) label\"]\n  D --> A\n";
    let src = format!("## Plan\n\n```mermaid\n{code}```\n");
    let a = node::node_anchor(&src, code, "D", "a (b) label").expect("anchor");
    assert_eq!(a.quote, "D[\"a (b) label\"]");
    assert_eq!(a.text.as_deref(), Some("diagram node \"a (b) label\""));
    assert_eq!(a.headings, ["Plan"]);
    assert_eq!(a.line, 6);
    assert_eq!(node::label_of(&a), Some("a (b) label"));
    // A state's name is in the line that declares it when it has no bracketed definition.
    let seq = "sequenceDiagram\n  participant A as Alice\n  A->>B: hi\n";
    let src = format!("```mermaid\n{seq}```\n");
    let a = node::node_anchor(&src, seq, "p0", "Alice").expect("by label");
    assert_eq!(a.quote, "participant A as Alice");
}

/// A click on a node opens the composer as a popover at it; Add saves a draft quoting the node;
/// the draft lights the node, counts in the bar and goes with the batch.
#[test]
fn clicking_a_node_comments_on_it() {
    let mut rt = node_app();
    assert!(rt.find(NODE_D).is_some(), "the node's hover area is there");
    click(&mut rt, NODE_D);
    let c = notes(&rt).composer.clone().expect("the composer opens");
    let a = c.anchor.clone().expect("anchored");
    assert!(a.quote.contains(D_LABEL), "{a:?}");
    assert_eq!(a.text.as_deref(), Some(format!("diagram node \"{D_LABEL}\"").as_str()));
    assert_eq!(a.headings, ["Flag rollout plan", "Layout"]);
    assert!(rt.find(crate::annotate::DOC_POPOVER_KEY).is_some(), "a popover, not a card in the margin");
    assert!(rt.find("comment-hl-new").is_some(), "the node is lit while commenting");

    rt.paste("Name the owner of this file.");
    frames(&mut rt);
    press(&mut rt, "comment-add");
    let n = notes(&rt);
    assert!(n.composer.is_none());
    assert_eq!(n.drafts().count(), 1);
    let id = n.comments[0].id.clone();
    assert!(n.comments[0].anchor.as_ref().unwrap().quote.contains(D_LABEL));
    assert!(rt.find(&highlight_key(&id)).is_some(), "the draft lights its node");
    assert!(rt.find("comments-send").is_some(), "counted in the drafts bar");

    // Clicking the node again opens its draft rather than a second one.
    click(&mut rt, NODE_D);
    assert_eq!(notes(&rt).composer.as_ref().and_then(|c| c.editing.as_deref()), Some(id.as_str()));
    assert_eq!(notes(&rt).drafts().count(), 1);

    // The batch carries the quote, so the agent knows the node.
    let sent = serde_json::to_string(&notes(&rt).comments[0].anchor).unwrap();
    assert!(sent.contains(D_LABEL), "{sent}");
}

/// A question asked on a diagram node keeps its light once sent (its card sits level with the
/// light in the margin; without one the card was pushed far below the document, out of reach).
#[test]
fn a_sent_node_question_keeps_its_light() {
    let mut rt = node_app();
    click(&mut rt, NODE_D);
    rt.paste("Why this name?");
    frames(&mut rt);
    press(&mut rt, "comment-add");
    let id = notes(&rt).comments[0].id.clone();
    rt.update(|s, _| {
        let c = &mut s.artifacts.panel.as_mut().unwrap().notes.comments[0];
        c.kind = Some("question".into());
        c.sent_at = Some("2026-12-16T16:55:43Z".into());
    });
    settle(&mut rt);
    assert!(rt.find(&highlight_key(&id)).is_some(), "the sent question still lights its node");
}

/// The app with `sample` in the panel, comments loaded and nothing being written.
fn kind_app(sample: fn(&mut App)) -> Runtime<App> {
    let mut s = App::default();
    sample(&mut s);
    let p = s.artifacts.panel.as_mut().unwrap();
    p.notes.loaded = true;
    p.notes.composer = None;
    let mut rt = Runtime::new(s, crate::view::view, (1400.0, 900.0), Env::new(true, 1.0));
    settle(&mut rt);
    rt
}

fn svg_sample(s: &mut App) {
    crate::sample::artifact_diagram_zoom(s);
    let p = s.artifacts.panel.as_mut().unwrap();
    p.kind = "svg".into();
    p.text = Some(r#"<svg xmlns="http://www.w3.org/2000/svg" width="40" height="20"><rect width="40" height="20" fill="teal"/></svg>"#.into());
}

/// "Comment on the whole …" in the comment bar makes a general draft on every kind that takes
/// comments: no passage, pin or time, labelled "General", counted, edited, deleted and sent
/// with the rest.
#[test]
fn every_kind_takes_a_general_comment() {
    type Sample = (&'static str, fn(&mut App));
    let samples: [Sample; 6] = [
        ("markdown", crate::sample::artifact),
        ("image", crate::sample::artifact_image_comments),
        ("video", crate::sample::artifact_video),
        ("html", crate::sample::artifact_html),
        ("svg", svg_sample),
        ("mermaid", crate::sample::artifact_diagram_zoom),
    ];
    for (kind, sample) in samples {
        let mut rt = kind_app(sample);
        assert_eq!(rt.state.artifacts.panel.as_ref().unwrap().kind, kind);
        let before = notes(&rt).drafts().count();
        press(&mut rt, "comment-note");
        let c = notes(&rt).composer.clone().unwrap_or_else(|| panic!("{kind}: the composer opens"));
        assert!(doc_level(&c) && c.editing.is_none(), "{kind}: a general comment");
        assert!(rt.find(DOC_POPOVER_KEY).is_some(), "{kind}: it floats under the button");
        rt.paste("Too busy overall.");
        frames(&mut rt);
        press(&mut rt, "comment-add");
        let n = notes(&rt);
        assert!(n.composer.is_none(), "{kind}");
        assert_eq!(n.drafts().count(), before + 1, "{kind}: it is a draft");
        let g = n.comments.iter().find(|c| c.text == "Too busy overall.").cloned().unwrap();
        assert!(g.anchor.is_none() && g.image.is_none() && g.video.is_none(), "{kind}: pinned to nothing");
        assert!(rt.find("comment-count").is_some() && rt.find("comments-send").is_some(), "{kind}: counted and sent with the rest");
        assert!(rt.find(&format!("comment-{}-general", g.id)).is_some(), "{kind}: its card says General");

        // Edit it (under the button again), then delete it.
        assert!(rt.find(&format!("comment-{}-edit", g.id)).is_some(), "{kind}: Edit");
        let id = g.id.clone();
        rt.update(move |s, _| s.comment_edit(&id));
        settle(&mut rt);
        assert_eq!(notes(&rt).composer.as_ref().and_then(|c| c.editing.clone()), Some(g.id.clone()), "{kind}");
        assert!(rt.find(DOC_POPOVER_KEY).is_some(), "{kind}: the edit floats under the button");
        rt.update(|s, _| s.artifacts.panel.as_mut().unwrap().notes.composer.as_mut().unwrap().field = TextEdit::new("Calmer, please."));
        rt.update(|s, _| s.comment_submit());
        settle(&mut rt);
        assert!(notes(&rt).comments.iter().any(|c| c.id == g.id && c.text == "Calmer, please."), "{kind}");
        let id = g.id.clone();
        rt.update(move |s, _| s.comment_delete(&id));
        assert_eq!(notes(&rt).drafts().count(), before, "{kind}: deleted");
    }
}
