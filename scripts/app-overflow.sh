#!/usr/bin/env bash
# `mise run app:overflow [<scene>…] [--accept]` (behind scripts/gate.sh): lays out every sample scene of the Blood app at
# 720x480 (the smallest the window gets: LEAST in blood/main.blood), 1180x760 and 1400x900, and fails when something ends
# right of what holds it (`helm-app --overflow`, blood/view/overflow.blood) that blood/overflow.known doesn't have.
#
# overflow.known has what may, a line per scene, size, kind and place (digits are #), under a comment that says why.
# `--accept` takes out what no longer overflows and adds what is new at the end, for you to give a reason: look at the
# pictures (blood/out/ov) first.
set -euo pipefail
cd "$(dirname "$0")/../blood"
bin=./out/release/helm-app known=overflow.known accept="" scenes=() sizes="720x480 1180x760 1400x900"
for a in "$@"; do
	case "$a" in
		--accept) accept=1 ;;
		-h | --help) sed -n 2,8p "../scripts/$(basename "$0")" | sed 's/^# \{0,1\}//'; exit 0 ;;
		-*) echo "app:overflow: no option $a" >&2; exit 2 ;;
		*) scenes+=("$a") ;;
	esac
done
every=""
if [ ${#scenes[@]} -eq 0 ]; then
	every=1
	while read -r s _; do scenes+=("$s"); done < <($bin --list-scenes)
	[ ${#scenes[@]} -gt 0 ] || { echo 'no scenes listed' >&2; exit 1; }
fi
[ -z "$accept" ] || [ -n "$every" ] || { echo "app:overflow: --accept takes every scene" >&2; exit 2; }
rm -rf out/ov
mkdir -p out/ov
look() {
	local at="out/ov/$2-$3" code=0
	"$1" --scene "$2" --size "$3" --overflow --headless-render "$at.png" </dev/null >"$at.log" 2>&1 || code=$?
	# 1 with no line of overflow is an app that failed.
	if [ ! -s "$at.png" ] || { [ $code -ne 0 ] && ! grep -q '^overflow: ' "$at.log"; }; then
		echo "app:overflow: $2 at $3 failed ($code):" >&2; tail -3 "$at.log" >&2; exit 1
	fi
}
export -f look
for z in $sizes; do for s in "${scenes[@]}"; do printf '%s %s %s\n' "$bin" "$s" "$z"; done; done |
	xargs -P 4 -L 1 bash -c 'look "$@"' look
# "<scene> <size> <kind> <place>", a tab, "<scene> <size>: <the app's line>".
found=out/ov/found
for z in $sizes; do for s in "${scenes[@]}"; do
	sed -n "s/^overflow: /$s $z: /p" "out/ov/$s-$z.log"
done; done | perl -ne 'chomp; my ($at, $kind, $place) = /^(\S+ \S+): (\S+) .*, in (.*)$/ or next; $place =~ s/\d+/#/g; print "$at $kind $place\t$_\n"' >"$found"
if [ -n "$accept" ]; then
	cut -f1 "$found" | LC_ALL=C sort -u >out/ov/now
	perl -e 'my ($known, $now) = @ARGV; open my $n, "<", $now or die "$!\n"; my %n = map { chomp; ($_ => 1) } <$n>;
		if (open my $k, "<", $known) { while (<$k>) { chomp; print "$_\n" if !/\S/ || /^#/ || delete $n{$_} } }
		print "$_\n" for sort keys %n' "$known" out/ov/now >out/ov/known
	mv out/ov/known "$known"
	echo "wrote blood/$known: $(grep -c '^[^#]' "$known" || true) places"
	exit 0
fi
new=$(perl -e 'my %k; open my $f, "<", shift or die "$!\n"; while (<$f>) { chomp; $k{$_} = 1 } while (<>) { my ($at, $line) = split /\t/, $_, 2; print $line unless $k{$at} }' "$known" "$found")
if [ -n "$new" ]; then
	echo "$new"
	echo "app:overflow: $(echo "$new" | wc -l | tr -d ' ') new; the pictures are in blood/out/ov" >&2
	exit 1
fi
if [ -n "$every" ]; then
	gone=$(cut -f1 "$found" | LC_ALL=C sort -u | LC_ALL=C comm -13 - <(sed '/^#/d;/^$/d' "$known" | LC_ALL=C sort -u) | wc -l | tr -d ' ')
	[ "$gone" = 0 ] || echo "app:overflow: $gone known places no longer overflow; --accept takes them out"
fi
echo "app:overflow: nothing new in ${#scenes[@]} scenes"
