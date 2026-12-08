//! An agent's tasks as a kanban board (docs/design/kanban.md, v1), over the whole window.
//!
//! The board is a second view of the Tasks section's data (`tasks.rs`): the same `task.list`
//! answer, refetched on the same events, so it updates live with no data of its own. It opens
//! from the section's `List | Board` toggle and fills the window through `fullscreen.rs` (its
//! root, title bar and Esc); Esc or `List` goes back to the agent pane.
//!
//! Six columns: Blocked, Ready, Running, Needs you, Reported, Done ([`Column`]). Cancelled tasks
//! fold under Done. A column with more than [`COMPACT_OVER`] cards draws them one line each;
//! Done shows the last [`DONE_SHOWN`] until "Show N more", the others [`COLUMN_CAP`].
//!
//! A click selects a card and opens the task sheet; `O` (or a double click) opens its thread.
//! The selected card carries its quick actions in a row at its foot, and outlines what it
//! waits on and what waits on it (amber). Three drags do something, each an existing method
//! ([`drop_rule`]): Ready → Running starts the task (`thread.start`), Reported → Done accepts it
//! after a confirmation (`task.update done`), and the cancel strip cancels it (`task.update
//! cancelled`, confirmed when it runs). Every other drop is refused with the reason. While a
//! card is dragged the board draws the list as it was when the drag began, so cards do not
//! move under the pointer; the next frame after the drop shows the live list again.
//!
//! Keys (`board_key`): J/K or ↓/↑ card, H/L or ←/→ column, 1–6 column, Enter sheet, O thread,
//! S start, A accept, X cancel, R review. Esc closes (`fullscreen.rs`).

use std::collections::{BTreeMap, HashMap, HashSet};

use rune::{Color, Cursor, Cx, Drag, El, Key, KeyEvent, Phase, ScrollSpec, TextEdit, Tx, col, el, row, text};
use rune_kit::{Button, ButtonVariant, ControlSize, Dialog, Kit, TextArea};
use serde_json::json;

use crate::protocol::{DigestItem, TaskInfo};
use crate::state::App;
use crate::tasks::{number, phase_color, phase_label, started};
use crate::ui;
use crate::view::{dot, one_line};

/// Cards in a column above which they draw one line each.
pub const COMPACT_OVER: usize = 12;
/// Done cards shown before "Show N more".
pub const DONE_SHOWN: usize = 8;
/// Cards any other column shows before "Show N more" (Rune's lists are not virtualised).
pub const COLUMN_CAP: usize = 40;
/// A column's width before it grows to share the window.
const COL_W: f32 = 210.0;
/// An empty column: a rail with its header.
const RAIL_W: f32 = 128.0;
/// Pointer travel before a press on a card becomes a drag.
const DRAG_SLOP: f32 = 4.0;
/// Blockers named on a card's chip before it says "after 3 tasks".
const BLOCKERS_NAMED: usize = 2;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Column {
    Blocked,
    Ready,
    Running,
    Needs,
    Reported,
    Done,
}

impl Column {
    pub const ALL: [Column; 6] = [Column::Blocked, Column::Ready, Column::Running, Column::Needs, Column::Reported, Column::Done];

    pub fn title(self) -> &'static str {
        match self {
            Column::Blocked => "Blocked",
            Column::Ready => "Ready",
            Column::Running => "Running",
            Column::Needs => "Needs you",
            Column::Reported => "Reported",
            Column::Done => "Done",
        }
    }

    pub fn slug(self) -> &'static str {
        match self {
            Column::Blocked => "blocked",
            Column::Ready => "ready",
            Column::Running => "running",
            Column::Needs => "needs",
            Column::Reported => "reported",
            Column::Done => "done",
        }
    }

    /// The column a phase sits in; None for `cancelled` (the fold under Done).
    pub fn of(phase: &str) -> Option<Column> {
        Some(match phase {
            "blocked" => Column::Blocked,
            "ready" => Column::Ready,
            "running" => Column::Running,
            "needs_input" | "failed" | "stopped" => Column::Needs,
            "reported" => Column::Reported,
            "done" => Column::Done,
            "cancelled" => return None,
            // A phase from a newer helmd: where work waits on someone.
            _ => Column::Needs,
        })
    }
}

/// Where a dragged card can land.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Target {
    Col(Column),
    /// The strip under the columns: drop here to cancel.
    Cancel,
}

/// What dropping a card on a target does ([`drop_rule`]).
#[derive(Clone, Debug, PartialEq)]
pub enum Move {
    /// Back where it was: nothing.
    Stay,
    /// `thread.start {taskId}`.
    Start,
    /// `task.update {status: done}`, after a confirmation.
    Accept,
    /// `task.update {status: cancelled}`; `confirm` when it stops a run.
    Cancel { confirm: bool },
    /// Not a move the board makes, and why.
    Refuse(String),
}

/// Whether a task is still open (it can be cancelled).
pub fn open(t: &TaskInfo) -> bool {
    matches!(t.task.status.as_str(), "pending" | "active")
}

/// The drag rules (kanban.md §4): a drop is allowed only when it is an action the app already
/// performs (Start, Cancel) or a single `task.update` (Accept). Everything else says why not.
pub fn drop_rule(t: &TaskInfo, to: Target) -> Move {
    let from = Column::of(&t.phase);
    let to = match to {
        Target::Cancel if open(t) => return Move::Cancel { confirm: t.phase == "running" || t.task.status == "active" },
        Target::Cancel => return Move::Refuse(format!("{} is already {}", t.task.id, phase_label(&t.phase))),
        Target::Col(c) => c,
    };
    if from == Some(to) {
        return Move::Stay;
    }
    match (from, to) {
        (Some(Column::Ready), Column::Running) => Move::Start,
        (Some(Column::Reported), Column::Done) => Move::Accept,
        (Some(Column::Blocked), _) => Move::Refuse(format!("It waits on {}", waits_on(t))),
        (Some(Column::Needs | Column::Reported), Column::Running) => Move::Refuse("Send its thread a message instead".into()),
        (Some(Column::Needs), Column::Done) => Move::Refuse("Only a reported task can be accepted".into()),
        (Some(Column::Running), _) => Move::Refuse("It is running: drop it on the cancel strip to stop it".into()),
        (Some(Column::Done) | None, _) => Move::Refuse("A finished task stays finished".into()),
        (Some(Column::Ready), Column::Done | Column::Reported | Column::Needs) => Move::Refuse("Start it first: its run moves it on".into()),
        (_, Column::Blocked) => Move::Refuse("Dependencies are the agent's to set: ask it in chat".into()),
        (_, Column::Ready) => Move::Refuse("Only a task that never started is ready".into()),
        _ => Move::Refuse(format!("Only its run moves it to {}", to.title())),
    }
}

fn waits_on(t: &TaskInfo) -> String {
    if t.waiting_on.is_empty() { "its blockers".into() } else { t.waiting_on.join(", ") }
}

/// A column's tasks in display order: Blocked by how close the blockers are (a blocker that
/// already runs first), Done newest first, the rest in the order they were made.
pub fn column_tasks(tasks: &[TaskInfo], c: Column) -> Vec<&TaskInfo> {
    let mut rows: Vec<&TaskInfo> = tasks.iter().filter(|t| Column::of(&t.phase) == Some(c)).collect();
    match c {
        Column::Done => return crate::tasks::ordered(tasks, &["done"]).into_iter().map(|(t, _)| t).collect(),
        Column::Blocked => {
            let rank = |t: &TaskInfo| {
                t.waiting_on
                    .iter()
                    .map(|b| match tasks.iter().find(|x| &x.task.id == b).map(|x| x.phase.as_str()) {
                        Some("running" | "reported" | "needs_input" | "failed" | "stopped") => 0,
                        Some("ready") => 1,
                        Some("blocked") => 2,
                        _ => 3,
                    })
                    .min()
                    .unwrap_or(3)
            };
            rows.sort_by_key(|t| (rank(t), number(&t.task.id)));
        }
        _ => rows.sort_by_key(|t| number(&t.task.id)),
    }
    rows
}

/// Cancelled tasks (the fold under Done), newest first.
pub fn cancelled(tasks: &[TaskInfo]) -> Vec<&TaskInfo> {
    crate::tasks::ordered(tasks, &["cancelled"]).into_iter().map(|(t, _)| t).collect()
}

/// How many of a column's `n` cards show: Done its last [`DONE_SHOWN`], the others
/// [`COLUMN_CAP`], all of them after "Show N more" (`more`).
pub fn shown(c: Column, n: usize, more: bool) -> usize {
    match (c, more) {
        (_, true) => n,
        (Column::Done, false) => n.min(DONE_SHOWN),
        _ => n.min(COLUMN_CAP),
    }
}

/// A column draws one-line cards above [`COMPACT_OVER`].
pub fn compact(shown: usize) -> bool {
    shown > COMPACT_OVER
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ConfirmKind {
    Accept,
    Cancel,
}

/// The confirmation before Accept, or before cancelling a running task.
pub struct Confirm {
    pub kind: ConfirmKind,
    pub agent_id: String,
    pub task_id: String,
    /// Accept: the outcome line, prefilled and editable.
    pub outcome: TextEdit,
}

/// A card being dragged.
pub struct Dragging {
    pub task_id: String,
    /// The pointer, in window points.
    pub at: [f32; 2],
    /// Where on the card it was grabbed, and the card's width (for the floating copy).
    pub grab: [f32; 2],
    pub w: f32,
    /// The target under the pointer.
    pub over: Option<Target>,
    /// The list as it was when the drag began: updates wait for the drop.
    pub held: Vec<TaskInfo>,
}

#[derive(Default)]
pub struct Board {
    /// The agent whose board fills the window; None: closed.
    pub agent: Option<String>,
    /// The selected card's task id.
    pub sel: Option<String>,
    pub drag: Option<Dragging>,
    pub confirm: Option<Confirm>,
    /// The last refused drop or failed action, until the next one.
    pub notice: Option<String>,
    /// Columns showing every card ("Show N more").
    pub more: HashSet<Column>,
    /// The Cancelled fold under Done is open.
    pub show_cancelled: bool,
    /// Drop targets as last laid out, in window points.
    pub rects: HashMap<Target, [f32; 4]>,
}

impl App {
    pub fn is_board_open(&self) -> bool {
        self.board.agent.is_some()
    }

    /// Open an agent's board over the window (the List | Board toggle).
    pub fn open_board(&mut self, agent_id: &str) {
        self.board = Board { agent: Some(agent_id.to_string()), ..Default::default() };
        self.tasks.sheet = None;
        self.load_tasks(agent_id);
    }

    pub fn close_board(&mut self) {
        self.board = Board::default();
    }

    /// Nothing on the board wants Esc for itself: no sheet, confirmation, needs-you panel or drag.
    pub fn board_esc_free(&self) -> bool {
        self.board.confirm.is_none() && self.tasks.sheet.is_none() && self.need.is_none() && self.board.drag.is_none()
    }

    /// The tasks the board draws: the held list while dragging, else the live one.
    pub fn board_list(&self) -> &[TaskInfo] {
        if let Some(d) = &self.board.drag {
            return &d.held;
        }
        self.board.agent.as_deref().and_then(|a| self.tasks.by_agent.get(a)).map_or(&[], Vec::as_slice)
    }

    /// The cards each column shows, in order (what the keys walk).
    pub fn board_grid(&self) -> Vec<Vec<String>> {
        let tasks = self.board_list();
        Column::ALL
            .iter()
            .map(|&c| {
                let rows = column_tasks(tasks, c);
                let n = shown(c, rows.len(), self.board.more.contains(&c));
                let mut ids: Vec<String> = rows.iter().take(n).map(|t| t.task.id.clone()).collect();
                if c == Column::Done && self.board.show_cancelled {
                    ids.extend(cancelled(tasks).iter().map(|t| t.task.id.clone()));
                }
                ids
            })
            .collect()
    }

    fn board_task(&self, id: &str) -> Option<&TaskInfo> {
        self.board_list().iter().find(|t| t.task.id == id)
    }

    /// A card's click: select it and open its sheet.
    pub fn board_open(&mut self, task_id: &str) {
        self.board.sel = Some(task_id.to_string());
        if let Some(a) = self.board.agent.clone() {
            self.open_task(&a, task_id);
        }
    }

    /// `O`, a double click: leave the board for the task's thread.
    pub fn board_open_thread(&mut self, task_id: &str) {
        if self.board_task(task_id).is_some_and(started) {
            self.close_board();
            self.tasks.sheet = None;
            self.open_thread(task_id);
        }
    }

    /// `R`, Review: leave the board for the thread's guided review.
    pub fn board_open_review(&mut self, task_id: &str) {
        let Some(agent) = self.board.agent.clone() else { return };
        let Some(item) = review_item(self, &agent, task_id) else { return };
        let (item, tid) = (item.id.clone(), task_id.to_string());
        self.close_board();
        self.open_review(&tid, Some(item));
    }

    /// Do what a drop (or its key) means; refusals land in the notice.
    pub fn board_apply(&mut self, task_id: &str, m: Move) {
        let Some(agent) = self.board.agent.clone() else { return };
        self.board.notice = None;
        match m {
            Move::Stay => {}
            Move::Start => self.start_task(&agent, task_id, false),
            Move::Accept => self.board_confirm(ConfirmKind::Accept, task_id),
            Move::Cancel { confirm: true } => self.board_confirm(ConfirmKind::Cancel, task_id),
            Move::Cancel { confirm: false } => self.cancel_task(&agent, task_id),
            Move::Refuse(why) => self.board.notice = Some(format!("{task_id}: {why}.")),
        }
    }

    /// Ask before Accept or a cancel that stops a run.
    pub fn board_confirm(&mut self, kind: ConfirmKind, task_id: &str) {
        let Some(agent) = self.board.agent.clone() else { return };
        let outcome = self.board_task(task_id).and_then(|t| t.task.outcome.clone()).unwrap_or_default();
        let mut outcome = TextEdit::new(outcome);
        outcome.focused = kind == ConfirmKind::Accept;
        self.board.confirm = Some(Confirm { kind, agent_id: agent, task_id: task_id.to_string(), outcome });
    }

    /// The confirmation's OK.
    pub fn board_confirmed(&mut self) {
        let Some(c) = self.board.confirm.take() else { return };
        match c.kind {
            ConfirmKind::Accept => {
                let outcome = c.outcome.text.trim();
                self.accept_task(&c.agent_id, &c.task_id, (!outcome.is_empty()).then(|| outcome.to_string()));
            }
            ConfirmKind::Cancel => self.cancel_task(&c.agent_id, &c.task_id),
        }
    }

    /// Accept a reported task: `task.update {status: done}` (helmd archives its thread and keeps
    /// the worktree; nothing merges).
    pub fn accept_task(&mut self, agent_id: &str, task_id: &str, outcome: Option<String>) {
        if !self.tasks.busy.insert(task_id.to_string()) {
            return;
        }
        self.tasks.error = None;
        let (cid, tid) = (agent_id.to_string(), task_id.to_string());
        let Some(client) = &self.client else {
            self.tasks.busy.remove(&tid);
            self.tasks.error = Some((tid, "not connected to helmd".into()));
            return;
        };
        let mut params = json!({ "taskId": tid, "status": "done" });
        if let Some(o) = outcome {
            params["outcome"] = json!(o);
        }
        client.call("task.update", params, move |s: &mut App, _, reply| {
            s.tasks.busy.remove(&tid);
            match reply {
                Ok(_) => s.tasks.sheet = None,
                Err(e) => s.tasks.error = Some((tid.clone(), e.message)),
            }
            s.load_tasks(&cid);
            s.refresh_status();
        });
    }

    /// A card's drag: past [`DRAG_SLOP`] it lifts; the drop goes through [`drop_rule`].
    pub fn board_drag(&mut self, task_id: &str, d: &Drag) {
        match d.phase {
            Phase::Down => {}
            Phase::Move => {
                let at = d.window_point();
                if self.board.drag.is_none() {
                    if d.dx.hypot(d.dy) < DRAG_SLOP {
                        return;
                    }
                    let held = self.board_list().to_vec();
                    self.board.notice = None;
                    self.board.sel = Some(task_id.to_string());
                    self.board.drag = Some(Dragging { task_id: task_id.to_string(), at, grab: [d.start_x, d.start_y], w: d.w, over: None, held });
                }
                let over = self.board_target_at(at);
                if let Some(g) = self.board.drag.as_mut() {
                    g.at = at;
                    g.over = over;
                }
            }
            Phase::Up => {
                let Some(g) = self.board.drag.take() else { return };
                if d.cancelled() {
                    return;
                }
                let Some(to) = self.board_target_at(d.window_point()).or(g.over) else { return };
                let Some(t) = g.held.iter().find(|t| t.task.id == g.task_id) else { return };
                let m = drop_rule(t, to);
                self.board_apply(&g.task_id, m);
            }
        }
    }

    fn board_target_at(&self, [x, y]: [f32; 2]) -> Option<Target> {
        let inside = |r: &[f32; 4]| x >= r[0] && x <= r[0] + r[2] && y >= r[1] && y <= r[1] + r[3];
        // The strip first: it is not inside a column, but a column's rect can reach under it.
        if self.board.rects.get(&Target::Cancel).is_some_and(inside) {
            return Some(Target::Cancel);
        }
        Column::ALL.iter().map(|&c| Target::Col(c)).find(|t| self.board.rects.get(t).is_some_and(inside))
    }

    /// The board's keys; false when the board is closed or something else has the keyboard.
    pub fn board_key(&mut self, ev: &KeyEvent, tx: &mut Tx) -> bool {
        if !self.is_board_open() || self.markup.on || !self.dispatch.dialogs.is_empty() {
            return false;
        }
        if let Some(c) = &self.board.confirm {
            match ev.key {
                Key::Escape => self.board.confirm = None,
                Key::Enter if c.kind == ConfirmKind::Cancel => self.board_confirmed(),
                _ => return false,
            }
            return true;
        }
        if self.tasks.sheet.is_some() || self.need.is_some() || self.board.drag.is_some() {
            return false;
        }
        if ev.mods.cmd || ev.mods.alt || ev.mods.ctrl || ev.mods.logo {
            return false;
        }
        let grid = self.board_grid();
        let at =
            self.board.sel.as_deref().and_then(|id| grid.iter().enumerate().find_map(|(c, ids)| ids.iter().position(|x| x == id).map(|r| (c, r))));
        let letter = match &ev.key {
            Key::Text(t) => t.to_lowercase(),
            Key::Down => "j".into(),
            Key::Up => "k".into(),
            Key::Left => "h".into(),
            Key::Right => "l".into(),
            Key::Enter => "\n".into(),
            _ => return false,
        };
        let pick = |c: usize, r: usize| grid.get(c).and_then(|ids| ids.get(r.min(ids.len().saturating_sub(1)))).cloned();
        let first = || grid.iter().enumerate().find(|(_, ids)| !ids.is_empty()).map(|(c, _)| c);
        let step_col = |from: usize, right: bool| -> Option<usize> {
            let order: Vec<usize> = if right { (from + 1..grid.len()).collect() } else { (0..from).rev().collect() };
            order.into_iter().find(|&c| !grid[c].is_empty())
        };
        let next = match (letter.as_str(), at) {
            ("j" | "k" | "h" | "l", None) => first().and_then(|c| pick(c, 0)),
            ("j", Some((c, r))) => pick(c, r + 1),
            ("k", Some((c, r))) => pick(c, r.saturating_sub(1)),
            ("h", Some((c, r))) => step_col(c, false).and_then(|c| pick(c, r)),
            ("l", Some((c, r))) => step_col(c, true).and_then(|c| pick(c, r)),
            (n @ ("1" | "2" | "3" | "4" | "5" | "6"), at) => {
                let c = n.parse::<usize>().unwrap_or(1) - 1;
                if grid[c].is_empty() {
                    return true;
                }
                pick(c, at.map_or(0, |(_, r)| r))
            }
            _ => {
                let Some(id) = self.board.sel.clone() else { return false };
                let Some(t) = self.board_task(&id).cloned() else { return false };
                match letter.as_str() {
                    "\n" => self.board_open(&id),
                    "o" => self.board_open_thread(&id),
                    "s" if t.phase == "ready" => self.board_apply(&id, Move::Start),
                    "a" if t.phase == "reported" => self.board_apply(&id, Move::Accept),
                    "x" if open(&t) => self.board_confirm(ConfirmKind::Cancel, &id),
                    "r" => self.board_open_review(&id),
                    "s" | "a" | "x" => {}
                    _ => return false,
                }
                return true;
            }
        };
        if let Some(id) = next {
            tx.scroll_into_view(card_key(&id));
            self.board.sel = Some(id);
        }
        true
    }
}

/// The agent's needs-you item about a task's thread, open first.
fn need_item<'a>(s: &'a App, agent_id: &str, task_id: &str) -> Option<&'a DigestItem> {
    let c = s.status.as_ref()?.agents.iter().find(|c| c.agent_id == agent_id)?;
    let mut items = c.digest.needs_you.iter().filter(|i| i.command.is_none() && i.thread_id.as_deref() == Some(task_id));
    let all: Vec<&DigestItem> = items.by_ref().collect();
    all.iter().find(|i| i.answer.is_none()).or(all.first()).copied()
}

/// A digest item that links the task's guided review (`helm://review/<id>`).
fn review_item<'a>(s: &'a App, agent_id: &str, task_id: &str) -> Option<&'a DigestItem> {
    let c = s.status.as_ref()?.agents.iter().find(|c| c.agent_id == agent_id)?;
    let d = &c.digest;
    d.needs_you
        .iter()
        .chain(&d.in_progress)
        .chain(&d.done)
        .find(|i| i.link.as_deref().and_then(crate::review::parse_link).as_deref() == Some(task_id))
}

fn card_key(id: &str) -> String {
    format!("board-card-{id}")
}

/// A small outlined chip.
fn chip(k: &Kit, key: String, label: String, color: Color, border: Color) -> El {
    row()
        .key(key)
        .gap(4.0)
        .center_y()
        .px(6.0)
        .py(1.0)
        .radius(9.0)
        .border(1.0, border)
        .max_w(220.0)
        .shrink()
        .child(ui::line(text(label).font(k.ty.small).color(color)))
}

/// The chip of what a blocked card waits on: `after helm-126 ● running`, `after a, b`, `after 3
/// tasks`; red when a blocker was cancelled (it then needs the agent).
fn blocker_chip(s: &App, k: &Kit, agent_id: &str, t: &TaskInfo) -> Option<El> {
    if t.waiting_on.is_empty() {
        return None;
    }
    let tasks = s.board_list();
    let phase = |id: &str| tasks.iter().find(|x| x.task.id == id).map_or("", |x| x.phase.as_str()).to_string();
    let key = format!("board-after-{}", t.task.id);
    if let Some(dead) = t.waiting_on.iter().find(|b| phase(b) == "cancelled") {
        return Some(chip(k, key, format!("after {dead} ✕ cancelled"), k.c.danger.icon, k.c.danger.border));
    }
    let amber = (k.c.warning.icon, k.c.warning.border);
    if t.waiting_on.len() == 1 {
        let b = t.waiting_on[0].clone();
        let p = phase(&b);
        let (cid, bid) = (agent_id.to_string(), b.clone());
        return Some(
            chip(k, key, format!("after {b}"), amber.0, amber.1)
                .role("button")
                .label(format!("Open task {b}"))
                .cursor(Cursor::Pointer)
                .hover_fill(k.c.surface_raised_hover)
                .on_press(move |s: &mut App| s.open_task(&cid, &bid))
                .child(dot(phase_color(k, &p)))
                .child(text(phase_label(&p)).font(k.ty.small).color(amber.0).nowrap()),
        );
    }
    let label = if t.waiting_on.len() > BLOCKERS_NAMED {
        format!("after {} tasks", t.waiting_on.len())
    } else {
        format!("after {}", t.waiting_on.join(", "))
    };
    Some(chip(k, key, label, amber.0, amber.1).help(format!("Waits on {}", t.waiting_on.join(", "))))
}

/// The reason chip at the head of a card that waits on someone.
fn reason_chip(k: &Kit, t: &TaskInfo, queued: bool) -> Option<El> {
    let key = format!("board-reason-{}", t.task.id);
    match t.phase.as_str() {
        "needs_input" => Some(chip(k, key, "asks".into(), k.c.warning.icon, k.c.warning.border)),
        "failed" => Some(chip(k, key, "failed".into(), k.c.danger.icon, k.c.danger.border)),
        "stopped" => Some(chip(k, key, "stopped".into(), k.c.text_muted, k.c.border_weak)),
        "running" if queued => Some(chip(k, key, "queued".into(), k.c.text_muted, k.c.border_weak)),
        _ => None,
    }
}

/// kind · model · thinking · turns · cost, as the phase calls for (kanban.md §3).
fn meta(s: &App, agent_id: &str, t: &TaskInfo) -> Vec<String> {
    let task = &t.task;
    let mut bits: Vec<String> = task.kind.iter().cloned().collect();
    let live = s.agents.get(agent_id).and_then(|d| d.work_threads.iter().find(|th| th.id == task.id));
    match t.phase.as_str() {
        "blocked" => {}
        "ready" => bits.extend(task.effort()),
        "done" | "cancelled" => {
            if let Some(r) = &task.run {
                bits.push(crate::activity::cost(r.cost_usd));
            }
        }
        _ => {
            let model = task
                .run
                .as_ref()
                .map(|r| r.model.short())
                .or_else(|| live.map(|th| th.model.short()))
                .or_else(|| task.model.as_ref().map(|m| m.short()));
            bits.extend(model.filter(|m| !m.is_empty()));
            let (turns, cost) = match (live, &task.run) {
                (Some(th), _) if th.usage.turns > 0 => (th.usage.turns, th.usage.cost_usd),
                (_, Some(r)) => (r.turns, r.cost_usd),
                _ => (0, 0.0),
            };
            if turns > 0 {
                bits.push(format!("t{turns}"));
            }
            bits.push(crate::activity::cost(cost));
        }
    }
    bits.retain(|b| !b.is_empty());
    bits
}

/// A quick action: its label and, dimmed, its key.
fn action(k: &Kit, key: String, label: &str, letter: Option<&str>, primary: bool, f: impl Fn(&mut App) + 'static) -> El {
    let ink = if primary { k.c.text_strong } else { k.c.text_muted };
    let mut r = row()
        .key(key)
        .role("button")
        .label(label.to_string())
        .focusable(true)
        .cursor(Cursor::Pointer)
        .gap(5.0)
        .center_y()
        .px(7.0)
        .py(2.0)
        .radius(5.0)
        .on_press(f)
        .child(text(label.to_string()).font(k.ty.small_medium).color(ink).nowrap());
    r = if primary {
        r.fill(k.c.text_accent.alpha(0.24)).hover_fill(k.c.text_accent.alpha(0.34))
    } else {
        r.border(1.0, k.c.border_weak).hover_fill(k.c.surface_raised_hover)
    };
    if let Some(l) = letter {
        r = r.child(text(l.to_string()).font(k.ty.small).color(k.c.text_faint).nowrap());
    }
    r
}

/// The selected card's action row, under a divider at its foot.
fn actions(s: &App, k: &Kit, agent_id: &str, t: &TaskInfo) -> El {
    let id = t.task.id.clone();
    let busy = s.tasks.busy.contains(&id);
    let mut r = row().key(format!("board-actions-{id}")).w_full().gap(6.0).center_y().flex_wrap();
    let tid = id.clone();
    if t.phase == "ready" {
        let label = if busy { "Starting…" } else { "▶ Start" };
        r = r.child(action(k, format!("board-start-{id}"), label, Some("S"), true, move |s: &mut App| s.board_apply(&tid, Move::Start)));
    }
    if t.phase == "reported" {
        let tid = id.clone();
        r = r.child(action(k, format!("board-accept-{id}"), "✓ Accept", Some("A"), true, move |s: &mut App| s.board_apply(&tid, Move::Accept)));
    }
    if review_item(s, agent_id, &id).is_some() {
        let tid = id.clone();
        r = r.child(action(k, format!("board-review-{id}"), "Review", Some("R"), false, move |s: &mut App| s.board_open_review(&tid)));
    }
    if let Some(item) = need_item(s, agent_id, &id).filter(|i| i.answer.is_none()) {
        let (cid, iid) = (agent_id.to_string(), item.id.clone());
        r = r.child(action(k, format!("board-answer-{id}"), "Answer", None, true, move |s: &mut App| s.open_need(&cid, &iid)));
    }
    if started(t) {
        let tid = id.clone();
        r = r.child(action(k, format!("board-open-{id}"), "Open", Some("O"), false, move |s: &mut App| s.board_open_thread(&tid)));
    }
    r = r.child(el().grow(1.0));
    if open(t) {
        let tid = id.clone();
        r = r.child(action(k, format!("board-cancel-{id}"), "✕ Cancel", Some("X"), false, move |s: &mut App| {
            s.board_confirm(ConfirmKind::Cancel, &tid)
        }));
    }
    r
}

/// How a card is outlined.
#[derive(Clone, Copy, PartialEq)]
enum Mark {
    None,
    Selected,
    /// A blocker or dependent of the selected card.
    Related,
}

/// One card. `compact`: one line (dot, id, title, one chip).
fn card(s: &App, k: &Kit, agent_id: &str, t: &TaskInfo, compact: bool, mark: Mark) -> El {
    let task = &t.task;
    let id = task.id.clone();
    let ended = matches!(t.phase.as_str(), "done" | "cancelled");
    let live = s.agents.get(agent_id).and_then(|d| d.work_threads.iter().find(|th| th.id == task.id));
    let queued = live.is_some_and(|th| th.queued_since.is_some());
    let id_text = {
        let e = text(id.clone()).font(k.ty.small_medium.mono()).color(if ended { k.c.text_faint } else { k.c.text_accent }).nowrap();
        if t.phase == "cancelled" { e.strike(0, id.len(), None) } else { e }
    };
    let title_color = if ended { k.c.text_muted } else { k.c.text_strong };
    let mut c = col()
        .key(card_key(&id))
        .role("button")
        .label(format!("{id} {}", task.title))
        .focusable(true)
        .cursor(Cursor::Pointer)
        .w_full()
        .shrink()
        .radius(8.0)
        .fill(k.c.surface_raised_base)
        .hover_fill(k.c.surface_raised_hover);
    c = match mark {
        Mark::Selected => c.border(2.0, k.c.border_focus),
        Mark::Related => c.border(1.5, k.c.warning.icon),
        Mark::None => c.border(1.0, k.c.border_weak),
    };
    if s.board.drag.as_ref().is_some_and(|d| d.task_id == id) {
        c = c.opacity(0.35);
    } else if ended {
        c = c.opacity(0.8);
    }
    let (open_id, thread_id) = (id.clone(), id.clone());
    let drag_id = id.clone();
    c = c
        .on_press(move |s: &mut App| s.board_open(&open_id))
        .on_double_press(move |s: &mut App| s.board_open_thread(&thread_id))
        .on_drag(move |s: &mut App, d: &mut Drag, _: &mut Tx| s.board_drag(&drag_id, d));
    if compact {
        let mut line = row()
            .w_full()
            .gap(6.0)
            .center_y()
            .child(dot(phase_color(k, &t.phase)))
            .child(id_text)
            .child(ui::line(text(task.title.clone()).font(k.ty.small).color(title_color)).grow(1.0).min_w(48.0));
        // One chip at most, and a short one: the title keeps the room.
        let one = reason_chip(k, t, queued).or_else(|| {
            (t.phase == "blocked" && !t.waiting_on.is_empty()).then(|| {
                let label = match t.waiting_on.as_slice() {
                    [one] => format!("after {one}"),
                    many => format!("after {}", many.len()),
                };
                chip(k, format!("board-after-{id}"), label, k.c.warning.icon, k.c.warning.border)
                    .help(format!("Waits on {}", t.waiting_on.join(", ")))
            })
        });
        if let Some(chip) = one {
            line = line.child(chip.max_w(96.0));
        }
        c = c.gap(6.0).px(8.0).py(5.0).help(task.title.clone()).child(line);
        if mark == Mark::Selected {
            c = c.child(el().w_full().h(1.0).fill(k.c.border_weak)).child(actions(s, k, agent_id, t));
        }
        return c;
    }
    let mut head = row().w_full().gap(6.0).center_y().child(dot(phase_color(k, &t.phase))).child(id_text);
    if let Some(p) = &task.parent {
        let (cid, pid) = (agent_id.to_string(), p.clone());
        head = head.child(
            chip(k, format!("board-parent-{id}"), format!("↑ {p}"), k.c.text_muted, k.c.border_weak)
                .role("button")
                .label(format!("Open parent task {p}"))
                .cursor(Cursor::Pointer)
                .hover_fill(k.c.surface_raised_hover)
                .on_press(move |s: &mut App| s.open_task(&cid, &pid)),
        );
    }
    let children: Vec<&TaskInfo> = s.board_list().iter().filter(|x| x.task.parent.as_deref() == Some(id.as_str())).collect();
    if !children.is_empty() {
        let done = children.iter().filter(|x| x.phase == "done").count();
        head = head.child(chip(k, format!("board-progress-{id}"), format!("{done}/{} done", children.len()), k.c.text_muted, k.c.border_weak));
    }
    head = head.child(el().grow(1.0));
    if let Some(r) = reason_chip(k, t, queued) {
        head = head.child(r);
    } else if t.phase == "running" {
        let age = crate::activity::elapsed(task.started_at.as_deref(), crate::activity::now_ms());
        head = head.child(text(age).font(k.ty.small).color(k.c.text_faint).nowrap());
    }
    c = c.gap(6.0).px(12.0).py(10.0).child(head).child(ui::para(text(task.title.clone()).font(k.ty.ui_medium).color(title_color)).max_lines(2));
    // The phase's own line: the question, the error, the outcome.
    let th = t.thread.as_ref();
    let line = match t.phase.as_str() {
        "needs_input" => th.and_then(|th| th.needs.clone()).map(|q| format!("“{}”", one_line(&q, 120))),
        "failed" | "stopped" => th.and_then(|th| th.error.clone()).map(|e| format!("error: {}", one_line(&e, 120))),
        "done" | "cancelled" => task.outcome.clone().filter(|o| !o.trim().is_empty()).map(|o| one_line(&o, 160)),
        _ => None,
    };
    if let Some(l) = line {
        c = c.child(ui::para(text(l).font(k.ty.small).color(k.c.text_muted)).max_lines(2));
    }
    if let Some(b) = (t.phase == "blocked").then(|| blocker_chip(s, k, agent_id, t)).flatten() {
        c = c.child(row().w_full().child(b));
    }
    let bits = meta(s, agent_id, t);
    if !bits.is_empty() {
        c = c.child(ui::line(text(bits.join("  ")).font(k.ty.small).color(k.c.text_faint)));
    }
    if let Some((eid, err)) = &s.tasks.error
        && eid == &id
        && s.tasks.sheet.is_none()
    {
        c = c.child(ui::para(text(err.clone()).font(k.ty.small).color(k.c.danger.icon)).key(format!("board-error-{id}")));
    }
    if mark == Mark::Selected {
        c = c.child(el().key(format!("board-divider-{id}")).w_full().h(1.0).fill(k.c.border_weak)).child(actions(s, k, agent_id, t));
    } else {
        // The phase's links, on every card (the selected one has them in its action row).
        let mut links = row().w_full().gap(6.0).center_y();
        let mut any = false;
        if let Some(item) = need_item(s, agent_id, &id).filter(|i| i.answer.is_none()) {
            let (cid, iid) = (agent_id.to_string(), item.id.clone());
            links = links.child(action(k, format!("board-answer-{id}"), "Answer", None, true, move |s: &mut App| s.open_need(&cid, &iid)));
            any = true;
        }
        if review_item(s, agent_id, &id).is_some() {
            let tid = id.clone();
            links = links.child(action(k, format!("board-review-{id}"), "Review", None, false, move |s: &mut App| s.board_open_review(&tid)));
            any = true;
        }
        if t.phase == "reported" {
            let tid = id.clone();
            links =
                links.child(action(k, format!("board-accept-{id}"), "Accept ✓", None, true, move |s: &mut App| s.board_apply(&tid, Move::Accept)));
            any = true;
        }
        if any {
            c = c.child(links);
        }
    }
    c
}

/// A column: its header (count), then its cards in their own scroll view. Empty, a rail.
fn column(s: &App, k: &Kit, agent_id: &str, c: Column) -> El {
    let tasks = s.board_list();
    let rows = column_tasks(tasks, c);
    let folded = if c == Column::Done { cancelled(tasks) } else { Vec::new() };
    let more = s.board.more.contains(&c);
    let n = shown(c, rows.len(), more);
    let rail = rows.is_empty() && folded.is_empty();
    let drag = s.board.drag.as_ref();
    let rule = drag.and_then(|d| d.held.iter().find(|t| t.task.id == d.task_id)).map(|t| drop_rule(t, Target::Col(c)));
    let over = drag.is_some_and(|d| d.over == Some(Target::Col(c)));
    let mut col_el = col()
        .key(format!("board-col-{}", c.slug()))
        .label(format!("Board column {}", c.title()))
        .h_full()
        .min_h(0.0)
        .gap(8.0)
        .padding(8.0)
        .radius(10.0)
        .fill(k.c.surface_weak)
        .on_layout_tx(move |s: &mut App, r, tx: &mut Tx| {
            s.board.rects.insert(Target::Col(c), r);
            tx.live_only();
        });
    col_el = if rail { col_el.w(RAIL_W).min_w(RAIL_W) } else { col_el.w(COL_W).min_w(COL_W).grow(1.0) };
    col_el = match &rule {
        Some(Move::Start | Move::Accept) => col_el.border(1.5, k.c.border_focus).fill(k.c.text_accent.alpha(if over { 0.14 } else { 0.06 })),
        Some(Move::Refuse(_)) if over => col_el.border(1.5, k.c.danger.border),
        _ => col_el.border(1.0, k.c.border_weak.alpha(0.0)),
    };
    let header = row()
        .key(format!("board-col-{}-head", c.slug()))
        .w_full()
        .gap(8.0)
        .center_y()
        .px(4.0)
        .pt(2.0)
        .child(ui::line(text(c.title().to_uppercase()).font(k.ty.small_medium).color(k.c.text_muted)))
        .child(
            el().px(6.0)
                .radius(8.0)
                .fill(k.c.surface_raised_base)
                .child(text(rows.len().to_string()).key(format!("board-count-{}", c.slug())).font(k.ty.small).color(k.c.text_muted).nowrap()),
        );
    col_el = col_el.child(header);
    if rail {
        return col_el;
    }
    let small = compact(n);
    let sel = s.board.sel.as_deref().and_then(|id| tasks.iter().find(|t| t.task.id == id));
    let mark = |t: &TaskInfo| match sel {
        Some(x) if x.task.id == t.task.id => Mark::Selected,
        Some(x) if x.task.blocked_by.contains(&t.task.id) || x.dependents.contains(&t.task.id) => Mark::Related,
        _ => Mark::None,
    };
    let mut list = col().w_full().gap(if small { 4.0 } else { 8.0 });
    for t in rows.iter().take(n) {
        list = list.child(card(s, k, agent_id, t, small, mark(t)));
    }
    if rows.len() > n || (more && rows.len() > shown(c, rows.len(), false)) {
        let label = if more { "Show fewer".to_string() } else { format!("Show {} more", rows.len() - n) };
        list = list.child(
            Button::new(label)
                .variant(ButtonVariant::GhostMuted)
                .control_size(ControlSize::Small)
                .on_press(move |s: &mut App| {
                    if !s.board.more.remove(&c) {
                        s.board.more.insert(c);
                    }
                })
                .build(k)
                .key(format!("board-more-{}", c.slug())),
        );
    }
    if !folded.is_empty() {
        let on = s.board.show_cancelled;
        list = list.child(
            Button::new(format!("{} Cancelled · {}", if on { "▾" } else { "▸" }, folded.len()))
                .variant(ButtonVariant::GhostMuted)
                .control_size(ControlSize::Small)
                .on_press(|s: &mut App| s.board.show_cancelled = !s.board.show_cancelled)
                .build(k)
                .key("board-cancelled-fold"),
        );
        if on {
            for t in &folded {
                list = list.child(card(s, k, agent_id, t, small, mark(t)));
            }
        }
    }
    col_el.child(
        col()
            .key(format!("board-col-{}-scroll", c.slug()))
            .w_full()
            .grow(1.0)
            .min_h(0.0)
            .scroll(ScrollSpec { stick_bottom: false })
            .scroll_edge_fade(10.0)
            .child(list),
    )
}

/// The List | Board toggle (the Tasks section's header and the board's title bar).
pub fn view_toggle(k: &Kit, agent_id: &str, board: bool, key: &str) -> El {
    let seg = |label: &str, on: bool, suffix: &str| {
        let aid = agent_id.to_string();
        let open = suffix == "board";
        row()
            .key(format!("{key}-{suffix}"))
            .role("button")
            .label(format!("Show tasks as a {}", label.to_lowercase()))
            .focusable(true)
            .cursor(Cursor::Pointer)
            .px(9.0)
            .py(2.0)
            .radius(5.0)
            .fill(if on { k.c.surface_raised_hover } else { k.c.surface_weak.alpha(0.0) })
            .hover_fill(k.c.surface_raised_hover)
            .on_press(move |s: &mut App| {
                if open && !s.is_board_open() {
                    s.open_board(&aid);
                } else if !open && s.is_board_open() {
                    s.close_board();
                }
            })
            .child(text(label.to_string()).font(k.ty.small_medium).color(if on { k.c.text_strong } else { k.c.text_muted }).nowrap())
    };
    row()
        .key(key.to_string())
        .gap(2.0)
        .padding(2.0)
        .radius(7.0)
        .border(1.0, k.c.border_weak)
        .child(seg("List", !board, "list"))
        .child(seg("Board", board, "board"))
}

/// The board, in the window's place.
pub fn view(s: &App, k: &Kit, cx: &Cx<App>, agent_id: &str) -> El {
    let tasks = s.board_list();
    let mut counts: BTreeMap<String, u32> = BTreeMap::new();
    for t in tasks {
        *counts.entry(t.phase.clone()).or_default() += 1;
    }
    let name = crate::view::agent_name(s, agent_id);
    let mut bar = crate::fullscreen::bar(cx, k, "board-bar")
        .child(ui::line(text(format!("{name} · Tasks")).font(k.ty.ui_medium).color(k.c.text_strong)))
        .child(view_toggle(k, agent_id, true, "board-view"))
        .child(el().grow(1.0));
    if let Some(n) = &s.board.notice {
        bar = bar.child(ui::line(text(n.clone()).key("board-notice").font(k.ty.small).color(k.c.warning.icon)).max_w(520.0));
    } else if let Some(line) = crate::tasks::counts_line(&counts) {
        bar = bar.child(ui::line(text(line).key("board-summary").font(k.ty.small).color(k.c.text_muted)));
    }
    bar = bar.child(crate::fullscreen::exit_button(k, "board-exit", "Back to the agent", |s: &mut App| s.close_board()));
    let page = col().key("board").w_full().h_full().min_h(0.0).fill(k.c.surface_base).child(bar);
    if tasks.is_empty() {
        return page.child(empty(s, k, &name));
    }
    let cols = row().w_full().h_full().gap(10.0).px(16.0).pt(12.0).pb(8.0).children(Column::ALL.iter().map(|&c| column(s, k, agent_id, c)));
    let scroller = row().key("board-columns").w_full().grow(1.0).min_h(0.0).scroll_x().scroll_edge_fade(12.0).child(cols);
    page.child(scroller).child(footer(s, k))
}

/// No tasks: one line and a way to ask for some (kanban.md §5).
fn empty(s: &App, k: &Kit, name: &str) -> El {
    let _ = s;
    col()
        .key("board-empty")
        .w_full()
        .grow(1.0)
        .items_center()
        .justify_center()
        .gap(12.0)
        .padding(24.0)
        .child(ui::para(text(format!("No tasks yet. Ask {name} to plan some.")).font(k.ty.body).color(k.c.text_muted)))
        .child(
            Button::new(format!("Plan with {name}"))
                .variant(ButtonVariant::Outline)
                .control_size(ControlSize::Small)
                .on_press_tx(|s: &mut App, tx: &mut Tx| {
                    s.close_board();
                    tx.focus("composer-field", true);
                })
                .build(k)
                .key("board-plan"),
        )
}

/// The cancel strip (a drop target) and the keys.
fn footer(s: &App, k: &Kit) -> El {
    let drag = s.board.drag.as_ref();
    let over = drag.is_some_and(|d| d.over == Some(Target::Cancel));
    let legal = drag.and_then(|d| d.held.iter().find(|t| t.task.id == d.task_id)).is_some_and(open);
    let msg = match drag {
        Some(d) if legal => format!("Drop here to cancel {}", d.task_id),
        Some(d) => format!("{} is finished: nothing to cancel", d.task_id),
        None => "Drag a card here to cancel it · Ready → Running starts · Reported → Done accepts".to_string(),
    };
    let strip = row()
        .key("board-cancel-strip")
        .label("Cancel strip")
        .w_full()
        .h(40.0)
        .center()
        .px(12.0)
        .radius(8.0)
        .border(1.0, if drag.is_some() && legal { k.c.danger.border } else { k.c.border_weak })
        .fill(if over && legal { k.c.danger.icon.alpha(0.14) } else { k.c.surface_base })
        .on_layout_tx(|s: &mut App, r, tx: &mut Tx| {
            s.board.rects.insert(Target::Cancel, r);
            tx.live_only();
        })
        .child(ui::line(text(msg).font(k.ty.small).color(if drag.is_some() && legal { k.c.danger.icon } else { k.c.text_faint })));
    let keys = "J/K card · H/L column · 1–6 column · Enter sheet · O thread · S start · A accept · X cancel · R review · Esc close";
    col().key("board-footer").w_full().gap(6.0).px(16.0).pb(12.0).child(strip).child(ui::line(text(keys).font(k.ty.small).color(k.c.text_faint)))
}

/// The board's layer: the dragged card under the pointer (with what a drop there does), and
/// the confirmation.
pub fn layer(s: &App, k: &Kit, layer: &mut Vec<El>) {
    let Some(agent) = s.board.agent.as_deref() else { return };
    if let Some(d) = &s.board.drag
        && let Some(t) = d.held.iter().find(|t| t.task.id == d.task_id)
    {
        let (x, y) = (d.at[0] - d.grab[0], d.at[1] - d.grab[1]);
        let ghost = card(s, k, agent, t, false, Mark::None).key("board-ghost").opacity(1.0);
        let tip = d.over.map(|to| match drop_rule(t, to) {
            Move::Stay => (String::new(), k.c.text_muted),
            Move::Start => ("Start".to_string(), k.c.text_accent),
            Move::Accept => ("Accept (asks first)".to_string(), k.c.text_accent),
            Move::Cancel { .. } => ("Cancel".to_string(), k.c.danger.icon),
            Move::Refuse(why) => (why, k.c.warning.icon),
        });
        let mut g = col().key("board-drag").absolute(x, y).w(d.w).gap(4.0).inert().a11y_hidden().child(ghost.shadow(
            6.0,
            18.0,
            rune::oklcha(0.0, 0.0, 0.0, 0.4),
        ));
        if let Some((tip, color)) = tip.filter(|(t, _)| !t.is_empty()) {
            g = g.child(
                row()
                    .key("board-drag-tip")
                    .px(8.0)
                    .py(3.0)
                    .radius(6.0)
                    .fill(k.c.surface_float)
                    .border(1.0, k.c.border_weak)
                    .child(ui::para(text(tip).font(k.ty.small_medium).color(color))),
            );
        }
        layer.push(g);
    }
    let Some(c) = &s.board.confirm else { return };
    let mut body = col().key("board-confirm-body").gap(10.0).w_full().px(16.0).pb(16.0).shrink();
    let title = s.task(&c.agent_id, &c.task_id).map_or_else(String::new, |t| t.task.title.clone());
    if !title.is_empty() {
        body = body.child(ui::para(text(title).font(k.ty.ui_medium).color(k.c.text_base)));
    }
    let (heading, ok, variant) = match c.kind {
        ConfirmKind::Accept => {
            body = body.child(
                TextArea::new(&c.outcome)
                    .label("Outcome")
                    .placeholder("One line for the record (optional; ⌘↩ accepts)")
                    .width(None)
                    .auto_grow(1, 4)
                    .on_edit(|s: &mut App| &mut s.board.confirm.as_mut().expect("confirmation open").outcome)
                    .on_submit(|s: &mut App, _: &mut Tx| s.board_confirmed())
                    .on_key(|s: &mut App, ev, _| {
                        if ev.key == Key::Escape {
                            s.board.confirm = None;
                            return true;
                        }
                        false
                    })
                    .build(k)
                    .key("board-confirm-outcome"),
            );
            body = body.child(ui::para(
                text("Marks the task done and archives its thread. It does not merge; the worktree is kept.").font(k.ty.small).color(k.c.text_muted),
            ));
            (format!("Accept {}?", c.task_id), "Accept", ButtonVariant::Submit)
        }
        ConfirmKind::Cancel => {
            let running = s.task(&c.agent_id, &c.task_id).is_some_and(|t| t.task.status == "active");
            let what = if running { "Its thread is stopped and archived. The agent is told." } else { "It will not start. The agent is told." };
            body = body.child(ui::para(text(what).font(k.ty.small).color(k.c.text_muted)));
            (format!("Cancel {}?", c.task_id), "Cancel task", ButtonVariant::Danger)
        }
    };
    let busy = s.tasks.busy.contains(&c.task_id);
    body = body.child(
        row()
            .w_full()
            .gap(8.0)
            .center_y()
            .child(el().grow(1.0))
            .child(
                Button::new("Keep")
                    .variant(ButtonVariant::GhostMuted)
                    .control_size(ControlSize::Small)
                    .on_press(|s: &mut App| s.board.confirm = None)
                    .build(k)
                    .key("board-confirm-keep"),
            )
            .child(
                Button::new(ok)
                    .variant(variant)
                    .control_size(ControlSize::Small)
                    .shortcut("cmd+enter")
                    .disabled(busy || !s.connected())
                    .on_press(|s: &mut App| s.board_confirmed())
                    .build(k)
                    .key("board-confirm-ok"),
            ),
    );
    Dialog::new("board-confirm", heading).open(true).fit().width(460.0).child(body).on_close(|s: &mut App| s.board.confirm = None).build(k, layer);
}

#[cfg(test)]
mod tests;
