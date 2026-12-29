//! What a thread or agent waits on: the background commands helmd runs for it
//! (docs/DESIGN.md "Background commands"), and a worktree that is still being made.
//!
//! - A thread whose turn ended with a command on *waits*: a still ring, what it waits on and how
//!   long that command has run. Nothing spins and nothing turns orange: the deadline ends it.
//! - A working thread's commands are listed under its live step in the open thread.
//! - "Stop waiting" ends one command (`background.stop`); helmd tells the thread to go on without it.
//! - The last output line is read (`background.read`) every few seconds, only for the open thread.

use std::collections::{HashMap, HashSet};
use std::time::Duration;

use crate::activity::{ThreadActivity, elapsed, now_ms};
use crate::protocol::ThreadBackground;
use crate::state::App;
use crate::ui::{line, para};
use rune::{El, Tx, col, el, row, text};
use rune_kit::{Button, ButtonVariant, ControlSize, Kit};
use serde_json::json;

/// How often the open thread's output is read, and the times are drawn again while nothing else
/// moves in the window.
const EVERY_MS: i64 = 5000;

/// A command by its thread and id.
type Key = (String, String);

#[derive(Default)]
pub struct Waiting {
    /// Commands whose "Stop waiting" was pressed, until the picture drops them or it failed.
    stopping: HashSet<Key>,
    /// The last output line by command.
    pub(crate) last: HashMap<Key, String>,
    /// Commands whose output is being read.
    reading: HashSet<Key>,
    /// The open thread and commands read last, and when the next round is due.
    round: (Vec<Key>, i64),
}

impl Waiting {
    /// The connection dropped: its replies never come.
    pub fn reset(&mut self) {
        *self = Waiting::default();
    }

    /// Forget commands that `threads` no longer list.
    pub fn keep(&mut self, threads: &[ThreadActivity]) {
        let on = |(thread, id): &Key| threads.iter().any(|a| a.thread_id == *thread && a.background.iter().any(|b| b.id == *id));
        self.stopping.retain(on);
        self.last.retain(|k, _| on(k));
    }
}

/// What several commands are, in words that follow "Waiting on": "CI for PR #10, the staging deploy".
pub fn what(commands: &[ThreadBackground]) -> String {
    commands.iter().map(|b| b.waiting_on.as_str()).collect::<Vec<_>>().join(", ")
}

/// How long the oldest of `commands` has run.
pub fn since<'a>(commands: impl IntoIterator<Item = &'a ThreadBackground>, now: i64) -> String {
    elapsed(commands.into_iter().map(|b| b.started_at.as_str()).min(), now)
}

/// "Waiting on CI for PR #10 · 23m". The name and the time get `max` characters together: a long
/// name is cut, not the time.
fn short(commands: &[&ThreadBackground], max: usize, now: i64) -> String {
    let time = since(commands.iter().copied(), now);
    let what = match commands {
        [one] => crate::view::one_line(&one.waiting_on, max.saturating_sub(time.chars().count())),
        many => format!("{} commands", many.len()),
    };
    format!("Waiting on {what} · {time}")
}

/// The last line of a command's output that says something.
fn last_line(output: &str) -> String {
    output.lines().rev().map(str::trim).find(|l| !l.is_empty()).unwrap_or_default().to_string()
}

/// What an agent's sidebar row and talk cards say when nothing of it runs.
#[derive(Clone, Debug, PartialEq)]
pub enum AgentWait {
    /// It, or a thread of it, waits on a command: the whole line.
    On(String),
    /// A thread of it waits for its worktree.
    Starting,
}

impl App {
    /// `None` while anything of the agent runs, and when nothing of it waits.
    pub fn agent_wait(&self, agent_id: &str, max: usize) -> Option<AgentWait> {
        let mine: Vec<&ThreadActivity> = self.activity.iter().filter(|a| a.agent_id == agent_id).collect();
        if mine.iter().any(|a| a.working()) {
            return None;
        }
        let on: Vec<&ThreadBackground> = mine.iter().filter(|a| a.waits()).flat_map(|a| &a.background).collect();
        if !on.is_empty() {
            return Some(AgentWait::On(short(&on, max, now_ms())));
        }
        mine.iter().any(|a| a.starting()).then_some(AgentWait::Starting)
    }

    /// "board-1 waits on CI for PR #10 · 23m", when every one of `threads` that is listed waits.
    pub fn threads_wait(&self, threads: &[String]) -> Option<String> {
        let listed: Vec<&ThreadActivity> = threads.iter().filter_map(|id| self.activity_of(id)).collect();
        if listed.is_empty() || !listed.iter().all(|a| a.waits()) {
            return None;
        }
        let who = listed.iter().map(|a| a.thread_id.as_str()).collect::<Vec<_>>().join(", ");
        let on: Vec<ThreadBackground> = listed.iter().flat_map(|a| a.background.clone()).collect();
        Some(format!("{who} {} on {} · {}", if listed.len() == 1 { "waits" } else { "wait" }, what(&on), since(&on, now_ms())))
    }

    /// End one background command; its thread is told to go on without it.
    pub fn stop_waiting(&mut self, thread_id: &str, id: &str) {
        let key = (thread_id.to_string(), id.to_string());
        if !self.waiting.stopping.insert(key.clone()) {
            return;
        }
        self.call("background.stop", json!({ "threadId": thread_id, "id": id }), move |s, _, reply| {
            // It stays "Stopping…" until the next picture no longer lists it (`Waiting::keep`).
            if let Err(e) = reply {
                s.waiting.stopping.remove(&key);
                s.set_notice(crate::notice::Notice::error(format!("Could not stop waiting: {}", e.message)));
            }
        });
    }

    fn read_output(&mut self, key: Key) {
        if !self.waiting.reading.insert(key.clone()) {
            return;
        }
        self.call("background.read", json!({ "threadId": key.0, "id": key.1 }), move |s, _, reply| {
            s.waiting.reading.remove(&key);
            // A failed read keeps the line that is there: the next round asks again.
            if let Ok(v) = reply {
                let read: crate::protocol::BackgroundReadResult = serde_json::from_value(v).unwrap_or_default();
                s.waiting.last.insert(key, last_line(&read.output));
            }
        });
    }
}

/// Every frame: while something waits or starts, draw the times again every few seconds (no
/// spinner keeps frames coming then) and read the open thread's output. True when due.
pub fn poll(s: &mut App, now: i64, tx: &mut Tx) -> bool {
    let open: Vec<Key> = s
        .thread
        .as_ref()
        .and_then(|t| s.activity_of(&t.id))
        .map(|a| a.background.iter().map(|b| (a.thread_id.clone(), b.id.clone())).collect())
        .unwrap_or_default();
    if open.is_empty() && !s.activity.iter().any(|a| !a.background.is_empty() || a.starting()) {
        s.waiting.round = Default::default();
        return false;
    }
    let due = now >= s.waiting.round.1 || s.waiting.round.0 != open;
    if due {
        s.waiting.round = (open.clone(), now + EVERY_MS);
        for key in open {
            s.read_output(key);
        }
    }
    tx.wake_after(Duration::from_millis((s.waiting.round.1 - now).clamp(1, EVERY_MS) as u64));
    due
}

// ---------------------------------------------------------------- drawing

/// The mark of a wait: a ring that stands still.
pub fn ring(k: &Kit, size: f32) -> El {
    el().size(size, size).radius(size / 2.0).border(1.5, k.c.text_muted)
}

/// "Stop waiting" for one command. `place` tells its button in the running box from the one in the thread.
pub fn stop_button(s: &App, k: &Kit, place: &str, thread_id: &str, b: &ThreadBackground) -> El {
    let busy = s.waiting.stopping.contains(&(thread_id.to_string(), b.id.clone()));
    let (thread, id) = (thread_id.to_string(), b.id.clone());
    Button::new(if busy { "Stopping…" } else { "Stop waiting" })
        .variant(ButtonVariant::Ghost)
        .control_size(ControlSize::Small)
        .help("End this command and tell the thread you said to stop waiting")
        .disabled(busy)
        .on_press(move |s: &mut App| s.stop_waiting(&thread, &id))
        .build(k)
        .key(format!("stop-waiting-{place}-{}", b.id))
        .label(format!("Stop waiting on {}", b.waiting_on))
}

/// The open thread's background commands, a card each: what it is, since when and until when, its
/// last output line, and Stop waiting. `None` without any.
pub fn cards(s: &App, k: &Kit, a: &ThreadActivity) -> Option<El> {
    if a.background.is_empty() {
        return None;
    }
    let verb = if a.waits() { "Waiting on" } else { "Background:" };
    Some(col().key("thread-background").w_full().shrink().gap(6.0).children(a.background.iter().map(|b| card(s, k, verb, &a.thread_id, b))))
}

fn card(s: &App, k: &Kit, verb: &str, thread_id: &str, b: &ThreadBackground) -> El {
    let mut time = since([b], now_ms());
    let until = crate::feed::clock(&b.deadline_at, crate::feed::local_offset());
    if !until.is_empty() {
        time = format!("{time} · until {until}");
    }
    let head = row()
        .w_full()
        .gap(8.0)
        .center_y()
        .child(ring(k, 8.0))
        // The whole name, on more lines when it is long: this card is where it can be read.
        .child(para(text(format!("{verb} {}", b.waiting_on)).font(k.ty.small_medium).color(k.c.text_base)).grow(1.0).min_w(0.0))
        .child(stop_button(s, k, "thread", thread_id, b));
    let mut under = row().w_full().pl(16.0).gap(10.0).child(text(time).font(k.ty.small.mono()).color(k.c.text_muted));
    if let Some(last) = s.waiting.last.get(&(thread_id.to_string(), b.id.clone())).filter(|l| !l.is_empty()) {
        under = under.child(line(text(last.clone()).font(k.ty.small.mono()).color(k.c.text_faint)).key("last-line"));
    }
    col()
        .key(format!("background-{}", b.id))
        .role("group")
        .label(format!("{verb} {}", b.waiting_on))
        .w_full()
        .gap(2.0)
        .px(10.0)
        .py(6.0)
        .radius(8.0)
        .fill(k.c.surface_weak)
        .child(head)
        .child(under)
}

#[cfg(test)]
#[path = "waiting/tests.rs"]
mod tests;
