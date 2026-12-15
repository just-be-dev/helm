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

// ---------------------------------------------------------------- cancel the plan

fn press(rt: &mut Runtime<App>, key: &str) {
    let (x, y) = rt.find(key).unwrap_or_else(|| panic!("no {key}"));
    rt.pointer_move(x, y);
    rt.frame(1.0 / 60.0);
    rt.pointer_down(x, y);
    rt.pointer_up(x, y);
    for _ in 0..4 {
        rt.frame(0.5);
    }
}

fn settle(rt: &mut Runtime<App>) {
    for _ in 0..4 {
        rt.frame(0.5);
    }
}

#[test]
fn decision_items_name_their_artifact_and_title() {
    assert_eq!(decision_item_artifact("artifact:guest-booking"), Some("guest-booking"));
    assert_eq!(decision_item_artifact("n1"), None);
    assert_eq!(decision_item_artifact("artifact:"), None);
    assert_eq!(decision_item_title("Guest booking: plan: 2 of 9 decisions open"), "Guest booking: plan");
    assert_eq!(decision_item_title("Something else"), "Something else");
    assert_eq!(with_cancel(CardState::Draft, true), CardState::Cancelled);
    assert_eq!(with_cancel(CardState::Sent, true), CardState::Sent);
    assert_eq!(with_cancel(CardState::Settled, true), CardState::Settled);
    assert_eq!(with_cancel(CardState::Open, false), CardState::Open);
}

/// "Cancel plan" asks first; confirming sends the reason, and the reply turns the open cards
/// into "Plan cancelled" with the draft gone and "Reopen plan" in the bar.
#[test]
fn cancelling_the_plan_asks_then_cancels_the_open_cards() {
    let mut rt = panel();
    press(&mut rt, "plan-cancel");
    assert!(rt.state.cancel_plan.is_some(), "the confirmation opens");
    assert!(rt.state.calls.borrow().is_empty(), "nothing is sent before confirming");
    assert!(rt.find("cancel-plan-confirm").is_some() && rt.find(CANCEL_REASON_KEY).is_some());
    rt.update(|s, _| s.cancel_plan.as_mut().unwrap().reason = rune::TextEdit::new("  Went with the agency.  "));
    press(&mut rt, "cancel-plan-confirm");
    let (method, params, done) = rt.state.calls.borrow_mut().remove(0);
    assert_eq!(method, "artifact.cancelDecisions");
    assert_eq!(params["version"], 3);
    assert_eq!(params["reason"], "Went with the agency.");
    let reply = serde_json::json!({
        "cancelled": { "version": 3, "at": "2026-11-24T18:00:00Z", "reason": "Went with the agency.", "blockIds": ["booking-link", "notify"] },
        "discarded": ["booking-link"], "to": { "threadId": "board-3", "agentId": "board" },
        "delivery": "delivered", "messageId": "m1"
    });
    rt.update(move |s, tx| done(s, tx, Ok(reply)));
    settle(&mut rt);
    assert!(rt.state.cancel_plan.is_none(), "the dialog closes");
    assert!(decisions(&rt).answer("booking-link").is_none(), "the unsent draft is discarded");
    assert_eq!(text_of(&rt, "decision-booking-link-state").as_deref(), Some("Plan cancelled"));
    assert_eq!(text_of(&rt, "decision-notify-state").as_deref(), Some("Plan cancelled"));
    assert_eq!(text_of(&rt, "decision-retention-state").as_deref(), Some("Settled"));
    assert!(rt.find("decision-notify-o-team").is_some());
    assert!(rt.find("plan-reopen").is_some() && rt.find("plan-cancel").is_none());
    // The cards take no picks now.
    let before = rt.state.calls.borrow().len();
    press(&mut rt, "decision-notify-o-team");
    assert!(rt.state.calls.borrow()[before..].iter().all(|(m, ..)| m != "artifact.decide"), "a cancelled card takes no answer");
}

/// "Reopen plan" undoes it.
#[test]
fn reopening_the_plan_opens_the_cards_again() {
    let mut s = App::default();
    crate::sample::artifact_plan_cancelled(&mut s);
    let mut rt = Runtime::new(s, crate::view::view, (1400.0, 900.0), Env::new(true, 1.0));
    settle(&mut rt);
    assert_eq!(text_of(&rt, "plan-cancelled").as_deref(), Some("Plan cancelled"));
    press(&mut rt, "plan-reopen");
    let (method, _, done) = rt.state.calls.borrow_mut().remove(0);
    assert_eq!(method, "artifact.reopenDecisions");
    rt.update(move |s, tx| done(s, tx, Ok(serde_json::json!({ "open": ["booking-link", "notify"] }))));
    settle(&mut rt);
    assert!(decisions(&rt).cancelled.is_none());
    assert_eq!(text_of(&rt, "decision-notify-state").as_deref(), Some("Open"));
}

/// The doc's needs-you item in Orchestrator has "Cancel plan", which opens the same confirmation
/// (no version: helmd takes the latest).
#[test]
fn the_needs_you_item_cancels_the_plan_too() {
    let mut s = App::default();
    crate::sample::needs_plan(&mut s);
    let mut rt = Runtime::new(s, crate::view::view, (1400.0, 900.0), Env::new(true, 1.0));
    settle(&mut rt);
    let key = rt.elements().into_iter().map(|e| e.path).find(|p| p.ends_with("-cancel-plan")).expect("a Cancel plan button");
    let key = key.rsplit('/').next().unwrap().to_string();
    press(&mut rt, &key);
    let c = rt.state.cancel_plan.as_ref().expect("the confirmation opens");
    assert_eq!((c.id.as_str(), c.title.as_str(), c.version), ("guest-booking", "Guest booking plan", None));
    press(&mut rt, "cancel-plan-confirm");
    let (method, params, _) = rt.state.calls.borrow_mut().remove(0);
    assert_eq!(method, "artifact.cancelDecisions");
    assert!(params.get("version").is_none() && params.get("reason").is_none(), "{params}");
}

/// A document past the 40k characters the panel once showed draws every decision, the last
/// included, and its rendered and source views keep the end of the file.
#[test]
fn a_long_document_draws_its_last_decision() {
    let mut s = App::default();
    crate::sample::artifact_long_decisions(&mut s);
    let text = s.artifacts.panel.as_ref().unwrap().text.clone().unwrap();
    assert!(text.chars().count() > 40_000);
    let last = s.artifacts.panel.as_ref().unwrap().got.as_ref().unwrap().version.decisions.iter().map(|b| b.start).max().unwrap();
    assert!(last > 40_000, "the last decision sits past the old cut");
    let mut rt = Runtime::new(s, crate::view::view, (1400.0, 900.0), Env::new(true, 1.0));
    for i in 0..4 {
        rt.frame(if i == 0 { 0.0 } else { 0.5 });
    }
    for key in ["decision-booking-link", "decision-notify", "decision-retention"] {
        assert!(rt.find(key).is_some(), "no {key}");
    }
    assert_eq!(text_of(&rt, "decision-count").as_deref(), Some("2 of 3 decisions open"));
    assert!(rt.elements().iter().all(|e| e.text.as_deref().is_none_or(|t| !t.contains("Shortened here"))));
}

/// Pressing "N of M decisions open" lists every decision; a row jumps to its card and closes the list.
#[test]
fn the_count_opens_a_list_that_jumps() {
    let mut s = App::default();
    crate::sample::artifact_long_decisions(&mut s);
    s.artifacts.full.on = true;
    let mut rt = Runtime::new(s, crate::view::view, (1400.0, 900.0), Env::new(true, 1.0));
    for i in 0..8 {
        rt.frame(if i == 0 { 0.0 } else { 0.5 });
    }
    assert!(rt.find(LIST_KEY).is_none());
    press(&mut rt, "decision-count");
    assert!(rt.find(LIST_KEY).is_some(), "the list opens");
    for id in ["booking-link", "notify", "retention"] {
        assert!(rt.find(&list_row_key(id)).is_some(), "no row for {id}");
    }
    let before = rt.state.artifacts.full.seen.get().offset;
    press(&mut rt, &list_row_key("retention"));
    assert!(rt.find(LIST_KEY).is_none(), "a row closes the list");
    assert_eq!(decisions(&rt).jumped.as_deref(), Some("retention"));
    let after = rt.state.artifacts.full.seen.get().offset;
    assert!(after > before + 100.0, "scrolled to the last decision: {before} -> {after}");
    // Press again to open, then outside to close.
    press(&mut rt, "decision-count");
    assert!(rt.find(LIST_KEY).is_some());
    rt.pointer_move(5.0, 700.0);
    rt.pointer_down(5.0, 700.0);
    rt.pointer_up(5.0, 700.0);
    for _ in 0..4 {
        rt.frame(0.5);
    }
    assert!(rt.find(LIST_KEY).is_none(), "a press outside closes it");
}

/// Frame time of the panel with long documents (`cargo test -- --ignored --nocapture frame_time`).
#[test]
#[ignore]
fn frame_time_of_long_documents() {
    for filler in [0, 45_000, 300_000, 1_000_000] {
        let mut s = App::default();
        crate::sample::artifact_long_decisions_sized(&mut s, filler);
        let mut rt = Runtime::new(s, crate::view::view, (1400.0, 900.0), Env::new(true, 1.0));
        let t0 = std::time::Instant::now();
        rt.frame(0.0);
        let first = t0.elapsed();
        let t1 = std::time::Instant::now();
        for _ in 0..10 {
            rt.frame(0.016);
        }
        eprintln!("filler {filler}: first frame {first:?}, next frames {:?} each", t1.elapsed() / 10);
    }
}
