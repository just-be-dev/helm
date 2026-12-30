#!/usr/bin/env bash
# `mise run app:install`: builds the Helm app (blood/) and installs it as ~/Applications/Helm.app. helmd's live
# reload runs it too. Until the whole bundle is built and signed nothing touches the installed app, and one that
# does not start is replaced by the app that was there (scripts/mac-app).
set -euo pipefail
root=$(cd "$(dirname "$0")/.." && pwd)

stop() {
	printf 'app:install: %s\nThe installed app is unchanged.\n' "$1" >&2
	exit 1
}
[ "$(uname -s)" = Darwin ] || stop "Helm.app is for macOS; on Linux, \`mise run app:build\` builds the app"

want=$(sed -n 's/^ *toolchain: "\(.*\)".*/\1/p' "$root/blood/package.blood")
command -v blood >/dev/null || stop "Blood $want is not installed (no \`blood\` on PATH or in ~/.blood/bin); install it with: curl -fsSLO https://github.com/anomalyco/blood/raw/HEAD/tools/install/install.sh && sh install.sh --version $want"
get="install it with: blood toolchain install $want"
have=$(cd "$root/blood" && blood --version 2>&1) || stop "\`blood --version\` failed: $have"
case " $have " in *[!0-9.]"$want"[!0-9.]*) ;; *) stop "the app needs Blood $want, and this is ${have%%$'\n'*}; $get" ;; esac

bash "$root/scripts/gate.sh" sh "$root/scripts/blood-bundle.sh" || stop "the app did not build"

# The installer opens the app, which would keep this task's environment and pass it on to all it starts.
node "$root/scripts/without-mise-task.ts" bash "$root/scripts/app-install.sh" "$HOME/Applications/Helm.app" helm-app \
	python3 "$root/scripts/mac-app/mac_app_install.py" --name Helm --id dev.just-be.helm --exe helm-app \
	--bundle "$root/blood/out/.helm-app-bundle"
echo "installed ~/Applications/Helm.app (open it with: helm app)"
