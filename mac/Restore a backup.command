#!/bin/bash
# Replaces your current Otherwell data with a backup you choose. Your current data is kept, not deleted.

cd "$(dirname "$0")" || exit 1
DATA_DIR="$HOME/Library/Application Support/Otherwell Studio"
BACKUP_DIR="$HOME/Documents/Otherwell Studio Backups"

if curl -fs "http://localhost:8787/api/health" 2>/dev/null | grep -q otherwell; then
  echo "Otherwell Studio is open. Click \"Quit Otherwell Studio\" in the app first, then run this again."
  read -r -p "Press Return to close."
  exit 1
fi

if [ -n "$1" ]; then CHOICE="$1"
else
  CHOICE="$(osascript -e "POSIX path of (choose file with prompt \"Choose the Otherwell backup to restore\" default location POSIX file \"$BACKUP_DIR\" of type {\"zip\"})" 2>/dev/null)"
fi
if [ -z "$CHOICE" ] || [ ! -f "$CHOICE" ]; then echo "No backup chosen. Nothing was changed."; exit 0; fi

if [ -z "$OW_YES" ]; then
  read -r -p "Restore \"$(basename "$CHOICE")\"? Type yes and press Return: " ANSWER
  [ "$ANSWER" = "yes" ] || { echo "Nothing was changed."; exit 0; }
fi

STAMP="$(date +%Y-%m-%d_%H-%M-%S)"
SET_ASIDE="$HOME/Documents/Otherwell Studio Backups/Data before restore $STAMP"
mkdir -p "$DATA_DIR"
if [ -d "$DATA_DIR/pglite" ]; then
  mkdir -p "$SET_ASIDE"
  mv "$DATA_DIR/pglite" "$SET_ASIDE/" && [ -d "$DATA_DIR/files" ] && mv "$DATA_DIR/files" "$SET_ASIDE/"
  echo "Your previous data was kept in: Documents > Otherwell Studio Backups > Data before restore $STAMP"
fi
if /usr/bin/unzip -q "$CHOICE" -d "$DATA_DIR"; then
  echo "Restored. Open Otherwell Studio as usual."
else
  echo "The backup could not be read. Putting your previous data back."
  rm -rf "$DATA_DIR/pglite" "$DATA_DIR/files"
  [ -d "$SET_ASIDE/pglite" ] && mv "$SET_ASIDE/pglite" "$DATA_DIR/"
  [ -d "$SET_ASIDE/files" ] && mv "$SET_ASIDE/files" "$DATA_DIR/"
fi
read -r -t 30 -p "Press Return to close." || true
