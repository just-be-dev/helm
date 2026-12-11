//! Layout defaults for text. Rune text does not wrap and does not shrink in a row or column
//! (CSS `min-width: auto`), so a long string pushes its row wider than the pane and gets
//! clipped. Every text that can hold user, model or daemon data goes through one of these:
//! [`line`] (one line, cut with "…") or [`para`] (wraps, breaking inside an unbroken word).

use rune::El;

/// One line, cut with "…" at the container's edge; may shrink below its text's width.
pub fn line(e: El) -> El {
    e.truncate().shrink()
}

/// Wraps at the container's width, breaking inside a word only when it alone overflows
/// (URLs, ids, branch names); may shrink below its text's width.
pub fn para(e: El) -> El {
    e.wrap_anywhere().shrink()
}

/// Markdown reduced to one line of plain text for event rows and excerpts: no emphasis,
/// code ticks, heading or list marks, links as their label.
pub fn plain(md: &str) -> String {
    let mut out = String::new();
    for l in md.lines() {
        let l = l.trim_start().trim_start_matches(['#', '>']).trim_start();
        let l = l.strip_prefix("- ").or_else(|| l.strip_prefix("* ")).unwrap_or(l);
        out.push_str(l);
        out.push(' ');
    }
    // [label](url) -> label
    let mut s = String::new();
    let mut rest = out.as_str();
    while let Some(i) = rest.find('[') {
        let after = &rest[i + 1..];
        // The label may hold parentheses ("Slides (v2)"): the url's `)` is the first after `](`.
        let link = after.find("](").filter(|a| !after[..*a].contains('[')).and_then(|a| {
            let url = &after[a + 2..];
            url.find(')').filter(|b| !url[..*b].contains(char::is_whitespace)).map(|b| (a, a + 2 + b))
        });
        match link {
            Some((a, b)) => {
                s.push_str(&rest[..i]);
                s.push_str(&after[..a]);
                rest = &after[b + 1..];
            }
            None => {
                s.push_str(&rest[..=i]);
                rest = after;
            }
        }
    }
    s.push_str(rest);
    let s = s.replace("**", "").replace("__", "").replace('`', "");
    s.split_whitespace().collect::<Vec<_>>().join(" ")
}

#[cfg(test)]
mod tests {
    use super::plain;

    #[test]
    fn markdown_becomes_one_plain_line() {
        assert_eq!(plain("**Outcome: done.**\n- a `b`\n## H\n[x](http://y) z"), "Outcome: done. a b H x z");
    }
}
