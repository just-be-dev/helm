use super::*;
use rune::{Env, Runtime};
use serde_json::Value;

/// The trail is one for the process: tests that read it take turns (others only add a few).
static TRAIL_TURN: std::sync::Mutex<()> = std::sync::Mutex::new(());

fn turn() -> std::sync::MutexGuard<'static, ()> {
    TRAIL_TURN.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
}

fn temp_dir(tag: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("helm-crashes-{tag}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

/// A crash file as the hook writes one, with a backtrace in std's format.
fn sample(at: &str) -> CrashFile {
    CrashFile {
        version: 1,
        at: at.to_string(),
        message: "end byte index 8 is not a char boundary; it is inside '·' (bytes 7..9 of string)".into(),
        location: Some("src/links.rs:87:109".into()),
        thread: Some("main".into()),
        backtrace: [
            "   0: std::backtrace::Backtrace::force_capture",
            "             at /rustc/abc/library/std/src/backtrace.rs:312:9",
            "   1: helm_app::crash::capture",
            "             at ./src/crash.rs:180:20",
            "   2: core::str::slice_error_fail",
            "   3: helm_app::links::autolink_line",
            "             at ./src/links.rs:87:109",
            "   4: helm_app::links::autolink",
            "             at ./src/links.rs:61:13",
            "   5: rune::runtime::frame",
        ]
        .join("\n"),
        commit: "f86a42c".into(),
        app_version: "0.1.0".into(),
        pid: 42,
        view: "Orchestrator (feed)".into(),
        window: [1180.0, 760.0],
        trail: vec![
            Crumb { at: "2026-12-17T19:22:30.000Z".into(), what: "view Orchestrator (feed)".into(), seq: 0 },
            Crumb {
                at: "2026-12-17T19:22:35.000Z".into(),
                what: "press need-helm-d6fbff86-chip (button \"Open crew thread helm-76\")".into(),
                seq: 0,
            },
            Crumb { at: "2026-12-17T19:22:35.100Z".into(), what: "open thread helm-76".into(), seq: 0 },
        ],
        ..Default::default()
    }
}

fn scene(dir: &Path) -> Runtime<App> {
    let mut s = App::default();
    crate::sample::feed(&mut s);
    s.crash.load(dir.to_path_buf());
    let mut rt = Runtime::new(s, crate::view::view, (1180.0, 1400.0), Env::new(true, 1.0));
    settle(&mut rt);
    rt
}

fn settle(rt: &mut Runtime<App>) {
    for _ in 0..4 {
        rt.frame(0.25);
    }
}

fn click(rt: &mut Runtime<App>, key: &str) {
    let (x, y) = rt.find(key).unwrap_or_else(|| panic!("no {key}"));
    rt.pointer_move(x, y);
    rt.frame(1.0 / 60.0);
    rt.pointer_down(x, y);
    rt.pointer_up(x, y);
    settle(rt);
}

/// Answer the oldest helmd call made without a client: its method and params.
fn reply(rt: &mut Runtime<App>, result: Value) -> (String, Value) {
    let (method, params, done) = rt.state.calls.borrow_mut().remove(0);
    rt.update(move |s, tx| done(s, tx, Ok(result)));
    settle(rt);
    (method, params)
}

fn read(path: &Path) -> CrashFile {
    serde_json::from_slice(&std::fs::read(path).unwrap()).unwrap()
}

#[test]
fn the_panic_hook_writes_a_well_formed_file() {
    let _turn = turn();
    let dir = temp_dir("hook");
    install(dir.clone());
    let joined = std::thread::Builder::new()
        .name("crash-test".into())
        .spawn(|| {
            record("open thread hook-1");
            panic!("boom · {}", 7)
        })
        .unwrap()
        .join();
    // Back to the default hook for the other tests.
    let _ = std::panic::take_hook();
    assert!(joined.is_err());
    // Other tests may panic at the same time: find this one's file.
    let files = pending(&dir);
    let (path, f) = files.iter().find(|(_, f)| f.message == "boom · 7").expect("a crash file for the panic");
    assert!(path.file_name().unwrap().to_string_lossy().ends_with(&format!("-{}.json", std::process::id())), "{path:?}");
    assert_eq!(f.version, 1);
    assert!(f.location.as_deref().is_some_and(|l| l.contains("crash/tests.rs")), "{:?}", f.location);
    assert_eq!(f.thread.as_deref(), Some("crash-test"));
    assert!(f.backtrace.contains("helm_app::crash::tests"), "a force-captured backtrace: {}", f.backtrace);
    assert_eq!(f.commit, COMMIT);
    assert_eq!(f.app_version, VERSION);
    assert_eq!(f.pid, std::process::id());
    assert!(f.at.ends_with('Z') && f.at.len() == 24, "{}", f.at);
    assert!(f.trail.iter().any(|c| c.what == "open thread hook-1"), "{:?}", f.trail);
    assert!(f.sent_at.is_none() && f.dismissed_at.is_none());
    // Written whole (no temp file left behind) and as JSON with camelCase keys.
    let raw: Value = serde_json::from_slice(&std::fs::read(path).unwrap()).unwrap();
    assert!(raw.get("appVersion").is_some() && raw.get("sentAt").is_none(), "{raw}");
    assert!(std::fs::read_dir(&dir).unwrap().all(|e| !e.unwrap().path().to_string_lossy().ends_with(".tmp")));
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn the_trail_keeps_the_last_fifty() {
    let _turn = turn();
    for i in 0..(TRAIL_LEN + 20) {
        record(format!("trail-test {i}"));
    }
    let t = trail();
    assert!(t.len() <= TRAIL_LEN);
    // Other tests add to it too; this test's newest is there and its oldest are gone.
    assert!(t.iter().any(|c| c.what == format!("trail-test {}", TRAIL_LEN + 19)));
    assert!(!t.iter().any(|c| c.what == "trail-test 0"));
}

#[test]
fn a_press_is_named_by_its_element_key() {
    let _turn = turn();
    let dir = temp_dir("press");
    let mut rt = scene(&dir);
    click(&mut rt, "need-board-n1-chip");
    let t = trail();
    assert!(t.iter().any(|c| c.what.starts_with("press need-board-n1-chip (button")), "{t:?}");
    assert!(t.iter().any(|c| c.what == "open thread board-3"), "{t:?}");
}

#[test]
fn launch_with_a_pending_crash_file_shows_the_notice() {
    let dir = temp_dir("notice");
    let rt = scene(&dir);
    assert!(rt.find("crash-report").is_none(), "no crash, no notice");
    write_new(&dir, &sample("2026-12-17T19:22:36.000Z")).unwrap();
    let rt2 = scene(&dir);
    assert!(rt2.find("crash-report").is_some());
    for key in ["crash-report-send", "crash-report-always", "crash-report-dismiss", "crash-report-what"] {
        assert!(rt2.find(key).is_some(), "{key}");
    }
    // Not a modal: the feed is still there.
    assert!(rt2.find("need-board-n1-chip").is_some());
    drop(rt);
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn send_goes_to_agent_helm_and_the_file_is_not_offered_again() {
    let dir = temp_dir("send");
    let path = write_new(&dir, &sample("2026-12-17T19:22:36.000Z")).unwrap();
    let mut rt = scene(&dir);
    rt.state.calls.borrow_mut().clear();
    click(&mut rt, "crash-report-send");
    let agents = json!({ "agents": [
        { "agent": { "id": "docs", "name": "Docs", "state": "active" }, "digest": {} },
        { "agent": { "id": "helm", "name": "Helm", "state": "active" }, "digest": {} },
    ] });
    assert_eq!(reply(&mut rt, agents).0, "agent.list");
    let (method, params) = reply(&mut rt, json!({}));
    assert_eq!(method, "dispatch.send");
    let text = params["text"].as_str().unwrap();
    assert!(text.starts_with("/to helm Helm.app crashed (a Rust panic)."), "{text}");
    for want in [
        "panicked at `src/links.rs:87:109` on thread `main`",
        "not a char boundary",
        "App commit: `f86a42c`",
        "View: Orchestrator (feed); window 1180×760 points",
        "helm_app::links::autolink_line\n             at ./src/links.rs:87:109",
        "19:22:35 press need-helm-d6fbff86-chip (button \"Open crew thread helm-76\")",
        "19:22:35 open thread helm-76",
    ] {
        assert!(text.contains(want), "missing {want:?} in:\n{text}");
    }
    assert!(!text.contains("helm_app::crash::capture") && !text.contains("rune::runtime"), "app frames only:\n{text}");
    // Marked sent, gone from the feed, and confirmed.
    let f = read(&path);
    assert!(f.sent_at.is_some());
    assert_eq!(f.sent_to.as_deref(), Some("helm"));
    assert!(rt.find("crash-report").is_none());
    assert_eq!(rt.state.notice.as_ref().map(|n| n.text.as_str()), Some("Sent the crash report to Helm"));
    // The next launch does not offer it again.
    let again = scene(&dir);
    assert!(again.state.crash.pending.is_empty());
    assert!(again.find("crash-report").is_none());
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn without_a_helm_agent_one_is_created_first() {
    let dir = temp_dir("create");
    write_new(&dir, &sample("2026-12-17T19:22:36.000Z")).unwrap();
    let mut rt = scene(&dir);
    rt.state.calls.borrow_mut().clear();
    click(&mut rt, "crash-report-send");
    let others = json!({ "agents": [{ "agent": { "id": "docs", "name": "Docs", "state": "active" }, "digest": {} }] });
    assert_eq!(reply(&mut rt, others).0, "agent.list");
    let (method, params) = reply(&mut rt, json!({ "agent": { "id": "helm", "name": "Helm" } }));
    assert_eq!((method.as_str(), params["name"].as_str()), ("agent.create", Some("Helm")));
    let at = rt.state.calls.borrow().iter().position(|c| c.0 == "dispatch.send").expect("sent after creating");
    rt.state.calls.borrow_mut().drain(..at);
    let (_, params) = reply(&mut rt, json!({}));
    assert!(params["text"].as_str().unwrap().starts_with("/to helm "));
    assert_eq!(rt.state.notice.as_ref().map(|n| n.text.as_str()), Some("Created a Helm agent and sent the crash report"));
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn a_failed_send_keeps_the_notice_with_the_reason() {
    let dir = temp_dir("fail");
    let path = write_new(&dir, &sample("2026-12-17T19:22:36.000Z")).unwrap();
    let mut rt = scene(&dir);
    rt.state.calls.borrow_mut().clear();
    click(&mut rt, "crash-report-send");
    let (_, _, done) = rt.state.calls.borrow_mut().remove(0);
    rt.update(move |s, tx| done(s, tx, Err(crate::client::RpcError { code: -1, message: "helmd is down".into() })));
    settle(&mut rt);
    assert!(rt.find("crash-report-error").is_some());
    assert!(!rt.state.crash.sending);
    assert!(read(&path).sent_at.is_none());
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn dismiss_marks_the_file_and_it_is_not_offered_again() {
    let dir = temp_dir("dismiss");
    let path = write_new(&dir, &sample("2026-12-17T19:22:36.000Z")).unwrap();
    let mut rt = scene(&dir);
    click(&mut rt, "crash-report-dismiss");
    assert!(rt.find("crash-report").is_none());
    assert!(read(&path).dismissed_at.is_some());
    assert!(pending(&dir).is_empty());
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn always_send_remembers_and_sends_on_the_next_connect() {
    let dir = temp_dir("always");
    write_new(&dir, &sample("2026-12-17T19:22:36.000Z")).unwrap();
    let mut rt = scene(&dir);
    rt.state.calls.borrow_mut().clear();
    click(&mut rt, "crash-report-always");
    assert!(dir.join(ALWAYS_SEND).exists());
    assert_eq!(rt.state.calls.borrow().first().map(|c| c.0.clone()).as_deref(), Some("agent.list"), "sends now");
    // A later crash: the next launch sends it once connected, without a click, once.
    write_new(&dir, &sample("2026-12-18T09:00:00.000Z")).unwrap();
    let mut s = App::default();
    s.crash.load(dir.clone());
    assert!(s.crash.always);
    s.crash_on_connect();
    assert_eq!(s.calls.borrow().len(), 1);
    assert_eq!(s.calls.borrow()[0].0, "agent.list");
    s.crash_on_connect();
    assert_eq!(s.calls.borrow().len(), 1, "only once a launch");
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn backtraces_are_trimmed_to_app_frames() {
    let f = sample("t");
    let trimmed = app_frames(&f.backtrace);
    assert_eq!(
        trimmed,
        "   3: helm_app::links::autolink_line\n             at ./src/links.rs:87:109\n   4: helm_app::links::autolink\n             at ./src/links.rs:61:13"
    );
    // A stripped build (no app frames): the start of it as is.
    assert_eq!(app_frames("   0: <unknown>\n   1: <unknown>"), "   0: <unknown>\n   1: <unknown>");
}

#[test]
fn several_crashes_go_in_one_message_newest_first() {
    let dir = temp_dir("several");
    write_new(&dir, &sample("2026-12-17T10:00:00.000Z")).unwrap();
    let mut newer = sample("2026-12-17T11:00:00.000Z");
    newer.message = "index out of bounds".into();
    newer.pid = 43;
    write_new(&dir, &newer).unwrap();
    let p = pending(&dir);
    assert_eq!(p.len(), 2);
    assert_eq!(p[0].1.message, "index out of bounds");
    let text = message(&p);
    assert!(text.contains("## Crash 1 of 2") && text.contains("## Crash 2 of 2"));
    assert!(text.find("index out of bounds").unwrap() < text.find("not a char boundary").unwrap());
    let _ = std::fs::remove_dir_all(&dir);
}
