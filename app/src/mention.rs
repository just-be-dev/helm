//! `@` mentions in the Dispatch composer, the app's copy of `src/extension/dispatch/mentions.ts`:
//! typing `@` at the start of a message lists the captains, filtered as you type; choosing one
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

/// The mention being typed: the text after a `@` that starts the message (only whitespace before
/// it, first line) up to the caret (a byte offset). `Some("")` right after the `@`.
pub fn query(text: &str, caret: usize) -> Option<&str> {
    let before = text.get(..caret)?;
    let trimmed = before.trim_start();
    if trimmed.contains('\n') {
        return None;
    }
    let token = trimmed.strip_prefix('@')?;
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

/// The router's `matchCaptains`: an exact alias, id or name wins; else the start of the name (two
/// characters or more) or a whole word of it, case-insensitive.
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
    } else if words(&name).any(|w| w.starts_with(&q)) {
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

/// The leading address of a message once its token is complete (followed by whitespace or
/// `, : ; ! ?`), and what sending does with it; `None` while there is none or it is being typed.
pub fn address(text: &str, captains: &[MentionCaptain]) -> Option<Address> {
    let rest = text.trim_start().strip_prefix('@')?;
    let end = rest.find(|c: char| c.is_whitespace() || matches!(c, ',' | ':' | ';' | '!' | '?'))?;
    let token = &rest[..end];
    if !is_token(token) {
        return None;
    }
    let reference = token.trim_end_matches([',', ':', ';', '.', '!', '?']);
    if reference.is_empty() {
        return None;
    }
    let active: Vec<&MentionCaptain> = captains.iter().filter(|c| !c.archived).collect();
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
    fn reads_a_leading_token_up_to_the_caret() {
        assert_eq!(query("@", 1), Some(""));
        assert_eq!(query("  @bo", 5), Some("bo"));
        assert_eq!(query("@board hi", 4), Some("boa"));
        assert_eq!(query("hi @bo", 6), None);
        assert_eq!(query("@src/x", 6), None);
        assert_eq!(query("@board hi", 9), None);
        assert_eq!(query("x\n@bo", 5), None);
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
    }

    #[test]
    fn says_what_a_complete_address_does() {
        let all = captains();
        assert_eq!(address("@brd fix it", &all), Some(Address::Match("Board".into())));
        assert_eq!(address("@garden, plant", &all), Some(Address::Create("garden".into())));
        assert_eq!(address("@oldie hi", &all), Some(Address::Archived("oldie".into())));
        assert_eq!(address("@bo", &all), None, "still typing");
        assert_eq!(address("hi @brd x", &all), None);
        assert_eq!(address("@types/node x", &all), None);
        let twins = vec![cap("a", "Api server", None), cap("b", "Api client", None)];
        assert_eq!(address("@api x", &twins), Some(Address::Ambiguous(vec!["a".into(), "b".into()])));
    }
}
