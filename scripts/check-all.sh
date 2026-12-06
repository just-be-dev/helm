#!/usr/bin/env bash
# `mise run check:all [--app|--no-app]`: the TS half (`mise run check`) and the Rust half
# (`mise run app:check`) in parallel. The Rust half runs only when something it reads changed
# against main (committed, staged, unstaged or untracked): app/, src/protocol/, the generated
# schema, the Rust generator, or the toolchain pins. --app forces it, --no-app skips it.
set -uo pipefail
cd "$(dirname "$0")/.."
mode=auto
for a in "$@"; do
	case "$a" in
	--app) mode=on ;;
	--no-app) mode=off ;;
	*) echo "usage: mise run check:all [--app|--no-app]" >&2; exit 2 ;;
	esac
done
rust_paths=(app src/protocol docs/protocol.schema.json scripts/protocol-rust scripts/app-check.sh mise.toml)
if [ "$mode" = auto ]; then
	mode=off
	base=$(git merge-base HEAD main 2>/dev/null || echo "")
	if [ -z "$base" ]; then mode=on
	elif [ -n "$(git diff --name-only "$base" -- "${rust_paths[@]}")$(git ls-files --others --exclude-standard -- "${rust_paths[@]}")" ]; then mode=on
	fi
	[ "$mode" = off ] && echo "check:all: nothing under ${rust_paths[*]} changed against main; skipping app:check (--app forces it)"
fi
log=$(mktemp -d)
trap 'rm -rf "$log"' EXIT
start=$SECONDS
mise run check >"$log/ts" 2>&1 &
ts=$!
if [ "$mode" = on ]; then mise run app:check >"$log/app" 2>&1 & app=$!; fi
wait $ts; t=$?
echo "=== check (TS) exit $t, ${SECONDS}s"; if [ $t -ne 0 ]; then cat "$log/ts"; else tail -5 "$log/ts"; fi
a=0
if [ "$mode" = on ]; then
	wait $app; a=$?
	echo "=== app:check exit $a, $((SECONDS - start))s"; if [ $a -ne 0 ]; then cat "$log/app"; else tail -5 "$log/app"; fi
fi
[ $t -eq 0 ] && [ $a -eq 0 ]
