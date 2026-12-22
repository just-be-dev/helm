//! `callstack` blocks in a guide's markdown (overview, a group's why): one scenario traced as
//! nested calls, drawn as monospace tree rows. In a `callstack diff` block a `+` row is green, a
//! `-` row red, an unchanged row grey. A row with a `[[path#symbol]]` ref helmd resolved
//! (`ReviewGuide.refs`) shows a hand and "Go to path:line"; a click goes to its hunk and lights
//! the function's lines there ([`super::jump`]).
//!
//! ````md
//! ```callstack diff [Create a thread from the app]
//!  thread = createThread(task) [[src/daemon/threads.ts#createThread]]
//! -└── return spawnPi(task)
//! +├── worktree = ensureWorktree(task) # new: one per thread
//! +└── return spawnPi(task, worktree) [[src/pi-child/spawn.ts#spawnPi]]
//! ```
//! ````
//!
//! The markdown is split around the blocks ([`split`]); the text between them is drawn as before.

use std::collections::BTreeMap;
use std::ops::Range;

use rune::{El, Span, Tx, col, row, text};
use rune_kit::Kit;
use rune_kit::markdown::{Highlight, MarkdownStyle};

use crate::protocol::ReviewSymbolRef;
use crate::state::App;
use crate::ui;

/// One row: its mark (`+`, `-` or a space), the tree glyphs and call, an optional `# comment`,
/// and the `path#symbol` of each `[[ ]]` on it.
#[derive(Clone, Debug, PartialEq)]
pub struct Row {
    pub mark: char,
    pub text: String,
    pub comment: Option<String>,
    pub refs: Vec<String>,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Block {
    pub title: Option<String>,
    /// `callstack diff`: rows start with a `+`, `-` or space mark.
    pub diff: bool,
    pub rows: Vec<Row>,
}

/// A piece of a guide's markdown: text (a byte range of the source), a callstack block, a
/// `mermaid diff` block as the plain mermaid fence it draws ([`crate::mermaid_diff`]), a
/// `services` block ([`crate::services`]), or a `:::gallery` of before/after images
/// ([`super::gallery`]).
#[derive(Clone, Debug, PartialEq)]
pub enum Piece {
    Text(Range<usize>),
    Callstack(Block),
    Diagram(String),
    Services(crate::services::Block),
    Gallery(super::gallery::Gallery),
}

/// A fence line's marker (its char and length) and info string.
pub(crate) fn fence(line: &str) -> Option<(char, usize, &str)> {
    let t = line.strip_prefix("   ").or_else(|| line.strip_prefix("  ")).or_else(|| line.strip_prefix(' ')).unwrap_or(line);
    let c = t.chars().next().filter(|c| *c == '`' || *c == '~')?;
    let n = t.chars().take_while(|x| *x == c).count();
    (n >= 3).then(|| (c, n, &t[n..]))
}

pub(crate) fn closes(line: &str, c: char, n: usize) -> bool {
    fence(line).is_some_and(|(c2, n2, rest)| c2 == c && n2 >= n && rest.trim().is_empty())
}

/// The info string as a callstack header (`callstack [diff] [Title]`), or None for another fence.
fn header(info: &str) -> Option<(Option<String>, bool)> {
    let rest = info.trim_start().strip_prefix("callstack")?;
    if rest.chars().next().is_some_and(|c| c.is_alphanumeric() || c == '_') {
        return None;
    }
    let rest = rest.trim();
    let (diff, rest) = match rest.strip_prefix("diff") {
        Some(r) if r.is_empty() || r.starts_with(char::is_whitespace) || r.starts_with('[') => (true, r.trim()),
        _ => (false, rest),
    };
    let title = rest.strip_prefix('[').and_then(|r| r.strip_suffix(']')).unwrap_or(rest).trim();
    Some(((!title.is_empty()).then(|| title.to_string()), diff))
}

/// One row of a block's source; None for a blank line.
pub fn parse_row(line: &str, diff: bool) -> Option<Row> {
    if line.trim().is_empty() {
        return None;
    }
    let first = line.chars().next().unwrap_or(' ');
    let mark = if diff && (first == '+' || first == '-') { first } else { ' ' };
    let body = if diff && matches!(first, '+' | '-' | ' ') { &line[1..] } else { line };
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
    let plain = plain.trim_end();
    let (text, comment) = match plain.find(" # ") {
        Some(i) => (plain[..i].trim_end().to_string(), Some(plain[i + 3..].trim().to_string())),
        None => (plain.to_string(), None),
    };
    Some(Row { mark, text, comment, refs })
}

/// `md` split around its callstack, `mermaid diff`, `services` and `:::gallery` blocks; fences of
/// other languages stay text, whole. An unclosed fence runs to the end.
pub fn split(md: &str) -> Vec<Piece> {
    let mut out = Vec::new();
    let mut text_from = 0;
    let mut at = 0;
    let mut lines = md.split_inclusive('\n');
    while let Some(line) = lines.next() {
        let start = at;
        at += line.len();
        if let Some(title) = super::gallery::opens(line.trim_end_matches(['\n', '\r'])) {
            let mut items = Vec::new();
            for l in lines.by_ref() {
                at += l.len();
                let l = l.trim_end_matches(['\n', '\r']);
                if super::gallery::closes(l) {
                    break;
                }
                items.extend(super::gallery::parse_item(l));
            }
            if start > text_from && !md[text_from..start].trim().is_empty() {
                out.push(Piece::Text(text_from..start));
            }
            out.push(Piece::Gallery(super::gallery::Gallery { title, items }));
            text_from = at;
            continue;
        }
        let Some((c, n, info)) = fence(line.trim_end_matches(['\n', '\r'])) else { continue };
        let head = header(info);
        let mut body = Vec::new();
        for l in lines.by_ref() {
            at += l.len();
            let l = l.trim_end_matches(['\n', '\r']);
            if closes(l, c, n) {
                break;
            }
            body.push(l);
        }
        let diagram = crate::mermaid_diff::is_diff_info(info);
        let services = crate::services::header(info);
        if head.is_none() && !diagram && services.is_none() {
            continue;
        }
        if start > text_from && !md[text_from..start].trim().is_empty() {
            out.push(Piece::Text(text_from..start));
        }
        out.push(match head {
            Some((title, diff)) => Piece::Callstack(Block { title, diff, rows: body.iter().filter_map(|l| parse_row(l, diff)).collect() }),
            None if services.is_some() => Piece::Services(crate::services::parse(services.flatten(), &body)),
            None => {
                let marker: String = std::iter::repeat_n(c, n.max(3)).collect();
                Piece::Diagram(format!("{marker}mermaid\n{}\n{marker}\n", crate::mermaid_diff::expand(&body.join("\n"))))
            }
        });
        text_from = at;
    }
    if text_from < md.len() && !md[text_from..].trim().is_empty() {
        out.push(Piece::Text(text_from..md.len()));
    }
    out
}

/// `md` with each `callstack` fence drawn as markdown, for a document that is drawn as text (an
/// artifact): the title in bold, then the rows in a `diff` fence (so `+` rows are green and `-`
/// rows red) or a plain one, refs as plain text. Borrowed when it has none.
pub fn expand_doc(md: &str) -> std::borrow::Cow<'_, str> {
    let mut out = String::new();
    let mut found = false;
    let mut lines = md.split_inclusive('\n');
    while let Some(line) = lines.next() {
        let bare = line.trim_end_matches(['\n', '\r']);
        let Some((c, n, info)) = fence(bare) else {
            out.push_str(line);
            continue;
        };
        let head = header(info);
        let mut body = Vec::new();
        let mut raw = vec![line];
        for l in lines.by_ref() {
            raw.push(l);
            if closes(l.trim_end_matches(['\n', '\r']), c, n) {
                break;
            }
            body.push(l.trim_end_matches(['\n', '\r']));
        }
        let Some((title, diff)) = head else {
            out.extend(raw);
            continue;
        };
        found = true;
        let marker: String = std::iter::repeat_n(c, n.max(3)).collect();
        if let Some(t) = title {
            out.push_str(&format!("**{t}**\n\n"));
        }
        out.push_str(&format!("{marker}{}\n", if diff { "diff" } else { "text" }));
        for r in body.iter().filter_map(|l| parse_row(l, diff)) {
            let mark = if diff { r.mark.to_string() } else { String::new() };
            let comment = r.comment.map_or(String::new(), |c| format!("  # {c}"));
            out.push_str(&format!("{mark}{}{comment}\n", r.text));
        }
        out.push_str(&format!("{marker}\n"));
    }
    if found { std::borrow::Cow::Owned(out) } else { std::borrow::Cow::Borrowed(md) }
}

/// Where a ref lands, for its row's tooltip: `path:line`.
fn place(r: &str, to: &ReviewSymbolRef) -> String {
    let path = r.split('#').next().unwrap_or(r);
    match to.line {
        Some(l) => format!("{path}:{l}"),
        None => path.to_string(),
    }
}

/// A block drawn: its title, then its rows; `key` keys it (each row `<key>-row-<i>`).
pub fn view(k: &Kit, b: &Block, refs: &BTreeMap<String, ReviewSymbolRef>, key: &str) -> El {
    let mut rows = col().key(format!("{key}-rows")).w_full().py(4.0).radius(6.0).fill(k.c.surface_weak).border(1.0, k.c.border_weak);
    for (i, x) in b.rows.iter().enumerate() {
        let (fill, mark_color, color) = match x.mark {
            '+' => (Some(k.c.success.bg), k.c.success.icon, k.c.text_base),
            '-' => (Some(k.c.danger.bg), k.c.danger.icon, k.c.text_base),
            _ => (None, k.c.text_faint, if b.diff { k.c.text_muted } else { k.c.text_base }),
        };
        let mut body = x.text.clone();
        let mut spans = Vec::new();
        if let Some(c) = &x.comment {
            let from = body.len() + 2;
            body.push_str(&format!("  # {c}"));
            spans.push(Span::new(from, body.len()).color(k.c.text_faint));
        }
        let mut line = row()
            .key(format!("{key}-row-{i}"))
            .w_full()
            .min_w(0.0)
            .gap(4.0)
            .px(8.0)
            .child(text(if b.diff { x.mark.to_string() } else { String::new() }).font(k.ty.mono).color(mark_color).w(if b.diff { 10.0 } else { 0.0 }))
            .child(ui::para(text(body).font(k.ty.mono).color(color).spans(spans)).grow(1.0));
        if let Some(f) = fill {
            line = line.fill(f);
        }
        if let Some((r, to)) = x.refs.iter().find_map(|r| refs.get(r).map(|to| (r, to.clone()))) {
            let label = format!("Go to {}", place(r, &to));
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

/// A guide text drawn: markdown (its diagrams zoomable, `scope` keeping them apart) with its
/// `[[ref]]`s as links to their hunks ([`super::prose`]), its callstack blocks drawn as
/// [`view`]s, its `mermaid diff` blocks as their diagrams and its `services` blocks as
/// [`crate::services::view`]s, in place. `found`: find's highlights, by source range.
pub fn guide_text(s: &App, k: &Kit, src: &str, style: MarkdownStyle, scope: &str, found: Vec<(Vec<Range<usize>>, Highlight)>) -> El {
    let pieces = split(src);
    let empty = BTreeMap::new();
    let refs = s.review.as_ref().and_then(|r| r.guide()).map_or(&empty, |g| &g.refs);
    // A plain `![alt](src)` outside a gallery resolves against the version's assets too; one
    // without a picture shows its alt text, never the broken-image glyph.
    let pictures: std::rc::Rc<std::collections::HashMap<String, rune::image::Image>> = std::rc::Rc::new(
        s.review
            .as_ref()
            .map(|r| {
                r.gallery.0.iter().filter_map(|(src, p)| match p {
                    crate::artifacts::Picture::Image(i, _) => Some((src.clone(), i.clone())),
                    crate::artifacts::Picture::Sample(..) => None,
                })
            })
            .into_iter()
            .flatten()
            .collect(),
    );
    let draw = |md: rune_kit::Markdown, scope: &str| crate::diagram_zoom::zoomable_text(md, s, k, style.clone(), scope).build(k);
    let md = |range: Range<usize>, scope: &str| {
        let (text, map) = super::prose::linkify(&src[range.clone()], refs);
        let found: Vec<_> = found
            .iter()
            .filter_map(|(ms, h)| {
                let ms: Vec<_> = ms
                    .iter()
                    .filter(|m| range.start <= m.start && m.end <= range.end)
                    .map(|m| super::prose::remap(&map, m.start - range.start..m.end - range.start))
                    .collect();
                (!ms.is_empty()).then(|| (ms, h.clone()))
            })
            .collect();
        let md = crate::links::markdown(text)
            .on_link_tx(|s: &mut App, url: &str, tx: &mut Tx| match url.strip_prefix(super::prose::SCHEME) {
                Some(r) => s.review_ref(r, tx),
                None => s.open_link(url),
            })
            .link_help(|url| super::prose::help(url).or_else(|| crate::links::help(url)))
            .selectable(true)
            .highlights(found)
            .missing_image(rune_kit::MissingImage::AltText)
            .images({
                let pictures = pictures.clone();
                move |src: &str| pictures.get(src).filter(|i| i.is_ready() && i.error().is_none()).cloned()
            });
        draw(md, scope)
    };
    if pieces.iter().all(|p| matches!(p, Piece::Text(_))) {
        return md(0..src.len(), scope);
    }
    let mut c = col().w_full().gap(10.0);
    for (i, p) in pieces.into_iter().enumerate() {
        c = c.child(match p {
            Piece::Text(range) => md(range, &format!("{scope}{i}-")),
            Piece::Callstack(b) => view(k, &b, refs, &format!("{scope}callstack-{i}")),
            Piece::Diagram(d) => draw(crate::links::markdown(d), &format!("{scope}{i}-")),
            Piece::Services(b) => crate::services::view(k, &b, refs, &format!("{scope}services-{i}")),
            Piece::Gallery(g) => super::gallery::view(s, k, &g, &format!("{scope}gallery-{i}")),
        });
    }
    c
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_row_has_its_mark_text_comment_and_refs() {
        let r = parse_row("+├── worktree = ensureWorktree(task) [[src/w.ts#ensureWorktree]] # new: one per thread", true).unwrap();
        assert_eq!(r.mark, '+');
        assert_eq!(r.text, "├── worktree = ensureWorktree(task)");
        assert_eq!(r.comment.as_deref(), Some("new: one per thread"));
        assert_eq!(r.refs, vec!["src/w.ts#ensureWorktree".to_string()]);
        let r = parse_row(" thread = createThread(task)", true).unwrap();
        assert_eq!((r.mark, r.text.as_str(), r.comment, r.refs.len()), (' ', "thread = createThread(task)", None, 0));
        assert_eq!(parse_row("-x()", false).unwrap().text, "-x()", "no marks outside a diff block");
        assert!(parse_row("   ", true).is_none());
    }

    #[test]
    fn split_cuts_around_callstack_blocks_only() {
        let md = "Intro.\n\n```callstack diff [Pay]\n a()\n-└── b()\n```\nBetween.\n```ts\n```callstack\n```\n~~~callstack\nrun()";
        let pieces = split(md);
        assert_eq!(pieces.len(), 4, "{pieces:?}");
        assert_eq!(pieces[0], Piece::Text(0..8));
        let Piece::Callstack(b) = &pieces[1] else { panic!() };
        assert_eq!((b.title.as_deref(), b.diff, b.rows.len()), (Some("Pay"), true, 2));
        assert_eq!(b.rows[1].mark, '-');
        let Piece::Text(r) = &pieces[2] else { panic!() };
        assert_eq!(&md[r.clone()], "Between.\n```ts\n```callstack\n```\n", "a fence inside another stays text");
        let Piece::Callstack(b) = &pieces[3] else { panic!() };
        assert_eq!((b.title.clone(), b.diff, b.rows[0].text.as_str()), (None, false, "run()"), "unclosed: to the end");
        assert_eq!(split("No blocks."), vec![Piece::Text(0..10)]);
    }

    #[test]
    fn split_draws_a_mermaid_diff_as_its_expanded_diagram() {
        let md = "Before.\n````mermaid diff\n flowchart LR\n+A --> B\n````\nAfter.\n```mermaid\ngraph LR\n```\n";
        let pieces = split(md);
        assert_eq!(pieces.len(), 3, "{pieces:?}");
        let Piece::Diagram(d) = &pieces[1] else { panic!("{pieces:?}") };
        assert!(d.starts_with("````mermaid\nflowchart LR\nA --> B\nstyle A ") && d.ends_with("\n````\n"), "{d}");
        let Piece::Text(r) = &pieces[2] else { panic!() };
        assert_eq!(&md[r.clone()], "After.\n```mermaid\ngraph LR\n```\n", "a plain mermaid fence stays text");
    }

    #[test]
    fn expand_doc_draws_callstack_fences_as_diff_fences() {
        let md = "A.\n```callstack diff [Pay]\n a() [[x.ts#a]]\n+└── b() # new\n```\n```ts\nx\n```\n```callstack\nrun()\n```\n";
        assert_eq!(expand_doc(md), "A.\n**Pay**\n\n```diff\n a()\n+└── b()  # new\n```\n```ts\nx\n```\n```text\nrun()\n```\n");
        assert!(matches!(expand_doc("No blocks.\n"), std::borrow::Cow::Borrowed(_)));
    }

    #[test]
    fn split_reads_a_services_block() {
        let md = "Before.\n```services [S]\nparticipant a\na -> a: x\n```\nAfter.";
        let pieces = split(md);
        assert_eq!(pieces.len(), 3, "{pieces:?}");
        let Piece::Services(b) = &pieces[1] else { panic!("{pieces:?}") };
        assert_eq!((b.title.as_deref(), b.messages.len()), (Some("S"), 1));
    }

    #[test]
    fn headers_read_diff_and_title() {
        assert_eq!(header("callstack diff [A b]"), Some((Some("A b".into()), true)));
        assert_eq!(header(" callstack Plain"), Some((Some("Plain".into()), false)));
        assert_eq!(header("callstack"), Some((None, false)));
        assert_eq!(header("callstacks"), None);
        assert_eq!(header("ts"), None);
    }
}
