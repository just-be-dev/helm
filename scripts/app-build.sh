#!/usr/bin/env bash
# `mise run app:build` (runs in app/, behind scripts/gate.sh).
set -euo pipefail
bash ../scripts/cargo.sh cargo build --release
# With HELM_CARGO_TARGET_DIR elsewhere, keep this checkout's binary in app/target.
bin="${CARGO_TARGET_DIR:-target}/release/helm-app"
mkdir -p target/release
[ "$bin" -ef target/release/helm-app ] || cp -f "$bin" target/release/helm-app
