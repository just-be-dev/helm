# Helm's main screen in Blood

Helm's sidebar, feed and thread panel drawn with Blood UI, on helmd or on the sample data of Helm's own
`readme-hero` scene (`--sample`, or `HELM_SAMPLE=1`). `helm-in-blood.png` is this app, `helm-in-rune.png` the Rust
app drawing the same scene on the same Linux machine. The state behind it (`app.blood`) is the whole app's; many
views are still to be drawn. `AGENTS.md` says how it is put together, `mise run blood:drift` what is left.

## Build

Blood 0.0.19's `ui` package doesn't compile on Linux from outside Blood's own repository, so copy
this folder to `apps/helm` in a Blood checkout, drop `source` and `allow_callbacks` from
`package.blood`, then from the checkout's root:

    blood test apps/helm
    blood build helm.main -o helm

Run it from this folder, which holds `fonts/` and `sample/`. `--headless-render out.png` draws one
picture. Not tried on a Mac.
