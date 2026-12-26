#!/bin/sh
# `mise run blood:bundle`: builds the Blood app in release mode and packs it as `blood/out/Helm Blood.app`.
#
# It has a name and a bundle id of its own, so it sits beside the Rust app (~/Applications/Helm.app,
# dev.just-be.helm) and never replaces, stops or restarts it, nor helmd. Signed for this machine only (ad hoc).
# The app keeps the path of this checkout, for the `helm` command and for "Start helmd", and its commit, for crash reports.
#
#   --no-build   pack what blood/out/release holds
set -eu
root=$(cd "$(dirname "$0")/.." && pwd)
out="$root/blood/out"
app="$out/Helm Blood.app"
id=dev.just-be.helm-blood

[ "$(uname -s)" = Darwin ] || { echo "blood-bundle: a Mac app is built on a Mac" >&2; exit 1; }

mkdir -p "$out/release"
if [ "${1:-}" != --no-build ]; then
	export MACOSX_DEPLOYMENT_TARGET="${MACOSX_DEPLOYMENT_TARGET:-15.0}"
	(cd "$root/blood" && blood pkg fetch && blood build helm.main --release -o out/release/helm-blood && blood build helm.host.main --release -o out/release/helm-pty-host)
fi

# Packed beside the last one, which may be open: a running app's files are never written over.
tmp=$(mktemp -d "$out/.bundle.XXXXXX")
trap 'rm -rf "$tmp"' EXIT
new="$tmp/Helm Blood.app"
files="$new/Contents/Resources"
mkdir -p "$new/Contents/MacOS" "$files/sample" "$files/sounds"
cp "$out/release/helm-blood" "$out/release/helm-pty-host" "$new/Contents/MacOS/"
chmod 755 "$new/Contents/MacOS/helm-blood" "$new/Contents/MacOS/helm-pty-host"
cp -R "$root/blood/fonts" "$files/"
cp "$root"/blood/sample/*.json "$root"/blood/sample/*.md "$root"/blood/sample/*.command "$root"/blood/sample/*.svg "$files/sample/"
cp "$root"/app/assets/sounds/*.wav "$files/sounds/"
cp "$root/app/assets/Helm.icns" "$files/Helm.icns"
printf '%s\n' "$root" > "$files/checkout"
git -C "$root" rev-parse --short=7 HEAD > "$files/commit" 2>/dev/null || true

cat > "$new/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>CFBundleDevelopmentRegion</key><string>en</string>
	<key>CFBundleDisplayName</key><string>Helm Blood</string>
	<key>CFBundleExecutable</key><string>helm-blood</string>
	<key>CFBundleIconFile</key><string>Helm</string>
	<key>CFBundleIdentifier</key><string>$id</string>
	<key>CFBundleInfoDictionaryVersion</key><string>6.0</string>
	<key>CFBundleName</key><string>Helm Blood</string>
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
if pgrep -f "$app/Contents/MacOS/helm-blood" >/dev/null; then echo "Helm Blood is open: it changes to this build by itself, once nothing is being typed or sent"; fi
