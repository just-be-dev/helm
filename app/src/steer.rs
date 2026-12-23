//! Steering a run and cancelling one of its commands.
//!
//! - The delivery menu beside Send while the addressed thread or agent runs: queue behind the run
//!   (helmd's default), steer into it at its next step, or interrupt it.
//! - "Cancel command" on a running shell command (`thread.cancelTool`): only that command ends, the
//!   run goes on. Other tools have no process helmd could end, so they get no button.

use std::collections::{HashMap, HashSet};

use crate::activity::{ActivityStep, ThreadActivity};
use crate::state::App;
use rune::El;
use rune_kit::{Button, ButtonVariant, ControlSize, IconButton, IconButtonVariant, Kit, Select, SelectOption, glyphs};
use serde_json::json;

/// How a message reaches a run (helmd's `DeliveryMode`).
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub enum Mode {
    #[default]
    Queue,
    Steer,
    Interrupt,
}

impl Mode {
    pub const ALL: [Mode; 3] = [Mode::Queue, Mode::Steer, Mode::Interrupt];

    /// The protocol's name.
    pub fn id(self) -> &'static str {
        match self {
            Mode::Queue => "queue",
            Mode::Steer => "steer",
            Mode::Interrupt => "interrupt",
        }
    }

    fn label(self) -> &'static str {
        match self {
            Mode::Queue => "Queue",
            Mode::Steer => "Steer",
            Mode::Interrupt => "Interrupt",
        }
    }

    /// What Send does in this mode, for the composer's hint.
    pub fn hint(self) -> &'static str {
        match self {
            Mode::Queue => "after this run",
            Mode::Steer => "into this run, at its next step",
            Mode::Interrupt => "stops this run first",
        }
    }

    /// The directive `/to <agent>` takes; none for the default.
    pub fn directive(self) -> &'static str {
        match self {
            Mode::Queue => "",
            Mode::Steer => "!steer ",
            Mode::Interrupt => "!interrupt ",
        }
    }
}

#[derive(Default)]
pub struct Steer {
    /// The picked mode by composer target ([`thread_target`], [`agent_target`]), until its message is sent.
    modes: HashMap<String, Mode>,
    /// The target whose menu is open.
    open: Option<String>,
    /// Tool calls whose cancel is on its way.
    cancelling: HashSet<String>,
}

impl Steer {
    pub fn mode(&self, target: &str) -> Mode {
        self.modes.get(target).copied().unwrap_or_default()
    }

    /// Back to the default after a message went out.
    pub fn sent(&mut self, target: &str) {
        self.modes.remove(target);
        self.open = None;
    }

    pub fn pick(&mut self, target: &str, mode: Mode) {
        self.modes.insert(target.to_string(), mode);
    }
}

pub fn thread_target(id: &str) -> String {
    format!("thread-{id}")
}

pub fn agent_target(id: &str) -> String {
    format!("agent-{id}")
}

impl App {
    /// The agent's own conversation is in a run now.
    pub fn agent_runs(&self, agent_id: &str) -> bool {
        self.activity.iter().any(|a| a.agent_id == agent_id && a.role == "agent" && a.run_ended_at.is_none() && !a.paused())
    }

    /// End one running shell command; the thread's run goes on.
    pub fn cancel_command(&mut self, thread_id: &str, tool_call_id: &str) {
        if !self.steer.cancelling.insert(tool_call_id.to_string()) {
            return;
        }
        let call = tool_call_id.to_string();
        self.call("thread.cancelTool", json!({ "threadId": thread_id, "toolCallId": tool_call_id }), move |s, _, reply| {
            s.steer.cancelling.remove(&call);
            if let Err(e) = reply {
                s.set_notice(crate::notice::Notice::error(format!("Could not cancel the command: {}", e.message)));
            }
        });
    }
}

fn select(s: &App, target: &str) -> Select {
    let (toggle, pick) = (target.to_string(), target.to_string());
    Select::options(format!("send-mode-{target}"), Mode::ALL.map(|m| SelectOption::new(m.id(), m.label()).detail(m.hint())))
        .label("Delivery")
        .control_size(ControlSize::Small)
        .current(Some(s.steer.mode(target).id()))
        .open(s.steer.open.as_deref() == Some(target))
        .on_toggle(move |s: &mut App| s.steer.open = if s.steer.open.as_ref() == Some(&toggle) { None } else { Some(toggle.clone()) })
        .on_close(|s: &mut App| s.steer.open = None)
        .on_choose(move |s: &mut App, id: &str, _| {
            if let Some(m) = Mode::ALL.into_iter().find(|m| m.id() == id) {
                s.steer.modes.insert(pick.clone(), m);
            }
            s.steer.open = None;
        })
}

/// The delivery menu's button, beside Send.
pub fn mode_trigger(s: &App, k: &Kit, target: &str) -> El {
    select(s, target).build_trigger(k)
}

/// The open delivery menu. `swapped`: a detail pane has the main pane's place (`view/fit.rs`), so
/// the menu of the agent composer, out of sight with it, is not drawn.
pub fn layer(s: &App, k: &Kit, swapped: bool, layer: &mut Vec<El>) {
    let hidden = |t: &str| swapped && t.starts_with("agent-");
    if let Some(target) = s.steer.open.as_ref().filter(|t| !hidden(t)) {
        select(s, target).build_overlay(k, layer);
    }
}

/// The shell command `a` is on now, if it can be cancelled on its own.
pub fn current_command(a: &ThreadActivity) -> Option<&ActivityStep> {
    if a.quiet() || a.run_ended_at.is_some() {
        return None;
    }
    a.recent.iter().rev().find(|r| r.text == a.doing && r.duration_ms.is_none() && r.tool.as_deref() == Some("bash") && r.tool_call_id.is_some())
}

/// "Cancel command" for the live step of `a`, on its row in the activity strip.
pub fn cancel_current(s: &App, k: &Kit, a: &ThreadActivity) -> Option<El> {
    let call = current_command(a)?.tool_call_id.clone()?;
    let busy = s.steer.cancelling.contains(&call);
    let thread = a.thread_id.clone();
    Some(
        Button::new(if busy { "Cancelling…" } else { "Cancel command" })
            .variant(ButtonVariant::Ghost)
            .control_size(ControlSize::Small)
            .help("End only this command; the run goes on")
            .disabled(busy)
            .on_press(move |s: &mut App| s.cancel_command(&thread, &call))
            .build(k)
            .key(format!("cancel-command-{}", a.thread_id)),
    )
}

/// The × on a running command's row in the transcript, and on the live row.
pub fn cancel_call(s: &App, k: &Kit, thread_id: &str, call_id: &str) -> El {
    let busy = s.steer.cancelling.contains(call_id);
    let (thread, call) = (thread_id.to_string(), call_id.to_string());
    IconButton::new(&glyphs::CLOSE)
        .variant(IconButtonVariant::GhostMuted)
        .control_size(ControlSize::Small)
        .label(if busy { "Cancelling the command…" } else { "Cancel this command" })
        .help(if busy { "Cancelling…" } else { "Cancel this command" })
        .disabled(busy)
        .on_press(move |s: &mut App| s.cancel_command(&thread, &call))
        .build(k)
        .key(format!("cancel-call-{call_id}"))
}

#[cfg(test)]
#[path = "steer/tests.rs"]
mod tests;
