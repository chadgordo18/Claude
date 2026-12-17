#!/bin/bash
# Builds "Otherwell Studio for Mac.zip": a self-contained Otherwell Studio.app for the Dock (Apple silicon and Intel).
# Nothing needs installing on the Mac. Usage: scripts/package-mac.sh [output-dir]
set -euo pipefail
cd "$(dirname "$0")/.."
REPO="$(pwd)"
OUT_DIR="${1:-$REPO/release}"
NODE_VERSION="${NODE_VERSION:-v22.24.0}"
WORK="$(mktemp -d)"
ROOT_DIR="$WORK/Otherwell Studio"
BUNDLE="$ROOT_DIR/Otherwell Studio.app"
APP="$BUNDLE/Contents/Resources/app"
mkdir -p "$BUNDLE/Contents/MacOS" "$APP/server" "$APP/dist" "$APP/node_modules/@electric-sql" "$APP/runtime" "$OUT_DIR"

npm run build >/dev/null

# Server: one bundled file. The embedded database engine ships alongside; online-only modules are left out.
npx esbuild server/main.ts --bundle --platform=node --format=esm --target=node22 \
  --outfile="$APP/server/main.mjs" \
  --external:@electric-sql/pglite --external:postgres --external:@anthropic-ai/sdk \
  --banner:js="import { createRequire as __cr } from 'module'; const require = __cr(import.meta.url);" \
  --log-level=warning
cp -R dist/web "$APP/dist/web"
mkdir -p "$APP/db"
cp -R db/migrations db/local "$APP/db/"
cp -R node_modules/@electric-sql/pglite "$APP/node_modules/@electric-sql/pglite"
echo '{ "name": "otherwell-studio", "private": true, "type": "module" }' > "$APP/package.json"

# Node.js runtimes, verified against the published checksums.
cd "$WORK"
curl -fsSLO "https://nodejs.org/dist/$NODE_VERSION/SHASUMS256.txt"
for arch in arm64 x64; do
  f="node-$NODE_VERSION-darwin-$arch.tar.gz"
  curl -fsSLO "https://nodejs.org/dist/$NODE_VERSION/$f"
  grep " $f\$" SHASUMS256.txt | sha256sum -c - >/dev/null
  mkdir -p "$APP/runtime/$arch"
  tar -xzf "$f" -C "$APP/runtime/$arch" --strip-components=2 "node-$NODE_VERSION-darwin-$arch/bin/node"
  rm "$f"
done
# The Mac app bundle: launcher, icon and description.
cp "$REPO/mac/app-launcher.sh" "$BUNDLE/Contents/MacOS/Otherwell Studio"
cp "$REPO/mac/Info.plist" "$BUNDLE/Contents/Info.plist"
cp "$REPO/mac/AppIcon.icns" "$BUNDLE/Contents/Resources/AppIcon.icns"
printf 'APPL????' > "$BUNDLE/Contents/PkgInfo"
cp "$REPO/mac/Restore a backup.command" "$REPO/mac/START HERE.txt" "$ROOT_DIR/"
chmod +x "$BUNDLE/Contents/MacOS/Otherwell Studio" "$ROOT_DIR/"*.command "$APP/runtime/"*/node

rm -f "$OUT_DIR/Otherwell Studio for Mac.zip"
(cd "$WORK" && zip -qry "$OUT_DIR/Otherwell Studio for Mac.zip" "Otherwell Studio")
rm -rf "$WORK"
echo "Built $OUT_DIR/Otherwell Studio for Mac.zip"
