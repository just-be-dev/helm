# Helm's main screen in Blood

Helm's sidebar, feed and thread panel drawn with Blood UI, on helmd or on the sample data of Helm's own
`readme-hero` scene (`--sample`, or `HELM_SAMPLE=1`). `helm-in-blood.png` is this app, `helm-in-rune.png` the Rust
app drawing the same scene on the same Linux machine. The state behind it (`app.blood`) is the whole app's; many
views are still to be drawn. `AGENTS.md` says how it is put together, `mise run blood:drift` what is left.

## Run it on a Mac

`mise run blood:run` builds it from source and opens it on the helmd that runs; `mise run blood:run -- --sample` shows made-up data.
`mise run blood:open` packs `blood/out/Helm Blood.app` (`blood:bundle` only packs it): its own name and id, signed for this Mac only.
Both sit beside the Rust Helm.app. They never start helmd by themselves ("Start helmd" in the window does), nor stop it or the other app.
Their own files (what was open, drafts, crash reports) are in `~/.helm/run/blood-app/`; settings and what is read are helmd's, so shared.
It needs Blood 0.0.23, which `blood` offers to download. Nobody has run this on a Mac yet.

## Tests and Linux

To try by hand on a Mac: `helm.mac.tryout.main` (menus, drops, banners), and `HELM_APP_VISITORS_DEMO=3 mise run blood:run` for
three made-up needs-you visitors on the desktop.

Blood 0.0.23 only tests this app, and on Linux only builds it, inside a checkout of Blood itself; `scripts/blood-linux.sh` says why:

    export BLOOD_SRC=~/code/blood      # git clone https://github.com/anomalyco/blood
    scripts/blood-linux.sh test apps/helm
    scripts/blood-linux.sh build helm.main -o /tmp/helm && /tmp/helm --headless-render /tmp/helm.png

After a change to `deps` in `package.blood`, `blood pkg lock` in this folder.
