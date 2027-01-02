const vscode = require("vscode");
const fs = require("fs");
const path = require("path");
const { execFileSync } = require("child_process");

const CLINE_DIR = path.join(process.env.HOME || process.env.USERPROFILE, ".cline");
const SESSIONS_DB = path.join(CLINE_DIR, "data", "db", "sessions.db");
const SESSIONS_DIR = path.join(CLINE_DIR, "data", "sessions");

function readSessions() {
  if (!fs.existsSync(SESSIONS_DB)) return [];
  try {
    const out = execFileSync("sqlite3", [
      SESSIONS_DB,
      "-json",
      "select session_id, provider, model, prompt, messages_path, updated_at from sessions order by updated_at desc limit 20",
    ], { encoding: "utf8", maxBuffer: 1024 * 1024 });
    return JSON.parse(out);
  } catch (e) {
    return [];
  }
}

function readMessages(messagesPath) {
  if (!messagesPath || !fs.existsSync(messagesPath)) return [];
  try {
    const d = JSON.parse(fs.readFileSync(messagesPath, "utf8"));
    return (d.messages || []).filter(m => m.role === "assistant" && m.content && m.content.length);
  } catch { return []; }
}

function assistantText(message) {
  const parts = [];
  for (const block of message.content || []) {
    if (block.type === "text" && block.text) parts.push(block.text);
  }
  return parts.join("\n").trim();
}

function escapeHtml(s) {
  return String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function linkify(text) {
  // Markdown links are restored last, so the bare-URL pass cannot touch an
  // href that a markdown link has just produced (double-wrapping).
  const md = [];
  let out = text.replace(/\[([^\]]+)\]\(([^)]+)\)/g, (_, label, url) => {
    const href = /^https?:\/\//i.test(url) ? url : `https://${url}`;
    md.push(`<a href="${escapeHtml(href)}">${escapeHtml(label)}</a>`);
    return `\u0000LINK${md.length - 1}\u0000`;
  });
  out = out.replace(
    /(https?:\/\/[^\s"'<>()*`]+[^\s"'<>),.;:!?*_`])/g,
    (url) => `<a href="${escapeHtml(url)}">${escapeHtml(url)}</a>`
  );
  return out.replace(/\u0000LINK(\d+)\u0000/g, (_, i) => md[Number(i)]);
}

function buildHtml(messages, title, nonce) {
  const cspNonce = nonce || "cl-output";
  const dark = `
    :root { --bg: #1C1B17; --fg: #CBCBA9; --link: #00A800; --muted: #CBCBA9; --table-border: color-mix(in srgb, var(--fg) 25%, var(--bg)); --th-bg: color-mix(in srgb, var(--fg) 10%, var(--bg)); --tr-even: color-mix(in srgb, var(--fg) 4%, var(--bg)); --code-bg: color-mix(in srgb, var(--fg) 7%, var(--bg)); --blockquote-border: color-mix(in srgb, var(--fg) 35%, var(--bg)); --hr-color: color-mix(in srgb, var(--fg) 18%, var(--bg)); }
  `;
  const light = `
    :root { --bg: #ffffff; --fg: #003300; --link: #00A800; --muted: #CBCBA9; --table-border: color-mix(in srgb, var(--fg) 25%, var(--bg)); --th-bg: color-mix(in srgb, var(--fg) 10%, var(--bg)); --tr-even: color-mix(in srgb, var(--fg) 4%, var(--bg)); --code-bg: color-mix(in srgb, var(--fg) 7%, var(--bg)); --blockquote-border: color-mix(in srgb, var(--fg) 35%, var(--bg)); --hr-color: color-mix(in srgb, var(--fg) 18%, var(--bg)); }
  `;
  const css = `
    ${dark}
    @media (prefers-color-scheme: light) { :root { ${light.trim()} } }
    html, body { font-family: system-ui, -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; padding: 0.5rem 0.75rem; line-height: 1.7; background: var(--bg); color: var(--fg); margin: 0; overflow-wrap: break-word; }
    a { color: var(--link); text-decoration: none; }
    a:hover { text-decoration: underline; }
    h1 { font-size: 1.8rem; border-bottom: 1px solid var(--hr-color); padding-bottom: 0.3rem; }
    h2 { font-size: 1.5rem; }
    h3 { font-size: 1.25rem; }
    strong { font-weight: 600; }
    em { font-style: italic; }
    code { font-family: 'SF Mono', 'Monaco', 'Inconsolata', 'Fira Mono', monospace; background: var(--code-bg); padding: 0.15rem 0.4rem; border-radius: 4px; }
    pre { margin: 1rem 0; padding: 1rem; background: var(--code-bg); border: 1px solid var(--table-border); border-radius: 6px; white-space: pre-wrap; overflow-wrap: break-word; }
    blockquote { margin: 1rem 0; padding: 0 1rem; border-left: 3px solid var(--blockquote-border); color: var(--muted); font-style: italic; }
    ul, ol { margin: 0.5rem 0 0.5rem 1.5rem; }
    li { margin: 0.25rem 0; }
    table { border-collapse: collapse; width: 100%; margin: 1rem 0; font-size: 0.95rem; }
    th, td { border: 1px solid var(--table-border); padding: 0.5rem 0.75rem; text-align: left; }
    th { background-color: var(--th-bg); font-weight: 600; }
    tr:nth-child(even) { background-color: var(--tr-even); }
    hr { border: none; border-top: 1px solid var(--hr-color); margin: 1.5rem 0; }
    p { margin: 0.5rem 0; }
    .message { margin-bottom: 2rem; }
    .meta { font-size: 0.8rem; color: var(--muted); margin-bottom: 0.5rem; }
  `;

  const body = messages.map((m, i) => {
    const ts = new Date(m.ts || 0).toLocaleString();
    const blocks = (m.content || []).map(b => {
      if (b.type === "text") {
        return `<p>${linkify(escapeHtml(b.text)).replace(/\n/g, "<br>")}</p>`;
      }
      return "";
    }).join("");
    return `<div class="message"><div class="meta">Assistant message ${i + 1} — ${ts}</div>${blocks}</div>`;
  }).join("");

  return `<!DOCTYPE html><html lang="ru"><head><meta charset="UTF-8"><title>${escapeHtml(title)}</title>
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src https: data:; style-src 'unsafe-inline'; script-src 'nonce-${cspNonce}';">
<style>${css}</style></head><body>${body}
<script nonce="${cspNonce}">
const vscodeApi = acquireVsCodeApi();
document.addEventListener('click', (e) => {
  const a = e.target && e.target.closest ? e.target.closest('a[href]') : null;
  if (a) { e.preventDefault(); vscodeApi.postMessage({ type: 'openExternal', href: a.getAttribute('href') }); }
});
</script>
</body></html>`;
}

// Module-level so deactivate() can stop it after the panel is gone.
let watchState = { messagesPath: null, sessionId: null };

function activate(context) {
  let panel = null;

  // One render path for both open and refresh: fresh CSP nonce, link clicks
  // leave the webview through the message listener registered once.
  function render(panelRef, messages, sessionId) {
    const nonce = Math.random().toString(36).slice(2) + Date.now().toString(36);
    panelRef.webview.html = buildHtml(messages, `Cline Output — ${sessionId}`, nonce);
    if (!context.subscriptions.includes(panelRef.messageSub)) {
      const sub = panelRef.webview.onDidReceiveMessage((msg) => {
        if (msg && msg.type === "openExternal" && msg.href) {
          try { vscode.env.openExternal(vscode.Uri.parse(msg.href)); } catch {}
        }
      });
      panelRef.messageSub = sub;
      context.subscriptions.push(sub);
    }
  }

  // Follow the file Cline appends to: on every change the panel re-renders.
  function follow(messagesPath, sessionId) {
    if (!messagesPath || !fs.existsSync(messagesPath)) {
      watchState.messagesPath = null;
      watchState.sessionId = null;
      return;
    }
    if (watchState.messagesPath === messagesPath) {
      watchState.sessionId = sessionId;
      return;
    }
    if (watchState.messagesPath) fs.unwatchFile(watchState.messagesPath);
    watchState.messagesPath = messagesPath;
    watchState.sessionId = sessionId;
    fs.watchFile(messagesPath, { interval: 800 }, (cur, prev) => {
      if (!panel) return;
      if (!cur || cur.mtimeMs <= (prev ? prev.mtimeMs : 0)) return;
      const messages = readMessages(messagesPath);
      if (messages.length) render(panel, messages, watchState.sessionId || sessionId);
    });
  }

  function openLast() {
    const sessions = readSessions();
    if (!sessions.length) {
      vscode.window.showInformationMessage("No Cline sessions found");
      return;
    }
    const latest = sessions[0];
    const messages = readMessages(latest.messages_path);
    if (!messages.length) {
      vscode.window.showInformationMessage("No assistant messages in latest session");
      return;
    }

    if (panel) {
      render(panel, messages, latest.session_id);
      follow(latest.messages_path, latest.session_id);
      panel.reveal(vscode.ViewColumn.One);
      return;
    }

    panel = vscode.window.createWebviewPanel(
      "clineBrowserOutput",
      `Cline Output — ${latest.session_id}`,
      vscode.ViewColumn.One,
      { enableScripts: true, retainContextWhenHidden: true }
    );
    render(panel, messages, latest.session_id);
    follow(latest.messages_path, latest.session_id);
    panel.onDidDispose(() => {
      if (watchState.messagesPath) fs.unwatchFile(watchState.messagesPath);
      watchState.messagesPath = null;
      watchState.sessionId = null;
      panel = null;
    });
  }

  function refresh() {
    if (!panel) { openLast(); return; }
    const sessions = readSessions();
    if (!sessions.length) return;
    const latest = sessions[0];
    const messages = readMessages(latest.messages_path);
    panel.title = `Cline Output — ${latest.session_id}`;
    render(panel, messages, latest.session_id);
    follow(latest.messages_path, latest.session_id);
  }

  context.subscriptions.push(
    vscode.commands.registerCommand("cline-browser-output.openLast", openLast),
    vscode.commands.registerCommand("cline-browser-output.refresh", refresh)
  );
}

function deactivate() {
  if (watchState.messagesPath) fs.unwatchFile(watchState.messagesPath);
  watchState.messagesPath = null;
  watchState.sessionId = null;
}

// Exposed for smoke tests; VS Code only calls activate/deactivate.
module.exports = { activate, deactivate, __test: { readSessions, readMessages, assistantText, linkify, buildHtml } };
