#!/usr/bin/env bash
# `bash scripts/cargo.sh <command…>`: run a cargo command on sidecar/ with this checkout's own target dir
# (sidecar/target; HELM_CARGO_TARGET_DIR overrides it), behind a machine-wide gate.
#
# Gate. At most $HELM_CARGO_JOBS (default 2) gated commands run at once on this machine; the
# others print "waiting for a cargo slot" and queue. The slots are flock()s on
# ~/.cache/helm/cargo-slots/<n> held by a perl parent, so a killed job frees its slot. Nested
# calls reuse the slot they already hold (HELM_CARGO_SLOT).
set -euo pipefail
here="$(cd "$(dirname "$0")/.." && pwd)"
export CARGO_TARGET_DIR="${HELM_CARGO_TARGET_DIR:-$here/sidecar/target}"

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
