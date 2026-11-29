//! `@` mentions in the Dispatch composer, the app's copy of `src/extension/dispatch/mentions.ts`:
//! typing `@` at the start of a word, anywhere in a message, lists the captains, filtered as you type; choosing one
//! inserts `@handle `. When the router would not resolve what was typed, the last row says that
//! sending creates that captain (`src/protocol/auto-captain.ts`), or that the name is archived.
//!
//! Routing stays in helmd: this only mirrors the router's `matchCaptains` so the list and the
//! hint under the field say what sending will do.

/// A captain as the mention list sees it.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct MentionCaptain {
    pub id: String,
    pub name: String,
    pub alias: Option<String>,
    /// Hidden handles from before a rename: an exact one still resolves, but is never listed.
    pub former_aliases: Vec<String>,
    /// Headline, else purpose.
    pub about: String,
    pub needs_you: usize,
    pub archived: bool,
}

#[derive(Clone, Debug, PartialEq)]
pub enum RowKind {
    Captain {
        id: String,
    },
    /// No captain matches: sending creates one by this name.
    Create {
        name: String,
    },
    /// Only archived captains match: sending fails until one is unarchived.
    Archived {
        ids: Vec<String>,
    },
}

#[derive(Clone, Debug, PartialEq)]
pub struct MentionRow {
    pub kind: RowKind,
    /// Inserted after `@`.
    pub handle: String,
    pub label: String,
    pub description: String,
}

/// What a complete leading address does when sent (the hint under the composer).
#[derive(Clone, Debug, PartialEq)]
pub enum Address {
    /// Reaches this captain (its name).
    Match(String),
    /// Fits several captains: Dispatch asks which.
    Ambiguous(Vec<String>),
    /// Names no captain: sending creates one by this name.
    Create(String),
    /// Names only archived captains.
    Archived(String),
    /// No leading address, but mentions of several captains (their names): Dispatch's model decides.
    Several(Vec<String>),
}

const DESCRIPTION_CHARS: usize = 72;

/// The router's address token: a letter or digit, then letters, digits, `_ . -`.
fn is_token(s: &str) -> bool {
    let mut chars = s.chars();
    match chars.next() {
        Some(c) if c.is_alphanumeric() => chars.all(|c| c.is_alphanumeric() || matches!(c, '_' | '.' | '-')),
        _ => false,
    }
}

/// Characters that glue a `@` to what comes before (`me@x.com`, `x/@y`): then it is no mention.
/// The router's `findMentions` uses the same set.
fn glued(c: char) -> bool {
    c.is_alphanumeric() || matches!(c, '_' | '.' | '-' | '+' | '/' | '\\' | '@' | '=' | '&' | '%' | '#' | '~' | '$' | '`')
}

/// A line that opens or closes a fenced code block.
fn is_fence(line: &str) -> bool {
    let t = line.trim_start();
    t.starts_with("```") || t.starts_with("~~~")
}

/// The mention being typed: the text after a `@` that starts a word (at the start of a line, or
/// after whitespace or punctuation such as `(` `"` `,`) up to the caret (a byte offset).
/// `Some("")` right after the `@`; `None` for a path (`@src/`), an email (`me@x`), or in code.
pub fn query(text: &str, caret: usize) -> Option<&str> {
    let before = text.get(..caret)?;
    let line_start = before.rfind('\n').map_or(0, |i| i + 1);
    let line = &before[line_start..];
    let at = line.rfind('@')?;
    let token = &line[at + 1..];
    if token.contains(char::is_whitespace) || line[..at].chars().next_back().is_some_and(glued) {
        return None;
    }
    if line[..at].matches('`').count() % 2 == 1 || text[..line_start].lines().filter(|l| is_fence(l)).count() % 2 == 1 {
        return None;
    }
    if token.is_empty() || is_token(token) { Some(token) } else { None }
}

/// What `@` inserts for a captain: its alias, else its id (both resolve exactly).
pub fn handle(c: &MentionCaptain) -> String {
    match &c.alias {
        Some(a) if is_token(a) => a.clone(),
        _ => c.id.clone(),
    }
}

fn words(name: &str) -> impl Iterator<Item = &str> {
    name.split(|c: char| !c.is_alphanumeric()).filter(|w| !w.is_empty())
}

/// The router's `matchCaptains`: an exact alias, id or name wins; then a former name or alias
/// (from before a rename); else the start of the name (two characters or more) or a whole word
/// of it, case-insensitive.
pub fn match_captains<'a>(reference: &str, captains: impl IntoIterator<Item = &'a MentionCaptain> + Clone) -> Vec<&'a MentionCaptain> {
    let needle = reference.trim().to_lowercase();
    if needle.is_empty() {
        return Vec::new();
    }
    let exact: Vec<_> = captains
        .clone()
        .into_iter()
        .filter(|c| {
            c.alias.as_deref().is_some_and(|a| a.to_lowercase() == needle) || c.id.to_lowercase() == needle || c.name.to_lowercase() == needle
        })
        .collect();
    if !exact.is_empty() {
        return exact;
    }
    let former: Vec<_> = captains.clone().into_iter().filter(|c| c.former_aliases.iter().any(|a| a.to_lowercase() == needle)).collect();
    if !former.is_empty() {
        return former;
    }
    captains
        .into_iter()
        .filter(|c| {
            let name = c.name.to_lowercase();
            (needle.chars().count() >= 2 && name.starts_with(&needle)) || words(&name).any(|w| w == needle)
        })
        .collect()
}

fn is_subsequence(needle: &str, hay: &str) -> bool {
    let mut it = needle.chars().peekable();
    for c in hay.chars() {
        if it.peek() == Some(&c) {
            it.next();
        }
    }
    it.peek().is_none()
}

/// Lower is better; `None` when the query does not fit. Everything `match_captains` accepts
/// scores 0–2, so the captain a send would reach is always listed.
fn score(query: &str, c: &MentionCaptain) -> Option<u8> {
    let q = query.to_lowercase();
    let keys: Vec<String> = [c.alias.as_deref(), Some(c.id.as_str()), Some(c.name.as_str())].into_iter().flatten().map(str::to_lowercase).collect();
    let name = c.name.to_lowercase();
    if keys.contains(&q) {
        Some(0)
    } else if keys.iter().any(|k| k.starts_with(&q)) {
        Some(1)
    } else if words(&name).any(|w| w.starts_with(&q)) || c.former_aliases.iter().any(|a| a.to_lowercase() == q) {
        Some(2)
    } else if keys.iter().any(|k| k.contains(&q)) {
        Some(3)
    } else if keys.iter().any(|k| is_subsequence(&q, k)) {
        Some(4)
    } else {
        None
    }
}

fn one_line(t: &str, max: usize) -> String {
    let flat = t.split_whitespace().collect::<Vec<_>>().join(" ");
    if flat.chars().count() <= max {
        return flat;
    }
    let mut s: String = flat.chars().take(max - 1).collect();
    s.push('…');
    s
}

fn describe(c: &MentionCaptain) -> String {
    let needs = match c.needs_you {
        0 => String::new(),
        1 => " (1 needs you)".into(),
        n => format!(" ({n} need you)"),
    };
    let head = if c.name.to_lowercase() == handle(c).to_lowercase() { String::new() } else { format!("{} · ", c.name) };
    one_line(&format!("{head}{}{needs}", c.about), DESCRIPTION_CHARS)
}

/// The captain name a reference stands for (`autoCaptainName`): no trailing `, : ; . ! ?`.
fn auto_name(reference: &str) -> Option<String> {
    let name = reference.trim().trim_end_matches([',', ':', ';', '.', '!', '?']).trim();
    (!name.is_empty()).then(|| name.to_string())
}

/// Rows for a query: matching active captains, best first, then (when the router would not
/// resolve the query to an active captain) what sending does: create one, or fail on an archived one.
pub fn rows(query: &str, captains: &[MentionCaptain]) -> Vec<MentionRow> {
    let active: Vec<&MentionCaptain> = captains.iter().filter(|c| !c.archived).collect();
    let mut scored: Vec<(u8, &MentionCaptain)> =
        active.iter().filter_map(|c| if query.is_empty() { Some((0, *c)) } else { score(query, c).map(|s| (s, *c)) }).collect();
    scored.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| a.1.name.cmp(&b.1.name)));
    let mut out: Vec<MentionRow> = scored
        .into_iter()
        .map(|(_, c)| MentionRow {
            kind: RowKind::Captain { id: c.id.clone() },
            handle: handle(c),
            label: format!("@{}", handle(c)),
            description: describe(c),
        })
        .collect();
    if query.is_empty() || !match_captains(query, active.iter().copied()).is_empty() {
        return out;
    }
    let Some(name) = auto_name(query) else { return out };
    let archived = match_captains(&name, captains.iter().filter(|c| c.archived));
    if archived.is_empty() {
        out.push(MentionRow {
            kind: RowKind::Create { name: name.clone() },
            handle: query.to_string(),
            label: format!("Create captain “{name}”"),
            description: format!("no captain matches @{query}: sending creates one"),
        });
    } else {
        let ids: Vec<String> = archived.iter().map(|c| c.id.clone()).collect();
        out.push(MentionRow {
            kind: RowKind::Archived { ids: ids.clone() },
            handle: query.to_string(),
            label: format!("@{query} (archived)"),
            description: format!("archived captain {}: /captain unarchive {} first", ids.join(", "), ids[0]),
        });
    }
    out
}

/// Replace the `@query` before `caret` with `@handle ` (no extra space when one follows).
/// Returns the byte range to replace and the text to put there.
pub fn completion(text: &str, caret: usize, query: &str, handle: &str) -> (std::ops::Range<usize>, String) {
    let start = caret - query.len() - 1;
    let space = if text[caret..].starts_with(char::is_whitespace) { "" } else { " " };
    (start..caret, format!("@{handle}{space}"))
}

/// The text with code (fenced blocks, backtick spans) and URL-like words blanked, so no `@` in
/// them is read as a mention (the router's `maskCode` and URL rule). Only scanned for tokens.
fn mask(text: &str) -> String {
    let mut prose = String::with_capacity(text.len());
    let mut fenced = false;
    for line in text.split_inclusive('\n') {
        if is_fence(line) {
            fenced = !fenced;
            prose.push('\n');
        } else if fenced {
            prose.push('\n');
        } else {
            prose.push_str(line);
        }
    }
    // Backtick spans: a run of backticks, no backtick inside, the same run again.
    let mut out = String::with_capacity(prose.len());
    let mut rest = prose.as_str();
    while let Some(i) = rest.find('`') {
        out.push_str(&rest[..i]);
        let run = rest[i..].chars().take_while(|&c| c == '`').count();
        let after = &rest[i + run..];
        match after.find('`') {
            Some(j) if after[j..].starts_with(&rest[i..i + run]) => {
                out.push(' ');
                rest = &after[j + run..];
            }
            _ => {
                out.push_str(&rest[i..i + run]);
                rest = after;
            }
        }
    }
    out.push_str(rest);
    out.split_inclusive(char::is_whitespace)
        .map(|w| {
            let lower = w.to_lowercase();
            if lower.contains("://") || lower.starts_with("www.") || lower.starts_with("mailto:") { " " } else { w }
        })
        .collect()
}

/// The names of every complete `@name` mention in the text (the router's `findMentions`): at any
/// word start, ending at whitespace, `, : ; ! ?`, a closing bracket or quote. A token that runs to
/// the end of the text is still being typed and not listed.
fn mention_refs(text: &str) -> Vec<String> {
    let masked = mask(text);
    let mut refs = Vec::new();
    let mut prev: Option<char> = None;
    for (i, c) in masked.char_indices() {
        if c == '@' && !prev.is_some_and(glued) {
            let rest = &masked[i + 1..];
            let end = rest.find(|c: char| !(c.is_alphanumeric() || matches!(c, '_' | '.' | '-'))).unwrap_or(rest.len());
            let token = &rest[..end];
            let next = rest[end..].chars().next();
            let closes = next.is_some_and(|c| c.is_whitespace() || matches!(c, ',' | ':' | ';' | '!' | '?' | ')' | ']' | '}' | '"' | '”'));
            if closes && is_token(token) {
                let reference = token.trim_end_matches([',', ':', ';', '.', '!', '?']);
                if !reference.is_empty() {
                    refs.push(reference.to_string());
                }
            }
        }
        prev = Some(c);
    }
    refs
}

/// The address of a message once its token is complete (followed by whitespace or `, : ; ! ?`),
/// and what sending does with it; `None` while there is none or it is being typed. A leading
/// `@name` is the address (and may create a captain); without one, the captains mentioned
/// anywhere are: one captain is a match, several leave it to Dispatch, unknown names are text.
pub fn address(text: &str, captains: &[MentionCaptain]) -> Option<Address> {
    let active: Vec<&MentionCaptain> = captains.iter().filter(|c| !c.archived).collect();
    let Some(rest) = text.trim_start().strip_prefix('@') else { return mentioned(text, &active) };
    let end = rest.find(|c: char| c.is_whitespace() || matches!(c, ',' | ':' | ';' | '!' | '?'))?;
    let token = &rest[..end];
    if !is_token(token) {
        return mentioned(text, &active);
    }
    let reference = token.trim_end_matches([',', ':', ';', '.', '!', '?']);
    if reference.is_empty() {
        return None;
    }
    let found = match_captains(reference, active.iter().copied());
    match found.len() {
        1 => Some(Address::Match(found[0].name.clone())),
        n if n > 1 => Some(Address::Ambiguous(found.iter().map(|c| c.id.clone()).collect())),
        _ => {
            if match_captains(reference, captains.iter().filter(|c| c.archived)).is_empty() {
                Some(Address::Create(auto_name(reference)?))
            } else {
                Some(Address::Archived(reference.to_string()))
            }
        }
    }
}

/// Mentions anywhere (no leading address): the router's `readMentions`.
fn mentioned(text: &str, active: &[&MentionCaptain]) -> Option<Address> {
    let mut unique: Vec<&MentionCaptain> = Vec::new();
    let mut ambiguous: Vec<Vec<&MentionCaptain>> = Vec::new();
    for reference in mention_refs(text) {
        let found = match_captains(&reference, active.iter().copied());
        match found.len() {
            0 => {}
            1 => {
                if !unique.iter().any(|c| c.id == found[0].id) {
                    unique.push(found[0]);
                }
            }
            _ => {
                if !ambiguous.contains(&found) {
                    ambiguous.push(found);
                }
            }
        }
    }
    match (unique.len(), ambiguous.len()) {
        (0, 0) => None,
        (1, 0) => Some(Address::Match(unique[0].name.clone())),
        (0, 1) => Some(Address::Ambiguous(ambiguous[0].iter().map(|c| c.id.clone()).collect())),
        _ => {
            let mut names: Vec<String> = unique.iter().map(|c| c.name.clone()).collect();
            for c in ambiguous.into_iter().flatten() {
                if !names.contains(&c.name) {
                    names.push(c.name.clone());
                }
            }
            Some(Address::Several(names))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn cap(id: &str, name: &str, alias: Option<&str>) -> MentionCaptain {
        MentionCaptain { id: id.into(), name: name.into(), alias: alias.map(Into::into), about: format!("{name} purpose"), ..Default::default() }
    }

    fn captains() -> Vec<MentionCaptain> {
        vec![
            MentionCaptain { needs_you: 1, about: "Shipping the v2 board".into(), ..cap("board", "Board", Some("brd")) },
            cap("clef", "Clef music app", None),
            cap("helm", "Helm", None),
            MentionCaptain { archived: true, ..cap("old", "Oldie", None) },
        ]
    }

    #[test]
    fn a_former_handle_still_resolves_but_a_current_one_wins() {
        let renamed = MentionCaptain { former_aliases: vec!["Board".into(), "zed".into()], ..cap("board", "Pinboard", Some("pin")) };
        let list = [renamed.clone(), cap("clef", "Clef music app", None)];
        assert_eq!(match_captains("zed", list.iter()).iter().map(|c| c.id.as_str()).collect::<Vec<_>>(), ["board"]);
        // Another captain that now has the old handle takes it.
        let list2 = [renamed, cap("zed", "Zed", None)];
        assert_eq!(match_captains("zed", list2.iter()).iter().map(|c| c.id.as_str()).collect::<Vec<_>>(), ["zed"]);
        // Typing the exact old handle lists the captain under its current handle; a prefix of it does not.
        assert!(score("zed", &list[0]).is_some());
        assert!(score("ze", &list[0]).is_none());
        assert_eq!(handle(&list[0]), "pin");
    }

    #[test]
    fn reads_a_leading_token_up_to_the_caret() {
        assert_eq!(query("@", 1), Some(""));
        assert_eq!(query("  @bo", 5), Some("bo"));
        assert_eq!(query("@board hi", 4), Some("boa"));
        assert_eq!(query("@src/x", 6), None);
        assert_eq!(query("@board hi", 9), None);
    }

    #[test]
    fn reads_a_token_that_starts_a_word_anywhere() {
        assert_eq!(query("hi @bo", 6), Some("bo"), "middle");
        assert_eq!(query("ask @bo to fix", 7), Some("bo"));
        assert_eq!(query("fix it @", 8), Some(""), "end");
        assert_eq!(query("fix it,@he", 10), Some("he"), "after punctuation");
        assert_eq!(query("(cc @he", 7), Some("he"));
        assert_eq!(query("x\n@bo", 5), Some("bo"), "next line");
        assert_eq!(query("x\nthen @cl", 10), Some("cl"));
        assert_eq!(query("hé @bo", 7), Some("bo"), "byte offsets");
    }

    #[test]
    fn ignores_emails_paths_and_code() {
        assert_eq!(query("mail me@bo", 10), None);
        assert_eq!(query("see x/@bo", 9), None);
        assert_eq!(query("run `npm i @bo", 14), None);
        assert_eq!(query("run `x` @bo", 11), Some("bo"));
        assert_eq!(query("```\n@bo", 7), None);
        assert_eq!(query("```\nx\n```\n@bo", 13), Some("bo"));
    }

    #[test]
    fn lists_active_captains_and_describes_them() {
        let r = rows("", &captains());
        assert_eq!(r.iter().map(|r| r.label.as_str()).collect::<Vec<_>>(), ["@brd", "@clef", "@helm"]);
        assert_eq!(r[0].description, "Board · Shipping the v2 board (1 needs you)");
        assert_eq!(r[2].description, "Helm purpose");
    }

    #[test]
    fn filters_and_offers_to_create() {
        assert_eq!(rows("music", &captains())[0].handle, "clef");
        let r = rows("cl", &captains());
        assert_eq!(r.len(), 1);
        let r = rows("b", &captains());
        assert_eq!(r[0].handle, "brd");
        assert_eq!(r.last().unwrap().kind, RowKind::Create { name: "b".into() });
        assert_eq!(r.last().unwrap().label, "Create captain “b”");
        let r = rows("garden", &captains());
        assert_eq!(r.len(), 1);
        assert_eq!(r[0].kind, RowKind::Create { name: "garden".into() });
        let r = rows("oldie", &captains());
        assert_eq!(r[0].kind, RowKind::Archived { ids: vec!["old".into()] });
    }

    #[test]
    fn lists_every_captain_the_router_reaches() {
        let all = captains();
        for q in ["board", "brd", "bo", "clef", "music", "helm"] {
            let found = match_captains(q, all.iter().filter(|c| !c.archived));
            assert_eq!(found.len(), 1, "{q}");
            assert!(rows(q, &all).iter().any(|r| r.kind == RowKind::Captain { id: found[0].id.clone() }), "{q}");
        }
    }

    #[test]
    fn completes_with_a_trailing_space() {
        assert_eq!(completion("@bo", 3, "bo", "brd"), (0..3, "@brd ".to_string()));
        assert_eq!(completion("@bo hello", 3, "bo", "brd"), (0..3, "@brd".to_string()));
        assert_eq!(completion(" @", 2, "", "helm"), (1..2, "@helm ".to_string()));
        assert_eq!(completion("ask @bo now", 7, "bo", "brd"), (4..7, "@brd".to_string()));
        assert_eq!(completion("ask @", 5, "", "helm"), (4..5, "@helm ".to_string()));
    }

    #[test]
    fn says_what_a_complete_address_does() {
        let all = captains();
        assert_eq!(address("@brd fix it", &all), Some(Address::Match("Board".into())));
        assert_eq!(address("@garden, plant", &all), Some(Address::Create("garden".into())));
        assert_eq!(address("@oldie hi", &all), Some(Address::Archived("oldie".into())));
        assert_eq!(address("@bo", &all), None, "still typing");
        assert_eq!(address("@types/node x", &all), None);
        let twins = vec![cap("a", "Api server", None), cap("b", "Api client", None)];
        assert_eq!(address("@api x", &twins), Some(Address::Ambiguous(vec!["a".into(), "b".into()])));
    }

    #[test]
    fn says_what_mentions_anywhere_do() {
        let all = captains();
        assert_eq!(address("hi @brd x", &all), Some(Address::Match("Board".into())));
        assert_eq!(address("ask @helm to fix it", &all), Some(Address::Match("Helm".into())));
        assert_eq!(address("fix it (cc @helm)", &all), Some(Address::Match("Helm".into())));
        assert_eq!(address("fix it, @helm?", &all), Some(Address::Match("Helm".into())));
        assert_eq!(address("ask @helm and @HELM", &all), Some(Address::Match("Helm".into())));
        assert_eq!(address("tell @helm that @brd is done", &all), Some(Address::Several(vec!["Helm".into(), "Board".into()])));
        assert_eq!(address("ask @hel", &all), None, "still typing");
        assert_eq!(address("ask @garden x", &all), None, "unknown names are text mid-message");
        assert_eq!(address("mail me@helm.dev x", &all), None);
        assert_eq!(address("see https://x.dev/@helm x", &all), None);
        assert_eq!(address("run `@helm x` now", &all), None);
        assert_eq!(address("```\n@helm x\n```\nok", &all), None);
        assert_eq!(address("@brd ask @helm x", &all), Some(Address::Match("Board".into())), "a leading address wins");
        let twins = vec![cap("a", "Api server", None), cap("b", "Api client", None)];
        assert_eq!(address("ask @api x", &twins), Some(Address::Ambiguous(vec!["a".into(), "b".into()])));
    }
}
