//! Crash capture, and the report on the next launch.
//!
//! **Capture.** [`install`] (early in `main`, windowed runs only) sets a panic hook that writes
//! `$HELM_HOME/run/crashes/<time>-<pid>.json` ([`CrashFile`]): the panic message and location,
//! a force-captured backtrace, the app's commit, the view and window size, and the last
//! [`TRAIL_LEN`] UI actions (the trail). Then it runs the previous hook, so stderr and the exit
//! stay as they were. The trail is a small ring buffer behind a mutex: [`record`] (thread
//! opened), [`on_press`] (every mouse press, through the root's `on_any_press`; its element key
//! is filled in from the drawn elements before the click's action runs) and [`observe`] (the
//! view, once a frame; only a change is recorded). The hook only `try_lock`s it (for up to
//! 50 ms), so a panic while it is held still writes a file.
//!
//! Fatal signals (SIGSEGV, SIGABRT from native code) are not caught: a signal handler needs
//! `unsafe` (`sigaction`), which the app forbids, and the only async-signal-safe thing it could
//! do is write a marker without any of the context above. A Rust panic is what this covers;
//! `panic = "abort"` or a panic inside an `extern "C"` callback still runs the hook first.
//!
//! **Report.** On launch [`Crashes::load`] reads the files not yet sent or dismissed; the
//! Orchestrator pane (feed and transcript) shows one inline strip over the pinned items, "Helm crashed last time", with Send to
//! Helm agent, Always send and Dismiss ([`strip`]). Send goes to the Helm agent (id or alias
//! `helm`, else an agent in a Helm checkout; one is created when there is none, the way
//! annotations do, `markup.rs`) as one `dispatch.send` written for the agent to act on
//! ([`message`]). A sent file gets `sentAt`/`sentTo`, a dismissed one `dismissedAt`, so neither
//! is offered again. "Always send" leaves `always-send` in the crashes directory: later crashes go
//! on their own once helmd is connected. One click is the default because a crash file holds UI
//! text (labels of what was clicked) and the user may not want an agent spending on every crash.

use std::collections::VecDeque;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};

use rune::{El, Tx, col, row, text};
use rune_kit::{Button, ButtonVariant, ControlSize, Kit};
use serde::{Deserialize, Serialize};
use serde_json::json;

use crate::notice::Notice;
use crate::state::{App, View};

/// UI actions kept for the crash file.
pub const TRAIL_LEN: usize = 50;

/// The marker that turns on sending without asking.
pub const ALWAYS_SEND: &str = "always-send";

/// The app's commit (`build.rs`), and its package version.
pub const COMMIT: &str = env!("HELM_APP_COMMIT");
pub const VERSION: &str = env!("CARGO_PKG_VERSION");

/// One UI action, newest last.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct Crumb {
    /// ISO time.
    pub at: String,
    pub what: String,
    /// Matches a press to the element read that names it.
    #[serde(skip)]
    seq: u64,
}

/// What a crash leaves behind (`$HELM_HOME/run/crashes/*.json`).
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct CrashFile {
    pub version: u32,
    /// ISO time of the panic.
    pub at: String,
    pub message: String,
    /// `src/links.rs:87:109`.
    pub location: Option<String>,
    /// The panicking thread's name (`main`).
    pub thread: Option<String>,
    pub backtrace: String,
    pub commit: String,
    pub app_version: String,
    pub pid: u32,
    /// "Orchestrator (feed) · thread helm-76".
    pub view: String,
    /// Window points.
    pub window: [f32; 2],
    /// The last UI actions, oldest first.
    pub trail: Vec<Crumb>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sent_at: Option<String>,
    /// The agent it went to.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sent_to: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub dismissed_at: Option<String>,
}

// ------------------------------------------------------------------ the trail

struct Scene {
    view: String,
    window: [f32; 2],
}

static TRAIL: Mutex<VecDeque<Crumb>> = Mutex::new(VecDeque::new());
static SCENE: Mutex<Scene> = Mutex::new(Scene { view: String::new(), window: [0.0, 0.0] });
static SEQ: AtomicU64 = AtomicU64::new(1);

fn lock<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
}

fn push(what: String) -> u64 {
    let seq = SEQ.fetch_add(1, Ordering::Relaxed);
    let mut t = lock(&TRAIL);
    t.push_back(Crumb { at: now_iso(), what, seq });
    while t.len() > TRAIL_LEN {
        t.pop_front();
    }
    seq
}

/// Add a UI action to the trail ("open thread helm-76").
pub fn record(what: impl Into<String>) {
    push(what.into());
}

/// The trail as it is now, oldest first.
#[cfg(test)]
pub fn trail() -> Vec<Crumb> {
    lock(&TRAIL).iter().cloned().collect()
}

/// The view and window, once a frame from `view::view`; a new view goes on the trail.
pub fn observe(s: &App) {
    let view = describe_view(s);
    let window = s.lightbox.window;
    let mut scene = lock(&SCENE);
    scene.window = window;
    if scene.view != view {
        scene.view.clone_from(&view);
        drop(scene);
        push(format!("view {view}"));
    }
}

/// "Orchestrator (feed) · thread helm-76 · artifact panel".
pub fn describe_view(s: &App) -> String {
    let mut out = match &s.view {
        View::Dispatch if s.feed.transcript => "Orchestrator (transcript)".to_string(),
        View::Dispatch => "Orchestrator (feed)".to_string(),
        View::Agent(id) => format!("agent {id}"),
        View::AgentSettings(id) => format!("agent {id} settings"),
        View::Settings => "Settings".to_string(),
        View::Costs => "Costs".to_string(),
        View::Characters(id) => format!("agent {id} characters"),
    };
    if let Some(t) = &s.thread {
        out.push_str(&format!(" · thread {}", t.id));
    }
    if s.artifacts.panel.is_some() {
        out.push_str(" · artifact panel");
    }
    if s.review.is_some() {
        out.push_str(" · review");
    }
    out
}

/// A mouse press anywhere (the root's `on_any_press`): its point now, its element once the
/// drawn elements are read (before the press's own action runs on release).
pub fn on_press(x: f32, y: f32, tx: &mut Tx) {
    let seq = push(format!("press at {x:.0},{y:.0}"));
    tx.read_elements(move |_: &mut App, elements, _| {
        let Some(t) = crate::markup::pick(elements, x, y, &[], &[]) else { return };
        let label = cut(t.text.lines().next().unwrap_or(""), 60);
        let what = match (&t.key, label.is_empty()) {
            (Some(key), false) => format!("press {key} ({} \"{label}\")", t.kind),
            (Some(key), true) => format!("press {key} ({})", t.kind),
            (None, false) => format!("press {} \"{label}\" at {x:.0},{y:.0}", t.kind),
            (None, true) => return,
        };
        if let Some(c) = lock(&TRAIL).iter_mut().rev().find(|c| c.seq == seq) {
            c.what = what;
        }
    });
}

// ------------------------------------------------------------------ capture

static IN_HOOK: AtomicBool = AtomicBool::new(false);

/// The panic hook: write the crash file to `dir`, then the previous hook.
pub fn install(dir: PathBuf) {
    let prev = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        // A panic inside the hook (or a second thread's at once) only runs the default.
        if !IN_HOOK.swap(true, Ordering::SeqCst) {
            let file = capture(info);
            if let Ok(path) = write_new(&dir, &file) {
                eprintln!("helm-app: crash report written to {}", path.display());
            }
            IN_HOOK.store(false, Ordering::SeqCst);
        }
        prev(info);
    }));
}

/// The crash file for a panic, from the trail and scene as they are.
pub fn capture(info: &std::panic::PanicHookInfo<'_>) -> CrashFile {
    let payload = info.payload();
    let message = payload
        .downcast_ref::<&str>()
        .map(|s| s.to_string())
        .or_else(|| payload.downcast_ref::<String>().cloned())
        .unwrap_or_else(|| "(a panic without a message)".to_string());
    let location = info.location().map(|l| format!("{}:{}:{}", l.file(), l.line(), l.column()));
    let trail = patient(&TRAIL, |t| t.iter().cloned().collect()).unwrap_or_default();
    let (view, window) = patient(&SCENE, |s| (s.view.clone(), s.window)).unwrap_or_default();
    CrashFile {
        version: 1,
        at: now_iso(),
        message,
        location,
        thread: std::thread::current().name().map(str::to_string),
        backtrace: std::backtrace::Backtrace::force_capture().to_string(),
        commit: COMMIT.to_string(),
        app_version: VERSION.to_string(),
        pid: std::process::id(),
        view,
        window,
        trail,
        ..Default::default()
    }
}

/// Read behind a lock without blocking for long: the panic may have happened on a thread that
/// holds it (then it never comes free), or another thread holds it a moment.
fn patient<T, R>(m: &Mutex<T>, read: impl Fn(&T) -> R) -> Option<R> {
    for _ in 0..50 {
        match m.try_lock() {
            Ok(g) => return Some(read(&g)),
            Err(std::sync::TryLockError::Poisoned(p)) => return Some(read(&p.into_inner())),
            Err(std::sync::TryLockError::WouldBlock) => std::thread::sleep(std::time::Duration::from_millis(1)),
        }
    }
    None
}

/// Write a new crash file in `dir`; its path.
pub fn write_new(dir: &Path, file: &CrashFile) -> std::io::Result<PathBuf> {
    std::fs::create_dir_all(dir)?;
    let stamp: String = file.at.chars().map(|c| if c == ':' { '-' } else { c }).collect();
    let path = dir.join(format!("{stamp}-{}.json", file.pid));
    write(&path, file)?;
    Ok(path)
}

fn write(path: &Path, file: &CrashFile) -> std::io::Result<()> {
    let tmp = path.with_extension("json.tmp");
    std::fs::write(&tmp, serde_json::to_vec_pretty(file).map_err(std::io::Error::other)?)?;
    std::fs::rename(&tmp, path)
}

fn now_iso() -> String {
    let ms = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_millis() as i64);
    crate::activity::format_iso_ms(ms)
}

/// At most `n` characters (on a char boundary), with … when cut.
fn cut(s: &str, n: usize) -> String {
    match s.char_indices().nth(n) {
        Some((i, _)) => format!("{}…", &s[..i]),
        None => s.to_string(),
    }
}

// ------------------------------------------------------------------ pending files

/// The crash files neither sent nor dismissed, newest first.
pub fn pending(dir: &Path) -> Vec<(PathBuf, CrashFile)> {
    let Ok(entries) = std::fs::read_dir(dir) else { return Vec::new() };
    let mut out: Vec<(PathBuf, CrashFile)> = entries
        .filter_map(Result::ok)
        .map(|e| e.path())
        .filter(|p| p.extension().is_some_and(|x| x == "json"))
        .filter_map(|p| {
            let f: CrashFile = serde_json::from_slice(&std::fs::read(&p).ok()?).ok()?;
            Some((p, f))
        })
        .filter(|(_, f)| f.sent_at.is_none() && f.dismissed_at.is_none())
        .collect();
    out.sort_by(|a, b| b.1.at.cmp(&a.1.at));
    out
}

/// Rewrite one crash file with a change (sent, dismissed).
pub fn mark(path: &Path, change: impl FnOnce(&mut CrashFile)) -> std::io::Result<()> {
    let mut f: CrashFile = serde_json::from_slice(&std::fs::read(path)?).map_err(std::io::Error::other)?;
    change(&mut f);
    write(path, &f)
}

/// The backtrace's frames in the app's own code (`helm_app::…`, not the hook's), each with its
/// source line; all of it when none is (a stripped build).
pub fn app_frames(backtrace: &str) -> String {
    let mut frames: Vec<Vec<&str>> = Vec::new();
    for line in backtrace.lines() {
        let t = line.trim_start();
        let starts = t.split_once(": ").is_some_and(|(n, _)| !n.is_empty() && n.chars().all(|c| c.is_ascii_digit()));
        if starts {
            frames.push(vec![line]);
        } else if let Some(f) = frames.last_mut() {
            f.push(line);
        }
    }
    let ours: Vec<String> = frames
        .iter()
        .filter(|f| f[0].contains("helm_app::") && !f[0].contains("helm_app::crash::"))
        .take(30)
        .map(|f| f.iter().map(|l| l.trim_end()).collect::<Vec<_>>().join("\n"))
        .collect();
    if ours.is_empty() { backtrace.lines().take(40).collect::<Vec<_>>().join("\n") } else { ours.join("\n") }
}

/// The message to the Helm agent: what crashed, where, and what the user was doing.
pub fn message(crashes: &[(PathBuf, CrashFile)]) -> String {
    let mut out = String::new();
    let n = crashes.len();
    out.push_str(if n == 1 {
        "Helm.app crashed (a Rust panic). Find the root cause and fix it in app/, with a regression test that reproduces it. The crash report, captured by the app:\n"
    } else {
        "Helm.app crashed (Rust panics). Find the root cause of each and fix it in app/, with a regression test that reproduces it. The crash reports, captured by the app, newest first:\n"
    });
    for (i, (path, f)) in crashes.iter().enumerate() {
        if n > 1 {
            out.push_str(&format!("\n## Crash {} of {n}\n", i + 1));
        }
        if i >= 3 {
            out.push_str(&format!("\n- {} at {}: {}\n- File: {}\n", f.at, f.location.as_deref().unwrap_or("?"), f.message, path.display()));
            continue;
        }
        let thread = f.thread.as_deref().map(|t| format!(" on thread `{t}`")).unwrap_or_default();
        out.push_str(&format!("\n- What: panicked at `{}`{thread}\n", f.location.as_deref().unwrap_or("an unknown location")));
        out.push_str(&format!("- Message: {}\n", f.message));
        out.push_str(&format!("- When: {}\n", f.at));
        out.push_str(&format!("- App commit: `{}` (version {})\n", f.commit, f.app_version));
        out.push_str(&format!(
            "- View: {}; window {:.0}×{:.0} points\n",
            if f.view.is_empty() { "unknown" } else { &f.view },
            f.window[0],
            f.window[1]
        ));
        out.push_str(&format!("- Crash file: {}\n", path.display()));
        out.push_str(&format!("\nBacktrace (app frames):\n```\n{}\n```\n", app_frames(&f.backtrace)));
        if f.trail.is_empty() {
            out.push_str("\nNo UI actions were recorded before it.\n");
        } else {
            out.push_str(&format!("\nThe last {} UI actions, oldest first (UTC):\n", f.trail.len()));
            for c in &f.trail {
                out.push_str(&format!("- {} {}\n", c.at.get(11..19).unwrap_or(&c.at), c.what));
            }
        }
    }
    out
}

// ------------------------------------------------------------------ in the app

#[derive(Default)]
pub struct Crashes {
    /// `$HELM_HOME/run/crashes`; none headless.
    pub dir: Option<PathBuf>,
    /// Not yet sent or dismissed, newest first.
    pub pending: Vec<(PathBuf, CrashFile)>,
    /// The send is under way.
    pub sending: bool,
    /// The last send failed: why.
    pub error: Option<String>,
    /// Send without asking (`always-send` in `dir`).
    pub always: bool,
    /// The automatic send ran once this launch.
    auto_sent: bool,
}

impl Crashes {
    pub fn load(&mut self, dir: PathBuf) {
        self.pending = pending(&dir);
        self.always = dir.join(ALWAYS_SEND).exists();
        self.dir = Some(dir);
    }
}

impl App {
    /// Send the pending crash reports to the Helm agent (created first when there is none).
    pub fn send_crashes(&mut self) {
        if self.crash.pending.is_empty() || self.crash.sending {
            return;
        }
        self.crash.sending = true;
        self.crash.error = None;
        let text = message(&self.crash.pending);
        let paths: Vec<PathBuf> = self.crash.pending.iter().map(|(p, _)| p.clone()).collect();
        self.with_helm_agent(move |s, got| {
            let (agent, created) = match got {
                Ok(a) => a,
                Err(why) => return s.crash_failed(&why),
            };
            s.call("dispatch.send", json!({ "text": format!("/to {agent} {text}") }), move |s, _, reply| match reply {
                Ok(_) => {
                    let at = now_iso();
                    for p in &paths {
                        let _ = mark(p, |f| {
                            f.sent_at = Some(at.clone());
                            f.sent_to = Some(agent.clone());
                        });
                    }
                    s.crash.pending.retain(|(p, _)| !paths.contains(p));
                    s.crash.sending = false;
                    let what = if paths.len() == 1 { "the crash report".to_string() } else { format!("{} crash reports", paths.len()) };
                    s.set_notice(Notice::success(if created {
                        format!("Created a Helm agent and sent {what}")
                    } else {
                        format!("Sent {what} to Helm")
                    }));
                    s.read_dispatch();
                }
                Err(e) => s.crash_failed(&e.message),
            });
        });
    }

    fn crash_failed(&mut self, why: &str) {
        self.crash.sending = false;
        self.crash.error = Some(format!("Not sent: {why}"));
    }

    /// Dismiss: the files are kept, marked, and not offered again.
    pub fn dismiss_crashes(&mut self) {
        let at = now_iso();
        for (p, _) in self.crash.pending.drain(..) {
            let _ = mark(&p, |f| f.dismissed_at = Some(at.clone()));
        }
        self.crash.error = None;
    }

    /// "Always send": remember it, and send what is pending now.
    pub fn always_send_crashes(&mut self) {
        if let Some(dir) = &self.crash.dir {
            let _ = std::fs::create_dir_all(dir).and_then(|_| std::fs::write(dir.join(ALWAYS_SEND), b"1\n"));
        }
        self.crash.always = true;
        self.send_crashes();
    }

    /// Connected to helmd: with "always send" on, the pending reports go once per launch.
    pub fn crash_on_connect(&mut self) {
        if self.crash.always && !self.crash.auto_sent && !self.crash.pending.is_empty() {
            self.crash.auto_sent = true;
            self.send_crashes();
        }
    }
}

/// "Helm crashed last time": what crashed, and Send / Always send / Dismiss. None without a
/// pending crash file.
pub fn strip(s: &App, k: &Kit, key: &str) -> Option<El> {
    let (_, newest) = s.crash.pending.first()?;
    let n = s.crash.pending.len();
    let title = if n == 1 { "Helm crashed last time".to_string() } else { format!("Helm crashed {n} times since the last report") };
    let place = newest.location.as_deref().map(|l| format!(" at {l}")).unwrap_or_default();
    let sub = format!("Panicked{place}: {}", cut(newest.message.lines().next().unwrap_or(""), 160));
    let busy = s.crash.sending;
    let mut body = col()
        .w_full()
        .gap(1.0)
        .child(crate::ui::para(text(title).font(k.ty.ui_medium).color(k.c.warning.fg)))
        .child(text(sub).key(format!("{key}-what")).font(k.ty.small).color(k.c.text_muted).max_lines(2).wrap_anywhere().shrink());
    if let Some(e) = &s.crash.error {
        body = body.child(text(e.clone()).key(format!("{key}-error")).font(k.ty.small).color(k.c.danger.fg).max_lines(2).wrap_anywhere().shrink());
    }
    let buttons = row()
        .w_full()
        .gap(6.0)
        .center_y()
        .flex_wrap()
        .child(
            Button::new(if busy { "Sending…" } else { "Send to Helm agent" })
                .variant(ButtonVariant::Submit)
                .control_size(ControlSize::Small)
                .help("Send the crash report to the Helm agent to fix")
                .disabled(busy)
                .on_press(|s: &mut App| s.send_crashes())
                .build(k)
                .key(format!("{key}-send")),
        )
        .children((!s.crash.always).then(|| {
            Button::new("Always send")
                .variant(ButtonVariant::Outline)
                .control_size(ControlSize::Small)
                .help("Send this one, and later crash reports without asking")
                .disabled(busy)
                .on_press(|s: &mut App| s.always_send_crashes())
                .build(k)
                .key(format!("{key}-always"))
        }))
        .child(
            Button::new("Dismiss")
                .variant(ButtonVariant::GhostMuted)
                .control_size(ControlSize::Small)
                .help("Don't send it; it is not offered again")
                .disabled(busy)
                .on_press(|s: &mut App| s.dismiss_crashes())
                .build(k)
                .key(format!("{key}-dismiss")),
        );
    Some(
        col().w_full().px(28.0).py(4.0).child(
            col()
                .key(key.to_string())
                .w_full()
                .gap(6.0)
                .px(12.0)
                .py(8.0)
                .radius(8.0)
                .fill(k.c.warning.bg)
                .border(1.0, k.c.warning.border)
                .child(body)
                .child(buttons),
        ),
    )
}

#[cfg(test)]
mod tests;
