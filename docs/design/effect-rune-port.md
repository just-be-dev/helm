# Porting the Helm app to Bun + Effect + effect/ui on effect-rune

Status: superseded on Dec 25 for the app. Justin decided the Rust goes to Blood instead of
TypeScript on effect-rune: see [blood-port.md](blood-port.md). Step 1 below, the protocol as
Effect Schemas, is done and stays: the Blood app's types are generated from it. Steps 2 to 4
won't happen. The rest is kept for what it says about the protocol and for its survey of what
the app needs from a UI library.

## Decisions

1. **The TS app replaces the Rust app.** It is not a second app next to `app/`. Once the TS app
   covers a screen well enough, the Rust code for it goes; when it covers all of them, `app/`
   goes. So every gap below, including the editor (gap 2) and selection/annotation (gap 7), is
   built **upstream in effect-rune**, not kept as Helm-local Rust registrations.
2. **The effect-rune agent builds the gaps**, in effect-rune itself. Helm's thread does not fork
   effect-rune. Helm's side is to say what it needs (this document) and to port screens as gaps
   land.
3. **The protocol is Effect Schema now.** `src/protocol` defines every message, event, config
   and stored record as an Effect Schema with its TS type derived from it; `effect` is a runtime
   dependency of helmd, the CLI and the extension. See "Step 1" below.
4. **Port the app only, and only after the gaps land.** helmd, the CLI and the Pi extension stay
   on Node (see "Scope"). No app screen moves until effect-rune has what that screen needs.

## Order of work

| Step | What | Who | State |
| --- | --- | --- | --- |
| 1 | Protocol as Effect Schemas in `src/protocol`, checked at the boundaries; JSON Schema output; Rust mirror checked against it | Helm | done (helm-50) |
| 2 | effect-rune gaps 1–7 | effect-rune agent | in progress |
| 3 | Port the app screen by screen next to the Rust app (both are `cli` clients of the same helmd); delete each Rust screen when its TS one ships | Helm | waits on 2 |
| 4 | Delete `app/`, `app/src/protocol.rs` and the Rust mirror check | Helm | waits on 3 |

## Step 1: the protocol as Effect Schemas (done)

- Every shape in `src/protocol/*.ts` is `export const X = MutableStruct({...})` (or a
  `Schema.Union`/`Schema.Literals`) plus `export interface X extends Schema.Schema.Type<typeof X>
  {}`; 355 schemas, each annotated with its name as `identifier`. Struct keys are mutable
  (`MutableStruct`) because the rest of Helm mutates records in place as it did with the
  interfaces. The schemas carry no transformations: the decoded value is the JSON value, and
  helmd keeps writing with `JSON.stringify`, so the wire and file formats did not change.
- **Decoding happens at the boundaries only** (`decodeJson` in `src/protocol/schema.ts`): helmd
  checks every request's params against the method's schema (`InvalidParams` naming the path on
  mismatch), and the store checks agents, threads, tasks, digests and needs-you records as it
  loads them (a mismatch is a load issue, like malformed JSON). Everything else is plain TS.
- **JSON Schema**: `docs/protocol.schema.json` (draft 2020-12, 340 `$defs`) is generated with
  `mise run protocol:json-schema` from one root naming every method's params and result, the
  event unions, the JSON-RPC framing and the on-disk records.
- **Rust drift**: a conformance check, not code generation. `app/src/protocol.rs` is going away
  (decision 1), so generating Rust would be work thrown out later; instead
  `test/protocol/schema.test.ts` parses the Rust structs and fails when a field the app reads is
  not in the schema of the same name (renames are listed in the test), and a Rust test
  deserializes the protocol fixtures into the app's types.
- **Fixtures**: `test/fixtures/protocol/` holds real `~/.helm` records, scrubbed (free text,
  URLs, secrets, the home path), chosen to cover every key path seen
  (`mise run protocol:fixtures`). The test decodes each strictly (no unknown key) and checks it
  encodes back to the same JSON. `mise run protocol:scan` decodes a whole Helm home read-only;
  every record in the current `~/.helm` decodes (about 6,400).
- When the app moves to TS it imports these schemas directly; the PoC's hand-written
  `app-effect/src/protocol.ts` and its `Conforms` checks go away.

## What exists

| | Today | In the port |
| --- | --- | --- |
| App | Rust, Rune at rev `1f1d68c`, rune-kit (markdown, mermaid), rune-theme-opencode; 22.8k lines, 35 files | TS + `effect/ui` (Effect 4.2) run by QuickJS in effect-rune's runner; a small Rust runner crate for host functions |
| helmd / CLI / Pi extension | Node 24, erasable TS, Node built-ins and `effect`; 45k lines + 28k test lines | unchanged |
| Protocol | Effect Schemas (`src/protocol`); Rust mirror (`app/src/protocol.rs`, 1.3k lines) checked against them | the same schemas, imported by the app; no Rust mirror |

effect-rune architecture in one paragraph: the app's TS is bundled and run in an embedded
QuickJS runtime (`effect-rune-js`); `effect/ui`'s renderer diffs the view and sends node records
to Rust, where `EffectView<S>` builds Rune `El`s through a `Registry` of tags (layout + Kit). The
TS side has no Node/Bun APIs: I/O goes through host functions registered in Rust
(`HostFunctions::add`/`add_blocking`, JSON args and results) and called from TS as typed Effects
(`RuneHostFn.make(name, { args, success })`). `effect-rune run main.ts` bundles with esbuild and
starts the runner (the prebuilt one, or a custom crate named in `package.json`'s
`effectRune.runner`).

## Scope: app only

The app is the part where Effect + `effect/ui` changes the most: its Rust `state.rs` + `view/`
are already a hand-written Elm loop (`App` state, `Tx` callbacks, `AppHandle::update`), and TS
lets it share types and logic (mentions, digest rules, task phases) with the extension instead
of copying them (`mention.rs` is "the app's copy of `src/extension/dispatch/mentions.ts`").

The daemon stays on Node, with Effect only for the protocol schemas:

- "Bun" for helmd is a runtime switch, not a rewrite, and Helm's rule is "no Bun-only APIs"
  for a reason: the extension runs inside Pi (a compiled Bun program, which loads extensions
  with jiti), helmd and the CLI run on plain Node so `npm i -g` works without Bun.
- Effect throughout helmd would be a rewrite of 45k lines and 28k lines of tests for
  structured concurrency, typed errors and layers: real wins (supervisor lifecycles, retries,
  the event log as a `PubSub`), but no user-visible change, and the `DaemonPlugin` seams already
  give the modularity layers would. If it ever happens, it goes plugin by plugin behind
  `DaemonPlugin`, on top of the schemas from step 1.

## Architecture of the port

```
app-effect/
  main.ts                 RuneApp.run(HelmApp, {})
  src/helmd.ts            helmd as Effects + a Stream over host functions; decodes with src/protocol
  src/app.ts              root component: model, messages, update, subscriptions, view
  src/<area>/…            one component per area (feed, agent pane, tasks, artifacts, settings…)
  runner/                 Rust: effect-rune-runner + Helm host functions
```

- **helmd connection: in Rust, behind host functions.** QuickJS has no sockets, and
  `RuneHttp` is HTTP only. The PoC's runner exposes `helm.call {method, params}`,
  `helm.subscribe` and `helm.next {timeoutMs}` (a long poll). The port replaces the long poll
  with a host-pushed stream (gap 4) and keeps one persistent connection for calls.
- **State**: the root `effect/ui` component holds what `app/src/state.rs` holds today
  (agents, digests, Dispatch session, selection, drafts); areas become child components with
  their own models; helmd events become messages. Commands (`Command.make`) do the calls, so
  every write is a typed Effect with a typed error.
- **Protocol**: the app imports `src/protocol`'s schemas and decodes every reply and event with
  them (step 1).
- **Native views**: all from effect-rune's Kit (decision 1); Helm's runner only adds host
  functions.
- **Tests**: `effect/ui` components test without a window (feed messages, assert on the model);
  effect-rune's `--script`/`--tree` replaces `app/src/sample.rs` scenes and `app:overflow`.

## Feature map

✓ works in effect-rune 0.2.0 · ◐ possible with a host function in Helm's runner · ✗ needs
effect-rune work upstream (the gap it waits on in brackets).

| Helm app feature (file) | effect-rune 0.2.0 | Notes |
| --- | --- | --- |
| helmd JSON-RPC client, reconnect (`client.rs`) | ◐ | Done in the PoC as host functions; push events wait on [4]. |
| Sidebar of agents, counts, filter (`view/sidebar.rs`) | ✓ | `kit.list` with search; per-row badges and secondary text wait on [5]. |
| Agent pane: headline, needs-you, in progress, done, deployments (`view/agent.rs`, `deployments.rs`, `recent.rs`) | ✓ | The PoC renders these. Wrapping without `lines: n` waits on [6]. |
| Needs-you answers: options, free text (`needs.rs`) | ✓ | buttons + `kit.textField`. |
| Dispatch feed: streaming entries, virtual list, stick-to-bottom (`feed.rs`) | ◐ | `virtualList` + `scroll`/`stickBottom` exist; items are markdown [1]. |
| Markdown everywhere (messages, digests, artifacts; links) (`links.rs`, `thread.rs`) | ✗ [1] | Biggest single gap. |
| Mermaid diagrams, SVG, images, lightbox (`artifacts.rs`, `lightbox.rs`) | ✗ [1] | No image or diagram tag. |
| Composer: multi-line editor, `@` mentions popup, paste images (`feed.rs`, `mention.rs`, `attach.rs`) | ✗ [2] | `kit.textField` is single-line. |
| Artifact highlights + comments, find in document (`annotate.rs`, `find.rs`) | ✗ [7] | Text-range selection events and highlight ranges. |
| Menus with shortcuts (⌘R, ⇧⌘F, ⌘F, ⌥⌘M) (`main.rs`) | ✗ [3] | No `MenuItem`/key handling in the protocol. |
| Sheets/modals, inspector pane, fullscreen document (`view/`, `tasks.rs`, `fullscreen.rs`) | ✗ [5] | The rune-kit shell and sheets. |
| Tables, segmented controls, charts (`costs.rs`, `agent_settings.rs`) | ◐ [5] | Rows/cols today; `segmented`, `select` upstream. |
| Hover help, tooltips | ✓ | `help` style. |
| Run button: write script, open terminal (`run.rs`, `command.rs`) | ✓ | `RuneShell`/`RuneFiles`, or a host function. |
| Clipboard copy (`command.rs`) | ✓ | `RuneClipboard`. |
| Notices/toasts (`notice.rs`) | ✓ | Layout + `enter`/`exit` motion. |
| Open URLs / Finder (`artifacts.rs`) | ✓ | `RuneShell`. |
| Window reload, live reload, drafts surviving it (`refresh.rs`, `reload.rs`) | ✓ | `effect-rune run --watch`; drafts via `RunePrefs`/`RuneFiles`. |
| Settings, profiles, agent settings forms (`settings.rs`, `profiles.rs`) | ✓/✗ [5] | Secret fields need a password `textField`. |
| Headless scenes + overflow check (`sample.rs`, `app:overflow`) | ✓ | `--snap`, `--tree`, `--script`. |
| macOS bundle + icon (`app:install`) | ✓ | `effect-rune package`. |
| OpenCode theme | ◐ | Kit palette tokens; the runner passes `rune-theme-opencode`'s Kit. |

## Gaps in effect-rune (built upstream by the effect-rune agent)

In order of how much of Helm they block:

1. **Rich text: `kit.markdown` (+ link events) and `kit.mermaid`/image tags.** rune-kit already
   has them; effect-rune needs tags, props and `link` events. Blocks Dispatch, agent pane,
   thread inspector and artifacts.
2. **A real editor control**: multi-line `textArea` with caret position/selection events, an
   anchored popover (for `@` mentions), paste of images, submit-on-⌘↩.
3. **Commands and shortcuts**: app menus (`MenuItem` with `key_equivalent`), window-level key
   handling, and a way for TS to declare them.
4. **Host-pushed streams**: a host function that yields many values into a `Stream`, so a socket
   reader pushes events instead of a JS long poll holding a blocking thread.
5. **Kit breadth**: list rows with secondary text/badges/icons, `segmented`, `select`, password
   `textField`, the rune-kit shell (sidebar/main/inspector), sheets.
6. **Text defaults**: wrapping without `lines: n`; a wrap-anywhere option like the Rust app's
   `ui::para`.
7. **Selection/annotation**: text-range selection events and highlight ranges (for comments
   and find). The hardest; upstream like the rest (decision 1).

Smaller things met in the PoC: `package.json`'s `effectRune.runner` takes precedence over
`EFFECT_RUNE_RUNNER`, so `run` always invokes cargo (fast when built); an unknown color token
(`"fg"`) is a runtime warning, not a type error (`color?: string`).

## Effort (rough)

| Work | Estimate |
| --- | --- |
| Step 1: protocol as Effect Schemas | done |
| Step 2: effect-rune gaps 1–7 (upstream) | 4–6 weeks, effect-rune agent |
| Step 3: port the app area by area (shell + agent pane, Dispatch feed, threads, tasks, artifacts, settings/profiles/costs, annotate/find) | 4–6 weeks, can start per screen as its gaps land |
| Tests and scenes (`--script`/`--tree`), packaging, live-reload parity | 1 week |

Both apps talk to the same helmd as `cli` clients, so the TS app can ship screen by screen next
to the Rust one during step 3.

## Proof of concept (`app-effect/`, on the exploration branch)

It connects to the live helmd socket, calls `status`, and renders every active agent in a
filterable sidebar and the selected agent's digest (headline, needs you, in progress, done,
deployments). It subscribes to events: `digest.changed` updates the digest in place,
`thread.state` and `agent.*` reload `status`. It is read-only. Files:
`app-effect/src/{protocol,helmd,app}.ts`, `app-effect/main.ts`, `app-effect/runner/src/main.rs`
(host functions `helm.call`, `helm.subscribe`, `helm.next`). Run it with
`bunx effect-rune run main.ts` in `app-effect/` (macOS, helmd running). The runner takes
effect-rune from git at the commit of npm 0.2.0 (`355e05c`), with Rune at `45e2375`.

## Open questions

None for step 1. For step 3: which screen goes first once gap 1 lands (the agent pane is the
smallest that is useful on its own).
