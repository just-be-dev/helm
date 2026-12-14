//! The select card (`view/dispatch/pick_card.rs`): reading a select's title and options.

/// The heading and the quoted message of a select's title: `Which agent is this for?\n“excerpt”`.
pub fn split_title(title: &str) -> (&str, Option<&str>) {
    match title.split_once('\n') {
        Some((head, rest)) if !rest.trim().is_empty() => (head.trim(), Some(rest.trim())),
        _ => (title.trim(), None),
    }
}

/// Whether the option is the "create" choice (drawn with a plus).
pub fn is_create(option: &str) -> bool {
    option.starts_with("Create agent")
}
