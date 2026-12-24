// Dedicated browser window for the Capy browser login.
//
// Clerk rejects the OAuth callback when the browser already has an active
// Clerk session on a different client (e.g. the user is signed in to capy.ai
// in their normal browser profile), and the Capy desktop app avoids that by
// opening its SSO flow in its own Electron partition. xrouter does the same
// with a dedicated browser profile: the login window has no Clerk cookies, so
// Clerk redirects to the allowlisted `capy://app/` deep link, which xrouter's
// registered protocol handler relays to its own callback route.
//
// The window is launched WITHOUT remote debugging: Chromium sets
// navigator.webdriver when a DevTools port is open, and Google refuses sign-in
// in such browsers ("This browser or app may not be secure"). Instead, the
// profile's Preferences are pre-seeded with the `capy://` origin exemption for
// Clerk's callback origin, so the browser follows the deep link without an
// external-protocol permission dialog. The profile persists, so the Google
// session is reused on later logins.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { getWritableDataDir } from "open-sse/utils/writableDataDir.js";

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

/** Origin of the Clerk endpoint that redirects to the `capy://app/` deep link. */
export const CAPY_CALLBACK_ORIGIN = "https://clerk.capy.ai";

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
  ];
}

/**
 * Pre-seed the dedicated profile so the browser treats `capy://` launches from
 * Clerk's callback origin as already allowed (no external-protocol dialog).
 * Mirrors the `protocol_handler.allowed_origin_protocol_pairs` pref Chromium
 * writes when the user ticks "always allow" in that dialog.
 */
export function seedCapyLoginProfilePrefs(profileDir, { origin = CAPY_CALLBACK_ORIGIN } = {}) {
  try {
    const defaultDir = path.join(profileDir, "Default");
    fs.mkdirSync(defaultDir, { recursive: true });
    const prefsFile = path.join(defaultDir, "Preferences");
    let prefs = {};
    try {
      const parsed = JSON.parse(fs.readFileSync(prefsFile, "utf8"));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) prefs = parsed;
    } catch {
      /* missing or unreadable prefs: start fresh */
    }
    const protocolHandler =
      prefs.protocol_handler && typeof prefs.protocol_handler === "object" ? prefs.protocol_handler : {};
    const pairs =
      protocolHandler.allowed_origin_protocol_pairs &&
      typeof protocolHandler.allowed_origin_protocol_pairs === "object"
        ? protocolHandler.allowed_origin_protocol_pairs
        : {};
    const originEntry = pairs[origin] && typeof pairs[origin] === "object" ? pairs[origin] : {};
    pairs[origin] = { ...originEntry, capy: true };
    protocolHandler.allowed_origin_protocol_pairs = pairs;
    prefs.protocol_handler = protocolHandler;
    fs.writeFileSync(prefsFile, JSON.stringify(prefs));
    return true;
  } catch {
    return false;
  }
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
 * Open the Capy login URL in a dedicated browser window (separate profile).
 * Returns { opened: false, reason } when no Chromium browser or display is
 * available so the caller can fall back to a normal browser tab.
 */
export function openCapyLoginWindow(url, {
  profileDir = capyLoginProfileDir(),
  env = process.env,
  findBrowser = findChromiumBrowser,
  spawnFn = spawn,
} = {}) {
  if (!url) return { opened: false, reason: "missing-url" };
  if (!env.DISPLAY && !env.WAYLAND_DISPLAY) return { opened: false, reason: "no-display" };
  const browser = findBrowser({ env });
  if (!browser) return { opened: false, reason: "no-browser" };
  closeActiveCapyLoginWindow();
  try {
    seedCapyLoginProfilePrefs(profileDir);
    const child = spawnFn(browser.path, buildCapyLoginWindowArgs(url, { profileDir }), {
      detached: true,
      stdio: "ignore",
      env,
    });
    if (child && typeof child.unref === "function") child.unref();

    const handle = {
      close: () => {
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

    if (child && typeof child.on === "function") {
      child.on("exit", () => {
        if (activeLoginWindow === handle) activeLoginWindow = null;
      });
    }
    return { opened: true, browser: browser.name, handle };
  } catch (err) {
    return { opened: false, reason: err?.message || String(err) };
  }
}
