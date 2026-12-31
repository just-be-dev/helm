# The Helm app: rules for working in `blood/`

This is Helm's one app, written in Blood. `mise run app:check` before a commit. `docs/design/blood-port.md`
says how it came from the Rust app it replaced, whose code is in git history (`git log -- app/`).

## Where things go

- One module is one file and one namespace of the same name: `mention.blood` is `namespace helm.mention`, its tests
  `mention_tests.blood`, `namespace helm.mention_tests`. The doc comment at the top says what it does and why.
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
- `helm.flags`: the command line. `--list-scenes` prints `helm.sample.SCENES`; each has the
  size of its picture (`helm.sample.SIZES`; `-`: the window's own); a test opens each of them. A new scene goes in
  `SCENES`, and in `SIZES` when the window shows too little of it.
- `helm.view.overflow`: `--overflow` lists what ends right of what holds it. `mise run app:overflow` runs it on every
  scene at 720x480, 1180x760 and 1400x900 and fails on a place `overflow.known` doesn't have; fix it, or, when it is meant,
  `mise run app:overflow -- --accept`. `mise run app:snap <scene>` draws one scene, `mise run review:capture <scene>`
  a before and an after.
- `helm.markup`: Annotate UI, which marks parts of the window and sends them to the Helm agent. `view/markup.blood` draws
  it; `view/pick.blood` finds what is under the pointer in the scene just drawn and takes the pictures. A part is named by
  its keys, which Blood UI keeps only as hashes: a new part worth naming goes in `KEYS` there.
- `view/`: `namespace helm.view`, everything that draws. Logic never lives there: a module that
  mixes the two is split, and its logic is tested without a window. Colours, sizes, icons and controls come from
  `theme`, `icons`, `buttons`, `controls`, `popup`, `area` and `scroll` there; `gallery.blood` shows each in use
  (`blood build helm.gallery.main`; `--light`, `--dialog`, `--headless-render out.png`). Popups are drawn last in the window.
  The main pane's pages (Settings, an agent's settings, Costs, Characters) are made of `page.blood`'s pieces;
  `helm.main --scene NAME` shows one of `helm.sample_settings.PAGES`. Their open dropdown is `App.dropdown`
  (`helm.dropdown`), their text areas `App.typing` (`helm.typing`).
- `view/pointer.blood`: the pointer's shape, one for the window. A node of our own that is typed in says so with
  `takes_typing` (`text_area` and a running terminal do) and gets the I-beam; `v.field` is known without it.
- `mac/`: `namespace helm.mac`, what the Mac does that Blood's window doesn't: menu bar items, clicks on the Dock icon,
  drops, pinches, system questions, banners, playing videos. `mac/bridge.blood` turns them into messages after each turn; `mac/player.blood`
  hands the player what `helm.video` wants and takes its frames as textures. Tests use the `Quiet` layers. `helm.mac.tryout.main` is a window for trying it by hand on a Mac.

## Trying the app

`mise run app:try blood/try/<flow>.try…` runs the real `helm-app` on made-up data with its windows off screen, does the
steps of each script and saves a picture of every window after each step, in `blood/out/try/<flow>/` with `log.txt` and
the app's own output, `app.log`. It ends with 1 when a step finds nothing to act on, something expected isn't there or
the app crashes, and with 2 when a script can't be read. A flow takes about 10 seconds, after the build.

**When**: after any change to how something looks or responds: a click, a key, a window, a menu, what moves. Write the
flow the user would do, with an `expect` for each thing that must follow (without one, a click that does nothing
passes), and look at the pictures. For how one state looks, `app:snap` is quicker. Keep a flow in `blood/try/` when it
guards something that broke; else give it on standard input (`-`).

```
start visitors=2 scene=needs size=900x700 light   # first, and only when needed
click "Board"            # also double-click, right-click, hover
click button "Board" #1 in "Helm"                 # button, text or field; which one; in which window
click 300,120 in "Helm visitor 1"                 # points from the window's top left
type "Ship it"           # \n is return
key cmd+shift+f          # return, escape, tab, up, pagedown, …
scroll down 200 "Feed"   # up, down, left, right; to a name or a place
drag left 60 "Panel width"
minimise / restore / close / dock / background    # dock: a click on the Dock icon; background: another app in front
expect "text"  ·  expect no "text"  ·  expect window "Helm" shown|hidden|minimised|front
expect cursor arrow|hand|text                     # the pointer's shape, where the last step left it
expect clipboard "text"  ·  expect log "asked macOS to open https://"
wait 500
```

Names are what VoiceOver gets (`v.describe`, or the words on a thing): the exact name wins over a start, and that over a
part. `--names` lists what is in view at the end, as does every failure. What only a picture can name needs a
`v.describe`. Steps wait up to 3 seconds for what they name, so `wait` is seldom needed.

**What it can't judge** (say so in your report, for the user to try):

- The real screen: Spaces, full screen, several displays, which window is over which, the Dock, moving the window.
  The app is told that it is in front or minimised; macOS isn't. The title bar's buttons and views of macOS's own inside
  the window (a playing video) aren't in the pictures.
- Smoothness, sound, whether macOS shows the pointer's shape the app asks for (`expect cursor`) at once, a trackpad's momentum, input methods (é by a dead key, Japanese).
- macOS's own menus, open and share dialogs, notifications: the log says that one was asked for, and dialogs are
  cancelled.
- helmd: calls answer "not connected". Nor whether something is covered: a click goes to the place, whatever is on top.

How it works: `scripts/app-try/off_screen.m` is loaded into the app and stands in for what would reach the user (showing
windows, coming to the front, the clipboard, the pointer); `driver.ts` runs it in a sandbox with a home of its own;
`steps.ts` reads the scripts. Were a window to reach the screen after all, the app is ended.

## Changes

- Use Blood's packages before writing anything (`blood guide packages`, `std.sig`, `pkg.sig`).
- A bug fix comes with a test that fails without it. Tests that check one thing on several inputs are a loop over them.
- Doc comments say why; none restates the code.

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
