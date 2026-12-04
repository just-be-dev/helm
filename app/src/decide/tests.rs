use super::*;
use crate::protocol::{DecisionOption, DecisionPrevious};
use crate::sample::DECISIONS_DOC as DECISIONS;

const DOC: &str = "# Plan\n\nIntro.\n\n::decision{#a}\nQ?\n\n```yaml [props]\noptions:\n  - key: x\n    label: X\n```\n::\n\nMiddle text.\n\n::decision{#b}\nQ2\n```yaml [props]\ntype: text\n```\n::\n";

fn blocks() -> Vec<DecisionBlock> {
    let a = DOC.find("::decision{#a}").unwrap();
    let a_end = DOC.find("::\n\nMiddle").unwrap() + 3;
    let b = DOC.find("::decision{#b}").unwrap();
    let opt = |k: &str, rec: bool| DecisionOption { key: k.into(), label: k.to_uppercase(), why: None, recommended: rec };
    vec![
        DecisionBlock {
            id: "a".into(),
            kind: "choose".into(),
            options: vec![opt("x", true), opt("y", false)],
            start: a,
            end: a_end,
            ..Default::default()
        },
        DecisionBlock {
            id: "b".into(),
            kind: "multi".into(),
            options: vec![opt("x", false), opt("y", false), opt("z", false)],
            start: b,
            end: DOC.len(),
            ..Default::default()
        },
    ]
}

fn answer(id: &str, picks: &[&str], state: &str) -> DecisionAnswer {
    DecisionAnswer { block_id: id.into(), picks: picks.iter().map(|s| s.to_string()).collect(), state: state.into(), ..Default::default() }
}

#[test]
fn cuts_the_document_at_its_blocks() {
    let b = blocks();
    let segs = segments(DOC, DOC.len(), &b);
    let shape: Vec<(Option<usize>, &str)> = segs.iter().map(|s| (s.block, &DOC[s.range.clone()])).collect();
    assert_eq!(shape.len(), 4);
    assert_eq!(shape[0], (None, "# Plan\n\nIntro.\n\n"));
    assert_eq!(shape[1].0, Some(0));
    assert!(shape[1].1.starts_with("::decision{#a}") && shape[1].1.ends_with("::\n"));
    assert_eq!(shape[2], (None, "\nMiddle text.\n\n"));
    assert_eq!(shape[3].0, Some(1));
    // A block past what is shown is left out, and the text runs to the end of what is shown.
    let short = segments(DOC, b[1].start + 3, &b);
    assert_eq!(short.iter().filter(|s| s.block.is_some()).count(), 1);
    assert_eq!(short.last().unwrap().range.end, b[1].start + 3);
}

#[test]
fn masks_blocks_for_find_keeping_offsets() {
    let b = blocks();
    let segs = segments(DOC, DOC.len(), &b);
    let m = masked(DOC, &segs);
    assert_eq!(m.len(), DOC.len());
    assert!(!m.contains("decision") && !m.contains("label"));
    assert_eq!(m.find("Middle"), DOC.find("Middle"));
    assert_eq!(m.matches('\n').count(), DOC.matches('\n').count());
}

#[test]
fn shifts_highlights_into_a_segment() {
    let h = Highlight::new();
    let all = vec![(vec![2..5, 20..30], h.clone()), (vec![40..45, 46..50], h)];
    let got = shifted(&all, &(10..25));
    assert_eq!(got.len(), 1);
    assert_eq!(got[0].0, vec![10..15]);
}

#[test]
fn reads_segment_paths() {
    assert_eq!(split_segment("s3/b0/#0"), Some((3, "b0/#0")));
    assert_eq!(split_segment("b3/#0"), None);
    assert_eq!(split_segment("sx/b0"), None);
}

#[test]
fn card_states() {
    let b = blocks();
    assert_eq!(card_state(&b[0], None, true), CardState::Open);
    assert_eq!(card_state(&b[0], Some(&answer("a", &["y"], "draft")), true), CardState::Draft);
    assert_eq!(card_state(&b[0], Some(&answer("a", &["y"], "sent")), true), CardState::Sent);
    let changed = DecisionAnswer { previous: Some(DecisionPrevious { picks: vec!["x".into()], text: None }), ..answer("a", &["y"], "draft") };
    assert_eq!(card_state(&b[0], Some(&changed), true), CardState::Changed);
    let stale = DecisionAnswer { stale: true, ..answer("a", &["x"], "sent") };
    assert_eq!(card_state(&b[0], Some(&stale), true), CardState::Stale);
    assert_eq!(card_state(&b[0], Some(&answer("a", &["gone"], "sent")), true), CardState::Stale, "a key that is no option");
    assert_eq!(card_state(&b[0], Some(&answer("a", &["gone"], "sent")), false), CardState::Open, "an older version shows it open");
    let settled = DecisionBlock { settled: vec!["x".into()], ..b[0].clone() };
    assert_eq!(card_state(&settled, Some(&answer("a", &["y"], "draft")), true), CardState::Settled);
}

#[test]
fn picks_choose_one_and_toggle_multi_in_option_order() {
    let b = blocks();
    assert_eq!(picked(&b[0], &["x".into()], "y"), vec!["y".to_string()]);
    let m = picked(&b[1], &["z".into()], "x");
    assert_eq!(m, vec!["x".to_string(), "z".to_string()]);
    assert_eq!(picked(&b[1], &m, "z"), vec!["x".to_string()]);
    assert_eq!(picked(&b[1], &["gone".into()], "y"), vec!["y".to_string()], "stale keys fall away");
}

#[test]
fn counts_open_and_drafts() {
    assert_eq!(open_text(1, 2), "1 of 2 decisions open");
    assert_eq!(open_text(1, 1), "1 of 1 decision open");
    let d = Decisions {
        answers: vec![answer("a", &["x"], "draft"), answer("b", &["x"], "sent"), DecisionAnswer { stale: true, ..answer("c", &[], "draft") }],
        ..Default::default()
    };
    assert_eq!(d.drafts(), 1);
}

// ---------------------------------------------------------------- in the panel

use rune::{Env, Runtime};

fn panel() -> Runtime<App> {
    let mut s = App::default();
    crate::sample::artifact_decisions(&mut s);
    let mut rt = Runtime::new(s, crate::view::view, (1400.0, 900.0), Env::new(true, 1.0));
    for i in 0..8 {
        rt.frame(if i == 0 { 0.0 } else { 0.5 });
    }
    rt
}

/// The text drawn under the element keyed `key`.
fn text_of(rt: &Runtime<App>, key: &str) -> Option<String> {
    let at = format!("/{key}");
    rt.elements().into_iter().filter(|e| e.path.contains(&at)).find_map(|e| e.text.clone())
}

fn decisions(rt: &Runtime<App>) -> &Decisions {
    &rt.state.artifacts.panel.as_ref().unwrap().decisions
}

/// The cards draw in the document, a press on an option saves a draft, and the bar counts it.
#[test]
fn a_pick_saves_a_draft() {
    let mut rt = panel();
    for key in ["decision-booking-link", "decision-notify", "decision-retention", "decision-count"] {
        assert!(rt.find(key).is_some(), "no {key}");
    }
    assert_eq!(text_of(&rt, "decision-count").as_deref(), Some("2 of 3 decisions open"));
    assert_eq!(text_of(&rt, "decision-booking-link-state").as_deref(), Some("Draft"));
    assert_eq!(text_of(&rt, "decision-retention-state").as_deref(), Some("Settled"));
    let (x, y) = rt.find("decision-notify-o-team").unwrap();
    rt.pointer_move(x, y);
    rt.frame(1.0 / 60.0);
    rt.pointer_down(x, y);
    rt.pointer_up(x, y);
    for _ in 0..4 {
        rt.frame(0.5);
    }
    let a = decisions(&rt).answer("notify").expect("a draft");
    assert_eq!((a.picks.clone(), a.state.as_str()), (vec!["team".to_string()], "draft"));
    assert_eq!(decisions(&rt).drafts(), 2);
    assert_eq!(text_of(&rt, "decision-notify-state").as_deref(), Some("Draft"));
}

/// A selection in text after a card maps to the whole document's source.
#[test]
fn a_selection_after_a_card_maps_to_the_source() {
    let mut rt = panel();
    let el = rt.elements().into_iter().find(|e| e.text.as_deref() == Some("Every booking sends at most one email per person.")).expect("drawn");
    let path = el.path.clone();
    assert!(path.contains(&format!("{}/s", crate::annotate::DOC_KEY)), "{path}");
    rt.update(move |_, tx| tx.select_text(path.clone(), 6..13));
    for _ in 0..3 {
        rt.frame(1.0 / 60.0);
    }
    let sel = rt.state.artifacts.panel.as_ref().unwrap().notes.selection.clone().expect("a selection");
    let start = DECISIONS.find("booking sends").unwrap();
    assert_eq!((sel.start, sel.quote.as_str()), (start, "booking"));
}
