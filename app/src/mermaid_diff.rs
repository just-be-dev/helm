//! ` ```mermaid diff ` fences: one diagram showing a change. A line starting with `+` is new, one
//! starting with `-` is gone, any other line is in both (a leading space is the usual mark).
//!
//! ````md
//! ```mermaid diff
//!  flowchart LR
//!    Client --> Handler
//! -  Handler --> Service
//! +  Handler --> Validate
//! +  Validate --> Service
//! ```
//! ````
//!
//! [`expand`] turns the body into a plain diagram, drawn once so both versions share one layout:
//! the marks are stripped, and `style` / `linkStyle` lines colour what changed. A node or edge only
//! the new version has is green; one only the old version has is red, its edge dotted; a
//! flowchart node whose label or shape changed is amber and shows the new one. Flowcharts get
//! nodes and edges; state, class and ER diagrams get nodes (Rune has no `linkStyle` for them);
//! other diagrams are drawn with the marks stripped and no colours.
//!
//! The app does this, not helmd, so guides and markdown artifacts share it and an artifact's
//! Source view keeps what the author wrote ([`expand_doc`], `artifacts.rs`; guides in
//! `review/callstack.rs`). helmd only warns a guide's author about a block that marks nothing or
//! a diagram it cannot colour (`src/daemon/review/mermaid-diff.ts`).

use std::borrow::Cow;

/// Which version a line, node or edge is in.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Mark {
    Both,
    Added,
    Removed,
}

pub const ADDED_NODE: &str = "fill:#dafbe1,stroke:#1a7f37,stroke-width:2px";
pub const REMOVED_NODE: &str = "fill:#ffebe9,stroke:#cf222e,stroke-width:1px";
pub const CHANGED_NODE: &str = "fill:#fff8c5,stroke:#9a6700,stroke-width:2px";
pub const ADDED_EDGE: &str = "stroke:#1a7f37,stroke-width:2px";
pub const REMOVED_EDGE: &str = "stroke:#cf222e,stroke-width:1px";

/// A line's mark and its text without it.
pub fn mark(line: &str) -> (Mark, &str) {
    match line.chars().next() {
        Some('+') => (Mark::Added, &line[1..]),
        Some('-') => (Mark::Removed, &line[1..]),
        Some(' ') => (Mark::Both, &line[1..]),
        _ => (Mark::Both, line),
    }
}

/// Whether a fence's info string opens a `mermaid diff` block (`mermaid diff`, maybe a `[Title]`).
pub fn is_diff_info(info: &str) -> bool {
    let mut words = info.split_whitespace();
    words.next().is_some_and(|w| w.eq_ignore_ascii_case("mermaid")) && words.next().is_some_and(|w| w == "diff" || w.starts_with("diff["))
}

/// The diagram a `mermaid diff` body draws: every line once, marks stripped, then the styles.
pub fn expand(body: &str) -> String {
    let rows = merged(body);
    let kind = kind(&rows);
    let (mut lines, styles) = match kind.as_str() {
        "flowchart" | "graph" => flowchart(&rows),
        "stateDiagram" | "stateDiagram-v2" | "classDiagram" | "erDiagram" => (rows.iter().map(|(_, t)| t.clone()).collect(), boxes(&rows, &kind)),
        _ => (rows.iter().map(|(_, t)| t.clone()).collect(), Vec::new()),
    };
    lines.extend(styles);
    lines.join("\n")
}

/// `md` with each ` ```mermaid diff ` fence a plain ` ```mermaid ` fence of its [`expand`]ed
/// body; borrowed when it has none.
pub fn expand_doc(md: &str) -> Cow<'_, str> {
    let mut out = String::new();
    let mut lines = md.split_inclusive('\n');
    let mut any = false;
    while let Some(line) = lines.next() {
        let bare = line.trim_end_matches(['\n', '\r']);
        let Some((c, n, info)) = crate::review::fence(bare) else {
            out.push_str(line);
            continue;
        };
        let diff = is_diff_info(info);
        let mut body = Vec::new();
        let mut close = None;
        for l in lines.by_ref() {
            if crate::review::closes(l.trim_end_matches(['\n', '\r']), c, n) {
                close = Some(l);
                break;
            }
            body.push(l);
        }
        if !diff {
            out.push_str(line);
            body.iter().for_each(|l| out.push_str(l));
            out.push_str(close.unwrap_or(""));
            continue;
        }
        any = true;
        let indent = &bare[..bare.len() - bare.trim_start().len()];
        let marker: String = std::iter::repeat_n(c, n).collect();
        let src: String = body.concat();
        out.push_str(&format!("{indent}{marker}mermaid\n{}\n", expand(src.trim_end_matches(['\n', '\r']))));
        match close {
            Some(l) => out.push_str(l),
            None => out.push_str(&format!("{indent}{marker}\n")),
        }
    }
    if any { Cow::Owned(out) } else { Cow::Borrowed(md) }
}

/// The lines with their marks, in drawing order: within a run of changed lines the removed ones
/// come first, so a node declared again on a `+` line ends with its new label (the last wins).
fn merged(body: &str) -> Vec<(Mark, String)> {
    let mut out = Vec::new();
    let mut added = Vec::new();
    for line in body.lines() {
        let (m, t) = mark(line);
        match m {
            Mark::Removed => out.push((m, t.to_string())),
            Mark::Added => added.push((m, t.to_string())),
            Mark::Both => {
                out.append(&mut added);
                out.push((m, t.to_string()));
            }
        }
    }
    out.append(&mut added);
    out
}

/// The diagram's type: the first word of its first line that is not blank, a comment, or front
/// matter.
fn kind(rows: &[(Mark, String)]) -> String {
    let mut front = false;
    for (_, t) in rows {
        let t = t.trim();
        if t == "---" {
            front = !front;
            continue;
        }
        if front || t.is_empty() || t.starts_with("%%") {
            continue;
        }
        return t.split(|c: char| c.is_whitespace() || c == ';').next().unwrap_or("").to_string();
    }
    String::new()
}

/// What each version holds, by node id in order of first use: `(id, mark of its line, label)`.
#[derive(Default)]
struct Sides {
    order: Vec<String>,
    old: std::collections::HashMap<String, Option<String>>,
    new: std::collections::HashMap<String, Option<String>>,
}

impl Sides {
    fn add(&mut self, m: Mark, id: &str, label: Option<&str>) {
        if !self.old.contains_key(id) && !self.new.contains_key(id) {
            self.order.push(id.to_string());
        }
        let label = label.map(str::to_string);
        for (side, on) in [(&mut self.old, m != Mark::Added), (&mut self.new, m != Mark::Removed)] {
            if !on {
                continue;
            }
            let e = side.entry(id.to_string()).or_insert(None);
            if label.is_some() {
                e.clone_from(&label);
            }
        }
    }

    /// A `style` line for each node one version lacks or relabels.
    fn styles(&self) -> Vec<String> {
        let mut out = Vec::new();
        for id in &self.order {
            let st = match (self.old.get(id), self.new.get(id)) {
                (None, Some(_)) => ADDED_NODE,
                (Some(_), None) => REMOVED_NODE,
                (Some(a), Some(b)) if a.as_deref().unwrap_or(id) != b.as_deref().unwrap_or(id) => CHANGED_NODE,
                _ => continue,
            };
            out.push(format!("style {id} {st}"));
        }
        out
    }
}

/// Flowchart lines, a removed line's links made dotted, and the styles: nodes by version, edges
/// by the mark of their line (`linkStyle` counts edges in source order).
fn flowchart(rows: &[(Mark, String)]) -> (Vec<String>, Vec<String>) {
    let mut sides = Sides::default();
    let mut lines = Vec::new();
    let (mut added, mut removed) = (Vec::new(), Vec::new());
    let mut edge = 0usize;
    let mut header = true;
    let mut front = false;
    for (m, t) in rows {
        let trimmed = t.trim();
        if trimmed == "---" && header {
            front = !front;
        }
        if front || trimmed == "---" || trimmed.is_empty() || trimmed.starts_with("%%") {
            lines.push(t.clone());
            continue;
        }
        let mut text = t.clone();
        let mut rewrites: Vec<(std::ops::Range<usize>, String)> = Vec::new();
        for (at, stmt) in statements(t) {
            let (at, stmt) = if header {
                header = false;
                // `flowchart LR A --> B`: what follows the direction is a statement too.
                let rest = after_word(after_word(stmt));
                (at + stmt.len() - rest.len(), rest)
            } else {
                (at, stmt)
            };
            if stmt.trim().is_empty() {
                continue;
            }
            if skipped(stmt.trim()) {
                continue;
            }
            let Some(chain) = chain(stmt) else { continue };
            for g in &chain.groups {
                for n in g {
                    sides.add(*m, &n.id, n.label.as_deref());
                }
            }
            for (i, l) in chain.links.iter().enumerate() {
                let count = chain.groups[i].len() * chain.groups[i + 1].len();
                let ids = edge..edge + count;
                edge += count;
                match m {
                    Mark::Added => added.extend(ids),
                    Mark::Removed => {
                        removed.extend(ids);
                        if let Some(d) = &l.dotted {
                            rewrites.push((at + l.span.start..at + l.span.end, d.clone()));
                        }
                    }
                    Mark::Both => {}
                }
            }
        }
        for (r, d) in rewrites.into_iter().rev() {
            text.replace_range(r, &d);
        }
        lines.push(text);
    }
    let mut styles = sides.styles();
    for (ids, st) in [(added, ADDED_EDGE), (removed, REMOVED_EDGE)] {
        if !ids.is_empty() {
            let ids: Vec<String> = ids.iter().map(usize::to_string).collect();
            styles.push(format!("linkStyle {} {st}", ids.join(",")));
        }
    }
    (lines, styles)
}

/// `s` after its first word and the space after it.
fn after_word(s: &str) -> &str {
    let s = s.trim_start();
    s[s.find(char::is_whitespace).unwrap_or(s.len())..].trim_start()
}

/// A flowchart statement that declares no nodes or edges.
fn skipped(s: &str) -> bool {
    let word = s.split(|c: char| c.is_whitespace() || c == ':').next().unwrap_or("");
    matches!(word, "subgraph" | "title" | "direction" | "classDef" | "class" | "style" | "linkStyle" | "click" | "accTitle" | "accDescr")
        || (word == "end" && s == "end")
}

/// A line's statements (split at `;` outside quotes and brackets), with their byte offsets.
fn statements(line: &str) -> Vec<(usize, &str)> {
    let mut out = Vec::new();
    let (mut start, mut quoted, mut escaped, mut depth) = (0usize, false, false, 0usize);
    for (i, c) in line.char_indices() {
        if escaped {
            escaped = false;
            continue;
        }
        if quoted {
            match c {
                '\\' => escaped = true,
                '"' => quoted = false,
                _ => {}
            }
            continue;
        }
        match c {
            '"' => quoted = true,
            '[' | '(' | '{' => depth += 1,
            ']' | ')' | '}' => depth = depth.saturating_sub(1),
            ';' if depth == 0 => {
                out.push((start, &line[start..i]));
                start = i + 1;
            }
            _ => {}
        }
    }
    out.push((start, &line[start..]));
    out.into_iter().filter(|(_, s)| !s.trim().is_empty() && !s.trim_start().starts_with("%%")).collect()
}

struct NodeRef {
    id: String,
    /// The shape as written (`[Label]`, `((x))`), so a new label or shape reads as a change.
    label: Option<String>,
}

struct LinkRef {
    /// The arrow, from its first character to its head (a `|label|` after it is not in it).
    span: std::ops::Range<usize>,
    /// The arrow dotted, for a removed line; None for an invisible `~~~` link.
    dotted: Option<String>,
}

struct Chain {
    groups: Vec<Vec<NodeRef>>,
    links: Vec<LinkRef>,
}

/// `A --> B & C -.-> D`, read as Rune reads it (`rune-mermaid` `graph/flowchart.rs`): None when it
/// does not read whole, as Rune then skips it.
fn chain(s: &str) -> Option<Chain> {
    let mut c = Cur { s, i: 0 };
    c.ws();
    let mut groups = vec![group(&mut c)?];
    let mut links = Vec::new();
    loop {
        c.ws();
        if c.done() {
            break;
        }
        links.push(link(&mut c)?);
        c.ws();
        groups.push(group(&mut c)?);
    }
    Some(Chain { groups, links })
}

struct Cur<'a> {
    s: &'a str,
    i: usize,
}

impl Cur<'_> {
    fn rest(&self) -> &str {
        &self.s[self.i..]
    }
    fn peek(&self) -> Option<char> {
        self.rest().chars().next()
    }
    fn peek2(&self) -> Option<char> {
        self.rest().chars().nth(1)
    }
    fn bump(&mut self) {
        if let Some(c) = self.peek() {
            self.i += c.len_utf8();
        }
    }
    fn eat(&mut self, t: &str) -> bool {
        let ok = self.rest().starts_with(t);
        if ok {
            self.i += t.len();
        }
        ok
    }
    fn ws(&mut self) {
        while self.peek().is_some_and(char::is_whitespace) {
            self.bump();
        }
    }
    fn done(&self) -> bool {
        self.i >= self.s.len()
    }
}

fn ident(c: &mut Cur) -> Option<String> {
    let start = c.i;
    let word = |ch: char| ch.is_alphanumeric() || ch == '_';
    while let Some(ch) = c.peek() {
        if word(ch) || (ch == '-' && c.i > start && c.peek2().is_some_and(word)) {
            c.bump();
        } else {
            break;
        }
    }
    (c.i > start).then(|| c.s[start..c.i].to_owned())
}

fn group(c: &mut Cur) -> Option<Vec<NodeRef>> {
    let mut v = vec![node_ref(c)?];
    loop {
        c.ws();
        if !c.eat("&") {
            return Some(v);
        }
        c.ws();
        v.push(node_ref(c)?);
    }
}

fn node_ref(c: &mut Cur) -> Option<NodeRef> {
    let id = ident(c)?;
    let start = c.i;
    shape(c);
    let label = (c.i > start).then(|| c.s[start..c.i].trim().to_string());
    if c.eat(":::") {
        ident(c)?;
    }
    Some(NodeRef { id, label })
}

const OPENERS: &[(&str, &str)] = &[
    ("(((", ")))"),
    ("([", "])"),
    ("[[", "]]"),
    ("[(", ")]"),
    ("((", "))"),
    ("{{", "}}"),
    ("@{", "}"),
    (">", "]"),
    ("[", "]"),
    ("(", ")"),
    ("{", "}"),
];

/// Moves past a node's bracketed shape, if it has one; an opener without its closer runs to the
/// end of the statement, as in Rune.
fn shape(c: &mut Cur) {
    let Some(&(open, close)) = OPENERS.iter().find(|(o, _)| c.rest().starts_with(o)) else { return };
    c.i += open.len();
    let nested = open.len() == 1 && open != ">";
    let (mut depth, mut quoted, mut escaped) = (1usize, false, false);
    while !c.done() {
        let rest = c.rest();
        let ch = c.peek().unwrap_or(' ');
        if escaped {
            escaped = false;
        } else if quoted {
            match ch {
                '\\' => escaped = true,
                '"' => quoted = false,
                _ => {}
            }
        } else if ch == '"' {
            quoted = true;
        } else if rest.starts_with(close) {
            depth -= 1;
            if depth == 0 {
                c.i += close.len();
                return;
            }
            c.i += close.len();
            continue;
        } else if nested && rest.starts_with(open) {
            depth += 1;
        }
        c.bump();
    }
}

fn run(c: &mut Cur) -> usize {
    let start = c.i;
    while c.peek().is_some_and(|ch| matches!(ch, '-' | '=' | '.' | '~')) {
        c.bump();
    }
    c.i - start
}

/// An arrow's end: `>`, `o` or `x` (the last two only before a space or `|`), or nothing.
fn head(c: &mut Cur) -> &'static str {
    match c.peek() {
        Some('>') => {
            c.bump();
            ">"
        }
        Some(ch @ ('o' | 'x')) if c.peek2().is_none_or(|n| n.is_whitespace() || n == '|') => {
            c.bump();
            if ch == 'o' { "o" } else { "x" }
        }
        _ => "",
    }
}

fn link(c: &mut Cur) -> Option<LinkRef> {
    let save = c.i;
    // A v11 edge id, `A e1@--> B`, stays as written.
    let named = ident(c).is_some() && c.eat("@") && matches!(c.peek(), Some('-' | '=' | '.' | '~' | '<' | 'o' | 'x'));
    if !named {
        c.i = save;
    }
    let from = c.i;
    let start = if c.eat("<") {
        "<"
    } else if matches!(c.peek(), Some('o' | 'x')) && matches!(c.peek2(), Some('-' | '=')) {
        let ch = c.peek();
        c.bump();
        if ch == Some('o') { "o" } else { "x" }
    } else {
        ""
    };
    let first_at = c.i;
    if run(c) < 2 {
        return None;
    }
    let first = c.s[first_at..c.i].to_string();
    let mut end = head(c);
    let mut text = None;
    let mut body = first.clone();
    if end.is_empty() && matches!(first.as_str(), "--" | "==" | "-.") {
        let close = if first == "-." { ".-" } else { first.as_str() };
        let at = find_unquoted(c.rest(), close)?;
        let t = c.rest()[..at].trim().to_string();
        if t.is_empty() {
            return None;
        }
        text = Some(t);
        c.i += at;
        let b = c.i;
        run(c);
        body = c.s[b..c.i].to_string();
        end = head(c);
    }
    let span = from..c.i;
    let save = c.i;
    c.ws();
    if c.eat("|") {
        let at = find_unquoted(c.rest(), "|")?;
        c.i += at + 1;
    } else {
        c.i = save;
    }
    let dotted = (!body.contains('~')).then(|| match &text {
        Some(t) => format!("{start}-. {t} .-{end}"),
        None => format!("{start}-.-{end}"),
    });
    Some(LinkRef { span, dotted })
}

fn find_unquoted(s: &str, needle: &str) -> Option<usize> {
    let (mut quoted, mut escaped) = (false, false);
    for (i, ch) in s.char_indices() {
        if escaped {
            escaped = false;
            continue;
        }
        if quoted {
            match ch {
                '\\' => escaped = true,
                '"' => quoted = false,
                _ => {}
            }
            continue;
        }
        if ch == '"' {
            quoted = true;
            continue;
        }
        if s[i..].starts_with(needle) {
            return Some(i);
        }
    }
    None
}

/// Node styles for state, class and ER diagrams: the boxes each line names, by version.
fn boxes(rows: &[(Mark, String)], kind: &str) -> Vec<String> {
    let mut sides = Sides::default();
    let state = kind.starts_with("state");
    let mut header = true;
    // Class and entity bodies (`class A {`, `A {`) hold members, not boxes; state bodies hold states.
    let mut members = 0usize;
    let mut note = false;
    for (m, t) in rows {
        let s = t.trim();
        if s.is_empty() || s.starts_with("%%") {
            continue;
        }
        if header {
            header = false;
            continue;
        }
        if note {
            note = s != "end note";
            continue;
        }
        if members > 0 {
            if s.starts_with('}') {
                members -= 1;
            }
            continue;
        }
        let word = s.split(|c: char| c.is_whitespace() || c == ':').next().unwrap_or("");
        match word {
            "note" => {
                note = !s.contains(':');
                continue;
            }
            "direction" | "classDef" | "style" | "cssClass" | "click" | "link" | "callback" | "accTitle" | "accDescr" | "title" | "}" | "--" => {
                continue;
            }
            "class" if state => continue,
            "namespace" => continue,
            _ => {}
        }
        let opens = s.ends_with('{');
        if opens && !state {
            members += 1;
        }
        for id in names(s, state) {
            sides.add(*m, &id, None);
        }
    }
    sides.styles()
}

/// The boxes a state, class or ER line names.
fn names(s: &str, state: bool) -> Vec<String> {
    let s = s.trim_end_matches('{').trim();
    if state {
        if let Some(rest) = s.strip_prefix("state ") {
            // `state "Label" as id`, `state id <<choice>>`, `state id`.
            let rest = rest.trim();
            let id = match rest.rsplit_once(" as ") {
                Some((_, id)) => id.trim(),
                None => rest.split_whitespace().next().unwrap_or(""),
            };
            return clean(id).into_iter().collect();
        }
        let head = before_colon(s);
        return head.split("-->").filter_map(|p| clean(p.trim())).filter(|id| id != "[*]").collect();
    }
    let head = without_quotes(before_colon(s));
    let toks: Vec<&str> = head.split_whitespace().filter(|t| !t.starts_with("<<")).collect();
    let picked: Vec<&str> = match toks.as_slice() {
        [] => Vec::new(),
        ["class", id, ..] => vec![id],
        [one] => vec![one],
        [a, .., b] => vec![a, b],
    };
    picked.into_iter().filter_map(clean).collect()
}

fn before_colon(s: &str) -> &str {
    find_unquoted(s, ":").map_or(s, |i| &s[..i]).trim()
}

fn without_quotes(s: &str) -> String {
    let mut out = String::new();
    let mut quoted = false;
    for ch in s.chars() {
        if ch == '"' {
            quoted = !quoted;
            out.push(' ');
        } else if !quoted {
            out.push(ch);
        }
    }
    out
}

/// A box id without a `["Alias"]`, `~Generic~` or `:::class` after it; None if it is not a name.
fn clean(t: &str) -> Option<String> {
    let t = t.trim();
    if t == "[*]" {
        return Some(t.to_string());
    }
    let end = t.find(['[', '~', ':', '{', '<', '(']).unwrap_or(t.len());
    let id = t[..end].trim();
    (!id.is_empty() && id.chars().all(|c| c.is_alphanumeric() || c == '_' || c == '-' || c == '.')).then(|| id.to_string())
}

#[cfg(test)]
#[path = "mermaid_diff_tests.rs"]
mod tests;
