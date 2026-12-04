//! An inline run of a proposed command: the command in a PTY the app owns
//! (docs/design/inline-command-runner.md). This module is the process side, with no UI: spawn,
//! the reader and waiter threads, input, resize, Stop's signal ladder, and the files helmd reads
//! in the run's result directory, the same contract the terminal wrapper keeps (`run.rs`):
//!
//! - `pid`: the command's process id, written right after the spawn, so helmd can tell a run
//!   whose app crashed (the process gone, no `exit`) and mark it lost.
//! - `output.log`: the raw PTY bytes, only when the output is shared. With `shareOutput: false`
//!   it is never created, so the bytes never reach the disk.
//! - `exit`: the exit status, written atomically (`exit.tmp`, then a rename) once the command
//!   ended and its last output is in `output.log`. A command killed by a signal reports
//!   128 + the signal, as a shell does (130 Ctrl-C, 143 Stop's SIGTERM, 129 the app quitting).
//!
//! The app never logs or stores keystrokes: [`Pty::write`] goes straight to the PTY. A password
//! prompt turns echo off, so what the user types there is not in the output at all.

use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use nix::sys::signal::{Signal, killpg};
use nix::sys::termios::LocalFlags;
use nix::sys::wait::{WaitStatus, waitpid};
use nix::unistd::Pid;
use portable_pty::{CommandBuilder, MasterPty, PtySize, native_pty_system};

/// What a run needs to start.
pub struct Spec<'a> {
    /// The script, verbatim (the text on the card).
    pub script: &'a str,
    /// `zsh`, `bash` or `sh`.
    pub interpreter: &'static str,
    pub cwd: &'a Path,
    /// helmd's result directory for the run (`None` in tests that only watch the screen).
    pub result: Option<&'a Path>,
    pub share_output: bool,
    /// Columns and rows.
    pub size: (u16, u16),
    /// The environment the command gets on top of the app's (see [`login_env`]).
    pub env: &'a [(String, String)],
}

/// What the threads report, in order: output chunks, then one `Exited`.
#[derive(Debug, PartialEq, Eq)]
pub enum Event {
    Output(Vec<u8>),
    Exited(i32),
}

/// The PTY's writer, shared by the key handler and the terminal's replies (`terminal.rs`).
pub type Writer = Arc<Mutex<Box<dyn Write + Send>>>;

/// A running (or ended) command.
pub struct Pty {
    master: Box<dyn MasterPty + Send>,
    writer: Writer,
    pid: i32,
    exited: Arc<AtomicBool>,
    result: Option<PathBuf>,
    stopping: bool,
}

impl std::fmt::Debug for Pty {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Pty").field("pid", &self.pid).field("exited", &self.exited.load(Ordering::Relaxed)).finish()
    }
}

/// How long the waiter waits for the reader to drain the PTY after the command exited, before it
/// writes `exit` anyway (a background job may hold the PTY open).
const DRAIN: Duration = Duration::from_millis(500);
/// Stop: SIGINT, then SIGTERM after this, then SIGKILL after as long again.
const STOP_STEP: Duration = Duration::from_secs(2);

/// Starts `spec`; `on_event` runs on the reader and waiter threads (hand the events to the UI).
pub fn spawn(spec: &Spec<'_>, on_event: impl Fn(Event) + Send + Sync + 'static) -> Result<Pty, String> {
    let cmd = crate::run::Command { script: spec.script.to_string(), interpreter: spec.interpreter };
    let (scratch, body) = crate::run::write_body(&cmd, &std::env::temp_dir()).map_err(|e| format!("could not write the command's script: {e}"))?;
    let fail = |e: String| {
        let _ = std::fs::remove_dir_all(&scratch);
        e
    };
    let (cols, rows) = (spec.size.0.max(2), spec.size.1.max(2));
    let pair = native_pty_system()
        .openpty(PtySize { rows, cols, pixel_width: 0, pixel_height: 0 })
        .map_err(|e| fail(format!("could not open a terminal for the command: {e}")))?;
    let mut builder = CommandBuilder::new(spec.interpreter);
    builder.arg(&body);
    builder.cwd(spec.cwd);
    for (k, v) in spec.env {
        builder.env(k, v);
    }
    builder.env("TERM", "xterm-256color");
    builder.env("COLORTERM", "truecolor");
    builder.env("TERM_PROGRAM", "Helm");
    let child = pair.slave.spawn_command(builder).map_err(|e| fail(format!("could not start the command: {e}")))?;
    // The command holds the PTY's other end now; ours would keep it open past the command's exit.
    drop(pair.slave);
    let pid = child.process_id().map(|p| p as i32).ok_or_else(|| fail("the command has no process id".into()))?;
    if let Some(dir) = spec.result {
        let _ = write_atomic(dir, "pid", &format!("{pid}\n"));
    }
    let reader = pair.master.try_clone_reader().map_err(|e| fail(format!("could not read the terminal: {e}")))?;
    let writer: Writer = Arc::new(Mutex::new(pair.master.take_writer().map_err(|e| fail(format!("could not write to the terminal: {e}")))?));
    let log = match spec.result {
        Some(dir) if spec.share_output => Some(open_log(dir).map_err(|e| fail(format!("could not write output.log: {e}")))?),
        _ => None,
    };
    let on_event = Arc::new(on_event);
    let (drained_tx, drained) = mpsc::channel::<()>();
    let to_ui = on_event.clone();
    std::thread::Builder::new()
        .name("helm-pty-read".into())
        .spawn(move || pump(reader, log, &*to_ui, drained_tx))
        .map_err(|e| format!("could not start the reader: {e}"))?;
    let exited = Arc::new(AtomicBool::new(false));
    let done = exited.clone();
    let result = spec.result.map(Path::to_path_buf);
    let to = result.clone();
    std::thread::Builder::new()
        .name("helm-pty-wait".into())
        .spawn(move || {
            // The std Child stays alive (unwaited) so nothing else reaps the pid first.
            let _child = child;
            let code = wait_code(pid);
            let _ = drained.recv_timeout(DRAIN);
            if let Some(dir) = &to {
                let _ = write_atomic(dir, "exit", &format!("{code}\n"));
            }
            let _ = std::fs::remove_dir_all(&scratch);
            done.store(true, Ordering::SeqCst);
            on_event(Event::Exited(code));
        })
        .map_err(|e| format!("could not start the waiter: {e}"))?;
    Ok(Pty { master: pair.master, writer, pid, exited, result, stopping: false })
}

fn open_log(dir: &Path) -> std::io::Result<std::fs::File> {
    use std::os::unix::fs::OpenOptionsExt;
    std::fs::OpenOptions::new().create(true).append(true).mode(0o600).open(dir.join("output.log"))
}

/// The reader: PTY bytes to `output.log` (when shared) and to the UI, until the PTY closes.
fn pump(mut reader: Box<dyn Read + Send>, mut log: Option<std::fs::File>, on_event: &(dyn Fn(Event) + Send + Sync), drained: mpsc::Sender<()>) {
    let mut buf = vec![0u8; 64 * 1024];
    loop {
        match reader.read(&mut buf) {
            Ok(0) | Err(_) => break,
            Ok(n) => {
                if let Some(f) = log.as_mut()
                    && f.write_all(&buf[..n]).is_err()
                {
                    log = None;
                }
                on_event(Event::Output(buf[..n].to_vec()));
            }
        }
    }
    if let Some(f) = log.as_mut() {
        let _ = f.flush();
    }
    let _ = drained.send(());
}

/// Waits for `pid` and returns its status as a shell reports it.
fn wait_code(pid: i32) -> i32 {
    loop {
        match waitpid(Pid::from_raw(pid), None) {
            Ok(status) => {
                if let Some(code) = status_code(status) {
                    return code;
                }
            }
            Err(nix::errno::Errno::EINTR) => continue,
            Err(_) => return 1,
        }
    }
}

/// A wait status as a shell's `$?`: the exit code, or 128 + the signal that ended it. `None` for
/// a stop or continue (keep waiting).
pub fn status_code(status: WaitStatus) -> Option<i32> {
    match status {
        WaitStatus::Exited(_, code) => Some(code),
        WaitStatus::Signaled(_, sig, _) => Some(128 + sig as i32),
        _ => None,
    }
}

/// Writes `dir/name` atomically (`name.tmp`, then a rename), as the terminal wrapper does.
fn write_atomic(dir: &Path, name: &str, text: &str) -> std::io::Result<()> {
    let tmp = dir.join(format!("{name}.tmp"));
    std::fs::write(&tmp, text)?;
    std::fs::rename(&tmp, dir.join(name))
}

impl Pty {
    #[cfg(test)]
    pub fn pid(&self) -> i32 {
        self.pid
    }

    pub fn writer(&self) -> Writer {
        self.writer.clone()
    }

    /// Whether the command ended (its `exit` is written).
    pub fn exited(&self) -> bool {
        self.exited.load(Ordering::SeqCst)
    }

    /// Bytes for the command (keys, a paste).
    pub fn write(&self, bytes: &[u8]) {
        if bytes.is_empty() || self.exited() {
            return;
        }
        if let Ok(mut w) = self.writer.lock() {
            let _ = w.write_all(bytes).and_then(|()| w.flush());
        }
    }

    pub fn resize(&self, cols: u16, rows: u16) {
        let _ = self.master.resize(PtySize { rows: rows.max(2), cols: cols.max(2), pixel_width: 0, pixel_height: 0 });
    }

    /// Whether the program is reading a line with echo off: a password or 2FA prompt. A
    /// full-screen program turns echo off too, but also canonical mode, so it does not count.
    pub fn typing_hidden(&self) -> bool {
        self.master.get_termios().is_some_and(|t| hidden_input(t.local_flags))
    }

    /// Stop: SIGINT to the command's process group now, SIGTERM after 2 s, SIGKILL after 4 s,
    /// each only while it still runs. A second Stop does nothing more.
    pub fn stop(&mut self) {
        if self.exited() || self.stopping {
            return;
        }
        self.stopping = true;
        let (pid, exited) = (self.pid, self.exited.clone());
        signal(pid, Signal::SIGINT);
        let _ = std::thread::Builder::new().name("helm-pty-stop".into()).spawn(move || {
            for sig in [Signal::SIGTERM, Signal::SIGKILL] {
                std::thread::sleep(STOP_STEP);
                if exited.load(Ordering::SeqCst) {
                    return;
                }
                signal(pid, sig);
            }
        });
    }

    pub fn stopping(&self) -> bool {
        self.stopping
    }

    /// The app is quitting: SIGHUP the command (as a closed terminal window would) and record
    /// 129 now, since the waiter may not get to write it before the process ends.
    pub fn hang_up(&self) {
        if self.exited() {
            return;
        }
        signal(self.pid, Signal::SIGHUP);
        if let Some(dir) = &self.result {
            let _ = write_atomic(dir, "exit", "129\n");
        }
    }
}

/// Signals the command's process group (the command leads its own session, so its group is its
/// pid, and a non-interactive shell runs its jobs in it), and the command itself in case it
/// moved to another group.
fn signal(pid: i32, sig: Signal) {
    let _ = killpg(Pid::from_raw(pid), sig);
    let _ = nix::sys::signal::kill(Pid::from_raw(pid), sig);
}

/// Echo off in canonical (line) mode: a password prompt.
pub fn hidden_input(flags: LocalFlags) -> bool {
    !flags.contains(LocalFlags::ECHO) && flags.contains(LocalFlags::ICANON)
}

/// The user's login-shell environment, as a terminal has it: an app opened from the Dock gets
/// launchd's bare PATH, without mise or Homebrew. Read once (in the background from
/// [`warm_login_env`]), through `$SHELL -l -i -c` with a marker, since an interactive shell's
/// startup may print. Empty when it fails; the app's own environment applies then.
pub fn login_env() -> &'static [(String, String)] {
    LOGIN_ENV.get_or_init(read_login_env)
}

static LOGIN_ENV: OnceLock<Vec<(String, String)>> = OnceLock::new();

/// Starts reading [`login_env`] on a worker, so the first Run does not wait for it.
pub fn warm_login_env() {
    let _ = std::thread::Builder::new().name("helm-login-env".into()).spawn(|| {
        login_env();
    });
}

const ENV_MARK: &str = "__HELM_ENV__";

fn read_login_env() -> Vec<(String, String)> {
    use std::process::{Command, Stdio};
    let shell = crate::client::login_shell();
    let script = format!("printf '\\0{ENV_MARK}\\0'; env -0");
    let child = Command::new(&shell)
        .args(["-l", "-i", "-c", &script])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .current_dir(crate::run::home().unwrap_or_else(|| PathBuf::from("/")))
        .spawn();
    let Ok(mut child) = child else { return Vec::new() };
    let (tx, rx) = mpsc::channel();
    let mut out = child.stdout.take();
    std::thread::spawn(move || {
        let mut buf = Vec::new();
        if let Some(o) = out.as_mut() {
            let _ = o.read_to_end(&mut buf);
        }
        let _ = tx.send(buf);
    });
    let Ok(buf) = rx.recv_timeout(Duration::from_secs(5)) else {
        let _ = child.kill();
        let _ = child.wait();
        return Vec::new();
    };
    let _ = child.wait();
    parse_env(&buf)
}

/// The `KEY=value` pairs after the marker in `env -0`'s output. Variables that belong to the
/// shell instance or the app's own session are left out.
pub fn parse_env(out: &[u8]) -> Vec<(String, String)> {
    let text = String::from_utf8_lossy(out);
    let Some(at) = text.find(&format!("\0{ENV_MARK}\0")) else { return Vec::new() };
    let skip = ["PWD", "OLDPWD", "SHLVL", "_", "TERM", "TERM_PROGRAM", "TERM_PROGRAM_VERSION", "TERM_SESSION_ID", "COLORTERM"];
    text[at + ENV_MARK.len() + 2..]
        .split('\0')
        .filter_map(|kv| kv.split_once('='))
        .filter(|(k, _)| !k.is_empty() && !skip.contains(k) && !k.starts_with("HELM_"))
        .map(|(k, v)| (k.to_string(), v.to_string()))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Instant;

    struct Run {
        pty: Pty,
        events: mpsc::Receiver<Event>,
        dir: PathBuf,
    }

    fn temp_dir(tag: &str) -> PathBuf {
        let stamp = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos();
        let dir = std::env::temp_dir().join(format!("helm-pty-test-{tag}-{}-{stamp}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn start(script: &str, share: bool, tag: &str) -> Run {
        let dir = temp_dir(tag);
        let (tx, events) = mpsc::channel();
        let tx = Mutex::new(tx);
        let spec = Spec { script, interpreter: "sh", cwd: &dir, result: Some(&dir), share_output: share, size: (80, 24), env: &[] };
        let pty = spawn(&spec, move |e| {
            let _ = tx.lock().unwrap().send(e);
        })
        .unwrap();
        Run { pty, events, dir }
    }

    /// Output until `want` shows up (or the command exits), as text.
    fn read_until(run: &Run, want: &str) -> (String, Option<i32>) {
        let deadline = Instant::now() + Duration::from_secs(10);
        let mut out = Vec::new();
        while Instant::now() < deadline {
            match run.events.recv_timeout(Duration::from_millis(50)) {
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
    fn output_exit_and_pid_reach_the_result_dir() {
        let run = start("printf '\\033[31mred\\033[0m done\\n'; exit 3", true, "exit");
        let (out, code) = read_until(&run, "\u{0}never");
        assert_eq!(code, Some(3));
        assert!(out.contains("done"), "{out:?}");
        assert_eq!(file(&run.dir, "exit").as_deref(), Some("3\n"));
        assert_eq!(file(&run.dir, "pid").unwrap().trim().parse::<i32>().unwrap(), run.pty.pid());
        let log = file(&run.dir, "output.log").unwrap();
        assert!(log.contains("\u{1b}[31mred\u{1b}[0m done"), "raw bytes, escapes and all: {log:?}");
        assert!(run.pty.exited());
        let _ = std::fs::remove_dir_all(&run.dir);
    }

    #[test]
    fn unshared_output_never_reaches_the_disk() {
        let run = start("echo secret-output", false, "private");
        let (out, code) = read_until(&run, "\u{0}never");
        assert_eq!(code, Some(0));
        assert!(out.contains("secret-output"));
        assert!(file(&run.dir, "output.log").is_none());
        assert_eq!(file(&run.dir, "exit").as_deref(), Some("0\n"));
        let _ = std::fs::remove_dir_all(&run.dir);
    }

    #[test]
    fn a_password_typed_at_a_hidden_prompt_is_never_in_the_output() {
        let run = start("stty -echo; printf 'Password: '; read pw; stty echo; printf '\\nlen=%s\\n' \"${#pw}\"", true, "pw");
        let (_, _) = read_until(&run, "Password: ");
        // The prompt reads with echo off in line mode.
        let deadline = Instant::now() + Duration::from_secs(5);
        while !run.pty.typing_hidden() && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(20));
        }
        assert!(run.pty.typing_hidden(), "echo is off at the prompt");
        run.pty.write(b"hunter2-secret\r");
        let (out, code) = read_until(&run, "\u{0}never");
        assert_eq!(code, Some(0));
        assert!(out.contains("len=14"), "the program got the password: {out:?}");
        assert!(!out.contains("hunter2"), "{out:?}");
        let log = file(&run.dir, "output.log").unwrap();
        assert!(log.contains("Password: ") && log.contains("len=14"));
        assert!(!log.contains("hunter2"), "{log:?}");
        assert!(!run.pty.typing_hidden() || run.pty.exited());
        let _ = std::fs::remove_dir_all(&run.dir);
    }

    #[test]
    fn stop_interrupts_a_running_command() {
        let mut run = start("echo started; sleep 30", true, "stop");
        let _ = read_until(&run, "started");
        let t = Instant::now();
        run.pty.stop();
        assert!(run.pty.stopping());
        let (_, code) = read_until(&run, "\u{0}never");
        assert!(matches!(code, Some(130 | 143)), "{code:?}");
        assert!(t.elapsed() < Duration::from_secs(5));
        assert_eq!(file(&run.dir, "exit").map(|s| s.trim().to_string()), code.map(|c| c.to_string()));
        let _ = std::fs::remove_dir_all(&run.dir);
    }

    #[test]
    fn stop_escalates_when_sigint_is_ignored() {
        let mut run = start("trap '' INT; echo ready; while :; do sleep 1; done", false, "escalate");
        let _ = read_until(&run, "ready");
        run.pty.stop();
        let (_, code) = read_until(&run, "\u{0}never");
        assert!(matches!(code, Some(143 | 137)), "{code:?}");
        let _ = std::fs::remove_dir_all(&run.dir);
    }

    #[test]
    fn hang_up_records_129() {
        let run = start("echo up; sleep 30", false, "hup");
        let _ = read_until(&run, "up");
        run.pty.hang_up();
        assert_eq!(file(&run.dir, "exit").as_deref(), Some("129\n"));
        let (_, code) = read_until(&run, "\u{0}never");
        assert_eq!(code, Some(129));
        let _ = std::fs::remove_dir_all(&run.dir);
    }

    #[test]
    fn resize_reaches_the_program() {
        let run = start("trap 'stty size; exit 0' WINCH; echo ready; while :; do sleep 0.1; done", false, "winch");
        let _ = read_until(&run, "ready");
        run.pty.resize(100, 30);
        let (out, code) = read_until(&run, "\u{0}never");
        assert_eq!(code, Some(0));
        assert!(out.contains("30 100"), "{out:?}");
        let _ = std::fs::remove_dir_all(&run.dir);
    }

    #[test]
    fn statuses_read_as_a_shell_reports_them() {
        let p = Pid::from_raw(1);
        assert_eq!(status_code(WaitStatus::Exited(p, 2)), Some(2));
        assert_eq!(status_code(WaitStatus::Signaled(p, Signal::SIGINT, false)), Some(130));
        assert_eq!(status_code(WaitStatus::Signaled(p, Signal::SIGHUP, false)), Some(129));
        assert_eq!(status_code(WaitStatus::Signaled(p, Signal::SIGTERM, false)), Some(143));
        assert_eq!(status_code(WaitStatus::Stopped(p, Signal::SIGTSTP)), None);
    }

    #[test]
    fn hidden_input_is_echo_off_in_line_mode() {
        assert!(hidden_input(LocalFlags::ICANON));
        assert!(!hidden_input(LocalFlags::ICANON | LocalFlags::ECHO));
        assert!(!hidden_input(LocalFlags::empty()), "raw mode is a full-screen program");
    }

    #[test]
    fn the_login_env_skips_startup_noise_and_shell_variables() {
        let out = b"welcome!\n\0__HELM_ENV__\0PATH=/opt/homebrew/bin:/usr/bin\0SHLVL=2\0HELM_TOKEN=x\0EDITOR=vim\0A=b=c\0";
        assert_eq!(
            parse_env(out),
            vec![("PATH".into(), "/opt/homebrew/bin:/usr/bin".into()), ("EDITOR".into(), "vim".into()), ("A".into(), "b=c".into())]
        );
        assert!(parse_env(b"no marker").is_empty());
    }
}
