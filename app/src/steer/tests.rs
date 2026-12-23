use super::*;
use crate::state::View;
use rune::{Env, Runtime, TextEdit};
use serde_json::Value;

fn settle(rt: &mut Runtime<App>) {
    for i in 0..4 {
        rt.frame(if i == 0 { 1.0 / 60.0 } else { 0.25 });
    }
}

fn app(f: impl FnOnce(&mut App)) -> Runtime<App> {
    let mut s = App::default();
    crate::sample::thread(&mut s);
    f(&mut s);
    s.client = None;
    let mut rt = Runtime::new(s, crate::view::view, (1400.0, 900.0), Env::new(true, 1.0));
    rt.on_key = Some(crate::on_key);
    settle(&mut rt);
    rt
}

fn click(rt: &mut Runtime<App>, key: &str) {
    let (x, y) = rt.find(key).unwrap_or_else(|| panic!("no {key}"));
    rt.pointer_move(x, y);
    rt.frame(1.0 / 60.0);
    rt.pointer_down(x, y);
    rt.pointer_up(x, y);
    settle(rt);
}

fn calls(rt: &Runtime<App>, method: &str) -> Vec<Value> {
    rt.state.calls.borrow().iter().filter(|c| c.0 == method).map(|c| c.1.clone()).collect()
}

fn draft(rt: &mut Runtime<App>) {
    rt.update(|s, _| {
        s.compose.drafts.insert("board-4".into(), TextEdit::new("use v2"));
    });
    settle(rt);
}

#[test]
fn a_running_command_is_cancelled_from_its_row_without_opening_it() {
    let mut rt = app(|_| {});
    let toggled = rt.state.thread.as_ref().unwrap().toggled.clone();
    click(&mut rt, "cancel-call-c7");
    let want = json!({ "threadId": "board-4", "toolCallId": "c7" });
    assert_eq!(calls(&rt, "thread.cancelTool"), [want]);
    assert!(calls(&rt, "thread.stop").is_empty(), "the run is not stopped");
    assert_eq!(rt.state.thread.as_ref().unwrap().toggled, toggled, "the row does not toggle");
    // While it is on its way, neither place sends it again.
    click(&mut rt, "cancel-live");
    assert_eq!(calls(&rt, "thread.cancelTool").len(), 1);
}

#[test]
fn the_live_line_cancels_the_same_command() {
    let mut rt = app(|_| {});
    click(&mut rt, "cancel-live");
    assert_eq!(calls(&rt, "thread.cancelTool")[0]["toolCallId"], "c7");
}

#[test]
fn only_a_running_shell_command_can_be_cancelled() {
    let step = |tool: &str| ActivityStep { text: "x".into(), tool: Some(tool.into()), tool_call_id: Some("c".into()), ..Default::default() };
    let mut a = ThreadActivity { doing: "x".into(), recent: vec![step("bash")], ..Default::default() };
    assert!(current_command(&a).is_some());
    a.recent[0].duration_ms = Some(5);
    assert!(current_command(&a).is_none(), "it finished");
    a.recent = vec![step("web_search")];
    assert!(current_command(&a).is_none(), "no process to end");
    a.recent = vec![ActivityStep { tool_call_id: None, ..step("bash") }];
    assert!(current_command(&a).is_none(), "an older helmd");
}

#[test]
fn the_menu_picks_how_the_next_message_is_delivered_once() {
    let mut rt = app(|_| {});
    draft(&mut rt);
    click(&mut rt, "send-mode-thread-board-4-trigger");
    click(&mut rt, "send-mode-thread-board-4-option-interrupt");
    assert_eq!(rt.state.steer.mode("thread-board-4"), Mode::Interrupt);
    click(&mut rt, "thread-composer-send");
    assert_eq!(calls(&rt, "thread.send")[0]["mode"], "interrupt");
    assert_eq!(rt.state.steer.mode("thread-board-4"), Mode::Queue, "one message only");
}

#[test]
fn an_idle_thread_gets_a_plain_send() {
    let mut rt = app(|s| s.thread.as_mut().unwrap().read.as_mut().unwrap().thread.state = "idle".into());
    rt.update(|s, _| s.steer.pick("thread-board-4", Mode::Interrupt));
    draft(&mut rt);
    assert!(rt.find("send-mode-thread-board-4-trigger").is_none());
    click(&mut rt, "thread-composer-send");
    assert!(calls(&rt, "thread.send")[0].get("mode").is_none(), "picked while it ran, sent after");
}

#[test]
fn an_agent_pane_steers_through_the_to_command() {
    let mut s = App::default();
    s.view = View::Agent("board".into());
    s.steer.pick("agent-board", Mode::Steer);
    assert_eq!(s.outgoing("stop"), "/to board stop", "idle: a plain message");
    s.activity = vec![ThreadActivity { thread_id: "board-agent".into(), agent_id: "board".into(), role: "agent".into(), ..Default::default() }];
    assert_eq!(s.outgoing("stop"), "/to board !steer stop");
    assert_eq!(s.outgoing("!queue later"), "/to board !queue later", "a typed directive wins");
    assert_eq!(s.outgoing("/agents"), "/agents");
}

#[test]
fn the_activity_strip_offers_it_for_a_command_that_runs_too_long() {
    let at = |mins: i64| crate::activity::format_iso_ms(crate::activity::now_ms() - mins * 60_000);
    let strip = |mins: i64| {
        app(|s| {
            s.view = View::Dispatch;
            s.feed.transcript = true;
            s.thread = None;
            s.activity[0].doing_since = at(mins);
        })
    };
    assert!(strip(5).find("cancel-command-board-4").is_none());
    let mut rt = strip(25);
    click(&mut rt, "cancel-command-board-4");
    assert_eq!(calls(&rt, "thread.cancelTool")[0]["threadId"], "board-4");
    assert!(rt.state.thread.is_none(), "the row does not open the thread");
}

#[test]
fn at_a_narrow_width_escape_closes_the_menu_before_the_pane() {
    for width in [1400.0, 1000.0, 820.0, 640.0] {
        let mut rt = app(|_| {});
        rt.poll = Some(crate::poll);
        rt.set_viewport((width, 700.0), 1.0);
        settle(&mut rt);
        draft(&mut rt);
        let id = thread_target("board-4");
        assert!(rt.find(&format!("send-mode-{id}-trigger")).is_some(), "{width}: no menu button");
        click(&mut rt, &format!("send-mode-{id}-trigger"));
        assert!(rt.state.steer.open.is_some(), "{width}: the menu opens");
        let trigger = format!("send-mode-{id}-trigger");
        for key in ["thread-composer-send", "cancel-live", &trigger] {
            let (x, _) = rt.find(key).unwrap_or_else(|| panic!("{width}: no {key}"));
            assert!(x < width, "{width}: {key} is off the window at {x}");
        }
        let esc = rune::KeyEvent { key: rune::Key::Escape, mods: Default::default() };
        rt.key(esc.clone());
        settle(&mut rt);
        assert!(rt.state.steer.open.is_none(), "{width}: Esc closes the menu");
        assert!(rt.state.thread.is_some(), "{width}: and leaves the pane");
        rt.key(esc);
        settle(&mut rt);
        assert!(rt.state.thread.is_none(), "{width}: the next Esc closes the pane");
    }
}

#[test]
fn the_agent_composers_menu_is_not_drawn_over_a_pane_that_took_its_place() {
    let mut rt = app(|_| {});
    rt.poll = Some(crate::poll);
    rt.update(|s, _| s.steer.open = Some(agent_target("helm")));
    rt.set_viewport((640.0, 700.0), 1.0);
    settle(&mut rt);
    let mut layer = Vec::new();
    let fit_swapped = crate::view::pane_in_place(&rt.state);
    assert!(fit_swapped);
    crate::steer::layer(&rt.state, rune_theme_opencode::kit(true), fit_swapped, &mut layer);
    assert!(layer.is_empty());
}
