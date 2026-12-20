#!/usr/bin/env bash
# `bash scripts/cargo.sh <command…>`: run a cargo-heavy command (cargo itself, or app-check.sh)
# with this checkout's own Cargo target dir, seeded once, and behind a machine-wide gate.
#
# Target dir. Each checkout builds into its own target ($CARGO_TARGET_DIR, which mise sets to
# app/target; HELM_CARGO_TARGET_DIR overrides it), so parallel worktrees never wait on one
# shared target's file lock. A target not yet set up (no .helm-seeded) is seeded with an APFS clone
# (`cp -c`, copy-on-write: seconds, no extra disk until files change) of a warm one: the main
# checkout's app/target once it was set up this way, else the old shared ~/.cache/helm/cargo-target, else $HELM_CARGO_SEED.
# Cargo reuses every registry and git dependency from the clone and rebuilds only Helm's crates.
#
# Gate. At most $HELM_CARGO_JOBS (default 2) gated commands run at once on this machine; the
# others print "waiting for a cargo slot" and queue. The slots are flock()s on
# ~/.cache/helm/cargo-slots/<n> held by a perl parent, so a killed job frees its slot. Nested
# calls (app:snap -> app:build) reuse the slot they already hold (HELM_CARGO_SLOT).
set -euo pipefail
here="$(cd "$(dirname "$0")/.." && pwd)"
target="${HELM_CARGO_TARGET_DIR:-${CARGO_TARGET_DIR:-$here/app/target}}"
export CARGO_TARGET_DIR="$target"

# Thread worktrees build once or twice, so incremental compilation only costs disk (~0.7 GB of
# helm-app/helm-vt cache per worktree). Turn it off there; the main checkout keeps it for the dev
# loop and app:seed. Only workspace crates are incremental, so the seeded dependency units (and
# their fingerprints) are unaffected. An explicit CARGO_INCREMENTAL wins.
if [ -z "${CARGO_INCREMENTAL:-}" ] && [ "$(git -C "$here" rev-parse --path-format=absolute --git-dir 2>/dev/null)" != "$(git -C "$here" rev-parse --path-format=absolute --git-common-dir 2>/dev/null)" ]; then
	export CARGO_INCREMENTAL=0
fi

# .helm-seeded marks a target this script set up (rust-analyzer may have made a cold debug/ first).
if [ ! -e "$target/.helm-seeded" ] && [ "${HELM_CARGO_NO_SEED:-}" != 1 ]; then
	main="$(git -C "$here" rev-parse --path-format=absolute --git-common-dir 2>/dev/null || true)"
	main="${main%/.git}"
	for seed in ${HELM_CARGO_SEED:-} "$main/app/target" "$HOME/.cache/helm/cargo-target"; do
		[ -d "$seed/debug" ] || continue
		[ "$seed" -ef "$target" ] && continue
		# The main checkout's target is a seed once cargo.sh warmed it; the old shared one always is.
		[ "$seed" = "$main/app/target" ] && [ ! -e "$seed/.helm-seeded" ] && continue
		echo "cargo.sh: seeding $target from $seed (APFS clone)" >&2
		mkdir -p "$target"
		start=$SECONDS
		# -c: clonefile(2), copy-on-write; merges into what is there. -p keeps mtimes, which
		# cargo's fingerprints compare.
		for d in debug release clippy; do
			[ -d "$seed/$d" ] || continue
			cp -c -R -p "$seed/$d" "$target/" 2>/dev/null || cp -R -p "$seed/$d" "$target/"
		done
		# Incremental caches are useless when incremental is off: drop the cloned ones.
		[ "${CARGO_INCREMENTAL:-}" = 0 ] && rm -rf "$target"/debug/incremental "$target"/clippy/debug/incremental "$target"/release/incremental
		echo "cargo.sh: seeded in $((SECONDS - start))s" >&2
		break
	done
	mkdir -p "$target" && touch "$target/.helm-seeded"
fi

# Clippy's dependency units into debug/. app-check.sh runs clippy in $target/clippy, so debug/
# holds only full builds (rlibs). But a bare `cargo clippy` in app/ (pi-lens runs one after every
# .rs edit, with no CARGO_TARGET_DIR) uses debug/ and needs check-mode units (rmeta) of every
# dependency: in a fresh worktree it compiled all ~240 of them (6 min) and held debug/'s lock, so
# app:check's `cargo test` waited behind it. Unit file names carry their hash, so clippy's units
# are cloned in beside the build units; units both dirs have (build scripts, proc macros) keep
# debug/'s copy. The cloned files get one mtime, now: cargo treats a unit as stale when a
# dependency's files are newer than its own, and debug/'s shared units are usually newer than
# clippy's. Helm's own crates are left out (a fresh mtime would hide source edits; they rebuild
# anyway). Runs again when clippy/ gains units; this checkout's clones (helmd's worktree seeding)
# inherit the result.
merge_clippy_units() {
	local src="$target/clippy/debug" dst="$target/debug" stamp="$target/.helm-clippy-merged"
	[ -d "$src/.fingerprint" ] && [ -d "$dst/.fingerprint" ] || return 0
	[ "$stamp" -nt "$src/.fingerprint" ] && [ "$stamp" -nt "$src/deps" ] && return 0
	local st d n start=$SECONDS count=0
	st="$(mktemp -d "$target/.helm-merge.XXXXXX")" || return 0
	for d in .fingerprint build deps; do
		[ -d "$src/$d" ] || continue
		mkdir -p "$st/$d" "$dst/$d"
		for n in $(ls -A "$src/$d"); do
			case "$n" in helm-app-* | helm_app-* | helm-vt-* | helm_vt-* | libhelm_app-* | libhelm_vt-*) continue ;; esac
			[ -e "$dst/$d/$n" ] || printf '%s\0' "$n"
		done | (cd "$src/$d" && xargs -0 sh -c '[ $# -eq 0 ] || cp -c -R -p "$@" "$0" 2>/dev/null || cp -R -p "$@" "$0"' "$st/$d")
		count=$((count + $(ls -A "$st/$d" | wc -l)))
	done
	touch "$st/.now"
	find "$st" -exec touch -h -r "$st/.now" {} +
	for d in .fingerprint build deps; do
		[ -d "$st/$d" ] || continue
		(cd "$st/$d" && ls -A | tr '\n' '\0' | xargs -0 sh -c '[ $# -eq 0 ] || mv -n "$@" "$0"' "$dst/$d")
	done
	rm -rf "$st"
	touch "$stamp"
	[ "$count" -gt 0 ] && echo "cargo.sh: cloned $count clippy units into $dst in $((SECONDS - start))s" >&2
	return 0
}
if [ "${HELM_CARGO_NO_SEED:-}" != 1 ]; then merge_clippy_units || true; fi

# Inside a check slot (scripts/gate.sh), that slot is the gate.
if [ -n "${HELM_CARGO_SLOT:-}" ] || [ -n "${HELM_CHECK_SLOT:-}" ] || [ "${HELM_CARGO_JOBS:-2}" = 0 ]; then exec "$@"; fi
slots="$HOME/.cache/helm/cargo-slots"
mkdir -p "$slots"
exec perl -MFcntl=:flock -e '
	my ($dir, $n, @cmd) = @ARGV;
	my ($fh, $slot, $said, $t0) = (undef, undef, 0, time);
	while (1) {
		for my $i (0 .. $n - 1) {
			open(my $f, ">>", "$dir/$i") or die "cargo.sh: $dir/$i: $!\n";
			if (flock($f, LOCK_EX | LOCK_NB)) { ($fh, $slot) = ($f, $i); last }
			close $f;
		}
		last if defined $fh;
		print STDERR "cargo.sh: waiting for a cargo slot ($n busy; HELM_CARGO_JOBS=$n)\n" unless $said++;
		sleep 1;
	}
	printf STDERR "cargo.sh: got cargo slot %d after %ds\n", $slot, time - $t0 if $said;
	$ENV{HELM_CARGO_SLOT} = $slot;
	# The lock fd is close-on-exec, so only this perl holds it (not a daemon the command starts).
	my $rc = system { $cmd[0] } @cmd;
	die "cargo.sh: $cmd[0]: $!\n" if $rc == -1;
	exit($? & 127 ? 128 + ($? & 127) : $? >> 8);
' "$slots" "${HELM_CARGO_JOBS:-2}" "$@"
