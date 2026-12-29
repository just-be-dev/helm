#!/usr/bin/env bash
# Builds the Blood app (release) that draws the pictures: blood/out/release/helm-blood. A checkout in $1 is built
# instead of this one (`scripts/review-capture.sh` builds the base of a branch).
set -euo pipefail
[ "$(uname -s)" = Darwin ] || { echo "The pictures are drawn on a Mac: on Linux the Blood app builds only inside a checkout of Blood (scripts/blood-linux.sh)." >&2; exit 1; }
cd "${1:-$(dirname "$0")/..}/blood"
mkdir -p out/release
export MACOSX_DEPLOYMENT_TARGET="${MACOSX_DEPLOYMENT_TARGET:-15.0}"
blood pkg fetch >&2
blood build helm.main --release -o out/release/helm-blood >&2
