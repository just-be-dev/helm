//! The "Call graph" section of a guided review: the functions the branch adds, changes or
//! removes and how they call each other (helmd's `ReviewGetResult.callGraph`), drawn as a native
//! mermaid flowchart grouped by file. Added green, changed amber, removed red, unchanged callers
//! and callees grey. A group's section shows its own functions and their direct neighbours.

use rune::{El, col, text};
use rune_kit::Kit;
use rune_kit::markdown::MarkdownStyle;

use crate::protocol::{ReviewCallGraph, ReviewGroup};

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
pub fn section(k: &Kit, g: &ReviewCallGraph, group: Option<&ReviewGroup>, width: f32) -> Option<El> {
    let src = match group {
        None => mermaid(g, |_| true)?,
        Some(x) => {
            let ids = group_nodes(g, x);
            mermaid(g, |id| ids.iter().any(|x| x == id))?
        }
    };
    let drawing = rune_kit::mermaid::render(&src, &fit_diagrams(MarkdownStyle::from_kit(k), width))?;
    let mut c = col()
        .key(if group.is_some() { "review-call-graph-group" } else { "review-call-graph" })
        .w_full()
        .gap(6.0)
        .child(text("Call graph").font(k.ty.small_medium).color(k.c.text_muted))
        .child(drawing);
    let more = g.more as usize;
    if group.is_none() && more > 0 {
        c = c.child(text(format!("+{more} more function{}", if more == 1 { "" } else { "s" })).font(k.ty.small).color(k.c.text_muted));
    }
    Some(c)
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
}
