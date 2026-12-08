use super::*;
use rune::{Env, Mods, Runtime};

fn key(k: Key) -> KeyEvent {
    KeyEvent { key: k, mods: Mods::default() }
}
fn letter(c: &str) -> KeyEvent {
    key(Key::Text(c.into()))
}

/// The board sample: every column, a question and a failure. No helmd: an action that reaches
/// for it leaves "not connected" on its task (`tasks.error`), which is how a test sees it ran.
fn app(scene: fn(&mut App)) -> Runtime<App> {
    let mut s = App::default();
    scene(&mut s);
    let mut rt = Runtime::new(s, crate::view::view, (1400.0, 900.0), Env::new(true, 1.0));
    rt.on_key = Some(crate::on_key);
    rt.poll = Some(crate::poll);
    settle(&mut rt);
    rt
}

fn settle(rt: &mut Runtime<App>) {
    for i in 0..4 {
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

/// Drag a card onto an element (a column or the strip), in steps, and drop it.
fn drag(rt: &mut Runtime<App>, card: &str, onto: &str) {
    let (x, y) = rt.find(&card_key(card)).unwrap_or_else(|| panic!("no card {card}"));
    let (tx, ty) = rt.find(onto).unwrap_or_else(|| panic!("no {onto}"));
    rt.pointer_move(x, y);
    rt.frame(1.0 / 60.0);
    rt.pointer_down(x, y);
    for i in 1..=6 {
        let f = i as f32 / 6.0;
        rt.pointer_move(x + (tx - x) * f, y + (ty - y) * f);
        rt.frame(1.0 / 60.0);
    }
    assert!(rt.state.board.drag.is_some() && rt.find("board-drag").is_some(), "the card lifts and follows the pointer");
    rt.pointer_up(tx, ty);
    settle(rt);
}

/// A key, then a frame: the runtime queues keys for the next one.
fn hit(rt: &mut Runtime<App>, ev: KeyEvent) {
    rt.key(ev);
    rt.frame(1.0 / 60.0);
}

fn info(rt: &Runtime<App>, id: &str) -> TaskInfo {
    rt.state.board_list().iter().find(|t| t.task.id == id).cloned().unwrap_or_else(|| panic!("no task {id}"))
}

fn attempted(rt: &Runtime<App>, id: &str) -> bool {
    rt.state.tasks.error.as_ref().is_some_and(|(t, _)| t == id)
}

#[test]
fn columns_and_rules() {
    let tasks = crate::sample::board_tasks();
    let get = |id: &str| tasks.iter().find(|t| t.task.id == id).unwrap().clone();
    assert_eq!(Column::of("needs_input"), Some(Column::Needs));
    assert_eq!(Column::of("failed"), Some(Column::Needs));
    assert_eq!(Column::of("cancelled"), None, "cancelled folds under Done");
    let blocked: Vec<&str> = column_tasks(&tasks, Column::Blocked).iter().map(|t| t.task.id.as_str()).collect();
    assert_eq!(blocked, ["board-6", "board-7", "board-8"], "blockers that already run first");
    let done: Vec<&str> = column_tasks(&tasks, Column::Done).iter().map(|t| t.task.id.as_str()).collect();
    assert_eq!(done, ["board-10", "board-2"], "Done newest first");

    assert_eq!(drop_rule(&get("board-5"), Target::Col(Column::Running)), Move::Start);
    assert_eq!(drop_rule(&get("board-3"), Target::Col(Column::Done)), Move::Accept);
    assert_eq!(drop_rule(&get("board-5"), Target::Col(Column::Ready)), Move::Stay);
    assert_eq!(drop_rule(&get("board-5"), Target::Cancel), Move::Cancel { confirm: false });
    assert_eq!(drop_rule(&get("board-4"), Target::Cancel), Move::Cancel { confirm: true }, "stopping a run asks");
    for (id, to) in [
        ("board-6", Column::Running),
        ("board-5", Column::Done),
        ("board-4", Column::Done),
        ("board-3", Column::Running),
        ("board-2", Column::Ready),
        ("board-9", Column::Blocked),
    ] {
        assert!(matches!(drop_rule(&get(id), Target::Col(to)), Move::Refuse(_)), "{id} → {to:?} is refused");
    }
    let Move::Refuse(why) = drop_rule(&get("board-6"), Target::Col(Column::Ready)) else { panic!() };
    assert!(why.contains("board-3"), "a blocked card names what it waits on: {why}");
    assert!(matches!(drop_rule(&get("board-2"), Target::Cancel), Move::Refuse(_)), "a finished task cannot be cancelled");
    assert!(!compact(COMPACT_OVER) && compact(COMPACT_OVER + 1));
    assert_eq!(shown(Column::Done, 30, false), DONE_SHOWN);
    assert_eq!(shown(Column::Done, 30, true), 30);
}

/// The toggle opens the board over the window; Esc and List go back.
#[test]
fn opens_and_closes() {
    let mut rt = app(crate::sample::tasks);
    assert!(rt.find("board").is_none());
    press(&mut rt, "tasks-view-board");
    assert!(rt.state.is_board_open() && rt.find("board").is_some(), "the toggle opens the board");
    assert!(rt.find("nav-dispatch").is_none(), "over the whole window");
    for c in Column::ALL {
        assert!(rt.find(&format!("board-col-{}", c.slug())).is_some(), "{c:?} column");
    }
    rt.key(key(Key::Escape));
    settle(&mut rt);
    assert!(!rt.state.is_board_open() && rt.find("tasks").is_some(), "Esc goes back to the pane");
    press(&mut rt, "tasks-view-board");
    press(&mut rt, "board-view-list");
    assert!(!rt.state.is_board_open(), "List goes back too");
}

#[test]
fn empty_board() {
    let rt = app(crate::sample::board_empty);
    assert!(rt.find("board-empty").is_some() && rt.find("board-plan").is_some());
    assert!(rt.find("board-col-ready").is_none());
}

/// Ready → Running starts the task; a refused drop says why and changes nothing.
#[test]
fn drag_start_and_refuse() {
    let mut rt = app(crate::sample::board);
    drag(&mut rt, "board-5", "board-col-running");
    assert!(rt.state.board.drag.is_none() && rt.find("board-drag").is_none(), "the drop ends the drag");
    assert!(attempted(&rt, "board-5"), "the drop called thread.start");

    rt.state.tasks.error = None;
    drag(&mut rt, "board-6", "board-col-running");
    assert!(!attempted(&rt, "board-6"), "nothing ran");
    let n = rt.state.board.notice.clone().expect("the refusal is shown");
    assert!(n.contains("board-6") && n.contains("waits on"), "{n}");
    assert!(rt.find("board-notice").is_some());
    assert_eq!(info(&rt, "board-6").phase, "blocked");
}

/// Reported → Done asks first, with the outcome to edit; Keep backs out, Accept sends.
#[test]
fn drag_accept_confirms() {
    let mut rt = app(crate::sample::board);
    drag(&mut rt, "board-3", "board-col-done");
    assert!(rt.state.board.confirm.as_ref().is_some_and(|c| c.kind == ConfirmKind::Accept && c.task_id == "board-3"));
    assert!(rt.find("board-confirm-outcome").is_some() && !attempted(&rt, "board-3"), "it asks before it sends");
    rt.key(key(Key::Escape));
    settle(&mut rt);
    assert!(rt.state.board.confirm.is_none() && rt.state.is_board_open(), "Esc closes the confirmation, not the board");

    drag(&mut rt, "board-3", "board-col-done");
    press(&mut rt, "board-confirm-ok");
    assert!(rt.state.board.confirm.is_none() && attempted(&rt, "board-3"), "Accept sends task.update");
}

/// The cancel strip: a ready task cancels at once, a running one asks.
#[test]
fn drag_cancel() {
    let mut rt = app(crate::sample::board);
    drag(&mut rt, "board-9", "board-cancel-strip");
    assert!(rt.state.board.confirm.is_none() && attempted(&rt, "board-9"), "a task that never ran cancels at once");
    rt.state.tasks.error = None;
    drag(&mut rt, "board-4", "board-cancel-strip");
    assert!(rt.state.board.confirm.as_ref().is_some_and(|c| c.kind == ConfirmKind::Cancel), "stopping a run asks");
    assert!(!attempted(&rt, "board-4"));
    rt.key(key(Key::Enter));
    settle(&mut rt);
    assert!(rt.state.board.confirm.is_none() && attempted(&rt, "board-4"));
}

/// Updates wait for the drop: the board draws the list as it was when the drag began.
#[test]
fn drag_holds_the_list() {
    let mut rt = app(crate::sample::board);
    let (x, y) = rt.find(&card_key("board-9")).unwrap();
    rt.pointer_move(x, y);
    rt.frame(1.0 / 60.0);
    rt.pointer_down(x, y);
    rt.pointer_move(x + 30.0, y + 10.0);
    rt.frame(1.0 / 60.0);
    assert!(rt.state.board.drag.is_some());
    rt.state.tasks.by_agent.get_mut("board").unwrap().retain(|t| t.task.id != "board-5");
    rt.frame(1.0 / 60.0);
    assert!(rt.find(&card_key("board-5")).is_some(), "the update waits");
    rt.pointer_up(x + 30.0, y + 10.0);
    settle(&mut rt);
    assert!(rt.find(&card_key("board-5")).is_none(), "and lands after the drop");
}

/// J/K/H/L walk the cards, 1–6 jump to a column, S/X act on the selection, Enter opens the sheet.
#[test]
fn keys() {
    let mut rt = app(crate::sample::board);
    hit(&mut rt, letter("j"));
    assert_eq!(rt.state.board.sel.as_deref(), Some("board-6"), "the first key selects the first card");
    hit(&mut rt, letter("j"));
    assert_eq!(rt.state.board.sel.as_deref(), Some("board-7"));
    hit(&mut rt, letter("l"));
    assert_eq!(rt.state.board.sel.as_deref(), Some("board-9"), "the same row of the next column");
    hit(&mut rt, letter("k"));
    assert_eq!(rt.state.board.sel.as_deref(), Some("board-5"));
    hit(&mut rt, key(Key::Right));
    assert_eq!(rt.state.board.sel.as_deref(), Some("board-4"));
    hit(&mut rt, letter("5"));
    assert_eq!(rt.state.board.sel.as_deref(), Some("board-3"));
    settle(&mut rt);
    assert!(rt.find("board-actions-board-3").is_some() && rt.find("board-accept-board-3").is_some(), "the selection's actions");

    hit(&mut rt, letter("2"));
    hit(&mut rt, letter("s"));
    assert!(attempted(&rt, "board-5"), "S starts a ready task");
    rt.state.tasks.error = None;

    hit(&mut rt, letter("3"));
    hit(&mut rt, letter("x"));
    assert!(rt.state.board.confirm.as_ref().is_some_and(|c| c.task_id == "board-4" && c.kind == ConfirmKind::Cancel));
    hit(&mut rt, key(Key::Escape));
    assert!(rt.state.board.confirm.is_none() && rt.state.is_board_open());

    hit(&mut rt, key(Key::Enter));
    settle(&mut rt);
    assert!(rt.state.tasks.sheet.is_some(), "Enter opens the task sheet");
    hit(&mut rt, key(Key::Escape));
    settle(&mut rt);
    assert!(rt.state.tasks.sheet.is_none() && rt.state.is_board_open(), "Esc closes the sheet first");
    hit(&mut rt, key(Key::Escape));
    assert!(!rt.state.is_board_open());
}

/// A selected card outlines its blockers and dependents; its actions sit below its text.
#[test]
fn selection_marks_and_actions() {
    let mut rt = app(crate::sample::board_selected);
    settle(&mut rt);
    let cancel = rt.find("board-cancel-board-6").expect("the selected card's cancel");
    let chip = rt.find("board-after-board-6").expect("its blocker chip");
    assert!(cancel.1 > chip.1, "the actions sit under the card's text");
    assert!(rt.find("board-cancel-board-7").is_none(), "only the selection has actions");
}

/// 70 tasks: compact columns, Show more, the Cancelled fold.
#[test]
fn crowded() {
    let mut rt = app(crate::sample::board_crowded);
    let blocked = column_tasks(rt.state.board_list(), Column::Blocked).len();
    assert!(compact(blocked), "the sample crowds Blocked");
    let done = column_tasks(rt.state.board_list(), Column::Done).len();
    assert!(done > DONE_SHOWN && rt.find("board-more-done").is_some());
    let before = rt.state.board_grid()[5].len();
    // The button sits under eight full cards, below the fold: a tall window shows it.
    rt.set_viewport((1400.0, 2400.0), 1.0);
    settle(&mut rt);
    press(&mut rt, "board-more-done");
    assert!(rt.state.board_grid()[5].len() > before, "Show more shows the rest");
    assert!(rt.find("board-cancelled-fold").is_some());
}
