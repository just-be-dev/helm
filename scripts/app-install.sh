#!/usr/bin/env bash
# `mise run app:install`: Rune's installer, plus recovery from a launch macOS never finished.
#   app-install.sh <app bundle> <exe name> <installer> [installer args...]
#
# LaunchServices starts an app suspended, then resumes it. When it fails in between, the process stays
# stopped before its first instruction. It cannot answer a quit request, so the installer's rollback
# (and every later install) ends in "app pid N declined quit", which also hides the launch error and
# leaves no app open. Such a process holds no state: kill it, and try the install once more.
# A Helm that has run is never killed, even a stopped or hung one.
set -euo pipefail

app="$1" exe="$1/Contents/MacOS/$2"
shift 2

# "pid stat" of every process of the installed app (matched as the installer matches them).
instances() {
	ps -axo pid=,stat=,command= | while read -r pid stat cmd; do
		case "$cmd" in "$exe" | "$exe "*) echo "$pid $stat" ;; esac
	done
}

# Stopped, with nothing but the loader's entry point on its only stack.
never_started() { # pid stat
	case "$2" in T*) ;; *) return 1 ;; esac
	local frames
	frames=$(/usr/bin/sample "$1" 1 -mayDie 2>/dev/null | sed -n '/^Call graph:/,/^Total number/p' | grep -E '\(in ' || true)
	[ -n "$frames" ] && ! grep -qv '_dyld_start  *(in dyld)' <<<"$frames"
}

# Kills the never-started ones; succeeds when there was one.
clear_never_started() {
	local found=1 pid stat
	while read -r pid stat; do
		if [ -n "$pid" ] && never_started "$pid" "$stat"; then
			echo "app-install: macOS never finished launching pid $pid (stopped before its first instruction); removing it" >&2
			kill -9 "$pid" 2>/dev/null || true
			for _ in $(seq 50); do
				instances | grep -q "^$pid " || break
				sleep 0.1
			done
			found=0
		fi
	done <<<"$(instances)"
	return "$found"
}

clear_never_started || true
was_open=$(instances)
"$@" && exit 0
status=$?

if clear_never_started; then
	echo "app-install: the new app did not launch; installing once more" >&2
	"$@" && exit 0
	status=$?
	clear_never_started || true
fi

left=$(instances)
if [ -n "$left" ]; then
	echo "app-install: failed; still running (pid state): ${left//$'\n'/, }. Helm never refuses to quit, so one that stays is hung or paused (state T): force quit it, then install again" >&2
elif [ -n "$was_open" ]; then
	echo "app-install: failed; reopening the installed app" >&2
	open "$app" || true
fi
exit "$status"
