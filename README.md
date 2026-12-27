# opencode-browser-output

Plugin for opencode that opens the final assistant output in a browser window.

## Why

Useful when you have a small screen: no need to keep scrolling up in the terminal to read the full output. The plugin opens the final response in a separate browser window.

## Features

- Opens only the **final** assistant response (not intermediate steps)
- Compaction never opens a window: the summary text is suppressed, so a plain
  compact does not pop up a browser with output nobody asked for
- Tables follow the window: cell text wraps inside its column, and the table scrolls horizontally only when a cell contains unbreakable content wider than the viewport

## Installation

Add to your opencode config:

```json
{
  "plugin": [
    "opencode-browser-output"
  ]
}
```

Or reference by local path:

```json
{
  "plugin": [
    "/path/to/opencode-browser-output"
  ]
}
```

`deploy.sh` also installs and starts `opencode-scheme.service`, the small local
service that lets open output pages follow color-scheme switches live (see
[Color scheme](#color-scheme)).

## How it works

1. Listens for `message.part.updated` events
2. Accumulates text parts from assistant messages
3. On `session.idle` (session complete), takes the last finished message
4. Creates an HTML file with the text
5. Opens it in the system default browser

## Desktop integration (optional)

On Linux/Cinnamon you can make the output windows a **separate application**: own
Firefox profile, own `WM_CLASS`, own panel icon — so the panel groups them apart
from your main Firefox and shows that icon in Alt+Tab / hover previews.

```bash
# 1. dedicated profile
firefox-dev -CreateProfile opencode-output      # ~/.mozilla/firefox/<hash>.opencode-output

# 2. icon (any 48px SVG works) + desktop entry
install -Dm644 opencode-output.svg ~/.local/share/icons/hicolor/scalable/apps/
install -Dm644 opencode-output.desktop ~/.local/share/applications/
update-desktop-database ~/.local/share/applications
```

`opencode-output.desktop` (key part — the class must match the launcher):

```ini
[Desktop Entry]
Type=Application
Name=OpenCode Output
Exec=/home/user/.local/bin/opencode-output-browser %u
Icon=opencode-output
StartupWMClass=opencode-output
```

`~/.local/bin/opencode-output-browser`:

```bash
#!/usr/bin/env bash
PROFILE=$(grep -A2 'Name=opencode-output' ~/.mozilla/firefox/profiles.ini \
           | awk -F= '/^Path=/{print $2; exit}')
exec firefox-dev --class opencode-output \
     --profile ~/.mozilla/firefox/$PROFILE --new-window "$@"
```

The plugin uses that launcher automatically when it exists and falls back to the
default browser handler otherwise.

### Hide the URL bar in that profile

Firefox *does* still load `userChrome.css` — the switch is the
**`toolkit.legacyUserProfileCustomizations.stylesheets`** pref (camelCase, and
with the trailing *s*), which has to live in the profile's **`user.js`**. The
lowercase `prefs.js` spelling is silently ignored, which is what made this look
dead before.

```bash
# profile/user.js
user_pref("toolkit.legacyUserProfileCustomizations.stylesheets", true);
```

```css
/* profile/chrome/userChrome.css */
#nav-bar      { display: none !important; }   /* the URL panel */
#PersonalToolbar { display: none !important; }
```

Copy both into `<profile>/` (files from `profile/` in this repo), then fully
close every window of that profile once — `user.js` is only read at startup.

`bin/opencode-output-browser` starts that profile (`--class opencode-output`,
paired with the `.desktop` file above) and falls back to the GTK viewer when
the profile or Firefox is missing.

`config.json` (`~/.config/opencode-browser-output/`, created on first launch):

```json
{
  "openErrors": false,
  "zoom": 1.1
}
```

### Chromeless viewer (alternative)

`bin/opencode-output-viewer` is a small GTK3 + WebKitGTK window with no toolbar
at all, its own `WM_CLASS`, persisted zoom (`Ctrl+wheel`, `Ctrl+-`/`+/0`) and
the GTK color scheme applied to the page. Install with:

```bash
install -Dm755 bin/opencode-output-viewer bin/opencode-output-browser ~/.local/bin/
```

The browser entry point uses the Firefox profile by default and the viewer only
as a fallback; swap the order in `bin/opencode-output-browser` to prefer it.

## Pi extension (`pi/`)

`pi/` is a port of this plugin for [Pi](https://pi.dev). It renders the same
themed HTML pages and opens them through the same `~/.local/bin/opencode-output-browser`
launcher, `opencode-open://` link handler, `scheme-server`, themes and
`~/.cache/opencode-browser-output/` output directory.

Install (symlink into Pi's auto-discovered extension directory), then run
`/reload` in Pi:

```bash
bash pi/deploy.sh
```

What maps to what:

| OpenCode plugin | Pi extension |
|---|---|
| `session.text.delta` / `session.text.ended` | `message_end` (assistant text blocks) |
| `session.idle` | `agent_settled` (final, after retries/compaction) |
| `session.tool.called` (question tools) | `tool_execution_start` (`question` tools or `question`/`options` args) |
| `form.created` | `ui_prompt_start` fallback (title + pending text) |
| `session.execution.failed` (`openErrors`) | `message_end` with `stopReason === "error"` (`openErrors`) |
| `ctx.session.get().title` | `ctx.sessionManager.getSessionName()` |

The window title is the Pi session name (or session file name). Configuration
(`openErrors`, zoom) is shared with the OpenCode plugin:
`~/.config/opencode-browser-output/config.json`. Pi's own log and dedup claim
file live in `~/.cache/pi-browser-output/`, so the two harnesses never suppress
each other's windows. The `/browser-output` command reopens the last assistant
response on demand.

## Requirements

- Any browser set as system default, or the optional launcher above
- Linux/macOS/Windows (uses `xdg-open` / `open` / `start`)

## License

MIT
### Open links in the default browser

The output page lives in a window without a URL bar, so links must not open
there - they go to the system default browser instead. A page cannot launch
another browser by itself, so links are wrapped into the `opencode-open://`
URI scheme and the OS dispatches it to `bin/opencode-open-url`
(`opencode-output-protocol.desktop` in this repo):

```bash
install -Dm755 bin/opencode-open-url ~/.local/bin/
install -Dm644 opencode-output-protocol.desktop ~/.local/share/applications/
xdg-mime default opencode-output-protocol.desktop x-scheme-handler/opencode-open
update-desktop-database ~/.local/share/applications
```

The handler decodes the URL and runs `xdg-open`, so the link opens in your
default browser.

### Troubleshooting: the window does not open

The plugin is spawned by the opencode server, which on a desktop session may
run without `DISPLAY`/`XAUTHORITY` in its environment. The launcher recovers
them itself (first `/tmp/.X11-unix/X*` socket, `~/.Xauthority`, then
`$XDG_RUNTIME_DIR/bus`), but if a window still does not appear, check:

```bash
tail ~/.cache/opencode-browser-output/plugin.log     # Opened / Failed lines
tail ~/.cache/opencode-browser-output/launcher.log   # Firefox stderr, failure line
```

`Opened` is logged only after the launcher exits with code 0 (a window
really appeared); a failed attempt is logged as `Failed to open browser`.

### Themes

Output pages use the terminal palettes from:

```
~/Desktop/themes/html-themes/dark-harmony.css
~/Desktop/themes/html-themes/light.css
```

`dark-harmony` is the base palette; `light` overrides it when the system
prefers a light color scheme. The page maps `--bg`, `--fg`, `--link` and the
code/table borders onto the theme's `--theme-*` variables and embeds the
`.terminal` / `.theme-*` utility classes, so markup using those classes works
too. If the files are missing, copies bundled in
`themes/html-themes/` (and deployed to `~/.opencode/plugin/themes/html-themes/`)
are used; if those are missing too, the built-in fallback colors apply.

### Question windows

A question tool call (`question`, `pick_one`, etc., or the legacy
`form.created`) opens its own window with the options. The window is tied to
the session that actually asked the question, even if a different session
produced the previous output window; the question body is shown on its own if
that session's text was not captured. A question from a subagent is shown too.

## Cline CLI output (cline-watcher)

The Cline CLI (`/usr/local/bin/cline`) writes every session message to
`~/.cline/data/sessions/<id>/<id>.messages.json`. `cline-watcher.cjs` watches
that directory and opens each completed assistant message in the same themed
window as the OpenCode plugin: one window per final assistant message, titled
with the session's first user prompt, zoom carried over from the browser.

Why a watcher and not a Cline hook: the CLI's own hook injection
(`--hooks-dir`, workspace `.cline/hooks`) is command-based and undocumented —
files named `<hook-name>.<ext>` (`agent_end.sh`, `tool_result.js`, ...) are
run with a JSON payload on stdin, but on 3.0.61 the discovered commands were
never invoked during a run, so the ported plugin never fired. The VS Code
extension port additionally needs VS Code, which is not installed here.

Run it:

```bash
bash cline-watcher.sh start     # or: systemctl --user start cline-browser-output
systemctl --user status cline-browser-output
tail ~/.cache/cline-browser-output/watcher.log
```

`cline-browser-output.service` (systemd user unit) starts it at login. Log:
`~/.cache/cline-browser-output/watcher.log` (`SESSION:` per detected output,
`Opened:` after the launcher reports a window).

## Color scheme

Output pages follow the system color scheme: right when the page is rendered,
and live while the window stays open.

Firefox on this host cannot be trusted with the scheme — with a light Cinnamon
theme it reports dark content and it ignores live switches (in a fresh profile
too) — so pages never use `prefers-color-scheme`. Instead:

- **At render time** the plugin (`index.js`, `cline-watcher.cjs`) reads the GTK
  theme over the graphical session bus (`org.cinnamon.desktop.interface
  gtk-theme`, falling back to `org.gnome.desktop.interface` `gtk-theme` and
  `color-scheme`) and bakes it into the page: light variables in `:root`, dark
  variables in `:root.dark`, and `class="dark"` on `<html>` when the desktop is
  dark. `OPENCODE_OUTPUT_SCHEME=dark|light` overrides detection.
- **Live switches** are caught by `scheme-server.cjs`: it watches `gsettings`
  (plus a 15 s re-read) and serves the current scheme at
  `http://127.0.0.1:7391/scheme`; open pages poll it every 1.5 s and toggle
  `html.dark`. The service listens on loopback only and answers with CORS `*`
  and `Cache-Control: no-store` so the `file://` pages can read it.

The service runs as the per-user unit `systemd/opencode-scheme.service`,
installed and enabled by `deploy.sh`:

```bash
systemctl --user status opencode-scheme
curl -s http://127.0.0.1:7391/scheme     # {"scheme":"light","theme":"Mint-Y-Islamic",...}
tail -f ~/.cache/opencode-browser-output/scheme.log
```

Without it pages still render with the correct scheme, they just don't follow a
switch until reopened. The launcher always exports the graphical session bus
(OpenCode's own bus has different settings).

The titlebar is drawn by Muffin, which picks light or dark from the
`_GTK_THEME_VARIANT` property Firefox puts on the window — and Firefox derives
that from the same broken detection, inverted (dark titlebar on a light
desktop). The launcher therefore overrides the property from the desktop
setting when the window appears, and `scheme-server` re-asserts it every couple
of seconds so open windows repaint their titlebars on a live switch too. The
window chrome (tab bar, toolbars) is hidden by `profile/chrome/userChrome.css`;
only the titlebar remains.

That sheet also strips the `border-block-start` Firefox paints on
`.browserContainer` between its own (hidden) chrome and the content area — with
the tab strip and toolbars collapsed to zero height the separator would sit
directly under the Muffin titlebar, as a dark line on a light desktop and a
light one on a dark desktop, since it follows the same broken detection.

One flash is left, and it cannot be fixed from Firefox's side: until the
document's first paint Firefox fills the content area with its "blank canvas",
the color of the content theme — dark on this host whatever the desktop says
(`browser.theme.content-theme` is reset by Firefox at startup,
`browser.display.background_color` and the tab-panel background do not reach
it). So the launcher withdraws a window whose page is not loaded yet — the
document does keep loading while the window is unmapped, the title flips within
a few hundred ms — and maps and raises it with the page already painted. A
window that is already painted, which is the first one a Firefox instance opens,
is never withdrawn.
