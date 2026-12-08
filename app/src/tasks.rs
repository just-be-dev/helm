//! Tasks (docs/design/tasks.md): the "Tasks" section of an agent's pane, the task sheet, and the
//! sidebar's task counts. helmd stores the tasks; the app reads `task.list` and, for what the user
//! does here, calls `thread.start { taskId }` (Start) and `task.update { status: "cancelled" }`
//! (Cancel). helmd tells the agent about both. Planning, editing and reordering go through the
//! agent in chat.

use std::collections::{HashMap, HashSet};

use rune::{Color, El, ScrollSpec, Tx, col, el, row, text};
use rune_kit::{Button, ButtonVariant, ControlSize, Dialog, Kit};
use serde_json::json;

use crate::client::codes;
use crate::protocol::{TaskInfo, TaskListResult};
use crate::state::App;
use crate::ui;
use crate::view::{dot, one_line};

/// The groups of the section, in order, and the phases each holds (`TASK_GROUPS` in
/// src/protocol/tasks.ts).
pub const GROUPS: [(&str, &[&str]); 5] = [
    ("Needs attention", &["needs_input", "failed", "reported", "stopped"]),
    ("Running", &["running"]),
    ("Ready", &["ready"]),
    ("Blocked", &["blocked"]),
    ("Done", &["done", "cancelled"]),
];

/// helmd's `ErrorCode.NotImplemented`: a method with no handler.
const NOT_IMPLEMENTED: i64 = -32000;

/// The longest title the sheet's heading shows before cutting it.
const SHEET_TITLE_MAX: usize = 48;

/// Done and cancelled tasks shown before "Show all".
pub const DONE_SHOWN: usize = 10;

#[derive(Default)]
pub struct Tasks {
    /// Per agent, the last answer of `task.list` (done tasks included). Absent: not loaded yet,
    /// or a helmd from before tasks (the pane then shows the digest's "In progress").
    pub by_agent: HashMap<String, Vec<TaskInfo>>,
    loading: HashSet<String>,
    again: HashSet<String>,
    /// Agents whose Done group shows every task, not the last ten.
    pub show_done: HashSet<String>,
    /// The task sheet, while open.
    pub sheet: Option<Sheet>,
    /// Tasks with a Start or Cancel in flight.
    pub busy: HashSet<String>,
    /// The last Start or Cancel that failed: task id and why.
    pub error: Option<(String, String)>,
}

/// The open task sheet.
#[derive(Clone, Debug, Default)]
pub struct Sheet {
    pub agent_id: String,
    pub task_id: String,
    /// Cancel was pressed once; the second press cancels.
    pub confirm_cancel: bool,
}

impl App {
    /// Ask helmd for an agent's tasks (a burst of events costs one more read).
    pub fn load_tasks(&mut self, agent_id: &str) {
        if !self.tasks.loading.insert(agent_id.to_string()) {
            self.tasks.again.insert(agent_id.to_string());
            return;
        }
        let id = agent_id.to_string();
        let Some(client) = &self.client else {
            self.tasks.loading.remove(&id);
            return;
        };
        client.call("task.list", json!({ "agentId": id, "includeDone": true }), move |s: &mut App, _, reply| {
            s.tasks.loading.remove(&id);
            match reply {
                Ok(v) => {
                    let got: TaskListResult = serde_json::from_value(v).unwrap_or_default();
                    s.tasks.by_agent.insert(id.clone(), got.tasks);
                }
                // A helmd from before tasks: the section stays hidden.
                Err(e) if e.code == codes::METHOD_NOT_FOUND || e.code == NOT_IMPLEMENTED => {
                    s.tasks.by_agent.remove(&id);
                }
                Err(_) => {}
            }
            if s.tasks.again.remove(&id) {
                s.load_tasks(&id);
            }
        });
    }

    pub fn task(&self, agent_id: &str, task_id: &str) -> Option<&TaskInfo> {
        self.tasks.by_agent.get(agent_id)?.iter().find(|t| t.task.id == task_id)
    }

    pub fn open_task(&mut self, agent_id: &str, task_id: &str) {
        self.tasks.error = None;
        self.tasks.sheet = Some(Sheet { agent_id: agent_id.to_string(), task_id: task_id.to_string(), confirm_cancel: false });
    }

    pub fn close_task(&mut self) {
        self.tasks.sheet = None;
        self.tasks.error = None;
    }

    /// Start a task as a thread (`force`: although a blocker is not done) and open the thread.
    pub fn start_task(&mut self, agent_id: &str, task_id: &str, force: bool) {
        if !self.tasks.busy.insert(task_id.to_string()) {
            return;
        }
        self.tasks.error = None;
        let (cid, tid) = (agent_id.to_string(), task_id.to_string());
        let params = json!({ "agentId": cid, "taskId": tid, "force": force });
        let Some(client) = &self.client else {
            self.tasks.busy.remove(&tid);
            self.tasks.error = Some((tid, "not connected to helmd".into()));
            return;
        };
        client.call("thread.start", params, move |s: &mut App, _, reply| {
            s.tasks.busy.remove(&tid);
            match reply {
                Ok(_) => {
                    s.tasks.sheet = None;
                    // On the board the card moves to Running instead (`O` opens the thread).
                    if !s.is_board_open() {
                        s.open_thread(&tid);
                    }
                }
                Err(e) => s.tasks.error = Some((tid.clone(), e.message)),
            }
            s.load_tasks(&cid);
            s.refresh_status();
        });
    }

    /// Cancel a task; one that runs has its thread stopped and archived by helmd.
    pub fn cancel_task(&mut self, agent_id: &str, task_id: &str) {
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
        client.call("task.update", json!({ "taskId": tid, "status": "cancelled" }), move |s: &mut App, _, reply| {
            s.tasks.busy.remove(&tid);
            match reply {
                Ok(_) => s.tasks.sheet = None,
                Err(e) => s.tasks.error = Some((tid.clone(), e.message)),
            }
            s.load_tasks(&cid);
            s.refresh_status();
        });
    }
}

/// The number in `helm-34` (tasks sort by it: the order they were made in).
pub fn number(id: &str) -> u64 {
    id.rsplit('-').next().and_then(|n| n.parse().ok()).unwrap_or(u64::MAX)
}

/// The phase for people: "needs input".
pub fn phase_label(phase: &str) -> String {
    phase.replace('_', " ")
}

pub fn phase_color(k: &Kit, phase: &str) -> Color {
    match phase {
        "needs_input" => k.c.warning.icon,
        "failed" => k.c.danger.icon,
        "reported" | "done" => k.c.success.icon,
        "running" => k.c.text_accent,
        "ready" => k.c.text_muted,
        _ => k.c.text_faint,
    }
}

/// Whether a task has a thread to open (it started).
pub fn started(t: &TaskInfo) -> bool {
    t.task.status == "active" || t.task.started_at.is_some() || t.thread.is_some()
}

/// One group's tasks in display order, each with its depth under a `parent` in the same group.
/// Done tasks come newest first; the others in the order they were made.
pub fn ordered<'a>(tasks: &'a [TaskInfo], phases: &[&str]) -> Vec<(&'a TaskInfo, usize)> {
    let mut rows: Vec<&TaskInfo> = tasks.iter().filter(|t| phases.contains(&t.phase.as_str())).collect();
    if phases.contains(&"done") {
        rows.sort_by(|a, b| {
            let (ae, be) = (a.task.ended_at.as_deref().unwrap_or(""), b.task.ended_at.as_deref().unwrap_or(""));
            be.cmp(ae).then_with(|| number(&b.task.id).cmp(&number(&a.task.id)))
        });
        return rows.into_iter().map(|t| (t, 0)).collect();
    }
    rows.sort_by_key(|t| number(&t.task.id));
    let ids: HashSet<&str> = rows.iter().map(|t| t.task.id.as_str()).collect();
    let mut out = Vec::with_capacity(rows.len());
    let mut seen = HashSet::new();
    fn visit<'a>(t: &'a TaskInfo, depth: usize, rows: &[&'a TaskInfo], seen: &mut HashSet<String>, out: &mut Vec<(&'a TaskInfo, usize)>) {
        if !seen.insert(t.task.id.clone()) {
            return;
        }
        out.push((t, depth));
        for child in rows.iter().filter(|c| c.task.parent.as_deref() == Some(t.task.id.as_str())) {
            visit(child, depth + 1, rows, seen, out);
        }
    }
    for t in &rows {
        let root = t.task.parent.as_deref().is_none_or(|p| !ids.contains(p));
        if root {
            visit(t, 0, &rows, &mut seen, &mut out);
        }
    }
    // A parent loop (helmd refuses them; belt and braces): the rest at the top level.
    for t in &rows {
        if !seen.contains(&t.task.id) {
            visit(t, 0, &rows, &mut seen, &mut out);
        }
    }
    out
}

/// The sidebar's count line: "2 running · 1 to check · 3 ready · 4 blocked" (None without open tasks).
pub fn counts_line(counts: &std::collections::BTreeMap<String, u32>) -> Option<String> {
    let n = |phases: &[&str]| phases.iter().map(|p| counts.get(*p).copied().unwrap_or(0)).sum::<u32>();
    let parts: Vec<String> = [
        (n(&["running"]), "running"),
        (n(&["needs_input", "failed", "reported", "stopped"]), "to check"),
        (n(&["ready"]), "ready"),
        (n(&["blocked"]), "blocked"),
    ]
    .into_iter()
    .filter(|(c, _)| *c > 0)
    .map(|(c, what)| format!("{c} {what}"))
    .collect();
    (!parts.is_empty()).then(|| parts.join(" · "))
}

fn label(k: &Kit, t: &str) -> El {
    ui::line(text(t.to_string()).font(k.ty.small_medium).color(k.c.text_faint))
}

fn row_key(id: &str) -> String {
    format!("task-{id}")
}

/// A task id chip with its phase dot: a click scrolls to that task's row (or opens its sheet when
/// `sheet` is set).
fn id_chip(s: &App, k: &Kit, agent_id: &str, owner: &str, id: &str, sheet: bool) -> El {
    let phase = s.task(agent_id, id).map_or("", |t| t.phase.as_str());
    let title = s.task(agent_id, id).map_or_else(String::new, |t| t.task.title.clone());
    let (cid, tid) = (agent_id.to_string(), id.to_string());
    row()
        .key(format!("task-chip-{owner}-{id}"))
        .role("button")
        .label(format!("Task {id} {title}"))
        .help(if title.is_empty() { format!("{id} · {}", phase_label(phase)) } else { format!("{id} · {} · {title}", phase_label(phase)) })
        .focusable(true)
        .cursor(rune::Cursor::Pointer)
        .gap(4.0)
        .center_y()
        .px(5.0)
        .py(1.0)
        .radius(4.0)
        .border(1.0, k.c.border_weak)
        .hover_fill(k.c.surface_raised_hover)
        .on_press_tx(move |s: &mut App, tx: &mut Tx| {
            if sheet || s.task(&cid, &tid).is_none() {
                s.open_task(&cid, &tid);
            } else {
                s.tasks.sheet = None;
                tx.scroll_into_view(row_key(&tid));
            }
        })
        .child(dot(phase_color(k, phase)))
        .child(text(id.to_string()).font(k.ty.small.mono()).color(k.c.text_muted))
}

fn task_row(s: &App, k: &Kit, agent_id: &str, t: &TaskInfo, depth: usize) -> El {
    let task = &t.task;
    let (cid, tid) = (agent_id.to_string(), task.id.clone());
    let open_thread = started(t);
    let mut title = row()
        .w_full()
        .gap(8.0)
        .center_y()
        .child(dot(phase_color(k, &t.phase)))
        .child(
            ui::line(text(task.title.clone()).font(k.ty.ui_medium).color(if t.phase == "cancelled" { k.c.text_faint } else { k.c.text_base }))
                .grow(1.0),
        )
        .child(ui::line(text(phase_label(&t.phase)).font(k.ty.small).color(phase_color(k, &t.phase))));
    if t.phase == "ready" {
        let (cid2, tid2) = (cid.clone(), tid.clone());
        let busy = s.tasks.busy.contains(&task.id);
        title = title.child(
            Button::new(if busy { "Starting…" } else { "Start" })
                .variant(ButtonVariant::Outline)
                .control_size(ControlSize::Small)
                .help(format!("Start {} as a thread", task.id))
                .disabled(busy || !s.connected())
                .on_press(move |s: &mut App| s.start_task(&cid2, &tid2, false))
                .build(k)
                .key(format!("task-start-{}", task.id)),
        );
    }
    let mut meta = row().w_full().gap(6.0).center_y().flex_wrap().child(id_chip(s, k, agent_id, &task.id, &task.id, true));
    if let Some(kind) = &task.kind {
        meta = meta.child(ui::line(text(kind.clone()).font(k.ty.small).color(k.c.text_faint)));
    }
    if let Some(effort) = task.effort() {
        meta = meta.child(ui::line(text(effort).font(k.ty.small).color(k.c.text_faint)).max_w(260.0));
    }
    if !t.waiting_on.is_empty() {
        meta = meta.child(text("after").font(k.ty.small).color(k.c.text_faint));
        for b in &t.waiting_on {
            meta = meta.child(id_chip(s, k, agent_id, &task.id, b, false));
        }
    }
    if let Some(branch) = t.thread.as_ref().and_then(|th| th.branch.clone()) {
        meta = meta.child(ui::line(text(branch).font(k.ty.small.mono()).color(k.c.text_faint)).max_w(260.0));
    }
    if !t.dependents.is_empty() && !matches!(t.phase.as_str(), "done" | "cancelled") {
        let n = t.dependents.len();
        meta = meta.child(ui::line(text(format!("{n} waiting on it")).font(k.ty.small).color(k.c.text_faint)));
    }
    // A finished task's line is its outcome (the agent's done line); an open one's, what its
    // thread waits for or why it failed.
    let ended = matches!(t.phase.as_str(), "done" | "cancelled");
    let outcome = task.outcome.clone().filter(|o| !o.trim().is_empty());
    let live = t.thread.as_ref().and_then(|th| th.needs.clone().or_else(|| th.error.clone())).filter(|s| !s.trim().is_empty());
    let sub = if ended { outcome.or(live) } else { live.or(outcome) };
    let what = if open_thread { format!("Open thread {}", task.title) } else { format!("Open task {}", task.title) };
    let mut c = col()
        .key(row_key(&task.id))
        .role("button")
        .label(what)
        .focusable(true)
        .w_full()
        .gap(4.0)
        .px(10.0)
        .py(7.0)
        .ml(16.0 * depth.min(3) as f32)
        .shrink()
        .radius(8.0)
        .fill(if s.thread.as_ref().is_some_and(|o| o.id == task.id) { k.c.surface_raised_hover } else { k.c.surface_raised_base })
        .hover_fill(k.c.surface_raised_hover)
        .border(1.0, k.c.border_weak)
        .on_press(move |s: &mut App| {
            if open_thread {
                s.open_thread(&tid);
            } else {
                s.open_task(&cid, &tid);
            }
        })
        .child(title)
        .child(meta);
    if let Some(sub) = sub {
        c = c.child(ui::line(text(one_line(&sub, 200)).font(k.ty.small).color(k.c.text_muted)));
    }
    if let Some((id, err)) = &s.tasks.error
        && id == &task.id
        && s.tasks.sheet.is_none()
    {
        c = c.child(ui::para(text(err.clone()).font(k.ty.small).color(k.c.danger.icon)));
    }
    c
}

/// The "Tasks" section of an agent's pane; None until `task.list` answered (or on an older helmd).
pub fn section(s: &App, k: &Kit, agent_id: &str) -> Option<El> {
    let tasks = s.tasks.by_agent.get(agent_id)?;
    let open = tasks.iter().filter(|t| !matches!(t.phase.as_str(), "done" | "cancelled")).count();
    // List | Board: the board fills the window (`board.rs`); this list stays the pane's view.
    let head = row().w_full().gap(8.0).center_y().child(label(k, &format!("Tasks ({open} open)")).grow(1.0)).child(crate::board::view_toggle(
        k,
        agent_id,
        false,
        "tasks-view",
    ));
    let mut c = col().key("tasks").w_full().gap(10.0).child(head);
    if tasks.is_empty() {
        return Some(c.child(ui::para(
            text("No tasks yet. Ask the agent to plan larger work as tasks; they show here before they start.").font(k.ty.ui).color(k.c.text_faint),
        )));
    }
    for (title, phases) in GROUPS {
        let rows = ordered(tasks, phases);
        if rows.is_empty() {
            continue;
        }
        let done = phases.contains(&"done");
        let all = s.tasks.show_done.contains(agent_id);
        let shown = if done && !all { rows.len().min(DONE_SHOWN) } else { rows.len() };
        let mut g = col()
            .key(format!("tasks-{}", title.to_lowercase().replace(' ', "-")))
            .w_full()
            .gap(6.0)
            .child(label(k, &format!("{title} ({})", rows.len())));
        for (t, depth) in rows.iter().take(shown) {
            g = g.child(task_row(s, k, agent_id, t, *depth));
        }
        if done && rows.len() > DONE_SHOWN {
            let cid = agent_id.to_string();
            g = g.child(
                Button::new(if all { "Show fewer".to_string() } else { format!("Show all {}", rows.len()) })
                    .variant(ButtonVariant::GhostMuted)
                    .control_size(ControlSize::Small)
                    .on_press(move |s: &mut App| {
                        if !s.tasks.show_done.remove(&cid) {
                            s.tasks.show_done.insert(cid.clone());
                        }
                    })
                    .build(k)
                    .key("tasks-done-toggle"),
            );
        }
        c = c.child(g);
    }
    Some(c)
}

/// The task sheet: brief, dependencies both ways, and Start / Cancel / Open thread.
pub fn sheet(s: &App, k: &Kit, layer: &mut Vec<El>) {
    let Some(sheet) = &s.tasks.sheet else { return };
    let Some(t) = s.task(&sheet.agent_id, &sheet.task_id) else {
        Dialog::new("task-sheet", sheet.task_id.clone())
            .open(true)
            .fit()
            .width(440.0)
            .description("This task is not in the list any more.")
            .on_close(|s: &mut App| s.close_task())
            .build(k, layer);
        return;
    };
    let task = &t.task;
    let cid = sheet.agent_id.clone();
    // A dialog's title does not wrap: a long one is cut there and given in full here.
    let heading = one_line(&task.title, SHEET_TITLE_MAX);
    let mut body = col().gap(10.0).w_full().px(16.0).pb(16.0).shrink();
    if heading != task.title {
        body = body.child(ui::para(text(task.title.clone()).font(k.ty.body_medium).color(k.c.text_strong).selectable(true)));
    }
    body = body.child(
        col()
            .key("task-brief")
            .w_full()
            .max_h(320.0)
            .scroll(ScrollSpec { stick_bottom: false })
            .scroll_edge_fade(10.0)
            .padding(10.0)
            .radius(8.0)
            .fill(k.c.surface_raised_base)
            .border(1.0, k.c.border_weak)
            .child(ui::para(text(task.brief.clone()).font(k.ty.ui).color(k.c.text_base).selectable(true))),
    );
    let deps = |title: &str, ids: &[String], key: &str| -> Option<El> {
        if ids.is_empty() {
            return None;
        }
        let mut r =
            row().key(key.to_string()).w_full().gap(6.0).center_y().flex_wrap().child(text(title.to_string()).font(k.ty.small).color(k.c.text_faint));
        for id in ids {
            r = r.child(id_chip(s, k, &cid, &format!("sheet-{key}"), id, true));
        }
        Some(r)
    };
    if let Some(r) = deps("Blocked by", &task.blocked_by, "task-blocked-by") {
        body = body.child(r);
    }
    if let Some(r) = deps("Blocks", &t.dependents, "task-blocks") {
        body = body.child(r);
    }
    if let Some(parent) = &task.parent
        && let Some(r) = deps("Part of", std::slice::from_ref(parent), "task-parent")
    {
        body = body.child(r);
    }
    if let Some(outcome) = task.outcome.as_ref().filter(|o| !o.trim().is_empty()) {
        body = body.child(ui::para(text(format!("Outcome: {outcome}")).font(k.ty.small).color(k.c.text_muted)));
    }
    if t.phase == "blocked" {
        body = body.child(ui::para(
            text(format!("Waiting on {}. It becomes ready when they are done.", t.waiting_on.join(", "))).font(k.ty.small).color(k.c.text_muted),
        ));
    }
    if let Some((id, err)) = &s.tasks.error
        && id == &task.id
    {
        body = body.child(ui::para(text(err.clone()).font(k.ty.small).color(k.c.danger.icon)).key("task-error"));
    }
    let busy = s.tasks.busy.contains(&task.id);
    let mut actions = row().w_full().gap(8.0).center_y().flex_wrap();
    if started(t) {
        let tid = task.id.clone();
        actions = actions.child(
            Button::new("Open thread")
                .variant(ButtonVariant::GhostMuted)
                .control_size(ControlSize::Small)
                .on_press(move |s: &mut App| {
                    s.tasks.sheet = None;
                    s.open_thread(&tid);
                })
                .build(k)
                .key("task-open-thread"),
        );
    }
    if matches!(task.status.as_str(), "pending" | "active") {
        let (c2, t2) = (cid.clone(), task.id.clone());
        let confirm = sheet.confirm_cancel;
        let what = if task.status == "active" { format!("Cancel {} and stop its thread", task.id) } else { format!("Cancel {}", task.id) };
        actions = actions.child(
            Button::new(if confirm { format!("{what}?") } else { "Cancel task".to_string() })
                .variant(if confirm { ButtonVariant::Danger } else { ButtonVariant::GhostMuted })
                .control_size(ControlSize::Small)
                .help("The agent is told.")
                .disabled(busy || !s.connected())
                .on_press(move |s: &mut App| {
                    if confirm {
                        s.cancel_task(&c2, &t2);
                    } else if let Some(sh) = s.tasks.sheet.as_mut() {
                        sh.confirm_cancel = true;
                    }
                })
                .build(k)
                .key("task-cancel"),
        );
    }
    actions = actions.child(el().grow(1.0));
    // Accept (a reported task): the board's confirmation, then `task.update done` (`board.rs`).
    if t.phase == "reported" && s.is_board_open() {
        let t2 = task.id.clone();
        actions = actions.child(
            Button::new("Accept…")
                .variant(ButtonVariant::Submit)
                .control_size(ControlSize::Small)
                .help("Mark it done; asks first. It does not merge.")
                .disabled(busy || !s.connected())
                .on_press(move |s: &mut App| {
                    s.tasks.sheet = None;
                    s.board_confirm(crate::board::ConfirmKind::Accept, &t2);
                })
                .build(k)
                .key("task-accept"),
        );
    }
    if task.status == "pending" {
        let (c2, t2) = (cid.clone(), task.id.clone());
        let force = t.phase == "blocked";
        let label = match (busy, force) {
            (true, _) => "Starting…",
            (false, true) => "Start anyway",
            (false, false) => "Start",
        };
        actions = actions.child(
            Button::new(label)
                .variant(if force { ButtonVariant::Outline } else { ButtonVariant::Submit })
                .control_size(ControlSize::Small)
                .help(if force { "Start before its blockers are done; the agent is told." } else { "Start it as a thread; the agent is told." })
                .disabled(busy || !s.connected())
                .on_press(move |s: &mut App| s.start_task(&c2, &t2, force))
                .build(k)
                .key("task-start"),
        );
    }
    body = body.child(actions);
    let mut desc = vec![task.id.clone(), phase_label(&t.phase)];
    if let Some(kind) = &task.kind {
        desc.push(kind.clone());
    }
    if let Some(effort) = task.effort() {
        desc.push(effort);
    }
    if let Some(run) = &task.run {
        desc.push(format!("ran on {}, {} turns, ${:.2}", run.model.short(), run.turns, run.cost_usd));
    }
    if task.created_by == "user" || task.created_by == "migration" {
        desc.push(if task.created_by == "user" { "added by you".into() } else { "from a thread before tasks".into() });
    }
    Dialog::new("task-sheet", heading)
        .open(true)
        .fit()
        .width(560.0)
        .description(desc.join(" · "))
        .child(body)
        .on_close(|s: &mut App| s.close_task())
        .build(k, layer);
}

#[cfg(test)]
mod tests {
    use super::*;

    fn info(id: &str, phase: &str, parent: Option<&str>, ended: Option<&str>) -> TaskInfo {
        serde_json::from_value(json!({
            "task": { "id": id, "agentId": "c", "title": id, "brief": "", "status": "pending", "blockedBy": [],
                      "parent": parent, "endedAt": ended, "createdBy": "agent", "createdAt": "", "updatedAt": "" },
            "phase": phase, "waitingOn": [], "dependents": []
        }))
        .unwrap()
    }

    #[test]
    fn orders_by_number_with_children_under_their_parent() {
        let tasks = vec![
            info("c-12", "ready", None, None),
            info("c-3", "ready", Some("c-12"), None),
            info("c-9", "ready", None, None),
            info("c-10", "ready", Some("c-3"), None),
            info("c-11", "blocked", None, None),
        ];
        let got: Vec<(String, usize)> = ordered(&tasks, &["ready"]).into_iter().map(|(t, d)| (t.task.id.clone(), d)).collect();
        assert_eq!(got, vec![("c-9".into(), 0), ("c-12".into(), 0), ("c-3".into(), 1), ("c-10".into(), 2)]);
    }

    #[test]
    fn a_parent_in_another_group_does_not_hide_the_child() {
        let tasks = vec![info("c-1", "running", None, None), info("c-2", "ready", Some("c-1"), None)];
        let got: Vec<&str> = ordered(&tasks, &["ready"]).iter().map(|(t, _)| t.task.id.as_str()).collect();
        assert_eq!(got, vec!["c-2"]);
    }

    #[test]
    fn a_parent_loop_still_shows_every_task() {
        let tasks = vec![info("c-1", "ready", Some("c-2"), None), info("c-2", "ready", Some("c-1"), None)];
        assert_eq!(ordered(&tasks, &["ready"]).len(), 2);
    }

    #[test]
    fn done_tasks_come_newest_first() {
        let tasks = vec![
            info("c-1", "done", None, Some("2026-01-01T00:00:00Z")),
            info("c-2", "cancelled", None, Some("2026-03-01T00:00:00Z")),
            info("c-3", "done", None, Some("2026-02-01T00:00:00Z")),
        ];
        let got: Vec<&str> = ordered(&tasks, &["done", "cancelled"]).iter().map(|(t, _)| t.task.id.as_str()).collect();
        assert_eq!(got, vec!["c-2", "c-3", "c-1"]);
    }

    #[test]
    fn counts_line_names_what_is_open() {
        let counts: std::collections::BTreeMap<String, u32> =
            [("running", 2), ("reported", 1), ("needs_input", 1), ("blocked", 4)].into_iter().map(|(k, v)| (k.to_string(), v)).collect();
        assert_eq!(counts_line(&counts).as_deref(), Some("2 running · 2 to check · 4 blocked"));
        assert_eq!(counts_line(&Default::default()), None);
    }

    #[test]
    fn numbers_sort_tasks() {
        assert!(number("helm-9") < number("helm-10"));
        assert_eq!(number("odd"), u64::MAX);
    }
}
