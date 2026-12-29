# Helm's window in Blood

Helm's desktop window drawn with Blood UI, on helmd or on made-up data (`--sample`, or `--scene NAME` for one state of it):
the feed, agents, threads, commands in their terminals, artifacts and reviews with their comments, settings and costs,
and Annotate UI. `AGENTS.md` says how it is put together, `mise run blood:drift` what is left.

## Install it

`mise run app:install` builds it and installs it as `~/Applications/Helm.app`, and helmd's live reload does so after a change
to this folder or the protocol. The installed app starts helmd when it isn't running. It keeps its drafts where the Rust app did
(`~/.helm/run/app-restore.json`, `app-markup.json`), in the same formats; `crossover_tests.blood` holds both apps to that.
`mise run app:install-rust` goes back to the Rust app.

## Try a build on a Mac

`mise run blood:run` builds it from source and opens it on the helmd that runs; `mise run blood:run -- --sample` shows made-up data.
`mise run blood:open` packs `blood/out/Helm Blood.app` (`blood:bundle` only packs it): its own name and id, signed for this Mac only.
Both sit beside the installed Helm.app. They never start helmd by themselves ("Start helmd" in the window does), nor stop it or the other app.
Their own files (what was open, drafts, crash reports) are in `~/.helm/run/blood-app/`; settings and what is read are helmd's, so shared.
It needs Blood 0.0.26: `blood toolchain install 0.0.26` once, beside the ones you have; `blood` picks it here by itself. Its Mac code can be compiled on Linux too:
`blood build helm.main --dev --target aarch64-apple-darwin --emit ir -o /tmp/mac`, then `clang -target arm64-apple-macosx15.0.0 -c` on each file.

## Tests and Linux

To try by hand on a Mac: `helm.mac.tryout.main` (menus, drops, banners), and `HELM_APP_VISITORS_DEMO=3 mise run blood:run` for
three made-up needs-you visitors on the desktop.

On a Mac, `blood test .` in this folder. On Linux the app is only built and tested inside a checkout of Blood itself; `scripts/blood-linux.sh` says why:

    export BLOOD_SRC=~/code/blood      # git clone https://github.com/anomalyco/blood
    scripts/blood-linux.sh test apps/helm
    scripts/blood-linux.sh build helm.main -o /tmp/helm && /tmp/helm --headless-render /tmp/helm.png

After a change to `deps` in `package.blood`, `blood pkg lock` in this folder.
