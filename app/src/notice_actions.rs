//! One-click fixes on Orchestrator notices. helmd recognises notices it knows a fix for and lists
//! them in `DispatchNotice.actions` (`src/daemon/dispatch-host/notice-actions.ts`): Pi's "MCP
//! servers need attention: platform: needs sign-in" carries `pi mcp login platform`.
//!
//! Each action is a button. A click is the consent: the command starts at once in a PTY host of
//! the app's own (`host.rs`), drawn under the notice as the same terminal the command card uses
//! (`terminal_view.rs`), so the browser sign-in and any prompt work there. There is no proposer to
//! tell, so nothing goes through helmd: the run's result directory is a private temporary one.
//! When the command exits 0 the button turns into "Signed in to …" and, once every action of the
//! notice is done, the notice is marked fixed.
//!
//! A new kind of fix needs only a recogniser in helmd; the app shows any action the same way
//! (`done_label` words the finished button by kind).

use std::path::PathBuf;

use rune::{El, col, row, text};
use rune_kit::{Button, ButtonVariant, ControlSize, Kit, glyphs};

use crate::protocol::{DispatchNotice, DispatchNoticeAction};
use crate::state::App;
use crate::terminal_view::RunKey;

/// The terminal key of a notice's action: one run per (notice, target).
pub fn run_key(notice_id: &str, a: &DispatchNoticeAction) -> RunKey {
    (format!("notice:{notice_id}"), format!("{}:{}", a.kind, a.target))
}

/// Where an action is.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum State {
    Ready,
    Running,
    Done,
    Failed(i32),
}

pub fn state(s: &App, notice_id: &str, a: &DispatchNoticeAction) -> State {
    match s.terminals.get(&run_key(notice_id, a)) {
        None => State::Ready,
        Some(t) => match t.exit {
            None => State::Running,
            Some(0) => State::Done,
            Some(code) => State::Failed(code),
        },
    }
}

/// Every action of the notice ran and succeeded.
pub fn all_done(s: &App, n: &DispatchNotice) -> bool {
    !n.actions.is_empty() && n.actions.iter().all(|a| state(s, &n.id, a) == State::Done)
}

fn done_label(a: &DispatchNoticeAction) -> String {
    match a.kind.as_str() {
        "mcp-login" => format!("Signed in to {}", a.target),
        "transfer" if a.label == "Accept" => "Accepted".into(),
        "transfer" => "Dismissed".into(),
        _ => format!("{}: done", a.label),
    }
}

impl App {
    /// The button: runs the action's command in a terminal under the notice.
    pub fn run_notice_action(&mut self, notice_id: &str, a: &DispatchNoticeAction) {
        let key = run_key(notice_id, a);
        if self.terminals.get(&key).is_some_and(|t| t.running()) {
            return;
        }
        self.terminals.remove_ended(&key);
        self.notice_action_errors.remove(&key);
        if cfg!(test) {
            return;
        }
        if let Err(e) = self.start_notice_action(&key, a) {
            self.notice_action_errors.insert(key, e);
        }
    }

    fn start_notice_action(&mut self, key: &RunKey, a: &DispatchNoticeAction) -> Result<(), String> {
        let to_ui = self.client.as_ref().map(|c| c.to_ui()).ok_or("not connected to helmd")?;
        let dir = result_dir(key)?;
        let home = std::env::var_os("HOME").map(PathBuf::from).unwrap_or_else(std::env::temp_dir);
        let spec = crate::pty::Spec {
            script: &a.command,
            interpreter: "zsh",
            cwd: &home,
            result: Some(&dir),
            share_output: false,
            size: (self.terminals.cols, crate::terminal_view::ROWS),
            env: crate::pty::login_env(),
        };
        let t = crate::terminal_view::start(&spec, key.clone(), to_ui)?;
        self.terminals.insert(key.clone(), t);
        Ok(())
    }

    fn stop_notice_action(&mut self, key: &RunKey) {
        if let Some(t) = self.terminals.get_mut(key) {
            t.stop();
        }
    }
}

/// A fresh private directory for the run's host socket, pid and exit files. Under macOS's long
/// `$TMPDIR`, `dir/pty.sock` may not fit a Unix socket; the host then listens in `/tmp`
/// ([`crate::host::socket_path`]), so the key here may stay readable.
fn result_dir(key: &RunKey) -> Result<PathBuf, String> {
    let stamp = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0);
    let safe: String = format!("{}-{}", key.0, key.1).chars().map(|c| if c.is_ascii_alphanumeric() || c == '-' { c } else { '_' }).collect();
    let dir = std::env::temp_dir().join("helm-notice-runs").join(format!("{safe}-{stamp}"));
    std::fs::create_dir_all(&dir).map_err(|e| format!("could not make the run's directory: {e}"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700));
    }
    Ok(dir)
}

/// The notice's buttons, and the terminal of a run that is going or failed. None without actions.
pub fn bar(s: &App, k: &Kit, key: &str, n: &DispatchNotice) -> Option<El> {
    if n.actions.is_empty() {
        return None;
    }
    let mut buttons = row().key(format!("{key}-actions")).w_full().gap(6.0).center_y().flex_wrap();
    let mut terms = Vec::new();
    for (i, a) in n.actions.iter().enumerate() {
        let bk = format!("{key}-action-{i}");
        let rk = run_key(&n.id, a);
        let st = state(s, &n.id, a);
        let b = match st {
            State::Ready | State::Failed(_) => {
                let (id, act) = (n.id.clone(), a.clone());
                let label = if matches!(st, State::Failed(_)) { format!("Retry: {}", a.label) } else { a.label.clone() };
                Button::new(label)
                    .icon(&glyphs::TRIANGLE_RIGHT)
                    .variant(if st == State::Ready { ButtonVariant::Submit } else { ButtonVariant::Ghost })
                    .control_size(ControlSize::Small)
                    .disabled(!s.connected())
                    .help(if a.kind == "mcp-login" {
                        format!("Runs `{}` here; Pi opens your browser to sign in", a.command)
                    } else {
                        format!("Runs `{}` here", a.command)
                    })
                    .on_press(move |s: &mut App| s.run_notice_action(&id, &act))
                    .build(k)
            }
            State::Running => {
                let rk2 = rk.clone();
                Button::new(format!("Stop: {}", a.label))
                    .variant(ButtonVariant::Ghost)
                    .control_size(ControlSize::Small)
                    .help("Interrupt the command")
                    .on_press(move |s: &mut App| s.stop_notice_action(&rk2))
                    .build(k)
            }
            State::Done => Button::new(done_label(a))
                .icon(&glyphs::CHECK_SMALL)
                .variant(ButtonVariant::Ghost)
                .control_size(ControlSize::Small)
                .disabled(true)
                .build(k),
        };
        buttons = buttons.child(b.key(bk.clone()));
        if let State::Failed(code) = st {
            buttons = buttons.child(text(format!("exited {code}")).font(k.ty.small).color(k.c.danger.icon));
        }
        if let Some(e) = s.notice_action_errors.get(&rk) {
            buttons = buttons.child(text(e.clone()).font(k.ty.small).color(k.c.danger.icon));
        }
        if let Some(t) = s.terminals.get(&rk).filter(|_| st != State::Done) {
            terms.push(crate::terminal_view::view(t, &rk, &bk));
        }
    }
    Some(col().w_full().gap(6.0).child(buttons).children(terms))
}
