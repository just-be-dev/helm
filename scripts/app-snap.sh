#!/usr/bin/env bash
# `mise run app:snap [<scene>…] [--theme dark|light|both] [--size WxH]` (behind scripts/gate.sh): pictures of the Blood
# app's sample scenes, without a window or helmd, in blood/out/snaps/<scene>-<theme>.png, two pixels a point.
#
# Without a scene: first app:overflow, then all of them, dark and light, each at its own size (`helm-blood --list-scenes`, helm.sample.SIZES).
set -euo pipefail
cd "$(dirname "$0")/../blood"
bin=./out/release/helm-blood
themes="dark light" size=- scenes=()
while [ $# -gt 0 ]; do
	case "$1" in
		--theme) case "${2:-}" in both) ;; dark | light) themes="$2" ;; *) echo "--theme: dark, light or both" >&2; exit 2 ;; esac; shift 2 ;;
		--size) size="${2:?--size: WxH}"; shift 2 ;;
		-h | --help) sed -n 2,5p "../scripts/$(basename "$0")" | sed 's/^# \{0,1\}//'; exit 0 ;;
		-*) echo "app:snap: no option $1" >&2; exit 2 ;;
		*) scenes+=("$1"); shift ;;
	esac
done
all=$($bin --list-scenes | cut -d' ' -f1)
[ -n "$all" ] || { echo 'no scenes listed' >&2; exit 1; }
if [ ${#scenes[@]} -eq 0 ]; then
	while read -r s; do scenes+=("$s"); done <<<"$all"
	bash ../scripts/app-overflow.sh
	# All of them: none of a scene that is gone stays behind.
	rm -rf out/snaps
fi
mkdir -p out/snaps
draw() {
	local file="out/snaps/$2-$3.png" args=()
	[ "$3" = dark ] || args+=(--light)
	[ "$4" = - ] || args+=(--size "$4")
	rm -f "$file"
	"$1" --scene "$2" ${args[@]+"${args[@]}"} --headless-render "$file" </dev/null >/dev/null || true
	[ -s "$file" ] || { echo "app:snap: no picture of $2 ($3)" >&2; exit 1; }
}
export -f draw
for s in "${scenes[@]}"; do for t in $themes; do printf '%s %s %s %s\n' "$bin" "$s" "$t" "$size"; done; done |
	xargs -P 4 -L 1 bash -c 'draw "$@"' draw
echo "blood/out/snaps: $(ls out/snaps | wc -l | tr -d ' ') pictures"
