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
    Connecting {
        detail: String,
    },
    Connected {
        daemon: DaemonInfo,
    },
    /// helmd was stopped on purpose (`helm daemon stop`); the client keeps watching for it.
    Stopped,
}

pub type Job<S> = Box<dyn FnOnce(&mut S, &mut Tx) + Send>;
pub type Dispatch<S> = Arc<dyn Fn(Job<S>) + Send + Sync>;
type Callback<S> = Box<dyn FnOnce(&mut S, &mut Tx, Reply) + Send>;

/// Where helmd lives: `HELM_SOCKET`, else `$HELM_HOME/run/helm.sock`, `HELM_HOME` defaulting to `~/.helm`.
#[derive(Clone, Debug)]
pub struct HelmPaths {
    pub socket: PathBuf,
    pub stopped: PathBuf,
    /// What a relaunch restores (`reload.rs`).
    pub restore: PathBuf,
    /// helmd's image store (`<HELM_HOME>/attachments`), read for transcript thumbnails.
    pub attachments: PathBuf,
}

impl HelmPaths {
    pub fn from_env() -> Self {
        let home = std::env::var_os("HELM_HOME")
            .filter(|v| !v.is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from(std::env::var_os("HOME").unwrap_or_default()).join(".helm"));
        let run = home.join("run");
        let socket = std::env::var_os("HELM_SOCKET").filter(|v| !v.is_empty()).map(PathBuf::from).unwrap_or_else(|| run.join("helm.sock"));
        HelmPaths { stopped: run.join("stopped"), restore: run.join("app-restore.json"), attachments: home.join("attachments"), socket }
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
fn login_shell() -> PathBuf {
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
    dispatch: Dispatch<S>,
    on_link: fn(&mut S, &mut Tx, Link),
    on_notification: fn(&mut S, &mut Tx, &str, Value),
    writer: Mutex<Option<UnixStream>>,
    pending: Mutex<HashMap<u64, Callback<S>>>,
    next_id: AtomicU64,
    closed: AtomicBool,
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
    pub fn start(
        paths: HelmPaths,
        dispatch: Dispatch<S>,
        on_link: fn(&mut S, &mut Tx, Link),
        on_notification: fn(&mut S, &mut Tx, &str, Value),
    ) -> Self {
        let inner = Arc::new(Inner {
            dispatch,
            on_link,
            on_notification,
            writer: Mutex::new(None),
            pending: Mutex::new(HashMap::new()),
            next_id: AtomicU64::new(1),
            closed: AtomicBool::new(false),
        });
        let worker = inner.clone();
        thread::Builder::new().name("helmd-client".into()).spawn(move || run(worker, paths)).expect("spawn the helmd client thread");
        Client { inner }
    }

    /// Call a helmd method; `done` runs on the UI thread with the result (or an error when offline).
    pub fn call(&self, method: &str, params: Value, done: impl FnOnce(&mut S, &mut Tx, Reply) + Send + 'static) {
        let id = self.inner.next_id.fetch_add(1, Ordering::Relaxed);
        let line = json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params });
        let mut writer = self.inner.writer.lock().unwrap();
        let Some(stream) = writer.as_mut() else {
            drop(writer);
            let err = RpcError { code: codes::OFFLINE, message: "not connected to helmd".into() };
            (self.inner.dispatch)(Box::new(move |s, tx| done(s, tx, Err(err))));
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
                (self.inner.dispatch)(Box::new(move |s, tx| cb(s, tx, Err(err))));
            }
        }
    }
}

fn run<S: 'static>(inner: Arc<Inner<S>>, paths: HelmPaths) {
    let mut backoff = Duration::from_millis(200);
    let mut last_start: Option<Instant> = None;
    let mut was_stopped = false;
    while !inner.closed.load(Ordering::Relaxed) {
        match UnixStream::connect(&paths.socket) {
            Ok(stream) => {
                backoff = Duration::from_millis(200);
                was_stopped = false;
                if let Err(error) = session(&inner, stream) {
                    link(&inner, Link::Connecting { detail: error });
                }
            }
            Err(error) => {
                let stopped = paths.stopped.exists();
                if stopped {
                    if !was_stopped {
                        link(&inner, Link::Stopped);
                    }
                    was_stopped = true;
                } else if last_start.is_none_or(|t| t.elapsed() > Duration::from_secs(30)) {
                    last_start = Some(Instant::now());
                    link(&inner, Link::Connecting { detail: "starting helmd…".into() });
                    let bin = helm_bin();
                    match daemon_start(&bin).status() {
                        Ok(status) if status.success() => {}
                        Ok(status) => link(&inner, Link::Connecting { detail: format!("{} daemon start failed ({status})", bin.display()) }),
                        Err(e) => link(&inner, Link::Connecting { detail: format!("could not run {} daemon start: {e}", bin.display()) }),
                    }
                    continue;
                } else {
                    link(&inner, Link::Connecting { detail: format!("helmd is not answering ({error})") });
                }
            }
        }
        if inner.closed.load(Ordering::Relaxed) {
            break;
        }
        thread::sleep(backoff);
        backoff = (backoff * 2).min(Duration::from_secs(3));
    }
}

fn link<S: 'static>(inner: &Arc<Inner<S>>, l: Link) {
    let on_link = inner.on_link;
    (inner.dispatch)(Box::new(move |s, tx| on_link(s, tx, l)));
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
    link(inner, Link::Connected { daemon });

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
        (inner.dispatch)(Box::new(move |s, tx| cb(s, tx, Err(err))));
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
        (inner.dispatch)(Box::new(move |s, tx| cb(s, tx, reply)));
        return;
    }
    let Some(method) = message.get("method").and_then(Value::as_str) else { return };
    let method = method.to_string();
    let params = message.get("params").cloned().unwrap_or(Value::Null);
    let on_notification = inner.on_notification;
    (inner.dispatch)(Box::new(move |s, tx| on_notification(s, tx, &method, params)));
}
