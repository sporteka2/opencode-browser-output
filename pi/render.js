// Shared rendering / launching code ported from ../index.js for Pi.
// Uses the same output directory, Firefox profile launcher, link protocol,
// color-scheme service and config file as the OpenCode plugin and cline-watcher.
// Differences: Pi runs on Node (node:sqlite instead of bun:sqlite), has its own
// log/claim files, and titles pages "Pi Output" by default.
import {
  writeFileSync, readFileSync, copyFileSync, existsSync, mkdirSync,
  appendFileSync, readdirSync, statSync, unlinkSync,
} from "node:fs";
import { execFileSync, spawn } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

export const OUT_DIR = join(homedir(), ".cache", "opencode-browser-output");
export const CACHE_DIR = join(homedir(), ".cache", "pi-browser-output");
export const LOG_FILE = join(CACHE_DIR, "plugin.log");
export const CLAIM_FILE = join(CACHE_DIR, "last-open.json");
const CONFIG_FILE = join(homedir(), ".config", "opencode-browser-output", "config.json");
const CLAIM_TTL = 15000;
const MAX_FILES = 500;

mkdirSync(OUT_DIR, { recursive: true });
mkdirSync(CACHE_DIR, { recursive: true });

let config = { openErrors: false };
try {
  mkdirSync(join(homedir(), ".config", "opencode-browser-output"), { recursive: true });
  const parsed = JSON.parse(readFileSync(CONFIG_FILE, "utf8"));
  if (parsed && typeof parsed === "object") config = { ...config, ...parsed };
} catch {}
export { config };

export function debugLog(...args) {
  try { appendFileSync(LOG_FILE, `[${new Date().toISOString()}] ${args.join(" ")}\n`); } catch {}
}

// Guard against duplicate opens when several Pi instances (or a reload overlap)
// observe the same result. Separate claim file from the OpenCode plugin so the
// two harnesses never suppress each other's windows.
export function claimOpen(key) {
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

export function prune() {
  try {
    const files = readdirSync(OUT_DIR)
      .filter((f) => f.startsWith("output-") && f.endsWith(".html"))
      .map((f) => ({ f, t: statSync(join(OUT_DIR, f)).mtimeMs }))
      .sort((a, b) => b.t - a.t);
    for (const { f } of files.slice(MAX_FILES)) unlinkSync(join(OUT_DIR, f));
  } catch {}
}

export function escapeHtml(s) {
  return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

export function markdownTableToHtml(text) {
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
      if (htmlTable) result.push(htmlTable);
      tableLines = [];
      inTable = false;
      result.push(line);
    } else {
      result.push(line);
    }
  }

  if (tableLines.length > 0) {
    const htmlTable = tableLinesToHtml(tableLines);
    if (htmlTable) result.push(htmlTable);
  }

  return result.join("\n");
}

function tableLinesToHtml(lines) {
  if (lines.length < 2) return null;
  const separatorIdx = lines.findIndex((l) => l.match(/^\|[\s\-:|]+\|$/));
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

function parseRow(line) {
  return line.slice(1, -1).split("|").map((c) => c.trim());
}

// Links leave through a URI scheme handled by ~/.local/bin/opencode-open-url,
// so they open in the default browser instead of the chromeless output window.
function browserUrl(url) {
  try {
    return "opencode-open://" + encodeURIComponent(url);
  } catch {
    return url;
  }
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

export function markdownToHtml(text) {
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

export function formatError(err, fallback) {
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

// Firefox keeps zoom per URL; carry the last zoom set on an output page into
// every new page by baking it into the HTML. Pi runs under Node, so read the
// profile's content-prefs.sqlite with node:sqlite.
export function lastBrowserZoom() {
  try {
    const base = join(homedir(), ".mozilla", "firefox");
    const baked = (file) => {
      try {
        const m = readFileSync(file, "utf8").match(/html \{ zoom: ([0-9.]+);/);
        return m ? Number(m[1]) : 1;
      } catch {
        return 1;
      }
    };
    let profiles = [];
    try {
      profiles = readdirSync(base).filter((d) => d.includes("opencode-output"));
    } catch {}
    for (const p of profiles) {
      const src = join(base, p, "content-prefs.sqlite");
      if (!existsSync(src)) continue;
      const tmp = join(CACHE_DIR, "content-prefs.copy.sqlite");
      try { copyFileSync(src, tmp); } catch { continue; }
      try {
        const db = new DatabaseSync(tmp, { readOnly: true });
        const rows = db.prepare(
          "SELECT g.name AS name, p.value AS value, p.timestamp AS ts FROM prefs p JOIN groups g ON g.id = p.groupID JOIN settings s ON s.id = p.settingID WHERE s.name = 'browser.content.full-zoom' AND g.name LIKE '%opencode-browser-output%' ORDER BY p.timestamp DESC LIMIT 1",
        ).all();
        db.close();
        for (const r of rows) {
          const browserZoom = Number(r.value);
          if (!Number.isFinite(browserZoom) || browserZoom <= 0) continue;
          const file = String(r.name).replace(/^file:\/\//, "");
          const effective = browserZoom * baked(file);
          if (Number.isFinite(effective) && effective >= 0.3 && effective <= 5) return effective;
        }
      } catch {}
      try { unlinkSync(tmp); } catch {}
    }
  } catch {}
  return 1;
}

const THEME_DIRS = [
  join(homedir(), "Desktop", "themes", "html-themes"),
  join(homedir(), "Desktop", "opencode-browser-output", "themes", "html-themes"),
  join(homedir(), ".opencode", "plugin", "themes", "html-themes"),
];
const FALLBACK_LIGHT_VARS = `--bg: #fff; --fg: #111; --link: #06c; --muted: #666; --table-border: #ddd; --th-bg: #f5f5f5; --tr-even: #fafafa; --code-bg: #f4f4f4; --blockquote-border: #ccc; --hr-color: #eee;`;
const FALLBACK_DARK_VARS = `--bg: #1a1a1a; --fg: #e0e0e0; --link: #6ab0ff; --muted: #999; --table-border: #444; --th-bg: #2a2a2a; --tr-even: #222; --code-bg: #2a2a2a; --blockquote-border: #555; --hr-color: #333;`;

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

export function systemScheme() {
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

export function schemeCss(scheme) {
  const dark = loadTheme("dark-harmony.css");
  const light = loadTheme("light.css");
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

export async function openInBrowser(content, label) {
  if (!content || content.trim().length < 3) return;

  const zoom = lastBrowserZoom();
  const zoomStyle = zoom && zoom !== 1 ? `\n    html { zoom: ${zoom}; }` : "";
  const scheme = systemScheme();

  const withTables = markdownTableToHtml(content);
  const processedContent = markdownToHtml(withTables);
  const title = (label && label.trim()) || "Pi Output";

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
    pre code { background: transparent; padding: 0; font-size: 0.85rem; line-height: 1.6; }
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
    th, td { border: 1px solid var(--table-border); padding: 0.5rem 0.75rem; text-align: left; white-space: normal; overflow-wrap: anywhere; word-break: break-word; }
    th { background-color: var(--th-bg); font-weight: 600; }
    tr:nth-child(even) { background-color: var(--tr-even); }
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
  const file = join(OUT_DIR, `output-${Date.now()}.html`);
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
    const LAUNCHER = join(homedir(), ".local", "bin", "opencode-output-browser");
    cmd = existsSync(LAUNCHER) ? `"${LAUNCHER}" "${file}"` : `xdg-open "${file}"`;
  }
  // Fire-and-forget: a busy browser must not block or fail the Pi event loop.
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

export function questionsToMarkdown(questions) {
  return (questions || [])
    .map((q) => {
      let md = `## ${q.question || q.header || "Question"}\n`;
      if (Array.isArray(q.options) && q.options.length > 0) {
        md += q.options.map((o, i) => `${i + 1}. **${o.label || o}**${o.description ? " — " + o.description : ""}`).join("\n");
      }
      if (q.multiple) md += "\n\n_несколько вариантов можно выбрать одновременно_";
      if (q.custom) md += "\n\n_можно ввести свой вариант_";
      return md;
    })
    .join("\n\n");
}

export function extractQuestions(input) {
  if (!input || typeof input !== "object") return [];
  if (Array.isArray(input.questions)) return input.questions;
  if (input.question && typeof input.question === "object" && input.question.question) return [input.question];
  if (typeof input.question === "string") {
    return [{ question: input.question, options: input.options, header: input.header, multiple: input.multiple, custom: input.custom }];
  }
  return [];
}
