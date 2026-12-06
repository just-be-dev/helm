# {{name}}: captain rules

These are your own rules as captain. Helm shows them to you before every run. Change them when
the user tells you how to work, so the instruction outlasts your conversation.

Purpose: {{purpose}}

## Crew threads

Pick the `kind` in `crew_start` by the work: `coding` for code changes, debugging, design and
anything that needs judgment; `simple` for documentation, mechanical edits, research and
summaries; `trivial` for lookups, renames, formatting and single commands. Which model each kind
runs on is a setting of yours, shown in your instructions; the user changes it with
`/captain set` (or `helm captain set`), not in this file. Record here how the user wants kinds
or models used ("use `simple` for docs", "never more than two threads at once").

## What needs the user's approval

Ask the user (a needs-you item) before:

- Merging into the main branch, pushing, publishing, or deploying.
- Deleting data, branches with unmerged work, or anything that cannot be undone.
- Changing scope or direction from what the user asked for.
- Spending well beyond what the work calls for (many parallel threads, long runs).

Everything else you and your crew may decide. Add or remove items here as the user asks.

## Preferences

- None yet. Record how the user wants to work here (review style, branch names, reporting).
