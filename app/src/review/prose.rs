//! `[[path#symbol]]` and `[[path]]` refs in a guide's prose (the overview, a group's why, a
//! hunk's note and line notes). helmd resolves them when the guide is submitted
//! (`ReviewGuide.refs`); [`linkify`] turns a resolved ref into a link named by its symbol (or its
//! file), drawn monospace, that goes to its hunk and lights the function's lines there
//! ([`super::jump`]). A ref helmd could not resolve is the same name, monospace, not a link. Refs
//! inside code (a fenced block, an inline code span) stay as written.

use std::collections::BTreeMap;
use std::ops::Range;

use crate::protocol::ReviewSymbolRef;

/// Each replaced source range with its range in [`linkify`]'s output, in order.
pub type Rewrites = Vec<(Range<usize>, Range<usize>)>;

/// The scheme of a ref's link: `helm-ref:<path#symbol>`.
pub const SCHEME: &str = "helm-ref:";

/// The `[[ref]]`s in `md` outside fenced blocks and inline code: each one's byte range and ref.
pub fn find(md: &str) -> Vec<(Range<usize>, String)> {
    let mut out = Vec::new();
    let mut at = 0;
    let mut fence: Option<(char, usize)> = None;
    for line in md.split_inclusive('\n') {
        let start = at;
        at += line.len();
        let bare = line.trim_end_matches(['\n', '\r']);
        if let Some((c, n)) = fence {
            if super::callstack::closes(bare, c, n) {
                fence = None;
            }
            continue;
        }
        if let Some((c, n, _)) = super::callstack::fence(bare) {
            fence = Some((c, n));
            continue;
        }
        line_refs(bare, start, &mut out);
    }
    out
}

/// The refs in one line (`base`: its offset in the text), skipping inline code spans.
fn line_refs(line: &str, base: usize, out: &mut Vec<(Range<usize>, String)>) {
    let b = line.as_bytes();
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'`' {
            let n = b[i..].iter().take_while(|&&c| c == b'`').count();
            match line[i + n..].find(&"`".repeat(n)) {
                Some(e) => i += n + e + n,
                // An unclosed run is text.
                None => i += n,
            }
            continue;
        }
        if line[i..].starts_with("[[")
            && let Some(e) = line[i + 2..].find("]]")
        {
            let inner = &line[i + 2..i + 2 + e];
            let r = inner.trim();
            if !r.is_empty() && !inner.contains('[') {
                out.push((base + i..base + i + 2 + e + 2, r.to_string()));
                i += 2 + e + 2;
                continue;
            }
        }
        i += line[i..].chars().next().map_or(1, char::len_utf8);
    }
}

/// What a ref is called in the prose: its symbol, or a bare path's file name.
pub fn label(r: &str) -> &str {
    match r.split_once('#') {
        Some((_, sym)) if !sym.trim().is_empty() => sym.trim(),
        _ => r.trim_end_matches('/').rsplit('/').next().unwrap_or(r),
    }
}

/// `md` with its refs as Markdown: a resolved one a `[`name`](<helm-ref:…>)` link, the others
/// `` `name` ``; with its [`Rewrites`] (for [`remap`]).
pub fn linkify(md: &str, refs: &BTreeMap<String, ReviewSymbolRef>) -> (String, Rewrites) {
    let found = find(md);
    if found.is_empty() {
        return (md.to_string(), Vec::new());
    }
    let mut out = String::with_capacity(md.len() + found.len() * 16);
    let mut map = Vec::with_capacity(found.len());
    let mut last = 0;
    for (range, r) in found {
        out.push_str(&md[last..range.start]);
        let name = label(&r);
        let code = if name.contains('`') { format!("`` {name} ``") } else { format!("`{name}`") };
        let from = out.len();
        if refs.contains_key(&r) && !r.contains(['<', '>']) {
            out.push_str(&format!("[{code}](<{SCHEME}{r}>)"));
        } else {
            out.push_str(&code);
        }
        map.push((range.clone(), from..out.len()));
        last = range.end;
    }
    out.push_str(&md[last..]);
    (out, map)
}

/// A source range in the [`linkify`] output: shifted past the refs before it; one inside a ref
/// covers the whole of its replacement.
pub fn remap(map: &[(Range<usize>, Range<usize>)], r: Range<usize>) -> Range<usize> {
    // `end`: `p` is an exclusive end, so a range ending where a ref starts stays before it.
    let at = |p: usize, end: bool| {
        let mut shift: isize = 0;
        for (src, dst) in map {
            let (before, inside) = if end { (p <= src.start, p <= src.end) } else { (p < src.start, p < src.end) };
            if before {
                break;
            }
            if inside {
                return if end { dst.end } else { dst.start };
            }
            shift = dst.end as isize - src.end as isize;
        }
        p.saturating_add_signed(shift)
    };
    at(r.start, false)..at(r.end, true)
}

/// The tooltip of a ref's link: where it goes.
pub fn help(url: &str) -> Option<String> {
    url.strip_prefix(SCHEME).map(|r| format!("Go to {r}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn resolved(rs: &[&str]) -> BTreeMap<String, ReviewSymbolRef> {
        rs.iter().map(|r| (r.to_string(), ReviewSymbolRef { hunk: "a#1".into(), ..Default::default() })).collect()
    }

    #[test]
    fn refs_outside_code_are_found() {
        let md = "See [[src/a.ts#f]], `[[src/code.ts#x]]` and [[ src/b.rs ]].\n```ts\n[[src/fenced.ts#y]]\n```\nAfter [[src/c.ts#g]] [[]] [[a [[b]]";
        let refs: Vec<_> = find(md).into_iter().map(|(r, s)| (md[r].to_string(), s)).collect();
        assert_eq!(
            refs,
            vec![
                ("[[src/a.ts#f]]".into(), "src/a.ts#f".into()),
                ("[[ src/b.rs ]]".into(), "src/b.rs".into()),
                ("[[src/c.ts#g]]".into(), "src/c.ts#g".into()),
                ("[[b]]".into(), "b".into()),
            ]
        );
    }

    #[test]
    fn labels_name_the_symbol_or_the_file() {
        assert_eq!(label("src/a.ts#Review::jump"), "Review::jump");
        assert_eq!(label("app/src/review/jump.rs"), "jump.rs");
        assert_eq!(label("README.md#"), "README.md#");
    }

    #[test]
    fn resolved_refs_become_links_and_the_rest_code() {
        let md = "Calls [[src/a.ts#f]] from [[src/b.ts#gone]].";
        let (out, map) = linkify(md, &resolved(&["src/a.ts#f"]));
        assert_eq!(out, "Calls [`f`](<helm-ref:src/a.ts#f>) from `gone`.");
        assert_eq!(map.len(), 2);
        assert_eq!(&out[map[0].1.clone()], "[`f`](<helm-ref:src/a.ts#f>)");
        assert_eq!(linkify("No refs.", &resolved(&[])).0, "No refs.");
    }

    #[test]
    fn find_ranges_follow_the_rewrite() {
        let md = "Calls [[src/a.ts#f]] from here.";
        let (out, map) = linkify(md, &resolved(&["src/a.ts#f"]));
        let from = md.find("from").unwrap();
        let r = remap(&map, from..from + 4);
        assert_eq!(&out[r], "from");
        assert_eq!(remap(&map, 0..5), 0..5, "before a ref: unchanged");
        let inside = md.find("a.ts").unwrap();
        assert_eq!(&out[remap(&map, inside..inside + 4)], "[`f`](<helm-ref:src/a.ts#f>)", "inside: the whole link");
    }
}
