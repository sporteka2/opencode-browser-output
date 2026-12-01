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
  return text
    .replace(/\[([^\]]+)\]\(([^)]+)\)/g, (_, label, url) =>
      `<a href="https://${/^https?:\/\//i.test(url) ? "" : ""}${escapeHtml(url)}">${escapeHtml(label)}</a>`
    )
    .replace(
      /(https?:\/\/[^\s"'<>()*`]+[^\s"'<>),.;:!?*_`])/g,
      (url) => `<a href="${escapeHtml(url)}">${escapeHtml(url)}</a>`
    );
}

function buildHtml(messages, title) {
  const dark = `
    :root { --bg: #000000; --fg: #c3ffc3; --link: #4cff4c; --muted: #85ad85; --table-border: #333333; --th-bg: #0a0a0a; --tr-even: #050505; --code-bg: #050505; --blockquote-border: #4cff4c; --hr-color: #333333; }
  `;
  const light = `
    :root { --bg: #f2fff2; --fg: #003300; --link: #009900; --muted: #595959; --table-border: #dddddd; --th-bg: #f5f5f5; --tr-even: #fafafa; --code-bg: #f4f4f4; --blockquote-border: #009900; --hr-color: #eeeeee; }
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

  return `<!DOCTYPE html><html lang="ru"><head><meta charset="UTF-8"><title>${escapeHtml(title)}</title><style>${css}</style></head><body>${body}</body></html>`;
}

function activate(context) {
  let panel = null;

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
      panel.webview.html = buildHtml(messages, `Cline Output — ${latest.session_id}`);
      panel.reveal(vscode.ViewColumn.One);
      return;
    }

    panel = vscode.window.createWebviewPanel(
      "clineBrowserOutput",
      `Cline Output — ${latest.session_id}`,
      vscode.ViewColumn.One,
      { enableScripts: true, retainContextWhenHidden: true }
    );
    panel.webview.html = buildHtml(messages, `Cline Output — ${latest.session_id}`);
    panel.onDidDispose(() => { panel = null; });
  }

  function refresh() {
    if (!panel) { openLast(); return; }
    const sessions = readSessions();
    if (!sessions.length) return;
    const latest = sessions[0];
    const messages = readMessages(latest.messages_path);
    panel.title = `Cline Output — ${latest.session_id}`;
    panel.webview.html = buildHtml(messages, `Cline Output — ${latest.session_id}`);
  }

  context.subscriptions.push(
    vscode.commands.registerCommand("cline-browser-output.openLast", openLast),
    vscode.commands.registerCommand("cline-browser-output.refresh", refresh)
  );
}

function deactivate() {}

module.exports = { activate, deactivate };
