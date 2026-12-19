//! The "Call graph" section of a guided review: the functions the branch adds, changes or
//! removes and how they call each other (helmd's `ReviewGetResult.callGraph`), drawn as a native
//! mermaid flowchart grouped by file. Added green, changed amber, removed red, unchanged callers
//! and callees grey. A group's section shows its own functions and their direct neighbours.
//!
//! A click on a changed, added or removed function goes to it in the diff: its group (or
//! mechanical section), its file's card opened if it was collapsed, scrolled to the function's
//! first changed line, and the lines it changes in that hunk lit for [`FLASH_SECS`]. Under the
//! pointer such a node shows a hand and "Go to <file>:<line>"; an unchanged (grey) node has no
//! hunk to go to and only says where it is. The section is not in a zoom frame, so a click is
//! never taken for a pan.

use std::ops::Range;

use rune::{Drag, El, Phase, Tx, col, text};
use rune_kit::Kit;
use rune_kit::markdown::MarkdownStyle;

use super::{DiffLine, Step, diff_lines};
use crate::protocol::{ReviewCallGraph, ReviewCallNode, ReviewGroup};
use crate::state::App;

/// How long the lines a click on a node lands on stay lit.
pub const FLASH_SECS: f64 = 1.6;

/// A click on a node whose hunk's text is not loaded yet: where to land once it is.
#[derive(Clone, Debug, PartialEq)]
pub struct Jump {
    pub node: ReviewCallNode,
    pub hunk: String,
}

/// The lines a click on a node landed on, lit until `due` (on the frame clock, set by the first
/// poll that sees it).
#[derive(Clone, Debug, PartialEq)]
pub struct Flash {
    pub hunk: String,
    pub lines: Range<usize>,
    pub due: Option<f64>,
}

/// The key path of node `id`'s hover area in the section keyed `section` (as Rune's mermaid
/// drawing builds it).
pub fn node_path(section: &str, id: &str) -> String {
    format!("{section}/diagram/fit/hover:n:{id}")
}

/// Where a node is, `path:line` (just the path without a line).
pub fn place(n: &ReviewCallNode) -> String {
    match n.line {
        Some(l) => format!("{}:{l}", n.path),
        None => n.path.clone(),
    }
}

/// A node's tooltip: where a click goes, or where an unchanged function is.
pub fn help(n: &ReviewCallNode) -> String {
    if n.hunk_id.is_some() { format!("Go to {}", place(n)) } else { place(n) }
}

/// The lines of hunk `lines` to land on for node `n`: the added and removed lines inside the
/// function (by new-side numbers, a removed line counted where it stood; old-side for a removed
/// function), first to last; else the hunk's first changed line; else its first line.
pub fn target(n: &ReviewCallNode, lines: &[DiffLine]) -> Range<usize> {
    let removed = n.status == "removed";
    let span = n.line.map(|a| (a, n.end_line.map_or(a, |e| e as u32).max(a)));
    let mut hit: Option<Range<usize>> = None;
    if let Some((a, e)) = span {
        for (i, l) in lines.iter().enumerate() {
            if l.mark == ' ' {
                continue;
            }
            let at = if removed {
                l.old
            } else {
                // A removed line stands where the next line with a new number is.
                l.new.or_else(|| lines[i..].iter().find_map(|x| x.new)).or_else(|| lines[..i].iter().rev().find_map(|x| x.new).map(|x| x + 1))
            };
            if at.is_some_and(|at| a <= at && at <= e) {
                hit = Some(hit.map_or(i..i + 1, |h| h.start..i + 1));
            }
        }
    }
    hit.or_else(|| lines.iter().position(|l| l.mark != ' ').map(|i| i..i + 1)).unwrap_or(0..1)
}

const CLASSES: [(&str, &str); 4] = [
    ("added", "fill:rgba(47,158,68,0.18),stroke:#2f9e44,stroke-width:2px"),
    ("changed", "fill:rgba(240,140,0,0.18),stroke:#f08c00,stroke-width:2px"),
    ("removed", "fill:rgba(224,49,49,0.18),stroke:#e03131,stroke-width:2px"),
    ("context", "fill:rgba(134,142,150,0.10),stroke:#868e96,stroke-width:1px"),
];

fn label(s: &str) -> String {
    s.replace('"', "'")
}

/// The flowchart for the nodes `keep` lets through (all, for the overview), or None when none do.
pub fn mermaid(g: &ReviewCallGraph, keep: impl Fn(&str) -> bool) -> Option<String> {
    let nodes: Vec<_> = g.nodes.iter().filter(|n| keep(&n.id)).collect();
    if nodes.is_empty() {
        return None;
    }
    let mut out = String::from("flowchart LR\n");
    let mut files: Vec<&str> = Vec::new();
    for n in &nodes {
        if !files.contains(&n.path.as_str()) {
            files.push(&n.path);
        }
    }
    for (i, path) in files.iter().enumerate() {
        out.push_str(&format!("  subgraph f{i}[\"{}\"]\n", label(path)));
        for n in nodes.iter().filter(|n| n.path == *path) {
            let mark = match n.status.as_str() {
                "added" => "+ ",
                "removed" => "− ",
                _ => "",
            };
            out.push_str(&format!("    {}[\"{mark}{}\"]:::{}\n", n.id, label(&n.name), n.status));
        }
        out.push_str("  end\n");
    }
    for e in g.edges.iter().filter(|e| keep(&e.from) && keep(&e.to)) {
        out.push_str(&format!("  {} --> {}\n", e.from, e.to));
    }
    for (class, style) in CLASSES {
        out.push_str(&format!("  classDef {class} {style}\n"));
    }
    Some(out)
}

/// The ids of a group's functions (those whose hunk is in the group) and their direct neighbours.
pub fn group_nodes(g: &ReviewCallGraph, group: &ReviewGroup) -> Vec<String> {
    let own: Vec<&str> =
        g.nodes.iter().filter(|n| n.hunk_id.as_deref().is_some_and(|h| group.hunks.iter().any(|x| x.id == h))).map(|n| n.id.as_str()).collect();
    let mut out: Vec<String> = own.iter().map(|s| s.to_string()).collect();
    for e in &g.edges {
        for (a, b) in [(&e.from, &e.to), (&e.to, &e.from)] {
            if own.contains(&a.as_str()) && !out.contains(b) {
                out.push(b.clone());
            }
        }
    }
    if own.is_empty() { Vec::new() } else { out }
}

/// `style` with its diagrams laid out for a review column `width` wide, shrinking as far as they
/// must to fit: the call graph's and the guide's own mermaid blocks (`review.rs`).
pub fn fit_diagrams(style: MarkdownStyle, width: f32) -> MarkdownStyle {
    style.diagram_max_width(width).diagram_min_scale(0.0)
}

/// The section: a heading, the drawing fitted to `width`, and "+N more" when helmd capped the graph.
/// `hover` is the node under the pointer (its hand and tooltip).
pub fn section(k: &Kit, g: &ReviewCallGraph, group: Option<&ReviewGroup>, width: f32, hover: Option<&str>) -> Option<El> {
    let ids: Vec<String> = match group {
        None => g.nodes.iter().map(|n| n.id.clone()).collect(),
        Some(x) => group_nodes(g, x),
    };
    let src = mermaid(g, |id| ids.iter().any(|x| x == id))?;
    let key = if group.is_some() { "review-call-graph-group" } else { "review-call-graph" };
    let mut drawing = rune_kit::mermaid::render(&src, &fit_diagrams(MarkdownStyle::from_kit(k), width))?;
    if let Some(n) = hover.and_then(|h| g.nodes.iter().find(|n| n.id == h && ids.contains(&n.id))) {
        drawing = drawing.help(help(n));
        if n.hunk_id.is_some() {
            drawing = drawing.cursor(rune::Cursor::Pointer);
        }
    }
    let (k1, k2) = (key.to_string(), key.to_string());
    let drawing = drawing
        .on_pointer_move_local(move |s: &mut App, _, tx: &mut Tx| s.review_graph_hover(&k1, &ids, tx))
        .on_hover_change(|s: &mut App, inside, _| {
            if let Some(r) = s.review.as_mut().filter(|r| !inside && r.graph_hover.is_some()) {
                r.graph_hover = None;
            }
        })
        .on_drag(move |s: &mut App, d: &mut Drag, tx: &mut Tx| {
            // A click: no drag, not half of a double-click.
            if d.phase == Phase::Up && d.clicks == 1 && d.dx.abs() <= 3.0 && d.dy.abs() <= 3.0 {
                s.review_graph_click(&k2, tx);
            }
        });
    let mut c = col().key(key).w_full().gap(6.0).child(text("Call graph").font(k.ty.small_medium).color(k.c.text_muted)).child(drawing);
    let more = g.more as usize;
    if group.is_none() && more > 0 {
        c = c.child(text(format!("+{more} more function{}", if more == 1 { "" } else { "s" })).font(k.ty.small).color(k.c.text_muted));
    }
    Some(c)
}

impl App {
    /// The pointer moved over the drawing in section `section` showing `ids`: note the node
    /// under it, for its hand and tooltip.
    pub fn review_graph_hover(&mut self, section: &str, ids: &[String], tx: &Tx) {
        let under = ids.iter().find(|id| tx.is_hovered(&node_path(section, id))).cloned();
        if let Some(r) = self.review.as_mut().filter(|r| r.graph_hover != under) {
            r.graph_hover = under;
        }
    }

    /// A click on the drawing in section `section`: go to the node under the pointer.
    pub fn review_graph_click(&mut self, section: &str, tx: &mut Tx) {
        let Some(g) = self.review.as_ref().and_then(|r| r.got.as_ref()).and_then(|g| g.call_graph.as_ref()) else { return };
        let Some(id) = g.nodes.iter().map(|n| n.id.clone()).find(|id| tx.is_hovered(&node_path(section, id))) else { return };
        self.review_graph_go(&id, tx);
    }

    /// Go to node `id`'s function in the diff: its hunk's section, its file's card opened (and
    /// "Show all" in a mechanical section when the hunk is outside the sample), then scroll to
    /// its lines (once its hunk's text is loaded). Nothing for an unchanged node.
    pub fn review_graph_go(&mut self, id: &str, tx: &mut Tx) {
        let Some(r) = self.review.as_ref() else { return };
        let Some(node) = r.got.as_ref().and_then(|g| g.call_graph.as_ref()).and_then(|g| g.nodes.iter().find(|n| n.id == id)).cloned() else {
            return;
        };
        let Some(hunk) = node.hunk_id.clone() else { return };
        let Some(g) = r.guide() else { return };
        let step = g
            .groups
            .iter()
            .find(|x| x.hunks.iter().any(|h| h.id == hunk))
            .map(|x| Step::Group(x.id.clone()))
            .or_else(|| g.mechanical.iter().find(|m| m.hunks.contains(&hunk)).map(|m| Step::Mechanical(m.id.clone())));
        let Some(step) = step else { return };
        if r.step != step {
            self.review_go(step.clone());
        }
        let Some(r) = self.review.as_mut() else { return };
        if let Some(p) = r.hunk_path(&hunk).filter(|p| r.file_reviewed(p)) {
            r.expanded.insert(p);
        }
        if let Step::Mechanical(m) = &step
            && !r.shown_hunks(&step).contains(&hunk)
        {
            r.show_all.insert(m.clone());
        }
        r.jump = Some(Jump { node, hunk: hunk.clone() });
        if !r.hunks.contains_key(&hunk) {
            // The card is there before its text: scroll to it now, to the lines once loaded.
            tx.scroll_into_view_in(super::find::SCROLL_SCOPE, format!("review-hunk-{hunk}"));
        }
        if !r.hunks.contains_key(&hunk) && !r.loading.contains(&hunk) {
            self.review_load(vec![hunk]);
        }
        self.review_graph_land(tx);
    }

    /// Land a pending click on a node once its hunk's text is here: scroll to its lines and
    /// light them.
    pub(super) fn review_graph_land(&mut self, tx: &mut Tx) {
        let Some(r) = self.review.as_mut() else { return };
        let Some(j) = r.jump.as_ref() else { return };
        let Some(h) = r.hunks.get(&j.hunk) else { return };
        let lines = target(&j.node, &diff_lines(h));
        let hunk = j.hunk.clone();
        r.jump = None;
        tx.scroll_into_view_in(super::find::SCROLL_SCOPE, format!("review-line-{hunk}-{}", lines.start));
        r.flash = Some(Flash { hunk, lines, due: None });
    }
}

/// The app's `poll`: the lit lines go out when due.
pub fn poll(s: &mut App, now: f64, tx: &mut Tx) -> bool {
    let Some(f) = s.review.as_mut().and_then(|r| r.flash.as_mut()) else { return false };
    let due = *f.due.get_or_insert(now + FLASH_SECS);
    if now + 1e-3 >= due {
        s.review.as_mut().expect("flash is in a review").flash = None;
        return true;
    }
    tx.wake_at(due);
    false
}

#[cfg(test)]
mod tests {
    use super::*;

    fn graph() -> ReviewCallGraph {
        serde_json::from_value(serde_json::json!({
            "nodes": [
                { "id": "n0", "name": "submit", "path": "a.ts", "status": "changed", "hunkId": "a.ts#1" },
                { "id": "n1", "name": "waitForFrame", "path": "b.ts", "status": "added", "hunkId": "b.ts#1" },
                { "id": "n2", "name": "open", "path": "a.ts", "status": "context" },
                { "id": "n3", "name": "say \"hi\"", "path": "c.ts", "status": "removed", "hunkId": "c.ts#1" }
            ],
            "edges": [ { "from": "n0", "to": "n1" }, { "from": "n2", "to": "n0" } ],
            "more": 0
        }))
        .unwrap()
    }

    #[test]
    fn mermaid_groups_by_file_and_tints_by_status() {
        let src = mermaid(&graph(), |_| true).unwrap();
        assert!(src.starts_with("flowchart LR\n  subgraph f0[\"a.ts\"]\n    n0[\"submit\"]:::changed\n    n2[\"open\"]:::context\n  end\n"));
        assert!(src.contains("n1[\"+ waitForFrame\"]:::added"));
        assert!(src.contains("n3[\"− say 'hi'\"]:::removed"));
        assert!(src.contains("  n0 --> n1\n  n2 --> n0\n"));
        assert!(rune_kit::mermaid::supported(&src));
    }

    #[test]
    fn a_group_shows_its_functions_and_their_neighbours() {
        let g = graph();
        let group: ReviewGroup = serde_json::from_value(serde_json::json!({ "id": "x", "hunks": [{ "id": "b.ts#1" }] })).unwrap();
        assert_eq!(group_nodes(&g, &group), vec!["n1".to_string(), "n0".to_string()]);
        let none: ReviewGroup = serde_json::from_value(serde_json::json!({ "id": "y", "hunks": [{ "id": "zzz" }] })).unwrap();
        assert!(group_nodes(&g, &none).is_empty());
        assert!(mermaid(&g, |_| false).is_none());
    }

    fn node(status: &str, line: u32, end: f64) -> ReviewCallNode {
        serde_json::from_value(serde_json::json!({ "id": "n", "name": "f", "path": "a.rs", "status": status, "line": line, "endLine": end })).unwrap()
    }

    fn hunk(old: u32, new: u32, lines: &[&str]) -> Vec<DiffLine> {
        let h = serde_json::json!({ "id": "a.rs#1", "path": "a.rs", "oldStart": old, "newStart": new, "lines": lines });
        diff_lines(&serde_json::from_value(h).unwrap())
    }

    #[test]
    fn a_node_lands_on_its_own_changed_lines() {
        // New lines 10 `fn a() {`, 11 +x, 12 `}`, 13 `fn b() {`, 14 +z, 15 `}`; old 16 is the removed `gone`.
        let lines = hunk(10, 10, &[" fn a() {", "+x", "-y", " }", " fn b() {", "+z", "-w", " }", "-fn gone() {}"]);
        assert_eq!(target(&node("changed", 10, 12.0), &lines), 1..3, "a's added and removed lines");
        assert_eq!(target(&node("changed", 13, 15.0), &lines), 5..7, "b's, not a's");
        assert_eq!(target(&node("removed", 16, 16.0), &lines), 8..9, "a removed function by old lines");
        assert_eq!(target(&node("added", 40, 41.0), &lines), 1..2, "outside the hunk: its first change");
        let mut n = node("changed", 1, 1.0);
        n.line = None;
        assert_eq!(target(&n, &lines), 1..2, "no lines from helmd: the first change");
        assert_eq!(help(&node("added", 10, 12.0)), "a.rs:10", "no hunk: where it is");
        assert_eq!(place(&n), "a.rs");
    }
}
