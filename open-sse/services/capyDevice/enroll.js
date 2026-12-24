// Headless Capy device enrollment + tunnel state.
//
// Enrollment mirrors capy-desktop 0.13.2's device-code flow:
//   POST https://api.capy.ai/app/devices/code       -> { userCode, deviceCode, verificationUrl, ... }
//   POST https://api.capy.ai/app/devices/code/poll  -> pending | slow_down | denied | expired | approved
// Approved credentials are persisted to <DATA_DIR>/capy-device.json (0600).
// The tunnel itself is injected via setTunnelController() so this module stays
// independent of the transport that exposes worktrees.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { getWritableDataDir } from "../../utils/writableDataDir.js";

const API = "https://api.capy.ai";
const ORIGIN = "https://capy.ai";
const DESKTOP_UA = "capy-desktop/0.13.2";
const CREDENTIALS_FILENAME = "capy-device.json";
const REQUEST_TIMEOUT_MS = 15000;
const ACTIVE_TUNNEL_STATES = ["connecting", "connected", "ready"];

// Hidden from bundlers: the controller module lives on disk next to the server
// entry point, not in the webpack graph, so it must be imported at runtime.
const nativeImport = new Function("specifier", "return import(specifier)");

// globalThis so every Next.js route chunk (and custom-server.js) shares one
// tunnel controller/state instance in the same process.
function state() {
  if (!globalThis.__xrouterCapyDeviceEnrollState) {
    globalThis.__xrouterCapyDeviceEnrollState = {
      tunnelController: null,
      tunnelState: "not-wired",
      lastError: null,
      autoStartDone: false,
    };
  }
  return globalThis.__xrouterCapyDeviceEnrollState;
}

function currentOs() {
  if (process.platform === "darwin") return "darwin";
  if (process.platform === "win32") return "win32";
  return "linux";
}

function currentArch() {
  return process.arch === "arm64" ? "arm64" : "x86_64";
}

function credentialsPath() {
  return path.join(getWritableDataDir(), CREDENTIALS_FILENAME);
}

function requestHeaders() {
  return {
    Origin: ORIGIN,
    "User-Agent": DESKTOP_UA,
    Accept: "application/json",
    "Content-Type": "application/json",
  };
}

async function postJson(url, body, label) {
  const res = await fetch(url, {
    method: "POST",
    headers: requestHeaders(),
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const text = await res.text();
  let json = null;
  if (text) {
    try {
      json = JSON.parse(text);
    } catch {
      // Non-JSON body; handled below.
    }
  }
  if (!res.ok) {
    const snippet = text.slice(0, 400);
    throw new Error(`Capy ${label} failed (${res.status})${snippet ? `: ${snippet}` : ""}`);
  }
  if (json === null) {
    throw new Error(`Capy ${label} returned an invalid JSON response`);
  }
  return json;
}

export async function startEnrollment({ hostname, os: osName, arch } = {}) {
  return postJson(
    `${API}/app/devices/code`,
    {
      hostname: hostname || os.hostname(),
      os: osName || currentOs(),
      arch: arch || currentArch(),
    },
    "device code request"
  );
}

export async function pollEnrollment(deviceCode) {
  return postJson(`${API}/app/devices/code/poll`, { deviceCode }, "device code poll");
}

export function readDeviceCredentials() {
  try {
    const raw = fs.readFileSync(credentialsPath(), "utf8");
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return parsed;
  } catch {
    return null;
  }
}

export function writeDeviceCredentials(creds) {
  const dir = getWritableDataDir();
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, CREDENTIALS_FILENAME);
  fs.writeFileSync(file, `${JSON.stringify(creds, null, 2)}\n`, { mode: 0o600 });
  fs.chmodSync(file, 0o600);
  return creds;
}

export function clearDeviceCredentials() {
  try {
    fs.unlinkSync(credentialsPath());
  } catch {
    // Best effort: nothing to clear.
  }
}

function readControllerStatus() {
  if (!state().tunnelController || typeof state().tunnelController.status !== "function") {
    return null;
  }
  try {
    const reported = state().tunnelController.status();
    return reported && typeof reported === "object" ? reported : null;
  } catch (error) {
    state().lastError = error?.message || String(error);
    return null;
  }
}

export function setTunnelController(controller) {
  state().tunnelController = controller || null;
  state().lastError = null;
  if (!state().tunnelController) {
    state().tunnelState = "not-wired";
    return;
  }
  const reported = readControllerStatus();
  state().tunnelState = reported?.state || "stopped";
  if (reported?.lastError) state().lastError = reported.lastError;
}

function controllerModuleCandidates() {
  const roots = new Set();
  try {
    roots.add(process.cwd());
  } catch {
    // cwd unavailable
  }
  try {
    if (process.argv[1]) roots.add(path.dirname(process.argv[1]));
  } catch {
    // argv unavailable
  }
  const candidates = [];
  for (const root of roots) {
    candidates.push(path.join(root, "open-sse", "services", "capyDevice", "index.js"));
    candidates.push(
      path.join(root, ".next", "standalone", "open-sse", "services", "capyDevice", "index.js")
    );
  }
  return candidates;
}

let controllerInstallPromise = null;

async function defaultLoadControllerModule(modPath) {
  return nativeImport(pathToFileURL(modPath).href);
}

// Wire the default headless-device controller when the server entry point did
// not do it (standalone `server.js`, `next start`, dev mode). custom-server.js
// installs it at boot; this keeps the device routes working everywhere else.
export async function ensureTunnelController({ loadModule = defaultLoadControllerModule } = {}) {
  if (state().tunnelController) return true;
  if (!controllerInstallPromise) {
    controllerInstallPromise = (async () => {
      const modPath = controllerModuleCandidates().find((candidate) => fs.existsSync(candidate));
      if (!modPath) return false;
      const mod = await loadModule(modPath);
      if (typeof mod?.installHeadlessDeviceController !== "function") return false;
      mod.installHeadlessDeviceController();
      return Boolean(state().tunnelController);
    })()
      .catch((error) => {
        state().lastError = error?.message || String(error);
        return false;
      })
      .finally(() => {
        controllerInstallPromise = null;
      });
  }
  return controllerInstallPromise;
}

// Status polling entry point: wires the controller and starts the tunnel once
// per process when credentials are already on disk. A manual stop disables the
// auto-start so the dashboard's stop button sticks.
export async function ensureDeviceReady() {
  await ensureTunnelController();
  if (!state().tunnelController) return getDeviceStatus();
  if (state().autoStartDone) return getDeviceStatus();
  const creds = readDeviceCredentials();
  if (!creds?.deviceId || !creds?.deviceToken) return getDeviceStatus();
  state().autoStartDone = true;
  const current = getDeviceStatus();
  if (ACTIVE_TUNNEL_STATES.includes(current.tunnelState)) return current;
  await startTunnel();
  return getDeviceStatus();
}

export async function startTunnel() {
  if (!state().tunnelController) {
    state().tunnelState = "not-wired";
    return { ok: false, state: "not-wired" };
  }
  state().tunnelState = "connecting";
  state().lastError = null;
  try {
    await state().tunnelController.start();
    const reported = readControllerStatus();
    const reportedState = reported?.state;
    state().tunnelState =
      reportedState && reportedState !== "stopped" ? reportedState : "connected";
    if (reported?.lastError) state().lastError = reported.lastError;
    return { ok: true, state: state().tunnelState };
  } catch (error) {
    state().tunnelState = "error";
    state().lastError = error?.message || String(error);
    return { ok: false, state: "error", error: state().lastError };
  }
}

export async function stopTunnel() {
  if (!state().tunnelController) {
    state().tunnelState = "not-wired";
    return { ok: false, state: "not-wired" };
  }
  state().autoStartDone = true;
  state().lastError = null;
  try {
    await state().tunnelController.stop();
    const reported = readControllerStatus();
    if (reported?.state === "error") {
      state().tunnelState = "error";
      if (reported.lastError) state().lastError = reported.lastError;
    } else {
      state().tunnelState = "stopped";
    }
    return { ok: true, state: state().tunnelState };
  } catch (error) {
    state().tunnelState = "error";
    state().lastError = error?.message || String(error);
    return { ok: false, state: "error", error: state().lastError };
  }
}

export function getDeviceStatus() {
  const creds = readDeviceCredentials();
  const reported = readControllerStatus();
  let tunnelState = "not-wired";
  let lastError = state().lastError;
  if (state().tunnelController) {
    const reportedState = reported?.state;
    if (
      state().tunnelState === "error" &&
      (!reportedState || reportedState === "stopped" || reportedState === "not-wired")
    ) {
      tunnelState = "error";
    } else {
      tunnelState = reportedState || state().tunnelState || "stopped";
    }
    if (reported?.lastError) lastError = reported.lastError;
  }
  return {
    enrolled: Boolean(creds?.deviceId && creds?.deviceToken),
    deviceId: creds?.deviceId || null,
    orgId: creds?.orgId || null,
    hostname: creds?.hostname || null,
    tunnelState,
    lastError: lastError || null,
    worktrees: Array.isArray(reported?.worktrees) ? reported.worktrees : [],
  };
}

export function resetEnrollmentState() {
  state().tunnelController = null;
  state().tunnelState = "not-wired";
  state().lastError = null;
  state().autoStartDone = false;
  clearDeviceCredentials();
}
