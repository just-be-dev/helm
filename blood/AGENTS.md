# The Helm app in Blood: rules for porting `app/`

`app/` (Rust, Rune) keeps working until this app covers it. `mise run blood:drift` says what is
left and which ported files have changed in Rust since. `mise run blood:check` before a commit; on
Linux `scripts/blood-linux.sh test apps/helm` (it says what it needs).

## Where things go

- One Rust module is one file and one namespace of the same name: `app/src/mention.rs` is
  `mention.blood`, `namespace helm.mention`, its tests `mention_tests.blood`,
  `namespace helm.mention_tests`. A Rust folder is a folder here. Merge or split modules when that
  reads better; the doc comment at the top names the Rust files a module came from.
- `helm.protocol`: helmd's types (`protocol/gen.blood` is generated, never edited) and helpers.
- `helm.time`: ISO times, elapsed, waited, `until`, local days and clocks. `helm.text`: `pad`, `count`, `fixed`, `cost`,
  `usd`, `one_line`, `said` (an option's text when it says something). `helm.markdown`: fences and code spans by line.
- `helm.App` (`app.blood`, read it first): the app's state, its `Msg`s and `update`, which does no I/O: calls to helmd
  (`a.ask(tag, request)`) and effects (`a.effect(..)`) are queued. An area keeps its struct, `Msg`, `Tag`, `on` and
  `replied` in its own module, under "in the app". `helm.desk` carries out what is queued; `main.blood` runs the window.
  What takes a while runs beside the window: `helm.client` (helmd), `helm.remote` (commands' hosts), `helm.work` (the rest).
- `helm.terminal`: the screens of the commands the app runs itself; `view/terminal.blood` draws them. `helm.bundle`: where
  the app's own files are. `helm.runs_gallery.main --page NAME` shows every state of a command.
- `helm.request`: a call to helmd as a value. State returns the ones it wants made and is told what came of them.
- `helm.Tone`: the ink a state is drawn in; the view has the colour.
- `helm.fixtures.text(path)`: a file by its path in the repository, for tests.
- `helm.doc`: markdown, a diff or plain text as one text with blocks and spans. `helm.layout` puts its words in place
  from the fonts' own widths (`helm.advance`), `helm.selection` is what of it is selected, and `document(..)` in
  `view/document.blood` draws it and answers the pointer. Text that is read, not typed, is drawn with these.
  `helm.text_gallery.main` shows all of it.
- `helm.flags`: the command line. `--list-scenes` prints `helm.sample.SCENES`, one per scene of the Rust app, each with the
  size of its picture (`helm.sample.SIZES`; `-`: the window's own); a test opens each of them. A new scene goes in
  `SCENES`, and in `SIZES` when the window shows too little of it.
- `helm.view.overflow`: `--overflow` lists what ends right of what holds it. `mise run app:overflow` runs it on every
  scene at 520x800 and 1400x900 and fails on a place `overflow.known` doesn't have; fix it, or, when it is meant,
  `mise run app:overflow -- --accept`. `mise run app:snap <scene>` draws one scene, `mise run review:capture <scene>`
  a before and an after.
- `helm.markup`: Annotate UI, which marks parts of the window and sends them to the Helm agent. `view/markup.blood` draws
  it; `view/pick.blood` finds what is under the pointer in the scene just drawn and takes the pictures. A part is named by
  its keys, which Blood UI keeps only as hashes: a new part worth naming goes in `KEYS` there.
- `view/`: `namespace helm.view`, everything that draws. Logic never lives there: a Rust module that
  mixes the two is split, and its logic is tested without a window. Colours, sizes, icons and controls come from
  `theme`, `icons`, `buttons`, `controls`, `popup`, `area` and `scroll` there; `gallery.blood` shows each in use
  (`blood build helm.gallery.main`; `--light`, `--dialog`, `--headless-render out.png`). Popups are drawn last in the window.
  The main pane's pages (Settings, an agent's settings, Costs, Characters) are made of `page.blood`'s pieces;
  `helm.main --scene NAME` shows one of `helm.sample_settings.PAGES`. Their open dropdown is `App.dropdown`
  (`helm.dropdown`), their text areas `App.typing` (`helm.typing`).
- `mac/`: `namespace helm.mac`, what the Mac does that Blood's window doesn't: menu bar items, clicks on the Dock icon,
  drops, pinches, system questions, banners, playing videos. `mac/bridge.blood` turns them into messages after each turn; `mac/player.blood`
  hands the player what `helm.video` wants and takes its frames as textures. Tests use the `Quiet` layers. `helm.mac.tryout.main` is a window for trying it by hand on a Mac.

## Porting

- Port what the module does, not its Rust. Fix bugs you find instead of copying them, and say so in the commit.
  Leave out code nothing calls, and workarounds for Rune.
- Use Blood's packages before writing anything (`blood guide packages`, `std.sig`, `pkg.sig`).
- Every Rust test comes along, unless it tests something that no longer exists. Merge tests that
  check one thing on several inputs into a loop over the inputs.
- Keep the user-visible words exactly. Keep doc comments that say why; drop the ones that restate the code.
- Then `node scripts/blood-drift.ts --mark <rust file>…`, or `"skip: <reason>"` by hand in `ported.json`.

## Blood, as this code writes it

- No trailing `;`, 4 spaces, lines to about 140. Short functions on one line.
- `match` on strings; `x is "a" | "b"` for membership. Array literals have no `.contains`; `Vec` has.
- A literal `$` in a string is `$$`. JSON in tests is `r#"{..}"#`.
- `needs { std.sys.Clock }` only at the edge: pass `now: i64` (ms) into logic. The same for files and environment.
- Comprehensions clone what they keep: `[s.clone() for s in xs if !s.is_empty()]`.
- `if x is .Some(v)` can't change `v`: `helm.change(mut x) { mut v => v.n += 1 }`. No `type` aliases.
- A closure that captures can't be stored in a `let`; write a helper `fn`, or pass it straight to a call.
- `opt?` returns `.None` from a function that returns an `Option`; `f() catch { std.Malformed { .. } => return .None }`.
- An untyped number in a tuple or array needs a suffix on the first: `("a", 0i64)`.
- Tests: `provide { std.sys.Host } { .. }` around anything that needs files. Local closures can't declare what they
  fail with, so write a helper `fn`.
- JSON: `@derive(std.Json)`, first field `@std.Json(rename_all: "camelCase")`, a default on every field.
