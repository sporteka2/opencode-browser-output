#!/usr/bin/env bash
# Install the Pi port into Pi's auto-discovered global extensions directory.
# Symlink keeps the extension in sync with this repo; /reload picks up changes.
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
EXT_DIR="${HOME}/.pi/agent/extensions"
mkdir -p "$EXT_DIR"
ln -sfn "$HERE" "${EXT_DIR}/browser-output"
echo "installed: ${EXT_DIR}/browser-output -> ${HERE}"
echo "run /reload inside Pi (or start a new Pi session) to activate"
