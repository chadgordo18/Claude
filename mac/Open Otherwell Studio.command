#!/bin/bash
# Opens Otherwell Studio in your web browser.
# Keep this window open while you use the app. Close it (or press Control-C) to stop the app.

cd "$(dirname "$0")" || exit 1
APP_DIR="$(pwd)"
PORT=8787
URL="http://localhost:$PORT"
DATA_DIR="$HOME/Library/Application Support/Otherwell Studio"
BACKUP_DIR="$HOME/Documents/Otherwell Studio Backups"
KEEP_BACKUPS=30

# Files downloaded from the internet are "quarantined" by macOS. Clear that so it won't ask every time.
xattr -dr com.apple.quarantine "$APP_DIR" 2>/dev/null

if [ -n "$OW_NODE" ]; then NODE="$OW_NODE"
elif [ "$(uname -m)" = "arm64" ]; then NODE="$APP_DIR/runtime/arm64/node"
else NODE="$APP_DIR/runtime/x64/node"; fi

open_browser() { if command -v open >/dev/null; then open "$URL"; fi; }

if curl -fs "$URL/api/health" 2>/dev/null | grep -q otherwell; then
  echo "Otherwell Studio is already open. Opening it in your browser."
  open_browser
  exit 0
fi
if command -v lsof >/dev/null && lsof -iTCP:$PORT -sTCP:LISTEN >/dev/null 2>&1; then
  echo "Another program is using port $PORT, so Otherwell Studio can't start."
  echo "Restart your Mac and try again. If it keeps happening, ask for help."
  read -r -p "Press Return to close."
  exit 1
fi

mkdir -p "$DATA_DIR" "$BACKUP_DIR"

# Automatic backup each time the app opens (the app is closed at this moment, so the copy is complete).
if [ -d "$DATA_DIR/pglite" ]; then
  STAMP="$(date +%Y-%m-%d_%H-%M-%S)"
  ( cd "$DATA_DIR" && /usr/bin/zip -qry "$BACKUP_DIR/Otherwell backup $STAMP.zip" pglite $( [ -d files ] && echo files ) ) \
    && echo "Backup saved: Documents > Otherwell Studio Backups > Otherwell backup $STAMP.zip" \
    || echo "WARNING: the automatic backup did not work. Your data is still safe, but tell someone who can help."
  ls -1t "$BACKUP_DIR"/Otherwell\ backup\ *.zip 2>/dev/null | tail -n +$((KEEP_BACKUPS + 1)) | while IFS= read -r old; do rm -f "$old"; done
fi

echo ""
echo "  Otherwell Studio is starting..."
echo "  It will open in your web browser at $URL"
echo ""
echo "  Keep this window open while you work."
echo "  To stop the app, close this window."
echo ""

( for _ in $(seq 1 60); do
    if curl -fs "$URL/api/health" 2>/dev/null | grep -q otherwell; then open_browser; exit 0; fi
    sleep 1
  done
  echo "The app is taking longer than usual to start. Try opening $URL in your browser." ) &

OW_MODE=local OW_DATA_DIR="$DATA_DIR" PORT=$PORT NODE_ENV=production exec "$NODE" "$APP_DIR/server/main.mjs"
