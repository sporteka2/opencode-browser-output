#!/usr/bin/env bash
#
# Deploy the browser-output plugin to OpenCode.
#
# WHY THIS EXISTS
#   OpenCode (Bun) caches plugin modules by *file path*. Rewriting the same
#   plugin file and running `opencode reload` does NOT re-execute changed code —
#   the cached module is returned. Only a NEW path (or a full server restart)
#   makes OpenCode import fresh code.
#
# WHAT IT DOES
#   1. Copies index.js into ~/.opencode/plugin/ under a content-hash filename
#      (a new path => a fresh module import).
#   2. Removes previously deployed copies (the plugin `id` comes from the
#      export, so the filename is free to change — still one instance).
#   3. Copies themes/html-themes/*.css into ~/.opencode/plugin/themes/html-themes
#   4. Installs the launcher/viewer into ~/.local/bin (the plugin runs
#      ~/.local/bin/opencode-output-browser).
#   5. Installs and (re)starts the scheme service (systemd/opencode-scheme.service),
#      which publishes the live desktop color scheme to open pages.
#   6. Runs `opencode reload`.
#
# USAGE
#   ./deploy.sh              # deploy ~/Desktop/opencode-browser-output/index.js
#   ./deploy.sh /path/to.js  # deploy a specific file
#
set -euo pipefail

PLUGDIR="${HOME}/.opencode/plugin"
SRC="${1:-${HOME}/Desktop/opencode-browser-output/index.js}"

if [[ ! -f "$SRC" ]]; then
  echo "error: source not found: $SRC" >&2
  exit 1
fi

mkdir -p "$PLUGDIR"
THEME_SRC="$(dirname "$SRC")/themes/html-themes"
if [[ -d "$THEME_SRC" ]]; then
  mkdir -p "$PLUGDIR/themes/html-themes"
  cp "$THEME_SRC"/*.css "$PLUGDIR/themes/html-themes/"
fi
HASH="$(sha1sum "$SRC" | cut -c1-10)"
DEST="${PLUGDIR}/browser-output-${HASH}.js"

if [[ -f "$DEST" ]]; then
  echo "already deployed (same content): $DEST"
else
  rm -f "${PLUGDIR}"/browser-output-*.js
  cp "$SRC" "$DEST"
  echo "deployed: $DEST"
fi

REPO_DIR="$(cd "$(dirname "$SRC")" && pwd)"

# The plugin launches ~/.local/bin/opencode-output-browser, so a changed
# launcher/viewer has to be installed too or the deployed plugin keeps running
# the old one (deploy.sh used to skip them).
BINDIR="${HOME}/.local/bin"
mkdir -p "$BINDIR"
for tool in opencode-output-browser opencode-output-viewer; do
  if [[ -x "${REPO_DIR}/bin/${tool}" ]]; then
    install -m 755 "${REPO_DIR}/bin/${tool}" "${BINDIR}/${tool}"
    echo "installed: ${BINDIR}/${tool}"
  fi
done
UNIT_SRC="${REPO_DIR}/systemd/opencode-scheme.service"
if [[ -f "$UNIT_SRC" ]]; then
  NODE_BIN="${NODE_BIN:-$(command -v node || echo /usr/local/bin/node)}"
  mkdir -p "${HOME}/.config/systemd/user"
  sed -e "s|^ExecStart=.*|ExecStart=${NODE_BIN} ${REPO_DIR}/scheme-server.cjs|" \
      "$UNIT_SRC" > "${HOME}/.config/systemd/user/opencode-scheme.service"
  systemctl --user daemon-reload
  systemctl --user enable opencode-scheme.service
  systemctl --user restart opencode-scheme.service
  echo "scheme service: $(systemctl --user is-active opencode-scheme.service) ($(curl -s --max-time 2 http://127.0.0.1:7391/scheme || echo 'no answer'))"
fi

OPENCODE_BIN="${OPENCODE_BIN:-$(command -v opencode || true)}"
if [[ -z "$OPENCODE_BIN" ]]; then
  for candidate in "${HOME}/.npm-global/bin/opencode" "${HOME}/.opencode/bin/opencode" "${HOME}/.local/bin/opencode"; do
    if [[ -x "$candidate" ]]; then OPENCODE_BIN="$candidate"; break; fi
  done
fi
if [[ -z "$OPENCODE_BIN" ]]; then
  echo "error: opencode CLI not found (set OPENCODE_BIN)" >&2
  exit 1
fi

"$OPENCODE_BIN" reload
echo "reloaded. tail of plugin log:"
tail -4 "${HOME}/.cache/opencode-browser-output/plugin.log" 2>/dev/null || true
