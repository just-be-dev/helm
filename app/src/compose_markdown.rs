//! Live markdown styling in the message composers: the draft stays the plain markdown that is sent,
//! only its look changes. The parser is the feed's (pulldown-cmark), so what looks bold or like code
//! while typing renders that way once sent. Markers stay visible, dimmed.

use std::ops::Range;

use pulldown_cmark::{CodeBlockKind, Event, Options, Parser, Tag, TagEnd};
use rune::{Key, KeyEvent, LineFill, Mods, Span, TextEdit};
use rune_kit::{Kit, TextArea};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Look {
    /// `inline code`, its ticks included.
    Code,
    /// A code block, its fence lines included; one still open runs to the end of the text.
    Block,
    Bold,
    Italic,
    Strike,
    Heading,
    Quote,
    Link,
    /// The markdown characters themselves (`**`, a fence line, a list's `-`, a link's target).
    Marker,
}

#[derive(Debug, Default, PartialEq)]
pub struct Styled {
    /// Byte ranges and their look. They overlap (bold in a quote); markers come last, so they win.
    pub runs: Vec<(Range<usize>, Look)>,
    /// Where Enter adds a line: from the end of a fence's opening line up to its closing line, or
    /// to the end of the text while it is open.
    pub fences: Vec<Range<usize>>,
}

/// The styled ranges of the markdown in `src`.
pub fn style(src: &str) -> Styled {
    let mut out = Styled::default();
    let mut markers: Vec<Range<usize>> = Vec::new();
    // The open link and where its text ends so far (links do not nest).
    let mut link: Option<(Range<usize>, usize)> = None;
    let options = Options::ENABLE_STRIKETHROUGH | Options::ENABLE_TABLES | Options::ENABLE_TASKLISTS;
    for (event, r) in Parser::new_ext(src, options).into_offset_iter() {
        if let Some((whole, text_end)) = &mut link
            && !matches!(event, Event::End(TagEnd::Link))
        {
            *text_end = r.end.clamp(*text_end, whole.end);
        }
        // A pair of `n`-byte markers around the range, and the look over all of it.
        let mut around = |n: usize, look: Look| {
            out.runs.push((r.clone(), look));
            markers.extend([r.start..r.start + n, r.end - n..r.end]);
        };
        match event {
            Event::Code(_) => around(leading(&src[r.clone()], '`'), Look::Code),
            Event::Start(Tag::Strong) => around(2, Look::Bold),
            Event::Start(Tag::Emphasis) => around(1, Look::Italic),
            Event::Start(Tag::Strikethrough) => around(leading(&src[r.clone()], '~'), Look::Strike),
            // Only `#` headings: with underlined ones, a list begun under a paragraph ("text\n-")
            // would flash as a heading.
            Event::Start(Tag::Heading { .. }) if src[r.clone()].starts_with('#') => {
                markers.push(r.start..r.start + leading(&src[r.clone()], '#'));
                out.runs.push((r, Look::Heading));
            }
            Event::Start(Tag::BlockQuote(_)) => {
                let mut at = r.start;
                for line in src[r.clone()].split_inclusive('\n') {
                    let signs = line.len() - line.trim_start_matches([' ', '>']).len();
                    if line[..signs].contains('>') {
                        markers.push(at..at + signs);
                    }
                    at += line.len();
                }
                out.runs.push((r, Look::Quote));
            }
            Event::Start(Tag::Item) => {
                let item = &src[r.clone()];
                markers.push(r.start..r.start + item.find(char::is_whitespace).unwrap_or(item.len()));
            }
            Event::TaskListMarker(_) => markers.push(r),
            Event::Start(Tag::Link { .. }) => link = Some((r.clone(), (r.start + 1).min(r.end))),
            Event::End(TagEnd::Link) => {
                if let Some((whole, text_end)) = link.take() {
                    markers.extend([whole.start..whole.start + 1, text_end..whole.end]);
                    out.runs.push((whole.start + 1..text_end, Look::Link));
                }
            }
            Event::Start(Tag::CodeBlock(CodeBlockKind::Indented)) => out.runs.push((r, Look::Block)),
            Event::Start(Tag::CodeBlock(CodeBlockKind::Fenced(_))) => fence(src, r, &mut out, &mut markers),
            _ => {}
        }
    }
    out.runs.extend(markers.into_iter().map(|r| (r, Look::Marker)));
    out.runs.retain(|(r, _)| !r.is_empty());
    out
}

fn leading(s: &str, c: char) -> usize {
    s.len() - s.trim_start_matches(c).len()
}

/// One fenced block at `r`: its look, its fence lines as markers, and where Enter adds a line.
fn fence(src: &str, r: Range<usize>, out: &mut Styled, markers: &mut Vec<Range<usize>>) {
    let block = src[r.clone()].trim_end_matches(['\n', '\r']);
    let opening = block.trim_start_matches(' ');
    let sign = if opening.starts_with('~') { '~' } else { '`' };
    let first_end = r.start + block.find('\n').unwrap_or(block.len());
    markers.push(r.start..first_end);
    // The last line closes it when it holds only a fence at least as long (in a quote, after `>`).
    let closing = block.rfind('\n').map(|at| at + 1).filter(|&at| {
        let line = block[at..].trim_start_matches([' ', '>']).trim_end();
        line.len() >= leading(opening, sign) && line.chars().all(|c| c == sign)
    });
    let end = match closing {
        Some(at) => {
            markers.push(r.start + at..r.start + block.len());
            out.fences.push(first_end..r.start + at);
            r.start + block.len()
        }
        None => {
            let end = if src[r.end..].trim().is_empty() { src.len() } else { r.start + block.len() };
            out.fences.push(first_end..end);
            end
        }
    };
    out.runs.push((r.start..end, Look::Block));
}

/// Enter in a fenced block adds a line instead of sending. False (so the field sends) outside one,
/// after its closing line, with a modifier (⌘↩ sends from anywhere), and while an IME composes.
pub fn enter(edit: &mut TextEdit, ev: &KeyEvent) -> bool {
    if ev.key != Key::Enter || ev.mods != Mods::default() || edit.is_composing() {
        return false;
    }
    let at = edit.anchor.min(edit.focus);
    let inside = style(&edit.text).fences.iter().any(|f| f.start <= at && at <= f.end);
    if inside {
        edit.insert("\n");
    }
    inside
}

/// `field` drawing `text` (its draft) with its markdown styled.
pub fn styled(field: TextArea, k: &Kit, text: &str) -> TextArea {
    let c = &k.c;
    let code_bg = k.alpha(c.text_base, 0.08);
    let mut spans = Vec::new();
    let mut fills = Vec::new();
    for (r, look) in style(text).runs {
        let span = Span::new(r.start, r.end);
        spans.push(match look {
            Look::Code => span.mono().size(k.ty.mono.size).bg(code_bg, 2.0),
            Look::Block => {
                // Rune fills lines that hold text: an empty last line joins at its first character.
                fills.push(LineFill::new(r.start, r.end).bg(code_bg));
                span.mono().size(k.ty.mono.size)
            }
            Look::Bold | Look::Heading => span.bold(),
            Look::Italic => span.italic(),
            Look::Quote => span.color(c.text_muted),
            // The text area takes no strikethrough lines, so struck text is dimmed.
            Look::Strike | Look::Marker => span.color(c.text_faint),
            Look::Link => span.color(c.text_accent),
        });
    }
    field.spans(spans).line_fills(fills)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The texts with `look` in `src`.
    fn all(src: &str, look: Look) -> Vec<&str> {
        style(src).runs.into_iter().filter(|(_, l)| *l == look).map(|(r, _)| &src[r]).collect()
    }

    /// Presses Enter with the caret at `|`.
    fn press(marked: &str, mods: Mods) -> (bool, String) {
        let at = marked.find('|').expect("a caret");
        let mut edit = TextEdit::new(marked.replacen('|', "", 1));
        edit.set_caret(at);
        let took = enter(&mut edit, &KeyEvent { key: Key::Enter, mods });
        (took, edit.text.clone())
    }

    #[test]
    fn inline_looks_keep_their_markers() {
        let src = "a **b** *c* _d_ ~~e~~ `f` ``g`h``";
        assert_eq!(all(src, Look::Bold), ["**b**"]);
        assert_eq!(all(src, Look::Italic), ["*c*", "_d_"]);
        assert_eq!(all(src, Look::Strike), ["~~e~~"]);
        assert_eq!(all(src, Look::Code), ["`f`", "``g`h``"]);
        assert_eq!(all(src, Look::Marker), ["**", "**", "*", "*", "_", "_", "~~", "~~", "`", "`", "``", "``"]);
        assert_eq!(all("***x***", Look::Bold).len() + all("***x***", Look::Italic).len(), 2, "nested");
    }

    #[test]
    fn unfinished_markers_and_plain_text_stay_plain() {
        for src in ["", "hello @board /to x", "**bold", "a `tick", "2 * 3 * 4", "snake_case_name", "~", "text\n-"] {
            assert_eq!(style(src).runs, [], "{src:?}");
        }
    }

    #[test]
    fn headings_quotes_lists_and_links() {
        assert_eq!(all("## Title\ntext", Look::Heading), ["## Title\n"]);
        assert_eq!(all("## Title", Look::Marker), ["##"]);
        assert_eq!(all("> a\n> b", Look::Marker), ["> ", "> "]);
        assert_eq!(all("- a\n- [ ] b\n1. c", Look::Marker), ["-", "-", "[ ]", "1."]);
        let link = "see [the **docs**](https://x.dev) now";
        assert_eq!(all(link, Look::Link), ["the **docs**"]);
        assert!(all(link, Look::Marker).contains(&"](https://x.dev)"));
        assert_eq!(all("[](x)", Look::Marker), ["[", "](x)"], "no text");
    }

    #[test]
    fn a_fence_works_closed_and_open() {
        let closed = "hi\n```rust\nlet **a** = `b`;\n```\nbye **now**";
        assert_eq!(all(closed, Look::Block), ["```rust\nlet **a** = `b`;\n```"]);
        assert_eq!(all(closed, Look::Marker), ["```rust", "```", "**", "**"]);
        assert_eq!(all(closed, Look::Code), [""; 0], "ticks in a fence are code, not markdown");
        assert_eq!(all(closed, Look::Bold), ["**now**"]);
        for open in ["```", "```rust", "```\n", "```\na `b` **c**\n\n", "~~~\n```\n", "````\n```\nx"] {
            assert_eq!(all(open, Look::Block), [open], "{open:?} runs to the end");
            assert_eq!(all(open, Look::Marker).len(), 1, "{open:?} has only its opening line");
        }
    }

    #[test]
    fn ranges_are_on_character_boundaries() {
        let src = "é **ü** `日本`\n> ñ\n\n```\n🎉\n";
        assert_eq!(all(src, Look::Bold), ["**ü**"]);
        assert_eq!(all(src, Look::Code), ["`日本`"]);
        assert_eq!(all(src, Look::Block), ["```\n🎉\n"]);
    }

    #[test]
    fn any_prefix_or_cut_of_a_draft_styles_without_panicking() {
        let src = "# H\n> **q** `c`\n> ```\n> x\n\n- [ ] *a* [l](u) <https://x.dev>\n  ```js\n  y\n  ```\n~~s~~ ![i](j) [![k](l)](m)\r\n```\r\nz\r\n```\r\n";
        for a in 0..src.len() {
            for b in a..=src.len() {
                for (r, _) in style(&src[a..b]).runs {
                    let _ = &src[a..b][r];
                }
            }
        }
    }

    #[test]
    fn enter_adds_a_line_only_inside_a_fence() {
        let none = Mods::default();
        assert_eq!(press("```rust|", none), (true, "```rust\n".into()), "after the opening line");
        assert_eq!(press("```\na|", none), (true, "```\na\n".into()));
        assert_eq!(press("```\na\n|", none), (true, "```\na\n\n".into()), "on an empty last line");
        assert_eq!(press("```\na|\n```", none), (true, "```\na\n\n```".into()), "in a closed one");
        assert!(!press("```\na\n```|", none).0, "sends after the closing line");
        assert!(!press("|```\na\n```", none).0, "and before the block");
        assert!(!press("```\na\n```\nb|", none).0);
        assert!(!press("run `x`|", none).0);
        assert!(!press("```\na|", Mods { cmd: true, ..none }).0, "⌘↩ sends");
    }
}
