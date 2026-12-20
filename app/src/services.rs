//! ` ```services ` fences: one change that crosses processes (app ↔ helmd ↔ pi child ↔ store),
//! traced as numbered messages between participants, each with the state it changes. Static: no
//! stepper; every message is a row.
//!
//! ````md
//! ```services [Create a thread from the app]
//! participant app "Helm app"
//! participant helmd
//! participant store
//! app -> helmd: thread.create [[src/daemon/threads.ts#createThread]]
//!   store.tasks: +helm-12
//! helmd --> app: { threadId }
//! ```
//! ````
//!
//! In a review guide ([`view`], from `review/callstack.rs`) the block is drawn natively: a header
//! row of participant columns, then one row per message: its number, an arrow from the sender's
//! column to the receiver's with the label above it, and its state deltas in a column beside it.
//! A message with a `[[path#symbol]]` ref helmd resolved goes to its hunk on a click.
//!
//! A markdown artifact draws it as text ([`expand_doc`], `artifacts.rs`, so find and comments keep
//! counting bytes in the text drawn): a `sequenceDiagram` with numbered messages and a table of
//! the state each step changes.
//!
//! The parser here is lenient (a participant a message names but nobody declared becomes a column;
//! a line it cannot read is skipped); helmd tells a guide's author what it skipped
//! (`src/daemon/review/services.ts`).

use std::borrow::Cow;
use std::collections::BTreeMap;

use rune::{Align, El, Tx, col, el, row, text};
use rune_kit::Kit;

use crate::protocol::ReviewSymbolRef;
use crate::state::App;
use crate::ui;

#[derive(Clone, Debug, PartialEq)]
pub struct Participant {
    pub id: String,
    pub label: String,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Message {
    /// Indexes into [`Block::participants`].
    pub from: usize,
    pub to: usize,
    pub label: String,
    /// `-->`: a reply, drawn fainter.
    pub reply: bool,
    pub refs: Vec<String>,
    /// `store.tasks: +helm-12`, as `("store.tasks", "+helm-12")`.
    pub deltas: Vec<(String, String)>,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Block {
    pub title: Option<String>,
    pub participants: Vec<Participant>,
    pub messages: Vec<Message>,
}

impl Block {
    fn has_state(&self) -> bool {
        self.messages.iter().any(|m| !m.deltas.is_empty())
    }
}

/// The info string as a services header (`services [Title]`): `Some(title)`, or None for another fence.
pub fn header(info: &str) -> Option<Option<String>> {
    let rest = info.trim_start().strip_prefix("services")?;
    if rest.chars().next().is_some_and(|c| !c.is_whitespace() && c != '[') {
        return None;
    }
    let rest = rest.trim();
    let title = rest.strip_prefix('[').and_then(|r| r.strip_suffix(']')).unwrap_or(rest).trim();
    Some((!title.is_empty()).then(|| title.to_string()))
}

/// `text` without its `[[ref]]`s, and the refs.
fn strip_refs(body: &str) -> (String, Vec<String>) {
    let mut refs = Vec::new();
    let mut plain = String::new();
    let mut rest = body;
    while let Some(a) = rest.find("[[") {
        let Some(b) = rest[a + 2..].find("]]") else { break };
        plain.push_str(&rest[..a]);
        let r = rest[a + 2..a + 2 + b].trim();
        if !r.is_empty() {
            refs.push(r.to_string());
        }
        rest = &rest[a + 2 + b + 2..];
    }
    plain.push_str(rest);
    (plain.split_whitespace().collect::<Vec<_>>().join(" "), refs)
}

/// `participant <id> ["Label"]` (or `service`): the id and label.
fn participant(line: &str) -> Option<(String, String)> {
    let rest = line.strip_prefix("participant ").or_else(|| line.strip_prefix("service "))?.trim();
    let (rest, _) = strip_refs(rest);
    let id: String = rest.chars().take_while(|c| !c.is_whitespace() && *c != '"').collect();
    if id.is_empty() {
        return None;
    }
    let after = rest[id.len()..].trim();
    let label = after.strip_prefix('"').and_then(|a| a.split('"').next()).map(str::trim).filter(|l| !l.is_empty());
    Some((id.clone(), label.map_or(id, str::to_string)))
}

/// `<from> -> <to>: <label>` (`-->` a reply; an optional `1.` before it): from, to, reply, the rest.
fn message(line: &str) -> Option<(&str, &str, bool, &str)> {
    let line = match line.split_once(['.', ')']) {
        Some((n, r)) if !n.is_empty() && n.chars().all(|c| c.is_ascii_digit()) && r.starts_with(' ') => r.trim_start(),
        _ => line,
    };
    let (head, rest) = line.split_once(':')?;
    let (from, to, reply) = match head.split_once("-->") {
        Some((f, t)) => (f, t, true),
        None => {
            let (f, t) = head.split_once("->")?;
            (f, t, false)
        }
    };
    let (from, to) = (from.trim(), to.trim());
    let ok = |s: &str| !s.is_empty() && !s.contains(char::is_whitespace);
    (ok(from) && ok(to)).then_some((from, to, reply, rest))
}

/// A block's body (the lines between its fences).
pub fn parse(title: Option<String>, lines: &[&str]) -> Block {
    let mut b = Block { title, participants: Vec::new(), messages: Vec::new() };
    let index = |b: &mut Block, id: &str| match b.participants.iter().position(|p| p.id == id) {
        Some(i) => i,
        None => {
            b.participants.push(Participant { id: id.to_string(), label: id.to_string() });
            b.participants.len() - 1
        }
    };
    for raw in lines {
        let line = raw.trim();
        if line.is_empty() || line.starts_with("%%") {
            continue;
        }
        if let Some((id, label)) = participant(line) {
            if !b.participants.iter().any(|p| p.id == id) {
                b.participants.push(Participant { id, label });
            }
            continue;
        }
        if let Some((from, to, reply, rest)) = message(line) {
            let (from, to) = (index(&mut b, from), index(&mut b, to));
            let (label, refs) = strip_refs(rest);
            b.messages.push(Message { from, to, label, reply, refs, deltas: Vec::new() });
            continue;
        }
        let Some(m) = b.messages.last_mut() else { continue };
        let split = line.find([':', '=']).map(|i| (line[..i].trim(), line[i + 1..].trim()));
        if let Some((key, change)) = split.filter(|(k, c)| k.contains('.') && !k.contains(char::is_whitespace) && !c.is_empty()) {
            m.deltas.push((key.to_string(), change.to_string()));
        }
    }
    b
}

/// Every services block in `md`, with each one's byte range (fence lines included).
pub fn blocks(md: &str) -> Vec<(std::ops::Range<usize>, Block)> {
    let mut out = Vec::new();
    let mut at = 0;
    let mut lines = md.split_inclusive('\n');
    while let Some(line) = lines.next() {
        let start = at;
        at += line.len();
        let Some((c, n, info)) = crate::review::fence(line.trim_end_matches(['\n', '\r'])) else { continue };
        let head = header(info);
        let mut body = Vec::new();
        for l in lines.by_ref() {
            at += l.len();
            let l = l.trim_end_matches(['\n', '\r']);
            if crate::review::closes(l, c, n) {
                break;
            }
            body.push(l);
        }
        if let Some(title) = head {
            out.push((start..at, parse(title, &body)));
        }
    }
    out
}

/// A label safe in a mermaid message or participant alias.
fn mermaid_text(s: &str) -> String {
    s.replace(';', ",").replace(['\n', '\r'], " ")
}

/// A table cell's text: pipes escaped.
fn cell(s: &str) -> String {
    s.replace('|', "\\|")
}

/// The block as markdown: its title in bold, a `sequenceDiagram` with numbered messages, and a
/// table of the state each step changes (when any step changes state).
pub fn expand(b: &Block, marker: &str) -> String {
    let mut out = String::new();
    if let Some(t) = &b.title {
        out.push_str(&format!("**{}**\n\n", t.trim()));
    }
    // Numbers in the labels, not `autonumber`: Rune's sequence diagrams skip self-messages when
    // they number, and the table below must name the same steps.
    out.push_str(&format!("{marker}mermaid\nsequenceDiagram\n"));
    for (i, p) in b.participants.iter().enumerate() {
        out.push_str(&format!("  participant P{i} as {}\n", mermaid_text(&p.label)));
    }
    for (i, m) in b.messages.iter().enumerate() {
        let arrow = if m.reply { "-->>" } else { "->>" };
        out.push_str(&format!("  P{}{arrow}P{}: {}. {}\n", m.from, m.to, i + 1, mermaid_text(&m.label)));
    }
    out.push_str(&format!("{marker}\n"));
    if b.has_state() {
        out.push_str("\n| # | Message | State change |\n|---|---|---|\n");
        for (i, m) in b.messages.iter().enumerate().filter(|(_, m)| !m.deltas.is_empty()) {
            let who = format!("{} → {}: {}", b.participants[m.from].label, b.participants[m.to].label, m.label);
            let state: Vec<String> = m.deltas.iter().map(|(k, c)| format!("`{}` {}", cell(k), cell(c))).collect();
            out.push_str(&format!("| {} | {} | {} |\n", i + 1, cell(&who), state.join("<br>")));
        }
    }
    out
}

/// `md` with each ` ```services ` fence drawn as markdown ([`expand`]); borrowed when it has none.
pub fn expand_doc(md: &str) -> Cow<'_, str> {
    let found = blocks(md);
    if found.is_empty() {
        return Cow::Borrowed(md);
    }
    let mut out = String::new();
    let mut at = 0;
    for (range, b) in found {
        out.push_str(&md[at..range.start]);
        let open = md[range.start..].lines().next().unwrap_or("");
        let (c, n, _) = crate::review::fence(open).unwrap_or(('`', 3, ""));
        let marker: String = std::iter::repeat_n(c, n).collect();
        out.push_str(&expand(&b, &marker));
        at = range.end;
    }
    out.push_str(&md[at..]);
    Cow::Owned(out)
}

/// Columns of the state column against the participant lanes, and the number column's width.
const LANES_GROW: f32 = 3.0;
const STATE_GROW: f32 = 2.0;
const NUMBER_W: f32 = 22.0;
const ARROW_H: f32 = 12.0;

/// One message's arrow across the lanes: a lifeline tick in each column, the line from the
/// sender's column to the receiver's, the head at the receiver.
fn arrow(k: &Kit, n: usize, m: &Message) -> El {
    let ink = if m.reply { k.c.text_faint } else { k.c.text_muted };
    let (lo, hi) = (m.from.min(m.to), m.from.max(m.to));
    let line = |on: bool| el().grow(1.0).h(if on { 2.0 } else { 0.0 }).fill(ink);
    let head = |glyph: &str| text(glyph.to_string()).font(k.ty.small).color(ink).a11y_hidden();
    let mut r = row().w_full().h(ARROW_H).items_center();
    for c in 0..n {
        let mut left = row().grow(1.0).items_center();
        let mut right = row().grow(1.0).items_center();
        if m.from == m.to {
            if c == m.from {
                right = right.child(head("↻"));
            }
        } else {
            if m.to == c && m.to > m.from {
                left = left.child(line(true)).child(head("▶"));
            } else {
                left = left.child(line(lo < c && c <= hi));
            }
            if m.to == c && m.to < m.from {
                right = right.child(head("◀")).child(line(true));
            } else {
                right = right.child(line(lo <= c && c < hi));
            }
        }
        let tick = el().w(1.0).h(ARROW_H).fill(k.c.border_weak);
        r = r.child(row().w_frac(1.0 / n as f32).h(ARROW_H).items_center().child(left).child(tick).child(right));
    }
    r
}

/// The label above an arrow: over the columns it spans, at least two when there are two.
fn label(k: &Kit, n: usize, m: &Message) -> El {
    let (mut lo, mut hi) = (m.from.min(m.to), m.from.max(m.to));
    if hi == lo && n >= 2 {
        if hi + 1 < n { hi += 1 } else { lo -= 1 }
    }
    let frac = |cols: usize| cols as f32 / n as f32;
    let mut r = row().w_full();
    if lo > 0 {
        r = r.child(el().w_frac(frac(lo)));
    }
    let color = if m.reply { k.c.text_muted } else { k.c.text_base };
    let t = if m.label.is_empty() { " ".to_string() } else { m.label.clone() };
    r.child(ui::para(text(t).font(k.ty.mono).color(color)).align(Align::Center).w_frac(frac(hi - lo + 1)))
}

/// A block drawn in a review guide; `key` keys it (each message `<key>-step-<i>`).
pub fn view(k: &Kit, b: &Block, refs: &BTreeMap<String, ReviewSymbolRef>, key: &str) -> El {
    let n = b.participants.len().max(1);
    let state = b.has_state();
    let mut rows = col().key(format!("{key}-rows")).w_full().py(4.0).radius(6.0).fill(k.c.surface_weak).border(1.0, k.c.border_weak);
    let mut names = row().w_full();
    for p in &b.participants {
        names = names.child(ui::para(text(p.label.clone()).font(k.ty.small_medium).color(k.c.text_base)).align(Align::Center).w_frac(1.0 / n as f32));
    }
    let mut head = row().key(format!("{key}-head")).w_full().gap(6.0).px(8.0).pb(4.0).border_sides([0.0, 0.0, 1.0, 0.0], k.c.border_weak);
    head = head.child(el().w(NUMBER_W)).child(col().w(0.0).grow(LANES_GROW).min_w(0.0).child(names));
    if state {
        head = head.child(ui::para(text("State").font(k.ty.small_medium).color(k.c.text_muted)).w(0.0).grow(STATE_GROW));
    }
    rows = rows.child(head);
    for (i, m) in b.messages.iter().enumerate() {
        let lanes = col().w(0.0).grow(LANES_GROW).min_w(0.0).gap(2.0).child(label(k, n, m)).child(arrow(k, n, m));
        let number = text((i + 1).to_string()).font(k.ty.small_medium).color(k.c.text_faint).w(NUMBER_W).align(Align::End);
        let mut line = row().key(format!("{key}-step-{i}")).w_full().gap(6.0).px(8.0).py(4.0).child(number).child(lanes);
        if state {
            let mut deltas = col().w(0.0).grow(STATE_GROW).min_w(0.0).gap(2.0);
            for (k2, c) in &m.deltas {
                let body = format!("{k2}: {c}");
                let spans = vec![rune::Span::new(0, k2.len() + 1).color(k.c.text_muted)];
                deltas = deltas.child(ui::para(text(body).font(k.ty.mono).color(k.c.text_base).spans(spans)));
            }
            line = line.child(deltas);
        }
        if i % 2 == 1 {
            line = line.fill(k.alpha(k.c.surface_raised_base, 0.35));
        }
        if let Some((r, to)) = m.refs.iter().find_map(|r| refs.get(r).map(|to| (r, to.clone()))) {
            let path = r.split('#').next().unwrap_or(r);
            let label = match to.line {
                Some(l) => format!("Go to {path}:{l}"),
                None => format!("Go to {path}"),
            };
            line = line
                .role("button")
                .label(label.clone())
                .help(label)
                .cursor(rune::Cursor::Pointer)
                .hover_fill(k.c.surface_raised_hover)
                .on_press(move |s: &mut App, tx: &mut Tx| s.review_jump(to.clone(), tx));
        }
        rows = rows.child(line);
    }
    let mut c = col().key(key.to_string()).w_full().gap(4.0);
    if let Some(t) = &b.title {
        c = c.child(ui::para(text(t.clone()).font(k.ty.small_medium).color(k.c.text_muted)));
    }
    c.child(rows)
}

#[cfg(test)]
#[path = "services_tests.rs"]
mod tests;
