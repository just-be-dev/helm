//! The thread inspector's transcript, read like a chat product: oldest at the top, newest at
//! the bottom; user and `[helm]` messages as labelled cards, assistant text as markdown,
//! thinking collapsed, tool calls as compact rows (icon, one-line summary, status, duration)
//! that open to the command and output, a diff, or the arguments as JSON.
//!
//! [`build_blocks`] turns `thread.read`'s items (in session order) into display blocks: pure,
//! so ordering, summaries, diffs and grouping are tested without a window. [`transcript`] draws
//! them. What is open is kept in `OpenThread::toggled` (the keys flipped from their default).

use rune::{El, Icon, col, el, icon, row, text};
use rune_kit::{Button, ButtonVariant, ControlSize, Kit, Spinner, glyphs};
use serde_json::Value;

use crate::activity::ThreadActivity;
use crate::links;
use crate::protocol::{ImageRef, TranscriptItem, TranscriptToolCall, TranscriptUsage};
use crate::state::{App, OpenThread};
use crate::ui::{line, para, plain};

/// Lines of a command's output shown before "show all".
pub const OUTPUT_LINES: usize = 20;
/// Lines of a diff shown before "show all".
pub const DIFF_LINES: usize = 60;
/// A run of this many tool calls or more starts collapsed as "Ran N tools".
pub const GROUP_FROM: usize = 3;

// ---------------------------------------------------------------- blocks

#[derive(Clone, Debug, PartialEq)]
pub struct CallResult {
    pub text: String,
    pub is_error: bool,
    pub duration_ms: Option<u64>,
    pub diff: Option<String>,
    /// Images the tool returned (stored by helmd), shown under the output when the call is open.
    pub images: Vec<ImageRef>,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Call {
    pub id: String,
    pub name: String,
    pub args: Value,
    pub result: Option<CallResult>,
    /// In flight: no result yet, and the thread is still working on the last group.
    pub running: bool,
}

#[derive(Clone, Debug, PartialEq)]
pub enum Block {
    /// What a person (or, in a thread, its agent) said.
    User {
        key: String,
        text: String,
    },
    /// An injected `[helm]` message or custom message: a labelled, collapsible card.
    Card {
        key: String,
        title: String,
        sub: String,
        body: String,
    },
    Assistant {
        key: String,
        text: String,
    },
    Thinking {
        key: String,
        text: String,
    },
    /// Consecutive tool calls.
    Tools {
        key: String,
        calls: Vec<Call>,
    },
    /// Context compacted.
    Divider {
        key: String,
        summary: String,
        tokens_before: Option<u64>,
    },
    /// A failed or stopped run.
    Notice {
        key: String,
        text: String,
        error: bool,
    },
    /// A finished turn's model, tokens and cost.
    Footer {
        key: String,
        text: String,
    },
}

impl Block {
    pub fn key(&self) -> &str {
        match self {
            Block::User { key, .. }
            | Block::Card { key, .. }
            | Block::Assistant { key, .. }
            | Block::Thinking { key, .. }
            | Block::Tools { key, .. }
            | Block::Divider { key, .. }
            | Block::Notice { key, .. }
            | Block::Footer { key, .. } => key,
        }
    }
}

/// How much of each message the transcript asks helmd for (`thread.read` `maxItemChars`). helmd's
/// default (4000) is sized for agents and cut long reports mid-table; the app shows whole messages.
pub const ITEM_CHARS: u32 = 100_000;

/// The note under a message helmd cut (`textChars` set): says how much is shown, so a long
/// message never just stops.
fn cut_note(item: &TranscriptItem, key: &str) -> Option<Block> {
    let full = item.text_chars? as usize;
    let shown = item.text.chars().count().saturating_sub(1);
    Some(Block::Notice {
        key: format!("{key}-cut"),
        text: format!(
            "Message cut: showing {} of {} characters. The full text is in the thread's session file.",
            crate::costs::group_digits(shown as u64),
            crate::costs::group_digits(full as u64)
        ),
        error: false,
    })
}

/// Items in session order become blocks in the same order. `live`: the thread is running, so
/// calls without a result in the last tool group are in flight.
pub fn build_blocks(items: &[TranscriptItem], live: bool) -> Vec<Block> {
    let mut out: Vec<Block> = Vec::new();
    let mut turn_usage = TranscriptUsage::default();
    let mut turn_model: Option<String> = None;
    let mut turn_calls = 0u32;
    for item in items {
        let key = format!("t-{}", item.entry_id);
        match item.role.as_str() {
            "user" => {
                flush_footer(&mut out, &mut turn_usage, &mut turn_model, &mut turn_calls, &key);
                match card_of(&item.text) {
                    Some((title, sub, body)) => out.push(Block::Card { key: key.clone(), title, sub, body }),
                    None => out.push(Block::User { key: key.clone(), text: item.text.clone() }),
                }
                out.extend(cut_note(item, &key));
            }
            "assistant" => {
                if let Some(t) = item.thinking.as_ref().filter(|t| !t.trim().is_empty()) {
                    out.push(Block::Thinking { key: format!("{key}-think"), text: t.clone() });
                }
                // Older helmd: tool calls only as "[tool: name]" lines in the text.
                let prose: Vec<&str> = item.text.lines().filter(|l| !(l.starts_with("[tool: ") && l.ends_with(']'))).collect();
                let prose = prose.join("\n").trim().to_string();
                if !prose.is_empty() {
                    out.push(Block::Assistant { key: format!("{key}-text"), text: prose });
                }
                out.extend(cut_note(item, &key));
                for tc in &item.tool_calls {
                    push_call(&mut out, &key, tc);
                }
                if let Some(u) = item.usage {
                    turn_usage.input += u.input;
                    turn_usage.cache_read += u.cache_read;
                    turn_usage.cache_write += u.cache_write;
                    turn_usage.output += u.output;
                    turn_usage.cost_usd += u.cost_usd;
                    turn_calls += 1;
                }
                if item.model.is_some() {
                    turn_model = item.model.clone();
                }
                match item.stop_reason.as_deref() {
                    Some("error") => {
                        let why = item.error_message.clone().unwrap_or_else(|| "the model call failed".into());
                        out.push(Block::Notice { key: format!("{key}-err"), text: format!("The model failed: {why}"), error: true });
                    }
                    Some("aborted") => {
                        out.push(Block::Notice { key: format!("{key}-err"), text: "Stopped.".into(), error: true });
                    }
                    _ => {}
                }
                // The turn ends with the first assistant message that calls no tool.
                if item.tool_calls.is_empty() && item.stop_reason.as_deref() != Some("toolUse") {
                    flush_footer(&mut out, &mut turn_usage, &mut turn_model, &mut turn_calls, &key);
                }
            }
            "tool" => attach_result(&mut out, item),
            "summary" => {
                flush_footer(&mut out, &mut turn_usage, &mut turn_model, &mut turn_calls, &key);
                out.push(Block::Divider { key, summary: item.text.clone(), tokens_before: item.tokens_before });
            }
            _ if card_of(&item.text).is_some() => {
                let (title, sub, body) = card_of(&item.text).unwrap_or_default();
                out.push(Block::Card { key, title, sub, body });
            }
            _ => {
                let title = item.custom_type.clone().map(|t| title_case(t.trim_start_matches("helm-"))).unwrap_or_else(|| "Helm".into());
                out.push(Block::Card { key, title, sub: String::new(), body: item.text.clone() });
            }
        }
    }
    if live && let Some(Block::Tools { calls, .. }) = out.last_mut() {
        for c in calls.iter_mut().filter(|c| c.result.is_none()) {
            c.running = true;
        }
    }
    out
}

/// The block that shows transcript entry `entry_id` (a needs-you item's `source.entryId`): its
/// first block, or, when it drew none of its own (tool calls that joined the group before it, a
/// tool result), the last block of the nearest entry before it that did. None when the entry is
/// not among `items` (an older page, or another session).
pub fn anchor_key(items: &[TranscriptItem], entry_id: &str) -> Option<String> {
    let at = items.iter().position(|i| i.entry_id == entry_id)?;
    let blocks = build_blocks(items, false);
    let of = |eid: &str| {
        let key = format!("t-{eid}");
        let prefix = format!("{key}-");
        blocks
            .iter()
            .map(Block::key)
            .filter(move |b| (*b == key || b.starts_with(&prefix)) && !b.ends_with("-foot"))
            .map(str::to_string)
            .collect::<Vec<_>>()
    };
    if let Some(first) = of(&items[at].entry_id).into_iter().next() {
        return Some(first);
    }
    items[..at].iter().rev().find_map(|i| of(&i.entry_id).pop())
}

fn flush_footer(out: &mut Vec<Block>, usage: &mut TranscriptUsage, model: &mut Option<String>, calls: &mut u32, key: &str) {
    if *calls > 0 {
        out.push(Block::Footer { key: format!("{key}-foot"), text: footer_text(model.as_deref(), usage) });
    }
    *usage = TranscriptUsage::default();
    *model = None;
    *calls = 0;
}

fn push_call(out: &mut Vec<Block>, key: &str, tc: &TranscriptToolCall) {
    let call = Call { id: tc.id.clone(), name: tc.name.clone(), args: tc.args.clone(), result: None, running: false };
    if let Some(Block::Tools { calls, .. }) = out.last_mut() {
        calls.push(call);
    } else {
        out.push(Block::Tools { key: format!("{key}-tools"), calls: vec![call] });
    }
}

fn attach_result(out: &mut [Block], item: &TranscriptItem) {
    let result = CallResult {
        text: item.text.clone(),
        is_error: item.is_error,
        duration_ms: item.duration_ms,
        diff: item.diff.clone(),
        images: item.images.clone(),
    };
    for b in out.iter_mut().rev() {
        let Block::Tools { calls, .. } = b else { continue };
        let by_id = item.tool_call_id.as_ref().filter(|i| !i.is_empty());
        let slot = calls.iter_mut().find(|c| {
            c.result.is_none()
                && match by_id {
                    Some(id) => &c.id == id,
                    None => Some(&c.name) == item.tool_name.as_ref(),
                }
        });
        if let Some(c) = slot {
            c.result = Some(result);
            return;
        }
        // Results follow their calls closely: do not search past the previous group.
        break;
    }
}

/// `[helm] …` messages as (title, sub, body); `None` for an ordinary message.
pub fn card_of(text: &str) -> Option<(String, String, String)> {
    let rest = text.strip_prefix("[helm]")?.trim_start();
    let (first, body) = rest.split_once('\n').unwrap_or((rest, ""));
    let backticked = |s: &str| -> Vec<String> { s.split('`').skip(1).step_by(2).map(str::to_string).collect() };
    // Old spelling ("Crew report", "new captain") still arrives in sessions from before the agents rename.
    if first.starts_with("Thread report") || first.starts_with("Crew report") {
        // `## name (`id`) finished its turn` per report.
        let ids: Vec<String> = body.lines().filter(|l| l.starts_with("## ")).flat_map(|l| backticked(l).into_iter().take(1)).collect();
        let title = if first.starts_with("Thread reports") || first.starts_with("Crew reports") { "Thread reports" } else { "Thread report" };
        return Some((title.into(), ids.join(", "), body.trim().to_string()));
    }
    if first.starts_with("You are the new captain") || first.starts_with("You are the new captain") {
        let name = first.split('"').nth(1).unwrap_or("").to_string();
        return Some(("Agent brief".into(), name, rest.to_string()));
    }
    if first.starts_with("The user answered your needs-you item") {
        let id = backticked(first).into_iter().next().unwrap_or_default();
        return Some(("Needs-you answer".into(), id, rest.to_string()));
    }
    if first.starts_with("helmd restarted") {
        return Some(("Helm restarted".into(), String::new(), rest.to_string()));
    }
    Some(("Helm message".into(), String::new(), rest.to_string()))
}

fn title_case(s: &str) -> String {
    let s = s.replace('-', " ");
    let mut c = s.chars();
    c.next().map(|f| f.to_uppercase().chain(c).collect()).unwrap_or_default()
}

// ---------------------------------------------------------------- formatting

fn arg<'a>(args: &'a Value, key: &str) -> Option<&'a str> {
    args.get(key).and_then(Value::as_str).filter(|s| !s.is_empty())
}

fn path_of(args: &Value) -> &str {
    arg(args, "path").or_else(|| arg(args, "file_path")).unwrap_or("")
}

fn flat(s: &str, max: usize) -> String {
    let f: String = s.split_whitespace().collect::<Vec<_>>().join(" ");
    clip(&f, max)
}

fn clip(t: &str, max: usize) -> String {
    if t.chars().count() <= max {
        return t.to_string();
    }
    let mut s: String = t.chars().take(max.saturating_sub(1)).collect();
    s.push('…');
    s
}

/// The one line a tool call shows: `Read app/src/view.rs:120-180`, `$ mise run check`,
/// `Edit src/x.ts (+12 −3)`, `crew_start "Fix wrapping" (simple)`.
pub fn summary(c: &Call) -> String {
    let a = &c.args;
    let path = path_of(a);
    let quoted = |key: &str, max: usize| arg(a, key).map(|v| format!("\"{}\"", flat(v, max))).unwrap_or_default();
    let s = match c.name.as_str() {
        "read" => {
            let from = a.get("offset").and_then(Value::as_u64);
            let lines = a.get("limit").and_then(Value::as_u64);
            match (from, lines) {
                (Some(o), Some(l)) => format!("Read {path}:{o}-{}", o + l.saturating_sub(1)),
                (Some(o), None) => format!("Read {path}:{o}-"),
                (None, Some(l)) => format!("Read {path}:1-{l}"),
                _ => format!("Read {path}"),
            }
        }
        "bash" => format!("$ {}", flat(arg(a, "command").unwrap_or(""), 240)),
        "edit" => {
            let (add, del) = diff_counts(&diff_lines(c));
            format!("Edit {path} (+{add} −{del})")
        }
        "write" => {
            let n = arg(a, "content").map_or(0, |t| t.lines().count());
            format!("Write {path} ({n} lines)")
        }
        "grep" => {
            let pat = arg(a, "pattern").unwrap_or("");
            if path.is_empty() { format!("Grep \"{}\"", flat(pat, 80)) } else { format!("Grep \"{}\" in {path}", flat(pat, 80)) }
        }
        "find" => {
            let pat = arg(a, "pattern").unwrap_or("");
            if path.is_empty() { format!("Find {}", flat(pat, 80)) } else { format!("Find {} in {path}", flat(pat, 80)) }
        }
        "ls" => format!("List {}", if path.is_empty() { "." } else { path }),
        // Tool names: the current one and the one from before the agents rename (old sessions).
        "thread_start" | "crew_start" => {
            let kind = arg(a, "kind").map(|k| format!(" ({k})")).unwrap_or_default();
            format!("{} {}{kind}", c.name, quoted("name", 80))
        }
        "thread_send" | "crew_send" => format!("{} {} {}", c.name, arg(a, "threadId").unwrap_or(""), quoted("message", 80)).trim_end().to_string(),
        "thread_read" | "thread_stop" | "thread_archive" | "crew_read" | "crew_stop" | "crew_archive" => {
            format!("{} {}", c.name, arg(a, "threadId").unwrap_or("")).trim_end().to_string()
        }
        "digest_set" => format!("digest_set {}", quoted("headline", 90)),
        "needs_you" => {
            let action = arg(a, "action").unwrap_or("");
            let what = if action == "add" { quoted("text", 90) } else { arg(a, "id").unwrap_or("").to_string() };
            format!("needs_you {action} {what}").trim_end().to_string()
        }
        "report" => format!("report {}", quoted("title", 90)),
        "agent_handoff" => format!("agent_handoff → {} {}", arg(a, "to").unwrap_or(""), quoted("title", 80)),
        "ask_agent" | "ask_captain" => format!("{} {}", c.name, quoted("question", 90)),
        n if n.contains("search") || n.contains("fetch") => {
            let q =
                arg(a, "query").or_else(|| a.get("queries").and_then(|q| q.get(0)).and_then(Value::as_str)).or_else(|| arg(a, "url")).unwrap_or("");
            format!("{} \"{}\"", if n.contains("search") { "Search" } else { "Fetch" }, flat(q, 90))
        }
        n => {
            // First plain argument, so an unknown tool is still recognisable.
            let first = a.as_object().and_then(|o| {
                o.iter().find_map(|(k, v)| match v {
                    Value::String(s) if !s.is_empty() => Some(format!("{k}=\"{}\"", flat(s, 60))),
                    Value::Number(num) => Some(format!("{k}={num}")),
                    Value::Bool(b) => Some(format!("{k}={b}")),
                    _ => None,
                })
            });
            match first {
                Some(f) => format!("{n} {f}"),
                None => n.to_string(),
            }
        }
    };
    s.trim_end().to_string()
}

/// Which icon a tool gets.
pub fn icon_of(name: &str) -> &'static Icon {
    match name {
        "read" => &glyphs::FILE_TEXT,
        "bash" => &TERMINAL,
        "edit" => &PENCIL,
        "write" => &glyphs::FILE_CODE,
        "grep" | "find" | "ls" => &glyphs::SEARCH,
        "thread_start" | "thread_list" | "agent_list" | "crew_start" | "crew_list" | "captain_list" => &THREAD,
        "agent_handoff" | "thread_send" | "thread_read" | "thread_stop" | "thread_archive" | "crew_send" | "crew_read" | "crew_stop"
        | "crew_archive" => &SEND,
        "digest_set" | "agent_digest" | "captain_digest" | "schedule" => &glyphs::FILE_TEXT,
        "needs_you" | "ask_agent" | "ask_captain" => &FLAG,
        "report" => &glyphs::FILE_TEXT,
        n if n.contains("search") || n.contains("fetch") || n.contains("web") => &GLOBE,
        _ => &TOOLBOX,
    }
}

static TERMINAL: Icon = Icon {
    name: "helm-terminal",
    view: 16.0,
    body: r#"<path d="M3.5 5L7 8L3.5 11M8.5 11.5H12.5" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
};
static PENCIL: Icon = Icon {
    name: "helm-pencil",
    view: 16.0,
    body: r#"<path d="M3 13L3.6 10.2L10.8 3A1.4 1.4 0 0 1 12.8 5L5.6 12.2L3 13Z" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round" fill="none"/>"#,
};
static THREAD: Icon = Icon {
    name: "helm-thread",
    view: 16.0,
    body: r#"<circle cx="6" cy="6" r="2.2" stroke="currentColor" stroke-width="1.2" fill="none"/><path d="M2.5 12.5C2.8 10.6 4.2 9.5 6 9.5C7.8 9.5 9.2 10.6 9.5 12.5M10.5 4.2A2 2 0 0 1 10.5 8M11.5 9.6C12.6 10 13.3 10.9 13.5 12.5" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" fill="none"/>"#,
};
static SEND: Icon = Icon {
    name: "helm-send",
    view: 16.0,
    body: r#"<path d="M13 3L7 9M13 3L9 13L7 9L3 7L13 3Z" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round" stroke-linecap="round" fill="none"/>"#,
};
static FLAG: Icon = Icon {
    name: "helm-flag",
    view: 16.0,
    body: r#"<path d="M4 13.5V3M4 3.5H12L10.2 6.2L12 9H4" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round" stroke-linecap="round" fill="none"/>"#,
};
static GLOBE: Icon = Icon {
    name: "helm-globe",
    view: 16.0,
    body: r#"<circle cx="8" cy="8" r="5.2" stroke="currentColor" stroke-width="1.2" fill="none"/><path d="M2.8 8H13.2M8 2.8C9.6 4.6 9.6 11.4 8 13.2C6.4 11.4 6.4 4.6 8 2.8Z" stroke="currentColor" stroke-width="1.1" fill="none"/>"#,
};
static TOOLBOX: Icon = Icon {
    name: "helm-toolbox",
    view: 16.0,
    body: r#"<path d="M9.8 3.2A3 3 0 0 0 6 7L2.8 10.2A1.3 1.3 0 0 0 4.6 12L7.8 8.8A3 3 0 0 0 12.6 6.2L10.8 8L9.2 7.6L8.8 6L10.6 4.2A3 3 0 0 0 9.8 3.2Z" stroke="currentColor" stroke-width="1.1" stroke-linejoin="round" fill="none"/>"#,
};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum DiffKind {
    Add,
    Del,
    Ctx,
    Hunk,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DiffLine {
    pub kind: DiffKind,
    pub text: String,
}

/// The lines of an edit's diff: Pi's unified patch from the result when there is one, else
/// the call's old and new text (a running call, or an older helmd).
pub fn diff_lines(c: &Call) -> Vec<DiffLine> {
    if let Some(patch) = c.result.as_ref().and_then(|r| r.diff.as_ref()) {
        return parse_patch(patch);
    }
    let mut out = Vec::new();
    let mut pair = |old: Option<&str>, new: Option<&str>| {
        for l in old.unwrap_or("").lines() {
            out.push(DiffLine { kind: DiffKind::Del, text: l.to_string() });
        }
        for l in new.unwrap_or("").lines() {
            out.push(DiffLine { kind: DiffKind::Add, text: l.to_string() });
        }
    };
    pair(arg(&c.args, "oldText").or_else(|| arg(&c.args, "old_string")), arg(&c.args, "newText").or_else(|| arg(&c.args, "new_string")));
    if let Some(edits) = c.args.get("edits").and_then(Value::as_array) {
        for e in edits {
            pair(arg(e, "oldText"), arg(e, "newText"));
        }
    }
    out
}

pub fn parse_patch(patch: &str) -> Vec<DiffLine> {
    let mut out = Vec::new();
    for l in patch.lines() {
        let (kind, text) = if l.starts_with("---") || l.starts_with("+++") || l.starts_with("diff ") || l.starts_with("Index") {
            continue;
        } else if l.starts_with("@@") {
            (DiffKind::Hunk, l)
        } else if let Some(t) = l.strip_prefix('+') {
            (DiffKind::Add, t)
        } else if let Some(t) = l.strip_prefix('-') {
            (DiffKind::Del, t)
        } else if let Some(t) = l.strip_prefix(' ') {
            (DiffKind::Ctx, t)
        } else {
            continue;
        };
        out.push(DiffLine { kind, text: text.to_string() });
    }
    out
}

pub fn diff_counts(lines: &[DiffLine]) -> (usize, usize) {
    (lines.iter().filter(|l| l.kind == DiffKind::Add).count(), lines.iter().filter(|l| l.kind == DiffKind::Del).count())
}

/// The first `max` lines, and how many more there are.
pub fn clip_lines(t: &str, max: usize) -> (String, usize) {
    let n = t.lines().count();
    if n <= max {
        return (t.trim_end().to_string(), 0);
    }
    (t.lines().take(max).collect::<Vec<_>>().join("\n"), n - max)
}

/// `7ms`, `2.1s`, `1m 5s`.
pub fn duration(ms: u64) -> String {
    match ms {
        0..=999 => format!("{ms}ms"),
        1000..=59_999 => format!("{:.1}s", ms as f64 / 1000.0),
        _ => format!("{}m {}s", ms / 60_000, ms % 60_000 / 1000),
    }
}

fn tokens(n: u64) -> String {
    if n >= 1000 { format!("{:.1}k", n as f64 / 1000.0) } else { n.to_string() }
}

/// `claude-sonnet-5-5 · 12 in · 94.6k cached · 1.2k cache write · 820 out · $0.04`
///
/// "in" is uncached input only. Cache reads (a tenth of the input price) and cache writes (1.25x)
/// are shown apart: summed into "in", a turn that read 280k from the cache looked like 280k of
/// fresh input, and a turn that rewrote the cache looked the same as one that read it.
pub fn footer_text(model: Option<&str>, u: &TranscriptUsage) -> String {
    let mut parts: Vec<String> = Vec::new();
    if let Some(m) = model {
        parts.push(m.to_string());
    }
    parts.push(format!("{} in", tokens(u.input)));
    if u.cache_read > 0 {
        parts.push(format!("{} cached", tokens(u.cache_read)));
    }
    if u.cache_write > 0 {
        parts.push(format!("{} cache write", tokens(u.cache_write)));
    }
    parts.push(format!("{} out", tokens(u.output)));
    if u.cost_usd > 0.0 {
        parts.push(if u.cost_usd < 0.01 { "<$0.01".into() } else { format!("${:.2}", u.cost_usd) });
    }
    parts.join(" · ")
}

/// "Ran 6 tools" and what they were: `read ×3 · bash ×2 · edit`.
pub fn group_title(calls: &[Call]) -> (String, String) {
    let mut names: Vec<(String, usize)> = Vec::new();
    for c in calls {
        match names.iter_mut().find(|(n, _)| *n == c.name) {
            Some((_, k)) => *k += 1,
            None => names.push((c.name.clone(), 1)),
        }
    }
    let what = names.iter().map(|(n, k)| if *k > 1 { format!("{n} ×{k}") } else { n.clone() }).collect::<Vec<_>>().join(" · ");
    let running = calls.iter().any(|c| c.running);
    let title = if running { format!("Running {} tools", calls.len()) } else { format!("Ran {} tools", calls.len()) };
    (title, what)
}

/// A group opens by default when it is short, still running or has a failure.
pub fn group_open_by_default(calls: &[Call]) -> bool {
    calls.len() < GROUP_FROM || calls.iter().any(|c| c.running || c.result.as_ref().is_some_and(|r| r.is_error))
}

/// The "↓ New activity" pill: the user scrolled up, and items arrived since.
pub fn show_pill(scrolled_up: bool, seen: usize, len: usize) -> bool {
    scrolled_up && len > seen
}

pub fn pretty_json(v: &Value) -> String {
    serde_json::to_string_pretty(v).unwrap_or_default()
}

// ---------------------------------------------------------------- drawing

fn is_open(open: &OpenThread, key: &str, default: bool) -> bool {
    default != open.toggled.contains(key)
}

fn toggle(key: &str) -> impl Fn(&mut App) + 'static {
    let key = key.to_string();
    move |s: &mut App| s.toggle_block(&key)
}

/// Everything the inspector scrolls: the blocks, then the live step.
pub fn transcript(s: &App, k: &Kit, open: &OpenThread, live: Option<&ThreadActivity>, running: bool, role: &str) -> El {
    let items = open.read.as_ref().and_then(|r| r.transcript.as_ref());
    let to = crate::quote::To::Thread(open.id.clone());
    let mut list = col().key("thread-items");
    // An archived thread takes no message, so its text takes no comments.
    if open.read.as_ref().is_some_and(|r| r.thread.state != "archived") {
        list = crate::quote::source(list, "thread-items", to);
    }
    let mut list = list.w_full().gap(12.0).px(16.0).py(12.0).shrink();
    if let Some(err) = &open.error {
        list = list.child(para(text(err.clone()).font(k.ty.small).color(k.c.danger.icon)).selectable(true));
    }
    if let Some(tr) = items {
        if tr.truncated {
            list = list.child(
                Button::new("Load older messages")
                    .variant(ButtonVariant::Ghost)
                    .control_size(ControlSize::Small)
                    .on_press(|s: &mut App| s.load_older())
                    .build(k)
                    .key("thread-older"),
            );
        }
        for b in build_blocks(&tr.items, running) {
            let el = block(s, k, open, &b, role);
            // "Open conversation" landed here: an accent rule beside the turn that asked.
            list = list.child(if open.anchor.as_deref() == Some(b.key()) { anchored(k, b.key(), el) } else { el });
        }
    }
    if items.is_none() && open.error.is_none() {
        list = list.child(live_row(s, k, None));
    }
    // The picture is ahead of the thread's record when a turn just ended.
    let resting = live.is_some_and(|a| a.waits() || a.left_on());
    if (running && !resting) || live.is_some_and(|a| a.starting()) {
        list = list.child(live_row(s, k, live));
    }
    list = list.children(live.and_then(|a| crate::waiting::cards(s, k, a)));
    list
}

/// The block a needs-you item's "Open conversation" scrolled to, with a rule and a label.
fn anchored(k: &Kit, key: &str, body: El) -> El {
    let label = line(text("⚑ Asked here").font(k.ty.small_medium).color(k.c.warning.icon));
    col()
        .key(format!("{key}-anchor"))
        .w_full()
        .shrink()
        .gap(6.0)
        .padding(8.0)
        .radius(12.0)
        .border(1.0, k.c.warning.icon.alpha(0.55))
        .child(label)
        .child(body)
}

fn live_row(s: &App, k: &Kit, live: Option<&ThreadActivity>) -> El {
    let now = crate::activity::now_ms();
    let (what, info, step) = match live {
        Some(a) => (running_label(&a.doing), a.info(now), a.step_for(now)),
        None => ("Working…".to_string(), String::new(), None),
    };
    let mut r = row()
        .key("thread-live")
        .w_full()
        .gap(8.0)
        .center_y()
        .child(Spinner::new().size(12.0).color(k.c.icon_muted).build(k))
        .child(line(text(what).font(k.ty.small).color(k.c.text_muted)).grow(1.0));
    // How long the current command has run and its cancel, apart from the turn's total on the right.
    if let Some((for_, long)) = step {
        r = r.child(text(format!("for {for_}")).font(k.ty.small.mono()).color(if long { k.c.warning.icon } else { k.c.text_muted }));
    }
    if let Some(a) = live
        && let Some(call) = crate::steer::current_command(a).and_then(|c| c.tool_call_id.as_deref())
    {
        r = r.child(crate::steer::cancel_call(s, k, &a.thread_id, call).key("cancel-live"));
    }
    r.child(text(info).font(k.ty.small.mono()).color(k.c.text_faint))
}

/// The activity view's `doing` ("running npm test", "thinking") as a current step: "Running `npm test`…".
pub fn running_label(doing: &str) -> String {
    match doing.split_once(' ') {
        Some(("running", cmd)) => format!("Running `{cmd}`…"),
        Some((verb, rest)) if matches!(verb, "reading" | "editing" | "writing" | "searching") => {
            format!("{}{} `{rest}`…", verb[..1].to_uppercase(), &verb[1..])
        }
        _ if doing.ends_with('…') => doing.to_string(),
        _ => {
            let mut c = doing.chars();
            let d: String = c.next().map(|f| f.to_uppercase().chain(c).collect()).unwrap_or_default();
            format!("{d}…")
        }
    }
}

/// A thread's own text, with its agent's commit hashes linked (`commits.rs`).
fn thread_markdown(s: &App, open: &OpenThread, src: &str) -> rune_kit::Markdown {
    match open.read.as_ref() {
        Some(r) => links::agent_markdown(s, &r.thread.agent_id, src),
        None => links::markdown(src.to_string()),
    }
}

fn block(s: &App, k: &Kit, open: &OpenThread, b: &Block, role: &str) -> El {
    match b {
        Block::User { key, text: body } => {
            let who = if role == "thread" { "Agent" } else { "You" };
            col()
                .key(key.clone())
                .w_full()
                .shrink()
                .gap(4.0)
                .px(12.0)
                .py(8.0)
                .radius(10.0)
                .fill(k.c.surface_raised_base)
                .child(text(who).font(k.ty.small_medium).color(k.c.text_faint))
                .child(para(text(clip_lines(body, 400).0).font(k.ty.ui).color(k.c.text_base)).selectable(true))
        }
        Block::Card { key, title, sub, body } => card(k, open, key, title, sub, body),
        Block::Assistant { key, text: body } => {
            let mut c = col().key(key.clone()).w_full().shrink().gap(6.0).child(thread_markdown(s, open, body).selectable(true).build(k));
            if let Some(cards) = crate::artifacts::cards(s, k, key, body) {
                c = c.child(cards);
            }
            c
        }
        Block::Thinking { key, text: body } => thinking(k, open, key, body),
        Block::Tools { key, calls } => tools(s, k, open, key, calls),
        Block::Divider { key, summary, tokens_before } => divider(k, open, key, summary, *tokens_before),
        Block::Notice { key, text: msg, error } => {
            let (bg, fg, border) =
                if *error { (k.c.danger.bg, k.c.danger.fg, k.c.danger.border) } else { (k.c.surface_weak, k.c.text_muted, k.c.border_weak) };
            // An error about the login: "Sign in again" right here.
            let fix = open
                .read
                .as_ref()
                .filter(|_| *error && crate::login_fix::is_login_error(msg))
                .and_then(|r| crate::login_fix::inline_fix(s, k, &format!("{key}-fix"), &r.thread.agent_id));
            col()
                .key(key.clone())
                .w_full()
                .shrink()
                .gap(6.0)
                .px(10.0)
                .py(6.0)
                .radius(8.0)
                .fill(bg)
                .border(1.0, border)
                .child(para(text(msg.clone()).font(k.ty.small).color(fg)).selectable(true))
                .children(fix.map(|b| row().w_full().child(b)))
        }
        Block::Footer { key, text: t } => line(text(t.clone()).key(key.clone()).font(k.ty.small.mono()).color(k.c.text_faint)),
    }
}

fn chevron(k: &Kit, open: bool) -> El {
    icon(if open { &glyphs::CHEVRON_DOWN } else { &glyphs::CARET_RIGHT }, 12.0).color(k.c.icon_muted)
}

fn header_row(k: &Kit) -> El {
    row().w_full().gap(8.0).center_y().px(8.0).py(5.0).radius(6.0).hover_fill(k.c.surface_raised_hover)
}

fn card(k: &Kit, open: &OpenThread, key: &str, title: &str, sub: &str, body: &str) -> El {
    let expanded = is_open(open, key, false);
    let mut head =
        row().w_full().gap(8.0).center_y().child(chevron(k, expanded)).child(text(title.to_string()).font(k.ty.small_medium).color(k.c.text_muted));
    if !sub.is_empty() {
        head = head.child(line(text(format!("· {sub}")).font(k.ty.small.mono()).color(k.c.text_faint)).grow(1.0));
    }
    let mut c = col()
        .key(key.to_string())
        .w_full()
        .shrink()
        .gap(6.0)
        .px(10.0)
        .py(8.0)
        .radius(8.0)
        .fill(k.c.surface_weak)
        .border(1.0, k.c.border_weak)
        .child(head.key(format!("{key}-head")).on_press(toggle(key)));
    c = if expanded {
        c.child(links::markdown(body.to_string()).selectable(true).build(k))
    } else {
        c.child(line(text(flat(&plain(body), 200)).font(k.ty.small).color(k.c.text_faint)))
    };
    c
}

fn thinking(k: &Kit, open: &OpenThread, key: &str, body: &str) -> El {
    thinking_block(k, key, body, is_open(open, key, false), toggle(key))
}

/// A collapsible "Thinking" block: also used by the Orchestrator transcript, with its own open state.
pub(crate) fn thinking_block(k: &Kit, key: &str, body: &str, expanded: bool, on_toggle: impl Fn(&mut App) + 'static) -> El {
    let head = row()
        .key(format!("{key}-head"))
        .gap(6.0)
        .center_y()
        .child(chevron(k, expanded))
        .child(text("Thinking").font(k.ty.small.italic()).color(k.c.text_faint))
        .on_press(on_toggle);
    let mut c = col().key(key.to_string()).w_full().shrink().gap(4.0).child(head);
    if expanded {
        c = c.child(
            col()
                .w_full()
                .shrink()
                .px(10.0)
                .py(2.0)
                .child(para(text(body.to_string()).font(k.ty.small.italic()).color(k.c.text_faint)).selectable(true)),
        );
    }
    c
}

fn divider(k: &Kit, open: &OpenThread, key: &str, summary: &str, tokens_before: Option<u64>) -> El {
    let expanded = is_open(open, key, false);
    let rule = || el().h(1.0).grow(1.0).fill(k.c.border_weak);
    let mut label = "Context compacted · summary".to_string();
    if let Some(t) = tokens_before {
        label = format!("Context compacted · {} tokens summarised", tokens(t));
    }
    let head = row()
        .key(format!("{key}-head"))
        .w_full()
        .gap(8.0)
        .center_y()
        .child(rule())
        .child(chevron(k, expanded))
        .child(text(label).font(k.ty.small).color(k.c.text_faint).truncate().shrink().min_w(0.0))
        .child(rule())
        .on_press(toggle(key));
    let mut c = col().key(key.to_string()).w_full().shrink().gap(8.0).child(head);
    if expanded {
        c = c.child(
            col()
                .w_full()
                .shrink()
                .px(12.0)
                .py(8.0)
                .radius(8.0)
                .fill(k.c.surface_weak)
                .child(links::markdown(summary.to_string()).selectable(true).build(k)),
        );
    }
    c
}

fn tools(s: &App, k: &Kit, open: &OpenThread, key: &str, calls: &[Call]) -> El {
    if calls.len() == 1 {
        return call_view(s, k, open, &calls[0]);
    }
    let expanded = is_open(open, key, group_open_by_default(calls));
    let (title, what) = group_title(calls);
    let failed = calls.iter().filter(|c| c.result.as_ref().is_some_and(|r| r.is_error)).count();
    let total: u64 = calls.iter().filter_map(|c| c.result.as_ref().and_then(|r| r.duration_ms)).sum();
    let running = calls.iter().any(|c| c.running);
    let mut head = header_row(k)
        .key(format!("{key}-head"))
        .child(chevron(k, expanded))
        .child(text(title).font(k.ty.small_medium).color(k.c.text_muted))
        .child(line(text(format!("· {what}")).font(k.ty.small).color(k.c.text_faint)).grow(1.0));
    if failed > 0 {
        head = head.child(text(format!("{failed} failed")).font(k.ty.small).color(k.c.danger.icon));
    }
    if running {
        head = head.child(Spinner::new().size(10.0).color(k.c.icon_muted).build(k));
    } else if total > 0 {
        head = head.child(text(duration(total)).font(k.ty.small.mono()).color(k.c.text_faint));
    }
    let mut c = col().key(key.to_string()).w_full().shrink().gap(2.0).child(head.on_press(toggle(key)));
    if expanded {
        let mut inner = col().w_full().shrink().gap(2.0).pl(12.0);
        for call in calls {
            inner = inner.child(call_view(s, k, open, call));
        }
        c = c.child(inner);
    }
    c
}

fn call_view(s: &App, k: &Kit, open: &OpenThread, c: &Call) -> El {
    let key = format!("call-{}", if c.id.is_empty() { c.name.clone() } else { c.id.clone() });
    let expanded = is_open(open, &key, false);
    let failed = c.result.as_ref().is_some_and(|r| r.is_error);
    let ink = if failed { k.c.danger.icon } else { k.c.icon_muted };
    let mut head = header_row(k)
        .key(format!("{key}-head"))
        .child(icon(icon_of(&c.name), 14.0).color(ink))
        .child(line(text(summary(c)).font(k.ty.small.mono()).color(if failed { k.c.danger.fg } else { k.c.text_muted })).grow(1.0));
    if let Some(ms) = c.result.as_ref().and_then(|r| r.duration_ms) {
        head = head.child(text(duration(ms)).font(k.ty.small.mono()).color(k.c.text_faint));
    }
    head = head.child(if c.running {
        Spinner::new().size(10.0).color(k.c.icon_muted).build(k)
    } else if failed {
        icon(&glyphs::CIRCLE_X, 12.0).color(k.c.danger.icon)
    } else if c.result.is_some() {
        icon(&glyphs::CHECK_SMALL, 12.0).color(k.c.success.icon)
    } else {
        el().size(12.0, 12.0)
    });
    if c.running && c.name == "bash" && !c.id.is_empty() {
        head = head.child(crate::steer::cancel_call(s, k, &open.id, &c.id));
    }
    let mut col_ = col().key(key.clone()).w_full().shrink().gap(4.0).child(head.on_press(toggle(&key)));
    if expanded {
        col_ = col_.child(call_details(s, k, open, &key, c));
    }
    col_
}

fn code(k: &Kit, body: String, color: rune::Color) -> El {
    para(text(body).font(k.ty.small.mono()).color(color)).selectable(true)
}

fn code_box(k: &Kit) -> El {
    col().w_full().shrink().gap(2.0).px(10.0).py(8.0).radius(6.0).fill(k.c.surface_weak)
}

fn show_all(k: &Kit, key: &str, more: usize, all: bool) -> Option<El> {
    if more == 0 && !all {
        return None;
    }
    let label = if all { "show less".to_string() } else { format!("show all · {more} more lines") };
    Some(row().key(format!("{key}-all")).child(text(label).font(k.ty.small).color(k.c.text_accent)).on_press(toggle(&format!("all:{key}"))))
}

fn call_details(s: &App, k: &Kit, open: &OpenThread, key: &str, c: &Call) -> El {
    let a = &c.args;
    let all = open.toggled.contains(&format!("all:{key}"));
    let out_text = c.result.as_ref().map(|r| r.text.as_str()).unwrap_or("");
    let mut d = col().w_full().shrink().gap(6.0).pl(8.0);
    match c.name.as_str() {
        "bash" => {
            d = d.child(code_box(k).child(code(k, format!("$ {}", arg(a, "command").unwrap_or("")), k.c.text_base)));
            if !out_text.is_empty() {
                let (shown, more) = if all { (out_text.trim_end().to_string(), 0) } else { clip_lines(out_text, OUTPUT_LINES) };
                let failed = c.result.as_ref().is_some_and(|r| r.is_error);
                d = d.child(code_box(k).child(code(k, shown, if failed { k.c.danger.fg } else { k.c.text_muted })));
                if let Some(b) = show_all(k, key, more, all) {
                    d = d.child(b);
                }
            }
        }
        "edit" => {
            let lines = diff_lines(c);
            let n = lines.len();
            let shown: Vec<&DiffLine> = if all { lines.iter().collect() } else { lines.iter().take(DIFF_LINES).collect() };
            let mut b = col().w_full().shrink().py(4.0).radius(6.0).fill(k.c.surface_weak);
            b = b.child(line(text(path_of(a).to_string()).font(k.ty.small.mono()).color(k.c.text_faint)).px(10.0).pb(2.0));
            for l in shown {
                let (sign, fg, bg) = match l.kind {
                    DiffKind::Add => ("+", k.c.success.fg, Some(k.c.success.bg)),
                    DiffKind::Del => ("-", k.c.danger.fg, Some(k.c.danger.bg)),
                    DiffKind::Ctx => (" ", k.c.text_faint, None),
                    DiffKind::Hunk => ("", k.c.text_accent, None),
                };
                let mut r = row()
                    .w_full()
                    .shrink()
                    .px(10.0)
                    .child(para(text(format!("{sign}{}", l.text)).font(k.ty.small.mono()).color(fg)).selectable(true));
                if let Some(bg) = bg {
                    r = r.fill(bg);
                }
                b = b.child(r);
            }
            d = d.child(b);
            if let Some(btn) = show_all(k, key, n.saturating_sub(DIFF_LINES), all) {
                d = d.child(btn);
            }
            if c.result.as_ref().is_some_and(|r| r.is_error) {
                d = d.child(code(k, out_text.to_string(), k.c.danger.fg));
            }
        }
        "read" => {
            d = d.child(line(text(summary(c).trim_start_matches("Read ").to_string()).font(k.ty.small.mono()).color(k.c.text_faint)));
            if !out_text.is_empty() {
                // The content stays folded: a read is rarely what one looks at.
                let n = out_text.lines().count();
                if all {
                    d = d.child(code_box(k).child(code(k, out_text.trim_end().to_string(), k.c.text_muted)));
                }
                d = d.child(
                    row()
                        .key(format!("{key}-all"))
                        .child(
                            text(if all { "hide content".to_string() } else { format!("show content · {n} lines") })
                                .font(k.ty.small)
                                .color(k.c.text_accent),
                        )
                        .on_press(toggle(&format!("all:{key}"))),
                );
            }
        }
        _ => {
            d = d.child(label_text(k, "Arguments")).child(code_box(k).child(code(k, pretty_json(a), k.c.text_muted)));
            if !out_text.is_empty() {
                let (shown, more) = if all { (out_text.trim_end().to_string(), 0) } else { clip_lines(out_text, OUTPUT_LINES) };
                let failed = c.result.as_ref().is_some_and(|r| r.is_error);
                d = d.child(label_text(k, "Result")).child(code_box(k).child(code(k, shown, if failed { k.c.danger.fg } else { k.c.text_muted })));
                if let Some(b) = show_all(k, key, more, all) {
                    d = d.child(b);
                }
            }
        }
    }
    if let Some(r) = &c.result {
        for (i, img) in r.images.iter().enumerate() {
            d = d.child(result_image(s, k, &format!("{key}-img-{i}"), img));
        }
    }
    d
}

/// An image a tool returned: a thumbnail at most 320 points high that opens in the lightbox.
fn result_image(s: &App, k: &Kit, key: &str, img: &ImageRef) -> El {
    const MAX_H: f32 = 320.0;
    let what = crate::attach::describe(img.name.as_deref(), img.size());
    let (w, h) = match img.size() {
        Some((iw, ih)) if iw > 0 && ih > 0 => {
            let h = (ih as f32).min(MAX_H);
            (h * iw as f32 / ih as f32, h)
        }
        _ => (MAX_H, MAX_H),
    };
    let tile = el().key(key.to_string()).w_full().max_w(w).h(h).radius(6.0).help(what.clone());
    match s.media.pixels(img) {
        Some(px) => {
            let r = img.clone();
            tile.pixels_fit(&px, rune::SurfaceFit::Fit)
                .role("button")
                .label(format!("Open image {what}"))
                .focusable(true)
                .cursor(rune::Cursor::Pointer)
                .help(format!("{what} · {}", crate::lightbox::ENLARGE))
                .on_press(move |s: &mut App| s.view_image(&r))
        }
        None => tile.center().child(text(what).font(k.ty.small).color(k.c.text_faint).truncate().px(8.0)),
    }
}

fn label_text(k: &Kit, t: &str) -> El {
    text(t.to_string()).font(k.ty.small_medium).color(k.c.text_faint)
}

// ---------------------------------------------------------------- tests

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn item(v: Value) -> TranscriptItem {
        serde_json::from_value(v).unwrap()
    }

    fn call(name: &str, args: Value) -> Call {
        Call { id: "c".into(), name: name.into(), args, result: None, running: false }
    }

    #[test]
    fn blocks_keep_session_order_oldest_first() {
        let items = vec![
            item(json!({ "entryId": "a", "role": "user", "text": "brief" })),
            item(
                json!({ "entryId": "b", "role": "assistant", "text": "first", "toolCalls": [{ "id": "1", "name": "read", "args": { "path": "x" } }] }),
            ),
            item(json!({ "entryId": "c", "role": "tool", "toolName": "read", "toolCallId": "1", "text": "body" })),
            item(json!({ "entryId": "d", "role": "assistant", "text": "last" })),
        ];
        let keys: Vec<String> = build_blocks(&items, false).iter().map(|b| b.key().to_string()).collect();
        assert_eq!(keys, ["t-a", "t-b-text", "t-b-tools", "t-d-text"]);
    }

    #[test]
    fn a_message_helmd_cut_says_so_and_a_whole_table_report_is_kept() {
        let table =
            "| Concern | Effect |\n| --- | --- |\n| Paths | `Issue \\| Pointer` tree with `path` |\n| JSON | Derived `toCodecJson` |\n\nDone.";
        let items = vec![
            item(json!({ "entryId": "a", "role": "assistant", "text": "| Paths | `Iss…", "textChars": 7948 })),
            item(json!({ "entryId": "b", "role": "user", "text": "long…", "textChars": 1200 })),
            item(json!({ "entryId": "c", "role": "assistant", "text": table })),
        ];
        let blocks = build_blocks(&items, false);
        let keys: Vec<&str> = blocks.iter().map(|b| b.key()).collect();
        assert_eq!(keys, ["t-a-text", "t-a-cut", "t-b", "t-b-cut", "t-c-text"]);
        let Block::Notice { text, error, .. } = &blocks[1] else { panic!("{:?}", blocks[1].key()) };
        assert!(!error);
        assert!(text.contains("showing 14 of 7,948 characters"), "{text}");
        let Block::Assistant { text, .. } = &blocks[4] else { panic!() };
        assert_eq!(text, table, "the table and what follows it reach the renderer whole");
    }

    #[test]
    fn an_entry_anchors_to_its_block_or_the_group_that_holds_its_calls() {
        let items = vec![
            item(json!({ "entryId": "a", "role": "user", "text": "brief" })),
            item(json!({ "entryId": "b", "role": "assistant", "toolCalls": [{ "id": "1", "name": "read", "args": {} }] })),
            item(json!({ "entryId": "c", "role": "tool", "toolName": "read", "toolCallId": "1", "text": "body" })),
            item(json!({ "entryId": "d", "role": "assistant", "toolCalls": [{ "id": "2", "name": "needs_you", "args": {} }] })),
            item(json!({ "entryId": "e", "role": "assistant", "text": "Asked.", "toolCalls": [{ "id": "3", "name": "read", "args": {} }] })),
        ];
        assert_eq!(anchor_key(&items, "a").as_deref(), Some("t-a"));
        assert_eq!(anchor_key(&items, "b").as_deref(), Some("t-b-tools"));
        // d's call joined b's group: the anchor is that group.
        assert_eq!(anchor_key(&items, "d").as_deref(), Some("t-b-tools"));
        assert_eq!(anchor_key(&items, "e").as_deref(), Some("t-e-text"));
        assert_eq!(anchor_key(&items, "gone"), None);
    }

    #[test]
    fn results_attach_by_call_id_and_the_last_group_runs_while_live() {
        let items = vec![
            item(json!({ "entryId": "b", "role": "assistant", "toolCalls": [
                { "id": "1", "name": "bash", "args": { "command": "a" } }, { "id": "2", "name": "bash", "args": { "command": "b" } }] })),
            item(json!({ "entryId": "c", "role": "tool", "toolName": "bash", "toolCallId": "2", "text": "two", "durationMs": 5, "isError": true })),
        ];
        let Block::Tools { calls, .. } = &build_blocks(&items, true)[0] else { panic!() };
        assert!(calls[0].result.is_none() && calls[0].running);
        assert_eq!(calls[1].result.as_ref().unwrap().text, "two");
        assert!(!calls[1].running);
        let Block::Tools { calls, .. } = &build_blocks(&items, false)[0] else { panic!() };
        assert!(!calls[0].running);
    }

    #[test]
    fn tool_calls_across_messages_group_until_text_breaks_them() {
        let call_msg = |id: &str| item(json!({ "entryId": id, "role": "assistant", "toolCalls": [{ "id": id, "name": "read", "args": {} }] }));
        let items = vec![call_msg("1"), call_msg("2"), item(json!({ "entryId": "3", "role": "assistant", "text": "hm" })), call_msg("4")];
        let blocks = build_blocks(&items, false);
        let sizes: Vec<usize> = blocks.iter().filter_map(|b| if let Block::Tools { calls, .. } = b { Some(calls.len()) } else { None }).collect();
        assert_eq!(sizes, [2, 1]);
    }

    #[test]
    fn group_titles_and_default_state() {
        let mut calls = vec![call("read", json!({})), call("read", json!({})), call("bash", json!({}))];
        let (title, what) = group_title(&calls);
        assert_eq!((title.as_str(), what.as_str()), ("Ran 3 tools", "read ×2 · bash"));
        assert!(!group_open_by_default(&calls), "a quiet run of three collapses");
        calls[2].result = Some(CallResult { text: String::new(), is_error: true, duration_ms: None, diff: None, images: vec![] });
        assert!(group_open_by_default(&calls), "a failure keeps it open");
        calls[2].result = None;
        calls[2].running = true;
        assert!(group_open_by_default(&calls));
        assert_eq!(group_title(&calls).0, "Running 3 tools");
    }

    #[test]
    fn summaries_read_like_the_tool_did_it() {
        assert_eq!(summary(&call("read", json!({ "path": "app/src/view.rs", "offset": 120, "limit": 61 }))), "Read app/src/view.rs:120-180");
        assert_eq!(summary(&call("read", json!({ "path": "a.md" }))), "Read a.md");
        assert_eq!(summary(&call("bash", json!({ "command": "mise run check\n  && echo ok" }))), "$ mise run check && echo ok");
        assert_eq!(summary(&call("edit", json!({ "path": "src/x.ts", "oldText": "a\nb", "newText": "c" }))), "Edit src/x.ts (+1 −2)");
        assert_eq!(summary(&call("write", json!({ "path": "n.rs", "content": "a\nb\nc\n" }))), "Write n.rs (3 lines)");
        assert_eq!(summary(&call("grep", json!({ "pattern": "fn main", "path": "src" }))), "Grep \"fn main\" in src");
        assert_eq!(summary(&call("crew_start", json!({ "name": "Fix wrapping", "kind": "simple" }))), "crew_start \"Fix wrapping\" (simple)");
        assert_eq!(summary(&call("crew_send", json!({ "threadId": "helm-25", "message": "go on" }))), "crew_send helm-25 \"go on\"");
        assert_eq!(summary(&call("needs_you", json!({ "action": "add", "text": "Merge it?" }))), "needs_you add \"Merge it?\"");
        assert_eq!(summary(&call("digest_set", json!({ "headline": "All quiet" }))), "digest_set \"All quiet\"");
        assert_eq!(summary(&call("web_search", json!({ "query": "rune ui" }))), "Search \"rune ui\"");
        assert_eq!(summary(&call("mystery", json!({ "n": 3 }))), "mystery n=3");
        assert_eq!(summary(&call("mystery", json!({}))), "mystery");
    }

    #[test]
    fn diffs_come_from_the_patch_or_from_the_arguments() {
        let patch = "--- a/x\n+++ b/x\n@@ -1,3 +1,3 @@\n keep\n-old\n+new\n+more\n\\ No newline at end of file\n";
        let lines = parse_patch(patch);
        let kinds: Vec<DiffKind> = lines.iter().map(|l| l.kind).collect();
        assert_eq!(kinds, [DiffKind::Hunk, DiffKind::Ctx, DiffKind::Del, DiffKind::Add, DiffKind::Add]);
        assert_eq!(diff_counts(&lines), (2, 1));
        let mut c = call("edit", json!({ "path": "x", "oldText": "old", "newText": "new\nmore" }));
        assert_eq!(diff_counts(&diff_lines(&c)), (2, 1));
        c.result = Some(CallResult { text: "ok".into(), is_error: false, duration_ms: None, diff: Some(patch.into()), images: vec![] });
        assert_eq!(diff_lines(&c), lines);
        let multi = call("edit", json!({ "path": "x", "edits": [{ "oldText": "a", "newText": "b" }, { "oldText": "c", "newText": "d" }] }));
        assert_eq!(diff_counts(&diff_lines(&multi)), (2, 2));
    }

    #[test]
    fn long_output_is_clipped_to_twenty_lines() {
        let t: String = (1..=50).map(|i| format!("line {i}\n")).collect();
        let (shown, more) = clip_lines(&t, OUTPUT_LINES);
        assert_eq!((shown.lines().count(), more), (20, 30));
        assert_eq!(clip_lines("a\nb\n", 20), ("a\nb".to_string(), 0));
    }

    #[test]
    fn helm_messages_become_labelled_cards() {
        let (t, sub, body) = card_of("[helm] Crew report\n\n## Fix wrapping (`helm-25`) finished its turn\n\nDone.").unwrap();
        assert_eq!((t.as_str(), sub.as_str()), ("Thread report", "helm-25"));
        assert!(body.starts_with("## Fix wrapping"));
        let (t, sub, _) = card_of("[helm] Crew reports (2, batched while you were busy)\n## A (`h-1`) failed\n## B (`h-2`) stopped").unwrap();
        assert_eq!((t.as_str(), sub.as_str()), ("Thread reports", "h-1, h-2"));
        let (t, sub, _) = card_of("[helm] You are the new captain \"Warp\" (id `warp`). First turn.").unwrap();
        assert_eq!((t.as_str(), sub.as_str()), ("Agent brief", "Warp"));
        let (t, sub, _) = card_of("[helm] You are the new captain \"Warp\" (id `warp`).").unwrap();
        assert_eq!((t.as_str(), sub.as_str()), ("Agent brief", "Warp"));
        let (t, _, _) = card_of("[helm] Thread report\n\n## X (`h-9`) finished").unwrap();
        assert_eq!(t, "Thread report");
        let (t, sub, _) = card_of("[helm] The user answered your needs-you item `n-3`: yes").unwrap();
        assert_eq!((t.as_str(), sub.as_str()), ("Needs-you answer", "n-3"));
        assert!(card_of("plain message").is_none());
    }

    #[test]
    fn a_finished_turn_gets_one_footer_summing_its_model_calls() {
        let usage = |i: u64, o: u64, c: f64| json!({ "input": i, "output": o, "cacheRead": 0, "cacheWrite": 0, "costUsd": c });
        let items = vec![
            item(json!({ "entryId": "a", "role": "assistant", "model": "m", "usage": usage(1000, 100, 0.01), "stopReason": "toolUse",
                         "toolCalls": [{ "id": "1", "name": "bash", "args": {} }] })),
            item(json!({ "entryId": "b", "role": "tool", "toolName": "bash", "toolCallId": "1", "text": "x" })),
            item(json!({ "entryId": "c", "role": "assistant", "text": "done", "model": "m", "usage": usage(1500, 200, 0.02), "stopReason": "stop" })),
        ];
        let blocks = build_blocks(&items, false);
        let Some(Block::Footer { text, .. }) = blocks.last() else { panic!("{blocks:?}") };
        assert_eq!(text, "m · 2.5k in · 300 out · $0.03");
        assert_eq!(blocks.iter().filter(|b| matches!(b, Block::Footer { .. })).count(), 1);
    }

    #[test]
    fn the_footer_shows_cache_reads_and_writes_apart_from_input() {
        // podcast-studio-11's "285.0k in" turn after the restart: one cache rewrite, two reads.
        let usage = |i: u64, r: u64, w: u64, o: u64| json!({ "input": i, "output": o, "cacheRead": r, "cacheWrite": w, "costUsd": 0.0 });
        let items = vec![
            item(json!({ "entryId": "a", "role": "assistant", "model": "m", "usage": usage(4, 11169, 83411, 213), "stopReason": "toolUse",
                         "toolCalls": [{ "id": "1", "name": "bash", "args": {} }] })),
            item(json!({ "entryId": "b", "role": "tool", "toolName": "bash", "toolCallId": "1", "text": "x" })),
            item(
                json!({ "entryId": "c", "role": "assistant", "text": "done", "model": "m", "usage": usage(4, 189382, 1074, 158), "stopReason": "stop" }),
            ),
        ];
        let blocks = build_blocks(&items, false);
        let Some(Block::Footer { text, .. }) = blocks.last() else { panic!("{blocks:?}") };
        assert_eq!(text, "m · 8 in · 200.6k cached · 84.5k cache write · 371 out");
    }

    #[test]
    fn errors_and_compaction_show_up() {
        let items = vec![
            item(json!({ "entryId": "a", "role": "summary", "text": "sum", "tokensBefore": 90000 })),
            item(json!({ "entryId": "b", "role": "assistant", "stopReason": "error", "errorMessage": "overloaded" })),
            item(json!({ "entryId": "c", "role": "assistant", "stopReason": "aborted" })),
        ];
        let blocks = build_blocks(&items, false);
        assert!(matches!(&blocks[0], Block::Divider { tokens_before: Some(90000), .. }));
        assert!(matches!(&blocks[1], Block::Notice { text, error: true, .. } if text == "The model failed: overloaded"));
        assert!(matches!(&blocks[2], Block::Notice { text, .. } if text == "Stopped."));
    }

    #[test]
    fn formatting_helpers() {
        assert_eq!(duration(7), "7ms");
        assert_eq!(duration(2100), "2.1s");
        assert_eq!(duration(65_000), "1m 5s");
        assert_eq!(running_label("running npm test"), "Running `npm test`…");
        assert_eq!(running_label("thinking"), "Thinking…");
        assert_eq!(running_label("editing src/a.ts"), "Editing `src/a.ts`…");
        assert!(show_pill(true, 3, 4) && !show_pill(false, 3, 4) && !show_pill(true, 4, 4));
    }
}
