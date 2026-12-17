use std::cell::RefCell;
use std::rc::Rc;

use super::*;
use crate::protocol::{DigestItem, NeedsYouAnswer};

#[derive(Default)]
struct Fake {
    focused: Rc<RefCell<bool>>,
    posted: Rc<RefCell<Vec<Posted>>>,
}

impl Sink for Fake {
    fn app_focused(&self) -> bool {
        *self.focused.borrow()
    }
    fn available(&self) -> bool {
        true
    }
    fn post(&self, n: &Posted) {
        self.posted.borrow_mut().push(n.clone());
    }
}

struct Rig {
    n: Notifier,
    focused: Rc<RefCell<bool>>,
    posted: Rc<RefCell<Vec<Posted>>>,
}

fn rig() -> Rig {
    let fake = Fake::default();
    let (focused, posted) = (fake.focused.clone(), fake.posted.clone());
    Rig { n: Notifier::with_sink(Box::new(fake)), focused, posted }
}

impl Rig {
    fn posted(&self) -> Vec<Posted> {
        self.posted.borrow().clone()
    }
}

fn item(id: &str, text: &str) -> DigestItem {
    DigestItem { id: id.into(), text: text.into(), ..Default::default() }
}

fn agent(id: &str, name: &str, items: Vec<DigestItem>) -> AgentDigest {
    let mut a = AgentDigest { agent_id: id.into(), name: name.into(), ..Default::default() };
    a.digest.needs_you = items;
    a
}

fn away() -> Screen {
    Screen { view: Some(View::Dispatch), ..Default::default() }
}

fn fail_event(seq: u64, thread: &str) -> HelmEvent {
    HelmEvent {
        kind: "thread.state".into(),
        seq,
        agent_id: Some("board".into()),
        thread_id: Some(thread.into()),
        state: Some("error".into()),
        error: Some("boom".into()),
        ..Default::default()
    }
}

#[test]
fn the_first_status_only_learns_what_is_already_open() {
    let mut r = rig();
    r.n.status(&[agent("board", "Board", vec![item("n1", "old")])], &away());
    r.n.flush(&away());
    assert!(r.posted().is_empty());
    // The same item again (reconnect, helmd's live reload, a refetch) stays quiet; a new one notifies.
    r.n.status(&[agent("board", "Board", vec![item("n1", "old"), item("n2", "Ship it?")])], &away());
    r.n.status(&[agent("board", "Board", vec![item("n1", "old"), item("n2", "Ship it?")])], &away());
    r.n.flush(&away());
    let posted = r.posted();
    assert_eq!(posted.len(), 1);
    assert_eq!((posted[0].title.as_str(), posted[0].body.as_str()), ("Board", "Ship it?"));
    assert_eq!(posted[0].target, Target::Need { agent: "board".into(), item: "n2".into() });
}

#[test]
fn answered_items_do_not_notify() {
    let mut r = rig();
    r.n.status(&[], &away());
    let mut answered = item("n1", "done");
    answered.answer = Some(NeedsYouAnswer::default());
    r.n.status(&[agent("board", "Board", vec![answered])], &away());
    r.n.flush(&away());
    assert!(r.posted().is_empty());
}

#[test]
fn reviews_and_commands_read_differently() {
    let mut r = rig();
    r.n.status(&[], &away());
    let mut review = item("n1", "Merge feature/x?");
    review.link = Some("helm://review/board-4".into());
    let mut command = item("n2", "Log in to Cloudflare");
    command.command = Some(Default::default());
    r.n.status(&[agent("board", "Board", vec![review, command])], &away());
    r.n.flush(&away());
    // Two within the batch window: one banner.
    assert_eq!(r.posted().len(), 1);
    assert_eq!(r.posted()[0].title, "2 things need you");

    let mut r = rig();
    r.n.status(&[], &away());
    let mut review = item("n1", "Merge feature/x?");
    review.link = Some("helm://review/board-4".into());
    r.n.status(&[agent("board", "Board", vec![review])], &away());
    r.n.flush(&away());
    assert_eq!(r.posted()[0].body, "Review ready: Merge feature/x?");
    assert_eq!(r.posted()[0].target, Target::Review("board-4".into()));

    let mut r = rig();
    r.n.status(&[], &away());
    let mut command = item("n2", "Log in to Cloudflare");
    command.command = Some(Default::default());
    r.n.status(&[agent("board", "Board", vec![command])], &away());
    r.n.flush(&away());
    assert_eq!(r.posted()[0].body, "Command to approve: Log in to Cloudflare");
}

#[test]
fn a_view_the_user_is_looking_at_is_suppressed_only_while_focused() {
    let screen = Screen { view: Some(View::Agent("board".into())), ..Default::default() };
    let new = |r: &mut Rig| {
        r.n.status(&[], &away());
        r.n.status(&[agent("board", "Board", vec![item("n1", "Ship it?")])], &screen);
        r.n.flush(&screen);
    };
    // Focused and on that agent: nothing.
    let mut r = rig();
    *r.focused.borrow_mut() = true;
    new(&mut r);
    assert!(r.posted().is_empty());
    // In the background the same item notifies.
    let mut r = rig();
    new(&mut r);
    assert_eq!(r.posted().len(), 1);
    // Focused on another view: notifies.
    let mut r = rig();
    *r.focused.borrow_mut() = true;
    r.n.status(&[], &away());
    r.n.status(&[agent("board", "Board", vec![item("n1", "Ship it?")])], &away());
    r.n.flush(&away());
    assert_eq!(r.posted().len(), 1);
}

#[test]
fn looking_at_it_by_flush_time_drops_the_banner() {
    let mut r = rig();
    *r.focused.borrow_mut() = true;
    r.n.status(&[], &away());
    r.n.status(&[agent("board", "Board", vec![item("n1", "Ship it?")])], &away());
    r.n.flush(&Screen { view: Some(View::Agent("board".into())), ..Default::default() });
    assert!(r.posted().is_empty());
}

#[test]
fn a_burst_becomes_one_banner() {
    let mut r = rig();
    r.n.status(&[], &away());
    r.n.status(&[agent("board", "Board", vec![item("a", "x"), item("b", "y")]), agent("shop", "Shop", vec![item("c", "z")])], &away());
    r.n.flush(&away());
    let posted = r.posted();
    assert_eq!(posted.len(), 1);
    assert_eq!((posted[0].title.as_str(), posted[0].body.as_str()), ("3 things need you", "Board, Shop"));
    assert_eq!(posted[0].target, Target::Focus);
    // The next one is a new window.
    r.n.status(&[agent("shop", "Shop", vec![item("c", "z"), item("d", "w")])], &away());
    r.n.flush(&away());
    assert_eq!(r.posted().len(), 2);
    assert_eq!(r.posted()[1].body, "w");
}

#[test]
fn a_burst_about_one_place_opens_it() {
    let mut r = rig();
    r.n.status(&[], &away());
    r.n.event(&fail_event(1, "board-4"), Some("Board"), &away());
    r.n.event(&fail_event(2, "board-4"), Some("Board"), &away());
    r.n.flush(&away());
    assert_eq!(r.posted().len(), 1);
    assert_eq!(r.posted()[0].target, Target::Thread { agent: "board".into(), thread: "board-4".into() });
}

#[test]
fn failures_notify_once_per_event() {
    let mut r = rig();
    r.n.event(&fail_event(5, "board-4"), Some("Board"), &away());
    // Replayed after a reconnect: the same seq (or an older one) is ignored.
    r.n.event(&fail_event(5, "board-4"), Some("Board"), &away());
    r.n.event(&fail_event(4, "board-9"), Some("Board"), &away());
    r.n.flush(&away());
    let posted = r.posted();
    assert_eq!(posted.len(), 1);
    assert_eq!((posted[0].title.as_str(), posted[0].body.as_str()), ("Board", "A thread failed: boom"));
    // Not an error, or not a state event.
    let mut ok = fail_event(6, "board-4");
    ok.state = Some("running".into());
    r.n.event(&ok, Some("Board"), &away());
    r.n.flush(&away());
    assert_eq!(r.posted().len(), 1);
    // An agent's own thread is "the agent".
    r.n.event(&fail_event(7, "board-agent"), Some("Board"), &away());
    r.n.flush(&away());
    assert_eq!(r.posted()[1].body, "The agent failed: boom");
    assert_eq!(r.posted()[1].target, Target::Agent("board".into()));
}

#[test]
fn only_an_answer_to_the_users_message_notifies() {
    let mut r = rig();
    // An answer with no message of the user's before it (Orchestrator reacting to a report).
    r.n.transcript(&[Entry::Reply { id: "e1", text: "Board finished." }], &away());
    r.n.flush(&away());
    assert!(r.posted().is_empty());
    r.n.transcript(&[Entry::User, Entry::Reply { id: "e3", text: "Sent to Board." }], &away());
    r.n.flush(&away());
    assert_eq!(r.posted().len(), 1);
    assert_eq!((r.posted()[0].title.as_str(), r.posted()[0].body.as_str()), ("Orchestrator", "Sent to Board."));
    assert_eq!(r.posted()[0].target, Target::Dispatch);
    // Reading the same entry twice does not repeat it.
    r.n.transcript(&[Entry::User, Entry::Reply { id: "e3", text: "Sent to Board." }], &away());
    r.n.flush(&away());
    assert_eq!(r.posted().len(), 1);
    // The user is looking at the feed: no banner.
    *r.focused.borrow_mut() = true;
    r.n.transcript(&[Entry::User, Entry::Reply { id: "e5", text: "Done." }], &away());
    r.n.flush(&away());
    assert_eq!(r.posted().len(), 1);
}

#[test]
fn select_cards_notify_but_text_prompts_do_not() {
    let mut r = rig();
    let select = DispatchDialog { id: "d1".into(), method: "select".into(), title: "Which agent is this for?".into(), ..Default::default() };
    r.n.dialog(&select, &Screen { view: Some(View::Settings), ..Default::default() });
    r.n.dialog(&select, &Screen::default());
    r.n.dialog(&DispatchDialog { id: "d2".into(), method: "input".into(), title: "Name?".into(), ..Default::default() }, &Screen::default());
    r.n.flush(&Screen::default());
    assert_eq!(r.posted().len(), 1);
    assert_eq!(r.posted()[0].body, "Which agent is this for?");
    assert_eq!(r.posted()[0].target, Target::Dispatch);
}

#[test]
fn switched_off_kinds_and_the_master_stay_quiet_and_do_not_notify_later() {
    let mut r = rig();
    r.n.set_off(["failure".to_string()]);
    r.n.event(&fail_event(1, "board-4"), Some("Board"), &away());
    r.n.flush(&away());
    assert!(r.posted().is_empty());
    assert!(r.n.enabled(Kind::NeedsYou) && !r.n.enabled(Kind::Failure));

    r.n.set_off([ALL.to_string()]);
    r.n.status(&[], &away());
    r.n.status(&[agent("board", "Board", vec![item("n1", "Ship it?")])], &away());
    r.n.flush(&away());
    assert!(r.posted().is_empty());
    // Switching back on does not announce what arrived while off.
    r.n.set_off(Vec::new());
    r.n.status(&[agent("board", "Board", vec![item("n1", "Ship it?")])], &away());
    r.n.flush(&away());
    assert!(r.posted().is_empty());
}

#[test]
fn toggling_adds_and_removes_entries() {
    let mut n = Notifier::with_sink(Box::new(Fake::default()));
    assert_eq!(n.toggled("reply"), vec!["reply"]);
    n.set_off(["reply".to_string(), ALL.to_string()]);
    assert_eq!(n.toggled(ALL), vec!["reply"]);
    assert!(!n.master_on());
}

#[test]
fn bodies_are_plain_and_short() {
    let long = "word ".repeat(100);
    let body = clip(&format!("**Bold** [link](http://x) {long}"));
    assert!(body.starts_with("Bold link word"));
    assert!(body.chars().count() <= BODY_MAX);
    assert!(body.ends_with('…'));
}

#[test]
fn targets_round_trip_through_the_banner_info() {
    let targets = [
        Target::Focus,
        Target::Dispatch,
        Target::Agent("board".into()),
        Target::Need { agent: "board".into(), item: "n1".into() },
        Target::Review("board-4".into()),
        Target::Thread { agent: "board".into(), thread: "board-4".into() },
    ];
    for t in targets {
        let info = t.to_info();
        let back = Target::from_info(|k| info.iter().find(|(n, _)| *n == k).map(|(_, v)| v.clone()));
        assert_eq!(back, t);
    }
    assert_eq!(Target::from_info(|_| None), Target::Focus);
}

#[test]
fn a_click_opens_the_place() {
    let mut s = App::default();
    s.open_notification(&Target::Dispatch);
    assert_eq!(s.view, View::Dispatch);
    s.open_notification(&Target::Agent("board".into()));
    assert_eq!(s.view, View::Agent("board".into()));
    s.open_notification(&Target::Review("board-4".into()));
    assert_eq!(s.review.as_ref().map(|r| r.thread_id.as_str()), Some("board-4"));
    let shown = Screen { review: Some("board-4".into()), ..Default::default() };
    assert!(shown.shows(&Target::Review("board-4".into())));
}

#[test]
fn the_settings_toggle_stores_the_list_and_applies_it() {
    let mut s = App::default();
    s.toggle_notifications("reply");
    assert!(!s.notifier.enabled(Kind::Reply));
    s.toggle_notifications("reply");
    assert!(s.notifier.enabled(Kind::Reply));
    s.toggle_notifications(ALL);
    assert!(!s.notifier.master_on());
}

#[test]
fn parked_items_never_notify_not_even_when_unparked() {
    let mut r = rig();
    r.n.status(&[], &away());
    let mut parked = item("n1", "Maybe later?");
    parked.parked_at = Some("2026-11-24T17:00:00Z".into());
    r.n.status(&[agent("board", "Board", vec![parked])], &away());
    r.n.status(&[agent("board", "Board", vec![item("n1", "Maybe later?")])], &away());
    r.n.flush(&away());
    assert!(r.posted().is_empty());
}
