#!/usr/bin/env bash
# `mise run review:capture <scene>… [--base <ref>] [--theme dark|light|both]`: before/after
# screenshots of app scenes for a review guide's `:::gallery side-by-side` block.
#
# Renders each scene with the app built at HEAD (this checkout, `mise run app:build` first) into
# .review-assets/after/<scene>-<theme>.png, and with the app built at the base (merge-base of
# HEAD and --base, default main) into .review-assets/before/. A scene the base does not have
# (new on the branch) gets no before: it is listed, and the guide writes `none` there. Prints the
# gallery lines to paste. .review-assets/ is not committed; helmd copies the images into the
# review at submit.
#
# The base build is shared by every checkout on the machine, in $HELM_REVIEW_BASE_DIR (default
# ~/.cache/helm/review-base): one Cargo target (target/, seeded once by cargo.sh with an APFS
# clone of the main checkout's, so dependencies never rebuild) and a temporary detached worktree
# (src/) at a fixed path, so Cargo's fingerprints keep matching and each run overwrites the last
# build instead of adding one. A lock there serializes captures; the worktree is removed and
# pruned when the capture ends, however it ends.
set -euo pipefail
here="$(cd "$(dirname "$0")/.." && pwd)"
cd "$here"
shared="${HELM_REVIEW_BASE_DIR:-$HOME/.cache/helm/review-base}"

# One capture at a time on the machine: rerun this script under a flock() held by a perl parent
# (a killed capture frees it).
if [ -z "${HELM_REVIEW_CAPTURE_LOCKED:-}" ]; then
	mkdir -p "$shared"
	export HELM_REVIEW_CAPTURE_LOCKED=1
	exec perl -MFcntl=:flock -e '
		open(my $f, ">>", shift) or die "review:capture: lock: $!\n";
		if (!flock($f, LOCK_EX | LOCK_NB)) { print STDERR "review:capture: waiting for another capture\n"; flock($f, LOCK_EX) or die; }
		system(@ARGV); exit($? == -1 ? 1 : ($? & 127) ? 128 + ($? & 127) : $? >> 8);
	' "$shared/lock" bash "$0" "$@"
fi
base_ref=main theme=dark scenes=()
while [ $# -gt 0 ]; do
	case "$1" in
		--base) base_ref="$2"; shift 2 ;;
		--theme) theme="$2"; shift 2 ;;
		-h | --help) sed -n 2,20p "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
		*) scenes+=("$1"); shift ;;
	esac
done
[ ${#scenes[@]} -gt 0 ] || { echo "usage: mise run review:capture <scene>… [--base <ref>] [--theme dark|light|both]" >&2; exit 2; }
case "$theme" in both) themes=(dark light) ;; dark | light) themes=("$theme") ;; *) echo "--theme: dark, light or both" >&2; exit 2 ;; esac

base="$(git merge-base HEAD "$base_ref")"
out="$here/.review-assets"
mkdir -p "$out/before" "$out/after"

# One scene's shots with `bin`; prints nothing for a scene `bin` does not know.
snap() {
	local bin="$1" dir="$2" scene="$3" line size sizearg
	line="$("$bin" --list-scenes | awk -v s="$scene" '$1 == s')" || true
	[ -n "$line" ] || return 1
	size="$(echo "$line" | awk '{print $2}')"
	sizearg=""; [ "$size" = - ] || sizearg="--size $size"
	for t in "${themes[@]}"; do
		# shellcheck disable=SC2086
		"$bin" --scene "$scene" --theme "$t" $sizearg --settle --snap "$dir/$scene-$t.png" >/dev/null </dev/null
	done
}

# After: this checkout's release build.
after_bin="$here/app/target/release/helm-app"
[ -x "$after_bin" ] || { echo "review:capture: build the app first (mise run app:build)" >&2; exit 1; }
for s in "${scenes[@]}"; do
	snap "$after_bin" "$out/after" "$s" || { echo "review:capture: no scene \"$s\" at HEAD (helm-app --list-scenes)" >&2; exit 1; }
done

# Before: the shared target and a fresh worktree at the base (see the top).
wt="$shared/src"
drop_worktree() {
	git -C "$here" worktree remove --force "$wt" >/dev/null 2>&1 || true
	rm -rf "$wt"
	git -C "$here" worktree prune
}
drop_worktree
trap drop_worktree EXIT
git worktree add --quiet --detach "$wt" "$base"
export HELM_CARGO_TARGET_DIR="$shared/target" HELM_CARGO_SEED="$here/app/target"
echo "review:capture: building the app at ${base:0:7} (the base)" >&2
build() { (cd "$wt/app" && bash "$here/scripts/cargo.sh" cargo build --release --quiet); }
# A build cut short can leave dep-info Cargo cannot read: rebuild Helm's crate once from clean.
build || { (cd "$wt/app" && bash "$here/scripts/cargo.sh" cargo clean --release -p helm-app) && build; }
before_bin="$HELM_CARGO_TARGET_DIR/release/helm-app"
missing=()
for s in "${scenes[@]}"; do
	snap "$before_bin" "$out/before" "$s" || missing+=("$s")
done

echo "Captured ${base:0:7}..$(git rev-parse --short HEAD) into .review-assets/ (before/, after/)."
[ ${#missing[@]} -eq 0 ] || echo "No before for ${missing[*]}: new on the branch; write none as its src."
echo "Paste into the overview or a group's why, then write the captions and what to look at:"
for s in "${scenes[@]}"; do
	for t in "${themes[@]}"; do
		echo ""
		echo ":::gallery side-by-side [$s]"
		if [[ " ${missing[*]-} " == *" $s "* ]]; then
			echo "![Before: no $s scene](none \"New on the branch\")"
		else
			echo "![Before: …](before/$s-$t.png \"…\")"
		fi
		echo "![After: …](after/$s-$t.png \"…\")"
		echo ":::"
	done
done
