# Helm

One chat thread for many agents, built on [Pi](https://pi.dev). You talk in the **bridge**; each
message goes to a **captain**, a long-lived Pi agent that owns one area of work, starts **crew
threads** to do it, and tells you only what needs you. A digest above the editor shows all work
in progress. The design is in [docs/DESIGN.md](docs/DESIGN.md).

## Install (from this checkout)

Needs Node 24 or later and Pi (`pi --version`) with credentials for the models you use (by
default Anthropic).

```sh
mise run link
```

This symlinks `bin/helm` into `~/.local/bin` (set `HELM_BIN_DIR` for another directory) and says
so if that directory is not on your `PATH`. Nothing else is installed or built: `helm` runs the
TypeScript in `src/` directly on Node. Without mise, the same is
`ln -s "$PWD/bin/helm" ~/.local/bin/helm`. To remove it, delete the link.

`npm pack` builds a package with `dist/` for installing outside a checkout (`npm install -g
helm-0.1.0.tgz`); Pi's packages are peer dependencies that Pi itself provides.

## First run

```sh
helm doctor   # checks node, pi, models, and classifier credentials
helm          # opens the bridge; starts helmd, creates ~/.helm on first use
```

Then say what you are working on ("I'm working on the API in ~/code/api; set up a captain for
it") or use `/captain new <Name>: <purpose> --dir <path>`. Address a captain with `@alias …`;
anything else is routed for you. `/digest`, `/helm`, and `helm status` show what is going on.

State lives in `~/.helm` (`HELM_HOME` overrides it); settings in `~/.helm/config.json` (see
"Configuration" in the design). Captains and crew keep working after you close the bridge;
`helm daemon stop` stops them.
