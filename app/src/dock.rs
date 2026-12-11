//! The command dock: proposed commands that run now, pinned above the composer with the running
//! threads (`view/dispatch/running.rs`; an agent's pane shows its own commands' dock).
//!
//! Once the user clicks Run, a command is no longer a needs-you (`needs::listed`): it leaves the
//! Needs-you strip and every needs-you count, and gets a row here instead, `$ <title> · <agent> ·
//! running 4m`, with the last line it printed, **Show / Hide** (its live terminal under the row,
//! at most [`MAX_TERMINAL_H`] tall, scrolling inside; remembered per run on its
//! `Terminal::docked`) and **Stop**. A run in the user's terminal app has no terminal here, only
//! **Stop waiting**. The row stays while the process runs; once it ends it shows the exit for a
//! beat ([`crate::terminal_view::LEAVE_AFTER`]) and leaves, and the feed's ran card keeps the
//! outcome.
//!
//! What runs comes from helmd (the item's `command.run` without an exit), so a run still going
//! under its PTY host after a relaunch (`host.rs`, re-attached by `App::reattach_runs`) is listed
//! again; helmd marks a run whose process died `lost` or gives it an exit, so a stale "running"
//! does not stay. Inline runs the app holds whose item helmd already resolved stay for their beat.

use std::time::Instant;

use rune::{El, ScrollSpec, Tx, col, el, row, text};
use rune_kit::{Badge, BadgeVariant, Button, ButtonVariant, ControlSize, Kit, glyphs};

use crate::command::{self, Phase, RunView};
use crate::protocol::DigestItem;
use crate::state::{App, View};
use crate::terminal_view::{RunKey, focus_key};
use crate::ui;

/// The tallest a shown terminal gets in the dock; a taller screen scrolls inside.
pub const MAX_TERMINAL_H: f32 = 260.0;

/// One command in the dock.
#[derive(Clone, Debug)]
pub struct DockRun {
    pub agent_id: String,
    pub agent_name: String,
    /// The item as helmd has it (or the run's own copy, once helmd resolved it).
    pub item: DigestItem,
}

impl DockRun {
    pub fn key(&self) -> RunKey {
        (self.agent_id.clone(), self.item.id.clone())
    }

    fn started_at(&self) -> &str {
        self.item.command.as_ref().and_then(|c| c.run.as_ref()).map_or("", |r| r.started_at.as_str())
    }
}

/// The element key of a run's dock row; its terminal is [`focus_key`] of it.
pub fn row_key(key: &RunKey) -> String {
    format!("dock-{}-{}", key.0, key.1)
}

/// Every command that runs now (oldest first), and inline runs that ended less than a beat ago.
pub fn runs(s: &App) -> Vec<DockRun> {
    let now = Instant::now();
    let name = |agent: &str| s.agent_digests().iter().find(|d| d.agent_id == agent).map_or_else(|| agent.to_string(), |d| d.name.clone());
    let mut out: Vec<DockRun> = Vec::new();
    for d in s.agent_digests().iter().filter(|d| d.state != "archived") {
        for item in &d.digest.needs_you {
            if item.command.as_ref().map(command::phase) != Some(Phase::Running) {
                continue;
            }
            let key = (d.agent_id.clone(), item.id.clone());
            // helmd has not heard of the exit yet, but the row had its beat.
            if s.terminals.get(&key).is_some_and(|t| t.left_dock(now)) {
                continue;
            }
            out.push(DockRun {
                agent_id: d.agent_id.clone(),
                agent_name: d.name.clone(),
                item: s.command_item(&key.0, &key.1).unwrap_or_else(|| item.clone()),
            });
        }
    }
    for ((agent, item), t) in s.terminals.iter() {
        if t.item.is_none() || t.left_dock(now) || out.iter().any(|r| &r.agent_id == agent && &r.item.id == item) {
            continue;
        }
        // Still proposed in helmd's list: not started here (a stale copy); the strip has it.
        if s.need_item(agent, item).is_some_and(crate::needs::listed) {
            continue;
        }
        if let Some(it) = s.command_item(agent, item) {
            out.push(DockRun { agent_id: agent.clone(), agent_name: name(agent), item: it });
        }
    }
    out.sort_by(|a, b| a.started_at().cmp(b.started_at()).then_with(|| a.key().cmp(&b.key())));
    out
}

/// "1 command", "2 commands": the dock's part of the strip's title.
pub fn count_label(n: usize) -> String {
    format!("{n} command{}", if n == 1 { "" } else { "s" })
}

impl App {
    /// Show / Hide on a dock row: the run's terminal under it. Shown, it takes the keyboard.
    pub fn toggle_dock(&mut self, key: &RunKey, tx: &mut Tx) {
        let Some(t) = self.terminals.get_mut(key) else { return };
        t.docked = !t.docked;
        if t.docked && t.running() {
            tx.focus_when_shown(focus_key(&row_key(key)), false);
        }
    }

    /// Shows a run's terminal in the dock and gives it the keyboard (Run, and a running card's
    /// "Show in dock"). The dock is in Orchestrator and in the agent's pane: from anywhere else
    /// this goes to Orchestrator. A panel about the item closes (the terminal is in the dock).
    pub fn show_in_dock(&mut self, key: &RunKey, tx: &mut Tx) {
        if let Some(t) = self.terminals.get_mut(key) {
            t.docked = true;
        }
        if self.need.as_ref().is_some_and(|p| p.agent_id == key.0 && p.item_id == key.1) {
            self.close_need();
        }
        if !matches!(&self.view, View::Dispatch) && self.view != View::Agent(key.0.clone()) {
            self.select(View::Dispatch);
        }
        tx.focus_when_shown(focus_key(&row_key(key)), false);
    }
}

/// The dock's rows, one per run (`runs`), in a column.
pub fn rows(s: &App, k: &Kit, runs: &[DockRun]) -> El {
    let mut c = col().key("dock").role("group").label("Running commands").w_full().gap(2.0);
    for r in runs {
        c = c.child(run_row(s, k, r));
    }
    c
}

/// "running 4m", "running in Rex 4m", "just started".
fn state_words(started: &str, inline: bool, now_ms: i64) -> String {
    let age = crate::activity::elapsed(Some(started), now_ms);
    let lead = if inline { "running".to_string() } else { format!("running in {}", crate::run::terminal_name()) };
    match age.as_str() {
        "" => lead,
        "now" if inline => "just started".into(),
        "now" => lead,
        a => format!("{lead} {a}"),
    }
}

fn run_row(s: &App, k: &Kit, r: &DockRun) -> El {
    let rk = r.key();
    let key = row_key(&rk);
    let term = s.terminals.get(&rk);
    let run = r.item.command.as_ref().and_then(|c| c.run.as_ref());
    let inline = run.is_some_and(|x| x.inline) || term.is_some();
    let view = command::run_view(term);
    let running = !matches!(view, RunView::Exited { .. });
    let shown = term.is_some_and(|t| t.docked && t.running());
    let mut head = row()
        .key(format!("{key}-head"))
        .w_full()
        .gap(8.0)
        .px(6.0)
        .py(3.0)
        .radius(6.0)
        .center_y()
        .child(text("$").font(k.ty.small_medium.mono()).color(if running { k.c.text_accent } else { k.c.text_faint }))
        .child(text(r.item.text.clone()).font(k.ty.small_medium).color(k.c.text_base).truncate().max_w(300.0).shrink())
        .child(text(format!("· {}", r.agent_name)).font(k.ty.small).color(k.c.text_faint).truncate().max_w(140.0).shrink());
    // The last line it printed, while its terminal is hidden: enough to see it is alive.
    let preview = term.filter(|_| !shown).map(|t| t.last_line()).filter(|l| !l.is_empty());
    head = head.child(match preview {
        Some(l) => text(l).key(format!("{key}-preview")).font(k.ty.small.mono()).color(k.c.text_faint).truncate().grow(1.0).shrink(),
        None => el().grow(1.0),
    });
    if term.is_some_and(|t| t.hidden && !shown) {
        head = head.child(Badge::new("\u{1f512} waiting for input").variant(BadgeVariant::Accent).build(k).key(format!("{key}-input")));
    }
    match view {
        RunView::Exited { .. } => {
            head = head.children(command::run_state(k, &key, view));
        }
        _ => {
            let words = state_words(run.map_or("", |x| x.started_at.as_str()), inline, crate::activity::now_ms());
            head = head.child(text(words).key(format!("{key}-state")).font(k.ty.small.mono()).color(k.c.text_faint).truncate().max_w(260.0).shrink());
        }
    }
    if let Some(t) = term.filter(|t| t.running()) {
        let (label, glyph, help) = if t.docked {
            ("Hide", &glyphs::CHEVRON_UP, "Fold the terminal away; the command keeps running")
        } else {
            ("Show", &glyphs::CHEVRON_DOWN, "Show the command's terminal here, to read it or answer its prompts")
        };
        let k2 = rk.clone();
        head = head.child(
            Button::new(label)
                .icon(glyph)
                .variant(ButtonVariant::GhostMuted)
                .control_size(ControlSize::Small)
                .help(help)
                .on_press(move |s: &mut App, tx: &mut Tx| s.toggle_dock(&k2, tx))
                .build(k)
                .key(format!("{key}-toggle")),
        );
        let (cid, iid) = rk.clone();
        head = head.child(
            Button::new(if t.stopping() { "Stopping…" } else { "Stop" })
                .variant(ButtonVariant::GhostMuted)
                .control_size(ControlSize::Small)
                .disabled(t.stopping())
                .help("Interrupt the command (Ctrl-C), then end it if it does not stop")
                .on_press(move |s: &mut App| s.stop_inline(&cid, &iid))
                .build(k)
                .key(format!("{key}-stop")),
        );
    } else if term.is_none() && s.need_item(&rk.0, &rk.1).is_some() {
        // In the user's terminal app (or a run the app could not re-attach to): nothing to show
        // or stop from here, only to stop waiting for it.
        let (cid, iid) = rk.clone();
        head = head.child(
            Button::new("Stop waiting")
                .variant(ButtonVariant::GhostMuted)
                .control_size(ControlSize::Small)
                .disabled(s.commands.pending(&cid, &iid) || !s.connected())
                .help("Stop waiting for this run; the proposer hears its result is unknown")
                .on_press(move |s: &mut App| s.decline_proposed(&cid, &iid))
                .build(k)
                .key(format!("{key}-decline")),
        );
    }
    let mut c = col().key(key.clone()).w_full().gap(4.0).child(head);
    if shown && let Some(block) = command::run_block(k, &key, &rk, term) {
        c = c.child(col().key(format!("{key}-scroll")).w_full().max_h(MAX_TERMINAL_H).scroll(ScrollSpec::default()).child(block).px(6.0));
    }
    c
}

/// An agent's own dock for its pane (no threads there): its running commands, boxed like the
/// Orchestrator strip. None when none runs.
pub fn agent_dock(s: &App, k: &Kit, agent_id: &str) -> Option<El> {
    let mine: Vec<DockRun> = runs(s).into_iter().filter(|r| r.agent_id == agent_id).collect();
    if mine.is_empty() {
        return None;
    }
    let head = ui::line(text(count_label(mine.len())).font(k.ty.small_medium).color(k.c.text_muted));
    let boxed = col()
        .w_full()
        .gap(2.0)
        .px(12.0)
        .py(8.0)
        .child(head)
        .child(rows(s, k, &mine))
        .max_w(820.0)
        .radius(k.radius.lg)
        .fill(k.c.surface_weak)
        .border(1.0, k.c.border_weak);
    Some(col().w_full().items_center().px(20.0).pt(6.0).child(boxed))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::terminal_view::{ROWS, Terminal};
    use rune::{Env, Runtime};
    use serde_json::{Value, json};

    /// An app with Ops's proposal `n1` (`run` merged into its command), connected.
    fn app(run: Option<Value>) -> App {
        let mut s = App::default();
        s.link = crate::client::Link::Connected { daemon: Default::default() };
        let mut c = json!({ "command": "pnpm dev", "why": "Start the app", "shell": "zsh", "cwd": "/tmp",
                            "shareOutput": true, "proposedBy": "ops-agent", "proposedAt": "2026-11-24T17:30:00Z" });
        if let Some(r) = run {
            c["run"] = r;
        }
        s.status = Some(
            serde_json::from_value(json!({ "agents": [{ "agentId": "ops", "name": "Ops",
                "digest": { "needsYou": [{ "id": "n1", "text": "Run `pnpm dev`", "command": c }] } }] }))
            .unwrap(),
        );
        s
    }

    fn running() -> Value {
        json!({ "startedAt": "2026-11-24T17:31:00Z", "cwd": "/tmp", "resultDir": "/r", "inline": true })
    }

    fn key() -> RunKey {
        ("ops".into(), "n1".into())
    }

    /// Ops's run in a replayed terminal, shown in the dock or not.
    fn with_terminal(s: &mut App, docked: bool) {
        let mut t = Terminal::replay(60, ROWS, b"$ pnpm dev\r\n  ready on http://localhost:5173\r\n");
        t.item = s.need_item("ops", "n1").cloned();
        t.docked = docked;
        s.terminals.insert(key(), t);
    }

    fn click(rt: &mut Runtime<App>, key: &str) {
        let (x, y) = rt.find(key).unwrap_or_else(|| panic!("no {key}"));
        rt.pointer_move(x, y);
        rt.frame(1.0 / 60.0);
        rt.pointer_down(x, y);
        rt.pointer_up(x, y);
    }

    fn settle(rt: &mut Runtime<App>) {
        for i in 0..4 {
            rt.frame(if i == 0 { 1.0 / 60.0 } else { 0.25 });
        }
    }

    #[test]
    fn run_moves_the_item_from_needs_you_to_the_dock() {
        let s = app(None);
        assert_eq!(crate::needs::open_count(s.agent_digests()), 1, "proposed: it needs the user");
        assert!(runs(&s).is_empty());
        let mut s = app(Some(running()));
        assert_eq!(crate::needs::open_count(s.agent_digests()), 0, "running: no longer a needs-you");
        assert!(crate::needs::entries(s.agent_digests()).is_empty(), "nor in the strip");
        assert!(!crate::needs::waits(s.need_item("ops", "n1").unwrap()), "the sidebar badges count with `waits`");
        with_terminal(&mut s, true);
        let docked = runs(&s);
        assert_eq!(docked.len(), 1);
        assert_eq!((docked[0].agent_name.as_str(), docked[0].item.id.as_str()), ("Ops", "n1"));
        // A run in the user's terminal app is in the dock too (it has no terminal here).
        let mut ext = app(Some(json!({ "startedAt": "2026-11-24T17:31:00Z", "cwd": "/tmp", "resultDir": "/r" })));
        assert_eq!(runs(&ext).len(), 1);
        ext.status.as_mut().unwrap().agents[0].state = "archived".into();
        assert!(runs(&ext).is_empty(), "archived agents are left out");
    }

    #[test]
    fn exit_leaves_the_dock_after_a_beat_and_the_ran_card_has_the_status() {
        let mut s = app(Some(running()));
        with_terminal(&mut s, true);
        s.terminals.get_mut(&key()).unwrap().ended(1);
        // helmd resolved the item: the run's own copy keeps the row for its beat, with the exit.
        s.status.as_mut().unwrap().agents[0].digest.needs_you.clear();
        let kept = runs(&s);
        assert_eq!(kept.len(), 1, "the exit shows for a beat");
        assert_eq!(kept[0].item.command.as_ref().and_then(|c| c.run.as_ref()).and_then(|r| r.exit_code), Some(1));
        assert_eq!(crate::needs::open_count(s.agent_digests()), 0, "a failed run does not come back to Needs-you");
        s.terminals.get_mut(&key()).unwrap().settled = Some(Instant::now() - crate::terminal_view::LEAVE_AFTER);
        assert!(runs(&s).is_empty(), "then it leaves the dock");
        // The ran card shows the outcome from the run's copy.
        let item = s.command_item("ops", "n1").unwrap();
        let (mark, words, _) = command::outcome(item.command.as_ref().unwrap()).unwrap();
        assert_eq!(mark, "✗");
        assert!(words.starts_with("Ran · exit 1"), "{words}");
        // Not resolved yet but its beat is over: not listed either.
        let mut s = app(Some(running()));
        with_terminal(&mut s, false);
        let t = s.terminals.get_mut(&key()).unwrap();
        t.ended(0);
        t.settled = Some(Instant::now() - crate::terminal_view::LEAVE_AFTER);
        assert!(runs(&s).is_empty());
    }

    #[test]
    fn show_and_hide_fold_the_terminal_and_are_kept_per_run() {
        let mut s = app(Some(running()));
        with_terminal(&mut s, false);
        let mut rt = Runtime::new(s, crate::view::view, (1400.0, 900.0), Env::new(true, 1.0));
        settle(&mut rt);
        let row = row_key(&key());
        assert!(rt.find(&row).is_some(), "the dock lists it");
        assert!(rt.find("activity").is_some(), "the strip shows with no thread running");
        assert!(rt.find(&focus_key(&row)).is_none(), "hidden: no terminal");
        assert!(rt.find(&format!("{row}-preview")).is_some(), "hidden: its last line");
        assert!(rt.find("needs").is_none(), "not in the Needs-you strip");
        click(&mut rt, &format!("{row}-toggle"));
        settle(&mut rt);
        assert!(rt.state.terminals.get(&key()).unwrap().docked, "remembered on the run");
        assert!(rt.find(&focus_key(&row)).is_some(), "shown: the terminal under the row");
        assert!(rt.find(&format!("{row}-preview")).is_none());
        click(&mut rt, &format!("{row}-toggle"));
        settle(&mut rt);
        assert!(rt.find(&focus_key(&row)).is_none(), "hidden again");
        assert!(!rt.state.terminals.get(&key()).unwrap().docked);
    }

    #[test]
    fn the_strip_counts_threads_and_commands() {
        assert_eq!(count_label(1), "1 command");
        assert_eq!(count_label(2), "2 commands");
        assert_eq!(state_words("", true, 0), "running");
        let start = crate::activity::parse_iso_ms("2026-01-01T10:00:00.000Z").unwrap();
        assert_eq!(state_words("2026-01-01T10:00:00.000Z", true, start + 240_000), "running 4m");
        assert_eq!(state_words("2026-01-01T10:00:00.000Z", true, start + 1000), "just started");
    }
}
