#!/usr/bin/env bash
# `mise run app:snap` (runs in app/, behind scripts/gate.sh).
set -euo pipefail
mkdir -p target/snaps
# Scenes, snapshot sizes and which to snap come from the app (`helm-app --list-scenes`, SCENE_DEFS in src/main.rs).
./target/release/helm-app --list-scenes | while read -r scene size snap; do
  [ "$snap" = snap ] || continue
  sizearg=""; [ "$size" = - ] || sizearg="--size $size"
  for theme in dark light; do
    ./target/release/helm-app --scene "$scene" --theme "$theme" $sizearg --settle --snap "target/snaps/$scene-$theme.png" >/dev/null </dev/null
  done
done
ls target/snaps
