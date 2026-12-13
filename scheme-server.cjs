#!/usr/bin/env node
/**
 * scheme-server.cjs — publishes the desktop color scheme to the output pages.
 *
 * Why this exists: the output pages are dark/light pages rendered from the
 * desktop palette, but Firefox on this host cannot be trusted to report the
 * scheme (it claims dark content with a light GTK theme and ignores live
 * switches), so `prefers-color-scheme` is useless here. The pages therefore
 * bake the scheme in at render time (the plugin reads gsettings itself) and
 * poll this service to follow live switches while a window stays open.
 *
 * Sources, in order (Cinnamon first — its settings daemon reads that schema):
 *   org.cinnamon.desktop.interface gtk-theme   (name contains "dark")
 *   org.gnome.desktop.interface    gtk-theme
 *   org.gnome.desktop.interface    color-scheme (prefer-dark)
 *
 * GET /scheme -> {"scheme":"dark"|"light","theme":"...","source":"...","at":...}
 *
 * It also retags the titlebar variant of open output windows: Firefox derives
 * _GTK_THEME_VARIANT from its broken detection (inverted here) and Muffin
 * paints the titlebar from it.
 *
 * Runs as a systemd user unit (opencode-scheme.service), which already has the
 * graphical session bus in its environment; started by hand, the bus is
 * resolved the same way the plugin does it.
 */
"use strict";

const http = require("http");
const { execFileSync, spawn } = require("child_process");
const { statSync, mkdirSync, appendFileSync } = require("fs");
const { join } = require("path");
const { homedir } = require("os");

const HOME = homedir();
const CACHE_DIR = join(HOME, ".cache", "opencode-browser-output");
const LOG = join(CACHE_DIR, "scheme.log");
const PORT = Number(process.env.OPENCODE_SCHEME_PORT) || 7391;

const SOURCES = [
  ["org.cinnamon.desktop.interface", "gtk-theme"],
  ["org.gnome.desktop.interface", "gtk-theme"],
  ["org.gnome.desktop.interface", "color-scheme"],
];

function log(...args) {
  const line = `[${new Date().toISOString()}] ${args.join(" ")}\n`;
  try {
    mkdirSync(CACHE_DIR, { recursive: true });
    appendFileSync(LOG, line);
  } catch {}
}

// The service may be started from a shell whose D-Bus session is not the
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

const ENV = sessionBusEnv();

function read(schema, key) {
  try {
    const out = execFileSync("gsettings", ["get", schema, key], {
      env: ENV, encoding: "utf8", timeout: 2000, stdio: ["ignore", "pipe", "ignore"],
    });
    return out.trim().replace(/^'(.*)'$/, "$1");
  } catch {
    return "";
  }
}

function detect() {
  for (const [schema, key] of SOURCES) {
    const value = read(schema, key);
    if (!value) continue;
    const scheme = /dark/i.test(value) ? "dark" : "light";
    return { scheme, theme: value, source: `${schema} ${key}` };
  }
  return { scheme: "light", theme: "", source: "default" };
}

let state = { ...detect(), at: Date.now() };

function refresh() {
  const next = detect();
  if (next.scheme !== state.scheme || next.theme !== state.theme) {
    log(`scheme ${state.scheme} -> ${next.scheme} (${next.theme || "no theme"}, ${next.source})`);
    state = { ...next, at: Date.now() };
    // Firefox's own titlebar variant comes from its broken theme detection
    // (and is inverted: dark variant on a light desktop), so the periodic
    // enforcement below keeps Muffin painting the right titlebar.
    applyTitlebarVariant(next.scheme);
  }
}

// _GTK_THEME_VARIANT is what Muffin reads to pick the dark or light titlebar.
// Only output windows are touched; needs DISPLAY (set in the systemd unit).
function applyTitlebarVariant(scheme) {
  try {
    const list = execFileSync("wmctrl", ["-lx"], {
      encoding: "utf8", timeout: 2000, stdio: ["ignore", "pipe", "ignore"],
    });
    for (const line of list.split("\n")) {
      const m = line.trim().match(/^(0x[0-9a-f]+)\s+\S+\s+Navigator\.opencode-output\s/);
      if (!m) continue;
      try {
        execFileSync("xprop", ["-id", m[1], "-f", "_GTK_THEME_VARIANT", "8s", "-set", "_GTK_THEME_VARIANT", scheme], {
          timeout: 2000, stdio: "ignore",
        });
      } catch {}
    }
  } catch {}
}

// gsettings monitor gives an event stream; the periodic re-read covers a
// monitor that died or a value changed through a path it does not watch.
let monitors = [];
function startMonitors() {
  monitors = SOURCES.map(([schema, key]) => {
    let child;
    try {
      child = spawn("gsettings", ["monitor", schema, key], { env: ENV, stdio: ["ignore", "pipe", "ignore"] });
    } catch (e) {
      log("monitor failed", schema, key, e.message);
      return null;
    }
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", () => refresh());
    child.on("error", () => {});
    child.on("exit", (code) => {
      log(`monitor ${schema} ${key} exited (${code}); restarting in 5s`);
      setTimeout(startMonitors, 5000);
    });
    return child;
  }).filter(Boolean);
}
setInterval(refresh, 15000);
// Firefox rewrites _GTK_THEME_VARIANT (inverted) whenever the scheme changes,
// so re-assert the correct variant on open output windows continuously.
setInterval(() => applyTitlebarVariant(state.scheme), 2000);

const server = http.createServer((req, res) => {
  const url = (req.url || "/").split("?")[0];
  const headers = {
    "Access-Control-Allow-Origin": "*",
    "Cache-Control": "no-store, max-age=0",
    "Content-Type": "application/json; charset=utf-8",
  };
  if (req.method === "OPTIONS") {
    res.writeHead(204, { ...headers, "Access-Control-Allow-Methods": "GET, OPTIONS" });
    res.end();
    return;
  }
  if (url !== "/scheme" && url !== "/") {
    res.writeHead(404, headers);
    res.end(JSON.stringify({ error: "not found" }));
    return;
  }
  // Read again on every request: cheap (one local D-Bus call) and immune to a
  // missed monitor event.
  refresh();
  res.writeHead(200, headers);
  res.end(JSON.stringify(state));
});

server.on("error", (e) => {
  if (e.code === "EADDRINUSE") {
    log(`port ${PORT} already in use; another scheme service is running`);
    process.exit(0);
  }
  log("server error:", e.message);
  process.exit(1);
});

server.listen(PORT, "127.0.0.1", () => {
  log(`listening on 127.0.0.1:${PORT} (scheme=${state.scheme}, theme=${state.theme || "none"}, source=${state.source})`);
  startMonitors();
});

for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, () => {
    for (const m of monitors) { try { m.kill(); } catch {} }
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 500);
  });
}
