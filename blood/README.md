# The Helm app

Helm's desktop window drawn with Blood UI, on helmd or on made-up data (`--sample`, or `--scene NAME` for one state of it):
the feed, agents, threads, commands in their terminals, artifacts and reviews with their comments, settings and costs,
and Annotate UI. `AGENTS.md` says how it is put together.

## Install it

`mise run app:install` builds it and installs it as `~/Applications/Helm.app`, and helmd's live reload does so after a change
to this folder or the protocol. The installed app starts helmd when it isn't running. It keeps its drafts in
`~/.helm/run/app-restore.json` and `app-markup.json`; `crossover_tests.blood` checks that files of earlier versions still load.

## Try a build on a Mac

`mise run app:run` builds `blood/out/Helm` and opens its window on made-up data, which its title says. It is no `.app`, never
connects to helmd and writes nothing of the installed app's. Pictures without a window: `mise run app:snap`.
It needs Blood 0.0.26: `blood toolchain install 0.0.26` once, beside the ones you have; `blood` picks it here by itself. Its Mac code can be compiled on Linux too:
`blood build helm.main --dev --target aarch64-apple-darwin --emit ir -o /tmp/mac`, then `clang -target arm64-apple-macosx15.0.0 -c` on each file.

## Tests and Linux

To try by hand on a Mac: `helm.mac.tryout.main` (menus, drops, banners), and `HELM_APP_VISITORS_DEMO=3 mise run app:run` for
three made-up needs-you visitors on the desktop.

On a Mac, `blood test .` in this folder. On Linux too, with what docs/guide.md "The Helm app"
lists; `blood build helm.main -o /tmp/helm && /tmp/helm --headless-render /tmp/helm.png` draws a picture.

After a change to `deps` in `package.blood`, `blood pkg lock` in this folder.
