#!/usr/bin/env node
/**
 * cline-watcher.js — opens Cline CLI session output in the dedicated
 * opencode-output Firefox window, like the OpenCode browser-output plugin.
 *
 * Why a watcher and not a Cline hook: the CLI's hook system is command-based
 * and its user-hook injection (--hooks-dir, workspace .cline/hooks) is not
 * documented and did not fire on 3.0.61 in tests; the VS Code extension port
 * needs VS Code, which is not installed. Cline appends every message to
 * ~/.cline/data/sessions/<id>/<id>.messages.json, so watching that file is
 * deterministic and needs no Cline internals.
 *
 * Fires once per completed assistant turn: the file is debounced (writes keep
 * arriving while a turn streams) and assistant output is settled per session
 * (intermediate messages between tool calls collapse into one window), then the
 * final assistant text is rendered into the same themed page the OpenCode
 * plugin produces and opened through the same launcher (DISPLAY/XAUTHORITY
 * recovery, dedicated profile).
 *
 * Usage:  node cline-watcher.js           (foreground, logs to watcher.log)
 *         bash cline-watcher.sh start|stop|status
 */
const {
  writeFileSync, readFileSync, existsSync, mkdirSync, appendFileSync,
  readdirSync, statSync, unlinkSync, copyFileSync, watch, renameSync,
} = require("fs");
const { spawn, execFileSync } = require("child_process");
const { homedir } = require("os");
const { join, basename } = require("path");

const HOME = homedir();
const SESSIONS_DIR = join(HOME, ".cline", "data", "sessions");
const SESSIONS_DB = join(HOME, ".cline", "data", "db", "sessions.db");
const CACHE_DIR = join(HOME, ".cache", "cline-browser-output");
const LOG_FILE = join(CACHE_DIR, "watcher.log");
const CLAIM_FILE = join(CACHE_DIR, "last-open.json");
const PID_FILE = join(CACHE_DIR, "watcher.pid");
const OUT_DIR = join(HOME, ".cache", "opencode-browser-output");
const LAUNCHER = join(HOME, ".local", "bin", "opencode-output-browser");
const MAX_FILES = 500;
const DEBOUNCE_MS = 1500;
// Wait this long after the last assistant message of a session before opening a
// window. A turn can emit several intermediate assistant messages between tool
// calls; the settle window collapses that burst into one window at the end of
// the turn (mirrors the compaction-window suppression in the OpenCode plugin).
const OPEN_SETTLE_MS = 2500;

mkdirSync(CACHE_DIR, { recursive: true });
mkdirSync(OUT_DIR, { recursive: true });

function log(...args) {
  try { appendFileSync(LOG_FILE, `[${new Date().toISOString()}] ${args.join(" ")}\n`); } catch {}
}

// ---- single instance (pidfile) -------------------------------------------
try {
  if (existsSync(PID_FILE)) {
    const old = Number(readFileSync(PID_FILE, "utf8"));
    if (old && old !== process.pid) {
      try { process.kill(old, 0); log("another watcher is running (pid", old + "), exiting"); process.exit(0); } catch {}
    }
  }
  writeFileSync(PID_FILE, String(process.pid));
} catch {}

function cleanup() { try { unlinkSync(PID_FILE); } catch {} }
process.on("exit", cleanup);
process.on("SIGINT", () => { cleanup(); process.exit(0); });
process.on("SIGTERM", () => { cleanup(); process.exit(0); });

// ---- shared config (same file the OpenCode plugin uses) -------------------
let config = { zoom: 0 };
try {
  const raw = readFileSync(join(HOME, ".config", "opencode-browser-output", "config.json"), "utf8");
  const parsed = JSON.parse(raw);
  if (parsed && typeof parsed === "object") config = { ...config, ...parsed };
} catch {}

// ---- markdown renderer (mirrors index.js so pages look identical) --------
function escapeHtml(s) {
  return s
    .replace(/&/g, "\u0026amp;")
    .replace(/</g, "\u0026lt;")
    .replace(/>/g, "\u0026gt;")
    .replace(/"/g, "\u0026quot;");
}
function parseRow(line) { return line.slice(1, -1).split("|").map((c) => c.trim()); }
function browserUrl(url) {
  try { return "opencode-open://" + encodeURIComponent(url); } catch { return url; }
}
const URL_RE = /(https?:\/\/[^\s"'<>()*`]+[^\s"'<>),.;:!?*_`])/g;
const BARE_DOMAIN_RE = /\b(?:www\.)?(?:[a-z0-9-]+\.)+(?:com|org|net|io|ai|dev|ru|app|co|xyz|info|me|tv|gg|edu|gov|de|fr|uk|cc|sh|to)\b/gi;
function linkifyText(text, anchors) {
  const add = (label, url) => {
    const token = `\u0000LINK${anchors.length}\u0000`;
    anchors.push(`<a href="${escapeHtml(browserUrl(url))}">${escapeHtml(label)}</a>`);
    return token;
  };
  text = text.replace(/\[([^\]]+)\]\(([^)]+)\)/g, (_, label, url) => add(label, url));
  text = text.replace(URL_RE, (url) => add(url, url));
  text = text.replace(BARE_DOMAIN_RE, (domain) => add(domain, `https://${domain}`));
  return text;
}
function inlineLinksHtml(text) {
  const anchors = [];
  return escapeHtml(linkifyText(text, anchors)).replace(/\u0000LINK(\d+)\u0000/g, (_, i) => anchors[+i]);
}
function tableLinesToHtml(lines) {
  if (lines.length < 2) return null;
  const separatorIdx = lines.findIndex((l) => /^\|[\s\-:|]+\|$/.test(l));
  if (separatorIdx === -1 || separatorIdx === lines.length - 1) return null;
  const headers = parseRow(lines[0]);
  const rows = lines.slice(separatorIdx + 1).map(parseRow).filter((r) => r.length === headers.length);
  if (rows.length === 0) return null;
  let html = "<table>";
  html += "<thead><tr>" + headers.map((h) => `<th>${inlineLinksHtml(h)}</th>`).join("") + "</tr></thead>";
  html += "<tbody>" + rows.map((r) => "<tr>" + r.map((c) => `<td>${inlineLinksHtml(c)}</td>`).join("") + "</tr>").join("") + "</tbody>";
  html += "</table>";
  return html;
}
function markdownTableToHtml(text) {
  const lines = text.split("\n");
  const result = [];
  let inTable = false;
  let tableLines = [];
  const flush = () => {
    if (tableLines.length) { const t = tableLinesToHtml(tableLines); if (t) result.push(t); }
    tableLines = []; inTable = false;
  };
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith("|") && trimmed.endsWith("|") && trimmed.includes("|")) {
      tableLines.push(trimmed); inTable = true;
    } else if (inTable) {
      flush(); result.push(line);
    } else {
      result.push(line);
    }
  }
  flush();
  return result.join("\n");
}
function markdownToHtml(text) {
  const tables = [];
  text = text.replace(/<table>[\s\S]*?<\/table>/g, (m) => {
    const token = `\u0000TABLE${tables.length}\u0000`;
    tables.push(m);
    return token;
  });
  const codeBlocks = [];
  text = text.replace(/```(\w*)[ \t]*\n([\s\S]*?)\n?```/g, (_, lang, code) => {
    const token = `\u0000CODE${codeBlocks.length}\u0000`;
    codeBlocks.push({ lang: lang || "", code: code.trim() });
    return token;
  });
  const anchors = [];
  text = linkifyText(text, anchors);
  const blockquotes = [];
  text = text.replace(/^(?:>|>)[ \t]?(.+)$/gm, (_, line) => {
    const token = `\u0000QUOTE${blockquotes.length}\u0000`;
    blockquotes.push(line);
    return token;
  });
  let html = escapeHtml(text);
  html = html.replace(/^###\s+(.+)$/gm, "<h3>$1</h3>");
  html = html.replace(/^##\s+(.+)$/gm, "<h2>$1</h2>");
  html = html.replace(/^#\s+(.+)$/gm, "<h1>$1</h1>");
  html = html.replace(/^\*\*\*(.+?)\*\*\*$/gm, "<strong><em>$1</em></strong>");
  html = html.replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>");
  html = html.replace(/__(.+?)__/g, "<strong>$1</strong>");
  html = html.replace(/\*(.+?)\*/g, "<em>$1</em>");
  html = html.replace(/_(.+?)_/g, "<em>$1</em>");
  html = html.replace(/`([^`\n]+)`/g, "<code>$1</code>");
  html = html.replace(/^---\s*$/gm, "<hr>");
  html = html.replace(/^[-*+]\s+(.+)$/gm, '<li class="ul">$1</li>');
  html = html.replace(/^\d+\.\s+(.+)$/gm, '<li class="ol">$1</li>');
  html = html.replace(/(?:<li class="ul">.*?<\/li>\n?)+/g, (m) => "<ul>" + m.replace(/\s*class="ul"/g, "").replace(/\n/g, "") + "</ul>");
  html = html.replace(/(?:<li class="ol">.*?<\/li>\n?)+/g, (m) => "<ol>" + m.replace(/\s*class="ol"/g, "").replace(/\n/g, "") + "</ol>");
  html = html.replace(/\n\n+/g, "</p><p>");
  html = "<p>" + html + "</p>";
  html = html.replace(/\u0000LINK(\d+)\u0000/g, (_, i) => anchors[+i]);
  html = html.replace(/\u0000CODE(\d+)\u0000/g, (_, i) => {
    const cb = codeBlocks[+i];
    const cls = cb.lang ? ` class="language-${cb.lang}"` : "";
    return `<pre><code${cls}>${escapeHtml(cb.code)}</code></pre>`;
  });
  html = html.replace(/\u0000QUOTE(\d+)\u0000/g, (_, i) => `<blockquote>${escapeHtml(blockquotes[+i])}</blockquote>`);
  html = html.replace(/\u0000TABLE(\d+)\u0000/g, (_, i) => tables[+i]);
  html = html.replace(/<p>\s*<\/p>/g, "");
  for (const tag of ["h1", "h2", "h3", "table", "ul", "ol", "blockquote", "pre", "hr"]) {
    html = html.replace(new RegExp(`<p>\\s*(<${tag}>)`, "g"), "$1");
    html = html.replace(new RegExp(`(</${tag}>)\\s*</p>`, "g"), "$1");
  }
  return html.split(/(<h[1-6]>[\s\S]*?<\/h[1-6]>)/g).map((part) => {
    if (/^<h[1-6]>/.test(part)) return part;
    let seen = 0;
    return part.replace(/<ol>([\s\S]*?)<\/ol>/g, (m, inner) => {
      const count = (inner.match(/<li>/g) || []).length;
      const out = seen ? `<ol start="${seen + 1}">${inner}</ol>` : m;
      seen += count;
      return out;
    });
  }).join("");
}

// ---- themes (same dirs the plugin searches) -------------------------------
const THEME_DIRS = [
  join(HOME, "Desktop", "themes", "html-themes"),
  join(HOME, "Desktop", "opencode-browser-output", "themes", "html-themes"),
  join(HOME, ".opencode", "plugin", "themes", "html-themes"),
];
const FALLBACK_LIGHT_VARS = `--bg: #fff; --fg: #111; --link: #06c; --muted: #666; --table-border: #ddd; --th-bg: #f5f5f5; --tr-even: #fafafa; --code-bg: #f4f4f4; --blockquote-border: #ccc; --hr-color: #eee;`;
const FALLBACK_DARK_VARS = `--bg: #1a1a1a; --fg: #e0e0e0; --link: #6ab0ff; --muted: #999; --table-border: #444; --th-bg: #2a2a2a; --tr-even: #222; --code-bg: #2a2a2a; --blockquote-border: #555; --hr-color: #333;`;

// ---- system color scheme (see index.js for the full rationale) -----------
// Firefox on this host reports dark content with a light GTK theme and ignores
// live switches, so pages never trust prefers-color-scheme: the scheme is read
// from the desktop settings at render time and scheme-server.cjs republishes
// it for the poller that flips the page on live switches.
const SCHEME_URL = `http://127.0.0.1:${process.env.OPENCODE_SCHEME_PORT || 7391}/scheme`;

function sessionBusEnv() {
  const candidates = [];
  if (process.env.XDG_RUNTIME_DIR) candidates.push(join(process.env.XDG_RUNTIME_DIR, "bus"));
  if (typeof process.getuid === "function") candidates.push(`/run/user/${process.getuid()}/bus`);
  for (const bus of candidates) {
    try {
      if (statSync(bus).isSocket()) return { ...process.env, DBUS_SESSION_BUS_ADDRESS: `unix:path=${bus}` };
    } catch {}
  }
  return process.env;
}

function readGSettings(schema, key, env) {
  try {
    const out = execFileSync("gsettings", ["get", schema, key], {
      env, encoding: "utf8", timeout: 2000, stdio: ["ignore", "pipe", "ignore"],
    });
    return out.trim().replace(/^'(.*)'$/, "$1");
  } catch {
    return "";
  }
}

function systemScheme() {
  const override = String(process.env.OPENCODE_OUTPUT_SCHEME || "").toLowerCase();
  if (override === "dark" || override === "light") return override;
  const env = sessionBusEnv();
  const theme = readGSettings("org.cinnamon.desktop.interface", "gtk-theme", env)
    || readGSettings("org.gnome.desktop.interface", "gtk-theme", env);
  if (/dark/i.test(theme)) return "dark";
  if (theme) return "light";
  const pref = readGSettings("org.gnome.desktop.interface", "color-scheme", env);
  return /prefer-dark/i.test(pref) ? "dark" : "light";
}
function loadTheme(name) {
  for (const base of THEME_DIRS) {
    try {
      const css = readFileSync(join(base, name), "utf8");
      const root = css.match(/:root\s*\{([\s\S]*?)\}/);
      if (!root) continue;
      return { vars: root[1].trim(), utilities: css.replace(/:root\s*\{[\s\S]*?\}/, "").trim() };
    } catch {}
  }
  return null;
}
function schemeCss(scheme) {
  const dark = loadTheme("earth-72.css");
  const light = loadTheme("earth-light.css");
  // Both palettes are always emitted, selected by the html class: light by
  // default, dark when the scheme says so (or when the poller adds .dark).
  if (!dark || !light) {
    return `
    :root { color-scheme: light; ${FALLBACK_LIGHT_VARS} }
    :root.dark { color-scheme: dark; ${FALLBACK_DARK_VARS} }
  `;
  }
  const pageVars = `
      --bg: var(--theme-background);
      --fg: var(--theme-foreground);
      --link: var(--theme-cursor);
      --muted: var(--theme-white);
      --table-border: color-mix(in srgb, var(--fg) 25%, var(--bg));
      --th-bg: color-mix(in srgb, var(--fg) 10%, var(--bg));
      --tr-even: color-mix(in srgb, var(--fg) 4%, var(--bg));
      --code-bg: color-mix(in srgb, var(--fg) 7%, var(--bg));
      --blockquote-border: color-mix(in srgb, var(--fg) 35%, var(--bg));
      --hr-color: color-mix(in srgb, var(--fg) 18%, var(--bg));`;
  return `
    :root { color-scheme: light; ${light.vars}${pageVars} }
    :root.dark { color-scheme: dark; ${dark.vars} }
    ${dark.utilities}
  `;
}

// Follows live system scheme switches while the page is open (the scheme
// service polls the desktop settings). The scheme baked into the HTML stays
// authoritative if the service is unavailable.
function schemeScript() {
  return `<script>
(() => {
  const root = document.documentElement;
  const apply = (scheme) => {
    if (scheme === "dark" || scheme === "light") root.classList.toggle("dark", scheme === "dark");
  };
  const poll = () => {
    fetch(${JSON.stringify(SCHEME_URL)}, { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => { if (d) apply(d.scheme); })
      .catch(() => {})
      .then(() => { window.setTimeout(poll, 1500); });
  };
  poll();
})();
</script>`;
}

// ---- zoom persistence (Firefox per-URL zoom x baked page zoom) -----------
function bakedZoom(file) {
  try { const m = readFileSync(file, "utf8").match(/html \{ zoom: ([0-9.]+);/); return m ? Number(m[1]) : 1; } catch { return 1; }
}
function browserZoom() {
  try {
    const base = join(HOME, ".mozilla", "firefox");
    let profiles = [];
    try { profiles = readdirSync(base).filter((d) => d.includes("opencode-output")); } catch {}
    let zoom = 1;
    for (const p of profiles) {
      const src = join(base, p, "content-prefs.sqlite");
      if (!existsSync(src)) continue;
      const tmp = join(CACHE_DIR, "content-prefs.copy.sqlite");
      try { copyFileSync(src, tmp); } catch { continue; }
      try {
        const out = execFileSync("sqlite3", [tmp,
          "SELECT g.name, p.value FROM prefs p JOIN groups g ON g.id = p.groupID JOIN settings s ON s.id = p.settingID WHERE s.name = 'browser.content.full-zoom' AND g.name LIKE '%opencode-browser-output%' ORDER BY p.timestamp DESC LIMIT 1",
        ], { encoding: "utf8", timeout: 5000 });
        for (const line of out.split("\n")) {
          const sep = line.indexOf("|");
          if (sep < 0) continue;
          const file = line.slice(0, sep).replace(/^file:\/\//, "");
          const value = Number(line.slice(sep + 1));
          if (!Number.isFinite(value) || value <= 0) continue;
          const effective = value * bakedZoom(file);
          if (Number.isFinite(effective) && effective >= 0.3 && effective <= 5) zoom = Math.max(zoom, effective);
        }
      } catch {}
      try { unlinkSync(tmp); } catch {}
    }
    return zoom;
  } catch { return 1; }
}

function prune() {
  try {
    const files = readdirSync(OUT_DIR)
      .filter((f) => f.startsWith("output-") && f.endsWith(".html"))
      .map((f) => ({ f, t: statSync(join(OUT_DIR, f)).mtimeMs }))
      .sort((a, b) => b.t - a.t);
    for (const { f } of files.slice(MAX_FILES)) unlinkSync(join(OUT_DIR, f));
  } catch {}
}

function openInBrowser(content, title) {
  if (!content || content.trim().length < 3) return;
  let zoom = Number(config.zoom) > 0 ? Number(config.zoom) : 1;
  if (!(Number(config.zoom) > 0)) zoom = browserZoom();
  const zoomStyle = zoom && zoom !== 1 ? `\n    html { zoom: ${zoom}; }` : "";
  const scheme = systemScheme();
  const html = `<!DOCTYPE html>
<html lang="en"${scheme === "dark" ? ' class="dark"' : ""}>
<head>
  <meta charset="UTF-8">
  <title>${escapeHtml(title || "Cline Output")}</title>
  <style>${zoomStyle}${schemeCss(scheme)}
    html, body { font-family: system-ui, -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; padding: 0.5rem 0.75rem; line-height: 1.7; background: var(--bg); color: var(--fg); max-width: none; margin: 0; overflow-wrap: break-word; }
    a { color: var(--link); text-decoration: none; }
    a:hover { text-decoration: underline; }
    h1 { font-size: 1.8rem; font-weight: 600; margin: 1.5rem 0 0.5rem; border-bottom: 1px solid var(--hr-color); padding-bottom: 0.3rem; }
    h2 { font-size: 1.5rem; font-weight: 600; margin: 1.3rem 0 0.5rem; }
    h3 { font-size: 1.25rem; font-weight: 600; margin: 1rem 0 0.4rem; }
    strong { font-weight: 600; }
    em { font-style: italic; }
    code { font-family: 'SF Mono', 'Monaco', 'Inconsolata', 'Fira Mono', monospace; font-size: 0.9em; background: var(--code-bg); padding: 0.15rem 0.4rem; border-radius: 4px; overflow-wrap: anywhere; }
    pre { margin: 1rem 0; padding: 1rem; background: var(--code-bg); border: 1px solid var(--table-border); border-radius: 6px; white-space: pre-wrap; overflow-wrap: break-word; word-break: break-word; }
    pre code { background: transparent; padding: 0; line-height: 1.6; }
    .language-javascript, .language-js, .language-python, .language-py, .language-json { color: var(--theme-yellow); }
    .language-typescript, .language-ts, .language-go, .language-css { color: var(--theme-bright-cyan); }
    .language-rust, .language-rs, .language-bash, .language-sh, .language-markdown, .language-md { color: var(--theme-bright-green); }
    .language-html, .language-xml { color: var(--theme-bright-blue); }
    blockquote { margin: 1rem 0; padding: 0 1rem; border-left: 3px solid var(--blockquote-border); color: var(--muted); font-style: italic; }
    ul, ol { margin: 0.5rem 0 0.5rem 1.5rem; }
    li { margin: 0.25rem 0; }
    li::marker { color: var(--muted); }
    table { border-collapse: collapse; width: 100%; margin: 1rem 0; font-size: 0.95rem; }
    th, td { border: 1px solid var(--table-border); padding: 0.5rem 0.75rem; text-align: left; word-break: break-word; }
    th { background-color: var(--th-bg); font-weight: 600; }
    tr:nth-child(even) { background-color: var(--tr-even); }
    hr { border: none; border-top: 1px solid var(--hr-color); margin: 1.5rem 0; }
    p { margin: 0.5rem 0; }
    p:first-child, h1:first-child, h2:first-child, h3:first-child { margin-top: 0; }
  </style>
</head>
<body>${markdownToHtml(markdownTableToHtml(content))}${schemeScript()}</body>
</html>`;
  prune();
  const file = join(OUT_DIR, `output-${Date.now()}.html`);
  try { writeFileSync(file, html); } catch (e) { log("Failed to write file:", e.code, e.message); return; }
  const cmd = existsSync(LAUNCHER) ? `"${LAUNCHER}" "${file}"` : `xdg-open "${file}"`;
  try {
    const child = spawn(cmd, { shell: true, stdio: "ignore" });
    child.on("error", (e) => log("Failed to open browser:", e.message));
    child.on("exit", (code) => {
      if (code === 0) log("Opened:", file);
      else log("Failed to open browser: launcher exit", code, "(see ~/.cache/opencode-browser-output/launcher.log)");
    });
  } catch (e) { log("Failed to open browser:", e.message); }
}

// ---- session label (sessions.db has no title column: use the user prompt) -
const labelCache = new Map();
function sessionLabel(sessionId) {
  if (!sessionId) return "";
  if (labelCache.has(sessionId)) return labelCache.get(sessionId);
  let label = "";
  try {
    const q = "select prompt, is_subagent from sessions where session_id = '" + sessionId.replace(/'/g, "''") + "' limit 1";
    const out = execFileSync("sqlite3", [SESSIONS_DB, "-json", q], { encoding: "utf8", timeout: 5000 });
    const rows = JSON.parse(out || "[]");
    const row = Array.isArray(rows) && rows[0] ? rows[0] : null;
    if (row) {
      if (Number(row.is_subagent) === 1) { labelCache.set(sessionId, "\u0000subagent"); return "\u0000subagent"; }
      label = String(row.prompt || "")
        .replace(/<\/?user_input[^>]*>/g, "")
        .replace(/\s+/g, " ")
        .trim();
      if (label.length > 60) label = label.slice(0, 57) + "...";
    }
  } catch {}
  labelCache.set(sessionId, label);
  return label;
}

// ---- watcher --------------------------------------------------------------
const lastOpened = new Map(); // sessionKey -> signature
function lastOpenedKey(sessionKey) {
  try {
    const cur = JSON.parse(readFileSync(CLAIM_FILE, "utf8") || "{}");
    return typeof cur.key === "string" ? cur.key : "";
  } catch { return ""; }
}
function rememberOpened(key) {
  try { writeFileSync(CLAIM_FILE, JSON.stringify({ key, ts: Date.now() })); } catch {}
}

function assistantTextOf(message) {
  if (!message || message.role !== "assistant") return "";
  const parts = Array.isArray(message.content) ? message.content : [];
  return parts.filter((p) => p && p.type === "text" && typeof p.text === "string").map((p) => p.text).join("\n\n").trim();
}

// Per-session settle debounce: collapse intermediate assistant messages
// (between tool calls) of one turn into a single window open after quiet.
const pendingOpen = new Map(); // sessionKey -> { timer, sig, text, label, lastId }

function cancelPending(sessionKey) {
  const entry = pendingOpen.get(sessionKey);
  if (entry) { clearTimeout(entry.timer); pendingOpen.delete(sessionKey); }
}

function doOpen(sessionKey, lastId, sig, text, label) {
  if (lastOpened.get(sessionKey) === sig) return;
  // safety net: another instance already opened this exact output.
  try {
    const cur = JSON.parse(readFileSync(CLAIM_FILE, "utf8") || "{}");
    if (typeof cur.key === "string" && cur.key === sig) return;
  } catch {}
  lastOpened.set(sessionKey, sig);
  rememberOpened(sig);
  log("SESSION:", sessionKey, "msg:", lastId || "?", "len:", text.length, "label:", label);
  openInBrowser(text, label);
}

function scheduleOpen(sessionKey, text, lastId, label) {
  cancelPending(sessionKey);
  const sig = `${sessionKey}#${lastId || ""}#${text.length}`;
  const timer = setTimeout(() => {
    pendingOpen.delete(sessionKey);
    doOpen(sessionKey, lastId, sig, text, label);
  }, OPEN_SETTLE_MS);
  pendingOpen.set(sessionKey, { timer, sig, text, label });
}

function processFile(file) {
  let data;
  try { data = JSON.parse(readFileSync(file, "utf8")); } catch { return; }
  const messages = Array.isArray(data.messages) ? data.messages : [];
  if (messages.length === 0) return;
  const sessionKey = data.sessionId || basename(file).replace(/\.messages\.json$/, "");
  // Subagent sessions produce output too; they must not open a window.
  if (sessionLabel(sessionKey) === "\u0000subagent") return;
  const last = messages[messages.length - 1];
  // A turn is still streaming when the last message is the user's prompt or a
  // tool result; the assistant text only settles when it is the last message.
  if (!last || last.role !== "assistant") return;
  const text = assistantTextOf(last);
  if (text.length < 3) return;
  const label = sessionLabel(sessionKey) || `Cline Output — ${sessionKey}`;
  // Don't open immediately: intermediate assistant messages between tool calls
  // are part of the same turn. Wait for the session to go quiet so the burst
  // collapses into one window at end of turn.
  scheduleOpen(sessionKey, text, last.id || last.ts || "", label);
}

const debounce = new Map(); // file -> timer
function schedule(file) {
  const prev = debounce.get(file);
  if (prev) clearTimeout(prev);
  debounce.set(file, setTimeout(() => {
    debounce.delete(file);
    try { processFile(file); } catch (e) { log("process error:", e.message); }
  }, DEBOUNCE_MS));
}

// Seed: remember the current last assistant message of every existing session
// so a restart does not re-open old output.
try {
  for (const d of readdirSync(SESSIONS_DIR)) {
    const f = join(SESSIONS_DIR, d, `${d}.messages.json`);
    if (!existsSync(f)) continue;
    try {
      const data = JSON.parse(readFileSync(f, "utf8"));
      const msgs = Array.isArray(data.messages) ? data.messages : [];
      const last = msgs[msgs.length - 1];
      if (last && last.role === "assistant") {
        lastOpened.set(data.sessionId || d, `${data.sessionId || d}#${last.id || last.ts || ""}#${assistantTextOf(last).length}`);
      }
    } catch {}
  }
  log("watcher started, seeded", lastOpened.size, "sessions");
} catch (e) { log("seed failed:", e.message); }

let watcher;
try {
  watcher = watch(SESSIONS_DIR, { recursive: true }, (eventType, filename) => {
    if (!filename || !String(filename).endsWith(".messages.json")) return;
    const file = join(SESSIONS_DIR, String(filename));
    if (!existsSync(file)) return;
    schedule(file);
  });
  watcher.on("error", (e) => log("watch error:", e.message));
} catch (e) {
  // fs.watch recursive unsupported here: fall back to polling mtimes.
  log("fs.watch failed, falling back to polling:", e.message);
  const seen = new Map();
  setInterval(() => {
    try {
      for (const d of readdirSync(SESSIONS_DIR)) {
        const f = join(SESSIONS_DIR, d, `${d}.messages.json`);
        if (!existsSync(f)) continue;
        const m = statSync(f).mtimeMs;
        if (seen.get(f) !== m) { seen.set(f, m); schedule(f); }
      }
    } catch {}
  }, 1000);
}

log("watching", SESSIONS_DIR);