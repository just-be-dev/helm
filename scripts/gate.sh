#!/usr/bin/env bash
# `bash scripts/gate.sh <command…>`: run a heavy check step (the TS checks, app:check, app:build…)
# behind one machine-wide gate, at nice 5 so the user's own apps stay responsive.
#
# At most $HELM_CHECK_JOBS (default 3; 0 turns the gate off) gated commands run at once on this
# machine; the others print "waiting for a check slot (N busy)" once and queue, then say how long
# they waited. The slots are flock()s on ~/.cache/helm/check-slots/<n> held by a perl parent, so a
# killed job frees its slot. The command runs with HELM_CHECK_SLOT set: nested gated calls
# (check:all -> check, check:all -> app:check) reuse the slot instead of taking another, and
# scripts/cargo.sh skips its own cargo gate inside a check slot, so nothing waits on itself.
set -euo pipefail
jobs="${HELM_CHECK_JOBS:-3}"
if [ -n "${HELM_CHECK_SLOT:-}" ] || [ "$jobs" = 0 ]; then exec "$@"; fi
slots="$HOME/.cache/helm/check-slots"
mkdir -p "$slots"
exec perl -MFcntl=:flock -e '
	my ($dir, $n, @cmd) = @ARGV;
	my ($fh, $slot, $said, $t0) = (undef, undef, 0, time);
	while (1) {
		for my $i (0 .. $n - 1) {
			open(my $f, ">>", "$dir/$i") or die "gate.sh: $dir/$i: $!\n";
			if (flock($f, LOCK_EX | LOCK_NB)) { ($fh, $slot) = ($f, $i); last }
			close $f;
		}
		last if defined $fh;
		print STDERR "gate.sh: waiting for a check slot ($n busy; HELM_CHECK_JOBS=$n)\n" unless $said++;
		sleep 1;
	}
	printf STDERR "gate.sh: got check slot %d after %ds\n", $slot, time - $t0 if $said;
	$ENV{HELM_CHECK_SLOT} = $slot;
	setpriority(0, 0, 5) if getpriority(0, 0) < 5;
	# The lock fd is close-on-exec, so only this perl holds it (not a daemon the command starts).
	my $rc = system { $cmd[0] } @cmd;
	die "gate.sh: $cmd[0]: $!\n" if $rc == -1;
	exit($? & 127 ? 128 + ($? & 127) : $? >> 8);
' "$slots" "$jobs" "$@"
