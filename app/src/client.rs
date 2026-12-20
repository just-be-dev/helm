//! A client of helmd's socket: newline-delimited JSON-RPC 2.0 (src/protocol/jsonrpc.ts).
//!
//! One background thread connects (and reconnects with backoff), says `hello` as a `cli`
//! connection, and reads. Responses and notifications are handed to the UI thread through a
//! dispatcher (the app's `AppHandle::update`), so every callback runs with `&mut S` between frames.
//! If helmd is not running and was not stopped on purpose (`run/stopped`), the client starts it
//! once with `helm daemon start`.

use std::collections::HashMap;
use std::io::{BufRead, BufReader, Write};
use std::os::unix::net::UnixStream;
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use rune::Tx;
use serde_json::{Value, json};

use crate::protocol::{DaemonInfo, PROTOCOL_VERSION};

#[derive(Clone, Debug)]
pub struct RpcError {
    pub code: i64,
    pub message: String,
}

impl std::fmt::Display for RpcError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}

pub type Reply = Result<Value, RpcError>;

/// Error codes from src/protocol/errors.ts the app reacts to.
pub mod codes {
    pub const METHOD_NOT_FOUND: i64 = -32601;
    pub const OFFLINE: i64 = -1;
}

/// What the connection thread tells the app.
#[derive(Clone, Debug)]
pub enum Link {
    /// Trying to connect (`detail` says why the last try failed, or that helmd is starting).
    Connecting { detail: String },
    Connected {
        /// Boxed: `DaemonInfo` is much larger than the other variants.
        daemon: Box<DaemonInfo>,
    },
    /// helmd was stopped on purpose (`helm daemon stop`); the client keeps watching for it.
    Stopped,
    /// Starting helmd failed or timed out; the footer shows this with a Retry button.
    Failed { command: String, error: String },
}

pub type Job<S> = Box<dyn FnOnce(&mut S, &mut Tx) + Send>;
pub type ToUi<S> = Arc<dyn Fn(Job<S>) + Send + Sync>;
type Callback<S> = Box<dyn FnOnce(&mut S, &mut Tx, Reply) + Send>;

/// Where helmd lives: `HELM_SOCKET`, else `$HELM_HOME/run/helm.sock` (a short path in `/tmp` when that
/// is too long for a socket), `HELM_HOME` defaulting to `~/.helm`.
#[derive(Clone, Debug)]
pub struct HelmPaths {
    pub socket: PathBuf,
    pub stopped: PathBuf,
    pub pid: PathBuf,
    /// What a relaunch restores (`reload.rs`).
    pub restore: PathBuf,
    /// The annotation draft (`markup/draft.rs`); its screenshots are beside it.
    pub markup_draft: PathBuf,
    /// The feed items the user acknowledged (`feed.rs`).
    pub acked: PathBuf,
    /// helmd's image store (`<HELM_HOME>/attachments`), read for transcript thumbnails.
    pub attachments: PathBuf,
    /// The app's crash reports (`crash.rs`).
    pub crashes: PathBuf,
}

impl HelmPaths {
    pub fn from_env() -> Self {
        let home = std::env::var_os("HELM_HOME")
            .filter(|v| !v.is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from(std::env::var_os("HOME").unwrap_or_default()).join(".helm"));
        let run = home.join("run");
        // A HELM_HOME too long for a socket path puts helmd's in /tmp, as `socketPath` in
        // src/store/paths.ts does.
        let socket = std::env::var_os("HELM_SOCKET")
            .filter(|v| !v.is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(|| crate::unix_socket::path(&run, "helm.sock"));
        HelmPaths {
            stopped: run.join("stopped"),
            pid: run.join("helmd.pid"),
            restore: run.join("app-restore.json"),
            markup_draft: run.join("app-markup.json"),
            acked: run.join("app-feed-acked.json"),
            attachments: home.join("attachments"),
            crashes: run.join("crashes"),
            socket,
        }
    }
}

/// The `helm` launcher: `HELM_BIN`, else the checkout this app was built from, else `helm` on PATH.
pub fn helm_bin() -> PathBuf {
    if let Some(bin) = std::env::var_os("HELM_BIN").filter(|v| !v.is_empty()) {
        return PathBuf::from(bin);
    }
    let checkout = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("..").join("bin").join("helm");
    if checkout.exists() {
        return checkout;
    }
    PathBuf::from("helm")
}

/// The user's login shell: `SHELL`, else the account's shell (`dscl`), else zsh.
pub fn login_shell() -> PathBuf {
    if let Some(shell) = std::env::var_os("SHELL").filter(|v| !v.is_empty()).map(PathBuf::from).filter(|p| p.exists()) {
        return shell;
    }
    let user = std::env::var("USER").unwrap_or_default();
    if let Ok(out) = Command::new("/usr/bin/dscl").args([".", "-read", &format!("/Users/{user}"), "UserShell"]).output() {
        let text = String::from_utf8_lossy(&out.stdout);
        if let Some(shell) = text.split_whitespace().nth(1).map(PathBuf::from).filter(|p| p.exists()) {
            return shell;
        }
    }
    PathBuf::from("/bin/zsh")
}

/// `helm daemon start`, run through the user's login shell. An app opened from Finder or the Dock
/// gets launchd's bare PATH, without the `node` that runs `helm` and the `pi` helmd starts; the
/// login shell sets up the same PATH (mise, Homebrew) a terminal has. The command string is valid
/// in sh, bash, zsh and fish.
fn daemon_start(bin: &std::path::Path) -> Command {
    let quoted = format!("'{}'", bin.display().to_string().replace('\'', "'\\''"));
    let mut cmd = Command::new(login_shell());
    cmd.args(["-l", "-c", &format!("exec {quoted} daemon start")]).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
    if let Some(home) = std::env::var_os("HOME") {
        cmd.current_dir(home);
    }
    cmd
}

struct Inner<S: 'static> {
    to_ui: ToUi<S>,
    on_link: fn(&mut S, &mut Tx, Link),
    on_notification: fn(&mut S, &mut Tx, &str, Value),
    writer: Mutex<Option<UnixStream>>,
    pending: Mutex<HashMap<u64, Callback<S>>>,
    next_id: AtomicU64,
    closed: AtomicBool,
    retry: AtomicBool,
}

pub struct Client<S: 'static> {
    inner: Arc<Inner<S>>,
}

impl<S: 'static> Clone for Client<S> {
    fn clone(&self) -> Self {
        Client { inner: self.inner.clone() }
    }
}

impl<S: 'static> Client<S> {
    /// Start the connection thread.
    pub fn start(paths: HelmPaths, to_ui: ToUi<S>, on_link: fn(&mut S, &mut Tx, Link), on_notification: fn(&mut S, &mut Tx, &str, Value)) -> Self {
        let inner = Arc::new(Inner {
            to_ui,
            on_link,
            on_notification,
            writer: Mutex::new(None),
            pending: Mutex::new(HashMap::new()),
            next_id: AtomicU64::new(1),
            closed: AtomicBool::new(false),
            retry: AtomicBool::new(false),
        });
        let worker = inner.clone();
        thread::Builder::new().name("helmd-client".into()).spawn(move || run(worker, paths)).expect("spawn the helmd client thread");
        Client { inner }
    }

    /// Start helmd again after a failed start (the footer's Retry button).
    pub fn retry(&self) {
        self.inner.retry.store(true, Ordering::Relaxed);
    }

    /// Drop the connection (⌘R, `refresh.rs`): the connection thread notices, fails what was in
    /// flight, reports `Connecting` and connects again at once, as after helmd went away.
    pub fn reconnect(&self) {
        if let Some(stream) = self.inner.writer.lock().unwrap().take() {
            let _ = stream.shutdown(std::net::Shutdown::Both);
        }
    }

    /// Call a helmd method; `done` runs on the UI thread with the result (or an error when offline).
    /// A helmd from before Orchestrator was renamed knows its methods by their old names
    /// (`bridge.open`): a `dispatch.*` call it does not know is sent again under the old name.
    /// Run `job` on the UI thread between frames (work finished on another thread).
    pub fn post(&self, job: Job<S>) {
        (self.inner.to_ui)(job)
    }

    /// The UI thread's queue, for a worker thread that outlives this call (`terminal.rs`).
    pub fn to_ui(&self) -> ToUi<S> {
        self.inner.to_ui.clone()
    }

    pub fn call(&self, method: &str, params: Value, done: impl FnOnce(&mut S, &mut Tx, Reply) + Send + 'static) {
        let Some(legacy) = legacy_method_name(method) else {
            return self.send(method, params, done);
        };
        let client = self.clone();
        let again = params.clone();
        self.send(method, params, move |s, tx, reply| match reply {
            Err(e) if e.code == codes::METHOD_NOT_FOUND => client.send(&legacy, again, done),
            reply => done(s, tx, reply),
        });
    }

    fn send(&self, method: &str, params: Value, done: impl FnOnce(&mut S, &mut Tx, Reply) + Send + 'static) {
        let id = self.inner.next_id.fetch_add(1, Ordering::Relaxed);
        let line = json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params });
        let mut writer = self.inner.writer.lock().unwrap();
        let Some(stream) = writer.as_mut() else {
            drop(writer);
            let err = RpcError { code: codes::OFFLINE, message: "not connected to helmd".into() };
            (self.inner.to_ui)(Box::new(move |s, tx| done(s, tx, Err(err))));
            return;
        };
        self.inner.pending.lock().unwrap().insert(id, Box::new(done));
        let mut bytes = serde_json::to_vec(&line).unwrap_or_default();
        bytes.push(b'\n');
        if let Err(error) = stream.write_all(&bytes) {
            let _ = stream.shutdown(std::net::Shutdown::Both);
            *writer = None;
            drop(writer);
            if let Some(cb) = self.inner.pending.lock().unwrap().remove(&id) {
                let err = RpcError { code: codes::OFFLINE, message: format!("helmd connection lost: {error}") };
                (self.inner.to_ui)(Box::new(move |s, tx| cb(s, tx, Err(err))));
            }
        }
    }
}

/// What the connection thread does after a failed connect.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Next {
    /// Keep polling the socket.
    Wait,
    /// Run `helm daemon start` now.
    Start,
    /// The start did not bring helmd up: show the failure and wait for Retry.
    GiveUp,
}

/// What the thread knows while the socket does not answer.
#[derive(Clone, Copy, Debug)]
pub struct Down {
    /// `run/stopped` exists (`helm daemon stop`): never start.
    pub stopped: bool,
    /// `run/helmd.pid` names a live process: helmd is running, starting or restarting itself (live
    /// reload); its single-instance lock makes a second start pointless.
    pub helmd_alive: bool,
    /// helmd answered at least once since the app started.
    pub ever_connected: bool,
    /// How long the socket has been unanswered.
    pub down_for: Duration,
    /// How long ago we ran `daemon start` in this outage (None: not yet).
    pub started_ago: Option<Duration>,
    /// A start failed or timed out and nobody pressed Retry.
    pub failed: bool,
    /// Retry was pressed.
    pub retry: bool,
}

/// Wait this long after a later disconnect before starting helmd (a live-reload restart is quick).
pub const RESTART_GRACE: Duration = Duration::from_secs(10);
/// How long a start has to bring the socket up.
pub const START_TIMEOUT: Duration = Duration::from_secs(15);

pub fn decide(d: &Down) -> Next {
    if d.stopped {
        return Next::Wait;
    }
    if d.retry {
        return Next::Start;
    }
    if d.failed {
        return Next::Wait;
    }
    if let Some(ago) = d.started_ago {
        return if ago >= START_TIMEOUT { Next::GiveUp } else { Next::Wait };
    }
    if d.helmd_alive {
        return Next::Wait;
    }
    if d.ever_connected && d.down_for < RESTART_GRACE { Next::Wait } else { Next::Start }
}

fn pid_alive(path: &std::path::Path) -> bool {
    let Some(pid) = std::fs::read_to_string(path).ok().and_then(|t| t.trim().parse::<u32>().ok()) else { return false };
    Command::new("/bin/kill").args(["-0", &pid.to_string()]).stdout(Stdio::null()).stderr(Stdio::null()).status().is_ok_and(|s| s.success())
}

fn run<S: 'static>(inner: Arc<Inner<S>>, paths: HelmPaths) {
    let mut backoff = Duration::from_millis(200);
    let mut was_stopped = false;
    let mut ever_connected = false;
    let mut down_since = Instant::now();
    let mut started: Option<Instant> = None;
    let mut failed = false;
    while !inner.closed.load(Ordering::Relaxed) {
        match UnixStream::connect(&paths.socket) {
            Ok(stream) => {
                backoff = Duration::from_millis(200);
                was_stopped = false;
                ever_connected = true;
                started = None;
                failed = false;
                if let Err(error) = session(&inner, stream) {
                    link(&inner, Link::Connecting { detail: error });
                }
                down_since = Instant::now();
            }
            Err(error) => {
                let retry = inner.retry.swap(false, Ordering::Relaxed);
                let d = Down {
                    stopped: paths.stopped.exists(),
                    helmd_alive: pid_alive(&paths.pid),
                    ever_connected,
                    down_for: down_since.elapsed(),
                    started_ago: started.map(|t| t.elapsed()),
                    failed,
                    retry,
                };
                match decide(&d) {
                    Next::Wait if d.stopped => {
                        if !was_stopped {
                            link(&inner, Link::Stopped);
                        }
                        was_stopped = true;
                    }
                    Next::Wait if d.failed => {}
                    Next::Wait if d.started_ago.is_some() => {}
                    Next::Wait => link(&inner, Link::Connecting { detail: format!("helmd is not answering ({error})") }),
                    Next::Start => {
                        was_stopped = false;
                        failed = false;
                        started = Some(Instant::now());
                        link(&inner, Link::Connecting { detail: "Starting helmd…".into() });
                        let bin = helm_bin();
                        // `daemon start` waits for the socket itself; "already running" exits 0.
                        if let Err(why) = run_start(&bin) {
                            failed = true;
                            link(&inner, Link::Failed { command: format!("{} daemon start", bin.display()), error: why });
                        }
                        continue;
                    }
                    Next::GiveUp => {
                        failed = true;
                        let bin = helm_bin();
                        link(
                            &inner,
                            Link::Failed {
                                command: format!("{} daemon start", bin.display()),
                                error: format!("helmd did not answer within {}s", START_TIMEOUT.as_secs()),
                            },
                        );
                    }
                }
            }
        }
        if inner.closed.load(Ordering::Relaxed) {
            break;
        }
        thread::sleep(backoff);
        backoff = (backoff * 2).min(Duration::from_secs(1));
    }
}

fn run_start(bin: &std::path::Path) -> Result<(), String> {
    let mut cmd = daemon_start(bin);
    cmd.stderr(Stdio::piped());
    let out = cmd.output().map_err(|e| format!("could not run it: {e}"))?;
    if out.status.success() {
        return Ok(());
    }
    let text = String::from_utf8_lossy(&out.stderr);
    let last = text.lines().rev().find(|l| !l.trim().is_empty()).unwrap_or("").trim();
    Err(if last.is_empty() { format!("exited with {}", out.status) } else { format!("exited with {}: {last}", out.status) })
}

fn link<S: 'static>(inner: &Arc<Inner<S>>, l: Link) {
    let on_link = inner.on_link;
    (inner.to_ui)(Box::new(move |s, tx| on_link(s, tx, l)));
}

/// One connection: hello, then read until it closes.
fn session<S: 'static>(inner: &Arc<Inner<S>>, stream: UnixStream) -> Result<(), String> {
    let mut reader = BufReader::new(stream.try_clone().map_err(|e| e.to_string())?);
    let mut writer = stream;
    let hello = json!({
        "jsonrpc": "2.0", "id": 0, "method": "hello",
        "params": { "role": "cli", "protocolVersion": PROTOCOL_VERSION,
                    "client": { "name": "helm-app", "version": env!("CARGO_PKG_VERSION"), "pid": std::process::id() } }
    });
    let mut bytes = serde_json::to_vec(&hello).unwrap_or_default();
    bytes.push(b'\n');
    writer.write_all(&bytes).map_err(|e| e.to_string())?;
    let mut line = String::new();
    let daemon = loop {
        line.clear();
        if reader.read_line(&mut line).map_err(|e| e.to_string())? == 0 {
            return Err("helmd closed the connection".into());
        }
        let Ok(message) = serde_json::from_str::<Value>(&line) else { continue };
        if message.get("id") != Some(&json!(0)) {
            continue;
        }
        if let Some(error) = message.get("error") {
            return Err(format!("helmd refused hello: {}", error.get("message").and_then(Value::as_str).unwrap_or("?")));
        }
        let info = message.pointer("/result/daemon").cloned().unwrap_or(Value::Null);
        break serde_json::from_value::<DaemonInfo>(info).unwrap_or_default();
    };
    *inner.writer.lock().unwrap() = Some(writer);
    link(inner, Link::Connected { daemon: Box::new(daemon) });

    let result = loop {
        line.clear();
        match reader.read_line(&mut line) {
            Ok(0) => break Err("helmd closed the connection".to_string()),
            Ok(_) => handle_line(inner, &line),
            Err(error) => break Err(error.to_string()),
        }
    };
    *inner.writer.lock().unwrap() = None;
    let pending: Vec<Callback<S>> = inner.pending.lock().unwrap().drain().map(|(_, cb)| cb).collect();
    for cb in pending {
        let err = RpcError { code: codes::OFFLINE, message: "helmd connection lost".into() };
        (inner.to_ui)(Box::new(move |s, tx| cb(s, tx, Err(err))));
    }
    result
}

fn handle_line<S: 'static>(inner: &Arc<Inner<S>>, line: &str) {
    let Ok(message) = serde_json::from_str::<Value>(line) else { return };
    if let Some(id) = message.get("id").and_then(Value::as_u64) {
        let Some(cb) = inner.pending.lock().unwrap().remove(&id) else { return };
        let reply: Reply = match message.get("error") {
            Some(error) => Err(RpcError {
                code: error.get("code").and_then(Value::as_i64).unwrap_or(0),
                message: error.get("message").and_then(Value::as_str).unwrap_or("helmd error").to_string(),
            }),
            None => Ok(message.get("result").cloned().unwrap_or(Value::Null)),
        };
        (inner.to_ui)(Box::new(move |s, tx| cb(s, tx, reply)));
        return;
    }
    let Some(method) = message.get("method").and_then(Value::as_str) else { return };
    let method = current_method_name(method);
    let params = message.get("params").cloned().unwrap_or(Value::Null);
    let on_notification = inner.on_notification;
    (inner.to_ui)(Box::new(move |s, tx| on_notification(s, tx, &method, params)));
}

/// Method-name prefixes from before Orchestrator was renamed (it was "the bridge"), as (old, current).
const LEGACY_METHOD_PREFIXES: [(&str, &str); 1] = [("bridge.", "dispatch.")];

/// The old name of a method an older helmd knows only by it (`dispatch.open` → `bridge.open`).
fn legacy_method_name(method: &str) -> Option<String> {
    LEGACY_METHOD_PREFIXES.iter().find_map(|(old, new)| method.strip_prefix(new).map(|rest| format!("{old}{rest}")))
}

/// A method or notification name with an old prefix replaced by the current one (`bridge.event` → `dispatch.event`).
fn current_method_name(method: &str) -> String {
    LEGACY_METHOD_PREFIXES
        .iter()
        .find_map(|(old, new)| method.strip_prefix(old).map(|rest| format!("{new}{rest}")))
        .unwrap_or_else(|| method.to_string())
}

#[cfg(test)]
mod legacy_name_tests {
    use super::*;

    #[test]
    fn dispatch_methods_have_their_old_bridge_names() {
        assert_eq!(legacy_method_name("dispatch.open").as_deref(), Some("bridge.open"));
        assert_eq!(legacy_method_name("status"), None);
    }

    #[test]
    fn old_bridge_notifications_read_as_dispatch() {
        assert_eq!(current_method_name("bridge.event"), "dispatch.event");
        assert_eq!(current_method_name("dispatch.event"), "dispatch.event");
        assert_eq!(current_method_name("event"), "event");
    }
}

#[cfg(test)]
mod start_tests {
    use super::*;

    fn down() -> Down {
        Down { stopped: false, helmd_alive: false, ever_connected: false, down_for: Duration::ZERO, started_ago: None, failed: false, retry: false }
    }

    #[test]
    fn launch_without_helmd_starts_at_once() {
        assert_eq!(decide(&down()), Next::Start);
    }

    #[test]
    fn stopped_marker_never_starts() {
        assert_eq!(decide(&Down { stopped: true, retry: true, ..down() }), Next::Wait);
    }

    #[test]
    fn later_disconnect_waits_then_starts() {
        let d = Down { ever_connected: true, ..down() };
        assert_eq!(decide(&Down { down_for: Duration::from_secs(3), ..d }), Next::Wait);
        assert_eq!(decide(&Down { down_for: Duration::from_secs(11), ..d }), Next::Start);
    }

    #[test]
    fn live_pid_means_wait() {
        assert_eq!(decide(&Down { helmd_alive: true, ever_connected: true, down_for: Duration::from_secs(60), ..down() }), Next::Wait);
        assert_eq!(decide(&Down { helmd_alive: true, ..down() }), Next::Wait);
    }

    #[test]
    fn one_start_then_timeout_then_retry() {
        let started = Down { started_ago: Some(Duration::from_secs(2)), ..down() };
        assert_eq!(decide(&started), Next::Wait);
        assert_eq!(decide(&Down { started_ago: Some(Duration::from_secs(16)), ..down() }), Next::GiveUp);
        assert_eq!(decide(&Down { failed: true, started_ago: Some(Duration::from_secs(16)), ..down() }), Next::Wait);
        assert_eq!(decide(&Down { failed: true, retry: true, started_ago: Some(Duration::from_secs(16)), ..down() }), Next::Start);
    }
}
