# Helm: conventions for working in this repo (full reference)

The repo's `AGENTS.md` holds the short version that every agent session loads; this file has the
detail it points to. Read the section you need when you touch that area. `docs/DESIGN.md` has the
architecture and contracts, `docs/PLAN.md` the work packages and the paths each owns.

## Commands

All tasks run through mise (`mise install` once; it runs `npm install`).

| Command | Does |
| --- | --- |
| `mise run check` | typecheck, lint, unit tests, format check, `browser:check`. Must pass before every commit. |
| `mise run check:all` | `check` and `app:check` in parallel; `app:check` is skipped when nothing under `app/`, `src/protocol`, the generated schema or `mise.toml` changed against main (`--app` forces it, `--no-app` skips it). The one command to run before committing. |
| `mise run test` | unit tests only (`node --test`, no paid model calls) |
| `mise run test:live` | live end-to-end tests against the real `pi` (cheap Anthropic calls); not part of `check` |
| `mise run format` | apply Biome formatting |
| `mise run build` | emit `dist/` (JS + `.d.ts`) for npm distribution |
| `mise run app:check` | the Helm app (`app/`, Rust + Rune): `cargo fmt --check`, clippy with `-D warnings`, unit tests (clippy and tests in parallel; clippy builds in `$CARGO_TARGET_DIR/clippy`). Run it for changes under `app/` or to the protocol it reads, or let `check:all` decide. |
| `mise run app:run` | open the Rust app |
| `mise run app:snap` / `app:overflow` / `review:capture` | pictures of the Blood app's sample scenes, without a window (Mac only): all or named ones into `blood/out/snaps` / fail when something new ends right of what holds it at 520x800 or 1400x900 (`blood/overflow.known` has the known places) / before and after for a review guide. All three build `blood/out/release/helm-blood` first (`blood:release`) |
| `mise run app:install` / `app:icon` | macOS: build the Blood app (`blood/`) and install it as `~/Applications/Helm.app` (`scripts/blood-install.sh`: Rune's installer, copied to `scripts/mac-app/`, through `scripts/app-install.sh`, which clears a launch macOS left stopped and retries once). `app:install-rust` puts the Rust app back and live reload then leaves it alone / re-render `app/assets/Helm.icns` from the app's `icon` scene |
| `mise run browser:build` / `browser:check` / `browser:e2e` | the browser extension (`browser/`, DESIGN.md "Browser extension"): build into `browser/dist` / typecheck with DOM + chrome types and build / end-to-end smoke in Chrome for Testing with a test helmd (no model calls; not part of `check`) |

## Runtime: Node 24+, TypeScript run directly

- Runtime code runs on plain **Node 24 or later** using Node's built-in **type stripping**: `node
  src/daemon/main.ts` works with no build step and no flags. mise pins Node 24 so the minimum is
  what we test.
- So all TypeScript must be **erasable**: no `enum`, no `namespace`, no constructor parameter
  properties, no `import x = require()`. Use `as const` objects instead of enums.
  `erasableSyntaxOnly` in `tsconfig.json` enforces this.
- **Relative imports carry the `.ts` extension** (`import { x } from "./store.ts"`).
  Type-only imports use `import type` (`verbatimModuleSyntax`).
- Node refuses to strip types under `node_modules/`, so an npm-installed copy needs `dist/`
  (`mise run build`, `tsc` with `rewriteRelativeImportExtensions`). Code that locates sibling
  files must work from both `src/*.ts` and `dist/*.js`: resolve with `import.meta.url` and the
  current file's extension (see `daemonEntryPath()` in `src/client/ensure-daemon.ts`). Non-TS
  assets (the Drive templates) are copied by the build task; add any new ones there.
- No Bun-only APIs anywhere. Note that **inside Pi, `process.execPath` is the `pi` binary**
  (Pi is a compiled Bun program, `process.versions.bun` is set); to start Node from extension
  code use `resolveNodeBinary()` (`HELM_NODE`, else `node` on PATH).

## Dependencies

- `src/protocol`, `src/store`, `src/pi-child`, `src/daemon`, `src/client`: **Node built-ins
  and `effect` only at runtime.** helmd and the CLI start outside Pi, where Pi's packages are
  not guaranteed to resolve; `effect` is a regular `dependency`. Import it by module
  (`import * as Schema from "effect/Schema"`), not from the `effect` barrel. `import type` from `@earendil-works/pi-coding-agent` is fine (erased).
- `src/extension/**` runs inside Pi and may import `@earendil-works/pi-coding-agent`,
  `@earendil-works/pi-ai`, `@earendil-works/pi-tui`, and `typebox` at runtime. These are
  `peerDependencies` (Pi provides them; never add them to `dependencies`) and devDependencies
  pinned to Pi 1.8.0 for types.
- Adding any other dependency needs a reason in the commit message. Keep them few.

## Protocol schemas

- Every shape in `src/protocol/` that crosses a process boundary is an Effect Schema with its
  type derived from it: `export const Thread = MutableStruct({...})` plus
  `export interface Thread extends Schema.Schema.Type<typeof Thread> {}`. Schemas describe the
  JSON as it is (no transformations), so `JSON.stringify` stays the encoder.
- Decode at the boundary only (socket lines, files read from `~/.helm`) with `decodeJson` /
  `decodeJsonOrThrow` from `src/protocol/schema.ts`; the rest of the code is plain TS.
- Add a field: add it to the schema (`Schema.optionalKey(...)` for new optional fields) and run
  `mise run protocol:gen`, which writes `docs/protocol.schema.json` and the app's Rust types
  (`app/src/protocol_gen.rs`, never edit it by hand). `test/protocol/` fails when either is out
  of date. A new type the app reads goes in `scripts/protocol-rust/types.ts` (DESIGN.md "The Helm
  app": the generation rules).
- Protocol modules import each other's schemas at runtime, so keep the import graph acyclic
  (shared building blocks live in `model.ts`).

## Module boundaries (do not cross without saying so in your report)

| Path | Owner | Notes |
| --- | --- | --- |
| `src/protocol/` | WP1 | The contract. Add optional fields only. A breaking change bumps `PROTOCOL_VERSION`. |
| `src/store/` | WP1 | Only helmd writes Helm state. Other processes read files or use the API. |
| `src/pi-child/` | WP1 | `PiChild` interface, `RpcPiChild`, `FakePiChild` (`src/pi-child/fake.ts`). |
| `src/daemon/` | WP1 skeleton, WP2 | WP2 adds `src/daemon/supervisor/…` and lists its plugin in `src/daemon/plugins.ts`. |
| `src/client/` | WP1 | `HelmClient`, `connectHelm`, `ensureDaemon`. |
| `src/extension/index.ts`, `context.ts` | WP1 | Picks the role from `HELM_ROLE`; should not need edits. |
| `src/extension/shared/` | orchestrator | Message types, command names and UI keys shared by the Orchestrator and UI modules. WP3 emits, WP4 renders. |
| `src/extension/dispatch/` | WP3 | entry: `register(pi, helm)` in `index.ts` |
| `src/extension/ui/` | WP4 | entry: `register(pi, helm)` in `index.ts` |
| `src/extension/agent/` | WP5 | entry: `register(pi, helm)`; also owns `templates/*.md` (Drive templates the store fills in) |
| `src/extension/thread/` | WP5 | entry: `register(pi, helm)` |
| `src/cli/`, `bin/helm` | WP5 | |
| `src/daemon/dispatch-host/`, `src/protocol/dispatch.ts` | WP10 | helmd runs Orchestrator for the app; `dispatch.*` methods and `dispatch.event` notifications. |
| `src/daemon/settings/`, `src/protocol/settings.ts` | Settings | `settings.*`: the classifier credentials in Pi's auth.json, for the app's Settings view (`app/src/settings.rs`). |
| `src/daemon/usage/`, `src/protocol/usage.ts` | Usage | The usage ledger (`usage.jsonl`) and `usage.summary`, for `helm costs`, `/costs` and the app's Costs view (`app/src/costs.rs`). |
| `src/daemon/live-reload/`, `src/daemon/lifecycle.ts` | Live reload | helmd follows its own checkout (docs/guide.md "Live reload"); `ctx.lifecycle` (busy checks, recycling, `daemon.restart`). |
| `src/daemon/auto-update/` | Auto-update | helmd fetches origin and fast-forwards its checkout (DESIGN.md "Auto-update"); live reload applies the pull. |
| `src/daemon/git-maintenance/` | Git maintenance | Daily `git maintenance run --task=gc` per thread repository and the state repo, idle-only, one at a time; helmd's git runs with auto-gc off (`helmGitEnv`, docs/guide.md "Git maintenance in a repository with many worktrees"). |
| `app/` | WP10 | The Rust app (Linux, and the way back on macOS): Rust + Rune. Its protocol types are generated (`app/src/protocol_gen.rs`, `mise run protocol:gen`); `app/src/protocol.rs` holds their helpers and the hand-written event unions. |
| `test/<area>/` | the area's owner | |

If you genuinely need a protocol change in WP2–WP5, prefer adding an optional field or a new
method/event over changing an existing one, and call it out in your final report so the
integration session can reconcile parallel branches.

## How the pieces plug together

- **helmd handlers.** `startDaemon({ plugins })` calls each `DaemonPlugin(ctx)`, then stubs
  every protocol method that has no handler with a `NotImplemented` error. A plugin registers
  handlers with `ctx.handlers.register("agent.create", handler)` (typed by the method table),
  publishes events with `ctx.publish({...})`, reads state through `ctx.store`, creates Pi
  children with `ctx.piChildFactory` (the fake in tests), issues child tokens with
  `ctx.tokens.issue(threadId)`, reports live counters with `ctx.setRuntimeStats()`, and returns
  a disposer that stops its children on shutdown. Plugins run **before** interrupted-thread
  recovery, so a plugin that listens with `ctx.onEvent` sees the `thread.state` and
  `daemon.started { interrupted }` events of the current start.
- **Scoping.** The server enforces the role table `METHOD_ROLES`. Handlers enforce ownership:
  an agent connection (`ctx.conn.role === "agent"`, `ctx.conn.agentId`) may only touch its
  own agent and threads; a thread connection only its own thread. For agent/thread connections an
  omitted `agentId`/`threadId` means "mine".
- **Children's environment.** helmd starts each child with `HELM_ROLE`, `HELM_HOME`,
  `HELM_THREAD_ID`, `HELM_AGENT_ID`, `HELM_TOKEN` (see `src/protocol/env.ts`) and loads the
  extension with `-e extensionEntryPath()` (from `src/client`). The entry ignores a second copy
  in the same process, so a global Helm install does not register twice. The extension
  connects with `connectHelm({ role })`, which reads the variables.
- **Who writes the agent and thread prompts.** helmd (WP2) passes no `--append-system-prompt`
  and no prompt text. The agent module (WP5) adds the agent's system prompt (what an agent
  is, purpose, Drive path, model policy, its Drive's `AGENTS.md`) in `before_agent_start`,
  using `hello`'s `self`; the thread module (WP5) injects `THREADS.md` the same way on every turn.
  WP2 only sends the first message: a `[helm]` setup note built from `purpose`, followed by
  the user's `firstMessage` when there is one (then delivered as the user's message).
- **Routing log.** Orchestrator (WP3) writes every decision with `routing.log` (implemented in
  the skeleton, like `routing.recent`). `agent.send` never writes `routing.jsonl`. WP2 owns
  `routing.correct`.
- **States.** The meaning of each `ThreadState`, `Thread.queuedSince` (waiting for a slot), and
  `Thread.heldBy` (released to `helm open`, see `thread.release`/`thread.reclaim`) is written
  down in `src/protocol/model.ts`. WP2 sets them; everyone else reads them.
- **Extension modules.** `register(pi, helm)` runs inside Pi's extension factory. Do not open
  sockets, start timers, or spawn processes there (Pi may load extensions without starting a
  session); do it in `session_start` or on first use. `helm.client()` connects lazily and is
  shared by the Orchestrator and UI modules (one connection per Pi process); the entry closes it on
  `session_shutdown`. Register your own cleanup with `helm.onShutdown()`.
- **Events.** `client.subscribe({ sinceSeq }, onEvent)` replays then streams; it survives
  reconnects and never delivers a seq twice. Orchestrator persists the last shown seq itself.

## The Rust app (`app/`)

On macOS the installed app is the Blood one (`blood/AGENTS.md` has its rules); this one is Linux's app
and the way back. Both read and write the same draft files (`test/fixtures/app-state`), so a change to
those formats is made in both.

- Rust, edition 2024, the toolchain Rune pins (`rust` in `mise.toml`, `app/rust-toolchain.toml`).
  Rune is a git dependency pinned to one rev of its `dev` branch; its `[patch.crates-io]` list in
  `app/Cargo.toml` must stay at the same rev (copy Rune's list when bumping).
- The app holds no Helm logic beyond display: routing is helmd's (the Orchestrator host). It connects
  as `cli` (client name `helm-app`); every reply and notification reaches the UI thread through
  `AppHandle::update`, so state is only touched between frames.
- Each checkout builds into its own `app/target` (`CARGO_TARGET_DIR`, set by mise). Run cargo
  through `bash scripts/cargo.sh cargo …` (every `app:*` task does): it seeds a new target with an
  APFS clone of a warm one (seconds) and queues behind a machine-wide gate of `HELM_CARGO_JOBS`
  (default 2) cargo jobs, printing "waiting for a cargo slot". The heavy tasks (`check`,
  `check:all`, `app:check`, `app:build`/`overflow`/`snap`) instead queue on one machine-wide gate,
  `scripts/gate.sh`: `HELM_CHECK_JOBS` (default 3, 0 = off) at once, at nice 5, printing "waiting
  for a check slot"; cargo inside one skips its own gate. A bare `cargo` in a fresh worktree
  builds from cold (minutes). `mise run app:prune` deletes stale build output; `mise run app:seed`
  (which helmd runs in the main checkout) does it only when `app/Cargo.lock` changed, so the seed
  new worktrees clone holds current dependencies.
- Headless runs (`--snap`, `--script`, `--tree`) never connect to helmd unless `HELM_APP_CONNECT=1`;
  its sample scenes live in `app/src/sample.rs`. Visual changes are made in the Blood app and checked
  with `mise run app:snap`; its scenes are in `blood/sample.blood`.

## Testing

- `node:test` + `node:assert/strict`; files are `test/**/*.test.ts`. Live tests are
  `test/live/**/*.live.ts`.
- **Never touch `~/.helm`.** Use `tempHome()` and `testEnv(home)` from `test/helpers.ts`; pass
  `home`/`env` explicitly to `startDaemon`, `ensureDaemon`, `helmPaths`.
- No paid model calls in `mise run check`. Use `FakePiWorld` (`src/pi-child/fake.ts`) for Pi
  children: `startDaemon({ piChildFactory: world.factory, logger: createMemoryLogger() })`.
  `test/fixtures/fake-pi.ts` is a protocol-faithful fake `pi` process for testing the real
  JSONL client.
- Close every `HelmClient` and shut down every daemon a test starts; a reconnecting client
  keeps the test process alive.
- Live tests: `HELM_LIVE_MODEL` (default `pi-sub-anthropic/claude-haiku-4-5`, `test/live/model.ts`), thinking `off`, `--no-extensions --no-skills
  --no-context-files --no-mcp`, a handful of calls at most.

## Style

- Biome (tabs, double quotes, width 120) formats and lints TypeScript and JSON; Markdown is
  hand-formatted. Run `mise run format` before committing.
- Results of helmd methods are objects (so fields can be added). Errors are `HelmError` with a
  code from `ErrorCode`.
- Writes to Helm state go through `writeFileAtomic`/`writeJsonAtomic`.
- `as unknown as T` needs a `// SAFETY:` comment stating the invariant.
- Commit on your branch with clear messages; do not push or merge into `main`.
