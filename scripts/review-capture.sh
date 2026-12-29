#!/usr/bin/env bash
# `mise run review:capture <scene>… [--base <ref>] [--theme dark|light|both]`: before/after
# pictures of the app's scenes for a review guide's `:::gallery side-by-side` block.
#
# Draws each scene with the Blood app built at HEAD (this checkout, `mise run blood:release` first)
# into .review-assets/after/<scene>-<theme>.png, and with the app built at the base (merge-base of
# HEAD and --base, default main) into .review-assets/before/, both at HEAD's size for the scene.
# The base is built by the Blood version its own blood/package.blood names; one that is not
# installed is an error that says how to get it. A base from before the Blood app could draw
# pictures is drawn by its Rust app (app/), and the output says so. A scene the base does not have
# gets no before: it is listed, and the guide writes `none` there. Prints the gallery lines to
# paste. .review-assets/ is not committed; helmd copies the images into the review at submit.
#
# The base is built in a temporary detached worktree at a fixed path every checkout on the machine
# shares: src/ in $HELM_REVIEW_BASE_DIR (default ~/.cache/helm/review-base), with target/ beside it
# for a Rust base (one Cargo target, seeded once by cargo.sh). A lock there serializes captures; the
# worktree is removed and pruned when the capture ends, however it ends.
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
		-h | --help) sed -n 2,17p "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
		*) scenes+=("$1"); shift ;;
	esac
done
[ ${#scenes[@]} -gt 0 ] || { echo "usage: mise run review:capture <scene>… [--base <ref>] [--theme dark|light|both]" >&2; exit 2; }
case "$theme" in both) themes=(dark light) ;; dark | light) themes=("$theme") ;; *) echo "--theme: dark, light or both" >&2; exit 2 ;; esac

base="$(git merge-base HEAD "$base_ref")"
out="$here/.review-assets"
mkdir -p "$out/before" "$out/after"

# The pictures of scene $4, $5 large (- is the window's own size), drawn by $2 (blood or rust) into
# $3; fails without a word when that app does not know the scene.
snap() {
	local bin="$1" kind="$2" dir="$3" scene="$4" size="$5" t png args
	for t in "${themes[@]}"; do
		png="$dir/$scene-$t.png" args=()
		rm -f "$png"
		[ "$size" = - ] || args+=(--size "$size")
		if [ "$kind" = rust ]; then
			args+=(--theme "$t" --settle --snap "$png")
		else
			[ "$t" = dark ] || args+=(--light)
			args+=(--headless-render "$png")
		fi
		"$bin" --scene "$scene" "${args[@]}" >/dev/null 2>&1 </dev/null || { rm -f "$png"; return 1; }
		[ -s "$png" ] || return 1
	done
}

# Nothing of an earlier capture may pass for this one's when a build below fails.
for s in "${scenes[@]}"; do rm -f "$out"/{before,after}/"$s"-{dark,light}.png; done

# After: this checkout's release build.
after_bin="$here/blood/out/release/helm-blood"
[ -x "$after_bin" ] || { echo "review:capture: build the app first (mise run blood:release)" >&2; exit 1; }
listed="$("$after_bin" --list-scenes)"
sizes=()
for s in "${scenes[@]}"; do
	size="$(awk -v s="$s" '$1 == s { print $2 }' <<<"$listed")"
	[ -n "$size" ] || { echo "review:capture: no scene \"$s\" at HEAD (blood/out/release/helm-blood --list-scenes)" >&2; exit 1; }
	sizes+=("$size")
	snap "$after_bin" blood "$out/after" "$s" "$size" || { echo "review:capture: scene \"$s\" could not be drawn at HEAD" >&2; exit 1; }
done

# Before: a fresh worktree at the base (see the top).
wt="$shared/src"
drop_worktree() {
	git -C "$here" worktree remove --force "$wt" >/dev/null 2>&1 || true
	rm -rf "$wt"
	git -C "$here" worktree prune
}
drop_worktree
trap drop_worktree EXIT
git worktree add --quiet --detach "$wt" "$base"
if git grep -q -e --headless-render "$base" -- blood/main.blood blood/flags.blood; then
	kind=blood before_bin="$wt/blood/out/release/helm-blood"
	want="$(sed -n 's/^ *toolchain: "\(.*\)".*/\1/p' "$wt/blood/package.blood")"
	echo "review:capture: building the app at ${base:0:7} (the base) with Blood $want" >&2
	bash "$here/scripts/blood-release.sh" "$wt" || { echo "review:capture: the base did not build with Blood $want, so there is no before; the after pictures are in .review-assets/after" >&2; exit 1; }
else
	kind=rust
	export HELM_CARGO_TARGET_DIR="$shared/target" HELM_CARGO_SEED="$here/app/target"
	before_bin="$HELM_CARGO_TARGET_DIR/release/helm-app"
	echo "review:capture: building the Rust app at ${base:0:7}: the base has no Blood app that draws pictures" >&2
	build() { (cd "$wt/app" && bash "$here/scripts/cargo.sh" cargo build --release --quiet); }
	# A build cut short can leave dep-info Cargo cannot read: rebuild Helm's crate once from clean.
	build || { (cd "$wt/app" && bash "$here/scripts/cargo.sh" cargo clean --release -p helm-app) && build; }
fi
missing=()
for i in "${!scenes[@]}"; do
	snap "$before_bin" "$kind" "$out/before" "${scenes[$i]}" "${sizes[$i]}" || missing+=("${scenes[$i]}")
done

echo "Captured ${base:0:7}..$(git rev-parse --short HEAD) into .review-assets/ (before/, after/)."
[ "$kind" = blood ] || echo "The before pictures are the Rust app's and the after ones the Blood app's: type and spacing differ everywhere, so say so in the captions."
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
