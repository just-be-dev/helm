use super::*;

const BODY: &str = "participant app \"Helm app\"\nparticipant helmd\nservice pi \"pi child\" [[src/pi.ts]]\n%% a comment\n\n1. app -> helmd: thread.create(task) [[src/t.ts#create]]\n  store.tasks: +helm-12\nhelmd->pi: spawn\npi --> helmd: ready\n  helmd.threads = helm-12 running\n  not a delta\nhelmd -> helmd: think";

fn body() -> Block {
    let lines: Vec<&str> = BODY.lines().collect();
    parse(Some("Create".into()), &lines)
}

#[test]
fn headers_read_the_title() {
    assert_eq!(header("services [A b]"), Some(Some("A b".into())));
    assert_eq!(header(" services Plain"), Some(Some("Plain".into())));
    assert_eq!(header("services"), Some(None));
    assert_eq!(header("servicesx"), None);
    assert_eq!(header("mermaid"), None);
}

#[test]
fn parse_reads_participants_messages_and_deltas() {
    let b = body();
    let ids: Vec<_> = b.participants.iter().map(|p| (p.id.as_str(), p.label.as_str())).collect();
    assert_eq!(ids, vec![("app", "Helm app"), ("helmd", "helmd"), ("pi", "pi child")]);
    assert_eq!(b.messages.len(), 4);
    let m = &b.messages[0];
    assert_eq!((m.from, m.to, m.label.as_str(), m.reply), (0, 1, "thread.create(task)", false));
    assert_eq!(m.refs, vec!["src/t.ts#create".to_string()]);
    assert_eq!(m.deltas, vec![("store.tasks".to_string(), "+helm-12".to_string())]);
    assert_eq!((b.messages[1].from, b.messages[1].to, b.messages[1].label.as_str()), (1, 2, "spawn"));
    assert!(b.messages[2].reply);
    assert_eq!(b.messages[2].deltas, vec![("helmd.threads".to_string(), "helm-12 running".to_string())], "a line it cannot read is skipped");
    assert_eq!((b.messages[3].from, b.messages[3].to), (1, 1));
}

#[test]
fn an_undeclared_participant_becomes_a_column() {
    let b = parse(None, &["participant a", "a -> b: hi", "b.x: 1"]);
    assert_eq!(b.participants.iter().map(|p| p.id.as_str()).collect::<Vec<_>>(), vec!["a", "b"]);
    assert_eq!((b.messages[0].from, b.messages[0].to), (0, 1));
    let early = parse(None, &["a.x: before any message", "a -> b: hi"]);
    assert!(early.messages[0].deltas.is_empty());
}

#[test]
fn expand_draws_a_numbered_sequence_diagram_and_a_state_table() {
    let md = expand(&body(), "```");
    assert_eq!(
        md,
        "**Create**\n\n```mermaid\nsequenceDiagram\n  participant P0 as Helm app\n  participant P1 as helmd\n  participant P2 as pi child\n  P0->>P1: 1. thread.create(task)\n  P1->>P2: 2. spawn\n  P2-->>P1: 3. ready\n  P1->>P1: 4. think\n```\n\n| # | Message | State change |\n|---|---|---|\n| 1 | Helm app → helmd: thread.create(task) | `store.tasks` +helm-12 |\n| 3 | pi child → helmd: ready | `helmd.threads` helm-12 running |\n"
    );
    let plain = expand(&parse(None, &["a -> b: x; y | z"]), "~~~");
    assert!(plain.contains("  P0->>P1: 1. x, y | z\n~~~\n") && !plain.contains("| # |"), "{plain}");
}

#[test]
fn expand_doc_replaces_only_services_fences() {
    let md = "Intro.\n\n````services [T]\na -> b: hi\n````\nAfter.\n```ts\n```services\n```\n";
    let out = expand_doc(md);
    assert!(out.starts_with("Intro.\n\n**T**\n\n````mermaid\nsequenceDiagram\n"), "{out}");
    assert!(out.ends_with("````\nAfter.\n```ts\n```services\n```\n"), "a fence inside another stays: {out}");
    assert!(matches!(expand_doc("No blocks.\n```services-x\n```\n"), Cow::Borrowed(_)));
}

#[test]
fn blocks_find_ranges_and_unclosed_blocks_run_to_the_end() {
    let md = "x\n```services\na -> b: 1\n```\ny\n~~~services [Open]\nb -> a: 2";
    let found = blocks(md);
    assert_eq!(found.len(), 2);
    assert_eq!(&md[found[0].0.clone()], "```services\na -> b: 1\n```\n");
    assert_eq!(found[1].1.title.as_deref(), Some("Open"));
    assert_eq!(found[1].0.end, md.len());
}
