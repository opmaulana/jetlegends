#!/bin/bash
# Jet Legends play button: double-click in Finder (macOS), or run ./play.command
# in a terminal. Add --dev for the hot-reload dev server, --rebuild to force a build.
cd "$(dirname "$0")" || exit 1
if ! command -v node >/dev/null 2>&1; then
  echo "Node.js was not found. Install it from https://nodejs.org, then try again."
  read -r -p "Press Enter to close."
  exit 1
fi
exec node scripts/play.mjs "$@"
