#!/bin/bash
# Builds "Screening Host.app" (Apple silicon + Intel) with the phone app's files inside.
# Needs Xcode or the Command Line Tools. Run from anywhere: macapp/build-app.sh
set -euo pipefail
cd "$(dirname "$0")"
ARCHS=(--arch arm64 --arch x86_64)
swift build -c release "${ARCHS[@]}"
BIN="$(swift build -c release "${ARCHS[@]}" --show-bin-path)/ScreeningHost"

APP="build/Screening Host.app"
rm -rf build
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources/web"
cp "$BIN" "$APP/Contents/MacOS/ScreeningHost"
cp Info.plist "$APP/Contents/Info.plist"
if [ -n "${BUILD_NUMBER:-}" ]; then
  /usr/libexec/PlistBuddy -c "Set :CFBundleVersion $BUILD_NUMBER" "$APP/Contents/Info.plist"
fi

# The phone app, served to the phones over the wifi (no camera there: the TC comes from the Mac).
WEB="$APP/Contents/Resources/web"
for f in index.html app.js tc.js i18n.js clean.js seance.js manifest.webmanifest keepawake.mp4; do cp "../$f" "$WEB/"; done
cp -R ../icons ../manuel "$WEB/"

# Icon from the phone app's icon.
ICONSET="build/AppIcon.iconset"
mkdir -p "$ICONSET"
for s in 16 32 128 256 512; do
  sips -z $s $s ../icons/icon-512.png --out "$ICONSET/icon_${s}x${s}.png" >/dev/null
  sips -z $((s * 2)) $((s * 2)) ../icons/icon-512.png --out "$ICONSET/icon_${s}x${s}@2x.png" >/dev/null
done
iconutil -c icns "$ICONSET" -o "$APP/Contents/Resources/AppIcon.icns"

codesign --force --deep --sign - "$APP"
(cd build && ditto -c -k --keepParent "Screening Host.app" ScreeningHost.zip)
echo "OK: macapp/build/ScreeningHost.zip"
