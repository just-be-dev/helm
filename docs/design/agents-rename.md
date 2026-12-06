# Captains → agents rename plan

Status: in progress (stages 0–2 on branch `helm/helm/rename-captains-agents-implement-stages`). Both decisions are
settled: crew threads become **threads** (`crew_*` → `thread_*`), and the agent named `agent` keeps its id and name.

The user decided to rename "captain" to "agent" everywhere, internals included, and "crew thread" to "thread". This document is the inventory
(measured on `main`), the term mapping, the on-disk migration, the compatibility policy and a staged plan in which every
stage merges on its own and leaves `mise run check` and `mise run app:check` green.

## 1. Term mapping

| Today | After | Notes |
| --- | --- | --- |
| captain (the long-lived, user-facing thread owner) | **agent** | Prose, UI, CLI, docs. |
| `captain`, `captains`, `Captain`, `CAPTAIN`, `captain_id`, `captainId`, `CaptainInfo`… | `agent`, `agents`, `Agent`, `AGENT`, `agent_id`, `agentId`, `AgentInfo` | Mechanical, case-preserving. |
| `<id>-captain` (the agent's own thread id) | `<id>-agent` | Migrated on disk (section 4). |
| `HelmRole` `"captain"` | `"agent"` | |
| `HelmRole` `"crew"`, `Thread.role` `"crew"` | `"thread"` | `dispatch`, `cli` unchanged. |
| `HELM_CAPTAIN_ID` | `HELM_AGENT_ID` | Old name still read for one release. |
| `ask_captain` tool (crew to its agent) | `ask_agent` | |
| `captain_list`, `captain_digest` tools | `agent_list`, `agent_digest` | |
| `helm_captain_create/update/archive` (Dispatch tools) | `helm_agent_create/update/archive` | |
| `captain.*` methods/events (`captain.create`, `captain.changed`…) | `agent.*` | |
| `captains/<id>/captain.json` | `agents/<id>/agent.json` | |
| crew thread | **thread**; "work thread" where it sits next to an agent's own thread or the Dispatch thread | Decision 1. |
| `crew`, `Crew`, `CREW`, `crewModels`, `CrewModelPolicy`… | `thread`, `Thread`, `THREAD`, `threadModels`, `ThreadModelPolicy` | Codemod; `crewThread(s)` → `workThread(s)`; a **variable** `crew` → `workThread` (it sits next to `thread` variables in ~35 files), a **property** `crew` (role-keyed config such as `compaction.crew`) → `thread`. Counts read plural: `maxCrew` → `maxThreads`, `maxCrewPerCaptain` → `maxThreadsPerAgent`. |
| `crew.ask`, `crew.report` (methods) | `thread.ask`, `thread.report` | The method `thread.report` shares its name with the existing **event** `thread.report`, which that method publishes. Methods and events are separate namespaces on the wire (`method` vs `event.type`), so this is legal and reads as one thing; no other `crew.*` name meets an existing `thread.*` one. |
| `crew_start`, `crew_send`, `crew_read`, `crew_list`, `crew_stop`, `crew_archive` (tools) | `thread_start`, `thread_send`, `thread_read`, `thread_list`, `thread_stop`, `thread_archive` | Stage 3. |
| `/crew` | `/thread` | Stage 4, `/crew` as a hidden alias. |
| `CREW.md` (Drive) | `THREADS.md` | Renamed on disk by the stage 1 migration; helmd reads `CREW.md` when `THREADS.md` is missing, for one release. |
| `<helm_crew>`, `<crew_rules>`, `<crew_task>` prompt blocks | `<helm_thread>`, `<thread_rules>`, `<thread_task>` | Stage 3. |
| Work-log kinds `crew_start`, `crew_report`, `crew_end` | `thread_start`, `thread_report`, `thread_end` | Stage 3 (model-facing in summaries); `work/log.jsonl` is append-only, so its reader accepts both. |
| Pi's `agent` words (`~/.pi/agent`, `agent_end`, `before_agent_start`, `AgentMessage`, ACP `agent_message_chunk`) | unchanged | Not ours; see collisions. |
| `AGENTS.md` (the Drive file and repo convention) | unchanged | Same name as before; now reads as "the agent's instructions", which still works. |

### Decisions the user owns

::decision{#crew-term}
What do we call crew threads once captains are agents? "Agent" for both would make "agent" ambiguous in the UI, tools
and prompts (the crew's `ask_agent` would mean "ask my parent agent").

```yaml [props]
type: choose
settled: thread
options:
  - key: keep-crew
    label: Keep "crew thread" / "crew"
    why: Smallest change. crew_* tools, crew.* methods, CREW.md, role "crew" and `/crew` stay. Agent = long-lived owner, crew = its workers.
  - key: thread
    label: Rename to "thread" (crew_* becomes thread_*)
    why: Matches the data model (`Thread`) but "thread" already means any conversation, and it adds a second large rename (about +40% churn) plus a CREW.md rename.
  - key: worker
    label: Rename to "worker"
    why: Unambiguous next to "agent", but a new word everywhere and the same churn as "thread".
```
::

::decision{#existing-agent}
There is already a captain whose id and name are `agent` (`~/.helm/captains/agent`, threads `agent-1`…). After the rename
its own thread id becomes `agent-agent`, and `helm agent agent`, `@agent` and "the agent named agent" read oddly. Ids never
collide technically (the directory is `agents/agent/`, the thread is `agent-agent`), so this is about readability only.

```yaml [props]
type: choose
settled: keep
options:
  - key: keep
    label: Keep id and name `agent`
    why: No data churn for it (its id also keys worktrees and branches `helm/agent/<slug>`, which we do not want to move). Awkward phrasing only.
    recommended: true
  - key: rename-display
    label: Keep id `agent`, change only its display name (e.g. "agent-architectures")
    why: Fixes the prose; costs one `helm agent rename` after migration. Id, worktrees and branches stay.
  - key: rename-id
    label: Rename the id too
    why: Moves worktrees and git branches of live work (git worktree links hold absolute paths). Not recommended.
```
::

(Not a user decision, settled here: existing thread ids `<id>-captain` are migrated to `<id>-agent`; captain **ids**
(`helm`, `cantrip`…) never change, so worktrees `~/.helm/worktrees/<id>/` and branches `helm/<id>/<slug>` stay put.)

## 2. Inventory

Counts are case-insensitive matches of `captains?` (rg -o), `main` at the time of writing. Whole repo: **13 287**
(excluding `node_modules` and the lockfile).

| Area | Files | Hits | What is in it | Stage |
| --- | ---: | ---: | --- | --- |
| `src/protocol` | 23 | 778 | Schemas (`Captain*`, `captainId` on nearly every shape), 11 `captain.*` methods plus `captain.changed`-style events, `HelmRole`/`ExtensionRole`/`USAGE_ROLES`/`COMPACTION_ROLES` literals, `TaskCreatedBy` `"captain"`, config keys (`captain` compaction/cacheRetention role, `captainArgs`, `maxCrewPerCaptain`), `auto-captain.ts`, `captain-names.ts`, `captain-settings.ts`, `METHOD_ROLES` table. `PROTOCOL_VERSION = 1`, checked for strict equality in `server.ts:222`. | 2 |
| `src/store` | 9 | 361 | `captainPaths()` (`captains/<id>/`, `captain.json`, drive layout), `captainThreadId()` (`-captain` suffix), artifact URLs and comments keyed by captain id, digest, templates, `event-log.ts` (reads `captain.changed` events). | 1, 2 |
| `src/daemon` | 41 | 1 831 | Supervisor handlers (create/send/archive, worktrees `helm/<captain>/<slug>`), dispatch-host, routing, history (SQLite columns `captain` on `sources` and `entries`), usage ledger, work log, settings, live-reload, lifecycle. | 1, 2, 3 |
| `src/client`, `src/pi-child`, `bin` | 2 / 0 / 0 | 6 | `role === "captain"` check; fake Pi has none. | 2 |
| `src/extension/captain` | 12 | 256 | Agent-side tools (`captain_list`, `captain_digest`, `task_*`, `schedule`, `needs_you`, `report`, `digest_*`), state block, system prompt, `templates/*.md`. | 3 |
| `src/extension/crew` | 3 | 47 | `ask_captain`, CREW.md injection. | 3 |
| `src/extension/dispatch` | 15 | 1 187 | `@captain` mention routing (`MentionCaptain`, `RouteCaptain`, `matchCaptains`), `/captain` command, `helm_captain_*` tools, `helm_route`, router prompt, the `<helm_…>` blocks. | 3, 4 |
| `src/extension/ui`, `shared`, `compaction`, `tool-pairing` | 11 / 3 / 2 | 423 / 49 / 9 | Dashboard, `/needs`, `/digest`, `/helm`, thread view, message and command names shared with Dispatch. | 4 |
| `src/cli`, `bin/helm` | 8 | 335 | `helm captain …` and `helm captains` commands, `--captain` flags, help text, doctor. | 4 |
| `src/browser`, `browser/` | 7 + 7 | 160 + 43 | Native host files, composer ("send to captain"), message `role: "captain"`, side panel, manifest string. | 4 |
| `app/src` | 35 | 1 865 | `protocol.rs` mirror, `captain_settings.rs`, state/feed/view/command/artifacts/markup, `sample.rs` scenes (190), snapshots. | 5 |
| `docs/` | 11 | 1 908 | DESIGN, PLAN, guide, proposals, `protocol.schema.json` (305, generated). | 6 |
| `test/` | 112 | 3 933 | Unit tests, `test/captain/`, `test/fixtures/protocol/captain.jsonl` and 10 more fixtures with `captainId`. | with the stage that changes the code; fixtures in 2 |
| Root: `AGENTS.md` 9, `README.md` 11, `mise.toml` 3, `package.json` 2 | | 25 | Prose, task names/descriptions. | 6 |

Most frequent identifiers: `captain` 2 713, `captainId` 904, `captains` 572, `captain_id` 287 (snake case in model-facing JSON:
digest, tasks, `captain_settings`), `captainName` 73, `CaptainDigest` 69, `CaptainPaths` 42, `RouteCaptain` 39.

### 2.1 Persistent data (`~/.helm`)

| Item | Today | Handling |
| --- | --- | --- |
| Agent state dir | `captains/<id>/` (drive, sessions, tasks, threads, work, `captain.json`, schedules, outputs, needs-you-history, `pending/`) | Renamed to `agents/<id>/`; `captain.json` to `agent.json`. |
| Own thread id | `<id>-captain` (`captainThreadId()`): thread JSON `threads/<id>-captain.json`, `sessions/<id>-captain.jsonl`, `thread.sessionFile` (absolute path), thread id fields in tasks/events/work log | Renamed, with path rewrite in thread JSON. |
| Thread/task/digest JSON fields | `captainId`, `captain_id`, `createdBy: "captain"`, `role: "captain"`, digest `captain_id`/`captain_name` | Rewritten by key map during migration for mutable state files (thread, task, digest, outputs, schedules, needs-you history, config). |
| Append-only logs | `events.jsonl`, `routing.jsonl`, `usage.jsonl`, `work/log.jsonl`, `history-calls.jsonl` | **Never rewritten.** Readers accept both spellings (precedent: `src/store/event-log.ts:112`, `renameLegacyProfileFields`); new lines use the new keys. |
| History DB | `history.db`: `sources.captain`, `entries.captain`, index `entries_scope` | Derived cache (97 MB). Do not migrate columns; bump its schema version so helmd drops and rebuilds it (it already rebuilds from session files). Fresh DB uses `agent`. |
| Artifact URLs | `helm://artifact/<captainId>/<slug>` | Contain the **id**, not the word captain, so existing links stay valid. Stored artifact files live under the drive and move with the directory. |
| Worktrees and branches | `~/.helm/worktrees/<id>/…`, `helm/<id>/<slug>` | Unchanged: keyed by id. Moving them would break git worktree links (absolute paths). 139 GB live here, so never copy it. |
| `config.json` | `captain` keys (`compaction.captain`, `pi.cacheRetention.captain`, `pi.captainArgs`, `limits.maxCrewPerCaptain`, per-agent limits) | Read both, write new; rewritten once at migration (backup `config.json.bak-agents-rename`). Unknown-key validation in `config.ts` must list both during the compatibility window. |
| Dispatch dir/sessions | routing logs carry `captainId` | Append-only rule above. |
| Running agents' `drive/NOTES.md`, `AGENTS.md`, `CREW.md`, `skills/`, `reports/` | User/agent-authored prose that says "captain" and names old tools | **Not touched.** Rewriting an agent's own memory is invasive and not reversible. Instead the injected system prompt (stage 3) carries a short rename note ("what older notes call a captain is you, an agent; tools `captain_*` are now `agent_*`") for one release. Only templates for **new** agents change. |
| Pi session history (`sessions/*.jsonl`) | Past tool calls named `captain_list` etc. | Never rewritten (they are Pi's files). See compatibility. |

Precedent to reuse: **charters → profiles** (`migrateLegacyProfiles()` in `src/store/profiles.ts:68`, called from
`src/daemon/daemon.ts:~136`, plus `renameLegacyProfileFields()` at `profiles.ts:~217`, CLI alias `charter: "profile"` in
`src/cli/main.ts:245`, and the `--charter` flag in `src/extension/dispatch/commands.ts:70,116`). Shape: idempotent, runs on
helmd start before plugins, `renameSync` of the directory, readers tolerate the old spelling, deprecated flag accepted but not
documented. This plan keeps that shape and adds a backup, a marker and a field-level rewrite, which the charter rename did not
need to the same extent.

### 2.2 Model-facing surface

| Surface | Today | After |
| --- | --- | --- |
| Agent tools | `captain_list`, `captain_digest` (in `src/extension/captain/tools.ts`) | `agent_list`, `agent_digest` |
| Crew tool | `ask_captain` | `ask_agent` |
| Dispatch tools | `helm_captain_create`, `helm_captain_update`, `helm_captain_archive`, `helm_route`, `helm_route_split`, `helm_status` | `helm_agent_*`; the others only change descriptions |
| Unchanged tools | `crew_*` (6), `task_*`, `schedule`, `needs_you`, `report`, `digest_*`, `helm_digest`, `helm_thread_read` | descriptions and parameter names (`captainId`→`agentId`, `captain_id`→`agent_id`) change |
| Prompt blocks | `<helm_*>` blocks (state block, router context) | same tags, wording and field names change |
| System prompts, templates | `src/extension/captain/…`, `templates/AGENTS.md`, `CREW.md`, router prompt | rewritten for new agents only |
| Routing | `@captain` mentions, `captain=Name`, `/to name`, `/captain` | `@agent`, `agent=Name`, `/agent`. Old `captain=` and `/captain` stay as hidden aliases. A user message "@captain" must not become ambiguous with an agent literally named `captain`: mention parsing matches registered ids first, so the alias only applies when no agent has that id. |
| Env vars | `HELM_CAPTAIN_ID` (16 uses) | `HELM_AGENT_ID`; helmd sets both for one release, children read new then old |
| Roles | `HELM_ROLE=captain` | `HELM_ROLE=agent`; extension entry accepts `captain` too |

### 2.3 Collisions to resolve

* **Existing identifiers named `agent`** (188 `agent`, 83 `agents` in `src`/`app`/`docs`): almost all are Pi's or ACP's
  (`PI_CODING_AGENT_DIR`, `agent_end`, `before_agent_start`, `AgentMessage`, `prepareProfileAgentDir`, `agentsMd`
  in `CaptainPaths`, `agent_message_chunk`). A blind `sed` over `captain`→`agent` would create clashes such as
  `CaptainMessage`→`AgentMessage` (Pi type) or `captainDir` vs `agentDir`. Stage 0 greps every `Captain*` symbol for an existing
  `Agent*` twin and picks a non-clashing name (e.g. `HelmAgentMessage`) before the codemod. `agentsMd` in the paths object
  (the Drive's `AGENTS.md`) is already an "agents" name; keep it; the directory member stays `dir`, so no `agentDir` is introduced.
* **`helm agent …` CLI**: no `agent` command exists today (`src/cli/main.ts` switch has `captain`, `captains`, `profile`, …).
  No clash. The `helm app` command and `~/.pi/agent` are unrelated.
* **`~/.helm/agents/` vs Pi's `~/.pi/agent`**: different roots; docs must not mix them. Profiles already hold per-profile "agent
  directories" (Pi's term, `profiles/<id>/agent`), so `~/.helm/profiles/<p>/agent` and `~/.helm/agents/<id>` both exist. Call
  the former "the profile's Pi directory" in docs.
* **Existing agent called `agent`**: decision 2.
* **`<id>-agent` ids**: a crew thread id is `<id>-<n>`, so `<id>-agent` can never equal one. An agent id that ends in `-agent`
  (`foo-agent`) gives thread `foo-agent-agent`; legal. Migration refuses to run only if a target path already exists with
  different content.

### 2.4 Stage 0: the codemod and the clash check

`scripts/rename-agents.ts` does the mechanical part of stage 2 (and is reused by stages 3–6 with other paths):

```
node scripts/rename-agents.ts check [paths…]    # clash report; exit 1 on a same-file clash or a path that exists
node scripts/rename-agents.ts strings [paths…]  # every string literal / regex it changes or keeps, for review
node scripts/rename-agents.ts apply [paths…]    # rewrite and git mv
```

Default paths: `src test scripts app/src browser/src bin mise.toml`. It lexes TS, Rust, JSON(L), TOML and shell, so it
knows code from strings, comments and regex literals: identifiers are renamed everywhere; space-free strings (wire names,
keys, ids, paths) too; prose strings only for compound identifiers (`captainId`) and method names (`captain.list`);
comments also get the bare word captain → agent with "a" → "an"; regex literals and bare "crew" in prose are never
touched (a human picks "thread" or "work thread"). Model-facing names stay for stage 3: the tool names, the
`<helm_captain>`/`<captain_rules>`/`<helm_crew>`/`<crew_rules>`/`<crew_task>` prompt blocks and the work-log kinds
(`DENY`). `docs/`, Markdown, `protocol_gen.rs` (regenerated) and the rename's own compatibility files are skipped.
`test/rename/codemod.test.ts` covers it and holds the grep guard (skipped until stage 6).

Clash check on `main` (349 identifiers in 413 files): every `Captain*` name is free as `Agent*`, except a local
`agent` boolean in `artifact-handlers.ts` (renamed `fromChild` by hand). The `crew` → `thread` side is where the
clashes are: a `crew` variable next to `thread` in 35 files, `crewId` next to `threadId` in 4, `crewThread(s)` and
`crew_threads` next to `thread(s)`, and `crewText` next to `threadText`. Resolved with `IDENT_OVERRIDES` (variables
become `workThread`, `workThreadId`…) and `OVERRIDES` (`crewThread(s)` → `workThread(s)`, counts plural). Two
property clashes the codemod cannot see by name are pre-renamed by hand in stage 2: `CaptainInfo.crew` (the counts,
next to `CaptainInfo.thread`, the agent's own thread) → `threadCounts`, and `DispatchState.crew` → `workThreads`.
26 files move (`src/extension/captain/` → `agent/`, `src/extension/crew/` → `thread/`, `test/crew/` → `test/thread/`,
`captain_settings.rs` → `agent_settings.rs`, …); no target exists.

## 3. Compatibility and alias policy

Policy: **one release of overlap, then remove** (stage 7). Everything old is accepted, nothing old is documented.

| What | Policy |
| --- | --- |
| **Wire protocol** | `PROTOCOL_VERSION` 1 → 2. Today `hello` requires equality, so a skewed app, CLI or browser host would be rejected outright. helmd instead accepts **1 and 2**: a v1 connection goes through a small adapter at the socket boundary (`src/daemon/server.ts`) that maps method names (`captain.*`→`agent.*`) inbound and recursively renames keys (`captainId`→`agentId`, `captain_id`→`agent_id`, `captain`→`agent` in known role/field positions) in results and events outbound. The renames are systematic, so one table drives both directions. Role literals (`"captain"`) are mapped by value on the v1 side. v2 clients talking to a v1 helmd get the existing "not supported" error and `helm doctor` says to restart helmd. |
| **App and helmd skew on upgrade** | The app is installed separately (`mise run app:install`). Order: helmd (live reload) first, with the v1 adapter, so an old app keeps working until reinstalled. The reverse (new app, old helmd) cannot happen while helmd follows its own checkout; if it does, the app shows the version error in its status bar. |
| **Browser extension** | It loads from `browser/dist` (unpacked) and talks through the native host, which is part of this repo and speaks the helm protocol as a `cli` client. Extension auto-update is not in play (unpacked); the native host and extension must both be rebuilt (`mise run browser:build`). The adapter keeps an old build working; the message `role: "captain"` is accepted on read. |
| **Methods/events** | Old `captain.*` names accepted through the v1 adapter only (not registered twice), so there is a single implementation. |
| **CLI** | `helm captain`/`helm captains` stay as hidden aliases to `helm agent`/`helm agents` (as `COMMAND_ALIASES` does for `charter`); flag `--captain` accepted as `--agent`. Help shows only the new names. Aliases print a one-line deprecation note on stderr. |
| **Slash commands and routing** | `/captain` registered as an alias command; `captain=Name` and `@captain` parsed. |
| **Tool names in resumed sessions** | Resumed Pi sessions contain old tool calls in history. Pi tool names are only registered ones; history entries that name an unknown tool just render as past calls. The model may still try `captain_list`. Mitigation: the one-release prompt note (section 2.1), and register `captain_list`/`captain_digest`/`ask_captain` as **thin hidden aliases** only if live testing shows models retry them (decide in stage 3; default no, to keep the tool list clean). |
| **Env vars** | helmd exports both `HELM_AGENT_ID` and `HELM_CAPTAIN_ID`; readers prefer new. |
| **Disk** | Migration is one-way. `agents/` is not readable by an older helmd, so downgrade means restoring the backup (section 4). Readers of mutable state and append-only logs accept both key spellings for the whole window. |
| **JSON Schema/Rust mirror** | `mise run protocol:json-schema` regenerates `docs/protocol.schema.json`; `app/src/protocol.rs` fields use `#[serde(alias = "captainId")]` for the window so an app reading old on-disk files or v1 payloads still parses. |
| **Docs** | Old spelling appears only in one "Renamed from captain" note in `docs/guide.md` and in the alias code. |

## 4. On-disk migration (helmd, on start)

New module `src/store/migrate-agents.ts`, called from `daemon.ts` next to `migrateLegacyProfiles()`, before plugins and
before interrupted-thread recovery. Only helmd runs it (single-writer rule), under the existing daemon lock.

Guards: skip when `agents/` exists and `captains/` does not (done); skip when neither exists (fresh home); refuse (log, start
anyway in read-only-legacy mode is **not** offered; helmd fails to start with a clear message) when both exist, since that is
a half-done or hand-edited state. Marker file `~/.helm/migrations/agents-rename.json` holds `{ step, startedAt, backup }`
and is rewritten after each step, so a crash resumes at the next step. Every step is idempotent (checks its own result first).

1. **Preflight.** Verify no running children from an earlier helmd (a start is a fresh process; any survivors are killed by
   the existing recovery path) and no `agents/` content. Compute needed space; abort with a message when short.
2. **Backup**, to `~/.helm/backups/agents-rename-<UTC timestamp>/`: copy `config.json`, `DIGEST.md`, and for each agent
   `captain.json`, `threads/`, `tasks/`, `schedules.json`, `outputs.json`, `needs-you-history.json`, `drive/digest.json`,
   `drive/NOTES.md`, `drive/AGENTS.md`, `drive/CREW.md` (small files). Session JSONL (352 MB under `captains/`, the bulk) is
   covered by the rename being reversible: step 3 is a directory rename, and the thread-id file renames in step 5 are recorded
   in the marker as `from → to` pairs so they can be undone. Use APFS clone copies (`cp -c`) where available; never touch
   `worktrees/` (139 GB). `history.db` is not backed up (derived).
3. **Directory.** `renameSync(captains → agents)`, then for each agent dir `captain.json → agent.json`. If an `agent.json` already
   exists, keep it and delete nothing.
4. **Mutable JSON rewrite** via a `renameLegacyCaptainFields()` key map (like `renameLegacyProfileFields`), written with
   `writeJsonAtomic`: `agent.json` (`captainId`…), `threads/*.json` (`captainId`, `role`, `id`, `sessionFile`), `tasks/*.json`
   (`captainId`, `createdBy`), `drive/digest.json` (`captain_id`, `captain_name`), `outputs.json`, `schedules.json`,
   `needs-you-history.json`, `config.json`, `profiles` registry if it carries any. `sessionFile` and other absolute paths:
   replace the `/captains/` segment under `~/.helm` only.
5. **Own thread id.** For each agent: rename `threads/<id>-captain.json`→`<id>-agent.json`, `sessions/<id>-captain.jsonl`→
   `<id>-agent.jsonl`, rewrite the thread's `id`/`sessionFile`, and the references to the thread id in `tasks/`, `outputs.json`,
   `work/summary.json`. Append-only logs keep the old id; readers normalise `*-captain` to `*-agent` through one helper
   (`normalizeThreadId`) used by the history, routing and work readers.
6. **Derived state.** Delete `history.db` (+ `-wal`, `-shm`) or bump its schema version so it rebuilds from `agents/*/sessions`.
   `work/summary.json` and `RECENT.md` are regenerated on the next summary.
7. **Link.** Leave `captains` as a symlink to `agents`: replies, reports and notes hold absolute `~/.helm/captains/...`
   paths in prose (39 thread records on the real home), and those keep resolving until stage 7 removes the link.
8. **Mark done.** Write the marker `{ step: "done" }`, log one line per step plus counts, emit a `daemon.started` field
   `migrated: ["agents-rename"]` for `helm doctor`.

Rollback: stop helmd, move `agents/` back to `captains/`, restore the backed-up JSON, undo the `from → to` renames from the
marker, delete the marker, check out the previous helmd. `helm doctor` prints the backup path while the marker exists. The
backup is kept until stage 7 (manual `helm doctor --prune-backups` is out of scope; document `rm -r`).

Tests (stage 1): `tempHome()` fixtures with a legacy layout (several agents, an archived one, a half-migrated state, an
agent whose id ends in `-agent`, a `captain.json` with `charter`-era fields), run the migration twice, assert identical
trees; kill-and-resume test by injecting a throw after each step.

## 5. Staging

Each stage is one branch/PR, green on `mise run check` (plus `app:check` where `app/` or the protocol changes), and can ship
alone. The order matters: disk first (code still says captain), then the code-level rename, then the surfaces. Sizes are
rough (mechanical diff lines / human review effort).

| # | Stage | Content | Needs | Size |
| --- | --- | --- | --- | --- |
| 0 | **Prep** | Resolve the two decisions. Add `scripts/rename-captain.ts`: a codemod with an explicit allow/deny list (case-preserving `captain→agent`, skips Pi/ACP `agent*` symbols and the migration/alias files, reports every clash). Resolve symbol clashes by hand first (`Captain*` vs existing `Agent*`). Add a `test/` guard that fails on new `captain` occurrences outside an allow-list (turned on in stage 6). | | ~0.5 day, small diff |
| 1 | **Disk migration, code unchanged** | `src/store/migrate-agents.ts`, `captainPaths()` now points at `agents/` and `agent.json` (function and identifier names stay), `captainThreadId()` returns `-agent`, readers accept both field spellings and legacy `*-captain` ids, history DB rebuild, doctor output, migration tests. Protocol/wire still says `captain`. | 0 | ~1–1.5 days, ~1 200 lines (mostly tests) |
| 2 | **Protocol and `src` identifiers (codemod)** | Run the codemod over `src/protocol`, `src/store`, `src/daemon`, `src/client`, `src/extension`, `src/cli`, `src/browser` and `test/` identifiers and wire names: types, `captainId`→`agentId`, `captain.*`→`agent.*` methods and events, role literals, config keys, fixtures (`test/fixtures/protocol/captain.jsonl`→`agent.jsonl`), regenerate `docs/protocol.schema.json`, `PROTOCOL_VERSION = 2`, v1 adapter, `app/src/protocol.rs` serde aliases so the app (still on old names in `app/src`) keeps compiling and parsing. User-visible strings, tool names and prompts **keep** old wording in this stage. | 1 | ~2–3 days; ~8–9k changed lines, nearly all mechanical; review focuses on the codemod rules, the adapter and `config.ts` |
| 3 | **Model-facing surface** | Tools (`agent_list`, `agent_digest`, `ask_agent`, `helm_agent_*`), parameter names, prompts, state block, router prompt, `templates/*.md` for new agents, one-release rename note in the injected prompt, `HELM_AGENT_ID` (dual export), `HELM_ROLE=agent`, `@agent`/`agent=` routing with old aliases. Live check with a real Pi (`mise run test:live`) that a resumed old session still works and the model uses the new tools. | 2 | ~1 day, ~1.5k lines |
| 4 | **CLI, slash commands, TUI, browser extension** | `helm agent(s)`, `--agent`, help text, `/agent`, dashboard/`/needs`/`/digest`/thread view wording, doctor, browser composer/side panel/native host strings; rebuild the extension; old CLI names as hidden aliases with the stderr note. | 2 | ~1 day, ~1.5k lines |
| 5 | **App** | `app/src/protocol.rs` field renames (keep `serde(alias)`), `captain_settings.rs`→`agent_settings.rs`, UI text, `sample.rs` scenes, command bar, regenerate snaps (`mise run app:snap`), reinstall note. Can ship after 2 since the adapter and serde aliases keep the old app compatible, so 3–5 may run in parallel. | 2 | ~1–1.5 days, ~1.9k lines; visual review of snaps |
| 6 | **Docs and cleanup** | `docs/DESIGN.md`, `PLAN.md`, `guide.md`, proposals, README, `AGENTS.md`, `mise.toml` descriptions, remaining test names; "renamed from captain" note; enable the grep guard with its allow-list (migration, adapters, aliases, a "renamed" note). | 2–5 | ~1 day, ~2k lines of prose |
| 7 | **Remove aliases** (one release later) | v1 protocol adapter, old CLI/slash/flag aliases, `HELM_CAPTAIN_ID`, legacy key readers (keep the append-only log readers for good), serde aliases, config legacy keys, `PROTOCOL_VERSION` stays 2. Delete backups note. | 6 + a release | ~0.5 day, small |

Recommended execution: **two threads**. Thread A: stages 0, 1, 2 in sequence (the risky core; they touch the same files).
Thread B starts after stage 2 merges and does 3, 4, 5, 6 as separate PRs in that order (3 first, since it changes behaviour;
4 and 5 are independent and can overlap; 6 last). Total about 7–9 working days, dominated by stage 2 review and stage 1 tests.
A single thread can do everything serially in about 8–10 days; do not parallelise 1 and 2 (same files, conflicting
semantics around `captainPaths`).

## 6. Risks

1. **Data loss or stuck start in stage 1.** Mitigations: marker with resumable steps, backup, refuse on ambiguous state,
   idempotence tests, run first against a copy of the real `~/.helm` (`HELM_HOME=/tmp/helm-copy`, never the real one).
   Session files are moved, not copied (352 MB), so the rollback list in the marker is what protects them.
2. **A running helmd with live reload** follows its own checkout: merging stage 1 restarts the user's helmd, which then migrates
   while agents run. Recovery marks threads interrupted anyway; still, schedule the merge when `lifecycle` reports idle, or
   migrate on the next manual restart (the migration is safe at any start).
3. **Wire skew** (strict version check today): handled by the adapter; the weak spot is key renaming in free-form payloads
   (artifact bodies, user text, `config.json` raw). The adapter renames only keys in schema-known positions, driven by the
   generated schema, never string values except role literals.
4. **Codemod collisions** with Pi/ACP `agent*` names (section 2.3) and with the word in user data (prompts, past reports,
   `purpose` strings). The codemod operates on identifiers and a reviewed list of string literals, not blind replacement of
   all text; user data is never rewritten.
5. **Models retry old tool names** from resumed sessions; mitigated by the prompt note, with hidden aliases as the fallback.
6. **Ambiguity of "agent"** in the UI next to Pi's agent words and Claude Agent SDK language: keep "crew" (decision 1) and
   make docs say "Helm agent" on first use.
7. **Search and scripts** by the user: `rg captain`, shell aliases, external notes. Out of scope; hidden CLI aliases cover
   the commands.
8. **Charter-style regression**: tests that read legacy-shaped fixtures must stay after stage 7 for the append-only logs.
9. **`scripts/`** has 34 hits (`browser-e2e.ts` 23, `protocol-scan.ts`, `protocol-fixtures.ts`) outside the table above; `infra/` has none. Include `scripts/` in the stage 2 codemod.

## 7. Verification checklist

Per stage: `mise run check`; add `mise run app:check` for stages 2, 5 and any that touch `app/` or the protocol.

* Stage 1: migration test matrix (fresh, legacy, half-done, crash at each step, second run is a no-op); dry run on a copy of the
  real `~/.helm`: helmd starts, every agent lists, `helm threads` shows the same threads, `helm history` finds old text,
  artifact links open, tasks and digests intact, `git worktree list` unchanged.
* Stage 2: `test/protocol/` JSON Schema and Rust mirror tests pass; a v1 client fixture (recorded `hello` + `captain.list`) is
  served correctly by the adapter; `rg -i captain src test` lists only allow-listed files (migration, adapter, aliases).
* Stage 3: `mise run test:live` (haiku) with a new agent and a resumed pre-rename session; `agent_list`, `agent_digest`,
  `ask_agent`, `helm_agent_create` each called once; routing `@agent` and `captain=` both work.
* Stage 4: `helm agent list`, `helm captains` (alias note on stderr), `/agent`, TUI dashboard strings; `mise run browser:e2e`.
* Stage 5: `mise run app:snap` diff reviewed; the installed old app connects to the new helmd (adapter) and the new app to the
  same helmd.
* Stage 6: docs grep guard on; protocol schema regenerated and committed; README/AGENTS.md command tables correct.
* Stage 7: the same checks with aliases removed; no `captain` outside the append-only readers and the "renamed" note.

End-to-end acceptance after stage 3 on the user's machine: restart helmd, open the app, send to an existing agent, start a
crew thread, run `/needs` and `helm costs`, confirm no `captain` in the visible UI.
