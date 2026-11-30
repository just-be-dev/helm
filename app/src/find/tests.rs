use super::*;
use rune::{Env, Mods, Runtime};

/// A document whose words are split by inline formatting, code and a link.
const DOC: &str = "# Notes\n\nWait for the **load** event, then *retry* `once`.\n\nSee [the load docs](https://x.dev/load) and LOAD again.\n";

fn found(q: &str, case: bool) -> Vec<String> {
    let f = Find { field: TextEdit::new(q), case, ..Default::default() };
    let m = f.matches_in(DOC);
    m.matches.iter().map(|m| m.iter().map(|r| &DOC[r.clone()]).collect::<Vec<_>>().join("|")).collect()
}

/// Matches follow the rendered text: across `**`, never in a link's URL, case-insensitive
/// unless asked.
#[test]
fn matches_the_drawn_text() {
    // "load event" spans the bold: the source ranges skip the `**` markers.
    assert_eq!(found("load event", false), ["load| event"]);
    assert_eq!(found("retry once", false), ["retry| |once"]);
    // The URL's "load" is not drawn; the link's label is.
    assert_eq!(found("load", false), ["load", "load", "LOAD"]);
    assert_eq!(found("load", true), ["load", "load"]);
    assert!(found("x.dev", false).is_empty());
    assert!(found("", false).is_empty());
}

fn key(k: Key, mods: Mods) -> KeyEvent {
    KeyEvent { key: k, mods }
}
fn cmd(c: char, shift: bool) -> KeyEvent {
    key(Key::Command(c), Mods { cmd: true, shift, ..Default::default() })
}

fn app(doc: &str) -> Runtime<App> {
    let mut s = App::default();
    crate::sample::artifact(&mut s);
    let p = s.artifacts.panel.as_mut().unwrap();
    p.notes.loaded = true;
    p.text = Some(doc.into());
    p.got.as_mut().unwrap().text = Some(doc.into());
    let mut rt = Runtime::new(s, crate::view::view, (1400.0, 900.0), Env::new(true, 1.0));
    // The app's own key handler (`main.rs`), as the window runs it.
    rt.on_key = Some(crate::on_key);
    settle(&mut rt);
    rt
}

fn settle(rt: &mut Runtime<App>) {
    for i in 0..6 {
        rt.frame(if i == 0 { 1.0 / 60.0 } else { 0.5 });
    }
}

fn count(rt: &Runtime<App>) -> String {
    rt.elements().into_iter().find(|e| e.path.ends_with("find-count")).and_then(|e| e.text).unwrap_or_default()
}

/// ⌘F opens the bar focused; typing counts and highlights; ↩ / ⌘G step forward and ⇧↩ / ⇧⌘G
/// back, wrapping around; Esc closes it and drops the highlights.
#[test]
fn find_steps_wraps_and_closes() {
    let mut rt = app(DOC);
    assert!(rt.find("find-bar").is_none());
    rt.key(cmd('f', false));
    settle(&mut rt);
    assert!(rt.state.find.open && rt.find("find-bar").is_some());
    // The field has focus: a paste lands in it.
    rt.paste("load");
    settle(&mut rt);
    assert_eq!(rt.state.find.field.text, "load");
    assert_eq!(count(&rt), "1 of 3");
    for i in 0..3 {
        assert!(rt.find(&match_key(i)).is_some(), "match {i} is highlighted");
    }

    let enter = |shift| key(Key::Enter, Mods { shift, ..Default::default() });
    let at = |rt: &mut Runtime<App>, ev: KeyEvent| {
        rt.key(ev);
        settle(rt);
        rt.state.find.current().unwrap()
    };
    assert_eq!(at(&mut rt, enter(false)), 1);
    assert_eq!(count(&rt), "2 of 3");
    assert_eq!(at(&mut rt, cmd('g', false)), 2);
    assert_eq!(at(&mut rt, enter(false)), 0, "wraps to the first");
    assert_eq!(at(&mut rt, enter(true)), 2, "wraps back to the last");
    assert_eq!(at(&mut rt, cmd('g', true)), 1);

    // The buttons do the same.
    let press = |rt: &mut Runtime<App>, k: &str| {
        let (x, y) = rt.find(k).unwrap();
        rt.pointer_down(x, y);
        rt.pointer_up(x, y);
        settle(rt);
    };
    press(&mut rt, "find-next");
    assert_eq!(rt.state.find.current(), Some(2));
    press(&mut rt, "find-prev");
    assert_eq!(rt.state.find.current(), Some(1));

    // Matching case: two left, the counter starts over.
    press(&mut rt, "find-case");
    assert_eq!(count(&rt), "1 of 2");
    press(&mut rt, "find-case");

    // A query with no match.
    rt.paste("zzz");
    settle(&mut rt);
    assert_eq!(count(&rt), "No matches");

    rt.key(key(Key::Escape, Mods::default()));
    settle(&mut rt);
    assert!(!rt.state.find.open);
    assert!(rt.find("find-bar").is_none());
    assert!(rt.find(&match_key(0)).is_none(), "no highlights once closed");

    // ⌘F again: the query is kept, selected.
    rt.key(cmd('f', false));
    settle(&mut rt);
    let f = &rt.state.find.field;
    assert!(rt.state.find.open);
    assert_eq!((f.anchor, f.focus), (0, f.text.len()));
}

/// Find highlights draw alongside a comment's on the same passage.
#[test]
fn find_composes_with_comments() {
    let mut s = App::default();
    crate::sample::artifact_find(&mut s);
    let mut rt = Runtime::new(s, crate::view::view, (1400.0, 900.0), Env::new(true, 1.0));
    settle(&mut rt);
    assert!(rt.find(&crate::annotate::highlight_key("c2")).is_some(), "the comment's passage");
    assert!(rt.find(&match_key(0)).is_some() && rt.find(&match_key(1)).is_some(), "both matches");
    assert_eq!(count(&rt), "2 of 2");
}

/// Text shown as source is searched; a picture is not, and ⌘F there goes on unclaimed.
#[test]
fn find_covers_text_not_pictures() {
    let mut rt = app(DOC);
    rt.update(|s, _| {
        let p = s.artifacts.panel.as_mut().unwrap();
        p.kind = "text".into();
        p.text = Some("alpha beta\nALPHA".into());
    });
    rt.update(|s, _| {
        assert!(s.find_open());
        s.find.field = TextEdit::new("alpha");
    });
    settle(&mut rt);
    assert_eq!(count(&rt), "1 of 2");

    rt.update(|s, _| {
        s.find_close();
        let p = s.artifacts.panel.as_mut().unwrap();
        p.kind = "svg".into();
        p.show_source = false;
    });
    rt.update(|s, _| assert!(!s.find_open(), "an SVG drawing has no text to find"));
    rt.update(|s, _| s.artifacts.panel.as_mut().unwrap().show_source = true);
    rt.update(|s, _| assert!(s.find_open(), "its source does"));
}
