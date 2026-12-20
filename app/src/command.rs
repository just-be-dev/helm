//! Proposed commands: the command card. An agent or thread proposes a shell command
//! (`propose_command`, helmd's `command.propose`); it arrives as a needs-you item with `command`.
//! The card shows why, the exact command, where it runs and who proposed it, with three buttons:
//!
//! - **Run**: `command.run` with `inline` (helmd records the run and makes a private result
//!   directory), then the command runs in a PTY of the app's own. From then on it is no longer a
//!   needs-you: it moves to the command dock above the composer (`dock.rs`), where its terminal
//!   shows and takes the keyboard (`pty.rs`, `terminal_view.rs`): browser logins, 2FA and password
//!   prompts work there. The card says it runs, with **Show in dock** and **Stop** (no second
//!   terminal). The click was the consent, so it starts at once. **Stop** interrupts it.
//!   When it ends, the app writes the exit status (and the raw output, when shared) into the
//!   result directory, as the terminal wrapper does, and helmd tells the proposer and resolves the
//!   item. If the PTY does not start, `command.cancel` makes the item open again.
//! - **Open in terminal**: the same, but in the user's terminal app (`run::open_accepted_in_terminal`,
//!   the default terminal such as Rex), where the wrapper writes the result.
//! - **Copy**: the command to the clipboard; the item stays open.
//! - **Decline**: `command.decline`; the proposer is told it did not run, the item is dropped.
//!   While a run is going the same button reads **Stop waiting** (the proposer hears the result is
//!   unknown).
//!
//! Nothing runs without a click on Run, and what runs is the text on the card: the app sends that
//! text with `command.run` and helmd refuses it if it differs from the proposal.
//!
//! The card is one self-contained component ([`card`]) drawn in the Orchestrator transcript's
//! needs-you card, the answer panel and the agent pane, so it can become a feed item later.

use std::collections::{HashMap, HashSet};
use std::path::Path;

use rune::{El, Tx, col, el, row, text};
use rune_kit::{Badge, BadgeVariant, Button, ButtonVariant, Checkbox, ControlSize, Kit, glyphs};
use serde_json::{Value, json};

use crate::protocol::{AgentDigest, CommandProposal, CommandRun, DigestItem};
use crate::state::App;
use crate::ui;

/// The app's side of proposed commands: clicks in flight and their errors, by (agent, item).
#[derive(Default)]
pub struct Commands {
    pending: HashSet<(String, String)>,
    errors: HashMap<(String, String), String>,
    /// Items whose output the user keeps to themselves for this run (the card's checkbox).
    private: HashSet<(String, String)>,
}

impl Commands {
    pub fn pending(&self, agent_id: &str, item_id: &str) -> bool {
        self.pending.contains(&(agent_id.to_string(), item_id.to_string()))
    }

    pub fn error(&self, agent_id: &str, item_id: &str) -> Option<&str> {
        self.errors.get(&(agent_id.to_string(), item_id.to_string())).map(String::as_str)
    }

    /// Whether this run's output goes back to the proposer: what the proposal asked, unless the
    /// user unticked "Share the output" (they can only turn sharing off).
    pub fn shares(&self, agent_id: &str, item_id: &str, c: &CommandProposal) -> bool {
        c.share_output != Some(false) && !self.private.contains(&(agent_id.to_string(), item_id.to_string()))
    }

    pub fn toggle_share(&mut self, agent_id: &str, item_id: &str) {
        let key = (agent_id.to_string(), item_id.to_string());
        if !self.private.remove(&key) {
            self.private.insert(key);
        }
    }

    fn start(&mut self, agent_id: &str, item_id: &str) -> bool {
        let key = (agent_id.to_string(), item_id.to_string());
        self.errors.remove(&key);
        self.pending.insert(key)
    }

    fn finish(&mut self, agent_id: &str, item_id: &str, error: Option<String>) {
        let key = (agent_id.to_string(), item_id.to_string());
        self.pending.remove(&key);
        match error {
            Some(e) => {
                self.errors.insert(key, e);
            }
            None => {
                self.errors.remove(&key);
            }
        }
    }
}

/// Where a proposed command is.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Phase {
    /// Waiting for the user: Run, Copy, Decline.
    Proposed,
    /// Run was clicked: helmd recorded the run and the terminal has it; no exit status yet.
    Running,
    /// It ended with this status.
    Ended(i64),
    /// It ran, but helmd lost its result directory (no status).
    Lost,
    Declined,
}

pub fn phase(c: &CommandProposal) -> Phase {
    if c.declined.is_some() {
        return Phase::Declined;
    }
    match &c.run {
        None => Phase::Proposed,
        Some(CommandRun { lost: true, .. }) => Phase::Lost,
        Some(CommandRun { exit_code: Some(code), .. }) => Phase::Ended(*code),
        Some(_) => Phase::Running,
    }
}

/// The interpreter a proposal names (`zsh` unless it says `bash` or `sh`).
pub fn interpreter(shell: &str) -> &'static str {
    match shell {
        "bash" => "bash",
        "sh" => "sh",
        _ => "zsh",
    }
}

/// The command's state now: the open item's, else the record of how it ended, else the item in
/// the agent's done list, else `snapshot` (what a transcript card captured).
pub fn current(
    agents: &[AgentDigest],
    history: Option<&crate::needs::History>,
    agent_id: &str,
    item_id: &str,
    snapshot: Option<&CommandProposal>,
) -> Option<CommandProposal> {
    let digest = agents.iter().find(|c| c.agent_id == agent_id).map(|c| &c.digest);
    if let Some(c) = digest.and_then(|d| d.needs_you.iter().find(|i| i.id == item_id)).and_then(|i| i.command.as_ref()) {
        return Some(c.clone());
    }
    if let Some(c) = history.and_then(|h| h.get(&(agent_id.to_string(), item_id.to_string()))).and_then(|r| r.command.as_ref()) {
        return Some(c.clone());
    }
    if let Some(c) = digest.and_then(|d| d.done.iter().find(|i| i.id == item_id)).and_then(|i| i.command.as_ref()) {
        return Some(c.clone());
    }
    snapshot.cloned()
}

/// Who proposed it, for the card and the terminal's title: the thread's name when it is a
/// thread the app knows, else the agent's name.
fn proposer(s: &App, agent_id: &str, agent_name: &str, c: &CommandProposal) -> String {
    if c.proposed_by.is_empty() || crate::feed::is_own_thread(&c.proposed_by, agent_id) {
        return agent_name.to_string();
    }
    let name = s.thread_name(agent_id, &c.proposed_by);
    if name == c.proposed_by { format!("{agent_name} ({name})") } else { format!("{agent_name}'s crew thread {name}") }
}

impl App {
    /// The item a command card shows: the open one, else (once helmd resolved it) the copy its
    /// inline run kept, with the run's exit, so the card goes on showing the finished screen.
    pub fn command_item(&self, agent_id: &str, item_id: &str) -> Option<DigestItem> {
        if let Some(item) = self.need_item(agent_id, item_id) {
            return Some(item.clone());
        }
        let t = self.terminals.get(&(agent_id.to_string(), item_id.to_string()))?;
        let mut item = t.item.clone()?;
        if let Some(run) = item.command.as_mut().and_then(|c| c.run.as_mut()) {
            run.exit_code = run.exit_code.or(t.exit.map(i64::from));
        }
        Some(item)
    }

    /// The open item a click acts on, with its command.
    fn open_command(&self, agent_id: &str, item_id: &str) -> Option<(DigestItem, CommandProposal)> {
        let item = self.need_item(agent_id, item_id)?;
        Some((item.clone(), item.command.clone()?))
    }

    /// Run on a command card: in the app's own terminal (`inline`), shown in the command dock
    /// (`dock.rs`) where it takes the keyboard, or in the user's terminal app ("Open in
    /// terminal", see the module docs).
    pub fn run_proposed(&mut self, agent_id: &str, item_id: &str, inline: bool) {
        let Some((item, c)) = self.open_command(agent_id, item_id) else { return };
        if c.run.is_some() || c.declined.is_some() {
            return;
        }
        if !self.connected() {
            self.commands.finish(agent_id, item_id, Some("not connected to helmd".into()));
            return;
        }
        if !self.commands.start(agent_id, item_id) {
            return;
        }
        let name = self.agent_digests().iter().find(|d| d.agent_id == agent_id).map(|d| d.name.clone()).unwrap_or_else(|| agent_id.to_string());
        let from = proposer(self, agent_id, &name, &c);
        let (cid, iid) = (agent_id.to_string(), item_id.to_string());
        let shown = c.command.clone();
        let share = self.commands.shares(agent_id, item_id, &c);
        let params = json!({ "agentId": cid, "itemId": iid, "command": shown, "shareOutput": share, "inline": inline });
        self.cue(crate::sound::Cue::Run);
        self.call_public("command.run", params, move |s, tx, reply| {
            let started = reply.map_err(|e| crate::state::dispatch_error_text(&e)).and_then(|v| {
                let run: Option<CommandRun> = v.pointer("/command/run").cloned().and_then(|r| serde_json::from_value(r).ok());
                run.ok_or_else(|| "helmd did not start the run".to_string())
            });
            let run = match started {
                Ok(run) => run,
                Err(e) => {
                    s.commands.finish(&cid, &iid, Some(e));
                    return;
                }
            };
            // What runs is the text the user saw on the card (helmd checked it is the proposal).
            let cmd = crate::run::Command { script: shown, interpreter: interpreter(&c.shell) };
            let opened = if cfg!(test) {
                Ok(())
            } else if inline {
                let mut item = item;
                if let Some(c) = item.command.as_mut() {
                    c.run = Some(run.clone());
                }
                s.start_inline(&cid, &iid, &cmd, &run, share, item)
            } else {
                let report = crate::run::Report { result: Path::new(&run.result_dir), share_output: share };
                crate::run::open_accepted_in_terminal(&cmd, &run.cwd, &from, &report)
            };
            match opened {
                Ok(()) => {
                    s.commands.finish(&cid, &iid, None);
                    // It runs: out of Needs-you and into the dock now, not at the next `status`.
                    s.note_run(&cid, &iid, run);
                    if inline {
                        // The run's terminal is in the dock: type there.
                        s.show_in_dock(&(cid.clone(), iid.clone()), tx);
                    }
                }
                Err(e) => {
                    s.call_public("command.cancel", json!({ "agentId": cid, "itemId": iid, "error": e }), |s, _, _| s.refresh_status());
                    s.commands.finish(&cid, &iid, Some(e));
                }
            }
            s.refresh_status();
        });
    }

    /// Records `run` on the item in the app's copy of the digest (helmd's next `status` says the same).
    fn note_run(&mut self, agent_id: &str, item_id: &str, run: CommandRun) {
        let Some(st) = self.status.as_mut() else { return };
        let item = st.agents.iter_mut().filter(|d| d.agent_id == agent_id).flat_map(|d| d.digest.needs_you.iter_mut()).find(|i| i.id == item_id);
        if let Some(c) = item.and_then(|i| i.command.as_mut()).filter(|c| c.run.is_none()) {
            c.run = Some(run);
        }
    }

    /// The command in a PTY of the app's own, shown in the command dock (`terminal_view.rs`, `dock.rs`).
    fn start_inline(
        &mut self,
        agent_id: &str,
        item_id: &str,
        cmd: &crate::run::Command,
        run: &CommandRun,
        share: bool,
        item: DigestItem,
    ) -> Result<(), String> {
        let to_ui = self.client.as_ref().map(|c| c.to_ui()).ok_or("not connected to helmd")?;
        let key = (agent_id.to_string(), item_id.to_string());
        let cwd = std::path::PathBuf::from(&run.cwd);
        let spec = crate::pty::Spec {
            script: &cmd.script,
            interpreter: cmd.interpreter,
            cwd: &cwd,
            result: Some(Path::new(&run.result_dir)),
            share_output: share,
            size: (self.terminals.cols, crate::terminal_view::ROWS),
            env: crate::pty::login_env(),
        };
        let mut t = crate::terminal_view::start(&spec, key.clone(), to_ui)?;
        t.item = Some(item);
        t.docked = true;
        self.terminals.insert(key, t);
        Ok(())
    }

    /// Re-attaches to inline runs still going under their hosts (`host.rs`) that have no terminal
    /// here: the app relaunched while they ran. Called when `status` arrives.
    pub fn reattach_runs(&mut self) {
        if cfg!(test) {
            return;
        }
        let Some(to_ui) = self.client.as_ref().map(|c| c.to_ui()) else { return };
        let mut going = Vec::new();
        for d in self.agent_digests() {
            for item in &d.digest.needs_you {
                let Some(run) = item.command.as_ref().and_then(|c| c.run.as_ref()) else { continue };
                let key = (d.agent_id.clone(), item.id.clone());
                if run.inline && run.exit_code.is_none() && !run.lost && self.terminals.may_attach(&key) {
                    going.push((key, Path::new(&run.result_dir).to_path_buf(), item.clone()));
                }
            }
        }
        for (key, dir, item) in going {
            if !crate::host::socket_path(&dir).exists() {
                continue;
            }
            match crate::terminal_view::reattach(&dir, key.clone(), self.terminals.cols, to_ui.clone()) {
                Ok(mut t) => {
                    t.item = Some(item);
                    self.terminals.insert(key, t);
                }
                Err(_) => self.terminals.unreachable(key),
            }
        }
    }

    /// The card's Show output / Hide output on an ended inline run.
    pub fn toggle_run_lines(&mut self, key: &crate::terminal_view::RunKey) {
        if let Some(t) = self.terminals.get_mut(key) {
            t.expanded = !t.expanded;
            if !t.expanded {
                // Collapsed again: the strip's beat starts over.
                t.settled = Some(std::time::Instant::now());
            }
        }
    }

    /// Stop on a card whose command runs in the app.
    pub fn stop_inline(&mut self, agent_id: &str, item_id: &str) {
        if let Some(t) = self.terminals.get_mut(&(agent_id.to_string(), item_id.to_string())) {
            t.stop();
        }
    }

    /// Decline (or, while it runs, Stop waiting) on a command card.
    pub fn decline_proposed(&mut self, agent_id: &str, item_id: &str) {
        let Some((_, c)) = self.open_command(agent_id, item_id) else { return };
        if !self.connected() {
            self.commands.finish(agent_id, item_id, Some("not connected to helmd".into()));
            return;
        }
        if !self.commands.start(agent_id, item_id) {
            return;
        }
        let mut params = json!({ "agentId": agent_id, "itemId": item_id });
        if phase(&c) == Phase::Running {
            params["text"] = Value::from("I stopped waiting for this run in the Helm app; it may still be running in my terminal.");
        }
        let (cid, iid) = (agent_id.to_string(), item_id.to_string());
        self.call_public("command.decline", params, move |s, _, reply| {
            s.commands.finish(&cid, &iid, reply.err().map(|e| crate::state::dispatch_error_text(&e)));
            s.refresh_status();
            s.read_dispatch();
        });
    }
}

/// A short "ago" for an ISO time ("" when unknown, "just now" under a minute).
fn ago(iso: &str) -> String {
    match crate::activity::elapsed(Some(iso), crate::activity::now_ms()).as_str() {
        "" => String::new(),
        "now" => "just now".into(),
        a => format!("{a} ago"),
    }
}

/// The directory for display, `~` for the home directory.
fn shown_dir(dir: &str) -> String {
    let home = std::env::var_os("HOME").filter(|v| !v.is_empty()).map(std::path::PathBuf::from);
    crate::run::tilde(Path::new(dir), home.as_deref())
}

/// The status line under the command once Run was clicked or it was declined: (mark, words, tone).
pub fn outcome(c: &CommandProposal) -> Option<(&'static str, String, Tone)> {
    let run = c.run.as_ref();
    let at = |t: &str| if t.is_empty() { String::new() } else { format!(" · {}", ago(t)) };
    Some(match phase(c) {
        Phase::Proposed => return None,
        Phase::Running if run?.inline => ("▶", format!("Running in the dock{}", at(&run?.started_at)), Tone::Busy),
        Phase::Running => ("▶", format!("Running in your terminal{}", at(&run?.started_at)), Tone::Busy),
        Phase::Ended(0) => ("✓", format!("Ran · exit 0{}", at(run?.ended_at.as_deref().unwrap_or_default())), Tone::Good),
        Phase::Ended(code) => {
            let why = match code {
                130 => " (interrupted)",
                129 if run?.inline => " (Helm quit while it ran)",
                129 => " (terminal closed)",
                143 => " (stopped)",
                _ => "",
            };
            ("✗", format!("Ran · exit {code}{why}{}", at(run?.ended_at.as_deref().unwrap_or_default())), Tone::Bad)
        }
        Phase::Lost => ("?", "Ran, but its result was lost (no exit status)".into(), Tone::Bad),
        Phase::Declined => {
            let d = c.declined.as_ref()?;
            let ran = run.is_some_and(|r| r.exit_code.is_none());
            let lead = if ran { "Stopped waiting; result unknown" } else { "Declined; it did not run" };
            ("–", format!("{lead}{}", at(&d.at)), Tone::Quiet)
        }
    })
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Tone {
    Busy,
    Good,
    Bad,
    Quiet,
}

/// What a card shows of its inline run (the card's states, besides the proposal's phase).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RunView {
    /// No run in the app's terminal: Run not clicked yet, or it ran elsewhere.
    Idle,
    Running,
    /// Ended: collapsed to the card's header until the user expands it (`expanded`).
    Exited {
        code: i32,
        expanded: bool,
    },
}

pub fn run_view(t: Option<&crate::terminal_view::Terminal>) -> RunView {
    match t {
        None => RunView::Idle,
        Some(t) if t.running() => RunView::Running,
        Some(t) => RunView::Exited { code: t.exit.unwrap_or(-1), expanded: t.expanded },
    }
}

/// The run's state in the card's header, where the eye lands: running, or its exit in green or red.
pub fn run_state(k: &Kit, key: &str, v: RunView) -> Option<El> {
    match v {
        RunView::Idle => None,
        RunView::Running => Some(Badge::new("running").variant(BadgeVariant::Accent).build(k).key(format!("{key}-state"))),
        RunView::Exited { code, .. } => {
            Some(text(format!("exit {code}")).key(format!("{key}-state")).font(k.ty.small_medium.mono()).color(if code == 0 {
                k.c.success.icon
            } else {
                k.c.danger.icon
            }))
        }
    }
}

/// An inline run in a card (the command card and the needs-you strip's row): the hidden-typing
/// note while a prompt reads with echo off, and the terminal (once it ended, only when expanded).
pub fn run_block(k: &Kit, key: &str, run_key: &crate::terminal_view::RunKey, t: Option<&crate::terminal_view::Terminal>) -> Option<El> {
    let t = t.filter(|t| t.output_shown())?;
    let mut c = col().w_full().gap(8.0);
    if t.hidden {
        c = c.child(
            row()
                .key(format!("{key}-hidden"))
                .gap(6.0)
                .center_y()
                .child(Badge::new("\u{1f512} Typing is hidden").variant(BadgeVariant::Accent).build(k))
                .child(ui::line(text("What you type here is not shown and never goes to the proposer.").font(k.ty.small).color(k.c.text_faint))),
        );
    }
    Some(c.child(crate::terminal_view::view(t, run_key, key)))
}

/// Show output / Hide output on an ended run (collapsed to its header after exit): a chevron
/// for the card's header, or a labelled button (`words`) where the header has no room.
pub fn output_toggle(k: &Kit, key: &str, run_key: &crate::terminal_view::RunKey, v: RunView, words: bool) -> Option<El> {
    let RunView::Exited { expanded, .. } = v else { return None };
    let (label, help) =
        if expanded { ("Hide output", "Collapse the run to its header") } else { ("Show output", "Show every line the command left on its screen") };
    let glyph = if expanded { &glyphs::CHEVRON_UP } else { &glyphs::CHEVRON_DOWN };
    let rk = run_key.clone();
    let press = move |s: &mut App, tx: &mut Tx| {
        s.toggle_run_lines(&rk);
        tx.wake_after(crate::terminal_view::LEAVE_AFTER + std::time::Duration::from_millis(50));
    };
    Some(if words {
        Button::new(label)
            .icon(glyph)
            .variant(ButtonVariant::GhostMuted)
            .control_size(ControlSize::Small)
            .help(help)
            .on_press(press)
            .build(k)
            .key(format!("{key}-lines"))
    } else {
        crate::feed::icon_action(glyph, label, help).on_press(press).build(k).key(format!("{key}-lines"))
    })
}

/// The command card: `title` (the item's text), why, the command verbatim, where it runs, who
/// proposed it, its outcome, Copy in its header, and Run / Decline while it is open. `key` keys its elements.
#[allow(clippy::too_many_arguments)]
pub fn card(s: &App, k: &Kit, key: &str, agent_id: &str, agent_name: &str, item_id: &str, title: &str, c: &CommandProposal) -> El {
    card_with(s, k, key, agent_id, agent_name, item_id, title, c, None)
}

/// `card` with an extra header icon (the feed's fold control for a ran command).
#[allow(clippy::too_many_arguments)]
pub fn card_with(
    s: &App,
    k: &Kit,
    key: &str,
    agent_id: &str,
    agent_name: &str,
    item_id: &str,
    title: &str,
    c: &CommandProposal,
    fold: Option<El>,
) -> El {
    let ph = phase(c);
    let open = ph == Phase::Proposed;
    let from = proposer(s, agent_id, agent_name, c);
    let mut body = col()
        .key(key.to_string())
        .w_full()
        .gap(8.0)
        .px(12.0)
        .py(10.0)
        .radius(10.0)
        .fill(k.c.surface_raised_base)
        .border(1.0, if open { k.c.warning.icon.alpha(0.5) } else { k.c.border_weak })
        .hover_group();
    // Copy is safe at any phase, so it is a header icon (`feed::icon_action`); Run and Decline
    // stay text buttons below.
    let copied = c.command.clone();
    let copy = crate::feed::icon_action(&glyphs::COPY, "Copy", "Copy the command")
        .on_press(move |_: &mut App, tx: &mut Tx| tx.copy(copied.clone()))
        .build(k)
        .key(format!("{key}-copy"));
    let run_key = (agent_id.to_string(), item_id.to_string());
    let term = s.terminals.get(&run_key);
    let mut head = row()
        .w_full()
        .gap(8.0)
        .center_y()
        .flex_wrap()
        .child(text("$").font(k.ty.ui_medium.mono()).color(if open { k.c.warning.icon } else { k.c.text_faint }))
        .child(ui::line(text(title.to_string()).font(k.ty.ui_medium).color(if open { k.c.text_base } else { k.c.text_muted })).grow(1.0).shrink());
    let view = run_view(term);
    if let Some(state) = run_state(k, key, view) {
        head = head.child(state);
    }
    if let Some(toggle) = output_toggle(k, key, &run_key, view, false) {
        head = head.child(toggle);
    }
    let head = head
        .child(Badge::new(interpreter(&c.shell)).variant(BadgeVariant::Neutral).build(k))
        .child(crate::feed::header_actions(format!("{key}-icons")).children(fold).child(copy));
    body = body.child(head);
    if !c.why.trim().is_empty() {
        body = body.child(ui::para(text(c.why.trim().to_string()).font(k.ty.small).color(k.c.text_muted)).selectable(true));
    }
    let code = col()
        .key(format!("{key}-code"))
        .role("group")
        .label("The command")
        .w_full()
        .px(10.0)
        .py(8.0)
        .radius(6.0)
        .fill(k.c.surface_weak)
        .border(1.0, k.c.border_weak)
        .child(text(c.command.clone()).font(k.ty.small.mono()).color(k.c.text_strong).wrap_anywhere().selectable(true));
    body = body.child(code);
    let dir = c.run.as_ref().map(|r| r.cwd.as_str()).filter(|d| !d.is_empty()).unwrap_or(&c.cwd);
    let mut facts = vec![format!("in {}", shown_dir(dir)), format!("from {from}")];
    let asked = ago(&c.proposed_at);
    if !asked.is_empty() {
        facts.push(asked);
    }
    if c.share_output == Some(false) {
        facts.push(if ph == Phase::Proposed { "only the exit status goes back" } else { "output not shared" }.into());
    }
    body = body.child(ui::para(text(facts.join(" · ")).font(k.ty.small).color(k.c.text_faint)).selectable(true));
    if let Some(note) = c.cwd_note.as_deref().filter(|n| !n.is_empty()) {
        body = body.child(ui::para(text(note.to_string()).font(k.ty.small).color(k.c.warning.icon)));
    }
    if let Some((mark, words, tone)) = outcome(c) {
        let ink = match tone {
            Tone::Busy => k.c.text_accent,
            Tone::Good => k.c.success.icon,
            Tone::Bad => k.c.danger.icon,
            Tone::Quiet => k.c.text_faint,
        };
        body = body.child(
            row()
                .key(format!("{key}-outcome"))
                .w_full()
                .gap(6.0)
                .child(text(mark).font(k.ty.small_medium).color(ink))
                .child(ui::para(text(words).font(k.ty.small).color(ink)).grow(1.0).shrink()),
        );
        // An inline run's output lives in its terminal (collapsed after exit), not here.
        if let Some(tail) = c.run.as_ref().filter(|_| term.is_none()).and_then(|r| r.output_tail.as_deref()).filter(|t| !t.trim().is_empty()) {
            body = body.child(
                col()
                    .key(format!("{key}-tail"))
                    .w_full()
                    .px(10.0)
                    .py(6.0)
                    .radius(6.0)
                    .fill(k.c.surface_weak)
                    .child(text(tail.to_string()).font(k.ty.small.mono()).color(k.c.text_muted).wrap_anywhere().selectable(true)),
            );
        }
    }
    // A running command's terminal is in the dock (`dock.rs`); an ended one's output shows here.
    if view != RunView::Running
        && let Some(run) = run_block(k, key, &run_key, term)
    {
        body = body.child(run);
    }
    if let Some(e) = s.commands.error(agent_id, item_id) {
        body = body.child(ui::para(text(e.to_string()).key(format!("{key}-error")).font(k.ty.small).color(k.c.danger.icon)));
    }
    if let Some(note) = run_note(s.connected(), s.offline().is_some(), ph) {
        body = body.child(ui::para(text(note).key(format!("{key}-offline")).font(k.ty.small).color(k.c.warning.icon)));
    }
    if matches!(ph, Phase::Proposed | Phase::Running) {
        body = body.child(actions(s, k, key, agent_id, item_id, c, ph));
    }
    body
}

/// Why Run is off, or what to expect from it, while helmd or the network is away. helmd is local,
/// so without the network Run still works (the command runs on this Mac); only the proposer's
/// note waits for the network, and a command that needs it will likely fail.
pub fn run_note(connected: bool, network_offline: bool, ph: Phase) -> Option<&'static str> {
    match ph {
        Phase::Proposed if !connected => Some("Not connected to helmd: Run and Decline wait until the app reconnects (Copy works)."),
        Phase::Proposed if network_offline => {
            Some("Offline: Run still works here, but a command that needs the network (a login, a download) will likely fail.")
        }
        Phase::Running if network_offline => Some("Offline: the result is recorded; the proposer hears it when the network is back."),
        _ => None,
    }
}

fn actions(s: &App, k: &Kit, key: &str, agent_id: &str, item_id: &str, c: &CommandProposal, ph: Phase) -> El {
    let busy = s.commands.pending(agent_id, item_id);
    let offline = !s.connected();
    let mut bar = row().w_full().gap(6.0).center_y().flex_wrap();
    let mut bar_share: Option<El> = None;
    if ph == Phase::Proposed && c.share_output != Some(false) {
        // Sharing is the proposal's ask; the user can keep this run's output to themselves.
        let (cid, iid) = (agent_id.to_string(), item_id.to_string());
        bar_share = Some(
            Checkbox::new(s.commands.shares(agent_id, item_id, c))
                .label("Share the output's last lines")
                .description("Unticked, only the exit status goes back.")
                .disabled(busy)
                .on_toggle(move |s: &mut App| s.commands.toggle_share(&cid, &iid))
                .build(k)
                .key(format!("{key}-share")),
        );
    }
    if ph == Phase::Proposed {
        let (cid, iid) = (agent_id.to_string(), item_id.to_string());
        bar = bar.child(
            Button::new(if busy { "Starting…" } else { "Run" })
                .icon(&glyphs::TRIANGLE_RIGHT)
                .variant(ButtonVariant::Submit)
                .control_size(ControlSize::Small)
                .disabled(busy || offline)
                .help("Run it now here; its terminal opens in the running dock, where you can answer its prompts")
                .on_press(move |s: &mut App| s.run_proposed(&cid, &iid, true))
                .build(k)
                .key(format!("{key}-run")),
        );
        let (cid, iid) = (agent_id.to_string(), item_id.to_string());
        let app = crate::run::terminal_name();
        bar = bar.child(
            Button::new("Open in terminal")
                .variant(ButtonVariant::Ghost)
                .control_size(ControlSize::Small)
                .disabled(busy || offline)
                .help(format!("Run it in {app} instead; the result still goes back"))
                .on_press(move |s: &mut App| s.run_proposed(&cid, &iid, false))
                .build(k)
                .key(format!("{key}-external")),
        );
    }
    let run_key = (agent_id.to_string(), item_id.to_string());
    if ph == Phase::Running
        && let Some(t) = s.terminals.get(&run_key).filter(|t| t.running())
    {
        // A run in the app: its terminal is in the dock; Stop signals it (the proposer gets its
        // real exit status).
        let rk = run_key.clone();
        bar = bar.child(
            Button::new("Show in dock")
                .icon(&glyphs::CHEVRON_DOWN)
                .variant(ButtonVariant::Ghost)
                .control_size(ControlSize::Small)
                .help("Its terminal is in the running dock above the composer")
                .on_press(move |s: &mut App, tx: &mut Tx| s.show_in_dock(&rk, tx))
                .build(k)
                .key(format!("{key}-dock")),
        );
        let (cid, iid) = run_key;
        bar = bar.child(el().grow(1.0));
        bar = bar.child(
            Button::new(if t.stopping() { "Stopping…" } else { "Stop" })
                .variant(ButtonVariant::GhostMuted)
                .control_size(ControlSize::Small)
                .disabled(t.stopping())
                .help("Interrupt the command (Ctrl-C), then end it if it does not stop")
                .on_press(move |s: &mut App| s.stop_inline(&cid, &iid))
                .build(k)
                .key(format!("{key}-stop")),
        );
        return bar;
    }
    bar = bar.child(el().grow(1.0));
    let (cid, iid) = (agent_id.to_string(), item_id.to_string());
    let (label, help) = if ph == Phase::Running {
        ("Stop waiting", "Stop waiting for this run; the proposer hears its result is unknown")
    } else {
        ("Decline", "Do not run it; the proposer is told")
    };
    bar = bar.child(
        Button::new(label)
            .variant(ButtonVariant::GhostMuted)
            .control_size(ControlSize::Small)
            .disabled(busy || offline)
            .help(help)
            .on_press(move |s: &mut App| s.decline_proposed(&cid, &iid))
            .build(k)
            .key(format!("{key}-decline")),
    );
    match bar_share {
        Some(share) => col().w_full().gap(8.0).child(share).child(bar),
        None => bar,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn proposal(extra: Value) -> CommandProposal {
        let mut v = json!({ "command": "mise run cloudflare:profile", "why": "Rotate the leaked tokens", "shell": "zsh", "cwd": "/tmp",
                            "shareOutput": true, "proposedBy": "ops-agent", "proposedAt": "2026-11-24T17:30:00Z" });
        if let (Some(o), Some(e)) = (v.as_object_mut(), extra.as_object()) {
            o.extend(e.clone());
        }
        serde_json::from_value(v).unwrap()
    }

    #[test]
    fn phases_follow_the_run_and_the_decline() {
        assert_eq!(phase(&proposal(json!({}))), Phase::Proposed);
        let running = json!({ "run": { "startedAt": "2026-11-24T17:31:00Z", "cwd": "/tmp", "resultDir": "/r" } });
        assert_eq!(phase(&proposal(running)), Phase::Running);
        let ended = json!({ "run": { "startedAt": "x", "cwd": "/tmp", "resultDir": "/r", "exitCode": 3, "endedAt": "y" } });
        assert_eq!(phase(&proposal(ended)), Phase::Ended(3));
        let lost = json!({ "run": { "startedAt": "x", "cwd": "/tmp", "resultDir": "/r", "lost": true } });
        assert_eq!(phase(&proposal(lost)), Phase::Lost);
        assert_eq!(phase(&proposal(json!({ "declined": { "at": "z" } }))), Phase::Declined);
    }

    #[test]
    fn outcomes_say_what_happened() {
        assert_eq!(outcome(&proposal(json!({}))), None);
        let ended = |code: i64| proposal(json!({ "run": { "startedAt": "x", "cwd": "/tmp", "resultDir": "/r", "exitCode": code } }));
        assert_eq!(outcome(&ended(0)).map(|o| (o.0, o.2)), Some(("✓", Tone::Good)));
        assert!(outcome(&ended(130)).unwrap().1.contains("exit 130 (interrupted)"));
        assert!(outcome(&ended(2)).unwrap().1.starts_with("Ran · exit 2"));
        let declined = proposal(json!({ "declined": { "at": "" } }));
        assert_eq!(outcome(&declined).unwrap().1, "Declined; it did not run");
        let dismissed = proposal(json!({ "declined": { "at": "" }, "run": { "startedAt": "", "cwd": "/tmp", "resultDir": "/r" } }));
        assert_eq!(outcome(&dismissed).unwrap().1, "Stopped waiting; result unknown");
    }

    /// An app with Ops's open proposal `n1` (`extra` merged into it), connected or not.
    fn app_with(extra: Value, connected: bool) -> App {
        let mut s = App::default();
        if connected {
            s.link = crate::client::Link::Connected { daemon: Default::default() };
        }
        let mut c = json!({ "command": "mise run cloudflare:profile", "why": "Rotate the leaked tokens", "shell": "zsh", "cwd": "/tmp",
                            "shareOutput": true, "proposedBy": "ops-agent", "proposedAt": "2026-11-24T17:30:00Z" });
        if let (Some(o), Some(e)) = (c.as_object_mut(), extra.as_object()) {
            o.extend(e.clone());
        }
        s.status = Some(
            serde_json::from_value(json!({ "agents": [{ "agentId": "ops", "name": "Ops",
                "digest": { "needsYou": [{ "id": "n1", "text": "Run `mise run cloudflare:profile`", "command": c }] } }] }))
            .unwrap(),
        );
        s
    }

    #[test]
    fn the_card_follows_its_inline_run_idle_running_exited_and_expanded() {
        use crate::terminal_view::{ROWS, Terminal};
        let mut s = app_with(json!({}), true);
        let key = ("ops".to_string(), "n1".to_string());
        assert_eq!(run_view(s.terminals.get(&key)), RunView::Idle, "before Run: no terminal");
        s.terminals.insert(key.clone(), Terminal::replay(40, ROWS, b"1\r\n2\r\n3\r\n4\r\n5\r\n6\r\n7"));
        assert_eq!(run_view(s.terminals.get(&key)), RunView::Running);
        assert_eq!(s.terminals.get(&key).unwrap().shown_rows().len(), usize::from(ROWS), "running: the whole terminal");
        s.terminals.get_mut(&key).unwrap().ended(1);
        assert_eq!(run_view(s.terminals.get(&key)), RunView::Exited { code: 1, expanded: false }, "exit collapses the card");
        assert!(!s.terminals.get(&key).unwrap().output_shown(), "collapsed: header only");
        s.toggle_run_lines(&key);
        assert_eq!(run_view(s.terminals.get(&key)), RunView::Exited { code: 1, expanded: true });
        assert_eq!(s.terminals.get(&key).unwrap().shown_rows().len(), 7, "expanded: every line");
        s.toggle_run_lines(&key);
        assert!(!s.terminals.get(&key).unwrap().output_shown(), "collapsed again");
    }

    #[test]
    fn a_running_card_points_to_the_dock_instead_of_a_second_terminal() {
        use crate::terminal_view::{ROWS, Terminal, focus_key};
        use rune::{Env, Runtime};
        let mut s = app_with(json!({ "run": { "startedAt": "x", "cwd": "/tmp", "resultDir": "/r", "inline": true } }), true);
        let key = ("ops".to_string(), "n1".to_string());
        let mut t = Terminal::replay(40, ROWS, b"working");
        t.item = s.need_item("ops", "n1").cloned();
        s.terminals.insert(key.clone(), t);
        s.view = crate::state::View::Agent("ops".into());
        let mut rt = Runtime::new(s, crate::view::view, (1400.0, 900.0), Env::new(true, 1.0));
        for i in 0..4 {
            rt.frame(if i == 0 { 1.0 / 60.0 } else { 0.25 });
        }
        let dock = crate::dock::row_key(&key);
        assert!(rt.find(&dock).is_some(), "the agent's pane has its dock");
        assert!(rt.find("agent-need-n1").is_none(), "not under Needs you");
        assert!(rt.find(&focus_key(&dock)).is_none(), "hidden until shown");
        let k2 = key.clone();
        rt.update(move |s, tx| s.show_in_dock(&k2, tx));
        assert!(rt.state.terminals.get(&key).unwrap().docked);
        for _ in 0..3 {
            rt.frame(0.25);
        }
        assert!(rt.find(&focus_key(&dock)).is_some(), "Show in dock opens its terminal there");
    }

    #[test]
    fn the_user_can_only_turn_sharing_off() {
        let mut s = app_with(json!({}), true);
        let c = s.need_item("ops", "n1").unwrap().command.clone().unwrap();
        assert!(s.commands.shares("ops", "n1", &c));
        s.commands.toggle_share("ops", "n1");
        assert!(!s.commands.shares("ops", "n1", &c));
        s.commands.toggle_share("ops", "n1");
        assert!(s.commands.shares("ops", "n1", &c));
        let quiet = proposal(json!({ "shareOutput": false }));
        s.commands.toggle_share("ops", "n1");
        s.commands.toggle_share("ops", "n1");
        assert!(!s.commands.shares("ops", "n1", &quiet), "a proposal that keeps its output stays so");
    }

    #[test]
    fn run_needs_helmd_and_fires_once() {
        // Offline: nothing is sent, the card says why.
        let mut s = app_with(json!({}), false);
        s.run_proposed("ops", "n1", true);
        assert!(!s.commands.pending("ops", "n1"));
        assert_eq!(s.commands.error("ops", "n1"), Some("not connected to helmd"));
        // Connected: the click is in flight until helmd answers; a second click does nothing.
        let mut s = app_with(json!({}), true);
        s.run_proposed("ops", "n1", true);
        assert!(s.commands.pending("ops", "n1"));
        assert!(!s.commands.start("ops", "n1"), "already in flight");
        // A command that already ran or was declined is not run again.
        for extra in [json!({ "run": { "startedAt": "x", "cwd": "/tmp", "resultDir": "/r" } }), json!({ "declined": { "at": "x" } })] {
            let mut s = app_with(extra, true);
            s.run_proposed("ops", "n1", true);
            assert!(!s.commands.pending("ops", "n1"));
        }
        // An item that is not a proposed command is not run.
        let mut s = app_with(json!({}), true);
        s.run_proposed("ops", "nope", true);
        assert!(!s.commands.pending("ops", "nope"));
    }

    #[test]
    fn run_notes_follow_helmd_and_the_network() {
        assert_eq!(run_note(true, false, Phase::Proposed), None);
        assert!(run_note(false, false, Phase::Proposed).unwrap().starts_with("Not connected to helmd"));
        assert!(run_note(false, true, Phase::Proposed).unwrap().starts_with("Not connected"), "helmd first");
        assert!(run_note(true, true, Phase::Proposed).unwrap().contains("Run still works"));
        assert!(run_note(true, true, Phase::Running).unwrap().contains("when the network is back"));
        assert_eq!(run_note(true, true, Phase::Ended(0)), None);
    }

    #[test]
    fn the_interpreter_defaults_to_zsh() {
        assert_eq!((interpreter("bash"), interpreter("sh"), interpreter("zsh"), interpreter("fish")), ("bash", "sh", "zsh", "zsh"));
    }

    #[test]
    fn current_prefers_the_open_item_then_the_record_then_the_snapshot() {
        let snapshot = proposal(json!({}));
        let ran = proposal(json!({ "run": { "startedAt": "x", "cwd": "/tmp", "resultDir": "/r", "exitCode": 0 } }));
        let mut history = crate::needs::History::new();
        assert_eq!(phase(&current(&[], Some(&history), "ops", "c1", Some(&snapshot)).unwrap()), Phase::Proposed);
        crate::needs::remember(
            &mut history,
            [serde_json::from_value(json!({ "agentId": "ops", "itemId": "c1", "text": "Run", "outcome": "resolved", "via": "needsYou",
                "command": serde_json::to_value(json!({ "command": "x", "why": "", "shell": "zsh", "cwd": "/", "proposedBy": "", "proposedAt": "",
                    "run": { "startedAt": "x", "cwd": "/", "resultDir": "/r", "exitCode": 0 } })).unwrap() }))
            .unwrap()],
        );
        assert_eq!(phase(&current(&[], Some(&history), "ops", "c1", Some(&snapshot)).unwrap()), Phase::Ended(0));
        let agents: Vec<AgentDigest> = serde_json::from_value(json!([{ "agentId": "ops", "name": "Ops",
            "digest": { "needsYou": [{ "id": "c1", "text": "Run", "command": { "command": "x", "why": "", "shell": "zsh", "cwd": "/",
                "proposedBy": "", "proposedAt": "", "run": { "startedAt": "x", "cwd": "/", "resultDir": "/r" } } }] } }]))
        .unwrap();
        assert_eq!(phase(&current(&agents, Some(&history), "ops", "c1", Some(&ran)).unwrap()), Phase::Running);
        assert!(current(&[], None, "ops", "c2", None).is_none());
    }
}
