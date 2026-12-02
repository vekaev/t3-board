#!/bin/zsh
# Builds "T3 Board.app" (mac/build/T3 Board.app) from mac/T3Board.swift and this checkout's server and page.
#   mac/build.sh             build it
#   mac/build.sh --install   build it and put it in ~/Applications (replacing an older copy; the app quits first)
#   mac/build.sh --zip       build it and make mac/build/T3-Board.zip to hand to someone
# mac/release.sh sets T3_BOARD_VERSION, T3_BOARD_BUILD, T3_BOARD_UPDATE_REPO and T3_BOARD_UPDATE_KEY: only such a
# build updates itself (from that repo's releases); without them it is "built from source" and never does.
# Needs Xcode's command line tools (swiftc). Signed ad hoc: on another Mac, right-click → Open the first time.
set -euo pipefail
ROOT=${0:A:h:h}
OUT="$ROOT/mac/build"
APP="$OUT/T3 Board.app"
VERSION=${T3_BOARD_VERSION:-$(node -p "require('$ROOT/package.json').version" 2>/dev/null || echo 0.1.0)}
BUILD=${T3_BOARD_BUILD:-$(git -C "$ROOT" rev-list --count HEAD 2>/dev/null || echo 1)}
UPDATE_KEYS=""
if [[ -n ${T3_BOARD_UPDATE_REPO:-} && -n ${T3_BOARD_UPDATE_KEY:-} ]]; then
  UPDATE_KEYS="  <key>T3BoardUpdateRepo</key><string>$T3_BOARD_UPDATE_REPO</string>
  <key>T3BoardUpdateKey</key><string>$T3_BOARD_UPDATE_KEY</string>"
fi

rm -rf "$APP" && mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources/board"

# The program, for Apple silicon and Intel.
swiftc -O -target arm64-apple-macos13 -o "$OUT/T3Board-arm64" "$ROOT/mac/T3Board.swift"
swiftc -O -target x86_64-apple-macos13 -o "$OUT/T3Board-x86_64" "$ROOT/mac/T3Board.swift"
lipo -create "$OUT/T3Board-arm64" "$OUT/T3Board-x86_64" -output "$APP/Contents/MacOS/T3 Board"
rm -f "$OUT/T3Board-arm64" "$OUT/T3Board-x86_64"

# The board itself: the server and the page (no tests, docs or dev tools).
for part in server public bin package.json; do cp -R "$ROOT/$part" "$APP/Contents/Resources/board/"; done
# A release is for anyone: its login item gets the neutral name.
if [[ -n $UPDATE_KEYS ]]; then sed -i '' -E 's/com\.[a-z0-9-]+\.t3-board/com.t3-board.server/g' "$APP/Contents/Resources/board/bin/t3-board"; fi

# The icon, drawn from public/icons/icon.svg.
ICONSET="$OUT/AppIcon.iconset"
rm -rf "$ICONSET" && mkdir -p "$ICONSET"
# Drawn with a see-through background: Quick Look (qlmanage) fills it white, and the Dock showed a white square.
BIG="$OUT/icon-1024.png"
swift "$ROOT/mac/icon.swift" "$ROOT/public/icons/icon.svg" "$BIG" 1024
for size in 16 32 128 256 512; do
  sips -z $size $size "$BIG" --out "$ICONSET/icon_${size}x${size}.png" > /dev/null
  sips -z $((size * 2)) $((size * 2)) "$BIG" --out "$ICONSET/icon_${size}x${size}@2x.png" > /dev/null
done
iconutil -c icns "$ICONSET" -o "$APP/Contents/Resources/AppIcon.icns"
rm -rf "$ICONSET" "$BIG"

cat > "$APP/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleName</key><string>T3 Board</string>
  <key>CFBundleDisplayName</key><string>T3 Board</string>
  <key>CFBundleIdentifier</key><string>app.t3-board.mac</string>
  <key>CFBundleExecutable</key><string>T3 Board</string>
  <key>CFBundleIconFile</key><string>AppIcon</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>$VERSION</string>
  <key>CFBundleVersion</key><string>$BUILD</string>
$UPDATE_KEYS
  <key>LSMinimumSystemVersion</key><string>13.0</string>
  <key>LSApplicationCategoryType</key><string>public.app-category.developer-tools</string>
  <key>NSHighResolutionCapable</key><true/>
  <key>NSSupportsAutomaticTermination</key><false/>
  <key>NSAppTransportSecurity</key><dict><key>NSAllowsLocalNetworking</key><true/></dict>
  <key>NSHumanReadableCopyright</key><string>A local page for T3 Code sessions.</string>
</dict>
</plist>
PLIST
plutil -lint "$APP/Contents/Info.plist" > /dev/null

codesign --force --deep --sign - "$APP" 2> /dev/null
echo "Built: $APP"

if [[ ${1:-} == --install ]]; then
  osascript -e 'tell application id "app.t3-board.mac" to quit' > /dev/null 2>&1 || true
  mkdir -p "$HOME/Applications"
  rm -rf "$HOME/Applications/T3 Board.app"
  ditto "$APP" "$HOME/Applications/T3 Board.app"
  echo "Installed: $HOME/Applications/T3 Board.app"
elif [[ ${1:-} == --zip ]]; then
  rm -f "$OUT/T3-Board.zip"
  ditto -c -k --keepParent "$APP" "$OUT/T3-Board.zip"
  echo "Zip: $OUT/T3-Board.zip"
fi
