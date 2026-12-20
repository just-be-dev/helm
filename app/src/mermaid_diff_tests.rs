use super::*;

fn styles(out: &str) -> Vec<&str> {
    out.lines().filter(|l| l.starts_with("style ") || l.starts_with("linkStyle ")).collect()
}

#[test]
fn marks_are_stripped_and_a_space_means_both() {
    assert_eq!(mark("+  A --> B"), (Mark::Added, "  A --> B"));
    assert_eq!(mark("-x"), (Mark::Removed, "x"));
    assert_eq!(mark(" flowchart LR"), (Mark::Both, "flowchart LR"));
    assert_eq!(mark("flowchart LR"), (Mark::Both, "flowchart LR"), "an unmarked line is in both");
}

#[test]
fn a_flowchart_colours_new_and_gone_nodes_and_edges() {
    let out = expand(" flowchart LR\n   Client --> Handler\n-  Handler --> Service\n+  Handler --> Validate\n+  Validate --> Service");
    let lines: Vec<&str> = out.lines().collect();
    assert_eq!(lines[..4], ["flowchart LR", "  Client --> Handler", "  Handler -.-> Service", "  Handler --> Validate"], "{out}");
    assert_eq!(lines[4], "  Validate --> Service");
    assert_eq!(
        styles(&out),
        [format!("style Validate {ADDED_NODE}"), format!("linkStyle 2,3 {ADDED_EDGE}"), format!("linkStyle 1 {REMOVED_EDGE}")],
        "Service stays: it is in both versions"
    );
}

#[test]
fn removed_lines_come_first_so_a_relabel_shows_the_new_label() {
    let out = expand("flowchart TD\n+  B[New]\n-  B[Old]\n   A --> B\n-  C[Gone]");
    let lines: Vec<&str> = out.lines().collect();
    assert_eq!(lines[1..5], ["  B[Old]", "  B[New]", "  A --> B", "  C[Gone]"]);
    assert_eq!(styles(&out), [format!("style B {CHANGED_NODE}"), format!("style C {REMOVED_NODE}")]);
}

#[test]
fn chains_groups_and_labels_count_edges_as_rune_does() {
    // `A & B --> C` is two edges, then `C -- yes --> D` one, then `D -->|no| E` one.
    let out = expand("graph LR\n A & B --> C\n-C -- yes --> D\n+D -->|no| E\n D ~~~ F");
    assert!(out.contains("\nC -. yes .-> D\n"), "a labelled link turns dotted: {out}");
    assert_eq!(
        styles(&out),
        [format!("style E {ADDED_NODE}"), format!("linkStyle 3 {ADDED_EDGE}"), format!("linkStyle 2 {REMOVED_EDGE}")],
        "D stays: the unchanged ~~~ line still names it"
    );
    let out = expand("flowchart LR; A --> B\n-B <--> C;C --o D\n+B e1@==> C");
    assert!(out.contains("B <-.-> C;C -.-o D"), "{out}");
    assert!(out.contains(&format!("linkStyle 3 {ADDED_EDGE}")) && out.contains(&format!("linkStyle 1,2 {REMOVED_EDGE}")), "{out}");
}

#[test]
fn statements_that_are_not_chains_are_left_alone() {
    let out = expand("flowchart LR\n subgraph S [Group]\n+  A[\"a; b\"] --> B\n end\n classDef x fill:#fff\n-click A href\n %% A --> Z");
    assert_eq!(styles(&out), [format!("style A {ADDED_NODE}"), format!("style B {ADDED_NODE}"), format!("linkStyle 0 {ADDED_EDGE}")]);
}

#[test]
fn state_class_and_er_diagrams_colour_boxes_only() {
    let out = expand(
        " stateDiagram-v2\n   [*] --> Idle\n-  Idle --> Done : finish\n+  Idle --> Review : finish\n+  state \"In review\" as Review\n+  Review --> Done",
    );
    assert_eq!(styles(&out), [format!("style Review {ADDED_NODE}")]);
    let out = expand(" erDiagram\n   USER ||--o{ THREAD : starts\n-  THREAD ||--|| CALLGRAPH : has\n+  THREAD {\n+    string worktree\n+  }");
    assert_eq!(styles(&out), [format!("style CALLGRAPH {REMOVED_NODE}")], "members inside braces are not boxes");
    let out = expand("classDiagram\n+class Guide {\n+  +refs\n+}\n+Review <|-- Guide\n Review : +title\n-Review : +callGraph");
    assert_eq!(styles(&out), [format!("style Guide {ADDED_NODE}")]);
}

#[test]
fn other_diagrams_are_drawn_without_marks_or_styles() {
    assert_eq!(expand(" sequenceDiagram\n-  A->>B: old\n+  A->>B: new"), "sequenceDiagram\n  A->>B: old\n  A->>B: new");
}

#[test]
fn docs_expand_only_mermaid_diff_fences() {
    let md = "Intro\n\n```mermaid diff [Flow]\n flowchart LR\n+A --> B\n```\n\n```mermaid\nflowchart LR\n-A --> B\n```\n";
    let out = expand_doc(md);
    assert_eq!(
        out,
        format!(
            "Intro\n\n```mermaid\nflowchart LR\nA --> B\nstyle A {ADDED_NODE}\nstyle B {ADDED_NODE}\nlinkStyle 0 {ADDED_EDGE}\n```\n\n```mermaid\nflowchart LR\n-A --> B\n```\n"
        )
    );
    assert!(matches!(expand_doc("No diagrams.\n```mermaid\ngraph LR\n```"), Cow::Borrowed(_)));
    assert!(
        expand_doc("~~~~mermaid diff\ngraph LR\n+A")
            .ends_with("~~~~mermaid\ngraph LR\nA\nstyle A fill:#dafbe1,stroke:#1a7f37,stroke-width:2px\n~~~~\n"),
        "unclosed: closed"
    );
    assert!(is_diff_info("mermaid diff") && is_diff_info(" Mermaid diff [A b]") && !is_diff_info("mermaid") && !is_diff_info("mermaid different"));
}
