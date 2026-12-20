#!/usr/bin/env bash
# `mise run app:seed [-- --force]`: keep this checkout's Cargo target a warm, lean seed for the
# worktrees cloned from it (helmd's worktree seeding and scripts/cargo.sh clone the main checkout's
# app/target into every new thread worktree).
#
# Nobody runs the debug or clippy builds in the main checkout (live reload builds only the release
# app there), so its debug/ and clippy/ fell behind app/Cargo.lock: after a dependency bump every
# new worktree compiled the new crates itself, and stale units piled up (more entries to clone).
# This runs `cargo-prune.ts`, which builds what the current Cargo.lock needs in every profile the
# target has (debug tests and binaries, release, clippy) and deletes the stale units, then stamps
# the target with the Cargo.lock and toolchain it was warmed for; with the stamp current it is a
# no-op. helmd's live reload runs it in the main checkout at start and after each change to app/.
#
# Helm's own crates still rebuild in each worktree (they bake CARGO_MANIFEST_DIR into the binary,
# and app/build.rs reruns per checkout); the seed saves the dependencies.
set -euo pipefail
cd "$(dirname "$0")/.."
target="${HELM_CARGO_TARGET_DIR:-${CARGO_TARGET_DIR:-$PWD/app/target}}"
stamp="$target/.helm-seed-warm"
key="$({ cat app/Cargo.lock; (cd app && rustc -V); } | shasum -a 256 | cut -c1-64)"
if [ "${1:-}" != --force ] && [ "$(cat "$stamp" 2>/dev/null)" = "$key" ]; then
	echo "app:seed: $target is warm for this Cargo.lock"
	exit 0
fi
start=$SECONDS
bash scripts/gate.sh bash scripts/cargo.sh node scripts/cargo-prune.ts "$target"
printf '%s\n' "$key" >"$stamp"
echo "app:seed: warmed $target in $((SECONDS - start))s"
