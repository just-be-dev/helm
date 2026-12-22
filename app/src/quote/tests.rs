use super::*;
use rune::{Env, Runtime};

#[test]
fn a_block_quotes_every_line() {
    assert_eq!(block("One.\n\nTwo.", " Why? \n"), "> One.\n>\n> Two.\n\nWhy?");
}

#[test]
fn quoted_names_address_no_one() {
    assert_eq!(unmention("ask @docs, or me@x.dev. `@board` too"), "ask `@docs`, or me@x.dev. `@board` too");
    assert_eq!(unmention("(@a.) @ b"), "(`@a`.) @ b");
}

#[test]
fn comments_append_by_agent() {
    let docs = |n: &str| n == "docs";
    let (one, several) = append("", "> a\n\nb", Some("docs"), docs);
    assert_eq!((one.as_str(), several), ("@docs\n\n> a\n\nb", false));
    // The same agent again: no second address.
    let (two, several) = append(&one, "> c\n\nd", Some("docs"), docs);
    assert_eq!((two.as_str(), several), ("@docs\n\n> a\n\nb\n\n> c\n\nd", false));
    // Another agent starts its own part, and going back starts one again.
    let (three, several) = append(&two, "> e\n\nf", Some("board"), |n| n == "board");
    assert!(three.ends_with("d\n\n@board\n\n> e\n\nf") && several, "{three}");
    let (four, several) = append(&three, "> g\n\nh", Some("board"), |n| n == "board");
    assert!(four.ends_with("f\n\n> g\n\nh") && several, "{four}");
    // What was typed first stays first.
    assert_eq!(append("Hello", "> a\n\nb", Some("docs"), docs).0, "@docs Hello\n\n> a\n\nb");
    assert_eq!(append("Hello", "> a\n\nb", None, |_| false).0, "Hello\n\n> a\n\nb");
}

fn runtime(scene: fn(&mut App)) -> Runtime<App> {
    let mut s = App::default();
    scene(&mut s);
    let mut rt = Runtime::new(s, crate::view::view, (1180.0, 1000.0), Env::new(true, 1.0));
    settle(&mut rt);
    rt
}

fn settle(rt: &mut Runtime<App>) {
    for _ in 0..6 {
        rt.frame(0.5);
    }
}

fn press(rt: &mut Runtime<App>, key: &str) {
    let (x, y) = rt.find(key).unwrap_or_else(|| panic!("no {key}"));
    rt.pointer_move(x, y);
    rt.frame(1.0 / 60.0);
    rt.pointer_down(x, y);
    rt.pointer_up(x, y);
    settle(rt);
}

/// Select the start of a visible text under `source`, comment on it, and return the words selected.
fn comment(rt: &mut Runtime<App>, source: &str, note: &str) -> String {
    let el = rt
        .elements()
        .into_iter()
        .filter(|e| e.path.split('/').any(|p| p == source))
        .filter(|e| e.path.contains("/b") && !e.path.contains("#link") && e.text.as_ref().is_some_and(|t| t.len() > 20 && t.is_char_boundary(12)))
        .next_back()
        .unwrap_or_else(|| panic!("no text in {source}"));
    let path = el.path.clone();
    rt.update(move |_, tx| tx.select_text(path.clone(), 0..12));
    settle(rt);
    let text = rt.state.quote.selected.clone().unwrap_or_else(|| panic!("nothing selected in {}", el.path)).text;
    press(rt, "quote-start");
    assert!(rt.find("quote-box").is_some());
    rt.paste(note);
    settle(rt);
    press(rt, "quote-add");
    assert!(rt.state.quote.note.is_none() && rt.state.quote.selected.is_none());
    text
}

/// In the transcript: an answer's passage goes to its agent, as a reply to that answer.
#[test]
fn a_passage_of_an_answer_goes_to_its_agent() {
    let mut rt = runtime(crate::sample::feed_transcript);
    let text = comment(&mut rt, "item-f12", "Say more.");
    assert_eq!(rt.state.draft.text, format!("@docs\n\n{}", block(&unmention(&text), "Say more.")));
    let target = rt.state.reply_target.clone().expect("a reply");
    assert_eq!((target.agent_id.as_str(), target.reply_id.as_deref()), ("docs", Some("f12")));
    assert!(rt.state.draft.focused);
}

/// A thread's passage goes into that thread's own draft.
#[test]
fn a_passage_of_a_thread_goes_to_the_thread() {
    let mut rt = runtime(crate::sample::thread);
    let id = rt.state.thread.as_ref().unwrap().id.clone();
    let text = comment(&mut rt, "thread-items", "Why?");
    assert_eq!(rt.state.compose.drafts[&id].text, block(&text, "Why?"));
    assert!(rt.state.draft.text.is_empty() && rt.state.reply_target.is_none());
}

/// A draft replying to one agent's card keeps its agent (its alias is `b`) when a comment for another is added.
#[test]
fn a_reply_in_progress_keeps_its_agent() {
    let mut rt = runtime(crate::sample::feed_transcript);
    rt.update(|s, _| {
        s.draft = TextEdit::new("Ship it");
        let To::Agent(t) = To::agent("board", "Board") else { unreachable!() };
        s.reply_target = Some(t);
    });
    comment(&mut rt, "item-f12", "Say more.");
    assert!(rt.state.draft.text.starts_with("@b Ship it\n\n@docs\n\n> "), "{}", rt.state.draft.text);
    assert!(rt.state.reply_target.is_none(), "each part goes to its own agent");
}

/// Esc closes the box and leaves the message as it was.
#[test]
fn escape_drops_the_note() {
    let mut rt = runtime(crate::sample::quote);
    assert!(rt.find("quote-box").is_some());
    rt.key(rune::KeyEvent { key: rune::Key::Escape, mods: Default::default() });
    settle(&mut rt);
    assert!(rt.state.quote.note.is_none() && rt.state.draft.text.is_empty());
}

/// On a feed card, with the pointer: the button waits for the release, and a click elsewhere takes it away.
#[test]
fn a_drag_over_a_feed_card_offers_comment() {
    let mut rt = runtime(crate::sample::feed);
    let el = rt.elements().into_iter().find(|e| e.path.ends_with("feed-f1-f5/#1")).expect("the answer's text");
    let (x, y) = rt.find(&el.path).unwrap();
    rt.pointer_move(x - 60.0, y);
    rt.pointer_down(x - 60.0, y);
    rt.pointer_move(x + 40.0, y);
    settle(&mut rt);
    assert!(rt.state.quote.selecting && rt.find("quote-start").is_none(), "still dragging: {:?}", rt.state.quote.selected);
    rt.pointer_up(x + 40.0, y);
    settle(&mut rt);
    assert!(rt.find("quote-start").is_some());
    let To::Agent(t) = rt.state.quote.selected.clone().unwrap().to else { panic!("no agent") };
    assert_eq!((t.agent_id.as_str(), t.reply_id.as_deref()), ("board", Some("f5")));
    rt.pointer_down(x, y);
    rt.pointer_up(x, y);
    settle(&mut rt);
    assert!(rt.find("quote-start").is_none());
}
