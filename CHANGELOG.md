# Changelog

All notable changes to this project will be documented in this file.

## [2.4.16] - 2027-01-01

### Fixed
- Output windows no longer close when the OpenCode systemd service is
  killed/restarted. `setsid` did not help because systemd kills the whole
  unit cgroup (KillMode=control-group). The launcher now starts Firefox as a
  transient `systemd-run --user` unit in its own cgroup, falling back to
  `setsid` when systemd-run is unavailable

## [2.4.15] - 2026-12-31

### Fixed
- `session.execution.succeeded` and `session.idle` now use the last text of
  their own session instead of the global last text key. When one session
  finished while another session's text was the latest event, the finishing
  session's idle opened that unrelated text (e.g.
  `output-1798728088617.html`, a mid-turn note from a different session).
  `session.idle` also clears only its own session's buffers now instead of
  wiping every running session's text and compaction state

## [2.4.14] - 2026-12-31

### Fixed
- A status note after a background shell call is now actually held: the
  text of the tool-call message itself (which ends at the same moment as the
  `session.tool.called` event) is no longer mistaken for the status note.
  The held message is the first assistant message generated after the
  background shell call; when the shell's synthetic result resumes the
  session and a newer assistant message appears, the wait clears and only
  then does the answer open (`output-1798723067858.html` case)

## [2.4.13] - 2026-12-31

### Fixed
- Status notes written right after starting a background shell no longer open
  a separate window, without delaying normal output. The shell tool exposes
  `background: true` in its input, so the plugin now knows the session is
  awaiting a background shell result: the note is held until the shell's
  synthetic result resumes the session (or a new assistant message follows),
  then the real answer opens. The 2 s settle delay from 2.4.12 was removed;
  opening is immediate again

## [2.4.12] - 2026-12-31

### Fixed
- Intermediate outputs no longer open their own browser window when a turn
  ends only to be auto-continued a moment later (e.g. an assistant message
  with finish="stop" followed immediately by a queued synthetic shell result
  and another assistant step — `output-1798689158969.html`). Opening is now
  deferred for a short settle window (2 s) per session; any new activity for
  that session (new text, step/execution started, synthetic message, tool
  call, shell created) cancels the pending open and the later, real answer
  opens instead

## [2.4.11] - 2026-12-30

### Fixed
- A status message written while a background shell is running no longer opens
  its own browser window. The assistant can start a background shell and end
  its turn with a short note ("Жду результат опроса…"), then OpenCode injects
  the shell result later as a synthetic message and resumes the session; the
  note is not the final answer yet. `session.shell.started`/`session.shell.ended`
  are now tracked per session, and text that becomes due while a shell is
  running is held back. The real answer after the shell completes still opens

## [2.4.10] - 2026-12-30

### Fixed
- Introductory/preliminary assistant text from a `session.step.ended` event
  with `finish: "length"` no longer opens a browser window by itself. Such a
  step is cut off before completion and is usually just the assistant's short
  preamble before continuing with tool calls and a later answer (e.g.
  `output-1798614015737.html` with only "Задача ясна… Правлю main.c").
  Its text is now held per session until the turn settles: newer text drops
  the preamble, while a genuinely truncated final answer with no newer text
  is opened as a fallback at `execution.succeeded`/`session.idle`

## [2.4.9] - 2026-12-29

### Fixed
- Code blocks (`pre`/`pre code`) no longer render their text at 0.85rem.
  The `pre code` rule shrank the block's text below the rest of the page
  text; the block now uses the same font size as the surrounding text

## [2.4.8] - 2026-12-28

### Fixed
- Output windows no longer close when the OpenCode process is terminated.
  The launcher now starts Firefox via `setsid`, so Firefox gets its own
  session instead of staying in the launcher's process group (the OpenCode
  service's group); killing the service or its process group leaves the
  open output windows alive

### Fixed
- The Cline watcher no longer opens a window for every intermediate
  assistant message (messages between tool calls of the same turn). Output
  is now settled per session: a new assistant message within the settle
  window (2.5 s) resets the pending open, so one turn collapses into a
  single window at the end of the turn

## [2.4.3] - 2026-12-16

### Added
- Adaptive tables: every table in an output page is wrapped in a scrolling
  container. Markdown tables carry `data-label` attributes from their header
  row, so on viewports up to 700 px wide the table turns into stacked label/value
  cards instead of being compressed or scrolling horizontally. Raw HTML tables in
  the response are wrapped and labelled by the page script as well

## [2.4.4] - 2026-12-16

### Changed
- Table adaptation now keeps tables as tables: wide tables keep their column
  layout and scroll horizontally inside their own container instead of being
  stacked into label/value cards. Small viewports only reduce cell padding;
  `data-label` and the card rules are gone

## [2.4.5] - 2026-12-16

### Fixed
- Cell text in tables wraps again: `min-width: max-content` kept every cell on
  one long line, which prevented wrapping even inside `.table-wrap`. Cells now
  use normal white-space with `overflow-wrap: anywhere`, so long words and URLs
  break inside the cell; horizontal scrolling only remains for cells whose
  unbreakable min-content is wider than the window

## [2.4.6] - 2026-12-17

### Fixed
- Empty blockquote lines no longer render as stray `>` signs. A bare `>` (or
  `> ` / `>`) used to escape as a literal `>` because the quote regex
  required content after the marker; the renderer now consumes empty marker
  lines and drops them instead of showing them where the source had blank lines

## [2.4.7] - 2026-12-27

### Fixed
- Compaction no longer opens a browser window. The compaction summary is
  streamed like a normal assistant message and ends with
  `session.execution.succeeded`, so a plain compaction used to pop up a window
  with summary text nobody asked for. The plugin now tracks
  `session.compaction.started/delta/ended/failed`, marks text keys produced
  during the compaction window (only keys that first appear there, so a
  mid-turn auto-compaction cannot suppress the turn's own answer) and skips
  opening them

## [2.4.2] - 2026-12-14

### Fixed
- No more black rectangle under the titlebar while a window loads: until the
  first paint Firefox fills the content area with its own "blank canvas", whose
  color comes from the (broken) content theme — dark here even on a light
  desktop, and not changeable: the pref behind it (`browser.theme.content-theme`)
  is reset by Firefox at startup and userChrome.css does not reach it. The
  launcher now withdraws a window whose document has not loaded yet (the
  document keeps loading, measured: the title flips within ~200 ms) and maps
  and raises it as soon as the page is there, so the window appears already
  painted. An already painted window is never withdrawn
- `browser.display.background_color` and the tab-panel background do not affect
  the canvas, so they are not used; traced with `OPENCODE_OUTPUT_TRACE=1`
  (writes `~/.cache/opencode-browser-output/trace.log`)

## [2.4.1] - 2026-12-13

### Fixed
- No dark line under the titlebar: Firefox draws a chrome/content separator as
  a top border on `.browserContainer`. With the tab strip, toolbars and
  titlebar collapsed to zero height it ended up directly under the Muffin
  titlebar — dark on a light desktop, light on a dark one, because it follows
  the same broken theme detection. `profile/chrome/userChrome.css` now strips
  that border (`border-block-start: none`), so the window starts with the page
  itself

## [2.4.0] - 2026-12-13

### Fixed
- Output pages follow the system color scheme, live included: the scheme is
  read from the desktop at render time (Cinnamon `gtk-theme` over the graphical
  session bus) and baked into the page as `:root` / `:root.dark` palettes.
  `prefers-color-scheme` is no longer used — Firefox on this host reports dark
  content with a light GTK theme and ignores live switches, even in a fresh
  profile, so the media query was the bug
- `scheme-server.cjs` + `opencode-scheme.service` publish the current scheme on
  `127.0.0.1:7391`; open pages poll it and toggle `html.dark` within ~1.5 s, so
  switching the system theme updates a window that is already open
- `OPENCODE_OUTPUT_SCHEME=dark|light` overrides detection
- The launcher always exports the graphical session bus instead of keeping
  OpenCode's private one, where gsettings/portals see different settings
- Removed `--no-remote --new-instance` from the launch line again: with a stale
  instance holding the profile lock no window appeared at all
- Dropped the non-existent `layout.css.prefers-color-scheme` pref from the
  profile; the GTK viewer seeds the page class from the GTK theme instead

### Titlebar
- The titlebar (drawn by Muffin) followed Firefox's `_GTK_THEME_VARIANT`, which
  Firefox sets from its broken detection and inverted: it painted dark on a
  light desktop and light on a dark one. The launcher now sets the property
  from the desktop setting as soon as the window appears, and
  `scheme-server` re-asserts it every 2 s, so open windows also repaint their
  titlebar on a live switch
- `opencode-scheme.service` gets `DISPLAY`/`XAUTHORITY` for that; `deploy.sh`
  restarts the unit so a changed unit file takes effect

## [2.3.1] - 2026-11-10

### Fixed
- Zoom no longer resets per page: the opened page is written to a fixed path
  `output.html`, so Firefox's per-URL zoom preference carries over to every new
  output window (`localStorage` was tried first and dropped — Firefox keeps
  `file://` origins in memory only, so nothing survives a page change)
- Answers/questions open for the session that produced the tracked text, not for
  every session on the shared event stream (a retrying/failing background
  session used to open a window every ~10 minutes)
- `return` inside the `for await` event loop no longer kills the subscription
  (`continue` + reconnect with backoff); previously one skipped event stopped
  all browser opens until a config reload

## [2.2.8] - 2026-11-02

### Fixed
- Questions with options open in the browser again after the OpenCode 2.2.5
  update: they are no longer announced via `form.created` but arrive as a
  `question` tool call, so the tool name is tracked from
  `session.tool.input.started` and the page opens on `session.tool.called`
  (also covers the octto question tools)
- One window per question: the tool path and the legacy `form.created` path
  share one claim key keyed by `messageID`
- Browser launch is a detached async `spawn` instead of `execSync`, which died
  with `ETIMEDOUT` whenever the browser was busy

## [2.2.0] - 2026-10-20

### Added
- Restored opening questions in browser (V1 feature ported to V2)
- Questions now handled via `form.created` events with `metadata.kind === "question"`
- Renders form fields: string, multiselect, boolean with options and descriptions

### Fixed
- **Duplicate browser windows** — cross-instance claim file (`last-open.json`) prevents multiple plugin instances (one per active OpenCode location) from opening the same output twice
- Version bump in package.json now matches log output

### Changed
- Updated for OpenCode V2 plugin API: `setup(ctx)` returns cleanup function, `ctx.event.subscribe()` with AbortSignal
- Internal event handling migrated from `message.part.updated` / `question.asked` (removed in V2) to `session.text.delta` / `session.text.ended` / `session.step.ended` / `session.idle` / `form.created`

## [2.0.0] - 2026-09-26

### Added
- Markdown rendering with TUI-like styling and syntax highlighting for common languages
- Sentinel-token protection for tables, code blocks, links and blockquotes so nested markup is not mangled
- Light/dark themes via `prefers-color-scheme`
- Automatic cleanup: only the 20 most recent `output-*.html` files are kept

### Changed
- Output directory moved from `os.tmpdir()` to `~/.cache/opencode-browser-output` — the tmpfs `/tmp` on some systems runs under a per-user quota, and `EDQUOT` failures produced silent empty files
- Log file moved alongside the output directory (`plugin.log`)

### Fixed
- `writeFileSync` is now wrapped in try/catch and logs the error code, so disk/quota failures are no longer swallowed

## [1.1.0] - 2025-09-19

### Added
- Markdown table to HTML table conversion
- CSS styling for rendered tables (borders, header background, alternating row colors)

## [1.0.0] - 2025-09-19

### Added
- Initial release
- Opens final assistant output in system default browser
- Works on small screens — avoids terminal scrolling
- Opens only the last final response (not intermediate steps)
- URL auto-linking (clickable links with `target="_blank"`)
- Cross-platform: `xdg-open` (Linux), `open` (macOS), `start` (Windows)
- Session completion detection via `session.idle` event