// Dedicated browser window for the Capy browser login.
//
// Clerk rejects the OAuth callback when the browser already has an active
// Clerk session on a different client (e.g. the user is signed in to capy.ai
// in their normal browser profile), and the Capy desktop app avoids that by
// opening its SSO flow in its own Electron partition. xrouter does the same
// with a dedicated browser profile: the login window has no Clerk cookies, so
// Clerk redirects to the allowlisted `capy://app/` deep link. The window is
// launched with remote debugging enabled and a CDP watcher (capyCdpWatcher.js)
// captures that redirect before the browser follows it, so the login finishes
// without an external-protocol dialog or an OS protocol handler. The profile
// persists, so the Google session is reused on later logins.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { getWritableDataDir } from "open-sse/utils/writableDataDir.js";
import { watchCapyLoginWindow } from "./capyCdpWatcher.js";

const CHROMIUM_BROWSERS = [
  "brave-browser",
  "brave",
  "google-chrome",
  "google-chrome-stable",
  "chromium",
  "chromium-browser",
  "microsoft-edge",
  "microsoft-edge-stable",
  "vivaldi",
];

let activeLoginWindow = null;

function pathDirs(env = process.env) {
  const home = os.homedir();
  return [
    ...String(env.PATH || "").split(path.delimiter),
    path.join(home, ".local", "bin"),
    "/usr/local/bin",
    "/usr/bin",
    "/snap/bin",
    "/var/lib/flatpak/exports/bin",
  ].filter(Boolean);
}

export function findChromiumBrowser({ env = process.env, exists = fs.existsSync } = {}) {
  for (const name of CHROMIUM_BROWSERS) {
    for (const dir of pathDirs(env)) {
      const candidate = path.join(dir, name);
      if (exists(candidate)) return { name, path: candidate };
    }
  }
  return null;
}

export function capyLoginProfileDir() {
  return path.join(getWritableDataDir(), "capy-sso-profile");
}

export function buildCapyLoginWindowArgs(url, { profileDir }) {
  return [
    `--user-data-dir=${profileDir}`,
    `--app=${url}`,
    "--window-size=520,760",
    "--class=xrouter-capy-sso",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-session-crashed-bubble",
    "--remote-debugging-port=0",
    "--remote-allow-origins=*",
  ];
}

/** Close the login window opened by a previous login attempt, if any. */
export function closeActiveCapyLoginWindow() {
  if (!activeLoginWindow) return;
  try {
    activeLoginWindow.close();
  } catch {
    /* already closed */
  }
  activeLoginWindow = null;
}

/**
 * Open the Capy login URL in a dedicated browser window (separate profile) and
 * watch it over CDP for the Clerk OAuth callback redirect. Returns
 * { opened: false, reason } when no Chromium browser or display is available
 * so the caller can fall back to a normal browser tab.
 */
export function openCapyLoginWindow(url, {
  profileDir = capyLoginProfileDir(),
  env = process.env,
  findBrowser = findChromiumBrowser,
  spawnFn = spawn,
  onDeepLink = null,
  watchFn = watchCapyLoginWindow,
  closeDelayMs = 1500,
} = {}) {
  if (!url) return { opened: false, reason: "missing-url" };
  if (!env.DISPLAY && !env.WAYLAND_DISPLAY) return { opened: false, reason: "no-display" };
  const browser = findBrowser({ env });
  if (!browser) return { opened: false, reason: "no-browser" };
  closeActiveCapyLoginWindow();
  try {
    fs.mkdirSync(profileDir, { recursive: true });
    try {
      fs.rmSync(path.join(profileDir, "DevToolsActivePort"), { force: true });
    } catch {
      /* best effort */
    }
    const child = spawnFn(browser.path, buildCapyLoginWindowArgs(url, { profileDir }), {
      detached: true,
      stdio: "ignore",
      env,
    });
    if (child && typeof child.unref === "function") child.unref();

    let watcher = null;
    const handle = {
      close: () => {
        watcher?.close();
        try {
          process.kill(-child.pid, "SIGTERM");
        } catch {
          try {
            child?.kill?.();
          } catch {
            /* already exited */
          }
        }
        if (activeLoginWindow === handle) activeLoginWindow = null;
      },
    };
    activeLoginWindow = handle;

    if (typeof watchFn === "function") {
      watcher = watchFn({ profileDir, onDeepLink });
      Promise.resolve(watcher.ready)
        .then((info) => {
          if (!info?.attached) return;
          watcher.done.then((result) => {
            if (!result?.captured) return;
            setTimeout(() => handle.close(), closeDelayMs);
          });
        })
        .catch(() => {});
    }
    if (child && typeof child.on === "function") {
      child.on("exit", () => {
        watcher?.close();
        if (activeLoginWindow === handle) activeLoginWindow = null;
      });
    }
    return { opened: true, browser: browser.name, handle };
  } catch (err) {
    return { opened: false, reason: err?.message || String(err) };
  }
}
