#!/usr/bin/env bash
# `mise run app:overflow` (runs in app/, behind scripts/gate.sh).
set -euo pipefail
mkdir -p target/ov
fail=0
scenes=$(./target/release/helm-app --list-scenes | cut -d' ' -f1)
[ -n "$scenes" ] || { echo 'no scenes listed' >&2; exit 1; }
for scene in $scenes; do
  for size in 520x800 1400x900; do
    ./target/release/helm-app --scene "$scene" --size "$size" --tree "target/ov/$scene-$size.json" >/dev/null 2>&1
    python3 scripts/overflow.py "$scene" "$size" "target/ov/$scene-$size.json" || fail=1
  done
done
exit $fail
