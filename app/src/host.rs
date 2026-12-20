//! The PTY host: an inline run's command lives in a small process of its own, not in the app
//! (docs/design/inline-command-runner.md "The PTY host"). So the command survives the app
//! quitting or relaunching, including `mise run app:install` quitting the very app it was started
//! from.
//!
//! - **Launch.** The app starts its own executable as `helm-app --pty-host` (argv[0]
//!   `helm-pty-host`, so Rune's installer, which looks for running copies of the app by command
//!   line, does not count it), in a process group of its own, and writes the run's [`HostSpec`] to
//!   its stdin (the environment never touches the disk). The host binds `pty.sock` in the run's
//!   result directory, then starts the command in a PTY with [`crate::pty::spawn`], which writes
//!   `pid`, `output.log` and `exit` for helmd exactly as before. The app reaps the host while it
//!   runs; once the app is gone, launchd does.
//! - **Attach.** The app connects to `pty.sock` and gets everything the command printed so far
//!   (the host keeps the last [`SCROLLBACK`] bytes in memory, so a run whose output is not shared
//!   still has its screen), then the live output; it sends keys, resizes and Stop. Any number of
//!   apps may attach in turn: a relaunched app re-attaches to runs still going
//!   ([`App::reattach_runs`](crate::state::App)).
//! - **End.** When the command ended (and `exit` is written), the host tells every attached app,
//!   removes `pty.sock` and exits.
//!
//! Frames, both ways: one kind byte, a big-endian u32 length, the payload.

use std::io::{Read, Write};
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};

use crate::pty::{Event, Spec, Writer};

/// The flag that turns `helm-app` into a PTY host.
pub const HOST_FLAG: &str = "--pty-host";
/// The host's argv[0] (what `ps` shows).
const HOST_NAME: &str = "helm-pty-host";
/// The socket's name in the run's result directory.
pub const SOCKET: &str = "pty.sock";

/// Where the host of the run in `dir` listens: `dir/pty.sock`, or a short path in `/tmp` when
/// that is too long for a Unix socket ([`crate::unix_socket::path`]).
pub fn socket_path(dir: &Path) -> PathBuf {
    crate::unix_socket::path(dir, SOCKET)
}
/// Output the host keeps for an app that attaches later.
const SCROLLBACK: usize = 4 << 20;
/// How long a new run waits for its host's socket.
const CONNECT: Duration = Duration::from_secs(5);
/// How often the host looks whether the program reads with echo off.
const HIDDEN_POLL: Duration = Duration::from_millis(100);

// Host to app.
const OUTPUT: u8 = b'O';
const HIDDEN: u8 = b'H';
const EXIT: u8 = b'X';
// App to host.
const INPUT: u8 = b'I';
const RESIZE: u8 = b'R';
const STOP: u8 = b'S';

/// What the host needs to start the command (the app's [`Spec`], owned).
#[derive(Debug, Serialize, Deserialize)]
pub struct HostSpec {
    pub script: String,
    pub interpreter: String,
    pub cwd: PathBuf,
    pub result: PathBuf,
    pub share_output: bool,
    pub cols: u16,
    pub rows: u16,
    pub env: Vec<(String, String)>,
}

fn interpreter(name: &str) -> &'static str {
    match name {
        "zsh" => "zsh",
        "bash" => "bash",
        _ => "sh",
    }
}

fn frame(kind: u8, payload: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(payload.len() + 5);
    out.push(kind);
    out.extend_from_slice(&(payload.len() as u32).to_be_bytes());
    out.extend_from_slice(payload);
    out
}

/// The next frame, or `None` at the end of the stream.
fn read_frame(r: &mut impl Read) -> Option<(u8, Vec<u8>)> {
    let mut head = [0u8; 5];
    r.read_exact(&mut head).ok()?;
    let len = u32::from_be_bytes([head[1], head[2], head[3], head[4]]) as usize;
    let mut payload = vec![0u8; len];
    r.read_exact(&mut payload).ok()?;
    Some((head[0], payload))
}

// ------------------------------------------------------------------ the host process

/// `helm-app --pty-host`: run as the host when the arguments say so (call first thing in `main`).
pub fn main_from_args() -> Option<i32> {
    (std::env::args().nth(1).as_deref() == Some(HOST_FLAG)).then(host_main)
}

/// The command's PTY, once it started.
type PtyCell = Arc<OnceLock<Mutex<crate::pty::Pty>>>;

/// What attached apps share.
struct Shared {
    scrollback: Vec<u8>,
    clients: Vec<UnixStream>,
    hidden: bool,
}

impl Shared {
    /// Sends `bytes` to every attached app, dropping those that went away.
    fn broadcast(&mut self, bytes: &[u8]) {
        self.clients.retain_mut(|c| c.write_all(bytes).is_ok());
    }
}

/// The host: read the spec from stdin, bind the socket, run the command, serve attached apps
/// until it ends. Returns the host's own exit status.
pub fn host_main() -> i32 {
    let mut input = String::new();
    if std::io::stdin().read_to_string(&mut input).is_err() {
        return 2;
    }
    let spec: HostSpec = match serde_json::from_str(&input) {
        Ok(s) => s,
        Err(e) => {
            eprintln!("helm-pty-host: bad spec: {e}");
            return 2;
        }
    };
    let sock = socket_path(&spec.result);
    let _ = std::fs::remove_file(&sock);
    if let Err(e) = crate::unix_socket::ensure_dir(&sock) {
        eprintln!("helm-pty-host: {e}");
        return 1;
    }
    let listener = match UnixListener::bind(&sock) {
        Ok(l) => l,
        Err(e) => {
            eprintln!("helm-pty-host: could not listen on {}: {e}", sock.display());
            return 1;
        }
    };
    let shared = Arc::new(Mutex::new(Shared { scrollback: Vec::new(), clients: Vec::new(), hidden: false }));
    let cell: PtyCell = Arc::new(OnceLock::new());
    let (attached_tx, attached) = mpsc::channel::<()>();
    {
        let (shared, cell) = (shared.clone(), cell.clone());
        std::thread::spawn(move || {
            for stream in listener.incoming().flatten() {
                attach_client(stream, &shared, &cell);
                let _ = attached_tx.send(());
            }
        });
    }
    // The app that launched us attaches first, so it sees the command from its first byte
    // (and a command that ends at once still reaches it).
    let _ = attached.recv_timeout(CONNECT);
    let (tx, events) = mpsc::channel::<Event>();
    let tx = Mutex::new(tx);
    let run = Spec {
        script: &spec.script,
        interpreter: interpreter(&spec.interpreter),
        cwd: &spec.cwd,
        result: Some(&spec.result),
        share_output: spec.share_output,
        size: (spec.cols, spec.rows),
        env: &spec.env,
    };
    match crate::pty::spawn(&run, move |e| {
        let _ = tx.lock().map(|t| t.send(e));
    }) {
        Ok(p) => {
            let _ = cell.set(Mutex::new(p));
        }
        Err(e) => {
            eprintln!("helm-pty-host: {e}");
            // helmd reads a run with no `pid` and no `exit` as lost; say it failed instead.
            let _ = std::fs::write(spec.result.join("exit"), "127\n");
            let _ = std::fs::remove_file(&sock);
            let mut s = shared.lock().unwrap_or_else(|e| e.into_inner());
            s.broadcast(&frame(OUTPUT, format!("{e}\r\n").as_bytes()));
            s.broadcast(&frame(EXIT, b"127"));
            return 1;
        }
    }
    let ended = Arc::new(AtomicBool::new(false));
    {
        let (shared, cell, ended) = (shared.clone(), cell.clone(), ended.clone());
        std::thread::spawn(move || {
            while !ended.load(Ordering::SeqCst) {
                std::thread::sleep(HIDDEN_POLL);
                let hidden = cell.get().and_then(|p| p.lock().ok()).is_some_and(|p| p.typing_hidden());
                let mut s = shared.lock().unwrap_or_else(|e| e.into_inner());
                if hidden != s.hidden {
                    s.hidden = hidden;
                    s.broadcast(&frame(HIDDEN, &[u8::from(hidden)]));
                }
            }
        });
    }
    for event in events {
        match event {
            Event::Output(bytes) => {
                let mut s = shared.lock().unwrap_or_else(|e| e.into_inner());
                s.scrollback.extend_from_slice(&bytes);
                if s.scrollback.len() > SCROLLBACK {
                    let cut = s.scrollback.len() - SCROLLBACK;
                    s.scrollback.drain(..cut);
                }
                s.broadcast(&frame(OUTPUT, &bytes));
            }
            Event::Exited(code) => {
                ended.store(true, Ordering::SeqCst);
                let _ = std::fs::remove_file(&sock);
                let mut s = shared.lock().unwrap_or_else(|e| e.into_inner());
                s.broadcast(&frame(EXIT, code.to_string().as_bytes()));
                for c in &s.clients {
                    let _ = c.shutdown(std::net::Shutdown::Both);
                }
                return 0;
            }
        }
    }
    0
}

/// A new app: the screen so far, then live output; its keys, resizes and Stop go to the command.
fn attach_client(stream: UnixStream, shared: &Arc<Mutex<Shared>>, cell: &PtyCell) {
    let _ = stream.set_write_timeout(Some(Duration::from_secs(2)));
    let Ok(mut reader) = stream.try_clone() else { return };
    {
        let mut s = shared.lock().unwrap_or_else(|e| e.into_inner());
        let mut out = stream;
        let hello = [frame(OUTPUT, &s.scrollback), frame(HIDDEN, &[u8::from(s.hidden)])].concat();
        if out.write_all(&hello).is_err() {
            return;
        }
        s.clients.push(out);
    }
    let cell = cell.clone();
    std::thread::spawn(move || {
        while let Some((kind, payload)) = read_frame(&mut reader) {
            let Some(Ok(mut p)) = cell.get().map(Mutex::lock) else { continue };
            match kind {
                INPUT => p.write(&payload),
                RESIZE if payload.len() == 4 => {
                    p.resize(u16::from_be_bytes([payload[0], payload[1]]), u16::from_be_bytes([payload[2], payload[3]]));
                }
                STOP => p.stop(),
                _ => {}
            }
        }
    });
}

// ------------------------------------------------------------------ the app's side

/// An inline run as the app sees it: a connection to its host.
pub struct Remote {
    stream: Arc<Mutex<UnixStream>>,
    exited: Arc<AtomicBool>,
    hidden: Arc<AtomicBool>,
    stopping: bool,
}

impl std::fmt::Debug for Remote {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Remote").field("exited", &self.exited.load(Ordering::Relaxed)).finish()
    }
}

/// The executable and arguments that start a host.
fn host_command() -> Result<std::process::Command, String> {
    use std::os::unix::process::CommandExt;
    let exe = std::env::current_exe().map_err(|e| format!("could not find the app's executable: {e}"))?;
    let mut cmd = std::process::Command::new(exe);
    cmd.arg0(HOST_NAME);
    if cfg!(test) {
        // The test binary is not helm-app: its `host_entry` test runs the host instead.
        cmd.args(["host::tests::host_entry", "--exact", "--nocapture", "--test-threads=1"]).env("HELM_PTY_HOST_TEST", "1");
    } else {
        cmd.arg(HOST_FLAG);
    }
    Ok(cmd)
}

/// Starts `spec` under a new host and attaches to it.
pub fn launch(spec: &Spec<'_>, on_event: impl Fn(Event) + Send + Sync + 'static) -> Result<Remote, String> {
    use std::process::Stdio;
    let dir = spec.result.ok_or("an inline run needs a result directory")?;
    let host = HostSpec {
        script: spec.script.to_string(),
        interpreter: spec.interpreter.to_string(),
        cwd: spec.cwd.to_path_buf(),
        result: dir.to_path_buf(),
        share_output: spec.share_output,
        cols: spec.size.0,
        rows: spec.size.1,
        env: spec.env.to_vec(),
    };
    let json = serde_json::to_vec(&host).map_err(|e| e.to_string())?;
    let _ = std::fs::remove_file(socket_path(dir));
    let err = std::fs::OpenOptions::new().create(true).append(true).open(dir.join("host.log")).map(Stdio::from).unwrap_or(Stdio::null());
    let mut child = {
        use std::os::unix::process::CommandExt;
        host_command()?
            // A group of its own: a signal to the app's group (a terminal's Ctrl-C on `cargo run`)
            // does not reach it.
            .process_group(0)
            .current_dir(&host.cwd)
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(err)
            .spawn()
            .map_err(|e| format!("could not start the command's host: {e}"))?
    };
    if let Some(mut stdin) = child.stdin.take() {
        stdin.write_all(&json).map_err(|e| format!("could not hand the command to its host: {e}"))?;
    }
    // Reap the host when it ends (while the app runs; launchd does once the app is gone).
    std::thread::spawn(move || {
        let _ = child.wait();
    });
    let on_event: OnEvent = Arc::new(on_event);
    let deadline = Instant::now() + CONNECT;
    loop {
        match attach(dir, on_event.clone()) {
            Ok(remote) => return Ok(remote),
            Err(e) if Instant::now() >= deadline => return Err(format!("the command's host did not answer: {e}")),
            Err(_) => std::thread::sleep(Duration::from_millis(20)),
        }
    }
}

/// Where an attachment's output and exit go (the UI's feed).
pub type OnEvent = Arc<dyn Fn(Event) + Send + Sync>;

/// Attaches to the host of the run whose result directory is `dir`.
pub fn attach(dir: &Path, on_event: OnEvent) -> Result<Remote, String> {
    let stream = UnixStream::connect(socket_path(dir)).map_err(|e| e.to_string())?;
    let mut reader = stream.try_clone().map_err(|e| e.to_string())?;
    let exited = Arc::new(AtomicBool::new(false));
    let hidden = Arc::new(AtomicBool::new(false));
    let (done, quiet, dir) = (exited.clone(), hidden.clone(), dir.to_path_buf());
    std::thread::Builder::new()
        .name("helm-pty-attach".into())
        .spawn(move || {
            while let Some((kind, payload)) = read_frame(&mut reader) {
                match kind {
                    OUTPUT if !payload.is_empty() => on_event(Event::Output(payload)),
                    HIDDEN => quiet.store(payload.first() == Some(&1), Ordering::SeqCst),
                    EXIT => {
                        let code = String::from_utf8_lossy(&payload).trim().parse().unwrap_or(1);
                        done.store(true, Ordering::SeqCst);
                        on_event(Event::Exited(code));
                        return;
                    }
                    _ => {}
                }
            }
            // The host went away without saying: its `exit` file, if it wrote one.
            let code = std::fs::read_to_string(dir.join("exit")).ok().and_then(|s| s.trim().parse().ok()).unwrap_or(1);
            done.store(true, Ordering::SeqCst);
            on_event(Event::Exited(code));
        })
        .map_err(|e| e.to_string())?;
    Ok(Remote { stream: Arc::new(Mutex::new(stream)), exited, hidden, stopping: false })
}

/// Keys and the terminal's replies, framed for the host.
struct InputWriter(Arc<Mutex<UnixStream>>);

impl Write for InputWriter {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        let mut s = self.0.lock().map_err(|_| std::io::Error::other("poisoned"))?;
        s.write_all(&frame(INPUT, buf))?;
        Ok(buf.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

impl Remote {
    fn send(&self, bytes: &[u8]) {
        if let Ok(mut s) = self.stream.lock() {
            let _ = s.write_all(bytes);
        }
    }

    pub fn writer(&self) -> Writer {
        Arc::new(Mutex::new(Box::new(InputWriter(self.stream.clone()))))
    }

    pub fn exited(&self) -> bool {
        self.exited.load(Ordering::SeqCst)
    }

    pub fn write(&self, bytes: &[u8]) {
        if !bytes.is_empty() && !self.exited() {
            self.send(&frame(INPUT, bytes));
        }
    }

    pub fn resize(&self, cols: u16, rows: u16) {
        let mut payload = cols.max(2).to_be_bytes().to_vec();
        payload.extend_from_slice(&rows.max(2).to_be_bytes());
        self.send(&frame(RESIZE, &payload));
    }

    /// Whether the program reads a line with echo off (a password prompt), as the host last saw.
    pub fn typing_hidden(&self) -> bool {
        self.hidden.load(Ordering::SeqCst)
    }

    /// Stop: the host runs the signal ladder (`Pty::stop`).
    pub fn stop(&mut self) {
        if self.exited() || self.stopping {
            return;
        }
        self.stopping = true;
        self.send(&frame(STOP, &[]));
    }

    pub fn stopping(&self) -> bool {
        self.stopping
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Runs the host when a test launched this binary as one (see [`host_command`]).
    #[test]
    fn host_entry() {
        if std::env::var_os("HELM_PTY_HOST_TEST").is_some() && std::env::args().any(|a| a == "host::tests::host_entry") {
            std::process::exit(host_main());
        }
    }

    struct Run {
        remote: Remote,
        events: mpsc::Receiver<Event>,
        dir: PathBuf,
    }

    /// A short directory: a socket path must stay under 104 bytes.
    fn temp_dir(tag: &str) -> PathBuf {
        let stamp = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos() % 1_000_000_000;
        let dir = PathBuf::from(format!("/tmp/hh-{tag}-{}-{stamp}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn sender(tx: mpsc::Sender<Event>) -> impl Fn(Event) + Send + Sync + 'static {
        let tx = Arc::new(Mutex::new(tx));
        move |e| {
            let _ = tx.lock().unwrap().send(e);
        }
    }

    fn start(script: &str, share: bool, tag: &str) -> Run {
        let dir = temp_dir(tag);
        let (tx, events) = mpsc::channel();
        let spec = Spec { script, interpreter: "sh", cwd: &dir, result: Some(&dir), share_output: share, size: (80, 24), env: &[] };
        let remote = launch(&spec, sender(tx)).unwrap();
        Run { remote, events, dir }
    }

    fn read_until(events: &mpsc::Receiver<Event>, want: &str) -> (String, Option<i32>) {
        let deadline = Instant::now() + Duration::from_secs(10);
        let mut out = Vec::new();
        while Instant::now() < deadline {
            match events.recv_timeout(Duration::from_millis(50)) {
                Ok(Event::Output(b)) => {
                    out.extend(b);
                    if !want.is_empty() && String::from_utf8_lossy(&out).contains(want) {
                        return (String::from_utf8_lossy(&out).into(), None);
                    }
                }
                Ok(Event::Exited(code)) => return (String::from_utf8_lossy(&out).into(), Some(code)),
                Err(_) => {}
            }
        }
        panic!("timed out waiting for {want:?}; got {:?}", String::from_utf8_lossy(&out));
    }

    fn file(dir: &Path, name: &str) -> Option<String> {
        std::fs::read_to_string(dir.join(name)).ok()
    }

    #[test]
    fn a_hosted_run_writes_the_result_files_and_streams_output() {
        let run = start("echo hello-host; exit 4", true, "basic");
        let (out, code) = read_until(&run.events, "\u{0}never");
        assert_eq!(code, Some(4));
        assert!(out.contains("hello-host"), "{out:?}");
        assert_eq!(file(&run.dir, "exit").as_deref(), Some("4\n"));
        assert!(file(&run.dir, "pid").is_some());
        assert!(file(&run.dir, "output.log").unwrap().contains("hello-host"));
        assert!(run.remote.exited());
        let deadline = Instant::now() + Duration::from_secs(2);
        while socket_path(&run.dir).exists() && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(20));
        }
        assert!(!socket_path(&run.dir).exists(), "the host removes its socket when the command ends");
        let _ = std::fs::remove_dir_all(&run.dir);
    }

    /// A result directory too long for `dir/pty.sock` (a notice run under macOS's `$TMPDIR`) still
    /// gets a host: the socket moves to a short path, and attach finds it there.
    #[test]
    fn a_run_in_a_long_directory_still_gets_a_socket() {
        use std::os::unix::ffi::OsStrExt;
        let base = temp_dir("long");
        let dir = base.join("helm-notice-runs").join(format!("notice-{}-pi_mcp_login_platform-1712345678901234567", "x".repeat(40)));
        std::fs::create_dir_all(&dir).unwrap();
        assert!(dir.join(SOCKET).as_os_str().as_bytes().len() > 104, "the test needs a path over the limit");
        let (tx, events) = mpsc::channel();
        let spec =
            Spec { script: "echo long-ok; exit 3", interpreter: "sh", cwd: &dir, result: Some(&dir), share_output: true, size: (80, 24), env: &[] };
        let remote = launch(&spec, sender(tx)).expect("the host answers");
        let (out, code) = read_until(&events, "\u{0}never");
        assert_eq!(code, Some(3));
        assert!(out.contains("long-ok"), "{out:?}");
        assert!(remote.exited());
        assert_eq!(file(&dir, "exit").as_deref(), Some("3\n"));
        let deadline = Instant::now() + Duration::from_secs(2);
        while socket_path(&dir).exists() && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(20));
        }
        assert!(!socket_path(&dir).exists(), "the host removes its short socket too");
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn the_command_outlives_the_app_and_a_new_app_reattaches() {
        // The "app" here is the first attachment: drop it, as a quitting app does.
        let run = start("echo before; read line; echo got-$line; exit 0", false, "reattach");
        let _ = read_until(&run.events, "before");
        drop(run.remote);
        drop(run.events);
        // A relaunched app: attaches, sees the scrollback, answers the prompt.
        let (tx, events) = mpsc::channel();
        let again = attach(&run.dir, Arc::new(sender(tx))).unwrap();
        let (out, _) = read_until(&events, "before");
        assert!(out.contains("before"), "the scrollback replays: {out:?}");
        again.write(b"yes\r");
        let (out, code) = read_until(&events, "\u{0}never");
        assert_eq!(code, Some(0));
        assert!(out.contains("got-yes"), "{out:?}");
        assert_eq!(file(&run.dir, "exit").as_deref(), Some("0\n"));
        assert!(file(&run.dir, "output.log").is_none(), "unshared output never reaches the disk");
        let _ = std::fs::remove_dir_all(&run.dir);
    }

    #[test]
    fn the_result_is_written_with_no_app_attached() {
        let run = start("sleep 0.3; echo done", true, "noapp");
        drop(run.remote);
        drop(run.events);
        let deadline = Instant::now() + Duration::from_secs(5);
        while file(&run.dir, "exit").is_none() && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(20));
        }
        assert_eq!(file(&run.dir, "exit").as_deref(), Some("0\n"));
        assert!(file(&run.dir, "output.log").unwrap().contains("done"));
        let _ = std::fs::remove_dir_all(&run.dir);
    }

    #[test]
    fn stop_resize_and_hidden_typing_go_through_the_host() {
        let mut run = start(
            "trap 'stty size' WINCH; stty -echo; printf 'Password: '; read pw; stty echo; echo len=${#pw}; while :; do sleep 0.1; done",
            false,
            "ctl",
        );
        let _ = read_until(&run.events, "Password: ");
        let deadline = Instant::now() + Duration::from_secs(5);
        while !run.remote.typing_hidden() && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(20));
        }
        assert!(run.remote.typing_hidden());
        run.remote.write(b"abc\r");
        let _ = read_until(&run.events, "len=3");
        run.remote.resize(90, 20);
        let _ = read_until(&run.events, "20 90");
        run.remote.stop();
        let (_, code) = read_until(&run.events, "\u{0}never");
        assert!(matches!(code, Some(130 | 143)), "{code:?}");
        let _ = std::fs::remove_dir_all(&run.dir);
    }

    #[test]
    fn the_host_does_not_look_like_the_app_to_the_installer() {
        let run = start("sleep 30", false, "argv");
        let ps = std::process::Command::new("ps").args(["-axo", "command="]).output().unwrap();
        let text = String::from_utf8_lossy(&ps.stdout);
        assert!(text.lines().any(|l| l.starts_with(HOST_NAME)), "the host shows as {HOST_NAME}");
        let mut remote = run.remote;
        remote.stop();
        let _ = read_until(&run.events, "\u{0}never");
        let _ = std::fs::remove_dir_all(&run.dir);
    }
}
