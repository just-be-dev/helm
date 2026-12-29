#!/bin/sh
# Builds the Blood app in release mode and packs it. Signed for this machine only (ad hoc).
#
# `mise run blood:bundle` makes `blood/out/Helm Blood.app`, to try a build: it has a name and a bundle id of its own, so
# it sits beside the installed Helm.app and never replaces, stops or restarts it, nor helmd.
#
# `--helm` (scripts/blood-install.sh) makes the app that gets installed as Helm.app, in `blood/out/helm-app-bundle`. It
# has the Rust app's name, id and icon, so macOS keeps its Dock entry and permissions, and its executable's name, so the
# installer finds the running app whichever of the two it is. The folder has no `.app`, so macOS doesn't take it for a
# second Helm.
#
# The app keeps the path of this checkout, for the `helm` command and for "Start helmd", and its commit, for crash reports.
#
#   --no-build   pack what blood/out/release holds
set -eu
root=$(cd "$(dirname "$0")/.." && pwd)
out="$root/blood/out"
app="$out/Helm Blood.app" name="Helm Blood" id=dev.just-be.helm-blood exe=helm-blood
build=1
for arg in "$@"; do
	case "$arg" in
	--helm) app="$out/helm-app-bundle" name=Helm id=dev.just-be.helm exe=helm-app ;;
	--no-build) build= ;;
	*) echo "blood-bundle: unknown option $arg" >&2; exit 2 ;;
	esac
done

[ "$(uname -s)" = Darwin ] || { echo "blood-bundle: a Mac app is built on a Mac" >&2; exit 1; }

mkdir -p "$out/release"
if [ -n "$build" ]; then
	export MACOSX_DEPLOYMENT_TARGET="${MACOSX_DEPLOYMENT_TARGET:-15.0}"
	(cd "$root/blood" && blood pkg fetch && blood build helm.main --release -o out/release/helm-blood && blood build helm.host.main --release -o out/release/helm-pty-host)
fi

# Packed beside the last one, which may be open: a running app's files are never written over.
tmp=$(mktemp -d "$out/.bundle.XXXXXX")
trap 'rm -rf "$tmp"' EXIT
new="$tmp/$(basename "$app")"
files="$new/Contents/Resources"
mkdir -p "$new/Contents/MacOS" "$files/sample" "$files/sounds"
cp "$out/release/helm-blood" "$new/Contents/MacOS/$exe"
cp "$out/release/helm-pty-host" "$new/Contents/MacOS/"
chmod 755 "$new/Contents/MacOS/$exe" "$new/Contents/MacOS/helm-pty-host"
cp -R "$root/blood/fonts" "$files/"
cp "$root"/blood/sample/*.json "$root"/blood/sample/*.md "$root"/blood/sample/*.command "$root"/blood/sample/*.svg "$files/sample/"
cp "$root"/app/assets/sounds/*.wav "$files/sounds/"
cp "$root/app/assets/Helm.icns" "$files/Helm.icns"
printf '%s\n' "$root" > "$files/checkout"
printf '%s\n' "$id" > "$files/id"
git -C "$root" rev-parse --short=7 HEAD > "$files/commit" 2>/dev/null || true

cat > "$new/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>CFBundleDevelopmentRegion</key><string>en</string>
	<key>CFBundleDisplayName</key><string>$name</string>
	<key>CFBundleExecutable</key><string>$exe</string>
	<key>CFBundleIconFile</key><string>Helm</string>
	<key>CFBundleIdentifier</key><string>$id</string>
	<key>CFBundleInfoDictionaryVersion</key><string>6.0</string>
	<key>CFBundleName</key><string>$name</string>
	<key>CFBundlePackageType</key><string>APPL</string>
	<key>CFBundleShortVersionString</key><string>0.1.0</string>
	<key>CFBundleVersion</key><string>1</string>
	<key>LSApplicationCategoryType</key><string>public.app-category.developer-tools</string>
	<key>LSMinimumSystemVersion</key><string>${MACOSX_DEPLOYMENT_TARGET:-15.0}</string>
	<key>NSHighResolutionCapable</key><true/>
	<key>NSSupportsAutomaticGraphicsSwitching</key><true/>
</dict>
</plist>
PLIST
plutil -lint -s "$new/Contents/Info.plist"

codesign --force --sign - --identifier "$id.pty-host" "$new/Contents/MacOS/helm-pty-host"
codesign --force --sign - --identifier "$id" "$new"
codesign --verify --deep --strict "$new"

rm -rf "$app"
mv "$new" "$app"
echo "packed $app"
if pgrep -f "$app/Contents/MacOS/$exe" >/dev/null; then echo "Helm Blood is open: it changes to this build by itself, once nothing is being typed or sent"; fi
