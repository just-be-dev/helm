#!/usr/bin/env bash
# `mise run app:check`: rustfmt, then clippy and the unit tests in parallel.
# clippy only type-checks (rmeta) while the tests need full codegen, so the two cannot share
# artifacts; run in one target dir they would also take turns on its lock. clippy gets its own
# target dir ($CARGO_TARGET_DIR/clippy, shared by every checkout like the main one), so both
# build at once and each keeps its incremental cache warm.
set -uo pipefail
cd "$(dirname "$0")/../app"
if command -v sccache >/dev/null 2>&1 && [ -z "${RUSTC_WRAPPER:-}" ]; then export RUSTC_WRAPPER=sccache; fi
cargo fmt --all --check || exit 1
log=$(mktemp -d)
trap 'rm -rf "$log"' EXIT
cargo clippy --workspace --all-targets --target-dir "${CARGO_TARGET_DIR:-target}/clippy" -- -D warnings >"$log/clippy" 2>&1 &
clippy=$!
cargo test --workspace >"$log/test" 2>&1 &
test=$!
wait $clippy; c=$?
wait $test; t=$?
echo "--- cargo clippy (exit $c)"; if [ $c -ne 0 ]; then cat "$log/clippy"; else tail -1 "$log/clippy"; fi
echo "--- cargo test (exit $t)"; if [ $t -ne 0 ]; then cat "$log/test"; else grep -E '^test result' "$log/test"; fi
[ $c -eq 0 ] && [ $t -eq 0 ]
