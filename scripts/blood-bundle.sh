#!/bin/sh
# Builds the app (blood/) in release mode and packs it in `blood/out/.helm-app-bundle`, signed for this machine only (ad
# hoc). `scripts/blood-install.sh` installs that as ~/Applications/Helm.app. The folder has no `.app` and starts with a
# dot, so neither Launch Services nor Spotlight takes it for a second Helm.
#
# The app keeps the path of this checkout, for the `helm` command and for "Start helmd", and its commit, for crash reports.
#
#   --no-build   pack what blood/out/release holds
set -eu
root=$(cd "$(dirname "$0")/.." && pwd)
out="$root/blood/out"
app="$out/.helm-app-bundle" name=Helm id=dev.just-be.helm exe=helm-app
build=1
for arg in "$@"; do
	case "$arg" in
	--no-build) build= ;;
	*) echo "blood-bundle: unknown option $arg" >&2; exit 2 ;;
	esac
done

[ "$(uname -s)" = Darwin ] || { echo "blood-bundle: a Mac app is built on a Mac" >&2; exit 1; }

mkdir -p "$out/release"
# What earlier versions of this script packed there, a trial app among them.
rm -rf "$out"/*.app "$out/helm-app-bundle"
if [ -n "$build" ]; then
	export MACOSX_DEPLOYMENT_TARGET="${MACOSX_DEPLOYMENT_TARGET:-15.0}"
	(cd "$root/blood" && blood pkg fetch && blood build helm.main --release -o out/release/helm-app && blood build helm.host.main --release -o out/release/helm-pty-host)
fi

# Packed beside the last one, which may be open: a running app's files are never written over.
tmp=$(mktemp -d "$out/.bundle.XXXXXX")
trap 'rm -rf "$tmp"' EXIT
new="$tmp/$(basename "$app")"
files="$new/Contents/Resources"
mkdir -p "$new/Contents/MacOS" "$files/sample" "$files/sounds"
cp "$out/release/helm-app" "$new/Contents/MacOS/$exe"
cp "$out/release/helm-pty-host" "$new/Contents/MacOS/"
chmod 755 "$new/Contents/MacOS/$exe" "$new/Contents/MacOS/helm-pty-host"
cp -R "$root/blood/fonts" "$files/"
cp "$root"/blood/sample/*.json "$root"/blood/sample/*.md "$root"/blood/sample/*.command "$root"/blood/sample/*.svg "$files/sample/"
cp "$root"/blood/sounds/*.wav "$files/sounds/"
cp "$root/blood/Helm.icns" "$files/Helm.icns"
printf '%s\n' "$root" > "$files/checkout"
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
