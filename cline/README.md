# Cline (VS Code) port of opencode-browser-output

VS Code extension that renders the latest Cline session's assistant output
inside a webview instead of a separate Firefox window. It keeps the parts of
the original plugin that are useful for reading long answers: clickable links
(they open in the system browser), the dark/light palette, and a full-width
layout with small page padding.

## How it reads sessions

Cline stores sessions in `~/.cline`:

- `data/db/sessions.db` — `sessions` table (`session_id`, `model`,
  `messages_path`, `updated_at`), read with the `sqlite3` CLI;
- `data/sessions/<session_id>/<session_id>.messages.json` — message list,
  filtered to `role === "assistant"`.

The extension shows the newest session by `updated_at`. To watch another
session, edit the query in `readSessions()`.

## Install

```bash
cd cline
npx @vscode/vsce package
# then either:
code --install-extension cline-browser-output-2.3.5.vsix
# or, without VS Code CLI, unzip the .vsix and copy extension/* to:
#   ~/.vscode/extensions/cline-browser-output-2.3.5/
```

## Commands

- `Cline Browser Output: Open last Cline output in webview`
- `Cline Browser Output: Refresh Cline output webview`

Links are intercepted in the webview and sent to the extension, which calls
`vscode.env.openExternal` — they open in the default browser, not inside the
webview.

## Differences from the browser plugin

| Feature | browser-output | cline-browser-output |
|---|---|---|
| Surface | separate Firefox window | VS Code webview panel |
| Trigger | OpenCode lifecycle events | manual command (no Cline event API ported) |
| Themes | `~/Desktop/themes/html-themes/*` | built-in dark/light palette |
| Actual rendering target | session's final assistant text | all assistant messages of newest session |