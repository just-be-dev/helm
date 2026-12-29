#!/usr/bin/env bash
# Builds the app (release) that draws the pictures: blood/out/release/helm-app. A checkout in $1 is built
# instead of this one (`scripts/review-capture.sh` builds the base of a branch).
set -euo pipefail
cd "${1:-$(dirname "$0")/..}/blood"
mkdir -p out/release
export MACOSX_DEPLOYMENT_TARGET="${MACOSX_DEPLOYMENT_TARGET:-15.0}"
blood pkg fetch >&2
blood build helm.main --release -o out/release/helm-app >&2
