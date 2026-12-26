#!/bin/sh
# Runs `blood` on the app in blood/ on Linux: `scripts/blood-linux.sh test apps/helm`,
# `scripts/blood-linux.sh build helm.main -o /tmp/helm`.
#
# Blood's `ui` package doesn't compile on Linux as an outside dependency (Blood 0.0.23 refuses its
# inline assembly there), so this builds the app as a member of a checkout of Blood itself.
# On a Mac, run `blood` in blood/ instead.
#
#   BLOOD_SRC   a checkout of github.com/anomalyco/blood; a worktree of it is made per Helm checkout
#   BLOOD_CC    a clang 19 that defines UI_LINUX_HAS_WGPU=1 and finds wgpu-native 29
set -e
root=$(cd "$(dirname "$0")/.." && pwd)
src=${BLOOD_SRC:?a checkout of github.com/anomalyco/blood}
tree="$src-$(basename "$root")"
[ -d "$tree" ] || git -C "$src" worktree add -f -q --detach "$tree" "v$(blood --version | cut -d' ' -f2)"
app="$tree/apps/helm"
mkdir -p "$app"
tar -C "$root/blood" --exclude=./out --exclude=./.blood --exclude=./package.lock -cf - . | tar -C "$app" -xf -
(cd "$app" && find . -type f) | while read -r f; do
	[ -e "$root/blood/$f" ] || unlink "$app/$f"
done
sed -i -e 's/, source: .Blood//' -e 's/, allow_callbacks: \[[^]]*\]//' "$app/package.blood"
cd "$tree"
HELM_ROOT="$root" exec blood "$@"
