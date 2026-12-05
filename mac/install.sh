#!/bin/bash
# Installs "Screening Markers.app" in ~/Applications (built on this Mac, so macOS lets it open).
set -e
URL="https://martindetorcy-sound.github.io/screening-notes/mac/pt-markers.js"
DEST="$HOME/Applications"
APP="$DEST/Screening Markers.app"
WORK="$(mktemp -d "${TMPDIR:-/tmp}/screeningmarkers.XXXXXX")"
mkdir -p "$DEST"
curl -fsSL "$URL" -o "$WORK/pt-markers.js"
[ -d "$APP" ] && mv "$APP" "$WORK/old.app"
osacompile -l JavaScript -o "$APP" "$WORK/pt-markers.js"
echo
echo "OK : « Screening Markers » est installée dans $DEST"
echo "Double-clique dessus (ou dépose tes fichiers _markers.txt dessus) avec ta session Pro Tools ouverte."
open -R "$APP"
