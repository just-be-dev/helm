use super::*;
use crate::activity::{NowLine, strip_title};

fn app(state: &str) -> App {
    let mut s = App::default();
    crate::sample::waiting(&mut s);
    for a in s.activity.iter_mut().filter(|a| a.thread_id == "board-4") {
        a.state = state.into();
    }
    s
}

fn board4(s: &App) -> &ThreadActivity {
    s.activity_of("board-4").unwrap()
}

#[test]
fn an_idle_thread_with_a_command_waits() {
    let s = app("idle");
    let a = board4(&s);
    assert!(a.waits() && !a.working());
    assert!(matches!(a.now_line(now_ms()), NowLine::Step(t) if t == "Waiting on CI for PR #10"));
    assert_eq!(a.info(now_ms()), "23m");
    assert_eq!(s.agent_wait("board", 60), Some(AgentWait::On("Waiting on CI for PR #10 · 23m".into())));
    assert_eq!(s.threads_wait(&["board-4".into()]).as_deref(), Some("board-4 waits on CI for PR #10 · 23m"));
}

#[test]
fn a_running_thread_with_a_command_works() {
    let s = app("running");
    assert!(board4(&s).working() && !board4(&s).waits());
    assert_eq!(s.agent_wait("board", 60), None);
    assert_eq!(s.threads_wait(&["board-4".into()]), None);
}

#[test]
fn a_stopped_thread_does_not_claim_to_wait() {
    let s = app("interrupted");
    let a = board4(&s);
    assert!(a.left_on() && !a.waits() && !a.working());
    assert!(matches!(a.now_line(now_ms()), NowLine::Step(t) if t == "Background: CI for PR #10"));
    assert_eq!(s.agent_wait("board", 60), None);
}

#[test]
fn the_title_counts_waiting_apart_from_running() {
    let s = app("idle");
    assert_eq!(strip_title(&s.activity), "1 running · 1 waiting · 1 queued");
}

#[test]
fn a_worktree_being_made_is_starting() {
    let mut s = App::default();
    crate::sample::thread_starting(&mut s);
    assert!(board4(&s).starting() && !board4(&s).working());
    assert_eq!(s.agent_wait("board", 60), Some(AgentWait::Starting));
    assert_eq!(strip_title(&s.activity), "1 starting");
}

#[test]
fn stop_waiting_asks_once_and_keeps_its_state_until_the_command_is_gone() {
    let mut s = app("idle");
    s.stop_waiting("board-4", "bg-1");
    s.stop_waiting("board-4", "bg-1");
    let (method, params, done) = s.calls.borrow_mut().pop().unwrap();
    assert!(!s.calls.borrow().iter().any(|c| c.0 == "background.stop"), "a second press asks nothing");
    assert_eq!((method.as_str(), params), ("background.stop", json!({ "threadId": "board-4", "id": "bg-1" })));
    done(&mut s, &mut Tx::default(), Ok(json!({ "threadId": "board-4", "id": "bg-1", "stopped": true })));
    assert_eq!(s.waiting.stopping.len(), 1);
    s.activity.iter_mut().for_each(|a| a.background.clear());
    let threads = std::mem::take(&mut s.activity);
    s.waiting.keep(&threads);
    assert!(s.waiting.stopping.is_empty() && s.waiting.last.is_empty());
}

#[test]
fn a_failed_stop_can_be_pressed_again() {
    let mut s = app("idle");
    s.stop_waiting("board-4", "bg-1");
    let (_, _, done) = s.calls.borrow_mut().pop().unwrap();
    done(&mut s, &mut Tx::default(), Err(crate::client::RpcError { code: 0, message: "gone".into() }));
    assert!(s.waiting.stopping.is_empty());
    assert!(s.notice.is_some());
}

#[test]
fn the_open_threads_output_is_read_every_few_seconds() {
    let mut s = app("idle");
    s.waiting.last.clear();
    let mut tx = Tx::default();
    assert!(poll(&mut s, 1000, &mut tx));
    assert!(!poll(&mut s, 1500, &mut tx));
    let (method, _, done) = s.calls.borrow_mut().pop().unwrap();
    assert_eq!(method, "background.read");
    done(&mut s, &mut tx, Ok(json!({ "output": "one\ntwo  \n\n" })));
    assert_eq!(s.waiting.last.values().collect::<Vec<_>>(), ["two"]);
    assert!(poll(&mut s, 1000 + EVERY_MS, &mut tx));
    s.activity.clear();
    assert!(!poll(&mut s, 1000 + 2 * EVERY_MS, &mut tx), "nothing waits: no more polls");
}

#[test]
fn an_agent_that_waits_itself_waits_in_the_sidebar_and_its_card() {
    let mut s = App::default();
    crate::sample::waiting_only(&mut s);
    assert_eq!(s.agent_wait("docs", 60), Some(AgentWait::On("Waiting on the docs preview build · 4m".into())));
    assert_eq!(s.agent_wait("ops", 60), None);
}
