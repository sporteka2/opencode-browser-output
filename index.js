import { writeFileSync, readFileSync, copyFileSync, existsSync, mkdirSync, appendFileSync, readdirSync, statSync, unlinkSync } from "fs";
import { execFileSync, spawn } from "child_process";
import { homedir } from "os";
import { join } from "path";

// V2: text blocks are streamed as session.text.delta / session.text.ended.
// Keyed by `${assistantMessageID}#${ordinal}`, with lastKey pointing at the
// most recent block. Only the root session's final step opens a window:
// subagent sessions also emit terminal steps, which caused intermediate output.
const texts = new Map();
const childSessions = new Set();
// sessionID -> last text key seen for that session (questions can belong to a
// different session than the one that produced the previous output window).
const lastTextBySession = new Map();
// sessionID -> all text keys seen for that session, so an idle event only
// clears that session's buffers instead of wiping other running sessions.
const keysBySession = new Map();
function trackSessionKey(sessionID, key) {
  if (!sessionID) return;
  let set = keysBySession.get(sessionID);
  if (!set) {
    set = new Set();
    keysBySession.set(sessionID, set);
  }
  set.add(key);
}
// Compaction streams its summary like a normal assistant message and then ends
// the execution, which used to open a browser window with the summary text —
// output the user never asked for. Track sessions that are compacting and the
// text keys produced during that window, and never open those.
const compactingSessions = new Set();
const compactionKeys = new Set();
// sessionID -> text keys that existed when compaction started. Mid-turn
// auto-compaction keeps streaming the turn's own message; only keys that first
// appear during the compaction window (the summary) may be suppressed.
const compactionBaseKeys = new Map();
// A step ended with finish="length" is cut off before the step completes:
// in practice it is often just the assistant's short preamble before it
// continues with tool calls and a later, real answer. Opening it immediately
// produces a window with only that preamble. Hold such text per session until
// the turn settles: newer text drops the preamble, and if nothing newer
// arrives, flushDeferred opens it as a fallback so no output is lost.
const deferredSteps = new Map();
function dropDeferred(sessionID, reason) {
  if (!sessionID || !deferredSteps.has(sessionID)) return;
  const key = deferredSteps.get(sessionID);
  deferredSteps.delete(sessionID);
  debugLog("DROP deferred (" + reason + "):", key);
}
// Background shell handling: an assistant can start a background shell and
// end its turn with a short status note ("жду результат…"); OpenCode injects
// the shell result later as a synthetic message and resumes the session. The
// status note is not the final answer, so its window must not open. Track
// running shells per session and remember which text keys were held back.
const activeShells = new Map(); // sessionID -> running shell count
const shellSessions = new Map(); // shell id -> sessionID
const shellWait = new Set(); // sessions with a background shell started this turn
const shellWaitKeys = new Set(); // text keys held back while waiting for a shell
// The shell tool marks background commands in its input with `background: true`.
// The assistant often ends its step with a status note right after such a call
// and OpenCode delivers the shell's result later as a synthetic message that
// resumes the session. Track those calls and hold the note until the result
// arrives, so only the real answer opens.
const bgShellWait = new Set(); // sessionID awaiting a background shell's result
const bgShellCallMessage = new Map(); // sessionID -> message that called the shell
const bgShellHeldMessage = new Map(); // sessionID -> held status-note message id
function clearBgShellWait(sessionID, why) {
  if (!sessionID || !bgShellWait.has(sessionID)) return;
  bgShellWait.delete(sessionID);
  bgShellCallMessage.delete(sessionID);
  bgShellHeldMessage.delete(sessionID);
  debugLog("BG SHELL WAIT CLEARED (" + why + "):", sessionID);
}
// A different assistant message after the held status note (with no shell
// still running) means the session moved on — the real follow-up answer.
function noteBgShellText(sessionID, key) {
  if (!sessionID || !bgShellWait.has(sessionID)) return;
  const msgID = String(key).split("#")[0];
  // The text of the tool-call message itself precedes the tool result; the
  // status note is the message generated after it.
  if (msgID === bgShellCallMessage.get(sessionID)) return;
  const held = bgShellHeldMessage.get(sessionID);
  if (!held) {
    // First text after the background shell call is the status note: hold it.
    bgShellHeldMessage.set(sessionID, msgID);
    return;
  }
  if (msgID === held) return;
  if (activeShells.has(sessionID)) return;
  clearBgShellWait(sessionID, "new message " + msgID);
}
function rememberShellWaitKey(key) {
  shellWaitKeys.add(key);
  if (shellWaitKeys.size > 500) {
    for (const k of shellWaitKeys) {
      if (shellWaitKeys.size <= 250) break;
      shellWaitKeys.delete(k);
    }
  }
}
function markCompactionKey(sessionID, key) {
  if (!sessionID || !compactingSessions.has(sessionID)) return;
  const base = compactionBaseKeys.get(sessionID);
  if (base && base.has(key)) return;
  compactionKeys.add(key);
}
let lastKey = null;
let openedKey = null;
// SessionID of the last event seen, resolved to a session title for the label.
let lastSessionID = null;
const titles = new Map();
let pluginCtx = null;

// Resolves a sessionID to its title (falls back to the last known title, then
// to the raw ID when the session cannot be read).
async function sessionLabel(sessionID) {
  if (!sessionID) return "";
  let title = "";
  try {
    const session = await pluginCtx.session.get({ sessionID });
    title = session?.title || "";
    if (title) titles.set(sessionID, title);
  } catch {}
  const label = title || titles.get(sessionID) || sessionID;
  // OpenCode renames a session "auto-recovery from <id>" when it recovers a
  // hung step. That is not a session name, so fall back to the default title.
  return /^auto-?recovery\b/i.test(label) ? "" : label;
}

// Subagents emit terminal steps too; their output must not open a window.
async function isChildSession(sessionID) {
  if (!sessionID) return false;
  if (childSessions.has(sessionID)) return true;
  try {
    const session = await pluginCtx.session.get({ sessionID });
    if (session?.parentID) {
      childSessions.add(sessionID);
      return true;
    }
  } catch {}
  return false;
}

// Tool names that ask the user a question (OpenCode built-in `question` tool
// and the question tools provided by the octto plugin).
const QUESTION_TOOLS = new Set([
  "question",
  "pick_one", "pick_many", "confirm", "rank", "rate",
  "ask_text", "ask_image", "ask_file", "ask_code",
  "show_diff", "show_plan", "show_options", "review_section",
  "thumbs", "emoji_react", "slider",
]);
// id -> tool name, from session.tool.input.started (session.tool.called omits it).
const toolNames = new Map();

const dir = join(homedir(), ".cache", "opencode-browser-output");
const LOG_FILE = join(dir, "plugin.log");
const CLAIM_FILE = join(dir, "last-open.json");
const CONFIG_FILE = join(homedir(), ".config", "opencode-browser-output", "config.json");
// Errors/interrupts are opt-in: a failing provider (e.g. repeated DNS errors)
// otherwise opens a window on every failed request.
let config = { openErrors: false };
try {
  mkdirSync(join(homedir(), ".config", "opencode-browser-output"), { recursive: true });
  const raw = readFileSync(CONFIG_FILE, "utf8");
  const parsed = JSON.parse(raw);
  if (parsed && typeof parsed === "object") config = { ...config, ...parsed };
} catch {}
try {
  writeFileSync(CONFIG_FILE, JSON.stringify(config, null, 2) + "\n");
} catch {}
debugLog("CONFIG:", JSON.stringify(config));
const CLAIM_TTL = 15000;
const MAX_FILES = 500;
mkdirSync(dir, { recursive: true });

// OpenCode loads one plugin instance per active location (directory), and every
// instance subscribes to the same global event stream. Cross-instance claim so
// only the first instance opens the browser for a given message.
function claimOpen(key) {
  const payload = JSON.stringify({ key, ts: Date.now() });
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      writeFileSync(CLAIM_FILE, payload, { flag: "wx" });
      return true;
    } catch (e) {
      if (e.code !== "EEXIST") return true;
      try {
        const cur = JSON.parse(readFileSync(CLAIM_FILE, "utf8"));
        if (cur.key === key && Date.now() - cur.ts < CLAIM_TTL) return false;
      } catch {}
      try { unlinkSync(CLAIM_FILE); } catch {}
    }
  }
  return true;
}

function debugLog(...args) {
  try { appendFileSync(LOG_FILE, `[${new Date().toISOString()}] ${args.join(" ")}\n`); } catch {}
}

function prune() {
  try {
    const files = readdirSync(dir)
      .filter((f) => f.startsWith("output-") && f.endsWith(".html"))
      .map((f) => ({ f, t: statSync(join(dir, f)).mtimeMs }))
      .sort((a, b) => b.t - a.t);
    for (const { f } of files.slice(MAX_FILES)) unlinkSync(join(dir, f));
  } catch {}
}

function escapeHtml(s) {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function markdownTableToHtml(text) {
  const lines = text.split("\n");
  const result = [];
  let inTable = false;
  let tableLines = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();

    if (trimmed.startsWith("|") && trimmed.endsWith("|") && trimmed.includes("|")) {
      tableLines.push(trimmed);
      inTable = true;
    } else if (inTable) {
      const htmlTable = tableLinesToHtml(tableLines);
      if (htmlTable) {
        result.push(htmlTable);
      }
      tableLines = [];
      inTable = false;
      result.push(line);
    } else {
      result.push(line);
    }
  }

  if (tableLines.length > 0) {
    const htmlTable = tableLinesToHtml(tableLines);
    if (htmlTable) {
      result.push(htmlTable);
    }
  }

  return result.join("\n");
}

function tableLinesToHtml(lines) {
  if (lines.length < 2) return null;

  const separatorIdx = lines.findIndex(l => l.match(/^\|[\s\-:|]+\|$/));
  if (separatorIdx === -1 || separatorIdx === lines.length - 1) return null;

  const headers = parseRow(lines[0]);
  const rows = lines.slice(separatorIdx + 1).map(parseRow).filter(r => r.length === headers.length);

  if (rows.length === 0) return null;

  let html = "<table>";
  html += "<thead><tr>" + headers.map(h => `<th>${inlineLinksHtml(h)}</th>`).join("") + "</tr></thead>";
  html += "<tbody>" + rows.map(r => "<tr>" + r.map(c => `<td>${inlineLinksHtml(c)}</td>`).join("") + "</tr>").join("") + "</tbody>";
  html += "</table>";
  return html;
}

function parseRow(line) {
  return line.slice(1, -1).split("|").map(c => c.trim());
}

// Links leave through a URI scheme handled by opencode-open-url (see
// ~/.local/share/applications/opencode-output-protocol.desktop), which runs
// xdg-open, so they open in the default browser instead of the minimal window.
function browserUrl(url) {
  try {
    return "opencode-open://" + encodeURIComponent(url);
  } catch {
    return url;
  }
}

const URL_RE = /(https?:\/\/[^\s"'<>()*`]+[^\s"'<>),.;:!?*_`])/g;
// Bare domains (uncloseai.com, g4f.dev, ...) are links too.
const BARE_DOMAIN_RE = /\b(?:www\.)?(?:[a-z0-9-]+\.)+(?:com|org|net|io|ai|dev|ru|app|co|xyz|info|me|tv|gg|edu|gov|de|fr|uk|cc|sh|to)\b/gi;

// Replace markdown links, URLs and bare domains with \u0000LINKn\u0000 tokens,
// pushing the ready <a> tags into `anchors`. Shared by prose and table cells.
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

// Table cells bypass markdownToHtml, so linkify them here.
function inlineLinksHtml(text) {
  const anchors = [];
  return escapeHtml(linkifyText(text, anchors)).replace(/\u0000LINK(\d+)\u0000/g, (_, i) => anchors[+i]);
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

  // A bare `>` is an empty blockquote line, not content: it must not survive as
  // a literal `>` after escaping. The regex therefore captures zero-length
  // lines too, and the replacement drops them.
  const blockquotes = [];
  text = text.replace(/^(?:&gt;|>)[ \t]*(.*)$/gm, (_, line) => {
    const token = `\u0000QUOTE${blockquotes.length}\u0000`;
    blockquotes.push(line);
    return token;
  });

  let html = escapeHtml(text);

  html = html.replace(/^###\s+(.+)$/gm, "<h3>$1</h3>");
  html = html.replace(/^##\s+(.+)$/gm, "<h2>$1</h2>");
  html = html.replace(/^#\s+(.+)$/gm, "<h1>$1</h1>");

  html = html.replace(/^\*\*\*(.+?)\*\*\*$/gm, "<strong><em>$1</em></strong>");
  html = html.replace(/^___(.+?)___$/gm, "<strong><em>$1</em></strong>");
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
  html = html.replace(/\u0000QUOTE(\d+)\u0000/g, (_, i) => {
    const quoted = blockquotes[+i];
    // Empty `>` lines become nothing: a visible empty block or a stray `>`
    // would be noise where the source only intended a blank quote line.
    return quoted.trim() ? `<blockquote>${escapeHtml(quoted)}</blockquote>` : "";
  });
  html = html.replace(/\u0000TABLE(\d+)\u0000/g, (_, i) => tables[+i]);

  html = html.replace(/<p>\s*<\/p>/g, "");
  html = html.replace(/<p>\s*(<h[1-6]>)/g, "$1");
  html = html.replace(/(<\/h[1-6]>)\s*<\/p>/g, "$1");
  html = html.replace(/<p>\s*(<table>)/g, "$1");
  html = html.replace(/(<\/table>)\s*<\/p>/g, "$1");
  html = html.replace(/<p>\s*(<ul>)/g, "$1");
  html = html.replace(/(<\/ul>)\s*<\/p>/g, "$1");
  html = html.replace(/<p>\s*(<ol>)/g, "$1");
  html = html.replace(/(<\/ol>)\s*<\/p>/g, "$1");
  html = html.replace(/<p>\s*(<blockquote>)/g, "$1");
  html = html.replace(/(<\/blockquote>)\s*<\/p>/g, "$1");
  html = html.replace(/<p>\s*(<pre>)/g, "$1");
  html = html.replace(/(<\/pre>)\s*<\/p>/g, "$1");
  html = html.replace(/<p>\s*(<hr>)/g, "$1");

  // Markdown often writes every item as "1." with blank lines between them.
  // Each blank line produced its own <ol>, so every item rendered as "1".
  // Continue numbering across those lists within a section; a heading starts
  // a new section and resets the counter.
  html = html
    .split(/(<h[1-6]>[\s\S]*?<\/h[1-6]>)/g)
    .map((part) => {
      if (/^<h[1-6]>/.test(part)) return part;
      let seen = 0;
      return part.replace(/<ol>([\s\S]*?)<\/ol>/g, (m, inner) => {
        const count = (inner.match(/<li>/g) || []).length;
        const out = seen ? `<ol start="${seen + 1}">${inner}</ol>` : m;
        seen += count;
        return out;
      });
    })
    .join("");

  return html;
}


// Error payloads arrive as objects ({type, message, status, response}).
// Renders them as readable text instead of "[object Object]".
function formatError(err, fallback) {
  if (!err) return fallback;
  if (typeof err === "string") return err;
  if (typeof err.message === "string" || err.type) {
    const head = [err.type, err.message].filter(Boolean).join(": ");
    const extras = {};
    for (const k of Object.keys(err)) {
      if (k !== "type" && k !== "message") extras[k] = err[k];
    }
    let tail = "";
    if (Object.keys(extras).length > 0) {
      try { tail = "\n\n" + JSON.stringify(extras, null, 2); } catch {}
    }
    return (head || fallback) + tail.slice(0, 2000);
  }
  try {
    const json = JSON.stringify(err, null, 2);
    if (json) return json.slice(0, 2000);
  } catch {}
  return fallback;
}

// Firefox keeps its zoom per full URL, so a fresh output page would always
// start at 100%. Read the last zoom the user set on any output page from
// Firefox's content-prefs.sqlite and bake it into the new page, so the scale
// carries over. The page itself is zoomed, Firefox's own per-URL zoom stays 1.
// Effective zoom = browser zoom x the zoom baked into that page, because
// Firefox's own per-URL zoom starts at 1 for every new output file.
async function lastBrowserZoom() {
  try {
    const mod = await import("bun:sqlite");
    const base = join(homedir(), ".mozilla", "firefox");
    const baked = (file) => {
      try {
        const m = readFileSync(file, "utf8").match(/html \{ zoom: ([0-9.]+);/);
        return m ? Number(m[1]) : 1;
      } catch {
        return 1;
      }
    };
    let zoom = 1;
    let profiles = [];
    try {
      profiles = readdirSync(base).filter((d) => d.includes("opencode-output"));
    } catch {}
    for (const p of profiles) {
      const src = join(base, p, "content-prefs.sqlite");
      if (!existsSync(src)) continue;
      const tmp = join(dir, "content-prefs.copy.sqlite");
      try {
        copyFileSync(src, tmp);
      } catch {
        continue;
      }
      try {
        const db = new mod.Database(tmp, { readonly: true });
        const rows = db
          .query(
            "SELECT g.name AS name, p.value AS value, p.timestamp AS ts FROM prefs p JOIN groups g ON g.id = p.groupID JOIN settings s ON s.id = p.settingID WHERE s.name = 'browser.content.full-zoom' AND g.name LIKE '%opencode-browser-output%' ORDER BY p.timestamp DESC LIMIT 1",
          )
          .all();
        db.close();
        for (const r of rows) {
          const browserZoom = Number(r.value);
          if (!Number.isFinite(browserZoom) || browserZoom <= 0) continue;
          const file = String(r.name).replace(/^file:\/\//, "");
          const effective = browserZoom * baked(file);
          if (Number.isFinite(effective) && effective >= 0.3 && effective <= 5) zoom = Math.max(zoom, effective);
        }
      } catch {}
      try { unlinkSync(tmp); } catch {}
    }
    return zoom;
  } catch {
    return 1;
  }
}

// HTML themes from ~/Desktop/themes/html-themes (a bundled copy is used if the
// Desktop files are unavailable). Each file defines :root variables and the
// same .terminal / .theme-* utility classes; only the variables differ.
const THEME_DIRS = [
  join(homedir(), "Desktop", "themes", "html-themes"),
  join(homedir(), "Desktop", "opencode-browser-output", "themes", "html-themes"),
  join(homedir(), ".opencode", "plugin", "themes", "html-themes"),
];
const FALLBACK_LIGHT_VARS = `--bg: #fff; --fg: #111; --link: #06c; --muted: #666; --table-border: #ddd; --th-bg: #f5f5f5; --tr-even: #fafafa; --code-bg: #f4f4f4; --blockquote-border: #ccc; --hr-color: #eee;`;
const FALLBACK_DARK_VARS = `--bg: #1a1a1a; --fg: #e0e0e0; --link: #6ab0ff; --muted: #999; --table-border: #444; --th-bg: #2a2a2a; --tr-even: #222; --code-bg: #2a2a2a; --blockquote-border: #555; --hr-color: #333;`;

// ---- system color scheme --------------------------------------------------
// The page must not rely on prefers-color-scheme: Firefox on this host reports
// dark content even with a light GTK theme and ignores live scheme switches
// (its own detection is broken here). Instead the scheme is read from the
// desktop settings at render time, and scheme-server.cjs republishes it for
// the poller that flips the page when the user switches the system scheme.
const SCHEME_URL = `http://127.0.0.1:${process.env.OPENCODE_SCHEME_PORT || 7391}/scheme`;

// The plugin runs inside OpenCode, whose D-Bus session may not be the
// graphical one; gsettings only sees the desktop's values on the latter.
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
  // Cinnamon keeps the real GTK theme in its own schema (its settings daemon
  // reads it), and the theme name carries the variant: Mint-Y-Dark-Islamic.
  const theme = readGSettings("org.cinnamon.desktop.interface", "gtk-theme", env)
    || readGSettings("org.gnome.desktop.interface", "gtk-theme", env);
  if (/dark/i.test(theme)) return "dark";
  if (theme) return "light";
  // GNOME-style desktops expose an explicit preference instead.
  const pref = readGSettings("org.gnome.desktop.interface", "color-scheme", env);
  return /prefer-dark/i.test(pref) ? "dark" : "light";
}
function loadTheme(name) {
  for (const base of THEME_DIRS) {
    try {
      const css = readFileSync(join(base, name), "utf8");
      const root = css.match(/:root\s*\{([\s\S]*?)\}/);
      if (!root) continue;
      return {
        vars: root[1].trim(),
        utilities: css.replace(/:root\s*\{[\s\S]*?\}/, "").trim(),
      };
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

// Tables in an output can be wider than the window. Wrap each one in a scrolling
// container so it stays a table on every window size: wide tables keep their
// columns and scroll horizontally inside the page instead of stretching the
// document or being squeezed into unreadable columns. This runs on the rendered
// DOM, so tables that came from markdown, raw HTML or an older output are all
// adapted the same way.
function tableFitScript() {
  return `<script>
(() => {
  document.querySelectorAll("table").forEach((table) => {
    const parent = table.parentElement;
    if (!parent) return;
    if (parent.classList.contains("table-wrap")) return;
    const wrap = document.createElement("div");
    wrap.className = "table-wrap";
    parent.insertBefore(wrap, table);
    wrap.appendChild(table);
  });
})();
</script>`;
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
    // Never cache: the service answers with the current scheme every time.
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

async function openInBrowser(content, label) {
  if (!content || content.trim().length < 3) return;

  const zoom = await lastBrowserZoom();
  const zoomStyle = zoom && zoom !== 1 ? `\n    html { zoom: ${zoom}; }` : "";
  const scheme = systemScheme();

  const withTables = markdownTableToHtml(content);
  const processedContent = markdownToHtml(withTables);

  // The session name goes to the window title, not onto the page.
  const title = (label && label.trim()) || "OpenCode Output";

  const html = `<!DOCTYPE html>
<html lang="en"${scheme === "dark" ? ' class="dark"' : ""}>
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${escapeHtml(title)}</title>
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
    /* Syntax colors follow the active theme's ANSI palette. */
    .language-javascript, .language-js, .language-python, .language-py, .language-json { color: var(--theme-yellow); }
    .language-typescript, .language-ts, .language-go, .language-css { color: var(--theme-bright-cyan); }
    .language-rust, .language-rs, .language-bash, .language-sh, .language-markdown, .language-md { color: var(--theme-bright-green); }
    .language-html, .language-xml { color: var(--theme-bright-blue); }
    blockquote { margin: 1rem 0; padding: 0 1rem; border-left: 3px solid var(--blockquote-border); color: var(--muted); font-style: italic; }
    ul, ol { margin: 0.5rem 0 0.5rem 1.5rem; }
    li { margin: 0.25rem 0; }
    li::marker { color: var(--muted); }
    .table-wrap { margin: 1rem 0; max-width: 100%; overflow-x: auto; }
    table { border-collapse: collapse; width: 100%; margin: 0; font-size: 0.95rem; }
    /* Cell text must wrap instead of forcing one long line: normal white-space,
       soft breaks at any character for unbreakable tokens (URLs, long words) and
       a hard break-word fallback. The wrapper still scrolls only when a cell's
       unbreakable min-content is wider than the viewport. */
    th, td { border: 1px solid var(--table-border); padding: 0.5rem 0.75rem; text-align: left; white-space: normal; overflow-wrap: anywhere; word-break: break-word; }
    th { background-color: var(--th-bg); font-weight: 600; }
    tr:nth-child(even) { background-color: var(--tr-even); }
    /* Small viewports: the table stays a table, but cell padding shrinks so more
       of the wrapped text fits on screen. */
    @media (max-width: 700px) {
      th, td { padding: 0.4rem 0.55rem; }
    }
    hr { border: none; border-top: 1px solid var(--hr-color); margin: 1.5rem 0; }
    p { margin: 0.5rem 0; }
    p:first-child, h1:first-child, h2:first-child, h3:first-child { margin-top: 0; }
  </style>
</head>
<body>${processedContent}${tableFitScript()}${schemeScript()}</body>
</html>`;

  prune();
  // One file per output: refreshing a window must keep showing that output,
  // so the page can never be overwritten by a later one.
  const file = join(dir, `output-${Date.now()}.html`);
  try {
    writeFileSync(file, html);
  } catch (e) {
    debugLog("Failed to write file:", e.code, e.message);
    return;
  }

  let cmd;
  if (process.platform === "win32") {
    cmd = `start "" "${file}"`;
  } else if (process.platform === "darwin") {
    cmd = `open "${file}"`;
  } else {
    // Dedicated Firefox profile gives these windows their own WM_CLASS, so the
    // Cinnamon panel groups them under their own icon instead of merging them
    // into the main Firefox group. Falls back to the default browser handler.
    const LAUNCHER = join(homedir(), ".local", "bin", "opencode-output-browser");
    cmd = existsSync(LAUNCHER) ? `"${LAUNCHER}" "${file}"` : `xdg-open "${file}"`;
  }
  // Fire-and-forget: execSync(xdg-open) blocked the event loop for up to its
  // timeout and died with ETIMEDOUT whenever the browser is busy — the file
  // was already written, so the launch itself must not be able to fail the open.
  // Not detached: the launcher exits once the window shows the page (or after
  // its wait loop with code 1), so its exit code tells us whether a window really
  // opened.
  try {
    const child = spawn(cmd, { shell: true, stdio: "ignore" });
    child.on("error", (e) => debugLog("Failed to open browser:", e.message));
    child.on("exit", (code) => {
      if (code === 0) debugLog("Opened:", file);
      else debugLog("Failed to open browser: launcher exit", code, "(see launcher.log)");
    });
  } catch (e) {
    debugLog("Failed to open browser:", e.message);
  }
}

// V2: questions arrive as `form.created` with metadata.kind === "question".
// Fields are Form.Field (string/number/integer/boolean/multiselect/external),
// options are { value, label, description }.
function formToMarkdown(form) {
  const parts = [];
  const title = (form.title || "").trim();
  if (title && title.toLowerCase() !== "questions") parts.push(`## ${title}`);
  for (const f of form.fields || []) {
    if (f.hidden) continue;
    let md = `## ${f.title || f.key}`;
    if (f.description) md += `\n${f.description}`;
    if (Array.isArray(f.options) && f.options.length > 0) {
      md += "\n" + f.options.map((o, i) => `${i + 1}. **${o.label}**${o.description ? " — " + o.description : ""}`).join("\n");
    } else if (f.type === "boolean") {
      md += "\n1. **Да**\n2. **Нет**";
    }
    if (f.type === "multiselect") md += "\n\n_можно выбрать несколько вариантов_";
    if (f.custom) md += "\n\n_можно ввести свой вариант_";
    parts.push(md);
  }
  return parts.join("\n\n");
}

// Question tools (built-in `question` + octto tools): renders Q + options.
function questionsToMarkdown(questions) {
  return (questions || [])
    .map((q) => {
      let md = `## ${q.question || q.header || "Вопрос"}\n`;
      if (Array.isArray(q.options) && q.options.length > 0) {
        md += q.options.map((o, i) => `${i + 1}. **${o.label}**${o.description ? " — " + o.description : ""}`).join("\n");
      }
      if (q.multiple) md += "\n\n_можно выбрать несколько вариантов_";
      if (q.custom) md += "\n\n_можно ввести свой вариант_";
      return md;
    })
    .join("\n\n");
}

// {questions:[...]} (built-in) or single-question shapes ({question,option}) of octto tools.
function extractQuestions(input) {
  if (!input || typeof input !== "object") return [];
  if (Array.isArray(input.questions)) return input.questions;
  if (input.question && typeof input.question === "object" && input.question.question) return [input.question];
  if (typeof input.question === "string") {
    return [{ question: input.question, options: input.options, header: input.header, multiple: input.multiple, custom: input.custom }];
  }
  return [];
}

// Legacy path (OpenCode < 2.2.5): questions arrived as form.created.
async function openQuestionForm(form, formSessionID) {
  const md = formToMarkdown(form);
  if (!md.trim()) return;
  const msgID = form.metadata?.tool?.messageID;
  const sid = formSessionID || lastSessionID;
  const pendingKey = (msgID ? [...texts.keys()].find((k) => k.startsWith(msgID + "#")) : null)
    || (sid ? lastTextBySession.get(sid) : null);
  const pending = pendingKey ? texts.get(pendingKey) || "" : "";
  const content = pending.trim().length >= 3 ? pending.trim() + "\n\n" + md : md;
  const openKey = `question#${msgID || sid || "form"}`;
  debugLog("QUESTION ASKED:", form.fields?.length, "fields, pending len=", pending.length, "key=", openKey);
  if (!claimOpen(openKey)) {
    debugLog("SKIP open (question) already claimed by another instance:", openKey);
    return;
  }
  dropDeferred(sid, "question");
  // The text shown with the question must not be opened again on step:stop.
  if (pendingKey) openedKey = pendingKey;
  if (sid) lastSessionID = sid;
  await openInBrowser(content, await sessionLabel(sid));
}

// V2.2.5+: questions arrive as a `question` tool call, not as form.created.
function openQuestionTool(toolName, input, sessionID, assistantMessageID) {
  const questions = extractQuestions(input);
  if (questions.length === 0) return;
  const sid = sessionID || lastSessionID;
  const pendingKey = (assistantMessageID ? [...texts.keys()].find((k) => k.startsWith(assistantMessageID + "#")) : null)
    || (sid ? lastTextBySession.get(sid) : null);
  const pending = pendingKey ? texts.get(pendingKey) || "" : "";
  const md = questionsToMarkdown(questions);
  const content = pending.trim().length >= 3 ? pending.trim() + "\n\n" + md : md;
  const openKey = assistantMessageID ? `question#${assistantMessageID}` : `question#${toolName}#${sid}`;
  debugLog("QUESTION ASKED:", toolName, "questions=", questions.length, "pending len=", pending.length, "key=", openKey);
  if (!claimOpen(openKey)) {
    debugLog("SKIP open (question) already claimed by another instance:", openKey);
    return;
  }
  dropDeferred(sid, "question");
  if (pendingKey) openedKey = pendingKey;
  if (sid) lastSessionID = sid;
  void sessionLabel(sid).then((label) => openInBrowser(content, label));
}

try { appendFileSync(LOG_FILE, `[${new Date().toISOString()}] PLUGIN LOADED v2.4.15 (session-local idle handling)\n`); } catch {}

export default {
  id: "browser-output",
  setup: async (ctx) => {
    debugLog("SETUP ENTERED (v2)");
    pluginCtx = ctx;
    const controller = new AbortController();

    const maybeOpen = async (reason, key = lastKey) => {
      const text = key ? texts.get(key) : "";
      if (!text || text.trim().length < 3) {
        debugLog("SKIP open (" + reason + ") key=", key);
        return;
      }
      if (compactionKeys.has(key) || compactingSessions.has(lastSessionID)) {
        debugLog("SKIP open (" + reason + ") compaction output:", key);
        return;
      }
      if (key === openedKey) {
        debugLog("SKIP open (" + reason + ") already opened:", key);
        return;
      }
      const deferredKey = lastSessionID ? deferredSteps.get(lastSessionID) : null;
      if (deferredKey && key === deferredKey && !reason.startsWith("step:length:fallback")) {
        debugLog("SKIP open (" + reason + ") deferred step:length intro:", key);
        return;
      }
      if ((lastSessionID && shellWait.has(lastSessionID)) || shellWaitKeys.has(key)) {
        rememberShellWaitKey(key);
        debugLog("SKIP open (" + reason + ") background shell running:", key);
        return;
      }
      if (lastSessionID && bgShellWait.has(lastSessionID)) {
        rememberShellWaitKey(key);
        bgShellHeldMessage.set(lastSessionID, String(key).split("#")[0]);
        debugLog("SKIP open (" + reason + ") awaiting background shell result:", key);
        return;
      }
      debugLog("FINISHED (" + reason + "):", key, "len=", text.length);
      openedKey = key;
      if (!claimOpen(key)) {
        debugLog("SKIP open (" + reason + ") already claimed by another instance:", key);
        return;
      }
      await openInBrowser(text, await sessionLabel(lastSessionID));
    };

    // Called when a turn ends: a held step:length text with no newer
    // replacement was a genuinely truncated final answer, so show it rather
    // than lose it.
    const flushDeferred = async (sid, reason) => {
      if (!sid || !deferredSteps.has(sid)) return;
      const key = deferredSteps.get(sid);
      deferredSteps.delete(sid);
      if (await isChildSession(sid)) {
        debugLog("SKIP deferred (subagent step):", sid, key);
        return;
      }
      if (compactingSessions.has(sid)) {
        debugLog("SKIP deferred (compaction step):", sid, key);
        return;
      }
      await maybeOpen("step:length:fallback (" + reason + ")", key);
    };

    // Reconnect loop: `for await` exits when the server closes the stream, which
    // previously killed the subscription silently (no more opens forever).
    void (async () => {
      let attempt = 0;
      while (!controller.signal.aborted) {
        try {
          for await (const event of ctx.event.subscribe({ signal: controller.signal })) {
        const type = event.type;
        const data = event.data || {};

        if (type === "session.text.delta") {
          const id = data.assistantMessageID || data.sessionID;
          if (data.sessionID) lastSessionID = data.sessionID;
          const key = `${id}#${data.ordinal}`;
          lastKey = key;
          if (data.sessionID) lastTextBySession.set(data.sessionID, key);
          trackSessionKey(data.sessionID, key);
          texts.set(key, (texts.get(key) || "") + (data.delta || ""));
          markCompactionKey(data.sessionID, key);
          if (data.sessionID && deferredSteps.get(data.sessionID) !== key) {
            dropDeferred(data.sessionID, "newer text");
          }
          noteBgShellText(data.sessionID, key);
        } else if (type === "session.text.ended") {
          const id = data.assistantMessageID || data.sessionID;
          if (data.sessionID) lastSessionID = data.sessionID;
          const key = `${id}#${data.ordinal}`;
          lastKey = key;
          if (data.sessionID) lastTextBySession.set(data.sessionID, key);
          trackSessionKey(data.sessionID, key);
          if (typeof data.text === "string" && data.text.length) texts.set(key, data.text);
          markCompactionKey(data.sessionID, key);
          if (data.sessionID && deferredSteps.get(data.sessionID) !== key) {
            dropDeferred(data.sessionID, "newer text");
          }
          noteBgShellText(data.sessionID, key);
          debugLog("TEXT ENDED:", key, "len=", (texts.get(key) || "").length);
        } else if (type === "shell.created") {
          const info = data.info || {};
          const shellID = info.id || data.id;
          const sid = info.metadata?.sessionID || info.sessionID || data.sessionID;
          if (shellID && sid && !shellSessions.has(shellID)) {
            shellSessions.set(shellID, sid);
            activeShells.set(sid, (activeShells.get(sid) || 0) + 1);
            shellWait.add(sid);
            lastSessionID = sid;
            debugLog("SHELL CREATED:", shellID, sid);
          }
        } else if (type === "shell.exited" || type === "shell.deleted") {
          const shellID = data.id || data.info?.id;
          const sid = shellID ? shellSessions.get(shellID) : null;
          if (sid) {
            shellSessions.delete(shellID);
            const left = (activeShells.get(sid) || 1) - 1;
            if (left > 0) activeShells.set(sid, left);
            else {
              activeShells.delete(sid);
              shellWait.delete(sid);
            }
            debugLog("SHELL DONE:", shellID, sid, "left=", Math.max(0, left));
          }
        } else if (type === "session.synthetic") {
          debugLog("SYNTHETIC MESSAGE:", data.sessionID, JSON.stringify(data).slice(0, 200));
        } else if (type === "session.created") {
          // Remember subagent sessions: the stream may not replay this event
          // for sessions created before the plugin loaded.
          if (data.parentID) childSessions.add(data.sessionID);
          else childSessions.delete(data.sessionID);
        } else if (type === "session.compaction.started") {
          // Everything streamed until compaction.ended/failed belongs to the
          // summary, not to a user-visible answer: never open it.
          if (data.sessionID) {
            compactingSessions.add(data.sessionID);
            compactionBaseKeys.set(data.sessionID, new Set(texts.keys()));
            lastSessionID = data.sessionID;
          }
          debugLog("COMPACTION STARTED:", data.sessionID, "reason=", data.reason);
        } else if (type === "session.compaction.ended" || type === "session.compaction.failed") {
          const sid = data.sessionID;
          if (sid) {
            compactingSessions.delete(sid);
            // Safety net for builds where the summary's text events land
            // after this event: suppress the session's newest key if it
            // first appeared during the compaction window.
            const newest = lastTextBySession.get(sid);
            const base = compactionBaseKeys.get(sid);
            if (newest && (!base || !base.has(newest))) compactionKeys.add(newest);
            compactionBaseKeys.delete(sid);
          }
          debugLog("COMPACTION " + (type === "session.compaction.failed" ? "FAILED" : "ENDED") + ":", data.sessionID);
        } else if (type === "session.compaction.delta") {
          // Summary body streams here and via the text events; the keys are
          // already marked as compaction output, nothing else to do.
        } else if (type === "session.step.ended") {
          const finish = data.finish;
          if (finish && finish !== "tool-calls" && finish !== "unknown") {
            if (await isChildSession(data.sessionID)) {
              debugLog("SKIP open (subagent step):", data.sessionID, finish);
              continue;
            }
            if (compactingSessions.has(data.sessionID)) {
              debugLog("SKIP open (compaction step):", data.sessionID, finish);
              continue;
            }
            if (data.sessionID) lastSessionID = data.sessionID;
            // Text events from several sessions can interleave. Pick this
            // step's own block instead of a possibly unrelated lastKey.
            const prefix = (data.assistantMessageID || data.sessionID) + "#";
            const ownKey = [...texts.keys()].filter(k => k.startsWith(prefix)).pop();
            if (finish === "length") {
              // Truncated step (typically a preamble before the next tool
              // call): hold it and only show if no newer text follows.
              if (ownKey && (texts.get(ownKey) || "").trim().length >= 3 && data.sessionID) {
                deferredSteps.set(data.sessionID, ownKey);
                debugLog("DEFER (step:length):", ownKey, "len=", texts.get(ownKey).length);
              }
              continue;
            }
            dropDeferred(data.sessionID, "step:" + finish);
            await maybeOpen("step:" + finish, ownKey);
          }
        } else if (type === "session.execution.succeeded") {
          // One event per completed user turn; a fallback for builds where
          // session.idle never arrives. Dedup via openedKey. Use this
          // session's own last text: the global lastKey may belong to another
          // session that produced output in between.
          const sid = data.sessionID;
          if (sid) lastSessionID = sid;
          if (await isChildSession(sid)) continue;
          await flushDeferred(sid, "execution");
          await maybeOpen("execution", sid ? lastTextBySession.get(sid) || "" : "");
          if (sid) shellWait.delete(sid);
        } else if (type === "session.idle") {
          const sid = data.sessionID;
          if (sid) lastSessionID = sid;
          await flushDeferred(sid, "idle");
          await maybeOpen("idle", sid ? lastTextBySession.get(sid) || "" : "");
          if (sid) {
            shellWait.delete(sid);
            bgShellWait.delete(sid);
            bgShellCallMessage.delete(sid);
            bgShellHeldMessage.delete(sid);
            deferredSteps.delete(sid);
            lastTextBySession.delete(sid);
            const keys = keysBySession.get(sid);
            if (keys) {
              for (const k of keys) {
                texts.delete(k);
                compactionKeys.delete(k);
              }
              keysBySession.delete(sid);
            }
            compactingSessions.delete(sid);
            compactionBaseKeys.delete(sid);
          }
          toolNames.clear();
          lastKey = null;
        } else if (type === "form.created") {
          const form = data.form;
          if (form?.metadata?.kind === "question") {
            await openQuestionForm(form, form.sessionID || data.sessionID);
          } else {
            debugLog("FORM EVENT (ignored):", form?.title || type);
          }
        } else if (type === "session.execution.failed" || type === "session.execution.interrupted") {
          dropDeferred(data.sessionID, "execution failed/interrupted");
          if (data.sessionID) shellWait.delete(data.sessionID);
          clearBgShellWait(data.sessionID, "execution failed/interrupted");
          debugLog("EXECUTION " + (type === "session.execution.failed" ? "FAILED" : "INTERRUPTED") + ":", JSON.stringify(data).slice(0, 800));
          if (!config.openErrors) {
            debugLog("SKIP open (error) disabled in config, set openErrors=true to enable");
            continue;
          }
          const text = lastKey ? texts.get(lastKey) : "";
          // Errors arrive for every session on the shared event stream. Only show
          // one when we actually have output text from that same session —
          // otherwise a retrying/failing background session spams windows.
          if (!text || text.trim().length < 3 || lastSessionID !== data.sessionID) {
            debugLog("SKIP open (error) session=", data.sessionID, "lastSession=", lastSessionID, "len=", text.trim().length);
            continue;
          }
          const err = formatError(data.error || data.reason || data.message, type === "session.execution.failed" ? "Execution failed" : "Execution interrupted");
          const label = type === "session.execution.failed" ? "⚠️ Execution Error" : "⏹️ Execution Interrupted";
          const content = (text && text.trim().length >= 3 ? text.trim() + "\n\n" : "") + `## ${label}\n\n\`\`\`\n${err}\n\`\`\``;
          if (!claimOpen("error#" + lastSessionID + "#" + lastKey)) {
            debugLog("SKIP open (error) already claimed:", lastKey);
            continue;
          }
          openedKey = lastKey;
          await openInBrowser(content, await sessionLabel(lastSessionID));
        } else if (/form|question/.test(type)) {
          debugLog("QUESTION/FORM EVENT:", type, JSON.stringify(data).slice(0, 400));
        } else if (type === "session.tool.input.started") {
          // session.tool.called carries only the call id, remember the tool name.
          if (data.id && data.name) {
            toolNames.set(data.id, data.name);
            if (toolNames.size > 200) toolNames.clear();
          }
        } else if (type === "session.tool.called") {
          const toolName = toolNames.get(data.id);
          if (toolName === "shell" && data.input && data.input.background === true && data.sessionID) {
            bgShellWait.add(data.sessionID);
            bgShellCallMessage.set(data.sessionID, data.assistantMessageID);
            bgShellHeldMessage.delete(data.sessionID);
            debugLog("BG SHELL TOOL CALLED:", data.sessionID, data.id, "msg=", data.assistantMessageID);
          }
          if (toolName && QUESTION_TOOLS.has(toolName)) {
            debugLog("QUESTION TOOL CALLED:", toolName, JSON.stringify(data.input || {}).slice(0, 300));
            openQuestionTool(toolName, data.input, data.sessionID, data.assistantMessageID);
          }
        } else if (type.startsWith("shell.")) {
          debugLog("SHELL EVENT (ignored):", type, JSON.stringify(data).slice(0, 200));
        }
          }
        } catch (e) {
          if (controller.signal.aborted) break;
          debugLog("EVENT STREAM ENDED/ERROR, resubscribing:", e?.message || "stream closed");
          attempt++;
          await new Promise((r) => setTimeout(r, Math.min(5000, 250 * 2 ** Math.min(attempt, 5))));
        }
      }
      debugLog("EVENT LOOP STOPPED (unloaded)");
    })();
    return () => controller.abort();
  },
};