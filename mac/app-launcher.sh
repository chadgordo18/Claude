#!/bin/bash
# Otherwell Studio.app launcher. Starts the private app in the background (if it isn't already running)
# and opens it in a browser window. Quit it with the "Quit Otherwell Studio" button inside the app.

APP_ROOT="$(cd "$(dirname "$0")/../Resources/app" && pwd)"
PORT=8787
URL="http://localhost:$PORT"
DATA_DIR="$HOME/Library/Application Support/Otherwell Studio"
BACKUP_DIR="$HOME/Documents/Otherwell Studio Backups"
LOG_DIR="$HOME/Library/Logs"
LOG="$LOG_DIR/Otherwell Studio.log"
KEEP_BACKUPS=30

say() { # a simple Mac message box
  if command -v osascript >/dev/null; then
    osascript -e "display dialog \"$1\" buttons {\"OK\"} default button 1 with title \"Otherwell Studio\" with icon caution" >/dev/null 2>&1
  else echo "$1" >&2; fi
}
show() {
  if [ -n "$OW_NO_BROWSER" ]; then return; fi
  if [ -d "/Applications/Google Chrome.app" ]; then open -na "Google Chrome" --args --app="$URL"   # a clean app window
  else open "$URL"; fi
}
running() { curl -fs --max-time 2 "$URL/api/health" 2>/dev/null | grep -q otherwell; }

if running; then show; exit 0; fi

if command -v lsof >/dev/null && lsof -iTCP:$PORT -sTCP:LISTEN >/dev/null 2>&1; then
  say "Another program is using what Otherwell Studio needs (port $PORT). Restart your Mac and try again."
  exit 1
fi

if [ -n "$OW_NODE" ]; then NODE="$OW_NODE"
elif [ "$(uname -m)" = "arm64" ]; then NODE="$APP_ROOT/runtime/arm64/node"
else NODE="$APP_ROOT/runtime/x64/node"; fi

mkdir -p "$DATA_DIR" "$BACKUP_DIR" "$LOG_DIR"

# Automatic backup each time the app starts (it's closed at this moment, so the copy is complete).
if [ -d "$DATA_DIR/pglite" ]; then
  STAMP="$(date +%Y-%m-%d_%H-%M-%S)"
  if ! ( cd "$DATA_DIR" && /usr/bin/zip -qry "$BACKUP_DIR/Otherwell backup $STAMP.zip" pglite $( [ -d files ] && echo files ) ); then
    say "The automatic backup didn't work this time. Your records are safe, but please tell someone who can help."
  fi
  ls -1t "$BACKUP_DIR"/Otherwell\ backup\ *.zip 2>/dev/null | tail -n +$((KEEP_BACKUPS + 1)) | while IFS= read -r old; do rm -f "$old"; done
fi

# Keep the log small.
if [ -f "$LOG" ] && [ "$(wc -c < "$LOG")" -gt 2000000 ]; then mv -f "$LOG" "$LOG.old"; fi
echo "=== $(date) starting" >> "$LOG"

( OW_MODE=local OW_DATA_DIR="$DATA_DIR" PORT=$PORT NODE_ENV=production nohup "$NODE" "$APP_ROOT/server/main.mjs" >> "$LOG" 2>&1 & )   # detached from this launcher

for _ in $(seq 1 90); do
  if running; then show; exit 0; fi
  sleep 1
done
say "Otherwell Studio didn't start. Try again in a minute. If it keeps happening, send the file Otherwell Studio.log from your Library > Logs folder."
exit 1
