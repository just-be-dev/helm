# History: searchable traces for captains and crew (design)

Status: phase 1 implemented (`src/daemon/history/`, `src/extension/shared/history-tools.ts`,
`helm history`, `test/daemon/history.test.ts`). Measured on the real `~/.helm` (77 session files,
174 MB): 31,151 rows, 58 MB index, cold build 5.9 s in 136 slices (worst slice 0.2 s), an
unchanged pass 1 ms, queries 1–14 ms. Phase 2 (NOTES.md slimming, app search box) waits for the
call log `~/.helm/history-calls.jsonl`. The user's words: "maybe we should give the ability for agents to
search the history of traces? Maybe it could be paired with some learnings from this article:
https://hatchery.build/blog/the-bitter-lesson-for-agent-memory"

**Recommendation.** helmd keeps a **history index**: one SQLite FTS5 database
(`~/.helm/history.db`, through Node's built-in `node:sqlite`) built from the Pi session files
helmd already owns, kept current a few seconds after every turn, with no model calls. Captains
and crew get two tools, `history_search` (ranked snippets, each with a `ref` such as
`helm-34:3f9a1c0e`) and `history_read` (the verbatim entries around a ref). The CLI gets
`helm history search|read`, and later the app gets a search box. No embeddings in phase 1.
Agents searching raw logs themselves is the result the article reports, and our captains run on
strong models that can retry a query with other words. Then, as phase 2, Helm's hand-curated memory
(NOTES.md, compaction summaries) gets smaller: it keeps what is needed on every turn and points
into the history for the rest. It no longer tries to keep everything.

A prototype index over today's real data (77 session files, 174 MB) took 1.6 s to build, is
47 MB on disk, and answers queries in 1–5 ms. Phase 1 is one helmd plugin, two tools, a CLI
command and a prompt paragraph.

Paths below are relative to the repo.

## 1. The article, in short

"The bitter lesson for agent memory" (Arjun Kumar, hatchery.build, 2 Dec 2026):

1. **Memory systems compress too early.** Encoding (fact extraction, compaction) and
   consolidation ("dreaming", wikis) compress events into a store before the future query is
   known, and that compression throws away information the query later needs.
2. **Raw log + agentic search wins.** An agent that runs FTS5 search and read-only SQL over its
   own immutable event log beats or matches the specialised memory systems (Mem0, Supermemory,
   Graphon, Mastra-style summaries) on DolphinBench, LongMemEval V1/V2, BEAM (up to 10M tokens)
   and Continual Learning Bench. It is also cheaper: DolphinBench 85.7% for $4.73 against
   Mem0's 70.7% for $96. Their tools: `sessions_list`, `sessions_search` (FTS5, ranked
   snippets with session id and turn index), `sessions_read` (a verbatim window `fromSeq..toSeq`)
   and `sessions_query` (read-only SQL).
3. **It scales with the model.** Stronger models write better queries, and the gap grows with
   history size (+6.4 points at 100K tokens, +13.8 at 10M on BEAM).
4. **Consolidation is a crutch for weak models.** A sleep-time wiki helped Haiku/Sonnet-class
   models (+0.13 to +0.23) and did nothing for the strongest (−0.004, −0.011).
5. **Compression should happen at query time.** The agent searches, reads around a hit, and
   searches again until it is sure (closed loop). A harness that pushes top-k matches into
   context (open loop) cannot do this.
6. **Memory is a cache and an index over the log.** Proposed hierarchy: **L0** hot cache (in
   context, zero hops, holds only what is used often, each fact citing the events it came from),
   **L1** index (high "information scent" pointers, one hop), **L2** the immutable log (lossless).
   Snippets, table names and episode summaries are information scent: they keep the agent from
   giving up a search too early.

**What applies to Helm.**

- Helm already has L0 and a partial L1. It is missing L2 search, the part the article finds
  matters most. L0 is NOTES.md, the digest, the `<helm-state>` block and the compaction summary,
  all in context. L1 is RECENT.md and the work log, task briefs and outcomes, and `crew_read`.
  L2 exists (every session is kept as JSONL, threads are never deleted), but agents cannot
  search it. They can only page one thread backwards with `crew_read`, or grep JSONL with bash,
  which none of them does.
- Captains and crew run on frontier models (Opus-class), so claims 3 and 4 point to
  search instead of more curation.
- Helm's compaction is exactly the "encode at context boundary" open-loop step the article
  criticises: a Haiku summary written before anyone knows what will be asked (§2.4).
- What does not carry over directly: raw SQL (claim 2) is hard to scope per captain (§3.1, §3.3),
  and the benchmarks are single-agent. Helm has several agents (a captain and its crew) whose
  histories are related, which makes a shared index more useful, not less.

## 2. What Helm has today

### 2.1 Volumes (measured 2026-12-02, 4 days of use)

| Source | Where | Count | Size |
| --- | --- | --- | --- |
| Session transcripts (captain + crew) | `~/.helm/captains/<id>/sessions/<thread>.jsonl` | 77 files, 6 captains | 174 MB |
| of which `helm` | `captains/helm/sessions/` | 43 | 87 MB |
| Dispatch session | `~/.helm/dispatch/sessions/` | 1 | 1 MB |
| Tasks | `captains/<id>/tasks/<id>.json` (`title`, `brief` ≤ 4 KB, `status`) | 71 | small |
| Threads | `captains/<id>/threads/<id>.json` (`task`, `lastReply` cut to ~4 KB) | 77 | small |
| Work log / RECENT.md | `captains/<id>/work/log.jsonl`, `drive/RECENT.md` | `helm`: 480 entries, 301 KB | RECENT 2–10 KB |
| NOTES.md | `drive/NOTES.md` | 6 | 2.8–23 KB (`helm`: 153 lines) |
| Reports, artifacts | `drive/reports/`, `drive/artifacts/` | 4 reports; `helm` 37 artifacts | small |
| Events, routing | `~/.helm/events.jsonl`, `routing.jsonl` | | 4.4 MB, 60 KB |
| User's other Pi sessions (not Helm) | `~/.pi/agent/sessions/` | 420 dirs | 2.2 GB |

What is in the 174 MB of sessions (text only; 30,845 indexable rows):

| Part | Count | Text |
| --- | --- | --- |
| Tool results | 15,141 | 27.9 MB full, 13.9 MB capped at 2 KB each |
| Tool calls (name + arguments) | 13,574 | 7.8 MB, 4.1 MB capped at 1 KB |
| Compaction summaries | 641 | 9.0 MB, mostly repeats (each one rewrites the previous) |
| Thinking | | 4.7 MB |
| Assistant text | 2,257 | 0.8 MB |
| User text | 523 | 0.6 MB |
| Images (base64) | | 39.6 MB |

The conversation itself, what the user and agents said, is about 1.4 MB. Tool traffic is about
18 MB once capped. A side finding: each compaction entry stores a copy of the system message
(about 65 KB), which adds up to 42 MB, a quarter of all session bytes. That is outside this design. The
indexer just skips it.

### 2.2 Who can read what today

- `thread.read` / `crew_read` (`src/daemon/supervisor/handlers.ts:876`,
  `src/pi-child/transcript.ts` `readTranscript`): state, last reply, and transcript pages with
  `sinceEntryId` / `beforeEntryId`. Roles: user and captain. A captain can read its own crew,
  but not its own pre-compaction past (it is not a crew thread), and crew cannot read anything.
  This is the right primitive for `history_read`; there is no search over it.
- `captain_list` / `captain_digest`: captains may read every captain's digest (the precedent for
  cross-captain read-only access, `src/protocol/methods.ts:9`).
- Agents have bash, so they *can* `rg` the JSONL files. In practice none do: the files are not
  mentioned anywhere in their prompts, lines are huge, and there is no thread→file mapping.

### 2.3 context-mode's `ctx_search`

context-mode is a user Pi package (`npm:context-mode` in `~/.pi/agent/settings.json`), not part
of Helm. It keeps one SQLite DB per project (`~/.context-mode/projects/<hash>/context.db`,
51 DBs, 213 MB), with FTS5 tables (`chunks`, porter + trigram) over large tool output that went
through its own tools (`ctx_execute`, `ctx_index`, oversized results), plus a session event table
for `ctx_resume`. Captains do use it (a captain ran `ctx_search` right after a compaction), but:

- it indexes only output that passed through its tools, not the conversation (no user
  requests, decisions or replies);
- its scope is a Pi project: a captain's cwd is its Drive and each crew thread's is its own
  worktree, so the captain cannot see crew history through it, nor crew each other's;
- it is optional (users who start lean threads with `pi.captainArgs: ["--no-extensions"]` lose
  it), and Helm cannot depend on a user extension.

It is a useful model (FTS5, porter, snippets, "search instead of reading"). It is not where Helm's
history should live. The two coexist: `ctx_search` for this session's bulky tool output,
`history_search` for what any thread of this captain said and did.

### 2.4 What compaction loses

Helm compacts captains at 120k→160k tokens and crew at 70k→100k (crew 115k→130k with a catch-up since)
(`src/extension/compaction/`, DESIGN.md "Compaction"), with a Haiku summary in a fixed template
(Objective, Requirements, Decisions, Work State, Next Move, Relevant Files, Important Context),
followed by the `<helm-state>` block and a nudge to read NOTES.md. `helm-captain` has been
compacted 7 times, `effect-ui-rune-2` 188 times, and there are 641 compactions overall.

Reading the seven `helm-captain` summaries in order:

- **Finished projects collapse into id lists.** By the 7th summary the first 30 threads of work
  (OAuth, billing, the Dispatch feed, artifacts, @mentions, ...) are one line, "helm-1–helm-9,
  helm-11–helm-15, ...: OAuth, classifier, billing, digests, ...". *Why* each was decided and
  *how* it was built is gone from the captain's context. The 6th summary (11.3k chars) still had
  some of it; the 7th (6.3k chars) dropped it when the objective switched to the task system.
- **Requirements and decisions of the previous objective are dropped.** The template's
  Requirements and Decisions sections describe the current objective only.
- **Facts the user stated once survive only if someone copied them.** The template keeps the
  current objective's details. A passing remark about an earlier topic (a profile name, a
  preference, a "Not now" on the ACP spike) stays only if the captain copied it into NOTES.md.
  NOTES.md is how captains work around compaction, and that is why it keeps growing.
- **NOTES.md is over-curated.** `helm`'s NOTES.md has a "Threads" log with one line appended per
  thread, which duplicates the task store and RECENT.md. Captains made 262 tool calls that
  write NOTES.md (`notes` append, edit/write, `>>` in bash) across 6 captain sessions in 4 days
  (117 in `helm-captain`). Each one spends a step writing down, in advance, what might be asked
  later: the article's "encoding" cost.
- **Cross-session facts are unreachable.** The cantrip captain spent a turn grepping branches and
  `~/code` for "Oracle" and then asked the user "Which repo, branch, PR or session is it in?" In
  the prototype index below, `oracle` hits in 34 entries (including that captain's own earlier
  search). History search finds it only if the original lives in a Helm session: the user's
  non-Helm Pi sessions stay out of the index (decided, §5).

RECENT.md (helmd's rolling "Recent work" summary from the work log) partly covers the first
point: it has a paragraph per piece of work with thread ids and commits. It is an L1 index, and
a good one, but it is lossy too and it has no way to expand an entry into the conversation
behind it.

## 3. Design

### 3.1 Scope and privacy

A captain's crew run in the captain's project with the user's tools, including bash, and can read
`~/.helm` already. So scoping here is about **focus and least surprise, not security**. The
design should not claim otherwise.

| Caller | Default scope | May widen to |
| --- | --- | --- |
| Captain | its own captain: its own session, all its crew threads (archived included), its tasks and Drive | another captain (`captain: "<id>"`) or `"all"`, read-only. The same rule as `captain_digest` today. |
| Crew | its own captain's history (the same set as the captain) | nothing |
| Dispatch | all captains (it answers the user's questions about them) | |
| CLI / app (user) | all captains | |

- Results always name their captain and thread, so cross-captain hits are never mistaken for
  one's own.
- Crew see the captain's conversation with the user. That is where requirements and
  decisions live ("the user said not to touch X"), and crew already get the captain's
  `crew_task` text. If the user wants crew limited to crew threads + reports, that is a one-line
  filter (open question 1).
- **Secrets.** Transcripts can contain tokens that a tool printed. The indexer redacts common
  token shapes before indexing (`sk-…`, `Bearer …`, `ghp_…`, `-----BEGIN … KEY-----`, long hex/base64
  after `token=`/`secret=`/`key=`). This keeps them out of snippets, which get copied around. The raw
  file is unchanged, and `history_read` shows raw entries with the same redaction.
- No new on-disk exposure: the index is derived from files already under `~/.helm`, it lives
  under `~/.helm`, and only helmd opens it.

### 3.2 The index

**Where.** One database, `~/.helm/history.db`, owned by a helmd plugin
(`src/daemon/history/`). It goes through `node:sqlite` (built into Node ≥ 22.5. Node 24 has FTS5
and the trigram tokenizer compiled in, checked with `node:sqlite` on v24.18.1). So there is no new
dependency, and the "Node built-ins only" rule for helmd holds. A single DB with a `captain`
column, not one per captain: cross-captain search is one query, there is only one writer
(helmd), and deleting a captain's history is `DELETE … WHERE captain = ?`. The DB is a **derived
cache**: deleting it rebuilds it from the session files at the next start.

**Rows.** One row per searchable unit:

| kind | From | Body |
| --- | --- | --- |
| `user` | session `message` role user | text (Helm `[helm]` notes included; images dropped) |
| `assistant` | role assistant | text parts |
| `tool_call` | assistant `toolCall` parts | `name` + JSON arguments, cut to 1 KB |
| `tool_result` | role toolResult | text, the first 1.5 KB + last 0.5 KB, with `isError` |
| `summary` | `compaction` entries | summary (without the state block); excluded from search by default because summaries repeat each other |
| `task` (phase 2) | `tasks/*.json`, thread `lastReply` | title + brief; outcome (final reply) on done |
| `report`, `artifact` (phase 2) | Drive `reports/*.md`, markdown/text artifacts | split at headings into ~2 KB chunks |
| `work` (phase 2) | `work/log.jsonl` | entry text |

Not indexed: thinking (4.7 MB. It is reasoning, often noisy, and agents never see other threads'
thinking today; phase 3 may add it behind `kind`), images, system messages, the compaction entry's
stored system message, custom entries, and the user's non-Helm Pi sessions. The last is
decided, not deferred: Helm agents never search histories unrelated to Helm (§5).

**Schema** (sketch):

```sql
CREATE TABLE entries (
  rowid INTEGER PRIMARY KEY,
  captain TEXT NOT NULL, thread TEXT NOT NULL,   -- thread id = task id
  source TEXT NOT NULL,                          -- session | task | report | artifact | work
  entry_id TEXT NOT NULL,                        -- Pi entry id (8 hex) or a path/anchor
  ts TEXT NOT NULL, kind TEXT NOT NULL, tool TEXT, is_error INTEGER,
  body TEXT NOT NULL
);
CREATE INDEX entries_scope ON entries(captain, thread, ts);
CREATE VIRTUAL TABLE entries_fts USING fts5(
  body, content='entries', content_rowid='rowid',
  tokenize='porter unicode61 remove_diacritics 2'
);
CREATE TABLE sources (path TEXT PRIMARY KEY, captain TEXT, thread TEXT,
  offset INTEGER, size INTEGER, first_entry TEXT, indexed_at TEXT);
```

Porter + unicode61 handles prose and splits identifiers on punctuation (`helm-34` → phrase
`"helm 34"`, `prc_v2` → `"prc v2"`), which FTS5 phrase queries match. Prefix queries (`compact*`)
work. A trigram table for substring search of code would roughly double the size. It is deferred
until searches for identifiers are seen to miss.

**Incremental indexing.** The usage ledger (`src/daemon/usage/ledger.ts`) already reads the same
session files with a byte-offset cursor per file, a few seconds after a turn settles, every 5
minutes, and as a backfill on first run. The history plugin uses the same triggers and the same
cursor idea:

1. On a trigger, for each session file whose size differs from `sources.size`, read from
   `offset` to the last complete line, parse, insert rows, advance `offset`. All of this happens
   in one transaction per file.
2. If the file shrank, or its first entry id changed (Pi rewrote it: forks, `context_edit`),
   delete that file's rows and re-read it from 0.
3. Backfill runs in slices (about 500 lines, then `setImmediate`), because `node:sqlite` is synchronous
   and helmd must keep answering the socket. A full backfill of today's data is 1–3 s of CPU,
   spread out.
4. Task, report and artifact rows (phase 2) are upserted on their existing events
   (`task.changed`, artifact publish, `thread.state` done).

Freshness: rows lag a turn by a few seconds. A thread never needs to search its own last few
turns, which are in its context anyway.

**Ranking.** Plain BM25 surfaces tool output first, because tool results are 90% of the text.
In the prototype, the top 5 hits for `oauth client` were all a fetched web page. Weighting by kind
(`bm25 × {user, assistant, summary, task, report: 1.0; tool_call: 0.6; tool_result: 0.3}`) gave
the captain's own discussion, the user's message and the earlier thread's notes first. A small
recency boost breaks ties. Results are capped at 3 per thread by default, so that one long crew
run cannot fill the page.

**Size.** Prototype, all of today's data with these caps: 30,845 rows, 47 MB including
duplicated summaries (about 35 MB without them), built in 1.6 s. At the current rate (about 10 MB
of index a day across 6 captains) that is a few GB a year. Two config knobs in
`config.json` `history`: `toolResultChars` (default 2000) and `maxDays` (default unset: keep
everything, as the session files themselves are kept). `helm history stats` shows the size. A
`VACUUM` runs after large deletes.

**Embeddings: no, for now.** Reasons:

- The article's result is FTS5 + an agent. Its point is that the model doing the search is what
  improves, and our captains are the strong models it found need no consolidation.
- Embeddings mean a model call for every new row (about 30k rows in 4 days), a provider,
  credentials, a network dependency in helmd, and a vector store that is not built into Node.
  The FTS index costs nothing per row.
- The usual reason for embeddings is paraphrase ("the login thing" vs "OAuth client"). A closed-loop agent
  handles it by searching again with other words, and snippets give it the vocabulary.
- Revisit if phase 1 telemetry shows searches that end with no hit and then a question to the
  user that history could have answered. A hybrid (FTS + `sqlite-vec` or Workers AI embeddings)
  can be added later without changing the tools.

### 3.3 Tools, methods, CLI, app

**helmd methods** (new, additive; protocol file `src/protocol/history.ts`, roles: all four):

```ts
"history.search": {
  params: {
    query: string;                 // FTS5 syntax: words, "phrases", prefix*, OR, NOT
    captainId?: string | "all";    // default: caller's own (captain/crew); required for cli/dispatch unless "all"
    threadId?: string;             // one thread (= task)
    kinds?: HistoryKind[];         // default: all but "summary"
    since?: string; until?: string;// ISO time or "7d", "2026-11-29"
    limit?: number;                // default 10, max 50
    perThread?: number;            // default 3
  };
  result: { hits: HistoryHit[]; total: number; indexedThrough?: string; pending?: number };
};
interface HistoryHit {
  ref: string;            // "<threadId>:<entryId>", e.g. "helm-34:3f9a1c0e"
  captainId: string; threadId: string; threadName?: string; taskStatus?: string;
  kind: HistoryKind; tool?: string; isError?: boolean;
  time: string; snippet: string;  // FTS5 snippet(), ~12 tokens each side, hits marked
}
"history.read": {
  params: { ref: string; before?: number; after?: number; maxChars?: number };
  // default before 3, after 8; maxChars per entry default 2000
  result: { thread: ThreadSummary; items: TranscriptItem[]; firstRef: string; lastRef: string; truncated: boolean };
};
```

`history.read` for session refs is `readTranscript` with an "around" window: it adds one option
to `src/pi-child/transcript.ts` and reads the raw file (lossless), not the index. For `task:` /
`report:` refs it returns the document or chunk. Paging is calling `history.read` again on
`firstRef` / `lastRef`. Scoping uses the same check as search, so a crew thread cannot read
another captain's ref.

**Agent tools** (captain and crew, in a shared module both register, e.g.
`src/extension/shared/history-tools.ts`):

- `history_search { query, captain?, thread?, kind?, since?, limit? }` returns one line per
  hit: `helm-34:3f9a1c0e  2026-11-30 14:02  helm-34 "Task system" (done)  assistant  …snippet…`
  followed by `N more; narrow with thread/kind/since, or read a ref with history_read`. This is
  about 60 tokens a hit, so under 1k for a page.
- `history_read { ref, before?, after? }` returns the entries as role-prefixed text, with tool
  results cut and `[…N chars cut, history_read with maxChars]`.

Phase 1 has no SQL tool. The article's `sessions_query` (arbitrary read-only SQL) is powerful,
but per-caller scoping on raw SQL needs either a per-captain DB file or an authorizer callback.
The structured filters above cover the common SQL uses (one thread, a time range, errors only).
`history_search` with an empty `query` lists the newest entries matching the filters, which
works as the article's `sessions_list`. A scoped `history_query` is phase 3, if agents are seen
working around the filters.

**CLI** (`src/cli/`): `helm history search <query> [--captain id|all] [--thread id] [--kind …]
[--since 7d] [--json]` and `helm history read <ref> [--before n --after n]`, plus
`helm history stats` (rows, size, lag) and `helm history rebuild`.

**App** (phase 2): a search field in the captain view (and a global one over all captains):
results grouped by thread, and a click opens the thread scrolled to the entry. The app already
renders transcripts via `thread.read`, so it only needs `history.search` and an anchor.

### 3.4 Prompt guidance: search instead of over-curating

The captain prompt (`src/extension/captain/prompt.ts`) gains a short "History" paragraph, and
the crew prompt a shorter one:

> Everything you, your crew and the user said is kept and searchable with `history_search`
> (your own conversation from before a compaction, every crew thread including archived ones).
> Before you ask the user something they may already have told you, or redo work that an
> earlier thread may have done, search first; then `history_read` the best hit to see the
> context. Search again with other words when the first try finds nothing. Hits are old: the
> digest, your tasks and NOTES.md say what is true *now*.

Crew get: "Before investigating something from scratch, `history_search` for earlier threads of
this captain that touched it (a failing approach, a decision, a command that worked)."

**NOTES.md shrinks to an L0 cache** (the article's "memory as a cache with references"). The
template and the prompt change to:

- *Keep:* goal, the current plan, standing decisions and user preferences that apply on most
  turns, open questions. Each decision cites its source (`decided 2026-11-30, helm-captain:3f9a1c0e`),
  so it can be checked and replaced when a newer event contradicts it.
- *Drop:* the "Threads" section (the task store, `task_list` and RECENT.md already hold it),
  narrative logs of what happened, copies of crew reports, and anything kept "in case".
- The prompt drops "Update it after every change of plan" in favour of "Update it when something
  you will need on most turns changes. Everything else is in the history."

This is phase 2 (decided with the user, §5), after phase 1 has shown that captains actually search. If NOTES.md is slimmed
before agents can search, information is lost.

### 3.5 Compaction

Lean summaries are not about saving tokens. Today's summaries are 6–11k chars (2–3k tokens),
which is small next to a 120k context. The gains are accuracy and a way back to the detail:

- **After every compaction, the reminder** (`compactedNotesReminder` and the `<helm-state>`
  block) adds one line: "Older conversation is summarised above; the full text is searchable
  with `history_search` (`thread: <own id>`, `until: <cut time>`)." This is phase 1 and free.
- **Summaries carry pointers** (phase 2): `serializeConversation` input gets entry ids as
  prefixes (`[3f9a1c0e] user: …`), and the template asks for refs next to decisions and
  completed work (`- OAuth client via Alchemy, adopt-on-redeploy (helm-captain:3f9a1c0e, helm-2)`).
  Haiku is good at copying ids. The summary turns into an L1 index with real information scent.
- **Completed work becomes one line per objective with refs**, instead of the id lists that grow
  without end. The template's Requirements/Decisions cover the current objective only, and say so.
- Thresholds stay as they are. Compacting earlier because history is searchable is tempting, but
  it should wait for evidence from phase 1.

### 3.6 Cost and latency

- **Index:** no model calls. CPU is about 1.6 s for 174 MB at backfill (prototype in Python's
  sqlite3; Node's is the same SQLite), then milliseconds per turn. Disk is about 25–30% of the
  session bytes.
- **Query:** 1–5 ms for a ranked page in the prototype (30k rows). FTS5 stays in
  milliseconds into the millions of rows.
- **Tokens:** a search page is under 1k tokens, a read about 1–3k. A captain that searches
  twice after a compaction spends about 5k tokens. That is cheaper than one wrong question
  to the user or one re-done investigation, and cheaper than the NOTES.md appends it replaces
  (262 write calls so far).
- **Risk of over-use:** the guidance says "before asking / re-doing", not "every turn". Phase 1
  records each call (tool, query, hit count, whether a read followed) in the usage or events
  log, so we can see how agents actually use it.

### 3.7 Failure modes

| Failure | Handling |
| --- | --- |
| Index behind (backfill running, helmd just started) | Results carry `indexedThrough` and `pending`. The tool prints "index catching up: N files pending". |
| DB corrupt or deleted | Derived cache: helmd deletes it and rebuilds in the background, and search answers "rebuilding" meanwhile. |
| `node:sqlite` missing (Node < 22.5) | The plugin does not register, methods stay `NotImplemented`, and the tools say history search is unavailable. Helm already requires Node 24. |
| Session file rewritten by Pi | Detected by size or first-entry change; that file is re-indexed. |
| Huge lines (images, 80 KB system messages) | Parsed and skipped by part type; bodies are capped before insert. |
| Noise (tool output dominates) | Kind weights, per-thread cap, `kind` filter; the snippet shows the kind. |
| Stale facts returned as current | Every hit has a timestamp; guidance says current state comes from digest/tasks/NOTES.md. |
| Secrets in snippets | Redaction at index time (§3.1). |
| Synchronous SQLite blocking helmd | Sliced backfill; queries are ms. If needed later, move the indexer to a `worker_thread` (same DB, WAL mode). |
| Query syntax errors (FTS5 is strict about `-`, `:`, quotes) | On a syntax error, retry once with the query quoted term by term, and say so. |

## 4. Phases

**Phase 1: search the sessions (smallest useful).** About 1 week of crew work.

- `src/daemon/history/`: plugin, `node:sqlite` DB, incremental indexer over all captains'
  session files (user, assistant, tool_call, tool_result, summary), redaction, ranking.
- `src/protocol/history.ts`: `history.search`, `history.read` (roles: captain, crew, dispatch,
  cli); `readTranscript` gets an "around" option.
- Tools `history_search` / `history_read` for captain and crew; one prompt paragraph each; one
  line in the post-compaction reminder.
- CLI `helm history search|read|stats|rebuild`.
- Tests with `FakePiWorld` session files: incremental append, rewrite, scoping (captain, crew,
  cross-captain), ranking order, redaction, rebuild.
- Usage telemetry for the tools.

**Phase 2: more sources, leaner memory.** Index tasks (brief + outcome), Drive reports,
markdown artifacts and the work log. Add the app search box. Slim the NOTES.md template and
prompt (§3.4). Compaction summaries with refs (§3.5). Decided with phase 1's numbers: are
captains searching, and do hits get read?

**Phase 3: if the data asks for it.** Scoped read-only SQL (`history_query`), thinking in the
index, a trigram table for code identifiers, hybrid embeddings, and per-task episode summaries as an explicit L1 (which RECENT.md mostly is already).

## 5. Decisions and open questions

Decided (user, on v1):

- **No unrelated histories.** The user's non-Helm Pi sessions (`~/.pi/agent/sessions`) are never
  indexed or searchable by Helm agents, in any phase. The index holds only Helm's own sessions
  and Drives.
- **NOTES.md slimming waits for phase 2**, after phase 1's usage data shows that captains search.

Open:

1. **Crew scope.** Should crew threads search their captain's whole history (including the
   captain's conversation with you), or only other crew threads, task briefs and reports?
   Recommended: the whole captain. Cross-captain search stays captain-only and read-only.
