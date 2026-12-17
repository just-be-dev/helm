//! Tasks (docs/design/tasks.md): the "Tasks" section of an agent's pane, the task sheet, and the
//! sidebar's task counts. helmd stores the tasks; the app reads `task.list` and, for what the user
//! does here, calls `thread.start { taskId }` (Start) and `task.update` with `status`
//! "cancelled" (Cancel), "done" and an optional outcome (Mark done) or "pending" (Reopen, only for
//! a task that never ran: helmd refuses it for one with a thread). helmd tells the agent about
//! each. Planning, editing and reordering go through the agent in chat.

use std::collections::{HashMap, HashSet};

use rune::{Color, El, ScrollSpec, TextEdit, Tx, col, el, row, text};
use rune_kit::{Button, ButtonVariant, ControlSize, Dialog, Kit, TextInput};
use serde_json::json;

use crate::client::codes;
use crate::protocol::{Artifact, TaskInfo, TaskListResult};
use crate::state::App;
use crate::ui;
use crate::view::{dot, one_line};

/// The groups of the section, in order, and the phases each holds (`TASK_GROUPS` in
/// src/protocol/tasks.ts).
pub const GROUPS: [(&str, &[&str]); 5] = [
    ("Needs attention", &["needs_input", "failed", "delivered", "reported", "stopped"]),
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

/// The longest outcome "Mark done" suggests from the thread's last reply (helmd takes 300).
const OUTCOME_SUGGEST_MAX: usize = 200;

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
    /// The last Start, Cancel, Mark done or Reopen that failed: task id and why.
    pub error: Option<(String, String)>,
    /// The open "Mark done" form: agent id and task id (under its row, or in its sheet).
    pub done: Option<(String, String)>,
    /// The form's outcome line (optional; prefilled from the thread's last reply).
    pub outcome: TextEdit,
    /// The open "Request changes" field of a delivered task: agent id and task id.
    pub changes: Option<(String, String)>,
    /// What the user asks to change.
    pub changes_text: TextEdit,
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
        if let Some(sh) = &self.tasks.sheet
            && self.tasks.done.as_ref().is_some_and(|(_, id)| id == &sh.task_id)
        {
            self.close_done();
        }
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
                    s.open_thread(&tid);
                }
                Err(e) => s.tasks.error = Some((tid.clone(), e.message)),
            }
            s.load_tasks(&cid);
            s.refresh_status();
        });
    }

    /// Open the "Mark done" form for a task, its outcome prefilled, selected and focused (so
    /// Return accepts it and typing replaces it).
    pub fn open_done(&mut self, agent_id: &str, task_id: &str) {
        self.tasks.error = None;
        self.tasks.done = Some((agent_id.to_string(), task_id.to_string()));
        let mut outcome = TextEdit::new(suggested_outcome(self, agent_id, task_id));
        outcome.set_selection(0, outcome.text.len());
        outcome.focused = true;
        self.tasks.outcome = outcome;
    }

    pub fn close_done(&mut self) {
        self.tasks.done = None;
        self.tasks.outcome = TextEdit::default();
    }

    /// Mark the form's task done with its outcome (none when empty). helmd archives its thread
    /// (keeping the worktree), unblocks what waited on it and tells the agent.
    pub fn mark_done(&mut self) {
        let Some((cid, tid)) = self.tasks.done.clone() else { return };
        if !self.tasks.busy.insert(tid.clone()) {
            return;
        }
        self.tasks.error = None;
        let mut params = json!({ "taskId": tid, "status": "done" });
        let outcome = self.tasks.outcome.text.trim();
        if !outcome.is_empty() {
            params["outcome"] = json!(one_line(outcome, 300));
        }
        self.call("task.update", params, move |s: &mut App, _, reply| {
            s.tasks.busy.remove(&tid);
            match reply {
                Ok(_) => {
                    if s.tasks.done.as_ref().is_some_and(|(_, t)| t == &tid) {
                        s.close_done();
                    }
                    if s.tasks.sheet.as_ref().is_some_and(|sh| sh.task_id == tid) {
                        s.tasks.sheet = None;
                    }
                }
                Err(e) => s.tasks.error = Some((tid.clone(), e.message)),
            }
            s.load_tasks(&cid);
            s.refresh_status();
        });
    }

    /// Reopen a done task (`task.reopen`: active again, its agent told) or a cancelled one that
    /// never ran (back to pending).
    pub fn reopen_task(&mut self, agent_id: &str, task_id: &str) {
        if !self.tasks.busy.insert(task_id.to_string()) {
            return;
        }
        self.tasks.error = None;
        let (cid, tid) = (agent_id.to_string(), task_id.to_string());
        let done = self.task(agent_id, task_id).is_some_and(|t| t.task.status == "done");
        let (method, params) =
            if done { ("task.reopen", json!({ "taskId": tid })) } else { ("task.update", json!({ "taskId": tid, "status": "pending" })) };
        self.call(method, params, move |s: &mut App, _, reply| {
            s.tasks.busy.remove(&tid);
            if let Err(e) = reply {
                s.tasks.error = Some((tid.clone(), e.message));
            }
            s.load_tasks(&cid);
            s.refresh_status();
        });
    }

    /// Accept a delivered task: it becomes done with the agent's outcome.
    pub fn accept_task(&mut self, agent_id: &str, task_id: &str) {
        if !self.tasks.busy.insert(task_id.to_string()) {
            return;
        }
        self.tasks.error = None;
        let (cid, tid) = (agent_id.to_string(), task_id.to_string());
        self.call("task.accept", json!({ "taskId": tid }), move |s: &mut App, _, reply| {
            s.tasks.busy.remove(&tid);
            if let Err(e) = reply {
                s.tasks.error = Some((tid.clone(), e.message));
            }
            s.load_tasks(&cid);
            s.refresh_status();
        });
    }

    /// Open the inline "Request changes" field under a delivered task.
    pub fn open_changes(&mut self, agent_id: &str, task_id: &str) {
        self.tasks.error = None;
        self.tasks.changes = Some((agent_id.to_string(), task_id.to_string()));
        self.tasks.changes_text = TextEdit::default();
        self.tasks.changes_text.focused = true;
    }

    pub fn close_changes(&mut self) {
        self.tasks.changes = None;
        self.tasks.changes_text = TextEdit::default();
    }

    /// Send the field's text to the agent: the task goes back to active.
    pub fn send_changes(&mut self) {
        let Some((cid, tid)) = self.tasks.changes.clone() else { return };
        let text = self.tasks.changes_text.text.trim().to_string();
        if text.is_empty() || !self.tasks.busy.insert(tid.clone()) {
            return;
        }
        self.tasks.error = None;
        self.call("task.requestChanges", json!({ "taskId": tid, "text": text }), move |s: &mut App, _, reply| {
            s.tasks.busy.remove(&tid);
            match reply {
                Ok(_) => {
                    if s.tasks.changes.as_ref().is_some_and(|(_, t)| t == &tid) {
                        s.close_changes();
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
    match phase {
        "delivered" => "waiting for you to accept".to_string(),
        _ => phase.replace('_', " "),
    }
}

pub fn phase_color(k: &Kit, phase: &str) -> Color {
    match phase {
        "needs_input" | "delivered" => k.c.warning.icon,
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

/// Whether "Mark done" is offered: an open task (pending ones only in the sheet).
pub fn can_mark_done(t: &TaskInfo) -> bool {
    matches!(t.task.status.as_str(), "pending" | "active")
}

/// Whether "Reopen" is offered: any done task (`task.reopen`), or a cancelled one that never ran
/// (helmd refuses to put one with a thread back to pending; a follow-up task is planned instead).
pub fn can_reopen(t: &TaskInfo) -> bool {
    t.task.status == "done" || (t.task.status == "cancelled" && !started(t))
}

/// The outcome "Mark done" suggests: the first line of the task's thread's last reply.
pub fn suggested_outcome(s: &App, agent_id: &str, task_id: &str) -> String {
    s.agents
        .get(agent_id)
        .and_then(|d| d.work_threads.iter().find(|t| t.id == task_id))
        .and_then(|t| t.last_reply.as_deref())
        .and_then(|r| r.lines().map(|l| l.trim().trim_start_matches(['#', '*', '-', '>', ' '])).find(|l| !l.is_empty()))
        .map(|l| one_line(l, OUTCOME_SUGGEST_MAX))
        .unwrap_or_default()
}

/// The "Mark done" form: the outcome line, Cancel and Mark done ("Stop and mark done" for a
/// running task, whose thread helmd stops).
fn done_form(s: &App, k: &Kit, t: &TaskInfo, depth: usize) -> El {
    let busy = s.tasks.busy.contains(&t.task.id);
    let off = busy || !s.connected();
    let running = t.phase == "running";
    let mut c = col()
        .key("task-done-form")
        .w_full()
        .gap(8.0)
        .padding(10.0)
        .ml(16.0 * depth.min(3) as f32)
        .shrink()
        .radius(8.0)
        .border(1.0, k.c.border_weak)
        .child(
            TextInput::new(&s.tasks.outcome)
                .label(format!("Outcome of {}", t.task.id))
                .placeholder("Optional: one line for the done list".to_string())
                .width(None)
                .disabled(off)
                .on_edit(|s: &mut App| &mut s.tasks.outcome)
                .on_submit(|s: &mut App, _: &mut Tx| s.mark_done())
                .build(k)
                .key("task-done-outcome"),
        );
    if running {
        c = c.child(ui::para(
            text("It is still running: its thread is stopped and archived (the worktree stays).").font(k.ty.small).color(k.c.warning.icon),
        ));
    }
    c.child(
        row()
            .w_full()
            .gap(8.0)
            .center_y()
            .child(el().grow(1.0))
            .child(
                Button::new("Cancel")
                    .variant(ButtonVariant::GhostMuted)
                    .control_size(ControlSize::Small)
                    .on_press(|s: &mut App| s.close_done())
                    .build(k)
                    .key("task-done-cancel"),
            )
            .child(
                Button::new(match (busy, running) {
                    (true, _) => "Marking done…",
                    (false, true) => "Stop and mark done",
                    (false, false) => "Mark done",
                })
                .variant(if running { ButtonVariant::Danger } else { ButtonVariant::Submit })
                .control_size(ControlSize::Small)
                .help("Archives its thread, keeps its worktree, unblocks what waits on it. The agent is told.")
                .disabled(off)
                .on_press(|s: &mut App| s.mark_done())
                .build(k)
                .key("task-done-confirm"),
            ),
    )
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
        (n(&["needs_input", "failed", "delivered", "reported", "stopped"]), "to check"),
        (n(&["ready"]), "ready"),
        (n(&["blocked"]), "blocked"),
    ]
    .into_iter()
    .filter(|(c, _)| *c > 0)
    .map(|(c, what)| format!("{c} {what}"))
    .collect();
    (!parts.is_empty()).then(|| parts.join(" · "))
}

/// The delivered tasks of an agent whose artifact is `artifact_id` (the task shares its thread's id).
pub fn delivered_task_of<'a>(s: &'a App, agent_id: &str, a: &Artifact) -> Option<&'a TaskInfo> {
    s.tasks.by_agent.get(agent_id)?.iter().find(|t| t.phase == "delivered" && a.versions.iter().any(|v| v.thread_id == t.task.id))
}

/// The artifacts a task's thread published, by id.
pub fn task_artifacts<'a>(s: &'a App, agent_id: &str, task_id: &str) -> Vec<&'a Artifact> {
    let mut out: Vec<&Artifact> =
        s.artifacts.known.values().filter(|a| a.agent_id == agent_id && a.versions.iter().any(|v| v.thread_id == task_id)).collect();
    out.sort_by(|a, b| a.id.cmp(&b.id));
    out
}

/// One small link per artifact of a delivered task; a press opens it in the panel.
fn artifact_links(s: &App, k: &Kit, key: &str, agent_id: &str, task_id: &str) -> Vec<El> {
    task_artifacts(s, agent_id, task_id)
        .into_iter()
        .map(|a| {
            let url = format!("helm://artifact/{agent_id}/{}", a.id);
            Button::new(one_line(&a.title, 40))
                .variant(ButtonVariant::GhostMuted)
                .control_size(ControlSize::Small)
                .help(format!("Open {}", a.title))
                .on_press(move |s: &mut App| s.open_link_expanded(&url))
                .build(k)
                .shrink()
                .min_w(0.0)
                .key(format!("{key}-open-{}", a.id))
        })
        .collect()
}

/// Accept and "Request changes…" for a delivered task (an agent-pane row, an Admiral card, the
/// artifact panel; `key` keeps the three apart).
pub fn delivery_buttons(s: &App, k: &Kit, key: &str, agent_id: &str, task_id: &str) -> El {
    row().gap(6.0).center_y().children(delivery_button_list(s, k, key, agent_id, task_id))
}

/// [`delivery_buttons`] as separate buttons, for a wrapping row to lay out (each wraps on its own
/// when the row is narrow, instead of the pair overflowing).
fn delivery_button_list(s: &App, k: &Kit, key: &str, agent_id: &str, task_id: &str) -> Vec<El> {
    let busy = s.tasks.busy.contains(task_id);
    let (c1, t1, c2, t2) = (agent_id.to_string(), task_id.to_string(), agent_id.to_string(), task_id.to_string());
    vec![
        Button::new(if busy { "Accepting…" } else { "Accept" })
            .variant(ButtonVariant::Submit)
            .control_size(ControlSize::Small)
            .help("Accept the work: the task is done and the agent is told")
            .disabled(busy || !s.connected())
            .on_press(move |s: &mut App| s.accept_task(&c1, &t1))
            .build(k)
            .key(format!("{key}-accept")),
        Button::new("Request changes…")
            .variant(ButtonVariant::Outline)
            .control_size(ControlSize::Small)
            .help("Tell the agent what to change; the task goes back to active")
            .disabled(busy || !s.connected())
            .on_press(move |s: &mut App| s.open_changes(&c2, &t2))
            .build(k)
            .key(format!("{key}-changes")),
    ]
}

/// The inline field under a delivered task while "Request changes…" is open on it.
pub fn changes_form(s: &App, k: &Kit, key: &str, agent_id: &str, task_id: &str) -> Option<El> {
    if s.tasks.changes.as_ref() != Some(&(agent_id.to_string(), task_id.to_string())) {
        return None;
    }
    let busy = s.tasks.busy.contains(task_id);
    let empty = s.tasks.changes_text.text.trim().is_empty();
    let mut c = col().key(format!("{key}-changes-form")).w_full().gap(8.0).child(
        TextInput::new(&s.tasks.changes_text)
            .label(format!("What to change in {task_id}"))
            .placeholder("What should the agent change?".to_string())
            .width(None)
            .disabled(busy || !s.connected())
            .on_edit(|s: &mut App| &mut s.tasks.changes_text)
            .on_submit(|s: &mut App, _: &mut Tx| s.send_changes())
            .build(k)
            .key(format!("{key}-changes-text")),
    );
    if let Some((id, err)) = &s.tasks.error
        && id == task_id
    {
        c = c.child(ui::para(text(err.clone()).font(k.ty.small).color(k.c.danger.icon)));
    }
    Some(
        c.child(
            row()
                .w_full()
                .gap(8.0)
                .center_y()
                .child(el().grow(1.0))
                .child(
                    Button::new("Cancel")
                        .variant(ButtonVariant::GhostMuted)
                        .control_size(ControlSize::Small)
                        .on_press(|s: &mut App| s.close_changes())
                        .build(k)
                        .key(format!("{key}-changes-cancel")),
                )
                .child(
                    Button::new(if busy { "Sending…" } else { "Send" })
                        .variant(ButtonVariant::Submit)
                        .control_size(ControlSize::Small)
                        .disabled(busy || empty || !s.connected())
                        .on_press(|s: &mut App| s.send_changes())
                        .build(k)
                        .key(format!("{key}-changes-send")),
                ),
        ),
    )
}

/// The delivered tasks of every live agent, oldest first: `(agent id, agent name, task)`. They wait
/// for the user like a needs-you item and are rows of the tray (`feed::delivered_row`).
pub fn delivered_list(s: &App) -> Vec<(&str, &str, &TaskInfo)> {
    let Some(status) = &s.status else { return Vec::new() };
    let mut out = Vec::new();
    for agent in status.agents.iter().filter(|a| a.state != "archived" && a.task_counts.get("delivered").copied().unwrap_or(0) > 0) {
        let Some(tasks) = s.tasks.by_agent.get(&agent.agent_id) else { continue };
        out.extend(
            tasks
                .iter()
                .filter(|t| t.phase == "delivered" && !delivered_covered(s, &agent.agent_id, t))
                .map(|t| (agent.agent_id.as_str(), agent.name.as_str(), t)),
        );
    }
    out.sort_by(|a, b| a.2.task.updated_at.cmp(&b.2.task.updated_at));
    out
}

/// Whether the user was asked about a delivered task elsewhere, so it has no row of its own: helmd
/// marked the task (`coveredByNeedsYou`, kept after the item resolved and across restarts), or a
/// needs-you item of the agent asks about it now: one on the same thread
/// (the task shares its thread's id) or one linking to an artifact the task published
/// (a design doc's open-decisions item). Parked and answered-but-unresolved items count: the user
/// has been asked, or has answered and the agent is acting. A delivered task so covered has no
/// row of its own, so the same work never shows twice.
pub fn delivered_covered(s: &App, agent_id: &str, t: &TaskInfo) -> bool {
    if t.task.covered_by_needs_you {
        return true;
    }
    let Some(digest) = s.agent_digests().iter().find(|c| c.agent_id == agent_id) else { return false };
    let id = t.task.id.as_str();
    let links: Vec<String> = task_artifacts(s, agent_id, id).iter().map(|a| format!("helm://artifact/{agent_id}/{}", a.id)).collect();
    digest.digest.needs_you.iter().filter(|i| crate::needs::listed(i)).any(|i| {
        i.thread_id.as_deref() == Some(id)
            || i.source.as_ref().is_some_and(|src| src.thread_id == id)
            || i.link.as_deref().is_some_and(|l| {
                let l = l.split(['?', '#']).next().unwrap_or(l);
                links.iter().any(|u| u == l)
            })
    })
}

/// How many delivered tasks of an agent get their own row ([`delivered_list`]); the digest's raw
/// count while its tasks are not loaded yet.
pub fn delivered_shown(s: &App, agent_id: &str, counted: usize) -> usize {
    match s.tasks.by_agent.get(agent_id) {
        Some(l) if counted > 0 => l.iter().filter(|t| t.phase == "delivered" && !delivered_covered(s, agent_id, t)).count(),
        _ => counted,
    }
}

/// The URL of what a delivered task published (its first artifact), if anything.
pub fn delivered_url(s: &App, agent_id: &str, task_id: &str) -> Option<String> {
    task_artifacts(s, agent_id, task_id).first().map(|a| format!("helm://artifact/{agent_id}/{}", a.id))
}

/// Accept and Request changes… as separate buttons, for a wrapping row.
pub fn delivery_list(s: &App, k: &Kit, key: &str, agent_id: &str, task_id: &str) -> Vec<El> {
    delivery_button_list(s, k, key, agent_id, task_id)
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
        .on_press(move |s: &mut App, tx: &mut Tx| {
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
                .help(format!("Start {} as a crew thread", task.id))
                .disabled(busy || !s.connected())
                .on_press(move |s: &mut App| s.start_task(&cid2, &tid2, false))
                .build(k)
                .key(format!("task-start-{}", task.id)),
        );
    }
    if t.phase == "delivered" {
        title = title.flex_wrap().children(delivery_button_list(s, k, &format!("task-{}", task.id), agent_id, &task.id));
    }
    let form_open = s.tasks.done.as_ref().is_some_and(|(_, id)| id == &task.id);
    if task.status == "active" && !form_open {
        let (cid2, tid2) = (cid.clone(), tid.clone());
        title = title.child(
            Button::new("Mark done")
                .variant(if t.phase == "running" { ButtonVariant::GhostMuted } else { ButtonVariant::Outline })
                .control_size(ControlSize::Small)
                .help(format!("Accept {} as done; the agent is told", task.id))
                .disabled(s.tasks.busy.contains(&task.id) || !s.connected())
                .on_press(move |s: &mut App| s.open_done(&cid2, &tid2))
                .build(k)
                .key(format!("task-done-{}", task.id)),
        );
    }
    if can_reopen(t) {
        let (cid2, tid2) = (cid.clone(), tid.clone());
        let busy = s.tasks.busy.contains(&task.id);
        title = title.child(
            Button::new(if busy { "Reopening…" } else { "Reopen" })
                .variant(ButtonVariant::GhostMuted)
                .control_size(ControlSize::Small)
                .help(format!("Put {} back in the plan; the agent is told", task.id))
                .disabled(busy || !s.connected())
                .on_press(move |s: &mut App| s.reopen_task(&cid2, &tid2))
                .build(k)
                .key(format!("task-reopen-{}", task.id)),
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
    if t.phase == "delivered" {
        meta = meta.children(artifact_links(s, k, &format!("task-{}", task.id), agent_id, &task.id));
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
    let what = if open_thread { format!("Open crew thread {}", task.title) } else { format!("Open task {}", task.title) };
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
    let mut c = col().key("tasks").w_full().gap(10.0).child(label(k, &format!("Tasks ({open} open)")));
    if tasks.is_empty() {
        return Some(c.child(ui::para(
            text("No tasks yet. Ask the captain to plan larger work as tasks; they show here before they start.").font(k.ty.ui).color(k.c.text_faint),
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
            // The form goes under its row (not in it: the row opens the thread on a press), or in
            // the sheet while that is open on the task.
            if s.tasks.done.as_ref().is_some_and(|(_, id)| id == &t.task.id) && s.tasks.sheet.as_ref().is_none_or(|sh| sh.task_id != t.task.id) {
                g = g.child(done_form(s, k, t, *depth));
            }
            if t.phase == "delivered"
                && let Some(f) = changes_form(s, k, &format!("task-{}", t.task.id), agent_id, &t.task.id)
            {
                g = g.child(f);
            }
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

/// The task sheet: brief, dependencies both ways, and Start / Cancel / Open crew.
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
        let md = crate::links::agent_markdown(s, &cid, &format!("Outcome: {outcome}"));
        body = body.child(md.style(crate::feed::compact_markdown(k)).selectable(true).build(k));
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
    let form_open = s.tasks.done.as_ref().is_some_and(|(_, id)| id == &task.id);
    if form_open {
        body = body.child(done_form(s, k, t, 0));
    }
    let mut actions = row().w_full().gap(8.0).center_y().flex_wrap();
    if started(t) {
        let tid = task.id.clone();
        actions = actions.child(
            Button::new("Open crew")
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
        let what = if task.status == "active" { format!("Cancel {} and stop its crew thread", task.id) } else { format!("Cancel {}", task.id) };
        actions = actions.child(
            Button::new(if confirm { format!("{what}?") } else { "Cancel task".to_string() })
                .variant(if confirm { ButtonVariant::Danger } else { ButtonVariant::GhostMuted })
                .control_size(ControlSize::Small)
                .help("The captain is told.")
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
    if can_reopen(t) {
        let (c2, t2) = (cid.clone(), task.id.clone());
        actions = actions.child(
            Button::new(if busy { "Reopening…" } else { "Reopen" })
                .variant(ButtonVariant::Outline)
                .control_size(ControlSize::Small)
                .help("Put it back in the plan; the agent is told.")
                .disabled(busy || !s.connected())
                .on_press(move |s: &mut App| s.reopen_task(&c2, &t2))
                .build(k)
                .key("task-reopen"),
        );
    }
    if can_mark_done(t) && !form_open {
        let (c2, t2) = (cid.clone(), task.id.clone());
        actions = actions.child(
            Button::new("Mark done")
                .variant(if task.status == "active" && t.phase != "running" { ButtonVariant::Submit } else { ButtonVariant::Outline })
                .control_size(ControlSize::Small)
                .help("Accept it as done; the agent is told.")
                .disabled(busy || !s.connected())
                .on_press(move |s: &mut App| s.open_done(&c2, &t2))
                .build(k)
                .key("task-mark-done"),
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
                .help(if force {
                    "Start before its blockers are done; the captain is told."
                } else {
                    "Start it as a crew thread; the captain is told."
                })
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
        desc.push(if task.created_by == "user" { "added by you".into() } else { "from a crew thread before tasks".into() });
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
    fn a_delivered_task_with_an_open_item_has_no_row_but_a_lone_video_does() {
        let mut s = App::default();
        crate::sample::delivered_feed_deduped(&mut s);
        let shown: Vec<&str> = delivered_list(&s).iter().map(|(_, _, t)| t.task.id.as_str()).collect();
        assert_eq!(shown, vec!["board-9"], "only the video keeps a delivered row");
        assert_eq!(delivered_shown(&s, "board", 3), 1, "the sidebar counts what the tray shows");
        // A parked item still covers its task.
        s.status.as_mut().unwrap().agents[0].digest.needs_you.last_mut().unwrap().parked_at = Some("2026-11-24T18:00:00Z".into());
        assert_eq!(delivered_list(&s).len(), 1);
        // Resolved items are gone: without helmd's mark the task shows again, with it never.
        s.status.as_mut().unwrap().agents[0].digest.needs_you.retain(|i| !i.id.starts_with("artifact:"));
        let shown: Vec<&str> = delivered_list(&s).iter().map(|(_, _, t)| t.task.id.as_str()).collect();
        assert_eq!(shown, vec!["board-9", "board-10", "board-11"]);
        for t in s.tasks.by_agent.get_mut("board").unwrap().iter_mut().filter(|t| t.task.id == "board-10") {
            t.task.covered_by_needs_you = true;
        }
        let shown: Vec<&str> = delivered_list(&s).iter().map(|(_, _, t)| t.task.id.as_str()).collect();
        assert_eq!(shown, vec!["board-9", "board-11"], "a task once covered never gets its row, resolved or not");
        assert_eq!(delivered_shown(&s, "board", 3), 2);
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

    mod actions {
        use super::*;
        use rune::{Env, Runtime};

        fn app(scene: fn(&mut App)) -> Runtime<App> {
            let mut s = App::default();
            scene(&mut s);
            let mut rt = Runtime::new(s, crate::view::view, (1180.0, 2400.0), Env::new(true, 1.0));
            settle(&mut rt);
            rt
        }

        fn settle(rt: &mut Runtime<App>) {
            for i in 0..4 {
                rt.frame(if i == 0 { 1.0 / 60.0 } else { 0.25 });
            }
        }

        fn press(rt: &mut Runtime<App>, key: &str) {
            let (x, y) = rt.find(key).unwrap_or_else(|| panic!("no {key}"));
            rt.pointer_move(x, y);
            rt.frame(1.0 / 60.0);
            rt.pointer_down(x, y);
            rt.pointer_up(x, y);
            settle(rt);
        }

        fn task_updates(rt: &Runtime<App>) -> Vec<serde_json::Value> {
            rt.state.calls.borrow().iter().filter(|(m, ..)| m == "task.update").map(|(_, p, _)| p.clone()).collect()
        }

        /// A reported task: "Mark done" opens the form prefilled from the thread's last reply;
        /// confirming sends status done with that outcome, and the answer closes the form.
        #[test]
        fn mark_done_sends_the_outcome_and_closes_the_form() {
            let mut rt = app(crate::sample::tasks);
            assert!(rt.find("task-done-board-3").is_some(), "a reported task offers Mark done");
            assert!(rt.find("task-done-board-5").is_none(), "a ready one offers Start instead");
            assert!(rt.find("task-done-board-2").is_none(), "a done one offers nothing");
            press(&mut rt, "task-done-board-3");
            assert_eq!(rt.state.tasks.outcome.text, "Done: waits for the iframe's load event; CI green 3×.");
            assert!(rt.find("task-done-outcome").is_some() && rt.find("task-done-board-3").is_none());
            assert!(task_updates(&rt).is_empty(), "nothing is sent before confirming");
            press(&mut rt, "task-done-confirm");
            assert_eq!(
                task_updates(&rt),
                vec![json!({ "taskId": "board-3", "status": "done", "outcome": "Done: waits for the iframe's load event; CI green 3×." })]
            );
            let (_, _, done) = rt.state.calls.borrow_mut().remove(0);
            rt.update(move |s, tx| done(s, tx, Ok(json!({ "task": {}, "ready": ["board-6"] }))));
            settle(&mut rt);
            assert!(rt.state.tasks.done.is_none() && rt.find("task-done-form").is_none(), "the form closes");
        }

        /// An emptied outcome is left out; a refusal shows under the row and keeps the form.
        #[test]
        fn an_empty_outcome_is_left_out_and_errors_show() {
            let mut rt = app(crate::sample::tasks);
            press(&mut rt, "task-done-board-3");
            rt.update(|s, _| s.tasks.outcome = TextEdit::new("  "));
            press(&mut rt, "task-done-confirm");
            assert_eq!(task_updates(&rt), vec![json!({ "taskId": "board-3", "status": "done" })]);
            let (_, _, done) = rt.state.calls.borrow_mut().remove(0);
            let err = crate::client::RpcError { code: -32001, message: "task board-3 is cancelled".into() };
            rt.update(move |s, tx| done(s, tx, Err(err)));
            settle(&mut rt);
            assert_eq!(rt.state.tasks.error, Some(("board-3".into(), "task board-3 is cancelled".into())));
            assert!(rt.find("task-done-form").is_some(), "the form stays for another try");
        }

        /// A running task asks to stop its thread; Cancel closes the form without a call.
        #[test]
        fn a_running_task_says_its_thread_stops() {
            let mut rt = app(crate::sample::tasks);
            press(&mut rt, "task-done-board-4");
            assert!(rt.find("task-done-confirm").is_some());
            let labels: Vec<String> = rt.elements().iter().filter_map(|e| e.text.clone()).collect();
            assert!(labels.iter().any(|t| t == "Stop and mark done"), "{labels:?}");
            press(&mut rt, "task-done-cancel");
            assert!(rt.state.tasks.done.is_none() && task_updates(&rt).is_empty());
        }

        fn calls(rt: &Runtime<App>) -> Vec<(String, serde_json::Value)> {
            rt.state.calls.borrow().iter().map(|(m, p, _)| (m.to_string(), p.clone())).collect()
        }

        /// A cancelled task that never ran goes back to pending; a done one that ran is reopened
        /// with `task.reopen` (active again, its agent told).
        #[test]
        fn reopen_a_cancelled_task_to_pending_and_a_done_one_with_task_reopen() {
            let mut rt = app(crate::sample::tasks);
            assert!(rt.find("task-reopen-board-2").is_some(), "board-2 is done: it can be reopened");
            press(&mut rt, "task-reopen-board-1");
            assert_eq!(task_updates(&rt), vec![json!({ "taskId": "board-1", "status": "pending" })]);
            press(&mut rt, "task-reopen-board-2");
            assert!(calls(&rt).iter().any(|(m, p)| m == "task.reopen" && p == &json!({ "taskId": "board-2" })), "{:?}", calls(&rt));
        }

        /// A delivered task shows its Accept and Request changes under Needs attention; Accept calls
        /// `task.accept`; Request changes opens a field and Send calls `task.requestChanges`.
        #[test]
        fn a_delivered_task_is_accepted_or_sent_back() {
            let mut rt = app(crate::sample::task_delivered);
            assert!(rt.find("task-board-9-open-pr-7345-walkthrough").is_some(), "its artifact is linked");
            press(&mut rt, "task-board-9-accept");
            assert_eq!(calls(&rt).last().map(|(m, p)| (m.as_str(), p.clone())), Some(("task.accept", json!({ "taskId": "board-9" }))));

            let mut rt = app(crate::sample::task_delivered);
            assert!(rt.find("task-board-9-changes-form").is_none());
            press(&mut rt, "task-board-9-changes");
            assert!(rt.find("task-board-9-changes-form").is_some(), "an inline field, not a dialog");
            rt.update(|s, _| s.tasks.changes_text = TextEdit::new("cut the intro"));
            settle(&mut rt);
            press(&mut rt, "task-board-9-changes-send");
            assert_eq!(
                calls(&rt).last().map(|(m, p)| (m.as_str(), p.clone())),
                Some(("task.requestChanges", json!({ "taskId": "board-9", "text": "cut the intro" })))
            );
        }

        /// The Admiral feed has one card per delivered task, with the same actions; the panel of its
        /// artifact too.
        #[test]
        fn the_feed_and_the_panel_offer_the_same_actions() {
            let mut rt = app(crate::sample::delivered_feed);
            // A tray row (inside "needs"), not a card; collapsed it is one line high.
            let ([_, ry, _, rh], _) = rt.presented("delivered-board-9").expect("row");
            let ([_, ty, _, th], _) = rt.presented("needs").expect("tray");
            assert!(ry >= ty && ry + rh <= ty + th + 1.0, "inside the tray");
            assert!(rh < 40.0, "collapsed row is one line: {rh}");
            assert!(rt.find("delivered-board-9-outcome").is_none());
            press(&mut rt, "delivered-board-9-changes");
            assert!(rt.find("delivered-board-9-changes-form").is_some());
            let mut rt = app(crate::sample::delivered_feed);
            press(&mut rt, "delivered-board-9-accept");
            assert_eq!(calls(&rt).last().map(|(m, _)| m.as_str()), Some("task.accept"));

            let mut rt = app(crate::sample::artifact_delivered);
            assert!(rt.find("artifact-delivered").is_some());
            press(&mut rt, "artifact-delivered-changes");
            assert!(rt.find("artifact-delivered-changes-form").is_some());
        }
    }
}
