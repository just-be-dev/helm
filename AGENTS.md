# Helm: rules for agents working in this repo

`docs/DESIGN.md` has the architecture and contracts, `docs/PLAN.md` the work packages. The full
conventions, with the reasons, are in `docs/conventions.md`: read its section before you touch
an area (module owners, how helmd plugins, scoping and extension modules plug together, the app).

## Commands (all through mise; `mise install` once)

- `mise run check:all`: the one command before every commit (typecheck, lint, unit tests, format
  check, browser check; the app checks only when `blood/` or the schema
  changed). `mise run check` is the TypeScript half.
- `mise run test` (unit tests, no paid calls), `mise run format` (Biome), `mise run protocol:gen`
  (after a protocol schema change), `mise run app:check` (the app, in `blood/`), `mise run app:snap` (pictures of its
  scenes), `mise run app:try` (the real app off screen, by a script of clicks and keys: after any change to how it
  looks or responds, `blood/AGENTS.md`).
- Cargo (only `sidecar/` is Rust) through `mise run sidecar:*`, never a bare `cargo`.

## Code

- Node 24+ runs the TypeScript directly (type stripping): erasable syntax only (no `enum`,
  `namespace`, parameter properties); relative imports end in `.ts`; type-only imports use
  `import type`. No Bun-only APIs; inside Pi `process.execPath` is `pi` (use `resolveNodeBinary()`).
- `src/protocol`, `src/store`, `src/pi-child`, `src/daemon`, `src/client`: Node built-ins and
  `effect` only at runtime (import by module, `effect/Schema`). Pi packages only in
  `src/extension/**`. Any other new dependency needs a reason in the commit message.
- Protocol shapes are Effect Schemas with derived types; decode only at boundaries; add optional
  fields only (a breaking change bumps `PROTOCOL_VERSION`); then `mise run protocol:gen`, never
  hand-edit `blood/protocol/gen.blood`. Keep protocol imports acyclic.
- Only helmd writes Helm state, through `writeFileAtomic`/`writeJsonAtomic`. Method results are
  objects; errors are `HelmError` with an `ErrorCode`. `as unknown as T` needs a `// SAFETY:` comment.
- Stay inside your area's paths (`docs/conventions.md` "Module boundaries"); say so in your report
  when you cross one or change the protocol.
- Biome (tabs, double quotes, width 120); Markdown is hand-formatted.

## Tests

- `node:test` + `node:assert/strict`, `test/**/*.test.ts`; live tests `test/live/**/*.live.ts`
  (`mise run test:live`, cheap real calls, not part of `check`).
- **Never touch `~/.helm`**: use `tempHome()`/`testEnv(home)` from `test/helpers.ts` and pass
  `home`/`env` explicitly. No paid model calls in `check`: use `FakePiWorld`
  (`src/pi-child/fake.ts`). Close every `HelmClient` and shut down every daemon a test starts.

Commit on your branch with clear messages; do not push or merge into `main`.
