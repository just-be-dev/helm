# Helm's main screen in Blood

An experiment: Helm's sidebar, feed and thread panel drawn with Blood UI on the sample data of
Helm's own `readme-hero` scene. It doesn't talk to helmd. `helm-in-blood.png` is this app,
`helm-in-rune.png` is today's Rust app drawing the same scene on the same Linux machine.

What works: selecting an agent, opening and closing rows and the thread, Answer (fills the message
and moves the focus there), typing and Send (adds a row, sends nothing), Markdown, diffs, coloured code.

What it leaves out: selecting text, right-click menus, the agent avatar generator (three are copied as
pixels), the spinner's motion, the multi-line composer, live data.

## Build

Blood 0.0.19's `ui` package doesn't compile on Linux from outside Blood's own repository, so copy
this folder to `apps/helm` in a Blood checkout, drop `source` and `allow_callbacks` from
`package.blood`, then from the checkout's root:

    blood test apps/helm
    blood build helm.main -o helm

Run it from this folder, which holds `fonts/` and `sample/`. `--headless-render out.png` draws one
picture. Not tried on a Mac.
